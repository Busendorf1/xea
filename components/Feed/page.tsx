"use client";

import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import styles from "../Feed/page.module.css";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { Ad } from "../ui/AdCard";
import type { AdReportType } from "../ui/AdOptionsMenu";
import {
  FeedPullIndicator,
  FeedErrorState,
  FeedLocationSkippedState,
  FeedEmptyInventoryState,
  FeedWelcomeAdItem,
  FeedScrollTopButton,
  FeedSharedAdBanner,
  FeedSharedAdUnavailableState,
} from "./FeedStateViews";
import { useFeedPullToRefresh } from "./useFeedPullToRefresh";
import FeedSkeleton from "../ui/FeedSkeleton";
import NewPostsPill from "../ui/NewPostsPill";
import FeedVirtualizedGrid from "./FeedVirtualizedGrid";
import MonetizationProgressBanner, {
  getMonetizationProgressState,
} from "./MonetizationProgressBanner";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import type { AdvertiserProfileMap, FeedProps } from "./types";
import {
  readFeedClientCache,
  writeFeedClientCache,
  pruneFeedClientCache,
  recordFeedAdInteractionForRefresh,
} from "./feedClientCache";
import {
  mergeFeedAdsList,
  readSharedAdUrlState,
  retryTransientFeedFetch,
  matchSharedAdFromFeed,
  scheduleIdlePrewarm,
  collectNearbyVideoUrls,
} from "./feedResponseHelpers";
import { useFeedToastAndLocation } from "./useFeedToastAndLocation";
import { useFeedSharedAd } from "./useFeedSharedAd";
import { useFeedScrollTop } from "./useFeedScrollTop";
import { useFeedEvents } from "./useFeedEvents";
import { useViewerProfile } from "@/lib/hooks/useViewerProfile";
import { useFeedHighlights } from "@/lib/hooks/useFeedHighlights";
import { useFeedActions } from "@/lib/hooks/useFeedActions";
import { useLiveFeedUpdates } from "@/lib/hooks/useLiveFeedUpdates";
import { useBookmarkFeedNudge } from "@/lib/hooks/useBookmarkFeedNudge";
import { AD_UNAVAILABLE_DISMISS_MS, AD_UNAVAILABLE_MESSAGE, decodeSharedAdParam } from "@/lib/utils/adShare";
import { toClientFriendlyError } from "@/lib/utils/clientError";
import {
  clearPendingSharedAdId,
  readPendingSharedAdId,
} from "@/lib/utils/scopedClientStorage";

function parseInterestsList(rawInterest: unknown): string[] {
  if (Array.isArray(rawInterest)) return rawInterest;
  if (typeof rawInterest === "string") {
    return rawInterest
      .split(",")
      .map((v: string) => v.trim())
      .filter(Boolean);
  }
  return [];
}

