import supabaseAdmin from "@/lib/utils/dbAdmin";
import { safeParseArray } from "@/lib/utils/parsers";
import { UserProfile } from "@/components/DashboardClient/page";
import type { Ad, AdvertiserProfile } from "@/types/ads";
import type { HighlightItem } from "@/components/MyNews/types";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { isAdminEmail, type AccountAccessStatus } from "@/lib/authHelper";
import { getSpecialRoleProfile } from "@/lib/adminHelper";
import { touchUserActivity } from "@/lib/utils/activityTracker";
import { getCachedProfile, getCachedHighlights } from "@/lib/utils/cache";
import { signAdImpressionToken, evaluateAdTargeting, computeCampaignBroadeningPlan } from "@/lib/targetingEngine";
import { signHighlightImpressionToken } from "@/lib/highlights/highlightImpressionToken";
import { sanitizePublicFeedItems } from "./feed/publisherProfiles";
import { normalizeMutualTargets } from "./ads/mutualTargets";

const FEED_POOL_VERSION_KEY_LOCAL = "feed:pool:version";
function formatVersionedFeedKey(baseKey: string, version: string): string {
  return version === "0" ? baseKey : `${baseKey}:v${version}`;
}
import { hydrateFeedPollAndStyleMetadata } from "./feed/pollVoteCache";
import { decryptProfilePII, maskPhoneNumber } from "@/lib/security/piiCrypto";
import {
  autoProvisionDashboardUser,
  checkDashboardAccountAccess,
  enforceDormantInactivityForfeiture,
  fetchDashboardUserFromDb,
  reconcileDashboardUserStatus,
} from "./dashboard/dashboardAccountAndProfile";
import {
  filterAndSortInitialHighlights,
  hydrateInitialHighlightProfiles,
  hydrateMissingInitialAdProfiles,
  resolveDeactivatedAdOwners,
} from "./dashboard/dashboardSsrHelpers";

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
  mutuals,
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
  dob,
  employment,
  employment_status,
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
  mutuals,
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

