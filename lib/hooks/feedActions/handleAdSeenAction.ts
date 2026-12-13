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
  const isPlatform = Boolean(
    ad.is_admin_post ||
      !ad.cost_per_impression ||
      Number(ad.cost_per_impression) <= 0 ||
      !ad.impressions ||
      Number(ad.impressions) <= 0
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
      if (response.status === 429) {
        const errData = await response.json().catch(() => ({}));
        if (errData?.code === "COOLDOWN_ACTIVE") {
          seenIdsRef.current.delete(ad.id);
          setSeenAds((prev) => prev.filter((id) => id !== ad.id));
          if (!isPlatform) incrementClicks?.(-1);
          if (setViewerProfile) {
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
          return false;
        }
        return true;
      }
      if (response.status === 401) {
        seenIdsRef.current.delete(ad.id);
        setSeenAds((prev) => prev.filter((id) => id !== ad.id));
        if (!isPlatform) incrementClicks?.(-1);
        return false;
      }
      if (response.status >= 500 || response.status === 408) {
        seenIdsRef.current.delete(ad.id);
        setSeenAds((prev) => prev.filter((id) => id !== ad.id));
        if (!isPlatform) incrementClicks?.(-1);
        console.warn("⚠️ Transient status recording ad seen:", response.status);
        return false;
      }
      console.warn("⚠️ Non-critical status recording ad seen:", response.status);
      return true;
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
