/**
 * Single source of truth for campaign moderation freeze thresholds and report aggregation.
 * Pure, client-safe (no server/DB/Redis imports).
 */

export const MODERATION_BOOST_FREEZE_THRESHOLD = 3;

export const ESCALATED_REPORT_STATUSES = [
  "action_taken",
  "suspended",
  "rejected",
  "removed",
  "banned",
] as const;

export const ACTIVE_MODERATION_REPORT_STATUSES = [
  "pending",
  ...ESCALATED_REPORT_STATUSES,
] as const;

const ESCALATED_STATUS_SET = new Set<string>(ESCALATED_REPORT_STATUSES);

export interface ModerationReportRow {
  id?: string | number | null;
  ad_id?: string | null;
  status?: string | null;
  reporter_email?: string | null;
}

export interface BoostModerationHoldEvaluation {
  hasActiveReports: boolean;
  hasEscalatedReport: boolean;
  distinctPendingReporters: number;
  threshold: number;
}

export function isEscalatedReportStatus(status: unknown): boolean {
  return ESCALATED_STATUS_SET.has(String(status ?? "").trim().toLowerCase());
}

export function countDistinctPendingReporters(rows: ModerationReportRow[]): number {
  const reporters = new Set<string>();
  for (const row of rows) {
    if (String(row?.status ?? "").trim().toLowerCase() !== "pending") continue;
    const key = String(row?.reporter_email || row?.id || "").trim().toLowerCase();
    if (key) reporters.add(key);
  }
  return reporters.size;
}

export function evaluateBoostModerationHold(
  rows: ModerationReportRow[]
): BoostModerationHoldEvaluation {
  const hasEscalatedReport = rows.some((row) => isEscalatedReportStatus(row?.status));
  const distinctPendingReporters = countDistinctPendingReporters(rows);
  return {
    hasActiveReports:
      hasEscalatedReport || distinctPendingReporters >= MODERATION_BOOST_FREEZE_THRESHOLD,
    hasEscalatedReport,
    distinctPendingReporters,
    threshold: MODERATION_BOOST_FREEZE_THRESHOLD,
  };
}

export function isBoostFrozenByReports(
  distinctPendingReportsCount: number,
  hasEscalatedReport = false
): boolean {
  const safeCount = Number.isFinite(Number(distinctPendingReportsCount))
    ? Math.max(0, Math.floor(Number(distinctPendingReportsCount)))
    : 0;
  return Boolean(hasEscalatedReport) || safeCount >= MODERATION_BOOST_FREEZE_THRESHOLD;
}

/**
 * Aggregates raw `ad_reports` rows into privacy-safe maps with zero reporter PII:
 * - `reportsMap`: distinct pending reporters per `ad_id` (excluding dismissed & duplicate rows)
 * - `escalatedReportsMap`: `{ [ad_id]: true }` when any escalated moderation status exists
 */
export function aggregateModerationReportsByAd(rows: ModerationReportRow[]): {
  reportsMap: Record<string, number>;
  escalatedReportsMap: Record<string, boolean>;
} {
  const pendingByAd = new Map<string, Set<string>>();
  const escalatedReportsMap: Record<string, boolean> = {};

  for (const row of rows) {
    const adId = String(row?.ad_id || "").trim();
    if (!adId) continue;

    const statusLower = String(row?.status ?? "").trim().toLowerCase();
    if (isEscalatedReportStatus(statusLower)) {
      escalatedReportsMap[adId] = true;
      continue;
    }

    if (statusLower === "pending") {
      const reporterKey = String(row?.reporter_email || row?.id || "").trim().toLowerCase();
      if (!reporterKey) continue;
      let set = pendingByAd.get(adId);
      if (!set) {
        set = new Set<string>();
        pendingByAd.set(adId, set);
      }
      set.add(reporterKey);
    }
  }

  const reportsMap: Record<string, number> = {};
  for (const [adId, reporters] of pendingByAd.entries()) {
    if (reporters.size > 0) reportsMap[adId] = reporters.size;
  }

  return { reportsMap, escalatedReportsMap };
}

export function getModerationFreezeMessage(
  distinctPendingReportsCount: number,
  hasEscalatedReport = false
): string {
  if (hasEscalatedReport) {
    return "This campaign has an escalated moderation hold and cannot be boosted until resolved.";
  }
  const safeCount = Math.max(0, Math.floor(Number(distinctPendingReportsCount) || 0));
  return `This campaign has reached ${safeCount} distinct viewer reports (freeze threshold: ${MODERATION_BOOST_FREEZE_THRESHOLD}) and is temporarily frozen for boosting pending moderation review.`;
}
