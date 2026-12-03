import { useState, useCallback, useEffect } from "react";
import supabase from "@/lib/supabaseClient";

export interface ViewerProfileState {
  balance: number;
  monetization_clicks: number;
  mutual_count: number;
  mutuals: string[];
  monetized: boolean;
  suspended_until?: string | null;
  cooldown_until?: string | null;
  cooldown_type?: "pacing_15m" | "review_hours" | null;
  interest?: string[] | string | null;
  country?: string | null;
}

export interface InitialProfileInput {
  balance?: number | string | null;
  monetization_clicks?: number | null;
  mutual_count?: number | null;
  mutuals?: string[] | null;
  monetized?: boolean | string | null;
  monetized_until?: string | null;
  suspended_until?: string | null;
  cooldown_until?: string | null;
  cooldown_type?: "pacing_15m" | "review_hours" | null;
  interest?: string[] | string | null;
  country?: string | null;
}

export interface UserDatabaseRow {
  balance?: number | string | null;
  monetization_clicks?: number | string | null;
  mutual_count?: number | string | null;
  monetized?: boolean | string | null;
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

export function useViewerProfile(userEmail: string, initialProfile?: InitialProfileInput) {
  const [viewerProfile, setViewerProfile] = useState<ViewerProfileState | null>(() => {
    if (initialProfile) {
      const clicks = initialProfile.monetization_clicks ?? 0;
      return {
        balance: parseFloat(String(initialProfile.balance ?? 0)),
        monetization_clicks: clicks,
        mutual_count: initialProfile.mutual_count ?? 0,
        mutuals: Array.isArray(initialProfile.mutuals) ? initialProfile.mutuals : [],
        monetized:
          (initialProfile.monetized === "yes" ||
            initialProfile.monetized === "true" ||
            initialProfile.monetized === true ||
            clicks >= 500),
        suspended_until: initialProfile.suspended_until || null,
        cooldown_until: initialProfile.cooldown_until || null,
        cooldown_type: initialProfile.cooldown_type || null,
        interest: initialProfile.interest || null,
        country: initialProfile.country || null,
      };
    }
    return null;
  });

  const fetchViewerProfile = useCallback(async () => {
    try {
      const res = await fetch("/api/profile");
      if (res.ok) {
        const data = await res.json();
        setViewerProfile((prev) => {
          const currentClicks = prev?.monetization_clicks ?? 0;
          const currentBalance = prev?.balance ?? 0;
          const currentMutualCount = prev?.mutual_count ?? 0;
          const clicks = Math.max(currentClicks, Number(data.monetization_clicks) || 0);
          const balance = typeof data.balance !== "undefined" && !isNaN(Number(data.balance))
            ? Math.max(currentBalance, Number(data.balance))
            : currentBalance;
          const mutualCount = Math.max(currentMutualCount, Number(data.mutual_count) || 0);
          const isMonetized =
            data.monetized === "yes" || data.monetized === "true" || data.monetized === true || clicks >= 500;

          return {
            balance,
            monetization_clicks: clicks,
            mutual_count: mutualCount,
            mutuals: Array.isArray(data.mutuals) ? data.mutuals : (prev?.mutuals || []),
            monetized: isMonetized,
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
  }, []);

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
              const updatedClicks = !isNaN(newClicks) ? Math.max(prev.monetization_clicks, newClicks) : prev.monetization_clicks;
              const updatedMutualCount = !isNaN(newMutualCount) ? Math.max(prev.mutual_count, newMutualCount) : prev.mutual_count;
              const isMonetized =
                newRow.monetized === "yes" ||
                newRow.monetized === "true" ||
                newRow.monetized === true ||
                updatedClicks >= 500;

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
                balance: updatedBalance,
                monetization_clicks: updatedClicks,
                mutual_count: updatedMutualCount,
                monetized: isMonetized,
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
        setViewerProfile((prev) =>
          prev
            ? {
                ...prev,
                balance: newBalance,
                monetization_clicks: typeof clicks === "number" ? Math.max(prev.monetization_clicks, clicks) : prev.monetization_clicks,
                monetized: (typeof clicks === "number" && clicks >= 500) || prev.monetized,
              }
            : null
        );
      }
    };

    window.addEventListener("xea:live-balance-sync", handleLocalSync);
    return () => {
      window.removeEventListener("xea:live-balance-sync", handleLocalSync);
    };
  }, []);

  const updateBalance = useCallback((amountDelta: number) => {
    setViewerProfile((prev) =>
      prev ? { ...prev, balance: Math.max(0, Math.round(((prev.balance || 0) + amountDelta) * 100) / 100) } : null
    );
  }, []);

  const incrementClicks = useCallback((delta = 1) => {
    setViewerProfile((prev) => {
      if (!prev) return null;
      const nextClicks = (prev.monetization_clicks || 0) + delta;
      const isNowMonetized = nextClicks >= 500 ? true : prev.monetized;
      return {
        ...prev,
        monetization_clicks: nextClicks,
        monetized: isNowMonetized,
      };
    });
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("xea:click-increment", { detail: { delta } }));
    }
  }, []);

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
