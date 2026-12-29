import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkAndInsertEdgeMilestoneNotifications } from "../_shared/milestoneNotifications.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import { archiveExhaustedAd } from "./tokenAndArchive.ts";
import { computeCampaignBroadeningPlanEdge } from "../_shared/targetingRank.ts";
import {
  evaluateFreshCohortEnrollmentEdge,
  loadReservedSlotsByAdIdsEdge,
} from "../_shared/retargetCohort.ts";

export interface FallbackEarningPaymentContext {
  adId: string;
  cleanEmail: string;
  adOwnerEmail: string;
  senderUserId?: string | null;
  recipientUserId?: string | null;
  recipientBalanceKobo?: number | null;
  brandName: string;
  categoryKey: string;
  isBidded: boolean;
  isPoll: boolean;
  rawCpi: number;
  netCredited: number;
}

export interface FallbackRecordedPayment {
  reference: string;
  metadata: Record<string, unknown>;
  brandName: string;
  categoryLabel: string;
  sourceLabel: string;
}

async function rollbackEdgeAdImpressionSlot(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    adId: string;
    previousImpCount: number | null;
    previousCompletedAt: string | null;
    claimedImpCount: number;
    targetImpressions: number;
  },
): Promise<void> {
  try {
    let expectedCount = params.claimedImpCount;
    for (let attempt = 0; attempt < 3; attempt++) {
      const targetCount = expectedCount - 1;
      const nextImpVal =
        attempt === 0 && params.previousImpCount === null && targetCount === 0
          ? null
          : Math.max(0, targetCount);
      const shouldClearCompleted =
        params.previousCompletedAt === null &&
        (params.targetImpressions <= 0 || targetCount < params.targetImpressions);
      const payload: Record<string, unknown> = { impression_count: nextImpVal };
      if (attempt === 0) {
        payload.completed_at = params.previousCompletedAt;
      } else if (shouldClearCompleted) {
        payload.completed_at = null;
      }
      const { data: rb } = await supabase
        .from("addsactive")
        .update(payload)
        .eq("id", params.adId)
        .eq("impression_count", expectedCount)
        .select("id")
        .maybeSingle();
      if (rb) return;
      const { data: latest } = await supabase
        .from("addsactive")
        .select("impression_count")
        .eq("id", params.adId)
        .maybeSingle();
      const latestCount = Number(latest?.impression_count);
      if (!Number.isFinite(latestCount) || latestCount <= 0) return;
      expectedCount = latestCount;
    }
  } catch (err) {
    console.error("Failed to roll back addsactive impression slot:", err);
  }
}

async function rollbackEdgeAdImpressionRecord(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  params: {
    adId: string;
    cleanEmail: string;
    userId?: string | null;
    existingImp: Record<string, unknown> | null | undefined;
    nowIso: string;
    progressAlreadyCounted?: boolean;
    hasEarnCols?: boolean;
    rawEarnedCount?: number;
  },
): Promise<void> {
  try {
    if (params.existingImp?.id) {
      const rbPayload: Record<string, unknown> = {
        ...(params.progressAlreadyCounted
          ? {}
          : {
              view_count: Number(params.existingImp.view_count || 0),
              today_view_count: Number(params.existingImp.today_view_count || 0),
              last_viewed_at: params.existingImp.last_viewed_at ?? null,
            }),
        ...(params.hasEarnCols
          ? {
              last_earned_at: params.existingImp.last_earned_at ?? null,
              earned_count: Number(params.rawEarnedCount ?? params.existingImp.earned_count ?? 0),
              today_earned_count: Number(params.existingImp.today_earned_count || 0),
            }
          : {}),
      };
      if (Object.keys(rbPayload).length > 0) {
        await supabase
          .from("ad_impressions")
          .update(rbPayload)
          .eq("id", params.existingImp.id)
          .eq(params.hasEarnCols ? "last_earned_at" : "last_viewed_at", params.nowIso);
      }
    } else {
      let delImpQuery = supabase
        .from("ad_impressions")
        .delete()
        .eq("ad_id", params.adId);
      delImpQuery = params.userId
        ? delImpQuery.eq("user_id", params.userId)
        : delImpQuery.eq("user_email", params.cleanEmail);
      await delImpQuery
        .eq("view_count", params.progressAlreadyCounted ? 0 : 1)
        .eq("last_viewed_at", params.nowIso);
    }
  } catch (err) {
    console.error("Failed to roll back ad_impressions record:", err);
  }
}

