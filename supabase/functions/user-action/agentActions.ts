import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { checkEdgeRateLimit, delEdgeRedisKeys } from "../_shared/rateLimit.ts";
import { buildAgentNetworkResponse } from "./agentNetwork.ts";

function generateEdgeAgentCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let acc = BigInt(0);
  for (const b of bytes) {
    acc = (acc << BigInt(8)) | BigInt(b);
  }
  return `PA${acc.toString(36).toUpperCase().padStart(10, "0").slice(0, 10)}`;
}

async function invalidateAgentCachesEdge(cleanEmail: string, referralCode?: string | null) {
  const keys = [
    `agent:status:${cleanEmail}`,
    `agent:net_cache:${cleanEmail}`,
    `agent:inv_gate:${cleanEmail}`,
    `user:profile:${cleanEmail}`,
  ];
  if (referralCode) {
    keys.push(`agent:code:${String(referralCode).trim().toUpperCase()}`);
  }
  await delEdgeRedisKeys(keys);
}

export async function handleAgentNetwork(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const cursor = typeof body?.cursor === "string" ? body.cursor.trim() : null;
  const limit = Number(body?.limit) || 50;
  const payload = await buildAgentNetworkResponse(supabase, cleanEmail, { cursor, limit });
  if (payload.error) {
    return errorResponse(String(payload.error), 404);
  }
  return jsonResponse(payload);
}

export async function handleAgentRegister(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const rl = await checkEdgeRateLimit(`agent_reg:${cleanEmail}`, 20, 60);
  if (!rl.allowed) {
    return errorResponse("Too many requests. Please wait a moment.", 429, {
      retryAfter: rl.retryAfter,
    });
  }

  const enable = body?.enable !== false;
  const { data: existingUser } = await supabase
    .from("users")
    .select("id, is_agent, referral_code, username, agent_banned_until, agent_ban_reason")
    .eq("email", cleanEmail)
    .maybeSingle();

  if (!existingUser) {
    return errorResponse("User profile not found.", 404);
  }

  if (enable && existingUser.agent_banned_until) {
    const banUntilMs = new Date(String(existingUser.agent_banned_until)).getTime();
    if (!Number.isNaN(banUntilMs) && banUntilMs > Date.now()) {
      return errorResponse(
        `Agency privileges are currently suspended until ${new Date(banUntilMs).toLocaleDateString()}.`,
        403,
      );
    }
  }

  const existingCode = existingUser.referral_code ? String(existingUser.referral_code).trim() : "";
  if (enable && existingUser.is_agent && existingCode) {
    const network = await buildAgentNetworkResponse(supabase, cleanEmail);
    return jsonResponse({ ...network, success: true, isAgent: true, alreadyAgent: true });
  }

  let referralCode = existingCode;
  let updErr: { message?: string; code?: string } | null = null;
  const maxAttempts = !existingCode && enable ? 3 : 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (enable && !existingCode) {
      referralCode = generateEdgeAgentCode();
    }

    const updatePayload: Record<string, unknown> = {
      is_agent: enable,
      ...(enable ? { agent_registered_at: new Date().toISOString() } : {}),
      ...(enable && referralCode && !existingCode ? { referral_code: referralCode } : {}),
    };

    const res = await supabase
      .from("users")
      .update(updatePayload)
      .eq("id", existingUser.id);
    updErr = res.error;

    if (updErr && /agent_registered_at|column .* does not exist/i.test(String(updErr.message || ""))) {
      const fallbackPayload: Record<string, unknown> = {
        is_agent: enable,
        ...(enable && referralCode && !existingCode ? { referral_code: referralCode } : {}),
      };
      const fallbackRes = await supabase
        .from("users")
        .update(fallbackPayload)
        .eq("id", existingUser.id);
      updErr = fallbackRes.error;
    }

    const isUniqueCollision =
      updErr &&
      (String(updErr.code || "") === "23505" ||
        /duplicate key|unique constraint/i.test(String(updErr.message || "")));
    if (!isUniqueCollision) break;
  }

  if (updErr) {
    console.error("agentActions update error:", updErr.message || updErr);
    return errorResponse("Something went wrong, please try again.", 500);
  }

  if (enable) {
    await Promise.resolve(
      supabase
        .from("referrals")
        .update({ commission_rate: 0.02 })
        .eq("referee_email", cleanEmail)
        .eq("is_opted_out", false)
        .neq("status", "opted_out"),
    ).catch(() => {});
  }

  await invalidateAgentCachesEdge(cleanEmail, referralCode || existingCode);
  const network = await buildAgentNetworkResponse(supabase, cleanEmail);
  return jsonResponse({ ...network, success: true, isAgent: enable });
}

