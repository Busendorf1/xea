import redisConnection, * as redisModule from "./redis";
import supabaseAdmin from "./utils/dbAdmin";
import { invalidateCachedUserCampaigns } from "./utils/cache";
import { runTwoPhaseImpressionAndClickFlush } from "./ads/impressionFlushWorker";
import { getPendingFraudInterceptedDeltas } from "./security/fraudTelemetry";

function isRedisAvailable(): boolean {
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

/**
 * High-Throughput Impression & Click Buffer for 100M+ Users.
 * Instead of hitting PostgreSQL with thousands of concurrent row locks on a hot ad,
 * concurrent increments on the same adId are coalesced in L1 Memory / L2 Redis and
 * flushed in single atomic batch deltas, while overlaying real-time pending counts on /myAds reads.
 */

export type CanonicalClickType =
  | "phone"
  | "whatsapp"
  | "website"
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
  email: "clicks_email",
  product_cta: "clicks_product_cta",
  ios: "clicks_ios",
  android: "clicks_android",
  watch_now: "clicks_watch_now",
  read_more: "clicks_read_more",
  poll: "clicks_poll",
};

const REDIS_KEY_IMPRESSIONS = "buffer:ad_impressions";
const REDIS_KEY_HIGHLIGHT_IMPRESSIONS = "buffer:highlight_impressions";
const REDIS_KEY_POLL_VOTES = "buffer:ad_poll_votes";
const REDIS_KEY_MUTUAL_ADDS = "buffer:ad_mutual_adds";
const REDIS_BUDGET_PREFIX = "ad:budget_rem:";

// Atomic Lua reservation: decrements remaining impression budget only if > 0.
// Returns {1, nextRemaining} on success, {0, 0} if exhausted, {-1, 0} if uninitialized.
const ATOMIC_RESERVE_BUDGET_LUA = `
local cur = redis.call("GET", KEYS[1])
if not cur then
  return {-1, 0}
end
local rem = tonumber(cur)
if not rem or rem <= 0 then
  return {0, 0}
end
local nextRem = redis.call("DECR", KEYS[1])
return {1, nextRem}
`;

/**
 * Atomically reserves 1 paid impression slot in Redis BEFORE allowing `p_skip_ad_counter: true` (C-05).
 * Prevents concurrent earn claims from overshooting a campaign's purchased impression budget.
 */
export async function reserveAdBudgetSlot(adId: string): Promise<{
  reserved: boolean;
  exhausted: boolean;
  fallbackToDbCounter: boolean;
}> {
  if (!adId || !isRedisAvailable() || typeof (redisConnection as any).eval !== "function") {
    return { reserved: false, exhausted: false, fallbackToDbCounter: true };
  }

  const budgetKey = `${REDIS_BUDGET_PREFIX}${adId}`;
  try {
    let res = (await (redisConnection as any).eval(ATOMIC_RESERVE_BUDGET_LUA, 1, budgetKey)) as [
      number,
      number,
    ];

    // Lazy-initialize remaining budget key from DB once per 30m TTL using SET NX
    if (Array.isArray(res) && Number(res[0]) === -1) {
      const { data: adRow } = await supabaseAdmin
        .from("addsactive")
        .select("impressions, impression_count, is_admin_post, completed_at, is_paused")
        .eq("id", adId)
        .maybeSingle();

      if (!adRow || adRow.completed_at || adRow.is_paused === true) {
        return { reserved: false, exhausted: true, fallbackToDbCounter: false };
      }
      if (adRow.is_admin_post || Number(adRow.impressions || 0) <= 0) {
        return { reserved: false, exhausted: false, fallbackToDbCounter: true };
      }

      const bufferedRaw = await redisConnection.hget(REDIS_KEY_IMPRESSIONS, adId).catch(() => "0");
      const bufferedCount = Math.max(0, Number(bufferedRaw || 0));
      const remaining = Math.max(
        0,
        Number(adRow.impressions || 0) - (Number(adRow.impression_count || 0) + bufferedCount)
      );

      await redisConnection.set(budgetKey, String(remaining), "EX", 1800, "NX").catch(() => null);
      res = (await (redisConnection as any).eval(ATOMIC_RESERVE_BUDGET_LUA, 1, budgetKey)) as [
        number,
        number,
      ];
    }

    if (Array.isArray(res)) {
      const status = Number(res[0]);
      if (status === 1) {
        return { reserved: true, exhausted: false, fallbackToDbCounter: false };
      }
      if (status === 0) {
        return { reserved: false, exhausted: true, fallbackToDbCounter: false };
      }
    }
  } catch {
    // Fall back to authoritative Postgres row counter if Redis fails mid-flight
  }

  return { reserved: false, exhausted: false, fallbackToDbCounter: true };
}

/**
 * Releases a previously reserved Redis impression slot if the downstream DB claim is rejected.
 */
export async function releaseAdBudgetSlot(adId: string): Promise<void> {
  if (!adId || !isRedisAvailable()) return;
  const budgetKey = `${REDIS_BUDGET_PREFIX}${adId}`;
  try {
    const exists = await redisConnection.exists(budgetKey);
    if (exists) {
      await redisConnection.incr(budgetKey);
    }
  } catch {}
}
const REDIS_KEY_CLICKS_PHONE = "buffer:clicks_phone";
const REDIS_KEY_CLICKS_WHATSAPP = "buffer:clicks_whatsapp";
const REDIS_KEY_CLICKS_WEBSITE = "buffer:clicks_website";
const REDIS_KEY_CLICKS_EMAIL = "buffer:clicks_email";
const REDIS_KEY_CLICKS_PRODUCT_CTA = "buffer:clicks_product_cta";
const REDIS_KEY_CLICKS_IOS = "buffer:clicks_ios";
const REDIS_KEY_CLICKS_ANDROID = "buffer:clicks_android";
const REDIS_KEY_CLICKS_WATCH_NOW = "buffer:clicks_watch_now";
const REDIS_KEY_CLICKS_READ_MORE = "buffer:clicks_read_more";
const REDIS_KEY_CLICKS_POLL = "buffer:clicks_poll";

export const CLICK_BUFFER_REDIS_KEYS: Record<CanonicalClickType, string> = {
  phone: REDIS_KEY_CLICKS_PHONE,
  whatsapp: REDIS_KEY_CLICKS_WHATSAPP,
  website: REDIS_KEY_CLICKS_WEBSITE,
  email: REDIS_KEY_CLICKS_EMAIL,
  product_cta: REDIS_KEY_CLICKS_PRODUCT_CTA,
  ios: REDIS_KEY_CLICKS_IOS,
  android: REDIS_KEY_CLICKS_ANDROID,
  watch_now: REDIS_KEY_CLICKS_WATCH_NOW,
  read_more: REDIS_KEY_CLICKS_READ_MORE,
  poll: REDIS_KEY_CLICKS_POLL,
};

// ── L1 Per-User Pending Impression Cache (Guarantees 0ms Feed Max-Frequency Exclusion) ──
const L1_USER_IMP_TTL_MS = 15 * 60 * 1000;
const MAX_L1_USER_IMP_USERS = 5000;
interface L1UserAdImpEntry {
  viewCount: number;
  todayViewCount: number;
  todayDate: string;
  lastViewedIso: string;
  expiresAt: number;
}
const l1UserAdImpressions = new Map<string, Map<string, L1UserAdImpEntry>>();