export async function executeDirectDbEarnFallback(params: {
  // deno-lint-ignore no-explicit-any
  supabase: any;
  adId: string;
  cleanEmail: string;
  // deno-lint-ignore no-explicit-any
  adRow: Record<string, any>;
  currentImpCount: number;
  targetImpressions: number;
  rawCpi: number;
  earnedRate: number;
  progressAlreadyCounted?: boolean;
  onRecordPayment: (ctx: FallbackEarningPaymentContext) => Promise<FallbackRecordedPayment | void>;
  onFinalizePayment?: (finalizeCtx: {
    recorded: FallbackRecordedPayment | null;
    grossAmountNgn: number;
    netAmountNgn: number;
    agentCommissionDeducted: number;
  }) => Promise<void>;
}): Promise<Response> {
  const {
    supabase,
    adId,
    cleanEmail,
    adRow,
    currentImpCount,
    targetImpressions,
    rawCpi,
    earnedRate,
    progressAlreadyCounted = false,
    onRecordPayment,
    onFinalizePayment,
  } = params;

  const { data: user, error: userErr } = await supabase
    .from("users")
    .select(
      "id, email, balance, monetization_clicks, monetized, has_cancelled_monetization, suspended_until, ad_account_status, attention_worth_score, atw_tier, is_affiliate, is_career, mutuals",
    )
    .eq("email", cleanEmail)
    .maybeSingle();

  if (userErr || !user) return errorResponse("User profile not found.", 404);
  if (user.id) {
    primeUserIdCacheEdge(cleanEmail, String(user.id));
  }
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const earnerUserId =
    typeof user.id === "string" && UUID_RE.test(user.id.trim())
      ? user.id.trim().toLowerCase()
      : await resolveUserIdByEmailEdge(supabase, cleanEmail);

  if (
    user.ad_account_status === "deactivated" ||
    user.ad_account_status === "banned" ||
    user.ad_account_status === "perm_banned" ||
    (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now())
  ) {
    return jsonResponse(
      { success: false, code: "USER_SUSPENDED", error: "Account is currently restricted." },
      403,
    );
  }

  const isExempt = Boolean(user.is_affiliate || user.is_career || AFFILIATE_EMAILS.has(cleanEmail));
  const hasCancelled = Boolean(user.has_cancelled_monetization);
  const currentlyMonetized =
    !hasCancelled &&
    (isExempt ||
      ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase().trim()) ||
      Number(user.monetization_clicks || 0) >= 500);

  if (!currentlyMonetized) {
    return jsonResponse(
      {
        success: false,
        code: "MONETIZATION_REQUIRED",
        error: "Account is not yet monetized.",
      },
      403,
    );
  }

  const adOwnerLower = String(adRow.user_email || "").toLowerCase().trim();
  const rawMutualTargets = Array.isArray(adRow.mutual_targets)
    ? adRow.mutual_targets
    : typeof adRow.mutual_targets === "string"
      ? adRow.mutual_targets
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  const rawViewerMutuals = Array.isArray(user.mutuals)
    ? user.mutuals
    : typeof user.mutuals === "string"
      ? user.mutuals
          .trim()
          .replace(/^\{|\}$/g, "")
          .split(",")
          .map((s: string) => s.trim().replace(/^["']+|["']+$/g, ""))
      : [];
  if (
    rawMutualTargets.some(
      (entry: unknown) => String(entry ?? "").toLowerCase().trim() === cleanEmail,
    ) ||
    (adOwnerLower &&
      rawViewerMutuals.some(
        (entry: unknown) => String(entry ?? "").toLowerCase().trim() === adOwnerLower,
      ))
  ) {
    return jsonResponse(
      {
        success: false,
        code: "MUTUAL_AD_NOT_EARNABLE",
        error: "Mutual ads do not pay earning rewards.",
      },
      400,
    );
  }

  const freqCap = Math.max(1, Number(adRow.user_frequency_cap ?? adRow.frequency_cap ?? 1));
  const buildImpSelect = (cols: string) => {
    let q = supabase.from("ad_impressions").select(cols).eq("ad_id", adId);
    q = earnerUserId ? q.eq("user_id", earnerUserId) : q.eq("user_email", cleanEmail);
    return q.maybeSingle();
  };
  let impQueryRes = await buildImpSelect(
    "id, view_count, today_view_count, last_viewed_at, earned_count, today_earned_count, last_earned_at, total_earned",
  );
  const isMissingEarnColErr = (err: unknown): boolean => {
    if (!err || typeof err !== "object") return false;
    const rec = err as Record<string, unknown>;
    const code = String(rec.code || "");
    const msg = String(rec.message || "").toLowerCase();
    return (
      code === "42703" ||
      code === "PGRST204" ||
      msg.includes("last_earned_at") ||
      msg.includes("earned_count") ||
      msg.includes("does not exist")
    );
  };
  let hasEarnCols = !impQueryRes?.error;
  if (impQueryRes?.error && isMissingEarnColErr(impQueryRes.error)) {
    hasEarnCols = false;
    impQueryRes = await buildImpSelect(
      "id, view_count, today_view_count, last_viewed_at, total_earned",
    );
    if (impQueryRes?.error && isMissingEarnColErr(impQueryRes.error)) {
      impQueryRes = await buildImpSelect(
        "id, view_count, today_view_count, last_viewed_at",
      );
    }
  }
  const existingImp = impQueryRes?.data as Record<string, unknown> | null | undefined;

  const existingViews = Number(existingImp?.view_count || 0);
  const rawEarnedCount = Number(existingImp?.earned_count || 0);
  const rawTotalEarned = Number(existingImp?.total_earned || 0);
  const rawLastEarnedAt = existingImp?.last_earned_at || null;
  const effectiveLastEarnedAt =
    rawLastEarnedAt || (rawTotalEarned > 0 ? existingImp?.last_viewed_at || null : null);
  const hasPriorEarn = Boolean(
    rawLastEarnedAt || rawEarnedCount > 0 || (existingViews > 0 && rawTotalEarned > 0),
  );
  const effectiveEarnedCount =
    rawEarnedCount > 0
      ? rawEarnedCount
      : rawLastEarnedAt
      ? Math.max(1, existingViews)
      : existingViews > 0 && rawTotalEarned > 0
      ? Math.max(1, existingViews)
      : 0;
  const edgePlan = computeCampaignBroadeningPlanEdge({ ...adRow, id: String(adRow.id ?? adId) });
  let effCap = Math.max(freqCap, edgePlan.effectiveUserCap);
  let savedViewerMatched = false;
  let savedCapBoosted = false;
  if (adRow?.retarget_spec && typeof adRow.retarget_spec === "object" && !Array.isArray(adRow.retarget_spec)) {
    const uuidReEdge = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rSpec = adRow.retarget_spec as Record<string, unknown>;
    const rAdvId = typeof rSpec.advertiserId === "string" ? rSpec.advertiserId.trim().toLowerCase() : "";
    const rMode = String(rSpec.mode || "").trim().toLowerCase();
    const rIncludeNew = rMode === "all_plus_new" ? true : rMode === "all" ? false : (rSpec.includeNew === true || rSpec.include_new === true);
    const rFreq = Math.max(1, Math.min(5_000_000, Math.floor(Number(rSpec.savedFrequencyCap ?? rSpec.saved_frequency_cap ?? 1) || 1)));
    const rTargetCount =
      rMode === "custom"
        ? Math.max(1, Math.min(5_000_000, Math.floor(Number(rSpec.targetCount ?? rSpec.target_count ?? 1) || 1)))
        : null;
    const rStage = Number((edgePlan as { broadeningStage?: number }).broadeningStage || 0);
    const rAllowAutoBroaden = rSpec.autoBroaden !== false && rSpec.auto_broaden !== false;
    const rCanBroadenNow = rAllowAutoBroaden && rStage >= 1;
    const isRetargetOnly =
      (rMode === "all" || rMode === "all_plus_new" || rMode === "custom") &&
      !rIncludeNew &&
      !rCanBroadenNow;
    const adOwnerUserId =
      typeof adRow.user_id === "string" && uuidReEdge.test(adRow.user_id.trim())
        ? adRow.user_id.trim().toLowerCase()
        : adOwnerLower && uuidReEdge.test(rAdvId)
          ? await resolveUserIdByEmailEdge(supabase, adOwnerLower).catch(() => null)
          : null;
    const validViewerId =
      earnerUserId && uuidReEdge.test(earnerUserId.trim()) ? earnerUserId.trim().toLowerCase() : null;
    let savedEligible = !isRetargetOnly;
    if (
      (rMode === "all" || rMode === "all_plus_new" || rMode === "custom") &&
      uuidReEdge.test(rAdvId) &&
      adOwnerUserId &&
      adOwnerUserId === rAdvId &&
      validViewerId &&
      validViewerId !== rAdvId &&
      typeof supabase?.rpc === "function"
    ) {
      try {
        const [{ data: matchRows, error: matchErr }, enrolledRes] = await Promise.all([
          supabase.rpc("match_viewer_saved_audiences", {
            p_viewer_id: validViewerId,
            p_advertiser_ids: [rAdvId],
          }),
          rMode === "custom" && existingViews === 0
            ? Promise.resolve(supabase.rpc("get_saved_audience_enrolled_counts", { p_ad_ids: [adId] })).catch(() => ({ data: null, error: null }))
            : Promise.resolve({ data: null, error: null }),
        ]);
        const enrolledRows = Array.isArray((enrolledRes as { data?: unknown })?.data)
          ? ((enrolledRes as { data: Array<Record<string, unknown>> }).data)
          : [];
        const enrolledCount = enrolledRows.length > 0
          ? Math.max(0, Math.floor(Number(enrolledRows[0]?.enrolled_count || 0) || 0))
          : 0;
        const customSlotOk = rTargetCount === null || existingViews > 0 || enrolledCount < rTargetCount;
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
          const recOk = !(Number.isFinite(recD) && recD > 0) || (tsRaw && Date.parse(String(tsRaw)) >= Date.now() - Math.min(365, Math.floor(recD)) * 86_400_000);
          const hasFirstSeen = Object.prototype.hasOwnProperty.call(m, "first_seen_at");
          const adCreatedRaw = (adRow as Record<string, unknown>).created_at;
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
            existingViews > 0 &&
            !rIncludeNew &&
            !rCanBroadenNow &&
            (exc === 0 || (mFlags & exc) === 0) &&
            existingViews < rFreq;
          if (matched || graceOk) {
            savedEligible = true;
            savedViewerMatched = true;
            const nextCap = Math.min(5_000_000, Math.max(effCap, rFreq));
            if (nextCap > effCap) savedCapBoosted = true;
            effCap = nextCap;
          }
        }
      } catch {}
    }
    if (isRetargetOnly && !savedEligible) {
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
  if (effectiveEarnedCount >= effCap) {
    return jsonResponse(
      {
        success: false,
        code: "FREQUENCY_CAP_REACHED",
        error: "Frequency cap reached for this campaign.",
        views: existingViews,
        cap: effCap,
      },
      400,
    );
  }

  // Cohort lock-in: fresh viewers cannot consume slots reserved for enrolled retarget viewers
  if (existingViews === 0 && !savedViewerMatched && effCap > 1) {
    const reservedMap = await loadReservedSlotsByAdIdsEdge([adId], supabase);
    const reservedSlots = Number(reservedMap[adId] || 0);
    const cohortCheck = evaluateFreshCohortEnrollmentEdge({
      impressionsTarget: targetImpressions,
      impressionCount: currentImpCount,
      effectiveUserCap: effCap,
      broadeningStage: edgePlan.broadeningStage,
      reservedSlots,
      isPlatformPost: edgePlan.isUnpaidPlatform,
    });
    if (!cohortCheck.allowed) {
      return jsonResponse(
        {
          success: false,
          code: "SLOTS_RESERVED",
          error: "This campaign's remaining slots are currently reserved for enrolled viewers.",
          reserved_slots: cohortCheck.reservedSlots,
          unreserved_slots: cohortCheck.unreservedSlots,
          cap: effCap,
        },
        409,
      );
    }
  }

  const todayUtc = new Date().toISOString().slice(0, 10);
  const lastEarnDate = effectiveLastEarnedAt ? String(effectiveLastEarnedAt).slice(0, 10) : "";
  const todayEarns =
    lastEarnDate === todayUtc
      ? Number(existingImp?.today_earned_count || 0) > 0
        ? Number(existingImp?.today_earned_count || 0)
        : Number(existingImp?.today_view_count || 0)
      : 0;
  const safeDaysFb = Math.max(1, Math.min(365, Math.floor(Number(adRow.campaign_days ?? 1) || 1)));
  const dailyCap = savedCapBoosted
    ? Math.max(1, edgePlan.dailyUserCap, Math.ceil(effCap / safeDaysFb))
    : Math.max(1, edgePlan.dailyUserCap);

  if (hasPriorEarn && todayEarns >= dailyCap) {
    return jsonResponse(
      {
        success: false,
        code: "RETARGET_COOLDOWN",
        error: "Daily retarget earn limit reached for this campaign. Please try again tomorrow.",
        views: existingViews,
        cap: effCap,
        retryAfterSeconds: 3600,
      },
      429,
    );
  }

  if (hasPriorEarn && effectiveLastEarnedAt) {
    const lastMs = new Date(String(effectiveLastEarnedAt)).getTime();
    const rawSpaceFb = Math.floor(86_400_000 / Math.max(1, dailyCap));
    const spacingMs = savedCapBoosted
      ? (dailyCap > 12 ? Math.max(5 * 60_000, rawSpaceFb) : Math.max(2 * 3600_000, Math.min(86_400_000, rawSpaceFb)))
      : edgePlan.minSpacingMs;
    const elapsedMs = Date.now() - lastMs;
    if (Number.isFinite(lastMs) && elapsedMs + 120_000 < spacingMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((lastMs + spacingMs - Date.now()) / 1000));
      return jsonResponse(
        {
          success: false,
          code: "RETARGET_COOLDOWN",
          error: "Retarget earn reward is spaced across 24 hours. Please try again later.",
          retryAfterSeconds,
        },
        429,
      );
    }
  }

  const nextImpCount = progressAlreadyCounted ? currentImpCount : currentImpCount + 1;
  const previousImpCount = adRow.impression_count == null ? null : currentImpCount;
  const previousCompletedAt = adRow.completed_at ?? null;
  const isNowExhausted = !progressAlreadyCounted && targetImpressions > 0 && nextImpCount >= targetImpressions;
  const nowIso = new Date().toISOString();
  if (!progressAlreadyCounted) {
    let adUpdQuery = supabase
      .from("addsactive")
      .update({
        impression_count: nextImpCount,
        completed_at: isNowExhausted ? nowIso : adRow.completed_at,
      })
      .eq("id", adId);
    adUpdQuery = adRow.impression_count == null
      ? adUpdQuery.is("impression_count", null)
      : adUpdQuery.eq("impression_count", currentImpCount);
    const { data: updatedAd, error: adUpdErr } = await adUpdQuery.select("id").maybeSingle();

    if (adUpdErr || !updatedAd) {
      return jsonResponse(
        { success: false, code: "CONCURRENT_CLAIM", error: "Impression slot claimed concurrently. Please refresh." },
        409,
      );
    }
  }

  const todayIso = nowIso.slice(0, 10);
  const lastDay = existingImp?.last_viewed_at ? String(existingImp.last_viewed_at).slice(0, 10) : "";
  const nextTodayEarns = lastEarnDate === todayIso ? todayEarns + 1 : 1;
  const nextEarnedCount = Math.max(rawEarnedCount, effectiveEarnedCount) + 1;
  let impWriteErr: unknown = null;
  if (existingImp?.id) {
    const impPatch: Record<string, unknown> = {
      ...(progressAlreadyCounted
        ? {}
        : {
            view_count: existingViews + 1,
            today_view_count: lastDay === todayIso ? Number(existingImp.today_view_count || 0) + 1 : 1,
            last_viewed_at: nowIso,
          }),
      ...(hasEarnCols
        ? {
            last_earned_at: nowIso,
            earned_count: nextEarnedCount,
            today_earned_count: nextTodayEarns,
          }
        : {}),
    };
    const res =
      Object.keys(impPatch).length > 0
        ? await supabase
            .from("ad_impressions")
            .update(impPatch)
            .eq("id", existingImp.id)
            .eq("view_count", existingViews)
            .select("id")
            .maybeSingle()
        : { data: { id: existingImp.id }, error: null };
    impWriteErr = res?.error ?? (!res?.data ? new Error("CONCURRENT_IMPRESSION_UPDATE") : null);
  } else {
    const res = await supabase.from("ad_impressions").insert([
      {
        ad_id: adId,
        user_email: cleanEmail,
        ...(earnerUserId ? { user_id: earnerUserId } : {}),
        view_count: progressAlreadyCounted ? 0 : 1,
        today_view_count: progressAlreadyCounted ? 0 : 1,
        last_viewed_at: nowIso,
        ...(hasEarnCols
          ? {
              last_earned_at: nowIso,
              earned_count: 1,
              today_earned_count: 1,
            }
          : {}),
      },
    ]);
    impWriteErr = res?.error ?? null;
  }

  if (impWriteErr) {
    if (!progressAlreadyCounted) {
      await rollbackEdgeAdImpressionSlot(supabase, {
        adId,
        previousImpCount,
        previousCompletedAt,
        claimedImpCount: nextImpCount,
        targetImpressions,
      });
    }
    return jsonResponse(
      { success: false, code: "CONCURRENT_CLAIM", error: "Impression slot claimed concurrently. Please refresh." },
      409,
    );
  }

  const nextClicks = progressAlreadyCounted
    ? Number(user.monetization_clicks || 0)
    : Number(user.monetization_clicks || 0) + 1;
  const atwAfter = computeAtwTierDetails({
    email: cleanEmail,
    clicks: nextClicks,
    attentionWorthScore: user.attention_worth_score,
    currentTier: user.atw_tier,
    isAffiliate: user.is_affiliate,
    isCareer: user.is_career,
  });

  const currentBal = Number(user.balance || 0);
  let netCredited = 0;
  let isCapped = false;
  if (currentlyMonetized) {
    if (atwAfter.isUnlimited) {
      netCredited = earnedRate;
    } else {
      const room = Math.max(0, atwAfter.holdingCap - currentBal);
      netCredited = Math.round(Math.min(earnedRate, room) * 100) / 100;
      isCapped = netCredited < earnedRate;
    }
  }

  const nextBalance = Math.round((currentBal + netCredited) * 100) / 100;
  const nextMonetized = hasCancelled ? "false" : currentlyMonetized || nextClicks >= 500 ? "true" : "false";

  let userCasQuery = supabase
    .from("users")
    .update({
      balance: nextBalance,
      monetization_clicks: nextClicks,
      atw_tier: atwAfter.tier,
      monetized: nextMonetized,
      ...(nextMonetized === "true" && !currentlyMonetized ? { monetized_at: nowIso } : {}),
      last_active_at: nowIso,
    })
    .eq("id", user.id);
  userCasQuery = user.balance == null
    ? userCasQuery.is("balance", null)
    : userCasQuery.eq("balance", user.balance);
  userCasQuery = user.monetization_clicks == null
    ? userCasQuery.is("monetization_clicks", null)
    : userCasQuery.eq("monetization_clicks", user.monetization_clicks);
  const { data: casUpdatedUser, error: casErr } = await userCasQuery
    .select("id")
    .maybeSingle();

  if (casErr || !casUpdatedUser) {
    await Promise.all([
          rollbackEdgeAdImpressionRecord(supabase, {
      adId,
      cleanEmail,
      userId: earnerUserId,
      existingImp,
      nowIso,
      progressAlreadyCounted,
      hasEarnCols,
      rawEarnedCount,
    }),
      ...(!progressAlreadyCounted
        ? [
            rollbackEdgeAdImpressionSlot(supabase, {
              adId,
              previousImpCount,
              previousCompletedAt,
              claimedImpCount: nextImpCount,
              targetImpressions,
            }),
          ]
        : []),
    ]);
    if (casErr) {
      return jsonResponse(
        {
          success: false,
          code: "DB_ERROR",
          error: "Unable to update wallet balance right now. Please retry.",
        },
        503,
      );
    }
    return jsonResponse(
      {
        success: false,
        code: "BALANCE_CONFLICT",
        error: "Wallet balance changed concurrently. Please retry.",
      },
      409,
    );
  }

  // MANDATORY statement + balanced double-entry ledger writes BEFORE side effects
  let recordedFallbackPayment: FallbackRecordedPayment | null = null;
  if (netCredited > 0) {
    let ledgerFailure: unknown = null;
    try {
      const adOwnerEmail = String(adRow.user_email || "").toLowerCase().trim();
      let brandName =
        (typeof adRow.custom_brand_name === "string" && !/^enc:v[12]:/.test(adRow.custom_brand_name)
          ? adRow.custom_brand_name.trim()
          : "") ||
        (typeof adRow.custom_sponsor_name === "string" && !/^enc:v[12]:/.test(adRow.custom_sponsor_name)
          ? adRow.custom_sponsor_name.trim()
          : "");
      let ownerUserId: string | null = null;
      if (adOwnerEmail) {
        const { data: advRow } = await supabase
          .from("users")
          .select('id, business_name, "firstName", username')
          .eq("email", adOwnerEmail)
          .maybeSingle();
        if (advRow) {
          ownerUserId = advRow.id ? String(advRow.id) : null;
          if (ownerUserId) {
            primeUserIdCacheEdge(adOwnerEmail, ownerUserId);
          }
          if (!brandName) {
            brandName =
              (advRow.business_name && !/^enc:v[12]:/.test(String(advRow.business_name))
                ? String(advRow.business_name).trim()
                : "") ||
              (advRow.firstName && !/^enc:v[12]:/.test(String(advRow.firstName))
                ? String(advRow.firstName).trim()
                : "") ||
              (advRow.username ? String(advRow.username).replace(/^@+/, "").trim() : "");
          }
        }
      }
      if (!brandName) {
        brandName =
          (typeof adRow.product_name === "string" ? adRow.product_name.trim() : "") ||
          (adRow.is_admin_post ? "Paayh" : "Advertiser");
      }

      let isBidded = Boolean(adRow.is_bidded);
      if (!isBidded) {
        const { data: bidRow } = await supabase
          .from("bidded_ads")
          .select("id")
          .eq("ad_id", adId)
          .eq("is_active", true)
          .maybeSingle();
        if (bidRow?.id) isBidded = true;
      }

      let isPoll = Array.isArray(adRow.poll_options) && adRow.poll_options.filter(Boolean).length >= 2;
      if (!isPoll) {
        const { data: voteRow } = await supabase
          .from("ad_poll_votes")
          .select("option_index")
          .eq("ad_id", adId)
          .eq("user_email", cleanEmail)
          .maybeSingle();
        if (voteRow && typeof voteRow.option_index === "number") isPoll = true;
      }

      const categoryKey = String(adRow.ad_type || "business").toLowerCase().trim() || "business";
      const recRes = await onRecordPayment({
        adId,
        cleanEmail,
        adOwnerEmail,
        senderUserId: ownerUserId,
        recipientUserId: user.id ? String(user.id) : null,
        recipientBalanceKobo: Math.round(nextBalance * 100),
        brandName,
        categoryKey,
        isBidded,
        isPoll,
        rawCpi,
        netCredited,
      });
      if (recRes && typeof recRes === "object" && typeof recRes.reference === "string") {
        recordedFallbackPayment = recRes;
      }
    } catch (payErr) {
      ledgerFailure = payErr;
    }

    if (ledgerFailure) {
      console.error("Edge fallback payment/ledger insert failed; rolling back earn credit:", ledgerFailure);
      const rollbackUserPatch: Record<string, unknown> = {
        balance: user.balance,
        monetization_clicks: user.monetization_clicks,
        atw_tier: user.atw_tier,
        monetized: user.monetized,
      };
      if (nextMonetized === "true" && !currentlyMonetized) {
        rollbackUserPatch.monetized_at = null;
      }
      await Promise.all([
        Promise.resolve(
          supabase
            .from("users")
            .update(rollbackUserPatch)
            .eq("id", user.id)
            .eq("balance", nextBalance)
            .eq("monetization_clicks", nextClicks),
        ).catch((rbErr) => console.error("Failed to roll back user balance:", rbErr)),
            rollbackEdgeAdImpressionRecord(supabase, {
      adId,
      cleanEmail,
      userId: earnerUserId,
      existingImp,
      nowIso,
      progressAlreadyCounted,
      hasEarnCols,
      rawEarnedCount,
    }),
        ...(!progressAlreadyCounted
          ? [
              rollbackEdgeAdImpressionSlot(supabase, {
                adId,
                previousImpCount,
                previousCompletedAt,
                claimedImpCount: nextImpCount,
                targetImpressions,
              }),
            ]
          : []),
      ]);
      return jsonResponse(
        {
          success: false,
          code: "LEDGER_INSERT_FAILED",
          error: "Unable to record earning statement right now. Please retry.",
        },
        503,
      );
    }
  }

  const fbMilestoneRes = await checkAndInsertEdgeMilestoneNotifications(supabase, {
    email: cleanEmail,
    prevClicks: Number(user.monetization_clicks || 0),
    prevMonetized: currentlyMonetized,
    prevAtwTier: user.atw_tier,
    nextClicks,
    nextMonetized: nextMonetized === "true",
    nextAtwTier: atwAfter.tier,
    attentionWorthScore: user.attention_worth_score,
    isExempt,
    hasCancelled,
  });

  let finalNetCredited = netCredited;
  let finalNextBalance = nextBalance;
  let uplineAgentEmail: string | null = null;
  let agentCommissionDeducted = 0;
  if (currentlyMonetized && netCredited > 0) {
    try {
      const { data: commRes, error: commErr } = await supabase.rpc(
        "apply_agent_commission_atomic",
        {
          p_earner_email: cleanEmail,
          p_gross_amount: netCredited,
          p_ad_id: adId,
        },
      );
      if (!commErr && commRes?.applied) {
        const deducted = Number(commRes.deducted ?? 0);
        if (Number.isFinite(deducted) && deducted > 0) {
          agentCommissionDeducted = deducted;
        }
        const commNet = Number(commRes.net_earner_amount);
        if (Number.isFinite(commNet) && commNet >= 0) {
          finalNetCredited = commNet;
        }
        const commBal = Number(commRes.earner_new_balance);
        if (Number.isFinite(commBal) && commBal >= 0) {
          finalNextBalance = commBal;
        }
        if (typeof commRes.agent1_email === "string" && commRes.agent1_email.trim()) {
          uplineAgentEmail = commRes.agent1_email.toLowerCase().trim();
        }
      }
    } catch {
      // Non-blocking agent commission parity
    }
    await Promise.resolve(
      supabase.rpc("credit_affiliate_platform_share_atomic", {
        p_raw_cpi: rawCpi,
        p_ad_id: adId,
        p_earner_email: cleanEmail,
      }),
    ).catch(() => {});
  }

  // Finalize statement row (when agent commission deducted) & chained HMAC seal AFTER commission settles
  if (onFinalizePayment && recordedFallbackPayment) {
    try {
      await onFinalizePayment({
        recorded: recordedFallbackPayment,
        grossAmountNgn: netCredited,
        netAmountNgn: finalNetCredited,
        agentCommissionDeducted,
      });
    } catch (finErr) {
      console.error("Edge fallback payment finalization error:", finErr);
    }
  }

  if (isNowExhausted) {
    await archiveExhaustedAd(supabase, adRow, nextImpCount);
  }

  const fbViews = progressAlreadyCounted ? Math.max(1, existingViews) : existingViews + 1;
  const fbMaxCap = Math.max(effCap, Number(edgePlan.maxPossibleUserCap ?? effCap));

  return jsonResponse({
    success: true,
    code: "EARN_SUCCESS",
    amount: finalNetCredited,
    net_credited: finalNetCredited,
    raw_earn_rate: earnedRate,
    capped: isCapped,
    views: fbViews,
    cap: effCap,
    maxCap: fbMaxCap,
    balance: finalNextBalance,
    clicks: nextClicks,
    atw_tier: atwAfter.tier,
    atw_level: atwAfter.tierLevel,
    holding_cap: atwAfter.isUnlimited ? null : atwAfter.holdingCap,
    attention_worth_score: atwAfter.score,
    monetized: nextMonetized === "true",
    milestoneNotified: fbMilestoneRes.monetizationNotified || fbMilestoneRes.atwNotified,
    ...(agentCommissionDeducted > 0 ? { agent_commission_deducted: agentCommissionDeducted } : {}),
    ...(uplineAgentEmail ? { upline_agent_email: uplineAgentEmail } : {}),
  });
}
