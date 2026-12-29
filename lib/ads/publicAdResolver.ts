import { redisConnection, isRedisReady } from "../redis";
import { supabaseReadOnly } from "../utils/dbAdmin";
import type { Ad, AdvertiserProfile } from "../../types/ads";
import { transformMediaUrlsToCdn } from "../utils/cdnUrl";
import { isAdminEmail } from "../authHelper";
import { decodeSharedAdParam } from "../utils/adShare";
import { isEmailLikeString } from "../utils/profileDisplay";
import { getOpaquePublisherKey, sanitizePublicFeedItems } from "../feed/publisherProfiles";
import { registerL1FeedEvictionHandler } from "../utils/cache/evictionRegistry";
import {
  cachePublisherBlockedState,
  checkDeactivatedUserStatus,
  checkPublisherBlockedByEmail,
  clearBlockedPublisherCache,
  isAdvertiserAccountBlocked,
  isEmailInDeactivatedUsers,
  isMissingColumnError,
  l1BlockedPublisherCache,
} from "./publisherBlockStatus";

export {
  cachePublisherBlockedState,
  checkPublisherBlockedByEmail,
  isAdvertiserAccountBlocked,
  isEmailInDeactivatedUsers,
};

export type PublicAdResolution =
  | { available: true; adId: string }
  | { available: false; reason: "invalid_id" | "not_found" | "expired" };

export type PublicSharedAdDetailResolution =
  | { available: true; ad: Ad; profile: AdvertiserProfile | null }
  | { available: false; reason: "invalid_id" | "not_found" | "expired" };

const L1_MAX_ENTRIES = 5000;
const L1_TTL_MS = 30 * 1000;
const L2_TTL_SECONDS = 60;
const AD_DETAIL_TTL_SECONDS = 1800;

const PUBLIC_AD_SELECT_FIELDS =
  "id, user_email, ad_media, ad_media_type, ad_content, ad_type, post_style, custom_brand_name, custom_logo_url, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, product_name, product_price, product_cta_type, product_cta_link, action_phone, action_whatsapp, action_email, action_website, action_ios, action_android, action_watch_now, ad_action_buttons, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll, allow_bookmark, cost_per_impression, bid_price, is_bidded, is_boosted, boosted_amount, boosted_at, display_mutual_button, mutual_targets, mutual_adds_count, mutual_impression_count, interest, industry, behavior, lifestyle, personality, country, state, province, gender, employment_status, age_range, targeting_all, is_paused, is_admin_post, user_frequency_cap, campaign_days, impressions, impression_count, completed_at, created_at, approved_at, scheduled_start_at, scheduled_end_at, is_rollover, rollover_started_at, broadening_stage, rollover_balance, daily_impression_cap, daily_impression_count, last_reset_date, is_ai_content, retarget_spec, saved_audience_enrolled";

const PUBLIC_AD_SELECT_FIELDS_FALLBACK =
  "id, user_email, ad_media, ad_media_type, ad_content, ad_type, product_name, product_price, product_cta_type, product_cta_link, action_phone, action_whatsapp, action_email, action_website, action_ios, action_android, action_watch_now, ad_action_buttons, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll, cost_per_impression, bid_price, is_bidded, display_mutual_button, mutual_targets, mutual_adds_count, interest, industry, behavior, lifestyle, personality, country, state, province, gender, employment_status, age_range, targeting_all, is_paused, is_admin_post, user_frequency_cap, campaign_days, impressions, impression_count, completed_at, created_at, approved_at";

const l1PublicAdCache = new Map<string, { res: PublicAdResolution; expiresAt: number }>();
const l1AdDetailsCache = new Map<string, { ad: Ad; expiresAt: number }>();
const l1PublisherProfilesCache = new Map<string, { profile: AdvertiserProfile; expiresAt: number }>();
const inFlightChecks = new Map<string, Promise<PublicAdResolution>>();

export function evictPublicAdL1Caches(adId?: string): void {
  if (adId) {
    const cleanId = decodeSharedAdParam(adId) || String(adId).trim();
    l1PublicAdCache.delete(adId);
    l1AdDetailsCache.delete(adId);
    if (cleanId && cleanId !== adId) {
      l1PublicAdCache.delete(cleanId);
      l1AdDetailsCache.delete(cleanId);
    }
    return;
  }
  l1PublicAdCache.clear();
  l1AdDetailsCache.clear();
  l1PublisherProfilesCache.clear();
  clearBlockedPublisherCache();
}

