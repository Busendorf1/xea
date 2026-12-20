import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import {
  checkAndInsertEdgeMilestoneNotifications,
  parseNumericAtwLevel,
} from "../_shared/milestoneNotifications.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";

async function invalidateMonetizationCachesEdge(cleanEmail: string): Promise<void> {
  if (!cleanEmail) return;
  await upstashPipeline([
    ["DEL", `monetize:status:v2:${cleanEmail}`],
    ["DEL", `monetize:status:${cleanEmail}`],
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `user:live_clicks:v2:${cleanEmail}`],
    ["DEL", `user:live_clicks:${cleanEmail}`],
    ["DEL", `user:live_atw_score:v2:${cleanEmail}`],
    ["DEL", `notif:milestone:v2:monetized:500:${cleanEmail}`],
    ["DEL", `notif:milestone:v2:monetized:500:${cleanEmail}:lock`],
    ["DEL", `notif:milestone:monetized:500:${cleanEmail}`],
    ["HDEL", "buffer:atw_score_deltas", cleanEmail],
    ["HDEL", "buffer:user_clicks", cleanEmail],
  ]).catch(() => {});
}

export async function fetchMonetizationData(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  preloaded?: {
    hasDeact?: boolean;
    // deno-lint-ignore no-explicit-any
    deactRow?: Record<string, any> | null;
    hasUser?: boolean;
    // deno-lint-ignore no-explicit-any
    userRow?: Record<string, any> | null;
  },
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; response: Response }> {
  const [deactRes, userRes] = await Promise.all([
    preloaded?.hasDeact
      ? Promise.resolve({ data: preloaded.deactRow ?? null })
      : supabase.from("deactivated_users").select("email").eq("email", cleanEmail).maybeSingle(),
    preloaded?.hasUser
      ? Promise.resolve({ data: preloaded.userRow ?? null, error: null })
      : supabase
          .from("users")
          .select(
            "id, email, username, balance, monetized, monetized_at, monetization_clicks, has_cancelled_monetization, attention_worth_score, atw_tier, last_active_at, is_affiliate, is_career, ad_account_status, suspended_until",
          )
          .eq("email", cleanEmail)
          .maybeSingle(),
  ]);
  const tomb = deactRes.data;
  const user = userRes.data;
  const userErr = userRes.error;

  if (tomb || user?.ad_account_status === "deactivated") {
    return {
      ok: false,
      response: errorResponse("Account is deactivated.", 403, { code: "ACCOUNT_DEACTIVATED" }),
    };
  }
  if (userErr || !user) {
    return { ok: false, response: errorResponse("User profile not found.", 404) };
  }

  const isExempt = Boolean(
    user.is_affiliate || user.is_career || AFFILIATE_EMAILS.has(cleanEmail),
  );

  let daysInactive = 0;
  if (user.last_active_at) {
    const lastActiveMs = new Date(user.last_active_at).getTime();
    if (!Number.isNaN(lastActiveMs) && lastActiveMs > 0) {
      daysInactive = Math.max(0, Math.floor((Date.now() - lastActiveMs) / 86400000));
    }
  }

  let wasReset = false;
  let dormantForfeited = false;
  let clicks = Math.max(0, Number(user.monetization_clicks || 0));
  const isExplicitlyDisabledByAdmin =
    String(user.monetized ?? "").trim().toLowerCase() === "no";
  const dbMonetizedFlag =
    user.monetized === true ||
    ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase().trim());
  let isMonetized =
    !user.has_cancelled_monetization &&
    !isExplicitlyDisabledByAdmin &&
    (isExempt || dbMonetizedFlag || clicks >= 500);
  let balance = Number(user.balance || 0);
  let score = Number(user.attention_worth_score ?? 0.1);
  let currentTier = user.atw_tier;

  // Only invoke the locking DB RPC if inactivity threshold (>=30d) is reached;
  // active users (<30d inactive) do not need a FOR UPDATE row lock on read.
  if (!isExempt && daysInactive >= 30 && daysInactive < 60 && (isMonetized || clicks > 0)) {
    const { data: rpcStatus } = await Promise.resolve(
      supabase.rpc("check_and_update_monetization_status", { user_email_param: cleanEmail }),
    ).catch(() => ({ data: null }));

    if (rpcStatus) {
      clicks = Number(rpcStatus.clicks ?? clicks);
      wasReset = Boolean(rpcStatus.was_reset);
      isMonetized =
        !user.has_cancelled_monetization &&
        !isExplicitlyDisabledByAdmin &&
        (Boolean(rpcStatus.is_monetized) || isExempt || (!wasReset && dbMonetizedFlag) || clicks >= 500);
      if (typeof rpcStatus.days_inactive === "number") {
        daysInactive = Math.max(daysInactive, Number(rpcStatus.days_inactive));
      }
    }
  }

  if (!isExempt && daysInactive >= 60) {
    const { data: forfeitRpc, error: forfeitErr } = await Promise.resolve(
      supabase.rpc("forfeit_single_dormant_user_60_days", { p_email: cleanEmail }),
    ).catch(() => ({ data: null, error: { message: "rpc unavailable" } }));

    if (forfeitErr || !forfeitRpc) {
      if (balance > 0) {
        await supabase.from("forfeited_balances").insert({
          user_email: cleanEmail,
          username: user.username || null,
          amount: balance,
          currency: "NGN",
          reason: "60-day dormant inactivity forfeiture",
          status: "PENDING",
        });
        await supabase.from("system_reconciliation_logs").insert({
          status: "RESOLVED",
          total_credits_kobo: 0,
          total_debits_kobo: Math.round(balance * 100),
          variance_kobo: -Math.round(balance * 100),
          notes: "60-day dormancy balance forfeiture executed.",
        });
      }

      await supabase
        .from("users")
        .update({
          balance: 0,
          monetized: "false",
          monetized_at: null,
          monetization_clicks: 0,
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
        })
        .eq("id", user.id);
    }

    balance = 0;
    clicks = 0;
    isMonetized = false;
    score = 0.1;
    currentTier = "ATW1";
    wasReset = true;
    dormantForfeited = true;
    await invalidateMonetizationCachesEdge(cleanEmail);
  } else if (!isExempt && daysInactive >= 30 && (isMonetized || clicks > 0)) {
    await supabase
      .from("users")
      .update({
        monetized: "false",
        monetized_at: null,
        monetization_clicks: 0,
        atw_tier: "ATW1",
        attention_worth_score: 0.1,
      })
      .eq("id", user.id);

    clicks = 0;
    isMonetized = false;
    score = 0.1;
    currentTier = "ATW1";
    wasReset = true;
    await invalidateMonetizationCachesEdge(cleanEmail);
  }

  const atw = computeAtwTierDetails({
    email: cleanEmail,
    clicks,
    attentionWorthScore: score,
    currentTier,
    isAffiliate: user.is_affiliate,
    isCareer: user.is_career,
  });

  const dbWasMonetized = ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase());
  const prevLevel = parseNumericAtwLevel(user.atw_tier);
  if (!wasReset && !user.has_cancelled_monetization && !isExplicitlyDisabledByAdmin && (isMonetized || atw.effectiveClicks >= 500)) {
    const finalMonetized = isExempt || isMonetized || atw.effectiveClicks >= 500;
    if ((finalMonetized && !dbWasMonetized) || atw.tier !== user.atw_tier) {
      await supabase
        .from("users")
        .update({
          monetized: finalMonetized ? "true" : "false",
          atw_tier: atw.tier,
          ...(finalMonetized && !dbWasMonetized ? { monetized_at: new Date().toISOString() } : {}),
        })
        .eq("id", user.id);
    }

    const monetizedAtMs = user.monetized_at ? new Date(user.monetized_at).getTime() : 0;
    const unlockedRecently = monetizedAtMs > 0 && Date.now() - monetizedAtMs <= 7 * 86400_000;
    if (
      !isExempt &&
      finalMonetized &&
      atw.effectiveClicks >= 500 &&
      (!dbWasMonetized || atw.tierLevel > prevLevel || unlockedRecently)
    ) {
      await checkAndInsertEdgeMilestoneNotifications(supabase, {
        email: cleanEmail,
        prevClicks: Number(user.monetization_clicks || 0),
        prevMonetized: dbWasMonetized,
        prevAtwTier: user.atw_tier,
        nextClicks: clicks,
        nextMonetized: finalMonetized,
        nextAtwTier: atw.tier,
        attentionWorthScore: score,
        isExempt,
        hasCancelled: Boolean(user.has_cancelled_monetization),
        checkRecentUnlock: unlockedRecently,
      });
    }
    isMonetized = finalMonetized;
  }

  const hasCancelled = Boolean(user.has_cancelled_monetization);
  const targetClicks = atw.isUnlimited
    ? 0
    : atw.effectiveClicks < 500
    ? 500
    : (atw.nextTierClicks ?? 7000);
  const clicksRemaining = atw.isUnlimited
    ? 0
    : Math.max(0, targetClicks - atw.effectiveClicks);

  return {
    ok: true,
    data: {
      monetized: isMonetized,
      isMonetized,
      monetizationDisabled: isExplicitlyDisabledByAdmin,
      monetization_disabled: isExplicitlyDisabledByAdmin,
      clicks,
      clicksCount: clicks,
      clicksRemaining,
      targetClicks,
      requiredClicks: 500,
      hasCancelled,
      hasCancelledMonetization: hasCancelled,
      atwTier: atw.tier,
      multiplier: atw.tierLevel,
      daysInactive,
      wasReset,
      dormantForfeited,
      balance,
      atwLevel: atw.tierLevel,
      holdingCap: atw.isUnlimited ? null : atw.holdingCap,
      maxHoldingCap: atw.isUnlimited ? null : atw.maxHoldingCap,
      attentionWorthScore: atw.score,
      ratingBonusClicks: atw.ratingBonusClicks,
      effectiveClicks: atw.effectiveClicks,
      nextTierClicks: atw.nextTierClicks,
      clicksPercent: atw.progressPercent,
      progressPercent: atw.progressPercent,
      isUnlimited: atw.isUnlimited,
      monetizationPausedWarning: !isExempt && daysInactive >= 30,
    },
  };
}

