"use client";

import React from "react";
import { ShieldAlert, XCircle } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "./adminStyles";
import suiteStyles from "./AdminUserSuiteExtras.module.css";

interface AdminUserSuiteAgencyBanModalProps {
  open: boolean;
  onClose: () => void;
  activeUser: any;
  agencyBanType: "temp" | "perm" | "unban";
  setAgencyBanType: (v: "temp" | "perm" | "unban") => void;
  agencyBanDays: number;
  setAgencyBanDays: (v: number) => void;
  agencyBanReason: string;
  setAgencyBanReason: (v: string) => void;
  agencyBanDetachFollowers: boolean;
  setAgencyBanDetachFollowers: (v: boolean) => void;
  followersCount: number;
  userActionSubmitting: boolean;
  onAlertMissingReason: () => Promise<void>;
  onConfirmBan: () => void;
}

export function AdminUserSuiteAgencyBanModal({
  open,
  onClose,
  activeUser,
  agencyBanType,
  setAgencyBanType,
  agencyBanDays,
  setAgencyBanDays,
  agencyBanReason,
  setAgencyBanReason,
  agencyBanDetachFollowers,
  setAgencyBanDetachFollowers,
  followersCount,
  userActionSubmitting,
  onAlertMissingReason,
  onConfirmBan,
}: AdminUserSuiteAgencyBanModalProps) {
  if (!open) return null;

  return (
    <div
      role="presentation"
      className={`${styles.modalOverlay} ${suiteStyles.agencyBanOverlay}`}
      onClick={onClose}
    >
      <div
        className={`${styles.modalContent} ${styles.adminCls_159} ${suiteStyles.agencyBanModalContent}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.modalHeader}>
          <div className={styles.adminCls_172}>
            <ShieldAlert size={22} color="#ef4444" />
            <h3 className={styles.modalTitle}>
              {agencyBanType === "perm" ? "Permanent Agency Ban" : "Temporary Agency Ban"}
            </h3>
          </div>
          <button
            type="button"
            className={styles.btnClose}
            onClick={onClose}
            title="Close"
          >
            <XCircle size={24} />
          </button>
        </div>

        <div className={`${styles.modalBody} ${suiteStyles.modalBodyStack}`}>
          <div className={suiteStyles.banWarningBanner}>
            <div className={suiteStyles.banTargetTitle}>
              Target User: <strong>@{activeUser.username}</strong> ({activeUser.email})
            </div>
            <div className={suiteStyles.banTargetHint}>
              This sanction restricts the user from earning agency commissions, revokes agency status, and prevents registration as an agent.
            </div>
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Ban Duration / Type</label>
            <div className={suiteStyles.durationOptionsRow}>
              {[7, 30, 90].map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => {
                    setAgencyBanType("temp");
                    setAgencyBanDays(d);
                  }}
                  className={`${styles.btnAction} ${suiteStyles.durationChipBtn} ${agencyBanType === "temp" && agencyBanDays === d ? styles.btnDanger : ""}`}
                >
                  {d} Days
                </button>
              ))}
              <button
                type="button"
                onClick={() => setAgencyBanType("perm")}
                className={`${styles.btnAction} ${suiteStyles.durationChipBtn} ${agencyBanType === "perm" ? styles.btnDanger : ""}`}
              >
                Permanent Ban
              </button>
            </div>
          </div>

          {agencyBanType === "temp" && (
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Days of Agency Ban</label>
              <input
                type="number"
                min={1}
                max={365}
                value={agencyBanDays}
                onChange={(e) => setAgencyBanDays(Math.max(1, parseInt(e.target.value, 10) || 1))}
                className={styles.inputField}
              />
            </div>
          )}

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Reason / Complaint Note (Required)</label>
            <textarea
              rows={3}
              required
              placeholder="e.g., User dispute, spamming referral link in prohibited forums, fraudulent referral chain..."
              value={agencyBanReason}
              onChange={(e) => setAgencyBanReason(e.target.value)}
              className={styles.textareaField}
            />
            <span className={styles.formHelperText}>
              This reason will be logged in the admin audit history and visible in the user's security profile.
            </span>
          </div>

          <label className={suiteStyles.detachFollowersLabel}>
            <input
              type="checkbox"
              checked={agencyBanDetachFollowers}
              onChange={(e) => setAgencyBanDetachFollowers(e.target.checked)}
              className={suiteStyles.detachCheckbox}
            />
            <div>
              <div className={suiteStyles.detachTitle}>
                Purge & Detach Existing Followers ({followersCount})
              </div>
              <div className={suiteStyles.detachDesc}>
                Releases downline users from this agent so they are no longer subject to commission deductions.
              </div>
            </div>
          </label>
        </div>

        <div className={styles.modalFooter}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={userActionSubmitting}
            onClick={onClose}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={userActionSubmitting}
            disabled={userActionSubmitting || !agencyBanReason.trim()}
            onClick={async () => {
              if (!agencyBanReason.trim()) {
                await onAlertMissingReason();
                return;
              }
              onConfirmBan();
            }}
          >
            Apply Agency Ban
          </Button>
        </div>
      </div>
    </div>
  );
}
