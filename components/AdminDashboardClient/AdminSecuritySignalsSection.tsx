"use client";

import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw, ShieldAlert, ShieldCheck, ChevronDown, ChevronRight } from "lucide-react";
import styles from "./adminStyles";
import s from "./AdminSecuritySignals.module.css";

type SignalStatus = "ok" | "warning" | "critical";

interface SignalSummary {
  type: string;
  label: string;
  severity: "low" | "medium" | "high" | "critical";
  description: string;
  action: string;
  warnPerHour: number;
  criticalPerHour: number;
  lastHour: number;
  last24h: number;
  status: SignalStatus;
  topIps: Array<{ ip: string; count: number }>;
}

interface RecentEvent {
  type: string;
  label: string;
  severity: string;
  at: string;
  ip?: string;
  email?: string;
  path?: string;
  detail?: string;
}

interface SecuritySignalsResponse {
  online: {
    available: boolean;
    storageMode?: "redis" | "memory";
    onlineNow: number | null;
    activeLast15m: number | null;
    activeLast24hDb?: number | null;
    windowMinutes: number;
  };
  available: boolean;
  storageMode?: "redis" | "memory";
  generatedAt: string;
  overallStatus: SignalStatus;
  signals: SignalSummary[];
  recentEvents: RecentEvent[];
}

const POLL_INTERVAL_MS = 30_000;

const STATUS_LABEL: Record<SignalStatus, string> = {
  ok: "All clear",
  warning: "Needs attention",
  critical: "Act now",
};

function statusClass(status: SignalStatus): string {
  if (status === "critical") return s.critical;
  if (status === "warning") return s.warning;
  return s.ok;
}

