"use client";

import React from "react";
import {
  Video,
  Image as ImageIcon,
  Megaphone,
  Clock,
  AlertCircle,
  Zap,
  AlertTriangle,
  CheckCircle,
  Trash2,
  Play,
  Pause,
  Edit3,
  Sparkles,
  Eye,
} from "lucide-react";
import styles from "./page.module.css";
import { AdminAdMediaBox } from "./AdminDashboardModals";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import { formatCampaignSchedule } from "./AdminHighlightCard";
import { AdminPollResultsBox } from "./AdminPollResultsBox";
import {
  getAdSeenCount,
  getAdTargetImpressions,
  getAdTotalClicks,
  getAdClickBreakdown,
  getAdCtr,
  getAdFraudIntercepted,
  getAdTotalSpend,
  getAdEffectiveCpc,
  getAdPollSummary,
  getAdPostStyleLabel,
} from "./adminMetricsHelpers";

export { formatCampaignSchedule, AdminHighlightCard } from "./AdminHighlightCard";
export type { AdminHighlightCardProps } from "./AdminHighlightCard";
export { AdminPollResultsBox } from "./AdminPollResultsBox";

const formatCurrency = (amount: number | string, country?: string | null) =>
  globalFormatCurrency(amount, country);

export function renderAdDetails(ad: any) {
  const formatList = (val: any) => {
    if (!val) return "None";
    if (Array.isArray(val)) return val.join(", ");
    return val.toString();
  };

  const seenCount = getAdSeenCount(ad);
  const targetImpressions = getAdTargetImpressions(ad);
  const totalClicks = getAdTotalClicks(ad);
  const clickBreakdown = getAdClickBreakdown(ad);
  const ctr = getAdCtr(ad);
  const fraudIntercepted = getAdFraudIntercepted(ad);
  const totalSpend = getAdTotalSpend(ad);
  const effectiveCpc = getAdEffectiveCpc(ad);
  const pollSummary = getAdPollSummary(ad);
  const styleInfo = getAdPostStyleLabel(ad);

  return (
    <div className={styles.adminCls_35}>
      <div className={styles.adminCls_36}>
        <div><strong>Category Type:</strong> <span className={styles.textForeground}>{ad.ad_type}</span></div>
        <div>
          <strong>Post Style:</strong>{" "}
          <span className={styles.textForeground}>
            {styleInfo.postStyle === "plain"
              ? "Plain Announcement (No CTA / No Brand / No Earn)"
              : styleInfo.postStyle === "branded"
                ? `Branded Platform Ad${styleInfo.brandName ? ` (${styleInfo.brandName})` : ""} • No Earn`
                : styleInfo.isAdminPost
                  ? "Admin Direct Post (Free)"
                  : "Standard Paid Campaign"}
          </span>
        </div>
        <div><strong>Frequency Cap:</strong> <span className={styles.textForeground}>{ad.user_frequency_cap || 1} view(s)/user</span></div>
        <div><strong>Target Views:</strong> <span className={styles.textForeground}>{targetImpressions > 0 ? targetImpressions.toLocaleString() : "∞"}</span></div>
        <div><strong>Seen / Delivered:</strong> <span className={styles.textForeground}>{seenCount.toLocaleString()}</span></div>
        <div>
          <strong>CTA Clicks / CTR:</strong>{" "}
          <span className={styles.textForeground}>
            {totalClicks.toLocaleString()} ({ctr.toFixed(2)}%)
          </span>
        </div>
        {pollSummary && (
          <div>
            <strong>Poll Votes (`clicks_poll`):</strong>{" "}
            <span className={styles.textForeground}>
              {pollSummary.totalVotes.toLocaleString()} total votes ({Math.max(0, Number(ad.clicks_poll || 0)).toLocaleString()} poll clicks)
            </span>
          </div>
        )}
        {clickBreakdown.length > 0 && (
          <div>
            <strong>Click Channels:</strong>{" "}
            <span className={styles.textForeground}>
              {clickBreakdown.map((c) => `${c.label}: ${c.count.toLocaleString()}`).join(" • ")}
            </span>
          </div>
        )}
        <div>
          <strong>Fraud Intercepted:</strong>{" "}
          <span style={{ color: fraudIntercepted > 0 ? "#10b981" : undefined }} className={styles.textForeground}>
            {fraudIntercepted.toLocaleString()} blocked
          </span>
        </div>
        <div><strong>Campaign Duration:</strong> <span className={styles.textForeground}>{ad.campaign_days || 5} Days</span></div>
        <div><strong>Cost/Impression:</strong> <span className={styles.textForeground}>{styleInfo.isAdminPost ? "₦0 (Free Admin)" : formatCurrency(ad.cost_per_impression || ad.impression || 0)}</span></div>
        <div>
          <strong>Total Spend / Budget:</strong>{" "}
          <span className={styles.textForeground}>
            {styleInfo.isAdminPost ? "₦0 (Free Direct Post)" : formatCurrency(totalSpend)}
            {!styleInfo.isAdminPost && effectiveCpc !== null ? ` (CPC: ${formatCurrency(effectiveCpc)})` : ""}
          </span>
        </div>
        <div><strong>Gained Mutuals:</strong> <span className={styles.textForeground}>{(ad.mutual_adds_count ?? 0).toLocaleString()}</span></div>
        <div><strong>Display Mutual+:</strong> <span style={{ color: ad.display_mutual_button ? "#10b981" : "#ef4444" }}>{ad.display_mutual_button ? "Enabled" : "Disabled"}</span></div>
        <div><strong>Target Gender:</strong> <span className={styles.textForeground}>{ad.gender || "Both"}</span></div>
      </div>

      <div className={styles.adminCls_37}>
        <div><strong>Targeting Age:</strong> <span className={styles.textForeground}>{ad.age_range ? `${ad.age_range[0]} - ${ad.age_range[1]} years` : "18 - 65 years"}</span></div>
        <div><strong>Targeting Geo:</strong> <span className={styles.textForeground}>{[ad.province, ad.state, ad.country].filter(Boolean).join(", ") || "Global"}</span></div>
        <div><strong>Targeting Employment:</strong> <span className={styles.textForeground}>{formatList(ad.employment_status)}</span></div>
        <div><strong>Targeting Industries:</strong> <span className={styles.textForeground}>{formatList(ad.industry)}</span></div>
        <div><strong>Targeting Interests:</strong> <span className={styles.textForeground}>{formatList(ad.interest)}</span></div>
        <div><strong>Targeting Lifestyle:</strong> <span className={styles.textForeground}>{formatList(ad.lifestyle)}</span></div>
        <div><strong>Targeting Behavior:</strong> <span className={styles.textForeground}>{formatList(ad.behavior)}</span></div>
        <div><strong>Targeting Personality:</strong> <span className={styles.textForeground}>{formatList(ad.personality)}</span></div>
        {ad.mutual_targets && ad.mutual_targets.length > 0 && (
          <div><strong>Mutual Targets:</strong> <span className={styles.textForeground}>{ad.mutual_targets.join(", ")}</span></div>
        )}
      </div>
    </div>
  );
}