registerL1FeedEvictionHandler(evictPublicAdL1Caches);

function formatPublicPublisherProfile(row: Record<string, any>): AdvertiserProfile {
  const emailLower = String(row.email || "").toLowerCase().trim();
  const rawUsername = typeof row.username === "string" ? row.username.trim().replace(/^@+/, "") : "";
  const safeUsername = rawUsername && !isEmailLikeString(rawUsername) ? rawUsername : undefined;
  const rawFirst =
    typeof row.firstName === "string" && !/^enc:v[12]:/.test(row.firstName)
      ? row.firstName.trim()
      : "";
  const safeFirst = rawFirst && !isEmailLikeString(rawFirst) ? rawFirst : undefined;
  const rawBiz = typeof row.business_name === "string" ? row.business_name.trim() : "";
  const safeBiz = rawBiz && !isEmailLikeString(rawBiz) ? rawBiz : undefined;
  return {
    publisher_key: emailLower ? getOpaquePublisherKey(emailLower) : undefined,
    username: safeUsername,
    firstName: safeFirst,
    business_name: safeBiz,
    profileImage: row.profileImage || undefined,
    gender: row.gender || undefined,
    bio: row.bio || undefined,
    location: row.location || undefined,
    country: row.country || undefined,
    created_at: row.created_at || undefined,
    monetized: Boolean(row.monetized),
    is_career: Boolean(row.is_career),
    is_affiliate: Boolean(row.is_affiliate),
    affiliate_role: row.affiliate_role || undefined,
  };
}

export function isAdRowActiveAndAvailable(row: {
  completed_at?: string | null;
  is_paused?: boolean | null;
  is_admin_post?: boolean | null;
  cost_per_impression?: number | string | null;
  impressions?: number | string | null;
  impression_count?: number | string | null;
  campaign_days?: number | string | null;
  created_at?: string | null;
  approved_at?: string | null;
  scheduled_start_at?: string | null;
  scheduled_end_at?: string | null;
} | null | undefined, nowMs = Date.now()): boolean {
  if (!row) return false;
  if (row.completed_at) return false;
  if (row.is_paused === true) return false;

  const schedStartMs = row.scheduled_start_at ? new Date(row.scheduled_start_at).getTime() : NaN;
  if (Number.isFinite(schedStartMs) && schedStartMs > nowMs) {
    return false;
  }

  const targetImpressions = Number(row.impressions || 0);
  const currentImpressions = Number(row.impression_count || 0);
  if (!row.is_admin_post && targetImpressions > 0 && currentImpressions >= targetImpressions) {
    return false;
  }

  const hasExplicitZeroCpi =
    row.cost_per_impression !== undefined &&
    row.cost_per_impression !== null &&
    Number(row.cost_per_impression) <= 0;
  const isUnpaidPlatform = Boolean(
    (row.is_admin_post && Number(row.cost_per_impression || 0) <= 0) ||
      hasExplicitZeroCpi ||
      targetImpressions <= 0
  );
  // Paid campaigns with remaining impressions continue running in Rollover Mode past duration end
  const hasRemainingPaidImpressions = !isUnpaidPlatform && targetImpressions > 0 && currentImpressions < targetImpressions;

  const campaignDays = Number(row.campaign_days || 0);
  const baseLaunchMs = row.approved_at
    ? new Date(row.approved_at).getTime()
    : row.created_at
    ? new Date(row.created_at).getTime()
    : NaN;
  const startMs =
    Number.isFinite(schedStartMs) && schedStartMs > 0
      ? Number.isFinite(baseLaunchMs) && baseLaunchMs > 0
        ? Math.max(baseLaunchMs, schedStartMs)
        : schedStartMs
      : baseLaunchMs;

  const schedEndMs = row.scheduled_end_at ? new Date(row.scheduled_end_at).getTime() : NaN;
  let expiresAtMs = NaN;
  if (Number.isFinite(schedEndMs) && schedEndMs > 0 && (!Number.isFinite(startMs) || schedEndMs > startMs)) {
    expiresAtMs = schedEndMs;
  } else if (campaignDays > 0 && Number.isFinite(startMs) && startMs > 0) {
    expiresAtMs = startMs + campaignDays * 24 * 60 * 60 * 1000;
  }

  if (Number.isFinite(expiresAtMs) && nowMs >= expiresAtMs && !hasRemainingPaidImpressions) {
    return false;
  }

  return true;
}

