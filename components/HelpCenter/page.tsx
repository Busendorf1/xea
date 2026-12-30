"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Check, ChevronDown, ChevronUp, RefreshCw, Send } from "lucide-react";
import styles from "./page.module.css";
import { helpSchema } from "@/lib/validationSchemas";
import { useI18n } from "@/lib/i18n/I18nProvider";
import {
  HELP_CATEGORIES,
  HELP_MAX_MESSAGE_LENGTH,
  HELP_MAX_SUBJECT_LENGTH,
  HELP_TICKET_PRIORITIES,
  HELP_TICKET_STATUSES,
  formatTicketReferenceFallback,
  normalizeTicketPriority,
  normalizeTicketStatus,
  type HelpTicketEventRecord,
  type HelpTicketPriority,
  type HelpTicketRecord,
} from "@/lib/helpcenter/constants";
import { HelpTranslatableText, TicketHistoryPanel } from "./TicketHistoryPanel";

interface HelpCenterProps {
  session: {
    user?: {
      email?: string | null;
      name?: string | null;
    };
  } | null;
  embedded?: boolean;
  onBackToFeed?: () => void;
  initialReturnTo?: string;
  initialQuery?: Record<string, string>;
}

const CATEGORIES = [...HELP_CATEGORIES];

function parseHelpQueryPrefill(params: { get: (k: string) => string | null }) {
  const cat = params.get("category");
  const subjectParam = (params.get("subject") || "")
    .replace(/[\u0000-\u001F\u007F]/g, "")
    .trim()
    .slice(0, HELP_MAX_SUBJECT_LENGTH);
  const reportAdId = params.get("reportAdId");
  const advertiserEmail = params.get("advertiserEmail");
  const reportType = params.get("type");
  const alreadyReported = params.get("reported") === "1";

  if (reportAdId) {
    const subjectText =
      reportType === "advertiser"
        ? `Report Advertiser: ${advertiserEmail || "Unknown"} (Ad ID: ${reportAdId})`
        : reportType === "dont_show"
        ? `Don't Show This Ad Again (Ad ID: ${reportAdId})`
        : `Report Ad ID: ${reportAdId}`;
    const defaultMessage =
      reportType === "dont_show"
        ? "Reason for hiding this ad from my feed: "
        : alreadyReported
        ? `This ${reportType === "advertiser" ? "advertiser" : "ad"} has already been blocked from my feed. Additional details: `
        : `Reason for reporting this ${reportType === "advertiser" ? "advertiser" : "ad"}: `;
    return {
      category: "Ad or Highlight Problem",
      subject: subjectText.slice(0, HELP_MAX_SUBJECT_LENGTH),
      message: defaultMessage,
    };
  }

  const matchedCat = cat
    ? (CATEGORIES as string[]).find((c) => c.toLowerCase() === cat.trim().toLowerCase())
    : undefined;
  if (matchedCat || subjectParam) {
    return {
      ...(matchedCat ? { category: matchedCat } : {}),
      ...(subjectParam ? { subject: subjectParam } : {}),
    };
  }
  return null;
}

