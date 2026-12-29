import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import { invalidateAdminRbacCache, isProtectedAdminAccount } from "../security/adminRbac";
import { invalidateAuthStatusCache } from "../authHelper";
import {
  markTombstoneRejoined,
  recordDeactivatedTombstonePreservingReason,
} from "../security/deactivatedTombstone";
import { recordAdminAudit } from "./adminAudit";

const VALID_AD_ACCOUNT_STATUSES = new Set([
  "active",
  "temp_banned",
  "temp_blocked",
  "perm_banned",
  "deactivated",
]);

const PERM_BAN_UNTIL_ISO = "2099-12-31T23:59:59.000Z";

interface ForfeitureUnblockSummary {
  forfeitureStatus: "NONE" | "PENDING" | "RESOLVED" | "REVERSED" | "UNKNOWN";
  forfeitedPendingAmount: number;
  forfeitedResolvedAmount: number;
  forfeitureIds: string[];
  balanceRestored: false;
  warning: string | null;
}

/**
 * Inspects preserved `forfeited_balances` records when unblocking a previously
 * `perm_banned` user. Never mutates `forfeited_balances` or silently restores
 * forfeited wallet balances.
 */
async function readForfeitureStateOnUnblock(
  emailLower: string
): Promise<ForfeitureUnblockSummary> {
  const empty: ForfeitureUnblockSummary = {
    forfeitureStatus: "NONE",
    forfeitedPendingAmount: 0,
    forfeitedResolvedAmount: 0,
    forfeitureIds: [],
    balanceRestored: false,
    warning: null,
  };
  if (!emailLower) return empty;

  try {
    const { data, error } = await supabaseAdmin
      .from("forfeited_balances")
      .select("id, amount, status")
      .eq("user_email", emailLower)
      .order("created_at", { ascending: false })
      .limit(200);

    if (error) {
      console.warn(
        "⚠️ Could not inspect forfeited_balances during unblock of perm_banned user:",
        error.message || error
      );
      return {
        ...empty,
        forfeitureStatus: "UNKNOWN",
        warning:
          "Account unblocked, but prior forfeiture status could not be verified. Balance was NOT automatically restored; review forfeited_balances before making any restoration commitment.",
      };
    }

    const rows = Array.isArray(data) ? data : [];
    if (rows.length === 0) return empty;
    const isTruncated = rows.length >= 200;
    const truncationNote = isTruncated
      ? " (Note: showing latest 200 forfeiture records; review forfeited_balances for full total.)"
      : "";

    let pendingAmount = 0;
    let resolvedAmount = 0;
    let hasReversed = false;
    const ids: string[] = [];

    for (const row of rows) {
      const st = String((row as any)?.status || "").toUpperCase();
      const amt = Number((row as any)?.amount || 0);
      if ((row as any)?.id) ids.push(String((row as any).id));
      if (st === "PENDING" && Number.isFinite(amt) && amt > 0) pendingAmount += amt;
      else if (st === "RESOLVED" && Number.isFinite(amt) && amt > 0) resolvedAmount += amt;
      else if (st === "REVERSED") hasReversed = true;
    }

    pendingAmount = Math.round(pendingAmount * 100) / 100;
    resolvedAmount = Math.round(resolvedAmount * 100) / 100;

    if (resolvedAmount > 0) {
      const extraPending =
        pendingAmount > 0 ? ` and ₦${pendingAmount.toFixed(2)} PENDING` : "";
      return {
        forfeitureStatus: "RESOLVED",
        forfeitedPendingAmount: pendingAmount,
        forfeitedResolvedAmount: resolvedAmount,
        forfeitureIds: ids,
        balanceRestored: false,
        warning: `Account unblocked, but forfeited balance (₦${resolvedAmount.toFixed(2)} RESOLVED${extraPending}) was NOT automatically restored. Forfeiture audit records remain preserved; funds remain forfeited unless explicitly restored via dual-auth reconciliation.${truncationNote}`,
      };
    }

    if (pendingAmount > 0) {
      return {
        forfeitureStatus: "PENDING",
        forfeitedPendingAmount: pendingAmount,
        forfeitedResolvedAmount: 0,
        forfeitureIds: ids,
        balanceRestored: false,
        warning: `Account unblocked, but forfeited balance (₦${pendingAmount.toFixed(2)} PENDING) was NOT automatically restored. Forfeiture audit records remain preserved unless explicitly resolved/restored via reconciliation.${truncationNote}`,
      };
    }

    if (hasReversed) {
      return {
        forfeitureStatus: "REVERSED",
        forfeitedPendingAmount: 0,
        forfeitedResolvedAmount: 0,
        forfeitureIds: ids,
        balanceRestored: false,
        warning: null,
      };
    }

    return empty;
  } catch (err) {
    console.warn("⚠️ Exception inspecting forfeited_balances on unblock:", err);
    return {
      ...empty,
      forfeitureStatus: "UNKNOWN",
      warning:
        "Account unblocked, but prior forfeiture status could not be verified. Balance was NOT automatically restored; review forfeited_balances before making any restoration commitment.",
    };
  }
}

