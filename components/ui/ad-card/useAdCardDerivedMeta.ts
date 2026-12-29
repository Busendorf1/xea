"use client";

import { useEffect, useMemo, useState } from "react";
import type { Ad } from "../AdCard";
import type { AdvertiserProfileData } from "../AdvertiserHoverCard";
import {
  isEmailLikeString,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
} from "@/lib/utils/profileDisplay";
import { isCtaButtonAllowedForCategory } from "@/lib/ads/ctaRestrictions";
import { sanitizeSafeHttpHref } from "@/lib/utils/adShare";
import {
  getHref,
  getSharedPlayObserver,
  getSharedPreloadObserver,
  playCallbacks,
  preloadCallbacks,
} from "../adCardUtils";

interface UseAdCardDerivedMetaParams {
  ad: Ad;
  userEmail: string;
  advertiserProfiles: Record<string, AdvertiserProfileData>;
  viewerProfile: {
    mutuals: string[];
    suspended_until?: string | null;
  } | null;
  isPlainPost: boolean;
  isBrandedAdminPost: boolean;
  isPlatformPost: boolean;
  isLongTextAd: boolean;
}

export function useAdCardDerivedMeta({
  ad,
  userEmail,
  advertiserProfiles,
  viewerProfile,
  isPlainPost,
  isBrandedAdminPost,
  isPlatformPost,
  isLongTextAd,
}: UseAdCardDerivedMetaParams) {
  const advertiserProfile = useMemo(() => {
    if (ad.publisher_key && advertiserProfiles[ad.publisher_key]) {
      return advertiserProfiles[ad.publisher_key];
    }
    return ad.user_email ? advertiserProfiles[ad.user_email.toLowerCase()] : null;
  }, [ad.publisher_key, ad.user_email, advertiserProfiles]);

  const effectiveCustomLogo = useMemo(
    () => ad.custom_logo_url || ad.custom_sponsor_logo || undefined,
    [ad.custom_logo_url, ad.custom_sponsor_logo]
  );

  const effectiveCustomBrandName = useMemo(() => {
    const raw = ad.custom_brand_name || ad.custom_sponsor_name || "";
    const cleaned = raw.replace(/^@+/, "").trim();
    return cleaned && !isEmailLikeString(cleaned) && !/^enc:v[12]:/.test(cleaned)
      ? cleaned
      : undefined;
  }, [ad.custom_brand_name, ad.custom_sponsor_name]);

  const brandName = useMemo(() => {
    if (effectiveCustomBrandName) return effectiveCustomBrandName;
    if (isPlatformPost) {
      const authorName = (ad as any).author_name;
      if (
        typeof authorName === "string" &&
        authorName.trim() &&
        !isEmailLikeString(authorName) &&
        !/^enc:v[12]:/.test(authorName)
      ) {
        return authorName.replace(/^@+/, "").trim() || "Paayh";
      }
      return "Paayh";
    }
    const resolved = resolvePublisherDisplayName({
      customName: effectiveCustomBrandName,
      profile: advertiserProfile,
      fallbackName:
        (ad.custom_sponsor_handle && !isEmailLikeString(ad.custom_sponsor_handle)
          ? ad.custom_sponsor_handle
          : null) ||
        ((ad as any).publisher_name && !isEmailLikeString((ad as any).publisher_name)
          ? (ad as any).publisher_name
          : null) ||
        ((ad as any).publisher_handle && !isEmailLikeString((ad as any).publisher_handle)
          ? (ad as any).publisher_handle
          : null) ||
        (ad.product_name && !isEmailLikeString(ad.product_name) ? ad.product_name : null) ||
        (ad.title && !isEmailLikeString(ad.title) ? ad.title : null) ||
        "Advertiser",
    });
    return resolved.replace(/^@+/, "").trim() || resolved;
  }, [ad, advertiserProfile, isPlatformPost, effectiveCustomBrandName]);

  const guardedAd = useMemo(() => {
    if (ad.is_admin_post || isBrandedAdminPost) return ad;
    const cat = ad.ad_type;
    const allowWebsite = isCtaButtonAllowedForCategory(cat, "website");
    const allowEmail = isCtaButtonAllowedForCategory(cat, "email");
    const allowIos = isCtaButtonAllowedForCategory(cat, "ios");
    const allowAndroid = isCtaButtonAllowedForCategory(cat, "android");
    const allowWatchNow = isCtaButtonAllowedForCategory(cat, "watch_now");
    const allowReadMore = isCtaButtonAllowedForCategory(cat, "read_more");
    const allowProductCta = isCtaButtonAllowedForCategory(cat, "product_cta");

    if (
      allowWebsite &&
      allowEmail &&
      allowIos &&
      allowAndroid &&
      allowWatchNow &&
      allowReadMore &&
      allowProductCta
    ) {
      return ad;
    }

    return {
      ...ad,
      action_phone: isCtaButtonAllowedForCategory(cat, "phone") ? ad.action_phone : undefined,
      action_whatsapp: isCtaButtonAllowedForCategory(cat, "whatsapp") ? ad.action_whatsapp : undefined,
      action_website: allowWebsite ? ad.action_website : undefined,
      action_email: allowEmail ? ad.action_email : undefined,
      action_ios: allowIos ? ad.action_ios : undefined,
      action_android: allowAndroid ? ad.action_android : undefined,
      action_watch_now: allowWatchNow ? ad.action_watch_now : undefined,
      product_cta_link: allowProductCta ? ad.product_cta_link : null,
      product_cta_type: allowProductCta ? ad.product_cta_type : null,
      ad_action_buttons: Array.isArray(ad.ad_action_buttons)
        ? ad.ad_action_buttons.filter((btn) => isCtaButtonAllowedForCategory(cat, btn))
        : ad.ad_action_buttons,
    };
  }, [ad, isBrandedAdminPost]);

  const targetLink = useMemo(() => {
    if (guardedAd.action_website) return getHref("action_website", guardedAd.action_website, guardedAd);
    if (guardedAd.action_whatsapp) return getHref("action_whatsapp", guardedAd.action_whatsapp, guardedAd);
    if (guardedAd.action_phone) return getHref("action_phone", guardedAd.action_phone, guardedAd);
    if (guardedAd.action_email) return getHref("action_email", guardedAd.action_email, guardedAd);
    if (guardedAd.product_cta_link) {
      return sanitizeSafeHttpHref(guardedAd.product_cta_link);
    }
    if (guardedAd.action_ios) return getHref("action_ios", guardedAd.action_ios, guardedAd);
    if (guardedAd.action_android) return getHref("action_android", guardedAd.action_android, guardedAd);
    if (guardedAd.action_watch_now) return getHref("action_watch_now", guardedAd.action_watch_now, guardedAd);
    return "#";
  }, [guardedAd]);

  const brandHandle = useMemo(() => {
    if (isPlainPost) return "";
    if (isBrandedAdminPost && !ad.custom_sponsor_handle) return "";
    const resolved =
      resolvePublisherHandle(ad.custom_sponsor_handle, advertiserProfile) ||
      resolvePublisherHandle((ad as any).publisher_handle, null);
    const cleaned = resolved.replace(/^@+/, "").trim();
    if (!cleaned || isEmailLikeString(cleaned)) return "";
    if (cleaned.toLowerCase() === brandName.replace(/^@+/, "").trim().toLowerCase()) return "";
    return `@${cleaned}`;
  }, [ad, advertiserProfile, brandName, isPlainPost, isBrandedAdminPost]);

  const actionButtons = useMemo(() => {
    if (isPlainPost) return [];
    const allowAllAdminBranded = Boolean(ad.is_admin_post || isBrandedAdminPost);
    return [
      "action_phone",
      "action_whatsapp",
      "action_email",
      "action_website",
      "action_ios",
      "action_android",
      "action_watch_now",
      ...(guardedAd.ad_action_buttons?.includes("read_more") ||
      (isLongTextAd && (allowAllAdminBranded || isCtaButtonAllowedForCategory(guardedAd.ad_type, "read_more")))
        ? ["action_read_more"]
        : []),
    ].filter((key) => {
      const btn = key.replace("action_", "");
      if (!allowAllAdminBranded && !isCtaButtonAllowedForCategory(guardedAd.ad_type, btn)) return false;
      return key === "action_read_more" || guardedAd[key as keyof Ad];
    }) as string[];
  }, [guardedAd, isLongTextAd, isPlainPost, ad.is_admin_post, isBrandedAdminPost]);

  const isMutualTarget = useMemo(() => {
    if (ad.is_mutual_target === true) return true;
    const cleanViewerEmail = userEmail.toLowerCase().trim();
    if (!cleanViewerEmail) return false;
    return (ad.mutual_targets ?? [])
      .map((e: string) => String(e || "").toLowerCase().trim())
      .includes(cleanViewerEmail);
  }, [ad.is_mutual_target, ad.mutual_targets, userEmail]);

  const [mutualEventMatched, setMutualEventMatched] = useState(false);

  useEffect(() => {
    setMutualEventMatched(false);
  }, [ad.id]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onMutualAdded = (evt: Event) => {
      const d = (
        evt as CustomEvent<{
          adId?: string;
          publisherKey?: string | null;
          publisherEmail?: string | null;
        }>
      ).detail;
      if (!d) return;
      const adPubKey = String((ad as any).publisher_key || "").toLowerCase().trim();
      const adEmail = String(ad.user_email || advertiserProfile?.email || "").toLowerCase().trim();
      const eventPubKey = String(d.publisherKey || "").toLowerCase().trim();
      const eventPubEmail = String(d.publisherEmail || "").toLowerCase().trim();
      if (
        (d.adId && String(d.adId) === String(ad.id)) ||
        (eventPubKey && adPubKey && eventPubKey === adPubKey) ||
        (eventPubEmail && adEmail && eventPubEmail === adEmail)
      ) {
        setMutualEventMatched(true);
      }
    };
    window.addEventListener("xea:mutual-added", onMutualAdded);
    return () => window.removeEventListener("xea:mutual-added", onMutualAdded);
  }, [ad.id, (ad as any).publisher_key, ad.user_email, advertiserProfile?.email]);

  const isAlreadyMutual = useMemo(() => {
    if (mutualEventMatched || ad.is_mutual === true || isMutualTarget) return true;
    const rawMutuals = viewerProfile?.mutuals as unknown;
    const mutualList = Array.isArray(rawMutuals)
      ? rawMutuals
      : typeof rawMutuals === "string"
      ? rawMutuals.split(",")
      : [];
    const normalizedMutuals = new Set(
      mutualList.map((m) => String(m || "").toLowerCase().trim()).filter(Boolean)
    );
    if (normalizedMutuals.size === 0) return false;
    const targetEmail = (ad.user_email ?? "").toLowerCase().trim();
    const profileEmail = (advertiserProfile?.email ?? "").toLowerCase().trim();
    const pubKey = String((ad as any).publisher_key || "").toLowerCase().trim();
    const authorId = String(
      (ad as any).user_id ||
        (ad as any).publisher_id ||
        (ad as any).author_id ||
        (advertiserProfile as any)?.id ||
        ""
    )
      .toLowerCase()
      .trim();
    if (targetEmail && normalizedMutuals.has(targetEmail)) return true;
    if (profileEmail && normalizedMutuals.has(profileEmail)) return true;
    if (pubKey && normalizedMutuals.has(pubKey)) return true;
    if (authorId && normalizedMutuals.has(authorId)) return true;
    return false;
  }, [
    mutualEventMatched,
    ad.is_mutual,
    isMutualTarget,
    viewerProfile?.mutuals,
    ad.user_email,
    (ad as any).publisher_key,
    (ad as any).user_id,
    (ad as any).publisher_id,
    (ad as any).author_id,
    advertiserProfile?.email,
    (advertiserProfile as any)?.id,
  ]);

  const isSuspended = useMemo(() => {
    return viewerProfile?.suspended_until
      ? new Date(viewerProfile.suspended_until).getTime() > Date.now()
      : false;
  }, [viewerProfile?.suspended_until]);

  return {
    advertiserProfile,
    effectiveCustomLogo,
    effectiveCustomBrandName,
    brandName,
    guardedAd,
    targetLink,
    brandHandle,
    actionButtons,
    isMutualTarget,
    isAlreadyMutual,
    isSuspended,
  };
}

