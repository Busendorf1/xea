// supabase/functions/_shared/geoDistribution.ts
// Zero-dependency Deno mirror of `lib/ads/geoDistribution.ts` ensuring identical
// Redis Cluster hash-tagged keys, sharding, and bounded ISO geo sanitization across Web & Edge.
import {
  computeBufferShardIndexEdge,
  getRedisBufferShardCountEdge,
  parseRedisBufferShardCountEdge,
} from "./bufferShards.ts";
import { upstashPipeline } from "./rateLimit.ts";

export const REDIS_GEO_HASH_TAG = "ad_geo";
export const MAX_GEO_REGION_KEYS_EDGE = 100;
export const GEO_OTHER_BUCKET_EDGE = "__OTHER__";
export const GEO_UNKNOWN_COUNTRY = "XX";

const FALLBACK_MAX_INFLIGHT_EDGE = 4;
const FALLBACK_MISSING_RPC_BACKOFF_MS_EDGE = 30_000;
const FALLBACK_ERROR_BACKOFF_MS_EDGE = 5_000;

let fallbackInflightEdge = 0;
let fallbackBackoffUntilEdge = 0;

export function resetAdGeoFallbackStateForTestEdge(): void {
  fallbackInflightEdge = 0;
  fallbackBackoffUntilEdge = 0;
}

function isMissingGeoRpcErrorEdge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: unknown; message?: unknown };
  const code = String(anyErr.code || "");
  const msg = String(anyErr.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist")
  );
}

const ISO_ALPHA2_CODES_CSV =
  "AD,AE,AF,AG,AI,AL,AM,AO,AQ,AR,AS,AT,AU,AW,AX,AZ,BA,BB,BD,BE,BF,BG,BH,BI,BJ,BL,BM,BN,BO,BQ,BR,BS,BT,BV,BW,BY,BZ,CA,CC,CD,CF,CG,CH,CI,CK,CL,CM,CN,CO,CR,CU,CV,CW,CX,CY,CZ,DE,DJ,DK,DM,DO,DZ,EC,EE,EG,EH,ER,ES,ET,FI,FJ,FK,FM,FO,FR,GA,GB,GD,GE,GF,GG,GH,GI,GL,GM,GN,GP,GQ,GR,GS,GT,GU,GW,GY,HK,HM,HN,HR,HT,HU,ID,IE,IL,IM,IN,IO,IQ,IR,IS,IT,JE,JM,JO,JP,KE,KG,KH,KI,KM,KN,KP,KR,KW,KY,KZ,LA,LB,LC,LI,LK,LR,LS,LT,LU,LV,LY,MA,MC,MD,ME,MF,MG,MH,MK,ML,MM,MN,MO,MP,MQ,MR,MS,MT,MU,MV,MW,MX,MY,MZ,NA,NC,NE,NF,NG,NI,NL,NO,NP,NR,NU,NZ,OM,PA,PE,PF,PG,PH,PK,PL,PM,PN,PR,PS,PT,PW,PY,QA,RE,RO,RS,RU,RW,SA,SB,SC,SD,SE,SG,SH,SI,SJ,SK,SL,SM,SN,SO,SR,SS,ST,SV,SX,SY,SZ,TC,TD,TF,TG,TH,TJ,TK,TL,TM,TN,TO,TR,TT,TV,TW,TZ,UA,UG,UM,US,UY,UZ,VA,VC,VE,VG,VI,VN,VU,WF,WS,YE,YT,ZA,ZM,ZW";

export const VALID_ISO_COUNTRY_CODES: ReadonlySet<string> = new Set(ISO_ALPHA2_CODES_CSV.split(","));
const REGION_CODE_RE = /^[A-Z0-9]{1,3}$/;
const COMPOSITE_REGION_RE = /^[A-Z]{2}-[A-Z0-9]{1,3}$/;

export interface ViewerGeoEdge {
  country: string;
  region: string | null;
}

export type GeoEventKindEdge = "view" | "click";

