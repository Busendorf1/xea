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
import {
  resolveStoredWalletPinHash,
  verifyTransactionPin,
} from "@/lib/security/walletPinHelper";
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
      identifierPrefix: "monetize_cancel",
      identifier: cleanUserEmail,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const body = await req.json().catch(() => ({}));
    const { confirmEmail, holdConfirmed, confirmText, pin, walletPin, transactionPin, walletUnlockToken } = body;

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

    // Require verified Wallet PIN (or valid walletUnlockToken) unconditionally.
    const rawSuppliedPin = [pin, walletPin, transactionPin].find(
      (v) => v !== undefined && v !== null && !(typeof v === "string" && v.trim() === "")
    );
    const suppliedPin =
      typeof rawSuppliedPin === "string" && rawSuppliedPin.trim()
        ? rawSuppliedPin.trim()
        : null;
    if (
      walletUnlockToken !== undefined &&
      walletUnlockToken !== null &&
      (typeof walletUnlockToken !== "string" || walletUnlockToken.length > 256)
    ) {
      return NextResponse.json(
        { error: "Invalid wallet unlock token." },
        { status: 400 }
      );
    }

    const suppliedUnlockToken =
      typeof walletUnlockToken === "string" && walletUnlockToken.trim()
        ? walletUnlockToken.trim()
        : null;

    let pinUserRes: any = await supabaseAdmin
      .from("users")
      .select("id, monetized, wallet_pin_hash, passphrase, wallet_pin_failed_attempts, wallet_pin_locked_until")
      .eq("email", cleanUserEmail)
      .maybeSingle();
    let hasLockCols = !pinUserRes?.error;
    if (
      pinUserRes?.error &&
      (pinUserRes.error.code === "42703" ||
        String(pinUserRes.error.message || "").includes("wallet_pin_"))
    ) {
      hasLockCols = false;
      pinUserRes = await supabaseAdmin
        .from("users")
        .select("id, monetized, wallet_pin_hash, passphrase")
        .eq("email", cleanUserEmail)
        .maybeSingle();
      if (
        pinUserRes?.error &&
        (pinUserRes.error.code === "42703" ||
          String(pinUserRes.error.message || "").includes("wallet_pin_hash"))
      ) {
        pinUserRes = await supabaseAdmin
          .from("users")
          .select("id, monetized, passphrase")
          .eq("email", cleanUserEmail)
          .maybeSingle();
      }
    }
    const { data: pinUser, error: pinFetchErr } = pinUserRes || {};
    if (pinFetchErr) {
      console.error("❌ Error fetching Wallet PIN for monetization cancel:", pinFetchErr);
      return NextResponse.json({ error: "Failed to verify Wallet PIN. Please try again." }, { status: 500 });
    }
    const storedPinHash = resolveStoredWalletPinHash(pinUser as any);
    const directPinHash =
      typeof (pinUser as any)?.wallet_pin_hash === "string"
        ? (pinUser as any).wallet_pin_hash.trim()
        : "";
    const pinResult = await verifyTransactionPin({
      email: cleanUserEmail,
      pin: suppliedPin,
      walletUnlockToken: suppliedUnlockToken,
      storedPinHash,
      usePassphraseFallback: Boolean(storedPinHash && !directPinHash),
      userId: (pinUser as any)?.id ? String((pinUser as any).id) : null,
      dbLockState:
        hasLockCols &&
        pinUser &&
        ("wallet_pin_failed_attempts" in pinUser || "wallet_pin_locked_until" in pinUser)
          ? {
              wallet_pin_failed_attempts: (pinUser as any).wallet_pin_failed_attempts,
              wallet_pin_locked_until: (pinUser as any).wallet_pin_locked_until,
            }
          : undefined,
    });
    if (!pinResult.valid) {
      return NextResponse.json(
        {
          error: pinResult.error || "Invalid Wallet PIN.",
          ...(pinResult.code ? { code: pinResult.code } : {}),
          ...(pinResult.attemptsRemaining !== undefined
            ? { attemptsRemaining: pinResult.attemptsRemaining }
            : {}),
          ...(pinResult.retryAfter !== undefined
            ? { retryAfter: pinResult.retryAfter }
            : {}),
        },
        { status: pinResult.statusCode || 403 }
      );
    }

    // Never let an admin-disabled (`monetized === "no"`) user cancel into `monetized = "false"`
    // + `has_cancelled_monetization = true`, which would otherwise bypass the admin disable on /resume.
    if (isExplicitlyDisabledMonetized((pinUser as any)?.monetized)) {
      return NextResponse.json(
        {
          error: "Monetization has been disabled for this account by an administrator.",
          code: "MONETIZATION_DISABLED_BY_ADMIN",
        },
        { status: 403 }
      );
    }

    // Update user record: Cancel monetization & reset progress + ATW tier/score (Balance is preserved!)
    let cancelUpdateQuery: any = supabaseAdmin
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

    let cancelUpdateRes: any;
    if (typeof cancelUpdateQuery?.or === "function") {
      cancelUpdateQuery = cancelUpdateQuery.or("monetized.is.null,monetized.neq.no");
      if (typeof cancelUpdateQuery?.select === "function") {
        cancelUpdateRes = await cancelUpdateQuery.select("email");
        if (!cancelUpdateRes?.error && Array.isArray(cancelUpdateRes?.data) && cancelUpdateRes.data.length === 0) {
          return NextResponse.json(
            {
              error: "Monetization has been disabled for this account by an administrator.",
              code: "MONETIZATION_DISABLED_BY_ADMIN",
            },
            { status: 403 }
          );
        }
      } else {
        cancelUpdateRes = await cancelUpdateQuery;
      }
    } else {
      cancelUpdateRes = await cancelUpdateQuery;
    }
    const updateErr = cancelUpdateRes?.error;

    if (updateErr) {
      console.error("❌ Error cancelling monetization:", updateErr);
      return NextResponse.json(
        { error: "Failed to cancel monetization. Please try again." },
        { status: 500 }
      );
    }

    // Bump flush-generation epoch fence & invalidate L1/L2 Redis caches so in-flight
    // `:processing:*` batches from before cancellation cannot resurrect stale clicks.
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
        message: "Monetization cancelled successfully. Your wallet balance is preserved and remains available for withdrawal.",
      },
      { headers: { "Cache-Control": "no-store, max-age=0" } }
    );
  } catch (err: any) {
    console.error("❌ Error in POST /api/monetize/cancel:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
