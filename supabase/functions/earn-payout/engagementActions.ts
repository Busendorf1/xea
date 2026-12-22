import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targeting.ts";
import {
  archiveExhaustedAd,
  extractFeedTokenParams,
  getEarnSigningCandidateSecrets,
  getEarnSigningSecret,
  hashEdgeToken,
  signHmacToken,
  tryBurnEdgeFeedProgress,
  verifyFeedTokenMandatory,
  verifyHmacToken,
} from "./tokenAndArchive.ts";

async function syncUserClickMilestone(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  // deno-lint-ignore no-explicit-any
  userBefore: Record<string, any>,
  // deno-lint-ignore no-explicit-any
  clickProg: any,
): Promise<{ nextClicks: number; milestoneNotified: boolean }> {
  const progRow = Array.isArray(clickProg) ? clickProg[0] : clickProg;
  const prevClicks = Number(userBefore.monetization_clicks || 0);
  const nextClicks = Number(progRow?.new_click_count ?? progRow?.clicks ?? 0) || prevClicks + 1;
  const hasCancelled = Boolean(userBefore.has_cancelled_monetization);
  const isExempt = Boolean(
    userBefore.is_affiliate || userBefore.is_career || AFFILIATE_EMAILS.has(cleanEmail),
  );
  const prevMonetized =
    !hasCancelled &&
    (isExempt || ["true", "yes", "1", "t"].includes(String(userBefore.monetized || "").toLowerCase()));
  const nextMonetized =
    !hasCancelled &&
    (isExempt || Boolean(progRow?.is_now_monetized) || prevMonetized || nextClicks >= 500);

  const atw = computeAtwTierDetails({
    email: cleanEmail,
    clicks: nextClicks,
    attentionWorthScore: userBefore.attention_worth_score,
    currentTier: userBefore.atw_tier,
    isAffiliate: userBefore.is_affiliate,
    isCareer: userBefore.is_career,
  });

  if (atw.tier !== userBefore.atw_tier || (nextMonetized && !prevMonetized)) {
    await supabase
      .from("users")
      .update({
        atw_tier: atw.tier,
        monetized: nextMonetized ? "true" : "false",
        ...(nextMonetized && !prevMonetized ? { monetized_at: new Date().toISOString() } : {}),
      })
      .eq("id", userBefore.id);
  }

  const mRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
    email: cleanEmail,
    prevClicks,
    prevMonetized,
    prevAtwTier: userBefore.atw_tier,
    nextClicks,
    nextMonetized,
    nextAtwTier: atw.tier,
    attentionWorthScore: userBefore.attention_worth_score,
    isExempt,
    hasCancelled,
  });

  return {
    nextClicks,
    milestoneNotified: mRes.monetizationNotified || mRes.atwNotified,
  };
}

