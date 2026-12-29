import { getAdCategoryLabel } from "@/lib/utils/currency";
import { isEncryptedFieldValue } from "@/lib/security/piiCrypto";
import type {
  AdFinancialSummary,
  AdvertiserProfileLite,
  CampaignLifecycleStatus,
} from "./adminMarketTypes";

const CLICK_COLUMNS = [
  "clicks_phone",
  "clicks_whatsapp",
  "clicks_website",
  "clicks_share",
  "clicks_email",
  "clicks_product_cta",
  "clicks_ios",
  "clicks_android",
  "clicks_watch_now",
  "clicks_read_more",
  "clicks_poll",
] as const;

export function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

export function toPosNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function toPosInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function isMonetizedFlag(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v !== "string") return false;
  const s = v.trim().toLowerCase();
  return s === "true" || s === "yes" || s === "1" || s === "t";
}

export function safePlainName(v: unknown): string {
  if (typeof v !== "string") return "";
  const t = v.trim();
  if (!t || isEncryptedFieldValue(t)) return "";
  return t;
}

export function resolveDisplayName(
  email: string,
  profile?: Partial<AdvertiserProfileLite> | null
): { displayName: string; username: string | null } {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const rawUser = safePlainName(profile?.username).replace(/^@+/, "");
  const biz = safePlainName(profile?.business_name);
  const first = safePlainName(profile?.firstName);
  const last = safePlainName(profile?.lastName);
  const fullName = [first, last].filter(Boolean).join(" ").trim();
  const displayName =
    biz || fullName || (rawUser ? `@${rawUser}` : cleanEmail ? cleanEmail.split("@")[0] : "User");
  return {
    displayName,
    username: rawUser ? `@${rawUser}` : null,
  };
}

export function getRowTotalClicks(row: Record<string, any>): number {
  const summed = CLICK_COLUMNS.reduce((acc, col) => acc + toPosInt(row?.[col]), 0);
  const explicit = Number(row?.total_clicks ?? row?.clicks);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return Math.max(Math.floor(explicit), summed);
  }
  return summed;
}

export function computeAdFinancials(
  ad: Record<string, any>,
  sourceTable: string = "addsactive"
): AdFinancialSummary {
  const isAdminPost = Boolean(ad?.is_admin_post);
  const targetImpressions = toPosInt(ad?.impressions);
  const totalViews = toPosInt(ad?.seen ?? ad?.impression_count);
  const totalCtaClicks = getRowTotalClicks(ad);
  const cpi = isAdminPost ? 0 : toPosNum(ad?.cost_per_impression ?? ad?.impression);
  const bidPrice = isAdminPost ? 0 : round2(toPosNum(ad?.bid_price));
  const isBidded = !isAdminPost && (Boolean(ad?.is_bidded) || bidPrice > 0);
  const baseCost = isAdminPost ? 0 : toPosNum(ad?.total_cost ?? ad?.cost);
  const boostCost = isAdminPost ? 0 : toPosNum(ad?.boosted_amount);
  const rawBudget = round2(baseCost + boostCost);
  const totalBudget =
    rawBudget > 0 ? rawBudget : isAdminPost ? 0 : round2(targetImpressions * cpi);
  const boostedAmount = round2(boostCost);
  const baseBudget = round2(Math.max(0, totalBudget - boostedAmount));

  const isConcluded =
    sourceTable === "completed_ads" ||
    sourceTable === "addscompleted" ||
    Boolean(ad?.completed_at);
  const isPending = sourceTable === "adds";
  const isPaused = Boolean(ad?.is_paused);

  const status: CampaignLifecycleStatus = isConcluded
    ? "concluded"
    : isPending
    ? "pending"
    : isPaused
    ? "paused"
    : "active";

  let consumedSpend = 0;
  let remainingCirculation = 0;

  if (!isAdminPost && totalBudget > 0) {
    if (isConcluded) {
      consumedSpend = totalBudget;
      remainingCirculation = 0;
    } else if (isPending) {
      consumedSpend = 0;
      remainingCirculation = 0;
    } else {
      const spendByCpi = cpi > 0 ? totalViews * cpi : 0;
      const spendByRatio =
        targetImpressions > 0
          ? totalBudget * Math.min(1, totalViews / targetImpressions)
          : 0;
      const rawConsumed = cpi > 0 ? spendByCpi : spendByRatio;
      consumedSpend = round2(Math.min(totalBudget, Math.max(0, rawConsumed)));
      remainingCirculation = round2(Math.max(0, totalBudget - consumedSpend));
    }
  }

  const progressPercent =
    totalBudget > 0
      ? Math.min(100, Math.round((consumedSpend / totalBudget) * 100))
      : targetImpressions > 0
      ? Math.min(100, Math.round((totalViews / targetImpressions) * 100))
      : 0;

  const ctr = totalViews > 0 ? round2((totalCtaClicks / totalViews) * 100) : 0;
  const effectiveCpc =
    !isAdminPost && totalCtaClicks > 0 ? round2(consumedSpend / totalCtaClicks) : null;
  const adType = String(ad?.ad_type || "business").trim().toLowerCase() || "business";
  const title =
    safePlainName(ad?.product_name) ||
    safePlainName(ad?.custom_brand_name) ||
    safePlainName(ad?.title) ||
    (safePlainName(ad?.ad_content)
      ? safePlainName(ad?.ad_content).slice(0, 64)
      : `${getAdCategoryLabel(adType)} Campaign`);

  return {
    id: String(ad?.id || ""),
    userEmail: String(ad?.user_email || ad?.email || "").trim().toLowerCase(),
    adType,
    categoryLabel: getAdCategoryLabel(adType),
    title,
    status,
    sourceTable,
    isAdminPost,
    isBidded,
    bidPrice,
    baseBudget,
    boostedAmount,
    totalBudget,
    consumedSpend,
    remainingCirculation,
    progressPercent,
    totalViews,
    targetImpressions,
    totalCtaClicks,
    ctr,
    costPerImpression: round2(cpi),
    effectiveCpc,
    estimatedPlatformFeeMin: round2(consumedSpend * 0.18),
    pollTotalVotes: Math.max(toPosInt(ad?.poll_total_votes), toPosInt(ad?.clicks_poll)),
    fraudIntercepted: toPosInt(ad?.fraud_intercepted_count),
    mutualAddsCount: toPosInt(ad?.mutual_adds_count),
    bookmarkCount: toPosInt(ad?.bookmark_count),
    pinCount: toPosInt(ad?.pin_count),
    createdAt: ad?.created_at ? String(ad.created_at) : null,
    completedAt: ad?.completed_at ? String(ad.completed_at) : null,
    country: ad?.country ? String(ad.country) : null,
    raw: ad,
  };
}