export function recordL1UserAdImpression(
  emailKey: string,
  adId: string,
  options?: { absoluteViewCount?: number; absoluteTodayCount?: number; nowIso?: string }
): void {
  const cleanEmail = String(emailKey || "").toLowerCase().trim();
  const cleanAdId = String(adId || "").trim();
  if (!cleanEmail || !cleanAdId) return;

  const now = Date.now();
  const nowIso = options?.nowIso || new Date(now).toISOString();
  const todayDate = nowIso.slice(0, 10);

  let userMap = l1UserAdImpressions.get(cleanEmail);
  if (!userMap) {
    if (l1UserAdImpressions.size >= MAX_L1_USER_IMP_USERS) {
      const oldestKey = l1UserAdImpressions.keys().next().value;
      if (oldestKey !== undefined) l1UserAdImpressions.delete(oldestKey);
    }
    userMap = new Map();
    l1UserAdImpressions.set(cleanEmail, userMap);
  }

  const prev = userMap.get(cleanAdId);
  const validPrev = prev && prev.expiresAt > now ? prev : null;
  const nextViewCount =
    options?.absoluteViewCount !== undefined
      ? Math.max(options.absoluteViewCount, (validPrev?.viewCount || 0))
      : (validPrev?.viewCount || 0) + 1;
  const prevTodayCount = validPrev && validPrev.todayDate === todayDate ? validPrev.todayViewCount : 0;
  const nextTodayCount =
    options?.absoluteTodayCount !== undefined
      ? Math.max(options.absoluteTodayCount, prevTodayCount)
      : prevTodayCount + 1;

  userMap.set(cleanAdId, {
    viewCount: nextViewCount,
    todayViewCount: nextTodayCount,
    todayDate,
    lastViewedIso: nowIso,
    expiresAt: now + L1_USER_IMP_TTL_MS,
  });
}

export function getL1UserAdImpressions(
  emailKey: string
): Map<string, { view_count: number; today_view_count: number; last_viewed_at: string }> {
  const out = new Map<string, { view_count: number; today_view_count: number; last_viewed_at: string }>();
  const cleanEmail = String(emailKey || "").toLowerCase().trim();
  if (!cleanEmail) return out;
  const userMap = l1UserAdImpressions.get(cleanEmail);
  if (!userMap) return out;

  const now = Date.now();
  const todayDate = new Date(now).toISOString().slice(0, 10);
  for (const [adId, entry] of userMap.entries()) {
    if (entry.expiresAt <= now) {
      userMap.delete(adId);
      continue;
    }
    out.set(adId, {
      view_count: entry.viewCount,
      today_view_count: entry.todayDate === todayDate ? entry.todayViewCount : 0,
      last_viewed_at: entry.lastViewedIso,
    });
  }
  if (userMap.size === 0) {
    l1UserAdImpressions.delete(cleanEmail);
  }
  return out;
}

// ── L1 Hot-Row Write-Behind Micro-Batch Coalescer (100M+ Traffic Protection) ──
const COALESCE_WINDOW_MS = 1500;
const l1PendingClicks = new Map<string, Partial<Record<CanonicalClickType, number>>>();
const l1InFlightClicks = new Map<string, Partial<Record<CanonicalClickType, number>>>();
const l1ClickOwnerEmails = new Map<string, string>();
const l1ActiveClickFlushers = new Set<string>();

interface PendingSeenBatch {
  delta: number;
  adOwnerEmail?: string | null;
  isPlatformPost?: boolean;
}
const l1PendingSeen = new Map<string, PendingSeenBatch>();
const l1InFlightSeen = new Map<string, number>();
const l1ActiveSeenFlushers = new Set<string>();
const l1LastKnownImpCount = new Map<string, { count: number; updatedAt: number }>();
const MAX_L1_LAST_KNOWN_IMP = 5000;
const l1InFlightHighlightImpressions = new Map<string, number>();

function setL1LastKnownImpCount(adId: string, count: number): void {
  if (!adId) return;
  if (l1LastKnownImpCount.has(adId)) {
    l1LastKnownImpCount.delete(adId);
  } else if (l1LastKnownImpCount.size >= MAX_L1_LAST_KNOWN_IMP) {
    const oldestKey = l1LastKnownImpCount.keys().next().value;
    if (oldestKey !== undefined) l1LastKnownImpCount.delete(oldestKey);
  }
  l1LastKnownImpCount.set(adId, { count, updatedAt: Date.now() });
}

function addL1InFlightSeen(adId: string, delta: number): void {
  if (!adId || delta <= 0) return;
  l1InFlightSeen.set(adId, (l1InFlightSeen.get(adId) || 0) + delta);
}

function removeL1InFlightSeen(adId: string, delta: number): void {
  if (!adId || delta <= 0) return;
  const rem = (l1InFlightSeen.get(adId) || 0) - delta;
  if (rem <= 0) l1InFlightSeen.delete(adId);
  else l1InFlightSeen.set(adId, rem);
}

function addL1InFlightClicks(adId: string, entries: Array<[CanonicalClickType, number]>): void {
  if (!adId || entries.length === 0) return;
  const current = l1InFlightClicks.get(adId) || {};
  for (const [ct, count] of entries) {
    if (count > 0) current[ct] = (current[ct] || 0) + count;
  }
  l1InFlightClicks.set(adId, current);
}

