"use client";

import React from "react";
import {
  LineChart,
  Wallet,
  Megaphone,
  Sparkles,
  Eye,
  Users,
  UserPlus,
  UserMinus,
  Layers,
  Clock,
  TrendingUp,
  BarChart3,
} from "lucide-react";
import localStyles from "../AdminMetricChartModal.module.css";
import {
  parseTimestampUtcMs,
  type TimeseriesGranularity,
  type TimeseriesMetricKey,
} from "@/lib/admin/adminTimeseriesDefs";

export function getContextualSeriesOptions(
  metric: TimeseriesMetricKey
): Array<{ metric: TimeseriesMetricKey; label: string }> {
  if (
    metric === "advertiser_spend" ||
    metric === "advertiser_ads_count" ||
    metric === "advertiser_highlights_count" ||
    metric === "advertiser_views"
  ) {
    return [
      { metric: "advertiser_spend", label: "Spending" },
      { metric: "advertiser_ads_count", label: "Ads Launched" },
      { metric: "advertiser_highlights_count", label: "Highlights" },
      { metric: "advertiser_views", label: "Ad Views" },
    ];
  }
  if (
    metric === "user_earnings_single" ||
    metric === "user_views_single" ||
    metric === "user_platform_retained"
  ) {
    return [
      { metric: "user_earnings_single", label: "Earnings" },
      { metric: "user_views_single", label: "Ad Views" },
      { metric: "user_platform_retained", label: "Platform Earned" },
    ];
  }
  if (metric === "campaign_views" || metric === "campaign_spend") {
    return [
      { metric: "campaign_views", label: "Views Delivered" },
      { metric: "campaign_spend", label: "Budget Booked" },
    ];
  }
  if (
    metric === "category_spend" ||
    metric === "category_attention_worth" ||
    metric === "category_bid_rate"
  ) {
    return [
      { metric: "category_bid_rate", label: "Bid Rate" },
      { metric: "category_spend", label: "Category Spend" },
      { metric: "category_attention_worth", label: "Attention Worth" },
    ];
  }
  if (metric.startsWith("attention_worth")) {
    return [
      { metric: "attention_worth", label: "Total Worth" },
      { metric: "attention_worth_1", label: "1 View" },
      { metric: "attention_worth_16s", label: "16s" },
      { metric: "attention_worth_60s", label: "60s" },
      { metric: "attention_worth_1h", label: "1 Hr" },
      { metric: "attention_worth_1d", label: "1 Day" },
      { metric: "attention_worth_1w", label: "1 Wk" },
      { metric: "attention_worth_1m", label: "1 Mo" },
    ];
  }
  if (
    metric === "bidding_pool" ||
    metric === "boosted_pool" ||
    metric === "bid_and_boost_pool"
  ) {
    return [
      { metric: "bidding_pool", label: "Bidding Pool" },
      { metric: "boosted_pool", label: "Boosted Pool" },
      { metric: "bid_and_boost_pool", label: "Combined Bid + Boost" },
    ];
  }
  return [];
}

export function getFocusedScopeLabel(metric: TimeseriesMetricKey): string {
  if (metric.startsWith("advertiser_")) return "Advertiser Metrics";
  if (
    metric === "user_earnings_single" ||
    metric === "user_views_single" ||
    metric === "user_platform_retained"
  ) {
    return "User Metrics";
  }
  if (metric.startsWith("campaign_")) return "Campaign Metrics";
  if (metric.startsWith("category_")) return "Attention Category";
  if (metric === "highlight_boost_rate") return "Boost & Highlight Index";
  return "Platform Metrics";
}

export function renderMetricIcon(metric: TimeseriesMetricKey, size = 20) {
  if (
    metric === "advertiser_highlights_count" ||
    metric.startsWith("highlights_") ||
    metric === "highlight_boost_rate"
  ) {
    return <Sparkles size={size} />;
  }
  if (
    metric === "advertiser_ads_count" ||
    metric === "ads_count" ||
    metric === "ads_spend" ||
    metric === "campaign_spend"
  ) {
    return <Megaphone size={size} />;
  }
  if (
    metric === "views" ||
    metric === "advertiser_views" ||
    metric === "user_views_single" ||
    metric === "campaign_views"
  ) {
    return <Eye size={size} />;
  }
  if (metric === "signups" || metric === "invite_signups") {
    return <UserPlus size={size} />;
  }
  if (metric === "deactivations") {
    return <UserMinus size={size} />;
  }
  if (metric === "user_growth") {
    return <Users size={size} />;
  }
  if (metric.startsWith("attention_worth")) {
    return <Clock size={size} />;
  }
  if (
    metric === "bidding_pool" ||
    metric === "boosted_pool" ||
    metric === "bid_and_boost_pool" ||
    metric === "category_spend" ||
    metric === "category_attention_worth" ||
    metric === "category_bid_rate"
  ) {
    return <Layers size={size} />;
  }
  if (
    metric === "user_earnings" ||
    metric === "user_earnings_single" ||
    metric === "payouts" ||
    metric === "advertiser_spend"
  ) {
    return <Wallet size={size} />;
  }
  if (
    metric === "platform_revenue" ||
    metric === "unmonetized_revenue" ||
    metric === "user_platform_retained"
  ) {
    return <TrendingUp size={size} />;
  }
  if (metric === "gdp" || metric === "circulation") {
    return <BarChart3 size={size} />;
  }
  return <LineChart size={size} />;
}

export function extractEntityBaseName(title?: string | null): string | null {
  if (!title) return null;
  const idx = title.indexOf(" — ");
  if (idx > 0) return title.slice(0, idx).trim();
  return title.trim() || null;
}

export function chooseBestGranularityForLastActivity(
  lastActivityAt?: string | null
): TimeseriesGranularity {
  const ms = parseTimestampUtcMs(lastActivityAt);
  if (!Number.isFinite(ms)) return "months";
  const ageDays = (Date.now() - ms) / 86_400_000;
  if (ageDays <= 80) return "weeks";
  if (ageDays <= 340) return "months";
  return "years";
}

const ACCENT_HEX_TO_CLASS: Record<string, string> = {
  "#10b981": localStyles.accentEmerald,
  "#059669": localStyles.accentEmeraldDeep,
  "#06b6d4": localStyles.accentCyan,
  "#3b82f6": localStyles.accentBlue,
  "#60a5fa": localStyles.accentBlueLight,
  "#0ea5e9": localStyles.accentSky,
  "#0284c7": localStyles.accentSkyDeep,
  "#8b5cf6": localStyles.accentViolet,
  "#a855f7": localStyles.accentPurple,
  "#6366f1": localStyles.accentIndigo,
  "#ec4899": localStyles.accentPink,
  "#14b8a6": localStyles.accentTeal,
  "#f59e0b": localStyles.accentAmber,
  "#22c55e": localStyles.accentGreen,
  "#f97316": localStyles.accentOrange,
  "#fb923c": localStyles.accentOrangeLight,
  "#ef4444": localStyles.accentRed,
};

export function getAccentTokenClass(accentHex: string): string {
  return ACCENT_HEX_TO_CLASS[accentHex.toLowerCase()] || localStyles.accentEmerald;
}
