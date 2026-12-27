import {
  getMonetizeCacheKey,
  removeLegacyMonetizeCacheKeys,
} from "@/lib/utils/scopedClientStorage";

export interface MonetizeCacheState {
  hasCached: boolean;
  isMonetized?: boolean;
  hasCancelled?: boolean;
  monetizationDisabled?: boolean;
  clicksCount?: number;
  clicksRemaining?: number;
  atwTier?: string;
  attentionScore?: number;
  holdingCap?: number | null;
}

export interface MonetizeCachePayload {
  hasCancelled: boolean;
  monetizationDisabled?: boolean;
  isMonetized: boolean;
  clicksCount: number;
  clicksRemaining: number;
  atwTier: string;
  attentionScore: number;
  daysInactive: number;
}

export function readInitialMonetizeCache(email?: string | null): MonetizeCacheState {
  if (typeof window !== "undefined") {
    try {
      removeLegacyMonetizeCacheKeys();
      const normalizedEmail = email ? email.toLowerCase().trim() : "";
      if (!normalizedEmail) return { hasCached: false };
      const cacheKey = getMonetizeCacheKey(normalizedEmail);
      const cached =
        localStorage.getItem(cacheKey) ||
        sessionStorage.getItem(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed.email && String(parsed.email).toLowerCase().trim() === normalizedEmail) {
          return {
            hasCached: true,
            isMonetized:
              typeof parsed.isMonetized === "boolean" ? parsed.isMonetized : undefined,
            hasCancelled: Boolean(parsed.hasCancelled),
            monetizationDisabled: Boolean(
              parsed.monetizationDisabled ?? parsed.monetization_disabled
            ),
            clicksCount:
              typeof parsed.clicksCount === "number" ? parsed.clicksCount : undefined,
            clicksRemaining:
              typeof parsed.clicksRemaining === "number"
                ? parsed.clicksRemaining
                : undefined,
            atwTier: parsed.atwTier || undefined,
            attentionScore:
              typeof parsed.attentionScore === "number"
                ? parsed.attentionScore
                : undefined,
            holdingCap:
              typeof parsed.holdingCap === "number" || parsed.holdingCap === null
                ? parsed.holdingCap
                : undefined,
          };
        }
      }
    } catch {}
  }
  return { hasCached: false };
}

export function writeMonetizeCache(
  email: string | null | undefined,
  payload: MonetizeCachePayload
): void {
  const normalizedEmail = email ? email.toLowerCase().trim() : "";
  if (!normalizedEmail) return;
  try {
    removeLegacyMonetizeCacheKeys();
    const cacheKey = getMonetizeCacheKey(normalizedEmail);
    const serialized = JSON.stringify({
      email: normalizedEmail,
      ...payload,
    });
    localStorage.setItem(cacheKey, serialized);
    sessionStorage.setItem(cacheKey, serialized);
  } catch {}
}

export function mergeMonotonicMonetizeCacheEntry(
  email: string | null | undefined,
  incoming: {
    clicksCount: number;
    isMonetized?: boolean;
    atwTier?: string;
    clicksRemaining?: number;
    attentionScore?: number;
    hasCancelled?: boolean;
    monetizationDisabled?: boolean;
    forceDisabled?: boolean;
  }
): void {
  if (typeof window === "undefined") return;
  const normalizedEmail = email ? email.toLowerCase().trim() : "";
  if (!normalizedEmail) return;
  try {
    removeLegacyMonetizeCacheKeys();
    const cacheKey = getMonetizeCacheKey(normalizedEmail);
    const existing = localStorage.getItem(cacheKey) || sessionStorage.getItem(cacheKey);
    const parsed = existing ? JSON.parse(existing) : {};
    const sameUser =
      !parsed.email || String(parsed.email).toLowerCase().trim() === normalizedEmail;
    const monotonicClicks = sameUser
      ? Math.max(Number(parsed.clicksCount || 0), incoming.clicksCount)
      : incoming.clicksCount;
    const hasCancelled = sameUser
      ? Boolean(parsed.hasCancelled || incoming.hasCancelled)
      : Boolean(incoming.hasCancelled);
    const monetizationDisabled =
      incoming.monetizationDisabled === false && !incoming.forceDisabled
        ? false
        : sameUser
        ? Boolean(
            incoming.forceDisabled ||
              incoming.monetizationDisabled ||
              parsed.monetizationDisabled ||
              parsed.monetization_disabled
          )
        : Boolean(incoming.forceDisabled || incoming.monetizationDisabled);
    const updated = {
      ...(sameUser ? parsed : {}),
      email: normalizedEmail,
      clicksCount: monotonicClicks,
      ...(typeof incoming.clicksRemaining === "number"
        ? { clicksRemaining: incoming.clicksRemaining }
        : {}),
      ...(typeof incoming.attentionScore === "number"
        ? { attentionScore: incoming.attentionScore }
        : {}),
      hasCancelled,
      monetizationDisabled,
      isMonetized:
        hasCancelled || monetizationDisabled
          ? false
          : Boolean(incoming.isMonetized || (sameUser && parsed.isMonetized)),
      atwTier: incoming.atwTier || (sameUser ? parsed.atwTier : undefined),
    };
    const serialized = JSON.stringify(updated);
    localStorage.setItem(cacheKey, serialized);
    sessionStorage.setItem(cacheKey, serialized);
  } catch {}
}
