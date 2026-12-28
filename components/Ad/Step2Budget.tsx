"use client";

import React, { useEffect, useState } from "react";
import { Info, AlertCircle, CheckCircle2 } from "lucide-react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import LocationSelector from "../LocationSelector";
import type { AdCapacityAssessment } from "@/lib/hooks/useAdCapacityCheck";
import { clampFrequencyCap } from "@/lib/ads/frequencyCap";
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
}: Step2BudgetProps) {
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

  return (
    <>
      <Step2DemographicsCard
        formSelections={formSelections}
        setFormSelections={setFormSelections}
        toggleEmploymentStatus={toggleEmploymentStatus}
      />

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
          <div className={styles.formGroup}>
            <label
              htmlFor="impression-input"
              className={`${step2Styles.labelBlock} ${styles.fieldLabelBold}`}
            >
              {t("ad.targetAttentions", "Target Attentions")}
            </label>
            <div className={step2Styles.impressionStack}>
              <input
                type="range"
                id="impression"
                min={100}
                max={10000}
                step={1}
                value={Math.max(
                  100,
                  Math.min(10000, formSelections.impressions || 100)
                )}
                onChange={(e) => {
                  onAttentionsTouched?.();
                  setFormSelections((prev) => ({
                    ...prev,
                    impressions: parseInt(e.target.value, 10) || 100,
                  }));
                }}
                className={step2Styles.impressionSliderFull}
              />
              <div className={step2Styles.impressionInputRow}>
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
              <p className={step2Styles.hintText}>{t("ad.minAttentionsHint", "Minimum 100 attentions.")}</p>

              {hasSetAttentions && checkingCapacity && !capacity && (
                <div className={step2Styles.capacityCheckingPill}>
                  <Info size={14} />
                  <span>{t("ad.checkingAvailability", "Checking audience availability...")}</span>
                </div>
              )}

              {safeCap && (
                <div
                  className={`${styles.capacityStatusBox} ${boxVariant}`}
                  role="status"
                  aria-live="polite"
                >
                  <div className={styles.capacityStatusHeaderRow}>
                    {!isTelemetryOffline ? (
                      <span
                        className={`${styles.capacityBadgePill} ${badgeVariant}`}
                      >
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
                      {isTelemetryOffline &&
                        onRetryCapacity &&
                        !checkingCapacity && (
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
              className={styles.inputBox}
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
        </div>
      </div>

      {/* Mutual Network */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>{t("ad.mutualNetwork", "Mutual Network")}</span>
          <span className={styles.modernSectionBadge}>
            {formSelections.displayMutualButton
              ? t("ad.mutualEnabled", "Mutual+ Enabled")
              : t("form.optional", "Optional")}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <label className={step2Styles.mutualLabel}>
            <input
              type="checkbox"
              checked={formSelections.displayMutualButton}
              onChange={(e) =>
                setFormSelections((prev) => ({
                  ...prev,
                  displayMutualButton: e.target.checked,
                }))
              }
            />
            <span>
              {t(
                "ad.enableMutual",
                "Enable \"Mutual+\" button on this ad (allow viewers to add you as mutual)"
              )}
            </span>
          </label>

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
        </div>
      </div>

      {/* Bookmarks & 24h Lead Follow-Up (Default On across all categories) */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>
            {t("ad.bookmarksTitle", "Bookmarks & 24h Reminders")}
          </span>
          <span className={styles.modernSectionBadge}>
            {formSelections.allowBookmark !== false
              ? t("ad.bookmarksOn", "Bookmark On")
              : t("ad.bookmarksOff", "Disabled")}
          </span>
        </div>
        <div className={styles.modernSectionBody}>
          <label
            className={`${step2Styles.mutualLabel} ${step2Styles.bookmarkCheckboxCard}`}
          >
            <input
              type="checkbox"
              aria-describedby="bookmark-allow-subtext"
              checked={formSelections.allowBookmark !== false}
              onChange={(e) =>
                setFormSelections((prev) => ({
                  ...prev,
                  allowBookmark: e.target.checked,
                }))
              }
            />
            <span className={step2Styles.checkboxTextColumn}>
              <span>{t("ad.allowBookmark", "Allow viewers to bookmark this ad")}</span>
              <span
                id="bookmark-allow-subtext"
                className={step2Styles.inputFieldSubtext}
              >
                {t(
                  "ad.allowBookmarkSub",
                  "Turn ad saves into sales-closing opportunities. You can send messages from your ad manager to anyone who bookmarks your ad, connecting you directly with a high-intent audience to guide them toward any action you desire. Saved ads also resurface gently in viewers' feeds once every 24 hours (spaced evenly across their saved list) so bookmarks never turn into a graveyard, giving you extra exposure at no extra cost."
                )}
              </span>
            </span>
          </label>
        </div>
      </div>

      {/* Target Location */}
      <div className={styles.modernSectionCard}>
        <div className={styles.modernSectionHeader}>
          <span className={styles.modernSectionTitle}>{t("ad.targetLocation", "Target Location")}</span>
          <span className={styles.modernSectionBadge}>
            {formSelections.targetLocations &&
            formSelections.targetLocations.length > 0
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
            cityLabel="Province"
          />
        </div>
      </div>
    </>
  );
}
