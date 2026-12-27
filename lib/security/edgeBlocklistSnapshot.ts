/**
 * Edge-Runtime-compatible blocklist & lockdown snapshot cache (zero Node-only imports).
 *
 * Replaces per-request Upstash REST lookups in `middleware.ts`:
 *  1. Serves O(1) synchronous checks from a warm in-isolate snapshot (TTL 30s-60s, default 45s) —
 *     0 network calls on the hot path.
 *  2. Supports an optional Edge KV / CDN / Vercel Edge Config JSON snapshot endpoint via
 *     `EDGE_BLOCKLIST_SNAPSHOT_URL` (with optional `EDGE_BLOCKLIST_SNAPSHOT_TOKEN` Bearer auth).
 *  3. Falls back to ONE single-flight coalesced Upstash REST refresh (`HGETALL secsig:v1:blocked_ips`
 *     + `GET system:readonly_lockdown`) only when the isolate snapshot is cold or expired.
 *  4. Preserves the previous warm snapshot on transient fetch/parse errors (fail-closed for
 *     known-blocked IPs, CIDRs, users, and active lockdown) with bounded retry backoff.
 */

import { canonicalizeClientIp, ipv4Subnet24 } from "./clientIp";

const DEFAULT_SNAPSHOT_TTL_MS = 45_000;
const MIN_SNAPSHOT_TTL_MS = 5_000;
const MAX_SNAPSHOT_TTL_MS = 300_000;
const FAILURE_BACKOFF_MS = 5_000;
const REFRESH_TIMEOUT_MS = 800;
const MAX_BLOCKLIST_ENTRIES = 50_000;
const BLOCKED_IPS_HASH_KEY = "secsig:v1:blocked_ips";
const READONLY_LOCKDOWN_KEY = "system:readonly_lockdown";

export interface Ipv4CidrRange {
  network: number;
  mask: number;
}

export interface EdgeBlocklistSnapshot {
  blockedIps: Set<string>;
  blockedSubnets24: Set<string>;
  blockedCidrs: Ipv4CidrRange[];
  blockedUsers: Set<string>;
  readonlyLockdown: boolean;
  version: string;
  source: "kv_url" | "upstash" | "empty";
  fetchedAt: number;
  expiresAt: number;
}

export interface EdgeBlocklistDecision {
  ipBlocked: boolean;
  userBlocked: boolean;
  readonlyLockdown: boolean;
  snapshotSource: EdgeBlocklistSnapshot["source"];
  snapshotVersion: string;
  cacheHit: boolean;
}

export interface EdgeBlocklistRefreshOptions {
  nowMs?: number;
  ttlMs?: number;
  snapshotUrl?: string;
  snapshotToken?: string;
  upstashUrl?: string;
  upstashToken?: string;
  fetchImpl?: typeof fetch;
}

let warmSnapshot: EdgeBlocklistSnapshot | null = null;
let inFlightRefresh: Promise<EdgeBlocklistSnapshot> | null = null;
let nextRetryAllowedAt = 0;
let readonlyLockdownDbCache: { active: boolean; expiresAt: number } | null = null;
const READONLY_DB_FALLBACK_CACHE_MS = 5_000;

