import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import * as authHelper from "@/lib/authHelper";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { invalidateCachedProfile, setCachedProfile } from "@/lib/utils/cache";
import { isDefaultProviderAvatar } from "@/lib/utils/avatar";
import { encryptSensitiveField } from "@/lib/security/piiCrypto";
import {
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
} from "@/lib/utils/monetizationStatus";
import type { DashboardProfileResult, SessionLike } from "@/lib/getUserProfileForDashboard";

export async function checkDashboardAccountAccess(
  email: string
): Promise<DashboardProfileResult | null> {
  let getAccountAccessStatusFn: typeof authHelper.getAccountAccessStatus | undefined;
  let isEmailPermanentlyBannedFn: typeof authHelper.isEmailPermanentlyBanned | undefined;
  let isEmailDeactivatedFn: typeof authHelper.isEmailDeactivated | undefined;
  try {
    getAccountAccessStatusFn = authHelper.getAccountAccessStatus;
  } catch {}
  try {
    isEmailPermanentlyBannedFn = authHelper.isEmailPermanentlyBanned;
  } catch {}
  try {
    isEmailDeactivatedFn = authHelper.isEmailDeactivated;
  } catch {}

  if (typeof getAccountAccessStatusFn === "function") {
    const accessStatus = await getAccountAccessStatusFn(email);
    if (accessStatus.state === "perm_banned" || accessStatus.state === "temp_blocked") {
      await invalidateCachedProfile(email).catch(() => {});
      return {
        blockedAccount: accessStatus,
        error: accessStatus.message || "Your account is currently blocked from accessing Paayh.",
      };
    }
    if (accessStatus.state === "deactivated") {
      await invalidateCachedProfile(email).catch(() => {});
      return {
        error: "Account has been permanently deactivated.",
        redirectUrl: "/auth/logout",
      };
    }
  } else {
    if (typeof isEmailPermanentlyBannedFn === "function" && (await isEmailPermanentlyBannedFn(email))) {
      await invalidateCachedProfile(email).catch(() => {});
      return {
        blockedAccount: {
          state: "perm_banned",
          blocked: true,
          blockType: "permanent",
          message: "Your account has been permanently blocked from accessing Paayh.",
        },
        error: "Account has been permanently banned.",
      };
    }

    if (typeof isEmailDeactivatedFn === "function" && (await isEmailDeactivatedFn(email))) {
      await invalidateCachedProfile(email).catch(() => {});
      return {
        error: "Account has been permanently deactivated.",
        redirectUrl: "/auth/logout",
      };
    }
  }

  return null;
}

export async function fetchDashboardUserFromDb(
  email: string,
  profileColumns: string,
  baselineColumns: string
): Promise<{ user: any; dbError: any }> {
  let dbData: any = null;
  let dbError: any = null;
  const maxAttempts = 3;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      // Query users table with exact B-tree indexed email equality and priority on established profiles
      const res = await supabaseAdmin
        .from("users")
        .select(profileColumns)
        .eq("email", email)
        .order("has_updated_profile", { ascending: false, nullsFirst: false })
        .limit(2);

      if (res.error) {
        const fallback = await supabaseAdmin
          .from("users")
          .select(baselineColumns)
          .eq("email", email)
          .limit(2);

        if (fallback.data && fallback.data.length > 0) {
          const chosen =
            fallback.data.find((u: any) => u.country && u.country !== "PLACEHOLDER") || fallback.data[0];
          dbData = chosen as any;
          dbError = null;
          break;
        } else {
          dbError = fallback.error || res.error;
        }
      } else if (res.data && res.data.length > 0) {
        const chosen = res.data.find((u: any) => u.country && u.country !== "PLACEHOLDER") || res.data[0];
        dbData = chosen as any;
        dbError = null;
        break;
      } else {
        // User truly not in DB
        dbData = null;
        dbError = null;
        break;
      }
    } catch (err: any) {
      dbError = err;
      console.warn(`⚠️ Supabase profile fetch attempt ${attempt + 1} encountered exception:`, err?.message || err);
    }

    if (attempt < maxAttempts - 1) {
      await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }

  return { user: dbData, dbError };
}

