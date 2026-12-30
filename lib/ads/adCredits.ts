export type AdCreditRecipientCategory =
  | "new_signups"
  | "specific_users"
  | "frequent_advertisers"
  | "advertised_past_x_days"
  | "ad_category"
  | "monetized_users"
  | "unmonetized_users"
  | "all_users"
  | "first_time_advertisers"
  | "dormant_advertisers"
  | "high_spend_advertisers"
  | "completed_profile"
  | "active_affiliates_agents"
  | "geo_cohort"
  | "returning_inactive"
  | "high_engagement_earners";

export const AD_CREDIT_CATEGORY_META: ReadonlyArray<{
  value: AdCreditRecipientCategory;
  label: string;
  description: string;
  needsDaysWindow?: boolean;
  needsAdCategory?: boolean;
  needsMinSpend?: boolean;
  needsMinReferrals?: boolean;
  needsGeo?: boolean;
  supportsDirectBroadcast?: boolean;
}> = [
  {
    value: "specific_users",
    label: "Specific People",
    description: "Send directly to chosen emails or @usernames (max 500 per batch).",
  },
  {
    value: "new_signups",
    label: "New Sign-Ups (Auto-Grant)",
    description: "Automatically grants credit when a new account is created.",
  },
  {
    value: "all_users",
    label: "All Users",
    description: "Every user can claim once (ads still show only to unmonetized users).",
    supportsDirectBroadcast: true,
  },
  {
    value: "frequent_advertisers",
    label: "Frequent Advertisers (> 5 Paid Ads)",
    description: "Users who have paid for more than 5 ad campaigns.",
    supportsDirectBroadcast: true,
  },
  {
    value: "advertised_past_x_days",
    label: "Advertised in Past X Days",
    description: "Users who posted or paid for an ad within the last X days.",
    needsDaysWindow: true,
    supportsDirectBroadcast: true,
  },
  {
    value: "ad_category",
    label: "Posted in Ad Category",
    description: "Advertisers with ads in Business, Creator, Individual, Product, Gov, or Political.",
    needsAdCategory: true,
    supportsDirectBroadcast: true,
  },
  {
    value: "monetized_users",
    label: "Monetized Users",
    description: "Monetized accounts (their ad credit still delivers only to unmonetized users).",
    supportsDirectBroadcast: true,
  },
  {
    value: "unmonetized_users",
    label: "Unmonetized Users",
    description: "Unmonetized accounts (encourages them to try promoting to peers).",
    supportsDirectBroadcast: true,
  },
  {
    value: "first_time_advertisers",
    label: "First-Time / Never Advertised",
    description: "Users who have never created an ad campaign before.",
    supportsDirectBroadcast: true,
  },
  {
    value: "dormant_advertisers",
    label: "Dormant Advertisers (> X Days)",
    description: "Past advertisers whose last paid ad was more than X days ago.",
    needsDaysWindow: true,
    supportsDirectBroadcast: true,
  },
  {
    value: "high_spend_advertisers",
    label: "High-Spend Advertisers",
    description: "Advertisers with cumulative paid ad spend ≥ X NGN.",
    needsMinSpend: true,
    supportsDirectBroadcast: true,
  },
  {
    value: "completed_profile",
    label: "Completed Profile & Location",
    description: "Users who finished profile setup with a verified location.",
    supportsDirectBroadcast: true,
  },
  {
    value: "active_affiliates_agents",
    label: "Active Affiliates / Agents / Referrers",
    description: "Affiliates, agents, or users with at least X referrals.",
    needsMinReferrals: true,
    supportsDirectBroadcast: true,
  },
  {
    value: "geo_cohort",
    label: "Country / State Cohort",
    description: "Users located in a chosen country (and optional state/region).",
    needsGeo: true,
    supportsDirectBroadcast: true,
  },
  {
    value: "returning_inactive",
    label: "Returning / Inactive (> X Days)",
    description: "Users inactive for more than X days since their last activity.",
    needsDaysWindow: true,
    supportsDirectBroadcast: true,
  },
  {
    value: "high_engagement_earners",
    label: "High-Engagement Earners",
    description: "Active bookmarkers or poll voters with recorded engagement.",
    supportsDirectBroadcast: true,
  },
];

export const VALID_AD_CREDIT_CATEGORIES = new Set<string>(
  AD_CREDIT_CATEGORY_META.map((c) => c.value)
);

