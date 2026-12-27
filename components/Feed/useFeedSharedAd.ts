"use client";

import { useState, useEffect, useCallback, useRef, Dispatch, SetStateAction } from "react";
import type { Ad } from "../ui/AdCard";
import {
  AD_UNAVAILABLE_DISMISS_MS,
  AD_UNAVAILABLE_MESSAGE,
  extractSharedAdIdFromSearchParams,
} from "@/lib/utils/adShare";
import {
  clearPendingSharedAdId,
  readPendingSharedAdId,
} from "@/lib/utils/scopedClientStorage";

interface UseFeedSharedAdOptions {
  ssrSharedAdId: string | null;
  ssrSharedUnavailable: boolean;
  viewerEmail?: string | null;
  showTimedToast: (msg: string, durationMs?: number) => void;
  setAds: Dispatch<SetStateAction<Ad[]>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setHasMore: Dispatch<SetStateAction<boolean>>;
  onExitRefresh: () => void;
}

export function useFeedSharedAd({
  ssrSharedAdId,
  ssrSharedUnavailable,
  viewerEmail,
  showTimedToast,
  setAds,
  setLoading,
  setHasMore,
  onExitRefresh,
}: UseFeedSharedAdOptions) {
  const [activeSharedAdId, setActiveSharedAdId] = useState<string | null>(ssrSharedAdId);
  const [sharedAdUnavailable, setSharedAdUnavailable] = useState<boolean>(ssrSharedUnavailable);
  const [isClientMounted, setIsClientMounted] = useState(false);
  const isSharedAdMode = Boolean(activeSharedAdId || sharedAdUnavailable);
  const activeSharedAdIdRef = useRef<string | null>(activeSharedAdId);
  activeSharedAdIdRef.current = activeSharedAdId;
  const onExitRefreshRef = useRef(onExitRefresh);
  onExitRefreshRef.current = onExitRefresh;

  useEffect(() => {
    setIsClientMounted(true);
    if (typeof window === "undefined") return;
    try {
      const url = new URL(window.location.href);
      const urlSharedId = extractSharedAdIdFromSearchParams(url.searchParams);
      const adStatus = url.searchParams.get("adStatus");

      if (adStatus === "unavailable" || ssrSharedUnavailable) {
        activeSharedAdIdRef.current = null;
        setActiveSharedAdId(null);
        setSharedAdUnavailable(true);
        setAds([]);
        setLoading(false);
        setHasMore(false);
        clearPendingSharedAdId();
        showTimedToast(AD_UNAVAILABLE_MESSAGE, AD_UNAVAILABLE_DISMISS_MS);
        return;
      }

      const clientFallbackId =
        urlSharedId || ssrSharedAdId || readPendingSharedAdId(viewerEmail);
      if (clientFallbackId) {
        activeSharedAdIdRef.current = clientFallbackId;
        setActiveSharedAdId(clientFallbackId);
        setSharedAdUnavailable(false);
        setHasMore(false);
      }
    } catch {}
  }, [showTimedToast, ssrSharedAdId, ssrSharedUnavailable, viewerEmail, setAds, setLoading, setHasMore]);

  const exitSharedAdMode = useCallback(() => {
    activeSharedAdIdRef.current = null;
    setActiveSharedAdId(null);
    setSharedAdUnavailable(false);
    setHasMore(true);
    setLoading(true);
    try {
      clearPendingSharedAdId();
      const url = new URL(window.location.href);
      url.searchParams.delete("sharedAdId");
      url.searchParams.delete("ad");
      url.searchParams.delete("adId");
      url.searchParams.delete("adStatus");
      window.history.replaceState({}, "", url.pathname + url.search + url.hash);
    } catch {}
    onExitRefreshRef.current();
  }, [setHasMore, setLoading]);

  return {
    activeSharedAdId,
    setActiveSharedAdId,
    activeSharedAdIdRef,
    sharedAdUnavailable,
    setSharedAdUnavailable,
    isClientMounted,
    isSharedAdMode,
    exitSharedAdMode,
  };
}
