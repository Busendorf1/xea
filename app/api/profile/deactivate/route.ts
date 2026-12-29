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
import { purgeStorageMedia } from "@/lib/utils/storageCleaner";
import {
  evictUserIdCache,
  primeUserIdCache,
  resolveUserIdByEmail,
  resolveUserIdsByEmails,
} from "@/lib/auth/userIdResolver";

import {
  recordDeactivatedTombstonePreservingReason,
} from "@/lib/security/deactivatedTombstone";

const DOWNLINE_CLEANUP_BATCH_SIZE = 1000;
const DOWNLINE_CLEANUP_MAX_BATCHES = 10;

function isMissingColumnError(err: any, column: string): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "");
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.toLowerCase().includes(column.toLowerCase()) && /does not exist|could not find/i.test(msg))
  );
}

function isMissingTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "");
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    /relation .* does not exist|could not find the table/i.test(msg)
  );
}

async function checkProtectedAdminWeb(
  emailLower: string
): Promise<{ protected: boolean; unavailable?: boolean }> {
  const envAdmins = new Set(
    [process.env.ADMIN_EMAIL || "", process.env.SUPER_ADMIN_EMAIL || ""]
      .join(",")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  );
  if (envAdmins.has(emailLower)) {
    return { protected: true };
  }
  try {
    const q: any = supabaseAdmin.from("admin_roles").select("email");
    if (typeof q?.eq !== "function") {
      return { protected: false };
    }
    const res = await q.eq("email", emailLower).eq("is_active", true).limit(1);
    if (res?.error) {
      if (isMissingTableError(res.error)) return { protected: false };
      console.error("❌ admin_roles check failed during deactivation fallback (failing closed):", res.error);
      return { protected: false, unavailable: true };
    }
    const rows = Array.isArray(res?.data) ? res.data : [];
    return { protected: rows.length > 0 };
  } catch (err) {
    console.error("❌ admin_roles check threw during deactivation fallback (failing closed):", err);
    return { protected: false, unavailable: true };
  }
}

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
          "⚠️ remove_agent_followers_batch RPC failed during deactivation fallback; switching to bounded query loop:",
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
      console.error("❌ Bounded users.referred_by lookup failed during deactivation:", selErr.message || selErr);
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
      console.error("❌ Bounded users.referred_by update failed during deactivation:", updErr.message || updErr);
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
  // 1. Unlink users.referred_by in bounded batches via remove_agent_followers_batch RPC (email + legacy referral_code)
  const emailRes = await unlinkFollowersByValueBounded(emailLower, true);
  let hasMore = emailRes.hasMore;
  let hadError = emailRes.hadError;
  let refereesUnlinked = emailRes.unlinked;
  const cleanCode = typeof referralCode === "string" ? referralCode.trim() : "";
  if (cleanCode && cleanCode !== emailLower) {
    const codeRes = await unlinkFollowersByValueBounded(cleanCode, cleanCode === cleanCode.toLowerCase());
    refereesUnlinked += codeRes.unlinked;
    hasMore = hasMore || codeRes.hasMore;
    hadError = hadError || codeRes.hadError;
    const lowerCode = cleanCode.toLowerCase();
    if (lowerCode !== cleanCode) {
      const lowerRes = await unlinkFollowersByValueBounded(lowerCode, true);
      refereesUnlinked += lowerRes.unlinked;
      hasMore = hasMore || lowerRes.hasMore;
      hadError = hadError || lowerRes.hadError;
    }
  }

  let referralsDeleted = 0;

  // 2. Delete referrals where deactivated user is referrer in bounded id chunks
  for (let i = 0; i < DOWNLINE_CLEANUP_MAX_BATCHES; i++) {
    const { data: refRows, error: selErr } = await supabaseAdmin
      .from("referrals")
      .select("id")
      .eq("referrer_email", emailLower)
      .limit(DOWNLINE_CLEANUP_BATCH_SIZE);
    if (selErr) {
      console.error("❌ Bounded referrals lookup (referrer) failed during deactivation:", selErr.message || selErr);
      hadError = true;
      break;
    }
    const ids = (Array.isArray(refRows) ? refRows : []).map((r: any) => r?.id).filter(Boolean);
    if (ids.length === 0) break;

    const { error: delErr } = await supabaseAdmin.from("referrals").delete().in("id", ids);
    if (delErr) {
      console.error("❌ Bounded referrals delete (referrer) failed during deactivation:", delErr.message || delErr);
      hadError = true;
      break;
    }
    referralsDeleted += ids.length;
    if (ids.length < DOWNLINE_CLEANUP_BATCH_SIZE) break;
    if (i === DOWNLINE_CLEANUP_MAX_BATCHES - 1) hasMore = true;
  }

  // 3. Delete referral row where deactivated user is referee (select id .limit(1) for PostgREST safety)
  const { data: refereeRows, error: refereeSelErr } = await supabaseAdmin
    .from("referrals")
    .select("id")
    .eq("referee_email", emailLower)
    .limit(1);
  if (refereeSelErr) {
    console.error("❌ Referral lookup (referee) failed during deactivation:", refereeSelErr.message || refereeSelErr);
    hadError = true;
  } else {
    const refereeIds = (Array.isArray(refereeRows) ? refereeRows : []).map((r: any) => r?.id).filter(Boolean);
    if (refereeIds.length > 0) {
      const { error: refereeDelErr } = await supabaseAdmin
        .from("referrals")
        .delete()
        .in("id", refereeIds);
      if (refereeDelErr) {
        console.error("❌ Referral delete (referee) failed during deactivation:", refereeDelErr.message || refereeDelErr);
        hadError = true;
      } else {
        referralsDeleted += refereeIds.length;
      }
    }
  }

  if (hasMore) {
    console.warn(
      "⚠️ Deactivation downline cleanup reached bounded batch cap; remaining rows require async drain via remove_agent_followers_batch / cleanup_orphaned_referrals_batch.",
      { refereesUnlinked, referralsDeleted }
    );
  }
  if (hadError) {
    console.error(
      "❌ Deactivation downline cleanup encountered one or more errors and stopped early.",
      { refereesUnlinked, referralsDeleted }
    );
  }
}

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
    let userProfileRes: any = await supabaseAdmin
      .from("users")
      .select('id, username, balance, country, referral_code, "profileImage", wallet_pin_hash, passphrase, wallet_pin_failed_attempts, wallet_pin_locked_until')
      .eq("email", emailLower)
      .maybeSingle();
    let hasLockCols = !userProfileRes?.error;
    if (
      userProfileRes?.error &&
      (isMissingColumnError(userProfileRes.error, "wallet_pin_failed_attempts") ||
        isMissingColumnError(userProfileRes.error, "wallet_pin_locked_until") ||
        isMissingColumnError(userProfileRes.error, "wallet_pin_hash"))
    ) {
      hasLockCols = false;
      if (isMissingColumnError(userProfileRes.error, "wallet_pin_hash")) {
        userProfileRes = await supabaseAdmin
          .from("users")
          .select('id, username, balance, country, referral_code, "profileImage", passphrase')
          .eq("email", emailLower)
          .maybeSingle();
      } else {
        userProfileRes = await supabaseAdmin
          .from("users")
          .select('id, username, balance, country, referral_code, "profileImage", wallet_pin_hash, passphrase')
          .eq("email", emailLower)
          .maybeSingle();
        if (
          userProfileRes?.error &&
          isMissingColumnError(userProfileRes.error, "wallet_pin_hash")
        ) {
          userProfileRes = await supabaseAdmin
            .from("users")
            .select('id, username, balance, country, referral_code, "profileImage", passphrase')
            .eq("email", emailLower)
            .maybeSingle();
        }
      }
    }
    const { data: userProfile, error: userProfileErr } = userProfileRes || {};
    if (userProfileErr) {
      console.error("❌ Error fetching user profile for deactivation:", userProfileErr);
      return NextResponse.json(
        { error: "Account deactivation is temporarily unavailable. Please try again shortly." },
        { status: 503 }
      );
    }
    if (!userProfile) {
      return NextResponse.json({ error: "Account not found." }, { status: 404 });
    }
    if (userProfile?.id) {
      primeUserIdCache(emailLower, String(userProfile.id));
    }

    // Security:
    // - If a Wallet PIN is configured, require the raw 4-digit PIN (never unlock token).
    // - If no Wallet PIN is configured:
    //   - Require setting up a Wallet PIN when balance > 0 (blocks silent forfeiture).
    //   - Otherwise (balance <= 0) require fresh step-up auth_time (<= 5 min, max 60s skew;
    //     never fall back to JWT `iat` or bare `loginAt`) so GDPR/App Store deletion works
    //     for PIN-less users while blocking hijacked-session silent deletion.
    const { resolveStoredWalletPinHash, verifyTransactionPin } = await import(
      "@/lib/security/walletPinHelper"
    );
    const storedPinHash = resolveStoredWalletPinHash(userProfile as any);
    if (storedPinHash) {
      const providedPin = body?.pin ?? body?.walletPin ?? body?.transactionPin ?? null;
      const directPinHash =
        typeof (userProfile as any)?.wallet_pin_hash === "string"
          ? (userProfile as any).wallet_pin_hash.trim()
          : "";
      const pinResult = await verifyTransactionPin({
        email: emailLower,
        pin: typeof providedPin === "string" ? providedPin : null,
        storedPinHash,
        usePassphraseFallback: !directPinHash,
        userId: userProfile?.id ? String(userProfile.id) : null,
        dbLockState:
          hasLockCols &&
          userProfile &&
          ("wallet_pin_failed_attempts" in userProfile || "wallet_pin_locked_until" in userProfile)
            ? {
                wallet_pin_failed_attempts: (userProfile as any).wallet_pin_failed_attempts,
                wallet_pin_locked_until: (userProfile as any).wallet_pin_locked_until,
              }
            : undefined,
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
    } else {
      const preAuthBalance = parseFloat(userProfile?.balance || 0);
      if (preAuthBalance > 0) {
        return NextResponse.json(
          {
            error:
              "Please set up your 4-digit Wallet PIN before deactivating an account with a remaining wallet balance.",
            code: "PIN_NOT_SET",
          },
          { status: 403 }
        );
      }

      const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;
      const STEP_UP_MAX_FUTURE_SKEW_MS = 60 * 1000;
      const nowMs = Date.now();
      const isStepUpAuthTimeFresh = (authTimeMs: number | null): boolean => {
        if (authTimeMs === null || !Number.isFinite(authTimeMs) || authTimeMs <= 0) return false;
        const ageMs = nowMs - authTimeMs;
        return ageMs >= -STEP_UP_MAX_FUTURE_SKEW_MS && ageMs <= STEP_UP_MAX_AGE_MS;
      };
      let stepUpVerified = false;
      const authHeader = req.headers.get("Authorization") || "";
      try {
        if (authHeader.toLowerCase().startsWith("bearer ")) {
          const token = authHeader.slice(7).trim();
          const parts = token.split(".");
          if (parts.length === 3 && /^[A-Za-z0-9_-]+$/.test(parts[1])) {
            const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
            if (claims && typeof claims === "object" && !Array.isArray(claims)) {
              const rawAuthTime = claims.auth_time;
              if (typeof rawAuthTime === "number" && Number.isFinite(rawAuthTime) && rawAuthTime > 0) {
                stepUpVerified = isStepUpAuthTimeFresh(rawAuthTime * 1000);
              }
            }
          }
        } else {
          const { auth0 } = await import("@/lib/auth0");
          const session =
            (await auth0.getSession().catch(() => null)) ||
            (await (auth0 as any).getSession(req).catch(() => null));
          const userObj = session?.user as Record<string, unknown> | undefined;
          if (userObj) {
            const rawAuthTimeSec = userObj.auth_time;
            const rawAuthTimeMs = userObj.authTime;
            const bestMs =
              rawAuthTimeSec !== undefined && rawAuthTimeSec !== null
                ? typeof rawAuthTimeSec === "number" && Number.isFinite(rawAuthTimeSec) && rawAuthTimeSec > 0
                  ? rawAuthTimeSec * 1000
                  : null
                : rawAuthTimeMs !== undefined && rawAuthTimeMs !== null
                ? typeof rawAuthTimeMs === "number" && Number.isFinite(rawAuthTimeMs) && rawAuthTimeMs > 0
                  ? rawAuthTimeMs
                  : null
                : null;
            stepUpVerified = isStepUpAuthTimeFresh(bestMs);
          }
        }
      } catch {
        stepUpVerified = false;
      }

      if (!stepUpVerified) {
        return NextResponse.json(
          {
            error:
              "Recent re-authentication required. Please sign in again (within the last 5 minutes) to deactivate your account.",
            code: "STEP_UP_AUTH_REQUIRED",
            reauthUrl: "/auth/login?prompt=login&max_age=0&returnTo=%2Flogged-in",
          },
          { status: 403 }
        );
      }
    }

    // Fail closed on pending withdrawal check (includes hold_review & pending_recon)
    try {
      const pendingUserId = userProfile?.id
        ? String(userProfile.id)
        : await resolveUserIdByEmail(emailLower);
      const pendingBaseQuery: any = supabaseAdmin
        .from("payments")
        .select("id");
      const pendingQuery: any = (
        pendingUserId
          ? pendingBaseQuery.eq("user_id", pendingUserId)
          : pendingBaseQuery.eq("user_email", emailLower)
      ).eq("type", "withdrawal");
      const pendingRes =
        typeof pendingQuery?.or === "function"
          ? await pendingQuery
              .or(
                "status.in.(pending,processing,queued,hold_review,pending_recon),metadata->>security_status.in.(hold_review,pending_recon)"
              )
              .limit(1)
          : typeof pendingQuery?.in === "function"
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

    console.log(`👤 Permanently deactivating and deleting account (Requested Pre-Lock Balance: ₦${currentBalance})`);

    // 1. Capture storage asset URLs BEFORE atomic DB deletion removes rows, then purge safely via ownership-checked storageCleaner
    const adUrlsToPurge: string[] = [];
    const newsUrlsToPurge: string[] = [];
    const avatarUrlToPurge: string | null =
      typeof userProfile?.profileImage === "string" && userProfile.profileImage.trim()
        ? userProfile.profileImage.trim()
        : null;
    let hadActiveAds = false;
    try {
      const [userAds, userActiveAds, userNews, userActiveNews] = await Promise.all([
        supabaseAdmin.from("adds").select("ad_media, custom_sponsor_logo").eq("user_email", emailLower),
        supabaseAdmin.from("addsactive").select("ad_media, custom_sponsor_logo").eq("user_email", emailLower),
        supabaseAdmin.from("news").select("image_url").eq("user_email", emailLower),
        supabaseAdmin.from("newsactive").select("image_url").eq("user_email", emailLower),
      ]);
      hadActiveAds = Array.isArray(userActiveAds.data) && userActiveAds.data.length > 0;

      [...(userAds.data || []), ...(userActiveAds.data || [])].forEach((ad: any) => {
        if (ad?.ad_media) adUrlsToPurge.push(String(ad.ad_media));
        if (ad?.custom_sponsor_logo) adUrlsToPurge.push(String(ad.custom_sponsor_logo));
      });

      [...(userNews.data || []), ...(userActiveNews.data || [])].forEach((item: any) => {
        if (item?.image_url && typeof item.image_url === "string") {
          newsUrlsToPurge.push(item.image_url.trim());
        }
      });
    } catch (storageErr) {
      console.warn("⚠️ Storage media path scan notice:", storageErr);
    }

    // 2. High-Speed Atomic Deletion: Try single-transaction PostgreSQL stored procedure first (~10ms)
    let rpcSucceeded = false;
    let rpcSavedAudienceCleaned = false;
    let rpcHasMoreSavedAudience = false;
    let rpcLedgerPseudonym: string | null = null;
    let rpcPreviousBalance: number | null = null;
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
          { error: "Cannot deactivate an active administrator account.", code: "ADMIN_PROTECTED" },
          { status: 403 }
        );
      }
      if (!rpcErr && rpcResult && (rpcResult as any).code === "LOCK_TIMEOUT") {
        return NextResponse.json(
          { error: "Your account is processing another action. Please try again in a few seconds." },
          { status: 409 }
        );
      }
      if (!rpcErr && rpcResult && (rpcResult as any).code === "PENDING_WITHDRAWAL") {
        return NextResponse.json(
          {
            error:
              "You have a pending or processing bank withdrawal. Please wait until it settles before deactivating your account.",
            pendingWithdrawal: true,
          },
          { status: 400 }
        );
      }
      if (!rpcErr && rpcResult && (rpcResult as any).code === "BALANCE_TOO_HIGH_FOR_FORFEITURE") {
        return NextResponse.json(
          {
            error: "BALANCE_TOO_HIGH_FOR_FORFEITURE",
            message:
              "Accounts with a wallet balance of ₦10,000 or more cannot be deactivated with forfeiture. Please withdraw your funds first.",
            balance: Number((rpcResult as any).balance ?? currentBalance),
          },
          { status: 400 }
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
        rpcLedgerPseudonym =
          typeof r.ledger_pseudonym === "string" && r.ledger_pseudonym.trim()
            ? r.ledger_pseudonym.trim()
            : null;
        if (r.previous_balance !== undefined && r.previous_balance !== null) {
          const parsedPrev = Number(r.previous_balance);
          if (Number.isFinite(parsedPrev) && parsedPrev >= 0) {
            rpcPreviousBalance = Math.round(parsedPrev * 100) / 100;
          }
        }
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

    const effectivePseudonym = rpcSucceeded && rpcLedgerPseudonym ? rpcLedgerPseudonym : pseudonym;

    if (!rpcSucceeded) {
      // C-2 parity with Edge: NEVER let fallback deletion bypass active admin_roles / env admin protection
      const adminGuard = await checkProtectedAdminWeb(emailLower);
      if (adminGuard.protected) {
        return NextResponse.json(
          { error: "Cannot deactivate an active administrator account.", code: "ADMIN_PROTECTED" },
          { status: 403 }
        );
      }
      if (adminGuard.unavailable) {
        return NextResponse.json(
          { error: "Unable to verify account protection status right now. Please try again shortly." },
          { status: 503 }
        );
      }

      // Capture bounded graph edges before deletion so caches can be purged precisely
      const [upRow, downRows, mutualRows] = await Promise.all([
        supabaseAdmin.from("referrals").select("referrer_email").eq("referee_email", emailLower).maybeSingle(),
        supabaseAdmin.from("referrals").select("referee_email").eq("referrer_email", emailLower).limit(5000),
        supabaseAdmin.from("users").select("email, mutuals, mutual_count").contains("mutuals", [emailLower]).limit(1000),
      ]);
      graph.referrerEmail = upRow.data?.referrer_email ? String(upRow.data.referrer_email).toLowerCase() : null;
      graph.refereeEmails = (downRows.data || []).map((r: any) => String(r.referee_email).toLowerCase());
      graph.mutualHolderEmails = Array.from(
        new Set((mutualRows.data || []).map((r: any) => String(r.email || "").toLowerCase()).filter(Boolean))
      );

      for (const holder of mutualRows.data || []) {
        const holderEmail = String(holder?.email || "").trim();
        if (!holderEmail || !Array.isArray(holder.mutuals)) continue;
        const nextMutuals = holder.mutuals.filter(
          (e: string) => String(e).toLowerCase().trim() !== emailLower
        );
        const { error: mutErr } = await supabaseAdmin
          .from("users")
          .update({
            mutuals: nextMutuals,
            mutual_count: nextMutuals.length,
          })
          .eq("email", holderEmail);
        if (mutErr) {
          console.error("❌ Deactivation mutuals update error:", mutErr.message || mutErr);
        }
      }

      const targetUserId = userProfile?.id ? String(userProfile.id).trim() : null;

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
          console.error("❌ Deactivation pseudonymisation rejected:", r.reason);
        } else if (r.value?.error) {
          console.error("❌ Deactivation pseudonymisation DB error:", r.value.error.message || r.value.error);
        }
      }

      const mutableDeleteResults = await Promise.allSettled([
        supabaseAdmin.from("adds").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("addsactive").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        ...(targetUserId ? [supabaseAdmin.from("addsactive").delete().eq("user_id", targetUserId)] : []),
        supabaseAdmin.from("completed_ads").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("addscompleted").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("bidded_ads").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("news").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("newsactive").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("bidded_highlights").delete().or(`user_email.eq.${emailLower},email.eq.${emailLower}`),
        supabaseAdmin.from("notifications").delete().eq("user_email", emailLower),
        ...(targetUserId ? [supabaseAdmin.from("notifications").delete().eq("user_id", targetUserId)] : []),
        supabaseAdmin.from("ad_impressions").delete().eq("user_email", emailLower),
        ...(targetUserId ? [supabaseAdmin.from("ad_impressions").delete().eq("user_id", targetUserId)] : []),
        supabaseAdmin.from("read_announcements").delete().eq("user_email", emailLower),
        supabaseAdmin.from("help_tickets").delete().eq("user_email", emailLower),
        supabaseAdmin.from("user_sessions").delete().eq("user_email", emailLower),
        supabaseAdmin.from("user_security_events").delete().eq("user_email", emailLower),
        supabaseAdmin.from("user_monetization_daily").delete().eq("user_email", emailLower),
        supabaseAdmin.from("language_requests").delete().eq("user_email", emailLower),
        supabaseAdmin.from("ad_inquiry_outcomes").delete().eq("user_email", emailLower),
        supabaseAdmin.from("ad_pitch_requests").delete().or(`buyer_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
        supabaseAdmin.from("ad_reports").delete().or(`reporter_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
        supabaseAdmin.from("blocked_advertisers").delete().or(`reporter_email.eq.${emailLower},advertiser_email.eq.${emailLower}`),
        supabaseAdmin.from("blocked_ads").delete().eq("reporter_email", emailLower),
        supabaseAdmin.from("completed_ads_ratings").delete().eq("advertiser_email", emailLower),
        supabaseAdmin.from("newsletter_subscribers").delete().eq("email", emailLower),
      ]);
      for (const r of mutableDeleteResults) {
        if (r.status === "rejected") {
          console.error("❌ Deactivation table cleanup rejected:", r.reason);
        } else if (r.value?.error) {
          console.error("❌ Deactivation table cleanup DB error:", r.value.error.message || r.value.error);
        }
      }

      await cleanupDownlinesBounded(emailLower, (userProfile as any)?.referral_code);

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
        const targetUserIds = await resolveUserIdsByEmails(Array.from(notifySet.keys())).catch(
          () => new Map<string, string>()
        );
        const rows = Array.from(notifySet.entries()).map(([targetEmail, n]) => {
          const targetUid = targetUserIds.get(targetEmail);
          return {
            user_email: targetEmail,
            ...(targetUid ? { user_id: targetUid } : {}),
            title: n.title,
            message: n.message,
            read: false,
            is_global: false,
          };
        });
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

    // 2c. Record voluntary balance forfeiture strictly AFTER atomic deletion / fallback
    //     succeeds so ADMIN_PROTECTED / LOCK_TIMEOUT / DEACTIVATION_FAILED / 503 / 500
    //     never create orphaned forfeited_balances, reconciliation, or admin alert rows.
    const forfeitedAmount =
      rpcSucceeded && rpcPreviousBalance !== null ? rpcPreviousBalance : currentBalance;
    if (forfeitedAmount > 0) {
      try {
        const username = userProfile?.username || "user";
        const amountKobo = Math.round(forfeitedAmount * 100);

        const { error: forfeitErr } = await supabaseAdmin
          .from("forfeited_balances")
          .insert([{
            user_email: effectivePseudonym,
            username: null,
            amount: forfeitedAmount,
            currency: "NGN",
            reason: `Account deactivation forfeiture — Platform Payment Rail & Maintenance Fee (Balance: ₦${forfeitedAmount.toFixed(2)})`,
            status: "PENDING",
          }]);

        if (forfeitErr) {
          console.warn("⚠️ Warning: Could not insert into forfeited_balances:", forfeitErr.message);
        }

        // Notify all system administrators (env + users admin flags + active admin_roles)
        const envAdminEmails = [
          process.env.ADMIN_EMAIL || "",
          process.env.SUPER_ADMIN_EMAIL || "",
        ]
          .join(",")
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean);

        const [dbAdminsRes, rbacAdminsRes] = await Promise.all([
          Promise.resolve(
            supabaseAdmin
              .from("users")
              .select("email")
              .or("is_admin.eq.true,role.eq.admin")
          ).catch(() => ({ data: [] })),
          Promise.resolve(
            (() => {
              const q: any = supabaseAdmin.from("admin_roles").select("email");
              return typeof q?.eq === "function"
                ? q.eq("is_active", true)
                : { data: [] };
            })()
          ).catch(() => ({ data: [] })),
        ]);

        const allAdminEmails = Array.from(
          new Set([
            ...envAdminEmails,
            ...(((dbAdminsRes as any)?.data || [])
              .map((a: any) => String(a?.email || "").toLowerCase().trim())
              .filter(Boolean)),
            ...(((rbacAdminsRes as any)?.data || [])
              .map((a: any) => String(a?.email || "").toLowerCase().trim())
              .filter(Boolean)),
          ])
        );

        if (allAdminEmails.length > 0) {
          const formattedBal = new Intl.NumberFormat("en-NG", {
            style: "currency",
            currency: "NGN",
          }).format(forfeitedAmount);
          const safeHandle = `@${String(username || "user").replace(/@.*$/, "")}`;
          const adminUserIds = await resolveUserIdsByEmails(allAdminEmails).catch(
            () => new Map<string, string>()
          );
          const notificationRows = allAdminEmails.map((adminEmail) => {
            const adminUid = adminUserIds.get(adminEmail);
            return {
              user_email: adminEmail,
              ...(adminUid ? { user_id: adminUid } : {}),
              title: "Forfeited Balance: Account Deactivated",
              message: `User ${safeHandle} has deactivated their account and forfeited ${formattedBal}. This amount is queued for resolution to the platform treasury in the Admin Dashboard.`,
            };
          });

          try {
            await supabaseAdmin.from("notifications").insert(notificationRows);
          } catch (nErr) {
            console.warn("⚠️ Warning: Failed to send admin notifications for forfeited balance:", nErr);
          }
        }

        // Record FLAGGED reconciliation entry (credits=0, debits=amount, variance=-amount)
        // matching Edge deactivation.ts verbatim: user liability is extinguished while the
        // PENDING forfeiture awaits admin resolution into platform treasury.
        try {
          await supabaseAdmin.from("system_reconciliation_logs").insert([{
            status: "FLAGGED",
            total_credits_kobo: 0,
            total_debits_kobo: amountKobo,
            variance_kobo: -amountKobo,
            notes: "Voluntary account deactivation balance forfeiture awaiting admin resolution to platform treasury.",
          }]);
        } catch {}
      } catch (forfeitProcessingErr) {
        console.error("❌ Error tracking forfeited balance during deactivation:", forfeitProcessingErr);
      }
    }

    // 3. Purge Captured Storage Files (with cross-user ownership verification), Set Redis Tombstone & Invalidate All Caches Instantly
    const ownerUserId = userProfile?.id ? String(userProfile.id).trim() : undefined;
    const storageCleanupTasks: Promise<unknown>[] = [];
    if (avatarUrlToPurge) {
      storageCleanupTasks.push(
        purgeStorageMedia(avatarUrlToPurge, "dp", emailLower, ownerUserId).catch(() => {}),
        purgeStorageMedia(avatarUrlToPurge, "avatars", emailLower, ownerUserId).catch(() => {})
      );
    }
    if (adUrlsToPurge.length > 0) {
      storageCleanupTasks.push(purgeStorageMedia(adUrlsToPurge, "ad-media", emailLower, ownerUserId).catch(() => {}));
    }
    if (newsUrlsToPurge.length > 0) {
      storageCleanupTasks.push(purgeStorageMedia(newsUrlsToPurge, "news", emailLower, ownerUserId).catch(() => {}));
    }

    const cleanUsername = userProfile?.username
      ? String(userProfile.username).toLowerCase().trim().replace(/^@/, "")
      : "";

    await Promise.allSettled([
      ...storageCleanupTasks,
      purgeDeletedUserFromAgentCaches({ email: emailLower, ...graph }),
      hadActiveAds
        ? import("@/lib/ads/savedAudienceServer")
            .then((m) => m.invalidateActiveRetargetAdvertisersCache?.())
            .catch(() => {})
        : Promise.resolve(),
      // GDPR erasure of compact Saved Audience history (decrements stats shards safely; non-fatal if pending migration)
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
      // Upsert voluntary tombstone + keyed HMAC pseudonym mapping for stale-session revocation & legal/financial audit traceability.
      // When deactivate_user_atomic succeeded, preserve its authoritative ledger_pseudonym so SQL mapping stays intact.
      upsertDeactivatedTombstone(emailLower, "voluntary_deactivation", effectivePseudonym),
      (async () => {
        let clickhouseMod: Record<string, any> | null = null;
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
          clickhouseMod = (await import("@/lib/clickhouse")) as Record<string, any>;
          if (typeof clickhouseMod.deleteClickHouseUserData === "function") {
            const erased = await clickhouseMod.deleteClickHouseUserData(emailLower);
            if (erased === false) {
              const userHash = await persistDeferredErasure(clickhouseMod);
              console.error(
                JSON.stringify({
                  level: "error",
                  severity: "CRITICAL",
                  event: "clickhouse_user_erasure_deferred",
                  source: "profile_deactivate",
                  has_hash: Boolean(userHash),
                  ts: new Date().toISOString(),
                })
              );
            }
          }
        } catch (chErr: any) {
          const userHash = await persistDeferredErasure(clickhouseMod);
          console.error(
            JSON.stringify({
              level: "error",
              severity: "CRITICAL",
              event: "clickhouse_user_erasure_exception",
              source: "profile_deactivate",
              has_hash: Boolean(userHash),
              error: String(chErr?.message || chErr || "unknown")
                .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[REDACTED_EMAIL]")
                .slice(0, 200),
              ts: new Date().toISOString(),
            })
          );
        }
      })(),
      (async () => {
        try {
          const eventPseudoHex =
            /^deleted_(?:hmac|anon)_([0-9a-f]{32,64})$/.exec(effectivePseudonym)?.[1]?.slice(0, 32) ||
            pseudonym.slice(13, 45);
          await supabaseAdmin.from("account_deactivation_events").insert({
            user_pseudonym: `deact_${eventPseudoHex}`,
            forfeited_amount: forfeitedAmount > 0 ? forfeitedAmount : 0,
          });
        } catch {}
      })(),
      recordLiveTimeseriesTick("deactivations", 1).catch(() => {}),
      redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000),
      typeof (redisConnection as any).sadd === "function"
        ? (redisConnection as any).sadd("deactivated:users", emailLower).catch(() => {})
        : Promise.resolve(),
      redisConnection.set(`revoked_before:${emailLower}`, String(Date.now()), "EX", 2592000),
      redisConnection.set(`wallet_unlock_revoked_before:${emailLower}`, String(Date.now()), "EX", 600),
      (async () => {
        try {
          const fn = authHelper.invalidateAuthStatusCache;
          if (typeof fn === "function") await fn(emailLower);
        } catch {}
      })(),
      invalidateUserNotificationCaches(emailLower),
      invalidateCachedProfile(emailLower),
      evictUserIdCache(emailLower),
      invalidateAllHighlights(),
      redisConnection.del(`auth:status:${emailLower}`),
      redisConnection.del(`user:profile:${emailLower}`),
      redisConnection.del(`profile:${emailLower}`),
      redisConnection.del(`user:recipient:email:${emailLower}`),
      ...(cleanUsername ? [redisConnection.del(`user:recipient:username:${cleanUsername}`)] : []),
      redisConnection.del(`campaigns:${emailLower}`),
      (async () => {
        let feedKeys = [
          `feed:ad_ids:${emailLower}`,
          `feed:ads:${emailLower}`,
          `feed:profiles:${emailLower}`,
        ];
        try {
          const { resolveUserFeedCacheKeys } = await import("@/lib/feed/categoryPoolKeys");
          feedKeys = await resolveUserFeedCacheKeys(redisConnection as any, emailLower);
        } catch {}
        await Promise.all(feedKeys.map((k) => redisConnection.del(k)));
      })(),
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
      redisConnection.del(`user:live_atw_score:v2:${emailLower}`),
      redisConnection.del(`user:cooldown:${emailLower}`),
      redisConnection.del(`active:touch:${emailLower}`),
      redisConnection.del(`wallet_pin_fail:${emailLower}`),
      redisConnection.del(`wallet_pin_reset_fail:${emailLower}`),
      redisConnection.del(`atw:${emailLower}`),
      redisConnection.del(`rate:feed:${emailLower}`),
      redisConnection.del(`user:${emailLower}`),
      redisConnection.del("public:member_count:v1"),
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
