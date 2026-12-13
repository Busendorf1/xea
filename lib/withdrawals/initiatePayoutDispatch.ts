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
  onDebitSettled: () => void;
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
  notificationMessage: string;
  responseMessage: string;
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
    notificationMessage,
    responseMessage,
    onDebitSettled,
  } = params;

  await supabaseAdmin
    .from("payments")
    .update({
      status: "queued",
      metadata: {
        ...paymentMetadata,
        queued_reason: queuedReason,
        queued_at: new Date().toISOString(),
      },
    })
    .eq("reference", reference);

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
        accountNumber,
        accountName,
        queuedAt: new Date().toISOString(),
      })
    );
  } catch (redisErr) {
    console.warn("⚠️ Failed to push withdrawal to Redis payout queue:", redisErr);
  }

  await supabaseAdmin.from("notifications").insert({
    user_email: emailLower,
    title: "Withdrawal Queued",
    message: notificationMessage,
  });

  await invalidateWithdrawalSyncCaches(emailLower);
  onDebitSettled();

  return NextResponse.json({
    success: true,
    queued: true,
    status: "queued",
    message: responseMessage,
    reference,
    newBalance,
    fee: transferFee,
    netAmount: netDisbursementAmount,
  });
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
    onDebitSettled,
  } = params;
  let { shouldQueue, queueReason } = params;

  // 4. Check available disbursement float balance before attempting immediate payout
  try {
    if (!shouldQueue && activeGateway === "kora") {
      const floatBal = await KoraService.getNairaBalance();
      if (floatBal < netDisbursementAmount) {
        shouldQueue = true;
        queueReason = "Scheduled payout window (batch processing)";
        console.log(
          `⏳ Kora float balance (₦${floatBal}) is below net withdrawal amount (₦${netDisbursementAmount}). Queuing ref=${reference}.`
        );
      }
    }
  } catch (checkErr) {
    console.warn("⚠️ Could not check gateway float balance:", checkErr);
  }

  if (shouldQueue) {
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
      paymentMetadata,
      queuedReason: queueReason,
      notificationMessage: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (Net: ₦${netDisbursementAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} after ₦${transferFee} network transfer fee) has been queued for our scheduled payout window.`,
      responseMessage: `Withdrawal queued! ₦${netDisbursementAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} will arrive during our scheduled payout window (₦${transferFee} transfer fee applied).`,
      onDebitSettled,
    });
  }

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
      narration: `Paayh Withdrawal to ${accountName}`,
    });

    payoutStatus = payoutRes.status || "processing";
    console.log(`✅ Gateway payout accepted: status=${payoutStatus}, ref=${payoutRes.reference}`);

    await supabaseAdmin
      .from("payments")
      .update({
        status: payoutStatus === "success" ? "success" : "processing",
        metadata: {
          ...paymentMetadata,
          gateway_status: payoutStatus,
        },
      })
      .eq("reference", reference);
  } catch (payoutErr: any) {
    console.error("❌ Payout Gateway disbursement error:", payoutErr);
    const errMsg = payoutErr?.message || "Gateway disbursement error";

    // 1) Terminal beneficiary rejection ONLY: Atomically refund user's full gross balance
    if (isTerminalBankAccountError(errMsg)) {
      await settleWithdrawalByReference(reference, "failed", errMsg, {
        error: errMsg,
        refunded_at: new Date().toISOString(),
      });
      await invalidateWithdrawalSyncCaches(emailLower);
      onDebitSettled();

      return NextResponse.json(
        {
          error: `Bank rejected beneficiary account (${errMsg}). Your full ₦${withdrawAmount.toLocaleString("en-NG")} balance has been restored to your wallet. Disbursements are settled via Nigerian clearing rails; please verify your bank details or try using a Nigerian bank account (NUBAN).`,
        },
        { status: 400 }
      );
    }

    // 2) Explicit pre-dispatch float depletion / 429 rate-limit: safe to queue for batch payout
    if (isExplicitPreDispatchQueueableError(errMsg) && !isAmbiguousProviderError(payoutErr)) {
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
        paymentMetadata,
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
          ...paymentMetadata,
          needs_reconciliation: true,
          reconciliation_reason: errMsg,
          ambiguous_error_at: new Date().toISOString(),
        },
      })
      .eq("reference", reference);

    await supabaseAdmin.from("notifications").insert({
      user_email: emailLower,
      title: "Withdrawal Pending Verification",
      message: `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} was submitted and is pending confirmation with our payment partner.`,
    });

    await invalidateWithdrawalSyncCaches(emailLower);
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

  // Send user notification & immediately bump caches so notification + statement update live
  await supabaseAdmin.from("notifications").insert({
    user_email: emailLower,
    title: payoutStatus === "success" ? "Withdrawal Completed" : "Withdrawal Processing",
    message:
      payoutStatus === "success"
        ? `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} to ${bankName} (${accountNumber}) has completed.`
        : `Your withdrawal of ₦${withdrawAmount.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} to ${bankName} (${accountNumber}) has been sent to the bank and is processing.`,
  });

  await invalidateWithdrawalSyncCaches(emailLower);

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
