"use client";

import React from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  SlidersHorizontal,
  Clock,
  CheckCircle2,
  AlertTriangle,
  Check,
  Target,
  ShoppingCart,
  Phone,
  MessageSquare,
  Globe,
  Share2,
  Mail,
  BarChart2,
  Smartphone,
  Play,
  FileText,
  ShieldCheck,
  ShieldAlert,
  MousePointerClick,
  Layers,
  Info,
} from "lucide-react";
import { formatCurrency } from "@/lib/utils/currency";
import { Ad, parseTargetingList, formatAgeRange, parseMyAdPollBreakdown } from "./types";
import { getCampaignSpend, getTotalAdClicks, getAdTotalSeenCount } from "./adUtils";
import GeoDistributionCard from "./GeoDistributionCard";
import {
  MODERATION_BOOST_FREEZE_THRESHOLD,
  isBoostFrozenByReports,
} from "@/lib/ads/moderationConstants";
import {
  MAX_AD_TOTAL_EXTENSION_DAYS,
  normalizeDeliveryControl,
} from "@/lib/ads/deliveryControl";
import styles from "./CampaignSpecsDrawer.module.css";

interface CampaignSpecsDrawerProps {
  ad: Ad;
  userCountry?: string | null;
  isOpen: boolean;
  reportsCount: number;
  hasEscalatedReport?: boolean;
  dismissalsCount: number;
  advertiserBlockCount: number;
  daysInfo: {
    remaining: number;
    isRollover: boolean;
    rolloverDays: number;
    isOverduePaused?: boolean;
    overdueDays?: number;
  };
}

