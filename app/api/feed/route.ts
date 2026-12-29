import { transformMediaUrlsToCdn } from "@/lib/utils/cdnUrl";
import { NextRequest, NextResponse } from "next/server";
import * as authHelper from "@/lib/authHelper";
import { getAuthenticatedEmail, isAdminEmail } from "@/lib/authHelper";
import { isExemptFromBarriersAndInactivity } from "../../../lib/adminHelper";
import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { getCachedProfile } from "@/lib/utils/cache";
import { Ad, AdvertiserProfile } from "@/types/ads";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { signAdImpressionToken, ViewerTargetingProfile } from "@/lib/targetingEngine";
import {
  getUserBehavioralSnapshot,
  matchesBehavioralTargeting,
  UserBehavioralSnapshot,
} from "@/lib/targeting/behavioralSegments";
import {
  getFeedPoolCacheVersion,
  hasViewerLocationEnabled,
  l1UserFeedCache,
} from "../../../lib/feed/feedCaches";
import { formatVersionedCacheKey } from "../../../lib/feed/categoryPoolKeys";
import {
  hydratePublisherProfiles,
  loadSharedActiveAdsForCountry,
  resolveViewerRelevantCategories,
  sanitizePublicFeedItems,
} from "../../../lib/feed/poolLoader";
import { UserImpressionInfo } from "../../../lib/feed/feedRankerAndInterleaver";
import { resolveSharedAdForFeed } from "../../../lib/feed/sharedAdResolver";
import { hydrateFeedPollAndStyleMetadata } from "../../../lib/feed/pollVoteCache";
import { getL1UserAdImpressions } from "@/lib/impressionBuffer";
import { checkBookmarkedAdIdsForUser } from "@/lib/bookmarks/bookmarkSummaryAndToggle";
import { isEmailInMutualTargets, normalizeMutualTargets } from "@/lib/ads/mutualTargets";
import {
  createImpressionDbVerifier,
  raceWithTimeout,
  resolveCachedFeedSlice,
  resolveColdFeedPool,
} from "./feedCandidateResolver";

export const dynamic = "force-dynamic";

