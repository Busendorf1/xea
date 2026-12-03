import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { buildAgentNetworkResponse } from "./agentNetwork.ts";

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
  const enable = body?.enable !== false;
  const { data: existingUser } = await supabase
    .from("users")
    .select("id, referral_code, username, agent_banned_until, agent_ban_reason")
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

  let referralCode = existingUser.referral_code ? String(existingUser.referral_code).trim() : "";
  if (enable && !referralCode) {
    const base = String(existingUser.username || cleanEmail.split("@")[0] || "AG")
      .replace(/[^a-zA-Z0-9]/g, "")
      .toUpperCase()
      .slice(0, 6) || "AG";
    const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
    referralCode = `${base}${suffix}`;
  }

  const updatePayload: Record<string, unknown> = {
    is_agent: enable,
    ...(enable ? { agent_registered_at: new Date().toISOString() } : {}),
    ...(enable && referralCode && !existingUser.referral_code ? { referral_code: referralCode } : {}),
  };

  let { error: updErr } = await supabase
    .from("users")
    .update(updatePayload)
    .eq("id", existingUser.id);

  if (updErr && /agent_registered_at|column .* does not exist/i.test(String(updErr.message || ""))) {
    const fallbackPayload: Record<string, unknown> = {
      is_agent: enable,
      ...(enable && referralCode && !existingUser.referral_code ? { referral_code: referralCode } : {}),
    };
    const fallbackRes = await supabase
      .from("users")
      .update(fallbackPayload)
      .eq("id", existingUser.id);
    updErr = fallbackRes.error;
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
        .eq("referee_email", cleanEmail),
    ).catch(() => {});
  }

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
    await Promise.all([
      supabase
        .from("referrals")
        .update({ status: "opted_out", opt_out_status: "accepted", is_opted_out: true, opt_out_requested_at: nowIso })
        .eq("referrer_email", cleanEmail)
        .eq("referee_email", targetReferee),
      supabase.from("users").update({ referred_by: null }).eq("email", targetReferee),
    ]);
  } else if (optAction === "reject" && targetReferee) {
    await supabase
      .from("referrals")
      .update({ status: "rej_unfollow", opt_out_status: "rejected" })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee);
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
    await Promise.all([
      supabase
        .from("referrals")
        .update({ status: "opted_out", opt_out_status: "accepted", is_opted_out: true, opt_out_requested_at: nowIso })
        .eq("referee_email", cleanEmail),
      supabase.from("users").update({ referred_by: null }).eq("email", cleanEmail),
    ]);
  } else if (optAction === "referee_reject") {
    await supabase
      .from("referrals")
      .update({
        status: "qualified",
        opt_out_status: "none",
        opt_out_requested_by: null,
        opt_out_requested_at: null,
      })
      .eq("referee_email", cleanEmail);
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

  const network = await buildAgentNetworkResponse(supabase, cleanEmail);
  return jsonResponse({ ...network, success: true });
}
