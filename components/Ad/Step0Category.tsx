"use client";

import React from "react";
import { getAdCategoryLabel, getLocalizedAdFloorRate } from "@/lib/utils/currency";
import { adRates } from "./types";
import styles from "./page.module.css";

interface Step0CategoryProps {
  adType: string;
  setAdType: (type: string) => void;
  formatCurrency: (amount: number | string) => string;
  country?: string | null;
}

const CATEGORY_META: Record<string, { subtitle: string }> = {
  individual: { subtitle: "Personal reach & promos" },
  creators_and_artist: { subtitle: "Music, talent & creators" },
  business: { subtitle: "SME" },
  product_sales: { subtitle: "Direct product offers" },
  government: { subtitle: "Public service updates" },
  politics: { subtitle: "Civic & public campaigns" },
};

export default function Step0Category({
  adType,
  setAdType,
  formatCurrency,
  country,
}: Step0CategoryProps) {
  const selectedName = getAdCategoryLabel(adType);
  const selectedRate = getLocalizedAdFloorRate(adType, country);

  return (
    <div className={styles.modernSectionCard}>
      <div className={styles.modernSectionHeader}>
        <span className={styles.modernSectionTitle}>Category</span>
        <span className={styles.modernSectionBadge}>
          {selectedName} · {formatCurrency(selectedRate)}/attn
        </span>
      </div>
      <div className={styles.modernSectionBody}>
        <div className={`${styles.adTypeGrid} ${styles.adTypeGridSpaced}`} role="radiogroup" aria-label="Ad Category">
          {Object.keys(adRates).map((key) => {
            const isSelected = adType === key;
            const rate = getLocalizedAdFloorRate(key, country);
            const displayName = getAdCategoryLabel(key);
            const meta = CATEGORY_META[key] || { subtitle: "Targeted campaign" };

            return (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={isSelected}
                className={`${styles.adTypeCard} ${isSelected ? styles.adTypeCardActive : ""}`}
                onClick={() => setAdType(key)}
              >
                <div className={styles.adTypeCardTop}>
                  <div className={styles.adTypeCardMain}>
                    <div className={styles.adTypeCardTitle}>{displayName}</div>
                    <div className={styles.adTypeCardSubtitle}>{meta.subtitle}</div>
                  </div>
                  <span className={`${styles.adTypeRadio} ${isSelected ? styles.adTypeRadioActive : ""}`}>
                    {isSelected ? (
                      <span
                        style={{
                          width: 7,
                          height: 7,
                          borderRadius: 9999,
                          backgroundColor: "var(--background)",
                          display: "block",
                        }}
                      />
                    ) : null}
                  </span>
                </div>
                <div className={styles.adTypeCardFooter}>
                  <span className={styles.adTypeCardPrice}>{formatCurrency(rate)}</span>
                  <span className={styles.adTypeCardUnit}>/ attention</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
