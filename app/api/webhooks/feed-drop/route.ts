import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import {
  dispatchFeedDropWebhook,
  getWebhookSecret,
  signWebhookPayload,
  signWebhookPayloadCnsa2,
} from "@/lib/webhookDispatcher";
import { recordSecuritySignal } from "@/lib/security/securitySignals";

export const dynamic = "force-dynamic";

/**
 * POST /api/webhooks/feed-drop
 *
 * Receives real-time ad drop webhooks from:
 * 1. Internal/External HMAC-SHA256 signed webhook dispatches (`X-Xea-Signature-256`)
 * 2. Supabase Database Webhooks on `public.addsactive` (`INSERT` / `UPDATE`) authenticated via `x-webhook-secret`
 *
 * Enriches the dropped ad with publisher metadata, caches `ad:detail:{id}`,
 * and broadcasts sanitized payloads to scrolling users via `live:feed:new_ad` Redis PubSub.
 */
export async function POST(req: NextRequest) {
  let acquiredRedisNonceKey: string | null = null;
  let acquiredDbEventKey: string | null = null;
  try {
    const rawBody = await req.text();
    if (!rawBody) {
      return NextResponse.json({ error: "Empty webhook payload" }, { status: 400 });
    }

    const webhookSecret = getWebhookSecret();
    if (!webhookSecret) {
      console.error("❌ CRITICAL: WEBHOOK_SECRET_KEY is not configured for /api/webhooks/feed-drop.");
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }

    const signatureHeader384 = req.headers.get("x-xea-signature-384") || "";
    const signatureHeader = req.headers.get("x-xea-signature-256") || "";
    const timestampHeader = req.headers.get("x-xea-timestamp") || "";
    const nonceHeader = req.headers.get("x-xea-nonce") || "";
    const supabaseWebhookSecret =
      req.headers.get("x-webhook-secret") ||
      req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ||
      "";

    let isAuthorized = false;

    // 1. Check NSA CNSA 2.0 HMAC-SHA-384 (`X-Xea-Signature-384`) or legacy HMAC-SHA-256 (`X-Xea-Signature-256`)
    if ((signatureHeader384 || signatureHeader) && timestampHeader && nonceHeader) {
      const ts = parseInt(timestampHeader, 10);
      if (!isNaN(ts) && Math.abs(Date.now() - ts) <= 5 * 60 * 1000) {
        const canonicalPayload = `${timestampHeader}.${nonceHeader}.${rawBody}`;
        if (signatureHeader384) {
          const expectedSig384 = signWebhookPayloadCnsa2(canonicalPayload, webhookSecret);
          try {
            const expectedBuf = Buffer.from(expectedSig384, "utf8");
            const actualBuf = Buffer.from(signatureHeader384, "utf8");
            if (expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf)) {
              isAuthorized = true;
            }
          } catch {}
        }
        if (!isAuthorized && signatureHeader) {
          const expectedSig = signWebhookPayload(canonicalPayload, webhookSecret);
          try {
            const expectedBuf = Buffer.from(expectedSig, "utf8");
            const actualBuf = Buffer.from(signatureHeader, "utf8");
            if (expectedBuf.length === actualBuf.length && crypto.timingSafeEqual(expectedBuf, actualBuf)) {
              isAuthorized = true;
            }
          } catch {}
        }
      }
    }

    // 2. Check timing-safe `x-webhook-secret` header (enforce timestamp skew whenever provided)
    if (!isAuthorized && supabaseWebhookSecret) {
      if (timestampHeader) {
        const ts = parseInt(timestampHeader, 10);
        if (Number.isNaN(ts) || Math.abs(Date.now() - ts) > 5 * 60 * 1000) {
          void recordSecuritySignal("webhook_signature_invalid", { req, detail: "feed-drop: shared-secret timestamp expired/out of bounds" });
          return NextResponse.json({ error: "Webhook timestamp expired or out of bounds" }, { status: 401 });
        }
      }
      try {
        const secretBuf = Buffer.from(webhookSecret, "utf8");
        const providedBuf = Buffer.from(supabaseWebhookSecret, "utf8");
        if (providedBuf.length === secretBuf.length && crypto.timingSafeEqual(providedBuf, secretBuf)) {
          isAuthorized = true;
        }
      } catch {}
    }

    if (!isAuthorized) {
      void recordSecuritySignal("webhook_signature_invalid", { req, detail: "feed-drop: unauthorized or signature mismatch" });
      return NextResponse.json({ error: "Invalid webhook signature or unauthorized" }, { status: 401 });
    }

    // Validate JSON & payload shape BEFORE burning replay nonces so malformed payloads return 400
    // and never poison valid retry nonces.
    let parsed: any;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON webhook payload" }, { status: 400 });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Invalid JSON webhook payload" }, { status: 400 });
    }

    // Support both standard `{ event: "ad.dropped", data: { ad, publisherProfile } }`
    // and Supabase DB Webhook `{ type: "INSERT" | "UPDATE", table: "addsactive", record: {...} }`
    const adRecord = parsed?.data?.ad || parsed?.record || parsed?.ad || null;
    const publisherProfile = parsed?.data?.publisherProfile || parsed?.publisherProfile || null;

    if (!adRecord || !adRecord.id) {
      return NextResponse.json({ error: "Missing ad record in webhook payload" }, { status: 400 });
    }

    if (adRecord.is_paused === true || adRecord.completed_at) {
      return NextResponse.json({ received: true, skipped: "Ad is paused or completed" });
    }

    // Replay protection on nonce or payload hash fallback (Redis primary with 660s TTL > 600s skew window, durable DB fallback)
    const payloadHash = crypto.createHash("sha384").update(rawBody).digest("hex");
    const replayKey = nonceHeader || `hash:${payloadHash}`;
    let replayCheckedInRedis = false;
    if (isRedisReady()) {
      try {
        const nonceKey = `webhook:feed_drop:nonce:${replayKey}`;
        const acquired = await redisConnection.set(nonceKey, "1", "EX", 660, "NX");
        if (!acquired) {
          return NextResponse.json({ received: true, duplicate: true });
        }
        acquiredRedisNonceKey = nonceKey;
        replayCheckedInRedis = true;
      } catch (redisErr) {
        console.warn("⚠️ feed-drop nonce check Redis warning; falling back to durable webhook_events:", redisErr);
      }
    }
    if (!replayCheckedInRedis) {
      const { error: dbErr } = await supabaseAdmin.from("webhook_events").insert({
        provider: "feed_drop",
        event_key: replayKey,
        payload_hash: payloadHash,
      });
      if (dbErr) {
        if (dbErr.code === "23505" || String(dbErr.message || "").toLowerCase().includes("duplicate")) {
          return NextResponse.json({ received: true, duplicate: true });
        }
        return NextResponse.json({ error: "Replay guard unavailable" }, { status: 503 });
      }
      acquiredDbEventKey = replayKey;
    }

    // Prevent infinite self-recursion when FEED_DROP_WEBHOOK_URL points back to /api/webhooks/feed-drop (M-06)
    await dispatchFeedDropWebhook(adRecord, publisherProfile, { skipExternalWebhook: true });

    return NextResponse.json({
      received: true,
      event: "ad.dropped",
      adId: adRecord.id,
    });
  } catch (err: any) {
    if (acquiredRedisNonceKey && isRedisReady() && typeof (redisConnection as any).del === "function") {
      await redisConnection.del(acquiredRedisNonceKey).catch((relErr: unknown) => {
        console.warn("⚠️ Failed to release feed-drop Redis nonce on error:", relErr);
      });
    }
    if (acquiredDbEventKey) {
      try {
        const delRes = await supabaseAdmin
          .from("webhook_events")
          .delete()
          .eq("provider", "feed_drop")
          .eq("event_key", acquiredDbEventKey);
        if (delRes?.error) {
          console.error(
            JSON.stringify({
              level: "critical",
              event: "feed_drop_webhook_idempotency_lock_leak",
              provider: "feed_drop",
              eventKey: acquiredDbEventKey,
              error: delRes.error.message || String(delRes.error),
              timestamp: new Date().toISOString(),
            })
          );
        }
      } catch (delErr) {
        console.error(
          JSON.stringify({
            level: "critical",
            event: "feed_drop_webhook_idempotency_lock_leak",
            provider: "feed_drop",
            eventKey: acquiredDbEventKey,
            error: delErr instanceof Error ? delErr.message : String(delErr),
            timestamp: new Date().toISOString(),
          })
        );
      }
    }
    console.error("❌ Error in POST /api/webhooks/feed-drop:", err?.message || err);
    return NextResponse.json({ error: "Webhook processing failed" }, { status: 500 });
  }
}