export async function getUserProfileForDashboard(
  session: SessionLike | null | undefined
): Promise<DashboardProfileResult> {
  const rawEmail = session?.user?.email;
  if (!rawEmail || typeof rawEmail !== "string" || !rawEmail.trim()) {
    return { error: "No valid email associated with session" };
  }
  const email = rawEmail.toLowerCase().trim();

  const accessBlock = await checkDashboardAccountAccess(email);
  if (accessBlock) return accessBlock;

  let dbError: any = null;

  // 1. Check L1 In-Memory cache first (<0.05ms), then batch Redis MGET
  let user: any = await getCachedProfile(email);
  let prefetchedLiveClicksStr: string | null = null;
  let prefetchedAdIdsStr: string | null = null;
  let prefetchedProfilesStr: string | null = null;
  let prefetchedCooldownStr: string | null = null;

  if (isRedisReady()) {
    try {
      const [rawProfile, rawLiveClicks, rawAdIds, rawProfiles, rawCooldown, rawPoolVersion] = await redisConnection.mget([
        `user:profile:${email}`,
        `user:live_clicks:v2:${email}`,
        `feed:ad_ids:${email}`,
        `feed:profiles:${email}`,
        `user:cooldown:${email}`,
        FEED_POOL_VERSION_KEY_LOCAL,
      ]);
      if (!user && rawProfile) {
        user = JSON.parse(rawProfile);
      }
      const cleanPoolVer =
        rawPoolVersion && /^\d+$/.test(String(rawPoolVersion)) ? String(rawPoolVersion) : "0";
      if (cleanPoolVer !== "0") {
        const [verAdIds, verProfiles] = await redisConnection.mget([
          formatVersionedFeedKey(`feed:ad_ids:${email}`, cleanPoolVer),
          formatVersionedFeedKey(`feed:profiles:${email}`, cleanPoolVer),
        ]);
        prefetchedAdIdsStr = verAdIds ?? null;
        prefetchedProfilesStr = verProfiles ?? null;
      } else {
        prefetchedAdIdsStr = rawAdIds;
        prefetchedProfilesStr = rawProfiles;
      }
      prefetchedLiveClicksStr = rawLiveClicks;
      prefetchedCooldownStr = rawCooldown;
    } catch {}
  }

  let dbFetchedProfile = false;
  if (user) {
    console.log(`🚀 Profile cache hit in Server Component for: ${email}`);
  } else {
    const fetched = await fetchDashboardUserFromDb(email, PROFILE_COLUMNS, BASELINE_COLUMNS);
    user = fetched.user;
    dbError = fetched.dbError;
    dbFetchedProfile = Boolean(user);
  }

  // Reconcile monetization_clicks with live Redis counter if present to ensure SSR matches real-time clicks
  if (user) {
    const statusRedirect = await reconcileDashboardUserStatus({
      email,
      user,
      prefetchedLiveClicksStr,
      prefetchedCooldownStr,
      dbFetchedProfile,
    });
    if (statusRedirect) return statusRedirect;
  }

  // 2. If user does not exist in DB, auto-provision
  if (!user) {
    if (dbError) {
      throw new Error(`Database connection failed while fetching user profile: ${dbError.message || dbError}`);
    }
    user = await autoProvisionDashboardUser(email, session, BASELINE_COLUMNS);
    // Always gracefully redirect new / unprovisioned users to profile-setup rather than crashing dashboard
    if (!user) {
      return { redirectUrl: "/user/profile-setup" };
    }
  }

  // 3. If user has not completed initial profile setup, redirect
  const hasPlaceholders =
    !user.country ||
    user.country === "PLACEHOLDER" ||
    !user.state ||
    user.state === "PLACEHOLDER" ||
    !user.location ||
    user.location === "PLACEHOLDER";
  if (hasPlaceholders && !user.has_updated_profile) {
    return { redirectUrl: "/user/profile-setup" };
  }

  // Ensure username exists for registered users (fallback to email handle if not explicitly set)
  if (!user.username && email) {
    user.username = email.split("@")[0].replace(/[^a-z0-9_]/gi, "").toLowerCase();
  }

  const parsedInterest = safeParseArray(user.interest);

  // Lazy evaluation of 60-day dormancy & 30-day inactivity reset before updating last_active_at
  await enforceDormantInactivityForfeiture(email, user);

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
      user.state || null,
      user.location || null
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
        const cleanViewerEmail = email.toLowerCase().trim();
        const todayDate = new Date().toISOString().slice(0, 10);
        let redisFreqReadFailed = false;
        const safeHgetAll = (k: string): Promise<Record<string, string>> =>
          typeof (redisConnection as any)?.hgetall === "function"
            ? Promise.resolve((redisConnection as any).hgetall(k))
                .then((res) => {
                  if (!res || typeof res !== "object" || Array.isArray(res)) {
                    redisFreqReadFailed = true;
                    return {};
                  }
                  return res as Record<string, string>;
                })
                .catch(() => {
                  redisFreqReadFailed = true;
                  return {};
                })
            : Promise.resolve({});
        const safeSmembers = (k: string): Promise<string[]> =>
          typeof (redisConnection as any)?.smembers === "function"
            ? Promise.resolve((redisConnection as any).smembers(k))
                .then((res) => {
                  if (!Array.isArray(res)) {
                    redisFreqReadFailed = true;
                    return [];
                  }
                  return res;
                })
                .catch(() => {
                  redisFreqReadFailed = true;
                  return [];
                })
            : Promise.resolve([]);
        const safeGet = (k: string): Promise<string | null> =>
          typeof (redisConnection as any)?.get === "function"
            ? Promise.resolve((redisConnection as any).get(k)).catch(() => {
                redisFreqReadFailed = true;
                return null;
              })
            : Promise.resolve(null);
        const [
          rawDetails,
          cachedHighlights,
          seenAdIds,
          earnedAdIds,
          todayPacingMap,
          todayFreqMap,
          lifetimeFreqMap,
          lastViewedMap,
          seenHydratedVal,
        ] = await Promise.all([
          redisConnection.mget(detailKeys).catch(() => []),
          highlightsPromise,
          safeSmembers(`seen:ads:${cleanViewerEmail}`),
          safeSmembers(`earned:ads:${cleanViewerEmail}`),
          safeHgetAll(`user:pacing:${cleanViewerEmail}:${todayDate}`),
          safeHgetAll(`user:freq:${cleanViewerEmail}:${todayDate}`),
          safeHgetAll(`user:freq_lifetime:${cleanViewerEmail}`),
          safeHgetAll(`user:last_viewed:${cleanViewerEmail}`),
          safeGet(`seen:hydrated:${cleanViewerEmail}`),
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
        const seenSet = new Set<string>(seenAdIds || []);
        const earnedSet = new Set<string>(earnedAdIds || []);
        const lifetimeMap = (lifetimeFreqMap || {}) as Record<string, string>;
        const needsDbImpFallback =
          !isRedisReady() ||
          redisFreqReadFailed ||
          (seenHydratedVal !== "1" &&
            adIds.some(
              (id) =>
                !Object.prototype.hasOwnProperty.call(lifetimeMap, String(id)) &&
                !seenSet.has(String(id)) &&
                !earnedSet.has(String(id))
            ));
        const dbImpMap = new Map<
          string,
          { view_count: number; today_view_count: number; last_viewed_at: string | null }
        >();
        let dbImpLookupFailed = false;
        const dbImpPromise = needsDbImpFallback
          ? (async () => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              try {
                let q: any = supabaseAdmin
                  .from("ad_impressions")
                  .select("ad_id, view_count, today_view_count, last_viewed_at");
                q = user?.id
                  ? q.eq("user_id", user.id)
                  : q.eq("user_email", cleanViewerEmail);
                if (typeof q?.in !== "function") {
                  dbImpLookupFailed = true;
                  return;
                }
                const inRes = q.in("ad_id", adIds);
                const queryPromise =
                  typeof inRes?.limit === "function" ? inRes.limit(adIds.length) : inRes;
                const timeoutPromise = new Promise<{ data: null; error: Error }>((resolve) => {
                  timer = setTimeout(() => resolve({ data: null, error: new Error("timeout") }), 800);
                });
                const res: any = await Promise.race([
                  Promise.resolve(queryPromise).catch((err) => ({ data: null, error: err || new Error("db_error") })),
                  timeoutPromise,
                ]);
                if (res?.error || !Array.isArray(res?.data)) {
                  dbImpLookupFailed = true;
                  return;
                }
                for (const row of res.data) {
                  if (!row?.ad_id) continue;
                  dbImpMap.set(String(row.ad_id), {
                    view_count: Math.max(0, Number(row.view_count || 0)),
                    today_view_count: Math.max(0, Number(row.today_view_count || 0)),
                    last_viewed_at: row.last_viewed_at ? String(row.last_viewed_at) : null,
                  });
                }
              } catch {
                dbImpLookupFailed = true;
              } finally {
                if (timer !== undefined) clearTimeout(timer);
              }
            })()
          : Promise.resolve();
        const [deactSet] = await Promise.all([
          resolveDeactivatedAdOwners(parsedRawAds),
          dbImpPromise,
        ]);
        initialHighlights = filterAndSortInitialHighlights(cachedHighlights);
        if (needsDbImpFallback && dbImpLookupFailed) {
          // Neither Redis nor Postgres could verify impression history — defer to /api/feed instead of flashing viewed ads.
          initialAds = undefined;
        } else {
        const servedAt = Date.now();

        initialAds = parsedRawAds
          .map((ad: any) => {
            try {
              if (!ad || !ad.id) return null;
              if (ad.completed_at || ad.is_paused === true) return null;
              const ownerEmail = (ad.user_email || ad.email || "").toLowerCase().trim();
              if (ownerEmail && deactSet.has(ownerEmail)) return null;
              const idStr = String(ad.id);
              const isPost = Boolean(
                ad.is_admin_post ||
                  isAdminEmail(ad.user_email || ad.email) ||
                  !ad.cost_per_impression ||
                  Number(ad.cost_per_impression) <= 0
              );
              if (!isPost && seenSet.has(idStr)) return null;
              const plan =
                typeof computeCampaignBroadeningPlan === "function"
                  ? computeCampaignBroadeningPlan(ad as any, servedAt)
                  : {
                      isScheduledFuture: false,
                      isExpiredPlatformPost: false,
                      effectiveUserCap: Math.max(1, Number(ad?.user_frequency_cap || 1)),
                      dailyUserCap: Math.max(1, Number(ad?.daily_frequency_cap || ad?.user_frequency_cap || 1)),
                      broadeningStage: 1 as const,
                    };
              if (plan.isScheduledFuture || plan.isExpiredPlatformPost) return null;
              const dbImp = dbImpMap.get(idStr);
              const dbIsToday = Boolean(
                dbImp?.last_viewed_at && dbImp.last_viewed_at.slice(0, 10) === todayDate
              );
              const viewsToday = Math.max(
                Number((todayPacingMap as Record<string, string> | null)?.[idStr] || 0),
                Number((todayFreqMap as Record<string, string> | null)?.[idStr] || 0),
                dbIsToday ? dbImp?.today_view_count || 0 : 0
              );
              const lifetimeViews = Math.max(
                Number(lifetimeMap[idStr] || 0),
                dbImp?.view_count || 0,
                viewsToday,
                earnedSet.has(idStr) ? 1 : 0
              );
              if (lifetimeViews >= plan.effectiveUserCap) return null;
              if (lifetimeViews > 0 && viewsToday >= plan.dailyUserCap) return null;
              if (earnedSet.has(idStr) && plan.effectiveUserCap <= 1) return null;
              if (lifetimeViews > 0 && Number((plan as any).minSpacingMs || 0) > 0) {
                const redisLastRaw = (lastViewedMap as Record<string, string> | null)?.[idStr] || null;
                const dbLastRaw = dbImp?.last_viewed_at || null;
                const parseTsMs = (rawTs: string | null): number => {
                  if (!rawTs) return NaN;
                  return Date.parse(
                    rawTs
                      .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})/, "$1T$2")
                      .replace(/([+-]\d{2})$/, "$1:00")
                  );
                };
                const redisLastMs = parseTsMs(redisLastRaw);
                const dbLastMs = parseTsMs(dbLastRaw);
                const lastViewedMs =
                  !Number.isNaN(redisLastMs) && !Number.isNaN(dbLastMs)
                    ? Math.max(redisLastMs, dbLastMs)
                    : !Number.isNaN(dbLastMs)
                    ? dbLastMs
                    : redisLastMs;
                if (!Number.isNaN(lastViewedMs) && servedAt - lastViewedMs < Number((plan as any).minSpacingMs || 0)) {
                  return null;
                }
              }
              const impressionsTarget = Number(ad.impressions || 0);
              const impressionCount = Number(ad.impression_count ?? ad.view_count ?? 0);
              if (!isPost && impressionsTarget > 0 && impressionCount >= impressionsTarget) return null;
              const targetCheck = evaluateAdTargeting(ad, user as any, {
                allowRolloverPsychographics: plan.broadeningStage >= 1,
                broadeningStage: plan.broadeningStage,
              });
              if (!targetCheck.matches) return null;

              const hasCpi =
                ad.cost_per_impression !== undefined && ad.cost_per_impression !== null;
              const hasImp = ad.impressions !== undefined && ad.impressions !== null;
              const isPlatformPost =
                ad.is_platform_post === true ||
                Boolean(
                  ad.is_admin_post ||
                    isAdminEmail(ad.user_email || ad.email) ||
                    (ad.is_platform_post !== false &&
                      ((hasCpi && Number(ad.cost_per_impression) <= 0) ||
                        (hasImp && Number(ad.impressions) <= 0)))
                );
              const token = signAdImpressionToken(String(ad.id), email, servedAt);
              return {
                ...ad,
                is_admin_post: isPlatformPost,
                is_platform_post: isPlatformPost,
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

        initialProfiles = await hydrateMissingInitialAdProfiles(initialAds, initialProfiles);
        }
      } else {
        const cachedHighlights = await highlightsPromise;
        initialHighlights = filterAndSortInitialHighlights(cachedHighlights);
      }
    } else {
      const cachedHighlights = await highlightsPromise;
      initialHighlights = filterAndSortInitialHighlights(cachedHighlights);
    }

    initialHighlightProfiles = await hydrateInitialHighlightProfiles(initialHighlights);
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

  // Strip sensitive credentials, targeting-only fields, decrypt PII, and mask phone number in RSC client payload
  const decrypted = decryptProfilePII(user) || user;
  const {
    dob: _dob,
    employment: _employment,
    employment_status: _employmentStatus,
    ...safeDecrypted
  } = decrypted;
  const specialRole = getSpecialRoleProfile(email, decrypted);
  const maskedPhone =
    typeof decrypted.phone === "string" && decrypted.phone.trim() !== ""
      ? maskPhoneNumber(decrypted.phone)
      : "";
  const sanitizedUser = {
    ...safeDecrypted,
    phone: maskedPhone,
    has_phone: Boolean(maskedPhone),
    passphrase: "",
    is_admin: isAdminEmail(email),
    is_career: specialRole.isCareer,
    is_affiliate: specialRole.isAffiliate,
    affiliate_role: specialRole.affiliateRole,
  };

  const rawUserMutuals = (user as any)?.mutuals;
  const parsedUserMutuals = normalizeMutualTargets(rawUserMutuals);
  const viewerMutuals: string[] | null = parsedUserMutuals.length > 0 ? parsedUserMutuals : null;
  if (Array.isArray(initialAds) && initialAds.length > 0) {
    initialAds = await hydrateFeedPollAndStyleMetadata(supabaseAdmin, initialAds, email);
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
    const cleanViewerEmail = email.toLowerCase().trim();
    initialHighlights = sanitizedInitHl.items.map((h: any) => {
      const impToken = h?.id ? signHighlightImpressionToken(String(h.id), cleanViewerEmail) : null;
      return impToken ? { ...h, impression_token: impToken } : h;
    });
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
