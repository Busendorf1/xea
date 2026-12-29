import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "../redis/clusterKeys";
import { syncBiddedAdActivation } from "./biddedAdsSync";
import { isMissingRpcFunctionError } from "./activeEditMerge";
import { computeExtendedSchedule } from "./deliveryControl";
import {
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getLocalizedAdFloorRate,
  getUserCurrency,
  MIN_AD_ATTENTIONS,
} from "../utils/currency";
import {
  ACTIVE_MODERATION_REPORT_STATUSES,
  evaluateBoostModerationHold,
} from "./moderationConstants";

export type BoostSourceTable = "addsactive" | "completed_ads" | "adds" | "newsactive" | "news";

export interface ResolvedBoostTarget {
  ad: any;
  sourceTable: BoostSourceTable;
  isHighlight: boolean;
  userRow: {
    id?: string | null;
    country?: string | null;
    wallet_pin_hash?: string | null;
    passphrase?: string | null;
    security_hold_until?: string | null;
    wallet_pin_failed_attempts?: number | null;
    wallet_pin_locked_until?: string | null;
  } | null;
  userHasLockCols?: boolean;
  userHasHoldCol?: boolean;
  userFetchError: any;
  hasActiveReports: boolean;
  hasEscalatedReport?: boolean;
  distinctPendingReporters?: number;
}

/**
 * Parallelizes the 5-table campaign lookup (`addsactive`, `completed_ads`, `adds`,
 * `newsactive`, `news`), single `users` query, and `ad_reports` moderation check in 1 RTT.
 */
export async function resolveBoostTargetAndContext(
  adId: string,
  emailLower: string
): Promise<ResolvedBoostTarget> {
  const safeQuery = async (fn: () => PromiseLike<any>) => {
    try {
      return await fn();
    } catch (err) {
      return { data: null, error: err };
    }
  };

  const [
    activeAdRes,
    completedAdRes,
    queueAdRes,
    activeHlRes,
    reviewHlRes,
    reportsRes,
    userRes,
  ] = await Promise.all([
    safeQuery(() => supabaseAdmin.from("addsactive").select("*").eq("id", adId).maybeSingle()),
    safeQuery(() => supabaseAdmin.from("completed_ads").select("*").eq("id", adId).maybeSingle()),
    safeQuery(() => supabaseAdmin.from("adds").select("*").eq("id", adId).maybeSingle()),
    safeQuery(() => supabaseAdmin.from("newsactive").select("*").eq("id", adId).maybeSingle()),
    safeQuery(() => supabaseAdmin.from("news").select("*").eq("id", adId).maybeSingle()),
    safeQuery(() =>
      supabaseAdmin
        .from("ad_reports")
        .select("id, status, reporter_email")
        .eq("ad_id", adId)
        .in("status", [...ACTIVE_MODERATION_REPORT_STATUSES])
        .limit(500)
    ),
    safeQuery(async () => {
      const primary = await supabaseAdmin
        .from("users")
        .select("id, country, wallet_pin_hash, passphrase, security_hold_until, wallet_pin_failed_attempts, wallet_pin_locked_until")
        .eq("email", emailLower)
        .maybeSingle();
      if (
        primary?.error &&
        (primary.error.code === "42703" ||
          String(primary.error.message || "").includes("security_hold_until") ||
          String(primary.error.message || "").includes("wallet_pin_"))
      ) {
        const errMsg = String(primary.error.message || "").toLowerCase();
        const missingPinHash = errMsg.includes("wallet_pin_hash");
        const missingHold = errMsg.includes("security_hold_until");
        const fbCols = [
          "id",
          "country",
          ...(missingPinHash ? [] : ["wallet_pin_hash"]),
          "passphrase",
          ...(missingHold ? [] : ["security_hold_until"]),
        ].join(", ");
        const fb = await supabaseAdmin
          .from("users")
          .select(fbCols)
          .eq("email", emailLower)
          .maybeSingle();
        if (fb?.error && fb.error.code === "42703") {
          return supabaseAdmin
            .from("users")
            .select("id, country, passphrase")
            .eq("email", emailLower)
            .maybeSingle();
        }
        return fb;
      }
      return primary;
    }),
  ]);

  let ad: any = null;
  let sourceTable: BoostSourceTable = "addsactive";
  let isHighlight = false;

  if (activeAdRes?.data) {
    ad = activeAdRes.data;
    sourceTable = "addsactive";
  } else if (completedAdRes?.data) {
    ad = completedAdRes.data;
    sourceTable = "completed_ads";
  } else if (queueAdRes?.data) {
    ad = queueAdRes.data;
    sourceTable = "adds";
  } else if (activeHlRes?.data) {
    ad = activeHlRes.data;
    sourceTable = "newsactive";
    isHighlight = true;
  } else if (reviewHlRes?.data) {
    ad = reviewHlRes.data;
    sourceTable = "news";
    isHighlight = true;
  }

  const reportRows = Array.isArray(reportsRes?.data) ? reportsRes.data : [];
  const moderationHold = evaluateBoostModerationHold(reportRows);

  const userRowData = userRes?.data || null;
  const userHasLockCols = Boolean(
    userRowData &&
      ("wallet_pin_failed_attempts" in userRowData || "wallet_pin_locked_until" in userRowData)
  );
  const userHasHoldCol = Boolean(
    !userRes?.error && userRowData && "security_hold_until" in userRowData
  );

  return {
    ad,
    sourceTable,
    isHighlight,
    userRow: userRowData,
    userHasLockCols,
    userHasHoldCol,
    userFetchError: userRes?.error || null,
    hasActiveReports: moderationHold.hasActiveReports,
    hasEscalatedReport: moderationHold.hasEscalatedReport,
    distinctPendingReporters: moderationHold.distinctPendingReporters,
  };
}

