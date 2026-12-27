/**
 * Canonical helpers for advertiser free mutual targets (`mutual_targets`)
 * and separate paid vs mutual impression tracking.
 */

export const MAX_MUTUAL_TARGETS = 50;

function parseRawMutualEntries(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Fall through to Postgres array / CSV parsing
    }
  }
  // Support PostgreSQL array literal syntax e.g. "{a@b.com,\"c@d.com\"}" as well as CSV strings
  const unwrapped =
    trimmed.startsWith("{") && trimmed.endsWith("}")
      ? trimmed.slice(1, -1)
      : trimmed;
  if (!unwrapped.trim()) return [];
  return unwrapped
    .split(",")
    .map((entry) => entry.trim().replace(/^["']+|["']+$/g, ""));
}

/**
 * Normalizes a user's `mutuals` field (TEXT[], PG array literal, or comma-separated string) into a
 * deduplicated, lowercase, trimmed array capped at MAX_MUTUAL_TARGETS (50),
 * strictly excluding the advertiser's own email.
 */
export function normalizeMutualTargets(
  rawMutuals: unknown,
  ownerEmail?: string | null
): string[] {
  const ownerClean = String(ownerEmail || "").toLowerCase().trim();
  const list: unknown[] = parseRawMutualEntries(rawMutuals);

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const clean = String(entry ?? "").toLowerCase().trim();
    if (!clean || clean === ownerClean || seen.has(clean)) continue;
    seen.add(clean);
    deduped.push(clean);
    if (deduped.length >= MAX_MUTUAL_TARGETS) break;
  }
  return deduped;
}

/**
 * Returns true if `viewerEmail` is explicitly included in an ad's `mutual_targets`.
 */
export function isEmailInMutualTargets(
  mutualTargets: unknown,
  viewerEmail?: string | null
): boolean {
  const viewerClean = String(viewerEmail || "").toLowerCase().trim();
  if (!viewerClean) return false;
  return parseRawMutualEntries(mutualTargets).some(
    (entry) => String(entry ?? "").toLowerCase().trim() === viewerClean
  );
}

/**
 * Returns the canonical target count for free mutual impressions on an ad.
 */
export function getMutualTargetCount(ad: Record<string, any> | null | undefined): number {
  if (!ad || typeof ad !== "object") return 0;
  if (
    typeof ad.mutual_target_count === "number" &&
    Number.isFinite(ad.mutual_target_count) &&
    ad.mutual_target_count >= 0
  ) {
    return Math.min(MAX_MUTUAL_TARGETS, Math.floor(ad.mutual_target_count));
  }
  if (Array.isArray(ad.mutual_targets)) {
    return normalizeMutualTargets(ad.mutual_targets, ad.user_email).length;
  }
  return 0;
}
