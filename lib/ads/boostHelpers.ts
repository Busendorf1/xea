import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { syncBiddedAdActivation } from "./biddedAdsSync";
import {
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getLocalizedAdFloorRate,
  getUserCurrency,
  MIN_AD_ATTENTIONS,
} from "../utils/currency";

export type BoostSourceTable = "addsactive" | "completed_ads" | "adds" | "newsactive" | "news";

export interface ResolvedBoostTarget {
  ad: any;
  sourceTable: BoostSourceTable;
  isHighlight: boolean;
  userRow: {
    country?: string | null;
    wallet_pin_hash?: string | null;
    passphrase?: string | null;
    security_hold_until?: string | null;
  } | null;
  userFetchError: any;
  hasActiveReports: boolean;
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
        .in("status", ["pending", "action_taken", "suspended", "rejected", "removed", "banned"])
        .limit(20)
    ),
    safeQuery(async () => {
      const primary = await supabaseAdmin
        .from("users")
        .select("country, wallet_pin_hash, passphrase, security_hold_until")
        .eq("email", emailLower)
        .maybeSingle();
      if (
        primary?.error &&
        (primary.error.code === "42703" || String(primary.error.message || "").includes("security_hold_until"))
      ) {
        return supabaseAdmin
          .from("users")
          .select("country, wallet_pin_hash, passphrase")
          .eq("email", emailLower)
          .maybeSingle();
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
  const hasEscalatedReport = reportRows.some((r: any) =>
    ["action_taken", "suspended", "rejected", "removed", "banned"].includes(
      String(r?.status || "").toLowerCase()
    )
  );
  const distinctPendingReporters = new Set(
    reportRows
      .filter((r: any) => String(r?.status || "").toLowerCase() === "pending")
      .map((r: any) => String(r?.reporter_email || r?.id || "").trim().toLowerCase())
      .filter(Boolean)
  );

  return {
    ad,
    sourceTable,
    isHighlight,
    userRow: userRes?.data || null,
    userFetchError: userRes?.error || null,
    hasActiveReports: hasEscalatedReport || distinctPendingReporters.size >= 3,
  };
}

/**
 * Checks whether an account has an active 24h security hold (after Wallet PIN reset or phone change)
 * in either PostgreSQL (`users.security_hold_until`) or Redis (`security:hold:{email}`).
 */
export async function checkAccountSecurityHold(
  emailLower: string,
  dbSecurityHoldUntil?: string | null
): Promise<{ active: boolean; holdUntil?: string }> {
  const now = Date.now();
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
        const holdMs = new Date(redisHold).getTime();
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
  const hlType = String(ad?.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
  const highlightFloorNgn = getCanonicalHighlightFloorRateNgn(userCountry, hlType);
  let adFloorRate = 15;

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
        isUsdUser && parsedRequestedRaw > 0 && parsedRequestedRaw < 50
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
      ? isUsdUser && !isHighlight && Number(requestedRateRaw) > 0 && Number(requestedRateRaw) < 50
        ? convertUsdToNgn(Number(requestedRateRaw))
        : isUsdUser && isHighlight && Number(requestedRateRaw) > 0 && Number(requestedRateRaw) < 2000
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
          (
            isUsdUser && parsedCustomPriorityRaw < 2000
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

  if (addDaysNum > 0 && Number(ad.campaign_days || 1) + addDaysNum > 90) {
    return {
      error: "Maximum campaign duration is 90 days.",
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
    if (!isAdmin && totalCost > 0) {
      updatePayload.total_cost = Number((Number(ad.total_cost || 0) + totalCost).toFixed(2));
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
      updatePayload.total_cost = Number((Number(ad.total_cost || 0) + totalCost).toFixed(2));
    }
    if (addImpressionsNum > 0) {
      updatePayload.impressions = Number(ad.impressions || MIN_AD_ATTENTIONS) + addImpressionsNum;
    }
    if (addDaysNum > 0) {
      updatePayload.campaign_days = Math.min(90, Number(ad.campaign_days || 1) + addDaysNum);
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
}): Promise<void> {
  const { ad, adId, emailLower, isHighlight, sourceTable, updatePayload, effectiveCost, adFloorRate } = params;

  if (isHighlight) {
    await Promise.all([
      supabaseAdmin.from("news").update(updatePayload).eq("id", adId),
      supabaseAdmin.from("newsactive").update(updatePayload).eq("id", adId),
    ]);
  } else if (sourceTable === "completed_ads") {
    const reactivatedAd = {
      ...ad,
      ...updatePayload,
      completed_at: null,
      is_paused: false,
      is_rollover: false,
      broadening_stage: 0,
      rollover_started_at: null,
      rollover_notified_at: null,
      approved_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };
    await Promise.all([
      supabaseAdmin.from("addsactive").upsert([reactivatedAd]),
      supabaseAdmin.from("adds").update(updatePayload).eq("id", adId),
      supabaseAdmin.from("completed_ads").delete().eq("id", adId),
    ]);
  } else {
    await Promise.all([
      supabaseAdmin.from("adds").update(updatePayload).eq("id", adId),
      supabaseAdmin.from("addsactive").update(updatePayload).eq("id", adId),
    ]);
  }

  // Keep `bidded_ads` and Redis ranking synced using localized category floor rates
  if (!isHighlight && !Boolean(updatePayload.is_admin_post)) {
    if (effectiveCost > adFloorRate) {
      await syncBiddedAdActivation(
        supabaseAdmin,
        {
          adId,
          userEmail: emailLower,
          adType: ad.ad_type,
          industry: ad.industry,
          costPerImpression: effectiveCost,
          bidPrice: effectiveCost,
          isBidded: true,
          isAdminPost: Boolean(ad.is_admin_post),
        },
        { redis: redisConnection, isRedisReady }
      );
    } else if (!ad.is_bidded) {
      await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
    }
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
    await redisConnection
      .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1", "highlights:active_pool:v3", "bids:zset:global")
      .catch(() => {});
  }
}