function removeL1InFlightClicks(adId: string, entries: Array<[CanonicalClickType, number]>): void {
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

async function drainSeenBufferForAd(adId: string): Promise<number | undefined> {
  const batch = l1PendingSeen.get(adId);
  if (!batch || batch.delta <= 0) return l1LastKnownImpCount.get(adId)?.count;
  l1PendingSeen.delete(adId);
  addL1InFlightSeen(adId, batch.delta);

  try {
    const updatedCount = await applyBatchedSeenDeltaToAd(
      adId,
      batch.delta,
      Boolean(batch.isPlatformPost),
      batch.adOwnerEmail
    );
    if (typeof updatedCount === "number") {
      setL1LastKnownImpCount(adId, updatedCount);
    }
    return updatedCount;
  } finally {
    removeL1InFlightSeen(adId, batch.delta);
  }
}

/**
 * Coalesces high-concurrency non-monetized Seen increments on the same adId so a viral ad
 * watched by 50,000 simultaneous users never causes PostgreSQL row-lock contention on addsactive.
 * - First view on an idle ad executes immediately (0ms latency) and opens a 1.5s hot-row shield.
 * - Concurrent views arriving during the 1.5s window record their user-level ad_impressions row
 *   (zero cross-user contention) and coalesce their addsactive.impression_count increment into 1 batch UPDATE.
 */
export async function recordCoalescedAdSeen(
  adId: string,
  emailKey: string,
  meta: {
    userCap: number;
    isPlatformPost: boolean;
    adOwnerEmail?: string | null;
    dbImpressionsTarget?: number;
    dbImpressionCount?: number;
    markSeenAds?: boolean;
  }
): Promise<number | undefined> {
  const nowIso = new Date().toISOString();
  recordL1UserAdImpression(emailKey, adId, { nowIso });

  const redisAvailable = isRedisAvailable();

  // Synchronize Redis per-user frequency hashes AND buffer ad impression write-behind
  // (enabled even when VERCEL === "1" whenever Redis is ready)
  if (redisAvailable) {
    const todayUtc = nowIso.slice(0, 10);
    try {
      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = redisConnection.pipeline();
        pipe.hincrby(`user:freq_lifetime:${emailKey}`, adId, 1);
        pipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 30);
        pipe.hincrby(`user:freq:${emailKey}:${todayUtc}`, adId, 1);
        pipe.expire(`user:freq:${emailKey}:${todayUtc}`, 86400 * 2);
        pipe.hincrby(`user:pacing:${emailKey}:${todayUtc}`, adId, 1);
        pipe.expire(`user:pacing:${emailKey}:${todayUtc}`, 86400);
        pipe.hset(`user:last_viewed:${emailKey}`, adId, nowIso);
        pipe.expire(`user:last_viewed:${emailKey}`, 86400 * 30);
        if (meta.markSeenAds) {
          pipe.sadd(`seen:ads:${emailKey}`, adId);
          pipe.expire(`seen:ads:${emailKey}`, 86400 * 30);
        }
        pipe.hincrby(REDIS_KEY_IMPRESSIONS, adId, 1);
        await pipe.exec().catch(() => {});
      } else {
        await bufferAdImpression(adId, 1).catch(() => {});
      }
    } catch {}
  }

  // Record user-level ad_impressions row asynchronously / concurrently (isolated per user, no hot-row lock)
  const userImpPromise = (async () => {
    try {
      const { error } = await supabaseAdmin.rpc("record_user_ad_impression_atomic", {
        p_ad_id: adId,
        p_user_email: emailKey,
      });
      if (error) {
        const { data: existingImp } = await supabaseAdmin
          .from("ad_impressions")
          .select("id, view_count, today_view_count, last_viewed_at")
          .eq("ad_id", adId)
          .eq("user_email", emailKey)
          .maybeSingle();

        const todayUtc = nowIso.slice(0, 10);
        const existingViews = existingImp ? Number(existingImp.view_count || 0) : 0;
        if (existingImp?.id) {
          const impLastDate = existingImp.last_viewed_at
            ? String(existingImp.last_viewed_at).slice(0, 10)
            : "";
          const nextTodayViews =
            impLastDate === todayUtc ? Number(existingImp.today_view_count || 0) + 1 : 1;
          await supabaseAdmin
            .from("ad_impressions")
            .update({
              view_count: existingViews + 1,
              today_view_count: nextTodayViews,
              last_viewed_at: nowIso,
            })
            .eq("id", existingImp.id);
        } else {
          await supabaseAdmin.from("ad_impressions").insert({
            ad_id: adId,
            user_email: emailKey,
            view_count: 1,
            today_view_count: 1,
            last_viewed_at: nowIso,
          });
        }
      }
    } catch {}
  })();

  if (redisAvailable) {
    await userImpPromise;
    const baseKnown = l1LastKnownImpCount.get(adId)?.count ?? meta.dbImpressionCount ?? 0;
    const optimisticCount = baseKnown + 1;
    setL1LastKnownImpCount(adId, optimisticCount);
    if (meta.adOwnerEmail) {
      invalidateCachedUserCampaigns(meta.adOwnerEmail).catch(() => {});
    }
    return optimisticCount;
  }

  // Fallback to L1 hot-row coalescer only when Redis is offline/unavailable
  const existingBatch = l1PendingSeen.get(adId);
  if (existingBatch) {
    existingBatch.delta += 1;
    if (meta.adOwnerEmail && !existingBatch.adOwnerEmail) {
      existingBatch.adOwnerEmail = meta.adOwnerEmail;
    }
    existingBatch.isPlatformPost = existingBatch.isPlatformPost || meta.isPlatformPost;
  } else {
    l1PendingSeen.set(adId, {
      delta: 1,
      adOwnerEmail: meta.adOwnerEmail,
      isPlatformPost: meta.isPlatformPost,
    });
  }

  // If another request is already flushing/shielding this hot adId, return optimistic count in 0ms!
  if (l1ActiveSeenFlushers.has(adId)) {
    await userImpPromise;
    const baseKnown = l1LastKnownImpCount.get(adId)?.count ?? meta.dbImpressionCount ?? 0;
    const pendingDelta = l1PendingSeen.get(adId)?.delta ?? 0;
    return baseKnown + pendingDelta;
  }

  l1ActiveSeenFlushers.add(adId);
  try {
    const [, flushedCount] = await Promise.all([userImpPromise, drainSeenBufferForAd(adId)]);
    if (process.env.VERCEL === "1") {
      // Serverless lambdas freeze immediately after response; never leave unflushed deltas on a deferred timer
      l1ActiveSeenFlushers.delete(adId);
    } else {
      setTimeout(async () => {
        try {
          if (l1PendingSeen.has(adId)) {
            await drainSeenBufferForAd(adId);
          }
        } finally {
          l1ActiveSeenFlushers.delete(adId);
        }
      }, COALESCE_WINDOW_MS);
    }
    return flushedCount;
  } catch (err) {
    l1ActiveSeenFlushers.delete(adId);
    console.warn("⚠️ Fallback seen record error:", err);
    return undefined;
  }
}

