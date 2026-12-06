"use client";

import React from "react";
import { XCircle } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminDashboardModals.module.css";

interface ReplyTicketModalProps {
  replyingTicket: any;
  setReplyingTicket: (t: any) => void;
  replyText: string;
  setReplyText: (s: string) => void;
  replyLoading: boolean;
  handleReplyTicket: (id: string) => void;
}

export function ReplyTicketModal({
  replyingTicket,
  setReplyingTicket,
  replyText,
  setReplyText,
  replyLoading,
  handleReplyTicket,
}: ReplyTicketModalProps) {
  if (!replyingTicket) return null;

  const closeModal = () => {
    setReplyingTicket(null);
    setReplyText("");
  };

  return (
    <div className={`${styles.modalOverlay} ${localStyles.modalFontRoot}`}>
      <div className={styles.modalContent}>
        <div className={styles.modalHeader}>
          <h3 className={styles.modalTitle}>Reply to: {replyingTicket.subject}</h3>
          <button onClick={closeModal} className={styles.btnClose}>
            <XCircle size={24} />
          </button>
        </div>
        <div className={styles.modalBody}>
          <p className={styles.adminCls_169}>
            <strong className={styles.textForeground}>From:</strong>{" "}
            {replyingTicket.name ? `${replyingTicket.name} — ` : ""}
            {replyingTicket.user_email}
          </p>
          <p className={styles.adminCls_170}>{replyingTicket.message}</p>
          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Your Reply</label>
            <textarea
              className={`${styles.textareaField} ${styles.adminCls_171}`}
              rows={5}
              placeholder="Type your reply here..."
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
            />
          </div>
        </div>
        <div className={styles.modalFooter}>
          <button type="button" onClick={closeModal} className={styles.btnAction}>
            Cancel
          </button>
          <button
            type="button"
            onClick={() => handleReplyTicket(replyingTicket.id)}
            disabled={replyLoading || !replyText.trim()}
            className={styles.btnSubmit}
          >
            {replyLoading ? "Sending..." : "Send Reply"}
          </button>
        </div>
      </div>
    </div>
  );
}
