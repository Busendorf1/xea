"use client";

import React, { useEffect, useState, useCallback, useRef } from "react";
import styles from "../Newsdisplay/page.module.css";
import Image from "next/image";
import { isConfiguredNextImageSrc } from "@/lib/utils/nextImageSafety";
import Skeleton from "../ui/Skeleton";
import Avatar from "../ui/Avatar";
import VerifiedBadge from "../ui/VerifiedBadge";
import HlsVideoPlayer from "../ui/HlsVideoPlayer";
import { toVercelCdnUrl } from "@/lib/utils/cdnUrl";
import type { AdvertiserProfile } from "@/types/ads";
import { extractHighlightsPayload } from "../../lib/hooks/useFeedHighlights";
import {
  resolveUserLogoUrl,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
} from "../../lib/utils/profileDisplay";
import {
  HighlightLike,
  isHighlightCurrentlyActive,
  normalizeHighlightType,
  sortHighlightsByBidAndRecency,
} from "@/lib/highlights/highlightLifecycle";
import { getHighlightsClientCacheKey } from "@/lib/highlights/highlightClientCache";
import { getHighlightImpressionKey } from "@/lib/utils/scopedClientStorage";
import { useI18n } from "@/lib/i18n/I18nProvider";

interface Ad extends HighlightLike {
  id: string;
  title: string;
  content: string;
  image_url: string;
  interest: string[] | string;
  user_email: string;
  created_at: string;
  custom_sponsor_name?: string;
  custom_sponsor_handle?: string;
  custom_sponsor_logo?: string;
  impression_token?: string | null;
  impressionToken?: string | null;
}

const HIGHLIGHTS_CACHE_TTL_MS = 5 * 60 * 1000;

function isSidebarHighlight(item: Ad | null | undefined, nowMs: number): boolean {
  if (!item) return false;
  if (normalizeHighlightType(item.highlight_type) === "feed") return false;
  return isHighlightCurrentlyActive(item, nowMs);
}

function readHighlightsCache(viewerEmail?: string | null): {
  items: Ad[];
  profiles: Record<string, AdvertiserProfile>;
} {
  if (typeof window === "undefined") return { items: [], profiles: {} };
  try {
    const cacheKey = getHighlightsClientCacheKey("sidebar", viewerEmail);
    const raw = sessionStorage.getItem(cacheKey);
    if (!raw) return { items: [], profiles: {} };
    const parsed = JSON.parse(raw);
    if (!parsed?.timestamp || Date.now() - Number(parsed.timestamp) > HIGHLIGHTS_CACHE_TTL_MS) {
      return { items: [], profiles: {} };
    }
    if (Array.isArray(parsed?.items) && parsed.items.length > 0) {
      const nowMs = Date.now();
      return {
        items: (parsed.items as Ad[])
          .filter((item) => isSidebarHighlight(item, nowMs))
          .sort(sortHighlightsByBidAndRecency),
        profiles:
          parsed?.profiles && typeof parsed.profiles === "object"
            ? (parsed.profiles as Record<string, AdvertiserProfile>)
            : {},
      };
    }
  } catch {}
  return { items: [], profiles: {} };
}

