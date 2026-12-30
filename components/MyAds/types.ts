export interface BookmarkModerationNotice {
  action: "message_deleted" | "suspended" | "perm_banned";
  banType: "message_deleted" | "temporary_suspension" | "permanent_ban";
  durationDays: number | null;
  restrictedUntil: string | null;
  reason: string;
  actionedAt: string;
  messageDeleted?: boolean;
}

export interface BookmarkRestrictionInfo {
  restricted: boolean;
  permanent: boolean;
  restrictedUntil: string | null;
  reason: string | null;
  message?: string;
}

export type Ad = {
  id: string;
  ad_media?: string | null;
  ad_media_url?: string | null;
  ad_media_type?: string | null;
  ad_content: string;
  action_phone?: string;
  action_whatsapp?: string;
  action_email?: string;
  action_website?: string;
  action_ios?: string;
  action_android?: string;
  action_watch_now?: string;
  ad_action_buttons?: string[];
  created_at: string | null;
  impression_count: number | null;
  seen?: number | null;
  impressions: number;
  mutual_impression_count?: number | null;
  mutual_target_count?: number | null;
  total_impression_count?: number | null;
  total_target_impressions?: number | null;
  remaining_impressions?: number | null;
  progress_percent?: number | null;
  campaign_days: number;
  scheduled_start_at?: string | null;
  scheduled_end_at?: string | null;
  extension_days_used?: number | null;
  allow_new_signups?: boolean | null;
  allow_smart_broadening?: boolean | null;
  broadening_control_updated_at?: string | null;
  is_rollover?: boolean | null;
  rollover_started_at?: string | null;
  broadening_stage?: number | null;
  completed_at: string | null;
  user_frequency_cap?: number;
  country?: string | null;
  state?: string | null;
  province?: string | null;
  gender?: string | null;
  age_range?: number[] | string[] | string | null;
  employment_status?: string[] | string | null;
  targeting_all?: boolean | null;
  admin_statement?: string | null;
  is_bidded?: boolean | null;
  display_mutual_button?: boolean | null;
  allow_bookmark?: boolean | null;
  mutual_targets?: string[] | null;
  mutual_adds_count?: number | null;
  clicks_phone?: number | null;
  clicks_whatsapp?: number | null;
  clicks_website?: number | null;
  clicks_share?: number | null;
  clicks_email?: number | null;
  clicks_product_cta?: number | null;
  clicks_ios?: number | null;
  clicks_android?: number | null;
  clicks_watch_now?: number | null;
  clicks_read_more?: number | null;
  clicks_poll?: number | null;
  geo_views?: Record<string, number> | null;
  geo_clicks?: Record<string, number> | null;
  geo_region_views?: Record<string, number> | null;
  geo_region_clicks?: Record<string, number> | null;
  poll_question?: string | null;
  poll_options?: string[] | string | null;
  poll_vote_counts?: number[] | string | null;
  poll_total_votes?: number | null;
  post_style?: string | null;
  custom_brand_name?: string | null;
  custom_logo_url?: string | null;
  total_clicks?: number | null;
  ctr?: number | null;
  daily_impression_count?: number | null;
  last_reset_date?: string | null;
  is_paused?: boolean;
  cost_per_impression?: number;
  bid_price?: number | null;
  total_cost?: number;
  boosted_amount?: number | null;
  total_spend?: number | null;
  effective_cpc?: number | null;
  is_boosted?: boolean | null;
  boosted_at?: string | null;
  status?: string | null;
  payment_status?: string | null;
  approved_at?: string | null;
  daily_budget?: number;
  is_admin_post?: boolean | null;
  industry?: string[] | string | null;
  interest?: string[] | string | null;
  lifestyle?: string[] | string | null;
  behavior?: string[] | string | null;
  personality?: string[] | string | null;
  ad_type?: string;
  user_email?: string | null;
  email?: string | null;
  is_ai_content?: boolean | null;
  fraud_intercepted_count?: number | null;
  bookmark_count?: number | null;
  pin_count?: number | null;
  pitch_request_count?: number | null;
  pending_pitch_count?: number | null;
  last_bookmark_message_at?: string | null;
  last_bookmark_message?: string | null;
  reminder_sent_count?: number | null;
  bookmark_send_token?: string | null;
  bookmark_moderation_notice?: BookmarkModerationNotice | null;
  is_ad_credit_campaign?: boolean | null;
  unmonetized_only?: boolean | null;
  ad_credit_id?: string | null;
  unique_viewers?: number | null;
  summary_notified_at?: string | null;
  ad_credit_summary?: Record<string, any> | null;
};

export interface AnalyticsSeriesPoint {
  date: string;
  views: number;
  clicks: number;
  ctr: number;
}

export interface AnalyticsSummary {
  totalSpend: number;
  totalViews: number;
  totalClicks: number;
  avgCtr: number;
  effectiveCpc: number;
  effectiveCpv: number;
  totalFraudIntercepted?: number;
}

export interface Session {
  user?: {
    email?: string | null;
    name?: string | null;
    image?: string | null;
  };
}

export function parseTargetingList(val: any): string[] {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed || trimmed === "[]" || trimmed === "null" || trimmed === "undefined") return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((s) => String(s).trim()).filter(Boolean);
        }
      } catch {}
    }
    return trimmed
      .split(/[,;]/)
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  return [];
}

export function formatAgeRange(val: any): string {
  if (!val) return "18 - 65 yrs";
  if (Array.isArray(val) && val.length >= 2) {
    return `${val[0]} - ${val[1]} yrs`;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed) && parsed.length >= 2) {
          return `${parsed[0]} - ${parsed[1]} yrs`;
        }
      } catch {}
    }
    return trimmed;
  }
  return "18 - 65 yrs";
}

export interface MyAdPollOptionStat {
  label: string;
  count: number;
  percent: number;
}

export interface MyAdPollBreakdown {
  question: string;
  totalVotes: number;
  options: MyAdPollOptionStat[];
}

export function parseMyAdPollBreakdown(ad: Ad): MyAdPollBreakdown | null {
  let rawOptions: unknown[] = [];
  if (Array.isArray(ad.poll_options)) {
    rawOptions = ad.poll_options;
  } else if (typeof ad.poll_options === "string" && ad.poll_options.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(ad.poll_options);
      if (Array.isArray(parsed)) rawOptions = parsed;
    } catch {}
  }

  const labels = rawOptions
    .map((o) => String(o ?? "").trim())
    .filter((o) => o.length > 0)
    .slice(0, 5);

  if (labels.length < 2) return null;

  let rawCounts: unknown[] = [];
  if (Array.isArray(ad.poll_vote_counts)) {
    rawCounts = ad.poll_vote_counts;
  } else if (typeof ad.poll_vote_counts === "string" && ad.poll_vote_counts.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(ad.poll_vote_counts);
      if (Array.isArray(parsed)) rawCounts = parsed;
    } catch {}
  }

  const counts = labels.map((_, idx) => {
    const n = Number(rawCounts[idx] ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  });
  const countSum = counts.reduce((acc, v) => acc + v, 0);
  const totalVotes = Math.max(countSum, Math.max(0, Math.floor(Number(ad.poll_total_votes ?? 0))));

  const options: MyAdPollOptionStat[] = labels.map((label, idx) => {
    const count = counts[idx] || 0;
    const percent = totalVotes > 0 ? Math.round((count / totalVotes) * 100) : 0;
    return { label, count, percent };
  });

  return {
    question: String(ad.poll_question || "").trim() || "Poll",
    totalVotes,
    options,
  };
}
