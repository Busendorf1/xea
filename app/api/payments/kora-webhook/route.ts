// app/api/payments/kora-webhook/route.ts
import { NextRequest, NextResponse } from "next/server";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import redisConnection, { isRedisQuotaExceeded, isRedisReady } from "@/lib/redis";
import { KoraService } from "@/lib/payment/kora";
import { extractKoraFee } from "@/lib/payment/koraTypesAndUtils";
import { processSuccessfulPayment } from "@/lib/payment/processPayment";
import { captureApiException } from "@/lib/logger";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { findPaymentByAnyReference } from "../../../../lib/payment/paymentLookup";
import { recordSecuritySignal } from "@/lib/security/securitySignals";

function safeCompareHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

async function releaseKoraWebhookEventLock(eventKey: string): Promise<boolean> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await supabaseAdmin
        .from("webhook_events")
        .delete()
        .eq("provider", "kora")
        .eq("event_key", eventKey);
      if (!res?.error) {
        return true;
      }
      lastErr = res.error;
    } catch (delErr) {
      lastErr = delErr;
      if (delErr instanceof TypeError) {
        break;
      }
    }
    if (attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  console.error(
    JSON.stringify({
      level: "critical",
      event: "kora_webhook_idempotency_lock_leak",
      provider: "kora",
      eventKey,
      error:
        lastErr instanceof Error
          ? lastErr.message
          : typeof lastErr === "object" && lastErr !== null && "message" in lastErr
          ? String((lastErr as { message?: unknown }).message)
          : String(lastErr),
      timestamp: new Date().toISOString(),
    })
  );
  return false;
}

