import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { resolveBufferShardKeyEdge } from "../_shared/bufferShards.ts";
import {
  buildGeoPipelineCommandsEdge,
  compensateGeoPipelineEdge,
  extractViewerGeoFromHeadersEdge,
  reconcileGeoTailEdge,
  scheduleGeoDeltaEdge,
} from "../_shared/geoDistribution.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { isUpstashQuotaCircuitOpen, upstashPipeline } from "../_shared/rateLimit.ts";
import {
  dbAcquireReplayGuard,
  dbCheckReplayGuardKeys,
  dbReleaseReplayGuard,
} from "../_shared/replayGuardDb.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targeting.ts";
import {
  acquireEdgeMutualLockAndPace,
  archiveExhaustedAd,
  extractFeedTokenParams,
  getEarnSigningCandidateSecrets,
  getEarnSigningSecret,
  hashEdgeToken,
  releaseEdgeMutualLock,
  signHmacToken,
  tryBurnEdgeFeedProgressWithStatus,
  verifyFeedTokenMandatory,
  verifyHmacToken,
} from "./tokenAndArchive.ts";
import {
  releaseEdgeAdBudgetSlot,
  reserveEdgeAdBudgetSlot,
} from "./claimGuards.ts";

async function syncUserClickMilestone(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  // deno-lint-ignore no-explicit-any
  userBefore: Record<string, any>,
  // deno-lint-ignore no-explicit-any
  clickProg: any,
): Promise<{
  nextClicks: number;
  isMonetized: boolean;
  milestoneNotified: boolean;
  monetizationUnlocked: boolean;
  atwUpgraded: boolean;
}> {
  const progRow = Array.isArray(clickProg) ? clickProg[0] : clickProg;
  const isProgObj = Boolean(progRow && typeof progRow === "object" && progRow.success !== false);
  const scalarRpcCount =
    typeof clickProg === "number" && Number.isFinite(clickProg) && clickProg > 0
      ? Math.floor(clickProg)
      : null;
  const rawObjCount = isProgObj
    ? (progRow.new_click_count ?? progRow.clicks)
    : undefined;
  const parsedObjCount =
    rawObjCount !== undefined && rawObjCount !== null && rawObjCount !== ""
      ? Number(rawObjCount)
      : NaN;
  const skipUserUpdate = Boolean(isProgObj && progRow.skip_user_update);
  const rpcClickCount =
    scalarRpcCount !== null
      ? scalarRpcCount
      : Number.isFinite(parsedObjCount) && (parsedObjCount > 0 || (skipUserUpdate && parsedObjCount === 0))
        ? Math.floor(parsedObjCount)
        : null;
  const usedRpc = rpcClickCount !== null;

  const prevClicks =
    isProgObj && typeof progRow.prev_clicks === "number"
      ? Number(progRow.prev_clicks)
      : Number(userBefore.monetization_clicks || 0);
  const hasCancelled = Boolean(
    (isProgObj ? (progRow.has_cancelled ?? progRow.has_cancelled_monetization) : undefined) ??
      userBefore.has_cancelled_monetization,
  );
  const isExempt = Boolean(
    (isProgObj && progRow.is_exempt) ||
      userBefore.is_affiliate ||
      userBefore.is_career ||
      AFFILIATE_EMAILS.has(cleanEmail),
  );
  const freezeCancelledClicks = !usedRpc && hasCancelled && !isExempt;
  const nextClicks = usedRpc
    ? rpcClickCount
    : freezeCancelledClicks
      ? prevClicks
      : prevClicks + 1;
  const prevMonetized =
    isProgObj && typeof progRow.prev_monetized === "boolean"
      ? progRow.prev_monetized
      : !hasCancelled &&
        (isExempt || ["true", "yes", "1", "t"].includes(String(userBefore.monetized || "").toLowerCase()));
  const nextMonetized =
    !hasCancelled &&
    (isExempt ||
      Boolean(isProgObj && (progRow.is_now_monetized || progRow.monetized)) ||
      prevMonetized ||
      nextClicks >= 500);

  const prevAtwTier =
    isProgObj && typeof progRow.prev_atw_tier === "string"
      ? progRow.prev_atw_tier
      : userBefore.atw_tier;
  const atw = computeAtwTierDetails({
    email: cleanEmail,
    clicks: nextClicks,
    attentionWorthScore:
      (isProgObj ? progRow.attention_worth_score : undefined) ?? userBefore.attention_worth_score,
    currentTier:
      isProgObj && typeof progRow.atw_tier === "string" ? progRow.atw_tier : userBefore.atw_tier,
    isAffiliate: userBefore.is_affiliate,
    isCareer: userBefore.is_career,
  });

  if (!skipUserUpdate && (!usedRpc || atw.tier !== userBefore.atw_tier || (nextMonetized && !prevMonetized))) {
    const updatePayload: Record<string, unknown> = {
      atw_tier: atw.tier,
      monetized: nextMonetized ? "true" : "false",
      last_active_at: new Date().toISOString(),
      ...(!usedRpc && !freezeCancelledClicks ? { monetization_clicks: nextClicks } : {}),
      ...(nextMonetized && !prevMonetized ? { monetized_at: new Date().toISOString() } : {}),
    };
    const { error: userUpdErr } = await supabase
      .from("users")
      .update(updatePayload)
      .eq("id", userBefore.id);
    if (userUpdErr) {
      console.error("[syncUserClickMilestone] Failed to persist fallback user click progress:", {
        email: cleanEmail,
        usedRpc,
        nextClicks,
        error: userUpdErr,
      });
    }
  }

  const mRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
    email: cleanEmail,
    prevClicks,
    prevMonetized,
    prevAtwTier,
    nextClicks,
    nextMonetized,
    nextAtwTier: atw.tier,
    attentionWorthScore:
      (isProgObj ? progRow.attention_worth_score : undefined) ?? userBefore.attention_worth_score,
    isExempt,
    hasCancelled,
  });

  return {
    nextClicks,
    isMonetized: nextMonetized,
    milestoneNotified: mRes.monetizationNotified || mRes.atwNotified,
    monetizationUnlocked: mRes.monetizationNotified,
    atwUpgraded: mRes.atwNotified,
  };
}

