"use client";

import React from "react";
import { useI18n } from "@/lib/i18n/I18nProvider";
import { getAdCategoryLabel, getLocalizedAdFloorRate } from "@/lib/utils/currency";
import { adRates } from "./types";
import baseStyles from "./page.module.css";
import step01Styles from "./AdSteps0And1AndBanners.module.css";

const styles = { ...baseStyles, ...step01Styles };

interface Step0CategoryProps {
  adType: string;
  setAdType: (type: string) => void;
  formatCurrency: (amount: number | string) => string;
  country?: string | null;
}

const CATEGORY_SUB_KEYS: Record<string, { key: "ad.catSubIndividual" | "ad.catSubCreators" | "ad.catSubBusiness" | "ad.catSubProduct" | "ad.catSubGov" | "ad.catSubPolitics"; fallback: string }> = {
  individual: { key: "ad.catSubIndividual", fallback: "Personal reach & promos" },
  creators_and_artist: { key: "ad.catSubCreators", fallback: "Music, talent & creators" },
  business: { key: "ad.catSubBusiness", fallback: "SME" },
  product_sales: { key: "ad.catSubProduct", fallback: "Direct product offers" },
  government: { key: "ad.catSubGov", fallback: "Public service updates" },
  politics: { key: "ad.catSubPolitics", fallback: "Civic & public campaigns" },
};

export default function Step0Category({
  adType,
  setAdType,
  formatCurrency,
  country,
}: Step0CategoryProps) {
  const { t } = useI18n();
  const selectedName = getAdCategoryLabel(adType);
  const selectedRate = getLocalizedAdFloorRate(adType, country);

  return (
    <div className={styles.modernSectionCard}>
      <div className={styles.modernSectionHeader}>
        <span className={styles.modernSectionTitle}>{t("ad.categoryHeading", "Category")}</span>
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
            const metaEntry = CATEGORY_SUB_KEYS[key];
            const subtitle = metaEntry ? t(metaEntry.key, metaEntry.fallback) : "";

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
                    <div className={styles.adTypeCardSubtitle}>{subtitle}</div>
                  </div>
                  <span className={`${styles.adTypeRadio} ${isSelected ? styles.adTypeRadioActive : ""}`}>
                    {isSelected ? <span className={styles.adTypeRadioDot} /> : null}
                  </span>
                </div>
                <div className={styles.adTypeCardFooter}>
                  <span className={styles.adTypeCardPrice}>{formatCurrency(rate)}</span>
                  <span className={styles.adTypeCardUnit}>{t("form.perAttn", "/ attention")}</span>
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
