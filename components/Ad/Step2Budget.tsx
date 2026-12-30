"use client";

import React, { useEffect, useState } from "react";
import { Info, AlertCircle, CheckCircle2 } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import Switch from "@/components/ui/Switch";
import LocationSelector from "../LocationSelector";
import type { AdCapacityAssessment } from "@/lib/hooks/useAdCapacityCheck";
import { clampFrequencyCap } from "@/lib/ads/frequencyCap";
import { computeAdCreditReachSummary, type UserAdCreditRecord } from "@/lib/ads/adCredits";
import {
  ATTENTION_PRESETS,
  ATTENTION_SLIDER_MAX_POS,
  attentionsToSliderPos,
  sliderPosToAttentions,
} from "./adStageHelpers";
import { AdFormSelections, normalizePrivacySafeCapacity } from "./types";
import Step2DemographicsCard from "./Step2DemographicsCard";
import Step2ScheduleAndFrequency from "./Step2ScheduleAndFrequency";
import styles from "./page.module.css";
import step2Styles from "./Step2Budget.module.css";

interface Step2BudgetProps {
  formSelections: AdFormSelections;
  setFormSelections: React.Dispatch<React.SetStateAction<AdFormSelections>>;
  userProfile: {
    mutual_count: number;
    mutuals: string[];
    last_mutual_spent?: string;
    balance: number;
  } | null;
  toggleEmploymentStatus: (val: string) => void;
  capacity?: AdCapacityAssessment | null;
  checkingCapacity?: boolean;
  onRetryCapacity?: () => void;
  hasSetAttentions?: boolean;
  onAttentionsTouched?: () => void;
  adCredit?: UserAdCreditRecord | null;
  useAdCredit?: boolean;
  onToggleUseAdCredit?: (next: boolean) => void;
  /** Optional layout flags used when composing the 4-stage Studio flow. */
  hideDemographics?: boolean;
  hideLocation?: boolean;
  hideInlineCapacity?: boolean;
  onlyLocation?: boolean;
}

