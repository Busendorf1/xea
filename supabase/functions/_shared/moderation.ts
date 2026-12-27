/**
 * Shared Edge moderation freeze threshold and report aggregation helpers.
 * Pure TypeScript with zero Deno/Node globals so both Edge Functions and Vitest can import it.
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

export interface ModerationReportRowEdge {
  id?: string | number | null;
  ad_id?: string | null;
  status?: string | null;
  reporter_email?: string | null;
}

export interface BoostModerationHoldEvaluationEdge {
  hasActiveReports: boolean;
  hasEscalatedReport: boolean;
  distinctPendingReporters: number;
  threshold: number;
}

export function isEscalatedReportStatusEdge(status: unknown): boolean {
  return ESCALATED_STATUS_SET.has(String(status ?? "").trim().toLowerCase());
}

export function evaluateBoostModerationHoldEdge(
  rows: ModerationReportRowEdge[],
): BoostModerationHoldEvaluationEdge {
  let hasEscalatedReport = false;
  const distinctPending = new Set<string>();

  for (const row of rows) {
    const statusLower = String(row?.status ?? "").trim().toLowerCase();
    if (isEscalatedReportStatusEdge(statusLower)) {
      hasEscalatedReport = true;
      continue;
    }
    if (statusLower === "pending") {
      const key = String(row?.reporter_email || row?.id || "").trim().toLowerCase();
      if (key) distinctPending.add(key);
    }
  }

  return {
    hasActiveReports:
      hasEscalatedReport || distinctPending.size >= MODERATION_BOOST_FREEZE_THRESHOLD,
    hasEscalatedReport,
    distinctPendingReporters: distinctPending.size,
    threshold: MODERATION_BOOST_FREEZE_THRESHOLD,
  };
}

/**
 * Aggregates raw `ad_reports` rows into privacy-safe maps with zero reporter PII:
 * - `reportsMap`: distinct pending reporters per `ad_id` (excluding dismissed & duplicate rows)
 * - `escalatedReportsMap`: `{ [ad_id]: true }` when any escalated moderation status exists
 */
export function aggregateModerationReportsByAdEdge(
  rows: ModerationReportRowEdge[],
): {
  reportsMap: Record<string, number>;
  escalatedReportsMap: Record<string, boolean>;
} {
  const pendingByAd = new Map<string, Set<string>>();
  const escalatedReportsMap: Record<string, boolean> = {};

  for (const row of rows) {
    const adId = String(row?.ad_id || "").trim();
    if (!adId) continue;

    const statusLower = String(row?.status ?? "").trim().toLowerCase();
    if (isEscalatedReportStatusEdge(statusLower)) {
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
