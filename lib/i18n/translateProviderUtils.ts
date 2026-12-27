// Pure helpers for /api/translate provider validation, entity decoding, and cache/budget keys.

const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

function parseIpv4Octets(hostname: string): number[] | null {
  const parts = hostname.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function isLinkLocalOrMetadataIpv4(o: number[]): boolean {
  // 169.254.0.0/16 (cloud metadata / link-local) and 0.0.0.0/8 (unspecified / this network)
  return (o[0] === 169 && o[1] === 254) || o[0] === 0;
}

function isLoopbackIpv4(o: number[]): boolean {
  return o[0] === 127;
}

function isPrivateOrReservedIpv4(o: number[]): boolean {
  if (o[0] === 10) return true; // 10.0.0.0/8
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true; // 172.16.0.0/12
  if (o[0] === 192 && o[1] === 168) return true; // 192.168.0.0/16
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (o[0] >= 224) return true; // multicast / reserved
  return false;
}

function expandIpv6Hextets(bareHost: string): number[] | null {
  if (!bareHost.includes(":")) return null;
  let working = bareHost.toLowerCase();
  // Convert trailing dotted-quad IPv4 (if any) into two hex groups
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const tailOctets = parseIpv4Octets(working.slice(lastColon + 1));
    if (!tailOctets) return null;
    const hi = ((tailOctets[0] << 8) | tailOctets[1]).toString(16);
    const lo = ((tailOctets[2] << 8) | tailOctets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dblIdx = working.indexOf("::");
  if (dblIdx !== -1 && working.indexOf("::", dblIdx + 1) !== -1) return null;

  let left: string[] = [];
  let right: string[] = [];
  if (dblIdx !== -1) {
    const lPart = working.slice(0, dblIdx);
    const rPart = working.slice(dblIdx + 2);
    left = lPart ? lPart.split(":") : [];
    right = rPart ? rPart.split(":") : [];
    const fill = 8 - (left.length + right.length);
    if (fill < 0) return null;
    left = [...left, ...Array<string>(fill).fill("0"), ...right];
  } else {
    left = working.split(":");
    if (left.length !== 8) return null;
  }

  const groups: number[] = [];
  for (const g of left) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

function hextetsToIpv4(hi: number, lo: number): number[] {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function inspectIpv6Address(
  bareHost: string,
  isProduction: boolean
): "block" | "ok" | "not_ipv6" {
  const g = expandIpv6Hextets(bareHost);
  if (!g) return "not_ipv6";

  const isAllZero = g.every((v) => v === 0);
  const isLoopback = g.slice(0, 7).every((v) => v === 0) && g[7] === 1;
  const isLinkLocal = (g[0] & 0xffc0) === 0xfe80; // fe80::/10
  const isMulticast = (g[0] & 0xff00) === 0xff00; // ff00::/8
  const isUla = (g[0] & 0xfe00) === 0xfc00; // fc00::/7
  const isDiscard = g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0; // 100::/64
  const isDocumentation = g[0] === 0x2001 && g[1] === 0x0db8; // 2001:db8::/32

  // Always block unspecified, link-local, multicast, discard
  if (isAllZero || isLinkLocal || isMulticast || isDiscard) return "block";
  if (isProduction && (isLoopback || isUla || isDocumentation)) return "block";

  // Check embedded IPv4 addresses across transition mechanisms:
  // ::ffff:0:0/96 (IPv4-mapped), ::/96 (IPv4-compatible), 64:ff9b::/96 (NAT64 well-known),
  // 64:ff9b:1::/48 (NAT64 local-use), 2002::/16 (6to4)
  const embeddedIpv4Candidates: number[][] = [];
  const isIpv4Mapped =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff;
  const isIpv4Compatible =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && !isLoopback;
  const isNat64WellKnown =
    g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
  const isNat64Local = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001;
  const is6to4 = g[0] === 0x2002;

  if (isIpv4Mapped || isIpv4Compatible || isNat64WellKnown || isNat64Local) {
    embeddedIpv4Candidates.push(hextetsToIpv4(g[6], g[7]));
  }
  if (is6to4) {
    embeddedIpv4Candidates.push(hextetsToIpv4(g[1], g[2]));
  }

  for (const ipv4 of embeddedIpv4Candidates) {
    if (isLinkLocalOrMetadataIpv4(ipv4)) return "block";
    if (isProduction && (isLoopbackIpv4(ipv4) || isPrivateOrReservedIpv4(ipv4))) {
      return "block";
    }
    if (!isProduction && isNat64Local) {
      return "block";
    }
  }

  return "ok";
}

function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

/**
 * Validates and normalizes `LIBRETRANSLATE_URL` to prevent SSRF and plaintext key leakage.
 * - Requires `https:` in production (allows `http://localhost` / `127.0.0.1` / `[::1]` only outside production).
 * - Always rejects embedded credentials, non-HTTP(S) schemes, cloud metadata endpoints, and link-local/unspecified IPs.
 * - In production, additionally rejects loopback, RFC1918 private IPs, CGNAT, IPv6 ULA, and `.local`/`.internal` hosts.
 */
export function validateLibreTranslateUrl(
  rawUrl: string | undefined,
  nodeEnv: string | undefined = process.env.NODE_ENV
): string | null {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }

  const isProduction =
    nodeEnv === "production" ||
    (nodeEnv === undefined && process.env.VERCEL_ENV === "production");
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!hostname) return null;

  const isBracketedIpv6 = hostname.startsWith("[") && hostname.endsWith("]");
  const bareHost = isBracketedIpv6 ? hostname.slice(1, -1) : hostname;

  // Always block cloud metadata hostnames
  if (METADATA_HOSTNAMES.has(bareHost)) {
    return null;
  }

  // Full IPv6 validation (unspecified, link-local, multicast, discard, ULA, and embedded IPv4 transitions)
  if (inspectIpv6Address(bareHost, isProduction) === "block") {
    return null;
  }

  const ipv4 = parseIpv4Octets(bareHost);
  if (ipv4) {
    if (isLinkLocalOrMetadataIpv4(ipv4)) return null;
    if (isProduction && (isLoopbackIpv4(ipv4) || isPrivateOrReservedIpv4(ipv4))) {
      return null;
    }
  }

  if (isProduction) {
    if (parsed.protocol !== "https:") return null;
    if (
      isLoopbackHostname(hostname) ||
      bareHost.endsWith(".localhost") ||
      bareHost.endsWith(".local") ||
      bareHost.endsWith(".internal")
    ) {
      return null;
    }
  } else if (parsed.protocol === "http:") {
    // Even outside production, restrict plain HTTP strictly to loopback so API keys never transit plaintext
    const isLoopback =
      isLoopbackHostname(hostname) || (ipv4 !== null && isLoopbackIpv4(ipv4));
    if (!isLoopback) return null;
  }

  // Reject query strings or fragments in base endpoint URL
  if (parsed.search || parsed.hash) {
    return null;
  }

  return parsed.toString().replace(/\/+$/, "");
}

/**
 * Single-pass HTML entity decoder for Google Cloud Translation API v2 outputs.
 * Single-pass avoids double-unescaping sequences such as `&amp;#39;` -> `'` .
 */
export function decodeHtmlEntities(input: string): string {
  return String(input || "").replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(quot|apos|lt|gt|amp|nbsp));/g,
    (full, dec: string | undefined, hex: string | undefined, named: string | undefined) => {
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        if (
          Number.isFinite(code) &&
          code >= 1 &&
          code <= 0x10ffff &&
          !(code >= 0xd800 && code <= 0xdfff)
        ) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        if (
          Number.isFinite(code) &&
          code >= 1 &&
          code <= 0x10ffff &&
          !(code >= 0xd800 && code <= 0xdfff)
        ) {
          return String.fromCodePoint(code);
        }
        return full;
      }
      switch (named) {
        case "quot":
          return '"';
        case "apos":
          return "'";
        case "lt":
          return "<";
        case "gt":
          return ">";
        case "amp":
          return "&";
        case "nbsp":
          return "\u00a0";
        default:
          return full;
      }
    }
  );
}

