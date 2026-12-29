"use client";

import React, { useState } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { TrendingUp, Upload, X, Loader2 } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { showAppleAlert } from "@/components/ui/AppleAlert";
import { uploadAdminMediaAsset } from "@/components/AdminDashboardClient/adminDirectUploadHelper";
import styles from "./page.module.css";
import targetingStyles from "./NewsStepTargeting.module.css";
import LocationSelector from "../LocationSelector";
import CustomSelect from "@/components/ui/CustomSelect";
import RollingCounter from "@/components/ui/RollingCounter";
import { ALL_INTERESTS as interests } from "@/lib/categoryTargetingMap";
import {
  computeFeedRetargetDailyCost,
  getHighlightDailyFloorRateLocal,
  getHighlightDailyFloorRateNgn,
} from "@/lib/highlights/highlightLifecycle";
import { getCurrencyConfig } from "@/lib/utils/currency";
import { NewsTargetingDurationCard } from "./NewsTargetingDurationCard";
import { NewsBiddingGuidanceNote, NewsTargetingBiddingPanel } from "./NewsTargetingBiddingPanel";

export interface NewsStepTargetingProps {
  isAdmin: boolean;
  customSponsorName: string;
  setCustomSponsorName: (v: string) => void;
  customSponsorHandle: string;
  setCustomSponsorHandle: (v: string) => void;
  customSponsorLogo?: string;
  setCustomSponsorLogo?: (v: string) => void;
  interest: string;
  setInterest: (v: string) => void;
  country: string;
  setCountry: (v: string) => void;
  billingCountry?: string | null;
  state: string;
  setState: (v: string) => void;
  province: string;
  setProvince: (v: string) => void;
  campaignDays: number;
  setCampaignDays: (v: number) => void;
  highlightType: "status" | "feed";
  setHighlightType: (v: "status" | "feed") => void;
  dailyRetargetCap: 1 | 2 | 3;
  setDailyRetargetCap: (v: 1 | 2 | 3) => void;
  scheduledStartAt: string;
  setScheduledStartAt: (v: string) => void;
  isBiddingEnabled: boolean;
  setIsBiddingEnabled: (v: boolean) => void;
  bidPrice: number;
  setBidPrice: (v: number) => void;
  highestBid: number;
  formatCurrency: (amount: number | string) => string;
  setStep: (step: number) => void;
}

