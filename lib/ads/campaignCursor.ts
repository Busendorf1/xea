export const DEFAULT_CAMPAIGNS_PAGE_SIZE = 50;
export const MAX_CAMPAIGNS_PAGE_SIZE = 100;

export interface CampaignKeysetPoint {
  ts: string;
  id: string;
}

export interface DecodedCampaignsCursor {
  v: 1;
  active: CampaignKeysetPoint | null;
  queue: CampaignKeysetPoint | null;
}

const SAFE_CURSOR_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_ISO_TS_RE =
  /^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:?[0-9]{2})$/;

function normalizeIsoTimestampPreservingPrecision(rawTs: string): string | null {
  const m = SAFE_ISO_TS_RE.exec(rawTs);
  if (!m) return null;
  const [, datePart, timePart, rawFrac = "", rawOffset] = m;
  const normalizedOffset =
    rawOffset === "Z" || rawOffset.includes(":")
      ? rawOffset
      : `${rawOffset.slice(0, 3)}:${rawOffset.slice(3)}`;
  const wholeSecMs = Date.parse(`${datePart}T${timePart}${normalizedOffset}`);
  if (Number.isNaN(wholeSecMs)) return null;
  const utcBase = new Date(wholeSecMs).toISOString().slice(0, 19); // YYYY-MM-DDTHH:mm:ss
  // Preserve Postgres microsecond precision (up to 6 digits); keep ms (3 digits) for JS ISO compatibility.
  const trimmedFrac = rawFrac ? rawFrac.slice(0, 6).replace(/0+$/, "") : "";
  const frac = trimmedFrac.length > 3 ? trimmedFrac : trimmedFrac.padEnd(3, "0");
  return `${utcBase}.${frac}Z`;
}

export function parseCampaignsLimit(raw: unknown): {
  limit: number;
  isDefaultLimit: boolean;
} {
  if (raw === undefined || raw === null || raw === "") {
    return { limit: DEFAULT_CAMPAIGNS_PAGE_SIZE, isDefaultLimit: true };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return { limit: DEFAULT_CAMPAIGNS_PAGE_SIZE, isDefaultLimit: true };
  }
  const limit = Math.min(MAX_CAMPAIGNS_PAGE_SIZE, Math.max(1, Math.floor(parsed)));
  return {
    limit,
    isDefaultLimit: limit === DEFAULT_CAMPAIGNS_PAGE_SIZE,
  };
}

function validateKeysetPoint(raw: unknown): CampaignKeysetPoint | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawTs = typeof obj.ts === "string" ? obj.ts.trim() : "";
  const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!rawTs || !rawId) return null;
  const normalizedTs = normalizeIsoTimestampPreservingPrecision(rawTs);
  if (!normalizedTs) return null;
  if (!SAFE_CURSOR_ID_RE.test(rawId)) return null;
  return {
    ts: normalizedTs,
    id: rawId,
  };
}

export function encodeCampaignsCursor(cursor: {
  active?: CampaignKeysetPoint | null;
  queue?: CampaignKeysetPoint | null;
}): string | null {
  const active = validateKeysetPoint(cursor.active ?? null);
  const queue = validateKeysetPoint(cursor.queue ?? null);
  if (!active && !queue) return null;
  const payload: DecodedCampaignsCursor = { v: 1, active, queue };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeCampaignsCursor(
  rawCursor: unknown
): { ok: true; cursor: DecodedCampaignsCursor | null } | { ok: false; error: string } {
  if (rawCursor === undefined || rawCursor === null || rawCursor === "") {
    return { ok: true, cursor: null };
  }
  if (typeof rawCursor !== "string") {
    return { ok: false, error: "Invalid cursor" };
  }
  const trimmed = rawCursor.trim();
  if (!trimmed) {
    return { ok: true, cursor: null };
  }
  if (trimmed.length > 512) {
    return { ok: false, error: "Invalid cursor" };
  }
  try {
    const json = Buffer.from(trimmed, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1) {
      return { ok: false, error: "Invalid cursor" };
    }
    const hasActiveProp = "active" in parsed && parsed.active !== null && parsed.active !== undefined;
    const hasQueueProp = "queue" in parsed && parsed.queue !== null && parsed.queue !== undefined;
    const active = hasActiveProp ? validateKeysetPoint(parsed.active) : null;
    const queue = hasQueueProp ? validateKeysetPoint(parsed.queue) : null;
    if ((hasActiveProp && !active) || (hasQueueProp && !queue)) {
      return { ok: false, error: "Invalid cursor" };
    }
    if (!active && !queue) {
      return { ok: false, error: "Invalid cursor" };
    }
    return { ok: true, cursor: { v: 1, active, queue } };
  } catch {
    return { ok: false, error: "Invalid cursor" };
  }
}

export function buildCampaignKeysetOrFilter(point: CampaignKeysetPoint): string {
  return `created_at.lt.${point.ts},and(created_at.eq.${point.ts},id.lt.${point.id})`;
}

export function extractCampaignKeysetPoint(
  row: Record<string, unknown> | null | undefined
): CampaignKeysetPoint | null {
  if (!row) return null;
  const rawTs = row.created_at;
  const rawId = row.id;
  if (typeof rawTs !== "string" || !rawTs.trim() || !rawId) return null;
  return validateKeysetPoint({ ts: rawTs, id: String(rawId) });
}
