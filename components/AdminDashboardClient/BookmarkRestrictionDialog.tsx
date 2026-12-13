"use client";

import React from "react";
import { CheckCircle2 } from "lucide-react";
import styles from "./adminStyles";
import {
  DURATION_PRESETS,
  type AdminBookmarkMessageDetail,
  type AdminBookmarkMessageLeanRow,
} from "./useAdminBookmarkMessages";

export interface BookmarkRestrictionDialogProps {
  mode: "suspend" | "perm_ban";
  selectedRow: AdminBookmarkMessageLeanRow;
  detailData: AdminBookmarkMessageDetail | null;
  suspendDays: number;
  isCustomDays: boolean;
  restrictionReason: string;
  alsoDeleteMessage: boolean;
  actionLoading: string | null;
  onSelectPresetDays: (days: number) => void;
  onSelectCustomDays: () => void;
  onSuspendDaysChange: (days: number) => void;
  onRestrictionReasonChange: (reason: string) => void;
  onAlsoDeleteMessageChange: (checked: boolean) => void;
  onBack: () => void;
  onSubmit: (e: React.FormEvent) => void;
}

export const BookmarkRestrictionDialog = React.memo(function BookmarkRestrictionDialog({
  mode,
  selectedRow,
  detailData,
  suspendDays,
  isCustomDays,
  restrictionReason,
  alsoDeleteMessage,
  actionLoading,
  onSelectPresetDays,
  onSelectCustomDays,
  onSuspendDaysChange,
  onRestrictionReasonChange,
  onAlsoDeleteMessageChange,
  onBack,
  onSubmit,
}: BookmarkRestrictionDialogProps) {
  return (
    <form onSubmit={onSubmit}>
      <div className={styles.modalBody}>
        <div className={styles.userBannerBox}>
          <span className={styles.userBannerLabel}>Advertiser:</span>
          <span className={styles.userBannerEmail}>{detailData?.advertiser_email}</span>
        </div>

        <div className={styles.reportReasonBox}>
          <strong className={styles.textForeground}>Flagged Message:</strong>{" "}
          {detailData?.message || selectedRow.message}
        </div>

        {mode === "suspend" && (
          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Suspension Duration</label>
            <div className={styles.suspensionButtonGroup}>
              {DURATION_PRESETS.map((d) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => onSelectPresetDays(d)}
                  className={`${styles.btnAction} ${
                    !isCustomDays && suspendDays === d ? styles.btnPrimary : ""
                  }`}
                >
                  {d}d
                </button>
              ))}
              <button
                type="button"
                onClick={onSelectCustomDays}
                className={`${styles.btnAction} ${isCustomDays ? styles.btnPrimary : ""}`}
              >
                Custom
              </button>
            </div>

            {isCustomDays && (
              <div className={styles.mtSm}>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={suspendDays}
                  onChange={(e) => onSuspendDaysChange(Number(e.target.value))}
                  className={styles.inputField}
                  placeholder="Enter days (1 - 365)"
                />
              </div>
            )}
            <span className={styles.formHelperText}>
              User will be blocked from sending bookmark messages and adding new bookmarks for{" "}
              {Math.min(365, Math.max(1, Math.floor(Number(suspendDays) || 7)))} day(s).
            </span>
          </div>
        )}

        <div className={styles.formGroup}>
          <label className={styles.formLabel}>Reason (Required — shown on Ad Card)</label>
          <textarea
            rows={3}
            value={restrictionReason}
            onChange={(e) => onRestrictionReasonChange(e.target.value)}
            placeholder="Enter reason for bookmark restriction..."
            className={styles.textareaField}
            required
          />
        </div>

        <label className={styles.optionLabel}>
          <input
            type="checkbox"
            checked={alsoDeleteMessage}
            onChange={(e) => onAlsoDeleteMessageChange(e.target.checked)}
          />
          <span>Also delete this message</span>
        </label>
      </div>

      <div className={styles.modalFooter}>
        <button
          type="button"
          onClick={onBack}
          disabled={Boolean(actionLoading)}
          className={styles.btnAction}
        >
          Back
        </button>
        <button
          type="submit"
          disabled={Boolean(actionLoading)}
          className={`${styles.btnAction} ${styles.btnDanger}`}
        >
          {actionLoading ? <span className={styles.btnSpinner} /> : <CheckCircle2 size={14} />}
          <span>
            {actionLoading
              ? "Applying..."
              : mode === "perm_ban"
                ? "Confirm Permanent Ban"
                : "Confirm Suspension"}
          </span>
        </button>
      </div>
    </form>
  );
});
