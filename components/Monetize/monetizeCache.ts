export interface MonetizeCacheState {
  hasCached: boolean;
  isMonetized?: boolean;
  hasCancelled?: boolean;
  clicksCount?: number;
  clicksRemaining?: number;
  atwTier?: string;
  attentionScore?: number;
  holdingCap?: number | null;
}

export interface MonetizeCachePayload {
  hasCancelled: boolean;
  isMonetized: boolean;
  clicksCount: number;
  clicksRemaining: number;
  atwTier: string;
  attentionScore: number;
  daysInactive: number;
}

const MONETIZE_CACHE_KEY = "paayh_monetize_cache_v2";

export function readInitialMonetizeCache(email?: string | null): MonetizeCacheState {
  if (typeof window !== "undefined") {
    try {
      const cached =
        localStorage.getItem(MONETIZE_CACHE_KEY) ||
        sessionStorage.getItem(MONETIZE_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (!parsed.email || !email || parsed.email === email.toLowerCase()) {
          return {
            hasCached: true,
            isMonetized:
              typeof parsed.isMonetized === "boolean" ? parsed.isMonetized : undefined,
            hasCancelled: Boolean(parsed.hasCancelled),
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
  if (!email) return;
  try {
    const serialized = JSON.stringify({
      email: email.toLowerCase(),
      ...payload,
    });
    localStorage.setItem(MONETIZE_CACHE_KEY, serialized);
    sessionStorage.setItem(MONETIZE_CACHE_KEY, serialized);
  } catch {}
}