async function applyBatchedSeenDeltaToAd(
  adId: string,
  delta: number,
  isPlatformPost: boolean,
  adOwnerEmail?: string | null
): Promise<number | undefined> {
  if (delta <= 0) return undefined;

  // Prefer atomic PostgreSQL sharded increment RPC (handles concurrent flushes, daily rollover & archival)
  try {
    const rpcOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", {
      p_ad_id: adId,
      p_count: delta,
    });
    if (!rpcOut?.error && rpcOut?.data) {
      const row = Array.isArray(rpcOut.data) ? rpcOut.data[0] : rpcOut.data;
      const newCount = Number((row as any)?.new_impression_count ?? 0);
      const isExhausted = Boolean((row as any)?.is_exhausted);
      if (isExhausted) {
        try {
          const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
          evictAdFromL1FeedCaches(adId);
        } catch {}
        if (isRedisAvailable()) {
          redisConnection
            .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1", "bids:zset:global")
            .catch(() => {});
        }
      }
      if (adOwnerEmail) {
        invalidateCachedUserCampaigns(adOwnerEmail).catch(() => {});
      }
      return newCount;
    }
  } catch {}

  const nowIso = new Date().toISOString();

  let targetTable = "addsactive";
  let targetRow: any = null;

  const { data: liveAd } = await supabaseAdmin
    .from("addsactive")
    .select("impressions, impression_count, daily_impression_count, last_reset_date, user_email")
    .eq("id", adId)
    .maybeSingle();

  if (liveAd) {
    targetRow = liveAd;
    targetTable = "addsactive";
  } else {
    const { data: addsRow } = await supabaseAdmin
      .from("adds")
      .select("impressions, impression_count, daily_impression_count, last_reset_date, user_email")
      .eq("id", adId)
      .maybeSingle();
    if (addsRow) {
      targetRow = addsRow;
      targetTable = "adds";
    }
  }

  if (!targetRow) return undefined;

  const todayUtc = nowIso.slice(0, 10);
  const currentImpCount = Number(targetRow.impression_count || 0);
  const targetImps = Number(targetRow.impressions || 0);
  const resolvedOwner = adOwnerEmail || targetRow.user_email || null;
  const nextImpCount = currentImpCount + delta;
  const prevResetDate = targetRow.last_reset_date ? String(targetRow.last_reset_date).slice(0, 10) : "";
  const nextDailyImpCount =
    prevResetDate === todayUtc ? Number(targetRow.daily_impression_count || 0) + delta : delta;
  const isNowExhausted = !isPlatformPost && targetImps > 0 && nextImpCount >= targetImps;
  const completedIso = isNowExhausted ? nowIso : null;

  const { data: updatedAdRow } = await supabaseAdmin
    .from(targetTable)
    .update({
      impression_count: nextImpCount,
      daily_impression_count: nextDailyImpCount,
      last_reset_date: todayUtc,
      ...(completedIso ? { completed_at: completedIso } : {}),
    })
    .eq("id", adId)
    .select("*")
    .maybeSingle();

  // If active ad, also synchronize counter to public.adds for unified reporting
  if (targetTable === "addsactive") {
    supabaseAdmin
      .from("adds")
      .update({
        impression_count: nextImpCount,
        daily_impression_count: nextDailyImpCount,
        last_reset_date: todayUtc,
      })
      .eq("id", adId)
      .then(() => {}, () => {});
  }

  if (isNowExhausted) {
    if (updatedAdRow) {
      await supabaseAdmin.from("completed_ads").upsert([updatedAdRow], { onConflict: "id" });
      await supabaseAdmin
        .from("addscompleted")
        .upsert([updatedAdRow], { onConflict: "id" })
        .then(() => {}, () => {});
    }
    await supabaseAdmin.from("addsactive").delete().eq("id", adId);
    await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId).then(() => {}, () => {});
    await supabaseAdmin
      .from("adds")
      .update({ completed_at: completedIso, impression_count: nextImpCount })
      .eq("id", adId);

    // Immediately evict exhausted ad from L1 in-memory caches and L2 Redis caches
    try {
      const { evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
      evictAdFromL1FeedCaches(adId);
    } catch {}
    if (isRedisAvailable()) {
      redisConnection
        .del(`ad:detail:${adId}`, `ad:public:status:${adId}`, "campaigns:shared_pool:v1", "bids:zset:global")
        .catch(() => {});
    }
  }

  if (resolvedOwner) {
    invalidateCachedUserCampaigns(resolvedOwner).catch(() => {});
  }

  return nextImpCount;
}

/**
 * Coalesces high-concurrency CTA clicks on the same adId into a single batched PostgreSQL write.
 * - First click on an idle ad flushes immediately (0ms latency) and opens a 1.5s hot-row shield.
 * - Any concurrent clicks arriving during the 1.5s window accumulate in O(1) RAM and flush in 1 SQL query.
 */
export async function recordCoalescedAdClick(
  adId: string,
  clickType: CanonicalClickType,
  adOwnerEmail?: string | null
): Promise<void> {
  if (isRedisAvailable()) {
    await bufferAdClick(adId, clickType);
    if (adOwnerEmail) {
      invalidateCachedUserCampaigns(adOwnerEmail).catch(() => {});
    }
    return;
  }

  const existing = l1PendingClicks.get(adId) || {};
  existing[clickType] = (existing[clickType] || 0) + 1;
  l1PendingClicks.set(adId, existing);
  if (adOwnerEmail) {
    l1ClickOwnerEmails.set(adId, adOwnerEmail);
  }

  if (l1ActiveClickFlushers.has(adId)) {
    // Another worker is already flushing/coalescing this hot adId; delta is safely queued in RAM
    return;
  }

  l1ActiveClickFlushers.add(adId);
  try {
    await drainClickBufferForAd(adId);
    if (process.env.VERCEL === "1") {
      l1ActiveClickFlushers.delete(adId);
    } else {
      setTimeout(async () => {
        try {
          if (l1PendingClicks.has(adId)) {
            await drainClickBufferForAd(adId);
          }
        } finally {
          l1ActiveClickFlushers.delete(adId);
        }
      }, COALESCE_WINDOW_MS);
    }
  } catch {
    l1ActiveClickFlushers.delete(adId);
  }
}

async function drainClickBufferForAd(adId: string): Promise<void> {
  const batch = l1PendingClicks.get(adId);
  if (!batch) return;
  l1PendingClicks.delete(adId);
  const knownOwnerEmail = l1ClickOwnerEmails.get(adId);
  l1ClickOwnerEmails.delete(adId);

  const entries = Object.entries(batch).filter(([, count]) => (count || 0) > 0) as Array<
    [CanonicalClickType, number]
  >;
  if (entries.length === 0) return;

  addL1InFlightClicks(adId, entries);
  try {
    let needsColumnFallback = false;
    for (const [clickType, count] of entries) {
      const { error: bulkErr } = await supabaseAdmin.rpc("increment_ad_clicks_bulk", {
        p_ad_id: adId,
        p_click_type: clickType,
        p_count: count,
      });
      if (bulkErr) {
        if (count === 1) {
          const { error: singleErr } = await supabaseAdmin.rpc("increment_ad_click", {
            p_ad_id: adId,
            p_click_type: clickType,
          });
          if (singleErr) needsColumnFallback = true;
        } else {
          needsColumnFallback = true;
        }
      }
    }

    if (needsColumnFallback) {
      try {
        const cols = entries.map(([ct]) => CLICK_TYPE_TO_COLUMN[ct]);
        const tables = ["addsactive", "adds", "completed_ads"] as const;
        let resolvedOwner = knownOwnerEmail || null;
        await Promise.allSettled(
          tables.map(async (table) => {
            const { data: adRow } = await supabaseAdmin
              .from(table)
              .select(`id, user_email, ${cols.join(", ")}`)
              .eq("id", adId)
              .maybeSingle();

            if (adRow) {
              const patch: Record<string, number> = {};
              for (const [ct, count] of entries) {
                const col = CLICK_TYPE_TO_COLUMN[ct];
                patch[col] = Number((adRow as any)[col] || 0) + count;
              }
              await supabaseAdmin.from(table).update(patch).eq("id", adId);
              if (!resolvedOwner && (adRow as any).user_email) {
                resolvedOwner = String((adRow as any).user_email);
              }
            }
          })
        );
        if (resolvedOwner) {
          invalidateCachedUserCampaigns(resolvedOwner).catch(() => {});
        }
      } catch {}
    } else if (knownOwnerEmail) {
      invalidateCachedUserCampaigns(knownOwnerEmail).catch(() => {});
    }
  } finally {
    removeL1InFlightClicks(adId, entries);
  }
}

/**
 * Overlays any in-flight L1 coalesced click or impression deltas onto a campaign row
 * so /myAds always reflects 100% real-time counts with 0ms lag even during viral bursts.
 */
