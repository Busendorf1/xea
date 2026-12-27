import redisConnection, { isRedisReady } from "../../redis";
import supabaseAdmin from "../dbAdmin";

// ----------------------------------------------------
// ATOMIC REDIS LUA EARNING MULTI-DEVICE DEDUPLICATION
// ----------------------------------------------------

export async function atomicCheckAndAcquireEarnLock(
  email: string,
  adId: string,
  lockTtlSeconds = 15
): Promise<{ allowed: boolean; code: "OK" | "ALREADY_EARNED" | "CONCURRENT_CLAIM" }> {
  if (!isRedisReady()) return { allowed: true, code: "OK" };

  const emailLower = email.toLowerCase().trim();
  const earnLockKey = `lock:earn:${emailLower}:${adId}`;

  try {
    const acquired = await redisConnection.set(earnLockKey, "1", "EX", lockTtlSeconds, "NX");
    if (!acquired) {
      return { allowed: false, code: "CONCURRENT_CLAIM" };
    }
    return { allowed: true, code: "OK" };
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis atomicCheckAndAcquireEarnLock warning:", err.message || err);
    }
    return { allowed: true, code: "OK" };
  }
}

export async function releaseEarnLock(email: string, adId: string): Promise<void> {
  if (!isRedisReady()) return;
  const emailLower = email.toLowerCase().trim();
  const earnLockKey = `lock:earn:${emailLower}:${adId}`;
  try {
    await redisConnection.del(earnLockKey);
  } catch {}
}

export async function publishLiveBalanceUpdate(
  email: string,
  event: { delta: number; newBalance: number; clicks?: number; earnedAdId?: string }
): Promise<void> {
  if (!email) return;
  const emailLower = email.toLowerCase().trim();

  // Lightweight Redis Pub/Sub only — retired leaked supabaseAdmin.channel() server WebSocket (C-19)
  if (isRedisReady()) {
    try {
      await redisConnection.publish(
        `live:balance:${emailLower}`,
        JSON.stringify({
          type: "LIVE_BALANCE_UPDATE",
          email: emailLower,
          delta: event.delta,
          newBalance: event.newBalance,
          clicks: event.clicks,
          earnedAdId: event.earnedAdId,
          timestamp: Date.now(),
        })
      );
    } catch (err: any) {
      if (err?.message !== "Connection is closed.") {
        console.warn("⚠️ Redis publishLiveBalanceUpdate notice:", err.message || err);
      }
    }
  }
}

// ----------------------------------------------------
// TWO-TIER (L1 IN-MEMORY LRU + L2 REDIS) USER PROFILE CACHING
// ----------------------------------------------------

// Share a single L1 map across Next.js route bundles in the same Node process
// so post-mutation evictions/writes in /api/earn immediately apply to /api/sync and /api/profile.
const globalForProfileCache = globalThis as typeof globalThis & {
  __xeaL1ProfileCache?: Map<string, { data: any; expiresAt: number }>;
};
const l1ProfileCache =
  globalForProfileCache.__xeaL1ProfileCache ??
  (globalForProfileCache.__xeaL1ProfileCache = new Map<string, { data: any; expiresAt: number }>());
const MAX_L1_PROFILES = 5000;
// Keep L1 TTL short (5s) so separate container/serverless workers cannot serve stale balances for a minute.
const L1_PROFILE_TTL_MS = 5 * 1000;

function setL1Profile(emailLower: string, profile: any) {
  if (l1ProfileCache.size >= MAX_L1_PROFILES && !l1ProfileCache.has(emailLower)) {
    const firstKey = l1ProfileCache.keys().next().value;
    if (firstKey) l1ProfileCache.delete(firstKey);
  }
  l1ProfileCache.set(emailLower, {
    data: profile,
    expiresAt: Date.now() + L1_PROFILE_TTL_MS,
  });
}

