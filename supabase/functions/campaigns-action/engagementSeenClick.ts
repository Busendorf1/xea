import { resolveBufferShardKeyEdge } from "../_shared/bufferShards.ts";
import {
  buildGeoPipelineCommandsEdge,
  compensateGeoPipelineEdge,
  extractViewerGeoFromHeadersEdge,
  reconcileGeoTailEdge,
  scheduleGeoDeltaEdge,
} from "../_shared/geoDistribution.ts";
import { isCtaButtonAllowedForCategoryEdge } from "../_shared/adPricing.ts";
import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { evaluateKinematics } from "../_shared/kinematics.ts";
import {
  checkEdgeRateLimit,
  isUpstashQuotaCircuitOpen,
  releaseEdgeLocalRateLimit,
  upstashPipeline,
} from "../_shared/rateLimit.ts";
import {
  dbAcquireReplayGuard,
  dbCheckReplayGuardKeys,
  dbIncrReplayGuard,
  dbReleaseReplayGuard,
} from "../_shared/replayGuardDb.ts";
import { buildEdgeTelemetryReplayKeys } from "../_shared/telemetryReplay.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targeting.ts";
import {
  consumeEightHourWindowQuotaEdge,
  resolveDailyRetargetMultiplierEdge,
} from "../_shared/eightHourWindowCap.ts";
import {
  applySeenFallbackWrites,
  evictExhaustedAdCachesEdge,
  finalizeSeenUserProgress,
  handleRecordHighlightImpression,
  releaseCampaignBudgetSlotEdge,
  reserveCampaignBudgetSlotEdge,
  tryBufferEdgeUserClickProgress,
  tryBurnSeenFeedProgressWithStatus,
  verifySignedFeedTokenEdge,
} from "./engagementHelpers.ts";

export { handleRecordHighlightImpression };

const CLICK_TYPE_CANONICAL_MAP: Record<string, string> = {
  phone: "phone",
  whatsapp: "whatsapp",
  website: "website",
  visit_website: "website",
  brand_visit: "website",
  share: "share",
  email: "email",
  ios: "ios",
  android: "android",
  read_more: "read_more",
  watch_now: "watch_now",
  action_watch_now: "watch_now",
  poll: "poll",
  poll_vote: "poll",
  product_cta: "product_cta",
  card: "product_cta",
  buy: "product_cta",
  buy_now: "product_cta",
  shop: "product_cta",
  order: "product_cta",
  get: "product_cta",
  add: "product_cta",
  book: "product_cta",
  comment: "product_cta",
  learn_more: "product_cta",
  sign_up: "product_cta",
  download: "product_cta",
  apply: "product_cta",
  contact: "product_cta",
};

const CLICK_COLUMN_MAP: Record<string, string> = {
  phone: "clicks_phone",
  whatsapp: "clicks_whatsapp",
  website: "clicks_website",
  share: "clicks_share",
  email: "clicks_email",
  ios: "clicks_ios",
  android: "clicks_android",
  read_more: "clicks_read_more",
  watch_now: "clicks_watch_now",
  product_cta: "clicks_product_cta",
  poll: "clicks_poll",
};

const ALLOWED_ACCESSIBLE_TRIGGERS_EDGE = new Set([
  "assistive_tech",
  "keyboard",
  "no_pointer_coords",
]);
const ACCESSIBLE_RATE_INCR_LUA_EDGE = `
local c = redis.call('INCR', KEYS[1])
if c == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
if c > tonumber(ARGV[2]) then
  redis.call('DECR', KEYS[1])
  return {0, c - 1}
end
return {1, c}
`;

function parseAccessibleTriggerEdge(body: Record<string, unknown>): string | null {
  if (body?.isTrusted === false) return null;
  if (
    body?.telemetry !== undefined &&
    (!Array.isArray(body?.telemetry) || body.telemetry.length > 0)
  ) {
    return null;
  }
  if (typeof body?.accessibleTrigger !== "string") return null;
  const clean = body.accessibleTrigger.trim().toLowerCase();
  return ALLOWED_ACCESSIBLE_TRIGGERS_EDGE.has(clean) ? clean : null;
}

