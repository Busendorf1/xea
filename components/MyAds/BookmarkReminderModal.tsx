"use client";

import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { Ban, Bookmark, Send, XCircle, Clock, AlertCircle } from "lucide-react";
import Button from "@/components/ui/Button";
import { useInlineTranslation } from "@/components/ui/useInlineTranslation";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { Ad, BookmarkRestrictionInfo } from "./types";
import { resolveActiveAccountBookmarkRestriction } from "./adUtils";
import {
  BOOKMARK_EXPLANATION_TEXT,
  BOOKMARK_MESSAGE_COOLDOWN_MS,
  DEFAULT_BOOKMARK_REMINDER_MESSAGE,
  MAX_BOOKMARK_MESSAGE_LENGTH,
  validateBookmarkSalesMessage,
} from "@/lib/bookmarks/messageValidation";
import styles from "./CampaignDialogs.module.css";

interface BookmarkReminderModalProps {
  ad: Ad | null;
  bookmarkRestriction?: BookmarkRestrictionInfo | null;
  onClose: () => void;
  onSent: (adId: string, message: string, sentAt: string, recipientCount: number) => void;
}

function getCooldownRemainingText(lastSentIso?: string | null): {
  isOnCooldown: boolean;
  label: string;
} {
  if (!lastSentIso) return { isOnCooldown: false, label: "" };
  const sentMs = new Date(lastSentIso).getTime();
  if (!Number.isFinite(sentMs)) return { isOnCooldown: false, label: "" };
  const remaining = sentMs + BOOKMARK_MESSAGE_COOLDOWN_MS - Date.now();
  if (remaining <= 0) return { isOnCooldown: false, label: "" };
  const hours = Math.floor(remaining / 3600000);
  const mins = Math.max(1, Math.ceil((remaining % 3600000) / 60000));
  return {
    isOnCooldown: true,
    label: hours > 0 ? `${hours}h ${mins}m remaining` : `${mins}m remaining`,
  };
}

const MAX_QUEUE_RETRIES = 3;
const MIN_RETRY_WAIT_MS = 3_000;
const MAX_RETRY_WAIT_MS = 25_000;
const MAX_RETRY_AFTER_SECONDS = 300;

function parseRetryAfterHeaderSeconds(
  rawValue: string | null | undefined,
  nowMs: number = Date.now()
): number | undefined {
  if (typeof rawValue !== "string") return undefined;
  const trimmed = rawValue.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(seconds)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const diffMs = dateMs - nowMs;
    if (diffMs <= 0) return undefined;
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(diffMs / 1000)));
  }
  return undefined;
}

function computeRetryWaitMs(res: Response, data: { retryAfter?: unknown }): number {
  const headerSec = parseRetryAfterHeaderSeconds(res.headers.get("Retry-After"));
  const bodyRaw = Number(data?.retryAfter);
  const bodySec =
    Number.isFinite(bodyRaw) && bodyRaw > 0
      ? Math.min(MAX_RETRY_AFTER_SECONDS, Math.ceil(bodyRaw))
      : undefined;
  const retryAfterSec = headerSec ?? bodySec ?? 5;
  const jitterMs = Math.floor(Math.random() * 5000);
  return Math.min(MAX_RETRY_WAIT_MS, Math.max(MIN_RETRY_WAIT_MS, retryAfterSec * 1000 + jitterMs));
}

function isQueueBusyResponse(res: Response, data: { code?: unknown }): boolean {
  return (
    res.status === 503 ||
    data?.code === "QUEUE_FULL" ||
    data?.code === "SERVICE_UNAVAILABLE" ||
    data?.code === "IDEMPOTENCY_UNAVAILABLE"
  );
}

