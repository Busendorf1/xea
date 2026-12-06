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
import styles from "./adminStyles";
import campaignStyles from "./AdminCampaignsExtras.module.css";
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
        <div>
          <strong>Detailed Click Type Breakdown:</strong>{" "}
          <span className={styles.textForeground}>
            {clickBreakdown.length > 0
              ? clickBreakdown.map((c) => `${c.label}: ${c.count.toLocaleString()}`).join(" • ")
              : "0 recorded clicks"}
          </span>
        </div>
        <div>
          <strong>Fraud Intercepted:</strong>{" "}
          <span className={`${styles.textForeground} ${fraudIntercepted > 0 ? campaignStyles.statusPositive : ""}`}>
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
        <div><strong>Display Mutual+:</strong> <span className={ad.display_mutual_button ? campaignStyles.statusPositive : campaignStyles.statusNegative}>{ad.display_mutual_button ? "Enabled" : "Disabled"}</span></div>
        <div><strong>Allow Bookmarks:</strong> <span className={ad.allow_bookmark !== false ? campaignStyles.statusPositive : campaignStyles.statusNegative}>{ad.allow_bookmark !== false ? "Enabled" : "Disabled"}</span></div>
        <div>
          <strong>Bookmarked:</strong>{" "}
          <span className={styles.textForeground}>
            {ad.allow_bookmark === false ? "Disabled" : Math.max(0, Number(ad.bookmark_count ?? 0)).toLocaleString()}
          </span>{" "}
          <span className={campaignStyles.helperCaption}>
            (users that saved to take action later)
          </span>
        </div>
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
      className={`${styles.card} ${campaignStyles.adCardLayout} ${ad.is_paused ? campaignStyles.adCardPaused : ""}`}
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
              <strong className={scheduleInfo.isEnded ? campaignStyles.statusMuted : campaignStyles.statusPositive}>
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
              <strong className={fraudIntercepted > 0 ? campaignStyles.statusPositive : undefined}>
                {fraudIntercepted.toLocaleString()} blocked
              </strong>
            </div>
            <div className={styles.scheduleItem} title="users that saved to take action later">
              <span>Bookmarked:</span>
              <strong>
                {ad.allow_bookmark === false
                  ? "Off"
                  : Math.max(0, Number(ad.bookmark_count ?? 0)).toLocaleString()}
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
            <svg
              className={campaignStyles.progressBarSvg}
              viewBox="0 0 100 6"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <rect
                x="0"
                y="0"
                width={deliveryPercent}
                height="6"
                rx="3"
                ry="3"
                className={campaignStyles.progressBarFill}
              />
            </svg>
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
                  className={`${styles.btnSubmit} ${campaignStyles.adApproveBtn} ${campaignActionLoading ? campaignStyles.btnBusyOpacity : ""}`}
                >
                  {campaignActionLoading === `approve-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                  <span>{campaignActionLoading === `approve-ad-${ad.id}` ? "Approving..." : "Approve Campaign"}</span>
                </button>
              )}
              <button
                onClick={() => handleRejectAd(ad)}
                disabled={!!campaignActionLoading}
                className={`${styles.btnAction} ${styles.btnWarning} ${campaignStyles.adQueueActionBtn} ${campaignActionLoading ? campaignStyles.btnBusyOpacity : ""}`}
                title="Reject ad with feedback reason for advertiser to adjust"
              >
                {campaignActionLoading === `reject-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                <span>{campaignActionLoading === `reject-ad-${ad.id}` ? "Rejecting..." : "Reject"}</span>
              </button>
              <button
                onClick={() => handleDeleteAd(ad)}
                disabled={!!campaignActionLoading}
                className={`${styles.btnAction} ${styles.btnDanger} ${campaignStyles.adQueueActionBtn} ${campaignActionLoading ? campaignStyles.btnBusyOpacity : ""}`}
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
                className={`${styles.btnAction} ${campaignStyles.adActiveActionBtn} ${isCompleted || campaignActionLoading ? campaignStyles.btnBusyOpacity : ""}`}
              >
                {campaignActionLoading === `pause-ad-${ad.id}` && <span className={styles.btnSpinner} />}
                {ad.is_paused ? <Play size={14} /> : <Pause size={14} />}
                <span>{campaignActionLoading === `pause-ad-${ad.id}` ? "Updating..." : ad.is_paused ? "Resume" : "Pause"}</span>
              </button>

              <button
                onClick={() => handleDeactivateAd(ad)}
                disabled={isCompleted || !!campaignActionLoading}
                className={`${styles.btnAction} ${styles.btnDanger} ${campaignStyles.adActiveActionBtn} ${campaignStyles.adDeactivateBtn} ${isCompleted || campaignActionLoading ? campaignStyles.btnBusyOpacity : ""}`}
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
                className={`${styles.btnAction} ${styles.btnDanger} ${campaignStyles.adActiveActionBtn} ${campaignActionLoading ? campaignStyles.btnBusyOpacity : ""}`}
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