export function dedupeCampaignRows(
  activeAds: Array<Record<string, any>>,
  completedAds: Array<Record<string, any>>,
  legacyCompletedAds: Array<Record<string, any>> = []
): {
  active: AdFinancialSummary[];
  concluded: AdFinancialSummary[];
} {
  const seenIds = new Set<string>();
  const active: AdFinancialSummary[] = [];
  const concluded: AdFinancialSummary[] = [];

  for (const row of activeAds || []) {
    const id = String(row?.id || "").trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const fin = computeAdFinancials(row, "addsactive");
    if (fin.status === "concluded") {
      concluded.push(fin);
    } else {
      active.push(fin);
    }
  }

  for (const row of completedAds || []) {
    const id = String(row?.id || "").trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    concluded.push(computeAdFinancials(row, "completed_ads"));
  }

  for (const row of legacyCompletedAds || []) {
    const id = String(row?.id || "").trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    concluded.push(computeAdFinancials(row, "addscompleted"));
  }

  return { active, concluded };
}

export function computeHighlightFinancials(hl: Record<string, any>): {
  spend: number;
  boostedSpend: number;
  baseSpend: number;
  isBidded: boolean;
  bidPrice: number;
  views: number;
  clicks: number;
  isAdminPost: boolean;
} {
  const isAdminPost = Boolean(hl?.is_admin_post);
  if (isAdminPost) {
    return {
      spend: 0,
      boostedSpend: 0,
      baseSpend: 0,
      isBidded: false,
      bidPrice: 0,
      views: toPosInt(hl?.seen ?? hl?.impression_count ?? hl?.views),
      clicks: toPosInt(hl?.total_clicks ?? hl?.clicks),
      isAdminPost: true,
    };
  }
  const days = Math.max(1, toPosInt(hl?.campaign_days) || 1);
  const rawBid = toPosNum(hl?.bid_price) || 1000;
  const bidPrice = round2(toPosNum(hl?.bid_price));
  const isBidded = Boolean(hl?.is_bidded) || bidPrice > 0;
  const base =
    hl?.total_cost !== undefined && hl?.total_cost !== null
      ? toPosNum(hl.total_cost)
      : rawBid * days;
  const boost = toPosNum(hl?.boosted_amount);
  const spend = round2(base + boost);
  return {
    spend,
    boostedSpend: round2(boost),
    baseSpend: round2(Math.max(0, spend - boost)),
    isBidded,
    bidPrice,
    views: toPosInt(hl?.seen ?? hl?.impression_count ?? hl?.views),
    clicks: toPosInt(hl?.total_clicks ?? hl?.clicks),
    isAdminPost: false,
  };
}
