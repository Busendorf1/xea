"use client";

import React, { useState, useEffect, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Bookmark, Send, XCircle, Clock, AlertCircle } from "lucide-react";
import { Ad } from "./types";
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

export default function BookmarkReminderModal({
  ad,
  onClose,
  onSent,
}: BookmarkReminderModalProps) {
  const [message, setMessage] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (ad) {
      setMessage("");
      setErrorMsg(null);
      setSubmitting(false);
    }
  }, [ad?.id]);

  const cooldownInfo = useMemo(
    () => getCooldownRemainingText(ad?.last_bookmark_message_at),
    [ad?.last_bookmark_message_at]
  );

  const bookmarkedCount = Math.max(0, Number(ad?.bookmark_count ?? 0));
  const validation = useMemo(() => validateBookmarkSalesMessage(message), [message]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ad || submitting) return;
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

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/campaigns/bookmark-message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ adId: ad.id, message: validation.sanitized }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        setErrorMsg(data?.error || "Failed to send bookmark reminder.");
        return;
      }
      onSent(
        ad.id,
        data.message || validation.sanitized,
        data.sentAt || new Date().toISOString(),
        Number(data.recipientCount || bookmarkedCount)
      );
    } catch {
      setErrorMsg("Network error. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {ad && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          className={`${styles.modalOverlay} ${styles.modalOverlayTop}`}
          onClick={submitting ? undefined : onClose}
        >
          <motion.div
            initial={{ opacity: 0, scale: 0.96, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className={`${styles.modalContent} ${styles.noticeModal}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={styles.modalHeader}>
              <div className={styles.modalHeaderLeft}>
                <Bookmark size={20} color="var(--primary)" />
                <h3 className={styles.modalTitle}>Remind Bookmarked Users</h3>
              </div>
              <button
                type="button"
                className={styles.modalClose}
                onClick={submitting ? undefined : onClose}
                disabled={submitting}
                aria-label="Close modal"
              >
                <XCircle size={22} />
              </button>
            </div>

            <form onSubmit={handleSubmit} className={`${styles.noticeModalBody} ${styles.bookmarkForm}`}>
              <div className={styles.bookmarkSummaryBox}>
                <div>
                  <div className={styles.bookmarkCountTitle}>
                    {bookmarkedCount.toLocaleString()} bookmarked
                  </div>
                  <div className={styles.bookmarkCountSub}>
                    {BOOKMARK_EXPLANATION_TEXT}
                  </div>
                </div>
                {cooldownInfo.isOnCooldown && (
                  <span className={styles.bookmarkCooldownBadge}>
                    <Clock size={13} />
                    <span>{cooldownInfo.label}</span>
                  </span>
                )}
              </div>

              {ad.last_bookmark_message && (
                <div className={styles.bookmarkLastSent}>
                  <strong className={styles.bookmarkLastSentStrong}>Last message sent:</strong> {ad.last_bookmark_message}
                </div>
              )}

              <div>
                <div className={styles.bookmarkFieldHeader}>
                  <label htmlFor="bookmark-sales-msg" className={styles.bookmarkFieldLabel}>
                    Sales Message (1 every 24h)
                  </label>
                  <button
                    type="button"
                    disabled={submitting || cooldownInfo.isOnCooldown}
                    onClick={() => {
                      setMessage(DEFAULT_BOOKMARK_REMINDER_MESSAGE);
                      setErrorMsg(null);
                    }}
                    className={styles.bookmarkTemplateBtn}
                  >
                    Use Reminder Template
                  </button>
                </div>

                <textarea
                  id="bookmark-sales-msg"
                  rows={3}
                  maxLength={MAX_BOOKMARK_MESSAGE_LENGTH}
                  value={message}
                  disabled={submitting || cooldownInfo.isOnCooldown || bookmarkedCount <= 0}
                  onChange={(e) => {
                    setMessage(e.target.value);
                    if (errorMsg) setErrorMsg(null);
                  }}
                  placeholder="Write a concise follow up to urge users to tap your ad button or WhatsApp..."
                  className={styles.bookmarkTextarea}
                />

                <div className={styles.bookmarkMetaRow}>
                  <span className={styles.bookmarkHintInline}>
                    <span>Plain text with . , ? only</span>
                  </span>
                  <span className={styles.bookmarkCharCount}>
                    {message.trim().length}/{MAX_BOOKMARK_MESSAGE_LENGTH}
                  </span>
                </div>
              </div>

              {errorMsg && (
                <div className={styles.bookmarkErrorBox}>
                  <AlertCircle size={14} className={styles.bookmarkErrorIcon} />
                  <span>{errorMsg}</span>
                </div>
              )}

              <div className={`${styles.modalActionBtns} ${styles.modalActionBtnsMt}`}>
                <button
                  type="button"
                  disabled={submitting}
                  className={styles.modalCancelBtn}
                  onClick={onClose}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting || cooldownInfo.isOnCooldown || bookmarkedCount <= 0 || !message.trim()}
                  className={`${styles.boostBtn} ${styles.gotItBtn} ${styles.bookmarkSendBtn}`}
                >
                  <Send size={13} />
                  <span>{submitting ? "Sending..." : "Send Reminder"}</span>
                </button>
              </div>
            </form>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