export function overlayPendingBufferedDeltas<T extends Record<string, any>>(item: T): T {
  if (!item || !item.id) return item;
  const adId = String(item.id);
  const pendingClicks = l1PendingClicks.get(adId);
  const inFlightClicks = l1InFlightClicks.get(adId);
  const pendingSeenDelta = (l1PendingSeen.get(adId)?.delta || 0) + (l1InFlightSeen.get(adId) || 0);

  if (!pendingClicks && !inFlightClicks && pendingSeenDelta <= 0) return item;

  const clone: Record<string, any> = { ...item };
  if (pendingSeenDelta > 0) {
    clone.impression_count = Number(clone.impression_count || 0) + pendingSeenDelta;
  }
  for (const clickSource of [pendingClicks, inFlightClicks]) {
    if (!clickSource) continue;
    for (const [ct, delta] of Object.entries(clickSource)) {
      if (delta && delta > 0) {
        const col = CLICK_TYPE_TO_COLUMN[ct as CanonicalClickType];
        if (col) {
          clone[col] = Number(clone[col] || 0) + delta;
        }
      }
    }
  }
  return clone as T;
}

/**
 * Reads pending in-memory / in-Redis impression buffer deltas for a list of ad IDs
 * so read endpoints (/api/campaigns, /myAds, /api/admin/campaigns) always reflect 100% real-time counts.
 */
export async function getPendingImpressionDeltas(
  adIds: string[],
  options: { includeL1?: boolean } = {}
): Promise<Record<string, number>> {
  const result: Record<string, number> = {};
  if (!adIds || adIds.length === 0) return result;

  // 1. Overlay L1 pending + in-flight seen counts unless caller already applied overlayPendingBufferedDeltas
  if (options.includeL1 !== false) {
    for (const id of adIds) {
      const l1Delta = (l1PendingSeen.get(id)?.delta || 0) + (l1InFlightSeen.get(id) || 0);
      if (l1Delta > 0) {
        result[id] = (result[id] || 0) + l1Delta;
      }
    }
  }

  // 2. Overlay Redis buffer counts if Redis is ready
  if (isRedisAvailable() && redisConnection) {
    try {
      const redisCounts = await redisConnection.hmget(REDIS_KEY_IMPRESSIONS, ...adIds);
      if (Array.isArray(redisCounts)) {
        for (let i = 0; i < adIds.length; i++) {
          const raw = redisCounts[i];
          if (raw) {
            const count = parseInt(raw, 10);
            if (!isNaN(count) && count > 0) {
              result[adIds[i]] = (result[adIds[i]] || 0) + count;
            }
          }
        }
      }
    } catch {}
  }

  return result;
}

/**
 * Reads pending in-memory / in-Redis CTA click deltas across all canonical click buffer hashes
 * so /myAds (/api/campaigns) displays 100% real-time CTA counts before the 1-minute flush cron runs.
 */
export async function getPendingClickDeltas(
  adIds: string[],
  options: { includeL1?: boolean } = {}
): Promise<Record<string, Partial<Record<CanonicalClickType, number>>>> {
  const result: Record<string, Partial<Record<CanonicalClickType, number>>> = {};
  if (!adIds || adIds.length === 0) return result;

  const addDelta = (adId: string, clickType: CanonicalClickType, delta: number) => {
    if (!delta || delta <= 0) return;
    if (!result[adId]) result[adId] = {};
    result[adId][clickType] = (result[adId][clickType] || 0) + delta;
  };

  // 1. Overlay L1 pending + in-flight clicks unless caller already applied overlayPendingBufferedDeltas
  if (options.includeL1 !== false) {
    for (const id of adIds) {
      for (const l1Clicks of [l1PendingClicks.get(id), l1InFlightClicks.get(id)]) {
        if (!l1Clicks) continue;
        for (const [ct, count] of Object.entries(l1Clicks)) {
          if (count && count > 0) {
            addDelta(id, ct as CanonicalClickType, count);
          }
        }
      }
    }
  }

  // 2. Overlay Redis click buffer hashes in a single pipeline round-trip (with hmget fallback)
  if (isRedisAvailable() && redisConnection) {
    try {
      const clickEntries = Object.entries(CLICK_BUFFER_REDIS_KEYS) as Array<[CanonicalClickType, string]>;
      let rowsByClickType: Array<Array<string | null> | null> = [];

      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        for (const [, hashKey] of clickEntries) {
          pipe.hmget(hashKey, ...adIds);
        }
        const pipeRes = (await pipe.exec()) as Array<[Error | null, Array<string | null>]> | null;
        if (Array.isArray(pipeRes)) {
          rowsByClickType = pipeRes.map(([err, vals]) => (!err && Array.isArray(vals) ? vals : null));
        }
      } else {
        rowsByClickType = await Promise.all(
          clickEntries.map(([, hashKey]) => redisConnection.hmget(hashKey, ...adIds).catch(() => null))
        );
      }

      for (let cIdx = 0; cIdx < clickEntries.length; cIdx++) {
        const [clickType] = clickEntries[cIdx];
        const values = rowsByClickType[cIdx];
        if (!Array.isArray(values)) continue;
        for (let i = 0; i < adIds.length; i++) {
          const raw = values[i];
          if (raw) {
            const count = parseInt(raw, 10);
            if (!isNaN(count) && count > 0) {
              addDelta(adIds[i], clickType, count);
            }
          }
        }
      }
    } catch {}
  }

  return result;
}

/**
 * Record an ad view asynchronously in Redis (Sub-millisecond latency).
 */
export async function bufferAdImpression(adId: string, count: number = 1): Promise<void> {
  if (count <= 0) return;
  try {
    if (isRedisAvailable()) {
      await redisConnection.hincrby(REDIS_KEY_IMPRESSIONS, adId, count);
      return;
    }
  } catch (e) {
    console.warn("⚠️ Redis impression buffer fallback to direct DB:", e);
  }

  // Fallback to direct DB update if Redis is unavailable
  try {
    const rpcOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", { p_ad_id: adId, p_count: count });
    if (rpcOut?.error) {
      const retryOut = await supabaseAdmin.rpc("increment_ad_impressions_bulk", { p_ad_id: adId, p_delta: count });
      if (retryOut?.error) {
        throw retryOut.error;
      }
    }
  } catch (_e) {
    const { data: currentAd } = await supabaseAdmin
      .from("addsactive")
      .select("impression_count")
      .eq("id", adId)
      .maybeSingle();
    if (currentAd) {
      await supabaseAdmin
        .from("addsactive")
        .update({ impression_count: Number(currentAd.impression_count || 0) + count })
        .eq("id", adId);
    }
  }
}

/**
 * Record an ad click asynchronously in Redis (with direct DB fallback when Redis is degraded/cooldown).
 */
