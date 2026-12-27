/**
 * Helper utility to safely parse potential JSON strings or array values.
 * Ensures resilient, fail-safe array parsing across components and API routes.
 */
export function safeParseArray(value: unknown): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.map(String);
      }
      return [value];
    } catch {
      // If comma-separated or plain string fallback
      return value.includes(",") ? value.split(",").map((s) => s.trim()) : [value];
    }
  }
  return [];
}

function isValidMediaToken(value: string): boolean {
  const lower = value.toLowerCase();
  return value.length > 0 && lower !== "text" && lower !== "null" && lower !== "undefined";
}

/**
 * Parses `ad_media` values stored as either comma-separated URL strings,
 * legacy JSON array strings (e.g. `["https://...","https://..."]`), or string arrays.
 */
export function parseMediaUrls(raw: unknown, depth = 0): string[] {
  if (!raw || depth > 2) return [];
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string") continue;
      const expanded = parseMediaUrls(item, depth + 1);
      for (const u of expanded) {
        if (!out.includes(u)) out.push(u);
      }
    }
    return out;
  }
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!isValidMediaToken(trimmed)) return [];

  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => (typeof item === "string" ? item.trim() : ""))
          .filter(isValidMediaToken);
      }
    } catch {
      // Fall through to comma-separated parsing if malformed JSON
    }
  }

  return trimmed
    .split(",")
    .map((s) => s.trim())
    .filter(isValidMediaToken);
}