export interface GeoBucketKeysEdge {
  shardTag: string;
  dirtyKey: string;
  viewsKey: string;
  clicksKey: string;
  regionViewsKey: string;
  regionClicksKey: string;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeGeoCountryCodeEdge(raw: unknown): string {
  if (typeof raw !== "string") return GEO_UNKNOWN_COUNTRY;
  const cleaned = safeDecode(raw)
    .replace(/[\u0000-\u001F\u007F|]+/g, "")
    .trim()
    .toUpperCase();
  if (!cleaned) return GEO_UNKNOWN_COUNTRY;
  return VALID_ISO_COUNTRY_CODES.has(cleaned) ? cleaned : GEO_UNKNOWN_COUNTRY;
}

export function normalizeGeoRegionCodeEdge(country: string, rawRegion: unknown): string | null {
  if (country === GEO_UNKNOWN_COUNTRY || !VALID_ISO_COUNTRY_CODES.has(country)) return null;
  if (typeof rawRegion !== "string") return null;
  const cleaned = safeDecode(rawRegion)
    .replace(/[\u0000-\u001F\u007F|]+/g, "")
    .trim()
    .toUpperCase();
  if (!cleaned) return null;
  if (COMPOSITE_REGION_RE.test(cleaned)) {
    return cleaned.startsWith(`${country}-`) ? cleaned : null;
  }
  if (cleaned.includes("-") || !REGION_CODE_RE.test(cleaned)) return null;
  return `${country}-${cleaned}`;
}

export function extractViewerGeoFromHeadersEdge(req?: Request | Headers | null): ViewerGeoEdge {
  const headers =
    req && typeof (req as Headers).get === "function"
      ? (req as Headers)
      : req && typeof (req as Request).headers?.get === "function"
      ? (req as Request).headers
      : null;
  if (!headers) return { country: GEO_UNKNOWN_COUNTRY, region: null };

  const rawCountry = headers.get("cf-ipcountry") || headers.get("x-vercel-ip-country") || "";
  const country = normalizeGeoCountryCodeEdge(rawCountry);
  if (country === GEO_UNKNOWN_COUNTRY) return { country, region: null };

  const rawRegion = headers.get("cf-region-code") || headers.get("x-vercel-ip-country-region") || "";
  const region = normalizeGeoRegionCodeEdge(country, rawRegion);
  return { country, region };
}

export function resolveGeoShardTagForAdEdge(adId: string, shardCount?: number): string {
  const count =
    shardCount !== undefined
      ? parseRedisBufferShardCountEdge(shardCount)
      : getRedisBufferShardCountEdge();
  if (count <= 1) return REDIS_GEO_HASH_TAG;
  return `${REDIS_GEO_HASH_TAG}:s${computeBufferShardIndexEdge(adId, count)}`;
}

export function resolveGeoKeysForShardTagEdge(shardTag: string, adId: string): GeoBucketKeysEdge {
  const base = `buf:{${shardTag}}`;
  return {
    shardTag,
    dirtyKey: `${base}:dirty`,
    viewsKey: `${base}:v:${adId}`,
    clicksKey: `${base}:c:${adId}`,
    regionViewsKey: `${base}:rv:${adId}`,
    regionClicksKey: `${base}:rc:${adId}`,
  };
}

export function resolveGeoBucketKeysEdge(adId: string, shardCount?: number): GeoBucketKeysEdge {
  return resolveGeoKeysForShardTagEdge(resolveGeoShardTagForAdEdge(adId, shardCount), adId);
}

export function getGeoReadTagsForAdEdge(adId: string, shardCount?: number): string[] {
  const routed = resolveGeoShardTagForAdEdge(adId, shardCount);
  if (routed === REDIS_GEO_HASH_TAG) return [REDIS_GEO_HASH_TAG];
  return [REDIS_GEO_HASH_TAG, routed];
}

/**
 * Appends HINCRBY (+ optional region) + SADD dirty commands onto an Upstash pipeline.
 * SADD is placed AFTER HINCRBY so a concurrent flush never sees an empty dirty entry.
 */
export function buildGeoPipelineCommandsEdge(
  adId: string,
  geo: ViewerGeoEdge | null | undefined,
  kind: GeoEventKindEdge,
  delta = 1,
): Array<Array<string | number>> {
  const cleanAdId = String(adId || "").trim();
  const safeDelta = Math.trunc(Number(delta) || 0);
  if (!cleanAdId || !geo || safeDelta === 0) return [];
  const country = normalizeGeoCountryCodeEdge(geo.country);
  const region = normalizeGeoRegionCodeEdge(country, geo.region);
  const keys = resolveGeoBucketKeysEdge(cleanAdId);
  const cmds: Array<Array<string | number>> = [
    ["HINCRBY", kind === "click" ? keys.clicksKey : keys.viewsKey, country, safeDelta],
  ];
  if (region) {
    cmds.push([
      "HINCRBY",
      kind === "click" ? keys.regionClicksKey : keys.regionViewsKey,
      region,
      safeDelta,
    ]);
  }
  if (safeDelta > 0) {
    cmds.push(["SADD", keys.dirtyKey, cleanAdId]);
  }
  return cmds;
}

export function normalizeGeoCountMapEdge(raw: unknown): Record<string, number> {
  if (!raw) return {};
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "{}" || trimmed === "null") return {};
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = String(k || "").trim().toUpperCase();
    if (!key) continue;
    const n = Math.floor(Number(v));
    if (Number.isFinite(n) && n > 0) out[key] = (out[key] || 0) + n;
  }
  return out;
}