export async function bufferAdClick(adId: string, clickType: CanonicalClickType): Promise<void> {
  const redisKey = CLICK_BUFFER_REDIS_KEYS[clickType];
  if (!redisKey) return;

  try {
    if (isRedisAvailable()) {
      await redisConnection.hincrby(redisKey, adId, 1);
      return;
    }
  } catch (e) {
    console.warn("⚠️ Redis click buffer fallback to direct DB:", e);
  }

  // Direct DB fallback when Redis is unavailable or in quota cooldown
  try {
    const { error: rpcErr } = await supabaseAdmin.rpc("increment_ad_clicks_bulk", {
      p_ad_id: adId,
      p_click_type: clickType,
      p_count: 1,
    });
    if (rpcErr) {
      const col = CLICK_TYPE_TO_COLUMN[clickType];
      if (col) {
        const { data: adRow } = await supabaseAdmin
          .from("addsactive")
          .select(`id, ${col}`)
          .eq("id", adId)
          .maybeSingle();
        if (adRow) {
          await supabaseAdmin
            .from("addsactive")
            .update({ [col]: Number((adRow as any)[col] || 0) + 1 })
            .eq("id", adId);
        }
      }
    }
  } catch (dbErr) {
    console.warn("⚠️ Direct DB click fallback notice:", dbErr);
  }
}

let l1HighlightFlushTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleHighlightRedisFlush(): void {
  if (l1HighlightFlushTimer) return;
  l1HighlightFlushTimer = setTimeout(() => {
    l1HighlightFlushTimer = null;
    flushHighlightImpressionsBufferToDB().catch(() => 0);
  }, 8000);
  if (typeof (l1HighlightFlushTimer as any).unref === "function") {
    (l1HighlightFlushTimer as any).unref();
  }
}

/**
 * Record a campaign-level highlight impression asynchronously in Redis (with direct DB fallback).
 */
export async function bufferHighlightImpression(highlightId: string, count: number = 1): Promise<void> {
  const cleanId = String(highlightId || "").trim();
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanId || safeCount <= 0) return;

  try {
    if (isRedisAvailable() && typeof (redisConnection as any).hincrby === "function") {
      const bufferedVal = await redisConnection.hincrby(REDIS_KEY_HIGHLIGHT_IMPRESSIONS, cleanId, safeCount);
      if (Number(bufferedVal) >= 50 && Number(bufferedVal) % 50 === 0) {
        await flushHighlightImpressionsBufferToDB().catch(() => 0);
      } else {
        scheduleHighlightRedisFlush();
      }
      return;
    }
  } catch (e) {
    console.warn("⚠️ Redis highlight impression buffer fallback to direct DB:", e);
  }

  l1InFlightHighlightImpressions.set(cleanId, (l1InFlightHighlightImpressions.get(cleanId) || 0) + safeCount);
  try {
    const { error: rpcErr } = await supabaseAdmin.rpc("increment_highlight_impressions_bulk", {
      p_highlight_id: cleanId,
      p_count: safeCount,
    });
    if (rpcErr) {
      for (const table of ["newsactive", "news"] as const) {
        const { data: row } = await supabaseAdmin
          .from(table)
          .select("id, impression_count")
          .eq("id", cleanId)
          .maybeSingle();
        if (row) {
          await supabaseAdmin
            .from(table)
            .update({ impression_count: Number((row as any).impression_count || 0) + safeCount })
            .eq("id", cleanId);
        }
      }
    }
  } catch {
    // Non-fatal fallback
  } finally {
    const rem = (l1InFlightHighlightImpressions.get(cleanId) || 0) - safeCount;
    if (rem <= 0) l1InFlightHighlightImpressions.delete(cleanId);
    else l1InFlightHighlightImpressions.set(cleanId, rem);
  }
}

/**
 * Reads un-flushed L1 + Redis highlight impression deltas for a list of highlight IDs.
 */
export async function getPendingHighlightImpressionDeltas(
  highlightIds: string[]
): Promise<Record<string, number>> {
  const cleanIds = Array.from(new Set((highlightIds || []).map((id) => String(id || "").trim()).filter(Boolean)));
  if (cleanIds.length === 0) return {};

  const result: Record<string, number> = {};
  for (const id of cleanIds) {
    const inFlight = l1InFlightHighlightImpressions.get(id) || 0;
    if (inFlight > 0) result[id] = inFlight;
  }

  if (isRedisAvailable() && redisConnection && typeof (redisConnection as any).hmget === "function") {
    try {
      const vals = await redisConnection.hmget(REDIS_KEY_HIGHLIGHT_IMPRESSIONS, ...cleanIds);
      if (Array.isArray(vals)) {
        for (let i = 0; i < cleanIds.length; i++) {
          const n = Math.floor(Number(vals[i]) || 0);
          if (n > 0) {
            result[cleanIds[i]] = (result[cleanIds[i]] || 0) + n;
          }
        }
      }
    } catch {}
  }

  return result;
}

/**
 * Overlays pending L1 + Redis impression, click, and fraud interception deltas onto a list
 * of campaign records and attaches canonical derived fields (`seen`, `total_clicks`, `ctr`,
 * `remaining_impressions`, `progress_percent`, `total_spend`, `effective_cpc`, `fraud_intercepted_count`)
 * so `/myads`, `/api/campaigns`, `/api/campaigns/details`, `/api/admin/campaigns`, and `/api/admin/ad-details`
 * display identical real-time counts with zero lag or flicker.
 */
