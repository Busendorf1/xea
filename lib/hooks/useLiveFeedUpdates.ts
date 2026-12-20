"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Ad, AdvertiserProfile } from "@/types/ads";

const LIVE_FEED_POLL_INTERVAL_MS = 120_000;

export interface UseLiveFeedUpdatesOptions {
  userInterests?: string[] | string | null;
  userEmail?: string | null;
  viewerProfile?: Record<string, any> | null;
  existingAdIds?: string[];
  onNewItemsAvailable?: (count: number) => void;
}

function normalizeTokens(val: unknown): string[] {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.flatMap((v) => normalizeTokens(v));
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
        }
      } catch {}
    }
    return trimmed
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  return [String(val).trim().toLowerCase()].filter(Boolean);
}

const WILDCARDS = new Set(["all", "any", "global", "everyone", "both", "none", "placeholder", "*"]);

function isWildcard(tokens: string[]): boolean {
  return tokens.length === 0 || tokens.some((t) => WILDCARDS.has(t));
}

function normalizeStateToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\b(state|province|region|territory|fct)\b/g, "")
    .replace(/[^a-z0-9]/g, "")
    .trim();
}

/**
 * Client-side defense-in-depth targeting matcher for live ad drops.
 */
function matchesViewerOnClient(
  ad: Record<string, any>,
  viewer: Record<string, any> | null | undefined,
  fallbackEmail: string | null | undefined,
  fallbackInterests: string[]
): boolean {
  if (!ad || !ad.id) return false;
  if (ad.is_paused === true || ad.completed_at) return false;

  const isAdminPost = Boolean(ad.is_admin_post);
  const viewerEmail = String(viewer?.email || fallbackEmail || "").toLowerCase().trim();
  const ownerEmail = String(ad.user_email || ad.email || "").toLowerCase().trim();
  if (!isAdminPost && viewerEmail && ownerEmail && viewerEmail === ownerEmail) {
    return false;
  }

  if (isAdminPost || ad.targeting_all === true) {
    return true;
  }

  // 1. Country check
  const adCountries = normalizeTokens(ad.country);
  const viewerCountry = String(viewer?.country || "").trim().toLowerCase();
  if (!isWildcard(adCountries) && viewerCountry && viewerCountry !== "placeholder") {
    if (!adCountries.includes(viewerCountry)) return false;
  }

  // 2. State / Province check
  const adStates = [...normalizeTokens(ad.state), ...normalizeTokens(ad.province)];
  if (!isWildcard(adStates) && viewer) {
    const vStates = [
      viewer.state ? normalizeStateToken(String(viewer.state)) : "",
      viewer.location ? normalizeStateToken(String(viewer.location)) : "",
    ].filter(Boolean);
    if (vStates.length > 0) {
      const normAdStates = adStates.map(normalizeStateToken).filter(Boolean);
      const matchedState =
        normAdStates.length === 0 ||
        normAdStates.some((as) => vStates.some((vs) => vs === as || vs.includes(as) || as.includes(vs)));
      if (!matchedState) return false;
    }
  }

  // 3. Gender check
  const adGenders = normalizeTokens(ad.gender);
  const viewerGender = String(viewer?.gender || "").trim().toLowerCase();
  if (!isWildcard(adGenders) && viewerGender && viewerGender !== "placeholder") {
    if (!adGenders.includes(viewerGender)) return false;
  }

  // 4. Psychographic check
  const adPersona = [
    ...normalizeTokens(ad.interest),
    ...normalizeTokens(ad.industry),
    ...normalizeTokens(ad.behavior),
    ...normalizeTokens(ad.lifestyle),
    ...normalizeTokens(ad.personality),
  ].filter((t) => !WILDCARDS.has(t));

  if (adPersona.length > 0) {
    const viewerPersona = new Set([
      ...fallbackInterests,
      ...normalizeTokens(viewer?.interest),
      ...normalizeTokens(viewer?.industry),
      ...normalizeTokens(viewer?.behavior),
      ...normalizeTokens(viewer?.lifestyle),
      ...normalizeTokens(viewer?.personality),
    ]);
    if (viewerPersona.size > 0) {
      const hasOverlap = adPersona.some((tag) => viewerPersona.has(tag));
      if (!hasOverlap) return false;
    }
  }

  return true;
}

/**
 * High-Scale Feed Updates Hook (Visibility-Gated 120s Polling Fallback)
 * - Polls `/api/feed` at a 120s interval only while the browser tab is visible
 * - Filters strictly by the scrolling user's full targeting profile
 * - Stages matching new ads in `pendingAds` without jumping the active scroll position
 */
