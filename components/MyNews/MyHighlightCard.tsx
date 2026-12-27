"use client";

import React from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Trash2,
  Video,
  Image as ImageIcon,
  Clock,
  Info,
  Globe,
  Tag,
  Calendar,
  SlidersHorizontal,
  CheckCircle2,
  AlertTriangle,
  ChevronUp,
  FileText,
  Pencil,
  Pause,
  Play,
} from "lucide-react";
import { formatCurrency, getCanonicalHighlightFloorRateNgn } from "@/lib/utils/currency";
import {
  clampDailyRetargetCap,
  computeFeedRetargetDailyCost,
  normalizeHighlightType,
} from "@/lib/highlights/highlightLifecycle";
import { HighlightItem, getHighlightScheduleInfo } from "./types";
import Button from "@/components/ui/Button";
import MultimediaCarousel from "../MyAds/MultimediaCarousel";
import AiContentTag from "@/components/ui/AiContentTag";
import { useI18n } from "@/lib/i18n/I18nProvider";
import cardStyles from "../MyAds/MyAdCard.module.css";
import footerStyles from "../MyAds/MyAdCardFooter.module.css";
import specsStyles from "../MyAds/CampaignSpecsDrawer.module.css";

const styles = { ...cardStyles, ...footerStyles, ...specsStyles };

interface MyHighlightCardProps {
  item: HighlightItem;
  status: "review" | "active";
  userCountry?: string | null;
  isSpecsOpen: boolean;
  onToggleSpecs: () => void;
  onTogglePause: (item: HighlightItem) => void;
  onEdit: (id: string) => void;
  onExportCsv: (item: HighlightItem) => void;
  actionLoading: boolean;
  onOpenBooster?: (item: HighlightItem) => void;
  onPublish?: (item: HighlightItem) => void;
  onDelete?: (id: string) => void;
  timeNow: number;
}

