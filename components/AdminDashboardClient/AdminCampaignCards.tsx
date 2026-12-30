"use client";

import React from "react";
import { Video, Image as ImageIcon, Megaphone, Clock, AlertCircle, Zap, AlertTriangle, CheckCircle, Trash2, Play, Pause, Edit3, Eye } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "./adminStyles";
import campaignStyles from "./AdminCampaignsExtras.module.css";
import { AdminAdMediaBox } from "./AdminDashboardModals";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import { parseMediaUrls } from "@/lib/utils/parsers";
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
        {!styleInfo.isAdminPost && Number(ad.impressions || 0) > 0 && Number(ad.cost_per_impression || 0) > 0 && (
          <div>
            <strong>Delivery Controls:</strong>{" "}
            <span className={styles.textForeground}>
              Ext {Math.max(0, Math.min(30, Number(ad.extension_days_used || 0)))}/30d • New Sign-ups:{" "}
              {ad.allow_new_signups ? "On" : "Off"} • Smart Broadening:{" "}
              {ad.allow_smart_broadening === false ? "Off" : "On"} • Stage{" "}
              {Math.max(0, Math.min(2, Number(ad.broadening_stage || 0)))}
            </span>
          </div>
        )}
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
        <div>
          <strong>Pinned Bookmarks:</strong>{" "}
          <span className={styles.textForeground}>
            {ad.allow_bookmark === false ? "Disabled" : Math.max(0, Number(ad.pin_count ?? 0)).toLocaleString()}
          </span>{" "}
          <span className={campaignStyles.helperCaption}>
            (users who pinned this ad to the top)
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
  onOpenDeliveryControl?: (ad: any) => void;
  isSelected?: boolean;
  onToggleSelect?: (adId: string) => void;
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
  onOpenDeliveryControl,
  isSelected = false,
  onToggleSelect,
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

  const mediaUrls = parseMediaUrls(ad.ad_media);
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
          {!isQueue &&
            onToggleSelect &&
            !isCompleted &&
            !styleInfo.isAdminPost &&
            Number(ad.cost_per_impression || 0) > 0 &&
            Number(ad.impressions || 0) > 0 && (
              <label
                className={`${campaignStyles.adSelectCheckboxLabel} ${isSelected ? campaignStyles.adSelectCheckboxLabelActive : ""}`}
              >
                <input
                  type="checkbox"
                  checked={isSelected}
                  onChange={() => onToggleSelect(String(ad.id))}
                  aria-label={`Select campaign ${ad.product_name?.trim() || String(ad.id).slice(0, 8)} for bulk action`}
                  className={campaignStyles.adSelectCheckboxInput}
                />
                <span>Select</span>
              </label>
            )}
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
              {styleInfo.isAdminPost
                ? "Admin Free • Paused"
                : ad.is_rollover
                  ? "Approved • Paid • Paused (Overdue)"
                  : "Approved • Paid • Paused"}
            </span>
          ) : ad.is_rollover && !styleInfo.isAdminPost ? (
            <span className={styles.badgeApprovedPending}>
              <Clock size={13} /> Approved • Paid • Rollover (Stage 2)
            </span>
          ) : (
            <span className={styles.badgeLiveDelivering}>
              {styleInfo.isAdminPost
                ? "Admin Free • Live • Delivering"
                : Number(ad.broadening_stage || 0) === 1
                  ? "Approved • Paid • Live (Stage 1)"
                  : "Approved • Paid & Live • Delivering"}
            </span>
          )}

          <span className={styles.adminCls_13}>{ad.ad_type}</span>

          {styleInfo.badgeLabel && (
            <span className={styles.adminDirectStyleBadge}>
              
              <span>{styleInfo.badgeLabel}</span>
            </span>
          )}

          {!styleInfo.isAdminPost && (!!ad.is_bidded || Number(ad.cost_per_impression || 0) > 35) && (
            <span className={styles.adminCls_14}>
              <Zap size={13} color="#f59e0b" /> {ad.is_bidded ? "Bidded Priority" : "Boosted"} (₦{ad.cost_per_impression || ad.impression || 35}/view)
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
            <div className={styles.scheduleItem} title="users who pinned this bookmark to the top">
              <span>Pinned:</span>
              <strong>
                {ad.allow_bookmark === false
                  ? "Off"
                  : Math.max(0, Number(ad.pin_count ?? 0)).toLocaleString()}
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
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled
                  icon={<CheckCircle size={14} />}
                  title="Ad is already approved and waiting for advertiser payment"
                >
                  Approved • Pending Payment
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={campaignActionLoading === `approve-ad-${ad.id}`}
                  disabled={!!campaignActionLoading}
                  onClick={() => handleApproveAd(ad)}
                >
                  Approve Campaign
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                loading={campaignActionLoading === `reject-ad-${ad.id}`}
                disabled={!!campaignActionLoading}
                onClick={() => handleRejectAd(ad)}
                title="Reject ad with feedback reason for advertiser to adjust"
              >
                Reject
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={campaignActionLoading === `delete-ad-${ad.id}`}
                disabled={!!campaignActionLoading}
                icon={<Trash2 size={14} />}
                onClick={() => handleDeleteAd(ad)}
                title="Permanently delete ad"
              >
                Delete
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={campaignActionLoading === `pause-ad-${ad.id}`}
                disabled={isCompleted || !!campaignActionLoading}
                icon={ad.is_paused ? <Play size={14} /> : <Pause size={14} />}
                onClick={() => handleTogglePauseAd(ad)}
              >
                {ad.is_paused ? "Resume" : "Pause"}
              </Button>

              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={campaignActionLoading === `deactivate-ad-${ad.id}`}
                disabled={isCompleted || !!campaignActionLoading}
                icon={<AlertCircle size={14} />}
                onClick={() => handleDeactivateAd(ad)}
                title="Deactivate campaign and set statement for advertiser"
              >
                Deactivate Ad
              </Button>

              {onInspectAdDetails && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!!campaignActionLoading}
                  icon={<Eye size={14} />}
                  onClick={() => onInspectAdDetails(ad)}
                  title="View full campaign analytics & audience"
                >
                  Details &amp; Audience
                </Button>
              )}

              {onOpenDeliveryControl &&
                !isCompleted &&
                !styleInfo.isAdminPost &&
                Number(ad.cost_per_impression || 0) > 0 &&
                Number(ad.impressions || 0) > 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!!campaignActionLoading}
                    icon={<Clock size={14} />}
                    onClick={() => onOpenDeliveryControl(ad)}
                    title="Extend campaign days (1–3d step, 30d max) or manage new sign-ups & smart broadening"
                  >
                    Extend / Broaden
                  </Button>
                )}

              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={!!campaignActionLoading}
                icon={<Edit3 size={14} />}
                onClick={() => setEditAdData(ad)}
                title="Edit campaign settings"
              >
                Edit
              </Button>

              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={campaignActionLoading === `delete-ad-${ad.id}`}
                disabled={!!campaignActionLoading}
                icon={<Trash2 size={14} />}
                onClick={() => handleDeleteAd(ad)}
                title="Permanently delete campaign"
              >
                Delete
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
