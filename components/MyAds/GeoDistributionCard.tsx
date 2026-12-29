"use client";

import React, { useMemo, useState } from "react";
import { MapPin } from "lucide-react";
import {
  buildGeoDistributionSummary,
  type GeoDistributionRow,
} from "@/lib/ads/geoDistribution";
import styles from "./GeoDistributionCard.module.css";

type GeoScope = "countries" | "regions";
type GeoMode = "both" | "views" | "clicks";

const DEFAULT_VISIBLE_ROWS = 8;

interface GeoDistributionCardProps {
  title?: string;
  geoViews?: Record<string, number> | null;
  geoClicks?: Record<string, number> | null;
  geoRegionViews?: Record<string, number> | null;
  geoRegionClicks?: Record<string, number> | null;
  expectedTotalViews?: number;
  expectedTotalClicks?: number;
  compact?: boolean;
}

export default function GeoDistributionCard({
  title = "Viewer & Click Location Distribution",
  geoViews,
  geoClicks,
  geoRegionViews,
  geoRegionClicks,
  expectedTotalViews,
  expectedTotalClicks,
  compact = false,
}: GeoDistributionCardProps) {
  const [scope, setScope] = useState<GeoScope>("countries");
  const [mode, setMode] = useState<GeoMode>("both");
  const [showAll, setShowAll] = useState(false);

  const summary = useMemo(
    () =>
      buildGeoDistributionSummary(
        geoViews,
        geoClicks,
        geoRegionViews,
        geoRegionClicks,
        mode === "clicks" ? "clicks" : "views"
      ),
    [geoViews, geoClicks, geoRegionViews, geoRegionClicks, mode]
  );

  const activeRows: GeoDistributionRow[] =
    scope === "regions" ? summary.regions : summary.countries;
  const visibleRows = showAll ? activeRows : activeRows.slice(0, DEFAULT_VISIBLE_ROWS);
  const hasMoreRows = activeRows.length > DEFAULT_VISIBLE_ROWS;

  const unlocatedViews =
    typeof expectedTotalViews === "number" && Number.isFinite(expectedTotalViews)
      ? Math.max(0, Math.floor(expectedTotalViews) - summary.totalLocatedViews)
      : 0;
  const unlocatedClicks =
    typeof expectedTotalClicks === "number" && Number.isFinite(expectedTotalClicks)
      ? Math.max(0, Math.floor(expectedTotalClicks) - summary.totalLocatedClicks)
      : 0;

  return (
    <div
      className={`${styles.geoCard} ${compact ? styles.geoCardCompact : ""}`}
      data-testid="geo-distribution-card"
    >
      <div className={styles.headerRow}>
        <div className={styles.titleGroup}>
          <div className={styles.titleRow}>
            <MapPin size={compact ? 13 : 15} className={styles.titleIcon} aria-hidden="true" />
            <h4 className={`${styles.title} ${compact ? styles.titleCompact : ""}`}>{title}</h4>
          </div>
          <p className={styles.subtitle}>
            {scope === "regions"
              ? `${summary.totalLocatedRegionViews.toLocaleString()} region-tagged views · ${summary.totalLocatedRegionClicks.toLocaleString()} region-tagged clicks · ${summary.uniqueRegions.toLocaleString()} ${summary.uniqueRegions === 1 ? "state/region" : "states/regions"}`
              : `${summary.totalLocatedViews.toLocaleString()} located views · ${summary.totalLocatedClicks.toLocaleString()} located clicks · ${summary.uniqueCountries.toLocaleString()} ${summary.uniqueCountries === 1 ? "country" : "countries"}`}
          </p>
        </div>

        <div className={styles.controlsRow}>
          <div className={styles.segmented} role="tablist" aria-label="Location granularity">
            <button
              type="button"
              role="tab"
              aria-selected={scope === "countries"}
              onClick={() => {
                setScope("countries");
                setShowAll(false);
              }}
              className={`${styles.segBtn} ${scope === "countries" ? styles.segBtnActive : ""}`}
            >
              Countries
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={scope === "regions"}
              onClick={() => {
                setScope("regions");
                setShowAll(false);
              }}
              className={`${styles.segBtn} ${scope === "regions" ? styles.segBtnActive : ""}`}
            >
              States / Regions
            </button>
          </div>

          <div className={styles.segmented} role="tablist" aria-label="Location metric filter">
            {(
              [
                { id: "both", label: "Both" },
                { id: "views", label: "Views" },
                { id: "clicks", label: "Clicks" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={mode === opt.id}
                onClick={() => setMode(opt.id)}
                className={`${styles.segBtn} ${mode === opt.id ? styles.segBtnActive : ""}`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {summary.countries.length > 0 && (
        <div className={styles.summaryStrip}>
          <div className={styles.summaryCell}>
            <span className={styles.summaryLabel}>Top Viewer Country</span>
            <span className={styles.summaryValue}>
              {summary.topCountry
                ? `${summary.topCountry.label} (${summary.topCountry.viewSharePct}%)`
                : "—"}
            </span>
          </div>
          <div className={styles.summaryCell}>
            <span className={styles.summaryLabel}>Top Click Country</span>
            <span className={styles.summaryValue}>
              {summary.topClickCountry
                ? `${summary.topClickCountry.label} (${summary.topClickCountry.clickSharePct}%)`
                : "—"}
            </span>
          </div>
          <div className={styles.summaryCell}>
            <span className={styles.summaryLabel}>Top State / Region</span>
            <span className={styles.summaryValue}>
              {summary.topRegion
                ? `${summary.topRegion.label} (${summary.topRegion.viewSharePct}%)`
                : "—"}
            </span>
          </div>
        </div>
      )}

      {activeRows.length > 0 && (
        <div className={styles.legendRow} aria-hidden="true">
          {(mode === "both" || mode === "views") && (
            <span className={styles.legendItem}>
              <span className={styles.legendDotViews} /> Viewer Share (Views)
            </span>
          )}
          {(mode === "both" || mode === "clicks") && (
            <span className={styles.legendItem}>
              <span className={styles.legendDotClicks} /> Click Share (Clicks)
            </span>
          )}
        </div>
      )}

      {activeRows.length === 0 ? (
        <div className={styles.emptyState}>
          {scope === "regions"
            ? "No state/region subdivision headers captured yet. Country-level distribution is shown under Countries."
            : "Location breakdown populates live as viewers see and click your ads."}
        </div>
      ) : (
        <div className={styles.list}>
          {visibleRows.map((row, idx) => (
            <div key={row.code} className={styles.row}>
              <div className={styles.rowTop}>
                <div className={styles.rowNameGroup}>
                  <span className={styles.rankBadge}>#{idx + 1}</span>
                  <span className={styles.locationLabel}>{row.label}</span>
                  {row.code !== "__OTHER__" && (
                    <span className={styles.codeChip}>{row.code}</span>
                  )}
                </div>
                <div className={styles.rowStats}>
                  {(mode === "both" || mode === "views") && (
                    <span className={styles.statViews}>
                      <strong>{row.views.toLocaleString()}</strong> views ({row.viewSharePct}%)
                    </span>
                  )}
                  {(mode === "both" || mode === "clicks") && (
                    <span className={styles.statClicks}>
                      <strong>{row.clicks.toLocaleString()}</strong> clicks ({row.clickSharePct}%)
                    </span>
                  )}
                  <span className={styles.statCtr}>
                    CTR {row.ctr !== null ? `${row.ctr.toFixed(2)}%` : "—"}
                  </span>
                </div>
              </div>

              <div className={styles.barsStack}>
                {(mode === "both" || mode === "views") && (
                  <svg
                    viewBox="0 0 100 6"
                    preserveAspectRatio="none"
                    className={styles.barSvg}
                    role="img"
                    aria-label={`${row.label} viewer share ${row.viewSharePct}%`}
                  >
                    <rect x={0} y={0} width={100} height={6} rx={3} className={styles.barTrack} />
                    <rect
                      x={0}
                      y={0}
                      width={Math.max(0, Math.min(100, row.viewSharePct))}
                      height={6}
                      rx={3}
                      className={styles.barFillViews}
                    />
                  </svg>
                )}
                {(mode === "both" || mode === "clicks") && (
                  <svg
                    viewBox="0 0 100 6"
                    preserveAspectRatio="none"
                    className={styles.barSvg}
                    role="img"
                    aria-label={`${row.label} click share ${row.clickSharePct}%`}
                  >
                    <rect x={0} y={0} width={100} height={6} rx={3} className={styles.barTrack} />
                    <rect
                      x={0}
                      y={0}
                      width={Math.max(0, Math.min(100, row.clickSharePct))}
                      height={6}
                      rx={3}
                      className={styles.barFillClicks}
                    />
                  </svg>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {hasMoreRows && (
        <button
          type="button"
          className={styles.expandBtn}
          onClick={() => setShowAll((prev) => !prev)}
        >
          {showAll ? "Show top 8" : `Show all ${activeRows.length} locations`}
        </button>
      )}

      {(unlocatedViews > 0 || unlocatedClicks > 0) && (
        <p className={styles.gapNote}>
          Pre-tracking historical activity not yet attributed to a location:{" "}
          {unlocatedViews.toLocaleString()} views · {unlocatedClicks.toLocaleString()} clicks.
        </p>
      )}
    </div>
  );
}
