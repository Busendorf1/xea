"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Ban,
  Bookmark,
  CheckCircle2,
  ChevronRight,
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
import { useAdminDialog } from "@/components/ui/AdminDialog";
import { showAppleAlert } from "@/components/ui/AppleAlert";

export interface AdminBookmarkMessageLeanRow {
  id: string;
  ad_id: string;
  message: string;
  created_at: string;
}

export interface BookmarkModerationNoticeSummary {
  action: "message_deleted" | "suspended" | "perm_banned";
  banType: "message_deleted" | "temporary_suspension" | "permanent_ban";
  durationDays: number | null;
  restrictedUntil: string | null;
  reason: string;
  actionedAt: string;
  messageDeleted?: boolean;
}

export interface AdminBookmarkMessageDetail {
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
  bookmark_moderation_notice?: BookmarkModerationNoticeSummary | null;
}

export interface AdminBookmarkMessagesTabProps {
  onInspectAd: (adId: string) => void;
  onSelectUser?: (email: string) => void;
}

type ModerationFilter = "all" | "restricted";
type ModalActionView = "inspect" | "suspend" | "perm_ban";

const PAGE_SIZE = 50;
const DURATION_PRESETS = [1, 7, 14, 30];

function dedupLeanRowsClientSide(
  rows: AdminBookmarkMessageLeanRow[]
): AdminBookmarkMessageLeanRow[] {
  const seen = new Set<string>();
  const deduped: AdminBookmarkMessageLeanRow[] = [];
  for (const row of rows) {
    if (!row || !row.ad_id || !row.message) continue;
    const key = `${row.ad_id}::${String(row.message).trim().toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      id: String(row.id || ""),
      ad_id: String(row.ad_id),
      message: String(row.message),
      created_at: String(row.created_at || ""),
    });
  }
  return deduped;
}

function getRestrictionStatus(detail: AdminBookmarkMessageDetail): {
  kind: "active" | "suspended" | "perm_banned";
  label: string;
} {
  if (detail.bookmark_perm_banned) {
    return { kind: "perm_banned", label: "Perm Banned" };
  }
  if (detail.bookmark_restricted_until) {
    const untilMs = Date.parse(detail.bookmark_restricted_until);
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

  const [items, setItems] = useState<AdminBookmarkMessageLeanRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState<ModerationFilter>("all");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Lazy click-to-inspect detail modal state
  const [selectedRow, setSelectedRow] = useState<AdminBookmarkMessageLeanRow | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailData, setDetailData] = useState<AdminBookmarkMessageDetail | null>(null);
  const [modalView, setModalView] = useState<ModalActionView>("inspect");
  const [deleteReason, setDeleteReason] = useState("");
  const [suspendDays, setSuspendDays] = useState<number>(7);
  const [isCustomDays, setIsCustomDays] = useState(false);
  const [restrictionReason, setRestrictionReason] = useState("");
  const [alsoDeleteMessage, setAlsoDeleteMessage] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);

  const listAbortRef = useRef<AbortController | null>(null);
  const listSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailSeqRef = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 220);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    return () => {
      listAbortRef.current?.abort();
      detailAbortRef.current?.abort();
    };
  }, []);

  const fetchMessages = useCallback(
    async (targetPage: number, targetFilter: ModerationFilter, targetSearch: string, fresh = false) => {
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      const seq = ++listSeqRef.current;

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
        if (seq !== listSeqRef.current) return;

        if (!res.ok) {
          throw new Error(json?.error || "Failed to load bookmark messages.");
        }

        const deduped = dedupLeanRowsClientSide(Array.isArray(json.items) ? json.items : []);
        setItems(deduped);
        setHasMore(Boolean(json.hasMore));
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== listSeqRef.current) return;
        console.error("Failed to fetch bookmark messages:", err);
        setErrorMsg(err?.message || "Failed to fetch bookmark messages.");
      } finally {
        if (seq === listSeqRef.current) {
          setLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    fetchMessages(page, filter, debouncedSearch);
  }, [page, filter, debouncedSearch, fetchMessages]);

  const closeDetailModal = useCallback(() => {
    if (actionLoading) return;
    detailAbortRef.current?.abort();
    setSelectedRow(null);
    setDetailData(null);
    setDetailError(null);
    setDetailLoading(false);
    setModalView("inspect");
    setDeleteReason("");
  }, [actionLoading]);

  const loadMessageDetail = useCallback(
    async (row: AdminBookmarkMessageLeanRow, fresh = false) => {
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const seq = ++detailSeqRef.current;

      setDetailLoading(true);
      setDetailError(null);
      try {
        const qs = new URLSearchParams({
          mode: "detail",
          id: row.id,
          adId: row.ad_id,
        });
        if (fresh) qs.set("fresh", "true");

        const res = await fetch(`/api/admin/bookmark-messages?${qs.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const json = await res.json().catch(() => ({}));
        if (seq !== detailSeqRef.current) return;

        if (!res.ok || !json?.item) {
          throw new Error(json?.error || "Failed to load message details.");
        }
        setDetailData(json.item as AdminBookmarkMessageDetail);
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== detailSeqRef.current) return;
        console.error("Failed to load bookmark message detail:", err);
        setDetailError(err?.message || "Failed to load message details.");
      } finally {
        if (seq === detailSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    []
  );

  const handleOpenMessage = useCallback(
    (row: AdminBookmarkMessageLeanRow) => {
      setSelectedRow(row);
      setDetailData(null);
      setDetailError(null);
      setModalView("inspect");
      setDeleteReason("");
      setSuspendDays(7);
      setIsCustomDays(false);
      setRestrictionReason("");
      setAlsoDeleteMessage(true);
      void loadMessageDetail(row);
    },
    [loadMessageDetail]
  );

  const startModerationSubView = (mode: "suspend" | "perm_ban") => {
    setModalView(mode);
    setSuspendDays(7);
    setIsCustomDays(false);
    setRestrictionReason(
      mode === "perm_ban"
        ? "Permanent bookmark ban for abusive or offensive reminder messaging."
        : "Temporary bookmark suspension for policy-violating reminder message."
    );
    setAlsoDeleteMessage(true);
  };

  const handleDeleteMessage = async () => {
    if (!selectedRow || actionLoading) return;
    const emailLabel = detailData?.advertiser_email || "this advertiser";
    const confirmed = await confirmDialog(
      `Delete this bookmark sales message from ${emailLabel}?\n\n"${selectedRow.message}"`,
      "Delete Bookmark Message",
      true
    );
    if (!confirmed) return;

    setActionLoading("delete");
    try {
      const res = await fetch("/api/admin/bookmark-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_message",
          messageId: selectedRow.id,
          adId: detailData?.ad_id || selectedRow.ad_id,
          advertiserEmail: detailData?.advertiser_email || undefined,
          message: selectedRow.message,
          reason: deleteReason.trim() || undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || "Failed to delete bookmark message.");
      }
      showAppleAlert(json.message || "Bookmark message deleted.", "success");
      setSelectedRow(null);
      setDetailData(null);
      setModalView("inspect");
      fetchMessages(page, filter, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Failed to delete bookmark message.", "Error");
    } finally {
      setActionLoading(null);
    }
  };

  const handleLiftRestriction = async () => {
    if (!detailData || actionLoading) return;
    const confirmed = await confirmDialog(
      `Restore bookmark sending and saving privileges for ${detailData.advertiser_email}?`,
      "Lift Bookmark Restriction",
      false
    );
    if (!confirmed) return;

    setActionLoading("lift");
    try {
      const res = await fetch("/api/admin/bookmark-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "lift_bookmark_restriction",
          advertiserEmail: detailData.advertiser_email,
          adId: detailData.ad_id,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || "Failed to lift restriction.");
      }
      showAppleAlert(json.message || "Bookmark restriction lifted.", "success");
      if (selectedRow) {
        void loadMessageDetail(selectedRow, true);
      }
      fetchMessages(page, filter, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Failed to lift restriction.", "Error");
    } finally {
      setActionLoading(null);
    }
  };

  const handleSubmitRestriction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detailData || actionLoading || (modalView !== "suspend" && modalView !== "perm_ban")) {
      return;
    }

    const cleanReason = restrictionReason.trim();
    if (!cleanReason) {
      await alertDialog("Please provide a moderation reason.", "Validation Error");
      return;
    }

    const clampedDays = Math.min(365, Math.max(1, Math.floor(Number(suspendDays) || 7)));
    const mode = modalView;

    setActionLoading(mode);
    try {
      const res = await fetch("/api/admin/bookmark-messages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: mode === "perm_ban" ? "perm_ban_bookmark_user" : "suspend_bookmark_user",
          advertiserEmail: detailData.advertiser_email,
          days: mode === "suspend" ? clampedDays : undefined,
          reason: cleanReason,
          alsoDeleteMessage,
          messageId: detailData.id,
          adId: detailData.ad_id,
          message: detailData.message,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json?.error || "Failed to apply bookmark restriction.");
      }
      showAppleAlert(
        json.message ||
          (mode === "perm_ban"
            ? `Permanently banned ${detailData.advertiser_email} from bookmarks.`
            : `Suspended ${detailData.advertiser_email} for ${clampedDays} days.`),
        "success"
      );
      if (alsoDeleteMessage) {
        setSelectedRow(null);
        setDetailData(null);
      } else if (selectedRow) {
        void loadMessageDetail(selectedRow, true);
      }
      setModalView("inspect");
      fetchMessages(page, filter, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Failed to apply bookmark restriction.", "Error");
    } finally {
      setActionLoading(null);
    }
  };

  const restrictionStatus = detailData ? getRestrictionStatus(detailData) : null;
  const isRestricted = Boolean(restrictionStatus && restrictionStatus.kind !== "active");

  return (
    <>
      <div>
        <h1 className={styles.sectionTitle}>Bookmark Sales Messages Moderation</h1>
        <p className={styles.sectionSubtitle}>
          Scan reminder messages quickly ({PAGE_SIZE} per page). Click any message to load advertiser details, inspect the ad, delete the message, or suspend/ban bookmark access.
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
          <div className={styles.bookmarkLeanList}>
            {items.map((msg) => (
              <button
                key={`${msg.id || msg.ad_id}-${msg.created_at}`}
                type="button"
                onClick={() => handleOpenMessage(msg)}
                className={styles.bookmarkLeanRow}
              >
                <span className={styles.bookmarkLeanMessageText}>{msg.message}</span>
                <ChevronRight size={16} className={styles.bookmarkLeanChevron} />
              </button>
            ))}
          </div>

          {(page > 0 || hasMore) && (
            <div className={styles.bookmarkPagerRow}>
              <span className={styles.cardMeta}>
                Page <strong>{page + 1}</strong> · Showing {items.length} message
                {items.length === 1 ? "" : "s"}
              </span>
              <div className={styles.paginationGroup}>
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.max(0, p - 1))}
                  disabled={page === 0}
                  className={`${styles.btnAction} ${styles.paginationBtn}`}
                >
                  Prev
                </button>
                <button
                  type="button"
                  onClick={() => setPage((p) => p + 1)}
                  disabled={!hasMore}
                  className={`${styles.btnAction} ${styles.paginationBtn}`}
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {selectedRow && (
        <div
          role="presentation"
          className={styles.modalOverlay}
          onClick={closeDetailModal}
        >
          <div className={styles.modalContent} onClick={(e) => e.stopPropagation()}>
            <div className={styles.modalHeader}>
              <h3 className={styles.modalTitle}>
                {modalView === "perm_ban" ? (
                  <>
                    <Ban size={18} />
                    <span>Permanent Bookmark Ban</span>
                  </>
                ) : modalView === "suspend" ? (
                  <>
                    <Clock size={18} />
                    <span>Suspend Bookmark Privileges</span>
                  </>
                ) : (
                  <>
                    <Bookmark size={18} />
                    <span>Bookmark Message Details</span>
                  </>
                )}
              </h3>
              <button
                type="button"
                className={styles.btnClose}
                onClick={closeDetailModal}
                disabled={Boolean(actionLoading)}
                aria-label="Close modal"
              >
                <XCircle size={20} />
              </button>
            </div>

            {modalView === "inspect" ? (
              <>
                <div className={styles.modalBody}>
                  <div className={styles.reportReasonBox}>
                    <strong className={styles.textForeground}>Sales Reminder Message:</strong>{" "}
                    {detailData?.message || selectedRow.message}
                  </div>

                  {detailLoading ? (
                    <div className={styles.loadingText}>Loading advertiser &amp; ad details...</div>
                  ) : detailError ? (
                    <div className={styles.statusAlertDanger}>
                      {detailError}{" "}
                      <button
                        type="button"
                        onClick={() => void loadMessageDetail(selectedRow, true)}
                        className={styles.btnAction}
                      >
                        Retry
                      </button>
                    </div>
                  ) : detailData ? (
                    <>
                      <div className={styles.bookmarkDetailMetaGrid}>
                        <div>
                          <strong>Status: </strong>
                          <span
                            className={
                              restrictionStatus?.kind === "perm_banned"
                                ? styles.reportStatusActionTaken
                                : restrictionStatus?.kind === "suspended"
                                  ? styles.reportStatusPending
                                  : styles.ticketBadgeClosed
                            }
                          >
                            {restrictionStatus?.label}
                          </span>
                        </div>
                        <div>
                          <strong>Advertiser: </strong>
                          {onSelectUser ? (
                            <button
                              type="button"
                              onClick={() => onSelectUser(detailData.advertiser_email)}
                              className={styles.inspectAdLink}
                            >
                              {detailData.advertiser_email}
                            </button>
                          ) : (
                            <span className={styles.textForeground}>{detailData.advertiser_email}</span>
                          )}
                        </div>
                        <div>
                          <strong>Ad ID: </strong>
                          <button
                            type="button"
                            onClick={() => {
                              const targetAdId = detailData.ad_id;
                              setSelectedRow(null);
                              setDetailData(null);
                              onInspectAd(targetAdId);
                            }}
                            className={styles.inspectAdLink}
                          >
                            {detailData.ad_id}
                          </button>
                        </div>
                        <div>
                          <strong>Sent: </strong>
                          <span className={styles.textForeground}>
                            {formatDateTime(detailData.created_at)}
                          </span>
                        </div>
                        <div>
                          <strong>Campaign: </strong>
                          <span className={styles.textForeground}>
                            {detailData.ad_status ? detailData.ad_status.toUpperCase() : "UNKNOWN"}
                          </span>
                        </div>
                        <div>
                          <strong>Bookmarks: </strong>
                          <span className={styles.textForeground}>
                            {Number(detailData.bookmark_count || 0).toLocaleString()}
                          </span>
                        </div>
                      </div>

                      {detailData.ad_content_preview && (
                        <div className={styles.adminCls_77}>
                          <strong>Ad Preview:</strong> {detailData.ad_content_preview}
                        </div>
                      )}

                      {isRestricted && detailData.bookmark_restriction_reason && (
                        <div className={styles.statusAlertDanger}>
                          <strong>Restriction Reason:</strong> {detailData.bookmark_restriction_reason}
                        </div>
                      )}

                      <div className={styles.formGroup}>
                        <label className={styles.formLabel}>
                          Deletion Reason Shown on Ad Card (Optional)
                        </label>
                        <input
                          type="text"
                          value={deleteReason}
                          onChange={(e) => setDeleteReason(e.target.value)}
                          placeholder="e.g., Abusive, misleading, or policy-violating reminder message."
                          className={styles.inputField}
                        />
                      </div>
                    </>
                  ) : null}
                </div>

                <div className={`${styles.modalFooter} ${styles.adminCls_95}`}>
                  <button
                    type="button"
                    onClick={() => {
                      const targetAdId = detailData?.ad_id || selectedRow.ad_id;
                      setSelectedRow(null);
                      setDetailData(null);
                      onInspectAd(targetAdId);
                    }}
                    disabled={Boolean(actionLoading)}
                    className={styles.btnAction}
                  >
                    <Eye size={14} />
                    <span>Inspect Ad</span>
                  </button>

                  <a
                    href={`/ad/${detailData?.ad_id || selectedRow.ad_id}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.btnAction}
                  >
                    <ExternalLink size={14} />
                    <span>Open Ad Page</span>
                  </a>

                  <button
                    type="button"
                    onClick={() => void handleDeleteMessage()}
                    disabled={Boolean(actionLoading)}
                    className={`${styles.btnAction} ${styles.btnDanger}`}
                  >
                    {actionLoading === "delete" ? (
                      <span className={styles.btnSpinner} />
                    ) : (
                      <Trash2 size={14} />
                    )}
                    <span>{actionLoading === "delete" ? "Deleting..." : "Delete Message"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => startModerationSubView("suspend")}
                    disabled={Boolean(actionLoading) || !detailData}
                    className={styles.btnAction}
                  >
                    <Clock size={14} />
                    <span>Suspend Bookmarks</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => startModerationSubView("perm_ban")}
                    disabled={Boolean(actionLoading) || !detailData}
                    className={`${styles.btnAction} ${styles.btnDanger}`}
                  >
                    <Ban size={14} />
                    <span>Permanent Bookmark Ban</span>
                  </button>

                  {isRestricted && detailData && (
                    <button
                      type="button"
                      onClick={() => void handleLiftRestriction()}
                      disabled={Boolean(actionLoading)}
                      className={`${styles.btnAction} ${styles.btnSuccess}`}
                    >
                      {actionLoading === "lift" ? (
                        <span className={styles.btnSpinner} />
                      ) : (
                        <ShieldCheck size={14} />
                      )}
                      <span>{actionLoading === "lift" ? "Lifting..." : "Lift Restriction"}</span>
                    </button>
                  )}
                </div>
              </>
            ) : (
              <form onSubmit={handleSubmitRestriction}>
                <div className={styles.modalBody}>
                  <div className={styles.userBannerBox}>
                    <span className={styles.userBannerLabel}>Advertiser:</span>
                    <span className={styles.userBannerEmail}>
                      {detailData?.advertiser_email}
                    </span>
                  </div>

                  <div className={styles.reportReasonBox}>
                    <strong className={styles.textForeground}>Flagged Message:</strong>{" "}
                    {detailData?.message || selectedRow.message}
                  </div>

                  {modalView === "suspend" && (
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
                    <label className={styles.formLabel}>Reason (Required — shown on Ad Card)</label>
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
                    onClick={() => setModalView("inspect")}
                    disabled={Boolean(actionLoading)}
                    className={styles.btnAction}
                  >
                    Back
                  </button>
                  <button
                    type="submit"
                    disabled={Boolean(actionLoading)}
                    className={`${styles.btnAction} ${styles.btnDanger}`}
                  >
                    {actionLoading ? (
                      <span className={styles.btnSpinner} />
                    ) : (
                      <CheckCircle2 size={14} />
                    )}
                    <span>
                      {actionLoading
                        ? "Applying..."
                        : modalView === "perm_ban"
                          ? "Confirm Permanent Ban"
                          : "Confirm Suspension"}
                    </span>
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </>
  );
});

export default AdminBookmarkMessagesTab;
