"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArchiveRestore,
  Clock,
  Eye,
  Layers,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  XCircle,
} from "lucide-react";
import styles from "./adminStyles";
import Button from "@/components/ui/Button";
import { useAdminDialog } from "@/components/ui/AdminDialog";
import { showAppleAlert } from "@/components/ui/AppleAlert";

export interface RecoveryStorageRef {
  bucket: string;
  path: string;
}

export interface RecoveryTrashRow {
  id: string;
  batch_id: string;
  action_type: string;
  source_table: string;
  source_id: string;
  user_email: string | null;
  title: string | null;
  storage_objects: RecoveryStorageRef[];
  restore_mode: string;
  deleted_by: string | null;
  reason: string | null;
  deleted_at: string;
  expires_at: string;
  restored_at: string | null;
  restored_by: string | null;
}

export interface RecoveryTrashDetail extends RecoveryTrashRow {
  row_data: Record<string, unknown>;
  related_rows: Array<{ table: string; rows: Record<string, unknown>[] }>;
}

const ACTION_FILTERS = [
  { id: "all", label: "All Actions" },
  { id: "cron_expiry", label: "Cron & Expiries" },
  { id: "dormancy", label: "Dormancy & Resets" },
  { id: "user_cancel", label: "User Cancels" },
  { id: "deactivation", label: "Account Deactivations" },
  { id: "admin_delete", label: "Admin Deletes" },
  { id: "reports", label: "Report Bans/Actions" },
];

