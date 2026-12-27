import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { OptOutStatusType } from "./agentTypes";
import {
  BoundedMap,
  MAX_L1_ENTRIES,
  memoryAgentFlags,
  invalidateAgentCaches,
} from "./agentCache";

export const l1AgencyToggleHistory = new BoundedMap<string, number[]>(MAX_L1_ENTRIES);

export async function checkAgencyStatusChangeRateLimit(email: string): Promise<{
  allowed: boolean;
  cooldownMessage?: string;
}> {
  const cleanEmail = email.toLowerCase().trim();
  const now = Date.now();
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  const key = `agent:status_toggle_history:${cleanEmail}`;

  if (isRedisReady()) {
    try {
      await redisConnection.zremrangebyscore(key, 0, now - sevenDaysMs);
      const recentToggles = await redisConnection.zrangebyscore(key, now - sevenDaysMs, "+inf");
      if (recentToggles && recentToggles.length >= 2) {
        const oldestRecent = parseInt(recentToggles[0], 10);
        const msRemaining = Math.max(0, oldestRecent + sevenDaysMs - now);
        const hoursRemaining = Math.ceil(msRemaining / (60 * 60 * 1000));
        const daysRemaining = Math.floor(hoursRemaining / 24);
        const remHours = hoursRemaining % 24;
        const timeStr =
          daysRemaining > 0
            ? `${daysRemaining} day${daysRemaining > 1 ? "s" : ""} and ${remHours} hour${remHours !== 1 ? "s" : ""}`
            : `${hoursRemaining} hour${hoursRemaining !== 1 ? "s" : ""}`;
        return {
          allowed: false,
          cooldownMessage: `Rate limit reached: You can only opt out or become an agent at most twice a week (2 times per 7 days). Please wait ${timeStr} before changing your agency status again.`,
        };
      }
      return { allowed: true };
    } catch (err) {
      console.error("❌ Redis error in checkAgencyStatusChangeRateLimit (failing closed):", err);
      return {
        allowed: false,
        cooldownMessage: "Unable to verify agency status change limit right now. Please try again shortly.",
      };
    }
  } else {
    const memList = (l1AgencyToggleHistory.get(cleanEmail) || []).filter((t) => t > now - sevenDaysMs);
    l1AgencyToggleHistory.set(cleanEmail, memList);
    if (memList.length >= 2) {
      const oldestRecent = memList[0];
      const msRemaining = Math.max(0, oldestRecent + sevenDaysMs - now);
      const hoursRemaining = Math.ceil(msRemaining / (60 * 60 * 1000));
      return {
        allowed: false,
        cooldownMessage: `Rate limit reached: You can only opt out or become an agent at most twice a week (2 times per 7 days). Please wait ${hoursRemaining} hours before changing your agency status again.`,
      };
    }
  }
  return { allowed: true };
}

export async function recordAgencyStatusChange(email: string): Promise<void> {
  const cleanEmail = email.toLowerCase().trim();
  const now = Date.now();
  const key = `agent:status_toggle_history:${cleanEmail}`;
  if (isRedisReady()) {
    try {
      const uniqueMember = `${now}:${crypto.randomUUID()}`;
      await redisConnection.zadd(key, now, uniqueMember);
      await redisConnection.expire(key, 7 * 24 * 60 * 60 + 3600);
    } catch {}
  }
  const memList = (l1AgencyToggleHistory.get(cleanEmail) || []).filter((t) => t > now - 7 * 24 * 60 * 60 * 1000);
  memList.push(now);
  l1AgencyToggleHistory.set(cleanEmail, memList);
}

export function resolveOptOutFromDbRow(row: any): OptOutStatusType {
  const rawOpt = String(row?.opt_out_status || "").toLowerCase().trim();
  const rawStatus = String(row?.status || "").toLowerCase().trim();
  const reqBy = String(row?.opt_out_requested_by || "").toLowerCase().trim();
  if (row?.is_opted_out === true || rawStatus === "opted_out" || rawOpt === "accepted") return "accepted";
  if (rawOpt === "forced") return "forced";
  if (rawStatus === "req_remove" || rawOpt === "agent_requested" || (rawStatus === "opt_out_requested" && reqBy === "agent")) {
    return "agent_requested";
  }
  if (
    rawStatus === "req_unfollow" ||
    rawOpt === "requested" ||
    rawStatus === "opt_out_requested" ||
    rawStatus === "requested"
  ) {
    return "requested";
  }
  if (rawStatus === "rej_unfollow" || rawOpt === "rejected") return "rejected";
  return "none";
}

export function mapOptOutToDbStatus(
  optOut: OptOutStatusType,
  currentStatus?: string | null
): string {
  switch (optOut) {
    case "requested":
      return "req_unfollow";
    case "agent_requested":
      return "req_remove";
    case "rejected":
      return "rej_unfollow";
    case "accepted":
    case "forced":
      return "opted_out";
    default: {
      const cur = String(currentStatus || "").toLowerCase().trim();
      if (cur === "pending" || cur === "qualified" || cur === "active") {
        return cur;
      }
      return "pending";
    }
  }
}