export function useLiveFeedUpdates({
  userInterests,
  userEmail,
  viewerProfile,
  existingAdIds = [],
  onNewItemsAvailable,
}: UseLiveFeedUpdatesOptions = {}) {
  const [pendingCount, setPendingCount] = useState<number>(0);
  const [pendingAds, setPendingAds] = useState<Ad[]>([]);
  const [pendingProfiles, setPendingProfiles] = useState<Record<string, AdvertiserProfile>>({});
  const isTabVisibleRef = useRef<boolean>(true);
  const stagedIdsRef = useRef<Set<string>>(new Set());

  const existingIdsRef = useRef<Set<string>>(new Set());
  existingIdsRef.current = new Set(existingAdIds.map(String));

  const viewerProfileRef = useRef(viewerProfile);
  viewerProfileRef.current = viewerProfile;

  const userEmailRef = useRef(userEmail);
  userEmailRef.current = userEmail;

  const parsedInterestsRef = useRef<string[]>([]);
  parsedInterestsRef.current = normalizeTokens(userInterests);

  const onNewItemsAvailableRef = useRef(onNewItemsAvailable);
  onNewItemsAvailableRef.current = onNewItemsAvailable;

  const handleIncomingAdDrop = useCallback(
    (incomingAd: any, incomingProfile?: AdvertiserProfile | null) => {
      if (!incomingAd || !incomingAd.id) return;
      const adId = String(incomingAd.id);

      // Deduplicate against already-displayed ads and already-staged ads
      if (existingIdsRef.current.has(adId) || stagedIdsRef.current.has(adId)) {
        return;
      }

      // Verify full targeting accuracy before notifying the scrolling user
      const isTargeted = matchesViewerOnClient(
        incomingAd,
        viewerProfileRef.current,
        userEmailRef.current,
        parsedInterestsRef.current
      );
      if (!isTargeted) return;

      stagedIdsRef.current.add(adId);

      setPendingAds((prev) => {
        if (prev.some((a) => String(a.id) === adId)) return prev;
        return [incomingAd as Ad, ...prev];
      });

      const pubKey = String(incomingAd?.publisher_key || "").trim();
      const emailLower = String(incomingProfile?.email || incomingAd?.user_email || "")
        .toLowerCase()
        .trim();
      if (incomingProfile && (pubKey || emailLower)) {
        setPendingProfiles((prev) => ({
          ...prev,
          ...(pubKey ? { [pubKey]: incomingProfile } : {}),
          ...(emailLower ? { [emailLower]: incomingProfile } : {}),
        }));
      }

      setPendingCount((prev) => {
        const next = prev + 1;
        onNewItemsAvailableRef.current?.(next);
        return next;
      });
    },
    []
  );

  useEffect(() => {
    if (typeof document === "undefined") return;

    let cancelled = false;
    let activeController: AbortController | null = null;

    isTabVisibleRef.current = document.visibilityState === "visible";

    const handleVisibilityChange = () => {
      isTabVisibleRef.current = document.visibilityState === "visible";
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const pollLatestAds = async () => {
      if (cancelled || document.visibilityState !== "visible") return;
      const email = userEmailRef.current?.trim();
      if (!email || existingIdsRef.current.size === 0) return;

      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;

      try {
        const res = await fetch("/api/feed?offset=0&limit=5", {
          headers: { "x-user-email": email },
          credentials: "same-origin",
          signal: controller.signal,
        });
        if (!res.ok || cancelled) return;
        const data = await res.json().catch(() => null);
        const ads: Ad[] = Array.isArray(data?.ads) ? data.ads : [];
        const profiles: Record<string, AdvertiserProfile> = data?.profiles || {};

        for (const ad of ads) {
          const pubKey = String((ad as any)?.publisher_key || "").trim();
          const ownerEmail = String(ad?.user_email || "").toLowerCase().trim();
          const profile =
            (pubKey && profiles[pubKey]) ||
            (ownerEmail && profiles[ownerEmail]) ||
            null;
          handleIncomingAdDrop(ad, profile);
        }
      } catch {
        // Quietly ignore aborted or transient polling failures
      }
    };

    let timerId: ReturnType<typeof setTimeout> | null = null;
    const scheduleNextPoll = () => {
      if (cancelled) return;
      // Add +/- 20% jitter so millions of open tabs never synchronize into a thundering herd
      const jitteredDelay = Math.round(LIVE_FEED_POLL_INTERVAL_MS * (0.8 + Math.random() * 0.4));
      timerId = setTimeout(() => {
        if (cancelled) return;
        if (document.visibilityState === "visible") {
          void pollLatestAds();
        }
        scheduleNextPoll();
      }, jitteredDelay);
    };
    scheduleNextPoll();

    return () => {
      cancelled = true;
      activeController?.abort();
      if (timerId) clearTimeout(timerId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [handleIncomingAdDrop]);

  const clearPending = useCallback(() => {
    stagedIdsRef.current.clear();
    setPendingAds([]);
    setPendingProfiles({});
    setPendingCount(0);
  }, []);

  const consumePendingAds = useCallback(() => {
    const adsToPrepend = [...pendingAds];
    const profilesToMerge = { ...pendingProfiles };
    stagedIdsRef.current.clear();
    setPendingAds([]);
    setPendingProfiles({});
    setPendingCount(0);
    return {
      ads: adsToPrepend,
      profiles: profilesToMerge,
    };
  }, [pendingAds, pendingProfiles]);

  return {
    pendingCount,
    pendingAds,
    pendingProfiles,
    clearPending,
    consumePendingAds,
  };
}
