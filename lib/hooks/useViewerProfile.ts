import { useState, useCallback, useEffect, useRef } from "react";
import { subscribeUserBroadcast } from "@/lib/realtime/userBroadcastHub";
import { subscribeAppSync } from "@/lib/sync/clientSyncCoordinator";
import type {
  InitialProfileInput,
  LiveBalanceSyncEventDetail,
  MonetizationStatusChangedEventDetail,
  UserDatabaseRow,
  ViewerProfileState,
} from "./viewerProfile/types";
import {
  applyIncrementClicksToState,
  applyLocalBalanceSyncToState,
  applyMonetizationStatusChangedToState,
  applyRealtimeUserRowUpdate,
  buildStateFromInitialProfile,
  mergeFetchedProfileIntoState,
  mergeInitialProfileIntoState,
} from "./viewerProfile/profileStateReducers";

export type {
  ViewerProfileState,
  InitialProfileInput,
  UserDatabaseRow,
  LiveBalanceSyncEventDetail,
  MonetizationStatusChangedEventDetail,
};

export function useViewerProfile(userEmail: string, initialProfile?: InitialProfileInput) {
  const [viewerProfile, setViewerProfile] = useState<ViewerProfileState | null>(() => {
    if (initialProfile) {
      return buildStateFromInitialProfile(userEmail, initialProfile);
    }
    return null;
  });
  const lastCommittedBalanceRef = useRef<number | null>(
    initialProfile ? parseFloat(String(initialProfile.balance ?? 0)) || 0 : null
  );
  const externalBalanceIncreasedRef = useRef(false);

  // Dispatch live-balance-earned strictly after commit (never inside a React state updater).
  useEffect(() => {
    const nextBalance = viewerProfile?.balance;
    if (typeof nextBalance !== "number" || !Number.isFinite(nextBalance)) return;
    const prevBalance = lastCommittedBalanceRef.current;
    lastCommittedBalanceRef.current = nextBalance;
    if (
      externalBalanceIncreasedRef.current &&
      prevBalance !== null &&
      Number.isFinite(prevBalance) &&
      nextBalance > prevBalance &&
      typeof window !== "undefined"
    ) {
      window.dispatchEvent(
        new CustomEvent("xea:live-balance-earned", {
          detail: {
            previousBalance: prevBalance,
            newBalance: nextBalance,
            delta: Math.round((nextBalance - prevBalance) * 100) / 100,
          },
        })
      );
    }
    externalBalanceIncreasedRef.current = false;
  }, [viewerProfile?.balance]);

  // Sync viewerProfile when initialProfile updates from parent DashboardClient
  useEffect(() => {
    if (!initialProfile) return;
    setViewerProfile((prev) => mergeInitialProfileIntoState(prev, userEmail, initialProfile));
  }, [
    userEmail,
    initialProfile,
    initialProfile?.email,
    initialProfile?.monetized,
    initialProfile?.has_cancelled_monetization,
    initialProfile?.monetization_clicks,
    initialProfile?.balance,
    initialProfile?.mutual_count,
    initialProfile?.mutuals,
    initialProfile?.is_career,
    initialProfile?.is_affiliate,
    initialProfile?.affiliate_role,
    initialProfile?.suspended_until,
    initialProfile?.cooldown_until,
    initialProfile?.cooldown_type,
  ]);

  const fetchViewerProfile = useCallback(async () => {
    try {
      const res = await fetch("/api/profile");
      if (res.ok) {
        const data = await res.json();
        setViewerProfile((prev) => mergeFetchedProfileIntoState(prev, userEmail, data));
      }
    } catch (e) {
      console.error("❌ useViewerProfile error:", e);
    }
  }, [userEmail]);

  useEffect(() => {
    if (userEmail && !viewerProfile) {
      fetchViewerProfile();
    }
  }, [userEmail, viewerProfile, fetchViewerProfile]);

  // Real-Time Cross-Device Synchronization via shared ref-counted "broadcast" channel +
  // consolidated /api/sync coordinator (ZERO Supabase WAL postgres_changes).
  useEffect(() => {
    if (!userEmail) return;

    const emailLower = userEmail.toLowerCase().trim();
    const handleBroadcastUpdate = (msg: { payload?: unknown }) => {
      const payload = msg?.payload;
      if (payload && typeof payload === "object") {
        const incomingBal = Number((payload as UserDatabaseRow).balance);
        const committedBal = lastCommittedBalanceRef.current;
        if (
          Number.isFinite(incomingBal) &&
          committedBal !== null &&
          Number.isFinite(committedBal) &&
          incomingBal > committedBal
        ) {
          externalBalanceIncreasedRef.current = true;
        }
        setViewerProfile((prev) =>
          applyRealtimeUserRowUpdate(prev, userEmail, payload as UserDatabaseRow)
        );
      }
    };

    const unsubBalance = subscribeUserBroadcast(emailLower, "balance_update", handleBroadcastUpdate);
    const unsubProfile = subscribeUserBroadcast(emailLower, "profile_update", handleBroadcastUpdate);
    const unsubscribeSync = subscribeAppSync(emailLower, (snapshot, meta) => {
      if (meta.status !== 200 || !snapshot?.profile) return;
      const incomingBal = Number((snapshot.profile as UserDatabaseRow).balance);
      const committedBal = lastCommittedBalanceRef.current;
      if (
        Number.isFinite(incomingBal) &&
        committedBal !== null &&
        Number.isFinite(committedBal) &&
        incomingBal > committedBal
      ) {
        externalBalanceIncreasedRef.current = true;
      }
      setViewerProfile((prev) =>
        applyRealtimeUserRowUpdate(prev, userEmail, snapshot.profile as UserDatabaseRow)
      );
    });

    return () => {
      unsubBalance();
      unsubProfile();
      unsubscribeSync();
    };
  }, [userEmail]);

  // Local event listener for cross-component and optimistic sync
  useEffect(() => {
    const handleLocalSync = (e: Event) => {
      const customEvent = e as CustomEvent<LiveBalanceSyncEventDetail>;
      const { newBalance, clicks } = customEvent.detail || {};
      if (typeof newBalance === "number" && !isNaN(newBalance)) {
        setViewerProfile((prev) =>
          applyLocalBalanceSyncToState(prev, userEmail, newBalance, clicks)
        );
      }
    };

    const handleMonetizationStatusChanged = (e: Event) => {
      const detail = (e as CustomEvent<MonetizationStatusChangedEventDetail>).detail || {};
      setViewerProfile((prev) =>
        applyMonetizationStatusChangedToState(prev, userEmail, detail)
      );
    };

    window.addEventListener("xea:live-balance-sync", handleLocalSync);
    window.addEventListener("xea:monetization-status-changed", handleMonetizationStatusChanged);
    return () => {
      window.removeEventListener("xea:live-balance-sync", handleLocalSync);
      window.removeEventListener("xea:monetization-status-changed", handleMonetizationStatusChanged);
    };
  }, [userEmail]);

  const updateBalance = useCallback((amountDelta: number) => {
    setViewerProfile((prev) =>
      prev
        ? {
            ...prev,
            balance: Math.max(0, Math.round(((prev.balance || 0) + amountDelta) * 100) / 100),
          }
        : null
    );
  }, []);

  const incrementClicks = useCallback(
    (delta = 1) => {
      setViewerProfile((prev) => applyIncrementClicksToState(prev, userEmail, delta));
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("xea:click-increment", { detail: { delta } }));
      }
    },
    [userEmail]
  );

  const addMutual = useCallback((targetEmail: string) => {
    setViewerProfile((prev) => {
      if (!prev) return null;
      const current = prev.mutuals || [];
      if (!current.map((m) => m.toLowerCase()).includes(targetEmail.toLowerCase())) {
        const updated = [...current, targetEmail];
        return { ...prev, mutuals: updated, mutual_count: updated.length };
      }
      return prev;
    });
  }, []);

  const suspendAccount = useCallback((hours = 2) => {
    setViewerProfile((prev) =>
      prev
        ? {
            ...prev,
            suspended_until: new Date(Date.now() + hours * 60 * 60 * 1000).toISOString(),
          }
        : null
    );
  }, []);

  return {
    viewerProfile,
    setViewerProfile,
    fetchViewerProfile,
    updateBalance,
    incrementClicks,
    addMutual,
    suspendAccount,
  };
}
