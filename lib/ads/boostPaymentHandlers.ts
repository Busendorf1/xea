import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import redisConnection, * as redisModule from "@/lib/redis";
import { isRedisReady } from "@/lib/redis";
import { spendWalletBalanceAtomic, refundWalletDeductionAtomic } from "@/lib/services/payoutSettlementService";
import { invalidateCachedProfile, invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { bridgeMobilePaymentCallbackUrl } from "../payment/paymentLookup";
import { applyCampaignBoostDatabaseUpdates, BoostSourceTable } from "./boostHelpers";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import { dbAcquireReplayGuard, dbReleaseReplayGuard } from "@/lib/security/replayGuardDb";
import { isMissingRpcFunctionError } from "./activeEditMerge";

export interface BoostPaymentContext {
  req: NextRequest;
  ad: any;
  adId: string;
  emailLower: string;
  isHighlight: boolean;
  sourceTable: BoostSourceTable;
  updatePayload: Record<string, any>;
  effectiveCost: number;
  adFloorRate: number;
  hlFloorNgn?: number;
  totalCost: number;
  addImpressionsNum: number;
  addDaysNum: number;
  normalizedUserFrequencyCap?: number;
  dailyRetargetCap?: unknown;
  customPriorityBid?: unknown;
  customPriorityBidNgn?: number;
  clientCallbackUrl?: unknown;
  idempotencyKey?: string;
  gender?: unknown;
  country?: unknown;
  state?: unknown;
  province?: unknown;
  industry?: unknown;
  interest?: unknown;
}

const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]+$/;

function resolveBoostIdempotencyKey(ctx: BoostPaymentContext): { ok: true; key: string } | { ok: false; response: NextResponse } {
  const ctxKey =
    ctx.idempotencyKey !== undefined && ctx.idempotencyKey !== null
      ? String(ctx.idempotencyKey).trim()
      : "";
  const hdrKey = (ctx.req?.headers?.get("x-idempotency-key") || "").trim();
  const raw = ctxKey || hdrKey;
  if (!raw) return { ok: true, key: "" };
  if (raw.length < 8 || raw.length > 128 || !IDEMPOTENCY_KEY_RE.test(raw)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Invalid 'x-idempotency-key'. Must be 8-128 characters using letters, numbers, '.', '_', ':', or '-'." },
        { status: 400 }
      ),
    };
  }
  return { ok: true, key: raw };
}