async function annotateItemsWithBookmarkState<T extends Record<string, any>>(
  items: T[],
  emailKey: string
): Promise<T[]> {
  if (!Array.isArray(items) || items.length === 0 || !emailKey) return items;
  const pageAdIds = Array.from(
    new Set(items.map((item) => String(item?.id || "").trim()).filter(Boolean))
  );
  if (pageAdIds.length === 0) return items;
  try {
    const res = await checkBookmarkedAdIdsForUser(emailKey, pageAdIds);
    if (res.source === "skipped") return items;
    const bookmarkedSet = new Set(res.bookmarkedAdIds);
    return items.map((item) => ({
      ...item,
      is_bookmarked: bookmarkedSet.has(String(item?.id || "")),
    }));
  } catch {
    return items;
  }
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

    const { searchParams } = new URL(req.url);
    const refresh = searchParams.get("refresh") === "true";
    const locationSkipped = searchParams.get("locationSkipped") === "true";

    // Pre-auth IP DDoS guard only (high ceiling for Nigerian/mobile CGNAT & localhost; strict per-user limits apply below)
    const rateLimit = await checkRateLimit(req, {
      limit: 3000,
      windowSeconds: 60,
      identifierPrefix: "feed_ip_guard",
    });
    if (!rateLimit.allowed) {
      return rateLimit.response!;
    }

    const now = new Date();
    const servedAt = Date.now();
    const rawLimit = parseInt(searchParams.get("limit") || "15", 10);
    const rawOffset = parseInt(searchParams.get("offset") || "0", 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 15;
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.min(500, rawOffset)) : 0;
    const sharedAdId = searchParams.get("sharedAdId");

    const emailKey = email.toLowerCase().trim();

    // Run per-user sliding-window rate limit and cached profile lookup concurrently
    const [userRateLimit, prefetchedViewerProfile] = await Promise.all([
      checkRateLimit(req, {
        limit: refresh ? 25 : 90,
        windowSeconds: 60,
        identifier: emailKey,
        identifierPrefix: refresh ? "feed_user_refresh" : "feed_user_paginate",
      }),
      sharedAdId
        ? Promise.resolve<ViewerTargetingProfile | null>(null)
        : raceWithTimeout(
            getCachedProfile<ViewerTargetingProfile>(emailKey).catch(() => null),
            1200,
            () => null
          ),
    ]);
    if (!userRateLimit.allowed) {
      return (
        userRateLimit.response ||
        NextResponse.json(
          { error: "Too many feed requests. Please wait a moment and try again." },
          {
            status: 429,
            headers: {
              "Retry-After": String(userRateLimit.reset || 60),
            },
          }
        )
      );
    }

    const origin = req.nextUrl.origin || "https://paayh.com";
    const signFeedAds = (adsToSign: Ad[], scope: "feed" | "shared" = "feed") =>
      adsToSign.map((ad: Ad) => {
        const hasCpi =
          ad.cost_per_impression !== undefined && ad.cost_per_impression !== null;
        const hasImp = ad.impressions !== undefined && ad.impressions !== null;
        const isPlatformPost =
          (ad as any).is_platform_post === true ||
          Boolean(
            ad.is_admin_post ||
              isAdminEmail(ad.user_email || (ad as any).email) ||
              ((ad as any).is_platform_post !== false &&
                ((hasCpi && Number(ad.cost_per_impression) <= 0) ||
                  (hasImp && Number(ad.impressions) <= 0)))
          );
        const token = signAdImpressionToken(String(ad.id), emailKey, servedAt, scope);
        return {
          ...ad,
          ad_media: transformMediaUrlsToCdn(ad.ad_media, origin),
          is_admin_post: isPlatformPost,
          is_platform_post: isPlatformPost,
          _token: token,
          _served_at: servedAt,
          verification_token: token,
          served_at: servedAt,
        };
      });

    const normalizeViewerMutualsList = (rawMutuals: unknown): string[] | null => {
      const normalized = normalizeMutualTargets(rawMutuals);
      return normalized.length > 0 ? normalized : null;
    };

    // Dedicated single-ad branch: return ONLY the shared ad (never other feed ads)
    if (sharedAdId) {
      let sharedViewerMutuals: string[] | null = null;
      let sharedViewerHasLocation = false;
      try {
        const cachedSharedProfile = await raceWithTimeout(
          getCachedProfile<ViewerTargetingProfile>(emailKey).catch(() => null),
          600,
          () => null
        );
        if (cachedSharedProfile && (cachedSharedProfile as any).mutuals !== undefined) {
          sharedViewerMutuals = normalizeViewerMutualsList((cachedSharedProfile as any).mutuals);
          const c = String((cachedSharedProfile as any).country || "").trim();
          sharedViewerHasLocation = Boolean(c && c.toUpperCase() !== "PLACEHOLDER");
        } else {
          const { data: viewerMutualRow } = await supabaseReadOnly
            .from("users")
            .select("mutuals, country")
            .eq("email", emailKey)
            .maybeSingle();
          sharedViewerMutuals = normalizeViewerMutualsList(viewerMutualRow?.mutuals);
          const c = String((viewerMutualRow as any)?.country || "").trim();
          sharedViewerHasLocation = Boolean(c && c.toUpperCase() !== "PLACEHOLDER");
        }
      } catch {
        sharedViewerMutuals = null;
      }

      const sharedResult = await resolveSharedAdForFeed({
        sharedAdId,
        offset,
        pageAds: [],
        profilesMap: {},
        viewerEmail: emailKey,
      });
      const hydratedSharedAds = await hydrateFeedPollAndStyleMetadata(
        supabaseReadOnly,
        sharedResult.pageAds,
        emailKey
      );
      const signedSharedAds = signFeedAds(
        hydratedSharedAds,
        sharedViewerHasLocation ? "feed" : "shared"
      );
      const sanitizedShared = sanitizePublicFeedItems(signedSharedAds, sharedResult.profilesMap, {
        viewerEmail: emailKey,
        viewerMutuals: sharedViewerMutuals,
      });
      const annotatedSharedItems = await annotateItemsWithBookmarkState(
        sanitizedShared.items,
        emailKey
      );
      return NextResponse.json(
        {
          ads: annotatedSharedItems,
          profiles: sanitizedShared.profiles,
          sharedAdMode: true,
          ...(sharedResult.sharedAdUnavailable ? { sharedAdUnavailable: true } : {}),
        },
        {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
          },
        }
      );
    }

    const isViewerAdmin = isAdminEmail(emailKey);
    const feedPoolVersion = await raceWithTimeout(
      getFeedPoolCacheVersion().catch(() => "0"),
      250,
      () => "0"
    );
    const adIdsCacheKey = formatVersionedCacheKey(`feed:ad_ids:${emailKey}`, feedPoolVersion);
    const legacyAdsCacheKey = `feed:ads:${emailKey}`;
    const profilesCacheKey = formatVersionedCacheKey(`feed:profiles:${emailKey}`, feedPoolVersion);
    const viewerProfileCacheKey = `user:profile:${emailKey}`;
    const seenAdsSetKey = `seen:ads:${emailKey}`;
    const earnedAdsSetKey = `earned:ads:${emailKey}`;
    const blockedAdsSetKey = `blocked:ads:${emailKey}`;
    const blockedAdvertisersSetKey = `blocked:advertisers:${emailKey}`;
    const todayDate = now.toISOString().slice(0, 10);
    const pacingHashKey = `user:pacing:${emailKey}:${todayDate}`;
    const lastViewedHashKey = `user:last_viewed:${emailKey}`;

    let viewerProfile: ViewerTargetingProfile | null = prefetchedViewerProfile;
    let cachedAdIdsStr: string | null = null;
    let cachedProfilesStr: string | null = null;
    let seenAdIdsList: string[] = [];
    let earnedAdIdsList: string[] = [];
    let blockedAdIdsList: string[] = [];
    let blockedAdvertisersList: string[] = [];
    let todayPacingMap: Record<string, string> = {};
    let todayFreqMap: Record<string, string> = {};
    let lifetimeFreqMap: Record<string, string> = {};
    let cachedViewerProfileStr: string | null = null;
    let lastViewedMap: Record<string, string> = {};
    let redisSeenHydrated = false;

    if (!refresh) {
      const l1Feed = l1UserFeedCache.get(emailKey);
      if (
        l1Feed &&
        Date.now() < l1Feed.expiresAt &&
        (l1Feed.poolVersion ?? "0") === feedPoolVersion
      ) {
        cachedAdIdsStr = JSON.stringify(l1Feed.adIds);
        cachedProfilesStr = JSON.stringify(l1Feed.profilesMap);
      }
    }

    if (isRedisReady()) {
      // Stage 1 (O(1)): Only fetch small cache keys & tiny user blocklists.
      // Per-user lifetime sets/hashes are fetched in Stage 2 via candidate-scoped HMGET/SISMEMBER.
      const redisPipe = redisConnection.pipeline();
      const needRedisFeedCache = !refresh && (!cachedAdIdsStr || !cachedProfilesStr);
      if (needRedisFeedCache) {
        redisPipe.get(adIdsCacheKey);
        redisPipe.get(profilesCacheKey);
      }
      redisPipe.smembers(blockedAdsSetKey);
      redisPipe.smembers(blockedAdvertisersSetKey);
      if (!viewerProfile) {
        redisPipe.get(viewerProfileCacheKey);
      }

      const redisResultsRaw = await raceWithTimeout(
        redisPipe.exec().catch(() => []),
        1200,
        () => []
      );
      if (Array.isArray(redisResultsRaw) && redisResultsRaw.length > 0) {
        let offsetIdx = 0;
        if (needRedisFeedCache) {
          cachedAdIdsStr = (redisResultsRaw[0]?.[1] as string | null) || cachedAdIdsStr;
          cachedProfilesStr = (redisResultsRaw[1]?.[1] as string | null) || cachedProfilesStr;
          offsetIdx = 2;
        }
        blockedAdIdsList = (redisResultsRaw[offsetIdx]?.[1] as string[]) || [];
        blockedAdvertisersList = (redisResultsRaw[offsetIdx + 1]?.[1] as string[]) || [];
        if (!viewerProfile) {
          cachedViewerProfileStr = (redisResultsRaw[offsetIdx + 2]?.[1] as string | null) || null;
        }
      }
    }

    if (!viewerProfile && cachedViewerProfileStr) {
      try {
        viewerProfile = JSON.parse(cachedViewerProfileStr);
      } catch {}
    }

    // Resolve viewer profile from DB if still absent before location/targeting checks
    if (!viewerProfile) {
      const { data: dbUser } = await supabaseReadOnly
        .from("users")
        .select(
          "email, created_at, dob, country, state, location, gender, employment, employment_status, interest, lifestyle, behavior, personality, industry, is_career, is_affiliate, monetized, monetization_clicks, has_cancelled_monetization, mutuals"
        )
        .eq("email", emailKey)
        .maybeSingle();
      viewerProfile = (dbUser as ViewerTargetingProfile) || { email: emailKey };
    } else {
      viewerProfile = { ...viewerProfile, email: emailKey };
      if (!("mutuals" in viewerProfile) || !("created_at" in viewerProfile)) {
        try {
          const mutualQuery = supabaseReadOnly.from("users").select("mutuals, created_at");
          if (typeof (mutualQuery as any)?.eq === "function") {
            const eqQuery = (mutualQuery as any).eq("email", emailKey);
            if (typeof eqQuery?.maybeSingle === "function") {
              const { data: mutualRow } = await eqQuery.maybeSingle();
              if (mutualRow) {
                if (!("mutuals" in viewerProfile)) {
                  (viewerProfile as any).mutuals = mutualRow.mutuals ?? [];
                }
                if (mutualRow.created_at && !("created_at" in viewerProfile)) {
                  (viewerProfile as any).created_at = mutualRow.created_at;
                }
              }
            }
          }
        } catch {}
      }
    }

    const rawViewerMonetized = String((viewerProfile as any)?.monetized ?? "").toLowerCase().trim();
    const isViewerMonetized =
      !Boolean((viewerProfile as any)?.has_cancelled_monetization) &&
      rawViewerMonetized !== "no" &&
      (rawViewerMonetized === "yes" ||
        rawViewerMonetized === "true" ||
        (viewerProfile as any)?.monetized === true ||
        Number((viewerProfile as any)?.monetization_clicks || 0) >= 500 ||
        Boolean((viewerProfile as any)?.is_career) ||
        Boolean((viewerProfile as any)?.is_affiliate) ||
        isViewerAdmin);

    let viewerBehaviorSnapPromise: Promise<UserBehavioralSnapshot | null> | null = null;
    const getBehaviorSnapOnce = () => {
      if (!viewerBehaviorSnapPromise) {
        viewerBehaviorSnapPromise = getUserBehavioralSnapshot(emailKey).catch(() => null);
      }
      return viewerBehaviorSnapPromise;
    };

    const filterBehavioralAds = async <T extends Record<string, any>>(ads: T[]): Promise<T[]> => {
      if (!Array.isArray(ads) || ads.length === 0) return ads;
      const needsSnap = ads.some(
        (a) => Array.isArray(a?.target_behavior_segments) && a.target_behavior_segments.length > 0
      );
      const needsAny =
        needsSnap ||
        ads.some((a) => Array.isArray(a?.target_user_emails) && a.target_user_emails.length > 0);
      if (!needsAny) return ads;

      const snap = needsSnap ? await getBehaviorSnapOnce() : null;
      return ads.filter(
        (a) =>
          isEmailInMutualTargets(a?.mutual_targets, emailKey) ||
          matchesBehavioralTargeting({
            segments: a.target_behavior_segments,
            targetEmails: a.target_user_emails,
            viewerEmail: emailKey,
            isMonetized: isViewerMonetized,
            snapshot: snap,
          })
      );
    };

    const isViewerExempt = isExemptFromBarriersAndInactivity(emailKey, viewerProfile as any);
    const locationEnabled = hasViewerLocationEnabled(viewerProfile, locationSkipped, isViewerExempt);

    // Enforce Terms §1.4: general feed remains empty when location is skipped or missing
    if (!locationEnabled && !sharedAdId) {
      return NextResponse.json(
        {
          ads: [],
          profiles: {},
          locationRequired: true,
        },
        {
          headers: {
            "Cache-Control": "private, no-cache, no-store, must-revalidate",
          },
        }
      );
    }

    // Stage 2 (O(M)): Candidate-scoped HMGET + SMISMEMBER/SISMEMBER instead of O(N) HGETALL/SMEMBERS
    // over a user's entire lifetime history, plus rolling 60-day TTL hygiene on per-user keys.
    if (isRedisReady()) {
      const scopedIdSet = new Set<string>();
      if (sharedAdId) scopedIdSet.add(sharedAdId);
      if (cachedAdIdsStr) {
        try {
          const parsedCachedIds = JSON.parse(cachedAdIdsStr);
          if (Array.isArray(parsedCachedIds)) {
            for (const id of parsedCachedIds) {
              if (id) scopedIdSet.add(String(id));
            }
          }
        } catch {}
      }
      if (scopedIdSet.size === 0 || refresh) {
        const viewerCategories = resolveViewerRelevantCategories(viewerProfile);
        const countryPool = await loadSharedActiveAdsForCountry(
          String((viewerProfile as any)?.country || ""),
          viewerCategories
        ).catch(() => []);
        for (const ad of countryPool) {
          if (ad?.id) scopedIdSet.add(String(ad.id));
        }
      }

      const scopedIds = Array.from(scopedIdSet).slice(0, 400);
      const ROLLING_TTL_60D = 86400 * 60;
      const pipe2: any = redisConnection.pipeline();

      if (scopedIds.length > 0 && typeof pipe2?.hmget === "function") {
        const useSmismember = typeof pipe2.smismember === "function";
        pipe2.hmget(pacingHashKey, ...scopedIds);
        pipe2.hmget(`user:freq:${emailKey}:${todayDate}`, ...scopedIds);
        pipe2.hmget(`user:freq_lifetime:${emailKey}`, ...scopedIds);
        pipe2.hmget(lastViewedHashKey, ...scopedIds);
        if (useSmismember) {
          pipe2.smismember(seenAdsSetKey, ...scopedIds);
          pipe2.smismember(earnedAdsSetKey, ...scopedIds);
        } else if (typeof pipe2.sismember === "function") {
          for (const id of scopedIds) pipe2.sismember(seenAdsSetKey, id);
          for (const id of scopedIds) pipe2.sismember(earnedAdsSetKey, id);
        } else {
          pipe2.smembers(seenAdsSetKey);
          pipe2.smembers(earnedAdsSetKey);
        }
        const hydratedCmdIdx = useSmismember
          ? 6
          : typeof pipe2.sismember === "function"
          ? 4 + scopedIds.length * 2
          : 6;
        if (typeof pipe2.get === "function") {
          pipe2.get(`seen:hydrated:${emailKey}`);
        }
        // Rolling 60-day TTL so per-user Redis memory scales with active users, not lifetime history
        if (typeof pipe2.expire === "function") {
          pipe2.expire(seenAdsSetKey, ROLLING_TTL_60D);
          pipe2.expire(earnedAdsSetKey, ROLLING_TTL_60D);
          pipe2.expire(`user:freq_lifetime:${emailKey}`, ROLLING_TTL_60D);
          pipe2.expire(lastViewedHashKey, ROLLING_TTL_60D);
        }

        const r2 = await raceWithTimeout(
          pipe2.exec().catch(() => []),
          1200,
          () => []
        );
        if (Array.isArray(r2) && r2.length >= 6) {
          const mapHmget = (vals: unknown): Record<string, string> => {
            const out: Record<string, string> = {};
            if (!Array.isArray(vals)) return out;
            for (let i = 0; i < scopedIds.length; i++) {
              if (vals[i] !== null && vals[i] !== undefined) {
                out[scopedIds[i]] = String(vals[i]);
              }
            }
            return out;
          };
          todayPacingMap = mapHmget(r2[0]?.[1]);
          todayFreqMap = mapHmget(r2[1]?.[1]);
          lifetimeFreqMap = mapHmget(r2[2]?.[1]);
          lastViewedMap = mapHmget(r2[3]?.[1]);

          if (useSmismember) {
            const seenFlags = r2[4]?.[1];
            const earnedFlags = r2[5]?.[1];
            if (Array.isArray(seenFlags)) {
              for (let i = 0; i < scopedIds.length; i++) {
                if (Number(seenFlags[i]) === 1) seenAdIdsList.push(scopedIds[i]);
              }
            }
            if (Array.isArray(earnedFlags)) {
              for (let i = 0; i < scopedIds.length; i++) {
                if (Number(earnedFlags[i]) === 1) earnedAdIdsList.push(scopedIds[i]);
              }
            }
          } else if (typeof pipe2.sismember === "function") {
            const n = scopedIds.length;
            for (let i = 0; i < n; i++) {
              if (Number(r2[4 + i]?.[1]) === 1) seenAdIdsList.push(scopedIds[i]);
              if (Number(r2[4 + n + i]?.[1]) === 1) earnedAdIdsList.push(scopedIds[i]);
            }
          } else {
            seenAdIdsList = (r2[4]?.[1] as string[]) || [];
            earnedAdIdsList = (r2[5]?.[1] as string[]) || [];
          }
          if (typeof pipe2.get === "function" && r2[hydratedCmdIdx]?.[1] === "1") {
            redisSeenHydrated = true;
          }
        }
      } else if (scopedIds.length > 0 && typeof pipe2?.hgetall === "function") {
        // Fallback for mock Redis clients in unit tests that only implement hgetall/smembers
        pipe2.smembers(seenAdsSetKey);
        pipe2.hgetall(pacingHashKey);
        pipe2.hgetall(`user:freq:${emailKey}:${todayDate}`);
        pipe2.hgetall(`user:freq_lifetime:${emailKey}`);
        pipe2.hgetall(lastViewedHashKey);
        pipe2.smembers(earnedAdsSetKey);
        if (typeof pipe2.get === "function") {
          pipe2.get(`seen:hydrated:${emailKey}`);
        }
        const r2 = await raceWithTimeout(
          pipe2.exec().catch(() => []),
          1200,
          () => []
        );
        if (Array.isArray(r2) && r2.length >= 6) {
          seenAdIdsList = (r2[0]?.[1] as string[]) || [];
          todayPacingMap = (r2[1]?.[1] as Record<string, string>) || {};
          todayFreqMap = (r2[2]?.[1] as Record<string, string>) || {};
          lifetimeFreqMap = (r2[3]?.[1] as Record<string, string>) || {};
          lastViewedMap = (r2[4]?.[1] as Record<string, string>) || {};
          earnedAdIdsList = (r2[5]?.[1] as string[]) || [];
          if (typeof pipe2.get === "function" && r2[6]?.[1] === "1") {
            redisSeenHydrated = true;
          }
        }
      }
    }

    const userImpressionMap = new Map<string, UserImpressionInfo>();
    const l1UserImps = getL1UserAdImpressions(emailKey);
    const allKnownImpIds = new Set<string>([
      ...Object.keys(lifetimeFreqMap),
      ...Object.keys(todayFreqMap),
      ...Object.keys(todayPacingMap),
      ...Object.keys(lastViewedMap),
      ...Array.from(l1UserImps.keys()),
    ]);

    for (const adId of allKnownImpIds) {
      const l1Info = l1UserImps.get(adId);
      const todayCount = Math.max(
        Number(todayFreqMap[adId]) || 0,
        Number(todayPacingMap[adId]) || 0,
        l1Info?.today_view_count || 0
      );
      const totalCount = Math.max(
        Number(lifetimeFreqMap[adId]) || 0,
        todayCount,
        l1Info?.view_count || 0
      );
      const redisLast = lastViewedMap[adId] || null;
      const l1Last = l1Info?.last_viewed_at || null;
      const latestViewedAt =
        redisLast && l1Last
          ? redisLast >= l1Last
            ? redisLast
            : l1Last
          : l1Last || redisLast;

      if (totalCount > 0 || latestViewedAt) {
        userImpressionMap.set(adId, {
          view_count: totalCount,
          today_view_count: todayCount,
          last_viewed_at: latestViewedAt,
        });
      }
    }

    const { preloadInitialUserImpressionsIfEmpty, verifyCandidateImpressionsFromDb } =
      createImpressionDbVerifier({
        emailKey,
        todayDate,
        lastViewedHashKey,
        lifetimeFreqMap,
        userImpressionMap,
        redisSeenHydrated,
      });

    await preloadInitialUserImpressionsIfEmpty(!refresh && cachedAdIdsStr === "[]", locationEnabled);

    const safeSeenIds = Array.isArray(seenAdIdsList) ? seenAdIdsList : [];
    const safeEarnedIds = Array.isArray(earnedAdIdsList) ? earnedAdIdsList : [];
    const safeBlockedAdIds = Array.isArray(blockedAdIdsList) ? blockedAdIdsList : [];
    const safeBlockedAdvs = Array.isArray(blockedAdvertisersList) ? blockedAdvertisersList : [];
    const seenAdIdsSet = new Set<string>([...safeSeenIds, ...safeEarnedIds]);
    const blockedAdIdsSet = new Set<string>(safeBlockedAdIds);
    const blockedAdvertisersSet = new Set<string>(safeBlockedAdvs.map((e) => String(e).toLowerCase()));

    let pageAds: Ad[] = [];
    let profilesMap: Record<string, AdvertiserProfile> = {};
    let cacheHit = false;

    if (locationEnabled && !refresh && cachedAdIdsStr && cachedProfilesStr) {
      const cachedSlice = await resolveCachedFeedSlice({
        cachedAdIdsStr,
        cachedProfilesStr,
        offset,
        limit,
        nowMs: now.getTime(),
        todayDate,
        emailKey,
        viewerProfile,
        seenAdIdsSet,
        blockedAdIdsSet,
        blockedAdvertisersSet,
        userImpressionMap,
        todayPacingMap,
        todayFreqMap,
        filterBehavioralAds,
        verifyCandidateImpressionsFromDb,
      });
      pageAds = cachedSlice.pageAds;
      profilesMap = cachedSlice.profilesMap;
      cacheHit = cachedSlice.cacheHit;
    }

    if (locationEnabled && !cacheHit) {
      pageAds = await resolveColdFeedPool({
        email,
        emailKey,
        offset,
        limit,
        nowMs: now.getTime(),
        todayDate,
        viewerProfile,
        isViewerAdmin,
        seenAdIdsSet,
        blockedAdIdsSet,
        blockedAdvertisersSet,
        userImpressionMap,
        todayPacingMap,
        profilesMap,
        adIdsCacheKey,
        profilesCacheKey,
        legacyAdsCacheKey,
        seenAdsSetKey,
        feedPoolVersion,
        filterBehavioralAds,
        verifyCandidateImpressionsFromDb,
      });
    }

    if (pageAds.length > 0) {
      const missingPagePublisherEmails = Array.from(
        new Set(
          pageAds
            .map((ad: Ad) => ad.user_email)
            .filter(
              (em): em is string =>
                typeof em === "string" &&
                em.trim().length > 0 &&
                !profilesMap[em.toLowerCase().trim()]
            )
        )
      );
      if (missingPagePublisherEmails.length > 0) {
        await hydratePublisherProfiles(missingPagePublisherEmails, profilesMap);
      }
      pageAds = await hydrateFeedPollAndStyleMetadata(supabaseReadOnly, pageAds, emailKey);
    }

    const signedAds = signFeedAds(pageAds);
    const sanitizedFeed = sanitizePublicFeedItems(signedAds, profilesMap, {
      viewerEmail: emailKey,
      viewerMutuals: normalizeViewerMutualsList((viewerProfile as any)?.mutuals),
    });
    const annotatedFeedItems = await annotateItemsWithBookmarkState(sanitizedFeed.items, emailKey);

    return NextResponse.json(
      {
        ads: annotatedFeedItems,
        profiles: sanitizedFeed.profiles,
        ...(!locationEnabled ? { locationRequired: true } : {}),
      },
      {
        headers: {
          "Cache-Control": "private, no-cache, no-store, must-revalidate",
        },
      }
    );
  } catch (err: any) {
    console.error("❌ Unexpected error in GET /api/feed:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
