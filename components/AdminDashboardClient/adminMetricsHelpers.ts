export interface ClickChannelEntry {
  key: string;
  label: string;
  count: number;
}

export interface AdminPollOptionStat {
  index: number;
  label: string;
  votes: number;
  percent: number;
}

export interface AdminPollSummary {
  question: string;
  totalVotes: number;
  clicksPoll: number;
  options: AdminPollOptionStat[];
}

const CLICK_CHANNEL_DEFS: Array<{ key: string; label: string }> = [
  { key: "clicks_phone", label: "Phone" },
  { key: "clicks_whatsapp", label: "WhatsApp" },
  { key: "clicks_website", label: "Website" },
  { key: "clicks_share", label: "Share" },
  { key: "clicks_email", label: "Email" },
  { key: "clicks_product_cta", label: "Product CTA" },
  { key: "clicks_ios", label: "iOS" },
  { key: "clicks_android", label: "Android" },
  { key: "clicks_watch_now", label: "Watch Now" },
  { key: "clicks_read_more", label: "Read More" },
  { key: "clicks_poll", label: "Poll Votes" },
];

export function getAdSeenCount(ad: any): number {
  if (!ad) return 0;
  const raw = ad.seen ?? ad.impression_count ?? 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function getAdTargetImpressions(ad: any): number {
  if (!ad) return 0;
  const parsed = Number(ad.impressions ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function getAdClickBreakdown(ad: any): ClickChannelEntry[] {
  if (!ad) return [];
  const entries: ClickChannelEntry[] = [];
  for (const def of CLICK_CHANNEL_DEFS) {
    const val = Math.max(0, Math.floor(Number(ad[def.key] || 0) || 0));
    if (val > 0) {
      entries.push({ key: def.key, label: def.label, count: val });
    }
  }
  return entries;
}

export function getAdTotalClicks(ad: any): number {
  if (!ad) return 0;
  const summed = CLICK_CHANNEL_DEFS.reduce(
    (sum, def) => sum + Math.max(0, Math.floor(Number(ad[def.key] || 0) || 0)),
    0
  );
  const explicit = Number(ad.total_clicks ?? ad.clicks);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return Math.max(Math.floor(explicit), summed);
  }
  return summed;
}

export function getAdPollSummary(ad: any): AdminPollSummary | null {
  if (!ad) return null;

  let rawOptions: unknown[] = [];
  if (Array.isArray(ad.poll_options)) {
    rawOptions = ad.poll_options;
  } else if (typeof ad.poll_options === "string" && ad.poll_options.trim()) {
    try {
      const parsed = JSON.parse(ad.poll_options);
      if (Array.isArray(parsed)) rawOptions = parsed;
    } catch {
      rawOptions = [];
    }
  }

  const cleanOptions = rawOptions
    .map((o) => String(o ?? "").trim())
    .filter((o) => o.length > 0);
  if (cleanOptions.length < 2) return null;

  let rawCounts: unknown[] = [];
  if (Array.isArray(ad.poll_vote_counts)) {
    rawCounts = ad.poll_vote_counts;
  } else if (typeof ad.poll_vote_counts === "string" && ad.poll_vote_counts.trim()) {
    try {
      const parsed = JSON.parse(ad.poll_vote_counts);
      if (Array.isArray(parsed)) rawCounts = parsed;
    } catch {
      rawCounts = [];
    }
  }

  const counts = cleanOptions.map((_, idx) => {
    const n = Number(rawCounts[idx] ?? 0);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  });

  const summedVotes = counts.reduce((acc, c) => acc + c, 0);
  const explicitTotal = Math.max(0, Math.floor(Number(ad.poll_total_votes || 0) || 0));
  const clicksPoll = Math.max(0, Math.floor(Number(ad.clicks_poll || 0) || 0));
  const totalVotes = Math.max(summedVotes, explicitTotal);

  const options: AdminPollOptionStat[] = cleanOptions.map((label, index) => {
    const votes = counts[index] || 0;
    const percent = totalVotes > 0 ? Number(((votes / totalVotes) * 100).toFixed(1)) : 0;
    return { index, label, votes, percent };
  });

  const question = String(ad.poll_question || "").trim() || "Interactive Audience Poll";

  return {
    question,
    totalVotes,
    clicksPoll,
    options,
  };
}

export function getAdPostStyleLabel(ad: any): {
  isAdminPost: boolean;
  postStyle: "plain" | "branded" | "standard";
  badgeLabel: string | null;
  brandName: string | null;
  logoUrl: string | null;
} {
  const isAdminPost = Boolean(ad?.is_admin_post);
  const rawStyle = String(ad?.post_style || "").trim().toLowerCase();
  const brandName = ad?.custom_brand_name || ad?.custom_sponsor_name || null;
  const logoUrl = ad?.custom_logo_url || ad?.custom_sponsor_logo || null;

  if (rawStyle === "plain") {
    return {
      isAdminPost: true,
      postStyle: "plain",
      badgeLabel: "Plain Announcement • Free",
      brandName: null,
      logoUrl: null,
    };
  }

  if (rawStyle === "branded" || (isAdminPost && (brandName || logoUrl))) {
    return {
      isAdminPost: true,
      postStyle: "branded",
      badgeLabel: "Branded Platform Ad • Free",
      brandName: brandName ? String(brandName) : null,
      logoUrl: logoUrl ? String(logoUrl) : null,
    };
  }

  return {
    isAdminPost,
    postStyle: "standard",
    badgeLabel: isAdminPost ? "Admin Direct Post • Free" : null,
    brandName: brandName ? String(brandName) : null,
    logoUrl: logoUrl ? String(logoUrl) : null,
  };
}

export function getAdCtr(ad: any): number {
  if (!ad) return 0;
  const seen = getAdSeenCount(ad);
  const clicks = getAdTotalClicks(ad);
  if (seen > 0) {
    return Number(((clicks / seen) * 100).toFixed(2));
  }
  const explicit = Number(ad.ctr);
  return Number.isFinite(explicit) && explicit >= 0 ? Number(explicit.toFixed(2)) : 0;
}

export function getAdFraudIntercepted(ad: any): number {
  if (!ad) return 0;
  const parsed = Number(ad.fraud_intercepted_count ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function getAdTotalSpend(ad: any): number {
  if (!ad || ad.is_admin_post) return 0;
  const explicit = Number(ad.total_spend);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return Number(explicit.toFixed(2));
  }
  const base = Math.max(0, Number(ad.total_cost ?? ad.cost ?? 0) || 0);
  const boost = Math.max(0, Number(ad.boosted_amount ?? 0) || 0);
  return Number((base + boost).toFixed(2));
}

export function getAdEffectiveCpc(ad: any): number | null {
  if (!ad || ad.is_admin_post) return null;
  const explicit = ad.effective_cpc;
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0) {
    return Number(explicit.toFixed(2));
  }
  const clicks = getAdTotalClicks(ad);
  const spend = getAdTotalSpend(ad);
  if (clicks <= 0) return null;
  return Number((spend / clicks).toFixed(2));
}

export function getHighlightViewsCount(hl: any): number {
  if (!hl) return 0;
  const raw = hl.seen ?? hl.impression_count ?? hl.views ?? hl.impressions ?? 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function getHighlightClicksCount(hl: any): number {
  if (!hl) return 0;
  const raw = hl.total_clicks ?? hl.clicks ?? 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

export function getHighlightTotalSpend(hl: any): number {
  if (!hl || hl.is_admin_post) return 0;
  const explicit = Number(hl.total_spend);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return Number(explicit.toFixed(2));
  }
  const days = Math.max(1, Number(hl.campaign_days || 1) || 1);
  const base =
    hl.total_cost !== undefined && hl.total_cost !== null
      ? Math.max(0, Number(hl.total_cost) || 0)
      : Math.max(0, Number(hl.bid_price || 0) || 0) * days;
  const boost = Math.max(0, Number(hl.boosted_amount || 0) || 0);
  return Number((base + boost).toFixed(2));
}
