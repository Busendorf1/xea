import {
  buildCampaignPerformanceReport,
  hydrateInsightRowWithRawFallback,
} from "./campaignReport";

export interface InsightsGroupRollup {
  key: string;
  label: string;
  campaigns: number;
  attentionsReached: number;
  totalClicks: number;
  avgSuccessPct: number;
  bookmarks: number;
  pins: number;
  pitchRequests: number;
  fraudIntercepted: number;
}

export interface InsightsCtaRollup {
  key: string;
  label: string;
  campaigns: number;
  clicks: number;
}

export interface CampaignInsightsRollup {
  sampleSize: number;
  totals: {
    campaigns: number;
    impressionsGoal: number;
    attentionsReached: number;
    totalClicks: number;
    avgSuccessPct: number;
    avgCtrPct: number;
    totalBookmarks: number;
    totalPins: number;
    totalPitchRequests: number;
    totalFraudIntercepted: number;
    inquiryBought: number;
    inquiryTalking: number;
    inquiryNotYet: number;
  };
  byCategory: InsightsGroupRollup[];
  byCountry: InsightsGroupRollup[];
  byCta: InsightsCtaRollup[];
}

function formatCategoryLabel(raw: string): string {
  const cleaned = raw.replace(/_/g, " ").trim();
  if (!cleaned) return "Standard";
  return cleaned.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function formatCtaChannelLabel(key: string): string {
  const labels: Record<string, string> = {
    product_cta: "Primary CTA",
    website: "Website",
    whatsapp: "WhatsApp",
    phone: "Phone",
    email: "Email",
    ios: "iOS App",
    android: "Android App",
    watch_now: "Watch Now",
    read_more: "Read More",
    poll: "Poll Votes",
  };
  return labels[key] || formatCategoryLabel(key);
}

interface MutableGroupAcc {
  key: string;
  label: string;
  campaigns: number;
  successPctSum: number;
  attentionsReached: number;
  totalClicks: number;
  bookmarks: number;
  pins: number;
  pitchRequests: number;
  fraudIntercepted: number;
}

function finalizeGroups(map: Map<string, MutableGroupAcc>, limit = 6): InsightsGroupRollup[] {
  return Array.from(map.values())
    .map((g) => ({
      key: g.key,
      label: g.label,
      campaigns: g.campaigns,
      attentionsReached: g.attentionsReached,
      totalClicks: g.totalClicks,
      avgSuccessPct: g.campaigns > 0 ? Math.round(g.successPctSum / g.campaigns) : 0,
      bookmarks: g.bookmarks,
      pins: g.pins,
      pitchRequests: g.pitchRequests,
      fraudIntercepted: g.fraudIntercepted,
    }))
    .sort((a, b) => b.campaigns - a.campaigns || b.attentionsReached - a.attentionsReached)
    .slice(0, limit);
}

/**
 * Computes bounded summary rollups (totals, category, country, and CTA channel)
 * for the Admin Campaign Insights dashboard without unbounded scans.
 */
export function buildCampaignInsightsRollup(
  rows: Array<Record<string, any>>
): CampaignInsightsRollup {
  const safeRows = Array.isArray(rows) ? rows : [];
  const categoryMap = new Map<string, MutableGroupAcc>();
  const countryMap = new Map<string, MutableGroupAcc>();
  const ctaMap = new Map<string, InsightsCtaRollup>();

  let impressionsGoal = 0;
  let attentionsReached = 0;
  let totalClicks = 0;
  let successPctSum = 0;
  let totalBookmarks = 0;
  let totalPins = 0;
  let totalPitchRequests = 0;
  let totalFraudIntercepted = 0;
  let inquiryBought = 0;
  let inquiryTalking = 0;
  let inquiryNotYet = 0;

  for (const rawRow of safeRows) {
    if (!rawRow || typeof rawRow !== "object") continue;
    const row = hydrateInsightRowWithRawFallback(rawRow);
    const report = buildCampaignPerformanceReport(row);
    const rowSuccessPct =
      row.success_percentage !== undefined && row.success_percentage !== null
        ? Math.max(0, Math.min(100, Math.round(Number(row.success_percentage) || 0)))
        : report.successPercentage;

    impressionsGoal += report.impressionsGoal;
    attentionsReached += report.attentionsReached;
    totalClicks += report.totalChosenClicks;
    successPctSum += rowSuccessPct;
    totalBookmarks += report.bookmarkCount;
    totalPins += report.pinCount;
    totalPitchRequests += report.pitchRequestCount;
    totalFraudIntercepted += report.fraudInterceptedCount;
    inquiryBought += report.inquiryBoughtCount;
    inquiryTalking += report.inquiryTalkingCount;
    inquiryNotYet += report.inquiryNotYetCount;

    const rawCat = String(row.ad_type || "Standard").trim() || "Standard";
    const catKey = rawCat.toLowerCase();
    const catAcc = categoryMap.get(catKey) || {
      key: catKey,
      label: formatCategoryLabel(rawCat),
      campaigns: 0,
      successPctSum: 0,
      attentionsReached: 0,
      totalClicks: 0,
      bookmarks: 0,
      pins: 0,
      pitchRequests: 0,
      fraudIntercepted: 0,
    };
    catAcc.campaigns += 1;
    catAcc.successPctSum += rowSuccessPct;
    catAcc.attentionsReached += report.attentionsReached;
    catAcc.totalClicks += report.totalChosenClicks;
    catAcc.bookmarks += report.bookmarkCount;
    catAcc.pins += report.pinCount;
    catAcc.pitchRequests += report.pitchRequestCount;
    catAcc.fraudIntercepted += report.fraudInterceptedCount;
    categoryMap.set(catKey, catAcc);

    const rawCountry = String(row.country || "").trim() || "Global";
    const countryKey = rawCountry.toLowerCase();
    const countryAcc = countryMap.get(countryKey) || {
      key: countryKey,
      label: rawCountry,
      campaigns: 0,
      successPctSum: 0,
      attentionsReached: 0,
      totalClicks: 0,
      bookmarks: 0,
      pins: 0,
      pitchRequests: 0,
      fraudIntercepted: 0,
    };
    countryAcc.campaigns += 1;
    countryAcc.successPctSum += rowSuccessPct;
    countryAcc.attentionsReached += report.attentionsReached;
    countryAcc.totalClicks += report.totalChosenClicks;
    countryAcc.bookmarks += report.bookmarkCount;
    countryAcc.pins += report.pinCount;
    countryAcc.pitchRequests += report.pitchRequestCount;
    countryAcc.fraudIntercepted += report.fraudInterceptedCount;
    countryMap.set(countryKey, countryAcc);

    for (const cta of report.ctaBreakdown) {
      const existing = ctaMap.get(cta.key) || {
        key: cta.key,
        label: formatCtaChannelLabel(cta.key),
        campaigns: 0,
        clicks: 0,
      };
      existing.campaigns += 1;
      existing.clicks += cta.clicks;
      ctaMap.set(cta.key, existing);
    }
  }

  const campaigns = safeRows.length;
  const avgSuccessPct = campaigns > 0 ? Math.round(successPctSum / campaigns) : 0;
  const avgCtrPct =
    attentionsReached > 0
      ? Number(((totalClicks / attentionsReached) * 100).toFixed(2))
      : 0;

  return {
    sampleSize: campaigns,
    totals: {
      campaigns,
      impressionsGoal,
      attentionsReached,
      totalClicks,
      avgSuccessPct,
      avgCtrPct,
      totalBookmarks,
      totalPins,
      totalPitchRequests,
      totalFraudIntercepted,
      inquiryBought,
      inquiryTalking,
      inquiryNotYet,
    },
    byCategory: finalizeGroups(categoryMap, 6),
    byCountry: finalizeGroups(countryMap, 6),
    byCta: Array.from(ctaMap.values())
      .sort((a, b) => b.clicks - a.clicks || b.campaigns - a.campaigns)
      .slice(0, 8),
  };
}
