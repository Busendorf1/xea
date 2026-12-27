import { errorResponse, jsonResponse } from "../_shared/cors.ts";
import { decryptSensitiveFieldEdge, isEncryptedFieldValueEdge } from "../_shared/crypto.ts";
import { checkEdgeRateLimit, delEdgeRedisKeys, upstashPipeline } from "../_shared/rateLimit.ts";
import { buildAgentNetworkResponse } from "./agentNetwork.ts";

const FORCE_OPT_OUT_BATCH_SIZE = 1000;
const FORCE_OPT_OUT_MAX_BATCHES = 10;
const MAX_EDGE_TOGGLE_HISTORY = 5000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const edgeToggleHistory = new Map<string, number[]>();

function generateEdgeAgentCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let acc = BigInt(0);
  for (const b of bytes) {
    acc = (acc << BigInt(8)) | BigInt(b);
  }
  return `PA${acc.toString(36).toUpperCase().padStart(10, "0").slice(0, 10)}`;
}

export async function invalidateAgentCachesEdge(
  cleanEmail: string,
  referralCode?: string | null,
  options?: { includeDownline?: boolean; downlineEmails?: string[]; uplineEmail?: string | null },
) {
  const keys = [
    `agent:status:${cleanEmail}`,
    `agent:net_cache:${cleanEmail}`,
    `agent:inv_gate:${cleanEmail}`,
    `agent:upline_fast:${cleanEmail}`,
    `agent:edge:${cleanEmail}`,
    `user:profile:${cleanEmail}`,
    `profile:${cleanEmail}`,
  ];
  if (options?.includeDownline) {
    keys.push(`agent:downline:${cleanEmail}`);
  }
  if (referralCode) {
    keys.push(`agent:code:${String(referralCode).trim().toUpperCase()}`);
  }
  if (options?.uplineEmail) {
    const up = options.uplineEmail.toLowerCase().trim();
    if (up && up !== cleanEmail) {
      keys.push(
        `agent:status:${up}`,
        `agent:net_cache:${up}`,
        `agent:inv_gate:${up}`,
        `agent:upline_fast:${up}`,
        `agent:edge:${up}`,
        `user:profile:${up}`,
        `profile:${up}`,
      );
    }
  }
  if (Array.isArray(options?.downlineEmails) && options.downlineEmails.length > 0) {
    const seen = new Set<string>();
    for (const raw of options.downlineEmails) {
      const m = String(raw || "").toLowerCase().trim();
      if (!m || m === cleanEmail || seen.has(m)) continue;
      seen.add(m);
      if (seen.size > 500) break;
      keys.push(`agent:edge:${m}`, `agent:upline_fast:${m}`, `agent:net_cache:${m}`);
    }
  }
  await delEdgeRedisKeys(Array.from(new Set(keys)));
}

function recordLocalEdgeToggle(cleanEmail: string, now: number): void {
  const list = (edgeToggleHistory.get(cleanEmail) || []).filter((t) => t > now - SEVEN_DAYS_MS);
  list.push(now);
  if (!edgeToggleHistory.has(cleanEmail) && edgeToggleHistory.size >= MAX_EDGE_TOGGLE_HISTORY) {
    const firstKey = edgeToggleHistory.keys().next().value;
    if (firstKey !== undefined) edgeToggleHistory.delete(firstKey);
  }
  edgeToggleHistory.set(cleanEmail, list);
}

function formatToggleCooldownMessage(msRemaining: number): string {
  const hoursRemaining = Math.ceil(Math.max(0, msRemaining) / (60 * 60 * 1000));
  const daysRemaining = Math.floor(hoursRemaining / 24);
  const remHours = hoursRemaining % 24;
  const timeStr =
    daysRemaining > 0
      ? `${daysRemaining} day${daysRemaining > 1 ? "s" : ""} and ${remHours} hour${remHours !== 1 ? "s" : ""}`
      : `${hoursRemaining} hour${hoursRemaining !== 1 ? "s" : ""}`;
  return `Rate limit reached: You can only opt out or become an agent at most twice a week (2 times per 7 days). Please wait ${timeStr} before changing your agency status again.`;
}

async function checkEdgeAgencyToggleLimit(
  cleanEmail: string,
): Promise<{ allowed: boolean; cooldownMessage?: string }> {
  const now = Date.now();
  const key = `agent:status_toggle_history:${cleanEmail}`;
  const pipeRes = await upstashPipeline([
    ["ZREMRANGEBYSCORE", key, 0, now - SEVEN_DAYS_MS],
    ["ZRANGEBYSCORE", key, now - SEVEN_DAYS_MS, "+inf"],
  ]).catch(() => null);

  if (Array.isArray(pipeRes) && pipeRes.length >= 2 && !pipeRes[1]?.error) {
    const recent = Array.isArray(pipeRes[1]?.result) ? pipeRes[1].result : [];
    if (recent.length >= 2) {
      const oldestRecent = parseInt(String(recent[0]), 10);
      const msRemaining = Number.isFinite(oldestRecent)
        ? Math.max(0, oldestRecent + SEVEN_DAYS_MS - now)
        : SEVEN_DAYS_MS;
      return { allowed: false, cooldownMessage: formatToggleCooldownMessage(msRemaining) };
    }
    return { allowed: true };
  }

  const memList = (edgeToggleHistory.get(cleanEmail) || []).filter((t) => t > now - SEVEN_DAYS_MS);
  edgeToggleHistory.set(cleanEmail, memList);
  if (memList.length >= 2) {
    const msRemaining = Math.max(0, memList[0] + SEVEN_DAYS_MS - now);
    return { allowed: false, cooldownMessage: formatToggleCooldownMessage(msRemaining) };
  }
  return { allowed: true };
}

