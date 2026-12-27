import { NextResponse } from "next/server";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import redisConnection from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import {
  invalidateWithdrawalSyncCaches,
  isAmbiguousProviderError,
  isExplicitPreDispatchQueueableError,
  isTerminalBankAccountError,
} from "./initiateGuards";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";

export interface DispatchWithdrawalParams {
  reference: string;
  emailLower: string;
  activeGateway: string;
  withdrawAmount: number;
  netDisbursementAmount: number;
  transferFee: number;
  newBalance: number;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  shouldQueue: boolean;
  queueReason: string;
  paymentMetadata: Record<string, any>;
  clearanceTicket?: string;
  securityMeta?: Record<string, any>;
  deferredVerification?: boolean;
  onDebitSettled: () => void;
}

async function emitBlockedSignal(emailLower: string, reference: string, detail: string) {
  try {
    const mod = await import("@/lib/security/securitySignals");
    if (typeof mod.recordSecuritySignal === "function") {
      await mod.recordSecuritySignal("withdrawal_gate_blocked" as any, {
        email: emailLower,
        detail: `ref=${reference} ${detail}`.slice(0, 240),
      });
    }
  } catch {}
}

async function enqueueWithdrawalPayout(params: {
  reference: string;
  emailLower: string;
  withdrawAmount: number;
  netDisbursementAmount: number;
  transferFee: number;
  newBalance: number;
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
  paymentMetadata: Record<string, any>;
  queuedReason: string;
  notificationTitle?: string;
  notificationMessage: string;
  responseMessage: string;
  responseStatus?: number;
  responseSuccess?: boolean;
  skipRedisQueue?: boolean;
  extraResponseFields?: Record<string, any>;
  onDebitSettled: () => void;
}): Promise<NextResponse> {
  const {
    reference,
    emailLower,
    withdrawAmount,
    netDisbursementAmount,
    transferFee,
    newBalance,
    bankCode,
    bankName,
    accountNumber,
    accountName,
    paymentMetadata,
    queuedReason,
    notificationTitle = "Withdrawal Queued",
    notificationMessage,
    responseMessage,
    responseStatus = 200,
    responseSuccess = true,
    skipRedisQueue = false,
    extraResponseFields = {},
    onDebitSettled,
  } = params;

  const nowIso = new Date().toISOString();
  const anchoredQueuedAt = paymentMetadata?.queued_at || nowIso;
  const accountLast4 = paymentMetadata?.account_last4 || accountNumber.slice(-4);

  await supabaseAdmin
    .from("payments")
    .update({
      status: "queued",
      metadata: {
        ...paymentMetadata,
        account_last4: accountLast4,
        queued_reason: queuedReason,
        queued_at: anchoredQueuedAt,
      },
    })
    .eq("reference", reference);

  const securityStatus = String(paymentMetadata?.security_status || "").toLowerCase();
  const shouldSkipQueuePush =
    skipRedisQueue || securityStatus === "blocked" || securityStatus === "hold_review";

  const postUpdateJobs: Promise<unknown>[] = [
    (async () => {
      const notifUserId = await resolveUserIdByEmail(emailLower).catch(() => null);
      await supabaseAdmin.from("notifications").insert({
        user_email: emailLower,
        ...(notifUserId ? { user_id: notifUserId } : {}),
        title: notificationTitle,
        message: notificationMessage,
      });
    })(),
    invalidateWithdrawalSyncCaches(emailLower),
  ];

  if (!shouldSkipQueuePush) {
    postUpdateJobs.push(
      (async () => {
        try {
          await redisConnection.rpush(
            "queue:payouts",
            JSON.stringify({
              reference,
              amount: netDisbursementAmount,
              grossAmount: withdrawAmount,
              fee: transferFee,
              email: emailLower,
              bankCode,
              bankName,
              accountNumber: paymentMetadata?.accountNumber || accountNumber,
              account_last4: accountLast4,
              accountName,
              queuedAt: anchoredQueuedAt,
            })
          );
        } catch (redisErr) {
          console.warn("⚠️ Failed to push withdrawal to Redis payout queue:", redisErr);
        }
      })()
    );
  }

  await Promise.all(postUpdateJobs);
  onDebitSettled();

  return NextResponse.json(
    {
      success: responseSuccess,
      queued: true,
      status: "queued",
      message: responseMessage,
      reference,
      newBalance,
      fee: transferFee,
      netAmount: netDisbursementAmount,
      ...extraResponseFields,
    },
    { status: responseStatus }
  );
}

