export type CampaignRating = "Fair" | "Good" | "Very Good" | "Excellent";
export type CampaignOutcomeBucket = "successful" | "unsuccessful" | "other";

export interface CtaBreakdownItem {
  key: string;
  label: string;
  clicks: number;
}

export interface CampaignPerformanceReport {
  impressionsGoal: number;
  attentionsReached: number;
  successPercentage: number;
  ctrPercent: number;
  rating: CampaignRating;
  bucket: CampaignOutcomeBucket;
  isSuccessful: boolean;
  isUnsuccessful: boolean;
  ctaBreakdown: CtaBreakdownItem[];
  totalChosenClicks: number;
  bookmarkCount: number;
  pinCount: number;
  pitchRequestCount: number;
  fraudInterceptedCount: number;
  inquiryBoughtCount: number;
  inquiryTalkingCount: number;
  inquiryNotYetCount: number;
  summaryText: string;
  adviceText: string | null;
}

export interface CampaignEngagementContext {
  totalClicks?: number;
  attentionsReached?: number;
  hasCtas?: boolean;
}

const SECONDARY_CTA_LABELS: Record<string, { column: string; label: string }> = {
  website: { column: "clicks_website", label: "clicks to website" },
  whatsapp: { column: "clicks_whatsapp", label: "clicks to WhatsApp" },
  phone: { column: "clicks_phone", label: "phone call clicks" },
  email: { column: "clicks_email", label: "email clicks" },
  ios: { column: "clicks_ios", label: "iOS app download" },
  android: { column: "clicks_android", label: "Android app download" },
  watch_now: { column: "clicks_watch_now", label: "watch now clicks" },
  read_more: { column: "clicks_read_more", label: "read more clicks" },
};

export function getPerformanceRating(
  successPercentage: number,
  engagement?: CampaignEngagementContext
): CampaignRating {
  let baseRating: CampaignRating = "Fair";
  if (successPercentage >= 75) baseRating = "Excellent";
  else if (successPercentage >= 50) baseRating = "Very Good";
  else if (successPercentage >= 26) baseRating = "Good";

  if (!engagement?.hasCtas) {
    return baseRating;
  }

  const views = Math.max(0, Number(engagement.attentionsReached ?? 0));
  const clicks = Math.max(0, Number(engagement.totalClicks ?? 0));
  if (views >= 10 && clicks === 0) {
    return "Fair";
  }
  if (views >= 100) {
    const ctrPct = (clicks / views) * 100;
    if (ctrPct < 0.2 && (baseRating === "Excellent" || baseRating === "Very Good")) {
      return "Good";
    }
    if (ctrPct < 1.0 && baseRating === "Excellent") {
      return "Very Good";
    }
  }
  return baseRating;
}

export function getOutcomeBucket(
  successPercentage: number,
  engagement?: CampaignEngagementContext
): CampaignOutcomeBucket {
  if (successPercentage <= 25) return "unsuccessful";
  if (successPercentage >= 75) {
    if (engagement?.hasCtas) {
      const views = Math.max(0, Number(engagement.attentionsReached ?? 0));
      const clicks = Math.max(0, Number(engagement.totalClicks ?? 0));
      if (views >= 10 && clicks === 0) {
        return "other";
      }
    }
    return "successful";
  }
  return "other";
}

