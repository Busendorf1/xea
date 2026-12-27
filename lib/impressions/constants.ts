import redisConnection, * as redisModule from "../redis";
export {
  computeBufferShardIndex,
  formatBufferShardKey,
  getBufferReadKeys,
  getBufferRoutedAndLegacyKeys,
  getBufferShardKeys,
  getRedisBufferShardCount,
  parseRedisBufferShardCount,
  resolveBufferShardKey,
} from "../redis/clusterKeys";

export type CanonicalClickType =
  | "phone"
  | "whatsapp"
  | "website"
  | "share"
  | "email"
  | "product_cta"
  | "ios"
  | "android"
  | "watch_now"
  | "read_more"
  | "poll";

export const CLICK_TYPE_TO_COLUMN: Record<CanonicalClickType, string> = {
  phone: "clicks_phone",
  whatsapp: "clicks_whatsapp",
  website: "clicks_website",
  share: "clicks_share",
  email: "clicks_email",
  product_cta: "clicks_product_cta",
  ios: "clicks_ios",
  android: "clicks_android",
  watch_now: "clicks_watch_now",
  read_more: "clicks_read_more",
  poll: "clicks_poll",
};

// Canonical Redis Cluster `{hash_tag}` keys keep each buffer, its `:processing:*` batch hashes,
// and its `:processing_index` SET in the exact same hash slot (zero CROSSSLOT errors).
export const REDIS_KEY_IMPRESSIONS = "buffer:{ad_impressions}";
export const REDIS_KEY_MUTUAL_IMPRESSIONS = "buffer:{ad_mutual_impressions}";
export const REDIS_KEY_USER_AD_IMPRESSIONS = "buffer:{user_ad_impressions}";
export const REDIS_KEY_USER_CLICK_PROGRESS = "buffer:{user_click_progress}";
export const REDIS_KEY_ATW_BUFFER = "buffer:{atw_score_deltas}";
export const REDIS_KEY_HIGHLIGHT_IMPRESSIONS = "buffer:{highlight_impressions}";
export const REDIS_KEY_POLL_VOTES = "buffer:{ad_poll_votes}";
export const REDIS_KEY_MUTUAL_ADDS = "buffer:{ad_mutual_adds}";
export const REDIS_BUDGET_PREFIX = "ad:budget_rem:";

const REDIS_KEY_CLICKS_PHONE = "buffer:{clicks_phone}";
const REDIS_KEY_CLICKS_WHATSAPP = "buffer:{clicks_whatsapp}";
const REDIS_KEY_CLICKS_WEBSITE = "buffer:{clicks_website}";
const REDIS_KEY_CLICKS_SHARE = "buffer:{clicks_share}";
const REDIS_KEY_CLICKS_EMAIL = "buffer:{clicks_email}";
const REDIS_KEY_CLICKS_PRODUCT_CTA = "buffer:{clicks_product_cta}";
const REDIS_KEY_CLICKS_IOS = "buffer:{clicks_ios}";
const REDIS_KEY_CLICKS_ANDROID = "buffer:{clicks_android}";
const REDIS_KEY_CLICKS_WATCH_NOW = "buffer:{clicks_watch_now}";
const REDIS_KEY_CLICKS_READ_MORE = "buffer:{clicks_read_more}";
const REDIS_KEY_CLICKS_POLL = "buffer:{clicks_poll}";

export const CLICK_BUFFER_REDIS_KEYS: Record<CanonicalClickType, string> = {
  phone: REDIS_KEY_CLICKS_PHONE,
  whatsapp: REDIS_KEY_CLICKS_WHATSAPP,
  website: REDIS_KEY_CLICKS_WEBSITE,
  share: REDIS_KEY_CLICKS_SHARE,
  email: REDIS_KEY_CLICKS_EMAIL,
  product_cta: REDIS_KEY_CLICKS_PRODUCT_CTA,
  ios: REDIS_KEY_CLICKS_IOS,
  android: REDIS_KEY_CLICKS_ANDROID,
  watch_now: REDIS_KEY_CLICKS_WATCH_NOW,
  read_more: REDIS_KEY_CLICKS_READ_MORE,
  poll: REDIS_KEY_CLICKS_POLL,
};

export function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) {
      return false;
    }
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") {
      return Boolean(readyFn());
    }
  } catch {}
  return Boolean(redisConnection && redisConnection.status === "ready");
}

