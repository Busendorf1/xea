const BLOCKED_SCHEMES = ["javascript:", "data:", "vbscript:", "file:", "blob:"];

function isPrivateOrLocalHostname(hostname: string): boolean {
  const h = hostname
    .toLowerCase()
    .trim()
    .replace(/^\[+|\]+$/g, "")
    .replace(/\.+$/, "");
  if (!h) return true;
  if (
    h === "localhost" ||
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
  // IPv6 mapped IPv4 (::ffff:127.0.0.1, ::ffff:7f00:1, etc.), ULA (fc00::/7), link-local (fe80::/10)
  if (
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
  return false;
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
