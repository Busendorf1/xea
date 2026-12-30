// Edge-safe, zero-per-request-DB-cost traffic telemetry writer.
// Primary: Upstash REST Redis with in-isolate micro-batching (cuts command burn 50x-500x on viral spikes),
// once-per-day EXPIRE dedup, and variadic PFADD HyperLogLog unique visitor estimates (12 KB/day).
// Fallback: Coalesced sharded additive Postgres RPC (`increment_traffic_fallback_batch_atomic`)
// triggered ONLY when Upstash REST is unconfigured, quota-exhausted (402/429/OOM), or unreachable.
// Never stores raw IP addresses, emails, or blocks TTFB.
import type { NextRequest } from "next/server";
import { getTrustedClientIpFromHeaders } from "../security/clientIp";

const STATIC_EXT_RE =
  /\.(?:js|css|map|png|jpg|jpeg|gif|webp|avif|svg|ico|woff2?|ttf|otf|json|xml|txt|webmanifest)$/i;
const BOT_UA_RE =
  /bot|crawler|spider|preview|lighthouse|headless|uptime|pingdom|curl|wget|python-requests/i;
const TRAFFIC_REDIS_TTL_SEC = 40 * 24 * 60 * 60; // 40 days retention in Redis hot layer
const UPSTASH_CIRCUIT_COOLDOWN_MS = 5 * 60 * 1000;
const UPSTASH_TRANSIENT_COOLDOWN_MS = 30 * 1000;
const DB_FALLBACK_CIRCUIT_COOLDOWN_MS = 2 * 60 * 1000;
const DB_FALLBACK_MISSING_RPC_COOLDOWN_MS = 5 * 60 * 1000;
const FLUSH_BATCH_THRESHOLD = 50;
const FLUSH_COALESCE_INTERVAL_MS = 10_000;
const FALLBACK_FLUSH_INTERVAL_MS = 30_000;
const MAX_PENDING_DAYS = 3;
const MAX_COUNTRIES_PER_DAY = 250;
const MAX_CITIES_PER_DAY = 250;
const MAX_HASHES_PER_DAY = 500;
const MAX_EXPIRE_KEYS_CACHE = 28; // 7 days * 4 keys/day
const MAX_GEO_FALLBACK_ROWS_PER_FLUSH = 250;
const UPSTASH_QUOTA_GLOBAL_KEY = "__xeaUpstashTrafficQuotaCooldownUntil";

interface DayDeltaBuffer {
  pv: number;
  web: number;
  ios: number;
  android: number;
  countries: Map<string, number>;
  cities: Map<string, number>;
  visitorHashes: Set<string>;
}

const pendingByDay = new Map<string, DayDeltaBuffer>();
const emittedCountriesByDay = new Map<string, Set<string>>();
const emittedCitiesByDay = new Map<string, Set<string>>();
const expireSentKeys = new Set<string>();
let pendingEventCount = 0;
let lastFlushAttemptAt = 0;
let inFlightFlush: Promise<void> | null = null;
let trailingFlushTimer: ReturnType<typeof setTimeout> | null = null;
let quotaCircuitOpenUntil = 0;
let upstashTransientCooldownUntil = 0;
let dbFallbackCircuitOpenUntil = 0;
let hasWrittenFallbackInProcess = false;

export function isUpstashQuotaCircuitOpenInProcess(nowMs = Date.now()): boolean {
  return isQuotaCircuitOpen(nowMs);
}

export function isTrafficFallbackActiveInProcess(nowMs = Date.now()): boolean {
  return hasWrittenFallbackInProcess || isQuotaCircuitOpen(nowMs);
}

function isUpstashTemporarilyUnavailable(nowMs = Date.now()): boolean {
  return isQuotaCircuitOpen(nowMs) || nowMs < upstashTransientCooldownUntil;
}

function isQuotaCircuitOpen(nowMs = Date.now()): boolean {
  const sharedUntil = Number(
    (globalThis as Record<string, unknown>)[UPSTASH_QUOTA_GLOBAL_KEY] || 0
  );
  return nowMs < Math.max(quotaCircuitOpenUntil, Number.isFinite(sharedUntil) ? sharedUntil : 0);
}

function tripQuotaCircuit(nowMs = Date.now()): void {
  const until = nowMs + UPSTASH_CIRCUIT_COOLDOWN_MS;
  quotaCircuitOpenUntil = until;
  (globalThis as Record<string, unknown>)[UPSTASH_QUOTA_GLOBAL_KEY] = until;
}

