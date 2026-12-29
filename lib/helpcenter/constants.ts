// 100% CLIENT-SAFE: Shared Help Center constants, status workflow, cursor & metadata helpers.

export const HELP_CATEGORIES = [
  "Account Issue",
  "Ad or Highlight Problem",
  "Payment / Earnings",
  "Suspended Account",
  "Bug Report",
  "Collaboration",
  "Information Request",
  "Other",
] as const;

export type HelpCategory = (typeof HELP_CATEGORIES)[number];

export const HELP_TICKET_STATUSES = [
  "open",
  "in_progress",
  "pending",
  "replied",
  "resolved",
  "closed",
  "reopened",
] as const;

export type HelpTicketStatus = (typeof HELP_TICKET_STATUSES)[number];

export const HELP_TICKET_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export type HelpTicketPriority = (typeof HELP_TICKET_PRIORITIES)[number];

export const HELP_EVENT_TYPES = [
  "created",
  "status_change",
  "admin_reply",
  "user_reply",
  "priority_change",
  "assigned",
  "note",
  "reopened",
  "resolved",
  "closed",
] as const;

export type HelpEventType = (typeof HELP_EVENT_TYPES)[number];

export const HELP_CLIENT_TYPES = ["web", "ios", "android"] as const;
export type HelpClientType = (typeof HELP_CLIENT_TYPES)[number];

export const HELP_MAX_SUBJECT_LENGTH = 150;
export const HELP_MAX_MESSAGE_LENGTH = 2000;
export const HELP_MAX_NAME_LENGTH = 100;
export const HELP_MAX_RESOLUTION_NOTE_LENGTH = 1000;
export const HELP_MAX_REOPEN_REASON_LENGTH = 500;
export const HELP_MAX_NEW_TICKETS_PER_24H = 5;
export const HELP_MAX_REPLIES_PER_HOUR = 20;
export const HELP_USER_LIST_DEFAULT_LIMIT = 20;
export const HELP_USER_LIST_MAX_LIMIT = 50;
export const HELP_HISTORY_MAX_EVENTS = 200;

export const HELP_STATUS_SET: ReadonlySet<string> = new Set(HELP_TICKET_STATUSES);
export const HELP_PRIORITY_SET: ReadonlySet<string> = new Set(HELP_TICKET_PRIORITIES);
export const HELP_CATEGORY_SET: ReadonlySet<string> = new Set(HELP_CATEGORIES);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HelpTicketEventRecord {
  id: string;
  ticket_id: string;
  actor_type: "user" | "admin" | "system";
  actor_email?: string | null;
  actor_label?: string | null;
  event_type: HelpEventType | string;
  from_status?: string | null;
  to_status?: string | null;
  message?: string | null;
  is_internal?: boolean;
  metadata?: Record<string, unknown> | null;
  created_at: string;
}

export interface HelpTicketRecord {
  id: string;
  reference_code?: string | null;
  user_email?: string;
  name?: string | null;
  username?: string | null;
  category: string;
  priority?: HelpTicketPriority | string | null;
  subject: string;
  message: string;
  status: HelpTicketStatus | string;
  admin_reply?: string | null;
  resolution_note?: string | null;
  assigned_admin_email?: string | null;
  replied_at?: string | null;
  resolved_at?: string | null;
  status_updated_at?: string | null;
  updated_at?: string | null;
  last_reply_at?: string | null;
  last_reply_by?: string | null;
  reply_count?: number | null;
  client_type?: string | null;
  preferred_language?: string | null;
  metadata?: Record<string, unknown> | null;
  created_at: string;
}

export function isValidTicketUuid(raw: unknown): raw is string {
  return typeof raw === "string" && UUID_REGEX.test(raw.trim());
}

export function normalizeTicketStatus(raw: unknown): HelpTicketStatus {
  const clean = String(raw || "open")
    .trim()
    .toLowerCase();
  if (HELP_STATUS_SET.has(clean)) {
    return clean as HelpTicketStatus;
  }
  return "open";
}

