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
import {
  computeCampaignBroadeningPlan,
  evaluateAdTargeting,
  signAdImpressionToken,
  ViewerTargetingProfile,
} from "@/lib/targetingEngine";
import {
  getUserBehavioralSnapshot,
  matchesBehavioralTargeting,
  UserBehavioralSnapshot,
} from "@/lib/targeting/behavioralSegments";
import {
  AD_DETAIL_TTL_SECONDS,
  AD_SELECT_FIELDS,
  AD_SELECT_FIELDS_FALLBACK,
  AD_SELECT_FIELDS_MINIMAL,
  USER_FEED_IDS_TTL_SECONDS,
  hasViewerLocationEnabled,
  l1AdDetailsCache,
  l1UserFeedCache,
  setL1UserFeed,
} from "../../../lib/feed/feedCaches";
import {
  hydratePublisherProfiles,
  isPublisherAccountBlocked,
  loadSharedActiveAdsForCountry,
  sanitizePublicFeedItems,
} from "../../../lib/feed/poolLoader";
import { buildOrderedCandidateFeed, UserImpressionInfo } from "../../../lib/feed/feedRankerAndInterleaver";
import { resolveSharedAdForFeed } from "../../../lib/feed/sharedAdResolver";
import { hydrateFeedPollAndStyleMetadata } from "../../../lib/feed/pollVoteCache";
import { getL1UserAdImpressions, getPendingImpressionDeltas } from "@/lib/impressionBuffer";

export const dynamic = "force-dynamic";

