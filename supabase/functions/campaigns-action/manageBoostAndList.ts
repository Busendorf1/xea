import { errorResponse, isAdminEmail, jsonResponse } from "../_shared/cors.ts";
import { signBookmarkSendTokenEdge } from "../_shared/bookmarkSendToken.ts";
import { getBookmarkRestrictionStatusEdge } from "../_shared/bookmarkRestrictionGuard.ts";
import { deductWalletAtomic, refundWalletAtomic } from "../_shared/paymentActivation.ts";
import { initializePayment } from "../_shared/payoutProvider.ts";
import {
  evictAdFromRedisCategoryPoolsEdge,
  invalidateAdBudgetCacheEdge,
  invalidateHighlightsPoolCacheEdge,
  invalidateUserCampaignsCacheEdge,
  syncBiddedAdActivationEdge,
} from "../_shared/categoryPool.ts";
import { upstashPipeline } from "../_shared/rateLimit.ts";
import { dbAcquireReplayGuard, dbReleaseReplayGuard } from "../_shared/replayGuardDb.ts";
import { getBufferRoutedAndLegacyKeysEdge } from "../_shared/bufferShards.ts";
import {
  getGeoReadTagsForAdEdge,
  mergeGeoCountMapsEdge,
  normalizeGeoCountMapEdge,
  resolveGeoKeysForShardTagEdge,
  sanitizeGeoRegionMapEdge,
} from "../_shared/geoDistribution.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";
import { evictAdFromEdgeL1FeedCaches } from "./feedAds.ts";
import { invalidateEdgeHighlightsPoolL1 } from "./feedHighlights.ts";
import {
  checkEdgeFinancialSecurityGuards,
  checkEdgeRedisSecurityHold,
} from "../_shared/securityControls.ts";
import { validateSafeUrl } from "../_shared/urlValidation.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";
import { buildEdgeCampaignAnalyticsPayload, computeAdSpendMetricsEdge } from "./analytics.ts";
import { normalizePollCountsEdge, normalizePollOptionsEdge } from "./engagementPollVote.ts";
import { buildBoostPlan } from "./manageBoostPlan.ts";
import {
  ACTIVE_MODERATION_REPORT_STATUSES,
  MODERATION_BOOST_FREEZE_THRESHOLD,
  aggregateModerationReportsByAdEdge,
  evaluateBoostModerationHoldEdge,
} from "../_shared/moderation.ts";

const ALLOWED_BOOST_CALLBACK_HOSTS = new Set([
  "paayh.com",
  "www.paayh.com",
  "app.paayh.com",
  "xea.vercel.app",
]);

function sanitizeEdgeBoostCallbackUrl(rawInput: unknown): string {
  const raw = String(rawInput || "").trim();
  if (!raw || raw.includes("\\")) return "xea-auth://payment-callback";
  if (/^(?:xea-auth|xea|paayh):\/\/[a-zA-Z0-9._\-/:?=&%#]+$/.test(raw)) {
    return raw;
  }
  const supaUrl = (Deno.env.get("SUPABASE_URL") || "").toLowerCase();
  const isProd =
    (Deno.env.get("NODE_ENV") || Deno.env.get("DENO_ENV") || "").toLowerCase() === "production" ||
    Boolean(supaUrl && !supaUrl.includes("localhost") && !supaUrl.includes("127.0.0.1"));
  if (!isProd && /^exp:\/\/[a-zA-Z0-9._\-/:?=&%#]+$/.test(raw)) {
    return raw;
  }
  const checked = validateSafeUrl(raw, { allowRelativePath: false });
  if (checked.valid && checked.sanitized) {
    try {
      const parsed = new URL(checked.sanitized);
      const host = parsed.hostname.toLowerCase();
      if (
        (parsed.protocol === "https:" && ALLOWED_BOOST_CALLBACK_HOSTS.has(host)) ||
        (!isProd && (host === "localhost" || host === "127.0.0.1"))
      ) {
        return parsed.toString();
      }
    } catch {
      // Reject invalid / open-redirect URLs
    }
  }
  return "xea-auth://payment-callback";
}

const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]+$/;

function isMissingBoostRpcErrorEdge(err: unknown, rpcName: string): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: unknown; message?: unknown };
  const code = String(anyErr.code || "").trim();
  if (code === "42883" || code === "PGRST202") return true;
  if (code) return false;
  const msg = String(anyErr.message || "").toLowerCase();
  return (
    msg.includes("could not find the function") ||
    (msg.includes(rpcName.toLowerCase()) && msg.includes("does not exist"))
  );
}

