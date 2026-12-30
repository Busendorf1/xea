"use client";

import React from "react";
import { Globe, CheckCircle2, Phone, MessageSquare, Mail, AlertTriangle, Pencil, Bookmark } from "lucide-react";
import { Ad } from "./types";
import Button from "@/components/ui/Button";
import { formatAdTimestamp, getActionHref, getBoostUnavailableReason } from "./adUtils";
import { useI18n } from "@/lib/i18n/I18nProvider";
import styles from "./MyAdCardFooter.module.css";

function getActionIcon(type: string): React.ReactNode {
  switch (type) {
    case "action_phone":
      return <Phone size={13} />;
    case "action_whatsapp":
      return <MessageSquare size={13} />;
    case "action_email":
      return <Mail size={13} />;
    case "action_website":
    default:
      return <Globe size={13} />;
  }
}

interface MyAdCardFooterProps {
  ad: Ad;
  status: "review" | "active";
  isCompleted: boolean;
  isApproved: boolean;
  isApprovedExpired: boolean;
  isRejected: boolean;
  deletionCountdown: string | null;
  actionButtons: string[];
  reportsCount: number;
  hasEscalatedReport?: boolean;
  isSpecsOpen: boolean;
  actionLoading?: boolean;
  ratedAdIds: Set<string>;
  onToggleSpecs: () => void;
  onOpenBooster: (ad: Ad) => void;
  onOpenDeliveryControl?: (ad: Ad) => void;
  onOpenRating: (adId: string) => void;
  onTogglePause: (adId: string, currentPausedState: boolean, adminStatement?: string | null) => void;
  onShare: (adId: string) => void;
  onEdit: (adId: string) => void;
  onCancel: (adId: string) => void;
  onExportCsv: (ad: Ad) => void;
  onShowNotice: (title: string, message: string, adId?: string) => void;
  onPublish?: (ad: Ad) => void;
  onContinue?: (ad: Ad) => void;
  onOpenBookmarkReminder?: (ad: Ad) => void;
  isUnsuccessful?: boolean;
}

