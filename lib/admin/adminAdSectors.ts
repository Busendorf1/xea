import {
  computeAdFinancials,
  computeHighlightFinancials,
  resolveDisplayName,
  round2,
} from "./adminMarketPrimitives";
import type { AdvertiserProfileLite } from "./adminMarketTypes";

export type AdSectorFilter = "all" | "bidded" | "boosted" | "both";

export interface AdSectorMetric {
  activeCount: number;
  activeAmount: number;
  consumedAmount: number;
  remainingAmount: number;
  uniqueAccountsCount: number;
  committedFeesGross18: number;
  committedFeesNet16_2: number;
  committedFeesAffiliate1_8: number;
  consumedFeesGross18: number;
  consumedFeesNet16_2: number;
  consumedFeesAffiliate1_8: number;
}

export interface HighlightSectorMetric {
  biddedCount: number;
  biddedAmount: number;
  biddedAccountsCount: number;
  boostedCount: number;
  boostedAmount: number;
  boostedAccountsCount: number;
  overlapCount: number;
  uniqueAccountsCount: number;
  platformRevenue100: number;
}

export interface AdSectorCombinedMetric {
  overlapAdsCount: number;
  uniqueAdAccountsCount: number;
  uniqueAccountsCombined: number;
  combinedAdAmount: number;
  combinedAdConsumedAmount: number;
  combinedAdFeesGross18: number;
  combinedAdFeesNet16_2: number;
  combinedAdFeesAffiliate1_8: number;
  totalPlatformRevenueIncludingHighlights: number;
}

export interface AdSectorAccountRow {
  userEmail: string;
  displayName?: string;
  username?: string | null;
  country?: string | null;
  activeBiddedAdsCount: number;
  activeBoostedAdsCount: number;
  activeBiddedHighlightsCount: number;
  activeBoostedHighlightsCount: number;
  biddedAdAmount: number;
  boostedAdAmount: number;
  highlightAmount: number;
  totalSectorAmount: number;
  grossFeesNgn: number;
  netCompanyFeesNgn: number;
  affiliateFeesNgn: number;
  sectorTag: "bidded" | "boosted" | "both";
}

export interface AdSectorsResponse {
  success: boolean;
  mode: "rpc" | "fallback";
  cached?: boolean;
  migrationPending?: boolean;
  generatedAt: string;
  sector: AdSectorFilter;
  page: number;
  limit: number;
  hasMore: boolean;
  biddedAds: AdSectorMetric;
  boostedAds: AdSectorMetric;
  highlights: HighlightSectorMetric;
  combined: AdSectorCombinedMetric;
  accountsTotal: number;
  accounts: AdSectorAccountRow[];
}

export function normalizeAdSectorFilter(raw?: string | null): AdSectorFilter {
  const s = String(raw || "all").trim().toLowerCase();
  if (s === "bidded" || s === "boosted" || s === "both") return s;
  return "all";
}

