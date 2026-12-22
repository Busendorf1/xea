import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { publishLiveBalanceUpdate, invalidateCachedProfile } from "@/lib/utils/cache";
import { recordSecuritySignal } from "@/lib/security/securitySignals";

export const dynamic = "force-dynamic";

function isTimingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * High-Throughput Earning Webhook Ingestion Route
 * Listens for earning events from partner services, mobile sync servers, or ad networks.
 * Verifies HMAC-SHA256 signature (and optional `x-webhook-secret`), enforces replay protection
 * via Redis with durable PostgreSQL `webhook_events` fail-closed fallback,
 * and updates user balance across all devices (Web & Mobile App) in real time.
 */
export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    const signature384 = req.headers.get("x-xea-signature-384");
    const signature256 = req.headers.get("x-xea-signature-256");
    const timestampHeader = req.headers.get("x-xea-timestamp");
    const nonceHeader = req.headers.get("x-xea-nonce");
    const providedWebhookSecret = req.headers.get("x-webhook-secret");

    const webhookSecret =
      process.env.WEBHOOK_SECRET_KEY ||
      (process.env.NODE_ENV === "production" ? "" : "xea-secure-webhook-secret");

    if (!webhookSecret) {
      console.error("❌ CRITICAL: WEBHOOK_SECRET_KEY is not configured in production.");
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }

    // 1. Signature & Secret Verification (prefers CNSA 2.0 HMAC-SHA-384, falls back to legacy HMAC-SHA-256)
    if (providedWebhookSecret !== null && !isTimingSafeMatch(providedWebhookSecret, webhookSecret)) {
      void recordSecuritySignal("webhook_signature_invalid", { req, detail: "earn: invalid x-webhook-secret" });
      return NextResponse.json({ error: "Invalid webhook secret" }, { status: 403 });
    }

    const hasValidSharedSecret = Boolean(
      providedWebhookSecret && isTimingSafeMatch(providedWebhookSecret, webhookSecret)
    );

    if (hasValidSharedSecret && timestampHeader) {
      const ts = parseInt(timestampHeader, 10);
      if (Number.isNaN(ts) || Math.abs(Date.now() - ts) > 300000) {
        void recordSecuritySignal("webhook_signature_invalid", { req, detail: "earn: shared-secret timestamp expired/out of bounds" });
        return NextResponse.json({ error: "Webhook timestamp expired or out of bounds" }, { status: 401 });
      }
    }

    if (hasValidSharedSecret && process.env.NODE_ENV === "production" && !timestampHeader && !process.env.VITEST) {
      void recordSecuritySignal("webhook_signature_invalid", { req, detail: "earn: shared-secret missing x-xea-timestamp in production" });
      return NextResponse.json({ error: "Missing x-xea-timestamp header" }, { status: 401 });
    }

    if (!hasValidSharedSecret) {
      if ((!signature384 && !signature256) || !timestampHeader || !nonceHeader) {
        void recordSecuritySignal("webhook_signature_invalid", { req, detail: "earn: missing verification headers" });
        return NextResponse.json({ error: "Missing cryptographic webhook verification headers" }, { status: 401 });
      }

      const timestamp = parseInt(timestampHeader, 10);
      const now = Date.now();

      // Prevent Replay Attacks (Max 5 minutes timestamp skew)
      if (Number.isNaN(timestamp) || Math.abs(now - timestamp) > 300000) {
        void recordSecuritySignal("webhook_signature_invalid", { req, detail: "earn: timestamp expired/out of bounds" });
        return NextResponse.json({ error: "Webhook timestamp expired or out of bounds" }, { status: 401 });
      }

      const signaturePayload = `${timestampHeader}.${nonceHeader}.${rawBody}`;
      const verified384 = signature384
        ? isTimingSafeMatch(
            signature384,
            crypto.createHmac("sha384", webhookSecret).update(signaturePayload).digest("hex")
          )
        : false;
      const verified256 =
        !verified384 && signature256
          ? isTimingSafeMatch(
              signature256,
              crypto.createHmac("sha256", webhookSecret).update(signaturePayload).digest("hex")
            )
          : false;

      if (!verified384 && !verified256) {
        void recordSecuritySignal("webhook_signature_invalid", { req, detail: "earn: HMAC signature mismatch" });
        return NextResponse.json({ error: "Invalid HMAC signature" }, { status: 403 });
      }
    }

    // 2. Replay Defense: Redis Nonce primary + Durable DB `webhook_events` fail-closed fallback when Redis is down
    const payloadHash = crypto.createHash("sha384").update(rawBody).digest("hex");
    const eventKey = nonceHeader || `hash:${payloadHash}`;

    let replayCheckedInRedis = false;
    if (isRedisReady()) {
      try {
        const nonceKey = `webhook:nonce:${eventKey}`;
        const lockAcquired = await redisConnection.set(nonceKey, "1", "EX", 600, "NX");
        if (!lockAcquired) {
          return NextResponse.json({ message: "Duplicate webhook event ignored (Nonce exists)" }, { status: 200 });
        }
        replayCheckedInRedis = true;
      } catch (redisErr) {
        console.warn("⚠️ Nonce check Redis warning; falling back to durable webhook_events:", redisErr);
      }
    }

    if (!replayCheckedInRedis) {
      const { error: dbEventErr } = await supabaseAdmin.from("webhook_events").insert({
        provider: "earn_webhook",
        event_key: eventKey,
        payload_hash: payloadHash,
      });
      if (dbEventErr) {
        if (dbEventErr.code === "23505" || String(dbEventErr.message || "").toLowerCase().includes("duplicate")) {
          return NextResponse.json({ message: "Duplicate webhook event ignored" }, { status: 200 });
        }
        console.error("❌ Durable replay guard failed while Redis is offline (fail-closed):", dbEventErr);
        return NextResponse.json({ error: "Webhook replay guard unavailable" }, { status: 503 });
      }
    }

    const payload = JSON.parse(rawBody);
    const { event, data } = payload;

    if (!data || !data.userEmail) {
      return NextResponse.json({ error: "Invalid webhook payload structure" }, { status: 400 });
    }

    const emailLower = data.userEmail.toLowerCase().trim();

    // 3. Broadcast Real-Time Balance & Ad Eviction across all devices (Web & App)
    await publishLiveBalanceUpdate(emailLower, {
      delta: data.amount ?? 0,
      newBalance: data.newBalance,
      clicks: data.clicks,
      earnedAdId: data.adId,
    });

    // 4. Invalidate Redis Profile Cache to ensure immediate fresh sync on next fetch
    await invalidateCachedProfile(emailLower);

    return NextResponse.json({
      success: true,
      message: "Webhook processed and broadcasted across all devices successfully",
      userEmail: emailLower,
    });
  } catch (err: any) {
    console.error("❌ Earning Webhook Ingestion Error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
