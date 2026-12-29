import { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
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
  resolveViewerRelevantCategories,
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
import {
  hasSufficientNewSignupSupply,
  isNewSignupViewer,
} from "@/lib/ads/deliveryControl";
import { loadEligibleNewSignupCountsByAdIds } from "@/lib/ads/newSignupSupply";
import {
  type SavedAudienceMatchRow,
  evaluateSavedAudienceDelivery,
  extractRetargetAdvertiserId,
} from "@/lib/ads/savedAudience";
import {
  fetchViewerRetargetCandidateAds,
  loadSavedAudienceEnrolledCounts,
  matchViewerSavedAudiences,
} from "@/lib/ads/savedAudienceServer";
import { cachePublisherBlockedState, l1BlockedPublisherCache } from "@/lib/ads/publisherBlockStatus";
import { fetchActiveDeactivatedEmailSet } from "@/lib/security/deactivatedTombstone";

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
  redisSeenHydrated?: boolean;
}) {
  const {
    emailKey,
    todayDate,
    lastViewedHashKey,
    lifetimeFreqMap,
    userImpressionMap,
    redisSeenHydrated = false,
  } = params;
  const ROLLING_TTL_60D = 86400 * 60;
  const seenHydratedKey = `seen:hydrated:${emailKey}`;
  // Skip redundant per-request Postgres ad_impressions reads when Redis holds a hydrated snapshot
  let allDbImpressionsLoadedInRequest = Boolean(redisSeenHydrated && userImpressionMap.size > 0);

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
      const userId = await resolveUserIdByEmail(emailKey);
      let dbImpQuery = supabaseReadOnly
        .from("ad_impressions")
        .select("ad_id, view_count, today_view_count, last_viewed_at");
      dbImpQuery = userId
        ? dbImpQuery.eq("user_id", userId)
        : dbImpQuery.eq("user_email", emailKey);
      const { data: dbImpressions, error: dbImpErr } = await raceWithTimeout(
        dbImpQuery
          .order("last_viewed_at", { ascending: false })
          .limit(1000),
        2000,
        () => ({ data: null as any[] | null, error: null as any })
      );

      if (!dbImpErr && Array.isArray(dbImpressions)) {
        allDbImpressionsLoadedInRequest = dbImpressions.length < 1000;
        const backfillPipe = isRedisReady() ? redisConnection.pipeline() : null;
        if (dbImpressions.length > 0) {
          dbImpressions.forEach((imp: any) => mergeDbImpressionRow(imp, backfillPipe));
          if (backfillPipe) {
            backfillPipe.expire(`user:freq_lifetime:${emailKey}`, ROLLING_TTL_60D);
            backfillPipe.expire(lastViewedHashKey, ROLLING_TTL_60D);
            backfillPipe.expire(`user:freq:${emailKey}:${todayDate}`, 86400 * 2);
          }
        }
        if (backfillPipe && allDbImpressionsLoadedInRequest) {
          // Warm sentinel lets subsequent feed requests skip Postgres ad_impressions verification
          backfillPipe.set(seenHydratedKey, "1", "EX", ROLLING_TTL_60D);
        }
        if (backfillPipe) {
          backfillPipe.exec().catch(() => {});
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
      const userId = await resolveUserIdByEmail(emailKey);
      const chunkRows = await raceWithTimeout(
        Promise.all(
          chunks.map(async (chunk) => {
            let q: any = supabaseReadOnly
              .from("ad_impressions")
              .select("ad_id, view_count, today_view_count, last_viewed_at");
            q = userId
              ? q.eq("user_id", userId)
              : q.eq("user_email", emailKey);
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
          backfillPipe.expire(`user:freq_lifetime:${emailKey}`, ROLLING_TTL_60D);
          backfillPipe.expire(lastViewedHashKey, ROLLING_TTL_60D);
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
      const retargetAdvIds = Array.from(
        new Set(
          Object.values(fetchedDetailsMap)
            .map((a) => extractRetargetAdvertiserId(a as any))
            .filter((id): id is string => Boolean(id))
        )
      );
      const customRetargetAdIds = Object.values(fetchedDetailsMap)
        .filter((a) => (a as any)?.retarget_spec?.mode === "custom")
        .map((a) => String(a.id));
      const viewerUuidForRetarget =
        retargetAdvIds.length > 0 ? await resolveUserIdByEmail(emailKey).catch(() => null) : null;

      const cachedOwnerEmails = Array.from(
        new Set(
          Object.values(fetchedDetailsMap)
            .map((a) => String(a?.user_email || (a as any)?.email || "").toLowerCase().trim())
            .filter(Boolean)
        )
      );
      const uncachedOwnerEmails = cachedOwnerEmails.filter((em) => {
        const entry = l1BlockedPublisherCache.get(em);
        return !entry || Date.now() >= entry.expiresAt;
      });
      const hasRedisMget = isRedisReady() && typeof (redisConnection as any).mget === "function";
      const ownerFlagKeys = hasRedisMget
        ? [
            ...cachedOwnerEmails.map((em) => `deactivated:${em}`),
            ...cachedOwnerEmails.map((em) => `perm_banned:${em}`),
          ]
        : [];

      const viewerIsNewSignup = isNewSignupViewer(viewerProfile?.created_at, nowMs);
      const newSignupOnlyAds = Object.values(fetchedDetailsMap).filter((a: any) => {
        if (!a?.allow_new_signups || a?.allow_smart_broadening !== false) return false;
        return computeCampaignBroadeningPlan(a, nowMs).broadeningStage === 1;
      });

      const [
        pendingImpDeltas,
        behaviorMatchedCachedAds,
        reservedSlotsByAdId,
        savedAudienceMatches,
        savedEnrolledByAdId,
        ownerFlagValues,
        ownerTombstoneRes,
        recentNewSignupCountsByAdId,
      ] = await Promise.all([
        getPendingImpressionDeltas(slicedIds, { includeL1: true }).catch(() => ({} as Record<string, number>)),
        filterBehavioralAds(Object.values(fetchedDetailsMap)),
        multiViewCandidateIds.length > 0
          ? raceWithTimeout(
              loadReservedSlotsByAdIds(multiViewCandidateIds, supabaseReadOnly),
              1000,
              () => ({} as Record<string, number>)
            )
          : Promise.resolve({} as Record<string, number>),
        viewerUuidForRetarget && retargetAdvIds.length > 0
          ? raceWithTimeout(
              matchViewerSavedAudiences(viewerUuidForRetarget, retargetAdvIds, supabaseReadOnly),
              900,
              () => new Map<string, SavedAudienceMatchRow>()
            )
          : Promise.resolve(new Map<string, SavedAudienceMatchRow>()),
        customRetargetAdIds.length > 0
          ? raceWithTimeout(
              loadSavedAudienceEnrolledCounts(customRetargetAdIds, supabaseReadOnly),
              900,
              () => ({} as Record<string, number>)
            )
          : Promise.resolve({} as Record<string, number>),
        hasRedisMget
          ? raceWithTimeout(
              Promise.resolve((redisConnection as any).mget(...ownerFlagKeys)).catch(() => []),
              600,
              () => []
            )
          : Promise.resolve([]),
        uncachedOwnerEmails.length > 0
          ? raceWithTimeout(
              fetchActiveDeactivatedEmailSet(supabaseReadOnly, uncachedOwnerEmails),
              800,
              () => ({ set: new Set<string>(), errored: true })
            )
          : Promise.resolve({ set: new Set<string>(), errored: false }),
        newSignupOnlyAds.length > 0
          ? raceWithTimeout(
              loadEligibleNewSignupCountsByAdIds(newSignupOnlyAds),
              400,
              () => ({} as Record<string, number | null>)
            )
          : Promise.resolve({} as Record<string, number | null>),
        verifyCandidateImpressionsFromDb(slicedIds),
      ]);
      const blockedOwnersSet = new Set<string>();
      for (const em of cachedOwnerEmails) {
        if (isPublisherAccountBlocked(em)) blockedOwnersSet.add(em);
        const cached = l1BlockedPublisherCache.get(em);
        if (cached && Date.now() < cached.expiresAt && cached.blocked) {
          blockedOwnersSet.add(em);
        }
      }
      if (Array.isArray(ownerFlagValues) && ownerFlagValues.length === ownerFlagKeys.length) {
        const half = cachedOwnerEmails.length;
        cachedOwnerEmails.forEach((em, idx) => {
          if (ownerFlagValues[idx] || ownerFlagValues[idx + half]) {
            blockedOwnersSet.add(em);
            cachePublisherBlockedState(em, true);
          }
        });
      }
      for (const em of ownerTombstoneRes.set) {
        blockedOwnersSet.add(em);
        cachePublisherBlockedState(em, true);
      }
      if (ownerTombstoneRes.errored) {
        // Fail safely: hide uncached owners when deactivated_users lookup fails/times out without caching blocked=false.
        for (const em of uncachedOwnerEmails) {
          blockedOwnersSet.add(em);
        }
      } else {
        for (const em of uncachedOwnerEmails) {
          if (!blockedOwnersSet.has(em)) {
            cachePublisherBlockedState(em, false);
          }
        }
      }
      const behaviorAllowedIds = new Set(behaviorMatchedCachedAds.map((a) => String(a.id)));

      const strictRetargetedAds: Ad[] = [];
      const strictNewSignupsAds: Ad[] = [];
      const strictFreshAds: Ad[] = [];

      for (const id of slicedIds) {
        const ad = fetchedDetailsMap[id];
        if (!ad) continue;
        const adOwnerLower = String(ad.user_email || (ad as any).email || "").toLowerCase().trim();
        if (adOwnerLower && blockedOwnersSet.has(adOwnerLower)) continue;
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
          const effectiveDailyCount =
            Number((ad as any).daily_impression_count || 0) + Number(pendingImpDeltas[ad.id] || 0);
          if (effectiveDailyCount >= effectiveDailyCap) continue;
        }

        const imp = userImpressionMap.get(ad.id);
        const retargetAdvId = extractRetargetAdvertiserId(ad as any);
        const savedDecision = (ad as any).retarget_spec
          ? evaluateSavedAudienceDelivery({
              rawSpec: (ad as any).retarget_spec,
              viewerMatch: retargetAdvId ? savedAudienceMatches.get(retargetAdvId) ?? null : null,
              alreadyEnrolledViews: Math.max(0, Number(imp?.view_count || 0)),
              savedEnrolledCount: Math.max(
                0,
                Number(savedEnrolledByAdId[ad.id] ?? (ad as any).saved_audience_enrolled ?? 0)
              ),
              broadeningStage: plan.broadeningStage,
              nowMs,
              adCreatedAt: (ad as any).created_at ?? null,
            })
          : null;
        if (savedDecision && !savedDecision.eligible) continue;

        const hasCapOverride =
          savedDecision?.effectiveCapOverride !== null &&
          savedDecision?.effectiveCapOverride !== undefined;
        const effectiveUserCap = hasCapOverride
          ? Math.max(plan.effectiveUserCap, savedDecision!.effectiveCapOverride!)
          : plan.effectiveUserCap;
        const useSavedCapSchedule =
          hasCapOverride && savedDecision!.effectiveCapOverride! > plan.effectiveUserCap;
        const savedDailyUserCap = useSavedCapSchedule
          ? Math.max(1, Math.ceil(effectiveUserCap / Math.max(1, Number((ad as any).campaign_days || 1))))
          : plan.dailyUserCap;
        const effectiveDailyUserCap = Math.max(plan.dailyUserCap, savedDailyUserCap);
        const effectiveMinSpacingMs = useSavedCapSchedule
          ? effectiveUserCap <= 1
            ? plan.durationMs * 2
            : effectiveDailyUserCap > 12
            ? Math.max(5 * 60_000, Math.floor(86_400_000 / Math.max(1, effectiveDailyUserCap)))
            : Math.max(2 * 3600_000, Math.min(86_400_000, Math.floor(86_400_000 / Math.max(1, effectiveDailyUserCap))))
          : plan.minSpacingMs;

        const isToday = imp?.last_viewed_at && imp.last_viewed_at.slice(0, 10) === todayDate;
        const viewsToday = Math.max(
          Number(todayPacingMap[ad.id] || 0),
          Number(todayFreqMap[ad.id] || 0),
          isToday ? imp?.today_view_count || 0 : 0
        );
        const rawTotalViews = imp
          ? imp.view_count || 0
          : !ad.is_admin_post && seenAdIdsSet.has(ad.id)
          ? plan.baseUserCap
          : 0;
        const totalViews = Math.max(rawTotalViews, viewsToday);

        if (isMutualTargetViewer && totalViews >= 1) continue;
        if (!isMutualTargetViewer && totalViews >= effectiveUserCap) continue;

        if (totalViews > 0) {
          if (viewsToday >= effectiveDailyUserCap) continue;
          if (imp?.last_viewed_at) {
            const lastViewedMs = new Date(imp.last_viewed_at).getTime();
            if (!isNaN(lastViewedMs) && nowMs - lastViewedMs < effectiveMinSpacingMs) {
              continue;
            }
          }
        } else if (!isMutualTargetViewer && !ad.is_admin_post && !savedDecision?.isSavedViewer && effectiveUserCap > 1) {
          const reservedSlots = Number(reservedSlotsByAdId[ad.id] || 0);
          if (reservedSlots > 0 || (impressionsTarget > 0 && impressionsTarget - impressionCount < effectiveUserCap)) {
            const cohortCheck = evaluateFreshCohortEnrollment({
              impressionsTarget,
              impressionCount,
              effectiveUserCap,
              broadeningStage: plan.broadeningStage,
              reservedSlots,
              isPlatformPost: plan.isPlatformPost,
            });
            if (!cohortCheck.allowed) continue;
          }
        }

        if (savedDecision?.bypassTargeting) {
          strictRetargetedAds.push(ad);
          continue;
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
          const strictNicheCheck = plan.allowNewSignups
            ? evaluateAdTargeting(
                ad as any,
                { ...viewerProfile, email: emailKey },
                { broadeningStage: 0 }
              )
            : { matches: false };
          if (
            !isMutualTargetViewer &&
            !savedDecision?.isSavedViewer &&
            totalViews === 0 &&
            plan.broadeningStage === 1 &&
            plan.allowNewSignups &&
            !plan.allowSmartBroadening
          ) {
            const supplyReady = hasSufficientNewSignupSupply({
              availableNewSignups: Object.prototype.hasOwnProperty.call(
                recentNewSignupCountsByAdId,
                ad.id
              )
                ? recentNewSignupCountsByAdId[ad.id]
                : null,
              remainingImpressions:
                plan.remainingImpressions ?? Math.max(0, impressionsTarget - impressionCount),
              effectiveUserCap,
            });
            if (supplyReady && !(viewerIsNewSignup && strictNicheCheck.matches)) {
              continue;
            }
          }
          if (totalViews > 0 || savedDecision?.prioritize) {
            strictRetargetedAds.push(ad);
          } else if (plan.prioritizeNewSignups && viewerIsNewSignup && strictNicheCheck.matches) {
            strictNewSignupsAds.push(ad);
          } else {
            strictFreshAds.push(ad);
          }
        }
        // Stage 0 ads must NEVER relax paid psychographic targeting — relaxation is only permitted
        // once a campaign reaches broadeningStage >= 1 (handled directly in `check` above).
      }

      pageAds = [...strictRetargetedAds, ...strictNewSignupsAds, ...strictFreshAds].slice(0, limit);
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
  feedPoolVersion?: string;
  filterBehavioralAds: <T extends Record<string, any>>(ads: T[]) => Promise<T[]>;
  verifyCandidateImpressionsFromDb: (ids: string[]) => Promise<void>;
}): Promise<Ad[]> {
  const {
    email: _email,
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
    feedPoolVersion = "0",
    filterBehavioralAds,
    verifyCandidateImpressionsFromDb,
  } = params;

  // Load strictly category-sharded active ads for this viewer's relevant categories
  // (plus platform/general/targeting_all). Legacy SQL RPC `get_user_feed` is globally
  // capped across categories until Rec #26 migrates it to category-sharded pools.
  const viewerCategories = resolveViewerRelevantCategories(viewerProfile);
  let rawAds: any[] = await loadSharedActiveAdsForCountry(
    viewerProfile?.country || "",
    viewerCategories
  );

  // Also include cross-country active ads that explicitly target this viewer via mutual_targets or saved audience history
  let coldViewerUuid: string | null = null;
  if (emailKey) {
    try {
      coldViewerUuid = await resolveUserIdByEmail(emailKey).catch(() => null);
      const [mutualRes, retargetCrossAds] = await Promise.all([
        (async () => {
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
          let res = await fetchMutualAds(AD_SELECT_FIELDS);
          if (res?.error) {
            res = await fetchMutualAds(AD_SELECT_FIELDS_FALLBACK);
          }
          return res;
        })(),
        coldViewerUuid
          ? raceWithTimeout(
              fetchViewerRetargetCandidateAds(coldViewerUuid, AD_SELECT_FIELDS, supabaseReadOnly),
              1000,
              () => [] as any[]
            )
          : Promise.resolve([] as any[]),
      ]);
      const seenIds = new Set(rawAds.map((a: any) => String(a?.id || "")));
      if (!mutualRes?.error && Array.isArray(mutualRes?.data) && mutualRes.data.length > 0) {
        for (const mAd of mutualRes.data) {
          if (mAd?.id && !seenIds.has(String(mAd.id))) {
            rawAds.push(mAd);
            seenIds.add(String(mAd.id));
          }
        }
      }
      if (Array.isArray(retargetCrossAds) && retargetCrossAds.length > 0) {
        for (const rAd of retargetCrossAds) {
          if (rAd?.id && !seenIds.has(String(rAd.id))) {
            rawAds.push(rAd);
            seenIds.add(String(rAd.id));
          }
        }
      }
    } catch {}
  }

  let reservedSlotsByAdId: Record<string, number> = {};
  let savedAudienceMatches = new Map<string, SavedAudienceMatchRow>();
  let savedEnrolledByAdId: Record<string, number> = {};
  let recentNewSignupCountsByAdIdCold: Record<string, number | null> = {};
  if (rawAds.length > 0) {
    const coldCandidateIds = rawAds
      .map((a: any) => String(a?.id || ""))
      .filter(Boolean);
    const coldMultiViewIds = rawAds
      .filter((a: any) => !a?.is_admin_post && Number(a?.user_frequency_cap || 1) > 1)
      .map((a: any) => String(a.id))
      .filter(Boolean);
    const coldRetargetAdvIds = Array.from(
      new Set(
        rawAds
          .map((a: any) => extractRetargetAdvertiserId(a))
          .filter((id): id is string => Boolean(id))
      )
    );
    const coldCustomRetargetIds = rawAds
      .filter((a: any) => a?.retarget_spec?.mode === "custom")
      .map((a: any) => String(a.id))
      .filter(Boolean);
    const coldNewSignupOnlyAds = rawAds.filter((a: any) => {
      if (!a?.allow_new_signups || a?.allow_smart_broadening !== false) return false;
      return computeCampaignBroadeningPlan(a, nowMs).broadeningStage === 1;
    });
    const [pendingColdImps, loadedReserved, loadedSavedMatches, loadedSavedEnrolled, loadedNewSignupCounts] = await Promise.all([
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
      coldViewerUuid && coldRetargetAdvIds.length > 0
        ? raceWithTimeout(
            matchViewerSavedAudiences(coldViewerUuid, coldRetargetAdvIds, supabaseReadOnly),
            900,
            () => new Map<string, SavedAudienceMatchRow>()
          )
        : Promise.resolve(new Map<string, SavedAudienceMatchRow>()),
      coldCustomRetargetIds.length > 0
        ? raceWithTimeout(
            loadSavedAudienceEnrolledCounts(coldCustomRetargetIds, supabaseReadOnly),
            900,
            () => ({} as Record<string, number>)
          )
        : Promise.resolve({} as Record<string, number>),
      coldNewSignupOnlyAds.length > 0
        ? raceWithTimeout(
            loadEligibleNewSignupCountsByAdIds(coldNewSignupOnlyAds),
            400,
            () => ({} as Record<string, number | null>)
          )
        : Promise.resolve({} as Record<string, number | null>),
      verifyCandidateImpressionsFromDb(coldCandidateIds),
    ]);
    reservedSlotsByAdId = loadedReserved;
    savedAudienceMatches = loadedSavedMatches;
    savedEnrolledByAdId = loadedSavedEnrolled;
    recentNewSignupCountsByAdIdCold = loadedNewSignupCounts;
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
    savedAudienceMatches,
    savedEnrolledByAdId,
    recentNewSignupCountByAdId: recentNewSignupCountsByAdIdCold,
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
  setL1UserFeed(emailKey, activeOrderedAds.map((a: Ad) => a.id), profilesMap, feedPoolVersion);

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
        pipeline.expire(seenAdsSetKey, 86400 * 60);
      }

      activeOrderedAds.forEach((ad: Ad) => {
        pipeline.set(`ad:detail:${ad.id}`, JSON.stringify(ad), "EX", AD_DETAIL_TTL_SECONDS);
      });

      pipeline.exec().catch(() => {});
    } catch {}
  }

  return activeOrderedAds.slice(offset, offset + limit);
}
