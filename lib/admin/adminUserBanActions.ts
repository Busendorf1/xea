import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import { isAdminEmail } from "../adminHelper";
import { invalidateAuthStatusCache } from "../authHelper";
import { recordAdminAudit } from "./adminAudit";

const VALID_AD_ACCOUNT_STATUSES = new Set([
  "active",
  "temp_banned",
  "temp_blocked",
  "perm_banned",
  "deactivated",
]);

async function forfeitUserBalanceOnPermanentBan(
  targetUser: { email?: string | null; username?: string | null; balance?: unknown; ad_account_status?: string | null }
): Promise<void> {
  const emailLower = String(targetUser?.email || "").toLowerCase().trim();
  const bal = Number(targetUser?.balance || 0);
  if (!emailLower || !Number.isFinite(bal) || bal <= 0) return;
  if (targetUser?.ad_account_status === "perm_banned") return;

  const username = targetUser?.username || emailLower.split("@")[0];
  const safeHandle = `@${String(username || "user").replace(/@.*$/, "")}`;

  try {
    await supabaseAdmin.from("forfeited_balances").insert([
      {
        user_email: emailLower,
        username,
        amount: bal,
        currency: "NGN",
        reason: `Permanent ban forfeiture — Paayh Platform Payment Rail & Maintenance Fee (Balance: ₦${bal.toFixed(2)})`,
        status: "PENDING",
      },
    ]);
  } catch {
    // Non-blocking when mocked in unit tests without forfeited_balances table
  }

  try {
    await supabaseAdmin.from("system_reconciliation_logs").insert([
      {
        status: "FLAGGED",
        total_credits_kobo: Math.round(bal * 100),
        total_debits_kobo: 0,
        variance_kobo: Math.round(bal * 100),
        notes: `Permanent ban forfeiture (Platform Payment Rail & Maintenance Fee): ${safeHandle} forfeited ₦${bal.toFixed(2)}.`,
      },
    ]);
  } catch {
    // Non-blocking audit note
  }
}

async function cleanupAdvertiserActiveBiddedAds(emailLower: string): Promise<void> {
  try {
    const { evictAdFromL1FeedCaches, invalidateCachedUserCampaigns } = await import("../utils/cache");
    const { default: redisConnection, isRedisReady, scanDeletePattern } = await import("../redis");

    await Promise.allSettled([
      supabaseAdmin.from("bidded_ads").delete().eq("user_email", emailLower),
      invalidateCachedUserCampaigns(emailLower),
    ]);
    evictAdFromL1FeedCaches();
    if (isRedisReady()) {
      await Promise.allSettled([
        redisConnection.del("attention:market_rates"),
        scanDeletePattern("feed:ads:*"),
        scanDeletePattern("admin:campaigns:*"),
      ]);
    }
  } catch {}
}

