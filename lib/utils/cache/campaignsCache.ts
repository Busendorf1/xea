import redisConnection, { isRedisReady } from "../../redis";

// ----------------------------------------------------
// USER CAMPAIGNS & CAMPAIGN ANALYTICS CACHING
// ----------------------------------------------------

const MAX_L1_CAMPAIGNS = 5000;
const l1CampaignsCache = new Map<string, { data: any; expiresAt: number }>();

function setL1CampaignEntry(key: string, data: any, ttlMs: number) {
  if (l1CampaignsCache.size >= MAX_L1_CAMPAIGNS && !l1CampaignsCache.has(key)) {
    const oldest = l1CampaignsCache.keys().next().value;
    if (oldest) l1CampaignsCache.delete(oldest);
  }
  l1CampaignsCache.set(key, { data, expiresAt: Date.now() + ttlMs });
}

export async function getCachedUserCampaigns<T = Record<string, unknown>>(
  email: string
): Promise<T | null> {
  if (!email) return null;
  const emailLower = email.toLowerCase().trim();
  const l1 = l1CampaignsCache.get(`camp:${emailLower}`);
  if (l1 && Date.now() <= l1.expiresAt) return l1.data as T;

  if (!isRedisReady()) return null;
  try {
    const data = await redisConnection.get(`user:campaigns:${emailLower}`);
    if (data) {
      const parsed = JSON.parse(data) as T;
      setL1CampaignEntry(`camp:${emailLower}`, parsed, 30000);
      return parsed;
    }
    return null;
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis getCachedUserCampaigns notice:", err.message || err);
    }
    return null;
  }
}

export async function setCachedUserCampaigns<T = Record<string, unknown>>(
  email: string,
  campaigns: T
): Promise<void> {
  if (!email) return;
  const emailLower = email.toLowerCase().trim();
  setL1CampaignEntry(`camp:${emailLower}`, campaigns, 30000);

  if (!isRedisReady()) return;
  try {
    await redisConnection.set(
      `user:campaigns:${emailLower}`,
      JSON.stringify(campaigns),
      "EX",
      30
    );
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis setCachedUserCampaigns notice:", err.message || err);
    }
  }
}

export async function invalidateCachedUserCampaigns(email?: string): Promise<void> {
  if (email) {
    const emailLower = email.toLowerCase().trim();
    l1CampaignsCache.delete(`camp:${emailLower}`);
    l1CampaignsCache.delete(`analytics:${emailLower}`);
  } else {
    l1CampaignsCache.clear();
  }
  if (!isRedisReady()) return;
  try {
    if (email) {
      const emailLower = email.toLowerCase().trim();
      await Promise.all([
        redisConnection.del(`user:campaigns:${emailLower}`),
        redisConnection.del(`edge:campaigns:v1:${emailLower}`),
        redisConnection.del(`user:campaign_analytics:${emailLower}`),
      ]);
    }
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis invalidateCachedUserCampaigns notice:", err.message || err);
    }
  }
}

export async function getCachedUserCampaignAnalytics<T = Record<string, unknown>>(
  email: string
): Promise<T | null> {
  if (!email) return null;
  const emailLower = email.toLowerCase().trim();
  const l1 = l1CampaignsCache.get(`analytics:${emailLower}`);
  if (l1 && Date.now() <= l1.expiresAt) return l1.data as T;

  if (!isRedisReady()) return null;
  try {
    const data = await redisConnection.get(`user:campaign_analytics:${emailLower}`);
    if (data) {
      const parsed = JSON.parse(data) as T;
      setL1CampaignEntry(`analytics:${emailLower}`, parsed, 60000);
      return parsed;
    }
    return null;
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis getCachedUserCampaignAnalytics notice:", err.message || err);
    }
    return null;
  }
}

export async function setCachedUserCampaignAnalytics<T = Record<string, unknown>>(
  email: string,
  analytics: T
): Promise<void> {
  if (!email) return;
  const emailLower = email.toLowerCase().trim();
  setL1CampaignEntry(`analytics:${emailLower}`, analytics, 60000);

  if (!isRedisReady()) return;
  try {
    await redisConnection.set(
      `user:campaign_analytics:${emailLower}`,
      JSON.stringify(analytics),
      "EX",
      60
    );
  } catch (err: any) {
    if (err?.message !== "Connection is closed.") {
      console.warn("⚠️ Redis setCachedUserCampaignAnalytics notice:", err.message || err);
    }
  }
}
