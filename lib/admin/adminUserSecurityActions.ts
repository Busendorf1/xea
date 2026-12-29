import { NextResponse, type NextRequest } from "next/server";
import supabaseAdmin from "../utils/dbAdmin";
import { invalidateAdminRbacCache, isProtectedAdminAccount } from "../security/adminRbac";
import { invalidateAuthStatusCache } from "../authHelper";
import { invalidateUserNotificationCaches } from "../notifications/notificationCache";
import { recordDeactivatedTombstonePreservingReason } from "../security/deactivatedTombstone";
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
    return NextResponse.json(
      {
        error: velocityCheck.reason,
        ...(velocityCheck.code ? { code: velocityCheck.code } : {}),
      },
      { status: velocityCheck.statusCode || 403 }
    );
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

const DOWNLINE_CLEANUP_BATCH_SIZE = 1000;
const DOWNLINE_CLEANUP_MAX_BATCHES = 10;

async function upsertDeactivatedTombstone(
  emailLower: string,
  reason: string,
  pseudonym: string
): Promise<void> {
  await recordDeactivatedTombstonePreservingReason(supabaseAdmin, {
    email: emailLower,
    reason,
    pseudonym,
  });
}

async function unlinkFollowersByValueBounded(
  targetRef: string,
  useRpcFirst: boolean
): Promise<{ unlinked: number; hasMore: boolean; hadError: boolean }> {
  let unlinked = 0;
  let hasMore = false;
  let hadError = false;
  let useRpc = useRpcFirst;

  for (let i = 0; i < DOWNLINE_CLEANUP_MAX_BATCHES; i++) {
    if (useRpc) {
      const { data: clearedCount, error: rpcErr } = await supabaseAdmin.rpc(
        "remove_agent_followers_batch",
        { p_agent_email: targetRef, p_limit: DOWNLINE_CLEANUP_BATCH_SIZE }
      );
      if (rpcErr) {
        console.warn(
          "⚠️ remove_agent_followers_batch RPC failed during admin delete fallback; switching to bounded query loop:",
          rpcErr.message || rpcErr
        );
        useRpc = false;
      } else {
        const count = Number(clearedCount || 0);
        unlinked += count;
        if (count < DOWNLINE_CLEANUP_BATCH_SIZE) break;
        if (i === DOWNLINE_CLEANUP_MAX_BATCHES - 1) hasMore = true;
        continue;
      }
    }

    const { data: rows, error: selErr } = await supabaseAdmin
      .from("users")
      .select("id")
      .eq("referred_by", targetRef)
      .limit(DOWNLINE_CLEANUP_BATCH_SIZE);
    if (selErr) {
      console.error("❌ Bounded users.referred_by lookup failed during admin delete:", selErr.message || selErr);
      hadError = true;
      break;
    }
    const ids = (Array.isArray(rows) ? rows : []).map((r: any) => r?.id).filter(Boolean);
    if (ids.length === 0) break;

    const { error: updErr } = await supabaseAdmin
      .from("users")
      .update({ referred_by: null })
      .in("id", ids);
    if (updErr) {
      console.error("❌ Bounded users.referred_by update failed during admin delete:", updErr.message || updErr);
      hadError = true;
      break;
    }
    unlinked += ids.length;
    if (ids.length < DOWNLINE_CLEANUP_BATCH_SIZE) break;
    if (i === DOWNLINE_CLEANUP_MAX_BATCHES - 1) hasMore = true;
  }

  return { unlinked, hasMore, hadError };
}

