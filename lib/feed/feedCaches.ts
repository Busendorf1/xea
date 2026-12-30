import { Ad, AdvertiserProfile } from "@/types/ads";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { registerL1FeedEvictionHandler } from "@/lib/utils/cache";
import { ViewerTargetingProfile } from "@/lib/targetingEngine";
import { FEED_POOL_VERSION_KEY, getUserFeedCacheKeys } from "./categoryPoolKeys";
import { l1PublisherProfilesCache } from "./publisherProfiles";

export { getUserFeedCacheKeys, l1PublisherProfilesCache };

export async function getFeedPoolCacheVersion(): Promise<string> {
  if (!isRedisReady() || typeof (redisConnection as any)?.get !== "function") return "0";
  try {
    const raw = await redisConnection.get(FEED_POOL_VERSION_KEY);
    return raw && /^\d+$/.test(String(raw)) ? String(raw) : "0";
  } catch {
    return "0";
  }
}

export const USER_FEED_IDS_TTL_SECONDS = 600;
export const AD_DETAIL_TTL_SECONDS = 1800;
export const L1_USER_FEED_TTL_MS = 120 * 1000;
export const L1_SHARED_ADS_POOL_TTL_MS = 25 * 1000;
export const MAX_L1_USER_FEEDS = 3000;
export const RETARGET_MIN_COOLDOWN_MS = 2 * 60 * 60 * 1000;

export const AD_SELECT_FIELDS =
  "id, user_email, ad_media, ad_media_type, hls_url, ad_content, ad_type, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, post_style, custom_brand_name, custom_logo_url, product_name, product_price, product_cta_type, product_cta_link, action_phone, action_whatsapp, action_email, action_website, action_ios, action_android, action_watch_now, ad_action_buttons, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll, allow_bookmark, cost_per_impression, bid_price, is_bidded, is_boosted, boosted_amount, boosted_at, display_mutual_button, mutual_targets, mutual_adds_count, mutual_impression_count, interest, industry, behavior, lifestyle, personality, country, state, province, gender, employment_status, age_range, targeting_all, is_paused, is_admin_post, user_frequency_cap, campaign_days, impressions, impression_count, completed_at, created_at, approved_at, scheduled_start_at, scheduled_end_at, is_rollover, rollover_started_at, broadening_stage, rollover_balance, daily_impression_cap, daily_impression_count, last_reset_date, is_ai_content, target_behavior_segments, target_user_emails, retarget_spec, saved_audience_enrolled, extension_days_used, allow_new_signups, allow_smart_broadening, broadening_control_updated_at, is_ad_credit_campaign, unmonetized_only, ad_credit_id";

export const AD_SELECT_FIELDS_FALLBACK =
  "id, user_email, ad_media, ad_media_type, ad_content, ad_type, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, post_style, custom_brand_name, custom_logo_url, product_name, product_price, product_cta_type, product_cta_link, action_phone, action_whatsapp, action_email, action_website, action_ios, action_android, action_watch_now, ad_action_buttons, poll_question, poll_options, poll_vote_counts, poll_total_votes, clicks_poll, cost_per_impression, display_mutual_button, mutual_targets, mutual_adds_count, interest, industry, behavior, lifestyle, personality, country, state, province, gender, employment_status, age_range, targeting_all, is_paused, is_admin_post, user_frequency_cap, campaign_days, impressions, impression_count, completed_at, created_at, approved_at, is_rollover, rollover_started_at, broadening_stage, rollover_balance, daily_impression_cap, daily_impression_count, last_reset_date, is_ai_content, bid_price, is_bidded";

export const AD_SELECT_FIELDS_MINIMAL =
  "id, user_email, ad_media, ad_media_type, ad_content, ad_type, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, product_name, product_price, product_cta_type, product_cta_link, action_phone, action_whatsapp, action_email, action_website, action_ios, action_android, action_watch_now, ad_action_buttons, cost_per_impression, display_mutual_button, mutual_targets, mutual_adds_count, interest, industry, behavior, lifestyle, personality, country, state, province, gender, employment_status, age_range, targeting_all, is_paused, is_admin_post, user_frequency_cap, campaign_days, impressions, impression_count, completed_at, created_at, daily_impression_cap, daily_impression_count, last_reset_date";

