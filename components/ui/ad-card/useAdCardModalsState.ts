"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Ad } from "../AdCard";
import type { AdvertiserProfileData } from "../AdvertiserHoverCard";
import type { AdReportType } from "../AdOptionsMenu";
import type { InteractionData } from "@/lib/hooks/useFeedActions";

export interface AdCardProps {
  ad: Ad;
  userEmail: string;
  advertiserProfiles: Record<string, AdvertiserProfileData>;
  viewerProfile: {
    balance: number;
    mutual_count: number;
    mutuals: string[];
    monetized: boolean;
    suspended_until?: string | null;
    cooldown_until?: string | null;
    cooldown_type?: "pacing_15m" | "review_hours" | null;
  } | null;
  seenAds: string[];
  earnedAds?: string[];
  processingAds: string[];
  onAdEarn: (ad: Ad, interactionData?: InteractionData) => Promise<boolean>;
  onAdMutual: (ad: Ad) => Promise<boolean>;
  onMarkSeen: (ad: Ad) => Promise<boolean>;
  onShare: (id: string) => void;
  onDismiss: (adId: string, advertiserEmail?: string, reportType?: AdReportType) => void;
  isBookmarkView?: boolean;
  style?: React.CSSProperties;
}

export function useAdCardModalsAndCopy({
  ad,
  onDismissProp,
  onPreloadPlayer,
}: {
  ad: Ad;
  onDismissProp: (adId: string, advertiserEmail?: string, reportType?: AdReportType) => void;
  onPreloadPlayer: () => void;
}) {
  const [showThreeDotMenu, setShowThreeDotMenu] = useState(false);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [isLightboxClosing, setIsLightboxClosing] = useState(false);
  const [showLightboxMenu, setShowLightboxMenu] = useState(false);
  const [isTextReaderOpen, setIsTextReaderOpen] = useState(false);
  const [isTextReaderClosing, setIsTextReaderClosing] = useState(false);
  const [showReaderMenu, setShowReaderMenu] = useState(false);
  const [lightboxSwipeOffsetY, setLightboxSwipeOffsetY] = useState(0);
  const [lightboxInitialVideoTime, setLightboxInitialVideoTime] = useState(0);
  const [isDismissing, setIsDismissing] = useState(false);
  const dismissTimerRef = useRef<NodeJS.Timeout | null>(null);

  const mediaUrls = useMemo(() => {
    return ad.ad_media
      ? ad.ad_media.split(",").map((url) => url.trim()).filter(Boolean)
      : [];
  }, [ad.ad_media]);

  const isTextOnlyAd = mediaUrls.length === 0 && !ad.hls_url;

  const formattedAdContent = useMemo(() => {
    if (!ad.ad_content) return "";
    const trimmed = ad.ad_content.trim();
    return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : "";
  }, [ad.ad_content]);

  const adWordCount = useMemo(
    () => (formattedAdContent ? formattedAdContent.split(/\s+/).length : 0),
    [formattedAdContent]
  );

  const isLongTextAd = useMemo(
    () =>
      Boolean(
        ad.ad_type !== "product_sales" &&
          (ad.ad_action_buttons?.includes("read_more") || formattedAdContent.length > 220)
      ),
    [ad.ad_type, ad.ad_action_buttons, formattedAdContent.length]
  );

  const canOpenTextReader = useMemo(
    () =>
      Boolean(
        ad.ad_type !== "product_sales" &&
          formattedAdContent.length > 0 &&
          (isTextOnlyAd || isLongTextAd)
      ),
    [ad.ad_type, formattedAdContent.length, isTextOnlyAd, isLongTextAd]
  );

  const closeLightbox = useCallback(() => {
    if (isLightboxClosing) return;
    setIsLightboxClosing(true);
    setTimeout(() => {
      setLightboxIndex(null);
      setIsLightboxClosing(false);
      setShowLightboxMenu(false);
      setLightboxSwipeOffsetY(0);
      setLightboxInitialVideoTime(0);
    }, 190);
  }, [isLightboxClosing]);

  const openLightbox = useCallback(
    (idx: number, currentTime = 0) => {
      onPreloadPlayer();
      setIsLightboxClosing(false);
      setLightboxSwipeOffsetY(0);
      setLightboxInitialVideoTime(currentTime > 0.15 ? currentTime : 0);
      setLightboxIndex(idx);
    },
    [onPreloadPlayer]
  );

  const closeTextReader = useCallback(() => {
    if (isTextReaderClosing) return;
    setIsTextReaderClosing(true);
    setTimeout(() => {
      setIsTextReaderOpen(false);
      setIsTextReaderClosing(false);
      setShowReaderMenu(false);
    }, 220);
  }, [isTextReaderClosing]);

  const openTextReader = useCallback(() => {
    setIsTextReaderClosing(false);
    setIsTextReaderOpen(true);
  }, []);

  useEffect(() => {
    if (lightboxIndex !== null || isTextReaderOpen) {
      const originalOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = originalOverflow;
      };
    }
  }, [lightboxIndex, isTextReaderOpen]);

  const handleDismiss = useCallback(
    (adId: string, advertiserEmail?: string, reportType?: AdReportType) => {
      setLightboxIndex(null);
      setShowLightboxMenu(false);
      setIsTextReaderOpen(false);
      setShowReaderMenu(false);
      setIsDismissing(true);
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
      dismissTimerRef.current = setTimeout(() => {
        onDismissProp(adId, advertiserEmail, reportType);
      }, 380);
    },
    [onDismissProp]
  );

  useEffect(
    () => () => {
      if (dismissTimerRef.current) clearTimeout(dismissTimerRef.current);
    },
    []
  );

  return {
    mediaUrls,
    formattedAdContent,
    adWordCount,
    isLongTextAd,
    canOpenTextReader,
    showThreeDotMenu,
    setShowThreeDotMenu,
    lightboxIndex,
    setLightboxIndex,
    isLightboxClosing,
    closeLightbox,
    openLightbox,
    showLightboxMenu,
    setShowLightboxMenu,
    isTextReaderOpen,
    setIsTextReaderOpen,
    isTextReaderClosing,
    closeTextReader,
    openTextReader,
    showReaderMenu,
    setShowReaderMenu,
    lightboxSwipeOffsetY,
    setLightboxSwipeOffsetY,
    lightboxInitialVideoTime,
    setLightboxInitialVideoTime,
    isDismissing,
    handleDismiss,
  };
}
