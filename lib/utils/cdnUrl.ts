/**
 * Utility to convert raw Supabase Storage URLs to high-speed CDN URLs.
 *
 * Cutover priority (100% backwards-compatible when optional env vars are unset):
 *   1. Cloudflare R2 CDN (`R2_PUBLIC_URL` on server / `NEXT_PUBLIC_R2_PUBLIC_URL` client-safe):
 *      zero-egress global edge delivery for validated repo storage buckets.
 *   2. Vercel Edge media proxy (`/api/media/...`): enabled only when `NEXT_ENABLE_MEDIA_PROXY=true`.
 *   3. Direct Supabase Storage CDN URL (default fallback).
 *
 * Security invariants (Rec #24 + Rec #32):
 *   - Strict `new URL(...)` origin & hostname checks (rejects spoofed subdomains & query embedding).
 *   - Rejects non-http(s) schemes (`blob:`, `data:`, `file:`, `about:`, `javascript:`).
 *   - Rejects plain and multi-encoded path traversal (`..`, `%2e%2e`, `\`, `\0`, `//`, `.`).
 *   - Never exposes R2 secrets to client bundles (only public CDN base URL is read).
 */

const SUPABASE_ORIGIN_STORAGE_PREFIX = "/storage/v1/object/public/";

/** Exact public storage buckets used by this repository (mirrors app/api/media/[...path]/route.ts). */
export const R2_PUBLIC_ALLOWED_BUCKETS: ReadonlySet<string> = new Set([
  "ad-media",
  "news",
  "avatars",
  "dp",
  "banners",
]);

function isNonRewritableScheme(url: string): boolean {
  const lower = url.toLowerCase();
  return (
    lower.startsWith("blob:") ||
    lower.startsWith("data:") ||
    lower.startsWith("file:") ||
    lower.startsWith("about:") ||
    lower.startsWith("javascript:")
  );
}

function isHlsPlaylistUrl(url: string): boolean {
  const clean = url.split("?")[0].split("#")[0].toLowerCase();
  return clean.endsWith(".m3u8");
}

function isAlreadyCdnPath(url: string): boolean {
  return url.startsWith("/api/media/") || url.startsWith("/cdn/storage/");
}

function joinWithBaseUrl(path: string, baseUrl?: string): string {
  return baseUrl ? `${baseUrl.replace(/\/+$/, "")}${path}` : path;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]";
}

/**
 * Validates and normalizes the configured Cloudflare R2 public CDN base URL.
 * Server runtime checks `R2_PUBLIC_URL` first, then `NEXT_PUBLIC_R2_PUBLIC_URL`.
 * Client bundles only ever receive `NEXT_PUBLIC_R2_PUBLIC_URL` (never credentials/secrets).
 */
export function resolveR2PublicBaseUrl(): string {
  const raw =
    (process.env.R2_PUBLIC_URL || "").trim() ||
    (process.env.NEXT_PUBLIC_R2_PUBLIC_URL || "").trim();
  if (!raw) return "";

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "";
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "";
  }
  if (
    parsed.protocol === "http:" &&
    process.env.NODE_ENV === "production" &&
    !process.env.VITEST &&
    !isLoopbackHost(parsed.hostname)
  ) {
    return "";
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return "";
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Guards against plain and multi-encoded path traversal, backslashes, ASCII control
 * characters (null bytes, CR/LF), empty path segments, and standalone `.` / `..` segments.
 */
export function isSafeStorageObjectPath(rawFilePath: string): boolean {
  if (!rawFilePath || typeof rawFilePath !== "string") return false;
  let current = rawFilePath;
  let stabilized = false;

  for (let i = 0; i < 3; i++) {
    if (
      current.includes("..") ||
      current.includes("\\") ||
      CONTROL_CHAR_RE.test(current) ||
      current.includes("//") ||
      current.startsWith("/")
    ) {
      return false;
    }
    const segments = current.split("/");
    if (segments.some((s) => !s || s === "." || s === "..")) {
      return false;
    }
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) {
        stabilized = true;
        break;
      }
      current = decoded;
    } catch {
      return false;
    }
  }

  if (
    current.includes("..") ||
    current.includes("\\") ||
    CONTROL_CHAR_RE.test(current) ||
    current.includes("//") ||
    current.startsWith("/")
  ) {
    return false;
  }
  if (!stabilized && /%(?:2e|2f|5c|00|0d|0a)/i.test(current)) {
    return false;
  }
  const finalSegments = current.split("/");
  return finalSegments.every((s) => s.length > 0 && s !== "." && s !== "..");
}

