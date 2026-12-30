"use client";

import React from "react";
import { TrendingUp } from "lucide-react";
import styles from "./MonetizationProgressBanner.module.css";

export const MONETIZATION_GOAL_CLICKS = 500;

export function getMonetizationProgressState(params: {
  clicks?: unknown;
  monetized?: unknown;
  hasCancelled?: unknown;
  isExempt?: boolean;
}): {
  eligible: boolean;
  clicks: number;
  remaining: number;
  percent: number;
  message: string;
} {
  const rawClicks = Number(params.clicks ?? 0);
  const clicks = Number.isFinite(rawClicks) && rawClicks > 0 ? Math.floor(rawClicks) : 0;
  const rawMon = params.monetized;
  const isMonFlag =
    rawMon === true ||
    rawMon === 1 ||
    (typeof rawMon === "string" &&
      ["true", "yes", "1", "t"].includes(rawMon.trim().toLowerCase()));
  const hasCancelled =
    params.hasCancelled === true ||
    (typeof params.hasCancelled === "string" &&
      ["true", "yes", "1", "t"].includes(params.hasCancelled.trim().toLowerCase()));

  const eligible =
    !params.isExempt && !hasCancelled && !isMonFlag && clicks < MONETIZATION_GOAL_CLICKS;
  const remaining = Math.max(1, MONETIZATION_GOAL_CLICKS - clicks);
  const percent = Math.min(100, Math.max(0, Math.round((clicks / MONETIZATION_GOAL_CLICKS) * 100)));
  const unit = remaining === 1 ? "click/seen" : "clicks/seen";
  const message = `You have ${remaining.toLocaleString()} ${unit} to reach monetization. Almost there.`;

  return { eligible, clicks, remaining, percent, message };
}

interface MonetizationProgressBannerProps {
  clicks: number;
  remaining: number;
  percent: number;
  message: string;
  sticky?: boolean;
  onOpenMonetize: () => void;
}

export default function MonetizationProgressBanner({
  clicks,
  percent,
  message,
  sticky = false,
  onOpenMonetize,
}: MonetizationProgressBannerProps) {
  return (
    <aside
      className={`${styles.strip} ${sticky ? styles.sticky : ""}`}
      aria-label="Monetization progress"
      role="status"
      data-testid="monetization-progress-banner"
    >
      <div className={styles.iconWrap} aria-hidden="true">
        <TrendingUp size={15} />
      </div>
      <div className={styles.contentCol}>
        <div className={styles.metaLine}>
          <span className={styles.metaLabel}>Monetization progress</span>
          <span aria-hidden="true">·</span>
          <span>
            {clicks.toLocaleString()}/{MONETIZATION_GOAL_CLICKS}
          </span>
        </div>
        <p className={styles.messageText}>{message}</p>
        <div className={styles.track} aria-hidden="true">
          <div className={styles.fill} style={{ width: `${percent}%` }} />
        </div>
      </div>
      <div className={styles.actionsCol}>
        <button type="button" className={styles.openBtn} onClick={onOpenMonetize}>
          Progress
        </button>
      </div>
    </aside>
  );
}
