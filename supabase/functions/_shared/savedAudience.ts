/**
 * Deno/Edge mirror of `lib/ads/savedAudience.ts`.
 * Keeps mobile app saved-audience filtering, validation, and feed retargeting in 100% parity with Web.
 */

import { delEdgeRedisKeys, upstashPipeline } from "./rateLimit.ts";

export const AUDIENCE_FLAG_EDGE = {
  VIEWED: 1,
  CLICKED_CTA: 2,
  BOOKMARKED: 4,
  PINNED: 8,
  PITCH_REQUESTED: 16,
  PITCHED: 32,
  INQUIRY_BOUGHT: 64,
  INQUIRY_TALKING: 128,
  INQUIRY_NOT_YET: 256,
  POLLED: 512,
  SHARED: 1024,
} as const;

const AUDIENCE_FLAG_ALL_MASK = 2047;
const CTA_CHANNEL_ALL_MASK = 2047;
const AD_CATEGORY_ALL_MASK = 63;
const MAX_SAVED_AUDIENCE_COUNT = 5_000_000;
const MAX_SAVED_FREQUENCY_CAP = 5_000_000;
const MAX_RECENCY_DAYS = 365;
const MAX_MIN_VIEWS = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const AUTO_BROADEN_REQUIRED_MESSAGE_EDGE =
  "Agree to auto-broaden for offline or removed accounts to use Saved Audience.";

export function isAutoBroadenDeclinedEdge(rawSpec: unknown): boolean {
  if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) return false;
  const obj = rawSpec as Record<string, unknown>;
  const mode = typeof obj.mode === "string" ? obj.mode.trim().toLowerCase() : "";
  if (mode === "off" || mode === "") return false;
  return obj.autoBroaden === false || obj.auto_broaden === false;
}

export type SavedAudienceModeEdge = "off" | "all" | "all_plus_new" | "custom";

export interface SavedAudienceFilterEdge {
  includeMask: number;
  anyMask: number;
  excludeMask: number;
  ctaMask: number;
  categoryMask: number;
  recencyDays: number | null;
  minViews: number;
}

export interface SavedAudienceSpecEdge extends SavedAudienceFilterEdge {
  mode: Exclude<SavedAudienceModeEdge, "off">;
  targetCount: number | null;
  includeNew: boolean;
  autoBroaden?: boolean;
  savedFrequencyCap: number;
  advertiserId?: string;
}

export interface SavedAudienceSummaryEdge {
  totalCount: number;
  viewedCount: number;
  clickedCtaCount: number;
  noCtaClickCount: number;
  bookmarkedCount: number;
  pinnedCount: number;
  pitchRequestedCount: number;
  pitchedCount: number;
  inquiryBoughtCount: number;
  inquiryTalkingCount: number;
  inquiryNotYetCount: number;
  polledCount: number;
  sharedCount: number;
  hidden?: boolean;
  hasCompletedAd?: boolean;
  clearedAt?: string | null;
  audienceVersion?: number;
}

export interface SavedAudienceMatchRowEdge {
  advertiserId: string;
  flags: number;
  ctaMask: number;
  categoryMask: number;
  viewCount: number;
  lastSeenAt: string | null;
  lastEngagedAt?: string | null;
  firstSeenAt?: string | null;
}

export function usesEngagedRecencyEdge(filter: SavedAudienceFilterEdge): boolean {
  return (filter.includeMask & 2046) !== 0 || (filter.anyMask > 0 && (filter.anyMask & 1) === 0) || filter.ctaMask !== 0;
}

export function isSummaryFastPathEligibleEdge(filter: SavedAudienceFilterEdge): boolean {
  if (filter.ctaMask !== 0 || filter.categoryMask !== 0) return false;
  if (filter.recencyDays !== null && filter.recencyDays > 0) return false;
  if (filter.minViews > 1 || filter.anyMask !== 0) return false;
  const inc = filter.includeMask;
  const exc = filter.excludeMask;
  if (inc === 0 && exc === 0) return true;
  if (inc === AUDIENCE_FLAG_EDGE.VIEWED && exc === AUDIENCE_FLAG_EDGE.CLICKED_CTA) return true;
  if (exc !== 0) return false;
  return (
    inc === AUDIENCE_FLAG_EDGE.VIEWED ||
    inc === AUDIENCE_FLAG_EDGE.CLICKED_CTA ||
    inc === AUDIENCE_FLAG_EDGE.BOOKMARKED ||
    inc === AUDIENCE_FLAG_EDGE.PINNED ||
    inc === AUDIENCE_FLAG_EDGE.PITCH_REQUESTED ||
    inc === AUDIENCE_FLAG_EDGE.PITCHED ||
    inc === AUDIENCE_FLAG_EDGE.INQUIRY_BOUGHT ||
    inc === AUDIENCE_FLAG_EDGE.INQUIRY_TALKING ||
    inc === AUDIENCE_FLAG_EDGE.INQUIRY_NOT_YET ||
    inc === AUDIENCE_FLAG_EDGE.POLLED ||
    inc === AUDIENCE_FLAG_EDGE.SHARED
  );
}

function clampMask(value: unknown, maxMask: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n & maxMask;
}

function clampPositiveInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
}

export function emptySavedAudienceSummaryEdge(): SavedAudienceSummaryEdge {
  return {
    totalCount: 0,
    viewedCount: 0,
    clickedCtaCount: 0,
    noCtaClickCount: 0,
    bookmarkedCount: 0,
    pinnedCount: 0,
    pitchRequestedCount: 0,
    pitchedCount: 0,
    inquiryBoughtCount: 0,
    inquiryTalkingCount: 0,
    inquiryNotYetCount: 0,
    polledCount: 0,
    sharedCount: 0,
    hidden: true,
    hasCompletedAd: false,
    clearedAt: null,
    audienceVersion: 1,
  };
}

export function normalizeSavedAudienceFilterEdge(raw: unknown): SavedAudienceFilterEdge {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const includeMask = clampMask(obj.includeMask ?? obj.include_mask, AUDIENCE_FLAG_ALL_MASK);
  const anyMask = clampMask(obj.anyMask ?? obj.any_mask, AUDIENCE_FLAG_ALL_MASK);
  const excludeMask = clampMask(obj.excludeMask ?? obj.exclude_mask, AUDIENCE_FLAG_ALL_MASK) & ~includeMask;
  const ctaMask = clampMask(obj.ctaMask ?? obj.cta_mask, CTA_CHANNEL_ALL_MASK);
  const categoryMask = clampMask(obj.categoryMask ?? obj.category_mask, AD_CATEGORY_ALL_MASK);
  const rawRecency = Number(obj.recencyDays ?? obj.recency_days);
  const recencyDays =
    Number.isFinite(rawRecency) && rawRecency > 0
      ? Math.min(MAX_RECENCY_DAYS, Math.floor(rawRecency))
      : null;
  const minViews = clampPositiveInt(obj.minViews ?? obj.min_views, 1, MAX_MIN_VIEWS, 1);

  return { includeMask, anyMask, excludeMask, ctaMask, categoryMask, recencyDays, minViews };
}

export function normalizeSavedAudienceSpecEdge(
  raw: unknown,
  options?: { serverAdvertiserId?: string | null; preserveStoredAdvertiserId?: boolean },
): SavedAudienceSpecEdge | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawMode = String(obj.mode || "").trim().toLowerCase();
  if (rawMode !== "all" && rawMode !== "all_plus_new" && rawMode !== "custom") return null;

  const filter = normalizeSavedAudienceFilterEdge(obj);
  const savedFrequencyCap = clampPositiveInt(
    obj.savedFrequencyCap ?? obj.saved_frequency_cap ?? obj.frequencyCap ?? obj.frequency_cap ?? 1,
    1,
    MAX_SAVED_FREQUENCY_CAP,
    1,
  );

  let targetCount: number | null = null;
  if (rawMode === "custom") {
    const rawCount = Number(obj.targetCount ?? obj.target_count ?? 0);
    targetCount =
      Number.isFinite(rawCount) && rawCount >= 1
        ? Math.min(MAX_SAVED_AUDIENCE_COUNT, Math.floor(rawCount))
        : 1;
  }

  const includeNew =
    rawMode === "all_plus_new"
      ? true
      : rawMode === "all"
      ? false
      : Boolean(obj.includeNew ?? obj.include_new ?? false);

  let advertiserId: string | undefined;
  const serverAdv = typeof options?.serverAdvertiserId === "string" ? options.serverAdvertiserId.trim().toLowerCase() : "";
  if (serverAdv && UUID_RE.test(serverAdv)) {
    advertiserId = serverAdv;
  } else if (options?.preserveStoredAdvertiserId) {
    const storedAdv = typeof obj.advertiserId === "string" ? obj.advertiserId.trim().toLowerCase() : "";
    if (storedAdv && UUID_RE.test(storedAdv)) {
      advertiserId = storedAdv;
    }
  }

  const autoBroaden = obj.autoBroaden === false || obj.auto_broaden === false ? false : undefined;

  return {
    mode: rawMode,
    ...filter,
    targetCount,
    includeNew,
    ...(autoBroaden === false ? { autoBroaden: false } : {}),
    savedFrequencyCap,
    ...(advertiserId ? { advertiserId } : {}),
  };
}