export function hydrateInsightRowWithRawFallback<T extends Record<string, any>>(row: T): T {
  if (!row || typeof row !== "object") return row;
  const raw = row.raw_payload && typeof row.raw_payload === "object" ? row.raw_payload : null;
  if (!raw) return row;

  return {
    ...row,
    ad_action_buttons:
      Array.isArray(row.ad_action_buttons) && row.ad_action_buttons.length > 0
        ? row.ad_action_buttons
        : Array.isArray(raw.ad_action_buttons)
        ? raw.ad_action_buttons
        : [],
    clicks_poll: row.clicks_poll ?? raw.clicks_poll ?? 0,
    poll_question: row.poll_question ?? raw.poll_question ?? null,
    poll_options:
      Array.isArray(row.poll_options) && row.poll_options.length > 0
        ? row.poll_options
        : Array.isArray(raw.poll_options)
        ? raw.poll_options
        : [],
    poll_vote_counts:
      Array.isArray(row.poll_vote_counts) && row.poll_vote_counts.length > 0
        ? row.poll_vote_counts
        : Array.isArray(raw.poll_vote_counts)
        ? raw.poll_vote_counts
        : [],
    poll_total_votes: row.poll_total_votes ?? raw.poll_total_votes ?? 0,
    product_cta_type: row.product_cta_type ?? raw.product_cta_type ?? null,
    product_cta_link: row.product_cta_link ?? raw.product_cta_link ?? null,
    product_name: row.product_name ?? raw.product_name ?? null,
    product_price: row.product_price ?? raw.product_price ?? null,
    custom_sponsor_name:
      row.custom_sponsor_name ?? raw.custom_sponsor_name ?? row.custom_brand_name ?? raw.custom_brand_name ?? null,
    custom_sponsor_handle: row.custom_sponsor_handle ?? raw.custom_sponsor_handle ?? null,
    custom_sponsor_logo:
      row.custom_sponsor_logo ?? raw.custom_sponsor_logo ?? row.custom_logo_url ?? raw.custom_logo_url ?? null,
    action_phone: row.action_phone ?? raw.action_phone ?? null,
    action_whatsapp: row.action_whatsapp ?? raw.action_whatsapp ?? null,
    action_website: row.action_website ?? raw.action_website ?? null,
    action_email: row.action_email ?? raw.action_email ?? null,
    action_product_cta: row.action_product_cta ?? raw.action_product_cta ?? null,
    action_ios: row.action_ios ?? raw.action_ios ?? null,
    action_android: row.action_android ?? raw.action_android ?? null,
    action_watch_now: row.action_watch_now ?? raw.action_watch_now ?? null,
    action_read_more: row.action_read_more ?? raw.action_read_more ?? null,
    bookmark_count: row.bookmark_count ?? raw.bookmark_count ?? 0,
    pin_count: row.pin_count ?? raw.pin_count ?? 0,
    pitch_request_count: row.pitch_request_count ?? raw.pitch_request_count ?? 0,
    pending_pitch_count: row.pending_pitch_count ?? raw.pending_pitch_count ?? 0,
    fraud_intercepted_count: row.fraud_intercepted_count ?? raw.fraud_intercepted_count ?? 0,
    inquiry_bought_count: row.inquiry_bought_count ?? raw.inquiry_bought_count ?? 0,
    inquiry_talking_count: row.inquiry_talking_count ?? raw.inquiry_talking_count ?? 0,
    inquiry_not_yet_count: row.inquiry_not_yet_count ?? raw.inquiry_not_yet_count ?? 0,
  };
}

export function extractChosenCtaBreakdown(ad: Record<string, any>): CtaBreakdownItem[] {
  if (!ad || typeof ad !== "object") return [];
  const src = hydrateInsightRowWithRawFallback(ad);
  const raw = src.raw_payload && typeof src.raw_payload === "object" ? src.raw_payload : {};
  const items: CtaBreakdownItem[] = [];
  const seenKeys = new Set<string>();

  const primaryType = String(src.product_cta_type || "").trim();
  const hasPrimary =
    Boolean(primaryType) &&
    primaryType.toLowerCase() !== "none" &&
    (Boolean(src.product_cta_link) ||
      Boolean(src.action_product_cta) ||
      String(src.ad_type || raw.ad_type || "").toLowerCase() === "product_sales");

  if (hasPrimary) {
    seenKeys.add("product_cta");
    items.push({
      key: "product_cta",
      label: `${primaryType} button clicked`,
      clicks: Math.max(0, Number(src.clicks_product_cta ?? raw.clicks_product_cta ?? 0)),
    });
  }

  const rawButtons = Array.isArray(src.ad_action_buttons)
    ? src.ad_action_buttons.map((b: unknown) => String(b || "").trim().toLowerCase())
    : [];

  const chosenSecondaryKeys = new Set<string>(rawButtons);
  if (src.action_website) chosenSecondaryKeys.add("website");
  if (src.action_whatsapp) chosenSecondaryKeys.add("whatsapp");
  if (src.action_phone) chosenSecondaryKeys.add("phone");
  if (src.action_email) chosenSecondaryKeys.add("email");
  if (src.action_ios) chosenSecondaryKeys.add("ios");
  if (src.action_android) chosenSecondaryKeys.add("android");
  if (src.action_watch_now) chosenSecondaryKeys.add("watch_now");
  if (src.action_read_more) chosenSecondaryKeys.add("read_more");
  if (
    chosenSecondaryKeys.has("poll_vote") ||
    Boolean(String(src.poll_question || "").trim()) ||
    (Array.isArray(src.poll_options) && src.poll_options.length >= 2)
  ) {
    chosenSecondaryKeys.add("poll");
  }

  for (const key of Object.keys(SECONDARY_CTA_LABELS)) {
    if (!chosenSecondaryKeys.has(key) || seenKeys.has(key)) continue;
    seenKeys.add(key);
    const meta = SECONDARY_CTA_LABELS[key];
    items.push({
      key,
      label: meta.label,
      clicks: Math.max(0, Number(src[meta.column] ?? raw[meta.column] ?? 0)),
    });
  }

  if (chosenSecondaryKeys.has("poll") && !seenKeys.has("poll")) {
    seenKeys.add("poll");
    const pollVotes = Math.max(
      0,
      Number(src.clicks_poll ?? raw.clicks_poll ?? 0),
      Number(src.poll_total_votes ?? raw.poll_total_votes ?? 0)
    );
    items.push({
      key: "poll",
      label: "poll votes",
      clicks: pollVotes,
    });
  }

  return items;
}

