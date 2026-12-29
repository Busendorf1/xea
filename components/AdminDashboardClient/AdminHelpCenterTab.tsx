"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle, ChevronDown, ChevronUp, RefreshCw, Reply, RotateCcw, Search, Trash2, UserCheck } from "lucide-react";
import {
  HELP_CATEGORIES,
  HELP_TICKET_PRIORITIES,
  HELP_TICKET_STATUSES,
  encodeTicketCursor,
  formatTicketReferenceFallback,
  normalizeTicketPriority,
  normalizeTicketStatus,
  type HelpTicketEventRecord,
} from "@/lib/helpcenter/constants";
import { useInlineTranslation } from "@/components/ui/useInlineTranslation";
import styles from "./AdminHelpCenterTab.module.css";

function AdminTranslatableText({
  text,
  className,
  preferredLanguage,
  as = "p",
}: {
  text: string;
  className?: string;
  preferredLanguage?: string | null;
  as?: "p" | "h2" | "span";
}) {
  const tr = useInlineTranslation({
    sourceText: text,
    scope: "notification_content",
  });
  const showToggle =
    Boolean(preferredLanguage && !/^en(?:-|$)/i.test(preferredLanguage.trim())) ||
    Boolean(tr.activeTranslation) ||
    Boolean(tr.notice);
  const Tag = as;

  return (
    <>
      <Tag className={className} dir={tr.activeTranslation?.dir}>
        {tr.activeTranslation ? tr.activeTranslation.text : text}
      </Tag>
      {showToggle && (
        <div className={styles.metaChipsRow}>
          <button
            type="button"
            disabled={tr.isTranslating}
            className={styles.translateBtn}
            onClick={() => void tr.toggleTranslate()}
          >
            {tr.isTranslating
              ? "Translating..."
              : tr.activeTranslation
              ? "Show original"
              : "Translate"}
          </button>
          {tr.notice && <span>{tr.notice}</span>}
        </div>
      )}
    </>
  );
}

export interface AdminHelpCenterTabProps {
  loading: boolean;
  helpTickets: any[];
  helpTicketsCount: number;
  helpTicketsHasMore?: boolean;
  helpTicketsPage: number;
  setHelpTicketsPage: React.Dispatch<React.SetStateAction<number>>;
  helpTicketSearch: string;
  setHelpTicketSearch: (s: string) => void;
  handleCloseTicket: (
    ticket: any,
    options?: {
      skipRefresh?: boolean;
      resolutionNote?: string;
      onResolutionNoteNotSaved?: () => void;
    }
  ) => boolean | void | Promise<boolean | void>;
  handleDeleteTicket: (
    id: string,
    options?: { skipRefresh?: boolean }
  ) => boolean | void | Promise<boolean | void>;
  onRefreshTickets?: () => void;
  onTotalCountChange?: (count: number) => void;
  onOpenCountChange?: (count: number) => void;
  currentAdminEmail?: string;
}

const STATUS_LABELS: Record<string, string> = {
  open: "Open",
  in_progress: "In Progress",
  pending: "Pending",
  replied: "Replied",
  resolved: "Resolved",
  closed: "Closed",
  reopened: "Reopened",
};

const REPLY_MACROS: ReadonlyArray<{ label: string; text: string }> = [
  {
    label: "Investigating",
    text: "Thanks for reaching out. We are looking into this issue now and will follow up here shortly.",
  },
  {
    label: "Need info",
    text: "Could you share a bit more detail (steps taken, time of the issue, or relevant reference) so we can resolve this faster?",
  },
  {
    label: "Appeal review",
    text: "We have received your suspension appeal and our team is reviewing it. We will post our update on this ticket once reviewed.",
  },
  {
    label: "Resolved",
    text: "This issue has been resolved on our end. Please verify and reply here or reopen this request if you still need assistance.",
  },
  {
    label: "Ad report",
    text: "Thank you for reporting this ad. Our moderation team is reviewing it against our policies.",
  },
];

const PAGE_LIMIT = 10;

