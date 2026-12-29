/**
 * Zero-dependency helpers for per-ad viewer & click location distribution.
 * Bounded cardinality: country codes are strictly validated against ISO-3166-1
 * alpha-2 (+ "XX" for unknown) so attacker-supplied headers cannot bloat Redis
 * or Postgres JSONB. Region codes follow `CC-RR` (1-3 alnum subdivision chars)
 * and are capped at MAX_GEO_REGION_KEYS per ad with tail folding into `__OTHER__`.
 */
import { computeBufferShardIndex, getRedisBufferShardCount, parseRedisBufferShardCount } from "../redis/clusterKeys";

export const REDIS_GEO_HASH_TAG = "ad_geo";
export const MAX_GEO_COUNTRY_KEYS = 260;
export const MAX_GEO_REGION_KEYS = 100;
export const GEO_OTHER_BUCKET = "__OTHER__";
export const GEO_UNKNOWN_COUNTRY = "XX";

const ISO_ALPHA2_CODES_CSV =
  "AD,AE,AF,AG,AI,AL,AM,AO,AQ,AR,AS,AT,AU,AW,AX,AZ,BA,BB,BD,BE,BF,BG,BH,BI,BJ,BL,BM,BN,BO,BQ,BR,BS,BT,BV,BW,BY,BZ,CA,CC,CD,CF,CG,CH,CI,CK,CL,CM,CN,CO,CR,CU,CV,CW,CX,CY,CZ,DE,DJ,DK,DM,DO,DZ,EC,EE,EG,EH,ER,ES,ET,FI,FJ,FK,FM,FO,FR,GA,GB,GD,GE,GF,GG,GH,GI,GL,GM,GN,GP,GQ,GR,GS,GT,GU,GW,GY,HK,HM,HN,HR,HT,HU,ID,IE,IL,IM,IN,IO,IQ,IR,IS,IT,JE,JM,JO,JP,KE,KG,KH,KI,KM,KN,KP,KR,KW,KY,KZ,LA,LB,LC,LI,LK,LR,LS,LT,LU,LV,LY,MA,MC,MD,ME,MF,MG,MH,MK,ML,MM,MN,MO,MP,MQ,MR,MS,MT,MU,MV,MW,MX,MY,MZ,NA,NC,NE,NF,NG,NI,NL,NO,NP,NR,NU,NZ,OM,PA,PE,PF,PG,PH,PK,PL,PM,PN,PR,PS,PT,PW,PY,QA,RE,RO,RS,RU,RW,SA,SB,SC,SD,SE,SG,SH,SI,SJ,SK,SL,SM,SN,SO,SR,SS,ST,SV,SX,SY,SZ,TC,TD,TF,TG,TH,TJ,TK,TL,TM,TN,TO,TR,TT,TV,TW,TZ,UA,UG,UM,US,UY,UZ,VA,VC,VE,VG,VI,VN,VU,WF,WS,YE,YT,ZA,ZM,ZW";

export const VALID_ISO_COUNTRY_CODES: ReadonlySet<string> = new Set(ISO_ALPHA2_CODES_CSV.split(","));

const NG_STATE_LABELS: Readonly<Record<string, string>> = {
  AB: "Abia",
  AD: "Adamawa",
  AK: "Akwa Ibom",
  AN: "Anambra",
  BA: "Bauchi",
  BY: "Bayelsa",
  BE: "Benue",
  BO: "Borno",
  CR: "Cross River",
  DE: "Delta",
  EB: "Ebonyi",
  ED: "Edo",
  EK: "Ekiti",
  EN: "Enugu",
  FC: "Abuja (FCT)",
  GO: "Gombe",
  IM: "Imo",
  JI: "Jigawa",
  KD: "Kaduna",
  KN: "Kano",
  KT: "Katsina",
  KE: "Kebbi",
  KO: "Kogi",
  KW: "Kwara",
  LA: "Lagos",
  NA: "Nasarawa",
  NI: "Niger",
  OG: "Ogun",
  ON: "Ondo",
  OS: "Osun",
  OY: "Oyo",
  PL: "Plateau",
  RI: "Rivers",
  SO: "Sokoto",
  TA: "Taraba",
  YO: "Yobe",
  ZA: "Zamfara",
};

const REGION_CODE_RE = /^[A-Z0-9]{1,3}$/;
const COMPOSITE_REGION_RE = /^[A-Z]{2}-[A-Z0-9]{1,3}$/;

export interface ViewerGeo {
  country: string;
  region: string | null;
}