export async function reconcileDashboardUserStatus(params: {
  email: string;
  user: any;
  prefetchedLiveClicksStr: string | null;
  prefetchedCooldownStr: string | null;
  dbFetchedProfile: boolean;
}): Promise<DashboardProfileResult | null> {
  const { email, user, prefetchedLiveClicksStr, prefetchedCooldownStr, dbFetchedProfile } = params;

  const acctStatus = String(user.ad_account_status || "").toLowerCase().trim();
  if (acctStatus === "perm_banned" || acctStatus === "banned") {
    await invalidateCachedProfile(email).catch(() => {});
    if (isRedisReady()) {
      await redisConnection.set(`perm_banned:${email}`, "1", "EX", 315360000).catch(() => {});
      await redisConnection.del(`auth:status:${email}`).catch(() => {});
    }
    return {
      error: "Account has been permanently banned.",
      redirectUrl: "/auth/logout?reason=perm_banned",
    };
  }

  if (acctStatus === "deactivated") {
    await invalidateCachedProfile(email).catch(() => {});
    if (isRedisReady()) {
      await redisConnection.set(`deactivated:${email}`, "1", "EX", 2592000).catch(() => {});
      await redisConnection.del(`auth:status:${email}`).catch(() => {});
    }
    return {
      error: "Account has been permanently deactivated.",
      redirectUrl: "/auth/logout",
    };
  }

  let profileMutatedDuringReconcile = false;
  const hasCancelled = isCancelledMonetizationFlag(user.has_cancelled_monetization);
  const explicitlyDisabled = isExplicitlyDisabledMonetized(user.monetized);
  if (prefetchedLiveClicksStr && !hasCancelled) {
    const liveClicks = Number(prefetchedLiveClicksStr) || 0;
    if (liveClicks > (user.monetization_clicks || 0)) {
      user.monetization_clicks = liveClicks;
      profileMutatedDuringReconcile = true;
    }
  }
  if (hasCancelled) {
    if (user.monetized !== false) {
      user.monetized = false;
      profileMutatedDuringReconcile = true;
    }
  } else if (!explicitlyDisabled && (user.monetization_clicks || 0) >= 500) {
    if (user.monetized !== true && user.monetized !== "true") {
      user.monetized = true;
      profileMutatedDuringReconcile = true;
    }
  }

  // Write profile cache AFTER banning checks and AFTER live monetization reconciliation
  // so /api/earn never reads raw un-reconciled DB `monetized: false` when clicks >= 500.
  if (dbFetchedProfile || profileMutatedDuringReconcile) {
    await setCachedProfile(email, user);
  }
  if (prefetchedCooldownStr) {
    try {
      const parsedCooldown = JSON.parse(prefetchedCooldownStr);
      if (parsedCooldown?.cooldownUntil && new Date(parsedCooldown.cooldownUntil).getTime() > Date.now()) {
        user.cooldown_until = parsedCooldown.cooldownUntil;
        user.cooldown_type = parsedCooldown.cooldownType || "pacing_15m";
      }
    } catch {}
  } else if (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now()) {
    user.cooldown_until = user.suspended_until;
    user.cooldown_type = "review_hours";
  }

  return null;
}

