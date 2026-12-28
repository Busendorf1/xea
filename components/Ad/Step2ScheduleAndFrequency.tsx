"use client";

import React from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import {
  FREQUENCY_CAP_PRESETS,
  FREQUENCY_CAP_SLIDER_MAX_POS,
  MAX_FREQUENCY_CAP,
  MIN_FREQUENCY_CAP,
  clampFrequencyCap,
  computeAudienceDailyViewSummary,
  freqCapToSliderPos,
  sliderPosToFreqCap,
} from "@/lib/ads/frequencyCap";
import { AdFormSelections } from "./types";
import styles from "./page.module.css";
import step2Styles from "./Step2Budget.module.css";

interface Step2ScheduleAndFrequencyProps {
  formSelections: AdFormSelections;
  setFormSelections: React.Dispatch<React.SetStateAction<AdFormSelections>>;
  freqInputText: string;
  setFreqInputText: React.Dispatch<React.SetStateAction<string>>;
  handleSetFrequencyCap: (nextCap: number) => void;
}

export default function Step2ScheduleAndFrequency({
  formSelections,
  setFormSelections,
  freqInputText,
  setFreqInputText,
  handleSetFrequencyCap,
}: Step2ScheduleAndFrequencyProps) {
  const { t } = useI18n();
  const dailySummary = computeAudienceDailyViewSummary(
    formSelections.impressions,
    formSelections.campaignDays,
    formSelections.userFrequencyCap
  );

  const daysCount = Math.max(1, Number(formSelections.campaignDays) || 1);
  const startBase = formSelections.scheduledStartAt
    ? new Date(`${formSelections.scheduledStartAt.slice(0, 10)}T00:00:00`)
    : new Date();
  const validStart = isNaN(startBase.getTime()) ? new Date() : startBase;
  const endDate = new Date(validStart.getTime() + daysCount * 86_400_000);
  const fmt = (d: Date) =>
    d.toLocaleDateString("en-US", {
      weekday: "short",
      month: "short",
      day: "numeric",
      year: "numeric",
    });

  return (
    <>
      <div className={styles.formGroup}>
        <label className={`${step2Styles.labelBlock} ${styles.fieldLabelBold}`}>
          {t("ad.whenStart", "When Ad Should Start")}
        </label>
        <div
          className={`${step2Styles.genderSegmentGroup} ${step2Styles.startModeGroup} ${
            formSelections.scheduledStartAt
              ? step2Styles.genderSegmentGroupSpaced
              : ""
          }`}
        >
          <button
            type="button"
            onClick={() =>
              setFormSelections((prev) => ({
                ...prev,
                scheduledStartAt: "",
              }))
            }
            className={`${step2Styles.genderSegmentBtn} ${
              !formSelections.scheduledStartAt
                ? step2Styles.genderSegmentBtnActive
                : ""
            }`}
          >
            <span>{t("ad.startUponApproval", "Start Upon Approval")}</span>
          </button>
          <button
            type="button"
            onClick={() => {
              const defaultStart = new Date().toISOString().slice(0, 10);
              setFormSelections((prev) => ({
                ...prev,
                scheduledStartAt: prev.scheduledStartAt
                  ? prev.scheduledStartAt.slice(0, 10)
                  : defaultStart,
              }));
            }}
            className={`${step2Styles.genderSegmentBtn} ${
              Boolean(formSelections.scheduledStartAt)
                ? step2Styles.genderSegmentBtnActive
                : ""
            }`}
          >
            <span>{t("ad.pickStartDate", "Pick Start Date (Calendar)")}</span>
          </button>
        </div>

        {formSelections.scheduledStartAt && (
          <div className={step2Styles.scheduleDateWrap}>
            <label
              className={`${step2Styles.scheduleDateLabel} ${styles.fieldLabelBold}`}
            >
              {t("ad.startDay", "Start Day")}
            </label>
            <input
              type="date"
              value={formSelections.scheduledStartAt.slice(0, 10)}
              min={new Date().toISOString().slice(0, 10)}
              onChange={(e) =>
                setFormSelections((prev) => ({
                  ...prev,
                  scheduledStartAt: e.target.value,
                }))
              }
              className={styles.inputBox}
            />
          </div>
        )}

        <div className={step2Styles.scheduleSummaryCard}>
          <div>
            <strong>{t("ad.startDay", "Start Day")}:</strong>{" "}
            {formSelections.scheduledStartAt
              ? fmt(validStart)
              : `${fmt(validStart)} ${t("ad.uponApprovalSuffix", "(Upon Approval)")}`}
          </div>
          <div>
            <strong>{t("ad.endsOn", "Ends On")}:</strong>{" "}
            <span className={step2Styles.scheduleEndDateAccent}>
              {fmt(endDate)}
            </span>{" "}
            <span className={step2Styles.scheduleDurationMuted}>
              {formatUiTemplate(t("ad.durationMeta", "({count} {unit} duration)"), {
                count: daysCount,
                unit: daysCount === 1 ? t("form.day", "day") : t("form.days", "days"),
              })}
            </span>
          </div>
        </div>
      </div>

      <div className={styles.formGroup}>
        <div className={step2Styles.freqHeaderRow}>
          <label
            className={`${step2Styles.labelBlock} ${styles.fieldLabelBold} ${step2Styles.labelNoMargin}`}
          >
            {t("ad.frequencyCap", "Frequency Cap")}
          </label>
          <span className={step2Styles.freqValueBadge}>
            {formSelections.userFrequencyCap.toLocaleString()}x {t("ad.perUser", "/ user")}
          </span>
        </div>

        <div className={step2Styles.impressionStack}>
          <input
            type="range"
            min={0}
            max={FREQUENCY_CAP_SLIDER_MAX_POS}
            step={1}
            value={freqCapToSliderPos(formSelections.userFrequencyCap)}
            onChange={(e) =>
              handleSetFrequencyCap(sliderPosToFreqCap(Number(e.target.value)))
            }
            className={step2Styles.impressionSliderFull}
            aria-label="Frequency cap slider"
          />

          <div className={step2Styles.freqPresetRow}>
            {FREQUENCY_CAP_PRESETS.map((preset) => {
              const active = formSelections.userFrequencyCap === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleSetFrequencyCap(preset)}
                  className={`${step2Styles.freqPresetBtn} ${
                    active ? step2Styles.freqPresetBtnActive : ""
                  }`}
                >
                  {preset.toLocaleString()}x
                </button>
              );
            })}
          </div>

          <div className={step2Styles.impressionInputRow}>
            <span className={step2Styles.impressionInputLabel}>
              {formatUiTemplate(t("ad.manualFreqHint", "Or enter manually (up to {max}x)"), {
                max: MAX_FREQUENCY_CAP.toLocaleString(),
              })}
            </span>
            <input
              type="number"
              min={MIN_FREQUENCY_CAP}
              max={MAX_FREQUENCY_CAP}
              value={freqInputText}
              onChange={(e) => {
                const raw = e.target.value.replace(/[^0-9]/g, "");
                setFreqInputText(raw);
                if (!raw) return;
                const parsed = parseInt(raw, 10);
                if (Number.isFinite(parsed) && parsed >= MIN_FREQUENCY_CAP) {
                  setFormSelections((prev) => ({
                    ...prev,
                    userFrequencyCap: clampFrequencyCap(parsed, 1),
                  }));
                }
              }}
              onBlur={() => {
                const parsed = parseInt(freqInputText, 10);
                handleSetFrequencyCap(
                  Number.isFinite(parsed)
                    ? parsed
                    : formSelections.userFrequencyCap
                );
              }}
              className={step2Styles.impressionInput}
              placeholder="e.g. 25"
            />
          </div>
        </div>

        <div className={step2Styles.freqSummaryPanel}>
          <div className={step2Styles.freqSummaryHeader}>
            <span className={step2Styles.freqSummaryHeading}>
              {t("ad.approxDailyView", "Approximate Daily View")}
            </span>
            <span className={step2Styles.freqSummaryContext}>
              {formatUiTemplate(t("ad.freqSummaryCtx", "{attns} attentions · {days}d · {cap}x cap"), {
                attns: dailySummary.targetAttentions.toLocaleString(),
                days: dailySummary.campaignDays,
                cap: dailySummary.frequencyCap.toLocaleString(),
              })}
            </span>
          </div>
          <div className={step2Styles.freqSummaryGrid}>
            <div className={step2Styles.freqSummaryItem}>
              <span className={step2Styles.freqSummaryLabel}>
                {t("ad.estDailyDelivery", "Est. daily delivery")}
              </span>
              <span className={step2Styles.freqSummaryValue}>
                ~{dailySummary.approxDailyAttentions.toLocaleString()}{t("ad.perDayUnit", "/day")}
              </span>
            </div>
            <div className={step2Styles.freqSummaryItem}>
              <span className={step2Styles.freqSummaryLabel}>
                {t("ad.maxPerViewer", "Max per viewer")}
              </span>
              <span className={step2Styles.freqSummaryValue}>
                ~{dailySummary.maxViewsPerViewerPerDay.toLocaleString()}{t("ad.perDayUnit", "/day")}
              </span>
            </div>
            <div className={step2Styles.freqSummaryItem}>
              <span className={step2Styles.freqSummaryLabel}>
                {t("ad.minUniqueAudience", "Min. unique audience")}
              </span>
              <span className={step2Styles.freqSummaryValue}>
                ~{dailySummary.minUniqueAudience.toLocaleString()} {t("ad.viewersUnit", "viewers")}
              </span>
            </div>
          </div>
        </div>

        <p className={step2Styles.hintText}>
          {formatUiTemplate(
            t(
              "ad.freqSlideHint",
              "Slide or type higher manually; spaced across {days}d (auto-broadens near end of duration if needed)."
            ),
            { days: formSelections.campaignDays }
          )}
        </p>
      </div>
    </>
  );
}
