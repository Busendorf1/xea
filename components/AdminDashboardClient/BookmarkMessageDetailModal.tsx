"use client";

import React from "react";
import {
  Ban,
  Bookmark,
  Clock,
  ExternalLink,
  Eye,
  ShieldCheck,
  Trash2,
  XCircle,
} from "lucide-react";
import styles from "./adminStyles";
import {
  formatDateTime,
  type AdminBookmarkMessageDetail,
  type AdminBookmarkMessageLeanRow,
  type ModalActionView,
} from "./useAdminBookmarkMessages";
import { BookmarkRestrictionDialog } from "./BookmarkRestrictionDialog";

export interface BookmarkMessageDetailModalProps {
  selectedRow: AdminBookmarkMessageLeanRow;
  detailLoading: boolean;
  detailError: string | null;
  detailData: AdminBookmarkMessageDetail | null;
  modalView: ModalActionView;
  deleteReason: string;
  suspendDays: number;
  isCustomDays: boolean;
  restrictionReason: string;
  alsoDeleteMessage: boolean;
  actionLoading: string | null;
  restrictionStatus: { kind: "active" | "suspended" | "perm_banned"; label: string } | null;
  isRestricted: boolean;
  onInspectAd: (adId: string) => void;
  onSelectUser?: (email: string) => void;
  onClose: () => void;
  onClearSelected: () => void;
  onRetryDetail: () => void;
  onDeleteReasonChange: (value: string) => void;
  onDeleteMessage: () => void;
  onStartModerationSubView: (mode: "suspend" | "perm_ban") => void;
  onLiftRestriction: () => void;
  onBackToInspect: () => void;
  onSelectPresetDays: (days: number) => void;
  onSelectCustomDays: () => void;
  onSuspendDaysChange: (days: number) => void;
  onRestrictionReasonChange: (reason: string) => void;
  onAlsoDeleteMessageChange: (checked: boolean) => void;
  onSubmitRestriction: (e: React.FormEvent) => void;
}

