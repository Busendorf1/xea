import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { clearMonetizationUnlockDedup } from "@/lib/notifications/milestoneNotifications";
import { checkRateLimit } from "@/lib/edgeRateLimit";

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
      identifierPrefix: "monetize_cancel",
      identifier: cleanUserEmail,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await req.json().catch(() => ({}));
    const { confirmEmail, holdConfirmed, confirmText } = body;

    let isConfirmed = Boolean(holdConfirmed);

    const inputConfirm = String(confirmText || confirmEmail || "").trim();
    if (inputConfirm.toUpperCase() === "DEACTIVATE") {
      isConfirmed = true;
    }

    if (!isConfirmed && confirmEmail) {
      const cleanConfirm = String(confirmEmail).toLowerCase().trim().replace(/^@/, "");
      if (cleanConfirm === cleanUserEmail) {
        isConfirmed = true;
      } else {
        const { data: u } = await supabaseAdmin
          .from("users")
          .select("username")
          .eq("email", cleanUserEmail)
          .maybeSingle();
        if (u?.username && cleanConfirm === u.username.toLowerCase().trim().replace(/^@/, "")) {
          isConfirmed = true;
        }
      }
    }

    if (!isConfirmed) {
      return NextResponse.json(
        { error: "Confirmation required. Type DEACTIVATE, confirm your email, or hold to confirm cancellation." },
        { status: 400 }
      );
    }

    // Update user record: Cancel monetization & reset progress + ATW tier/score (Balance is preserved!)
    const { error: updateErr } = await supabaseAdmin
      .from("users")
      .update({
        monetized: "false",
        monetized_at: null,
        monetization_clicks: 0,
        atw_tier: "ATW1",
        attention_worth_score: 0.1,
        has_cancelled_monetization: true,
      })
      .eq("email", cleanUserEmail);

    if (updateErr) {
      console.error("❌ Error cancelling monetization:", updateErr);
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }

    // Invalidate L1 & L2 Redis Caches including live_clicks & buffered ATW score deltas
    const cleanupTasks: Promise<unknown>[] = [
      invalidateCachedProfile(cleanUserEmail),
      clearMonetizationUnlockDedup(cleanUserEmail).catch(() => {}),
    ];
    if (isRedisReady()) {
      cleanupTasks.push(
        redisConnection.del(`monetize:status:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`monetize:status:v2:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`user:live_clicks:${cleanUserEmail}`).catch(() => {}),
        redisConnection.del(`user:live_clicks:v2:${cleanUserEmail}`).catch(() => {})
      );
      if (typeof (redisConnection as any).hdel === "function") {
        cleanupTasks.push(
          (redisConnection as any).hdel("buffer:atw_score_deltas", cleanUserEmail).catch(() => {})
        );
      }
    }
    await Promise.all(cleanupTasks).catch((err) =>
      console.warn("⚠️ Redis cache invalidation error:", err)
    );

    return NextResponse.json(
      {
        success: true,
        message: "Monetization cancelled successfully. Your wallet balance is preserved and remains available for withdrawal.",
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (err: any) {
    console.error("❌ Error in POST /api/monetize/cancel:", err);
    return NextResponse.json({ error: err.message || "Internal server error" }, { status: 500 });
  }
}
