"use client";

import React, { useEffect, useState } from "react";
import { X, ShieldCheck, Globe, ExternalLink, RefreshCw, ArrowRight } from "lucide-react";
import styles from "./page.module.css";
import { AdminAdMediaBox } from "./AdminAdMediaBox";
import { AdminPollResultsBox } from "./AdminPollResultsBox";
import {
  getAdClickBreakdown,
  getAdPollSummary,
  getAdPostStyleLabel,
} from "./adminMetricsHelpers";
import type {
  AdAudienceIntelligence,
  AdAudienceUserEntry,
  AdFinancialSummary,
} from "@/lib/admin/adminMarketMetrics";

export interface AdminAdIntelligenceModalProps {
  adSummary: AdFinancialSummary | null;
  adId?: string | null;
  onClose: () => void;
  showAdminBalance: boolean;
  formatCurrency: (amount: number | string) => string;
  onSelectUser?: (email: string) => void;
  suppressEscape?: boolean;
}

type ModalSectionTab = "details" | "audience";
type AudienceSubTab = "viewers" | "clickers" | "time" | "earners";

function formatTargetingList(val: unknown): string {
  if (!val) return "";
  if (Array.isArray(val)) {
    return val.map((item) => String(item || "").trim()).filter(Boolean).join(", ");
  }
  return String(val).trim();
}

function formatStatusLabel(status?: string | null): string {
  if (status === "active") return "Running";
  if (status === "paused") return "Paused";
  if (status === "pending") return "Pending Approval";
  return "Concluded";
}