let rpcGetFeedBrokenUntil = 0;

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
    const raceWithTimeout = <T>(
      promise: PromiseLike<T>,
      ms: number,
      onTimeout: () => T
    ): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        Promise.resolve(promise),
        new Promise<T>((resolve) => {
          timer = setTimeout(() => resolve(onTimeout()), ms);
        }),
      ]).finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      });
    };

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

    // Dedicated single-ad branch: return ONLY the shared ad (never other feed ads)
    if (sharedAdId) {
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
          "email, dob, country, state, location, gender, employment, employment_status, interest, lifestyle, behavior, personality, industry, is_career, is_affiliate, monetized"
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
    const completedOrCappedAdIds: string[] = [];

    // Merge Redis hashes + L1 in-memory pending user impressions so even un-flushed or partial keys are respected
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

    const mergeDbImpressionRow = (imp: any, backfillPipe: any | null) => {
      if (!imp?.ad_id) return;
      const adId = String(imp.ad_id);
      const prev = userImpressionMap.get(adId);
      const dbViews = Math.max(0, Number(imp.view_count || 0));
      const dbIsToday = Boolean(imp.last_viewed_at && String(imp.last_viewed_at).slice(0, 10) === todayDate);
      const dbToday = dbIsToday ? Math.max(0, Number(imp.today_view_count || 0)) : 0;
      const mergedToday = Math.max(prev?.today_view_count || 0, dbToday);
      const mergedTotal = Math.max(prev?.view_count || 0, dbViews, mergedToday);
      const dbLast = imp.last_viewed_at ? String(imp.last_viewed_at) : null;
      const prevLast = prev?.last_viewed_at || null;
      const mergedLast =
        prevLast && dbLast ? (prevLast >= dbLast ? prevLast : dbLast) : dbLast || prevLast;

      userImpressionMap.set(adId, {
        view_count: mergedTotal,
        today_view_count: mergedToday,
        last_viewed_at: mergedLast,
      });

      if (backfillPipe && dbViews > (Number(lifetimeFreqMap[adId]) || 0)) {
        backfillPipe.hset(`user:freq_lifetime:${emailKey}`, adId, String(mergedTotal));
        if (mergedLast) {
          backfillPipe.hset(lastViewedHashKey, adId, mergedLast);
        }
        if (mergedToday > 0) {
          backfillPipe.hset(`user:freq:${emailKey}:${todayDate}`, adId, String(mergedToday));
        }
      }
    };

    const isInstantEmptyL1Hit = !refresh && cachedAdIdsStr === "[]";
    let allDbImpressionsLoadedInRequest = false;
    if (userImpressionMap.size === 0 && !isInstantEmptyL1Hit && locationEnabled) {
      try {
        const { data: dbImpressions, error: dbImpErr } = await raceWithTimeout(
          supabaseReadOnly
            .from("ad_impressions")
            .select("ad_id, view_count, today_view_count, last_viewed_at")
            .eq("user_email", emailKey)
            .order("last_viewed_at", { ascending: false })
            .limit(1000),
          2000,
          () => ({ data: null as any[] | null, error: null as any })
        );

        if (!dbImpErr && Array.isArray(dbImpressions)) {
          allDbImpressionsLoadedInRequest = dbImpressions.length < 1000;
          if (dbImpressions.length > 0) {
            const backfillPipe = isRedisReady() ? redisConnection.pipeline() : null;
            dbImpressions.forEach((imp: any) => mergeDbImpressionRow(imp, backfillPipe));
            if (backfillPipe) {
              backfillPipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 30);
              backfillPipe.expire(lastViewedHashKey, 86400 * 30);
              backfillPipe.expire(`user:freq:${emailKey}:${todayDate}`, 86400 * 2);
              backfillPipe.exec().catch(() => {});
            }
          }
        }
      } catch {}
    }

    // Batched O(log N) Postgres verification on (user_email, ad_id) so Edge/DB-recorded impressions
    // are NEVER missed even when Redis already had partial entries for other ads.
    const verifyCandidateImpressionsFromDb = async (candidateIds: string[]) => {
      if (allDbImpressionsLoadedInRequest || candidateIds.length === 0) return;
      const uniqueIds = Array.from(new Set(candidateIds.filter(Boolean)));
      if (uniqueIds.length === 0) return;

      const CHUNK_SIZE = 200;
      const chunks: string[][] = [];
      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        chunks.push(uniqueIds.slice(i, i + CHUNK_SIZE));
      }

      try {
        const chunkRows = await raceWithTimeout(
          Promise.all(
            chunks.map(async (chunk) => {
              const q: any = supabaseReadOnly
                .from("ad_impressions")
                .select("ad_id, view_count, today_view_count, last_viewed_at")
                .eq("user_email", emailKey);
              if (typeof q?.in !== "function") return [] as any[];
              const inRes: any = q.in("ad_id", chunk);
              const { data } =
                typeof inRes?.limit === "function" ? await inRes.limit(CHUNK_SIZE) : await inRes;
              return Array.isArray(data) ? data : [];
            })
          ),
          1500,
          () => [] as any[][]
        );

        const flat = chunkRows.flat();
        if (flat.length > 0) {
          const backfillPipe = isRedisReady() ? redisConnection.pipeline() : null;
          flat.forEach((imp: any) => mergeDbImpressionRow(imp, backfillPipe));
          if (backfillPipe) {
            backfillPipe.expire(`user:freq_lifetime:${emailKey}`, 86400 * 30);
            backfillPipe.expire(lastViewedHashKey, 86400 * 30);
            backfillPipe.expire(`user:freq:${emailKey}:${todayDate}`, 86400 * 2);
            backfillPipe.exec().catch(() => {});
          }
        }
      } catch {}
    };

    const seenAdIdsSet = new Set<string>([...seenAdIdsList, ...earnedAdIdsList]);
    const blockedAdIdsSet = new Set<string>(blockedAdIdsList);
    const blockedAdvertisersSet = new Set<string>(blockedAdvertisersList.map((e) => e.toLowerCase()));

    let pageAds: Ad[] = [];
    let profilesMap: Record<string, AdvertiserProfile> = {};
    let cacheHit = false;

    if (locationEnabled && !refresh && cachedAdIdsStr && cachedProfilesStr) {
      try {
        const cachedAdIds: string[] = JSON.parse(cachedAdIdsStr);
        profilesMap = JSON.parse(cachedProfilesStr);

        const uniqueCachedIds = Array.from(new Set(cachedAdIds));
        const seenOrBlockedBeforeOffset = uniqueCachedIds
          .slice(0, offset)
          .filter((id) => seenAdIdsSet.has(id) || blockedAdIdsSet.has(id)).length;
        const effectiveOffset = Math.max(0, offset - seenOrBlockedBeforeOffset);

        const eligibleIds = uniqueCachedIds.filter(
          (id) => !seenAdIdsSet.has(id) && !blockedAdIdsSet.has(id)
        );
        const windowLen = Math.max(limit * 3, 45);
        const slicedIds = eligibleIds.slice(effectiveOffset, effectiveOffset + windowLen);

        if (slicedIds.length > 0) {
          const fetchedDetailsMap: Record<string, Ad> = {};
          const redisLookupIds: string[] = [];

          for (const adId of slicedIds) {
            const l1Detail = l1AdDetailsCache.get(adId);
            if (l1Detail && Date.now() < l1Detail.expiresAt) {
              const adDetail = l1Detail.ad;
              if (!adDetail.user_email || !blockedAdvertisersSet.has(adDetail.user_email.toLowerCase())) {
                fetchedDetailsMap[adId] = adDetail;
              }
            } else {
              redisLookupIds.push(adId);
            }
          }

          const missingIds: string[] = [];
          if (redisLookupIds.length > 0 && isRedisReady()) {
            const detailKeys = redisLookupIds.map((id) => `ad:detail:${id}`);
            const cachedDetailsRaw = await raceWithTimeout(
              redisConnection.mget(detailKeys).catch(() => []),
              1200,
              () => []
            );
            if (Array.isArray(cachedDetailsRaw)) {
              cachedDetailsRaw.forEach((raw, idx) => {
                const adId = redisLookupIds[idx];
                if (raw) {
                  try {
                    const adDetail: Ad = JSON.parse(raw);
                    l1AdDetailsCache.set(adId, {
                      ad: adDetail,
                      expiresAt: Date.now() + AD_DETAIL_TTL_SECONDS * 1000,
                    });
                    if (adDetail.user_email && blockedAdvertisersSet.has(adDetail.user_email.toLowerCase())) {
                      return;
                    }
                    fetchedDetailsMap[adId] = adDetail;
                  } catch {
                    missingIds.push(adId);
                  }
                } else {
                  missingIds.push(adId);
                }
              });
            } else {
              missingIds.push(...redisLookupIds);
            }
          } else {
            missingIds.push(...redisLookupIds);
          }

          if (missingIds.length > 0) {
            const primaryMissingRes = await supabaseReadOnly
              .from("addsactive")
              .select(AD_SELECT_FIELDS)
              .in("id", missingIds);
            let dbMissing = primaryMissingRes.data as any[] | null;
            let dbErr = primaryMissingRes.error;

            if (dbErr) {
              const fbMissing = await supabaseReadOnly
                .from("addsactive")
                .select(AD_SELECT_FIELDS_FALLBACK)
                .in("id", missingIds);
              dbMissing = fbMissing.data as any[] | null;
              dbErr = fbMissing.error;
              if (dbErr) {
                const minMissing = await supabaseReadOnly
                  .from("addsactive")
                  .select(AD_SELECT_FIELDS_MINIMAL)
                  .in("id", missingIds);
                dbMissing = minMissing.data as any[] | null;
                dbErr = minMissing.error;
              }
            }

            if (!dbErr && dbMissing) {
              const pipeline = isRedisReady() ? redisConnection.pipeline() : null;
              dbMissing.forEach((ad: any) => {
                l1AdDetailsCache.set(ad.id, {
                  ad,
                  expiresAt: Date.now() + AD_DETAIL_TTL_SECONDS * 1000,
                });
                if (ad.user_email && blockedAdvertisersSet.has(ad.user_email.toLowerCase())) {
                  return;
                }
                fetchedDetailsMap[ad.id] = ad;
                if (pipeline) {
                  pipeline.set(`ad:detail:${ad.id}`, JSON.stringify(ad), "EX", AD_DETAIL_TTL_SECONDS);
                }
              });
              if (pipeline) pipeline.exec().catch(() => {});
            }
          }

          const [pendingImpDeltas, behaviorMatchedCachedAds] = await Promise.all([
            getPendingImpressionDeltas(slicedIds, { includeL1: true }).catch(() => ({} as Record<string, number>)),
            filterBehavioralAds(Object.values(fetchedDetailsMap)),
            verifyCandidateImpressionsFromDb(slicedIds),
          ]);
          const behaviorAllowedIds = new Set(behaviorMatchedCachedAds.map((a) => String(a.id)));

          const strictCacheAds: Ad[] = [];
          const relaxedGeoDemoCacheAds: Ad[] = [];

          for (const id of slicedIds) {
            const ad = fetchedDetailsMap[id];
            if (!ad) continue;
            if (!behaviorAllowedIds.has(String(id))) continue;
            if ((ad as any).is_paused === true || ad.completed_at) continue;
            const impressionsTarget = Number(ad.impressions || 0);
            const impressionCount =
              Number(ad.impression_count ?? ad.view_count ?? 0) + Number(pendingImpDeltas[ad.id] || 0);
            if (!ad.is_admin_post && impressionsTarget > 0 && impressionCount >= impressionsTarget) continue;

            const plan = computeCampaignBroadeningPlan(ad as any, now.getTime());
            if (plan.isScheduledFuture || plan.isExpiredPlatformPost) continue;

            const dailyCap = Number((ad as any).daily_impression_cap || 0);
            if (dailyCap > 0 && (ad as any).last_reset_date === todayDate) {
              const effectiveDailyCap = dailyCap + Math.max(0, Number((ad as any).rollover_balance || 0));
              if (Number((ad as any).daily_impression_count || 0) >= effectiveDailyCap) continue;
            }

            const imp = userImpressionMap.get(ad.id);
            const isToday = imp?.last_viewed_at && imp.last_viewed_at.slice(0, 10) === todayDate;
            const viewsToday = Math.max(
              Number(todayPacingMap[ad.id] || 0),
              Number(todayFreqMap[ad.id] || 0),
              isToday ? imp?.today_view_count || 0 : 0
            );
            const rawTotalViews = imp
              ? imp.view_count || 0
              : seenAdIdsSet.has(ad.id)
              ? plan.baseUserCap
              : 0;
            const totalViews = Math.max(rawTotalViews, viewsToday);

            const explicitAdminCap =
              ad.is_admin_post && Number(ad.user_frequency_cap) > 0
                ? Math.max(1, Math.floor(Number(ad.user_frequency_cap)))
                : null;
            if (!ad.is_admin_post && totalViews >= plan.effectiveUserCap) continue;
            if (explicitAdminCap !== null && totalViews >= explicitAdminCap) continue;

            if (totalViews > 0) {
              if (!ad.is_admin_post && viewsToday >= plan.dailyUserCap) continue;
              if (imp?.last_viewed_at) {
                const lastViewedMs = new Date(imp.last_viewed_at).getTime();
                if (!isNaN(lastViewedMs) && now.getTime() - lastViewedMs < plan.minSpacingMs) {
                  continue;
                }
              }
            }

            const check = evaluateAdTargeting(
              ad as any,
              { ...viewerProfile, email: emailKey },
              {
                allowRolloverPsychographics: plan.broadeningStage >= 1,
                broadeningStage: plan.broadeningStage,
              }
            );
            if (check.matches) {
              strictCacheAds.push(ad);
            } else if (plan.broadeningStage === 0) {
              const relaxedCheck = evaluateAdTargeting(
                ad as any,
                { ...viewerProfile, email: emailKey },
                {
                  allowRolloverPsychographics: true,
                  broadeningStage: 0,
                }
              );
              if (relaxedCheck.matches) {
                relaxedGeoDemoCacheAds.push(ad);
              }
            }
          }

          const combinedCacheAds =
            strictCacheAds.length < 15 && relaxedGeoDemoCacheAds.length > 0
              ? [...strictCacheAds, ...relaxedGeoDemoCacheAds]
              : strictCacheAds;
          pageAds = combinedCacheAds.slice(0, limit);
        }

        // If offset=0 had cached candidate IDs that all became capped/exhausted, fall through to fresh pool load
        cacheHit = !(offset === 0 && uniqueCachedIds.length > 0 && pageAds.length === 0);
      } catch (err: any) {
        console.error("❌ Cache read error in feed route:", err.message || err);
      }
    }

    if (locationEnabled && !cacheHit) {
      let rawAds: any[] = [];
      if (Date.now() >= rpcGetFeedBrokenUntil) {
        const rpcRes = await raceWithTimeout(
          supabaseReadOnly.rpc("get_user_feed", {
            p_user_email: email,
            p_limit: 100,
            p_offset: 0,
          }),
          2500,
          () => ({ data: null, error: new Error("get_user_feed timeout") }) as any
        );
        if (rpcRes.error) {
          rpcGetFeedBrokenUntil = Date.now() + 30 * 60 * 1000;
          console.warn("⚠️ RPC get_user_feed schema mismatch (circuit-breaker active for 30m); using indexed addsactive pool.");
        } else if (rpcRes.data && rpcRes.data.length > 0) {
          rawAds = rpcRes.data;
        }
      }

      if (rawAds.length === 0) {
        rawAds = await loadSharedActiveAdsForCountry(viewerProfile?.country || "");
      }

      if (rawAds.length > 0) {
        const coldCandidateIds = rawAds
          .map((a: any) => String(a?.id || ""))
          .filter(Boolean);
        const [pendingColdImps] = await Promise.all([
          getPendingImpressionDeltas(coldCandidateIds, { includeL1: true }).catch(
            () => ({} as Record<string, number>)
          ),
          verifyCandidateImpressionsFromDb(coldCandidateIds),
        ]);
        if (Object.keys(pendingColdImps).length > 0) {
          rawAds = rawAds.map((a: any) => {
            const delta = a?.id ? Number(pendingColdImps[String(a.id)] || 0) : 0;
            return delta > 0
              ? { ...a, impression_count: Number(a.impression_count || 0) + delta }
              : a;
          });
        }
      }

      rawAds = await filterBehavioralAds(rawAds);

      const built = buildOrderedCandidateFeed({
        rawAds,
        viewerProfile,
        emailKey,
        isViewerAdmin,
        seenAdIdsSet,
        blockedAdIdsSet,
        blockedAdvertisersSet,
        userImpressionMap,
        todayPacingMap,
        todayDate,
        nowMs: now.getTime(),
      });
      const orderedCandidateAds = built.orderedCandidateAds;
      completedOrCappedAdIds.push(...built.completedOrCappedAdIds);

      const publisherEmails = Array.from(
        new Set(orderedCandidateAds.map((ad: Ad) => ad.user_email).filter(Boolean))
      ) as string[];

      await hydratePublisherProfiles(publisherEmails, profilesMap);
      const activeOrderedAds = orderedCandidateAds.filter(
        (ad: Ad) => !isPublisherAccountBlocked(ad.user_email || (ad as any).email)
      );
      setL1UserFeed(emailKey, activeOrderedAds.map((a: Ad) => a.id), profilesMap);

      const detailExp = Date.now() + AD_DETAIL_TTL_SECONDS * 1000;
      activeOrderedAds.forEach((ad: Ad) => {
        l1AdDetailsCache.set(ad.id, { ad, expiresAt: detailExp });
      });

      const candidateAdIds = activeOrderedAds.map((a: Ad) => a.id);

      if (isRedisReady()) {
        try {
          const pipeline = redisConnection.pipeline();
          pipeline.set(adIdsCacheKey, JSON.stringify(candidateAdIds), "EX", USER_FEED_IDS_TTL_SECONDS);
          pipeline.set(profilesCacheKey, JSON.stringify(profilesMap), "EX", USER_FEED_IDS_TTL_SECONDS);
          pipeline.del(legacyAdsCacheKey);

          if (completedOrCappedAdIds.length > 0) {
            pipeline.sadd(seenAdsSetKey, ...completedOrCappedAdIds);
            pipeline.expire(seenAdsSetKey, 86400 * 30);
          }

          activeOrderedAds.forEach((ad: Ad) => {
            pipeline.set(`ad:detail:${ad.id}`, JSON.stringify(ad), "EX", AD_DETAIL_TTL_SECONDS);
          });

          // Non-blocking Redis write-back after L1 warm + response payload already constructed
          pipeline.exec().catch(() => {});
        } catch {}
      }

      pageAds = activeOrderedAds.slice(offset, offset + limit);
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
    }

    if (pageAds.length > 0) {
      pageAds = await hydrateFeedPollAndStyleMetadata(supabaseReadOnly, pageAds, emailKey);
    }

    const signedAds = signFeedAds(pageAds);
    const sanitizedFeed = sanitizePublicFeedItems(signedAds, profilesMap, {
      viewerEmail: emailKey,
      viewerMutuals: Array.isArray((viewerProfile as any)?.mutuals)
        ? ((viewerProfile as any).mutuals as string[])
        : null,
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
