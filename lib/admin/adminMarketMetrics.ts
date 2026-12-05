import {
  AD_FLOOR_CATEGORIES,
  getAdCategoryLabel,
} from "@/lib/utils/currency";
import { isEncryptedFieldValue } from "@/lib/security/piiCrypto";

export type CampaignLifecycleStatus = "active" | "paused" | "pending" | "concluded";

export interface AdFinancialSummary {
  id: string;
  userEmail: string;
  adType: string;
  categoryLabel: string;
  title: string;
  status: CampaignLifecycleStatus;
  sourceTable: string;
  isAdminPost: boolean;
  isBidded: boolean;
  bidPrice: number;
  baseBudget: number;
  boostedAmount: number;
  totalBudget: number;
  consumedSpend: number;
  remainingCirculation: number;
  progressPercent: number;
  totalViews: number;
  targetImpressions: number;
  totalCtaClicks: number;
  ctr: number;
  costPerImpression: number;
  effectiveCpc: number | null;
  estimatedPlatformFeeMin: number;
  pollTotalVotes: number;
  fraudIntercepted: number;
  mutualAddsCount: number;
  createdAt: string | null;
  completedAt: string | null;
  country: string | null;
  raw: Record<string, any>;
}

export interface CategoryCirculationRow {
  category: string;
  label: string;
  isHighlightRow: boolean;
  activeAdsCount: number;
  concludedAdsCount: number;
  pendingAdsCount: number;
  inCirculation: number;
  beingSpentCommitted: number;
  beingSpentConsumed: number;
  spentSoFar: number;
  shareOfCirculationPct: number;
  totalViews: number;
  totalCtaClicks: number;
  ctr: number;
  avgCpi: number;
  worthOfAttention: number;
  worthPerView: number;
  totalFocusSeconds: number;
}

export interface AdvertiserProfileLite {
  email: string;
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  business_name?: string | null;
  profileImage?: string | null;
  country?: string | null;
  monetized?: unknown;
  atw_tier?: string | null;
  balance?: number | string | null;
  withdrawal?: number | string | null;
}

export interface AdvertiserLeaderboardEntry {
  userEmail: string;
  displayName: string;
  username: string | null;
  country: string | null;
  isMonetized: boolean;
  totalSpend: number;
  activeSpendCommitted: number;
  activeSpendConsumed: number;
  activeRemainingCirculation: number;
  concludedSpend: number;
  activeAdsCount: number;
  concludedAdsCount: number;
  totalAdsCount: number;
  isCurrentlyRunning: boolean;
  totalViews: number;
  totalCtaClicks: number;
  ctr: number;
  categories: string[];
  ads: AdFinancialSummary[];
}

export interface PlatformFinancialSummary {
  inCirculationTotal: number;
  beingSpentCommitted: number;
  beingSpentConsumed: number;
  pendingApprovalBudget: number;
  spentSoFarDelivered: number;
  concludedAdsSpend: number;
  grossBookedVolume: number;
  highlightsSpend: number;
  // Total Platform Money Pools / GDP
  platformGdpTotal: number;
  totalAdsVolume: number;
  adsBoostedSpend: number;
  activeHighlightsSpend: number;
  pendingHighlightsBudget: number;
  pendingHighlightsCount: number;
  concludedHighlightsSpend: number;
  highlightsBoostedSpend: number;
  totalHighlightsVolume: number;
  // Bidding & Boosted Pools
  adsBiddedSpend: number;
  biddedAdsCount: number;
  highlightsBiddedSpend: number;
  biddedHighlightsCount: number;
  activeBiddingPoolWorth: number;
  totalBiddingPoolWorth: number;
  totalBoostedPoolWorth: number;
  totalBidAndBoostPoolWorth: number;
  // Revenue & Pool Splits
  platformEarnedRealized: number;
  platformTotalEarnedIncludingHighlights: number;
  platformFee15Benchmark: number;
  netCompanyAdFee13_5Pct: number;
  affiliatePool1_5Pct: number;
  agentFollowerPoolEarned: number;
  unmonetizedPlatformEarned: number;
  unmonetizedViewsCount: number;
  platformEarningAccruingMinFee: number;
  platformEarningToday: number;
  platformEarning7d: number;
  platformEarning30d: number;
  // Attention Valuation
  totalWorthOfAttention: number;
  totalPaidViews: number;
  totalAttentionSeconds: number;
  avgWorthPerView: number;
  avgWorthPerAttentionMinute: number;
  worthPerSecond: number;
  worthOfOneAttention: number;
  worthOf16Seconds: number;
  worthOf60Seconds: number;
  worthOf1Hour: number;
  worthOf1Day: number;
  worthOf1Week: number;
  worthOf1Month: number;
  // User Payouts
  totalPaidOutWithdrawals: number;
  totalEarningsCredited: number;
  yetToBePaidOutWalletBalances: number;
  yetToBePaidOutPendingWithdrawals: number;
  yetToBePaidOutActiveEarnerPool: number;
  totalUnpaidLiability: number;
  forfeitedAbsorbed: number;
  treasuryBalance: number;
  activeAdsCount: number;
  concludedAdsCount: number;
  pendingAdsCount: number;
  activeHighlightsCount: number;
  totalAdvertisersCount: number;
  activeAdvertisersCount: number;
}

