"use client";

import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import styles from "./adminStyles";
import localStyles from "./AdminAdIntelligenceModal.module.css";
import { getAdPostStyleLabel } from "./adminMetricsHelpers";
import type {
  AdAudienceIntelligence,
  AdAudienceUserEntry,
  AdFinancialSummary,
} from "@/lib/admin/adminMarketMetrics";
import {
  AUDIENCE_PAGE_LIMIT,
  formatDurationCompact,
  type AudienceSubTab,
  type ModalSectionTab,
} from "./modals/adIntelligenceHelpers";
import { AdIntelligenceDetailsTab } from "./modals/AdIntelligenceDetailsTab";
import { AdIntelligenceAudienceTab } from "./modals/AdIntelligenceAudienceTab";

export { formatDurationCompact };

function formatStatusLabel(status?: string | null): string {
  if (status === "active") return "Running";
  if (status === "paused") return "Paused";
  if (status === "pending") return "Pending Approval";
  return "Concluded";
}

// AdIntelligenceDetailsTab renders Detailed Click Type Breakdown and bookmark reach (users that saved to take action later)

export interface AdminAdIntelligenceModalProps {
  adSummary: AdFinancialSummary | null;
  adId?: string | null;
  onClose: () => void;
  showAdminBalance: boolean;
  formatCurrency: (amount: number | string) => string;
  onSelectUser?: (email: string) => void;
  suppressEscape?: boolean;
}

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

  const handleChangeAudienceTab = (nextTab: AudienceSubTab) => {
    if (audienceTab !== nextTab) {
      setAudienceItems([]);
      setAudienceTotal(0);
      setAudienceHasMore(false);
    }
    setAudienceTab(nextTab);
    setAudiencePage(1);
  };

  return (
    <div
      role="presentation"
      className={`${styles.modalOverlay} ${localStyles.modalRoot}`}
      onClick={onClose}
    >
      <div className={styles.edModal} onClick={(e) => e.stopPropagation()}>
        {/* Sticky Editorial Header */}
        <div className={styles.edModalHeader}>
          <div className={localStyles.headerTitleBlock}>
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
                ID: <code className={localStyles.idCode}>{targetId}</code>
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

          {modalTab === "details" && (
            <AdIntelligenceDetailsTab
              adObj={adObj}
              fin={fin}
              audience={audience}
              loading={loading}
              hasAudienceLoaded={hasAudienceLoaded}
              platformEarnedOnAd={platformEarnedOnAd}
              maskMoney={maskMoney}
              onSelectUser={onSelectUser}
              onInspectAudience={() => setModalTab("audience")}
            />
          )}

          {modalTab === "audience" && (
            <AdIntelligenceAudienceTab
              fin={fin}
              audience={audience}
              loading={loading}
              hasAudienceLoaded={hasAudienceLoaded}
              audienceTab={audienceTab}
              audiencePage={audiencePage}
              audienceHasMore={audienceHasMore}
              activeAudienceRows={activeAudienceRows}
              totalAudienceCount={totalAudienceCount}
              totalAudiencePages={totalAudiencePages}
              maskMoney={maskMoney}
              onSelectUser={onSelectUser}
              onChangeAudienceTab={handleChangeAudienceTab}
              onPrevPage={() => setAudiencePage((p) => Math.max(1, p - 1))}
              onNextPage={() => setAudiencePage((p) => p + 1)}
            />
          )}
        </div>
      </div>
    </div>
  );
}
