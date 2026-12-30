import { evaluateAccountBlockRows, getVerifiedUserEmail } from "../_shared/auth.ts";
import {
  type EdgeUserBehavioralSnapshot,
  getUserBehavioralSnapshotEdge,
  matchesBehavioralTargetingEdge,
  parseTargetingListEdge,
} from "../_shared/behavioralSegments.ts";
import { isEdgeDbCircuitOpen } from "../_shared/bookmarkCostGuard.ts";
import { checkBookmarkedAdIdsEdge } from "./bookmarks.ts";
import { isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import {
  CANONICAL_AD_CATEGORIES_EDGE,
  getAuctionPoolScoreEdge,
  getCategoryAuctionPoolScoreEdge,
  getCategoryPoolZsetKeyEdge,
  getPoolCountryKeyEdge,
  resolveAdPoolCategoryEdge,
  resolveViewerRelevantCategoriesEdge,
} from "../_shared/categoryPool.ts";

const FEED_POOL_VERSION_KEY_EDGE_LOCAL = "feed:pool:version";

function formatVersionedPoolKeyEdge(baseKey: string, version?: string | null): string {
  const cleanVer = version && /^\d+$/.test(String(version)) ? String(version) : "0";
  return cleanVer === "0" ? baseKey : `${baseKey}:v${cleanVer}`;
}
import {
  type CampaignCandidate,
  computeCampaignBroadeningPlanEdge,
  evaluateAdTargeting,
  interleaveBiddedAndStandardAds,
  rankAndSpaceAds,
  type ViewerTargetingProfile,
} from "../_shared/targeting.ts";
import {
  hydrateEdgePublisherProfiles,
  isEdgePublisherAccountBlocked,
  sanitizeEdgePublicFeedItems,
  signEarnTokenEdge,
} from "./feedProfiles.ts";
import { normalizePollCountsEdge, normalizePollOptionsEdge } from "./engagementPollVote.ts";
import {
  evaluateFreshCohortEnrollmentEdge,
  loadReservedSlotsByAdIdsEdge,
} from "../_shared/retargetCohort.ts";
import {
  hasSufficientNewSignupSupplyEdge,
  isNewSignupViewerEdge,
} from "../_shared/deliveryControl.ts";
import { loadEligibleNewSignupCountsByAdIdsEdge } from "../_shared/newSignupSupply.ts";
import {
  type SavedAudienceMatchRowEdge,
  evaluateSavedAudienceDeliveryEdge,
  extractRetargetAdvertiserIdEdge,
  fetchViewerRetargetCandidateAdsEdge,
  getActiveRetargetAdvertiserIdsEdge,
  loadSavedAudienceEnrolledEdge,
  matchViewerSavedAudiencesEdge,
} from "../_shared/savedAudience.ts";

const EDGE_AD_SELECT_FIELDS_FALLBACK =
  "id, user_email, title, ad_media, ad_media_type, hls_url, ad_content, ad_type, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, post_style, custom_brand_name, custom_logo_url, product_name, product_price, product_cta_type, product_cta_link, action_phone, action_whatsapp, action_email, action_website, action_ios, action_android, action_watch_now, ad_action_buttons, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll, allow_bookmark, bookmark_count, cost_per_impression, bid_price, is_bidded, is_boosted, boosted_amount, boosted_at, display_mutual_button, mutual_targets, mutual_adds_count, mutual_impression_count, interest, industry, behavior, lifestyle, personality, country, state, province, gender, employment_status, age_range, targeting_all, is_paused, is_admin_post, admin_statement, user_frequency_cap, campaign_days, impressions, impression_count, completed_at, created_at, approved_at, scheduled_start_at, scheduled_end_at, is_rollover, rollover_started_at, broadening_stage, rollover_balance, daily_impression_cap, daily_impression_count, last_reset_date, is_ai_content, target_behavior_segments, target_user_emails";

const EDGE_AD_SELECT_FIELDS =
  "id, user_email, title, ad_media, ad_media_type, hls_url, ad_content, ad_type, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, post_style, custom_brand_name, custom_logo_url, product_name, product_price, product_cta_type, product_cta_link, action_phone, action_whatsapp, action_email, action_website, action_ios, action_android, action_watch_now, ad_action_buttons, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll, allow_bookmark, bookmark_count, cost_per_impression, bid_price, is_bidded, is_boosted, boosted_amount, boosted_at, display_mutual_button, mutual_targets, mutual_adds_count, mutual_impression_count, interest, industry, behavior, lifestyle, personality, country, state, province, gender, employment_status, age_range, targeting_all, is_paused, is_admin_post, admin_statement, user_frequency_cap, campaign_days, impressions, impression_count, completed_at, created_at, approved_at, scheduled_start_at, scheduled_end_at, is_rollover, rollover_started_at, broadening_stage, rollover_balance, daily_impression_cap, daily_impression_count, last_reset_date, is_ai_content, target_behavior_segments, target_user_emails, retarget_spec, saved_audience_enrolled, extension_days_used, allow_new_signups, allow_smart_broadening, broadening_control_updated_at, is_ad_credit_campaign, unmonetized_only, ad_credit_id";

const EDGE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isMissingRetargetColErrEdge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = String(rec.code || "");
  const msg = String(rec.message || "").toLowerCase();
  return (
    (code === "42703" || code === "PGRST204" || msg.includes("does not exist") || msg.includes("could not find")) &&
    (msg.includes("retarget_spec") ||
      msg.includes("saved_audience_enrolled") ||
      msg.includes("extension_days_used") ||
      msg.includes("allow_new_signups") ||
      msg.includes("allow_smart_broadening") ||
      msg.includes("broadening_control_updated_at") ||
      msg.includes("is_ad_credit_campaign") ||
      msg.includes("unmonetized_only") ||
      msg.includes("ad_credit_id"))
  );
}

const L1_SHARED_ADS_POOL_TTL_MS = 25 * 1000;
const L1_AD_DETAIL_TTL_MS = 30 * 1000;
const POOL_ZSET_TTL_SEC = 30;
const AD_DETAIL_TTL_SECONDS = 1800;
const MAX_POOL_ZSET_MEMBERS = 400;

// Single-key atomic ZSET refresh (100% Redis Cluster safe; eliminates DEL+ZADD empty-pool race window).
const ATOMIC_ZSET_SWAP_LUA = `
local key = KEYS[1]
local ttl = tonumber(ARGV[1]) or 30
local maxKeep = tonumber(ARGV[2]) or 400
local unpackFn = unpack or table.unpack
local keep = {}
local addArgs = {}
for i = 3, #ARGV, 2 do
  local score = tonumber(ARGV[i])
  local member = ARGV[i + 1]
  if score and score == score and member then
    keep[member] = true
    addArgs[#addArgs + 1] = score
    addArgs[#addArgs + 1] = member
  end
end
if #addArgs == 0 then
  return 0
end
local existing = redis.call("ZRANGE", key, 0, -1)
local toRemove = {}
for _, m in ipairs(existing) do
  if not keep[m] then
    toRemove[#toRemove + 1] = m
  end
end
for i = 1, #toRemove, 100 do
  local chunk = {}
  for j = i, math.min(i + 99, #toRemove) do
    chunk[#chunk + 1] = toRemove[j]
  end
  redis.call("ZREM", key, unpackFn(chunk))
end
for i = 1, #addArgs, 200 do
  local chunk = {}
  for j = i, math.min(i + 199, #addArgs) do
    chunk[#chunk + 1] = addArgs[j]
  end
  redis.call("ZADD", key, unpackFn(chunk))
end
local card = redis.call("ZCARD", key)
if maxKeep > 0 and card > maxKeep then
  redis.call("ZREMRANGEBYRANK", key, 0, card - maxKeep - 1)
end
redis.call("EXPIRE", key, ttl)
return #addArgs / 2
`;
const MAX_L1_SHARED_POOLS = 250;
const MAX_L1_AD_DETAILS = 5000;
const MAX_IN_FLIGHT_POOL_PROMISES = 500;
const MAX_L1_VIEWER_TARGETING = 2000;
const L1_VIEWER_TARGETING_TTL_MS = 30 * 1000;
const MAX_L1_MUTUAL_ADS = 2000;
const MUTUAL_ADS_L2_TTL_SEC = 30;
const TARGETING_ALL_SHARD_KEY = "targeting_all";

const l1SharedCampaignsPoolEdge = new Map<
  string,
  { ads: CampaignCandidate[]; expiresAt: number }
>();
const l1AdDetailsCacheEdge = new Map<
  string,
  { ad: CampaignCandidate; expiresAt: number }
>();
const inFlightCampaignPoolPromisesEdge = new Map<
  string,
  Promise<CampaignCandidate[]>
>();
const l1ViewerTargetingCacheEdge = new Map<
  string,
  { profile: Record<string, unknown>; expiresAt: number }
>();
const l1MutualAdsCacheEdge = new Map<
  string,
  { ads: CampaignCandidate[]; expiresAt: number }
>();
const inFlightMutualPromisesEdge = new Map<
  string,
  Promise<CampaignCandidate[]>
>();

