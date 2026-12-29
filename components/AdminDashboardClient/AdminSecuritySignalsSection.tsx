"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, ChevronDown, ChevronRight, Ban, PauseCircle, CheckCircle2, UserX, LogOut, ExternalLink } from "lucide-react";
import styles from "./adminStyles";
import s from "./AdminSecuritySignals.module.css";
import Button from "@/components/ui/Button";
import { useAdminDialog } from "@/components/ui/AdminDialog";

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

interface BlockedIpEntry {
  ip: string;
  reason: string;
  blockedBy: string;
  blockedAt: string;
  expiresAt: string;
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
  blockedIps?: BlockedIpEntry[];
  transfersPaused?: boolean;
  readonlyLockdown?: boolean;
}

interface AdminSecuritySignalsSectionProps {
  onInspectUser?: (email: string) => void;
  onOpenReconciliation?: () => void;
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

function isActionableIp(ip?: string): boolean {
  if (!ip) return false;
  const clean = ip.trim().toLowerCase();
  return (
    clean.length > 0 &&
    clean !== "-" &&
    clean !== "unknown" &&
    clean !== "127.0.0.1" &&
    clean !== "::1" &&
    clean !== "::ffff:127.0.0.1" &&
    clean !== "localhost"
  );
}

function findBlockingRule(ip: string | undefined, blockedIpSet: Set<string>): string | null {
  if (!ip) return null;
  const clean = ip.trim().toLowerCase();
  if (blockedIpSet.has(clean)) return clean;
  const bare = clean.startsWith("::ffff:") ? clean.slice(7) : clean;
  if (blockedIpSet.has(bare)) return bare;
  const m = bare.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/);
  if (m) {
    const subnet = `${m[1]}.${m[2]}.${m[3]}.0/24`;
    if (blockedIpSet.has(subnet)) return subnet;
  }
  return null;
}