export function buildCampaignPerformanceReport(ad: Record<string, any>): CampaignPerformanceReport {
  const impressionsGoal = Math.max(0, Math.floor(Number(ad?.impressions || 0)));
  const attentionsReached = Math.max(0, Math.floor(Number(ad?.impression_count || 0)));
  const mutualSeen = Math.max(0, Math.floor(Number(ad?.mutual_impression_count || 0)));
  const mutualTarget =
    typeof ad?.mutual_target_count === "number"
      ? Math.max(0, Math.floor(ad.mutual_target_count))
      : Array.isArray(ad?.mutual_targets)
      ? ad.mutual_targets.filter((e: unknown) => String(e ?? "").trim().length > 0).length
      : 0;
  const totalReach = attentionsReached + mutualSeen;
  const mutualSuffix =
    mutualTarget > 0 || mutualSeen > 0
      ? ` + ${mutualSeen.toLocaleString()}${mutualTarget > 0 ? `/${mutualTarget.toLocaleString()}` : ""} mutuals (${totalReach.toLocaleString()} total)`
      : "";

  const rawPct =
    impressionsGoal > 0
      ? Math.round((attentionsReached / impressionsGoal) * 100)
      : 0;
  const successPercentage = Math.max(0, Math.min(100, rawPct));
  const ctaBreakdown = extractChosenCtaBreakdown(ad);
  const totalChosenClicks = ctaBreakdown.reduce((sum, item) => sum + item.clicks, 0);
  const ctrPercent =
    attentionsReached > 0
      ? Number(((totalChosenClicks / attentionsReached) * 100).toFixed(2))
      : 0;
  const engagementContext: CampaignEngagementContext = {
    totalClicks: totalChosenClicks,
    attentionsReached,
    hasCtas: ctaBreakdown.length > 0,
  };
  const rating = getPerformanceRating(successPercentage, engagementContext);
  const bucket = getOutcomeBucket(successPercentage, engagementContext);
  const hasZeroEngagementOnHighDelivery =
    engagementContext.hasCtas && attentionsReached >= 10 && totalChosenClicks === 0;

  const src = hydrateInsightRowWithRawFallback(ad || {});
  const raw = src.raw_payload && typeof src.raw_payload === "object" ? src.raw_payload : {};
  const toNonNegInt = (val: unknown) => Math.max(0, Math.floor(Number(val ?? 0) || 0));
  const bookmarkCount = toNonNegInt(src.bookmark_count ?? raw.bookmark_count);
  const pinCount = toNonNegInt(src.pin_count ?? raw.pin_count);
  const pitchRequestCount = toNonNegInt(src.pitch_request_count ?? raw.pitch_request_count);
  const fraudInterceptedCount = toNonNegInt(
    src.fraud_intercepted_count ?? raw.fraud_intercepted_count
  );
  const inquiryBoughtCount = toNonNegInt(src.inquiry_bought_count ?? raw.inquiry_bought_count);
  const inquiryTalkingCount = toNonNegInt(src.inquiry_talking_count ?? raw.inquiry_talking_count);
  const inquiryNotYetCount = toNonNegInt(src.inquiry_not_yet_count ?? raw.inquiry_not_yet_count);

  const ctaParts = ctaBreakdown.map(
    (c) => `${c.clicks.toLocaleString()} ${c.label}`
  );
  const conversionParts: string[] = [];
  if (bookmarkCount > 0) {
    conversionParts.push(
      `${bookmarkCount.toLocaleString()} ${bookmarkCount === 1 ? "bookmark" : "bookmarks"}`
    );
  }
  if (pinCount > 0) {
    conversionParts.push(
      `${pinCount.toLocaleString()} pinned`
    );
  }
  if (pitchRequestCount > 0) {
    conversionParts.push(
      `${pitchRequestCount.toLocaleString()} pitch ${pitchRequestCount === 1 ? "request" : "requests"}`
    );
  }
  if (fraudInterceptedCount > 0) {
    conversionParts.push(`${fraudInterceptedCount.toLocaleString()} blocked`);
  }
  const conversionSuffix = conversionParts.length > 0 ? ` | ${conversionParts.join(", ")}` : "";
  const summaryText =
    ctaParts.length > 0
      ? `Reached ${attentionsReached.toLocaleString()} attention (${successPercentage}% — ${rating})${mutualSuffix}, got ${ctaParts.join(", ")}${conversionSuffix}.`
      : `Reached ${attentionsReached.toLocaleString()} of ${impressionsGoal.toLocaleString()} attention (${successPercentage}% — ${rating})${mutualSuffix}${conversionSuffix}.`;

  const adviceText =
    bucket === "unsuccessful"
      ? "Campaign didn't perform as expected. Review offer, creative or ad category, or target the right people."
      : hasZeroEngagementOnHighDelivery
      ? "Strong delivery, but got 0 clicks or interactions. Review your offer, creative hook, CTA placement, or audience targeting."
      : null;

  return {
    impressionsGoal,
    attentionsReached,
    successPercentage,
    ctrPercent,
    rating,
    bucket,
    isSuccessful: bucket === "successful",
    isUnsuccessful: bucket === "unsuccessful",
    ctaBreakdown,
    totalChosenClicks,
    bookmarkCount,
    pinCount,
    pitchRequestCount,
    fraudInterceptedCount,
    inquiryBoughtCount,
    inquiryTalkingCount,
    inquiryNotYetCount,
    summaryText,
    adviceText,
  };
}

