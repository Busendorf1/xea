import { NextResponse } from "next/server";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { registerL1HighlightsEvictionHandler } from "@/lib/utils/cache";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  HIGHLIGHTS_POOL_VERSION_KEY,
  HighlightSurfaceFilter,
  HighlightType,
  getHighlightPoolShardKey,
  isHighlightCurrentlyActive,
  normalizeHighlightCountryKey,
} from "@/lib/highlights/highlightLifecycle";
import { hydratePublisherProfiles } from "../../../lib/feed/publisherProfiles";
import { ALL_INTERESTS } from "@/lib/categoryTargetingMap";
import { getCanonicalHighlightFloorRateNgn, getUserCurrency } from "@/lib/utils/currency";
import type { AdvertiserProfile } from "@/types/ads";

const CANONICAL_HIGHLIGHT_INTEREST_SET = new Set<string>([
  ...ALL_INTERESTS.map((item) => item.toLowerCase().trim()),
  "all",
  "general",
]);

function normalizeWhitelistedHighlightInterest(rawInterest: string): string | null {
  const cleaned = String(rawInterest || "")
    .toLowerCase()
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned || cleaned.length > 64) return null;
  if (!CANONICAL_HIGHLIGHT_INTEREST_SET.has(cleaned)) return null;
  return cleaned;
}

const SHARD_POOL_LIMIT = 300;
const SHARED_POOL_TTL_SECONDS = 45;
const SHARED_POOL_L1_TTL_MS = 30 * 1000;
const MAX_L1_SHARD_ENTRIES = 200;

const HIGHLIGHT_POOL_SELECT_FIELDS =
  "id, title, content, image_url, interest, created_at, scheduled_start_at, scheduled_end_at, expires_at, user_email, country, state, province, is_bidded, bid_price, is_boosted, boosted_amount, boosted_at, campaign_days, is_paused, admin_statement, is_ai_content, impression_count, is_admin_post, post_style, custom_brand_name, custom_logo_url, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, highlight_type, daily_retarget_cap, broadening_stage, target_behavior_segments, target_user_emails";

const HIGHLIGHT_POOL_SELECT_FIELDS_FALLBACK =
  "id, title, content, image_url, interest, created_at, user_email, country, state, province, is_bidded, bid_price, campaign_days, is_paused, admin_statement, is_ai_content, highlight_type, daily_retarget_cap, broadening_stage";

const HIGHLIGHT_TARGETING_COLUMNS = ["target_behavior_segments", "target_user_emails"] as const;

function isMissingColumnError(err: { code?: unknown; message?: unknown } | null | undefined): boolean {
  if (!err) return false;
  return err.code === "42703" || String(err.message || "").includes("does not exist");
}

function recordMissingTargetingColumns(
  err: { code?: unknown; message?: unknown } | null | undefined,
  missing: Set<string>
): boolean {
  if (!err) return false;
  const msg = String(err.message || "").toLowerCase();
  let added = false;
  for (const col of HIGHLIGHT_TARGETING_COLUMNS) {
    if (msg.includes(col) && !missing.has(col)) {
      missing.add(col);
      added = true;
    }
  }
  return added;
}

function buildFallbackSelectFields(missingTargetingCols: Set<string>): string {
  const remaining = HIGHLIGHT_TARGETING_COLUMNS.filter((col) => !missingTargetingCols.has(col));
  return remaining.length > 0
    ? `${HIGHLIGHT_POOL_SELECT_FIELDS_FALLBACK}, ${remaining.join(", ")}`
    : HIGHLIGHT_POOL_SELECT_FIELDS_FALLBACK;
}

const COUNTRY_ALIAS_GROUPS: ReadonlyArray<readonly string[]> = [
  ["united states", "us", "usa", "united states of america"],
  ["nigeria", "ng", "nga"],
  ["united kingdom", "uk", "gb", "great britain", "england"],
  ["united arab emirates", "uae", "ae"],
  ["south africa", "za"],
  ["canada", "ca"],
  ["ghana", "gh"],
  ["kenya", "ke"],
];

function buildCountryCaseVariants(raw: string): string[] {
  const clean = raw.trim();
  if (!clean) return [];
  const lower = clean.toLowerCase();
  const baseTerms = new Set<string>([clean, lower]);
  for (const group of COUNTRY_ALIAS_GROUPS) {
    if (group.includes(lower)) {
      for (const alias of group) baseTerms.add(alias);
    }
  }
  const out = new Set<string>();
  for (const term of baseTerms) {
    const l = term.toLowerCase();
    const u = term.toUpperCase();
    const t = l.replace(/\b([a-z])/g, (m) => m.toUpperCase());
    out.add(term);
    out.add(l);
    out.add(u);
    out.add(t);
  }
  return Array.from(out);
}