export function computeActiveAdSectorFallback(
  activeAdRows: Array<Record<string, any>>,
  activeHighlightRows: Array<Record<string, any>>,
  sector: AdSectorFilter,
  page: number,
  limit: number
): Omit<AdSectorsResponse, "success" | "mode" | "cached" | "migrationPending" | "generatedAt" | "sector" | "page" | "limit" | "hasMore"> {
  let biddedCount = 0;
  let biddedAmount = 0;
  let biddedConsumed = 0;
  const biddedUsers = new Set<string>();

  let boostedCount = 0;
  let boostedAmount = 0;
  let boostedConsumed = 0;
  const boostedUsers = new Set<string>();

  let overlapAdsCount = 0;
  const allAdUsers = new Set<string>();

  const acctMap = new Map<
    string,
    {
      activeBiddedAdsCount: number;
      activeBoostedAdsCount: number;
      activeBiddedHighlightsCount: number;
      activeBoostedHighlightsCount: number;
      biddedAdAmount: number;
      boostedAdAmount: number;
      highlightAmount: number;
    }
  >();

  const ensureAcct = (email: string) => {
    let e = acctMap.get(email);
    if (!e) {
      e = {
        activeBiddedAdsCount: 0,
        activeBoostedAdsCount: 0,
        activeBiddedHighlightsCount: 0,
        activeBoostedHighlightsCount: 0,
        biddedAdAmount: 0,
        boostedAdAmount: 0,
        highlightAmount: 0,
      };
      acctMap.set(email, e);
    }
    return e;
  };

  for (const row of activeAdRows) {
    if (row?.is_admin_post || row?.completed_at) continue;
    const fin = computeAdFinancials(row, "addsactive");
    const isBidded = fin.isBidded;
    const isBoosted = fin.boostedAmount > 0;
    if (!isBidded && !isBoosted) continue;

    if (fin.userEmail) allAdUsers.add(fin.userEmail);
    const ratio = fin.totalBudget > 0 ? fin.consumedSpend / fin.totalBudget : 0;

    if (isBidded) {
      biddedCount += 1;
      biddedAmount = round2(biddedAmount + fin.baseBudget);
      const bc = round2(fin.baseBudget * ratio);
      biddedConsumed = round2(biddedConsumed + bc);
      if (fin.userEmail) {
        biddedUsers.add(fin.userEmail);
        const a = ensureAcct(fin.userEmail);
        a.activeBiddedAdsCount += 1;
        a.biddedAdAmount = round2(a.biddedAdAmount + fin.baseBudget);
      }
    }

    if (isBoosted) {
      boostedCount += 1;
      boostedAmount = round2(boostedAmount + fin.boostedAmount);
      const boc = round2(fin.boostedAmount * ratio);
      boostedConsumed = round2(boostedConsumed + boc);
      if (fin.userEmail) {
        boostedUsers.add(fin.userEmail);
        const a = ensureAcct(fin.userEmail);
        a.activeBoostedAdsCount += 1;
        a.boostedAdAmount = round2(a.boostedAdAmount + fin.boostedAmount);
      }
    }

    if (isBidded && isBoosted) {
      overlapAdsCount += 1;
    }
  }

  let hlBiddedCount = 0;
  let hlBiddedAmount = 0;
  const hlBiddedUsers = new Set<string>();
  let hlBoostedCount = 0;
  let hlBoostedAmount = 0;
  const hlBoostedUsers = new Set<string>();
  let hlOverlapCount = 0;
  const hlAllUsers = new Set<string>();

  for (const row of activeHighlightRows) {
    if (row?.is_admin_post) continue;
    const fin = computeHighlightFinancials(row);
    const isBidded = fin.isBidded;
    const isBoosted = fin.boostedSpend > 0;
    if (!isBidded && !isBoosted) continue;

    const email = String(row?.user_email || "").trim().toLowerCase();
    if (email) hlAllUsers.add(email);

    if (isBidded) {
      hlBiddedCount += 1;
      hlBiddedAmount = round2(hlBiddedAmount + fin.baseSpend);
      if (email) {
        hlBiddedUsers.add(email);
        const a = ensureAcct(email);
        a.activeBiddedHighlightsCount += 1;
        a.highlightAmount = round2(a.highlightAmount + fin.baseSpend);
      }
    }
    if (isBoosted) {
      hlBoostedCount += 1;
      hlBoostedAmount = round2(hlBoostedAmount + fin.boostedSpend);
      if (email) {
        hlBoostedUsers.add(email);
        const a = ensureAcct(email);
        a.activeBoostedHighlightsCount += 1;
        a.highlightAmount = round2(a.highlightAmount + fin.boostedSpend);
      }
    }
    if (isBidded && isBoosted) {
      hlOverlapCount += 1;
    }
  }

  const allAccounts: AdSectorAccountRow[] = Array.from(acctMap.entries())
    .map(([userEmail, a]) => {
      const hasBid = a.activeBiddedAdsCount + a.activeBiddedHighlightsCount > 0;
      const hasBoost = a.activeBoostedAdsCount + a.activeBoostedHighlightsCount > 0;
      const sectorTag: "bidded" | "boosted" | "both" =
        hasBid && hasBoost ? "both" : hasBid ? "bidded" : "boosted";
      const adSum = round2(a.biddedAdAmount + a.boostedAdAmount);
      return {
        userEmail,
        activeBiddedAdsCount: a.activeBiddedAdsCount,
        activeBoostedAdsCount: a.activeBoostedAdsCount,
        activeBiddedHighlightsCount: a.activeBiddedHighlightsCount,
        activeBoostedHighlightsCount: a.activeBoostedHighlightsCount,
        biddedAdAmount: a.biddedAdAmount,
        boostedAdAmount: a.boostedAdAmount,
        highlightAmount: a.highlightAmount,
        totalSectorAmount: round2(adSum + a.highlightAmount),
        grossFeesNgn: round2(adSum * 0.18 + a.highlightAmount),
        netCompanyFeesNgn: round2(adSum * 0.162 + a.highlightAmount),
        affiliateFeesNgn: round2(adSum * 0.018),
        sectorTag,
      };
    })
    .filter((row) => {
      if (sector === "bidded") return row.sectorTag === "bidded" || row.sectorTag === "both";
      if (sector === "boosted") return row.sectorTag === "boosted" || row.sectorTag === "both";
      if (sector === "both") return row.sectorTag === "both";
      return true;
    })
    .sort((a, b) => b.totalSectorAmount - a.totalSectorAmount || a.userEmail.localeCompare(b.userEmail));

  const start = (page - 1) * limit;
  const pageAccounts = allAccounts.slice(start, start + limit);
  const combinedAdAmount = round2(biddedAmount + boostedAmount);
  const combinedAdConsumed = round2(biddedConsumed + boostedConsumed);
  const hlTotal = round2(hlBiddedAmount + hlBoostedAmount);

  return {
    biddedAds: {
      activeCount: biddedCount,
      activeAmount: biddedAmount,
      consumedAmount: biddedConsumed,
      remainingAmount: round2(Math.max(0, biddedAmount - biddedConsumed)),
      uniqueAccountsCount: biddedUsers.size,
      committedFeesGross18: round2(biddedAmount * 0.18),
      committedFeesNet16_2: round2(biddedAmount * 0.162),
      committedFeesAffiliate1_8: round2(biddedAmount * 0.018),
      consumedFeesGross18: round2(biddedConsumed * 0.18),
      consumedFeesNet16_2: round2(biddedConsumed * 0.162),
      consumedFeesAffiliate1_8: round2(biddedConsumed * 0.018),
    },
    boostedAds: {
      activeCount: boostedCount,
      activeAmount: boostedAmount,
      consumedAmount: boostedConsumed,
      remainingAmount: round2(Math.max(0, boostedAmount - boostedConsumed)),
      uniqueAccountsCount: boostedUsers.size,
      committedFeesGross18: round2(boostedAmount * 0.18),
      committedFeesNet16_2: round2(boostedAmount * 0.162),
      committedFeesAffiliate1_8: round2(boostedAmount * 0.018),
      consumedFeesGross18: round2(boostedConsumed * 0.18),
      consumedFeesNet16_2: round2(boostedConsumed * 0.162),
      consumedFeesAffiliate1_8: round2(boostedConsumed * 0.018),
    },
    highlights: {
      biddedCount: hlBiddedCount,
      biddedAmount: hlBiddedAmount,
      biddedAccountsCount: hlBiddedUsers.size,
      boostedCount: hlBoostedCount,
      boostedAmount: hlBoostedAmount,
      boostedAccountsCount: hlBoostedUsers.size,
      overlapCount: hlOverlapCount,
      uniqueAccountsCount: hlAllUsers.size,
      platformRevenue100: hlTotal,
    },
    combined: {
      overlapAdsCount,
      uniqueAdAccountsCount: allAdUsers.size,
      uniqueAccountsCombined: acctMap.size,
      combinedAdAmount,
      combinedAdConsumedAmount: combinedAdConsumed,
      combinedAdFeesGross18: round2(combinedAdAmount * 0.18),
      combinedAdFeesNet16_2: round2(combinedAdAmount * 0.162),
      combinedAdFeesAffiliate1_8: round2(combinedAdAmount * 0.018),
      totalPlatformRevenueIncludingHighlights: round2(combinedAdAmount * 0.18 + hlTotal),
    },
    accountsTotal: allAccounts.length,
    accounts: pageAccounts,
  };
}

export function hydrateAdSectorAccountProfiles(
  accounts: AdSectorAccountRow[],
  profilesMap: Record<string, Partial<AdvertiserProfileLite>>
): AdSectorAccountRow[] {
  return accounts.map((row) => {
    const prof = profilesMap[row.userEmail] || null;
    const { displayName, username } = resolveDisplayName(row.userEmail, prof);
    return {
      ...row,
      displayName,
      username,
      country: prof?.country ? String(prof.country) : null,
    };
  });
}
