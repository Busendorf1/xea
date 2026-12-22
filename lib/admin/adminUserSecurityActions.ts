import { NextResponse } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import { isAdminEmail } from "../adminHelper";
import { invalidateAuthStatusCache } from "../authHelper";
import { invalidateUserNotificationCaches } from "../notifications/notificationCache";
import { recordAdminAudit } from "./adminAudit";

export {
  handleSuspendUser,
  handleBlockUser,
  handleUnblockUser,
  handleAdAccountAction,
  handleDeactivateAccount,
} from "./adminUserBanActions";

export async function handleAdjustUserBalance(adminEmail: string, userId: string, payload: any) {
  const { newBalance, delta, reason } = payload || {};
  const hasDelta = delta !== undefined && delta !== null && delta !== "";
  const parsedDelta = hasDelta ? Number(delta) : NaN;
  const parsedNewBalanceInput =
    newBalance !== undefined && newBalance !== null && newBalance !== "" ? Number(newBalance) : NaN;

  if (hasDelta && (!Number.isFinite(parsedDelta) || parsedDelta === 0)) {
    return NextResponse.json({ error: "Invalid balance delta amount" }, { status: 400 });
  }
  if (!hasDelta && (!Number.isFinite(parsedNewBalanceInput) || parsedNewBalanceInput < 0)) {
    return NextResponse.json({ error: "Invalid balance amount" }, { status: 400 });
  }

  const { data: previousUser } = await supabaseAdmin
    .from("users")
    .select("balance, email")
    .eq("id", userId)
    .maybeSingle();

  if (!previousUser) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }

  const prevBalance = Number(previousUser.balance || 0);
  const effectiveNewBalance = hasDelta
    ? Math.max(0, Math.round((prevBalance + parsedDelta) * 100) / 100)
    : Math.round(parsedNewBalanceInput * 100) / 100;
  const deltaAmount = Math.abs(Math.round((effectiveNewBalance - prevBalance) * 100) / 100);
  const signedDelta = hasDelta ? parsedDelta : Math.round((effectiveNewBalance - prevBalance) * 100) / 100;

  const {
    checkAdminVelocityLimit,
    requiresDualApproval,
    createPendingAdminRequest,
  } = await import("../security/adminGuard");

  const velocityCheck = await checkAdminVelocityLimit(adminEmail, deltaAmount);
  if (!velocityCheck.allowed) {
    return NextResponse.json({ error: velocityCheck.reason }, { status: 403 });
  }

  if (requiresDualApproval(deltaAmount)) {
    const pendingReq = await createPendingAdminRequest({
      actionType: "balance_adjustment",
      requestedBy: adminEmail,
      targetIdentifier: previousUser.email || userId,
      amountNaira: deltaAmount,
      payload: {
        userId,
        userEmail: previousUser.email,
        previousBalance: prevBalance,
        previous_balance: prevBalance,
        newBalance: effectiveNewBalance,
        new_balance: effectiveNewBalance,
        ...(hasDelta ? { delta: signedDelta } : {}),
      },
      reason: reason || "Manual administrative balance adjustment",
    });

    return NextResponse.json(
      {
        success: true,
        requiresDualApproval: true,
        requestId: pendingReq.id,
        message: `Balance adjustment of ₦${deltaAmount.toLocaleString("en-NG")} exceeds ₦50,000 threshold and has been queued for dual-admin approval.`,
      },
      { status: 202 }
    );
  }

  let finalPrevBalance = prevBalance;
  let finalNewBalance = effectiveNewBalance;
  let finalAppliedDelta = signedDelta;

  const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc("adjust_user_balance_atomic", {
    p_user_id: userId,
    p_delta: hasDelta ? signedDelta : null,
    p_new_balance: hasDelta ? null : effectiveNewBalance,
  });

  const rpcPayload = rpcRes as Record<string, any> | null;
  if (!rpcErr && rpcPayload?.success) {
    finalPrevBalance = Number(rpcPayload.previous_balance ?? prevBalance);
    finalNewBalance = Number(rpcPayload.new_balance ?? effectiveNewBalance);
    finalAppliedDelta = Number(rpcPayload.delta ?? signedDelta);
  } else if (!rpcErr && rpcPayload && rpcPayload.success === false) {
    return NextResponse.json(
      { error: String(rpcPayload.error || "Balance adjustment failed") },
      { status: 400 }
    );
  } else if (
    rpcErr &&
    !String(rpcErr.message || "").includes("does not exist") &&
    !String(rpcErr.message || "").includes("could not find function")
  ) {
    return NextResponse.json(
      { error: "Balance adjustment failed" },
      { status: 400 }
    );
  } else {
    const { error } = await supabaseAdmin
      .from("users")
      .update({ balance: effectiveNewBalance })
      .eq("id", userId);
    if (error) throw error;
  }

  if (previousUser.email) {
    const emailLower = previousUser.email.toLowerCase().trim();
    const { invalidateCachedProfile } = await import("../utils/cache");
    await invalidateCachedProfile(emailLower).catch(() => {});
    await supabaseAdmin
      .from("payments")
      .insert({
        user_email: emailLower,
        reference: `admin_adj_${Date.now()}_${userId.substring(0, 6)}`,
        amount: Math.abs(finalAppliedDelta),
        status: "success",
        type: "admin_adjustment",
        description: reason || `Admin balance adjustment (${finalPrevBalance} -> ${finalNewBalance})`,
        metadata: {
          admin_email: adminEmail,
          previous_balance: finalPrevBalance,
          new_balance: finalNewBalance,
          delta: finalAppliedDelta,
          reason: reason || "Manual administrative adjustment",
        },
      })
      .then(() => {}, () => {});

    await supabaseAdmin
      .from("notifications")
      .insert({
        user_email: emailLower,
        title: "Wallet Balance Updated",
        message: `Your wallet balance was updated by an administrator to ₦${finalNewBalance.toLocaleString("en-NG", { minimumFractionDigits: 2 })}.`,
      })
      .then(() => {}, () => {});
    await invalidateUserNotificationCaches(emailLower).catch(() => {});
  }

  await recordAdminAudit(
    adminEmail,
    "adjust_user_balance",
    userId,
    "user",
    reason || "Manual administrative adjustment",
    { balance: finalPrevBalance, email: previousUser.email },
    { balance: finalNewBalance, delta: finalAppliedDelta }
  );

  return NextResponse.json({
    success: true,
    previousBalance: finalPrevBalance,
    newBalance: finalNewBalance,
    delta: finalAppliedDelta,
  });
}