export function buildInsightArchivalRecord(
  ad: Record<string, any>,
  archiveReason = "expired_exit"
) {
  const src = hydrateInsightRowWithRawFallback(ad);
  const raw = src.raw_payload && typeof src.raw_payload === "object" ? src.raw_payload : {};
  const report = buildCampaignPerformanceReport(src);
  return {
    source_ad_id: src.id,
    ad_type: src.ad_type || raw.ad_type || "Standard",
    industry: Array.isArray(src.industry) ? src.industry : Array.isArray(raw.industry) ? raw.industry : [],
    interest: Array.isArray(src.interest) ? src.interest : Array.isArray(raw.interest) ? raw.interest : [],
    lifestyle: Array.isArray(src.lifestyle) ? src.lifestyle : Array.isArray(raw.lifestyle) ? raw.lifestyle : [],
    behavior: Array.isArray(src.behavior) ? src.behavior : Array.isArray(raw.behavior) ? raw.behavior : [],
    personality: Array.isArray(src.personality)
      ? src.personality
      : Array.isArray(raw.personality)
      ? raw.personality
      : [],
    age_range: Array.isArray(src.age_range)
      ? src.age_range
      : Array.isArray(raw.age_range)
      ? raw.age_range
      : [18, 65],
    targeting_all: Boolean(src.targeting_all ?? raw.targeting_all),
    impressions: Math.max(0, Number(src.impressions ?? raw.impressions ?? 0)),
    impression_count: Math.max(0, Number(src.impression_count ?? raw.impression_count ?? 0)),
    mutual_impression_count: Math.max(
      0,
      Number(src.mutual_impression_count ?? raw.mutual_impression_count ?? 0)
    ),
    clicks_phone: Math.max(0, Number(src.clicks_phone ?? raw.clicks_phone ?? 0)),
    clicks_whatsapp: Math.max(0, Number(src.clicks_whatsapp ?? raw.clicks_whatsapp ?? 0)),
    clicks_website: Math.max(0, Number(src.clicks_website ?? raw.clicks_website ?? 0)),
    clicks_share: Math.max(0, Number(src.clicks_share ?? raw.clicks_share ?? 0)),
    clicks_email: Math.max(0, Number(src.clicks_email ?? raw.clicks_email ?? 0)),
    clicks_product_cta: Math.max(0, Number(src.clicks_product_cta ?? raw.clicks_product_cta ?? 0)),
    clicks_ios: Math.max(0, Number(src.clicks_ios ?? raw.clicks_ios ?? 0)),
    clicks_android: Math.max(0, Number(src.clicks_android ?? raw.clicks_android ?? 0)),
    clicks_watch_now: Math.max(0, Number(src.clicks_watch_now ?? raw.clicks_watch_now ?? 0)),
    clicks_read_more: Math.max(0, Number(src.clicks_read_more ?? raw.clicks_read_more ?? 0)),
    clicks_poll: Math.max(0, Number(src.clicks_poll ?? raw.clicks_poll ?? 0)),
    bookmark_count: Math.max(0, Math.floor(Number(src.bookmark_count ?? raw.bookmark_count ?? 0) || 0)),
    pin_count: Math.max(0, Math.floor(Number(src.pin_count ?? raw.pin_count ?? 0) || 0)),
    pitch_request_count: Math.max(0, Math.floor(Number(src.pitch_request_count ?? raw.pitch_request_count ?? 0) || 0)),
    fraud_intercepted_count: Math.max(0, Math.floor(Number(src.fraud_intercepted_count ?? raw.fraud_intercepted_count ?? 0) || 0)),
    inquiry_bought_count: Math.max(0, Math.floor(Number(src.inquiry_bought_count ?? raw.inquiry_bought_count ?? 0) || 0)),
    inquiry_talking_count: Math.max(0, Math.floor(Number(src.inquiry_talking_count ?? raw.inquiry_talking_count ?? 0) || 0)),
    inquiry_not_yet_count: Math.max(0, Math.floor(Number(src.inquiry_not_yet_count ?? raw.inquiry_not_yet_count ?? 0) || 0)),
    poll_question: src.poll_question || null,
    poll_options: Array.isArray(src.poll_options) ? src.poll_options : [],
    poll_vote_counts: Array.isArray(src.poll_vote_counts) ? src.poll_vote_counts : [],
    poll_total_votes: Math.max(0, Number(src.poll_total_votes ?? raw.poll_total_votes ?? 0)),
    product_cta_type: src.product_cta_type || null,
    product_cta_link: src.product_cta_link || null,
    product_name: src.product_name || null,
    product_price: src.product_price ?? null,
    custom_sponsor_name: src.custom_sponsor_name || null,
    custom_sponsor_handle: src.custom_sponsor_handle || null,
    custom_sponsor_logo: src.custom_sponsor_logo || null,
    country: src.country || raw.country || null,
    state: src.state || raw.state || null,
    province: src.province || raw.province || null,
    gender: src.gender || raw.gender || null,
    employment_status: Array.isArray(src.employment_status)
      ? src.employment_status.join(", ")
      : src.employment_status || raw.employment_status || null,
    ad_media_type: src.ad_media_type || raw.ad_media_type || null,
    ad_content: src.ad_content || raw.ad_content || null,
    ad_media_url: src.ad_media_url || src.ad_media || raw.ad_media_url || raw.ad_media || null,
    ad_action_buttons: Array.isArray(src.ad_action_buttons) ? src.ad_action_buttons : [],
    action_phone: src.action_phone || null,
    action_whatsapp: src.action_whatsapp || null,
    action_website: src.action_website || null,
    action_email: src.action_email || null,
    action_product_cta: src.action_product_cta || null,
    action_ios: src.action_ios || null,
    action_android: src.action_android || null,
    action_watch_now: src.action_watch_now || null,
    action_read_more: src.action_read_more || null,
    campaign_days: Math.max(1, Number(src.campaign_days ?? raw.campaign_days ?? 1)),
    cost_per_impression: src.cost_per_impression ?? raw.cost_per_impression ?? null,
    total_cost: src.total_cost ?? raw.total_cost ?? null,
    boosted_amount: Math.max(0, Number(src.boosted_amount ?? raw.boosted_amount ?? 0) || 0),
    user_id: src.user_id || raw.user_id || null,
    user_email: src.user_email || raw.user_email || null,
    approved_at: src.approved_at || raw.approved_at || null,
    created_at: src.created_at || raw.created_at || null,
    completed_at: src.completed_at || raw.completed_at || new Date().toISOString(),
    archived_at: new Date().toISOString(),
    success_percentage: report.successPercentage,
    performance_rating: report.rating,
    report_summary: report.summaryText,
    outcome_bucket: report.bucket,
    ...(report.bucket === "other" ? { archive_reason: archiveReason } : {}),
    raw_payload: raw && Object.keys(raw).length > 0 ? raw : ad,
  };
}
