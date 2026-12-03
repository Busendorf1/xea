export const MAX_APPROVED_UNPAID_QUEUE = 2;
export const MAX_IN_REVIEW_QUEUE = 3;

export interface QueueLimitRow {
  id?: string | null;
  admin_statement?: string | null;
  completed_at?: string | null;
}

export interface QueueEvaluationResult {
  approvedUnpaidCount: number;
  inReviewCount: number;
  totalQueuedCount: number;
  canSubmitNew: boolean;
  canApproveMore: boolean;
  blockReason: "approved_unpaid" | "in_review" | null;
  errorMessage: string | null;
}

export function isApprovedQueueRowUnexpired(row: QueueLimitRow, nowMs = Date.now()): boolean {
  const stmt = typeof row?.admin_statement === "string" ? row.admin_statement : "";
  if (!stmt.startsWith("APPROVED:")) return false;
  const parts = stmt.split("APPROVED:");
  if (parts[1]) {
    const approvedTime = new Date(parts[1].trim()).getTime();
    if (!isNaN(approvedTime) && nowMs - approvedTime > 72 * 60 * 60 * 1000) {
      return false;
    }
  }
  return true;
}

export function evaluateCampaignQueueLimits(
  rows: QueueLimitRow[] | null | undefined,
  kind: "ad" | "highlight" = "ad",
  excludeId?: string | null,
  nowMs = Date.now()
): QueueEvaluationResult {
  const cleanExclude = excludeId ? String(excludeId).trim() : "";
  const activeQueueRows = (Array.isArray(rows) ? rows : []).filter((r) => {
    if (!r) return false;
    if (r.completed_at) return false;
    if (cleanExclude && String(r.id || "").trim() === cleanExclude) return false;
    const stmt = typeof r.admin_statement === "string" ? r.admin_statement : "";
    if (stmt.startsWith("APPROVED:") && !isApprovedQueueRowUnexpired(r, nowMs)) {
      return false;
    }
    return true;
  });

  const approvedUnpaidCount = activeQueueRows.filter((r) =>
    isApprovedQueueRowUnexpired(r, nowMs)
  ).length;
  const inReviewCount = activeQueueRows.length - approvedUnpaidCount;
  const totalQueuedCount = activeQueueRows.length;

  const nounPlural = kind === "highlight" ? "highlights" : "ads";

  if (approvedUnpaidCount >= MAX_APPROVED_UNPAID_QUEUE) {
    return {
      approvedUnpaidCount,
      inReviewCount,
      totalQueuedCount,
      canSubmitNew: false,
      canApproveMore: false,
      blockReason: "approved_unpaid",
      errorMessage: `You have 2 approved ${nounPlural} awaiting payment. Pay or delete one in My Ads before submitting another.`,
    };
  }

  if (inReviewCount >= MAX_IN_REVIEW_QUEUE || totalQueuedCount >= MAX_IN_REVIEW_QUEUE) {
    return {
      approvedUnpaidCount,
      inReviewCount,
      totalQueuedCount,
      canSubmitNew: false,
      canApproveMore: approvedUnpaidCount < MAX_APPROVED_UNPAID_QUEUE,
      blockReason: "in_review",
      errorMessage: `Max ${MAX_IN_REVIEW_QUEUE} ${nounPlural} in review reached. Wait for review or delete one in My Ads.`,
    };
  }

  return {
    approvedUnpaidCount,
    inReviewCount,
    totalQueuedCount,
    canSubmitNew: true,
    canApproveMore: approvedUnpaidCount < MAX_APPROVED_UNPAID_QUEUE,
    blockReason: null,
    errorMessage: null,
  };
}