export const NewsStepTargeting = React.memo(function NewsStepTargeting({
  isAdmin,
  customSponsorName,
  setCustomSponsorName,
  customSponsorHandle,
  setCustomSponsorHandle,
  customSponsorLogo = "",
  setCustomSponsorLogo,
  interest,
  setInterest,
  country,
  setCountry,
  billingCountry,
  state,
  setState,
  province,
  setProvince,
  campaignDays,
  setCampaignDays,
  highlightType,
  setHighlightType,
  dailyRetargetCap,
  setDailyRetargetCap,
  scheduledStartAt,
  setScheduledStartAt,
  isBiddingEnabled,
  setIsBiddingEnabled,
  bidPrice,
  setBidPrice,
  highestBid,
  formatCurrency,
  setStep,
}: NewsStepTargetingProps) {
  const { t } = useI18n();
  const [uploadingLogo, setUploadingLogo] = useState(false);

  const handleHighlightLogoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!setCustomSponsorLogo) return;
    const inputEl = e.target;
    const file = inputEl.files?.[0];
    inputEl.value = "";
    if (!file) return;
    const isImage =
      file.type.startsWith("image/") ||
      /\.(jpg|jpeg|png|webp|gif|svg)$/i.test(file.name);
    if (!isImage) {
      showAppleAlert("Please select a valid image file for the logo.", "warning");
      return;
    }
    if (file.size > 8 * 1024 * 1024) {
      showAppleAlert("Logo image must be smaller than 8 MB.", "warning");
      return;
    }
    setUploadingLogo(true);
    try {
      const uploadedUrl = await uploadAdminMediaAsset(
        file,
        "news",
        `${Date.now()}_sponsor_logo`
      );
      if (!uploadedUrl) throw new Error("Logo upload returned an empty URL.");
      setCustomSponsorLogo(uploadedUrl);
    } catch (err: any) {
      showAppleAlert(err?.message || "Failed to upload custom logo.", "warning");
    } finally {
      setUploadingLogo(false);
    }
  };

  const pricingCountry = billingCountry || null;
  const daysCount = Math.max(1, Number(campaignDays) || 1);
  const statusFloorNgn = getHighlightDailyFloorRateNgn("status", pricingCountry);
  const feedBaseFloorNgn = getHighlightDailyFloorRateNgn("feed", pricingCountry);
  const feedBaseFloorLocal = getHighlightDailyFloorRateLocal("feed", pricingCountry);
  const currencyCfg = getCurrencyConfig(pricingCountry);
  const floorDaily =
    highlightType === "feed"
      ? computeFeedRetargetDailyCost(dailyRetargetCap, feedBaseFloorNgn)
      : statusFloorNgn;
  const effectiveHighestBid = Math.max(floorDaily, Number(highestBid || 0));
  const effectiveBidRate = isBiddingEnabled
    ? Math.max(floorDaily, Number(bidPrice || floorDaily))
    : floorDaily;

  return (
    <motion.div
      key="step-3"
      initial={{ opacity: 0, x: 15 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -15 }}
      transition={{ duration: 0.22 }}
      className={`${styles.formGroup} ${targetingStyles.targetingGroup}`}
    >
      {isAdmin && (
        <div className={`${styles.modernSectionCard} ${targetingStyles.adminSectionCard}`}>
          <div className={`${styles.modernSectionHeader} ${targetingStyles.adminSectionHeader}`}>
            <span className={`${styles.modernSectionTitle} ${targetingStyles.adminSectionTitle}`}>
              Admin: Custom Branding
            </span>
            <span className={`${styles.modernSectionBadge} ${targetingStyles.adminSectionBadge}`}>
              Publishing Active
            </span>
          </div>
          <div className={styles.modernSectionBody}>
            <div className={styles.formGroup}>
              <label className={targetingStyles.adminFieldLabel}>
                Custom Brand Name (Optional)
              </label>
              <input
                type="text"
                maxLength={60}
                placeholder="e.g. Paayh, Admin, Team (blank = Paayh)"
                value={customSponsorName}
                onChange={(e) => setCustomSponsorName(e.target.value)}
                className={styles.inputBox}
              />
            </div>
            <div className={styles.formGroup}>
              <label className={targetingStyles.adminFieldLabel}>Custom Handle (Optional)</label>
              <input
                type="text"
                maxLength={60}
                placeholder="e.g. @paayh (optional)"
                value={customSponsorHandle}
                onChange={(e) => setCustomSponsorHandle(e.target.value)}
                className={styles.inputBox}
              />
            </div>
            {setCustomSponsorLogo && (
              <div className={styles.formGroup}>
                <label className={targetingStyles.adminFieldLabel}>Custom Logo (Upload or URL)</label>
                <div className={targetingStyles.sponsorLogoRow}>
                  <label
                    className={`${targetingStyles.sponsorLogoUploadBtn} ${
                      uploadingLogo ? targetingStyles.sponsorLogoUploadBtnDisabled : ""
                    }`}
                  >
                    {uploadingLogo ? (
                      <Loader2 size={14} className="animate-spin" />
                    ) : (
                      <Upload size={14} />
                    )}
                    <span>{uploadingLogo ? "Uploading..." : "Choose Logo Image..."}</span>
                    <input
                      type="file"
                      accept="image/*"
                      disabled={uploadingLogo}
                      onChange={handleHighlightLogoUpload}
                      className={targetingStyles.hiddenFileInput}
                    />
                  </label>
                  {customSponsorLogo.trim() && (
                    <div className={targetingStyles.sponsorLogoPreviewWrap}>
                      <img
                        src={customSponsorLogo.trim()}
                        alt="Custom highlight logo preview"
                        className={targetingStyles.sponsorLogoPreviewImg}
                      />
                      <button
                        type="button"
                        onClick={() => setCustomSponsorLogo("")}
                        className={targetingStyles.sponsorLogoClearBtn}
                      >
                        <X size={13} /> Clear
                      </button>
                    </div>
                  )}
                </div>
                <input
                  type="text"
                  placeholder="https://... (or upload image above)"
                  value={customSponsorLogo}
                  onChange={(e) => setCustomSponsorLogo(e.target.value)}
                  className={styles.inputBox}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Placement Tier & Fee Card */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>{t("highlight.placementAndFee", "Highlight Placement & Fee")}</span>
          <span className={styles.modernSectionBadge}>
            {highlightType === "feed"
              ? `${formatCurrency(floorDaily)}${t("form.perDay", "/day")} • Feed (${dailyRetargetCap}x)`
              : `${formatCurrency(statusFloorNgn)}${t("form.perDay", "/day")} • ${t("hl.flashTitle", "Flash Highlights")}`}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <p className={styles.sectionDescription}>
            {t(
              "hl.placementIntro",
              "Highlights boost urgent offers, drops, or announcements without earn bars. Pick Flash Highlights for tray-only visibility or Feed to enter user feeds."
            )}
          </p>
          <div
            className={styles.highlightTypeGrid}
            role="radiogroup"
            aria-label="Highlight placement type"
          >
            <button
              type="button"
              role="radio"
              aria-checked={highlightType === "status"}
              onClick={() => {
                setHighlightType("status");
                setDailyRetargetCap(1);
                if (bidPrice < statusFloorNgn || highlightType === "feed") {
                  setBidPrice(statusFloorNgn);
                }
              }}
              className={`${styles.highlightTypeCard} ${
                highlightType === "status" ? styles.highlightTypeCardSelected : ""
              }`}
            >
              <div className={styles.highlightTypeHeader}>
                <strong className={styles.highlightTypeTitle}>
                  {t("hl.flashTitle", "Flash Highlights")} — {formatCurrency(statusFloorNgn)}{t("form.perDay", "/day")}
                </strong>
                <span
                  className={`${styles.highlightTypeRadio} ${
                    highlightType === "status" ? styles.highlightTypeRadioSelected : ""
                  }`}
                >
                  {highlightType === "status" ? (
                    <span className={styles.highlightTypeRadioDot} />
                  ) : null}
                </span>
              </div>
              <span className={styles.highlightTypeDesc}>
                {t(
                  "hl.flashDesc",
                  "Tray-only placement (never in feed). Best for steady visibility. Boost adds days & tray rank."
                )}
              </span>
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={highlightType === "feed"}
              onClick={() => {
                setHighlightType("feed");
                const nextFloor = computeFeedRetargetDailyCost(dailyRetargetCap, feedBaseFloorNgn);
                if (bidPrice < nextFloor) setBidPrice(nextFloor);
              }}
              className={`${styles.highlightTypeCard} ${
                highlightType === "feed" ? styles.highlightTypeCardSelected : ""
              }`}
            >
              <div className={styles.highlightTypeHeader}>
                <strong className={styles.highlightTypeTitle}>
                  {t("hl.feedTitle", "Feed Highlight")} — {formatCurrency(feedBaseFloorNgn)}{t("form.perDay", "/day")}
                </strong>
                <span
                  className={`${styles.highlightTypeRadio} ${
                    highlightType === "feed" ? styles.highlightTypeRadioSelected : ""
                  }`}
                >
                  {highlightType === "feed" ? (
                    <span className={styles.highlightTypeRadioDot} />
                  ) : null}
                </span>
              </div>
              <span className={styles.highlightTypeDesc}>
                {t("hl.feedDesc", "Appears inline in target feeds + tray (Up to 3x/24h on 3x tier).")}
              </span>
            </button>
          </div>

          {highlightType === "feed" && (
            <div className={targetingStyles.retargetSection}>
              <label className={`${styles.fieldLabel} ${targetingStyles.retargetLabel}`}>
                {t("hl.retargetLabel", "Daily Audience Retargets (Max 3/day)")}
              </label>
              <div className={targetingStyles.retargetGrid}>
                {([1, 2, 3] as const).map((tier) => {
                  const tierLocal = computeFeedRetargetDailyCost(tier, feedBaseFloorLocal);
                  const tierNgn = computeFeedRetargetDailyCost(tier, feedBaseFloorNgn);
                  const isSel = dailyRetargetCap === tier;
                  return (
                    <button
                      key={tier}
                      type="button"
                      onClick={() => {
                        setDailyRetargetCap(tier);
                        if (bidPrice < tierNgn) setBidPrice(tierNgn);
                      }}
                      className={`${targetingStyles.durationBtn} ${targetingStyles.retargetBtn} ${
                        isSel ? targetingStyles.durationBtnActive : ""
                      }`}
                    >
                      <strong className={targetingStyles.retargetTierTitle}>{tier}x{t("form.perDay", "/day")}</strong>
                      <span className={targetingStyles.retargetTierPrice}>
                        {currencyCfg.symbol}
                        {tierLocal.toLocaleString(undefined, {
                          minimumFractionDigits: tierLocal % 1 === 0 ? 0 : 2,
                          maximumFractionDigits: 2,
                        })}
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className={`${styles.sectionDescription} ${targetingStyles.retargetNote}`}>
                {t("hl.retargetNote", "3x retarget tier shows up to 3x per 24h.")}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Category Card */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>{t("highlight.categoryInterest", "Category and Interest")}</span>
          <span className={styles.modernSectionBadge}>{interest || t("hl.selectCategory", "Select Category")}</span>
        </div>
        <div className={styles.modernSectionBody}>
          <p className={styles.sectionDescription}>{t("hl.selectCategory", "Select category.")}</p>
          <div className={styles.selectWrapper}>
            <CustomSelect
              value={interest}
              onChange={(val) => setInterest(val)}
              options={interests.map((cat) => ({
                value: cat,
                label: cat,
                icon: null,
              }))}
              placeholder={t("hl.selectCategoryPlaceholder", "-- Search or select target category --")}
            />
          </div>
        </div>
      </div>

      {/* Target Location Card */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>{t("highlight.targetLocation", "Target Location & Coverage")}</span>
          <span className={styles.modernSectionBadge}>
            {province || state || country || t("form.allLocations", "All Locations")}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <LocationSelector
            country={country}
            state={state}
            location={province}
            inputClass={styles.inputBox}
            labelClass={styles.fieldLabel}
            groupClass={styles.formGroup}
            cityLabel="Province"
            onChange={({ country: c, state: s, location: loc }) => {
              setCountry(c);
              setState(s);
              setProvince(loc);
            }}
          />
        </div>
      </div>

      {/* Duration & Start Schedule Card */}
      <NewsTargetingDurationCard
        campaignDays={campaignDays}
        setCampaignDays={setCampaignDays}
        scheduledStartAt={scheduledStartAt}
        setScheduledStartAt={setScheduledStartAt}
      />

      {/* Priority Spotlight Bidding Card */}
      <div
        className={`${styles.modernSectionCard} ${
          isBiddingEnabled ? targetingStyles.biddingCardActive : ""
        }`}
      >
        <div className={styles.modernSectionHeader}>
          <div className={targetingStyles.spotlightHeaderLeft}>
            <div className={targetingStyles.spotlightIconCircle}>
              <TrendingUp size={16} className={targetingStyles.spotlightZapIcon} />
            </div>
            <div className={targetingStyles.spotlightTitleCol}>
              <div className={targetingStyles.spotlightTitleRow}>
                <span className={styles.modernSectionTitle}>{t("highlight.priorityAuction", "Priority Spotlight Auction")}</span>
                <span
                  className={`${styles.modernSectionBadge} ${
                    isBiddingEnabled ? targetingStyles.biddingBadgeActive : ""
                  }`}
                >
                  {isBiddingEnabled ? t("bid.active", "Spotlight Active") : t("bid.standard", "Standard Feed")}
                </span>
              </div>
              <p className={targetingStyles.spotlightSubtitle}>{t("bid.highlightSub", "Bid for top carousel position.")}</p>
            </div>
          </div>

          <label className={targetingStyles.spotlightSwitch} aria-label="Toggle Spotlight Bidding">
            <input
              type="checkbox"
              checked={isBiddingEnabled}
              onChange={(e) => setIsBiddingEnabled(e.target.checked)}
            />
            <span className={targetingStyles.spotlightSlider}></span>
          </label>
        </div>

        <NewsBiddingGuidanceNote
          floorDaily={floorDaily}
          effectiveHighestBid={effectiveHighestBid}
          isUSD={currencyCfg.code === "USD"}
          formatCurrency={formatCurrency}
        />

        <AnimatePresence initial={false}>
          {isBiddingEnabled && (
            <motion.div
              key="news-bidding-panel"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
              className={styles.modernSectionBody}
            >
              <NewsTargetingBiddingPanel
                interest={interest}
                highlightType={highlightType}
                floorDaily={floorDaily}
                effectiveHighestBid={effectiveHighestBid}
                effectiveBidRate={effectiveBidRate}
                isUSD={currencyCfg.code === "USD"}
                setBidPrice={setBidPrice}
                formatCurrency={formatCurrency}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Always-Visible Highlight Cost Summary (outside Priority Bidding) */}
      <div className={targetingStyles.spotlightCalcSummary} data-testid="highlight-cost-summary">
        <div className={targetingStyles.spotlightCalcRow}>
          <span>{t("highlight.placement", "Placement")}</span>
          <strong>
            {highlightType === "feed"
              ? `Feed (${dailyRetargetCap}x${t("form.perDay", "/day")})`
              : t("hl.flashTitle", "Flash Highlights")}
          </strong>
        </div>
        <div className={targetingStyles.spotlightCalcRow}>
          <span>{t("highlight.duration", "Duration")}</span>
          <strong>
            {daysCount} {daysCount === 1 ? t("form.day", "day") : t("form.days", "days")}
          </strong>
        </div>
        <div className={targetingStyles.spotlightCalcRow}>
          <span>{isBiddingEnabled ? t("bid.dailyBidRate", "Daily Bid Rate") : t("highlight.dailyRate", "Daily Rate")}</span>
          <strong>{formatCurrency(effectiveBidRate)}{t("form.perDay", "/day")}</strong>
        </div>
        <div className={`${targetingStyles.spotlightCalcRow} ${targetingStyles.spotlightCalcTotal}`}>
          <span>{t("highlight.totalAmount", "Total Amount")}</span>
          <div className={targetingStyles.spotlightTotalWrap}>
            <RollingCounter
              value={
                currencyCfg.code === "USD"
                  ? Number(((effectiveBidRate * daysCount) / 1500).toFixed(2))
                  : effectiveBidRate * daysCount
              }
              currencyPrefix={currencyCfg.symbol}
              decimals={currencyCfg.code === "USD" ? 2 : 0}
              durationMs={600}
            />
          </div>
        </div>
      </div>

      <div className={styles.stepActionsBetweenTight}>
        <motion.button
          whileTap={{ scale: 0.97 }}
          onClick={() => setStep(2)}
          className={styles.secondaryNavBtn}
        >
          {t("common.back", "Back")}
        </motion.button>
        <motion.button
          whileTap={{ scale: 0.97 }}
          whileHover={{ scale: 1.01 }}
          disabled={!interest}
          onClick={() => setStep(4)}
          className={styles.primaryNavBtn}
        >
          {t("highlight.continuePreview", "Continue to Preview")}
        </motion.button>
      </div>
    </motion.div>
  );
});
