"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw, UploadCloud } from "lucide-react";
import { getLanguageByCode } from "@/lib/i18n/languages";
import type { AdminTrafficResponse } from "@/lib/analytics/trafficRollupService";
import styles from "./AdminTrafficTab.module.css";

function formatCountryLabel(code: string): string {
  const clean = (code || "XX").toUpperCase();
  if (clean === "XX" || clean === "UNKNOWN") return "Unknown region";
  try {
    const regionNames = new Intl.DisplayNames(["en"], { type: "region" });
    return regionNames.of(clean) || clean;
  } catch {
    return clean;
  }
}

export default function AdminTrafficTab() {
  const [days, setDays] = useState<7 | 30 | 90>(30);
  const [data, setData] = useState<AdminTrafficResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [flushing, setFlushing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const loadAbortRef = useRef<AbortController | null>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort();
    };
  }, []);

  const loadData = useCallback(async (targetDays: 7 | 30 | 90, fresh = false) => {
    loadAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const seq = ++loadSeqRef.current;

    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ days: String(targetDays) });
      if (fresh) qs.set("fresh", "1");
      const res = await fetch(`/api/admin/traffic?${qs.toString()}`, {
        cache: "no-store",
        credentials: "same-origin",
        signal: controller.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (seq !== loadSeqRef.current) return;
      if (!res.ok) {
        setError(json?.error || "Unable to load traffic analytics.");
        return;
      }
      setData(json as AdminTrafficResponse);
    } catch (err: unknown) {
      if ((err as { name?: string })?.name === "AbortError" || seq !== loadSeqRef.current) return;
      setError("Network error while loading traffic analytics.");
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData(days);
  }, [days, loadData]);

  const handleFlushNow = async () => {
    if (flushing) return;
    loadAbortRef.current?.abort();
    const seq = ++loadSeqRef.current;
    setFlushing(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/admin/traffic", {
        method: "POST",
        credentials: "same-origin",
      });
      const json = await res.json().catch(() => ({}));
      if (seq !== loadSeqRef.current) return;
      if (!res.ok) {
        setError(json?.error || "Unable to sync traffic counters to Postgres.");
        return;
      }
      setData(json as AdminTrafficResponse);
      const fd = Number(json?.flushed?.flushedDays || 0);
      const fg = Number(json?.flushed?.flushedGeoRows || 0);
      setNotice(`Synced ${fd} day rollup(s) and ${fg} location row(s) to Postgres.`);
    } catch {
      if (seq !== loadSeqRef.current) return;
      setError("Network error while syncing traffic counters.");
    } finally {
      setFlushing(false);
    }
  };

  const series = data?.dailySeries || [];
  const maxPv = series.reduce((m, d) => Math.max(m, d.pageViews), 0);
  const svgW = 760;
  const svgH = 180;
  const padTop = 14;
  const padBot = 12;
  const plotH = svgH - padTop - padBot;
  const stepW = series.length > 0 ? svgW / series.length : svgW;
  const barW = Math.max(3, Math.min(22, stepW - 4));

  const totals = data?.totals;
  const totalLangReqs = totals?.totalLanguageRequests || 0;

  return (
    <section className={styles.page} aria-labelledby="admin-traffic-title">
      <header className={styles.header}>
        <div>
          <h1 id="admin-traffic-title" className={styles.title}>
            Traffic &amp; Languages
          </h1>
          <p className={styles.subtitle}>
            Daily visits, HyperLogLog unique visitor estimates, country/city distribution, and
            upcoming language demand. Captured in Redis at the edge with zero per-request database
            writes.
          </p>
        </div>

        <div className={styles.actions}>
          <div className={styles.rangeTrack} role="tablist" aria-label="Time window">
            {([7, 30, 90] as const).map((win) => (
              <button
                key={win}
                type="button"
                role="tab"
                aria-selected={days === win}
                onClick={() => setDays(win)}
                className={`${styles.rangeBtn} ${days === win ? styles.rangeBtnActive : ""}`}
              >
                {win}D
              </button>
            ))}
          </div>

          <button
            type="button"
            className={styles.ghostBtn}
            disabled={flushing || loading}
            onClick={() => void handleFlushNow()}
          >
            <UploadCloud size={14} />
            <span>{flushing ? "Syncing..." : "Flush to DB"}</span>
          </button>

          <button
            type="button"
            className={styles.ghostBtn}
            disabled={loading}
            onClick={() => void loadData(days, true)}
          >
            <RefreshCw size={14} />
            <span>Refresh</span>
          </button>
        </div>
      </header>

      {data?.telemetryConfigured === false && (
        <div className={styles.feedbackBox}>
          Edge traffic capture is paused because <code>UPSTASH_REDIS_REST_URL</code> and{" "}
          <code>UPSTASH_REDIS_REST_TOKEN</code> are not configured. Set both to point to the same
          Redis database as <code>REDIS_URL</code> / <code>REDIS_HOST</code> to record live Web,
          iOS, and Android visits.
        </div>
      )}
      {data?.storageMode === "db_only" && (
        <div className={styles.feedbackBox}>
          Redis reader (<code>REDIS_URL</code> / <code>REDIS_HOST</code>) is currently offline —
          showing flushed Postgres rollups only until Redis reconnects.
        </div>
      )}
      {data?.migrationPending && (
        <div className={styles.feedbackBox}>
          Database migration <code>20261223010000_language_requests_and_traffic_rollups.sql</code>{" "}
          is pending deployment. Live Redis counters still render when Upstash Redis is configured.
        </div>
      )}
      {error && <div className={styles.feedbackBox}>{error}</div>}
      {notice && <div className={styles.feedbackBox}>{notice}</div>}

      <div className={styles.kpiGrid}>
        <div className={styles.kpiItem}>
          <span className={styles.kpiLabel}>Page Views ({days}D)</span>
          <span className={styles.kpiValue}>
            {totals ? totals.pageViews.toLocaleString() : "—"}
          </span>
          <span className={styles.kpiMeta}>
            {totals ? `${totals.activeDays} active day(s)` : "Loading..."}
          </span>
        </div>

        <div className={styles.kpiItem}>
          <span className={styles.kpiLabel}>Est. Unique Visitors</span>
          <span className={styles.kpiValue}>
            {totals ? totals.uniqueVisitorsEst.toLocaleString() : "—"}
          </span>
          <span className={styles.kpiMeta}>Sum of daily HLL (12 KB/day)</span>
        </div>

        <div className={styles.kpiItem}>
          <span className={styles.kpiLabel}>Top Country</span>
          <span className={styles.kpiValue}>
            {totals?.topCountry ? formatCountryLabel(totals.topCountry) : "—"}
          </span>
          <span className={styles.kpiMeta}>
            {data?.countries?.[0] ? `${data.countries[0].sharePct.toFixed(1)}% share` : "No geo data yet"}
          </span>
        </div>

        <div className={styles.kpiItem}>
          <span className={styles.kpiLabel}>Platform Split</span>
          <span className={styles.kpiValue}>
            {totals ? `${totals.webViews.toLocaleString()} W` : "—"}
          </span>
          <span className={styles.kpiMeta}>
            {totals
              ? `${totals.iosViews.toLocaleString()} iOS · ${totals.androidViews.toLocaleString()} Android`
              : "Loading..."}
          </span>
        </div>

        <div className={styles.kpiItem}>
          <span className={styles.kpiLabel}>Language Requests</span>
          <span className={styles.kpiValue}>
            {totals ? totals.totalLanguageRequests.toLocaleString() : "—"}
          </span>
          <span className={styles.kpiMeta}>
            Source: {data?.storageMode === "redis+db" ? "Redis + Rollups" : "DB Rollups"}
          </span>
        </div>
      </div>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>Daily Traffic ({days} Days, UTC)</h2>
          <span className={styles.sectionMeta}>Peak: {maxPv.toLocaleString()} views/day</span>
        </div>

        {loading && !data ? (
          <div className={styles.emptyText}>Loading daily traffic...</div>
        ) : series.length === 0 || maxPv === 0 ? (
          <div className={styles.emptyText}>
            No traffic recorded in this window yet. Traffic populates automatically from edge geo
            headers once deployed with Upstash Redis.
          </div>
        ) : (
          <div className={styles.chartWrap}>
            <svg
              viewBox={`0 0 ${svgW} ${svgH}`}
              className={styles.chartSvg}
              role="img"
              aria-label={`Daily page views over the last ${days} days`}
            >
              {series.map((d, idx) => {
                const h = d.pageViews > 0 ? Math.max(3, (d.pageViews / maxPv) * plotH) : 2;
                const x = idx * stepW + (stepW - barW) / 2;
                const y = padTop + plotH - h;
                return (
                  <rect
                    key={d.day}
                    x={x.toFixed(1)}
                    y={y.toFixed(1)}
                    width={barW.toFixed(1)}
                    height={h.toFixed(1)}
                    rx={2}
                    fill={d.pageViews > 0 ? "currentColor" : "rgba(128,128,128,0.22)"}
                  >
                    <title>
                      {`${d.day}: ${d.pageViews.toLocaleString()} views · ~${d.uniqueVisitorsEst.toLocaleString()} unique (W:${d.webViews} iOS:${d.iosViews} And:${d.androidViews})`}
                    </title>
                  </rect>
                );
              })}
            </svg>
            <div className={styles.chartAxisRow}>
              <span>{series[0]?.day || ""}</span>
              <span>{series[Math.floor(series.length / 2)]?.day || ""}</span>
              <span>{series[series.length - 1]?.day || ""}</span>
            </div>
          </div>
        )}
      </section>

      <div className={styles.twoCol}>
        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2 className={styles.sectionTitle}>Traffic by Country</h2>
            <span className={styles.sectionMeta}>Top {data?.countries?.length || 0}</span>
          </div>
          {!data?.countries?.length ? (
            <div className={styles.emptyText}>No country traffic data yet.</div>
          ) : (
            <div className={styles.list}>
              {data.countries.map((c) => (
                <div key={c.countryCode} className={styles.listRow}>
                  <span className={styles.rowPrimary}>
                    {formatCountryLabel(c.countryCode)}
                    <span className={styles.rowSub}>{c.countryCode}</span>
                  </span>
                  <progress
                    className={styles.shareMeter}
                    value={c.sharePct}
                    max={100}
                    aria-label={`${c.countryCode} traffic share`}
                  />
                  <span className={styles.rowNum}>
                    {c.visits.toLocaleString()}
                    <span className={styles.rowPct}>{c.sharePct.toFixed(1)}%</span>
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className={styles.section}>
          <div className={styles.sectionHead}>
            <h2 className={styles.sectionTitle}>Top Cities / Regions</h2>
            <span className={styles.sectionMeta}>Top {data?.cities?.length || 0}</span>
          </div>
          {!data?.cities?.length ? (
            <div className={styles.emptyText}>No city-level traffic data yet.</div>
          ) : (
            <div className={styles.list}>
              {data.cities.map((c) => (
                <div key={`${c.countryCode}-${c.city}`} className={styles.listRow}>
                  <span className={styles.rowPrimary}>
                    {c.city}
                    <span className={styles.rowSub}>{c.countryCode}</span>
                  </span>
                  <progress
                    className={styles.shareMeter}
                    value={c.sharePct}
                    max={100}
                    aria-label={`${c.city} traffic share`}
                  />
                  <span className={styles.rowNum}>
                    {c.visits.toLocaleString()}
                    <span className={styles.rowPct}>{c.sharePct.toFixed(1)}%</span>
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      <section className={styles.section}>
        <div className={styles.sectionHead}>
          <h2 className={styles.sectionTitle}>Upcoming Language Requests</h2>
          <span className={styles.sectionMeta}>
            {totalLangReqs.toLocaleString()} unique request{totalLangReqs === 1 ? "" : "s"}
          </span>
        </div>
        {!data?.languageRequests?.length ? (
          <div className={styles.emptyText}>
            No language requests submitted yet. Users can request upcoming languages from the
            Language page on Web and Mobile.
          </div>
        ) : (
          <div className={styles.list}>
            {data.languageRequests.map((item) => {
              const meta = getLanguageByCode(item.languageCode);
              const pct =
                totalLangReqs > 0 ? Math.round((item.requestCount / totalLangReqs) * 1000) / 10 : 0;
              return (
                <div key={item.languageCode} className={styles.listRow}>
                  <span className={styles.rowPrimary}>
                    {meta.code === item.languageCode ? meta.name : item.languageCode}
                    <span className={styles.rowSub}>{item.languageCode}</span>
                  </span>
                  <progress
                    className={styles.shareMeter}
                    value={pct}
                    max={100}
                    aria-label={`${item.languageCode} request share`}
                  />
                  <span className={styles.rowNum}>
                    {item.requestCount.toLocaleString()}
                    <span className={styles.rowPct}>{pct.toFixed(1)}%</span>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}
