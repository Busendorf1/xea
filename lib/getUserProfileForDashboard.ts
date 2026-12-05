import supabaseAdmin from "@/lib/utils/dbAdmin";
import { safeParseArray } from "@/lib/utils/parsers";
import { UserProfile } from "@/components/DashboardClient/page";
import type { Ad, AdvertiserProfile } from "@/types/ads";
import type { HighlightItem } from "@/components/MyNews/types";
import redisConnection, { isRedisReady } from "@/lib/redis";
import crypto from "crypto";
import * as authHelper from "@/lib/authHelper";
import {
  isAdminEmail,
  type AccountAccessStatus,
} from "@/lib/authHelper";
import { getSpecialRoleProfile, isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { touchUserActivity } from "@/lib/utils/activityTracker";
import { invalidateCachedProfile, getCachedProfile, setCachedProfile, getCachedHighlights } from "@/lib/utils/cache";
import { isDefaultProviderAvatar } from "@/lib/utils/avatar";
import { signAdImpressionToken, evaluateAdTargeting } from "@/lib/targetingEngine";
import { isHighlightCurrentlyActive, sortHighlightsByBidAndRecency } from "@/lib/highlights/highlightLifecycle";
import { hydratePublisherProfiles, sanitizePublicFeedItems } from "./feed/publisherProfiles";
import { decryptProfilePII, encryptSensitiveField } from "@/lib/security/piiCrypto";
import {
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
} from "@/lib/utils/monetizationStatus";

export interface DashboardProfileResult {
  user?: UserProfile;
  parsedInterest?: string[];
  email?: string;
  initialAds?: Ad[];
  initialProfiles?: Record<string, AdvertiserProfile>;
  initialHighlights?: HighlightItem[];
  initialHighlightProfiles?: Record<string, AdvertiserProfile>;
  blockedAccount?: AccountAccessStatus;
  redirectUrl?: string;
  error?: string;
}

function filterAndSortInitialHighlights(cachedHighlights: unknown): any[] | undefined {
  if (!Array.isArray(cachedHighlights) || cachedHighlights.length === 0) {
    return undefined;
  }
  const hlNowMs = Date.now();
  return cachedHighlights
    .filter((h: any) => isHighlightCurrentlyActive(h, hlNowMs))
    .sort(sortHighlightsByBidAndRecency);
}

export interface SessionLike {
  user?: {
    email?: string | null;
    name?: string | null;
    given_name?: string | null;
    family_name?: string | null;
    picture?: string | null;
    image?: string | null;
    business_name?: string | null;
    [key: string]: unknown;
  } | null;
  [key: string]: unknown;
}

export async function getUserProfileForDashboard(session: SessionLike | null | undefined): Promise<DashboardProfileResult> {
  const rawEmail = session?.user?.email;
  if (!rawEmail || typeof rawEmail !== "string" || !rawEmail.trim()) {
    return { error: "No valid email associated with session" };
  }
  const email = rawEmail.toLowerCase().trim();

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

  const BASELINE_COLUMNS = `
    id,
    "profileImage",
    username,
    "firstName",
    "lastName",
    "lastUpdated",
    bio,
    interest,
    email,
    industry,
    behavior,
    lifestyle,
    personality,
    gender,
    monetized,
    monetized_at,
    created_at,
    monetized_until,
    monetization_type,
    country,
    state,
    location,
    phone,
    business_name,
    passphrase,
    wallet_pin_hash,
    mutual_count,
    balance,
    withdrawal,
    monetization_clicks,
    last_active_at,
    has_updated_profile,
    ad_account_status,
    has_cancelled_monetization
  `;

  const PROFILE_COLUMNS = `
    id,
    "profileImage",
    username,
    "firstName",
    "lastName",
    "lastUpdated",
    bio,
    interest,
    email,
    industry,
    behavior,
    lifestyle,
    personality,
    gender,
    monetized,
    monetized_at,
    created_at,
    monetized_until,
    monetization_type,
    country,
    state,
    location,
    phone,
    business_name,
    passphrase,
    wallet_pin_hash,
    mutual_count,
    balance,
    withdrawal,
    monetization_clicks,
    last_active_at,
    has_updated_profile,
    referral_code,
    atw_tier,
    attention_worth_score,
    wallet_pin_hash,
    suspended_until,
    is_career,
    is_affiliate,
    affiliate_role,
    ad_account_status,
    has_cancelled_monetization
  `;

  let dbError: any = null;

  // 1. Check L1 In-Memory cache first (<0.05ms), then batch Redis MGET
  let user: any = await getCachedProfile(email);
  let prefetchedLiveClicksStr: string | null = null;
  let prefetchedAdIdsStr: string | null = null;
  let prefetchedProfilesStr: string | null = null;
  let prefetchedCooldownStr: string | null = null;

  if (isRedisReady()) {
    try {
      const [rawProfile, rawLiveClicks, rawAdIds, rawProfiles, rawCooldown] = await redisConnection.mget([
        `user:profile:${email}`,
        `user:live_clicks:v2:${email}`,
        `feed:ad_ids:${email}`,
        `feed:profiles:${email}`,
        `user:cooldown:${email}`,
      ]);
      if (!user && rawProfile) {
        user = JSON.parse(rawProfile);
      }
      prefetchedLiveClicksStr = rawLiveClicks;
      prefetchedAdIdsStr = rawAdIds;
      prefetchedProfilesStr = rawProfiles;
      prefetchedCooldownStr = rawCooldown;
    } catch {}
  }

  let dbFetchedProfile = false;
  if (user) {
    console.log(`🚀 Profile cache hit in Server Component for: ${email}`);
  } else {
    // Fetch user profile from Supabase with retries (resilience to flaky networks / transient DNS hiccups)
    let dbData = null;
    const maxAttempts = 3;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        // Query users table with exact B-tree indexed email equality and priority on established profiles
        const res = await supabaseAdmin
          .from("users")
          .select(PROFILE_COLUMNS)
          .eq("email", email)
          .order("has_updated_profile", { ascending: false, nullsFirst: false })
          .limit(2);

        if (res.error) {
          const fallback = await supabaseAdmin
            .from("users")
            .select(BASELINE_COLUMNS)
            .eq("email", email)
            .limit(2);

          if (fallback.data && fallback.data.length > 0) {
            const chosen = fallback.data.find((u: any) => u.country && u.country !== "PLACEHOLDER") || fallback.data[0];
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

    user = dbData;
    dbFetchedProfile = Boolean(user);
  }

  // Reconcile monetization_clicks with live Redis counter if present to ensure SSR matches real-time clicks
  if (user) {
    if (user.ad_account_status === "perm_banned") {
      await invalidateCachedProfile(email).catch(() => {});
      if (isRedisReady()) {
        await redisConnection.set(`perm_banned:${email}`, "1", "EX", 315360000).catch(() => {});
      }
      return {
        error: "Account has been permanently banned.",
        redirectUrl: "/auth/logout?reason=perm_banned",
      };
    }

    if (user.ad_account_status === "deactivated") {
      await invalidateCachedProfile(email).catch(() => {});
      if (isRedisReady()) {
        await redisConnection.set(`deactivated:${email}`, "1", "EX", 2592000).catch(() => {});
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
  }

  // 2. If user does not exist in DB, auto-provision
  if (!user) {
    if (dbError) {
      throw new Error(`Database connection failed while fetching user profile: ${dbError.message || dbError}`);
    }
    console.log(`👤 User not found in database. Auto-provisioning profile for: ${email}`);
    const sessionUser = session?.user;
    const givenName = String(sessionUser?.given_name || sessionUser?.name || email.split("@")[0] || "User").trim();
    const familyName = String(sessionUser?.family_name || "").trim();
    const encryptedFirstName = encryptSensitiveField(givenName) || givenName;
    const encryptedLastName = familyName ? (encryptSensitiveField(familyName) || familyName) : "";
    const rawPicture = typeof sessionUser?.picture === "string" ? (sessionUser.picture as string) : "";
    const profileImage = isDefaultProviderAvatar(rawPicture) ? "" : rawPicture;
    const business_name = typeof sessionUser?.business_name === "string" ? (sessionUser.business_name as string) : "";

    const timestamp = Date.now();
    const rand = Math.floor(Math.random() * 1000000);
    const dummyPhone = `PLACEHOLDER_PHONE_${timestamp}_${rand}`;
    const dummyPassphrase = `PLACEHOLDER_PASS_${timestamp}_${rand}`;

    let provisionSucceeded = false;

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
        const { error: directInsertError } = await supabaseAdmin
          .from("users")
          .insert({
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
            .select(BASELINE_COLUMNS)
            .eq("email", email)
            .maybeSingle();

          if (existingUser) {
            console.log(`✅ User was resolved after insert conflict for: ${email}`);
            user = existingUser;
            await setCachedProfile(email, user);
          }
        }
      } catch (directErr: any) {
        console.warn("⚠️ Direct fallback insert network exception:", directErr?.message || directErr);
      }
    }

    // Always gracefully redirect new / unprovisioned users to profile-setup rather than crashing dashboard
    if (!user) {
      return { redirectUrl: "/user/profile-setup" };
    }
  }

  // 3. If user has not completed initial profile setup, redirect
  const hasPlaceholders = !user.country || user.country === "PLACEHOLDER" || !user.state || user.state === "PLACEHOLDER" || !user.location || user.location === "PLACEHOLDER";
  if (hasPlaceholders && !user.has_updated_profile) {
    return { redirectUrl: "/user/profile-setup" };
  }

  // Ensure username exists for registered users (fallback to email handle if not explicitly set)
  if (!user.username && email) {
    user.username = email.split("@")[0].replace(/[^a-z0-9_]/gi, "").toLowerCase();
  }

  const parsedInterest = safeParseArray(user.interest);

  // Lazy evaluation of 60-day dormancy & 30-day inactivity reset before updating last_active_at
  if (user.last_active_at && !isExemptFromBarriersAndInactivity(email, user as any)) {
    const lastActiveMs = new Date(user.last_active_at).getTime();
    if (!Number.isNaN(lastActiveMs)) {
      const daysInactive = Math.max(0, Math.floor((Date.now() - lastActiveMs) / (1000 * 60 * 60 * 24)));
      if (daysInactive >= 60 && Number(user.balance || 0) > 0) {
        try {
          const { error: singleForfeitErr } = await supabaseAdmin.rpc(
            "forfeit_single_dormant_user_60_days",
            { p_email: email }
          );
          if (singleForfeitErr) {
            const bal = Number(user.balance || 0);
            const nowIso = new Date().toISOString();
            await supabaseAdmin
              .from("forfeited_balances")
              .insert({
                user_email: email,
                username: user.username || null,
                amount: bal,
                currency: "NGN",
                reason: "60-day dormant inactivity forfeiture",
                status: "PENDING",
                created_at: nowIso,
              })
              .then(() => {}, () => {});
            await supabaseAdmin
              .from("users")
              .update({
                balance: 0,
                monetized: "false",
                monetization_clicks: 0,
                atw_tier: "ATW1",
              })
              .eq("email", email);
          }
          user.balance = 0;
          user.monetized = false;
          user.monetization_clicks = 0;
          await invalidateCachedProfile(email);
        } catch {}
      }
    }
  }

  // Kick off activity check/update concurrently with SSR Redis/highlights pre-loading (zero extra RTT)
  const touchUserActivityPromise = touchUserActivity(email, user).catch(() => null);

  // 4. Server-Side Feed & Highlights Pre-load: Hydrate initialAds & initialHighlights from Redis in parallel
  let initialAds: any[] | undefined = undefined;
  let initialProfiles: Record<string, any> | undefined = undefined;
  let initialHighlights: any[] | undefined = undefined;
  let initialHighlightProfiles: Record<string, AdvertiserProfile> | undefined = undefined;
  try {
    const highlightsPromise = getCachedHighlights(
      parsedInterest,
      user.country || null,
      user.state || null
    ).catch(() => null);

    if (prefetchedAdIdsStr && isRedisReady()) {
      // Check cooldown first: if user is on active cooldown, do not preload ad candidates
      let isUserOnCooldown = false;
      if (prefetchedCooldownStr) {
        try {
          const cd = JSON.parse(prefetchedCooldownStr);
          if (cd?.cooldownUntil && new Date(cd.cooldownUntil).getTime() > Date.now()) {
            isUserOnCooldown = true;
          }
        } catch {}
      }

      const adIds: string[] = isUserOnCooldown ? [] : JSON.parse(prefetchedAdIdsStr).slice(0, 10);
      if (adIds.length > 0) {
        const detailKeys = adIds.map((id) => `ad:detail:${id}`);
        const [rawDetails, cachedHighlights, seenAdIds] = await Promise.all([
          redisConnection.mget(detailKeys).catch(() => []),
          highlightsPromise,
          redisConnection.smembers(`seen:ads:${email.toLowerCase().trim()}`).catch(() => []),
        ]);
        const parsedRawAds = (rawDetails || [])
          .map((raw: any) => {
            if (!raw) return null;
            try {
              return JSON.parse(raw);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
        const ownerEmails = Array.from(
          new Set(
            parsedRawAds
              .map((ad: any) => (ad?.user_email || ad?.email || "").toLowerCase().trim())
              .filter(Boolean)
          )
        );
        const deactSet = new Set<string>();
        if (ownerEmails.length > 0) {
          try {
            if (isRedisReady() && typeof (redisConnection as any).smismember === "function") {
              const flags: number[] = await (redisConnection as any)
                .smismember("deactivated:users", ...ownerEmails)
                .catch(() => []);
              if (Array.isArray(flags) && flags.length === ownerEmails.length) {
                ownerEmails.forEach((em, idx) => {
                  if (flags[idx] === 1) deactSet.add(em);
                });
              }
            } else {
              const { data: deactRows } = await supabaseAdmin
                .from("deactivated_users")
                .select("email")
                .in("email", ownerEmails);
              (deactRows || []).forEach((d: any) => {
                if (d?.email) deactSet.add(String(d.email).toLowerCase().trim());
              });
            }
          } catch {}
        }
        const seenSet = new Set<string>(seenAdIds || []);
        initialHighlights = filterAndSortInitialHighlights(cachedHighlights);
        const servedAt = Date.now();

        initialAds = parsedRawAds
          .map((ad: any) => {
            try {
              if (!ad || !ad.id) return null;
              if (ad.completed_at || ad.is_paused === true) return null;
              const ownerEmail = (ad.user_email || ad.email || "").toLowerCase().trim();
              if (ownerEmail && deactSet.has(ownerEmail)) return null;
              if (seenSet.has(String(ad.id))) return null;
              const impressionsTarget = Number(ad.impressions || 0);
              const impressionCount = Number(ad.impression_count ?? ad.view_count ?? 0);
              if (impressionsTarget > 0 && impressionCount >= impressionsTarget) return null;
              const targetCheck = evaluateAdTargeting(ad, user as any, { allowRolloverPsychographics: true });
              if (!targetCheck.matches) return null;

              const isPlatformPost = Boolean(
                ad.is_admin_post ||
                isAdminEmail(ad.user_email || ad.email) ||
                !ad.cost_per_impression ||
                Number(ad.cost_per_impression) <= 0 ||
                !ad.impressions ||
                Number(ad.impressions) <= 0
              );
              const token = signAdImpressionToken(String(ad.id), email, servedAt);
              return {
                ...ad,
                is_admin_post: isPlatformPost,
                cost_per_impression: isPlatformPost ? 0 : Number(ad.cost_per_impression || 0),
                impressions: isPlatformPost ? 0 : Number(ad.impressions || 0),
                _token: token,
                _served_at: servedAt,
                verification_token: token,
                served_at: servedAt,
              };
            } catch {
              return null;
            }
          })
          .filter(Boolean);

        if (prefetchedProfilesStr) {
          try {
            initialProfiles = JSON.parse(prefetchedProfilesStr);
          } catch {}
        }

        if (Array.isArray(initialAds) && initialAds.length > 0 && typeof hydratePublisherProfiles === "function") {
          const missingAdPubEmails = Array.from(
            new Set(
              initialAds
                .map((ad: any) => (typeof ad?.user_email === "string" ? ad.user_email.trim() : ""))
                .filter((em: string) => Boolean(em) && !initialProfiles?.[em.toLowerCase()])
            )
          );
          if (missingAdPubEmails.length > 0) {
            const hydratedMap: Record<string, AdvertiserProfile> = { ...(initialProfiles || {}) };
            try {
              await hydratePublisherProfiles(missingAdPubEmails, hydratedMap);
              if (Object.keys(hydratedMap).length > 0) {
                initialProfiles = hydratedMap;
              }
            } catch {}
          }
        }
      } else {
        const cachedHighlights = await highlightsPromise;
        initialHighlights = filterAndSortInitialHighlights(cachedHighlights);
      }
    } else {
      const cachedHighlights = await highlightsPromise;
      initialHighlights = filterAndSortInitialHighlights(cachedHighlights);
    }

    if (Array.isArray(initialHighlights) && initialHighlights.length > 0) {
      const hlOwnerEmails = Array.from(
        new Set(
          initialHighlights
            .map((h: any) => (typeof h?.user_email === "string" ? h.user_email.trim() : ""))
            .filter(Boolean)
        )
      );
      if (hlOwnerEmails.length > 0 && typeof hydratePublisherProfiles === "function") {
        const hlProfilesMap: Record<string, AdvertiserProfile> = {};
        try {
          await hydratePublisherProfiles(hlOwnerEmails, hlProfilesMap);
          if (Object.keys(hlProfilesMap).length > 0) {
            initialHighlightProfiles = hlProfilesMap;
          }
        } catch {}
      }
    }
  } catch {
    // Non-blocking prefetch failure fallback
  }

  // Reconcile concurrent activity/monetization status check before returning client payload
  try {
    const actRes = await touchUserActivityPromise;
    if (actRes?.isDeMonetized) {
      user.monetized = false;
      user.monetization_clicks = 0;
    }
  } catch {}

  // Strip sensitive credentials and decrypt PII from RSC client payload
  const decrypted = decryptProfilePII(user) || user;
  const specialRole = getSpecialRoleProfile(email, decrypted);
  const sanitizedUser = {
    ...decrypted,
    passphrase: "",
    is_career: specialRole.isCareer,
    is_affiliate: specialRole.isAffiliate,
    affiliate_role: specialRole.affiliateRole,
  };

  const viewerMutuals = Array.isArray((user as any)?.mutuals) ? ((user as any).mutuals as string[]) : null;
  if (Array.isArray(initialAds) && initialAds.length > 0) {
    const sanitizedInitAds = sanitizePublicFeedItems(initialAds, initialProfiles || {}, {
      viewerEmail: email,
      viewerMutuals,
    });
    initialAds = sanitizedInitAds.items;
    initialProfiles = sanitizedInitAds.profiles;
  }
  if (Array.isArray(initialHighlights) && initialHighlights.length > 0) {
    const sanitizedInitHl = sanitizePublicFeedItems(initialHighlights, initialHighlightProfiles || {}, {
      viewerEmail: email,
    });
    initialHighlights = sanitizedInitHl.items;
    initialHighlightProfiles = sanitizedInitHl.profiles;
  }

  return {
    user: sanitizedUser as UserProfile,
    parsedInterest,
    email,
    initialAds,
    initialProfiles,
    initialHighlights,
    initialHighlightProfiles,
  };
}