/**
 * Checks whether an account has an active 24h security hold (after Wallet PIN reset or phone change)
 * in either PostgreSQL (`users.security_hold_until`) or Redis (`security:hold:{email}`).
 * Sync-clears stale Redis hold keys when Postgres explicitly shows the hold is cleared/expired.
 */
export async function checkAccountSecurityHold(
  emailLower: string,
  dbSecurityHoldUntil?: string | null,
  dbHasHoldColumn?: boolean
): Promise<{ active: boolean; holdUntil?: string }> {
  const now = Date.now();
  const hasExplicitDbColumn = dbHasHoldColumn === true || dbSecurityHoldUntil !== undefined;
  if (dbSecurityHoldUntil) {
    const holdMs = new Date(dbSecurityHoldUntil).getTime();
    if (!Number.isNaN(holdMs) && holdMs > now) {
      return { active: true, holdUntil: dbSecurityHoldUntil };
    }
  }

  if (isRedisReady()) {
    try {
      const redisHold = await redisConnection.get(`security:hold:${emailLower}`).catch(() => null);
      if (redisHold) {
        if (hasExplicitDbColumn) {
          if (typeof (redisConnection as any).del === "function") {
            await redisConnection.del(`security:hold:${emailLower}`).catch(() => {});
          }
          return { active: false };
        }
        const holdMs = new Date(redisHold).getTime();
        if (Number.isFinite(holdMs) && holdMs <= now) {
          if (typeof (redisConnection as any).del === "function") {
            await redisConnection.del(`security:hold:${emailLower}`).catch(() => {});
          }
          return { active: false };
        }
        if (Number.isNaN(holdMs) || holdMs > now) {
          return { active: true, holdUntil: redisHold };
        }
      }
    } catch {}
  }

  return { active: false };
}

