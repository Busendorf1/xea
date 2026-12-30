export interface EdgeUserAdCreditRecord {
  id: string;
  user_email: string;
  program_id?: string | null;
  source: string;
  total_attentions: number;
  remaining_attentions: number;
  frequency_cap: number;
  campaign_days: number;
  status: string;
  consumed_ad_id?: string | null;
  consumed_at?: string | null;
  expires_at?: string | null;
  reset_epoch?: number;
  created_at?: string;
}

export function isViewerMonetizedAccountEdge(viewer?: {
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

export function computeAdCreditReachSummaryEdge(input: {
  totalAttentions: number;
  frequencyCap: number;
  campaignDays: number;
}) {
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

export type EdgeAdCreditPerformanceTier = "Outstanding" | "Strong" | "Moderate" | "Low";

export interface EdgeAdCreditAchievementSummary {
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
  actionHighlights: Array<{ key: string; label: string; count: number }>;
  performanceTier: EdgeAdCreditPerformanceTier;
  headline: string;
  adviceMessage: string;
  summaryMessage: string;
}

function toNonNegIntEdge(val: unknown): number {
  const n = Math.floor(Number(val ?? 0));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function buildAdCreditAchievementSummaryEdge(
  ad: Record<string, unknown> | null | undefined,
  options?: { endReason?: "exhausted" | "expired"; nowMs?: number },
): EdgeAdCreditAchievementSummary {
  const stored = ad?.ad_credit_summary as Record<string, unknown> | undefined;
  if (
    stored &&
    typeof stored === "object" &&
    typeof stored.performanceTier === "string" &&
    typeof stored.summaryMessage === "string" &&
    Array.isArray(stored.actionHighlights)
  ) {
    return stored as unknown as EdgeAdCreditAchievementSummary;
  }

  const src = ad || {};
  const attentionsGoal = toNonNegIntEdge(src.impressions);
  const attentionsDelivered = toNonNegIntEdge(src.impression_count ?? src.seen);
  const frequencyCap = Math.max(1, toNonNegIntEdge(src.user_frequency_cap) || 1);
  const campaignDays = Math.max(1, toNonNegIntEdge(src.campaign_days) || 1);
  const rawUnique = toNonNegIntEdge(src.unique_viewers);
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

  const clicksWhatsapp = toNonNegIntEdge(src.clicks_whatsapp);
  const clicksWebsite = toNonNegIntEdge(src.clicks_website);
  const clicksProduct = toNonNegIntEdge(src.clicks_product_cta);
  const clicksPhone = toNonNegIntEdge(src.clicks_phone);
  const clicksEmail = toNonNegIntEdge(src.clicks_email);
  const clicksIos = toNonNegIntEdge(src.clicks_ios);
  const clicksAndroid = toNonNegIntEdge(src.clicks_android);
  const clicksWatch = toNonNegIntEdge(src.clicks_watch_now);
  const clicksRead = toNonNegIntEdge(src.clicks_read_more);
  const clicksShare = toNonNegIntEdge(src.clicks_share);
  const pollVotes = Math.max(toNonNegIntEdge(src.clicks_poll), toNonNegIntEdge(src.poll_total_votes));
  const bookmarkCount = toNonNegIntEdge(src.bookmark_count);
  const pinCount = toNonNegIntEdge(src.pin_count);
  const pitchRequestCount = toNonNegIntEdge(src.pitch_request_count);
  const fraudBlocked = toNonNegIntEdge(src.fraud_intercepted_count);

  const totalActions =
    clicksPhone + clicksWhatsapp + clicksWebsite + clicksShare + clicksEmail +
    clicksProduct + clicksIos + clicksAndroid + clicksWatch + clicksRead + pollVotes;
  const ctrPercent =
    attentionsDelivered > 0 ? Number(((totalActions / attentionsDelivered) * 100).toFixed(2)) : 0;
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
      totalActions > 0,
  );

  const actionHighlights: Array<{ key: string; label: string; count: number }> = [];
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

  let performanceTier: EdgeAdCreditPerformanceTier = "Low";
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
  const highlightText = actionHighlights.map((h) => `${h.count.toLocaleString()} ${h.label}`).join(", ");
  const uniqueStr = `${isEstimatedUnique ? "~" : ""}${uniquePeopleReached.toLocaleString()}`;
  const peopleWord = uniquePeopleReached === 1 ? "person" : "people";
  const summaryMessage = `"${label}" has ended (${durationLabel}). Results: ${attentionsDelivered.toLocaleString()} / ${attentionsGoal.toLocaleString()} attentions delivered (${deliveryPercent}%), ${uniqueStr} unique unmonetized ${peopleWord}${avgViewsPerPerson > 0 ? ` (avg ${avgViewsPerPerson}x/person)` : ""}${hasCtas || totalActions > 0 ? `, ${totalActions.toLocaleString()} total actions (${ctrPercent}% action rate)` : ""}${highlightText ? ` — ${highlightText}` : ""}${fraudBlocked > 0 ? ` | ${fraudBlocked.toLocaleString()} invalid attempts blocked` : ""}. ${headline}. ${adviceMessage} (Free non-withdrawable ad credit, ₦0 spent, unmonetized audience only, no rollover.)`;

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
    summaryMessage,
  };
}