export function resolveSummaryFastPathCountEdge(
  filter: SavedAudienceFilterEdge,
  summary: SavedAudienceSummaryEdge,
): number | null {
  if (filter.ctaMask !== 0 || filter.categoryMask !== 0) return null;
  if (filter.recencyDays !== null && filter.recencyDays > 0) return null;
  if (filter.minViews > 1 || filter.anyMask !== 0) return null;

  const inc = filter.includeMask;
  const exc = filter.excludeMask;
  if (inc === 0 && exc === 0) return summary.totalCount;
  if (inc === AUDIENCE_FLAG_EDGE.VIEWED && exc === AUDIENCE_FLAG_EDGE.CLICKED_CTA) {
    return summary.noCtaClickCount;
  }
  if (exc !== 0) return null;

  switch (inc) {
    case AUDIENCE_FLAG_EDGE.VIEWED:
      return summary.viewedCount;
    case AUDIENCE_FLAG_EDGE.CLICKED_CTA:
      return summary.clickedCtaCount;
    case AUDIENCE_FLAG_EDGE.BOOKMARKED:
      return summary.bookmarkedCount;
    case AUDIENCE_FLAG_EDGE.PINNED:
      return summary.pinnedCount;
    case AUDIENCE_FLAG_EDGE.PITCH_REQUESTED:
      return summary.pitchRequestedCount;
    case AUDIENCE_FLAG_EDGE.PITCHED:
      return summary.pitchedCount;
    case AUDIENCE_FLAG_EDGE.INQUIRY_BOUGHT:
      return summary.inquiryBoughtCount;
    case AUDIENCE_FLAG_EDGE.INQUIRY_TALKING:
      return summary.inquiryTalkingCount;
    case AUDIENCE_FLAG_EDGE.INQUIRY_NOT_YET:
      return summary.inquiryNotYetCount;
    case AUDIENCE_FLAG_EDGE.POLLED:
      return summary.polledCount;
    case AUDIENCE_FLAG_EDGE.SHARED:
      return summary.sharedCount;
    default:
      return null;
  }
}

export function isSavedAudienceBeforeCutoffEdge(
  firstSeenAt: string | null | undefined,
  cutoffAt: string | number | null | undefined,
): boolean {
  if (firstSeenAt === undefined || cutoffAt === undefined || cutoffAt === null || cutoffAt === "") {
    return true;
  }
  const cutoffMs = typeof cutoffAt === "number" ? cutoffAt : Date.parse(String(cutoffAt));
  if (!Number.isFinite(cutoffMs)) return true;
  if (firstSeenAt === null || firstSeenAt === "") return false;
  const firstMs = Date.parse(String(firstSeenAt));
  if (!Number.isFinite(firstMs)) return false;
  return firstMs < cutoffMs;
}

export function matchesSavedAudienceRowEdge(
  spec: SavedAudienceFilterEdge,
  row: SavedAudienceMatchRowEdge | null | undefined,
  nowMs: number = Date.now(),
  cutoffAt?: string | number | null,
): boolean {
  if (!row) return false;
  if (!isSavedAudienceBeforeCutoffEdge(row.firstSeenAt, cutoffAt)) return false;
  if ((row.flags & spec.includeMask) !== spec.includeMask) return false;
  if (spec.anyMask > 0 && (row.flags & spec.anyMask) === 0) return false;
  if (spec.excludeMask > 0 && (row.flags & spec.excludeMask) !== 0) return false;
  if (spec.ctaMask > 0 && (row.ctaMask & spec.ctaMask) === 0) return false;
  if (spec.categoryMask > 0 && (row.categoryMask & spec.categoryMask) === 0) return false;
  if (spec.minViews > 1 && row.viewCount < spec.minViews) return false;
  if (spec.recencyDays !== null && spec.recencyDays > 0) {
    const tsRaw = usesEngagedRecencyEdge(spec) ? (row.lastEngagedAt ?? row.lastSeenAt) : row.lastSeenAt;
    if (!tsRaw) return false;
    const seenMs = Date.parse(tsRaw);
    if (!Number.isFinite(seenMs)) return false;
    if (seenMs < nowMs - spec.recencyDays * 86_400_000) return false;
  }
  return true;
}

export interface SavedAudienceDeliveryDecisionEdge {
  eligible: boolean;
  isSavedViewer: boolean;
  bypassTargeting: boolean;
  prioritize: boolean;
  effectiveCapOverride: number | null;
}

export function evaluateSavedAudienceDeliveryEdge(params: {
  rawSpec: unknown;
  viewerMatch: SavedAudienceMatchRowEdge | null | undefined;
  alreadyEnrolledViews: number;
  savedEnrolledCount: number;
  broadeningStage: number;
  nowMs?: number;
  adCreatedAt?: string | number | null;
}): SavedAudienceDeliveryDecisionEdge {
  const spec = normalizeSavedAudienceSpecEdge(params.rawSpec, { preserveStoredAdvertiserId: true });
  if (!spec) {
    return {
      eligible: true,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    };
  }

  const matchesFilter = matchesSavedAudienceRowEdge(spec, params.viewerMatch, params.nowMs ?? Date.now(), params.adCreatedAt);
  const alreadyEnrolled = params.alreadyEnrolledViews > 0;
  const isCustomCapped = spec.mode === "custom" && spec.targetCount !== null && spec.targetCount > 0;
  const hasSavedSlotAvailable = !isCustomCapped || params.savedEnrolledCount < (spec.targetCount as number);
  const allowAutoBroaden = spec.autoBroaden !== false;
  const canBroadenNow = allowAutoBroaden && params.broadeningStage >= 1;

  if (matchesFilter) {
    if (alreadyEnrolled || hasSavedSlotAvailable) {
      return {
        eligible: true,
        isSavedViewer: true,
        bypassTargeting: true,
        prioritize: true,
        effectiveCapOverride: spec.savedFrequencyCap,
      };
    }
    if (spec.includeNew || canBroadenNow) {
      return {
        eligible: true,
        isSavedViewer: false,
        bypassTargeting: false,
        prioritize: false,
        effectiveCapOverride: null,
      };
    }
    return {
      eligible: false,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    };
  }

  const excludeSatisfied =
    spec.excludeMask === 0 ||
    (Boolean(params.viewerMatch) && ((params.viewerMatch!.flags & spec.excludeMask) === 0));
  const firstSeenSatisfied =
    Boolean(params.viewerMatch) &&
    isSavedAudienceBeforeCutoffEdge(params.viewerMatch!.firstSeenAt, params.adCreatedAt);
  if (
    alreadyEnrolled &&
    !spec.includeNew &&
    !canBroadenNow &&
    excludeSatisfied &&
    firstSeenSatisfied &&
    params.alreadyEnrolledViews < spec.savedFrequencyCap
  ) {
    return {
      eligible: true,
      isSavedViewer: true,
      bypassTargeting: true,
      prioritize: true,
      effectiveCapOverride: spec.savedFrequencyCap,
    };
  }

  if (spec.includeNew || canBroadenNow) {
    return {
      eligible: true,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    };
  }

  return {
    eligible: false,
    isSavedViewer: false,
    bypassTargeting: false,
    prioritize: false,
    effectiveCapOverride: null,
  };
}

export function extractRetargetAdvertiserIdEdge(ad: Record<string, unknown> | null | undefined): string | null {
  if (!ad || !ad.retarget_spec || typeof ad.retarget_spec !== "object") return null;
  const spec = ad.retarget_spec as Record<string, unknown>;
  const rawId = typeof spec.advertiserId === "string" ? spec.advertiserId.trim().toLowerCase() : "";
  return UUID_RE.test(rawId) ? rawId : null;
}

const EDGE_SUMMARY_REDIS_TTL_SEC = 60;
const EDGE_COUNT_REDIS_TTL_SEC = 60;
const EDGE_ACTIVE_RETARGET_REDIS_TTL_SEC = 30;
const EDGE_ACTIVE_RETARGET_L1_TTL_MS = 15_000;
const EDGE_ACTIVE_RETARGET_SET_TTL_SEC = 60;
const EDGE_ACTIVE_RETARGET_SET_READY_TTL_SEC = 55;
const EDGE_ACTIVE_RETARGET_SET_LOCK_TTL_SEC = 30;
const EDGE_ACTIVE_RETARGET_SET_WARM_COOLDOWN_MS = 15_000;
const EDGE_ACTIVE_RETARGET_HYBRID_THRESHOLD = 200;
const EDGE_ACTIVE_RETARGET_SET_MAX_MEMBERS = 50_000;
const EDGE_VIEWER_RECENT_ADV_LIMIT = 100;
const EDGE_VIEWER_RECENT_REDIS_TTL_SEC = 30;
const EDGE_VIEWER_RECENT_L1_TTL_MS = 15_000;
const EDGE_MAX_L1_RECENT_ENTRIES = 3_000;
const EDGE_MATCH_REDIS_TTL_SEC = 30;
const EDGE_MATCH_L1_TTL_MS = 15_000;
const EDGE_ENROLLED_REDIS_TTL_SEC = 10;
const EDGE_ENROLLED_L1_TTL_MS = 5_000;
const EDGE_L1_SUMMARY_TTL_MS = 15_000;
const EDGE_L1_VERSION_TTL_MS = 5_000;
const EDGE_MAX_L1_ENTRIES = 1_500;
const EDGE_MAX_L1_MATCH_ENTRIES = 3_000;
const EDGE_ACTIVE_RETARGET_REDIS_KEY = "retarget:active_advs:v1";
const EDGE_ACTIVE_RETARGET_META_REDIS_KEY = "retarget:active_advs:meta:v1";
const EDGE_ACTIVE_RETARGET_SET_REDIS_KEY = "retarget:active_advs:set:v1";
const EDGE_ACTIVE_RETARGET_SET_READY_REDIS_KEY = "retarget:active_advs:set:ready:v1";
const EDGE_ACTIVE_RETARGET_SET_LOCK_REDIS_KEY = "retarget:active_advs:set:lock:v1";
const EDGE_ACTIVE_RETARGET_GEN_REDIS_KEY = "retarget:active_advs:gen:v1";
const EDGE_VER_REDIS_TTL_SEC = 86_400 * 30;
const EDGE_REJECTED_OR_BLOCKED_STMT_RE = /^(REJECTED|BLOCKED|CANCELLED|DEACTIVATED|BANNED):/i;
const MONOTONIC_SET_VER_LUA_EDGE =
  "local cur = tonumber(redis.call('GET', KEYS[1]) or '0') or 0; local nxt = tonumber(ARGV[1]) or 0; if nxt > cur then redis.call('SET', KEYS[1], tostring(nxt), 'EX', tonumber(ARGV[2]) or 2592000); return nxt end; return cur";