export async function handleRecordSeen(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  req?: Request,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  if (!adId) return errorResponse("Ad ID is required.", 400);

  const isBookmarkSource =
    String(body?.source || "").toLowerCase().trim() === "bookmark" ||
    Boolean(body?.isBookmarkView);
  if (isBookmarkSource) {
    return jsonResponse({
      success: true,
      duplicate: true,
      bookmarkViewsDisabled: true,
      windowCapped: true,
    });
  }

  const seenRate = await checkEdgeRateLimit(`seen_user:${cleanEmail}`, 60, 60);
  if (!seenRate.allowed) {
    return errorResponse("Too many impression updates. Please wait a moment.", 429, {
      retryAfter: seenRate.retryAfter,
    });
  }

  const tokenCheck = await verifySignedFeedTokenEdge({
    supabase,
    adId,
    cleanEmail,
    body,
    incrementFraudOnMissingToken: false,
  });
  if (!tokenCheck.ok) return tokenCheck.response;
  const { token, nowMs, tokenScope } = tokenCheck;

  // Cryptographically enforce bookmark non-earnable / non-seen rule even if client strips source flag
  if (tokenScope === "bookmark") {
    return jsonResponse({
      success: true,
      duplicate: true,
      bookmarkViewsDisabled: true,
      windowCapped: true,
    });
  }

  // Unified cooldown & anti-bot pacing check matching Web /api/seen
  // Early read-only EXISTS check on used:feed_progress (never burns before eligibility + budget checks pass!)
  const seenLockKey = `lock:click:${cleanEmail}:${adId}:seen`;
  const seenPaceKey = `lock:seen_pace:${cleanEmail}`;
  const tokenHashBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)).catch(() => null);
  const earlyProgressHash = tokenHashBuf
    ? Array.from(new Uint8Array(tokenHashBuf)).map((b) => b.toString(16).padStart(2, "0")).join("")
    : "";
  const preSeenCmds: Array<Array<string | number>> = [
    ["GET", `user:cooldown:${cleanEmail}`],
    ["SET", seenLockKey, "1", "EX", 3, "NX"],
    ["SET", seenPaceKey, "1", "PX", 250, "NX"],
    ["HGET", `user:freq_lifetime:${cleanEmail}`, adId],
    ...(earlyProgressHash
      ? [
          ["EXISTS", `used:feed_progress:${earlyProgressHash}`],
          // Read-only check at tail index 5 so indices 0..4 stay backwards-compatible;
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
  const preSeenInvalid =
    !preSeenRes ||
    !Array.isArray(preSeenRes) ||
    preSeenRes.length < 4 ||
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
      return jsonResponse({
        success: true,
        duplicate: true,
        ...(dbLock.conflictKey === seenPaceKey ? { paceLimited: true } : {}),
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
    if (earlyProgressHash && preSeenRes.length >= 6 && !preSeenRes[5]?.error && Number(preSeenRes[5]?.result || 0) > 0) {
      await releaseSeenLocks();
      return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
    }
    if (earlyProgressHash && preSeenRes.length >= 5 && !preSeenRes[4]?.error && Number(preSeenRes[4]?.result || 0) > 0) {
      await releaseSeenLocks();
      return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
    }
  }

  const [{ data: user }, adQueryRes] = await Promise.all([
    supabase
      .from("users")
      .select(
        "id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career, ad_account_status, is_blocked, blocked_until",
      )
      .eq("email", cleanEmail)
      .maybeSingle(),
    supabase
      .from("addsactive")
      .select("id, user_id, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, retarget_spec, is_ad_credit_campaign, unmonetized_only")
      .eq("id", adId)
      .maybeSingle(),
  ]);

  let activeAdRow = adQueryRes?.data;
  let hasMutualImpressionColumn = true;
  if (adQueryRes?.error && !activeAdRow) {
    hasMutualImpressionColumn = false;
    const fb = await supabase
      .from("addsactive")
      .select("id, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at")
      .eq("id", adId)
      .maybeSingle();
    activeAdRow = fb?.data;
  }

  if (!user || user.ad_account_status === "deactivated") {
    await releaseSeenLocks();
    return errorResponse("Account not active.", 403);
  }
  if (user.id) {
    primeUserIdCacheEdge(cleanEmail, String(user.id));
  }
  if (user.is_blocked && (!user.blocked_until || new Date(user.blocked_until).getTime() > nowMs)) {
    await releaseSeenLocks();
    return errorResponse("Your account is currently blocked.", 403, { code: "ACCOUNT_BLOCKED" });
  }
  if (!activeAdRow || activeAdRow.is_paused || activeAdRow.completed_at) {
    await releaseSeenLocks();
    return errorResponse("Active campaign not found.", 404);
  }
  if (activeAdRow.user_email && String(activeAdRow.user_email).toLowerCase().trim() === cleanEmail) {
    await releaseSeenLocks();
    return jsonResponse({ success: true, isOwner: true });
  }

  // Ad-credit campaigns are strictly unmonetized-only, zero cash payout, sharded +1 monetization_clicks
  if (activeAdRow.is_ad_credit_campaign === true || activeAdRow.unmonetized_only === true) {
    const creditSeenBurnMeta: { usedDb?: boolean; owner?: string } = {};
    const progressStatusCredit = await tryBurnSeenFeedProgressWithStatus(token, supabase, creditSeenBurnMeta);
    if (progressStatusCredit === "unavailable") {
      await releaseSeenLocks();
      return errorResponse("Replay verification temporarily unavailable.", 503, { code: "REPLAY_GUARD_UNAVAILABLE" });
    }
    if (progressStatusCredit === "duplicate") {
      await releaseSeenLocks();
      return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
    }
    let rolledBackCreditSeen = false;
    const rollbackCreditSeenBurn = async () => {
      if (rolledBackCreditSeen || !earlyProgressHash) return;
      rolledBackCreditSeen = true;
      const key = `used:feed_progress:${earlyProgressHash}`;
      if (creditSeenBurnMeta.usedDb && creditSeenBurnMeta.owner) {
        await dbReleaseReplayGuard(supabase, [key], creditSeenBurnMeta.owner);
        return;
      }
      await upstashPipeline([["DEL", key]]).catch(() => null);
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
      await rollbackCreditSeenBurn();
      await releaseSeenLocks();
      throw rpcThrown;
    }
    if (cErr || !cRes || cRes.success === false) {
      await rollbackCreditSeenBurn();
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
      await evictExhaustedAdCachesEdge(adId, activeAdRow);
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

  const rawMutualTargets = Array.isArray(activeAdRow.mutual_targets)
    ? activeAdRow.mutual_targets
    : typeof activeAdRow.mutual_targets === "string"
      ? activeAdRow.mutual_targets
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const isMutualView = rawMutualTargets.some(
    (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
  );

  const broadeningPlan = computeCampaignBroadeningPlanEdge(activeAdRow, nowMs) as {
    effectiveUserCap?: number;
    maxPossibleUserCap?: number;
    dailyUserCap?: number;
  };
  const seenUserId =
    cachedLifetimeViews === null
      ? await resolveUserIdByEmailEdge(supabase, cleanEmail)
      : null;
  let seenImpQuery =
    cachedLifetimeViews === null
      ? supabase
          .from("ad_impressions")
          .select("view_count")
          .eq("ad_id", adId)
      : null;
  if (seenImpQuery) {
    seenImpQuery = seenUserId
      ? seenImpQuery.eq("user_id", seenUserId)
      : seenImpQuery.eq("user_email", cleanEmail);
  }
  const { data: impBefore, error: impBeforeErr } = seenImpQuery
    ? await seenImpQuery.maybeSingle()
    : { data: null, error: null };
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
  const isPlatformPost = Boolean(
    activeAdRow.is_admin_post ||
      !activeAdRow.cost_per_impression ||
      Number(activeAdRow.cost_per_impression) <= 0 ||
      !activeAdRow.impressions ||
      Number(activeAdRow.impressions) <= 0,
  );
  let capBefore = isMutualView
    ? 1
    : Math.max(1, Number(broadeningPlan.effectiveUserCap || activeAdRow.user_frequency_cap || 1));
  let maxPossibleCap = isMutualView
    ? 1
    : Math.max(capBefore, Number(broadeningPlan.maxPossibleUserCap || capBefore));
  let savedSeenCapBoosted = false;
  if (!isMutualView && activeAdRow?.retarget_spec && typeof activeAdRow.retarget_spec === "object" && !Array.isArray(activeAdRow.retarget_spec)) {
    const uuidReEdge = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rSpec = activeAdRow.retarget_spec as Record<string, unknown>;
    const rAdvId = typeof rSpec.advertiserId === "string" ? rSpec.advertiserId.trim().toLowerCase() : "";
    const rFreq = Math.max(1, Math.min(5_000_000, Math.floor(Number(rSpec.savedFrequencyCap ?? rSpec.saved_frequency_cap ?? 1) || 1)));
    const adOwnerEmailSeen = activeAdRow.user_email
      ? String(activeAdRow.user_email).toLowerCase().trim()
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
      typeof activeAdRow.user_id === "string" && uuidReEdge.test(activeAdRow.user_id.trim())
        ? activeAdRow.user_id.trim().toLowerCase()
        : adOwnerEmailSeen && uuidReEdge.test(rAdvId) && (rFreq > capBefore || isRetargetOnly)
          ? await resolveUserIdByEmailEdge(supabase, adOwnerEmailSeen).catch(() => null)
          : null;
    const savedViewerId =
      typeof user.id === "string" && uuidReEdge.test(user.id.trim())
        ? user.id.trim().toLowerCase()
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
          const adCreatedRaw = (activeAdRow as Record<string, unknown>).created_at;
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

  // Enforce 8-hour anti-farming cap (`2 * X` per `(user, ad, "seen")`) matching Web /api/seen
  const safeDaysSeen = Math.max(
    1,
    Math.min(365, Math.floor(Number((activeAdRow as Record<string, unknown>).campaign_days ?? 1) || 1)),
  );
  const baseSeenMultiplier = resolveDailyRetargetMultiplierEdge(activeAdRow);
  const seenMultiplier = savedSeenCapBoosted
    ? Math.max(baseSeenMultiplier, Math.ceil(capBefore / safeDaysSeen))
    : baseSeenMultiplier;
  const seenQuota = await consumeEightHourWindowQuotaEdge({
    supabase,
    adId,
    userEmail: cleanEmail,
    channel: "seen",
    dailyRetargetMultiplier: seenMultiplier,
  });
  if (seenQuota.unavailable) {
    await releaseSeenLocks();
    return errorResponse(
      "Seen quota verification temporarily unavailable. Please try again shortly.",
      503,
      { code: "QUOTA_GUARD_UNAVAILABLE" },
    );
  }
  if (!seenQuota.allowed) {
    await releaseSeenLocks();
    return jsonResponse({
      success: true,
      duplicate: true,
      windowCapped: true,
      windowCap: seenQuota.limit,
      windowCount: seenQuota.count,
      resetInSeconds: seenQuota.resetInSeconds,
    });
  }

  // Check campaign budget exhaustion BEFORE burning used:feed_progress, recording impressions,
  // or incrementing monetization_clicks. Mutual target views and platform posts MUST NEVER
  // touch or be blocked by paid ad:budget_rem!
  let budgetReserved = false;
  if (!isPlatformPost && !isMutualView) {
    const budgetCheck = await reserveCampaignBudgetSlotEdge(activeAdRow, adId);
    const dbExhausted =
      budgetCheck.fallbackToDbCounter &&
      Number(activeAdRow.impressions || 0) > 0 &&
      Number(activeAdRow.impression_count || 0) >= Number(activeAdRow.impressions || 0);
    if (budgetCheck.exhausted || dbExhausted) {
      await evictExhaustedAdCachesEdge(adId, activeAdRow);
      await releaseSeenLocks();
      return errorResponse(
        "This campaign has already reached its purchased impression limit.",
        400,
        { code: "CAMPAIGN_COMPLETED", exhausted: true },
      );
    }
    budgetReserved = budgetCheck.reserved;
  }

  // Burn used:feed_progress ONLY after all eligibility & budget checks pass so rejected /
  // exhausted / owner / frequency-capped / 8h-capped requests never falsely tell /api/earn
  // that progress was already counted!
  const seenBurnMeta: { usedDb?: boolean; owner?: string } = {};
  const progressStatus = await tryBurnSeenFeedProgressWithStatus(token, supabase, seenBurnMeta);
  if (progressStatus === "unavailable") {
    if (budgetReserved) {
      await releaseCampaignBudgetSlotEdge(adId);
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
      await releaseCampaignBudgetSlotEdge(adId);
    }
    await releaseSeenLocks();
    return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
  }

  const hasRedisWriteBehindConfig = (): boolean => {
    const hasConfig = Boolean(
      (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
        (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
    );
    if (!hasConfig) return false;
    if (typeof isUpstashQuotaCircuitOpen === "function" && isUpstashQuotaCircuitOpen()) {
      return false;
    }
    return true;
  };

  let seenRpcRes: unknown = null;
  let rpcErr: unknown = null;
  let clickProgressRaw: unknown = null;
  let clickProgressErr: unknown = null;
  let usedRedisWriteBehind = false;
  let bufferedImpressionCount: number | undefined;
  let bufferedMutualImpressionCount: number | undefined;
  const viewerGeo = extractViewerGeoFromHeadersEdge(req);

  if (hasRedisWriteBehindConfig()) {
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
    const geoCmds = buildGeoPipelineCommandsEdge(adId, viewerGeo, "view", 1);
    const writeBehindRes = await upstashPipeline([
      ["HINCRBY", adImpKey, adId, 1],
      ["HINCRBY", userImpKey, userImpField, 1],
      ...geoCmds,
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
      if (geoCmds.length > 0 && Array.isArray(writeBehindRes) && writeBehindRes.length > 2) {
        compensateGeoPipelineEdge(geoCmds, writeBehindRes.slice(2, 2 + geoCmds.length));
      }
      if (budgetReserved) {
        await releaseCampaignBudgetSlotEdge(adId);
      }
      if (seenBurnMeta.usedDb && seenBurnMeta.owner && earlyProgressHash) {
        await dbReleaseReplayGuard(supabase, [`used:feed_progress:${earlyProgressHash}`], seenBurnMeta.owner);
      } else if (earlyProgressHash) {
        await upstashPipeline([["DEL", `used:feed_progress:${earlyProgressHash}`]]).catch(() => null);
      }
      await releaseSeenLocks();
      return errorResponse("Failed to record ad view. Please retry shortly.", 503, {
        code: "SEEN_RECORD_UNAVAILABLE",
      });
    }
    usedRedisWriteBehind = true;
    if (geoCmds.length > 0 && Array.isArray(writeBehindRes)) {
      reconcileGeoTailEdge(
        supabase,
        adId,
        viewerGeo,
        "view",
        geoCmds,
        writeBehindRes.slice(2, 2 + geoCmds.length),
      );
    }
    if (isMutualView) {
      bufferedImpressionCount = Number(activeAdRow.impression_count || 0);
      const baseMutual = Number(activeAdRow.mutual_impression_count || 0);
      bufferedMutualImpressionCount =
        rawMutualTargets.length > 0
          ? Math.min(rawMutualTargets.length, baseMutual + 1)
          : baseMutual + 1;
    } else {
      bufferedImpressionCount = Number(activeAdRow.impression_count || 0) + 1;
      if (
        !isPlatformPost &&
        Number(activeAdRow.impressions || 0) > 0 &&
        bufferedImpressionCount >= Number(activeAdRow.impressions || 0)
      ) {
        await evictExhaustedAdCachesEdge(adId, activeAdRow);
      }
    }

    // Prefer Redis write-behind click progress when caches are warm (avoiding sync Postgres RPC).
    if (typeof tryBufferEdgeUserClickProgress === "function") {
      const bufferedSeenRes = await tryBufferEdgeUserClickProgress({
        cleanEmail,
        impressionCount: bufferedImpressionCount,
        isMutualView,
        mutualImpressionCount: bufferedMutualImpressionCount,
        adId,
        isPlatformPost,
        currentViews,
        maxPossibleCap,
        budgetAlreadyReserved: budgetReserved,
      });
      if (bufferedSeenRes) {
        return bufferedSeenRes;
      }
    }

    // Gate monetization_clicks increment strictly behind Redis write-behind succeeding.
    const progRes = await supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 });
    clickProgressRaw = progRes?.data;
    clickProgressErr = progRes?.error;
  } else {
    // Fallback when Upstash Redis is unconfigured or quota circuit is open:
    // On pre-migration DBs (missing mutual_impression_count), skip calling legacy record_ad_seen
    // for mutual views so paid impression_count is NEVER polluted by a mutual view.
    // Execute record_ad_seen FIRST; credit monetization_clicks ONLY after seen succeeds.
    const skipLegacyRpcForPreMigrationMutual = isMutualView && !hasMutualImpressionColumn;
    if (skipLegacyRpcForPreMigrationMutual) {
      rpcErr = { message: "pre_migration_mutual_fallback" };
    } else {
      const seenOut = await supabase.rpc("record_ad_seen", { p_ad_id: adId, p_user_email: cleanEmail });
      seenRpcRes = seenOut?.data;
      rpcErr = seenOut?.error;
    }
  }
  const seenFailed =
    !usedRedisWriteBehind &&
    Boolean(
      rpcErr ||
        seenRpcRes === false ||
        (typeof seenRpcRes === "object" && seenRpcRes !== null && (seenRpcRes as { success?: boolean }).success === false),
    );

  let impressionCount: number | undefined = usedRedisWriteBehind
    ? bufferedImpressionCount
    : !seenFailed && typeof seenRpcRes === "object" && seenRpcRes !== null && typeof (seenRpcRes as { impression_count?: number }).impression_count === "number"
      ? Number((seenRpcRes as { impression_count: number }).impression_count)
      : undefined;
  const mutualImpressionCount: number | undefined = usedRedisWriteBehind
    ? bufferedMutualImpressionCount
    : !seenFailed && typeof seenRpcRes === "object" && seenRpcRes !== null && typeof (seenRpcRes as { mutual_impression_count?: number }).mutual_impression_count === "number"
      ? Number((seenRpcRes as { mutual_impression_count: number }).mutual_impression_count)
      : undefined;

  if (!usedRedisWriteBehind && seenFailed) {
    impressionCount = await applySeenFallbackWrites({
      supabase,
      adId,
      cleanEmail,
      capBefore,
      isMutualView,
      hasMutualImpressionColumn,
    });
    if (impressionCount === undefined) {
      if (budgetReserved) {
        await releaseCampaignBudgetSlotEdge(adId);
        budgetReserved = false;
      }
      if (earlyProgressHash) {
        await upstashPipeline([["DEL", `used:feed_progress:${earlyProgressHash}`]]).catch(() => null);
      }
      await releaseSeenLocks();
      return errorResponse("Failed to record ad view. Please retry shortly.", 503, {
        code: "SEEN_RECORD_UNAVAILABLE",
      });
    }
  } else if (!usedRedisWriteBehind && impressionCount === undefined) {
    impressionCount = isMutualView
      ? Number(activeAdRow.impression_count || 0)
      : Number(activeAdRow.impression_count || 0) + 1;
  }

  // Only credit monetization_clicks after record_ad_seen / applySeenFallbackWrites succeeded!
  if (!usedRedisWriteBehind) {
    scheduleGeoDeltaEdge(supabase, adId, viewerGeo, "view", false);
    const progOut = await supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 });
    clickProgressRaw = progOut?.data;
    clickProgressErr = progOut?.error;
  }
  if (clickProgressErr) {
    console.warn("[handleRecordSeen] increment_user_click_progress failed, using DB fallback:", {
      email: cleanEmail,
      error: clickProgressErr,
    });
  }
  const clickProgress = clickProgressErr ? null : clickProgressRaw;

  if (
    !usedRedisWriteBehind &&
    !isPlatformPost &&
    !isMutualView &&
    typeof seenRpcRes === "object" &&
    seenRpcRes !== null &&
    (seenRpcRes as { is_exhausted?: boolean }).is_exhausted === true
  ) {
    await evictExhaustedAdCachesEdge(adId, activeAdRow);
  }

  return finalizeSeenUserProgress({
    supabase,
    user,
    cleanEmail,
    clickProgress,
    impressionCount,
    isMutualView,
    mutualImpressionCount,
    adId,
    isPlatformPost,
    currentViews,
    maxPossibleCap,
    budgetAlreadyReserved: budgetReserved,
  });
}

export async function handleRecordClick(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
  req?: Request,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawClickTypeInput =
    body?.clickType !== undefined && body?.clickType !== null && body?.clickType !== ""
      ? body.clickType
      : body?.click_type !== undefined && body?.click_type !== null && body?.click_type !== ""
      ? body.click_type
      : "product_cta";
  const rawClickType =
    typeof rawClickTypeInput === "string" ? rawClickTypeInput.toLowerCase().trim() : "";
  if (!adId || !rawClickType) {
    return errorResponse("Missing adId or clickType", 400);
  }

  const userClickRate = await checkEdgeRateLimit(`click_user:${cleanEmail}`, 30, 60);
  if (!userClickRate.allowed) {
    return errorResponse("Too many click requests. Please wait a moment.", 429, {
      retryAfter: userClickRate.retryAfter,
    });
  }

  const isBookmarkClick = rawClickType === "bookmark";
  const canonicalClickType = Object.prototype.hasOwnProperty.call(
    CLICK_TYPE_CANONICAL_MAP,
    rawClickType,
  )
    ? CLICK_TYPE_CANONICAL_MAP[rawClickType]
    : "product_cta";
  const clickColumn = Object.prototype.hasOwnProperty.call(
    CLICK_COLUMN_MAP,
    canonicalClickType,
  )
    ? CLICK_COLUMN_MAP[canonicalClickType]
    : "clicks_product_cta";

  // Verify feed token (mandatory to prevent forged CTA click farming)
  const tokenCheck = await verifySignedFeedTokenEdge({
    supabase,
    adId,
    cleanEmail,
    body,
    incrementFraudOnMissingToken: true,
  });
  if (!tokenCheck.ok) return tokenCheck.response;

  const accessibleTrigger = parseAccessibleTriggerEdge(body);
  if (
    !accessibleTrigger &&
    (body?.isTrusted === false ||
      !Array.isArray(body?.telemetry) ||
      body.telemetry.length === 0 ||
      !evaluateKinematics(body.telemetry).isHuman)
  ) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Automated or fraudulent click blocked.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  const clickAdSelectFull =
    `id, ad_type, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, allow_bookmark, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, is_ad_credit_campaign, unmonetized_only, ${clickColumn}`;
  const clickAdSelectFallback =
    `id, ad_type, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, allow_bookmark, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, ${clickColumn}`;
  const clickAdSelectLegacy =
    `id, ad_type, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, ${clickColumn}`;

  const clickAdQueryRes = await supabase
    .from("addsactive")
    .select(clickAdSelectFull)
    .eq("id", adId)
    .maybeSingle();

  let activeAdRow = clickAdQueryRes?.data;
  let hasMutualImpressionColumn = true;
  if (clickAdQueryRes?.error && !activeAdRow) {
    hasMutualImpressionColumn = false;
    const fb = await supabase
      .from("addsactive")
      .select(clickAdSelectFallback)
      .eq("id", adId)
      .maybeSingle();
    if (!fb?.error && fb?.data) {
      activeAdRow = fb.data;
    } else if (fb?.error) {
      const legacyFb = await supabase
        .from("addsactive")
        .select(clickAdSelectLegacy)
        .eq("id", adId)
        .maybeSingle();
      activeAdRow = legacyFb?.data;
    }
  }

  let activeAd = activeAdRow;
  let isRecentlyCompleted = false;
  if (!activeAd) {
    const { data: completedAdRow } = await supabase
      .from("completed_ads")
      .select(`id, ad_type, user_email, completed_at, ${clickColumn}`)
      .eq("id", adId)
      .maybeSingle();
    if (completedAdRow?.completed_at) {
      const ageMs = Date.now() - new Date(String(completedAdRow.completed_at)).getTime();
      if (Number.isFinite(ageMs) && ageMs >= -60_000 && ageMs <= 24 * 60 * 60 * 1000) {
        activeAd = { ...completedAdRow, is_paused: false };
        isRecentlyCompleted = true;
      }
    }
  }

  if (!activeAd || activeAd.is_paused || (!isRecentlyCompleted && activeAd.completed_at)) {
    return errorResponse("Active campaign not found.", 404);
  }

  if (activeAd.user_email && String(activeAd.user_email).toLowerCase().trim() === cleanEmail) {
    return jsonResponse({ success: true, isOwner: true, clickType: canonicalClickType });
  }

  const isCreditAdClickEdge =
    activeAd.is_ad_credit_campaign === true || activeAd.unmonetized_only === true;
  if (isCreditAdClickEdge) {
    const { data: viewerMonEdge } = await supabase
      .from("users")
      .select("monetized, monetization_clicks")
      .eq("email", cleanEmail)
      .maybeSingle();
    const monStr = String(viewerMonEdge?.monetized ?? "").trim().toLowerCase();
    const isMonEdge =
      viewerMonEdge?.monetized === true ||
      ["true", "yes", "1", "t"].includes(monStr) ||
      Number(viewerMonEdge?.monetization_clicks || 0) >= 500;
    if (isMonEdge) {
      return errorResponse(
        "Ad-credit campaigns are shown only to unmonetized users.",
        403,
        { code: "AD_CREDIT_UNMONETIZED_ONLY" },
      );
    }
  }

  const isBookmarkSource =
    tokenCheck.tokenScope === "bookmark" ||
    String(body?.source || "").toLowerCase().trim() === "bookmark" ||
    Boolean(body?.isBookmarkView);

  if ((isBookmarkClick || isBookmarkSource) && activeAd.allow_bookmark === false) {
    return errorResponse("Bookmarking is disabled for this campaign.", 403, {
      code: "BOOKMARK_DISABLED",
    });
  }

  if (isBookmarkClick) {
    return errorResponse("Use the bookmark endpoint to save or remove bookmarks.", 400, {
      code: "INVALID_CLICK_TYPE",
    });
  }

  if (rawClickType !== "share" && !isCtaButtonAllowedForCategoryEdge(activeAd.ad_type, canonicalClickType)) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Disallowed CTA click for this ad category.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  // 15s deduplication lock per (user, adId, canonicalClickType)
  const dedupKey = `click:${cleanEmail}:${adId}:${canonicalClickType}`;
  const dedup = await checkEdgeRateLimit(dedupKey, 1, 15);
  if (!dedup.allowed) {
    return jsonResponse({ success: true, duplicate: true, clickType: canonicalClickType });
  }

  const releaseDedupLock = async () => {
    if (typeof releaseEdgeLocalRateLimit === "function") {
      releaseEdgeLocalRateLimit(dedupKey);
    }
    await Promise.resolve(upstashPipeline([["DEL", `rl:edge:${dedupKey}`]])).catch(() => null);
  };

  // Full-trajectory telemetry replay guard (`used:telemetry:<email>:<sha256>`, parity with Web & Edge earn-payout)
  const isClickRedisConfigured = Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
  const clickEnvName = (
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("NODE_ENV") ||
    ""
  ).toLowerCase().trim();
  const isClickProdEdge =
    clickEnvName !== "development" &&
    clickEnvName !== "dev" &&
    clickEnvName !== "test" &&
    clickEnvName !== "local" &&
    (clickEnvName === "production" ||
      clickEnvName === "prod" ||
      Boolean(Deno.env.get("DENO_DEPLOYMENT_ID")) ||
      (Deno.env.get("SUPABASE_URL") || "").toLowerCase().includes(".supabase.co"));

  const {
    primary: telemetryReplayKey,
    coarse: telemetryReplayCoarseKey,
    extraKeys: telemetryExtraKeys = [],
  } = accessibleTrigger
    ? { primary: "", coarse: "", extraKeys: [] as string[] }
    : await buildEdgeTelemetryReplayKeys(
        cleanEmail,
        adId,
        body.telemetry,
      );
  const telemetryKeys = [
    telemetryReplayKey,
    telemetryReplayCoarseKey,
    ...(Array.isArray(telemetryExtraKeys) ? telemetryExtraKeys : []),
  ].filter(
    (k, idx, arr) => Boolean(k) && arr.indexOf(k) === idx,
  );
  const telemetryLockOwner = crypto.randomUUID();
  const acquiredTelemetryKeys: string[] = [];
  let telemetryInDb = false;
  const RELEASE_TELEMETRY_OWNER_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;
  const releaseTelemetryLock = async () => {
    if (acquiredTelemetryKeys.length === 0) return;
    const toRelease = acquiredTelemetryKeys.splice(0, acquiredTelemetryKeys.length);
    if (telemetryInDb) {
      telemetryInDb = false;
      await dbReleaseReplayGuard(supabase, toRelease, telemetryLockOwner);
      return;
    }
    await Promise.resolve(
      upstashPipeline(
        toRelease.map((k) => ["EVAL", RELEASE_TELEMETRY_OWNER_LUA, 1, k, telemetryLockOwner]),
      ),
    ).catch(() => null);
  };

  if (accessibleTrigger) {
    const tokBuf = await crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(String(tokenCheck.token || "")))
      .catch(() => null);
    if (!tokBuf) {
      await releaseDedupLock();
      return errorResponse(
        "Replay verification temporarily unavailable. Please try again in a moment.",
        503,
        { code: "REPLAY_GUARD_UNAVAILABLE" },
      );
    }
    const tokHash = Array.from(new Uint8Array(tokBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const accessibleReplayKey = `used:accessible:${cleanEmail}:${tokHash}:${canonicalClickType}`;
    const minRlKey = `rl:accessible:m:${cleanEmail}`;
    const hrRlKey = `rl:accessible:h:${cleanEmail}`;
    const tryDbAccessibleClick = async (): Promise<Response | null> => {
      const dbAcc = await dbAcquireReplayGuard(supabase, {
        setNx: [{ key: accessibleReplayKey, value: telemetryLockOwner, ttlSeconds: 7500 }],
      });
      if (!dbAcc.ok) {
        if (dbAcc.unavailable) {
          await releaseDedupLock();
          return errorResponse(
            "Replay verification temporarily unavailable. Please try again in a moment.",
            503,
            { code: "REPLAY_GUARD_UNAVAILABLE" },
          );
        }
        await Promise.resolve(
          supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
        ).catch(() => {});
        await releaseDedupLock();
        return errorResponse("Automated or fraudulent click blocked.", 403, {
          code: "FRAUD_INTERCEPTED",
          intercepted: true,
        });
      }
      telemetryInDb = true;
      acquiredTelemetryKeys.push(accessibleReplayKey);
      const [minRes, hrRes] = await Promise.all([
        dbIncrReplayGuard(supabase, minRlKey, 60, 6),
        dbIncrReplayGuard(supabase, hrRlKey, 3600, 20),
      ]);
      if (!minRes.ok || !hrRes.ok) {
        await releaseTelemetryLock();
        await releaseDedupLock();
        return errorResponse(
          "Replay verification temporarily unavailable. Please try again in a moment.",
          503,
          { code: "REPLAY_GUARD_UNAVAILABLE" },
        );
      }
      if (!minRes.allowed || !hrRes.allowed) {
        await releaseTelemetryLock();
        await releaseDedupLock();
        return errorResponse("Too many rapid requests. Please wait a moment and try again.", 429, {
          code: "ACCESSIBLE_RATE_LIMITED",
        });
      }
      return null;
    };

    if (!isClickRedisConfigured) {
      if (isClickProdEdge) {
        const fbAcc = await tryDbAccessibleClick();
        if (fbAcc) return fbAcc;
      }
    } else {
      const accRes = await upstashPipeline([
        ["SET", accessibleReplayKey, telemetryLockOwner, "EX", 7500, "NX"],
        ["EVAL", ACCESSIBLE_RATE_INCR_LUA_EDGE, 1, minRlKey, 60, 6],
        ["EVAL", ACCESSIBLE_RATE_INCR_LUA_EDGE, 1, hrRlKey, 3600, 20],
      ]).catch(() => null);
      if (
        !Array.isArray(accRes) ||
        accRes.length < 3 ||
        accRes.some((r) => !r || typeof r !== "object" || Array.isArray(r) || r.error || !("result" in r))
      ) {
        if (accRes?.[0]?.result === "OK") {
          acquiredTelemetryKeys.push(accessibleReplayKey);
          await releaseTelemetryLock();
        }
        const fbAcc = await tryDbAccessibleClick();
        if (fbAcc) return fbAcc;
      } else if (accRes[0]?.result !== "OK") {
        await Promise.resolve(
          supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
        ).catch(() => {});
        await releaseDedupLock();
        return errorResponse("Automated or fraudulent click blocked.", 403, {
          code: "FRAUD_INTERCEPTED",
          intercepted: true,
        });
      } else {
        acquiredTelemetryKeys.push(accessibleReplayKey);
        const minOk = Array.isArray(accRes[1]?.result) ? Number(accRes[1].result[0]) === 1 : Boolean(accRes[1]?.result);
        const hrOk = Array.isArray(accRes[2]?.result) ? Number(accRes[2].result[0]) === 1 : Boolean(accRes[2]?.result);
        if (!minOk || !hrOk) {
          await releaseTelemetryLock();
          await releaseDedupLock();
          return errorResponse("Too many rapid requests. Please wait a moment and try again.", 429, {
            code: "ACCESSIBLE_RATE_LIMITED",
          });
        }
      }
    }
  } else if (!telemetryReplayKey) {
    await releaseDedupLock();
    return errorResponse(
      "Replay verification temporarily unavailable. Please try again in a moment.",
      503,
      { code: "REPLAY_GUARD_UNAVAILABLE" },
    );
  } else {
    const tryDbTelemetryClick = async (): Promise<Response | null> => {
      const dbTel = await dbAcquireReplayGuard(supabase, {
        setNx: telemetryKeys.map((k) => ({ key: k, value: telemetryLockOwner, ttlSeconds: 7500 })),
      });
      if (dbTel.ok) {
        telemetryInDb = true;
        acquiredTelemetryKeys.push(...telemetryKeys);
        return null;
      }
      if (dbTel.unavailable) {
        await releaseDedupLock();
        return errorResponse(
          "Replay verification temporarily unavailable. Please try again in a moment.",
          503,
          { code: "REPLAY_GUARD_UNAVAILABLE" },
        );
      }
      await Promise.resolve(
        supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
      ).catch(() => {});
      await releaseDedupLock();
      return errorResponse("Automated or fraudulent click blocked.", 403, {
        code: "FRAUD_INTERCEPTED",
        intercepted: true,
      });
    };

    if (!isClickRedisConfigured) {
      if (isClickProdEdge) {
        const fbTel = await tryDbTelemetryClick();
        if (fbTel) return fbTel;
      }
    } else {
      const telemetryRes = await upstashPipeline(
        telemetryKeys.map((k) => ["SET", k, telemetryLockOwner, "EX", 7500, "NX"]),
      ).catch(() => null);
      if (
        !telemetryRes ||
        !Array.isArray(telemetryRes) ||
        telemetryRes.length < telemetryKeys.length ||
        telemetryRes.some((r) => !r || typeof r !== "object" || Array.isArray(r) || r.error || !("result" in r))
      ) {
        // Roll back any partially acquired keys
        const partial = telemetryKeys.filter((_, i) => telemetryRes?.[i]?.result === "OK");
        if (partial.length > 0) {
          await Promise.resolve(
            upstashPipeline(
              partial.map((k) => ["EVAL", RELEASE_TELEMETRY_OWNER_LUA, 1, k, telemetryLockOwner]),
            ),
          ).catch(() => null);
        }
        const fbTel = await tryDbTelemetryClick();
        if (fbTel) return fbTel;
      } else {
        const acquiredHere = telemetryKeys.filter((_, i) => telemetryRes[i]?.result === "OK");
        if (acquiredHere.length < telemetryKeys.length) {
          if (acquiredHere.length > 0) {
            await Promise.resolve(
              upstashPipeline(
                acquiredHere.map((k) => ["EVAL", RELEASE_TELEMETRY_OWNER_LUA, 1, k, telemetryLockOwner]),
              ),
            ).catch(() => null);
          }
          await Promise.resolve(
            supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
          ).catch(() => {});
          await releaseDedupLock();
          return errorResponse("Automated or fraudulent click blocked.", 403, {
            code: "FRAUD_INTERCEPTED",
            intercepted: true,
          });
        }
        acquiredTelemetryKeys.push(...acquiredHere);
      }
    }
  }

  const bmUniqueKey = `ad:bm_click:${cleanEmail}:${adId}:${canonicalClickType}`;
  let acquiredBmRedisLock = false;
  let acquiredBmDbLock = false;

  if (isBookmarkSource) {
    const rawBmRes = await upstashPipeline([
      ["SET", bmUniqueKey, "1", "EX", 86400 * 90, "NX"],
    ]).catch(() => null);
    const bmRes =
      Array.isArray(rawBmRes) && rawBmRes.length > 0 && !rawBmRes[0]?.error
        ? rawBmRes
        : null;
    let alreadyRecordedInBookmark = Boolean(bmRes && bmRes[0]?.result !== "OK");
    if (bmRes && bmRes[0]?.result === "OK") {
      acquiredBmRedisLock = true;
    }
    if (!bmRes) {
      let bmRpcData: unknown = null;
      let bmRpcError: unknown = null;
      try {
        const rpcRes = await supabase.rpc("consume_ad_8h_window_quota", {
          p_ad_id: adId,
          p_user_email: cleanEmail,
          p_channel: `bm:${canonicalClickType}`,
          p_limit: 1,
          p_window_seconds: 86400 * 90,
        });
        bmRpcData = rpcRes?.data;
        bmRpcError = rpcRes?.error;
      } catch (e) {
        bmRpcError = e;
      }
      if (
        bmRpcError ||
        !bmRpcData ||
        typeof bmRpcData !== "object" ||
        typeof (bmRpcData as Record<string, unknown>).allowed !== "boolean"
      ) {
        await releaseTelemetryLock();
        await releaseDedupLock();
        return errorResponse(
          "Click quota verification temporarily unavailable. Please try again shortly.",
          503,
          { code: "QUOTA_GUARD_UNAVAILABLE" },
        );
      }
      if ((bmRpcData as Record<string, unknown>).allowed === false) {
        alreadyRecordedInBookmark = true;
      } else {
        acquiredBmDbLock = true;
      }
    }
    if (alreadyRecordedInBookmark) {
      await releaseTelemetryLock();
      await releaseDedupLock();
      return jsonResponse({
        success: true,
        duplicate: true,
        bookmarkUniqueRecorded: true,
        windowCapped: true,
        clickType: canonicalClickType,
      });
    }
  }

  // Enforce 8-hour anti-farming window cap (`2 * X`) across BOTH normal feed and bookmark CTA clicks.
  const dailyRetargetMultiplier = resolveDailyRetargetMultiplierEdge(activeAd);
  const clickWindowQuota = await consumeEightHourWindowQuotaEdge({
    supabase,
    adId,
    userEmail: cleanEmail,
    channel: canonicalClickType,
    dailyRetargetMultiplier,
  });
  if (clickWindowQuota.unavailable) {
    if (acquiredBmRedisLock) {
      await upstashPipeline([["DEL", bmUniqueKey]]).catch(() => null);
    }
    if (acquiredBmDbLock) {
      try {
        await supabase
          .from("ad_8h_engagement_windows")
          .delete()
          .eq("user_email", cleanEmail)
          .eq("ad_id", adId)
          .eq("channel", `bm:${canonicalClickType}`);
      } catch {}
    }
    await releaseTelemetryLock();
    await releaseDedupLock();
    return errorResponse(
      "Click quota verification temporarily unavailable. Please try again shortly.",
      503,
      { code: "QUOTA_GUARD_UNAVAILABLE" },
    );
  }
  if (!clickWindowQuota.allowed) {
    if (acquiredBmRedisLock || acquiredBmDbLock) {
      if (acquiredBmRedisLock) {
        await upstashPipeline([["DEL", bmUniqueKey]]).catch(() => null);
      }
      if (acquiredBmDbLock) {
        try {
          await supabase
            .from("ad_8h_engagement_windows")
            .delete()
            .eq("user_email", cleanEmail)
            .eq("ad_id", adId)
            .eq("channel", `bm:${canonicalClickType}`);
        } catch {}
      }
    }
    await releaseTelemetryLock();
    await releaseDedupLock();
    return jsonResponse({
      success: true,
      duplicate: true,
      windowCapped: true,
      clickType: canonicalClickType,
      windowCap: clickWindowQuota.limit,
      windowCount: clickWindowQuota.count,
      resetInSeconds: clickWindowQuota.resetInSeconds,
    });
  }

  // Record click counter + per-user engagement telemetry via Redis write-behind (zero extra round-trips).
  // `share` clicks write to dedicated `buffer:{clicks_share}` / `clicks_share` (never `clicks_website`).
  const clickBufferKey = resolveBufferShardKeyEdge(`buffer:{clicks_${canonicalClickType}}`, adId);
  const ctaField = `${adId}|${cleanEmail}|${canonicalClickType}`;
  const ctaBufferKey = resolveBufferShardKeyEdge("buffer:{admin_ad_cta_clicks}", ctaField);
  const pendingUserKey = resolveBufferShardKeyEdge("buffer:user_cta_clicks_pending", cleanEmail);
  const clickViewerGeo = extractViewerGeoFromHeadersEdge(req);
  const clickGeoCmds = buildGeoPipelineCommandsEdge(adId, clickViewerGeo, "click", 1);
  const clickPipeCmds: Array<Array<string | number>> = [
    ["HINCRBY", clickBufferKey, adId, "1"],
    ["HINCRBY", ctaBufferKey, ctaField, "1"],
    ["HINCRBY", pendingUserKey, cleanEmail, "1"],
    ...clickGeoCmds,
  ];
  const pipeRes = await upstashPipeline(clickPipeCmds).catch(() => null);
  const bufferedInRedis = Boolean(
    Array.isArray(pipeRes) && pipeRes.length >= 3 && pipeRes.slice(0, 3).every((r) => !r?.error),
  );
  const clickGeoEntries =
    clickGeoCmds.length > 0 && Array.isArray(pipeRes) && pipeRes.length > 3
      ? pipeRes.slice(3, 3 + clickGeoCmds.length)
      : [];
  let clickGeoReconciled = false;

  // Fall back to DB RPCs ONLY when Redis write-behind failed/unavailable.
  // Fail with 503 (never 200 { success: true }) when click RPCs or CTA telemetry RPC fail.
  if (!bufferedInRedis) {
    let bulkErr: unknown = null;
    try {
      const bulkRes = await supabase.rpc("increment_ad_clicks_bulk", {
        p_ad_id: adId,
        p_click_type: canonicalClickType,
        p_count: 1,
      });
      bulkErr = bulkRes?.error ?? null;
    } catch (e) {
      bulkErr = e;
    }

    let clickCounterFailed = false;
    if (bulkErr) {
      let singleErr: unknown = null;
      try {
        const singleRes = await supabase.rpc("increment_ad_click", {
          p_ad_id: adId,
          p_click_type: canonicalClickType,
        });
        singleErr = singleRes?.error ?? null;
      } catch (e) {
        singleErr = e;
      }
      if (singleErr) {
        clickCounterFailed = true;
        console.error("[handleRecordClick] Atomic click RPCs failed:", {
          adId,
          clickType: canonicalClickType,
          bulkErr,
          singleErr,
        });
      }
    }

    if (clickCounterFailed) {
      if (clickGeoCmds.length > 0 && clickGeoEntries.length > 0) {
        compensateGeoPipelineEdge(clickGeoCmds, clickGeoEntries);
      }
      if (acquiredBmRedisLock) {
        await upstashPipeline([["DEL", bmUniqueKey]]).catch(() => null);
      }
      if (acquiredBmDbLock) {
        try {
          await supabase
            .from("ad_8h_engagement_windows")
            .delete()
            .eq("user_email", cleanEmail)
            .eq("ad_id", adId)
            .eq("channel", `bm:${canonicalClickType}`);
        } catch {}
      }
      await releaseTelemetryLock();
      await releaseDedupLock();
      return errorResponse("Failed to record click. Please retry shortly.", 503, {
        code: "CLICK_RECORD_UNAVAILABLE",
      });
    }

    let ctaErr: unknown = null;
    try {
      const ctaRes = await supabase.rpc("record_ad_cta_click_atomic", {
        p_ad_id: adId,
        p_user_email: cleanEmail,
        p_click_type: canonicalClickType,
      });
      ctaErr = ctaRes?.error ?? null;
    } catch (e) {
      ctaErr = e;
    }
    if (ctaErr) {
      if (clickGeoCmds.length > 0 && clickGeoEntries.length > 0) {
        reconcileGeoTailEdge(supabase, adId, clickViewerGeo, "click", clickGeoCmds, clickGeoEntries);
      } else {
        scheduleGeoDeltaEdge(supabase, adId, clickViewerGeo, "click", false);
      }
      clickGeoReconciled = true;
      console.error("[handleRecordClick] record_ad_cta_click_atomic failed:", {
        adId,
        clickType: canonicalClickType,
        error: ctaErr,
      });
      // Keep dedup & telemetry locks because increment_ad_clicks_bulk/increment_ad_click already committed.
      return errorResponse("Failed to record click telemetry. Please retry shortly.", 503, {
        code: "CLICK_TELEMETRY_UNAVAILABLE",
      });
    }
    if (clickGeoCmds.length > 0 && clickGeoEntries.length > 0) {
      reconcileGeoTailEdge(supabase, adId, clickViewerGeo, "click", clickGeoCmds, clickGeoEntries);
    } else {
      scheduleGeoDeltaEdge(supabase, adId, clickViewerGeo, "click", false);
    }
    clickGeoReconciled = true;
  }

  // Burn unified `used:feed_progress:<tokenHash>` so CTA click credits `seen` + `monetization_clicks`
  // at most ONCE per view (skipping bookmarks & recently completed ads), matching Web /api/campaigns/click.
  // Rec #15/#16: Compute broadening plan + mutual status + lifetime views, and reserve paid
  // ad:budget_rem slot BEFORE burning used:feed_progress so mutual clicks never touch paid
  // impressions and exhausted ads never burn used:feed_progress or double-count impressions.
  const clickRawMutuals = Array.isArray(activeAd.mutual_targets)
    ? activeAd.mutual_targets
    : typeof activeAd.mutual_targets === "string"
      ? activeAd.mutual_targets
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const clickIsMutual = clickRawMutuals.some(
    (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
  );
  const clickIsPlatform = Boolean(
    activeAd.is_admin_post ||
      (activeAd.cost_per_impression !== undefined &&
        activeAd.cost_per_impression !== null &&
        Number(activeAd.cost_per_impression) <= 0) ||
      !activeAd.impressions ||
      Number(activeAd.impressions) <= 0,
  );
  const clickPlan = computeCampaignBroadeningPlanEdge(activeAd, tokenCheck.nowMs) as {
    effectiveUserCap?: number;
    maxPossibleUserCap?: number;
  } | undefined;
  const clickCap = clickIsMutual
    ? 1
    : Math.max(1, Number(clickPlan?.effectiveUserCap || activeAd.user_frequency_cap || 1));
  const clickMaxCap = clickIsMutual
    ? 1
    : Math.max(clickCap, Number(clickPlan?.maxPossibleUserCap || clickCap));

  let clickCurrentViews = 0;
  let canRecordSeenProgress = false;
  let budgetReservedForClick = false;
  let clickProgressBurnMeta: { usedDb?: boolean; owner?: string } = {};
  if (!isBookmarkSource && !isRecentlyCompleted && tokenCheck.token) {
    const viewRes = await upstashPipeline([
      ["HGET", `user:freq_lifetime:${cleanEmail}`, adId],
    ]).catch(() => null);
    let clickCachedViews: number | null = null;
    let clickHadCorruptCache = false;
    if (
      Array.isArray(viewRes) &&
      !viewRes[0]?.error &&
      viewRes[0]?.result !== null &&
      viewRes[0]?.result !== undefined
    ) {
      if (String(viewRes[0].result).trim() !== "") {
        const parsedViews = Number(viewRes[0].result);
        if (Number.isFinite(parsedViews) && parsedViews >= 0) {
          clickCachedViews = Math.floor(parsedViews);
        } else {
          clickHadCorruptCache = true;
        }
      } else {
        clickHadCorruptCache = true;
      }
    }
    if (clickCachedViews !== null) {
      clickCurrentViews = clickCachedViews;
    } else {
      const clickUserId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
      let clickImpQuery = supabase
        .from("ad_impressions")
        .select("view_count")
        .eq("ad_id", adId);
      clickImpQuery = clickUserId
        ? clickImpQuery.eq("user_id", clickUserId)
        : clickImpQuery.eq("user_email", cleanEmail);
      const { data: impBefore, error: impBeforeErr } = await clickImpQuery.maybeSingle();
      clickCurrentViews = Math.max(0, Math.floor(Number(impBefore?.view_count || 0)));
      if (!impBeforeErr) {
        upstashPipeline([
          [clickHadCorruptCache ? "HSET" : "HSETNX", `user:freq_lifetime:${cleanEmail}`, adId, String(clickCurrentViews)],
          ["EXPIRE", `user:freq_lifetime:${cleanEmail}`, 86400 * 60],
        ]).catch(() => {});
      }
    }

    const clickWithinCap = clickCurrentViews < clickCap;
    let clickBudgetExhausted = false;
    if (
      clickWithinCap &&
      !clickIsPlatform &&
      !clickIsMutual &&
      typeof reserveCampaignBudgetSlotEdge === "function"
    ) {
      const bRes = await reserveCampaignBudgetSlotEdge(activeAd, adId);
      const dbExhausted =
        bRes?.fallbackToDbCounter &&
        Number(activeAd.impressions || 0) > 0 &&
        Number(activeAd.impression_count || 0) >= Number(activeAd.impressions || 0);
      if (bRes?.exhausted || dbExhausted) {
        clickBudgetExhausted = true;
        if (typeof evictExhaustedAdCachesEdge === "function") {
          await evictExhaustedAdCachesEdge(adId, activeAd);
        }
      } else if (bRes?.reserved) {
        budgetReservedForClick = true;
      }
    }

    if (clickWithinCap && !clickBudgetExhausted) {
      clickProgressBurnMeta = {};
      const progressStatus = await tryBurnSeenFeedProgressWithStatus(
        tokenCheck.token,
        supabase,
        clickProgressBurnMeta,
      );
      if (progressStatus === "ok") {
        canRecordSeenProgress = true;
      } else if (budgetReservedForClick && typeof releaseCampaignBudgetSlotEdge === "function") {
        await releaseCampaignBudgetSlotEdge(adId);
        budgetReservedForClick = false;
      }
    }
  }

  let rolledBackClickProgressBurn = false;
  const rollbackClickProgressBurnKey = async () => {
    if (rolledBackClickProgressBurn || !tokenCheck.token) return;
    rolledBackClickProgressBurn = true;
    const cTokBuf = await crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(tokenCheck.token))
      .catch(() => null);
    if (!cTokBuf) return;
    const cTokHash = Array.from(new Uint8Array(cTokBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    if (clickProgressBurnMeta.usedDb && clickProgressBurnMeta.owner) {
      await dbReleaseReplayGuard(supabase, [`used:feed_progress:${cTokHash}`], clickProgressBurnMeta.owner);
      return;
    }
    await upstashPipeline([["DEL", `used:feed_progress:${cTokHash}`]]).catch(() => null);
  };

  let clickProgressRes: Response | null = null;
  if (canRecordSeenProgress && isCreditAdClickEdge) {
    const rollbackCreditClickProgressBurn = rollbackClickProgressBurnKey;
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
    } catch {
      await rollbackCreditClickProgressBurn();
    }
    if (!cErr && cRes && cRes.success !== false) {
      if (cRes.campaignCompleted && typeof evictExhaustedAdCachesEdge === "function") {
        await evictExhaustedAdCachesEdge(adId, activeAd);
      }
      clickProgressRes = jsonResponse({
        success: true,
        clickType: canonicalClickType,
        clicksCount: Number(cRes.liveClicks || 0),
        isMonetized: Boolean(cRes.monetizationUnlocked),
        impressionCount: Number(cRes.impressionCount || 0),
        seen: Number(cRes.impressionCount || 0),
        monetizationUnlocked: Boolean(cRes.monetizationUnlocked),
      });
    } else {
      await rollbackCreditClickProgressBurn();
    }
  } else if (canRecordSeenProgress) {
    const clickWriteBehindAvailable =
      isClickRedisConfigured &&
      !(typeof isUpstashQuotaCircuitOpen === "function" && isUpstashQuotaCircuitOpen());
    let usedClickRedisWriteBehind = false;
    let bufferedClickImpCount: number | undefined;
    let bufferedClickMutualImpCount: number | undefined;
    let clickUser: Record<string, any> | null = null;
    let seenRpcRes: unknown = null;
    let seenRpcErr: unknown = null;
    let clickProgRaw: unknown = null;
    let clickProgErr: unknown = null;

    if (clickWriteBehindAvailable) {
      const userImpField = `${adId}|${cleanEmail}`;
      const adImpKey = resolveBufferShardKeyEdge(
        clickIsMutual ? "buffer:{ad_mutual_impressions}" : "buffer:{ad_impressions}",
        adId,
      );
      const userImpKey = resolveBufferShardKeyEdge("buffer:{user_ad_impressions}", userImpField);
      const clickViewGeoCmds = buildGeoPipelineCommandsEdge(adId, clickViewerGeo, "view", 1);
      const writeBehindRes = await upstashPipeline([
        ["HINCRBY", adImpKey, adId, 1],
        ["HINCRBY", userImpKey, userImpField, 1],
        ...clickViewGeoCmds,
      ]).catch(() => null);
      const writeBehindOk = Boolean(
        Array.isArray(writeBehindRes) &&
          writeBehindRes.length >= 2 &&
          writeBehindRes.slice(0, 2).every((entry) => entry && !entry.error),
      );
      if (!writeBehindOk) {
        if (clickViewGeoCmds.length > 0 && Array.isArray(writeBehindRes) && writeBehindRes.length > 2) {
          compensateGeoPipelineEdge(clickViewGeoCmds, writeBehindRes.slice(2, 2 + clickViewGeoCmds.length));
        }
        if (bufferedInRedis) {
          const rollbackClickGeoCmds: Array<Array<string | number>> = [];
          for (let i = 0; i < clickGeoCmds.length && i < clickGeoEntries.length; i++) {
            const cmd = clickGeoCmds[i];
            const entry = clickGeoEntries[i];
            if (cmd?.[0] === "HINCRBY" && entry && !entry.error) {
              const delta = Number(cmd[3]) || 0;
              if (delta !== 0) {
                rollbackClickGeoCmds.push(["HINCRBY", cmd[1], cmd[2], -delta]);
              }
            }
          }
          await upstashPipeline([
            ["HINCRBY", clickBufferKey, adId, "-1"],
            ["HINCRBY", ctaBufferKey, ctaField, "-1"],
            ["HINCRBY", pendingUserKey, cleanEmail, "-1"],
            ...rollbackClickGeoCmds,
          ]).catch(() => null);
          clickGeoReconciled = true;
        }
        if (budgetReservedForClick && typeof releaseCampaignBudgetSlotEdge === "function") {
          await releaseCampaignBudgetSlotEdge(adId);
          budgetReservedForClick = false;
        }
        await rollbackClickProgressBurnKey();
        await releaseTelemetryLock();
        await releaseDedupLock();
        return errorResponse("Failed to record ad view. Please retry shortly.", 503, {
          code: "SEEN_RECORD_UNAVAILABLE",
        });
      }
      usedClickRedisWriteBehind = true;
      if (clickViewGeoCmds.length > 0 && Array.isArray(writeBehindRes)) {
        reconcileGeoTailEdge(
          supabase,
          adId,
          clickViewerGeo,
          "view",
          clickViewGeoCmds,
          writeBehindRes.slice(2, 2 + clickViewGeoCmds.length),
        );
      }
      if (clickIsMutual) {
        bufferedClickImpCount = Number(activeAd.impression_count || 0);
        const baseMutual = Number(activeAd.mutual_impression_count || 0);
        bufferedClickMutualImpCount =
          clickRawMutuals.length > 0
            ? Math.min(clickRawMutuals.length, baseMutual + 1)
            : baseMutual + 1;
      } else {
        bufferedClickImpCount = Number(activeAd.impression_count || 0) + 1;
        if (
          !clickIsPlatform &&
          Number(activeAd.impressions || 0) > 0 &&
          bufferedClickImpCount >= Number(activeAd.impressions || 0) &&
          typeof evictExhaustedAdCachesEdge === "function"
        ) {
          await evictExhaustedAdCachesEdge(adId, activeAd);
        }
      }

      // Prefer Redis write-behind click progress (`buffer:{user_click_progress}`) when
      // `user:live_clicks:v2:<email>` + `user:profile:<email>` are warm, eliminating both
      // synchronous Postgres calls (`users.select` + `increment_user_click_progress`) on hot clicks.
      // Falls back cleanly to Postgres on cold cache miss, milestone crossing, 30d inactivity, or failure.
      if (typeof tryBufferEdgeUserClickProgress === "function") {
        clickProgressRes = await tryBufferEdgeUserClickProgress({
          cleanEmail,
          impressionCount: bufferedClickImpCount,
          isMutualView: clickIsMutual,
          mutualImpressionCount: bufferedClickMutualImpCount,
          adId,
          isPlatformPost: clickIsPlatform,
          currentViews: clickCurrentViews,
          maxPossibleCap: clickMaxCap,
          budgetAlreadyReserved: budgetReservedForClick,
          extraPayload: { clickType: canonicalClickType },
        });
      }

      if (!clickProgressRes) {
        const [userOut, progOut] = await Promise.all([
          supabase
            .from("users")
            .select(
              "id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career",
            )
            .eq("email", cleanEmail)
            .maybeSingle(),
          supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 }),
        ]);
        clickUser = userOut?.data || null;
        clickProgRaw = progOut?.data;
        clickProgErr = progOut?.error;
      }
    } else {
      const skipLegacyRpcForPreMigrationMutual = clickIsMutual && !hasMutualImpressionColumn;
      const [userOut, seenOut] = await Promise.all([
        supabase
          .from("users")
          .select(
            "id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career",
          )
          .eq("email", cleanEmail)
          .maybeSingle(),
        skipLegacyRpcForPreMigrationMutual
          ? Promise.resolve({ data: null, error: { message: "pre_migration_mutual_fallback" } })
          : supabase.rpc("record_ad_seen", { p_ad_id: adId, p_user_email: cleanEmail }),
      ]);
      clickUser = userOut?.data || null;
      seenRpcRes = seenOut?.data;
      seenRpcErr = seenOut?.error;
    }

    const seenFailed =
      !usedClickRedisWriteBehind &&
      Boolean(
        seenRpcErr ||
          seenRpcRes === false ||
          (typeof seenRpcRes === "object" &&
            seenRpcRes !== null &&
            (seenRpcRes as { success?: boolean }).success === false),
      );
    let impCount: number | undefined = usedClickRedisWriteBehind
      ? bufferedClickImpCount
      : !seenFailed &&
          typeof seenRpcRes === "object" &&
          seenRpcRes !== null &&
          typeof (seenRpcRes as { impression_count?: number }).impression_count === "number"
        ? Number((seenRpcRes as { impression_count: number }).impression_count)
        : undefined;
    const mutualImpCount: number | undefined = usedClickRedisWriteBehind
      ? bufferedClickMutualImpCount
      : !seenFailed &&
          typeof seenRpcRes === "object" &&
          seenRpcRes !== null &&
          typeof (seenRpcRes as { mutual_impression_count?: number }).mutual_impression_count === "number"
        ? Number((seenRpcRes as { mutual_impression_count: number }).mutual_impression_count)
        : undefined;
    let seenPersistedOk = usedClickRedisWriteBehind || !seenFailed;
    if (!usedClickRedisWriteBehind && seenFailed) {
      impCount = await applySeenFallbackWrites({
        supabase,
        adId,
        cleanEmail,
        capBefore: clickCap,
        isMutualView: clickIsMutual,
        hasMutualImpressionColumn,
      });
      seenPersistedOk = impCount !== undefined;
      if (!seenPersistedOk) {
        if (budgetReservedForClick && typeof releaseCampaignBudgetSlotEdge === "function") {
          await releaseCampaignBudgetSlotEdge(adId);
          budgetReservedForClick = false;
        }
        await rollbackClickProgressBurnKey();
      }
    } else if (!usedClickRedisWriteBehind && impCount === undefined) {
      impCount = clickIsMutual
        ? Number(activeAd.impression_count || 0)
        : Number(activeAd.impression_count || 0) + 1;
    }

    // Credit monetization_clicks ONLY after record_ad_seen / applySeenFallbackWrites succeeded!
    if (!usedClickRedisWriteBehind && seenPersistedOk) {
      scheduleGeoDeltaEdge(supabase, adId, clickViewerGeo, "view", false);
      const progOut = await supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 });
      clickProgRaw = progOut?.data;
      clickProgErr = progOut?.error;
    }
    if (clickProgErr) {
      console.warn("[handleRecordClick] increment_user_click_progress failed, using DB fallback:", {
        email: cleanEmail,
        error: clickProgErr,
      });
    }
    const clickProg = clickProgErr ? null : clickProgRaw;

    if (
      !usedClickRedisWriteBehind &&
      !clickIsPlatform &&
      !clickIsMutual &&
      typeof seenRpcRes === "object" &&
      seenRpcRes !== null &&
      (seenRpcRes as { is_exhausted?: boolean }).is_exhausted === true &&
      typeof evictExhaustedAdCachesEdge === "function"
    ) {
      await evictExhaustedAdCachesEdge(adId, activeAd);
    }

    if (clickUser && seenPersistedOk) {
      if (clickUser.id) {
        primeUserIdCacheEdge(cleanEmail, String(clickUser.id));
      }
      clickProgressRes = await finalizeSeenUserProgress({
        supabase,
        user: clickUser,
        cleanEmail,
        clickProgress: clickProg,
        impressionCount: impCount,
        isMutualView: clickIsMutual,
        mutualImpressionCount: mutualImpCount,
        adId,
        isPlatformPost: clickIsPlatform,
        currentViews: clickCurrentViews,
        maxPossibleCap: clickMaxCap,
        budgetAlreadyReserved: budgetReservedForClick,
        extraPayload: { clickType: canonicalClickType },
      });
    }
  }

  if (bufferedInRedis && !clickGeoReconciled && clickGeoCmds.length > 0) {
    reconcileGeoTailEdge(supabase, adId, clickViewerGeo, "click", clickGeoCmds, clickGeoEntries);
    clickGeoReconciled = true;
  }

  if (clickProgressRes) {
    return clickProgressRes;
  }

  return jsonResponse({
    success: true,
    clickType: canonicalClickType,
  });
}