export async function handleAgentOptOut(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const optAction = String(body?.optOutAction || body?.optAction || body?.subAction || "request")
    .toLowerCase()
    .trim();
  const rl = await checkEdgeRateLimit(
    `agent_opt:${optAction}:${cleanEmail}`,
    optAction === "force" ? 5 : 20,
    optAction === "force" ? 300 : 60,
  );
  if (!rl.allowed) {
    return errorResponse("Too many requests. Please wait a moment.", 429, {
      retryAfter: rl.retryAfter,
    });
  }

  const targetReferee = String(body?.refereeEmail || body?.refereeKey || "").toLowerCase().trim();
  const nowIso = new Date().toISOString();

  if (optAction === "request") {
    await supabase
      .from("referrals")
      .update({
        status: "req_unfollow",
        opt_out_status: "requested",
        opt_out_requested_by: "referee",
        opt_out_requested_at: nowIso,
      })
      .eq("referee_email", cleanEmail);
  } else if (optAction === "cancel" || optAction === "cancel_request") {
    await supabase
      .from("referrals")
      .update({
        status: "qualified",
        opt_out_status: "none",
        opt_out_requested_by: null,
        opt_out_requested_at: null,
      })
      .eq("referee_email", cleanEmail);
  } else if ((optAction === "approve" || optAction === "accept") && targetReferee) {
    // Ownership + state-transition check: only approve when referee actually requested opt-out
    const { data: updatedRef, error: refUpdErr } = await supabase
      .from("referrals")
      .update({
        status: "opted_out",
        opt_out_status: "accepted",
        is_opted_out: true,
        opt_out_requested_at: nowIso,
      })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .eq("opt_out_status", "requested")
      .select("id")
      .maybeSingle();

    if (refUpdErr || !updatedRef) {
      return errorResponse("No pending referee opt-out request found or unauthorized.", 403);
    }

    await supabase.from("users").update({ referred_by: null }).eq("email", targetReferee);
  } else if (optAction === "reject" && targetReferee) {
    const { data: rejRef, error: rejErr } = await supabase
      .from("referrals")
      .update({ status: "rej_unfollow", opt_out_status: "rejected" })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .eq("opt_out_status", "requested")
      .select("id")
      .maybeSingle();
    if (rejErr || !rejRef) {
      return errorResponse("No pending referee opt-out request found or unauthorized.", 403);
    }
  } else if (optAction === "agent_request" && targetReferee) {
    await supabase
      .from("referrals")
      .update({
        status: "req_remove",
        opt_out_status: "agent_requested",
        opt_out_requested_by: "agent",
        opt_out_requested_at: nowIso,
      })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee);
  } else if (optAction === "agent_cancel" && targetReferee) {
    await supabase
      .from("referrals")
      .update({
        status: "qualified",
        opt_out_status: "none",
        opt_out_requested_by: null,
        opt_out_requested_at: null,
      })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee);
  } else if (optAction === "agent_approve" || optAction === "referee_accept") {
    // Only allow referee to accept when the agent has actually initiated an agent_requested removal
    const { data: acceptedRef, error: accErr } = await supabase
      .from("referrals")
      .update({ status: "opted_out", opt_out_status: "accepted", is_opted_out: true, opt_out_requested_at: nowIso })
      .eq("referee_email", cleanEmail)
      .eq("opt_out_status", "agent_requested")
      .select("id")
      .maybeSingle();
    if (accErr || !acceptedRef) {
      return errorResponse("No pending agent removal request found.", 403);
    }
    await supabase.from("users").update({ referred_by: null }).eq("email", cleanEmail);
  } else if (optAction === "referee_reject") {
    const { data: refRej, error: refRejErr } = await supabase
      .from("referrals")
      .update({
        status: "qualified",
        opt_out_status: "none",
        opt_out_requested_by: null,
        opt_out_requested_at: null,
      })
      .eq("referee_email", cleanEmail)
      .eq("opt_out_status", "agent_requested")
      .select("id")
      .maybeSingle();
    if (refRejErr || !refRej) {
      return errorResponse("No pending agent removal request found.", 403);
    }
  } else if (optAction === "force") {
    await Promise.all([
      supabase
        .from("referrals")
        .update({ status: "opted_out", opt_out_status: "forced", is_opted_out: true, opt_out_requested_at: nowIso })
        .eq("referee_email", cleanEmail),
      supabase
        .from("referrals")
        .update({ status: "opted_out", opt_out_status: "forced", is_opted_out: true, opt_out_requested_at: nowIso })
        .eq("referrer_email", cleanEmail)
        .neq("status", "opted_out"),
      supabase.from("users").update({ is_agent: false, referred_by: null }).eq("email", cleanEmail),
      supabase.from("users").update({ referred_by: null }).eq("referred_by", cleanEmail),
    ]);
  }

  await invalidateAgentCachesEdge(cleanEmail);
  if (targetReferee) {
    await invalidateAgentCachesEdge(targetReferee);
  }
  const network = await buildAgentNetworkResponse(supabase, cleanEmail);
  return jsonResponse({ ...network, success: true });
}