export function getL1Profile<T = any>(emailLower: string): T | null {
  const entry = l1ProfileCache.get(emailLower);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    l1ProfileCache.delete(emailLower);
    return null;
  }
  const val = entry.data;
  return (val && typeof val === "object" && !Array.isArray(val) ? { ...val } : val) as T;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function getCachedProfile<T = any>(email: string): Promise<T | null> {
  if (!email) return null;
  const emailLower = email.toLowerCase().trim();

  // 1. Sub-millisecond L1 In-Memory hit (shallow-cloned so callers cannot mutate shared L1 state)
  const l1Hit = getL1Profile<T>(emailLower);
  if (l1Hit) return l1Hit;

  if (!isRedisReady()) return null;
  try {
    const data = await redisConnection.get(`user:profile:${emailLower}`);
    if (data) {
      const parsed = JSON.parse(data) as T;
      setL1Profile(emailLower, parsed);
      return (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? { ...(parsed as Record<string, unknown>) }
        : parsed) as T;
    }
    return null;
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis getCachedProfile notice:", err.message || err);
    }
    return null;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function setCachedProfile<T = any>(email: string, profile: T): Promise<void> {
  if (!email) return;
  const emailLower = email.toLowerCase().trim();
  setL1Profile(emailLower, profile);

  if (!isRedisReady()) return;
  try {
    const serialized = JSON.stringify(profile);
    const pipe = redisConnection.pipeline();
    pipe.set(`user:profile:${emailLower}`, serialized, "EX", 60);
    pipe.set(`profile:${emailLower}`, serialized, "EX", 60);
    await pipe.exec();
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis setCachedProfile notice:", err.message || err);
    }
  }
}

export async function incrementCachedProfileBalance(email: string, delta: number): Promise<void> {
  if (!email || !delta) return;
  const emailLower = email.toLowerCase().trim();

  const l1 = getL1Profile<any>(emailLower);
  if (l1) {
    const nextL1 = {
      ...l1,
      balance: Math.max(0, Math.round(((l1.balance || 0) + delta) * 100) / 100),
    };
    setL1Profile(emailLower, nextL1);
  }

  if (!isRedisReady()) return;
  try {
    const raw = await redisConnection.get(`user:profile:${emailLower}`);
    if (raw) {
      const profile = JSON.parse(raw);
      profile.balance = Math.max(0, Math.round(((profile.balance || 0) + delta) * 100) / 100);
      setL1Profile(emailLower, profile);
      const serialized = JSON.stringify(profile);
      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        pipe.set(`user:profile:${emailLower}`, serialized, "EX", 60);
        pipe.set(`profile:${emailLower}`, serialized, "EX", 60);
        await pipe.exec();
      } else {
        await Promise.all([
          redisConnection.set(`user:profile:${emailLower}`, serialized, "EX", 60),
          redisConnection.set(`profile:${emailLower}`, serialized, "EX", 60),
        ]);
      }
    } else {
      await redisConnection.del(`profile:${emailLower}`).catch(() => {});
    }
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis incrementCachedProfileBalance notice:", err.message || err);
    }
  }
}

export async function incrementCachedMutualCount(email: string): Promise<void> {
  if (!email) return;
  const emailLower = email.toLowerCase().trim();

  const l1 = getL1Profile<any>(emailLower);
  if (l1) {
    const nextL1 = {
      ...l1,
      mutual_count: Math.min(50, (l1.mutual_count || 0) + 1),
    };
    setL1Profile(emailLower, nextL1);
  }

  if (!isRedisReady()) return;
  try {
    const raw = await redisConnection.get(`user:profile:${emailLower}`);
    if (raw) {
      const profile = JSON.parse(raw);
      profile.mutual_count = Math.min(50, (profile.mutual_count || 0) + 1);
      setL1Profile(emailLower, profile);
      const serialized = JSON.stringify(profile);
      if (typeof (redisConnection as any).pipeline === "function") {
        const pipe = (redisConnection as any).pipeline();
        pipe.set(`user:profile:${emailLower}`, serialized, "EX", 60);
        pipe.set(`profile:${emailLower}`, serialized, "EX", 60);
        await pipe.exec();
      } else {
        await Promise.all([
          redisConnection.set(`user:profile:${emailLower}`, serialized, "EX", 60),
          redisConnection.set(`profile:${emailLower}`, serialized, "EX", 60),
        ]);
      }
    } else {
      await redisConnection.del(`profile:${emailLower}`).catch(() => {});
    }
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis incrementCachedMutualCount notice:", err.message || err);
    }
  }
}