export type ActiveRetargetStatusEdge =
  | { mode: "empty"; count: number; ids: string[] }
  | { mode: "list"; count: number; ids: string[] }
  | { mode: "set"; count: number; ids: string[] };

const edgeL1SummaryCache = new Map<string, { value: SavedAudienceSummaryEdge; expiresAt: number }>();
const edgeL1VersionCache = new Map<string, { value: number; expiresAt: number }>();
const edgeL1CountCache = new Map<string, { value: { count: number; isEstimate: boolean; capped: boolean }; expiresAt: number }>();
const edgeL1MatchCache = new Map<string, { value: SavedAudienceMatchRowEdge | null; expiresAt: number }>();
const edgeL1EnrolledCache = new Map<string, { value: number; expiresAt: number }>();
const edgeL1ViewerRecentAdvsCache = new Map<string, { value: string[]; expiresAt: number }>();
let edgeL1ActiveRetargetAdvs: { value: string[]; expiresAt: number } | null = null;
let edgeL1ActiveRetargetMeta: { value: ActiveRetargetStatusEdge; expiresAt: number } | null = null;
let edgeActiveRetargetSetWarmPromise: Promise<boolean> | null = null;
let edgeLastActiveRetargetSetWarmAttemptAt = 0;

function parsePositiveVersionEdge(raw: unknown, fallback = 1): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

function getFreshL1SummaryEdge(cleanAdvId: string, now = Date.now()): SavedAudienceSummaryEdge | null {
  const hit = edgeL1SummaryCache.get(cleanAdvId);
  if (hit && now < hit.expiresAt) {
    const verHit = edgeL1VersionCache.get(cleanAdvId);
    if (verHit && now < verHit.expiresAt && parsePositiveVersionEdge(hit.value.audienceVersion, 1) < verHit.value) {
      edgeL1SummaryCache.delete(cleanAdvId);
      return null;
    }
    return hit.value;
  }
  if (hit) edgeL1SummaryCache.delete(cleanAdvId);
  return null;
}

function getFreshL1VersionEdge(cleanAdvId: string, now = Date.now()): number | null {
  const ver = edgeL1VersionCache.get(cleanAdvId);
  const freshVer = ver && now < ver.expiresAt ? ver.value : null;
  if (ver && now >= ver.expiresAt) edgeL1VersionCache.delete(cleanAdvId);
  const sum = getFreshL1SummaryEdge(cleanAdvId, now);
  if (sum) {
    const sumVer = parsePositiveVersionEdge(sum.audienceVersion, 1);
    return freshVer !== null ? Math.max(sumVer, freshVer) : sumVer;
  }
  return freshVer;
}

function setL1VersionMonotonicEdge(cleanAdvId: string, incoming: number): number {
  const parsed = parsePositiveVersionEdge(incoming, 1);
  const existing = getFreshL1VersionEdge(cleanAdvId);
  const next = existing !== null ? Math.max(existing, parsed) : parsed;
  setBoundedEdge(edgeL1VersionCache, cleanAdvId, next, EDGE_L1_VERSION_TTL_MS);
  const sumHit = edgeL1SummaryCache.get(cleanAdvId);
  if (sumHit && parsePositiveVersionEdge(sumHit.value.audienceVersion, 1) < next) {
    edgeL1SummaryCache.delete(cleanAdvId);
  }
  return next;
}

function setL1SummaryMonotonicEdge(cleanAdvId: string, summary: SavedAudienceSummaryEdge): boolean {
  const incomingVer = parsePositiveVersionEdge(summary.audienceVersion, 1);
  const existingVer = getFreshL1VersionEdge(cleanAdvId);
  if (existingVer !== null && incomingVer < existingVer) {
    return false;
  }
  setBoundedEdge(edgeL1SummaryCache, cleanAdvId, summary, EDGE_L1_SUMMARY_TTL_MS);
  setL1VersionMonotonicEdge(cleanAdvId, incomingVer);
  return true;
}

function buildMonotonicSetVerCmdEdge(verKey: string, version: number): Array<string | number> {
  const ver = parsePositiveVersionEdge(version, 1);
  return ["EVAL", MONOTONIC_SET_VER_LUA_EDGE, 1, verKey, String(ver), String(EDGE_VER_REDIS_TTL_SEC)];
}

async function hashFilterKeySha256Edge(filterKey: string): Promise<string> {
  try {
    const subtle = globalThis?.crypto?.subtle;
    if (subtle && typeof subtle.digest === "function") {
      const bytes = new TextEncoder().encode(filterKey);
      const digest = await subtle.digest("SHA-256", bytes);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return hex.slice(0, 24);
    }
  } catch {
    // Fallback below if Web Crypto subtle is unavailable
  }
  return filterKey;
}

function purgeAdvertiserL1CachesEdge(cleanAdvId: string): void {
  edgeL1SummaryCache.delete(cleanAdvId);
  edgeL1VersionCache.delete(cleanAdvId);
  const countPrefix = `${cleanAdvId}:`;
  for (const k of edgeL1CountCache.keys()) {
    if (k.startsWith(countPrefix)) edgeL1CountCache.delete(k);
  }
  const matchToken = `:${cleanAdvId}:`;
  const matchSuffix = `:${cleanAdvId}`;
  for (const k of edgeL1MatchCache.keys()) {
    if (k.includes(matchToken) || k.endsWith(matchSuffix)) edgeL1MatchCache.delete(k);
  }
  edgeL1ActiveRetargetAdvs = null;
  edgeL1ActiveRetargetMeta = null;
}

async function resolveAdvertiserAudienceVersionEdge(cleanAdvId: string): Promise<number> {
  const fresh = getFreshL1VersionEdge(cleanAdvId);
  if (fresh !== null) return fresh;
  const rRes = await upstashPipeline([["GET", `aud:ver:v1:${cleanAdvId}`]], 500).catch(() => null);
  const raw = rRes?.[0]?.result;
  if (raw !== null && raw !== undefined && String(raw).trim() !== "") {
    const parsed = parsePositiveVersionEdge(raw, 1);
    return setL1VersionMonotonicEdge(cleanAdvId, parsed);
  }
  return 1;
}

async function resolveAdvertiserAudienceVersionsBatchEdge(advIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const now = Date.now();
  const missing: string[] = [];
  for (const advId of advIds) {
    const fresh = getFreshL1VersionEdge(advId, now);
    if (fresh !== null) {
      out.set(advId, fresh);
    } else {
      missing.push(advId);
    }
  }
  if (missing.length > 0) {
    const rRes = await upstashPipeline(
      missing.map((id) => ["GET", `aud:ver:v1:${id}`]),
      500,
    ).catch(() => null);
    if (Array.isArray(rRes) && rRes.length === missing.length) {
      for (let i = 0; i < missing.length; i++) {
        const id = missing[i];
        const raw = rRes[i]?.result;
        const parsed =
          raw !== null && raw !== undefined && String(raw).trim() !== ""
            ? parsePositiveVersionEdge(raw, 1)
            : 1;
        out.set(id, setL1VersionMonotonicEdge(id, parsed));
      }
    }
  }
  for (const advId of advIds) {
    if (!out.has(advId)) out.set(advId, 1);
  }
  return out;
}

/**
 * O(1) cache invalidation & refresh for an advertiser's saved-audience summary.
 * Never deletes `aud:ver:v1:${advId}` (deleting the monotonic version key could let cold
 * isolates regress to `:v1:` and hit pre-clear count/match keys). Refreshes authoritative
 * summary + version from DB when `dbClient` is provided.
 */
export async function invalidateSavedAudienceCacheForAdvertiserEdge(
  advertiserId: string | null | undefined,
  // deno-lint-ignore no-explicit-any
  dbClient?: any,
): Promise<void> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId)) return;
  const prevVer = getFreshL1VersionEdge(cleanAdvId);
  purgeAdvertiserL1CachesEdge(cleanAdvId);
  if (prevVer !== null) {
    setL1VersionMonotonicEdge(cleanAdvId, prevVer);
  }
  const summaryKey = `aud:summary:v1:${cleanAdvId}`;
  const verKey = `aud:ver:v1:${cleanAdvId}`;
  await delEdgeRedisKeys([summaryKey]).catch(() => {});

  if (dbClient && typeof dbClient.rpc === "function") {
    try {
      const res = await dbClient.rpc("get_advertiser_audience_summary", {
        p_advertiser_id: cleanAdvId,
      });
      if (res && !res.error && res.data && typeof res.data === "object") {
        const summary = mapRawSummaryToEdge(res.data);
        const summaryVer = parsePositiveVersionEdge(summary.audienceVersion, 1);
        const wroteSummary = setL1SummaryMonotonicEdge(cleanAdvId, summary);
        const cmds: Array<Array<string | number>> = [buildMonotonicSetVerCmdEdge(verKey, summaryVer)];
        if (wroteSummary) {
          cmds.unshift(["SET", summaryKey, JSON.stringify(summary), "EX", EDGE_SUMMARY_REDIS_TTL_SEC]);
        }
        await upstashPipeline(cmds, 500).catch(() => {});
      }
    } catch {
      // Non-fatal: aud:summary:v1: was already deleted and aud:ver:v1: stays safely intact
    }
  }
}

export async function invalidateSavedAudienceCacheByEmailEdge(
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  ownerEmail: string | null | undefined,
): Promise<void> {
  const cleanEmail = String(ownerEmail || "").trim().toLowerCase();
  if (!cleanEmail) return;
  try {
    const { resolveUserIdByEmailEdge } = await import("./userIdResolver.ts");
    const ownerId = await resolveUserIdByEmailEdge(dbClient, cleanEmail).catch(() => null);
    if (ownerId) {
      await invalidateSavedAudienceCacheForAdvertiserEdge(ownerId, dbClient);
    }
  } catch {
    // Non-fatal
  }
}