export async function autoProvisionDashboardUser(
  email: string,
  session: SessionLike | null | undefined,
  baselineColumns: string
): Promise<any | null> {
  console.log(`👤 User not found in database. Auto-provisioning profile for: ${email}`);
  const sessionUser = session?.user;
  const givenName = String(sessionUser?.given_name || sessionUser?.name || email.split("@")[0] || "User").trim();
  const familyName = String(sessionUser?.family_name || "").trim();
  const encryptedFirstName = encryptSensitiveField(givenName) || givenName;
  const encryptedLastName = familyName ? encryptSensitiveField(familyName) || familyName : "";
  const rawPicture = typeof sessionUser?.picture === "string" ? (sessionUser.picture as string) : "";
  const profileImage = isDefaultProviderAvatar(rawPicture) ? "" : rawPicture;
  const business_name = typeof sessionUser?.business_name === "string" ? (sessionUser.business_name as string) : "";

  const timestamp = Date.now();
  const rand = Math.floor(Math.random() * 1000000);
  const dummyPhone = `PLACEHOLDER_PHONE_${timestamp}_${rand}`;
  const dummyPassphrase = `PLACEHOLDER_PASS_${timestamp}_${rand}`;

  let provisionSucceeded = false;
  let resolvedUser: any = null;

  // Try RPC auto-provisioning first
  try {
    const { error: insertError } = await supabaseAdmin.rpc("auto_provision_user", {
      p_email: email,
      p_first_name: encryptedFirstName,
      p_last_name: encryptedLastName,
      p_profile_image: profileImage,
      p_business_name: business_name,
      p_phone: dummyPhone,
      p_passphrase: dummyPassphrase,
    });

    if (!insertError) {
      provisionSucceeded = true;
    } else {
      const errDetail = {
        message: insertError.message || "(no message)",
        code: insertError.code || "(no code)",
        details: insertError.details || "(no details)",
        hint: insertError.hint || "(no hint)",
      };
      console.warn("⚠️ Auto-provisioning RPC failed:", JSON.stringify(errDetail));
    }
  } catch (rpcErr: any) {
    console.warn("⚠️ Auto-provisioning RPC network exception:", rpcErr?.message || rpcErr);
  }

  if (!provisionSucceeded) {
    // Attempt resilient direct insert fallback into public.users
    console.log(`🔄 Attempting direct table insert fallback for: ${email}`);
    try {
      const { error: directInsertError } = await supabaseAdmin.from("users").insert({
        email,
        username: email,
        business_name,
        firstName: encryptedFirstName,
        lastName: encryptedLastName,
        profileImage,
        dob: "1970-01-01",
        country: "PLACEHOLDER",
        state: "PLACEHOLDER",
        location: "PLACEHOLDER",
        phone: dummyPhone,
        passphrase: dummyPassphrase,
        industry: [],
        interest: [],
        behavior: [],
        lifestyle: [],
        personality: [],
        intl_travel: false,
        local_travel: false,
        balance: 0.0,
        withdrawal: 0.0,
        mutual_count: 0,
        mutuals: [],
        monetized: false,
      });

      if (!directInsertError) {
        provisionSucceeded = true;
      } else {
        const directErrDetail = {
          message: directInsertError.message || "(no message)",
          code: directInsertError.code || "(no code)",
          details: directInsertError.details || "(no details)",
          hint: directInsertError.hint || "(no hint)",
        };
        console.warn("⚠️ Direct fallback insert warning:", JSON.stringify(directErrDetail));

        // Check if user actually exists despite the error (e.g. race condition / unique constraint collision)
        const { data: existingUser } = await supabaseAdmin
          .from("users")
          .select(baselineColumns)
          .eq("email", email)
          .maybeSingle();

        if (existingUser) {
          console.log(`✅ User was resolved after insert conflict for: ${email}`);
          resolvedUser = existingUser;
          await setCachedProfile(email, resolvedUser);
        }
      }
    } catch (directErr: any) {
      console.warn("⚠️ Direct fallback insert network exception:", directErr?.message || directErr);
    }
  }

  if (provisionSucceeded && isRedisReady()) {
    redisConnection.del("public:member_count:v1").catch(() => {});
  }

  // Auto-grant free sign-up ad credit (with referral-nudge notification) if enabled in Admin
  if (provisionSucceeded && typeof (supabaseAdmin as any).rpc === "function") {
    try {
      const grantRes: any = await Promise.resolve(
        (supabaseAdmin as any).rpc("grant_new_signup_ad_credit_if_enabled", {
          p_user_email: email,
          p_referral_code: resolvedUser?.referral_code || null,
        })
      );
      if (grantRes?.data?.granted === true) {
        const [{ invalidateUserNotificationCaches }, { invalidateCachedUserAdCredit }] =
          await Promise.all([
            import("@/lib/notifications/notificationCache"),
            import("@/lib/ads/adCreditCache"),
          ]);
        await Promise.allSettled([
          invalidateUserNotificationCaches(email),
          invalidateCachedUserAdCredit(email),
        ]);
      }
    } catch {
      // Non-blocking: never fail account creation if credit migration isn't applied yet
    }
  }

  return resolvedUser;
}

