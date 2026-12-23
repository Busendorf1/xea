"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ShieldAlert,
  MapPin,
  Monitor,
  Smartphone,
  HardDrive,
  RefreshCw,
  LogOut,
  KeyRound,
  Trash2,
} from "lucide-react";
import { formatCurrency } from "@/lib/utils/currency";
import { formatDurationCompact } from "@/lib/monetization/monetizationAnalyticsDefs";
import { performGlobalLogout } from "@/lib/utils/clientLogout";
import {
  clearNonAuthWebCaches,
  formatStorageBytes,
  measureWebCacheUsage,
  type WebStorageEstimate,
} from "@/lib/utils/clientCacheManager";
import {
  SECURITY_NOTICE_COPY,
  formatSessionEndReason,
  type SessionHistoryActivityItem,
  type SessionHistoryEntry,
  type SessionHistoryPinEvent,
  type SessionHistoryPostItem,
  type SessionHistoryResponse,
} from "@/lib/security/sessionHistoryDefs";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./SessionHistoryPanel.module.css";

type SubTab = "sessions" | "finance" | "pin" | "posts";
const PAGE_LIMIT = 20;

function formatTs(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Unknown";
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (!item.id || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

interface SessionHistoryPanelProps {
  userCountry?: string | null;
  onBackToFeed?: () => void;
}

export default function SessionHistoryPanel({
  userCountry,
  onBackToFeed,
}: SessionHistoryPanelProps) {
  const { t } = useI18n();
  const [summary, setSummary] = useState<SessionHistoryResponse["summary"] | null>(null);
  const [isMonetized, setIsMonetized] = useState(false);
  const [migrationPending, setMigrationPending] = useState(false);

  const [sessions, setSessions] = useState<SessionHistoryEntry[]>([]);
  const [withdrawals, setWithdrawals] = useState<SessionHistoryActivityItem[]>([]);
  const [transactions, setTransactions] = useState<SessionHistoryActivityItem[]>([]);
  const [pinHistory, setPinHistory] = useState<SessionHistoryPinEvent[]>([]);
  const [postedContent, setPostedContent] = useState<SessionHistoryPostItem[]>([]);

  const [cursors, setCursors] = useState<Record<SubTab, string | null>>({
    sessions: null,
    finance: null,
    pin: null,
    posts: null,
  });
  const [hasMoreMap, setHasMoreMap] = useState<Record<SubTab, boolean>>({
    sessions: false,
    finance: false,
    pin: false,
    posts: false,
  });
  const loadedTabsRef = useRef<Set<SubTab>>(new Set());

  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<SubTab>("sessions");
  const [storage, setStorage] = useState<WebStorageEstimate | null>(null);
  const [clearingCache, setClearingCache] = useState(false);

  const fmt = useCallback(
    (ngn: number) => formatCurrency(ngn, userCountry, { convertFromNgn: true }),
    [userCountry]
  );

  const refreshStorage = useCallback(async () => {
    const est = await measureWebCacheUsage();
    setStorage(est);
  }, []);

  const fetchTab = useCallback(
    async (tab: SubTab, opts?: { cursor?: string | null; forceRefresh?: boolean }) => {
      const isAppend = Boolean(opts?.cursor);
      if (isAppend) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        const params = new URLSearchParams({ tab, limit: String(PAGE_LIMIT) });
        if (opts?.cursor) params.set("cursor", opts.cursor);
        if (opts?.forceRefresh) params.set("refresh", "1");

        const res = await fetch(`/api/profile/session-history?${params.toString()}`, {
          cache: "no-store",
          credentials: "same-origin",
        });
        const json = (await res.json().catch(() => ({}))) as SessionHistoryResponse & {
          code?: string;
          error?: string;
        };
        if (
          res.status === 401 &&
          (json?.code === "SESSION_REVOKED" ||
            json?.code === "SESSION_EXPIRED" ||
            json?.code === "SESSION_INACTIVE")
        ) {
          window.location.href = "/user/logout";
          return;
        }
        if (!res.ok || !json?.success) {
          setError(json?.error || "Could not load session history.");
          return;
        }

        setIsMonetized(Boolean(json.isMonetized));
        if (tab === "sessions") {
          setMigrationPending(Boolean(json.migrationPending));
          if (json.summary && !isAppend) setSummary(json.summary);
          setSessions((prev) =>
            isAppend ? dedupeById([...prev, ...(json.sessions || [])]) : json.sessions || []
          );
        } else if (tab === "finance") {
          setWithdrawals((prev) =>
            isAppend ? dedupeById([...prev, ...(json.withdrawals || [])]) : json.withdrawals || []
          );
          setTransactions((prev) =>
            isAppend ? dedupeById([...prev, ...(json.transactions || [])]) : json.transactions || []
          );
        } else if (tab === "pin") {
          setPinHistory((prev) =>
            isAppend ? dedupeById([...prev, ...(json.pinHistory || [])]) : json.pinHistory || []
          );
        } else if (tab === "posts") {
          setPostedContent((prev) => {
            const combined = isAppend ? [...prev, ...(json.postedContent || [])] : json.postedContent || [];
            const seen = new Set<string>();
            return combined.filter((item) => {
              const k = `${item.kind}-${item.id}`;
              if (seen.has(k)) return false;
              seen.add(k);
              return true;
            });
          });
        }

        loadedTabsRef.current.add(tab);
        setCursors((prev) => ({ ...prev, [tab]: json.nextCursor ?? null }));
        setHasMoreMap((prev) => ({ ...prev, [tab]: Boolean(json.hasMore && json.nextCursor) }));
      } catch {
        setError("Network error while loading session history.");
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    []
  );

  // Initial load fetches only the default `sessions` tab (lazy per tab thereafter).
  useEffect(() => {
    void fetchTab("sessions");
    void refreshStorage();
  }, [fetchTab, refreshStorage]);

  const handleSelectTab = (tab: SubTab) => {
    setActiveSubTab(tab);
    if (!loadedTabsRef.current.has(tab)) {
      void fetchTab(tab);
    }
  };

  const handleManualRefresh = () => {
    loadedTabsRef.current.clear();
    void fetchTab(activeSubTab, { forceRefresh: true });
    void refreshStorage();
  };

  const handleRevoke = async (sessionId?: string) => {
    const key = sessionId || "all";
    setBusyKey(key);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/profile/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify(sessionId ? { sessionId } : { revokeAllOthers: true }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(json?.error || "Unable to sign out session.");
        return;
      }
      if (json?.revokedCurrent) {
        await performGlobalLogout("/");
        return;
      }
      setNotice(
        sessionId
          ? "Device signed out successfully."
          : `Signed out ${Number(json?.revokedCount || 0)} other device(s).`
      );
      loadedTabsRef.current.delete("sessions");
      await fetchTab("sessions", { forceRefresh: true });
    } catch {
      setError("Network error while signing out session.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    setNotice(null);
    setError(null);
    try {
      const result = await clearNonAuthWebCaches();
      await refreshStorage();
      setNotice(
        `Cleared cached data (${result.removedLocalKeys + result.removedSessionKeys} storage items, ${result.removedCaches} cache store${result.removedCaches === 1 ? "" : "s"}). Your sign-in, theme, and language were kept.`
      );
    } catch {
      setError("Could not clear browser cache.");
    } finally {
      setClearingCache(false);
    }
  };

  const handleChangePin = () => {
    if (typeof window !== "undefined") {
      try {
        sessionStorage.setItem("paayh_active_tab", "feed");
      } catch {}
      window.dispatchEvent(new CustomEvent("paayh_tab_change", { detail: { tab: "feed" } }));
      window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent("paayh:open_wallet_pin_change"));
      }, 220);
    }
  };

  const otherActiveCount = sessions.filter((s) => s.isActive && !s.isCurrent).length;
  const activeCursor = cursors[activeSubTab];
  const activeHasMore = hasMoreMap[activeSubTab];
  const showInitialLoading = loading && !loadedTabsRef.current.has(activeSubTab);

  return (
    <section className={styles.page} aria-label="Session History">
      <div className={styles.header}>
        <div>
          <h1 className={styles.title}>{t("sessions.title")}</h1>
          <p className={styles.subtitle}>{t("sessions.subtitle")}</p>
        </div>
        <div className={styles.headerActions}>
          {onBackToFeed && (
            <button type="button" className={styles.secondaryBtn} onClick={onBackToFeed}>
              {t("common.backToFeed")}
            </button>
          )}
          <button
            type="button"
            className={styles.secondaryBtn}
            onClick={handleManualRefresh}
            disabled={loading}
          >
            <RefreshCw size={13} />
            <span>{t("common.refresh")}</span>
          </button>
          {otherActiveCount > 0 && (
            <button
              type="button"
              className={styles.dangerBtn}
              disabled={busyKey !== null}
              onClick={() => void handleRevoke()}
            >
              {busyKey === "all" ? "Signing out..." : `Sign out ${otherActiveCount} other`}
            </button>
          )}
        </div>
      </div>

      <div className={styles.securityNotice} role="alert">
        <div className={styles.securityNoticeTop}>
          <span className={styles.securityIconWrap}>
            <ShieldAlert size={18} />
          </span>
          <div>
            <h2 className={styles.securityTitle}>Security Alert &amp; Recommendations</h2>
            <p className={styles.securityBody}>{SECURITY_NOTICE_COPY}</p>
          </div>
        </div>
        <div className={styles.securityActions}>
          <button type="button" className={styles.primaryBtn} onClick={handleChangePin}>
            <KeyRound size={13} />
            <span>{t("sessions.changePin")}</span>
          </button>
          <button
            type="button"
            className={styles.dangerBtn}
            onClick={() => void performGlobalLogout("/")}
          >
            <LogOut size={13} />
            <span>{t("sessions.logoutNow")}</span>
          </button>
        </div>
      </div>

      <div className={styles.cacheCard}>
        <div className={styles.cacheMeta}>
          <span className={styles.deviceIcon}>
            <HardDrive size={17} />
          </span>
          <div>
            <div className={styles.cacheTitle}>
              App Storage &amp; Cache{storage ? ` · ${storage.formattedTotal}` : ""}
            </div>
            <div className={styles.cacheDesc}>
              Clears cached monetization status, statements, drafts, and feed metadata while keeping your sign-in, theme, and language intact.
            </div>
            {storage && (
              <div className={`${styles.cacheBreakdown} notranslate`} translate="no">
                Local: {formatStorageBytes(storage.localStorageBytes)} · Session:{" "}
                {formatStorageBytes(storage.sessionStorageBytes)} · Cache API:{" "}
                {formatStorageBytes(storage.cacheBytes)} ({storage.cacheEntries}{" "}
                {storage.cacheEntries === 1 ? "store" : "stores"})
              </div>
            )}
          </div>
        </div>
        <button
          type="button"
          className={styles.secondaryBtn}
          disabled={clearingCache}
          onClick={() => void handleClearCache()}
        >
          <Trash2 size={13} />
          <span>
            {clearingCache
              ? "Clearing..."
              : `${t("sessions.clearCache")} (${storage ? storage.formattedTotal : "..."})`}
          </span>
        </button>
      </div>

      {error && <div className={styles.errorBanner}>{error}</div>}
      {notice && <div className={styles.noticeBanner}>{notice}</div>}

      {summary && (
        <div className={`${styles.kpiGrid} notranslate`} translate="no" lang="en" dir="ltr">
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Sessions</span>
            <strong className={styles.kpiVal}>
              {summary.totalSessions} ({summary.activeSessions} active)
            </strong>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Time Spent</span>
            <strong className={styles.kpiVal}>
              {formatDurationCompact(summary.totalTimeSpentSeconds)}
            </strong>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>
              {isMonetized ? "Earnings" : "Monetization"}
            </span>
            <strong className={styles.kpiVal}>
              {isMonetized && summary.totalEarningsNgn !== null
                ? fmt(summary.totalEarningsNgn)
                : "Not monetized"}
            </strong>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Clicks Made</span>
            <strong className={styles.kpiVal}>{summary.totalClicks.toLocaleString()}</strong>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Withdrawals</span>
            <strong className={styles.kpiVal}>
              {summary.totalWithdrawalsCount} · {fmt(summary.totalWithdrawalsNgn)}
            </strong>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Transactions</span>
            <strong className={styles.kpiVal}>
              {summary.totalTransactionsCount} · {fmt(summary.totalTransactionsNgn)}
            </strong>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Bookmarks</span>
            <strong className={styles.kpiVal}>{summary.totalBookmarks.toLocaleString()}</strong>
          </div>
          <div className={styles.kpiCard}>
            <span className={styles.kpiLabel}>Ads / Highlights / PIN</span>
            <strong className={styles.kpiVal}>
              {summary.totalAdsPosted} ads · {summary.totalHighlightsPosted} hl · {summary.pinChangesCount} PIN
            </strong>
          </div>
        </div>
      )}

      <div className={styles.tabsBar} role="tablist" aria-label="Session history sections">
        {(
          [
            { id: "sessions", label: `Logins${loadedTabsRef.current.has("sessions") ? ` (${sessions.length})` : ""}` },
            {
              id: "finance",
              label: `Withdrawals & Tx${loadedTabsRef.current.has("finance") ? ` (${withdrawals.length + transactions.length})` : ""}`,
            },
            { id: "pin", label: `PIN History${loadedTabsRef.current.has("pin") ? ` (${pinHistory.length})` : ""}` },
            { id: "posts", label: `Ads & Highlights${loadedTabsRef.current.has("posts") ? ` (${postedContent.length})` : ""}` },
          ] as const
        ).map((tabItem) => (
          <button
            key={tabItem.id}
            type="button"
            role="tab"
            aria-selected={activeSubTab === tabItem.id}
            className={`${styles.tabBtn} ${activeSubTab === tabItem.id ? styles.tabBtnActive : ""}`}
            onClick={() => handleSelectTab(tabItem.id)}
          >
            {tabItem.label}
          </button>
        ))}
      </div>

      {showInitialLoading ? (
        <div className={styles.emptyCard}>Loading...</div>
      ) : (
        <>
          {activeSubTab === "sessions" && (
            <div className={styles.list}>
              {migrationPending ? (
                <div className={styles.emptyCard}>
                  Login session tracking migration is pending deployment.
                </div>
              ) : sessions.length === 0 ? (
                <div className={styles.emptyCard}>No login sessions recorded yet.</div>
              ) : (
                sessions.map((s) => {
                  const Icon = s.clientType === "web" ? Monitor : Smartphone;
                  return (
                    <article
                      key={s.id}
                      className={`${styles.sessionCard} ${s.isCurrent ? styles.sessionCardCurrent : ""}`}
                    >
                      <div className={styles.sessionTop}>
                        <div className={styles.sessionIdentity}>
                          <span className={styles.deviceIcon}>
                            <Icon size={18} />
                          </span>
                          <div>
                            <div className={styles.deviceNameRow}>
                              <span className={styles.deviceName}>{s.deviceName}</span>
                              {s.isCurrent && <span className={styles.badgeCurrent}>This device</span>}
                              {!s.isActive && (
                                <span className={styles.badgeRevoked}>
                                  {formatSessionEndReason(s.endReason)}
                                </span>
                              )}
                            </div>
                            <div className={styles.sessionMetaLine}>
                              <MapPin size={12} />
                              <span>{s.approxLocation || "Approximate location unavailable"}</span>
                              <span>·</span>
                              <span>{s.os}</span>
                              <span>·</span>
                              <span>Login: {formatTs(s.createdAt)}</span>
                              <span>·</span>
                              <span>Last active: {formatTs(s.lastActiveAt)}</span>
                            </div>
                          </div>
                        </div>

                        {s.isActive && !s.isCurrent && (
                          <button
                            type="button"
                            className={styles.dangerBtn}
                            disabled={busyKey !== null}
                            onClick={() => void handleRevoke(s.id)}
                          >
                            {busyKey === s.id ? "Signing out..." : "Sign out"}
                          </button>
                        )}
                      </div>

                      <div className={`${styles.metricsStrip} notranslate`} translate="no" lang="en" dir="ltr">
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellLabel}>Time spent</span>
                          <span className={styles.metricCellVal}>
                            {formatDurationCompact(s.durationSeconds)}
                          </span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellLabel}>
                            {isMonetized ? "Earnings" : "Status"}
                          </span>
                          <span className={styles.metricCellVal}>
                            {isMonetized && s.earningsNgn !== null
                              ? fmt(s.earningsNgn)
                              : "Unmonetized"}
                          </span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellLabel}>Withdrawals</span>
                          <span className={styles.metricCellVal}>
                            {s.withdrawalsCount} ({fmt(s.withdrawalsNgn)})
                          </span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellLabel}>Transactions</span>
                          <span className={styles.metricCellVal}>
                            {s.transactionsCount} ({fmt(s.transactionsNgn)})
                          </span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellLabel}>Bookmarks</span>
                          <span className={styles.metricCellVal}>{s.bookmarksCount}</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellLabel}>Ads posted</span>
                          <span className={styles.metricCellVal}>{s.adsPostedCount}</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellLabel}>Highlights posted</span>
                          <span className={styles.metricCellVal}>{s.highlightsPostedCount}</span>
                        </div>
                        <div className={styles.metricCell}>
                          <span className={styles.metricCellLabel}>Clicks made</span>
                          <span className={styles.metricCellVal}>{s.clicksCount}</span>
                        </div>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          )}

          {activeSubTab === "finance" && (
            <div className={styles.list}>
              <h3 className={styles.subSectionTitle}>Withdrawals Made</h3>
              {withdrawals.length === 0 ? (
                <div className={styles.emptyCard}>No withdrawals recorded on this page.</div>
              ) : (
                withdrawals.map((w) => (
                  <div key={w.id} className={styles.rowCard}>
                    <div className={styles.rowMain}>
                      <span className={styles.rowTitle}>{w.description || "Withdrawal"}</span>
                      <span className={styles.rowSub}>
                        {formatTs(w.createdAt)} · {w.status}
                        {w.reference ? ` · ${w.reference}` : ""}
                      </span>
                    </div>
                    <span className={`${styles.rowAmount} notranslate`} translate="no" lang="en" dir="ltr">
                      {fmt(w.amountNgn)}
                    </span>
                  </div>
                ))
              )}

              <h3 className={styles.subSectionTitle}>Transactions Made</h3>
              {transactions.length === 0 ? (
                <div className={styles.emptyCard}>No transactions recorded on this page.</div>
              ) : (
                transactions.map((tx) => (
                  <div key={tx.id} className={styles.rowCard}>
                    <div className={styles.rowMain}>
                      <span className={styles.rowTitle}>
                        {tx.description || tx.type.replace(/_/g, " ")}
                      </span>
                      <span className={styles.rowSub}>
                        {formatTs(tx.createdAt)} · {tx.status}
                        {tx.reference ? ` · ${tx.reference}` : ""}
                      </span>
                    </div>
                    <span className={`${styles.rowAmount} notranslate`} translate="no" lang="en" dir="ltr">
                      {fmt(tx.amountNgn)}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}

          {activeSubTab === "pin" && (
            <div className={styles.list}>
              {pinHistory.length === 0 ? (
                <div className={styles.emptyCard}>No Wallet PIN changes recorded yet.</div>
              ) : (
                pinHistory.map((ev) => (
                  <div key={ev.id} className={styles.rowCard}>
                    <div className={styles.rowMain}>
                      <span className={styles.rowTitle}>{ev.label}</span>
                      <span className={styles.rowSub}>
                        {formatTs(ev.createdAt)}
                        {ev.deviceName ? ` · ${ev.deviceName}` : ""}
                        {ev.approxLocation ? ` · ${ev.approxLocation}` : ""}
                      </span>
                    </div>
                    <KeyRound size={15} />
                  </div>
                ))
              )}
            </div>
          )}

          {activeSubTab === "posts" && (
            <div className={styles.list}>
              {postedContent.length === 0 ? (
                <div className={styles.emptyCard}>No ads or highlights posted yet.</div>
              ) : (
                postedContent.map((item) => (
                  <div key={`${item.kind}-${item.id}`} className={styles.rowCard}>
                    <div className={styles.rowMain}>
                      <span className={styles.rowTitle}>
                        {item.kind === "ad" ? "Ad" : "Highlight"} · {item.title}
                      </span>
                      <span className={styles.rowSub}>
                        {formatTs(item.createdAt)} · {item.status}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {activeHasMore && activeCursor && (
            <div className={styles.loadMoreWrap}>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={loadingMore}
                onClick={() => void fetchTab(activeSubTab, { cursor: activeCursor })}
              >
                {loadingMore ? "Loading..." : "Load more"}
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
