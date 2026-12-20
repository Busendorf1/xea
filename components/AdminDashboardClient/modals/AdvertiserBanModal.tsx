"use client";

import React from "react";
import { XCircle, ShieldAlert } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "../adminStyles";
import localStyles from "../AdminDashboardModals.module.css";

interface AdvertiserBanModalProps {
  banModalUser: any;
  setBanModalUser: (u: any) => void;
  banModalStatus: "active" | "temp_banned" | "perm_banned" | "deactivated";
  setBanModalStatus: (s: "active" | "temp_banned" | "perm_banned" | "deactivated") => void;
  banModalDays: number;
  setBanModalDays: (d: number) => void;
  banModalReason: string;
  setBanModalReason: (r: string) => void;
  banSubmitting: boolean;
  handleExecuteAdBan: () => void;
}

export function AdvertiserBanModal({
  banModalUser,
  setBanModalUser,
  banModalStatus,
  setBanModalStatus,
  banModalDays,
  setBanModalDays,
  banModalReason,
  setBanModalReason,
  banSubmitting,
  handleExecuteAdBan,
}: AdvertiserBanModalProps) {
  if (!banModalUser) return null;

  return (
    <div
      role="presentation"
      className={`${styles.modalOverlay} ${localStyles.modalFontRoot}`}
      onClick={() => setBanModalUser(null)}
    >
      <div
        className={`${styles.modalContent} ${styles.adminCls_178}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.modalHeader}>
          <div className={styles.adminCls_160}>
            <ShieldAlert size={22} className={localStyles.warnIcon} />
            <h3 className={styles.modalTitle}>Manage Advertiser Access</h3>
          </div>
          <button className={styles.btnClose} onClick={() => setBanModalUser(null)}>
            <XCircle size={22} />
          </button>
        </div>

        <div className={styles.modalBody}>
          <div className={styles.userBannerBox}>
            <span className={styles.userBannerLabel}>Target Account:</span>
            <span className={styles.userBannerEmail}>{banModalUser.email}</span>
          </div>

          <div className={styles.formGroup}>
            <label className={styles.formLabel}>Restriction Status</label>
            <select
              value={banModalStatus}
              onChange={(e: any) => setBanModalStatus(e.target.value)}
              className={styles.selectField}
            >
              <option value="active">Active — Full Advertiser Access</option>
              <option value="temp_banned">Temporary Ban — Timed Restriction</option>
              <option value="perm_banned">Permanent Ban — Indefinite Restriction</option>
              <option value="deactivated">Deactivated — Admin Deactivation</option>
            </select>
          </div>

          {banModalStatus === "temp_banned" && (
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Ban Duration (Days)</label>
              <input
                type="number"
                min={1}
                max={365}
                value={banModalDays}
                onChange={(e) => setBanModalDays(Number(e.target.value))}
                className={styles.inputField}
              />
              <span className={styles.formHelperText}>
                Account will be automatically unbanned after {banModalDays} day
                {banModalDays > 1 ? "s" : ""}.
              </span>
            </div>
          )}

          {banModalStatus !== "active" && (
            <div className={styles.formGroup}>
              <label className={styles.formLabel}>Reason for Decision (Required)</label>
              <textarea
                rows={3}
                placeholder="Enter reason e.g., Policy violation, misleading advertising content..."
                value={banModalReason}
                onChange={(e) => setBanModalReason(e.target.value)}
                className={styles.textareaField}
              />
            </div>
          )}
        </div>

        <div className={styles.modalFooter}>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={banSubmitting}
            onClick={() => setBanModalUser(null)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant={banModalStatus === "active" ? "primary" : "danger"}
            size="sm"
            loading={banSubmitting}
            disabled={banSubmitting}
            onClick={handleExecuteAdBan}
          >
            Save Changes
          </Button>
        </div>
      </div>
    </div>
  );
}
