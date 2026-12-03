import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { spendWalletBalanceAtomic, refundWalletDeductionAtomic } from "@/lib/services/payoutSettlementService";
import { invalidateCachedProfile, invalidateCachedUserCampaigns } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { bridgeMobilePaymentCallbackUrl } from "../payment/paymentLookup";
import { applyCampaignBoostDatabaseUpdates, BoostSourceTable } from "./boostHelpers";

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
  totalCost: number;
  addImpressionsNum: number;
  addDaysNum: number;
  normalizedUserFrequencyCap?: number;
  dailyRetargetCap?: unknown;
  customPriorityBid?: unknown;
  clientCallbackUrl?: unknown;
  gender?: unknown;
  country?: unknown;
  state?: unknown;
  province?: unknown;
  industry?: unknown;
  interest?: unknown;
}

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

  const walletLockKey = `lock:wallet:${emailLower}`;
  let lockAcquired = false;

  try {
    if (isRedisReady()) {
      const acquired = await redisConnection.set(walletLockKey, "1", "EX", 15, "NX").catch(() => null);
      if (!acquired) {
        return NextResponse.json(
          { error: "Another wallet transaction is currently in progress. Please wait a moment." },
          { status: 429 }
        );
      }
      lockAcquired = true;
    }

    const reference = `wallet_boost_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const spendRes = await spendWalletBalanceAtomic(emailLower, totalCost, "boost_campaign", reference);

    if (!spendRes.success) {
      return NextResponse.json(
        {
          error: spendRes.error || `Insufficient wallet balance. Total cost is ₦${totalCost.toLocaleString()}.`,
        },
        { status: 400 }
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
      });
    } catch (dbApplyErr: any) {
      console.error("❌ Boost DB apply failed; rolling back wallet deduction:", dbApplyErr);
      await refundWalletDeductionAtomic(emailLower, totalCost, "boost_db_apply_failed", reference).catch(() => {});
      return NextResponse.json(
        { error: "Failed to apply campaign boost. Your wallet balance has been restored." },
        { status: 500 }
      );
    }

    try {
      await supabaseAdmin.from("payments").insert({
        user_email: emailLower,
        reference,
        amount: totalCost,
        status: "success",
        type: isHighlight ? "boost_highlight" : "boost_campaign",
        description: isHighlight
          ? `Non-refundable Boost priority top-up for Highlight #${adId.substring(0, 8)}`
          : `Non-refundable Boost priority top-up for Ad #${adId.substring(0, 8)}`,
        metadata: {
          ad_id: adId,
          type: isHighlight ? "boost_highlight" : "boost_campaign",
          is_highlight: isHighlight,
          additional_impressions: addImpressionsNum,
          additional_days: addDaysNum,
          cost_per_impression: effectiveCost,
          payment_method: "wallet",
          non_refundable: true,
        },
      });
    } catch (payLogErr) {
      console.warn("⚠️ Boost payment log notice:", payLogErr);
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
      totalCost,
      boostedAmount: totalCost,
      boostedAt,
      newBalance,
      message: isHighlight
        ? `Boosted with ₦${totalCost.toLocaleString()}! Priority spotlight delivery is now active.`
        : `Boosted with ₦${totalCost.toLocaleString()}! Priority feed delivery is now active.`,
    });
  } finally {
    if (lockAcquired) {
      await redisConnection.del(walletLockKey).catch(() => {});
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
    clientCallbackUrl,
    gender,
    country,
    state,
    province,
    industry,
    interest,
  } = ctx;

  const reference = `BOOST-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const origin = req.headers.get("origin") || req.nextUrl?.origin || "http://localhost:3000";
  const isMobile = !!req.headers.get("x-user-email") && !req.headers.get("origin")?.includes("http");
  const baseCallback =
    typeof clientCallbackUrl === "string" && clientCallbackUrl.trim() !== ""
      ? clientCallbackUrl.trim()
      : isMobile
      ? "xea-auth://payment-callback"
      : `${origin}/logged-in`;
  const separator = baseCallback.includes("?") ? "&" : "?";
  const rawCallbackUrl = `${baseCallback}${separator}boost_ref=${encodeURIComponent(reference)}&payment_ref=${encodeURIComponent(reference)}${
    isHighlight ? "&type=boost_highlight&tab=highlights" : "&type=boost_campaign"
  }`;
  const callbackUrl = bridgeMobilePaymentCallbackUrl(rawCallbackUrl, origin);

  const boostMetadata: Record<string, unknown> = {
    user_email: emailLower,
    ad_id: adId,
    type: isHighlight ? "boost_highlight" : "boost_campaign",
    is_highlight: isHighlight,
    additional_impressions: addImpressionsNum,
    additional_days: addDaysNum,
    cost_per_impression: effectiveCost,
    user_frequency_cap: normalizedUserFrequencyCap,
    daily_retarget_cap: dailyRetargetCap,
    customPriorityBid,
    gender,
    country,
    state,
    province,
    industry,
    interest,
    payment_method: "card",
  };

  await supabaseAdmin.from("payments").insert({
    user_email: emailLower,
    reference,
    amount: totalCost,
    status: "pending",
    type: isHighlight ? "boost_highlight" : "boost_campaign",
    description: isHighlight
      ? `Card payment boost top-up for Highlight #${adId.substring(0, 8)}`
      : `Card payment boost top-up for Ad #${adId.substring(0, 8)}`,
    metadata: boostMetadata,
  });

  try {
    const paymentData = await PayoutProvider.initializePayment({
      email: emailLower,
      amountInNaira: totalCost,
      callbackUrl,
      metadata: {
        ...boostMetadata,
        boost_reference: reference,
      },
      narration: isHighlight
        ? `Paayh Boost for Highlight #${adId.substring(0, 8)}`
        : `Paayh Boost for Ad #${adId.substring(0, 8)}`,
      reference,
    });

    if (paymentData.reference && paymentData.reference !== reference) {
      await supabaseAdmin
        .from("payments")
        .update({
          metadata: {
            ...boostMetadata,
            boost_reference: reference,
            kora_reference: paymentData.reference,
            gateway_reference: paymentData.reference,
          },
        })
        .eq("reference", reference);

      try {
        await supabaseAdmin
          .from("payments")
          .update({ gateway_reference: paymentData.reference })
          .eq("reference", reference);
      } catch {}
    }

    return NextResponse.json({
      success: true,
      paymentMethod: "card",
      paymentUrl: paymentData.authorization_url,
      reference: paymentData.reference || reference,
      boostReference: reference,
      totalCost,
    });
  } catch (err: any) {
    console.error("❌ PayoutProvider boost init error:", err);
    if (process.env.NODE_ENV === "production") {
      return NextResponse.json({ error: "Failed to initialize payment gateway" }, { status: 502 });
    }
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
