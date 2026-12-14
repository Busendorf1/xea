"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import supabase from "@/lib/utils/db";
import { computeAtwTierDetails } from "@/lib/attentionTierEngine";
import {
  computeEffectiveMonetizationStatus,
  isCancelledMonetizationFlag,
  isExplicitlyDisabledMonetized,
  isMonetizedFlag,
} from "@/lib/utils/monetizationStatus";
import {
  getNextBookmarkPollDelayMs,
  refreshBookmarkSummaryShared,
  useBookmarkSummary,
} from "@/lib/hooks/useBookmarks";
import type { UserProfile } from "./types";

const DASHBOARD_LIVE_POLL_MS = 25_000;
const BOOKMARK_SUMMARY_POLL_MS = 60_000;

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
  const { unreadCount: bookmarkUnreadCount, totalBookmarks: bookmarkTotalCount } = useBookmarkSummary();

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
        const liveClicks = Number(data.monetization_clicks ?? 0);
        if (data && !data.error && data.email) {
          setUser((prev) => {
            const prevClicks = Number(prev.monetization_clicks || 0);
            const nextCancelled = isCancelledMonetizationFlag(data.has_cancelled_monetization);
            const nextDisabled = isExplicitlyDisabledMonetized(data.monetized);
            const prevCancelled = isCancelledMonetizationFlag(prev.has_cancelled_monetization);
            const prevStatus = computeEffectiveMonetizationStatus({
              email: prev.email,
              monetized: prev.monetized,
              monetization_clicks: prevClicks,
              has_cancelled_monetization: prev.has_cancelled_monetization,
              is_career: prev.is_career,
              is_affiliate: prev.is_affiliate,
              affiliate_role: prev.affiliate_role,
            });
            const isAuthoritativeReset =
              nextCancelled ||
              nextDisabled ||
              (prevStatus.isMonetized &&
                data.monetized !== undefined &&
                !isMonetizedFlag(data.monetized) &&
                liveClicks < prevClicks) ||
              (prevCancelled && !nextCancelled && liveClicks < prevClicks) ||
              (liveClicks === 0 && prevClicks > 0);
            const resolvedClicks = isAuthoritativeReset
              ? Math.max(0, liveClicks)
              : Math.max(prevClicks, liveClicks);
            const nextStatus = computeEffectiveMonetizationStatus({
              email: data.email || prev.email,
              monetized: data.monetized ?? prev.monetized,
              monetization_clicks: resolvedClicks,
              has_cancelled_monetization: nextCancelled,
              is_career: data.is_career ?? prev.is_career,
              is_affiliate: data.is_affiliate ?? prev.is_affiliate,
              affiliate_role:
                data.affiliate_role !== undefined ? data.affiliate_role : prev.affiliate_role,
            });
            return {
              ...prev,
              ...data,
              has_cancelled_monetization: nextCancelled,
              monetization_clicks: resolvedClicks,
              mutual_count: Math.max(prev.mutual_count || 0, Number(data.mutual_count) || 0),
              monetized: nextDisabled ? "no" : nextStatus.isMonetized,
              balance:
                typeof data.balance !== "undefined" && Number.isFinite(Number(data.balance))
                  ? Number(data.balance)
                  : prev.balance || 0,
            };
          });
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
          const isCancelled = isCancelledMonetizationFlag(prev.has_cancelled_monetization);
          const isDisabled = isExplicitlyDisabledMonetized(prev.monetized);
          const updatedClicks =
            typeof newClicks === "number"
              ? isCancelled || isDisabled
                ? Math.max(0, newClicks)
                : Math.max(prev.monetization_clicks || 0, newClicks)
              : prev.monetization_clicks || 0;
          const status = computeEffectiveMonetizationStatus({
            email: prev.email,
            monetized: prev.monetized,
            monetization_clicks: updatedClicks,
            has_cancelled_monetization: prev.has_cancelled_monetization,
            is_career: prev.is_career,
            is_affiliate: prev.is_affiliate,
            affiliate_role: prev.affiliate_role,
          });
          const tierDetails = computeAtwTierDetails(updatedClicks, prev.atw_tier, status.isExempt);
          return {
            ...prev,
            balance: newBalance,
            monetization_clicks: updatedClicks,
            atw_tier: tierDetails.tierCode,
            monetized: isDisabled ? "no" : status.isMonetized,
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
  // plus decoupled 60s+jitter visibility-gated bookmark summary polling with backoff awareness
  useEffect(() => {
    fetchNotifications();

    const initialQuietTimeout = setTimeout(() => {
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      refreshProfileQuietly();
    }, 3000);

    let interval: ReturnType<typeof setInterval> | null = null;
    let bookmarkPollTimer: ReturnType<typeof setTimeout> | null = null;
    let isDisposed = false;

    const startPolling = () => {
      if (interval) clearInterval(interval);
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      interval = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        fetchNotifications();
        refreshProfileQuietly();
      }, DASHBOARD_LIVE_POLL_MS);
    };

    const scheduleNextBookmarkPoll = () => {
      if (isDisposed) return;
      if (bookmarkPollTimer) {
        clearTimeout(bookmarkPollTimer);
        bookmarkPollTimer = null;
      }
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
      const jitterMs = Math.floor(Math.random() * 15_000);
      const backoffMs = getNextBookmarkPollDelayMs();
      const delayMs = Math.max(BOOKMARK_SUMMARY_POLL_MS + jitterMs, backoffMs);
      bookmarkPollTimer = setTimeout(async () => {
        if (isDisposed) return;
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        await refreshBookmarkSummaryShared(getNextBookmarkPollDelayMs() <= 0);
        scheduleNextBookmarkPoll();
      }, delayMs);
    };

    startPolling();
    scheduleNextBookmarkPoll();

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        fetchNotifications();
        refreshProfileQuietly();
        void refreshBookmarkSummaryShared(getNextBookmarkPollDelayMs() <= 0);
        startPolling();
        scheduleNextBookmarkPoll();
      } else {
        if (interval) {
          clearInterval(interval);
          interval = null;
        }
        if (bookmarkPollTimer) {
          clearTimeout(bookmarkPollTimer);
          bookmarkPollTimer = null;
        }
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      isDisposed = true;
      clearTimeout(initialQuietTimeout);
      if (interval) clearInterval(interval);
      if (bookmarkPollTimer) clearTimeout(bookmarkPollTimer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [fetchNotifications, refreshProfileQuietly]);

  // Synchronize monetization status to client storage so /monetize opens instantly with 0ms flicker
  useEffect(() => {
    if (typeof window !== "undefined" && user?.email) {
      try {
        const clicks = Number(user.monetization_clicks ?? 0);
        const status = computeEffectiveMonetizationStatus({
          email: user.email,
          monetized: user.monetized,
          monetization_clicks: clicks,
          has_cancelled_monetization: user.has_cancelled_monetization,
          is_career: user.is_career,
          is_affiliate: user.is_affiliate,
          affiliate_role: user.affiliate_role,
        });
        const tierDetails = computeAtwTierDetails(clicks, user.atw_tier, status.isExempt);
        const hasCancelled = status.hasCancelled;
        const isMon = status.isMonetized;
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
  }, [user.monetized, user.has_cancelled_monetization, user.monetization_clicks, user.atw_tier, user.email, user.is_career, user.is_affiliate, user.affiliate_role]);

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
          typeof totalClicks === "number" ? Math.max(current, totalClicks) : Math.max(0, current + delta);
        const status = computeEffectiveMonetizationStatus({
          email: prev.email,
          monetized: prev.monetized,
          monetization_clicks: nextClicks,
          has_cancelled_monetization: prev.has_cancelled_monetization,
          is_career: prev.is_career,
          is_affiliate: prev.is_affiliate,
          affiliate_role: prev.affiliate_role,
        });
        const tierDetails = computeAtwTierDetails(nextClicks, prev.atw_tier, status.isExempt);
        const nextMonetized = isExplicitlyDisabledMonetized(prev.monetized)
          ? "no"
          : status.isMonetized;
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
        const isCancelled = isCancelledMonetizationFlag(prev.has_cancelled_monetization);
        const isDisabled = isExplicitlyDisabledMonetized(prev.monetized);
        const updatedClicks =
          typeof clicks === "number"
            ? isCancelled || isDisabled
              ? Math.max(0, clicks)
              : Math.max(prev.monetization_clicks || 0, clicks)
            : prev.monetization_clicks || 0;
        const status = computeEffectiveMonetizationStatus({
          email: prev.email,
          monetized: prev.monetized,
          monetization_clicks: updatedClicks,
          has_cancelled_monetization: prev.has_cancelled_monetization,
          is_career: prev.is_career,
          is_affiliate: prev.is_affiliate,
          affiliate_role: prev.affiliate_role,
        });
        const tierDetails = computeAtwTierDetails(updatedClicks, prev.atw_tier, status.isExempt);
        const updatedMonetized = isDisabled ? "no" : status.isMonetized;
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

    const handleMonetizationStatusChanged = (e: Event) => {
      const detail = (e as CustomEvent)?.detail || {};
      setUser((prev) => {
        const nextHasCancelled =
          detail.hasCancelled !== undefined
            ? isCancelledMonetizationFlag(detail.hasCancelled)
            : isCancelledMonetizationFlag(prev.has_cancelled_monetization);
        const rawMon =
          detail.monetized !== undefined
            ? detail.monetized
            : typeof detail.isMonetized === "boolean"
            ? detail.isMonetized
            : prev.monetized;
        const isDisabled = isExplicitlyDisabledMonetized(rawMon);
        const nextClicks =
          typeof detail.clicksCount === "number" && Number.isFinite(detail.clicksCount)
            ? Math.max(0, detail.clicksCount)
            : prev.monetization_clicks || 0;
        const status = computeEffectiveMonetizationStatus({
          email: prev.email,
          monetized: rawMon,
          monetization_clicks: nextClicks,
          has_cancelled_monetization: nextHasCancelled,
          is_career: prev.is_career,
          is_affiliate: prev.is_affiliate,
          affiliate_role: prev.affiliate_role,
        });
        const tierDetails = computeAtwTierDetails(nextClicks, prev.atw_tier, status.isExempt);
        const nextMonetized = nextHasCancelled
          ? false
          : isDisabled
          ? "no"
          : typeof detail.isMonetized === "boolean"
          ? detail.isMonetized || status.isExempt
          : status.isMonetized;
        return {
          ...prev,
          has_cancelled_monetization: nextHasCancelled,
          monetization_clicks: nextClicks,
          atw_tier: tierDetails.tierCode,
          monetized: nextMonetized,
        };
      });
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

    const handleAgentNetworkLoaded = (e: Event) => {
      const detail = (e as CustomEvent<{ isAgent?: unknown; referralCode?: unknown }>)?.detail;
      if (!detail || typeof detail.isAgent !== "boolean") return;
      const nextIsAgent = detail.isAgent;
      const nextReferralCode =
        typeof detail.referralCode === "string" && detail.referralCode.trim()
          ? detail.referralCode.trim()
          : null;
      setUser((prev) => {
        const resolvedReferralCode = nextReferralCode || prev.referral_code;
        if (prev.is_agent === nextIsAgent && prev.referral_code === resolvedReferralCode) {
          return prev;
        }
        return {
          ...prev,
          is_agent: nextIsAgent,
          ...(nextReferralCode ? { referral_code: nextReferralCode } : {}),
        };
      });
    };

    window.addEventListener("focus", onFocus);
    window.addEventListener("xea:click-increment", handleClickIncrement);
    window.addEventListener("xea:live-balance-sync", handleLiveBalanceSync);
    window.addEventListener("xea:live-balance-earned", handleLiveBalanceSync);
    window.addEventListener("xea:monetization-status-changed", handleMonetizationStatusChanged);
    window.addEventListener("xea:notifications-refresh", handleNotificationsRefresh);
    window.addEventListener("xea:notifications-updated", handleNotificationsRefresh);
    window.addEventListener("xea:wallet-updated", handleWalletUpdated);
    window.addEventListener("paayh:payment_verified", handleWalletUpdated);
    window.addEventListener("paayh:transfer_completed", handleWalletUpdated);
    window.addEventListener("paayh:balance_updated", handleWalletUpdated);
    window.addEventListener("paayh:agent_network_loaded", handleAgentNetworkLoaded);

    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("xea:click-increment", handleClickIncrement);
      window.removeEventListener("xea:live-balance-sync", handleLiveBalanceSync);
      window.removeEventListener("xea:live-balance-earned", handleLiveBalanceSync);
      window.removeEventListener("xea:monetization-status-changed", handleMonetizationStatusChanged);
      window.removeEventListener("xea:notifications-refresh", handleNotificationsRefresh);
      window.removeEventListener("xea:notifications-updated", handleNotificationsRefresh);
      window.removeEventListener("xea:wallet-updated", handleWalletUpdated);
      window.removeEventListener("paayh:payment_verified", handleWalletUpdated);
      window.removeEventListener("paayh:transfer_completed", handleWalletUpdated);
      window.removeEventListener("paayh:balance_updated", handleWalletUpdated);
      window.removeEventListener("paayh:agent_network_loaded", handleAgentNetworkLoaded);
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
    bookmarkUnreadCount,
    bookmarkTotalCount,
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
