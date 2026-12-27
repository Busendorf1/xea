// app/api/admin/notifications/send/route.ts
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { adminNotificationSchema } from "@/lib/validationSchemas";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { getCachedProfile } from "@/lib/utils/cache";
import {
  invalidateGlobalAnnouncementsCaches,
  invalidateUserNotificationCaches,
} from "@/lib/notifications/notificationCache";
import { dispatchNotificationWebhook } from "@/lib/webhookDispatcher";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { parseTargetEmailsInput } from "@/lib/targeting/behavioralSegments";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const MAX_RAW_BODY_BYTES = 16_384;
const IDEMPOTENCY_TTL_SECONDS = 300;
const CONTENT_DEDUP_TTL_SECONDS = 15;
const MAX_L1_IDEMPOTENCY_KEYS = 500;

// Bounded L1 fallback for explicit idempotency keys when Redis is unavailable
const l1NotificationIdempotencyMap = new Map<string, number>();

function checkAndRecordL1Idempotency(idemKey: string): boolean {
  const now = Date.now();
  const existing = l1NotificationIdempotencyMap.get(idemKey);
  if (existing && now < existing) {
    return false; // Already processed
  }
  if (l1NotificationIdempotencyMap.size >= MAX_L1_IDEMPOTENCY_KEYS) {
    for (const [k, exp] of l1NotificationIdempotencyMap.entries()) {
      if (now >= exp) l1NotificationIdempotencyMap.delete(k);
    }
    if (l1NotificationIdempotencyMap.size >= MAX_L1_IDEMPOTENCY_KEYS) {
      const oldestKey = l1NotificationIdempotencyMap.keys().next().value;
      if (oldestKey) l1NotificationIdempotencyMap.delete(oldestKey);
    }
  }
  l1NotificationIdempotencyMap.set(idemKey, now + IDEMPOTENCY_TTL_SECONDS * 1000);
  return true;
}

function releaseL1Idempotency(idemKey: string): void {
  l1NotificationIdempotencyMap.delete(idemKey);
}

/**
 * 500M+ Scale Admin Notification & Announcement Dispatcher:
 * - Global (`all`) and segment (`monetized`) broadcasts NEVER fan-out 500M rows to `notifications`;
 *   they write strictly ONE row to `global_announcements` and bump the versioned L1 + Redis announcement
 *   epoch in O(1) (`invalidateGlobalAnnouncementsCaches`).
 * - Single-user (`user`) notifications resolve user existence via L1/L2 `getCachedProfile` -> Redis
 *   `cache:user_exists:<email>` -> indexed `.eq("email", emailLower)` on `supabaseReadOnly` before
 *   inserting 1 row into `notifications`.
 * - Enforces rate limiting, 16KB raw payload cap, Zod schema bounds, and double-submit / idempotency protection.
 */
