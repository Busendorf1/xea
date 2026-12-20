"use client";

import React from "react";
import { ShieldCheck, Zap, UserCheck } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "./adminStyles";
import miscStyles from "./AdminMiscExtras.module.css";
import {
  ADMIN_BEHAVIORAL_SEGMENTS,
  type AdminNotificationTarget,
} from "@/lib/targeting/behavioralSegmentDefs";

interface AdminSendNotificationsTabProps {
  notificationTarget: AdminNotificationTarget;
  setNotificationTarget: (target: AdminNotificationTarget) => void;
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
  const isSingleUser = notificationTarget === "user";
  const selectedSegmentMeta = ADMIN_BEHAVIORAL_SEGMENTS.find(
    (s) => s.id === notificationTarget
  );

  return (
    <>
      <h1 className={styles.sectionTitle}>Send Announcements and Payouts Notifications</h1>
      <p className={styles.sectionSubtitle}>
        Broadcast O(1) platform announcements to 500M+ users, behavioral buyer cohorts, advertisers, or specific account lists.
      </p>

      <div className={styles.notifScaleArchitectureCard}>
        {!isSingleUser ? (
          <div className={styles.notifScaleArchitectureRow}>
            <Zap size={16} color="var(--primary)" />
            <span>
              <strong>500M+ O(1) Targeted Broadcast Active:</strong> Writes strictly{" "}
              <strong>1 row</strong> to <code>global_announcements</code> (zero 500M row fan-out), evaluates per-viewer segment eligibility via O(1) L1/Redis rollup snapshots, and rotates the announcement epoch immediately.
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
                setNotificationTarget(e.target.value as AdminNotificationTarget)
              }
              className={`${styles.selectField} ${styles.wFull}`}
            >
              <optgroup label="Global &amp; Monetization">
                <option value="all">All Registered Users (Global Broadcast)</option>
                <option value="monetized">Monetized Users Only</option>
                <option value="unmonetized">Unmonetized Users Only</option>
              </optgroup>
              <optgroup label="User Behavior &amp; Purchase Intent">
                <option value="buy_clickers">Users Who Clicked Buy / Product CTA</option>
                <option value="clickers">Users Who Clicked Any Ad (1+)</option>
                <option value="top_clickers">Most Clicks (5+ CTA Clicks)</option>
                <option value="top_earners">Most Earnings (₦500+ Earned)</option>
                <option value="high_attention">Most Attention Time (5+ Min Dwell)</option>
                <option value="most_active">Most Active Users (20+ Views or Active 7d)</option>
              </optgroup>
              <optgroup label="Advertiser Accounts">
                <option value="advertisers_all">All Advertiser Accounts</option>
                <option value="advertisers_running">Advertisers Currently Running Ads</option>
                <option value="advertisers_top">Top Spender Advertisers (₦10k+)</option>
              </optgroup>
              <optgroup label="Direct Account Targeting">
                <option value="user">Single Specific User by Email</option>
                <option value="custom_emails">Specific Account List (Comma / Line Separated)</option>
              </optgroup>
            </select>
            {selectedSegmentMeta && (
              <p className={miscStyles.segmentRuleHint}>
                Segment rule: {selectedSegmentMeta.description}
              </p>
            )}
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

          {notificationTarget === "custom_emails" && (
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>
                Specific Target Account Emails (comma or newline separated, max 500)
              </label>
              <textarea
                required
                rows={3}
                placeholder={"buyer1@example.com, advertiser@brand.com\nvip@company.org"}
                value={notificationTargetEmail}
                onChange={(e) => setNotificationTargetEmail(e.target.value)}
                className={`${styles.textareaField} ${styles.wFull}`}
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
              <ShieldCheck size={15} className={miscStyles.inlineStatusIcon} />
              {notificationSuccessMsg}
            </div>
          )}

          {notificationErrorMsg && (
            <div className={styles.adminCls_90}>
              {notificationErrorMsg}
            </div>
          )}

          <Button
            type="submit"
            variant="primary"
            size="lg"
            loading={notificationLoading}
            disabled={notificationLoading}
            className={styles.adminCls_91}
          >
            {!isSingleUser
              ? "Broadcast Single-Row Announcement"
              : "Send Direct User Notification"}
          </Button>
        </form>
      </div>
    </>
  );
}
