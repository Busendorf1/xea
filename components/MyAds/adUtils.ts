import { Ad, AnalyticsSeriesPoint, AnalyticsSummary, BookmarkRestrictionInfo } from "./types";
import { NGN_AD_RATES } from "@/lib/utils/currency";
import { buildAdActionHref } from "@/lib/utils/adShare";
import {
  getModerationFreezeMessage,
  isBoostFrozenByReports,
} from "@/lib/ads/moderationConstants";
import { buildGeoDistributionSummary } from "@/lib/ads/geoDistribution";

export function getActionHref(type: string, value: string): string {
  return buildAdActionHref(type, value);
}

export function formatAdTimestamp(timestamp: string | null | undefined): string {
  if (!timestamp) return "Unknown time";
  const created = new Date(timestamp);
  if (isNaN(created.getTime())) return "Invalid date";

  return created.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function getCampaignDaysInfo(
  ad: Ad,
  timeNow: number,
  options?: { isActive?: boolean }
) {
  const isActive = options?.isActive ?? true;
  const scheduled = Math.max(1, Number(ad.campaign_days) || 1);
  const rawBase = ad.approved_at || ad.created_at;
  if (!rawBase) {
    return { scheduled, remaining: scheduled, isRollover: false, rolloverDays: 0 };
  }
  const baseMs = new Date(rawBase).getTime();
  const scheduledStartMs = ad.scheduled_start_at ? new Date(ad.scheduled_start_at).getTime() : NaN;
  const startMs =
    !isNaN(scheduledStartMs) && scheduledStartMs > 0
      ? !isNaN(baseMs) && baseMs > 0
        ? Math.max(baseMs, scheduledStartMs)
        : scheduledStartMs
      : baseMs;
  if (isNaN(startMs)) {
    return { scheduled, remaining: scheduled, isRollover: false, rolloverDays: 0 };
  }

  const seenCount = getAdSeenCount(ad);
  const targetImpressions = Math.max(0, Number(ad.impressions || 0));
  const isCompleted = !!ad.completed_at || (targetImpressions > 0 && seenCount >= targetImpressions);
  if (isCompleted) {
    return { scheduled, remaining: 0, isRollover: false, rolloverDays: 0 };
  }

  const isPlatformPost =
    Boolean(ad.is_admin_post) ||
    (ad.cost_per_impression !== undefined &&
      ad.cost_per_impression !== null &&
      Number(ad.cost_per_impression) <= 0) ||
    (ad.impressions !== undefined &&
      ad.impressions !== null &&
      Number(ad.impressions) <= 0);

  const scheduledEndMs = ad.scheduled_end_at ? new Date(ad.scheduled_end_at).getTime() : NaN;
  const endMs =
    !isNaN(scheduledEndMs) && scheduledEndMs > startMs
      ? scheduledEndMs
      : startMs + scheduled * 86_400_000;

  if (isPlatformPost || !isActive) {
    if (timeNow < startMs) {
      return { scheduled, remaining: scheduled, isRollover: false, rolloverDays: 0, isOverduePaused: false, overdueDays: 0 };
    }
    if (timeNow >= endMs) {
      return { scheduled, remaining: 0, isRollover: false, rolloverDays: 0, isOverduePaused: false, overdueDays: 0 };
    }
    return {
      scheduled,
      remaining: Math.max(1, Math.ceil((endMs - timeNow) / 86_400_000)),
      isRollover: false,
      rolloverDays: 0,
      isOverduePaused: false,
      overdueDays: 0,
    };
  }

  const backendRollover = Boolean(ad.is_rollover);
  const rolloverStartedMs = ad.rollover_started_at ? new Date(ad.rollover_started_at).getTime() : NaN;
  const hasValidRolloverStart = !isNaN(rolloverStartedMs) && rolloverStartedMs > 0 && rolloverStartedMs <= timeNow;

  if (ad.is_paused) {
    const overdue = backendRollover || timeNow >= endMs;
    const originMs =
      timeNow >= endMs
        ? hasValidRolloverStart
          ? Math.min(endMs, rolloverStartedMs)
          : endMs
        : hasValidRolloverStart
        ? rolloverStartedMs
        : timeNow;
    return {
      scheduled,
      remaining: overdue ? 0 : Math.max(1, Math.ceil((endMs - Math.max(timeNow, startMs)) / 86_400_000)),
      isRollover: false,
      rolloverDays: 0,
      isOverduePaused: overdue,
      overdueDays: overdue ? Math.max(1, Math.ceil((timeNow - originMs) / 86_400_000)) : 0,
    };
  }

  if (timeNow < startMs && !backendRollover) {
    return { scheduled, remaining: scheduled, isRollover: false, rolloverDays: 0, isOverduePaused: false, overdueDays: 0 };
  }

  if (backendRollover || timeNow >= endMs) {
    const originMs =
      timeNow >= endMs
        ? hasValidRolloverStart
          ? Math.min(endMs, rolloverStartedMs)
          : endMs
        : hasValidRolloverStart
        ? rolloverStartedMs
        : timeNow;
    return {
      scheduled,
      remaining: 0,
      isRollover: true,
      rolloverDays: Math.max(1, Math.ceil((timeNow - originMs) / 86_400_000)),
      isOverduePaused: false,
      overdueDays: 0,
    };
  }

  return {
    scheduled,
    remaining: Math.max(1, Math.ceil((endMs - timeNow) / 86_400_000)),
    isRollover: false,
    rolloverDays: 0,
    isOverduePaused: false,
    overdueDays: 0,
  };
}

export function getDeletionCountdown(completedAt: string, timeNow: number): string | null {
  const completedTime = new Date(completedAt).getTime();
  const expiryTime = completedTime + 72 * 60 * 60 * 1000;
  const timeLeft = expiryTime - timeNow;

  if (timeLeft <= 0) return null;

  const hours = Math.floor(timeLeft / (1000 * 60 * 60));
  const minutes = Math.floor((timeLeft % (1000 * 60 * 60)) / (1000 * 60));
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

export function getAdminCustomNote(stmt: string | null | undefined): string | null {
  if (!stmt) return null;
  const trimmed = stmt.trim();
  if (
    trimmed.startsWith("APPROVED:") ||
    trimmed.startsWith("REJECTED:") ||
    trimmed.startsWith("STATUS:") ||
    trimmed.startsWith("Status: Pending review") ||
    trimmed === "pending_review"
  ) {
    return null;
  }
  return trimmed;
}

export function getBoostUnavailableReason(
  ad: Ad,
  reportsCount: number,
  hasEscalatedReport = false
): string | null {
  if (ad.is_ad_credit_campaign || ad.unmonetized_only) {
    return "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.";
  }
  if (
    ad.payment_status === "unpaid" ||
    ad.status === "pending_review" ||
    ad.status === "approved_pending_publish"
  ) {
    return "Boosting is only available after your campaign has been approved, paid for, and published live to the feed.";
  }
  if (isBoostFrozenByReports(reportsCount, hasEscalatedReport)) {
    return getModerationFreezeMessage(reportsCount, hasEscalatedReport);
  }
  const isPausedByAdmin = Boolean(
    ad.admin_statement &&
    typeof ad.admin_statement === "string" &&
    ad.admin_statement.trim() !== "" &&
    !ad.admin_statement.startsWith("APPROVED:") &&
    !ad.admin_statement.toLowerCase().startsWith("status:") &&
    !ad.admin_statement.startsWith("REJECTED:")
  );
  if (isPausedByAdmin) {
    return `This campaign was paused by an administrator. Reason: "${getAdminCustomNote(ad.admin_statement) || ad.admin_statement}". Please resolve the notice or wait for admin review.`;
  }
  if (ad.is_paused) {
    return "This campaign is currently paused. Please resume the campaign first to boost it.";
  }
  return null;
}

export function parseApprovedCountdown(
  adminStatement: string | null | undefined,
  timeNow: number
): { isApproved: boolean; isApprovedExpired: boolean; approvedCountdownText: string | null } {
  const isApproved = !!(adminStatement && adminStatement.startsWith("APPROVED:"));
  let approvedCountdownText: string | null = null;
  let isApprovedExpired = false;

  if (isApproved && adminStatement) {
    const approvedTimestamp = adminStatement.replace("APPROVED:", "").trim();
    const approvedDate = new Date(approvedTimestamp);
    if (!isNaN(approvedDate.getTime())) {
      const expiresAt = approvedDate.getTime() + 72 * 60 * 60 * 1000;
      const diffMs = expiresAt - timeNow;
      if (diffMs <= 0) {
        isApprovedExpired = true;
        approvedCountdownText = "Expired";
      } else {
        const d = Math.floor(diffMs / (24 * 60 * 60 * 1000));
        const h = Math.floor((diffMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
        const m = Math.floor((diffMs % (60 * 60 * 1000)) / (60 * 1000));
        approvedCountdownText = `${d > 0 ? `${d}d ` : ""}${h}h ${m}m remaining`;
      }
    }
  }

  return { isApproved, isApprovedExpired, approvedCountdownText };
}

export function getAdSeenCount(ad: Ad): number {
  const imp = Number(ad.impression_count ?? 0);
  const seen = Number(ad.seen ?? 0);
  return Math.max(
    0,
    Number.isFinite(imp) ? imp : 0,
    Number.isFinite(seen) ? seen : 0
  );
}

export function getAdMutualTargetCount(ad: Ad): number {
  if (
    typeof ad.mutual_target_count === "number" &&
    Number.isFinite(ad.mutual_target_count) &&
    ad.mutual_target_count >= 0
  ) {
    return Math.min(50, Math.floor(ad.mutual_target_count));
  }
  if (Array.isArray(ad.mutual_targets)) {
    const unique = new Set(
      ad.mutual_targets.map((e) => String(e ?? "").toLowerCase().trim()).filter(Boolean)
    );
    return Math.min(50, unique.size);
  }
  return 0;
}

export function getAdMutualSeenCount(ad: Ad): number {
  const raw = Number(ad.mutual_impression_count ?? 0);
  const safe = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  const cap = getAdMutualTargetCount(ad);
  return cap > 0 ? Math.min(cap, safe) : safe;
}

export function getAdTotalSeenCount(ad: Ad): number {
  const paid = getAdSeenCount(ad);
  const mutual = getAdMutualSeenCount(ad);
  const derivedTotal = paid + mutual;
  const serverTotal = Number(ad.total_impression_count ?? 0);
  return Math.max(derivedTotal, Number.isFinite(serverTotal) ? serverTotal : 0);
}

export function getAdTotalTargetCount(ad: Ad): number {
  const paidTarget = Math.max(0, Number(ad.impressions ?? 0));
  const mutualTarget = getAdMutualTargetCount(ad);
  return paidTarget + mutualTarget;
}

export function getTotalAdClicks(ad: Ad): number {
  const channelSum =
    (ad.clicks_phone ?? 0) +
    (ad.clicks_whatsapp ?? 0) +
    (ad.clicks_website ?? 0) +
    (ad.clicks_share ?? 0) +
    (ad.clicks_email ?? 0) +
    (ad.clicks_product_cta ?? 0) +
    (ad.clicks_ios ?? 0) +
    (ad.clicks_android ?? 0) +
    (ad.clicks_watch_now ?? 0) +
    (ad.clicks_read_more ?? 0) +
    (ad.clicks_poll ?? 0);
  const serverTotal = Number(ad.total_clicks ?? 0);
  return Math.max(channelSum, Number.isFinite(serverTotal) ? serverTotal : 0);
}

export function getCampaignSpend(ad: Ad): number {
  if (ad.is_admin_post) return 0;
  if (typeof ad.total_spend === "number" && Number.isFinite(ad.total_spend)) {
    return Math.max(0, ad.total_spend);
  }
  const baseCost = Number(ad.total_cost || 0);
  const boosted = Number(ad.boosted_amount || 0);
  return Math.max(0, (Number.isFinite(baseCost) ? baseCost : 0) + (Number.isFinite(boosted) ? boosted : 0));
}

export function getCampaignEffectiveCpc(ad: Ad): number | null {
  if (ad.is_admin_post) return null;
  if (typeof ad.effective_cpc === "number" && Number.isFinite(ad.effective_cpc)) {
    return Math.max(0, ad.effective_cpc);
  }
  const clicks = getTotalAdClicks(ad);
  if (clicks <= 0) return null;
  return getCampaignSpend(ad) / clicks;
}

export function computeFallbackAnalyticsSummary(ads: Ad[]): AnalyticsSummary {
  const totalSpend = ads.reduce((sum, ad) => sum + getCampaignSpend(ad), 0);
  const totalViews = ads.reduce((sum, ad) => sum + getAdTotalSeenCount(ad), 0);
  const totalClicks = ads.reduce((sum, ad) => sum + getTotalAdClicks(ad), 0);
  const totalFraudIntercepted = ads.reduce(
    (sum, ad) => sum + Math.max(0, Number(ad.fraud_intercepted_count || 0)),
    0
  );
  const avgCtr = totalViews > 0 ? Number(((totalClicks / totalViews) * 100).toFixed(2)) : 0;
  const effectiveCpc = totalClicks > 0 ? Number((totalSpend / totalClicks).toFixed(2)) : 0;
  const effectiveCpv = totalViews > 0 ? Number((totalSpend / totalViews).toFixed(2)) : 0;

  return {
    totalSpend: Number(totalSpend.toFixed(2)),
    totalViews,
    totalClicks,
    avgCtr,
    effectiveCpc,
    effectiveCpv,
    totalFraudIntercepted,
  };
}

/**
 * Builds a deterministic 14-day UTC time-series fallback directly from active ads
 * when `analyticsSeries` is omitted (e.g. cold client cache or legacy response).
 */
export function buildFallbackAnalyticsSeries(ads: Ad[], nowMs: number = Date.now()): AnalyticsSeriesPoint[] {
  const DAY_MS = 86_400_000;
  const todayUtcStart = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const dates: string[] = [];
  const viewBuckets = new Map<string, number>();
  const clickBuckets = new Map<string, number>();

  for (let offset = 13; offset >= 0; offset--) {
    const key = new Date(todayUtcStart - offset * DAY_MS).toISOString().slice(0, 10);
    dates.push(key);
    viewBuckets.set(key, 0);
    clickBuckets.set(key, 0);
  }

  const distributeMetric = (total: number, activeStartIdx: number, buckets: Map<string, number>) => {
    if (total <= 0) return;
    const span = dates.length - activeStartIdx;
    const base = Math.floor(total / span);
    let remainder = total % span;
    for (let i = dates.length - 1; i >= activeStartIdx; i--) {
      const bonus = remainder > 0 ? 1 : 0;
      if (remainder > 0) remainder--;
      const key = dates[i];
      buckets.set(key, (buckets.get(key) || 0) + base + bonus);
    }
  };

  for (const ad of ads) {
    const views = getAdTotalSeenCount(ad);
    const clicks = getTotalAdClicks(ad);
    if (views === 0 && clicks === 0) continue;

    const createdKey = ad.created_at ? new Date(ad.created_at).toISOString().slice(0, 10) : dates[dates.length - 1];
    const startIdx = Math.max(0, dates.findIndex((d) => d >= createdKey));
    const effectiveStartIdx = startIdx === -1 ? dates.length - 1 : startIdx;

    distributeMetric(views, effectiveStartIdx, viewBuckets);
    distributeMetric(clicks, effectiveStartIdx, clickBuckets);
  }

  return dates.map((date) => {
    const views = viewBuckets.get(date) || 0;
    const clicks = clickBuckets.get(date) || 0;
    const ctr = views > 0 ? Number(((clicks / views) * 100).toFixed(2)) : 0;
    return { date, views, clicks, ctr };
  });
}

export function exportCampaignToCsv(ad: Ad, timeNow: number) {
  const seenCount = getAdSeenCount(ad);
  const targetImpressions = ad.impressions ?? 100;
  const mutualTarget = getAdMutualTargetCount(ad);
  const mutualSeen = getAdMutualSeenCount(ad);
  const totalTarget = targetImpressions + mutualTarget;
  const totalSeen = seenCount + mutualSeen;
  const remaining = Math.max(0, targetImpressions - seenCount);
  const phoneClicks = ad.clicks_phone ?? 0;
  const whatsappClicks = ad.clicks_whatsapp ?? 0;
  const websiteClicks = ad.clicks_website ?? 0;
  const emailClicks = ad.clicks_email ?? 0;
  const productClicks = ad.clicks_product_cta ?? 0;
  const pollClicks = Math.max(
    Number(ad.clicks_poll ?? 0),
    Number(ad.poll_total_votes ?? 0)
  );
  const totalClicks = getTotalAdClicks(ad);
  const ctr = totalSeen > 0 ? ((totalClicks / totalSeen) * 100).toFixed(2) : "0.00";
  const totalSpend = getCampaignSpend(ad);
  const effectiveCpc = getCampaignEffectiveCpc(ad);
  const daysInfo = getCampaignDaysInfo(ad, timeNow);

  const headers = [
    "Campaign ID",
    "Created At",
    "Category",
    "Status",
    "Is Rollover",
    "Rollover Days",
    "Extension Days Used",
    "Allow New Sign-ups First",
    "Allow Smart Broadening",
    "Broadening Stage",
    "Delivery Controls Updated At",
    "Paid Target Impressions",
    "Paid Delivered Impressions",
    "Paid Remaining Impressions",
    "Mutual Target",
    "Mutuals Seen",
    "Total Target Impressions",
    "Total Delivered Impressions",
    "Total Clicks",
    "CTR (%)",
    "Total Spend",
    "Effective CPC",
    "Phone Clicks",
    "WhatsApp Clicks",
    "Website Clicks",
    "Email Clicks",
    "Product CTA Clicks",
    "Poll Votes",
    "Bookmarks",
    "Pinned Bookmarks",
    "Fraud Intercepted",
    "Cost Per View",
    "Country",
    "State",
    "Gender Target",
    "Viewer Locations (Views)",
    "Click Locations (Clicks)",
    "Content Preview",
  ];

  const fallbackRate =
    NGN_AD_RATES[(ad.ad_type || "individual").toLowerCase()] ?? NGN_AD_RATES.individual ?? 35;

  const escapeCsvCell = (val: unknown) => {
    const clean = String(val ?? "");
    const trimmedStart = clean.replace(/^[\s\u00A0]+/, "");
    const safeFormula = /^[=+\-@\t\r]/.test(trimmedStart) ? `'${clean}` : clean;
    return `"${safeFormula.replace(/"/g, '""')}"`;
  };

  const geoDist = buildGeoDistributionSummary(ad.geo_views, ad.geo_clicks);
  const viewerLocationsCell = geoDist.countries
    .filter((r) => r.views > 0)
    .map((r) => `${r.code}:${r.views} (${r.viewSharePct}%)`)
    .join(" | ");
  const clickLocationsCell = [...geoDist.countries]
    .filter((r) => r.clicks > 0)
    .sort((a, b) => b.clicks - a.clicks)
    .map((r) => `${r.code}:${r.clicks} (${r.clickSharePct}%)`)
    .join(" | ");

  const values = [
    escapeCsvCell(ad.id),
    escapeCsvCell(ad.created_at || ""),
    escapeCsvCell(ad.ad_type || "General"),
    escapeCsvCell(
      ad.completed_at
        ? "Completed"
        : ad.is_paused
        ? daysInfo.isOverduePaused
          ? `Paused (Overdue +${daysInfo.overdueDays || 1}d)`
          : "Paused"
        : daysInfo.isRollover
        ? `Rollover (+${daysInfo.rolloverDays}d)`
        : "Active"
    ),
    escapeCsvCell(daysInfo.isRollover ? "Yes" : "No"),
    daysInfo.rolloverDays,
    Math.max(0, Math.min(30, Math.floor(Number(ad.extension_days_used ?? 0)))),
    escapeCsvCell(ad.allow_new_signups ? "Yes" : "No"),
    escapeCsvCell(ad.allow_smart_broadening === false ? "No" : "Yes"),
    Math.max(0, Math.floor(Number(ad.broadening_stage ?? 0))),
    escapeCsvCell(ad.broadening_control_updated_at || "Default policy"),
    targetImpressions,
    seenCount,
    remaining,
    mutualTarget,
    mutualSeen,
    totalTarget,
    totalSeen,
    totalClicks,
    escapeCsvCell(`${ctr}%`),
    ad.is_admin_post ? "0.00" : totalSpend.toFixed(2),
    escapeCsvCell(effectiveCpc !== null ? effectiveCpc.toFixed(2) : "—"),
    phoneClicks,
    whatsappClicks,
    websiteClicks,
    emailClicks,
    productClicks,
    pollClicks,
    ad.allow_bookmark === false ? 0 : Math.max(0, Number(ad.bookmark_count ?? 0)),
    ad.allow_bookmark === false ? 0 : Math.max(0, Number(ad.pin_count ?? 0)),
    Math.max(0, Number(ad.fraud_intercepted_count ?? 0)),
    ad.cost_per_impression || fallbackRate,
    escapeCsvCell(ad.country || "All"),
    escapeCsvCell(ad.state || "All"),
    escapeCsvCell(ad.gender || "All"),
    escapeCsvCell(viewerLocationsCell || "—"),
    escapeCsvCell(clickLocationsCell || "—"),
    escapeCsvCell(ad.ad_content || ""),
  ];

  const csvContent = [headers.map(escapeCsvCell).join(","), values.join(",")].join("\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", `paayh_campaign_report_${String(ad.id || "").slice(0, 8)}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export interface AdBookmarkModerationBanner {
  severity: "danger" | "warning";
  title: string;
  banTypeLabel: string;
  durationLabel: string | null;
  untilLabel: string | null;
  remainingLabel: string | null;
  reason: string;
}

export function formatBookmarkRestrictionRemaining(
  untilIso: string | null | undefined,
  nowMs: number = Date.now()
): string | null {
  if (!untilIso) return null;
  const untilMs = Date.parse(untilIso);
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) return null;
  const diffMs = untilMs - nowMs;
  const days = Math.floor(diffMs / 86_400_000);
  const hours = Math.floor((diffMs % 86_400_000) / 3_600_000);
  const mins = Math.max(1, Math.floor((diffMs % 3_600_000) / 60_000));
  if (days > 0) return `${days}d ${hours}h remaining`;
  if (hours > 0) return `${hours}h ${mins}m remaining`;
  return `${mins}m remaining`;
}

export function resolveActiveAccountBookmarkRestriction(
  bookmarkRestriction: BookmarkRestrictionInfo | null | undefined,
  nowMs: number = Date.now()
): AdBookmarkModerationBanner | null {
  if (!bookmarkRestriction?.restricted) return null;
  if (bookmarkRestriction.permanent) {
    return {
      severity: "danger",
      title: "Bookmarks Permanently Banned",
      banTypeLabel: "Permanent Ban",
      durationLabel: null,
      untilLabel: null,
      remainingLabel: null,
      reason:
        bookmarkRestriction.reason ||
        "Your bookmark privileges have been permanently restricted due to policy violations.",
    };
  }

  const untilIso = bookmarkRestriction.restrictedUntil;
  const untilMs = untilIso ? Date.parse(untilIso) : NaN;
  if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
    return null;
  }

  return {
    severity: "warning",
    title: "Bookmarks Temporarily Suspended",
    banTypeLabel: "Temporary Suspension",
    durationLabel: null,
    untilLabel: formatAdTimestamp(untilIso),
    remainingLabel: formatBookmarkRestrictionRemaining(untilIso, nowMs),
    reason:
      bookmarkRestriction.reason ||
      "Your bookmark privileges are temporarily suspended due to policy violations.",
  };
}

export function resolveAdBookmarkModerationBanner(
  ad: Ad,
  bookmarkRestriction: BookmarkRestrictionInfo | null | undefined,
  nowMs: number = Date.now()
): AdBookmarkModerationBanner | null {
  const notice = ad.bookmark_moderation_notice;
  const explicitlyLifted = Boolean(bookmarkRestriction && bookmarkRestriction.restricted === false);

  if (notice) {
    if (notice.action === "perm_banned") {
      if (explicitlyLifted) return null;
      return {
        severity: "danger",
        title: "Bookmarks Permanently Banned",
        banTypeLabel: "Permanent Ban",
        durationLabel: null,
        untilLabel: null,
        remainingLabel: null,
        reason:
          notice.reason ||
          bookmarkRestriction?.reason ||
          "Your bookmark privileges have been permanently restricted due to policy violations.",
      };
    }

    if (notice.action === "suspended") {
      if (explicitlyLifted) return null;
      const untilIso = notice.restrictedUntil;
      const untilMs = untilIso ? Date.parse(untilIso) : NaN;
      if (Number.isFinite(untilMs) && untilMs <= nowMs) {
        return Number(ad.bookmark_count || 0) > 0 || Boolean(ad.last_bookmark_message)
          ? resolveActiveAccountBookmarkRestriction(bookmarkRestriction, nowMs)
          : null;
      }

      const durationDays =
        typeof notice.durationDays === "number" && Number.isFinite(notice.durationDays) && notice.durationDays > 0
          ? Math.floor(notice.durationDays)
          : null;

      return {
        severity: "warning",
        title: "Bookmarks Temporarily Suspended",
        banTypeLabel: "Temporary Suspension",
        durationLabel: durationDays ? `${durationDays} ${durationDays === 1 ? "day" : "days"}` : null,
        untilLabel: untilIso ? formatAdTimestamp(untilIso) : null,
        remainingLabel: formatBookmarkRestrictionRemaining(untilIso, nowMs),
        reason:
          notice.reason ||
          bookmarkRestriction?.reason ||
          "Your bookmark privileges are temporarily suspended due to policy violations.",
      };
    }

    if (notice.action === "message_deleted") {
      return {
        severity: "warning",
        title: "Bookmark Message Removed",
        banTypeLabel: "Message Removed",
        durationLabel: null,
        untilLabel: null,
        remainingLabel: null,
        reason:
          notice.reason ||
          "Your bookmark sales reminder message was removed for violating platform policies.",
      };
    }
  }

  if (Number(ad.bookmark_count || 0) > 0 || Boolean(ad.last_bookmark_message)) {
    return resolveActiveAccountBookmarkRestriction(bookmarkRestriction, nowMs);
  }

  return null;
}