async function fetchReadonlyLockdownFromPostgresRest(
  opts: EdgeBlocklistRefreshOptions,
  nowMs: number
): Promise<boolean | null> {
  if (readonlyLockdownDbCache && nowMs < readonlyLockdownDbCache.expiresAt) {
    return readonlyLockdownDbCache.active;
  }

  const supabaseUrl = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!supabaseUrl || !serviceKey) {
    return null;
  }

  const fetchFn = opts.fetchImpl ?? fetch;
  try {
    const endpoint = `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/system_controls?id=eq.primary&select=readonly_lockdown`;
    const res = await fetchFn(endpoint, {
      method: "GET",
      headers: {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ readonly_lockdown?: unknown }>;
    const active = Boolean(Array.isArray(rows) && rows[0]?.readonly_lockdown === true);
    readonlyLockdownDbCache = {
      active,
      expiresAt: nowMs + READONLY_DB_FALLBACK_CACHE_MS,
    };
    return active;
  } catch {
    return null;
  }
}

function resolveTtlMs(override?: number): number {
  const raw =
    override !== undefined
      ? override
      : Number(process.env.EDGE_BLOCKLIST_SNAPSHOT_TTL_MS || DEFAULT_SNAPSHOT_TTL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_SNAPSHOT_TTL_MS;
  return Math.max(MIN_SNAPSHOT_TTL_MS, Math.min(MAX_SNAPSHOT_TTL_MS, Math.round(raw)));
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (let i = 0; i < 4; i++) {
    const seg = parts[i];
    if (!/^\d{1,3}$/.test(seg)) return null;
    const oct = Number(seg);
    if (oct < 0 || oct > 255) return null;
    value = ((value << 8) | oct) >>> 0;
  }
  return value;
}

function normalizeCidrOrIp(
  rawEntry: string,
  ips: Set<string>,
  subnets24: Set<string>,
  cidrs: Ipv4CidrRange[]
): void {
  if (ips.size + subnets24.size + cidrs.length >= MAX_BLOCKLIST_ENTRIES) return;
  const clean = String(rawEntry || "").trim().toLowerCase();
  if (!clean) return;
  const slashIdx = clean.indexOf("/");
  if (slashIdx !== -1) {
    const baseRaw = clean.slice(0, slashIdx);
    const prefixRaw = clean.slice(slashIdx + 1);
    if (!/^\d{1,2}$/.test(prefixRaw)) return;
    const prefixLen = Number(prefixRaw);
    if (prefixLen < 0 || prefixLen > 32) return;
    const base = canonicalizeClientIp(baseRaw);
    if (!base) return;
    if (prefixLen === 24) {
      const normalized = ipv4Subnet24(base);
      if (normalized) subnets24.add(normalized);
      return;
    }
    if (prefixLen === 32) {
      ips.add(base);
      return;
    }
    const baseInt = ipv4ToUint32(base);
    if (baseInt === null) return;
    const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
    const network = (baseInt & mask) >>> 0;
    cidrs.push({ network, mask });
    return;
  }
  const canon = canonicalizeClientIp(clean);
  if (canon) {
    ips.add(canon);
  }
}

function parseSnapshotJson(
  payload: unknown,
  nowMs: number,
  ttlMs: number,
  source: EdgeBlocklistSnapshot["source"]
): EdgeBlocklistSnapshot | null {
  if (!payload || typeof payload !== "object") return null;
  const obj = payload as Record<string, unknown>;
  const blockedIps = new Set<string>();
  const blockedSubnets24 = new Set<string>();
  const blockedCidrs: Ipv4CidrRange[] = [];
  const blockedUsers = new Set<string>();

  const rawIps = obj.blockedIps ?? obj.ips;
  if (Array.isArray(rawIps)) {
    for (const item of rawIps) {
      if (typeof item === "string") {
        normalizeCidrOrIp(item, blockedIps, blockedSubnets24, blockedCidrs);
      }
    }
  }

  const rawSubnets = obj.blockedSubnets24 ?? obj.blockedCidrs ?? obj.cidrs ?? obj.subnets;
  if (Array.isArray(rawSubnets)) {
    for (const item of rawSubnets) {
      if (typeof item === "string") {
        normalizeCidrOrIp(item, blockedIps, blockedSubnets24, blockedCidrs);
      }
    }
  }

  const rawUsers = obj.blockedUsers ?? obj.blockedTokens;
  if (Array.isArray(rawUsers)) {
    for (const item of rawUsers) {
      if (typeof item === "string") {
        const clean = item.trim().toLowerCase();
        if (clean && blockedUsers.size < MAX_BLOCKLIST_ENTRIES) {
          blockedUsers.add(clean);
        }
      }
    }
  }

  const lockdownRaw = obj.readonlyLockdown ?? obj.lockdown;
  const readonlyLockdown =
    lockdownRaw === true || lockdownRaw === 1 || lockdownRaw === "1" || lockdownRaw === "true";

  const version =
    obj.version !== undefined && obj.version !== null ? String(obj.version) : String(nowMs);

  return {
    blockedIps,
    blockedSubnets24,
    blockedCidrs,
    blockedUsers,
    readonlyLockdown,
    version,
    source,
    fetchedAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
}

function parseUpstashBlockedHash(
  rawHashArray: unknown,
  lockdownRaw: unknown,
  nowMs: number,
  ttlMs: number
): EdgeBlocklistSnapshot {
  const blockedIps = new Set<string>();
  const blockedSubnets24 = new Set<string>();
  const blockedCidrs: Ipv4CidrRange[] = [];
  const blockedUsers = new Set<string>();

  if (Array.isArray(rawHashArray)) {
    for (let i = 0; i + 1 < rawHashArray.length; i += 2) {
      const entryIp = String(rawHashArray[i] ?? "");
      const metaRaw = rawHashArray[i + 1];
      let expired = false;
      if (typeof metaRaw === "string" && metaRaw.startsWith("{")) {
        try {
          const parsed = JSON.parse(metaRaw) as { expiresAt?: unknown };
          const expMs = Number(parsed?.expiresAt);
          if (Number.isFinite(expMs) && expMs > 0 && expMs <= nowMs) {
            expired = true;
          }
        } catch {
          // Malformed metadata fails closed (treat entry as active)
        }
      }
      if (!expired) {
        normalizeCidrOrIp(entryIp, blockedIps, blockedSubnets24, blockedCidrs);
      }
    }
  } else if (rawHashArray && typeof rawHashArray === "object") {
    for (const [entryIp, metaRaw] of Object.entries(rawHashArray as Record<string, unknown>)) {
      let expired = false;
      if (typeof metaRaw === "string" && metaRaw.startsWith("{")) {
        try {
          const parsed = JSON.parse(metaRaw) as { expiresAt?: unknown };
          const expMs = Number(parsed?.expiresAt);
          if (Number.isFinite(expMs) && expMs > 0 && expMs <= nowMs) {
            expired = true;
          }
        } catch {
          // Malformed metadata fails closed
        }
      }
      if (!expired) {
        normalizeCidrOrIp(entryIp, blockedIps, blockedSubnets24, blockedCidrs);
      }
    }
  }

  const lockdownStr = String(lockdownRaw ?? "").trim().toLowerCase();
  const readonlyLockdown = lockdownStr === "1" || lockdownStr === "true";

  return {
    blockedIps,
    blockedSubnets24,
    blockedCidrs,
    blockedUsers,
    readonlyLockdown,
    version: `upstash:${nowMs}`,
    source: "upstash",
    fetchedAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
}

function emptySnapshot(nowMs: number, ttlMs: number): EdgeBlocklistSnapshot {
  return {
    blockedIps: new Set(),
    blockedSubnets24: new Set(),
    blockedCidrs: [],
    blockedUsers: new Set(),
    readonlyLockdown: false,
    version: "empty",
    source: "empty",
    fetchedAt: nowMs,
    expiresAt: nowMs + ttlMs,
  };
}

/**
 * Synchronous O(1) lookup against the provided (or currently warm) snapshot (plus bounded CIDR scan
 * only when non-/24 IPv4 prefixes are configured).
 */
export function evaluateBlocklistSnapshot(
  snapshot: EdgeBlocklistSnapshot,
  ip: string | null | undefined,
  userToken?: string | null
): EdgeBlocklistDecision {
  const canonIp = canonicalizeClientIp(ip);
  let ipBlocked = false;
  if (
    canonIp &&
    canonIp !== "127.0.0.1" &&
    canonIp !== "::1" &&
    canonIp !== "localhost" &&
    canonIp !== "0.0.0.0"
  ) {
    if (snapshot.blockedIps.has(canonIp)) {
      ipBlocked = true;
    } else {
      const subnet24 = ipv4Subnet24(canonIp);
      if (subnet24 && snapshot.blockedSubnets24.has(subnet24)) {
        ipBlocked = true;
      } else if (snapshot.blockedCidrs.length > 0) {
        const ipInt = ipv4ToUint32(canonIp);
        if (ipInt !== null) {
          for (let i = 0; i < snapshot.blockedCidrs.length; i++) {
            const range = snapshot.blockedCidrs[i];
            if (((ipInt & range.mask) >>> 0) === range.network) {
              ipBlocked = true;
              break;
            }
          }
        }
      }
    }
  }

  const cleanUser = userToken ? userToken.trim().toLowerCase() : "";
  const userBlocked = Boolean(cleanUser && snapshot.blockedUsers.has(cleanUser));

  return {
    ipBlocked,
    userBlocked,
    readonlyLockdown: snapshot.readonlyLockdown,
    snapshotSource: snapshot.source,
    snapshotVersion: snapshot.version,
    cacheHit: true,
  };
}

async function fetchSnapshotFromRemote(
  opts: EdgeBlocklistRefreshOptions,
  nowMs: number,
  ttlMs: number
): Promise<{ snapshot: EdgeBlocklistSnapshot | null; failed: boolean }> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const snapshotUrl = (opts.snapshotUrl ?? process.env.EDGE_BLOCKLIST_SNAPSHOT_URL ?? "").trim();
  const snapshotToken = (
    opts.snapshotToken ?? process.env.EDGE_BLOCKLIST_SNAPSHOT_TOKEN ?? ""
  ).trim();
  let snapshotUrlFailed = false;

  if (snapshotUrl) {
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (snapshotToken) {
        headers.Authorization = `Bearer ${snapshotToken}`;
      }
      const res = await fetchFn(snapshotUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
      if (res.ok) {
        const json = await res.json();
        const parsed = parseSnapshotJson(json, nowMs, ttlMs, "kv_url");
        if (parsed) return { snapshot: parsed, failed: false };
      }
      snapshotUrlFailed = true;
    } catch {
      snapshotUrlFailed = true;
      // Fall through to Upstash REST fallback if configured
    }
  }

  const upstashUrl = (opts.upstashUrl ?? process.env.UPSTASH_REDIS_REST_URL ?? "").trim();
  const upstashToken = (opts.upstashToken ?? process.env.UPSTASH_REDIS_REST_TOKEN ?? "").trim();
  if (!upstashUrl || !upstashToken) {
    return { snapshot: null, failed: snapshotUrlFailed };
  }

  const res = await fetchFn(`${upstashUrl.replace(/\/+$/, "")}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${upstashToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([
      ["HGETALL", BLOCKED_IPS_HASH_KEY],
      ["GET", READONLY_LOCKDOWN_KEY],
    ]),
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`Upstash snapshot HTTP ${res.status}`);
  }

  const json = (await res.json()) as Array<{ result?: unknown; error?: string }>;
  if (!Array.isArray(json) || json[0]?.error || json[1]?.error) {
    throw new Error("Upstash snapshot pipeline error");
  }

  return {
    snapshot: parseUpstashBlockedHash(json[0]?.result, json[1]?.result, nowMs, ttlMs),
    failed: false,
  };
}

/**
 * Returns the active Edge blocklist snapshot, using single-flight coalesced refresh on expiry.
 * On transient error, preserves the previous warm snapshot and applies brief backoff (including
 * on cold isolates so outages never trigger per-request retry storms).
 */
export async function getOrRefreshEdgeBlocklistSnapshot(
  opts: EdgeBlocklistRefreshOptions = {}
): Promise<{ snapshot: EdgeBlocklistSnapshot; cacheHit: boolean }> {
  const nowMs = opts.nowMs ?? Date.now();
  const ttlMs = resolveTtlMs(opts.ttlMs);

  if (warmSnapshot && nowMs < warmSnapshot.expiresAt) {
    return { snapshot: warmSnapshot, cacheHit: true };
  }

  if (nowMs < nextRetryAllowedAt) {
    return {
      snapshot: warmSnapshot ?? emptySnapshot(nowMs, Math.max(1, nextRetryAllowedAt - nowMs)),
      cacheHit: true,
    };
  }

  if (inFlightRefresh) {
    const snapshot = await inFlightRefresh;
    return { snapshot, cacheHit: false };
  }

  const prevSnapshot = warmSnapshot;
  const refreshPromise = (async (): Promise<EdgeBlocklistSnapshot> => {
    const applyDbLockdownFallback = async (
      base: EdgeBlocklistSnapshot
    ): Promise<EdgeBlocklistSnapshot> => {
      const dbLockdown = await fetchReadonlyLockdownFromPostgresRest(opts, nowMs);
      if (dbLockdown === null) return base;
      return {
        ...base,
        readonlyLockdown: Boolean(base.readonlyLockdown || dbLockdown),
        expiresAt: Math.min(base.expiresAt, nowMs + READONLY_DB_FALLBACK_CACHE_MS),
      };
    };

    try {
      const { snapshot: next, failed } = await fetchSnapshotFromRemote(opts, nowMs, ttlMs);
      if (next) {
        warmSnapshot = next;
        nextRetryAllowedAt = 0;
        return next;
      }
      if (failed) {
        nextRetryAllowedAt = nowMs + FAILURE_BACKOFF_MS;
        return await applyDbLockdownFallback(
          prevSnapshot ?? emptySnapshot(nowMs, FAILURE_BACKOFF_MS)
        );
      }
      // Neither KV snapshot URL nor Upstash REST is configured: check durable Postgres readonly_lockdown fallback.
      const fallbackBase = prevSnapshot ?? emptySnapshot(nowMs, READONLY_DB_FALLBACK_CACHE_MS);
      const withDb = await applyDbLockdownFallback(fallbackBase);
      nextRetryAllowedAt = nowMs + FAILURE_BACKOFF_MS;
      if (!prevSnapshot) {
        warmSnapshot = withDb;
      }
      return withDb;
    } catch {
      nextRetryAllowedAt = nowMs + FAILURE_BACKOFF_MS;
      return await applyDbLockdownFallback(
        prevSnapshot ?? emptySnapshot(nowMs, FAILURE_BACKOFF_MS)
      );
    } finally {
      inFlightRefresh = null;
    }
  })();

  inFlightRefresh = refreshPromise;
  const snapshot = await refreshPromise;
  return { snapshot, cacheHit: false };
}

/**
 * Hot-path Edge middleware entry point: checks exact IP, IPv4 `/24` subnet, optional blocked user
 * token/hash, and global read-only lockdown against the isolate-cached snapshot.
 */
export async function getEdgeBlocklistDecision(
  ip: string | null | undefined,
  userToken?: string | null,
  opts: EdgeBlocklistRefreshOptions = {}
): Promise<EdgeBlocklistDecision> {
  const { snapshot, cacheHit } = await getOrRefreshEdgeBlocklistSnapshot(opts);
  const decision = evaluateBlocklistSnapshot(snapshot, ip, userToken);
  return { ...decision, cacheHit };
}

/**
 * Directly seeds the warm isolate snapshot (useful for push-sync webhooks, pre-warming, and tests).
 */
export function seedEdgeBlocklistSnapshot(
  input: {
    blockedIps?: string[];
    blockedSubnets24?: string[];
    blockedUsers?: string[];
    readonlyLockdown?: boolean;
    version?: string;
    source?: EdgeBlocklistSnapshot["source"];
  },
  ttlMs?: number,
  nowMs: number = Date.now()
): EdgeBlocklistSnapshot {
  const parsed =
    parseSnapshotJson(
      {
        blockedIps: input.blockedIps ?? [],
        blockedSubnets24: input.blockedSubnets24 ?? [],
        blockedUsers: input.blockedUsers ?? [],
        readonlyLockdown: Boolean(input.readonlyLockdown),
        version: input.version ?? `seed:${nowMs}`,
      },
      nowMs,
      resolveTtlMs(ttlMs),
      input.source ?? "kv_url"
    ) ?? emptySnapshot(nowMs, resolveTtlMs(ttlMs));
  warmSnapshot = parsed;
  nextRetryAllowedAt = 0;
  return parsed;
}

export function getEdgeBlocklistSnapshotStats(): {
  warm: boolean;
  ipCount: number;
  subnetCount: number;
  userCount: number;
  readonlyLockdown: boolean;
  source: EdgeBlocklistSnapshot["source"] | null;
  version: string | null;
  expiresAt: number | null;
} {
  if (!warmSnapshot) {
    return {
      warm: false,
      ipCount: 0,
      subnetCount: 0,
      userCount: 0,
      readonlyLockdown: false,
      source: null,
      version: null,
      expiresAt: null,
    };
  }
  return {
    warm: true,
    ipCount: warmSnapshot.blockedIps.size,
    subnetCount: warmSnapshot.blockedSubnets24.size + warmSnapshot.blockedCidrs.length,
    userCount: warmSnapshot.blockedUsers.size,
    readonlyLockdown: warmSnapshot.readonlyLockdown,
    source: warmSnapshot.source,
    version: warmSnapshot.version,
    expiresAt: warmSnapshot.expiresAt,
  };
}

export function resetEdgeBlocklistSnapshotForTests(): void {
  warmSnapshot = null;
  inFlightRefresh = null;
  nextRetryAllowedAt = 0;
  readonlyLockdownDbCache = null;
}
