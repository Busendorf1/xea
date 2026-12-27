"use client";

import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Monitor, Smartphone, X } from "lucide-react";
import type { UserSessionRecord } from "@/lib/security/deviceSessions";
import { mapSessionCodeToLogoutReason } from "@/lib/utils/clientLogout";
import styles from "./ActiveSessionsModal.module.css";

interface ActiveSessionsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

function formatLastActive(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "Recently";
  const diffMin = Math.floor((Date.now() - ms) / 60_000);
  if (diffMin < 1) return "Active now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(ms).toLocaleDateString();
}

export default function ActiveSessionsModal({ isOpen, onClose }: ActiveSessionsModalProps) {
  const [sessions, setSessions] = useState<UserSessionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [migrationPending, setMigrationPending] = useState(false);
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  const loadSessions = useCallback(async (cursor?: string | null) => {
    const isAppend = Boolean(cursor);
    if (isAppend) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: "20" });
      if (cursor) qs.set("cursor", cursor);
      const res = await fetch(`/api/profile/sessions?${qs.toString()}`, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
      });
      const data = await res.json().catch(() => ({}));
      if (
        res.status === 401 &&
        (data?.code === "SESSION_REVOKED" ||
          data?.code === "SESSION_EXPIRED" ||
          data?.code === "SESSION_INACTIVE")
      ) {
        const endReason = mapSessionCodeToLogoutReason(data?.code);
        window.location.href = `/user/logout?scope=device&reason=${encodeURIComponent(endReason)}`;
        return;
      }
      if (!res.ok) {
        setError(data?.error || "Could not load active devices.");
        return;
      }
      const nextRows: UserSessionRecord[] = Array.isArray(data?.sessions) ? data.sessions : [];
      setSessions((prev) => {
        if (!isAppend) return nextRows;
        const seen = new Set(prev.map((s) => s.id));
        return [...prev, ...nextRows.filter((s) => !seen.has(s.id))];
      });
      setNextCursor(typeof data?.nextCursor === "string" ? data.nextCursor : null);
      setHasMore(Boolean(data?.hasMore));
      setMigrationPending(Boolean(data?.migrationPending));
    } catch {
      setError("Network error while loading devices.");
    } finally {
      if (isAppend) setLoadingMore(false);
      else setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    setNotice(null);
    void loadSessions();
  }, [isOpen, loadSessions]);

  if (!isOpen || !mounted || typeof document === "undefined") return null;

  const otherCount = sessions.filter((s) => !s.isCurrent).length;

  const handleRevokeOne = async (session: UserSessionRecord) => {
    setBusyKey(session.id);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/profile/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ sessionId: session.id }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Could not sign out that device.");
        return;
      }
      if (data?.revokedCurrent) {
        window.location.href = "/user/logout?scope=device&reason=revoked";
        return;
      }
      setSessions((prev) => prev.filter((item) => item.id !== session.id));
      setNotice(`Signed out ${session.deviceName}.`);
    } catch {
      setError("Network error while signing out device.");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRevokeAllOthers = async () => {
    setBusyKey("all");
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/profile/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ revokeAllOthers: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error || "Could not sign out other devices.");
        return;
      }
      setSessions((prev) => prev.filter((item) => item.isCurrent));
      const count = Number(data?.revokedCount || 0);
      setNotice(
        count > 0
          ? `Signed out ${count} other device${count === 1 ? "" : "s"}.`
          : "No other active devices to sign out."
      );
    } catch {
      setError("Network error while signing out other devices.");
    } finally {
      setBusyKey(null);
    }
  };

  return createPortal(
    <div
      className={`${styles.backdrop} notranslate`}
      translate="no"
      lang="en"
      dir="ltr"
      role="dialog"
      aria-modal="true"
      aria-labelledby="active-sessions-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={styles.modal}>
        <div className={styles.header}>
          <div className={styles.titleWrap}>
            <div>
              <h2 id="active-sessions-title" className={styles.title}>
                Active Devices &amp; Sessions
              </h2>
              <p className={styles.subtitle}>
                Review where your account is signed in and revoke access instantly.
              </p>
            </div>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            aria-label="Close active devices"
          >
            <X size={16} />
          </button>
        </div>

        <div className={styles.body}>
          {error && <div className={styles.errorBox}>{error}</div>}
          {notice && <div className={styles.noticeBox}>{notice}</div>}

          {loading ? (
            <div className={styles.stateBox}>Loading active devices...</div>
          ) : migrationPending ? (
            <div className={styles.stateBox}>
              Device tracking setup is pending database migration.
            </div>
          ) : sessions.length === 0 ? (
            <div className={styles.stateBox}>No active device sessions recorded yet.</div>
          ) : (
            sessions.map((session) => {
              const Icon = session.clientType === "web" ? Monitor : Smartphone;
              const metaParts = [
                session.os,
                session.approxLocation || null,
                formatLastActive(session.lastActiveAt),
              ].filter(Boolean);
              return (
                <div
                  key={session.id}
                  className={`${styles.sessionRow} ${session.isCurrent ? styles.sessionRowCurrent : ""}`}
                >
                  <div className={styles.sessionLeft}>
                    <span className={styles.deviceIcon}>
                      <Icon size={17} strokeWidth={1.9} />
                    </span>
                    <div className={styles.deviceMeta}>
                      <div className={styles.deviceNameRow}>
                        <span className={styles.deviceName}>{session.deviceName}</span>
                        {session.isCurrent && (
                          <span className={styles.currentBadge}>This device</span>
                        )}
                      </div>
                      <div className={styles.deviceDetail}>{metaParts.join(" • ")}</div>
                    </div>
                  </div>
                  {!session.isCurrent && (
                    <button
                      type="button"
                      className={styles.revokeBtn}
                      disabled={busyKey !== null}
                      onClick={() => void handleRevokeOne(session)}
                    >
                      {busyKey === session.id ? "Signing out..." : "Sign out"}
                    </button>
                  )}
                </div>
              );
            })
          )}
          {hasMore && nextCursor && (
            <div className={styles.loadMoreWrap}>
              <button
                type="button"
                className={styles.refreshBtn}
                disabled={loadingMore}
                onClick={() => void loadSessions(nextCursor)}
              >
                {loadingMore ? "Loading..." : "Load more"}
              </button>
            </div>
          )}
        </div>

        <div className={styles.footer}>
          <button
            type="button"
            className={styles.refreshBtn}
            disabled={loading || busyKey !== null}
            onClick={() => void loadSessions()}
          >
            Refresh
          </button>
          <button
            type="button"
            className={styles.revokeAllBtn}
            disabled={loading || busyKey !== null || otherCount === 0}
            onClick={() => void handleRevokeAllOthers()}
          >
            {busyKey === "all" ? "Signing out..." : "Sign out all other devices"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