export async function updateReferralOptOutInDb(
  filter: { refereeEmail: string; referrerEmail?: string },
  optOutStatus: OptOutStatusType,
  optOutRequestedAt: string | null,
  currentStatus?: string | null
): Promise<{ ok: boolean; error?: string }> {
  const dbStatus = mapOptOutToDbStatus(optOutStatus, currentStatus);
  const isOptedOut = optOutStatus === "accepted" || optOutStatus === "forced";
  const cleanReferee = filter.refereeEmail.toLowerCase().trim();
  const cleanReferrer = filter.referrerEmail ? filter.referrerEmail.toLowerCase().trim() : undefined;

  try {
    let q1 = supabaseAdmin
      .from("referrals")
      .update({
        status: dbStatus,
        opt_out_status: optOutStatus,
        opt_out_requested_at: optOutRequestedAt,
        is_opted_out: isOptedOut,
      })
      .eq("referee_email", cleanReferee);
    if (cleanReferrer) {
      q1 = q1.eq("referrer_email", cleanReferrer);
    }
    const { error } = await q1;
    if (error) {
      const errCode = String((error as any)?.code || "").toUpperCase();
      const errMsg = String(error.message || "").toLowerCase();
      const isMissingOptOutCol =
        errCode === "42703" ||
        errCode === "PGRST204" ||
        errMsg.includes("opt_out_status") ||
        errMsg.includes("opt_out_requested_at") ||
        errMsg.includes("is_opted_out");
      if (!isMissingOptOutCol) {
        console.error("❌ updateReferralOptOutInDb failed:", error);
        return { ok: false, error: error.message || "Failed to update referral status." };
      }
      let q2 = supabaseAdmin
        .from("referrals")
        .update({ status: dbStatus })
        .eq("referee_email", cleanReferee);
      if (cleanReferrer) {
        q2 = q2.eq("referrer_email", cleanReferrer);
      }
      const { error: fbErr } = await q2;
      if (fbErr) {
        console.error("❌ updateReferralOptOutInDb fallback failed:", fbErr);
        return { ok: false, error: fbErr.message || "Failed to update referral status." };
      }
    }
    return { ok: true };
  } catch (err: any) {
    console.error("❌ updateReferralOptOutInDb exception:", err);
    return { ok: false, error: err?.message || "Failed to update referral status." };
  }
}

export async function setAgentBan({
  email,
  banType,
  bannedUntil,
  reason,
}: {
  email: string;
  banType: "temp" | "perm" | "unban";
  bannedUntil?: string | null;
  reason?: string;
}): Promise<void> {
  const cleanEmail = email.toLowerCase().trim();

  if (banType === "unban") {
    memoryAgentFlags.set(cleanEmail, {
      isAgent: false,
      registeredAt: null,
      isBanned: false,
      bannedUntil: null,
      banReason: null,
    });
    if (isRedisReady()) {
      await redisConnection.del(`agent:ban:${cleanEmail}`).catch(() => {});
      await redisConnection
        .set(
          `agent:status:${cleanEmail}`,
          JSON.stringify({ isAgent: false, registeredAt: null, isBanned: false }),
          "EX",
          86400 * 365
        )
        .catch(() => {});
      await redisConnection.del(`agent:net_cache:${cleanEmail}`).catch(() => {});
    }
    try {
      const { error: unbanErr } = await supabaseAdmin
        .from("users")
        .update({
          agent_banned_until: null,
          agent_ban_reason: null,
          agent_banned_at: null,
        })
        .eq("email", cleanEmail);

      if (unbanErr && /agent_banned_at|column .* does not exist|PGRST204/i.test(String(unbanErr.message || unbanErr.code || ""))) {
        await supabaseAdmin
          .from("users")
          .update({
            agent_banned_until: null,
            agent_ban_reason: null,
          })
          .eq("email", cleanEmail);
      }

      await supabaseAdmin.from("notifications").insert({
        user_email: cleanEmail,
        title: "Agency Privileges Restored",
        message: "Your platform agency privileges have been reinstated. You are eligible to earn referral commissions again.",
      });
    } catch {}
    await invalidateAgentCaches([cleanEmail]);
    return;
  }

  const banPayload = {
    banned: true,
    bannedUntil: bannedUntil || (banType === "perm" ? "2099-12-31T23:59:59.000Z" : null),
    reason: reason || "Administrative sanction for agency policy violation or complaint",
    banType,
    bannedAt: new Date().toISOString(),
  };

  memoryAgentFlags.set(cleanEmail, {
    isAgent: false,
    registeredAt: null,
    isBanned: true,
    bannedUntil: banPayload.bannedUntil,
    banReason: banPayload.reason,
  });

  if (isRedisReady()) {
    await redisConnection
      .set(`agent:ban:${cleanEmail}`, JSON.stringify(banPayload), "EX", 86400 * 365)
      .catch(() => {});
    await redisConnection
      .set(
        `agent:status:${cleanEmail}`,
        JSON.stringify({
          isAgent: false,
          registeredAt: null,
          isBanned: true,
          bannedUntil: banPayload.bannedUntil,
          banReason: banPayload.reason,
        }),
        "EX",
        86400 * 365
      )
      .catch(() => {});
    await redisConnection.del(`agent:net_cache:${cleanEmail}`).catch(() => {});
  }

  try {
    const { error: banErr } = await supabaseAdmin
      .from("users")
      .update({
        is_agent: false,
        agent_registered_at: null,
        agent_banned_until: banPayload.bannedUntil,
        agent_ban_reason: banPayload.reason,
        agent_banned_at: banPayload.bannedAt,
      })
      .eq("email", cleanEmail);

    if (banErr && /agent_banned_at|column .* does not exist|PGRST204/i.test(String(banErr.message || banErr.code || ""))) {
      await supabaseAdmin
        .from("users")
        .update({
          is_agent: false,
          agent_registered_at: null,
          agent_banned_until: banPayload.bannedUntil,
          agent_ban_reason: banPayload.reason,
        })
        .eq("email", cleanEmail);
    }

    await supabaseAdmin.from("notifications").insert({
      user_email: cleanEmail,
      title: "Agency Privileges Restricted",
      message: `Your platform agency privileges have been ${banType === "perm" ? "permanently restricted" : "temporarily suspended"}. Reason: "${banPayload.reason}".`,
    });
  } catch {}

  await invalidateAgentCaches([cleanEmail]);
}
