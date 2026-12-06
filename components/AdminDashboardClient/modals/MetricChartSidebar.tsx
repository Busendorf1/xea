"use client";

import React from "react";
import { ArrowUpRight, Check, Search, X } from "lucide-react";
import styles from "../adminStyles";
import localStyles from "../AdminMetricChartModal.module.css";
import {
  PLATFORM_METRICS_CATALOG,
  type PlatformMetricCatalogItem,
  type TimeseriesMetricKey,
} from "@/lib/admin/adminTimeseriesDefs";
import { getAccentTokenClass, renderMetricIcon } from "./metricChartHelpers";

interface MetricChartSidebarProps {
  heading?: string;
  metricsQuery: string;
  onChangeMetricsQuery: (val: string) => void;
  filteredMetrics: PlatformMetricCatalogItem[];
  activeMetric: TimeseriesMetricKey;
  activeEntityId: string | null;
  onSelectMetric: (item: PlatformMetricCatalogItem) => void;
}

export function MetricChartSidebar({
  heading = "Platform Metrics",
  metricsQuery,
  onChangeMetricsQuery,
  filteredMetrics,
  activeMetric,
  activeEntityId,
  onSelectMetric,
}: MetricChartSidebarProps) {
  return (
    <aside className={styles.edTradingSidebar} aria-label={heading}>
      <div className={styles.edSidebarInner}>
        <div className={styles.edMarketSectionHead}>
          <div>
            <p className={styles.edSectionEyebrow}>Metric Index</p>
            <h2 className={styles.edMarketSectionTitle}>{heading}</h2>
          </div>
          <span className={styles.edModalWindowBadge}>
            {filteredMetrics.length} / {PLATFORM_METRICS_CATALOG.length}
          </span>
        </div>

        <div className={styles.edSidebarSearchWrap}>
          <Search size={14} className={localStyles.mutedIcon} />
          <input
            type="text"
            value={metricsQuery}
            onChange={(e) => onChangeMetricsQuery(e.target.value)}
            placeholder="Filter metrics (e.g. Revenue, Views, Signups)..."
            className={styles.edSidebarSearchInput}
          />
          {metricsQuery && (
            <button
              type="button"
              onClick={() => onChangeMetricsQuery("")}
              className={styles.clearInlineBtn}
              aria-label="Clear filter"
            >
              <X size={12} />
            </button>
          )}
        </div>

        <div className={styles.edMarketList}>
          {filteredMetrics.length === 0 ? (
            <div className={styles.edSidebarEmpty}>
              No metrics match &ldquo;{metricsQuery}&rdquo;
            </div>
          ) : (
            filteredMetrics.map((item) => {
              const isCurrent = activeMetric === item.metric && !activeEntityId;
              const accentClass = getAccentTokenClass(item.accent);
              return (
                <button
                  key={item.metric}
                  type="button"
                  onClick={() => onSelectMetric(item)}
                  className={`${styles.edMarketRow} ${
                    isCurrent ? styles.edMarketRowActive : ""
                  }`}
                >
                  <div className={styles.edMarketRowLeft}>
                    <div
                      className={`${styles.edMetricBadgeSm} ${accentClass} ${localStyles.metricBadgeSmAccent}`}
                    >
                      {renderMetricIcon(item.metric, 15)}
                    </div>
                    <div className={localStyles.sidebarRowText}>
                      <div className={styles.edMarketRowTitle}>
                        <span>{item.label}</span>
                      </div>
                      <div className={styles.edMarketRowSub}>{item.category}</div>
                    </div>
                  </div>

                  <div className={styles.edMarketRowRight}>
                    {isCurrent ? (
                      <Check size={15} className={`${accentClass} ${localStyles.accentIcon}`} />
                    ) : (
                      <ArrowUpRight size={15} className={localStyles.mutedIcon} />
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </div>
    </aside>
  );
}
