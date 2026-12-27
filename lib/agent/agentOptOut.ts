import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { OptOutStatusType, StoredReferralEdge } from "./agentTypes";
import {
  memoryAgentFlags,
  memoryReferralEdges,
  invalidateAgentCaches,
} from "./agentCache";
import { updateReferralOptOutInDb } from "./agentCore";
export {
  removeAgentFollower,
  removeAllAgentFollowers,
  detachUplineAgent,
} from "./agentAdminDetach";

/**
 * Handles both directions of permissioned Unfollow & Force Opt-Out:
 * - 'request': Follower asks Agent to unfollow
 * - 'accept' / 'reject': Agent accepts or rejects follower's unfollow request
 * - 'agent_request': Agent asks Follower for permission to remove them from Invites list
 * - 'referee_accept' / 'referee_reject': Follower accepts or rejects Agent's removal request
 * - 'force': Follower opts out immediately, removing both their upline referrer and their own invites
 */
export async function handleAgentOptOut({
  actorEmail,
  action,
  targetRefereeEmail,
}: {
  actorEmail: string;
  action:
    | "request"
    | "cancel_request"
    | "accept"
    | "reject"
    | "agent_request"
    | "agent_cancel"
    | "referee_accept"
    | "referee_reject"
    | "force";
  targetRefereeEmail?: string;
}): Promise<{
  success: boolean;
  message: string;
  error?: string;
  statusCode?: number;
  removedCount?: number;
  hasMore?: boolean;
}> {
  const cleanActor = actorEmail.toLowerCase().trim();
  const nowIso = new Date().toISOString();

  // 1. Follower requests or cancels unfollow request (O(1) single-row indexed lookup + update)
  if (action === "request" || action === "cancel_request") {
    const { data: upRow } = await supabaseAdmin
      .from("referrals")
      .select("*")
      .eq("referee_email", cleanActor)
      .maybeSingle();

    const memEdge = memoryReferralEdges.get(cleanActor);
    const agentEmail = (upRow?.referrer_email || memEdge?.referrerEmail || "").toLowerCase().trim();
    if (!agentEmail) {
      return { success: false, message: "", error: "No active referral connection found." };
    }

    const nextOptStatus: OptOutStatusType = action === "request" ? "requested" : "none";
    const nextOptTime = action === "request" ? nowIso : null;

    const updRes = await updateReferralOptOutInDb(
      { refereeEmail: cleanActor },
      nextOptStatus,
      nextOptTime,
      upRow?.status
    );
    if (!updRes.ok) {
      return { success: false, statusCode: 500, message: "", error: "Something went wrong, please try again." };
    }

    const edge: StoredReferralEdge = {
      referrerEmail: agentEmail,
      refereeEmail: cleanActor,
      commissionRate: Number(upRow?.commission_rate ?? memEdge?.commissionRate ?? 0.01),
      totalCommissionEarned: Number(upRow?.total_commission_earned ?? memEdge?.totalCommissionEarned ?? 0),
      optOutStatus: nextOptStatus,
      optOutRequestedAt: nextOptTime,
      createdAt: upRow?.created_at || memEdge?.createdAt || nowIso,
    };
    memoryReferralEdges.set(cleanActor, edge);
    if (isRedisReady()) {
      await redisConnection.set(`agent:edge:${cleanActor}`, JSON.stringify(edge), "EX", 86400 * 365).catch(() => {});
    }

    await invalidateAgentCaches([cleanActor, agentEmail]);
    return {
      success: true,
      message: action === "request" ? "Unfollow request sent." : "Request cancelled.",
    };
  }

  // 2. Agent requests or undoes removal request from Invites list (O(1) single-row indexed lookup + update)
  if (action === "agent_request" || action === "agent_cancel") {
    const cleanReferee = (targetRefereeEmail || "").toLowerCase().trim();
    if (!cleanReferee) {
      return { success: false, message: "", error: "Missing user." };
    }

    const { data: edgeRow } = await supabaseAdmin
      .from("referrals")
      .select("*")
      .eq("referrer_email", cleanActor)
      .eq("referee_email", cleanReferee)
      .maybeSingle();

    const memEdge = memoryReferralEdges.get(cleanReferee);
    if (!edgeRow && (!memEdge || memEdge.referrerEmail !== cleanActor)) {
      return { success: false, message: "", error: "User not found in your invites." };
    }

    const nextOptStatus: OptOutStatusType = action === "agent_request" ? "agent_requested" : "none";
    const nextOptTime = action === "agent_request" ? nowIso : null;

    const updRes = await updateReferralOptOutInDb(
      { refereeEmail: cleanReferee, referrerEmail: cleanActor },
      nextOptStatus,
      nextOptTime,
      edgeRow?.status
    );
    if (!updRes.ok) {
      return { success: false, statusCode: 500, message: "", error: "Something went wrong, please try again." };
    }

    const edge: StoredReferralEdge = {
      referrerEmail: cleanActor,
      refereeEmail: cleanReferee,
      commissionRate: Number(edgeRow?.commission_rate ?? memEdge?.commissionRate ?? 0.01),
      totalCommissionEarned: Number(edgeRow?.total_commission_earned ?? memEdge?.totalCommissionEarned ?? 0),
      optOutStatus: nextOptStatus,
      optOutRequestedAt: nextOptTime,
      createdAt: edgeRow?.created_at || memEdge?.createdAt || nowIso,
    };
    memoryReferralEdges.set(cleanReferee, edge);
    if (isRedisReady()) {
      await redisConnection.set(`agent:edge:${cleanReferee}`, JSON.stringify(edge), "EX", 86400 * 365).catch(() => {});
    }

    await invalidateAgentCaches([cleanActor, cleanReferee]);
    return {
      success: true,
      message: action === "agent_request" ? "Removal request sent." : "Removal request undone.",
    };
  }

  // 3. Follower accepts or rejects Agent's removal request (O(1) single-row indexed update)
  if (action === "referee_accept" || action === "referee_reject") {
    const { data: upRow } = await supabaseAdmin
      .from("referrals")
      .select("*")
      .eq("referee_email", cleanActor)
      .maybeSingle();

    const memEdge = memoryReferralEdges.get(cleanActor);
    const agentEmail = (upRow?.referrer_email || memEdge?.referrerEmail || "").toLowerCase().trim();
    if (!agentEmail) {
      return { success: false, message: "", error: "No active connection found." };
    }
    const currentOptOutStatus = String(
      upRow?.opt_out_status ?? memEdge?.optOutStatus ?? "none"
    ).toLowerCase().trim();
    if (currentOptOutStatus !== "agent_requested") {
      return {
        success: false,
        message: "",
        error: "No pending agent removal request exists to respond to.",
      };
    }

    if (action === "referee_accept") {
      const [optRes] = await Promise.all([
        updateReferralOptOutInDb({ refereeEmail: cleanActor }, "accepted", nowIso, upRow?.status),
        supabaseAdmin.from("users").update({ referred_by: null }).eq("email", cleanActor),
      ]);
      if (!optRes.ok) {
        return { success: false, statusCode: 500, message: "", error: "Something went wrong, please try again." };
      }

      const acceptedEdge: StoredReferralEdge = {
        referrerEmail: agentEmail,
        refereeEmail: cleanActor,
        commissionRate: Number(upRow?.commission_rate ?? memEdge?.commissionRate ?? 0.01),
        totalCommissionEarned: Number(upRow?.total_commission_earned ?? memEdge?.totalCommissionEarned ?? 0),
        optOutStatus: "accepted",
        optOutRequestedAt: nowIso,
        createdAt: upRow?.created_at || memEdge?.createdAt || nowIso,
      };
      memoryReferralEdges.set(cleanActor, acceptedEdge);
      if (isRedisReady()) {
        await Promise.all([
          redisConnection.set(`agent:edge:${cleanActor}`, JSON.stringify(acceptedEdge), "EX", 86400 * 365).catch(() => {}),
          redisConnection.srem(`agent:downline:${agentEmail}`, cleanActor).catch(() => {}),
        ]);
      }
      await invalidateAgentCaches([cleanActor, agentEmail]);
      return { success: true, message: "Unfollowed." };
    } else {
      const optRes = await updateReferralOptOutInDb(
        { refereeEmail: cleanActor },
        "none",
        null,
        upRow?.qualified_at ? "qualified" : upRow?.status
      );
      if (!optRes.ok) {
        return { success: false, statusCode: 500, message: "", error: "Something went wrong, please try again." };
      }

      const resetEdge: StoredReferralEdge = {
        referrerEmail: agentEmail,
        refereeEmail: cleanActor,
        commissionRate: Number(upRow?.commission_rate ?? memEdge?.commissionRate ?? 0.01),
        totalCommissionEarned: Number(upRow?.total_commission_earned ?? memEdge?.totalCommissionEarned ?? 0),
        optOutStatus: "none",
        optOutRequestedAt: null,
        createdAt: upRow?.created_at || memEdge?.createdAt || nowIso,
      };
      memoryReferralEdges.set(cleanActor, resetEdge);
      if (isRedisReady()) {
        await redisConnection.set(`agent:edge:${cleanActor}`, JSON.stringify(resetEdge), "EX", 86400 * 365).catch(() => {});
      }
      await invalidateAgentCaches([cleanActor, agentEmail]);
      return { success: true, message: "Request declined." };
    }
  }

  // 4. Agent accepts or rejects Follower's unfollow request (O(1) single-row indexed lookup + update)
  if (action === "accept" || action === "reject") {
    const cleanReferee = (targetRefereeEmail || "").toLowerCase().trim();
    if (!cleanReferee) {
      return { success: false, message: "", error: "Missing user." };
    }

    const { data: edgeRow } = await supabaseAdmin
      .from("referrals")
      .select("*")
      .eq("referrer_email", cleanActor)
      .eq("referee_email", cleanReferee)
      .maybeSingle();

    const memEdge = memoryReferralEdges.get(cleanReferee);
    if (!edgeRow && (!memEdge || memEdge.referrerEmail !== cleanActor)) {
      return { success: false, message: "", error: "User not in your invites." };
    }
    const currentOptOutStatus = String(
      edgeRow?.opt_out_status ?? memEdge?.optOutStatus ?? "none"
    ).toLowerCase().trim();
    if (currentOptOutStatus !== "requested") {
      return {
        success: false,
        message: "",
        error: "No pending follower unfollow request exists for this user.",
      };
    }

    if (action === "accept") {
      const [optRes] = await Promise.all([
        updateReferralOptOutInDb(
          { refereeEmail: cleanReferee, referrerEmail: cleanActor },
          "accepted",
          nowIso,
          edgeRow?.status
        ),
        supabaseAdmin.from("users").update({ referred_by: null }).eq("email", cleanReferee),
      ]);
      if (!optRes.ok) {
        return { success: false, statusCode: 500, message: "", error: "Something went wrong, please try again." };
      }

      const acceptedEdge: StoredReferralEdge = {
        referrerEmail: cleanActor,
        refereeEmail: cleanReferee,
        commissionRate: Number(edgeRow?.commission_rate ?? memEdge?.commissionRate ?? 0.01),
        totalCommissionEarned: Number(edgeRow?.total_commission_earned ?? memEdge?.totalCommissionEarned ?? 0),
        optOutStatus: "accepted",
        optOutRequestedAt: edgeRow?.opt_out_requested_at || memEdge?.optOutRequestedAt || nowIso,
        createdAt: edgeRow?.created_at || memEdge?.createdAt || nowIso,
      };
      memoryReferralEdges.set(cleanReferee, acceptedEdge);
      if (isRedisReady()) {
        await Promise.all([
          redisConnection.set(`agent:edge:${cleanReferee}`, JSON.stringify(acceptedEdge), "EX", 86400 * 365).catch(() => {}),
          redisConnection.srem(`agent:downline:${cleanActor}`, cleanReferee).catch(() => {}),
        ]);
      }

      await invalidateAgentCaches([cleanActor, cleanReferee]);
      return { success: true, message: "Unfollow accepted." };
    } else {
      const optRes = await updateReferralOptOutInDb(
        { refereeEmail: cleanReferee, referrerEmail: cleanActor },
        "rejected",
        edgeRow?.opt_out_requested_at || memEdge?.optOutRequestedAt || null,
        edgeRow?.status
      );
      if (!optRes.ok) {
        return { success: false, statusCode: 500, message: "", error: "Something went wrong, please try again." };
      }

      const rejectedEdge: StoredReferralEdge = {
        referrerEmail: cleanActor,
        refereeEmail: cleanReferee,
        commissionRate: Number(edgeRow?.commission_rate ?? memEdge?.commissionRate ?? 0.01),
        totalCommissionEarned: Number(edgeRow?.total_commission_earned ?? memEdge?.totalCommissionEarned ?? 0),
        optOutStatus: "rejected",
        optOutRequestedAt: edgeRow?.opt_out_requested_at || memEdge?.optOutRequestedAt || null,
        createdAt: edgeRow?.created_at || memEdge?.createdAt || nowIso,
      };
      memoryReferralEdges.set(cleanReferee, rejectedEdge);
      if (isRedisReady()) {
        await redisConnection
          .set(`agent:edge:${cleanReferee}`, JSON.stringify(rejectedEdge), "EX", 86400 * 365)
          .catch(() => {});
      }

      await invalidateAgentCaches([cleanActor, cleanReferee]);
      return { success: true, message: "Unfollow declined." };
    }
  }

  // 5. Force Opt-Out (from Following tab or /agent page): O(1) bulk indexed SQL updates (scales to 100M+ followers)
  if (action === "force") {
    const affectedEmails: (string | null)[] = [cleanActor];

    const { data: upRow, error: upRowErr } = await supabaseAdmin
      .from("referrals")
      .select("*")
      .eq("referee_email", cleanActor)
      .maybeSingle();
    if (upRowErr) {
      console.error(
        "❌ Failed to load upline referral during force opt-out:",
        upRowErr.message || upRowErr
      );
      return {
        success: false,
        statusCode: 500,
        message: "",
        error: "Something went wrong, please try again.",
      };
    }
    const uplineEmail = (upRow?.referrer_email || memoryReferralEdges.get(cleanActor)?.referrerEmail || "")
      .toLowerCase()
      .trim();

    if (uplineEmail) {
      affectedEmails.push(uplineEmail);
    }

    const [upRefSettled, userOptOutSettled] = await Promise.allSettled([
      supabaseAdmin
        .from("referrals")
        .update({
          status: "opted_out",
          opt_out_status: "forced",
          is_opted_out: true,
          opt_out_requested_at: nowIso,
        })
        .eq("referee_email", cleanActor),
      supabaseAdmin
        .from("users")
        .update({ is_agent: false, referred_by: null })
        .eq("email", cleanActor),
    ]);

    if (userOptOutSettled.status === "rejected") {
      const dbEx = userOptOutSettled.reason;
      console.error(
        "❌ Database exception during force opt-out:",
        dbEx instanceof Error ? dbEx.message : dbEx
      );
      await invalidateAgentCaches(affectedEmails);
      return {
        success: false,
        statusCode: 500,
        message: "",
        error: "Something went wrong, please try again.",
      };
    }

    const userOptOutRes = userOptOutSettled.value;
    if (userOptOutRes?.error) {
      console.error(
        "❌ Failed to persist force opt-out in database:",
        userOptOutRes.error.message || userOptOutRes.error
      );
      await invalidateAgentCaches(affectedEmails);
      return {
        success: false,
        statusCode: 500,
        message: "",
        error: "Something went wrong, please try again.",
      };
    }

    const upRefRes =
      upRefSettled.status === "fulfilled" ? upRefSettled.value : { error: upRefSettled.reason };

    // Bounded chunked SQL updates via remove_agent_followers_batch (safe at 500M+ scale without giant locks or unbounded UPDATE fallbacks)
    const clearedDownlineEmails: string[] = [];
    const BATCH_SIZE = 1000;
    const MAX_BATCHES = 10;
    let removedCount = 0;
    let referralsHasMore = false;
    let followersHasMore = false;
    let hadDownlineError = false;

    try {
      if (upRefRes?.error) {
        console.error(
          "❌ Failed to persist upline force opt-out in database:",
          upRefRes.error?.message || upRefRes.error
        );
        hadDownlineError = true;
      }

      if (!hadDownlineError) {
        for (let chunk = 0; chunk < MAX_BATCHES; chunk++) {
          const { data: refBatch, error: refSelErr } = await supabaseAdmin
            .from("referrals")
            .select("referee_email")
            .eq("referrer_email", cleanActor)
            .neq("status", "opted_out")
            .limit(BATCH_SIZE);

          if (refSelErr) {
            console.error(
              "❌ Bounded downline referrals lookup failed during force opt-out:",
              refSelErr.message || refSelErr
            );
            hadDownlineError = true;
            break;
          }
          if (!Array.isArray(refBatch) || refBatch.length === 0) break;

          const batchEmails = refBatch
            .map((r: any) => String(r?.referee_email || "").toLowerCase().trim())
            .filter(Boolean);
          if (batchEmails.length === 0) break;
          if (clearedDownlineEmails.length < 5000) {
            clearedDownlineEmails.push(...batchEmails.slice(0, 5000 - clearedDownlineEmails.length));
          }

          const { error: updErr } = await supabaseAdmin
            .from("referrals")
            .update({
              status: "opted_out",
              opt_out_status: "forced",
              is_opted_out: true,
              opt_out_requested_at: nowIso,
            })
            .eq("referrer_email", cleanActor)
            .in("referee_email", batchEmails);
          if (updErr) {
            console.error(
              "❌ Bounded downline referrals update failed during force opt-out:",
              updErr.message || updErr
            );
            hadDownlineError = true;
            break;
          }
          if (refBatch.length < BATCH_SIZE) break;
          if (chunk === MAX_BATCHES - 1) referralsHasMore = true;
        }
      }

      if (!hadDownlineError) {
        for (let chunk = 0; chunk < MAX_BATCHES; chunk++) {
          const { data: batchCleared, error: rpcErr } = await supabaseAdmin.rpc(
            "remove_agent_followers_batch",
            { p_agent_email: cleanActor, p_limit: BATCH_SIZE }
          );

          if (rpcErr) {
            console.error(
              "❌ remove_agent_followers_batch RPC failed during force opt-out:",
              rpcErr.message || rpcErr
            );
            hadDownlineError = true;
            break;
          }

          const isInvalidRaw =
            batchCleared === null ||
            batchCleared === undefined ||
            typeof batchCleared === "boolean" ||
            (typeof batchCleared === "string" && batchCleared.trim() === "");
          const clearedNum = isInvalidRaw ? NaN : Number(batchCleared);
          if (!Number.isFinite(clearedNum) || clearedNum < 0) {
            console.error(
              "❌ remove_agent_followers_batch returned invalid count during force opt-out:",
              batchCleared
            );
            hadDownlineError = true;
            break;
          }

          removedCount += Math.floor(clearedNum);
          if (clearedNum < BATCH_SIZE) break;
          if (chunk === MAX_BATCHES - 1) followersHasMore = true;
        }
      }
    } catch (downlineEx) {
      console.error(
        "❌ Exception during bounded force opt-out downline cleanup:",
        downlineEx instanceof Error ? downlineEx.message : downlineEx
      );
      hadDownlineError = true;
    }

    // Clear in-memory & Redis downline/upline state ONLY after primary users.update succeeded
    for (const refEmail of clearedDownlineEmails) {
      memoryReferralEdges.delete(refEmail);
    }
    const memEdgeSnapshot = Array.from(memoryReferralEdges.entries());
    for (const [k, v] of memEdgeSnapshot) {
      if (v.referrerEmail === cleanActor) {
        memoryReferralEdges.delete(k);
      }
    }
    let forcedUpEdge: StoredReferralEdge | null = null;
    if (uplineEmail) {
      forcedUpEdge = {
        referrerEmail: uplineEmail,
        refereeEmail: cleanActor,
        commissionRate: 0.01,
        totalCommissionEarned: Number(upRow?.total_commission_earned ?? 0),
        optOutStatus: "forced",
        optOutRequestedAt: nowIso,
        createdAt: upRow?.created_at || nowIso,
      };
      memoryReferralEdges.set(cleanActor, forcedUpEdge);
    }
    memoryAgentFlags.set(cleanActor, { isAgent: false, registeredAt: null });

    if (isRedisReady()) {
      try {
        if (clearedDownlineEmails.length > 0) {
          affectedEmails.push(...clearedDownlineEmails.slice(0, 500));
          const edgeKeys = clearedDownlineEmails.map((m) => `agent:edge:${m}`);
          for (let i = 0; i < edgeKeys.length; i += 250) {
            await Promise.all(
              edgeKeys.slice(i, i + 250).map((k) => redisConnection.del(k).catch(() => {}))
            );
          }
        }
        const redisOps: Promise<unknown>[] = [
          redisConnection.del(`agent:downline:${cleanActor}`).catch(() => {}),
          redisConnection
            .set(`agent:status:${cleanActor}`, JSON.stringify({ isAgent: false, registeredAt: null }), "EX", 86400 * 365)
            .catch(() => {}),
        ];
        if (uplineEmail && forcedUpEdge) {
          redisOps.push(
            redisConnection
              .set(`agent:edge:${cleanActor}`, JSON.stringify(forcedUpEdge), "EX", 86400 * 365)
              .catch(() => {}),
            redisConnection.srem(`agent:downline:${uplineEmail}`, cleanActor).catch(() => {})
          );
        }
        await Promise.all(redisOps);
      } catch {}
    }

    await invalidateAgentCaches(affectedEmails);
    await invalidateCachedProfile(cleanActor).catch(() => {});

    const hasMore = referralsHasMore || followersHasMore;
    // Note: full background drain cron worker for hasMore (has_more_downlines) is scheduled for Step 10.
    if (hadDownlineError) {
      return {
        success: false,
        statusCode: 500,
        message: "",
        error: "Something went wrong, please try again.",
        removedCount,
        hasMore,
      };
    }

    return {
      success: true,
      message: "Opted out.",
      removedCount,
      hasMore,
    };
  }

  return { success: false, message: "", error: "Invalid action." };
}