interface PermBanRpcResult {
  success?: boolean;
  code?: string;
  error?: string;
  already_perm_banned?: boolean;
  already_processed?: boolean;
  forfeited?: boolean;
  forfeited_amount?: number;
  forfeiture_id?: string | null;
  reference?: string | null;
  email?: string;
  previous_status?: string;
  previous_balance?: number;
  status?: string;
}

export async function executeAtomicPermBan(params: {
  adminEmail: string;
  userId: string;
  reason: string | null;
  suspendedUntil?: string | null;
  adBanUntil?: string | null;
  idempotencyKey?: string | null;
}): Promise<{ ok: true; data: PermBanRpcResult } | { ok: false; response: NextResponse }> {
  const cleanIdemKey =
    typeof params.idempotencyKey === "string" && params.idempotencyKey.trim()
      ? params.idempotencyKey.trim().slice(0, 128)
      : null;

  const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc("perm_ban_user_atomic", {
    p_admin_email: String(params.adminEmail || "").toLowerCase().trim(),
    p_user_id: params.userId,
    p_reason: params.reason,
    p_suspended_until: params.suspendedUntil || PERM_BAN_UNTIL_ISO,
    p_ad_ban_until: params.adBanUntil || PERM_BAN_UNTIL_ISO,
    ...(cleanIdemKey ? { p_idempotency_key: cleanIdemKey } : {}),
  });

  if (rpcErr) {
    const pgCode = String((rpcErr as { code?: string }).code || "");
    if (pgCode === "22P02") {
      return {
        ok: false,
        response: NextResponse.json(
          {
            error: "Invalid target user ID format.",
            code: "INVALID_USER_ID",
          },
          { status: 400 }
        ),
      };
    }
    console.error("❌ perm_ban_user_atomic RPC error (fail-closed):", rpcErr.message || rpcErr);
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            "Atomic permanent-ban forfeiture RPC failed or is unavailable; account status and balance were NOT modified.",
        },
        { status: 503 }
      ),
    };
  }

  const payload = (rpcRes && typeof rpcRes === "object" ? rpcRes : null) as PermBanRpcResult | null;
  if (!payload || payload.success !== true) {
    const code = String(payload?.code || "");
    const status =
      code === "USER_NOT_FOUND"
        ? 404
        : code === "ADMIN_PROTECTED"
        ? 403
        : code === "LOCK_TIMEOUT" || code === "IDEMPOTENCY_CONFLICT"
        ? 409
        : code === "INVALID_EMAIL" || code === "INVALID_USER_ID" || code === "INVALID_ADMIN_EMAIL"
        ? 400
        : 503;
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            payload?.error ||
            "Atomic permanent-ban forfeiture failed; account status and balance were NOT modified.",
          ...(code ? { code } : {}),
        },
        { status }
      ),
    };
  }

  return { ok: true, data: payload };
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
        redisConnection.incr("admin:campaigns:version"),
      ]);
    }
  } catch {}
}

/**
 * Closes active `user_sessions` rows, revokes Wallet unlock tokens, and marks active device
 * hashes revoked in Redis — matching `app/api/admin/security-signals/route.ts`.
 */