export async function POST(req: NextRequest) {
  let lockKey: string | null = null;
  let lockOwnerToken = "";
  let dbEventKey: string | null = null;
  let attemptedRef = "";
  try {
    const signature = req.headers.get("x-korapay-signature");
    const bodyText = await req.text();
    const isProd = process.env.NODE_ENV === "production";
    const configuredPrimarySecrets = [
      process.env.KORA_LIVE_SECRET_KEY,
      process.env.KORA_SECRET_KEY,
      process.env.KORAPAY_SECRET_KEY,
      process.env.KORA_SECRET,
    ]
      .filter((k): k is string => Boolean(k && typeof k === "string" && k.trim().length > 0))
      .map((k) => k.trim())
      .filter((k) => !k.startsWith("pk_"));
    const hasLiveProdKey = Boolean(
      isProd && configuredPrimarySecrets.some((k) => k.startsWith("sk_live_"))
    );
    const candidateSecrets = [
      ...configuredPrimarySecrets,
      ...(hasLiveProdKey ? [] : [process.env.KORA_TEST_SECRET_KEY]),
    ]
      .filter((k): k is string => Boolean(k && typeof k === "string" && k.trim().length > 0))
      .map((k) => k.trim())
      // Isolate live keys strictly from test keys in production and forbid mock keys in production.
      .filter((k) => !(isProd && k.startsWith("sk_test_mock")))
      .filter((k) => !(hasLiveProdKey && k.startsWith("sk_test_")));

    if (candidateSecrets.length === 0) {
      console.error("❌ Kora Webhook error: KORA_SECRET_KEY is missing from environment variables!");
      return NextResponse.json({ error: "Webhook configuration error" }, { status: 500 });
    }

    if (!signature) {
      console.warn("⚠️ Kora Webhook: Missing x-korapay-signature header");
      void recordSecuritySignal("webhook_signature_invalid", { req, detail: "kora: missing signature header" });
      return NextResponse.json({ error: "Missing signature header" }, { status: 401 });
    }

    let payload: any;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    // 1. Constant-Time Signature Verification across candidate secrets
    const hashData = payload.data ? JSON.stringify(payload.data) : bodyText;
    let isValidSignature = false;

    for (const secret of candidateSecrets) {
      const computedHashData = createHmac("sha256", secret).update(hashData).digest("hex");
      const computedHashRaw = createHmac("sha256", secret).update(bodyText).digest("hex");
      if (safeCompareHex(signature, computedHashData) || safeCompareHex(signature, computedHashRaw)) {
        isValidSignature = true;
        break;
      }
    }

    const allowMockBypass =
      process.env.NODE_ENV !== "production" && candidateSecrets.some((s) => s.startsWith("sk_test_mock"));

    if (!isValidSignature && !allowMockBypass) {
      console.error("❌ Kora Webhook: Signature mismatch! Checked against " + candidateSecrets.length + " candidate key(s).");
      const sigMismatchRef =
        typeof payload?.data?.reference === "string" ? payload.data.reference.slice(0, 80) : "";
      void recordSecuritySignal("webhook_signature_invalid", {
        req,
        detail: `kora: signature mismatch${sigMismatchRef ? ` ref=${sigMismatchRef}` : ""}`,
      });
      return NextResponse.json({ error: "Signature mismatch" }, { status: 401 });
    }

    const data = payload.data && typeof payload.data === "object" ? payload.data : {};
    const statusNorm = String(data.status || "").toLowerCase().trim();
    const event = String(payload.event || (statusNorm === "success" || statusNorm === "successful" ? "transfer.success" : "transfer.unknown")).trim();
    const reference = typeof data.reference === "string" ? data.reference.trim() : "";
    attemptedRef = reference;

    if (!reference) {
      return NextResponse.json({ error: "Missing webhook reference" }, { status: 400 });
    }

    console.log(`📥 Received Kora Webhook Event: ${event} [${reference}] status: ${statusNorm}`);

    // Derive settlement strictly from verified status BEFORE acquiring 24h locks so non-terminal ("pending")
    // events can NEVER poison the idempotency lock for subsequent real settlement webhooks!
    const isSuccessful = statusNorm === "success" || statusNorm === "successful";
    const isFailed = statusNorm === "failed" || statusNorm === "reversed" || statusNorm === "expired";

    if (!isSuccessful && !isFailed) {
      return NextResponse.json({ received: true, ignored: true, status: statusNorm || "pending" }, { status: 200 });
    }

    // 2. Durable PostgreSQL Idempotency Lock (authoritative; works even when Redis is offline/quota-hit)
    const payloadHash = createHash("sha256").update(bodyText).digest("hex");
    const candidateEventKey = `${reference}:${event}:${statusNorm || "unknown"}`;

    const { error: eventInsertErr } = await supabaseAdmin.from("webhook_events").insert({
      provider: "kora",
      event_key: candidateEventKey,
      reference,
      payload_hash: payloadHash,
    });

    if (eventInsertErr) {
      const errCode = String((eventInsertErr as any).code || "");
      const errMsg = String((eventInsertErr as any).message || "").toLowerCase();
      if (errCode === "23505" || errMsg.includes("duplicate")) {
        console.warn(`⚠️ Duplicate Kora Webhook Event ignored (DB idempotent lock): ${candidateEventKey}`);
        return NextResponse.json({ message: "Event already processed" }, { status: 200 });
      }
      console.error("❌ Kora Webhook durable idempotency insert failed:", eventInsertErr);
      return NextResponse.json({ error: "Webhook idempotency check failed" }, { status: 500 });
    }
    dbEventKey = candidateEventKey;

    // Secondary fast Redis lock (gated on isRedisReady; NEVER poisons webhook_events when Redis is offline/quota-hit)
    if (isRedisReady() && !isRedisQuotaExceeded()) {
      const candidateLockKey = `kora:webhook:lock:${reference}:${event}:${statusNorm}`;
      const ownerToken = randomBytes(16).toString("hex");
      try {
        const acquired = await redisConnection.set(candidateLockKey, ownerToken, "EX", 86400, "NX");
        if (acquired) {
          lockKey = candidateLockKey;
          lockOwnerToken = ownerToken;
        } else if (isRedisReady() && !isRedisQuotaExceeded()) {
          // PostgreSQL webhook_events insert above already succeeded (authoritative lock).
          // A residual Redis lock typically means a prior failed attempt rolled back DB while Redis unlock failed;
          // returning 200 here would drop this retry and strand dbEventKey permanently.
          console.warn(
            `⚠️ Kora Webhook stale Redis lock bypassed under authoritative DB lock: ${event} [${reference}]`
          );
        } else {
          // Redis dropped or tripped quota cooldown mid-flight — proceed under authoritative DB lock
          console.warn(`⚠️ Kora Webhook Redis lock degraded mid-flight (continuing under DB lock): ${event} [${reference}]`);
        }
      } catch (redisErr) {
        console.warn("⚠️ Kora Webhook Redis lock warning (DB lock active):", redisErr);
      }
    }

    // 3. Await Deterministic Processing (with Kora API Cross-Verification) Before Returning 200 OK
    await executeKoraWebhook(reference, event, data, isSuccessful, isFailed);

    return NextResponse.json({ received: true }, { status: 200 });
  } catch (err: any) {
    if (lockKey && lockOwnerToken) {
      if (isRedisReady() && typeof (redisConnection as any).eval === "function") {
        try {
          const released = await (redisConnection as any).eval(
            RELEASE_LOCK_LUA,
            1,
            lockKey,
            lockOwnerToken
          );
          if (released === 0) {
            console.warn(
              JSON.stringify({
                level: "warn",
                event: "kora_webhook_redis_lock_release_miss",
                lockKey,
                timestamp: new Date().toISOString(),
              })
            );
          }
        } catch (redisRelErr: unknown) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "kora_webhook_redis_lock_release_failed",
              lockKey,
              error: redisRelErr instanceof Error ? redisRelErr.message : String(redisRelErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } else {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "kora_webhook_redis_lock_release_skipped",
            lockKey,
            reason: "redis_not_ready_or_eval_unavailable",
            timestamp: new Date().toISOString(),
          })
        );
      }
    }
    let dbLockReleased = true;
    if (dbEventKey) {
      dbLockReleased = await releaseKoraWebhookEventLock(dbEventKey);
    }
    console.error("❌ Kora Webhook error:", err);
    captureApiException(err, {
      route: "POST /api/payments/kora-webhook",
      ...(attemptedRef ? { reference: attemptedRef } : {}),
      ...(dbLockReleased ? {} : { extra: { webhookLockLeak: true, dbEventKey } }),
    });
    return NextResponse.json({ error: "Webhook handler failed" }, { status: 500 });
  }
}

