"use client";

import React from "react";
import { XCircle, Megaphone, Sparkles, Globe, ExternalLink } from "lucide-react";
import styles from "./adminStyles";
import suiteStyles from "./AdminUserSuiteExtras.module.css";
import { AdminAdMediaBox } from "./AdminAdMediaBox";
import { AdminPollResultsBox } from "./AdminPollResultsBox";
import { formatCurrency as globalFormatCurrency } from "@/lib/utils/currency";
import { sanitizeSafeHttpHref } from "@/lib/utils/adShare";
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
  getHighlightViewsCount,
  getHighlightClicksCount,
  getHighlightTotalSpend,
} from "./adminMetricsHelpers";

interface AdminUserSuiteCampaignInspectorModalProps {
  inspectingCampaignItem: { item: any; type: "ad" | "highlight" } | null;
  onClose: () => void;
}

export function AdminUserSuiteCampaignInspectorModal({
  inspectingCampaignItem,
  onClose,
}: AdminUserSuiteCampaignInspectorModalProps) {
  if (!inspectingCampaignItem) return null;

  const { item, type } = inspectingCampaignItem;
  const adSeen = getAdSeenCount(item);
  const adTarget = getAdTargetImpressions(item);
  const adClicks = getAdTotalClicks(item);
  const adClickBreakdown = getAdClickBreakdown(item);
  const adCtr = getAdCtr(item);
  const adFraud = getAdFraudIntercepted(item);
  const adSpend = getAdTotalSpend(item);
  const pollSummary = type === "ad" ? getAdPollSummary(item) : null;
  const styleInfo = getAdPostStyleLabel(item);
  const hlViews = getHighlightViewsCount(item);
  const hlClicks = getHighlightClicksCount(item);
  const hlSpend = getHighlightTotalSpend(item);
  const targetUrl =
    item.action_website ||
    item.product_cta_link ||
    item.destination_url ||
    item.link_url ||
    item.target_url ||
    item.link ||
    item.website;

  return (
    <div
      role="presentation"
      className={`${styles.modalOverlay} ${suiteStyles.inspectorOverlay}`}
      onClick={onClose}
    >
      <div
        className={`${styles.modalContent} ${styles.adminCls_159} ${suiteStyles.inspectorModalContent}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.modalHeader}>
          <div className={styles.adminCls_172}>
            {type === "ad" ? (
              <Megaphone size={20} color="var(--primary)" />
            ) : (
              <Sparkles size={20} color="#f59e0b" />
            )}
            <h3 className={styles.modalTitle}>
              {type === "ad" ? "Ad Campaign Details" : "Business Highlight Details"}
            </h3>
          </div>
          <button
            type="button"
            className={styles.btnClose}
            onClick={onClose}
            title="Close"
          >
            <XCircle size={24} />
          </button>
        </div>

        <div className={`${styles.modalBody} ${suiteStyles.modalBodyStack}`}>
          {type === "ad" ? (
            <AdminAdMediaBox
              adMedia={item.ad_media || item.ad_media_url || ""}
              adMediaType={item.ad_media_type}
            />
          ) : (
            <div className={suiteStyles.highlightMediaFrame}>
              <img
                src={item.image_url || item.media || "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=800&auto=format&fit=crop&q=60"}
                alt={item.title || "Highlight cover"}
                className={suiteStyles.highlightMediaImage}
                onError={(e: any) => {
                  e.currentTarget.src = "https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=800&auto=format&fit=crop&q=60";
                }}
              />
            </div>
          )}

          <div>
            <span className={suiteStyles.sectionEyebrow}>
              {type === "ad" ? "Campaign / Product Title" : "Highlight Title"}
            </span>
            <h4 className={suiteStyles.campaignTitle}>
              {type === "ad"
                ? styleInfo.brandName || item.product_name || item.title || "Ad Campaign"
                : item.title || "Business Highlight"}
            </h4>
          </div>

          <div className={styles.adminCls_173}>
            <div><strong>ID:</strong> <code className={styles.breakAll}>{item.id}</code></div>
            <div><strong>Status:</strong> <span className={item.is_paused ? suiteStyles.statusPaused : suiteStyles.statusLive}>{item.is_paused ? "Paused" : "Live / Active"}</span></div>
            <div><strong>Creator / Email:</strong> <code className={styles.breakAll}>{item.user_email}</code></div>
            <div>
              <strong>Post Style:</strong>{" "}
              <span>
                {styleInfo.postStyle === "plain"
                  ? "Plain Announcement (Free)"
                  : styleInfo.postStyle === "branded"
                    ? `Branded Platform (${styleInfo.brandName || "Custom Brand"})`
                    : styleInfo.isAdminPost
                      ? "Admin Free Post"
                      : "Standard Paid"}
              </span>
            </div>
            {type === "ad" ? (
              <>
                <div><strong>Ad Type:</strong> <span className={styles.adminCls_174}>{item.ad_type || "Standard"}</span></div>
                <div><strong>Seen / Delivered:</strong> <span>{adSeen.toLocaleString()} / {adTarget > 0 ? adTarget.toLocaleString() : "∞"}</span></div>
                <div><strong>CTA Clicks / CTR:</strong> <span>{adClicks.toLocaleString()} ({adCtr.toFixed(2)}%)</span></div>
                {pollSummary && (
                  <div>
                    <strong>Poll Votes (`clicks_poll`):</strong>{" "}
                    <span>
                      {pollSummary.totalVotes.toLocaleString()} votes ({Math.max(0, Number(item.clicks_poll || 0)).toLocaleString()} clicks)
                    </span>
                  </div>
                )}
                {adClickBreakdown.length > 0 && (
                  <div>
                    <strong>Click Channels:</strong>{" "}
                    <span>{adClickBreakdown.map((c) => `${c.label}: ${c.count.toLocaleString()}`).join(" • ")}</span>
                  </div>
                )}
                <div><strong>Fraud Intercepted:</strong> <span className={adFraud > 0 ? suiteStyles.fraudPositive : undefined}>{adFraud.toLocaleString()} blocked</span></div>
                <div><strong>Total Spend / Budget:</strong> <span>{styleInfo.isAdminPost ? "₦0 (Free Admin)" : globalFormatCurrency(adSpend)}</span></div>
                <div><strong>Mutual Attention:</strong> <span>{(item.mutual_adds_count || 0).toLocaleString()}</span></div>
                <div><strong>Bid / Cost:</strong> <span>{styleInfo.isAdminPost ? "₦0 / view" : `₦${item.cost_per_impression || 25} / view`}</span></div>
                <div><strong>Duration:</strong> <span>{item.campaign_days || 5} Days</span></div>
                <div><strong>Frequency Cap:</strong> <span>{item.user_frequency_cap || 1} view(s)/user</span></div>
              </>
            ) : (
              <>
                <div><strong>Category / Interest:</strong> <span className={styles.adminCls_174}>{item.interest || "General"}</span></div>
                <div><strong>Views / Seen:</strong> <span>{hlViews.toLocaleString()}</span></div>
                <div><strong>Clicks:</strong> <span>{hlClicks.toLocaleString()}</span></div>
                <div><strong>Total Spend / Budget:</strong> <span>{styleInfo.isAdminPost ? "₦0 (Free Admin)" : globalFormatCurrency(hlSpend)}</span></div>
                <div><strong>Publisher Handle:</strong> <span>{styleInfo.postStyle === "plain" ? "Plain Highlight" : styleInfo.brandName || item.publisher_handle || (item.user_email ? `@${item.user_email.split("@")[0]}` : "@user")}</span></div>
                {item.publisher_name && (
                  <div><strong>Publisher Name:</strong> <span>{item.publisher_name}</span></div>
                )}
                <div><strong>Target Region:</strong> <span>{item.country || "Global"}{item.state ? ` (${item.state})` : ""}</span></div>
                <div><strong>Daily Rate:</strong> <span>{styleInfo.isAdminPost ? "₦0/day" : `₦${item.bid_price || 1500}/day`}</span></div>
              </>
            )}
            <div><strong>Created:</strong> <span>{item.created_at ? new Date(item.created_at).toLocaleString() : "N/A"}</span></div>
          </div>

          {type === "ad" && <AdminPollResultsBox ad={item} />}

          {(item.content || item.ad_content) && (
            <div className={styles.adminCls_175}>
              <strong className={styles.adminCls_85}>
                {type === "ad" ? "Ad Copy / Content:" : "Highlight Story / Content:"}
              </strong>
              <p className={`${styles.adminCls_176} ${suiteStyles.copyPreLine}`}>
                {item.content || item.ad_content}
              </p>
            </div>
          )}

          {targetUrl && (
            <div className={suiteStyles.targetUrlBox}>
              <div className={suiteStyles.targetUrlLeft}>
                <Globe size={16} color="var(--primary)" />
                <span className={suiteStyles.targetUrlLabel}>Target URL:</span>
                <a
                  href={sanitizeSafeHttpHref(targetUrl)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={suiteStyles.targetUrlAnchor}
                >
                  {targetUrl}
                </a>
              </div>
              <a
                href={sanitizeSafeHttpHref(targetUrl)}
                target="_blank"
                rel="noopener noreferrer"
                className={`${styles.btnAction} ${suiteStyles.visitLinkBtn}`}
              >
                <span>Visit Link</span>
                <ExternalLink size={12} />
              </a>
            </div>
          )}

          {item.admin_statement && (
            <div className={suiteStyles.adminStatementBox}>
              <strong className={suiteStyles.adminStatementHeading}>Admin Statement / Note:</strong>
              <p className={suiteStyles.adminStatementText}>{item.admin_statement}</p>
            </div>
          )}
        </div>

        <div className={styles.modalFooter}>
          <button
            type="button"
            onClick={onClose}
            className={`${styles.btnAction} ${styles.adminCls_177}`}
          >
            Close Inspector
          </button>
        </div>
      </div>
    </div>
  );
}
