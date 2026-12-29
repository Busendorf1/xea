const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
const PG_SPACE_TS_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/;
const PG_SHORT_TZ_RE = /([+-]\d{2})$/;

function normalizeTimestampString(raw: string): string {
  return raw.replace(PG_SPACE_TS_RE, "$1T$2").replace(PG_SHORT_TZ_RE, "$1:00");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isValidLocalDatetimeParts(match: RegExpMatchArray): boolean {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return false;
  const d = new Date(year, month - 1, day, hour, minute, 0, 0);
  return (
    d.getFullYear() === year &&
    d.getMonth() === month - 1 &&
    d.getDate() === day &&
    d.getHours() === hour &&
    d.getMinutes() === minute
  );
}

/**
 * Formats an ISO timestamp (or existing `YYYY-MM-DDTHH:mm` value) for an
 * `<input type="datetime-local" />` control in the user's local timezone.
 */
export function isoToDatetimeLocal(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = String(value).trim();
  if (!raw) return "";
  const localMatch = raw.match(LOCAL_DATETIME_RE);
  if (localMatch) return isValidLocalDatetimeParts(localMatch) ? raw : "";
  const parsed = new Date(normalizeTimestampString(raw));
  if (Number.isNaN(parsed.getTime())) return "";
  const year = String(parsed.getFullYear()).padStart(4, "0");
  const month = pad2(parsed.getMonth() + 1);
  const day = pad2(parsed.getDate());
  const hours = pad2(parsed.getHours());
  const minutes = pad2(parsed.getMinutes());
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

export function parseScheduleInputToIso(
  value: unknown,
  label: string
): { ok: true; iso: string | null } | { ok: false; error: string } {
  if (value === null || value === undefined) return { ok: true, iso: null };
  const raw = String(value).trim();
  if (!raw) return { ok: true, iso: null };
  const localMatch = raw.match(LOCAL_DATETIME_RE);
  if (localMatch && !isValidLocalDatetimeParts(localMatch)) {
    return { ok: false, error: `${label} must be a valid calendar date and time.` };
  }
  const normalized = normalizeTimestampString(raw);
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) {
    return { ok: false, error: `${label} must be a valid date and time.` };
  }
  return { ok: true, iso: new Date(ms).toISOString() };
}

/**
 * Validates optional scheduled start/end values and normalizes them to UTC ISO strings.
 */
export function validateScheduleRange(
  rawStart: unknown,
  rawEnd: unknown
):
  | { ok: true; startIso: string | null; endIso: string | null }
  | { ok: false; error: string } {
  const startRes = parseScheduleInputToIso(rawStart, "Scheduled start time");
  if (!startRes.ok) return startRes;
  const endRes = parseScheduleInputToIso(rawEnd, "Scheduled end time");
  if (!endRes.ok) return endRes;
  if (
    startRes.iso &&
    endRes.iso &&
    Date.parse(endRes.iso) <= Date.parse(startRes.iso)
  ) {
    return {
      ok: false,
      error: "Scheduled end time must be after scheduled start time.",
    };
  }
  return { ok: true, startIso: startRes.iso, endIso: endRes.iso };
}
