/**
 * Client-side sessionStorage key scoping for Highlights caches.
 * Strictly isolates `sidebar` (Newsdisplay) vs `feed` (useFeedHighlights)
 * AND isolates per normalized viewer email hash so accounts never share cached highlights.
 */

export type HighlightCacheSurface = "sidebar" | "feed";

export const HIGHLIGHTS_CACHE_LEGACY_KEY = "paayh_highlights_cache";
export const HIGHLIGHTS_CACHE_KEY_PREFIX = "paayh_highlights_cache:";

/**
 * Deterministic, synchronous dual 32-bit FNV-1a hex hash so raw PII emails
 * are not exposed inside sessionStorage key names while remaining collision-resistant.
 */
export function hashHighlightViewerEmail(email?: string | null): string {
  const normalized = String(email || "").toLowerCase().trim();
  if (!normalized) return "anon";
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const p2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `${p1}${p2}`;
}

export function getHighlightsClientCacheKey(
  surface: HighlightCacheSurface,
  viewerEmail?: string | null
): string {
  const safeSurface: HighlightCacheSurface = surface === "feed" ? "feed" : "sidebar";
  const scope = hashHighlightViewerEmail(viewerEmail);
  return `${HIGHLIGHTS_CACHE_KEY_PREFIX}${safeSurface}:${scope}`;
}

/**
 * Removes all legacy and scoped `paayh_highlights_cache*` entries from sessionStorage.
 * If `viewerEmail` is omitted, clears every highlight cache key (safe on logout/account switch).
 */
export function clearHighlightsClientCache(viewerEmail?: string | null): void {
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    if (viewerEmail) {
      const targetSuffix = `:${hashHighlightViewerEmail(viewerEmail)}`;
      const toRemove: string[] = [HIGHLIGHTS_CACHE_LEGACY_KEY];
      for (let i = 0; i < window.sessionStorage.length; i++) {
        const k = window.sessionStorage.key(i);
        if (!k) continue;
        if (k.startsWith(HIGHLIGHTS_CACHE_KEY_PREFIX) && k.endsWith(targetSuffix)) {
          toRemove.push(k);
        }
      }
      toRemove.forEach((k) => window.sessionStorage.removeItem(k));
      return;
    }

    const toRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i++) {
      const k = window.sessionStorage.key(i);
      if (!k) continue;
      if (k === HIGHLIGHTS_CACHE_LEGACY_KEY || k.startsWith(HIGHLIGHTS_CACHE_KEY_PREFIX)) {
        toRemove.push(k);
      }
    }
    toRemove.forEach((k) => window.sessionStorage.removeItem(k));
  } catch {
    // Ignore storage access errors in private/restricted browsers
  }
}
