import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = process.cwd();
let cachedDeliveryControlExports: Record<string, unknown> | null = null;

function loadRealDeliveryControlEdge(): Record<string, unknown> {
  if (cachedDeliveryControlExports) return cachedDeliveryControlExports;
  const absPath = path.join(ROOT, "supabase/functions/_shared/deliveryControl.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", transpiled);
  fn(
    (s: string) => {
      throw new Error(`Unexpected import in deliveryControl.ts: ${s}`);
    },
    mod,
    mod.exports
  );
  cachedDeliveryControlExports = mod.exports;
  return mod.exports;
}

const GEO_STUB: Record<string, unknown> = {
  REDIS_GEO_HASH_TAG: "ad_geo",
  MAX_GEO_REGION_KEYS_EDGE: 100,
  GEO_OTHER_BUCKET_EDGE: "__OTHER__",
  GEO_UNKNOWN_COUNTRY: "XX",
  normalizeGeoCountryCodeEdge: (raw: unknown) => {
    const s = String(raw || "").trim().toUpperCase();
    return /^[A-Z]{2}$/.test(s) ? s : "XX";
  },
  normalizeGeoRegionCodeEdge: () => null,
  extractViewerGeoFromHeadersEdge: () => ({ country: "XX", region: null }),
  resolveGeoShardTagForAdEdge: () => "ad_geo",
  resolveGeoKeysForShardTagEdge: (shardTag: string, adId: string) => ({
    shardTag,
    dirtyKey: `buf:{${shardTag}}:dirty`,
    viewsKey: `buf:{${shardTag}}:v:${adId}`,
    clicksKey: `buf:{${shardTag}}:c:${adId}`,
    regionViewsKey: `buf:{${shardTag}}:rv:${adId}`,
    regionClicksKey: `buf:{${shardTag}}:rc:${adId}`,
  }),
  resolveGeoBucketKeysEdge: (adId: string) => ({
    shardTag: "ad_geo",
    dirtyKey: "buf:{ad_geo}:dirty",
    viewsKey: `buf:{ad_geo}:v:${adId}`,
    clicksKey: `buf:{ad_geo}:c:${adId}`,
    regionViewsKey: `buf:{ad_geo}:rv:${adId}`,
    regionClicksKey: `buf:{ad_geo}:rc:${adId}`,
  }),
  getGeoReadTagsForAdEdge: () => ["ad_geo"],
  buildGeoPipelineCommandsEdge: () => [],
  normalizeGeoCountMapEdge: (raw: unknown) =>
    raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, number>) } : {},
  mergeGeoCountMapsEdge: (a: Record<string, number>, b: Record<string, number>) => ({
    ...(a || {}),
    ...(b || {}),
  }),
  capGeoMapWithOtherEdge: (raw: Record<string, number>) => raw || {},
  sanitizeGeoRegionMapEdge: (raw: unknown) =>
    raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, number>) } : {},
  recordAdGeoFallbackEdge: async () => {},
  compensateGeoPipelineEdge: () => {},
  reconcileGeoTailEdge: () => {},
  scheduleGeoDeltaEdge: () => {},
};

const NEW_SIGNUP_SUPPLY_STUB: Record<string, unknown> = {
  NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY_EDGE: "new_signups:dirty_ads",
  NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC_EDGE: 1800,
  getAdNewSignupCacheKeyEdge: (adId: string) => `ad:new_signups:${adId}`,
  enqueueDirtyNewSignupAdsEdge: () => {},
  loadEligibleNewSignupCountsByAdIdsEdge: async () => new Map<string, number>(),
  warmNewSignupSupplyForAdEdge: async () => 0,
};

const SAVED_AUDIENCE_STUB: Record<string, unknown> = {
  invalidateSavedAudienceCacheForAdvertiserEdge: async () => {},
  invalidateSavedAudienceCacheByEmailEdge: async () => {},
  invalidateActiveRetargetAdvertisersEdge: () => {},
  syncActiveRetargetAdvertiserRedisEdge: async () => {},
  getActiveRetargetAdvertiserIdsEdge: async () => ({
    mode: "empty",
    advertiserIds: [],
    degraded: false,
  }),
  fetchViewerRetargetCandidateAdsEdge: async () => [],
  matchViewerSavedAudiencesEdge: async () => new Map(),
  loadSavedAudienceEnrolledEdge: async () => new Map(),
  extractRetargetAdvertiserIdEdge: () => null,
  evaluateSavedAudienceDeliveryEdge: () => ({ allow: true }),
  clearSavedAudienceEdge: async () => ({ success: true, cleared: 0 }),
  deleteSavedAudienceForUserBoundedEdge: async () => ({
    deletedViewer: 0,
    deletedAdvertiser: 0,
    hasMore: false,
    available: true,
  }),
};

