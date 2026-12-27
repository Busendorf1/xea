import redisConnection, { isRedisReady } from "../redis";
import {
  getBufferRoutedAndLegacyKeys,
  REDIS_KEY_ATW_BUFFER,
  REDIS_KEY_USER_CLICK_PROGRESS,
} from "../impressions/constants";
import supabaseAdmin from "./dbAdmin";
import { invalidateCachedProfile } from "./cache";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";
import { clearMonetizationUnlockDedup } from "../notifications/milestoneNotifications";

const ACTIVITY_THROTTLE_TTL_SECONDS = 86400; // 24 Hours
const ACTIVITY_THROTTLE_MS = ACTIVITY_THROTTLE_TTL_SECONDS * 1000;

// L1 In-Memory 24-Hour Throttle Map (prevents DB write storms even if Redis is offline or over quota)
const l1ActivityTouchMap = new Map<string, number>();
const MAX_L1_ACTIVITY_ENTRIES = 10000;

function isL1ActivityTouched(emailLower: string): boolean {
  const exp = l1ActivityTouchMap.get(emailLower);
  if (!exp) return false;
  if (Date.now() < exp) return true;
  l1ActivityTouchMap.delete(emailLower);
  return false;
}

function markL1ActivityTouched(emailLower: string): void {
  if (l1ActivityTouchMap.size >= MAX_L1_ACTIVITY_ENTRIES) {
    const firstKey = l1ActivityTouchMap.keys().next().value;
    if (firstKey) l1ActivityTouchMap.delete(firstKey);
  }
  l1ActivityTouchMap.set(emailLower, Date.now() + ACTIVITY_THROTTLE_MS);
}

/**
 * 24-Hour Throttled Activity Writer & 30-Day Inactivity Check
 * 1. Checks if user was inactive for 30+ days (instant lazy evaluation).
 * 2. If active, writes last_active_at to PostgreSQL at most once every 24 hours via L1 Memory + L2 Redis deduplication.
 */