function dotClass(status: SignalStatus): string {
  if (status === "critical") return s.dotCritical;
  if (status === "warning") return s.dotWarning;
  return s.dotOk;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso || "—";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export default function AdminSecuritySignalsSection() {
  const [data, setData] = useState<SecuritySignalsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const load = useCallback(async (signal?: AbortSignal) => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/admin/security-signals", { cache: "no-store", signal });
      if (!res.ok) {
        setError(`Security telemetry unavailable (HTTP ${res.status})`);
        return;
      }
      const json = (await res.json()) as SecuritySignalsResponse;
      setData(json);
      setError(null);
    } catch (e: any) {
      if (e?.name !== "AbortError") setError("Security telemetry unavailable (network error)");
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    const id = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void load(controller.signal);
    }, POLL_INTERVAL_MS);
    return () => {
      clearInterval(id);
      controller.abort();
    };
  }, [load]);

  const overall: SignalStatus = data?.overallStatus || "ok";
  const firing = (data?.signals || []).filter((sig) => sig.status !== "ok");
  const total1h = (data?.signals || []).reduce((sum, sig) => sum + sig.lastHour, 0);
  const total24h = (data?.signals || []).reduce((sum, sig) => sum + sig.last24h, 0);
  const isMemPresence = data?.online?.storageMode === "memory";
  const isMemSignals = data?.storageMode === "memory";
  const onlineNow = data?.online?.available ? data.online.onlineNow : null;
  const active15 = data?.online?.available ? data.online.activeLast15m : null;
  const active24hDb = typeof data?.online?.activeLast24hDb === "number" ? data.online.activeLast24hDb : null;

  return (
    <>
      {/* Live activity */}
      <section className={styles.edSection}>
        <div className={styles.edSectionHead}>
          <div>
            <p className={styles.edSectionEyebrow}>Live Activity</p>
            <h2 className={styles.edSectionTitle}>Users Online Right Now</h2>
          </div>
        </div>
        <div className={styles.edMetricGrid}>
          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>
              <span className={`${s.dot} ${onlineNow !== null ? s.liveDot : ""}`} />{" "}
              {isMemPresence ? "Online (This Server)" : "Currently Online"}
            </span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {onlineNow !== null ? onlineNow.toLocaleString() : "—"}
            </span>
            <span className={styles.edMetricNote}>
              {data?.online?.available
                ? isMemPresence
                  ? `Local process only (last ${data.online.windowMinutes}m) — Redis over quota/offline`
                  : `Signed-in users active across platform in last ${data.online.windowMinutes} min`
                : data
                  ? "Presence tracking unavailable"
                  : "Syncing live presence..."}
            </span>
          </div>
          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>
              {isMemPresence ? "Active 15m (This Server)" : "Active (15 min)"}
            </span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {active15 !== null ? active15.toLocaleString() : "—"}
            </span>
            <span className={styles.edMetricNote}>
              {active24hDb !== null
                ? `Active in last 24h (DB): ${active24hDb.toLocaleString()} users`
                : "Signed-in users seen in the last 15 minutes"}
            </span>
          </div>
          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>Security Status</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd} ${data?.available ? statusClass(overall) : ""}`}>
              {data ? (data.available ? STATUS_LABEL[overall] : "Unknown") : "—"}
            </span>
            <span className={styles.edMetricNote}>
              {data
                ? data.available
                  ? `${firing.length} signal${firing.length === 1 ? "" : "s"} above 1h threshold${isMemSignals ? " · local memory" : " · Redis"}`
                  : "Signal telemetry unavailable"
                : "Syncing security signals..."}
            </span>
          </div>
          <div className={styles.edMetricCell}>
            <span className={styles.edMetricLabel}>Suspicious Events (24h)</span>
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
              {data?.available ? total24h.toLocaleString() : "—"}
            </span>
            <span className={styles.edMetricNote}>
              {data?.available
                ? `${total1h.toLocaleString()} in last 1h · ${data.signals.length} monitored signals`
                : "Across all monitored signals"}
            </span>
          </div>
        </div>
      </section>

      {/* Security signals */}
      <section className={styles.edSection}>
        <div className={styles.edSectionHead}>
          <div>
            <p className={styles.edSectionEyebrow}>Intrusion Detection</p>
            <h2 className={styles.edSectionTitle}>Security Signals &amp; Response Playbook</h2>
          </div>
          <div style={{ display: "flex", gap: "0.6rem", alignItems: "center" }}>
            <span className={`${s.statusPill} ${data?.available ? statusClass(overall) : ""}`}>
              {overall === "ok" ? <ShieldCheck size={14} /> : <ShieldAlert size={14} />}
              {data ? (data.available ? STATUS_LABEL[overall] : "Telemetry offline") : "Loading"}
            </span>
            <button
              type="button"
              className={styles.edGhostBtn}
              onClick={() => void load()}
              disabled={refreshing}
              aria-label="Refresh security signals"
              title="Refresh security signals"
            >
              <RefreshCw size={14} />
              <span>{refreshing ? "Refreshing" : "Refresh"}</span>
            </button>
          </div>
        </div>

        {error && <p className={s.notice}>{error}</p>}
        {data && data.available && isMemSignals && (
          <p className={s.notice}>
            Redis is offline or over quota — showing single-instance in-memory telemetry for this
            server process only (not production-wide traffic). Signals also emit to server logs with{" "}
            <code>[security-signal]</code>.
          </p>
        )}
        {data && !data.available && (
          <p className={s.notice}>
            Redis is offline, so live counters are unavailable. Signals are still written to server logs
            with the prefix <code>[security-signal]</code>.
          </p>
        )}
        <p className={s.notice}>
          Status thresholds evaluate a rolling ~60-minute window (1h) alongside 24h totals, refreshing
          every 30 seconds. Click any signal to view what it checks and the exact response steps.
        </p>

        <div className={s.signalList}>
          {(data?.signals || []).map((sig) => {
            const open = expanded[sig.type] ?? sig.status === "critical";
            return (
              <div key={sig.type} className={s.signalRow}>
                <button
                  type="button"
                  className={s.signalHeader}
                  aria-expanded={open}
                  onClick={() => setExpanded((prev) => ({ ...prev, [sig.type]: !open }))}
                >
                  <span className={s.signalName}>
                    {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span className={`${s.dot} ${dotClass(sig.status)}`} />
                    <span>{sig.label}</span>
                  </span>
                  <span className={`${s.severityTag} ${s.hideOnMobile}`}>{sig.severity}</span>
                  <span className={`${s.count} ${statusClass(sig.status)}`}>
                    <span className={s.countLabel}>1h</span>
                    {sig.lastHour.toLocaleString()}
                  </span>
                  <span className={s.count}>
                    <span className={s.countLabel}>24h</span>
                    {sig.last24h.toLocaleString()}
                  </span>
                </button>
                {open && (
                  <div className={s.signalBody}>
                    <p>{sig.description}</p>
                    <p className={s.mutedText}>
                      Amber at {sig.warnPerHour}/h · Red at {sig.criticalPerHour}/h
                    </p>
                    <div className={s.actionBox}>
                      <strong>Action: </strong>
                      {sig.action}
                    </div>
                    {sig.topIps.length > 0 && (
                      <>
                        <p className={s.mutedText} style={{ marginBottom: "0.35rem" }}>
                          Top source IPs (last ~2h):
                        </p>
                        <ul className={s.ipList}>
                          {sig.topIps.map((row) => (
                            <li key={row.ip}>
                              {row.ip} × {row.count.toLocaleString()}
                            </li>
                          ))}
                        </ul>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <h3 className={s.eventsTitle}>Recent security events</h3>
        {data && data.recentEvents.length === 0 ? (
          <p className={s.notice}>No security events recorded recently.</p>
        ) : (
          <div className={s.eventsTableWrap}>
            <table className={s.eventsTable}>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Signal</th>
                  <th>IP</th>
                  <th>Account</th>
                  <th>Path / Detail</th>
                </tr>
              </thead>
              <tbody>
                {(data?.recentEvents || []).map((ev, idx) => (
                  <tr key={`${ev.at}-${ev.type}-${idx}`}>
                    <td>{formatTime(ev.at)}</td>
                    <td>{ev.label}</td>
                    <td className={s.mono}>{ev.ip || "—"}</td>
                    <td className={s.mono}>{ev.email || "—"}</td>
                    <td className={s.mono}>
                      {[ev.path, ev.detail].filter(Boolean).join(" · ") || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