export async function computeBoostPricingAndPayload(params: {
  ad: any;
  isHighlight: boolean;
  userCountry: string | null;
  currency?: unknown;
  isAdmin?: boolean;
  addImpressionsNum: number;
  addDaysNum: number;
  newCostPerImpression?: unknown;
  newBidPrice?: unknown;
  dailyRetargetCap?: unknown;
  customPriorityBid?: unknown;
  normalizedUserFrequencyCap?: number;
  gender?: unknown;
  country?: unknown;
  state?: unknown;
  province?: unknown;
  industry?: unknown;
  interest?: unknown;
}): Promise<{
  error?: string;
  adFloorRate: number;
  highlightFloorNgn: number;
  currentCost: number;
  effectiveCost: number;
  customPriorityBidNgn: number;
  totalCost: number;
  updatePayload: Record<string, any>;
}> {
  const {
    ad,
    isHighlight,
    userCountry,
    currency,
    isAdmin = false,
    addImpressionsNum,
    addDaysNum,
    newCostPerImpression,
    newBidPrice,
    dailyRetargetCap,
    customPriorityBid,
    normalizedUserFrequencyCap,
    gender,
    country,
    state,
    province,
    industry,
    interest,
  } = params;

  const isUsdUser = getUserCurrency(userCountry) === "USD";
  const explicitCurrency = String(currency ?? "").trim().toUpperCase();
  const hlType = String(ad?.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
  const highlightFloorNgn = getCanonicalHighlightFloorRateNgn(userCountry, hlType);
  let adFloorRate = 15;

  if (explicitCurrency !== "" && explicitCurrency !== "NGN" && explicitCurrency !== "USD") {
    return {
      error: "Unsupported currency. Only NGN and USD are supported.",
      adFloorRate,
      highlightFloorNgn,
      currentCost: isHighlight ? highlightFloorNgn : adFloorRate,
      effectiveCost: isHighlight ? highlightFloorNgn : adFloorRate,
      customPriorityBidNgn: 0,
      totalCost: 0,
      updatePayload: {},
    };
  }
  const isExplicitUsdInput = explicitCurrency === "USD";

  if (!isHighlight && !isAdmin) {
    const adCategory = String(
      ad.ad_type || (Array.isArray(ad.industry) ? ad.industry[0] : ad.industry) || "individual"
    )
      .trim()
      .toLowerCase();
    const expectedFloorLocal = getLocalizedAdFloorRate(adCategory, userCountry);
    adFloorRate = isUsdUser ? convertUsdToNgn(expectedFloorLocal) : expectedFloorLocal;

    const requestedRaw = newCostPerImpression ?? newBidPrice;
    if (requestedRaw !== undefined && requestedRaw !== null && requestedRaw !== "") {
      const parsedRequestedRaw = Number(requestedRaw);
      const parsedRequestedNgn =
        isExplicitUsdInput && parsedRequestedRaw > 0
          ? convertUsdToNgn(parsedRequestedRaw)
          : parsedRequestedRaw;
      if (!Number.isFinite(parsedRequestedNgn) || parsedRequestedNgn < adFloorRate - 0.01) {
        return {
          error: `Boost rate cannot be below category floor of ${adFloorRate}.`,
          adFloorRate,
          highlightFloorNgn,
          currentCost: adFloorRate,
          effectiveCost: adFloorRate,
          customPriorityBidNgn: 0,
          totalCost: 0,
          updatePayload: {},
        };
      }
    }
  }

  const requestedRateRaw = newCostPerImpression ?? newBidPrice;
  if (requestedRateRaw !== undefined && requestedRateRaw !== null && requestedRateRaw !== "") {
    const rawNum = Number(requestedRateRaw);
    if (!Number.isFinite(rawNum) || rawNum < 0) {
      return {
        error: "Boost rate must be a valid non-negative number.",
        adFloorRate,
        highlightFloorNgn,
        currentCost: isHighlight ? highlightFloorNgn : adFloorRate,
        effectiveCost: isHighlight ? highlightFloorNgn : adFloorRate,
        customPriorityBidNgn: 0,
        totalCost: 0,
        updatePayload: {},
      };
    }
  }

  if (customPriorityBid !== undefined && customPriorityBid !== null && customPriorityBid !== "") {
    const rawCustomCheck = Number(customPriorityBid);
    if (!Number.isFinite(rawCustomCheck) || rawCustomCheck < 0) {
      return {
        error: "Custom priority bid must be a valid non-negative number.",
        adFloorRate,
        highlightFloorNgn,
        currentCost: isHighlight ? highlightFloorNgn : adFloorRate,
        effectiveCost: isHighlight ? highlightFloorNgn : adFloorRate,
        customPriorityBidNgn: 0,
        totalCost: 0,
        updatePayload: {},
      };
    }
  }

  const targetRetargetCap =
    isHighlight && hlType === "feed"
      ? Math.max(1, Math.min(3, Math.floor(Number(dailyRetargetCap ?? ad.daily_retarget_cap ?? 1))))
      : 1;
  const currentRetargetCap =
    isHighlight && hlType === "feed"
      ? Math.max(1, Math.min(3, Math.floor(Number(ad.daily_retarget_cap ?? 1))))
      : 1;
  const retargetTierNgn = (cap: number) => {
    let fee = highlightFloorNgn;
    for (let i = 1; i < cap; i++) fee = Number((fee * 2.75).toFixed(2));
    return fee;
  };
  const tierDailyNgn = isHighlight ? retargetTierNgn(targetRetargetCap) : 0;
  const prevTierDailyNgn = isHighlight ? retargetTierNgn(currentRetargetCap) : 0;

  const currentCost = isHighlight
    ? ad.is_bidded && ad.bid_price
      ? Math.max(prevTierDailyNgn, Number(ad.bid_price))
      : prevTierDailyNgn
    : Math.max(adFloorRate, Number(ad.cost_per_impression || adFloorRate));

  const requestedRateNgn =
    requestedRateRaw !== undefined && requestedRateRaw !== null && requestedRateRaw !== ""
      ? isExplicitUsdInput && Number(requestedRateRaw) > 0
        ? convertUsdToNgn(Number(requestedRateRaw))
        : Number(requestedRateRaw)
      : undefined;

  const parsedCustomPriorityRaw =
    customPriorityBid !== undefined && customPriorityBid !== null && customPriorityBid !== ""
      ? Math.max(0, Number(customPriorityBid))
      : 0;
  const customPriorityBidNgn =
    Number.isFinite(parsedCustomPriorityRaw) && parsedCustomPriorityRaw > 0
      ? Number(
          (isExplicitUsdInput
            ? convertUsdToNgn(parsedCustomPriorityRaw)
            : parsedCustomPriorityRaw
          ).toFixed(2)
        )
      : 0;

  const baseDailyRate = isHighlight ? Math.max(currentCost, tierDailyNgn) : currentCost;
  const totalHighlightDays = Math.max(1, Number(ad.campaign_days || 1) + Math.max(0, addDaysNum));
  const amortizedPriorityBonusPerDay =
    customPriorityBidNgn > 0 ? Number((customPriorityBidNgn / totalHighlightDays).toFixed(2)) : 0;

  const effectiveCost = isAdmin
    ? 0
    : isHighlight
    ? customPriorityBidNgn > 0
      ? Number((baseDailyRate + amortizedPriorityBonusPerDay).toFixed(2))
      : Math.max(tierDailyNgn, requestedRateNgn && requestedRateNgn > currentCost ? requestedRateNgn : currentCost)
    : requestedRateNgn && requestedRateNgn > currentCost
    ? requestedRateNgn
    : currentCost;

  const extensionDaysUsed = isHighlight
    ? 0
    : Math.max(0, Math.min(30, Math.floor(Number(ad.extension_days_used || 0))));
  const maxTotalCampaignDays = 90 + extensionDaysUsed;
  const currentCampaignDaysNum = Math.max(1, Math.min(365, Math.floor(Number(ad.campaign_days || 1))));
  if (addDaysNum > 0 && currentCampaignDaysNum + addDaysNum > maxTotalCampaignDays) {
    return {
      error:
        extensionDaysUsed > 0
          ? `Maximum paid campaign duration is 90 days (+${extensionDaysUsed} extended days = ${maxTotalCampaignDays} max).`
          : "Maximum campaign duration is 90 days.",
      adFloorRate,
      highlightFloorNgn,
      currentCost,
      effectiveCost,
      customPriorityBidNgn,
      totalCost: 0,
      updatePayload: {},
    };
  }

  const remainingImpressions = Math.max(
    0,
    Number(ad.impressions ?? MIN_AD_ATTENTIONS) - Number(ad.impression_count || 0)
  );

  const retargetUpgradeNgn =
    isHighlight && hlType === "feed" && targetRetargetCap > currentRetargetCap
      ? (tierDailyNgn - prevTierDailyNgn) * Math.max(1, Number(ad.campaign_days || 1))
      : 0;

  const totalCost = isAdmin
    ? 0
    : isHighlight
    ? Number(
        (
          (addDaysNum > 0 ? addDaysNum * (customPriorityBidNgn > 0 ? baseDailyRate : effectiveCost) : 0) +
          retargetUpgradeNgn +
          (customPriorityBidNgn > 0
            ? customPriorityBidNgn
            : effectiveCost > currentCost
            ? Math.max(0, (effectiveCost - currentCost) * Math.max(1, Number(ad.campaign_days || 1)) - retargetUpgradeNgn)
            : 0)
        ).toFixed(2)
      )
    : Number(
        (
          (addImpressionsNum > 0 ? addImpressionsNum * effectiveCost : 0) +
          (effectiveCost > currentCost && remainingImpressions > 0
            ? (effectiveCost - currentCost) * remainingImpressions
            : 0)
        ).toFixed(2)
      );

  const updatePayload: Record<string, any> = {
    is_paused: false,
  };

  if (isHighlight) {
    const currentDays = Math.max(1, Math.min(90, Number(ad.campaign_days || 1)));
    const nextDays = Math.min(90, currentDays + addDaysNum);
    const createdMs = ad.created_at ? new Date(ad.created_at).getTime() : Date.now();
    const schedStartMs = ad.scheduled_start_at ? new Date(ad.scheduled_start_at).getTime() : NaN;
    const startMs =
      !Number.isNaN(schedStartMs) && schedStartMs > 0
        ? Math.max(createdMs, schedStartMs)
        : Number.isNaN(createdMs)
        ? Date.now()
        : createdMs;
    const explicitEndRaw = ad.expires_at || ad.scheduled_end_at;
    const explicitEndMs = explicitEndRaw ? new Date(explicitEndRaw).getTime() : NaN;
    const derivedEndMs = startMs + currentDays * 86_400_000;
    const baseEndMs = Math.max(
      Date.now(),
      !Number.isNaN(explicitEndMs) ? explicitEndMs : 0,
      derivedEndMs
    );
    if (addDaysNum > 0) {
      updatePayload.campaign_days = nextDays;
      const nextEndIso = new Date(baseEndMs + addDaysNum * 86_400_000).toISOString();
      updatePayload.expires_at = nextEndIso;
      updatePayload.scheduled_end_at = nextEndIso;
    } else if (!ad.expires_at) {
      updatePayload.expires_at = new Date(baseEndMs).toISOString();
    }
    if (hlType === "feed") {
      updatePayload.daily_retarget_cap = targetRetargetCap;
    }
    if (isAdmin) {
      updatePayload.is_admin_post = true;
      updatePayload.bid_price = 0;
      updatePayload.is_bidded = false;
      updatePayload.total_cost = 0;
      updatePayload.boosted_amount = 0;
    } else if (effectiveCost > highlightFloorNgn || ad.is_bidded) {
      updatePayload.bid_price = Math.max(Number(ad.bid_price || 0), effectiveCost);
      updatePayload.is_bidded = effectiveCost > highlightFloorNgn || Boolean(ad.is_bidded);
    }
    if (!isAdmin && (addDaysNum > 0 || effectiveCost > currentCost || totalCost > 0)) {
      updatePayload.is_boosted = true;
      updatePayload.boosted_amount = Number((Number(ad.boosted_amount || 0) + totalCost).toFixed(2));
      updatePayload.boosted_at = new Date().toISOString();
    }
    if (country !== undefined) updatePayload.country = country;
    if (state !== undefined) updatePayload.state = state;
    if (province !== undefined) updatePayload.province = province;
    if (interest) updatePayload.interest = Array.isArray(interest) ? interest[0] : interest;
  } else {
    updatePayload.cost_per_impression = isAdmin ? 0 : effectiveCost;
    updatePayload.completed_at = null;
    if (isAdmin) {
      updatePayload.is_admin_post = true;
      updatePayload.bid_price = 0;
      updatePayload.is_bidded = false;
      updatePayload.total_cost = 0;
      updatePayload.boosted_amount = 0;
    } else if (effectiveCost > adFloorRate) {
      updatePayload.bid_price = Math.max(Number(ad.bid_price || 0), effectiveCost);
      updatePayload.is_bidded = true;
    }
    if (!isAdmin && totalCost > 0) {
      updatePayload.is_boosted = true;
      updatePayload.boosted_amount = Number((Number(ad.boosted_amount || 0) + totalCost).toFixed(2));
      updatePayload.boosted_at = new Date().toISOString();
    }
    if (addImpressionsNum > 0) {
      updatePayload.impressions = Number(ad.impressions || MIN_AD_ATTENTIONS) + addImpressionsNum;
    }
    if (addDaysNum > 0) {
      const nowBoostMs = Date.now();
      const schedule = computeExtendedSchedule(ad, addDaysNum, nowBoostMs);
      updatePayload.campaign_days = Math.min(365, schedule.nextCampaignDays);
      updatePayload.scheduled_end_at = new Date(schedule.nextEndMs).toISOString();
      const prevStage = Number(ad.broadening_stage || 0) >= 2 ? 2 : Number(ad.broadening_stage || 0) === 1 ? 1 : 0;
      const prevRollover = Boolean(ad.is_rollover);
      const nextTargetImps = Math.max(
        0,
        Number(updatePayload.impressions ?? ad.impressions ?? MIN_AD_ATTENTIONS)
      );
      const deliveredImps = Math.max(0, Number(ad.impression_count || 0));
      const impRatio = nextTargetImps > 0 ? Math.min(1, deliveredImps / nextTargetImps) : 1;
      const allowNew = Boolean(ad.allow_new_signups);
      const allowSmart = ad.allow_smart_broadening !== false;
      let nextStage = prevStage;
      let nextRollover = prevRollover;
      if (schedule.durationRatioAfter < 0.8) {
        nextStage = 0;
        nextRollover = false;
      } else if (schedule.durationRatioAfter < 1.0) {
        nextRollover = false;
        if ((!allowSmart && !allowNew) || impRatio >= 0.8) {
          nextStage = 0;
        } else if (nextStage >= 2) {
          nextStage = 1;
        }
      }
      updatePayload.is_rollover = nextRollover;
      updatePayload.broadening_stage = nextStage;
      if (!nextRollover) {
        updatePayload.rollover_started_at = null;
        if (prevRollover) {
          updatePayload.rollover_notified_at = null;
        }
      }
    }
    if (normalizedUserFrequencyCap !== undefined) {
      updatePayload.user_frequency_cap = normalizedUserFrequencyCap;
    }
    if (gender) updatePayload.gender = gender;
    if (country !== undefined) updatePayload.country = country;
    if (state !== undefined) updatePayload.state = state;
    if (province !== undefined) updatePayload.province = province;
    if (industry) updatePayload.industry = Array.isArray(industry) ? industry : [industry];
    if (interest) updatePayload.interest = Array.isArray(interest) ? interest : [interest];
  }

  return {
    adFloorRate,
    highlightFloorNgn,
    currentCost,
    effectiveCost,
    customPriorityBidNgn,
    totalCost,
    updatePayload,
  };
}

export async function applyCampaignBoostDatabaseUpdates(params: {
  ad: any;
  adId: string;
  emailLower: string;
  isHighlight: boolean;
  sourceTable: BoostSourceTable;
  updatePayload: Record<string, any>;
  effectiveCost: number;
  adFloorRate: number;
  reference?: string;
  addImpressionsNum?: number;
  addDaysNum?: number;
  boostAmount?: number;
  dailyRetargetCap?: number;
  hlFloorNgn?: number;
  isAdmin?: boolean;
  patch?: Record<string, any>;
}): Promise<void> {
  const {
    ad,
    adId,
    emailLower,
    isHighlight,
    sourceTable,
    updatePayload,
    effectiveCost,
    adFloorRate,
    reference,
    addImpressionsNum,
    addDaysNum,
    boostAmount,
    dailyRetargetCap,
    hlFloorNgn,
    isAdmin,
    patch,
  } = params;

  let effectiveIsAdminPost = Boolean(
    isAdmin || ad?.is_admin_post || updatePayload.is_admin_post
  );
  let authoritativeIndustry = updatePayload.industry ?? ad?.industry;
  let authoritativeCost = effectiveCost;
  let authoritativeIsBidded =
    !effectiveIsAdminPost &&
    (isHighlight
      ? Boolean(ad?.is_bidded || updatePayload.is_bidded)
      : effectiveCost > adFloorRate || Boolean(ad?.is_bidded || updatePayload.is_bidded));
  let authoritativeCountry = updatePayload.country ?? ad?.country;

  const resolvedAddImps =
    addImpressionsNum !== undefined
      ? Math.max(0, Math.floor(Number(addImpressionsNum || 0)))
      : !isHighlight && updatePayload.impressions !== undefined
      ? Math.max(0, Math.floor(Number(updatePayload.impressions) - Number(ad?.impressions || 0)))
      : 0;
  const resolvedAddDays =
    addDaysNum !== undefined
      ? Math.max(0, Math.floor(Number(addDaysNum || 0)))
      : updatePayload.campaign_days !== undefined
      ? Math.max(0, Math.floor(Number(updatePayload.campaign_days) - Number(ad?.campaign_days || 1)))
      : 0;
  const resolvedBoostAmt = effectiveIsAdminPost
    ? 0
    : boostAmount !== undefined
    ? Math.max(0, Number(boostAmount || 0))
    : updatePayload.boosted_amount !== undefined
    ? Math.max(0, Number((Number(updatePayload.boosted_amount) - Number(ad?.boosted_amount || 0)).toFixed(2)))
    : 0;
  const resolvedPatch: Record<string, any> = patch ?? {
    ...(updatePayload.user_frequency_cap !== undefined
      ? { user_frequency_cap: updatePayload.user_frequency_cap }
      : {}),
    ...(updatePayload.gender !== undefined ? { gender: updatePayload.gender } : {}),
    ...(updatePayload.country !== undefined ? { country: updatePayload.country } : {}),
    ...(updatePayload.state !== undefined ? { state: updatePayload.state } : {}),
    ...(updatePayload.province !== undefined ? { province: updatePayload.province } : {}),
    ...(updatePayload.industry !== undefined ? { industry: updatePayload.industry } : {}),
    ...(updatePayload.interest !== undefined ? { interest: updatePayload.interest } : {}),
  };

  let exitedRollover =
    Boolean(ad?.is_rollover) && updatePayload.is_rollover === false;
  let usedAtomicRpc = false;
  if (typeof (supabaseAdmin as any)?.rpc === "function") {
    if (isHighlight) {
      const rpcRes = await supabaseAdmin.rpc("apply_highlight_boost_atomic", {
        p_highlight_id: adId,
        p_user_email: emailLower,
        p_source_table: sourceTable === "news" ? "news" : "newsactive",
        p_add_days: resolvedAddDays,
        p_boost_amount: resolvedBoostAmt,
        p_new_bid_price: effectiveIsAdminPost ? 0 : Math.max(0, Number(effectiveCost || 0)),
        p_floor_ngn: Math.max(0, Number(hlFloorNgn ?? 0)),
        p_is_bidded: authoritativeIsBidded,
        p_daily_retarget_cap: Math.max(
          1,
          Math.min(3, Math.floor(Number(dailyRetargetCap ?? updatePayload.daily_retarget_cap ?? ad?.daily_retarget_cap ?? 1)))
        ),
        p_is_admin_post: effectiveIsAdminPost,
        p_patch: resolvedPatch,
        p_reference: reference || null,
      });
      if (!rpcRes?.error) {
        if (rpcRes?.data && rpcRes.data.success === false) {
          throw new Error(rpcRes.data.error || "Atomic highlight boost failed");
        }
        usedAtomicRpc = true;
      } else if (!isMissingRpcFunctionError(rpcRes.error, "apply_highlight_boost_atomic")) {
        throw rpcRes.error;
      }
    } else {
      const rpcRes = await supabaseAdmin.rpc("apply_ad_boost_atomic", {
        p_ad_id: adId,
        p_user_email: emailLower,
        p_source_table: sourceTable,
        p_add_impressions: resolvedAddImps,
        p_add_days: resolvedAddDays,
        p_boost_amount: resolvedBoostAmt,
        p_new_cpi: effectiveIsAdminPost ? 0 : Math.max(0, Number(effectiveCost || 0)),
        p_is_bidded: authoritativeIsBidded,
        p_is_admin_post: effectiveIsAdminPost,
        p_patch: resolvedPatch,
        p_reference: reference || null,
      });
      if (!rpcRes?.error) {
        if (rpcRes?.data && rpcRes.data.success === false) {
          throw new Error(rpcRes.data.error || "Atomic campaign boost failed");
        }
        usedAtomicRpc = true;
        if (rpcRes?.data && typeof rpcRes.data === "object") {
          if (rpcRes.data.industry !== undefined) authoritativeIndustry = rpcRes.data.industry;
          if (rpcRes.data.bid_price !== undefined || rpcRes.data.cost_per_impression !== undefined) {
            authoritativeCost = Number(rpcRes.data.bid_price || rpcRes.data.cost_per_impression || effectiveCost);
          }
          if (rpcRes.data.is_bidded !== undefined) authoritativeIsBidded = Boolean(rpcRes.data.is_bidded);
          if (rpcRes.data.is_admin_post !== undefined) effectiveIsAdminPost = Boolean(rpcRes.data.is_admin_post);
          if (rpcRes.data.country !== undefined) authoritativeCountry = rpcRes.data.country;
          if (rpcRes.data.exited_rollover === true) exitedRollover = true;
        }
      } else if (!isMissingRpcFunctionError(rpcRes.error, "apply_ad_boost_atomic")) {
        throw rpcRes.error;
      }
    }
  }

  if (!usedAtomicRpc) {
    if (isHighlight) {
      const primaryTable = sourceTable === "news" ? "news" : "newsactive";
      const peerTable = primaryTable === "newsactive" ? "news" : "newsactive";
      const { error: primaryErr } = await supabaseAdmin
        .from(primaryTable)
        .update(updatePayload)
        .eq("id", adId);
      if (primaryErr) {
        throw primaryErr;
      }
      try {
        const { error: peerErr } = await supabaseAdmin
          .from(peerTable)
          .update(updatePayload)
          .eq("id", adId);
        if (peerErr) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "boost_highlight_peer_update_failed",
              adId,
              sourceTable: primaryTable,
              peerTable,
              error: peerErr?.message || String(peerErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } catch (peerThrow: any) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "boost_highlight_peer_update_failed",
            adId,
            sourceTable: primaryTable,
            peerTable,
            error: peerThrow?.message || String(peerThrow),
            timestamp: new Date().toISOString(),
          })
        );
      }
    } else if (sourceTable === "completed_ads") {
      const { resolveUserIdByEmail } = await import("@/lib/auth/userIdResolver");
      const ownerUserId = await resolveUserIdByEmail(emailLower).catch(() => null);
      const nowReactivateIso = new Date().toISOString();
      const prevExtUsed = Math.max(0, Math.min(30, Math.floor(Number(ad?.extension_days_used || 0))));
      const rawBaseDays = Math.max(1, Math.floor(Number(ad?.campaign_days || 1)));
      const baseReactivateDays =
        prevExtUsed > 0
          ? Math.max(1, Math.min(90, rawBaseDays - prevExtUsed))
          : Math.min(365, rawBaseDays);
      const reactivateAddDays = Math.max(0, Math.floor(Number(resolvedAddDays || 0)));
      const reactivateDays =
        reactivateAddDays > 0
          ? Math.min(prevExtUsed > 0 ? 90 : 365, baseReactivateDays + reactivateAddDays)
          : baseReactivateDays;
      const resetFields = {
        campaign_days: reactivateDays,
        scheduled_start_at: null,
        scheduled_end_at: new Date(Date.now() + reactivateDays * 86_400_000).toISOString(),
        extension_days_used: 0,
        allow_new_signups: false,
        allow_smart_broadening: true,
        broadening_control_updated_at: null,
        rollover_balance: 0,
        daily_impression_count: 0,
        last_reset_date: null,
        completed_at: null,
        is_paused: false,
        is_rollover: false,
        broadening_stage: 0,
        rollover_started_at: null,
        rollover_notified_at: null,
        approved_at: nowReactivateIso,
        created_at: nowReactivateIso,
      };
      const reactivatedAd = {
        ...ad,
        ...updatePayload,
        ...(ownerUserId ? { user_id: ownerUserId } : {}),
        ...resetFields,
      };
      const { error: upsertErr } = await supabaseAdmin.from("addsactive").upsert([reactivatedAd]);
      if (upsertErr) {
        throw upsertErr;
      }
      const [addsSettled, delCompletedSettled, delLegacyCompletedSettled] = await Promise.allSettled([
        Promise.resolve().then(() =>
          supabaseAdmin.from("adds").update({ ...updatePayload, ...resetFields }).eq("id", adId)
        ),
        Promise.resolve().then(() => supabaseAdmin.from("completed_ads").delete().eq("id", adId)),
        Promise.resolve().then(() => supabaseAdmin.from("addscompleted").delete().eq("id", adId)),
      ]);
      const addsErr =
        addsSettled.status === "rejected" ? addsSettled.reason : addsSettled.value?.error;
      if (addsErr) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "boost_completed_ad_mirror_update_failed",
            adId,
            table: "adds",
            error: addsErr?.message || String(addsErr),
            timestamp: new Date().toISOString(),
          })
        );
      }
      const delCompletedErr =
        delCompletedSettled.status === "rejected"
          ? delCompletedSettled.reason
          : delCompletedSettled.value?.error;
      if (delCompletedErr) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "boost_completed_ad_archive_delete_failed",
            adId,
            table: "completed_ads",
            error: delCompletedErr?.message || String(delCompletedErr),
            timestamp: new Date().toISOString(),
          })
        );
      }
      const delLegacyErr =
        delLegacyCompletedSettled.status === "rejected"
          ? delLegacyCompletedSettled.reason
          : delLegacyCompletedSettled.value?.error;
      if (delLegacyErr && String((delLegacyErr as any)?.code || "") !== "42P01") {
        console.warn("⚠️ boost_completed_ad addscompleted cleanup notice:", delLegacyErr);
      }
    } else {
      const primaryTable = sourceTable === "adds" ? "adds" : "addsactive";
      const peerTable = primaryTable === "addsactive" ? "adds" : "addsactive";
      const { error: primaryErr } = await supabaseAdmin
        .from(primaryTable)
        .update(updatePayload)
        .eq("id", adId);
      if (primaryErr) {
        throw primaryErr;
      }
      try {
        const { error: peerErr } = await supabaseAdmin
          .from(peerTable)
          .update(updatePayload)
          .eq("id", adId);
        if (peerErr) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "boost_ad_peer_update_failed",
              adId,
              sourceTable: primaryTable,
              peerTable,
              error: peerErr?.message || String(peerErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } catch (peerThrow: any) {
        console.error(
          JSON.stringify({
            level: "error",
            event: "boost_ad_peer_update_failed",
            adId,
            sourceTable: primaryTable,
            peerTable,
            error: peerThrow?.message || String(peerThrow),
            timestamp: new Date().toISOString(),
          })
        );
      }
    }
  }

  // Evict stale L1/Redis pool entries & old bid ZSET entries FIRST, then re-ZADD authoritative bid.
  if (!isHighlight && sourceTable === "completed_ads" && (ad?.retarget_spec || updatePayload?.retarget_spec)) {
    try {
      const { invalidateActiveRetargetAdvertisersCache } = await import("@/lib/ads/savedAudienceServer");
      invalidateActiveRetargetAdvertisersCache();
    } catch {}
  }
  try {
    const {
      evictAdFromL1FeedCaches,
      invalidateAllHighlights,
      invalidateSharedHighlightsPool,
      invalidateCachedUserCampaigns,
    } = await import("@/lib/utils/cache");
    if (isHighlight) {
      if (typeof invalidateAllHighlights === "function") {
        await invalidateAllHighlights().catch(() => {});
      } else {
        invalidateSharedHighlightsPool();
      }
    } else {
      evictAdFromL1FeedCaches();
    }
    if (typeof invalidateCachedUserCampaigns === "function" && emailLower) {
      await invalidateCachedUserCampaigns(emailLower).catch(() => {});
    }
  } catch {}
  if (isRedisReady()) {
    await deleteRedisKeysClusterSafe(redisConnection, [
      `ad:detail:${adId}`,
      `ad:public:status:${adId}`,
      "campaigns:shared_pool:v1",
      "highlights:active_pool:v3",
      ...(isHighlight ? [`hl:meta:${adId}`] : []),
      ...(exitedRollover ? [`rollover:notified:${adId}`] : []),
    ]);
    if (isHighlight) {
      await redisConnection.incr("highlights:v4:ver").catch(() => {});
    } else if (typeof (redisConnection as any).incr === "function") {
      await Promise.allSettled([
        redisConnection.incr("feed:pool:version").catch(() => {}),
        redisConnection.incr("admin:campaigns:version").catch(() => {}),
      ]);
    }
    if (!isHighlight) {
      const { invalidateAdBudgetCache } = await import("@/lib/impressions/budgetReservation");
      await invalidateAdBudgetCache(adId);
      const boostCountries = Array.from(
        new Set(
          [ad?.country, updatePayload?.country, authoritativeCountry]
            .flatMap((c) => (Array.isArray(c) ? c : [c]))
            .map((c) => (typeof c === "string" ? c.trim() : ""))
            .filter(Boolean)
        )
      ).join(",");
      const { evictAdFromRedisCategoryPools } = await import("@/lib/feed/categoryPoolKeys");
      await evictAdFromRedisCategoryPools(redisConnection, adId, {
        adType: ad?.ad_type,
        isAdminPost: effectiveIsAdminPost,
        country: boostCountries || null,
      }).catch(() => {});
      if (effectiveIsAdminPost && !Boolean(ad?.is_admin_post)) {
        await evictAdFromRedisCategoryPools(redisConnection, adId, {
          adType: ad?.ad_type,
          isAdminPost: false,
          country: boostCountries || null,
        }).catch(() => {});
        if (ad?.is_bidded) {
          await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
        }
      }
    }
  } else if (!isHighlight && effectiveIsAdminPost && !Boolean(ad?.is_admin_post) && ad?.is_bidded) {
    await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
  }

  // Keep `bidded_ads` and Redis ranking synced using localized category floor rates
  if (!isHighlight && !effectiveIsAdminPost) {
    if (authoritativeCost > adFloorRate || (usedAtomicRpc && authoritativeIsBidded)) {
      await syncBiddedAdActivation(
        supabaseAdmin,
        {
          adId,
          userEmail: emailLower,
          adType: ad.ad_type,
          industry: authoritativeIndustry,
          costPerImpression: authoritativeCost,
          bidPrice: authoritativeCost,
          isBidded: true,
          isAdminPost: false,
        },
        { redis: redisConnection, isRedisReady }
      );
    } else if (!ad.is_bidded) {
      await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
    }
  }
}
