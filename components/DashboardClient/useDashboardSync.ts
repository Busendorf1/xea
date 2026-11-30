"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import supabase from "@/lib/utils/db";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import type { UserProfile } from "./types";

const DASHBOARD_LIVE_POLL_MS = 25_000;

/**
 * Manages live profile, balance, monetization cache, and notification synchronization
 * for DashboardClient using ETag/304 conditional polling (25s visible, 0s hidden),
 * visibilitychange/focus immediate refetch, custom wallet/notification events, and
 * lightweight broadcast notifications (ZERO Supabase WAL postgres_changes).
 */
export function useDashboardSync(initialUser: UserProfile, email: string) {
  const [user, setUser] = useState<UserProfile>(initialUser);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [showEarnFeedback, setShowEarnFeedback] = useState(false);
  const [showMutualFeedback, setShowMutualFeedback] = useState(false);

  const earnTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mutualTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notificationsEtagRef = useRef<string | null>(null);

  useEffect(() => {
    setUser(initialUser);
  }, [initialUser]);

  useEffect(() => {
    return () => {
      if (earnTimerRef.current) clearTimeout(earnTimerRef.current);
      if (mutualTimerRef.current) clearTimeout(mutualTimerRef.current);
    };
  }, []);

  const triggerEarnFeedback = useCallback(() => {
    setShowEarnFeedback(true);
    if (earnTimerRef.current) clearTimeout(earnTimerRef.current);
    earnTimerRef.current = setTimeout(() => setShowEarnFeedback(false), 2500);
  }, []);

  const triggerMutualFeedback = useCallback(() => {
    setShowMutualFeedback(true);
    if (mutualTimerRef.current) clearTimeout(mutualTimerRef.current);
    mutualTimerRef.current = setTimeout(() => setShowMutualFeedback(false), 2500);
  }, []);

  const refreshProfileQuietly = useCallback(async () => {
    try {
      const pRes = await fetch("/api/profile");
      if (pRes.ok) {
        const data = await pRes.json();
        const liveClicks = data.monetization_clicks ?? 0;
        const isMonetized = data.monetized;
        if (data && !data.error && data.email) {
          setUser((prev) => ({
            ...data,
            monetization_clicks: Math.max(prev.monetization_clicks || 0, liveClicks),
            mutual_count: Math.max(prev.mutual_count || 0, Number(data.mutual_count) || 0),
            monetized: isMonetized ?? prev.monetized,
            balance:
              typeof data.balance !== "undefined" && Number.isFinite(Number(data.balance))
                ? Number(data.balance)
                : prev.balance || 0,
          }));
        }
      }
    } catch {
      // Quiet background error catch
    }
  }, []);

  const fetchNotifications = useCallback(
    async (forceBypassEtag = false) => {
      if (!email) return;
      try {
        const headers: HeadersInit = {};
        if (!forceBypassEtag && notificationsEtagRef.current) {
          headers["If-None-Match"] = notificationsEtagRef.current;
        }
        const res = await fetch("/api/notifications", { headers });
        if (res.status === 304) {
          return;
        }
        if (res.ok) {
          const nextEtag = res.headers.get("etag");
          if (nextEtag) {
            notificationsEtagRef.current = nextEtag;
          }
          const data = await res.json();
          const rawList = Array.isArray(data) ? data : [];
          const seen = new Set<string>();
          const unique = rawList.filter((n: any) => {
            if (!n || !n.id) return false;
            const k = `${n.id}:::${(n.title || "").trim().toLowerCase()}:::${(n.message || "").trim().toLowerCase()}`;
            if (seen.has(k)) return false;
            seen.add(k);
            return true;
          });
          setNotifications(unique);
        }
      } catch (e) {
        console.error("Failed to fetch notifications:", e);
      }
    },
    [email]
  );

  const handleEarnSuccess = useCallback(
    (earnedAmount?: number, newBalance?: number, newClicks?: number) => {
      if (typeof newBalance === "number" && !isNaN(newBalance)) {
        setUser((prev) => {
          const updatedClicks =
            typeof newClicks === "number"
              ? Math.max(prev.monetization_clicks || 0, newClicks)
              : prev.monetization_clicks || 0;
          const isExempt = isExemptFromBarriersAndInactivity(prev.email, prev);
          const tierDetails = computeAtwTierDetails(updatedClicks, prev.atw_tier, isExempt);
          return {
            ...prev,
            balance: newBalance,
            monetization_clicks: updatedClicks,
            atw_tier: tierDetails.tierCode,
            monetized: isExempt || (typeof newClicks === "number" && newClicks >= 500) || prev.monetized,
          };
        });
        return;
      }

      const delta = typeof earnedAmount === "number" ? earnedAmount : 15;
      if (delta !== 0) {
        setUser((prev) => ({
          ...prev,
          balance: Math.max(0, Math.round(((prev.balance || 0) + delta) * 100) / 100),
        }));
        if (delta > 0) {
          triggerEarnFeedback();
        }
      }
    },
    [triggerEarnFeedback]
  );

  const handleMutualSuccess = useCallback(() => {
    setUser((prev) => ({
      ...prev,
      mutual_count: Math.min(50, (prev.mutual_count || 0) + 1),
    }));
    triggerMutualFeedback();
  }, [triggerMutualFeedback]);

  // Initial fetch + visibility-gated 25s conditional ETag polling (stopped when hidden)
  useEffect(() => {
    fetchNotifications();

    const initialQuietTimeout = setTimeout(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      refreshProfileQuietly();
    }, 3000);

    let interval: ReturnType<typeof setInterval> | null = null;
    const startPolling = () => {
      if (interval) clearInterval(interval);
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      interval = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        fetchNotifications();
        refreshProfileQuietly();
      }, DASHBOARD_LIVE_POLL_MS);
    };

    startPolling();

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        fetchNotifications();
        refreshProfileQuietly();
        startPolling();
      } else if (interval) {
        clearInterval(interval);
        interval = null;
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      clearTimeout(initialQuietTimeout);
      if (interval) clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [fetchNotifications, refreshProfileQuietly]);

  // Synchronize monetization status to client storage so /monetize opens instantly with 0ms flicker
  useEffect(() => {
    if (typeof window !== "undefined" && user?.email) {
      try {
        const clicks = Number(user.monetization_clicks ?? 0);
        const isExempt = isExemptFromBarriersAndInactivity(user.email, user);
        const tierDetails = computeAtwTierDetails(clicks, user.atw_tier, isExempt);
        const rawMon = user.monetized as unknown;
        const dbMonetized =
          rawMon === true ||
          rawMon === 1 ||
          (typeof rawMon === "string" &&
            ["true", "yes", "1", "t"].includes(rawMon.trim().toLowerCase()));
        const hasCancelled = Boolean(user.has_cancelled_monetization);
        const isMon = Boolean(!hasCancelled && (isExempt || dbMonetized || clicks >= 500));
        const cachePayload = JSON.stringify({
          email: user.email.toLowerCase(),
          isMonetized: isMon,
          hasCancelled,
          clicksCount: clicks,
          clicksRemaining: tierDetails.clicksRemaining,
          atwTier: tierDetails.tierCode,
          daysInactive: 0,
        });
        localStorage.setItem("paayh_monetize_cache_v2", cachePayload);
        sessionStorage.setItem("paayh_monetize_cache_v2", cachePayload);
      } catch {}
    }
  }, [user.monetized, user.has_cancelled_monetization, user.monetization_clicks, user.atw_tier, user.email]);

  // Lightweight per-user broadcast channel only (ZERO Postgres WAL postgres_changes)
  useEffect(() => {
    if (!email) return;

    const emailLower = email.toLowerCase().trim();
    const userBroadcastTopic = `realtime:user:${emailLower.replace(/[^a-zA-Z0-9]/g, "_")}`;
    const notifChannel = supabase
      .channel(userBroadcastTopic)
      .on("broadcast", { event: "notification" }, (msg: any) => {
        const incoming = msg?.payload;
        if (incoming && (incoming.title || incoming.message)) {
          setNotifications((prev) => {
            const incomingId = String(incoming.id || `rt_${Date.now()}`);
            if (prev.some((n) => String(n.id) === incomingId)) return prev;
            return [
              {
                id: incomingId,
                user_email: emailLower,
                title: incoming.title || "Notification",
                message: incoming.message || "",
                read: false,
                created_at: incoming.created_at || new Date().toISOString(),
                is_global: false,
              },
              ...prev,
            ];
          });
        }
        fetchNotifications(true);
      })
      .subscribe();

    return () => {
      supabase.removeChannel(notifChannel);
    };
  }, [email, fetchNotifications]);

  // Window focus & live balance / notification custom events
  useEffect(() => {
    const onFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      refreshProfileQuietly();
      fetchNotifications();
    };

    const handleClickIncrement = (e: Event) => {
      const customEvent = e as CustomEvent;
      const totalClicks = customEvent.detail?.totalClicks;
      const delta = customEvent.detail?.delta || 1;
      setUser((prev) => {
        const current = prev.monetization_clicks || 0;
        const nextClicks =
          typeof totalClicks === "number" ? Math.max(current, totalClicks) : current + delta;
        const isExempt = isExemptFromBarriersAndInactivity(prev.email, prev);
        const tierDetails = computeAtwTierDetails(nextClicks, prev.atw_tier, isExempt);
        const nextMonetized = isExempt || nextClicks >= 500 ? true : prev.monetized;
        return {
          ...prev,
          monetization_clicks: nextClicks,
          atw_tier: tierDetails.tierCode,
          monetized: nextMonetized,
        };
      });
    };

    const handleLiveBalanceSync = (e: Event) => {
      const customEvent = e as CustomEvent;
      const { newBalance, delta, clicks, earnedAmount } = customEvent.detail || {};
      setUser((prev) => {
        let updatedBal = prev.balance;
        if (typeof newBalance === "number" && !isNaN(newBalance)) {
          updatedBal = newBalance;
        } else if (typeof delta === "number" && !isNaN(delta)) {
          updatedBal = Math.max(0, Math.round(((prev.balance || 0) + delta) * 100) / 100);
        } else if (typeof earnedAmount === "number" && !isNaN(earnedAmount)) {
          updatedBal = Math.max(0, Math.round(((prev.balance || 0) + earnedAmount) * 100) / 100);
        }
        const updatedClicks =
          typeof clicks === "number"
            ? Math.max(prev.monetization_clicks || 0, clicks)
            : prev.monetization_clicks || 0;
        const isExempt = isExemptFromBarriersAndInactivity(prev.email, prev);
        const tierDetails = computeAtwTierDetails(updatedClicks, prev.atw_tier, isExempt);
        const updatedMonetized =
          isExempt || (typeof clicks === "number" && clicks >= 500) || prev.monetized;
        return {
          ...prev,
          balance: updatedBal,
          monetization_clicks: updatedClicks,
          atw_tier: tierDetails.tierCode,
          monetized: updatedMonetized,
        };
      });
      triggerEarnFeedback();
    };

    const handleNotificationsRefresh = () => {
      fetchNotifications(true);
    };

    const handleWalletUpdated = (e: Event) => {
      const detail = (e as CustomEvent)?.detail;
      if (typeof detail?.newBalance === "number" && Number.isFinite(detail.newBalance)) {
        setUser((prev) => ({
          ...prev,
          balance: detail.newBalance,
          ...(typeof detail?.newWithdrawal === "number" ? { withdrawal: detail.newWithdrawal } : {}),
        }));
      }
      refreshProfileQuietly();
      fetchNotifications(true);
    };

    window.addEventListener("focus", onFocus);
    window.addEventListener("xea:click-increment", handleClickIncrement);
    window.addEventListener("xea:live-balance-sync", handleLiveBalanceSync);
    window.addEventListener("xea:live-balance-earned", handleLiveBalanceSync);
    window.addEventListener("xea:notifications-refresh", handleNotificationsRefresh);
    window.addEventListener("xea:notifications-updated", handleNotificationsRefresh);
    window.addEventListener("xea:wallet-updated", handleWalletUpdated);
    window.addEventListener("paayh:payment_verified", handleWalletUpdated);
    window.addEventListener("paayh:transfer_completed", handleWalletUpdated);
    window.addEventListener("paayh:balance_updated", handleWalletUpdated);

    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("xea:click-increment", handleClickIncrement);
      window.removeEventListener("xea:live-balance-sync", handleLiveBalanceSync);
      window.removeEventListener("xea:live-balance-earned", handleLiveBalanceSync);
      window.removeEventListener("xea:notifications-refresh", handleNotificationsRefresh);
      window.removeEventListener("xea:notifications-updated", handleNotificationsRefresh);
      window.removeEventListener("xea:wallet-updated", handleWalletUpdated);
      window.removeEventListener("paayh:payment_verified", handleWalletUpdated);
      window.removeEventListener("paayh:transfer_completed", handleWalletUpdated);
      window.removeEventListener("paayh:balance_updated", handleWalletUpdated);
    };
  }, [email, fetchNotifications, refreshProfileQuietly, triggerEarnFeedback]);

  const handleMarkAsRead = useCallback(async (id: string) => {
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ notificationId: id }),
      });
      if (res.ok) {
        notificationsEtagRef.current = null;
        setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, read: true } : n)));
      }
    } catch (e) {
      console.error(e);
    }
  }, []);

  const handleMarkAllAsRead = useCallback(async () => {
    try {
      const res = await fetch("/api/notifications", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ all: true }),
      });
      if (res.ok) {
        notificationsEtagRef.current = null;
        setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
      }
    } catch (e) {
      console.error(e);
    }
  }, []);

  const handleDeleteSelectedNotifs = useCallback(async (ids: string[]) => {
    const res = await fetch("/api/notifications", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ notificationIds: ids }),
    });
    if (res.ok) {
      notificationsEtagRef.current = null;
      setNotifications((prev) => prev.filter((n) => !ids.includes(n.id)));
    }
  }, []);

  const handleDeleteAllNotifs = useCallback(async () => {
    const res = await fetch("/api/notifications", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ all: true }),
    });
    if (res.ok) {
      notificationsEtagRef.current = null;
      setNotifications([]);
    }
  }, []);

  return {
    user,
    setUser,
    notifications,
    showEarnFeedback,
    showMutualFeedback,
    refreshProfileQuietly,
    fetchNotifications,
    handleEarnSuccess,
    handleMutualSuccess,
    handleMarkAsRead,
    handleMarkAllAsRead,
    handleDeleteSelectedNotifs,
    handleDeleteAllNotifs,
  };
}