const l1ShardedHighlightsPool = new Map<string, { rows: any[]; expiresAt: number }>();
const inFlightShardPromises = new Map<string, Promise<{ rows: any[]; failed: boolean }>>();
let l1PoolVersion = { ver: "0", expiresAt: 0 };

async function getPoolCacheVersion(): Promise<string> {
  const now = Date.now();
  if (now < l1PoolVersion.expiresAt) return l1PoolVersion.ver;
  if (isRedisReady()) {
    try {
      const raw = await redisConnection.get(HIGHLIGHTS_POOL_VERSION_KEY);
      const ver = raw !== null && raw !== undefined && String(raw).trim() ? String(raw).trim() : "0";
      l1PoolVersion = { ver, expiresAt: now + 5000 };
      return ver;
    } catch {}
  }
  return l1PoolVersion.ver;
}

function setBoundedL1Shard(key: string, rows: any[]) {
  if (l1ShardedHighlightsPool.has(key)) {
    l1ShardedHighlightsPool.delete(key);
  } else if (l1ShardedHighlightsPool.size >= MAX_L1_SHARD_ENTRIES) {
    const oldest = l1ShardedHighlightsPool.keys().next().value;
    if (oldest !== undefined) l1ShardedHighlightsPool.delete(oldest);
  }
  l1ShardedHighlightsPool.set(key, {
    rows,
    expiresAt: Date.now() + SHARED_POOL_L1_TTL_MS,
  });
}

export async function hydrateHighlightProfiles(
  highlights: Array<{ user_email?: string | null }>
): Promise<Record<string, AdvertiserProfile>> {
  const publisherEmails = Array.from(
    new Set(
      (highlights || [])
        .map((h) => (typeof h?.user_email === "string" ? h.user_email.trim() : ""))
        .filter(Boolean)
    )
  );
  const profilesMap: Record<string, AdvertiserProfile> = {};
  if (publisherEmails.length > 0 && typeof hydratePublisherProfiles === "function") {
    try {
      await hydratePublisherProfiles(publisherEmails, profilesMap);
    } catch (profileErr) {
      console.warn("⚠️ Highlight publisher profile hydration notice:", profileErr);
    }
  }
  return profilesMap;
}

/**
 * Immediately clears all sharded L1 highlights pools when cache invalidation fires.
 * (Redis `highlights:v4:ver` bump is executed by `highlightsCache.ts` / `evictionRegistry.ts`.)
 */
function invalidateSharedHighlightsPoolInternal() {
  l1ShardedHighlightsPool.clear();
  l1PoolVersion = { ver: String(Date.now()), expiresAt: 0 };
}
registerL1HighlightsEvictionHandler(invalidateSharedHighlightsPoolInternal);