export default function Step2Budget({
  formSelections,
  setFormSelections,
  userProfile,
  toggleEmploymentStatus,
  capacity,
  checkingCapacity,
  onRetryCapacity,
  hasSetAttentions = true,
  onAttentionsTouched,
  adCredit = null,
  useAdCredit = false,
  onToggleUseAdCredit,
  hideDemographics = false,
  hideLocation = false,
  hideInlineCapacity = false,
  onlyLocation = false,
}: Step2BudgetProps) {
  const creditReach = adCredit
    ? computeAdCreditReachSummary({
        totalAttentions: Number(adCredit.total_attentions),
        frequencyCap: Number(adCredit.frequency_cap),
        campaignDays: Number(adCredit.campaign_days),
      })
    : null;
  const { t } = useI18n();
  const [freqInputText, setFreqInputText] = useState<string>(
    String(clampFrequencyCap(formSelections.userFrequencyCap, 1))
  );
  const [daysInputText, setDaysInputText] = useState<string>(
    String(Math.min(90, Math.max(1, Number(formSelections.campaignDays) || 1)))
  );

  useEffect(() => {
    const normalized = clampFrequencyCap(formSelections.userFrequencyCap, 1);
    setFreqInputText((prev) => {
      const parsed = parseInt(prev, 10);
      return Number.isFinite(parsed) && parsed === normalized
        ? prev
        : String(normalized);
    });
  }, [formSelections.userFrequencyCap]);

  useEffect(() => {
    const normalized = Math.min(
      90,
      Math.max(1, Number(formSelections.campaignDays) || 1)
    );
    setDaysInputText((prev) => {
      const parsed = parseInt(prev, 10);
      return Number.isFinite(parsed) && parsed === normalized
        ? prev
        : String(normalized);
    });
  }, [formSelections.campaignDays]);

  const handleSetFrequencyCap = (nextCap: number) => {
    const normalized = clampFrequencyCap(nextCap, 1);
    setFreqInputText(String(normalized));
    setFormSelections((prev) => ({
      ...prev,
      userFrequencyCap: normalized,
    }));
  };

  const safeCap = hasSetAttentions ? normalizePrivacySafeCapacity(capacity) : null;
  const isCreditMode = Boolean(useAdCredit && adCredit);
  const isTelemetryOffline = Boolean(safeCap && !safeCap.telemetryAvailable);
  const boxVariant =
    !safeCap || isTelemetryOffline
      ? ""
      : safeCap.availability === "unavailable"
      ? styles.capacityStatusUnavailable
      : safeCap.availability === "tight"
      ? styles.capacityStatusTight
      : styles.capacityStatusAvailable;
  const badgeVariant =
    safeCap?.availability === "unavailable"
      ? styles.capacityBadgeUnavailable
      : safeCap?.availability === "tight"
      ? styles.capacityBadgeTight
      : styles.capacityBadgeAvailable;

  const formatPresetLabel = (val: number) =>
    val >= 1_000 ? `${val / 1_000}K` : String(val);

  const locationCard = (
    <div className={styles.modernSectionCard}>
      <div className={styles.modernSectionHeader}>
        <span className={styles.modernSectionTitle}>{t("ad.targetLocation", "Target Location")}</span>
        <span className={styles.modernSectionBadge}>
          {formSelections.targetLocations && formSelections.targetLocations.length > 0
            ? formatUiTemplate(t("ad.locationsCount", "{count} locations"), {
                count: formSelections.targetLocations.length,
              })
            : formSelections.state ||
              formSelections.country ||
              t("form.allLocations", "All locations")}
        </span>
      </div>
      <div className={styles.modernSectionBody}>
        <LocationSelector
          country={formSelections.country}
          state={formSelections.state}
          location={formSelections.province}
          multiLocation={true}
          multiLocations={formSelections.targetLocations || []}
          onChange={({ country, state, location, multiLocations }) =>
            setFormSelections((prev) => ({
              ...prev,
              country: country || "",
              state: state || "",
              province:
                multiLocations && multiLocations.length > 0
                  ? multiLocations.join("; ")
                  : location || "",
              targetLocations: multiLocations || [],
            }))
          }
          cityLabel="City / LGA / District"
        />

        {!hideInlineCapacity &&
          hasSetAttentions &&
          (Boolean(formSelections.country) ||
            Boolean(formSelections.state) ||
            Boolean(formSelections.province) ||
            (formSelections.targetLocations && formSelections.targetLocations.length > 0)) &&
          (checkingCapacity && !safeCap ? (
            <div className={step2Styles.capacityCheckingPill}>
              <Info size={14} />
              <span>{t("ad.checkingAvailability", "Checking reach for this location...")}</span>
            </div>
          ) : safeCap ? (
            <div
              className={`${styles.capacityStatusBox} ${boxVariant}`}
              role="status"
              aria-live="polite"
            >
              <div className={styles.capacityStatusHeaderRow}>
                {!isTelemetryOffline ? (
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
                ) : (
                  <span className={styles.capacityOfflineLabel}>
                    <Info size={14} />
                    <span>{t("ad.availCheck", "Location Reach")}</span>
                  </span>
                )}
                {checkingCapacity && (
                  <span className={styles.capacityUpdatingText}>
                    {t("common.updating", "Updating...")}
                  </span>
                )}
              </div>
              <span>
                {isTelemetryOffline
                  ? safeCap.message
                  : safeCap.locationAdvice ||
                    (safeCap.availability === "available"
                      ? "Reach available here."
                      : safeCap.message)}
              </span>
            </div>
          ) : null)}
      </div>
    </div>
  );

  if (onlyLocation) {
    return locationCard;
  }

  return (
    <>
      {!hideDemographics && (
        <Step2DemographicsCard
          formSelections={formSelections}
          setFormSelections={setFormSelections}
          toggleEmploymentStatus={toggleEmploymentStatus}
        />
      )}

      {/* Budget & Delivery */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>
            {t("ad.budgetAndDelivery", "Budget & Delivery")}
          </span>
          <span className={styles.modernSectionBadge}>
            {formSelections.impressions.toLocaleString()} attentions ·{" "}
            {formSelections.campaignDays}d
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          {adCredit && creditReach && (
            <div
              className={`${styles.capacityStatusBox} ${styles.capacityStatusAvailable}`}
              style={{ marginBottom: 14 }}
            >
              <div className={styles.capacityStatusHeaderRow}>
                <span className={`${styles.capacityBadgePill} ${styles.capacityBadgeAvailable}`}>
                  <CheckCircle2 size={12} />
                  <span>Free Ad Credit</span>
                </span>
                <label className={step2Styles.creditSwitchLabel}>
                  <span>Use credit on this ad</span>
                  <Switch
                    size="sm"
                    checked={Boolean(useAdCredit)}
                    onChange={(next) => onToggleUseAdCredit?.(next)}
                    ariaLabel="Use free ad credit on this ad"
                  />
                </label>
              </div>
              <span>
                {creditReach.totalAttentions.toLocaleString()} attentions ·{" "}
                {creditReach.frequencyCap}x frequency cap · {creditReach.campaignDays} day
                {creditReach.campaignDays === 1 ? "" : "s"} (~
                {creditReach.estimatedUniqueReach.toLocaleString()} unmonetized users).
              </span>
              <p className={styles.capacityGuidanceText}>
                One-time, single ad (must be exhausted at once). Shown exclusively to unmonetized users. Non-withdrawable.
                {adCredit.expires_at
                  ? ` Expires ${new Date(adCredit.expires_at).toLocaleDateString("en-US", {
                      month: "short",
                      day: "numeric",
                      year: "numeric",
                      timeZone: "UTC",
                    })}.`
                  : ""}
              </p>
            </div>
          )}
          <fieldset
            disabled={Boolean(useAdCredit && adCredit)}
            className={`${step2Styles.budgetFieldset} ${
              useAdCredit && adCredit ? step2Styles.budgetFieldsetDisabled : ""
            }`}
          >
            <div className={styles.formGroup}>
              <div className={step2Styles.freqHeaderRow}>
                <label
                  htmlFor="impression-input"
                  className={`${step2Styles.labelBlock} ${styles.fieldLabelBold} ${step2Styles.labelNoMargin}`}
                >
                  {t("ad.targetAttentions", "Target Attentions")}
                </label>
                <span className={step2Styles.freqValueBadge}>
                  {(formSelections.impressions || 0).toLocaleString()}
                </span>
              </div>
              <div className={step2Styles.impressionStack}>
                <input
                  type="range"
                  id="impression"
                  min={0}
                  max={ATTENTION_SLIDER_MAX_POS}
                  step={1}
                  value={attentionsToSliderPos(formSelections.impressions || 100)}
                  onChange={(e) => {
                    onAttentionsTouched?.();
                    setFormSelections((prev) => ({
                      ...prev,
                      impressions: sliderPosToAttentions(Number(e.target.value)),
                    }));
                  }}
                  className={step2Styles.impressionSliderFull}
                  aria-label="Target attentions slider"
                />
                <div className={step2Styles.freqPresetRow}>
                  {ATTENTION_PRESETS.map((preset) => {
                    const active = formSelections.impressions === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          onAttentionsTouched?.();
                          setFormSelections((prev) => ({
                            ...prev,
                            impressions: preset,
                          }));
                        }}
                        className={`${step2Styles.freqPresetBtn} ${
                          active ? step2Styles.freqPresetBtnActive : ""
                        }`}
                      >
                        {formatPresetLabel(preset)}
                      </button>
                    );
                  })}
                </div>
                <div className={step2Styles.impressionInputRow}>
                  <span className={step2Styles.impressionInputLabel}>
                    Or enter exact (100 – 5M)
                  </span>
                  <input
                    type="number"
                    id="impression-input"
                    min={100}
                    max={5000000}
                    value={formSelections.impressions || ""}
                    onChange={(e) => {
                      onAttentionsTouched?.();
                      const raw = e.target.value;
                      if (raw === "") {
                        setFormSelections((prev) => ({
                          ...prev,
                          impressions: 0,
                        }));
                        return;
                      }
                      let val = parseInt(raw, 10);
                      if (isNaN(val)) val = 0;
                      if (val > 5000000) val = 5000000;
                      setFormSelections((prev) => ({
                        ...prev,
                        impressions: val,
                      }));
                    }}
                    className={step2Styles.impressionInput}
                  />
                </div>
                <p className={step2Styles.hintText}>
                  {t("ad.minAttentionsHint", "Minimum 100 attentions.")}
                </p>

                {!hideInlineCapacity && !isCreditMode && hasSetAttentions && checkingCapacity && !capacity && (
                  <div className={step2Styles.capacityCheckingPill}>
                    <Info size={14} />
                    <span>{t("ad.checkingAvailability", "Checking audience availability...")}</span>
                  </div>
                )}

                {!hideInlineCapacity && !isCreditMode && safeCap && (
                  <div
                    className={`${styles.capacityStatusBox} ${boxVariant}`}
                    role="status"
                    aria-live="polite"
                  >
                    <div className={styles.capacityStatusHeaderRow}>
                      {!isTelemetryOffline ? (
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
                      ) : (
                        <span className={styles.capacityOfflineLabel}>
                          <Info size={14} />
                          <span>{t("ad.availCheck", "Availability Check")}</span>
                        </span>
                      )}

                      <div className={styles.capacityHeaderActions}>
                        {checkingCapacity && (
                          <span className={styles.capacityUpdatingText}>
                            {t("common.updating", "Updating...")}
                          </span>
                        )}
                        {isTelemetryOffline && onRetryCapacity && !checkingCapacity && (
                          <button
                            type="button"
                            onClick={onRetryCapacity}
                            className={styles.capacityRetryBtn}
                          >
                            {t("common.retry", "Retry")}
                          </button>
                        )}
                      </div>
                    </div>

                    <span>{safeCap.message}</span>
                    {safeCap.actionableGuidance && (
                      <p className={styles.capacityGuidanceText}>
                        {safeCap.actionableGuidance}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className={styles.formGroup}>
              <label
                className={`${step2Styles.labelBlock} ${styles.fieldLabelBold}`}
              >
                {t("ad.durationDays", "Duration (Days)")}
              </label>
              <input
                type="number"
                min={1}
                max={90}
                value={daysInputText}
                onChange={(e) => {
                  const raw = e.target.value;
                  setDaysInputText(raw);
                  if (raw.trim() === "") return;
                  const val = parseInt(raw, 10);
                  if (!Number.isFinite(val)) return;
                  const nextDays = Math.min(90, Math.max(1, val));
                  if (val > 90) {
                    setDaysInputText(String(nextDays));
                  }
                  setFormSelections((prev) => ({
                    ...prev,
                    campaignDays: nextDays,
                  }));
                }}
                onBlur={() => {
                  const val = parseInt(daysInputText, 10);
                  const normalized = Number.isFinite(val)
                    ? Math.min(90, Math.max(1, val))
                    : 1;
                  setDaysInputText(String(normalized));
                  setFormSelections((prev) => ({
                    ...prev,
                    campaignDays: normalized,
                  }));
                }}
                className={`${styles.inputBox} ${step2Styles.daysCompactInput}`}
                placeholder="e.g. 5"
              />
              <p className={step2Styles.hintText}>
                {formatUiTemplate(t("ad.dailyPaceHint", "Daily pace: ~{count} attentions/day"), {
                  count: Math.ceil(
                    (formSelections.impressions || 0) / formSelections.campaignDays
                  ).toLocaleString(),
                })}
              </p>
            </div>

            <Step2ScheduleAndFrequency
              formSelections={formSelections}
              setFormSelections={setFormSelections}
              freqInputText={freqInputText}
              setFreqInputText={setFreqInputText}
              handleSetFrequencyCap={handleSetFrequencyCap}
            />
          </fieldset>
        </div>
      </div>

      {/* Growth Controls: Mutual+ & Bookmarks (unified Switch rows) */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>{t("ad.mutualNetwork", "Mutual & Bookmarks")}</span>
          <span className={styles.modernSectionBadge}>
            {formSelections.displayMutualButton
              ? t("ad.mutualEnabled", "Mutual+ Enabled")
              : formSelections.allowBookmark !== false
              ? t("ad.bookmarksOn", "Bookmark On")
              : t("form.optional", "Optional")}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <div className={step2Styles.switchRowCard}>
            <div className={step2Styles.switchRowText}>
              <span className={step2Styles.switchRowTitle}>
                Mutual+ follow button
              </span>
              <span className={step2Styles.inputFieldSubtext}>
                Allow viewers to add you as a mutual directly from this ad.
              </span>
            </div>
            <Switch
              checked={formSelections.displayMutualButton}
              onChange={(checked) =>
                setFormSelections((prev) => ({
                  ...prev,
                  displayMutualButton: checked,
                }))
              }
              ariaLabel={t("ad.enableMutual", "Enable Mutual+ button on this ad")}
            />
          </div>

          {formSelections.displayMutualButton &&
            userProfile &&
            userProfile.mutual_count > 0 && (
              <div className={step2Styles.mutualActivatedBox}>
                <strong className={step2Styles.mutualActivatedTitle}>
                  {t("ad.freeMutualsTitle", "Free Mutuals Applied")}
                </strong>
                <span className={step2Styles.mutualActivatedHint}>
                  {formatUiTemplate(
                    t("ad.freeMutualsDesc", "Includes {mutuals} mutuals free. Total target: {total} attentions."),
                    {
                      mutuals: userProfile.mutual_count.toLocaleString(),
                      total: (formSelections.impressions + userProfile.mutual_count).toLocaleString(),
                    }
                  )}
                </span>
              </div>
            )}

          <div className={step2Styles.switchRowCard}>
            <div className={step2Styles.switchRowText}>
              <span className={step2Styles.switchRowTitle}>
                {t("ad.allowBookmark", "Allow viewers to bookmark this ad")}
              </span>
              <span
                id="bookmark-allow-subtext"
                className={step2Styles.inputFieldSubtext}
              >
                Follow up with viewers who save your ad, with gentle 24h feed reminders at no extra cost.
              </span>
              <details className={step2Styles.bookmarkMoreDetails}>
                <summary className={step2Styles.bookmarkMoreSummary}>How it works</summary>
                <p className={step2Styles.bookmarkMoreBody}>
                  {t(
                    "ad.allowBookmarkSub",
                    "Turn ad saves into sales-closing opportunities. You can send messages from your ad manager to anyone who bookmarks your ad, connecting you directly with a high-intent audience to guide them toward any action you desire. Saved ads also resurface gently in viewers' feeds once every 24 hours (spaced evenly across their saved list) so bookmarks never turn into a graveyard, giving you extra exposure at no extra cost."
                  )}
                </p>
              </details>
            </div>
            <Switch
              checked={formSelections.allowBookmark !== false}
              onChange={(checked) =>
                setFormSelections((prev) => ({
                  ...prev,
                  allowBookmark: checked,
                }))
              }
              ariaLabel={t("ad.allowBookmark", "Allow viewers to bookmark this ad")}
              ariaDescribedBy="bookmark-allow-subtext"
            />
          </div>
        </div>
      </div>

      {!hideLocation && locationCard}
    </>
  );
}
