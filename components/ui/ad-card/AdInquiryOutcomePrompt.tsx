"use client";

import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import styles from "./AdInquiryOutcomePrompt.module.css";

export type InquiryOutcomeValue = "bought_booked" | "talking" | "not_yet";

interface AdInquiryOutcomePromptProps {
  adId: string;
  channel: string;
  onClose: () => void;
}

const OUTCOME_OPTIONS: Array<{ value: InquiryOutcomeValue; label: string }> = [
  { value: "talking", label: "Talking" },
  { value: "bought_booked", label: "Bought / Booked" },
  { value: "not_yet", label: "Not yet" },
];

const STORAGE_PREFIX = "paayh:inquiry_outcome:";

export function hasHandledInquiryOutcome(adId: string): boolean {
  if (typeof window === "undefined" || !adId) return false;
  try {
    return window.sessionStorage.getItem(`${STORAGE_PREFIX}${adId}`) !== null;
  } catch {
    return false;
  }
}

function markHandledInquiryOutcome(adId: string, state: string): void {
  if (typeof window === "undefined" || !adId) return;
  try {
    window.sessionStorage.setItem(`${STORAGE_PREFIX}${adId}`, state);
  } catch {}
}

export function AdInquiryOutcomePrompt({
  adId,
  channel,
  onClose,
}: AdInquiryOutcomePromptProps) {
  const [submitting, setSubmitting] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setSubmitting(false);
    setStatusText(null);
    return () => {
      if (closeTimerRef.current) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [adId]);

  const handleDismiss = () => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    markHandledInquiryOutcome(adId, "dismissed");
    onClose();
  };

  const handleSelect = async (outcome: InquiryOutcomeValue) => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const res = await fetch("/api/campaigns/inquiry-outcome", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ adId, channel, outcome }),
      });
      if (!res.ok) {
        setStatusText("Couldn't save right now");
        setSubmitting(false);
        return;
      }
      markHandledInquiryOutcome(adId, outcome);
      setStatusText("Thanks for the update.");
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(() => {
        closeTimerRef.current = null;
        onClose();
      }, 1200);
    } catch {
      setStatusText("Couldn't save right now");
      setSubmitting(false);
    }
  };

  return (
    <div className={styles.promptBar} role="region" aria-label="Optional inquiry update">
      <span className={styles.promptLabel}>
        {statusText ? (
          <span className={styles.feedbackText} role="status">
            {statusText}
          </span>
        ) : (
          "Any update? (optional)"
        )}
      </span>
      <div className={styles.actionsGroup}>
        {!statusText?.startsWith("Thanks") &&
          OUTCOME_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={styles.optionBtn}
              disabled={submitting}
              onClick={() => void handleSelect(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        <button
          type="button"
          className={styles.dismissBtn}
          aria-label="Dismiss inquiry update"
          onClick={handleDismiss}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}
