import { HighlightItem, getHighlightScheduleInfo } from "./types";

export type HighlightFilterTab = "all" | "active" | "pending" | "approved" | "paused";
export type HighlightSortOption = "newest" | "bid" | "duration";

export const HIGHLIGHTS_PER_PAGE = 10;

function escapeCsvCell(val: unknown): string {
  const clean = String(val ?? "");
  const trimmedStart = clean.replace(/^[\s\u00A0]+/, "");
  const safeFormula = /^[=+\-@\t\r]/.test(trimmedStart) ? `'${clean}` : clean;
  return `"${safeFormula.replace(/"/g, '""')}"`;
}

export function exportHighlightToCsv(item: HighlightItem, isInReview: boolean, timeNow: number) {
  const isBidded = !!item.is_bidded || Number(item.bid_price || 0) > 1000;
  const dailyRate = isBidded ? Number(item.bid_price || 1500) : 1000;
  const scheduleInfo = getHighlightScheduleInfo(item, timeNow);
  const impressionCount = Math.max(
    0,
    Number(item.impression_count ?? 0),
    Number(item.views ?? 0)
  );

  const headers = [
    "Highlight ID",
    "Created At",
    "Title",
    "Category",
    "Approval Status",
    "Delivery State",
    "Impressions",
    "Is Bidded",
    "Daily Rate",
    "Scheduled Days",
    "Scheduled Expiry",
    "Total Cost",
    "Country",
    "State",
    "Province",
    "Content Preview",
  ];

  const approvalStatus = isInReview ? "Pending Review" : "Approved";
  const deliveryState = isInReview
    ? "Pending"
    : item.is_paused
    ? "Paused"
    : scheduleInfo.isExpired
    ? "Completed"
    : "Active";

  const values = [
    escapeCsvCell(item.id),
    escapeCsvCell(item.created_at || ""),
    escapeCsvCell(item.title || ""),
    escapeCsvCell(item.interest || "General"),
    escapeCsvCell(approvalStatus),
    escapeCsvCell(deliveryState),
    impressionCount,
    escapeCsvCell(isBidded ? "Yes" : "No"),
    dailyRate,
    scheduleInfo.scheduledDays,
    escapeCsvCell(scheduleInfo.expiresAtLabel || ""),
    dailyRate * scheduleInfo.scheduledDays,
    escapeCsvCell(item.country || "All"),
    escapeCsvCell(item.state || "All"),
    escapeCsvCell(item.province || "All"),
    escapeCsvCell(item.content || ""),
  ];

  const csvContent = [headers.map(escapeCsvCell).join(","), values.join(",")].join("\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", `paayh_highlight_${String(item.id || "").slice(0, 8)}.csv`);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}