export function mergeGeoCountMapsEdge(
  base: Record<string, number> | null | undefined,
  delta: Record<string, number> | null | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (base && typeof base === "object") {
    for (const [k, v] of Object.entries(base)) {
      const n = Math.floor(Number(v));
      if (k && Number.isFinite(n) && n > 0) out[k] = n;
    }
  }
  if (delta && typeof delta === "object") {
    for (const [k, v] of Object.entries(delta)) {
      const n = Math.floor(Number(v));
      if (k && Number.isFinite(n) && n > 0) out[k] = (out[k] || 0) + n;
    }
  }
  return out;
}

export function capGeoMapWithOtherEdge(
  map: Record<string, number>,
  maxKeys: number,
): Record<string, number> {
  const entries = Object.entries(map).filter(([k, v]) => k && Number.isFinite(v) && v > 0);
  if (entries.length <= maxKeys) {
    const exact: Record<string, number> = {};
    for (const [k, v] of entries) exact[k] = v;
    return exact;
  }
  const safeMax = Math.max(2, Math.floor(maxKeys));
  let otherSum = 0;
  const regular = entries.filter(([k, v]) => {
    if (k === GEO_OTHER_BUCKET_EDGE) {
      otherSum += v;
      return false;
    }
    return true;
  });
  regular.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const keepCount = safeMax - 1;
  const out: Record<string, number> = {};
  for (let i = 0; i < regular.length; i++) {
    if (i < keepCount) out[regular[i][0]] = regular[i][1];
    else otherSum += regular[i][1];
  }
  if (otherSum > 0) out[GEO_OTHER_BUCKET_EDGE] = otherSum;
  return out;
}

export function sanitizeGeoRegionMapEdge(raw: unknown): Record<string, number> {
  const normalized = normalizeGeoCountMapEdge(raw);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(normalized)) {
    if (k === GEO_OTHER_BUCKET_EDGE || COMPOSITE_REGION_RE.test(k)) {
      out[k] = (out[k] || 0) + v;
    } else {
      out[GEO_OTHER_BUCKET_EDGE] = (out[GEO_OTHER_BUCKET_EDGE] || 0) + v;
    }
  }
  return capGeoMapWithOtherEdge(out, MAX_GEO_REGION_KEYS_EDGE);
}

