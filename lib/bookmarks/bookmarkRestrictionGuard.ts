import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";

export interface BookmarkRestrictionStatus {
  restricted: boolean;
  permanent: boolean;
  restrictedUntil: string | null;
  reason: string | null;
  message?: string;
  unavailable?: boolean;
}

export const BOOKMARK_RESTRICT_KEY_PREFIX = "bookmark:restrict:";

const L1_RESTRICT_MAX_ENTRIES = 5000;
const L1_RESTRICT_TTL_MS = 30 * 1000;
const REDIS_RESTRICT_TTL_SEC = 300;

const UNRESTRICTED_STATUS: BookmarkRestrictionStatus = {
  restricted: false,
  permanent: false,
  restrictedUntil: null,
  reason: null,
};

interface L1RestrictionEntry {
  status: BookmarkRestrictionStatus;
  expiresAtMs: number;
}

const l1RestrictionCache = new Map<string, L1RestrictionEntry>();

function normalizeEmailKey(emailLower: string): string {
  return String(emailLower || "").toLowerCase().trim();
}

function buildRestrictionMessage(
  permanent: boolean,
  restrictedUntil: string | null,
  reason: string | null
): string {
  const base = permanent
    ? "Your bookmark privileges have been permanently restricted."
    : restrictedUntil
      ? `Your bookmark privileges are temporarily restricted until ${restrictedUntil}.`
      : "Your bookmark privileges are temporarily restricted.";
  return reason ? `${base} Reason: ${reason}` : base;
}

function normalizeRestrictionStatus(
  raw: Partial<BookmarkRestrictionStatus> | null | undefined
): { status: BookmarkRestrictionStatus; wasExpired: boolean } {
  if (!raw || typeof raw !== "object") {
    return { status: { ...UNRESTRICTED_STATUS }, wasExpired: false };
  }

  const permanent = Boolean(raw.permanent);
  const reason =
    typeof raw.reason === "string" && raw.reason.trim() ? raw.reason.trim() : null;
  const rawUntil =
    typeof raw.restrictedUntil === "string" && raw.restrictedUntil.trim()
      ? raw.restrictedUntil.trim()
      : null;

  if (permanent) {
    const restrictedUntil = rawUntil || "2099-12-31T23:59:59Z";
    return {
      status: {
        restricted: true,
        permanent: true,
        restrictedUntil,
        reason,
        message: raw.message || buildRestrictionMessage(true, restrictedUntil, reason),
      },
      wasExpired: false,
    };
  }

  if (rawUntil) {
    const untilMs = Date.parse(rawUntil);
    if (Number.isFinite(untilMs)) {
      if (untilMs > Date.now()) {
        return {
          status: {
            restricted: true,
            permanent: false,
            restrictedUntil: rawUntil,
            reason,
            message: raw.message || buildRestrictionMessage(false, rawUntil, reason),
          },
          wasExpired: false,
        };
      }
      return {
        status: { ...UNRESTRICTED_STATUS },
        wasExpired: Boolean(raw.restricted),
      };
    }
  }

  return {
    status: { ...UNRESTRICTED_STATUS },
    wasExpired: Boolean(raw.restricted),
  };
}

function setL1Restriction(emailKey: string, status: BookmarkRestrictionStatus): void {
  if (!emailKey) return;
  if (l1RestrictionCache.has(emailKey)) {
    l1RestrictionCache.delete(emailKey);
  } else if (l1RestrictionCache.size >= L1_RESTRICT_MAX_ENTRIES) {
    const oldestKey = l1RestrictionCache.keys().next().value;
    if (oldestKey !== undefined) {
      l1RestrictionCache.delete(oldestKey);
    }
  }
  l1RestrictionCache.set(emailKey, {
    status,
    expiresAtMs: Date.now() + L1_RESTRICT_TTL_MS,
  });
}

function getL1Restriction(emailKey: string): {
  hit: BookmarkRestrictionStatus | null;
  expiredRestriction: boolean;
} {
  const entry = l1RestrictionCache.get(emailKey);
  if (!entry) return { hit: null, expiredRestriction: false };

  if (Date.now() >= entry.expiresAtMs) {
    l1RestrictionCache.delete(emailKey);
    return { hit: null, expiredRestriction: false };
  }

  const { status, wasExpired } = normalizeRestrictionStatus(entry.status);
  if (wasExpired) {
    l1RestrictionCache.delete(emailKey);
    return { hit: status, expiredRestriction: true };
  }

  // Refresh LRU order
  l1RestrictionCache.delete(emailKey);
  l1RestrictionCache.set(emailKey, entry);
  return { hit: status, expiredRestriction: false };
}

/**
 * Checks whether a user is currently restricted from bookmarking or sending bookmark messages.
 * Uses a bounded L1 cache (5,000 / 30s), Redis (300s), and supabaseReadOnly fallback,
 * auto-ignoring expired temporary restrictions and failing open on missing columns in mocks.
 */
