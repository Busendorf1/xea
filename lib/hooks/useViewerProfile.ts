import { useState, useCallback, useEffect } from "react";
import supabase from "@/lib/supabaseClient";
import {
  computeEffectiveMonetizationStatus,
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
  isMonetizedFlag,
} from "@/lib/utils/monetizationStatus";

export interface ViewerProfileState {
  email?: string | null;
  balance: number;
  monetization_clicks: number;
  mutual_count: number;
  mutuals: string[];
  monetized: boolean;
  has_cancelled_monetization?: boolean;
  monetization_disabled?: boolean;
  is_career?: boolean;
  is_affiliate?: boolean;
  affiliate_role?: string | null;
  suspended_until?: string | null;
  cooldown_until?: string | null;
  cooldown_type?: "pacing_15m" | "review_hours" | null;
  interest?: string[] | string | null;
  country?: string | null;
}

export interface InitialProfileInput {
  email?: string | null;
  balance?: number | string | null;
  monetization_clicks?: number | null;
  mutual_count?: number | null;
  mutuals?: string[] | null;
  monetized?: boolean | string | null;
  has_cancelled_monetization?: boolean | string | null;
  is_career?: boolean | null;
  is_affiliate?: boolean | null;
  affiliate_role?: string | null;
  monetized_until?: string | null;
  suspended_until?: string | null;
  cooldown_until?: string | null;
  cooldown_type?: "pacing_15m" | "review_hours" | null;
  interest?: string[] | string | null;
  country?: string | null;
}

export interface UserDatabaseRow {
  email?: string | null;
  balance?: number | string | null;
  monetization_clicks?: number | string | null;
  mutual_count?: number | string | null;
  monetized?: boolean | string | null;
  has_cancelled_monetization?: boolean | string | null;
  is_career?: boolean | null;
  is_affiliate?: boolean | null;
  affiliate_role?: string | null;
  suspended_until?: string | null;
  cooldown_until?: string | null;
  cooldown_type?: "pacing_15m" | "review_hours" | null;
  interest?: string[] | string | null;
  mutuals?: string[] | null;
}

export interface LiveBalanceSyncEventDetail {
  newBalance?: number;
  clicks?: number;
}

export interface MonetizationStatusChangedEventDetail {
  isMonetized?: boolean;
  hasCancelled?: boolean;
  clicksCount?: number;
  monetized?: boolean | string | null;
}

function resolveNextClicks(params: {
  prevClicks: number;
  prevMonetized: boolean;
  prevCancelled: boolean;
  serverClicks: number | null;
  serverMonetized: unknown;
  nextCancelled: boolean;
  nextDisabled: boolean;
}): number {
  const {
    prevClicks,
    prevMonetized,
    prevCancelled,
    serverClicks,
    serverMonetized,
    nextCancelled,
    nextDisabled,
  } = params;
  if (serverClicks === null || !Number.isFinite(serverClicks)) {
    return prevClicks;
  }
  const cleanServerClicks = Math.max(0, serverClicks);
  const isAuthoritativeReset =
    nextCancelled ||
    nextDisabled ||
    (prevMonetized &&
      serverMonetized !== undefined &&
      !isMonetizedFlag(serverMonetized) &&
      cleanServerClicks < prevClicks) ||
    (prevCancelled && !nextCancelled && cleanServerClicks < prevClicks) ||
    (cleanServerClicks === 0 && prevClicks > 0);

  return isAuthoritativeReset
    ? cleanServerClicks
    : Math.max(prevClicks, cleanServerClicks);
}

