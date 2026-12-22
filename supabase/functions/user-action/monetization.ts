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

  const wasReset = false;
  const dormantForfeited = false;
  const dormancyForfeiturePending = !isExempt && daysInactive >= 60;
  const clicks = Math.max(0, Number(user.monetization_clicks || 0));
  const isExplicitlyDisabledByAdmin =
    String(user.monetized ?? "").trim().toLowerCase() === "no";
  const dbMonetizedFlag =
    user.monetized === true ||
    ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase().trim());
  let isMonetized =
    !user.has_cancelled_monetization &&
    !isExplicitlyDisabledByAdmin &&
    (isExempt || dbMonetizedFlag || clicks >= 500);
  const balance = Number(user.balance || 0);
  const score = Number(user.attention_worth_score ?? 0.1);
  const currentTier = user.atw_tier;

  // Read-only path: NEVER execute destructive dormancy resets or balance forfeiture here.
  // Scheduled cron jobs own 30-day resets and 60-day dormancy forfeiture.
  const atw = computeAtwTierDetails({
    email: cleanEmail,
    clicks,
    attentionWorthScore: score,
    currentTier,
    isAffiliate: user.is_affiliate,
    isCareer: user.is_career,
  });

  if (!user.has_cancelled_monetization && !isExplicitlyDisabledByAdmin && (isMonetized || atw.effectiveClicks >= 500)) {
    isMonetized = isExempt || isMonetized || atw.effectiveClicks >= 500;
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
      dormancyForfeiturePending,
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
