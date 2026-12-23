// 100% CLIENT-SAFE: Shared types & formatting helpers for Session History.

export type SessionEndReason = "signout" | "expired_24h" | "inactive_1h" | "revoked";

export function formatSessionEndReason(reason?: string | null): string {
  switch (reason) {
    case "expired_24h":
      return "Expired (24h)";
    case "inactive_1h":
      return "Inactive (1h)";
    case "revoked":
      return "Revoked";
    case "signout":
    default:
      return "Signed out";
  }
}

export interface SessionHistoryEntry {
  id: string;
  deviceName: string;
  os: string;
  clientType: "web" | "ios" | "android";
  approxLocation: string | null;
  createdAt: string;
  lastActiveAt: string;
  expiresAt?: string | null;
  revokedAt: string | null;
  endReason?: SessionEndReason | null;
  isCurrent: boolean;
  isActive: boolean;
  durationSeconds: number;
  earningsNgn: number | null; // null when unmonetized or opted out
  withdrawalsCount: number;
  withdrawalsNgn: number;
  transactionsCount: number;
  transactionsNgn: number;
  bookmarksCount: number;
  adsPostedCount: number;
  highlightsPostedCount: number;
  clicksCount: number;
}

export interface SessionHistoryActivityItem {
  id: string;
  reference?: string;
  type: string;
  status: string;
  amountNgn: number;
  description?: string | null;
  createdAt: string;
}

export interface SessionHistoryPinEvent {
  id: string;
  eventType: "pin_created" | "pin_changed" | "pin_reset";
  label: string;
  deviceName: string | null;
  approxLocation: string | null;
  createdAt: string;
}

export interface SessionHistoryPostItem {
  id: string;
  kind: "ad" | "highlight";
  title: string;
  status: string;
  createdAt: string;
}

export type SessionHistoryTab = "all" | "sessions" | "finance" | "pin" | "posts";

export interface SessionHistoryResponse {
  success: boolean;
  isMonetized: boolean;
  migrationPending?: boolean;
  generatedAt: string;
  tab?: SessionHistoryTab;
  nextCursor?: string | null;
  hasMore?: boolean;
  summary: {
    totalSessions: number;
    activeSessions: number;
    totalTimeSpentSeconds: number;
    totalEarningsNgn: number | null;
    totalWithdrawalsCount: number;
    totalWithdrawalsNgn: number;
    totalTransactionsCount: number;
    totalTransactionsNgn: number;
    totalBookmarks: number;
    totalAdsPosted: number;
    totalHighlightsPosted: number;
    totalClicks: number;
    pinChangesCount: number;
  };
  sessions: SessionHistoryEntry[];
  withdrawals: SessionHistoryActivityItem[];
  transactions: SessionHistoryActivityItem[];
  pinHistory: SessionHistoryPinEvent[];
  postedContent: SessionHistoryPostItem[];
}

export const SECURITY_NOTICE_COPY =
  "If you notice any suspicious login or you were not the one who signed in, change your Wallet PIN and log out immediately. Also consider changing your email password and enabling 2FA on your email so you are prompted of any login attempt.";