function formatDateTime(raw?: string | null): string {
  if (!raw) return "N/A";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  return new Date(ms).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getDaysLeftLabel(expiresAt: string): string {
  const diffMs = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "Due for purge";
  const days = Math.ceil(diffMs / 86_400_000);
  return `${days}d left`;
}

export const AdminRecoveryTab = React.memo(function AdminRecoveryTab() {
  const { alertDialog, confirmDialog } = useAdminDialog();

  const [items, setItems] = useState<RecoveryTrashRow[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [page, setPage] = useState(0);
  const [status, setStatus] = useState<"pending" | "restored" | "all">("pending");
  const [actionGroup, setActionGroup] = useState("all");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [actionKey, setActionKey] = useState<string | null>(null);

  // Lazy snapshot inspector modal
  const [inspectItem, setInspectItem] = useState<RecoveryTrashRow | null>(null);
  const [inspectDetail, setInspectDetail] = useState<RecoveryTrashDetail | null>(null);
  const [inspectLoading, setInspectLoading] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput.trim()), 220);
    return () => clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const fetchItems = useCallback(
    async (
      targetPage: number,
      targetStatus: "pending" | "restored" | "all",
      targetGroup: string,
      targetSearch: string,
      fresh = false
    ) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++reqSeqRef.current;

      setLoading(true);
      setErrorMsg(null);
      try {
        const qs = new URLSearchParams({
          page: String(targetPage),
          status: targetStatus,
          actionGroup: targetGroup,
          search: targetSearch,
        });
        if (fresh) qs.set("fresh", "true");

        const res = await fetch(`/api/admin/recovery?${qs.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        const json = await res.json().catch(() => ({}));
        if (seq !== reqSeqRef.current) return;

        if (!res.ok) {
          throw new Error(json?.error || "Failed to load recovery records.");
        }

        setItems(Array.isArray(json.items) ? json.items : []);
        setHasMore(Boolean(json.hasMore));
      } catch (err: any) {
        if (err?.name === "AbortError" || seq !== reqSeqRef.current) return;
        setErrorMsg(err?.message || "Failed to fetch recovery records.");
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    void fetchItems(page, status, actionGroup, debouncedSearch);
  }, [page, status, actionGroup, debouncedSearch, fetchItems]);

  useEffect(() => {
    const onAdminRefresh = (e: Event) => {
      if ((e as CustomEvent<{ tab?: string }>).detail?.tab === "recovery") {
        void fetchItems(page, status, actionGroup, debouncedSearch, true);
      }
    };
    window.addEventListener("paayh:admin-refresh", onAdminRefresh);
    return () => window.removeEventListener("paayh:admin-refresh", onAdminRefresh);
  }, [page, status, actionGroup, debouncedSearch, fetchItems]);

  const handleOpenInspect = async (row: RecoveryTrashRow) => {
    setInspectItem(row);
    setInspectDetail(null);
    setInspectLoading(true);
    try {
      const res = await fetch(
        `/api/admin/recovery?mode=detail&id=${encodeURIComponent(row.id)}`,
        { cache: "no-store" }
      );
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.item) {
        throw new Error(json?.error || "Failed to inspect recovery snapshot.");
      }
      setInspectDetail(json.item as RecoveryTrashDetail);
    } catch (err: any) {
      await alertDialog(err?.message || "Failed to load snapshot details.", "Error");
      setInspectItem(null);
    } finally {
      setInspectLoading(false);
    }
  };

  const handleRollbackItem = async (row: RecoveryTrashRow) => {
    if (actionKey) return;
    const ok = await confirmDialog(
      `Roll back "${row.title || row.source_id}" back into ${row.source_table}${
        row.storage_objects?.length
          ? ` and restore ${row.storage_objects.length} storage file(s)`
          : ""
      }?`,
      "Confirm 1-Click Item Rollback",
      false
    );
    if (!ok) return;

    setActionKey(`item-${row.id}`);
    try {
      const res = await fetch("/api/admin/recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "rollback_item", trashId: row.id }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || "Rollback failed.");
      showAppleAlert(json.message || "Item rolled back cleanly.", "success");
      setInspectItem(null);
      setInspectDetail(null);
      void fetchItems(page, status, actionGroup, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Rollback failed.", "Error");
    } finally {
      setActionKey(null);
    }
  };

  const handleRollbackBatch = async (batchId: string) => {
    if (actionKey) return;
    const ok = await confirmDialog(
      `Roll back ALL recoverable rows and storage files deleted together in batch ${batchId}?`,
      "Confirm 1-Click Batch Rollback",
      false
    );
    if (!ok) return;

    setActionKey(`batch-${batchId}`);
    try {
      const res = await fetch("/api/admin/recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "rollback_batch", batchId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || "Batch rollback failed.");
      showAppleAlert(json.message || "Batch rolled back cleanly.", "success");
      setInspectItem(null);
      setInspectDetail(null);
      void fetchItems(page, status, actionGroup, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Batch rollback failed.", "Error");
    } finally {
      setActionKey(null);
    }
  };

  const handleRestoreStorageFile = async (bucket: string, objectPath: string) => {
    if (actionKey) return;
    setActionKey(`file-${bucket}:${objectPath}`);
    try {
      const res = await fetch("/api/admin/recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "restore_storage_file", bucket, path: objectPath }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || "Failed to restore file.");
      showAppleAlert(json.message || `Restored ${bucket}/${objectPath}`, "success");
    } catch (err: any) {
      await alertDialog(err?.message || "Failed to restore storage file.", "Error");
    } finally {
      setActionKey(null);
    }
  };

  const handlePurgeExpired = async () => {
    if (actionKey) return;
    const ok = await confirmDialog(
      "Permanently delete recovery records whose 30-day retention window has already expired?",
      "Purge Expired (>30d) Trash",
      true
    );
    if (!ok) return;

    setActionKey("purge");
    try {
      const res = await fetch("/api/admin/recovery", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "purge_expired" }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json?.error || "Purge failed.");
      showAppleAlert(json.message || "Expired records purged.", json.hasMore ? "info" : "success");
      void fetchItems(page, status, actionGroup, debouncedSearch, true);
    } catch (err: any) {
      await alertDialog(err?.message || "Purge failed.", "Error");
    } finally {
      setActionKey(null);
    }
  };

  return (
    <>
      <div>
        <h1 className={styles.sectionTitle}>30-Day Recovery &amp; Emergency Rollback</h1>
        <p className={styles.sectionSubtitle}>
          Every cron expiry, dormancy reset, user cancel, account deactivation, and admin delete is snapshot-archived for 30 days alongside versioned Storage files (`ad-media`, `news`, `dp`). Roll back a single item or an entire batch with 1 click.
        </p>
      </div>

      <div className={styles.adminCls_62}>
        <div className={styles.adminCls_63}>
          <Search className={styles.adminCls_64} size={16} />
          <input
            type="text"
            placeholder="Exact User Email, Batch UUID, Trash ID, or Source ID..."
            value={searchInput}
            onChange={(e) => {
              setSearchInput(e.target.value);
              setPage(0);
            }}
            className={`${styles.inputField} ${styles.adminCls_65}`}
          />
        </div>

        <div className={styles.adminCls_97}>
          {(["pending", "restored", "all"] as const).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => {
                setStatus(st);
                setPage(0);
              }}
              className={`${styles.btnAction} ${status === st ? styles.btnPrimary : ""}`}
            >
              {st === "pending" ? "Recoverable" : st === "restored" ? "Restored" : "All"}
            </button>
          ))}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={loading}
            disabled={loading}
            icon={<RefreshCw size={14} />}
            onClick={() => void fetchItems(page, status, actionGroup, debouncedSearch, true)}
          >
            Refresh
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={actionKey === "purge"}
            disabled={Boolean(actionKey)}
            icon={<Trash2 size={14} />}
            onClick={() => void handlePurgeExpired()}
          >
            Purge &gt;30d
          </Button>
        </div>
      </div>

      <div className={styles.adminCls_97} style={{ marginBottom: "0.85rem", flexWrap: "wrap" }}>
        {ACTION_FILTERS.map((af) => (
          <button
            key={af.id}
            type="button"
            onClick={() => {
              setActionGroup(af.id);
              setPage(0);
            }}
            className={`${styles.btnAction} ${actionGroup === af.id ? styles.btnPrimary : ""}`}
          >
            {af.label}
          </button>
        ))}
      </div>

      {errorMsg && <div className={styles.statusAlertDanger}>{errorMsg}</div>}

      {loading ? (
        <div className={styles.loadingText}>Loading 30-day recovery records...</div>
      ) : items.length === 0 ? (
        <div className={styles.emptyText}>
          <ArchiveRestore size={28} />
          <span>No recovery records match your current filter.</span>
        </div>
      ) : (
        <>
          <div className={styles.cardsGrid}>
            {items.map((row) => {
              const isRestored = Boolean(row.restored_at);
              const storageCount = Array.isArray(row.storage_objects) ? row.storage_objects.length : 0;

              return (
                <div key={row.id} className={styles.cardItem}>
                  <div className={styles.cardHeader}>
                    <div>
                      <h3 className={styles.cardTitle}>
                        {row.title || `${row.source_table}:${row.source_id}`}
                      </h3>
                      <span className={styles.cardMeta}>
                        Table: <strong className={styles.textForeground}>{row.source_table}</strong> ·
                        Action: <strong className={styles.textForeground}>{row.action_type}</strong>
                        {row.user_email ? ` · User: ${row.user_email}` : ""} · Deleted{" "}
                        {formatDateTime(row.deleted_at)}
                        {storageCount > 0 ? ` · ${storageCount} storage file(s)` : ""}
                      </span>
                    </div>

                    <span
                      className={
                        isRestored ? styles.ticketBadgeClosed : styles.reportStatusPending
                      }
                    >
                      {isRestored
                        ? `Restored ${formatDateTime(row.restored_at)}`
                        : getDaysLeftLabel(row.expires_at)}
                    </span>
                  </div>

                  <div className={`${styles.cardBody} ${styles.adminCls_92}`}>
                    {row.reason && (
                      <div className={styles.adminCls_77}>
                        <strong>Reason:</strong> {row.reason}
                      </div>
                    )}
                    <div className={styles.cardMeta}>
                      Source ID: <code>{row.source_id}</code> · Batch ID:{" "}
                      <code>{row.batch_id}</code>
                      {row.deleted_by ? ` · By: ${row.deleted_by}` : ""}
                    </div>
                  </div>

                  <div className={`${styles.cardFooter} ${styles.adminCls_95}`}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={Boolean(actionKey)}
                      icon={<Eye size={14} />}
                      onClick={() => void handleOpenInspect(row)}
                    >
                      Inspect Snapshot
                    </Button>

                    {!isRestored && (
                      <>
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          loading={actionKey === `item-${row.id}`}
                          disabled={Boolean(actionKey)}
                          icon={<RotateCcw size={14} />}
                          onClick={() => void handleRollbackItem(row)}
                        >
                          Rollback This Item
                        </Button>

                        <Button
                          type="button"
                          variant="primary"
                          size="sm"
                          loading={actionKey === `batch-${row.batch_id}`}
                          disabled={Boolean(actionKey)}
                          icon={<Layers size={14} />}
                          onClick={() => void handleRollbackBatch(row.batch_id)}
                        >
                          Rollback Entire Batch
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {(page > 0 || hasMore) && (
            <div className={styles.bookmarkPagerRow}>
              <span className={styles.cardMeta}>
                Page <strong>{page + 1}</strong> · Showing {items.length} record(s)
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

      {inspectItem && (
        <div
          role="presentation"
          className={styles.modalOverlay}
          onClick={() => !actionKey && setInspectItem(null)}
        >
          <div className={styles.modalContent} onClick={(e) => e.stopPropagation()}>
            <div className={styles.modalHeader}>
              <h3 className={styles.modalTitle}>
                <Clock size={18} />
                <span>Recovery Snapshot Details</span>
              </h3>
              <button
                type="button"
                className={styles.btnClose}
                onClick={() => !actionKey && setInspectItem(null)}
                aria-label="Close modal"
              >
                <XCircle size={20} />
              </button>
            </div>

            <div className={styles.modalBody}>
              {inspectLoading || !inspectDetail ? (
                <div className={styles.loadingText}>Loading snapshot payload...</div>
              ) : (
                <>
                  <div className={styles.bookmarkDetailMetaGrid}>
                    <div>
                      <strong>Table:</strong> {inspectDetail.source_table}
                    </div>
                    <div>
                      <strong>Mode:</strong> {inspectDetail.restore_mode}
                    </div>
                    <div>
                      <strong>Source ID:</strong> <code>{inspectDetail.source_id}</code>
                    </div>
                    <div>
                      <strong>Batch ID:</strong> <code>{inspectDetail.batch_id}</code>
                    </div>
                  </div>

                  {Array.isArray(inspectDetail.storage_objects) &&
                    inspectDetail.storage_objects.length > 0 && (
                      <div className={styles.formGroup}>
                        <label className={styles.formLabel}>
                          Linked Versioned Storage Objects ({inspectDetail.storage_objects.length})
                        </label>
                        {inspectDetail.storage_objects.map((so) => (
                          <div
                            key={`${so.bucket}:${so.path}`}
                            className={styles.reportReasonBox}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              alignItems: "center",
                              gap: "0.5rem",
                              flexWrap: "wrap",
                            }}
                          >
                            <code>
                              {so.bucket}/{so.path}
                            </code>
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              loading={Boolean(actionKey)}
                              disabled={Boolean(actionKey)}
                              icon={<RotateCcw size={13} />}
                              onClick={() => void handleRestoreStorageFile(so.bucket, so.path)}
                            >
                              Restore File
                            </Button>
                          </div>
                        ))}
                      </div>
                    )}

                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>Captured Row Snapshot (JSONB)</label>
                    <pre
                      className={styles.reportReasonBox}
                      style={{ maxHeight: "260px", overflow: "auto", whiteSpace: "pre-wrap" }}
                    >
                      {JSON.stringify(inspectDetail.row_data, null, 2)}
                    </pre>
                  </div>
                </>
              )}
            </div>

            <div className={styles.modalFooter}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setInspectItem(null)}
                disabled={Boolean(actionKey)}
              >
                Close
              </Button>
              {!inspectItem.restored_at && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={actionKey === `item-${inspectItem.id}`}
                  disabled={Boolean(actionKey)}
                  icon={<RotateCcw size={14} />}
                  onClick={() => void handleRollbackItem(inspectItem)}
                >
                  Rollback This Item
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
});

export default AdminRecoveryTab;