function registerEdgeWaitUntil(task: Promise<void>): void {
  // deno-lint-ignore no-explicit-any
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime && typeof runtime.waitUntil === "function") {
    try {
      runtime.waitUntil(task);
    } catch {}
  }
}

async function execAdGeoFallbackEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  geo: ViewerGeoEdge | null | undefined,
  kind: GeoEventKindEdge,
  patch?: { country: boolean; region: boolean },
): Promise<void> {
  if (!supabase || typeof supabase.rpc !== "function" || !adId || !geo) return;
  const country = normalizeGeoCountryCodeEdge(geo.country);
  const region = normalizeGeoRegionCodeEdge(country, geo.region);
  const doCountry = patch ? Boolean(patch.country) : true;
  const doRegion = Boolean(region && (patch ? patch.region : true));
  if (!doCountry && !doRegion) return;
  const now = Date.now();
  if (now < fallbackBackoffUntilEdge || fallbackInflightEdge >= FALLBACK_MAX_INFLIGHT_EDGE) {
    return;
  }
  const row: Record<string, unknown> = {
    ad_id: adId,
    views: kind === "view" && doCountry ? { [country]: 1 } : {},
    clicks: kind === "click" && doCountry ? { [country]: 1 } : {},
    region_views: kind === "view" && doRegion && region ? { [region]: 1 } : {},
    region_clicks: kind === "click" && doRegion && region ? { [region]: 1 } : {},
  };
  fallbackInflightEdge += 1;
  try {
    const res = await Promise.resolve(supabase.rpc("flush_ad_geo_batch", { p_rows: [row] }));
    const effErr = res?.error ?? (res?.data && res.data.success === false ? { code: res.data.code, message: res.data.error } : null);
    if (effErr) {
      fallbackBackoffUntilEdge =
        Date.now() +
        (isMissingGeoRpcErrorEdge(effErr)
          ? FALLBACK_MISSING_RPC_BACKOFF_MS_EDGE
          : FALLBACK_ERROR_BACKOFF_MS_EDGE);
    }
  } catch (err) {
    fallbackBackoffUntilEdge =
      Date.now() +
      (isMissingGeoRpcErrorEdge(err)
        ? FALLBACK_MISSING_RPC_BACKOFF_MS_EDGE
        : FALLBACK_ERROR_BACKOFF_MS_EDGE);
  } finally {
    fallbackInflightEdge = Math.max(0, fallbackInflightEdge - 1);
  }
}

/**
 * Non-blocking direct DB fallback when Upstash Redis is unavailable during seen/click/poll.
 * Protected with an in-flight concurrency cap, error/42883 backoff, and EdgeRuntime.waitUntil
 * so unawaited fallback writes complete durably even after the HTTP response is sent.
 */
export function recordAdGeoFallbackEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  geo: ViewerGeoEdge | null | undefined,
  kind: GeoEventKindEdge,
): Promise<void> {
  const task = execAdGeoFallbackEdge(supabase, adId, geo, kind);
  registerEdgeWaitUntil(task);
  return task;
}

export function compensateGeoPipelineEdge(
  geoCmds: ReadonlyArray<ReadonlyArray<string | number>>,
  geoEntries: ReadonlyArray<{ error?: unknown } | null | undefined>,
): void {
  if (!Array.isArray(geoCmds) || geoCmds.length === 0 || !Array.isArray(geoEntries)) return;
  const compCmds: Array<Array<string | number>> = [];
  for (let i = 0; i < geoCmds.length; i++) {
    const cmd = geoCmds[i];
    const entry = geoEntries[i];
    if (cmd?.[0] === "HINCRBY" && entry && !entry.error) {
      const delta = Number(cmd[3]) || 0;
      if (delta !== 0) {
        compCmds.push(["HINCRBY", cmd[1], cmd[2], -delta]);
      }
    }
  }
  if (compCmds.length === 0) return;
  const task = Promise.resolve(upstashPipeline(compCmds)).then(() => undefined, () => undefined);
  registerEdgeWaitUntil(task);
}

