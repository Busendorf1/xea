import { checkAccountBlockedEdge, getVerifiedUserEmail } from "../_shared/auth.ts";
import {
  type EdgeUserBehavioralSnapshot,
  getUserBehavioralSnapshotEdge,
  matchesBehavioralTargetingEdge,
  parseTargetingListEdge,
} from "../_shared/behavioralSegments.ts";
import { isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { signHighlightImpressionTokenEdge } from "../_shared/highlightImpressionToken.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { normalizeStringList } from "../_shared/targeting.ts";
import {
  hydrateEdgePublisherProfiles,
  isEdgePublisherAccountBlocked,
  sanitizeEdgePublicFeedItems,
} from "./feedProfiles.ts";

const EDGE_HIGHLIGHT_SELECT_FIELDS =
  "id, title, content, image_url, interest, created_at, scheduled_start_at, scheduled_end_at, expires_at, user_email, country, state, province, is_bidded, bid_price, is_boosted, boosted_amount, boosted_at, campaign_days, is_paused, admin_statement, is_ai_content, impression_count, is_admin_post, post_style, custom_brand_name, custom_logo_url, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, highlight_type, daily_retarget_cap, broadening_stage, target_behavior_segments, target_user_emails";

const EDGE_HIGHLIGHT_SELECT_FIELDS_FALLBACK =
  "id, title, content, image_url, interest, created_at, user_email, country, state, province, is_bidded, bid_price, campaign_days, is_paused, admin_statement, is_ai_content, highlight_type, daily_retarget_cap, broadening_stage";

const EDGE_HIGHLIGHT_TARGETING_COLUMNS = ["target_behavior_segments", "target_user_emails"] as const;

function isMissingColumnError(err: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (!err) return false;
  return err.code === "42703" || String(err.message || "").includes("does not exist");
}

function recordMissingTargetingColumns(
  err: { code?: unknown; message?: unknown } | null | undefined,
  missing: Set<string>,
): boolean {
  if (!err) return false;
  const msg = String(err.message || "").toLowerCase();
  let added = false;
  for (const col of EDGE_HIGHLIGHT_TARGETING_COLUMNS) {
    if (msg.includes(col) && !missing.has(col)) {
      missing.add(col);
      added = true;
    }
  }
  return added;
}

function buildEdgeFallbackSelectFields(missingTargetingCols: Set<string>): string {
  const remaining = EDGE_HIGHLIGHT_TARGETING_COLUMNS.filter((col) => !missingTargetingCols.has(col));
  return remaining.length > 0
    ? `${EDGE_HIGHLIGHT_SELECT_FIELDS_FALLBACK}, ${remaining.join(", ")}`
    : EDGE_HIGHLIGHT_SELECT_FIELDS_FALLBACK;
}

function normalizeGeoPart(raw: unknown): string {
  const cleaned = String(raw || "")
    .toLowerCase()
    .replace(/\b(state|province|region|county|district|lga)\b/g, "")
    .replace(/[\u0000-\u001f\u007f:]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64);
  return cleaned;
}

function hashKeySegmentShortEdge(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b) >>> 0;
  }
  return `h_${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function normalizeCountryShardKeyEdge(country?: string | null): string {
  const raw = String(country || "").trim().toLowerCase();
  if (!raw || raw === "all" || raw === "global" || raw === "placeholder" || raw === "__global__") {
    return "__global__";
  }
  return raw.replace(/:/g, "_").replace(/\s+/g, " ");
}

function normalizeSurfaceFilterEdge(raw?: unknown): "feed" | "status" | "all" {
  const s = String(raw || "").trim().toLowerCase();
  if (s === "feed") return "feed";
  if (s === "sidebar" || s === "status" || s === "news") return "status";
  return "all";
}

const HIGHLIGHTS_POOL_VERSION_KEY_EDGE = "highlights:v4:ver";
const HIGHLIGHTS_POOL_SHARD_PREFIX_EDGE = "highlights:active_pool:v4";
const HIGHLIGHTS_RESULT_CACHE_PREFIX_EDGE = "highlights:v4";
const SHARD_POOL_LIMIT_EDGE = 300;
const SHARED_HIGHLIGHTS_POOL_TTL_SECONDS = 45;
const SHARED_HIGHLIGHTS_RESULT_TTL_SECONDS = 300;
const SHARED_HIGHLIGHTS_POOL_L1_TTL_MS = 30 * 1000;
const MAX_L1_SHARD_ENTRIES_EDGE = 200;

function getHighlightPoolShardKeyEdge(
  ver: string,
  countryKey: string,
  typeKey: "feed" | "status",
): string {
  return `${HIGHLIGHTS_POOL_SHARD_PREFIX_EDGE}:${ver || "0"}:${normalizeCountryShardKeyEdge(countryKey)}:${typeKey}`;
}

export function getHighlightResultCacheKeyEdge(
  ver: string,
  country: string | null | undefined,
  state: string | null | undefined,
  city: string | null | undefined,
  interests: string[],
  surfaceType: "feed" | "status" | "all" = "all",
): string {
  const safeVer = String(ver || "0").trim().replace(/:/g, "_") || "0";
  const normCountry = normalizeGeoPart(country) || "all";
  const normState = normalizeGeoPart(state) || "all";
  const normCity = normalizeGeoPart(city) || "all";
  const normSurface: "feed" | "status" | "all" =
    surfaceType === "feed" || surfaceType === "status" ? surfaceType : "all";
  const dedupedInterests = Array.from(
    new Set(
      (interests || [])
        .map((s) =>
          String(s || "")
            .toLowerCase()
            .replace(/[\u0000-\u001f\u007f:,]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 40),
        )
        .filter(Boolean),
    ),
  )
    .sort()
    .slice(0, 20);
  const joined = dedupedInterests.join(",");
  const interestSegment = joined.length > 128 ? hashKeySegmentShortEdge(joined) : joined;
  return `${HIGHLIGHTS_RESULT_CACHE_PREFIX_EDGE}:${safeVer}:${normCountry}:${normState}:${normCity}:${normSurface}:${interestSegment}`;
}

const l1ShardedHighlightsPoolEdge = new Map<
  string,
  { rows: Array<Record<string, unknown>>; expiresAt: number }
>();
const inFlightShardPromisesEdge = new Map<
  string,
  Promise<{ rows: Array<Record<string, unknown>>; failed: boolean }>
>();
let cachedVerEdge = { ver: "0", expiresAt: 0 };

function setBoundedL1ShardEdge(key: string, rows: Array<Record<string, unknown>>): void {
  if (l1ShardedHighlightsPoolEdge.has(key)) {
    l1ShardedHighlightsPoolEdge.delete(key);
  } else if (l1ShardedHighlightsPoolEdge.size >= MAX_L1_SHARD_ENTRIES_EDGE) {
    const oldest = l1ShardedHighlightsPoolEdge.keys().next().value;
    if (oldest !== undefined) l1ShardedHighlightsPoolEdge.delete(oldest);
  }
  l1ShardedHighlightsPoolEdge.set(key, {
    rows,
    expiresAt: Date.now() + SHARED_HIGHLIGHTS_POOL_L1_TTL_MS,
  });
}

export function invalidateEdgeHighlightsPoolL1(): void {
  l1ShardedHighlightsPoolEdge.clear();
  cachedVerEdge = { ver: String(Date.now()), expiresAt: 0 };
}

async function getHighlightsVersionEdge(): Promise<string> {
  const now = Date.now();
  if (now < cachedVerEdge.expiresAt) return cachedVerEdge.ver;
  try {
    const res = await upstashPipeline([["GET", HIGHLIGHTS_POOL_VERSION_KEY_EDGE]], 800);
    const raw = res?.[0]?.result;
    const ver = raw !== null && raw !== undefined && String(raw).trim() ? String(raw).trim() : "0";
    cachedVerEdge = { ver, expiresAt: now + 5000 };
    return ver;
  } catch {
    return cachedVerEdge.ver;
  }
}

function isHighlightNotExpiredForPool(hl: Record<string, unknown>, nowMs: number): boolean {
  const createdMs = hl.created_at ? new Date(String(hl.created_at)).getTime() : nowMs;
  const scheduledMs = hl.scheduled_start_at
    ? new Date(String(hl.scheduled_start_at)).getTime()
    : NaN;
  const startMs =
    !Number.isNaN(scheduledMs) && scheduledMs > 0
      ? Math.max(createdMs, scheduledMs)
      : createdMs;
  const explicitEndMs = hl.expires_at
    ? new Date(String(hl.expires_at)).getTime()
    : hl.scheduled_end_at
    ? new Date(String(hl.scheduled_end_at)).getTime()
    : NaN;
  const days = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
  const endMs =
    !Number.isNaN(explicitEndMs) && explicitEndMs > startMs
      ? explicitEndMs
      : startMs + days * 86_400_000;
  if (nowMs >= startMs && nowMs > endMs) {
    return false;
  }
  return true;
}

async function loadSingleHighlightShardEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  ver: string,
  countryKey: string,
  typeKey: "feed" | "status",
): Promise<{ rows: Array<Record<string, unknown>>; failed: boolean }> {
  const shardKey = getHighlightPoolShardKeyEdge(ver, countryKey, typeKey);
  const now = Date.now();
  const l1 = l1ShardedHighlightsPoolEdge.get(shardKey);
  if (l1 && now < l1.expiresAt) {
    return { rows: l1.rows, failed: false };
  }
  if (l1) {
    l1ShardedHighlightsPoolEdge.delete(shardKey);
  }

  const existing = inFlightShardPromisesEdge.get(shardKey);
  if (existing) return existing;

  const promise = (async () => {
    try {
      // L2 Upstash Redis sharded pool (exact same non-targeting-stripped schema as Web)
      try {
        const redisRes = await upstashPipeline([["GET", shardKey]], 800);
        const cachedPoolStr = redisRes?.[0]?.result;
        if (typeof cachedPoolStr === "string" && cachedPoolStr) {
          const parsed = JSON.parse(cachedPoolStr);
          if (Array.isArray(parsed)) {
            const rows = parsed as Array<Record<string, unknown>>;
            setBoundedL1ShardEdge(shardKey, rows);
            return { rows, failed: false };
          }
        }
      } catch {
        // Non-fatal: fall through to DB query
      }

      const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
      const queryShard = (selectFields: string) => {
        // deno-lint-ignore no-explicit-any
        let q: any = supabase
          .from("newsactive")
          .select(selectFields)
          .or("is_paused.is.null,is_paused.eq.false");
        if (typeof q?.gte === "function") {
          q = q.gte("created_at", ninetyDaysAgo);
        }
        if (countryKey === "__global__") {
          if (typeof q?.or === "function") {
            q = q.or(
              "country.is.null,country.eq.,country.in.(all,All,ALL,global,Global,GLOBAL,placeholder,Placeholder,PLACEHOLDER)",
            );
          }
        } else {
          const clean = countryKey.trim();
          const lower = clean.toLowerCase();
          const upper = clean.toUpperCase();
          const title = lower.replace(/\b([a-z])/g, (m) => m.toUpperCase());
          const variants = clean ? Array.from(new Set([clean, lower, upper, title])) : [];
          if (typeof q?.in === "function" && variants.length > 0) {
            q = q.in("country", variants);
          } else if (typeof q?.eq === "function") {
            q = q.eq("country", countryKey);
          }
        }

        if (typeKey === "feed") {
          if (typeof q?.eq === "function") {
            q = q.eq("highlight_type", "feed");
          }
        } else if (typeof q?.or === "function") {
          q = q.or("highlight_type.eq.status,highlight_type.is.null");
        }

        return q
          .order("is_bidded", { ascending: false })
          .order("bid_price", { ascending: false, nullsFirst: false })
          .order("created_at", { ascending: false })
          .limit(SHARD_POOL_LIMIT_EDGE);
      };

      let hlRes = await queryShard(EDGE_HIGHLIGHT_SELECT_FIELDS);
      const missingTargetingCols = new Set<string>();
      let triedFallback = false;

      for (
        let attempt = 0;
        attempt < 3 && hlRes?.error && isMissingColumnError(hlRes.error);
        attempt++
      ) {
        const addedMissingTargeting = recordMissingTargetingColumns(
          hlRes.error,
          missingTargetingCols,
        );
        if (triedFallback && !addedMissingTargeting) {
          break;
        }
        triedFallback = true;
        hlRes = await queryShard(buildEdgeFallbackSelectFields(missingTargetingCols));
      }

      if (hlRes?.error) {
        return { rows: [], failed: true };
      }

      const rawHighlights = Array.isArray(hlRes?.data)
        ? (hlRes.data as Array<Record<string, unknown>>)
        : [];
      const nowMs = Date.now();
      const activeHighlights = rawHighlights.filter((h) =>
        isHighlightNotExpiredForPool(h, nowMs),
      );

      setBoundedL1ShardEdge(shardKey, activeHighlights);
      upstashPipeline(
        [
          [
            "SET",
            shardKey,
            JSON.stringify(activeHighlights),
            "EX",
            SHARED_HIGHLIGHTS_POOL_TTL_SECONDS,
          ],
        ],
        800,
      ).catch(() => null);

      return { rows: activeHighlights, failed: false };
    } catch {
      return { rows: [], failed: true };
    } finally {
      inFlightShardPromisesEdge.delete(shardKey);
    }
  })();

  inFlightShardPromisesEdge.set(shardKey, promise);
  return promise;
}

async function loadActiveHighlightsPoolWithStatusEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  ver: string,
  country?: string | null,
  surfaceType: "feed" | "status" | "all" = "all",
): Promise<{ rows: Array<Record<string, unknown>>; failed: boolean; partialFailure: boolean }> {
  const requestedCountry = normalizeCountryShardKeyEdge(country);
  const countryShards =
    requestedCountry === "__global__" ? ["__global__"] : [requestedCountry, "__global__"];
  const typeShards: Array<"feed" | "status"> =
    surfaceType === "feed" ? ["feed"] : surfaceType === "status" ? ["status"] : ["feed", "status"];

  const requests: Array<Promise<{ rows: Array<Record<string, unknown>>; failed: boolean }>> = [];
  for (const ck of countryShards) {
    for (const tk of typeShards) {
      requests.push(loadSingleHighlightShardEdge(supabase, ver, ck, tk));
    }
  }

  const results = await Promise.all(requests);
  const failed = results.every((r) => r.failed);
  const partialFailure = !failed && results.some((r) => r.failed);
  const dedup = new Map<string, Record<string, unknown>>();
  const anon: Array<Record<string, unknown>> = [];
  for (const res of results) {
    for (const row of res.rows) {
      const id = row?.id ? String(row.id) : "";
      if (id) {
        if (!dedup.has(id)) dedup.set(id, row);
      } else {
        anon.push(row);
      }
    }
  }
  return { rows: [...dedup.values(), ...anon], failed, partialFailure };
}

function hasHighlightViewerFieldsEdge(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  const hasGeoOrInterest =
    "country" in rec || "state" in rec || "location" in rec || "interest" in rec;
  const hasMonetization =
    ("monetized" in rec && "has_cancelled_monetization" in rec) ||
    "is_career" in rec ||
    "is_affiliate" in rec;
  return hasGeoOrInterest && hasMonetization;
}

function isHighlightLive(hl: Record<string, unknown>, nowMs: number): boolean {
  if (hl.is_paused) return false;
  const adminStmt = String(hl.admin_statement || "").toUpperCase();
  if (adminStmt.startsWith("REJECTED:") || adminStmt.startsWith("BLOCKED:")) return false;

  if (hl.scheduled_start_at) {
    const startMs = new Date(String(hl.scheduled_start_at)).getTime();
    if (!Number.isNaN(startMs) && startMs > nowMs) return false;
  }

  const explicitEnd = hl.expires_at || hl.scheduled_end_at;
  if (explicitEnd) {
    const endMs = new Date(String(explicitEnd)).getTime();
    if (!Number.isNaN(endMs)) return endMs > nowMs;
  }

  const baseStart = hl.scheduled_start_at || hl.created_at;
  const days = Math.max(1, Math.min(90, Number(hl.campaign_days || 1)));
  if (baseStart) {
    const startMs = new Date(String(baseStart)).getTime();
    if (!Number.isNaN(startMs)) {
      return startMs + days * 86400 * 1000 > nowMs;
    }
  }
  return true;
}

export async function handleGetHighlights(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
  options?: { blockChecked?: boolean },
): Promise<Response> {
  const verifiedEmail = await getVerifiedUserEmail(req);
  const viewerEmail =
    verifiedEmail && verifiedEmail !== "service_role"
      ? verifiedEmail
      : verifiedEmail === "service_role"
        ? String(req.headers.get("x-user-email") || body?.email || "")
            .toLowerCase()
            .trim()
        : "";

  if (!viewerEmail) {
    return jsonResponse({ highlights: [], profiles: {}, error: "Authentication required." }, 401);
  }

  if (verifiedEmail !== "service_role" && !options?.blockChecked) {
    const blockInfo = await checkAccountBlockedEdge(supabase, viewerEmail);
    if (blockInfo.blocked) {
      return jsonResponse(
        {
          code: "ACCOUNT_BLOCKED",
          blocked: true,
          blockType: blockInfo.blockType || "permanent",
          blockedUntil: blockInfo.blockedUntil ?? null,
          reason: blockInfo.reason ?? null,
          highlights: [],
          profiles: {},
          error: blockInfo.message || "Your account is currently blocked from accessing Paayh.",
        },
        403,
      );
    }
  }

  const surfaceFilter = normalizeSurfaceFilterEdge(body?.type || body?.highlightType);

  // Read-only L2 Redis lookup for viewer targeting profile & blocked advertisers
  let cachedViewerProfile: Record<string, unknown> | null = null;
  let redisBlockedAdvertisers: string[] | null = null;
  let preRedisBlockedAdvRaw: string[] | null = null;
  let redisConnectedForPrePipe = false;
  try {
    const prePipe = await upstashPipeline(
      [
        ["GET", `user:profile:${viewerEmail}`],
        ["GET", `blocked:advertisers:sync:${viewerEmail}`],
        ["SMEMBERS", `blocked:advertisers:${viewerEmail}`],
      ],
      800,
    );
    if (Array.isArray(prePipe) && prePipe.length >= 3) {
      redisConnectedForPrePipe = true;
      const rawProf = prePipe[0]?.result;
      if (typeof rawProf === "string" && rawProf.trim()) {
        try {
          const parsedProf = JSON.parse(rawProf);
          if (hasHighlightViewerFieldsEdge(parsedProf)) {
            const profEmail = String(parsedProf.email || "").toLowerCase().trim();
            if (!profEmail || profEmail === viewerEmail) {
              cachedViewerProfile = parsedProf;
            }
          }
        } catch {
          // Malformed cached profile — fall back to DB
        }
      }
      if (Array.isArray(prePipe[2]?.result)) {
        preRedisBlockedAdvRaw = prePipe[2].result
          .map((v) => String(v || "").toLowerCase().trim())
          .filter(Boolean);
      }
      if (String(prePipe[1]?.result || "") === "1" && preRedisBlockedAdvRaw !== null) {
        redisBlockedAdvertisers = preRedisBlockedAdvRaw;
      }
    }
  } catch {
    // Non-fatal: fall back to DB
  }

  const [ver, blockedAdvRes, viewerRes] = await Promise.all([
    getHighlightsVersionEdge(),
    redisBlockedAdvertisers !== null
      ? Promise.resolve({
          data: redisBlockedAdvertisers.map((advertiser_email) => ({ advertiser_email })),
          error: null,
        })
      : supabase
          .from("blocked_advertisers")
          .select("advertiser_email")
          .eq("reporter_email", viewerEmail)
          .limit(500),
    cachedViewerProfile
      ? Promise.resolve({ data: cachedViewerProfile, error: null })
      : supabase
          .from("users")
          .select(
            "interest, country, state, location, monetized, monetization_clicks, has_cancelled_monetization, is_career, is_affiliate",
          )
          .eq("email", viewerEmail)
          .maybeSingle(),
  ]);

  if (
    redisConnectedForPrePipe &&
    redisBlockedAdvertisers === null &&
    !blockedAdvRes?.error &&
    Array.isArray(blockedAdvRes?.data)
  ) {
    const dbAdvs = blockedAdvRes.data
      .map((r: { advertiser_email?: unknown }) => String(r?.advertiser_email || "").toLowerCase().trim())
      .filter(Boolean);
    const mergedAdvs = Array.from(new Set([...dbAdvs, ...(preRedisBlockedAdvRaw || [])]));
    const syncCmds: Array<Array<string | number>> = [];
    if (mergedAdvs.length > 0) {
      syncCmds.push(["SADD", `blocked:advertisers:${viewerEmail}`, ...mergedAdvs]);
      syncCmds.push(["EXPIRE", `blocked:advertisers:${viewerEmail}`, 86400 * 90]);
    }
    syncCmds.push(["SET", `blocked:advertisers:sync:${viewerEmail}`, "1", "EX", 3600]);
    upstashPipeline(syncCmds, 800).catch(() => null);
  }

  const viewerProfile = viewerRes?.data || null;
  const rawViewerMonetized = String(viewerProfile?.monetized ?? "").toLowerCase().trim();
  const isViewerMonetized =
    !Boolean(viewerProfile?.has_cancelled_monetization) &&
    rawViewerMonetized !== "no" &&
    (rawViewerMonetized === "yes" ||
      rawViewerMonetized === "true" ||
      rawViewerMonetized === "1" ||
      rawViewerMonetized === "t" ||
      viewerProfile?.monetized === true ||
      Number(viewerProfile?.monetization_clicks || 0) >= 500 ||
      Boolean(viewerProfile?.is_career) ||
      Boolean(viewerProfile?.is_affiliate) ||
      isAdminEmail(viewerEmail));
  const viewerInterestList = normalizeStringList(viewerProfile?.interest);
  const viewerInterests = new Set<string>(viewerInterestList);
  const rawViewerCountry = String(body?.country || viewerProfile?.country || "").trim();
  const normViewerCountry =
    rawViewerCountry && rawViewerCountry.toLowerCase() !== "placeholder"
      ? rawViewerCountry.toLowerCase()
      : "";
  const normViewerState = normalizeGeoPart(body?.state || viewerProfile?.state);
  const normViewerCity = normalizeGeoPart(body?.city || viewerProfile?.location);

  // Check city-scoped L2 Redis geo/interest cache (parity with Web `highlightsCache.ts`)
  const resultCacheKey = getHighlightResultCacheKeyEdge(
    ver,
    normViewerCountry || null,
    normViewerState || null,
    normViewerCity || null,
    viewerInterestList,
    surfaceFilter,
  );
  let rawPoolRows: Array<Record<string, unknown>> | null = null;
  let cameFromResultCache = false;
  let poolPartialFailure = false;
  try {
    const resCache = await upstashPipeline([["GET", resultCacheKey]], 800);
    const cachedStr = resCache?.[0]?.result;
    if (typeof cachedStr === "string" && cachedStr) {
      const parsed = JSON.parse(cachedStr);
      if (Array.isArray(parsed)) {
        rawPoolRows = parsed as Array<Record<string, unknown>>;
        cameFromResultCache = true;
      }
    }
  } catch {
    // Non-fatal: fall through to sharded pool loader
  }

  if (!rawPoolRows) {
    const poolRes = await loadActiveHighlightsPoolWithStatusEdge(
      supabase,
      ver,
      normViewerCountry || null,
      surfaceFilter,
    );
    if (poolRes.failed) {
      return jsonResponse({ highlights: [], profiles: {}, count: 0 });
    }
    poolPartialFailure = poolRes.partialFailure;
    rawPoolRows = poolRes.rows;
  }

  const rawHighlights = rawPoolRows;

  const sortByBidAndRecency = (a: Record<string, unknown>, b: Record<string, unknown>) => {
    const aBid = Number(a.bid_price || 0);
    const bBid = Number(b.bid_price || 0);
    const aIsBidded = Boolean(a.is_bidded || aBid > 0);
    const bIsBidded = Boolean(b.is_bidded || bBid > 0);
    if (aIsBidded && !bIsBidded) return -1;
    if (!aIsBidded && bIsBidded) return 1;
    if (aIsBidded && bIsBidded && bBid !== aBid) return bBid - aBid;
    return (
      new Date(String(b.created_at || 0)).getTime() -
      new Date(String(a.created_at || 0)).getTime()
    );
  };

  const nowMs = Date.now();
  let geoMatchedHighlights: Array<Record<string, unknown>>;

  if (cameFromResultCache) {
    geoMatchedHighlights = rawHighlights.filter((hl) => isHighlightLive(hl, nowMs));
  } else {
    const strictHighlights: Array<Record<string, unknown>> = [];
    const fallbackHighlights: Array<{ hl: Record<string, unknown>; affinityScore: number }> = [];

    for (const hl of rawHighlights as Array<Record<string, unknown>>) {
      if (!isHighlightLive(hl, nowMs)) continue;

      const createdAtMs = hl.created_at ? new Date(String(hl.created_at)).getTime() : nowMs;
      const schedStartMs = hl.scheduled_start_at
        ? new Date(String(hl.scheduled_start_at)).getTime()
        : NaN;
      const startMs =
        !Number.isNaN(schedStartMs) && schedStartMs > 0
          ? Math.max(createdAtMs, schedStartMs)
          : createdAtMs;
      const explicitEndRaw = hl.expires_at || hl.scheduled_end_at;
      const explicitEndMs = explicitEndRaw ? new Date(String(explicitEndRaw)).getTime() : NaN;
      const fallbackDurationMs =
        Math.max(1, Math.min(90, Number(hl.campaign_days || 1))) * 86_400_000;
      const endMs =
        !Number.isNaN(explicitEndMs) && explicitEndMs > startMs
          ? explicitEndMs
          : startMs + fallbackDurationMs;
      const totalMs = Math.max(3_600_000, endMs - startMs);
      const elapsedRatio = Math.max(0, nowMs - startMs) / totalMs;
      const stage = Math.max(
        Number(hl.broadening_stage || 0),
        elapsedRatio >= 0.8 ? 2 : elapsedRatio >= 0.5 ? 1 : 0,
      );
      const isBroadened50Pct = stage >= 1;
      const isBroadened80Pct = stage >= 2;

      let interestMatched = true;
      if (viewerInterests.size > 0 && hl.interest) {
        const hlInterests = normalizeStringList(hl.interest).filter((tok) => tok !== "general");
        if (hlInterests.length > 0 && !hlInterests.some((tok) => viewerInterests.has(tok))) {
          interestMatched = false;
        }
      }

      let countryMatched = true;
      const hlCountry = String(hl.country || "").trim().toLowerCase();
      if (hlCountry && hlCountry !== "all" && hlCountry !== "global" && normViewerCountry) {
        const canonicalCountry = (c: string): string => {
          const v = c.toLowerCase().trim();
          if (v === "us" || v === "usa" || v === "united states" || v === "united states of america") return "us";
          if (v === "ng" || v === "nga" || v === "nigeria") return "ng";
          if (v === "uk" || v === "gb" || v === "united kingdom" || v === "great britain" || v === "england") return "uk";
          if (v === "uae" || v === "ae" || v === "united arab emirates") return "uae";
          if (v === "za" || v === "south africa") return "za";
          if (v === "ca" || v === "canada") return "ca";
          if (v === "gh" || v === "ghana") return "gh";
          if (v === "ke" || v === "kenya") return "ke";
          return v;
        };
        if (canonicalCountry(hlCountry) !== canonicalCountry(normViewerCountry)) {
          countryMatched = false;
        }
      }

      let stateMatched = true;
      const hlState = normalizeGeoPart(hl.state);
      const hlProvince = normalizeGeoPart(hl.province);
      if (hlState && hlState !== "all" && (normViewerState || normViewerCity)) {
        const stHit =
          (normViewerState && (normViewerState.includes(hlState) || hlState.includes(normViewerState))) ||
          (normViewerCity && (normViewerCity.includes(hlState) || hlState.includes(normViewerCity)));
        if (!stHit) stateMatched = false;
      }
      if (stateMatched && hlProvince && hlProvince !== "all" && (normViewerState || normViewerCity)) {
        const provTokens = hlProvince.split(/[;,]/).map((s) => s.trim()).filter(Boolean);
        const provHit = provTokens.some(
          (tok) =>
            (normViewerCity && (normViewerCity.includes(tok) || tok.includes(normViewerCity))) ||
            (normViewerState && (normViewerState.includes(tok) || tok.includes(normViewerState))),
        );
        if (!provHit) stateMatched = false;
      }

      if (
        Boolean(hl.is_admin_post) ||
        (interestMatched && countryMatched && stateMatched) ||
        (isBroadened50Pct && countryMatched) ||
        isBroadened80Pct
      ) {
        strictHighlights.push(hl);
      } else {
        let affinityScore = 0;
        if (countryMatched) affinityScore += 40;
        if (stateMatched) affinityScore += 25;
        if (interestMatched) affinityScore += 20;
        if (isBroadened80Pct) affinityScore += 15;
        if (hl.is_bidded) affinityScore += Math.min(50, Number(hl.bid_price || 0) / 100);
        fallbackHighlights.push({ hl, affinityScore });
      }
    }

    geoMatchedHighlights = [...strictHighlights.sort(sortByBidAndRecency)];
    // Apply the shared minimum pool size independently per surface (`feed` vs `status`)
    // so high-bid `status` highlights never starve `feed` fallback highlights (and vice versa).
    const minPool = 20;
    const isFeedSurface = (hl: Record<string, unknown>) =>
      String(hl?.highlight_type || "").trim().toLowerCase() === "feed";
    const strictFeedCount = geoMatchedHighlights.filter(isFeedSurface).length;
    const strictStatusCount = geoMatchedHighlights.length - strictFeedCount;
    if (fallbackHighlights.length > 0) {
      fallbackHighlights.sort(
        (a, b) => b.affinityScore - a.affinityScore || sortByBidAndRecency(a.hl, b.hl),
      );
      if (strictFeedCount < minPool) {
        geoMatchedHighlights.push(
          ...fallbackHighlights
            .filter((f) => isFeedSurface(f.hl))
            .slice(0, minPool - strictFeedCount)
            .map((f) => f.hl),
        );
      }
      if (strictStatusCount < minPool) {
        geoMatchedHighlights.push(
          ...fallbackHighlights
            .filter((f) => !isFeedSurface(f.hl))
            .slice(0, minPool - strictStatusCount)
            .map((f) => f.hl),
        );
      }
    }

    // Store geo/city-matched candidates WITH targeting fields intact so per-viewer filtering still runs
    // Never cache incomplete results when any shard query failed.
    if (!poolPartialFailure) {
      upstashPipeline(
        [
          [
            "SET",
            resultCacheKey,
            JSON.stringify(geoMatchedHighlights),
            "EX",
            SHARED_HIGHLIGHTS_RESULT_TTL_SECONDS,
          ],
        ],
        800,
      ).catch(() => null);
    }
  }

  // Strictly filter deactivated/blocked/behavioral/surface per viewer AFTER shared cache lookup
  const needsBehaviorSnap = geoMatchedHighlights.some(
    (hl) => parseTargetingListEdge(hl?.target_behavior_segments).length > 0,
  );
  const behaviorSnap: EdgeUserBehavioralSnapshot | null = needsBehaviorSnap
    ? await getUserBehavioralSnapshotEdge(supabase, viewerEmail)
    : null;

  const ownerEmails = Array.from(
    new Set(
      geoMatchedHighlights
        .map((h: Record<string, unknown>) => String(h.user_email || "").toLowerCase().trim())
        .filter(Boolean),
    ),
  );
  const deactivatedSet = new Set<string>();
  if (ownerEmails.length > 0) {
    const DEACT_CHUNK_SIZE = 100;
    const deactChunks: string[][] = [];
    for (let i = 0; i < ownerEmails.length; i += DEACT_CHUNK_SIZE) {
      deactChunks.push(ownerEmails.slice(i, i + DEACT_CHUNK_SIZE));
    }
    const isHlTombActive = (row: { reason?: unknown; rejoined_at?: unknown } | null | undefined): boolean => {
      if (!row) return false;
      const r = String(row.reason || "").toLowerCase().trim();
      if (r === "admin_perm_banned" || r === "perm_banned" || r === "banned") return true;
      return row.rejoined_at === null || row.rejoined_at === undefined || row.rejoined_at === "";
    };
    const isMissingHlRejoinedCol = (err: unknown): boolean => {
      if (!err || typeof err !== "object") return false;
      const code = String((err as { code?: unknown }).code || "").toUpperCase();
      const msg = String((err as { message?: unknown }).message || "").toLowerCase();
      return code === "42703" || code === "PGRST204" || (msg.includes("rejoined_at") && /does not exist|could not find/.test(msg));
    };
    const deactChunkResults = await Promise.all(
      deactChunks.map((chunk) =>
        Promise.resolve((async () => {
          let res = await supabase
            .from("deactivated_users")
            .select("email, reason, rejoined_at")
            .in("email", chunk)
            .limit(chunk.length);
          if (res?.error && isMissingHlRejoinedCol(res.error)) {
            res = await supabase
              .from("deactivated_users")
              .select("email, reason")
              .in("email", chunk)
              .limit(chunk.length);
          }
          return res;
        })()).catch(() => ({ data: [] })),
      ),
    );
    for (const res of deactChunkResults) {
      for (const r of (res?.data || []) as Array<{ email?: string | null; reason?: unknown; rejoined_at?: unknown }>) {
        if (!isHlTombActive(r)) continue;
        const clean = String(r?.email || "").toLowerCase().trim();
        if (clean) deactivatedSet.add(clean);
      }
    }
  }
  const blockedAdvertisers = new Set<string>([
    ...(preRedisBlockedAdvRaw || []),
    ...(blockedAdvRes.data || []).map((r: { advertiser_email: string }) =>
      String(r.advertiser_email || "").toLowerCase().trim(),
    ),
  ]);

  const liveHighlights = geoMatchedHighlights
    .filter((hl) => {
      const owner = String(hl.user_email || "").toLowerCase().trim();
      if (
        owner &&
        (deactivatedSet.has(owner) ||
          blockedAdvertisers.has(owner) ||
          isEdgePublisherAccountBlocked(owner))
      ) {
        return false;
      }
      if (
        !matchesBehavioralTargetingEdge({
          segments: hl.target_behavior_segments,
          targetEmails: hl.target_user_emails,
          viewerEmail,
          isMonetized: isViewerMonetized,
          snapshot: behaviorSnap,
          nowMs,
        })
      ) {
        return false;
      }
      if (surfaceFilter !== "all") {
        const hlType =
          String(hl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
        if (hlType !== surfaceFilter) return false;
      }
      return true;
    })
    .sort(sortByBidAndRecency);

  const hlPublisherEmails = Array.from(
    new Set(
      liveHighlights
        .map((hl: Record<string, unknown>) => String(hl.user_email || "").toLowerCase().trim())
        .filter(Boolean),
    ),
  );
  const PROFILE_CHUNK_SIZE = 200;
  const profileChunks: string[][] = [];
  for (let i = 0; i < hlPublisherEmails.length; i += PROFILE_CHUNK_SIZE) {
    profileChunks.push(hlPublisherEmails.slice(i, i + PROFILE_CHUNK_SIZE));
  }
  const profileChunkMaps = await Promise.all(
    profileChunks.map((chunk) => hydrateEdgePublisherProfiles(supabase, chunk)),
  );
  const profiles: Record<string, Record<string, unknown>> = Object.assign({}, ...profileChunkMaps);
  // Re-filter AFTER profile hydration so cold Edge isolates never leak deactivated/perm_banned publishers
  const unblockedHighlights = liveHighlights.filter((hl: Record<string, unknown>) => {
    const owner = String(hl.user_email || "").toLowerCase().trim();
    return !owner || !isEdgePublisherAccountBlocked(owner);
  });
  const preparedHighlights = unblockedHighlights.map((hl: Record<string, unknown>) => {
    const rawCat = hl.category || hl.interest;
    const category =
      typeof rawCat === "string" && rawCat.trim()
        ? rawCat.trim()
        : Array.isArray(rawCat) && rawCat.length > 0
          ? String(rawCat[0] || "").trim() || "General"
          : "General";
    return { ...hl, category };
  });
  const sanitizedBase = await sanitizeEdgePublicFeedItems(
    preparedHighlights as Array<Record<string, unknown>>,
    viewerEmail,
    null,
    profiles,
  );
  const sanitizedHighlights = await Promise.all(
    sanitizedBase.map(async (hl: Record<string, unknown>) => {
      const rawStyle = String(hl.post_style || "").trim().toLowerCase();
      const postStyle = rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
      const customBrandName =
        typeof hl.custom_brand_name === "string" && hl.custom_brand_name.trim()
          ? hl.custom_brand_name.trim()
          : typeof hl.custom_sponsor_name === "string" && hl.custom_sponsor_name.trim()
          ? hl.custom_sponsor_name.trim()
          : null;
      const customLogoUrl =
        typeof hl.custom_logo_url === "string" && hl.custom_logo_url.trim()
          ? hl.custom_logo_url.trim()
          : typeof hl.custom_sponsor_logo === "string" && hl.custom_sponsor_logo.trim()
          ? hl.custom_sponsor_logo.trim()
          : null;
      const impressionToken = hl.id
        ? await signHighlightImpressionTokenEdge(String(hl.id), viewerEmail)
        : null;
      return {
        ...hl,
        highlight_type:
          String(hl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status",
        daily_retarget_cap: Math.max(1, Math.min(3, Math.floor(Number(hl.daily_retarget_cap || 1)))),
        post_style: postStyle,
        custom_brand_name: customBrandName,
        custom_logo_url: customLogoUrl,
        is_admin_post: Boolean(hl.is_admin_post),
        ...(impressionToken ? { impression_token: impressionToken } : {}),
      };
    }),
  );

  return jsonResponse({
    highlights: sanitizedHighlights,
    profiles,
    count: sanitizedHighlights.length,
  });
}