export const IAB_MRC_MIN_VISIBILITY_RATIO = 0.5;
export const IAB_MRC_CONTINUOUS_DWELL_MS = 1000;

export function isEntryIabMrcViewable(entry: {
  isIntersecting?: boolean;
  intersectionRatio?: number;
  intersectionRect?: { height?: number } | null;
  boundingClientRect?: { height?: number } | null;
  rootBounds?: { height?: number } | null;
}): boolean {
  if (!entry?.isIntersecting) return false;
  const ratio = Number(entry.intersectionRatio ?? 0);
  if (ratio >= IAB_MRC_MIN_VISIBILITY_RATIO) return true;
  // Safe tall-card fallback ONLY when the card is strictly taller than the viewport/root
  // so oversized cards that physically cannot fit 50% of themselves can still reach viewability.
  const cardHeight = Number(entry.boundingClientRect?.height ?? 0);
  const visibleHeight = Number(entry.intersectionRect?.height ?? 0);
  const rootHeight =
    Number(entry.rootBounds?.height ?? 0) ||
    (typeof window !== "undefined" ? Number(window.innerHeight || 0) : 0);
  if (cardHeight > 0 && rootHeight > 0 && cardHeight > rootHeight) {
    return visibleHeight >= rootHeight * IAB_MRC_MIN_VISIBILITY_RATIO;
  }
  return false;
}

