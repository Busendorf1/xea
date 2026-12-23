"use client";

import React from "react";
import styles from "./AffiliateSystem.module.css";

export interface AffiliateBadgeDisplayProps {
  roleTitle?: string | null;
  size?: number;
  className?: string;
  showTooltip?: boolean;
}

export function AffiliateBadgeDisplay({
  roleTitle = "Platform Affiliate",
  size = 14,
  className = "",
  showTooltip = true,
}: AffiliateBadgeDisplayProps) {
  const displayTitle = roleTitle?.trim() || "Platform Affiliate";

  return (
    <span
      className={`${styles.badgeWrap} ${className}`}
      aria-label={displayTitle}
      tabIndex={0}
    >
      <span
        aria-hidden="true"
        style={{
          width: Math.max(6, Math.round(size * 0.5)),
          height: Math.max(6, Math.round(size * 0.5)),
          borderRadius: "9999px",
          backgroundColor: "#eab308",
          border: "1px solid #b45309",
          display: "inline-block",
          flexShrink: 0,
        }}
      />
      {showTooltip && (
        <span className={styles.tooltip} role="tooltip">
          {displayTitle}
        </span>
      )}
    </span>
  );
}

export default AffiliateBadgeDisplay;
