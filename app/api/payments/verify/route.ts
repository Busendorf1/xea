// app/api/payments/verify/route.ts
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import { extractKoraFee } from "@/lib/payment/koraTypesAndUtils";
import { processSuccessfulPayment } from "@/lib/payment/processPayment";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import redisConnection from "@/lib/redis";
import { captureApiException } from "@/lib/logger";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { findPaymentByAnyReference } from "../../../../lib/payment/paymentLookup";

export async function GET(req: NextRequest) {
  let email: string | null = null;
  let reference: string | null = null;
  try {
    email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const rl = await checkRateLimit(req, {
      limit: 30,
      windowSeconds: 60,
      identifier: email.toLowerCase().trim(),
      identifierPrefix: "payments_verify",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    reference = req.nextUrl.searchParams.get("reference");
    const paramGatewayRef = req.nextUrl.searchParams.get("gateway_reference");
    if (!reference) {
      return NextResponse.json({ error: "Reference parameter is required" }, { status: 400 });
    }

    // 1. Fetch payment from DB by primary reference or stored gateway reference (e.g. kora_pay_*)
    const { data: payment, error: dbError } = await findPaymentByAnyReference(
      reference,
      paramGatewayRef
    );

    if (dbError) {
      console.error("❌ Error fetching payment for verification:", dbError);
      return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
    }

    if (!payment) {
      return NextResponse.json({ error: "Payment record not found" }, { status: 404 });
    }

    if (payment.user_email.toLowerCase().trim() !== email.toLowerCase().trim()) {
      return NextResponse.json({ error: "Unauthorized: Payment record owner mismatch" }, { status: 403 });
    }

    // If already marked as success (e.g. by webhook), return immediately
    if (payment.status === "success") {
      return NextResponse.json({
        success: true,
        status: "success",
        type: payment.type,
        amount: payment.amount,
        alreadyProcessed: true,
      });
    }

    const canonicalRef = String(payment.reference || reference);

    // 2. Branch A: Withdrawal Verification (always use DB canonicalRef, never raw query string)
    if (payment.type === "withdrawal") {
      let payoutStatus = "processing";
      try {
        const payoutData = await KoraService.verifyPayout(canonicalRef);
        payoutStatus = payoutData?.status || "processing";

        if (payoutStatus === "success") {
          const actualFee = extractKoraFee(payoutData?.fee);
          await settleWithdrawalByReference(canonicalRef, "success", "Verified via Kora verifyPayout", {
            gateway_status: "success",
            ...(actualFee !== undefined ? { kora_fee: actualFee, gateway_fee: actualFee } : {}),
          });

          return NextResponse.json({
            success: true,
            status: "success",
            type: "withdrawal",
            amount: payment.amount,
          });
        } else if (payoutStatus === "failed" || payoutStatus === "reversed") {
          const outcome = payoutStatus === "reversed" ? "reversed" : "failed";
          await settleWithdrawalByReference(canonicalRef, outcome, `Verified ${payoutStatus} via Kora verifyPayout`, {
            gateway_status: payoutStatus,
          });

          return NextResponse.json({
            success: false,
            status: "failed",
            message: "Withdrawal failed on payment gateway. Balance has been restored.",
          });
        }

        return NextResponse.json({
          success: false,
          status: payoutStatus,
          message: "Withdrawal is currently processing with the bank.",
        });
      } catch (err: any) {
        console.warn("⚠️ Error verifying withdrawal payout:", err);
        return NextResponse.json({
          success: false,
          status: "processing",
          message: "Withdrawal is processing.",
        });
      }
    }

    // 3. Branch B: Inbound Payment Verification (Ads, Highlights, Brand Subscriptions)
    // Security (C-01): NEVER allow a caller-supplied `gateway_reference` to override the DB-bound reference!
    // Only use the server-recorded gateway reference bound to this exact payment row at initialize time.
    const storedGatewayRef = String(
      (payment.metadata?.gateway_reference as string) ||
        (payment.metadata?.kora_reference as string) ||
        (payment.gateway_reference as string) ||
        ""
    ).trim();

    if (paramGatewayRef) {
      const cleanParamGwRef = paramGatewayRef.trim();
      const allowedBoundRefs = new Set([canonicalRef, storedGatewayRef].filter(Boolean));
      if (!allowedBoundRefs.has(cleanParamGwRef)) {
        console.warn(
          `🚨 Potential payment replay blocked: caller passed gateway_reference=${cleanParamGwRef} for canonicalRef=${canonicalRef} (bound=${storedGatewayRef || canonicalRef})`
        );
        return NextResponse.json(
          {
            success: false,
            error: "Gateway reference does not match this payment order.",
          },
          { status: 403 }
        );
      }
    }

    const targetGatewayRef = storedGatewayRef || canonicalRef;

    // Cross-order replay defense: ensure targetGatewayRef has not already settled another payment row
    try {
      const { data: priorSettled } = await supabaseAdmin
        .from("payments")
        .select("reference")
        .eq("gateway_reference", targetGatewayRef)
        .in("status", ["success", "completed"])
        .neq("reference", canonicalRef)
        .maybeSingle();
      if (priorSettled) {
        return NextResponse.json(
          { success: false, error: "This gateway payment reference has already been settled for another order." },
          { status: 409 }
        );
      }
    } catch {
      // Optional column in test mocks / legacy schemas
    }
    
    const refCandidates = Array.from(new Set([targetGatewayRef, canonicalRef].filter(Boolean)));
    let verifyResult: {
      success: boolean;
      status: string;
      amount: number;
      currency?: string;
      reference: string;
      metadata?: Record<string, unknown>;
    } = { success: false, status: "not_found", amount: 0, reference: targetGatewayRef };

    for (const candidateRef of refCandidates) {
      try {
        const res = await PayoutProvider.verifyPayment(candidateRef);
        verifyResult = res;
        if (res.success || res.status !== "not_found") {
          break;
        }
      } catch (gatewayErr: any) {
        console.warn(`⚠️ Gateway verification check for [${candidateRef}]:`, gatewayErr?.message || gatewayErr);
        if (candidateRef === refCandidates[refCandidates.length - 1]) {
          return NextResponse.json({
            success: false,
            status: "pending",
            message: gatewayErr?.message || "Payment is pending verification.",
          }, { status: 200 });
        }
      }
    }

    const gatewayStatusLower = String(verifyResult.status || "").toLowerCase().trim();
    if (!verifyResult.success) {
      if (gatewayStatusLower === "failed" || gatewayStatusLower === "expired" || gatewayStatusLower === "abandoned") {
        await supabaseAdmin
          .from("payments")
          .update({ status: "failed" })
          .eq("reference", canonicalRef);
      }
      const isPendingOrNotFound =
        gatewayStatusLower === "pending" ||
        gatewayStatusLower === "processing" ||
        gatewayStatusLower === "not_found" ||
        !gatewayStatusLower;
      return NextResponse.json({
        success: false,
        status: isPendingOrNotFound ? "pending" : gatewayStatusLower,
        message: isPendingOrNotFound
          ? "Payment confirmation is pending with Korapay. Please wait a moment and check again."
          : `Payment status on gateway is: ${verifyResult.status}`,
      });
    }

    // 3. Verify gateway currency (NGN) and amount paid match server-expected payment order
    const verifiedCurrency = String(verifyResult.currency || "").toUpperCase().trim();
    if (verifiedCurrency && verifiedCurrency !== "NGN") {
      console.error(`❌ Gateway currency mismatch for ${canonicalRef}: currency=${verifiedCurrency}, expected=NGN`);
      await supabaseAdmin
        .from("payments")
        .update({ status: "failed" })
        .eq("reference", canonicalRef)
        .eq("status", "pending");
      return NextResponse.json(
        {
          success: false,
          status: "currency_mismatch",
          error: "Verified payment currency does not match NGN.",
        },
        { status: 400 }
      );
    }

    const expectedAmount = Number(payment.amount || 0);
    const paidAmount = Number(verifyResult.amount || 0);
    if (!Number.isFinite(paidAmount) || paidAmount <= 0 || (expectedAmount > 0 && paidAmount < expectedAmount - 0.01)) {
      console.error(`❌ Gateway amount mismatch for ${canonicalRef}: paid=${paidAmount}, expected=${expectedAmount}`);
      await supabaseAdmin
        .from("payments")
        .update({ status: "failed" })
        .eq("reference", canonicalRef)
        .eq("status", "pending");
      return NextResponse.json(
        {
          success: false,
          status: "amount_mismatch",
          error: "Verified payment amount does not match the expected order amount.",
        },
        { status: 400 }
      );
    }

    // 4. Process the successful payment atomically (activates ad/highlight/brand subscription)
    const metadata = {
      ...(payment.metadata || {}),
      ...(verifyResult.metadata || {}),
    };
    const processResult = await processSuccessfulPayment(canonicalRef, metadata, paidAmount);

    // Invalidate user cache and statement cache
    const emailLower = email.toLowerCase().trim();
    await Promise.all([
      invalidateCachedProfile(emailLower),
      redisConnection.incr(`statement:ver:${emailLower}`).catch(() => {}),
      redisConnection.del(`statement:payments:${emailLower}`, `statement:all:${emailLower}`).catch(() => {}),
    ]);

    return NextResponse.json({
      success: true,
      status: "success",
      type: payment.type,
      amount: paidAmount,
      alreadyProcessed: !!processResult.alreadyProcessed,
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in GET /api/payments/verify:", err);
    captureApiException(err, {
      route: "GET /api/payments/verify",
    });
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