export type GeoEventKind = "view" | "click";

export interface GeoCountMapBundle {
  views: Record<string, number>;
  clicks: Record<string, number>;
  regionViews: Record<string, number>;
  regionClicks: Record<string, number>;
}

export interface GeoBucketKeys {
  shardTag: string;
  dirtyKey: string;
  processingIndexKey: string;
  viewsKey: string;
  clicksKey: string;
  regionViewsKey: string;
  regionClicksKey: string;
  procKey: (batchId: string, kind: "v" | "c" | "rv" | "rc") => string;
}

export interface GeoDistributionRow {
  code: string;
  label: string;
  views: number;
  clicks: number;
  viewSharePct: number;
  clickSharePct: number;
  ctr: number | null;
}

export interface GeoDistributionSummary {
  totalLocatedViews: number;
  totalLocatedClicks: number;
  totalLocatedRegionViews: number;
  totalLocatedRegionClicks: number;
  uniqueCountries: number;
  uniqueRegions: number;
  topCountry: GeoDistributionRow | null;
  topClickCountry: GeoDistributionRow | null;
  topRegion: GeoDistributionRow | null;
  countries: GeoDistributionRow[];
  regions: GeoDistributionRow[];
}

type HeadersCarrier = Pick<Request, "headers"> | Headers | null | undefined;