function setBoundedEdge<T>(
  map: Map<string, { value: T; expiresAt: number }>,
  key: string,
  value: T,
  ttlMs: number,
  maxEntries = EDGE_MAX_L1_ENTRIES,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

function buildFilterKeyEdge(filter: SavedAudienceFilterEdge): string {
  return `${filter.includeMask}:${filter.anyMask}:${filter.excludeMask}:${filter.ctaMask}:${filter.categoryMask}:${filter.recencyDays ?? 0}:${filter.minViews}`;
}

function serializeMatchRowEdge(row: SavedAudienceMatchRowEdge | null): string {
  if (!row) return "0";
  return JSON.stringify([
    row.flags,
    row.ctaMask,
    row.categoryMask,
    row.viewCount,
    row.lastSeenAt,
    row.lastEngagedAt ?? null,
    row.firstSeenAt === undefined ? "__ABSENT__" : row.firstSeenAt,
  ]);
}

function deserializeMatchRowEdge(advId: string, raw: string): SavedAudienceMatchRowEdge | null | undefined {
  if (raw === "0") return null;
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || arr.length < 5) return undefined;
    const base: SavedAudienceMatchRowEdge = {
      advertiserId: advId,
      flags: Math.max(0, Number(arr[0] || 0) || 0),
      ctaMask: Math.max(0, Number(arr[1] || 0) || 0),
      categoryMask: Math.max(0, Number(arr[2] || 0) || 0),
      viewCount: Math.max(0, Number(arr[3] || 0) || 0),
      lastSeenAt: arr[4] ? String(arr[4]) : null,
      lastEngagedAt: arr[5] ? String(arr[5]) : null,
    };
    if (arr.length >= 7 && arr[6] !== "__ABSENT__") {
      base.firstSeenAt = arr[6] ? String(arr[6]) : null;
    }
    return base;
  } catch {
    return undefined;
  }
}

export function invalidateActiveRetargetAdvertisersEdge(): void {
  edgeL1ActiveRetargetAdvs = null;
  edgeL1ActiveRetargetMeta = null;
  upstashPipeline(
    [
      ["DEL", EDGE_ACTIVE_RETARGET_META_REDIS_KEY],
      ["DEL", EDGE_ACTIVE_RETARGET_REDIS_KEY],
      ["DEL", EDGE_ACTIVE_RETARGET_SET_READY_REDIS_KEY],
      ["INCR", EDGE_ACTIVE_RETARGET_GEN_REDIS_KEY],
    ],
    500,
  ).catch(() => {});
}

function normalizeActiveRetargetGenEdge(raw: unknown): string {
  const s = String(raw ?? "").trim();
  return /^\d+$/.test(s) ? s : "0";
}

export async function syncActiveRetargetAdvertiserRedisEdge(
  advertiserId: string | null | undefined,
  // deno-lint-ignore no-explicit-any
  dbClient: any,
): Promise<void> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId) || !dbClient || typeof dbClient.from !== "function") return;
  try {
    const rRes = await upstashPipeline(
      [
        ["GET", EDGE_ACTIVE_RETARGET_SET_READY_REDIS_KEY],
        ["GET", EDGE_ACTIVE_RETARGET_GEN_REDIS_KEY],
      ],
      400,
    ).catch(() => null);
    const readyRaw = rRes?.[0]?.result;
    const ready = typeof readyRaw === "string" && readyRaw.trim() !== "" ? readyRaw.trim() : null;
    const gen = normalizeActiveRetargetGenEdge(rRes?.[1]?.result);
    if (ready === null || ready !== gen) return;
    const { data, error } = await dbClient
      .from("active_retarget_advertisers")
      .select("active_ad_count")
      .eq("advertiser_id", cleanAdvId)
      .maybeSingle();
    if (error) return;
    const isActive = Math.floor(Number(data?.active_ad_count || 0) || 0) > 0;
    await upstashPipeline(
      [[isActive ? "SADD" : "SREM", EDGE_ACTIVE_RETARGET_SET_REDIS_KEY, cleanAdvId]],
      400,
    ).catch(() => {});
  } catch {
    // Non-fatal: DB PK lookup remains authoritative
  }
}

function normalizeActiveRetargetStatusEdge(raw: unknown): ActiveRetargetStatusEdge | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const mode = obj.mode;
  const rawCount = Math.max(0, Math.floor(Number(obj.count ?? obj.activeCount ?? 0) || 0));
  const rawIds = Array.isArray(obj.ids ?? obj.advertiserIds) ? (obj.ids ?? obj.advertiserIds) : [];
  const ids = Array.from(
    new Set(
      (rawIds as unknown[])
        .map((id) => String(id || "").trim().toLowerCase())
        .filter((id) => UUID_RE.test(id)),
    ),
  );
  if (mode === "empty" || (obj.hasActive === false && rawCount === 0)) {
    return { mode: "empty", count: 0, ids: [] };
  }
  if (mode === "set" || obj.capped === true || rawCount > EDGE_ACTIVE_RETARGET_HYBRID_THRESHOLD) {
    return {
      mode: "set",
      count: Math.max(rawCount, EDGE_ACTIVE_RETARGET_HYBRID_THRESHOLD + 1),
      ids: [],
    };
  }
  if (mode === "list" || ids.length > 0) {
    return { mode: "list", count: ids.length, ids };
  }
  return { mode: "empty", count: 0, ids: [] };
}

function parseIdsToActiveStatusEdge(ids: string[]): ActiveRetargetStatusEdge {
  const unique = Array.from(
    new Set(ids.map((id) => String(id || "").trim().toLowerCase()).filter((id) => UUID_RE.test(id))),
  );
  if (unique.length === 0) return { mode: "empty", count: 0, ids: [] };
  if (unique.length <= EDGE_ACTIVE_RETARGET_HYBRID_THRESHOLD) {
    return { mode: "list", count: unique.length, ids: unique };
  }
  return { mode: "set", count: unique.length, ids: [] };
}

export async function getActiveRetargetStatusEdge(
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  options?: {
    useCache?: boolean;
    loadLegacyActiveAdvertiserIds?: () => Promise<string[]>;
  },
): Promise<ActiveRetargetStatusEdge> {
  const useCache = options?.useCache !== false;
  if (useCache && edgeL1ActiveRetargetMeta && Date.now() < edgeL1ActiveRetargetMeta.expiresAt) {
    return edgeL1ActiveRetargetMeta.value;
  }

  if (useCache) {
    const res = await upstashPipeline([["GET", EDGE_ACTIVE_RETARGET_META_REDIS_KEY]], 500).catch(
      () => null,
    );
    const raw = res?.[0]?.result;
    if (typeof raw === "string" && raw) {
      try {
        const parsed = normalizeActiveRetargetStatusEdge(JSON.parse(raw));
        if (parsed) {
          edgeL1ActiveRetargetMeta = {
            value: parsed,
            expiresAt: Date.now() + EDGE_ACTIVE_RETARGET_L1_TTL_MS,
          };
          return parsed;
        }
      } catch {}
    }
  }

  let status: ActiveRetargetStatusEdge | null = null;
  if (typeof dbClient?.rpc === "function") {
    try {
      const rpcRes = await dbClient.rpc("get_active_retarget_status", {
        p_limit: EDGE_ACTIVE_RETARGET_HYBRID_THRESHOLD,
      });
      if (rpcRes && !rpcRes.error && rpcRes.data && typeof rpcRes.data === "object") {
        status = normalizeActiveRetargetStatusEdge(rpcRes.data);
      }
    } catch {}
  }

  if (status === null) {
    const legacyIds = options?.loadLegacyActiveAdvertiserIds
      ? await options.loadLegacyActiveAdvertiserIds().catch(() => [] as string[])
      : await getActiveRetargetAdvertiserIdsEdge(dbClient, { useCache: false });
    status = parseIdsToActiveStatusEdge(legacyIds);
  }

  if (useCache) {
    edgeL1ActiveRetargetMeta = {
      value: status,
      expiresAt: Date.now() + EDGE_ACTIVE_RETARGET_L1_TTL_MS,
    };
    upstashPipeline(
      [
        [
          "SET",
          EDGE_ACTIVE_RETARGET_META_REDIS_KEY,
          JSON.stringify(status),
          "EX",
          EDGE_ACTIVE_RETARGET_REDIS_TTL_SEC,
        ],
      ],
      500,
    ).catch(() => {});
  }
  return status;
}

