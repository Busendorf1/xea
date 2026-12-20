import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { Ad, AdvertiserProfile } from "@/types/ads";
import {
  computeCampaignBroadeningPlan,
  evaluateAdTargeting,
  ViewerTargetingProfile,
} from "@/lib/targetingEngine";
import {
  AD_DETAIL_TTL_SECONDS,
  AD_SELECT_FIELDS,
  AD_SELECT_FIELDS_FALLBACK,
  AD_SELECT_FIELDS_MINIMAL,
  USER_FEED_IDS_TTL_SECONDS,
  l1AdDetailsCache,
  setL1UserFeed,
} from "../../../lib/feed/feedCaches";
import {
  hydratePublisherProfiles,
  isPublisherAccountBlocked,
  loadSharedActiveAdsForCountry,
} from "../../../lib/feed/poolLoader";
import {
  buildOrderedCandidateFeed,
  UserImpressionInfo,
} from "../../../lib/feed/feedRankerAndInterleaver";
import { getPendingImpressionDeltas } from "@/lib/impressionBuffer";
import {
  evaluateFreshCohortEnrollment,
  loadReservedSlotsByAdIds,
} from "@/lib/ads/retargetCohort";

let rpcGetFeedBrokenUntil = 0;

export function raceWithTimeout<T>(
  promise: PromiseLike<T>,
  ms: number,
  onTimeout: () => T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve(promise),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(onTimeout()), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function createImpressionDbVerifier(params: {
  emailKey: string;
  todayDate: string;
  lastViewedHashKey: string;
  lifetimeFreqMap: Record<string, string>;
  userImpressionMap: Map<string, UserImpressionInfo>;
}) {
  const { emailKey, todayDate, lastViewedHashKey, lifetimeFreqMap, userImpressionMap } = params;
  let allDbImpressionsLoadedInRequest = false;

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

  const preloadInitialUserImpressionsIfEmpty = async (
    isInstantEmptyL1Hit: boolean,
    locationEnabled: boolean
  ) => {
    if (userImpressionMap.size > 0 || isInstantEmptyL1Hit || !locationEnabled) return;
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
  };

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

  return { preloadInitialUserImpressionsIfEmpty, verifyCandidateImpressionsFromDb };
}

export async function resolveCachedFeedSlice(params: {
  cachedAdIdsStr: string;
  cachedProfilesStr: string;
  offset: number;
  limit: number;
  nowMs: number;
  todayDate: string;
  emailKey: string;
  viewerProfile: ViewerTargetingProfile;
  seenAdIdsSet: Set<string>;
  blockedAdIdsSet: Set<string>;
  blockedAdvertisersSet: Set<string>;
  userImpressionMap: Map<string, UserImpressionInfo>;
  todayPacingMap: Record<string, string>;
  todayFreqMap: Record<string, string>;
  filterBehavioralAds: <T extends Record<string, any>>(ads: T[]) => Promise<T[]>;
  verifyCandidateImpressionsFromDb: (ids: string[]) => Promise<void>;
}): Promise<{ pageAds: Ad[]; profilesMap: Record<string, AdvertiserProfile>; cacheHit: boolean }> {
  const {
    cachedAdIdsStr,
    cachedProfilesStr,
    offset,
    limit,
    nowMs,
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
  } = params;

  let pageAds: Ad[] = [];
  let profilesMap: Record<string, AdvertiserProfile> = {};
  let cacheHit = false;

  try {
    const cachedAdIds: string[] = JSON.parse(cachedAdIdsStr);
    profilesMap = JSON.parse(cachedProfilesStr);

    const uniqueCachedIds = Array.from(new Set(cachedAdIds));
    const seenOrBlockedBeforeOffset = uniqueCachedIds
      .slice(0, offset)
      .filter((id) => seenAdIdsSet.has(id) || blockedAdIdsSet.has(id)).length;
    const effectiveOffset = Math.max(0, offset - seenOrBlockedBeforeOffset);

    // Allow cached candidates that are NOT blocked and either unseen OR have tracked impressions
    // so frequency-capped retargets and rollover cap expansions are evaluated by the strict per-ad check below
    // rather than permanently suppressed by a stale seen:ads / earned:ads set entry.
    const eligibleIds = uniqueCachedIds.filter(
      (id) => !blockedAdIdsSet.has(id) && (!seenAdIdsSet.has(id) || userImpressionMap.has(id))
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

      const multiViewCandidateIds = Object.values(fetchedDetailsMap)
        .filter((a) => !a?.is_admin_post && Number(a?.user_frequency_cap || 1) > 1)
        .map((a) => String(a.id));

      const [pendingImpDeltas, behaviorMatchedCachedAds, reservedSlotsByAdId] = await Promise.all([
        getPendingImpressionDeltas(slicedIds, { includeL1: true }).catch(() => ({} as Record<string, number>)),
        filterBehavioralAds(Object.values(fetchedDetailsMap)),
        multiViewCandidateIds.length > 0
          ? raceWithTimeout(
              loadReservedSlotsByAdIds(multiViewCandidateIds, supabaseReadOnly),
              1000,
              () => ({} as Record<string, number>)
            )
          : Promise.resolve({} as Record<string, number>),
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

        const plan = computeCampaignBroadeningPlan(ad as any, nowMs);
        if (plan.isScheduledFuture || plan.isExpiredPlatformPost) continue;

        const isMutualTargetViewer =
          Array.isArray((ad as any).mutual_targets) &&
          (ad as any).mutual_targets.some(
            (entry: unknown) => String(entry ?? "").toLowerCase().trim() === emailKey
          );

        const dailyCap = Number((ad as any).daily_impression_cap || 0);
        if (!isMutualTargetViewer && dailyCap > 0 && (ad as any).last_reset_date === todayDate) {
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
        if (isMutualTargetViewer && totalViews >= 1) continue;
        if (!isMutualTargetViewer && !ad.is_admin_post && totalViews >= plan.effectiveUserCap) continue;
        if (explicitAdminCap !== null && totalViews >= explicitAdminCap) continue;

        if (totalViews > 0) {
          if (!ad.is_admin_post && viewsToday >= plan.dailyUserCap) continue;
          if (imp?.last_viewed_at) {
            const lastViewedMs = new Date(imp.last_viewed_at).getTime();
            if (!isNaN(lastViewedMs) && nowMs - lastViewedMs < plan.minSpacingMs) {
              continue;
            }
          }
        } else if (!isMutualTargetViewer && !ad.is_admin_post && plan.effectiveUserCap > 1) {
          const reservedSlots = Number(reservedSlotsByAdId[ad.id] || 0);
          if (reservedSlots > 0 || (impressionsTarget > 0 && impressionsTarget - impressionCount < plan.effectiveUserCap)) {
            const cohortCheck = evaluateFreshCohortEnrollment({
              impressionsTarget,
              impressionCount,
              effectiveUserCap: plan.effectiveUserCap,
              broadeningStage: plan.broadeningStage,
              reservedSlots,
              isPlatformPost: plan.isPlatformPost,
            });
            if (!cohortCheck.allowed) continue;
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

    cacheHit = !(offset === 0 && uniqueCachedIds.length > 0 && pageAds.length === 0);
  } catch (err: any) {
    console.error("❌ Cache read error in feed route:", err.message || err);
  }

  return { pageAds, profilesMap, cacheHit };
}

export async function resolveColdFeedPool(params: {
  email: string;
  emailKey: string;
  offset: number;
  limit: number;
  nowMs: number;
  todayDate: string;
  viewerProfile: ViewerTargetingProfile;
  isViewerAdmin: boolean;
  seenAdIdsSet: Set<string>;
  blockedAdIdsSet: Set<string>;
  blockedAdvertisersSet: Set<string>;
  userImpressionMap: Map<string, UserImpressionInfo>;
  todayPacingMap: Record<string, string>;
  profilesMap: Record<string, AdvertiserProfile>;
  adIdsCacheKey: string;
  profilesCacheKey: string;
  legacyAdsCacheKey: string;
  seenAdsSetKey: string;
  filterBehavioralAds: <T extends Record<string, any>>(ads: T[]) => Promise<T[]>;
  verifyCandidateImpressionsFromDb: (ids: string[]) => Promise<void>;
}): Promise<Ad[]> {
  const {
    email,
    emailKey,
    offset,
    limit,
    nowMs,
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
  } = params;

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

  // Also include cross-country active ads that explicitly target this viewer via mutual_targets
  if (emailKey) {
    try {
      const fetchMutualAds = async (selectFields: string) => {
        const mQ: any = supabaseReadOnly
          .from("addsactive")
          .select(selectFields)
          .is("completed_at", null)
          .or("is_paused.is.null,is_paused.eq.false");
        if (typeof mQ?.contains !== "function") return { data: null, error: null };
        return raceWithTimeout(
          mQ.contains("mutual_targets", [emailKey]).limit(25),
          1200,
          () => ({ data: null, error: null }) as any
        );
      };
      let mutualRes = await fetchMutualAds(AD_SELECT_FIELDS);
      if (mutualRes?.error) {
        mutualRes = await fetchMutualAds(AD_SELECT_FIELDS_FALLBACK);
      }
      if (!mutualRes?.error && Array.isArray(mutualRes?.data) && mutualRes.data.length > 0) {
        const seenIds = new Set(rawAds.map((a: any) => String(a?.id || "")));
        for (const mAd of mutualRes.data) {
          if (mAd?.id && !seenIds.has(String(mAd.id))) {
            rawAds.push(mAd);
            seenIds.add(String(mAd.id));
          }
        }
      }
    } catch {}
  }

  let reservedSlotsByAdId: Record<string, number> = {};
  if (rawAds.length > 0) {
    const coldCandidateIds = rawAds
      .map((a: any) => String(a?.id || ""))
      .filter(Boolean);
    const coldMultiViewIds = rawAds
      .filter((a: any) => !a?.is_admin_post && Number(a?.user_frequency_cap || 1) > 1)
      .map((a: any) => String(a.id))
      .filter(Boolean);
    const [pendingColdImps, loadedReserved] = await Promise.all([
      getPendingImpressionDeltas(coldCandidateIds, { includeL1: true }).catch(
        () => ({} as Record<string, number>)
      ),
      coldMultiViewIds.length > 0
        ? raceWithTimeout(
            loadReservedSlotsByAdIds(coldMultiViewIds, supabaseReadOnly),
            1200,
            () => ({} as Record<string, number>)
          )
        : Promise.resolve({} as Record<string, number>),
      verifyCandidateImpressionsFromDb(coldCandidateIds),
    ]);
    reservedSlotsByAdId = loadedReserved;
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
    nowMs,
    reservedSlotsByAdId,
  });
  const orderedCandidateAds = built.orderedCandidateAds;
  const completedOrCappedAdIds = built.completedOrCappedAdIds;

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

      pipeline.exec().catch(() => {});
    } catch {}
  }

  return activeOrderedAds.slice(offset, offset + limit);
}