export function formatDurationCompact(totalSeconds: number): string {
  const secs = Math.max(0, Math.round(totalSeconds || 0));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

function formatDateTimeShort(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const CLICK_CHANNEL_LABELS: Record<string, string> = {
  phone: "Phone",
  whatsapp: "WhatsApp",
  website: "Website",
  email: "Email",
  product_cta: "Product CTA",
  ios: "iOS",
  android: "Android",
  watch_now: "Watch Now",
  read_more: "Read More",
  poll: "Poll Vote",
};

export default function AdminAdIntelligenceModal({
  adSummary,
  adId,
  onClose,
  showAdminBalance,
  formatCurrency,
  onSelectUser,
  suppressEscape = false,
}: AdminAdIntelligenceModalProps) {
  const targetId = adSummary?.id || adId || null;
  const AUDIENCE_PAGE_LIMIT = 25;

  const [modalTab, setModalTab] = useState<ModalSectionTab>("details");
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [fullAd, setFullAd] = useState<Record<string, unknown> | null>(
    adSummary?.raw || null
  );
  const [financials, setFinancials] = useState<AdFinancialSummary | null>(adSummary || null);
  const [audience, setAudience] = useState<AdAudienceIntelligence | null>(null);
  const [audienceTab, setAudienceTab] = useState<AudienceSubTab>("viewers");
  const [audiencePage, setAudiencePage] = useState(1);
  const [audienceTotal, setAudienceTotal] = useState(0);
  const [audienceHasMore, setAudienceHasMore] = useState(false);
  const [audienceItems, setAudienceItems] = useState<AdAudienceUserEntry[]>([]);

  useEffect(() => {
    if (!targetId) return;
    setModalTab("details");
    setFullAd(adSummary?.raw || null);
    setFinancials(adSummary || null);
    setAudience(null);
    setAudienceItems([]);
    setAudienceTotal(0);
    setAudienceHasMore(false);
    setErrorMsg(null);
    setAudienceTab("viewers");
    setAudiencePage(1);
  }, [targetId, adSummary]);

  useEffect(() => {
    if (!targetId) return;
    setErrorMsg(null);

    const controller = new AbortController();
    setLoading(true);
    fetch(
      `/api/admin/ad-details?id=${encodeURIComponent(
        targetId
      )}&includeAudience=true&audienceTab=${audienceTab}&page=${audiencePage}&limit=${AUDIENCE_PAGE_LIMIT}`,
      {
        signal: controller.signal,
        cache: "no-store",
      }
    )
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        if (!res.ok) {
          throw new Error(data?.error || "Failed to load ad intelligence");
        }
        if (data.ad) setFullAd(data.ad);
        if (data.financials) setFinancials(data.financials);
        if (data.audience) setAudience(data.audience);
        if (data.audiencePage) {
          setAudienceItems(
            Array.isArray(data.audiencePage.items) ? data.audiencePage.items : []
          );
          setAudienceTotal(Number(data.audiencePage.total || 0));
          setAudienceHasMore(Boolean(data.audiencePage.hasMore));
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted && err?.name !== "AbortError") {
          setErrorMsg(err?.message || "Failed to load full ad details");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [targetId, audienceTab, audiencePage]);

  useEffect(() => {
    if (!targetId || suppressEscape) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [targetId, suppressEscape, onClose]);

  if (!targetId) return null;

  const adObj = (fullAd || adSummary?.raw || {}) as Record<string, unknown>;
  const fin = financials || adSummary;
  const styleInfo = getAdPostStyleLabel(adObj);
  const clickBreakdown = getAdClickBreakdown(adObj);
  const pollSummary = getAdPollSummary(adObj);
  const targetUrl =
    adObj.action_website ||
    adObj.product_cta_link ||
    adObj.destination_url ||
    adObj.link_url ||
    adObj.target_url ||
    adObj.link ||
    adObj.website;

  const targetingIndustries = formatTargetingList(adObj.industry);
  const targetingInterests = formatTargetingList(adObj.interest);
  const targetingAgeRange =
    Array.isArray(adObj.age_range) && adObj.age_range.length >= 2
      ? `${adObj.age_range[0]}–${adObj.age_range[1]} yrs`
      : null;
  const targetingGender =
    typeof adObj.gender === "string" && adObj.gender.trim() ? adObj.gender.trim() : null;
  const campaignDays = Number(adObj.campaign_days || 0);
  const freqCap = Number(adObj.user_frequency_cap || 0);

  const maskMoney = (v: number | string) =>
    showAdminBalance ? formatCurrency(v) : "₦••••••••";

  const activeAudienceRows: AdAudienceUserEntry[] =
    audienceItems.length > 0
      ? audienceItems
      : !audience
      ? []
      : audienceTab === "viewers"
      ? audience.viewers
      : audienceTab === "clickers"
      ? audience.clickers
      : audienceTab === "time"
      ? audience.topTimeSpent
      : audience.topEarners;

  const hasAudienceLoaded = audience !== null;
  const platformEarnedOnAd =
    fin && audience
      ? Math.max(
          0,
          Math.round((fin.consumedSpend - (audience.summary.totalPaidToEarners || 0)) * 100) / 100
        )
      : null;

  const totalAudienceCount = audienceTotal || activeAudienceRows.length;
  const totalAudiencePages = Math.max(1, Math.ceil(totalAudienceCount / AUDIENCE_PAGE_LIMIT));

  return (
    <div
      role="presentation"
      className={styles.modalOverlay}
      onClick={onClose}
    >
      <div className={styles.edModal} onClick={(e) => e.stopPropagation()}>
        {/* Sticky Editorial Header */}
        <div className={styles.edModalHeader}>
          <div style={{ minWidth: 0 }}>
            <h3 className={styles.edModalTitle}>{fin?.title || "Campaign Intelligence"}</h3>
            <div className={styles.edModalMetaRow}>
              {fin && (
                <>
                  <span
                    className={`${styles.edStatus} ${
                      fin.status === "concluded" ? styles.edStatusMuted : ""
                    }`}
                  >
                    <span
                      className={`${styles.edStatusDot} ${
                        fin.status === "active"
                          ? styles.edStatusDotLive
                          : fin.status === "paused" || fin.status === "pending"
                          ? styles.edStatusDotPaused
                          : ""
                      }`}
                    />
                    {formatStatusLabel(fin.status)}
                  </span>
                  <span>·</span>
                </>
              )}
              <span>{fin?.categoryLabel || String(adObj.ad_type || "Campaign")}</span>
              {styleInfo.isAdminPost && (
                <>
                  <span>·</span>
                  <span>Admin Free Post</span>
                </>
              )}
              <span>·</span>
              <span>
                ID: <code>{targetId}</code>
              </span>
            </div>
          </div>

          <button
            type="button"
            className={styles.btnClose}
            onClick={onClose}
            title="Close"
            aria-label="Close modal"
          >
            <X size={20} />
          </button>
        </div>

        {/* Dedicated Modal Underline Tabs */}
        <nav className={styles.edModalSubNav} aria-label="Campaign intelligence sections">
          <button
            type="button"
            onClick={() => setModalTab("details")}
            className={`${styles.edTabItem} ${
              modalTab === "details" ? styles.edTabItemActive : ""
            }`}
          >
            <span>Campaign Details &amp; Financials</span>
          </button>

          <button
            type="button"
            onClick={() => setModalTab("audience")}
            className={`${styles.edTabItem} ${
              modalTab === "audience" ? styles.edTabItemActive : ""
            }`}
          >
            <span>Audience &amp; Engagement</span>
            {audience && (
              <span className={styles.edTabCount}>
                {audience.summary.uniqueViewers.toLocaleString()} viewers ·{" "}
                {audience.summary.uniqueClickers.toLocaleString()} clickers
              </span>
            )}
          </button>
        </nav>

        <div className={styles.edModalBody}>
          {errorMsg && <div className={styles.errorText}>{errorMsg}</div>}

          {/* ============================================================
              MODAL TAB 1: CAMPAIGN DETAILS & FINANCIALS
             ============================================================ */}
          {modalTab === "details" && !fin && loading && (
            <div className={styles.emptyStateText}>
              <RefreshCw
                size={14}
                className="spin"
                style={{ marginRight: 6, verticalAlign: "middle" }}
              />
              Loading campaign details &amp; financials...
            </div>
          )}

          {modalTab === "details" && (fin || !loading) && (
            <>
              {/* Creative & Campaign Specs */}
              <div className={styles.edModalSection}>
                <div className={styles.edModalSplit}>
                  <div className={styles.edMediaFrame}>
                    <AdminAdMediaBox
                      adMedia={String(adObj.ad_media || adObj.ad_media_url || "")}
                      adMediaType={String(adObj.ad_media_type || "")}
                    />
                  </div>

                  <div style={{ display: "flex", flexDirection: "column", gap: "1.25rem" }}>
                    {/* Delivery Progress */}
                    {fin && (
                      <div>
                        <div className={styles.edRatioLegend} style={{ marginBottom: 6 }}>
                          <span>Delivery Progress</span>
                          <span>
                            <strong>{fin.totalViews.toLocaleString()}</strong> /{" "}
                            {fin.targetImpressions > 0
                              ? fin.targetImpressions.toLocaleString()
                              : "∞"}{" "}
                            views ({fin.progressPercent}%)
                          </span>
                        </div>
                        <div className={styles.edThinProgress}>
                          <div
                            className={styles.edThinProgressFill}
                            style={{ width: `${Math.min(100, Math.max(0, fin.progressPercent))}%` }}
                          />
                        </div>
                        <div className={styles.edCellSub} style={{ marginTop: 6 }}>
                          {fin.totalCtaClicks.toLocaleString()} CTA clicks · {fin.ctr.toFixed(2)}%
                          CTR
                        </div>
                      </div>
                    )}

                    {/* Clean Key-Value Spec Ledger */}
                    <div className={styles.edLedgerList}>
                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKey}>Advertiser</span>
                        <span className={styles.edLedgerVal}>
                          {fin?.userEmail ? (
                            <button
                              type="button"
                              className={styles.edLinkBtn}
                              onClick={() => onSelectUser?.(fin.userEmail)}
                            >
                              {fin.userEmail}
                            </button>
                          ) : (
                            "—"
                          )}
                        </span>
                      </div>

                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKey}>Geo Targeting</span>
                        <span className={styles.edLedgerVal}>
                          {[adObj.province, adObj.state, adObj.country]
                            .filter(Boolean)
                            .join(", ") || "Global"}
                        </span>
                      </div>

                      {(targetingGender || targetingAgeRange) && (
                        <div className={styles.edLedgerRow}>
                          <span className={styles.edLedgerKey}>Audience Profile</span>
                          <span className={styles.edLedgerVal}>
                            {[targetingGender, targetingAgeRange].filter(Boolean).join(" · ")}
                          </span>
                        </div>
                      )}

                      {(campaignDays > 0 || freqCap > 0) && (
                        <div className={styles.edLedgerRow}>
                          <span className={styles.edLedgerKey}>Schedule &amp; Cap</span>
                          <span className={styles.edLedgerVal}>
                            {[
                              campaignDays > 0 ? `${campaignDays} days` : null,
                              freqCap > 0 ? `${freqCap}/user cap` : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </div>
                      )}

                      {targetingIndustries && (
                        <div className={styles.edLedgerRow}>
                          <span className={styles.edLedgerKey}>Industries</span>
                          <span
                            className={styles.edLedgerVal}
                            style={{ whiteSpace: "normal", textAlign: "right" }}
                          >
                            {targetingIndustries}
                          </span>
                        </div>
                      )}

                      {targetingInterests && (
                        <div className={styles.edLedgerRow}>
                          <span className={styles.edLedgerKey}>Interests</span>
                          <span
                            className={styles.edLedgerVal}
                            style={{ whiteSpace: "normal", textAlign: "right" }}
                          >
                            {targetingInterests}
                          </span>
                        </div>
                      )}

                      <div className={styles.edLedgerRow}>
                        <span className={styles.edLedgerKey}>Created</span>
                        <span className={styles.edLedgerVal}>
                          {formatDateTimeShort(fin?.createdAt)}
                        </span>
                      </div>

                      {fin?.completedAt && (
                        <div className={styles.edLedgerRow}>
                          <span className={styles.edLedgerKey}>Concluded</span>
                          <span className={styles.edLedgerVal}>
                            {formatDateTimeShort(fin.completedAt)}
                          </span>
                        </div>
                      )}

                      {fin && fin.mutualAddsCount > 0 && (
                        <div className={styles.edLedgerRow}>
                          <span className={styles.edLedgerKey}>Mutuals Gained</span>
                          <span className={styles.edLedgerVal}>
                            {fin.mutualAddsCount.toLocaleString()}
                          </span>
                        </div>
                      )}

                      {fin && fin.fraudIntercepted > 0 && (
                        <div className={styles.edLedgerRow}>
                          <span className={styles.edLedgerKey}>Fraud Shield</span>
                          <span className={`${styles.edLedgerVal} ${styles.edLedgerValPositive}`}>
                            <ShieldCheck
                              size={13}
                              style={{ verticalAlign: "middle", marginRight: 4 }}
                            />
                            {fin.fraudIntercepted.toLocaleString()} blocked
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Financial Breakdown */}
              <div className={styles.edModalSection}>
                <p className={styles.edSectionEyebrow}>Campaign Financials</p>
                <div className={styles.edModalFinGrid} style={{ marginTop: "0.75rem" }}>
                  <div className={styles.edMetricCellFlat}>
                    <span className={styles.edMetricLabel}>Total Budget</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {fin?.isAdminPost ? "₦0 (Free)" : maskMoney(fin?.totalBudget || 0)}
                    </span>
                  </div>

                  <div className={styles.edMetricCellFlat}>
                    <span className={styles.edMetricLabel}>Spent So Far</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {fin?.isAdminPost ? "₦0" : maskMoney(fin?.consumedSpend || 0)}
                    </span>
                  </div>

                  <div className={styles.edMetricCellFlat}>
                    <span className={styles.edMetricLabel}>In Circulation</span>
                    <span
                      className={`${styles.edMetricValue} ${styles.edMetricValueMd} ${styles.edMetricValuePositive}`}
                    >
                      {fin?.isAdminPost ? "₦0" : maskMoney(fin?.remainingCirculation || 0)}
                    </span>
                  </div>

                  <div className={styles.edMetricCellFlat}>
                    <span className={styles.edMetricLabel}>Paid to Earners</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {!hasAudienceLoaded && loading
                        ? "—"
                        : maskMoney(audience?.summary.totalPaidToEarners ?? 0)}
                    </span>
                  </div>

                  <div className={styles.edMetricCellFlat}>
                    <span className={styles.edMetricLabel}>Est. Platform Margin</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {fin?.isAdminPost
                        ? "₦0"
                        : platformEarnedOnAd === null && loading
                        ? "—"
                        : maskMoney(platformEarnedOnAd ?? 0)}
                    </span>
                  </div>

                  <div className={styles.edMetricCellFlat}>
                    <span className={styles.edMetricLabel}>CPI / Bid</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {fin?.isAdminPost ? "₦0" : maskMoney(fin?.costPerImpression || 0)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Copy, CTA Channels, Poll & Target URL */}
              {(Boolean(adObj.ad_content) ||
                clickBreakdown.length > 0 ||
                Boolean(pollSummary) ||
                Boolean(targetUrl)) && (
                <div className={styles.edModalSection}>
                  {Boolean(adObj.ad_content) && (
                    <div style={{ marginBottom: "1.25rem" }}>
                      <p className={styles.edSectionEyebrow}>Ad Copy</p>
                      <p className={styles.edModalCopyText}>{String(adObj.ad_content)}</p>
                    </div>
                  )}

                  {clickBreakdown.length > 0 && (
                    <div style={{ marginBottom: "1.25rem" }}>
                      <p className={styles.edSectionEyebrow}>CTA Channel Breakdown</p>
                      <div className={styles.edChannelList}>
                        {clickBreakdown.map((ch) => (
                          <span key={ch.key} className={styles.edChannelTag}>
                            {ch.label}: <strong>{ch.count.toLocaleString()}</strong>
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {pollSummary && (
                    <div style={{ marginBottom: "1.25rem" }}>
                      <AdminPollResultsBox ad={adObj} />
                    </div>
                  )}

                  {Boolean(targetUrl) && (
                    <div>
                      <p className={styles.edSectionEyebrow}>Destination URL</p>
                      <div className={styles.edUrlRow}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                          <Globe size={15} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                          <a
                            href={String(targetUrl)}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {String(targetUrl)}
                          </a>
                        </div>
                        <ExternalLink size={14} color="var(--text-muted)" style={{ flexShrink: 0 }} />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Quick Transition to Audience View */}
              <div className={styles.edAudienceCtaRow}>
                <span className={styles.edCellSub}>
                  {audience
                    ? `${audience.summary.uniqueViewers.toLocaleString()} people saw this ad · ${audience.summary.uniqueClickers.toLocaleString()} clicked · ${audience.summary.uniqueEarners.toLocaleString()} earned · Avg focus ${formatDurationCompact(audience.summary.avgFocusSecondsPerViewer)}`
                    : "Loading audience telemetry..."}
                </span>
                <button
                  type="button"
                  onClick={() => setModalTab("audience")}
                  className={styles.edPrimaryBtn}
                >
                  <span>Inspect Audience &amp; Earners</span>
                  <ArrowRight size={14} />
                </button>
              </div>
            </>
          )}

          {/* ============================================================
              MODAL TAB 2: AUDIENCE & ENGAGEMENT
             ============================================================ */}
          {modalTab === "audience" && (
            <>
              {/* 4-Metric Audience Summary Strip */}
              <div className={styles.edModalSection}>
                <div className={styles.edMetricGrid}>
                  <div className={styles.edMetricCell}>
                    <span className={styles.edMetricLabel}>People Who Saw</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {!hasAudienceLoaded && loading
                        ? "—"
                        : (audience?.summary.uniqueViewers ?? 0).toLocaleString()}
                    </span>
                    <span className={styles.edMetricNote}>
                      {(audience?.summary.totalViews ?? fin?.totalViews ?? 0).toLocaleString()}{" "}
                      total views
                    </span>
                  </div>

                  <div className={styles.edMetricCell}>
                    <span className={styles.edMetricLabel}>People Who Clicked</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {!hasAudienceLoaded && loading
                        ? "—"
                        : (audience?.summary.uniqueClickers ?? 0).toLocaleString()}
                    </span>
                    <span className={styles.edMetricNote}>
                      {(fin?.totalCtaClicks ?? 0).toLocaleString()} total CTA clicks
                    </span>
                  </div>

                  <div className={styles.edMetricCell}>
                    <span className={styles.edMetricLabel}>Unique Earners</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {!hasAudienceLoaded && loading
                        ? "—"
                        : (audience?.summary.uniqueEarners ?? 0).toLocaleString()}
                    </span>
                    <span className={styles.edMetricNote}>
                      {!hasAudienceLoaded && loading
                        ? "Syncing earner payouts..."
                        : `${maskMoney(audience?.summary.totalPaidToEarners ?? 0)} paid out`}
                    </span>
                  </div>

                  <div className={styles.edMetricCell}>
                    <span className={styles.edMetricLabel}>Avg Focus Time</span>
                    <span className={`${styles.edMetricValue} ${styles.edMetricValueMd}`}>
                      {!hasAudienceLoaded && loading
                        ? "—"
                        : formatDurationCompact(audience?.summary.avgFocusSecondsPerViewer ?? 0)}
                    </span>
                    <span className={styles.edMetricNote}>
                      {!hasAudienceLoaded && loading
                        ? "Syncing attention time..."
                        : `Total ${formatDurationCompact(audience?.summary.totalFocusSeconds ?? 0)}`}
                    </span>
                  </div>
                </div>
              </div>

              {/* Audience Filter & Full-Height Table */}
              <div className={styles.edModalSection}>
                <div className={styles.edToolbar}>
                  <div className={styles.edSegmented} role="group" aria-label="Audience segment">
                    {(
                      [
                        {
                          id: "viewers",
                          label: hasAudienceLoaded
                            ? `Who Saw (${audience.summary.uniqueViewers.toLocaleString()})`
                            : "Who Saw",
                        },
                        {
                          id: "clickers",
                          label: hasAudienceLoaded
                            ? `Who Clicked (${audience.summary.uniqueClickers.toLocaleString()})`
                            : "Who Clicked",
                        },
                        { id: "time", label: "Most Time Spent" },
                        {
                          id: "earners",
                          label: hasAudienceLoaded
                            ? `Earned Most (${audience.summary.uniqueEarners.toLocaleString()})`
                            : "Earned Most",
                        },
                      ] as const
                    ).map((seg) => (
                      <button
                        key={seg.id}
                        type="button"
                        onClick={() => {
                          if (audienceTab !== seg.id) {
                            setAudienceItems([]);
                            setAudienceTotal(0);
                            setAudienceHasMore(false);
                          }
                          setAudienceTab(seg.id);
                          setAudiencePage(1);
                        }}
                        className={`${styles.edSegBtn} ${
                          audienceTab === seg.id ? styles.edSegBtnActive : ""
                        }`}
                      >
                        {seg.label}
                      </button>
                    ))}
                  </div>
                </div>

                {loading ? (
                  <div className={styles.emptyStateText}>
                    <RefreshCw
                      size={14}
                      className="spin"
                      style={{ marginRight: 6, verticalAlign: "middle" }}
                    />
                    Loading audience (page {audiencePage})...
                  </div>
                ) : activeAudienceRows.length === 0 ? (
                  <div className={styles.emptyStateText}>
                    {audienceTab === "clickers" && fin && fin.totalCtaClicks > 0
                      ? `Aggregate CTA clicks recorded: ${fin.totalCtaClicks.toLocaleString()}. Individual clicker records will appear here as new clicks are logged.`
                      : "No individual user records captured in this category yet."}
                  </div>
                ) : (
                  <>
                    <div className={styles.edTableWrap}>
                      <table className={styles.edTable}>
                        <thead>
                          <tr>
                            <th className={styles.edTh}>#</th>
                            <th className={styles.edTh}>User</th>
                            <th className={`${styles.edTh} ${styles.edThRight}`}>Views</th>
                            <th className={styles.edTh}>Clicks / Channels</th>
                            <th className={`${styles.edTh} ${styles.edThRight}`}>Time Spent</th>
                            <th className={`${styles.edTh} ${styles.edThRight}`}>Earned</th>
                            <th className={`${styles.edTh} ${styles.edThRight}`}>Last Seen</th>
                          </tr>
                        </thead>
                        <tbody>
                          {activeAudienceRows.map((row, idx) => (
                            <tr key={row.userEmail}>
                              <td className={styles.edTd}>
                                <span className={styles.edCellSub}>
                                  {(audiencePage - 1) * AUDIENCE_PAGE_LIMIT + idx + 1}
                                </span>
                              </td>
                              <td className={styles.edTd}>
                                <button
                                  type="button"
                                  className={styles.edLinkBtn}
                                  onClick={() => onSelectUser?.(row.userEmail)}
                                >
                                  {row.displayName}
                                </button>
                                <div className={styles.edCellSub}>
                                  {row.username ? `${row.username} · ` : ""}
                                  {row.userEmail}
                                </div>
                              </td>
                              <td className={`${styles.edTd} ${styles.edTdRight}`}>
                                {row.views.toLocaleString()}
                              </td>
                              <td className={styles.edTd}>
                                {row.totalClicks > 0 ? (
                                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                                    {row.clickChannels.map((ch) => (
                                      <span key={ch.clickType} className={styles.edChannelTag}>
                                        {CLICK_CHANNEL_LABELS[ch.clickType] || ch.clickType} (
                                        {ch.count})
                                      </span>
                                    ))}
                                  </div>
                                ) : (
                                  <span className={styles.edCellSub}>—</span>
                                )}
                              </td>
                              <td className={`${styles.edTd} ${styles.edTdRight}`}>
                                {formatDurationCompact(row.focusSeconds)}
                                {row.focusIsEstimated && (
                                  <span
                                    title="Derived from verified view count & payout share"
                                    className={styles.edCellSub}
                                    style={{ marginLeft: 4 }}
                                  >
                                    (est.)
                                  </span>
                                )}
                              </td>
                              <td
                                className={`${styles.edTd} ${styles.edTdRight} ${styles.edNumPositive}`}
                              >
                                {maskMoney(row.totalEarned)}
                              </td>
                              <td className={`${styles.edTd} ${styles.edTdRight}`}>
                                <span className={styles.edCellSub}>
                                  {formatDateTimeShort(row.lastActiveAt)}
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    <div className={styles.edPaginationBar}>
                      <span>
                        Showing {(audiencePage - 1) * AUDIENCE_PAGE_LIMIT + 1}–
                        {Math.min(
                          totalAudienceCount,
                          (audiencePage - 1) * AUDIENCE_PAGE_LIMIT + activeAudienceRows.length
                        )}{" "}
                        of {totalAudienceCount.toLocaleString()}
                      </span>
                      <div className={styles.edPaginationControls}>
                        <button
                          type="button"
                          className={styles.edGhostBtn}
                          disabled={audiencePage <= 1 || loading}
                          onClick={() => setAudiencePage((p) => Math.max(1, p - 1))}
                        >
                          Previous
                        </button>
                        <span>
                          Page {audiencePage} / {totalAudiencePages}
                        </span>
                        <button
                          type="button"
                          className={styles.edGhostBtn}
                          disabled={!audienceHasMore || loading}
                          onClick={() => setAudiencePage((p) => p + 1)}
                        >
                          Next
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