async function loadSingleHighlightShard(
  ver: string,
  countryKey: string,
  typeKey: HighlightType
): Promise<{ rows: any[]; failed: boolean }> {
  const shardKey = getHighlightPoolShardKey(ver, countryKey, typeKey);
  const now = Date.now();

  const l1 = l1ShardedHighlightsPool.get(shardKey);
  if (l1 && now < l1.expiresAt) {
    return { rows: l1.rows, failed: false };
  }
  if (l1) l1ShardedHighlightsPool.delete(shardKey);

  const existingInFlight = inFlightShardPromises.get(shardKey);
  if (existingInFlight) {
    return existingInFlight;
  }

  const promise = (async () => {
    try {
      if (isRedisReady()) {
        try {
          const cachedPoolStr = await redisConnection.get(shardKey);
          if (cachedPoolStr) {
            const parsed = JSON.parse(cachedPoolStr);
            if (Array.isArray(parsed)) {
              setBoundedL1Shard(shardKey, parsed);
              return { rows: parsed, failed: false };
            }
          }
        } catch {}
      }

      // Query up to 90 days back to match max allowed campaign_days (90)
      const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();

      const queryShard = (selectFields: string) => {
        let q: any = supabaseReadOnly
          .from("newsactive")
          .select(selectFields)
          .or("is_paused.eq.false,is_paused.is.null");

        if (typeof q.gte === "function") {
          q = q.gte("created_at", ninetyDaysAgo);
        }

        // Shard by country (dedicated country shard vs global/untargeted shard)
        if (countryKey === "__global__") {
          if (typeof q.or === "function") {
            q = q.or(
              "country.is.null,country.eq.,country.in.(all,All,ALL,global,Global,GLOBAL,placeholder,Placeholder,PLACEHOLDER)"
            );
          }
        } else {
          const variants = buildCountryCaseVariants(countryKey);
          if (typeof q.in === "function" && variants.length > 0) {
            q = q.in("country", variants);
          } else if (typeof q.eq === "function") {
            q = q.eq("country", countryKey);
          }
        }

        // Shard by highlight_type (`feed` vs `status` including legacy NULL)
        if (typeKey === "feed") {
          if (typeof q.eq === "function") {
            q = q.eq("highlight_type", "feed");
          }
        } else if (typeof q.or === "function") {
          q = q.or("highlight_type.eq.status,highlight_type.is.null");
        }

        return q
          .order("is_bidded", { ascending: false })
          .order("bid_price", { ascending: false })
          .order("created_at", { ascending: false })
          .limit(SHARD_POOL_LIMIT);
      };

      let hlRes = await queryShard(HIGHLIGHT_POOL_SELECT_FIELDS);
      const missingTargetingCols = new Set<string>();
      let triedFallback = false;

      // Preserve every targeting column not explicitly reported missing (bounded to at most 3 retries)
      for (let attempt = 0; attempt < 3 && hlRes?.error && isMissingColumnError(hlRes.error); attempt++) {
        const addedMissingTargeting = recordMissingTargetingColumns(hlRes.error, missingTargetingCols);
        if (triedFallback && !addedMissingTargeting) {
          break;
        }
        triedFallback = true;
        hlRes = await queryShard(buildFallbackSelectFields(missingTargetingCols));
      }

      if (hlRes?.error) {
        console.error(`❌ Error fetching highlights shard (${countryKey}:${typeKey}):`, hlRes.error);
        return { rows: [], failed: true };
      }

      const rawHighlights = Array.isArray(hlRes?.data) ? hlRes.data : [];

      // Strictly read-only filtering: expired-highlight archival, deletion, and storage purge
      // run exclusively in `/api/cron/database-cleanup` (`purgeExpiredHighlightsTask`).
      const nowMs = Date.now();
      const activeHighlights = rawHighlights.filter((h: any) =>
        isHighlightCurrentlyActive(h, nowMs)
      );

      setBoundedL1Shard(shardKey, activeHighlights);

      if (isRedisReady()) {
        redisConnection
          .set(shardKey, JSON.stringify(activeHighlights), "EX", SHARED_POOL_TTL_SECONDS)
          .catch(() => {});
      }

      return { rows: activeHighlights, failed: false };
    } catch (poolErr) {
      console.error(`❌ Unexpected error in highlights shard (${countryKey}:${typeKey}):`, poolErr);
      return { rows: [], failed: true };
    } finally {
      inFlightShardPromises.delete(shardKey);
    }
  })();

  inFlightShardPromises.set(shardKey, promise);
  return promise;
}

export interface LoadHighlightsPoolOptions {
  country?: string | null;
  highlightType?: HighlightSurfaceFilter;
}

/**
 * Single-Flight Sharded Active Highlights Pool Loader
 * Shards the 300-row DB cap by `(country, highlight_type)` (+ `__global__` fallback)
 * so high-volume highlights in one country or surface never starve another.
 *
 * Strictly read-only: NEVER performs DB writes, deletes, or storage purges.
 */
export async function loadActiveHighlightsPoolWithStatus(
  options: LoadHighlightsPoolOptions = {}
): Promise<{
  rows: any[];
  failed: boolean;
  partialFailure: boolean;
}> {
  const ver = await getPoolCacheVersion();

  const requestedCountry = normalizeHighlightCountryKey(options.country);
  const countryShards =
    requestedCountry === "__global__" ? ["__global__"] : [requestedCountry, "__global__"];

  const requestedType: HighlightSurfaceFilter = options.highlightType || "all";
  const typeShards: HighlightType[] =
    requestedType === "feed"
      ? ["feed"]
      : requestedType === "status"
      ? ["status"]
      : ["feed", "status"];

  const shardRequests: Array<Promise<{ rows: any[]; failed: boolean }>> = [];
  for (const ck of countryShards) {
    for (const tk of typeShards) {
      shardRequests.push(loadSingleHighlightShard(ver, ck, tk));
    }
  }

  const results = await Promise.all(shardRequests);
  const failed = results.every((r) => r.failed);
  const partialFailure = !failed && results.some((r) => r.failed);
  const dedupById = new Map<string, any>();
  const anonymousRows: any[] = [];

  for (const res of results) {
    for (const row of res.rows) {
      const id = row?.id ? String(row.id) : "";
      if (id) {
        if (!dedupById.has(id)) dedupById.set(id, row);
      } else {
        anonymousRows.push(row);
      }
    }
  }

  return {
    rows: [...dedupById.values(), ...anonymousRows],
    failed,
    partialFailure,
  };
}