export function normalizeTicketPriority(raw: unknown): HelpTicketPriority {
  const clean = String(raw || "normal")
    .trim()
    .toLowerCase();
  if (HELP_PRIORITY_SET.has(clean)) {
    return clean as HelpTicketPriority;
  }
  return "normal";
}

export function isTicketClosed(raw: unknown): boolean {
  return normalizeTicketStatus(raw) === "closed";
}

export function isTicketResolvedOrClosed(raw: unknown): boolean {
  const st = normalizeTicketStatus(raw);
  return st === "resolved" || st === "closed";
}

export function detectHelpClientType(platformHeader: string | null | undefined): HelpClientType {
  const clean = String(platformHeader || "").toLowerCase().trim();
  if (clean === "ios") return "ios";
  if (clean === "android") return "android";
  return "web";
}

export function sanitizeHelpMetadata(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const input = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  const allowKeys: ReadonlyArray<{ key: string; max: number }> = [
    { key: "reportAdId", max: 80 },
    { key: "reportType", max: 40 },
    { key: "advertiserEmail", max: 160 },
    { key: "appVersion", max: 40 },
    { key: "pagePath", max: 120 },
  ];
  for (const { key, max } of allowKeys) {
    const val = input[key];
    if (typeof val !== "string") continue;
    const cleaned = val
      .replace(/[\u0000-\u001F\u007F<>]/g, "")
      .trim()
      .slice(0, max);
    if (cleaned) {
      out[key] = cleaned;
    }
  }
  return out;
}

export function sanitizeIdempotencyKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (clean.length < 8 || clean.length > 128) return null;
  if (!/^[a-zA-Z0-9._:-]+$/.test(clean)) return null;
  return clean;
}

export function sanitizePreferredLanguage(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim();
  if (clean.length < 2 || clean.length > 16) return null;
  if (!/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(clean)) return null;
  return clean;
}

export interface DecodedTicketCursor {
  createdAt: string;
  id: string;
}

export function encodeTicketCursor(createdAt: string, id: string): string {
  return `${createdAt}|${id}`;
}

export function decodeTicketCursor(raw: string | null | undefined): DecodedTicketCursor | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const sepIdx = trimmed.indexOf("|");
  if (sepIdx <= 0) return null;
  const tsRaw = trimmed.slice(0, sepIdx).trim();
  const idRaw = trimmed.slice(sepIdx + 1).trim();
  if (!UUID_REGEX.test(idRaw)) return null;
  const ms = Date.parse(tsRaw);
  if (!Number.isFinite(ms)) return null;
  return { createdAt: new Date(ms).toISOString(), id: idRaw };
}

export function isSchemaCompatibilityError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = String(e.code || "").toUpperCase();
  const msg = String(e.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "42P01" ||
    code === "42883" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    code === "PGRST202" ||
    msg.includes("does not exist") ||
    msg.includes("could not find the") ||
    msg.includes("schema cache")
  );
}

export function formatTicketReferenceFallback(id: string): string {
  const clean = String(id || "").replace(/-/g, "").toUpperCase();
  return clean ? `SUP-${clean.slice(0, 8)}` : "SUP";
}

// Blocks active XSS/script/HTML injection and high-confidence SQLi signatures
// while allowing ordinary English complaint prose (e.g. "select", "--").
const HELP_DISALLOWED_MARKUP_RE =
  /<\s*(?:script|iframe|object|embed|svg|body|html|style|link|meta)\b|\b(?:javascript|vbscript)\s*:|\bdata\s*:\s*(?:text\/html|application\/xhtml\+xml)|\bfile\s*:|\bon(?:error|load|click|mouseover|focus|submit|toggle)\s*=|;\s*--|\bUNION\s+(?:ALL\s+)?SELECT\b|\bSELECT\b[\s\S]{1,120}\bFROM\b|\bxp_cmdshell\b/i;

export function hasDisallowedHelpMarkup(text: string): boolean {
  return HELP_DISALLOWED_MARKUP_RE.test(String(text || ""));
}