export async function touchUserActivity(
  email: string,
  userProfile?: {
    last_active_at?: string | null;
    monetized?: any;
    monetization_clicks?: any;
    is_affiliate?: unknown;
    is_career?: unknown;
    affiliate_role?: string | null;
  }
): Promise<{ daysInactive: number; isDeMonetized: boolean }> {
  if (!email) return { daysInactive: 0, isDeMonetized: false };

  const emailLower = email.toLowerCase().trim();
  const throttleKey = `active:touch:${emailLower}`;

  let daysInactive = 0;
  const isDeMonetized = false;

  try {
    // 1. Calculate days inactive if last_active_at is provided
    if (userProfile?.last_active_at) {
      const lastActiveMs = new Date(userProfile.last_active_at).getTime();
      const nowMs = Date.now();
      daysInactive = Math.max(0, Math.floor((nowMs - lastActiveMs) / (1000 * 60 * 60 * 24)));

      // 30-Day Inactivity Rule: If inactive >= 30 days and account was monetized or has progress clicks
      // Exempt Admin, Career, and Affiliate accounts completely from inactivity resets
      const isExempt = isExemptFromBarriersAndInactivity(emailLower, userProfile as any);
      const wasMonetized =
        userProfile.monetized === "yes" ||
        userProfile.monetized === "true" ||
        userProfile.monetized === true;
      const hadClicks = Number(userProfile.monetization_clicks || 0) > 0;

      if (!isExempt && daysInactive >= 30 && (wasMonetized || hadClicks)) {
        console.warn(` User ${emailLower} inactive for ${daysInactive} days. Revoking monetization & resetting clicks...`);
        const rpcRes = await supabaseAdmin.rpc("check_and_update_monetization_status", {
          user_email_param: emailLower,
        });
        const rpcData = rpcRes?.data as Record<string, unknown> | null | undefined;
        const rpcRejectedReset =
          Boolean(rpcRes?.error) ||
          (rpcData !== null &&
            rpcData !== undefined &&
            typeof rpcData === "object" &&
            "was_reset" in rpcData &&
            rpcData.was_reset === false);
        if (rpcRejectedReset) {
          markL1ActivityTouched(emailLower);
          return { daysInactive, isDeMonetized: false };
        }
        await invalidateCachedProfile(emailLower);
        await clearMonetizationUnlockDedup(emailLower).catch(() => {});
        if (isRedisReady()) {
          const epochKey = `user:progress_epoch:${emailLower}`;
          const resetAtKey = `user:progress_reset_at:${emailLower}`;
          const epochTtlSeconds = 86400 * 90;
          await Promise.allSettled([
            typeof (redisConnection as any).incr === "function"
              ? Promise.resolve((redisConnection as any).incr(epochKey))
                  .then(() =>
                    typeof (redisConnection as any).expire === "function"
                      ? (redisConnection as any).expire(epochKey, epochTtlSeconds).catch(() => {})
                      : undefined
                  )
                  .catch(() => {})
              : Promise.resolve(),
            typeof (redisConnection as any).set === "function"
              ? Promise.resolve(
                  redisConnection.set(resetAtKey, String(Date.now()), "EX", epochTtlSeconds)
                ).catch(() => {})
              : Promise.resolve(),
            redisConnection.del(`user:live_clicks:v2:${emailLower}`),
            redisConnection.del(`user:live_clicks:${emailLower}`),
            redisConnection.del(`user:live_atw_score:v2:${emailLower}`),
            redisConnection.del(`monetize:status:v2:${emailLower}`),
            redisConnection.del(`monetize:status:${emailLower}`),
            redisConnection.del(`monetize:inactivity_sync_cd:${emailLower}`),
            redisConnection.del(`monetize:db_sync_cd:${emailLower}`),
            typeof (redisConnection as any).hdel === "function"
              ? Promise.allSettled(
                  getBufferRoutedAndLegacyKeys(REDIS_KEY_ATW_BUFFER, emailLower).map((k) =>
                    (redisConnection as any).hdel(k, emailLower)
                  )
                )
              : Promise.resolve(),
            typeof (redisConnection as any).hdel === "function"
              ? Promise.allSettled(
                  getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, emailLower).map((k) =>
                    (redisConnection as any).hdel(k, emailLower)
                  )
                )
              : Promise.resolve(),
          ]);
        }
        markL1ActivityTouched(emailLower);
        return { daysInactive, isDeMonetized: true };
      }

      // If last_active_at in DB was already updated within the last 12 hours, mark L1 touched and skip DB write
      if (nowMs - lastActiveMs < 12 * 60 * 60 * 1000) {
        markL1ActivityTouched(emailLower);
        return { daysInactive, isDeMonetized: false };
      }
    }

    // 2. Fast L1 In-Memory 24-Hour Throttling Gate (0ms, zero Redis commands)
    if (isL1ActivityTouched(emailLower)) {
      return { daysInactive, isDeMonetized: false };
    }

    // 3. L2 Redis 24-Hour Throttling Gate (single atomic SET ... EX ... NX RTT)
    let acquiredThrottleLock = false;
    if (isRedisReady()) {
      try {
        const setRes = await redisConnection.set(throttleKey, "1", "EX", ACTIVITY_THROTTLE_TTL_SECONDS, "NX");
        acquiredThrottleLock = Boolean(setRes);
      } catch {
        acquiredThrottleLock = true;
      }
    } else {
      acquiredThrottleLock = true;
    }

    markL1ActivityTouched(emailLower);

    if (acquiredThrottleLock) {
      // Async touch in PostgreSQL (fire-and-forget, non-blocking)
      (async () => {
        try {
          await supabaseAdmin
            .from("users")
            .update({ last_active_at: new Date().toISOString() })
            .eq("email", emailLower);
          console.log(` Updated daily activity timestamp for: ${emailLower}`);
        } catch (err) {
          console.error(` Failed to update last_active_at for ${emailLower}:`, err);
        }
      })();
    }

    return { daysInactive, isDeMonetized };
  } catch (err) {
    console.error(" Error in touchUserActivity:", err);
    return { daysInactive: 0, isDeMonetized: false };
  }
}