async function revokeSessionsAndUnlockTokens(
  emailLower: string,
  revokedAtMs: number = Date.now()
): Promise<void> {
  const revokedAtIso = new Date(revokedAtMs).toISOString();
  let activeDeviceHashes: string[] = [];

  try {
    const q: any = supabaseAdmin
      .from("user_sessions")
      .select("device_id_hash")
      .eq("user_email", emailLower);
    const activeQ = typeof q?.is === "function" ? q.is("revoked_at", null) : q;
    const limitedQ = typeof activeQ?.limit === "function" ? activeQ.limit(100) : activeQ;
    const { data: activeSess } = await limitedQ;
    if (Array.isArray(activeSess)) {
      activeDeviceHashes = activeSess
        .map((r: any) => String(r?.device_id_hash || "").trim())
        .filter(Boolean);
    }
  } catch {
    // Safe before user_sessions migration deploys
  }

  try {
    const upd: any = supabaseAdmin
      .from("user_sessions")
      .update({ revoked_at: revokedAtIso, end_reason: "revoked" })
      .eq("user_email", emailLower);
    const res = await (typeof upd?.is === "function" ? upd.is("revoked_at", null) : upd);
    if (res?.error) {
      const code = String(res.error.code || "");
      if (code !== "42P01" && code !== "PGRST205") {
        console.warn("⚠️ Failed to close user_sessions on admin ban/deactivate:", res.error.message || res.error);
      }
    }
  } catch {
    // Safe before user_sessions migration deploys
  }

  try {
    const { revokeWalletUnlockTokens } = await import("../security/walletPinHelper");
    await revokeWalletUnlockTokens(emailLower, revokedAtMs).catch(() => {});
  } catch {}

  if (activeDeviceHashes.length > 0) {
    try {
      const { markDevicesRevokedInRedis } = await import("../security/deviceSessions");
      await markDevicesRevokedInRedis(emailLower, activeDeviceHashes, revokedAtMs).catch(() => {});
    } catch {}
  }
}

