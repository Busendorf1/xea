import redisConnection, { isRedisReady } from "./redis";
import supabaseAdmin from "./utils/dbAdmin";
import crypto from "crypto";
import { getIpSubnetPrefix } from "./security/clientIp";
import { computeAtwTierDetails } from "./attentionTierEngine";
import { invalidateAgentCaches } from "./agent/agentCache";

const IP_REFERRAL_DAILY_LIMIT = 30; // Max 30 referral registrations per IP subnet / 24 hours
const IP_RATE_LIMIT_TTL_SECONDS = 86400; // 24 Hours
const VALID_REF_CODE_RE = /^[a-zA-Z0-9_.@-]{1,64}$/;

/**
 * Calculates ATW Tier Level from Clicks
 * NB: ATW is exclusively for wallet balance holding caps to ensure users maintain low balances.
 * Level 1: 500 Clicks (₦30,000 cap / ~$20 USD)
 * Level 2: 1,000 Clicks (₦60,000 cap / ~$40 USD)
 * Level 3: 1,500+ Clicks (₦90,000 cap / ~$60 USD)
 */
export function calculateAtwTier(
  clicks = 0,
  isAdmin = false,
  attentionWorthScore?: number | null,
  existingTier?: string | null
): {
  tier: string;
  level: number;
  holdingLimit: number;
  effectiveClicks: number;
  ratingBonusClicks: number;
} {
  const details = computeAtwTierDetails(
    clicks,
    existingTier,
    isAdmin,
    attentionWorthScore
  );

  return {
    tier: details.tierCode,
    level: details.level,
    holdingLimit: details.holdingCap,
    effectiveClicks: details.effectiveClicks,
    ratingBonusClicks: details.ratingBonusClicks,
  };
}

/**
 * Computes the canonical rate-limit bucket key for an IP address.
 * IPv6 addresses are normalized to their `/64` prefix; IPv4 (and IPv4-mapped IPv6)
 * addresses are normalized to their `/24` prefix.
 */
export function buildReferralIpRateLimitKey(ipAddress: string): string {
  const normalizedSubnet = getIpSubnetPrefix(ipAddress) || ipAddress.trim().toLowerCase();
  const ipHash = crypto.createHash("sha256").update(normalizedSubnet).digest("hex").slice(0, 16);
  return `rate:ref:ip:${ipHash}`;
}

/**
 * Checks and increments IP subnet registration rate limiter.
 * Enforces max 30 per day per IPv4 /24 or IPv6 /64 subnet in Redis.
 * Fails closed (`allowed: false, unavailable: true`) on Redis errors.
 */
export async function checkIpSubnetRateLimit(ipAddress: string): Promise<{
  allowed: boolean;
  currentCount: number;
  limit: number;
  unavailable?: boolean;
}> {
  if (!ipAddress || !ipAddress.trim()) {
    return { allowed: true, currentCount: 0, limit: IP_REFERRAL_DAILY_LIMIT };
  }

  // Fail closed when Redis is disconnected/quota-exceeded (safe proxy returns 0 instead of throwing)
  if (!isRedisReady()) {
    return {
      allowed: false,
      unavailable: true,
      currentCount: 0,
      limit: IP_REFERRAL_DAILY_LIMIT,
    };
  }

  try {
    const key = buildReferralIpRateLimitKey(ipAddress);

    const count = await redisConnection.incr(key);
    // Redis INCR always returns a positive integer (>= 1); 0/non-finite indicates offline fallback or failure
    if (typeof count !== "number" || !Number.isFinite(count) || count < 1) {
      return {
        allowed: false,
        unavailable: true,
        currentCount: 0,
        limit: IP_REFERRAL_DAILY_LIMIT,
      };
    }

    if (count === 1) {
      await redisConnection.expire(key, IP_RATE_LIMIT_TTL_SECONDS);
    }

    if (count > IP_REFERRAL_DAILY_LIMIT) {
      return { allowed: false, currentCount: count, limit: IP_REFERRAL_DAILY_LIMIT };
    }

    return { allowed: true, currentCount: count, limit: IP_REFERRAL_DAILY_LIMIT };
  } catch (err) {
    console.error("❌ Redis IP Rate Limit error in checkIpSubnetRateLimit:", err);
    return {
      allowed: false,
      unavailable: true,
      currentCount: 0,
      limit: IP_REFERRAL_DAILY_LIMIT,
    };
  }
}

