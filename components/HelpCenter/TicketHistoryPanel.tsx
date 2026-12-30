"use client";

import React, { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { useInlineTranslation } from "@/components/ui/useInlineTranslation";
import type { HelpTicketEventRecord, HelpTicketRecord } from "@/lib/helpcenter/constants";
import { isTicketClosed, isTicketResolvedOrClosed, normalizeTicketStatus } from "@/lib/helpcenter/constants";
import styles from "./page.module.css";

interface TranslatableTextProps {
  text: string;
  className?: string;
}

export function HelpTranslatableText({ text, className }: TranslatableTextProps) {
  const { language, t } = useI18n();
  const tr = useInlineTranslation({
    sourceText: text,
    scope: "notification_content",
  });

  const displayText = tr.activeTranslation ? tr.activeTranslation.text : text;
  const label = tr.isTranslating
    ? t("translate.translating", "Translating...")
    : tr.activeTranslation
    ? t("translate.showOriginal", "Show original text")
    : t("translate.highlight", "Translate");

  return (
    <>
      <p className={className} dir={tr.activeTranslation?.dir}>
        {displayText}
      </p>
      {(language !== "en" || tr.activeTranslation || tr.notice) && (
        <div className={styles.replyMetaRow}>
          <button
            type="button"
            disabled={tr.isTranslating}
            className={`${styles.textBtn} ${styles.textBtnMuted}`}
            onClick={() => void tr.toggleTranslate()}
          >
            {label}
          </button>
          {tr.notice && <span className={styles.sectionHint}>{tr.notice}</span>}
        </div>
      )}
    </>
  );
}

interface TicketHistoryPanelProps {
  ticket: HelpTicketRecord;
  events: HelpTicketEventRecord[];
  historyTruncated?: boolean;
  loading: boolean;
  error: string | null;
  statusLabel: (status: string) => string;
  onReplySubmit: (
    ticketId: string,
    message: string
  ) => Promise<{ ok: boolean; error?: string; code?: string; retryAfter?: number }>;
  onReopen: (ticketId: string) => Promise<{ ok: boolean; error?: string }>;
}

const FOLLOWUP_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function formatCooldownRemaining(remainingMs: number): string {
  const hours = Math.floor(remainingMs / 3_600_000);
  const mins = Math.max(1, Math.ceil((remainingMs % 3_600_000) / 60_000));
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}

function getFollowUpCooldownLabel(
  ticket: HelpTicketRecord,
  events: HelpTicketEventRecord[],
  nowMs: number,
  historyTruncated: boolean,
  serverCooldownUntilMs: number | null
): string | null {
  if (serverCooldownUntilMs !== null && serverCooldownUntilMs > nowMs) {
    return formatCooldownRemaining(serverCooldownUntilMs - nowMs);
  }
  if (historyTruncated) {
    // Do not falsely lock when older/newer public admin actions might sit outside the loaded slice.
    return null;
  }
  if (String(ticket.last_reply_by || "").toLowerCase().trim() !== "user" || !ticket.last_reply_at) {
    return null;
  }
  const lastUserMs = Date.parse(ticket.last_reply_at);
  if (!Number.isFinite(lastUserMs)) return null;
  const remaining = lastUserMs + FOLLOWUP_COOLDOWN_MS - nowMs;
  if (remaining <= 0) return null;

  if (ticket.replied_at) {
    const adminRepliedMs = Date.parse(ticket.replied_at);
    if (Number.isFinite(adminRepliedMs) && adminRepliedMs > lastUserMs) return null;
  }
  const hasAdminActionAfter = events.some((ev) => {
    if (ev.is_internal || ev.actor_type !== "admin") return false;
    const evMs = Date.parse(ev.created_at);
    return Number.isFinite(evMs) && evMs > lastUserMs;
  });
  if (hasAdminActionAfter) return null;

  return formatCooldownRemaining(remaining);
}

export function TicketHistoryPanel({
  ticket,
  events,
  historyTruncated = false,
  loading,
  error,
  statusLabel,
  onReplySubmit,
  onReopen,
}: TicketHistoryPanelProps) {
  const { t } = useI18n();
  const [replyDraft, setReplyDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [serverCooldownUntilMs, setServerCooldownUntilMs] = useState<number | null>(null);

  useEffect(() => {
    setServerCooldownUntilMs(null);
  }, [ticket.id, ticket.replied_at, ticket.last_reply_by]);

  const closed = isTicketClosed(ticket.status);
  const canReopen = isTicketResolvedOrClosed(ticket.status);
  const followUpCooldown = !closed
    ? getFollowUpCooldownLabel(ticket, events, nowMs, historyTruncated, serverCooldownUntilMs)
    : null;

  useEffect(() => {
    if (!followUpCooldown) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [Boolean(followUpCooldown)]);

  const getActorLabel = (ev: HelpTicketEventRecord) => {
    if (ev.actor_type === "user") return t("help.you", "You");
    if (ev.actor_type === "system") return t("help.system", "System");
    return t("help.supportTeam", "Support Team");
  };

  const getEventTitle = (ev: HelpTicketEventRecord) => {
    switch (ev.event_type) {
      case "created":
        return t("help.eventCreated", "Request submitted");
      case "admin_reply":
        return t("help.supportReply", "Admin Response");
      case "user_reply":
        return t("help.replyLabel", "Follow-up reply");
      case "reopened":
        return t("help.statusReopened", "Reopened");
      case "resolved":
        return t("help.statusResolved", "Resolved");
      case "closed":
        return t("help.statusClosed", "Closed");
      case "assigned":
        return t("help.eventAssigned", "Assigned");
      case "priority_change":
        return t("help.eventPriorityChanged", "Priority updated");
      default:
        return t("help.eventStatusChanged", "Status updated");
    }
  };

  const handleReply = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = replyDraft.trim();
    if (!trimmed) return;
    setSending(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await onReplySubmit(ticket.id, trimmed);
      if (res.ok) {
        setReplyDraft("");
        setNowMs(Date.now());
        setActionNotice(t("help.replySent", "Reply added to ticket history."));
      } else {
        if (res.code === "FOLLOWUP_COOLDOWN") {
          const secs = Math.max(1, Math.min(86400, Math.ceil(Number(res.retryAfter) || 86400)));
          const now = Date.now();
          setNowMs(now);
          setServerCooldownUntilMs(now + secs * 1000);
        }
        setActionError(res.error || t("help.submitFailed", "Failed to submit. Please try again."));
      }
    } finally {
      setSending(false);
    }
  };

  const handleReopenClick = async () => {
    setReopening(true);
    setActionError(null);
    setActionNotice(null);
    try {
      const res = await onReopen(ticket.id);
      if (!res.ok) {
        setActionError(res.error || t("help.submitFailed", "Failed to submit. Please try again."));
      }
    } finally {
      setReopening(false);
    }
  };

  return (
    <div className={styles.historyPanel}>
      {loading ? (
        <div className={styles.sectionHint}>{t("help.loadingHistory", "Loading history...")}</div>
      ) : error ? (
        <div className={styles.fieldError}>{error}</div>
      ) : events.length === 0 ? (
        <div className={styles.sectionHint}>{t("help.noHistory", "No history events recorded yet.")}</div>
      ) : (
        <>
          {historyTruncated && (
            <p className={styles.sectionHint}>
              {t("help.historyTruncated", "Showing the latest 200 history events.")}
            </p>
          )}
          <div className={styles.timeline}>
          {events.map((ev) => {
            const transition =
              ev.from_status && ev.to_status && ev.from_status !== ev.to_status
                ? `${statusLabel(normalizeTicketStatus(ev.from_status))} -> ${statusLabel(normalizeTicketStatus(ev.to_status))}`
                : ev.to_status && ev.event_type !== "created" && ev.event_type !== "admin_reply" && ev.event_type !== "user_reply"
                ? statusLabel(normalizeTicketStatus(ev.to_status))
                : null;
            return (
              <div key={ev.id} className={styles.timelineItem}>
                <div className={styles.timelineHeader}>
                  <span className={styles.timelineActor}>{getActorLabel(ev)}</span>
                  <span className={styles.timelineTag}>
                    {getEventTitle(ev)}
                    {transition ? ` · ${transition}` : ""}
                  </span>
                  <span className={styles.timelineTime}>
                    {new Date(ev.created_at).toLocaleString(undefined, {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                </div>
                {ev.message &&
                  (ev.actor_type === "admin" ? (
                    <HelpTranslatableText text={ev.message} className={styles.timelineBody} />
                  ) : (
                    <p className={styles.timelineBody}>{ev.message}</p>
                  ))}
              </div>
            );
          })}
          </div>
        </>
      )}

      {actionError && <div className={styles.fieldError}>{actionError}</div>}
      {actionNotice && <div className={styles.sectionHint}>{actionNotice}</div>}

      {closed ? (
        <div className={styles.replyFormActions}>
          <span className={styles.sectionHint}>
            {t("help.ticketClosedNote", "This request is closed. Reopen it if you need further help.")}
          </span>
          {canReopen && (
            <button
              type="button"
              className={styles.secondaryBtn}
              disabled={reopening}
              onClick={() => void handleReopenClick()}
            >
              {reopening ? t("common.loading", "Loading...") : t("help.reopen", "Reopen Request")}
            </button>
          )}
        </div>
      ) : (
        <form className={styles.replyForm} onSubmit={(e) => void handleReply(e)}>
          <div className={styles.labelRow}>
            <label htmlFor={`help-reply-${ticket.id}`} className={styles.formLabel}>
              {t("help.replyLabel", "Follow-up reply")}
            </label>
            <span className={styles.charCount}>{replyDraft.length}/2000</span>
          </div>
          <textarea
            id={`help-reply-${ticket.id}`}
            className={styles.textareaField}
            maxLength={2000}
            rows={3}
            placeholder={
              followUpCooldown
                ? `Next follow-up available in ${followUpCooldown} unless support responds first.`
                : t("help.replyPlaceholder", "Add more details or respond to support...")
            }
            value={replyDraft}
            disabled={sending || Boolean(followUpCooldown)}
            onChange={(e) => setReplyDraft(e.target.value)}
          />
          <div className={styles.replyFormActions}>
            <span className={styles.sectionHint}>
              {followUpCooldown
                ? `1 follow-up per 24h while waiting for support (${followUpCooldown} left).`
                : t("help.historyKeptNote", "Full request history stays visible here.")}
            </span>
            <div className={styles.headerActions}>
              {canReopen && (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  disabled={reopening || sending}
                  onClick={() => void handleReopenClick()}
                >
                  {reopening ? t("common.loading", "Loading...") : t("help.reopen", "Reopen Request")}
                </button>
              )}
              <button
                type="submit"
                className={styles.primaryBtn}
                disabled={sending || Boolean(followUpCooldown) || !replyDraft.trim()}
              >
                {sending ? t("help.sending", "Sending...") : t("help.sendReply", "Send Reply")}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