export function reconcileGeoTailEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  geo: ViewerGeoEdge | null | undefined,
  kind: GeoEventKindEdge,
  geoCmds: ReadonlyArray<ReadonlyArray<string | number>>,
  geoEntries: ReadonlyArray<{ error?: unknown } | null | undefined>,
): void {
  if (!Array.isArray(geoCmds) || geoCmds.length === 0) return;
  let succeededCounters = 0;
  let allOk = true;
  let counterIdx = 0;
  const retryItems: Array<{ role: "country" | "region" | "dirty"; cmd: Array<string | number> }> = [];
  let dirtyCmd: Array<string | number> | null = null;
  let dirtyOk = false;

  for (let i = 0; i < geoCmds.length; i++) {
    const cmd = geoCmds[i];
    const entry = Array.isArray(geoEntries) ? geoEntries[i] : null;
    const ok = Boolean(entry && !entry.error);
    if (!ok) allOk = false;
    if (cmd?.[0] === "SADD") {
      dirtyCmd = [...cmd];
      dirtyOk = ok;
    } else if (cmd?.[0] === "HINCRBY") {
      const role: "country" | "region" = counterIdx === 0 ? "country" : "region";
      counterIdx += 1;
      if (ok) succeededCounters += 1;
      else retryItems.push({ role, cmd: [...cmd] });
    }
  }
  if (allOk) return;
  if (succeededCounters === 0) {
    recordAdGeoFallbackEdge(supabase, adId, geo, kind).catch(() => {});
    return;
  }
  if (dirtyCmd && (!dirtyOk || retryItems.length > 0)) {
    retryItems.push({ role: "dirty", cmd: dirtyCmd });
  }
  if (retryItems.length > 0) {
    const retryCmds = retryItems.map((item) => item.cmd);
    const task = Promise.resolve(upstashPipeline(retryCmds))
      .then((retryRes) => {
        let missingCountry = false;
        let missingRegion = false;
        for (let i = 0; i < retryItems.length; i++) {
          const item = retryItems[i];
          if (item.role === "dirty") continue;
          const entry = Array.isArray(retryRes) ? retryRes[i] : null;
          if (!entry || entry.error) {
            if (item.role === "country") missingCountry = true;
            else missingRegion = true;
          }
        }
        if (missingCountry || missingRegion) {
          return execAdGeoFallbackEdge(supabase, adId, geo, kind, {
            country: missingCountry,
            region: missingRegion,
          });
        }
      })
      .catch(() => {
        const missingCountry = retryItems.some((item) => item.role === "country");
        const missingRegion = retryItems.some((item) => item.role === "region");
        if (missingCountry || missingRegion) {
          return execAdGeoFallbackEdge(supabase, adId, geo, kind, {
            country: missingCountry,
            region: missingRegion,
          });
        }
      });
    registerEdgeWaitUntil(task);
  }
}

export function scheduleGeoDeltaEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  adId: string,
  geo: ViewerGeoEdge | null | undefined,
  kind: GeoEventKindEdge,
  useRedis: boolean,
): void {
  const cmds = useRedis ? buildGeoPipelineCommandsEdge(adId, geo, kind) : [];
  const task =
    cmds.length > 0
      ? upstashPipeline(cmds).then((res) => {
          const ok =
            Array.isArray(res) &&
            res.length >= cmds.length &&
            res.slice(0, cmds.length).every((r) => Boolean(r && !r.error));
          if (!ok) {
            if (Array.isArray(res) && res.length > 0) {
              reconcileGeoTailEdge(supabase, adId, geo, kind, cmds, res);
              return;
            }
            return execAdGeoFallbackEdge(supabase, adId, geo, kind);
          }
        }).catch(() => execAdGeoFallbackEdge(supabase, adId, geo, kind))
      : execAdGeoFallbackEdge(supabase, adId, geo, kind);

  registerEdgeWaitUntil(task);
  task.catch(() => null);
}
