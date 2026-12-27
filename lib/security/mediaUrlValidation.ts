import { isSafeStorageObjectPath, resolveR2PublicBaseUrl } from "@/lib/utils/cdnUrl";

const BLOCKED_SCHEMES = ["javascript:", "data:", "vbscript:", "file:", "blob:"];
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_TRUSTED_HOSTS = ["paayh.com", "www.paayh.com", "cdn.paayh.com"];
const ALLOWED_PROXY_PREFIXES = ["/cdn/storage/", "/api/media/"];

function normalizeHostname(hostname: string): string {
  return String(hostname || "")
    .toLowerCase()
    .trim()
    .replace(/^\[+|\]+$/g, "")
    .replace(/\.+$/, "");
}

/**
 * Returns true for loopback, private RFC1918/RFC4193/link-local/CGNAT ranges,
 * internal DNS suffixes, and ANY IPv4/IPv6 literal (including decimal, hex, octal,
 * and shorthand forms such as `127.1`, `2130706433`, or `0x7f000001`).
 */
export function isPrivateOrIpLiteralHostname(hostname: string): boolean {
  const h = normalizeHostname(hostname);
  if (!h) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  // Any IPv6 literal (contains colon)
  if (h.includes(":")) return true;
  // Standard dotted IPv4 literal
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  // Shorthand numeric, hex, or octal IPv4 forms (e.g. 2130706433, 0x7f000001, 127.1, 0177.0.0.1)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  const labels = h.split(".");
  if (labels.length > 0 && labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/i.test(lbl))) {
    return true;
  }
  return false;
}

function parseUrlHost(rawBase: string | undefined): string | null {
  const clean = String(rawBase || "").trim();
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:") return null;
    const host = normalizeHostname(parsed.hostname);
    if (!host || isPrivateOrIpLiteralHostname(host)) return null;
    return host;
  } catch {
    return null;
  }
}

export function getTrustedMediaHostConfig(): {
  supabaseHosts: Set<string>;
  cdnHosts: Set<string>;
} {
  const supabaseHosts = new Set<string>();
  const cdnHosts = new Set<string>();

  for (const rawSupabase of [process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_URL]) {
    const host = parseUrlHost(rawSupabase);
    if (host) supabaseHosts.add(host);
  }

  for (const rawCdn of [
    resolveR2PublicBaseUrl(),
    process.env.NEXT_STORAGE_CDN_URL,
    process.env.NEXT_PUBLIC_STORAGE_CDN_URL,
  ]) {
    const host = parseUrlHost(rawCdn);
    if (host) cdnHosts.add(host);
  }

  for (const rawList of [
    process.env.ALLOWED_MEDIA_CDN_HOSTS,
    process.env.NEXT_PUBLIC_CDN_HOSTS,
  ]) {
    if (!rawList) continue;
    for (const item of rawList.split(",")) {
      const candidate = item.includes("://") ? parseUrlHost(item) : normalizeHostname(item);
      if (candidate && !isPrivateOrIpLiteralHostname(candidate) && candidate.includes(".")) {
        cdnHosts.add(candidate);
      }
    }
  }

  for (const host of DEFAULT_TRUSTED_HOSTS) {
    cdnHosts.add(host);
  }

  return { supabaseHosts, cdnHosts };
}

function isTrustedFirstPartySubdomain(host: string): boolean {
  return host === "paayh.com" || host.endsWith(".paayh.com");
}

export interface MediaUrlValidationResult {
  valid: boolean;
  sanitized: string | null;
  error?: string;
}

/**
 * Strict SSRF-safe validator for campaign/highlight media & HLS URLs.
 * - Allows safe relative app proxy paths (`/cdn/storage/...`, `/api/media/...`).
 * - For absolute URLs, allows ONLY `https:` pointing to the configured Supabase
 *   Storage host (`/storage/v1/...`) or explicitly allowlisted CDN / first-party hosts.
 * - Blocks `http:`, `javascript:`, `data:`, `localhost`, private CIDRs, ALL IP literals
 *   (decimal/hex/octal/IPv4/IPv6), credentials, traversal, and arbitrary external domains.
 */
