import { AD_FLOOR_CATEGORIES, getAdCategoryLabel } from "@/lib/utils/currency";
import type {
  AdFinancialSummary,
  AdvertiserLeaderboardEntry,
  AdvertiserProfileLite,
  CategoryCirculationRow,
  PlatformFinancialSummary,
} from "./adminMarketTypes";
import {
  computeAdFinancials,
  computeHighlightFinancials,
  isMonetizedFlag,
  resolveDisplayName,
  round2,
  toPosInt,
  toPosNum,
} from "./adminMarketPrimitives";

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