export async function handleSuspendUser(
  adminEmail: string,
  userId: string,
  payload: any,
  req?: NextRequest
) {
  const { suspendedUntil, reason, permanent } = payload || {};

  const { data: targetUser } = await supabaseAdmin
    .from("users")
    .select("email, username, balance, suspended_until, ad_account_status, ad_ban_reason")
    .eq("id", userId)
    .maybeSingle();

  if (!targetUser) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }
  if (await isProtectedAdminAccount(targetUser.email)) {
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

  let permBanResult: PermBanRpcResult | null = null;
  let forfeitureUnblock: ForfeitureUnblockSummary | null = null;

  const prevStatusNorm = String(targetUser.ad_account_status || "").toLowerCase().trim();
  const wasPermBanned = prevStatusNorm === "perm_banned" || prevStatusNorm === "banned";

  if (!isPermanentBlock && !isUnblock && wasPermBanned) {
    return NextResponse.json(
      {
        error:
          "Account is permanently banned. Use explicit unblock/active action first so preserved forfeiture records are reviewed.",
      },
      { status: 409 }
    );
  }

  if (isPermanentBlock) {
    const atomicRes = await executeAtomicPermBan({
      adminEmail,
      userId,
      reason: cleanReason,
      suspendedUntil: PERM_BAN_UNTIL_ISO,
      adBanUntil: PERM_BAN_UNTIL_ISO,
      idempotencyKey: payload?.idempotencyKey,
    });
    if (!atomicRes.ok) {
      return atomicRes.response;
    }
    permBanResult = atomicRes.data;
  } else {
    const { error } = await supabaseAdmin
      .from("users")
      .update({
        suspended_until: normalizedUntil,
        ad_account_status: nextStatus,
        ad_ban_reason: isUnblock ? null : cleanReason,
        ...(isUnblock ? { ad_ban_until: null } : { sessions_revoked_at: new Date().toISOString() }),
      })
      .eq("id", userId);

    if (error) throw error;
  }

  let tombstoneUnblockWarning: string | null = null;
  if (targetUser.email) {
    const emailLower = String(targetUser.email).toLowerCase().trim();
    const { invalidateCachedProfile } = await import("../utils/cache");
    const { redisConnection, isRedisReady } = await import("../redis");

    if (isPermanentBlock) {
      const revokedAtMs = Date.now();
      await Promise.allSettled([
        supabaseAdmin
          .from("addsactive")
          .update({ is_paused: true, completed_at: new Date(revokedAtMs).toISOString() })
          .eq("user_email", emailLower),
        cleanupAdvertiserActiveBiddedAds(emailLower),
        revokeSessionsAndUnlockTokens(emailLower, revokedAtMs),
      ]);
      await import("../ads/savedAudienceServer")
        .then((m) => m.invalidateActiveRetargetAdvertisersCache?.())
        .catch(() => {});
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.set(`perm_banned:${emailLower}`, "1", "EX", 315360000),
          redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 315360000),
          typeof (redisConnection as any).sadd === "function"
            ? (redisConnection as any).sadd("deactivated:users", emailLower)
            : Promise.resolve(),
          redisConnection.set(`revoked_before:${emailLower}`, String(revokedAtMs), "EX", 315360000),
        ]);
      }
    } else if (isUnblock) {
      if (wasPermBanned) {
        forfeitureUnblock = await readForfeitureStateOnUnblock(emailLower);
        const rpcUnblockRes = await Promise.resolve(
          supabaseAdmin.rpc("unblock_perm_ban_tombstone", {
            p_email: emailLower,
          })
        ).catch((err: unknown) => ({ error: err }));
        const rpcUnblockErr = (rpcUnblockRes as { error?: any } | null | undefined)?.error;
        if (rpcUnblockErr) {
          tombstoneUnblockWarning =
            "Permanent-ban tombstone could not be updated (check migration 20261227150000); user will remain blocked until unblock_perm_ban_tombstone succeeds.";
          console.warn(
            "⚠️ unblock_perm_ban_tombstone RPC failed on unblock (preserving AML tombstone; check migration 20261227150000):",
            rpcUnblockErr.message || rpcUnblockErr
          );
        }
      } else {
        const markRes = await markTombstoneRejoined(supabaseAdmin, emailLower);
        if (!markRes.ok && !markRes.permanentlyBanned) {
          console.warn(
            "⚠️ Failed to mark deactivated_users tombstone rejoined on unblock:",
            markRes.error
          );
        }
      }
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.del(`perm_banned:${emailLower}`),
          redisConnection.del(`deactivated:${emailLower}`),
          typeof (redisConnection as any).srem === "function"
            ? (redisConnection as any).srem("deactivated:users", emailLower)
            : Promise.resolve(),
          redisConnection.del(`revoked_before:${emailLower}`),
          redisConnection.del(`user:frozen:${emailLower}`),
        ]);
      }
    } else {
      const revokedAtMs = Date.now();
      await Promise.allSettled([
        cleanupAdvertiserActiveBiddedAds(emailLower),
        revokeSessionsAndUnlockTokens(emailLower, revokedAtMs),
      ]);
      if (isRedisReady()) {
        const ttlSecs = Math.max(
          60,
          Math.ceil((Date.parse(normalizedUntil!) - revokedAtMs) / 1000)
        );
        const clampedTtl = Math.min(ttlSecs, 31536000);
        await Promise.allSettled([
          redisConnection.set(`revoked_before:${emailLower}`, String(revokedAtMs), "EX", clampedTtl),
          redisConnection.set(`user:frozen:${emailLower}`, "true", "EX", clampedTtl),
        ]);
      }
    }

    await invalidateAuthStatusCache(emailLower).catch(() => {});
    await invalidateCachedProfile(emailLower).catch(() => {});
    await invalidateAdminRbacCache(emailLower).catch(() => {});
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
      suspended_until: isPermanentBlock ? PERM_BAN_UNTIL_ISO : normalizedUntil,
      ad_account_status: nextStatus,
      reason: cleanReason,
      ...(permBanResult
        ? {
            already_perm_banned: Boolean(permBanResult.already_perm_banned),
            forfeited: Boolean(permBanResult.forfeited),
            forfeited_amount: Number(permBanResult.forfeited_amount || 0),
            forfeiture_id: permBanResult.forfeiture_id || null,
            reference: permBanResult.reference || null,
          }
        : {}),
      ...(forfeitureUnblock
        ? {
            forfeiture_status: forfeitureUnblock.forfeitureStatus,
            forfeited_balance_restored: false,
            forfeited_pending_amount: forfeitureUnblock.forfeitedPendingAmount,
            forfeited_resolved_amount: forfeitureUnblock.forfeitedResolvedAmount,
            forfeiture_ids: forfeitureUnblock.forfeitureIds,
          }
        : {}),
    },
    req
  );

  return NextResponse.json({
    success: true,
    status: nextStatus,
    blockedUntil: isPermanentBlock ? null : normalizedUntil,
    ...(permBanResult
      ? {
          alreadyPermBanned: Boolean(permBanResult.already_perm_banned),
          forfeited: Boolean(permBanResult.forfeited),
          forfeitedAmount: Number(permBanResult.forfeited_amount || 0),
          forfeitureId: permBanResult.forfeiture_id || null,
          reference: permBanResult.reference || null,
        }
      : {}),
    ...(forfeitureUnblock
      ? {
          forfeitureStatus: forfeitureUnblock.forfeitureStatus,
          balanceRestored: false,
          forfeitedPendingAmount: forfeitureUnblock.forfeitedPendingAmount,
          forfeitedResolvedAmount: forfeitureUnblock.forfeitedResolvedAmount,
          ...(forfeitureUnblock.warning || tombstoneUnblockWarning
            ? {
                warning: [forfeitureUnblock.warning, tombstoneUnblockWarning]
                  .filter(Boolean)
                  .join(" "),
              }
            : {}),
        }
      : tombstoneUnblockWarning
      ? { warning: tombstoneUnblockWarning }
      : {}),
  });
}