export async function handleGetMonetization(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const res = await fetchMonetizationData(supabase, cleanEmail);
  return res.ok ? jsonResponse(res.data) : res.response;
}

export async function handleResumeMonetization(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const [{ data: tomb }, { data: currentUser }] = await Promise.all([
    supabase.from("deactivated_users").select("email").eq("email", cleanEmail).maybeSingle(),
    supabase
      .from("users")
      .select("has_cancelled_monetization")
      .eq("email", cleanEmail)
      .maybeSingle(),
  ]);
  if (tomb) return errorResponse("Account is deactivated.", 403);
  if (!currentUser?.has_cancelled_monetization) {
    return errorResponse("Monetization is not cancelled for this account.", 400);
  }

  await supabase
    .from("users")
    .update({
      monetized: "false",
      monetized_at: null,
      monetization_clicks: 0,
      atw_tier: "ATW1",
      attention_worth_score: 0.1,
      has_cancelled_monetization: false,
      last_active_at: new Date().toISOString(),
    })
    .eq("email", cleanEmail);

  await invalidateMonetizationCachesEdge(cleanEmail);

  return jsonResponse({
    success: true,
    message:
      "Monetization path resumed! Complete 500 clicks on feed ads to activate your account monetization.",
  });
}

export async function handleCancelMonetization(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const confirmText = String(body?.confirmText || "").trim().toUpperCase();
  const confirmEmail = String(body?.confirmEmail || "").toLowerCase().trim();
  const isConfirmed =
    confirmText === "DEACTIVATE" || (confirmEmail && confirmEmail === cleanEmail);
  if (!isConfirmed) {
    return errorResponse("Confirmation error. Type DEACTIVATE to cancel monetization.", 400);
  }

  await supabase
    .from("users")
    .update({
      monetized: "false",
      monetized_at: null,
      monetization_clicks: 0,
      atw_tier: "ATW1",
      attention_worth_score: 0.1,
      has_cancelled_monetization: true,
    })
    .eq("email", cleanEmail);

  await invalidateMonetizationCachesEdge(cleanEmail);

  return jsonResponse({
    success: true,
    message: "Monetization cancelled successfully.",
  });
}