async function cleanupDownlinesBounded(emailLower: string, referralCode?: string | null): Promise<void> {
  const res1 = await unlinkFollowersByValueBounded(emailLower, true);
  let hasMore = res1.hasMore;
  let hadError = res1.hadError;
  let refereesUnlinked = res1.unlinked;
  const cleanCode = typeof referralCode === "string" ? referralCode.trim() : "";
  if (cleanCode && cleanCode !== emailLower) {
    const res2 = await unlinkFollowersByValueBounded(cleanCode, cleanCode === cleanCode.toLowerCase());
    refereesUnlinked += res2.unlinked;
    hasMore = hasMore || res2.hasMore;
    hadError = hadError || res2.hadError;
    const lowerCode = cleanCode.toLowerCase();
    if (lowerCode !== cleanCode) {
      const res3 = await unlinkFollowersByValueBounded(lowerCode, true);
      refereesUnlinked += res3.unlinked;
      hasMore = hasMore || res3.hasMore;
      hadError = hadError || res3.hadError;
    }
  }

  let referralsDeleted = 0;
  for (let i = 0; i < DOWNLINE_CLEANUP_MAX_BATCHES; i++) {
    const { data: refRows, error: selErr } = await supabaseAdmin
      .from("referrals")
      .select("id")
      .eq("referrer_email", emailLower)
      .limit(DOWNLINE_CLEANUP_BATCH_SIZE);
    if (selErr) {
      console.error("❌ Bounded referrals lookup (referrer) failed during admin delete:", selErr.message || selErr);
      hadError = true;
      break;
    }
    const ids = (Array.isArray(refRows) ? refRows : []).map((r: any) => r?.id).filter(Boolean);
    if (ids.length === 0) break;

    const { error: delErr } = await supabaseAdmin.from("referrals").delete().in("id", ids);
    if (delErr) {
      console.error("❌ Bounded referrals delete (referrer) failed during admin delete:", delErr.message || delErr);
      hadError = true;
      break;
    }
    referralsDeleted += ids.length;
    if (ids.length < DOWNLINE_CLEANUP_BATCH_SIZE) break;
    if (i === DOWNLINE_CLEANUP_MAX_BATCHES - 1) hasMore = true;
  }

  const { data: refereeRows, error: refereeSelErr } = await supabaseAdmin
    .from("referrals")
    .select("id")
    .eq("referee_email", emailLower)
    .limit(1);
  if (refereeSelErr) {
    console.error("❌ Referral lookup (referee) failed during admin delete:", refereeSelErr.message || refereeSelErr);
    hadError = true;
  } else {
    const refereeIds = (Array.isArray(refereeRows) ? refereeRows : []).map((r: any) => r?.id).filter(Boolean);
    if (refereeIds.length > 0) {
      const { error: refereeDelErr } = await supabaseAdmin
        .from("referrals")
        .delete()
        .in("id", refereeIds);
      if (refereeDelErr) {
        console.error("❌ Referral delete (referee) failed during admin delete:", refereeDelErr.message || refereeDelErr);
        hadError = true;
      } else {
        referralsDeleted += refereeIds.length;
      }
    }
  }

  if (hasMore) {
    console.warn(
      "⚠️ Admin delete downline cleanup reached bounded batch cap; remaining rows require async drain via remove_agent_followers_batch / cleanup_orphaned_referrals_batch.",
      { refereesUnlinked, referralsDeleted }
    );
  }
  if (hadError) {
    console.error(
      "❌ Admin delete downline cleanup encountered one or more errors and stopped early.",
      { refereesUnlinked, referralsDeleted }
    );
  }
}

