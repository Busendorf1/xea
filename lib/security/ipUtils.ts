export function canonicalizeIp(rawIp: string | null | undefined): string {
  let clean = String(rawIp || "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.startsWith("::ffff:")) {
    const mapped = clean.slice(7);
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(mapped)) clean = mapped;
  }
  return clean;
}

export function ipv4Subnet24(ip: string): string | null {
  if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) return null;
  const parts = ip.split(".");
  if (!parts.every((o) => Number(o) <= 255)) return null;
  return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
}

function parseIpv6Groups(ip: string): number[] | null {
  if (!ip.includes(":") || ip.includes("%")) return null;
  const dblIdx = ip.indexOf("::");
  if (dblIdx !== -1 && ip.indexOf("::", dblIdx + 1) !== -1) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (!t) return null;
      if (t.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const octets = t.split(".");
        if (octets.length !== 4 || octets.some((o) => !/^\d{1,3}$/.test(o) || Number(o) > 255)) {
          return null;
        }
        const [a, b, c, d] = octets.map(Number);
        out.push((a << 8) | b, (c << 8) | d);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(t)) return null;
        out.push(parseInt(t, 16));
      }
    }
    return out;
  };

  if (dblIdx === -1) {
    const parsed = parseSide(ip);
    return parsed && parsed.length === 8 ? parsed : null;
  }
  const left = parseSide(ip.slice(0, dblIdx));
  const right = parseSide(ip.slice(dblIdx + 2));
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv4Octets(octets: number[]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isLoopbackOrInvalidIp(rawIp: string | null | undefined): boolean {
  const clean = canonicalizeIp(rawIp);
  if (!clean || clean === "-" || clean === "unknown" || clean === "localhost") return true;

  // Allow explicit public IPv4 /24 subnet blocks while rejecting private/loopback/link-local ranges
  if (clean.endsWith("/24")) {
    const base = clean.slice(0, -3);
    if (!/^(\d{1,3}\.){3}0$/.test(base)) return true;
    const octets = base.split(".").map(Number);
    if (octets.some((o) => o > 255)) return true;
    return isPrivateOrReservedIpv4Octets(octets);
  }

  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(clean)) {
    const octets = clean.split(".").map(Number);
    if (octets.some((o) => o > 255)) return true;
    return isPrivateOrReservedIpv4Octets(octets);
  }

  const v6 = parseIpv6Groups(clean);
  if (!v6) return true;

  // Unspecified :: (all zeros)
  const isAllZero = v6.every((g) => g === 0);
  if (isAllZero) return true;

  // Loopback ::1 (expanded 0:0:0:0:0:0:0:1)
  const isLoopback = v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1;
  if (isLoopback) return true;

  // IPv4-mapped IPv6 (e.g. ::ffff:7f00:1 or 0:0:0:0:0:ffff:10.0.0.1)
  const isV4Mapped = v6.slice(0, 5).every((g) => g === 0) && v6[5] === 0xffff;
  if (isV4Mapped) {
    const octets = [
      (v6[6] >>> 8) & 0xff,
      v6[6] & 0xff,
      (v6[7] >>> 8) & 0xff,
      v6[7] & 0xff,
    ];
    return isPrivateOrReservedIpv4Octets(octets);
  }

  // Link-local fe80::/10
  if (v6[0] >= 0xfe80 && v6[0] <= 0xfebf) return true;

  // Unique Local Address (ULA) fc00::/7 (covers fc00::/8 and fd00::/8)
  if (v6[0] >= 0xfc00 && v6[0] <= 0xfdff) return true;

  return false;
}