/**
 * Registers an app install referral link with Anti-Fraud gates:
 * 1. IP Subnet Rate Limiting (30/day max per IPv4 /24 or IPv6 /64, fail-closed)
 * 2. Unique Device Hash (1 physical device = 1 credit)
 * 3. Self-referral protection
 */
export async function registerReferralInvite({
  referrerCode,
  refereeEmail,
  deviceHash,
  ipAddress,
}: {
  referrerCode: string;
  refereeEmail: string;
  deviceHash: string;
  ipAddress?: string;
}): Promise<{
  success: boolean;
  error?: string;
  referrerEmail?: string;
  statusCode?: number;
  unavailable?: boolean;
}> {
  try {
    if (
      typeof referrerCode !== "string" ||
      typeof refereeEmail !== "string" ||
      typeof deviceHash !== "string" ||
      !referrerCode.trim() ||
      !refereeEmail.trim() ||
      !deviceHash.trim()
    ) {
      return { success: false, error: "Missing required referral parameters.", statusCode: 400 };
    }

    const cleanReferee = refereeEmail.toLowerCase().trim();
    const rawCode = referrerCode.trim();
    if (!VALID_REF_CODE_RE.test(rawCode)) {
      return { success: false, error: "Invalid referral code.", statusCode: 400 };
    }
    const cleanCode = rawCode.toUpperCase();
    const cleanDeviceHash = deviceHash.trim().slice(0, 128);

    // 1. IP Subnet Throttling Check (Max 30 / day, fail-closed on Redis error)
    if (ipAddress) {
      const ipCheck = await checkIpSubnetRateLimit(ipAddress);
      if (ipCheck.unavailable) {
        return {
          success: false,
          unavailable: true,
          statusCode: 503,
          error: "Referral service is temporarily unavailable. Please try again shortly.",
        };
      }
      if (!ipCheck.allowed) {
        return {
          success: false,
          statusCode: 429,
          error: "Daily referral limit reached from this network. Please try again tomorrow.",
        };
      }
    }

    // 2. Resolve referrer by code (check agent_banned_until; retry without only on missing-column 42703/PGRST204)
    let referrerUser: any = null;
    let refErr: any = null;
    const primaryRefRes = await supabaseAdmin
      .from("users")
      .select("email, id, agent_banned_until")
      .eq("referral_code", cleanCode)
      .maybeSingle();
    if (
      primaryRefRes.error &&
      (String(primaryRefRes.error.code || "") === "42703" ||
        String(primaryRefRes.error.code || "") === "PGRST204")
    ) {
      const fbRefRes = await supabaseAdmin
        .from("users")
        .select("email, id")
        .eq("referral_code", cleanCode)
        .maybeSingle();
      referrerUser = fbRefRes.data;
      refErr = fbRefRes.error;
    } else {
      referrerUser = primaryRefRes.data;
      refErr = primaryRefRes.error;
    }

    if (refErr) {
      console.error("❌ Failed to resolve referral code:", refErr);
      return { success: false, error: "Something went wrong, please try again.", statusCode: 500 };
    }

    if (!referrerUser) {
      return { success: false, error: "Invalid referral code.", statusCode: 400 };
    }

    if (referrerUser.agent_banned_until) {
      const banMs = new Date(referrerUser.agent_banned_until).getTime();
      if (Number.isFinite(banMs) && banMs > Date.now()) {
        return { success: false, error: "This referral link is currently unavailable.", statusCode: 400 };
      }
    }

    const referrerEmail = referrerUser.email.toLowerCase().trim();

    // 3. Block self-referrals
    if (referrerEmail === cleanReferee) {
      return { success: false, error: "You cannot refer your own account.", statusCode: 400 };
    }

    // 3b. Block circular referrals (A <-> B)
    const { data: reverseEdge, error: reverseErr } = await supabaseAdmin
      .from("referrals")
      .select("id")
      .eq("referrer_email", cleanReferee)
      .eq("referee_email", referrerEmail)
      .maybeSingle();
    if (reverseErr) {
      console.error("❌ Failed to check reverse referral edge:", reverseErr);
      return { success: false, error: "Something went wrong, please try again.", statusCode: 503, unavailable: true };
    }
    if (reverseEdge) {
      return { success: false, error: "Circular referrals are not permitted.", statusCode: 400 };
    }

    // 3c. Initialize commission_rate based on whether referee is already an agent
    let initialRate = 0.01;
    const { data: refereeRow } = await supabaseAdmin
      .from("users")
      .select("is_agent")
      .eq("email", cleanReferee)
      .maybeSingle();
    if (refereeRow?.is_agent) {
      initialRate = 0.02;
    }

    // 4. Insert into referrals table with unique device_hash constraint
    let { error: insertErr } = await supabaseAdmin.from("referrals").insert({
      referrer_email: referrerEmail,
      referee_email: cleanReferee,
      device_hash: cleanDeviceHash,
      ip_address: ipAddress || null,
      status: "pending",
      interactions_count: 0,
      commission_rate: initialRate,
    });
    if (
      insertErr &&
      (String(insertErr.code || "") === "42703" || String(insertErr.code || "") === "PGRST204")
    ) {
      const fbIns = await supabaseAdmin.from("referrals").insert({
        referrer_email: referrerEmail,
        referee_email: cleanReferee,
        device_hash: cleanDeviceHash,
        ip_address: ipAddress || null,
        status: "pending",
        interactions_count: 0,
      });
      insertErr = fbIns.error;
    }

    if (insertErr) {
      if (insertErr.code === "23505") {
        // Unique violation (device_hash or referee_email already used)
        return {
          success: false,
          statusCode: 409,
          error: "This device or account has already been registered with a referral.",
        };
      }
      console.error("❌ Failed to insert referral invite:", insertErr);
      return {
        success: false,
        statusCode: 500,
        error: "Failed to link referral. Please try again.",
      };
    }

    // 5. Update user's referred_by column strictly if currently unassigned (prevent referral hijacking)
    const { error: userUpdErr } = await supabaseAdmin
      .from("users")
      .update({ referred_by: referrerEmail })
      .eq("email", cleanReferee)
      .is("referred_by", null);
    if (userUpdErr) {
      console.error("❌ Failed to update users.referred_by in registerReferralInvite:", userUpdErr);
      try {
        const refTable: any = supabaseAdmin.from("referrals");
        if (typeof refTable?.delete === "function") {
          await refTable
            .delete()
            .eq("referee_email", cleanReferee)
            .eq("referrer_email", referrerEmail)
            .eq("device_hash", cleanDeviceHash);
        }
      } catch (rollbackErr) {
        console.error("❌ Failed to rollback orphaned referral row:", rollbackErr);
      }
      await invalidateAgentCaches([cleanReferee, referrerEmail]).catch(() => {});
      return {
        success: false,
        statusCode: 500,
        error: "Failed to finalize referral link. Please try again.",
      };
    }

    await invalidateAgentCaches([cleanReferee, referrerEmail]).catch(() => {});

    return { success: true, referrerEmail };
  } catch (err: any) {
    console.error("❌ Unexpected error in registerReferralInvite:", err);
    return {
      success: false,
      statusCode: 500,
      error: "Something went wrong, please try again.",
    };
  }
}