function extractHeaders(input: HeadersCarrier): Headers | null {
  if (!input) return null;
  if (typeof (input as Headers).get === "function") return input as Headers;
  const maybeHeaders = (input as Pick<Request, "headers">).headers;
  if (maybeHeaders && typeof maybeHeaders.get === "function") return maybeHeaders;
  return null;
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeGeoCountryCode(raw: unknown): string {
  if (typeof raw !== "string") return GEO_UNKNOWN_COUNTRY;
  const cleaned = safeDecode(raw)
    .replace(/[\u0000-\u001F\u007F|]+/g, "")
    .trim()
    .toUpperCase();
  if (!cleaned) return GEO_UNKNOWN_COUNTRY;
  return VALID_ISO_COUNTRY_CODES.has(cleaned) ? cleaned : GEO_UNKNOWN_COUNTRY;
}

export function normalizeGeoRegionCode(country: string, rawRegion: unknown): string | null {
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

export function extractViewerGeoFromHeaders(reqOrHeaders: HeadersCarrier): ViewerGeo {
  const headers = extractHeaders(reqOrHeaders);
  if (!headers) return { country: GEO_UNKNOWN_COUNTRY, region: null };

  const rawCountry =
    headers.get("x-vercel-ip-country") ||
    headers.get("cf-ipcountry") ||
    "";
  const country = normalizeGeoCountryCode(rawCountry);
  if (country === GEO_UNKNOWN_COUNTRY) {
    return { country, region: null };
  }

  const rawRegion =
    headers.get("x-vercel-ip-country-region") ||
    headers.get("cf-region-code") ||
    "";
  const region = normalizeGeoRegionCode(country, rawRegion);
  return { country, region };
}

export function resolveGeoKeysForShardTag(shardTag: string, adId: string): GeoBucketKeys {
  const base = `buf:{${shardTag}}`;
  return {
    shardTag,
    dirtyKey: `${base}:dirty`,
    processingIndexKey: `${base}:processing_index`,
    viewsKey: `${base}:v:${adId}`,
    clicksKey: `${base}:c:${adId}`,
    regionViewsKey: `${base}:rv:${adId}`,
    regionClicksKey: `${base}:rc:${adId}`,
    procKey: (batchId: string, kind: "v" | "c" | "rv" | "rc") =>
      `${base}:processing:${batchId}:${kind}:${adId}`,
  };
}

export function resolveGeoShardTagForAd(adId: string, shardCount?: number): string {
  const count =
    shardCount !== undefined ? parseRedisBufferShardCount(shardCount) : getRedisBufferShardCount();
  if (count <= 1) return REDIS_GEO_HASH_TAG;
  return `${REDIS_GEO_HASH_TAG}:s${computeBufferShardIndex(adId, count)}`;
}

export function resolveGeoBucketKeys(adId: string, shardCount?: number): GeoBucketKeys {
  return resolveGeoKeysForShardTag(resolveGeoShardTagForAd(adId, shardCount), adId);
}

/**
 * Returns legacy unsharded tag plus all configured shard tags so reads & flush
 * always cover rolling shard-count transitions without missing buffered deltas.
 */
export function getGeoShardTags(shardCount?: number): string[] {
  const count =
    shardCount !== undefined ? parseRedisBufferShardCount(shardCount) : getRedisBufferShardCount();
  if (count <= 1) return [REDIS_GEO_HASH_TAG];
  const tags: string[] = [REDIS_GEO_HASH_TAG];
  for (let i = 0; i < count; i++) {
    tags.push(`${REDIS_GEO_HASH_TAG}:s${i}`);
  }
  return tags;
}

export function getGeoReadTagsForAd(adId: string, shardCount?: number): string[] {
  const routed = resolveGeoShardTagForAd(adId, shardCount);
  if (routed === REDIS_GEO_HASH_TAG) return [REDIS_GEO_HASH_TAG];
  return [REDIS_GEO_HASH_TAG, routed];
}

export interface GeoPipelinePlan {
  adId: string;
  countryKey: string;
  country: string;
  regionKey: string | null;
  region: string | null;
  dirtyKey: string;
  delta: number;
  cmdCount: number;
}

export interface GeoDeltaPatch {
  country: boolean;
  region: boolean;
  dirty: boolean;
  delta: number;
}

export interface GeoPipelineOutcome {
  allCommitted: boolean;
  countryOk: boolean;
  regionOk: boolean;
  dirtyOk: boolean;
  succeeded: { country: boolean; region: boolean; dirty: boolean };
  missing: { country: boolean; region: boolean; dirty: boolean };
}

export function getGeoPipelinePlan(
  adId: string,
  geo: ViewerGeo | null | undefined,
  kind: GeoEventKind,
  delta = 1,
  shardCount?: number
): GeoPipelinePlan | null {
  const cleanAdId = String(adId || "").trim();
  const safeDelta = Math.trunc(Number(delta) || 0);
  if (!cleanAdId || !geo || safeDelta === 0) return null;
  const country = normalizeGeoCountryCode(geo.country);
  const region = normalizeGeoRegionCode(country, geo.region);
  const keys = resolveGeoBucketKeys(cleanAdId, shardCount);
  const countryKey = kind === "click" ? keys.clicksKey : keys.viewsKey;
  const regionKey = region
    ? kind === "click"
      ? keys.regionClicksKey
      : keys.regionViewsKey
    : null;
  const cmdCount = 1 + (regionKey ? 1 : 0) + (safeDelta > 0 ? 1 : 0);
  return {
    adId: cleanAdId,
    countryKey,
    country,
    regionKey,
    region,
    dirtyKey: keys.dirtyKey,
    delta: safeDelta,
    cmdCount,
  };
}

/**
 * Inspects the slice of pipeline replies corresponding to a `queueGeoCommandsOnPipe` call.
 * Treats shortened/missing entries as uncommitted so dropped commands are never silently lost,
 * and marks `dirty` missing whenever either counter still needs a retry.
 */
export function analyzeGeoPipelineTail(
  plan: GeoPipelinePlan,
  tail: ReadonlyArray<unknown> | null | undefined
): GeoPipelineOutcome {
  const hasRegion = Boolean(plan.regionKey && plan.region);
  const expectsDirty = plan.delta > 0;
  const isOk = (idx: number): boolean => {
    if (!Array.isArray(tail) || idx < 0 || idx >= tail.length) return false;
    const entry = tail[idx];
    return Array.isArray(entry) && !entry[0];
  };
  const countryOk = isOk(0);
  const regionOk = hasRegion ? isOk(1) : false;
  const dirtyIdx = hasRegion ? 2 : 1;
  const dirtyOk = expectsDirty ? isOk(dirtyIdx) : false;

  const missingCountry = !countryOk;
  const missingRegion = hasRegion && !regionOk;
  // Always re-SADD dirty whenever any counter increment is retried so a concurrent flush
  // cannot strand the retried write without its dirty index entry.
  const missingDirty = expectsDirty && (!dirtyOk || missingCountry || missingRegion);

  return {
    allCommitted: !missingCountry && !missingRegion && !missingDirty,
    countryOk,
    regionOk,
    dirtyOk,
    succeeded: {
      country: countryOk,
      region: regionOk,
      dirty: dirtyOk,
    },
    missing: {
      country: missingCountry,
      region: missingRegion,
      dirty: missingDirty,
    },
  };
}

/**
 * Appends HINCRBY + SADD dirty commands onto an ioredis pipeline.
 * SADD is intentionally placed AFTER HINCRBY so a concurrent flush cannot pop
 * and discard an empty dirty entry before HINCRBY lands.
 */
export function queueGeoCommandsOnPipe(
  pipe: { hincrby?: (key: string, field: string, inc: number) => unknown; sadd?: (key: string, member: string) => unknown },
  adId: string,
  geo: ViewerGeo | null | undefined,
  kind: GeoEventKind,
  delta = 1,
  shardCount?: number
): boolean {
  const plan = getGeoPipelinePlan(adId, geo, kind, delta, shardCount);
  if (!plan) return false;
  if (typeof pipe?.hincrby !== "function" || typeof pipe?.sadd !== "function") return false;
  pipe.hincrby(plan.countryKey, plan.country, plan.delta);
  if (plan.regionKey && plan.region) {
    pipe.hincrby(plan.regionKey, plan.region, plan.delta);
  }
  if (plan.delta > 0) {
    pipe.sadd(plan.dirtyKey, plan.adId);
  }
  return true;
}

export function normalizeGeoCountMap(raw: unknown): Record<string, number> {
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
    if (Number.isFinite(n) && n > 0) {
      out[key] = (out[key] || 0) + n;
    }
  }
  return out;
}

export function sanitizeGeoCountryMap(raw: unknown): Record<string, number> {
  const normalized = normalizeGeoCountMap(raw);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(normalized)) {
    const code = k === GEO_OTHER_BUCKET ? GEO_OTHER_BUCKET : normalizeGeoCountryCode(k);
    out[code] = (out[code] || 0) + v;
  }
  return out;
}

