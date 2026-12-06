"use client";

import React from "react";
import { ArrowLeft, Download, RefreshCw, X } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminMetricChartModal.module.css";
import { MagneticButton } from "./MetricChartButtons";
import { getAccentTokenClass } from "./metricChartHelpers";
import type { TimeseriesGranularity } from "@/lib/admin/adminTimeseriesDefs";

interface MetricChartTopBarProps {
  isFocusedView: boolean;
  scopeLabel: string;
  categoryLabel: string;
  accentHex: string;
  granularity: TimeseriesGranularity;
  liveEnabled: boolean;
  hasPoints: boolean;
  loading: boolean;
  onClose: () => void;
  onToggleLive: () => void;
  onDownloadCsv: () => void;
  onRefresh: () => void;
}

export function MetricChartTopBar({
  isFocusedView,
  scopeLabel,
  categoryLabel,
  accentHex,
  granularity,
  liveEnabled,
  hasPoints,
  loading,
  onClose,
  onToggleLive,
  onDownloadCsv,
  onRefresh,
}: MetricChartTopBarProps) {
  const accentClass = getAccentTokenClass(accentHex);

  return (
    <div className={styles.edTradingTopBar}>
      <div
        className={`${styles.edTradingTopBarInner} ${
          isFocusedView ? styles.edTradingTopBarInnerFocused : ""
        }`}
      >
        <div className={styles.edTradingNavLeft}>
          <MagneticButton
            onClick={onClose}
            className={styles.edBackDashboardBtn}
            title="Back to Admin Dashboard (Esc)"
          >
            <ArrowLeft size={15} />
            <span>Back to Admin</span>
          </MagneticButton>

          <span className={styles.edTopDivider} />

          <div className={styles.edTopCrumb}>
            <span
              className={`${styles.edScopeDot} ${accentClass} ${localStyles.scopeDotAccent}`}
            />
            <span className={styles.edModalScopeCode}>{scopeLabel}</span>
            <span className={styles.edTopCrumbMuted}>·</span>
            <span className={styles.edTopCrumbMuted}>{categoryLabel}</span>
          </div>
        </div>

        <div className={styles.edChartModalActions}>
          {(granularity === "seconds" || granularity === "minutes") && (
            <MagneticButton
              onClick={onToggleLive}
              className={`${styles.edLivePill} ${
                liveEnabled ? styles.edLivePillActive : ""
              }`}
              title="Toggle live auto-refresh"
            >
              <span
                className={`${styles.edLiveDot} ${
                  liveEnabled ? styles.edLiveDotPulse : ""
                }`}
              />
              <span>{liveEnabled ? "LIVE" : "PAUSED"}</span>
            </MagneticButton>
          )}

          <MagneticButton
            onClick={onDownloadCsv}
            disabled={!hasPoints}
            className={styles.edAppleActionBtn}
            title="Export metric series CSV"
          >
            <Download size={14} />
            <span>Export CSV</span>
          </MagneticButton>

          <MagneticButton
            onClick={onRefresh}
            disabled={loading}
            className={styles.edAppleIconBtn}
            title="Refresh metrics now"
          >
            <RefreshCw size={14} className={loading ? "spin" : ""} />
          </MagneticButton>

          <MagneticButton
            onClick={onClose}
            className={styles.edAppleIconBtn}
            ariaLabel="Close metrics view"
            title="Close (Esc)"
          >
            <X size={16} />
          </MagneticButton>
        </div>
      </div>
    </div>
  );
}