function setL1(adId: string, res: PublicAdResolution) {
  if (l1PublicAdCache.has(adId)) l1PublicAdCache.delete(adId);
  else if (l1PublicAdCache.size >= L1_MAX_ENTRIES) {
    const oldestKey = l1PublicAdCache.keys().next().value;
    if (oldestKey) l1PublicAdCache.delete(oldestKey);
  }
  l1PublicAdCache.set(adId, { res, expiresAt: Date.now() + L1_TTL_MS });
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, max = L1_MAX_ENTRIES) {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) map.delete(oldestKey);
  }
  map.set(key, value);
}

/**
 * High-efficiency L1 + L2 Redis cached check for public/shared ad availability.
 * Uses single-flight coalescing so viral shared links at 500M+ traffic trigger at most 1 DB read per TTL.
 */
export async function resolvePublicAdAvailability(rawId: string): Promise<PublicAdResolution> {
  const adId = decodeSharedAdParam(rawId) || String(rawId || "").trim();
  if (!adId || !/^[a-zA-Z0-9_-]{1,128}$/.test(adId)) {
    return { available: false, reason: "invalid_id" };
  }

  const l1 = l1PublicAdCache.get(adId);
  if (l1 && Date.now() < l1.expiresAt) {
    return l1.res;
  }

  const existingFlight = inFlightChecks.get(adId);
  if (existingFlight) {
    return existingFlight;
  }

  const run = (async (): Promise<PublicAdResolution> => {
    try {
      const redisKey = `ad:public:status:${adId}`;
      if (isRedisReady()) {
        const cachedRaw = await redisConnection.get(redisKey).catch(() => null);
        if (cachedRaw) {
          const parsed = JSON.parse(cachedRaw) as PublicAdResolution;
          setL1(adId, parsed);
          return parsed;
        }
      }

      let { data, error } = await supabaseReadOnly
        .from("addsactive")
        .select(
          "id, user_email, completed_at, is_paused, is_admin_post, cost_per_impression, impressions, impression_count, campaign_days, created_at, approved_at, scheduled_start_at, scheduled_end_at"
        )
        .eq("id", adId)
        .maybeSingle();

      if (error) {
        const fbAvailability = await supabaseReadOnly
          .from("addsactive")
          .select(
            "id, user_email, completed_at, is_paused, is_admin_post, cost_per_impression, impressions, impression_count, campaign_days, created_at, approved_at"
          )
          .eq("id", adId)
          .maybeSingle();
        data = fbAvailability.data as any;
        error = fbAvailability.error;
      }

      if (error) {
        console.error("[publicAdResolver] Lookup error:", error.message);
        return { available: false, reason: "not_found" };
      }

      let isAvailable = Boolean(data && isAdRowActiveAndAvailable(data));
      if (isAvailable && (data as any)?.user_email) {
        const blocked = await checkPublisherBlockedByEmail(String((data as any).user_email));
        if (blocked) isAvailable = false;
      }

      const resolution: PublicAdResolution = !data
        ? { available: false, reason: "not_found" }
        : isAvailable
        ? { available: true, adId: String(data.id) }
        : { available: false, reason: "expired" };

      setL1(adId, resolution);
      if (isRedisReady()) {
        redisConnection.set(redisKey, JSON.stringify(resolution), "EX", L2_TTL_SECONDS).catch(() => {});
      }

      return resolution;
    } finally {
      inFlightChecks.delete(adId);
    }
  })();

  if (inFlightChecks.size < L1_MAX_ENTRIES) {
    inFlightChecks.set(adId, run);
  }
  return run;
}

const inFlightDetailChecks = new Map<string, Promise<PublicSharedAdDetailResolution>>();

/**
 * Resolves full public-safe Ad + Publisher profile for unauthenticated /ad/<id> single-ad views.
 */