export async function loadActiveHighlightsPool(
  options: LoadHighlightsPoolOptions = {}
): Promise<any[]> {
  const { rows } = await loadActiveHighlightsPoolWithStatus(options);
  return rows;
}

function rowMatchesHighlightInterest(rowInterest: unknown, targetInterestLower: string): boolean {
  if (rowInterest === undefined || rowInterest === null) return true;
  if (Array.isArray(rowInterest)) {
    return rowInterest.some(
      (item) => String(item || "").trim().toLowerCase() === targetInterestLower
    );
  }
  const raw = String(rowInterest).trim();
  if (!raw) return true;
  if (raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.some(
          (item) => String(item || "").trim().toLowerCase() === targetInterestLower
        );
      }
    } catch {}
  }
  return raw
    .split(/[,;|]+/)
    .map((s) => s.trim().toLowerCase())
    .includes(targetInterestLower);
}

const HIGHEST_BID_SCAN_LIMIT = 200;
// Keep the PostgREST GET currency-zone pre-filter compact and URL-safe (avoiding HTTP 414 from
// expanding every Nigerian state/city * 3 case variants). `country.imatch.nigeria` covers full
// country names/locations; exact tokens cover ISO codes and default NGN sentinels. JS filters the
// scanned top-200 rows via `getUserCurrency(row?.country) === targetCurrency`.
// Double-quote "null" variants so PostgREST treats them as literal text strings rather than SQL NULL
// (unquoted `null`/`NULL` inside `not.in.(...)` yields SQL UNKNOWN and drops every USD row).
const NGN_SQL_COUNTRY_VARIANTS = Array.from(
  new Set([
    ...buildCountryCaseVariants("nigeria"),
    ...["ngn", "null", "undefined", "placeholder"].flatMap((entry) => {
      const lower = entry.toLowerCase();
      const upper = entry.toUpperCase();
      const title = lower.replace(/\b([a-z])/g, (m) => m.toUpperCase());
      return [lower, upper, title];
    }),
  ])
).map((token) => (token.toLowerCase() === "null" ? `"${token}"` : token));
const NGN_SQL_COUNTRY_LIST = NGN_SQL_COUNTRY_VARIANTS.join(",");

/**
 * Query highest bid price for an interest to guide advertisers (cached 15s in Redis + Vercel Edge CDN).
 * Filters by currency zone (NGN vs USD) in SQL before `LIMIT` so Nigeria and Global bids never
 * starve or cross-contaminate each other, and parses JSON-array / CSV `interest` strings accurately.
 */