export function validateTrustedMediaUrl(rawUrl: unknown): MediaUrlValidationResult {
  if (rawUrl === null || rawUrl === undefined) {
    return { valid: true, sanitized: null };
  }
  if (typeof rawUrl !== "string") {
    return { valid: false, sanitized: null, error: "Invalid media URL." };
  }
  const str = rawUrl.trim();
  if (!str) {
    return { valid: true, sanitized: null };
  }
  if (str.length > 2048) {
    return { valid: false, sanitized: null, error: "Media URL exceeds maximum length." };
  }
  if (CONTROL_CHAR_RE.test(str) || str.includes("\\") || str.startsWith("/\\") || str.startsWith("\\/")) {
    return { valid: false, sanitized: null, error: "Unsafe media URL format is not allowed." };
  }
  const lower = str.toLowerCase();
  if (BLOCKED_SCHEMES.some((s) => lower.startsWith(s))) {
    return { valid: false, sanitized: null, error: "Unsafe URL scheme is not allowed." };
  }

  if (str.startsWith("/") && !str.startsWith("//")) {
    const withoutQuery = str.split("?")[0].split("#")[0];
    const matchedPrefix = ALLOWED_PROXY_PREFIXES.find((p) => withoutQuery.startsWith(p));
    if (!matchedPrefix) {
      return { valid: false, sanitized: null, error: "Untrusted relative media path." };
    }
    const remainder = withoutQuery.slice(matchedPrefix.length);
    if (!isSafeStorageObjectPath(remainder)) {
      return { valid: false, sanitized: null, error: "Unsafe media storage path." };
    }
    return { valid: true, sanitized: str };
  }

  let parsed: URL;
  try {
    parsed = new URL(str);
  } catch {
    return { valid: false, sanitized: null, error: "Invalid media URL format." };
  }

  if (parsed.protocol !== "https:") {
    return { valid: false, sanitized: null, error: "Only secure HTTPS media URLs are permitted." };
  }
  if (parsed.port && parsed.port !== "443") {
    return { valid: false, sanitized: null, error: "Non-standard media URL ports are not permitted." };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, sanitized: null, error: "Embedded URL credentials are not permitted." };
  }

  const host = normalizeHostname(parsed.hostname);
  if (!host || isPrivateOrIpLiteralHostname(host)) {
    return {
      valid: false,
      sanitized: null,
      error: "Private, local, or IP-literal media URLs are not permitted.",
    };
  }

  const { supabaseHosts, cdnHosts } = getTrustedMediaHostConfig();
  if (supabaseHosts.has(host)) {
    if (!parsed.pathname.startsWith("/storage/v1/")) {
      return { valid: false, sanitized: null, error: "Only Supabase Storage paths are permitted." };
    }
    const storageRemainder = parsed.pathname.slice("/storage/v1/".length);
    if (!isSafeStorageObjectPath(storageRemainder)) {
      return { valid: false, sanitized: null, error: "Unsafe Supabase Storage path." };
    }
    return { valid: true, sanitized: parsed.toString() };
  }

  if (cdnHosts.has(host) || isTrustedFirstPartySubdomain(host)) {
    return { valid: true, sanitized: parsed.toString() };
  }

  return {
    valid: false,
    sanitized: null,
    error: "Media URL host is not an allowlisted storage or CDN domain.",
  };
}

/**
 * Validates a comma-separated list of media URLs with `validateTrustedMediaUrl`.
 */
export function validateTrustedMediaUrlList(rawList: unknown): MediaUrlValidationResult {
  if (rawList === null || rawList === undefined) {
    return { valid: true, sanitized: null };
  }
  if (typeof rawList !== "string") {
    return { valid: false, sanitized: null, error: "Invalid media URL list." };
  }
  const trimmed = rawList.trim();
  if (!trimmed) {
    return { valid: true, sanitized: null };
  }
  const parts = trimmed.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) {
    return { valid: true, sanitized: null };
  }
  const sanitizedParts: string[] = [];
  for (const part of parts) {
    const res = validateTrustedMediaUrl(part);
    if (!res.valid) return res;
    if (res.sanitized) sanitizedParts.push(res.sanitized);
  }
  return { valid: true, sanitized: sanitizedParts.join(",") };
}