export async function POST(req: NextRequest) {
  const rateLimit = await checkRateLimit(req, {
    limit: 30,
    windowSeconds: 60,
    identifierPrefix: "admin_notif_send",
  });
  if (!rateLimit.allowed && rateLimit.response) {
    return rateLimit.response;
  }

  const { requireAdminAccess } = await import("@/lib/security/adminRbac");
  const gate = await requireAdminAccess(req, "notifications:send");
  if (gate.response) return gate.response;
  const admin = gate.admin;

  let acquiredRedisDedupKey: string | null = null;
  let acquiredL1IdemKey: string | null = null;

  try {
    const declaredLength = Number(req.headers?.get?.("content-length") || 0);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_RAW_BODY_BYTES) {
      return NextResponse.json(
        { error: "Notification payload exceeds maximum size limit (16 KB)." },
        { status: 413, headers: NO_STORE_HEADERS }
      );
    }

    let body: any;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: "Malformed JSON request body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (body && JSON.stringify(body).length > MAX_RAW_BODY_BYTES) {
      return NextResponse.json(
        { error: "Notification payload exceeds maximum size limit (16 KB)." },
        { status: 413, headers: NO_STORE_HEADERS }
      );
    }

    // 1. Synchronous Zod Validation (Zero DB overhead on invalid payload)
    const validation = adminNotificationSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: validation.error.issues[0]?.message || "Invalid notification payload" },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { target, targetEmail, targetEmails } = validation.data;
    const cleanTitle = validation.data.title.trim();
    const cleanMessage = validation.data.message.trim();
    const adminEmailLower = admin.email.toLowerCase().trim();
    const normalizedTargetEmail = target === "user" && targetEmail ? targetEmail.toLowerCase().trim() : "";
    const customEmailsList =
      target === "custom_emails"
        ? parseTargetEmailsInput(targetEmails ?? targetEmail ?? "")
        : [];

    if (target === "custom_emails" && customEmailsList.length === 0) {
      return NextResponse.json(
        { error: "Provide at least one valid recipient email for specific account targeting." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    // 2. Idempotency & Rapid Double-Submit Protection (guards against accidental duplicate 500M broadcasts)
    const rawIdempotencyKey = String(
      req.headers?.get?.("x-idempotency-key") ||
        (typeof body?.idempotencyKey === "string" ? body.idempotencyKey : "")
    )
      .trim()
      .slice(0, 128);

    const deliveryMode =
      target === "user" ? "direct_single_user" : "global_single_row_broadcast";

    if (rawIdempotencyKey) {
      const scopedIdemKey = `${adminEmailLower}:${rawIdempotencyKey}`;
      if (!checkAndRecordL1Idempotency(scopedIdemKey)) {
        return NextResponse.json(
          {
            success: true,
            deduplicated: true,
            deliveryMode,
            rowsWritten: 0,
            message: "Duplicate notification suppressed (idempotency key already processed).",
          },
          { headers: NO_STORE_HEADERS }
        );
      }
      acquiredL1IdemKey = scopedIdemKey;

      if (isRedisReady() && typeof (redisConnection as any).set === "function") {
        try {
          const redisIdemKey = `lock:admin:notif:idem:${crypto
            .createHash("sha256")
            .update(scopedIdemKey)
            .digest("hex")
            .slice(0, 32)}`;
          const acquired = await redisConnection.set(
            redisIdemKey,
            "1",
            "EX",
            IDEMPOTENCY_TTL_SECONDS,
            "NX"
          );
          if (!acquired) {
            return NextResponse.json(
              {
                success: true,
                deduplicated: true,
                deliveryMode,
                rowsWritten: 0,
                message: "Duplicate notification suppressed (idempotency key already processed).",
              },
              { headers: NO_STORE_HEADERS }
            );
          }
          acquiredRedisDedupKey = redisIdemKey;
        } catch (redisErr) {
          console.warn("⚠️ Redis idempotency check warning:", redisErr);
        }
      }
    } else if (isRedisReady() && typeof (redisConnection as any).set === "function") {
      try {
        const contentHash = crypto
          .createHash("sha256")
          .update(
            `${adminEmailLower}|${target}|${normalizedTargetEmail}|${customEmailsList.join(",")}|${cleanTitle}|${cleanMessage}`
          )
          .digest("hex")
          .slice(0, 32);
        const contentLockKey = `lock:admin:notif:dedup:${contentHash}`;
        const acquired = await redisConnection.set(
          contentLockKey,
          "1",
          "EX",
          CONTENT_DEDUP_TTL_SECONDS,
          "NX"
        );
        if (!acquired) {
          return NextResponse.json(
            {
              success: true,
              deduplicated: true,
              deliveryMode,
              rowsWritten: 0,
              message: "Duplicate broadcast suppressed within 15-second cooldown window.",
            },
            { headers: NO_STORE_HEADERS }
          );
        }
        acquiredRedisDedupKey = contentLockKey;
      } catch (redisErr) {
        console.warn("⚠️ Redis rapid double-submit lock warning:", redisErr);
      }
    }

    if (target === "user" && normalizedTargetEmail) {
      const emailLower = normalizedTargetEmail;
      const cacheKey = `cache:user_exists:${emailLower}`;
      let userExists = false;

      // 3a. Sub-millisecond L1/L2 profile cache hit first
      try {
        const cachedProf = await getCachedProfile(emailLower);
        if (cachedProf) {
          userExists = true;
        }
      } catch {}

      // 3b. Dedicated Redis existence flag
      if (!userExists && isRedisReady()) {
        try {
          const cached = await redisConnection.get(cacheKey);
          if (cached === "true") {
            userExists = true;
          }
        } catch (redisErr) {
          console.warn("⚠️ Redis cache read warning:", redisErr);
        }
      }

      // 3c. Indexed exact email lookup on read replica (or primary fallback) — never ILIKE scan
      if (!userExists) {
        const lookupClient = supabaseReadOnly || supabaseAdmin;
        const { data: dbUser, error: checkErr } = await lookupClient
          .from("users")
          .select("email")
          .eq("email", emailLower)
          .maybeSingle();

        if (checkErr) {
          console.error("❌ Database error checking user existence:", checkErr);
          if (acquiredL1IdemKey) releaseL1Idempotency(acquiredL1IdemKey);
          if (acquiredRedisDedupKey && isRedisReady()) {
            await redisConnection.del(acquiredRedisDedupKey).catch(() => {});
          }
          return NextResponse.json(
            { error: "Internal database error" },
            { status: 500, headers: NO_STORE_HEADERS }
          );
        }

        if (!dbUser) {
          if (acquiredL1IdemKey) releaseL1Idempotency(acquiredL1IdemKey);
          if (acquiredRedisDedupKey && isRedisReady()) {
            await redisConnection.del(acquiredRedisDedupKey).catch(() => {});
          }
          return NextResponse.json(
            { error: `User with email ${targetEmail} does not exist.` },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }

        userExists = true;
        if (isRedisReady()) {
          try {
            await redisConnection.set(cacheKey, "true", "EX", 3600);
          } catch (redisErr) {
            console.warn("⚠️ Redis cache write warning:", redisErr);
          }
        }
      }

      // Insert single private notification row
      const notifRow = {
        user_email: emailLower,
        title: cleanTitle,
        message: cleanMessage,
      };
      const { error: insertErr } = await supabaseAdmin.from("notifications").insert(notifRow);

      if (insertErr) {
        console.error("❌ Error inserting private notification:", insertErr);
        if (acquiredL1IdemKey) releaseL1Idempotency(acquiredL1IdemKey);
        if (acquiredRedisDedupKey && isRedisReady()) {
          await redisConnection.del(acquiredRedisDedupKey).catch(() => {});
        }
        return NextResponse.json(
          { error: "Failed to send private notification" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      await invalidateUserNotificationCaches(emailLower);
      dispatchNotificationWebhook(notifRow).catch(() => {});
      await recordAdminAuditTrail({
        adminEmail: admin.email,
        action: "send_private_notification",
        targetId: emailLower,
        targetType: "notification",
        reason: cleanTitle,
        newState: { target: "user", title: cleanTitle, deliveryMode },
        req,
      });
    } else {
      // 4. O(1) Single-Row Broadcast Announcement — NEVER fan-outs across 500M `notifications` rows
      const announcementRow: Record<string, any> = {
        title: cleanTitle,
        message: cleanMessage,
        target, // 'all', 'monetized', behavioral segment ID, or 'custom_emails'
      };
      if (target === "custom_emails") {
        announcementRow.target_user_emails = customEmailsList;
      }

      let { error: insertErr } = await supabaseAdmin
        .from("global_announcements")
        .insert(announcementRow);

      // Graceful fallback for unmigrated DBs before `target_user_emails` column exists
      if (
        insertErr &&
        target === "custom_emails" &&
        (insertErr.code === "42703" ||
          String(insertErr.message || insertErr.details || "").includes("target_user_emails") ||
          String(insertErr.message || "").includes("schema cache"))
      ) {
        const directRows = customEmailsList.map((userEmail) => ({
          user_email: userEmail,
          title: cleanTitle,
          message: cleanMessage,
        }));
        const fallbackRes = await supabaseAdmin.from("notifications").insert(directRows);
        if (!fallbackRes.error) {
          const INVALIDATION_CHUNK_SIZE = 50;
          for (let i = 0; i < customEmailsList.length; i += INVALIDATION_CHUNK_SIZE) {
            const chunk = customEmailsList.slice(i, i + INVALIDATION_CHUNK_SIZE);
            await Promise.allSettled(
              chunk.map((e) => invalidateUserNotificationCaches(e))
            );
          }
          await recordAdminAuditTrail({
            adminEmail: admin.email,
            action: "send_custom_emails_fallback_notification",
            targetId: "custom_emails",
            targetType: "notification",
            reason: cleanTitle,
            newState: {
              target,
              title: cleanTitle,
              deliveryMode: "direct_targeted_fallback",
              rowsWritten: directRows.length,
              recipientCount: customEmailsList.length,
            },
            req,
          });
          return NextResponse.json(
            {
              success: true,
              deduplicated: false,
              deliveryMode: "direct_targeted_fallback",
              rowsWritten: directRows.length,
              recipientCount: customEmailsList.length,
              target,
              message: `Announcement sent to ${customEmailsList.length} targeted account(s).`,
            },
            { headers: NO_STORE_HEADERS }
          );
        }
        insertErr = fallbackRes.error;
      }

      if (insertErr) {
        console.error("❌ Error inserting global announcement:", insertErr);
        if (acquiredL1IdemKey) releaseL1Idempotency(acquiredL1IdemKey);
        if (acquiredRedisDedupKey && isRedisReady()) {
          await redisConnection.del(acquiredRedisDedupKey).catch(() => {});
        }
        return NextResponse.json(
          { error: "Failed to broadcast announcement" },
          { status: 500, headers: NO_STORE_HEADERS }
        );
      }

      await invalidateGlobalAnnouncementsCaches();
      await recordAdminAuditTrail({
        adminEmail: admin.email,
        action: "send_global_announcement",
        targetId: target,
        targetType: "global_announcement",
        reason: cleanTitle,
        newState: {
          target,
          title: cleanTitle,
          deliveryMode,
          rowsWritten: 1,
          ...(target === "custom_emails" ? { recipientCount: customEmailsList.length } : {}),
        },
        req,
      });
    }

    return NextResponse.json(
      {
        success: true,
        deduplicated: false,
        deliveryMode,
        rowsWritten: 1,
        ...(target === "custom_emails" ? { recipientCount: customEmailsList.length } : {}),
        target,
        message: "Announcement processed successfully.",
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    if (acquiredL1IdemKey) releaseL1Idempotency(acquiredL1IdemKey);
    if (acquiredRedisDedupKey && isRedisReady()) {
      await redisConnection.del(acquiredRedisDedupKey).catch(() => {});
    }
    console.error("❌ Unexpected error in POST /api/admin/notifications/send:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