export default function MyAdCardFooter({
  ad,
  status,
  isCompleted,
  isApproved,
  isApprovedExpired,
  isRejected,
  deletionCountdown,
  actionButtons,
  reportsCount,
  hasEscalatedReport = false,
  isSpecsOpen,
  actionLoading = false,
  ratedAdIds,
  onToggleSpecs,
  onOpenBooster,
  onOpenDeliveryControl,
  onOpenRating,
  onTogglePause,
  onShare,
  onEdit,
  onCancel,
  onExportCsv,
  onShowNotice,
  onPublish,
  onContinue,
  onOpenBookmarkReminder,
  isUnsuccessful = false,
}: MyAdCardFooterProps) {
  const { t } = useI18n();
  const isAdCreditCampaign = Boolean(ad.is_ad_credit_campaign || ad.unmonetized_only);
  const pendingPitchCount = Math.max(0, Number(ad.pending_pitch_count ?? 0));
  const reminderSentCount = Math.max(0, Number(ad.reminder_sent_count ?? 0));
  const remindTitle =
    reminderSentCount > 0
      ? `Remind users that saved to take action later (${reminderSentCount.toLocaleString()} sent)`
      : "Remind users that saved to take action later";
  return (
    <div className={styles.rowFooter}>
      <div className={`${styles.footerLeftGroup} ${styles.footerLeftGroupInner}`}>
        {isCompleted && deletionCountdown && (
          <span className={styles.badgeCompleted}>
            Archiving in {deletionCountdown}
          </span>
        )}

        {status === "active" && (ad.is_paused || isCompleted) &&
          (ratedAdIds.has(ad.id) ? (
            <span className={styles.rateBtnDone}>
              <CheckCircle2 size={13} className={styles.rateDoneIcon} /> {t("myads.audienceRated", "Audience Rated")}
            </span>
          ) : (
            <button
              type="button"
              disabled={actionLoading}
              onClick={() => onOpenRating(ad.id)}
              className={`${styles.rateBtn} ${styles.rateBtnGlow}`}
              title="Rate campaign conversion outcomes to boost top-performing listener Attention Scores"
            >
               {t("myads.rateAudience", "Rate Audience")}
            </button>
          ))}

        <span className={styles.postedTime}>
          {status === "review"
            ? `Submitted ${formatAdTimestamp(ad.created_at)}`
            : isCompleted && ad.completed_at
            ? `Posted ${formatAdTimestamp(ad.created_at)} • Completed ${formatAdTimestamp(ad.completed_at)}`
            : `Posted ${formatAdTimestamp(ad.created_at)}`}
        </span>
      </div>

      <div className={styles.footerRightGroup}>
        {actionButtons.length > 0 && (
          <div className={`${styles.actionButtons} ${styles.actionButtonsGroup}`}>
            {actionButtons.map((type) => (
              <a
                key={`${type}-${ad.id}`}
                href={getActionHref(type, ad[type as keyof Ad] as string)}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.iconButton}
                title={type.replace("action_", "Test ")}
              >
                {getActionIcon(type)}
              </a>
            ))}
          </div>
        )}

        <button
          type="button"
          aria-expanded={isSpecsOpen}
          className={`${styles.toggleSpecsBtn} ${isSpecsOpen ? styles.toggleSpecsBtnActive : ""}`}
          onClick={onToggleSpecs}
        >
          <span className={styles.specsBtnInner}>
            {isSpecsOpen ? t("myads.hideSpecs", "Hide Specs") : t("myads.specs", "Specs")}
          </span>
        </button>

        {status === "review" && (
          <>
            {isApproved && !isApprovedExpired && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={actionLoading}
                disabled={actionLoading}
                className={styles.publishPayBtn}
                onClick={() => onPublish && onPublish(ad)}
                title={
                  Number(ad.total_cost || 0) <= 0 || ad.is_admin_post
                    ? "Publish ad live to feed"
                    : "Make payment and publish ad live to feed"
                }
              >
                {Number(ad.total_cost || 0) <= 0 || ad.is_admin_post
                  ? t("myads.publish", "Publish")
                  : t("myads.publishAndPay", "Publish & Pay")}
              </Button>
            )}

            {isRejected && (
              <a
                href="/logged-in"
                className={`${styles.shareAdBtn} ${styles.editAdBtn}`}
                onClick={(e) => {
                  e.preventDefault();
                  if (!actionLoading) onEdit(ad.id);
                }}
                title="Edit and resubmit campaign according to admin feedback"
              >
                {t("myads.adjustAndResubmit", "Adjust & Resubmit")}
              </a>
            )}

            {!isApproved && !isRejected && (
              <a
                href="/logged-in"
                className={`${styles.shareAdBtn} ${styles.editAdBtn}`}
                onClick={(e) => {
                  e.preventDefault();
                  if (!actionLoading) onEdit(ad.id);
                }}
                title="Edit ad copy or targeting"
              >
                {t("myads.edit", "Edit")}
              </a>
            )}

            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={actionLoading}
              disabled={actionLoading}
              onClick={() => onCancel(ad.id)}
              className={`${styles.cancelBtn} ${styles.cancelBtnStyling}`}
              title="Delete campaign draft"
            >
              {t("myads.delete", "Delete")}
            </Button>
          </>
        )}

        {status === "active" && !isCompleted && (
          <>
            <Button
              type="button"
              variant={ad.is_paused ? "primary" : "secondary"}
              size="sm"
              loading={actionLoading}
              disabled={actionLoading}
              onClick={() => onTogglePause(ad.id, !!ad.is_paused, ad.admin_statement)}
              className={ad.is_paused ? styles.resumeBtn : styles.pauseBtn}
            >
              {ad.is_paused ? t("myads.resume", "Resume") : t("myads.pause", "Pause")}
            </Button>
            {(() => {
              const reason = getBoostUnavailableReason(ad, reportsCount, hasEscalatedReport);
              if (reason) {
                return (
                  <div className={styles.boostTooltipWrapper}>
                    <button
                      type="button"
                      disabled={actionLoading}
                      onClick={() => onShowNotice("Boosting Unavailable", reason, ad.id)}
                      className={`${styles.boostBtn} ${styles.boostUnavailableBtn}`}
                    >
                      <AlertTriangle size={13} className={styles.boostUnavailableIcon} />
                      {t("myads.boostUnavailable", "Boost Unavailable")}
                    </button>
                    <div className={styles.boostTooltipContent}>
                      <div className={styles.boostTooltipRow}>
                        <AlertTriangle size={13} />
                        {t("myads.boostUnavailable", "Boost Unavailable")}
                      </div>
                      {reason}
                    </div>
                  </div>
                );
              }
              return (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={actionLoading}
                  onClick={() => onOpenBooster(ad)}
                  className={styles.boostBtn}
                >
                  {t("myads.boost", "Boost")}
                </Button>
              );
            })()}
            {onOpenDeliveryControl &&
              !isAdCreditCampaign &&
              !ad.is_admin_post &&
              Number(ad.cost_per_impression || 0) > 0 &&
              Number(ad.impressions || 0) > 0 && (
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => onOpenDeliveryControl(ad)}
                  className={styles.shareAdBtn}
                  title="Extend campaign days (up to 3d at a time, 30d max), allow new sign-ups, or opt in for smart broadening"
                >
                  {t("myads.extendBroaden", "Extend / Broaden")}
                </button>
              )}
            <button
              type="button"
              disabled={actionLoading}
              onClick={() => onShare(ad.id)}
              className={styles.shareAdBtn}
              title="Copy campaign share link"
            >
              {t("myads.share", "Share")}
            </button>
            {onOpenBookmarkReminder && (
              <>
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => onOpenBookmarkReminder(ad)}
                  className={styles.shareAdBtn}
                  title={remindTitle}
                >
                  <Bookmark size={12} /> {t("myads.remind", "Remind")} ({Math.max(0, Number(ad.bookmark_count ?? 0))})
                </button>
                <a
                  href={`/pitch-requests?adId=${encodeURIComponent(ad.id)}`}
                  className={`${styles.shareAdBtn} ${styles.editAdBtn}`}
                  title={
                    pendingPitchCount > 0
                      ? `${pendingPitchCount} pitch request${pendingPitchCount === 1 ? "" : "s"} awaiting reply`
                      : "View buyers who requested a personal pitch"
                  }
                >
                  <span>
                    {t("myads.pitchRequest", "Pitch request")} ({Math.max(0, Number(ad.pitch_request_count ?? 0))}/
                    {Math.max(0, Number(ad.bookmark_count ?? 0))})
                  </span>
                  {pendingPitchCount > 0 && (
                    <>
                      <span className={styles.pendingPitchDot} aria-hidden="true" />
                      <span className={styles.pendingPitchText}>
                        {pendingPitchCount} {t("campaigns.awaiting", "awaiting")}
                      </span>
                    </>
                  )}
                </a>
              </>
            )}
            {!isAdCreditCampaign && (
              <a
                href="/logged-in"
                className={`${styles.shareAdBtn} ${styles.editAdBtn}`}
                onClick={(e) => {
                  e.preventDefault();
                  if (!actionLoading) onEdit(ad.id);
                }}
              >
                <Pencil size={12} /> {t("myads.edit", "Edit")}
              </a>
            )}
            <button
              type="button"
              onClick={() => onExportCsv(ad)}
              className={styles.shareAdBtn}
              title="Download CSV Performance Report"
            >
              CSV
            </button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={actionLoading}
              disabled={actionLoading}
              onClick={() => onCancel(ad.id)}
              className={`${styles.cancelBtn} ${styles.cancelBtnStyling}`}
              title="Stop and cancel campaign"
            >
              {t("common.cancel", "Cancel")}
            </Button>
          </>
        )}

        {status === "active" && isCompleted && (
          <>
            {onContinue && !isAdCreditCampaign && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={actionLoading}
                disabled={actionLoading}
                onClick={() => onContinue(ad)}
                className={styles.publishPayBtn}
                title="Campaign already approved — make payment to continue and relaunch"
              >
                {Number(ad.total_cost || 0) <= 0 || ad.is_admin_post
                  ? t("myads.continue", "Continue")
                  : t("myads.continueAndPay", "Continue & Pay")}
              </Button>
            )}
            {isUnsuccessful && !isAdCreditCampaign && (
              <a
                href="/logged-in"
                className={`${styles.shareAdBtn} ${styles.editAdBtn}`}
                onClick={(e) => {
                  e.preventDefault();
                  if (!actionLoading) onEdit(ad.id);
                }}
                title="Review offer, creative, ad category, or targeting and adjust"
              >
                <Pencil size={12} /> {t("myads.adjust", "Adjust")}
              </a>
            )}
            <button
              type="button"
              onClick={() => onExportCsv(ad)}
              className={styles.shareAdBtn}
              title="Download CSV Performance Report"
            >
              CSV
            </button>
            <button
              type="button"
              disabled={actionLoading}
              onClick={() => onShare(ad.id)}
              className={styles.shareAdBtn}
              title="Copy campaign share link"
            >
              {t("myads.share", "Share")}
            </button>
            {onOpenBookmarkReminder && (
              <>
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={() => onOpenBookmarkReminder(ad)}
                  className={styles.shareAdBtn}
                  title={remindTitle}
                >
                  <Bookmark size={12} /> {t("myads.remind", "Remind")} ({Math.max(0, Number(ad.bookmark_count ?? 0))})
                </button>
                <a
                  href={`/pitch-requests?adId=${encodeURIComponent(ad.id)}`}
                  className={`${styles.shareAdBtn} ${styles.editAdBtn}`}
                  title={
                    pendingPitchCount > 0
                      ? `${pendingPitchCount} pitch request${pendingPitchCount === 1 ? "" : "s"} awaiting reply`
                      : "View buyers who requested a personal pitch"
                  }
                >
                  <span>
                    {t("myads.pitchRequest", "Pitch request")} ({Math.max(0, Number(ad.pitch_request_count ?? 0))}/
                    {Math.max(0, Number(ad.bookmark_count ?? 0))})
                  </span>
                  {pendingPitchCount > 0 && (
                    <>
                      <span className={styles.pendingPitchDot} aria-hidden="true" />
                      <span className={styles.pendingPitchText}>
                        {pendingPitchCount} {t("campaigns.awaiting", "awaiting")}
                      </span>
                    </>
                  )}
                </a>
              </>
            )}
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={actionLoading}
              disabled={actionLoading}
              onClick={() => onCancel(ad.id)}
              className={`${styles.cancelBtn} ${styles.cancelBtnStyling}`}
              title="Delete completed campaign and clear its bookmarks"
            >
              {t("myads.delete", "Delete")}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