export async function dispatchImmediateOrQueuedWithdrawal(
  params: DispatchWithdrawalParams
): Promise<NextResponse> {
  const {
    reference,
    emailLower,
    activeGateway,
    withdrawAmount,
    netDisbursementAmount,
    transferFee,
    newBalance,
    bankCode,
    bankName,
    accountNumber,
    accountName,
    paymentMetadata,
    clearanceTicket,
    securityMeta,
    deferredVerification,
    onDebitSettled,
  } = params;
  let { shouldQueue, queueReason } = params;

  const accountLast4 = paymentMetadata?.account_last4 || accountNumber.slice(-4);
  const mergedMetadata: Record<string, any> = {
    ...paymentMetadata,
    account_last4: accountLast4,
    ...(securityMeta || {}),
    ...(deferredVerification !== undefined ? { deferred_verification: deferredVerification } : {}),
  };

  // 4. Check available disbursement float balance before attempting immediate payout
  if (!shouldQueue && activeGateway === "kora") {
    try {
      if (typeof (KoraService as any)?.getNairaBalance === "function") {
        const floatBal = await KoraService.getNairaBalance();
        const requiredFloat = Number((netDisbursementAmount + transferFee).toFixed(2));
        if (floatBal < requiredFloat) {
          shouldQueue = true;
          queueReason = "Scheduled payout window (batch processing)";
          console.log(
            `⏳ Kora float balance (₦${floatBal}) is below required payout amount (₦${requiredFloat} incl. fee). Queuing ref=${reference}.`
          );
        }
      } else if (!process.env.VITEST) {
        shouldQueue = true;
        queueReason = "Float balance verification unavailable (queued for safe dispatch)";
      }
    } catch (checkErr) {
      console.warn("⚠️ Could not check gateway float balance — queuing safely:", checkErr);
      shouldQueue = true;
      queueReason = "Float balance verification temporarily unavailable (queued for safe dispatch)";
    }
  }

  if (shouldQueue) {
    const isSecurityHold =
      String(mergedMetadata.security_status || "").toLowerCase() === "hold_review" ||
      String(mergedMetadata.security_status || "").toLowerCase() === "blocked";

    return enqueueWithdrawalPayout({
      reference,
      emailLower,
      withdrawAmount,
      netDisbursementAmount,
      transferFee,
      newBalance,
      bankCode,
      bankName,
      accountNumber,
      accountName,
      paymentMetadata: mergedMetadata,
      queuedReason: queueReason,
      notificationTitle: isSecurityHold ? "Withdrawal Under Review" : "Withdrawal Queued",
      notificationMessage: isSecurityHold
        ? `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} is under a quick security review and will be processed automatically once cleared.`
        : `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (Net: ₦${netDisbursementAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} after ₦${transferFee} network transfer fee) has been queued for our scheduled payout window.`,
      responseMessage: isSecurityHold
        ? "Withdrawal received and placed under a brief security review. Your funds are safe and will be processed or restored automatically."
        : `Withdrawal queued! ₦${netDisbursementAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} will arrive during our scheduled payout window (₦${transferFee} transfer fee applied).`,
      skipRedisQueue: isSecurityHold,
      onDebitSettled,
    });
  }

  // 5. Verify & consume single-use clearance ticket RIGHT BEFORE calling Kora payout
  const isProdStrict = process.env.NODE_ENV === "production" && !process.env.VITEST;
  if (clearanceTicket || isProdStrict) {
    if (!clearanceTicket) {
      await emitBlockedSignal(emailLower, reference, "missing_clearance_ticket");
      return enqueueWithdrawalPayout({
        reference,
        emailLower,
        withdrawAmount,
        netDisbursementAmount,
        transferFee,
        newBalance,
        bankCode,
        bankName,
        accountNumber,
        accountName,
        paymentMetadata: {
          ...mergedMetadata,
          security_status: "blocked",
          security_reasons: Array.from(
            new Set([...(Array.isArray(mergedMetadata.security_reasons) ? mergedMetadata.security_reasons : []), "missing_clearance_ticket"])
          ),
        },
        queuedReason: "Security clearance missing — held for manual review",
        notificationTitle: "Withdrawal Held for Security Review",
        notificationMessage: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} has been held for security verification. Your balance remains accounted for safely.`,
        responseMessage:
          "This withdrawal could not be cleared automatically and has been held for security review.",
        responseStatus: 403,
        responseSuccess: false,
        skipRedisQueue: true,
        extraResponseFields: { error: "Withdrawal held for security review.", securityStatus: "blocked" },
        onDebitSettled,
      });
    }

    let ticketOk = false;
    let ticketReason = "invalid_clearance_ticket";
    try {
      const gateMod = await import("@/lib/security/withdrawalSecurityGate");
      const consumed = await gateMod.consumeWithdrawalClearanceTicket(clearanceTicket, {
        userEmail: emailLower,
        reference,
        grossAmount: withdrawAmount,
        netAmount: netDisbursementAmount,
        bankCode,
        accountLast4,
        source: "web_initiate",
      });
      ticketOk = Boolean(consumed && consumed.valid === true);
      if (!ticketOk && consumed && typeof consumed === "object" && consumed.reason) {
        ticketReason = String(consumed.reason);
      }
    } catch (ticketErr: any) {
      console.error("❌ Failed to consume withdrawal clearance ticket:", ticketErr?.message || ticketErr);
      ticketOk = false;
      ticketReason = "clearance_ticket_error";
    }

    if (!ticketOk) {
      await emitBlockedSignal(emailLower, reference, `clearance_failed:${ticketReason}`);
      return enqueueWithdrawalPayout({
        reference,
        emailLower,
        withdrawAmount,
        netDisbursementAmount,
        transferFee,
        newBalance,
        bankCode,
        bankName,
        accountNumber,
        accountName,
        paymentMetadata: {
          ...mergedMetadata,
          security_status: "blocked",
          security_reasons: Array.from(
            new Set([...(Array.isArray(mergedMetadata.security_reasons) ? mergedMetadata.security_reasons : []), ticketReason])
          ),
        },
        queuedReason: "Security clearance check failed — held for manual review",
        notificationTitle: "Withdrawal Held for Security Review",
        notificationMessage: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} has been held for security verification. Your balance remains accounted for safely.`,
        responseMessage:
          "This withdrawal could not be cleared automatically and has been held for security review.",
        responseStatus: 403,
        responseSuccess: false,
        skipRedisQueue: true,
        extraResponseFields: { error: "Withdrawal held for security review.", securityStatus: "blocked" },
        onDebitSettled,
      });
    }
  }

  // 6. Persist last_dispatch_reference BEFORE initiating Kora payout so webhooks/recon always correlate
  const preDispatchMetadata: Record<string, any> = {
    ...mergedMetadata,
    last_dispatch_reference: reference,
  };
  await supabaseAdmin
    .from("payments")
    .update({
      metadata: preDispatchMetadata,
    })
    .eq("reference", reference);

  // Call payout provider immediately to disburse funds (disburse net amount so user bears fee)
  let payoutStatus = "processing";
  try {
    console.log(
      `🚀 Dispatching immediate payout via [${activeGateway.toUpperCase()}] ref=${reference} (Gross: ₦${withdrawAmount}, Net: ₦${netDisbursementAmount})`
    );
    const payoutRes = await PayoutProvider.initiatePayout({
      reference,
      amount: netDisbursementAmount,
      bankCode,
      accountNumber,
      accountName,
      customerEmail: emailLower,
      narration: "Paayh Withdrawal",
    });

    payoutStatus = payoutRes.status || "processing";
    console.log(`✅ Gateway payout accepted: status=${payoutStatus}, ref=${payoutRes.reference}`);

    if (payoutStatus === "success") {
      await settleWithdrawalByReference(reference, "success", "kora_sync_success", {
        ...preDispatchMetadata,
        gateway_status: "success",
      });
    } else {
      await supabaseAdmin
        .from("payments")
        .update({
          status: "processing",
          metadata: {
            ...preDispatchMetadata,
            gateway_status: payoutStatus,
          },
        })
        .eq("reference", reference);
    }
  } catch (payoutErr: any) {
    console.error("❌ Payout Gateway disbursement error:", payoutErr);
    const errMsg = payoutErr?.message || "Gateway disbursement error";

    // 1) Terminal beneficiary rejection ONLY: Atomically refund user's full gross balance
    if (isTerminalBankAccountError(errMsg)) {
      const settleRes = await settleWithdrawalByReference(reference, "failed", errMsg, {
        error: errMsg,
        refunded_at: new Date().toISOString(),
      });
      await invalidateWithdrawalSyncCaches(emailLower);
      onDebitSettled();

      if (!settleRes || !settleRes.success) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "withdrawal_terminal_refund_failed",
            reference,
            error: settleRes?.error || "settleWithdrawalByReference returned unsuccessful",
            timestamp: new Date().toISOString(),
          })
        );
        return NextResponse.json(
          {
            error:
              "Bank rejected beneficiary account, and your automatic refund could not be confirmed. It has been flagged for immediate reconciliation; please check your statement or contact support.",
            needsReconciliation: true,
            reference,
          },
          { status: 500 }
        );
      }

      return NextResponse.json(
        {
          error: `Bank rejected beneficiary account (${errMsg}). Your full ₦${withdrawAmount.toLocaleString("en-NG")} balance has been restored to your wallet. Disbursements are settled via Nigerian clearing rails; please verify your bank details or try using a Nigerian bank account (NUBAN).`,
        },
        { status: 400 }
      );
    }

    // 2) Explicit pre-dispatch float depletion / 429 rate-limit / 401-403 gateway config rejection (e.g. IP whitelist):
    // Kora definitely did NOT move funds — safe to queue for retry & 24h auto-restore.
    const errStatus = Number(payoutErr?.status || payoutErr?.statusCode || 0);
    if (
      (isExplicitPreDispatchQueueableError(errMsg) || errStatus === 401 || errStatus === 403) &&
      !isAmbiguousProviderError(payoutErr)
    ) {
      console.log(
        `⏳ Holding withdrawal [${reference}] in payout queue due to pre-dispatch rate/float status: ${errMsg}`
      );
      return enqueueWithdrawalPayout({
        reference,
        emailLower,
        withdrawAmount,
        netDisbursementAmount,
        transferFee,
        newBalance,
        bankCode,
        bankName,
        accountNumber,
        accountName,
        paymentMetadata: preDispatchMetadata,
        queuedReason: errMsg || "Held for scheduled payout window",
        notificationMessage: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} has been safely queued and will be disbursed during our next payout batch window.`,
        responseMessage:
          "Withdrawal received! Your request has been safely queued and will be disbursed during our next payout batch window.",
        onDebitSettled,
      });
    }

    // 3) Ambiguous network / 5xx / unknown provider error AFTER calling initiatePayout:
    // NEVER auto-refund and NEVER leave as "pending" (cron/admin batch could double-disburse!).
    // Keep status="processing" with needs_reconciliation=true for webhook/admin verifyPayout reconciliation!
    await supabaseAdmin
      .from("payments")
      .update({
        status: "processing",
        metadata: {
          ...preDispatchMetadata,
          needs_reconciliation: true,
          reconciliation_reason: errMsg,
          ambiguous_error_at: new Date().toISOString(),
        },
      })
      .eq("reference", reference);

    const notifUserId = await resolveUserIdByEmail(emailLower).catch(() => null);
    await Promise.all([
      supabaseAdmin.from("notifications").insert({
        user_email: emailLower,
        ...(notifUserId ? { user_id: notifUserId } : {}),
        title: "Withdrawal Pending Verification",
        message: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} was submitted and is pending confirmation with our payment partner.`,
      }),
      invalidateWithdrawalSyncCaches(emailLower),
    ]);
    onDebitSettled();
    return NextResponse.json({
      success: true,
      status: "pending",
      needsReconciliation: true,
      message:
        "Your withdrawal was submitted and is being verified with our payment partner. We will update your balance automatically if it does not settle.",
      reference,
      newBalance,
      fee: transferFee,
      netAmount: netDisbursementAmount,
    });
  }

  onDebitSettled();

  // Send user notification & immediately bump caches in parallel so notification + statement update live
  const notifUserId = await resolveUserIdByEmail(emailLower).catch(() => null);
  await Promise.all([
    supabaseAdmin.from("notifications").insert({
      user_email: emailLower,
      ...(notifUserId ? { user_id: notifUserId } : {}),
      title: payoutStatus === "success" ? "Withdrawal Completed" : "Withdrawal Processing",
      message:
        payoutStatus === "success"
          ? `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} to ${bankName} (••••${accountLast4}) has completed.`
          : `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} to ${bankName} (••••${accountLast4}) has been sent to the bank and is processing.`,
    }),
    invalidateWithdrawalSyncCaches(emailLower),
  ]);

  return NextResponse.json({
    success: true,
    message:
      "Withdrawal initiated successfully! The funds will arrive in your bank account shortly.",
    reference,
    status: payoutStatus,
    newBalance,
    fee: transferFee,
    netAmount: netDisbursementAmount,
  });
}