export const AD_CREDIT_AD_CATEGORIES = [
  { value: "business", label: "Business" },
  { value: "creators_and_artist", label: "Creators & Artist" },
  { value: "individual", label: "Individual" },
  { value: "product_sales", label: "Product Sales" },
  { value: "government", label: "Government" },
  { value: "politics", label: "Politics" },
] as const;

export const MIN_AD_CREDIT_ATTENTIONS = 100;
export const MAX_AD_CREDIT_ATTENTIONS = 5_000_000;
export const MIN_AD_CREDIT_FREQUENCY_CAP = 1;
export const MAX_AD_CREDIT_FREQUENCY_CAP = 100;
export const MIN_AD_CREDIT_DAYS = 1;
export const MAX_AD_CREDIT_DAYS = 90;

export interface UserAdCreditRecord {
  id: string;
  user_email: string;
  program_id?: string | null;
  source: "new_signup" | "admin_direct" | "program_claim" | string;
  total_attentions: number;
  remaining_attentions: number;
  frequency_cap: number;
  campaign_days: number;
  status: "available" | "consumed" | "expired" | "reset" | string;
  consumed_ad_id?: string | null;
  consumed_at?: string | null;
  expires_at?: string | null;
  reset_epoch?: number;
  created_at?: string;
}

export interface AdCreditReachSummary {
  totalAttentions: number;
  frequencyCap: number;
  campaignDays: number;
  estimatedUniqueReach: number;
  dailyAttentionPace: number;
  perUserDailyPace: number;
}

export function clampAdCreditParams(input: {
  totalAttentions: unknown;
  frequencyCap: unknown;
  campaignDays: unknown;
}): {
  valid: boolean;
  error?: string;
  totalAttentions: number;
  frequencyCap: number;
  campaignDays: number;
} {
  const total = Math.floor(Number(input.totalAttentions));
  const freq = Math.floor(Number(input.frequencyCap));
  const days = Math.floor(Number(input.campaignDays));

  if (!Number.isFinite(total) || total < MIN_AD_CREDIT_ATTENTIONS || total > MAX_AD_CREDIT_ATTENTIONS) {
    return {
      valid: false,
      error: `Attentions must be between ${MIN_AD_CREDIT_ATTENTIONS} and ${MAX_AD_CREDIT_ATTENTIONS.toLocaleString()}.`,
      totalAttentions: MIN_AD_CREDIT_ATTENTIONS,
      frequencyCap: 1,
      campaignDays: 1,
    };
  }
  if (!Number.isFinite(freq) || freq < MIN_AD_CREDIT_FREQUENCY_CAP || freq > MAX_AD_CREDIT_FREQUENCY_CAP) {
    return {
      valid: false,
      error: `Frequency cap must be between ${MIN_AD_CREDIT_FREQUENCY_CAP} and ${MAX_AD_CREDIT_FREQUENCY_CAP}.`,
      totalAttentions: total,
      frequencyCap: 1,
      campaignDays: 1,
    };
  }
  if (!Number.isFinite(days) || days < MIN_AD_CREDIT_DAYS || days > MAX_AD_CREDIT_DAYS) {
    return {
      valid: false,
      error: `Duration must be between ${MIN_AD_CREDIT_DAYS} and ${MAX_AD_CREDIT_DAYS} days.`,
      totalAttentions: total,
      frequencyCap: freq,
      campaignDays: 1,
    };
  }
  return {
    valid: true,
    totalAttentions: total,
    frequencyCap: freq,
    campaignDays: days,
  };
}

/**
 * Computes how an issued Ad Credit spreads across unmonetized viewers:
 * e.g. 500 attentions, 2x frequency cap, 3 days -> ~250 unique people, ~167 attentions/day.
 */
export function computeAdCreditReachSummary(input: {
  totalAttentions: number;
  frequencyCap: number;
  campaignDays: number;
}): AdCreditReachSummary {
  const totalAttentions = Math.max(0, Math.floor(Number(input.totalAttentions) || 0));
  const frequencyCap = Math.max(1, Math.floor(Number(input.frequencyCap) || 1));
  const campaignDays = Math.max(1, Math.floor(Number(input.campaignDays) || 1));
  return {
    totalAttentions,
    frequencyCap,
    campaignDays,
    estimatedUniqueReach: Math.ceil(totalAttentions / frequencyCap),
    dailyAttentionPace: Math.ceil(totalAttentions / campaignDays),
    perUserDailyPace: Math.ceil(frequencyCap / campaignDays),
  };
}