export async function handleMutualAction(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  cleanEmail: string,
  requestedEmail: string,
  body: Record<string, unknown>,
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
      .select("id, user_email, is_paused, completed_at")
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
  if (Number(userBefore?.mutual_count || 0) >= 50) {
    return errorResponse("Mutual limit reached (50 max).", 400);
  }

  const { token } = extractFeedTokenParams(body);
  const tokenHash = token ? await hashEdgeToken(token).catch(() => "") : "";
  let acquiredMutualLock = false;
  if (tokenHash) {
    const gateRes = await upstashPipeline([
      ["SET", `used:mutual_token:${tokenHash}`, "1", "EX", 1800, "NX"],
    ]);
    if (gateRes && !gateRes[0]?.error) {
      if (gateRes[0]?.result !== "OK") {
        return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
      }
      acquiredMutualLock = true;
    }
  }

  let { data: rpcRes, error: rpcErr } = await supabase.rpc("record_mutual_click_atomic", {
    p_ad_id: adId,
    p_user_email: cleanEmail,
    p_skip_ad_impression: true,
  });

  if (rpcErr && /record_mutual_click_atomic|could not find|does not exist/i.test(String(rpcErr.message || ""))) {
    const legacy = await supabase.rpc("handle_mutual_click", {
      p_ad_id: adId,
      p_user_email: cleanEmail,
    });
    rpcRes = legacy.data;
    rpcErr = legacy.error;
  }

  if (rpcErr || !rpcRes || (typeof rpcRes === "object" && (rpcRes as Record<string, unknown>).success === false)) {
    if (acquiredMutualLock && tokenHash) {
      await upstashPipeline([["DEL", `used:mutual_token:${tokenHash}`]]).catch(() => {});
    }
    const rpcErrObj = rpcRes && typeof rpcRes === "object" ? (rpcRes as Record<string, unknown>) : null;
    return errorResponse(
      String(rpcErrObj?.error || rpcErr?.message || "Unable to add mutual right now."),
      rpcErrObj?.code === "ALREADY_MUTUAL" ? 409 : 400,
      rpcErrObj?.code ? { code: rpcErrObj.code } : {},
    );
  }

  let milestoneNotified = false;
  let newClicks = Number(userBefore?.monetization_clicks || 0);
  if (userBefore && (!rpcRes || typeof (rpcRes as Record<string, unknown>).new_click_count !== "number")) {
    const { data: clickProg } = await supabase.rpc("increment_user_click_progress", {
      p_email: cleanEmail,
      p_count: 1,
    });
    const synced = await syncUserClickMilestone(supabase, cleanEmail, userBefore, clickProg);
    milestoneNotified = synced.milestoneNotified;
    newClicks = synced.nextClicks;
  } else if (userBefore && rpcRes && typeof (rpcRes as Record<string, unknown>).new_click_count === "number") {
    newClicks = Number((rpcRes as Record<string, unknown>).new_click_count);
    const synced = await syncUserClickMilestone(
      supabase,
      cleanEmail,
      userBefore,
      [{ new_click_count: newClicks, is_now_monetized: (rpcRes as Record<string, unknown>).is_now_monetized }],
    );
    milestoneNotified = synced.milestoneNotified;
  }

  await upstashPipeline([
    ["HINCRBY", "buffer:ad_mutual_adds", adId, 1],
    ["DEL", `user:profile:${cleanEmail}`],
    ["SET", `user:live_clicks:v2:${cleanEmail}`, String(newClicks), "EX", 86400],
  ]).catch(() => {});

  if (typeof rpcRes === "object") {
    return jsonResponse({ success: true, ...rpcRes, milestoneNotified });
  }
  return jsonResponse({ success: true, milestoneNotified });
}