export function sanitizeGeoRegionMap(raw: unknown): Record<string, number> {
  const normalized = normalizeGeoCountMap(raw);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(normalized)) {
    if (k === GEO_OTHER_BUCKET || COMPOSITE_REGION_RE.test(k)) {
      out[k] = (out[k] || 0) + v;
    } else {
      out[GEO_OTHER_BUCKET] = (out[GEO_OTHER_BUCKET] || 0) + v;
    }
  }
  return capGeoMapWithOther(out, MAX_GEO_REGION_KEYS);
}

export function capGeoMapWithOther(
  map: Record<string, number>,
  maxKeys: number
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
    if (k === GEO_OTHER_BUCKET) {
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
  if (otherSum > 0) out[GEO_OTHER_BUCKET] = otherSum;
  return out;
}

export function mergeGeoCountMaps(
  base: Record<string, number> | null | undefined,
  delta: Record<string, number> | null | undefined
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

export function mergeMonotonicGeoMaps(
  prev: unknown,
  next: unknown
): Record<string, number> {
  const prevMap = normalizeGeoCountMap(prev);
  const nextMap = normalizeGeoCountMap(next);
  const out: Record<string, number> = { ...nextMap };
  for (const [k, v] of Object.entries(prevMap)) {
    if (v > (out[k] || 0)) out[k] = v;
  }
  return out;
}

export function formatGeoCountryLabel(code: string): string {
  const clean = String(code || GEO_UNKNOWN_COUNTRY).trim().toUpperCase();
  if (clean === GEO_OTHER_BUCKET) return "Other locations";
  if (!clean || clean === GEO_UNKNOWN_COUNTRY || clean === "UNKNOWN") return "Unknown region";
  try {
    const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
    return regionNames.of(clean) || clean;
  } catch {
    return clean;
  }
}

export function formatGeoRegionLabel(regionCode: string): string {
  const clean = String(regionCode || "").trim().toUpperCase();
  if (clean === GEO_OTHER_BUCKET) return "Other states/regions";
  if (!clean) return "Unknown";
  const sep = clean.indexOf("-");
  if (sep <= 0) return formatGeoCountryLabel(clean);
  const cc = clean.slice(0, sep);
  const rr = clean.slice(sep + 1);
  if (cc === "NG" && NG_STATE_LABELS[rr]) {
    return `${NG_STATE_LABELS[rr]}, Nigeria`;
  }
  return `${rr}, ${formatGeoCountryLabel(cc)}`;
}

function buildRows(
  viewsMap: Record<string, number>,
  clicksMap: Record<string, number>,
  labelFn: (code: string) => string,
  sortBy: "views" | "clicks"
): { rows: GeoDistributionRow[]; totalViews: number; totalClicks: number } {
  const keys = new Set<string>([...Object.keys(viewsMap), ...Object.keys(clicksMap)]);
  let totalViews = 0;
  let totalClicks = 0;
  for (const k of keys) {
    totalViews += Math.max(0, Math.floor(Number(viewsMap[k] || 0)));
    totalClicks += Math.max(0, Math.floor(Number(clicksMap[k] || 0)));
  }

  const rows: GeoDistributionRow[] = [];
  for (const code of keys) {
    const views = Math.max(0, Math.floor(Number(viewsMap[code] || 0)));
    const clicks = Math.max(0, Math.floor(Number(clicksMap[code] || 0)));
    if (views <= 0 && clicks <= 0) continue;
    rows.push({
      code,
      label: labelFn(code),
      views,
      clicks,
      viewSharePct: totalViews > 0 ? Number(((views / totalViews) * 100).toFixed(1)) : 0,
      clickSharePct: totalClicks > 0 ? Number(((clicks / totalClicks) * 100).toFixed(1)) : 0,
      ctr: views > 0 ? Number(((clicks / views) * 100).toFixed(2)) : null,
    });
  }

  rows.sort((a, b) => {
    const primaryDiff = sortBy === "clicks" ? b.clicks - a.clicks : b.views - a.views;
    if (primaryDiff !== 0) return primaryDiff;
    const secondaryDiff = sortBy === "clicks" ? b.views - a.views : b.clicks - a.clicks;
    if (secondaryDiff !== 0) return secondaryDiff;
    return a.label.localeCompare(b.label);
  });

  return { rows, totalViews, totalClicks };
}

export function buildGeoDistributionSummary(
  rawViews: unknown,
  rawClicks: unknown,
  rawRegionViews?: unknown,
  rawRegionClicks?: unknown,
  sortBy: "views" | "clicks" = "views"
): GeoDistributionSummary {
  const viewsMap = normalizeGeoCountMap(rawViews);
  const clicksMap = normalizeGeoCountMap(rawClicks);
  const regionViewsMap = normalizeGeoCountMap(rawRegionViews);
  const regionClicksMap = normalizeGeoCountMap(rawRegionClicks);

  const countryBuilt = buildRows(viewsMap, clicksMap, formatGeoCountryLabel, sortBy);
  const regionBuilt = buildRows(regionViewsMap, regionClicksMap, formatGeoRegionLabel, sortBy);

  const topCountry =
    countryBuilt.rows.length > 0
      ? [...countryBuilt.rows].sort((a, b) => b.views - a.views || b.clicks - a.clicks)[0]
      : null;
  const topClickCountry =
    countryBuilt.rows.some((r) => r.clicks > 0)
      ? [...countryBuilt.rows].sort((a, b) => b.clicks - a.clicks || b.views - a.views)[0]
      : null;
  const topRegion =
    regionBuilt.rows.length > 0
      ? [...regionBuilt.rows].sort((a, b) => b.views - a.views || b.clicks - a.clicks)[0]
      : null;

  return {
    totalLocatedViews: countryBuilt.totalViews,
    totalLocatedClicks: countryBuilt.totalClicks,
    totalLocatedRegionViews: regionBuilt.totalViews,
    totalLocatedRegionClicks: regionBuilt.totalClicks,
    uniqueCountries: countryBuilt.rows.filter((r) => r.code !== GEO_OTHER_BUCKET).length,
    uniqueRegions: regionBuilt.rows.filter((r) => r.code !== GEO_OTHER_BUCKET).length,
    topCountry,
    topClickCountry,
    topRegion,
    countries: countryBuilt.rows,
    regions: regionBuilt.rows,
  };
}

export function aggregateGeoAcrossAds(
  ads: Array<Record<string, any> | null | undefined>
): GeoCountMapBundle {
  let views: Record<string, number> = {};
  let clicks: Record<string, number> = {};
  let regionViews: Record<string, number> = {};
  let regionClicks: Record<string, number> = {};
  const seenIds = new Set<string>();

  for (const ad of ads || []) {
    if (!ad) continue;
    const id = ad.id ? String(ad.id).trim() : "";
    if (id) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
    }
    views = mergeGeoCountMaps(views, normalizeGeoCountMap(ad.geo_views));
    clicks = mergeGeoCountMaps(clicks, normalizeGeoCountMap(ad.geo_clicks));
    regionViews = mergeGeoCountMaps(regionViews, normalizeGeoCountMap(ad.geo_region_views));
    regionClicks = mergeGeoCountMaps(regionClicks, normalizeGeoCountMap(ad.geo_region_clicks));
  }

  return {
    views,
    clicks,
    regionViews: capGeoMapWithOther(regionViews, MAX_GEO_REGION_KEYS),
    regionClicks: capGeoMapWithOther(regionClicks, MAX_GEO_REGION_KEYS),
  };
}
