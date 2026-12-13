import { isCtaButtonAllowedForCategoryEdge } from "../_shared/adPricing.ts";
import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { evaluateKinematics } from "../_shared/kinematics.ts";
import { checkEdgeRateLimit, upstashPipeline } from "../_shared/rateLimit.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targeting.ts";
import {
  consumeEightHourWindowQuotaEdge,
  resolveDailyRetargetMultiplierEdge,
} from "../_shared/eightHourWindowCap.ts";
import {
  applySeenFallbackWrites,
  finalizeSeenUserProgress,
  handleRecordHighlightImpression,
  tryBurnSeenFeedProgress,
  verifySignedFeedTokenEdge,
} from "./engagementHelpers.ts";

export { handleRecordHighlightImpression };

const CLICK_TYPE_CANONICAL_MAP: Record<string, string> = {
  phone: "phone",
  whatsapp: "whatsapp",
  website: "website",
  visit_website: "website",
  brand_visit: "website",
  share: "website",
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
  email: "clicks_email",
  ios: "clicks_ios",
  android: "clicks_android",
  read_more: "clicks_read_more",
  watch_now: "clicks_watch_now",
  product_cta: "clicks_product_cta",
  poll: "clicks_poll",
};

export async function handleRecordSeen(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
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

  const progressAllowed = await tryBurnSeenFeedProgress(token);
  if (!progressAllowed) {
    return jsonResponse({ success: true, duplicate: true, progressAlreadyRecorded: true });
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
      .select("id, user_email, is_paused, completed_at, is_admin_post, cost_per_impression, impressions, impression_count, mutual_targets, mutual_impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at")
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
    return errorResponse("Account not active.", 403);
  }
  if (user.is_blocked && (!user.blocked_until || new Date(user.blocked_until).getTime() > nowMs)) {
    return errorResponse("Your account is currently blocked.", 403, { code: "ACCOUNT_BLOCKED" });
  }
  if (!activeAdRow || activeAdRow.is_paused || activeAdRow.completed_at) {
    return errorResponse("Active campaign not found.", 404);
  }
  if (activeAdRow.user_email && String(activeAdRow.user_email).toLowerCase().trim() === cleanEmail) {
    return jsonResponse({ success: true, isOwner: true });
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

  const broadeningPlan = computeCampaignBroadeningPlanEdge(activeAdRow, nowMs);
  const { data: impBefore } = await supabase
    .from("ad_impressions")
    .select("view_count")
    .eq("ad_id", adId)
    .eq("user_email", cleanEmail)
    .maybeSingle();
  const capBefore = isMutualView
    ? 1
    : Math.max(1, Number(broadeningPlan.effectiveUserCap || activeAdRow.user_frequency_cap || 1));
  if (Number(impBefore?.view_count || 0) >= capBefore) {
    return jsonResponse({ success: true, duplicate: true, frequencyCapped: true, isMutualView });
  }

  // On pre-migration DBs (missing mutual_impression_count), skip calling legacy record_ad_seen
  // for mutual views so paid impression_count is NEVER polluted by a mutual view.
  const skipLegacyRpcForPreMigrationMutual = isMutualView && !hasMutualImpressionColumn;
  const [{ data: seenRpcRes, error: rpcErr }, { data: clickProgress }] = await Promise.all([
    skipLegacyRpcForPreMigrationMutual
      ? Promise.resolve({ data: null, error: { message: "pre_migration_mutual_fallback" } })
      : supabase.rpc("record_ad_seen", { p_ad_id: adId, p_user_email: cleanEmail }),
    supabase.rpc("increment_user_click_progress", { p_email: cleanEmail, p_count: 1 }),
  ]);

  const seenFailed = Boolean(
    rpcErr ||
      seenRpcRes === false ||
      (typeof seenRpcRes === "object" && seenRpcRes !== null && (seenRpcRes as { success?: boolean }).success === false),
  );

  let impressionCount: number | undefined =
    !seenFailed && typeof seenRpcRes === "object" && seenRpcRes !== null && typeof (seenRpcRes as { impression_count?: number }).impression_count === "number"
      ? Number((seenRpcRes as { impression_count: number }).impression_count)
      : undefined;
  const mutualImpressionCount: number | undefined =
    !seenFailed && typeof seenRpcRes === "object" && seenRpcRes !== null && typeof (seenRpcRes as { mutual_impression_count?: number }).mutual_impression_count === "number"
      ? Number((seenRpcRes as { mutual_impression_count: number }).mutual_impression_count)
      : undefined;

  if (seenFailed) {
    impressionCount = await applySeenFallbackWrites({
      supabase,
      adId,
      cleanEmail,
      capBefore,
      isMutualView,
      hasMutualImpressionColumn,
    });
  } else if (impressionCount === undefined) {
    impressionCount = isMutualView
      ? Number(activeAdRow.impression_count || 0)
      : Number(activeAdRow.impression_count || 0) + 1;
  }

  return finalizeSeenUserProgress({
    supabase,
    user,
    cleanEmail,
    clickProgress,
    impressionCount,
    isMutualView,
    mutualImpressionCount,
  });
}

export async function handleRecordClick(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const adId = String(body?.adId || body?.ad_id || "").trim();
  const rawClickType = String(body?.clickType || body?.click_type || "product_cta").toLowerCase().trim();
  if (!adId || !rawClickType) {
    return errorResponse("Missing adId or clickType", 400);
  }

  const userClickRate = await checkEdgeRateLimit(`click_user:${cleanEmail}`, 30, 60);
  if (!userClickRate.allowed) {
    return errorResponse("Too many click requests. Please wait a moment.", 429, {
      retryAfter: userClickRate.retryAfter,
    });
  }

  const canonicalClickType = CLICK_TYPE_CANONICAL_MAP[rawClickType] || "product_cta";
  const clickColumn = CLICK_COLUMN_MAP[canonicalClickType] || "clicks_product_cta";

  // Verify feed token (mandatory to prevent forged CTA click farming)
  const tokenCheck = await verifySignedFeedTokenEdge({
    supabase,
    adId,
    cleanEmail,
    body,
    incrementFraudOnMissingToken: true,
  });
  if (!tokenCheck.ok) return tokenCheck.response;

  if (
    body?.isTrusted === false ||
    (Array.isArray(body?.telemetry) && body.telemetry.length > 0 && !evaluateKinematics(body.telemetry).isHuman)
  ) {
    await Promise.resolve(
      supabase.rpc("increment_ad_fraud_intercepted_atomic", { p_ad_id: adId, p_delta: 1 }),
    ).catch(() => {});
    return errorResponse("Automated or fraudulent click blocked.", 403, {
      code: "FRAUD_INTERCEPTED",
      intercepted: true,
    });
  }

  const { data: activeAdRow } = await supabase
    .from("addsactive")
    .select(
      `id, ad_type, user_email, is_paused, completed_at, is_admin_post, impressions, impression_count, user_frequency_cap, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at, ${clickColumn}`,
    )
    .eq("id", adId)
    .maybeSingle();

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
  const dedup = await checkEdgeRateLimit(`click:${cleanEmail}:${adId}:${canonicalClickType}`, 1, 15);
  if (!dedup.allowed) {
    return jsonResponse({ success: true, duplicate: true, clickType: canonicalClickType });
  }

  const isBookmarkSource =
    tokenCheck.tokenScope === "bookmark" ||
    String(body?.source || "").toLowerCase().trim() === "bookmark" ||
    Boolean(body?.isBookmarkView);
  const bmUniqueKey = `ad:bm_click:${cleanEmail}:${adId}:${canonicalClickType}`;
  let acquiredBmRedisLock = false;
  let acquiredBmDbLock = false;

  if (isBookmarkSource) {
    const bmRes = await upstashPipeline([
      ["SET", bmUniqueKey, "1", "EX", 86400 * 90, "NX"],
    ]);
    let alreadyRecordedInBookmark = Boolean(bmRes && bmRes[0]?.result !== "OK");
    if (bmRes && bmRes[0]?.result === "OK") {
      acquiredBmRedisLock = true;
    }
    if (!bmRes) {
      const { data: bmRpcData } = await supabase.rpc("consume_ad_8h_window_quota", {
        p_ad_id: adId,
        p_user_email: cleanEmail,
        p_channel: `bm:${canonicalClickType}`,
        p_limit: 1,
        p_window_seconds: 86400 * 90,
      });
      if (bmRpcData && (bmRpcData as Record<string, unknown>).allowed === false) {
        alreadyRecordedInBookmark = true;
      } else {
        acquiredBmDbLock = true;
      }
    }
    if (alreadyRecordedInBookmark) {
      return jsonResponse({
        success: true,
        duplicate: true,
        bookmarkUniqueRecorded: true,
        windowCapped: true,
        clickType: canonicalClickType,
      });
    }
  }

  // Enforce 8-hour anti-farming window cap (`2 * X`) STRICTLY on Bookmark CTA clicks.
  // Normal feed CTA clicks run without the 8h rule.
  if (isBookmarkSource) {
    const dailyRetargetMultiplier = resolveDailyRetargetMultiplierEdge(activeAd);
    const clickWindowQuota = await consumeEightHourWindowQuotaEdge({
      supabase,
      adId,
      userEmail: cleanEmail,
      channel: canonicalClickType,
      dailyRetargetMultiplier,
    });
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
  }

  // Record click counter + per-user engagement telemetry via Redis write-behind (zero extra round-trips)
  const clickBufferKey = `buffer:clicks_${canonicalClickType}`;
  const pipeRes = await upstashPipeline([
    ["HINCRBY", clickBufferKey, adId, "1"],
    ["HINCRBY", "buffer:admin_ad_cta_clicks", `${adId}|${cleanEmail}|${canonicalClickType}`, "1"],
    ["HINCRBY", "buffer:user_cta_clicks_pending", cleanEmail, "1"],
  ]).catch(() => null);
  const bufferedInRedis = Boolean(
    Array.isArray(pipeRes) && pipeRes.length === 3 && !pipeRes[0]?.error,
  );

  // Fall back to DB RPCs ONLY when Redis write-behind failed/unavailable
  if (!bufferedInRedis) {
    const { error: bulkErr } = await supabase.rpc("increment_ad_clicks_bulk", {
      p_ad_id: adId,
      p_click_type: canonicalClickType,
      p_count: 1,
    });

    if (bulkErr) {
      const { error: singleErr } = await supabase.rpc("increment_ad_click", {
        p_ad_id: adId,
        p_click_type: canonicalClickType,
      });
      if (singleErr) {
        const currentCount = Math.max(0, Number((activeAd as Record<string, unknown>)[clickColumn] || 0));
        const tables = isRecentlyCompleted ? ["completed_ads", "adds"] : ["addsactive", "adds"];
        await Promise.allSettled(
          tables.map((t) =>
            supabase
              .from(t)
              .update({ [clickColumn]: currentCount + 1 })
              .eq("id", adId),
          ),
        );
      }
    }

    await Promise.resolve(
      supabase.rpc("record_ad_cta_click_atomic", {
        p_ad_id: adId,
        p_user_email: cleanEmail,
        p_click_type: canonicalClickType,
      }),
    ).catch(() => {});
  }

  return jsonResponse({
    success: true,
    clickType: canonicalClickType,
  });
}
