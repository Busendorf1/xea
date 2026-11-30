"use client";

import React from "react";
import {
  Users,
  TrendingUp,
  Sparkles,
  Wallet,
  Activity,
  ShieldAlert,
  ShieldCheck,
  MessageCircle,
  Pause,
  Eye,
  EyeOff,
} from "lucide-react";
import styles from "./page.module.css";

export interface AdminStats {
  totalUsers: number;
  monetizedUsers: number;
  suspendedUsers?: number;
  activeAdsCount: number;
  pendingAdsCount: number;
  activeHighlightsCount: number;
  pendingHighlightsCount: number;
  totalBalance: number;
  totalWithdrawal: number;
  totalViews?: number;
  totalSeen?: number;
  totalCtaClicks?: number;
  totalClicks: number;
  totalPollVotes?: number;
  clickRate: number;
  ctr?: number;
  totalFraudIntercepted?: number;
  totalAdSpend?: number;
  totalMutuals: number;
  reportedCount: number;
  helpTicketsCount: number;
  pausedAdsCount: number;
}

interface AdminOverviewTabProps {
  loading: boolean;
  stats: AdminStats;
  showAdminBalance: boolean;
  toggleAdminBalance: () => void;
  formatCurrency: (amount: number | string) => string;
}

export default function AdminOverviewTab({
  loading,
  stats,
  showAdminBalance,
  toggleAdminBalance,
  formatCurrency,
}: AdminOverviewTabProps) {
  const totalViews = Number(stats.totalViews ?? stats.totalSeen ?? 0) || 0;
  const totalCtaClicks = Number(stats.totalCtaClicks ?? stats.totalClicks ?? 0) || 0;
  const totalPollVotes = Number(stats.totalPollVotes ?? 0) || 0;
  const ctrValue = Number(stats.ctr ?? stats.clickRate ?? 0) || 0;
  const totalFraudIntercepted = Number(stats.totalFraudIntercepted ?? 0) || 0;
  const totalAdSpend = Number(stats.totalAdSpend ?? 0) || 0;

  return (
    <>
      <div>
        <h1 className={styles.sectionTitle}>System Overview</h1>
        <p className={styles.sectionSubtitle}>Operational metrics and system telemetry.</p>
      </div>

      {loading ? (
        <div className={styles.loadingText}>Syncing metrics with database...</div>
      ) : (
        <div className={styles.statsGrid}>
          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Total Registrations</span>
              <div className={styles.statIconBox}><Users size={16} color="var(--primary)" /></div>
            </div>
            <span className={styles.statValue}>{stats.totalUsers.toLocaleString()}</span>
            <span className={styles.statDesc}>{stats.monetizedUsers.toLocaleString()} Monetized profiles</span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Adverts Campaigns</span>
              <div className={styles.statIconBox}><TrendingUp size={16} color="#3b82f6" /></div>
            </div>
            <span className={styles.statValue}>{stats.activeAdsCount.toLocaleString()}</span>
            <span className={styles.statDesc}>{stats.pendingAdsCount.toLocaleString()} awaiting admin approval</span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Daily Highlights</span>
              <div className={styles.statIconBox}><Sparkles size={16} color="#f59e0b" /></div>
            </div>
            <span className={styles.statValue}>{stats.activeHighlightsCount.toLocaleString()}</span>
            <span className={styles.statDesc}>{stats.pendingHighlightsCount.toLocaleString()} awaiting admin approval</span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Wallet Liability</span>
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <button
                  type="button"
                  onClick={toggleAdminBalance}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "var(--text-muted)",
                    cursor: "pointer",
                    padding: "2px",
                    display: "inline-flex",
                    alignItems: "center",
                  }}
                  title={showAdminBalance ? "Hide balance figures" : "Show balance figures"}
                  aria-label={showAdminBalance ? "Hide balance figures" : "Show balance figures"}
                >
                  {showAdminBalance ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
                <div className={styles.statIconBox}><Wallet size={16} color="#10b981" /></div>
              </div>
            </div>
            <span className={styles.statValue}>{showAdminBalance ? formatCurrency(stats.totalBalance) : "₦••••••••"}</span>
            <span className={styles.statDesc}>{showAdminBalance ? formatCurrency(stats.totalWithdrawal) : "₦••••••••"} in withdrawals processing</span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Total Ad Views (Seen)</span>
              <div className={styles.statIconBox}><Activity size={16} color="#6366f1" /></div>
            </div>
            <span className={styles.statValue}>{totalViews.toLocaleString()}</span>
            <span className={styles.statDesc}>
              {totalCtaClicks.toLocaleString()} CTA clicks
              {totalPollVotes > 0 ? ` (${totalPollVotes.toLocaleString()} poll votes)` : ""} • CTR:{" "}
              {ctrValue.toFixed(2)}%
            </span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Fraud Shield Intercepts</span>
              <div className={styles.statIconBox}><ShieldCheck size={16} color="#10b981" /></div>
            </div>
            <span className={styles.statValue}>{totalFraudIntercepted.toLocaleString()}</span>
            <span className={styles.statDesc}>
              Blocked bot attempts
              {totalAdSpend > 0
                ? ` • Spend: ${showAdminBalance ? formatCurrency(totalAdSpend) : "₦••••••••"}`
                : ""}
            </span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Aggregated Mutuals</span>
              <div className={styles.statIconBox}><Users size={16} color="#06b6d4" /></div>
            </div>
            <span className={styles.statValue}>{stats.totalMutuals.toLocaleString()}</span>
            <span className={styles.statDesc}>Mutual bonds active across profiles</span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Ad Guard and Reports</span>
              <div className={styles.statIconBox}><ShieldAlert size={16} color="#ef4444" /></div>
            </div>
            <span className={styles.statValue}>{stats.reportedCount.toLocaleString()}</span>
            <span className={styles.statDesc}>Reported ads, advertisers and hidden items</span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Help Center Complaints</span>
              <div className={styles.statIconBox}><MessageCircle size={16} color="#8b5cf6" /></div>
            </div>
            <span className={styles.statValue}>{stats.helpTicketsCount.toLocaleString()}</span>
            <span className={styles.statDesc}>Total user tickets and complaints filed</span>
          </div>

          <div className={styles.statCard}>
            <div className={styles.statHeader}>
              <span className={styles.statLabel}>Paused Ad Campaigns</span>
              <div className={styles.statIconBox}><Pause size={16} color="#eab308" /></div>
            </div>
            <span className={styles.statValue}>{stats.pausedAdsCount.toLocaleString()}</span>
            <span className={styles.statDesc}>Campaigns currently paused</span>
          </div>
        </div>
      )}
    </>
  );
}
