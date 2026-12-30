// Shared zero-per-request-DB-cost traffic telemetry writer for Supabase Edge Functions.
// Mirrors lib/analytics/trafficTelemetry.ts keys & coalesced batching exactly so Web + iOS + Android
// aggregate seamlessly with 50x-500x fewer Upstash commands under viral spikes.
// Falls back to sharded additive Postgres RPC (`increment_traffic_fallback_batch_atomic`) when
// Upstash REST is unconfigured, quota-exhausted (402/429/OOM), or unreachable.
import { isUpstashQuotaCircuitOpen, upstashPipeline } from "./rateLimit.ts";

const TRAFFIC_REDIS_TTL_SEC = 40 * 24 * 60 * 60;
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

interface EdgeDayDeltaBuffer {
  pv: number;
  web: number;
  ios: number;
  android: number;
  countries: Map<string, number>;
  cities: Map<string, number>;
  visitorHashes: Set<string>;
}

const pendingByDay = new Map<string, EdgeDayDeltaBuffer>();
const emittedCountriesByDay = new Map<string, Set<string>>();
const emittedCitiesByDay = new Map<string, Set<string>>();
const expireSentKeys = new Set<string>();
let pendingEventCount = 0;
let lastFlushAttemptAt = 0;
let inFlightFlush: Promise<void> | null = null;
let trailingFlushTimer: ReturnType<typeof setTimeout> | null = null;
let upstashTransientCooldownUntil = 0;
let dbFallbackCircuitOpenUntil = 0;

function isEdgeUpstashTemporarilyUnavailable(nowMs = Date.now()): boolean {
  return isUpstashQuotaCircuitOpen() || nowMs < upstashTransientCooldownUntil;
}

function createEmptyEdgeDayBuffer(): EdgeDayDeltaBuffer {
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
        void flushPendingEdgeTrafficTelemetry();
      }
    }, Math.max(250, delayMs));
    const t = trailingFlushTimer as unknown as { unref?: () => void };
    if (t && typeof t.unref === "function") {
      t.unref();
    }
  } catch {
    trailingFlushTimer = null;
  }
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

function getPlatform(req: Request): "web" | "ios" | "android" {
  const p = (req.headers.get("x-client-platform") || "").toLowerCase().trim();
  if (p === "ios") return "ios";
  if (p === "android") return "android";
  return "web";
}