export async function handleDeleteUser(adminEmail: string, userId: string) {
  const { data: previousUser } = await supabaseAdmin
    .from("users")
    .select('id, email, username, "profileImage", referral_code')
    .eq("id", userId)
    .maybeSingle();

  if (!previousUser || !previousUser.email) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }

  if (isAdminEmail(previousUser.email)) {
    return NextResponse.json(
      { error: "Cannot delete an administrator account." },
      { status: 403 }
    );
  }

  const emailLower = String(previousUser.email).toLowerCase().trim();
  const usernameLabel = previousUser.username ? `@${previousUser.username}` : emailLower.split("@")[0];

  const adFilesToRemove: string[] = [];
  const newsFilesToRemove: string[] = [];
  try {
    const [userAds, userActiveAds, userNews, userActiveNews] = await Promise.all([
      supabaseAdmin.from("adds").select("ad_media, custom_sponsor_logo").eq("user_email", emailLower),
      supabaseAdmin.from("addsactive").select("ad_media, custom_sponsor_logo").eq("user_email", emailLower),
      supabaseAdmin.from("news").select("image_url").eq("user_email", emailLower),
      supabaseAdmin.from("newsactive").select("image_url").eq("user_email", emailLower),
    ]);

    const { extractStoragePaths } = await import("@/lib/utils/storageCleaner");
    const rawAdUrls: string[] = [];
    [...(userAds.data || []), ...(userActiveAds.data || [])].forEach((ad: any) => {
      if (ad?.ad_media) rawAdUrls.push(String(ad.ad_media));
      if (ad?.custom_sponsor_logo) rawAdUrls.push(String(ad.custom_sponsor_logo));
    });
    adFilesToRemove.push(...extractStoragePaths(rawAdUrls, "ad-media"));

    const rawNewsUrls: string[] = [];
    [...(userNews.data || []), ...(userActiveNews.data || [])].forEach((item: any) => {
      if (item?.image_url && typeof item.image_url === "string") {
        rawNewsUrls.push(item.image_url.trim());
      }
    });
    newsFilesToRemove.push(...extractStoragePaths(rawNewsUrls, "news"));
  } catch {}

  let rpcSucceeded = false;
  let notificationsSentByRpc = false;
  let graph: { referrerEmail: string | null; refereeEmails: string[]; mutualHolderEmails: string[] } = {
    referrerEmail: null,
    refereeEmails: [],
    mutualHolderEmails: [],
  };

  try {
    const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("deactivate_user_atomic", {
      p_email: emailLower,
    });

    if (!rpcErr && rpcResult && (rpcResult as any).code === "LOCK_TIMEOUT") {
      return NextResponse.json(
        { error: "Target account is processing another action. Please retry shortly." },
        { status: 409 }
      );
    }

    if (!rpcErr && rpcResult && (rpcResult as any).success === true) {
      rpcSucceeded = true;
      const r = rpcResult as any;
      notificationsSentByRpc = Boolean(r.notifications_sent);
      graph = {
        referrerEmail: r.referrer_email || null,
        refereeEmails: Array.isArray(r.referee_emails) ? r.referee_emails : [],
        mutualHolderEmails: Array.isArray(r.mutual_holder_emails) ? r.mutual_holder_emails : [],
      };
    }
  } catch (rpcEx) {
    console.warn("⚠️ deactivate_user_atomic RPC unavailable in admin delete, running direct scrub fallback:", rpcEx);
  }

  // Always ensure bidded_ads for this user are removed even if RPC omitted it
  await supabaseAdmin.from("bidded_ads").delete().eq("user_email", emailLower).then(() => {}, () => {});

  if (!rpcSucceeded) {
    // Permanent deletion: NO recovery_trash snapshot; env-only keyed HMAC-SHA-256 pseudonymisation
    const { createHmac } = await import("crypto");
    const amlSalt = (process.env.PSEUDONYM_SALT || process.env.PII_ENCRYPTION_KEY || "").trim();
    const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
    if (!amlSalt && isStrictProd) {
      return NextResponse.json(
        { error: "Missing PSEUDONYM_SALT / PII_ENCRYPTION_KEY for permanent deletion." },
        { status: 503 }
      );
    }
    const pseudonym = `deleted_hmac_${createHmac("sha256", amlSalt || "test-only-ephemeral-hmac-key")
      .update(emailLower)
      .digest("hex")}`;

    const [upRow, downRows, mutualRows] = await Promise.all([
      supabaseAdmin.from("referrals").select("referrer_email").eq("referee_email", emailLower).maybeSingle(),
      supabaseAdmin.from("referrals").select("referee_email").eq("referrer_email", emailLower),
      supabaseAdmin.from("users").select("email, mutuals, mutual_count").contains("mutuals", [emailLower]),
    ]);

    graph.referrerEmail = upRow.data?.referrer_email ? String(upRow.data.referrer_email).toLowerCase() : null;
    graph.refereeEmails = (downRows.data || []).map((r: any) => String(r.referee_email).toLowerCase());
    graph.mutualHolderEmails = (mutualRows.data || []).map((m: any) => String(m.email).toLowerCase());

    for (const holder of mutualRows.data || []) {
      const nextMutuals = Array.isArray(holder.mutuals)
        ? holder.mutuals.filter((e: string) => String(e).toLowerCase() !== emailLower)
        : [];
      await supabaseAdmin
        .from("users")
        .update({
          mutuals: nextMutuals,
          mutual_count: Math.max(0, Number(holder.mutual_count || 1) - 1),
        })
        .eq("email", holder.email);
    }

    await Promise.allSettled([
      supabaseAdmin.from("payments").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("forfeited_balances").update({ user_email: pseudonym, username: null }).eq("user_email", emailLower),
      supabaseAdmin.from("ad_bookmarks").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("ad_bookmark_messages").update({ sender_email: pseudonym }).eq("sender_email", emailLower),
      supabaseAdmin.from("ad_poll_votes").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("ad_8h_engagement_windows").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("wallet_atomic_ops").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("ledger_entries").update({ sender_email: pseudonym }).eq("sender_email", emailLower),
      supabaseAdmin.from("ledger_entries").update({ recipient_email: pseudonym }).eq("recipient_email", emailLower),
      supabaseAdmin.from("ledger_hmac_seals").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("withdrawal_security_audits").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("platform_fee_ledger").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("users").update({ referred_by: null }).eq("referred_by", emailLower),
      previousUser.referral_code
        ? supabaseAdmin.from("users").update({ referred_by: null }).eq("referred_by", previousUser.referral_code)
        : Promise.resolve(),
    ]);

    const userEmailTables = [
      "bidded_ads", "adds", "addsactive", "completed_ads", "addscompleted",
      "news", "newsactive", "notifications", "ad_impressions",
      "read_announcements", "help_tickets",
    ];
    await Promise.allSettled([
      ...userEmailTables.map((t) => supabaseAdmin.from(t).delete().eq("user_email", emailLower)),
      supabaseAdmin.from("referrals").delete().or(`referrer_email.eq.${emailLower},referee_email.eq.${emailLower}`),
      supabaseAdmin.from("ad_reports").delete().or(`reporter_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
      supabaseAdmin.from("blocked_advertisers").delete().or(`reporter_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
      supabaseAdmin.from("blocked_ads").delete().eq("reporter_email", emailLower),
      supabaseAdmin.from("completed_ads_ratings").delete().eq("advertiser_email", emailLower),
      supabaseAdmin.from("newsletter_subscribers").delete().eq("email", emailLower),
    ]);

    const { error: deleteErr } = await supabaseAdmin.from("users").delete().eq("id", userId);
    if (deleteErr) throw deleteErr;

    await supabaseAdmin
      .from("deactivated_users")
      .upsert({ email: emailLower, deactivated_at: new Date().toISOString(), reason: "admin_deleted" })
      .then(() => {}, () => {});
  }

  if (!notificationsSentByRpc) {
    const notifyEmails = Array.from(
      new Set(
        [graph.referrerEmail, ...graph.refereeEmails, ...graph.mutualHolderEmails]
          .filter((e): e is string => Boolean(e) && e !== emailLower)
      )
    );
    if (notifyEmails.length > 0) {
      const notifRows = notifyEmails.map((recipient) => ({
        user_email: recipient,
        title: "Account Removed from Network",
        message: `${usernameLabel} has permanently deactivated their account and has been removed from your network lists.`,
      }));
      for (let i = 0; i < notifRows.length; i += 500) {
        await supabaseAdmin
          .from("notifications")
          .insert(notifRows.slice(i, i + 500))
          .then(() => {}, () => {});
      }
    }
  }

  const { default: redisConnection, scanDeletePattern } = await import("@/lib/redis");
  const { invalidateCachedProfile, invalidateAllHighlights, evictAdFromL1FeedCaches } = await import("@/lib/utils/cache");
  const { purgeDeletedUserFromAgentCaches } = await import("@/lib/agent/agentCache");
  const { deleteAuth0IdentitiesByEmail } = await import("@/lib/security/auth0Management");

  const { purgeStorageMedia } = await import("@/lib/utils/storageCleaner");

  evictAdFromL1FeedCaches();
  await Promise.allSettled([
    previousUser.profileImage
      ? purgeStorageMedia(String(previousUser.profileImage), "dp", emailLower)
      : Promise.resolve(),
    adFilesToRemove.length > 0
      ? purgeStorageMedia(
          Array.from(new Set(adFilesToRemove)).map((p) => `/ad-media/${p}`),
          "ad-media",
          emailLower
        )
      : Promise.resolve(),
    newsFilesToRemove.length > 0
      ? purgeStorageMedia(
          Array.from(new Set(newsFilesToRemove)).map((p) => `/news/${p}`),
          "news",
          emailLower
        )
      : Promise.resolve(),
    purgeDeletedUserFromAgentCaches({ email: emailLower, ...graph }),
    deleteAuth0IdentitiesByEmail(emailLower),
    (async () => {
      try {
        const ch = (await import("@/lib/clickhouse")) as Record<string, any>;
        if (typeof ch.deleteClickHouseUserData === "function") {
          await ch.deleteClickHouseUserData(emailLower);
        }
      } catch {}
    })(),
    supabaseAdmin.rpc("delete_auth_user_by_email", { p_email: emailLower }),
    redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000),
    redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 2592000),
    invalidateAuthStatusCache(emailLower),
    invalidateCachedProfile(emailLower),
    invalidateAllHighlights(),
    redisConnection.del(
      ...[
        "campaigns", "feed:ad_ids", "feed:ads", "feed:profiles", "feed:impressions",
        "statement:payments", "statement:withdrawals", "statement:all",
        "monetize", "monetize:status", "atw", "rate:feed", "user", "profile", "cache:user_exists",
      ].map((p) => `${p}:${emailLower}`),
      "attention:market_rates",
      "admin:overview:stats",
      "admin:overview:stats:v2"
    ),
    scanDeletePattern("admin:users:list:*"),
    scanDeletePattern("admin:agents:list:*"),
  ]);

  await recordAdminAudit(
    adminEmail,
    "delete_user",
    userId,
    "user",
    "Admin permanent account deletion",
    { email: emailLower, username: previousUser.username },
    null
  );

  return NextResponse.json({ success: true });
}