export function isViewerMonetizedAccount(viewer?: {
  monetized?: unknown;
  monetization_clicks?: unknown;
} | null): boolean {
  if (!viewer) return false;
  const rawMon = viewer.monetized;
  const explicitMon =
    rawMon === true ||
    (typeof rawMon === "string" &&
      ["true", "yes", "1", "t"].includes(rawMon.trim().toLowerCase()));
  if (explicitMon) return true;
  const clicks = Number(viewer.monetization_clicks ?? 0);
  return Number.isFinite(clicks) && clicks >= 500;
}

export function buildAdCreditNotificationContent(params: {
  totalAttentions: number;
  frequencyCap: number;
  campaignDays: number;
  isNewSignup?: boolean;
  referralCode?: string | null;
  expiresInDays?: number | null;
}): { title: string; message: string } {
  const summary = computeAdCreditReachSummary(params);
  const reachStr = summary.estimatedUniqueReach.toLocaleString();
  const attStr = summary.totalAttentions.toLocaleString();
  const expiryClause =
    params.expiresInDays && params.expiresInDays > 0
      ? ` It expires in ${Math.floor(params.expiresInDays)}d if unused.`
      : "";
  const refClause = params.referralCode
    ? ` Code: ${params.referralCode} (/referrals).`
    : " Visit /referrals.";

  const title = params.isNewSignup
    ? "Welcome! You Have a Free Ad Credit"
    : "You Received a Free Ad Credit";

  const message = params.isNewSignup
    ? `Welcome! Free sign-in ad credit: ${attStr} attentions (${summary.frequencyCap}x, ${summary.campaignDays}d, ~${reachStr} Listeners).${expiryClause} Try it in Create Ad & invite friends!${refClause}`
    : `You received a free ad credit: ${attStr} attentions (${summary.frequencyCap}x, ${summary.campaignDays}d, ~${reachStr} Listeners).${expiryClause} Go to Create Ad to try it, and invite friends or business owners to join Paayh just like you have!${refClause}`;

  return { title, message };
}

export type AdCreditPerformanceTier = "Outstanding" | "Strong" | "Moderate" | "Low";

export interface AdCreditActionHighlight {
  key: string;
  label: string;
  count: number;
}

export interface AdCreditAchievementSummary {
  attentionsGoal: number;
  attentionsDelivered: number;
  deliveryPercent: number;
  uniquePeopleReached: number;
  isEstimatedUnique: boolean;
  avgViewsPerPerson: number;
  frequencyCap: number;
  campaignDays: number;
  elapsedHours: number;
  durationLabel: string;
  endReason: "exhausted" | "expired";
  totalActions: number;
  ctrPercent: number;
  bookmarkCount: number;
  pinCount: number;
  pitchRequestCount: number;
  pollVotes: number;
  fraudBlocked: number;
  actionHighlights: AdCreditActionHighlight[];
  performanceTier: AdCreditPerformanceTier;
  headline: string;
  adviceMessage: string;
  notificationTitle: string;
  notificationMessage: string;
  summaryMessage: string;
}