function formatShortSentTime(iso?: string | null): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export default function BookmarkReminderModal({
  ad,
  bookmarkRestriction,
  onClose,
  onSent,
}: BookmarkReminderModalProps) {
  const { language, languageMeta, t } = useI18n();
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const lastMsgTranslation = useInlineTranslation({
    sourceText: ad?.last_bookmark_message || "",
    scope: "bookmark_message",
  });
  const displayLastBookmarkMsg =
    lastMsgTranslation.activeTranslation?.text || ad?.last_bookmark_message || "";
  const lastMsgDir = lastMsgTranslation.activeTranslation?.dir || "auto";
  const lastMsgTranslateLabel = lastMsgTranslation.isTranslating
    ? t("translate.translating", "Translating...")
    : lastMsgTranslation.activeTranslation
    ? t("translate.showOriginal", "Show original text")
    : language !== "en"
    ? `${t("translate.highlight", "Translate")} (${languageMeta.name})`
    : t("translate.highlight", "Translate");

  const isMountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const idempotencyRef = useRef<{ sig: string; key: string } | null>(null);
  const activeAdIdRef = useRef<string | null>(ad?.id ?? null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCancelRef = useRef<(() => void) | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const clearPendingRetry = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (retryCancelRef.current) {
      const cancel = retryCancelRef.current;
      retryCancelRef.current = null;
      cancel();
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearPendingRetry();
    };
  }, [clearPendingRetry]);

  const currentAdId = ad?.id ?? null;

  useEffect(() => {
    activeAdIdRef.current = currentAdId;
    clearPendingRetry();
    inFlightRef.current = false;
    idempotencyRef.current = null;
    setRetryAttempt(0);
    setSubmitting(false);
    if (currentAdId) {
      setMessage("");
      setErrorMsg(null);
    }
  }, [currentAdId, clearPendingRetry]);

  const cooldownInfo = useMemo(
    () => getCooldownRemainingText(ad?.last_bookmark_message_at),
    [ad?.last_bookmark_message_at]
  );

  const bookmarkedCount = Math.max(0, Number(ad?.bookmark_count ?? 0));
  const restrictionBanner = useMemo(
    () => resolveActiveAccountBookmarkRestriction(bookmarkRestriction),
    [bookmarkRestriction]
  );
  const isBookmarkRestricted = Boolean(restrictionBanner);
  const validation = useMemo(() => validateBookmarkSalesMessage(message), [message]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ad || submitting || inFlightRef.current) return;
    if (isBookmarkRestricted && restrictionBanner) {
      setErrorMsg(`${restrictionBanner.title}: ${restrictionBanner.reason}`);
      return;
    }
    if (bookmarkedCount <= 0) {
      setErrorMsg("No users have bookmarked this ad yet.");
      return;
    }
    if (cooldownInfo.isOnCooldown) {
      setErrorMsg(`You can send 1 reminder every 24 hours (${cooldownInfo.label}).`);
      return;
    }
    if (!validation.valid) {
      setErrorMsg(validation.error || "Please enter a valid message.");
      return;
    }

    const targetAdId = ad.id;
    const sendToken = ad.bookmark_send_token || undefined;
    const sanitizedMessage = validation.sanitized;

    inFlightRef.current = true;
    setSubmitting(true);
    setRetryAttempt(0);
    setErrorMsg(null);

    const intentSig = `${targetAdId}|${sanitizedMessage}`;
    if (!idempotencyRef.current || idempotencyRef.current.sig !== intentSig) {
      const freshKey =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? `bkm_msg_${crypto.randomUUID()}`
          : `bkm_msg_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
      idempotencyRef.current = { sig: intentSig, key: freshKey };
    }
    const idempotencyKey = idempotencyRef.current.key;

    try {
      for (let attempt = 0; attempt <= MAX_QUEUE_RETRIES; attempt++) {
        if (!isMountedRef.current || activeAdIdRef.current !== targetAdId) return;

        const controller = new AbortController();
        abortControllerRef.current = controller;

        const res = await fetch("/api/campaigns/bookmark-message", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-idempotency-key": idempotencyKey,
          },
          credentials: "same-origin",
          signal: controller.signal,
          body: JSON.stringify({
            adId: targetAdId,
            message: sanitizedMessage,
            sendToken,
            idempotencyKey,
          }),
        });

        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        if (!isMountedRef.current || activeAdIdRef.current !== targetAdId) return;

        const data = await res.json().catch(() => ({}));
        if (!isMountedRef.current || activeAdIdRef.current !== targetAdId) return;

        if (isQueueBusyResponse(res, data)) {
          if (attempt < MAX_QUEUE_RETRIES) {
            const waitMs = computeRetryWaitMs(res, data);
            setRetryAttempt(attempt + 1);
            const cancelled = await new Promise<boolean>((resolve) => {
              retryCancelRef.current = () => resolve(true);
              retryTimerRef.current = setTimeout(() => {
                retryTimerRef.current = null;
                retryCancelRef.current = null;
                resolve(!isMountedRef.current || activeAdIdRef.current !== targetAdId);
              }, waitMs);
            });
            if (cancelled) return;
            continue;
          }

          setErrorMsg(
            data?.error || "Server is busy handling high volume. Please try again in a moment."
          );
          return;
        }

        if (!res.ok || data?.success === false) {
          setErrorMsg(data?.error || "Failed to send bookmark reminder.");
          return;
        }

        idempotencyRef.current = null;
        onSent(
          targetAdId,
          data.message || sanitizedMessage,
          data.sentAt || new Date().toISOString(),
          Number(data.recipientCount || bookmarkedCount)
        );
        return;
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      if (isMountedRef.current && activeAdIdRef.current === targetAdId) {
        setErrorMsg("Network error. Please try again.");
      }
    } finally {
      inFlightRef.current = false;
      if (isMountedRef.current && activeAdIdRef.current === targetAdId) {
        setSubmitting(false);
        setRetryAttempt(0);
      }
    }
  };

  const modalTree = (
    <AnimatePresence>
      {ad && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className={`${styles.modalOverlay} ${styles.modalOverlayTop} ${styles.bookmarkOverlay}`}
          onClick={submitting && retryAttempt === 0 ? undefined : onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className={`${styles.modalContent} ${styles.noticeModal} ${styles.bookmarkModalCard}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.bookmarkModalHeader}>
              <div className={styles.modalHeaderLeft}>
                <Bookmark size={18} className={styles.bookmarkHeaderIcon} />
                <h3 className={styles.modalTitle}>Remind Bookmarked Users</h3>
              </div>
              <button
                type="button"
                className={styles.modalClose}
                onClick={submitting && retryAttempt === 0 ? undefined : onClose}
                disabled={submitting && retryAttempt === 0}
                aria-label="Close modal"
              >
                <XCircle size={20} />
              </button>
            </div>

            <form onSubmit={handleSubmit} className={styles.bookmarkForm}>
              <div className={styles.bookmarkHeroRow}>
                <div className={styles.bookmarkHeroStat}>
                  <span className={styles.bookmarkHeroNumber}>
                    {bookmarkedCount.toLocaleString()}
                  </span>
                  <span className={styles.bookmarkHeroUnit}>
                    {bookmarkedCount === 1 ? "saved viewer" : "saved viewers"}
                  </span>
                </div>
                {cooldownInfo.isOnCooldown ? (
                  <span className={styles.bookmarkStatusCooldown}>
                    <Clock size={12} />
                    <span>{cooldownInfo.label}</span>
                  </span>
                ) : (
                  <span className={styles.bookmarkStatusReady}>
                    {bookmarkedCount > 0 ? "Ready to send" : "No savers yet"}
                  </span>
                )}
              </div>

              <p className={styles.bookmarkHeroSub}>{BOOKMARK_EXPLANATION_TEXT}</p>

              <dl className={styles.bookmarkSpecList}>
                <div className={styles.bookmarkSpecRow}>
                  <dt className={styles.bookmarkSpecLabel}>Audience</dt>
                  <dd className={styles.bookmarkSpecValue}>
                    {bookmarkedCount.toLocaleString()} bookmarked · {Math.max(0, Number(ad?.pin_count ?? 0)).toLocaleString()} pinned
                  </dd>
                </div>
                <div className={styles.bookmarkSpecRow}>
                  <dt className={styles.bookmarkSpecLabel}>Frequency</dt>
                  <dd className={styles.bookmarkSpecValue}>1 reminder every 24h</dd>
                </div>
                <div className={styles.bookmarkSpecRow}>
                  <dt className={styles.bookmarkSpecLabel}>Reminders sent</dt>
                  <dd className={styles.bookmarkSpecValue}>
                    {Math.max(0, Number(ad?.reminder_sent_count ?? 0)).toLocaleString()}
                  </dd>
                </div>
                <div className={styles.bookmarkSpecRow}>
                  <dt className={styles.bookmarkSpecLabel}>Placement</dt>
                  <dd className={styles.bookmarkSpecValue}>
                    Pinned comment beneath your ad
                  </dd>
                </div>
                <div className={`${styles.bookmarkSpecRow} ${styles.bookmarkSpecRowLast}`}>
                  <dt className={styles.bookmarkSpecLabel}>Format</dt>
                  <dd className={styles.bookmarkSpecValue}>
                    Plain text only, up to {MAX_BOOKMARK_MESSAGE_LENGTH} chars
                  </dd>
                </div>
              </dl>

              {restrictionBanner && (
                <div className={styles.bookmarkErrorBox} role="alert">
                  {restrictionBanner.severity === "danger" ? (
                    <Ban size={15} className={styles.bookmarkErrorIcon} />
                  ) : (
                    <Clock size={15} className={styles.bookmarkErrorIcon} />
                  )}
                  <div>
                    <strong>
                      {restrictionBanner.title} ({restrictionBanner.banTypeLabel})
                    </strong>
                    {(restrictionBanner.remainingLabel || restrictionBanner.untilLabel) && (
                      <div>
                        {restrictionBanner.remainingLabel
                          ? `Time left: ${restrictionBanner.remainingLabel}`
                          : ""}
                        {restrictionBanner.remainingLabel && restrictionBanner.untilLabel ? " · " : ""}
                        {restrictionBanner.untilLabel ? `Until: ${restrictionBanner.untilLabel}` : ""}
                      </div>
                    )}
                    <div>Reason: {restrictionBanner.reason}</div>
                  </div>
                </div>
              )}

              {ad.last_bookmark_message && (
                <div className={styles.bookmarkLastSentPreview}>
                  <div className={styles.bookmarkLastSentMeta}>
                    <span className={styles.bookmarkLastSentLabel}>Last pinned comment</span>
                    {ad.last_bookmark_message_at && (
                      <span className={styles.bookmarkLastSentTime}>
                        {formatShortSentTime(ad.last_bookmark_message_at)}
                      </span>
                    )}
                  </div>
                  <p className={styles.bookmarkLastSentBody} dir={lastMsgDir}>
                    {displayLastBookmarkMsg}
                  </p>
                  <div className={styles.bookmarkLastSentMeta}>
                    <button
                      type="button"
                      disabled={lastMsgTranslation.isTranslating}
                      onClick={() => void lastMsgTranslation.toggleTranslate()}
                      className={styles.bookmarkTemplateBtn}
                    >
                      {lastMsgTranslateLabel}
                    </button>
                    {lastMsgTranslation.notice && (
                      <span className={styles.bookmarkLastSentTime}>
                        {lastMsgTranslation.notice}
                      </span>
                    )}
                  </div>
                </div>
              )}

              <div className={styles.bookmarkComposerSection}>
                <div className={styles.bookmarkFieldHeader}>
                  <label htmlFor="bookmark-sales-msg" className={styles.bookmarkFieldLabel}>
                    New reminder comment
                  </label>
                  <button
                    type="button"
                    disabled={submitting || cooldownInfo.isOnCooldown || isBookmarkRestricted}
                    onClick={() => {
                      setMessage(DEFAULT_BOOKMARK_REMINDER_MESSAGE);
                      setErrorMsg(null);
                    }}
                    className={styles.bookmarkTemplateBtn}
                  >
                    Use template
                  </button>
                </div>

                <textarea
                  id="bookmark-sales-msg"
                  rows={3}
                  maxLength={MAX_BOOKMARK_MESSAGE_LENGTH}
                  value={message}
                  disabled={
                    submitting ||
                    cooldownInfo.isOnCooldown ||
                    bookmarkedCount <= 0 ||
                    isBookmarkRestricted
                  }
                  onChange={(e) => {
                    setMessage(e.target.value);
                    if (errorMsg) setErrorMsg(null);
                  }}
                  placeholder="Write a concise follow up to urge users to tap your ad button or WhatsApp..."
                  className={styles.bookmarkTextarea}
                />

                <div className={styles.bookmarkMetaRow}>
                  <span className={styles.bookmarkHintInline}>
                    Basic punctuation (. , ? ! &apos; - : / ( ) % $ ₦) only. No links.
                  </span>
                  <span className={styles.bookmarkCharCount}>
                    {message.trim().length}/{MAX_BOOKMARK_MESSAGE_LENGTH}
                  </span>
                </div>
              </div>

              {retryAttempt > 0 && !errorMsg && (
                <div className={styles.bookmarkRetryNote} role="status" aria-live="polite">
                  High demand right now. Retrying automatically ({retryAttempt}/{MAX_QUEUE_RETRIES})...
                </div>
              )}

              {errorMsg && (
                <div className={styles.bookmarkErrorBox}>
                  <AlertCircle size={14} className={styles.bookmarkErrorIcon} />
                  <span>{errorMsg}</span>
                </div>
              )}

              <div className={styles.bookmarkFooterActions}>
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  disabled={submitting && retryAttempt === 0}
                  className={styles.bookmarkCancelBtn}
                  onClick={onClose}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  size="md"
                  loading={submitting}
                  icon={<Send size={13} />}
                  disabled={
                    submitting ||
                    cooldownInfo.isOnCooldown ||
                    bookmarkedCount <= 0 ||
                    isBookmarkRestricted ||
                    !message.trim()
                  }
                  className={styles.bookmarkSendBtn}
                >
                  {retryAttempt > 0 ? "Queue busy, retrying..." : "Send Reminder"}
                </Button>
              </div>
            </form>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(
      <div translate="no" className="notranslate">
        {modalTree}
      </div>,
      document.body
    );
  }
  return modalTree;
}
