import { NextRequest, NextResponse } from "next/server";
import * as authHelper from "@/lib/authHelper";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import * as cacheUtils from "@/lib/utils/cache";
import { getCachedProfile, setCachedProfile } from "@/lib/utils/cache";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { decryptProfilePII, encryptSensitiveField, maskPhoneNumber } from "@/lib/security/piiCrypto";
import {
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
} from "@/lib/utils/monetizationStatus";

import { acquireAgentShardFlushSlot } from "@/lib/agent/agentNetwork";

export const dynamic = "force-dynamic";

let useBaselineProfileColumnsUntil = 0;
let useAdminRoleColumnsDisabledUntil = 0;

function sanitizeProfileResponse(rawUser: Record<string, any> | null, emailLower?: string) {
  if (!rawUser) return null;
  const decrypted = decryptProfilePII(rawUser);
  if (!decrypted) return null;
  const cleanField = (val: unknown) =>
    typeof val === "string" && /^enc:v[12]:/i.test(val.trim()) ? "" : val;
  const targetEmail = (emailLower || decrypted.email || "").toLowerCase().trim();
  const isAdminFlag =
    Boolean(decrypted.is_admin || decrypted.role === "admin") ||
    Boolean(targetEmail && typeof authHelper.isAdminEmail === "function" && authHelper.isAdminEmail(targetEmail));
  if (typeof decrypted.phone === "string" && decrypted.phone.trim() !== "") {
    const masked = maskPhoneNumber(decrypted.phone);
    return {
      ...decrypted,
      firstName: cleanField(decrypted.firstName),
      lastName: cleanField(decrypted.lastName),
      phone: masked,
      phone_masked: masked,
      has_phone: true,
      is_admin: isAdminFlag,
    };
  }
  return {
    ...decrypted,
    firstName: cleanField(decrypted.firstName),
    lastName: cleanField(decrypted.lastName),
    is_admin: isAdminFlag,
  };
}

async function applyLiveMonetizationAndCooldown(
  user: Record<string, any>,
  emailLower: string,
  liveClicksKey: string
): Promise<void> {
  const hasCancelled = isCancelledMonetizationFlag(user.has_cancelled_monetization);
  const explicitlyDisabled = isExplicitlyDisabledMonetized(user.monetized);

  if (isRedisReady()) {
    try {
      const [liveVal, cooldownRaw] = await Promise.all([
        redisConnection.get(liveClicksKey),
        redisConnection.get(`user:cooldown:${emailLower}`),
      ]);
      if (liveVal !== null && liveVal !== undefined && !hasCancelled) {
        const liveClicks = Number(liveVal) || 0;
        user.monetization_clicks = Math.max(Number(user.monetization_clicks) || 0, liveClicks);
        if (!explicitlyDisabled && user.monetization_clicks >= 500) {
          user.monetized = "true";
        }
      } else if (!hasCancelled && !explicitlyDisabled && Number(user.monetization_clicks || 0) >= 500) {
        user.monetized = "true";
      }
      if (cooldownRaw) {
        const parsedCooldown = JSON.parse(cooldownRaw);
        if (parsedCooldown?.cooldownUntil && new Date(parsedCooldown.cooldownUntil).getTime() > Date.now()) {
          user.cooldown_until = parsedCooldown.cooldownUntil;
          user.cooldown_type = parsedCooldown.cooldownType || "pacing_15m";
        }
      } else if (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now()) {
        user.cooldown_until = user.suspended_until;
        user.cooldown_type = "review_hours";
      }
    } catch {}
  } else if (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now()) {
    user.cooldown_until = user.suspended_until;
    user.cooldown_type = "review_hours";
  }

  if (hasCancelled) {
    user.monetized = false;
  } else if (!explicitlyDisabled && Number(user.monetization_clicks || 0) >= 500) {
    user.monetized = "true";
  }
}