export async function handleSeenAction(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  cleanEmail: string,
  requestedEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const tokErr = await verifyFeedTokenMandatory({
    adId,
    cleanEmail,
    requestedEmail,
    body,
    minDwellMs: 0,
  });
  if (tokErr) return tokErr;

  const { token } = extractFeedTokenParams(body);
  const tokenAllowed = await tryBurnEdgeFeedProgress(token);
  if (!tokenAllowed) {
    return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
  }

  const [adQueryRes, { data: userBefore }, { data: impBefore }] = await Promise.all([
    supabase
      .from("addsactive")
      .select(
        "id, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, daily_impression_count, last_reset_date, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at",
      )
      .eq("id", adId)
      .maybeSingle(),
    supabase
      .from("users")
      .select("id, monetization_clicks, monetized, has_cancelled_monetization, attention_worth_score, atw_tier, is_affiliate, is_career")
      .eq("email", cleanEmail)
      .maybeSingle(),
    supabase
      .from("ad_impressions")
      .select("id, view_count, today_view_count, last_viewed_at")
      .eq("ad_id", adId)
      .eq("user_email", cleanEmail)
      .maybeSingle(),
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

  if (!activeAd || activeAd.is_paused || activeAd.completed_at) {
    return errorResponse("Active campaign not found.", 404);
  }
  if (activeAd.user_email && String(activeAd.user_email).toLowerCase().trim() === cleanEmail) {
    return jsonResponse({ success: true, isOwner: true });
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

  const broadeningPlan = computeCampaignBroadeningPlanEdge(activeAd, Date.now());
  const capBefore = isMutualView
    ? 1
    : Math.max(1, Number(broadeningPlan.effectiveUserCap || activeAd.user_frequency_cap || 1));
  if (Number(impBefore?.view_count || 0) >= capBefore) {
    return jsonResponse({ success: true, duplicate: true, frequencyCapped: true, isMutualView });
  }

  // On pre-migration DBs (missing mutual_impression_count), skip calling legacy record_ad_seen
  // for mutual views so paid impression_count is NEVER polluted by a mutual view.
  const skipLegacyRpcForPreMigrationMutual = isMutualView && !hasMutualImpressionColumn;
  const [{ data: seenRpcRes, error: seenRpcErr }, { data: clickProg }] = await Promise.all([
    skipLegacyRpcForPreMigrationMutual
      ? Promise.resolve({ data: null, error: { message: "pre_migration_mutual_fallback" } })
      : supabase.rpc("record_ad_seen", { p_ad_id: adId, p_user_email: cleanEmail }),
    supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 }),
  ]);

  const seenFailed = Boolean(
    seenRpcErr ||
      seenRpcRes === false ||
      (typeof seenRpcRes === "object" && seenRpcRes !== null && (seenRpcRes as { success?: boolean }).success === false),
  );

  let impressionCount: number | undefined =
    !seenFailed &&
    typeof seenRpcRes === "object" &&
    seenRpcRes !== null &&
    typeof (seenRpcRes as { impression_count?: number }).impression_count === "number"
      ? Number((seenRpcRes as { impression_count: number }).impression_count)
      : undefined;

  if (seenFailed) {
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
      await supabase.from("ad_impressions").insert({
        ad_id: adId,
        user_email: cleanEmail,
        view_count: 1,
        today_view_count: 1,
        last_viewed_at: nowIso,
      });
    }

    if (isMutualView) {
      impressionCount = Number(activeAd.impression_count || 0);
      if (hasMutualImpressionColumn) {
        const mutualCap = rawMutualTargets.filter((e: unknown) => String(e ?? "").trim().length > 0).length;
        const rawNextMutual = Number(activeAd.mutual_impression_count || 0) + 1;
        const nextMutualCount = mutualCap > 0 ? Math.min(mutualCap, rawNextMutual) : rawNextMutual;
        await Promise.allSettled([
          supabase.from("addsactive").update({ mutual_impression_count: nextMutualCount }).eq("id", adId),
          supabase.from("adds").update({ mutual_impression_count: nextMutualCount }).eq("id", adId),
        ]);
      }
    } else {
      const prevReset = activeAd.last_reset_date ? String(activeAd.last_reset_date).slice(0, 10) : "";
      const nextDaily = prevReset === todayUtc ? Number(activeAd.daily_impression_count || 0) + 1 : 1;
      const nextImpCount = Number(activeAd.impression_count || 0) + 1;
      const targetImps = Number(activeAd.impressions || 0);
      const isExhausted = !activeAd.is_admin_post && targetImps > 0 && nextImpCount >= targetImps;
      impressionCount = nextImpCount;

      await Promise.allSettled([
        supabase
          .from("addsactive")
          .update({
            impression_count: nextImpCount,
            daily_impression_count: nextDaily,
            last_reset_date: todayUtc,
            ...(isExhausted ? { completed_at: nowIso } : {}),
          })
          .eq("id", adId),
        supabase
          .from("adds")
          .update({
            impression_count: nextImpCount,
            daily_impression_count: nextDaily,
            last_reset_date: todayUtc,
            ...(isExhausted ? { completed_at: nowIso } : {}),
          })
          .eq("id", adId),
      ]);

      if (isExhausted) {
        await archiveExhaustedAd(supabase, activeAd, nextImpCount);
      }
    }
  } else if (impressionCount === undefined) {
    impressionCount = isMutualView
      ? Number(activeAd.impression_count || 0)
      : Number(activeAd.impression_count || 0) + 1;
  }

  let milestoneNotified = false;
  let nextClicks = Number(clickProg?.[0]?.new_click_count ?? 0);
  let isMonetized: boolean | undefined;
  let atwTier: string | undefined;
  if (userBefore) {
    const synced = await syncUserClickMilestone(supabase, cleanEmail, userBefore, clickProg);
    nextClicks = synced.nextClicks;
    milestoneNotified = synced.milestoneNotified;
    const hasCancelled = Boolean(userBefore.has_cancelled_monetization);
    const isExempt = Boolean(
      userBefore.is_affiliate || userBefore.is_career || AFFILIATE_EMAILS.has(cleanEmail),
    );
    const atwAfter = computeAtwTierDetails({
      email: cleanEmail,
      clicks: nextClicks,
      attentionWorthScore: userBefore.attention_worth_score,
      currentTier: userBefore.atw_tier,
      isAffiliate: userBefore.is_affiliate,
      isCareer: userBefore.is_career,
    });
    isMonetized = !hasCancelled && (isExempt || atwAfter.effectiveClicks >= 500 || ["true", "yes", "1", "t"].includes(String(userBefore.monetized || "").toLowerCase()));
    atwTier = atwAfter.tier;
  }

  return jsonResponse({
    success: true,
    clicksCount: nextClicks || undefined,
    impressionCount,
    seen: impressionCount,
    isMonetized,
    atwTier,
    milestoneNotified,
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
    nowMs - parsedServedAt > 7_200_000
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