function resolveBoostCardReplayResponse(
  existingPay: any,
  reference: string,
  emailLower: string,
  adId: string,
  expectedType: string,
  totalCost: number,
  addImpressionsNum: number,
  addDaysNum: number,
  effectiveCost: number,
  dailyRetargetCap: unknown,
  normalizedUserFrequencyCap: number | undefined,
  canonicalCustomPriorityNgn: number
): NextResponse {
  const existingOwner = String(existingPay.user_email || "").toLowerCase().trim();
  if (existingOwner && existingOwner !== emailLower) {
    return NextResponse.json(
      { error: "Idempotency key conflict.", code: "IDEMPOTENCY_CONFLICT" },
      { status: 409 }
    );
  }
  const existingStatus = String(existingPay.status || "").toLowerCase().trim();
  const existingMeta = (existingPay.metadata || {}) as Record<string, unknown>;
  const existingUrl = String(
    existingMeta.paymentUrl || existingMeta.authorization_url || existingMeta.checkout_url || ""
  ).trim();
  if (existingStatus === "success" || existingStatus === "completed" || existingStatus === "activating") {
    return NextResponse.json(
      { error: "This boost payment has already been completed or is activating.", reference },
      { status: 409 }
    );
  }
  if (existingStatus === "pending") {
    const typeMismatch = String(existingPay.type || "").toLowerCase().trim() !== expectedType;
    const amtMismatch = Math.abs(Number(existingPay.amount || 0) - totalCost) > 0.01;
    const exTargetId = String(existingMeta.ad_id ?? existingMeta.highlight_id ?? "").trim();
    const targetMismatch = Boolean(exTargetId && exTargetId !== adId);
    const impMismatch =
      existingMeta.additional_impressions !== undefined &&
      Number(existingMeta.additional_impressions) !== addImpressionsNum;
    const daysMismatch =
      existingMeta.additional_days !== undefined &&
      Number(existingMeta.additional_days) !== addDaysNum;
    const rateMismatch =
      existingMeta.cost_per_impression !== undefined &&
      Math.abs(Number(existingMeta.cost_per_impression) - effectiveCost) > 0.01;
    const retargetMismatch =
      dailyRetargetCap !== undefined &&
      existingMeta.daily_retarget_cap !== undefined &&
      Number(existingMeta.daily_retarget_cap) !== Number(dailyRetargetCap);
    const freqMismatch =
      normalizedUserFrequencyCap !== undefined &&
      existingMeta.user_frequency_cap !== undefined &&
      Number(existingMeta.user_frequency_cap) !== normalizedUserFrequencyCap;
    const priorityMismatch =
      existingMeta.custom_priority_bid_ngn !== undefined &&
      Math.abs(Number(existingMeta.custom_priority_bid_ngn) - canonicalCustomPriorityNgn) > 0.01;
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
      return NextResponse.json(
        { error: "Idempotency key reuse detected with different boost parameters." },
        { status: 409 }
      );
    }
    if (existingUrl) {
      return NextResponse.json({
        success: true,
        reused: true,
        paymentMethod: "card",
        paymentUrl: existingUrl,
        reference: String(existingMeta.gateway_reference || existingMeta.kora_reference || reference),
        boostReference: reference,
        totalCost: Number(existingPay.amount || totalCost),
      });
    }
    return NextResponse.json(
      { error: "Duplicate boost payment initialization is already in progress.", reference },
      { status: 409 }
    );
  }
  return NextResponse.json(
    { error: "Duplicate boost payment initialization is already in progress.", reference },
    { status: 409 }
  );
}

function hashBoostIdempotencySeed(emailLower: string, cleanKey: string): string {
  return crypto
    .createHash("sha256")
    .update(`${emailLower}:${cleanKey}`)
    .digest("hex")
    .slice(0, 24);
}

const RELEASE_OWNED_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

