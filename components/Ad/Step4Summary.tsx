"use client";

import React from "react";
import dynamic from "next/dynamic";
import { AlertCircle, CheckCircle2, Info } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import type { AdCapacityAssessment } from "@/lib/hooks/useAdCapacityCheck";
import { computeAudienceDailyViewSummary } from "@/lib/ads/frequencyCap";
import { isCtaButtonAllowedForCategory } from "@/lib/ads/ctaRestrictions";
import { formatSavedAudienceLabel } from "@/lib/ads/savedAudience";
import type { UserAdCreditRecord } from "@/lib/ads/adCredits";
import { AdFormSelections, normalizePrivacySafeCapacity } from "./types";
import baseStyles from "./page.module.css";
import summaryStyles from "./Step4And5SummaryLaunch.module.css";

const styles = { ...baseStyles, ...summaryStyles };

const AttentionMarketTicker = dynamic(() => import("./AttentionMarketTicker"), { ssr: false });

interface Step4SummaryProps {
  formSelections: AdFormSelections;
  adType: string;
  country?: string | null;
  userProfile: {
    mutual_count: number;
    mutuals: string[];
    last_mutual_spent?: string;
    balance: number;
  } | null;
  formatCurrency: (amount: number | string) => string;
  calculateTotalCostPerImpression: () => number;
  calculateTotalCost: () => number;
  isBiddingEnabled: boolean;
  setIsBiddingEnabled: (val: boolean) => void;
  bidPrice: number;
  setBidPrice: (val: number) => void;
  capacity?: AdCapacityAssessment | null;
  showSavedAudience?: boolean;
  adCredit?: UserAdCreditRecord | null;
  /** Optional jump callback rendering inline Edit hairline links on Review sections. */
  onEditStage?: (stage: number) => void;
  /** Hides the auction widget when placed in Stage 2 (Budget & Schedule). */
  hideBidding?: boolean;
  /** Hides duplicate inline capacity status inside cost card when Studio Rail displays it. */
  hideInlineCapacity?: boolean;
  /** Hides the right-column pricing card on desktop when the Studio Rail ledger already displays totals. */
  hidePricingCardOnDesktop?: boolean;
}