/**
 * Bounded in-memory daily character budget tracker used when Redis is unavailable.
 * Keeps the global daily counter outside the per-user Map so FIFO/LRU pruning under
 * high unique-user churn can never evict or reset the global cap.
 */
export class MemoryDailyBudgetTracker {
  private readonly users = new Map<string, { day: string; chars: number }>();
  private global: { day: string; chars: number } = { day: "", chars: 0 };

  constructor(
    private readonly maxUserEntries: number = 10_000,
    private readonly maxUserDailyChars: number = 50_000,
    private readonly maxGlobalDailyChars: number = 5_000_000
  ) {}

  private prune(currentDay: string): void {
    if (this.users.size < this.maxUserEntries) return;
    for (const [key, entry] of this.users.entries()) {
      if (entry.day !== currentDay) {
        this.users.delete(key);
      }
      if (this.users.size < this.maxUserEntries * 0.8) break;
    }
    while (this.users.size >= this.maxUserEntries) {
      const oldestKey = this.users.keys().next().value;
      if (!oldestKey) break;
      this.users.delete(oldestKey);
    }
  }

  consume(
    emailLower: string,
    chars: number,
    day: string,
    secondsRemaining: number
  ): { allowed: boolean; scope?: "user" | "global"; retryAfter: number } {
    const userKey = `u:${day}:${emailLower}`;
    const existingUser = this.users.get(userKey);
    const userCur = existingUser && existingUser.day === day ? existingUser.chars : 0;
    if (userCur + chars > this.maxUserDailyChars) {
      return { allowed: false, scope: "user", retryAfter: secondsRemaining };
    }

    const globalCur = this.global.day === day ? this.global.chars : 0;
    if (globalCur + chars > this.maxGlobalDailyChars) {
      return { allowed: false, scope: "global", retryAfter: secondsRemaining };
    }

    if (existingUser) {
      this.users.delete(userKey);
    } else {
      this.prune(day);
    }
    this.users.set(userKey, { day, chars: userCur + chars });
    this.global = { day, chars: globalCur + chars };
    return { allowed: true, retryAfter: secondsRemaining };
  }

  refund(emailLower: string, chars: number, day: string): void {
    const userKey = `u:${day}:${emailLower}`;
    const existingUser = this.users.get(userKey);
    if (existingUser && existingUser.day === day) {
      const nextUser = existingUser.chars - chars;
      if (nextUser <= 0) {
        this.users.delete(userKey);
      } else {
        this.users.set(userKey, { day, chars: nextUser });
      }
    }
    if (this.global.day === day) {
      this.global = {
        day,
        chars: Math.max(0, this.global.chars - chars),
      };
    }
  }
}