async function executeKoraWebhook(
  reference: string,
  event: string,
  data: any,
  isSuccessful: boolean,
  isFailed: boolean
) {
  const { data: payment, error: fetchErr } = await findPaymentByAnyReference(
    reference,
    data?.metadata?.boost_reference || data?.payment_reference
  );

  if (fetchErr) {
    throw new Error(`Kora Webhook: Failed to fetch payment record: ${fetchErr.message}`);
  }

  const canonicalRef = String(payment?.reference || reference);

  // Branch A: Payout / Withdrawal Completion (cross-verify via KoraService.verifyPayout)
  if (payment && payment.type === "withdrawal") {
    const verifiedPayout = await KoraService.verifyPayout(canonicalRef);
    const verifiedStatus = String(verifiedPayout?.status || "").toLowerCase().trim();

    if (isSuccessful && (verifiedStatus === "success" || verifiedStatus === "successful")) {
      const verifiedCurrency = String(verifiedPayout?.currency || data?.currency || "NGN")
        .toUpperCase()
        .trim();
      if (verifiedCurrency !== "NGN") {
        throw new Error(
          `Kora Webhook payout currency mismatch: expected NGN, received ${verifiedCurrency}`
        );
      }
      const expectedNet = Number(payment?.metadata?.net_amount ?? 0);
      const verifiedAmount = Number(verifiedPayout?.amount ?? 0);
      if (
        Number.isFinite(expectedNet) &&
        expectedNet > 0 &&
        Number.isFinite(verifiedAmount) &&
        verifiedAmount > 0 &&
        Math.abs(verifiedAmount - expectedNet) > 0.01
      ) {
        throw new Error(
          `Kora Webhook payout amount mismatch: expected=${expectedNet}, verified=${verifiedAmount}`
        );
      }
      const actualFee = extractKoraFee(verifiedPayout?.fee ?? data?.fee);
      const settleRes = await settleWithdrawalByReference(canonicalRef, "success", "Kora transfer.success (verified)", {
        ...(actualFee !== undefined ? { kora_fee: actualFee, gateway_fee: actualFee } : {}),
        kora_data: data,
      });
      if (settleRes && !settleRes.success) {
        throw new Error(
          `Kora Webhook: Failed to settle successful withdrawal [${canonicalRef}]: ${settleRes.error || "unknown error"}`
        );
      }
      if (settleRes?.outOfOrderSuccessAfterRefund) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "kora_webhook_out_of_order_success_after_refund",
            reference: canonicalRef,
            priorStatus: settleRes.status,
            needsReconciliation: true,
            timestamp: new Date().toISOString(),
          })
        );
      } else {
        console.log(`✅ Kora Webhook: Withdrawal finalized successfully [${canonicalRef}]`);
      }
    } else if (isFailed && (verifiedStatus === "failed" || verifiedStatus === "reversed")) {
      const outcome = verifiedStatus === "reversed" || event === "transfer.reversed" ? "reversed" : "failed";
      const nowIso = new Date().toISOString();
      const settleRes = await settleWithdrawalByReference(
        canonicalRef,
        outcome,
        data.message || "Payout rejected or reversed by bank",
        {
          kora_data: data,
          refunded_at: nowIso,
          ...(payment?.metadata?.retry_deduct_reference ? { retry_refunded_at: nowIso } : {}),
        }
      );
      if (settleRes && !settleRes.success) {
        throw new Error(
          `Kora Webhook: Failed to settle ${outcome} withdrawal [${canonicalRef}]: ${settleRes.error || "unknown error"}`
        );
      }
      console.log(`⚠️ Kora Webhook: Withdrawal ${outcome} and refunded [${canonicalRef}]`);
    } else {
      throw new Error(`Kora Webhook payout verification mismatch: webhook=${data?.status}, api=${verifiedStatus}`);
    }
    return;
  }

  // Branch B: Inbound Collection (Ad, Highlight, Boost, Brand Subscription) — cross-verify via KoraService.verifyCharge
  const verifiedCharge = await KoraService.verifyCharge(reference);
  const verifiedChargeStatus = String(verifiedCharge?.status || "").toLowerCase().trim();

  if (isSuccessful) {
    if (verifiedChargeStatus !== "success" && verifiedChargeStatus !== "successful") {
      throw new Error(`Kora Webhook charge verification mismatch: webhook=${data?.status}, api=${verifiedChargeStatus}`);
    }
    const verifiedCurrency = String(verifiedCharge.currency || data?.currency || "").toUpperCase().trim();
    if (verifiedCurrency !== "NGN") {
      throw new Error(`Kora Webhook currency mismatch: expected NGN, received ${verifiedCurrency || "missing"}`);
    }
    const verifiedAmount = Number(verifiedCharge.amount || 0);

    // Authoritative DB metadata ALWAYS wins over gateway webhook data.metadata
    const metadata = {
      ...(data.metadata || {}),
      ...(payment?.metadata || {}),
    };
    const userEmail = payment?.user_email || metadata.user_email || metadata.userEmail || metadata.email;

    await processSuccessfulPayment(canonicalRef, metadata, verifiedAmount);
    if (userEmail) {
      await invalidateCachedProfile(String(userEmail).toLowerCase().trim());
    }
    console.log(`✅ Kora Webhook: Inbound payment processed successfully [${canonicalRef}]`);
  } else if (isFailed) {
    if (verifiedChargeStatus !== "failed" && verifiedChargeStatus !== "expired" && verifiedChargeStatus !== "abandoned") {
      throw new Error(`Kora Webhook failed-charge verification mismatch: webhook=${data?.status}, api=${verifiedChargeStatus}`);
    }
    if (payment && (payment.status === "pending" || payment.status === "processing")) {
      const failUpdateRes = await supabaseAdmin
        .from("payments")
        .update({
          status: "failed",
          metadata: {
            ...(payment.metadata || {}),
            failure_reason: data.message || "Payment failed",
            kora_data: data,
          },
        })
        .eq("reference", canonicalRef)
        .in("status", ["pending", "processing"]);
      if (failUpdateRes?.error) {
        throw new Error(
          `Kora Webhook: Failed to mark inbound payment [${canonicalRef}] as failed: ${
            failUpdateRes.error.message || String(failUpdateRes.error)
          }`
        );
      }
    }
  }
}