export interface AdAudienceUserEntry {
  userEmail: string;
  displayName: string;
  username: string | null;
  country: string | null;
  atwTier: string | null;
  isMonetized: boolean;
  views: number;
  clicked: boolean;
  clickChannels: Array<{ clickType: string; count: number }>;
  totalClicks: number;
  votedPoll: boolean;
  pollOptionIndex: number | null;
  focusSeconds: number;
  focusIsEstimated: boolean;
  totalEarned: number;
  lastActiveAt: string | null;
}

export interface AdAudienceSummary {
  uniqueViewers: number;
  uniqueClickers: number;
  uniqueEarners: number;
  totalViews: number;
  totalCtaClicksLogged: number;
  totalFocusSeconds: number;
  avgFocusSecondsPerViewer: number;
  totalPaidToEarners: number;
  ctaPerUserTrackingActive: boolean;
}

export interface AdAudienceIntelligence {
  summary: AdAudienceSummary;
  viewers: AdAudienceUserEntry[];
  clickers: AdAudienceUserEntry[];
  topTimeSpent: AdAudienceUserEntry[];
  topEarners: AdAudienceUserEntry[];
}

export interface TopListenerEntry {
  userEmail: string;
  displayName: string;
  username: string | null;
  country: string | null;
  atwTier: string | null;
  isMonetized: boolean;
  totalEarned: number;
  platformRetainedRevenue: number;
  totalFocusSeconds: number;
  focusIsEstimated: boolean;
  totalViews: number;
  totalClicks: number;
  buyClicks: number;
  walletBalance: number;
  totalWithdrawn: number;
  lastActiveAt: string | null;
}

const BUY_CLICK_TYPES = new Set(["product_cta", "website", "whatsapp", "phone"]);

const CLICK_COLUMNS = [
  "clicks_phone",
  "clicks_whatsapp",
  "clicks_website",
  "clicks_email",
  "clicks_product_cta",
  "clicks_ios",
  "clicks_android",
  "clicks_watch_now",
  "clicks_read_more",
  "clicks_poll",
] as const;

function round2(n: number): number {
  return Math.round((Number.isFinite(n) ? n : 0) * 100) / 100;
}

function toPosNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function toPosInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function isMonetizedFlag(v: unknown): boolean {
  if (v === true || v === 1) return true;
  if (typeof v !== "string") return false;
  const s = v.trim().toLowerCase();
  return s === "true" || s === "yes" || s === "1" || s === "t";
}