export default function AdminSecuritySignalsSection({
  onInspectUser,
  onOpenReconciliation,
}: AdminSecuritySignalsSectionProps) {
  const { confirmDialog } = useAdminDialog();
  const [data, setData] = useState<SecuritySignalsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [actionBusyKey, setActionBusyKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [manualIp, setManualIp] = useState("");
  const [manualIpHours, setManualIpHours] = useState("24");
  const [manualEmail, setManualEmail] = useState("");
  const mountedRef = useRef(true);
  const activeAbortRef = useRef<AbortController | null>(null);

  const load = useCallback(async (fresh = false) => {
    activeAbortRef.current?.abort();
    const controller = new AbortController();
    activeAbortRef.current = controller;
    setRefreshing(true);
    try {
      const url = fresh ? "/api/admin/security-signals?fresh=true" : "/api/admin/security-signals";
      const res = await fetch(url, { cache: "no-store", signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted) return;
      if (!res.ok) {
        setError(`Security telemetry unavailable (HTTP ${res.status})`);
        return;
      }
      const json = (await res.json()) as SecuritySignalsResponse;
      if (!mountedRef.current || controller.signal.aborted) return;
      setData(json);
      setError(null);
    } catch (e: any) {
      if (e?.name !== "AbortError" && mountedRef.current) {
        setError("Security telemetry unavailable (network error)");
      }
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load(false);
    const id = setInterval(() => {
      if (
        typeof document !== "undefined" &&
        (document.hidden === true || document.visibilityState === "hidden")
      ) {
        return;
      }
      void load(false);
    }, POLL_INTERVAL_MS);
    return () => {
      mountedRef.current = false;
      clearInterval(id);
      activeAbortRef.current?.abort();
    };
  }, [load]);

  const runContainmentAction = useCallback(
    async (busyKey: string, payload: Record<string, any>, confirmText?: string): Promise<boolean> => {
      if (actionBusyKey) return false;
      if (confirmText && !(await confirmDialog(confirmText, "Confirm Containment Action", true))) {
        return false;
      }
      setActionBusyKey(busyKey);
      setActionFeedback(null);
      try {
        const res = await fetch("/api/admin/security-signals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json.error) {
          setActionFeedback({
            kind: "error",
            text: json.error || `Containment action failed (HTTP ${res.status})`,
          });
          return false;
        }
        setActionFeedback({
          kind: "ok",
          text: json.message || "Containment action executed.",
        });
        await load(true);
        return true;
      } catch (err: any) {
        setActionFeedback({
          kind: "error",
          text: err?.message || "Network error executing containment action.",
        });
        return false;
      } finally {
        if (mountedRef.current) setActionBusyKey(null);
      }
    },
    [actionBusyKey, confirmDialog, load]
  );

  const overall: SignalStatus = data?.overallStatus || "ok";
  const firing = (data?.signals || []).filter((sig) => sig.status !== "ok");
  const total1h = (data?.signals || []).reduce((sum, sig) => sum + sig.lastHour, 0);
  const total24h = (data?.signals || []).reduce((sum, sig) => sum + sig.last24h, 0);
  const isMemPresence = data?.online?.storageMode === "memory";
  const isMemSignals = data?.storageMode === "memory";
  const onlineNow = data?.online?.available ? data.online.onlineNow : null;
  const active15 = data?.online?.available ? data.online.activeLast15m : null;
  const active24hDb = typeof data?.online?.activeLast24hDb === "number" ? data.online.activeLast24hDb : null;
  const blockedIps = data?.blockedIps || [];
  const blockedIpSet = new Set(blockedIps.map((b) => b.ip));
  const transfersPaused = Boolean(data?.transfersPaused);
  const readonlyLockdown = Boolean(data?.readonlyLockdown);
  const statusDisplay = error && !data ? "Unavailable" : data ? (data.available ? STATUS_LABEL[overall] : "Unknown") : "—";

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
            <span className={`${styles.edMetricValue} ${styles.edMetricValueMd} ${error ? s.critical : data?.available ? statusClass(overall) : ""}`}>
              {statusDisplay}
            </span>
            <span className={styles.edMetricNote}>
              {error
                ? "Last refresh failed — showing stale data if present"
                : data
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
                ? `${total1h.toLocaleString()} in last 1h · ${blockedIps.length} IP${blockedIps.length === 1 ? "" : "s"} blocked`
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
          <div className={s.headerControls}>
            <span className={`${s.statusPill} ${error ? s.critical : data?.available ? statusClass(overall) : ""}`}>
              {error ? "Telemetry degraded" : data ? (data.available ? STATUS_LABEL[overall] : "Telemetry offline") : "Loading"}
            </span>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={refreshing}
              disabled={refreshing}
              icon={<RefreshCw size={14} />}
              onClick={() => void load(true)}
              aria-label="Refresh security signals"
              title="Refresh security signals"
            >
              Refresh
            </Button>
          </div>
        </div>

        {/* Quick Containment Bar */}
        <div className={`${s.containmentBar} ${transfersPaused ? s.containmentBarPaused : ""}`}>
          <div className={s.containmentMeta}>
            <span className={s.containmentTitle}>
              {transfersPaused ? (
                <span className={s.critical}>EMERGENCY PAUSE ACTIVE — Transfers &amp; Withdrawals Halted</span>
              ) : (
                <span>Emergency Circuit Breaker Ready (Transfers &amp; Withdrawals Active)</span>
              )}
            </span>
            <span className={s.mutedText}>
              <strong>Emergency Pause Funds:</strong> halts P2P transfers &amp; withdrawals only.{" "}
              <strong>Read-Only Lockdown:</strong> blocks all non-admin writes (posts, edits, wallet
              actions, transfers) across every server for up to 24h while keeping reads online
              (requires Redis to broadcast cluster-wide).
            </span>
          </div>
          <div className={s.containmentActions}>
            <Button
              type="button"
              variant={transfersPaused ? "outline" : "danger"}
              size="sm"
              loading={actionBusyKey === "emergency_pause"}
              disabled={actionBusyKey !== null}
              icon={<PauseCircle size={14} />}
              onClick={() =>
                void runContainmentAction(
                  "emergency_pause",
                  { action: "emergency_pause" },
                  transfersPaused
                    ? "Submit a dual-authorization request to lift the emergency pause on P2P transfers and withdrawals?"
                    : "IMMEDIATE ACTION: Pause ALL P2P transfers and withdrawals platform-wide right now?"
                )
              }
            >
              {transfersPaused ? "Request Unpause (Dual-Auth)" : "Emergency Pause Funds"}
            </Button>
            <Button
              type="button"
              variant={readonlyLockdown ? "outline" : "danger"}
              size="sm"
              loading={actionBusyKey === "toggle_readonly_lockdown"}
              disabled={actionBusyKey !== null}
              onClick={() =>
                void runContainmentAction(
                  "toggle_readonly_lockdown",
                  { action: "toggle_readonly_lockdown", enable: !readonlyLockdown },
                  readonlyLockdown
                    ? "Lift platform-wide Read-Only Lockdown and restore normal API writes?"
                    : "SEVERE BREACH MODE: Block ALL non-admin API writes platform-wide for up to 24h?"
                )
              }
            >
              {readonlyLockdown ? "Lift Read-Only Lockdown" : "Read-Only Lockdown"}
            </Button>
            {onOpenReconciliation && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={<ExternalLink size={13} />}
                onClick={onOpenReconciliation}
              >
                Open Reconciliation
              </Button>
            )}
          </div>
        </div>

        {/* Manual Instant Containment Form */}
        <div className={s.manualGrid}>
          <div>
            <div className={s.manualRow}>
              <input
                type="text"
                className={s.manualInput}
                placeholder="IP or /24 subnet (e.g. 198.51.100.7 or .0/24)"
                value={manualIp}
                onChange={(e) => setManualIp(e.target.value)}
                aria-label="IP address or /24 subnet to block"
              />
              <select
                className={s.manualSelect}
                value={manualIpHours}
                onChange={(e) => setManualIpHours(e.target.value)}
                aria-label="Block duration"
              >
                <option value="1">1h</option>
                <option value="24">24h</option>
                <option value="168">7d</option>
                <option value="720">30d</option>
              </select>
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={actionBusyKey === "manual:block_ip"}
                disabled={actionBusyKey !== null || !manualIp.trim()}
                icon={<Ban size={13} />}
                onClick={() => {
                  const target = manualIp.trim();
                  const hrs = Number(manualIpHours) || 24;
                  void runContainmentAction(
                    "manual:block_ip",
                    {
                      action: "block_ip",
                      ip: target,
                      durationHours: hrs,
                      reason: "Manual containment block from Admin Security Signals",
                    },
                    `Block IP ${target} across the platform for ${hrs} hour(s)?`
                  ).then((ok) => {
                    if (ok) setManualIp("");
                  });
                }}
              >
                Block IP
              </Button>
            </div>
            <p className={s.fieldHint}>
              Copy IPs from <strong>Top offending IPs</strong> (expand any signal below) or{" "}
              <strong>Recent security events</strong>. Use <code>.0/24</code> to block a whole
              datacenter/scraper range. Because attackers can switch VPN/proxy IPs, always pair IP
              blocks with <strong>Revoke</strong> / <strong>Freeze 24h</strong> on the account.
            </p>
          </div>
          <div>
            <div className={s.manualRow}>
              <input
                type="email"
                className={s.manualInput}
                placeholder="Compromised user email"
                value={manualEmail}
                onChange={(e) => setManualEmail(e.target.value)}
                aria-label="User email for instant containment"
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                loading={actionBusyKey === "manual:revoke"}
                disabled={actionBusyKey !== null || !manualEmail.trim().includes("@")}
                icon={<LogOut size={13} />}
                onClick={() => {
                  const target = manualEmail.trim().toLowerCase();
                  void runContainmentAction(
                    "manual:revoke",
                    {
                      action: "revoke_sessions",
                      email: target,
                      reason: "Manual session & PIN-unlock revocation from Admin",
                    },
                    `Revoke all active sessions & Wallet PIN unlock tokens for ${target}?`
                  );
                }}
              >
                Revoke
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={actionBusyKey === "manual:freeze"}
                disabled={actionBusyKey !== null || !manualEmail.trim().includes("@")}
                icon={<UserX size={13} />}
                onClick={() => {
                  const target = manualEmail.trim().toLowerCase();
                  void runContainmentAction(
                    "manual:freeze",
                    {
                      action: "freeze_account",
                      email: target,
                      durationHours: 24,
                      reason: "Manual 24h security freeze from Admin",
                    },
                    `Freeze ${target} for 24h and revoke all sessions immediately?`
                  ).then((ok) => {
                    if (ok) setManualEmail("");
                  });
                }}
              >
                Freeze 24h
              </Button>
            </div>
            <p className={s.fieldHint}>
              Stops compromised accounts even when they switch VPNs or devices: invalidates active
              sessions and Wallet PIN unlocks immediately.
            </p>
          </div>
        </div>

        {actionFeedback && (
          <p className={`${s.notice} ${actionFeedback.kind === "error" ? s.noticeError : s.noticeSuccess}`}>
            {actionFeedback.text}
          </p>
        )}
        {error && (
          <p className={`${s.notice} ${s.noticeError}`}>
            {error}
            {data ? ` (last synced ${formatTime(data.generatedAt)})` : ""}
          </p>
        )}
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
          every 30 seconds. Click any signal to view what it checks, top source IPs, and one-click mitigation controls.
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
                        <p className={`${s.mutedText} ${s.topIpsLabel}`}>
                          Top source IPs (last ~2h):
                        </p>
                        <ul className={s.ipList}>
                          {sig.topIps.map((row) => {
                            const blockingRule = findBlockingRule(row.ip, blockedIpSet);
                            const isBlocked = Boolean(blockingRule);
                            return (
                              <li key={row.ip}>
                                <span>
                                  {row.ip} × {row.count.toLocaleString()}
                                </span>
                                {isActionableIp(row.ip) && (
                                  <button
                                    type="button"
                                    className={`${s.actionBtn} ${s.actionBtnSm} ${isBlocked ? s.actionBtnOk : s.actionBtnDanger}`}
                                    disabled={actionBusyKey !== null}
                                    onClick={() =>
                                      void runContainmentAction(
                                        `${isBlocked ? "unblock" : "block"}:${blockingRule || row.ip}`,
                                        isBlocked
                                          ? { action: "unblock_ip", ip: blockingRule }
                                          : {
                                              action: "block_ip",
                                              ip: row.ip,
                                              durationHours: 24,
                                              reason: `High volume on ${sig.label} (${row.count} events)`,
                                            },
                                        isBlocked
                                          ? `Unblock ${blockingRule}?`
                                          : `Block IP ${row.ip} across rate-limited API endpoints for 24 hours?`
                                      )
                                    }
                                  >
                                    <Ban size={11} />
                                    <span>{isBlocked ? "Unblock" : "Block 24h"}</span>
                                  </button>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </>
                    )}
                    <div className={s.signalFooterActions}>
                      {sig.status !== "ok" && (
                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          loading={actionBusyKey === `ack:${sig.type}`}
                          disabled={actionBusyKey !== null}
                          icon={<CheckCircle2 size={13} />}
                          onClick={() =>
                            void runContainmentAction(
                              `ack:${sig.type}`,
                              { action: "acknowledge_signal", signalType: sig.type },
                              `Mark "${sig.label}" as investigated and reset its rolling 1h counter?`
                            )
                          }
                        >
                          Acknowledge &amp; Clear Alert
                        </Button>
                      )}
                      {sig.status === "critical" && !transfersPaused && (
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          loading={actionBusyKey === "emergency_pause"}
                          disabled={actionBusyKey !== null}
                          icon={<PauseCircle size={13} />}
                          onClick={() =>
                            void runContainmentAction(
                              "emergency_pause",
                              { action: "emergency_pause" },
                              `Critical alert "${sig.label}" active. Pause ALL P2P transfers & withdrawals immediately?`
                            )
                          }
                        >
                          Emergency Pause Funds
                        </Button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {/* Active IP Blocks */}
        {blockedIps.length > 0 && (
          <div className={s.blockedPanel}>
            <h3 className={`${s.eventsTitle} ${s.blockedPanelTitle}`}>
              Active IP Blocks ({blockedIps.length})
            </h3>
            <ul className={s.blockedList}>
              {blockedIps.map((entry) => (
                <li key={entry.ip} className={s.blockedItem}>
                  <div>
                    <span className={s.mono}><strong>{entry.ip}</strong></span>
                    <span className={s.mutedText}>
                      {" "}· {entry.reason} · expires {formatTime(entry.expiresAt)}
                    </span>
                  </div>
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    loading={actionBusyKey === `unblock:${entry.ip}`}
                    disabled={actionBusyKey !== null}
                    onClick={() =>
                      void runContainmentAction(
                        `unblock:${entry.ip}`,
                        { action: "unblock_ip", ip: entry.ip },
                        `Lift block on ${entry.ip}?`
                      )
                    }
                  >
                    Unblock
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}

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
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {(data?.recentEvents || []).map((ev, idx) => {
                  const canBlockIp = isActionableIp(ev.ip);
                  const blockingRule = findBlockingRule(ev.ip, blockedIpSet);
                  const isBlocked = Boolean(blockingRule);
                  const canActOnUser = Boolean(ev.email && ev.email.includes("@"));
                  return (
                    <tr key={`${ev.at}-${ev.type}-${idx}`}>
                      <td>{formatTime(ev.at)}</td>
                      <td>{ev.label}</td>
                      <td className={s.mono}>{ev.ip || "—"}</td>
                      <td className={s.mono}>{ev.email || "—"}</td>
                      <td className={s.mono}>
                        {[ev.path, ev.detail].filter(Boolean).join(" · ") || "—"}
                      </td>
                      <td>
                        <div className={s.rowActions}>
                          {canBlockIp && (
                            <Button
                              type="button"
                              variant={isBlocked ? "primary" : "danger"}
                              size="sm"
                              loading={actionBusyKey === `${isBlocked ? "unblock" : "block"}:${blockingRule || ev.ip}`}
                              disabled={actionBusyKey !== null}
                              icon={<Ban size={11} />}
                              title={isBlocked ? `Unblock ${blockingRule}` : "Block IP for 24h"}
                              onClick={() =>
                                void runContainmentAction(
                                  `${isBlocked ? "unblock" : "block"}:${blockingRule || ev.ip}`,
                                  isBlocked
                                    ? { action: "unblock_ip", ip: blockingRule }
                                    : {
                                        action: "block_ip",
                                        ip: ev.ip,
                                        durationHours: 24,
                                        reason: `${ev.label} (${ev.path || "api"})`,
                                      },
                                  isBlocked ? `Unblock ${blockingRule}?` : `Block IP ${ev.ip} for 24 hours?`
                                )
                              }
                            >
                              {isBlocked ? "Unblock" : "Block IP"}
                            </Button>
                          )}
                          {canActOnUser && (
                            <>
                              <Button
                                type="button"
                                variant="danger"
                                size="sm"
                                loading={actionBusyKey === `freeze:${ev.email}`}
                                disabled={actionBusyKey !== null}
                                icon={<UserX size={11} />}
                                title="Freeze account for 24h and revoke sessions"
                                onClick={() =>
                                  void runContainmentAction(
                                    `freeze:${ev.email}`,
                                    {
                                      action: "freeze_account",
                                      email: ev.email,
                                      durationHours: 24,
                                      reason: `Security signal: ${ev.label}`,
                                    },
                                    `Freeze ${ev.email} for 24h and force-revoke all active sessions?`
                                  )
                                }
                              >
                                Freeze 24h
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                loading={actionBusyKey === `revoke:${ev.email}`}
                                disabled={actionBusyKey !== null}
                                icon={<LogOut size={11} />}
                                title="Revoke active sessions immediately"
                                onClick={() =>
                                  void runContainmentAction(
                                    `revoke:${ev.email}`,
                                    {
                                      action: "revoke_sessions",
                                      email: ev.email,
                                      reason: `Security signal: ${ev.label}`,
                                    },
                                    `Force sign-out all active sessions for ${ev.email}?`
                                  )
                                }
                              >
                                Revoke
                              </Button>
                              {onInspectUser && (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  title="Inspect user account"
                                  onClick={() => onInspectUser(ev.email!)}
                                >
                                  Inspect
                                </Button>
                              )}
                            </>
                          )}
                          {!canBlockIp && !canActOnUser && <span className={s.mutedText}>—</span>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