export async function handleMutualAction(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  cleanEmail: string,
  requestedEmail: string,
  body: Record<string, unknown>,
  req?: Request,
): Promise<Response> {
  const tokErr = await verifyFeedTokenMandatory({
    adId,
    cleanEmail,
    requestedEmail,
    body,
    minDwellMs: 1_000,
  });
  if (tokErr) return tokErr;

  const [{ data: activeAd }, { data: userBefore }] = await Promise.all([
    supabase
      .from("addsactive")
      .select("id, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, mutual_targets, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at")
      .eq("id", adId)
      .maybeSingle(),
    supabase
      .from("users")
      .select("id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career, mutual_count")
      .eq("email", cleanEmail)
      .maybeSingle(),
  ]);

  if (!activeAd || activeAd.is_paused || activeAd.completed_at) {
    return errorResponse("Active campaign not found.", 404);
  }
  if (activeAd.user_email && String(activeAd.user_email).toLowerCase().trim() === cleanEmail) {
    return errorResponse("You cannot add mutual from your own campaign.", 400);
  }
  if (userBefore?.id) {
    primeUserIdCacheEdge(cleanEmail, String(userBefore.id));
  }
  if (Number(userBefore?.mutual_count || 0) >= 50) {
    return errorResponse("Mutual limit reached (50 max).", 400, { code: "MUTUAL_LIMIT_REACHED" });
  }

  const { token } = extractFeedTokenParams(body);
  const tokenHash = token ? await hashEdgeToken(token).catch(() => "") : "";
  const mutualGate = await acquireEdgeMutualLockAndPace(cleanEmail, tokenHash, supabase);
  if (!mutualGate.ok) {
    if (mutualGate.code === "TOKEN_REPLAYED") {
      return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
    }
    return errorResponse(mutualGate.error, mutualGate.status, { code: mutualGate.code });
  }
  const acquiredMutualLock = mutualGate.lockedInRedis || Boolean(mutualGate.lockedInDb);
  const progressAlreadyCounted = Boolean(acquiredMutualLock && !mutualGate.progWasNew);

  const isMissingMutualRpcErr = (err: unknown): boolean => {
    const code = String((err as { code?: unknown } | null)?.code || "");
    const msg = String((err as { message?: unknown } | null)?.message || "").trim();
    return (
      /^(42883|PGRST202)$/i.test(code) ||
      /(?:could not find the function\b[^\n]*record_mutual_click_atomic\b|function\s+(?:public\.)?record_mutual_click_atomic\b[^\n]*does not exist|undefined function|^(?:function )?does not exist$)/i.test(
        msg,
      )
    );
  };

  let handledByAtomicRpc = true;
  let { data: rpcRes, error: rpcErr } = progressAlreadyCounted
    ? await supabase.rpc("record_mutual_click_atomic", {
        p_ad_id: adId,
        p_user_email: cleanEmail,
        p_skip_ad_impression: true,
        p_skip_progress_counter: true,
      })
    : await supabase.rpc("record_mutual_click_atomic", {
        p_ad_id: adId,
        p_user_email: cleanEmail,
        p_skip_ad_impression: true,
      });

  // Pre-P0#3 3-arg fallback if p_skip_progress_counter is not yet deployed on Postgres
  if (rpcErr && progressAlreadyCounted && isMissingMutualRpcErr(rpcErr)) {
    const retry3 = await supabase.rpc("record_mutual_click_atomic", {
      p_ad_id: adId,
      p_user_email: cleanEmail,
      p_skip_ad_impression: true,
    });
    rpcRes = retry3.data;
    rpcErr = retry3.error;
  }

  // DEPRECATED (pre-MAM-#2 rollout fallback only):
  // Only fall back to legacy `handle_mutual_click` when `record_mutual_click_atomic`
  // does not exist on the target DB (42883 / PGRST202 / missing function message).
  // Remove once all environments have applied MAM #2+.
  const isMissingAtomicMutualRpc = Boolean(rpcErr && isMissingMutualRpcErr(rpcErr));
  if (isMissingAtomicMutualRpc) {
    handledByAtomicRpc = false;
    console.warn(
      "[handleMutualAction] DEPRECATED legacy handle_mutual_click fallback invoked (record_mutual_click_atomic missing)",
      { adId, email: cleanEmail },
    );
    const legacy = await supabase.rpc("handle_mutual_click", {
      p_ad_id: adId,
      p_user_email: cleanEmail,
    });
    rpcRes = legacy.data;
    rpcErr = legacy.error;
  }

  const rpcErrCandidate = rpcRes && typeof rpcRes === "object" ? (rpcRes as Record<string, unknown>) : null;
  const isLegacyIntFailure = !handledByAtomicRpc && (rpcRes === -1 || rpcRes === -2 || rpcRes === -3);
  const isAlreadyMutualRes = Boolean(
    rpcErrCandidate &&
      (rpcErrCandidate.code === "ALREADY_MUTUAL" ||
        rpcErrCandidate.already_mutual === true ||
        rpcErrCandidate.alreadyMutual === true),
  );
  if (
    rpcErr ||
    !rpcRes ||
    isLegacyIntFailure ||
    isAlreadyMutualRes ||
    (rpcErrCandidate && rpcErrCandidate.success === false)
  ) {
    if (acquiredMutualLock && tokenHash) {
      await releaseEdgeMutualLock(
        tokenHash,
        mutualGate.lockOwner,
        mutualGate.progWasNew,
        supabase,
        Boolean(mutualGate.lockedInDb),
      );
    }
    const errCode = isLegacyIntFailure
      ? rpcRes === -3
        ? "CAMPAIGN_CAP_REACHED"
        : "USER_SUSPENDED"
      : isAlreadyMutualRes
      ? "ALREADY_MUTUAL"
      : String(rpcErrCandidate?.code || "");
    const status =
      errCode === "ALREADY_MUTUAL"
        ? 409
        : errCode === "CAMPAIGN_NOT_FOUND" || errCode === "USER_NOT_FOUND"
        ? 404
        : errCode === "USER_SUSPENDED" || errCode === "ACCOUNT_DEACTIVATED"
        ? 403
        : 400;
    return errorResponse(
      String(
        isLegacyIntFailure
          ? rpcRes === -3
            ? "Ad view limit reached or frequency capped."
            : "Account is currently suspended."
          : rpcErrCandidate?.error ||
              rpcErr?.message ||
              (errCode === "ALREADY_MUTUAL"
                ? "You are already mutual with this advertiser."
                : "Unable to add mutual right now."),
      ),
      status,
      {
        ...(errCode ? { code: errCode } : {}),
        ...(errCode === "ALREADY_MUTUAL" ? { alreadyMutual: true } : {}),
      },
    );
  }

  let milestoneNotified = false;
  let monetizationUnlocked = false;
  let atwUpgraded = false;
  let newClicks = Number(userBefore?.monetization_clicks || 0);
  const rpcObj = rpcRes && typeof rpcRes === "object" ? (rpcRes as Record<string, unknown>) : null;
  // record_mutual_click_atomic returns `clicks` (and never `new_click_count`), so check both
  // to avoid double-incrementing users.monetization_clicks via increment_user_click_progress!
  const rpcClicks =
    typeof rpcObj?.clicks === "number"
      ? Number(rpcObj.clicks)
      : typeof rpcObj?.new_click_count === "number"
      ? Number(rpcObj.new_click_count)
      : null;
  if (userBefore && rpcClicks === null) {
    const hasCancelledBefore = Boolean(userBefore.has_cancelled_monetization);
    let clickProg: unknown = null;
    let clickProgErr: unknown = null;
    if (!hasCancelledBefore && !progressAlreadyCounted) {
      const progRes = await supabase.rpc("increment_user_click_progress", {
        p_email: cleanEmail,
        p_count: 1,
      });
      clickProg = progRes?.data;
      clickProgErr = progRes?.error;
      if (clickProgErr) {
        console.warn("[handleMutualAction] increment_user_click_progress failed, using DB fallback:", {
          email: cleanEmail,
          error: clickProgErr,
        });
      }
    }
    if (!progressAlreadyCounted) {
      const synced = await syncUserClickMilestone(
        supabase,
        cleanEmail,
        userBefore,
        hasCancelledBefore || clickProgErr ? null : clickProg,
      );
      milestoneNotified = synced.milestoneNotified;
      monetizationUnlocked = synced.monetizationUnlocked;
      atwUpgraded = synced.atwUpgraded;
      newClicks = hasCancelledBefore ? Number(userBefore.monetization_clicks || 0) : synced.nextClicks;
    }
  } else if (userBefore && rpcClicks !== null) {
    newClicks = rpcClicks;
    if (!progressAlreadyCounted) {
      const synced = await syncUserClickMilestone(
        supabase,
        cleanEmail,
        userBefore,
        [{
          new_click_count: newClicks,
          prev_clicks: rpcObj?.prev_clicks,
          prev_monetized: rpcObj?.prev_monetized,
          prev_atw_tier: rpcObj?.prev_atw_tier,
          monetized: rpcObj?.monetized,
          is_now_monetized: rpcObj?.is_now_monetized ?? rpcObj?.monetized,
          has_cancelled_monetization: rpcObj?.has_cancelled_monetization,
          atw_tier: rpcObj?.atw_tier,
          attention_worth_score: rpcObj?.attention_worth_score,
          is_exempt: rpcObj?.is_exempt,
          skip_user_update: handledByAtomicRpc,
        }],
      );
      milestoneNotified = synced.milestoneNotified;
      monetizationUnlocked = synced.monetizationUnlocked;
      atwUpgraded = synced.atwUpgraded;
    }
  }

  const mutualPlan = computeCampaignBroadeningPlanEdge(activeAd) as {
    effectiveUserCap?: number;
    maxPossibleUserCap?: number;
  };
  const mutualCap = Math.max(1, Number(mutualPlan?.effectiveUserCap || activeAd.user_frequency_cap || 1));
  const mutualMaxCap = Math.max(mutualCap, Number(mutualPlan?.maxPossibleUserCap || mutualCap));

  const rawMutualTargetsForClick: string[] = Array.isArray(activeAd.mutual_targets)
    ? activeAd.mutual_targets.map((m: unknown) => String(m ?? "").toLowerCase().trim()).filter(Boolean)
    : typeof activeAd.mutual_targets === "string"
    ? activeAd.mutual_targets
        .replace(/^\{|\}$/g, "")
        .split(",")
        .map((m: string) => m.replace(/^["']+|["']+$/g, "").toLowerCase().trim())
        .filter(Boolean)
    : [];
  const isMutualTargetViewer = Boolean(
    typeof rpcObj?.is_mutual_target === "boolean"
      ? rpcObj.is_mutual_target
      : rawMutualTargetsForClick.includes(cleanEmail),
  );
  const recordMutualImpression = !progressAlreadyCounted && isMutualTargetViewer;

  const hasCancelledMutual = Boolean(
    (rpcObj ? (rpcObj.has_cancelled_monetization ?? rpcObj.has_cancelled) : undefined) ??
      userBefore?.has_cancelled_monetization,
  );
  const mutualNowIso = new Date().toISOString();
  const mutualToday = mutualNowIso.slice(0, 10);
  const mutualSyncCmds: Array<Array<string | number>> = [
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `monetize:status:v2:${cleanEmail}`],
    ["DEL", `monetize:status:${cleanEmail}`],
  ];
  if (!progressAlreadyCounted && !hasCancelledMutual) {
    mutualSyncCmds.push(
      ["SET", `user:live_clicks:v2:${cleanEmail}`, String(newClicks), "EX", 86400 * 30],
    );
  }
  if (recordMutualImpression) {
    mutualSyncCmds.push(
      ["HINCRBY", `user:freq:${cleanEmail}:${mutualToday}`, adId, 1],
      ["EXPIRE", `user:freq:${cleanEmail}:${mutualToday}`, 86400 * 2],
      ["HINCRBY", `user:freq_lifetime:${cleanEmail}`, adId, 1],
      ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
      ["HINCRBY", `user:pacing:${cleanEmail}:${mutualToday}`, adId, 1],
      ["EXPIRE", `user:pacing:${cleanEmail}:${mutualToday}`, 86400],
      ["HSET", `user:last_viewed:${cleanEmail}`, adId, mutualNowIso],
      ["EXPIRE", `user:last_viewed:${cleanEmail}`, 86400 * 60],
    );
    if (mutualMaxCap <= 1) {
      mutualSyncCmds.push(
        ["SADD", `seen:ads:${cleanEmail}`, adId],
        ["EXPIRE", `seen:ads:${cleanEmail}`, 86400 * 60],
      );
    }
  }
  // Mutual+ views are FREE/SEPARATE from paid impressions: NEVER increment paid
  // buffer:{ad_impressions} or touch paid ad:budget_rem. Postgres already increments
  // mutual_adds_count by +1 atomically inside record_mutual_click_atomic — do NOT
  // also HINCRBY buffer:{ad_mutual_adds}! Only buffer buffer:{ad_mutual_impressions}
  // when the viewer is actually in mutual_targets AND used:feed_progress was not
  // already burned by /api/seen, click, or poll.
  let mutualGeo: ReturnType<typeof extractViewerGeoFromHeadersEdge> | null = null;
  let mutualGeoCmds: Array<Array<string | number>> = [];
  let mutualGeoStartIdx = -1;
  if (handledByAtomicRpc && recordMutualImpression) {
    mutualSyncCmds.unshift(
      ["HINCRBY", resolveBufferShardKeyEdge("buffer:{ad_mutual_impressions}", adId), adId, 1],
    );
    mutualGeo = extractViewerGeoFromHeadersEdge(req);
    mutualGeoCmds = buildGeoPipelineCommandsEdge(adId, mutualGeo, "view", 1);
    mutualGeoStartIdx = mutualSyncCmds.length;
    mutualSyncCmds.push(...mutualGeoCmds);
  } else if (!handledByAtomicRpc && recordMutualImpression) {
    mutualGeo = extractViewerGeoFromHeadersEdge(req);
    mutualGeoCmds = buildGeoPipelineCommandsEdge(adId, mutualGeo, "view", 1);
    mutualGeoStartIdx = mutualSyncCmds.length;
    mutualSyncCmds.push(...mutualGeoCmds);
  }
  const mutualPipeRes = await upstashPipeline(mutualSyncCmds).catch(() => null);
  if (recordMutualImpression && mutualGeo && mutualGeoCmds.length > 0) {
    const geoEntries = Array.isArray(mutualPipeRes)
      ? mutualPipeRes.slice(mutualGeoStartIdx, mutualGeoStartIdx + mutualGeoCmds.length)
      : [];
    reconcileGeoTailEdge(supabase, adId, mutualGeo, "view", mutualGeoCmds, geoEntries);
  }

  if (typeof rpcRes === "object") {
    return jsonResponse({
      success: true,
      ...rpcRes,
      clicksCount: newClicks,
      milestoneNotified,
      monetizationUnlocked,
      atwUpgraded,
    });
  }
  return jsonResponse({
    success: true,
    clicksCount: newClicks,
    milestoneNotified,
    monetizationUnlocked,
    atwUpgraded,
  });
}

const SEEN_EIGHT_HOUR_WIN_LUA = `
local c = tonumber(redis.call('GET', KEYS[1]) or '0')
local lim = tonumber(ARGV[1])
local ttl = tonumber(ARGV[2])
if c >= lim then
  local rem = tonumber(redis.call('TTL', KEYS[1]) or ttl)
  if rem < 1 then rem = ttl end
  return {0, c, rem}
end
local nextc = redis.call('INCR', KEYS[1])
if nextc == 1 then
  redis.call('EXPIRE', KEYS[1], ttl)
end
local rem = tonumber(redis.call('TTL', KEYS[1]) or ttl)
if rem < 1 then rem = ttl end
return {1, nextc, rem}
`;

export async function handleSeenAction(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  cleanEmail: string,
  requestedEmail: string,
  body: Record<string, unknown>,
  req?: Request,
): Promise<Response> {
  const tokErr = await verifyFeedTokenMandatory({
    adId,
    cleanEmail,
    requestedEmail,
    body,
    minDwellMs: 0,
  });
  if (tokErr) return tokErr;

  const { token, servedAtRaw } = extractFeedTokenParams(body);
  const nowMs = Date.now();
  const parsedServedAt = Number.parseInt(String(servedAtRaw ?? ""), 10);
  // Enforce unified 30-minute seen token expiry matching Web /api/seen & campaigns-action
  if (!Number.isFinite(parsedServedAt) || parsedServedAt > nowMs + 60_000 || nowMs - parsedServedAt > 1_800_000) {
    return errorResponse("Feed verification token expired. Please refresh feed.", 403, {
      code: "TOKEN_EXPIRED",
    });
  }

  // Unified cooldown & anti-bot pacing check matching Web /api/seen
  // Early read-only EXISTS check on used:feed_progress (never burns before eligibility + budget checks pass!)
  const seenLockKey = `lock:click:${cleanEmail}:${adId}:seen`;
  const seenPaceKey = `lock:seen_pace:${cleanEmail}`;
  const earlyProgressHash = token ? await hashEdgeToken(token).catch(() => "") : "";
  const preSeenCmds: Array<Array<string | number>> = [
    ["GET", `user:cooldown:${cleanEmail}`],
    ["SET", seenLockKey, "1", "EX", 3, "NX"],
    ["SET", seenPaceKey, "1", "PX", 250, "NX"],
    ["HGET", `user:freq_lifetime:${cleanEmail}`, adId],
    ...(earlyProgressHash
      ? [
          ["EXISTS", `used:feed_progress:${earlyProgressHash}`],
          ["EXISTS", `used:feed_progress_mutual:${earlyProgressHash}`],
          ["EXISTS", `used:feed_progress_paid:${earlyProgressHash}`],
          // Read-only check at tail index 7 so indices 0..6 stay backwards-compatible;
          // NEVER write used:feed_token:* from seen (Earn+ needs it for the same token).
          ["EXISTS", `used:feed_token:${earlyProgressHash}`],
        ]
      : []),
  ];
  const preSeenRes = await upstashPipeline(preSeenCmds).catch(() => null);
  let seenLocksInDb = false;
  const seenLockOwner = crypto.randomUUID();
  let lockAcquiredByReq = false;
  let paceAcquiredByReq = false;
  let cachedLifetimeViews: number | null = null;
  let hadCorruptCachedLifetime = false;
  let skipProgressBecauseMutual = false;

  const preSeenInvalid =
    !preSeenRes ||
    !Array.isArray(preSeenRes) ||
    preSeenRes.length < (earlyProgressHash ? 5 : 4) ||
    preSeenRes.some(
      (item) =>
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        Boolean(item.error) ||
        !("result" in item),
    );
  if (preSeenInvalid) {
    const dbCheckKeys = [
      `user:cooldown:${cleanEmail}`,
      ...(earlyProgressHash
        ? [
            `used:feed_progress:${earlyProgressHash}`,
            `used:feed_progress_mutual:${earlyProgressHash}`,
            `used:feed_progress_paid:${earlyProgressHash}`,
            `used:feed_token:${earlyProgressHash}`,
          ]
        : []),
    ];
    const dbCheck = await dbCheckReplayGuardKeys(supabase, dbCheckKeys);
    if (!dbCheck.ok) {
      return errorResponse(
        "Replay verification temporarily unavailable. Please try again in a moment.",
        503,
        { code: "REPLAY_GUARD_UNAVAILABLE" },
      );
    }
    const dbCooldownRaw = dbCheck.present[`user:cooldown:${cleanEmail}`];
    if (typeof dbCooldownRaw === "string" && dbCooldownRaw.trim()) {
      try {
        const parsedCd = JSON.parse(dbCooldownRaw) as { cooldownUntil?: string; cooldownType?: string };
        if (parsedCd?.cooldownUntil && new Date(parsedCd.cooldownUntil).getTime() > nowMs) {
          return jsonResponse(
            {
              success: false,
              code: "COOLDOWN_ACTIVE",
              cooldownUntil: parsedCd.cooldownUntil,
              cooldownType: parsedCd.cooldownType || "pacing_15m",
              error: "Account is currently in pacing cooldown.",
            },
            429,
          );
        }
      } catch {}
    }
    if (earlyProgressHash && `used:feed_token:${earlyProgressHash}` in dbCheck.present) {
      return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
    }
    if (earlyProgressHash && `used:feed_progress:${earlyProgressHash}` in dbCheck.present) {
      const fromMutual = `used:feed_progress_mutual:${earlyProgressHash}` in dbCheck.present;
      const paidClaimed = `used:feed_progress_paid:${earlyProgressHash}` in dbCheck.present;
      if (!fromMutual || paidClaimed) {
        return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
      }
      skipProgressBecauseMutual = true;
    }
    const dbLock = await dbAcquireReplayGuard(supabase, {
      setNx: [
        { key: seenLockKey, value: seenLockOwner, ttlSeconds: 3 },
        { key: seenPaceKey, value: seenLockOwner, ttlSeconds: 1 },
      ],
    });
    if (!dbLock.ok) {
      if (dbLock.unavailable) {
        return errorResponse(
          "Replay verification temporarily unavailable. Please try again in a moment.",
          503,
          { code: "REPLAY_GUARD_UNAVAILABLE" },
        );
      }
      const isPaceOnly = dbLock.conflictKey === seenPaceKey;
      return jsonResponse({
        success: true,
        duplicate: true,
        ...(isPaceOnly ? { paceLimited: true } : {}),
      });
    }
    seenLocksInDb = true;
    lockAcquiredByReq = true;
    paceAcquiredByReq = true;
  } else {
    lockAcquiredByReq = !preSeenRes[1]?.error && preSeenRes[1]?.result === "OK";
    paceAcquiredByReq = !preSeenRes[2]?.error && preSeenRes[2]?.result === "OK";
  }

  const releaseSeenLocks = async () => {
    const keys: string[] = [];
    if (lockAcquiredByReq) {
      lockAcquiredByReq = false;
      keys.push(seenLockKey);
    }
    if (paceAcquiredByReq) {
      paceAcquiredByReq = false;
      keys.push(seenPaceKey);
    }
    if (keys.length === 0) return;
    if (seenLocksInDb) {
      await dbReleaseReplayGuard(supabase, keys, seenLockOwner);
      return;
    }
    await Promise.resolve(upstashPipeline(keys.map((k) => ["DEL", k]))).catch(() => {});
  };
  if (!seenLocksInDb && Array.isArray(preSeenRes) && preSeenRes.length >= 4) {
    const cooldownRaw = preSeenRes[0]?.result;
    if (typeof cooldownRaw === "string" && cooldownRaw.trim()) {
      try {
        const parsedCd = JSON.parse(cooldownRaw) as { cooldownUntil?: string; cooldownType?: string };
        if (parsedCd?.cooldownUntil && new Date(parsedCd.cooldownUntil).getTime() > nowMs) {
          await releaseSeenLocks();
          return jsonResponse(
            {
              success: false,
              code: "COOLDOWN_ACTIVE",
              cooldownUntil: parsedCd.cooldownUntil,
              cooldownType: parsedCd.cooldownType || "pacing_15m",
              error: "Account is currently in pacing cooldown.",
            },
            429,
          );
        }
      } catch {}
    }
    const lockOk = lockAcquiredByReq;
    const paceOk = paceAcquiredByReq;
    if ((!preSeenRes[1]?.error && !lockOk) || (!preSeenRes[2]?.error && !paceOk)) {
      const isPaceOnly = lockOk && !paceOk;
      await releaseSeenLocks();
      return jsonResponse({
        success: true,
        duplicate: true,
        ...(isPaceOnly ? { paceLimited: true } : {}),
      });
    }
    if (!preSeenRes[3]?.error && preSeenRes[3]?.result !== null && preSeenRes[3]?.result !== undefined) {
      if (String(preSeenRes[3].result).trim() !== "") {
        const parsedViews = Number(preSeenRes[3].result);
        if (Number.isFinite(parsedViews) && parsedViews >= 0) {
          cachedLifetimeViews = Math.floor(parsedViews);
        } else {
          hadCorruptCachedLifetime = true;
        }
      } else {
        hadCorruptCachedLifetime = true;
      }
    }
    if (earlyProgressHash && preSeenRes.length >= 8 && !preSeenRes[7]?.error && Number(preSeenRes[7]?.result || 0) > 0) {
      await releaseSeenLocks();
      return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
    }
    if (earlyProgressHash && preSeenRes.length >= 5 && !preSeenRes[4]?.error && Number(preSeenRes[4]?.result || 0) > 0) {
      const fromMutual =
        preSeenRes.length >= 6 && !preSeenRes[5]?.error && Number(preSeenRes[5]?.result || 0) > 0;
      const paidClaimed =
        preSeenRes.length >= 7 && !preSeenRes[6]?.error && Number(preSeenRes[6]?.result || 0) > 0;
      if (!fromMutual || paidClaimed) {
        await releaseSeenLocks();
        return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
      }
      skipProgressBecauseMutual = true;
    }
  }

  const seenUserId =
    cachedLifetimeViews === null
      ? await resolveUserIdByEmailEdge(supabase, cleanEmail)
      : null;
  let seenImpQuery =
    cachedLifetimeViews === null
      ? supabase
          .from("ad_impressions")
          .select("id, view_count, today_view_count, last_viewed_at")
          .eq("ad_id", adId)
      : null;
  if (seenImpQuery) {
    seenImpQuery = seenUserId
      ? seenImpQuery.eq("user_id", seenUserId)
      : seenImpQuery.eq("user_email", cleanEmail);
  }

  const [adQueryRes, { data: userBefore }, { data: impBefore, error: impBeforeErr }] = await Promise.all([
    supabase
      .from("addsactive")
      .select(
        "id, user_id, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, daily_impression_count, last_reset_date, user_frequency_cap, daily_retarget_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, retarget_spec, is_ad_credit_campaign, unmonetized_only",
      )
      .eq("id", adId)
      .maybeSingle(),
    supabase
      .from("users")
      .select(
        "id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career, ad_account_status, is_blocked, blocked_until",
      )
      .eq("email", cleanEmail)
      .maybeSingle(),
    seenImpQuery
      ? seenImpQuery.maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);

  let activeAd = adQueryRes?.data;
  let hasMutualImpressionColumn = true;
  if (adQueryRes?.error && !activeAd) {
    hasMutualImpressionColumn = false;
    const fb = await supabase
      .from("addsactive")
      .select(
        "id, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, daily_impression_count, last_reset_date, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at",
      )
      .eq("id", adId)
      .maybeSingle();
    activeAd = fb?.data;
  }

  if (!userBefore || userBefore.ad_account_status === "deactivated") {
    await releaseSeenLocks();
    return errorResponse("Account not active.", 403);
  }
  if (userBefore.id) {
    primeUserIdCacheEdge(cleanEmail, String(userBefore.id));
  }
  if (
    userBefore.is_blocked &&
    (!userBefore.blocked_until || new Date(String(userBefore.blocked_until)).getTime() > nowMs)
  ) {
    await releaseSeenLocks();
    return errorResponse("Your account is currently blocked.", 403, { code: "ACCOUNT_BLOCKED" });
  }
  if (!activeAd || activeAd.is_paused || activeAd.completed_at) {
    await releaseSeenLocks();
    return errorResponse("Active campaign not found.", 404);
  }
  if (activeAd.user_email && String(activeAd.user_email).toLowerCase().trim() === cleanEmail) {
    await releaseSeenLocks();
    return jsonResponse({ success: true, isOwner: true });
  }
  if (activeAd.is_ad_credit_campaign === true || activeAd.unmonetized_only === true) {
    const creditProgKey = earlyProgressHash ? `used:feed_progress:${earlyProgressHash}` : "";
    let burnedCreditProg = false;
    let burnedCreditProgInDb = false;
    if (token && creditProgKey) {
      const creditBurnMeta: { usedDb?: boolean } = {};
      const burnStatus = await tryBurnEdgeFeedProgressWithStatus(token, 7500, supabase, creditBurnMeta);
      if (burnStatus === "duplicate") {
        await releaseSeenLocks();
        return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
      }
      if (burnStatus === "unavailable") {
        await releaseSeenLocks();
        return errorResponse(
          "Replay verification temporarily unavailable. Please try again in a moment.",
          503,
          { code: "REPLAY_GUARD_UNAVAILABLE" },
        );
      }
      burnedCreditProg = true;
      burnedCreditProgInDb = Boolean(creditBurnMeta.usedDb);
    }

    const rollbackCreditProgBurn = async () => {
      if (!burnedCreditProg || !creditProgKey) return;
      burnedCreditProg = false;
      if (burnedCreditProgInDb) {
        await dbReleaseReplayGuard(supabase, [creditProgKey], "1");
      } else {
        await upstashPipeline([["DEL", creditProgKey]]).catch(() => null);
      }
    };

    // deno-lint-ignore no-explicit-any
    let cRes: any = null;
    // deno-lint-ignore no-explicit-any
    let cErr: any = null;
    try {
      const rpcRes = await supabase.rpc(
        "record_unmonetized_credit_ad_view_atomic",
        { p_ad_id: adId, p_viewer_email: cleanEmail, p_use_shards: true },
      );
      cRes = rpcRes?.data;
      cErr = rpcRes?.error;
      if (
        cErr &&
        (String(cErr.code || "") === "PGRST202" ||
          String(cErr.code || "") === "42883" ||
          String(cErr.message || "").toLowerCase().includes("p_use_shards"))
      ) {
        const retry = await supabase.rpc("record_unmonetized_credit_ad_view_atomic", {
          p_ad_id: adId,
          p_viewer_email: cleanEmail,
        });
        cRes = retry?.data;
        cErr = retry?.error;
      }
    } catch (rpcThrown) {
      await rollbackCreditProgBurn();
      await releaseSeenLocks();
      throw rpcThrown;
    }
    if (cErr || !cRes || cRes.success === false) {
      await rollbackCreditProgBurn();
      await releaseSeenLocks();
      const code = String(cRes?.code || "CREDIT_VIEW_ERROR");
      if (code === "FREQUENCY_CAP_REACHED") {
        return jsonResponse({ success: true, duplicate: true, frequencyCapped: true });
      }
      const status =
        code === "CREDIT_VIEW_RETRY"
          ? 503
          : code === "AD_CREDIT_UNMONETIZED_ONLY" || code === "ACCOUNT_DEACTIVATED"
          ? 403
          : code === "AD_NOT_FOUND"
          ? 404
          : code === "CAMPAIGN_EXPIRED" || code === "CAMPAIGN_COMPLETED"
          ? 400
          : 500;
      return errorResponse(String(cRes?.error || "Unable to record ad-credit view."), status, { code });
    }
    if (cRes.campaignCompleted) {
      await evictExhaustedAdCachesEdge(adId, activeAd);
    }
    return jsonResponse({
      success: true,
      queued: false,
      isAdCreditCampaign: true,
      clicksCount: Number(cRes.liveClicks || 0),
      isMonetized: Boolean(cRes.monetizationUnlocked),
      impressionCount: Number(cRes.impressionCount || 0),
      seen: Number(cRes.impressionCount || 0),
      monetizationUnlocked: Boolean(cRes.monetizationUnlocked),
    });
  }
  const rawMutualTargets = Array.isArray(activeAd.mutual_targets)
    ? activeAd.mutual_targets
    : typeof activeAd.mutual_targets === "string"
      ? activeAd.mutual_targets
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const isMutualView = rawMutualTargets.some(
    (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
  );
  const isPlatformPost = Boolean(
    activeAd.is_admin_post ||
      !activeAd.cost_per_impression ||
      Number(activeAd.cost_per_impression) <= 0 ||
      !activeAd.impressions ||
      Number(activeAd.impressions) <= 0,
  );

  const broadeningPlan = computeCampaignBroadeningPlanEdge(activeAd, nowMs) as {
    effectiveUserCap?: number;
    maxPossibleUserCap?: number;
    dailyUserCap?: number;
  };
  const currentViews =
    cachedLifetimeViews !== null
      ? cachedLifetimeViews
      : Math.max(0, Math.floor(Number(impBefore?.view_count || 0)));
  if (cachedLifetimeViews === null && !impBeforeErr) {
    upstashPipeline([
      [hadCorruptCachedLifetime ? "HSET" : "HSETNX", `user:freq_lifetime:${cleanEmail}`, adId, String(currentViews)],
      ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
    ]).catch(() => {});
  }
  let capBefore = isMutualView
    ? 1
    : Math.max(1, Number(broadeningPlan.effectiveUserCap || activeAd.user_frequency_cap || 1));
  let maxPossibleCap = isMutualView
    ? 1
    : Math.max(capBefore, Number(broadeningPlan.maxPossibleUserCap || capBefore));
  let savedSeenCapBoosted = false;
  if (!isMutualView && activeAd?.retarget_spec && typeof activeAd.retarget_spec === "object" && !Array.isArray(activeAd.retarget_spec)) {
    const uuidReEdge = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rSpec = activeAd.retarget_spec as Record<string, unknown>;
    const rAdvId = typeof rSpec.advertiserId === "string" ? rSpec.advertiserId.trim().toLowerCase() : "";
    const rFreq = Math.max(1, Math.min(5_000_000, Math.floor(Number(rSpec.savedFrequencyCap ?? rSpec.saved_frequency_cap ?? 1) || 1)));
    const adOwnerEmailSeen = activeAd.user_email
      ? String(activeAd.user_email).toLowerCase().trim()
      : "";
    const rMode = String(rSpec.mode || "").trim().toLowerCase();
    const rIncludeNew = rMode === "all_plus_new" ? true : rMode === "all" ? false : (rSpec.includeNew === true || rSpec.include_new === true);
    const rTargetCount =
      rMode === "custom"
        ? Math.max(1, Math.min(5_000_000, Math.floor(Number(rSpec.targetCount ?? rSpec.target_count ?? 1) || 1)))
        : null;
    const rStage = Number((broadeningPlan as { broadeningStage?: number }).broadeningStage || 0);
    const rAllowAutoBroaden = rSpec.autoBroaden !== false && rSpec.auto_broaden !== false;
    const rCanBroadenNow = rAllowAutoBroaden && rStage >= 1;
    const isRetargetOnly =
      (rMode === "all" || rMode === "all_plus_new" || rMode === "custom") &&
      !rIncludeNew &&
      !rCanBroadenNow;
    const adOwnerUserId =
      typeof activeAd.user_id === "string" && uuidReEdge.test(activeAd.user_id.trim())
        ? activeAd.user_id.trim().toLowerCase()
        : adOwnerEmailSeen && uuidReEdge.test(rAdvId) && (rFreq > capBefore || isRetargetOnly)
          ? await resolveUserIdByEmailEdge(supabase, adOwnerEmailSeen).catch(() => null)
          : null;
    const savedViewerId =
      typeof userBefore.id === "string" && uuidReEdge.test(userBefore.id.trim())
        ? userBefore.id.trim().toLowerCase()
        : seenUserId && uuidReEdge.test(seenUserId.trim())
          ? seenUserId.trim().toLowerCase()
          : null;
    let savedEligible = !isRetargetOnly;
    if (
      (rMode === "all" || rMode === "all_plus_new" || rMode === "custom") &&
      uuidReEdge.test(rAdvId) &&
      adOwnerUserId &&
      adOwnerUserId === rAdvId &&
      savedViewerId &&
      savedViewerId !== rAdvId &&
      (rFreq > capBefore || isRetargetOnly) &&
      typeof supabase?.rpc === "function"
    ) {
      try {
        const [{ data: matchRows, error: matchErr }, enrolledRes] = await Promise.all([
          supabase.rpc("match_viewer_saved_audiences", {
            p_viewer_id: savedViewerId,
            p_advertiser_ids: [rAdvId],
          }),
          rMode === "custom" && currentViews === 0
            ? Promise.resolve(supabase.rpc("get_saved_audience_enrolled_counts", { p_ad_ids: [adId] })).catch(() => ({ data: null, error: null }))
            : Promise.resolve({ data: null, error: null }),
        ]);
        const enrolledRows = Array.isArray((enrolledRes as { data?: unknown })?.data)
          ? ((enrolledRes as { data: Array<Record<string, unknown>> }).data)
          : [];
        const enrolledCount = enrolledRows.length > 0
          ? Math.max(0, Math.floor(Number(enrolledRows[0]?.enrolled_count || 0) || 0))
          : 0;
        const customSlotOk = rTargetCount === null || currentViews > 0 || enrolledCount < rTargetCount;
        if (!matchErr && Array.isArray(matchRows) && matchRows.length > 0) {
          const m = matchRows[0] as Record<string, unknown>;
          const mFlags = Number(m.flags || 0) || 0;
          const mCta = Number(m.cta_mask || 0) || 0;
          const mCat = Number(m.category_mask || 0) || 0;
          const mViews = Number(m.view_count || 0) || 0;
          const inc = Math.max(0, Math.floor(Number(rSpec.includeMask ?? rSpec.include_mask ?? 0) || 0)) & 2047;
          const anyM = Math.max(0, Math.floor(Number(rSpec.anyMask ?? rSpec.any_mask ?? 0) || 0)) & 2047;
          const exc = (Math.max(0, Math.floor(Number(rSpec.excludeMask ?? rSpec.exclude_mask ?? 0) || 0)) & 2047) & ~inc;
          const ctaM = Math.max(0, Math.floor(Number(rSpec.ctaMask ?? rSpec.cta_mask ?? 0) || 0)) & 2047;
          const catM = Math.max(0, Math.floor(Number(rSpec.categoryMask ?? rSpec.category_mask ?? 0) || 0)) & 63;
          const minV = Math.max(1, Math.floor(Number(rSpec.minViews ?? rSpec.min_views ?? 1) || 1));
          const recD = Number(rSpec.recencyDays ?? rSpec.recency_days ?? 0);
          const useEng = ((inc & 2046) !== 0) || (anyM > 0 && (anyM & 1) === 0) || ctaM !== 0;
          const tsRaw = useEng ? (m.last_engaged_at ?? m.last_seen_at) : m.last_seen_at;
          const recOk = !(Number.isFinite(recD) && recD > 0) || (tsRaw && Date.parse(String(tsRaw)) >= nowMs - Math.min(365, Math.floor(recD)) * 86_400_000);
          const hasFirstSeen = Object.prototype.hasOwnProperty.call(m, "first_seen_at");
          const adCreatedRaw = (activeAd as Record<string, unknown>).created_at;
          const adCutoffMs = adCreatedRaw ? Date.parse(String(adCreatedRaw)) : NaN;
          const firstSeenOk =
            !hasFirstSeen || !Number.isFinite(adCutoffMs)
              ? true
              : m.first_seen_at
                ? Date.parse(String(m.first_seen_at)) < adCutoffMs
                : false;
          const matched =
            customSlotOk &&
            firstSeenOk &&
            (mFlags & inc) === inc &&
            (anyM === 0 || (mFlags & anyM) !== 0) &&
            (exc === 0 || (mFlags & exc) === 0) &&
            (ctaM === 0 || (mCta & ctaM) !== 0) &&
            (catM === 0 || (mCat & catM) !== 0) &&
            (minV <= 1 || mViews >= minV) &&
            Boolean(recOk);
          const graceOk =
            !matched &&
            firstSeenOk &&
            currentViews > 0 &&
            !rIncludeNew &&
            !rCanBroadenNow &&
            (exc === 0 || (mFlags & exc) === 0) &&
            currentViews < rFreq;
          if (matched || graceOk) {
            savedEligible = true;
            const nextCap = Math.min(5_000_000, Math.max(capBefore, rFreq));
            if (nextCap > capBefore) savedSeenCapBoosted = true;
            capBefore = nextCap;
            maxPossibleCap = Math.max(maxPossibleCap, nextCap);
          }
        }
      } catch {}
    }
    if (isRetargetOnly && !savedEligible) {
      await releaseSeenLocks();
      return jsonResponse(
        {
          success: false,
          code: "RETARGET_ONLY",
          error: "This campaign is restricted to saved audience matches.",
        },
        403,
      );
    }
  }
  if (currentViews >= capBefore) {
    const capCmds: Array<Array<string | number>> = [
      ["HSET", `user:freq_lifetime:${cleanEmail}`, adId, String(currentViews)],
      ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
    ];
    if (isMutualView || (!isPlatformPost && currentViews >= maxPossibleCap)) {
      capCmds.push(
        ["SADD", `seen:ads:${cleanEmail}`, adId],
        ["EXPIRE", `seen:ads:${cleanEmail}`, 86400 * 60],
      );
    }
    await upstashPipeline(capCmds).catch(() => {});
    await releaseSeenLocks();
    return jsonResponse({
      success: true,
      duplicate: true,
      frequencyCapped: true,
      isMutualView,
      views: currentViews,
      cap: capBefore,
    });
  }

  // Enforce 8-hour anti-farming cap (`2 * X` per `(user, ad, "seen")`) matching Web /api/seen & eightHourWindowCap.ts
  const explicitDailyCap = Math.floor(Number((activeAd as Record<string, unknown>).daily_retarget_cap ?? 0) || 0);
  const planDailyCap = Math.max(1, Math.floor(Number(broadeningPlan.dailyUserCap ?? 1) || 1));
  const safeDaysSeen = Math.max(1, Math.min(365, Math.floor(Number((activeAd as Record<string, unknown>).campaign_days ?? 1) || 1)));
  const baseDailyMultiplier = Math.max(1, explicitDailyCap > 0 ? Math.max(explicitDailyCap, planDailyCap) : planDailyCap);
  const dailyMultiplier = savedSeenCapBoosted
    ? Math.max(baseDailyMultiplier, Math.ceil(capBefore / safeDaysSeen))
    : baseDailyMultiplier;
  const winLimit = dailyMultiplier * 2;
  const winKey = `ad:8h_win:${cleanEmail}:${adId}:seen`;
  const winEval = await upstashPipeline([
    ["EVAL", SEEN_EIGHT_HOUR_WIN_LUA, 1, winKey, String(winLimit), String(8 * 3600)],
  ]).catch(() => null);
  let winAllowed = false;
  let winUnavailable = false;
  let winCount = 0;
  let winResetSec = 8 * 3600;
  const winArr = winEval && !winEval[0]?.error ? winEval[0]?.result : null;
  const winStatusNum =
    Array.isArray(winArr) && winArr.length >= 2
      ? typeof winArr[0] === "number"
        ? winArr[0]
        : typeof winArr[0] === "string" && winArr[0].trim() !== ""
          ? Number(winArr[0])
          : NaN
      : NaN;
  if (winStatusNum === 0 || winStatusNum === 1) {
    winAllowed = winStatusNum === 1;
    winCount = Number(winArr[1] || 0);
    winResetSec = Math.max(1, Number(winArr[2] || 8 * 3600));
  } else {
    try {
      const { data: qData, error: qErr } = await supabase.rpc("consume_ad_8h_window_quota", {
        p_ad_id: adId,
        p_user_email: cleanEmail,
        p_channel: "seen",
        p_limit: winLimit,
      });
      if (
        !qErr &&
        qData &&
        typeof qData === "object" &&
        !Array.isArray(qData) &&
        typeof (qData as Record<string, unknown>).allowed === "boolean"
      ) {
        winAllowed = Boolean((qData as Record<string, unknown>).allowed);
        winCount = Number((qData as Record<string, unknown>).count || 0);
        winResetSec = Math.max(1, Number((qData as Record<string, unknown>).reset_in_seconds || 8 * 3600));
      } else {
        winUnavailable = true;
      }
    } catch {
      winUnavailable = true;
    }
  }
  if (winUnavailable) {
    await releaseSeenLocks();
    return errorResponse(
      "Seen quota verification temporarily unavailable. Please try again shortly.",
      503,
      { code: "QUOTA_GUARD_UNAVAILABLE" },
    );
  }
  if (!winAllowed) {
    await releaseSeenLocks();
    return jsonResponse({
      success: true,
      duplicate: true,
      windowCapped: true,
      windowCap: winLimit,
      windowCount: winCount,
      resetInSeconds: winResetSec,
    });
  }

  // Check campaign budget exhaustion BEFORE burning used:feed_progress, recording impressions,
  // or incrementing monetization_clicks. Mutual target views and platform posts MUST NEVER
  // touch or be blocked by paid ad:budget_rem!
  let budgetReserved = false;
  if (!isPlatformPost && !isMutualView) {
    const budgetSlot = await reserveEdgeAdBudgetSlot(adId, activeAd);
    const dbExhausted =
      !budgetSlot.reserved &&
      !budgetSlot.exhausted &&
      Number(activeAd.impressions || 0) > 0 &&
      Number(activeAd.impression_count || 0) >= Number(activeAd.impressions || 0);
    if (budgetSlot.exhausted || dbExhausted) {
      await Promise.allSettled([
        archiveExhaustedAd(
          supabase,
          activeAd,
          Math.max(Number(activeAd.impression_count || 0), Number(activeAd.impressions || 0)),
        ),
        upstashPipeline([
          ["DEL", `ad:detail:${adId}`],
          ["DEL", "campaigns:shared_pool:v1"],
        ]).catch(() => null),
      ]);
      await releaseSeenLocks();
      return errorResponse(
        "This campaign has already reached its purchased impression limit.",
        400,
        { code: "CAMPAIGN_COMPLETED", exhausted: true },
      );
    }
    budgetReserved = budgetSlot.reserved;
  }

  // Unified 2h+5m (7500s) feed progress burn matching POST /api/monetize & POST /api/earn
  // ONLY after all eligibility & budget checks pass so rejected / exhausted / owner /
  // frequency-capped / 8h-capped requests never falsely tell /api/earn that progress was counted!
  let burnedProgressKey = "";
  let burnedProgressInDb = false;
  if (skipProgressBecauseMutual && earlyProgressHash) {
    const paidKey = `used:feed_progress_paid:${earlyProgressHash}`;
    const paidClaimRes = await upstashPipeline([
      ["SET", paidKey, "1", "EX", 7500, "NX"],
    ]).catch(() => null);
    let paidStatus: "ok" | "duplicate" | "unavailable" = "unavailable";
    if (
      paidClaimRes &&
      Array.isArray(paidClaimRes) &&
      paidClaimRes.length >= 1 &&
      paidClaimRes[0] &&
      typeof paidClaimRes[0] === "object" &&
      !Array.isArray(paidClaimRes[0]) &&
      !paidClaimRes[0].error &&
      "result" in paidClaimRes[0]
    ) {
      paidStatus = paidClaimRes[0].result === "OK" ? "ok" : "duplicate";
    } else {
      const dbPaid = await dbAcquireReplayGuard(supabase, {
        setNx: [{ key: paidKey, value: "1", ttlSeconds: 7500 }],
      });
      if (dbPaid.ok) {
        paidStatus = "ok";
        burnedProgressKey = paidKey;
        burnedProgressInDb = true;
      } else {
        paidStatus = dbPaid.unavailable ? "unavailable" : "duplicate";
      }
    }
    if (paidStatus === "unavailable") {
      if (budgetReserved) {
        await releaseEdgeAdBudgetSlot(adId);
      }
      await releaseSeenLocks();
      return errorResponse(
        "Replay verification temporarily unavailable. Please try again in a moment.",
        503,
        { code: "REPLAY_GUARD_UNAVAILABLE" },
      );
    }
    if (paidStatus === "duplicate") {
      if (budgetReserved) {
        await releaseEdgeAdBudgetSlot(adId);
      }
      await releaseSeenLocks();
      return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
    }
  } else {
    const burnMeta: { usedDb?: boolean } = {};
    const progressStatus = await tryBurnEdgeFeedProgressWithStatus(token, 7500, supabase, burnMeta);
    if (progressStatus === "ok" && burnMeta.usedDb && earlyProgressHash) {
      burnedProgressKey = `used:feed_progress:${earlyProgressHash}`;
      burnedProgressInDb = true;
    }
    if (progressStatus === "unavailable") {
      if (budgetReserved) {
        await releaseEdgeAdBudgetSlot(adId);
      }
      await releaseSeenLocks();
      return errorResponse(
        "Replay verification temporarily unavailable. Please try again in a moment.",
        503,
        { code: "REPLAY_GUARD_UNAVAILABLE" },
      );
    }
    if (progressStatus === "duplicate") {
      if (budgetReserved) {
        await releaseEdgeAdBudgetSlot(adId);
      }
      await releaseSeenLocks();
      return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
    }
  }

  const hasRedisWriteBehindConfig =
    Boolean(
      (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
        (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
    ) &&
    !(typeof isUpstashQuotaCircuitOpen === "function" && isUpstashQuotaCircuitOpen());

  let seenRpcRes: unknown = null;
  let seenRpcErr: unknown = null;
  let clickProgRaw: unknown = null;
  let clickProgErr: unknown = null;
  let usedRedisWriteBehind = false;
  let bufferedImpressionCount: number | undefined;
  let bufferedMutualImpressionCount: number | undefined;
  const seenViewerGeo = extractViewerGeoFromHeadersEdge(req);

  if (hasRedisWriteBehindConfig) {
    // Parity with Web recordCoalescedAdSeen (Rec #19 / MAM #10):
    // Buffer ad counter + `<adId>|<email>` into sharded Redis write-behind hashes
    // (`buffer:{user_ad_impressions}` drained by `record_user_ad_impressions_batch`,
    // keeping `ad_impressions`, `ad_cohort_counters`, and `user_monetization_daily` in sync).
    // Fail closed (503) if the awaited Redis write fails; do NOT call `record_ad_seen` here
    // to prevent double-counting `impression_count` / `user_monetization_daily`.
    const userImpField = `${adId}|${cleanEmail}`;
    const adImpKey = resolveBufferShardKeyEdge(
      isMutualView ? "buffer:{ad_mutual_impressions}" : "buffer:{ad_impressions}",
      adId,
    );
    const userImpKey = resolveBufferShardKeyEdge("buffer:{user_ad_impressions}", userImpField);
    const seenGeoCmds = buildGeoPipelineCommandsEdge(adId, seenViewerGeo, "view", 1);
    const writeBehindRes = await upstashPipeline([
      ["HINCRBY", adImpKey, adId, 1],
      ["HINCRBY", userImpKey, userImpField, 1],
      ...seenGeoCmds,
    ]).catch(() => null);
    const writeBehindOk = Boolean(
      Array.isArray(writeBehindRes) &&
        writeBehindRes.length >= 2 &&
        writeBehindRes
          .slice(0, 2)
          .every(
            (entry) =>
              entry &&
              typeof entry === "object" &&
              !Array.isArray(entry) &&
              !entry.error &&
              "result" in entry,
          ),
    );
    if (!writeBehindOk) {
      if (seenGeoCmds.length > 0 && Array.isArray(writeBehindRes) && writeBehindRes.length > 2) {
        compensateGeoPipelineEdge(seenGeoCmds, writeBehindRes.slice(2, 2 + seenGeoCmds.length));
      }
      if (budgetReserved) {
        await releaseEdgeAdBudgetSlot(adId);
      }
      if (burnedProgressInDb && burnedProgressKey) {
        await dbReleaseReplayGuard(supabase, [burnedProgressKey], "1");
      } else if (earlyProgressHash) {
        await upstashPipeline([
          [
            "DEL",
            skipProgressBecauseMutual
              ? `used:feed_progress_paid:${earlyProgressHash}`
              : `used:feed_progress:${earlyProgressHash}`,
          ],
        ]).catch(() => null);
      }
      await releaseSeenLocks();
      return errorResponse("Failed to record ad view. Please retry shortly.", 503, {
        code: "SEEN_RECORD_UNAVAILABLE",
      });
    }
    usedRedisWriteBehind = true;
    if (seenGeoCmds.length > 0 && Array.isArray(writeBehindRes)) {
      reconcileGeoTailEdge(
        supabase,
        adId,
        seenViewerGeo,
        "view",
        seenGeoCmds,
        writeBehindRes.slice(2, 2 + seenGeoCmds.length),
      );
    }
    if (isMutualView) {
      bufferedImpressionCount = Number(activeAd.impression_count || 0);
      const baseMutual = Number(activeAd.mutual_impression_count || 0);
      bufferedMutualImpressionCount =
        rawMutualTargets.length > 0
          ? Math.min(rawMutualTargets.length, baseMutual + 1)
          : baseMutual + 1;
    } else {
      bufferedImpressionCount = Number(activeAd.impression_count || 0) + 1;
      if (
        !isPlatformPost &&
        Number(activeAd.impressions || 0) > 0 &&
        bufferedImpressionCount >= Number(activeAd.impressions || 0)
      ) {
        await upstashPipeline([
          ["DEL", `ad:detail:${adId}`],
          ["DEL", "campaigns:shared_pool:v1"],
        ]).catch(() => null);
      }
    }

    if (!skipProgressBecauseMutual) {
      const progOut = await supabase.rpc("increment_user_click_progress", {
        p_email: cleanEmail,
        p_count: 1,
      });
      clickProgRaw = progOut?.data;
      clickProgErr = progOut?.error;
    }
  } else {
    // Fallback when Upstash Redis is unconfigured or quota circuit is open:
    // On pre-migration DBs (missing mutual_impression_count), skip calling legacy record_ad_seen
    // for mutual views so paid impression_count is NEVER polluted by a mutual view.
    const skipLegacyRpcForPreMigrationMutual = isMutualView && !hasMutualImpressionColumn;
    const [seenOut, progOut] = await Promise.all([
      skipLegacyRpcForPreMigrationMutual
        ? Promise.resolve({ data: null, error: { message: "pre_migration_mutual_fallback" } })
        : supabase.rpc("record_ad_seen", { p_ad_id: adId, p_user_email: cleanEmail }),
      skipProgressBecauseMutual
        ? Promise.resolve({ data: null, error: null })
        : supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 }),
    ]);
    seenRpcRes = seenOut?.data;
    seenRpcErr = seenOut?.error;
    clickProgRaw = progOut?.data;
    clickProgErr = progOut?.error;
  }
  if (clickProgErr) {
    console.warn("[handleSeenAction] increment_user_click_progress failed, using DB fallback:", {
      email: cleanEmail,
      error: clickProgErr,
    });
  }
  const clickProg = clickProgErr ? null : clickProgRaw;

  const seenFailed =
    !usedRedisWriteBehind &&
    Boolean(
      seenRpcErr ||
        seenRpcRes === false ||
        (typeof seenRpcRes === "object" && seenRpcRes !== null && (seenRpcRes as { success?: boolean }).success === false),
    );

  let impressionCount: number | undefined = usedRedisWriteBehind
    ? bufferedImpressionCount
    : !seenFailed &&
        typeof seenRpcRes === "object" &&
        seenRpcRes !== null &&
        typeof (seenRpcRes as { impression_count?: number }).impression_count === "number"
      ? Number((seenRpcRes as { impression_count: number }).impression_count)
      : undefined;
  let mutualImpressionCount: number | undefined = usedRedisWriteBehind
    ? bufferedMutualImpressionCount
    : !seenFailed &&
        typeof seenRpcRes === "object" &&
        seenRpcRes !== null &&
        typeof (seenRpcRes as { mutual_impression_count?: number }).mutual_impression_count === "number"
      ? Number((seenRpcRes as { mutual_impression_count: number }).mutual_impression_count)
      : undefined;

  let seenFallbackFailed = false;
  if (!usedRedisWriteBehind && seenFailed) {
    const nowIso = new Date().toISOString();
    const todayUtc = nowIso.slice(0, 10);
    if (impBefore?.id) {
      const lastDate = impBefore.last_viewed_at ? String(impBefore.last_viewed_at).slice(0, 10) : "";
      const nextToday = lastDate === todayUtc ? Number(impBefore.today_view_count || 0) + 1 : 1;
      await supabase
        .from("ad_impressions")
        .update({
          view_count: Number(impBefore.view_count || 0) + 1,
          today_view_count: nextToday,
          last_viewed_at: nowIso,
        })
        .eq("id", impBefore.id);
    } else {
      const insertUserId =
        seenUserId ||
        (typeof userBefore?.id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userBefore.id.trim())
          ? userBefore.id.trim().toLowerCase()
          : await resolveUserIdByEmailEdge(supabase, cleanEmail));
      await supabase.from("ad_impressions").insert({
        ad_id: adId,
        user_email: cleanEmail,
        ...(insertUserId ? { user_id: insertUserId } : {}),
        view_count: 1,
        today_view_count: 1,
        last_viewed_at: nowIso,
      });
    }

    if (isMutualView) {
      impressionCount = Number(activeAd.impression_count || 0);
      if (hasMutualImpressionColumn) {
        const { data: mutualBulkData, error: mutualBulkErr } = await supabase.rpc(
          "increment_ad_mutual_impressions_bulk",
          { p_ad_id: adId, p_delta: 1 },
        );
        if (mutualBulkErr) {
          seenFallbackFailed = true;
          console.error("[handleSeenAction] increment_ad_mutual_impressions_bulk failed:", {
            adId,
            error: mutualBulkErr,
          });
        } else {
          const mutualRow = Array.isArray(mutualBulkData) ? mutualBulkData[0] : mutualBulkData;
          const nextMutualVal = Number(
            (mutualRow as { new_mutual_impression_count?: number } | null)?.new_mutual_impression_count,
          );
          if (Number.isFinite(nextMutualVal) && nextMutualVal >= 0) {
            mutualImpressionCount = nextMutualVal;
          }
        }
      }
    } else {
      const { data: impBulkData, error: impBulkErr } = await supabase.rpc(
        "increment_ad_impressions_bulk",
        { p_ad_id: adId, p_delta: 1 },
      );
      if (impBulkErr) {
        seenFallbackFailed = true;
        console.error("[handleSeenAction] increment_ad_impressions_bulk failed:", {
          adId,
          error: impBulkErr,
        });
        if (budgetReserved) {
          await releaseEdgeAdBudgetSlot(adId);
          budgetReserved = false;
        }
      } else {
        const impRow = Array.isArray(impBulkData) ? impBulkData[0] : impBulkData;
        const parsedImp = Number(
          (impRow as { new_impression_count?: number } | null)?.new_impression_count,
        );
        if (Number.isFinite(parsedImp) && parsedImp >= 0) {
          impressionCount = parsedImp;
        }
        const isExhausted =
          !activeAd.is_admin_post &&
          Boolean((impRow as { is_exhausted?: boolean } | null)?.is_exhausted);
        if (isExhausted) {
          await Promise.allSettled([
            archiveExhaustedAd(
              supabase,
              activeAd,
              Number(impressionCount ?? activeAd.impressions ?? 0),
            ),
            upstashPipeline([
              ["DEL", `ad:detail:${adId}`],
              ["DEL", "campaigns:shared_pool:v1"],
            ]).catch(() => null),
          ]);
        }
      }
    }
  } else if (!usedRedisWriteBehind && impressionCount === undefined) {
    impressionCount = isMutualView
      ? Number(activeAd.impression_count || 0)
      : Number(activeAd.impression_count || 0) + 1;
  }
  if (!usedRedisWriteBehind && !seenFallbackFailed) {
    scheduleGeoDeltaEdge(supabase, adId, seenViewerGeo, "view", false);
  }

  if (
    !usedRedisWriteBehind &&
    !isPlatformPost &&
    !isMutualView &&
    typeof seenRpcRes === "object" &&
    seenRpcRes !== null &&
    (seenRpcRes as { is_exhausted?: boolean }).is_exhausted === true
  ) {
    await Promise.allSettled([
      archiveExhaustedAd(supabase, activeAd, Number(impressionCount ?? activeAd.impressions ?? 0)),
      upstashPipeline([
        ["DEL", `ad:detail:${adId}`],
        ["DEL", "campaigns:shared_pool:v1"],
      ]).catch(() => null),
    ]);
  }

  let milestoneNotified = false;
  let monetizationUnlocked = false;
  let atwUpgraded = false;
  const initProgRow = Array.isArray(clickProg) ? clickProg[0] : clickProg;
  let nextClicks =
    typeof clickProg === "number" && Number.isFinite(clickProg)
      ? Math.floor(clickProg)
      : Number(initProgRow?.new_click_count ?? initProgRow?.clicks ?? 0);
  let isMonetized: boolean | undefined;
  let atwTier: string | undefined;
  let holdingCap: number | null | undefined;
  if (userBefore && !skipProgressBecauseMutual) {
    const synced = await syncUserClickMilestone(supabase, cleanEmail, userBefore, clickProg);
    nextClicks = synced.nextClicks;
    milestoneNotified = synced.milestoneNotified;
    monetizationUnlocked = synced.monetizationUnlocked;
    atwUpgraded = synced.atwUpgraded;
    const atwAfter = computeAtwTierDetails({
      email: cleanEmail,
      clicks: nextClicks,
      attentionWorthScore: userBefore.attention_worth_score,
      currentTier: userBefore.atw_tier,
      isAffiliate: userBefore.is_affiliate,
      isCareer: userBefore.is_career,
    });
    isMonetized = synced.isMonetized;
    atwTier = atwAfter.tier;
    holdingCap = atwAfter.isUnlimited ? null : atwAfter.holdingCap;
  } else if (userBefore && skipProgressBecauseMutual) {
    nextClicks = Number(userBefore.monetization_clicks || 0);
    const hasCancelledSkip = Boolean(userBefore.has_cancelled_monetization);
    const isExemptSkip = Boolean(
      userBefore.is_affiliate || userBefore.is_career || AFFILIATE_EMAILS.has(cleanEmail),
    );
    isMonetized =
      !hasCancelledSkip &&
      (isExemptSkip ||
        ["true", "yes", "1", "t"].includes(String(userBefore.monetized || "").toLowerCase()) ||
        nextClicks >= 500);
    const atwAfter = computeAtwTierDetails({
      email: cleanEmail,
      clicks: nextClicks,
      attentionWorthScore: userBefore.attention_worth_score,
      currentTier: userBefore.atw_tier,
      isAffiliate: userBefore.is_affiliate,
      isCareer: userBefore.is_career,
    });
    atwTier = atwAfter.tier;
    holdingCap = atwAfter.isUnlimited ? null : atwAfter.holdingCap;
  }

  // Unified Redis cache sync matching Web /api/seen & lib/impressions/coalescer.ts
  const syncNowIso = new Date().toISOString();
  const syncToday = syncNowIso.slice(0, 10);
  const newLifetimeViews = currentViews + 1;
  const markSeenAds =
    isMutualView || (!isPlatformPost && newLifetimeViews >= maxPossibleCap);
  const seenSyncCmds: Array<Array<string | number>> = [
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `monetize:status:v2:${cleanEmail}`],
    ["DEL", `monetize:status:${cleanEmail}`],
    ...(!skipProgressBecauseMutual
      ? [["SET", `user:live_clicks:v2:${cleanEmail}`, String(nextClicks), "EX", 86400 * 30]]
      : []),
    ["HINCRBY", `user:freq_lifetime:${cleanEmail}`, adId, 1],
    ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
    ["HINCRBY", `user:freq:${cleanEmail}:${syncToday}`, adId, 1],
    ["EXPIRE", `user:freq:${cleanEmail}:${syncToday}`, 86400 * 2],
    ["HINCRBY", `user:pacing:${cleanEmail}:${syncToday}`, adId, 1],
    ["EXPIRE", `user:pacing:${cleanEmail}:${syncToday}`, 86400],
    ["HSET", `user:last_viewed:${cleanEmail}`, adId, syncNowIso],
    ["EXPIRE", `user:last_viewed:${cleanEmail}`, 86400 * 60],
  ];
  if (markSeenAds) {
    seenSyncCmds.push(
      ["SADD", `seen:ads:${cleanEmail}`, adId],
      ["EXPIRE", `seen:ads:${cleanEmail}`, 86400 * 60],
    );
  }
  await upstashPipeline(seenSyncCmds).catch(() => {});

  return jsonResponse({
    success: true,
    clicksCount: nextClicks || undefined,
    impressionCount,
    seen: impressionCount,
    isMutualView,
    ...(typeof mutualImpressionCount === "number" ? { mutualImpressionCount } : {}),
    isMonetized,
    atwTier,
    holdingCap,
    milestoneNotified,
    monetizationUnlocked,
    atwUpgraded,
  });
}

export async function handleViewStartAction(
  adId: string,
  cleanEmail: string,
  requestedEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const { token, servedAtRaw } = extractFeedTokenParams(body);
  const candidateSecrets = getEarnSigningCandidateSecrets();
  const secret = getEarnSigningSecret() || candidateSecrets[0] || "";

  const nowMs = Date.now();
  const parsedServedAt = Number.parseInt(String(servedAtRaw ?? ""), 10);
  if (
    !token ||
    !Number.isFinite(parsedServedAt) ||
    parsedServedAt > nowMs + 60_000 ||
    nowMs - parsedServedAt > 1_800_000
  ) {
    return jsonResponse(
      {
        success: false,
        code: "TOKEN_EXPIRED",
        error: "Valid feed token and servedAt are required to start view timer.",
      },
      403,
    );
  }

  if (!secret || candidateSecrets.length === 0) {
    return jsonResponse(
      {
        success: false,
        code: "SERVER_MISCONFIGURED",
        error: "Earn verification secret is not configured.",
      },
      500,
    );
  }

  const payloads = [
    `${adId}:${cleanEmail}:${servedAtRaw}`,
    ...(requestedEmail ? [`${adId}:${requestedEmail}:${servedAtRaw}`] : []),
  ];
  let valid = false;
  for (const cand of candidateSecrets) {
    for (const p of payloads) {
      if (await verifyHmacToken(token, p, cand)) {
        valid = true;
        break;
      }
    }
    if (valid) break;
  }
  if (!valid) {
    return jsonResponse(
      {
        success: false,
        code: "INVALID_TOKEN",
        error: "Cryptographic feed token verification failed.",
      },
      403,
    );
  }

  // Server-authoritative view start timestamp — never allow client debounceMs backdating
  const viewStartedAt = nowMs;
  const viewToken = await signHmacToken(
    `view:${adId}:${cleanEmail}:${viewStartedAt}:${servedAtRaw}`,
    secret,
  );

  return jsonResponse({
    success: true,
    viewStartedAt,
    viewToken,
    servedAt: parsedServedAt,
  });
}
