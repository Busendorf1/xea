import type React from "react";
import type { Ad } from "@/components/ui/AdCard";
import type { ViewerProfileState } from "../useViewerProfile";
import type { PersistMonotonicMonetizeCacheFn } from "./types";
import {
  dispatchAdMetricsUpdated,
  syncSeenMonetizationResponse,
} from "./monetizationSync";

export interface ExecuteAdSeenDeps {
  userEmail: string;
  viewerProfile: ViewerProfileState | null;
  setViewerProfile?: React.Dispatch<React.SetStateAction<ViewerProfileState | null>>;
  incrementClicks?: (delta?: number) => void;
  onAdInteracted?: (ad: Ad, kind: "seen" | "earn" | "mutual") => void;
  persistMonotonicMonetizeCache: PersistMonotonicMonetizeCacheFn;
  processingRef: React.MutableRefObject<Set<string>>;
  seenIdsRef: React.MutableRefObject<Set<string>>;
  setProcessingAds: React.Dispatch<React.SetStateAction<string[]>>;
  setSeenAds: React.Dispatch<React.SetStateAction<string[]>>;
}

// Record Seen click (keepalive + single transient retry + sendBeacon fallback)
export async function executeAdSeenAction(
  ad: Ad,
  deps: ExecuteAdSeenDeps
): Promise<boolean> {
  const {
    userEmail,
    viewerProfile,
    setViewerProfile,
    incrementClicks,
    onAdInteracted,
    persistMonotonicMonetizeCache,
    processingRef,
    seenIdsRef,
    setProcessingAds,
    setSeenAds,
  } = deps;

  if (!ad || !ad.id) return false;
  if (processingRef.current.has(ad.id) || seenIdsRef.current.has(ad.id)) return false;
  processingRef.current.add(ad.id);
  seenIdsRef.current.add(ad.id);
  setProcessingAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));
  setSeenAds((prev) => (prev.includes(ad.id) ? prev : [...prev, ad.id]));
  const hasCpiMetric = ad.cost_per_impression !== undefined && ad.cost_per_impression !== null;
  const hasImpMetric = ad.impressions !== undefined && ad.impressions !== null;
  const isPlatform = Boolean(
    ad.is_platform_post === true ||
      ad.is_admin_post ||
      (ad.is_platform_post !== false &&
        ((hasCpiMetric && Number(ad.cost_per_impression) <= 0) ||
          (hasImpMetric && Number(ad.impressions) <= 0)))
  );
  if (!isPlatform) {
    incrementClicks?.(1);
  }

  const payload = JSON.stringify({
    adId: ad.id,
    token: ad.verification_token || (ad as any)._token,
    servedAt: ad.served_at || (ad as any)._served_at,
  });

  const sendSeenRequest = () =>
    fetch("/api/seen", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
      keepalive: true,
      credentials: "same-origin",
    });

  try {
    let response: Response;
    try {
      response = await sendSeenRequest();
      if (!response.ok && (response.status >= 500 || response.status === 408)) {
        await new Promise((r) => setTimeout(r, 350));
        response = await sendSeenRequest();
      }
    } catch (networkErr) {
      await new Promise((r) => setTimeout(r, 350));
      try {
        response = await sendSeenRequest();
      } catch {
        if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
          try {
            const queued = navigator.sendBeacon(
              "/api/seen",
              new Blob([payload], { type: "application/json" })
            );
            if (queued) return true;
          } catch {}
        }
        throw networkErr;
      }
    }

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      const errCode = typeof errData?.code === "string" ? errData.code.toUpperCase().trim() : "";

      // Only treat explicit server idempotent / already-seen / cooldown-settled codes as settled;
      // roll back the optimistic click increment because no new impression/click was counted.
      const IDEMPOTENT_SEEN_CODES = new Set([
        "ALREADY_SEEN",
        "RETARGET_COOLDOWN",
        "DAILY_CAP_REACHED",
        "FREQUENCY_CAP_REACHED",
      ]);
      if (IDEMPOTENT_SEEN_CODES.has(errCode)) {
        if (!isPlatform) incrementClicks?.(-1);
        return true;
      }

      // Roll back optimistic seen state & click count on ALL non-idempotent 4xx / 429 / 5xx errors
      seenIdsRef.current.delete(ad.id);
      setSeenAds((prev) => prev.filter((id) => id !== ad.id));
      if (!isPlatform) incrementClicks?.(-1);

      if (response.status === 429 && errCode === "COOLDOWN_ACTIVE" && setViewerProfile) {
        setViewerProfile((prev) =>
          prev
            ? {
                ...prev,
                cooldown_until: errData.cooldownUntil || prev.cooldown_until,
                cooldown_type: errData.cooldownType || "pacing_15m",
              }
            : null
        );
      }

      if (response.status >= 500 || response.status === 408) {
        console.warn("⚠️ Transient status recording ad seen:", response.status);
      } else if (response.status !== 401) {
        console.warn("⚠️ Rejected status recording ad seen:", response.status, errCode || undefined);
      }
      return false;
    }

    try {
      let data = await response.json();
      if (data?.paceLimited === true) {
        // Back-to-back auto-seen on a different ad hit the 250ms per-user pace window;
        // retry once after 350ms so the view is recorded accurately without double-counting.
        await new Promise((r) => setTimeout(r, 350));
        const retryRes = await sendSeenRequest().catch(() => null);
        if (retryRes && retryRes.ok) {
          data = await retryRes.json().catch(() => data);
        }
      }
      if (data && typeof data.impressionCount === "number") {
        dispatchAdMetricsUpdated(ad.id, data.impressionCount);
      }
      if (data && typeof data.clicksCount === "number") {
        syncSeenMonetizationResponse({
          data,
          userEmail,
          viewerProfile,
          setViewerProfile,
          persistMonotonicMonetizeCache,
        });
      }
    } catch {}

    onAdInteracted?.(ad, "seen");
    return true;
  } catch (e) {
    seenIdsRef.current.delete(ad.id);
    setSeenAds((prev) => prev.filter((id) => id !== ad.id));
    if (!isPlatform) incrementClicks?.(-1);
    console.warn("⚠️ Error recording ad seen:", e);
    return false;
  } finally {
    processingRef.current.delete(ad.id);
    setProcessingAds((prev) => prev.filter((id) => id !== ad.id));
  }
}
