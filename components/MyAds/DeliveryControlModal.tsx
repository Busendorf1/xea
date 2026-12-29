"use client";

import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import Button from "@/components/ui/Button";
import {
  MAX_AD_EXTENSION_STEP_DAYS,
  MAX_AD_TOTAL_EXTENSION_DAYS,
  normalizeDeliveryControl,
} from "@/lib/ads/deliveryControl";
import { getCampaignDaysInfo } from "./adUtils";
import { Ad } from "./types";
import styles from "./DeliveryControlModal.module.css";

interface DeliveryControlModalProps {
  ad: Ad | null;
  onClose: () => void;
  onUpdated: (adId: string, updated: Partial<Ad>, message: string) => void;
  timeNow?: number;
  endpoint?: string;
  isAdminMode?: boolean;
}

export default function DeliveryControlModal({
  ad,
  onClose,
  onUpdated,
  timeNow,
  endpoint = "/api/campaigns/delivery-control",
  isAdminMode = false,
}: DeliveryControlModalProps) {
  const [extendDays, setExtendDays] = useState<number>(0);
  const [allowNewSignups, setAllowNewSignups] = useState<boolean>(false);
  const [allowSmartBroadening, setAllowSmartBroadening] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshotNowMs, setSnapshotNowMs] = useState<number>(0);

  useEffect(() => {
    if (!ad) return;
    const state = normalizeDeliveryControl(ad);
    setExtendDays(0);
    setAllowNewSignups(state.allowNewSignups);
    setAllowSmartBroadening(state.allowSmartBroadening);
    setSnapshotNowMs(Date.now());
    setError(null);
  }, [ad]);

  if (!ad) return null;

  const state = normalizeDeliveryControl(ad);
  const effectiveNowMs =
    typeof timeNow === "number" && Number.isFinite(timeNow) && timeNow > 0
      ? timeNow
      : snapshotNowMs;
  const daysInfo = getCampaignDaysInfo(ad, effectiveNowMs);
  const maxStepNow = Math.min(MAX_AD_EXTENSION_STEP_DAYS, state.remainingExtensionDays);
  const newSignupsChanged = allowNewSignups !== state.allowNewSignups;
  const smartBroadeningChanged = allowSmartBroadening !== state.allowSmartBroadening;
  const hasSelectionChanges = extendDays > 0 || newSignupsChanged || smartBroadeningChanged;

  const submitUpdate = async (applyAll: boolean) => {
    if (submitting) return;
    if (!applyAll && !hasSelectionChanges) {
      setError("Choose at least one option to update.");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const payload = applyAll
        ? {
            adId: ad.id,
            extendDays: maxStepNow,
            allowNewSignups: true,
            allowSmartBroadening: true,
            applyAll: true,
          }
        : {
            adId: ad.id,
            extendDays,
            ...(newSignupsChanged ? { allowNewSignups } : {}),
            ...(smartBroadeningChanged ? { allowSmartBroadening } : {}),
            applyAll: false,
          };

      const reqBody = isAdminMode
        ? { action: "update_delivery_control", id: ad.id, payload }
        : payload;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setError(data?.error || "Unable to update delivery settings.");
        return;
      }

      const d = isAdminMode && data?.data && typeof data.data === "object" ? data.data : data;
      onUpdated(
        ad.id,
        {
          campaign_days: d.campaign_days,
          scheduled_end_at: d.scheduled_end_at,
          extension_days_used: d.extension_days_used,
          allow_new_signups: d.allow_new_signups,
          allow_smart_broadening: d.allow_smart_broadening,
          broadening_control_updated_at: d.broadening_control_updated_at,
          is_rollover: d.is_rollover,
          rollover_started_at: d.rollover_started_at ?? null,
          broadening_stage: d.broadening_stage,
        },
        data.message || d.message || "Delivery & broadening settings saved."
      );
      onClose();
    } catch (err: any) {
      setError(err?.message || "Connection error. Please try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-labelledby="delivery-control-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className={styles.dialog}>
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <h3 id="delivery-control-title" className={styles.title}>
              Extend Days or Broaden Delivery
            </h3>
            <p className={styles.subtitle}>
              Choose how this campaign should finish delivering. If no action is taken, we
              proceed with our current broadening policy.
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={onClose}
            disabled={submitting}
            aria-label="Close delivery control modal"
          >
            <X size={18} />
          </button>
        </div>

        <div className={styles.summaryStrip}>
          {daysInfo.isRollover && (
            <>
              <span className={styles.rolloverPill}>
                Rollover (+{daysInfo.rolloverDays}d)
              </span>
              <span className={styles.summaryMuted}>•</span>
            </>
          )}
          <span className={styles.summaryPill}>
            Duration: {Math.max(1, Number(ad.campaign_days || 1))}d
          </span>
          <span className={styles.summaryMuted}>•</span>
          <span className={styles.summaryPill}>
            Extended: {state.extensionDaysUsed}/{MAX_AD_TOTAL_EXTENSION_DAYS}d
          </span>
          <span className={styles.summaryMuted}>•</span>
          <span className={styles.summaryMuted}>
            {state.remainingExtensionDays}d left (max 1 month)
          </span>
        </div>

        {(daysInfo.isRollover || daysInfo.isOverduePaused) && (
          <div className={styles.rolloverBanner} role="status">
            <strong>
              {daysInfo.isOverduePaused
                ? `Paused (+${daysInfo.overdueDays || 1}d overdue).`
                : `Rollover (+${daysInfo.rolloverDays}d) active.`}
            </strong>{" "}
            {daysInfo.isOverduePaused
              ? "This campaign has exceeded its original schedule. Exiting overdue / rollover status when resumed requires extending by "
              : "Your campaign is delivering remaining impressions past its original schedule. Exiting Rollover Mode requires extending by "}
            <strong>+1 to +3 days</strong> below — saving toggle changes alone will keep Rollover Mode active.
          </div>
        )}
        {(daysInfo.isRollover || daysInfo.isOverduePaused) &&
          extendDays === 0 &&
          (newSignupsChanged || smartBroadeningChanged) && (
            <div className={styles.errorBox} role="status">
              <strong>Extension required to exit rollover:</strong> Saving toggle changes with{" "}
              <code>0 days</code> stores your preferences but keeps Rollover Mode active. Select{" "}
              <strong>+1, +2, or +3 days</strong> to exit rollover now.
            </div>
          )}

        <div className={styles.section}>
          <div className={styles.sectionHeader}>
            <span className={styles.sectionTitle}>Extend campaign days</span>
            <span className={styles.summaryMuted}>Max 3 days at a time</span>
          </div>
          <div className={styles.dayButtonsRow}>
            {[0, 1, 2, 3].map((d) => {
              const disabled = d > maxStepNow || submitting;
              return (
                <button
                  key={d}
                  type="button"
                  disabled={disabled}
                  onClick={() => setExtendDays(d)}
                  className={`${styles.dayBtn} ${extendDays === d ? styles.dayBtnActive : ""}`}
                >
                  {d === 0 ? "0 days" : `+${d} ${d === 1 ? "day" : "days"}`}
                </button>
              );
            })}
          </div>
          <p className={styles.sectionHint}>
            {state.remainingExtensionDays === 0
              ? "You have reached the 30-day (1 month) total extension limit for this campaign."
              : "You can extend again later in 1–3 day steps up to 30 days total."}
          </p>
        </div>

        <div className={styles.section}>
          <label className={styles.toggleRow}>
            <div className={styles.toggleTextWrap}>
              <span className={styles.sectionTitle}>Allow new sign-ups first</span>
              <span className={styles.sectionHint}>
                Reach new sign-ups in your targeted niche first. If there are no/few new sign-ups
                or they are exhausted, delivery goes straight to smart broadening.
              </span>
            </div>
            <input
              type="checkbox"
              className={styles.checkbox}
              checked={allowNewSignups}
              disabled={submitting}
              onChange={(e) => setAllowNewSignups(e.target.checked)}
            />
          </label>
        </div>

        <div className={styles.section}>
          <label className={styles.toggleRow}>
            <div className={styles.toggleTextWrap}>
              <span className={styles.sectionTitle}>Opt in for smart broadening</span>
              <span className={styles.sectionHint}>
                Automatically broaden targeting at 80% elapsed / rollover so remaining impressions
                finish delivering. Leaving both toggles off keeps targeting strict during your
                extended window.
              </span>
            </div>
            <input
              type="checkbox"
              className={styles.checkbox}
              checked={allowSmartBroadening}
              disabled={submitting}
              onChange={(e) => setAllowSmartBroadening(e.target.checked)}
            />
          </label>
        </div>

        <div className={styles.policyNote}>
          <strong>Retargeting Protection:</strong> New sign-ups in your targeted niche only see
          this ad while retargeting cohort slots are still open. Once the number of users needed
          for retargeting is reached, new users stop seeing it — except when a retargeted user is
          offline at 80% of the end date, allowing new users to fill those released slots until
          the cohort is full again.
        </div>

        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}

        <div className={styles.actions}>
          <button
            type="button"
            className={styles.applyAllBtn}
            disabled={submitting}
            onClick={() => void submitUpdate(true)}
          >
            {maxStepNow > 0
              ? `Apply All (+${maxStepNow}d, New Sign-ups & Smart Broadening)`
              : "Apply All (New Sign-ups & Smart Broadening)"}
          </button>

          <div className={styles.footerRow}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={submitting}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={submitting}
              disabled={submitting || !hasSelectionChanges}
              onClick={() => void submitUpdate(false)}
            >
              Save Selection
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
