"use client";

import React from "react";
import { XCircle, Megaphone } from "lucide-react";
import Button from "@/components/ui/Button";
import styles from "../adminStyles";
import localStyles from "../AdminDashboardModals.module.css";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import { AdminAdMediaBox } from "../AdminAdMediaBox";
import { AdminPollResultsBox } from "../AdminPollResultsBox";
import {
  getAdSeenCount,
  getAdTargetImpressions,
  getAdTotalClicks,
  getAdClickBreakdown,
  getAdCtr,
  getAdFraudIntercepted,
  getAdTotalSpend,
  getAdPollSummary,
  getAdPostStyleLabel,
} from "../adminMetricsHelpers";

const formatCurrency = (amount: number | string, country?: string | null) =>
  globalFormatCurrency(amount, country);

interface InspectReportedAdModalProps {
  inspectingAd: any;
  setInspectingAd: (a: any) => void;
  handleDeactivateReportedAd: (adId: string, reportId: string) => void;
}

export function InspectReportedAdModal({
  inspectingAd,
  setInspectingAd,
  handleDeactivateReportedAd,
}: InspectReportedAdModalProps) {
  if (!inspectingAd) return null;

  const inspectPoll = getAdPollSummary(inspectingAd);
  const inspectStyle = getAdPostStyleLabel(inspectingAd);
  const fraudIntercepted = getAdFraudIntercepted(inspectingAd);
  const clickBreakdown = getAdClickBreakdown(inspectingAd);

  return (
    <div
      role="presentation"
      className={`${styles.modalOverlay} ${localStyles.modalFontRoot}`}
      onClick={() => setInspectingAd(null)}
    >
      <div
        className={`${styles.modalContent} ${styles.adminCls_159}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.modalHeader}>
          <div className={styles.adminCls_172}>
            <Megaphone size={20} color="var(--primary)" />
            <h3 className={styles.modalTitle}>Ad Details Inspector</h3>
          </div>
          <button className={styles.btnClose} onClick={() => setInspectingAd(null)}>
            <XCircle size={24} />
          </button>
        </div>

        <div className={styles.modalBody}>
          <AdminAdMediaBox
            adMedia={inspectingAd.ad_media || inspectingAd.ad_media_url || ""}
            adMediaType={inspectingAd.ad_media_type}
          />

          <div className={styles.adminCls_173}>
            <div>
              <strong>Ad ID:</strong>{" "}
              <code className={`${styles.breakAll} ${localStyles.monoCode}`}>
                {inspectingAd.id}
              </code>
            </div>
            <div>
              <strong>Ad Type:</strong>{" "}
              <span className={styles.adminCls_174}>{inspectingAd.ad_type}</span>
            </div>
            <div>
              <strong>Advertiser Email:</strong>{" "}
              <code className={`${styles.breakAll} ${localStyles.monoCode}`}>
                {inspectingAd.user_email || inspectingAd.email}
              </code>
            </div>
            <div>
              <strong>Post Style:</strong>{" "}
              <span>
                {inspectStyle.postStyle === "plain"
                  ? "Plain Announcement (Free)"
                  : inspectStyle.postStyle === "branded"
                    ? `Branded Platform (${inspectStyle.brandName || "Custom Brand"})`
                    : inspectStyle.isAdminPost
                      ? "Admin Free Post"
                      : "Standard Paid"}
              </span>
            </div>
            <div>
              <strong>Status:</strong>{" "}
              <span
                className={
                  inspectingAd.is_paused
                    ? localStyles.statusPaused
                    : localStyles.statusActive
                }
              >
                {inspectingAd.is_paused ? "Paused / Deactivated" : "Active"}
              </span>
            </div>
            <div>
              <strong>Seen / Impressions:</strong>{" "}
              <span>
                {getAdSeenCount(inspectingAd).toLocaleString()} /{" "}
                {getAdTargetImpressions(inspectingAd) > 0
                  ? getAdTargetImpressions(inspectingAd).toLocaleString()
                  : "∞"}
              </span>
            </div>
            <div>
              <strong>CTA Clicks / CTR:</strong>{" "}
              <span>
                {getAdTotalClicks(inspectingAd).toLocaleString()} (
                {getAdCtr(inspectingAd).toFixed(2)}%)
              </span>
            </div>
            {inspectPoll && (
              <div>
                <strong>Poll Votes (`clicks_poll`):</strong>{" "}
                <span>
                  {inspectPoll.totalVotes.toLocaleString()} votes (
                  {Math.max(0, Number(inspectingAd.clicks_poll || 0)).toLocaleString()} clicks)
                </span>
              </div>
            )}
            {clickBreakdown.length > 0 && (
              <div>
                <strong>Click Channels:</strong>{" "}
                <span>
                  {clickBreakdown
                    .map((c) => `${c.label}: ${c.count.toLocaleString()}`)
                    .join(" • ")}
                </span>
              </div>
            )}
            <div>
              <strong>Fraud Intercepted:</strong>{" "}
              <span
                className={
                  fraudIntercepted > 0 ? localStyles.fraudBlockedPositive : undefined
                }
              >
                {fraudIntercepted.toLocaleString()} blocked
              </span>
            </div>
            <div>
              <strong>Total Spend / Budget:</strong>{" "}
              <span>
                {inspectStyle.isAdminPost
                  ? "₦0 (Free Admin)"
                  : formatCurrency(getAdTotalSpend(inspectingAd))}
              </span>
            </div>
            <div>
              <strong>Mutual Attention:</strong>{" "}
              <span>{(inspectingAd.mutual_adds_count || 0).toLocaleString()}</span>
            </div>
            <div>
              <strong>Bid / Cost:</strong>{" "}
              <span>
                {inspectStyle.isAdminPost
                  ? "₦0 / attention"
                  : `₦${inspectingAd.cost_per_impression || 25} / attention`}
              </span>
            </div>
            <div>
              <strong>Created:</strong>{" "}
              <span>
                {inspectingAd.created_at
                  ? new Date(inspectingAd.created_at).toLocaleString()
                  : "N/A"}
              </span>
            </div>
          </div>

          <AdminPollResultsBox ad={inspectingAd} />

          {inspectingAd.ad_content && (
            <div className={styles.adminCls_175}>
              <strong className={styles.adminCls_85}>Ad Headline / Content:</strong>
              <p className={styles.adminCls_176}>{inspectingAd.ad_content}</p>
            </div>
          )}
        </div>

        <div className={styles.modalFooter}>
          <Button
            type="button"
            variant="danger"
            size="sm"
            onClick={() => {
              setInspectingAd(null);
              handleDeactivateReportedAd(inspectingAd.id, "");
            }}
          >
            Deactivate Ad Campaign
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setInspectingAd(null)}
          >
            Close Inspector
          </Button>
        </div>
      </div>
    </div>
  );
}