const Feed = ({
  userEmail,
  initialProfile,
  initialAds,
  initialProfiles,
  initialHighlights,
  initialHighlightProfiles,
  initialSharedAdId,
  initialSharedAdUnavailable,
  initialSharedAd,
  initialSharedAdProfiles,
  onEarnSuccess,
  onMutualSuccess,
}: FeedProps) => {
  const ssrSharedAdId = decodeSharedAdParam(initialSharedAdId) || null;
  const ssrSharedUnavailable = Boolean(initialSharedAdUnavailable);
  const hasSsrSharedAd = Boolean(
    ssrSharedAdId &&
      initialSharedAd &&
      String(initialSharedAd.id || "").toLowerCase() === ssrSharedAdId.toLowerCase()
  );

  const [ads, setAds] = useState<Ad[]>(() => {
    if (hasSsrSharedAd && initialSharedAd) return [initialSharedAd];
    if (ssrSharedAdId || ssrSharedUnavailable) return [];
    return initialAds && initialAds.length > 0 ? initialAds : [];
  });
  const [loading, setLoading] = useState<boolean>(() => {
    if (ssrSharedUnavailable || hasSsrSharedAd) return false;
    if (ssrSharedAdId) return true;
    return !(initialAds && initialAds.length > 0);
  });
  const [error, setError] = useState(false);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(() => !(ssrSharedAdId || ssrSharedUnavailable));
  const [loadingMore, setLoadingMore] = useState(false);
  const [advertiserProfiles, setAdvertiserProfiles] = useState<AdvertiserProfileMap>(() => {
    if (hasSsrSharedAd && initialSharedAdProfiles && Object.keys(initialSharedAdProfiles).length > 0) {
      return initialSharedAdProfiles;
    }
    const mergedInitial = { ...(initialHighlightProfiles || {}), ...(initialProfiles || {}) };
    return Object.keys(mergedInitial).length > 0 ? mergedInitial : ({} as AdvertiserProfileMap);
  });

  const hasAdsRef = useRef<boolean>(ads.length > 0);
  hasAdsRef.current = ads.length > 0;
  const adsRef = useRef<Ad[]>(ads);
  adsRef.current = ads;
  const advertiserProfilesRef = useRef<AdvertiserProfileMap>(advertiserProfiles);
  advertiserProfilesRef.current = advertiserProfiles;
  const inFlightFeedKeyRef = useRef<string | null>(null);
  const pageZeroSeqRef = useRef<number>(0);
  const fetchRelevantAdsRef = useRef<
    ((pageNum: number, isLoadMore?: boolean, isSilentRefresh?: boolean, overrideSharedAdId?: string | null) => Promise<void>) | null
  >(null);

  const { isMobile, toastMessage, showTimedToast, locationSkipped } = useFeedToastAndLocation(() => {
    fetchRelevantAdsRef.current?.(0, false, false);
  }, userEmail);

  const {
    activeSharedAdId,
    setActiveSharedAdId,
    activeSharedAdIdRef,
    sharedAdUnavailable,
    setSharedAdUnavailable,
    isClientMounted,
    isSharedAdMode,
    exitSharedAdMode,
  } = useFeedSharedAd({
    ssrSharedAdId,
    ssrSharedUnavailable,
    viewerEmail: userEmail,
    showTimedToast,
    setAds,
    setLoading,
    setHasMore,
    onExitRefresh: () => fetchRelevantAdsRef.current?.(0, false, false, null),
  });

  const { viewerProfile, setViewerProfile, updateBalance, incrementClicks, addMutual, suspendAccount } =
    useViewerProfile(userEmail, initialProfile);

  const { highlights, highlightProfiles, hasFetched: highlightsFetched, fetchHighlights, buildDisplayFeed, recordFeedExposure } =
    useFeedHighlights(isMobile, initialHighlights, initialHighlightProfiles, userEmail);

  const mergedAdvertiserProfiles = useMemo(
    () => ({ ...highlightProfiles, ...advertiserProfiles }),
    [highlightProfiles, advertiserProfiles]
  );

  const handleAdInteractedForRefresh = useCallback(
    (ad: Ad) => {
      recordFeedAdInteractionForRefresh(userEmail, ad);
    },
    [userEmail]
  );

  const {
    seenAds,
    setSeenAds,
    earnedAds,
    setEarnedAds,
    processingAds,
    handleAdSeen,
    handleAdEarn,
    handleAdMutual,
    handleShare,
  } = useFeedActions({
    userEmail,
    viewerProfile,
    setViewerProfile,
    updateBalance,
    incrementClicks,
    addMutual,
    suspendAccount,
    onEarnSuccess,
    onMutualSuccess,
    onAdInteracted: handleAdInteractedForRefresh,
  });

  const existingAdIds = useMemo(() => ads.map((a) => String(a.id)), [ads]);

  const { pendingCount, clearPending, consumePendingAds } = useLiveFeedUpdates({
    userInterests: viewerProfile?.interest || initialProfile?.interest,
    userEmail,
    viewerProfile: (viewerProfile || initialProfile) as any,
    existingAdIds,
  });

  useEffect(() => {
    if (!isSharedAdMode && userEmail && !highlightsFetched && highlights.length === 0) {
      const parsed = parseInterestsList(viewerProfile?.interest || initialProfile?.interest);
      if (parsed.length > 0) fetchHighlights(parsed);
    }
  }, [isSharedAdMode, userEmail, highlightsFetched, highlights.length, viewerProfile?.interest, initialProfile?.interest, fetchHighlights]);

  const fetchRelevantAds = useCallback(
    async (pageNum: number, isLoadMore = false, isSilentRefresh = false, overrideSharedAdId?: string | null) => {
      let targetSharedId: string | null =
        overrideSharedAdId !== undefined ? overrideSharedAdId : activeSharedAdIdRef.current;
      if (overrideSharedAdId === undefined && !targetSharedId && !isLoadMore && typeof window !== "undefined") {
        targetSharedId = readPendingSharedAdId(userEmail);
      }
      if (targetSharedId && isLoadMore) {
        setLoadingMore(false);
        setHasMore(false);
        return;
      }

      const isExplicitRefresh = typeof window !== "undefined" && (window as any).__xea_force_refresh === true;
      const requestKey = `${userEmail || ""}:${pageNum}:${targetSharedId ? `shared:${targetSharedId}` : "feed"}:${isExplicitRefresh ? "refresh" : "std"}`;
      if (!isExplicitRefresh && inFlightFeedKeyRef.current === requestKey) return;
      inFlightFeedKeyRef.current = requestKey;
      const myPageZeroSeq = !isLoadMore ? ++pageZeroSeqRef.current : pageZeroSeqRef.current;

      if (isLoadMore) {
        setLoadingMore(true);
      } else {
        if (targetSharedId || (!isSilentRefresh && !hasAdsRef.current)) setLoading(true);
        setPage(0);
        if (!isSilentRefresh || isExplicitRefresh || targetSharedId) {
          setSeenAds([]);
          setEarnedAds([]);
        }
      }
      setError(false);

      try {
        const normalizedTarget = targetSharedId ? decodeSharedAdParam(targetSharedId) || String(targetSharedId).trim() : null;
        const sharedAdParam = normalizedTarget && !isLoadMore ? `&sharedAdId=${encodeURIComponent(normalizedTarget)}` : "";
        const LIMIT = 10;
        const offset = pageNum * LIMIT;
        if (isExplicitRefresh && typeof window !== "undefined") delete (window as any).__xea_force_refresh;
        const refreshParam = isExplicitRefresh ? "&refresh=true" : "";
        const headers: Record<string, string> = userEmail ? { "x-user-email": userEmail } : {};
        const fetchUrl = `/api/feed?offset=${offset}&limit=${LIMIT}${refreshParam}${sharedAdParam}`;
        let response = await fetch(fetchUrl, { headers, credentials: "same-origin" });

        if (!response.ok && pageNum === 0 && !isLoadMore && (response.status >= 500 || response.status === 408 || response.status === 429)) {
          response = await retryTransientFeedFetch(fetchUrl, headers, response);
        }
        if (!response.ok) throw new Error(`Failed to fetch ad feed (Status: ${response.status})`);

        const data = await response.json();
        if (!isLoadMore && myPageZeroSeq !== pageZeroSeqRef.current) {
          return;
        }
        const feedAds: Ad[] = data.ads || [];
        const profilesMap = data.profiles || {};

        if (normalizedTarget) {
          const matched = matchSharedAdFromFeed(feedAds, normalizedTarget);
          if (Object.keys(profilesMap).length > 0) setAdvertiserProfiles((prev) => ({ ...prev, ...profilesMap }));
          setHasMore(false);
          if (data?.sharedAdUnavailable || matched.length === 0) {
            setSharedAdUnavailable(true);
            setAds([]);
            showTimedToast(AD_UNAVAILABLE_MESSAGE, AD_UNAVAILABLE_DISMISS_MS);
          } else {
            activeSharedAdIdRef.current = String(matched[0].id);
            setActiveSharedAdId(String(matched[0].id));
            setSharedAdUnavailable(false);
            setAds(matched);
          }
          return;
        }

        if (data?.sharedAdUnavailable && !isLoadMore) showTimedToast(AD_UNAVAILABLE_MESSAGE, AD_UNAVAILABLE_DISMISS_MS);

        const hasNewProfiles = Object.keys(profilesMap).length > 0;
        const nextProfilesForCache = hasNewProfiles
          ? { ...advertiserProfilesRef.current, ...profilesMap }
          : advertiserProfilesRef.current;
        if (hasNewProfiles) {
          setAdvertiserProfiles((prev) => ({ ...prev, ...profilesMap }));
        }
        if (!isLoadMore && feedAds.length > 0) {
          writeFeedClientCache(userEmail, feedAds, nextProfilesForCache);
        }

        const { exhaustedInventory } = mergeFeedAdsList(
          adsRef.current,
          feedAds,
          isLoadMore,
          isSilentRefresh,
          isExplicitRefresh
        );
        const stopPagination = feedAds.length < LIMIT || exhaustedInventory;
        setAds(
          (prev) =>
            mergeFeedAdsList(prev, feedAds, isLoadMore, isSilentRefresh, isExplicitRefresh).nextAds
        );
        setHasMore(!stopPagination);
      } catch (err) {
        console.error("❌ Error loading feed:", err);
        if (!hasAdsRef.current) {
          setError(true);
          showTimedToast(toClientFriendlyError(err, "Try again later"), 3200);
        }
      } finally {
        if (inFlightFeedKeyRef.current === requestKey) inFlightFeedKeyRef.current = null;
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [userEmail, setSeenAds, setEarnedAds, showTimedToast, activeSharedAdIdRef, setActiveSharedAdId, setSharedAdUnavailable]
  );
  fetchRelevantAdsRef.current = fetchRelevantAds;

  useEffect(() => {
    if (!isSharedAdMode && initialAds && initialAds.length > 0) {
      writeFeedClientCache(userEmail, initialAds, initialProfiles || {});
    }
  }, [isSharedAdMode, initialAds, initialProfiles, userEmail]);

  useEffect(() => {
    const { urlSharedId, urlUnavailable } = readSharedAdUrlState(ssrSharedAdId, userEmail);
    const targetId = activeSharedAdIdRef.current || ssrSharedAdId || urlSharedId;
    if (urlUnavailable || sharedAdUnavailable) {
      setLoading(false);
      return;
    }
    if (targetId) {
      if (hasSsrSharedAd && initialSharedAd && String(initialSharedAd.id || "").toLowerCase() === String(targetId).toLowerCase()) {
        clearPendingSharedAdId();
        setLoading(false);
        return;
      }
      setLoading(true);
      fetchRelevantAds(0, false, false, targetId);
      return;
    }

    const preloadTimer = setTimeout(() => {
      void import("@/components/MyAds/FullscreenVideoPlayer").catch(() => {});
    }, 350);

    if (!initialAds || initialAds.length === 0) {
      const cached = readFeedClientCache(userEmail);
      if (cached && cached.ads.length > 0) {
        if (Object.keys(cached.profiles).length > 0) setAdvertiserProfiles((prev) => ({ ...cached.profiles, ...prev }));
        hasAdsRef.current = true;
        setAds(cached.ads);
        setLoading(false);
        fetchRelevantAds(0, false, true);
      } else {
        setLoading(true);
        fetchRelevantAds(0, false, false);
      }
    }
    return () => clearTimeout(preloadTimer);
  }, [fetchRelevantAds, initialAds, sharedAdUnavailable, userEmail, ssrSharedAdId, hasSsrSharedAd, initialSharedAd, activeSharedAdIdRef]);

  const loadMore = useCallback(() => {
    if (loading || loadingMore || !hasMore || isSharedAdMode) return;
    const nextPage = page + 1;
    setPage(nextPage);
    fetchRelevantAds(nextPage, true);
  }, [loading, loadingMore, hasMore, isSharedAdMode, page, fetchRelevantAds]);

  const handleDismissAd = useCallback(
    (adId: string, advertiserKeyOrEmail?: string, reportType?: AdReportType) => {
      const normalizedAdv = advertiserKeyOrEmail?.toLowerCase().trim() || "";
      const shouldFilterAd = (a: Ad) =>
        a.id !== adId &&
        !(
          reportType === "advertiser" &&
          normalizedAdv &&
          ((a.publisher_key || "").toLowerCase().trim() === normalizedAdv ||
            (a.user_email || "").toLowerCase().trim() === normalizedAdv)
        );
      setAds((prev) => prev.filter(shouldFilterAd));
      pruneFeedClientCache(userEmail, shouldFilterAd);
    },
    [userEmail]
  );

  const parentRef = useRef<HTMLDivElement>(null);
  const displayFeed = useMemo(() => {
    if (sharedAdUnavailable) return [];
    if (activeSharedAdId) {
      return ads.filter((item) => item?.id && String(item.id).toLowerCase() === String(activeSharedAdId).toLowerCase()).slice(0, 1);
    }
    if (locationSkipped) return [];
    const seen = new Set<string>();
    return buildDisplayFeed(ads).filter((item) => {
      if (!item?.id || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  }, [ads, activeSharedAdId, sharedAdUnavailable, buildDisplayFeed, locationSkipped]);

  const handleStartCampaign = useCallback(() => {
    if (typeof window !== "undefined") {
      window.location.assign("/logged-in?view=adPage");
    }
  }, []);

  const virtualizer = useVirtualizer({
    count: displayFeed.length,
    getScrollElement: () => parentRef.current?.parentElement || null,
    estimateSize: () => 500,
    getItemKey: useCallback((index: number) => displayFeed[index]?.id || `feed-item-${index}`, [displayFeed]),
    overscan: 3,
  });
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => item.start < (instance.scrollOffset ?? 0);

  const { showScrollTop, handleScrollToTop, isScrollingUp, isAtEndOfFeed } = useFeedScrollTop(
    parentRef,
    displayFeed.length
  );
  const virtualItems = virtualizer.getVirtualItems();
  const visibleStartIndex = virtualItems[0]?.index ?? -1;
  const visibleEndIndex = virtualItems[virtualItems.length - 1]?.index ?? -1;

  const { hasSeenFirstFeedItem } = useFeedEvents({
    userEmail,
    initialAds,
    displayFeed,
    activeSharedAdId,
    sharedAdUnavailable,
    locationSkipped,
    recordFeedExposure,
    setAds,
  });

  useEffect(() => {
    if (typeof window === "undefined" || displayFeed.length === 0 || visibleStartIndex < 0 || visibleEndIndex < 0) return;
    const prewarmed: Set<string> = (window as any).__xea_prewarmed_videos || new Set<string>();
    (window as any).__xea_prewarmed_videos = prewarmed;
    const activeProbes: HTMLVideoElement[] = [];
    const probeTimers: ReturnType<typeof setTimeout>[] = [];
    const MAX_CONCURRENT_VIDEO_PROBES = 2;

    const releaseProbe = (probe: HTMLVideoElement) => {
      try { probe.onloadedmetadata = null; probe.onerror = null; probe.removeAttribute("src"); probe.load(); } catch {}
    };

    const cancelIdle = scheduleIdlePrewarm(() => {
      collectNearbyVideoUrls(displayFeed, visibleStartIndex, visibleEndIndex, prewarmed, MAX_CONCURRENT_VIDEO_PROBES).forEach((url) => {
        try {
          const probe = document.createElement("video");
          probe.preload = "metadata";
          probe.muted = true;
          probe.playsInline = true;
          activeProbes.push(probe);
          const done = (mark: boolean) => { if (mark) prewarmed.add(url); releaseProbe(probe); };
          probe.onloadedmetadata = () => done(true);
          probe.onerror = () => done(true);
          probe.src = url;
          probe.load();
          probeTimers.push(setTimeout(() => done(false), 4000));
        } catch {}
      });
    });

    return () => {
      cancelIdle();
      probeTimers.forEach(clearTimeout);
      activeProbes.forEach(releaseProbe);
    };
  }, [visibleStartIndex, visibleEndIndex, displayFeed]);

  useEffect(() => {
    if (visibleEndIndex >= 0 && hasMore && !loadingMore && !loading && visibleEndIndex >= displayFeed.length - 4) {
      loadMore();
    }
  }, [visibleEndIndex, hasMore, loadingMore, loading, displayFeed.length, loadMore]);

  const triggerForceRefresh = useCallback(() => {
    if (typeof window !== "undefined") (window as any).__xea_force_refresh = true;
    const parsedInterests = parseInterestsList(viewerProfile?.interest || initialProfile?.interest);
    void fetchHighlights(parsedInterests.length > 0 ? parsedInterests : undefined, true);
    return fetchRelevantAds(0, false, true);
  }, [fetchRelevantAds, fetchHighlights, viewerProfile?.interest, initialProfile?.interest]);

  const handlePillClick = useCallback(() => {
    const { ads: droppedAds, profiles: droppedProfiles } = consumePendingAds();
    clearPending();
    const scrollEl = parentRef.current?.parentElement || (typeof window !== "undefined" ? window : null);
    if (scrollEl && "scrollTo" in scrollEl) scrollEl.scrollTo({ top: 0, behavior: "smooth" });

    if (droppedAds.length > 0) {
      if (Object.keys(droppedProfiles).length > 0) setAdvertiserProfiles((prev) => ({ ...prev, ...(droppedProfiles as any) }));
      setAds((prev) => {
        const existingIds = new Set(prev.map((a) => a.id));
        return [...(droppedAds.filter((a) => !existingIds.has(a.id)) as unknown as Ad[]), ...prev];
      });
      if (droppedAds.some((a) => !a.verification_token && !(a as any)._token)) {
        void triggerForceRefresh();
      }
      return;
    }
    void triggerForceRefresh();
  }, [consumePendingAds, clearPending, triggerForceRefresh]);

  const { pullDistance, isPullRefreshing, isActivelyPulling } = useFeedPullToRefresh(parentRef, triggerForceRefresh);
  const {
    nudgeItem: bookmarkNudgeItem,
    dismissNudge: dismissBookmarkNudge,
    markNudgeViewed: markBookmarkNudgeViewed,
  } = useBookmarkFeedNudge(userEmail, Boolean(isSharedAdMode || locationSkipped));
  const handleOpenBookmarksFromNudge = useCallback(() => {
    if (typeof window === "undefined") return;
    sessionStorage.setItem("paayh_active_tab", "bookmarks");
    document.cookie = "paayh_active_tab=bookmarks; path=/; max-age=604800; SameSite=Lax";
    window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "bookmarks" } }));
  }, []);
  const handleOpenMonetizeFromBanner = useCallback(() => {
    if (typeof window === "undefined") return;
    sessionStorage.setItem("paayh_active_tab", "monetize");
    document.cookie = "paayh_active_tab=monetize; path=/; max-age=604800; SameSite=Lax";
    window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "monetize" } }));
  }, []);
  const activeProfileForBanner = viewerProfile || initialProfile;
  const monetizationProgress = useMemo(
    () =>
      getMonetizationProgressState({
        clicks: activeProfileForBanner?.monetization_clicks,
        monetized: activeProfileForBanner?.monetized,
        hasCancelled: activeProfileForBanner?.has_cancelled_monetization,
        isExempt: isExemptFromBarriersAndInactivity(
          userEmail,
          activeProfileForBanner as any
        ),
      }),
    [
      activeProfileForBanner?.monetization_clicks,
      activeProfileForBanner?.monetized,
      activeProfileForBanner?.has_cancelled_monetization,
      userEmail,
      activeProfileForBanner,
    ]
  );
  const showMonetizationBanner = Boolean(
    activeProfileForBanner &&
      !loading &&
      !error &&
      !locationSkipped &&
      !isSharedAdMode &&
      !sharedAdUnavailable &&
      monetizationProgress.eligible &&
      (displayFeed.length <= 1 || isScrollingUp || isAtEndOfFeed)
  );

  return (
    <div ref={parentRef} className={styles.feedContainer}>
      <FeedPullIndicator pullDistance={pullDistance} isPullRefreshing={isPullRefreshing} isActivelyPulling={isActivelyPulling} />
      {isClientMounted && isSharedAdMode && <FeedSharedAdBanner onExit={exitSharedAdMode} />}
      {!locationSkipped && !isSharedAdMode && <NewPostsPill count={pendingCount} onClick={handlePillClick} />}
      {loading && <FeedSkeleton count={isSharedAdMode ? 1 : 3} />}
      {!loading && error && <FeedErrorState onRetry={() => fetchRelevantAds(0, false)} />}
      {!loading && !error && !isSharedAdMode && locationSkipped && <FeedLocationSkippedState userEmail={userEmail} />}
      {!loading && !error && isClientMounted && sharedAdUnavailable && <FeedSharedAdUnavailableState onBrowseFeed={exitSharedAdMode} />}
      {!loading && !error && !locationSkipped && !sharedAdUnavailable && displayFeed.length === 0 && (
        !hasSeenFirstFeedItem ? (
          <FeedWelcomeAdItem
            country={viewerProfile?.country || initialProfile?.country}
            onStartCampaign={handleStartCampaign}
          />
        ) : (
          <FeedEmptyInventoryState />
        )
      )}

      {!loading && !error && displayFeed.length > 0 && (
        <FeedVirtualizedGrid
          virtualizer={virtualizer}
          displayFeed={displayFeed}
          userEmail={userEmail}
          advertiserProfiles={mergedAdvertiserProfiles}
          viewerProfile={viewerProfile}
          seenAds={seenAds}
          earnedAds={earnedAds}
          processingAds={processingAds}
          onAdEarn={handleAdEarn}
          onAdMutual={handleAdMutual}
          onMarkSeen={handleAdSeen}
          onShare={handleShare}
          onDismiss={handleDismissAd}
          bookmarkNudgeItem={bookmarkNudgeItem}
          onOpenBookmarks={handleOpenBookmarksFromNudge}
          onDismissBookmarkNudge={dismissBookmarkNudge}
          onBookmarkNudgeViewed={markBookmarkNudgeViewed}
        />
      )}

      {loadingMore && (
        <div className={styles.loadMoreContainer}>
          <span className={styles.loadingSpinner}></span>
        </div>
      )}

      {showMonetizationBanner && (
        <MonetizationProgressBanner
          clicks={monetizationProgress.clicks}
          remaining={monetizationProgress.remaining}
          percent={monetizationProgress.percent}
          message={monetizationProgress.message}
          sticky
          onOpenMonetize={handleOpenMonetizeFromBanner}
        />
      )}

      {toastMessage && (
        <div className={styles.toastHud} role="status" aria-live="polite">
          {toastMessage}
        </div>
      )}

      <FeedScrollTopButton visible={showScrollTop} onClick={handleScrollToTop} />
    </div>
  );
};

export default Feed;