export default function CampaignSpecsDrawer({
  ad,
  userCountry = null,
  isOpen,
  reportsCount,
  hasEscalatedReport = false,
  dismissalsCount,
  advertiserBlockCount,
  daysInfo,
}: CampaignSpecsDrawerProps) {
  const pricingCountry = userCountry || null;
  const geoText = ad.country
    ? `${ad.country}${ad.state ? ` · ${ad.state}` : ""}${ad.province ? ` · ${ad.province}` : ""}`
    : "Global Delivery";
  const ageRangeText = formatAgeRange(ad.age_range);
  const genderText = ad.gender
    ? ad.gender.toLowerCase() === "both"
      ? "All Genders"
      : ad.gender.charAt(0).toUpperCase() + ad.gender.slice(1)
    : "All Genders";

  const industryList = parseTargetingList(ad.industry);
  const interestList = parseTargetingList(ad.interest);
  const lifestyleList = parseTargetingList(ad.lifestyle);
  const behaviorList = parseTargetingList(ad.behavior);
  const personalityList = parseTargetingList(ad.personality);
  const employmentList = parseTargetingList(ad.employment_status);

  const totalCategoriesCount =
    industryList.length +
    interestList.length +
    lifestyleList.length +
    behaviorList.length +
    personalityList.length;

  const phoneClicks = ad.clicks_phone || 0;
  const whatsappClicks = ad.clicks_whatsapp || 0;
  const websiteClicks = ad.clicks_website || 0;
  const shareClicks = ad.clicks_share || 0;
  const emailClicks = ad.clicks_email || 0;
  const productCtaClicks = ad.clicks_product_cta || 0;
  const iosClicks = ad.clicks_ios || 0;
  const androidClicks = ad.clicks_android || 0;
  const watchNowClicks = ad.clicks_watch_now || 0;
  const readMoreClicks = ad.clicks_read_more || 0;
  const pollClicks = ad.clicks_poll || 0;
  const pollBreakdown = parseMyAdPollBreakdown(ad);
  const effectivePollVotes = Math.max(pollClicks, pollBreakdown?.totalVotes ?? 0);
  const fraudInterceptedCount = Math.max(0, Number(ad.fraud_intercepted_count ?? 0));
  const totalBudget = getCampaignSpend(ad);
  const scheduledDays = Math.max(1, Number(ad.campaign_days) || 1);
  const dailyBudgetRate = totalBudget / scheduledDays;
  const clicksCount = getTotalAdClicks(ad);
  const totalSeenCount = getAdTotalSeenCount(ad);
  const targetImpressions = Math.max(0, Number(ad.impressions ?? 0));

  const hasDeliveryControls =
    !ad.is_admin_post &&
    Number(ad.cost_per_impression || 0) > 0 &&
    Number(ad.impressions || 0) > 0;
  const deliveryCtrl = hasDeliveryControls ? normalizeDeliveryControl(ad) : null;
  const broadeningStage = Math.max(0, Math.min(2, Math.floor(Number(ad.broadening_stage ?? 0))));

  const channelCounts = [
    productCtaClicks,
    phoneClicks,
    whatsappClicks,
    websiteClicks,
    shareClicks,
    emailClicks,
    iosClicks,
    androidClicks,
    watchNowClicks,
    readMoreClicks,
    effectivePollVotes,
  ];
  const totalChannelSum = channelCounts.reduce((sum, n) => sum + Math.max(0, n), 0);
  const activeChannelCount = channelCounts.filter((n) => n > 0).length;
  const maxChannelCount = Math.max(1, ...channelCounts.map((n) => Math.max(0, n)));
  const boostFrozen = isBoostFrozenByReports(reportsCount, hasEscalatedReport);

  const renderChannelTile = (
    key: string,
    icon: React.ReactNode,
    labelNode: React.ReactNode,
    count: number
  ) => {
    const sharePct = totalChannelSum > 0 ? Math.round((count / totalChannelSum) * 100) : 0;
    const barWidth = count > 0 ? Math.max(4, Math.round((count / maxChannelCount) * 100)) : 0;
    const isActive = count > 0;

    return (
      <div
        key={key}
        className={`${styles.clickChannelTile} ${
          isActive ? styles.clickChannelTileActive : styles.clickChannelTileZero
        }`}
      >
        <div className={styles.clickChannelTop}>
          <span className={styles.clickBreakdownItem}>
            <span className={styles.clickChannelIcon}>{icon}</span>
            <span className={styles.clickChannelLabelText}>{labelNode}</span>
          </span>
        </div>
        <div className={styles.clickChannelMetaRow}>
          <span className={styles.clickChannelShare}>
            {totalChannelSum > 0 ? `${sharePct}% share` : "No clicks yet"}
          </span>
        </div>
        <svg
          viewBox="0 0 100 3"
          preserveAspectRatio="none"
          className={styles.clickChannelBarSvg}
          aria-hidden="true"
        >
          <rect x={0} y={0} width={100} height={3} rx={1.5} className={styles.clickChannelBarTrack} />
          {barWidth > 0 && (
            <rect
              x={0}
              y={0}
              width={barWidth}
              height={3}
              rx={1.5}
              className={styles.clickChannelBarFill}
            />
          )}
        </svg>
      </div>
    );
  };

  return (
    <AnimatePresence initial={false}>
      {isOpen && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: "auto" }}
          exit={{ opacity: 0, height: 0 }}
          transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
          className={styles.specsDrawer}
        >
          <div className={styles.specsDrawerInner}>
            {/* Inspector Header Bar */}
            <div className={styles.specsHeaderBar}>
              <div className={styles.specsHeadingBlock}>
                <div className={styles.specsHeading}>
                  <span className={styles.specsHeadingInner}>
                    <SlidersHorizontal size={14} className={styles.specsHeadingIcon} />
                    <span>Advertiser Campaign Specifications &amp; Budget Breakdown</span>
                  </span>
                  <span className={styles.specsMetaBadges}>
                    <span className={styles.specsIdChip}>#{String(ad.id || "").slice(0, 8)}</span>
                    {ad.ad_type && (
                      <span className={styles.specsCategoryChip}>
                        {String(ad.ad_type).replace(/_/g, " ")}
                      </span>
                    )}
                  </span>
                </div>
                <p className={styles.specsSubheading}>
                  Pacing parameters, compliance telemetry, targeting matrix, and channel attribution.
                </p>
              </div>

              <div className={styles.specsHeaderStatus}>
                {ad.is_paused && daysInfo.isOverduePaused ? (
                  <span className={`${styles.rolloverActiveBadge} ${styles.rolloverBadgeAmber}`}>
                    <Clock size={12} className={styles.iconAmber} />
                    Paused ({daysInfo.overdueDays ? `+${daysInfo.overdueDays}d overdue` : "schedule exceeded"})
                  </span>
                ) : daysInfo.isRollover ? (
                  <span className={`${styles.rolloverActiveBadge} ${styles.rolloverBadgeInner}`}>
                    <Clock size={12} className={styles.iconPrimary} />
                    Rollover Active (+{daysInfo.rolloverDays}d exceeded)
                  </span>
                ) : (
                  <span className={`${styles.rolloverNormalBadge} ${styles.rolloverBadgeInner}`}>
                    <CheckCircle2 size={12} className={styles.iconGreen} />
                    On Schedule ({daysInfo.remaining} {daysInfo.remaining === 1 ? "day" : "days"} remaining)
                  </span>
                )}
              </div>
            </div>

            {/* Primary Financial & Pacing Hairline Bento Strip */}
            <div className={styles.heroStatsStrip}>
              <div className={styles.heroStatCell}>
                <span className={styles.specLabel}>Total Campaign Budget</span>
                <span className={styles.heroStatVal}>
                  {ad.is_admin_post
                    ? `${formatCurrency(0, pricingCountry, { convertFromNgn: true })} (Platform)`
                    : formatCurrency(totalBudget, pricingCountry, { convertFromNgn: true })}
                </span>
                <span className={styles.heroStatMeta}>
                  {ad.is_admin_post ? "Sponsored by platform" : `${scheduledDays}-day allocation`}
                </span>
              </div>

              <div className={styles.heroStatCell}>
                <span className={styles.specLabel}>Daily Budget Rate</span>
                <span className={styles.heroStatVal}>
                  {formatCurrency(dailyBudgetRate, pricingCountry, { convertFromNgn: true })}
                  <span className={styles.heroStatUnit}> / day</span>
                </span>
                <span className={styles.heroStatMeta}>Linear pacing baseline</span>
              </div>

              <div className={styles.heroStatCell}>
                <span className={styles.specLabel}>Frequency Cap (Per Viewer)</span>
                <span className={styles.heroStatVal}>
                  Max {ad.user_frequency_cap || 1}
                  <span className={styles.heroStatUnit}> / viewer / day</span>
                </span>
                <span className={styles.heroStatMeta}>Unique attention throttle</span>
              </div>

              <div className={styles.heroStatCell}>
                <span className={styles.specLabel}>Schedule &amp; Target Volume</span>
                <span className={styles.heroStatVal}>
                  {scheduledDays} {scheduledDays === 1 ? "day" : "days"}
                  {targetImpressions > 0 && (
                    <span className={styles.heroStatUnit}> · {targetImpressions.toLocaleString()} target</span>
                  )}
                </span>
                <span className={styles.heroStatMeta}>
                  {ad.is_paused && daysInfo.isOverduePaused
                    ? `Paused · ${daysInfo.overdueDays ? `+${daysInfo.overdueDays}d overdue` : "overdue"}`
                    : daysInfo.isRollover
                    ? `Rollover · +${daysInfo.rolloverDays}d extended`
                    : `${daysInfo.remaining} ${daysInfo.remaining === 1 ? "day" : "days"} remaining`}
                </span>
              </div>
            </div>

            {/* Compliance, Policy & Configuration Ledger */}
            <div className={styles.specsLedger}>
              <div className={styles.specsGrid}>
                <div className={styles.specItem}>
                  <span className={styles.specLabel}>Ad Health &amp; Shield Report</span>
                  {boostFrozen ? (
                    <span className={`${styles.specVal} ${styles.specValRed}`}>
                      <AlertTriangle size={13} className={styles.iconRed} />{" "}
                      {hasEscalatedReport
                        ? `Escalated Hold — Boost Frozen${reportsCount > 0 ? ` (${reportsCount} Pending, ${dismissalsCount} Dismissals)` : ` (${dismissalsCount} Dismissals)`}`
                        : `${reportsCount} Distinct Reports — Boost Frozen (${dismissalsCount} Dismissals)`}
                    </span>
                  ) : reportsCount > 0 ? (
                    <span className={`${styles.specVal} ${styles.specValAmber}`}>
                      <AlertTriangle size={13} className={styles.iconAmber} /> {reportsCount}/{MODERATION_BOOST_FREEZE_THRESHOLD} Pending Reports — Boost Available ({dismissalsCount} Dismissals)
                    </span>
                  ) : (
                    <span className={`${styles.specVal} ${styles.specValGreen}`}>
                      <CheckCircle2 size={13} className={styles.iconGreen} /> Clean ({dismissalsCount} Dismissals, {advertiserBlockCount} Account Blocks)
                    </span>
                  )}
                </div>

                <div className={styles.specItem}>
                  <span className={styles.specLabel}>Fraud &amp; Bot Protection</span>
                  <span
                    className={`${styles.specVal} ${
                      fraudInterceptedCount > 0 ? styles.specValAmber : styles.specValGreen
                    }`}
                  >
                    {fraudInterceptedCount > 0 ? (
                      <ShieldAlert size={13} className={styles.iconAmber} />
                    ) : (
                      <ShieldCheck size={13} className={styles.iconGreen} />
                    )}
                    {fraudInterceptedCount.toLocaleString()} intercepted
                  </span>
                </div>

                <div className={styles.specItem}>
                  <span className={styles.specLabel}>Target Location</span>
                  <span className={styles.specVal}>{geoText}</span>
                </div>

                <div className={styles.specItem}>
                  <span className={styles.specLabel}>Target Gender &amp; Age</span>
                  <span className={styles.specVal}>
                    {genderText} · {ageRangeText}
                  </span>
                </div>

                <div className={styles.specItem}>
                  <span className={styles.specLabel}>Targeting Scope</span>
                  <span className={styles.specVal}>
                    {totalCategoriesCount > 0
                      ? `${totalCategoriesCount} Categories Configured`
                      : "Broad Delivery"}
                  </span>
                </div>

                <div className={styles.specItem}>
                  <span className={styles.specLabel}>Mutual+ Settings</span>
                  <span className={styles.specVal}>
                    {ad.display_mutual_button ? (
                      <span className={styles.mutualEnabledSpan}>
                        <Check size={13} className={styles.iconGreen} /> Enabled ({ad.mutual_adds_count ?? 0} gained)
                      </span>
                    ) : (
                      <span className={styles.specValMuted}>Disabled</span>
                    )}
                  </span>
                </div>

                {deliveryCtrl && (
                  <div className={`${styles.specItem} ${styles.specItemWide}`}>
                    <span className={styles.specLabel}>Delivery &amp; Broadening Controls</span>
                    <div className={styles.controlMetaRow}>
                      <span className={styles.controlPill}>
                        Extended: {deliveryCtrl.extensionDaysUsed}/{MAX_AD_TOTAL_EXTENSION_DAYS}d
                      </span>
                      <span className={styles.controlPill}>
                        New Sign-ups: {deliveryCtrl.allowNewSignups ? "On" : "Off"}
                      </span>
                      <span className={styles.controlPill}>
                        Smart Broadening: {deliveryCtrl.allowSmartBroadening ? "On" : "Off"}
                      </span>
                      <span className={styles.controlPill}>Stage {broadeningStage}</span>
                      <span className={styles.controlUpdatedText}>
                        {deliveryCtrl.updatedAt
                          ? `Saved ${new Date(deliveryCtrl.updatedAt).toLocaleDateString()}`
                          : "Default policy"}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Complete Audience Targeting Specifications Matrix */}
            <section className={styles.targetingMatrixBox} aria-label="Audience Targeting Specifications">
              <div className={styles.sectionHeaderRow}>
                <span className={styles.targetingMatrixTitle}>
                  <Target size={13} className={styles.iconMuted} />
                  Complete Audience Targeting Specifications
                </span>
                <span className={styles.sectionSummaryBadge}>
                  {totalCategoriesCount > 0 ? `${totalCategoriesCount} segments active` : "Broad"}
                </span>
              </div>

              <div className={styles.targetingMatrixGrid}>
                {/* Industry Categories */}
                <div className={styles.targetingCard}>
                  <div className={styles.targetingCardHeader}>
                    <span className={styles.targetingCardLabelWrap}>
                      <span
                        className={`${styles.targetingDot} ${
                          industryList.length > 0 ? styles.targetingDotActive : ""
                        }`}
                      />
                      <span className={styles.targetingCardLabel}>Industry Categories</span>
                    </span>
                    <span
                      className={`${styles.targetingCardCount} ${
                        industryList.length > 0 ? styles.targetingCardCountActive : ""
                      }`}
                    >
                      {industryList.length} selected
                    </span>
                  </div>
                  <div className={styles.targetingChipsRow}>
                    {industryList.length > 0 ? (
                      industryList.map((item, idx) => (
                        <span key={idx} className={styles.targetingChip}>
                          {item}
                        </span>
                      ))
                    ) : (
                      <span className={styles.targetingEmpty}>Broad (All Industries)</span>
                    )}
                  </div>
                </div>

                {/* Interest Categories */}
                <div className={styles.targetingCard}>
                  <div className={styles.targetingCardHeader}>
                    <span className={styles.targetingCardLabelWrap}>
                      <span
                        className={`${styles.targetingDot} ${
                          interestList.length > 0 ? styles.targetingDotActive : ""
                        }`}
                      />
                      <span className={styles.targetingCardLabel}>Interest Categories</span>
                    </span>
                    <span
                      className={`${styles.targetingCardCount} ${
                        interestList.length > 0 ? styles.targetingCardCountActive : ""
                      }`}
                    >
                      {interestList.length} selected
                    </span>
                  </div>
                  <div className={styles.targetingChipsRow}>
                    {interestList.length > 0 ? (
                      interestList.map((item, idx) => (
                        <span key={idx} className={styles.targetingChip}>
                          {item}
                        </span>
                      ))
                    ) : (
                      <span className={styles.targetingEmpty}>Broad (All Interests)</span>
                    )}
                  </div>
                </div>

                {/* Lifestyle Profiles */}
                <div className={styles.targetingCard}>
                  <div className={styles.targetingCardHeader}>
                    <span className={styles.targetingCardLabelWrap}>
                      <span
                        className={`${styles.targetingDot} ${
                          lifestyleList.length > 0 ? styles.targetingDotActive : ""
                        }`}
                      />
                      <span className={styles.targetingCardLabel}>Lifestyle Profiles</span>
                    </span>
                    <span
                      className={`${styles.targetingCardCount} ${
                        lifestyleList.length > 0 ? styles.targetingCardCountActive : ""
                      }`}
                    >
                      {lifestyleList.length} selected
                    </span>
                  </div>
                  <div className={styles.targetingChipsRow}>
                    {lifestyleList.length > 0 ? (
                      lifestyleList.map((item, idx) => (
                        <span key={idx} className={styles.targetingChip}>
                          {item}
                        </span>
                      ))
                    ) : (
                      <span className={styles.targetingEmpty}>Broad (All Lifestyles)</span>
                    )}
                  </div>
                </div>

                {/* Consumer Behaviors */}
                <div className={styles.targetingCard}>
                  <div className={styles.targetingCardHeader}>
                    <span className={styles.targetingCardLabelWrap}>
                      <span
                        className={`${styles.targetingDot} ${
                          behaviorList.length > 0 ? styles.targetingDotActive : ""
                        }`}
                      />
                      <span className={styles.targetingCardLabel}>Consumer Behaviors</span>
                    </span>
                    <span
                      className={`${styles.targetingCardCount} ${
                        behaviorList.length > 0 ? styles.targetingCardCountActive : ""
                      }`}
                    >
                      {behaviorList.length} selected
                    </span>
                  </div>
                  <div className={styles.targetingChipsRow}>
                    {behaviorList.length > 0 ? (
                      behaviorList.map((item, idx) => (
                        <span key={idx} className={styles.targetingChip}>
                          {item}
                        </span>
                      ))
                    ) : (
                      <span className={styles.targetingEmpty}>Broad (All Behaviors)</span>
                    )}
                  </div>
                </div>

                {/* Personality Types */}
                <div className={styles.targetingCard}>
                  <div className={styles.targetingCardHeader}>
                    <span className={styles.targetingCardLabelWrap}>
                      <span
                        className={`${styles.targetingDot} ${
                          personalityList.length > 0 ? styles.targetingDotActive : ""
                        }`}
                      />
                      <span className={styles.targetingCardLabel}>Personality Types</span>
                    </span>
                    <span
                      className={`${styles.targetingCardCount} ${
                        personalityList.length > 0 ? styles.targetingCardCountActive : ""
                      }`}
                    >
                      {personalityList.length} selected
                    </span>
                  </div>
                  <div className={styles.targetingChipsRow}>
                    {personalityList.length > 0 ? (
                      personalityList.map((item, idx) => (
                        <span key={idx} className={styles.targetingChip}>
                          {item}
                        </span>
                      ))
                    ) : (
                      <span className={styles.targetingEmpty}>Broad (All Personalities)</span>
                    )}
                  </div>
                </div>

                {/* Demographics & Employment */}
                <div className={styles.targetingCard}>
                  <div className={styles.targetingCardHeader}>
                    <span className={styles.targetingCardLabelWrap}>
                      <span className={`${styles.targetingDot} ${styles.targetingDotActive}`} />
                      <span className={styles.targetingCardLabel}>Demographics &amp; Employment</span>
                    </span>
                    <span className={`${styles.targetingCardCount} ${styles.targetingCardCountActive}`}>
                      {[ad.gender, ageRangeText, employmentList.length > 0 ? `${employmentList.length} status` : null].filter(Boolean).length} configured
                    </span>
                  </div>
                  <div className={styles.targetingChipsRow}>
                    <span className={styles.targetingChip}>Gender: {genderText}</span>
                    <span className={styles.targetingChip}>Age: {ageRangeText}</span>
                    {employmentList.length > 0 ? (
                      employmentList.map((emp, idx) => (
                        <span key={idx} className={styles.targetingChip}>
                          {emp}
                        </span>
                      ))
                    ) : (
                      <span className={styles.targetingChip}>Employment: All</span>
                    )}
                  </div>
                </div>

                {/* Geographic Delivery */}
                <div className={`${styles.targetingCard} ${styles.targetingCardWide}`}>
                  <div className={styles.targetingCardHeader}>
                    <span className={styles.targetingCardLabelWrap}>
                      <span
                        className={`${styles.targetingDot} ${
                          ad.country ? styles.targetingDotActive : ""
                        }`}
                      />
                      <span className={styles.targetingCardLabel}>Geographic Delivery</span>
                    </span>
                    <span
                      className={`${styles.targetingCardCount} ${
                        ad.country ? styles.targetingCardCountActive : ""
                      }`}
                    >
                      {ad.country || "Global"}
                    </span>
                  </div>
                  <div className={styles.targetingChipsRow}>
                    <span className={styles.targetingChip}>Country: {ad.country || "All / Global"}</span>
                    {ad.state && <span className={styles.targetingChip}>State: {ad.state}</span>}
                    {ad.province && <span className={styles.targetingChip}>Locations: {ad.province}</span>}
                  </div>
                </div>
              </div>
            </section>

            {/* Detailed Click Type Attribution Showcase — 12 Symmetric Tiles */}
            <section className={styles.clickBreakdownBox} aria-label="Detailed Click Type Breakdown">
              <div className={styles.sectionHeaderRow}>
                <span className={styles.clickBreakdownTitle}>
                  <MousePointerClick size={13} className={styles.iconMuted} />
                  Detailed Click Type Breakdown
                </span>
                <span className={styles.sectionSummaryBadge}>
                  {activeChannelCount}/11 channels active
                </span>
              </div>

              <div className={styles.clickChannelGrid}>
                {renderChannelTile(
                  "product_cta",
                  <ShoppingCart size={13} />,
                  <>Product CTA: <strong>{productCtaClicks.toLocaleString()}</strong></>,
                  productCtaClicks
                )}
                {renderChannelTile(
                  "phone",
                  <Phone size={13} />,
                  <>Calls: <strong>{phoneClicks.toLocaleString()}</strong></>,
                  phoneClicks
                )}
                {renderChannelTile(
                  "whatsapp",
                  <MessageSquare size={13} />,
                  <>WhatsApp: <strong>{whatsappClicks.toLocaleString()}</strong></>,
                  whatsappClicks
                )}
                {renderChannelTile(
                  "website",
                  <Globe size={13} />,
                  <>Website: <strong>{websiteClicks.toLocaleString()}</strong></>,
                  websiteClicks
                )}
                {renderChannelTile(
                  "share",
                  <Share2 size={13} />,
                  <>Share: <strong>{shareClicks.toLocaleString()}</strong></>,
                  shareClicks
                )}
                {renderChannelTile(
                  "email",
                  <Mail size={13} />,
                  <>Email: <strong>{emailClicks.toLocaleString()}</strong></>,
                  emailClicks
                )}
                {renderChannelTile(
                  "ios",
                  <Smartphone size={13} />,
                  <>iOS App: <strong>{iosClicks.toLocaleString()}</strong></>,
                  iosClicks
                )}
                {renderChannelTile(
                  "android",
                  <Smartphone size={13} />,
                  <>Android App: <strong>{androidClicks.toLocaleString()}</strong></>,
                  androidClicks
                )}
                {renderChannelTile(
                  "watch_now",
                  <Play size={13} />,
                  <>Watch Now: <strong>{watchNowClicks.toLocaleString()}</strong></>,
                  watchNowClicks
                )}
                {renderChannelTile(
                  "read_more",
                  <FileText size={13} />,
                  <>Read More: <strong>{readMoreClicks.toLocaleString()}</strong></>,
                  readMoreClicks
                )}
                {renderChannelTile(
                  "poll",
                  <BarChart2 size={13} />,
                  <>Poll Votes: <strong>{effectivePollVotes.toLocaleString()}</strong></>,
                  effectivePollVotes
                )}

                {/* 12th Summary Tile — Keeps 2 / 3 / 4 column grids completely symmetric */}
                <div className={`${styles.clickChannelTile} ${styles.clickChannelTileSummary} ${styles.clickChannelTileActive}`}>
                  <div className={styles.clickChannelTop}>
                    <span className={styles.clickBreakdownItem}>
                      <span className={styles.clickChannelIcon}>
                        <Layers size={13} />
                      </span>
                      <span className={styles.clickChannelLabelText}>
                        Total Actions: <strong>{totalChannelSum.toLocaleString()}</strong>
                      </span>
                    </span>
                  </div>
                  <div className={styles.clickChannelMetaRow}>
                    <span className={styles.clickChannelShare}>
                      {activeChannelCount} of 11 active
                    </span>
                  </div>
                  <svg
                    viewBox="0 0 100 3"
                    preserveAspectRatio="none"
                    className={styles.clickChannelBarSvg}
                    aria-hidden="true"
                  >
                    <rect x={0} y={0} width={100} height={3} rx={1.5} className={styles.clickChannelBarTrack} />
                    {activeChannelCount > 0 && (
                      <rect
                        x={0}
                        y={0}
                        width={Math.round((activeChannelCount / 11) * 100)}
                        height={3}
                        rx={1.5}
                        className={styles.clickChannelBarFillSummary}
                      />
                    )}
                  </svg>
                </div>
              </div>

              <div className={styles.clickBreakdownNoteRow}>
                <Info size={13} className={styles.clickBreakdownNoteIcon} aria-hidden="true" />
                <p className={styles.clickBreakdownNote}>
                  Bookmarks disable Earn+, Seen, Mutual+, and view verification. Bookmark views do not record seen views or rewards; each bookmark CTA button channel is recorded once per user per ad per 90 days (1x per 90d unique cap) and still respects the standard 8h protection cap. Normal feed views and CTA clicks follow the standard 8h protection cap.
                </p>
              </div>
            </section>

            <GeoDistributionCard
              title="Location Distribution (Viewers & Clicks)"
              geoViews={ad.geo_views}
              geoClicks={ad.geo_clicks}
              geoRegionViews={ad.geo_region_views}
              geoRegionClicks={ad.geo_region_clicks}
              expectedTotalViews={totalSeenCount}
              expectedTotalClicks={clicksCount}
              compact
            />

            {pollBreakdown && (
              <section className={styles.pollResultsBox} aria-label="Interactive Poll Results Breakdown">
                <div className={styles.pollResultsHeader}>
                  <span className={styles.pollResultsTitle}>
                    <BarChart2 size={13} className={styles.iconMuted} />
                    Interactive Poll Results Breakdown
                  </span>
                  <span className={styles.pollResultsTotalBadge}>
                    {pollBreakdown.totalVotes.toLocaleString()} total{" "}
                    {pollBreakdown.totalVotes === 1 ? "vote" : "votes"}
                  </span>
                </div>
                <p className={styles.pollResultsQuestion}>{pollBreakdown.question}</p>
                <div className={styles.pollResultsList}>
                  {pollBreakdown.options.map((opt, idx) => (
                    <div key={`specs-poll-${ad.id}-${idx}`} className={styles.pollResultsRow}>
                      <svg
                        className={styles.pollResultsFillSvg}
                        viewBox="0 0 100 100"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        <rect
                          x={0}
                          y={0}
                          width={Math.max(0, Math.min(100, opt.percent))}
                          height={100}
                          className={styles.pollResultsFillRect}
                        />
                      </svg>
                      <div className={styles.pollResultsRowContent}>
                        <span className={styles.pollResultsOptionLabel}>
                          <span className={styles.pollOptionIndex}>0{idx + 1}</span>
                          <span>{opt.label}</span>
                        </span>
                        <span className={styles.pollResultsStat}>
                          {opt.count.toLocaleString()} {opt.count === 1 ? "vote" : "votes"}{" "}
                          <span className={styles.pollResultsPct}>{opt.percent}%</span>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