export async function handleHighestBidQuery(
  interestQuery: string,
  requestedTypeParam: string,
  countryParam?: string | null
): Promise<NextResponse> {
  const typeFilter = requestedTypeParam === "feed" ? "feed" : requestedTypeParam === "status" ? "status" : "";
  const targetCurrency = getUserCurrency(countryParam || null);
  const defaultFloor = getCanonicalHighlightFloorRateNgn(
    countryParam || null,
    typeFilter === "feed" ? "feed" : "status"
  );
  const normalizedInterest = normalizeWhitelistedHighlightInterest(interestQuery);
  if (!normalizedInterest) {
    return NextResponse.json(
      { error: "Invalid interest parameter.", highestBid: defaultFloor, interest: "", currency: targetCurrency },
      {
        status: 400,
        headers: {
          "Cache-Control": "public, max-age=60, s-maxage=60",
          "CDN-Cache-Control": "public, s-maxage=60",
        },
      }
    );
  }
  const safeInterestSlug = normalizedInterest.replace(/:/g, "_");
  const interestKey = `hl:highest_bid:${typeFilter || "all"}:${targetCurrency.toLowerCase()}:${safeInterestSlug}`;
  const cdnHeaders = {
    "Cache-Control": "public, max-age=10, s-maxage=15, stale-while-revalidate=30",
    "CDN-Cache-Control": "public, s-maxage=15, stale-while-revalidate=30",
  };
  try {
    if (isRedisReady()) {
      const cachedBid = await redisConnection.get(interestKey);
      if (cachedBid !== null) {
        return NextResponse.json(
          { highestBid: parseFloat(cachedBid), interest: normalizedInterest, currency: targetCurrency },
          { headers: cdnHeaders }
        );
      }
    }

    const titleCaseInterest = normalizedInterest.replace(/\b\w/g, (ch) => ch.toUpperCase());
    const interestCandidates = Array.from(
      new Set([interestQuery.trim(), normalizedInterest, titleCaseInterest].filter(Boolean))
    );
    let topQuery: any = supabaseReadOnly
      .from("newsactive")
      .select(
        "bid_price, interest, country, highlight_type, created_at, scheduled_start_at, scheduled_end_at, expires_at, campaign_days, is_paused, admin_statement"
      )
      .eq("is_bidded", true)
      .or("is_paused.eq.false,is_paused.is.null");

    // Pre-filter by currency zone in SQL before ORDER/LIMIT so higher-bid cross-currency rows
    // (e.g. Global USD bids >= ₦112,500 vs Nigeria NGN bids >= ₦25,000) never starve the target zone.
    if (targetCurrency === "NGN") {
      if (typeof topQuery.or === "function") {
        topQuery = topQuery.or(
          `country.is.null,country.eq.,country.imatch.nigeria,country.in.(${NGN_SQL_COUNTRY_LIST})`
        );
      }
    } else {
      if (typeof topQuery.not === "function") {
        topQuery = topQuery.not("country", "is", null);
        topQuery = topQuery.not("country", "in", `(${NGN_SQL_COUNTRY_LIST})`);
        topQuery = topQuery.not("country", "imatch", "nigeria");
      }
      if (typeof topQuery.neq === "function") {
        topQuery = topQuery.neq("country", "");
      }
    }

    // Match exact standalone, JSON-quoted, or delimited interest tokens using PostgreSQL
    // case-insensitive word-boundary regex (`imatch`) so substring overlaps (e.g., "Tech" vs
    // "Fintech") never fill and starve HIGHEST_BID_SCAN_LIMIT.
    const escapedRegex = normalizedInterest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const wordBoundaryPattern = `\\y${escapedRegex}\\y`;
    if (typeof topQuery.imatch === "function") {
      topQuery = topQuery.imatch("interest", wordBoundaryPattern);
    } else if (typeof topQuery.or === "function") {
      // Inside PostgREST double-quoted `or=(...)` values, backslashes & double quotes must be escaped.
      const postgrestQuotedPattern = wordBoundaryPattern
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"');
      topQuery = topQuery.or(`interest.imatch."${postgrestQuotedPattern}"`);
    } else if (typeof topQuery.in === "function") {
      topQuery = topQuery.in("interest", interestCandidates);
    }

    if (typeFilter === "feed") {
      topQuery = topQuery.eq("highlight_type", "feed");
    } else if (typeFilter === "status") {
      if (typeof topQuery.or === "function") {
        topQuery = topQuery.or("highlight_type.eq.status,highlight_type.is.null");
      } else {
        topQuery = topQuery.eq("highlight_type", "status");
      }
    }
    const { data: topBidRows } = await topQuery
      .order("bid_price", { ascending: false })
      .limit(HIGHEST_BID_SCAN_LIMIT);

    const nowBidMs = Date.now();
    const activeTopBid = (topBidRows || []).find((row: any) => {
      if (!isHighlightCurrentlyActive(row, nowBidMs)) return false;
      if (!rowMatchesHighlightInterest(row?.interest, normalizedInterest)) return false;
      if (getUserCurrency(row?.country) !== targetCurrency) return false;
      return true;
    });
    const highestBid = activeTopBid?.bid_price
      ? Math.max(defaultFloor, parseFloat(activeTopBid.bid_price))
      : defaultFloor;
    if (isRedisReady()) {
      await redisConnection.set(interestKey, String(highestBid), "EX", 15).catch(() => {});
    }
    return NextResponse.json(
      { highestBid, interest: normalizedInterest, currency: targetCurrency },
      { headers: cdnHeaders }
    );
  } catch {
    return NextResponse.json(
      { highestBid: defaultFloor, interest: normalizedInterest, currency: targetCurrency },
      { headers: cdnHeaders }
    );
  }
}
