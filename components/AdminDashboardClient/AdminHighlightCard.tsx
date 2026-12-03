"use client";

import React from "react";
import { Zap, CheckCircle, Trash2, Play, Pause, Edit3, Sparkles } from "lucide-react";
import styles from "./page.module.css";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import {
  getHighlightViewsCount,
  getHighlightClicksCount,
  getHighlightTotalSpend,
  getAdPostStyleLabel,
} from "./adminMetricsHelpers";

export const formatCampaignSchedule = (
  createdAt: string | null | undefined,
  days: number = 1,
  isHighlight = false,
  explicitEndAt?: string | null
) => {
  const nominalDays = Math.max(1, Number(days) || 1);
  const explicitEndMs = explicitEndAt ? new Date(explicitEndAt).getTime() : NaN;
  const createdTime = createdAt ? new Date(createdAt).getTime() : NaN;

  const nominalEndMs = !isNaN(createdTime) ? createdTime + nominalDays * 86_400_000 : NaN;
  const endMs =
    !isNaN(explicitEndMs) && (!isNaN(nominalEndMs) ? explicitEndMs > createdTime : true)
      ? !isNaN(nominalEndMs)
        ? Math.max(explicitEndMs, nominalEndMs)
        : explicitEndMs
      : nominalEndMs;

  const effectiveDays =
    !isNaN(createdTime) && !isNaN(endMs) && endMs > createdTime
      ? Math.max(nominalDays, Math.round((endMs - createdTime) / 86_400_000))
      : nominalDays;

  const scheduledText = isHighlight
    ? effectiveDays === 1
      ? "24 hours"
      : `${effectiveDays} days`
    : effectiveDays === 1
    ? "1 day"
    : `${effectiveDays} days`;

  if (!createdAt || isNaN(createdTime) || isNaN(endMs)) {
    return {
      scheduledText,
      remainingText: "Active",
      isEnded: false,
    };
  }

  const remainingMs = endMs - Date.now();

  if (remainingMs <= 0) {
    return {
      scheduledText,
      remainingText: "Schedule ended",
      isEnded: true,
    };
  }

  const remDays = Math.floor(remainingMs / (24 * 60 * 60 * 1000));
  const remHours = Math.floor((remainingMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
  const remMins = Math.floor((remainingMs % (60 * 60 * 1000)) / (60 * 1000));

  let remainingText = "";
  if (remDays > 0) {
    remainingText = `${remDays}d ${remHours}h remaining`;
  } else if (remHours > 0) {
    remainingText = `${remHours}h ${remMins}m remaining`;
  } else {
    remainingText = `${Math.max(1, remMins)}m remaining`;
  }

  return {
    scheduledText,
    remainingText,
    isEnded: false,
  };
};

export interface AdminHighlightCardProps {
  highlight: any;
  isQueue?: boolean;
  campaignActionLoading: string | null;
  handleApproveHighlight: (hl: any) => void;
  handleRejectHighlight: (hl: any) => void;
  handleDeleteHighlight: (hl: any) => void;
  handleTogglePauseHighlight: (hl: any) => void;
  setEditHighlightData: (hl: any) => void;
}

export const AdminHighlightCard = React.memo(function AdminHighlightCard({
  highlight,
  isQueue = false,
  campaignActionLoading,
  handleApproveHighlight,
  handleRejectHighlight,
  handleDeleteHighlight,
  handleTogglePauseHighlight,
  setEditHighlightData,
}: AdminHighlightCardProps) {
  const isApproved =
    (highlight.admin_statement || "").toUpperCase().startsWith("APPROVED:") ||
    highlight.status === "approved";
  const isRejected = (highlight.admin_statement || "").toUpperCase().startsWith("REJECTED:");
  const scheduleInfo = formatCampaignSchedule(
    highlight.scheduled_start_at || highlight.created_at,
    highlight.campaign_days || 1,
    true,
    highlight.expires_at || highlight.scheduled_end_at || null
  );
  const viewsCount = getHighlightViewsCount(highlight);
  const clicksCount = getHighlightClicksCount(highlight);
  const totalSpend = getHighlightTotalSpend(highlight);
  const styleInfo = getAdPostStyleLabel(highlight);

  return (
    <div className={styles.card} style={{ opacity: highlight.is_paused ? 0.75 : 1 }}>
      <div className={styles.mediaBox}>
        <img
          src={
            highlight.image_url ||
            "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=800&auto=format&fit=crop&q=60"
          }
          alt="Highlight cover"
          onError={(e) => {
            (e.target as HTMLImageElement).src =
              "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=800&auto=format&fit=crop&q=60";
          }}
        />
        <span className={styles.badgeCategory}>{highlight.interest}</span>

        {isQueue ? (
          isApproved ? (
            <span
              className={`${styles.badgeStatus} ${styles.badgeApprovedPending}`}
              style={{ top: "0.85rem", right: "0.85rem" }}
            >
              Approved • Pending Payment
            </span>
          ) : isRejected ? (
            <span
              className={`${styles.badgeStatus} ${styles.badgeRejected}`}
              style={{ top: "0.85rem", right: "0.85rem" }}
            >
              Rejected
            </span>
          ) : (
            <span
              className={`${styles.badgeStatus} ${styles.adminCls_26}`}
              style={{ top: "0.85rem", right: "0.85rem" }}
            >
              Status: Pending review
            </span>
          )
        ) : highlight.is_paused ? (
          <span
            className={`${styles.badgeStatus} ${styles.badgePaused}`}
            style={{ top: "0.85rem", right: "0.85rem" }}
          >
            {styleInfo.isAdminPost ? "Admin Free • Paused" : "Approved • Paid • Paused"}
          </span>
        ) : scheduleInfo.isEnded ? (
          <span
            className={`${styles.badgeStatus} ${styles.badgeCompleted}`}
            style={{ top: "0.85rem", right: "0.85rem" }}
          >
            {styleInfo.isAdminPost ? "Admin Free • Completed" : "Approved • Paid • Completed"}
          </span>
        ) : (
          <span
            className={`${styles.badgeStatus} ${styles.badgeLiveDelivering}`}
            style={{ top: "0.85rem", right: "0.85rem" }}
          >
            {styleInfo.isAdminPost
              ? "Admin Free • Live • Delivering"
              : "Approved • Paid & Live • Delivering"}
          </span>
        )}
      </div>

      <div className={styles.cardBody}>
        <div className={styles.adminCls_29}>
          <h4 className={`${styles.cardTitle} ${styles.mZero}`}>{highlight.title}</h4>
          {styleInfo.isAdminPost ? (
            <span className={styles.adminDirectStyleBadge}>
              <Sparkles size={10} />
              <span>{styleInfo.postStyle === "plain" ? "Plain Free" : "Branded Free"}</span>
            </span>
          ) : (
            (!!highlight.is_bidded || Number(highlight.bid_price || 0) > 1000) && (
              <span className={styles.adminCls_30}>
                <Zap size={10} color="#f59e0b" /> ₦{highlight.bid_price || 1500}/day
              </span>
            )
          )}
        </div>

        {styleInfo.postStyle === "branded" && (styleInfo.brandName || styleInfo.logoUrl) && (
          <div className={styles.adminBrandIdentityRow}>
            {styleInfo.logoUrl && (
              <img
                src={styleInfo.logoUrl}
                alt={styleInfo.brandName || "Brand logo"}
                className={styles.adminBrandLogoThumb}
              />
            )}
            <span className={styles.adminBrandNameText}>
              {styleInfo.brandName || "Platform Highlight"}
            </span>
          </div>
        )}

        <p className={`${styles.cardText} ${styles.adminCls_31}`}>{highlight.content}</p>

        {!isQueue && (
          <div className={styles.scheduleBox}>
            <div className={styles.scheduleItem}>
              <span>Scheduled:</span>
              <strong>{scheduleInfo.scheduledText}</strong>
            </div>
            <div className={styles.scheduleItem}>
              <span>Remaining:</span>
              <strong style={{ color: scheduleInfo.isEnded ? "var(--text-muted)" : "#10b981" }}>
                {scheduleInfo.remainingText}
              </strong>
            </div>
            <div className={styles.scheduleItem}>
              <span>Views / Seen:</span>
              <strong>{viewsCount.toLocaleString()}</strong>
            </div>
            {clicksCount > 0 && (
              <div className={styles.scheduleItem}>
                <span>Clicks:</span>
                <strong>{clicksCount.toLocaleString()}</strong>
              </div>
            )}
            <div className={styles.scheduleItem}>
              <span>Budget / Spend:</span>
              <strong>
                {styleInfo.isAdminPost ? "₦0 (Free Admin)" : globalFormatCurrency(totalSpend)}
              </strong>
            </div>
          </div>
        )}

        {highlight.admin_statement && (
          <div className={styles.adminCls_32}>
            <strong>Notice:</strong> {highlight.admin_statement}
          </div>
        )}

        <div className={styles.adminCls_33}>
          <span>
            Publisher:{" "}
            <strong className={styles.textForeground}>
              {styleInfo.postStyle === "plain"
                ? "Plain Highlight"
                : styleInfo.brandName
                  ? styleInfo.brandName
                  : `${highlight.publisher_name ? `${highlight.publisher_name} (` : ""}${
                      highlight.publisher_handle ||
                      highlight.custom_sponsor_handle ||
                      (highlight.user_email ? `@${highlight.user_email.split("@")[0]}` : "@user")
                    }${highlight.publisher_name ? ")" : ""}`}
            </strong>
            {highlight.user_email && <span className={styles.adminCls_17}>• {highlight.user_email}</span>}
          </span>
          <span>
            {highlight.created_at
              ? `Created: ${new Date(highlight.created_at).toLocaleString("en-GB", {
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}`
              : ""}{" "}
            · {highlight.country || "Global"}{" "}
            {highlight.state ? `(${highlight.state}${highlight.province ? `, ${highlight.province}` : ""})` : ""}
          </span>
        </div>
      </div>

      <div className={styles.cardFooterActions}>
        {isQueue ? (
          <>
            {isApproved ? (
              <button
                disabled
                className={styles.btnApprovedDisabled}
                style={{ flex: 1 }}
                title="Highlight is already approved and waiting for advertiser payment"
              >
                <CheckCircle size={14} />
                <span>Approved • Pending Payment</span>
              </button>
            ) : (
              <button
                onClick={() => handleApproveHighlight(highlight)}
                disabled={!!campaignActionLoading}
                className={styles.btnSubmit}
                style={{
                  flex: 1,
                  padding: "0.5rem",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "6px",
                  opacity: campaignActionLoading ? 0.7 : 1,
                }}
              >
                {campaignActionLoading === `approve-hl-${highlight.id}` && (
                  <span className={styles.btnSpinner} />
                )}
                <span>
                  {campaignActionLoading === `approve-hl-${highlight.id}`
                    ? "Approving..."
                    : "Approve Highlight"}
                </span>
              </button>
            )}
            <button
              onClick={() => handleRejectHighlight(highlight)}
              disabled={!!campaignActionLoading}
              className={`${styles.btnAction} ${styles.btnWarning}`}
              style={{
                padding: "0.5rem 0.9rem",
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                opacity: campaignActionLoading ? 0.7 : 1,
              }}
              title="Reject highlight with feedback reason for advertiser to adjust"
            >
              {campaignActionLoading === `reject-hl-${highlight.id}` && (
                <span className={styles.btnSpinner} />
              )}
              <span>{campaignActionLoading === `reject-hl-${highlight.id}` ? "Rejecting..." : "Reject"}</span>
            </button>
            <button
              onClick={() => handleDeleteHighlight(highlight)}
              disabled={!!campaignActionLoading}
              className={`${styles.btnAction} ${styles.btnDanger}`}
              style={{
                padding: "0.5rem 0.9rem",
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                opacity: campaignActionLoading ? 0.7 : 1,
              }}
              title="Permanently delete highlight"
            >
              {campaignActionLoading === `delete-hl-${highlight.id}` && (
                <span className={styles.btnSpinner} />
              )}
              <Trash2 size={14} />
              <span>{campaignActionLoading === `delete-hl-${highlight.id}` ? "Deleting..." : "Delete"}</span>
            </button>
          </>
        ) : (
          <>
            <button
              onClick={() => handleTogglePauseHighlight(highlight)}
              disabled={!!campaignActionLoading}
              className={styles.btnAction}
              style={{
                flex: 1,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: "0.25rem",
                opacity: campaignActionLoading ? 0.7 : 1,
              }}
            >
              {campaignActionLoading === `pause-hl-${highlight.id}` && (
                <span className={styles.btnSpinner} />
              )}
              {highlight.is_paused ? <Play size={14} /> : <Pause size={14} />}
              <span>
                {campaignActionLoading === `pause-hl-${highlight.id}`
                  ? "Updating..."
                  : highlight.is_paused
                  ? "Resume"
                  : "Pause"}
              </span>
            </button>
            <button
              onClick={() => setEditHighlightData(highlight)}
              disabled={!!campaignActionLoading}
              className={`${styles.btnAction} ${styles.adminCls_34}`}
              title="Edit highlight"
            >
              <Edit3 size={14} />
            </button>
            <button
              onClick={() => handleDeleteHighlight(highlight)}
              disabled={!!campaignActionLoading}
              className={`${styles.btnAction} ${styles.btnDanger}`}
              style={{ padding: "0.5rem", opacity: campaignActionLoading ? 0.7 : 1 }}
              title="Delete highlight"
            >
              {campaignActionLoading === `delete-hl-${highlight.id}` && (
                <span className={styles.btnSpinner} />
              )}
              <Trash2 size={14} />
            </button>
          </>
        )}
      </div>
    </div>
  );
});