export async function overlayPendingCampaignMetrics<T extends Record<string, any>>(
  items: T[],
  options: { includeFraud?: boolean; includeL1?: boolean; todayUtc?: string } = {}
): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0) return items;

  const adIds = Array.from(
    new Set(items.map((item) => (item && item.id ? String(item.id).trim() : "")).filter(Boolean))
  );
  const includeL1 = options.includeL1 !== false;
  const includeFraud = options.includeFraud !== false;
  const todayUtc = options.todayUtc || new Date().toISOString().slice(0, 10);

  const [pendingImps, pendingClicks, pendingFraud] = await Promise.all([
    adIds.length > 0 ? getPendingImpressionDeltas(adIds, { includeL1 }).catch(() => ({} as Record<string, number>)) : Promise.resolve({} as Record<string, number>),
    adIds.length > 0
      ? getPendingClickDeltas(adIds, { includeL1 }).catch(
          () => ({} as Record<string, Partial<Record<CanonicalClickType, number>>>)
        )
      : Promise.resolve({} as Record<string, Partial<Record<CanonicalClickType, number>>>),
    includeFraud && adIds.length > 0
      ? getPendingFraudInterceptedDeltas(adIds).catch(() => ({} as Record<string, number>))
      : Promise.resolve({} as Record<string, number>),
  ]);

  const clickCols = Object.values(CLICK_TYPE_TO_COLUMN);

  return items.map((item) => {
    if (!item || typeof item !== "object") return item;
    const adId = item.id ? String(item.id).trim() : "";
    const impDelta = adId ? Math.max(0, Number(pendingImps[adId] || 0)) : 0;
    const clickMap = adId ? pendingClicks[adId] : undefined;
    const fraudDelta = adId ? Math.max(0, Number(pendingFraud[adId] || 0)) : 0;

    const next: Record<string, any> = { ...item };

    const baseImp = Math.max(0, Number(next.impression_count ?? next.seen ?? 0));
    const liveImp = baseImp + impDelta;
    next.impression_count = liveImp;
    next.seen = liveImp;

    // Normalize stale daily_impression_count then overlay today's pending impression delta
    const isStaleResetDate =
      Boolean(next.last_reset_date) && String(next.last_reset_date).slice(0, 10) < todayUtc;
    const baseDailyImp = isStaleResetDate ? 0 : Math.max(0, Number(next.daily_impression_count || 0));
    next.daily_impression_count = baseDailyImp + impDelta;
    if (impDelta > 0) {
      next.last_reset_date = todayUtc;
    }

    if (clickMap) {
      for (const [ct, delta] of Object.entries(clickMap)) {
        if (delta && delta > 0) {
          const col = CLICK_TYPE_TO_COLUMN[ct as CanonicalClickType];
          if (col) {
            next[col] = Math.max(0, Number(next[col] || 0)) + delta;
          }
        }
      }
    }

    let totalClicks = 0;
    for (const col of clickCols) {
      totalClicks += Math.max(0, Number(next[col] || 0));
    }
    const targetImps = Math.max(0, Number(next.impressions || 0));
    const ctr = liveImp > 0 ? Number(((totalClicks / liveImp) * 100).toFixed(2)) : 0;
    const baseSpend = next.is_admin_post
      ? 0
      : Number((Math.max(0, Number(next.total_cost || 0)) + Math.max(0, Number(next.boosted_amount || 0))).toFixed(2));
    const effectiveCpc = !next.is_admin_post && totalClicks > 0 ? Number((baseSpend / totalClicks).toFixed(2)) : null;

    next.total_clicks = totalClicks;
    next.ctr = ctr;
    next.clicks_poll = Math.max(0, Number(next.clicks_poll || 0));
    if (Array.isArray(next.poll_options) || typeof next.poll_options === "string") {
      let opts: string[] = [];
      if (Array.isArray(next.poll_options)) {
        opts = next.poll_options.map((o: unknown) => String(o ?? "").trim()).filter(Boolean);
      } else if (typeof next.poll_options === "string" && next.poll_options.trim().startsWith("[")) {
        try {
          const parsed = JSON.parse(next.poll_options);
          if (Array.isArray(parsed)) opts = parsed.map((o: unknown) => String(o ?? "").trim()).filter(Boolean);
        } catch {}
      }
      next.poll_options = opts;
      if (opts.length >= 2) {
        let rawCounts: unknown[] = [];
        if (Array.isArray(next.poll_vote_counts)) {
          rawCounts = next.poll_vote_counts;
        } else if (typeof next.poll_vote_counts === "string" && next.poll_vote_counts.trim().startsWith("[")) {
          try {
            const parsedCounts = JSON.parse(next.poll_vote_counts);
            if (Array.isArray(parsedCounts)) rawCounts = parsedCounts;
          } catch {}
        }
        const normalizedCounts = opts.map((_, i) => Math.max(0, Math.floor(Number(rawCounts[i]) || 0)));
        const sumCounts = normalizedCounts.reduce((s, n) => s + n, 0);
        next.poll_vote_counts = normalizedCounts;
        next.poll_total_votes = Math.max(sumCounts, Math.max(0, Math.floor(Number(next.poll_total_votes) || 0)));
      } else {
        next.poll_vote_counts = [];
        next.poll_total_votes = 0;
      }
    }
    next.remaining_impressions = Math.max(0, targetImps - liveImp);
    next.progress_percent = targetImps > 0 ? Math.min(100, Math.round((liveImp / targetImps) * 100)) : 0;
    next.total_spend = baseSpend;
    next.effective_cpc = effectiveCpc;
    next.fraud_intercepted_count = Math.max(0, Number(next.fraud_intercepted_count || 0)) + fraudDelta;
    next._pendingMetricsOverlaid = true;

    return next as T;
  });
}

/**
 * Overlays pending L1 + Redis highlight impression deltas onto highlight items
 * and sets canonical `impression_count` and `views` aliases.
 */
export async function overlayPendingHighlightMetrics<T extends Record<string, any>>(
  items: T[]
): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0) return items;

  const hlIds = Array.from(
    new Set(items.map((item) => (item && item.id ? String(item.id).trim() : "")).filter(Boolean))
  );
  const pendingMap =
    hlIds.length > 0
      ? await getPendingHighlightImpressionDeltas(hlIds).catch(() => ({} as Record<string, number>))
      : ({} as Record<string, number>);

  return items.map((item) => {
    if (!item || typeof item !== "object") return item;
    const id = item.id ? String(item.id).trim() : "";
    const delta = id ? Math.max(0, Number(pendingMap[id] || 0)) : 0;
    const base = Math.max(0, Number(item.impression_count ?? 0), Number(item.views ?? 0));
    const live = base + delta;
    return {
      ...item,
      impression_count: live,
      views: live,
    } as T;
  });
}

/**
 * Aggregates global un-flushed L1 + Redis impression, per-channel click, and highlight impression totals
 * across all buffer hashes for `/api/admin/stats` real-time KPI parity.
 */
export async function getGlobalPendingMetricsTotals(): Promise<{
  pendingImpressions: number;
  pendingClicks: number;
  pendingClicksByType: Record<CanonicalClickType, number>;
  pendingHighlightImpressions: number;
}> {
  const pendingClicksByType: Record<CanonicalClickType, number> = {
    phone: 0,
    whatsapp: 0,
    website: 0,
    email: 0,
    product_cta: 0,
    ios: 0,
    android: 0,
    watch_now: 0,
    read_more: 0,
    poll: 0,
  };
  let pendingImpressions = 0;
  let pendingHighlightImpressions = 0;

  for (const batch of l1PendingSeen.values()) {
    if (batch.delta > 0) pendingImpressions += batch.delta;
  }
  for (const delta of l1InFlightSeen.values()) {
    if (delta > 0) pendingImpressions += delta;
  }
  for (const map of [l1PendingClicks, l1InFlightClicks]) {
    for (const perType of map.values()) {
      for (const [ct, count] of Object.entries(perType)) {
        if (count && count > 0 && ct in pendingClicksByType) {
          pendingClicksByType[ct as CanonicalClickType] += count;
        }
      }
    }
  }
  for (const delta of l1InFlightHighlightImpressions.values()) {
    if (delta > 0) pendingHighlightImpressions += delta;
  }

  if (isRedisAvailable() && redisConnection && typeof (redisConnection as any).hgetall === "function") {
    try {
      const clickEntries = Object.entries(CLICK_BUFFER_REDIS_KEYS) as Array<[CanonicalClickType, string]>;
      const [impHash, hlHash, ...clickHashes] = await Promise.all([
        redisConnection.hgetall(REDIS_KEY_IMPRESSIONS).catch(() => null),
        redisConnection.hgetall(REDIS_KEY_HIGHLIGHT_IMPRESSIONS).catch(() => null),
        ...clickEntries.map(([, hashKey]) => redisConnection.hgetall(hashKey).catch(() => null)),
      ]);

      if (impHash && typeof impHash === "object") {
        for (const raw of Object.values(impHash)) {
          const n = parseInt(String(raw), 10);
          if (!isNaN(n) && n > 0) pendingImpressions += n;
        }
      }
      if (hlHash && typeof hlHash === "object") {
        for (const raw of Object.values(hlHash)) {
          const n = parseInt(String(raw), 10);
          if (!isNaN(n) && n > 0) pendingHighlightImpressions += n;
        }
      }
      clickEntries.forEach(([ct], idx) => {
        const hash = clickHashes[idx];
        if (hash && typeof hash === "object") {
          for (const raw of Object.values(hash)) {
            const n = parseInt(String(raw), 10);
            if (!isNaN(n) && n > 0) pendingClicksByType[ct] += n;
          }
        }
      });
    } catch {}
  }

  const pendingClicks = Object.values(pendingClicksByType).reduce((sum, n) => sum + n, 0);
  return {
    pendingImpressions,
    pendingClicks,
    pendingClicksByType,
    pendingHighlightImpressions,
  };
}