export async function warmActiveRetargetSetEdge(
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  options?: { force?: boolean },
): Promise<boolean> {
  if (!dbClient || typeof dbClient.from !== "function") return false;
  const now = Date.now();
  if (
    !options?.force &&
    (edgeActiveRetargetSetWarmPromise ||
      now - edgeLastActiveRetargetSetWarmAttemptAt < EDGE_ACTIVE_RETARGET_SET_WARM_COOLDOWN_MS)
  ) {
    return edgeActiveRetargetSetWarmPromise ? edgeActiveRetargetSetWarmPromise : false;
  }
  edgeLastActiveRetargetSetWarmAttemptAt = now;

  const task = (async (): Promise<boolean> => {
    const lockToken =
      typeof globalThis?.crypto?.randomUUID === "function"
        ? globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 16)
        : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const lockRes = await upstashPipeline(
      [
        [
          "SET",
          EDGE_ACTIVE_RETARGET_SET_LOCK_REDIS_KEY,
          lockToken,
          "EX",
          EDGE_ACTIVE_RETARGET_SET_LOCK_TTL_SEC,
          "NX",
        ],
      ],
      500,
    ).catch(() => null);
    if (lockRes?.[0]?.result !== "OK") return false;

    const tmpKey = `retarget:active_advs:set:tmp:${lockToken}`;
    try {
      const genRes = await upstashPipeline([["GET", EDGE_ACTIVE_RETARGET_GEN_REDIS_KEY]], 400).catch(
        () => null,
      );
      if (!Array.isArray(genRes) || genRes[0]?.error) {
        await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
        return false;
      }
      const genBefore = normalizeActiveRetargetGenEdge(genRes[0]?.result);

      let lastId: string | null = null;
      let totalLoaded = 0;
      const pageSize = 1000;
      let abortedOverCap = false;

      while (true) {
        let q = dbClient
          .from("active_retarget_advertisers")
          .select("advertiser_id")
          .gt("active_ad_count", 0)
          .order("advertiser_id", { ascending: true })
          .limit(pageSize);
        if (lastId) {
          q = q.gt("advertiser_id", lastId);
        }
        const { data, error } = await q;
        if (error || !Array.isArray(data)) {
          await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
          return false;
        }
        if (data.length === 0) break;

        const batchIds: string[] = [];
        for (const row of data as Array<Record<string, unknown>>) {
          const id = String(row?.advertiser_id || "").trim().toLowerCase();
          if (UUID_RE.test(id)) batchIds.push(id);
        }
        totalLoaded += batchIds.length;
        if (totalLoaded > EDGE_ACTIVE_RETARGET_SET_MAX_MEMBERS) {
          abortedOverCap = true;
          break;
        }
        if (batchIds.length > 0) {
          const saddCmds: Array<Array<string | number>> = [];
          for (let i = 0; i < batchIds.length; i += 500) {
            saddCmds.push(["SADD", tmpKey, ...batchIds.slice(i, i + 500)]);
          }
          const saddRes = await upstashPipeline(saddCmds, 1500).catch(() => null);
          if (!Array.isArray(saddRes) || saddRes.some((item) => item?.error)) {
            await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
            return false;
          }
        }
        const tail = String((data[data.length - 1] as Record<string, unknown>)?.advertiser_id || "")
          .trim()
          .toLowerCase();
        if (!UUID_RE.test(tail) || data.length < pageSize) break;
        lastId = tail;
      }

      if (abortedOverCap || totalLoaded === 0) {
        await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
        return false;
      }

      const genAfterRes = await upstashPipeline(
        [["GET", EDGE_ACTIVE_RETARGET_GEN_REDIS_KEY]],
        400,
      ).catch(() => null);
      if (!Array.isArray(genAfterRes) || genAfterRes[0]?.error) {
        await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
        return false;
      }
      const genAfterRaw = genAfterRes[0]?.result;
      if ((genAfterRaw === null || genAfterRaw === undefined) && genBefore !== "0") {
        await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
        return false;
      }
      if (normalizeActiveRetargetGenEdge(genAfterRaw) !== genBefore) {
        await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
        return false;
      }

      // Execute EXPIRE + RENAME first and verify RENAME succeeded BEFORE setting ready;
      // Upstash runs pipeline commands independently so bundling SET ready would poison Redis on RENAME failure.
      const renameRes = await upstashPipeline(
        [
          ["EXPIRE", tmpKey, EDGE_ACTIVE_RETARGET_SET_TTL_SEC],
          ["RENAME", tmpKey, EDGE_ACTIVE_RETARGET_SET_REDIS_KEY],
        ],
        800,
      ).catch(() => null);
      if (
        !Array.isArray(renameRes) ||
        renameRes.length < 2 ||
        renameRes.some((item) => item?.error) ||
        renameRes[0]?.result === 0 ||
        renameRes[1]?.result !== "OK"
      ) {
        await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
        return false;
      }
      const readyRes = await upstashPipeline(
        [
          [
            "SET",
            EDGE_ACTIVE_RETARGET_SET_READY_REDIS_KEY,
            genBefore,
            "EX",
            EDGE_ACTIVE_RETARGET_SET_READY_TTL_SEC,
          ],
        ],
        500,
      ).catch(() => null);
      return Array.isArray(readyRes) && !readyRes[0]?.error && readyRes[0]?.result === "OK";
    } catch {
      await upstashPipeline([["DEL", tmpKey]], 400).catch(() => {});
      return false;
    } finally {
      const curLockRes = await upstashPipeline(
        [["GET", EDGE_ACTIVE_RETARGET_SET_LOCK_REDIS_KEY]],
        400,
      ).catch(() => null);
      if (String(curLockRes?.[0]?.result ?? "") === lockToken) {
        await upstashPipeline([["DEL", EDGE_ACTIVE_RETARGET_SET_LOCK_REDIS_KEY]], 400).catch(
          () => {},
        );
      }
    }
  })().finally(() => {
    edgeActiveRetargetSetWarmPromise = null;
  });

  edgeActiveRetargetSetWarmPromise = task;
  return task;
}

export async function intersectActiveRetargetAdvertisersEdge(
  candidateIds: string[],
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  options?: { allowWarmTrigger?: boolean },
): Promise<string[]> {
  const uniqueIds = Array.from(
    new Set(
      (candidateIds || [])
        .map((id) => String(id || "").trim().toLowerCase())
        .filter((id) => UUID_RE.test(id)),
    ),
  ).slice(0, EDGE_VIEWER_RECENT_ADV_LIMIT);
  if (uniqueIds.length === 0) return [];

  let setWasReady = false;
  const rRes = await upstashPipeline(
    [
      ["GET", EDGE_ACTIVE_RETARGET_SET_READY_REDIS_KEY],
      ["GET", EDGE_ACTIVE_RETARGET_GEN_REDIS_KEY],
      ["SMISMEMBER", EDGE_ACTIVE_RETARGET_SET_REDIS_KEY, ...uniqueIds],
    ],
    500,
  ).catch(() => null);
  const readyRaw = rRes?.[0]?.result;
  const readyToken = typeof readyRaw === "string" && readyRaw.trim() !== "" ? readyRaw.trim() : null;
  const genToken = normalizeActiveRetargetGenEdge(rRes?.[1]?.result);
  if (Array.isArray(rRes) && readyToken !== null && readyToken === genToken) {
    setWasReady = true;
    const smis = rRes[2];
    if (smis && !smis.error && Array.isArray(smis.result) && smis.result.length === uniqueIds.length) {
      return uniqueIds.filter((_, i) => Number(smis.result[i]) === 1 || smis.result[i] === true);
    }
    // Fallback to pipelined SISMEMBER if SMISMEMBER is unsupported or errored
    const sisRes = await upstashPipeline(
      uniqueIds.map((id) => ["SISMEMBER", EDGE_ACTIVE_RETARGET_SET_REDIS_KEY, id]),
      500,
    ).catch(() => null);
    if (
      Array.isArray(sisRes) &&
      sisRes.length === uniqueIds.length &&
      sisRes.every((item) => item && !item.error)
    ) {
      return uniqueIds.filter(
        (_, i) => Number(sisRes[i]?.result) === 1 || sisRes[i]?.result === true,
      );
    }
  }

  if (!setWasReady && options?.allowWarmTrigger !== false) {
    warmActiveRetargetSetEdge(dbClient).catch(() => {});
  }

  if (typeof dbClient?.rpc === "function") {
    try {
      const { data, error } = await dbClient.rpc("filter_active_retarget_advertisers", {
        p_advertiser_ids: uniqueIds,
      });
      if (!error && Array.isArray(data)) {
        const cleaned = data
          .map((id: unknown) => String(id || "").trim().toLowerCase())
          .filter((id: string) => UUID_RE.test(id));
        return Array.from<string>(new Set<string>(cleaned));
      }
      if (error && isMissingSavedAudienceMigrationEdge(error)) {
        return uniqueIds;
      }
      return [];
    } catch {
      return [];
    }
  }

  return uniqueIds;
}

export async function getViewerRecentAdvertiserIdsEdge(
  viewerId: string | null | undefined,
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  options?: { useCache?: boolean },
): Promise<string[]> {
  const cleanViewer = String(viewerId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanViewer)) return [];
  const useCache = options?.useCache !== false;

  if (useCache) {
    const l1 = edgeL1ViewerRecentAdvsCache.get(cleanViewer);
    if (l1 && Date.now() < l1.expiresAt) return l1.value;
    const rRes = await upstashPipeline([["GET", `aud:recent_advs:v1:${cleanViewer}`]], 500).catch(
      () => null,
    );
    const raw = rRes?.[0]?.result;
    if (typeof raw === "string" && raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const ids = parsed
            .map((id) => String(id || "").trim().toLowerCase())
            .filter((id) => UUID_RE.test(id))
            .slice(0, EDGE_VIEWER_RECENT_ADV_LIMIT);
          setBoundedEdge(
            edgeL1ViewerRecentAdvsCache,
            cleanViewer,
            ids,
            EDGE_VIEWER_RECENT_L1_TTL_MS,
            EDGE_MAX_L1_RECENT_ENTRIES,
          );
          return ids;
        }
      } catch {}
    }
  }

  let ids: string[] | null = null;
  if (typeof dbClient?.rpc === "function") {
    try {
      const rpcRes = await dbClient.rpc("get_viewer_recent_advertiser_ids", {
        p_viewer_id: cleanViewer,
        p_limit: EDGE_VIEWER_RECENT_ADV_LIMIT,
      });
      if (rpcRes && !rpcRes.error && Array.isArray(rpcRes.data)) {
        const cleaned = rpcRes.data
          .map((id: unknown) => String(id || "").trim().toLowerCase())
          .filter((id: string) => UUID_RE.test(id));
        ids = Array.from<string>(new Set<string>(cleaned)).slice(0, EDGE_VIEWER_RECENT_ADV_LIMIT);
      } else if (rpcRes?.error && !isMissingSavedAudienceMigrationEdge(rpcRes.error)) {
        return [];
      }
    } catch {}
  }

  if (ids === null) {
    if (!dbClient || typeof dbClient.from !== "function") return [];
    try {
      const { data: audRows, error: audErr } = await dbClient
        .from("advertiser_audience")
        .select("advertiser_id")
        .eq("viewer_id", cleanViewer)
        .order("last_seen_at", { ascending: false })
        .limit(EDGE_VIEWER_RECENT_ADV_LIMIT);
      if (audErr || !Array.isArray(audRows)) return [];
      ids = Array.from(
        new Set(
          audRows
            .map((r: Record<string, unknown>) => String(r?.advertiser_id || "").trim().toLowerCase())
            .filter((id: string) => UUID_RE.test(id)),
        ),
      ).slice(0, EDGE_VIEWER_RECENT_ADV_LIMIT);
    } catch {
      return [];
    }
  }

  if (useCache) {
    setBoundedEdge(
      edgeL1ViewerRecentAdvsCache,
      cleanViewer,
      ids,
      EDGE_VIEWER_RECENT_L1_TTL_MS,
      EDGE_MAX_L1_RECENT_ENTRIES,
    );
    upstashPipeline(
      [
        [
          "SET",
          `aud:recent_advs:v1:${cleanViewer}`,
          JSON.stringify(ids),
          "EX",
          EDGE_VIEWER_RECENT_REDIS_TTL_SEC,
        ],
      ],
      500,
    ).catch(() => {});
  }
  return ids;
}