export default function Step4Summary({
  formSelections,
  adType,
  country,
  userProfile,
  formatCurrency,
  calculateTotalCostPerImpression,
  calculateTotalCost,
  isBiddingEnabled,
  setIsBiddingEnabled,
  bidPrice,
  setBidPrice,
  capacity,
  showSavedAudience = true,
  adCredit = null,
  onEditStage,
  hideBidding = false,
  hideInlineCapacity = false,
  hidePricingCardOnDesktop = false,
}: Step4SummaryProps) {
  const { t } = useI18n();
  const effectiveTargetAttentions =
    formSelections.displayMutualButton && userProfile && userProfile.mutual_count > 0
      ? formSelections.impressions + userProfile.mutual_count
      : formSelections.impressions;
  const dailySummary = computeAudienceDailyViewSummary(
    effectiveTargetAttentions,
    formSelections.campaignDays,
    formSelections.userFrequencyCap
  );

  return (
    <div className={styles.summaryContainer}>
      <div className={styles.summaryHeader}>
        <h2 className={styles.summaryTitle}>{t("ad.summaryTitle", "Campaign Summary")}</h2>
      </div>

      <div className={`${styles.summaryGrid} ${hidePricingCardOnDesktop ? styles.summaryGridSingleDesktop : ""}`}>
        {/* Left Column: Configuration details */}
        <div className={styles.summarySection}>
          <div className={styles.reviewSectionHeadRow}>
            <h3 className={styles.sectionTitle}>{t("ad.targetingDetails", "Targeting Details")}</h3>
            {onEditStage && (
              <button type="button" className={styles.reviewEditBtn} onClick={() => onEditStage(0)}>
                Edit
              </button>
            )}
          </div>
          <div className={styles.detailsList}>
            <div className={styles.detailsRow}>
              <span className={styles.detailsKey}>{t("ad.reviewAudience", "Audience")}</span>
              <span className={styles.detailsVal}>{t("ad.reviewTargeted", "Targeted")}</span>
            </div>
            {showSavedAudience && formSelections.retargetSpec && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>Saved audience</span>
                <span className={styles.detailsVal}>
                  {formatSavedAudienceLabel(formSelections.retargetSpec)}
                </span>
              </div>
            )}

            {formSelections.gender && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>{t("ad.gender", "Gender")}</span>
                <span className={styles.detailsVal}>
                  {formSelections.gender === "male"
                    ? t("ad.genderMale", "Male")
                    : formSelections.gender === "female"
                    ? t("ad.genderFemale", "Female")
                    : formSelections.gender.charAt(0).toUpperCase() + formSelections.gender.slice(1)}
                </span>
              </div>
            )}
            {formSelections.ageRange && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>{t("ad.reviewAgeRange", "Age range")}</span>
                <span className={styles.detailsVal}>
                  {formSelections.ageRange[0]} – {formSelections.ageRange[1]} {t("ad.yrsSuffix", "yrs")}
                </span>
              </div>
            )}
            {(formSelections.country || formSelections.state || formSelections.province) && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>{t("ad.reviewLocation", "Location")}</span>
                <span className={styles.detailsVal}>
                  {[formSelections.province, formSelections.state, formSelections.country]
                    .filter(Boolean)
                    .join(", ")}
                </span>
              </div>
            )}
            {formSelections.industry.length > 0 && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>{t("ad.reviewIndustries", "Industries")}</span>
                <span className={styles.detailsVal}>{formSelections.industry.join(", ")}</span>
              </div>
            )}
            {formSelections.interest.length > 0 && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>{t("ad.reviewInterests", "Interests")}</span>
                <span className={styles.detailsVal}>{formSelections.interest.join(", ")}</span>
              </div>
            )}
            {formSelections.behavior.length > 0 && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>{t("ad.reviewBehaviors", "Behaviors")}</span>
                <span className={styles.detailsVal}>{formSelections.behavior.join(", ")}</span>
              </div>
            )}
            {formSelections.lifestyle.length > 0 && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>{t("ad.reviewLifestyles", "Lifestyles")}</span>
                <span className={styles.detailsVal}>{formSelections.lifestyle.join(", ")}</span>
              </div>
            )}
            {formSelections.personality.length > 0 && (
              <div className={styles.detailsRow}>
                <span className={styles.detailsKey}>{t("ad.reviewTraits", "Traits")}</span>
                <span className={styles.detailsVal}>{formSelections.personality.join(", ")}</span>
              </div>
            )}
          </div>

          <div className={`${styles.reviewSectionHeadRow} ${styles.sectionTitleMt}`}>
            <h3 className={styles.sectionTitle}>{t("ad.deliveryControls", "Delivery Controls")}</h3>
            {onEditStage && (
              <button type="button" className={styles.reviewEditBtn} onClick={() => onEditStage(1)}>
                Edit
              </button>
            )}
          </div>
          <div className={styles.detailsList}>
            <div className={styles.detailsRow}>
              <span className={styles.detailsKey}>{t("ad.reviewDuration", "Duration")}</span>
              <span className={styles.detailsVal}>
                {formSelections.campaignDays}{" "}
                {formSelections.campaignDays > 1 ? t("form.days", "days") : t("form.day", "day")}
              </span>
            </div>
            <div className={styles.detailsRow}>
              <span className={styles.detailsKey}>{t("ad.frequencyCap", "Frequency cap")}</span>
              <span className={styles.detailsVal}>
                {dailySummary.frequencyCap.toLocaleString()}x {t("ad.perUser", "/ user")}
              </span>
            </div>
            <div className={styles.detailsRow}>
              <span className={styles.detailsKey}>{t("ad.estDailyDelivery", "Est. daily delivery")}</span>
              <span className={styles.detailsVal}>
                ~{dailySummary.approxDailyAttentions.toLocaleString()}{t("ad.perDayUnit", "/day")}
              </span>
            </div>
            <div className={styles.detailsRow}>
              <span className={styles.detailsKey}>{t("ad.maxPerViewer", "Max per viewer / day")}</span>
              <span className={styles.detailsVal}>
                ~{dailySummary.maxViewsPerViewerPerDay.toLocaleString()}{t("ad.perDayUnit", "/day")}
              </span>
            </div>
            <div className={styles.detailsRow}>
              <span className={styles.detailsKey}>{t("ad.minUniqueAudience", "Min. unique audience")}</span>
              <span className={styles.detailsVal}>
                ~{dailySummary.minUniqueAudience.toLocaleString()} {t("ad.viewersUnit", "viewers")}
              </span>
            </div>
          </div>

          {adType === "product_sales" ? (
            <>
              <div className={`${styles.reviewSectionHeadRow} ${styles.sectionTitleMt}`}>
                <h3 className={styles.sectionTitle}>{t("ad.productDetails", "Product Details")}</h3>
                {onEditStage && (
                  <button type="button" className={styles.reviewEditBtn} onClick={() => onEditStage(2)}>
                    Edit
                  </button>
                )}
              </div>
              <div className={styles.detailsList}>
                <div className={styles.detailsRow}>
                  <span className={styles.detailsKey}>{t("ad.reviewProductName", "Product name")}</span>
                  <span className={styles.detailsVal}>{formSelections.productName}</span>
                </div>
                <div className={styles.detailsRow}>
                  <span className={styles.detailsKey}>{t("ad.reviewProductPrice", "Product price")}</span>
                  <span className={styles.detailsVal}>{formatCurrency(formSelections.productPrice)}</span>
                </div>
                {formSelections.productCtaLink && (
                  <div className={styles.detailsRow}>
                    <span className={styles.detailsKey}>{t("ad.reviewCtaAction", "CTA action")}</span>
                    <span className={styles.detailsVal}>
                      {formSelections.productCtaType} ·{" "}
                      <span className={styles.ctaLinkMuted}>{formSelections.productCtaLink}</span>
                    </span>
                  </div>
                )}
              </div>
            </>
          ) : (
            isCtaButtonAllowedForCategory(adType, "website") &&
            formSelections.productCtaLink && (
              <>
                <div className={`${styles.reviewSectionHeadRow} ${styles.sectionTitleMt}`}>
                  <h3 className={styles.sectionTitle}>{t("ad.callToAction", "Call to Action")}</h3>
                  {onEditStage && (
                    <button type="button" className={styles.reviewEditBtn} onClick={() => onEditStage(2)}>
                      Edit
                    </button>
                  )}
                </div>
                <div className={styles.detailsList}>
                  <div className={styles.detailsRow}>
                    <span className={styles.detailsKey}>{t("ad.reviewButton", "Button")}</span>
                    <span className={styles.detailsVal}>{formSelections.productCtaType || "Comment"}</span>
                  </div>
                  <div className={styles.detailsRow}>
                    <span className={styles.detailsKey}>{t("ad.reviewTargetUrl", "Target URL")}</span>
                    <span className={styles.detailsVal}>
                      <span className={styles.ctaLinkMuted}>{formSelections.productCtaLink}</span>
                    </span>
                  </div>
                </div>
              </>
            )
          )}

          {formSelections.adActionButtons.includes("poll") && (
            <>
              <h3 className={`${styles.sectionTitle} ${styles.sectionTitleMt}`}>{t("ad.pollTitle", "Interactive Poll CTA")}</h3>
              <div className={styles.detailsList}>
                <div className={styles.detailsRow}>
                  <span className={styles.detailsKey}>{t("ad.reviewQuestion", "Question")}</span>
                  <span className={styles.detailsVal}>{formSelections.pollQuestion || "—"}</span>
                </div>
                {(formSelections.pollOptions || [])
                  .map((o) => o.trim())
                  .filter(Boolean)
                  .slice(0, 5)
                  .map((opt, idx) => (
                    <div key={`summary-poll-opt-${idx}`} className={styles.detailsRow}>
                      <span className={styles.detailsKey}>{t("ad.reviewOption", "Option")} {idx + 1}</span>
                      <span className={styles.detailsVal}>{opt}</span>
                    </div>
                  ))}
              </div>
            </>
          )}
        </div>

        {/* Right Column: Pricing breakdown (Stripe Invoice/Receipt Card) */}
        <div className={`${styles.costCard} ${hidePricingCardOnDesktop ? styles.costCardMobileOnly : ""}`}>
          <h3 className={styles.costCardTitle}>{t("ad.pricing", "Pricing")}</h3>

          <div className={styles.costRows}>
            <div className={styles.costRow}>
              <span className={styles.costKey}>{t("ad.reviewPaidAttentions", "Paid attentions")}</span>
              <span className={styles.costVal}>
                {formSelections.impressions.toLocaleString()}
              </span>
            </div>

            {formSelections.displayMutualButton && userProfile && userProfile.mutual_count > 0 && (
              <div className={`${styles.costRow} ${styles.costRowGreen}`}>
                <span className={`${styles.costKey} ${styles.costKeyGreen}`}>{t("ad.reviewFreeMutuals", "Free mutuals")}</span>
                <span className={styles.costVal}>+{userProfile.mutual_count.toLocaleString()}</span>
              </div>
            )}

            <div className={styles.divider}></div>

            <div className={styles.costRow}>
              <span className={styles.costKey}>{t("ad.reviewTotalTarget", "Total target attentions")}</span>
              <span className={`${styles.costVal} ${styles.costValBold}`}>
                {(formSelections.displayMutualButton && userProfile && userProfile.mutual_count > 0
                  ? formSelections.impressions + userProfile.mutual_count
                  : formSelections.impressions
                ).toLocaleString()}
              </span>
            </div>

            <div className={styles.costRow}>
              <span className={styles.costKey}>{t("ad.reviewBookmarks", "Bookmarks")}</span>
              <span className={styles.costVal}>
                {formSelections.allowBookmark !== false
                  ? t("ad.reviewBookmarksOn", "Enabled")
                  : t("ad.bookmarksOff", "Disabled")}
              </span>
            </div>
            <div className={styles.costRow}>
              <span className={styles.costKey}>{t("ad.reviewRatePerAttn", "Rate / attention")}</span>
              <span className={styles.costVal}>{formatCurrency(calculateTotalCostPerImpression())}</span>
            </div>
          </div>

          <div className={styles.totalSection}>
            <span className={styles.totalLabel}>{t("ad.reviewTotalCost", "Total cost")}</span>
            <span className={styles.totalAmount}>{formatCurrency(calculateTotalCost())}</span>
          </div>

          {(() => {
            if (hideInlineCapacity) return null;
            const safeCap = normalizePrivacySafeCapacity(capacity);
            if (!safeCap) return null;
            const boxVariant = !safeCap.telemetryAvailable
              ? ""
              : safeCap.availability === "unavailable"
              ? styles.capacityStatusUnavailable
              : safeCap.availability === "tight"
              ? styles.capacityStatusTight
              : styles.capacityStatusAvailable;
            const badgeVariant =
              safeCap.availability === "unavailable"
                ? styles.capacityBadgeUnavailable
                : safeCap.availability === "tight"
                ? styles.capacityBadgeTight
                : styles.capacityBadgeAvailable;

            return (
              <div
                className={`${styles.capacityStatusBox} ${styles.capacityBoxSpacedTop} ${boxVariant}`}
                role="status"
                aria-live="polite"
              >
                {safeCap.telemetryAvailable && (
                  <div className={styles.capacityStatusHeaderRow}>
                    <span className={`${styles.capacityBadgePill} ${badgeVariant}`}>
                      {safeCap.availability === "unavailable" ? (
                        <AlertCircle size={12} />
                      ) : safeCap.availability === "tight" ? (
                        <Info size={12} />
                      ) : (
                        <CheckCircle2 size={12} />
                      )}
                      <span>{safeCap.badgeLabel}</span>
                    </span>
                  </div>
                )}
                <span>{safeCap.message}</span>
                {safeCap.actionableGuidance && (
                  <p className={styles.capacityGuidanceText}>{safeCap.actionableGuidance}</p>
                )}
              </div>
            );
          })()}
        </div>
      </div>

      {/* Attention Economy Bidding Market Ticker (disabled for free ad-credit campaigns) */}
      {!hideBidding &&
        (adCredit ? (
          <div
            className={`${styles.capacityStatusBox} ${styles.capacityBoxSpacedTop} ${styles.capacityStatusAvailable}`}
            role="status"
          >
            <div className={styles.capacityStatusHeaderRow}>
              <span className={`${styles.capacityBadgePill} ${styles.capacityBadgeAvailable}`}>
                <Info size={12} />
                <span>Free Ad Credit Mode</span>
              </span>
            </div>
            <span>
              Ad credits cannot be boosted, use bidding, or be combined with ad funds (₦0, shown exclusively to unmonetized users).
            </span>
          </div>
        ) : (
          <AttentionMarketTicker
            selectedCategory={adType}
            country={country}
            isBiddingEnabled={isBiddingEnabled}
            onToggleBidding={setIsBiddingEnabled}
            bidPrice={bidPrice}
            onBidPriceChange={setBidPrice}
            impressions={formSelections.impressions}
          />
        ))}
    </div>
  );
}