async function recordEdgeAgencyToggle(cleanEmail: string): Promise<void> {
  const now = Date.now();
  const member = `${now}:${crypto.randomUUID()}`;
  const key = `agent:status_toggle_history:${cleanEmail}`;
  await upstashPipeline([
    ["ZADD", key, now, member],
    ["EXPIRE", key, Math.floor(SEVEN_DAYS_MS / 1000) + 3600],
  ]).catch(() => null);
  recordLocalEdgeToggle(cleanEmail, now);
}

function parseClearedFollowerCount(raw: unknown): number {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === "boolean" ||
    (typeof raw === "string" && raw.trim() === "")
  ) {
    return NaN;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return NaN;
  return Math.floor(num);
}

function isReferralOptedOut(row: Record<string, unknown>): boolean {
  const status = String(row.status || "").toLowerCase().trim();
  const optOut = String(row.opt_out_status || "").toLowerCase().trim();
  return (
    row.is_opted_out === true ||
    status === "opted_out" ||
    optOut === "accepted" ||
    optOut === "forced"
  );
}

function resolveRestoredReferralStatus(row: Record<string, unknown>): string {
  const curStatus = String(row.status || "").toLowerCase().trim();
  if (curStatus === "pending" || curStatus === "qualified" || curStatus === "active") {
    return curStatus;
  }
  return row.qualified_at ? "qualified" : "pending";
}

function hasPendingRefereeRequest(row: Record<string, unknown>): boolean {
  if (isReferralOptedOut(row)) return false;
  const optOut = String(row.opt_out_status || "").toLowerCase().trim();
  const status = String(row.status || "").toLowerCase().trim();
  const reqBy = String(row.opt_out_requested_by || "").toLowerCase().trim();
  if (optOut === "agent_requested" || status === "req_remove" || reqBy === "agent") {
    return false;
  }
  if (optOut === "requested") return true;
  return status === "req_unfollow" || status === "opt_out_requested" || status === "requested";
}

