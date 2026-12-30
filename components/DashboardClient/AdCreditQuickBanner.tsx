"use client";

import React, { useEffect, useState } from "react";
import { Sparkles, ArrowRight } from "lucide-react";
import { computeAdCreditReachSummary, type UserAdCreditRecord } from "@/lib/ads/adCredits";
import styles from "./AdCreditQuickBanner.module.css";

interface AdCreditQuickBannerProps {
  email?: string | null;
  onUseCredit: () => void;
}

export default function AdCreditQuickBanner({ email, onUseCredit }: AdCreditQuickBannerProps) {
  const [credit, setCredit] = useState<UserAdCreditRecord | null>(null);

  useEffect(() => {
    if (!email) {
      setCredit(null);
      return;
    }
    let active = true;
    fetch("/api/ad-credits", { cache: "no-store", credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active) return;
        const c = data?.credit || null;
        setCredit(c && c.status === "available" ? c : null);
      })
      .catch(() => {});
    const handleChanged = () => {
      if (active) setCredit(null);
    };
    if (typeof window !== "undefined") {
      window.addEventListener("paayh_ad_credit_changed", handleChanged);
    }
    return () => {
      active = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("paayh_ad_credit_changed", handleChanged);
      }
    };
  }, [email]);

  if (!credit) return null;

  const reach = computeAdCreditReachSummary({
    totalAttentions: Number(credit.total_attentions || 0),
    frequencyCap: Number(credit.frequency_cap || 1),
    campaignDays: Number(credit.campaign_days || 1),
  });

  const handleUseNow = () => {
    try {
      sessionStorage.setItem("paayh_use_ad_credit", "1");
    } catch {}
    onUseCredit();
  };

  return (
    <div className={styles.banner} role="status" aria-label="Available free ad credit">
      <div className={styles.topRow}>
        <span className={styles.badge}>
          <Sparkles size={12} aria-hidden="true" />
          <span>Free Ad Credit</span>
        </span>
        <span className={styles.meta}>Non-withdrawable</span>
      </div>
      <p className={styles.summary}>
        <strong>{reach.totalAttentions.toLocaleString()} attentions</strong> ·{" "}
        {reach.frequencyCap}x cap · {reach.campaignDays}d (~
        {reach.estimatedUniqueReach.toLocaleString()} unmonetized users)
      </p>
      <button type="button" className={styles.useBtn} onClick={handleUseNow}>
        <span>Use Ad Credit</span>
        <ArrowRight size={13} aria-hidden="true" />
      </button>
    </div>
  );
}