export interface L1UserFeedEntry {
  adIds: string[];
  profilesMap: Record<string, AdvertiserProfile>;
  poolVersion?: string;
  expiresAt: number;
}

export const MAX_L1_AD_DETAILS = 5000;
export const MAX_L1_SHARED_POOLS = 250;
export const MAX_IN_FLIGHT_POOL_PROMISES = 500;

export const l1SharedCampaignsPool = new Map<string, { ads: any[]; expiresAt: number }>();
export const inFlightCampaignPoolPromises = new Map<string, Promise<any[]>>();
export const l1AdDetailsCache = new Map<string, { ad: Ad; expiresAt: number }>();
export const l1UserFeedCache = new Map<string, L1UserFeedEntry>();

function wrapBoundedSet<K, V>(map: Map<K, V>, maxEntries: number): void {
  const origSet = map.set.bind(map);
  map.set = (key: K, value: V) => {
    if (map.has(key)) {
      map.delete(key);
    } else if (map.size >= maxEntries) {
      const oldestKey = map.keys().next().value;
      if (oldestKey !== undefined) map.delete(oldestKey);
    }
    return origSet(key, value);
  };
}

wrapBoundedSet(l1SharedCampaignsPool, MAX_L1_SHARED_POOLS);
wrapBoundedSet(l1AdDetailsCache, MAX_L1_AD_DETAILS);
wrapBoundedSet(inFlightCampaignPoolPromises, MAX_IN_FLIGHT_POOL_PROMISES);

export function evictAdFromL1FeedCachesInternal(adId?: string) {
  if (adId) {
    l1AdDetailsCache.delete(adId);
    for (const [poolKey, entry] of l1SharedCampaignsPool.entries()) {
      const filtered = entry.ads.filter((a: any) => String(a?.id) !== String(adId));
      if (filtered.length !== entry.ads.length) {
        l1SharedCampaignsPool.set(poolKey, { ads: filtered, expiresAt: entry.expiresAt });
      }
    }
    for (const [userKey, feedEntry] of l1UserFeedCache.entries()) {
      if (feedEntry.adIds.includes(adId)) {
        l1UserFeedCache.set(userKey, {
          ...feedEntry,
          adIds: feedEntry.adIds.filter((id) => id !== adId),
        });
      }
    }
  } else {
    l1SharedCampaignsPool.clear();
    l1UserFeedCache.clear();
    l1AdDetailsCache.clear();
    l1PublisherProfilesCache.clear();
  }
}

registerL1FeedEvictionHandler(evictAdFromL1FeedCachesInternal);

export function evictUserFromL1FeedCache(email: string): void {
  const key = String(email || "").toLowerCase().trim();
  if (key) {
    l1UserFeedCache.delete(key);
  }
}

export function setL1UserFeed(
  emailKey: string,
  adIds: string[],
  profilesMap: Record<string, AdvertiserProfile>,
  poolVersion = "0"
) {
  if (l1UserFeedCache.size >= MAX_L1_USER_FEEDS && !l1UserFeedCache.has(emailKey)) {
    const firstKey = l1UserFeedCache.keys().next().value;
    if (firstKey) l1UserFeedCache.delete(firstKey);
  }
  l1UserFeedCache.set(emailKey, {
    adIds,
    profilesMap,
    poolVersion,
    expiresAt: Date.now() + L1_USER_FEED_TTL_MS,
  });
}

function isValidGeoValue(val: unknown): boolean {
  const clean = String(val || "").trim().toLowerCase();
  return Boolean(clean && clean !== "placeholder" && clean !== "n/a" && clean !== "none");
}

/**
 * Enforces Terms §1.4: viewer must have valid geo enabled (or not skipped location)
 * before receiving monetized/targeted general feed ads.
 */
export function hasViewerLocationEnabled(
  viewerProfile: ViewerTargetingProfile | null,
  locationSkipped: boolean,
  isExemptViewer: boolean
): boolean {
  if (isExemptViewer) return true;
  if (locationSkipped) return false;
  if (!viewerProfile) return false;
  return (
    isValidGeoValue(viewerProfile.country) ||
    isValidGeoValue(viewerProfile.state) ||
    isValidGeoValue(viewerProfile.location)
  );
}
