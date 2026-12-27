import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import {
  getBufferRoutedAndLegacyKeys,
  REDIS_KEY_ATW_BUFFER,
  REDIS_KEY_USER_CLICK_PROGRESS,
} from "@/lib/impressions/constants";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { clearMonetizationUnlockDedup } from "@/lib/notifications/milestoneNotifications";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { isExplicitlyDisabledMonetized } from "@/lib/utils/monetizationStatus";

const PROGRESS_EPOCH_TTL_SECONDS = 86400 * 90;

export async function POST(req: NextRequest) {
  try {
    const userEmail = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!userEmail) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const cleanUserEmail = userEmail.toLowerCase().trim();
    const rateLimit = await checkRateLimit(req, {
      limit: 10,
      windowSeconds: 60,
      identifierPrefix: "monetize_resume",
      identifier: cleanUserEmail,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    // Guard (M-03 + Step 3): Never allow admin-disabled (`monetized === "no"`) accounts to self-resume,
    // and only allow resuming/resetting monetization if user actually opted out (`has_cancelled_monetization === true`).
    const { data: currentUser, error: fetchErr } = await supabaseAdmin
      .from("users")
      .select("has_cancelled_monetization, monetized")
      .eq("email", cleanUserEmail)
      .maybeSingle();

    if (fetchErr) {
      return NextResponse.json({ error: "Failed to verify monetization state." }, { status: 500 });
    }
    if (isExplicitlyDisabledMonetized(currentUser?.monetized)) {
      return NextResponse.json(
        {
          error: "Monetization has been disabled for this account by an administrator and cannot be resumed.",
          code: "MONETIZATION_DISABLED_BY_ADMIN",
        },
        { status: 403 }
      );
    }
    if (!currentUser?.has_cancelled_monetization) {
      return NextResponse.json(
        { error: "Monetization is not cancelled for this account." },
        { status: 400 }
      );
    }

    // Reset monetization_clicks to 0, set monetized to false, and refresh last_active_at so users
    // resuming after >=30 days do not immediately hit an inactivity reset on the next GET /api/monetize.
    const nowIso = new Date().toISOString();
    let updateQuery: any = supabaseAdmin
      .from("users")
      .update({
        monetized: "false",
        monetized_at: null,
        monetization_clicks: 0,
        atw_tier: "ATW1",
        attention_worth_score: 0.1,
        has_cancelled_monetization: false,
        last_active_at: nowIso,
      })
      .eq("email", cleanUserEmail);

    let updateRes: any;
    if (typeof updateQuery?.or === "function") {
      updateQuery = updateQuery.or("monetized.is.null,monetized.neq.no");
      if (typeof updateQuery?.select === "function") {
        updateRes = await updateQuery.select("email");
        if (!updateRes?.error && Array.isArray(updateRes?.data) && updateRes.data.length === 0) {
          return NextResponse.json(
            {
              error: "Monetization has been disabled for this account by an administrator and cannot be resumed.",
              code: "MONETIZATION_DISABLED_BY_ADMIN",
            },
            { status: 403 }
          );
        }
      } else {
        updateRes = await updateQuery;
      }
    } else {
      updateRes = await updateQuery;
    }

    const updateErr = updateRes?.error;
    if (updateErr) {
      console.error("❌ Error resuming monetization path:", updateErr);
      return NextResponse.json(
        { error: "Failed to resume monetization. Please try again." },
        { status: 500 }
      );
    }

    // Bump flush-generation epoch fence & invalidate Redis caches + buffered ATW score deltas
    const cleanupTasks: Promise<unknown>[] = [
      invalidateCachedProfile(cleanUserEmail),
      clearMonetizationUnlockDedup(cleanUserEmail).catch(() => {}),
    ];
    if (isRedisReady()) {
      const epochKey = `user:progress_epoch:${cleanUserEmail}`;
      const resetAtKey = `user:progress_reset_at:${cleanUserEmail}`;
      if (typeof (redisConnection as any).incr === "function") {
        cleanupTasks.push(
          Promise.resolve(redisConnection.incr(epochKey))
            .then(() =>
              typeof (redisConnection as any).expire === "function"
                ? redisConnection.expire(epochKey, PROGRESS_EPOCH_TTL_SECONDS).catch(() => {})
                : undefined
            )
            .catch(() => {})
        );
      }
      if (typeof (redisConnection as any).set === "function") {
        cleanupTasks.push(
          Promise.resolve(
            redisConnection.set(resetAtKey, String(Date.now()), "EX", PROGRESS_EPOCH_TTL_SECONDS)
          ).catch(() => {})
        );
      }
      cleanupTasks.push(
        redisConnection.del(`monetize:status:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`monetize:status:v2:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`user:live_clicks:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`user:live_clicks:v2:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`user:live_atw_score:v2:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`user:profile:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`profile:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`monetize:inactivity_sync_cd:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`monetize:db_sync_cd:${cleanUserEmail}`).catch(() => {})
      );
      if (typeof (redisConnection as any).hdel === "function") {
        cleanupTasks.push(
          ...getBufferRoutedAndLegacyKeys(REDIS_KEY_ATW_BUFFER, cleanUserEmail).map((k) =>
            (redisConnection as any).hdel(k, cleanUserEmail).catch(() => {})
          ),
          ...getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS, cleanUserEmail).map((k) =>
            (redisConnection as any).hdel(k, cleanUserEmail).catch(() => {})
          )
        );
      }
    }
    await Promise.all(cleanupTasks).catch((err) =>
      console.warn("⚠️ Redis cache invalidation error:", err)
    );

    return NextResponse.json(
      {
        success: true,
        message: "Monetization path resumed! Complete 500 clicks on feed ads to activate your account monetization.",
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (err: any) {
    console.error("❌ Error in POST /api/monetize/resume:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