function buildStateFromInitialProfile(
  userEmail: string,
  initialProfile: InitialProfileInput
): ViewerProfileState {
  const clicks = Math.max(0, Number(initialProfile.monetization_clicks ?? 0) || 0);
  const explicitlyDisabled = isExplicitlyDisabledMonetized(initialProfile.monetized);
  const status = computeEffectiveMonetizationStatus({
    email: initialProfile.email ?? userEmail,
    monetized: explicitlyDisabled ? "no" : initialProfile.monetized,
    monetization_clicks: clicks,
    has_cancelled_monetization: initialProfile.has_cancelled_monetization,
    is_career: initialProfile.is_career,
    is_affiliate: initialProfile.is_affiliate,
    affiliate_role: initialProfile.affiliate_role,
  });

  return {
    email: initialProfile.email ?? userEmail,
    balance: parseFloat(String(initialProfile.balance ?? 0)) || 0,
    monetization_clicks: clicks,
    mutual_count: initialProfile.mutual_count ?? 0,
    mutuals: Array.isArray(initialProfile.mutuals) ? initialProfile.mutuals : [],
    monetized: status.isMonetized,
    has_cancelled_monetization: status.hasCancelled,
    monetization_disabled: explicitlyDisabled,
    is_career: Boolean(initialProfile.is_career),
    is_affiliate: Boolean(initialProfile.is_affiliate),
    affiliate_role: initialProfile.affiliate_role ?? null,
    suspended_until: initialProfile.suspended_until || null,
    cooldown_until: initialProfile.cooldown_until || null,
    cooldown_type: initialProfile.cooldown_type || null,
    interest: initialProfile.interest || null,
    country: initialProfile.country || null,
  };
}