/**
 * Drains any in-process coalesced L1 seen & click batches immediately (serverless-safe).
 */
export async function drainL1CoalescedBuffers(): Promise<void> {
  const seenIds = Array.from(l1PendingSeen.keys());
  if (seenIds.length > 0) {
    await Promise.all(seenIds.map((adId) => drainSeenBufferForAd(adId).catch(() => undefined)));
  }
  const clickIds = Array.from(l1PendingClicks.keys());
  if (clickIds.length > 0) {
    await Promise.all(clickIds.map((adId) => drainClickBufferForAd(adId).catch(() => {})));
  }
}

async function flushHighlightImpressionsBufferToDB(): Promise<number> {
  if (!isRedisAvailable() || !redisConnection || typeof (redisConnection as any).eval !== "function") {
    return 0;
  }
  const batchId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const processingKey = `${REDIS_KEY_HIGHLIGHT_IMPRESSIONS}:processing:${batchId}`;
  const luaRename = `
    local exists = redis.call('EXISTS', KEYS[1])
    if exists == 1 then
      redis.call('RENAME', KEYS[1], KEYS[2])
      return redis.call('HGETALL', KEYS[2])
    end
    return {}
  `;
  const luaRestore = `
    local inFlight = redis.call('HGETALL', KEYS[1])
    if #inFlight > 0 then
      for i = 1, #inFlight, 2 do
        redis.call('HINCRBY', KEYS[2], inFlight[i], tonumber(inFlight[i+1]))
      end
      redis.call('DEL', KEYS[1])
    end
    return true
  `;

  try {
    const rawPairs = (await (redisConnection as any).eval(
      luaRename,
      2,
      REDIS_KEY_HIGHLIGHT_IMPRESSIONS,
      processingKey
    )) as string[] | null;

    if (!Array.isArray(rawPairs) || rawPairs.length === 0) {
      return 0;
    }

    const updates: Array<{ highlightId: string; delta: number }> = [];
    for (let i = 0; i < rawPairs.length; i += 2) {
      const highlightId = String(rawPairs[i] || "").trim();
      const delta = parseInt(rawPairs[i + 1], 10);
      if (highlightId && !isNaN(delta) && delta > 0) {
        updates.push({ highlightId, delta });
        l1InFlightHighlightImpressions.set(
          highlightId,
          (l1InFlightHighlightImpressions.get(highlightId) || 0) + delta
        );
      }
    }

    if (updates.length === 0) {
      await redisConnection.del(processingKey).catch(() => {});
      return 0;
    }

    let flushed = 0;
    try {
      await Promise.all(
        updates.map(async ({ highlightId, delta }) => {
          const { error: rpcErr } = await supabaseAdmin.rpc("increment_highlight_impressions_bulk", {
            p_highlight_id: highlightId,
            p_count: delta,
          });
          if (rpcErr) {
            for (const table of ["newsactive", "news"] as const) {
              const { data: row } = await supabaseAdmin
                .from(table)
                .select("id, impression_count")
                .eq("id", highlightId)
                .maybeSingle();
              if (row) {
                await supabaseAdmin
                  .from(table)
                  .update({ impression_count: Number((row as any).impression_count || 0) + delta })
                  .eq("id", highlightId);
              }
            }
          }
          flushed += delta;
        })
      );
      await redisConnection.del(processingKey).catch(() => {});
      return flushed;
    } catch {
      await (redisConnection as any)
        .eval(luaRestore, 2, processingKey, REDIS_KEY_HIGHLIGHT_IMPRESSIONS)
        .catch(() => {});
      return 0;
    } finally {
      for (const { highlightId, delta } of updates) {
        const rem = (l1InFlightHighlightImpressions.get(highlightId) || 0) - delta;
        if (rem <= 0) l1InFlightHighlightImpressions.delete(highlightId);
        else l1InFlightHighlightImpressions.set(highlightId, rem);
      }
    }
  } catch {
    return 0;
  }
}

/**
 * Buffer poll vote counts in Redis (`buffer:ad_poll_votes` with field `<adId>:<optionIndex>`)
 * when Redis is ready (even on VERCEL === "1").
 */
export async function bufferAdPollVote(
  adId: string,
  optionIndex: number,
  count: number = 1
): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  const safeOpt = Math.floor(Number(optionIndex));
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanAdId || !Number.isInteger(safeOpt) || safeOpt < 0 || safeOpt >= 5 || safeCount <= 0) {
    return false;
  }
  try {
    if (isRedisAvailable() && typeof (redisConnection as any).hincrby === "function") {
      await redisConnection.hincrby(REDIS_KEY_POLL_VOTES, `${cleanAdId}:${safeOpt}`, safeCount);
      return true;
    }
  } catch (e) {
    console.warn("⚠️ Redis poll vote buffer fallback:", e);
  }
  return false;
}

/**
 * Buffer mutual_adds_count increments in Redis (`buffer:ad_mutual_adds`)
 * when Redis is ready (even on VERCEL === "1").
 */
export async function bufferAdMutualAdd(adId: string, count: number = 1): Promise<boolean> {
  const cleanAdId = String(adId || "").trim();
  const safeCount = Math.max(0, Math.floor(Number(count) || 0));
  if (!cleanAdId || safeCount <= 0) return false;
  try {
    if (isRedisAvailable() && typeof (redisConnection as any).hincrby === "function") {
      await redisConnection.hincrby(REDIS_KEY_MUTUAL_ADDS, cleanAdId, safeCount);
      return true;
    }
  } catch (e) {
    console.warn("⚠️ Redis mutual add buffer fallback:", e);
  }
  return false;
}

/**
 * Bulk Flush Worker: Flushes accumulated Redis impression & click counts to PostgreSQL safely.
 * Guarantees Zero Data Loss via Two-Phase In-Flight Archiving & Rollback.
 */
export async function flushImpressionBuffersToDB(): Promise<{ flushedImpressions: number; flushedClicks: number }> {
  const result = await runTwoPhaseImpressionAndClickFlush({
    drainL1: drainL1CoalescedBuffers,
    redisKeyImpressions: REDIS_KEY_IMPRESSIONS,
    clickBufferRedisKeys: CLICK_BUFFER_REDIS_KEYS,
    redisKeyPollVotes: REDIS_KEY_POLL_VOTES,
    redisKeyMutualAdds: REDIS_KEY_MUTUAL_ADDS,
  });
  await flushHighlightImpressionsBufferToDB().catch(() => 0);
  return result;
}