export async function fetchViewerRetargetCandidateAdsEdge(
  viewerId: string | null | undefined,
  selectFields: string,
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  options?: {
    useCache?: boolean;
    loadLegacyActiveAdvertiserIds?: () => Promise<string[]>;
  },
): Promise<Array<Record<string, unknown>>> {
  const cleanViewer = String(viewerId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanViewer) || !dbClient || typeof dbClient.from !== "function") return [];
  const useCache = options?.useCache !== false;

  try {
    const status = await getActiveRetargetStatusEdge(dbClient, {
      useCache,
      loadLegacyActiveAdvertiserIds: options?.loadLegacyActiveAdvertiserIds,
    });
    if (status.mode === "empty") return [];

    let advIds: string[];
    if (status.mode === "list") {
      const matches = await matchViewerSavedAudiencesEdge(cleanViewer, status.ids, dbClient, {
        useCache,
      });
      if (matches.size === 0) return [];
      advIds = Array.from(matches.keys());
    } else {
      const recentAdvIds = await getViewerRecentAdvertiserIdsEdge(cleanViewer, dbClient, {
        useCache,
      });
      if (recentAdvIds.length === 0) return [];
      const activeIntersect = await intersectActiveRetargetAdvertisersEdge(recentAdvIds, dbClient, {
        allowWarmTrigger: useCache,
      });
      if (activeIntersect.length === 0) return [];
      if (typeof dbClient?.rpc === "function") {
        const matches = await matchViewerSavedAudiencesEdge(cleanViewer, activeIntersect, dbClient, {
          useCache,
        });
        if (matches.size === 0) return [];
        advIds = Array.from(matches.keys());
      } else {
        advIds = activeIntersect;
      }
    }

    const { data: adRows, error: adErr } = await dbClient
      .from("addsactive")
      .select(selectFields)
      .is("completed_at", null)
      .or("is_paused.is.null,is_paused.eq.false")
      .not("retarget_spec", "is", null)
      .in("retarget_spec->>advertiserId", advIds)
      .limit(25);
    if (adErr || !Array.isArray(adRows)) return [];
    return (adRows as Array<Record<string, unknown>>).filter((row) => {
      const stmt = String(row?.admin_statement || "").trim();
      return !stmt || !EDGE_REJECTED_OR_BLOCKED_STMT_RE.test(stmt);
    });
  } catch {
    return [];
  }
}

export async function getActiveRetargetAdvertiserIdsEdge(
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  options?: { useCache?: boolean },
): Promise<string[]> {
  const useCache = options?.useCache !== false;
  if (useCache && edgeL1ActiveRetargetAdvs && Date.now() < edgeL1ActiveRetargetAdvs.expiresAt) {
    return edgeL1ActiveRetargetAdvs.value;
  }

  if (useCache) {
    const res = await upstashPipeline([["GET", EDGE_ACTIVE_RETARGET_REDIS_KEY]], 500).catch(() => null);
    const raw = res?.[0]?.result;
    if (typeof raw === "string" && raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          const ids = parsed.filter((id): id is string => typeof id === "string" && UUID_RE.test(id));
          edgeL1ActiveRetargetAdvs = { value: ids, expiresAt: Date.now() + EDGE_ACTIVE_RETARGET_L1_TTL_MS };
          return ids;
        }
      } catch {}
    }
  }

  let ids: string[] | null = null;
  if (typeof dbClient?.rpc === "function") {
    try {
      const rpcRes = await dbClient.rpc("get_active_retarget_advertiser_ids");
      if (rpcRes && !rpcRes.error && Array.isArray(rpcRes.data)) {
        ids = Array.from(
          new Set(
            rpcRes.data
              .map((rawId: unknown) => String(rawId || "").trim().toLowerCase())
              .filter((id: string) => UUID_RE.test(id)),
          ),
        );
      }
    } catch {}
  }

  if (ids === null) {
    if (!dbClient || typeof dbClient.from !== "function") return [];
    const collected = new Set<string>();
    const pageSize = 1000;
    const maxPages = 10;
    let includeAdminStatement = true;
    try {
      for (let page = 0; page < maxPages; page++) {
        const fromIdx = page * pageSize;
        const toIdx = fromIdx + pageSize - 1;
        let baseQ = dbClient
          .from("addsactive")
          .select(includeAdminStatement ? "id, retarget_spec, admin_statement" : "retarget_spec")
          .is("completed_at", null)
          .or("is_paused.is.null,is_paused.eq.false")
          .not("retarget_spec", "is", null);
        if (typeof baseQ?.order === "function") {
          baseQ = baseQ.order("id", { ascending: true });
        }
        const q =
          typeof baseQ?.range === "function"
            ? baseQ.range(fromIdx, toIdx)
            : typeof baseQ?.limit === "function"
            ? baseQ.limit(pageSize)
            : baseQ;
        const { data, error } = await q;
        if (error) {
          if (includeAdminStatement && isMissingSavedAudienceMigrationEdge(error)) {
            includeAdminStatement = false;
            page--;
            continue;
          }
          if (collected.size === 0) return [];
          break;
        }
        if (!Array.isArray(data) || data.length === 0) break;
        for (const row of data as Array<Record<string, unknown>>) {
          const stmt = String(row?.admin_statement || "").trim();
          if (stmt && EDGE_REJECTED_OR_BLOCKED_STMT_RE.test(stmt)) continue;
          const advId = extractRetargetAdvertiserIdEdge(row);
          if (advId) collected.add(advId);
        }
        if (data.length < pageSize || typeof baseQ?.range !== "function") break;
      }
      ids = Array.from(collected);
    } catch {
      return [];
    }
  }

  if (useCache) {
    edgeL1ActiveRetargetAdvs = { value: ids, expiresAt: Date.now() + EDGE_ACTIVE_RETARGET_L1_TTL_MS };
    upstashPipeline(
      [["SET", EDGE_ACTIVE_RETARGET_REDIS_KEY, JSON.stringify(ids), "EX", EDGE_ACTIVE_RETARGET_REDIS_TTL_SEC]],
      500,
    ).catch(() => {});
  }
  return ids;
}

export async function getSavedAudienceSummaryCachedEdge(
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  advertiserId: string,
): Promise<{ summary: SavedAudienceSummaryEdge; available: boolean }> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId)) {
    return { summary: emptySavedAudienceSummaryEdge(), available: false };
  }

  const freshL1 = getFreshL1SummaryEdge(cleanAdvId);
  if (freshL1) {
    return { summary: freshL1, available: true };
  }

  const redisKey = `aud:summary:v1:${cleanAdvId}`;
  const verKey = `aud:ver:v1:${cleanAdvId}`;
  const rRes = await upstashPipeline([["GET", redisKey], ["GET", verKey]], 500).catch(() => null);
  const raw = rRes?.[0]?.result;
  const rawVer = rRes?.[1]?.result;
  const knownVer =
    rawVer !== null && rawVer !== undefined && String(rawVer).trim() !== ""
      ? parsePositiveVersionEdge(rawVer, 1)
      : null;
  if (knownVer !== null) {
    setL1VersionMonotonicEdge(cleanAdvId, knownVer);
  }
  if (typeof raw === "string" && raw) {
    try {
      const parsed = mapRawSummaryToEdge(JSON.parse(raw));
      const parsedVer = parsePositiveVersionEdge(parsed.audienceVersion, 1);
      if (knownVer === null || parsedVer >= knownVer) {
        if (setL1SummaryMonotonicEdge(cleanAdvId, parsed)) {
          return { summary: parsed, available: true };
        }
        const fresher = getFreshL1SummaryEdge(cleanAdvId);
        if (fresher) return { summary: fresher, available: true };
      }
    } catch {}
  }

  try {
    const { data, error } = await dbClient.rpc("get_advertiser_audience_summary", {
      p_advertiser_id: cleanAdvId,
    });
    if (error) {
      return { summary: emptySavedAudienceSummaryEdge(), available: false };
    }
    const summary = mapRawSummaryToEdge(data);
    const summaryVer = parsePositiveVersionEdge(summary.audienceVersion, 1);
    const wroteSummary = setL1SummaryMonotonicEdge(cleanAdvId, summary);
    const cmds: Array<Array<string | number>> = [buildMonotonicSetVerCmdEdge(verKey, summaryVer)];
    if (wroteSummary) {
      cmds.unshift(["SET", redisKey, JSON.stringify(summary), "EX", EDGE_SUMMARY_REDIS_TTL_SEC]);
    }
    upstashPipeline(cmds, 500).catch(() => {});
    return { summary, available: true };
  } catch {
    return { summary: emptySavedAudienceSummaryEdge(), available: false };
  }
}

