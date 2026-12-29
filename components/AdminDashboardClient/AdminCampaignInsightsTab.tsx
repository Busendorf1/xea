"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Archive, Trash2, RefreshCw, TrendingUp, AlertTriangle, FolderArchive } from "lucide-react";
import styles from "./adminStyles";
import insightStyles from "./AdminCampaignInsights.module.css";
import { buildCampaignPerformanceReport } from "@/lib/ads/campaignReport";
import type { CampaignInsightsRollup } from "@/lib/ads/campaignInsightsRollup";
import AdminCampaignInsightsRollup from "./AdminCampaignInsightsRollup";
import { getAdTotalSpend } from "./adminMetricsHelpers";
import { formatCurrency } from "@/lib/utils/currency";
import { parseMediaUrls } from "@/lib/utils/parsers";

type InsightBucket = "successful" | "unsuccessful" | "archived";

interface AdminCampaignInsightsTabProps {
  renderPagination: (
    currentPage: number,
    setCurrentPage: (p: number) => void,
    totalCount: number,
    limit?: number,
    setLimit?: (l: number) => void
  ) => React.ReactNode;
}

export default function AdminCampaignInsightsTab({ renderPagination }: AdminCampaignInsightsTabProps) {
  const [bucket, setBucket] = useState<InsightBucket>("successful");
  const [rows, setRows] = useState<any[]>([]);
  const [summaryRollup, setSummaryRollup] = useState<CampaignInsightsRollup | null>(null);
  const [counts, setCounts] = useState({ successful: 0, unsuccessful: 0, archived: 0 });
  const [totalCount, setTotalCount] = useState(0);
  const [page, setPage] = useState(0);
  const [limit, setLimit] = useState(10);
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadInsights = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const qs = new URLSearchParams({
        bucket,
        page: String(page),
        limit: String(limit),
      });
      if (search.trim()) qs.set("search", search.trim());
      const res = await fetch(`/api/admin/campaign-insights?${qs.toString()}`, {
        cache: "no-store",
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(json.error || "Failed to load campaign insights.");
      }
      setRows(Array.isArray(json.data) ? json.data : []);
      setSummaryRollup(json.summaryRollup || null);
      setTotalCount(Number(json.count || 0));
      if (json.counts) {
        setCounts({
          successful: Number(json.counts.successful || 0),
          unsuccessful: Number(json.counts.unsuccessful || 0),
          archived: Number(json.counts.archived || 0),
        });
      }
    } catch (err: any) {
      setErrorMsg(err?.message || "Failed to fetch campaign insights.");
    } finally {
      setLoading(false);
    }
  }, [bucket, page, limit, search]);

  useEffect(() => {
    void loadInsights();
  }, [loadInsights]);

  useEffect(() => {
    const onAdminRefresh = (e: Event) => {
      if ((e as CustomEvent<{ tab?: string }>).detail?.tab === "campaign-insights") {
        void loadInsights();
      }
    };
    window.addEventListener("paayh:admin-refresh", onAdminRefresh);
    return () => window.removeEventListener("paayh:admin-refresh", onAdminRefresh);
  }, [loadInsights]);

  const handleAction = async (rowId: string, action: "archive" | "delete") => {
    if (busyId) return;
    setBusyId(rowId);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/admin/campaign-insights", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bucket, id: rowId, action }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        throw new Error(json.error || `Failed to ${action} insight record.`);
      }
      await loadInsights();
    } catch (err: any) {
      setErrorMsg(err?.message || "Action failed.");
    } finally {
      setBusyId(null);
    }
  };

  const renderCreativeMedia = (row: any) => {
    const rawUrl = String(row.ad_media_url || row.raw_payload?.ad_media || "").trim();
    const urls = parseMediaUrls(rawUrl);
    if (urls.length === 0) {
      return (
        <div className={insightStyles.creativePlaceholder}>
          Text-only campaign
        </div>
      );
    }
    const firstUrl = urls[0];
    const isVideo =
      row.ad_media_type === "video" || /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(firstUrl);
    if (isVideo) {
      return (
        <video
          src={firstUrl}
          controls
          preload="metadata"
          className={insightStyles.creativeVideo}
        />
      );
    }
    return (
      <img
        src={firstUrl}
        alt="Ad creative"
        className={insightStyles.creativeImage}
      />
    );
  };

  return (
    <div className={insightStyles.insightsRoot}>
      <div className={insightStyles.headerRow}>
        <div>
          <h1 className={styles.sectionTitle}>Ad Outcome Learning & Archives</h1>
          <p className={styles.sectionSubtitle}>
            Inspect exited campaigns (≥75% successful, ≤25% unsuccessful, and archived) to study creative, category, offer, and targeting performance.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadInsights()}
          disabled={loading}
          className={`${styles.btnAction} ${insightStyles.inlineActionBtn}`}
        >
          <RefreshCw size={14} className={loading ? "spin" : ""} />
          <span>{loading ? "Refreshing..." : "Refresh"}</span>
        </button>
      </div>

      <div className={insightStyles.toolbarRow}>
        <div className={insightStyles.bucketGroup}>
          <button
            type="button"
            onClick={() => { setBucket("successful"); setPage(0); }}
            className={`${styles.btnAction} ${insightStyles.bucketBtn} ${bucket === "successful" ? `${styles.tabButtonActive} ${insightStyles.bucketBtnSuccessActive}` : ""}`}
          >
            <TrendingUp size={14} /> Successful ≥75% ({counts.successful})
          </button>
          <button
            type="button"
            onClick={() => { setBucket("unsuccessful"); setPage(0); }}
            className={`${styles.btnAction} ${insightStyles.bucketBtn} ${bucket === "unsuccessful" ? `${styles.tabButtonActive} ${insightStyles.bucketBtnDangerActive}` : ""}`}
          >
            <AlertTriangle size={14} /> Unsuccessful ≤25% ({counts.unsuccessful})
          </button>
          <button
            type="button"
            onClick={() => { setBucket("archived"); setPage(0); }}
            className={`${styles.btnAction} ${insightStyles.bucketBtn} ${bucket === "archived" ? styles.tabButtonActive : ""}`}
          >
            <FolderArchive size={14} /> Archived ({counts.archived})
          </button>
        </div>

        <input
          type="text"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(0);
          }}
          placeholder="Filter by exact ID, email, ad type, rating, or country..."
          className={insightStyles.searchInput}
        />
      </div>

      {errorMsg && (
        <div className={insightStyles.errorBanner}>
          {errorMsg}
        </div>
      )}

      <AdminCampaignInsightsRollup rollup={summaryRollup} totalCount={totalCount} />

      {loading && rows.length === 0 ? (
        <div className={insightStyles.loadingState}>
          Loading ad outcome records...
        </div>
      ) : rows.length === 0 ? (
        <div className={insightStyles.emptyState}>
          No campaigns in this bucket yet.
        </div>
      ) : (
        <div className={insightStyles.cardsGrid}>
          {rows.map((row) => {
            const report = buildCampaignPerformanceReport(row);
            const pct = Number(row.success_percentage ?? report.successPercentage);
            const rating = row.performance_rating || report.rating;
            const summary = row.report_summary || report.summaryText;
            const segments = [
              ...(Array.isArray(row.industry) ? row.industry : []),
              ...(Array.isArray(row.interest) ? row.interest : []),
              ...(Array.isArray(row.lifestyle) ? row.lifestyle : []),
              ...(Array.isArray(row.behavior) ? row.behavior : []),
              ...(Array.isArray(row.personality) ? row.personality : []),
            ].slice(0, 8);

            return (
              <div
                key={row.id}
                className={insightStyles.insightCard}
              >
                <div className={insightStyles.cardHeaderRow}>
                  <span className={insightStyles.cardMetaLabel}>
                    {row.ad_type || "Standard"} • {row.country || "Global"}
                  </span>
                  <span
                    className={`${insightStyles.scoreBadge} ${
                      pct >= 75
                        ? insightStyles.scoreBadgeSuccess
                        : pct <= 25
                          ? insightStyles.scoreBadgeDanger
                          : insightStyles.scoreBadgeNeutral
                    }`}
                  >
                    {pct}% ({rating})
                  </span>
                </div>

                {renderCreativeMedia(row)}

                {row.ad_content && (
                  <p className={insightStyles.adContentCopy}>
                    {row.ad_content}
                  </p>
                )}

                <div className={insightStyles.reportBox}>
                  <div><strong>Report:</strong> {summary}</div>
                  <div className={insightStyles.reportMetaRow}>
                    Spend: {formatCurrency(getAdTotalSpend(row), row.country, { convertFromNgn: true })} • Advertiser: {row.user_email || "—"} • Archived: {row.archived_at ? new Date(row.archived_at).toLocaleDateString() : "—"}
                  </div>
                  {(report.bookmarkCount > 0 ||
                    report.pinCount > 0 ||
                    report.pitchRequestCount > 0 ||
                    report.fraudInterceptedCount > 0 ||
                    report.inquiryBoughtCount > 0 ||
                    report.inquiryTalkingCount > 0 ||
                    report.inquiryNotYetCount > 0) && (
                    <div
                      className={insightStyles.reportMetaRow}
                      title="Replies (B/T/N): Bought or booked / Talking / Not yet"
                    >
                      Bookmarks: {report.bookmarkCount.toLocaleString()} • Pinned: {report.pinCount.toLocaleString()} • Pitches: {report.pitchRequestCount.toLocaleString()} • Blocked: {report.fraudInterceptedCount.toLocaleString()}
                      {(report.inquiryBoughtCount > 0 ||
                        report.inquiryTalkingCount > 0 ||
                        report.inquiryNotYetCount > 0) &&
                        ` • Replies (B/T/N): ${report.inquiryBoughtCount}/${report.inquiryTalkingCount}/${report.inquiryNotYetCount}`}
                    </div>
                  )}
                </div>

                {segments.length > 0 && (
                  <div className={insightStyles.segmentsRow}>
                    {segments.map((seg, i) => (
                      <span
                        key={`${row.id}-seg-${i}`}
                        className={insightStyles.segmentChip}
                      >
                        {String(seg)}
                      </span>
                    ))}
                  </div>
                )}

                <div className={insightStyles.cardActionsRow}>
                  {bucket !== "archived" && (
                    <button
                      type="button"
                      disabled={busyId === row.id}
                      onClick={() => void handleAction(row.id, "archive")}
                      className={`${styles.btnAction} ${insightStyles.cardActionBtn}`}
                    >
                      <Archive size={14} /> Archive
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyId === row.id}
                    onClick={() => void handleAction(row.id, "delete")}
                    className={`${styles.btnAction} ${insightStyles.cardActionBtn} ${insightStyles.cardDeleteBtn}`}
                  >
                    <Trash2 size={14} /> Delete
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {renderPagination(page, setPage, totalCount, limit, setLimit)}
    </div>
  );
}