function hasPendingAgentRequest(row: Record<string, unknown>): boolean {
  if (isReferralOptedOut(row)) return false;
  const optOut = String(row.opt_out_status || "").toLowerCase().trim();
  const status = String(row.status || "").toLowerCase().trim();
  const reqBy = String(row.opt_out_requested_by || "").toLowerCase().trim();
  if (optOut === "requested" || status === "req_unfollow" || reqBy === "referee") {
    return false;
  }
  if (optOut === "agent_requested") return true;
  return status === "req_remove" || (status === "opt_out_requested" && reqBy === "agent");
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
  let existingUser: Record<string, unknown> | null = null;
  const primaryUserRes = await supabase
    .from("users")
    .select("id, is_agent, referral_code, username, agent_banned_until, agent_ban_reason")
    .eq("email", cleanEmail)
    .maybeSingle();

  if (!primaryUserRes.error) {
    existingUser = primaryUserRes.data;
  } else {
    const errCode = String((primaryUserRes.error as { code?: unknown })?.code || "").toUpperCase();
    const errMsg = String(primaryUserRes.error.message || "").toLowerCase();
    const isMissingBanCol =
      errCode === "42703" ||
      errCode === "PGRST204" ||
      ((errMsg.includes("does not exist") || errMsg.includes("could not find")) &&
        errMsg.includes("agent_ban"));
    if (!isMissingBanCol) {
      console.error("agentActions lookup error:", primaryUserRes.error.message || primaryUserRes.error);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    const fallbackUserRes = await supabase
      .from("users")
      .select("id, is_agent, referral_code, username")
      .eq("email", cleanEmail)
      .maybeSingle();
    if (fallbackUserRes.error) {
      console.error("agentActions lookup error:", fallbackUserRes.error.message || fallbackUserRes.error);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    existingUser = fallbackUserRes.data;
  }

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
  const alreadyDisabled = !enable && existingUser.is_agent === false;
  if (alreadyDisabled) {
    // Allow retries after a partial enable=false failure to finish any remaining downline cleanup
    const { data: remainingDownlines, error: remErr } = await supabase
      .from("referrals")
      .select("id")
      .eq("referrer_email", cleanEmail)
      .neq("status", "opted_out")
      .limit(1);
    if (remErr) {
      console.error("agentActions residual downline check error:", remErr.message || remErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!Array.isArray(remainingDownlines) || remainingDownlines.length === 0) {
      const network = await buildAgentNetworkResponse(supabase, cleanEmail);
      return jsonResponse({ ...network, success: true, isAgent: false });
    }
  }

  // Enforce 2/week agency status toggle rate limit / cooldown matching Web POST /api/agent
  // (skip burning toggle quota when resuming cleanup for an already-disabled agent)
  if (!alreadyDisabled) {
    const toggleCheck = await checkEdgeAgencyToggleLimit(cleanEmail);
    if (!toggleCheck.allowed) {
      return errorResponse(
        toggleCheck.cooldownMessage || "Rate limit reached. Please wait before changing your agency status again.",
        429,
      );
    }
  }

  const nowIso = new Date().toISOString();
  let referralCode = existingCode;
  let updErr: { message?: string; code?: string } | null = null;
  const maxAttempts = !existingCode && enable ? 3 : 1;

  if (!alreadyDisabled) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (enable && !existingCode) {
        referralCode = generateEdgeAgentCode();
      }

      const updatePayload: Record<string, unknown> = {
        is_agent: enable,
        ...(enable ? { agent_registered_at: nowIso } : { agent_registered_at: null }),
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
  }

  let clearedDownlineEmails: string[] = [];
  let removedCount: number | undefined;
  let hasMore: boolean | undefined;

  if (enable) {
    await Promise.resolve(
      supabase
        .from("referrals")
        .update({ commission_rate: 0.02 })
        .eq("referee_email", cleanEmail)
        .eq("is_opted_out", false)
        .neq("status", "opted_out"),
    ).catch(() => {});
  } else {
    // Downline cleanup when disabling agency status, matching Web force opt-out semantics
    // Note: full background drain cron worker for has_more_downlines is scheduled for Step 10.
    let referralsHasMore = false;
    for (let i = 0; i < FORCE_OPT_OUT_MAX_BATCHES; i++) {
      const { data: refBatch, error: refSelErr } = await supabase
        .from("referrals")
        .select("id, referee_email")
        .eq("referrer_email", cleanEmail)
        .neq("status", "opted_out")
        .limit(FORCE_OPT_OUT_BATCH_SIZE);
      if (refSelErr) {
        console.error("agentActions disable downline lookup error:", refSelErr.message || refSelErr);
        await invalidateAgentCachesEdge(cleanEmail, referralCode || existingCode, {
          includeDownline: true,
          downlineEmails: clearedDownlineEmails,
        });
        return errorResponse("Something went wrong, please try again.", 500);
      }
      const rows = Array.isArray(refBatch) ? refBatch : [];
      if (rows.length === 0) break;
      const batchIds = rows.map((r: Record<string, unknown>) => r?.id).filter(Boolean);
      const batchEmails = rows
        .map((r: Record<string, unknown>) => String(r?.referee_email || "").toLowerCase().trim())
        .filter(Boolean);
      if (clearedDownlineEmails.length < 500 && batchEmails.length > 0) {
        clearedDownlineEmails.push(...batchEmails.slice(0, 500 - clearedDownlineEmails.length));
      }
      if (batchIds.length === 0) break;
      const { error: refBatchUpdErr } = await supabase
        .from("referrals")
        .update({ status: "opted_out", opt_out_status: "forced", is_opted_out: true, opt_out_requested_at: nowIso })
        .eq("referrer_email", cleanEmail)
        .in("id", batchIds);
      if (refBatchUpdErr) {
        console.error("agentActions disable downline update error:", refBatchUpdErr.message || refBatchUpdErr);
        await invalidateAgentCachesEdge(cleanEmail, referralCode || existingCode, {
          includeDownline: true,
          downlineEmails: clearedDownlineEmails,
        });
        return errorResponse("Something went wrong, please try again.", 500);
      }
      if (rows.length < FORCE_OPT_OUT_BATCH_SIZE) break;
      if (i === FORCE_OPT_OUT_MAX_BATCHES - 1) referralsHasMore = true;
    }

    let followersUnlinked = 0;
    let followersHasMore = false;
    for (let i = 0; i < FORCE_OPT_OUT_MAX_BATCHES; i++) {
      const { data: batchCleared, error: rpcErr } = await supabase.rpc(
        "remove_agent_followers_batch",
        { p_agent_email: cleanEmail, p_limit: FORCE_OPT_OUT_BATCH_SIZE },
      );
      if (rpcErr) {
        console.error("agentActions disable remove_agent_followers_batch error:", rpcErr.message || rpcErr);
        await invalidateAgentCachesEdge(cleanEmail, referralCode || existingCode, {
          includeDownline: true,
          downlineEmails: clearedDownlineEmails,
        });
        return errorResponse("Something went wrong, please try again.", 500);
      }
      const clearedNum = parseClearedFollowerCount(batchCleared);
      if (!Number.isFinite(clearedNum) || clearedNum < 0) {
        console.error("agentActions disable remove_agent_followers_batch invalid count:", batchCleared);
        await invalidateAgentCachesEdge(cleanEmail, referralCode || existingCode, {
          includeDownline: true,
          downlineEmails: clearedDownlineEmails,
        });
        return errorResponse("Something went wrong, please try again.", 500);
      }
      followersUnlinked += clearedNum;
      if (clearedNum < FORCE_OPT_OUT_BATCH_SIZE) break;
      if (i === FORCE_OPT_OUT_MAX_BATCHES - 1) followersHasMore = true;
    }
    removedCount = followersUnlinked;
    hasMore = referralsHasMore || followersHasMore;
  }

  if (!alreadyDisabled) {
    await recordEdgeAgencyToggle(cleanEmail);
  }
  await invalidateAgentCachesEdge(cleanEmail, referralCode || existingCode, {
    includeDownline: !enable,
    downlineEmails: !enable ? clearedDownlineEmails : undefined,
  });
  const network = await buildAgentNetworkResponse(supabase, cleanEmail);
  if (network.error || (enable && network.isAgent !== true)) {
    console.error("agentActions post-write verification failed:", cleanEmail, network.error);
    return errorResponse("Could not confirm agent activation. Please try again.", 500);
  }
  return jsonResponse({
    ...network,
    success: true,
    ...(!enable ? { removedCount, hasMore } : {}),
  });
}

const ALLOWED_AGENT_OPT_OUT_ACTIONS = new Set([
  "request",
  "cancel",
  "cancel_request",
  "approve",
  "accept",
  "reject",
  "agent_request",
  "agent_cancel",
  "agent_approve",
  "referee_accept",
  "referee_reject",
  "force",
]);

const AGENT_OPT_OUT_RL_ALIASES: Record<string, string> = {
  cancel_request: "cancel",
  accept: "approve",
  referee_accept: "agent_approve",
};

function normalizeAgentOptOutAction(body: Record<string, unknown> | null | undefined): string {
  const raw =
    body?.optOutAction !== undefined && body?.optOutAction !== null && body?.optOutAction !== ""
      ? body.optOutAction
      : body?.optAction !== undefined && body?.optAction !== null && body?.optAction !== ""
      ? body.optAction
      : body?.subAction !== undefined && body?.subAction !== null && body?.subAction !== ""
      ? body.subAction
      : "request";
  return typeof raw === "string" ? raw.toLowerCase().trim() : "";
}

export async function handleAgentOptOut(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const optAction = normalizeAgentOptOutAction(body);
  if (!ALLOWED_AGENT_OPT_OUT_ACTIONS.has(optAction)) {
    return errorResponse("Invalid opt-out action.", 400);
  }
  const rlOptAction = AGENT_OPT_OUT_RL_ALIASES[optAction] ?? optAction;
  const rl = await checkEdgeRateLimit(
    `agent_opt:${rlOptAction}:${cleanEmail}`,
    optAction === "force" ? 5 : 20,
    optAction === "force" ? 300 : 60,
  );
  if (!rl.allowed) {
    return errorResponse("Too many requests. Please wait a moment.", 429, {
      retryAfter: rl.retryAfter,
    });
  }

  const rawTargetReferee = String(body?.refereeEmail || body?.refereeKey || "").trim();
  const resolvedTargetReferee =
    rawTargetReferee && isEncryptedFieldValueEdge(rawTargetReferee)
      ? (await decryptSensitiveFieldEdge(rawTargetReferee).catch(() => null)) || ""
      : rawTargetReferee;
  const targetReferee = resolvedTargetReferee.toLowerCase().trim();
  const nowIso = new Date().toISOString();
  const REF_SELECT_COLS =
    "id, referrer_email, referee_email, status, opt_out_status, is_opted_out, opt_out_requested_by, opt_out_requested_at, qualified_at";

  let counterpartyEmail: string | null = null;
  let clearedDownlineEmails: string[] = [];
  let removedCount: number | undefined;
  let hasMore: boolean | undefined;

  if (optAction === "request") {
    const toggleCheck = await checkEdgeAgencyToggleLimit(cleanEmail);
    if (!toggleCheck.allowed) {
      return errorResponse(
        toggleCheck.cooldownMessage || "Rate limit reached. Please wait before changing your agency status again.",
        429,
      );
    }

    const { data: upRow, error: selErr } = await supabase
      .from("referrals")
      .select(REF_SELECT_COLS)
      .eq("referee_email", cleanEmail)
      .maybeSingle();
    if (selErr) {
      console.error("agentActions request lookup error:", selErr.message || selErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!upRow) {
      return errorResponse("No active referral connection found.", 404);
    }
    if (isReferralOptedOut(upRow)) {
      return errorResponse("Already opted out of this referral connection.", 409);
    }
    if (hasPendingAgentRequest(upRow)) {
      return errorResponse(
        "A removal request from your agent is already pending. Please accept or decline it.",
        409,
      );
    }
    counterpartyEmail = String(upRow.referrer_email || "").toLowerCase().trim() || null;

    let reqQuery = supabase
      .from("referrals")
      .update({
        opt_out_status: "requested",
        opt_out_requested_by: "referee",
        opt_out_requested_at: nowIso,
      })
      .eq("referee_email", cleanEmail)
      .eq("is_opted_out", false)
      .neq("status", "opted_out");
    if (upRow.opt_out_status !== null && upRow.opt_out_status !== undefined && upRow.opt_out_status !== "") {
      reqQuery = reqQuery.eq("opt_out_status", upRow.opt_out_status);
    } else if (upRow.status !== null && upRow.status !== undefined && upRow.status !== "") {
      reqQuery = reqQuery.eq("status", upRow.status);
    }
    const { data: updatedRow, error: updErr } = await reqQuery.select("id").maybeSingle();
    if (updErr) {
      console.error("agentActions request update error:", updErr.message || updErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!updatedRow) {
      return errorResponse("Unable to submit unfollow request due to a concurrent status change.", 409);
    }
  } else if (optAction === "cancel" || optAction === "cancel_request") {
    const { data: upRow, error: selErr } = await supabase
      .from("referrals")
      .select(REF_SELECT_COLS)
      .eq("referee_email", cleanEmail)
      .maybeSingle();
    if (selErr) {
      console.error("agentActions cancel lookup error:", selErr.message || selErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!upRow) {
      return errorResponse("No active referral connection found.", 404);
    }
    if (isReferralOptedOut(upRow)) {
      return errorResponse("Cannot cancel an already opted-out connection.", 409);
    }
    if (!hasPendingRefereeRequest(upRow)) {
      return errorResponse("No pending follower unfollow request to cancel.", 409);
    }
    counterpartyEmail = String(upRow.referrer_email || "").toLowerCase().trim() || null;
    const restoredStatus = resolveRestoredReferralStatus(upRow);

    let cancelQuery = supabase
      .from("referrals")
      .update({
        status: restoredStatus,
        opt_out_status: "none",
        opt_out_requested_by: null,
        opt_out_requested_at: null,
      })
      .eq("referee_email", cleanEmail)
      .eq("is_opted_out", false)
      .neq("status", "opted_out");
    if (String(upRow.opt_out_status || "").toLowerCase().trim() === "requested") {
      cancelQuery = cancelQuery.eq("opt_out_status", "requested");
    } else {
      cancelQuery = cancelQuery.eq("status", upRow.status);
    }
    if (upRow.opt_out_requested_by) {
      cancelQuery = cancelQuery.eq("opt_out_requested_by", "referee");
    }
    const { data: updatedRow, error: updErr } = await cancelQuery.select("id").maybeSingle();
    if (updErr) {
      console.error("agentActions cancel update error:", updErr.message || updErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!updatedRow) {
      return errorResponse("No pending follower unfollow request to cancel.", 409);
    }
  } else if (optAction === "approve" || optAction === "accept") {
    if (!targetReferee || targetReferee === cleanEmail) {
      return errorResponse("Missing user.", 400);
    }
    const { data: edgeRow, error: selErr } = await supabase
      .from("referrals")
      .select(REF_SELECT_COLS)
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .maybeSingle();
    if (selErr) {
      console.error("agentActions approve lookup error:", selErr.message || selErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!edgeRow) {
      return errorResponse("No pending referee opt-out request found or unauthorized.", 403);
    }
    if (isReferralOptedOut(edgeRow)) {
      return errorResponse("Already opted out of this referral connection.", 409);
    }
    if (!hasPendingRefereeRequest(edgeRow)) {
      return errorResponse("No pending referee opt-out request found or unauthorized.", 403);
    }
    counterpartyEmail = targetReferee;

    // Ownership + state-transition check: only approve when referee actually requested opt-out
    let approveQuery = supabase
      .from("referrals")
      .update({
        status: "opted_out",
        opt_out_status: "accepted",
        is_opted_out: true,
        opt_out_requested_at: nowIso,
      })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .eq("is_opted_out", false)
      .neq("status", "opted_out");
    if (String(edgeRow.opt_out_status || "").toLowerCase().trim() === "requested") {
      approveQuery = approveQuery.eq("opt_out_status", "requested");
    } else {
      approveQuery = approveQuery.eq("status", edgeRow.status);
    }
    const { data: updatedRef, error: refUpdErr } = await approveQuery.select("id").maybeSingle();
    if (refUpdErr) {
      console.error("agentActions approve update error:", refUpdErr.message || refUpdErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!updatedRef) {
      return errorResponse("No pending referee opt-out request found or unauthorized.", 403);
    }

    const { error: userUpdErr } = await supabase
      .from("users")
      .update({ referred_by: null })
      .eq("email", targetReferee);
    if (userUpdErr) {
      console.error("agentActions approve user unlink error:", userUpdErr.message || userUpdErr);
      await invalidateAgentCachesEdge(cleanEmail, null, { uplineEmail: targetReferee });
      return errorResponse("Something went wrong, please try again.", 500);
    }
    await upstashPipeline([["SREM", `agent:downline:${cleanEmail}`, targetReferee]]).catch(() => null);
  } else if (optAction === "reject") {
    if (!targetReferee || targetReferee === cleanEmail) {
      return errorResponse("Missing user.", 400);
    }
    const { data: edgeRow, error: selErr } = await supabase
      .from("referrals")
      .select(REF_SELECT_COLS)
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .maybeSingle();
    if (selErr) {
      console.error("agentActions reject lookup error:", selErr.message || selErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!edgeRow) {
      return errorResponse("No pending referee opt-out request found or unauthorized.", 403);
    }
    if (isReferralOptedOut(edgeRow)) {
      return errorResponse("Already opted out of this referral connection.", 409);
    }
    if (!hasPendingRefereeRequest(edgeRow)) {
      return errorResponse("No pending referee opt-out request found or unauthorized.", 403);
    }
    counterpartyEmail = targetReferee;

    let rejectQuery = supabase
      .from("referrals")
      .update({
        opt_out_status: "rejected",
        opt_out_requested_at: edgeRow.opt_out_requested_at ?? nowIso,
      })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .eq("is_opted_out", false)
      .neq("status", "opted_out");
    if (String(edgeRow.opt_out_status || "").toLowerCase().trim() === "requested") {
      rejectQuery = rejectQuery.eq("opt_out_status", "requested");
    } else {
      rejectQuery = rejectQuery.eq("status", edgeRow.status);
    }
    const { data: rejRef, error: rejErr } = await rejectQuery.select("id").maybeSingle();
    if (rejErr) {
      console.error("agentActions reject update error:", rejErr.message || rejErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!rejRef) {
      return errorResponse("No pending referee opt-out request found or unauthorized.", 403);
    }
  } else if (optAction === "agent_request") {
    if (!targetReferee || targetReferee === cleanEmail) {
      return errorResponse("Missing user.", 400);
    }
    const toggleCheck = await checkEdgeAgencyToggleLimit(cleanEmail);
    if (!toggleCheck.allowed) {
      return errorResponse(
        toggleCheck.cooldownMessage || "Rate limit reached. Please wait before changing your agency status again.",
        429,
      );
    }

    const { data: edgeRow, error: selErr } = await supabase
      .from("referrals")
      .select(REF_SELECT_COLS)
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .maybeSingle();
    if (selErr) {
      console.error("agentActions agent_request lookup error:", selErr.message || selErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!edgeRow) {
      return errorResponse("User not found in your invites.", 404);
    }
    if (isReferralOptedOut(edgeRow)) {
      return errorResponse("User has already opted out.", 409);
    }
    if (hasPendingRefereeRequest(edgeRow)) {
      return errorResponse(
        "An unfollow request from this user is already pending. Please accept or decline it.",
        409,
      );
    }
    counterpartyEmail = targetReferee;

    let agentReqQuery = supabase
      .from("referrals")
      .update({
        opt_out_status: "agent_requested",
        opt_out_requested_by: "agent",
        opt_out_requested_at: nowIso,
      })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .eq("is_opted_out", false)
      .neq("status", "opted_out");
    if (edgeRow.opt_out_status !== null && edgeRow.opt_out_status !== undefined && edgeRow.opt_out_status !== "") {
      agentReqQuery = agentReqQuery.eq("opt_out_status", edgeRow.opt_out_status);
    } else if (edgeRow.status !== null && edgeRow.status !== undefined && edgeRow.status !== "") {
      agentReqQuery = agentReqQuery.eq("status", edgeRow.status);
    }
    const { data: updatedRow, error: updErr } = await agentReqQuery.select("id").maybeSingle();
    if (updErr) {
      console.error("agentActions agent_request update error:", updErr.message || updErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!updatedRow) {
      return errorResponse("Unable to submit removal request due to a concurrent status change.", 409);
    }
  } else if (optAction === "agent_cancel") {
    if (!targetReferee || targetReferee === cleanEmail) {
      return errorResponse("Missing user.", 400);
    }
    const { data: edgeRow, error: selErr } = await supabase
      .from("referrals")
      .select(REF_SELECT_COLS)
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .maybeSingle();
    if (selErr) {
      console.error("agentActions agent_cancel lookup error:", selErr.message || selErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!edgeRow) {
      return errorResponse("User not found in your invites.", 404);
    }
    if (isReferralOptedOut(edgeRow)) {
      return errorResponse("Cannot cancel an already opted-out connection.", 409);
    }
    if (!hasPendingAgentRequest(edgeRow)) {
      return errorResponse("No pending agent removal request to cancel.", 409);
    }
    counterpartyEmail = targetReferee;
    const restoredStatus = resolveRestoredReferralStatus(edgeRow);

    let cancelQuery = supabase
      .from("referrals")
      .update({
        status: restoredStatus,
        opt_out_status: "none",
        opt_out_requested_by: null,
        opt_out_requested_at: null,
      })
      .eq("referrer_email", cleanEmail)
      .eq("referee_email", targetReferee)
      .eq("is_opted_out", false)
      .neq("status", "opted_out");
    if (String(edgeRow.opt_out_status || "").toLowerCase().trim() === "agent_requested") {
      cancelQuery = cancelQuery.eq("opt_out_status", "agent_requested");
    } else {
      cancelQuery = cancelQuery.eq("status", edgeRow.status);
    }
    if (edgeRow.opt_out_requested_by) {
      cancelQuery = cancelQuery.eq("opt_out_requested_by", "agent");
    }
    const { data: updatedRow, error: updErr } = await cancelQuery.select("id").maybeSingle();
    if (updErr) {
      console.error("agentActions agent_cancel update error:", updErr.message || updErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!updatedRow) {
      return errorResponse("No pending agent removal request to cancel.", 409);
    }
  } else if (optAction === "agent_approve" || optAction === "referee_accept") {
    const { data: upRow, error: selErr } = await supabase
      .from("referrals")
      .select(REF_SELECT_COLS)
      .eq("referee_email", cleanEmail)
      .maybeSingle();
    if (selErr) {
      console.error("agentActions referee_accept lookup error:", selErr.message || selErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!upRow) {
      return errorResponse("No pending agent removal request found.", 403);
    }
    if (isReferralOptedOut(upRow)) {
      return errorResponse("Already opted out of this referral connection.", 409);
    }
    if (!hasPendingAgentRequest(upRow)) {
      return errorResponse("No pending agent removal request found.", 403);
    }
    counterpartyEmail = String(upRow.referrer_email || "").toLowerCase().trim() || null;

    // Only allow referee to accept when the agent has actually initiated an agent_requested removal
    let acceptQuery = supabase
      .from("referrals")
      .update({
        status: "opted_out",
        opt_out_status: "accepted",
        is_opted_out: true,
        opt_out_requested_at: nowIso,
      })
      .eq("referee_email", cleanEmail)
      .eq("is_opted_out", false)
      .neq("status", "opted_out");
    if (String(upRow.opt_out_status || "").toLowerCase().trim() === "agent_requested") {
      acceptQuery = acceptQuery.eq("opt_out_status", "agent_requested");
    } else {
      acceptQuery = acceptQuery.eq("status", upRow.status);
    }
    const { data: acceptedRef, error: accErr } = await acceptQuery.select("id").maybeSingle();
    if (accErr) {
      console.error("agentActions referee_accept update error:", accErr.message || accErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!acceptedRef) {
      return errorResponse("No pending agent removal request found.", 403);
    }

    const { error: userUpdErr } = await supabase
      .from("users")
      .update({ referred_by: null })
      .eq("email", cleanEmail);
    if (userUpdErr) {
      console.error("agentActions referee_accept user unlink error:", userUpdErr.message || userUpdErr);
      await invalidateAgentCachesEdge(cleanEmail, null, { uplineEmail: counterpartyEmail });
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (counterpartyEmail) {
      await upstashPipeline([["SREM", `agent:downline:${counterpartyEmail}`, cleanEmail]]).catch(() => null);
    }
  } else if (optAction === "referee_reject") {
    const { data: upRow, error: selErr } = await supabase
      .from("referrals")
      .select(REF_SELECT_COLS)
      .eq("referee_email", cleanEmail)
      .maybeSingle();
    if (selErr) {
      console.error("agentActions referee_reject lookup error:", selErr.message || selErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!upRow) {
      return errorResponse("No pending agent removal request found.", 403);
    }
    if (isReferralOptedOut(upRow)) {
      return errorResponse("Already opted out of this referral connection.", 409);
    }
    if (!hasPendingAgentRequest(upRow)) {
      return errorResponse("No pending agent removal request found.", 403);
    }
    counterpartyEmail = String(upRow.referrer_email || "").toLowerCase().trim() || null;
    const restoredStatus = resolveRestoredReferralStatus(upRow);

    let rejectQuery = supabase
      .from("referrals")
      .update({
        status: restoredStatus,
        opt_out_status: "none",
        opt_out_requested_by: null,
        opt_out_requested_at: null,
      })
      .eq("referee_email", cleanEmail)
      .eq("is_opted_out", false)
      .neq("status", "opted_out");
    if (String(upRow.opt_out_status || "").toLowerCase().trim() === "agent_requested") {
      rejectQuery = rejectQuery.eq("opt_out_status", "agent_requested");
    } else {
      rejectQuery = rejectQuery.eq("status", upRow.status);
    }
    const { data: refRej, error: refRejErr } = await rejectQuery.select("id").maybeSingle();
    if (refRejErr) {
      console.error("agentActions referee_reject update error:", refRejErr.message || refRejErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (!refRej) {
      return errorResponse("No pending agent removal request found.", 403);
    }
  } else if (optAction === "force") {
    const toggleCheck = await checkEdgeAgencyToggleLimit(cleanEmail);
    if (!toggleCheck.allowed) {
      return errorResponse(
        toggleCheck.cooldownMessage || "Rate limit reached. Please wait before changing your agency status again.",
        429,
      );
    }

    const { data: upRow, error: upSelErr } = await supabase
      .from("referrals")
      .select("referrer_email")
      .eq("referee_email", cleanEmail)
      .maybeSingle();
    if (upSelErr) {
      console.error("agentActions force upline lookup error:", upSelErr.message || upSelErr);
      return errorResponse("Something went wrong, please try again.", 500);
    }
    counterpartyEmail = String(upRow?.referrer_email || "").toLowerCase().trim() || null;

    const [upRefRes, userOptOutRes] = await Promise.all([
      supabase
        .from("referrals")
        .update({ status: "opted_out", opt_out_status: "forced", is_opted_out: true, opt_out_requested_at: nowIso })
        .eq("referee_email", cleanEmail),
      supabase
        .from("users")
        .update({ is_agent: false, referred_by: null })
        .eq("email", cleanEmail),
    ]);
    if (upRefRes?.error) {
      console.error("agentActions force upline referral update error:", upRefRes.error.message || upRefRes.error);
      await invalidateAgentCachesEdge(cleanEmail, null, { includeDownline: true, uplineEmail: counterpartyEmail });
      return errorResponse("Something went wrong, please try again.", 500);
    }
    if (userOptOutRes?.error) {
      console.error("agentActions force opt-out update error:", userOptOutRes.error.message || userOptOutRes.error);
      await invalidateAgentCachesEdge(cleanEmail, null, { includeDownline: true, uplineEmail: counterpartyEmail });
      return errorResponse("Something went wrong, please try again.", 500);
    }

    let referralsHasMore = false;
    for (let i = 0; i < FORCE_OPT_OUT_MAX_BATCHES; i++) {
      const { data: refBatch, error: refSelErr } = await supabase
        .from("referrals")
        .select("id, referee_email")
        .eq("referrer_email", cleanEmail)
        .neq("status", "opted_out")
        .limit(FORCE_OPT_OUT_BATCH_SIZE);
      if (refSelErr) {
        console.error("agentActions force downline referrals lookup error:", refSelErr.message || refSelErr);
        await invalidateAgentCachesEdge(cleanEmail, null, {
          includeDownline: true,
          downlineEmails: clearedDownlineEmails,
          uplineEmail: counterpartyEmail,
        });
        return errorResponse("Something went wrong, please try again.", 500);
      }
      const rows = Array.isArray(refBatch) ? refBatch : [];
      if (rows.length === 0) break;

      const batchIds = rows.map((r: Record<string, unknown>) => r?.id).filter(Boolean);
      const batchEmails = rows
        .map((r: Record<string, unknown>) => String(r?.referee_email || "").toLowerCase().trim())
        .filter(Boolean);
      if (clearedDownlineEmails.length < 500 && batchEmails.length > 0) {
        clearedDownlineEmails.push(...batchEmails.slice(0, 500 - clearedDownlineEmails.length));
      }

      if (batchIds.length === 0) break;
      const { error: refBatchUpdErr } = await supabase
        .from("referrals")
        .update({ status: "opted_out", opt_out_status: "forced", is_opted_out: true, opt_out_requested_at: nowIso })
        .eq("referrer_email", cleanEmail)
        .in("id", batchIds);
      if (refBatchUpdErr) {
        console.error("agentActions force downline referrals update error:", refBatchUpdErr.message || refBatchUpdErr);
        await invalidateAgentCachesEdge(cleanEmail, null, {
          includeDownline: true,
          downlineEmails: clearedDownlineEmails,
          uplineEmail: counterpartyEmail,
        });
        return errorResponse("Something went wrong, please try again.", 500);
      }
      if (rows.length < FORCE_OPT_OUT_BATCH_SIZE) break;
      if (i === FORCE_OPT_OUT_MAX_BATCHES - 1) referralsHasMore = true;
    }

    let followersUnlinked = 0;
    let followersHasMore = false;
    for (let i = 0; i < FORCE_OPT_OUT_MAX_BATCHES; i++) {
      const { data: batchCleared, error: rpcErr } = await supabase.rpc(
        "remove_agent_followers_batch",
        { p_agent_email: cleanEmail, p_limit: FORCE_OPT_OUT_BATCH_SIZE },
      );
      if (rpcErr) {
        console.error("agentActions force remove_agent_followers_batch RPC error:", rpcErr.message || rpcErr);
        await invalidateAgentCachesEdge(cleanEmail, null, {
          includeDownline: true,
          downlineEmails: clearedDownlineEmails,
          uplineEmail: counterpartyEmail,
        });
        return errorResponse("Something went wrong, please try again.", 500);
      }
      const clearedNum = parseClearedFollowerCount(batchCleared);
      if (!Number.isFinite(clearedNum) || clearedNum < 0) {
        console.error("agentActions force remove_agent_followers_batch invalid count:", batchCleared);
        await invalidateAgentCachesEdge(cleanEmail, null, {
          includeDownline: true,
          downlineEmails: clearedDownlineEmails,
          uplineEmail: counterpartyEmail,
        });
        return errorResponse("Something went wrong, please try again.", 500);
      }
      followersUnlinked += clearedNum;
      if (clearedNum < FORCE_OPT_OUT_BATCH_SIZE) break;
      if (i === FORCE_OPT_OUT_MAX_BATCHES - 1) followersHasMore = true;
    }

    removedCount = followersUnlinked;
    hasMore = referralsHasMore || followersHasMore;
    await recordEdgeAgencyToggle(cleanEmail);
    if (counterpartyEmail) {
      await upstashPipeline([["SREM", `agent:downline:${counterpartyEmail}`, cleanEmail]]).catch(() => null);
    }
  }

  await invalidateAgentCachesEdge(cleanEmail, null, {
    includeDownline: optAction === "force",
    downlineEmails: optAction === "force" ? clearedDownlineEmails : undefined,
    uplineEmail: counterpartyEmail,
  });
  const network = await buildAgentNetworkResponse(supabase, cleanEmail);
  if (network.error || (optAction === "force" && network.isAgent === true)) {
    console.error("agentActions opt-out verification failed:", cleanEmail, network.error);
    return errorResponse("Could not confirm opt-out. Please try again.", 500);
  }
  return jsonResponse({
    ...network,
    success: true,
    ...(optAction === "force" ? { removedCount, hasMore } : {}),
  });
}
