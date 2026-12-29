import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { publishLiveBalanceUpdate, invalidateCachedProfile } from "@/lib/utils/cache";
import { recordSecuritySignal } from "@/lib/security/securitySignals";
import { captureApiException } from "@/lib/logger";

export const dynamic = "force-dynamic";

function isTimingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

async function releaseEarnWebhookEventLock(eventKey: string): Promise<boolean> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await supabaseAdmin
        .from("webhook_events")
        .delete()
        .eq("provider", "earn_webhook")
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
      event: "earn_webhook_idempotency_lock_leak",
      provider: "earn_webhook",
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

/**
 * High-Throughput Earning Webhook Ingestion Route
 * Listens for earning events from partner services, mobile sync servers, or ad networks.
 * Verifies HMAC-SHA256 signature (and optional `x-webhook-secret`), enforces replay protection
 * via Redis with durable PostgreSQL `webhook_events` fail-closed fallback,
 * and updates user balance across all devices (Web & Mobile App) in real time.
 */
export async function POST(req: NextRequest) {
  let acquiredRedisNonceKey: string | null = null;
  let acquiredRedisOwnerToken = "";
  let acquiredDbEventKey: string | null = null;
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
      const tsTrimmed = timestampHeader.trim();
      const ts = /^\d+$/.test(tsTrimmed) ? Number(tsTrimmed) : NaN;
      if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > 300000) {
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

      const tsTrimmed = timestampHeader.trim();
      const timestamp = /^\d+$/.test(tsTrimmed) ? Number(tsTrimmed) : NaN;
      const now = Date.now();

      // Prevent Replay Attacks (Max 5 minutes timestamp skew)
      if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > 300000) {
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

    // 2. Validate JSON & payload shape BEFORE acquiring replay locks so malformed payloads
    // return 400 and never poison valid retry nonces.
    if (!rawBody) {
      return NextResponse.json({ error: "Empty webhook payload" }, { status: 400 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON webhook payload" }, { status: 400 });
    }

    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return NextResponse.json({ error: "Invalid webhook payload structure" }, { status: 400 });
    }

    const { data } = payload as { event?: unknown; data?: any };

    if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.userEmail !== "string") {
      return NextResponse.json({ error: "Invalid webhook payload structure" }, { status: 400 });
    }

    const emailLower = data.userEmail.toLowerCase().trim();
    if (!emailLower) {
      return NextResponse.json({ error: "Invalid webhook payload structure" }, { status: 400 });
    }

    // 3. Replay Defense: Redis Nonce primary + Durable DB `webhook_events` fail-closed fallback when Redis is down
    const payloadHash = crypto.createHash("sha384").update(rawBody).digest("hex");
    const cleanNonce = nonceHeader ? nonceHeader.trim() : "";
    const eventKey = cleanNonce || `hash:${payloadHash}`;

    let replayCheckedInRedis = false;
    if (isRedisReady()) {
      try {
        const nonceKey = `webhook:nonce:${eventKey}`;
        const ownerToken = crypto.randomBytes(16).toString("hex");
        const lockAcquired = await redisConnection.set(nonceKey, ownerToken, "EX", 660, "NX");
        if (!lockAcquired) {
          return NextResponse.json({ message: "Duplicate webhook event ignored (Nonce exists)" }, { status: 200 });
        }
        acquiredRedisNonceKey = nonceKey;
        acquiredRedisOwnerToken = ownerToken;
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
      acquiredDbEventKey = eventKey;
    }

    // 4. Broadcast Real-Time Balance & Ad Eviction across all devices (Web & App)
    await publishLiveBalanceUpdate(emailLower, {
      delta: data.amount ?? 0,
      newBalance: data.newBalance,
      clicks: data.clicks,
      earnedAdId: data.adId,
    });

    // 5. Invalidate Redis Profile Cache to ensure immediate fresh sync on next fetch
    await invalidateCachedProfile(emailLower);

    return NextResponse.json({
      success: true,
      message: "Webhook processed and broadcasted across all devices successfully",
      userEmail: emailLower,
    });
  } catch (err: any) {
    if (acquiredRedisNonceKey) {
      if (isRedisReady()) {
        try {
          if (typeof (redisConnection as any).eval === "function") {
            const released = await (redisConnection as any).eval(
              RELEASE_LOCK_LUA,
              1,
              acquiredRedisNonceKey,
              acquiredRedisOwnerToken
            );
            if (released === 0) {
              console.warn(
                JSON.stringify({
                  level: "warn",
                  event: "earn_webhook_redis_lock_release_miss",
                  nonceKey: acquiredRedisNonceKey,
                  timestamp: new Date().toISOString(),
                })
              );
            }
          } else if (typeof (redisConnection as any).del === "function") {
            await redisConnection.del(acquiredRedisNonceKey);
          }
        } catch (relErr) {
          console.error(
            JSON.stringify({
              level: "error",
              event: "earn_webhook_redis_lock_release_failed",
              nonceKey: acquiredRedisNonceKey,
              error: relErr instanceof Error ? relErr.message : String(relErr),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } else {
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "earn_webhook_redis_lock_release_skipped",
            nonceKey: acquiredRedisNonceKey,
            reason: "redis_not_ready",
            timestamp: new Date().toISOString(),
          })
        );
      }
    }
    let dbLockReleased = true;
    if (acquiredDbEventKey) {
      dbLockReleased = await releaseEarnWebhookEventLock(acquiredDbEventKey);
    }
    captureApiException(err, {
      route: "POST /api/webhooks/earn",
      ...(dbLockReleased ? {} : { extra: { webhookLockLeak: true, dbEventKey: acquiredDbEventKey } }),
    });
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
