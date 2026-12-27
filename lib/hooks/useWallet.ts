"use client";

import { useState, useEffect, useCallback } from "react";
import { UserProfile } from "@/components/DashboardClient/types";
import { subscribeAppSync } from "@/lib/sync/clientSyncCoordinator";
import {
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
} from "@/lib/utils/monetizationStatus";

interface UseWalletOptions {
  initialUser: UserProfile;
  autoRefreshIntervalMs?: number;
}

export function useWallet({ initialUser, autoRefreshIntervalMs = 20000 }: UseWalletOptions) {
  const [user, setUser] = useState<UserProfile>(initialUser);
  const [showBalance, setShowBalance] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);

  useEffect(() => {
    setUser(initialUser);
  }, [initialUser]);

  const toggleShowBalance = useCallback(() => {
    setShowBalance((prev) => !prev);
  }, []);

  const refreshProfile = useCallback(async () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      return;
    }
    setIsRefreshing(true);
    try {
      const pRes = await fetch("/api/profile");

      if (pRes.ok) {
        const data = await pRes.json();
        const liveClicks = Number(data.monetization_clicks) || 0;
        const rawMon = data.monetized as unknown;
        const dbMonetized =
          rawMon === true ||
          rawMon === 1 ||
          (typeof rawMon === "string" &&
            ["true", "yes", "1", "t"].includes(rawMon.trim().toLowerCase()));
        const hasCancelled = isCancelledMonetizationFlag(data.has_cancelled_monetization);
        const explicitlyDisabled = isExplicitlyDisabledMonetized(data.monetized);
        const isMonetized =
          !hasCancelled && !explicitlyDisabled && (dbMonetized || liveClicks >= 500);

        if (data && !data.error && data.email) {
          setUser((prev) => ({
            ...data,
            monetization_clicks: liveClicks,
            mutual_count: Number(data.mutual_count) || 0,
            monetized: explicitlyDisabled ? "no" : isMonetized,
            balance:
              typeof data.balance !== "undefined" && !isNaN(Number(data.balance))
                ? Number(data.balance)
                : prev.balance || 0,
          }));
        }
      }
    } catch (e) {
      console.warn("Silent profile refresh error:", e);
    } finally {
      setIsRefreshing(false);
    }
  }, []);

  const handleEarnSuccess = useCallback((earnedAmount?: number, newBalance?: number, newClicks?: number) => {
    if (typeof newBalance === "number" && !isNaN(newBalance)) {
      setUser((prev) => ({
        ...prev,
        balance: newBalance,
        monetization_clicks:
          typeof newClicks === "number" ? Math.max(prev.monetization_clicks || 0, newClicks) : prev.monetization_clicks,
        monetized: (typeof newClicks === "number" && newClicks >= 500) || prev.monetized,
      }));
      return;
    }

    const delta = typeof earnedAmount === "number" ? earnedAmount : 15;
    if (delta !== 0) {
      setUser((prev) => ({
        ...prev,
        balance: Math.max(0, Math.round(((prev.balance || 0) + delta) * 100) / 100),
      }));
    }
  }, []);

  const handleMutualSuccess = useCallback(() => {
    setUser((prev) => ({
      ...prev,
      mutual_count: Math.min(50, (prev.mutual_count || 0) + 1),
    }));
  }, []);

  const deductBalance = useCallback((amount: number) => {
    setUser((prev) => ({
      ...prev,
      balance: Math.max(0, Math.round(((prev.balance || 0) - amount) * 100) / 100),
    }));
  }, []);

  useEffect(() => {
    if (autoRefreshIntervalMs <= 0) return;
    const email = user?.email ? String(user.email).toLowerCase().trim() : "";
    if (!email) return;

    // Subscribe to the single consolidated jittered ETag /api/sync coordinator
    // instead of running an independent setInterval(/api/profile) poll.
    return subscribeAppSync(email, (snapshot, meta) => {
      if (meta.status !== 200 || !snapshot?.profile) return;
      const data = snapshot.profile;
      const liveClicks = Number(data.monetization_clicks) || 0;
      const rawMon = data.monetized as unknown;
      const dbMonetized =
        rawMon === true ||
        rawMon === 1 ||
        (typeof rawMon === "string" &&
          ["true", "yes", "1", "t"].includes(rawMon.trim().toLowerCase()));
      const hasCancelled = isCancelledMonetizationFlag(data.has_cancelled_monetization);
      const explicitlyDisabled = isExplicitlyDisabledMonetized(data.monetized);
      const isMonetized =
        !hasCancelled && !explicitlyDisabled && (dbMonetized || liveClicks >= 500);

      setUser((prev) => ({
        ...prev,
        ...data,
        lastUpdated: data.lastUpdated ?? prev.lastUpdated,
        monetization_clicks: liveClicks,
        mutual_count: Number(data.mutual_count) || prev.mutual_count || 0,
        monetized: explicitlyDisabled ? "no" : isMonetized,
        balance:
          typeof data.balance !== "undefined" && !isNaN(Number(data.balance))
            ? Number(data.balance)
            : prev.balance || 0,
      }));
    });
  }, [user?.email, autoRefreshIntervalMs]);

  return {
    user,
    setUser,
    showBalance,
    toggleShowBalance,
    refreshProfile,
    isRefreshing,
    handleEarnSuccess,
    handleMutualSuccess,
    deductBalance,
  };
}
