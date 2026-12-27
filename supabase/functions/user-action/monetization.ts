import { computeAtwTierDetails } from "../_shared/atwEngine.ts";
import { getBufferRoutedAndLegacyKeysEdge } from "../_shared/bufferShards.ts";
import { AFFILIATE_EMAILS, errorResponse, jsonResponse } from "../_shared/cors.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";

const MONETIZE_STATUS_TTL_SECONDS = 15;
const PROGRESS_EPOCH_TTL_SECONDS = 86400 * 90;
const ADMIN_DISABLED_MESSAGE =
  "Monetization has been disabled for this account by an administrator.";
const CANCELLED_MESSAGE =
  "You have voluntarily opted out of monetization. Your seen count continues to increment normally for community discovery. You can reapply for monetization at any time.";

function normalizeProgressEpochEdge(raw: unknown): string {
  if (raw === null || raw === undefined) return "0";
  const s = String(raw).trim();
  return s !== "" ? s : "0";
}

function parseFiniteNum(raw: unknown): number {
  if (raw === null || raw === undefined || String(raw).trim() === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

async function readProgressEpochEdge(cleanEmail: string): Promise<string> {
  const pipeRes = await upstashPipeline([["GET", `user:progress_epoch:${cleanEmail}`]]).catch(
    () => null,
  );
  if (!Array.isArray(pipeRes)) return "0";
  return normalizeProgressEpochEdge(pipeRes[0]?.result);
}

async function readMonetizationRedisOverlayEdge(
  cleanEmail: string,
  includeStatusCache: boolean,
): Promise<{
  cachedStatus: Record<string, unknown> | null;
  liveClicksDelta: number;
  progressEpoch: string;
  pendingProgressClicks: number;
  pendingAtwDelta: number;
}> {
  const atwKeys = getBufferRoutedAndLegacyKeysEdge(
    "buffer:{atw_score_deltas}",
    cleanEmail,
  );
  const progressKeys = getBufferRoutedAndLegacyKeysEdge(
    "buffer:{user_click_progress}",
    cleanEmail,
  );
  const commands: Array<Array<string | number>> = [];
  if (includeStatusCache) {
    commands.push(["GET", `monetize:status:v2:${cleanEmail}`]);
  }
  commands.push(["GET", `user:live_clicks:v2:${cleanEmail}`]);
  commands.push(["GET", `user:progress_epoch:${cleanEmail}`]);
  for (const k of atwKeys) {
    commands.push(["HGET", k, cleanEmail]);
  }
  for (const k of progressKeys) {
    commands.push(["HGET", k, cleanEmail]);
  }

  const pipeRes = await upstashPipeline(commands).catch(() => null);
  if (!Array.isArray(pipeRes)) {
    return {
      cachedStatus: null,
      liveClicksDelta: 0,
      progressEpoch: "0",
      pendingProgressClicks: 0,
      pendingAtwDelta: 0,
    };
  }

  let idx = 0;
  let cachedStatus: Record<string, unknown> | null = null;
  if (includeStatusCache) {
    const rawCache = pipeRes[idx++]?.result;
    if (typeof rawCache === "string" && rawCache.trim()) {
      try {
        const parsed = JSON.parse(rawCache);
        if (parsed && typeof parsed === "object") {
          cachedStatus = parsed as Record<string, unknown>;
        }
      } catch {}
    }
  }
  const liveClicksDelta = Math.max(0, Math.floor(parseFiniteNum(pipeRes[idx++]?.result)));
  const progressEpoch = normalizeProgressEpochEdge(pipeRes[idx++]?.result);
  let pendingAtwDelta = 0;
  for (let i = 0; i < atwKeys.length; i++) {
    pendingAtwDelta += Math.max(0, parseFiniteNum(pipeRes[idx++]?.result));
  }
  let pendingProgressClicks = 0;
  for (let i = 0; i < progressKeys.length; i++) {
    pendingProgressClicks += Math.max(0, Math.floor(parseFiniteNum(pipeRes[idx++]?.result)));
  }

  return {
    cachedStatus,
    liveClicksDelta,
    progressEpoch,
    pendingProgressClicks,
    pendingAtwDelta,
  };
}

async function invalidateMonetizationCachesEdge(cleanEmail: string): Promise<void> {
  if (!cleanEmail) return;
  const atwKeys = getBufferRoutedAndLegacyKeysEdge(
    "buffer:{atw_score_deltas}",
    cleanEmail,
  );
  const progressKeys = getBufferRoutedAndLegacyKeysEdge(
    "buffer:{user_click_progress}",
    cleanEmail,
  );
  const epochKey = `user:progress_epoch:${cleanEmail}`;
  const resetAtKey = `user:progress_reset_at:${cleanEmail}`;
  await upstashPipeline([
    ["INCR", epochKey],
    ["EXPIRE", epochKey, PROGRESS_EPOCH_TTL_SECONDS],
    ["SET", resetAtKey, String(Date.now()), "EX", PROGRESS_EPOCH_TTL_SECONDS],
    ["DEL", `monetize:status:v2:${cleanEmail}`],
    ["DEL", `monetize:status:${cleanEmail}`],
    ["DEL", `user:profile:${cleanEmail}`],
    ["DEL", `profile:${cleanEmail}`],
    ["DEL", `user:live_clicks:v2:${cleanEmail}`],
    ["DEL", `user:live_clicks:${cleanEmail}`],
    ["DEL", `user:live_atw_score:v2:${cleanEmail}`],
    ["DEL", `monetize:inactivity_sync_cd:${cleanEmail}`],
    ["DEL", `monetize:db_sync_cd:${cleanEmail}`],
    ["DEL", `notif:milestone:v2:monetized:500:${cleanEmail}`],
    ["DEL", `notif:milestone:v2:monetized:500:${cleanEmail}:lock`],
    ["DEL", `notif:milestone:monetized:500:${cleanEmail}`],
    ...atwKeys.map((k) => ["HDEL", k, cleanEmail]),
    ["HDEL", "buffer:user_clicks", cleanEmail],
    ...progressKeys.map((k) => ["HDEL", k, cleanEmail]),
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
  const canReadStatusCache = !preloaded?.hasUser;
  const overlay = await readMonetizationRedisOverlayEdge(cleanEmail, canReadStatusCache);

  if (overlay.cachedStatus && canReadStatusCache) {
    const parsed = { ...overlay.cachedStatus };
    const isExempt = Boolean(parsed.isUnlimited) || AFFILIATE_EMAILS.has(cleanEmail);
    const hasCancelled = Boolean(parsed.hasCancelled ?? parsed.hasCancelledMonetization);
    const isExplicitlyDisabledByAdmin = Boolean(
      parsed.monetizationDisabled ||
        parsed.monetization_disabled ||
        String(parsed.monetized ?? "").trim().toLowerCase() === "no",
    );
    const daysInactive = Number(parsed.daysInactive || 0);
    const isInactivityReset = !isExempt && daysInactive >= 30;
    const hasRawDbClicks =
      parsed.dbClicks !== undefined &&
      parsed.dbClicks !== null &&
      String(parsed.dbClicks).trim() !== "" &&
      Number.isFinite(Number(parsed.dbClicks));
    const cachedClicks = Math.max(0, Math.floor(parseFiniteNum(parsed.clicksCount ?? parsed.clicks ?? 0)));
    const baseClicks = hasRawDbClicks
      ? Math.max(0, Math.floor(Number(parsed.dbClicks)))
      : cachedClicks;
    const liveClicks = isInactivityReset
      ? 0
      : hasCancelled && !isExempt
      ? baseClicks
      : hasRawDbClicks
      ? Math.max(cachedClicks, overlay.liveClicksDelta, baseClicks + overlay.pendingProgressClicks)
      : Math.max(baseClicks, overlay.liveClicksDelta);
    delete parsed.dbClicks;
    const baseScore = isInactivityReset
      ? 0.1
      : parsed.attentionWorthScore !== undefined
      ? Number(parsed.attentionWorthScore)
      : 0.1;
    const safeBaseScore = Number.isFinite(baseScore) && baseScore > 0 ? baseScore : 0.1;
    const effectiveScore = isInactivityReset
      ? 0.1
      : Math.round((safeBaseScore + overlay.pendingAtwDelta) * 10000) / 10000;
    const atw = computeAtwTierDetails({
      email: cleanEmail,
      clicks: isInactivityReset ? 0 : liveClicks,
      attentionWorthScore: effectiveScore,
      currentTier: isInactivityReset ? "ATW1" : (parsed.atwTier as string | undefined),
      isAffiliate: Boolean(parsed.isUnlimited),
      isCareer: false,
    });
    const finalClicks = isInactivityReset ? 0 : liveClicks;
    const targetClicks = atw.isUnlimited
      ? 0
      : atw.effectiveClicks < 500
      ? 500
      : (atw.nextTierClicks ?? 7000);
    const clicksRemaining = atw.isUnlimited
      ? 0
      : Math.max(0, targetClicks - atw.effectiveClicks);
    const isMonetized =
      !hasCancelled &&
      !isExplicitlyDisabledByAdmin &&
      !isInactivityReset &&
      Boolean(parsed.isMonetized || isExempt || atw.effectiveClicks >= 500);

    return {
      ok: true,
      data: {
        ...parsed,
        success: true,
        monetized: isMonetized,
        isMonetized,
        monetizationDisabled: isExplicitlyDisabledByAdmin,
        monetization_disabled: isExplicitlyDisabledByAdmin,
        hasCancelled,
        hasCancelledMonetization: hasCancelled,
        clicks: finalClicks,
        clicksCount: finalClicks,
        clicksRemaining,
        targetClicks,
        requiredClicks: 500,
        atwTier: atw.tier,
        multiplier: atw.tierLevel,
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
        statusMessage:
          hasCancelled
            ? (parsed.statusMessage ?? CANCELLED_MESSAGE)
            : isExplicitlyDisabledByAdmin
            ? (parsed.statusMessage ?? ADMIN_DISABLED_MESSAGE)
            : (parsed.statusMessage ?? null),
      },
    };
  }

  const isMonTombActive = (row: { reason?: unknown; rejoined_at?: unknown } | null | undefined): boolean => {
    if (!row) return false;
    const r = String(row.reason || "").toLowerCase().trim();
    if (r === "admin_perm_banned" || r === "perm_banned" || r === "banned") return true;
    return row.rejoined_at === null || row.rejoined_at === undefined || row.rejoined_at === "";
  };
  const fetchMonTomb = async () => {
    const res = await supabase
      .from("deactivated_users")
      .select("email, reason, rejoined_at")
      .eq("email", cleanEmail)
      .maybeSingle();
    if (
      res?.error &&
      (String(res.error.code || "") === "42703" ||
        String(res.error.code || "") === "PGRST204" ||
        String(res.error.message || "").toLowerCase().includes("rejoined_at"))
    ) {
      return await supabase
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", cleanEmail)
        .maybeSingle();
    }
    return res;
  };
  const [deactRes, userRes] = await Promise.all([
    preloaded?.hasDeact
      ? Promise.resolve({ data: preloaded.deactRow ?? null })
      : fetchMonTomb(),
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

  if (isMonTombActive(tomb) || user?.ad_account_status === "deactivated") {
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
  const isInactivityReset = !isExempt && daysInactive >= 30;
  const hasCancelled = Boolean(user.has_cancelled_monetization);
  const dbClicks = Math.max(0, Number(user.monetization_clicks || 0));
  const clicks = isInactivityReset
    ? 0
    : hasCancelled && !isExempt
    ? dbClicks
    : Math.max(dbClicks, overlay.liveClicksDelta, dbClicks + overlay.pendingProgressClicks);
  const isExplicitlyDisabledByAdmin =
    String(user.monetized ?? "").trim().toLowerCase() === "no";
  const dbMonetizedFlag =
    user.monetized === true ||
    ["true", "yes", "1", "t"].includes(String(user.monetized || "").toLowerCase().trim());
  let isMonetized =
    !hasCancelled &&
    !isExplicitlyDisabledByAdmin &&
    !isInactivityReset &&
    (isExempt || dbMonetizedFlag || clicks >= 500);
  const balance = Number(user.balance || 0);
  const rawBaseDbScore = Number(user.attention_worth_score ?? 0.1);
  const baseDbScore = Number.isFinite(rawBaseDbScore) && rawBaseDbScore > 0 ? rawBaseDbScore : 0.1;
  const score = isInactivityReset
    ? 0.1
    : Math.round((baseDbScore + overlay.pendingAtwDelta) * 10000) / 10000;
  const currentTier = isInactivityReset ? "ATW1" : user.atw_tier;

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

  if (
    !hasCancelled &&
    !isExplicitlyDisabledByAdmin &&
    !isInactivityReset &&
    (isMonetized || atw.effectiveClicks >= 500)
  ) {
    isMonetized = isExempt || isMonetized || atw.effectiveClicks >= 500;
  }

  const targetClicks = atw.isUnlimited
    ? 0
    : atw.effectiveClicks < 500
    ? 500
    : (atw.nextTierClicks ?? 7000);
  const clicksRemaining = atw.isUnlimited
    ? 0
    : Math.max(0, targetClicks - atw.effectiveClicks);

  const responsePayload = {
    success: true,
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
    lastActiveAt: user.last_active_at || null,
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
    statusMessage: hasCancelled
      ? CANCELLED_MESSAGE
      : isExplicitlyDisabledByAdmin
      ? ADMIN_DISABLED_MESSAGE
      : isInactivityReset
      ? "Monetization reset due to 30 days of inactivity"
      : null,
  };

  // Cache DB base score & raw DB click count (without pending deltas) so Web and Edge cache HITs
  // overlay live_clicks / pending progress / pending ATW deltas cleanly without double-counting.
  // Skip caching if a concurrent cancel/resume/admin update bumped user:progress_epoch mid-flight.
  const epochBeforeCacheSet = await readProgressEpochEdge(cleanEmail);
  if (epochBeforeCacheSet === overlay.progressEpoch) {
    const cachePayload = {
      ...responsePayload,
      dbClicks: isInactivityReset ? 0 : dbClicks,
      attentionWorthScore: Math.max(
        0.1,
        Math.round((Number(baseDbScore || 0.1)) * 10000) / 10000,
      ),
    };
    await upstashPipeline([
      [
        "SET",
        `monetize:status:v2:${cleanEmail}`,
        JSON.stringify(cachePayload),
        "EX",
        MONETIZE_STATUS_TTL_SECONDS,
      ],
    ]).catch(() => {});
  }

  return {
    ok: true,
    data: responsePayload,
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
  const fetchResumeTomb = async () => {
    const res = await supabase
      .from("deactivated_users")
      .select("email, reason, rejoined_at")
      .eq("email", cleanEmail)
      .maybeSingle();
    if (
      res?.error &&
      (String(res.error.code || "") === "42703" ||
        String(res.error.code || "") === "PGRST204" ||
        String(res.error.message || "").toLowerCase().includes("rejoined_at"))
    ) {
      return await supabase
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", cleanEmail)
        .maybeSingle();
    }
    return res;
  };
  const [{ data: tomb }, { data: currentUser, error: fetchErr }] = await Promise.all([
    fetchResumeTomb(),
    supabase
      .from("users")
      .select("has_cancelled_monetization, monetized")
      .eq("email", cleanEmail)
      .maybeSingle(),
  ]);
  const tombReason = String(tomb?.reason || "").toLowerCase().trim();
  const isTombActive =
    Boolean(tomb) &&
    (tombReason === "admin_perm_banned" ||
      tombReason === "perm_banned" ||
      tombReason === "banned" ||
      tomb.rejoined_at === null ||
      tomb.rejoined_at === undefined ||
      tomb.rejoined_at === "");
  if (isTombActive) return errorResponse("Account is deactivated.", 403);
  if (fetchErr) {
    return errorResponse("Failed to verify monetization state.", 500);
  }
  if (String(currentUser?.monetized ?? "").trim().toLowerCase() === "no") {
    return errorResponse(
      "Monetization has been disabled for this account by an administrator and cannot be resumed.",
      403,
      { code: "MONETIZATION_DISABLED_BY_ADMIN" },
    );
  }
  if (!currentUser?.has_cancelled_monetization) {
    return errorResponse("Monetization is not cancelled for this account.", 400);
  }

  // deno-lint-ignore no-explicit-any
  let updateQuery: any = supabase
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

  // deno-lint-ignore no-explicit-any
  let updateRes: any;
  if (typeof updateQuery?.or === "function") {
    updateQuery = updateQuery.or("monetized.is.null,monetized.neq.no");
    if (typeof updateQuery?.select === "function") {
      updateRes = await updateQuery.select("email");
      if (!updateRes?.error && Array.isArray(updateRes?.data) && updateRes.data.length === 0) {
        return errorResponse(
          "Monetization has been disabled for this account by an administrator and cannot be resumed.",
          403,
          { code: "MONETIZATION_DISABLED_BY_ADMIN" },
        );
      }
    } else {
      updateRes = await updateQuery;
    }
  } else {
    updateRes = await updateQuery;
  }

  const updateErr = updateRes?.error;
  if (updateErr) {
    console.error("Edge handleResumeMonetization update error:", updateErr.message || updateErr);
    return errorResponse("Failed to resume monetization. Please try again.", 500);
  }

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

  // Unconditionally require verified Wallet PIN (or valid walletUnlockToken)
  const rawToken = body?.walletUnlockToken;
  if (rawToken !== undefined && rawToken !== null && (typeof rawToken !== "string" || rawToken.length > 256)) {
    return errorResponse("Invalid wallet unlock token.", 400);
  }
  const suppliedPin = [body?.pin, body?.walletPin, body?.transactionPin].find(
    (v) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === ""),
  );
  const suppliedUnlockToken =
    typeof rawToken === "string" && rawToken.trim() ? rawToken.trim() : null;
  const pinCheck = await verifyTransactionPinEdge(
    supabase,
    cleanEmail,
    typeof suppliedPin === "string" ? suppliedPin.trim() : null,
    suppliedUnlockToken,
  );
  if (!pinCheck.valid) {
    return errorResponse(
      pinCheck.error || "Invalid Wallet PIN.",
      pinCheck.statusCode || 403,
      {
        ...(pinCheck.code ? { code: pinCheck.code } : {}),
        ...(pinCheck.attemptsLeft !== undefined ? { attemptsLeft: pinCheck.attemptsLeft } : {}),
        ...(pinCheck.retryAfter !== undefined ? { retryAfter: pinCheck.retryAfter } : {}),
      },
    );
  }

  const { data: currentCancelUser, error: cancelFetchErr } = await supabase
    .from("users")
    .select("monetized")
    .eq("email", cleanEmail)
    .maybeSingle();
  if (cancelFetchErr) {
    console.error("Edge handleCancelMonetization fetch error:", cancelFetchErr.message || cancelFetchErr);
    return errorResponse("Failed to verify monetization state.", 500);
  }
  if (String(currentCancelUser?.monetized ?? "").trim().toLowerCase() === "no") {
    return errorResponse(
      "Monetization has been disabled for this account by an administrator.",
      403,
      { code: "MONETIZATION_DISABLED_BY_ADMIN" },
    );
  }

  // deno-lint-ignore no-explicit-any
  let updateQuery: any = supabase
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

  // deno-lint-ignore no-explicit-any
  let updateRes: any;
  if (typeof updateQuery?.or === "function") {
    updateQuery = updateQuery.or("monetized.is.null,monetized.neq.no");
    if (typeof updateQuery?.select === "function") {
      updateRes = await updateQuery.select("email");
      if (!updateRes?.error && Array.isArray(updateRes?.data) && updateRes.data.length === 0) {
        return errorResponse(
          "Monetization has been disabled for this account by an administrator.",
          403,
          { code: "MONETIZATION_DISABLED_BY_ADMIN" },
        );
      }
    } else {
      updateRes = await updateQuery;
    }
  } else {
    updateRes = await updateQuery;
  }

  const updateErr = updateRes?.error;

  if (updateErr) {
    console.error("Edge handleCancelMonetization update error:", updateErr.message || updateErr);
    return errorResponse("Failed to cancel monetization. Please try again.", 500);
  }

  await invalidateMonetizationCachesEdge(cleanEmail);

  return jsonResponse({
    success: true,
    message: "Monetization cancelled successfully.",
  });
}
