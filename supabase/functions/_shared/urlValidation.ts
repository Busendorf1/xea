const BLOCKED_SCHEMES = ["javascript:", "data:", "vbscript:", "file:", "blob:"];
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DEFAULT_TRUSTED_MEDIA_HOSTS = ["paayh.com", "www.paayh.com", "cdn.paayh.com"];
const ALLOWED_PROXY_PREFIXES = ["/cdn/storage/", "/api/media/"];

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname
    .toLowerCase()
    .trim()
    .replace(/^\[+|\]+$/g, "")
    .replace(/\.+$/, "");
  if (!h) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h === "127.0.0.1" ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h === "::" ||
    h === "0:0:0:0:0:0:0:1" ||
    h === "0:0:0:0:0:0:0:0" ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  // IPv6 literals / mapped IPv4 / ULA / link-local
  if (
    h.includes(":") ||
    h.startsWith("::ffff:") ||
    /^f[cd][0-9a-f]{2}:/i.test(h) ||
    /^fe[89ab][0-9a-f]:/i.test(h)
  ) {
    return true;
  }
  // Loopback / unspecified / private / link-local / CGNAT IPv4 ranges
  if (
    /^127\./.test(h) ||
    /^0\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(h) ||
    /^169\.254\./.test(h) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)
  ) {
    return true;
  }
  // Decimal, hex, octal, or shorthand numeric IP literals (e.g. 2130706433, 0x7f000001, 127.1)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) {
    return true;
  }
  const labels = h.split(".");
  if (labels.length > 0 && labels.every((lbl) => /^(?:0x[0-9a-f]+|\d+)$/i.test(lbl))) {
    return true;
  }
  return false;
}

function parseAllowedHostEdge(rawBase: string | undefined): string | null {
  const clean = String(rawBase || "").trim();
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase().trim().replace(/^\[+|\]+$/g, "").replace(/\.+$/, "");
    if (!host || isPrivateOrLocalHostname(host)) return null;
    return host;
  } catch {
    return null;
  }
}