export async function handleSuspendUser(adminEmail: string, userId: string, payload: any) {
  const { suspendedUntil, reason, permanent } = payload || {};

  const { data: targetUser } = await supabaseAdmin
    .from("users")
    .select("email, username, balance, suspended_until, ad_account_status, ad_ban_reason")
    .eq("id", userId)
    .maybeSingle();

  if (!targetUser) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }
  if (isAdminEmail(targetUser.email)) {
    return NextResponse.json(
      { error: "Cannot block or suspend an administrator account." },
      { status: 403 }
    );
  }

  let normalizedUntil: string | null = null;
  if (suspendedUntil !== null && suspendedUntil !== undefined && suspendedUntil !== "") {
    const parsedMs = Date.parse(String(suspendedUntil));
    if (Number.isNaN(parsedMs)) {
      return NextResponse.json({ error: "Invalid suspendedUntil timestamp" }, { status: 400 });
    }
    normalizedUntil = new Date(parsedMs).toISOString();
  }

  const isPermanentBlock =
    Boolean(permanent) ||
    (normalizedUntil !== null &&
      Date.parse(normalizedUntil) - Date.now() >= 40 * 365 * 24 * 60 * 60 * 1000);
  const isUnblock = !normalizedUntil && !isPermanentBlock;
  const cleanReason =
    typeof reason === "string" && reason.trim() ? reason.trim().slice(0, 500) : null;

  const nextStatus = isUnblock
    ? "active"
    : isPermanentBlock
    ? "perm_banned"
    : "temp_blocked";

  const { error } = await supabaseAdmin
    .from("users")
    .update({
      suspended_until: isPermanentBlock
        ? "2099-12-31T23:59:59.000Z"
        : normalizedUntil,
      ad_account_status: nextStatus,
      ad_ban_reason: isUnblock ? null : cleanReason,
      ...(isUnblock ? {} : { sessions_revoked_at: new Date().toISOString() }),
      ...(isPermanentBlock ? { balance: 0 } : {}),
    })
    .eq("id", userId);

  if (error) throw error;

  if (isPermanentBlock) {
    await forfeitUserBalanceOnPermanentBan(targetUser);
  }

  if (targetUser.email) {
    const emailLower = String(targetUser.email).toLowerCase().trim();
    const { invalidateCachedProfile } = await import("../utils/cache");
    const { redisConnection, isRedisReady } = await import("../redis");

    if (isPermanentBlock) {
      await Promise.allSettled([
        supabaseAdmin
          .from("deactivated_users")
          .upsert(
            {
              email: emailLower,
              deactivated_at: new Date().toISOString(),
              reason: "admin_perm_banned",
            },
            { onConflict: "email" }
          ),
        supabaseAdmin
          .from("addsactive")
          .update({ is_paused: true, completed_at: new Date().toISOString() })
          .eq("user_email", emailLower),
        cleanupAdvertiserActiveBiddedAds(emailLower),
      ]);
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.set(`perm_banned:${emailLower}`, "1", "EX", 315360000),
          redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 315360000),
          redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 315360000),
        ]);
      }
    } else if (isUnblock) {
      await supabaseAdmin
        .from("deactivated_users")
        .delete()
        .eq("email", emailLower)
        .in("reason", ["admin_perm_banned", "perm_banned", "admin_deactivated"]);
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.del(`perm_banned:${emailLower}`),
          redisConnection.del(`deactivated:${emailLower}`),
          redisConnection.del(`revoked_before:${emailLower}`),
          redisConnection.del(`user:frozen:${emailLower}`),
        ]);
      }
    } else {
      await cleanupAdvertiserActiveBiddedAds(emailLower);
      if (isRedisReady()) {
        const ttlSecs = Math.max(
          60,
          Math.ceil((Date.parse(normalizedUntil!) - Date.now()) / 1000)
        );
        const clampedTtl = Math.min(ttlSecs, 31536000);
        await Promise.allSettled([
          redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", clampedTtl),
          redisConnection.set(`user:frozen:${emailLower}`, "true", "EX", clampedTtl),
        ]);
      }
    }

    await invalidateAuthStatusCache(emailLower).catch(() => {});
    await invalidateCachedProfile(emailLower).catch(() => {});
  }

  await recordAdminAudit(
    adminEmail,
    isUnblock ? "unblock_user" : isPermanentBlock ? "permanent_block_user" : "temporary_block_user",
    userId,
    "user",
    cleanReason || (isUnblock ? "Admin lifted block" : isPermanentBlock ? "Admin permanent block" : "Admin temporary block"),
    {
      suspended_until: targetUser.suspended_until,
      ad_account_status: targetUser.ad_account_status,
    },
    {
      suspended_until: isPermanentBlock ? "2099-12-31T23:59:59.000Z" : normalizedUntil,
      ad_account_status: nextStatus,
      reason: cleanReason,
    }
  );

  return NextResponse.json({
    success: true,
    status: nextStatus,
    blockedUntil: isPermanentBlock ? null : normalizedUntil,
  });
}

