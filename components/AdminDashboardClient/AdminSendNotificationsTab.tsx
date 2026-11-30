"use client";

import React from "react";
import { ShieldCheck, Zap, UserCheck } from "lucide-react";
import styles from "./page.module.css";

interface AdminSendNotificationsTabProps {
  notificationTarget: string;
  setNotificationTarget: (target: "all" | "monetized" | "user") => void;
  notificationTargetEmail: string;
  setNotificationTargetEmail: (email: string) => void;
  notificationTitle: string;
  setNotificationTitle: (title: string) => void;
  notificationMessage: string;
  setNotificationMessage: (message: string) => void;
  notificationSuccessMsg: string;
  notificationErrorMsg: string;
  notificationLoading: boolean;
  handleSendNotification: (e: React.FormEvent) => void;
}

export default function AdminSendNotificationsTab({
  notificationTarget,
  setNotificationTarget,
  notificationTargetEmail,
  setNotificationTargetEmail,
  notificationTitle,
  setNotificationTitle,
  notificationMessage,
  setNotificationMessage,
  notificationSuccessMsg,
  notificationErrorMsg,
  notificationLoading,
  handleSendNotification,
}: AdminSendNotificationsTabProps) {
  const isGlobalSegment =
    notificationTarget === "all" || notificationTarget === "monetized";

  return (
    <>
      <h1 className={styles.sectionTitle}>Send Announcements and Payouts Notifications</h1>
      <p className={styles.sectionSubtitle}>
        Broadcast O(1) platform announcements to 500M+ users or send targeted notifications to individual accounts.
      </p>

      <div className={styles.notifScaleArchitectureCard}>
        {isGlobalSegment ? (
          <div className={styles.notifScaleArchitectureRow}>
            <Zap size={16} color="var(--primary)" />
            <span>
              <strong>500M+ O(1) Broadcast Engine Active:</strong> Writes strictly{" "}
              <strong>1 row</strong> to <code>global_announcements</code> (zero 500M row fan-out) and rotates the L1 + Redis versioned announcement epoch in O(1) with idempotent double-submit protection.
            </span>
          </div>
        ) : (
          <div className={styles.notifScaleArchitectureRow}>
            <UserCheck size={16} color="#10b981" />
            <span>
              <strong>Targeted Direct Delivery Active:</strong> Verifies account via L1/L2 profile cache &amp; indexed <code>email</code> lookup, writes 1 row to <code>notifications</code>, and invalidates only that user&apos;s ETag/Redis cache.
            </span>
          </div>
        )}
      </div>

      <div className={styles.adminCls_86}>
        <form onSubmit={handleSendNotification} className={styles.adminCls_87}>
          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Notification Target Segment</label>
            <select
              value={notificationTarget}
              onChange={(e) =>
                setNotificationTarget(e.target.value as "all" | "monetized" | "user")
              }
              className={`${styles.selectField} ${styles.wFull}`}
            >
              <option value="all">All Registered Users (Single-Row Global Broadcast)</option>
              <option value="monetized">Monetized Users Only (Single-Row Segment Broadcast)</option>
              <option value="user">Specific User by Email (Indexed Direct Message)</option>
            </select>
          </div>

          {notificationTarget === "user" && (
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Target User Email Address</label>
              <input
                type="email"
                required
                placeholder="user@example.com"
                value={notificationTargetEmail}
                onChange={(e) => setNotificationTargetEmail(e.target.value)}
                className={`${styles.inputField} ${styles.wFull}`}
              />
            </div>
          )}

          <div className={styles.formGroup}>
            <div className={styles.labelWithCounter}>
              <label className={styles.formLabel}>Message Title (No external links)</label>
              <span>{notificationTitle.length}/120</span>
            </div>
            <input
              type="text"
              required
              minLength={3}
              maxLength={120}
              placeholder="e.g. Account Update"
              value={notificationTitle}
              onChange={(e) => setNotificationTitle(e.target.value)}
              className={`${styles.inputField} ${styles.wFull}`}
            />
          </div>

          <div className={styles.formGroup}>
            <div className={styles.labelWithCounter}>
              <label className={styles.formLabel}>Message Body Content (No external links)</label>
              <span>{notificationMessage.length}/2000</span>
            </div>
            <textarea
              required
              rows={5}
              minLength={5}
              maxLength={2000}
              placeholder="Write your announcement details here..."
              value={notificationMessage}
              onChange={(e) => setNotificationMessage(e.target.value)}
              className={`${styles.textareaField} ${styles.adminCls_88}`}
            />
          </div>

          {notificationSuccessMsg && (
            <div className={styles.adminCls_89}>
              <ShieldCheck size={15} style={{ display: "inline", verticalAlign: "text-bottom", marginRight: 6 }} />
              {notificationSuccessMsg}
            </div>
          )}

          {notificationErrorMsg && (
            <div className={styles.adminCls_90}>
              {notificationErrorMsg}
            </div>
          )}

          <button
            type="submit"
            disabled={notificationLoading}
            className={`${styles.btnSubmit} ${styles.adminCls_91}`}
          >
            {notificationLoading
              ? "Dispatching notification..."
              : isGlobalSegment
                ? "Broadcast Single-Row Announcement"
                : "Send Direct User Notification"}
          </button>
        </form>
      </div>
    </>
  );
}
