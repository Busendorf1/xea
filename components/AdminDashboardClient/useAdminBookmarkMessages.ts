"use client";

import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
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

export type ModerationFilter = "all" | "restricted";
export type ModalActionView = "inspect" | "suspend" | "perm_ban";

export interface AdminBookmarkMessagesConfig {
  apiEndpoint: string;
  detailQueryParams: { mode: string };
  actions: {
    deleteMessage: string;
    suspendUser: string;
    permBanUser: string;
    liftRestriction: string;
  };
}

export const DURATION_PRESETS = [1, 7, 14, 30];

export function dedupLeanRowsClientSide(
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

export function getRestrictionStatus(detail: AdminBookmarkMessageDetail): {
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

export function formatDateTime(raw: string): string {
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

export function useAdminBookmarkMessages(config: AdminBookmarkMessagesConfig) {
  const { apiEndpoint, detailQueryParams, actions } = config;
  const detailMode = detailQueryParams.mode;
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
    async (
      targetPage: number,
      targetFilter: ModerationFilter,
      targetSearch: string,
      fresh = false
    ) => {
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

        const res = await fetch(`${apiEndpoint}?${qs.toString()}`, {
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
    [apiEndpoint]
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

  const clearSelectedMessage = useCallback(() => {
    setSelectedRow(null);
    setDetailData(null);
  }, []);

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
          mode: detailMode,
          id: row.id,
          adId: row.ad_id,
        });
        if (fresh) qs.set("fresh", "true");

        const res = await fetch(`${apiEndpoint}?${qs.toString()}`, {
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
    [apiEndpoint, detailMode]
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

  const startModerationSubView = useCallback((mode: "suspend" | "perm_ban") => {
    setModalView(mode);
    setSuspendDays(7);
    setIsCustomDays(false);
    setRestrictionReason(
      mode === "perm_ban"
        ? "Permanent bookmark ban for abusive or offensive reminder messaging."
        : "Temporary bookmark suspension for policy-violating reminder message."
    );
    setAlsoDeleteMessage(true);
  }, []);

  const handleDeleteMessage = useCallback(async () => {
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
      const res = await fetch(apiEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: actions.deleteMessage,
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
  }, [
    selectedRow,
    actionLoading,
    detailData,
    confirmDialog,
    apiEndpoint,
    actions.deleteMessage,
    deleteReason,
    fetchMessages,
    page,
    filter,
    debouncedSearch,
    alertDialog,
  ]);

  const handleLiftRestriction = useCallback(async () => {
    if (!detailData || actionLoading) return;
    const confirmed = await confirmDialog(
      `Restore bookmark sending and saving privileges for ${detailData.advertiser_email}?`,
      "Lift Bookmark Restriction",
      false
    );
    if (!confirmed) return;

    setActionLoading("lift");
    try {
      const res = await fetch(apiEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: actions.liftRestriction,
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
  }, [
    detailData,
    actionLoading,
    confirmDialog,
    apiEndpoint,
    actions.liftRestriction,
    selectedRow,
    loadMessageDetail,
    fetchMessages,
    page,
    filter,
    debouncedSearch,
    alertDialog,
  ]);

  const handleSubmitRestriction = useCallback(
    async (e: React.FormEvent) => {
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
        const res = await fetch(apiEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: mode === "perm_ban" ? actions.permBanUser : actions.suspendUser,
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
    },
    [
      detailData,
      actionLoading,
      modalView,
      restrictionReason,
      alertDialog,
      suspendDays,
      apiEndpoint,
      actions.permBanUser,
      actions.suspendUser,
      alsoDeleteMessage,
      selectedRow,
      loadMessageDetail,
      fetchMessages,
      page,
      filter,
      debouncedSearch,
    ]
  );

  const handleRefresh = useCallback(() => {
    void fetchMessages(page, filter, debouncedSearch, true);
  }, [fetchMessages, page, filter, debouncedSearch]);

  const handleSearchChange = useCallback((value: string) => {
    setSearchInput(value);
    setPage(0);
  }, []);

  const handleFilterChange = useCallback((nextFilter: ModerationFilter) => {
    setFilter(nextFilter);
    setPage(0);
  }, []);

  const restrictionStatus = detailData ? getRestrictionStatus(detailData) : null;
  const isRestricted = Boolean(restrictionStatus && restrictionStatus.kind !== "active");

  return {
    items,
    hasMore,
    page,
    setPage,
    filter,
    searchInput,
    loading,
    errorMsg,
    selectedRow,
    detailLoading,
    detailError,
    detailData,
    modalView,
    setModalView,
    deleteReason,
    setDeleteReason,
    suspendDays,
    setSuspendDays,
    isCustomDays,
    setIsCustomDays,
    restrictionReason,
    setRestrictionReason,
    alsoDeleteMessage,
    setAlsoDeleteMessage,
    actionLoading,
    restrictionStatus,
    isRestricted,
    handleSearchChange,
    handleFilterChange,
    handleRefresh,
    handleOpenMessage,
    closeDetailModal,
    clearSelectedMessage,
    loadMessageDetail,
    startModerationSubView,
    handleDeleteMessage,
    handleLiftRestriction,
    handleSubmitRestriction,
  };
}