export const AdminHelpCenterTab = React.memo(function AdminHelpCenterTab({
  loading,
  helpTickets,
  helpTicketsCount,
  helpTicketsHasMore,
  helpTicketsPage,
  setHelpTicketsPage,
  helpTicketSearch,
  setHelpTicketSearch,
  handleCloseTicket,
  handleDeleteTicket,
  onRefreshTickets,
  onTotalCountChange,
  onOpenCountChange,
  currentAdminEmail,
}: AdminHelpCenterTabProps) {
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [priorityFilter, setPriorityFilter] = useState<string>("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [assigneeFilter, setAssigneeFilter] = useState<string>("all");
  const [assignableAdmins, setAssignableAdmins] = useState<string[]>([]);
  const [resolvedAdminEmail, setResolvedAdminEmail] = useState<string>(
    (currentAdminEmail || "").toLowerCase().trim()
  );
  const [filteredTickets, setFilteredTickets] = useState<any[] | null>(null);
  const [filteredCount, setFilteredCount] = useState<number>(0);
  const [statusCounts, setStatusCounts] = useState<Record<string, any> | null>(null);
  const [filterLoading, setFilterLoading] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  // Cursor history enables browsing beyond offset page 1000 at 500M+ scale
  const [cursorStack, setCursorStack] = useState<Array<string | null>>([null]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMoreCursor, setHasMoreCursor] = useState<boolean>(false);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [historyMap, setHistoryMap] = useState<Record<string, HelpTicketEventRecord[]>>({});
  const [historyTruncatedMap, setHistoryTruncatedMap] = useState<Record<string, boolean>>({});
  const [historyLoadingId, setHistoryLoadingId] = useState<string | null>(null);

  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [statusDrafts, setStatusDrafts] = useState<Record<string, string>>({});
  const [priorityDrafts, setPriorityDrafts] = useState<Record<string, string>>({});
  const [assigneeDrafts, setAssigneeDrafts] = useState<Record<string, string>>({});
  const [resolutionDrafts, setResolutionDrafts] = useState<Record<string, string>>({});

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkStatus, setBulkStatus] = useState<string>("");
  const [bulkPriority, setBulkPriority] = useState<string>("");
  const [bulkAssignee, setBulkAssignee] = useState<string>("__keep__");
  const [bulkNote, setBulkNote] = useState<string>("");
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkFeedback, setBulkFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedRefId, setCopiedRefId] = useState<string | null>(null);

  const [busyTicketIds, setBusyTicketIds] = useState<Record<string, boolean>>({});
  const busyTicketIdsRef = useRef<Record<string, boolean>>({});
  const bulkBusyRef = useRef(false);
  const selectedIdsRef = useRef<string[]>([]);
  bulkBusyRef.current = bulkBusy;
  selectedIdsRef.current = selectedIds;
  const [rowFeedback, setRowFeedback] = useState<Record<string, { ok: boolean; text: string }>>({});

  const isTicketLocked = (ticketId: string) =>
    Boolean(busyTicketIdsRef.current[ticketId]) ||
    (bulkBusyRef.current && selectedIdsRef.current.includes(ticketId));

  const setTicketBusy = useCallback((ticketId: string, active: boolean) => {
    if (active) {
      busyTicketIdsRef.current[ticketId] = true;
    } else {
      delete busyTicketIdsRef.current[ticketId];
    }
    setBusyTicketIds((prev) => {
      if (active) return prev[ticketId] ? prev : { ...prev, [ticketId]: true };
      if (!prev[ticketId]) return prev;
      const next = { ...prev };
      delete next[ticketId];
      return next;
    });
  }, []);

  const listAbortRef = useRef<AbortController | null>(null);
  const listSeqRef = useRef(0);
  const historyAbortMapRef = useRef<Record<string, AbortController>>({});
  const preserveNoteDraftIdsRef = useRef<Set<string>>(new Set());
  const prevSearchRef = useRef(helpTicketSearch);
  const parentStaleRef = useRef(false);
  const prevUseLocalRowsRef = useRef(false);
  const onTotalCountChangeRef = useRef(onTotalCountChange);
  onTotalCountChangeRef.current = onTotalCountChange;
  const onOpenCountChangeRef = useRef(onOpenCountChange);
  onOpenCountChangeRef.current = onOpenCountChange;
  const onRefreshTicketsRef = useRef(onRefreshTickets);
  onRefreshTicketsRef.current = onRefreshTickets;

  const hasExtraFilter =
    statusFilter !== "all" ||
    priorityFilter !== "all" ||
    categoryFilter !== "all" ||
    assigneeFilter !== "all";
  const activeCursor = cursorStack[helpTicketsPage] ?? null;
  const useLocalRows = hasExtraFilter || Boolean(activeCursor) || helpTicketsPage > 0;

  useEffect(() => {
    if (currentAdminEmail) {
      setResolvedAdminEmail(currentAdminEmail.toLowerCase().trim());
    }
  }, [currentAdminEmail]);

  useEffect(() => {
    return () => {
      listAbortRef.current?.abort();
      Object.values(historyAbortMapRef.current).forEach((c) => c.abort());
      historyAbortMapRef.current = {};
    };
  }, []);

  const loadFilteredOrCounts = useCallback(
    async (opts: {
      nextStatus: string;
      nextPriority: string;
      nextCategory: string;
      nextAssignee: string;
      pageNum: number;
      cursorVal: string | null;
      searchVal: string;
      fresh?: boolean;
      countsOnly?: boolean;
    }) => {
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      const seq = ++listSeqRef.current;

      const usingFilter =
        opts.nextStatus !== "all" ||
        opts.nextPriority !== "all" ||
        opts.nextCategory !== "all" ||
        opts.nextAssignee !== "all";
      const hasSearch = Boolean((opts.searchVal || "").trim());
      if (!opts.countsOnly) {
        setFilterLoading(true);
        setListError(null);
      }
      try {
        const qs = new URLSearchParams({
          page: String(opts.pageNum),
          limit: opts.countsOnly ? "1" : String(PAGE_LIMIT),
          search: opts.searchVal || "",
          counts: "true",
          includeAssignees: "true",
        });
        if (opts.nextStatus !== "all") qs.set("status", opts.nextStatus);
        if (opts.nextPriority !== "all") qs.set("priority", opts.nextPriority);
        if (opts.nextCategory !== "all") qs.set("category", opts.nextCategory);
        if (opts.nextAssignee !== "all") qs.set("assignee", opts.nextAssignee);
        if (!opts.countsOnly && opts.cursorVal) qs.set("cursor", opts.cursorVal);
        if (opts.fresh) qs.set("fresh", "true");

        const res = await fetch(`/api/admin/help-tickets?${qs.toString()}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          if (seq === listSeqRef.current) {
            setListError(
              typeof errJson?.error === "string" && errJson.error.trim()
                ? errJson.error.trim()
                : `Failed to load tickets (HTTP ${res.status}).`
            );
            if (!opts.countsOnly) {
              setFilteredTickets((prev) => prev ?? []);
            }
          }
          return;
        }
        if (seq !== listSeqRef.current) return;
        const json = await res.json();
        if (seq !== listSeqRef.current) return;
        setListError(null);
        if (typeof json?.currentAdminEmail === "string" && json.currentAdminEmail.trim()) {
          setResolvedAdminEmail(json.currentAdminEmail.toLowerCase().trim());
        }
        if (Array.isArray(json?.assignableAdmins)) {
          setAssignableAdmins(json.assignableAdmins.filter((v: unknown) => typeof v === "string"));
        }
        if (json?.statusCounts && typeof json.statusCounts === "object") {
          setStatusCounts(json.statusCounts);
          const countsDegraded = Boolean(json.statusCounts.degraded);
          if (!countsDegraded && typeof json.statusCounts.total === "number") {
            const openCount = Math.max(
              0,
              json.statusCounts.total - Number(json.statusCounts.closed || 0)
            );
            onOpenCountChangeRef.current?.(openCount);
            if (!usingFilter && !hasSearch) {
              onTotalCountChangeRef.current?.(json.statusCounts.total);
            }
          }
        }
        if (opts.countsOnly) {
          if (!usingFilter) {
            setFilteredTickets(null);
          }
        } else {
          setFilteredTickets(Array.isArray(json?.tickets) ? json.tickets : []);
          const nextCount = Number(json?.count || 0);
          setFilteredCount(nextCount);
          if (
            !usingFilter &&
            !hasSearch &&
            (typeof json?.statusCounts?.total !== "number" || json?.statusCounts?.degraded)
          ) {
            onTotalCountChangeRef.current?.(nextCount);
          }
          setHasMoreCursor(Boolean(json?.hasMore));
          setNextCursor(typeof json?.nextCursor === "string" ? json.nextCursor : null);
        }
      } catch (err: any) {
        if (err?.name === "AbortError") return;
        if (seq === listSeqRef.current && !opts.countsOnly) {
          setListError("Network error while loading tickets.");
          setFilteredTickets((prev) => prev ?? []);
        }
      } finally {
        if (seq === listSeqRef.current && !opts.countsOnly) {
          setFilterLoading(false);
        }
      }
    },
    []
  );

  // Sync filtered list & counts whenever filters/page/search change.
  // When on unfiltered page 0, parent already loads page rows; only fetch counts (limit=1).
  useEffect(() => {
    const isSearchChange = prevSearchRef.current !== helpTicketSearch;
    prevSearchRef.current = helpTicketSearch;
    const delay = isSearchChange && helpTicketSearch ? 220 : 0;
    const countsOnly = !hasExtraFilter && !activeCursor && helpTicketsPage === 0;
    const timer = window.setTimeout(() => {
      void loadFilteredOrCounts({
        nextStatus: statusFilter,
        nextPriority: priorityFilter,
        nextCategory: categoryFilter,
        nextAssignee: assigneeFilter,
        pageNum: helpTicketsPage,
        cursorVal: activeCursor,
        searchVal: helpTicketSearch,
        countsOnly,
      });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [
    statusFilter,
    priorityFilter,
    categoryFilter,
    assigneeFilter,
    hasExtraFilter,
    helpTicketsPage,
    activeCursor,
    helpTicketSearch,
    loadFilteredOrCounts,
  ]);

  const loadHistory = useCallback(async (ticketId: string, fresh = false) => {
    historyAbortMapRef.current[ticketId]?.abort();
    const controller = new AbortController();
    historyAbortMapRef.current[ticketId] = controller;
    setHistoryLoadingId(ticketId);
    try {
      const res = await fetch(
        `/api/admin/help-tickets?ticketId=${encodeURIComponent(ticketId)}${fresh ? "&fresh=true" : ""}`,
        { cache: "no-store", signal: controller.signal }
      );
      if (!res.ok) return;
      const json = await res.json();
      if (historyAbortMapRef.current[ticketId] !== controller) return;
      if (Array.isArray(json?.events)) {
        setHistoryMap((prev) => ({ ...prev, [ticketId]: json.events }));
      }
      if (typeof json?.historyTruncated === "boolean") {
        setHistoryTruncatedMap((prev) => ({ ...prev, [ticketId]: json.historyTruncated }));
      }
      if (json?.ticket) {
        const updated = json.ticket;
        const preserveNote = fresh && preserveNoteDraftIdsRef.current.has(ticketId);
        if (preserveNote) {
          preserveNoteDraftIdsRef.current.delete(ticketId);
        }
        setStatusDrafts((prev) =>
          fresh || prev[ticketId] === undefined
            ? { ...prev, [ticketId]: normalizeTicketStatus(updated.status) }
            : prev
        );
        setPriorityDrafts((prev) =>
          fresh || prev[ticketId] === undefined
            ? { ...prev, [ticketId]: normalizeTicketPriority(updated.priority) }
            : prev
        );
        setAssigneeDrafts((prev) =>
          fresh || prev[ticketId] === undefined
            ? { ...prev, [ticketId]: updated.assigned_admin_email || "" }
            : prev
        );
        if (!preserveNote) {
          setResolutionDrafts((prev) =>
            fresh || prev[ticketId] === undefined
              ? { ...prev, [ticketId]: updated.resolution_note || "" }
              : prev
          );
        }
      }
    } catch (err: any) {
      if (err?.name === "AbortError") return;
    } finally {
      if (historyAbortMapRef.current[ticketId] === controller) {
        delete historyAbortMapRef.current[ticketId];
        setHistoryLoadingId((cur) => (cur === ticketId ? null : cur));
      }
    }
  }, []);

  const resetPaging = useCallback(() => {
    setCursorStack([null]);
    setNextCursor(null);
    setHasMoreCursor(false);
    setSelectedIds([]);
    setHelpTicketsPage(0);
  }, [setHelpTicketsPage]);

  const toggleWorkspace = useCallback(
    (ticket: any) => {
      const id = ticket.id;
      if (expandedId === id) {
        preserveNoteDraftIdsRef.current.delete(id);
        setExpandedId(null);
        return;
      }
      setExpandedId(id);
      setStatusDrafts((prev) => ({ ...prev, [id]: normalizeTicketStatus(ticket.status) }));
      setPriorityDrafts((prev) => ({ ...prev, [id]: normalizeTicketPriority(ticket.priority) }));
      setAssigneeDrafts((prev) => ({ ...prev, [id]: ticket.assigned_admin_email || "" }));
      setResolutionDrafts((prev) => ({ ...prev, [id]: ticket.resolution_note || "" }));
      setReplyDrafts((prev) => ({ ...prev, [id]: prev[id] ?? "" }));
      void loadHistory(id, false);
    },
    [expandedId, loadHistory]
  );

  const refreshLocalState = useCallback(
    async (ticketId?: string) => {
      const listTask = loadFilteredOrCounts({
        nextStatus: statusFilter,
        nextPriority: priorityFilter,
        nextCategory: categoryFilter,
        nextAssignee: assigneeFilter,
        pageNum: helpTicketsPage,
        cursorVal: activeCursor,
        searchVal: helpTicketSearch,
        fresh: true,
        countsOnly: !useLocalRows,
      });
      await Promise.all([
        listTask,
        ticketId ? loadHistory(ticketId, true) : Promise.resolve(),
      ]);
    },
    [
      loadFilteredOrCounts,
      statusFilter,
      priorityFilter,
      categoryFilter,
      assigneeFilter,
      helpTicketsPage,
      activeCursor,
      helpTicketSearch,
      useLocalRows,
      loadHistory,
    ]
  );

  const refreshStateRef = useRef({ refreshLocalState, expandedId });
  refreshStateRef.current = { refreshLocalState, expandedId };

  // Respond to global admin sidebar Refresh button on all pages, cursors, and filters
  useEffect(() => {
    const onGlobalRefresh = (ev: Event) => {
      const detail = (ev as CustomEvent<{ tab?: string }>)?.detail;
      if (detail?.tab !== "help-center") return;
      void refreshStateRef.current.refreshLocalState(
        refreshStateRef.current.expandedId || undefined
      );
    };
    window.addEventListener("paayh:admin-refresh", onGlobalRefresh);
    return () => window.removeEventListener("paayh:admin-refresh", onGlobalRefresh);
  }, []);

  const refreshAll = async (ticketId?: string) => {
    if (!useLocalRows) {
      onRefreshTickets?.();
      if (ticketId && ticketId !== expandedId) {
        await loadHistory(ticketId, true);
      }
      return;
    }
    parentStaleRef.current = true;
    await refreshLocalState(ticketId);
  };

  useEffect(() => {
    if (prevUseLocalRowsRef.current && !useLocalRows && parentStaleRef.current) {
      parentStaleRef.current = false;
      onRefreshTicketsRef.current?.();
    }
    prevUseLocalRowsRef.current = useLocalRows;
  }, [useLocalRows]);

  const applyTicketUpdateToDrafts = (
    ticketId: string,
    updated: Record<string, any>,
    options?: { preserveNote?: boolean }
  ) => {
    setStatusDrafts((prev) => ({ ...prev, [ticketId]: normalizeTicketStatus(updated.status) }));
    setPriorityDrafts((prev) => ({ ...prev, [ticketId]: normalizeTicketPriority(updated.priority) }));
    setAssigneeDrafts((prev) => ({ ...prev, [ticketId]: updated.assigned_admin_email || "" }));
    if (!options?.preserveNote) {
      setResolutionDrafts((prev) => ({ ...prev, [ticketId]: updated.resolution_note || "" }));
    }
  };

  const submitAdminAction = async (ticketId: string, payload: Record<string, any>, successMsg: string) => {
    if (isTicketLocked(ticketId)) return false;
    setTicketBusy(ticketId, true);
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[ticketId];
      return next;
    });
    try {
      const res = await fetch("/api/admin/help-tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId, ...payload }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || json?.error) {
        setRowFeedback((prev) => ({
          ...prev,
          [ticketId]: { ok: false, text: json?.error || "Action failed." },
        }));
        return false;
      }
      const noteDropped = json?.resolutionNoteSaved === false;
      if (json?.ticket) {
        applyTicketUpdateToDrafts(ticketId, json.ticket, { preserveNote: noteDropped });
      } else if (typeof json?.status === "string") {
        setStatusDrafts((prev) => ({ ...prev, [ticketId]: normalizeTicketStatus(json.status) }));
      }
      if (noteDropped) {
        preserveNoteDraftIdsRef.current.add(ticketId);
      }
      setRowFeedback((prev) => ({
        ...prev,
        [ticketId]: {
          ok: !noteDropped,
          text: noteDropped
            ? `${successMsg} Warning: resolution note could not be saved (latest help center migration required).`
            : successMsg,
        },
      }));
      await refreshAll(ticketId);
      return true;
    } catch {
      setRowFeedback((prev) => ({
        ...prev,
        [ticketId]: { ok: false, text: "Network error." },
      }));
      return false;
    } finally {
      setTicketBusy(ticketId, false);
    }
  };

  const submitReplyAndOptionallyTransition = async (
    ticketId: string,
    afterAction?: "resolve" | "close"
  ) => {
    const replyText = (replyDrafts[ticketId] || "").trim();
    if (!replyText || isTicketLocked(ticketId)) return;
    // Capture resolution note draft before the reply call so applyTicketUpdateToDrafts
    // cannot overwrite an unsaved note before Send & Resolve / Send & Close submits it.
    const currentTicket = rows.find((r) => r.id === ticketId);
    const savedNote = String(currentTicket?.resolution_note || "").trim();
    const noteDraft =
      resolutionDrafts[ticketId] !== undefined
        ? resolutionDrafts[ticketId].trim()
        : undefined;
    const hasEditedNote = noteDraft !== undefined && noteDraft !== savedNote;
    setTicketBusy(ticketId, true);
    setRowFeedback((prev) => {
      const next = { ...prev };
      delete next[ticketId];
      return next;
    });
    try {
      const replyRes = await fetch("/api/admin/help-tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ticketId, action: "reply", replyText }),
      });
      const replyJson = await replyRes.json().catch(() => ({}));
      if (!replyRes.ok || replyJson?.error) {
        setRowFeedback((prev) => ({
          ...prev,
          [ticketId]: { ok: false, text: replyJson?.error || "Failed to send reply." },
        }));
        return;
      }
      if (replyJson?.ticket) {
        applyTicketUpdateToDrafts(ticketId, replyJson.ticket, {
          preserveNote: hasEditedNote || Boolean(afterAction),
        });
      }
      setReplyDrafts((prev) => ({ ...prev, [ticketId]: "" }));

      if (afterAction) {
        const transRes = await fetch("/api/admin/help-tickets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ticketId,
            action: afterAction,
            ...(hasEditedNote ? { resolutionNote: noteDraft } : {}),
          }),
        });
        const transJson = await transRes.json().catch(() => ({}));
        if (!transRes.ok || transJson?.error) {
          if (hasEditedNote) {
            preserveNoteDraftIdsRef.current.add(ticketId);
          }
          setRowFeedback((prev) => ({
            ...prev,
            [ticketId]: {
              ok: false,
              text: `Reply sent, but failed to ${afterAction}: ${transJson?.error || "Unknown error."}`,
            },
          }));
          await refreshAll(ticketId);
          return;
        }
        const noteDropped = transJson?.resolutionNoteSaved === false;
        if (transJson?.ticket) {
          applyTicketUpdateToDrafts(ticketId, transJson.ticket, { preserveNote: noteDropped });
        } else if (typeof transJson?.status === "string") {
          setStatusDrafts((prev) => ({
            ...prev,
            [ticketId]: normalizeTicketStatus(transJson.status),
          }));
        }
        if (noteDropped) {
          preserveNoteDraftIdsRef.current.add(ticketId);
        }
        const baseText =
          afterAction === "resolve"
            ? "Reply sent and marked Resolved."
            : "Reply sent and marked Closed.";
        setRowFeedback((prev) => ({
          ...prev,
          [ticketId]: {
            ok: !noteDropped,
            text: noteDropped
              ? `${baseText} Warning: resolution note could not be saved (latest help center migration required).`
              : baseText,
          },
        }));
      } else {
        if (hasEditedNote) {
          preserveNoteDraftIdsRef.current.add(ticketId);
        }
        setRowFeedback((prev) => ({
          ...prev,
          [ticketId]: { ok: true, text: "Reply sent and logged." },
        }));
      }
      await refreshAll(ticketId);
    } catch {
      setRowFeedback((prev) => ({
        ...prev,
        [ticketId]: { ok: false, text: "Network error." },
      }));
    } finally {
      setTicketBusy(ticketId, false);
    }
  };

  const submitBulkUpdate = async (payload: {
    status?: string;
    priority?: string;
    assignedAdminEmail?: string;
    resolutionNote?: string;
  }) => {
    if (selectedIds.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    setBulkFeedback(null);
    try {
      const res = await fetch("/api/admin/help-tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: selectedIds,
          ...payload,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) {
        setBulkFeedback({ ok: false, text: json?.error || "Bulk update failed." });
        return;
      }
      const failedCount = Number(json.failedCount || 0);
      const schemaUnavailableCount = Number(json.schemaUnavailableCount || 0);
      const failedIdsList: string[] = Array.isArray(json.failedIds)
        ? json.failedIds.filter((id: unknown): id is string => typeof id === "string")
        : [];
      setBulkFeedback({
        ok: failedCount === 0,
        text: `Updated ${Number(json.updatedCount || 0)} ticket(s)${
          failedCount > 0
            ? ` (${failedCount} failed${
                schemaUnavailableCount > 0
                  ? `, ${schemaUnavailableCount} ${
                      schemaUnavailableCount === 1 ? "requires" : "require"
                    } latest migration`
                  : ""
              })`
            : ""
        }.`,
      });
      if (failedCount > 0 && failedIdsList.length > 0) {
        setSelectedIds(failedIdsList);
      } else {
        setSelectedIds([]);
        setBulkStatus("");
        setBulkPriority("");
        setBulkAssignee("__keep__");
        setBulkNote("");
      }
      await refreshAll(expandedId || undefined);
    } catch {
      setBulkFeedback({ ok: false, text: "Network error during bulk update." });
    } finally {
      setBulkBusy(false);
    }
  };

  const rows = useMemo(
    () => (useLocalRows ? filteredTickets ?? [] : helpTickets),
    [useLocalRows, filteredTickets, helpTickets]
  );
  const totalCount =
    hasExtraFilter || (useLocalRows && filteredTickets !== null)
      ? filteredCount
      : helpTicketsCount;
  const isBusyList = loading || filterLoading || (useLocalRows && filteredTickets === null);
  const countsDegraded = Boolean(statusCounts?.degraded);
  const canGoNext = useLocalRows
    ? hasMoreCursor
    : typeof helpTicketsHasMore === "boolean"
    ? helpTicketsHasMore
    : (helpTicketsPage + 1) * PAGE_LIMIT < totalCount;
  const displayTotalPages = Math.max(
    1,
    Math.ceil(totalCount / PAGE_LIMIT),
    helpTicketsPage + (canGoNext ? 2 : 1)
  );

  // Keyboard shortcuts for rapid queue triage (j/k navigate, r focus reply)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
        return;
      }
      if (e.key === "Escape" && expandedId) {
        e.preventDefault();
        preserveNoteDraftIdsRef.current.delete(expandedId);
        setExpandedId(null);
        return;
      }
      if (rows.length === 0) return;

      if (e.key === "j" || e.key === "k") {
        e.preventDefault();
        const curIdx = expandedId ? rows.findIndex((r) => r.id === expandedId) : -1;
        const nextIdx =
          e.key === "j"
            ? Math.min(rows.length - 1, curIdx + 1)
            : curIdx <= 0
            ? 0
            : curIdx - 1;
        const nextTicket = rows[nextIdx];
        if (nextTicket && nextTicket.id !== expandedId) {
          toggleWorkspace(nextTicket);
          window.requestAnimationFrame(() => {
            document
              .getElementById(`admin-ticket-row-${nextTicket.id}`)
              ?.scrollIntoView({ block: "nearest" });
          });
        }
      } else if (e.key === "r" && expandedId) {
        const replyEl = document.getElementById(`admin-reply-${expandedId}`);
        if (replyEl) {
          e.preventDefault();
          replyEl.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [rows, expandedId, toggleWorkspace]);

  const allPageSelected =
    rows.length > 0 && rows.every((row) => selectedIds.includes(row.id));

  const toggleSelectAllOnPage = () => {
    if (allPageSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(rows.map((row) => row.id));
    }
  };

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleCopyRef = (id: string, refCode: string) => {
    try {
      void navigator.clipboard?.writeText(refCode);
      setCopiedRefId(id);
      window.setTimeout(() => {
        setCopiedRefId((cur) => (cur === id ? null : cur));
      }, 1500);
    } catch {}
  };

  const getStatusClass = (status: string) => {
    const st = normalizeTicketStatus(status);
    if (st === "open" || st === "in_progress" || st === "reopened") {
      return `${styles.statusTag} ${styles.statusTagSolid}`;
    }
    if (st === "closed" || st === "resolved") {
      return `${styles.statusTag} ${styles.statusTagMuted}`;
    }
    return styles.statusTag;
  };

  const renderMetadataChips = (metadata: unknown) => {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
    const entries = Object.entries(metadata as Record<string, unknown>).filter(
      ([, val]) => typeof val === "string" && val.trim().length > 0
    );
    if (entries.length === 0) return null;
    return (
      <div className={styles.metaChipsRow}>
        {entries.map(([key, val]) => (
          <span key={key} className={styles.metaChip}>
            {key}: {String(val)}
          </span>
        ))}
      </div>
    );
  };

  const assigneeOptions = Array.from(
    new Set(
      [...assignableAdmins, resolvedAdminEmail]
        .map((e) => e.toLowerCase().trim())
        .filter(Boolean)
    )
  ).sort();

  return (
    <section className={styles.root} aria-label="Help Center Support Queue">
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>Help Center — User Tickets</h1>
          <p className={styles.subtitle}>
            Review complaints, reply inline, assign owners, bulk triage, and inspect full ticket history.
          </p>
        </div>
        <button
          type="button"
          className={styles.btnSecondary}
          disabled={isBusyList}
          onClick={() => void refreshAll(expandedId || undefined)}
        >
          <RefreshCw size={13} />
          <span>Refresh</span>
        </button>
      </header>

      <div className={styles.controlsBar}>
        <div className={styles.searchRow}>
          <div className={styles.searchWrap}>
            <Search size={15} className={styles.searchIcon} />
            <input
              type="text"
              placeholder="Search by email, SUP reference, UUID, status, or category..."
              value={helpTicketSearch}
              onChange={(e) => {
                setHelpTicketSearch(e.target.value);
                resetPaging();
              }}
              className={styles.searchInput}
            />
          </div>
          <select
            aria-label="Filter by priority"
            className={styles.selectCompact}
            value={priorityFilter}
            onChange={(e) => {
              setPriorityFilter(e.target.value);
              resetPaging();
            }}
          >
            <option value="all">All Priorities</option>
            {HELP_TICKET_PRIORITIES.map((p) => (
              <option key={p} value={p}>
                {p.toUpperCase()}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by category"
            className={styles.selectCompact}
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              resetPaging();
            }}
          >
            <option value="all">All Categories</option>
            {HELP_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter by assignee"
            className={styles.selectCompact}
            value={assigneeFilter}
            onChange={(e) => {
              setAssigneeFilter(e.target.value);
              resetPaging();
            }}
          >
            <option value="all">All Assignees</option>
            <option value="me">Assigned to Me</option>
            <option value="unassigned">Unassigned</option>
            {assigneeOptions.map((adminEmailOpt) => (
              <option key={adminEmailOpt} value={adminEmailOpt}>
                {adminEmailOpt}
              </option>
            ))}
          </select>
        </div>

        <div className={styles.filterRow} role="tablist" aria-label="Filter by status">
          <button
            type="button"
            role="tab"
            aria-selected={statusFilter === "all"}
            className={`${styles.filterBtn} ${statusFilter === "all" ? styles.filterBtnActive : ""}`}
            onClick={() => {
              setStatusFilter("all");
              resetPaging();
            }}
          >
            All
            {!countsDegraded && statusCounts?.total !== undefined ? ` (${statusCounts.total})` : ""}
          </button>
          {HELP_TICKET_STATUSES.map((st) => (
            <button
              key={st}
              type="button"
              role="tab"
              aria-selected={statusFilter === st}
              className={`${styles.filterBtn} ${statusFilter === st ? styles.filterBtnActive : ""}`}
              onClick={() => {
                setStatusFilter(st);
                resetPaging();
              }}
            >
              {STATUS_LABELS[st] || st}
              {!countsDegraded && statusCounts && typeof statusCounts[st] === "number"
                ? ` (${statusCounts[st]})`
                : ""}
            </button>
          ))}
        </div>

        <div className={styles.filterRow} role="group" aria-label="Quick queue filters">
          <button
            type="button"
            aria-pressed={assigneeFilter === "me"}
            className={`${styles.filterBtn} ${assigneeFilter === "me" ? styles.filterBtnActive : ""}`}
            onClick={() => {
              setAssigneeFilter((cur) => (cur === "me" ? "all" : "me"));
              resetPaging();
            }}
          >
            My Queue
          </button>
          <button
            type="button"
            aria-pressed={assigneeFilter === "unassigned"}
            className={`${styles.filterBtn} ${assigneeFilter === "unassigned" ? styles.filterBtnActive : ""}`}
            onClick={() => {
              setAssigneeFilter((cur) => (cur === "unassigned" ? "all" : "unassigned"));
              resetPaging();
            }}
          >
            Unassigned
          </button>
          <button
            type="button"
            aria-pressed={priorityFilter === "urgent"}
            className={`${styles.filterBtn} ${priorityFilter === "urgent" ? styles.filterBtnActive : ""}`}
            onClick={() => {
              setPriorityFilter((cur) => (cur === "urgent" ? "all" : "urgent"));
              resetPaging();
            }}
          >
            Urgent
          </button>
          {(hasExtraFilter || helpTicketSearch.trim().length > 0) && (
            <button
              type="button"
              className={styles.filterBtn}
              onClick={() => {
                setStatusFilter("all");
                setPriorityFilter("all");
                setCategoryFilter("all");
                setAssigneeFilter("all");
                setHelpTicketSearch("");
                resetPaging();
              }}
            >
              Clear filters
            </button>
          )}
        </div>

        <div className={styles.labelWithAction}>
          <p className={styles.shortcutHint}>
            Shortcuts: j/k next or previous ticket, r focus reply, Esc close workspace, Ctrl/Cmd+Enter send reply or note.
          </p>
          {countsDegraded && (
            <span className={styles.shortcutHint}>
              Status counts initializing (run rebuild_help_ticket_status_counts for exact totals).
            </span>
          )}
        </div>
      </div>

      {rows.length > 0 && (
        <div className={styles.bulkBar}>
          <label className={styles.bulkSelectLabel}>
            <input
              type="checkbox"
              className={`${styles.selectCheckbox} ${styles.bulkSelectCheckbox}`}
              checked={allPageSelected}
              onChange={toggleSelectAllOnPage}
            />
            <span>
              {selectedIds.length > 0 ? `${selectedIds.length} selected` : "Select page"}
            </span>
          </label>
          {selectedIds.length > 0 && (
            <>
              {resolvedAdminEmail && (
                <button
                  type="button"
                  className={styles.btnSecondary}
                  disabled={bulkBusy}
                  onClick={() =>
                    void submitBulkUpdate({ assignedAdminEmail: resolvedAdminEmail })
                  }
                >
                  <UserCheck size={13} />
                  <span>Assign to me</span>
                </button>
              )}
              <button
                type="button"
                className={styles.btnSecondary}
                disabled={bulkBusy}
                onClick={() =>
                  void submitBulkUpdate({
                    status: "resolved",
                    ...(bulkNote.trim() ? { resolutionNote: bulkNote.trim() } : {}),
                  })
                }
              >
                <CheckCircle size={13} />
                <span>Bulk Resolve</span>
              </button>
              <button
                type="button"
                className={styles.btnSecondary}
                disabled={bulkBusy}
                onClick={() =>
                  void submitBulkUpdate({
                    status: "closed",
                    ...(bulkNote.trim() ? { resolutionNote: bulkNote.trim() } : {}),
                  })
                }
              >
                <span>Bulk Close</span>
              </button>
              <select
                aria-label="Bulk status"
                className={styles.selectCompact}
                value={bulkStatus}
                disabled={bulkBusy}
                onChange={(e) => setBulkStatus(e.target.value)}
              >
                <option value="">Set status...</option>
                {HELP_TICKET_STATUSES.map((st) => (
                  <option key={st} value={st}>
                    {STATUS_LABELS[st] || st}
                  </option>
                ))}
              </select>
              <select
                aria-label="Bulk priority"
                className={styles.selectCompact}
                value={bulkPriority}
                disabled={bulkBusy}
                onChange={(e) => setBulkPriority(e.target.value)}
              >
                <option value="">Set priority...</option>
                {HELP_TICKET_PRIORITIES.map((p) => (
                  <option key={p} value={p}>
                    {p.toUpperCase()}
                  </option>
                ))}
              </select>
              <select
                aria-label="Bulk assignee"
                className={styles.selectCompact}
                value={bulkAssignee}
                disabled={bulkBusy}
                onChange={(e) => setBulkAssignee(e.target.value)}
              >
                <option value="__keep__">Set assignee...</option>
                <option value="">Unassigned</option>
                {assigneeOptions.map((emailOpt) => (
                  <option key={emailOpt} value={emailOpt}>
                    {emailOpt}
                  </option>
                ))}
              </select>
              <input
                type="text"
                aria-label="Bulk resolution note"
                className={`${styles.inputInline} ${styles.bulkNoteInput}`}
                maxLength={1000}
                placeholder="Optional note..."
                value={bulkNote}
                disabled={bulkBusy}
                onChange={(e) => setBulkNote(e.target.value)}
              />
              <button
                type="button"
                className={styles.btnPrimary}
                disabled={
                  bulkBusy ||
                  (!bulkStatus &&
                    !bulkPriority &&
                    bulkAssignee === "__keep__" &&
                    !bulkNote.trim())
                }
                onClick={() =>
                  void submitBulkUpdate({
                    ...(bulkStatus ? { status: bulkStatus } : {}),
                    ...(bulkPriority ? { priority: bulkPriority } : {}),
                    ...(bulkAssignee !== "__keep__"
                      ? { assignedAdminEmail: bulkAssignee }
                      : {}),
                    ...(bulkNote.trim() ? { resolutionNote: bulkNote.trim() } : {}),
                  })
                }
              >
                {bulkBusy ? "Updating..." : "Apply Bulk"}
              </button>
              <button
                type="button"
                className={styles.btnSecondary}
                disabled={bulkBusy}
                onClick={() => {
                  setSelectedIds([]);
                  setBulkStatus("");
                  setBulkPriority("");
                  setBulkAssignee("__keep__");
                  setBulkNote("");
                  setBulkFeedback(null);
                }}
              >
                Clear
              </button>
            </>
          )}
          {bulkFeedback && (
            <span className={bulkFeedback.ok ? styles.feedbackText : styles.errorText}>
              {bulkFeedback.text}
            </span>
          )}
        </div>
      )}

      {listError && (
        <div className={styles.errorText} role="alert">
          {listError}
        </div>
      )}

      {isBusyList && rows.length === 0 ? (
        <p className={styles.stateText}>Loading tickets...</p>
      ) : (
        <>
          {rows.length === 0 ? (
            <p className={styles.stateText}>No tickets found.</p>
          ) : (
          <div className={styles.list}>
            {rows.map((ticket) => {
              const id = ticket.id;
              const isExpanded = expandedId === id;
              const normStatus = normalizeTicketStatus(ticket.status);
              const isClosed = normStatus === "closed";
              const isResolved = normStatus === "resolved";
              const refCode = ticket.reference_code || formatTicketReferenceFallback(id);
              const events = historyMap[id] || [];
              const busy = Boolean(busyTicketIds[id]) || (bulkBusy && selectedIds.includes(id));
              const feedback = rowFeedback[id];
              const savedAssignee = String(ticket.assigned_admin_email || "").toLowerCase().trim();
              const savedNote = String(ticket.resolution_note || "").trim();
              const draftStatus = statusDrafts[id] ?? normStatus;
              const draftPriority = priorityDrafts[id] ?? normalizeTicketPriority(ticket.priority);
              const draftAssignee = assigneeDrafts[id] ?? savedAssignee;
              const draftNote = resolutionDrafts[id] ?? (ticket.resolution_note || "");
              const hasUnsavedChanges =
                draftStatus !== normStatus ||
                draftPriority !== normalizeTicketPriority(ticket.priority) ||
                draftAssignee.trim().toLowerCase() !== savedAssignee ||
                draftNote.trim() !== savedNote;

              return (
                <article key={id} id={`admin-ticket-row-${id}`} className={styles.ticketRow}>
                  <div className={styles.ticketHeader}>
                    <div className={styles.ticketTitleFlex}>
                      <input
                        type="checkbox"
                        aria-label={`Select ticket ${refCode}`}
                        className={styles.selectCheckbox}
                        checked={selectedIds.includes(id)}
                        onChange={() => toggleSelectOne(id)}
                      />
                      <div className={styles.ticketTitleBlock}>
                        <AdminTranslatableText
                          as="h2"
                          text={ticket.subject}
                          className={styles.ticketSubject}
                          preferredLanguage={ticket.preferred_language}
                        />
                        <div className={styles.metaRow}>
                          <button
                            type="button"
                            className={styles.refCodeBtn}
                            title="Copy reference code"
                            onClick={() => handleCopyRef(id, refCode)}
                          >
                            {copiedRefId === id ? "Copied" : refCode}
                          </button>
                          <span className={getStatusClass(ticket.status)}>
                            {STATUS_LABELS[normStatus] || ticket.status}
                          </span>
                          <span className={styles.statusTag}>
                            {normalizeTicketPriority(ticket.priority)}
                          </span>
                          <span>{ticket.category}</span>
                          <span>
                            {savedAssignee ? `Assigned: ${savedAssignee}` : "Unassigned"}
                          </span>
                          <span>
                            {new Date(ticket.created_at).toLocaleString("en-GB", {
                              day: "numeric",
                              month: "short",
                              year: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className={styles.actionsRow}>
                      <button
                        type="button"
                        className={styles.btnPrimary}
                        onClick={() => toggleWorkspace(ticket)}
                      >
                        {isExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        <span>{isExpanded ? "Hide Workspace" : "Manage & History"}</span>
                      </button>

                      {!savedAssignee && !isClosed && resolvedAdminEmail && (
                        <button
                          type="button"
                          className={styles.btnSecondary}
                          disabled={busy}
                          onClick={() =>
                            void submitAdminAction(
                              id,
                              {
                                action: "update_status",
                                assignedAdminEmail: resolvedAdminEmail,
                                ...(normStatus === "open" || normStatus === "reopened"
                                  ? { status: "in_progress" }
                                  : {}),
                              },
                              "Ticket assigned to you."
                            )
                          }
                        >
                          <UserCheck size={13} />
                          <span>Take</span>
                        </button>
                      )}

                      {!isResolved && !isClosed && (
                        <button
                          type="button"
                          className={styles.btnSecondary}
                          disabled={busy}
                          onClick={() => {
                            const nextNote =
                              resolutionDrafts[id] !== undefined
                                ? resolutionDrafts[id].trim()
                                : undefined;
                            void submitAdminAction(
                              id,
                              {
                                action: "resolve",
                                ...(nextNote !== undefined && nextNote !== savedNote
                                  ? { resolutionNote: nextNote }
                                  : {}),
                              },
                              "Marked as Resolved."
                            );
                          }}
                        >
                          <CheckCircle size={13} />
                          <span>Resolve</span>
                        </button>
                      )}

                      {!isClosed ? (
                        <button
                          type="button"
                          className={styles.btnSecondary}
                          disabled={busy}
                          onClick={async () => {
                            if (isTicketLocked(id)) return;
                            const editedNote =
                              resolutionDrafts[id] !== undefined &&
                              resolutionDrafts[id].trim() !== savedNote
                                ? resolutionDrafts[id].trim()
                                : undefined;
                            setTicketBusy(id, true);
                            try {
                              const ok = await handleCloseTicket(ticket, {
                                ...(useLocalRows ? { skipRefresh: true } : {}),
                                ...(editedNote !== undefined ? { resolutionNote: editedNote } : {}),
                                onResolutionNoteNotSaved: () => {
                                  preserveNoteDraftIdsRef.current.add(id);
                                },
                              });
                              if (ok) {
                                if (useLocalRows) parentStaleRef.current = true;
                                await refreshLocalState(isExpanded ? id : undefined);
                              }
                            } finally {
                              setTicketBusy(id, false);
                            }
                          }}
                        >
                          <span>Close</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className={styles.btnSecondary}
                          disabled={busy}
                          onClick={() =>
                            void submitAdminAction(id, { action: "reopen" }, "Ticket reopened.")
                          }
                        >
                          <RotateCcw size={13} />
                          <span>Reopen</span>
                        </button>
                      )}

                      <button
                        type="button"
                        className={styles.btnDanger}
                        disabled={busy || loading}
                        aria-label="Delete ticket"
                        onClick={async () => {
                          if (isTicketLocked(id)) return;
                          setTicketBusy(id, true);
                          try {
                            const ok = await handleDeleteTicket(
                              id,
                              useLocalRows ? { skipRefresh: true } : undefined
                            );
                            if (ok) {
                              if (useLocalRows) parentStaleRef.current = true;
                              preserveNoteDraftIdsRef.current.delete(id);
                              setExpandedId((cur) => (cur === id ? null : cur));
                              setSelectedIds((prev) => prev.filter((item) => item !== id));
                              setHistoryMap((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              setHistoryTruncatedMap((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              setReplyDrafts((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              setNoteDrafts((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              setStatusDrafts((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              setPriorityDrafts((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              setAssigneeDrafts((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              setResolutionDrafts((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              setRowFeedback((prev) => {
                                const next = { ...prev };
                                delete next[id];
                                return next;
                              });
                              await refreshLocalState();
                            }
                          } finally {
                            setTicketBusy(id, false);
                          }
                        }}
                      >
                        <Trash2 size={13} />
                        <span>Delete</span>
                      </button>
                    </div>
                  </div>

                  <p className={styles.senderLine}>
                    <strong>From:</strong> {ticket.name ? `${ticket.name} — ` : ""}
                    <button
                      type="button"
                      className={styles.inlineLinkBtn}
                      title="Filter queue to this user's tickets"
                      onClick={() => {
                        setHelpTicketSearch(ticket.user_email || "");
                        resetPaging();
                      }}
                    >
                      {ticket.user_email}
                    </button>
                    {ticket.client_type ? ` · ${ticket.client_type}` : ""}
                    {ticket.preferred_language ? ` · lang:${ticket.preferred_language}` : ""}
                  </p>
                  {renderMetadataChips(ticket.metadata)}
                  <AdminTranslatableText
                    text={ticket.message}
                    className={styles.messageText}
                    preferredLanguage={ticket.preferred_language}
                  />

                  {ticket.admin_reply && !isExpanded && (
                    <div className={styles.latestReplyStrip}>
                      <span className={styles.fieldLabel}>
                        Latest Admin Reply
                        {ticket.replied_at
                          ? ` · ${new Date(ticket.replied_at).toLocaleString("en-GB", {
                              day: "numeric",
                              month: "short",
                              year: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}`
                          : ""}
                      </span>
                      <AdminTranslatableText
                        as="span"
                        text={ticket.admin_reply}
                        preferredLanguage={ticket.preferred_language}
                      />
                    </div>
                  )}

                  {feedback && (
                    <div className={feedback.ok ? styles.feedbackText : styles.errorText}>
                      {feedback.text}
                    </div>
                  )}

                  {isExpanded && (
                    <div className={styles.inlineWorkspace}>
                      <div className={styles.inlineGrid}>
                        <div className={styles.fieldGroup}>
                          <label htmlFor={`admin-status-${id}`} className={styles.fieldLabel}>
                            Status
                          </label>
                          <select
                            id={`admin-status-${id}`}
                            className={styles.selectCompact}
                            value={draftStatus}
                            disabled={busy}
                            onChange={(e) =>
                              setStatusDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                            }
                          >
                            {HELP_TICKET_STATUSES.map((st) => (
                              <option key={st} value={st}>
                                {STATUS_LABELS[st] || st}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className={styles.fieldGroup}>
                          <label htmlFor={`admin-prio-${id}`} className={styles.fieldLabel}>
                            Priority
                          </label>
                          <select
                            id={`admin-prio-${id}`}
                            className={styles.selectCompact}
                            value={draftPriority}
                            disabled={busy}
                            onChange={(e) =>
                              setPriorityDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                            }
                          >
                            {HELP_TICKET_PRIORITIES.map((p) => (
                              <option key={p} value={p}>
                                {p.toUpperCase()}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className={styles.fieldGroup}>
                          <label htmlFor={`admin-assignee-${id}`} className={styles.fieldLabel}>
                            Assigned Admin
                          </label>
                          <select
                            id={`admin-assignee-${id}`}
                            className={styles.selectCompact}
                            value={draftAssignee}
                            disabled={busy}
                            onChange={(e) =>
                              setAssigneeDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                            }
                          >
                            <option value="">Unassigned</option>
                            {Array.from(
                              new Set(
                                [
                                  ...assigneeOptions,
                                  savedAssignee,
                                  draftAssignee.toLowerCase().trim(),
                                ].filter(Boolean)
                              )
                            )
                              .sort()
                              .map((emailOpt) => (
                                <option key={emailOpt} value={emailOpt}>
                                  {emailOpt}
                                </option>
                              ))}
                          </select>
                        </div>
                      </div>

                      <div className={styles.fieldGroup}>
                        <div className={styles.labelWithAction}>
                          <label htmlFor={`admin-resnote-${id}`} className={styles.fieldLabel}>
                            Resolution / Status Note (visible to user)
                          </label>
                          {(draftNote || savedNote) && (
                            <button
                              type="button"
                              className={styles.macroBtn}
                              disabled={busy}
                              onClick={() =>
                                setResolutionDrafts((prev) => ({ ...prev, [id]: "" }))
                              }
                            >
                              Clear note
                            </button>
                          )}
                        </div>
                        <input
                          id={`admin-resnote-${id}`}
                          type="text"
                          className={styles.inputInline}
                          maxLength={1000}
                          placeholder="Optional summary shown when status changes..."
                          value={draftNote}
                          disabled={busy}
                          onChange={(e) =>
                            setResolutionDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                          }
                        />
                      </div>

                      <div className={styles.inlineActionBar}>
                        <button
                          type="button"
                          className={styles.btnSecondary}
                          disabled={busy || !hasUnsavedChanges}
                          onClick={() => {
                            const payload: Record<string, any> = {
                              action: "update_status",
                            };
                            if (draftStatus !== normStatus) {
                              payload.status = draftStatus;
                            }
                            if (draftPriority !== normalizeTicketPriority(ticket.priority)) {
                              payload.priority = draftPriority;
                            }
                            const nextAssignee = draftAssignee.trim().toLowerCase();
                            if (nextAssignee !== savedAssignee) {
                              payload.assignedAdminEmail = nextAssignee;
                            }
                            const nextNote = draftNote.trim();
                            if (nextNote !== savedNote) {
                              payload.resolutionNote = nextNote;
                            }
                            void submitAdminAction(
                              id,
                              payload,
                              "Ticket details updated."
                            );
                          }}
                        >
                          Save Changes
                        </button>
                        {resolvedAdminEmail && draftAssignee !== resolvedAdminEmail && (
                          <button
                            type="button"
                            className={styles.btnSecondary}
                            disabled={busy}
                            onClick={() =>
                              void submitAdminAction(
                                id,
                                {
                                  action: "update_status",
                                  assignedAdminEmail: resolvedAdminEmail,
                                },
                                "Ticket assigned to you."
                              )
                            }
                          >
                            Assign to me
                          </button>
                        )}
                        {savedAssignee && (
                          <button
                            type="button"
                            className={styles.btnSecondary}
                            disabled={busy}
                            onClick={() =>
                              void submitAdminAction(
                                id,
                                {
                                  action: "update_status",
                                  assignedAdminEmail: "",
                                },
                                "Ticket unassigned."
                              )
                            }
                          >
                            Unassign
                          </button>
                        )}
                        {hasUnsavedChanges && (
                          <span className={styles.unsavedTag}>Unsaved changes</span>
                        )}
                      </div>

                      {!isClosed && (
                        <div className={styles.fieldGroup}>
                          <label htmlFor={`admin-reply-${id}`} className={styles.fieldLabel}>
                            Public Reply (sent to user &amp; saved in history)
                          </label>
                          <div className={styles.macroRow}>
                            {REPLY_MACROS.map((macro) => (
                              <button
                                key={macro.label}
                                type="button"
                                className={styles.macroBtn}
                                disabled={busy}
                                onClick={() =>
                                  setReplyDrafts((prev) => ({
                                    ...prev,
                                    [id]: prev[id]?.trim()
                                      ? `${prev[id].trim()}\n\n${macro.text}`
                                      : macro.text,
                                  }))
                                }
                              >
                                + {macro.label}
                              </button>
                            ))}
                          </div>
                          <textarea
                            id={`admin-reply-${id}`}
                            className={styles.textArea}
                            maxLength={2000}
                            placeholder="Write response to the user..."
                            value={replyDrafts[id] || ""}
                            disabled={busy}
                            onChange={(e) =>
                              setReplyDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                                e.preventDefault();
                                void submitReplyAndOptionallyTransition(id);
                              }
                            }}
                          />
                          <div className={styles.inlineActionBar}>
                            <button
                              type="button"
                              className={styles.btnPrimary}
                              disabled={busy || !(replyDrafts[id] || "").trim()}
                              onClick={() => void submitReplyAndOptionallyTransition(id)}
                            >
                              <Reply size={13} />
                              <span>Send Reply</span>
                            </button>
                            <button
                              type="button"
                              className={styles.btnSecondary}
                              disabled={busy || !(replyDrafts[id] || "").trim()}
                              onClick={() =>
                                void submitReplyAndOptionallyTransition(id, "resolve")
                              }
                            >
                              Send &amp; Resolve
                            </button>
                            <button
                              type="button"
                              className={styles.btnSecondary}
                              disabled={busy || !(replyDrafts[id] || "").trim()}
                              onClick={() =>
                                void submitReplyAndOptionallyTransition(id, "close")
                              }
                            >
                              Send &amp; Close
                            </button>
                          </div>
                        </div>
                      )}

                      <div className={styles.fieldGroup}>
                        <label htmlFor={`admin-note-${id}`} className={styles.fieldLabel}>
                          Internal Staff Note (admins only)
                        </label>
                        <textarea
                          id={`admin-note-${id}`}
                          className={styles.textArea}
                          maxLength={2000}
                          placeholder="Internal investigation note..."
                          value={noteDrafts[id] || ""}
                          disabled={busy}
                          onChange={(e) =>
                            setNoteDrafts((prev) => ({ ...prev, [id]: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                              e.preventDefault();
                              const trimmedNote = (noteDrafts[id] || "").trim();
                              if (!trimmedNote || busy) return;
                              void submitAdminAction(
                                id,
                                { action: "note", noteText: trimmedNote },
                                "Internal note saved."
                              ).then((ok) => {
                                if (ok) {
                                  setNoteDrafts((prev) => ({ ...prev, [id]: "" }));
                                }
                              });
                            }
                          }}
                        />
                        <div>
                          <button
                            type="button"
                            className={styles.btnSecondary}
                            disabled={busy || !(noteDrafts[id] || "").trim()}
                            onClick={async () => {
                              const ok = await submitAdminAction(
                                id,
                                {
                                  action: "note",
                                  noteText: (noteDrafts[id] || "").trim(),
                                },
                                "Internal note saved."
                              );
                              if (ok) {
                                setNoteDrafts((prev) => ({ ...prev, [id]: "" }));
                              }
                            }}
                          >
                            Add Internal Note
                          </button>
                        </div>
                      </div>

                      <div className={styles.fieldGroup}>
                        <span className={styles.fieldLabel}>Ticket History</span>
                        {historyLoadingId === id ? (
                          <span className={styles.subtitle}>Loading history...</span>
                        ) : events.length === 0 ? (
                          <span className={styles.subtitle}>No history events found.</span>
                        ) : (
                          <>
                            {historyTruncatedMap[id] && (
                              <p className={styles.pageInfo}>
                                Showing the latest 200 history events.
                              </p>
                            )}
                            <div className={styles.timeline}>
                            {events.map((ev) => (
                              <div key={ev.id} className={styles.timelineItem}>
                                <div className={styles.timelineMeta}>
                                  <span className={styles.timelineActor}>
                                    {ev.actor_label || ev.actor_type}
                                    {ev.actor_email ? ` (${ev.actor_email})` : ""}
                                  </span>
                                  <span>{ev.event_type}</span>
                                  {ev.from_status && ev.to_status && ev.from_status !== ev.to_status && (
                                    <span>
                                      {ev.from_status} -&gt; {ev.to_status}
                                    </span>
                                  )}
                                  {ev.is_internal && (
                                    <span className={styles.internalTag}>Internal</span>
                                  )}
                                  <span>
                                    {new Date(ev.created_at).toLocaleString("en-GB", {
                                      day: "numeric",
                                      month: "short",
                                      year: "numeric",
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}
                                  </span>
                                </div>
                                {ev.message &&
                                  (ev.actor_type === "user" ? (
                                    <AdminTranslatableText
                                      text={ev.message}
                                      className={styles.timelineBody}
                                      preferredLanguage={ticket.preferred_language}
                                    />
                                  ) : (
                                    <p className={styles.timelineBody}>{ev.message}</p>
                                  ))}
                              </div>
                            ))}
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
          )}

          {(rows.length > 0 || helpTicketsPage > 0) && (
          <div className={styles.paginationRow}>
            <button
              type="button"
              onClick={() => {
                setSelectedIds([]);
                setHelpTicketsPage((p) => Math.max(0, p - 1));
              }}
              disabled={helpTicketsPage === 0 || filterLoading || (!useLocalRows && loading)}
              className={styles.btnSecondary}
            >
              Prev
            </button>
            <span className={styles.pageInfo}>
              Page {helpTicketsPage + 1} of {displayTotalPages} ({totalCount} total)
            </span>
            <button
              type="button"
              onClick={() => {
                const lastParentRow = !useLocalRows ? helpTickets[helpTickets.length - 1] : null;
                const cursorForNext = useLocalRows
                  ? nextCursor
                  : lastParentRow?.created_at && lastParentRow?.id
                  ? encodeTicketCursor(lastParentRow.created_at, lastParentRow.id)
                  : null;
                if (cursorForNext) {
                  setCursorStack((prev) => {
                    const copy = prev.slice(0, helpTicketsPage + 1);
                    copy[helpTicketsPage + 1] = cursorForNext;
                    return copy;
                  });
                }
                setSelectedIds([]);
                setHelpTicketsPage((p) => p + 1);
              }}
              disabled={!canGoNext || filterLoading || (!useLocalRows && loading)}
              className={styles.btnSecondary}
            >
              Next
            </button>
          </div>
          )}
        </>
      )}
    </section>
  );
});
