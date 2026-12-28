"use client";

import { getScopedStorageKey } from "@/lib/utils/scopedClientStorage";
import { useEffect, useRef } from "react";
import { detectGpsLocation, recordWebGpsProofVerified } from "@/lib/utils/locationHelper";

interface UseLocationRecalibrationOptions {
  email?: string | null;
  userCountry?: string;
  userState?: string;
  userLocation?: string;
  enabled?: boolean;
}

export function useLocationRecalibration({
  email,
  userCountry,
  userState,
  userLocation,
  enabled = true,
}: UseLocationRecalibrationOptions = {}) {
  const isExecutingRef = useRef(false);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;

    const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
    const recalKey = email
      ? getScopedStorageKey("paayh_last_geo_recalibrate", email)
      : "paayh_last_geo_recalibrate";
    let lastCheckStr: string | null = null;
    try {
      lastCheckStr = localStorage.getItem(recalKey);
    } catch {}
    const lastCheckTime = lastCheckStr ? Number(lastCheckStr) : 0;
    const now = Date.now();

    // Enforce once-a-day execution: skip if checked within last 24 hours
    if (now - lastCheckTime < TWENTY_FOUR_HOURS_MS || isExecutingRef.current) return;

    isExecutingRef.current = true;
    let cancelled = false;
    let delayTimer: number | null = null;

    const recalibrate = async () => {
      try {
        // Defer 5 seconds so initial feed, animations, and critical assets load with 0 network contention
        await new Promise<void>((resolve) => {
          delayTimer = window.setTimeout(() => {
            delayTimer = null;
            resolve();
          }, 5000);
        });
        if (cancelled) return;

        const res = await detectGpsLocation();
        if (cancelled) return;
        try {
          localStorage.setItem(recalKey, String(Date.now()));
        } catch {}

        if (!res.country) return;

        if (res.source === "gps") {
          recordWebGpsProofVerified(email, {
            country: res.country,
            state: res.state,
            location: res.location,
            latitude: res.latitude,
            longitude: res.longitude,
          });
        }

        const normCurrentCountry = (userCountry || "").trim().toLowerCase();
        const normCurrentState = (userState || "").trim().toLowerCase();
        const normCurrentLoc = (userLocation || "").trim().toLowerCase();

        const normDetectedCountry = (res.country || "").trim().toLowerCase();
        const normDetectedState = (res.state || "").trim().toLowerCase();
        const normDetectedLoc = (res.location || "").trim().toLowerCase();

        // Check if there is any difference between current and detected location
        const hasChanged =
          normCurrentCountry !== normDetectedCountry ||
          normCurrentState !== normDetectedState ||
          (normDetectedLoc && normCurrentLoc !== normDetectedLoc);

        if (hasChanged) {
          const apiRes = await fetch("/api/user/recalibrate-location", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              country: res.country,
              state: res.state,
              location: res.location,
              source: res.source || "gps",
            }),
          });

          if (!cancelled && apiRes.ok) {
            const data = await apiRes.json();
            if (data.updated) {
              window.dispatchEvent(
                new CustomEvent("paayh:location_recalibrated", {
                  detail: data,
                })
              );
            }
          }
        }
      } catch (err) {
        console.warn("⚠️ [LocationRecalibration] Background check notice:", err);
      } finally {
        isExecutingRef.current = false;
      }
    };

    void recalibrate();
    return () => {
      cancelled = true;
      if (delayTimer !== null) {
        window.clearTimeout(delayTimer);
        delayTimer = null;
        isExecutingRef.current = false;
      }
    };
  }, [email, userCountry, userState, userLocation, enabled]);
}