function safePlainName(v: unknown): string {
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
    estimatedPlatformFeeMin: round2(consumedSpend * 0.15),
    pollTotalVotes: Math.max(toPosInt(ad?.poll_total_votes), toPosInt(ad?.clicks_poll)),
    fraudIntercepted: toPosInt(ad?.fraud_intercepted_count),
    mutualAddsCount: toPosInt(ad?.mutual_adds_count),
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

export function aggregateCategoryCirculation(
  activeAds: AdFinancialSummary[],
  concludedAds: AdFinancialSummary[],
  pendingAds: Array<Record<string, any>> = [],
  activeHighlights: Array<Record<string, any>> = []
): CategoryCirculationRow[] {
  const buckets = new Map<
    string,
    {
      label: string;
      isHighlightRow: boolean;
      activeAdsCount: number;
      concludedAdsCount: number;
      pendingAdsCount: number;
      inCirculation: number;
      beingSpentCommitted: number;
      beingSpentConsumed: number;
      spentSoFar: number;
      totalViews: number;
      totalCtaClicks: number;
      cpiSum: number;
      cpiCount: number;
    }
  >();

  const ensureBucket = (key: string, label: string, isHighlightRow = false) => {
    let b = buckets.get(key);
    if (!b) {
      b = {
        label,
        isHighlightRow,
        activeAdsCount: 0,
        concludedAdsCount: 0,
        pendingAdsCount: 0,
        inCirculation: 0,
        beingSpentCommitted: 0,
        beingSpentConsumed: 0,
        spentSoFar: 0,
        totalViews: 0,
        totalCtaClicks: 0,
        cpiSum: 0,
        cpiCount: 0,
      };
      buckets.set(key, b);
    }
    return b;
  };

  for (const cat of AD_FLOOR_CATEGORIES) {
    ensureBucket(cat, getAdCategoryLabel(cat), false);
  }

  for (const ad of activeAds) {
    if (ad.isAdminPost) continue;
    const b = ensureBucket(ad.adType, getAdCategoryLabel(ad.adType), false);
    b.activeAdsCount += 1;
    b.inCirculation = round2(b.inCirculation + ad.remainingCirculation);
    b.beingSpentCommitted = round2(b.beingSpentCommitted + ad.totalBudget);
    b.beingSpentConsumed = round2(b.beingSpentConsumed + ad.consumedSpend);
    b.spentSoFar = round2(b.spentSoFar + ad.consumedSpend);
    b.totalViews += ad.totalViews;
    b.totalCtaClicks += ad.totalCtaClicks;
    if (ad.costPerImpression > 0) {
      b.cpiSum += ad.costPerImpression;
      b.cpiCount += 1;
    }
  }

  for (const ad of concludedAds) {
    if (ad.isAdminPost) continue;
    const b = ensureBucket(ad.adType, getAdCategoryLabel(ad.adType), false);
    b.concludedAdsCount += 1;
    b.spentSoFar = round2(b.spentSoFar + ad.totalBudget);
    b.totalViews += ad.totalViews;
    b.totalCtaClicks += ad.totalCtaClicks;
    if (ad.costPerImpression > 0) {
      b.cpiSum += ad.costPerImpression;
      b.cpiCount += 1;
    }
  }

  for (const p of pendingAds) {
    if (p?.is_admin_post) continue;
    const cat = String(p?.ad_type || "business").trim().toLowerCase() || "business";
    const b = ensureBucket(cat, getAdCategoryLabel(cat), false);
    b.pendingAdsCount += 1;
  }

  // Separate row for Business Highlights so total platform revenue reconciles
  const hlBucket = ensureBucket("highlights", "Business Highlights", true);
  for (const hl of activeHighlights) {
    const fin = computeHighlightFinancials(hl);
    if (fin.isAdminPost) continue;
    hlBucket.activeAdsCount += 1;
    hlBucket.beingSpentCommitted = round2(hlBucket.beingSpentCommitted + fin.spend);
    hlBucket.beingSpentConsumed = round2(hlBucket.beingSpentConsumed + fin.spend);
    hlBucket.spentSoFar = round2(hlBucket.spentSoFar + fin.spend);
    hlBucket.totalViews += fin.views;
    hlBucket.totalCtaClicks += fin.clicks;
  }

  const totalCirculation = Array.from(buckets.values()).reduce(
    (sum, b) => sum + b.inCirculation,
    0
  );

  const orderedKeys = [
    ...AD_FLOOR_CATEGORIES,
    ...Array.from(buckets.keys()).filter(
      (k) => !AD_FLOOR_CATEGORIES.includes(k) && k !== "highlights"
    ),
    "highlights",
  ];

  return orderedKeys.map((key) => {
    const b = buckets.get(key)!;
    const shareOfCirculationPct =
      totalCirculation > 0 ? round2((b.inCirculation / totalCirculation) * 100) : 0;
    const ctr = b.totalViews > 0 ? round2((b.totalCtaClicks / b.totalViews) * 100) : 0;
    const avgCpi = b.cpiCount > 0 ? round2(b.cpiSum / b.cpiCount) : 0;
    const worthOfAttention = round2(b.spentSoFar + b.inCirculation);
    const worthPerView =
      b.totalViews > 0 ? round2(b.spentSoFar / b.totalViews) : avgCpi;
    return {
      category: key,
      label: b.label,
      isHighlightRow: b.isHighlightRow,
      activeAdsCount: b.activeAdsCount,
      concludedAdsCount: b.concludedAdsCount,
      pendingAdsCount: b.pendingAdsCount,
      inCirculation: b.inCirculation,
      beingSpentCommitted: b.beingSpentCommitted,
      beingSpentConsumed: b.beingSpentConsumed,
      spentSoFar: b.spentSoFar,
      shareOfCirculationPct,
      totalViews: b.totalViews,
      totalCtaClicks: b.totalCtaClicks,
      ctr,
      avgCpi,
      worthOfAttention,
      worthPerView,
      totalFocusSeconds: b.totalViews * 16,
    };
  });
}

export function aggregateAdvertiserLeaderboard(
  activeAds: AdFinancialSummary[],
  concludedAds: AdFinancialSummary[],
  profilesMap: Record<string, Partial<AdvertiserProfileLite>> = {}
): AdvertiserLeaderboardEntry[] {
  const byEmail = new Map<
    string,
    {
      activeSpendCommitted: number;
      activeSpendConsumed: number;
      activeRemainingCirculation: number;
      concludedSpend: number;
      activeAdsCount: number;
      concludedAdsCount: number;
      totalViews: number;
      totalCtaClicks: number;
      categories: Set<string>;
      ads: AdFinancialSummary[];
    }
  >();

  const ensureEntry = (email: string) => {
    let entry = byEmail.get(email);
    if (!entry) {
      entry = {
        activeSpendCommitted: 0,
        activeSpendConsumed: 0,
        activeRemainingCirculation: 0,
        concludedSpend: 0,
        activeAdsCount: 0,
        concludedAdsCount: 0,
        totalViews: 0,
        totalCtaClicks: 0,
        categories: new Set<string>(),
        ads: [],
      };
      byEmail.set(email, entry);
    }
    return entry;
  };

  for (const ad of activeAds) {
    if (ad.isAdminPost || !ad.userEmail) continue;
    const e = ensureEntry(ad.userEmail);
    e.activeAdsCount += 1;
    e.activeSpendCommitted = round2(e.activeSpendCommitted + ad.totalBudget);
    e.activeSpendConsumed = round2(e.activeSpendConsumed + ad.consumedSpend);
    e.activeRemainingCirculation = round2(e.activeRemainingCirculation + ad.remainingCirculation);
    e.totalViews += ad.totalViews;
    e.totalCtaClicks += ad.totalCtaClicks;
    e.categories.add(ad.adType);
    e.ads.push(ad);
  }

  for (const ad of concludedAds) {
    if (ad.isAdminPost || !ad.userEmail) continue;
    const e = ensureEntry(ad.userEmail);
    e.concludedAdsCount += 1;
    e.concludedSpend = round2(e.concludedSpend + ad.totalBudget);
    e.totalViews += ad.totalViews;
    e.totalCtaClicks += ad.totalCtaClicks;
    e.categories.add(ad.adType);
    e.ads.push(ad);
  }

  const list: AdvertiserLeaderboardEntry[] = [];
  for (const [email, data] of byEmail.entries()) {
    const profile = profilesMap[email] || null;
    const { displayName, username } = resolveDisplayName(email, profile);
    const totalSpend = round2(data.activeSpendCommitted + data.concludedSpend);
    const ctr = data.totalViews > 0 ? round2((data.totalCtaClicks / data.totalViews) * 100) : 0;
    const sortedAds = [...data.ads].sort((a, b) => b.totalBudget - a.totalBudget);

    list.push({
      userEmail: email,
      displayName,
      username,
      country: profile?.country ? String(profile.country) : null,
      isMonetized: isMonetizedFlag(profile?.monetized),
      totalSpend,
      activeSpendCommitted: data.activeSpendCommitted,
      activeSpendConsumed: data.activeSpendConsumed,
      activeRemainingCirculation: data.activeRemainingCirculation,
      concludedSpend: data.concludedSpend,
      activeAdsCount: data.activeAdsCount,
      concludedAdsCount: data.concludedAdsCount,
      totalAdsCount: data.activeAdsCount + data.concludedAdsCount,
      isCurrentlyRunning: data.activeAdsCount > 0,
      totalViews: data.totalViews,
      totalCtaClicks: data.totalCtaClicks,
      ctr,
      categories: Array.from(data.categories),
      ads: sortedAds,
    });
  }

  return list.sort((a, b) => b.totalSpend - a.totalSpend || b.totalViews - a.totalViews);
}

export function computePlatformFinancialSummary(input: {
  activeAds: AdFinancialSummary[];
  concludedAds: AdFinancialSummary[];
  pendingAds: Array<Record<string, any>>;
  activeHighlights: Array<Record<string, any>>;
  pendingHighlights?: Array<Record<string, any>>;
  advertisers: AdvertiserLeaderboardEntry[];
  totalEarningsCredited: number;
  earningsCreditedToday: number;
  earningsCredited7d: number;
  earningsCredited30d: number;
  totalPaidOutWithdrawals: number;
  yetToBePaidOutPendingWithdrawals: number;
  yetToBePaidOutWalletBalances: number;
  highlightsPaymentRevenue?: number;
  affiliatePoolEarned?: number;
  agentFollowerPoolEarned?: number;
  unmonetizedPlatformEarned?: number;
  unmonetizedViewsCount?: number;
  totalAttentionSeconds?: number;
  forfeitedAbsorbed?: number;
  treasuryBalance?: number;
}): PlatformFinancialSummary {
  let inCirculationTotal = 0;
  let beingSpentCommitted = 0;
  let beingSpentConsumed = 0;
  let adsBoostedSpend = 0;
  let adsBiddedSpend = 0;
  let biddedAdsCount = 0;
  let activeBiddedAdsRem = 0;
  let activeAdsViews = 0;

  for (const ad of input.activeAds) {
    if (ad.isAdminPost) continue;
    inCirculationTotal = round2(inCirculationTotal + ad.remainingCirculation);
    beingSpentCommitted = round2(beingSpentCommitted + ad.totalBudget);
    beingSpentConsumed = round2(beingSpentConsumed + ad.consumedSpend);
    adsBoostedSpend = round2(adsBoostedSpend + toPosNum(ad.raw?.boosted_amount));
    if (ad.isBidded) {
      adsBiddedSpend = round2(adsBiddedSpend + ad.baseBudget);
      biddedAdsCount += 1;
      activeBiddedAdsRem = round2(
        activeBiddedAdsRem + Math.min(ad.baseBudget, ad.remainingCirculation)
      );
    }
    activeAdsViews += ad.totalViews;
  }

  let concludedAdsSpend = 0;
  let concludedAdsViews = 0;
  for (const ad of input.concludedAds) {
    if (ad.isAdminPost) continue;
    concludedAdsSpend = round2(concludedAdsSpend + ad.totalBudget);
    adsBoostedSpend = round2(adsBoostedSpend + toPosNum(ad.raw?.boosted_amount));
    if (ad.isBidded) {
      adsBiddedSpend = round2(adsBiddedSpend + ad.baseBudget);
      biddedAdsCount += 1;
    }
    concludedAdsViews += ad.totalViews;
  }

  let pendingApprovalBudget = 0;
  for (const p of input.pendingAds || []) {
    if (p?.is_admin_post) continue;
    const fin = computeAdFinancials(p, "adds");
    pendingApprovalBudget = round2(pendingApprovalBudget + fin.totalBudget);
  }

  let activeHighlightsSpend = 0;
  let highlightsBoostedSpend = 0;
  let highlightsBiddedSpend = 0;
  let biddedHighlightsCount = 0;
  let activeHighlightsViews = 0;
  for (const hl of input.activeHighlights || []) {
    const fin = computeHighlightFinancials(hl);
    if (!fin.isAdminPost) {
      activeHighlightsSpend = round2(activeHighlightsSpend + fin.spend);
      highlightsBoostedSpend = round2(highlightsBoostedSpend + fin.boostedSpend);
      if (fin.isBidded) {
        highlightsBiddedSpend = round2(highlightsBiddedSpend + fin.baseSpend);
        biddedHighlightsCount += 1;
      }
      activeHighlightsViews += fin.views;
    }
  }

  let pendingHighlightsBudget = 0;
  let pendingHighlightsCount = 0;
  for (const phl of input.pendingHighlights || []) {
    if (phl?.is_admin_post) continue;
    const fin = computeHighlightFinancials(phl);
    pendingHighlightsBudget = round2(pendingHighlightsBudget + fin.spend);
    highlightsBoostedSpend = round2(highlightsBoostedSpend + fin.boostedSpend);
    pendingHighlightsCount += 1;
  }

  const highlightsSpend = round2(
    Math.max(activeHighlightsSpend, toPosNum(input.highlightsPaymentRevenue))
  );
  const concludedHighlightsSpend = round2(Math.max(0, highlightsSpend - activeHighlightsSpend));
  const totalHighlightsVolume = round2(highlightsSpend + pendingHighlightsBudget);

  const spentSoFarDelivered = round2(concludedAdsSpend + beingSpentConsumed);
  const totalAdsVolume = round2(concludedAdsSpend + beingSpentCommitted + pendingApprovalBudget);
  const grossBookedVolume = round2(concludedAdsSpend + beingSpentCommitted + highlightsSpend);
  const platformGdpTotal = round2(totalAdsVolume + totalHighlightsVolume);

  const totalEarningsCredited = round2(toPosNum(input.totalEarningsCredited));
  const platformFee15Benchmark = round2(spentSoFarDelivered * 0.15);
  const netCompanyAdFee13_5Pct = round2(spentSoFarDelivered * 0.135);
  const affiliatePool1_5Pct = round2(
    toPosNum(input.affiliatePoolEarned) > 0
      ? toPosNum(input.affiliatePoolEarned)
      : spentSoFarDelivered * 0.015
  );
  const agentFollowerPoolEarned = round2(toPosNum(input.agentFollowerPoolEarned));
  const unmonetizedPlatformEarned = round2(toPosNum(input.unmonetizedPlatformEarned));
  const unmonetizedViewsCount = toPosInt(input.unmonetizedViewsCount);

  const platformEarnedRealized = round2(Math.max(0, spentSoFarDelivered - totalEarningsCredited));
  const forfeitedAbsorbed = round2(toPosNum(input.forfeitedAbsorbed));
  const treasuryBalance = round2(toPosNum(input.treasuryBalance));
  const platformTotalEarnedIncludingHighlights = round2(
    platformEarnedRealized + highlightsSpend + forfeitedAbsorbed
  );

  // Accruing platform fee in active circulation (min 15% fee on remaining ad circulation)
  const platformEarningAccruingMinFee = round2(inCirculationTotal * 0.15);
  // Realized platform margin run-rate (using ratio of 15/85 = 17.647% of earner payouts credited in window)
  const marginRatio = 0.15 / 0.85;
  const platformEarningToday = round2(toPosNum(input.earningsCreditedToday) * marginRatio);
  const platformEarning7d = round2(toPosNum(input.earningsCredited7d) * marginRatio);
  const platformEarning30d = round2(toPosNum(input.earningsCredited30d) * marginRatio);

  const totalPaidViews = activeAdsViews + concludedAdsViews + activeHighlightsViews;
  const totalAttentionSeconds = Math.max(
    toPosInt(input.totalAttentionSeconds),
    totalPaidViews * 16
  );
  const totalWorthOfAttention = round2(spentSoFarDelivered + inCirculationTotal + highlightsSpend);
  const avgWorthPerView =
    totalPaidViews > 0 ? round2((spentSoFarDelivered + highlightsSpend) / totalPaidViews) : 0;
  const avgWorthPerAttentionMinute =
    totalAttentionSeconds > 0
      ? round2((spentSoFarDelivered + highlightsSpend) / (totalAttentionSeconds / 60))
      : 0;
  const worthPerSecond =
    totalAttentionSeconds > 0
      ? Number(((spentSoFarDelivered + highlightsSpend) / totalAttentionSeconds).toFixed(6))
      : 0;
  const worthOfOneAttention = avgWorthPerView;
  const worthOf16Seconds = round2(worthPerSecond * 16);
  const worthOf60Seconds = round2(worthPerSecond * 60);
  const worthOf1Hour = round2(worthPerSecond * 3600);
  const worthOf1Day = round2(worthPerSecond * 86400);
  const worthOf1Week = round2(worthPerSecond * 604800);
  const worthOf1Month = round2(worthPerSecond * 2592000);

  const activeBiddingPoolWorth = round2(activeBiddedAdsRem + highlightsBiddedSpend);
  const totalBiddingPoolWorth = round2(adsBiddedSpend + highlightsBiddedSpend);
  const totalBoostedPoolWorth = round2(adsBoostedSpend + highlightsBoostedSpend);
  const totalBidAndBoostPoolWorth = round2(totalBiddingPoolWorth + totalBoostedPoolWorth);

  const totalPaidOutWithdrawals = round2(toPosNum(input.totalPaidOutWithdrawals));
  const yetToBePaidOutWalletBalances = round2(toPosNum(input.yetToBePaidOutWalletBalances));
  const yetToBePaidOutPendingWithdrawals = round2(
    toPosNum(input.yetToBePaidOutPendingWithdrawals)
  );
  const yetToBePaidOutActiveEarnerPool = round2(inCirculationTotal * 0.85);
  const totalUnpaidLiability = round2(
    yetToBePaidOutWalletBalances + yetToBePaidOutPendingWithdrawals
  );

  return {
    inCirculationTotal,
    beingSpentCommitted,
    beingSpentConsumed,
    pendingApprovalBudget,
    spentSoFarDelivered,
    concludedAdsSpend,
    grossBookedVolume,
    highlightsSpend,
    platformGdpTotal,
    totalAdsVolume,
    adsBoostedSpend,
    activeHighlightsSpend,
    pendingHighlightsBudget,
    pendingHighlightsCount,
    concludedHighlightsSpend,
    highlightsBoostedSpend,
    totalHighlightsVolume,
    adsBiddedSpend,
    biddedAdsCount,
    highlightsBiddedSpend,
    biddedHighlightsCount,
    activeBiddingPoolWorth,
    totalBiddingPoolWorth,
    totalBoostedPoolWorth,
    totalBidAndBoostPoolWorth,
    platformEarnedRealized,
    platformTotalEarnedIncludingHighlights,
    platformFee15Benchmark,
    netCompanyAdFee13_5Pct,
    affiliatePool1_5Pct,
    agentFollowerPoolEarned,
    unmonetizedPlatformEarned,
    unmonetizedViewsCount,
    platformEarningAccruingMinFee,
    platformEarningToday,
    platformEarning7d,
    platformEarning30d,
    totalWorthOfAttention,
    totalPaidViews,
    totalAttentionSeconds,
    avgWorthPerView,
    avgWorthPerAttentionMinute,
    worthPerSecond,
    worthOfOneAttention,
    worthOf16Seconds,
    worthOf60Seconds,
    worthOf1Hour,
    worthOf1Day,
    worthOf1Week,
    worthOf1Month,
    totalPaidOutWithdrawals,
    totalEarningsCredited,
    yetToBePaidOutWalletBalances,
    yetToBePaidOutPendingWithdrawals,
    yetToBePaidOutActiveEarnerPool,
    totalUnpaidLiability,
    forfeitedAbsorbed,
    treasuryBalance,
    activeAdsCount: input.activeAds.length,
    concludedAdsCount: input.concludedAds.length,
    pendingAdsCount: (input.pendingAds || []).filter((p) => !p?.is_admin_post).length,
    activeHighlightsCount: (input.activeHighlights || []).filter((h) => !h?.is_admin_post).length,
    totalAdvertisersCount: input.advertisers.length,
    activeAdvertisersCount: input.advertisers.filter((a) => a.isCurrentlyRunning).length,
  };
}

export function estimateFocusSecondsFromEarning(
  amount: number,
  rawCpi: number,
  explicitFocusSeconds?: unknown
): { seconds: number; estimated: boolean } {
  const explicit = Number(explicitFocusSeconds);
  if (Number.isFinite(explicit) && explicit > 0) {
    return { seconds: Math.round(explicit), estimated: false };
  }
  const safeAmt = toPosNum(amount);
  const safeCpi = toPosNum(rawCpi);
  if (safeAmt > 0 && safeCpi > 0) {
    const share = Math.min(0.85, Math.max(0.51, safeAmt / safeCpi));
    const bonus = ((share - 0.51) / 0.34) * 16;
    return { seconds: Math.round(16 + bonus), estimated: true };
  }
  return { seconds: 16, estimated: true };
}

export function mergeAdAudienceEntries(input: {
  impressions: Array<Record<string, any>>;
  ctaClicks: Array<Record<string, any>>;
  pollVotes: Array<Record<string, any>>;
  earnPayments: Array<Record<string, any>>;
  profilesMap: Record<string, Partial<AdvertiserProfileLite>>;
  fallbackCpi?: number;
  ctaPerUserTrackingActive?: boolean;
}): AdAudienceIntelligence {
  const byEmail = new Map<
    string,
    {
      views: number;
      clickChannels: Map<string, number>;
      totalClicks: number;
      votedPoll: boolean;
      pollOptionIndex: number | null;
      explicitFocusSeconds: number;
      derivedFocusSeconds: number;
      totalEarned: number;
      lastActiveMs: number;
      lastActiveAt: string | null;
    }
  >();

  const touch = (emailRaw: unknown, timestamp?: unknown) => {
    const email = String(emailRaw || "").trim().toLowerCase();
    if (!email) return null;
    let rec = byEmail.get(email);
    if (!rec) {
      rec = {
        views: 0,
        clickChannels: new Map(),
        totalClicks: 0,
        votedPoll: false,
        pollOptionIndex: null,
        explicitFocusSeconds: 0,
        derivedFocusSeconds: 0,
        totalEarned: 0,
        lastActiveMs: 0,
        lastActiveAt: null,
      };
      byEmail.set(email, rec);
    }
    if (timestamp) {
      const ms = Date.parse(String(timestamp));
      if (Number.isFinite(ms) && ms > rec.lastActiveMs) {
        rec.lastActiveMs = ms;
        rec.lastActiveAt = new Date(ms).toISOString();
      }
    }
    return rec;
  };

  for (const imp of input.impressions || []) {
    const rec = touch(imp?.user_email, imp?.last_viewed_at || imp?.created_at);
    if (!rec) continue;
    const vc = Math.max(1, toPosInt(imp?.view_count) || 1);
    rec.views = Math.max(rec.views, vc);
    const explicitSecs = toPosInt(imp?.total_focus_seconds);
    if (explicitSecs > 0) {
      rec.explicitFocusSeconds = Math.max(rec.explicitFocusSeconds, explicitSecs);
    }
    const impEarned = toPosNum(imp?.total_earned);
    if (impEarned > 0) {
      rec.totalEarned = Math.max(rec.totalEarned, round2(impEarned));
    }
  }

  for (const clk of input.ctaClicks || []) {
    const rec = touch(clk?.user_email, clk?.last_clicked_at || clk?.first_clicked_at);
    if (!rec) continue;
    const ch = String(clk?.click_type || "product_cta").trim().toLowerCase();
    const cnt = Math.max(1, toPosInt(clk?.click_count) || 1);
    rec.clickChannels.set(ch, (rec.clickChannels.get(ch) || 0) + cnt);
    rec.totalClicks += cnt;
  }

  for (const pv of input.pollVotes || []) {
    const rec = touch(pv?.user_email, pv?.created_at);
    if (!rec) continue;
    rec.votedPoll = true;
    const opt = Number(pv?.option_index);
    if (Number.isInteger(opt) && opt >= 0) {
      rec.pollOptionIndex = opt;
    }
    if (!rec.clickChannels.has("poll")) {
      rec.clickChannels.set("poll", 1);
      rec.totalClicks += 1;
    }
    if (rec.views === 0) rec.views = 1;
  }

  const earnCountsByEmail = new Map<string, { sum: number; focusSum: number; anyExact: boolean }>();
  for (const pay of input.earnPayments || []) {
    const email = String(pay?.user_email || "").trim().toLowerCase();
    const rec = touch(email, pay?.created_at);
    if (!rec) continue;
    if (rec.views === 0) rec.views = 1;
    const amt = toPosNum(pay?.amount);
    const meta = (pay?.metadata && typeof pay.metadata === "object" ? pay.metadata : {}) as Record<
      string,
      any
    >;
    const rawCpi = toPosNum(meta.raw_cpi) || toPosNum(input.fallbackCpi);
    const focusInfo = estimateFocusSecondsFromEarning(
      amt,
      rawCpi,
      meta.focus_duration_seconds
    );
    const cur = earnCountsByEmail.get(email) || { sum: 0, focusSum: 0, anyExact: false };
    cur.sum = round2(cur.sum + amt);
    cur.focusSum += focusInfo.seconds;
    if (!focusInfo.estimated) cur.anyExact = true;
    earnCountsByEmail.set(email, cur);
  }

  for (const [email, eData] of earnCountsByEmail.entries()) {
    const rec = byEmail.get(email);
    if (!rec) continue;
    rec.totalEarned = Math.max(rec.totalEarned, eData.sum);
    rec.derivedFocusSeconds = eData.focusSum;
    if (eData.anyExact && rec.explicitFocusSeconds === 0) {
      rec.explicitFocusSeconds = eData.focusSum;
    }
  }

  const entries: AdAudienceUserEntry[] = [];
  let totalViews = 0;
  let totalCtaClicksLogged = 0;
  let totalFocusSeconds = 0;
  let totalPaidToEarners = 0;

  for (const [email, rec] of byEmail.entries()) {
    const profile = input.profilesMap[email] || null;
    const { displayName, username } = resolveDisplayName(email, profile);
    const focusIsEstimated = rec.explicitFocusSeconds <= 0;
    const focusSeconds =
      rec.explicitFocusSeconds > 0
        ? rec.explicitFocusSeconds
        : rec.derivedFocusSeconds > 0
        ? Math.max(rec.derivedFocusSeconds, rec.views * 16)
        : rec.views * 16;

    const clickChannels = Array.from(rec.clickChannels.entries()).map(([clickType, count]) => ({
      clickType,
      count,
    }));

    totalViews += rec.views;
    totalCtaClicksLogged += rec.totalClicks;
    totalFocusSeconds += focusSeconds;
    totalPaidToEarners = round2(totalPaidToEarners + rec.totalEarned);

    entries.push({
      userEmail: email,
      displayName,
      username,
      country: profile?.country ? String(profile.country) : null,
      atwTier: profile?.atw_tier ? String(profile.atw_tier) : null,
      isMonetized: isMonetizedFlag(profile?.monetized),
      views: rec.views,
      clicked: rec.totalClicks > 0,
      clickChannels,
      totalClicks: rec.totalClicks,
      votedPoll: rec.votedPoll,
      pollOptionIndex: rec.pollOptionIndex,
      focusSeconds,
      focusIsEstimated,
      totalEarned: round2(rec.totalEarned),
      lastActiveAt: rec.lastActiveAt,
    });
  }

  const viewers = [...entries].sort(
    (a, b) =>
      b.views - a.views ||
      b.focusSeconds - a.focusSeconds ||
      (b.lastActiveAt || "").localeCompare(a.lastActiveAt || "")
  );
  const clickers = entries
    .filter((e) => e.totalClicks > 0)
    .sort((a, b) => b.totalClicks - a.totalClicks || b.views - a.views);
  const topTimeSpent = [...entries].sort(
    (a, b) => b.focusSeconds - a.focusSeconds || b.totalEarned - a.totalEarned
  );
  const topEarners = entries
    .filter((e) => e.totalEarned > 0)
    .sort((a, b) => b.totalEarned - a.totalEarned || b.focusSeconds - a.focusSeconds);

  return {
    summary: {
      uniqueViewers: viewers.length,
      uniqueClickers: clickers.length,
      uniqueEarners: topEarners.length,
      totalViews,
      totalCtaClicksLogged,
      totalFocusSeconds,
      avgFocusSecondsPerViewer:
        viewers.length > 0 ? Math.round(totalFocusSeconds / viewers.length) : 0,
      totalPaidToEarners,
      ctaPerUserTrackingActive: Boolean(input.ctaPerUserTrackingActive),
    },
    viewers,
    clickers,
    topTimeSpent,
    topEarners,
  };
}

export function aggregateTopListeners(input: {
  impressions: Array<Record<string, any>>;
  ctaClicks: Array<Record<string, any>>;
  earnPayments: Array<Record<string, any>>;
  profilesMap: Record<string, Partial<AdvertiserProfileLite>>;
  adCpiById?: Record<string, number>;
}): TopListenerEntry[] {
  const byEmail = new Map<
    string,
    {
      totalEarned: number;
      explicitRetainedRevenue: number;
      derivedRetainedRevenue: number;
      explicitFocusSeconds: number;
      derivedFocusSeconds: number;
      totalViews: number;
      totalClicks: number;
      buyClicks: number;
      lastActiveMs: number;
      lastActiveAt: string | null;
    }
  >();

  const touch = (emailRaw: unknown, timestamp?: unknown) => {
    const email = String(emailRaw || "").trim().toLowerCase();
    if (!email) return null;
    let rec = byEmail.get(email);
    if (!rec) {
      rec = {
        totalEarned: 0,
        explicitRetainedRevenue: 0,
        derivedRetainedRevenue: 0,
        explicitFocusSeconds: 0,
        derivedFocusSeconds: 0,
        totalViews: 0,
        totalClicks: 0,
        buyClicks: 0,
        lastActiveMs: 0,
        lastActiveAt: null,
      };
      byEmail.set(email, rec);
    }
    if (timestamp) {
      const ms = Date.parse(String(timestamp));
      if (Number.isFinite(ms) && ms > rec.lastActiveMs) {
        rec.lastActiveMs = ms;
        rec.lastActiveAt = new Date(ms).toISOString();
      }
    }
    return rec;
  };

  for (const imp of input.impressions || []) {
    const rec = touch(imp?.user_email, imp?.last_viewed_at || imp?.created_at);
    if (!rec) continue;
    const views = Math.max(1, toPosInt(imp?.view_count) || 1);
    rec.totalViews += views;
    rec.explicitFocusSeconds += toPosInt(imp?.total_focus_seconds);

    const explicitRetained = toPosNum(imp?.platform_retained_revenue);
    if (explicitRetained > 0) {
      rec.explicitRetainedRevenue = round2(rec.explicitRetainedRevenue + explicitRetained);
    } else if (toPosNum(imp?.total_earned) === 0 && input.adCpiById) {
      const adCpi = toPosNum(input.adCpiById[String(imp?.ad_id || "")]);
      if (adCpi > 0) {
        rec.derivedRetainedRevenue = round2(rec.derivedRetainedRevenue + views * adCpi);
      }
    }
  }

  for (const clk of input.ctaClicks || []) {
    const rec = touch(clk?.user_email, clk?.last_clicked_at);
    if (!rec) continue;
    const cnt = Math.max(1, toPosInt(clk?.click_count) || 1);
    rec.totalClicks += cnt;
    const clickType = String(clk?.click_type || "").trim().toLowerCase();
    if (BUY_CLICK_TYPES.has(clickType)) {
      rec.buyClicks += cnt;
    }
  }

  const earnSums = new Map<string, { sum: number; focusSum: number; anyExact: boolean }>();
  for (const pay of input.earnPayments || []) {
    const email = String(pay?.user_email || "").trim().toLowerCase();
    const rec = touch(email, pay?.created_at);
    if (!rec) continue;
    const amt = toPosNum(pay?.amount);
    const meta = (pay?.metadata && typeof pay.metadata === "object" ? pay.metadata : {}) as Record<
      string,
      any
    >;
    const focusInfo = estimateFocusSecondsFromEarning(
      amt,
      toPosNum(meta.raw_cpi),
      meta.focus_duration_seconds
    );
    const cur = earnSums.get(email) || { sum: 0, focusSum: 0, anyExact: false };
    cur.sum = round2(cur.sum + amt);
    cur.focusSum += focusInfo.seconds;
    if (!focusInfo.estimated) cur.anyExact = true;
    earnSums.set(email, cur);
  }

  for (const [email, eData] of earnSums.entries()) {
    const rec = byEmail.get(email);
    if (!rec) continue;
    rec.totalEarned = round2(Math.max(rec.totalEarned, eData.sum));
    rec.derivedFocusSeconds = eData.focusSum;
    if (eData.anyExact && rec.explicitFocusSeconds === 0) {
      rec.explicitFocusSeconds = eData.focusSum;
    }
    if (rec.totalViews === 0) rec.totalViews = 1;
  }

  const list: TopListenerEntry[] = [];
  for (const [email, rec] of byEmail.entries()) {
    const profile = input.profilesMap[email] || null;
    const { displayName, username } = resolveDisplayName(email, profile);
    const isMonetized = isMonetizedFlag(profile?.monetized);
    const focusIsEstimated = rec.explicitFocusSeconds <= 0;
    const totalFocusSeconds =
      rec.explicitFocusSeconds > 0
        ? rec.explicitFocusSeconds
        : rec.derivedFocusSeconds > 0
        ? Math.max(rec.derivedFocusSeconds, rec.totalViews * 16)
        : rec.totalViews * 16;

    const platformRetainedRevenue =
      rec.explicitRetainedRevenue > 0
        ? rec.explicitRetainedRevenue
        : !isMonetized && rec.totalEarned === 0
        ? rec.derivedRetainedRevenue
        : 0;

    list.push({
      userEmail: email,
      displayName,
      username,
      country: profile?.country ? String(profile.country) : null,
      atwTier: profile?.atw_tier ? String(profile.atw_tier) : null,
      isMonetized,
      totalEarned: rec.totalEarned,
      platformRetainedRevenue,
      totalFocusSeconds,
      focusIsEstimated,
      totalViews: rec.totalViews,
      totalClicks: rec.totalClicks,
      buyClicks: rec.buyClicks,
      walletBalance: round2(toPosNum(profile?.balance)),
      totalWithdrawn: round2(toPosNum(profile?.withdrawal)),
      lastActiveAt: rec.lastActiveAt,
    });
  }

  return list.sort(
    (a, b) =>
      b.totalEarned - a.totalEarned ||
      b.totalFocusSeconds - a.totalFocusSeconds ||
      b.totalViews - a.totalViews
  );
}