const AD_CREDIT_CACHE_STUB: Record<string, unknown> = {
  AD_CREDIT_EPOCH_KEY_EDGE: "ad_credit:epoch",
  AD_CREDIT_CACHE_KEY_PREFIX_EDGE: "ad_credit:active:",
  AD_CREDIT_USER_VER_KEY_PREFIX_EDGE: "ad_credit:ver:",
  getUserAdCreditCacheKeyEdge: (email: string) => `ad_credit:active:${email.toLowerCase().trim()}`,
  getUserAdCreditVersionKeyEdge: (email: string) => `ad_credit:ver:${email.toLowerCase().trim()}`,
  getOrLoadCachedUserAdCreditEdge: async <E = never>(
    _email: string,
    loader: () => Promise<
      | { cacheable: true; payload: { credit: Record<string, unknown> | null; reachSummary: Record<string, unknown> | null } }
      | { cacheable: false; value: E }
    >
  ) => {
    const res = await loader();
    return res.cacheable
      ? { fromCache: false, cacheable: true, payload: res.payload }
      : { fromCache: false, cacheable: false, value: res.value };
  },
  invalidateUserAdCreditEdge: async () => {},
  __resetAdCreditCacheEdgeForTests: () => {},
};

const RATE_LIMIT_FALLBACK_STUB: Record<string, unknown> = {
  upstashPipeline: async () => null,
  delEdgeRedisKeys: async () => 0,
  isUpstashQuotaCircuitOpen: () => false,
  isUpstashQuotaErrorMessage: () => false,
  tripUpstashQuotaCircuit: () => {},
  checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
};

const REPLAY_GUARD_DB_STUB: Record<string, unknown> = {
  dbCheckReplayGuardKeys: async () => ({ ok: false }),
  dbAcquireReplayGuard: async () => ({ ok: false, unavailable: true }),
  dbReleaseReplayGuard: async () => {},
};

/**
 * Shared fallback resolver for newly introduced Edge `_shared` modules in legacy
 * pre-feature unit test harnesses. Tests covering these modules directly import
 * and exercise the real implementations (see adGeoDistribution, adDeliveryControl,
 * newSignupSupplyHotPath, savedAudienceRetargeting, viralScaleRetargeting tests).
 */
export function resolveNewEdgeSharedFallback(
  relPath: string,
  specifier: string,
  existingMocks?: Record<string, Record<string, unknown>>
): Record<string, unknown> | undefined {
  if (specifier === "../_shared/replayGuardDb.ts" || specifier === "./replayGuardDb.ts") {
    return REPLAY_GUARD_DB_STUB;
  }
  if (specifier === "../_shared/geoDistribution.ts" || specifier === "./geoDistribution.ts") {
    return GEO_STUB;
  }
  if (specifier === "../_shared/deliveryControl.ts" || specifier === "./deliveryControl.ts") {
    return loadRealDeliveryControlEdge();
  }
  if (specifier === "../_shared/newSignupSupply.ts" || specifier === "./newSignupSupply.ts") {
    return NEW_SIGNUP_SUPPLY_STUB;
  }
  if (
    relPath.endsWith("_shared/savedAudience.ts") &&
    specifier === "./rateLimit.ts"
  ) {
    const parentRl =
      existingMocks?.["../_shared/rateLimit.ts"] || existingMocks?.["./rateLimit.ts"];
    return parentRl ? { ...RATE_LIMIT_FALLBACK_STUB, ...parentRl } : RATE_LIMIT_FALLBACK_STUB;
  }
  if (specifier === "../_shared/savedAudience.ts" || specifier === "./savedAudience.ts") {
    return SAVED_AUDIENCE_STUB;
  }
  if (specifier === "../_shared/adCreditCache.ts" || specifier === "./adCreditCache.ts") {
    return AD_CREDIT_CACHE_STUB;
  }
  return undefined;
}