// ── L1 Hot-Row Write-Behind Micro-Batch Coalescer State (100M+ Traffic Protection) ──
export const COALESCE_WINDOW_MS = 1500;
export const l1PendingClicks = new Map<string, Partial<Record<CanonicalClickType, number>>>();
export const l1InFlightClicks = new Map<string, Partial<Record<CanonicalClickType, number>>>();
export const l1ClickOwnerEmails = new Map<string, string>();
export const l1ActiveClickFlushers = new Set<string>();

export interface PendingSeenBatch {
  delta: number;
  adOwnerEmail?: string | null;
  isPlatformPost?: boolean;
}
export const l1PendingSeen = new Map<string, PendingSeenBatch>();
export const l1InFlightSeen = new Map<string, number>();
export const l1ActiveSeenFlushers = new Set<string>();
export const l1LastKnownImpCount = new Map<string, { count: number; updatedAt: number }>();
export const l1PendingMutualSeen = new Map<string, PendingSeenBatch>();
export const l1InFlightMutualSeen = new Map<string, number>();
export const l1ActiveMutualSeenFlushers = new Set<string>();
export const l1LastKnownMutualImpCount = new Map<string, { count: number; updatedAt: number }>();
const MAX_L1_LAST_KNOWN_IMP = 5000;
export const l1InFlightHighlightImpressions = new Map<string, number>();

export function setL1LastKnownImpCount(adId: string, count: number): void {
  if (!adId) return;
  if (l1LastKnownImpCount.has(adId)) {
    l1LastKnownImpCount.delete(adId);
  } else if (l1LastKnownImpCount.size >= MAX_L1_LAST_KNOWN_IMP) {
    const oldestKey = l1LastKnownImpCount.keys().next().value;
    if (oldestKey !== undefined) l1LastKnownImpCount.delete(oldestKey);
  }
  l1LastKnownImpCount.set(adId, { count, updatedAt: Date.now() });
}

export function setL1LastKnownMutualImpCount(adId: string, count: number): void {
  if (!adId) return;
  if (l1LastKnownMutualImpCount.has(adId)) {
    l1LastKnownMutualImpCount.delete(adId);
  } else if (l1LastKnownMutualImpCount.size >= MAX_L1_LAST_KNOWN_IMP) {
    const oldestKey = l1LastKnownMutualImpCount.keys().next().value;
    if (oldestKey !== undefined) l1LastKnownMutualImpCount.delete(oldestKey);
  }
  l1LastKnownMutualImpCount.set(adId, { count, updatedAt: Date.now() });
}

export function addL1InFlightSeen(adId: string, delta: number): void {
  if (!adId || delta <= 0) return;
  l1InFlightSeen.set(adId, (l1InFlightSeen.get(adId) || 0) + delta);
}

export function removeL1InFlightSeen(adId: string, delta: number): void {
  if (!adId || delta <= 0) return;
  const rem = (l1InFlightSeen.get(adId) || 0) - delta;
  if (rem <= 0) l1InFlightSeen.delete(adId);
  else l1InFlightSeen.set(adId, rem);
}

export function addL1InFlightMutualSeen(adId: string, delta: number): void {
  if (!adId || delta <= 0) return;
  l1InFlightMutualSeen.set(adId, (l1InFlightMutualSeen.get(adId) || 0) + delta);
}

export function removeL1InFlightMutualSeen(adId: string, delta: number): void {
  if (!adId || delta <= 0) return;
  const rem = (l1InFlightMutualSeen.get(adId) || 0) - delta;
  if (rem <= 0) l1InFlightMutualSeen.delete(adId);
  else l1InFlightMutualSeen.set(adId, rem);
}

export function addL1InFlightClicks(adId: string, entries: Array<[CanonicalClickType, number]>): void {
  if (!adId || entries.length === 0) return;
  const current = l1InFlightClicks.get(adId) || {};
  for (const [ct, count] of entries) {
    if (count > 0) current[ct] = (current[ct] || 0) + count;
  }
  l1InFlightClicks.set(adId, current);
}

export function removeL1InFlightClicks(adId: string, entries: Array<[CanonicalClickType, number]>): void {
  const current = l1InFlightClicks.get(adId);
  if (!current) return;
  for (const [ct, count] of entries) {
    const rem = (current[ct] || 0) - count;
    if (rem <= 0) delete current[ct];
    else current[ct] = rem;
  }
  if (Object.keys(current).length === 0) {
    l1InFlightClicks.delete(adId);
  }
}