export async function handleBlockUser(
  adminEmail: string,
  userId: string,
  payload: any,
  req?: NextRequest
) {
  const mode = String(payload?.mode || "temporary").toLowerCase().trim();
  const reason = typeof payload?.reason === "string" ? payload.reason.trim() : "";

  if (mode === "unblock") {
    return handleSuspendUser(adminEmail, userId, { suspendedUntil: null, permanent: false, reason }, req);
  }
  if (mode === "permanent") {
    return handleSuspendUser(
      adminEmail,
      userId,
      {
        suspendedUntil: PERM_BAN_UNTIL_ISO,
        permanent: true,
        reason,
        ...(payload?.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
      },
      req
    );
  }

  if (mode !== "temporary") {
    return NextResponse.json(
      { error: "Invalid mode. Allowed: temporary, permanent, unblock." },
      { status: 400 }
    );
  }

  const MAX_TEMP_BLOCK_MS = 40 * 365 * 24 * 60 * 60 * 1000;
  let blockedUntil = payload?.blockedUntil || payload?.suspendedUntil || null;
  if (blockedUntil !== null && blockedUntil !== undefined && blockedUntil !== "") {
    const parsedMs = Date.parse(String(blockedUntil));
    if (Number.isNaN(parsedMs)) {
      return NextResponse.json({ error: "Invalid blockedUntil timestamp" }, { status: 400 });
    }
    const deltaMs = parsedMs - Date.now();
    if (deltaMs <= 0) {
      return NextResponse.json(
        { error: "Temporary block expiration must be in the future." },
        { status: 400 }
      );
    }
    if (deltaMs >= MAX_TEMP_BLOCK_MS) {
      return NextResponse.json(
        { error: "Temporary block duration must be less than 40 years. Use mode 'permanent' for permanent bans." },
        { status: 400 }
      );
    }
    blockedUntil = new Date(parsedMs).toISOString();
  } else {
    const hasDurationHours =
      payload?.durationHours !== undefined && payload?.durationHours !== null && payload?.durationHours !== "";
    const hasDurationDays =
      payload?.durationDays !== undefined && payload?.durationDays !== null && payload?.durationDays !== "";
    let ms = 24 * 60 * 60 * 1000;
    if (hasDurationHours) {
      const durationHours = Number(payload.durationHours);
      if (!Number.isFinite(durationHours) || durationHours <= 0) {
        return NextResponse.json({ error: "durationHours must be a positive finite number." }, { status: 400 });
      }
      ms = durationHours * 60 * 60 * 1000;
    } else if (hasDurationDays) {
      const durationDays = Number(payload.durationDays);
      if (!Number.isFinite(durationDays) || durationDays <= 0) {
        return NextResponse.json({ error: "durationDays must be a positive finite number." }, { status: 400 });
      }
      ms = durationDays * 24 * 60 * 60 * 1000;
    }
    if (!Number.isFinite(ms) || ms >= MAX_TEMP_BLOCK_MS) {
      return NextResponse.json(
        { error: "Temporary block duration must be less than 40 years. Use mode 'permanent' for permanent bans." },
        { status: 400 }
      );
    }
    blockedUntil = new Date(Date.now() + ms).toISOString();
  }

  return handleSuspendUser(
    adminEmail,
    userId,
    {
      suspendedUntil: blockedUntil,
      permanent: false,
      reason,
    },
    req
  );
}

export async function handleUnblockUser(
  adminEmail: string,
  userId: string,
  payload: any,
  req?: NextRequest
) {
  return handleSuspendUser(
    adminEmail,
    userId,
    {
      suspendedUntil: null,
      permanent: false,
      reason: payload?.reason || "Admin unblocked user",
    },
    req
  );
}

export async function handleAdAccountAction(
  adminEmail: string,
  userId: string,
  payload: any,
  req?: NextRequest
) {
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
  if (adStatus !== "active" && (await isProtectedAdminAccount(targetUser.email))) {
    return NextResponse.json(
      { error: "Cannot ban or deactivate an administrator account." },
      { status: 403 }
    );
  }

  const cleanReason =
    typeof banReason === "string" && banReason.trim() ? banReason.trim().slice(0, 500) : null;

  let adBanUntil: string | null = null;
  if (adStatus === "temp_banned" || adStatus === "temp_blocked") {
    const parsedDays = parseInt(String(banDays ?? "7"), 10);
    if (!Number.isFinite(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
      return NextResponse.json({ error: "banDays must be a valid integer between 1 and 3650" }, { status: 400 });
    }
    adBanUntil = new Date(Date.now() + parsedDays * 24 * 60 * 60 * 1000).toISOString();
  } else if (adStatus === "perm_banned") {
    adBanUntil = PERM_BAN_UNTIL_ISO;
  }

  let permBanResult: PermBanRpcResult | null = null;
  let forfeitureUnblock: ForfeitureUnblockSummary | null = null;
  let resolvedEmail: string | null = targetUser.email ? String(targetUser.email) : null;

  const prevAdStatusNorm = String(targetUser.ad_account_status || "").toLowerCase().trim();
  const wasAdPermBanned = prevAdStatusNorm === "perm_banned" || prevAdStatusNorm === "banned";

  if (
    adStatus !== "perm_banned" &&
    adStatus !== "active" &&
    wasAdPermBanned
  ) {
    return NextResponse.json(
      {
        error:
          "Account is permanently banned. Use explicit active/unblock action first so preserved forfeiture records are reviewed.",
      },
      { status: 409 }
    );
  }

  if (adStatus === "perm_banned") {
    const atomicRes = await executeAtomicPermBan({
      adminEmail,
      userId,
      reason: cleanReason,
      suspendedUntil: PERM_BAN_UNTIL_ISO,
      adBanUntil: PERM_BAN_UNTIL_ISO,
      idempotencyKey: payload?.idempotencyKey,
    });
    if (!atomicRes.ok) {
      return atomicRes.response;
    }
    permBanResult = atomicRes.data;
    if (permBanResult.email) {
      resolvedEmail = permBanResult.email;
    }
  } else {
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
        ad_ban_reason: adStatus === "active" ? null : cleanReason,
        ...(adStatus === "active" ? {} : { sessions_revoked_at: new Date().toISOString() }),
      })
      .eq("id", userId)
      .select("email")
      .maybeSingle();

    if (error) throw error;
    if (updatedUser?.email) {
      resolvedEmail = String(updatedUser.email);
    }
  }

  let adTombstoneUnblockWarning: string | null = null;
  if (resolvedEmail) {
    const emailLower = resolvedEmail.trim().toLowerCase();
    const { invalidateCachedProfile } = await import("../utils/cache");
    await invalidateCachedProfile(emailLower).catch(() => {});

    const { redisConnection, isRedisReady } = await import("../redis");
    const revokedAtMs = Date.now();
    if (adStatus !== "active") {
      await Promise.allSettled([
        cleanupAdvertiserActiveBiddedAds(emailLower),
        revokeSessionsAndUnlockTokens(emailLower, revokedAtMs),
      ]);
    }

    if (adStatus === "perm_banned") {
      await Promise.allSettled([
        supabaseAdmin
          .from("addsactive")
          .update({ is_paused: true, completed_at: new Date(revokedAtMs).toISOString() })
          .eq("user_email", emailLower),
      ]);
      await import("../ads/savedAudienceServer")
        .then((m) => m.invalidateActiveRetargetAdvertisersCache?.())
        .catch(() => {});
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.set(`perm_banned:${emailLower}`, "1", "EX", 315360000),
          redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 315360000),
          typeof (redisConnection as any).sadd === "function"
            ? (redisConnection as any).sadd("deactivated:users", emailLower)
            : Promise.resolve(),
          redisConnection.set(`revoked_before:${emailLower}`, String(revokedAtMs), "EX", 315360000),
        ]);
      }
    } else if (adStatus === "deactivated") {
      await Promise.allSettled([
        recordDeactivatedTombstonePreservingReason(supabaseAdmin, {
          email: emailLower,
          reason: "admin_deactivated",
        }),
        supabaseAdmin
          .from("addsactive")
          .update({ is_paused: true })
          .eq("user_email", emailLower),
      ]);
      await import("../ads/savedAudienceServer")
        .then((m) => m.invalidateActiveRetargetAdvertisersCache?.())
        .catch(() => {});
      if (isRedisReady()) {
        await redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000).catch(() => {});
        if (typeof (redisConnection as any).sadd === "function") {
          await (redisConnection as any).sadd("deactivated:users", emailLower).catch(() => {});
        }
        await redisConnection.set(`revoked_before:${emailLower}`, String(revokedAtMs), "EX", 2592000).catch(() => {});
      }
    } else if (adStatus === "temp_blocked") {
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.set(`revoked_before:${emailLower}`, String(revokedAtMs), "EX", 2592000),
          redisConnection.set(`user:frozen:${emailLower}`, "true", "EX", 2592000),
        ]);
      }
    } else if (adStatus === "active") {
      if (wasAdPermBanned) {
        forfeitureUnblock = await readForfeitureStateOnUnblock(emailLower);
        const rpcUnblockRes = await Promise.resolve(
          supabaseAdmin.rpc("unblock_perm_ban_tombstone", {
            p_email: emailLower,
          })
        ).catch((err: unknown) => ({ error: err }));
        const rpcUnblockErr = (rpcUnblockRes as { error?: any } | null | undefined)?.error;
        if (rpcUnblockErr) {
          adTombstoneUnblockWarning =
            "Permanent-ban tombstone could not be updated (check migration 20261227150000); user will remain blocked until unblock_perm_ban_tombstone succeeds.";
          console.warn(
            "⚠️ unblock_perm_ban_tombstone RPC failed on unblock (preserving AML tombstone; check migration 20261227150000):",
            rpcUnblockErr.message || rpcUnblockErr
          );
        }
      } else {
        const markRes = await markTombstoneRejoined(supabaseAdmin, emailLower);
        if (!markRes.ok && !markRes.permanentlyBanned) {
          console.warn(
            "⚠️ Failed to mark deactivated_users tombstone rejoined on unblock:",
            markRes.error
          );
        }
      }
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.del(`perm_banned:${emailLower}`),
          redisConnection.del(`deactivated:${emailLower}`),
          typeof (redisConnection as any).srem === "function"
            ? (redisConnection as any).srem("deactivated:users", emailLower)
            : Promise.resolve(),
          redisConnection.del(`revoked_before:${emailLower}`),
          redisConnection.del(`user:frozen:${emailLower}`),
        ]);
      }
    }
    await invalidateAuthStatusCache(emailLower).catch(() => {});
    await invalidateAdminRbacCache(emailLower).catch(() => {});
  }

  await recordAdminAudit(
    adminEmail,
    "update_ad_account_status",
    userId,
    "user",
    cleanReason,
    { ad_account_status: targetUser.ad_account_status },
    {
      adStatus,
      adBanUntil,
      banReason: cleanReason,
      ...(permBanResult
        ? {
            already_perm_banned: Boolean(permBanResult.already_perm_banned),
            forfeited: Boolean(permBanResult.forfeited),
            forfeited_amount: Number(permBanResult.forfeited_amount || 0),
            forfeiture_id: permBanResult.forfeiture_id || null,
            reference: permBanResult.reference || null,
          }
        : {}),
      ...(forfeitureUnblock
        ? {
            forfeiture_status: forfeitureUnblock.forfeitureStatus,
            forfeited_balance_restored: false,
            forfeited_pending_amount: forfeitureUnblock.forfeitedPendingAmount,
            forfeited_resolved_amount: forfeitureUnblock.forfeitedResolvedAmount,
            forfeiture_ids: forfeitureUnblock.forfeitureIds,
          }
        : {}),
    },
    req
  );

  return NextResponse.json({
    success: true,
    ...(permBanResult
      ? {
          alreadyPermBanned: Boolean(permBanResult.already_perm_banned),
          forfeited: Boolean(permBanResult.forfeited),
          forfeitedAmount: Number(permBanResult.forfeited_amount || 0),
          forfeitureId: permBanResult.forfeiture_id || null,
          reference: permBanResult.reference || null,
        }
      : {}),
    ...(forfeitureUnblock
      ? {
          forfeitureStatus: forfeitureUnblock.forfeitureStatus,
          balanceRestored: false,
          forfeitedPendingAmount: forfeitureUnblock.forfeitedPendingAmount,
          forfeitedResolvedAmount: forfeitureUnblock.forfeitedResolvedAmount,
          ...(forfeitureUnblock.warning || adTombstoneUnblockWarning
            ? {
                warning: [forfeitureUnblock.warning, adTombstoneUnblockWarning]
                  .filter(Boolean)
                  .join(" "),
              }
            : {}),
        }
      : adTombstoneUnblockWarning
      ? { warning: adTombstoneUnblockWarning }
      : {}),
  });
}