export async function executeBoostWalletPayment(ctx: BoostPaymentContext): Promise<NextResponse> {
  const {
    ad,
    adId,
    emailLower,
    isHighlight,
    sourceTable,
    updatePayload,
    effectiveCost,
    adFloorRate,
    totalCost,
    addImpressionsNum,
    addDaysNum,
  } = ctx;

  const idemCheck = resolveBoostIdempotencyKey(ctx);
  if (!idemCheck.ok) {
    return idemCheck.response;
  }
  const safeIdemKey = idemCheck.key;

  const walletLockKey = `lock:wallet:${emailLower}`;
  const walletLockToken = crypto.randomUUID();
  let lockAcquired = false;
  let lockInDb = false;

  const acquireWalletLockFromDb = async (): Promise<NextResponse | null> => {
    const dbLock = await dbAcquireReplayGuard({
      setNx: [{ key: walletLockKey, value: walletLockToken, ttlSeconds: 60 }],
    });
    if (dbLock.ok) {
      lockAcquired = true;
      lockInDb = true;
      return null;
    }
    if (!dbLock.unavailable) {
      return NextResponse.json(
        { error: "Another wallet transaction is currently in progress. Please wait a moment." },
        { status: 429 }
      );
    }
    return NextResponse.json(
      { error: "Wallet lock service temporarily unavailable. Please try again shortly." },
      { status: 503 }
    );
  };

  try {
    if (!isRedisReady()) {
      const fallbackErr = await acquireWalletLockFromDb();
      if (fallbackErr) return fallbackErr;
    } else {
      let strictRunner: (<R>(cb: () => Promise<R>) => Promise<R>) | undefined;
      try {
        strictRunner = (
          redisModule as { runWithRedisErrorsThrown?: <R>(cb: () => Promise<R>) => Promise<R> }
        ).runWithRedisErrorsThrown;
      } catch {
        strictRunner = undefined;
      }
      const doSet = () => redisConnection.set(walletLockKey, walletLockToken, "EX", 60, "NX");
      const acquired = await (
        typeof strictRunner === "function" ? strictRunner(doSet) : doSet()
      ).catch(() => "OUTAGE");
      if (acquired === "OUTAGE") {
        const fallbackErr = await acquireWalletLockFromDb();
        if (fallbackErr) return fallbackErr;
      } else if (!acquired) {
        if (!isRedisReady()) {
          const fallbackErr = await acquireWalletLockFromDb();
          if (fallbackErr) return fallbackErr;
        } else {
          return NextResponse.json(
            { error: "Another wallet transaction is currently in progress. Please wait a moment." },
            { status: 429 }
          );
        }
      } else {
        lockAcquired = true;
      }
    }

    const reference = safeIdemKey
      ? `wallet_boost_${hashBoostIdempotencySeed(emailLower, safeIdemKey)}`
      : `wallet_boost_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const boostReason = isHighlight ? "boost_highlight" : "boost_campaign";
    const spendRes = await spendWalletBalanceAtomic(emailLower, totalCost, boostReason, reference);

    if (!spendRes.success) {
      const isConflict = spendRes.code === "IDEMPOTENCY_CONFLICT";
      const isBusyOrUnavailable =
        Boolean(spendRes.rpcFailed) ||
        Boolean(spendRes.isAmbiguousTimeout) ||
        spendRes.code === "LOCK_TIMEOUT" ||
        spendRes.code === "RPC_UNAVAILABLE" ||
        spendRes.code === "RPC_ERROR";
      return NextResponse.json(
        {
          error: spendRes.error || "Insufficient fund",
          ...(spendRes.code ? { code: spendRes.code } : {}),
        },
        { status: isConflict ? 409 : isBusyOrUnavailable ? 503 : 400 }
      );
    }

    if (spendRes.alreadyProcessed) {
      return NextResponse.json(
        {
          error: "Duplicate boost request detected. This boost has already been processed.",
          already_processed: true,
          reference,
        },
        { status: 409 }
      );
    }

    const newBalance = spendRes.newBalance ?? 0;

    try {
      await applyCampaignBoostDatabaseUpdates({
        ad,
        adId,
        emailLower,
        isHighlight,
        sourceTable,
        updatePayload,
        effectiveCost,
        adFloorRate,
        hlFloorNgn: ctx.hlFloorNgn,
        reference,
        addImpressionsNum,
        addDaysNum,
        boostAmount: totalCost,
        dailyRetargetCap:
          ctx.dailyRetargetCap !== undefined
            ? Number(ctx.dailyRetargetCap)
            : updatePayload.daily_retarget_cap,
        patch: {
          ...(ctx.normalizedUserFrequencyCap !== undefined
            ? { user_frequency_cap: ctx.normalizedUserFrequencyCap }
            : {}),
          ...(ctx.gender ? { gender: ctx.gender } : {}),
          ...(ctx.country !== undefined ? { country: ctx.country } : {}),
          ...(ctx.state !== undefined ? { state: ctx.state } : {}),
          ...(ctx.province !== undefined ? { province: ctx.province } : {}),
          ...(ctx.industry
            ? { industry: Array.isArray(ctx.industry) ? ctx.industry : [ctx.industry] }
            : {}),
          ...(ctx.interest
            ? { interest: Array.isArray(ctx.interest) ? ctx.interest : [ctx.interest] }
            : {}),
        },
      });
    } catch (dbApplyErr: any) {
      console.error("❌ Boost DB apply failed; rolling back wallet deduction:", dbApplyErr);
      let refundSucceeded = false;
      try {
        const refundRes = await refundWalletDeductionAtomic(emailLower, totalCost, "boost_db_apply_failed", reference);
        if (refundRes?.success) {
          refundSucceeded = true;
        } else {
          console.error(
            JSON.stringify({
              level: "critical",
              event: "boost_refund_failed",
              reference,
              adId,
              amount: totalCost,
              code: refundRes?.code,
              error: refundRes?.error || "Refund RPC returned unsuccessful",
              needsReconciliation: Boolean(refundRes?.needsReconciliation ?? true),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } catch (refundErr) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "boost_refund_failed",
            reference,
            adId,
            amount: totalCost,
            error: refundErr instanceof Error ? refundErr.message : String(refundErr),
            timestamp: new Date().toISOString(),
          })
        );
      }
      return NextResponse.json(
        {
          error: refundSucceeded
            ? "Failed to apply campaign boost. Your wallet balance has been restored."
            : "Failed to apply campaign boost. Your refund is queued for immediate reconciliation; please check your statement or contact support.",
          ...(refundSucceeded ? {} : { needsReconciliation: true, reference }),
        },
        { status: 500 }
      );
    }

    const boostUserId = await resolveUserIdByEmail(emailLower).catch(() => null);
    let ledgerSyncPending = false;
    const paymentRowPayload = {
      user_email: emailLower,
      ...(boostUserId ? { user_id: boostUserId } : {}),
      reference,
      amount: totalCost,
      status: "success",
      type: boostReason,
      description: isHighlight
        ? `Non-refundable Boost priority top-up for Highlight #${adId.substring(0, 8)}`
        : `Non-refundable Boost priority top-up for Ad #${adId.substring(0, 8)}`,
      metadata: {
        ad_id: adId,
        ...(isHighlight ? { highlight_id: adId } : {}),
        type: boostReason,
        is_highlight: isHighlight,
        additional_impressions: addImpressionsNum,
        additional_days: addDaysNum,
        cost_per_impression: effectiveCost,
        ...(isHighlight
          ? { newBidPrice: effectiveCost }
          : { newCostPerImpression: effectiveCost }),
        payment_method: "wallet",
        currency: "NGN",
        non_refundable: true,
      },
    };
    let paymentInsertErr: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { error: boostPayErr } = await supabaseAdmin
          .from("payments")
          .insert(paymentRowPayload);
        if (!boostPayErr) {
          paymentInsertErr = null;
          break;
        }
        const errCode = String((boostPayErr as any)?.code || "");
        if (errCode === "23505") {
          paymentInsertErr = null;
          break;
        }
        paymentInsertErr = boostPayErr;
      } catch (payLogErr) {
        paymentInsertErr = payLogErr;
      }
    }
    if (paymentInsertErr) {
      ledgerSyncPending = true;
      console.error(
        JSON.stringify({
          level: "critical",
          event: "boost_payment_log_failed",
          reference,
          adId,
          userEmail: emailLower,
          amount: totalCost,
          type: boostReason,
          error:
            paymentInsertErr instanceof Error
              ? paymentInsertErr.message
              : paymentInsertErr?.message || String(paymentInsertErr),
          timestamp: new Date().toISOString(),
        })
      );
      if (isRedisReady() && typeof (redisConnection as any).lpush === "function") {
        await (redisConnection as any)
          .lpush(
            "reconciliation:missing_boost_payments",
            JSON.stringify({
              reference,
              adId,
              userEmail: emailLower,
              amount: totalCost,
              type: boostReason,
              createdAt: new Date().toISOString(),
            })
          )
          .catch(() => {});
      }
    }

    // Balanced double-entry ledger write (user -> platform@paayh.com).
    // Only ignore genuinely missing RPC (42883/PGRST202); flag other failures for reconciliation.
    const amountKobo = Math.round(totalCost * 100);
    if (amountKobo > 0 && typeof (supabaseAdmin as any)?.rpc === "function") {
      try {
        const { error: ledgerErr } = await supabaseAdmin.rpc("write_double_entry_ledger_pair", {
          p_base_reference: reference,
          p_sender_email: emailLower,
          p_recipient_email: "platform@paayh.com",
          p_amount_kobo: amountKobo,
          p_sender_user_id: boostUserId || null,
          p_recipient_user_id: null,
          // Pass NULL for sender snapshot balance to avoid stale overwrites under concurrent
          // wallet operations and prevent undefined->0 wipes (matches claimFallback.ts).
          p_sender_balance_kobo: null,
          p_recipient_balance_kobo: null,
          p_metadata: {
            source: "wallet_boost",
            type: boostReason,
            target_id: adId,
            is_highlight: isHighlight,
          },
        });
        if (ledgerErr && !isMissingRpcFunctionError(ledgerErr, "write_double_entry_ledger_pair")) {
          ledgerSyncPending = true;
          console.error(
            JSON.stringify({
              level: "critical",
              event: "boost_ledger_pair_write_failed",
              reference,
              adId,
              userEmail: emailLower,
              amountKobo,
              type: boostReason,
              error: ledgerErr?.message || String(ledgerErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } catch (ledgerThrow) {
        ledgerSyncPending = true;
        console.error(
          JSON.stringify({
            level: "critical",
            event: "boost_ledger_pair_write_failed",
            reference,
            adId,
            userEmail: emailLower,
            amountKobo,
            type: boostReason,
            error: ledgerThrow instanceof Error ? ledgerThrow.message : String(ledgerThrow),
            timestamp: new Date().toISOString(),
          })
        );
      }
    }

    await Promise.all([
      invalidateCachedProfile(emailLower),
      invalidateCachedUserCampaigns(emailLower).catch(() => {}),
      isRedisReady() && typeof (redisConnection as any).incr === "function"
        ? redisConnection.incr(`statement:ver:${emailLower}`).catch(() => {})
        : Promise.resolve(),
    ]);

    const boostedAt = new Date().toISOString();
    try {
      const notifRow = {
        user_email: emailLower,
        ...(boostUserId ? { user_id: boostUserId } : {}),
        title: isHighlight ? "Highlight Boosted" : "Campaign Boosted",
        message: isHighlight
          ? `Boosted with ₦${totalCost.toLocaleString()} (+${addDaysNum}d, ₦${effectiveCost.toLocaleString()}/day).`
          : `Boosted with ₦${totalCost.toLocaleString()} (+${addImpressionsNum.toLocaleString()} attentions, ₦${effectiveCost.toLocaleString()}/view).`,
        created_at: boostedAt,
      };
      await supabaseAdmin.from("notifications").insert(notifRow);
      await invalidateUserNotificationCaches(emailLower).catch(() => {});
      const { dispatchNotificationWebhook } = await import("@/lib/webhookDispatcher");
      dispatchNotificationWebhook(notifRow).catch(() => {});
    } catch (notifErr) {
      console.warn("⚠️ Boost notification notice:", notifErr);
    }

    return NextResponse.json({
      success: true,
      paymentMethod: "wallet",
      reference,
      totalCost,
      boostedAmount: totalCost,
      boostedAt,
      newBalance,
      ...(ledgerSyncPending ? { ledgerSyncPending: true } : {}),
      message: isHighlight
        ? `Boosted with ₦${totalCost.toLocaleString()}! Priority spotlight delivery is now active.`
        : `Boosted with ₦${totalCost.toLocaleString()}! Priority feed delivery is now active.`,
    });
  } finally {
    if (lockAcquired) {
      if (lockInDb) {
        await dbReleaseReplayGuard([walletLockKey], walletLockToken);
      } else if (isRedisReady()) {
        if (typeof (redisConnection as any).eval === "function") {
          await (redisConnection as any)
            .eval(RELEASE_OWNED_LOCK_LUA, 1, walletLockKey, walletLockToken)
            .catch(() => {});
        } else {
          const cur = await redisConnection.get(walletLockKey).catch(() => null);
          if (cur === walletLockToken) {
            await redisConnection.del(walletLockKey).catch(() => {});
          }
        }
      }
    }
  }
}

export async function executeBoostCardCheckout(ctx: BoostPaymentContext): Promise<NextResponse> {
  const {
    req,
    adId,
    emailLower,
    isHighlight,
    effectiveCost,
    totalCost,
    addImpressionsNum,
    addDaysNum,
    normalizedUserFrequencyCap,
    dailyRetargetCap,
    customPriorityBid,
    customPriorityBidNgn,
    clientCallbackUrl,
    gender,
    country,
    state,
    province,
    industry,
    interest,
  } = ctx;

  const idemCheck = resolveBoostIdempotencyKey(ctx);
  if (!idemCheck.ok) {
    return idemCheck.response;
  }
  const safeIdemKey = idemCheck.key;
  const reference = safeIdemKey
    ? `BOOST-${hashBoostIdempotencySeed(emailLower, safeIdemKey)}`
    : `BOOST-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const expectedType = isHighlight ? "boost_highlight" : "boost_campaign";
  const allowedOrigins = new Set<string>(["https://paayh.com", "https://www.paayh.com"]);
  if (req.nextUrl?.origin) allowedOrigins.add(req.nextUrl.origin);
  for (const envUrl of [process.env.APP_BASE_URL, process.env.AUTH0_BASE_URL, process.env.NEXT_PUBLIC_BASE_URL]) {
    if (envUrl) {
      try {
        allowedOrigins.add(new URL(envUrl).origin);
      } catch {}
    }
  }
  const reqOriginHdr = (req.headers.get("origin") || "").trim();
  const safeOriginFromHdr = (() => {
    if (!reqOriginHdr) return null;
    try {
      const parsed = new URL(reqOriginHdr);
      return allowedOrigins.has(parsed.origin) ? parsed.origin : null;
    } catch {
      return null;
    }
  })();
  const origin =
    safeOriginFromHdr ||
    req.nextUrl?.origin ||
    (() => {
      try {
        return new URL(process.env.APP_BASE_URL || process.env.AUTH0_BASE_URL || "https://paayh.com").origin;
      } catch {
        return "https://paayh.com";
      }
    })();
  const isMobile = !!req.headers.get("x-user-email") && !reqOriginHdr.includes("http");
  const defaultCallback = isMobile ? "xea-auth://payment-callback" : `${origin}/logged-in`;
  const { sanitizeRedirectUrl } = await import("@/lib/security/redirectHelper");
  let baseCallback = defaultCallback;
  if (typeof clientCallbackUrl === "string" && clientCallbackUrl.trim() !== "") {
    const sanitized = sanitizeRedirectUrl(clientCallbackUrl.trim());
    baseCallback = sanitized.startsWith("/") ? `${origin}${sanitized}` : sanitized;
  }
  const separator = baseCallback.includes("?") ? "&" : "?";
  const rawCallbackUrl = `${baseCallback}${separator}boost_ref=${encodeURIComponent(reference)}&payment_ref=${encodeURIComponent(reference)}${
    isHighlight ? "&type=boost_highlight&tab=highlights" : "&type=boost_campaign"
  }`;
  const callbackUrl = bridgeMobilePaymentCallbackUrl(rawCallbackUrl, origin);

  const canonicalCustomPriorityNgn =
    typeof customPriorityBidNgn === "number" && Number.isFinite(customPriorityBidNgn) && customPriorityBidNgn > 0
      ? Number(customPriorityBidNgn.toFixed(2))
      : 0;

  const boostMetadata: Record<string, unknown> = {
    user_email: emailLower,
    ad_id: adId,
    ...(isHighlight ? { highlight_id: adId } : {}),
    type: isHighlight ? "boost_highlight" : "boost_campaign",
    is_highlight: isHighlight,
    additional_impressions: addImpressionsNum,
    additional_days: addDaysNum,
    cost_per_impression: effectiveCost,
    ...(isHighlight
      ? { newBidPrice: effectiveCost }
      : { newCostPerImpression: effectiveCost }),
    user_frequency_cap: normalizedUserFrequencyCap,
    daily_retarget_cap: dailyRetargetCap,
    currency: "NGN",
    custom_priority_bid_currency: "NGN",
    custom_priority_bid_ngn: canonicalCustomPriorityNgn,
    customPriorityBid: canonicalCustomPriorityNgn || customPriorityBid,
    gender,
    country,
    state,
    province,
    industry,
    interest,
    payment_method: "card",
  };

  const boostUserId = await resolveUserIdByEmail(emailLower).catch(() => null);
  let retryingFailedBoostRow = false;
  if (safeIdemKey) {
    const existingRes = await supabaseAdmin
      .from("payments")
      .select("user_email, status, type, amount, metadata")
      .eq("reference", reference)
      .maybeSingle();
    const existingPay = existingRes?.data;
    if (existingPay) {
      const existingStatus = String(existingPay.status || "").toLowerCase().trim();
      if (existingStatus === "failed") {
        const existingOwner = String(existingPay.user_email || "").toLowerCase().trim();
        if (existingOwner && existingOwner !== emailLower) {
          return NextResponse.json(
            { error: "Idempotency key conflict.", code: "IDEMPOTENCY_CONFLICT" },
            { status: 409 }
          );
        }
        retryingFailedBoostRow = true;
      } else {
        return resolveBoostCardReplayResponse(
          existingPay,
          reference,
          emailLower,
          adId,
          expectedType,
          totalCost,
          addImpressionsNum,
          addDaysNum,
          effectiveCost,
          dailyRetargetCap,
          normalizedUserFrequencyCap,
          canonicalCustomPriorityNgn
        );
      }
    }
  }

  let pendingPayErr: any = null;
  if (retryingFailedBoostRow) {
    const updRes = await supabaseAdmin
      .from("payments")
      .update({
        amount: totalCost,
        status: "pending",
        type: expectedType,
        description: isHighlight
          ? `Card payment boost top-up for Highlight #${adId.substring(0, 8)}`
          : `Card payment boost top-up for Ad #${adId.substring(0, 8)}`,
        metadata: boostMetadata,
      })
      .eq("reference", reference)
      .eq("user_email", emailLower)
      .eq("status", "failed")
      .select("reference")
      .maybeSingle();
    pendingPayErr = updRes.error;
    if (!pendingPayErr && !updRes.data) {
      const racedRes = await supabaseAdmin
        .from("payments")
        .select("user_email, status, type, amount, metadata")
        .eq("reference", reference)
        .maybeSingle();
      if (racedRes?.data) {
        return resolveBoostCardReplayResponse(
          racedRes.data,
          reference,
          emailLower,
          adId,
          expectedType,
          totalCost,
          addImpressionsNum,
          addDaysNum,
          effectiveCost,
          dailyRetargetCap,
          normalizedUserFrequencyCap,
          canonicalCustomPriorityNgn
        );
      }
      return NextResponse.json(
        { error: "Duplicate boost payment initialization is already in progress.", reference },
        { status: 409 }
      );
    }
  } else {
    const { error } = await supabaseAdmin.from("payments").insert({
      user_email: emailLower,
      ...(boostUserId ? { user_id: boostUserId } : {}),
      reference,
      amount: totalCost,
      status: "pending",
      type: expectedType,
      description: isHighlight
        ? `Card payment boost top-up for Highlight #${adId.substring(0, 8)}`
        : `Card payment boost top-up for Ad #${adId.substring(0, 8)}`,
      metadata: boostMetadata,
    });
    pendingPayErr = error;
  }

  if (pendingPayErr) {
    if (safeIdemKey && String(pendingPayErr.code || "") === "23505") {
      const racedRes = await supabaseAdmin
        .from("payments")
        .select("user_email, status, type, amount, metadata")
        .eq("reference", reference)
        .maybeSingle();
      if (racedRes?.data) {
        return resolveBoostCardReplayResponse(
          racedRes.data,
          reference,
          emailLower,
          adId,
          expectedType,
          totalCost,
          addImpressionsNum,
          addDaysNum,
          effectiveCost,
          dailyRetargetCap,
          normalizedUserFrequencyCap,
          canonicalCustomPriorityNgn
        );
      }
      return NextResponse.json(
        { error: "Duplicate boost payment initialization is already in progress.", reference },
        { status: 409 }
      );
    }
    console.error("❌ Failed to insert pending boost payment row:", reference, pendingPayErr);
    return NextResponse.json(
      { error: "Failed to initialize boost payment session. Please try again." },
      { status: 500 }
    );
  }

  let paymentData: { authorization_url: string; reference?: string } | null = null;
  try {
    paymentData = await PayoutProvider.initializePayment({
      email: emailLower,
      amountInNaira: totalCost,
      callbackUrl,
      metadata: {
        ...boostMetadata,
        boost_reference: reference,
      },
      narration: isHighlight ? "Paayh Highlight Boost" : "Paayh Ad Boost",
      reference,
    });
  } catch (err: any) {
    console.error("❌ PayoutProvider boost init error:", err);
    if (process.env.NODE_ENV === "production") {
      try {
        const { error: markFailedErr } = await supabaseAdmin
          .from("payments")
          .update({ status: "failed" })
          .eq("reference", reference)
          .eq("status", "pending");
        if (markFailedErr) {
          console.error("❌ Failed to mark boost payment row failed:", reference, markFailedErr);
        }
      } catch {}
      return NextResponse.json({ error: "Failed to initialize payment gateway" }, { status: 502 });
    }
  }

  if (paymentData) {
    const boundGatewayRef = paymentData.reference || reference;
    if (safeIdemKey || (paymentData.reference && paymentData.reference !== reference)) {
      try {
        const { error: bindErr } = await supabaseAdmin
          .from("payments")
          .update({
            metadata: {
              ...boostMetadata,
              boost_reference: reference,
              kora_reference: boundGatewayRef,
              gateway_reference: boundGatewayRef,
              paymentUrl: paymentData.authorization_url,
              authorization_url: paymentData.authorization_url,
            },
          })
          .eq("reference", reference);
        if (bindErr) {
          console.error("❌ Failed to bind gateway metadata on boost payment:", reference, bindErr);
        }
      } catch (bindThrowErr) {
        console.error("❌ Failed to bind gateway metadata on boost payment (threw):", reference, bindThrowErr);
      }

      if (paymentData.reference && paymentData.reference !== reference) {
        try {
          await supabaseAdmin
            .from("payments")
            .update({ gateway_reference: paymentData.reference })
            .eq("reference", reference);
        } catch {}
      }
    }

    return NextResponse.json({
      success: true,
      paymentMethod: "card",
      paymentUrl: paymentData.authorization_url,
      reference: boundGatewayRef,
      boostReference: reference,
      totalCost,
    });
  }

  const mockUrl = new URL(callbackUrl);
  mockUrl.searchParams.set("reference", reference);
  mockUrl.searchParams.set("trxref", reference);
  if (isHighlight) {
    mockUrl.searchParams.set("type", "highlight");
    mockUrl.searchParams.set("tab", "highlights");
  }

  return NextResponse.json({
    success: true,
    paymentMethod: "card",
    paymentUrl: mockUrl.toString(),
    reference,
    totalCost,
    message: "Payment gateway link generated.",
  });
}
