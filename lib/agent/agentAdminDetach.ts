import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  memoryReferralEdges,
  invalidateAgentCaches,
} from "./agentCache";

export async function removeAgentFollower({
  agentEmail,
  refereeEmail,
  reason,
}: {
  agentEmail: string;
  refereeEmail: string;
  reason?: string;
}): Promise<{ success: boolean; error?: string }> {
  const cleanAgent = agentEmail.toLowerCase().trim();
  const cleanReferee = refereeEmail.toLowerCase().trim();

  try {
    await supabaseAdmin
      .from("referrals")
      .delete()
      .eq("referrer_email", cleanAgent)
      .eq("referee_email", cleanReferee);

    await supabaseAdmin
      .from("users")
      .update({ referred_by: null })
      .eq("email", cleanReferee)
      .eq("referred_by", cleanAgent);

    memoryReferralEdges.delete(cleanReferee);
    if (isRedisReady()) {
      await redisConnection
        .del(
          `agent:edge:${cleanReferee}`,
          `agent:upline_fast:${cleanReferee}`,
          `agent:net_cache:${cleanAgent}`,
          `agent:net_cache:${cleanReferee}`
        )
        .catch(() => {});
    }
    await invalidateAgentCaches([cleanAgent, cleanReferee]);

    try {
      await supabaseAdmin.from("notifications").insert([
        {
          user_email: cleanAgent,
          title: "Follower Detached from Agency",
          message: `Follower ${cleanReferee} has been detached from your agency network${reason ? ` (Reason: "${reason}")` : ""}.`,
        },
        {
          user_email: cleanReferee,
          title: "Agency Link Detached",
          message: `You have been detached from agent ${cleanAgent}. Your account is now direct with 0% upline commission deduction.`,
        },
      ]);
    } catch {}

    return { success: true };
  } catch (e: any) {
    return { success: false, error: e.message };
  }
}

export async function removeAllAgentFollowers({
  agentEmail,
  reason,
}: {
  agentEmail: string;
  reason?: string;
}): Promise<{ success: boolean; count: number; error?: string }> {
  const cleanAgent = agentEmail.toLowerCase().trim();
  const BATCH_SIZE = 5000;
  const MAX_BATCHES = 100;

  try {
    let totalRemoved = 0;
    const sampleAffected: string[] = [];

    for (let b = 0; b < MAX_BATCHES; b++) {
      const { data: refs } = await supabaseAdmin
        .from("referrals")
        .select("referee_email")
        .eq("referrer_email", cleanAgent)
        .limit(BATCH_SIZE);

      const batchEmails = Array.from(
        new Set(
          (refs || [])
            .map((r: any) => String(r?.referee_email || "").toLowerCase().trim())
            .filter(Boolean)
        )
      );
      if (batchEmails.length === 0) break;

      await Promise.all([
        supabaseAdmin
          .from("referrals")
          .delete()
          .eq("referrer_email", cleanAgent)
          .in("referee_email", batchEmails),
        supabaseAdmin
          .from("users")
          .update({ referred_by: null })
          .eq("referred_by", cleanAgent)
          .in("email", batchEmails),
      ]);

      for (const ref of batchEmails) {
        memoryReferralEdges.delete(ref);
      }

      if (isRedisReady()) {
        const keysToDelete = batchEmails.flatMap((em) => [
          `agent:edge:${em}`,
          `agent:upline_fast:${em}`,
          `agent:net_cache:${em}`,
        ]);
        for (let i = 0; i < keysToDelete.length; i += 500) {
          await redisConnection.del(...keysToDelete.slice(i, i + 500)).catch(() => {});
        }
      }

      if (sampleAffected.length < 500) {
        sampleAffected.push(...batchEmails.slice(0, 500 - sampleAffected.length));
      }
      totalRemoved += batchEmails.length;
      if (batchEmails.length < BATCH_SIZE) break;
    }

    if (isRedisReady()) {
      await redisConnection
        .del(`agent:net_cache:${cleanAgent}`, `agent:downline:${cleanAgent}`)
        .catch(() => {});
    }
    await invalidateAgentCaches([cleanAgent, ...sampleAffected]);

    try {
      await supabaseAdmin.from("notifications").insert({
        user_email: cleanAgent,
        title: "All Followers Detached",
        message: `All ${totalRemoved} downline followers have been detached from your agency network${reason ? ` (Reason: "${reason}")` : ""}.`,
      });
    } catch {}

    return { success: true, count: totalRemoved };
  } catch (e: any) {
    return { success: false, count: 0, error: e.message };
  }
}

export async function detachUplineAgent({
  refereeEmail,
  reason,
}: {
  refereeEmail: string;
  reason?: string;
}): Promise<{ success: boolean; uplineEmail?: string | null; error?: string }> {
  const cleanReferee = refereeEmail.toLowerCase().trim();

  try {
    const { data: refRow } = await supabaseAdmin
      .from("referrals")
      .select("referrer_email")
      .eq("referee_email", cleanReferee)
      .maybeSingle();

    const uplineEmail = refRow?.referrer_email?.toLowerCase().trim() || null;

    await supabaseAdmin
      .from("referrals")
      .delete()
      .eq("referee_email", cleanReferee);

    await supabaseAdmin
      .from("users")
      .update({ referred_by: null })
      .eq("email", cleanReferee);

    memoryReferralEdges.delete(cleanReferee);
    if (isRedisReady()) {
      const keys = [
        `agent:edge:${cleanReferee}`,
        `agent:upline_fast:${cleanReferee}`,
        `agent:net_cache:${cleanReferee}`,
      ];
      if (uplineEmail) keys.push(`agent:net_cache:${uplineEmail}`);
      await redisConnection.del(...keys).catch(() => {});
    }
    await invalidateAgentCaches([cleanReferee, uplineEmail]);

    return { success: true, uplineEmail };
  } catch (e: any) {
    return { success: false, error: e.message };
  }
}
