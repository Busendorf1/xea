"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { readLocationSkippedForViewer } from "@/lib/utils/scopedClientStorage";

export function useFeedToastAndLocation(
  onLocationVerifiedRefresh: () => void,
  userEmail?: string | null
) {
  const [isMobile, setIsMobile] = useState(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<NodeJS.Timeout | null>(null);
  const onRefreshRef = useRef(onLocationVerifiedRefresh);
  onRefreshRef.current = onLocationVerifiedRefresh;

  const [locationSkipped, setLocationSkipped] = useState<boolean>(() => {
    if (typeof window !== "undefined") {
      return readLocationSkippedForViewer(userEmail);
    }
    return false;
  });

  const showTimedToast = useCallback((msg: string, durationMs = 2400) => {
    setToastMessage(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setToastMessage((current) => (current === msg ? null : current));
    }, durationMs);
  }, []);

  useEffect(() => {
    const handleGlobalToast = (e: Event) => {
      const customEvt = e as CustomEvent<{ message?: string; durationMs?: number }>;
      const msg = customEvt?.detail?.message;
      if (msg) {
        showTimedToast(msg, customEvt?.detail?.durationMs ?? 2400);
      }
    };
    window.addEventListener("xea:toast", handleGlobalToast);
    return () => {
      window.removeEventListener("xea:toast", handleGlobalToast);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [showTimedToast]);

  useEffect(() => {
    setLocationSkipped(readLocationSkippedForViewer(userEmail));
    const onSkipped = () => setLocationSkipped(true);
    const onVerified = () => {
      setLocationSkipped(false);
      if (typeof window !== "undefined") (window as any).__xea_force_refresh = true;
      onRefreshRef.current();
    };
    window.addEventListener("paayh:location_skipped", onSkipped);
    window.addEventListener("paayh:location_verified", onVerified);
    return () => {
      window.removeEventListener("paayh:location_skipped", onSkipped);
      window.removeEventListener("paayh:location_verified", onVerified);
    };
  }, [userEmail]);

  useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth <= 768);
    };
    checkMobile();
    window.addEventListener("resize", checkMobile);
    return () => window.removeEventListener("resize", checkMobile);
  }, []);

  return {
    isMobile,
    toastMessage,
    showTimedToast,
    locationSkipped,
  };
}