export async function getBookmarkRestrictionStatus(
  emailLower: string
): Promise<BookmarkRestrictionStatus> {
  const emailKey = normalizeEmailKey(emailLower);
  if (!emailKey) return { ...UNRESTRICTED_STATUS };

  const l1 = getL1Restriction(emailKey);
  if (l1.expiredRestriction) {
    if (isRedisReady()) {
      await redisConnection.del(`${BOOKMARK_RESTRICT_KEY_PREFIX}${emailKey}`).catch(() => {});
    }
    setL1Restriction(emailKey, { ...UNRESTRICTED_STATUS });
    return { ...UNRESTRICTED_STATUS };
  }
  if (l1.hit) {
    return l1.hit;
  }

  const redisKey = `${BOOKMARK_RESTRICT_KEY_PREFIX}${emailKey}`;
  if (isRedisReady()) {
    try {
      const cachedRaw = await redisConnection.get(redisKey);
      if (typeof cachedRaw === "string" && cachedRaw) {
        const parsed = JSON.parse(cachedRaw) as Partial<BookmarkRestrictionStatus>;
        const { status, wasExpired } = normalizeRestrictionStatus(parsed);
        if (wasExpired) {
          await redisConnection.del(redisKey).catch(() => {});
        }
        setL1Restriction(emailKey, status);
        return status;
      }
    } catch {}
  }

  try {
    if (!supabaseReadOnly || typeof supabaseReadOnly.from !== "function") {
      if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
        return {
          restricted: true,
          permanent: false,
          restrictedUntil: null,
          unavailable: true,
          reason: "Bookmark access temporarily unavailable while verifying account status.",
          message: "Bookmark access temporarily unavailable. Please try again in a moment.",
        };
      }
      return { ...UNRESTRICTED_STATUS };
    }

    const res = await supabaseReadOnly
      .from("users")
      .select("bookmark_perm_banned, bookmark_restricted_until, bookmark_restriction_reason")
      .eq("email", emailKey)
      .maybeSingle();

    if (res?.error) {
      if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
        return {
          restricted: true,
          permanent: false,
          restrictedUntil: null,
          unavailable: true,
          reason: "Bookmark access temporarily unavailable while verifying account status.",
          message: "Bookmark access temporarily unavailable. Please try again in a moment.",
        };
      }
      return { ...UNRESTRICTED_STATUS };
    }

    const row = (res?.data as Record<string, any> | null) ?? null;
    const { status } = normalizeRestrictionStatus(
      row
        ? {
            restricted: Boolean(row.bookmark_perm_banned) || Boolean(row.bookmark_restricted_until),
            permanent: Boolean(row.bookmark_perm_banned),
            restrictedUntil:
              typeof row.bookmark_restricted_until === "string"
                ? row.bookmark_restricted_until
                : null,
            reason:
              typeof row.bookmark_restriction_reason === "string"
                ? row.bookmark_restriction_reason
                : null,
          }
        : null
    );

    setL1Restriction(emailKey, status);
    if (isRedisReady()) {
      await redisConnection
        .set(redisKey, JSON.stringify(status), "EX", REDIS_RESTRICT_TTL_SEC)
        .catch(() => {});
    }
    return status;
  } catch {
    return {
      restricted: true,
      permanent: false,
      restrictedUntil: null,
      unavailable: true,
      reason: "Bookmark access temporarily unavailable while verifying account status.",
      message: "Bookmark access temporarily unavailable. Please try again in a moment.",
    };
  }
}

/**
 * Writes a normalized bookmark restriction status into L1 and Redis caches.
 */
export async function setBookmarkRestrictionCache(
  emailLower: string,
  status: BookmarkRestrictionStatus
): Promise<void> {
  const emailKey = normalizeEmailKey(emailLower);
  if (!emailKey) return;

  const { status: normalized } = normalizeRestrictionStatus(status);
  setL1Restriction(emailKey, normalized);

  if (isRedisReady()) {
    await redisConnection
      .set(
        `${BOOKMARK_RESTRICT_KEY_PREFIX}${emailKey}`,
        JSON.stringify(normalized),
        "EX",
        REDIS_RESTRICT_TTL_SEC
      )
      .catch(() => {});
  }
}

/**
 * Invalidates L1 and Redis bookmark restriction caches for a user.
 */
export async function invalidateBookmarkRestrictionCache(emailLower: string): Promise<void> {
  const emailKey = normalizeEmailKey(emailLower);
  if (!emailKey) return;

  l1RestrictionCache.delete(emailKey);
  if (isRedisReady()) {
    await redisConnection.del(`${BOOKMARK_RESTRICT_KEY_PREFIX}${emailKey}`).catch(() => {});
  }
}

/**
 * Clears L1 bookmark restriction cache (for unit tests).
 */
export function resetBookmarkRestrictionL1ForTest(): void {
  l1RestrictionCache.clear();
}