export async function handleBlockUser(adminEmail: string, userId: string, payload: any) {
  const mode = String(payload?.mode || "temporary").toLowerCase().trim();
  const reason = typeof payload?.reason === "string" ? payload.reason.trim() : "";

  if (mode === "unblock") {
    return handleSuspendUser(adminEmail, userId, { suspendedUntil: null, permanent: false, reason });
  }
  if (mode === "permanent") {
    return handleSuspendUser(adminEmail, userId, {
      suspendedUntil: "2099-12-31T23:59:59.000Z",
      permanent: true,
      reason,
    });
  }

  let blockedUntil = payload?.blockedUntil || payload?.suspendedUntil || null;
  if (!blockedUntil) {
    const durationHours = Number(payload?.durationHours);
    const durationDays = Number(payload?.durationDays);
    const ms =
      Number.isFinite(durationHours) && durationHours > 0
        ? durationHours * 60 * 60 * 1000
        : Number.isFinite(durationDays) && durationDays > 0
        ? durationDays * 24 * 60 * 60 * 1000
        : 24 * 60 * 60 * 1000;
    blockedUntil = new Date(Date.now() + ms).toISOString();
  }

  return handleSuspendUser(adminEmail, userId, {
    suspendedUntil: blockedUntil,
    permanent: false,
    reason,
  });
}

export async function handleUnblockUser(adminEmail: string, userId: string, payload: any) {
  return handleSuspendUser(adminEmail, userId, {
    suspendedUntil: null,
    permanent: false,
    reason: payload?.reason || "Admin unblocked user",
  });
}

export async function handleAdAccountAction(adminEmail: string, userId: string, payload: any) {
  const { adStatus, banDays, banReason } = payload || {};
  if (!adStatus || !VALID_AD_ACCOUNT_STATUSES.has(String(adStatus))) {
    return NextResponse.json(
      { error: "Invalid adStatus. Allowed: active, temp_banned, perm_banned, deactivated." },
      { status: 400 }
    );
  }

  const { data: targetUser } = await supabaseAdmin
    .from("users")
    .select("email, username, balance, ad_account_status")
    .eq("id", userId)
    .maybeSingle();

  if (!targetUser) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }
  if (adStatus !== "active" && isAdminEmail(targetUser.email)) {
    return NextResponse.json(
      { error: "Cannot ban or deactivate an administrator account." },
      { status: 403 }
    );
  }

  let adBanUntil: string | null = null;
  if (adStatus === "temp_banned" || adStatus === "temp_blocked") {
    const parsedDays = parseInt(String(banDays ?? "7"), 10);
    if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
      return NextResponse.json({ error: "banDays must be a valid integer between 1 and 3650" }, { status: 400 });
    }
    adBanUntil = new Date(Date.now() + parsedDays * 24 * 60 * 60 * 1000).toISOString();
  } else if (adStatus === "perm_banned") {
    adBanUntil = new Date("2099-12-31T23:59:59Z").toISOString();
  }

  const { data: updatedUser, error } = await supabaseAdmin
    .from("users")
    .update({
      ad_account_status: adStatus,
      ad_ban_until: adBanUntil,
      ...(adStatus === "temp_blocked"
        ? { suspended_until: adBanUntil }
        : adStatus === "active"
        ? { suspended_until: null }
        : {}),
      ad_ban_reason: adStatus === "active" ? null : banReason || null,
      ...(adStatus === "active" ? {} : { sessions_revoked_at: new Date().toISOString() }),
      ...(adStatus === "perm_banned" ? { balance: 0 } : {}),
    })
    .eq("id", userId)
    .select("email")
    .maybeSingle();

  if (error) throw error;

  if (adStatus === "perm_banned") {
    await forfeitUserBalanceOnPermanentBan(targetUser);
  }

  if (updatedUser?.email) {
    const emailLower = String(updatedUser.email).trim().toLowerCase();
    const { invalidateCachedProfile } = await import("../utils/cache");
    await invalidateCachedProfile(emailLower).catch(() => {});

    const { redisConnection, isRedisReady } = await import("../redis");
    if (adStatus !== "active") {
      await cleanupAdvertiserActiveBiddedAds(emailLower);
    }

    if (adStatus === "perm_banned") {
      await Promise.allSettled([
        supabaseAdmin
          .from("deactivated_users")
          .upsert(
            {
              email: emailLower,
              deactivated_at: new Date().toISOString(),
              reason: "admin_perm_banned",
            },
            { onConflict: "email" }
          ),
        supabaseAdmin
          .from("addsactive")
          .update({ is_paused: true, completed_at: new Date().toISOString() })
          .eq("user_email", emailLower),
      ]);
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.set(`perm_banned:${emailLower}`, "1", "EX", 315360000),
          redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 315360000),
          redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 315360000),
        ]);
      }
    } else if (adStatus === "deactivated") {
      await Promise.allSettled([
        supabaseAdmin
          .from("deactivated_users")
          .upsert(
            {
              email: emailLower,
              deactivated_at: new Date().toISOString(),
              reason: "admin_deactivated",
            },
            { onConflict: "email" }
          ),
        supabaseAdmin
          .from("addsactive")
          .update({ is_paused: true })
          .eq("user_email", emailLower),
      ]);
      if (isRedisReady()) {
        await redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000).catch(() => {});
        await redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 2592000).catch(() => {});
      }
    } else if (adStatus === "temp_blocked") {
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 2592000),
          redisConnection.set(`user:frozen:${emailLower}`, "true", "EX", 2592000),
        ]);
      }
    } else if (adStatus === "active") {
      await supabaseAdmin
        .from("deactivated_users")
        .delete()
        .eq("email", emailLower)
        .in("reason", ["admin_perm_banned", "perm_banned", "admin_deactivated"]);
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.del(`perm_banned:${emailLower}`),
          redisConnection.del(`deactivated:${emailLower}`),
          redisConnection.del(`revoked_before:${emailLower}`),
          redisConnection.del(`user:frozen:${emailLower}`),
        ]);
      }
    }
    await invalidateAuthStatusCache(emailLower).catch(() => {});
  }

  await recordAdminAudit(
    adminEmail,
    "update_ad_account_status",
    userId,
    "user",
    banReason || null,
    { ad_account_status: targetUser.ad_account_status },
    { adStatus, adBanUntil, banReason }
  );

  return NextResponse.json({ success: true });
}