function isSafeRelativeStoragePathEdge(rawPath: string): boolean {
  if (!rawPath || CONTROL_CHAR_RE.test(rawPath) || rawPath.includes("\\") || rawPath.includes("//") || rawPath.startsWith("/")) {
    return false;
  }
  let current = rawPath;
  let stabilized = false;
  for (let i = 0; i < 3; i++) {
    if (current.includes("..") || current.includes("\\") || CONTROL_CHAR_RE.test(current) || current.includes("//") || current.startsWith("/")) {
      return false;
    }
    const segments = current.split("/");
    if (segments.some((s) => !s || s === "." || s === "..")) return false;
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
  return current.split("/").every((s) => s.length > 0 && s !== "." && s !== "..");
}

/**
 * Strict SSRF-safe media URL validator mirroring Web `lib/security/mediaUrlValidation.ts`.
 * Allows only `/cdn/storage/` & `/api/media/` safe paths, or `https:` URLs targeting
 * SUPABASE_URL (`/storage/v1/...`), R2/CDN allowlisted hosts, or `paayh.com` / `*.paayh.com`.
 */
export function validateTrustedMediaUrlEdge(rawUrl: unknown): {
  valid: boolean;
  sanitized: string | null;
  error?: string;
} {
  if (rawUrl === null || rawUrl === undefined) return { valid: true, sanitized: null };
  if (typeof rawUrl !== "string") return { valid: false, sanitized: null, error: "Invalid media URL." };
  const str = rawUrl.trim();
  if (!str) return { valid: true, sanitized: null };
  if (str.length > 2048) return { valid: false, sanitized: null, error: "Media URL exceeds maximum length." };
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
    if (!matchedPrefix) return { valid: false, sanitized: null, error: "Untrusted relative media path." };
    const remainder = withoutQuery.slice(matchedPrefix.length);
    if (!isSafeRelativeStoragePathEdge(remainder)) {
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
  const host = parsed.hostname.toLowerCase().trim().replace(/^\[+|\]+$/g, "").replace(/\.+$/, "");
  if (!host || isPrivateOrLocalHostname(host)) {
    return { valid: false, sanitized: null, error: "Private, local, or IP-literal media URLs are not permitted." };
  }
  const supabaseHosts = new Set<string>();
  for (const envKey of ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"]) {
    const h = parseAllowedHostEdge(Deno.env.get(envKey));
    if (h) supabaseHosts.add(h);
  }
  if (supabaseHosts.has(host)) {
    if (!parsed.pathname.startsWith("/storage/v1/")) {
      return { valid: false, sanitized: null, error: "Only Supabase Storage paths are permitted." };
    }
    const storageRemainder = parsed.pathname.slice("/storage/v1/".length);
    if (!isSafeRelativeStoragePathEdge(storageRemainder)) {
      return { valid: false, sanitized: null, error: "Unsafe Supabase Storage path." };
    }
    return { valid: true, sanitized: parsed.toString() };
  }
  const cdnHosts = new Set<string>(DEFAULT_TRUSTED_MEDIA_HOSTS);
  for (const envKey of [
    "R2_PUBLIC_URL",
    "NEXT_PUBLIC_R2_PUBLIC_URL",
    "NEXT_STORAGE_CDN_URL",
    "NEXT_PUBLIC_STORAGE_CDN_URL",
  ]) {
    const h = parseAllowedHostEdge(Deno.env.get(envKey));
    if (h) cdnHosts.add(h);
  }
  for (const listKey of ["ALLOWED_MEDIA_CDN_HOSTS", "NEXT_PUBLIC_CDN_HOSTS"]) {
    const extraHosts = (Deno.env.get(listKey) || "").split(",");
    for (const raw of extraHosts) {
      const c = raw.includes("://")
        ? parseAllowedHostEdge(raw)
        : raw.toLowerCase().trim().replace(/^\[+|\]+$/g, "").replace(/\.+$/, "");
      if (c && !isPrivateOrLocalHostname(c) && c.includes(".")) cdnHosts.add(c);
    }
  }
  if (cdnHosts.has(host) || host === "paayh.com" || host.endsWith(".paayh.com")) {
    return { valid: true, sanitized: parsed.toString() };
  }
  return { valid: false, sanitized: null, error: "Media URL host is not an allowlisted storage or CDN domain." };
}

/**
 * Validates external HTTPS URLs (and optionally relative storage paths starting with `/`).
 * Blocks javascript:, data:, vbscript:, non-HTTPS URLs, and loopback/private network SSRF hosts.
 */
export function validateSafeUrl(
  rawUrl: unknown,
  options: { allowRelativePath?: boolean; maxLength?: number } = {},
): { valid: boolean; sanitized: string | null; error?: string } {
  if (rawUrl === null || rawUrl === undefined) {
    return { valid: true, sanitized: null };
  }
  const str = String(rawUrl).trim();
  if (!str) {
    return { valid: true, sanitized: null };
  }
  const maxLength = options.maxLength ?? 2048;
  if (str.length > maxLength) {
    return {
      valid: false,
      sanitized: null,
      error: `URL exceeds maximum length of ${maxLength} characters.`,
    };
  }

  const lower = str.toLowerCase();
  for (const scheme of BLOCKED_SCHEMES) {
    if (lower.startsWith(scheme)) {
      return {
        valid: false,
        sanitized: null,
        error: "Unsafe URL scheme is not allowed.",
      };
    }
  }

  if (str.includes("\\") || str.startsWith("/\\") || str.startsWith("\\/")) {
    return {
      valid: false,
      sanitized: null,
      error: "Unsafe URL format is not allowed.",
    };
  }

  if (options.allowRelativePath && str.startsWith("/") && !str.startsWith("//")) {
    return { valid: true, sanitized: str };
  }

  try {
    const parsed = new URL(str);
    if (parsed.protocol !== "https:") {
      return {
        valid: false,
        sanitized: null,
        error: "Only secure HTTPS URLs are permitted.",
      };
    }
    if (!parsed.hostname || isPrivateOrLocalHostname(parsed.hostname)) {
      return {
        valid: false,
        sanitized: null,
        error: "Private or local network URLs are not permitted.",
      };
    }
    return { valid: true, sanitized: parsed.toString() };
  } catch {
    return {
      valid: false,
      sanitized: null,
      error: "Invalid URL format.",
    };
  }
}

/**
 * Validates media or avatar URL allowing HTTPS (or safe Supabase storage paths)
 * and optionally strictly allowlisting trusted media origins when configured.
 */
export function validateSafeMediaUrl(rawUrl: unknown): {
  valid: boolean;
  sanitized: string | null;
  error?: string;
} {
  return validateSafeUrl(rawUrl, { allowRelativePath: true, maxLength: 2048 });
}

/**
 * Escapes PostgREST filter special characters so user input cannot inject `.or()` clauses.
 */
export function sanitizePostgrestValue(val: string): string {
  return val.replace(/[,()*%\\'"]/g, "").trim();
}