function pickViewerTargetingFieldsEdge(
  raw: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const picked: Record<string, unknown> = {};
  const keys = [
    "gender",
    "dob",
    "country",
    "state",
    "location",
    "interest",
    "industry",
    "behavior",
    "lifestyle",
    "personality",
    "employment",
    "employment_status",
    "monetized",
    "monetization_clicks",
  ] as const;
  for (const k of keys) {
    if (k in raw && raw[k] !== undefined) {
      picked[k] = raw[k];
    }
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

function setBoundedMapEdge<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  maxEntries: number,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

export function evictAdFromEdgeL1FeedCaches(adId?: string): void {
  if (adId) {
    const cleanId = String(adId);
    l1AdDetailsCacheEdge.delete(cleanId);
    for (const [poolKey, entry] of l1SharedCampaignsPoolEdge.entries()) {
      const filtered = entry.ads.filter((a) => String(a?.id) !== cleanId);
      if (filtered.length !== entry.ads.length) {
        l1SharedCampaignsPoolEdge.set(poolKey, { ads: filtered, expiresAt: entry.expiresAt });
      }
    }
    for (const [viewerKey, entry] of l1MutualAdsCacheEdge.entries()) {
      const filtered = entry.ads.filter((a) => String(a?.id) !== cleanId);
      if (filtered.length !== entry.ads.length) {
        l1MutualAdsCacheEdge.set(viewerKey, { ads: filtered, expiresAt: entry.expiresAt });
      }
    }
  } else {
    l1SharedCampaignsPoolEdge.clear();
    l1AdDetailsCacheEdge.clear();
    l1MutualAdsCacheEdge.clear();
  }
}

function isValidCachedAdForShardEdge(
  raw: unknown,
  category: string,
): raw is CampaignCandidate {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const ad = raw as Record<string, unknown>;
  if (!ad.id) return false;
  if (ad.completed_at || ad.is_paused === true) return false;
  const stmt = String(ad.admin_statement || "").toUpperCase();
  if (stmt.startsWith("REJECTED:") || stmt.startsWith("BLOCKED:")) return false;
  const targetImp = Number(ad.impressions || 0);
  const currentImp = Number(ad.impression_count || 0);
  if (!ad.is_admin_post && targetImp > 0 && currentImp >= targetImp) return false;
  if (category === TARGETING_ALL_SHARD_KEY) {
    return Boolean(ad.targeting_all);
  }
  return resolveAdPoolCategoryEdge(ad as { ad_type?: unknown; is_admin_post?: boolean | null }) === category;
}

function isLiveSharedAdRowEdge(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const ad = raw as Record<string, unknown>;
  if (!ad.id || ad.is_paused === true || ad.completed_at) return false;
  const stmt = String(ad.admin_statement || "").toUpperCase();
  return !stmt.startsWith("REJECTED:") && !stmt.startsWith("BLOCKED:");
}

function hasViewerTargetingFieldsEdge(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return (
    "country" in rec ||
    "state" in rec ||
    "location" in rec ||
    "interest" in rec ||
    "industry" in rec
  );
}

function parseMutualTargetsArrayEdge(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((entry) => String(entry ?? "").toLowerCase().trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((entry) => String(entry ?? "").toLowerCase().trim()).filter(Boolean);
        }
      } catch {
        // Fall through to Postgres array parsing
      }
    }
    return trimmed
      .replace(/^\{|\}$/g, "")
      .split(",")
      .map((s) => s.trim().replace(/^["']+|["']+$/g, "").toLowerCase())
      .filter(Boolean);
  }
  return [];
}

async function fetchEdgeRedisViewerFreq(
  viewerEmail: string,
  todayDate: string,
  candidateAdIds: string[],
): Promise<{
  lifetimeMap: Record<string, number>;
  todayMap: Record<string, number>;
  seenSet: Set<string>;
  lastViewedMap: Record<string, number>;
}> {
  const empty = { lifetimeMap: {}, todayMap: {}, seenSet: new Set<string>(), lastViewedMap: {} };
  if (!viewerEmail || candidateAdIds.length === 0) return empty;

  // Strictly O(M) HMGET + SMISMEMBER scoped to candidateAdIds instead of O(N) HGETALL/SMEMBERS over lifetime history
  const scopedIds = candidateAdIds.slice(0, 400);

  try {
    const rows = await upstashPipeline(
      [
        ["HMGET", `user:freq_lifetime:${viewerEmail}`, ...scopedIds],
        ["HMGET", `user:freq:${viewerEmail}:${todayDate}`, ...scopedIds],
        ["HMGET", `user:pacing:${viewerEmail}:${todayDate}`, ...scopedIds],
        ["SMISMEMBER", `seen:ads:${viewerEmail}`, ...scopedIds],
        ["SMISMEMBER", `earned:ads:${viewerEmail}`, ...scopedIds],
        ["HMGET", `user:last_viewed:${viewerEmail}`, ...scopedIds],
      ],
      800,
    );
    if (!Array.isArray(rows)) return empty;

    const parseHmgetInt = (raw: unknown): Record<string, number> => {
      const map: Record<string, number> = {};
      if (!Array.isArray(raw)) return map;
      for (let i = 0; i < scopedIds.length; i++) {
        const v = Math.max(0, Math.floor(Number(raw[i]) || 0));
        if (v > 0) map[scopedIds[i]] = v;
      }
      return map;
    };

    const parseHmgetTs = (raw: unknown): Record<string, number> => {
      const map: Record<string, number> = {};
      if (!Array.isArray(raw)) return map;
      for (let i = 0; i < scopedIds.length; i++) {
        const val = raw[i];
        if (!val) continue;
        const ms = typeof val === "number" ? val : Date.parse(String(val));
        if (Number.isFinite(ms) && ms > 0) {
          map[scopedIds[i]] = ms;
        }
      }
      return map;
    };

    const lifetimeMap = parseHmgetInt(rows[0]?.result);
    const freqToday = parseHmgetInt(rows[1]?.result);
    const pacingToday = parseHmgetInt(rows[2]?.result);
    const todayMap: Record<string, number> = { ...freqToday };
    for (const [k, v] of Object.entries(pacingToday)) {
      todayMap[k] = Math.max(todayMap[k] || 0, v);
    }

    const seenSet = new Set<string>();
    for (const rawFlags of [rows[3]?.result, rows[4]?.result]) {
      if (Array.isArray(rawFlags)) {
        for (let i = 0; i < scopedIds.length; i++) {
          if (Number(rawFlags[i]) === 1) {
            seenSet.add(scopedIds[i]);
          }
        }
      }
    }
    const lastViewedMap = parseHmgetTs(rows[5]?.result);
    return { lifetimeMap, todayMap, seenSet, lastViewedMap };
  } catch {
    return empty;
  }
}

function isValidGeoValueEdge(val: unknown): boolean {
  const clean = String(val || "").trim().toLowerCase();
  return Boolean(clean && clean !== "placeholder" && clean !== "n/a" && clean !== "none");
}

function hasViewerLocationEnabledEdge(
  viewerProfile: ViewerTargetingProfile | null,
  locationSkipped: boolean,
  isExemptViewer: boolean,
): boolean {
  if (isExemptViewer) return true;
  if (locationSkipped) return false;
  if (!viewerProfile) return false;
  return (
    isValidGeoValueEdge(viewerProfile.country) ||
    isValidGeoValueEdge(viewerProfile.state) ||
    isValidGeoValueEdge(viewerProfile.location)
  );
}

export async function handleGetFeed(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  req: Request,
  body: Record<string, unknown>,
): Promise<Response> {
  const verifiedEmail = await getVerifiedUserEmail(req);
  // Zero-Trust: NEVER trust client-supplied body.email or x-user-email unless authenticated as service_role
  const viewerEmail =
    verifiedEmail && verifiedEmail !== "service_role"
      ? verifiedEmail
      : verifiedEmail === "service_role"
        ? String(req.headers.get("x-user-email") || body?.email || "")
            .toLowerCase()
            .trim()
        : "";

  if (!viewerEmail) {
    return jsonResponse({ ads: [], profiles: {}, error: "Authentication required." }, 401);
  }

  const rawLimit = Number(body?.limit);
  const rawOffset = Number(body?.offset);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0
    ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
    : 25;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0
    ? Math.max(0, Math.min(500, Math.floor(rawOffset)))
    : 0;
  const locationSkipped =
    body?.locationSkipped === true ||
    String(body?.locationSkipped || "").trim().toLowerCase() === "true";
  const sharedAdId =
    typeof body?.sharedAdId === "string" ? body.sharedAdId.trim() : "";

  // Stage 1 L1 + L2 Redis lookup (read-only): viewer targeting profile + blocklists.
  // Account block/suspension flags (`deactivated_users`, `ad_account_status`, `suspended_until`, `ad_ban_reason`)
  // are ALWAYS checked fresh against Postgres below — never trusted from shared cache.
  let cachedViewerProfile: Record<string, unknown> | null = null;
  const l1ViewerHit = l1ViewerTargetingCacheEdge.get(viewerEmail);
  if (l1ViewerHit) {
    if (Date.now() < l1ViewerHit.expiresAt) {
      cachedViewerProfile = l1ViewerHit.profile;
    } else {
      l1ViewerTargetingCacheEdge.delete(viewerEmail);
    }
  }
  let redisBlockedAdIds: string[] | null = null;
  let redisBlockedAdvertisers: string[] | null = null;
  let preRedisBlockedAdsRaw: string[] | null = null;
  let preRedisBlockedAdvRaw: string[] | null = null;
  let redisConnectedForPrePipe = false;
  let feedPoolVersion = "0";
  try {
    const preCmds: Array<Array<string | number>> = [];
    if (!cachedViewerProfile) {
      preCmds.push(["GET", `user:profile:${viewerEmail}`]);
    }
    preCmds.push(
      ["GET", `blocked:ads:sync:${viewerEmail}`],
      ["SMEMBERS", `blocked:ads:${viewerEmail}`],
      ["GET", `blocked:advertisers:sync:${viewerEmail}`],
      ["SMEMBERS", `blocked:advertisers:${viewerEmail}`],
      ["GET", FEED_POOL_VERSION_KEY_EDGE_LOCAL],
    );
    const prePipe = await upstashPipeline(preCmds, 800);
    if (Array.isArray(prePipe) && prePipe.length >= preCmds.length) {
      redisConnectedForPrePipe = true;
      let idx = 0;
      if (!cachedViewerProfile) {
        const rawProf = prePipe[0]?.result;
        idx = 1;
        if (typeof rawProf === "string" && rawProf.trim()) {
          try {
            const parsedProf = JSON.parse(rawProf);
            if (hasViewerTargetingFieldsEdge(parsedProf)) {
              const profEmail = String(parsedProf.email || "").toLowerCase().trim();
              if (!profEmail || profEmail === viewerEmail) {
                const picked = pickViewerTargetingFieldsEdge(parsedProf);
                if (picked) {
                  cachedViewerProfile = picked;
                  if (
                    isValidGeoValueEdge(picked.country) ||
                    isValidGeoValueEdge(picked.state) ||
                    isValidGeoValueEdge(picked.location)
                  ) {
                    setBoundedMapEdge(
                      l1ViewerTargetingCacheEdge,
                      viewerEmail,
                      { profile: picked, expiresAt: Date.now() + L1_VIEWER_TARGETING_TTL_MS },
                      MAX_L1_VIEWER_TARGETING,
                    );
                  }
                }
              }
            }
          } catch {
            // Malformed cached profile — fall back to DB
          }
        }
      }
      if (Array.isArray(prePipe[idx + 1]?.result)) {
        preRedisBlockedAdsRaw = prePipe[idx + 1].result.map((v) => String(v)).filter(Boolean);
      }
      if (String(prePipe[idx]?.result || "") === "1" && preRedisBlockedAdsRaw !== null) {
        redisBlockedAdIds = preRedisBlockedAdsRaw;
      }
      if (Array.isArray(prePipe[idx + 3]?.result)) {
        preRedisBlockedAdvRaw = prePipe[idx + 3].result
          .map((v) => String(v || "").toLowerCase().trim())
          .filter(Boolean);
      }
      if (String(prePipe[idx + 2]?.result || "") === "1" && preRedisBlockedAdvRaw !== null) {
        redisBlockedAdvertisers = preRedisBlockedAdvRaw;
      }
      const rawPoolVer = prePipe[idx + 4]?.result;
      if (rawPoolVer && /^\d+$/.test(String(rawPoolVer))) {
        feedPoolVersion = String(rawPoolVer);
      }
    }
  } catch {
    // Non-fatal: fall back to Postgres queries below
  }

  const viewerSelectCols = cachedViewerProfile
    ? "id, email, created_at, ad_account_status, suspended_until, ad_ban_reason, mutuals, is_career, is_affiliate, monetized, monetization_clicks, has_cancelled_monetization"
    : "id, email, created_at, gender, dob, country, state, location, interest, industry, behavior, lifestyle, personality, employment, employment_status, ad_account_status, suspended_until, ad_ban_reason, mutuals, is_career, is_affiliate, monetized, monetization_clicks, has_cancelled_monetization";

  const isEdgeTombActive = (row: { reason?: unknown; rejoined_at?: unknown } | null | undefined): boolean => {
    if (!row) return false;
    const r = String(row.reason || "").toLowerCase().trim();
    if (r === "admin_perm_banned" || r === "perm_banned" || r === "banned") return true;
    return row.rejoined_at === null || row.rejoined_at === undefined || row.rejoined_at === "";
  };
  const isMissingRejoinedCol = (err: unknown): boolean => {
    if (!err || typeof err !== "object") return false;
    const code = String((err as { code?: unknown }).code || "").toUpperCase();
    const msg = String((err as { message?: unknown }).message || "").toLowerCase();
    return code === "42703" || code === "PGRST204" || (msg.includes("rejoined_at") && /does not exist|could not find/.test(msg));
  };
  const fetchViewerDeact = async () => {
    const res = await supabase
      .from("deactivated_users")
      .select("email, reason, rejoined_at")
      .eq("email", viewerEmail)
      .maybeSingle();
    if (res?.error && isMissingRejoinedCol(res.error)) {
      return await supabase
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", viewerEmail)
        .maybeSingle();
    }
    return res;
  };
  const [viewerRes, viewerDeactRes, blockedAdsRes, blockedAdvRes] = await Promise.all([
    supabase
      .from("users")
      .select(viewerSelectCols)
      .eq("email", viewerEmail)
      .maybeSingle(),
    fetchViewerDeact(),
    redisBlockedAdIds !== null
      ? Promise.resolve({ data: redisBlockedAdIds.map((ad_id) => ({ ad_id })), error: null })
      : supabase.from("blocked_ads").select("ad_id").eq("reporter_email", viewerEmail).limit(500),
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
  ]);

  if (viewerDeactRes?.error || viewerRes?.error) {
    return jsonResponse(
      { ads: [], profiles: {}, error: "Unable to verify account status right now. Please try again shortly." },
      503,
    );
  }

  // Hydrate Redis blocklist sync sentinels only after authoritative Postgres reads succeed
  if (redisConnectedForPrePipe) {
    const syncCmds: Array<Array<string | number>> = [];
    if (redisBlockedAdIds === null && !blockedAdsRes?.error && Array.isArray(blockedAdsRes?.data)) {
      const dbIds = blockedAdsRes.data.map((r: { ad_id?: unknown }) => String(r?.ad_id || "")).filter(Boolean);
      const mergedIds = Array.from(new Set([...dbIds, ...(preRedisBlockedAdsRaw || [])]));
      if (mergedIds.length > 0) {
        syncCmds.push(["SADD", `blocked:ads:${viewerEmail}`, ...mergedIds]);
        syncCmds.push(["EXPIRE", `blocked:ads:${viewerEmail}`, 86400 * 90]);
      }
      syncCmds.push(["SET", `blocked:ads:sync:${viewerEmail}`, "1", "EX", 3600]);
    }
    if (redisBlockedAdvertisers === null && !blockedAdvRes?.error && Array.isArray(blockedAdvRes?.data)) {
      const dbAdvs = blockedAdvRes.data
        .map((r: { advertiser_email?: unknown }) => String(r?.advertiser_email || "").toLowerCase().trim())
        .filter(Boolean);
      const mergedAdvs = Array.from(new Set([...dbAdvs, ...(preRedisBlockedAdvRaw || [])]));
      if (mergedAdvs.length > 0) {
        syncCmds.push(["SADD", `blocked:advertisers:${viewerEmail}`, ...mergedAdvs]);
        syncCmds.push(["EXPIRE", `blocked:advertisers:${viewerEmail}`, 86400 * 90]);
      }
      syncCmds.push(["SET", `blocked:advertisers:sync:${viewerEmail}`, "1", "EX", 3600]);
    }
    if (syncCmds.length > 0) {
      upstashPipeline(syncCmds, 800).catch(() => null);
    }
  }

  const activeViewerDeact = isEdgeTombActive(viewerDeactRes.data) ? viewerDeactRes.data : null;
  if (activeViewerDeact || viewerRes.data?.ad_account_status === "deactivated") {
    return jsonResponse({ ads: [], error: "Account is deactivated." }, 403);
  }
  if (viewerRes.data?.id && viewerEmail) {
    primeUserIdCacheEdge(viewerEmail, String(viewerRes.data.id));
  }

  if (verifiedEmail !== "service_role") {
    const blockInfo = await evaluateAccountBlockRows(supabase, activeViewerDeact, viewerRes.data);
    if (blockInfo.blocked) {
      return jsonResponse(
        {
          code: "ACCOUNT_BLOCKED",
          blocked: true,
          blockType: blockInfo.blockType || "permanent",
          blockedUntil: blockInfo.blockedUntil ?? null,
          reason: blockInfo.reason ?? null,
          ads: [],
          error: blockInfo.message || "Your account is currently blocked from accessing Paayh.",
        },
        403,
      );
    }
  }

  const mergedViewerRow: Record<string, unknown> | null = cachedViewerProfile
    ? {
        ...cachedViewerProfile,
        ...(viewerRes.data || {}),
        email: viewerEmail,
      }
    : (viewerRes.data || null) as Record<string, unknown> | null;
  if (!cachedViewerProfile && viewerRes.data) {
    const freshTargeting = pickViewerTargetingFieldsEdge(
      viewerRes.data as Record<string, unknown>,
    );
    if (
      freshTargeting &&
      (isValidGeoValueEdge(freshTargeting.country) ||
        isValidGeoValueEdge(freshTargeting.state) ||
        isValidGeoValueEdge(freshTargeting.location))
    ) {
      setBoundedMapEdge(
        l1ViewerTargetingCacheEdge,
        viewerEmail,
        { profile: freshTargeting, expiresAt: Date.now() + L1_VIEWER_TARGETING_TTL_MS },
        MAX_L1_VIEWER_TARGETING,
      );
    }
  }
  const viewerRow = mergedViewerRow;
  const viewerProfile: ViewerTargetingProfile | null =
    (mergedViewerRow as ViewerTargetingProfile | null) || null;
  const isViewerAdmin = isAdminEmail(viewerEmail);
  const isViewerExempt =
    isViewerAdmin ||
    Boolean(viewerRow?.is_career) ||
    Boolean(viewerRow?.is_affiliate);
  const rawViewerMonetized = String(viewerRow?.monetized ?? "").toLowerCase().trim();
  const isViewerMonetized =
    !Boolean(viewerRow?.has_cancelled_monetization) &&
    rawViewerMonetized !== "no" &&
    (rawViewerMonetized === "yes" ||
      rawViewerMonetized === "true" ||
      viewerRow?.monetized === true ||
      Number(viewerRow?.monetization_clicks || 0) >= 500 ||
      Boolean(viewerRow?.is_career) ||
      Boolean(viewerRow?.is_affiliate) ||
      isViewerAdmin);

  const locationEnabled = hasViewerLocationEnabledEdge(
    viewerProfile,
    locationSkipped,
    isViewerExempt,
  );

  // Enforce Terms §1.4: general feed remains empty (and never signs "feed" earn tokens) when location is missing/skipped
  if (!locationEnabled && !sharedAdId) {
    return jsonResponse({ ads: [], profiles: {}, locationRequired: true });
  }

  let behaviorSnapPromise: Promise<EdgeUserBehavioralSnapshot> | null = null;
  const getBehaviorSnapOnce = () => {
    if (!behaviorSnapPromise) {
      behaviorSnapPromise = getUserBehavioralSnapshotEdge(supabase, viewerEmail);
    }
    return behaviorSnapPromise;
  };

  const finalizeAdsResponse = async (
    rawPageAds: Array<Record<string, unknown>>,
    tokenScope: "feed" | "shared",
    extraPayload: Record<string, unknown> = {},
  ): Promise<Response> => {
    const servedAt = Date.now();
    const pageAdIds = rawPageAds.map((ad) => String(ad.id || "")).filter(Boolean);
    const pollAdIds = rawPageAds
      .filter((ad) => normalizePollOptionsEdge(ad.poll_options).length >= 2)
      .map((ad) => String(ad.id || ""))
      .filter(Boolean);

    const userPollVotes = new Map<string, number>();
    const bookmarkedAdIdSet = new Set<string>();
    if (viewerEmail && pageAdIds.length > 0) {
      await Promise.all([
        pollAdIds.length > 0
          ? Promise.resolve(
              supabase
                .from("ad_poll_votes")
                .select("ad_id, option_index")
                .eq("user_email", viewerEmail)
                .in("ad_id", pollAdIds.slice(0, 200))
                .limit(200),
            )
              .then(({ data: voteRows }) => {
                for (const row of voteRows || []) {
                  const vAdId = String(row?.ad_id || "");
                  const optIdx = Number(row?.option_index);
                  if (vAdId && Number.isFinite(optIdx) && optIdx >= 0 && optIdx < 5) {
                    userPollVotes.set(vAdId, optIdx);
                  }
                }
              })
              .catch(() => {})
          : Promise.resolve(),
        !isEdgeDbCircuitOpen()
          ? checkBookmarkedAdIdsEdge(supabase, viewerEmail, pageAdIds.slice(0, 100))
              .then((bmRes) => {
                for (const bmAdId of bmRes.bookmarkedAdIds) {
                  if (bmAdId) bookmarkedAdIdSet.add(bmAdId);
                }
              })
              .catch(() => {})
          : Promise.resolve(),
      ]);
    }

    const hydratedSliced = rawPageAds.map((ad) => {
      const adId = String(ad.id || "");
      const options = normalizePollOptionsEdge(ad.poll_options);
      const hasPoll = options.length >= 2;
      const counts = hasPoll ? normalizePollCountsEdge(ad.poll_vote_counts, options.length) : [];
      const sumCounts = counts.reduce((s, n) => s + n, 0);
      const totalVotes = hasPoll ? Math.max(sumCounts, Math.max(0, Math.floor(Number(ad.poll_total_votes) || 0))) : 0;
      const rawStyle = String(ad.post_style || "").trim().toLowerCase();
      const postStyle = rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
      const customBrandName =
        typeof ad.custom_brand_name === "string" && ad.custom_brand_name.trim()
          ? ad.custom_brand_name.trim()
          : typeof ad.custom_sponsor_name === "string" && ad.custom_sponsor_name.trim()
          ? ad.custom_sponsor_name.trim()
          : null;
      const customLogoUrl =
        typeof ad.custom_logo_url === "string" && ad.custom_logo_url.trim()
          ? ad.custom_logo_url.trim()
          : typeof ad.custom_sponsor_logo === "string" && ad.custom_sponsor_logo.trim()
          ? ad.custom_sponsor_logo.trim()
          : null;

      return {
        ...ad,
        poll_question: hasPoll && typeof ad.poll_question === "string" ? ad.poll_question.trim() : null,
        poll_options: hasPoll ? options : [],
        poll_vote_counts: hasPoll ? counts : [],
        poll_total_votes: totalVotes,
        user_poll_vote: hasPoll && userPollVotes.has(adId) ? userPollVotes.get(adId)! : null,
        post_style: postStyle,
        custom_brand_name: customBrandName,
        custom_logo_url: customLogoUrl,
        is_admin_post: Boolean(ad.is_admin_post),
        is_bookmarked: bookmarkedAdIdSet.has(adId),
      };
    });

    const canSignFeedTokens = Boolean(
      verifiedEmail &&
        verifiedEmail !== "service_role" &&
        viewerEmail &&
        (tokenScope === "shared" || locationEnabled),
    );
    const ranked = canSignFeedTokens
      ? await Promise.all(
          hydratedSliced.map(async (ad) => {
            const earnToken = await signEarnTokenEdge(String(ad.id || ""), viewerEmail, servedAt, tokenScope);
            return earnToken
              ? {
                  ...ad,
                  earnToken,
                  verification_token: earnToken,
                  _token: earnToken,
                  servedAt,
                  served_at: servedAt,
                  _served_at: servedAt,
                }
              : {
                  ...ad,
                  servedAt,
                  served_at: servedAt,
                  _served_at: servedAt,
                };
          }),
        )
      : hydratedSliced;

    const adPublisherEmails = ranked.map((ad) => String(ad.user_email || ad.email || "").trim()).filter(Boolean);
    const profiles = await hydrateEdgePublisherProfiles(supabase, adPublisherEmails);
    const viewerMutualsList = parseMutualTargetsArrayEdge(viewerRow?.mutuals);
    const viewerMutuals = viewerMutualsList.length > 0 ? viewerMutualsList : null;
    const sanitizedAds = await sanitizeEdgePublicFeedItems(
      ranked as Array<Record<string, unknown>>,
      viewerEmail,
      viewerMutuals,
      profiles,
    );
    const nonPlatformPubKeys = new Set<string>();
    for (const item of sanitizedAds) {
      if (item.is_platform_post !== true && typeof item.publisher_key === "string" && item.publisher_key) {
        nonPlatformPubKeys.add(item.publisher_key);
      }
    }
    const safeProfiles: Record<string, Record<string, unknown>> = {};
    for (const [k, v] of Object.entries(profiles)) {
      if (nonPlatformPubKeys.has(k)) {
        safeProfiles[k] = v;
      }
    }

    return jsonResponse({ ads: sanitizedAds, profiles: safeProfiles, count: sanitizedAds.length, ...extraPayload });
  };

  // Dedicated single-ad branch matching Web app/api/feed/route.ts
  if (sharedAdId) {
    if (offset !== 0) {
      return jsonResponse({ ads: [], profiles: {}, sharedAdMode: true });
    }
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(sharedAdId)) {
      return jsonResponse({ ads: [], profiles: {}, sharedAdMode: true, sharedAdUnavailable: true });
    }
    let sharedAd: Record<string, unknown> | null = null;
    const l1Detail = l1AdDetailsCacheEdge.get(sharedAdId);
    if (l1Detail && l1Detail.expiresAt > Date.now() && isLiveSharedAdRowEdge(l1Detail.ad)) {
      sharedAd = l1Detail.ad as Record<string, unknown>;
    }
    if (!sharedAd) {
      try {
        const l2Shared = await upstashPipeline([["GET", `ad:detail:${sharedAdId}`]], 800);
        const rawShared = l2Shared?.[0]?.result;
        if (typeof rawShared === "string" && rawShared) {
          const parsedShared = JSON.parse(rawShared);
          if (isLiveSharedAdRowEdge(parsedShared)) {
            sharedAd = parsedShared;
            setBoundedMapEdge(
              l1AdDetailsCacheEdge,
              sharedAdId,
              { ad: parsedShared as CampaignCandidate, expiresAt: Date.now() + L1_AD_DETAIL_TTL_MS },
              MAX_L1_AD_DETAILS,
            );
          }
        }
      } catch {
        // Fall through to DB lookup
      }
    }
    if (!sharedAd) {
      let { data: dbSharedAd, error: dbSharedErr } = await supabase
        .from("addsactive")
        .select(EDGE_AD_SELECT_FIELDS)
        .eq("id", sharedAdId)
        .maybeSingle();
      if (dbSharedErr && isMissingRetargetColErrEdge(dbSharedErr)) {
        const fbShared = await supabase
          .from("addsactive")
          .select(EDGE_AD_SELECT_FIELDS_FALLBACK)
          .eq("id", sharedAdId)
          .maybeSingle();
        dbSharedAd = fbShared.data;
        dbSharedErr = fbShared.error;
      }
      if (!dbSharedErr && isLiveSharedAdRowEdge(dbSharedAd)) {
        sharedAd = dbSharedAd;
        setBoundedMapEdge(
          l1AdDetailsCacheEdge,
          sharedAdId,
          { ad: dbSharedAd as CampaignCandidate, expiresAt: Date.now() + L1_AD_DETAIL_TTL_MS },
          MAX_L1_AD_DETAILS,
        );
        upstashPipeline(
          [["SET", `ad:detail:${sharedAdId}`, JSON.stringify(dbSharedAd), "EX", AD_DETAIL_TTL_SECONDS]],
          800,
        ).catch(() => null);
      }
    }
    if (!sharedAd || !isLiveSharedAdRowEdge(sharedAd)) {
      return jsonResponse({ ads: [], profiles: {}, sharedAdMode: true, sharedAdUnavailable: true });
    }
    const isSharedMutual = parseMutualTargetsArrayEdge(sharedAd.mutual_targets).includes(viewerEmail);
    const sharedHasSegs = parseTargetingListEdge(sharedAd.target_behavior_segments).length > 0;
    const sharedHasEmails = parseTargetingListEdge(sharedAd.target_user_emails).length > 0;
    if ((sharedHasSegs || sharedHasEmails) && !isSharedMutual) {
      const snap = sharedHasSegs ? await getBehaviorSnapOnce() : null;
      const allowedShared = matchesBehavioralTargetingEdge({
        segments: sharedAd.target_behavior_segments,
        targetEmails: sharedAd.target_user_emails,
        viewerEmail,
        isMonetized: isViewerMonetized,
        snapshot: snap,
      });
      if (!allowedShared) {
        return jsonResponse({ ads: [], profiles: {}, sharedAdMode: true, sharedAdUnavailable: true });
      }
    }
    return finalizeAdsResponse(
      [sharedAd as Record<string, unknown>],
      locationEnabled ? "feed" : "shared",
      { sharedAdMode: true },
    );
  }

  const viewerCountry = String(viewerProfile?.country || "").trim();
  const hasViewerCountry = isValidGeoValueEdge(viewerCountry);
  const poolCountryKey = getPoolCountryKeyEdge(viewerCountry);
  const viewerCategories = resolveViewerRelevantCategoriesEdge(
    (viewerProfile || null) as Record<string, unknown> | null,
  );
  const coversAllCanonical = CANONICAL_AD_CATEGORIES_EDGE.every((c) =>
    viewerCategories.includes(c),
  );
  const shardCategories: string[] = coversAllCanonical
    ? [...viewerCategories]
    : [...viewerCategories, TARGETING_ALL_SHARD_KEY];

  const applyCategoryFilterEdge = (
    // deno-lint-ignore no-explicit-any
    q: any,
    category: string,
  ) => {
    if (category === "targeting_all") {
      return typeof q?.eq === "function" ? q.eq("targeting_all", true) : q;
    }
    if (category === "platform") {
      return typeof q?.or === "function"
        ? q.or("is_admin_post.eq.true,ad_type.eq.admin_broadcast,ad_type.eq.Admin Broadcast")
        : typeof q?.eq === "function"
        ? q.eq("is_admin_post", true)
        : q;
    }
    if (category === "politics") {
      return typeof q?.or === "function"
        ? q.or("ad_type.eq.politics,ad_type.eq.Politics,ad_type.eq.religion,ad_type.eq.Religion")
        : typeof q?.eq === "function"
        ? q.eq("ad_type", "politics")
        : q;
    }
    if (category === "creators_and_artist") {
      return typeof q?.or === "function"
        ? q.or(
            'ad_type.eq.creators_and_artist,ad_type.eq."Creators & Artist",ad_type.eq."Creators&Artist",ad_type.eq.creator,ad_type.eq.creators,ad_type.eq.creators_artist,ad_type.eq.creators_and_artists,ad_type.eq.creator_and_artist',
          )
        : typeof q?.eq === "function"
        ? q.eq("ad_type", "creators_and_artist")
        : q;
    }
    if (category === "product_sales") {
      return typeof q?.or === "function"
        ? q.or("ad_type.eq.product_sales,ad_type.eq.product,ad_type.eq.products,ad_type.eq.product_sale")
        : typeof q?.eq === "function"
        ? q.eq("ad_type", "product_sales")
        : q;
    }
    if (category === "individual") {
      return typeof q?.or === "function"
        ? q.or("ad_type.eq.individual,ad_type.eq.Individual")
        : typeof q?.eq === "function"
        ? q.eq("ad_type", "individual")
        : q;
    }
    if (category === "business") {
      return typeof q?.or === "function"
        ? q.or("ad_type.eq.business,ad_type.eq.Business")
        : typeof q?.eq === "function"
        ? q.eq("ad_type", "business")
        : q;
    }
    if (category === "government") {
      return typeof q?.or === "function"
        ? q.or("ad_type.eq.government,ad_type.eq.Government")
        : typeof q?.eq === "function"
        ? q.eq("ad_type", "government")
        : q;
    }
    if (category === "general") {
      return typeof q?.or === "function"
        ? q.or("ad_type.is.null,ad_type.eq.,ad_type.eq.general,ad_type.eq.General,ad_type.eq.other")
        : q;
    }
    return typeof q?.eq === "function" ? q.eq("ad_type", category) : q;
  };

  const buildCategoryPoolQuery = async (
    category: string,
    sliceMode: "main" | "standard" | "rollover",
    selectFields: string = EDGE_AD_SELECT_FIELDS,
  ) => {
    let q = supabase
      .from("addsactive")
      .select(selectFields)
      .is("completed_at", null)
      .or("is_paused.is.null,is_paused.eq.false");

    q = applyCategoryFilterEdge(q, category);

    if (sliceMode === "rollover") {
      q = q.eq("is_rollover", true);
    } else if (sliceMode === "standard") {
      q = q.or("is_bidded.is.null,is_bidded.eq.false");
    }

    if (hasViewerCountry) {
      const safeCountry = viewerCountry.replace(/[,()*%\\'"]/g, "").trim();
      if (safeCountry) {
        const titleCountry = safeCountry
          .split(/\s+/)
          .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : ""))
          .join(" ");
        const countryVariants = Array.from(
          new Set([
            safeCountry,
            safeCountry.toLowerCase(),
            safeCountry.toUpperCase(),
            titleCountry,
            "all",
            "All",
            "ALL",
            "global",
            "Global",
          ].filter(Boolean))
        );
        q = q.or(
          `targeting_all.eq.true,is_admin_post.eq.true,country.is.null,country.eq.,country.in.(${countryVariants.join(",")})`,
        );
      }
    }

    const sliceLimit =
      category === "platform"
        ? sliceMode === "main" ? 40 : 0
        : category === "targeting_all"
        ? sliceMode === "main" ? 60 : sliceMode === "standard" ? 30 : 20
        : category === "general"
        ? sliceMode === "main" ? 40 : sliceMode === "standard" ? 25 : 20
        : sliceMode === "main" ? 80 : sliceMode === "standard" ? 40 : 25;

    if (sliceLimit <= 0) {
      return { data: [], error: null };
    }

    const res = await q
      .order("bid_price", { ascending: false, nullsFirst: false })
      .order("cost_per_impression", { ascending: false, nullsFirst: false })
      .order("created_at", { ascending: false })
      .limit(sliceLimit);
    if (res?.error && selectFields === EDGE_AD_SELECT_FIELDS && isMissingRetargetColErrEdge(res.error)) {
      return buildCategoryPoolQuery(category, sliceMode, EDGE_AD_SELECT_FIELDS_FALLBACK);
    }
    return res;
  };

  const buildMutualQuery = async (selectFields: string = EDGE_AD_SELECT_FIELDS): Promise<{ data: unknown; error: unknown }> => {
    if (!viewerEmail) return { data: [], error: null };
    const q = supabase
      .from("addsactive")
      .select(selectFields)
      .is("completed_at", null)
      .or("is_paused.is.null,is_paused.eq.false");
    if (typeof q?.contains !== "function") {
      return { data: [], error: null };
    }
    const res = await q.contains("mutual_targets", [viewerEmail]).limit(25);
    if (res?.error && selectFields === EDGE_AD_SELECT_FIELDS && isMissingRetargetColErrEdge(res.error)) {
      return buildMutualQuery(EDGE_AD_SELECT_FIELDS_FALLBACK);
    }
    return res;
  };

  const getSliceLimitsEdge = (category: string) => {
    if (category === "platform") return { main: 40, standard: 0, rollover: 0 };
    if (category === TARGETING_ALL_SHARD_KEY) return { main: 60, standard: 30, rollover: 20 };
    if (category === "general") return { main: 40, standard: 25, rollover: 20 };
    return { main: 80, standard: 40, rollover: 25 };
  };

  const sortShardAdsEdge = (ads: CampaignCandidate[], category: string): CampaignCandidate[] =>
    [...ads].sort((a, b) =>
      category === TARGETING_ALL_SHARD_KEY
        ? getAuctionPoolScoreEdge(b as Record<string, unknown>) -
          getAuctionPoolScoreEdge(a as Record<string, unknown>)
        : getCategoryAuctionPoolScoreEdge(b as Record<string, unknown>) -
          getCategoryAuctionPoolScoreEdge(a as Record<string, unknown>),
    );

  const loadCategoryPoolFromDbEdge = async (
    category: string,
  ): Promise<{ rows: CampaignCandidate[]; failed: boolean }> => {
    const [mainRes, standardRes, rolloverRes] = await Promise.all([
      Promise.resolve(buildCategoryPoolQuery(category, "main")).catch((err) => ({
        data: null,
        error: err || new Error("main shard query failed"),
      })),
      Promise.resolve(buildCategoryPoolQuery(category, "standard")).catch((err) => ({
        data: null,
        error: err || new Error("standard shard query failed"),
      })),
      Promise.resolve(buildCategoryPoolQuery(category, "rollover")).catch((err) => ({
        data: null,
        error: err || new Error("rollover shard query failed"),
      })),
    ]);

    const mainFailed = Boolean(mainRes?.error);
    const hasAnySuccessData =
      (!mainFailed && Array.isArray(mainRes?.data)) ||
      (!standardRes?.error && Array.isArray(standardRes?.data) && standardRes.data.length > 0) ||
      (!rolloverRes?.error && Array.isArray(rolloverRes?.data) && rolloverRes.data.length > 0);
    if (mainFailed && !hasAnySuccessData) {
      return { rows: [], failed: true };
    }

    const byId = new Map<string, CampaignCandidate>();
    for (const res of [mainRes, standardRes, rolloverRes]) {
      if (res && !res.error && Array.isArray(res.data)) {
        for (const ad of res.data) {
          if (ad?.id && !byId.has(String(ad.id)) && isValidCachedAdForShardEdge(ad, category)) {
            byId.set(String(ad.id), ad as CampaignCandidate);
          }
        }
      }
    }

    return {
      rows: sortShardAdsEdge(Array.from(byId.values()), category),
      failed: mainFailed,
    };
  };

  const loadSingleCategoryPoolEdge = (category: string): Promise<CampaignCandidate[]> => {
    const cacheKey = formatVersionedPoolKeyEdge(`${poolCountryKey}:${category}`, feedPoolVersion);
    const nowTs = Date.now();
    const l1Hit = l1SharedCampaignsPoolEdge.get(cacheKey);
    if (l1Hit && nowTs < l1Hit.expiresAt) {
      return Promise.resolve(l1Hit.ads);
    }
    if (l1Hit) {
      l1SharedCampaignsPoolEdge.delete(cacheKey);
    }

    const inFlight = inFlightCampaignPoolPromisesEdge.get(cacheKey);
    if (inFlight) {
      return inFlight;
    }

    const zsetKey =
      category === TARGETING_ALL_SHARD_KEY
        ? formatVersionedPoolKeyEdge(`pool:cat:zset:${poolCountryKey}:${TARGETING_ALL_SHARD_KEY}`, feedPoolVersion)
        : formatVersionedPoolKeyEdge(getCategoryPoolZsetKeyEdge(poolCountryKey, category), feedPoolVersion);
    const emptyKey = formatVersionedPoolKeyEdge(`pool:cat:empty:${poolCountryKey}:${category}`, feedPoolVersion);

    const fetchPromise = (async (): Promise<CampaignCandidate[]> => {
      try {
        // L2 Upstash Redis ZSET fast path (`pool:cat:zset:${country}:${category}` + `ad:detail:${id}`)
        const limits = getSliceLimitsEdge(category);
        const maxPull = Math.max(40, limits.main + limits.standard + limits.rollover - 1);
        try {
          const zRes = await upstashPipeline(
            [
              ["ZREVRANGE", zsetKey, 0, maxPull],
              ["GET", emptyKey],
            ],
            800,
          );
          const topIdsRaw = zRes?.[0]?.result;
          const isEmptySentinel = String(zRes?.[1]?.result || "") === "1";
          if ((!Array.isArray(topIdsRaw) || topIdsRaw.length === 0) && isEmptySentinel) {
            setBoundedMapEdge(
              l1SharedCampaignsPoolEdge,
              cacheKey,
              { ads: [], expiresAt: Date.now() + L1_SHARED_ADS_POOL_TTL_MS },
              MAX_L1_SHARED_POOLS,
            );
            return [];
          }
          if (Array.isArray(topIdsRaw) && topIdsRaw.length > 0) {
            const topIds = topIdsRaw.map((id) => String(id || "").trim()).filter(Boolean);
            if (topIds.length > 0) {
              const hydratedById = new Map<string, CampaignCandidate>();
              const missingFromL1: string[] = [];
              const staleZremIds: string[] = [];
              const detailNow = Date.now();
              let fetchMissingFailed = false;

              for (const id of topIds) {
                const l1Det = l1AdDetailsCacheEdge.get(id);
                if (l1Det && l1Det.expiresAt > detailNow) {
                  if (!isValidCachedAdForShardEdge(l1Det.ad, category)) {
                    l1AdDetailsCacheEdge.delete(id);
                    staleZremIds.push(id);
                    continue;
                  }
                  hydratedById.set(id, l1Det.ad);
                } else {
                  if (l1Det) l1AdDetailsCacheEdge.delete(id);
                  missingFromL1.push(id);
                }
              }

              const missingFromL2: string[] = [];
              if (missingFromL1.length > 0) {
                const detailRes = await upstashPipeline(
                  [["MGET", ...missingFromL1.map((id) => `ad:detail:${id}`)]],
                  800,
                );
                const rawDetails = detailRes?.[0]?.result;
                if (!Array.isArray(rawDetails) || rawDetails.length !== missingFromL1.length) {
                  missingFromL2.push(...missingFromL1);
                } else {
                  const detailExp = Date.now() + L1_AD_DETAIL_TTL_MS;
                  for (let i = 0; i < missingFromL1.length; i++) {
                    const id = missingFromL1[i];
                    const raw = rawDetails[i];
                    if (typeof raw !== "string" || !raw) {
                      missingFromL2.push(id);
                      continue;
                    }
                    try {
                      const parsed = JSON.parse(raw);
                      if (!isValidCachedAdForShardEdge(parsed, category)) {
                        l1AdDetailsCacheEdge.delete(id);
                        staleZremIds.push(id);
                        continue;
                      }
                      hydratedById.set(id, parsed);
                      setBoundedMapEdge(
                        l1AdDetailsCacheEdge,
                        id,
                        { ad: parsed, expiresAt: detailExp },
                        MAX_L1_AD_DETAILS,
                      );
                    } catch {
                      l1AdDetailsCacheEdge.delete(id);
                      staleZremIds.push(id);
                    }
                  }
                }
              }

              // Plain detail expiry with >= 1 valid hit (and bounded miss ratio): fetch ONLY missing IDs without discarding cached hits!
              const tooManyMissing =
                missingFromL2.length === topIds.length ||
                (topIds.length >= 20 && missingFromL2.length > topIds.length * 0.8);
              if (missingFromL2.length > 0 && !tooManyMissing) {
                try {
                  const CHUNK = 200;
                  const chunks: string[][] = [];
                  for (let i = 0; i < missingFromL2.length; i += CHUNK) {
                    chunks.push(missingFromL2.slice(i, i + CHUNK));
                  }
                  const chunkResults = await Promise.all(
                    chunks.map(async (chunk) => {
                      const primary = await supabase
                        .from("addsactive")
                        .select(EDGE_AD_SELECT_FIELDS)
                        .in("id", chunk);
                      if (primary?.error && isMissingRetargetColErrEdge(primary.error)) {
                        return await supabase
                          .from("addsactive")
                          .select(EDGE_AD_SELECT_FIELDS_FALLBACK)
                          .in("id", chunk);
                      }
                      return primary;
                    }),
                  );
                  if (chunkResults.some((r) => r?.error || !Array.isArray(r?.data))) {
                    fetchMissingFailed = true;
                  } else {
                    const fetchedRows = chunkResults.flatMap((r) => r.data || []);
                    const foundIds = new Set<string>();
                    const detailExp = Date.now() + L1_AD_DETAIL_TTL_MS;
                    const backfillCmds: Array<Array<string | number>> = [];
                    for (const row of fetchedRows) {
                      const rid = String(row?.id || "");
                      if (!rid) continue;
                      foundIds.add(rid);
                      if (!isValidCachedAdForShardEdge(row, category)) {
                        l1AdDetailsCacheEdge.delete(rid);
                        staleZremIds.push(rid);
                        continue;
                      }
                      hydratedById.set(rid, row as CampaignCandidate);
                      setBoundedMapEdge(
                        l1AdDetailsCacheEdge,
                        rid,
                        { ad: row as CampaignCandidate, expiresAt: detailExp },
                        MAX_L1_AD_DETAILS,
                      );
                      backfillCmds.push([
                        "SET",
                        `ad:detail:${rid}`,
                        JSON.stringify(row),
                        "EX",
                        AD_DETAIL_TTL_SECONDS,
                      ]);
                    }
                    for (const id of missingFromL2) {
                      if (!foundIds.has(id)) {
                        l1AdDetailsCacheEdge.delete(id);
                        staleZremIds.push(id);
                      }
                    }
                    if (backfillCmds.length > 0) {
                      upstashPipeline(backfillCmds, 800).catch(() => null);
                    }
                  }
                } catch {
                  fetchMissingFailed = true;
                }
              }

              if (!tooManyMissing && staleZremIds.length > 0) {
                const uniqueStale = Array.from(new Set(staleZremIds.filter(Boolean)));
                if (uniqueStale.length > 0) {
                  upstashPipeline([["ZREM", zsetKey, ...uniqueStale]], 800).catch(() => null);
                }
              }

              if (!fetchMissingFailed && !tooManyMissing && hydratedById.size > 0) {
                const ordered = sortShardAdsEdge(Array.from(hydratedById.values()), category);
                setBoundedMapEdge(
                  l1SharedCampaignsPoolEdge,
                  cacheKey,
                  { ads: ordered, expiresAt: Date.now() + L1_SHARED_ADS_POOL_TTL_MS },
                  MAX_L1_SHARED_POOLS,
                );
                return ordered;
              }
            }
          }
        } catch {
          // Non-fatal: fall through to DB shard load
        }

        const { rows, failed } = await loadCategoryPoolFromDbEdge(category);
        if (failed) {
          // Never poison shared L1/L2 caches with DB error results
          return rows;
        }

        setBoundedMapEdge(
          l1SharedCampaignsPoolEdge,
          cacheKey,
          { ads: rows, expiresAt: Date.now() + L1_SHARED_ADS_POOL_TTL_MS },
          MAX_L1_SHARED_POOLS,
        );
        const detailExp = Date.now() + L1_AD_DETAIL_TTL_MS;
        for (const ad of rows) {
          if (ad?.id) {
            setBoundedMapEdge(
              l1AdDetailsCacheEdge,
              String(ad.id),
              { ad, expiresAt: detailExp },
              MAX_L1_AD_DETAILS,
            );
          }
        }

        if (rows.length > 0) {
          const zArgs: Array<number | string> = [];
          const writeCmds: Array<Array<string | number>> = [];
          for (const ad of rows) {
            if (!ad?.id) continue;
            const idStr = String(ad.id);
            const score =
              category === TARGETING_ALL_SHARD_KEY
                ? getAuctionPoolScoreEdge(ad as Record<string, unknown>)
                : getCategoryAuctionPoolScoreEdge(ad as Record<string, unknown>);
            zArgs.push(score, idStr);
            writeCmds.push([
              "SET",
              `ad:detail:${idStr}`,
              JSON.stringify(ad),
              "EX",
              AD_DETAIL_TTL_SECONDS,
            ]);
          }
          if (zArgs.length > 0) {
            const maxKeep = Math.min(
              MAX_POOL_ZSET_MEMBERS,
              Math.max(40, limits.main + limits.standard + limits.rollover),
            );
            // Single-key commands only (Cluster-safe); atomic Lua swap eliminates DEL+ZADD race window.
            writeCmds.push(["DEL", emptyKey]);
            writeCmds.push([
              "EVAL",
              ATOMIC_ZSET_SWAP_LUA,
              1,
              zsetKey,
              POOL_ZSET_TTL_SEC,
              maxKeep,
              ...zArgs,
            ]);
            upstashPipeline(writeCmds, 1000)
              .then((res) => {
                if (!Array.isArray(res) || res.length === 0) return;
                const evalEntry = res[res.length - 1];
                const evalErrLower = String(evalEntry?.error || "").toLowerCase();
                const evalUnsupported =
                  (Boolean(evalEntry?.error) &&
                    (evalErrLower.includes("unknown command") ||
                      evalErrLower.includes("not allowed") ||
                      evalErrLower.includes("noperm") ||
                      evalErrLower.includes("eval"))) ||
                  (!evalEntry?.error && evalEntry?.result === null);
                if (evalUnsupported) {
                  // Non-Lua fallback: update in place with ZADD + ZREMRANGEBYRANK + EXPIRE (NO DEL before ZADD!)
                  upstashPipeline(
                    [
                      ["ZADD", zsetKey, ...zArgs],
                      ["ZREMRANGEBYRANK", zsetKey, 0, -(maxKeep + 1)],
                      ["EXPIRE", zsetKey, POOL_ZSET_TTL_SEC],
                    ],
                    1000,
                  ).catch(() => null);
                }
              })
              .catch(() => null);
          }
        } else {
          upstashPipeline(
            [
              ["DEL", zsetKey],
              ["SET", emptyKey, "1", "EX", POOL_ZSET_TTL_SEC],
            ],
            800,
          ).catch(() => null);
        }

        return rows;
      } finally {
        inFlightCampaignPoolPromisesEdge.delete(cacheKey);
      }
    })();

    setBoundedMapEdge(
      inFlightCampaignPoolPromisesEdge,
      cacheKey,
      fetchPromise,
      MAX_IN_FLIGHT_POOL_PROMISES,
    );
    return fetchPromise;
  };

  const loadMutualAdsEdge = (): Promise<CampaignCandidate[]> => {
    if (!viewerEmail) return Promise.resolve([]);
    const nowTs = Date.now();
    const l1Hit = l1MutualAdsCacheEdge.get(viewerEmail);
    if (l1Hit && nowTs < l1Hit.expiresAt) {
      return Promise.resolve(l1Hit.ads);
    }
    if (l1Hit) {
      l1MutualAdsCacheEdge.delete(viewerEmail);
    }
    const inFlight = inFlightMutualPromisesEdge.get(viewerEmail);
    if (inFlight) return inFlight;

    const mutualRedisKey = `feed:mutual:ids:${viewerEmail}`;
    const p = (async (): Promise<CampaignCandidate[]> => {
      try {
        try {
          const l2Res = await upstashPipeline([["GET", mutualRedisKey]], 600);
          const rawMutual = l2Res?.[0]?.result;
          if (typeof rawMutual === "string" && rawMutual) {
            const parsed = JSON.parse(rawMutual);
            if (Array.isArray(parsed)) {
              const mutualIds = parsed.map((id) => String(id || "").trim()).filter(Boolean);
              if (mutualIds.length === 0) {
                setBoundedMapEdge(
                  l1MutualAdsCacheEdge,
                  viewerEmail,
                  { ads: [], expiresAt: Date.now() + L1_SHARED_ADS_POOL_TTL_MS },
                  MAX_L1_MUTUAL_ADS,
                );
                return [];
              }
              // Hydrate mutual IDs via shared ad:detail:* so pause/cancel/edit invalidations take effect immediately across Web & Edge
              const detailRes = await upstashPipeline(
                [["MGET", ...mutualIds.map((id) => `ad:detail:${id}`)]],
                600,
              );
              const rawDetails = detailRes?.[0]?.result;
              if (Array.isArray(rawDetails) && rawDetails.length === mutualIds.length) {
                const valid: CampaignCandidate[] = [];
                let allValid = true;
                for (let i = 0; i < rawDetails.length; i++) {
                  const rawEntry = rawDetails[i];
                  if (typeof rawEntry !== "string" || !rawEntry) {
                    allValid = false;
                    break;
                  }
                  try {
                    const obj = JSON.parse(rawEntry);
                    if (!isLiveSharedAdRowEdge(obj)) {
                      allValid = false;
                      break;
                    }
                    valid.push(obj as CampaignCandidate);
                  } catch {
                    allValid = false;
                    break;
                  }
                }
                if (allValid) {
                  setBoundedMapEdge(
                    l1MutualAdsCacheEdge,
                    viewerEmail,
                    { ads: valid, expiresAt: Date.now() + L1_SHARED_ADS_POOL_TTL_MS },
                    MAX_L1_MUTUAL_ADS,
                  );
                  return valid;
                }
              }
            }
          }
        } catch {
          // Non-fatal: fall through to DB query
        }

        const dbRes = await Promise.resolve(buildMutualQuery()).catch((err) => ({
          data: null,
          error: err || new Error("mutual query failed"),
        }));
        if (dbRes?.error) {
          return [];
        }
        const rows = Array.isArray(dbRes?.data)
          ? (dbRes.data.filter((r) => isLiveSharedAdRowEdge(r)) as CampaignCandidate[])
          : [];
        setBoundedMapEdge(
          l1MutualAdsCacheEdge,
          viewerEmail,
          { ads: rows, expiresAt: Date.now() + L1_SHARED_ADS_POOL_TTL_MS },
          MAX_L1_MUTUAL_ADS,
        );
        const mutualWriteCmds: Array<Array<string | number>> = [];
        const mutualIds = rows.map((r) => String(r.id || "").trim()).filter(Boolean);
        for (const r of rows) {
          if (r?.id) {
            mutualWriteCmds.push([
              "SET",
              `ad:detail:${String(r.id)}`,
              JSON.stringify(r),
              "EX",
              AD_DETAIL_TTL_SECONDS,
            ]);
          }
        }
        mutualWriteCmds.push([
          "SET",
          mutualRedisKey,
          JSON.stringify(mutualIds),
          "EX",
          MUTUAL_ADS_L2_TTL_SEC,
        ]);
        upstashPipeline(mutualWriteCmds, 800).catch(() => null);
        return rows;
      } finally {
        inFlightMutualPromisesEdge.delete(viewerEmail);
      }
    })();

    setBoundedMapEdge(
      inFlightMutualPromisesEdge,
      viewerEmail,
      p,
      MAX_IN_FLIGHT_POOL_PROMISES,
    );
    return p;
  };

  const viewerUserId = viewerEmail
    ? await resolveUserIdByEmailEdge(supabase, viewerEmail).catch(() => null)
    : null;

  const loadRetargetAdsEdge = async (): Promise<CampaignCandidate[]> => {
    if (!viewerUserId) return [];
    try {
      const adRows = await fetchViewerRetargetCandidateAdsEdge(
        viewerUserId,
        EDGE_AD_SELECT_FIELDS,
        supabase,
        {
          useCache: true,
          loadLegacyActiveAdvertiserIds: () =>
            getActiveRetargetAdvertiserIdsEdge(supabase, { useCache: true }),
        },
      );
      return adRows.filter((r) => isLiveSharedAdRowEdge(r)) as CampaignCandidate[];
    } catch {
      return [];
    }
  };

  const [mutualAds, retargetCrossAds, ...categoryPoolResults] = await Promise.all([
    loadMutualAdsEdge().catch(() => [] as CampaignCandidate[]),
    loadRetargetAdsEdge().catch(() => [] as CampaignCandidate[]),
    ...shardCategories.map((cat) => loadSingleCategoryPoolEdge(cat).catch(() => [] as CampaignCandidate[])),
  ]);

  const mergedById = new Map<string, CampaignCandidate>();
  for (const ads of categoryPoolResults) {
    for (const ad of ads) {
      if (ad?.id && !mergedById.has(String(ad.id))) {
        mergedById.set(String(ad.id), ad);
      }
    }
  }
  for (const ad of mutualAds) {
    if (ad?.id && !mergedById.has(String(ad.id))) mergedById.set(String(ad.id), ad);
  }
  for (const ad of retargetCrossAds) {
    if (ad?.id && !mergedById.has(String(ad.id))) mergedById.set(String(ad.id), ad);
  }

  const poolAds = Array.from(mergedById.values()).sort(
    (a, b) =>
      getAuctionPoolScoreEdge(b as Record<string, unknown>) -
      getAuctionPoolScoreEdge(a as Record<string, unknown>),
  );
  if (poolAds.length === 0) {
    return jsonResponse({ ads: [], count: 0 });
  }

  const candidateAdIds = poolAds.map((a) => String(a.id));
  const candidateOwners = Array.from(
    new Set(poolAds.map((a) => String(a.user_email || a.email || "").toLowerCase().trim()).filter(Boolean)),
  );

  const nowMs = Date.now();
  const todayDate = new Date(nowMs).toISOString().slice(0, 10);

  const fetchAllCandidateImpressions = async () => {
    if (!viewerEmail || candidateAdIds.length === 0) return [] as Array<Record<string, unknown>>;
    const CHUNK = 200;
    const chunks: string[][] = [];
    for (let i = 0; i < candidateAdIds.length; i += CHUNK) {
      chunks.push(candidateAdIds.slice(i, i + CHUNK));
    }
    const results = await Promise.all(
      chunks.map(async (chunk) => {
        let q = supabase
          .from("ad_impressions")
          .select("ad_id, view_count, today_view_count, last_viewed_at");
        q = viewerUserId
          ? q.eq("user_id", viewerUserId)
          : q.eq("user_email", viewerEmail);
        const { data } = await q.in("ad_id", chunk).limit(CHUNK);
        return Array.isArray(data) ? data : [];
      }),
    );
    return results.flat();
  };

  const multiViewCandidateIds = poolAds
    .filter((a) => !a.is_admin_post && Number(a.user_frequency_cap ?? a.frequency_cap ?? 1) > 1)
    .map((a) => String(a.id));
  const edgeRetargetAdvIds = Array.from(
    new Set(
      poolAds
        .map((a) => extractRetargetAdvertiserIdEdge(a as Record<string, unknown>))
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const edgeCustomRetargetIds = poolAds
    .filter((a) => (a as Record<string, unknown> & { retarget_spec?: { mode?: string } })?.retarget_spec?.mode === "custom")
    .map((a) => String(a.id));

  const fetchDeactivatedOwners = async () => {
    if (candidateOwners.length === 0) return { data: [] as Array<{ email: string }> };
    const CHUNK = 200;
    const chunks: string[][] = [];
    for (let i = 0; i < candidateOwners.length; i += CHUNK) {
      chunks.push(candidateOwners.slice(i, i + CHUNK));
    }
    const results = await Promise.all(
      chunks.map(async (chunk) => {
        let res = await supabase
          .from("deactivated_users")
          .select("email, reason, rejoined_at")
          .in("email", chunk)
          .limit(CHUNK);
        if (res?.error && isMissingRejoinedCol(res.error)) {
          res = await supabase
            .from("deactivated_users")
            .select("email, reason")
            .in("email", chunk)
            .limit(CHUNK);
        }
        const rows = Array.isArray(res?.data) ? (res.data as Array<{ email: string; reason?: unknown; rejoined_at?: unknown }>) : [];
        return rows.filter((row) => isEdgeTombActive(row));
      }),
    );
    return { data: results.flat() };
  };

  const newSignupOnlyAdsEdge = poolAds.filter((ad) => {
    if (!ad?.id || !ad?.allow_new_signups || ad?.allow_smart_broadening !== false) return false;
    return computeCampaignBroadeningPlanEdge(ad, nowMs).broadeningStage === 1;
  });
  const viewerIsNewSignupEdge = isNewSignupViewerEdge(viewerProfile?.created_at, nowMs);

  const [deactOwnersRes, impressionRows, redisFreq, reservedSlotsByAdId, savedAudienceMatchesEdge, savedEnrolledByAdIdEdge, recentNewSignupCountsByAdIdEdge] = await Promise.all([
    fetchDeactivatedOwners(),
    fetchAllCandidateImpressions(),
    fetchEdgeRedisViewerFreq(viewerEmail, todayDate, candidateAdIds),
    multiViewCandidateIds.length > 0
      ? loadReservedSlotsByAdIdsEdge(multiViewCandidateIds, supabase)
      : Promise.resolve({} as Record<string, number>),
    viewerUserId && edgeRetargetAdvIds.length > 0
      ? matchViewerSavedAudiencesEdge(viewerUserId, edgeRetargetAdvIds, supabase, { useCache: true })
      : Promise.resolve(new Map<string, SavedAudienceMatchRowEdge>()),
    edgeCustomRetargetIds.length > 0
      ? loadSavedAudienceEnrolledEdge(edgeCustomRetargetIds, supabase, { useCache: true })
      : Promise.resolve({} as Record<string, number>),
    newSignupOnlyAdsEdge.length > 0
      ? loadEligibleNewSignupCountsByAdIdsEdge(newSignupOnlyAdsEdge)
      : Promise.resolve({} as Record<string, number | null>),
  ]);

  const deactivatedSet = new Set<string>(
    (deactOwnersRes.data || []).map((r: { email: string }) => String(r.email || "").toLowerCase().trim()),
  );
  const blockedAdIds = new Set<string>([
    ...(preRedisBlockedAdsRaw || []),
    ...(blockedAdsRes.data || []).map((r: { ad_id: string }) => String(r.ad_id)),
  ]);
  const blockedAdvertisers = new Set<string>([
    ...(preRedisBlockedAdvRaw || []),
    ...(blockedAdvRes.data || []).map((r: { advertiser_email: string }) => String(r.advertiser_email || "").toLowerCase().trim()),
  ]);

  const impressionMap = new Map<string, { viewCount: number; todayViewCount: number; lastViewedMs: number | null }>();

  for (const imp of impressionRows) {
    const adId = String(imp.ad_id || "");
    if (!adId) continue;
    const lastMs = imp.last_viewed_at ? new Date(String(imp.last_viewed_at)).getTime() : NaN;
    const isToday = Boolean(imp.last_viewed_at) && String(imp.last_viewed_at).slice(0, 10) === todayDate;
    const dbToday = isToday ? Number(imp.today_view_count || 0) : 0;
    const dbTotal = Math.max(Number(imp.view_count || 0), dbToday);
    impressionMap.set(adId, {
      viewCount: dbTotal,
      todayViewCount: dbToday,
      lastViewedMs: Number.isFinite(lastMs) ? lastMs : null,
    });
  }

  for (const adId of new Set([
    ...Object.keys(redisFreq.lifetimeMap),
    ...Object.keys(redisFreq.todayMap),
    ...Object.keys(redisFreq.lastViewedMap),
  ])) {
    const prev = impressionMap.get(adId);
    const mergedToday = Math.max(prev?.todayViewCount || 0, redisFreq.todayMap[adId] || 0);
    const mergedTotal = Math.max(prev?.viewCount || 0, redisFreq.lifetimeMap[adId] || 0, mergedToday);
    const redisLastMs = redisFreq.lastViewedMap[adId] || null;
    const mergedLastMs =
      prev?.lastViewedMs && redisLastMs
        ? Math.max(prev.lastViewedMs, redisLastMs)
        : prev?.lastViewedMs ?? redisLastMs ?? null;
    impressionMap.set(adId, {
      viewCount: mergedTotal,
      todayViewCount: mergedToday,
      lastViewedMs: mergedLastMs,
    });
  }

  const needsBehaviorSnap = poolAds.some(
    (ad) => parseTargetingListEdge(ad?.target_behavior_segments).length > 0,
  );
  const behaviorSnap: EdgeUserBehavioralSnapshot | null = needsBehaviorSnap
    ? await getBehaviorSnapOnce()
    : null;

  const strictFresh: Array<CampaignCandidate & { _relevanceScore?: number }> = [];
  const strictNewSignups: Array<CampaignCandidate & { _relevanceScore?: number }> = [];
  const strictRetargeted: Array<CampaignCandidate & { _relevanceScore?: number }> = [];

  for (const ad of poolAds) {
    const adId = String(ad.id || "");
    const advEmail = String(ad.user_email || ad.email || "").toLowerCase().trim();
    const adminStmt = String(ad.admin_statement || "").toUpperCase();

    if (!adId || ad.is_paused === true || ad.completed_at) continue;
    if (adminStmt.startsWith("REJECTED:") || adminStmt.startsWith("BLOCKED:")) continue;
    if (!ad.is_admin_post && viewerEmail && advEmail === viewerEmail) continue;
    if (advEmail && (deactivatedSet.has(advEmail) || isEdgePublisherAccountBlocked(advEmail))) continue;
    if (blockedAdIds.has(adId)) continue;
    if (advEmail && blockedAdvertisers.has(advEmail)) continue;

    const targetImps = Number(ad.impressions || 0);
    const curImps = Number(ad.impression_count || 0);
    if (!ad.is_admin_post && targetImps > 0 && curImps >= targetImps) continue;

    const isMutualTargetViewer =
      Boolean(viewerEmail) &&
      parseMutualTargetsArrayEdge(ad.mutual_targets).includes(viewerEmail);

    // Enforce behavioral segment & explicit target email gating (Web parity: mutual targets remain eligible)
    if (
      !isMutualTargetViewer &&
      !matchesBehavioralTargetingEdge({
        segments: ad.target_behavior_segments,
        targetEmails: ad.target_user_emails,
        viewerEmail,
        isMonetized: isViewerMonetized,
        snapshot: behaviorSnap,
        nowMs,
      })
    ) {
      continue;
    }

    const dailyCap = Number(ad.daily_impression_cap || 0);
    if (!isMutualTargetViewer && dailyCap > 0 && String(ad.last_reset_date || "") === todayDate) {
      const effectiveDailyCap = dailyCap + Math.max(0, Number(ad.rollover_balance || 0));
      if (Number(ad.daily_impression_count || 0) >= effectiveDailyCap) continue;
    }

    const plan = computeCampaignBroadeningPlanEdge(ad, nowMs);
    if (plan.isScheduledFuture || plan.isExpiredPlatformPost) continue;

    const impInfo = impressionMap.get(adId);
    const retargetAdvIdEdge = extractRetargetAdvertiserIdEdge(ad as Record<string, unknown>);
    const savedDecision = (ad as Record<string, unknown>).retarget_spec
      ? evaluateSavedAudienceDeliveryEdge({
          rawSpec: (ad as Record<string, unknown>).retarget_spec,
          viewerMatch: retargetAdvIdEdge ? savedAudienceMatchesEdge.get(retargetAdvIdEdge) ?? null : null,
          alreadyEnrolledViews: Math.max(0, Number(impInfo?.viewCount || 0)),
          savedEnrolledCount: Math.max(
            0,
            Number(savedEnrolledByAdIdEdge[adId] ?? (ad as Record<string, unknown>).saved_audience_enrolled ?? 0),
          ),
          broadeningStage: plan.broadeningStage,
          nowMs,
          adCreatedAt: ((ad as Record<string, unknown>).created_at as string | null | undefined) ?? null,
        })
      : null;
    if (savedDecision && !savedDecision.eligible) continue;

    const hasCapOverride =
      savedDecision?.effectiveCapOverride !== null &&
      savedDecision?.effectiveCapOverride !== undefined;
    const effectiveUserCap = hasCapOverride
      ? Math.max(plan.effectiveUserCap, savedDecision!.effectiveCapOverride!)
      : plan.effectiveUserCap;
    const useSavedCapSchedule =
      hasCapOverride && savedDecision!.effectiveCapOverride! > plan.effectiveUserCap;
    const savedDailyUserCap = useSavedCapSchedule
      ? Math.max(1, Math.ceil(effectiveUserCap / Math.max(1, Number(ad.campaign_days || 1))))
      : plan.dailyUserCap;
    const effectiveDailyUserCap = Math.max(plan.dailyUserCap, savedDailyUserCap);
    const effectiveMinSpacingMs = useSavedCapSchedule
      ? effectiveUserCap <= 1
        ? plan.durationMs * 2
        : effectiveDailyUserCap > 12
        ? Math.max(5 * 60_000, Math.floor(86_400_000 / Math.max(1, effectiveDailyUserCap)))
        : Math.max(2 * 3600_000, Math.min(86_400_000, Math.floor(86_400_000 / Math.max(1, effectiveDailyUserCap))))
      : plan.minSpacingMs;

    const todayViews = impInfo?.todayViewCount || 0;
    const rawSeenCount = impInfo
      ? impInfo.viewCount
      : !ad.is_admin_post && redisFreq.seenSet.has(adId)
      ? plan.baseUserCap
      : 0;
    const seenCount = Math.max(rawSeenCount, todayViews);

    if (viewerEmail) {
      if (isMutualTargetViewer) {
        // Each targeted mutual receives the Mutual Ad at most once (matches separate 0..50 counter)
        if (seenCount >= 1) continue;
      } else {
        if (seenCount >= effectiveUserCap) continue;
        if (seenCount > 0) {
          if (todayViews >= effectiveDailyUserCap) continue;
          if (impInfo?.lastViewedMs !== null && impInfo?.lastViewedMs !== undefined) {
            if (nowMs - impInfo.lastViewedMs < effectiveMinSpacingMs) continue;
          }
        } else if (!ad.is_admin_post && !savedDecision?.isSavedViewer && effectiveUserCap > 1) {
          const reservedSlots = Number(reservedSlotsByAdId[adId] || 0);
          if (reservedSlots > 0 || (targetImps > 0 && targetImps - curImps < effectiveUserCap)) {
            const cohortCheck = evaluateFreshCohortEnrollmentEdge({
              impressionsTarget: targetImps,
              impressionCount: curImps,
              effectiveUserCap,
              broadeningStage: plan.broadeningStage,
              reservedSlots,
              isPlatformPost: plan.isUnpaidPlatform,
            });
            if (!cohortCheck.allowed) continue;
          }
        }
      }
    }

    if (savedDecision?.bypassTargeting) {
      strictRetargeted.push({ ...ad, _relevanceScore: 140 });
      continue;
    }

    const effectiveViewerProfile: ViewerTargetingProfile | null = viewerProfile
      ? { ...viewerProfile, email: viewerProfile.email || viewerEmail || undefined }
      : viewerEmail
        ? ({ email: viewerEmail } as ViewerTargetingProfile)
        : null;

    const strictCheck = evaluateAdTargeting(ad, effectiveViewerProfile, {
      allowRolloverPsychographics: plan.broadeningStage >= 1,
      broadeningStage: plan.broadeningStage,
    });
    const urgencyBoost = (plan.urgencyMultiplier - 1) * 20;

    if (strictCheck.eligible) {
      const strictNicheMatched = plan.allowNewSignups
        ? evaluateAdTargeting(ad, effectiveViewerProfile, { broadeningStage: 0 }).eligible
        : false;
      if (
        !isMutualTargetViewer &&
        !savedDecision?.isSavedViewer &&
        seenCount === 0 &&
        plan.broadeningStage === 1 &&
        plan.allowNewSignups &&
        !plan.allowSmartBroadening
      ) {
        const supplyReady = hasSufficientNewSignupSupplyEdge({
          availableNewSignups: Object.prototype.hasOwnProperty.call(
            recentNewSignupCountsByAdIdEdge,
            adId,
          )
            ? recentNewSignupCountsByAdIdEdge[adId]
            : null,
          remainingImpressions:
            plan.remainingImpressions ?? Math.max(0, targetImps - curImps),
          effectiveUserCap,
        });
        if (supplyReady && !(viewerIsNewSignupEdge && strictNicheMatched)) {
          continue;
        }
      }

      const enriched = { ...ad, _relevanceScore: strictCheck.relevanceScore + urgencyBoost };
      if (seenCount > 0 || savedDecision?.prioritize) strictRetargeted.push(enriched);
      else if (plan.prioritizeNewSignups && viewerIsNewSignupEdge && strictNicheMatched) {
        strictNewSignups.push(enriched);
      } else {
        strictFresh.push(enriched);
      }
      continue;
    }

    // Stage 0 campaigns never relax paid psychographic targeting — broadeningStage >= 1
    // relaxation is already evaluated directly by `strictCheck` above.
  }

  const freshPool = strictFresh;
  const retargetPool = strictRetargeted;

  // Retarget-completion-first prioritization: due enrolled retargets precede niche new sign-ups, which precede fresh/broadened ads
  const spacedRetargeted = interleaveBiddedAndStandardAds(rankAndSpaceAds(retargetPool));
  const spacedFresh = [
    ...interleaveBiddedAndStandardAds(rankAndSpaceAds(strictNewSignups)),
    ...interleaveBiddedAndStandardAds(rankAndSpaceAds(freshPool)),
  ];
  const combined: Array<CampaignCandidate & { _relevanceScore?: number }> = [
    ...spacedRetargeted,
    ...spacedFresh,
  ];

  const sliced = combined.slice(offset, offset + limit).map(({ _relevanceScore, ...rest }) => rest);

  return finalizeAdsResponse(sliced as Array<Record<string, unknown>>, "feed");
}
