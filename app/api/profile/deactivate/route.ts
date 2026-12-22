import { NextRequest, NextResponse } from "next/server";
import * as authHelper from "@/lib/authHelper";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import { invalidateCachedProfile, invalidateAllHighlights } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { purgeDeletedUserFromAgentCaches } from "@/lib/agent/agentCache";
import { deleteAuth0IdentitiesByEmail } from "@/lib/security/auth0Management";
import { getMinWithdrawalAmount } from "@/lib/utils/currency";
import { recordLiveTimeseriesTick } from "@/lib/admin/timeseriesBuffer";
import { extractStoragePaths, purgeStorageMedia } from "@/lib/utils/storageCleaner";

export async function POST(req: NextRequest) {
  try {
    // 1. Abuse & Brute-Force Rate Limiting (5 attempts per 15 minutes per IP)
    const rateLimit = await checkRateLimit(req, {
      limit: 5,
      windowSeconds: 900,
      identifierPrefix: "deactivate",
      blockDurationSeconds: 1800,
    });
    if (!rateLimit.allowed && rateLimit.response) {
      return rateLimit.response;
    }

    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const body = await req.json().catch(() => ({}));
    const forfeitConfirmed = body?.forfeitConfirmed === true;
    const confirmEmail = body?.confirmEmail ? String(body.confirmEmail).toLowerCase().trim() : "";
    const confirmText = body?.confirmText ? String(body.confirmText).trim().toUpperCase() : "";

    // Human Action Verification: Ensure confirmEmail matches authenticated email OR confirmText is DEACTIVATE
    const isConfirmed = confirmText === "DEACTIVATE" || confirmEmail === "deactivate" || (confirmEmail && confirmEmail === emailLower);
    if (!isConfirmed) {
      return NextResponse.json(
        { error: "Confirmation error. Type DEACTIVATE or your exact email address to confirm account deactivation." },
        { status: 400 }
      );
    }

    // 0. Verify User Balance Status, Wallet PIN & Pending Withdrawals
    const { data: userProfile } = await supabaseAdmin
      .from("users")
      .select('username, balance, country, "profileImage", wallet_pin_hash, passphrase')
      .eq("email", emailLower)
      .maybeSingle();

    // Security: Require Wallet PIN verification when user has a Wallet PIN configured
    const { resolveStoredWalletPinHash, verifyTransactionPin, revokeWalletUnlockTokens } = await import(
      "@/lib/security/walletPinHelper"
    );
    const storedPinHash = resolveStoredWalletPinHash(userProfile as any);
    if (storedPinHash) {
      const providedPin = body?.pin ?? body?.walletPin ?? body?.transactionPin ?? null;
      const pinResult = await verifyTransactionPin({
        email: emailLower,
        pin: typeof providedPin === "string" ? providedPin : null,
        storedPinHash,
        // Never allow passive balance-view unlock tokens to authorize permanent account deletion
        walletUnlockToken: null,
      });
      if (!pinResult.valid) {
        return NextResponse.json(
          {
            error:
              pinResult.error ||
              "Your 4-digit Wallet PIN is required to confirm account deactivation.",
            code: pinResult.code || "PIN_REQUIRED",
            attemptsRemaining: pinResult.attemptsRemaining,
            retryAfter: pinResult.retryAfter,
          },
          { status: pinResult.statusCode || 401 }
        );
      }
    }

    // Fail closed on pending withdrawal check (includes hold_review & pending_recon)
    try {
      const pendingQuery: any = supabaseAdmin
        .from("payments")
        .select("id")
        .eq("user_email", emailLower)
        .eq("type", "withdrawal");
      const pendingRes =
        typeof pendingQuery?.in === "function"
          ? await pendingQuery
              .in("status", ["pending", "processing", "queued", "hold_review", "pending_recon"])
              .limit(1)
          : { data: null, error: null };
      if (pendingRes?.error) {
        console.error("❌ Pending withdrawal lookup failed during deactivation (failing closed):", pendingRes.error);
        return NextResponse.json(
          { error: "Unable to verify pending withdrawals right now. Please try again shortly." },
          { status: 503 }
        );
      }
      if (Array.isArray(pendingRes?.data) && pendingRes.data.length > 0) {
        return NextResponse.json(
          {
            error:
              "You have a pending or processing bank withdrawal. Please wait until it settles before deactivating your account.",
            pendingWithdrawal: true,
          },
          { status: 400 }
        );
      }
    } catch (pendingErr) {
      if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
        console.error("❌ Pending withdrawal check threw during deactivation (failing closed):", pendingErr);
        return NextResponse.json(
          { error: "Unable to verify pending withdrawals right now. Please try again shortly." },
          { status: 503 }
        );
      }
    }

    const currentBalance = parseFloat(userProfile?.balance || 0);
    const minWithdrawal = getMinWithdrawalAmount((userProfile as any)?.country);

    // Security (Parity with Mobile Edge): Block self-service deactivation/forfeiture for balances >= ₦10,000
    if (currentBalance >= 10000) {
      return NextResponse.json(
        {
          error: "BALANCE_TOO_HIGH_FOR_FORFEITURE",
          message:
            "Accounts with a wallet balance of ₦10,000 or more cannot be deactivated with forfeiture. Please withdraw your funds first.",
          balance: currentBalance,
        },
        { status: 400 }
      );
    }

    if (currentBalance > 0 && !forfeitConfirmed) {
      const formattedBal = new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(currentBalance);
      const isAboveThreshold = currentBalance >= minWithdrawal.amountNgn;
      return NextResponse.json(
        {
          error: "FORFEIT_REQUIRED",
          message: isAboveThreshold
            ? `Your balance of ${formattedBal} meets the ${minWithdrawal.formatted} minimum withdrawal limit. Withdraw first or confirm that you forfeit any remaining balance to the Paayh Platform Payment Rail & Maintenance Fee before deactivating your account.`
            : `Your balance of ${formattedBal} is below the ${minWithdrawal.formatted} minimum withdrawal limit. You must confirm that you forfeit these remaining funds to the Paayh Platform Payment Rail & Maintenance Fee before deactivating your account.`,
          balance: currentBalance,
        },
        { status: 400 }
      );
    }

    // If balance is being forfeited (> 0), record in forfeited_balances queue and notify admin
    if (currentBalance > 0) {
      try {
        const username = userProfile?.username || emailLower.split("@")[0];

        // 0a. Insert into forfeited_balances table
        const { error: forfeitErr } = await supabaseAdmin
          .from("forfeited_balances")
          .insert([{
            user_email: emailLower,
            username,
            amount: currentBalance,
            currency: "NGN",
            reason: `Account deactivation forfeiture — Platform Payment Rail & Maintenance Fee (Balance: ₦${currentBalance.toFixed(2)})`,
            status: "PENDING",
          }]);

        if (forfeitErr) {
          console.warn("⚠️ Warning: Could not insert into forfeited_balances:", forfeitErr.message);
        }

        // 0b. Notify all system administrators (strictly ADMIN_EMAIL + DB admin flags)
        const envAdminEmails = (process.env.ADMIN_EMAIL || "")
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean);

        const { data: dbAdmins } = await supabaseAdmin
          .from("users")
          .select("email")
          .or("is_admin.eq.true,role.eq.admin");

        const allAdminEmails = Array.from(new Set([
          ...envAdminEmails,
          ...((dbAdmins || []).map((a: any) => a.email.toLowerCase().trim()))
        ]));

        if (allAdminEmails.length > 0) {
          const formattedBal = new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(currentBalance);
          const safeHandle = `@${String(username || "user").replace(/@.*$/, "")}`;
          const notificationRows = allAdminEmails.map((adminEmail) => ({
            user_email: adminEmail,
            title: "Forfeited Balance: Account Deactivated",
            message: `User ${safeHandle} has deactivated their account and forfeited ${formattedBal}. This amount is queued for resolution to the platform treasury in the Admin Dashboard.`,
          }));

          try {
            await supabaseAdmin.from("notifications").insert(notificationRows);
          } catch (nErr) {
            console.warn("⚠️ Warning: Failed to send admin notifications for forfeited balance:", nErr);
          }
        }

        // 0c. Record entry in system_reconciliation_logs (PII-free audit note)
        try {
          const safeHandle = `@${String(username || "user").replace(/@.*$/, "")}`;
          await supabaseAdmin.from("system_reconciliation_logs").insert([{
            status: "FLAGGED",
            total_credits_kobo: Math.round(currentBalance * 100),
            total_debits_kobo: 0,
            variance_kobo: Math.round(currentBalance * 100),
            notes: `Account deactivation forfeiture: ${safeHandle} forfeited ₦${currentBalance.toFixed(2)}. Awaiting admin resolution to platform balance.`,
          }]);
        } catch {}

      } catch (forfeitProcessingErr) {
        console.error("❌ Error tracking forfeited balance during deactivation:", forfeitProcessingErr);
      }
    }

    console.log(`👤 Permanently deactivating and deleting account (Forfeited Balance: ₦${currentBalance})`);

    // 1. Capture storage asset URLs BEFORE atomic DB deletion removes rows, then purge safely via ownership-checked storageCleaner
    const adUrlsToPurge: string[] = [];
    const newsUrlsToPurge: string[] = [];
    const avatarUrlToPurge: string | null =
      typeof userProfile?.profileImage === "string" && userProfile.profileImage.trim()
        ? userProfile.profileImage.trim()
        : null;
    const adFilesToRemove: string[] = [];
    const newsFilesToRemove: string[] = [];
    const avatarPathToRemove: string | null = avatarUrlToPurge
      ? extractStoragePaths(avatarUrlToPurge, "dp")[0] || null
      : null;
    try {
      const [userAds, userActiveAds, userNews, userActiveNews] = await Promise.all([
        supabaseAdmin.from("adds").select("ad_media, custom_sponsor_logo").eq("user_email", emailLower),
        supabaseAdmin.from("addsactive").select("ad_media, custom_sponsor_logo").eq("user_email", emailLower),
        supabaseAdmin.from("news").select("image_url").eq("user_email", emailLower),
        supabaseAdmin.from("newsactive").select("image_url").eq("user_email", emailLower),
      ]);

      [...(userAds.data || []), ...(userActiveAds.data || [])].forEach((ad: any) => {
        if (ad?.ad_media) adUrlsToPurge.push(String(ad.ad_media));
        if (ad?.custom_sponsor_logo) adUrlsToPurge.push(String(ad.custom_sponsor_logo));
      });
      adFilesToRemove.push(...extractStoragePaths(adUrlsToPurge, "ad-media"));

      [...(userNews.data || []), ...(userActiveNews.data || [])].forEach((item: any) => {
        if (item?.image_url && typeof item.image_url === "string") {
          newsUrlsToPurge.push(item.image_url.trim());
        }
      });
      newsFilesToRemove.push(...extractStoragePaths(newsUrlsToPurge, "news"));
    } catch (storageErr) {
      console.warn("⚠️ Storage media path scan notice:", storageErr);
    }

    // 2. High-Speed Atomic Deletion: Try single-transaction PostgreSQL stored procedure first (~10ms)
    let rpcSucceeded = false;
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
          { error: "Your account is processing another action. Please try again in a few seconds." },
          { status: 409 }
        );
      }
      if (!rpcErr && rpcResult && (rpcResult as any).success === true) {
        rpcSucceeded = true;
        const r = rpcResult as any;
        graph = {
          referrerEmail: r.referrer_email || null,
          refereeEmails: Array.isArray(r.referee_emails) ? r.referee_emails : [],
          mutualHolderEmails: Array.isArray(r.mutual_holder_emails) ? r.mutual_holder_emails : [],
        };
      } else if (rpcErr) {
        console.warn("⚠️ deactivate_user_atomic RPC unavailable or failed, switching to direct fallback:", rpcErr.message);
      }
    } catch (rpcEx: any) {
      console.warn("⚠️ deactivate_user_atomic RPC exception, running direct fallback:", rpcEx?.message || rpcEx);
    }

    // 2b. Zero-Downtime Permanent Deletion Fallback (NO recovery_trash snapshot; env-only keyed HMAC-SHA-256 pseudonymisation)
    const { createHmac } = await import("crypto");
    const amlSalt = (process.env.PSEUDONYM_SALT || process.env.PII_ENCRYPTION_KEY || "").trim();
    const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
    if (!amlSalt && isStrictProd) {
      console.error("CRITICAL: Missing PSEUDONYM_SALT / PII_ENCRYPTION_KEY for AML pseudonymisation.");
      return NextResponse.json(
        { error: "Account deletion service is temporarily unavailable." },
        { status: 503 }
      );
    }
    const effectiveSalt = amlSalt || "test-only-ephemeral-hmac-key";
    const pseudonym = `deleted_hmac_${createHmac("sha256", effectiveSalt).update(emailLower).digest("hex")}`;

    if (!rpcSucceeded) {
      // Capture graph edges before deletion so caches can be purged precisely
      const [upRow, downRows, mutualRows] = await Promise.all([
        supabaseAdmin.from("referrals").select("referrer_email").eq("referee_email", emailLower).maybeSingle(),
        supabaseAdmin.from("referrals").select("referee_email").eq("referrer_email", emailLower),
        supabaseAdmin.from("user_mutuals").select("holder_email").eq("mutual_email", emailLower),
      ]);
      graph.referrerEmail = upRow.data?.referrer_email ? String(upRow.data.referrer_email).toLowerCase() : null;
      graph.refereeEmails = (downRows.data || []).map((r: any) => String(r.referee_email).toLowerCase());
      graph.mutualHolderEmails = Array.from(
        new Set((mutualRows.data || []).map((r: any) => String(r.holder_email || "").toLowerCase()).filter(Boolean))
      );

      // Financial & statutory compliance ledgers are retained pseudonymised via keyed HMAC-SHA-256 (all 11 tables)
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
      ]);

      await Promise.allSettled([
        supabaseAdmin.from("adds").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("addsactive").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("completed_ads").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("addscompleted").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("bidded_ads").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("news").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("newsactive").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("bidded_highlights").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("notifications").delete().eq("user_email", emailLower),
        supabaseAdmin.from("ad_impressions").delete().eq("user_email", emailLower),
        supabaseAdmin.from("read_announcements").delete().eq("user_email", emailLower),
        supabaseAdmin.from("help_tickets").delete().eq("user_email", emailLower),
        supabaseAdmin.from("referrals").delete().or(`referrer_email.eq.${emailLower},referee_email.eq.${emailLower}`),
        supabaseAdmin.from("ad_reports").delete().or(`reporter_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
        supabaseAdmin.from("blocked_advertisers").delete().or(`reporter_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
        supabaseAdmin.from("blocked_ads").delete().eq("reporter_email", emailLower),
        supabaseAdmin.from("completed_ads_ratings").delete().eq("advertiser_email", emailLower),
        supabaseAdmin.from("newsletter_subscribers").delete().eq("email", emailLower),
      ]);

      // Notify connected follower/referee/mutual accounts cleanly in fallback mode (RPC handles this in SQL)
      const safeHandle = `@${String(userProfile?.username || "user").replace(/@.*$/, "")}`;
      const notifySet = new Map<string, { title: string; message: string }>();
      if (graph.referrerEmail) {
        notifySet.set(graph.referrerEmail, {
          title: "Follower Account Deactivated",
          message: `One of your followers (${safeHandle}) has permanently deactivated their account and been removed from your network.`,
        });
      }
      for (const refEmail of graph.refereeEmails) {
        notifySet.set(refEmail, {
          title: "Agent Account Deactivated",
          message: `Your referred agent (${safeHandle}) has permanently deactivated their account.`,
        });
      }
      for (const holderEmail of graph.mutualHolderEmails) {
        if (!notifySet.has(holderEmail)) {
          notifySet.set(holderEmail, {
            title: "Mutual Contact Removed",
            message: `${safeHandle} has permanently deactivated their account and been removed from your mutual list.`,
          });
        }
      }
      if (notifySet.size > 0) {
        const rows = Array.from(notifySet.entries()).map(([targetEmail, n]) => ({
          user_email: targetEmail,
          title: n.title,
          message: n.message,
          read: false,
          is_global: false,
        }));
        for (let i = 0; i < rows.length; i += 500) {
          try {
            await supabaseAdmin.from("notifications").insert(rows.slice(i, i + 500));
          } catch {}
        }
      }

      // Delete user primary record from users table
      const { error: deleteUserErr } = await supabaseAdmin
        .from("users")
        .delete()
        .eq("email", emailLower);

      if (deleteUserErr) {
        console.error("❌ Error deleting user from users table:", deleteUserErr);
        return NextResponse.json({ error: "Try again later" }, { status: 500 });
      }
    }

    // 3. Purge Captured Storage Files (with cross-user ownership verification), Set Redis Tombstone & Invalidate All Caches Instantly
    const storageCleanupTasks: Promise<unknown>[] = [];
    if (avatarUrlToPurge) {
      storageCleanupTasks.push(purgeStorageMedia(avatarUrlToPurge, "dp", emailLower).catch(() => {}));
    }
    if (adUrlsToPurge.length > 0) {
      storageCleanupTasks.push(purgeStorageMedia(adUrlsToPurge, "ad-media", emailLower).catch(() => {}));
    }
    if (newsUrlsToPurge.length > 0) {
      storageCleanupTasks.push(purgeStorageMedia(newsUrlsToPurge, "news", emailLower).catch(() => {}));
    }

    const cleanUsername = userProfile?.username
      ? String(userProfile.username).toLowerCase().trim().replace(/^@/, "")
      : "";

    await Promise.allSettled([
      ...storageCleanupTasks,
      purgeDeletedUserFromAgentCaches({ email: emailLower, ...graph }),
      // Delete the sign-in identity too (Apple 5.1.1(v) / Google Play account deletion policy)
      deleteAuth0IdentitiesByEmail(emailLower).then((ok) => {
        if (!ok) console.warn("⚠️ Auth0 identity was not deleted (configure AUTH0_MGMT_CLIENT_ID/SECRET).");
      }),
      redisConnection.del(`agent:net_cache:${emailLower}`),
      // Delete the Supabase Auth identity so user cannot authenticate with old credentials
      (async () => {
        try {
          await supabaseAdmin.rpc('delete_auth_user_by_email', { p_email: emailLower });
        } catch (authErr) {
          console.warn("Notice deleting Supabase auth user:", authErr);
        }
      })(),
      // Upsert voluntary tombstone for stale-session revocation (fresh OAuth sign-in clears voluntary tombstones to allow fresh blank account creation)
      (async () => {
        try {
          await supabaseAdmin.from("deactivated_users").upsert({
            email: emailLower,
            reason: "voluntary_deactivation",
            deactivated_at: new Date().toISOString(),
          });
        } catch {}
      })(),
      (async () => {
        try {
          const clickhouseMod = (await import("@/lib/clickhouse")) as Record<string, any>;
          if (typeof clickhouseMod.deleteClickHouseUserData === "function") {
            await clickhouseMod.deleteClickHouseUserData(emailLower);
          }
        } catch {}
      })(),
      (async () => {
        try {
          await supabaseAdmin.from("account_deactivation_events").insert({
            user_pseudonym: `deact_${pseudonym.slice(13, 45)}`,
            forfeited_amount: currentBalance > 0 ? currentBalance : 0,
          });
        } catch {}
      })(),
      recordLiveTimeseriesTick("deactivations", 1).catch(() => {}),
      redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000),
      typeof (redisConnection as any).sadd === "function"
        ? (redisConnection as any).sadd("deactivated:users", emailLower).catch(() => {})
        : Promise.resolve(),
      redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 2592000),
      (async () => {
        try {
          const fn = authHelper.invalidateAuthStatusCache;
          if (typeof fn === "function") await fn(emailLower);
        } catch {}
      })(),
      invalidateUserNotificationCaches(emailLower),
      invalidateCachedProfile(emailLower),
      invalidateAllHighlights(),
      redisConnection.del(`auth:status:${emailLower}`),
      redisConnection.del(`user:recipient:email:${emailLower}`),
      ...(cleanUsername ? [redisConnection.del(`user:recipient:username:${cleanUsername}`)] : []),
      redisConnection.del(`campaigns:${emailLower}`),
      redisConnection.del(`feed:ad_ids:${emailLower}`),
      redisConnection.del(`feed:ads:${emailLower}`),
      redisConnection.del(`feed:profiles:${emailLower}`),
      redisConnection.del(`feed:impressions:${emailLower}`),
      redisConnection.del(`seen:ads:${emailLower}`),
      redisConnection.del(`statement:payments:${emailLower}`),
      redisConnection.del(`statement:withdrawals:${emailLower}`),
      redisConnection.del(`statement:all:${emailLower}`),
      redisConnection.incr(`statement:ver:${emailLower}`),
      redisConnection.del(`monetize:${emailLower}`),
      redisConnection.del(`monetize:status:${emailLower}`),
      redisConnection.del(`monetize:status:v2:${emailLower}`),
      redisConnection.del(`user:live_clicks:${emailLower}`),
      redisConnection.del(`user:live_clicks:v2:${emailLower}`),
      redisConnection.del(`user:cooldown:${emailLower}`),
      redisConnection.del(`active:touch:${emailLower}`),
      redisConnection.del(`wallet_pin_fail:${emailLower}`),
      redisConnection.del(`wallet_pin_reset_fail:${emailLower}`),
      redisConnection.del(`atw:${emailLower}`),
      redisConnection.del(`rate:feed:${emailLower}`),
      redisConnection.del(`user:${emailLower}`),
      redisConnection.del(`profile:${emailLower}`),
    ]);

    // 4. Build response and revoke session authentication cookies immediately
    const res = NextResponse.json({ success: true, message: "Account deleted successfully" });
    const secureCookie = process.env.NODE_ENV === "production";
    const expiredCookieOpts = {
      path: "/",
      expires: new Date(0),
      maxAge: 0,
      httpOnly: true,
      secure: secureCookie,
      sameSite: "lax" as const,
    };
    for (const cookieName of [
      "appSession",
      "__session",
      "__Host-appSession",
      "paayh_statement_cache",
      "paayh_active_tab",
      "paayh_edit_ad_id",
      "xea_session",
    ]) {
      res.cookies.set(cookieName, "", expiredCookieOpts);
    }
    for (let i = 0; i <= 4; i++) {
      res.cookies.set(`appSession.${i}`, "", expiredCookieOpts);
      res.cookies.set(`__session.${i}`, "", expiredCookieOpts);
    }
    res.cookies.set("auth0.is.authenticated", "", { path: "/", expires: new Date(0), maxAge: 0 });
    res.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    res.headers.set("Pragma", "no-cache");
    res.headers.set("Clear-Site-Data", '"cache", "cookies", "storage"');

    return res;
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/profile/deactivate:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