export async function resolvePublicSharedAdDetail(
  rawId: string,
  origin?: string
): Promise<PublicSharedAdDetailResolution> {
  const adId = decodeSharedAdParam(rawId) || String(rawId || "").trim();
  if (!adId || !/^[a-zA-Z0-9_-]{1,128}$/.test(adId)) {
    return { available: false, reason: "invalid_id" };
  }

  const existingFlight = inFlightDetailChecks.get(adId);
  if (existingFlight) {
    return existingFlight;
  }

  const run = (async (): Promise<PublicSharedAdDetailResolution> => {
    try {
      const l1 = l1AdDetailsCache.get(adId);
      let sharedAd: Ad | null = l1 && Date.now() < l1.expiresAt ? l1.ad : null;
      let isNegCached = false;

      if (!sharedAd && isRedisReady()) {
        const [cachedRaw, negRaw] = await Promise.all([
          redisConnection.get(`ad:detail:${adId}`).catch(() => null),
          redisConnection.get(`ad:unavailable:${adId}`).catch(() => null),
        ]);
        if (cachedRaw) {
          try {
            sharedAd = JSON.parse(cachedRaw) as Ad;
          } catch {
            sharedAd = null;
          }
        } else if (negRaw === "1") {
          isNegCached = true;
        }
      }

      if (sharedAd && !isAdRowActiveAndAvailable(sharedAd as Record<string, any>)) {
        sharedAd = null;
      }

      if (!sharedAd && !isNegCached) {
        const { data: initialRow, error: initialErr } = await supabaseReadOnly
          .from("addsactive")
          .select(PUBLIC_AD_SELECT_FIELDS)
          .eq("id", adId)
          .maybeSingle();

        let row: Record<string, any> | null = initialRow as Record<string, any> | null;
        if (initialErr) {
          const fbRes = await supabaseReadOnly
            .from("addsactive")
            .select(PUBLIC_AD_SELECT_FIELDS_FALLBACK)
            .eq("id", adId)
            .maybeSingle();
          row = fbRes.data as Record<string, any> | null;
        }

        if (!row) {
          if (isRedisReady()) {
            redisConnection.set(`ad:unavailable:${adId}`, "1", "EX", L2_TTL_SECONDS).catch(() => {});
          }
          return { available: false, reason: "not_found" };
        }

        if (!isAdRowActiveAndAvailable(row as Record<string, any>)) {
          if (isRedisReady()) {
            redisConnection.set(`ad:unavailable:${adId}`, "1", "EX", L2_TTL_SECONDS).catch(() => {});
          }
          return { available: false, reason: "expired" };
        }

        sharedAd = row as Ad;
        setBoundedMap(l1AdDetailsCache, sharedAd.id, {
          ad: sharedAd,
          expiresAt: Date.now() + AD_DETAIL_TTL_SECONDS * 1000,
        });
        if (isRedisReady()) {
          redisConnection
            .set(`ad:detail:${sharedAd.id}`, JSON.stringify(sharedAd), "EX", AD_DETAIL_TTL_SECONDS)
            .catch(() => {});
        }
      }

      if (!sharedAd) {
        return { available: false, reason: "expired" };
      }

      let profile: AdvertiserProfile | null = null;
      const pubEmail = sharedAd.user_email;
      if (pubEmail) {
        const pubLower = pubEmail.toLowerCase().trim();
        let publisherBlocked = false;
        const cachedBlocked = l1BlockedPublisherCache.get(pubLower);
        const cachedPub = l1PublisherProfilesCache.get(pubLower);

        if (cachedBlocked && Date.now() < cachedBlocked.expiresAt && cachedBlocked.blocked) {
          publisherBlocked = true;
        } else if (cachedPub && Date.now() < cachedPub.expiresAt && cachedBlocked && Date.now() < cachedBlocked.expiresAt) {
          profile = cachedPub.profile;
        } else {
          const deactivatedRes = await checkDeactivatedUserStatus(pubLower);
          publisherBlocked = deactivatedRes.blocked;
          let hadLookupError = deactivatedRes.errored;
          if (!publisherBlocked) {
            const baseCols =
              'email, username, business_name, "firstName", "lastName", "profileImage", gender, bio, location, country, created_at, monetized, is_career, is_affiliate, affiliate_role';
            let usersQuery: any = supabaseReadOnly
              .from("users")
              .select(`${baseCols}, ad_account_status, ad_ban_until`)
              .in("email", [pubEmail, pubLower]);
            let pubRes =
              typeof usersQuery?.limit === "function"
                ? await usersQuery.limit(1).maybeSingle()
                : await usersQuery;
            if (pubRes?.error && isMissingColumnError(pubRes.error)) {
              // Pre-migration / 42703 fallback when ad_ban_until column is unavailable
              usersQuery = supabaseReadOnly
                .from("users")
                .select(`${baseCols}, ad_account_status`)
                .in("email", [pubEmail, pubLower]);
              pubRes =
                typeof usersQuery?.limit === "function"
                  ? await usersQuery.limit(1).maybeSingle()
                  : await usersQuery;
            }
            if (pubRes?.error && isMissingColumnError(pubRes.error)) {
              // Pre-migration / 42703 fallback when ad_account_status column is unavailable
              usersQuery = supabaseReadOnly
                .from("users")
                .select(baseCols)
                .in("email", [pubEmail, pubLower]);
              pubRes =
                typeof usersQuery?.limit === "function"
                  ? await usersQuery.limit(1).maybeSingle()
                  : await usersQuery;
            }
            if (pubRes?.error) {
              if (!isMissingColumnError(pubRes.error)) {
                hadLookupError = true;
              }
            } else {
              const pubRow = Array.isArray(pubRes?.data) ? pubRes.data[0] : pubRes?.data;
              if (pubRow) {
                if (isAdvertiserAccountBlocked(pubRow)) {
                  publisherBlocked = true;
                } else if (pubRow.email) {
                  profile = formatPublicPublisherProfile(pubRow);
                  setBoundedMap(l1PublisherProfilesCache, pubLower, {
                    profile,
                    expiresAt: Date.now() + 5 * 60 * 1000,
                  });
                }
              }
            }
          }
          // Always cache confirmed blocked state; avoid caching blocked=false across transient DB errors
          if (publisherBlocked || !hadLookupError) {
            cachePublisherBlockedState(pubLower, publisherBlocked);
          }
        }

        if (publisherBlocked) {
          evictPublicAdL1Caches(sharedAd.id);
          if (isRedisReady()) {
            redisConnection.set(`ad:unavailable:${adId}`, "1", "EX", L2_TTL_SECONDS).catch(() => {});
          }
          return { available: false, reason: "expired" };
        }
      }

      const hasCpi =
        sharedAd.cost_per_impression !== undefined && sharedAd.cost_per_impression !== null;
      const hasImp =
        sharedAd.impressions !== undefined && sharedAd.impressions !== null;
      const isPlatformPost =
        (sharedAd as any).is_platform_post === true ||
        Boolean(
          sharedAd.is_admin_post ||
            isAdminEmail(sharedAd.user_email || (sharedAd as any).email) ||
            ((sharedAd as any).is_platform_post !== false &&
              ((hasCpi && Number(sharedAd.cost_per_impression) <= 0) ||
                (hasImp && Number(sharedAd.impressions) <= 0)))
        );

      const pubKey = pubEmail ? getOpaquePublisherKey(pubEmail) : undefined;
      const profileMap =
        pubEmail && profile
          ? { [pubEmail.toLowerCase().trim()]: profile }
          : pubKey && profile
            ? { [pubKey]: profile }
            : {};
      const { items: sanitizedItems } = sanitizePublicFeedItems(
        [
          {
            ...sharedAd,
            publisher_key: pubKey,
            ad_media: transformMediaUrlsToCdn(sharedAd.ad_media, origin),
            is_admin_post: isPlatformPost,
            is_platform_post: isPlatformPost,
          },
        ],
        profileMap,
      );
      const safeAd = sanitizedItems[0] as Ad;

      return { available: true, ad: safeAd, profile };
    } finally {
      inFlightDetailChecks.delete(adId);
    }
  })();

  if (inFlightDetailChecks.size < L1_MAX_ENTRIES) {
    inFlightDetailChecks.set(adId, run);
  }
  return run;
}