function createClientIdempotencyKey(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `help-${crypto.randomUUID()}`;
    }
  } catch {}
  return `help-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

export default function HelpCenter({
  session,
  embedded = false,
  onBackToFeed,
  initialReturnTo,
  initialQuery,
}: HelpCenterProps) {
  const { t, language, dir } = useI18n();
  const userEmail = session?.user?.email ?? null;
  const ssrPrefill = initialQuery
    ? parseHelpQueryPrefill({ get: (k: string) => initialQuery[k] ?? null })
    : null;

  const categoryLabelMap: Record<string, string> = {
    "Account Issue": t("help.catAccount", "Account Issue"),
    "Ad or Highlight Problem": t("help.catAdProblem", "Ad or Highlight Problem"),
    "Payment / Earnings": t("help.catPayment", "Payment / Earnings"),
    "Suspended Account": t("help.catSuspended", "Suspended Account"),
    "Bug Report": t("help.catBug", "Bug Report"),
    Collaboration: t("help.catCollab", "Collaboration"),
    "Information Request": t("help.catInfo", "Information Request"),
    Other: t("help.catOther", "Other"),
  };

  const priorityLabelMap: Record<string, string> = {
    low: t("help.priorityLow", "Low"),
    normal: t("help.priorityNormal", "Normal"),
    high: t("help.priorityHigh", "High"),
    urgent: t("help.priorityUrgent", "Urgent"),
  };

  const statusLabel = useCallback(
    (status: string): string => {
      switch (normalizeTicketStatus(status)) {
        case "in_progress":
          return t("help.statusInProgress", "In Progress");
        case "pending":
          return t("help.statusPending", "Pending");
        case "replied":
          return t("help.statusReplied", "Replied");
        case "resolved":
          return t("help.statusResolved", "Resolved");
        case "closed":
          return t("help.statusClosed", "Closed");
        case "reopened":
          return t("help.statusReopened", "Reopened");
        default:
          return t("help.statusOpen", "Open");
      }
    },
    [t]
  );

  const [userHandle, setUserHandle] = useState<string>("");
  const [form, setForm] = useState<{
    name: string;
    email: string;
    category: string;
    priority: HelpTicketPriority;
    subject: string;
    message: string;
  }>({
    name: session?.user?.name ?? "",
    email: "",
    category: ssrPrefill?.category || CATEGORIES[0],
    priority: "normal",
    subject: ssrPrefill?.subject || "",
    message: ssrPrefill?.message || "",
  });

  const idemRef = useRef<{ key: string; fingerprint: string }>({
    key: createClientIdempotencyKey(),
    fingerprint: "",
  });
  const listAbortRef = useRef<AbortController | null>(null);
  const listSeqRef = useRef(0);
  const historyAbortMapRef = useRef<Record<string, AbortController>>({});
  const skipNextFilterFetchRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [loginReturnTo, setLoginReturnTo] = useState<string>(initialReturnTo || "/help");
  const [reportWarning, setReportWarning] = useState<{
    message: string;
    adId: string;
    advertiserEmail: string;
    reportType: string;
    reason: string;
  } | null>(null);
  const [retryingReport, setRetryingReport] = useState(false);

  const [tickets, setTickets] = useState<HelpTicketRecord[]>([]);
  const [loadingTickets, setLoadingTickets] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [ticketsError, setTicketsError] = useState<string | null>(null);

  const [expandedTicketId, setExpandedTicketId] = useState<string | null>(null);
  const [eventsMap, setEventsMap] = useState<Record<string, HelpTicketEventRecord[]>>({});
  const [historyTruncatedMap, setHistoryTruncatedMap] = useState<Record<string, boolean>>({});
  const [historyLoadingId, setHistoryLoadingId] = useState<string | null>(null);
  const [historyErrors, setHistoryErrors] = useState<Record<string, string | null>>({});

  useEffect(() => {
    if (!userEmail) return;
    const controller = new AbortController();
    fetch("/api/profile", { signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.username) {
          const formatted = `@${String(data.username).replace(/^@/, "")}`;
          setUserHandle(formatted);
          setForm((prev) => ({
            ...prev,
            email: formatted,
            name: prev.name || data.username,
          }));
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [userEmail]);

  const fetchTickets = useCallback(
    async (opts?: { cursor?: string | null; fresh?: boolean; filter?: string }) => {
      if (!userEmail) return;
      const isAppend = Boolean(opts?.cursor);
      const activeFilter = opts?.filter ?? statusFilter;
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      const seq = ++listSeqRef.current;

      if (isAppend) {
        setLoadingMore(true);
      } else {
        setLoadingMore(false);
        setLoadingTickets(true);
      }
      setTicketsError(null);

      try {
        const qs = new URLSearchParams({ limit: "20" });
        if (activeFilter && activeFilter !== "all") qs.set("status", activeFilter);
        if (opts?.cursor) qs.set("cursor", opts.cursor);
        if (opts?.fresh) qs.set("fresh", "1");

        const res = await fetch(`/api/helpcenter?${qs.toString()}`, {
          cache: "no-store",
          credentials: "same-origin",
          signal: controller.signal,
        });
        const json = await res.json().catch(() => ({}));
        if (seq !== listSeqRef.current) return;
        if (!res.ok) {
          setTicketsError(json?.error || t("help.networkError", "Something went wrong. Please try again."));
          return;
        }
        const rows: HelpTicketRecord[] = Array.isArray(json?.tickets) ? json.tickets : [];
        setTickets((prev) => {
          if (!isAppend) return rows;
          const seen = new Set(prev.map((item) => item.id));
          return [...prev, ...rows.filter((item) => !seen.has(item.id))];
        });
        setHasMore(Boolean(json?.hasMore));
        setNextCursor(typeof json?.nextCursor === "string" ? json.nextCursor : null);
      } catch (err: any) {
        if (err?.name === "AbortError") return;
        if (seq !== listSeqRef.current) return;
        setTicketsError(t("help.networkError", "Something went wrong. Please try again."));
      } finally {
        if (seq === listSeqRef.current) {
          if (isAppend) setLoadingMore(false);
          else setLoadingTickets(false);
        }
      }
    },
    [userEmail, statusFilter, t]
  );

  useEffect(() => {
    return () => {
      listAbortRef.current?.abort();
      Object.values(historyAbortMapRef.current).forEach((c) => c.abort());
      historyAbortMapRef.current = {};
    };
  }, []);

  useEffect(() => {
    if (!userEmail) return;
    if (skipNextFilterFetchRef.current) {
      skipNextFilterFetchRef.current = false;
      return;
    }
    void fetchTickets({ filter: statusFilter });
  }, [userEmail, statusFilter, fetchTickets]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    setLoginReturnTo(`${window.location.pathname}${window.location.search}` || "/help");
    const params = new URLSearchParams(window.location.search);
    const prefill = parseHelpQueryPrefill(params);
    if (prefill) {
      setForm((prev) => ({
        ...prev,
        ...(prefill.category ? { category: prefill.category } : {}),
        ...(prefill.subject ? { subject: prev.subject || prefill.subject } : {}),
        ...(prefill.message ? { message: prev.message || prefill.message } : {}),
      }));
    }
  }, []);

  const loadTicketHistory = useCallback(
    async (ticketId: string, force = false) => {
      if (!force && eventsMap[ticketId]) return;
      historyAbortMapRef.current[ticketId]?.abort();
      const controller = new AbortController();
      historyAbortMapRef.current[ticketId] = controller;
      setHistoryLoadingId(ticketId);
      setHistoryErrors((prev) => ({ ...prev, [ticketId]: null }));
      try {
        const res = await fetch(
          `/api/helpcenter?ticketId=${encodeURIComponent(ticketId)}${force ? "&fresh=1" : ""}`,
          { cache: "no-store", credentials: "same-origin", signal: controller.signal }
        );
        const json = await res.json().catch(() => ({}));
        if (historyAbortMapRef.current[ticketId] !== controller) return;
        if (!res.ok) {
          setHistoryErrors((prev) => ({
            ...prev,
            [ticketId]: json?.error || t("help.networkError", "Something went wrong. Please try again."),
          }));
          return;
        }
        if (Array.isArray(json?.events)) {
          setEventsMap((prev) => ({ ...prev, [ticketId]: json.events }));
        }
        if (typeof json?.historyTruncated === "boolean") {
          setHistoryTruncatedMap((prev) => ({ ...prev, [ticketId]: json.historyTruncated }));
        }
        if (json?.ticket) {
          setTickets((prev) =>
            prev.map((row) => (row.id === ticketId ? { ...row, ...json.ticket } : row))
          );
        }
      } catch (err: any) {
        if (err?.name === "AbortError") return;
        if (historyAbortMapRef.current[ticketId] !== controller) return;
        setHistoryErrors((prev) => ({
          ...prev,
          [ticketId]: t("help.networkError", "Something went wrong. Please try again."),
        }));
      } finally {
        if (historyAbortMapRef.current[ticketId] === controller) {
          delete historyAbortMapRef.current[ticketId];
        }
        setHistoryLoadingId((cur) => (cur === ticketId ? null : cur));
      }
    },
    [eventsMap, t]
  );

  const toggleHistory = (ticketId: string) => {
    if (expandedTicketId === ticketId) {
      setExpandedTicketId(null);
      return;
    }
    setExpandedTicketId(ticketId);
    void loadTicketHistory(ticketId, false);
  };

  const isPrefillOnlyMessage = (msg: string) => {
    const trimmed = msg.trim();
    return (
      !trimmed ||
      trimmed === "Reason for hiding this ad from my feed:" ||
      trimmed.endsWith("Additional details:") ||
      trimmed.endsWith("Reason for reporting this ad:") ||
      trimmed.endsWith("Reason for reporting this advertiser:") ||
      trimmed.endsWith("Reason for hiding this ad from my feed:")
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFieldErrors({});
    setError("");

    if (!userEmail) {
      setError(
        t(
          "help.signInPrompt",
          "Sign in to submit a tracked request. Locked out or appealing a suspension? Email support@paayh.com."
        )
      );
      return;
    }

    const trimmedMsg = form.message.trim();
    let reportMeta: Record<string, string> | undefined;
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const reportAdId = params.get("reportAdId");
      if (reportAdId) {
        if (isPrefillOnlyMessage(trimmedMsg)) {
          setFieldErrors({ message: t("help.addIssueDetails", "Please describe the issue before submitting your report.") });
          setError(t("help.addIssueDetails", "Please describe the issue before submitting your report."));
          return;
        }
        reportMeta = {
          reportAdId,
          reportType: params.get("type") || "ad",
          advertiserEmail: params.get("advertiserEmail") || "",
        };
      }
    }

    const submissionHandle = form.email.trim() || userHandle || "";
    const trimmedName = form.name.trim();
    const trimmedSubject = form.subject.trim();
    const fingerprint = JSON.stringify({
      category: form.category,
      priority: form.priority,
      subject: trimmedSubject,
      message: trimmedMsg,
      reportMeta: reportMeta || null,
    });
    if (idemRef.current.fingerprint && idemRef.current.fingerprint !== fingerprint) {
      idemRef.current = { key: createClientIdempotencyKey(), fingerprint };
    } else {
      idemRef.current.fingerprint = fingerprint;
    }
    const idempotencyKey = idemRef.current.key;

    const payload = {
      ...form,
      name: trimmedName,
      subject: trimmedSubject,
      message: trimmedMsg,
      email: submissionHandle || userEmail,
      username: submissionHandle || undefined,
      preferredLanguage: language,
      idempotencyKey,
      metadata: reportMeta,
    };

    const result = helpSchema.safeParse(payload);
    if (!result.success) {
      const errs: Record<string, string> = {};
      result.error.issues.forEach((issue) => {
        const key = issue.path[0] as string;
        if (!errs[key]) errs[key] = issue.message;
      });
      setFieldErrors(errs);
      setError(t("help.fixErrors", "Please fix the errors below before submitting."));
      return;
    }

    setSubmitting(true);
    setReportWarning(null);
    try {
      const response = await fetch("/api/helpcenter", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify(payload),
      });

      const resData = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(resData.error || t("help.submitFailed", "Failed to submit. Please try again."));
        return;
      }

      let adReportFailed = false;
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        const reportAdId = params.get("reportAdId");
        const alreadyReported = params.get("reported") === "1";
        const hasCustomDetails = !isPrefillOnlyMessage(trimmedMsg);
        if (reportAdId && (!alreadyReported || hasCustomDetails)) {
          const advertiserEmailVal = params.get("advertiserEmail") || "";
          const reportTypeVal = params.get("type") || "ad";
          try {
            const reportRes = await fetch("/api/campaigns/report", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              credentials: "same-origin",
              body: JSON.stringify({
                adId: reportAdId,
                advertiserEmail: advertiserEmailVal,
                reportType: reportTypeVal,
                reason: trimmedMsg,
              }),
            });
            if (!reportRes.ok) {
              const reportErrJson = await reportRes.json().catch(() => ({}));
              adReportFailed = true;
              setReportWarning({
                message:
                  reportErrJson?.error ||
                  "Your support ticket was saved, but the ad could not be reported automatically.",
                adId: reportAdId,
                advertiserEmail: advertiserEmailVal,
                reportType: reportTypeVal,
                reason: trimmedMsg,
              });
            }
          } catch {
            adReportFailed = true;
            setReportWarning({
              message:
                "Your support ticket was saved, but the ad could not be reported automatically due to a network error.",
              adId: reportAdId,
              advertiserEmail: advertiserEmailVal,
              reportType: reportTypeVal,
              reason: trimmedMsg,
            });
          }
        }
      }

      idemRef.current = { key: createClientIdempotencyKey(), fingerprint: "" };
      setSuccess(true);
      setForm({
        name: session?.user?.name ?? "",
        email: userHandle || "",
        category: CATEGORIES[0],
        priority: "normal",
        subject: "",
        message: "",
      });
      if (!adReportFailed && typeof window !== "undefined" && window.history.replaceState && !embedded) {
        window.history.replaceState({}, document.title, window.location.pathname);
        setLoginReturnTo(window.location.pathname || "/help");
      }
      if (statusFilter !== "all") {
        skipNextFilterFetchRef.current = true;
        setStatusFilter("all");
      }
      void fetchTickets({ fresh: true, filter: "all" });
      window.setTimeout(() => setSuccess(false), 5000);
    } catch {
      setError(t("help.networkError", "Something went wrong. Please try again."));
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryAdReport = async () => {
    if (!reportWarning || retryingReport) return;
    setRetryingReport(true);
    try {
      const reportRes = await fetch("/api/campaigns/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          adId: reportWarning.adId,
          advertiserEmail: reportWarning.advertiserEmail,
          reportType: reportWarning.reportType,
          reason: reportWarning.reason,
        }),
      });
      if (!reportRes.ok) {
        const errJson = await reportRes.json().catch(() => ({}));
        setReportWarning((prev) =>
          prev
            ? {
                ...prev,
                message:
                  errJson?.error ||
                  "The ad could not be reported automatically. Please try again later.",
              }
            : null
        );
        return;
      }
      setReportWarning(null);
      if (typeof window !== "undefined" && window.history.replaceState && !embedded) {
        window.history.replaceState({}, document.title, window.location.pathname);
        setLoginReturnTo(window.location.pathname || "/help");
      }
    } catch {
      setReportWarning((prev) =>
        prev
          ? {
              ...prev,
              message: "Network error while retrying ad report. Please try again.",
            }
          : null
      );
    } finally {
      setRetryingReport(false);
    }
  };

  const handleUserReply = async (ticketId: string, message: string) => {
    try {
      const res = await fetch("/api/helpcenter", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ action: "reply", ticketId, message }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          code: typeof json?.code === "string" ? json.code : undefined,
          retryAfter: typeof json?.retryAfter === "number" ? json.retryAfter : undefined,
          error: json?.error || t("help.submitFailed", "Failed to submit. Please try again."),
        };
      }
      if (json?.ticket) {
        setTickets((prev) => prev.map((row) => (row.id === ticketId ? { ...row, ...json.ticket } : row)));
      }
      await loadTicketHistory(ticketId, true);
      return { ok: true };
    } catch {
      return { ok: false, error: t("help.networkError", "Something went wrong. Please try again.") };
    }
  };

  const handleUserReopen = async (ticketId: string) => {
    try {
      const res = await fetch("/api/helpcenter", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ action: "reopen", ticketId }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        return { ok: false, error: json?.error || t("help.submitFailed", "Failed to submit. Please try again.") };
      }
      if (json?.ticket) {
        setTickets((prev) => prev.map((row) => (row.id === ticketId ? { ...row, ...json.ticket } : row)));
      }
      await loadTicketHistory(ticketId, true);
      return { ok: true };
    } catch {
      return { ok: false, error: t("help.networkError", "Something went wrong. Please try again.") };
    }
  };

  const getStatusPillClass = (status: string) => {
    const st = normalizeTicketStatus(status);
    if (st === "open" || st === "in_progress" || st === "reopened") {
      return `${styles.statusPill} ${styles.statusPillSolid}`;
    }
    if (st === "closed" || st === "resolved") {
      return `${styles.statusPill} ${styles.statusPillMuted}`;
    }
    return styles.statusPill;
  };

  return (
    <section
      className={`${styles.page} ${embedded ? styles.pageEmbedded : ""}`}
      dir={dir}
      aria-labelledby="help-center-title"
    >
      <header className={styles.header}>
        <div className={styles.titleBlock}>
          <h1 id="help-center-title" className={styles.title}>
            {t("help.title", "Help Center")}
          </h1>
          <p className={styles.subtitle}>
            {t(
              "help.subtitle",
              "Contact support or check your submitted requests."
            )}
          </p>
        </div>
        <div className={styles.headerActions}>
          {userEmail && (
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={loadingTickets}
              onClick={() => {
                void fetchTickets({ fresh: true, filter: statusFilter });
                if (expandedTicketId) {
                  void loadTicketHistory(expandedTicketId, true);
                }
              }}
            >
              <RefreshCw size={13} />
              <span>{t("common.refresh", "Refresh")}</span>
            </button>
          )}
          {onBackToFeed && (
            <button type="button" className={styles.secondaryBtn} onClick={onBackToFeed}>
              <ArrowLeft size={14} />
              <span>{t("common.backToFeed", "Back to Feed")}</span>
            </button>
          )}
        </div>
      </header>

      <section className={styles.section} aria-labelledby="help-form-heading">
        <div className={styles.sectionHeader}>
          <h2 id="help-form-heading" className={styles.sectionTitle}>
            {t("help.submitTicket", "Submit a Request")}
          </h2>
          <span className={styles.sectionHint}>
            {t("help.historyKeptNote", "Full request history stays visible here.")}
          </span>
        </div>

        {!userEmail && (
          <div className={styles.noticeStrip}>
            <p className={styles.emptySubtitle}>
              {t(
                "help.signInPrompt",
                "Sign in to submit a tracked request. Locked out or appealing a suspension? Email support@paayh.com."
              )}{" "}
              <a href={`/auth/login?connection=google-oauth2&returnTo=${encodeURIComponent(loginReturnTo)}`}>Google</a>{" "}
              /{" "}
              <a href={`/auth/login?connection=apple&returnTo=${encodeURIComponent(loginReturnTo)}`}>Apple</a>
            </p>
          </div>
        )}

        <form className={styles.form} onSubmit={(e) => void handleSubmit(e)}>
          <div className={styles.formGrid}>
            <div className={styles.formGroup}>
              <label htmlFor="help-name" className={styles.formLabel}>
                {t("help.name", "Your Name")}
              </label>
              <input
                id="help-name"
                type="text"
                className={styles.inputField}
                placeholder={t("help.name", "Your Name")}
                maxLength={100}
                value={form.name}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="help-handle" className={styles.formLabel}>
                {t("help.handle", "Username / Handle")}
              </label>
              <input
                id="help-handle"
                type="text"
                className={styles.inputField}
                placeholder={userEmail ? userEmail : "@username"}
                value={form.email || userHandle || (userEmail || "")}
                aria-invalid={Boolean(fieldErrors.email)}
                aria-describedby={fieldErrors.email ? "help-handle-error" : undefined}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, email: e.target.value })}
                readOnly={Boolean(userEmail)}
              />
              {fieldErrors.email && (
                <span id="help-handle-error" className={styles.fieldError}>
                  {fieldErrors.email}
                </span>
              )}
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="help-category" className={styles.formLabel}>
                {t("help.category", "Category")}
              </label>
              <select
                id="help-category"
                className={styles.selectField}
                value={form.category}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
              >
                {CATEGORIES.map((cat) => (
                  <option key={cat} value={cat}>
                    {categoryLabelMap[cat] || cat}
                  </option>
                ))}
              </select>
            </div>

            <div className={styles.formGroup}>
              <label htmlFor="help-priority" className={styles.formLabel}>
                {t("help.priorityLabel", "Priority")}
              </label>
              <select
                id="help-priority"
                className={styles.selectField}
                value={form.priority}
                disabled={!userEmail || submitting}
                onChange={(e) =>
                  setForm({ ...form, priority: normalizeTicketPriority(e.target.value) })
                }
              >
                {HELP_TICKET_PRIORITIES.map((prio) => (
                  <option key={prio} value={prio}>
                    {priorityLabelMap[prio] || prio}
                  </option>
                ))}
              </select>
            </div>

            <div className={styles.formGroupFull}>
              <div className={styles.labelRow}>
                <label htmlFor="help-subject" className={styles.formLabel}>
                  {t("help.subject", "Subject")} *
                </label>
                <span className={styles.charCount}>
                  {form.subject.length}/{HELP_MAX_SUBJECT_LENGTH}
                </span>
              </div>
              <input
                id="help-subject"
                type="text"
                required
                maxLength={HELP_MAX_SUBJECT_LENGTH}
                className={styles.inputField}
                placeholder={t("help.subjectPlaceholder", "Brief description of your issue")}
                value={form.subject}
                aria-invalid={Boolean(fieldErrors.subject)}
                aria-describedby={fieldErrors.subject ? "help-subject-error" : undefined}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, subject: e.target.value })}
              />
              {fieldErrors.subject && (
                <span id="help-subject-error" className={styles.fieldError}>
                  {fieldErrors.subject}
                </span>
              )}
            </div>

            <div className={styles.formGroupFull}>
              <div className={styles.labelRow}>
                <label htmlFor="help-message" className={styles.formLabel}>
                  {t("help.message", "Message")} *
                </label>
                <span className={styles.charCount}>
                  {form.message.length}/{HELP_MAX_MESSAGE_LENGTH}
                </span>
              </div>
              <textarea
                id="help-message"
                required
                maxLength={HELP_MAX_MESSAGE_LENGTH}
                className={styles.textareaField}
                placeholder={t("help.messagePlaceholder", "Describe your issue in detail...")}
                value={form.message}
                aria-invalid={Boolean(fieldErrors.message)}
                aria-describedby={fieldErrors.message ? "help-message-error" : undefined}
                disabled={!userEmail || submitting}
                onChange={(e) => setForm({ ...form, message: e.target.value })}
              />
              {fieldErrors.message && (
                <span id="help-message-error" className={styles.fieldError}>
                  {fieldErrors.message}
                </span>
              )}
            </div>
          </div>

          {error && (
            <div className={styles.feedbackError} role="alert">
              <AlertTriangle size={14} />
              <span>{error}</span>
            </div>
          )}

          {success && (
            <div className={styles.feedbackSuccess} role="status">
              <Check size={14} />
              <span>{t("help.successBody", "Your request was submitted! We'll get back to you soon.")}</span>
            </div>
          )}

          {reportWarning && (
            <div className={styles.feedbackError} role="alert">
              <AlertTriangle size={14} />
              <span>{reportWarning.message}</span>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={retryingReport}
                onClick={() => void handleRetryAdReport()}
              >
                {retryingReport ? t("common.loading", "Loading...") : "Retry ad report"}
              </button>
            </div>
          )}

          <div className={styles.formActions}>
            <button
              type="submit"
              className={styles.primaryBtn}
              disabled={!userEmail || submitting}
            >
              <Send size={13} />
              <span>
                {submitting
                  ? t("help.sending", "Sending...")
                  : userEmail
                  ? t("help.sendBtn", "Send Message")
                  : t("common.signIn", "Sign In")}
              </span>
            </button>
          </div>
        </form>
      </section>

      <section className={styles.section} aria-labelledby="help-tickets-heading">
        <div className={styles.sectionHeader}>
          <h2 id="help-tickets-heading" className={styles.sectionTitle}>
            {t("help.myTickets", "My Submitted Requests")}
          </h2>
        </div>

        {userEmail && (
          <div className={styles.filterRow} role="tablist" aria-label={t("help.myTickets", "My Submitted Requests")}>
            <button
              type="button"
              role="tab"
              aria-selected={statusFilter === "all"}
              className={`${styles.filterBtn} ${statusFilter === "all" ? styles.filterBtnActive : ""}`}
              onClick={() => setStatusFilter("all")}
            >
              {t("help.filterAll", "All")}
            </button>
            {HELP_TICKET_STATUSES.map((st) => (
              <button
                key={st}
                type="button"
                role="tab"
                aria-selected={statusFilter === st}
                className={`${styles.filterBtn} ${statusFilter === st ? styles.filterBtnActive : ""}`}
                onClick={() => setStatusFilter(st)}
              >
                {statusLabel(st)}
              </button>
            ))}
          </div>
        )}

        {!userEmail ? (
          <div className={styles.noticeStrip}>
            <p className={styles.emptySubtitle}>
              <a href={`/auth/login?connection=google-oauth2&returnTo=${encodeURIComponent(loginReturnTo)}`}>Google</a>{" "}
              /{" "}
              <a href={`/auth/login?connection=apple&returnTo=${encodeURIComponent(loginReturnTo)}`}>Apple</a>{" "}
              — {t("help.myTickets", "My Submitted Requests")}
            </p>
          </div>
        ) : ticketsError ? (
          <div className={styles.feedbackError}>{ticketsError}</div>
        ) : loadingTickets ? (
          <div className={styles.stateBox}>{t("help.loadingTickets", "Loading your tickets...")}</div>
        ) : tickets.length === 0 ? (
          <div className={styles.stateBox}>
            {t("help.noTickets", "No requests submitted yet. Use the form above to get help.")}
          </div>
        ) : (
          <div className={styles.list}>
            {tickets.map((ticket) => {
              const isExpanded = expandedTicketId === ticket.id;
              const refCode = ticket.reference_code || formatTicketReferenceFallback(ticket.id);
              const prio = normalizeTicketPriority(ticket.priority);

              return (
                <article key={ticket.id} className={styles.ticketRow}>
                  <div className={styles.ticketTop}>
                    <div className={styles.ticketTitleGroup}>
                      <h3 className={styles.ticketSubject}>{ticket.subject}</h3>
                      <div className={styles.ticketMetaLine}>
                        <span className={`${styles.refCode} notranslate`} translate="no">
                          {refCode}
                        </span>
                        <span>{categoryLabelMap[ticket.category] || ticket.category}</span>
                        <span>
                          {new Date(ticket.created_at).toLocaleDateString(undefined, {
                            day: "numeric",
                            month: "short",
                            year: "numeric",
                          })}
                        </span>
                      </div>
                    </div>
                    <div className={styles.badgeGroup}>
                      <span className={styles.priorityPill}>
                        {priorityLabelMap[prio] || prio}
                      </span>
                      <span className={getStatusPillClass(ticket.status)}>
                        {statusLabel(ticket.status)}
                      </span>
                    </div>
                  </div>

                  <p className={styles.ticketMessage}>{ticket.message}</p>

                  {ticket.admin_reply && !isExpanded && (
                    <div className={styles.replyPreview}>
                      <div className={styles.replyMetaRow}>
                        <span className={styles.replyLabel}>
                          {t("help.supportReply", "Admin Response")}
                        </span>
                        {ticket.replied_at && (
                          <span className={styles.sectionHint}>
                            {t("help.repliedOn", "Replied")}{" "}
                            {new Date(ticket.replied_at).toLocaleDateString(undefined, {
                              day: "numeric",
                              month: "short",
                              year: "numeric",
                            })}
                          </span>
                        )}
                      </div>
                      <HelpTranslatableText text={ticket.admin_reply} className={styles.replyText} />
                    </div>
                  )}

                  {ticket.resolution_note && !isExpanded && (
                    <div>
                      <span className={styles.sectionHint}>
                        {t("help.resolutionNote", "Resolution note")}:
                      </span>
                      <HelpTranslatableText text={ticket.resolution_note} className={styles.sectionHint} />
                    </div>
                  )}

                  <div className={styles.ticketFooterRow}>
                    <button
                      type="button"
                      className={styles.textBtn}
                      aria-expanded={isExpanded}
                      onClick={() => toggleHistory(ticket.id)}
                    >
                      {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                      <span>
                        {isExpanded
                          ? t("help.hideHistory", "Hide History")
                          : t("help.history", "History & Reply")}
                      </span>
                    </button>
                    {Number(ticket.reply_count || 0) > 0 && (
                      <span className={styles.sectionHint}>
                        {t("help.repliesCount", "Replies")}: {Number(ticket.reply_count)}
                      </span>
                    )}
                  </div>

                  {isExpanded && (
                    <TicketHistoryPanel
                      ticket={ticket}
                      events={eventsMap[ticket.id] || []}
                      historyTruncated={Boolean(historyTruncatedMap[ticket.id])}
                      loading={historyLoadingId === ticket.id}
                      error={historyErrors[ticket.id] || null}
                      statusLabel={statusLabel}
                      onReplySubmit={handleUserReply}
                      onReopen={handleUserReopen}
                    />
                  )}
                </article>
              );
            })}
          </div>
        )}

        {userEmail && hasMore && nextCursor && (
          <div className={styles.loadMoreWrap}>
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={loadingMore}
              onClick={() => void fetchTickets({ cursor: nextCursor, filter: statusFilter })}
            >
              {loadingMore
                ? t("common.loading", "Loading...")
                : t("common.loadMore", "Load more")}
            </button>
          </div>
        )}
      </section>
    </section>
  );
}