export async function handleDeleteUser(adminEmail: string, userId: string, req?: NextRequest) {
  const { data: previousUser, error: selectErr } = await supabaseAdmin
    .from("users")
    .select('id, email, username, "profileImage", referral_code')
    .eq("id", userId)
    .maybeSingle();

  if (selectErr) {
    const pgCode = String((selectErr as { code?: string }).code || "");
    if (pgCode === "22P02") {
      return NextResponse.json({ error: "Invalid target user ID format." }, { status: 400 });
    }
    console.error("❌ Failed to load user for admin deletion:", selectErr.message || selectErr);
    return NextResponse.json({ error: "Failed to load target user." }, { status: 500 });
  }

  if (!previousUser || !previousUser.email) {
    return NextResponse.json({ error: "Target user not found" }, { status: 404 });
  }

  if (await isProtectedAdminAccount(previousUser.email)) {
    return NextResponse.json(
      { error: "Cannot delete an administrator account." },
      { status: 403 }
    );
  }

  const emailLower = String(previousUser.email).toLowerCase().trim();
  const usernameLabel = previousUser.username ? `@${previousUser.username}` : emailLower.split("@")[0];

  const adFilesToRemove: string[] = [];
  const newsFilesToRemove: string[] = [];
  let hadActiveAds = false;
  try {
    const [userAds, userActiveAds, userNews, userActiveNews] = await Promise.all([
      supabaseAdmin.from("adds").select("ad_media, custom_sponsor_logo").eq("user_email", emailLower),
      supabaseAdmin.from("addsactive").select("ad_media, custom_sponsor_logo").eq("user_email", emailLower),
      supabaseAdmin.from("news").select("image_url").eq("user_email", emailLower),
      supabaseAdmin.from("newsactive").select("image_url").eq("user_email", emailLower),
    ]);
    hadActiveAds = Array.isArray(userActiveAds.data) && userActiveAds.data.length > 0;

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
  let rpcSavedAudienceCleaned = false;
  let rpcHasMoreSavedAudience = false;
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

    if (!rpcErr && rpcResult && (rpcResult as any).code === "ADMIN_PROTECTED") {
      return NextResponse.json(
        { error: "Cannot delete an administrator account.", code: "ADMIN_PROTECTED" },
        { status: 403 }
      );
    }

    if (!rpcErr && rpcResult && (rpcResult as any).code === "LOCK_TIMEOUT") {
      return NextResponse.json(
        { error: "Target account is processing another action. Please retry shortly." },
        { status: 409 }
      );
    }

    if (!rpcErr && rpcResult && (rpcResult as any).code === "DEACTIVATION_FAILED") {
      return NextResponse.json(
        { error: "Account deactivation could not be completed safely.", code: "DEACTIVATION_FAILED" },
        { status: 500 }
      );
    }

    if (!rpcErr && rpcResult && (rpcResult as any).success === true) {
      rpcSucceeded = true;
      const r = rpcResult as any;
      rpcSavedAudienceCleaned = r.saved_audience_cleaned === true;
      rpcHasMoreSavedAudience = r.has_more_saved_audience === true;
      notificationsSentByRpc = Boolean(r.notifications_sent);
      graph = {
        referrerEmail: r.referrer_email || null,
        refereeEmails: Array.isArray(r.referee_emails) ? r.referee_emails : [],
        mutualHolderEmails: Array.isArray(r.mutual_holder_emails) ? r.mutual_holder_emails : [],
      };
      if (r.has_more_downlines === true) {
        try {
          const { error: enqueueErr } = await supabaseAdmin.rpc("enqueue_deactivated_downline_job", {
            p_email: emailLower,
            p_referral_code: previousUser.referral_code || null,
          });
          if (enqueueErr) {
            console.error(
              "⚠️ Failed to enqueue deactivated downline job:",
              enqueueErr.message || enqueueErr
            );
          }
        } catch (enqueueEx) {
          console.error("⚠️ Exception enqueuing deactivated downline job:", enqueueEx);
        }
      }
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
      supabaseAdmin.from("referrals").select("referee_email").eq("referrer_email", emailLower).limit(5000),
      supabaseAdmin.from("users").select("email, mutuals, mutual_count").contains("mutuals", [emailLower]).limit(1000),
    ]);

    graph.referrerEmail = upRow.data?.referrer_email ? String(upRow.data.referrer_email).toLowerCase() : null;
    graph.refereeEmails = (downRows.data || []).map((r: any) => String(r.referee_email).toLowerCase());
    graph.mutualHolderEmails = (mutualRows.data || []).map((m: any) => String(m.email).toLowerCase());

    for (const holder of mutualRows.data || []) {
      const nextMutuals = Array.isArray(holder.mutuals)
        ? holder.mutuals.filter((e: string) => String(e).toLowerCase().trim() !== emailLower)
        : [];
      const { error: mutErr } = await supabaseAdmin
        .from("users")
        .update({
          mutuals: nextMutuals,
          mutual_count: nextMutuals.length,
        })
        .eq("email", holder.email);
      if (mutErr) {
        console.error("❌ Admin delete mutuals update error:", mutErr.message || mutErr);
      }
    }

    const targetUserId = String(previousUser.id || userId || "").trim() || null;

    // GDPR Art. 17(3)(b) legal/financial recordkeeping obligation:
    //   Append-only immutable tables (`ledger_entries`, `ledger_hmac_seals`,
    //   `wallet_atomic_ops`) and financial/security audit tables
    //   (`platform_fee_ledger`, `withdrawal_security_audits`) are NEVER
    //   mutated or deleted. Mutating `ledger_hmac_seals.user_email` breaks the
    //   chained HMAC-SHA-256 seal (`verifyWithdrawalLedgerSeal`), and mutating
    //   `ledger_entries` violates `trg_ledger_entries_immutable`.
    //   Pseudonymized mapping is stored in RLS-locked `deactivated_users`.
    const mutablePseudoResults = await Promise.allSettled([
      supabaseAdmin.from("payments").update({ user_email: pseudonym, user_id: null }).eq("user_email", emailLower),
      ...(targetUserId ? [supabaseAdmin.from("payments").update({ user_email: pseudonym, user_id: null }).eq("user_id", targetUserId)] : []),
      supabaseAdmin.from("forfeited_balances").update({ user_email: pseudonym, username: null }).eq("user_email", emailLower),
      supabaseAdmin.from("ad_bookmarks").update({ user_email: pseudonym, user_id: null }).eq("user_email", emailLower),
      ...(targetUserId ? [supabaseAdmin.from("ad_bookmarks").update({ user_email: pseudonym, user_id: null }).eq("user_id", targetUserId)] : []),
      supabaseAdmin.from("ad_bookmark_messages").update({ advertiser_email: pseudonym }).eq("advertiser_email", emailLower),
      supabaseAdmin.from("ad_bookmark_latest").update({ advertiser_email: pseudonym }).eq("advertiser_email", emailLower),
      supabaseAdmin.from("ad_poll_votes").update({ user_email: pseudonym }).eq("user_email", emailLower),
      supabaseAdmin.from("ad_8h_engagement_windows").update({ user_email: pseudonym, user_id: null }).eq("user_email", emailLower),
      ...(targetUserId ? [supabaseAdmin.from("ad_8h_engagement_windows").update({ user_email: pseudonym, user_id: null }).eq("user_id", targetUserId)] : []),
      supabaseAdmin.from("ad_cta_clicks").update({ user_email: pseudonym, user_id: null }).eq("user_email", emailLower),
      ...(targetUserId ? [supabaseAdmin.from("ad_cta_clicks").update({ user_email: pseudonym, user_id: null }).eq("user_id", targetUserId)] : []),
    ]);
    for (const r of mutablePseudoResults) {
      if (r.status === "rejected") {
        console.error("❌ Admin delete pseudonymisation rejected:", r.reason);
      } else if (r.value?.error) {
        console.error("❌ Admin delete pseudonymisation DB error:", r.value.error.message || r.value.error);
      }
    }

    await cleanupDownlinesBounded(emailLower, previousUser.referral_code);

    const userEmailTables = [
      "bidded_ads", "adds", "addsactive", "completed_ads", "addscompleted",
      "news", "newsactive", "notifications", "ad_impressions",
      "read_announcements", "help_tickets",
      "user_sessions", "user_security_events", "user_monetization_daily",
      "language_requests", "ad_inquiry_outcomes",
    ];
    const mutableDeleteResults = await Promise.allSettled([
      ...userEmailTables.map((t) => supabaseAdmin.from(t).delete().eq("user_email", emailLower)),
      ...(targetUserId ? [
        supabaseAdmin.from("addsactive").delete().eq("user_id", targetUserId),
        supabaseAdmin.from("notifications").delete().eq("user_id", targetUserId),
        supabaseAdmin.from("ad_impressions").delete().eq("user_id", targetUserId),
      ] : []),
      supabaseAdmin.from("ad_pitch_requests").delete().or(`buyer_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
      supabaseAdmin.from("ad_reports").delete().or(`reporter_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
      supabaseAdmin.from("blocked_advertisers").delete().or(`reporter_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
      supabaseAdmin.from("blocked_ads").delete().eq("reporter_email", emailLower),
      supabaseAdmin.from("completed_ads_ratings").delete().eq("advertiser_email", emailLower),
      supabaseAdmin.from("newsletter_subscribers").delete().eq("email", emailLower),
    ]);
    for (const r of mutableDeleteResults) {
      if (r.status === "rejected") {
        console.error("❌ Admin delete table cleanup rejected:", r.reason);
      } else if (r.value?.error) {
        console.error("❌ Admin delete table cleanup DB error:", r.value.error.message || r.value.error);
      }
    }

    const { error: deleteErr } = await supabaseAdmin.from("users").delete().eq("id", userId);
    if (deleteErr) throw deleteErr;

    await upsertDeactivatedTombstone(emailLower, "admin_deleted", pseudonym);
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

  const ownerUserId = String(previousUser.id || userId || "").trim() || undefined;
  evictAdFromL1FeedCaches();
  if (hadActiveAds) {
    await import("@/lib/ads/savedAudienceServer")
      .then((m) => m.invalidateActiveRetargetAdvertisersCache?.())
      .catch(() => {});
  }
  await Promise.allSettled([
    previousUser.profileImage
      ? purgeStorageMedia(String(previousUser.profileImage), "dp", emailLower, ownerUserId)
      : Promise.resolve(),
    previousUser.profileImage
      ? purgeStorageMedia(String(previousUser.profileImage), "avatars", emailLower, ownerUserId)
      : Promise.resolve(),
    adFilesToRemove.length > 0
      ? purgeStorageMedia(
          Array.from(new Set(adFilesToRemove)).map((p) => `/ad-media/${p}`),
          "ad-media",
          emailLower,
          ownerUserId
        )
      : Promise.resolve(),
    newsFilesToRemove.length > 0
      ? purgeStorageMedia(
          Array.from(new Set(newsFilesToRemove)).map((p) => `/news/${p}`),
          "news",
          emailLower,
          ownerUserId
        )
      : Promise.resolve(),
    purgeDeletedUserFromAgentCaches({ email: emailLower, ...graph }),
    !(rpcSucceeded && rpcSavedAudienceCleaned && !rpcHasMoreSavedAudience) && ownerUserId
      ? (async () => {
          try {
            const { deleteSavedAudienceForUserBounded } = await import("@/lib/ads/savedAudienceServer");
            await deleteSavedAudienceForUserBounded(ownerUserId, supabaseAdmin);
          } catch (audErr) {
            console.warn("⚠️ Saved audience GDPR cleanup warning:", audErr);
          }
        })()
      : Promise.resolve(),
    deleteAuth0IdentitiesByEmail(emailLower),
    (async () => {
      let ch: Record<string, any> | null = null;
      const persistDeferredErasure = async (mod: Record<string, any> | null) => {
        if (!mod) return "";
        let userHash = "";
        try {
          if (typeof mod.hashUserEmailForClickHouse === "function") {
            userHash = String(mod.hashUserEmailForClickHouse(emailLower) || "");
          }
        } catch {}
        if (!userHash) return "";
        await Promise.allSettled([
          typeof mod.recordClickHouseUserErasureTombstone === "function"
            ? Promise.resolve().then(() => mod.recordClickHouseUserErasureTombstone(userHash))
            : Promise.resolve(),
          typeof mod.enqueuePendingClickHouseErasure === "function"
            ? Promise.resolve().then(() => mod.enqueuePendingClickHouseErasure(userHash))
            : Promise.resolve(),
        ]);
        return userHash;
      };
      try {
        ch = (await import("@/lib/clickhouse")) as Record<string, any>;
        if (typeof ch.deleteClickHouseUserData === "function") {
          const erased = await ch.deleteClickHouseUserData(emailLower);
          if (erased === false) {
            const userHash = await persistDeferredErasure(ch);
            console.error(
              JSON.stringify({
                level: "error",
                severity: "CRITICAL",
                event: "clickhouse_user_erasure_deferred",
                source: "admin_delete_user",
                has_hash: Boolean(userHash),
                ts: new Date().toISOString(),
              })
            );
          }
        }
      } catch (chErr: any) {
        const userHash = await persistDeferredErasure(ch);
        console.error(
          JSON.stringify({
            level: "error",
            severity: "CRITICAL",
            event: "clickhouse_user_erasure_exception",
            source: "admin_delete_user",
            has_hash: Boolean(userHash),
            error: String(chErr?.message || chErr || "unknown")
              .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[REDACTED_EMAIL]")
              .slice(0, 200),
            ts: new Date().toISOString(),
          })
        );
      }
    })(),
    supabaseAdmin.rpc("delete_auth_user_by_email", { p_email: emailLower }),
    redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000),
    redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 2592000),
    redisConnection.set(`wallet_unlock_revoked_before:${emailLower}`, String(Date.now()), "EX", 600),
    invalidateAuthStatusCache(emailLower),
    invalidateAdminRbacCache(emailLower),
    invalidateCachedProfile(emailLower),
    invalidateAllHighlights(),
    Promise.allSettled(
      [
        ...[
          "campaigns", "feed:ad_ids", "feed:ads", "feed:profiles", "feed:impressions",
          "seen:ads", "statement:payments", "statement:withdrawals", "statement:all",
          "monetize", "monetize:status", "monetize:status:v2",
          "user:live_clicks", "user:live_clicks:v2", "user:live_atw_score:v2",
          "user:cooldown", "agent:net_cache", "user:profile", "profile",
          "atw", "rate:feed", "user", "cache:user_exists", "auth:status",
        ].map((p) => `${p}:${emailLower}`),
        "attention:market_rates",
        "admin:overview:stats",
        "admin:overview:stats:v2",
        "public:member_count:v1",
      ].map((k) => Promise.resolve().then(() => redisConnection.del(k)))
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
    {
      userId,
      hadUsername: Boolean(previousUser.username),
      hadProfileImage: Boolean(previousUser.profileImage),
      usedRpc: rpcSucceeded,
    },
    null,
    req
  );

  return NextResponse.json({ success: true });
}