function isSupabaseStorageOrigin(parsed: URL): boolean {
  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().replace(/\/+$/, "");
  let supabaseOrigin = "";
  if (supabaseUrl) {
    try {
      supabaseOrigin = new URL(supabaseUrl).origin.toLowerCase();
    } catch {
      supabaseOrigin = "";
    }
  }

  // Only rewrite when the URL's actual origin matches Supabase (never via substring/query params)
  const isConfiguredSupabaseOrigin = Boolean(
    supabaseOrigin && parsed.origin.toLowerCase() === supabaseOrigin
  );
  const isGenericSupabaseHost = parsed.hostname.toLowerCase().endsWith(".supabase.co");
  return isConfiguredSupabaseOrigin || isGenericSupabaseHost;
}

export function toVercelCdnUrl(url?: string | null, baseUrl?: string): string {
  if (!url || typeof url !== "string") return "";

  const trimmed = url.trim();
  if (!trimmed) return "";

  // Never rewrite local blob/data or other non-http schemes
  if (isNonRewritableScheme(trimmed)) {
    return trimmed;
  }

  // Keep HLS playlists on their direct URL so relative segment paths resolve cleanly
  // and avoid extra proxy redirect hops or broken segments during partial R2 cutover.
  if (isHlsPlaylistUrl(trimmed)) {
    return isAlreadyCdnPath(trimmed) ? joinWithBaseUrl(trimmed, baseUrl) : trimmed;
  }

  // If already a relative CDN URL or Vercel CDN URL, return as-is (optionally prefixed with baseUrl)
  if (isAlreadyCdnPath(trimmed)) {
    return joinWithBaseUrl(trimmed, baseUrl);
  }

  const r2BaseUrl = resolveR2PublicBaseUrl();
  const useMediaProxy = process.env.NEXT_ENABLE_MEDIA_PROXY === "true";

  // By default (neither R2 nor /api/media proxy enabled), serve direct Supabase Storage CDN URL.
  if (!r2BaseUrl && !useMediaProxy) {
    return trimmed;
  }

  // Only rewrite http(s) URLs (leave arbitrary relative/non-http strings untouched)
  if (!/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }

  if (parsed.username || parsed.password) {
    return trimmed;
  }

  if (
    isSupabaseStorageOrigin(parsed) &&
    parsed.pathname.startsWith(SUPABASE_ORIGIN_STORAGE_PREFIX)
  ) {
    const rawPathOnly = parsed.pathname.slice(SUPABASE_ORIGIN_STORAGE_PREFIX.length);
    if (!rawPathOnly || !isSafeStorageObjectPath(rawPathOnly)) {
      return trimmed;
    }

    const storagePath = rawPathOnly + parsed.search + parsed.hash;

    // Prefer Cloudflare R2 CDN when configured (only for allowed repository storage buckets)
    if (r2BaseUrl) {
      const segments = rawPathOnly.split("/");
      const bucket = segments[0];
      if (segments.length >= 2 && R2_PUBLIC_ALLOWED_BUCKETS.has(bucket)) {
        return `${r2BaseUrl}/${storagePath}`;
      }
    }

    if (useMediaProxy) {
      return joinWithBaseUrl(`/api/media/${storagePath}`, baseUrl);
    }
  }

  return trimmed;
}

/**
 * Transforms a comma-separated list of media URLs (e.g., ad.ad_media) to Vercel CDN URLs.
 */
export function transformMediaUrlsToCdn(mediaList?: string | null, baseUrl?: string): string {
  if (!mediaList) return "";
  return mediaList
    .split(",")
    .map((item) => toVercelCdnUrl(item.trim(), baseUrl))
    .join(",");
}