export default function AdDisplay({
  userInterest,
  userEmail,
  initialHighlights,
  initialHighlightProfiles,
}: {
  userInterest: string[];
  userEmail?: string | null;
  initialHighlights?: Ad[];
  initialHighlightProfiles?: Record<string, AdvertiserProfile>;
}) {
  const { t } = useI18n();
  const sidebarCacheKey = getHighlightsClientCacheKey("sidebar", userEmail);
  const [cachedData] = useState<{ items: Ad[]; profiles: Record<string, AdvertiserProfile> }>(() =>
    !initialHighlights || initialHighlights.length === 0
      ? readHighlightsCache(userEmail)
      : { items: [], profiles: {} }
  );
  const cachedItems = cachedData.items;

  const [profilesMap, setProfilesMap] = useState<Record<string, AdvertiserProfile>>(() => ({
    ...(cachedData.profiles || {}),
    ...(initialHighlightProfiles || {}),
  }));
  const profilesMapRef = useRef<Record<string, AdvertiserProfile>>(profilesMap);
  profilesMapRef.current = profilesMap;

  useEffect(() => {
    if (initialHighlightProfiles && Object.keys(initialHighlightProfiles).length > 0) {
      setProfilesMap((prev) => ({ ...prev, ...initialHighlightProfiles }));
    }
  }, [initialHighlightProfiles]);

  const [ads, setAds] = useState<Ad[]>(() => {
    const nowMs = Date.now();
    if (initialHighlights && initialHighlights.length > 0) {
      return initialHighlights
        .filter((item) => isSidebarHighlight(item, nowMs))
        .sort(sortHighlightsByBidAndRecency);
    }
    return cachedItems;
  });
  const adsRef = useRef<Ad[]>(ads);
  adsRef.current = ads;
  const [loading, setLoading] = useState<boolean>(() => {
    if (initialHighlights && initialHighlights.length > 0) return false;
    if (cachedItems.length > 0) return false;
    return true;
  });
  const [error, setError] = useState(false);
  const [page, setPage] = useState(0);
  const [hasMore, setHasMore] = useState(true);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const hasAdsRef = useRef<boolean>(ads.length > 0);
  hasAdsRef.current = ads.length > 0;
  const recordedHighlightIdsRef = useRef<Set<string>>(new Set());
  const listRootRef = useRef<HTMLDivElement | null>(null);
  const prevCacheKeyRef = useRef<string>(sidebarCacheKey);

  useEffect(() => {
    if (prevCacheKeyRef.current !== sidebarCacheKey) {
      prevCacheKeyRef.current = sidebarCacheKey;
      recordedHighlightIdsRef.current = new Set();
      const nextCache = readHighlightsCache(userEmail);
      setAds(nextCache.items);
      setProfilesMap(nextCache.profiles);
    }
  }, [sidebarCacheKey, userEmail]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof IntersectionObserver === "undefined" || ads.length === 0) {
      return;
    }
    const rootEl = listRootRef.current;
    if (!rootEl) return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const hlId = (entry.target as HTMLElement).getAttribute("data-highlight-id");
          if (!hlId || recordedHighlightIdsRef.current.has(hlId)) continue;
          const recordedKey = getHighlightImpressionKey(hlId, userEmail);
          try {
            sessionStorage.removeItem(`hl_impression_${hlId}`);
            if (sessionStorage.getItem(recordedKey)) {
              recordedHighlightIdsRef.current.add(hlId);
              continue;
            }
          } catch {}
          const targetAd = adsRef.current.find((a) => String(a.id) === hlId);
          const impToken =
            typeof targetAd?.impression_token === "string" && targetAd.impression_token.trim()
              ? targetAd.impression_token.trim()
              : typeof targetAd?.impressionToken === "string" && targetAd.impressionToken.trim()
              ? targetAd.impressionToken.trim()
              : undefined;
          if (!impToken) {
            // Skip pre-deploy cached highlights lacking a signed HMAC impression token
            // to avoid repeated 403 retry loops on scroll/re-render.
            continue;
          }
          recordedHighlightIdsRef.current.add(hlId);
          fetch("/api/highlights/impression", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            body: JSON.stringify({
              highlightId: hlId,
              impression_token: impToken,
            }),
          })
            .then((res) => {
              if (res.ok || res.status === 429) {
                try {
                  sessionStorage.setItem(recordedKey, "1");
                } catch {}
              } else if (res.status !== 403) {
                recordedHighlightIdsRef.current.delete(hlId);
              }
            })
            .catch(() => {
              recordedHighlightIdsRef.current.delete(hlId);
            });
        }
      },
      { threshold: 0.35 }
    );

    const nodes = rootEl.querySelectorAll("[data-highlight-id]");
    nodes.forEach((n) => observer.observe(n));
    return () => observer.disconnect();
  }, [ads, userEmail]);

  const fetchAll = useCallback(
    async (pageNum = 0, isLoadMore = false, isSilentRefresh = false) => {
      if (!userInterest || userInterest.length === 0) {
        setAds([]);
        setLoading(false);
        return;
      }

      if (!isLoadMore) {
        if (!isSilentRefresh && !hasAdsRef.current) {
          setLoading(true);
        }
        setError(false);
        setPage(0);
        setHasMore(true);
      }

      try {
        const interestsQuery = userInterest.join(",");
        const ITEMS_PER_PAGE = 20;
        const offset = pageNum * ITEMS_PER_PAGE;
        const response = await fetch(
          `/api/highlights?interests=${encodeURIComponent(interestsQuery)}&type=sidebar&limit=${ITEMS_PER_PAGE}&offset=${offset}`,
          { credentials: "include" }
        );

        if (response.status === 401) {
          setHasMore(false);
          setLoading(false);
          return;
        }

        if (!response.ok) {
          throw new Error(`Failed to fetch highlights: ${response.status}`);
        }

        const rawJson = await response.json();
        const { items: extractedItems, profiles: incomingProfiles } = extractHighlightsPayload(rawJson);
        const rawPageItems = extractedItems as unknown as Ad[];
        if (Object.keys(incomingProfiles).length > 0) {
          setProfilesMap((prev) => ({ ...prev, ...incomingProfiles }));
        }
        const nowMs = Date.now();
        const filteredItems = rawPageItems.filter((item) => isSidebarHighlight(item, nowMs));
        const hasBidMeta = filteredItems.some(
          (item) => item?.bid_price !== undefined || item?.is_bidded !== undefined
        );
        const pageItems = hasBidMeta
          ? filteredItems.sort(sortHighlightsByBidAndRecency)
          : filteredItems;

        if (pageNum === 0 || !isLoadMore) {
          setAds(pageItems);
          if (typeof window !== "undefined") {
            try {
              sessionStorage.setItem(
                sidebarCacheKey,
                JSON.stringify({
                  items: pageItems,
                  profiles: { ...profilesMapRef.current, ...incomingProfiles },
                  timestamp: Date.now(),
                })
              );
            } catch {}
          }
        } else {
          setAds((prev) => {
            const seen = new Set(prev.map((a) => a.id));
            const merged = [...prev, ...pageItems.filter((a) => !seen.has(a.id))];
            const hasBidMeta = merged.some(
              (item) => item?.bid_price !== undefined || item?.is_bidded !== undefined
            );
            return hasBidMeta ? merged.sort(sortHighlightsByBidAndRecency) : merged;
          });
        }

        setHasMore(rawPageItems.length >= ITEMS_PER_PAGE);
      } catch (err: unknown) {
        console.error("❌ Error fetching highlights:", err);
        if (!hasAdsRef.current) {
          setError(true);
        }
      } finally {
        setLoading(false);
      }
    },
    [userInterest, sidebarCacheKey]
  );

  const handleLoadMore = () => {
    const nextPage = page + 1;
    setPage(nextPage);
    fetchAll(nextPage, true);
  };

  useEffect(() => {
    if (initialHighlights && initialHighlights.length > 0 && typeof window !== "undefined") {
      const nowMs = Date.now();
      const filteredItems = initialHighlights.filter((item) => isSidebarHighlight(item, nowMs));
      const hasBidMeta = filteredItems.some(
        (item) => item?.bid_price !== undefined || item?.is_bidded !== undefined
      );
      const filtered = hasBidMeta
        ? filteredItems.sort(sortHighlightsByBidAndRecency)
        : filteredItems;
      setAds(filtered);
      try {
        sessionStorage.setItem(
          sidebarCacheKey,
          JSON.stringify({
            items: filtered,
            profiles: { ...profilesMapRef.current, ...(initialHighlightProfiles || {}) },
            timestamp: Date.now(),
          })
        );
      } catch {}
    }
  }, [initialHighlights, initialHighlightProfiles, sidebarCacheKey]);

  useEffect(() => {
    if (!initialHighlights || initialHighlights.length === 0) {
      fetchAll(0, false, cachedItems.length > 0);
    }

    // Visibility-gated silent refresh every 120s (replaces unfiltered global newsactive WAL subscription)
    const fetchInterval = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      fetchAll(0, false, true);
    }, 120_000);

    const expirySweep = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      const nowMs = Date.now();
      setAds((prev) => {
        const next = prev.filter((item) => isSidebarHighlight(item, nowMs));
        return next.length === prev.length ? prev : next;
      });
    }, 60_000);

    return () => {
      clearInterval(fetchInterval);
      clearInterval(expirySweep);
    };
  }, [userInterest, fetchAll, initialHighlights, cachedItems.length]);

  if (loading && page === 0) {
    return (
      <div className={styles.skeletonContainer}>
        {[1, 2].map((n) => (
          <div key={n} className={`${styles.adCard} ${styles.skeletonCard}`}>
            <Skeleton variant="rect" width="100%" height={120} />
            <Skeleton variant="title" width="60%" height={18} className={styles.skeletonTitle} />
            <Skeleton variant="text" width="90%" height={12} />
            <Skeleton variant="text" width="80%" height={12} />
          </div>
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <div className={styles.errorContainer}>
        <p className={styles.errorMessage}>{t("highlights.loadFailed", "Failed to load highlights.")}</p>
        <button type="button" onClick={() => fetchAll(0, false)} className={styles.retryButton}>
          {t("common.retry", "Try Again")}
        </button>
      </div>
    );
  }

  if (ads.length === 0) {
    return <p className={styles.noAds}>{t("highlights.empty", "No active highlights match your interests right now.")}</p>;
  }

  return (
    <div ref={listRootRef} className={styles.adList}>
      {ads.map((ad) => {
        const hasMedia = Boolean(ad.image_url && String(ad.image_url).trim());
        const normalizedMediaUrl = hasMedia ? toVercelCdnUrl(ad.image_url) : "";
        const isVideo = /\.(mp4|webm|mov|m3u8)(\?|#|$)/i.test(normalizedMediaUrl);
        const isExpanded = Boolean(expandedMap[ad.id]);
        const isLongContent = (ad.content || "").length > 90;
        const pubKey = typeof (ad as any).publisher_key === "string" ? (ad as any).publisher_key.trim() : "";
        const emailLower = typeof ad.user_email === "string" ? ad.user_email.toLowerCase().trim() : "";
        const pubProfile = (pubKey ? profilesMap[pubKey] : null) || (emailLower ? profilesMap[emailLower] : null);
        const pubLogo = resolveUserLogoUrl(
          ad.custom_sponsor_logo ||
            (ad as any).custom_logo_url ||
            (ad as any).author_logo ||
            (ad as any).author_avatar,
          pubProfile
        );
        const pubName = resolvePublisherDisplayName({
          customName: ad.custom_sponsor_name || (ad as any).custom_brand_name,
          profile: pubProfile,
          fallbackName: (ad as any).author_name || ad.title || "Highlight",
        });
        const isVerified =
          Boolean((ad as any).author_verified || (ad as any).author_monetized) ||
          isProfileMonetizedBadgeEligible(pubProfile);

        return (
          <article key={ad.id} data-highlight-id={ad.id} className={styles.adCard}>
            <div className={styles.adAuthorRow}>
              <Avatar
                src={pubLogo}
                name={pubName}
                email={ad.user_email}
                size={22}
                gender={pubProfile?.gender || null}
                alt={pubName}
              />
              <span className={styles.adAuthorName} title={pubName}>
                {pubName}
              </span>
              {isVerified && <VerifiedBadge size={12} title="Verified Account" />}
            </div>
            {hasMedia && (
              <div className={styles.adMediaFrame}>
                {isVideo ? (
                  <HlsVideoPlayer
                    src={normalizedMediaUrl}
                    autoPlay
                    loop
                    muted
                    controls={false}
                    playsInline
                    viewportGated
                    preload="none"
                    aria-label={ad.title || "Business Highlight video"}
                    className={`${styles.adImage} ${styles.adVideo}`}
                  />
                ) : isConfiguredNextImageSrc(normalizedMediaUrl) ? (
                  <Image
                    width={640}
                    height={400}
                    src={normalizedMediaUrl}
                    alt={ad.title || "Business Highlight"}
                    className={styles.adImage}
                  />
                ) : (
                  /* eslint-disable-next-line @next/next/no-img-element */
                  <img
                    src={normalizedMediaUrl}
                    alt={ad.title || "Business Highlight"}
                    className={styles.adImage}
                    loading="lazy"
                  />
                )}
              </div>
            )}

            <div className={styles.adTitleRow}>
              <h4 className={styles.adTitle} title={ad.title || undefined}>
                {ad.title}
              </h4>
            </div>

            {ad.content && (
              <p
                className={`${styles.adContent} ${isExpanded ? styles.adContentExpanded : ""}`}
                title={ad.content}
              >
                {ad.content}
              </p>
            )}

            {isLongContent && (
              <button
                type="button"
                className={styles.readMoreInline}
                onClick={() =>
                  setExpandedMap((prev) => ({
                    ...prev,
                    [ad.id]: !prev[ad.id],
                  }))
                }
              >
                {isExpanded ? t("highlights.showLess", "Show less") : t("highlights.readMore", "Read more")}
              </button>
            )}
          </article>
        );
      })}

      {hasMore && (
        <div className={styles.loadMoreContainer}>
          <button type="button" onClick={handleLoadMore} className={styles.loadMoreButton}>
            {t("highlights.loadMore", "Load More")}
          </button>
        </div>
      )}
    </div>
  );
}
