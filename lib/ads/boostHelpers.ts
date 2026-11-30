import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { syncBiddedAdActivation } from "./biddedAdsSync";
import {
  applyProductSalesSubsidy,
  convertUsdToNgn,
  getCanonicalHighlightFloorRateNgn,
  getLocalizedAdFloorRate,
  getUserCurrency,
  MIN_AD_ATTENTIONS,
} from "../utils/currency";
import { isVerifiedSubscriberProductLink } from "./pricingEnforcement";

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
        .select("id, status")
        .eq("ad_id", adId)
        .in("status", ["pending", "action_taken"])
        .limit(1)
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

  return {
    ad,
    sourceTable,
    isHighlight,
    userRow: userRes?.data || null,
    userFetchError: userRes?.error || null,
    hasActiveReports: Array.isArray(reportsRes?.data) && reportsRes.data.length > 0,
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
  addImpressionsNum: number;
  addDaysNum: number;
  newCostPerImpression?: unknown;
  newBidPrice?: unknown;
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
  totalCost: number;
  updatePayload: Record<string, any>;
}> {
  const {
    ad,
    isHighlight,
    userCountry,
    addImpressionsNum,
    addDaysNum,
    newCostPerImpression,
    newBidPrice,
    normalizedUserFrequencyCap,
    gender,
    country,
    state,
    province,
    industry,
    interest,
  } = params;

  const isUsdUser = getUserCurrency(userCountry) === "USD";
  const highlightFloorNgn = getCanonicalHighlightFloorRateNgn(userCountry);
  let adFloorRate = 15;

  if (!isHighlight) {
    const adCategory = String(
      ad.ad_type || (Array.isArray(ad.industry) ? ad.industry[0] : ad.industry) || "individual"
    )
      .trim()
      .toLowerCase();
    const baseFloorLocal = getLocalizedAdFloorRate(adCategory, userCountry);
    const subsidyQualified =
      adCategory === "product_sales"
        ? await isVerifiedSubscriberProductLink(supabaseAdmin, ad.product_cta_link)
        : false;
    const expectedFloorLocal = subsidyQualified ? applyProductSalesSubsidy(baseFloorLocal) : baseFloorLocal;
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
          totalCost: 0,
          updatePayload: {},
        };
      }
    }
  }

  const currentCost = isHighlight
    ? ad.is_bidded && ad.bid_price
      ? Math.max(highlightFloorNgn, Number(ad.bid_price))
      : highlightFloorNgn
    : Math.max(adFloorRate, Number(ad.cost_per_impression || adFloorRate));

  const requestedRateRaw = newCostPerImpression ?? newBidPrice;
  const requestedRateNgn =
    requestedRateRaw !== undefined && requestedRateRaw !== null && requestedRateRaw !== ""
      ? isUsdUser && !isHighlight && Number(requestedRateRaw) > 0 && Number(requestedRateRaw) < 50
        ? convertUsdToNgn(Number(requestedRateRaw))
        : isUsdUser && isHighlight && Number(requestedRateRaw) > 0 && Number(requestedRateRaw) < 500
        ? convertUsdToNgn(Number(requestedRateRaw))
        : Number(requestedRateRaw)
      : undefined;

  const effectiveCost = requestedRateNgn && requestedRateNgn > currentCost ? requestedRateNgn : currentCost;

  if (addDaysNum > 0 && Number(ad.campaign_days || 1) + addDaysNum > 90) {
    return {
      error: "Maximum campaign duration is 90 days.",
      adFloorRate,
      highlightFloorNgn,
      currentCost,
      effectiveCost,
      totalCost: 0,
      updatePayload: {},
    };
  }

  const remainingImpressions = Math.max(
    0,
    Number(ad.impressions ?? MIN_AD_ATTENTIONS) - Number(ad.impression_count || 0)
  );

  const totalCost = isHighlight
    ? Number(
        (
          (addDaysNum > 0 ? addDaysNum * effectiveCost : 0) +
          (effectiveCost > currentCost ? (effectiveCost - currentCost) * Math.max(1, Number(ad.campaign_days || 1)) : 0)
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
    if (addDaysNum > 0) {
      const nextDays = Math.min(90, Number(ad.campaign_days || 1) + addDaysNum);
      updatePayload.campaign_days = nextDays;
      const baseEndMs = ad.expires_at ? Math.max(Date.now(), new Date(ad.expires_at).getTime()) : Date.now();
      updatePayload.expires_at = new Date(baseEndMs + addDaysNum * 86_400_000).toISOString();
    }
    if (effectiveCost > highlightFloorNgn) {
      updatePayload.bid_price = effectiveCost;
      updatePayload.is_bidded = true;
    }
    if (totalCost > 0) {
      updatePayload.total_cost = Number((Number(ad.total_cost || 0) + totalCost).toFixed(2));
    }
    if (country !== undefined) updatePayload.country = country;
    if (state !== undefined) updatePayload.state = state;
    if (province !== undefined) updatePayload.province = province;
    if (interest) updatePayload.interest = Array.isArray(interest) ? interest[0] : interest;
  } else {
    updatePayload.cost_per_impression = effectiveCost;
    updatePayload.completed_at = null;
    if (effectiveCost > adFloorRate) {
      updatePayload.bid_price = Math.max(Number(ad.bid_price || 0), effectiveCost);
      updatePayload.is_bidded = true;
    }
    if (totalCost > 0) {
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
  if (!isHighlight) {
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
    const { evictAdFromL1FeedCaches, invalidateSharedHighlightsPool } = await import("@/lib/utils/cache");
    if (isHighlight) {
      invalidateSharedHighlightsPool();
    } else {
      evictAdFromL1FeedCaches();
    }
  } catch {}
  if (isRedisReady()) {
    redisConnection.del(`ad:detail:${adId}`, "campaigns:shared_pool:v1", "highlights:active_pool:v3").catch(() => {});
  }
}