function isQuotaErrorMessage(message: unknown): boolean {
  const lower = String(message || "").toLowerCase();
  return (
    lower.includes("max requests limit exceeded") ||
    lower.includes("max daily request limit") ||
    lower.includes("max requests") ||
    lower.includes("quota") ||
    lower.includes("oom")
  );
}

function sanitizeGeoToken(raw: string | null, maxLen: number): string {
  if (!raw) return "";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  return decoded
    .replace(/[\u0000-\u001F\u007F|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function getOrCreateDayBuffer(dayKey: string): DayDeltaBuffer {
  let buf = pendingByDay.get(dayKey);
  if (!buf) {
    if (pendingByDay.size >= MAX_PENDING_DAYS) {
      const oldestDay = pendingByDay.keys().next().value;
      if (oldestDay) {
        const dropped = pendingByDay.get(oldestDay);
        if (dropped) pendingEventCount = Math.max(0, pendingEventCount - dropped.pv);
        pendingByDay.delete(oldestDay);
      }
    }
    buf = {
      pv: 0,
      web: 0,
      ios: 0,
      android: 0,
      countries: new Map(),
      cities: new Map(),
      visitorHashes: new Set(),
    };
    pendingByDay.set(dayKey, buf);
  }
  return buf;
}

function normalizeCountryCode(raw: string | null): string {
  const clean = sanitizeGeoToken(raw, 8).toUpperCase();
  return /^[A-Z]{2}$/.test(clean) ? clean : "XX";
}

function getOrCreateEmittedSet(
  store: Map<string, Set<string>>,
  dayKey: string
): Set<string> {
  let set = store.get(dayKey);
  if (!set) {
    if (store.size >= MAX_PENDING_DAYS) {
      const oldestDay = store.keys().next().value;
      if (oldestDay) store.delete(oldestDay);
    }
    set = new Set();
    store.set(dayKey, set);
  }
  return set;
}

function addBoundedGeoCount(
  map: Map<string, number>,
  emittedStore: Map<string, Set<string>>,
  dayKey: string,
  key: string,
  maxKeys: number
): void {
  if (!key) return;
  const prev = map.get(key);
  if (prev !== undefined) {
    map.set(key, prev + 1);
    return;
  }
  const emitted = getOrCreateEmittedSet(emittedStore, dayKey);
  if (emitted.has(key)) {
    map.set(key, 1);
    return;
  }
  if (emitted.size >= maxKeys || map.size >= maxKeys) {
    return;
  }
  emitted.add(key);
  map.set(key, 1);
}

function drainPendingSnapshot(): Array<[string, DayDeltaBuffer]> {
  if (pendingByDay.size === 0) return [];
  const entries = Array.from(pendingByDay.entries());
  pendingByDay.clear();
  pendingEventCount = 0;
  return entries;
}

function markExpireKeySent(redisKey: string): void {
  if (expireSentKeys.has(redisKey)) {
    expireSentKeys.delete(redisKey);
    expireSentKeys.add(redisKey);
    return;
  }
  if (expireSentKeys.size >= MAX_EXPIRE_KEYS_CACHE) {
    const oldest = expireSentKeys.values().next().value;
    if (oldest) expireSentKeys.delete(oldest);
  }
  expireSentKeys.add(redisKey);
}

function clearTrailingFlushTimer(): void {
  if (trailingFlushTimer) {
    clearTimeout(trailingFlushTimer);
    trailingFlushTimer = null;
  }
}

function scheduleTrailingFlush(delayMs: number): void {
  if (trailingFlushTimer || pendingEventCount <= 0) return;
  try {
    trailingFlushTimer = setTimeout(() => {
      trailingFlushTimer = null;
      if (pendingEventCount > 0 && !inFlightFlush) {
        void flushPendingTrafficTelemetry();
      }
    }, Math.max(250, delayMs));
    if (
      trailingFlushTimer &&
      typeof trailingFlushTimer === "object" &&
      "unref" in trailingFlushTimer &&
      typeof trailingFlushTimer.unref === "function"
    ) {
      trailingFlushTimer.unref();
    }
  } catch {
    trailingFlushTimer = null;
  }
}

export function getUtcDayKey(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function getClientPlatformFromRequest(request: NextRequest): "web" | "ios" | "android" {
  const explicit = (request.headers.get("x-client-platform") || "").toLowerCase().trim();
  if (explicit === "ios") return "ios";
  if (explicit === "android") return "android";
  return "web";
}

export function shouldRecordTrafficRequest(request: NextRequest): boolean {
  if (request.method !== "GET") return false;

  const { pathname, searchParams } = request.nextUrl;
  if (
    pathname.startsWith("/_next") ||
    pathname.startsWith("/auth") ||
    pathname.startsWith("/cdn") ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/api/admin") ||
    pathname.startsWith("/api/cron") ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/apple-app-site-association" ||
    STATIC_EXT_RE.test(pathname)
  ) {
    return false;
  }

  // Skip Next.js / browser prefetch, RSC soft-navigations, & bot requests to avoid inflating traffic metrics or Redis quota
  if (
    request.headers.get("purpose") === "prefetch" ||
    request.headers.get("next-router-prefetch") === "1" ||
    request.headers.get("x-middleware-prefetch") === "1" ||
    request.headers.get("rsc") === "1"
  ) {
    return false;
  }
  const ua = request.headers.get("user-agent") || "";
  if (ua && BOT_UA_RE.test(ua)) return false;

  // For API routes, ONLY sample mobile initial app-open requests (offset=0 or explicit session start)
  // so scroll pagination and polling never spam Redis.
  if (pathname.startsWith("/api/")) {
    const platform = getClientPlatformFromRequest(request);
    if (platform === "web") return false;
    if (pathname === "/api/feed") {
      const off = searchParams.get("offset");
      return !off || off === "0";
    }
    if (pathname === "/api/profile/sessions") {
      return request.headers.get("x-session-start") === "1";
    }
    return false;
  }

  // Require HTML navigation Accept header for web pageviews (or empty in tests/edge proxies)
  const accept = (request.headers.get("accept") || "").toLowerCase();
  if (accept && !accept.includes("text/html") && !accept.includes("*/*")) {
    return false;
  }

  return true;
}

async function computeDailyVisitorHash(request: NextRequest, dayKey: string): Promise<string> {
  const ip = getTrustedClientIpFromHeaders(request.headers);
  const ua = (request.headers.get("user-agent") || "").slice(0, 120);
  const raw = `${dayKey}|${ip}|${ua}`;
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    const bytes = new Uint8Array(digest);
    let out = "";
    for (let i = 0; i < 8; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
  } catch {
    return "";
  }
}

interface TrackedCmdRef {
  cmdIndex: number;
  dayKey: string;
  kind: "pv" | "web" | "ios" | "android" | "country" | "city" | "expire";
  key?: string;
  delta?: number;
}

function createEmptyDayBuffer(): DayDeltaBuffer {
  return {
    pv: 0,
    web: 0,
    ios: 0,
    android: 0,
    countries: new Map(),
    cities: new Map(),
    visitorHashes: new Set(),
  };
}

function entrySucceeded(json: unknown[] | null, cmdIndex: number): boolean {
  if (!json || cmdIndex < 0 || cmdIndex >= json.length) return false;
  const entry = json[cmdIndex];
  if (!entry || typeof entry !== "object") return false;
  return !("error" in entry && (entry as { error?: unknown }).error);
}

async function sendBatchToUpstash(
  snapshot: Array<[string, DayDeltaBuffer]>,
  url: string,
  token: string
): Promise<{ allApplied: boolean; unapplied: Array<[string, DayDeltaBuffer]> }> {
  const commands: Array<Array<string | number>> = [];
  const refs: TrackedCmdRef[] = [];

  for (const [dayKey, buf] of snapshot) {
    if (buf.pv <= 0) continue;
    const dailyKey = `traffic:daily:${dayKey}`;
    const countryKey = `traffic:geo:country:${dayKey}`;
    const cityKey = `traffic:geo:city:${dayKey}`;
    const uvKey = `traffic:uv:${dayKey}`;

    refs.push({ cmdIndex: commands.length, dayKey, kind: "pv", delta: buf.pv });
    commands.push(["HINCRBY", dailyKey, "pv", buf.pv]);
    if (buf.web > 0) {
      refs.push({ cmdIndex: commands.length, dayKey, kind: "web", delta: buf.web });
      commands.push(["HINCRBY", dailyKey, "web", buf.web]);
    }
    if (buf.ios > 0) {
      refs.push({ cmdIndex: commands.length, dayKey, kind: "ios", delta: buf.ios });
      commands.push(["HINCRBY", dailyKey, "ios", buf.ios]);
    }
    if (buf.android > 0) {
      refs.push({ cmdIndex: commands.length, dayKey, kind: "android", delta: buf.android });
      commands.push(["HINCRBY", dailyKey, "android", buf.android]);
    }
    if (!expireSentKeys.has(dailyKey)) {
      refs.push({ cmdIndex: commands.length, dayKey, kind: "expire", key: dailyKey });
      commands.push(["EXPIRE", dailyKey, TRAFFIC_REDIS_TTL_SEC]);
    }

    if (buf.countries.size > 0) {
      for (const [cc, count] of buf.countries.entries()) {
        if (count > 0) {
          refs.push({ cmdIndex: commands.length, dayKey, kind: "country", key: cc, delta: count });
          commands.push(["HINCRBY", countryKey, cc, count]);
        }
      }
      if (!expireSentKeys.has(countryKey)) {
        refs.push({ cmdIndex: commands.length, dayKey, kind: "expire", key: countryKey });
        commands.push(["EXPIRE", countryKey, TRAFFIC_REDIS_TTL_SEC]);
      }
    }

    if (buf.cities.size > 0) {
      for (const [pair, count] of buf.cities.entries()) {
        if (count > 0) {
          refs.push({ cmdIndex: commands.length, dayKey, kind: "city", key: pair, delta: count });
          commands.push(["HINCRBY", cityKey, pair, count]);
        }
      }
      if (!expireSentKeys.has(cityKey)) {
        refs.push({ cmdIndex: commands.length, dayKey, kind: "expire", key: cityKey });
        commands.push(["EXPIRE", cityKey, TRAFFIC_REDIS_TTL_SEC]);
      }
    }

    if (buf.visitorHashes.size > 0) {
      commands.push(["PFADD", uvKey, ...Array.from(buf.visitorHashes)]);
      if (!expireSentKeys.has(uvKey)) {
        refs.push({ cmdIndex: commands.length, dayKey, kind: "expire", key: uvKey });
        commands.push(["EXPIRE", uvKey, TRAFFIC_REDIS_TTL_SEC]);
      }
    }
  }

  if (commands.length === 0) return { allApplied: true, unapplied: [] };

  let res: Response;
  try {
    res = await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(1500),
    });
  } catch {
    upstashTransientCooldownUntil = Date.now() + UPSTASH_TRANSIENT_COOLDOWN_MS;
    return { allApplied: false, unapplied: snapshot };
  }

  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    if (res.status === 402 || res.status === 429 || isQuotaErrorMessage(txt)) {
      tripQuotaCircuit();
    } else {
      upstashTransientCooldownUntil = Date.now() + UPSTASH_TRANSIENT_COOLDOWN_MS;
    }
    return { allApplied: false, unapplied: snapshot };
  }

  const json = await res.json().catch(() => null);
  if (!Array.isArray(json)) {
    upstashTransientCooldownUntil = Date.now() + UPSTASH_TRANSIENT_COOLDOWN_MS;
    return { allApplied: false, unapplied: snapshot };
  }

  const quotaItem = json.find(
    (entry: unknown) =>
      entry &&
      typeof entry === "object" &&
      "error" in entry &&
      isQuotaErrorMessage((entry as { error?: unknown }).error)
  );
  if (quotaItem) {
    tripQuotaCircuit();
  }

  // Reconcile per-command results so partial pipeline errors NEVER double-count
  // already-incremented counters in the Postgres fallback shards.
  const unappliedMap = new Map<string, DayDeltaBuffer>();
  const ensureUnapplied = (dayKey: string): DayDeltaBuffer => {
    let b = unappliedMap.get(dayKey);
    if (!b) {
      b = createEmptyDayBuffer();
      unappliedMap.set(dayKey, b);
    }
    return b;
  };

  for (const ref of refs) {
    const ok = entrySucceeded(json, ref.cmdIndex);
    if (ref.kind === "expire") {
      if (ok && ref.key) markExpireKeySent(ref.key);
      continue;
    }
    if (ok) continue;
    const d = ref.delta || 0;
    if (d <= 0) continue;
    const target = ensureUnapplied(ref.dayKey);
    if (ref.kind === "pv" || ref.kind === "web" || ref.kind === "ios" || ref.kind === "android") {
      target[ref.kind] += d;
    } else if (ref.kind === "country" && ref.key) {
      target.countries.set(ref.key, (target.countries.get(ref.key) || 0) + d);
    } else if (ref.kind === "city" && ref.key) {
      target.cities.set(ref.key, (target.cities.get(ref.key) || 0) + d);
    }
  }

  const unapplied = Array.from(unappliedMap.entries()).filter(
    ([, b]) =>
      b.pv > 0 || b.web > 0 || b.ios > 0 || b.android > 0 || b.countries.size > 0 || b.cities.size > 0
  );
  return { allApplied: unapplied.length === 0, unapplied };
}

async function sendBatchToPostgresFallback(
  snapshot: Array<[string, DayDeltaBuffer]>
): Promise<boolean> {
  if (Date.now() < dbFallbackCircuitOpenUntil) return false;
  const supabaseUrl = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!supabaseUrl || !serviceKey) return false;

  const activeEntries = snapshot.filter(
    ([, buf]) =>
      buf.pv > 0 ||
      buf.web > 0 ||
      buf.ios > 0 ||
      buf.android > 0 ||
      buf.countries.size > 0 ||
      buf.cities.size > 0
  );
  if (activeEntries.length === 0) return true;

  const dailyRows: Array<{
    day_date: string;
    page_views: number;
    web_views: number;
    ios_views: number;
    android_views: number;
  }> = [];
  const geoRows: Array<{
    day_date: string;
    country_code: string;
    city: string;
    visits: number;
  }> = [];

  // Fair per-day geo budget prevents older UTC rollover days from starving today's rows.
  const perDayGeoBudget = Math.max(2, Math.floor(MAX_GEO_FALLBACK_ROWS_PER_FLUSH / activeEntries.length));
  const perDayCountries = Math.min(100, Math.ceil(perDayGeoBudget / 2));
  const perDayCities = Math.min(100, Math.floor(perDayGeoBudget / 2));

  for (const [dayKey, buf] of activeEntries) {
    if (buf.pv > 0 || buf.web > 0 || buf.ios > 0 || buf.android > 0) {
      dailyRows.push({
        day_date: dayKey,
        page_views: buf.pv,
        web_views: buf.web,
        ios_views: buf.ios,
        android_views: buf.android,
      });
    }
    const topCountries = Array.from(buf.countries.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, perDayCountries);
    for (const [cc, visits] of topCountries) {
      if (visits > 0 && geoRows.length < MAX_GEO_FALLBACK_ROWS_PER_FLUSH) {
        geoRows.push({ day_date: dayKey, country_code: cc, city: "", visits });
      }
    }
    const topCities = Array.from(buf.cities.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, perDayCities);
    for (const [pair, visits] of topCities) {
      if (visits <= 0 || geoRows.length >= MAX_GEO_FALLBACK_ROWS_PER_FLUSH) continue;
      const sep = pair.indexOf("|");
      const cc = sep > 0 ? pair.slice(0, sep) : "XX";
      const city = sep > 0 ? pair.slice(sep + 1) : pair;
      if (city) geoRows.push({ day_date: dayKey, country_code: cc, city, visits });
    }
  }

  if (dailyRows.length === 0 && geoRows.length === 0) return true;

  try {
    const res = await fetch(
      `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/rpc/increment_traffic_fallback_batch_atomic`,
      {
        method: "POST",
        headers: {
          apikey: serviceKey,
          Authorization: `Bearer ${serviceKey}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({
          p_daily_rows: dailyRows,
          p_geo_rows: geoRows,
        }),
        signal: AbortSignal.timeout(1800),
      }
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      const lower = txt.toLowerCase();
      const missingRpc =
        res.status === 404 ||
        lower.includes("pgrst202") ||
        lower.includes("42p01") ||
        lower.includes("does not exist");
      dbFallbackCircuitOpenUntil =
        Date.now() + (missingRpc ? DB_FALLBACK_MISSING_RPC_COOLDOWN_MS : DB_FALLBACK_CIRCUIT_COOLDOWN_MS);
      return false;
    }
    hasWrittenFallbackInProcess = true;
    return true;
  } catch {
    dbFallbackCircuitOpenUntil = Date.now() + DB_FALLBACK_CIRCUIT_COOLDOWN_MS;
    return false;
  }
}

export async function flushPendingTrafficTelemetry(options?: { drain?: boolean }): Promise<void> {
  if (inFlightFlush) {
    await inFlightFlush;
    if (!options?.drain || pendingByDay.size === 0) return;
  }
  const snapshot = drainPendingSnapshot();
  if (snapshot.length === 0) return;

  clearTrailingFlushTimer();
  lastFlushAttemptAt = Date.now();

  const task = (async () => {
    try {
      const url = (process.env.UPSTASH_REDIS_REST_URL || "").trim();
      const token = (process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
      const canUseUpstash = Boolean(url && token && !isUpstashTemporarilyUnavailable());

      let pendingForFallback = snapshot;
      if (canUseUpstash) {
        const upstashRes = await sendBatchToUpstash(snapshot, url, token);
        if (upstashRes.allApplied) {
          hasWrittenFallbackInProcess = false;
          return;
        }
        pendingForFallback = upstashRes.unapplied;
      }

      if (pendingForFallback.length > 0) {
        // Sharded additive Postgres fallback only for deltas that Upstash did NOT apply
        await sendBatchToPostgresFallback(pendingForFallback);
      }
    } catch {
      // Telemetry must NEVER disrupt user requests
    }
  })().finally(() => {
    inFlightFlush = null;
  });

  inFlightFlush = task;
  await task;

  if (options?.drain && pendingByDay.size > 0) {
    await flushPendingTrafficTelemetry({ drain: false });
  }
}

export async function recordEdgeTrafficNonBlocking(request: NextRequest): Promise<void> {
  try {
    if (!shouldRecordTrafficRequest(request)) return;

    const nowMs = Date.now();
    const dayKey = getUtcDayKey(nowMs);
    const platform = getClientPlatformFromRequest(request);
    const countryRaw =
      request.headers.get("x-vercel-ip-country") ||
      request.headers.get("cf-ipcountry") ||
      "XX";
    const country = normalizeCountryCode(countryRaw);
    const cityRaw =
      request.headers.get("x-vercel-ip-city") ||
      request.headers.get("cf-ipcity") ||
      "";
    const city = sanitizeGeoToken(cityRaw, 48);
    const visitorHash = await computeDailyVisitorHash(request, dayKey);

    const buf = getOrCreateDayBuffer(dayKey);
    buf.pv += 1;
    buf[platform] += 1;
    pendingEventCount += 1;
    addBoundedGeoCount(buf.countries, emittedCountriesByDay, dayKey, country, MAX_COUNTRIES_PER_DAY);
    if (city) {
      addBoundedGeoCount(buf.cities, emittedCitiesByDay, dayKey, `${country}|${city}`, MAX_CITIES_PER_DAY);
    }
    if (visitorHash && buf.visitorHashes.size < MAX_HASHES_PER_DAY) {
      buf.visitorHashes.add(visitorHash);
    }

    const url = (process.env.UPSTASH_REDIS_REST_URL || "").trim();
    const token = (process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
    const usingFallback = !url || !token || isUpstashTemporarilyUnavailable(nowMs);
    const activeIntervalMs = usingFallback ? FALLBACK_FLUSH_INTERVAL_MS : FLUSH_COALESCE_INTERVAL_MS;

    // In DB fallback mode, strictly enforce the 30s per-isolate ceiling even on viral spikes
    // because counters are additive integers and maps stay strictly bounded (<50 KB).
    // In Upstash mode, flush immediately on cold/sparse traffic (>=10s idle) or burst threshold (>=50).
    const shouldFlushNow =
      !inFlightFlush &&
      (usingFallback
        ? nowMs - lastFlushAttemptAt >= activeIntervalMs
        : pendingEventCount >= FLUSH_BATCH_THRESHOLD ||
          nowMs - lastFlushAttemptAt >= activeIntervalMs);

    if (shouldFlushNow) {
      await flushPendingTrafficTelemetry();
    } else if (!inFlightFlush) {
      scheduleTrailingFlush(Math.max(250, activeIntervalMs - (nowMs - lastFlushAttemptAt)));
    }
  } catch {
    // Telemetry must NEVER disrupt user requests
  }
}

export function resetTrafficTelemetryBufferForTest(): void {
  pendingByDay.clear();
  emittedCountriesByDay.clear();
  emittedCitiesByDay.clear();
  expireSentKeys.clear();
  pendingEventCount = 0;
  lastFlushAttemptAt = 0;
  inFlightFlush = null;
  quotaCircuitOpenUntil = 0;
  upstashTransientCooldownUntil = 0;
  dbFallbackCircuitOpenUntil = 0;
  hasWrittenFallbackInProcess = false;
  (globalThis as Record<string, unknown>)[UPSTASH_QUOTA_GLOBAL_KEY] = 0;
  clearTrailingFlushTimer();
}