export const BookmarkMessageDetailModal = React.memo(function BookmarkMessageDetailModal({
  selectedRow,
  detailLoading,
  detailError,
  detailData,
  modalView,
  deleteReason,
  suspendDays,
  isCustomDays,
  restrictionReason,
  alsoDeleteMessage,
  actionLoading,
  restrictionStatus,
  isRestricted,
  onInspectAd,
  onSelectUser,
  onClose,
  onClearSelected,
  onRetryDetail,
  onDeleteReasonChange,
  onDeleteMessage,
  onStartModerationSubView,
  onLiftRestriction,
  onBackToInspect,
  onSelectPresetDays,
  onSelectCustomDays,
  onSuspendDaysChange,
  onRestrictionReasonChange,
  onAlsoDeleteMessageChange,
  onSubmitRestriction,
}: BookmarkMessageDetailModalProps) {
  return (
    <div role="presentation" className={styles.modalOverlay} onClick={onClose}>
      <div className={styles.modalContent} onClick={(e) => e.stopPropagation()}>
        <div className={styles.modalHeader}>
          <h3 className={styles.modalTitle}>
            {modalView === "perm_ban" ? (
              <>
                <Ban size={18} />
                <span>Permanent Bookmark Ban</span>
              </>
            ) : modalView === "suspend" ? (
              <>
                <Clock size={18} />
                <span>Suspend Bookmark Privileges</span>
              </>
            ) : (
              <>
                <Bookmark size={18} />
                <span>Bookmark Message Details</span>
              </>
            )}
          </h3>
          <button
            type="button"
            className={styles.btnClose}
            onClick={onClose}
            disabled={Boolean(actionLoading)}
            aria-label="Close modal"
          >
            <XCircle size={20} />
          </button>
        </div>

        {modalView === "inspect" ? (
          <>
            <div className={styles.modalBody}>
              <div className={styles.reportReasonBox}>
                <strong className={styles.textForeground}>Sales Reminder Message:</strong>{" "}
                {detailData?.message || selectedRow.message}
              </div>

              {detailLoading ? (
                <div className={styles.loadingText}>Loading advertiser &amp; ad details...</div>
              ) : detailError ? (
                <div className={styles.statusAlertDanger}>
                  {detailError}{" "}
                  <button type="button" onClick={onRetryDetail} className={styles.btnAction}>
                    Retry
                  </button>
                </div>
              ) : detailData ? (
                <>
                  <div className={styles.bookmarkDetailMetaGrid}>
                    <div>
                      <strong>Status: </strong>
                      <span
                        className={
                          restrictionStatus?.kind === "perm_banned"
                            ? styles.reportStatusActionTaken
                            : restrictionStatus?.kind === "suspended"
                              ? styles.reportStatusPending
                              : styles.ticketBadgeClosed
                        }
                      >
                        {restrictionStatus?.label}
                      </span>
                    </div>
                    <div>
                      <strong>Advertiser: </strong>
                      {onSelectUser ? (
                        <button
                          type="button"
                          onClick={() => onSelectUser(detailData.advertiser_email)}
                          className={styles.inspectAdLink}
                        >
                          {detailData.advertiser_email}
                        </button>
                      ) : (
                        <span className={styles.textForeground}>
                          {detailData.advertiser_email}
                        </span>
                      )}
                    </div>
                    <div>
                      <strong>Ad ID: </strong>
                      <button
                        type="button"
                        onClick={() => {
                          const targetAdId = detailData.ad_id;
                          onClearSelected();
                          onInspectAd(targetAdId);
                        }}
                        className={styles.inspectAdLink}
                      >
                        {detailData.ad_id}
                      </button>
                    </div>
                    <div>
                      <strong>Sent: </strong>
                      <span className={styles.textForeground}>
                        {formatDateTime(detailData.created_at)}
                      </span>
                    </div>
                    <div>
                      <strong>Campaign: </strong>
                      <span className={styles.textForeground}>
                        {detailData.ad_status ? detailData.ad_status.toUpperCase() : "UNKNOWN"}
                      </span>
                    </div>
                    <div>
                      <strong>Bookmarks: </strong>
                      <span className={styles.textForeground}>
                        {Number(detailData.bookmark_count || 0).toLocaleString()}
                      </span>
                    </div>
                  </div>

                  {detailData.ad_content_preview && (
                    <div className={styles.adminCls_77}>
                      <strong>Ad Preview:</strong> {detailData.ad_content_preview}
                    </div>
                  )}

                  {isRestricted && detailData.bookmark_restriction_reason && (
                    <div className={styles.statusAlertDanger}>
                      <strong>Restriction Reason:</strong> {detailData.bookmark_restriction_reason}
                    </div>
                  )}

                  <div className={styles.formGroup}>
                    <label className={styles.formLabel}>
                      Deletion Reason Shown on Ad Card (Optional)
                    </label>
                    <input
                      type="text"
                      value={deleteReason}
                      onChange={(e) => onDeleteReasonChange(e.target.value)}
                      placeholder="e.g., Abusive, misleading, or policy-violating reminder message."
                      className={styles.inputField}
                    />
                  </div>
                </>
              ) : null}
            </div>

            <div className={`${styles.modalFooter} ${styles.adminCls_95}`}>
              <button
                type="button"
                onClick={() => {
                  const targetAdId = detailData?.ad_id || selectedRow.ad_id;
                  onClearSelected();
                  onInspectAd(targetAdId);
                }}
                disabled={Boolean(actionLoading)}
                className={styles.btnAction}
              >
                <Eye size={14} />
                <span>Inspect Ad</span>
              </button>

              <a
                href={`/ad/${detailData?.ad_id || selectedRow.ad_id}`}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.btnAction}
              >
                <ExternalLink size={14} />
                <span>Open Ad Page</span>
              </a>

              <button
                type="button"
                onClick={onDeleteMessage}
                disabled={Boolean(actionLoading)}
                className={`${styles.btnAction} ${styles.btnDanger}`}
              >
                {actionLoading === "delete" ? (
                  <span className={styles.btnSpinner} />
                ) : (
                  <Trash2 size={14} />
                )}
                <span>{actionLoading === "delete" ? "Deleting..." : "Delete Message"}</span>
              </button>

              <button
                type="button"
                onClick={() => onStartModerationSubView("suspend")}
                disabled={Boolean(actionLoading) || !detailData}
                className={styles.btnAction}
              >
                <Clock size={14} />
                <span>Suspend Bookmarks</span>
              </button>

              <button
                type="button"
                onClick={() => onStartModerationSubView("perm_ban")}
                disabled={Boolean(actionLoading) || !detailData}
                className={`${styles.btnAction} ${styles.btnDanger}`}
              >
                <Ban size={14} />
                <span>Permanent Bookmark Ban</span>
              </button>

              {isRestricted && detailData && (
                <button
                  type="button"
                  onClick={onLiftRestriction}
                  disabled={Boolean(actionLoading)}
                  className={`${styles.btnAction} ${styles.btnSuccess}`}
                >
                  {actionLoading === "lift" ? (
                    <span className={styles.btnSpinner} />
                  ) : (
                    <ShieldCheck size={14} />
                  )}
                  <span>{actionLoading === "lift" ? "Lifting..." : "Lift Restriction"}</span>
                </button>
              )}
            </div>
          </>
        ) : (
          <BookmarkRestrictionDialog
            mode={modalView}
            selectedRow={selectedRow}
            detailData={detailData}
            suspendDays={suspendDays}
            isCustomDays={isCustomDays}
            restrictionReason={restrictionReason}
            alsoDeleteMessage={alsoDeleteMessage}
            actionLoading={actionLoading}
            onSelectPresetDays={onSelectPresetDays}
            onSelectCustomDays={onSelectCustomDays}
            onSuspendDaysChange={onSuspendDaysChange}
            onRestrictionReasonChange={onRestrictionReasonChange}
            onAlsoDeleteMessageChange={onAlsoDeleteMessageChange}
            onBack={onBackToInspect}
            onSubmit={onSubmitRestriction}
          />
        )}
      </div>
    </div>
  );
});