function toNonNegInt(val: unknown): number {
  const n = Math.floor(Number(val ?? 0));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Builds an honest, advertiser-specific end-of-duration achievement summary for
 * an Ad Credit campaign. Results naturally differ per advertiser based on real
 * delivery %, unique unmonetized reach, pacing/duration outcome, CTR, achieved
 * actions, and fraud blocked.
 */
export function buildAdCreditAchievementSummary(
  ad: Record<string, any> | null | undefined,
  options?: { endReason?: "exhausted" | "expired"; nowMs?: number }
): AdCreditAchievementSummary {
  const stored = ad?.ad_credit_summary;
  if (
    stored &&
    typeof stored === "object" &&
    typeof stored.performanceTier === "string" &&
    typeof stored.summaryMessage === "string" &&
    Array.isArray(stored.actionHighlights)
  ) {
    return stored as AdCreditAchievementSummary;
  }

  const src = ad || {};
  const attentionsGoal = toNonNegInt(src.impressions);
  const attentionsDelivered = toNonNegInt(src.impression_count ?? src.seen);
  const frequencyCap = Math.max(1, toNonNegInt(src.user_frequency_cap) || 1);
  const campaignDays = Math.max(1, toNonNegInt(src.campaign_days) || 1);
  const rawUnique = toNonNegInt(src.unique_viewers);
  const isEstimatedUnique = rawUnique === 0 && attentionsDelivered > 0;
  const uniquePeopleReached =
    rawUnique > 0
      ? attentionsDelivered > 0
        ? Math.min(attentionsDelivered, rawUnique)
        : rawUnique
      : attentionsDelivered > 0
      ? Math.max(1, Math.ceil(attentionsDelivered / frequencyCap))
      : 0;
  const avgViewsPerPerson =
    uniquePeopleReached > 0
      ? Number((attentionsDelivered / uniquePeopleReached).toFixed(2))
      : 0;
  const deliveryPercent =
    attentionsGoal > 0
      ? Math.min(100, Math.round((attentionsDelivered / attentionsGoal) * 100))
      : 0;

  const endReason: "exhausted" | "expired" =
    options?.endReason ??
    (attentionsGoal > 0 && attentionsDelivered >= attentionsGoal ? "exhausted" : "expired");

  const startMs = Date.parse(String(src.approved_at || src.created_at || "")) || (options?.nowMs ?? Date.now());
  const endMs = Date.parse(String(src.completed_at || "")) || (options?.nowMs ?? Date.now());
  const elapsedHours = Number(Math.max(0, (endMs - startMs) / 3_600_000).toFixed(1));
  let elapsedDays = Math.floor(elapsedHours / 24);
  let remHours = Math.round(elapsedHours - elapsedDays * 24);
  if (remHours >= 24) {
    elapsedDays += 1;
    remHours = 0;
  }

  const durationLabel =
    endReason === "exhausted"
      ? elapsedDays > 0
        ? `Exhausted in ${elapsedDays}d ${remHours}h of ${campaignDays}d`
        : `Exhausted in ${Math.max(1, Math.round(elapsedHours))}h of ${campaignDays}d`
      : `Completed full ${campaignDays} day${campaignDays === 1 ? "" : "s"} window`;

  const clicksWhatsapp = toNonNegInt(src.clicks_whatsapp);
  const clicksWebsite = toNonNegInt(src.clicks_website);
  const clicksProduct = toNonNegInt(src.clicks_product_cta);
  const clicksPhone = toNonNegInt(src.clicks_phone);
  const clicksEmail = toNonNegInt(src.clicks_email);
  const clicksIos = toNonNegInt(src.clicks_ios);
  const clicksAndroid = toNonNegInt(src.clicks_android);
  const clicksWatch = toNonNegInt(src.clicks_watch_now);
  const clicksRead = toNonNegInt(src.clicks_read_more);
  const clicksShare = toNonNegInt(src.clicks_share);
  const pollVotes = Math.max(toNonNegInt(src.clicks_poll), toNonNegInt(src.poll_total_votes));
  const bookmarkCount = toNonNegInt(src.bookmark_count);
  const pinCount = toNonNegInt(src.pin_count);
  const pitchRequestCount = toNonNegInt(src.pitch_request_count);
  const fraudBlocked = toNonNegInt(src.fraud_intercepted_count);

  const totalActions =
    clicksPhone +
    clicksWhatsapp +
    clicksWebsite +
    clicksShare +
    clicksEmail +
    clicksProduct +
    clicksIos +
    clicksAndroid +
    clicksWatch +
    clicksRead +
    pollVotes;
  const ctrPercent =
    attentionsDelivered > 0
      ? Number(((totalActions / attentionsDelivered) * 100).toFixed(2))
      : 0;

  const hasCtas = Boolean(
    String(src.action_phone || "").trim() ||
      String(src.action_whatsapp || "").trim() ||
      String(src.action_website || "").trim() ||
      String(src.action_email || "").trim() ||
      String(src.action_ios || "").trim() ||
      String(src.action_android || "").trim() ||
      String(src.action_watch_now || "").trim() ||
      (String(src.product_cta_link || "").trim() &&
        !["", "none"].includes(String(src.product_cta_type || "").trim().toLowerCase())) ||
      (Array.isArray(src.poll_options) && src.poll_options.length >= 2) ||
      totalActions > 0
  );

  const actionHighlights: AdCreditActionHighlight[] = [];
  const push = (key: string, label: string, count: number) => {
    if (count > 0) actionHighlights.push({ key, label, count });
  };
  push("whatsapp", "WhatsApp clicks", clicksWhatsapp);
  push("website", "Website clicks", clicksWebsite);
  push("product_cta", "Product CTA clicks", clicksProduct);
  push("phone", "Phone clicks", clicksPhone);
  push("email", "Email clicks", clicksEmail);
  push("ios", "iOS clicks", clicksIos);
  push("android", "Android clicks", clicksAndroid);
  push("watch_now", "Watch Now clicks", clicksWatch);
  push("read_more", "Read More clicks", clicksRead);
  push("poll", "Poll votes", pollVotes);
  push("share", "Shares", clicksShare);
  push("bookmarks", "Bookmarks", bookmarkCount);
  push("pins", "Pins", pinCount);
  push("pitches", "Pitch requests", pitchRequestCount);

  let performanceTier: AdCreditPerformanceTier = "Low";
  let headline = "Limited delivery achieved during your ad credit window";
  let adviceMessage = `Only ${deliveryPercent}% of your free attentions were delivered before expiry. Broaden your location or audience targeting and refine your creative for stronger results next time.`;

  if (
    deliveryPercent >= 80 &&
    ((hasCtas && (ctrPercent >= 2.0 || bookmarkCount + pitchRequestCount >= 3)) ||
      (!hasCtas && deliveryPercent >= 90))
  ) {
    performanceTier = "Outstanding";
    headline = "Strong campaign result on your free ad credit";
    adviceMessage =
      "Your ad resonated with unmonetized viewers. Launch a paid campaign or invite others to grow your reach to monetized users too.";
  } else if (
    deliveryPercent >= 65 &&
    (!hasCtas || totalActions > 0 || bookmarkCount > 0 || pitchRequestCount > 0)
  ) {
    performanceTier = "Strong";
    headline = "Solid reach achieved during your ad credit window";
    adviceMessage =
      hasCtas && ctrPercent < 1.0
        ? "Good delivery — sharpen your headline or offer to turn more views into clicks next time."
        : "Good performance. Consider broadening to monetized users with a standard campaign to scale conversions.";
  } else if (
    deliveryPercent >= 30 ||
    (attentionsDelivered >= 25 && (totalActions > 0 || bookmarkCount > 0))
  ) {
    performanceTier = "Moderate";
    if (hasCtas && attentionsDelivered >= 25 && totalActions === 0 && bookmarkCount === 0) {
      headline = "Reached viewers, but few tapped your actions";
      adviceMessage =
        "People saw your ad, but didn't engage. Test a clearer call to action, sharper visual, or stronger offer next time.";
    } else {
      headline = "Partial delivery completed before your ad credit ended";
      adviceMessage =
        "Try broader city/state targeting or a slightly wider audience next time to consume 100% of your duration.";
    }
  }

  const label =
    String(src.title || "").trim() ||
    String(src.ad_content || "").trim().slice(0, 42) ||
    "Your ad credit campaign";
  const highlightText = actionHighlights
    .map((h) => `${h.count.toLocaleString()} ${h.label}`)
    .join(", ");
  const uniqueStr = `${isEstimatedUnique ? "~" : ""}${uniquePeopleReached.toLocaleString()}`;
  const peopleWord = uniquePeopleReached === 1 ? "person" : "people";
  const avgClause = avgViewsPerPerson > 0 ? ` (avg ${avgViewsPerPerson}x/person)` : "";
  const actionClause =
    hasCtas || totalActions > 0
      ? `, ${totalActions.toLocaleString()} total actions (${ctrPercent}% action rate)`
      : "";
  const highlightClause = highlightText ? ` — ${highlightText}` : "";
  const fraudClause =
    fraudBlocked > 0 ? ` | ${fraudBlocked.toLocaleString()} invalid attempts blocked` : "";

  const notificationTitle = `Ad Credit Summary (${performanceTier}): ${deliveryPercent}% Delivered`;
  const summaryMessage = `"${label}" has ended (${durationLabel}). Results: ${attentionsDelivered.toLocaleString()} / ${attentionsGoal.toLocaleString()} attentions delivered (${deliveryPercent}%), ${uniqueStr} unique unmonetized ${peopleWord}${avgClause}${actionClause}${highlightClause}${fraudClause}. ${headline}. ${adviceMessage} (Free non-withdrawable ad credit, ₦0 spent, unmonetized audience only, no rollover.)`;

  return {
    attentionsGoal,
    attentionsDelivered,
    deliveryPercent,
    uniquePeopleReached,
    isEstimatedUnique,
    avgViewsPerPerson,
    frequencyCap,
    campaignDays,
    elapsedHours,
    durationLabel,
    endReason,
    totalActions,
    ctrPercent,
    bookmarkCount,
    pinCount,
    pitchRequestCount,
    pollVotes,
    fraudBlocked,
    actionHighlights,
    performanceTier,
    headline,
    adviceMessage,
    notificationTitle,
    notificationMessage: summaryMessage,
    summaryMessage,
  };
}