export async function enforceDormantInactivityForfeiture(email: string, user: any): Promise<void> {
  if (!user.last_active_at || isExemptFromBarriersAndInactivity(email, user as any)) {
    return;
  }
  const acctStatus = String(user.ad_account_status || "").toLowerCase().trim();
  if (acctStatus === "deactivated" || acctStatus === "perm_banned" || acctStatus === "banned") {
    return;
  }
  const lastActiveMs = new Date(user.last_active_at).getTime();
  if (Number.isNaN(lastActiveMs)) return;

  const daysInactive = Math.max(0, Math.floor((Date.now() - lastActiveMs) / (1000 * 60 * 60 * 24)));
  const bal = Number(user.balance || 0);
  if (daysInactive >= 60 && bal > 0) {
    try {
      const { isProtectedAdminAccount } = await import("@/lib/security/adminRbac");
      if (await isProtectedAdminAccount(email)) {
        return;
      }

      // Guard against pending/processing/held withdrawals (fail closed on lookup error)
      const pendingQuery: any = supabaseAdmin
        .from("payments")
        .select("id")
        .eq("user_email", email.toLowerCase().trim())
        .eq("type", "withdrawal");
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
      if (pendingRes?.error || (Array.isArray(pendingRes?.data) && pendingRes.data.length > 0)) {
        return;
      }

      const { data: singleForfeitData, error: singleForfeitErr } = await supabaseAdmin.rpc(
        "forfeit_single_dormant_user_60_days",
        { p_email: email }
      );
      if (singleForfeitErr) {
        // Atomic conditional balance zeroing (never blindly zeroing on stale snapshot,
        // concurrent re-activation, or concurrent permanent ban/deactivation).
        const sixtyDaysAgoIso = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
        const emailLower = email.toLowerCase().trim();
        let updQuery: any = supabaseAdmin
          .from("users")
          .update({
            balance: 0,
            monetized: "false",
            monetization_clicks: 0,
            atw_tier: "ATW1",
          })
          .eq("email", emailLower)
          .eq("balance", bal)
          .gt("balance", 0);
        if (typeof updQuery?.lt === "function") {
          updQuery = updQuery.lt("last_active_at", sixtyDaysAgoIso);
        }
        if (typeof updQuery?.or === "function") {
          updQuery = updQuery.or(
            "ad_account_status.is.null,ad_account_status.not.in.(perm_banned,banned,deactivated)"
          );
        }
        const updRes =
          typeof updQuery?.select === "function" ? await updQuery.select("id") : await updQuery;
        const updatedRows = Array.isArray(updRes?.data) ? updRes.data : [];
        if (updRes?.error || updatedRows.length === 0) {
          return;
        }
        const nowIso = new Date().toISOString();
        await supabaseAdmin
          .from("forfeited_balances")
          .insert({
            user_email: emailLower,
            username: user.username || null,
            amount: bal,
            currency: "NGN",
            reason: "60-day dormant inactivity forfeiture",
            status: "PENDING",
            created_at: nowIso,
          })
          .then(
            () => {},
            () => {}
          );
      } else if (
        singleForfeitData &&
        typeof singleForfeitData === "object" &&
        (singleForfeitData as any).forfeited !== true
      ) {
        return;
      }

      user.balance = 0;
      user.monetized = false;
      user.monetization_clicks = 0;
      await invalidateCachedProfile(email);
      if (typeof authHelper.invalidateAuthStatusCache === "function") {
        await authHelper.invalidateAuthStatusCache(email).catch(() => {});
      }
    } catch {}
  }
}
