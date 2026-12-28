"use client";

import React from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { formatUiTemplate } from "@/lib/i18n/dictionaries";
import styles from "./page.module.css";
import targetingStyles from "./NewsStepTargeting.module.css";

export interface NewsTargetingDurationCardProps {
  campaignDays: number;
  setCampaignDays: (v: number) => void;
  scheduledStartAt: string;
  setScheduledStartAt: (v: string) => void;
}

const DURATION_PRESETS = [1, 3, 5, 7, 14, 30] as const;

function formatScheduleDate(d: Date): string {
  return d.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export const NewsTargetingDurationCard = React.memo(function NewsTargetingDurationCard({
  campaignDays,
  setCampaignDays,
  scheduledStartAt,
  setScheduledStartAt,
}: NewsTargetingDurationCardProps) {
  const { t } = useI18n();
  const daysCount = Math.max(1, Number(campaignDays) || 1);
  const startBase = scheduledStartAt
    ? new Date(`${scheduledStartAt.slice(0, 10)}T00:00:00`)
    : new Date();
  const validStart = isNaN(startBase.getTime()) ? new Date() : startBase;
  const endDate = new Date(validStart.getTime() + daysCount * 86_400_000);
  const dayUnit = daysCount === 1 ? t("form.day", "day") : t("form.days", "days");

  return (
    <div className={styles.modernSectionCard}>
      <div className={styles.modernSectionHeader}>
        <span className={styles.modernSectionTitle}>{t("hl.durationTitle", "Campaign Duration & Start Schedule")}</span>
        <span className={styles.modernSectionBadge}>
          {campaignDays} {campaignDays === 1 ? t("form.day", "Day") : t("form.days", "Days")}
        </span>
      </div>
      <div className={styles.modernSectionBody}>
        <p className={styles.sectionDescription}>
          {t("hl.durationDesc", "Select highlight duration (1–90 days). Your highlight automatically expires after its scheduled duration.")}
        </p>
        <div className={targetingStyles.durationContainer}>
          {DURATION_PRESETS.map((num) => (
            <button
              key={num}
              type="button"
              onClick={() => setCampaignDays(num)}
              className={`${targetingStyles.durationBtn} ${
                campaignDays === num ? targetingStyles.durationBtnActive : ""
              }`}
            >
              {num} {num === 1 ? t("form.day", "Day") : t("form.days", "Days")}
            </button>
          ))}
        </div>
        <div className={`${styles.formGroup} ${targetingStyles.customDurationGroup}`}>
          <label className={`${styles.fieldLabel} ${targetingStyles.subFieldLabel}`}>
            {t("hl.customDuration", "Or enter custom duration (1–90 days)")}
          </label>
          <input
            type="number"
            min={1}
            max={90}
            value={campaignDays}
            onChange={(e) => {
              const parsed = parseInt(e.target.value, 10);
              setCampaignDays(isNaN(parsed) ? 1 : Math.max(1, Math.min(90, parsed)));
            }}
            className={styles.inputBox}
          />
        </div>

        <div className={`${styles.formGroup} ${targetingStyles.scheduleGroup}`}>
          <label className={styles.fieldLabel}>{t("hl.whenStart", "When Highlight Should Start")}</label>
          <div
            className={`${targetingStyles.durationContainer} ${
              scheduledStartAt ? targetingStyles.scheduleToggleRowSpaced : ""
            }`}
          >
            <button
              type="button"
              onClick={() => setScheduledStartAt("")}
              className={`${targetingStyles.durationBtn} ${
                !scheduledStartAt ? targetingStyles.durationBtnActive : ""
              }`}
            >
              {t("ad.startUponApproval", "Start Upon Approval")}
            </button>
            <button
              type="button"
              onClick={() => {
                const defaultStart = new Date().toISOString().slice(0, 10);
                setScheduledStartAt(scheduledStartAt ? scheduledStartAt.slice(0, 10) : defaultStart);
              }}
              className={`${targetingStyles.durationBtn} ${
                Boolean(scheduledStartAt) ? targetingStyles.durationBtnActive : ""
              }`}
            >
              {t("ad.pickStartDate", "Pick Start Date (Calendar)")}
            </button>
          </div>
          {scheduledStartAt && (
            <div className={targetingStyles.scheduleDateField}>
              <label className={`${styles.fieldLabel} ${targetingStyles.subFieldLabel}`}>
                {t("ad.startDay", "Start Day")}
              </label>
              <input
                type="date"
                value={scheduledStartAt.slice(0, 10)}
                min={new Date().toISOString().slice(0, 10)}
                onChange={(e) => setScheduledStartAt(e.target.value)}
                className={styles.inputBox}
              />
            </div>
          )}
          <div className={targetingStyles.scheduleSummaryBox}>
            <div>
              <strong>{t("ad.startDay", "Start Day")}:</strong>{" "}
              {scheduledStartAt
                ? formatScheduleDate(validStart)
                : `${formatScheduleDate(validStart)} ${t("ad.uponApprovalSuffix", "(Upon Approval)")}`}
            </div>
            <div>
              <strong>{t("hl.scheduledExpiry", "Scheduled Expiry:")}</strong>{" "}
              <span className={targetingStyles.scheduleExpiryDate}>
                {formatScheduleDate(endDate)}
              </span>{" "}
              <span className={targetingStyles.scheduleWindowMeta}>
                {formatUiTemplate(t("hl.scheduledWindow", "({count} {unit} scheduled window)"), {
                  count: daysCount,
                  unit: dayUnit,
                })}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
});