export async function getSavedAudienceFilteredCountCachedEdge(
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  advertiserId: string,
  rawFilter: unknown,
): Promise<{ count: number; isEstimate: boolean; capped: boolean; available: boolean; error?: boolean }> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId)) {
    return { count: 0, isEstimate: false, capped: false, available: false };
  }

  const filter = normalizeSavedAudienceFilterEdge(rawFilter);
  const filterKey = buildFilterKeyEdge(filter);
  const filterHash = await hashFilterKeySha256Edge(filterKey);
  const makeCountL1Key = (ver: number) => `${cleanAdvId}:v${ver}:${filterKey}`;
  const makeCountRedisKey = (ver: number) => `aud:cnt:v1:${cleanAdvId}:v${ver}:${filterHash}`;

  const freshSum = getFreshL1SummaryEdge(cleanAdvId);
  if (freshSum) {
    const fast = resolveSummaryFastPathCountEdge(filter, freshSum);
    if (fast !== null) {
      const ver = parsePositiveVersionEdge(freshSum.audienceVersion, 1);
      const result = { count: fast, isEstimate: false, capped: false };
      setBoundedEdge(edgeL1CountCache, makeCountL1Key(ver), result, EDGE_L1_SUMMARY_TTL_MS);
      return { ...result, available: true };
    }
  }

  const resolvedVer = await resolveAdvertiserAudienceVersionEdge(cleanAdvId);
  const l1 = edgeL1CountCache.get(makeCountL1Key(resolvedVer));
  if (l1 && Date.now() < l1.expiresAt) {
    return { ...l1.value, available: true };
  }

  const redisKey = makeCountRedisKey(resolvedVer);
  const rRes = await upstashPipeline([["GET", redisKey]], 500).catch(() => null);
  const raw = rRes?.[0]?.result;
  if (typeof raw === "string" && raw) {
    try {
      const parsed = JSON.parse(raw) as { count?: unknown; isEstimate?: unknown; capped?: unknown };
      const cleanResult = {
        count: Math.max(0, Math.floor(Number(parsed?.count || 0) || 0)),
        isEstimate: Boolean(parsed?.isEstimate),
        capped: Boolean(parsed?.capped),
      };
      setBoundedEdge(edgeL1CountCache, makeCountL1Key(resolvedVer), cleanResult, EDGE_L1_SUMMARY_TTL_MS);
      return { ...cleanResult, available: true };
    } catch {}
  }

  if (isSummaryFastPathEligibleEdge(filter)) {
    const sumRes = await getSavedAudienceSummaryCachedEdge(dbClient, cleanAdvId);
    if (sumRes.available) {
      const fast = resolveSummaryFastPathCountEdge(filter, sumRes.summary);
      if (fast !== null) {
        const freshVer = parsePositiveVersionEdge(sumRes.summary.audienceVersion, resolvedVer);
        const result = { count: fast, isEstimate: false, capped: false };
        setBoundedEdge(edgeL1CountCache, makeCountL1Key(freshVer), result, EDGE_L1_SUMMARY_TTL_MS);
        upstashPipeline(
          [["SET", makeCountRedisKey(freshVer), JSON.stringify(result), "EX", EDGE_COUNT_REDIS_TTL_SEC]],
          500,
        ).catch(() => {});
        return { ...result, available: true };
      }
    }
  }

  try {
    const { data, error } = await dbClient.rpc("get_advertiser_audience_count", {
      p_advertiser_id: cleanAdvId,
      p_include_mask: filter.includeMask,
      p_any_mask: filter.anyMask,
      p_exclude_mask: filter.excludeMask,
      p_cta_mask: filter.ctaMask,
      p_category_mask: filter.categoryMask,
      p_recency_days: filter.recencyDays,
      p_min_views: filter.minViews,
    });
    if (error) {
      if (isMissingSavedAudienceMigrationEdge(error)) {
        return { count: 0, isEstimate: false, capped: false, available: false };
      }
      return { count: 0, isEstimate: false, capped: false, available: false, error: true };
    }
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    const authVer = parsePositiveVersionEdge(obj.audienceVersion ?? obj.audience_version, resolvedVer);
    setL1VersionMonotonicEdge(cleanAdvId, authVer);
    const result = {
      count: Math.max(0, Math.floor(Number(obj.count || 0) || 0)),
      isEstimate: Boolean(obj.isEstimate ?? obj.is_estimate),
      capped: Boolean(obj.capped),
    };
    setBoundedEdge(edgeL1CountCache, makeCountL1Key(authVer), result, EDGE_L1_SUMMARY_TTL_MS);
    const writeCmds: Array<Array<string | number>> = [
      ["SET", makeCountRedisKey(authVer), JSON.stringify(result), "EX", EDGE_COUNT_REDIS_TTL_SEC],
    ];
    if (authVer !== resolvedVer) {
      writeCmds.push(buildMonotonicSetVerCmdEdge(`aud:ver:v1:${cleanAdvId}`, authVer));
    }
    upstashPipeline(writeCmds, 500).catch(() => {});
    return { ...result, available: true };
  } catch {
    return { count: 0, isEstimate: false, capped: false, available: false };
  }
}

export async function matchViewerSavedAudiencesEdge(
  viewerId: string | null | undefined,
  advertiserIds: string[],
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  options?: { useCache?: boolean; bypassCache?: boolean },
): Promise<Map<string, SavedAudienceMatchRowEdge>> {
  const out = new Map<string, SavedAudienceMatchRowEdge>();
  const cleanViewer = String(viewerId || "").trim().toLowerCase();
  const uniqueAdv = Array.from(
    new Set((advertiserIds || []).map((id) => String(id || "").trim().toLowerCase()).filter((id) => UUID_RE.test(id))),
  ).slice(0, 200);
  if (!UUID_RE.test(cleanViewer) || uniqueAdv.length === 0 || typeof dbClient?.rpc !== "function") {
    return out;
  }

  const useCache = options?.bypassCache === true ? false : options?.useCache === true;
  const now = Date.now();
  const verMap = useCache
    ? await resolveAdvertiserAudienceVersionsBatchEdge(uniqueAdv)
    : new Map<string, number>();
  const getVer = (advId: string) => verMap.get(advId) ?? 1;
  const makeMatchKey = (advId: string) => `${cleanViewer}:${advId}:v${getVer(advId)}`;
  const makeMatchRedisKey = (advId: string) => `aud:match:v1:${cleanViewer}:${advId}:v${getVer(advId)}`;

  let missAfterL1 = uniqueAdv;
  if (useCache) {
    missAfterL1 = [];
    for (const advId of uniqueAdv) {
      const l1 = edgeL1MatchCache.get(makeMatchKey(advId));
      if (l1 && now < l1.expiresAt) {
        if (l1.value) out.set(advId, l1.value);
      } else {
        missAfterL1.push(advId);
      }
    }
    if (missAfterL1.length === 0) return out;
  }

  let missAfterRedis = missAfterL1;
  if (useCache) {
    const rRes = await upstashPipeline(
      missAfterL1.map((advId) => ["GET", makeMatchRedisKey(advId)]),
      500,
    ).catch(() => null);
    if (Array.isArray(rRes) && rRes.length === missAfterL1.length) {
      missAfterRedis = [];
      for (let i = 0; i < missAfterL1.length; i++) {
        const advId = missAfterL1[i];
        const raw = rRes[i]?.result;
        if (typeof raw === "string") {
          const parsed = deserializeMatchRowEdge(advId, raw);
          if (parsed !== undefined) {
            setBoundedEdge(edgeL1MatchCache, makeMatchKey(advId), parsed, EDGE_MATCH_L1_TTL_MS, EDGE_MAX_L1_MATCH_ENTRIES);
            if (parsed) out.set(advId, parsed);
            continue;
          }
        }
        missAfterRedis.push(advId);
      }
    }
  }

  if (missAfterRedis.length === 0) return out;

  try {
    const { data, error } = await dbClient.rpc("match_viewer_saved_audiences", {
      p_viewer_id: cleanViewer,
      p_advertiser_ids: missAfterRedis,
    });
    if (error || !Array.isArray(data)) return out;
    const fetched = new Map<string, SavedAudienceMatchRowEdge>();
    for (const row of data as Array<Record<string, unknown>>) {
      const advId = String(row?.advertiser_id || "").trim().toLowerCase();
      if (!UUID_RE.test(advId)) continue;
      const hasFirstSeen = Object.prototype.hasOwnProperty.call(row, "first_seen_at");
      const mapped: SavedAudienceMatchRowEdge = {
        advertiserId: advId,
        flags: Math.max(0, Number(row?.flags || 0) || 0),
        ctaMask: Math.max(0, Number(row?.cta_mask || 0) || 0),
        categoryMask: Math.max(0, Number(row?.category_mask || 0) || 0),
        viewCount: Math.max(0, Number(row?.view_count || 0) || 0),
        lastSeenAt: row?.last_seen_at ? String(row.last_seen_at) : null,
        lastEngagedAt: row?.last_engaged_at ? String(row.last_engaged_at) : null,
        ...(hasFirstSeen
          ? { firstSeenAt: row?.first_seen_at ? String(row.first_seen_at) : null }
          : {}),
      };
      fetched.set(advId, mapped);
      out.set(advId, mapped);
    }
    if (useCache) {
      const cmds: Array<Array<string | number>> = [];
      for (const advId of missAfterRedis) {
        const entry = fetched.get(advId) ?? null;
        setBoundedEdge(edgeL1MatchCache, makeMatchKey(advId), entry, EDGE_MATCH_L1_TTL_MS, EDGE_MAX_L1_MATCH_ENTRIES);
        cmds.push(["SET", makeMatchRedisKey(advId), serializeMatchRowEdge(entry), "EX", EDGE_MATCH_REDIS_TTL_SEC]);
      }
      if (cmds.length > 0) upstashPipeline(cmds, 500).catch(() => {});
    }
  } catch {
    // Graceful no-op before migration applies
  }
  return out;
}