export function useAdCardViewportObservers({
  cardRef,
  adId,
  isPlatformPost,
  shouldObserveAutoSeen,
  isAdSeen,
  isAudioLocked = false,
  setIsPreloadWarm,
  setIsCardVisible,
  setIsPlatformViewable,
  setIsMuted,
}: {
  cardRef: React.RefObject<HTMLDivElement | null>;
  adId: string;
  isPlatformPost: boolean;
  shouldObserveAutoSeen?: boolean;
  isAdSeen: boolean;
  isAudioLocked?: boolean;
  setIsPreloadWarm: (v: boolean) => void;
  setIsCardVisible: (v: boolean) => void;
  setIsPlatformViewable: (v: boolean) => void;
  setIsMuted: (v: boolean) => void;
}) {
  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const candidateRoot = el.closest("main") || null;
    const isScrollable = Boolean(
      candidateRoot &&
        typeof window !== "undefined" &&
        window.getComputedStyle(candidateRoot).overflowY.match(/(auto|scroll)/i) &&
        candidateRoot.scrollHeight > candidateRoot.clientHeight
    );
    const scrollRoot = isScrollable ? candidateRoot : null;
    const preloadObs = getSharedPreloadObserver(scrollRoot);
    const playObs = getSharedPlayObserver(scrollRoot);

    preloadCallbacks.set(el, setIsPreloadWarm);
    playCallbacks.set(el, setIsCardVisible);
    preloadObs?.observe(el);
    playObs?.observe(el);

    return () => {
      preloadObs?.unobserve(el);
      playObs?.unobserve(el);
      preloadCallbacks.delete(el);
      playCallbacks.delete(el);
    };
  }, [cardRef, setIsCardVisible, setIsPreloadWarm]);

  useEffect(() => {
    const onOtherVideoUnmute = (e: Event) => {
      if (isAudioLocked) return;
      const customEvent = e as CustomEvent<{ adId: string }>;
      if (customEvent.detail?.adId && customEvent.detail.adId !== adId) {
        setIsMuted(true);
      }
    };
    window.addEventListener("xea:feed-video-unmute", onOtherVideoUnmute);
    return () => window.removeEventListener("xea:feed-video-unmute", onOtherVideoUnmute);
  }, [adId, isAudioLocked, setIsMuted]);

  const observeAutoSeen = Boolean(shouldObserveAutoSeen ?? isPlatformPost);

  useEffect(() => {
    if (!observeAutoSeen || isAdSeen) return;
    const el = cardRef.current;
    if (!el || typeof window === "undefined" || typeof IntersectionObserver === "undefined") {
      setIsPlatformViewable(true);
      return;
    }
    const candidateRoot = el.closest("main") || null;
    const isScrollable = Boolean(
      candidateRoot &&
        window.getComputedStyle(candidateRoot).overflowY.match(/(auto|scroll)/i) &&
        candidateRoot.scrollHeight > candidateRoot.clientHeight
    );
    const obs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          setIsPlatformViewable(isEntryIabMrcViewable(entry));
        }
      },
      { root: isScrollable ? candidateRoot : null, threshold: [0, 0.25, 0.5, 0.75, 1] }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [cardRef, observeAutoSeen, isAdSeen, adId, setIsPlatformViewable]);
}