export function evictL1ProfileCache(email: string): void {
  if (!email) return;
  l1ProfileCache.delete(email.toLowerCase().trim());
}

export async function incrementCachedMonetizationClicks(email: string, count: number = 1): Promise<number> {
  if (!email) return 0;
  const emailLower = email.toLowerCase().trim();

  if (!isRedisReady()) return 0;
  try {
    const liveKey = `user:live_clicks:v2:${emailLower}`;
    const exists = await redisConnection.exists(liveKey).catch(() => 0);
    let liveClicks = 0;
    let prevClicks = 0;
    if (!exists) {
      let base = 0;
      try {
        const { data: u } = await supabaseAdmin
          .from("users")
          .select("monetization_clicks")
          .eq("email", emailLower)
          .maybeSingle();
        base = Number(u?.monetization_clicks || 0);
      } catch {}
      prevClicks = base;
      liveClicks = base + count;
      await redisConnection.set(liveKey, String(liveClicks), "EX", 86400 * 30).catch(() => {});
    } else {
      liveClicks = await redisConnection.incrby(liveKey, count);
      prevClicks = Math.max(0, liveClicks - count);
      await redisConnection.expire(liveKey, 86400 * 30); // 30-day retention
    }

    const monetizationFlipped = prevClicks < 500 && liveClicks >= 500;
    const dels: Promise<unknown>[] = [
      redisConnection.del(`monetize:status:v2:${emailLower}`),
      redisConnection.del(`monetize:status:${emailLower}`),
    ];
    if (monetizationFlipped) {
      l1ProfileCache.delete(emailLower);
      dels.push(
        redisConnection.del(`user:profile:${emailLower}`),
        redisConnection.del(`profile:${emailLower}`)
      );
    } else {
      const l1 = getL1Profile<any>(emailLower);
      if (l1) {
        l1.monetization_clicks = liveClicks;
        setL1Profile(emailLower, l1);
      }
    }
    await Promise.all(dels);

    return liveClicks;
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis incrementCachedMonetizationClicks notice:", err.message || err);
    }
    return 0;
  }
}

export async function invalidateCachedProfile(email: string): Promise<void> {
  if (!email) return;
  const emailLower = email.toLowerCase().trim();
  const prevL1 = l1ProfileCache.get(emailLower)?.data;
  const prevUsername = prevL1?.username
    ? String(prevL1.username).toLowerCase().trim().replace(/^@/, "")
    : "";
  l1ProfileCache.delete(emailLower);

  if (!isRedisReady()) return;
  try {
    const keysToDelete = [
      `user:profile:${emailLower}`,
      `profile:${emailLower}`,
      `user:recipient:${emailLower}`,
      `user:recipient:email:${emailLower}`,
      `monetize:status:v2:${emailLower}`,
      `monetize:status:${emailLower}`,
      `statement:payments:${emailLower}`,
      `statement:withdrawals:${emailLower}`,
      `statement:all:${emailLower}`,
    ];
    if (prevUsername) {
      keysToDelete.push(`user:recipient:username:${prevUsername}`);
      keysToDelete.push(`user:recipient:${prevUsername}`);
    }
    await Promise.all(keysToDelete.map((k) => redisConnection.del(k)));
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis invalidateCachedProfile notice:", err.message || err);
    }
  }
}
