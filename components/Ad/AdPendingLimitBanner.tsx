"use client";

import React from "react";
import { AlertCircle } from "lucide-react";
import styles from "./AdSteps0And1AndBanners.module.css";

export interface AdPendingLimitBannerProps {
  pendingLimitReached: boolean;
  editingId: string | null;
}

export function AdPendingLimitBanner({ pendingLimitReached, editingId }: AdPendingLimitBannerProps) {
  if (!pendingLimitReached || editingId) return null;

  return (
    <div className={styles.pendingLimitBanner}>
      <div className={styles.pendingLimitBannerContent}>
        <AlertCircle size={18} color="#ef4444" className={styles.pendingLimitIcon} />
        <div>
          <strong className={styles.pendingLimitTitle}>
            Submission Queue Limit Reached
          </strong>
          <p className={styles.pendingLimitText}>
            Max 3 items in review and max 2 approved unpaid items. Pay or delete an item in My Ads to submit another.
          </p>
        </div>
      </div>
      <a href="/logged-in?view=myads" className={styles.pendingLimitActionBtn}>
        View My Ads &rarr;
      </a>
    </div>
  );
}

export default AdPendingLimitBanner;
