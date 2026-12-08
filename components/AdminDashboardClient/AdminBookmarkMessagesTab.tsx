"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Ban,
  Bookmark,
  CheckCircle2,
  Clock,
  ExternalLink,
  Eye,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import styles from "./adminStyles";
import { AdminPagination } from "./AdminPagination";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import { showAppleAlert } from "@/components/ui/AppleAlert";

export interface AdminBookmarkMessageRow {
  id: string;
  ad_id: string;
  advertiser_email: string;
  message: string;
  created_at: string;
  ad_status?: string | null;
  ad_content_preview?: string | null;
  bookmark_count?: number;
  bookmark_restricted_until?: string | null;
  bookmark_perm_banned?: boolean;
  bookmark_restriction_reason?: string | null;
}

export interface AdminBookmarkMessagesTabProps {
  onInspectAd: (adId: string) => void;
  onSelectUser?: (email: string) => void;
}

type ModerationFilter = "all" | "restricted";
type ModerationModalMode = "suspend" | "perm_ban";

const PAGE_SIZE = 20;
const DURATION_PRESETS = [1, 7, 14, 30];

function dedupRowsClientSide(rows: AdminBookmarkMessageRow[]): AdminBookmarkMessageRow[] {
  const seen = new Set<string>();
  const deduped: AdminBookmarkMessageRow[] = [];
  for (const row of rows) {
    if (!row || !row.ad_id) continue;
    const key = `${row.ad_id}::${String(row.advertiser_email || "").trim().toLowerCase()}::${String(row.message || "").trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(row);
  }
  return deduped;
}

function getRestrictionStatus(row: AdminBookmarkMessageRow): {
  kind: "active" | "suspended" | "perm_banned";
  label: string;
} {
  if (row.bookmark_perm_banned) {
    return { kind: "perm_banned", label: "Perm Banned" };
  }
  if (row.bookmark_restricted_until) {
    const untilMs = Date.parse(row.bookmark_restricted_until);
    if (Number.isFinite(untilMs) && untilMs > Date.now()) {
      const formatted = new Date(untilMs).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
      });
      return { kind: "suspended", label: `Suspended until ${formatted}` };
    }
  }
  return { kind: "active", label: "Active" };
}

function formatDateTime(raw: string): string {
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw || "N/A";
  return new Date(ms).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export const AdminBookmarkMessagesTab = React.memo(function AdminBookmarkMessagesTab({
  onInspectAd,
  onSelectUser,
}: AdminBookmarkMessagesTabProps) {
  const { alertDialog, confirmDialog } = useAdminDialog();

  const [items, setItems] = useState<AdminBookmarkMessageRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState<ModerationFilter>("all");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [actionLoadingKey, setActionLoadingKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Moderation modal state (Suspend or Permanent Ban)
  const [modalTarget, setModalTarget] = useState<{
    mode: ModerationModalMode;
    row: AdminBookmarkMessageRow;
  } | null>(null);
  const [suspendDays, setSuspendDays] = useState<number>(7);
  const [isCustomDays, setIsCustomDays] = useState(false);
  const [restrictionReason, setRestrictionReason] = useState("");
  const [alsoDeleteMessage, setAlsoDeleteMessage] = useState(true);
  const [modalSubmitting, setModalSubmitting] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 220);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const fetchMessages = useCallback(
    async (targetPage: number, targetFilter: ModerationFilter, targetSearch: string, fresh = false) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++reqSeqRef.current;

      setLoading(true);
      setErrorMsg(null);
      try {
        const qs = new URLSearchParams({
          page: String(targetPage),
          filter: targetFilter,
          search: targetSearch,
        });
        if (fresh) qs.set("fresh", "true");

        const res = await fetch(`/api/admin/bookmark-messages?${qs.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const json = await res.json().catch(() => ({}));
        if (seq !== reqSeqRef.current) return;

        if (!res.ok) {
          throw new Error(json?.error || "Failed to load bookmark messages.");
        }

        const deduped = dedupRowsClientSide(Array.isArray(json.items) ? json.items : []);
        setItems(deduped);
        setTotal(Number(json.total ?? deduped.length));
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== reqSeqRef.current) return;
        console.error("Failed to fetch bookmark messages:", err);
        setErrorMsg(err?.message || "Failed to fetch bookmark messages.");
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    fetchMessages(page, filter, debouncedSearch);
  }, [page, filter, debouncedSearch, fetchMessages]);

  const openModerationModal = (mode: ModerationModalMode, row: AdminBookmarkMessageRow) => {
    setModalTarget({ mode, row });
    setSuspendDays(7);
    setIsCustomDays(false);
    setRestrictionReason(
      mode === "perm_ban"
        ? "Permanent bookmark ban for abusive or offensive reminder messaging."
        : "Temporary bookmark suspension for policy-violating reminder message."
    );
    setAlsoDeleteMessage(true);
  };

  const handleDeleteMessage = async (row: AdminBookmarkMessageRow) => {
    if (actionLoadingKey) return;
    const confirmed = await confirmDialog(
      `Delete this bookmark sales message from ${row.advertiser_email}?\n\n"${row.message}"`,
      "Delete Bookmark Message",
      true
    );
    if (!confirmed) return;

    const key = `delete-${row.id || row.ad_id}`;
    setActionLoadingKey(key);
    try {
      const res = await fetch("/api/admin/bookmark-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_message",
          messageId: row.id,
          adId: row.ad_id,
          advertiserEmail: row.advertiser_email,
          message: row.message,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || "Failed to delete bookmark message.");
      }
      showAppleAlert(json.message || "Bookmark message deleted.", "success");
      fetchMessages(page, filter, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Failed to delete bookmark message.", "Error");
    } finally {
      setActionLoadingKey(null);
    }
  };

  const handleLiftRestriction = async (row: AdminBookmarkMessageRow) => {
    if (actionLoadingKey) return;
    const confirmed = await confirmDialog(
      `Restore bookmark sending and saving privileges for ${row.advertiser_email}?`,
      "Lift Bookmark Restriction",
      false
    );
    if (!confirmed) return;

    const key = `lift-${row.advertiser_email}`;
    setActionLoadingKey(key);
    try {
      const res = await fetch("/api/admin/bookmark-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "lift_bookmark_restriction",
          advertiserEmail: row.advertiser_email,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || "Failed to lift restriction.");
      }
      showAppleAlert(json.message || "Bookmark restriction lifted.", "success");
      fetchMessages(page, filter, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Failed to lift restriction.", "Error");
    } finally {
      setActionLoadingKey(null);
    }
  };

  const handleSubmitModerationModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modalTarget || modalSubmitting) return;

    const cleanReason = restrictionReason.trim();
    if (!cleanReason) {
      await alertDialog("Please provide a moderation reason.", "Validation Error");
      return;
    }

    const clampedDays = Math.min(365, Math.max(1, Math.floor(Number(suspendDays) || 7)));
    const { mode, row } = modalTarget;

    setModalSubmitting(true);
    try {
      const res = await fetch("/api/admin/bookmark-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: mode === "perm_ban" ? "perm_ban_bookmark_user" : "suspend_bookmark_user",
          advertiserEmail: row.advertiser_email,
          days: mode === "suspend" ? clampedDays : undefined,
          reason: cleanReason,
          alsoDeleteMessage,
          messageId: row.id,
          adId: row.ad_id,
          message: row.message,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || "Failed to apply bookmark restriction.");
      }
      showAppleAlert(
        json.message ||
          (mode === "perm_ban"
            ? `Permanently banned ${row.advertiser_email} from bookmarks.`
            : `Suspended ${row.advertiser_email} for ${clampedDays} days.`),
        "success"
      );
      setModalTarget(null);
      fetchMessages(page, filter, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Failed to apply bookmark restriction.", "Error");
    } finally {
      setModalSubmitting(false);
    }
  };

  return (
    <>
      <div>
        <h1 className={styles.sectionTitle}>Bookmark Sales Messages Moderation</h1>
        <p className={styles.sectionSubtitle}>
          Inspect advertiser reminder broadcasts sent to bookmarked users, delete abusive messages, and suspend or permanently ban offending advertisers from bookmarking.
        </p>
      </div>

      <div className={styles.adminCls_62}>
        <div className={styles.adminCls_63}>
          <Search className={styles.adminCls_64} size={16} />
          <input
            type="text"
            placeholder="Search by exact Ad ID (UUID) or Advertiser Email..."
            value={searchInput}
            onChange={(e) => {
              setSearchInput(e.target.value);
              setPage(0);
            }}
            className={`${styles.inputField} ${styles.adminCls_65}`}
          />
        </div>

        <div className={styles.adminCls_97}>
          <button
            type="button"
            onClick={() => {
              setFilter("all");
              setPage(0);
            }}
            className={`${styles.btnAction} ${filter === "all" ? styles.btnPrimary : ""}`}
          >
            All Messages
          </button>
          <button
            type="button"
            onClick={() => {
              setFilter("restricted");
              setPage(0);
            }}
            className={`${styles.btnAction} ${filter === "restricted" ? styles.btnPrimary : ""}`}
          >
            Restricted Advertisers
          </button>
          <button
            type="button"
            onClick={() => fetchMessages(page, filter, debouncedSearch, true)}
            disabled={loading}
            className={styles.btnAction}
            title="Refresh bookmark messages"
          >
            <RefreshCw size={14} className={loading ? styles.spin : ""} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {errorMsg && <div className={styles.statusAlertDanger}>{errorMsg}</div>}

      {loading ? (
        <div className={styles.loadingText}>Fetching bookmark sales messages...</div>
      ) : items.length === 0 ? (
        <div className={styles.emptyText}>
          <Bookmark size={28} />
          <span>No bookmark sales messages match the current filter.</span>
        </div>
      ) : (
        <>
          <div className={styles.cardsGrid}>
            {items.map((msg) => {
              const status = getRestrictionStatus(msg);
              const isRestricted = status.kind !== "active";
              const statusBadgeClass =
                status.kind === "perm_banned"
                  ? styles.reportStatusActionTaken
                  : status.kind === "suspended"
                    ? styles.reportStatusPending
                    : styles.ticketBadgeClosed;

              return (
                <div
                  key={`${msg.id || msg.ad_id}-${msg.created_at}`}
                  className={styles.cardItem}
                >
                  <div className={styles.cardHeader}>
                    <div>
                      <h3 className={styles.cardTitle}>
                        Ad ID:{" "}
                        <button
                          type="button"
                          onClick={() => onInspectAd(msg.ad_id)}
                          className={styles.inspectAdLink}
                          title="Inspect ad details"
                        >
                          {msg.ad_id}
                        </button>
                      </h3>
                      <span className={styles.cardMeta}>
                        Advertiser:{" "}
                        {onSelectUser ? (
                          <button
                            type="button"
                            onClick={() => onSelectUser(msg.advertiser_email)}
                            className={styles.inspectAdLink}
                            title="Open user operations modal"
                          >
                            {msg.advertiser_email}
                          </button>
                        ) : (
                          <strong className={styles.textForeground}>{msg.advertiser_email}</strong>
                        )}{" "}
                        · Sent {formatDateTime(msg.created_at)}
                        {msg.ad_status ? ` · Campaign: ${msg.ad_status.toUpperCase()}` : ""}
                        {typeof msg.bookmark_count === "number"
                          ? ` · ${msg.bookmark_count.toLocaleString()} bookmarks`
                          : ""}
                      </span>
                    </div>

                    <span className={statusBadgeClass}>{status.label}</span>
                  </div>

                  <div className={`${styles.cardBody} ${styles.adminCls_92}`}>
                    <div className={styles.reportReasonBox}>
                      <strong className={styles.textForeground}>Sales Reminder Message:</strong>{" "}
                      {msg.message}
                    </div>

                    {msg.ad_content_preview && (
                      <div className={styles.adminCls_77}>
                        <strong>Ad Preview:</strong> {msg.ad_content_preview}
                      </div>
                    )}

                    {isRestricted && msg.bookmark_restriction_reason && (
                      <div className={styles.statusAlertDanger}>
                        <strong>Restriction Reason:</strong> {msg.bookmark_restriction_reason}
                      </div>
                    )}
                  </div>

                  <div className={`${styles.cardFooter} ${styles.adminCls_95}`}>
                    <button
                      type="button"
                      onClick={() => onInspectAd(msg.ad_id)}
                      disabled={Boolean(actionLoadingKey)}
                      className={styles.btnAction}
                    >
                      <Eye size={14} />
                      <span>Inspect Ad</span>
                    </button>

                    <a
                      href={`/ad/${msg.ad_id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={styles.btnAction}
                    >
                      <ExternalLink size={14} />
                      <span>Open Ad Page</span>
                    </a>

                    <button
                      type="button"
                      onClick={() => handleDeleteMessage(msg)}
                      disabled={Boolean(actionLoadingKey)}
                      className={`${styles.btnAction} ${styles.btnDanger}`}
                    >
                      {actionLoadingKey === `delete-${msg.id || msg.ad_id}` ? (
                        <span className={styles.btnSpinner} />
                      ) : (
                        <Trash2 size={14} />
                      )}
                      <span>
                        {actionLoadingKey === `delete-${msg.id || msg.ad_id}`
                          ? "Deleting..."
                          : "Delete Message"}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => openModerationModal("suspend", msg)}
                      disabled={Boolean(actionLoadingKey)}
                      className={styles.btnAction}
                    >
                      <Clock size={14} />
                      <span>Suspend Bookmarks</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => openModerationModal("perm_ban", msg)}
                      disabled={Boolean(actionLoadingKey)}
                      className={`${styles.btnAction} ${styles.btnDanger}`}
                    >
                      <Ban size={14} />
                      <span>Permanent Bookmark Ban</span>
                    </button>

                    {isRestricted && (
                      <button
                        type="button"
                        onClick={() => handleLiftRestriction(msg)}
                        disabled={Boolean(actionLoadingKey)}
                        className={`${styles.btnAction} ${styles.btnSuccess}`}
                      >
                        {actionLoadingKey === `lift-${msg.advertiser_email}` ? (
                          <span className={styles.btnSpinner} />
                        ) : (
                          <ShieldCheck size={14} />
                        )}
                        <span>
                          {actionLoadingKey === `lift-${msg.advertiser_email}`
                            ? "Lifting..."
                            : "Lift Restriction"}
                        </span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <AdminPagination
            currentPage={page}
            setCurrentPage={setPage}
            totalCount={total}
            limit={PAGE_SIZE}
          />
        </>
      )}

      {modalTarget && (
        <div
          role="presentation"
          className={styles.modalOverlay}
          onClick={() => !modalSubmitting && setModalTarget(null)}
        >
          <div className={styles.modalContent} onClick={(e) => e.stopPropagation()}>
            <div className={styles.modalHeader}>
              <h3 className={styles.modalTitle}>
                {modalTarget.mode === "perm_ban" ? (
                  <>
                    <Ban size={18} />
                    <span>Permanent Bookmark Ban</span>
                  </>
                ) : (
                  <>
                    <Clock size={18} />
                    <span>Suspend Bookmark Privileges</span>
                  </>
                )}
              </h3>
              <button
                type="button"
                className={styles.btnClose}
                onClick={() => !modalSubmitting && setModalTarget(null)}
                aria-label="Close modal"
              >
                <XCircle size={20} />
              </button>
            </div>

            <form onSubmit={handleSubmitModerationModal}>
              <div className={styles.modalBody}>
                <div className={styles.userBannerBox}>
                  <span className={styles.userBannerLabel}>Advertiser:</span>
                  <span className={styles.userBannerEmail}>
                    {modalTarget.row.advertiser_email}
                  </span>
                </div>

                <div className={styles.reportReasonBox}>
                  <strong className={styles.textForeground}>Flagged Message:</strong>{" "}
                  {modalTarget.row.message}
                </div>

                {modalTarget.mode === "suspend" && (
                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Suspension Duration</label>
                    <div className={styles.suspensionButtonGroup}>
                      {DURATION_PRESETS.map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => {
                            setIsCustomDays(false);
                            setSuspendDays(d);
                          }}
                          className={`${styles.btnAction} ${
                            !isCustomDays && suspendDays === d ? styles.btnPrimary : ""
                          }`}
                        >
                          {d}d
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => setIsCustomDays(true)}
                        className={`${styles.btnAction} ${isCustomDays ? styles.btnPrimary : ""}`}
                      >
                        Custom
                      </button>
                    </div>

                    {isCustomDays && (
                      <div className={styles.mtSm}>
                        <input
                          type="number"
                          min={1}
                          max={365}
                          value={suspendDays}
                          onChange={(e) => setSuspendDays(Number(e.target.value))}
                          className={styles.inputField}
                          placeholder="Enter days (1 - 365)"
                        />
                      </div>
                    )}
                    <span className={styles.formHelperText}>
                      User will be blocked from sending bookmark messages and adding new bookmarks for{" "}
                      {Math.min(365, Math.max(1, Math.floor(Number(suspendDays) || 7)))} day(s).
                    </span>
                  </div>
                )}

                <div className={styles.formGroup}>
                  <label className={styles.formLabel}>Reason (Required)</label>
                  <textarea
                    rows={3}
                    value={restrictionReason}
                    onChange={(e) => setRestrictionReason(e.target.value)}
                    placeholder="Enter reason for bookmark restriction..."
                    className={styles.textareaField}
                    required
                  />
                </div>

                <label className={styles.optionLabel}>
                  <input
                    type="checkbox"
                    checked={alsoDeleteMessage}
                    onChange={(e) => setAlsoDeleteMessage(e.target.checked)}
                  />
                  <span>Also delete this message</span>
                </label>
              </div>

              <div className={styles.modalFooter}>
                <button
                  type="button"
                  onClick={() => setModalTarget(null)}
                  disabled={modalSubmitting}
                  className={styles.btnAction}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={modalSubmitting}
                  className={`${styles.btnAction} ${styles.btnDanger}`}
                >
                  {modalSubmitting ? (
                    <span className={styles.btnSpinner} />
                  ) : (
                    <CheckCircle2 size={14} />
                  )}
                  <span>
                    {modalSubmitting
                      ? "Applying..."
                      : modalTarget.mode === "perm_ban"
                        ? "Confirm Permanent Ban"
                        : "Confirm Suspension"}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
});

export default AdminBookmarkMessagesTab;