async function evaluateInactivitySafely(user: Record<string, any>, emailLower: string): Promise<void> {
  // Note: 60-day dormant balance forfeiture runs via scheduled pg_cron / database-cleanup,
  // never inline inside user GET /api/profile (prevents full-table scan locks at 500M+ users).
  const activityTracker = await import("@/lib/utils/activityTracker");
  try {
    const activityRes = await activityTracker.touchUserActivity?.(emailLower, user);
    if (activityRes?.isDeMonetized) {
      if (!isExplicitlyDisabledMonetized(user.monetized)) {
        user.monetized = "false";
      }
      user.monetization_clicks = 0;
      user.atw_tier = "ATW1";
      user.attention_worth_score = 0.1;
    }
  } catch {}
}

export async function GET(req: NextRequest) {
  try {
    let email: string | null = null;
    let getEmailWithBlockInfoFn: typeof authHelper.getAuthenticatedEmailWithBlockInfo | undefined;
    try {
      getEmailWithBlockInfoFn = authHelper.getAuthenticatedEmailWithBlockInfo;
    } catch {}
    if (typeof getEmailWithBlockInfoFn === "function") {
      const authRes = await getEmailWithBlockInfoFn(req, {
        allowMobileHeader: true,
      });
      if (authRes.blocked) {
        return NextResponse.json(
          {
            code: "ACCOUNT_BLOCKED",
            blocked: true,
            blockType: authRes.blocked.blockType || "permanent",
            blockedUntil: authRes.blocked.blockedUntil ?? null,
            reason: authRes.blocked.reason ?? null,
            error:
              authRes.blocked.message ||
              "Your account is currently blocked from accessing Paayh.",
          },
          { status: 403 }
        );
      }
      email = authRes.email;
    } else {
      email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    }

    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();

    // Fail closed permanently for deactivated / deleted accounts (never resurrect via stale sessions)
    let isEmailDeactivatedFn: typeof authHelper.isEmailDeactivated | undefined;
    try {
      isEmailDeactivatedFn = authHelper.isEmailDeactivated;
    } catch {}
    if (typeof isEmailDeactivatedFn === "function" && (await isEmailDeactivatedFn(emailLower))) {
      await cacheUtils.invalidateCachedProfile?.(emailLower).catch(() => {});
      return NextResponse.json(
        { error: "Account has been permanently deactivated.", deactivated: true },
        { status: 403 }
      );
    }

    // 1. Attempt to fetch from Two-Tier (L1 Memory + L2 Redis) cache first (<0.1ms)
    let user = await getCachedProfile(emailLower);
    if (user) {
      if (user.ad_account_status === "deactivated") {
        await cacheUtils.invalidateCachedProfile?.(emailLower).catch(() => {});
        if (isRedisReady()) {
          await redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000).catch(() => {});
        }
        return NextResponse.json(
          { error: "Account has been permanently deactivated.", deactivated: true },
          { status: 403 }
        );
      }

      await evaluateInactivitySafely(user, emailLower);
      await applyLiveMonetizationAndCooldown(user, emailLower, `user:live_clicks:v2:${emailLower}`);

      return NextResponse.json(sanitizeProfileResponse(user, emailLower));
    }

    const BASELINE_COLUMNS = `id, "profileImage", username, "firstName", "lastName", "lastUpdated", has_updated_profile, bio, interest, email, industry, behavior, lifestyle, personality, gender, monetized, monetized_at, created_at, monetized_until, monetization_type, country, state, location, phone, business_name, mutuals, mutual_count, balance, withdrawal, monetization_clicks, last_active_at, wallet_pin_hash, passphrase, ad_account_status, has_cancelled_monetization, security_hold_until, suspended_until, atw_tier, attention_worth_score`;
    const PROFILE_COLUMNS = `id, "profileImage", username, "firstName", "lastName", "lastUpdated", has_updated_profile, bio, interest, email, industry, behavior, lifestyle, personality, gender, monetized, monetized_at, created_at, monetized_until, monetization_type, country, state, location, phone, business_name, mutuals, mutual_count, balance, withdrawal, monetization_clicks, last_active_at, referral_code, atw_tier, attention_worth_score, is_career, is_affiliate, is_agent, agent_invites_count, agent_total_earned, wallet_pin_hash, passphrase, suspended_until, security_hold_until, ad_account_status, has_cancelled_monetization`;
    const FULL_PROFILE_COLUMNS = `${PROFILE_COLUMNS}, is_admin, role`;
    const LEGACY_BASELINE_COLUMNS = `id, "profileImage", username, "firstName", "lastName", "lastUpdated", has_updated_profile, bio, interest, email, industry, behavior, lifestyle, personality, gender, monetized, monetized_at, created_at, monetized_until, monetization_type, country, state, location, phone, business_name, mutuals, mutual_count, balance, withdrawal, monetization_clicks, last_active_at, wallet_pin_hash, passphrase, ad_account_status, has_cancelled_monetization`;

    const isMissingColumnErr = (e: any) =>
      Boolean(e && (e.code === "42703" || String(e.message || "").includes("does not exist")));

    let error: any = null;
    const attempts = 3;
    for (let i = 0; i < attempts; i++) {
      try {
        const useBaseline = Date.now() < useBaselineProfileColumnsUntil;
        const tryAdminCols = !useBaseline && Date.now() >= useAdminRoleColumnsDisabledUntil;
        let data: any = null;
        let dbErr: any = null;

        const readDb = supabaseReadOnly || supabaseAdmin;
        if (tryAdminCols) {
          const fullRes = await readDb
            .from("users")
            .select(FULL_PROFILE_COLUMNS)
            .eq("email", emailLower)
            .order("has_updated_profile", { ascending: false, nullsFirst: false })
            .limit(2);
          data = fullRes.data;
          dbErr = fullRes.error;
          if (isMissingColumnErr(dbErr)) {
            useAdminRoleColumnsDisabledUntil = Date.now() + 30 * 60 * 1000;
            dbErr = null;
            data = null;
          }
        }

        if (!useBaseline && !data && !dbErr) {
          const primaryRes = await readDb
            .from("users")
            .select(PROFILE_COLUMNS)
            .eq("email", emailLower)
            .order("has_updated_profile", { ascending: false, nullsFirst: false })
            .limit(2);
          data = primaryRes.data;
          dbErr = primaryRes.error;
        }

        if (useBaseline || isMissingColumnErr(dbErr)) {
          if (isMissingColumnErr(dbErr)) {
            useBaselineProfileColumnsUntil = Date.now() + 30 * 60 * 1000;
          }
          const fallback = await readDb
            .from("users")
            .select(BASELINE_COLUMNS)
            .eq("email", emailLower)
            .limit(2);

          data = fallback.data as any;
          dbErr = fallback.error;
          if (isMissingColumnErr(dbErr)) {
            const legacyFallback = await readDb
              .from("users")
              .select(LEGACY_BASELINE_COLUMNS)
              .eq("email", emailLower)
              .limit(2);
            data = legacyFallback.data as any;
            dbErr = legacyFallback.error;
          }
        }

        if (dbErr) {
          error = dbErr;
          console.warn(`⚠️ Supabase fetch attempt ${i + 1} failed:`, dbErr.message);
        } else if (data && data.length > 0) {
          const chosen = data.find((u: any) => u.country && u.country !== "PLACEHOLDER") || data[0];
          user = chosen;
          error = null;
          break;
        } else {
          user = null;
          error = null;
          break;
        }
      } catch (err: any) {
        error = err;
        console.warn(`⚠️ Supabase fetch attempt ${i + 1} encountered exception:`, err.message || err);
      }
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 800));
      }
    }

    if (error) {
      console.error("❌ Error fetching user profile after all attempts:", error?.message || error);
      return NextResponse.json({ error: "Try again later" }, { status: 500 });
    }

    if (user?.ad_account_status === "deactivated") {
      await cacheUtils.invalidateCachedProfile?.(emailLower).catch(() => {});
      if (isRedisReady()) {
        await redisConnection.set(`deactivated:${emailLower}`, "1", "EX", 2592000).catch(() => {});
      }
      return NextResponse.json(
        { error: "Account has been permanently deactivated.", deactivated: true },
        { status: 403 }
      );
    }

    if (!user) {
      const dummyPhone = `PLACEHOLDER_PHONE_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const dummyPassphrase = `PLACEHOLDER_PASS_${Date.now()}_${Math.floor(Math.random() * 1000)}`;

      const { error: insertError } = await supabaseAdmin.rpc("auto_provision_user", {
        p_email: email,
        p_first_name: encryptSensitiveField(email.split("@")[0]) || email.split("@")[0],
        p_last_name: encryptSensitiveField("User") || "User",
        p_profile_image: "",
        p_business_name: "",
        p_phone: dummyPhone,
        p_passphrase: dummyPassphrase,
      });

      if (insertError) {
        console.error("❌ Auto-provisioning failed:", insertError);
        return NextResponse.json({ error: "Try again later" }, { status: 500 });
      }

      if (isRedisReady()) {
        redisConnection.del("public:member_count:v1").catch(() => {});
      }

      const { data: newUserRows, error: fetchError } = await supabaseAdmin
        .from("users")
        .select(Date.now() < useBaselineProfileColumnsUntil ? BASELINE_COLUMNS : PROFILE_COLUMNS)
        .eq("email", emailLower)
        .limit(1);

      if (fetchError) {
        console.error("❌ Failed to fetch newly provisioned profile:", fetchError);
        return NextResponse.json({ error: "Try again later" }, { status: 500 });
      }
      user = newUserRows?.[0] || null;

      // Auto-grant free sign-up ad credit (with referral-nudge notification) if enabled in Admin
      if (user && typeof (supabaseAdmin as any).rpc === "function") {
        try {
          const grantRes: any = await Promise.resolve(
            (supabaseAdmin as any).rpc("grant_new_signup_ad_credit_if_enabled", {
              p_user_email: emailLower,
              p_referral_code: user.referral_code || null,
            })
          );
          if (grantRes?.data?.granted === true) {
            const [{ invalidateUserNotificationCaches }, { invalidateCachedUserAdCredit }] =
              await Promise.all([
                import("@/lib/notifications/notificationCache"),
                import("@/lib/ads/adCreditCache"),
              ]);
            await Promise.allSettled([
              invalidateUserNotificationCaches(emailLower),
              invalidateCachedUserAdCredit(emailLower),
            ]);
          }
        } catch {
          // Non-blocking: never fail account creation if credit migration isn't applied yet
        }
      }
    }

    if (user) {
      if (
        (user.is_agent || Number(user.agent_invites_count || 0) > 0) &&
        typeof (supabaseAdmin as any).rpc === "function"
      ) {
        try {
          const canFlush = await acquireAgentShardFlushSlot(emailLower);
          if (canFlush) {
            const flushRes = await (supabaseAdmin as any).rpc("flush_agent_commission_shards_atomic", {
              p_target_email: emailLower,
            });
            const flushedAmt = Number(flushRes?.data?.credited || 0);
            if (flushedAmt > 0) {
              user.balance = Math.round((Number(user.balance || 0) + flushedAmt) * 100) / 100;
              user.agent_total_earned = Math.round((Number(user.agent_total_earned || 0) + flushedAmt) * 100) / 100;
            }
          }
        } catch {}
      }
      await evaluateInactivitySafely(user, emailLower);
      user = sanitizeProfileResponse(user, emailLower);
      await applyLiveMonetizationAndCooldown(user, emailLower, `user:live_clicks:v2:${emailLower}`);
      await setCachedProfile(emailLower, user);
    }

    return NextResponse.json(user);
  } catch (err: any) {
    console.error("❌ Unexpected error in GET /api/profile:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