async function sha256HexEdge(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function resolveEdgeBoostCardReplayResponse(
  existingPay: Record<string, unknown>,
  boostRef: string,
  cleanEmail: string,
  targetId: string,
  expectedType: string,
  totalCost: number,
  addImpNum: number,
  addDays: number,
  effectiveCostPerUnit: number,
  dailyRetargetCap: unknown,
  normalizedBoostFreqCap: number | undefined,
  customPriorityNgn: number | undefined,
): Response {
  const existingOwner = String(existingPay.user_email || "").toLowerCase().trim();
  if (existingOwner && existingOwner !== cleanEmail) {
    return errorResponse("Idempotency key conflict.", 409, { code: "IDEMPOTENCY_CONFLICT" });
  }
  const existingStatus = String(existingPay.status || "").toLowerCase().trim();
  const existingMeta =
    existingPay.metadata && typeof existingPay.metadata === "object"
      ? (existingPay.metadata as Record<string, unknown>)
      : {};
  const existingUrl = String(
    existingMeta.paymentUrl || existingMeta.authorization_url || existingMeta.checkout_url || "",
  ).trim();
  if (existingStatus === "success" || existingStatus === "completed" || existingStatus === "activating") {
    return errorResponse("This boost payment has already been completed or is activating.", 409, {
      reference: boostRef,
    });
  }
  if (existingStatus === "pending") {
    const typeMismatch = String(existingPay.type || "").toLowerCase().trim() !== expectedType;
    const amtMismatch = Math.abs(Number(existingPay.amount || 0) - totalCost) > 0.01;
    const exTargetId = String(existingMeta.ad_id ?? existingMeta.highlight_id ?? "").trim();
    const targetMismatch = Boolean(exTargetId && exTargetId !== targetId);
    const impMismatch =
      existingMeta.additional_impressions !== undefined &&
      Number(existingMeta.additional_impressions) !== addImpNum;
    const daysMismatch =
      existingMeta.additional_days !== undefined &&
      Number(existingMeta.additional_days) !== addDays;
    const rateMismatch =
      existingMeta.cost_per_impression !== undefined &&
      Math.abs(Number(existingMeta.cost_per_impression) - effectiveCostPerUnit) > 0.01;
    const retargetMismatch =
      dailyRetargetCap !== undefined &&
      existingMeta.daily_retarget_cap !== undefined &&
      Number(existingMeta.daily_retarget_cap) !== Number(dailyRetargetCap);
    const freqMismatch =
      normalizedBoostFreqCap !== undefined &&
      existingMeta.user_frequency_cap !== undefined &&
      Number(existingMeta.user_frequency_cap) !== normalizedBoostFreqCap;
    const expectedPriorityNgn =
      typeof customPriorityNgn === "number" && Number.isFinite(customPriorityNgn) && customPriorityNgn > 0
        ? customPriorityNgn
        : 0;
    const existingPriorityNgn =
      existingMeta.custom_priority_bid_ngn !== undefined
        ? Number(existingMeta.custom_priority_bid_ngn || 0)
        : 0;
    const priorityMismatch =
      (existingMeta.custom_priority_bid_ngn !== undefined || expectedPriorityNgn > 0) &&
      Math.abs(existingPriorityNgn - expectedPriorityNgn) > 0.01;
    if (
      typeMismatch ||
      amtMismatch ||
      targetMismatch ||
      impMismatch ||
      daysMismatch ||
      rateMismatch ||
      retargetMismatch ||
      freqMismatch ||
      priorityMismatch
    ) {
      return errorResponse("Idempotency key reuse detected with different boost parameters.", 409);
    }
    if (existingUrl) {
      return jsonResponse({
        success: true,
        reused: true,
        requiresCheckout: true,
        paymentMethod: "card",
        paymentUrl: existingUrl,
        authorization_url: existingUrl,
        reference: String(existingMeta.gateway_reference || existingMeta.kora_reference || boostRef),
        boostReference: boostRef,
        totalCost: Number(existingPay.amount || totalCost),
        type: expectedType,
      });
    }
    return errorResponse("Duplicate boost payment initialization is already in progress.", 409, {
      reference: boostRef,
    });
  }
  return errorResponse("Duplicate boost payment initialization is already in progress.", 409, {
    reference: boostRef,
  });
}

export async function handleBoostCampaignOrHighlight(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  action: "boost_ad" | "boost_highlight",
  body: Record<string, unknown>,
): Promise<Response> {
  const targetId = String(body?.adId || body?.ad_id || body?.highlightId || body?.highlight_id || "").trim();
  if (!targetId || targetId.length > 256) {
    return errorResponse(targetId ? "Invalid campaign or highlight ID." : "Campaign or highlight ID is required.", 400);
  }

  const rawIdemKey =
    body?.idempotencyKey !== undefined && body?.idempotencyKey !== null && String(body.idempotencyKey).trim() !== ""
      ? String(body.idempotencyKey).trim()
      : body?.idempotency_key !== undefined && body?.idempotency_key !== null
        ? String(body.idempotency_key).trim()
        : "";
  if (
    rawIdemKey &&
    (rawIdemKey.length < 8 || rawIdemKey.length > 128 || !IDEMPOTENCY_KEY_RE.test(rawIdemKey))
  ) {
    return errorResponse(
      "Invalid idempotency key. Must be 8-128 characters using letters, numbers, '.', '_', ':', or '-'.",
      400,
    );
  }
  const safeIdemKey = rawIdemKey;

  const tableCandidates = action === "boost_ad" ? ["addsactive", "adds", "completed_ads"] : ["newsactive", "news"];
  // deno-lint-ignore no-explicit-any
  let item: any = null;
  let table = tableCandidates[0];
  for (const candidate of tableCandidates) {
    const { data: found, error: findErr } = await supabase.from(candidate).select("*").eq("id", targetId).maybeSingle();
    if (!findErr && found) {
      item = found;
      table = candidate;
      break;
    }
  }

  if (!item) return errorResponse("Campaign not found.", 404);
  if (String(item.user_email || "").toLowerCase().trim() !== cleanEmail) {
    return errorResponse("You do not own this campaign.", 403);
  }
  if (item.is_ad_credit_campaign === true || item.unmonetized_only === true) {
    return errorResponse(
      "Ad-credit campaigns cannot be boosted, bid on, or funded with ad funds.",
      403,
      { code: "AD_CREDIT_NO_BOOST" },
    );
  }

  const stmtRaw = String(item.admin_statement || "").trim();
  const stmt = stmtRaw.toUpperCase();
  const isPausedByAdmin = Boolean(
    stmtRaw &&
      !stmtRaw.startsWith("APPROVED:") &&
      !stmtRaw.toLowerCase().startsWith("status:") &&
      !stmtRaw.startsWith("REJECTED:")
  );
  if (stmt.startsWith("REJECTED:") || stmt.startsWith("BLOCKED:") || isPausedByAdmin || item.is_paused === true) {
    return errorResponse("Moderated, paused, or blocked campaigns cannot be boosted.", 403);
  }
  if (table === "adds" || table === "news") {
    const statusLower = String(item.status || "").toLowerCase().trim();
    const payLower = String(item.payment_status || "").toLowerCase().trim();
    if (
      stmt.startsWith("STATUS:") ||
      statusLower === "pending_review" ||
      statusLower === "rejected" ||
      statusLower === "approved_pending_publish" ||
      payLower === "unpaid" ||
      payLower === "pending" ||
      !item.approved_at
    ) {
      return errorResponse(
        "Boosting Unavailable: Only approved, paid, live (or completed) campaigns can be boosted.",
        400,
      );
    }
  }
  const modReportsQuery = supabase
    .from("ad_reports")
    .select("id, status, reporter_email")
    .eq("ad_id", targetId)
    .in("status", [...ACTIVE_MODERATION_REPORT_STATUSES]);
  const { data: moderationReports } =
    typeof modReportsQuery?.limit === "function"
      ? await modReportsQuery.limit(500)
      : await modReportsQuery;
  const reportRows = Array.isArray(moderationReports) ? moderationReports : [];
  const moderationHold = evaluateBoostModerationHoldEdge(reportRows);
  if (moderationHold.hasActiveReports) {
    return errorResponse(
      moderationHold.hasEscalatedReport
        ? "This campaign has an escalated moderation hold and cannot be boosted until resolved."
        : `This campaign has reached ${moderationHold.distinctPendingReporters} distinct viewer reports (freeze threshold: ${MODERATION_BOOST_FREEZE_THRESHOLD}) and cannot be boosted until moderation review is complete.`,
      403,
    );
  }

  const isAdmin = isAdminEmail(cleanEmail);
  const secGuard = await checkEdgeFinancialSecurityGuards(supabase, cleanEmail, "wallet_pay");
  if (!secGuard.allowed) {
    return errorResponse(
      secGuard.error || "Payments are temporarily restricted.",
      secGuard.statusCode,
      secGuard.code ? { code: secGuard.code } : {},
    );
  }
  let tombRes = await supabase
    .from("deactivated_users")
    .select("email, reason, rejoined_at")
    .eq("email", cleanEmail)
    .maybeSingle();
  if (
    tombRes?.error &&
    (String(tombRes.error.code || "") === "42703" ||
      String(tombRes.error.code || "") === "PGRST204" ||
      String(tombRes.error.message || "").toLowerCase().includes("rejoined_at"))
  ) {
    tombRes = await supabase
      .from("deactivated_users")
      .select("email, reason")
      .eq("email", cleanEmail)
      .maybeSingle();
  }
  const tombRow = tombRes?.data;
  const tombReason = String(tombRow?.reason || "").toLowerCase().trim();
  const isTombActive =
    Boolean(tombRow) &&
    (tombReason === "admin_perm_banned" ||
      tombReason === "perm_banned" ||
      tombReason === "banned" ||
      tombRow.rejoined_at === null ||
      tombRow.rejoined_at === undefined ||
      tombRow.rejoined_at === "");
  if (isTombActive) {
    return errorResponse("Deactivated accounts cannot boost campaigns.", 403);
  }
  // deno-lint-ignore no-explicit-any
  let boostUserRow: any = null;
  let boostUserHasLockCols = false;
  if (!isAdmin) {
    const primaryUserRes = await supabase
      .from("users")
      .select(
        "id, security_hold_until, wallet_pin_hash, passphrase, wallet_pin_failed_attempts, wallet_pin_locked_until",
      )
      .eq("email", cleanEmail)
      .maybeSingle();
    let holdRow = primaryUserRes.data;
    let holdErr = primaryUserRes.error;
    boostUserHasLockCols = !primaryUserRes.error;
    if (
      holdErr &&
      (holdErr.code === "42703" ||
        String(holdErr.message || "").includes("wallet_pin_") ||
        String(holdErr.message || "").includes("security_hold_until"))
    ) {
      boostUserHasLockCols = false;
      const errMsg = String(holdErr.message || "").toLowerCase();
      const missingPinHash = errMsg.includes("wallet_pin_hash");
      const missingHold = errMsg.includes("security_hold_until");
      const fbCols = [
        "id",
        ...(missingHold ? [] : ["security_hold_until"]),
        ...(missingPinHash ? [] : ["wallet_pin_hash"]),
        "passphrase",
      ].join(", ");
      const fb = await supabase
        .from("users")
        .select(fbCols)
        .eq("email", cleanEmail)
        .maybeSingle();
      holdRow = fb.data;
      holdErr = fb.error;
      if (holdErr && holdErr.code === "42703") {
        const fbMin = await supabase
          .from("users")
          .select("id, passphrase")
          .eq("email", cleanEmail)
          .maybeSingle();
        holdRow = fbMin.data;
        holdErr = fbMin.error;
      }
    }
    boostUserRow = holdRow;
    if (holdRow?.id) {
      primeUserIdCacheEdge(cleanEmail, String(holdRow.id));
    }
    const holdState = await checkEdgeRedisSecurityHold(
      cleanEmail,
      holdRow?.security_hold_until,
      !holdErr && Boolean(holdRow && "security_hold_until" in holdRow),
    );
    if (holdState.active) {
      const holdMs = holdState.holdUntilIso ? Date.parse(holdState.holdUntilIso) : NaN;
      const remLabel = Number.isFinite(holdMs)
        ? (() => {
            const diffMs = Math.max(60_000, holdMs - Date.now());
            const mins = Math.ceil(diffMs / 60_000);
            const h = Math.floor(mins / 60);
            const m = mins % 60;
            return h > 0 && m > 0
              ? ` (about ${h}h ${m}m remaining)`
              : h > 0
                ? ` (about ${h}h remaining)`
                : ` (about ${m}m remaining)`;
          })()
        : "";
      return errorResponse(
        `Your account is on a temporary 24-hour security hold following a Wallet PIN reset, PIN change, or phone number change. Withdrawals, outgoing and incoming transfers, and wallet payments are restricted until the hold expires${remLabel}.`,
        403,
        {
          code: "SECURITY_HOLD_ACTIVE",
          ...(holdState.holdUntilIso ? { securityHoldUntil: holdState.holdUntilIso } : {}),
        },
      );
    }
  }
  const plan = await buildBoostPlan(supabase, cleanEmail, isAdmin, action, item, body);
  if (!plan.ok) return plan.response;

  const {
    totalCost,
    effectiveCostPerUnit,
    hlFloorNgn,
    customPriorityNgn,
    addImpNum,
    addDays,
    normalizedBoostFreqCap,
    updateFields,
  } = plan;

  if (!isAdmin && (!Number.isFinite(totalCost) || totalCost <= 0)) {
    return errorResponse("Boost cost must be greater than zero.", 400);
  }

  const paymentMethod = String(body?.paymentMethod || "wallet").toLowerCase();
  if (!isAdmin && paymentMethod !== "wallet") {
    const boostRef = safeIdemKey
      ? `BOOST-${(await sha256HexEdge(`${cleanEmail}:${safeIdemKey}`)).slice(0, 24)}`
      : `BOOST-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
    const expectedType = action === "boost_ad" ? "boost_campaign" : "boost_highlight";
    const baseCallback = sanitizeEdgeBoostCallbackUrl(body?.callbackUrl);
    const sep = baseCallback.includes("?") ? "&" : "?";
    const fullCallback = `${baseCallback}${sep}boost_ref=${encodeURIComponent(boostRef)}&payment_ref=${encodeURIComponent(boostRef)}${
      action === "boost_highlight" ? "&type=boost_highlight&tab=highlights" : "&type=boost_campaign"
    }`;
    const boostMeta: Record<string, unknown> = {
      user_email: cleanEmail,
      ad_id: targetId,
      ...(action === "boost_highlight" ? { highlight_id: targetId } : {}),
      type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
      is_highlight: action === "boost_highlight",
      additional_impressions: addImpNum,
      additional_days: addDays,
      cost_per_impression: effectiveCostPerUnit,
      ...(action === "boost_ad" ? { newCostPerImpression: effectiveCostPerUnit } : {}),
      ...(action === "boost_highlight"
        ? {
            newBidPrice: effectiveCostPerUnit,
            daily_retarget_cap: updateFields.daily_retarget_cap,
            dailyRetargetCap: updateFields.daily_retarget_cap,
            ...(customPriorityNgn && customPriorityNgn > 0
              ? {
                  custom_priority_bid_currency: "NGN",
                  custom_priority_bid_ngn: customPriorityNgn,
                  customPriorityBid: Number(body?.customPriorityBid ?? body?.custom_priority_bid),
                }
              : {}),
            ...(body?.country !== undefined ? { country: body.country } : {}),
            ...(body?.state !== undefined ? { state: body.state } : {}),
            ...(body?.province !== undefined ? { province: body.province } : {}),
            ...(body?.interest !== undefined ? { interest: body.interest } : {}),
          }
        : {}),
      ...(action === "boost_ad" && normalizedBoostFreqCap !== undefined
        ? { user_frequency_cap: normalizedBoostFreqCap }
        : {}),
      ...(action === "boost_ad" && body?.gender ? { gender: body.gender } : {}),
      ...(action === "boost_ad" && body?.country !== undefined ? { country: body.country } : {}),
      ...(action === "boost_ad" && body?.state !== undefined ? { state: body.state } : {}),
      ...(action === "boost_ad" && body?.province !== undefined ? { province: body.province } : {}),
      ...(action === "boost_ad" && body?.industry ? { industry: body.industry } : {}),
      ...(action === "boost_ad" && body?.interest ? { interest: body.interest } : {}),
      currency: "NGN",
      boost_reference: boostRef,
      payment_method: "card",
    };

    const pendingMetadata: Record<string, unknown> = {
      ...boostMeta,
      currency: "NGN",
    };

    // Persist pending payment row BEFORE calling initializePayment so no checkout URL is minted without a DB record
    const boostUserId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
    let retryingFailedBoost = false;
    if (safeIdemKey) {
      const { data: existingPay } = await supabase
        .from("payments")
        .select("user_email, status, type, amount, metadata")
        .eq("reference", boostRef)
        .maybeSingle();
      if (existingPay) {
        const existingStatus = String(existingPay.status || "").toLowerCase().trim();
        if (existingStatus === "failed") {
          const existingOwner = String(existingPay.user_email || "").toLowerCase().trim();
          if (existingOwner && existingOwner !== cleanEmail) {
            return errorResponse("Idempotency key conflict.", 409, { code: "IDEMPOTENCY_CONFLICT" });
          }
          retryingFailedBoost = true;
        } else {
          return resolveEdgeBoostCardReplayResponse(
            existingPay as Record<string, unknown>,
            boostRef,
            cleanEmail,
            targetId,
            expectedType,
            totalCost,
            addImpNum,
            addDays,
            effectiveCostPerUnit,
            action === "boost_highlight" ? updateFields.daily_retarget_cap : undefined,
            action === "boost_ad" ? normalizedBoostFreqCap : undefined,
            action === "boost_highlight" ? customPriorityNgn : undefined,
          );
        }
      }
    }

    let cardPayErr: { code?: string; message?: string } | null = null;
    if (retryingFailedBoost) {
      const updRes = await supabase
        .from("payments")
        .update({
          amount: totalCost,
          status: "pending",
          type: expectedType,
          description: `Card payment boost top-up (${action})`,
          metadata: pendingMetadata,
        })
        .eq("reference", boostRef)
        .eq("user_email", cleanEmail)
        .eq("status", "failed")
        .select("reference")
        .maybeSingle();
      cardPayErr = updRes.error;
      if (!cardPayErr && !updRes.data) {
        const { data: raced } = await supabase
          .from("payments")
          .select("user_email, status, type, amount, metadata")
          .eq("reference", boostRef)
          .maybeSingle();
        if (raced) {
          return resolveEdgeBoostCardReplayResponse(
            raced as Record<string, unknown>,
            boostRef,
            cleanEmail,
            targetId,
            expectedType,
            totalCost,
            addImpNum,
            addDays,
            effectiveCostPerUnit,
            action === "boost_highlight" ? updateFields.daily_retarget_cap : undefined,
            action === "boost_ad" ? normalizedBoostFreqCap : undefined,
            action === "boost_highlight" ? customPriorityNgn : undefined,
          );
        }
        return errorResponse("Duplicate boost payment initialization is already in progress.", 409, {
          reference: boostRef,
        });
      }
    } else {
      const insRes = await supabase.from("payments").insert([
        {
          user_email: cleanEmail,
          ...(boostUserId ? { user_id: boostUserId } : {}),
          reference: boostRef,
          amount: totalCost,
          status: "pending",
          type: expectedType,
          description: `Card payment boost top-up (${action})`,
          metadata: pendingMetadata,
        },
      ]);
      cardPayErr = insRes.error;
    }
    if (cardPayErr) {
      if (safeIdemKey && String(cardPayErr.code || "") === "23505") {
        const { data: raced } = await supabase
          .from("payments")
          .select("user_email, status, type, amount, metadata")
          .eq("reference", boostRef)
          .maybeSingle();
        if (raced) {
          return resolveEdgeBoostCardReplayResponse(
            raced as Record<string, unknown>,
            boostRef,
            cleanEmail,
            targetId,
            expectedType,
            totalCost,
            addImpNum,
            addDays,
            effectiveCostPerUnit,
            action === "boost_highlight" ? updateFields.daily_retarget_cap : undefined,
            action === "boost_ad" ? normalizedBoostFreqCap : undefined,
            action === "boost_highlight" ? customPriorityNgn : undefined,
          );
        }
        return errorResponse("Duplicate boost payment initialization is already in progress.", 409, {
          reference: boostRef,
        });
      }
      console.error("boost card payments.insert failed:", cardPayErr.message || cardPayErr);
      return errorResponse("Failed to record boost payment session. Please try again.", 500);
    }

    const markPendingFailed = async () => {
      try {
        const { error: failUpdErr } = await supabase
          .from("payments")
          .update({ status: "failed" })
          .eq("reference", boostRef)
          .eq("status", "pending");
        if (failUpdErr) {
          console.error("boost card payments mark failed error:", failUpdErr.message || failUpdErr);
        }
      } catch (failThrowErr) {
        console.error("boost card payments mark failed threw:", failThrowErr);
      }
    };

    let initRes: {
      success?: boolean;
      authorization_url?: string;
      reference?: string;
      provider?: string;
      error?: string;
    };
    try {
      initRes = await initializePayment({
        email: cleanEmail,
        amount: totalCost,
        reference: boostRef,
        callbackUrl: fullCallback,
        metadata: boostMeta,
        customerName: cleanEmail.split("@")[0] || "Paayh Advertiser",
      });
    } catch (initThrowErr) {
      console.error("boost card initializePayment threw:", initThrowErr, { boostRef });
      await markPendingFailed();
      return errorResponse("Failed to initialize payment gateway.", 502);
    }

    if (!initRes.success || !initRes.authorization_url) {
      await markPendingFailed();
      return errorResponse(initRes.error || "Failed to initialize payment gateway.", 502);
    }

    try {
      const boundMeta: Record<string, unknown> = {
        ...pendingMetadata,
        provider: initRes.provider,
        paymentUrl: initRes.authorization_url,
        authorization_url: initRes.authorization_url,
        ...(initRes.reference && initRes.reference !== boostRef
          ? {
              kora_reference: initRes.reference,
              gateway_reference: initRes.reference,
            }
          : {}),
      };
      const { error: bindErr } = await supabase
        .from("payments")
        .update({ metadata: boundMeta })
        .eq("reference", boostRef);
      if (bindErr) {
        console.error("boost card payments metadata bind error:", bindErr.message || bindErr, {
          boostRef,
          gatewayRef: initRes.reference,
        });
      }
    } catch (bindThrowErr) {
      console.error("boost card payments metadata bind threw:", bindThrowErr, {
        boostRef,
        gatewayRef: initRes.reference,
      });
    }

    return jsonResponse({
      success: true,
      requiresCheckout: true,
      paymentMethod: "card",
      paymentUrl: initRes.authorization_url,
      authorization_url: initRes.authorization_url,
      reference: initRes.reference || boostRef,
      boostReference: boostRef,
      totalCost,
      type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
    });
  }

  const effectiveCost = isAdmin && totalCost === 0 ? 0 : totalCost;
  if (!(isAdmin && effectiveCost <= 0)) {
    const rawUnlockToken = body?.walletUnlockToken;
    if (
      rawUnlockToken !== undefined &&
      rawUnlockToken !== null &&
      (typeof rawUnlockToken !== "string" || rawUnlockToken.length > 256)
    ) {
      return errorResponse("Invalid wallet unlock token.", 400);
    }
    const walletUnlockToken =
      typeof rawUnlockToken === "string" && rawUnlockToken.trim()
        ? rawUnlockToken.trim()
        : undefined;
    const pin = body?.pin ?? body?.walletPin ?? body?.transactionPin;
    const pinCheck = await verifyTransactionPinEdge(
      supabase,
      cleanEmail,
      pin,
      walletUnlockToken,
      boostUserRow
        ? {
            preFetchedUser: boostUserRow as Record<string, unknown>,
            hasLockCols: boostUserHasLockCols,
          }
        : undefined,
    );
    if (!pinCheck.valid) {
      return errorResponse(pinCheck.error || "Invalid Wallet PIN.", pinCheck.statusCode, {
        ...(pinCheck.code ? { code: pinCheck.code } : {}),
        attemptsLeft: pinCheck.attemptsLeft,
        retryAfter: pinCheck.retryAfter,
      });
    }
  }

  const RELEASE_OWNED_LOCK_LUA =
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
  const hasRedisConfig = Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
  const edgeEnv = (
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("NODE_ENV") ||
    ""
  ).toLowerCase().trim();
  const isEdgeProd =
    edgeEnv === "production" ||
    edgeEnv === "prod" ||
    (edgeEnv !== "development" &&
      edgeEnv !== "dev" &&
      edgeEnv !== "test" &&
      edgeEnv !== "local" &&
      (Boolean(Deno.env.get("DENO_DEPLOYMENT_ID")) ||
        (Deno.env.get("SUPABASE_URL") || "").toLowerCase().includes(".supabase.co")));
  const boostLockKey = `lock:boost:${targetId}`;
  const boostLockOwner = crypto.randomUUID();
  const walletLockKey = `lock:wallet:${cleanEmail}`;
  const walletLockOwner = crypto.randomUUID();
  let boostLockAcquired = false;
  let boostLockInDb = false;
  let walletLockAcquired = false;
  let walletLockInDb = false;

  const isValidLockEntry = (pipe: unknown): pipe is Array<{ result?: unknown; error?: string }> =>
    Array.isArray(pipe) &&
    pipe.length >= 1 &&
    Boolean(pipe[0]) &&
    typeof pipe[0] === "object" &&
    !Array.isArray(pipe[0]) &&
    !(pipe[0] as { error?: unknown }).error &&
    "result" in pipe[0];

  const lockPipe = await upstashPipeline([["SET", boostLockKey, boostLockOwner, "NX", "EX", 60]]).catch(() => null);
  if (!isValidLockEntry(lockPipe)) {
    if (!lockPipe && !hasRedisConfig && !isEdgeProd) {
      // Non-Redis dev/test environment keeps existing lock-optional behavior
    } else {
      const dbBoostLock = await dbAcquireReplayGuard(supabase, {
        setNx: [{ key: boostLockKey, value: boostLockOwner, ttlSeconds: 60 }],
      });
      if (dbBoostLock.ok) {
        boostLockAcquired = true;
        boostLockInDb = true;
      } else if (!dbBoostLock.unavailable) {
        return errorResponse(
          "A boost for this campaign is already being processed. Please wait a few seconds.",
          409,
        );
      } else {
        return errorResponse(
          "Boost service is temporarily unavailable. Please try again in a moment.",
          503,
        );
      }
    }
  } else if (lockPipe[0].result !== "OK") {
    return errorResponse(
      "A boost for this campaign is already being processed. Please wait a few seconds.",
      409,
    );
  } else {
    boostLockAcquired = true;
  }

  try {
    if (effectiveCost > 0) {
      const walletLockPipe = await upstashPipeline([
        ["SET", walletLockKey, walletLockOwner, "NX", "EX", 60],
      ]).catch(() => null);
      if (!isValidLockEntry(walletLockPipe)) {
        if (!walletLockPipe && !hasRedisConfig && !isEdgeProd) {
          // Non-Redis dev/test environment keeps existing lock-optional behavior
        } else {
          const dbWalletLock = await dbAcquireReplayGuard(supabase, {
            setNx: [{ key: walletLockKey, value: walletLockOwner, ttlSeconds: 60 }],
          });
          if (dbWalletLock.ok) {
            walletLockAcquired = true;
            walletLockInDb = true;
          } else if (!dbWalletLock.unavailable) {
            return errorResponse(
              "Another wallet transaction is currently in progress. Please wait a moment.",
              409,
            );
          } else {
            return errorResponse(
              "Boost service is temporarily unavailable. Please try again in a moment.",
              503,
            );
          }
        }
      } else if (walletLockPipe[0].result !== "OK") {
        return errorResponse(
          "Another wallet transaction is currently in progress. Please wait a moment.",
          409,
        );
      } else {
        walletLockAcquired = true;
      }
    }

    const boostRef = safeIdemKey
      ? `wallet_boost_${(await sha256HexEdge(`${cleanEmail}:${safeIdemKey}`)).slice(0, 24)}`
      : `wallet_boost_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
    let newBalance: number | undefined = undefined;
    if (effectiveCost > 0) {
      const deduction = await deductWalletAtomic(supabase, cleanEmail, effectiveCost, action, boostRef);
      if (!deduction.success) {
        const status =
          deduction.code === "IDEMPOTENCY_CONFLICT"
            ? 409
            : deduction.code === "SECURITY_HOLD" || deduction.code === "ACCOUNT_RESTRICTED"
              ? 403
              : deduction.code === "LOCK_TIMEOUT" || deduction.rpcFailed
                ? 503
                : 400;
        return errorResponse(
          deduction.error || "Insufficient fund",
          status,
          {
            ...(deduction.code ? { code: deduction.code } : {}),
            ...(deduction.rpcFailed ? { needsReconciliation: true, reference: boostRef } : {}),
          },
        );
      }
      if (deduction.alreadyProcessed) {
        return errorResponse(
          "Duplicate boost request detected. This boost was already processed.",
          409,
          { already_processed: true, reference: boostRef },
        );
      }
      newBalance = deduction.newBalance;
    }

    let authoritativeIndustry: unknown = updateFields?.industry ?? item?.industry;
    let authoritativeCpi: unknown = updateFields?.cost_per_impression ?? effectiveCostPerUnit;
    let authoritativeBid: unknown = updateFields?.bid_price ?? effectiveCostPerUnit;
    let authoritativeIsBidded: unknown = updateFields?.is_bidded ?? item?.is_bidded;
    let exitedRollover =
      action === "boost_ad" &&
      Boolean(item?.is_rollover) &&
      updateFields?.is_rollover === false;
    let authoritativeIsAdminPost = Boolean(
      isAdmin || item?.is_admin_post || updateFields?.is_admin_post,
    );

    const applyError = await (async () => {
      const targetingPatch: Record<string, unknown> =
        action === "boost_ad"
          ? {
              ...(normalizedBoostFreqCap !== undefined ? { user_frequency_cap: normalizedBoostFreqCap } : {}),
              ...(body?.gender ? { gender: body.gender } : {}),
              ...(body?.country !== undefined ? { country: body.country } : {}),
              ...(body?.state !== undefined ? { state: body.state } : {}),
              ...(body?.province !== undefined ? { province: body.province } : {}),
              ...(body?.industry ? { industry: Array.isArray(body.industry) ? body.industry : [body.industry] } : {}),
              ...(body?.interest ? { interest: Array.isArray(body.interest) ? body.interest : [body.interest] } : {}),
            }
          : {
              ...(body?.country !== undefined ? { country: body.country } : {}),
              ...(body?.state !== undefined ? { state: body.state } : {}),
              ...(body?.province !== undefined ? { province: body.province } : {}),
              ...(body?.interest
                ? { interest: Array.isArray(body.interest) ? body.interest[0] : body.interest }
                : {}),
            };

      if (typeof supabase?.rpc === "function") {
        const rpcName = action === "boost_ad" ? "apply_ad_boost_atomic" : "apply_highlight_boost_atomic";
        const rpcArgs =
          action === "boost_ad"
            ? {
                p_ad_id: targetId,
                p_user_email: cleanEmail,
                p_source_table: table,
                p_add_impressions: addImpNum,
                p_add_days: addDays,
                p_boost_amount: authoritativeIsAdminPost ? 0 : Math.max(0, effectiveCost),
                p_new_cpi: authoritativeIsAdminPost ? 0 : Math.max(0, effectiveCostPerUnit),
                p_is_bidded: Boolean(updateFields?.is_bidded ?? item?.is_bidded),
                p_is_admin_post: authoritativeIsAdminPost,
                p_patch: targetingPatch,
                p_reference: boostRef,
              }
            : {
                p_highlight_id: targetId,
                p_user_email: cleanEmail,
                p_source_table: table === "news" ? "news" : "newsactive",
                p_add_days: addDays,
                p_boost_amount: authoritativeIsAdminPost ? 0 : Math.max(0, effectiveCost),
                p_new_bid_price: authoritativeIsAdminPost ? 0 : Math.max(0, effectiveCostPerUnit),
                p_floor_ngn: Math.max(0, Number(hlFloorNgn ?? 0)),
                p_is_bidded: Boolean(updateFields?.is_bidded ?? item?.is_bidded),
                p_daily_retarget_cap: Math.max(
                  1,
                  Math.min(3, Math.floor(Number(updateFields?.daily_retarget_cap ?? item?.daily_retarget_cap ?? 1))),
                ),
                p_is_admin_post: authoritativeIsAdminPost,
                p_patch: targetingPatch,
                p_reference: boostRef,
              };
        const rpcRes = await supabase.rpc(rpcName, rpcArgs);
        if (!rpcRes?.error) {
          if (rpcRes?.data && rpcRes.data.success === false) {
            return { message: String(rpcRes.data.error || "Atomic boost RPC failed") };
          }
          if (action === "boost_ad" && rpcRes?.data && typeof rpcRes.data === "object") {
            if (rpcRes.data.industry !== undefined) authoritativeIndustry = rpcRes.data.industry;
            if (rpcRes.data.cost_per_impression !== undefined) authoritativeCpi = rpcRes.data.cost_per_impression;
            if (rpcRes.data.bid_price !== undefined) authoritativeBid = rpcRes.data.bid_price;
            if (rpcRes.data.is_bidded !== undefined) authoritativeIsBidded = rpcRes.data.is_bidded;
            if (rpcRes.data.is_admin_post !== undefined) authoritativeIsAdminPost = Boolean(rpcRes.data.is_admin_post);
            if (rpcRes.data.exited_rollover === true) exitedRollover = true;
          }
          return null;
        }
        if (!isMissingBoostRpcErrorEdge(rpcRes.error, rpcName)) {
          return rpcRes.error;
        }
      }

      if (table === "completed_ads") {
        const nowIso = new Date().toISOString();
        const prevExtUsed = Math.max(0, Math.min(30, Math.floor(Number(item?.extension_days_used || 0))));
        const rawBaseDays = Math.max(1, Math.floor(Number(item?.campaign_days || 1)));
        const baseReactivateDays =
          prevExtUsed > 0
            ? Math.max(1, Math.min(90, rawBaseDays - prevExtUsed))
            : Math.min(365, rawBaseDays);
        const reactivateAddDays = Math.max(0, Math.floor(Number(addDays || 0)));
        const reactivateDays =
          reactivateAddDays > 0
            ? Math.min(prevExtUsed > 0 ? 90 : 365, baseReactivateDays + reactivateAddDays)
            : baseReactivateDays;
        const reactivateOwnerId = await resolveUserIdByEmailEdge(supabase, cleanEmail).catch(() => null);
        const resetFields = {
          campaign_days: reactivateDays,
          scheduled_start_at: null,
          scheduled_end_at: new Date(Date.now() + reactivateDays * 86_400_000).toISOString(),
          extension_days_used: 0,
          allow_new_signups: false,
          allow_smart_broadening: true,
          broadening_control_updated_at: null,
          rollover_balance: 0,
          daily_impression_count: 0,
          last_reset_date: null,
          completed_at: null,
          is_paused: false,
          approved_at: nowIso,
          created_at: nowIso,
          is_rollover: false,
          broadening_stage: 0,
          rollover_started_at: null,
          rollover_notified_at: null,
        };
        const reactivated = {
          ...item,
          ...updateFields,
          ...(reactivateOwnerId ? { user_id: reactivateOwnerId } : {}),
          ...resetFields,
        };
        const { error: upErr } = await supabase.from("addsactive").upsert([reactivated]);
        if (upErr) return upErr;
        const [addsSettled, delCompletedSettled, delLegacySettled] = await Promise.allSettled([
          Promise.resolve().then(() => supabase.from("adds").update({ ...updateFields, ...resetFields }).eq("id", targetId)),
          Promise.resolve().then(() => supabase.from("completed_ads").delete().eq("id", targetId)),
          Promise.resolve().then(() => supabase.from("addscompleted").delete().eq("id", targetId)),
        ]);
        const addsErr =
          addsSettled.status === "rejected" ? addsSettled.reason : addsSettled.value?.error;
        if (addsErr) {
          console.error("boost completed_ads mirror adds.update failed:", addsErr?.message || addsErr, {
            targetId,
            action,
            boostRef,
          });
        }
        const delCompletedErr =
          delCompletedSettled.status === "rejected"
            ? delCompletedSettled.reason
            : delCompletedSettled.value?.error;
        if (delCompletedErr) {
          console.error("boost completed_ads delete failed after reactivation:", delCompletedErr?.message || delCompletedErr, {
            targetId,
            action,
            boostRef,
          });
        }
        const delLegacyErr =
          delLegacySettled.status === "rejected"
            ? delLegacySettled.reason
            : delLegacySettled.value?.error;
        if (delLegacyErr && String((delLegacyErr as { code?: unknown })?.code || "") !== "42P01") {
          console.warn("⚠️ boost addscompleted cleanup notice:", delLegacyErr);
        }
        return null;
      }
      const { error: updErr } = await supabase.from(table).update(updateFields).eq("id", targetId);
      if (!updErr && action === "boost_ad") {
        const peer = table === "addsactive" ? "adds" : "addsactive";
        try {
          const { error: peerErr } = await supabase.from(peer).update(updateFields).eq("id", targetId);
          if (peerErr) {
            console.error(`boost peer ${peer}.update failed:`, peerErr?.message || peerErr, {
              targetId,
              table,
              peer,
              action,
              boostRef,
            });
          }
        } catch (peerThrowErr) {
          console.error(`boost peer ${peer}.update failed:`, (peerThrowErr as Error)?.message || peerThrowErr, {
            targetId,
            table,
            peer,
            action,
            boostRef,
          });
        }
      } else if (!updErr && action === "boost_highlight") {
        const peer = table === "newsactive" ? "news" : "newsactive";
        try {
          const { error: peerErr } = await supabase.from(peer).update(updateFields).eq("id", targetId);
          if (peerErr) {
            console.error(`boost peer ${peer}.update failed:`, peerErr?.message || peerErr, {
              targetId,
              table,
              peer,
              action,
              boostRef,
            });
          }
        } catch (peerThrowErr) {
          console.error(`boost peer ${peer}.update failed:`, (peerThrowErr as Error)?.message || peerThrowErr, {
            targetId,
            table,
            peer,
            action,
            boostRef,
          });
        }
      }
      return updErr;
    })();

    if (applyError) {
      let refundSucceeded = effectiveCost <= 0;
      if (effectiveCost > 0) {
        try {
          const refundRes = await refundWalletAtomic(
            supabase,
            cleanEmail,
            effectiveCost,
            `${action}_rollback`,
            boostRef,
          );
          if (refundRes?.success) {
            refundSucceeded = true;
          } else {
            console.error(
              JSON.stringify({
                level: "critical",
                event: "boost_refund_failed",
                reference: boostRef,
                targetId,
                action,
                amount: effectiveCost,
                error: refundRes?.error || "Refund RPC returned unsuccessful",
                timestamp: new Date().toISOString(),
              }),
            );
          }
        } catch (refundErr) {
          console.error(
            JSON.stringify({
              level: "critical",
              event: "boost_refund_failed",
              reference: boostRef,
              targetId,
              action,
              amount: effectiveCost,
              error: refundErr instanceof Error ? refundErr.message : String(refundErr),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      }
      return errorResponse(
        effectiveCost <= 0
          ? "Failed to update campaign during boost."
          : refundSucceeded
            ? "Failed to update campaign during boost; wallet refunded."
            : "Failed to update campaign during boost. Your refund is queued for immediate reconciliation; please check your statement or contact support.",
        500,
        effectiveCost > 0 && !refundSucceeded
          ? { needsReconciliation: true, reference: boostRef }
          : {},
      );
    }

    const boostUserId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
    let ledgerSyncPending = false;
    let walletPayErr: { code?: unknown; message?: string } | null = null;
    const payRow = {
      user_email: cleanEmail,
      ...(boostUserId ? { user_id: boostUserId } : {}),
      reference: boostRef,
      amount: effectiveCost,
      status: "success",
      type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
      description: effectiveCost === 0 && isAdmin ? `Admin free boost (${action})` : `Wallet boost (${action})`,
      metadata: {
        ad_id: action === "boost_ad" ? targetId : undefined,
        highlight_id: action === "boost_highlight" ? targetId : undefined,
        amount: effectiveCost,
        currency: "NGN",
        is_admin_post: isAdmin || undefined,
      },
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await supabase.from("payments").insert([payRow]);
        if (!res?.error) {
          walletPayErr = null;
          break;
        }
        if (String((res.error as { code?: unknown })?.code || "") === "23505") {
          walletPayErr = null;
          break;
        }
        walletPayErr = res.error;
      } catch (insThrow) {
        walletPayErr = { message: insThrow instanceof Error ? insThrow.message : String(insThrow) };
      }
    }
    if (walletPayErr) {
      ledgerSyncPending = true;
      console.error(
        JSON.stringify({
          level: "critical",
          event: "boost_payment_log_failed",
          reference: boostRef,
          action,
          targetId,
          userEmail: cleanEmail,
          amount: effectiveCost,
          error: walletPayErr.message || String(walletPayErr),
          timestamp: new Date().toISOString(),
        }),
      );
      await upstashPipeline([
        [
          "LPUSH",
          "reconciliation:missing_boost_payments",
          JSON.stringify({
            reference: boostRef,
            targetId,
            userEmail: cleanEmail,
            amount: effectiveCost,
            type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
            createdAt: new Date().toISOString(),
          }),
        ],
      ]).catch(() => null);
    }

    // Balanced double-entry ledger write on paid wallet boosts (user -> platform@paayh.com).
    const amountKobo = Math.round(effectiveCost * 100);
    if (amountKobo > 0 && typeof supabase?.rpc === "function") {
      try {
        const ledgerRes = await supabase.rpc("write_double_entry_ledger_pair", {
          p_base_reference: boostRef,
          p_sender_email: cleanEmail,
          p_recipient_email: "platform@paayh.com",
          p_amount_kobo: amountKobo,
          p_sender_user_id: boostUserId || null,
          p_recipient_user_id: null,
          // Pass NULL for sender snapshot balance to avoid stale overwrites under concurrent
          // wallet operations and prevent undefined->0 wipes (matches claimFallback.ts).
          p_sender_balance_kobo: null,
          p_recipient_balance_kobo: null,
          p_metadata: {
            source: "wallet_boost_edge",
            type: action === "boost_ad" ? "boost_campaign" : "boost_highlight",
            target_id: targetId,
            is_highlight: action === "boost_highlight",
          },
        });
        if (
          ledgerRes?.error &&
          !isMissingBoostRpcErrorEdge(ledgerRes.error, "write_double_entry_ledger_pair")
        ) {
          ledgerSyncPending = true;
          console.error(
            JSON.stringify({
              level: "critical",
              event: "boost_ledger_pair_write_failed",
              reference: boostRef,
              targetId,
              userEmail: cleanEmail,
              amountKobo,
              action,
              error: ledgerRes.error.message || String(ledgerRes.error),
              timestamp: new Date().toISOString(),
            }),
          );
        }
      } catch (ledgerThrow) {
        ledgerSyncPending = true;
        console.error(
          JSON.stringify({
            level: "critical",
            event: "boost_ledger_pair_write_failed",
            reference: boostRef,
            targetId,
            userEmail: cleanEmail,
            amountKobo,
            action,
            error: ledgerThrow instanceof Error ? ledgerThrow.message : String(ledgerThrow),
            timestamp: new Date().toISOString(),
          }),
        );
      }
    }

    const effectiveIsAdminPost = authoritativeIsAdminPost;
    if (action === "boost_ad") {
      evictAdFromEdgeL1FeedCaches(targetId);
      const boostCountries = [item?.country, updateFields?.country]
        .flatMap((c) => (Array.isArray(c) ? c : [c]))
        .map((c) => (typeof c === "string" ? c.trim() : ""))
        .filter(Boolean)
        .join(",");
      // Evict stale ad detail / pool / old bid ZSET entries FIRST, then re-ZADD authoritative bid.
      await evictAdFromRedisCategoryPoolsEdge(targetId, {
        adType: item?.ad_type,
        isAdminPost: effectiveIsAdminPost,
        country: boostCountries || null,
      });
      await invalidateAdBudgetCacheEdge(targetId);
      const boostCacheCmds: Array<Array<string | number>> = [
        ["INCR", "feed:pool:version"],
        ["INCR", "admin:campaigns:version"],
      ];
      if (exitedRollover) {
        boostCacheCmds.unshift(["DEL", `rollover:notified:${targetId}`]);
      }
      await upstashPipeline(boostCacheCmds, 600).catch(() => null);
      if (effectiveIsAdminPost && !item?.is_admin_post) {
        // Also evict the ad's prior non-admin category pool/bid ZSETs and stale bidded_ads row.
        await evictAdFromRedisCategoryPoolsEdge(targetId, {
          adType: item?.ad_type,
          isAdminPost: false,
          country: boostCountries || null,
        });
        if (item?.is_bidded) {
          try {
            const delBidRes = await supabase.from("bidded_ads").delete().eq("ad_id", targetId);
            if (delBidRes?.error) {
              console.warn("⚠️ bidded_ads admin-flip cleanup warning:", delBidRes.error);
            }
          } catch (delBidErr) {
            console.warn("⚠️ bidded_ads admin-flip cleanup error:", delBidErr);
          }
        }
      }
      await syncBiddedAdActivationEdge(supabase, {
        adId: targetId,
        userEmail: cleanEmail,
        adType: item?.ad_type,
        industry: authoritativeIndustry,
        costPerImpression: authoritativeCpi as number | string | null | undefined,
        bidPrice: authoritativeBid as number | string | null | undefined,
        isBidded: Boolean(authoritativeIsBidded),
        isAdminPost: effectiveIsAdminPost,
      });
    } else {
      invalidateEdgeHighlightsPoolL1();
      await invalidateHighlightsPoolCacheEdge(targetId);
    }

    await invalidateUserCampaignsCacheEdge(cleanEmail);
    if (effectiveCost > 0) {
      await upstashPipeline([
        ["DEL", `user:profile:${cleanEmail}`],
        ["DEL", `profile:${cleanEmail}`],
        ["INCR", `statement:ver:${cleanEmail}`],
      ]).catch(() => null);
    }

    return jsonResponse({
      success: true,
      paymentMethod: "wallet",
      reference: boostRef,
      totalCost: effectiveCost,
      boostedAmount: effectiveCost,
      boostedAt: new Date().toISOString(),
      newBalance,
      ...(ledgerSyncPending ? { ledgerSyncPending: true } : {}),
      message: "Boost applied successfully!",
    });
  } finally {
    const unlockCommands: Array<Array<string | number>> = [];
    const dbReleases: Array<Promise<void>> = [];
    if (walletLockAcquired) {
      if (walletLockInDb) {
        dbReleases.push(dbReleaseReplayGuard(supabase, [walletLockKey], walletLockOwner));
      } else {
        unlockCommands.push(["EVAL", RELEASE_OWNED_LOCK_LUA, 1, walletLockKey, walletLockOwner]);
      }
    }
    if (boostLockAcquired) {
      if (boostLockInDb) {
        dbReleases.push(dbReleaseReplayGuard(supabase, [boostLockKey], boostLockOwner));
      } else {
        unlockCommands.push(["EVAL", RELEASE_OWNED_LOCK_LUA, 1, boostLockKey, boostLockOwner]);
      }
    }
    if (unlockCommands.length > 0) {
      await upstashPipeline(unlockCommands).catch(() => null);
    }
    if (dbReleases.length > 0) {
      await Promise.allSettled(dbReleases);
    }
  }
}

const EDGE_CAMPAIGNS_CACHE_PREFIX = "edge:campaigns:v1:";
const EDGE_CAMPAIGNS_CACHE_TTL_SEC = 30;
const DEFAULT_EDGE_CAMPAIGNS_PAGE_SIZE = 50;
const MAX_EDGE_CAMPAIGNS_PAGE_SIZE = 100;
const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

// Narrow explicit projections to avoid blind select("*") bloat while preserving all UI/boost fields.
const AD_LIST_SELECT_COLUMNS = [
  "id",
  "user_id",
  "user_email",
  "ad_type",
  "ad_content",
  "ad_media",
  "hls_url",
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "custom_sponsor_name",
  "custom_sponsor_handle",
  "custom_sponsor_logo",
  "product_name",
  "product_price",
  "product_cta_type",
  "product_cta_link",
  "action_phone",
  "action_whatsapp",
  "action_email",
  "action_website",
  "action_ios",
  "action_android",
  "action_watch_now",
  "ad_action_buttons",
  "impressions",
  "impression_count",
  "mutual_impression_count",
  "mutual_targets",
  "mutual_target_count",
  "mutual_adds_count",
  "daily_impression_cap",
  "daily_impression_count",
  "last_reset_date",
  "user_frequency_cap",
  "campaign_days",
  "scheduled_start_at",
  "scheduled_end_at",
  "expires_at",
  "is_rollover",
  "rollover_started_at",
  "rollover_notified_at",
  "broadening_stage",
  "extension_days_used",
  "allow_new_signups",
  "allow_smart_broadening",
  "broadening_control_updated_at",
  "rollover_balance",
  "created_at",
  "approved_at",
  "completed_at",
  "status",
  "payment_status",
  "admin_statement",
  "is_paused",
  "is_bidded",
  "bid_price",
  "cost_per_impression",
  "total_cost",
  "is_boosted",
  "boosted_amount",
  "boosted_at",
  "is_admin_post",
  "is_ai_content",
  "display_mutual_button",
  "allow_bookmark",
  "bookmark_count",
  "pin_count",
  "pitch_request_count",
  "pending_pitch_count",
  "reminder_sent_count",
  "last_bookmark_message",
  "last_bookmark_message_at",
  "fraud_intercepted_count",
  "targeting_all",
  "country",
  "state",
  "province",
  "gender",
  "age_range",
  "employment_status",
  "industry",
  "interest",
  "lifestyle",
  "behavior",
  "personality",
  "poll_question",
  "poll_options",
  "poll_vote_counts",
  "poll_total_votes",
  "clicks_phone",
  "clicks_whatsapp",
  "clicks_website",
  "clicks_share",
  "clicks_email",
  "clicks_product_cta",
  "clicks_ios",
  "clicks_android",
  "clicks_watch_now",
  "clicks_read_more",
  "clicks_poll",
  "geo_views",
  "geo_clicks",
  "geo_region_views",
  "geo_region_clicks",
].join(", ");

const HIGHLIGHT_LIST_SELECT_COLUMNS = [
  "id",
  "user_email",
  "title",
  "content",
  "image_url",
  "link",
  "highlight_type",
  "daily_retarget_cap",
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "custom_sponsor_name",
  "custom_sponsor_handle",
  "custom_sponsor_logo",
  "country",
  "state",
  "province",
  "interest",
  "campaign_days",
  "scheduled_start_at",
  "scheduled_end_at",
  "expires_at",
  "created_at",
  "approved_at",
  "is_paused",
  "is_bidded",
  "bid_price",
  "total_cost",
  "is_boosted",
  "boosted_amount",
  "boosted_at",
  "is_admin_post",
  "is_ai_content",
  "status",
  "payment_status",
  "admin_statement",
  "impression_count",
  "views",
].join(", ");

const EDGE_CLICK_BUFFER_SPECS: ReadonlyArray<{ field: string; key: string }> = [
  { field: "clicks_phone", key: "buffer:{clicks_phone}" },
  { field: "clicks_whatsapp", key: "buffer:{clicks_whatsapp}" },
  { field: "clicks_website", key: "buffer:{clicks_website}" },
  { field: "clicks_share", key: "buffer:{clicks_share}" },
  { field: "clicks_email", key: "buffer:{clicks_email}" },
  { field: "clicks_product_cta", key: "buffer:{clicks_product_cta}" },
  { field: "clicks_ios", key: "buffer:{clicks_ios}" },
  { field: "clicks_android", key: "buffer:{clicks_android}" },
  { field: "clicks_watch_now", key: "buffer:{clicks_watch_now}" },
  { field: "clicks_read_more", key: "buffer:{clicks_read_more}" },
  { field: "clicks_poll", key: "buffer:{clicks_poll}" },
];

interface EdgeCampaignKeysetPoint {
  ts: string;
  id: string;
}

interface EdgeDecodedCampaignsCursor {
  v: 1;
  active: EdgeCampaignKeysetPoint | null;
  queue: EdgeCampaignKeysetPoint | null;
}

const SAFE_EDGE_CURSOR_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_EDGE_ISO_TS_RE =
  /^([0-9]{4}-[0-9]{2}-[0-9]{2})[T ]([0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:?[0-9]{2})$/;

function normalizeEdgeIsoTimestampPreservingPrecision(rawTs: string): string | null {
  const m = SAFE_EDGE_ISO_TS_RE.exec(rawTs);
  if (!m) return null;
  const [, datePart, timePart, rawFrac = "", rawOffset] = m;
  const normalizedOffset =
    rawOffset === "Z" || rawOffset.includes(":")
      ? rawOffset
      : `${rawOffset.slice(0, 3)}:${rawOffset.slice(3)}`;
  const wholeSecMs = Date.parse(`${datePart}T${timePart}${normalizedOffset}`);
  if (Number.isNaN(wholeSecMs)) return null;
  const utcBase = new Date(wholeSecMs).toISOString().slice(0, 19);
  // Preserve Postgres microsecond precision (up to 6 digits); keep ms (3 digits) for JS ISO compatibility.
  const trimmedFrac = rawFrac ? rawFrac.slice(0, 6).replace(/0+$/, "") : "";
  const frac = trimmedFrac.length > 3 ? trimmedFrac : trimmedFrac.padEnd(3, "0");
  return `${utcBase}.${frac}Z`;
}

function parseEdgeCampaignsLimit(raw: unknown): { limit: number; isDefaultLimit: boolean } {
  if (raw === undefined || raw === null || raw === "") {
    return { limit: DEFAULT_EDGE_CAMPAIGNS_PAGE_SIZE, isDefaultLimit: true };
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return { limit: DEFAULT_EDGE_CAMPAIGNS_PAGE_SIZE, isDefaultLimit: true };
  }
  const limit = Math.min(MAX_EDGE_CAMPAIGNS_PAGE_SIZE, Math.max(1, Math.floor(parsed)));
  return { limit, isDefaultLimit: limit === DEFAULT_EDGE_CAMPAIGNS_PAGE_SIZE };
}

function validateEdgeKeysetPoint(raw: unknown): EdgeCampaignKeysetPoint | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawTs = typeof obj.ts === "string" ? obj.ts.trim() : "";
  const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!rawTs || !rawId) return null;
  const normalizedTs = normalizeEdgeIsoTimestampPreservingPrecision(rawTs);
  if (!normalizedTs) return null;
  if (!SAFE_EDGE_CURSOR_ID_RE.test(rawId)) return null;
  return { ts: normalizedTs, id: rawId };
}

function extractEdgeKeysetPoint(
  row: Record<string, unknown> | null | undefined,
): EdgeCampaignKeysetPoint | null {
  if (!row) return null;
  return validateEdgeKeysetPoint({ ts: row.created_at, id: String(row.id || "") });
}

function encodeBase64UrlEdge(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64UrlEdge(input: string): string {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function encodeEdgeCampaignsCursor(cursor: {
  active?: EdgeCampaignKeysetPoint | null;
  queue?: EdgeCampaignKeysetPoint | null;
}): string | null {
  const active = validateEdgeKeysetPoint(cursor.active ?? null);
  const queue = validateEdgeKeysetPoint(cursor.queue ?? null);
  if (!active && !queue) return null;
  return encodeBase64UrlEdge(JSON.stringify({ v: 1, active, queue }));
}

function decodeEdgeCampaignsCursor(
  rawCursor: unknown,
): { ok: true; cursor: EdgeDecodedCampaignsCursor | null } | { ok: false; error: string } {
  if (rawCursor === undefined || rawCursor === null || rawCursor === "") {
    return { ok: true, cursor: null };
  }
  if (typeof rawCursor !== "string") return { ok: false, error: "Invalid cursor" };
  const trimmed = rawCursor.trim();
  if (!trimmed) return { ok: true, cursor: null };
  if (trimmed.length > 512) return { ok: false, error: "Invalid cursor" };
  try {
    const parsed = JSON.parse(decodeBase64UrlEdge(trimmed)) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || parsed.v !== 1) {
      return { ok: false, error: "Invalid cursor" };
    }
    const hasActive = "active" in parsed && parsed.active !== null && parsed.active !== undefined;
    const hasQueue = "queue" in parsed && parsed.queue !== null && parsed.queue !== undefined;
    const active = hasActive ? validateEdgeKeysetPoint(parsed.active) : null;
    const queue = hasQueue ? validateEdgeKeysetPoint(parsed.queue) : null;
    if ((hasActive && !active) || (hasQueue && !queue) || (!active && !queue)) {
      return { ok: false, error: "Invalid cursor" };
    }
    return { ok: true, cursor: { v: 1, active, queue } };
  } catch {
    return { ok: false, error: "Invalid cursor" };
  }
}

function buildEdgeKeysetOrFilter(point: EdgeCampaignKeysetPoint): string {
  return `created_at.lt.${point.ts},and(created_at.eq.${point.ts},id.lt.${point.id})`;
}

async function computeEdgeWeakEtag(payload: Record<string, unknown>): Promise<string> {
  let hasSendToken = false;
  const normalizedPayload = Array.isArray(payload.adsActive)
    ? {
        ...payload,
        adsActive: (payload.adsActive as Array<Record<string, unknown>>).map((ad) => {
          if (!ad || !("bookmark_send_token" in ad)) return ad;
          hasSendToken = true;
          const { bookmark_send_token: _ignored, ...rest } = ad;
          return rest;
        }),
      }
    : payload;
  const hashInput = hasSendToken
    ? JSON.stringify({ p: normalizedPayload, t: Math.floor(Date.now() / 300_000) })
    : JSON.stringify(normalizedPayload);
  const digest = await crypto.subtle.digest("SHA-384", new TextEncoder().encode(hashInput));
  const hex = Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `W/"${hex}"`;
}

function etagMatchesEdge(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const normalizeWeak = (tag: string) => tag.trim().replace(/^W\//i, "");
  const target = normalizeWeak(etag);
  return trimmed.split(",").some((candidate) => normalizeWeak(candidate) === target);
}

function isMissingColumnErrorEdge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  return e.code === "42703" || String(e.message || "").toLowerCase().includes("does not exist");
}

async function selectWithProjectionFallback(
  // deno-lint-ignore no-explicit-any
  buildQuery: (columns: string) => any,
  columns: string,
): Promise<{ data: Record<string, unknown>[] | null; error: unknown }> {
  const primary = await buildQuery(columns);
  if (primary?.error && isMissingColumnErrorEdge(primary.error)) {
    return await buildQuery("*");
  }
  return primary;
}

function parseDeltaNumberEdge(val: unknown): number {
  const n = parseInt(String(val ?? "0"), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseSignedDeltaNumberEdge(val: unknown): number {
  const n = parseInt(String(val ?? "0"), 10);
  return Number.isFinite(n) && n !== 0 ? n : 0;
}

function parsePendingReminderMsEdge(val: unknown): number {
  if (typeof val !== "string" || !val) return 0;
  const trimmed = val.trim();
  if (!trimmed) return 0;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { sentAt?: unknown };
      const ms = typeof parsed?.sentAt === "string" ? Date.parse(parsed.sentAt) : NaN;
      return Number.isFinite(ms) && ms > 0 ? ms : 0;
    } catch {
      return 0;
    }
  }
  const sepIdx = trimmed.indexOf("|");
  if (sepIdx <= 0) return 0;
  const sec = Number(trimmed.slice(0, sepIdx));
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : 0;
}

const EDGE_BOOKMARK_MSG_BUCKET_MS = 10_000;
const EDGE_BOOKMARK_MSG_PENDING_BUCKETS = 18;

interface EdgeLiveDeltaOverlay {
  imps: Record<string, number>;
  mutualImps: Record<string, number>;
  bookmarks: Record<string, number>;
  fraud: Record<string, number>;
  highlights: Record<string, number>;
  clicks: Record<string, Record<string, number>>;
  pendingReminders: Record<string, number>;
  geoViews: Record<string, Record<string, number>>;
  geoClicks: Record<string, Record<string, number>>;
  geoRegionViews: Record<string, Record<string, number>>;
  geoRegionClicks: Record<string, Record<string, number>>;
}

async function fetchEdgeLiveRedisDeltas(
  adIds: string[],
  highlightIds: string[],
  geoAdIds: string[] = adIds,
): Promise<EdgeLiveDeltaOverlay> {
  const out: EdgeLiveDeltaOverlay = {
    imps: {},
    mutualImps: {},
    bookmarks: {},
    fraud: {},
    highlights: {},
    clicks: {},
    pendingReminders: {},
    geoViews: {},
    geoClicks: {},
    geoRegionViews: {},
    geoRegionClicks: {},
  };
  if (adIds.length === 0 && highlightIds.length === 0) return out;

  const commands: Array<Array<string | number>> = [];
  const meta: Array<{
    kind: "imp" | "mutual" | "bm" | "fraud" | "hl" | "click" | "bm_msg" | "geo_v" | "geo_c" | "geo_rv" | "geo_rc";
    ids: string[];
    field?: string;
  }> = [];

  const pushHmget = (
    kind: "imp" | "mutual" | "bm" | "fraud" | "hl" | "click",
    baseKey: string,
    ids: string[],
    field?: string,
  ) => {
    if (ids.length === 0) return;
    // Group IDs by routed key(s) so Rec #20 sharded buffers and legacy unsharded buffers are both read.
    const keyToIds = new Map<string, string[]>();
    for (const id of ids) {
      for (const k of getBufferRoutedAndLegacyKeysEdge(baseKey, id)) {
        const list = keyToIds.get(k);
        if (list) list.push(id);
        else keyToIds.set(k, [id]);
      }
    }
    for (const [key, groupIds] of keyToIds.entries()) {
      commands.push(["HMGET", key, ...groupIds]);
      meta.push({ kind, ids: groupIds, field });
    }
  };

  if (adIds.length > 0) {
    pushHmget("imp", "buffer:{ad_impressions}", adIds);
    pushHmget("mutual", "buffer:{ad_mutual_impressions}", adIds);
    pushHmget("bm", "buffer:{ad_bookmark_deltas}", adIds);
    pushHmget("fraud", "fraud:{intercepted}:buffer:v1", adIds);
    for (const spec of EDGE_CLICK_BUFFER_SPECS) {
      pushHmget("click", spec.key, adIds, spec.field);
    }
    if (geoAdIds.length > 0) {
      const nowBucket = Math.floor(Date.now() / EDGE_BOOKMARK_MSG_BUCKET_MS);
      for (let idx = 0; idx < EDGE_BOOKMARK_MSG_PENDING_BUCKETS; idx++) {
        commands.push(["HMGET", `pending:bm_msg:${nowBucket - idx}`, ...geoAdIds]);
        meta.push({ kind: "bm_msg", ids: geoAdIds });
      }
    }
  }
  if (highlightIds.length > 0) {
    pushHmget("hl", "buffer:{highlight_impressions}", highlightIds);
  }

  const CHUNK_SIZE = 400;
  const runChunksParallel = async (
    cmds: Array<Array<string | number>>,
  ): Promise<Array<{ result?: unknown; error?: unknown } | null>> => {
    if (cmds.length === 0) return [];
    const chunks: Array<Array<Array<string | number>>> = [];
    for (let start = 0; start < cmds.length; start += CHUNK_SIZE) {
      chunks.push(cmds.slice(start, start + CHUNK_SIZE));
    }
    const chunkResults = await Promise.all(
      chunks.map((chunk) => upstashPipeline(chunk).catch(() => null)),
    );
    const flat: Array<{ result?: unknown; error?: unknown } | null> = [];
    for (let c = 0; c < chunks.length; c++) {
      const chunkLen = chunks[c].length;
      const chunkRes = chunkResults[c];
      if (!Array.isArray(chunkRes)) {
        // Pad with nulls so subsequent metadata indices stay aligned; preserve healthy sibling chunks.
        for (let k = 0; k < chunkLen; k++) flat.push(null);
        continue;
      }
      const bounded = chunkRes.slice(0, chunkLen);
      flat.push(...bounded);
      for (let k = bounded.length; k < chunkLen; k++) flat.push(null);
    }
    return flat;
  };

  // Run non-geo HMGET chunks in parallel with geo SCARD gating to eliminate 1 serial RTT.
  const adReadTags =
    geoAdIds.length > 0 ? geoAdIds.map((id) => ({ id, tags: getGeoReadTagsForAdEdge(id) })) : [];
  const uniqueGeoTags =
    adReadTags.length > 0 ? Array.from(new Set(adReadTags.flatMap((entry) => entry.tags))) : [];
  const [nonGeoPipeRes, scardRes] = await Promise.all([
    runChunksParallel(commands),
    uniqueGeoTags.length > 0
      ? upstashPipeline(uniqueGeoTags.map((tag) => ["SCARD", `buf:{${tag}}:dirty`])).catch(() => null)
      : Promise.resolve(null),
  ]);

  const geoCommands: Array<Array<string | number>> = [];
  if (adReadTags.length > 0) {
    const emptyGeoTags = new Set<string>();
    if (Array.isArray(scardRes) && scardRes.length === uniqueGeoTags.length) {
      for (let t = 0; t < uniqueGeoTags.length; t++) {
        const entry = scardRes[t];
        if (entry && !entry.error && entry.result !== null && entry.result !== undefined && Number(entry.result) === 0) {
          emptyGeoTags.add(uniqueGeoTags[t]);
        }
      }
    }
    for (const { id, tags } of adReadTags) {
      for (const tag of tags) {
        if (emptyGeoTags.has(tag)) continue;
        const gKeys = resolveGeoKeysForShardTagEdge(tag, id);
        geoCommands.push(["HGETALL", gKeys.viewsKey]);
        meta.push({ kind: "geo_v", ids: [id] });
        geoCommands.push(["HGETALL", gKeys.clicksKey]);
        meta.push({ kind: "geo_c", ids: [id] });
        geoCommands.push(["HGETALL", gKeys.regionViewsKey]);
        meta.push({ kind: "geo_rv", ids: [id] });
        geoCommands.push(["HGETALL", gKeys.regionClicksKey]);
        meta.push({ kind: "geo_rc", ids: [id] });
      }
    }
  }

  const geoPipeRes = await runChunksParallel(geoCommands);
  const pipeRes = [...nonGeoPipeRes, ...geoPipeRes];
  if (pipeRes.length === 0) return out;

  for (let i = 0; i < meta.length; i++) {
    const entry = pipeRes[i];
    if (!entry || entry.error || entry.result === null || entry.result === undefined) continue;
    const { kind, ids, field } = meta[i];
    if (kind === "geo_v" || kind === "geo_c" || kind === "geo_rv" || kind === "geo_rc") {
      const targetId = ids[0];
      const rawHash = entry.result;
      let parsed: Record<string, number> = {};
      if (Array.isArray(rawHash)) {
        for (let h = 0; h + 1 < rawHash.length; h += 2) {
          const k = String(rawHash[h] ?? "").trim().toUpperCase();
          const v = Math.floor(Number(rawHash[h + 1]));
          if (k && Number.isFinite(v) && v > 0) parsed[k] = (parsed[k] || 0) + v;
        }
      } else {
        parsed = normalizeGeoCountMapEdge(rawHash);
      }
      if (Object.keys(parsed).length > 0 && targetId) {
        const bucket =
          kind === "geo_v"
            ? out.geoViews
            : kind === "geo_c"
            ? out.geoClicks
            : kind === "geo_rv"
            ? out.geoRegionViews
            : out.geoRegionClicks;
        bucket[targetId] = mergeGeoCountMapsEdge(bucket[targetId], parsed);
      }
      continue;
    }
    if (!Array.isArray(entry.result)) continue;
    for (let j = 0; j < ids.length; j++) {
      const id = ids[j];
      if (kind === "bm_msg") {
        const sentMs = parsePendingReminderMsEdge(entry.result[j]);
        if (sentMs > (out.pendingReminders[id] || 0)) {
          out.pendingReminders[id] = sentMs;
        }
        continue;
      }
      if (kind === "bm") {
        // Bookmark deltas can be negative on unbookmark; keep sign and clamp final count >= 0.
        const signed = parseSignedDeltaNumberEdge(entry.result[j]);
        if (signed !== 0) out.bookmarks[id] = (out.bookmarks[id] || 0) + signed;
        continue;
      }
      const delta = parseDeltaNumberEdge(entry.result[j]);
      if (delta <= 0) continue;
      if (kind === "imp") out.imps[id] = (out.imps[id] || 0) + delta;
      else if (kind === "mutual") out.mutualImps[id] = (out.mutualImps[id] || 0) + delta;
      else if (kind === "fraud") out.fraud[id] = (out.fraud[id] || 0) + delta;
      else if (kind === "hl") out.highlights[id] = (out.highlights[id] || 0) + delta;
      else if (kind === "click" && field) {
        if (!out.clicks[id]) out.clicks[id] = {};
        out.clicks[id][field] = (out.clicks[id][field] || 0) + delta;
      }
    }
  }

  return out;
}

async function fetchEdgePitchShardDeltas(
  // deno-lint-ignore no-explicit-any
  supabaseClient: any,
  adIds: string[],
): Promise<Record<string, { requestDelta: number; pendingDelta: number }>> {
  const out: Record<string, { requestDelta: number; pendingDelta: number }> = {};
  if (!supabaseClient || typeof supabaseClient.rpc !== "function") return out;
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const uniqueValidIds = Array.from(
    new Set(adIds.map((id) => String(id || "").trim()).filter((id) => uuidRe.test(id))),
  );
  if (uniqueValidIds.length > 600) {
    console.warn(
      JSON.stringify({
        event: "edge_pitch_shard_deltas_truncated",
        requested: uniqueValidIds.length,
        cap: 600,
      }),
    );
  }
  const validIds = uniqueValidIds.slice(0, 600);
  if (validIds.length === 0) return out;
  const chunks: string[][] = [];
  for (let i = 0; i < validIds.length; i += 200) {
    chunks.push(validIds.slice(i, i + 200));
  }
  try {
    const results = await Promise.all(
      chunks.map((chunk) =>
        Promise.resolve(
          supabaseClient.rpc("get_ad_pitch_shard_deltas", { p_ad_ids: chunk }),
        ).catch(() => null),
      ),
    );
    for (const res of results) {
      if (!res || res.error || !Array.isArray(res.data)) continue;
      for (const row of res.data as Array<Record<string, unknown>>) {
        const id = String(row?.ad_id || "").trim();
        const requestDelta = Number(row?.request_delta ?? 0) || 0;
        const pendingDelta = Number(row?.pending_delta ?? 0) || 0;
        if (id && (requestDelta !== 0 || pendingDelta !== 0)) {
          out[id] = { requestDelta, pendingDelta };
        }
      }
    }
  } catch {
    // Non-fatal while migration is pending
  }
  return out;
}

async function fetchEdgePinShardDeltas(
  // deno-lint-ignore no-explicit-any
  supabaseClient: any,
  adIds: string[],
): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  if (!supabaseClient || typeof supabaseClient.rpc !== "function") return out;
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const uniqueValidIds = Array.from(
    new Set(adIds.map((id) => String(id || "").trim()).filter((id) => uuidRe.test(id))),
  );
  if (uniqueValidIds.length > 600) {
    console.warn(
      JSON.stringify({
        event: "edge_pin_shard_deltas_truncated",
        requested: uniqueValidIds.length,
        cap: 600,
      }),
    );
  }
  const validIds = uniqueValidIds.slice(0, 600);
  if (validIds.length === 0) return out;
  const chunks: string[][] = [];
  for (let i = 0; i < validIds.length; i += 200) {
    chunks.push(validIds.slice(i, i + 200));
  }
  try {
    const results = await Promise.all(
      chunks.map((chunk) =>
        Promise.resolve(
          supabaseClient.rpc("get_ad_pin_shard_deltas", { p_ad_ids: chunk }),
        ).catch(() => null),
      ),
    );
    for (const res of results) {
      if (!res || res.error || !Array.isArray(res.data)) continue;
      for (const row of res.data as Array<Record<string, unknown>>) {
        const id = String(row?.ad_id || "").trim();
        const delta = Number(row?.pin_delta ?? 0) || 0;
        if (id && delta !== 0) out[id] = delta;
      }
    }
  } catch {
    // Non-fatal while migration is pending
  }
  return out;
}

async function applyEdgeLiveOverlays(
  basePayload: Record<string, unknown>,
  cleanEmail: string,
): Promise<Record<string, unknown>> {
  const adsQueue = Array.isArray(basePayload.adsQueue)
    ? (basePayload.adsQueue as Array<Record<string, unknown>>)
    : [];
  const adsActive = Array.isArray(basePayload.adsActive)
    ? (basePayload.adsActive as Array<Record<string, unknown>>)
    : [];
  const highlightsQueue = Array.isArray(basePayload.highlightsQueue)
    ? (basePayload.highlightsQueue as Array<Record<string, unknown>>)
    : [];
  const highlightsActive = Array.isArray(basePayload.highlightsActive)
    ? (basePayload.highlightsActive as Array<Record<string, unknown>>)
    : [];

  const adIds = Array.from(
    new Set([...adsQueue, ...adsActive].map((a) => String(a?.id || "")).filter(Boolean)),
  );
  const geoAdIds = Array.from(
    new Set(adsActive.map((a) => String(a?.id || "")).filter(Boolean)),
  );
  const highlightIds = Array.from(
    new Set([...highlightsQueue, ...highlightsActive].map((h) => String(h?.id || "")).filter(Boolean)),
  );
  // Zero DB / RPC calls on cache HIT: pin & pitch shard deltas are baked into cached basePayload on MISS/page 2+.
  const deltas = await fetchEdgeLiveRedisDeltas(adIds, highlightIds, geoAdIds);
  const todayUtc = new Date().toISOString().slice(0, 10);

  const overlayAd = async (item: Record<string, unknown>, includeSendToken: boolean) => {
    const id = String(item?.id || "");
    const impDelta = id ? deltas.imps[id] || 0 : 0;
    const mutualDelta = id ? deltas.mutualImps[id] || 0 : 0;
    const bmDelta = id ? deltas.bookmarks[id] || 0 : 0;
    const fraudDelta = id ? deltas.fraud[id] || 0 : 0;
    const clickDeltaMap = id ? deltas.clicks[id] || {} : {};
    const targetImps = Math.max(0, Number(item.impressions || 0));
    const deliveredImps = Math.max(0, Number(item.impression_count ?? item.seen ?? 0)) + impDelta;
    const mutualTargetCount = Math.max(0, Number(item.mutual_target_count || 0));
    const rawMutual = Math.max(0, Number(item.mutual_impression_count || 0)) + mutualDelta;
    const mutualDelivered =
      mutualTargetCount > 0 ? Math.min(mutualTargetCount, rawMutual) : rawMutual;
    const bookmarkCount = Math.max(0, Math.max(0, Number(item.bookmark_count || 0)) + bmDelta);
    const pinCount = Math.max(0, Number(item.pin_count || 0));
    const pitchRequestCount = Math.max(0, Number(item.pitch_request_count || 0));
    const pendingPitchCount = Math.max(0, Number(item.pending_pitch_count || 0));
    const pendingRemMs = id ? deltas.pendingReminders[id] || 0 : 0;
    const lastFlushedRemMs = item.last_bookmark_message_at ? Date.parse(String(item.last_bookmark_message_at)) : NaN;
    const pendingRemDelta =
      pendingRemMs > 0 && (!Number.isFinite(lastFlushedRemMs) || pendingRemMs > lastFlushedRemMs) ? 1 : 0;
    const reminderSentCount = Math.max(0, Number(item.reminder_sent_count || 0)) + pendingRemDelta;
    const fraudCount = Math.max(0, Number(item.fraud_intercepted_count || 0)) + fraudDelta;

    const updated: Record<string, unknown> = {
      ...item,
      impression_count: deliveredImps,
      seen: deliveredImps,
      mutual_impression_count: mutualDelivered,
      total_impression_count: deliveredImps + mutualDelivered,
      remaining_impressions: Math.max(0, targetImps - deliveredImps),
      progress_percent:
        targetImps > 0 ? Math.min(100, Math.round((deliveredImps / targetImps) * 100)) : 0,
      bookmark_count: bookmarkCount,
      pin_count: pinCount,
      pitch_request_count: pitchRequestCount,
      pending_pitch_count: pendingPitchCount,
      reminder_sent_count: reminderSentCount,
      fraud_intercepted_count: fraudCount,
      geo_views: mergeGeoCountMapsEdge(normalizeGeoCountMapEdge(item.geo_views), id ? deltas.geoViews[id] : undefined),
      geo_clicks: mergeGeoCountMapsEdge(normalizeGeoCountMapEdge(item.geo_clicks), id ? deltas.geoClicks[id] : undefined),
      geo_region_views: sanitizeGeoRegionMapEdge(
        mergeGeoCountMapsEdge(
          normalizeGeoCountMapEdge(item.geo_region_views),
          id ? deltas.geoRegionViews[id] : undefined,
        ),
      ),
      geo_region_clicks: sanitizeGeoRegionMapEdge(
        mergeGeoCountMapsEdge(
          normalizeGeoCountMapEdge(item.geo_region_clicks),
          id ? deltas.geoRegionClicks[id] : undefined,
        ),
      ),
    };

    if (impDelta > 0) {
      const stale =
        item.last_reset_date && String(item.last_reset_date).slice(0, 10) < todayUtc;
      const baseDaily = stale ? 0 : Math.max(0, Number(item.daily_impression_count || 0));
      updated.daily_impression_count = baseDaily + impDelta;
      updated.last_reset_date = todayUtc;
    }

    for (const [col, cDelta] of Object.entries(clickDeltaMap)) {
      updated[col] = Math.max(0, Number(item[col] || 0)) + cDelta;
    }

    const { total_spend, effective_cpc, total_clicks, ctr } = computeAdSpendMetricsEdge(updated);
    updated.total_spend = total_spend;
    updated.effective_cpc = effective_cpc;
    updated.total_clicks = total_clicks;
    updated.ctr = ctr;

    const isActiveForBookmarkSend =
      includeSendToken &&
      !updated.completed_at &&
      !updated.is_paused &&
      (targetImps <= 0 || deliveredImps < targetImps) &&
      bookmarkCount > 0;
    if (isActiveForBookmarkSend) {
      const token = await signBookmarkSendTokenEdge(id, cleanEmail, bookmarkCount);
      if (token) updated.bookmark_send_token = token;
      else delete updated.bookmark_send_token;
    } else {
      delete updated.bookmark_send_token;
    }

    return updated;
  };

  const overlayHl = (item: Record<string, unknown>) => {
    const id = String(item?.id || "");
    const hlDelta = id ? deltas.highlights[id] || 0 : 0;
    if (hlDelta <= 0) return item;
    const nextImps = Math.max(0, Number(item.impression_count ?? item.views ?? 0)) + hlDelta;
    return { ...item, impression_count: nextImps, views: nextImps };
  };

  const [finalAdsQueue, finalAdsActive] = await Promise.all([
    Promise.all(adsQueue.map((ad) => overlayAd(ad, false))),
    Promise.all(adsActive.map((ad) => overlayAd(ad, true))),
  ]);

  const result: Record<string, unknown> = {
    ...basePayload,
    adsQueue: finalAdsQueue,
    adsActive: finalAdsActive,
    ...(Array.isArray(basePayload.highlightsQueue)
      ? { highlightsQueue: highlightsQueue.map(overlayHl) }
      : {}),
    ...(Array.isArray(basePayload.highlightsActive)
      ? { highlightsActive: highlightsActive.map(overlayHl) }
      : {}),
  };

  // Overlay live deltas onto analyticsSummary / analyticsSeries / adAnalyticsMap without mutating cached base
  if (basePayload.analyticsSummary && typeof basePayload.analyticsSummary === "object") {
    const seenIds = new Set<string>();
    let addedViews = 0;
    let addedClicks = 0;
    const adAddedViews = new Map<string, number>();
    const adAddedClicks = new Map<string, number>();
    for (const ad of [...adsActive, ...adsQueue]) {
      const id = String(ad?.id || "");
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      const mutualTargetCount = Math.max(0, Number(ad.mutual_target_count || 0));
      const baseMutual = Math.max(0, Number(ad.mutual_impression_count || 0));
      const rawMutualDelta = deltas.mutualImps[id] || 0;
      const effectiveMutualDelta =
        mutualTargetCount > 0
          ? Math.min(rawMutualDelta, Math.max(0, mutualTargetCount - baseMutual))
          : rawMutualDelta;
      const vDelta = (deltas.imps[id] || 0) + effectiveMutualDelta;
      const cDelta = Object.values(deltas.clicks[id] || {}).reduce((s, n) => s + n, 0);
      if (vDelta > 0) {
        addedViews += vDelta;
        adAddedViews.set(id, vDelta);
      }
      if (cDelta > 0) {
        addedClicks += cDelta;
        adAddedClicks.set(id, cDelta);
      }
    }

    if (addedViews > 0 || addedClicks > 0) {
      const baseSummary = basePayload.analyticsSummary as Record<string, unknown>;
      const totalSpend = Number(baseSummary.totalSpend || 0);
      const totalViews = Math.max(0, Number(baseSummary.totalViews || 0)) + addedViews;
      const totalClicks = Math.max(0, Number(baseSummary.totalClicks || 0)) + addedClicks;
      result.analyticsSummary = {
        ...baseSummary,
        totalViews,
        totalClicks,
        avgCtr: totalViews > 0 ? Number(((totalClicks / totalViews) * 100).toFixed(2)) : 0,
        effectiveCpc: totalClicks > 0 ? Number((totalSpend / totalClicks).toFixed(2)) : 0,
        effectiveCpv: totalViews > 0 ? Number((totalSpend / totalViews).toFixed(2)) : 0,
      };
      if (Array.isArray(basePayload.analyticsSeries)) {
        result.analyticsSeries = (basePayload.analyticsSeries as Array<Record<string, unknown>>).map(
          (pt) => {
            if (String(pt.date || "") !== todayUtc) return pt;
            const views = Math.max(0, Number(pt.views || 0)) + addedViews;
            const clicks = Math.max(0, Number(pt.clicks || 0)) + addedClicks;
            return {
              ...pt,
              views,
              clicks,
              ctr: views > 0 ? Number(((clicks / views) * 100).toFixed(2)) : 0,
            };
          },
        );
      }
      if (basePayload.adAnalyticsMap && typeof basePayload.adAnalyticsMap === "object") {
        const nextMap: Record<string, unknown> = {
          ...(basePayload.adAnalyticsMap as Record<string, unknown>),
        };
        for (const [id, series] of Object.entries(nextMap)) {
          const av = adAddedViews.get(id) || 0;
          const ac = adAddedClicks.get(id) || 0;
          if ((av > 0 || ac > 0) && Array.isArray(series)) {
            nextMap[id] = (series as Array<Record<string, unknown>>).map((pt) => {
              if (String(pt.date || "") !== todayUtc) return pt;
              const views = Math.max(0, Number(pt.views || 0)) + av;
              const clicks = Math.max(0, Number(pt.clicks || 0)) + ac;
              return {
                ...pt,
                views,
                clicks,
                ctr: views > 0 ? Number(((clicks / views) * 100).toFixed(2)) : 0,
              };
            });
          }
        }
        result.adAnalyticsMap = nextMap;
      }
    }
  }

  return result;
}

export async function handleListCampaigns(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  req?: Request,
  body?: Record<string, unknown>,
): Promise<Response> {
  let reqUrl: URL | null = null;
  if (req?.url) {
    try {
      reqUrl = new URL(req.url);
    } catch {
      reqUrl = null;
    }
  }
  const forceRefresh =
    body?.refresh === true ||
    body?.refresh === "true" ||
    body?.forceRefresh === true ||
    body?.forceRefresh === "true" ||
    reqUrl?.searchParams.get("refresh") === "true";
  const ifNoneMatch = req?.headers?.get("if-none-match") ?? null;
  const rawCursor = body?.cursor ?? reqUrl?.searchParams.get("cursor") ?? null;
  const decodedCursorRes = decodeEdgeCampaignsCursor(rawCursor);
  if (!decodedCursorRes.ok) {
    return errorResponse(decodedCursorRes.error, 400);
  }
  const pageCursor = decodedCursorRes.cursor;
  const isSubsequentPage = Boolean(pageCursor);
  const { limit: pageSize, isDefaultLimit } = parseEdgeCampaignsLimit(
    body?.limit ?? reqUrl?.searchParams.get("limit"),
  );
  const fetchLimit = pageSize + 1;
  const canUseCache = !forceRefresh && !isSubsequentPage && isDefaultLimit;
  const edgeCacheKey = `${EDGE_CAMPAIGNS_CACHE_PREFIX}${cleanEmail}`;

  // 1. Check dedicated Edge Redis cache (`edge:campaigns:v1:${email}`) to avoid schema collisions with Web V3 cache.
  if (canUseCache) {
    const cachePipe = await upstashPipeline([["GET", edgeCacheKey]]).catch(() => null);
    const rawCached = cachePipe?.[0]?.result;
    if (typeof rawCached === "string" && rawCached.trim()) {
      try {
        const parsed = JSON.parse(rawCached) as Record<string, unknown>;
        if (parsed && parsed.__edgeCampaignCacheV1 && parsed.base && typeof parsed.base === "object") {
          const livePayload = await applyEdgeLiveOverlays(
            parsed.base as Record<string, unknown>,
            cleanEmail,
          );
          const etag = await computeEdgeWeakEtag(livePayload);
          if (etagMatchesEdge(ifNoneMatch, etag)) {
            return new Response(null, {
              status: 304,
              headers: { ...NO_STORE_HEADERS, ETag: etag, "X-Cache": "HIT" },
            });
          }
          return jsonResponse(livePayload, 200, {
            ...NO_STORE_HEADERS,
            ETag: etag,
            "X-Cache": "HIT",
          });
        }
      } catch {
        // Corrupt cache entry — fall through to fresh DB load
      }
    }
  }

  const seventyTwoHoursAgo = new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString();
  const todayUtc = new Date().toISOString().slice(0, 10);
  const userId = await resolveUserIdByEmailEdge(supabase, cleanEmail);

  const shouldFetchQueue = !isSubsequentPage || Boolean(pageCursor?.queue);
  const shouldFetchActive = !isSubsequentPage || Boolean(pageCursor?.active);
  const emptyRows = Promise.resolve({ data: [] as Record<string, unknown>[], error: null });

  let boostPaymentsQuery = supabase
    .from("payments")
    .select("amount, created_at, type, metadata");
  boostPaymentsQuery = userId
    ? boostPaymentsQuery.eq("user_id", userId)
    : boostPaymentsQuery.eq("user_email", cleanEmail);

  const [
    adsQueueRes,
    adsActiveRes,
    adsCompletedRes,
    addsCompletedRes,
    highlightsQueueRes,
    highlightsActiveRes,
    ratingsRes,
    advBlockRes,
    boostPaymentsRes,
  ] = await Promise.all([
    shouldFetchQueue
      ? selectWithProjectionFallback((cols) => {
          let q = supabase
            .from("adds")
            .select(cols)
            .eq("user_email", cleanEmail)
            .is("completed_at", null);
          if (pageCursor?.queue && typeof q.or === "function") {
            q = q.or(buildEdgeKeysetOrFilter(pageCursor.queue));
          }
          return q
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(fetchLimit);
        }, AD_LIST_SELECT_COLUMNS)
      : emptyRows,
    shouldFetchActive
      ? selectWithProjectionFallback((cols) => {
          let q = supabase.from("addsactive").select(cols);
          q = userId ? q.eq("user_id", userId) : q.eq("user_email", cleanEmail);
          if (pageCursor?.active && typeof q.or === "function") {
            q = q.or(buildEdgeKeysetOrFilter(pageCursor.active));
          }
          return q
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(fetchLimit);
        }, AD_LIST_SELECT_COLUMNS)
      : emptyRows,
    isSubsequentPage
      ? emptyRows
      : selectWithProjectionFallback(
          (cols) =>
            supabase
              .from("completed_ads")
              .select(cols)
              .eq("user_email", cleanEmail)
              .gte("completed_at", seventyTwoHoursAgo)
              .order("completed_at", { ascending: false })
              .limit(100),
          AD_LIST_SELECT_COLUMNS,
        ),
    isSubsequentPage
      ? emptyRows
      : selectWithProjectionFallback(
          (cols) =>
            supabase
              .from("addscompleted")
              .select(cols)
              .eq("user_email", cleanEmail)
              .gte("completed_at", seventyTwoHoursAgo)
              .order("completed_at", { ascending: false })
              .limit(100),
          AD_LIST_SELECT_COLUMNS,
        ),
    isSubsequentPage
      ? emptyRows
      : selectWithProjectionFallback(
          (cols) =>
            supabase
              .from("news")
              .select(cols)
              .eq("user_email", cleanEmail)
              .order("created_at", { ascending: false })
              .limit(100),
          HIGHLIGHT_LIST_SELECT_COLUMNS,
        ),
    isSubsequentPage
      ? emptyRows
      : selectWithProjectionFallback(
          (cols) =>
            supabase
              .from("newsactive")
              .select(cols)
              .eq("user_email", cleanEmail)
              .order("created_at", { ascending: false })
              .limit(100),
          HIGHLIGHT_LIST_SELECT_COLUMNS,
        ),
    isSubsequentPage
      ? emptyRows
      : supabase.from("completed_ads_ratings").select("ad_id").eq("advertiser_email", cleanEmail).limit(200),
    isSubsequentPage
      ? Promise.resolve({ count: 0, error: null })
      : supabase
          .from("blocked_advertisers")
          .select("id", { count: "exact", head: true })
          .eq("advertiser_email", cleanEmail),
    boostPaymentsQuery
      .eq("status", "success")
      .in("type", ["boost_campaign", "boost_highlight", "boost"])
      .order("created_at", { ascending: false })
      .limit(200),
  ]);

  const rawQueueRows = Array.isArray(adsQueueRes.data) ? adsQueueRes.data : [];
  const rawActiveRows = Array.isArray(adsActiveRes.data) ? adsActiveRes.data : [];
  const queueHasMore = shouldFetchQueue && rawQueueRows.length > pageSize;
  const activeHasMore = shouldFetchActive && rawActiveRows.length > pageSize;
  const pagedQueueRows = queueHasMore ? rawQueueRows.slice(0, pageSize) : rawQueueRows;
  const pagedActiveRows = activeHasMore ? rawActiveRows.slice(0, pageSize) : rawActiveRows;

  const adsNextCursor = encodeEdgeCampaignsCursor({
    active: activeHasMore ? extractEdgeKeysetPoint(pagedActiveRows[pagedActiveRows.length - 1]) : null,
    queue: queueHasMore ? extractEdgeKeysetPoint(pagedQueueRows[pagedQueueRows.length - 1]) : null,
  });
  const adsHasMore = Boolean(adsNextCursor);

  const boostTotals = new Map<string, { boosted_amount: number; boosted_at: string }>();
  for (const p of boostPaymentsRes.data || []) {
    if (!p || typeof p !== "object") continue;
    let meta: Record<string, unknown> = {};
    if (typeof p.metadata === "object" && p.metadata !== null) {
      meta = p.metadata as Record<string, unknown>;
    } else if (typeof p.metadata === "string") {
      try {
        const parsedMeta = JSON.parse(p.metadata);
        if (parsedMeta && typeof parsedMeta === "object") meta = parsedMeta as Record<string, unknown>;
      } catch {}
    }
    const targetId = String(
      meta.ad_id || meta.adId || meta.highlight_id || meta.highlightId || "",
    ).trim();
    if (!targetId) continue;
    const rawAmt = p.amount;
    if (rawAmt === null || rawAmt === undefined || (typeof rawAmt === "string" && rawAmt.trim() === "")) {
      continue;
    }
    const payAmt = Number(rawAmt);
    if (!Number.isFinite(payAmt) || payAmt <= 0) continue;
    const prev = boostTotals.get(targetId);
    const nextCreatedAt = p.created_at ? String(p.created_at) : "";
    let latestBoostedAt = prev?.boosted_at || nextCreatedAt;
    if (prev?.boosted_at && nextCreatedAt) {
      const prevMs = Date.parse(prev.boosted_at);
      const nextMs = Date.parse(nextCreatedAt);
      if (Number.isFinite(prevMs) && Number.isFinite(nextMs)) {
        latestBoostedAt = nextMs >= prevMs ? nextCreatedAt : prev.boosted_at;
      }
    }
    boostTotals.set(targetId, {
      boosted_amount: Math.round(((prev?.boosted_amount || 0) + payAmt) * 100) / 100,
      boosted_at: latestBoostedAt,
    });
  }

  const seenAdIds = new Set<string>();
  const combinedAds: Record<string, unknown>[] = [];
  for (const ad of [
    ...pagedActiveRows,
    ...(adsCompletedRes.data || []),
    ...(addsCompletedRes.data || []),
  ]) {
    const id = String(ad?.id || ad?.ad_id || "");
    if (!id || seenAdIds.has(id)) continue;
    seenAdIds.add(id);
    combinedAds.push(ad);
  }

  const adIds: string[] = Array.from(
    new Set([
      ...pagedQueueRows.map((a: Record<string, unknown>) => String(a?.id || "")),
      ...combinedAds.map((a) => String(a?.id || "")),
    ].filter(Boolean)),
  );

  const reportsMap: Record<string, number> = {};
  const escalatedReportsMap: Record<string, boolean> = {};
  const dismissalsMap: Record<string, number> = {};
  const advertiserBlockCount = Number(advBlockRes?.count || 0);

  if (adIds.length > 0) {
    let usedModerationRpc = false;
    if (typeof supabase?.rpc === "function") {
      try {
        const { data: modData, error: modErr } = await supabase.rpc(
          "get_campaign_moderation_counts",
          { p_ad_ids: adIds.slice(0, 500) },
        );
        if (!modErr && modData && typeof modData === "object") {
          const rawReports = (modData as Record<string, Record<string, unknown>>).reportsMap || {};
          const rawDismissals = (modData as Record<string, Record<string, unknown>>).dismissalsMap || {};
          const rawEscalated = (modData as Record<string, Record<string, unknown>>).escalatedReportsMap || {};
          for (const [k, v] of Object.entries(rawReports)) {
            const cnt = Math.max(0, Number(v || 0));
            if (k && cnt > 0) reportsMap[k] = cnt;
          }
          for (const [k, v] of Object.entries(rawDismissals)) {
            const cnt = Math.max(0, Number(v || 0));
            if (k && cnt > 0) dismissalsMap[k] = cnt;
          }
          for (const [k, v] of Object.entries(rawEscalated)) {
            if (k && v) escalatedReportsMap[k] = true;
          }
          usedModerationRpc = true;
        }
      } catch {}
    }

    if (!usedModerationRpc) {
      const [reportsRes, blockedAdsRes] = await Promise.all([
        supabase
          .from("ad_reports")
          .select("id, ad_id, status, reporter_email")
          .in("ad_id", adIds)
          .limit(5000),
        supabase.from("blocked_ads").select("ad_id").in("ad_id", adIds).limit(5000),
      ]);
      const aggregated = aggregateModerationReportsByAdEdge(
        Array.isArray(reportsRes?.data) ? reportsRes.data : [],
      );
      Object.assign(reportsMap, aggregated.reportsMap);
      Object.assign(escalatedReportsMap, aggregated.escalatedReportsMap);
      for (const b of blockedAdsRes?.data || []) {
        if (b?.ad_id) dismissalsMap[String(b.ad_id)] = (dismissalsMap[String(b.ad_id)] || 0) + 1;
      }
    }
  }

  const attachStats = async (
    list: Record<string, unknown>[],
    isHighlight = false,
  ) =>
    list.map((item) => {
      const id = String(item.id || "");
      const boost = boostTotals.get(id);
      const targetImps = Math.max(0, Number(item.impressions || 0));
      const deliveredImps = Math.max(0, Number(item.impression_count ?? item.views ?? 0));
      const mutualTargetCount = !isHighlight
        ? Array.isArray(item.mutual_targets)
          ? Math.min(
              50,
              new Set(
                item.mutual_targets
                  .map((e: unknown) => String(e ?? "").toLowerCase().trim())
                  .filter(Boolean),
              ).size,
            )
          : Math.max(0, Math.min(50, Number(item.mutual_target_count || 0)))
        : 0;
      const rawMutualDelivered = !isHighlight ? Math.max(0, Number(item.mutual_impression_count || 0)) : 0;
      const mutualDeliveredImps =
        mutualTargetCount > 0 ? Math.min(mutualTargetCount, rawMutualDelivered) : rawMutualDelivered;
      const totalDeliveredImps = deliveredImps + mutualDeliveredImps;
      const totalTargetImps = targetImps + mutualTargetCount;
      const progressPct = targetImps > 0 ? Math.min(100, Math.round((deliveredImps / targetImps) * 100)) : 0;
      const staleReset =
        item.last_reset_date &&
        String(item.last_reset_date).slice(0, 10) < todayUtc &&
        Number(item.daily_impression_count || 0) > 0;
      const pollOpts = isHighlight ? [] : normalizePollOptionsEdge(item.poll_options);
      const hasPoll = pollOpts.length >= 2;
      const pollCounts = hasPoll ? normalizePollCountsEdge(item.poll_vote_counts, pollOpts.length) : [];
      const pollSum = pollCounts.reduce((s, n) => s + n, 0);
      const pollTotal = hasPoll
        ? Math.max(pollSum, Math.max(0, Math.floor(Number(item.poll_total_votes) || 0)))
        : 0;
      const rawStyle = String(item.post_style || "").trim().toLowerCase();
      const postStyle = rawStyle === "plain" || rawStyle === "branded" ? rawStyle : "standard";
      const bookmarkCount = Math.max(0, Number(item.bookmark_count || 0));
      const pinCount = Math.max(0, Number(item.pin_count || 0));
      const pitchRequestCount = Math.max(0, Number(item.pitch_request_count || 0));
      const pendingPitchCount = Math.max(0, Number(item.pending_pitch_count || 0));
      const reminderSentCount = Math.max(0, Number(item.reminder_sent_count || 0));

      const normalized = {
        ...item,
        ...(staleReset ? { daily_impression_count: 0 } : {}),
        impression_count: deliveredImps,
        ...(isHighlight ? { views: deliveredImps } : { seen: deliveredImps }),
        ...(!isHighlight
          ? {
              mutual_impression_count: mutualDeliveredImps,
              mutual_target_count: mutualTargetCount,
              total_impression_count: totalDeliveredImps,
              total_target_impressions: totalTargetImps,
              clicks_poll: Math.max(0, Number(item.clicks_poll || 0)),
              poll_question: hasPoll && typeof item.poll_question === "string" ? item.poll_question.trim() : null,
              poll_options: hasPoll ? pollOpts : [],
              poll_vote_counts: hasPoll ? pollCounts : [],
              poll_total_votes: pollTotal,
            }
          : {}),
        post_style: postStyle,
        remaining_impressions: Math.max(0, targetImps - deliveredImps),
        progress_percent: progressPct,
        fraud_intercepted_count: Math.max(0, Number(item.fraud_intercepted_count || 0)),
        bookmark_count: bookmarkCount,
        pin_count: pinCount,
        pitch_request_count: pitchRequestCount,
        pending_pitch_count: pendingPitchCount,
        reminder_sent_count: reminderSentCount,
        ...(item.is_admin_post
          ? { is_boosted: false, boosted_amount: 0 }
          : boost || Number(item.boosted_amount || 0) > 0
          ? {
              is_boosted: Boolean(item.is_boosted || boost || Number(item.boosted_amount || 0) > 0),
              boosted_amount:
                Math.round(
                  Math.max(
                    Math.max(0, Number(item.boosted_amount || 0) || 0),
                    boost?.boosted_amount || 0,
                  ) * 100,
                ) / 100,
              boosted_at: item.boosted_at || boost?.boosted_at,
            }
          : {}),
      };
      const { total_spend, effective_cpc, total_clicks, ctr } = computeAdSpendMetricsEdge(normalized);
      return {
        ...normalized,
        total_spend,
        effective_cpc,
        total_clicks,
        ctr,
      };
    });

  const applyShardDeltasToAds = (
    rows: Record<string, unknown>[],
    pinDeltas: Record<string, number>,
    pitchDeltas: Record<string, { requestDelta: number; pendingDelta: number }>,
  ) =>
    rows.map((item) => {
      const id = String(item?.id || "");
      const pinDelta = id ? pinDeltas[id] || 0 : 0;
      const pitchDelta = id ? pitchDeltas[id] : undefined;
      if (!pinDelta && !pitchDelta) return item;
      return {
        ...item,
        pin_count: Math.max(0, Number(item.pin_count || 0) + pinDelta),
        pitch_request_count: Math.max(
          0,
          Number(item.pitch_request_count || 0) + (pitchDelta?.requestDelta || 0),
        ),
        pending_pitch_count: Math.max(
          0,
          Number(item.pending_pitch_count || 0) + (pitchDelta?.pendingDelta || 0),
        ),
      };
    });

  const activeAdIds = Array.from(
    new Set(combinedAds.map((a: Record<string, unknown>) => String(a?.id || "")).filter(Boolean)),
  );

  if (isSubsequentPage) {
    const [sanitizedAdsQueue, sanitizedAdsActive, pinShardDeltas, pitchShardDeltas] = await Promise.all([
      attachStats(pagedQueueRows, false),
      attachStats(combinedAds, false),
      fetchEdgePinShardDeltas(supabase, activeAdIds),
      fetchEdgePitchShardDeltas(supabase, activeAdIds),
    ]);
    // Page 2+ omits summary KPIs & never touches page-1 Redis cache so full KPIs stay intact.
    const pageBase: Record<string, unknown> = {
      adsQueue: applyShardDeltasToAds(sanitizedAdsQueue, pinShardDeltas, pitchShardDeltas),
      adsActive: applyShardDeltasToAds(sanitizedAdsActive, pinShardDeltas, pitchShardDeltas),
      reportsMap,
      escalatedReportsMap,
      dismissalsMap,
      adsNextCursor,
      adsHasMore,
      nextCursor: adsNextCursor,
      hasMore: adsHasMore,
    };
    const livePagePayload = await applyEdgeLiveOverlays(pageBase, cleanEmail);
    const etag = await computeEdgeWeakEtag(livePagePayload);
    return jsonResponse(livePagePayload, 200, {
      ...NO_STORE_HEADERS,
      ETag: etag,
      "X-Cache": "BYPASS",
    });
  }

  const [
    rawSanitizedAdsQueue,
    rawSanitizedAdsActive,
    highlightsQueue,
    highlightsActive,
    rawBookmarkRestriction,
    pinShardDeltas,
    pitchShardDeltas,
  ] = await Promise.all([
    attachStats(pagedQueueRows, false),
    attachStats(combinedAds, false),
    attachStats(highlightsQueueRes.data || [], true),
    attachStats(highlightsActiveRes.data || [], true),
    getBookmarkRestrictionStatusEdge(supabase, cleanEmail).catch(() => null),
    fetchEdgePinShardDeltas(supabase, activeAdIds),
    fetchEdgePitchShardDeltas(supabase, activeAdIds),
  ]);
  const sanitizedAdsQueue = applyShardDeltasToAds(rawSanitizedAdsQueue, pinShardDeltas, pitchShardDeltas);
  const sanitizedAdsActive = applyShardDeltasToAds(rawSanitizedAdsActive, pinShardDeltas, pitchShardDeltas);
  const bookmarkRestriction = rawBookmarkRestriction?.unavailable ? null : rawBookmarkRestriction;
  const { analyticsSeries, analyticsSummary, adAnalyticsMap } = await buildEdgeCampaignAnalyticsPayload({
    supabase,
    adIds,
    adsQueue: sanitizedAdsQueue,
    adsActive: sanitizedAdsActive,
  });

  const basePayload: Record<string, unknown> = {
    adsQueue: sanitizedAdsQueue,
    adsActive: sanitizedAdsActive,
    highlightsQueue,
    highlightsActive,
    ratedAdIds: (ratingsRes.data || []).map((r: { ad_id: string }) => r.ad_id),
    reportsMap,
    escalatedReportsMap,
    dismissalsMap,
    advertiserBlockCount,
    bookmarkRestriction,
    analyticsSeries,
    analyticsSummary,
    adAnalyticsMap,
    adsNextCursor,
    adsHasMore,
    nextCursor: adsNextCursor,
    hasMore: adsHasMore,
  };

  const hasPrimaryEdgeError = Boolean(
    adsQueueRes.error || adsActiveRes.error || adsCompletedRes.error || addsCompletedRes.error
  );
  if (isDefaultLimit && !hasPrimaryEdgeError) {
    await upstashPipeline([
      [
        "SET",
        edgeCacheKey,
        JSON.stringify({ __edgeCampaignCacheV1: true, base: basePayload }),
        "EX",
        EDGE_CAMPAIGNS_CACHE_TTL_SEC,
      ],
    ]).catch(() => null);
  }

  const livePayload = await applyEdgeLiveOverlays(basePayload, cleanEmail);
  const etag = await computeEdgeWeakEtag(livePayload);
  const cacheStatus = isDefaultLimit ? "MISS" : "BYPASS";
  if (!forceRefresh && etagMatchesEdge(ifNoneMatch, etag)) {
    return new Response(null, {
      status: 304,
      headers: { ...NO_STORE_HEADERS, ETag: etag, "X-Cache": cacheStatus },
    });
  }

  return jsonResponse(livePayload, 200, {
    ...NO_STORE_HEADERS,
    ETag: etag,
    "X-Cache": cacheStatus,
  });
}