export async function loadSavedAudienceEnrolledEdge(
  adIds: string[],
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  options?: { useCache?: boolean; bypassCache?: boolean },
): Promise<Record<string, number>> {
  const uniqueIds = Array.from(
    new Set((adIds || []).map((id) => String(id || "").trim()).filter((id) => UUID_RE.test(id))),
  ).slice(0, 200);
  if (uniqueIds.length === 0 || typeof dbClient?.rpc !== "function") return {};

  const useCache = options?.bypassCache === true ? false : options?.useCache === true;
  const map: Record<string, number> = {};
  const now = Date.now();
  let missAfterL1 = uniqueIds;
  if (useCache) {
    missAfterL1 = [];
    for (const id of uniqueIds) {
      const l1 = edgeL1EnrolledCache.get(id);
      if (l1 && now < l1.expiresAt) {
        map[id] = l1.value;
      } else {
        missAfterL1.push(id);
      }
    }
    if (missAfterL1.length === 0) return map;
  }

  let missAfterRedis = missAfterL1;
  if (useCache) {
    const rRes = await upstashPipeline(
      missAfterL1.map((id) => ["GET", `aud:enrolled:v1:${id}`]),
      500,
    ).catch(() => null);
    if (Array.isArray(rRes) && rRes.length === missAfterL1.length) {
      missAfterRedis = [];
      for (let i = 0; i < missAfterL1.length; i++) {
        const id = missAfterL1[i];
        const raw = rRes[i]?.result;
        if (typeof raw === "string" && /^\d+$/.test(raw)) {
          const count = Math.max(0, Math.floor(Number(raw) || 0));
          setBoundedEdge(edgeL1EnrolledCache, id, count, EDGE_ENROLLED_L1_TTL_MS);
          map[id] = count;
          continue;
        }
        missAfterRedis.push(id);
      }
    }
  }

  if (missAfterRedis.length === 0) return map;

  try {
    const { data, error } = await dbClient.rpc("get_saved_audience_enrolled_counts", {
      p_ad_ids: missAfterRedis,
    });
    if (error || !Array.isArray(data)) return map;
    const fetched = new Map<string, number>();
    for (const row of data as Array<Record<string, unknown>>) {
      const id = String(row?.ad_id || "").trim();
      if (id) {
        const count = Math.max(0, Math.floor(Number(row?.enrolled_count || 0) || 0));
        fetched.set(id, count);
        map[id] = count;
      }
    }
    if (useCache) {
      const cmds: Array<Array<string | number>> = [];
      for (const id of missAfterRedis) {
        const count = fetched.get(id) ?? 0;
        setBoundedEdge(edgeL1EnrolledCache, id, count, EDGE_ENROLLED_L1_TTL_MS);
        cmds.push(["SET", `aud:enrolled:v1:${id}`, String(count), "EX", EDGE_ENROLLED_REDIS_TTL_SEC]);
      }
      if (cmds.length > 0) upstashPipeline(cmds, 500).catch(() => {});
    }
    return map;
  } catch {
    return map;
  }
}

export function mapRawSummaryToEdge(raw: unknown): SavedAudienceSummaryEdge {
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const n = (k1: string, k2: string) => Math.max(0, Math.floor(Number(obj[k1] ?? obj[k2] ?? 0) || 0));
  const totalCount = n("totalCount", "total_count");
  const rawHidden = obj.hidden ?? obj.hidden_until_completion;
  const hidden = typeof rawHidden === "boolean" ? rawHidden : totalCount <= 0;
  const rawHasCompleted = obj.hasCompletedAd ?? obj.has_completed_ad;
  const hasCompletedAd = typeof rawHasCompleted === "boolean" ? rawHasCompleted : totalCount > 0;
  const rawCleared = obj.clearedAt ?? obj.cleared_at;
  const clearedAt = typeof rawCleared === "string" && rawCleared.trim() ? rawCleared.trim() : null;
  const rawVer = Number(obj.audienceVersion ?? obj.audience_version ?? 1);
  const audienceVersion = Number.isFinite(rawVer) && rawVer >= 1 ? Math.floor(rawVer) : 1;
  return {
    totalCount,
    viewedCount: n("viewedCount", "viewed_count"),
    clickedCtaCount: n("clickedCtaCount", "clicked_cta_count"),
    noCtaClickCount: n("noCtaClickCount", "no_cta_click_count"),
    bookmarkedCount: n("bookmarkedCount", "bookmarked_count"),
    pinnedCount: n("pinnedCount", "pinned_count"),
    pitchRequestedCount: n("pitchRequestedCount", "pitch_requested_count"),
    pitchedCount: n("pitchedCount", "pitched_count"),
    inquiryBoughtCount: n("inquiryBoughtCount", "inquiry_bought_count"),
    inquiryTalkingCount: n("inquiryTalkingCount", "inquiry_talking_count"),
    inquiryNotYetCount: n("inquiryNotYetCount", "inquiry_not_yet_count"),
    polledCount: n("polledCount", "polled_count"),
    sharedCount: n("sharedCount", "shared_count"),
    hidden,
    hasCompletedAd,
    clearedAt,
    audienceVersion,
  };
}

/**
 * O(1) instant Clear Saved Audience for Edge runtime.
 * Resets stats + sets cleared_at epoch + hides Saved Audience until another paid ad completes.
 * Zero bulk DELETE on advertiser_audience, zero Redis SCAN/KEYS.
 */
export async function clearSavedAudienceEdge(
  // deno-lint-ignore no-explicit-any
  dbClient: any,
  advertiserId: string,
): Promise<{
  success: boolean;
  code?: string;
  clearedAt?: string | null;
  audienceVersion?: number;
  summary?: SavedAudienceSummaryEdge;
}> {
  const cleanAdvId = String(advertiserId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanAdvId)) {
    return { success: false, code: "INVALID_ADVERTISER_ID" };
  }
  try {
    const { data, error } = await dbClient.rpc("clear_advertiser_audience", {
      p_advertiser_id: cleanAdvId,
    });
    if (error) {
      if (isMissingSavedAudienceMigrationEdge(error)) {
        return { success: false, code: "MIGRATION_PENDING" };
      }
      return { success: false, code: "CLEAR_FAILED" };
    }
    const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
    if (obj.success !== true) {
      return { success: false, code: String(obj.code || "CLEAR_FAILED") };
    }
    const clearedAt =
      typeof obj.clearedAt === "string" && obj.clearedAt.trim() ? obj.clearedAt.trim() : new Date().toISOString();
    const rawVer = Number(obj.audienceVersion ?? 2);
    const audienceVersion = Number.isFinite(rawVer) && rawVer >= 1 ? Math.floor(rawVer) : 2;
    const summary: SavedAudienceSummaryEdge = {
      ...emptySavedAudienceSummaryEdge(),
      hidden: true,
      hasCompletedAd: false,
      clearedAt,
      audienceVersion,
    };

    const prevVer = getFreshL1VersionEdge(cleanAdvId) ?? 1;
    const effectiveVer = Math.max(prevVer, audienceVersion);
    purgeAdvertiserL1CachesEdge(cleanAdvId);
    setBoundedEdge(edgeL1SummaryCache, cleanAdvId, summary, EDGE_L1_SUMMARY_TTL_MS);
    setL1VersionMonotonicEdge(cleanAdvId, effectiveVer);

    await upstashPipeline(
      [
        ["SET", `aud:summary:v1:${cleanAdvId}`, JSON.stringify(summary), "EX", EDGE_SUMMARY_REDIS_TTL_SEC],
        buildMonotonicSetVerCmdEdge(`aud:ver:v1:${cleanAdvId}`, audienceVersion),
        ["DEL", EDGE_ACTIVE_RETARGET_META_REDIS_KEY],
        ["DEL", EDGE_ACTIVE_RETARGET_REDIS_KEY],
      ],
      600,
    ).catch(() => {});

    return { success: true, clearedAt, audienceVersion, summary };
  } catch {
    return { success: false, code: "CLEAR_FAILED" };
  }
}

const GDPR_SAVED_AUDIENCE_BATCH_LIMIT_EDGE = 5_000;
const GDPR_SAVED_AUDIENCE_MAX_BATCHES_EDGE = 5;

function isMissingSavedAudienceMigrationEdge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = String((err as { code?: unknown }).code || "");
  const msg = String((err as { message?: unknown }).message || "").toLowerCase();
  return (
    code === "42P01" ||
    code === "42883" ||
    code === "42703" ||
    code === "PGRST202" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    msg.includes("does not exist") ||
    msg.includes("could not find")
  );
}

/**
 * Bounded GDPR erasure of `advertiser_audience` rows (viewer & advertiser sides).
 * Safe/non-fatal if the migration is not yet deployed.
 */
export async function deleteSavedAudienceForUserBoundedEdge(
  userId: string | null | undefined,
  // deno-lint-ignore no-explicit-any
  dbClient: any,
): Promise<{ deletedViewer: number; deletedAdvertiser: number; hasMore: boolean; available: boolean }> {
  const cleanUserId = String(userId || "").trim().toLowerCase();
  if (!UUID_RE.test(cleanUserId) || typeof dbClient?.rpc !== "function") {
    return { deletedViewer: 0, deletedAdvertiser: 0, hasMore: false, available: false };
  }

  let deletedViewer = 0;
  let deletedAdvertiser = 0;
  let hasMore = false;

  for (let i = 0; i < GDPR_SAVED_AUDIENCE_MAX_BATCHES_EDGE; i++) {
    try {
      const { data, error } = await dbClient.rpc("delete_advertiser_audience_for_user", {
        p_user_id: cleanUserId,
        p_batch_limit: GDPR_SAVED_AUDIENCE_BATCH_LIMIT_EDGE,
      });
      if (error) {
        if (isMissingSavedAudienceMigrationEdge(error)) {
          return { deletedViewer, deletedAdvertiser, hasMore: false, available: false };
        }
        console.warn(
          "delete_advertiser_audience_for_user RPC warning:",
          (error as { message?: unknown })?.message || error,
        );
        return { deletedViewer, deletedAdvertiser, hasMore: true, available: true };
      }
      const obj = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
      deletedViewer += Math.max(0, Math.floor(Number(obj.deletedViewer ?? obj.deleted_viewer ?? 0) || 0));
      deletedAdvertiser += Math.max(
        0,
        Math.floor(Number(obj.deletedAdvertiser ?? obj.deleted_advertiser ?? 0) || 0),
      );
      hasMore = Boolean(obj.hasMore ?? obj.has_more);
      if (!hasMore) break;
    } catch {
      return { deletedViewer, deletedAdvertiser, hasMore: true, available: false };
    }
  }

  return { deletedViewer, deletedAdvertiser, hasMore, available: true };
}
