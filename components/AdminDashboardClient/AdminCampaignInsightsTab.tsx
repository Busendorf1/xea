"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Archive, Trash2, RefreshCw, TrendingUp, AlertTriangle, FolderArchive } from "lucide-react";
import styles from "./page.module.css";
import { buildCampaignPerformanceReport } from "@/lib/ads/campaignReport";
import { formatCurrency } from "@/lib/utils/currency";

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
    if (!rawUrl || rawUrl.toLowerCase() === "text") {
      return (
        <div
          style={{
            padding: "0.75rem",
            borderRadius: "8px",
            background: "rgba(255,255,255,0.03)",
            border: "1px dashed rgba(255,255,255,0.14)",
            fontSize: "0.8rem",
            color: "var(--text-muted)",
          }}
        >
          Text-only campaign
        </div>
      );
    }
    const firstUrl = rawUrl.split(",")[0].trim();
    const isVideo =
      row.ad_media_type === "video" || /\.(mp4|webm|mov|avi|mkv|3gp)$/i.test(firstUrl);
    if (isVideo) {
      return (
        <video
          src={firstUrl}
          controls
          preload="metadata"
          style={{ width: "100%", maxHeight: "220px", borderRadius: "8px", background: "#000" }}
        />
      );
    }
    return (
      <img
        src={firstUrl}
        alt="Ad creative"
        style={{ width: "100%", maxHeight: "220px", objectFit: "cover", borderRadius: "8px" }}
      />
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", flexWrap: "wrap", gap: "0.75rem" }}>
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
          className={styles.btnAction}
          style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
        >
          <RefreshCw size={14} className={loading ? "spin" : ""} />
          <span>{loading ? "Refreshing..." : "Refresh"}</span>
        </button>
      </div>

      <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between" }}>
        <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={() => { setBucket("successful"); setPage(0); }}
            className={`${styles.btnAction} ${bucket === "successful" ? styles.tabButtonActive : ""}`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              borderColor: bucket === "successful" ? "#10b981" : undefined,
              color: bucket === "successful" ? "#10b981" : undefined,
            }}
          >
            <TrendingUp size={14} /> Successful ≥75% ({counts.successful})
          </button>
          <button
            type="button"
            onClick={() => { setBucket("unsuccessful"); setPage(0); }}
            className={`${styles.btnAction} ${bucket === "unsuccessful" ? styles.tabButtonActive : ""}`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              borderColor: bucket === "unsuccessful" ? "#ef4444" : undefined,
              color: bucket === "unsuccessful" ? "#ef4444" : undefined,
            }}
          >
            <AlertTriangle size={14} /> Unsuccessful ≤25% ({counts.unsuccessful})
          </button>
          <button
            type="button"
            onClick={() => { setBucket("archived"); setPage(0); }}
            className={`${styles.btnAction} ${bucket === "archived" ? styles.tabButtonActive : ""}`}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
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
          placeholder="Filter by category, copy, rating, email, country..."
          style={{
            padding: "0.5rem 0.75rem",
            borderRadius: "8px",
            border: "1px solid var(--border-color, rgba(255,255,255,0.14))",
            background: "var(--card-bg, rgba(255,255,255,0.03))",
            color: "var(--foreground)",
            minWidth: "250px",
            fontSize: "0.85rem",
          }}
        />
      </div>

      {errorMsg && (
        <div
          style={{
            padding: "0.65rem 0.85rem",
            borderRadius: "8px",
            background: "rgba(239, 68, 68, 0.12)",
            border: "1px solid rgba(239, 68, 68, 0.35)",
            color: "#ef4444",
            fontSize: "0.84rem",
          }}
        >
          {errorMsg}
        </div>
      )}

      {loading && rows.length === 0 ? (
        <div style={{ padding: "2rem", textAlign: "center", color: "var(--text-muted)" }}>
          Loading ad outcome records...
        </div>
      ) : rows.length === 0 ? (
        <div
          style={{
            padding: "2rem",
            textAlign: "center",
            borderRadius: "12px",
            border: "1px solid var(--border-color, rgba(255,255,255,0.12))",
            color: "var(--text-muted)",
          }}
        >
          No campaigns in this bucket yet.
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(340px, 1fr))", gap: "1rem" }}>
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
                style={{
                  borderRadius: "12px",
                  border: "1px solid var(--border-color, rgba(255,255,255,0.12))",
                  padding: "1rem",
                  background: "var(--card-bg, rgba(255,255,255,0.02))",
                  display: "flex",
                  flexDirection: "column",
                  gap: "0.75rem",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem" }}>
                  <span style={{ fontWeight: 700, fontSize: "0.85rem" }}>
                    {row.ad_type || "Standard"} • {row.country || "Global"}
                  </span>
                  <span
                    style={{
                      fontSize: "0.75rem",
                      fontWeight: 700,
                      padding: "0.2rem 0.55rem",
                      borderRadius: "999px",
                      backgroundColor:
                        pct >= 75 ? "#10b981" : pct <= 25 ? "#ef4444" : "#3b82f6",
                      color: "#fff",
                    }}
                  >
                    {pct}% ({rating})
                  </span>
                </div>

                {renderCreativeMedia(row)}

                {row.ad_content && (
                  <p style={{ margin: 0, fontSize: "0.85rem", lineHeight: 1.45 }}>
                    {row.ad_content}
                  </p>
                )}

                <div
                  style={{
                    padding: "0.65rem 0.75rem",
                    borderRadius: "8px",
                    background: "rgba(255,255,255,0.04)",
                    fontSize: "0.8rem",
                    lineHeight: 1.45,
                  }}
                >
                  <div><strong>Report:</strong> {summary}</div>
                  <div style={{ marginTop: "0.25rem", color: "var(--text-muted)" }}>
                    Spend: {formatCurrency(Number(row.total_cost || 0), row.country, { convertFromNgn: true })} • Advertiser: {row.user_email || "—"} • Archived: {row.archived_at ? new Date(row.archived_at).toLocaleDateString() : "—"}
                  </div>
                </div>

                {segments.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: "0.35rem" }}>
                    {segments.map((seg, i) => (
                      <span
                        key={`${row.id}-seg-${i}`}
                        style={{
                          fontSize: "0.72rem",
                          padding: "0.15rem 0.45rem",
                          borderRadius: "6px",
                          background: "rgba(255,255,255,0.06)",
                        }}
                      >
                        {String(seg)}
                      </span>
                    ))}
                  </div>
                )}

                <div style={{ display: "flex", gap: "0.5rem", marginTop: "auto", paddingTop: "0.4rem" }}>
                  {bucket !== "archived" && (
                    <button
                      type="button"
                      disabled={busyId === row.id}
                      onClick={() => void handleAction(row.id, "archive")}
                      className={styles.btnAction}
                      style={{ flex: 1, display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "6px" }}
                    >
                      <Archive size={14} /> Archive
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busyId === row.id}
                    onClick={() => void handleAction(row.id, "delete")}
                    className={styles.btnAction}
                    style={{
                      flex: 1,
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: "6px",
                      color: "#ef4444",
                      borderColor: "rgba(239, 68, 68, 0.35)",
                    }}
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
