"use client";

import React, { useState } from "react";
import { PieChart, Info } from "lucide-react";
import styles from "./AffiliateSystem.module.css";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";

export interface AffiliateCommissionBreakdownProps {
  sampleCpi?: number;
  country?: string | null;
}

export function AffiliateCommissionBreakdown({
  sampleCpi = 50,
  country,
}: AffiliateCommissionBreakdownProps) {
  const [cpiValue, setCpiValue] = useState<number>(sampleCpi);

  const formatCurrency = (amount: number | string) =>
    globalFormatCurrency(amount, country);

  const earnerAmount = Math.round(cpiValue * 0.82 * 100) / 100;
  const affiliateAmount = Math.round(cpiValue * 0.018 * 10000) / 10000;
  const platformAmount = Math.round(cpiValue * 0.162 * 10000) / 10000;

  return (
    <div className={styles.card}>
      <div className={styles.cardHeader}>
        <div className={styles.titleGroup}>
          <PieChart size={20} color="#6366f1" />
          <div>
            <h4 className={styles.title}>Revenue Split Architecture</h4>
            <p className={styles.subtitle}>
              82% Max Earner / 18% Charge on Value Created (10% of charge = 1.8% Affiliate · 16.2% Net Reserve)
            </p>
          </div>
        </div>
        <div className={styles.titleGroup}>
          <Info size={15} color="var(--text-muted)" />
          <span className={styles.metricSubtext}>Lock-free Atomic Yield</span>
        </div>
      </div>

      <div className={styles.breakdownBarWrap}>
        <div
          className={styles.barEarner}
          title={`Max Earner: 82% (${formatCurrency(earnerAmount)})`}
        />
        <div
          className={styles.barAffiliate}
          title={`Affiliate Pool: 1.8% (10% of 18% charge on value created · ${formatCurrency(affiliateAmount)})`}
        />
        <div
          className={styles.barPlatform}
          title={`Net Platform Reserve: 16.2% (${formatCurrency(platformAmount)})`}
        />
      </div>

      <div className={styles.legendGrid}>
        <div className={styles.legendItem}>
          <span className={styles.legendColorEarner} />
          <span className={styles.legendLabel}>Consumer / Max Earner</span>
          <span className={styles.legendShare}>82% ({formatCurrency(earnerAmount)})</span>
        </div>
        <div className={styles.legendItem}>
          <span className={styles.legendColorAffiliate} />
          <span className={styles.legendLabel}>Affiliate Pool (10% of 18% Charge on Value Created)</span>
          <span className={styles.legendShare}>1.8% ({formatCurrency(affiliateAmount)})</span>
        </div>
        <div className={styles.legendItem}>
          <span className={styles.legendColorPlatform} />
          <span className={styles.legendLabel}>Net Platform Reserve</span>
          <span className={styles.legendShare}>16.2% ({formatCurrency(platformAmount)})</span>
        </div>
      </div>

      <div className={styles.formGroup}>
        <label className={styles.formLabel}>
          Simulate Ad CPI (Cost Per Interaction)
        </label>
        <input
          type="number"
          min="1"
          step="1"
          value={cpiValue}
          onChange={(e) => setCpiValue(Math.max(1, Number(e.target.value) || 1))}
          className={styles.input}
        />
      </div>
    </div>
  );
}

export default AffiliateCommissionBreakdown;
