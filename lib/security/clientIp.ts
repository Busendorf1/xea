/**
 * Edge-Runtime-compatible trusted client IP extraction and validation helpers.
 * Shared across `middleware.ts`, `lib/edgeRateLimit.ts`, and telemetry so IP priority
 * and IPv4/IPv6 canonicalization can never drift.
 *
 * Trusted proxy header priority:
 *   1. cf-connecting-ip (Cloudflare edge)
 *   2. x-real-ip (reverse proxy / ingress)
 *   3. x-vercel-forwarded-for (Vercel edge, rightmost hop)
 *   4. x-forwarded-for (rightmost hop — never leftmost spoofable entry)
 */

const STRICT_IPV4_RE = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/;

export function isValidIpv4(ip: string): boolean {
  if (!STRICT_IPV4_RE.test(ip)) return false;
  return ip.split(".").every((octet) => Number(octet) <= 255);
}

/**
 * Validates and canonicalizes an IPv4 or IPv6 address (unwrapping IPv4-mapped IPv6
 * like `::ffff:203.0.113.5` or `0:0:0:0:0:ffff:cb00:7105` to dotted-quad IPv4).
 * Returns `""` if empty, malformed, or unspecified (`0.0.0.0` / `::`).
 */
export function canonicalizeClientIp(rawIp: string | null | undefined): string {
  let clean = String(rawIp || "").trim().toLowerCase();
  if (!clean) return "";

  // Strip optional surrounding IPv6 brackets
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }

  if (isValidIpv4(clean)) {
    return clean === "0.0.0.0" ? "" : clean;
  }

  if (!clean.includes(":") || clean.length > 45 || !/^[0-9a-f:.]+$/.test(clean)) {
    return "";
  }

  try {
    const parsedHost = new URL(`http://[${clean}]/`).hostname;
    if (!parsedHost.startsWith("[") || !parsedHost.endsWith("]")) return "";
    const ipv6 = parsedHost.slice(1, -1).toLowerCase();
    if (ipv6 === "::") return "";

    // Unwrap IPv4-mapped IPv6 canonical form produced by URL parser (::ffff:xxxx:yyyy)
    const mappedHex = ipv6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return v4 === "0.0.0.0" ? "" : v4;
    }

    return ipv6;
  } catch {
    return "";
  }
}

export function isValidClientIp(rawIp: string | null | undefined): boolean {
  return canonicalizeClientIp(rawIp).length > 0;
}

export function ipv4Subnet24(ip: string): string | null {
  const clean = canonicalizeClientIp(ip);
  if (!isValidIpv4(clean)) return null;
  const parts = clean.split(".");
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

/**
 * Normalizes an IPv6 address to its `/64` subnet prefix (e.g. `2001:0db8:0000:0000::/64`)
 * so rotating interface identifiers within the same `/64` share one rate-limit bucket.
 * Returns `null` for IPv4 or invalid inputs.
 */
export function ipv6Subnet64(ip: string): string | null {
  const clean = canonicalizeClientIp(ip);
  if (!clean || isValidIpv4(clean) || !clean.includes(":")) return null;
  const halves = clean.split("::");
  if (halves.length > 2) return null;

  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
    const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = clean.split(":");
    if (groups.length !== 8) return null;
  }

  const prefix = groups
    .slice(0, 4)
    .map((g) => g.padStart(4, "0"))
    .join(":");
  return `${prefix}::/64`;
}

/**
 * Returns the canonical subnet prefix used for rate limiting:
 * `/24` for IPv4 (including IPv4-mapped IPv6) and `/64` for IPv6.
 */
export function getIpSubnetPrefix(ip: string): string | null {
  const clean = canonicalizeClientIp(ip);
  if (!clean) return null;
  if (isValidIpv4(clean)) return ipv4Subnet24(clean);
  return ipv6Subnet64(clean);
}

function extractRightmostValidIp(headerValue: string | null): string {
  if (!headerValue) return "";
  const parts = headerValue.split(",");
  for (let i = parts.length - 1; i >= 0; i--) {
    const canon = canonicalizeClientIp(parts[i]);
    if (canon) return canon;
  }
  return "";
}

export interface HeaderReader {
  get(name: string): string | null;
}

/**
 * Returns the canonical trusted client IP using unified header priority,
 * or `""` when no valid IP header is present.
 */
export function getTrustedClientIpFromHeaders(headers: HeaderReader): string {
  const cfConnectingIp = canonicalizeClientIp(headers.get("cf-connecting-ip"));
  if (cfConnectingIp) return cfConnectingIp;

  const xRealIp = canonicalizeClientIp(headers.get("x-real-ip"));
  if (xRealIp) return xRealIp;

  const vercelForwarded = extractRightmostValidIp(headers.get("x-vercel-forwarded-for"));
  if (vercelForwarded) return vercelForwarded;

  const xForwardedFor = extractRightmostValidIp(headers.get("x-forwarded-for"));
  if (xForwardedFor) return xForwardedFor;

  return "";
}