function formatTimestamp(timestamp: string | null | undefined): string {
  if (!timestamp) return "Unknown time";
  const created = new Date(timestamp);
  if (isNaN(created.getTime())) return "Invalid date";

  return created.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function getAdminCustomNote(stmt: string | null | undefined): string | null {
  if (!stmt) return null;
  const trimmed = stmt.trim();
  if (
    trimmed.startsWith("APPROVED:") ||
    trimmed.startsWith("REJECTED:") ||
    trimmed.startsWith("STATUS:") ||
    trimmed.startsWith("Status: Pending review") ||
    trimmed === "pending_review"
  ) {
    return null;
  }
  return trimmed;
}

function MyHighlightCard({
  item,
  status,
  userCountry,
  isSpecsOpen,
  onToggleSpecs,
  onTogglePause,
  onEdit,
  onExportCsv,
  actionLoading,
  onOpenBooster,
  onPublish,
  onDelete,
  timeNow,
}: MyHighlightCardProps) {
  const { t } = useI18n();
  const rawMediaUrl = item.image_url || "";
  const isVideoMedia = /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(rawMediaUrl);
  const boostedAmount = Number((item as any).boosted_amount || 0);
  const boostedAt = (item as any).boosted_at as string | undefined;
  const isBoosted = Boolean((item as any).is_boosted || boostedAmount > 0 || boostedAt);
  const hlType = normalizeHighlightType((item as any).highlight_type);
  const dailyRetargetCap = hlType === "feed" ? clampDailyRetargetCap((item as any).daily_retarget_cap) : 1;
  const pricingCountry = userCountry || null;
  const floorRateNgn = getCanonicalHighlightFloorRateNgn(pricingCountry, hlType);
  const tierFloorNgn =
    hlType === "feed" ? computeFeedRetargetDailyCost(dailyRetargetCap, floorRateNgn) : floorRateNgn;
  const isBidded = isBoosted || !!item.is_bidded || Number(item.bid_price || 0) > tierFloorNgn;
  const dailyRate = item.is_admin_post
    ? 0
    : isBidded
    ? Math.max(tierFloorNgn, Number(item.bid_price || 0))
    : tierFloorNgn;
  const scheduleInfo = getHighlightScheduleInfo(item, timeNow);
  const explicitTotalSpend = Number((item as any).total_spend);
  const rawBaseCost = Number((item as any).total_cost);
  const hasStoredBase =
    (item as any).total_cost !== undefined &&
    (item as any).total_cost !== null &&
    Number.isFinite(rawBaseCost);
  const totalCost = item.is_admin_post
    ? 0
    : Number.isFinite(explicitTotalSpend) && explicitTotalSpend > 0
    ? Number(explicitTotalSpend.toFixed(2))
    : (hasStoredBase && rawBaseCost > 0) || boostedAmount > 0
    ? Number((Math.max(0, hasStoredBase ? rawBaseCost : 0) + Math.max(0, boostedAmount)).toFixed(2))
    : dailyRate * scheduleInfo.scheduledDays;
  const impressionCount = Math.max(0, Number(item.impression_count ?? 0), Number(item.views ?? 0));

  const geoText =
    [item.province, item.state, item.country].filter(Boolean).join(" • ") ||
    (item.country ? item.country : "Global");

  const isExpired = status === "active" && scheduleInfo.isExpired;
  const isDeliveringLive = status === "active" && !item.is_paused && !isExpired;

  // Moderation & Approval State
  const isApproved = !!(item.admin_statement && item.admin_statement.startsWith("APPROVED:"));
  const isRejected = !!(item.admin_statement && item.admin_statement.startsWith("REJECTED:"));
  const rejectionFeedback = isRejected ? item.admin_statement?.replace("REJECTED:", "").trim() : null;
  const adminCustomNote = getAdminCustomNote(item.admin_statement);

  let approvedCountdownText: string | null = null;
  let isApprovedExpired = false;

  if (isApproved && item.admin_statement) {
    const approvedTimestamp = item.admin_statement.replace("APPROVED:", "").trim();
    const approvedDate = new Date(approvedTimestamp);
    if (!isNaN(approvedDate.getTime())) {
      const expiresAt = approvedDate.getTime() + 72 * 60 * 60 * 1000;
      const diffMs = expiresAt - timeNow;
      if (diffMs <= 0) {
        isApprovedExpired = true;
        approvedCountdownText = "Expired";
      } else {
        const d = Math.floor(diffMs / (24 * 60 * 60 * 1000));
        const h = Math.floor((diffMs % (24 * 60 * 60 * 1000)) / (60 * 60 * 1000));
        const m = Math.floor((diffMs % (60 * 60 * 1000)) / (60 * 1000));
        approvedCountdownText = `${d > 0 ? `${d}d ` : ""}${h}h ${m}m remaining`;
      }
    }
  }

  return (
    <motion.div
      key={item.id}
      initial={false}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18 }}
      className={styles.card}
    >
      {/* Main Horizontal Row Body */}
      <div className={styles.rowBody}>
        {/* Cover Image / Video Thumbnail Column */}
        <div className={styles.mediaCol}>
          <MultimediaCarousel
            rawMedia={rawMediaUrl || "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=800&auto=format&fit=crop&q=60"}
            adMediaType={isVideoMedia ? "video" : "image"}
          />
        </div>

        {/* Main Content & Schedule Column */}
        <div className={styles.mainInfoCol}>
          {/* Top Badges Strip */}
          <div className={styles.tagsRow}>
            <span className={`${styles.tagPill} ${styles.tagPillMediaType}`}>
              {item.highlight_type === "feed"
                ? isVideoMedia
                  ? "Feed Video Highlight"
                  : "Feed Highlight"
                : isVideoMedia
                ? "Flash Video Highlight"
                : "Flash Highlights"}
            </span>

            {/* The single status badge */}
            {status === "active" ? (
              item.is_paused ? (
                <span className={`${styles.tagPill} ${styles.tagPillReview}`}>
                  {t("myads.paused", "Paused")}
                </span>
              ) : isExpired ? (
                <span className={`${styles.tagPill} ${styles.tagPillReview}`}>
                  Ended
                </span>
              ) : (
                <span className={`${styles.tagPill} ${styles.tagPillActive}`}>
                  <span className={styles.liveDot} /> Live
                </span>
              )
            ) : isApproved ? (
              <span className={`${styles.tagPill} ${styles.tagPillApproved}`}>
                {t("myads.approved", "Approved")}{approvedCountdownText ? ` • ${approvedCountdownText}` : ""}
              </span>
            ) : isRejected ? (
              <span className={`${styles.tagPill} ${styles.tagPillRejected}`}>
                Rejected
              </span>
            ) : (
              <span className={`${styles.tagPill} ${styles.tagPillReview}`}>
                {t("myads.pendingReview", "Pending review")}
              </span>
            )}

            {isBidded && (
              <span
                className={`${styles.tagPill} ${styles.tagPillBidded}`}
                title="Priority Spotlight Auction: Contests for the #1 top carousel slot."
              >
                {isBoosted ? (
                  <>
                    Boosted •{" "}
                    {formatCurrency(boostedAmount > 0 ? boostedAmount : dailyRate, pricingCountry, { convertFromNgn: true })}
                    {boostedAt ? ` • ${formatTimestamp(boostedAt)}` : ""}
                  </>
                ) : (
                  <>Spotlight Bid • {formatCurrency(dailyRate, pricingCountry, { convertFromNgn: true })}/day</>
                )}
              </span>
            )}

            {item.is_ai_content && (
              <AiContentTag />
            )}
          </div>

          {/* Highlight Title & Story Copy */}
          <h4 className={styles.highlightTitle}>
            {item.title}
          </h4>
          <p className={`${styles.adDescription} ${styles.adDescriptionMuted}`}>
            {item.content}
          </p>

          {/* Single Rejection Reason Banner */}
          {isRejected && rejectionFeedback && (
            <div className={styles.statusReasonBanner}>
              <AlertTriangle size={15} color="#ef4444" className={styles.statusReasonIcon} />
              <div>
                <strong className={styles.statusReasonLabel}>Reason: </strong>
                <span className={styles.statusReasonText}>{rejectionFeedback}</span>
              </div>
            </div>
          )}

          {/* Single Admin Custom Note Banner (if any manual note was given) */}
          {adminCustomNote && (
            <div className={styles.statusReasonBanner}>
              <Info size={15} color="var(--primary)" className={styles.statusReasonIcon} />
              <div>
                <strong className={styles.statusReasonLabel}>Admin Note: </strong>
                <span className={styles.statusReasonText}>{adminCustomNote}</span>
              </div>
            </div>
          )}

          {/* Compact Targeting Summary Strip */}
          <div className={styles.targetTagsRow}>
            <span className={`${styles.tagPill} ${styles.tagPillIcon} ${styles.tagPillTransparent}`}>
              <Tag size={12} /> {item.interest || "General"}
            </span>
            <span className={`${styles.tagPill} ${styles.tagPillIcon}`}>
              <Globe size={12} /> {geoText}
            </span>
            <span className={`${styles.tagPill} ${styles.tagPillIcon}`}>
              <Calendar size={12} />{" "}
              {status === "active" && !isExpired
                ? scheduleInfo.remainingText
                : `${scheduleInfo.scheduledDays} ${scheduleInfo.scheduledDays === 1 ? "day" : "days"}`}
            </span>
            <span className={`${styles.tagPill} ${styles.tagPillIcon}`}>
              {isBidded ? "25–30m Hold / Viewer" : "10m Hold / Viewer"}
            </span>
            <button
              type="button"
              onClick={onToggleSpecs}
              className={`${styles.tagPill} ${styles.tagPillInteractive}`}
              title="Click to inspect highlight budget & targeting specs"
            >
              <SlidersHorizontal size={12} /> Inspect Specs
            </button>
          </div>

          {/* Live Spotlight Window Progress */}
          <div className={styles.deliveryProgressWrapper}>
            <div className={styles.deliveryProgressRow}>
              <span className={styles.deliveryLabel}>
                {status === "review"
                  ? `Campaign Window • ${scheduleInfo.scheduledDays}d Schedule`
                  : `Spotlight Window • ${scheduleInfo.elapsedPercent}% elapsed`}
              </span>
              <span className={styles.deliveryCountText}>
                {status === "review"
                  ? `${scheduleInfo.scheduledDays}d window starts on live publish`
                  : `${scheduleInfo.remainingText}${scheduleInfo.expiresAtLabel ? ` • Expires ${scheduleInfo.expiresAtLabel}` : ""}`}
              </span>
            </div>
            <div className={styles.deliveryProgressTrack}>
              <motion.div
                className={styles.deliveryProgressFill}
                initial={false}
                animate={{ width: status === "review" ? "100%" : `${scheduleInfo.elapsedPercent}%` }}
                transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
              />
            </div>
          </div>
        </div>

        {/* Key Metrics Bento Panel */}
        <div className={styles.metricsCol}>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Views Delivered</span>
            <span className={styles.metricVal}>{impressionCount.toLocaleString()}</span>
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Audience Category</span>
            <span className={styles.metricVal}>{item.interest || "General"}</span>
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Viewer Retention</span>
            <span className={styles.metricVal}>{isBidded ? "25–30m Hold" : "10m Hold"}</span>
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>Daily Rate</span>
            <span className={styles.metricVal}>
              {formatCurrency(dailyRate, pricingCountry, { convertFromNgn: true })}
              <span className={styles.metricSubVal}>/d</span>
            </span>
          </div>
          <div className={styles.metricCell}>
            <span className={styles.metricTitle}>{status === "active" && !isExpired ? "Time Remaining" : "Duration"}</span>
            <span className={styles.metricVal}>
              {status === "active" && !isExpired ? scheduleInfo.remainingText : `${scheduleInfo.scheduledDays} Day(s)`}
            </span>
          </div>
        </div>
      </div>

      {/* Action Row Footer */}
      <div className={styles.rowFooter}>
        <div className={`${styles.footerLeftGroup} ${styles.footerLeftGroupInner}`}>
          <span className={styles.postedTime}>
            {status === "review"
              ? `Submitted ${formatTimestamp(item.created_at)}`
              : `Posted ${formatTimestamp(item.created_at)}`}
          </span>
        </div>

        <div className={styles.footerRightGroup}>
          <button type="button" className={styles.toggleSpecsBtn} onClick={onToggleSpecs}>
            {isSpecsOpen ? (
              <span className={styles.specsBtnInner}>
                <ChevronUp size={13} /> {t("myads.hideSpecs", "Hide Specs")}
              </span>
            ) : (
              <span className={styles.specsBtnInner}>
                <SlidersHorizontal size={13} /> {t("myads.specs", "Specs & Budget")}
              </span>
            )}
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
                  onClick={() => onPublish && onPublish(item)}
                  title={item.is_admin_post || totalCost <= 0 ? "Publish highlight live" : "Make payment and publish highlight live"}
                >
                  {item.is_admin_post || totalCost <= 0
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
                    onEdit(item.id);
                  }}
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
                    onEdit(item.id);
                  }}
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
                onClick={() => onDelete?.(item.id)}
                className={`${styles.cancelBtn} ${styles.cancelBtnStyling}`}
                title="Delete highlight draft"
              >
                {t("myads.delete", "Delete")}
              </Button>
            </>
          )}

          {status === "active" && !isExpired && (
            <>
              <Button
                type="button"
                variant={item.is_paused ? "primary" : "secondary"}
                size="sm"
                loading={actionLoading}
                disabled={actionLoading}
                onClick={() => onTogglePause(item)}
                className={item.is_paused ? styles.resumeBtn : styles.pauseBtn}
              >
                {item.is_paused ? t("myads.resume", "Resume") : t("myads.pause", "Pause")}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                disabled={actionLoading || !!item.is_paused}
                onClick={() => onOpenBooster?.(item)}
                className={styles.boostBtn}
                title={item.is_paused ? "Resume highlight to boost" : "Boost highlight priority bid and duration"}
              >
                {t("myads.boost", "Boost")}
              </Button>
            </>
          )}

          <a
            href="/logged-in"
            className={`${styles.shareAdBtn} ${styles.editAdBtn}`}
            onClick={(e) => {
              e.preventDefault();
              if (!actionLoading) onEdit(item.id);
            }}
          >
            <Pencil size={12} /> {t("myads.edit", "Edit")}
          </a>

          <button
            type="button"
            onClick={() => onExportCsv(item)}
            className={styles.shareAdBtn}
            title="Download Highlight CSV Report"
          >
            CSV
          </button>
        </div>
      </div>

      {/* Expandable Full Highlight Specs & Budget Drawer */}
      <AnimatePresence>
        {isSpecsOpen && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
            className={styles.specsDrawer}
          >
            <div className={styles.specsHeading}>
              <span className={styles.specsHeadingInner}>
                <SlidersHorizontal size={15} color="#1d9bf0" /> Highlight Specifications &amp; Budget Breakdown
              </span>
            </div>

            <div className={styles.specsGrid}>
              <div className={styles.specItem}>
                <span className={styles.specLabel}>Highlight ID</span>
                <span className={styles.specVal}>#{item.id.slice(0, 8)}</span>
              </div>

              <div className={styles.specItem}>
                <span className={styles.specLabel}>Moderation &amp; Delivery Status</span>
                <span className={styles.specVal}>
                  {status === "review"
                    ? "Pending Moderation Review"
                    : item.is_paused
                    ? "Approved (Currently Paused)"
                    : isDeliveringLive
                    ? "Approved & Actively Delivering"
                    : "Approved (Window Completed)"}
                </span>
              </div>

              <div className={styles.specItem}>
                <span className={styles.specLabel}>Total Highlight Budget</span>
                <span className={styles.specVal}>{formatCurrency(totalCost, pricingCountry, { convertFromNgn: true })}</span>
              </div>

              <div className={styles.specItem}>
                <span className={styles.specLabel}>Daily Rate</span>
                <span className={styles.specVal}>{formatCurrency(dailyRate, pricingCountry, { convertFromNgn: true })} / day</span>
              </div>

              <div className={styles.specItem}>
                <span className={styles.specLabel}>Placement Tier</span>
                <span className={styles.specVal}>
                  {hlType === "feed"
                    ? `Feed + Tray (${dailyRetargetCap}x/day retarget)`
                    : "Flash Highlights Tray"}
                  {isBidded ? " • Priority Bid" : ""}
                </span>
              </div>

              <div className={styles.specItem}>
                <span className={styles.specLabel}>Target Interest Category</span>
                <span className={styles.specVal}>{item.interest || "General"}</span>
              </div>

              <div className={styles.specItem}>
                <span className={styles.specLabel}>Target Location</span>
                <span className={styles.specVal}>{geoText}</span>
              </div>

              <div className={styles.specItem}>
                <span className={styles.specLabel}>Carousel Hold Guarantee</span>
                <span className={styles.specVal}>
                  {isBidded ? "25–30 mins per viewer" : "10 mins per viewer"}
                </span>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
}

export default React.memo(MyHighlightCard);
