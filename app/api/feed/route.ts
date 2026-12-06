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
  hasViewerLocationEnabled,
  l1UserFeedCache,
} from "../../../lib/feed/feedCaches";
import {
  hydratePublisherProfiles,
  sanitizePublicFeedItems,
} from "../../../lib/feed/poolLoader";
import { UserImpressionInfo } from "../../../lib/feed/feedRankerAndInterleaver";
import { resolveSharedAdForFeed } from "../../../lib/feed/sharedAdResolver";
import { hydrateFeedPollAndStyleMetadata } from "../../../lib/feed/pollVoteCache";
import { getL1UserAdImpressions } from "@/lib/impressionBuffer";
import {
  createImpressionDbVerifier,
  raceWithTimeout,
  resolveCachedFeedSlice,
  resolveColdFeedPool,
} from "./feedCandidateResolver";

export const dynamic = "force-dynamic";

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
    if (!email && process.env.NODE_ENV !== "production") {
      const devHeader = req.headers.get("x-user-email");
      if (devHeader && devHeader.includes("@")) {
        email = devHeader.toLowerCase().trim();
      }
    }
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const refresh = searchParams.get("refresh") === "true";
    const locationSkipped = searchParams.get("locationSkipped") === "true";

    // Pre-auth IP DDoS guard only (high ceiling so 500M carrier CGNAT & localhost never get locked out)
    const rateLimit = await checkRateLimit(req, {
      limit: 600,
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
    const signFeedAds = (adsToSign: Ad[]) =>
      adsToSign.map((ad: Ad) => {
        const isPlatformPost = Boolean(
          ad.is_admin_post ||
            isAdminEmail(ad.user_email || (ad as any).email) ||
            !ad.cost_per_impression ||
            Number(ad.cost_per_impression) <= 0 ||
            !ad.impressions ||
            Number(ad.impressions) <= 0
        );
        const token = signAdImpressionToken(String(ad.id), emailKey, servedAt);
        return {
          ...ad,
          ad_media: transformMediaUrlsToCdn(ad.ad_media, origin),
          is_admin_post: isPlatformPost,
          cost_per_impression: isPlatformPost ? 0 : Number(ad.cost_per_impression || 0),
          impressions: isPlatformPost ? 0 : Number(ad.impressions || 0),
          _token: token,
          _served_at: servedAt,
          verification_token: token,
          served_at: servedAt,
        };
      });

    const normalizeViewerMutualsList = (rawMutuals: unknown): string[] | null => {
      if (Array.isArray(rawMutuals)) {
        return rawMutuals.map((m) => String(m || "").toLowerCase().trim()).filter(Boolean);
      }
      if (typeof rawMutuals === "string" && rawMutuals.trim()) {
        return rawMutuals
          .split(",")
          .map((m) => m.toLowerCase().trim())
          .filter(Boolean);
      }
      return null;
    };

    // Dedicated single-ad branch: return ONLY the shared ad (never other feed ads)
    if (sharedAdId) {
      let sharedViewerMutuals: string[] | null = null;
      try {
        const cachedSharedProfile = await raceWithTimeout(
          getCachedProfile<ViewerTargetingProfile>(emailKey).catch(() => null),
          600,
          () => null
        );
        if (cachedSharedProfile && (cachedSharedProfile as any).mutuals !== undefined) {
          sharedViewerMutuals = normalizeViewerMutualsList((cachedSharedProfile as any).mutuals);
        } else {
          const { data: viewerMutualRow } = await supabaseReadOnly
            .from("users")
            .select("mutuals")
            .eq("email", emailKey)
            .maybeSingle();
          sharedViewerMutuals = normalizeViewerMutualsList(viewerMutualRow?.mutuals);
        }
      } catch {
        sharedViewerMutuals = null;
      }

      const sharedResult = await resolveSharedAdForFeed({
        sharedAdId,
        offset,
        pageAds: [],
        profilesMap: {},
      });
      const hydratedSharedAds = await hydrateFeedPollAndStyleMetadata(
        supabaseReadOnly,
        sharedResult.pageAds,
        emailKey
      );
      const signedSharedAds = signFeedAds(hydratedSharedAds);
      const sanitizedShared = sanitizePublicFeedItems(signedSharedAds, sharedResult.profilesMap, {
        viewerEmail: emailKey,
        viewerMutuals: sharedViewerMutuals,
      });
      return NextResponse.json(
        {
          ads: sanitizedShared.items,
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
    const adIdsCacheKey = `feed:ad_ids:${emailKey}`;
    const legacyAdsCacheKey = `feed:ads:${emailKey}`;
    const profilesCacheKey = `feed:profiles:${emailKey}`;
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

    if (!refresh) {
      const l1Feed = l1UserFeedCache.get(emailKey);
      if (l1Feed && Date.now() < l1Feed.expiresAt) {
        cachedAdIdsStr = JSON.stringify(l1Feed.adIds);
        cachedProfilesStr = JSON.stringify(l1Feed.profilesMap);
      }
    }

    if (isRedisReady()) {
      const redisPipe = redisConnection.pipeline();
      const needRedisFeedCache = !refresh && (!cachedAdIdsStr || !cachedProfilesStr);
      if (needRedisFeedCache) {
        redisPipe.get(adIdsCacheKey);
        redisPipe.get(profilesCacheKey);
      }
      redisPipe.smembers(seenAdsSetKey);
      redisPipe.smembers(blockedAdsSetKey);
      redisPipe.smembers(blockedAdvertisersSetKey);
      redisPipe.hgetall(pacingHashKey);
      redisPipe.hgetall(`user:freq:${emailKey}:${todayDate}`);
      redisPipe.hgetall(`user:freq_lifetime:${emailKey}`);
      if (!viewerProfile) {
        redisPipe.get(viewerProfileCacheKey);
      }
      redisPipe.hgetall(lastViewedHashKey);
      redisPipe.smembers(earnedAdsSetKey);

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
        seenAdIdsList = (redisResultsRaw[offsetIdx]?.[1] as string[]) || [];
        blockedAdIdsList = (redisResultsRaw[offsetIdx + 1]?.[1] as string[]) || [];
        blockedAdvertisersList = (redisResultsRaw[offsetIdx + 2]?.[1] as string[]) || [];
        todayPacingMap = (redisResultsRaw[offsetIdx + 3]?.[1] as Record<string, string>) || {};
        todayFreqMap = (redisResultsRaw[offsetIdx + 4]?.[1] as Record<string, string>) || {};
        lifetimeFreqMap = (redisResultsRaw[offsetIdx + 5]?.[1] as Record<string, string>) || {};
        if (!viewerProfile) {
          cachedViewerProfileStr = (redisResultsRaw[offsetIdx + 6]?.[1] as string | null) || null;
          lastViewedMap = (redisResultsRaw[offsetIdx + 7]?.[1] as Record<string, string>) || {};
          earnedAdIdsList = (redisResultsRaw[offsetIdx + 8]?.[1] as string[]) || [];
        } else {
          lastViewedMap = (redisResultsRaw[offsetIdx + 6]?.[1] as Record<string, string>) || {};
          earnedAdIdsList = (redisResultsRaw[offsetIdx + 7]?.[1] as string[]) || [];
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
          "email, dob, country, state, location, gender, employment, employment_status, interest, lifestyle, behavior, personality, industry, is_career, is_affiliate, monetized, mutuals"
        )
        .eq("email", emailKey)
        .maybeSingle();
      viewerProfile = (dbUser as ViewerTargetingProfile) || { email: emailKey };
    } else {
      viewerProfile = { ...viewerProfile, email: emailKey };
    }

    const isViewerMonetized =
      (viewerProfile as any)?.monetized === "yes" ||
      (viewerProfile as any)?.monetized === "true" ||
      (viewerProfile as any)?.monetized === true;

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
      return ads.filter((a) =>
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
      });

    await preloadInitialUserImpressionsIfEmpty(!refresh && cachedAdIdsStr === "[]", locationEnabled);

    const seenAdIdsSet = new Set<string>([...seenAdIdsList, ...earnedAdIdsList]);
    const blockedAdIdsSet = new Set<string>(blockedAdIdsList);
    const blockedAdvertisersSet = new Set<string>(blockedAdvertisersList.map((e) => e.toLowerCase()));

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

    return NextResponse.json(
      {
        ads: sanitizedFeed.items,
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