export interface AdminAdCardProps {
  ad: any;
  isQueue?: boolean;
  campaignActionLoading: string | null;
  handleApproveAd: (ad: any) => void;
  handleRejectAd: (ad: any) => void;
  handleDeleteAd: (ad: any) => void;
  handleTogglePauseAd: (ad: any) => void;
  handleDeactivateAd: (ad: any) => void;
  setEditAdData: (ad: any) => void;
  onInspectAdDetails?: (ad: any) => void;
}

export const AdminAdCard = React.memo(function AdminAdCard({
  ad,
  isQueue = false,
  campaignActionLoading,
  handleApproveAd,
  handleRejectAd,
  handleDeleteAd,
  handleTogglePauseAd,
  handleDeactivateAd,
  setEditAdData,
  onInspectAdDetails,
}: AdminAdCardProps) {
  const seenCount = getAdSeenCount(ad);
  const targetImpressions = getAdTargetImpressions(ad);
  const totalClicks = getAdTotalClicks(ad);
  const ctr = getAdCtr(ad);
  const fraudIntercepted = getAdFraudIntercepted(ad);
  const styleInfo = getAdPostStyleLabel(ad);
  const pollSummary = getAdPollSummary(ad);
  const deliveryPercent =
    targetImpressions > 0 ? Math.min(100, Math.round((seenCount / targetImpressions) * 100)) : 0;
  const isCompleted = !!ad.completed_at || (targetImpressions > 0 && seenCount >= targetImpressions);

  const isApproved = (ad.admin_statement || "").toUpperCase().startsWith("APPROVED:") || ad.status === "approved";
  const isRejected = (ad.admin_statement || "").toUpperCase().startsWith("REJECTED:");
  const scheduleInfo = formatCampaignSchedule(ad.created_at, ad.campaign_days, false);

  const mediaUrls = ad.ad_media ? String(ad.ad_media).split(",").map((u: string) => u.trim()).filter(Boolean) : [];
  const hasMedia = mediaUrls.length > 0;
  const isVideo = ad.ad_media_type === "video" || (hasMedia && /\.(mp4|webm)$/i.test(mediaUrls[0]));

  return (
    <div
      className={styles.card}
      style={{
        display: "flex",
        flexDirection: "row",
        flexWrap: "wrap",
        gap: "1.25rem",
        padding: "1.25rem",
        borderRadius: "14px",
        backgroundColor: "var(--card-bg)",
        border: "1px solid var(--card-border)",
        opacity: ad.is_paused ? 0.82 : 1,
        marginBottom: "1.25rem",
      }}
    >
      <div className={styles.adminCls_5}>
        <AdminAdMediaBox adMedia={ad.ad_media} adMediaType={ad.ad_media_type} />
      </div>

      <div className={styles.adminCls_6}>
        <div className={styles.adminCls_7}>
          <span className={styles.adminCls_8}>
            {hasMedia ? (isVideo ? <Video size={13} /> : <ImageIcon size={13} />) : <Megaphone size={13} />}
            {hasMedia ? (isVideo ? "Video Ad" : "Image Ad") : "Text Only Ad"}
          </span>

          {isQueue ? (
            isApproved ? (
              <span className={styles.badgeApprovedPending}>
                <Clock size={13} /> Approved • Pending Payment
              </span>
            ) : isRejected ? (
              <span className={styles.badgeRejected}>
                <AlertCircle size={13} /> Rejected
              </span>
            ) : (
              <span className={styles.adminCls_9}>
                <Clock size={13} /> Status: Pending review
              </span>
            )
          ) : isCompleted ? (
            <span className={styles.badgeCompleted}>
              {styleInfo.isAdminPost ? "Admin Free • Completed" : "Approved • Paid • Completed"}
            </span>
          ) : ad.is_paused ? (
            <span className={styles.badgePaused}>
              {styleInfo.isAdminPost ? "Admin Free • Paused" : "Approved • Paid • Paused"}
            </span>
          ) : (
            <span className={styles.badgeLiveDelivering}>
              {styleInfo.isAdminPost
                ? "Admin Free • Live • Delivering"
                : "Approved • Paid & Live • Delivering"}
            </span>
          )}

          <span className={styles.adminCls_13}>{ad.ad_type}</span>

          {styleInfo.badgeLabel && (
            <span className={styles.adminDirectStyleBadge}>
              <Sparkles size={12} />
              <span>{styleInfo.badgeLabel}</span>
            </span>
          )}

          {!styleInfo.isAdminPost && (!!ad.is_bidded || Number(ad.cost_per_impression || 0) > 25) && (
            <span className={styles.adminCls_14}>
              <Zap size={13} color="#f59e0b" /> {ad.is_bidded ? "Bidded Priority" : "Boosted"} (₦{ad.cost_per_impression || ad.impression || 25}/view)
            </span>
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
              {styleInfo.brandName || "Platform Branded Ad"}
            </span>
          </div>
        )}

        <p className={styles.adminCls_15}>{ad.ad_content}</p>

        <div className={styles.adminCls_16}>
          <span>
            Publisher:{" "}
            <strong className={styles.textForeground}>
              {styleInfo.postStyle === "plain"
                ? "Plain Announcement"
                : styleInfo.brandName
                  ? styleInfo.brandName
                  : `${ad.publisher_name ? `${ad.publisher_name} (` : ""}${
                      ad.publisher_handle ||
                      ad.custom_sponsor_handle ||
                      (ad.user_email ? `@${ad.user_email.split("@")[0]}` : "@user")
                    }${ad.publisher_name ? ")" : ""}`}
            </strong>
            {ad.user_email && <span className={styles.adminCls_17}>• {ad.user_email}</span>}
          </span>
          <span>ID: <code className={styles.adminCls_18}>{ad.id}</code></span>
          <span>Created: {ad.created_at ? new Date(ad.created_at).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "N/A"}</span>
        </div>

        {!isQueue && (
          <div className={styles.scheduleBox}>
            <div className={styles.scheduleItem}>
              <span>Scheduled for:</span>
              <strong>{scheduleInfo.scheduledText}</strong>
            </div>
            <div className={styles.scheduleItem}>
              <span>Remaining:</span>
              <strong style={{ color: scheduleInfo.isEnded ? "var(--text-muted)" : "#10b981" }}>
                {scheduleInfo.remainingText}
              </strong>
            </div>
            <div className={styles.scheduleItem}>
              <span>Seen / Views:</span>
              <strong>
                {seenCount.toLocaleString()} / {targetImpressions > 0 ? targetImpressions.toLocaleString() : "∞"}
                {targetImpressions > 0 ? ` (${deliveryPercent}%)` : ""}
              </strong>
            </div>
            <div className={styles.scheduleItem}>
              <span>CTA Clicks:</span>
              <strong>
                {totalClicks.toLocaleString()} ({ctr.toFixed(2)}% CTR)
              </strong>
            </div>
            {pollSummary && (
              <div className={styles.scheduleItem}>
                <span>Poll Votes:</span>
                <strong>{pollSummary.totalVotes.toLocaleString()}</strong>
              </div>
            )}
            <div className={styles.scheduleItem}>
              <span>Fraud Shield:</span>
              <strong style={{ color: fraudIntercepted > 0 ? "#10b981" : undefined }}>
                {fraudIntercepted.toLocaleString()} blocked
              </strong>
            </div>
          </div>
        )}

        <div className={styles.adminCls_19}>
          <div className={styles.adminCls_20}>
            <span>Delivery Progress</span>
            <span>
              {targetImpressions > 0
                ? `${deliveryPercent}% (${seenCount.toLocaleString()} / ${targetImpressions.toLocaleString()} seen)`
                : `${seenCount.toLocaleString()} seen (Unlimited target)`}
            </span>
          </div>
          <div className={styles.adminCls_21}>
            <div style={{ height: "100%", backgroundColor: "#1d9bf0", width: `${deliveryPercent}%`, borderRadius: "3px" }} />
          </div>
        </div>

        <AdminPollResultsBox ad={ad} />

        {ad.admin_statement && (
          <div className={styles.adminCls_22}>
            <strong className={styles.adminCls_23}>
              <AlertTriangle size={14} /> Admin Statement / Reason:
            </strong>
            {ad.admin_statement}
          </div>
        )}

        {renderAdDetails(ad)}

        <div className={styles.adminCls_24}>
          {isQueue ? (
            <>
              {isApproved ? (
                <button
                  disabled
                  className={styles.btnApprovedDisabled}
                  title="Ad is already approved and waiting for advertiser payment"
                >
                  <CheckCircle size={14} />
                  <span>Approved • Pending Payment</span>
                </button>
              ) : (
                <button
                  onClick={() => handleApproveAd(ad)}
                  disabled={!!campaignActionLoading}
                  className={styles.btnSubmit}
                  style={{ padding: "0.45rem 1.25rem", fontSize: "0.82rem", display: "inline-flex", alignItems: "center", gap: "6px", opacity: campaignActionLoading ? 0.7 : 1 }}
                >
                  {campaignActionLoading === `approve-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                  <span>{campaignActionLoading === `approve-ad-${ad.id}` ? "Approving..." : "Approve Campaign"}</span>
                </button>
              )}
              <button
                onClick={() => handleRejectAd(ad)}
                disabled={!!campaignActionLoading}
                className={`${styles.btnAction} ${styles.btnWarning}`}
                style={{ display: "inline-flex", alignItems: "center", gap: "4px", padding: "0.45rem 1rem", fontSize: "0.82rem", opacity: campaignActionLoading ? 0.7 : 1 }}
                title="Reject ad with feedback reason for advertiser to adjust"
              >
                {campaignActionLoading === `reject-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                <span>{campaignActionLoading === `reject-ad-${ad.id}` ? "Rejecting..." : "Reject"}</span>
              </button>
              <button
                onClick={() => handleDeleteAd(ad)}
                disabled={!!campaignActionLoading}
                className={`${styles.btnAction} ${styles.btnDanger}`}
                style={{ display: "inline-flex", alignItems: "center", gap: "4px", padding: "0.45rem 1rem", fontSize: "0.82rem", opacity: campaignActionLoading ? 0.7 : 1 }}
                title="Permanently delete ad"
              >
                {campaignActionLoading === `delete-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                <Trash2 size={14} />
                <span>{campaignActionLoading === `delete-ad-${ad.id}` ? "Deleting..." : "Delete"}</span>
              </button>
            </>
          ) : (
            <>
              <button
                onClick={() => handleTogglePauseAd(ad)}
                disabled={isCompleted || !!campaignActionLoading}
                className={styles.btnAction}
                style={{ display: "inline-flex", alignItems: "center", gap: "4px", padding: "0.45rem 0.85rem", fontSize: "0.82rem", opacity: isCompleted || campaignActionLoading ? 0.7 : 1 }}
              >
                {campaignActionLoading === `pause-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                {ad.is_paused ? <Play size={14} /> : <Pause size={14} />}
                <span>{campaignActionLoading === `pause-ad-${ad.id}` ? "Updating..." : ad.is_paused ? "Resume" : "Pause"}</span>
              </button>

              <button
                onClick={() => handleDeactivateAd(ad)}
                disabled={isCompleted || !!campaignActionLoading}
                className={`${styles.btnAction} ${styles.btnDanger}`}
                style={{ display: "inline-flex", alignItems: "center", gap: "4px", padding: "0.45rem 0.85rem", fontSize: "0.82rem", backgroundColor: "rgba(239, 68, 68, 0.12)", color: "#ef4444", borderColor: "rgba(239, 68, 68, 0.3)", opacity: isCompleted || campaignActionLoading ? 0.7 : 1 }}
                title="Deactivate campaign and set statement for advertiser"
              >
                {campaignActionLoading === `deactivate-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                <AlertCircle size={14} />
                <span>{campaignActionLoading === `deactivate-ad-${ad.id}` ? "Deactivating..." : "Deactivate Ad"}</span>
              </button>

              {onInspectAdDetails && (
                <button onClick={() => onInspectAdDetails(ad)} disabled={!!campaignActionLoading} className={`${styles.btnAction} ${styles.adminCls_25}`} title="View full campaign analytics & audience">
                  <Eye size={14} />
                  <span>Details & Audience</span>
                </button>
              )}

              <button onClick={() => setEditAdData(ad)} disabled={!!campaignActionLoading} className={`${styles.btnAction} ${styles.adminCls_25}`} title="Edit campaign settings">
                <Edit3 size={14} />
                <span>Edit</span>
              </button>

              <button
                onClick={() => handleDeleteAd(ad)}
                disabled={!!campaignActionLoading}
                className={`${styles.btnAction} ${styles.btnDanger}`}
                style={{ display: "inline-flex", alignItems: "center", gap: "4px", padding: "0.45rem 0.85rem", fontSize: "0.82rem", opacity: campaignActionLoading ? 0.7 : 1 }}
                title="Permanently delete campaign"
              >
                {campaignActionLoading === `delete-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                <Trash2 size={14} />
                <span>{campaignActionLoading === `delete-ad-${ad.id}` ? "Deleting..." : "Delete"}</span>
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