function getOrCreateDayBuffer(dayKey: string): EdgeDayDeltaBuffer {
  let buf = pendingByDay.get(dayKey);
  if (!buf) {
    if (pendingByDay.size >= MAX_PENDING_DAYS) {
      const oldest = pendingByDay.keys().next().value;
      if (oldest) {
        const dropped = pendingByDay.get(oldest);
        if (dropped) pendingEventCount = Math.max(0, pendingEventCount - dropped.pv);
        pendingByDay.delete(oldest);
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
  dayKey: string,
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
  maxKeys: number,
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

function drainPendingSnapshot(): Array<[string, EdgeDayDeltaBuffer]> {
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

async function computeDailyVisitorHash(
  req: Request,
  dayKey: string,
  userIdHint?: string,
): Promise<string> {
  const ip =
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-real-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",").pop()?.trim() ||
    "";
  const ua = (req.headers.get("user-agent") || "").slice(0, 120);
  const raw = `${dayKey}|${userIdHint || ip}|${ua}`;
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

interface EdgeTrackedCmdRef {
  cmdIndex: number;
  dayKey: string;
  kind: "pv" | "web" | "ios" | "android" | "country" | "city" | "expire";
  key?: string;
  delta?: number;
}

async function sendEdgeBatchToUpstash(
  snapshot: Array<[string, EdgeDayDeltaBuffer]>,
): Promise<{ allApplied: boolean; unapplied: Array<[string, EdgeDayDeltaBuffer]> }> {
  const commands: Array<Array<string | number>> = [];
  const refs: EdgeTrackedCmdRef[] = [];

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
  const res = await upstashPipeline(commands, 1500, { returnPartialOnQuota: true });
  if (!Array.isArray(res) || res.length === 0) {
    if (!isUpstashQuotaCircuitOpen()) {
      upstashTransientCooldownUntil = Date.now() + UPSTASH_TRANSIENT_COOLDOWN_MS;
    }
    return { allApplied: false, unapplied: snapshot };
  }

  const unappliedMap = new Map<string, EdgeDayDeltaBuffer>();
  const ensureUnapplied = (dayKey: string): EdgeDayDeltaBuffer => {
    let b = unappliedMap.get(dayKey);
    if (!b) {
      b = createEmptyEdgeDayBuffer();
      unappliedMap.set(dayKey, b);
    }
    return b;
  };

  for (const ref of refs) {
    const item = ref.cmdIndex >= 0 && ref.cmdIndex < res.length ? res[ref.cmdIndex] : null;
    const ok = Boolean(item && !item.error);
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
      b.pv > 0 || b.web > 0 || b.ios > 0 || b.android > 0 || b.countries.size > 0 || b.cities.size > 0,
  );
  return { allApplied: unapplied.length === 0, unapplied };
}

async function sendEdgeBatchToPostgresFallback(
  snapshot: Array<[string, EdgeDayDeltaBuffer]>,
): Promise<boolean> {
  if (Date.now() < dbFallbackCircuitOpenUntil) return false;
  const supabaseUrl = (Deno.env.get("SUPABASE_URL") || "").trim();
  const serviceKey = (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "").trim();
  if (!supabaseUrl || !serviceKey) return false;

  const activeEntries = snapshot.filter(
    ([, buf]) =>
      buf.pv > 0 ||
      buf.web > 0 ||
      buf.ios > 0 ||
      buf.android > 0 ||
      buf.countries.size > 0 ||
      buf.cities.size > 0,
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

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1800);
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
        signal: controller.signal,
      },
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
        Date.now() +
        (missingRpc ? DB_FALLBACK_MISSING_RPC_COOLDOWN_MS : DB_FALLBACK_CIRCUIT_COOLDOWN_MS);
      return false;
    }
    return true;
  } catch {
    dbFallbackCircuitOpenUntil = Date.now() + DB_FALLBACK_CIRCUIT_COOLDOWN_MS;
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export async function flushPendingEdgeTrafficTelemetry(options?: { drain?: boolean }): Promise<void> {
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
      const upstashUrl = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
      const upstashToken = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
      const canUseUpstash = Boolean(
        upstashUrl && upstashToken && !isEdgeUpstashTemporarilyUnavailable(),
      );

      let pendingForFallback = snapshot;
      if (canUseUpstash) {
        const upstashRes = await sendEdgeBatchToUpstash(snapshot);
        if (upstashRes.allApplied) return;
        pendingForFallback = upstashRes.unapplied;
      }

      if (pendingForFallback.length > 0) {
        await sendEdgeBatchToPostgresFallback(pendingForFallback);
      }
    } catch {
      // Telemetry must never disrupt Edge responses
    }
  })().finally(() => {
    inFlightFlush = null;
  });

  inFlightFlush = task;
  await task;

  if (options?.drain && pendingByDay.size > 0) {
    await flushPendingEdgeTrafficTelemetry({ drain: false });
  }
}

export function resetEdgeTrafficTelemetryForTest(): void {
  pendingByDay.clear();
  emittedCountriesByDay.clear();
  emittedCitiesByDay.clear();
  expireSentKeys.clear();
  pendingEventCount = 0;
  lastFlushAttemptAt = 0;
  inFlightFlush = null;
  upstashTransientCooldownUntil = 0;
  dbFallbackCircuitOpenUntil = 0;
  clearTrailingFlushTimer();
}

export function scheduleEdgeTrafficRecord(
  req: Request,
  userIdHint?: string,
): void {
  const task = (async () => {
    try {
      const nowMs = Date.now();
      const dayKey = new Date(nowMs).toISOString().slice(0, 10);
      const platform = getPlatform(req);
      const countryRaw =
        req.headers.get("cf-ipcountry") ||
        req.headers.get("x-vercel-ip-country") ||
        "XX";
      const country = normalizeCountryCode(countryRaw);
      const cityRaw =
        req.headers.get("cf-ipcity") ||
        req.headers.get("x-vercel-ip-city") ||
        "";
      const city = sanitizeGeoToken(cityRaw, 48);
      const visitorHash = await computeDailyVisitorHash(req, dayKey, userIdHint);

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

      const upstashUrl = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
      const upstashToken = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
      const usingFallback = !upstashUrl || !upstashToken || isEdgeUpstashTemporarilyUnavailable(nowMs);
      const activeIntervalMs = usingFallback ? FALLBACK_FLUSH_INTERVAL_MS : FLUSH_COALESCE_INTERVAL_MS;

      if (
        !inFlightFlush &&
        (usingFallback
          ? nowMs - lastFlushAttemptAt >= activeIntervalMs
          : pendingEventCount >= FLUSH_BATCH_THRESHOLD ||
            nowMs - lastFlushAttemptAt >= activeIntervalMs)
      ) {
        await flushPendingEdgeTrafficTelemetry();
      } else if (!inFlightFlush) {
        scheduleTrailingFlush(Math.max(250, activeIntervalMs - (nowMs - lastFlushAttemptAt)));
      }
    } catch {
      // Telemetry must never disrupt Edge responses
    }
  })();

  // deno-lint-ignore no-explicit-any
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime && typeof runtime.waitUntil === "function") {
    try {
      runtime.waitUntil(task);
      return;
    } catch {
      // Fall through to detached promise
    }
  }
  task.catch(() => null);
}