export function useViewerProfile(userEmail: string, initialProfile?: InitialProfileInput) {
  const [viewerProfile, setViewerProfile] = useState<ViewerProfileState | null>(() => {
    if (initialProfile) {
      return buildStateFromInitialProfile(userEmail, initialProfile);
    }
    return null;
  });

  // Sync viewerProfile when initialProfile updates from parent DashboardClient
  useEffect(() => {
    if (!initialProfile) return;
    setViewerProfile((prev) => {
      if (!prev) {
        return buildStateFromInitialProfile(userEmail, initialProfile);
      }

      const nextHasCancelled =
        initialProfile.has_cancelled_monetization !== undefined
          ? isCancelledMonetizationFlag(initialProfile.has_cancelled_monetization)
          : Boolean(prev.has_cancelled_monetization);
      const rawMon =
        initialProfile.monetized !== undefined
          ? initialProfile.monetized
          : prev.monetization_disabled
          ? "no"
          : prev.monetized;
      const nextDisabled = isExplicitlyDisabledMonetized(rawMon);
      const initClicks =
        typeof initialProfile.monetization_clicks === "number" &&
        Number.isFinite(initialProfile.monetization_clicks)
          ? initialProfile.monetization_clicks
          : null;
      const nextClicks = resolveNextClicks({
        prevClicks: prev.monetization_clicks || 0,
        prevMonetized: prev.monetized,
        prevCancelled: Boolean(prev.has_cancelled_monetization),
        serverClicks: initClicks,
        serverMonetized: initialProfile.monetized,
        nextCancelled: nextHasCancelled,
        nextDisabled,
      });

      const nextCareer =
        initialProfile.is_career !== undefined
          ? Boolean(initialProfile.is_career)
          : prev.is_career;
      const nextAffiliate =
        initialProfile.is_affiliate !== undefined
          ? Boolean(initialProfile.is_affiliate)
          : prev.is_affiliate;
      const nextAffiliateRole =
        initialProfile.affiliate_role !== undefined
          ? initialProfile.affiliate_role
          : prev.affiliate_role;

      const status = computeEffectiveMonetizationStatus({
        email: initialProfile.email ?? prev.email ?? userEmail,
        monetized: nextDisabled ? "no" : rawMon,
        monetization_clicks: nextClicks,
        has_cancelled_monetization: nextHasCancelled,
        is_career: nextCareer,
        is_affiliate: nextAffiliate,
        affiliate_role: nextAffiliateRole,
      });

      const nextBalance =
        typeof initialProfile.balance !== "undefined" &&
        !isNaN(Number(initialProfile.balance))
          ? Number(initialProfile.balance)
          : prev.balance;

      const nextMutualCount =
        typeof initialProfile.mutual_count === "number"
          ? Math.max(prev.mutual_count, initialProfile.mutual_count)
          : prev.mutual_count;

      if (
        prev.monetized === status.isMonetized &&
        Boolean(prev.has_cancelled_monetization) === status.hasCancelled &&
        Boolean(prev.monetization_disabled) === nextDisabled &&
        prev.monetization_clicks === nextClicks &&
        prev.balance === nextBalance &&
        prev.mutual_count === nextMutualCount &&
        Boolean(prev.is_career) === Boolean(nextCareer) &&
        Boolean(prev.is_affiliate) === Boolean(nextAffiliate) &&
        (prev.affiliate_role ?? null) === (nextAffiliateRole ?? null)
      ) {
        return prev;
      }

      return {
        ...prev,
        email: initialProfile.email ?? prev.email ?? userEmail,
        balance: nextBalance,
        monetization_clicks: nextClicks,
        mutual_count: nextMutualCount,
        monetized: status.isMonetized,
        has_cancelled_monetization: status.hasCancelled,
        monetization_disabled: nextDisabled,
        is_career: Boolean(nextCareer),
        is_affiliate: Boolean(nextAffiliate),
        affiliate_role: nextAffiliateRole ?? null,
        suspended_until: initialProfile.suspended_until ?? prev.suspended_until ?? null,
        cooldown_until: initialProfile.cooldown_until ?? prev.cooldown_until ?? null,
        cooldown_type: initialProfile.cooldown_type ?? prev.cooldown_type ?? null,
      };
    });
  }, [
    userEmail,
    initialProfile,
    initialProfile?.email,
    initialProfile?.monetized,
    initialProfile?.has_cancelled_monetization,
    initialProfile?.monetization_clicks,
    initialProfile?.balance,
    initialProfile?.mutual_count,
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
        setViewerProfile((prev) => {
          const currentClicks = prev?.monetization_clicks ?? 0;
          const currentBalance = prev?.balance ?? 0;
          const currentMutualCount = prev?.mutual_count ?? 0;
          const nextHasCancelled = isCancelledMonetizationFlag(data.has_cancelled_monetization);
          const nextDisabled = isExplicitlyDisabledMonetized(data.monetized);
          const serverClicks =
            typeof data.monetization_clicks !== "undefined" && !isNaN(Number(data.monetization_clicks))
              ? Number(data.monetization_clicks)
              : null;
          const clicks = resolveNextClicks({
            prevClicks: currentClicks,
            prevMonetized: Boolean(prev?.monetized),
            prevCancelled: Boolean(prev?.has_cancelled_monetization),
            serverClicks,
            serverMonetized: data.monetized,
            nextCancelled: nextHasCancelled,
            nextDisabled,
          });
          const balance = typeof data.balance !== "undefined" && !isNaN(Number(data.balance))
            ? Math.max(currentBalance, Number(data.balance))
            : currentBalance;
          const mutualCount = Math.max(currentMutualCount, Number(data.mutual_count) || 0);
          const nextCareer = data.is_career !== undefined ? Boolean(data.is_career) : prev?.is_career;
          const nextAffiliate =
            data.is_affiliate !== undefined ? Boolean(data.is_affiliate) : prev?.is_affiliate;
          const nextAffiliateRole =
            data.affiliate_role !== undefined ? data.affiliate_role : prev?.affiliate_role;
          const status = computeEffectiveMonetizationStatus({
            email: data.email ?? prev?.email ?? userEmail,
            monetized: nextDisabled ? "no" : data.monetized,
            monetization_clicks: clicks,
            has_cancelled_monetization: nextHasCancelled,
            is_career: nextCareer,
            is_affiliate: nextAffiliate,
            affiliate_role: nextAffiliateRole,
          });

          return {
            email: data.email ?? prev?.email ?? userEmail,
            balance,
            monetization_clicks: clicks,
            mutual_count: mutualCount,
            mutuals: Array.isArray(data.mutuals) ? data.mutuals : (prev?.mutuals || []),
            monetized: status.isMonetized,
            has_cancelled_monetization: status.hasCancelled,
            monetization_disabled: nextDisabled,
            is_career: Boolean(nextCareer),
            is_affiliate: Boolean(nextAffiliate),
            affiliate_role: nextAffiliateRole ?? null,
            suspended_until: data.suspended_until || null,
            cooldown_until: data.cooldown_until || null,
            cooldown_type: data.cooldown_type || null,
            interest: data.interest || null,
            country: data.country || prev?.country || null,
          };
        });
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

  // Real-Time Cross-Device Synchronization (Laptop, TV, Live Screen, Phone)
  useEffect(() => {
    if (!userEmail) return;

    const emailLower = userEmail.toLowerCase().trim();
    const channelName = `realtime-viewer-balance-${emailLower}`;

    const channel = supabase
      .channel(channelName)
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "users",
          filter: `email=eq.${emailLower}`,
        },
        (payload) => {
          if (payload.new) {
            const newRow = payload.new as UserDatabaseRow;
            const newBalance = Number(newRow.balance);
            const newClicks = Number(newRow.monetization_clicks);
            const newMutualCount = Number(newRow.mutual_count);

            setViewerProfile((prev) => {
              if (!prev) return prev;
              const prevBalance = prev.balance;
              const updatedBalance = !isNaN(newBalance) ? newBalance : prevBalance;
              const nextHasCancelled =
                newRow.has_cancelled_monetization !== undefined
                  ? isCancelledMonetizationFlag(newRow.has_cancelled_monetization)
                  : Boolean(prev.has_cancelled_monetization);
              const rawMon =
                newRow.monetized !== undefined
                  ? newRow.monetized
                  : prev.monetization_disabled
                  ? "no"
                  : prev.monetized;
              const nextDisabled = isExplicitlyDisabledMonetized(rawMon);
              const updatedClicks = resolveNextClicks({
                prevClicks: prev.monetization_clicks,
                prevMonetized: prev.monetized,
                prevCancelled: Boolean(prev.has_cancelled_monetization),
                serverClicks: !isNaN(newClicks) ? newClicks : null,
                serverMonetized: newRow.monetized,
                nextCancelled: nextHasCancelled,
                nextDisabled,
              });
              const updatedMutualCount = !isNaN(newMutualCount) ? Math.max(prev.mutual_count, newMutualCount) : prev.mutual_count;
              const nextCareer = newRow.is_career !== undefined ? Boolean(newRow.is_career) : prev.is_career;
              const nextAffiliate =
                newRow.is_affiliate !== undefined ? Boolean(newRow.is_affiliate) : prev.is_affiliate;
              const nextAffiliateRole =
                newRow.affiliate_role !== undefined ? newRow.affiliate_role : prev.affiliate_role;
              const status = computeEffectiveMonetizationStatus({
                email: newRow.email ?? prev.email ?? userEmail,
                monetized: nextDisabled ? "no" : rawMon,
                monetization_clicks: updatedClicks,
                has_cancelled_monetization: nextHasCancelled,
                is_career: nextCareer,
                is_affiliate: nextAffiliate,
                affiliate_role: nextAffiliateRole,
              });

              // If balance increased from an external device, dispatch a visual live event
              if (typeof window !== "undefined" && updatedBalance > prevBalance) {
                window.dispatchEvent(
                  new CustomEvent("xea:live-balance-earned", {
                    detail: {
                      previousBalance: prevBalance,
                      newBalance: updatedBalance,
                      delta: Math.round((updatedBalance - prevBalance) * 100) / 100,
                    },
                  })
                );
              }

              return {
                ...prev,
                email: newRow.email ?? prev.email ?? userEmail,
                balance: updatedBalance,
                monetization_clicks: updatedClicks,
                mutual_count: updatedMutualCount,
                monetized: status.isMonetized,
                has_cancelled_monetization: status.hasCancelled,
                monetization_disabled: nextDisabled,
                is_career: Boolean(nextCareer),
                is_affiliate: Boolean(nextAffiliate),
                affiliate_role: nextAffiliateRole ?? null,
                suspended_until: newRow.suspended_until || prev.suspended_until,
              };
            });
          }
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [userEmail]);

  // Local event listener for cross-component and optimistic sync
  useEffect(() => {
    const handleLocalSync = (e: Event) => {
      const customEvent = e as CustomEvent<LiveBalanceSyncEventDetail>;
      const { newBalance, clicks } = customEvent.detail || {};
      if (typeof newBalance === "number" && !isNaN(newBalance)) {
        setViewerProfile((prev) => {
          if (!prev) return null;
          const isCancelled = Boolean(prev.has_cancelled_monetization);
          const isDisabled =
            Boolean(prev.monetization_disabled) || isExplicitlyDisabledMonetized(prev.monetized);
          const nextClicks =
            typeof clicks === "number" && Number.isFinite(clicks)
              ? isCancelled || isDisabled
                ? Math.max(0, clicks)
                : Math.max(prev.monetization_clicks, clicks)
              : prev.monetization_clicks;
          const status = computeEffectiveMonetizationStatus({
            email: prev.email ?? userEmail,
            monetized: isDisabled ? "no" : prev.monetized,
            monetization_clicks: nextClicks,
            has_cancelled_monetization: isCancelled,
            is_career: prev.is_career,
            is_affiliate: prev.is_affiliate,
            affiliate_role: prev.affiliate_role,
          });
          return {
            ...prev,
            balance: newBalance,
            monetization_clicks: nextClicks,
            monetized: status.isMonetized,
          };
        });
      }
    };

    const handleMonetizationStatusChanged = (e: Event) => {
      const detail = (e as CustomEvent<MonetizationStatusChangedEventDetail>).detail || {};
      setViewerProfile((prev) => {
        if (!prev) return null;
        const nextHasCancelled =
          detail.hasCancelled !== undefined
            ? isCancelledMonetizationFlag(detail.hasCancelled)
            : Boolean(prev.has_cancelled_monetization);
        const rawMon =
          detail.monetized !== undefined
            ? detail.monetized
            : prev.monetization_disabled
            ? "no"
            : typeof detail.isMonetized === "boolean"
            ? detail.isMonetized
            : prev.monetized;
        const nextDisabled = isExplicitlyDisabledMonetized(rawMon);
        const nextClicks =
          typeof detail.clicksCount === "number" && Number.isFinite(detail.clicksCount)
            ? Math.max(0, detail.clicksCount)
            : prev.monetization_clicks;
        const status = computeEffectiveMonetizationStatus({
          email: prev.email ?? userEmail,
          monetized: nextDisabled ? "no" : rawMon,
          monetization_clicks: nextClicks,
          has_cancelled_monetization: nextHasCancelled,
          is_career: prev.is_career,
          is_affiliate: prev.is_affiliate,
          affiliate_role: prev.affiliate_role,
        });
        const resolvedMonetized =
          nextHasCancelled || nextDisabled
            ? false
            : typeof detail.isMonetized === "boolean"
            ? detail.isMonetized || status.isExempt
            : status.isMonetized;

        return {
          ...prev,
          has_cancelled_monetization: nextHasCancelled,
          monetization_disabled: nextDisabled,
          monetization_clicks: nextClicks,
          monetized: resolvedMonetized,
        };
      });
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
      prev ? { ...prev, balance: Math.max(0, Math.round(((prev.balance || 0) + amountDelta) * 100) / 100) } : null
    );
  }, []);

  const incrementClicks = useCallback(
    (delta = 1) => {
      setViewerProfile((prev) => {
        if (!prev) return null;
        const nextClicks = Math.max(0, (prev.monetization_clicks || 0) + delta);
        const isDisabled =
          Boolean(prev.monetization_disabled) || isExplicitlyDisabledMonetized(prev.monetized);
        const status = computeEffectiveMonetizationStatus({
          email: prev.email ?? userEmail,
          monetized: isDisabled ? "no" : prev.monetized,
          monetization_clicks: nextClicks,
          has_cancelled_monetization: prev.has_cancelled_monetization,
          is_career: prev.is_career,
          is_affiliate: prev.is_affiliate,
          affiliate_role: prev.affiliate_role,
        });
        return {
          ...prev,
          monetization_clicks: nextClicks,
          monetized: status.isMonetized,
        };
      });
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