export async function handleDeactivateAccount(adminEmail: string, userId: string, payload: any) {
  const { deactivated, reason } = payload || {};
  const isDeactivated = Boolean(deactivated);

  const { data: previousUser } = await supabaseAdmin
    .from("users")
    .select("ad_account_status, email")
    .eq("id", userId)
    .maybeSingle();

  if (!previousUser) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }
  if (isDeactivated && isAdminEmail(previousUser.email)) {
    return NextResponse.json(
      { error: "Cannot deactivate an administrator account." },
      { status: 403 }
    );
  }

  const adStatus = isDeactivated ? "deactivated" : "active";
  const banReason = reason || (isDeactivated ? "Account deactivated by admin" : null);

  const { error } = await supabaseAdmin
    .from("users")
    .update({
      ad_account_status: adStatus,
      ad_ban_reason: banReason,
      ...(isDeactivated ? { sessions_revoked_at: new Date().toISOString() } : {}),
    })
    .eq("id", userId);

  if (error) throw error;

  if (previousUser?.email) {
    const emailLower = String(previousUser.email).trim().toLowerCase();
    const { invalidateCachedProfile } = await import("../utils/cache");
    await invalidateCachedProfile(emailLower).catch(() => {});

    const { redisConnection, isRedisReady } = await import("../redis");
    if (isDeactivated) {
      await Promise.allSettled([
        supabaseAdmin
          .from("deactivated_users")
          .upsert(
            {
              email: emailLower,
              deactivated_at: new Date().toISOString(),
              reason: "admin_deactivated",
            },
            { onConflict: "email" }
          ),
        supabaseAdmin
          .from("addsactive")
          .update({ is_paused: true })
          .eq("user_email", emailLower),
        cleanupAdvertiserActiveBiddedAds(emailLower),
      ]);
      if (isRedisReady()) {
        await redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000).catch(() => {});
        await redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 2592000).catch(() => {});
      }
    } else {
      await supabaseAdmin
        .from("deactivated_users")
        .delete()
        .eq("email", emailLower)
        .not("reason", "in", '("admin_perm_banned","perm_banned")');
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.del(`deactivated:${emailLower}`),
          redisConnection.del(`revoked_before:${emailLower}`),
          redisConnection.del(`user:frozen:${emailLower}`),
        ]);
      }
    }
    await invalidateAuthStatusCache(emailLower).catch(() => {});
  }

  await recordAdminAudit(
    adminEmail,
    isDeactivated ? "deactivate_account" : "reactivate_account",
    userId,
    "user",
    banReason,
    previousUser,
    { ad_account_status: adStatus }
  );

  return NextResponse.json({ success: true, deactivated: isDeactivated });
}