export async function handleDeactivateAccount(
  adminEmail: string,
  userId: string,
  payload: any,
  req?: NextRequest
) {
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
  if (isDeactivated && (await isProtectedAdminAccount(previousUser.email))) {
    return NextResponse.json(
      { error: "Cannot deactivate an administrator account." },
      { status: 403 }
    );
  }
  const prevDeactStatusNorm = String(previousUser.ad_account_status || "").toLowerCase().trim();
  if (!isDeactivated && (prevDeactStatusNorm === "perm_banned" || prevDeactStatusNorm === "banned")) {
    return NextResponse.json(
      {
        error:
          "Account is permanently banned. Use explicit unblock_user or ad_account_action(active) so preserved forfeiture records are reviewed.",
      },
      { status: 409 }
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
      const revokedAtMs = Date.now();
      await Promise.allSettled([
        recordDeactivatedTombstonePreservingReason(supabaseAdmin, {
          email: emailLower,
          reason: "admin_deactivated",
        }),
        supabaseAdmin
          .from("addsactive")
          .update({ is_paused: true })
          .eq("user_email", emailLower),
        cleanupAdvertiserActiveBiddedAds(emailLower),
        revokeSessionsAndUnlockTokens(emailLower, revokedAtMs),
      ]);
      await import("../ads/savedAudienceServer")
        .then((m) => m.invalidateActiveRetargetAdvertisersCache?.())
        .catch(() => {});
      if (isRedisReady()) {
        await redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000).catch(() => {});
        if (typeof (redisConnection as any).sadd === "function") {
          await (redisConnection as any).sadd("deactivated:users", emailLower).catch(() => {});
        }
        await redisConnection.set(`revoked_before:${emailLower}`, String(revokedAtMs), "EX", 2592000).catch(() => {});
      }
    } else {
      const markRes = await markTombstoneRejoined(supabaseAdmin, emailLower);
      if (!markRes.ok && !markRes.permanentlyBanned) {
        console.warn(
          "⚠️ Failed to mark deactivated_users tombstone rejoined on reactivate:",
          markRes.error
        );
      }
      if (isRedisReady()) {
        await Promise.allSettled([
          redisConnection.del(`deactivated:${emailLower}`),
          typeof (redisConnection as any).srem === "function"
            ? (redisConnection as any).srem("deactivated:users", emailLower)
            : Promise.resolve(),
          redisConnection.del(`revoked_before:${emailLower}`),
          redisConnection.del(`user:frozen:${emailLower}`),
        ]);
      }
    }
    await invalidateAuthStatusCache(emailLower).catch(() => {});
    await invalidateAdminRbacCache(emailLower).catch(() => {});
  }

  await recordAdminAudit(
    adminEmail,
    isDeactivated ? "deactivate_account" : "reactivate_account",
    userId,
    "user",
    banReason,
    previousUser,
    { ad_account_status: adStatus },
    req
  );

  return NextResponse.json({ success: true, deactivated: isDeactivated });
}
