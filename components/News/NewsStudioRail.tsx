"use client";

import React from "react";
import Avatar from "@/components/ui/Avatar";
import VerifiedBadge from "@/components/ui/VerifiedBadge";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatCurrency } from "@/lib/utils/currency";
import {
  computeFeedRetargetDailyCost,
  getHighlightDailyFloorRateNgn,
} from "@/lib/highlights/highlightLifecycle";
import {
  resolveUserLogoUrl,
  isProfileMonetizedBadgeEligible,
  resolvePublisherDisplayName,
  resolvePublisherHandle,
  type ProfileDisplayLike,
} from "@/lib/utils/profileDisplay";
import styles from "./NewsStudioRail.module.css";

export interface NewsStudioRailProps {
  mediaPreview: string | null;
  title: string;
  content: string;
  interest: string;
  country: string;
  state: string;
  billingCountry?: string | null;
  campaignDays: number;
  highlightType: "status" | "feed";
  dailyRetargetCap: 1 | 2 | 3;
  isBiddingEnabled: boolean;
  bidPrice: number;
  isAdmin: boolean;
  customSponsorName?: string;
  customSponsorHandle?: string;
  customSponsorLogo?: string;
  userProfile?: ProfileDisplayLike | null;
  userEmail?: string | null;
  userName?: string | null;
  userImage?: string | null;
  capitalizeFirst: (txt: string) => string;
}

export default function NewsStudioRail({
  mediaPreview,
  title,
  content,
  interest,
  country,
  state,
  billingCountry,
  campaignDays,
  highlightType,
  dailyRetargetCap,
  isBiddingEnabled,
  bidPrice,
  isAdmin,
  customSponsorName,
  customSponsorHandle,
  customSponsorLogo,
  userProfile,
  userEmail,
  userName,
  userImage,
  capitalizeFirst,
}: NewsStudioRailProps) {
  const { t } = useI18n();
  const pricingCountry = billingCountry || null;
  const baseFloor = getHighlightDailyFloorRateNgn(highlightType, pricingCountry);
  const tierFloor =
    highlightType === "feed"
      ? computeFeedRetargetDailyCost(dailyRetargetCap, baseFloor)
      : baseFloor;
  const dailyRate = isBiddingEnabled ? Math.max(tierFloor, Number(bidPrice || 0)) : tierFloor;
  const safeDays = Math.max(1, Number(campaignDays) || 1);
  const totalCostNgn = dailyRate * safeDays;

  const resolvedEmail = userProfile?.email || userEmail || null;
  const resolvedLogo = resolveUserLogoUrl(customSponsorLogo, userProfile, userImage);
  const resolvedName = resolvePublisherDisplayName({
    customName: customSponsorName,
    profile: userProfile,
    email: resolvedEmail,
    fallbackName: userName || "Advertiser",
  });
  const resolvedHandle = resolvePublisherHandle(customSponsorHandle, userProfile, resolvedEmail);
  const isVerified = isProfileMonetizedBadgeEligible(
    userProfile
      ? { ...userProfile, email: resolvedEmail }
      : resolvedEmail
      ? { email: resolvedEmail }
      : null
  );

  const placementLabel =
    highlightType === "feed"
      ? `${t("hl.feedTitle", "Feed Highlight")} (${dailyRetargetCap}x${t("form.perDay", "/day")})`
      : t("hl.flashTitle", "Flash Highlights");

  return (
    <aside className={styles.rail} aria-label="Live highlight preview and cost summary">
      <div className={styles.railCard}>
        <div className={styles.railHeader}>
          <span className={styles.railTitle}>{t("highlight.stepPreview", "Live Preview")}</span>
          <span className={styles.railBadge}>
            {isAdmin ? "Admin Free" : highlightType === "feed" ? "Feed + Tray" : "Tray"}
          </span>
        </div>

        <div className={styles.previewBody}>
          <div className={styles.previewStage}>
            <div className={styles.authorHeader}>
              <Avatar
                src={resolvedLogo}
                name={resolvedName}
                email={resolvedEmail}
                size={34}
                gender={userProfile?.gender}
                alt={resolvedName}
              />
              <div className={styles.authorMeta}>
                <div className={styles.authorNameRow}>
                  <span className={styles.authorName}>{resolvedName}</span>
                  {isVerified && <VerifiedBadge size={13} title="Verified Account" />}
                </div>
                {resolvedHandle && (
                  <span className={styles.authorHandle}>{resolvedHandle}</span>
                )}
              </div>
            </div>

            {mediaPreview ? (
              <img src={mediaPreview} alt="Highlight cover preview" className={styles.coverImg} />
            ) : (
              <div className={styles.coverFallback}>
                <span>{interest ? `${interest} Highlight` : "Cover image preview"}</span>
              </div>
            )}

            <div className={styles.copyBlock}>
              <h3 className={styles.previewTitle}>
                {title.trim() ? capitalizeFirst(title.trim()) : "Your highlight title"}
              </h3>
              <p className={styles.previewText}>
                {content.trim() || "Write a short, punchy story to spotlight your announcement."}
              </p>
              <div className={styles.previewMeta}>
                {[country, state].filter(Boolean).join(" · ") || "All locations"}
                {interest ? ` · ${interest}` : ""}
              </div>
            </div>
          </div>
        </div>

        <div className={styles.ledger}>
          <div className={styles.ledgerRow}>
            <span className={styles.ledgerKey}>{t("highlight.placement", "Placement")}</span>
            <span className={styles.ledgerVal}>{placementLabel}</span>
          </div>
          <div className={styles.ledgerRow}>
            <span className={styles.ledgerKey}>{t("highlight.duration", "Duration")}</span>
            <span className={styles.ledgerVal}>
              {safeDays} {safeDays === 1 ? t("form.day", "day") : t("form.days", "days")}
            </span>
          </div>
          <div className={styles.ledgerRow}>
            <span className={styles.ledgerKey}>{t("highlight.dailyRate", "Daily rate")}</span>
            <span className={styles.ledgerVal}>
              {formatCurrency(dailyRate, pricingCountry, { convertFromNgn: true })}
              {t("form.perDay", "/day")}
              {isBiddingEnabled && !isAdmin ? <span className={styles.bidTag}>Bid</span> : null}
            </span>
          </div>
          <div className={styles.ledgerTotal}>
            <span className={styles.ledgerTotalLabel}>Total</span>
            <span className={styles.ledgerTotalAmount}>
              {isAdmin
                ? formatCurrency(0, pricingCountry)
                : formatCurrency(totalCostNgn, pricingCountry, { convertFromNgn: true })}
            </span>
          </div>
          <p className={styles.ledgerFootnote}>
            {isAdmin
              ? "Admin publishing is free."
              : "No charge now — pay from My Ads after approval."}
          </p>
        </div>
      </div>
    </aside>
  );
}
