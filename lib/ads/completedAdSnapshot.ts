/**
 * Builds the canonical `public.completed_ads` snapshot from an `addsactive` row.
 *
 * Used strictly as a fallback when the atomic `public.archive_completed_ad(UUID)`
 * RPC fails or is unavailable. Guarantees:
 * - Maps `ad_media` -> `ad_media_url` (preferring non-empty `ad_media`, falling
 *   back to non-empty `ad_media_url`) and omits raw `ad_media` so legacy
 *   `completed_ads` schemas without `ad_media` do not fail with PGRST204.
 * - Preserves Rec #1 boost/bid invariants (`total_cost` stays base funded
 *   budget; `is_boosted`, `boosted_amount`, `boosted_at`, `is_bidded`,
 *   `bid_price` preserved faithfully).
 * - Preserves all ~22+ Rec #3 columns (schedule, caps, rollover, bookmarks,
 *   pitches, app-install/watch_now buttons, product sales, polls, clicks,
 *   sponsor/brand, AI disclosure, and targeting metadata).
 * - Omits `action_read_more` because that column does not exist on
 *   `addsactive` or `completed_ads` (only on `successful_ads`,
 *   `unsuccessful_ads`, and `archived_ads`).
 */
function pickNonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export interface CompletedAdSnapshotOptions {
  completedAt?: string;
  impressionCount?: number;
}

export function buildCompletedAdSnapshot(
  row: Record<string, unknown>,
  options: CompletedAdSnapshotOptions = {},
): Record<string, unknown> {
  const nowIso = options.completedAt ?? (typeof row.completed_at === "string" && row.completed_at.trim() ? row.completed_at : new Date().toISOString());
  const effectiveImpressionCount =
    typeof options.impressionCount === "number" && Number.isFinite(options.impressionCount)
      ? Math.max(options.impressionCount, Number(row.impression_count ?? 0) || 0)
      : Number(row.impression_count ?? 0) || 0;

  const boostedAmount = Number(row.boosted_amount ?? 0) || 0;

  return {
    id: row.id,
    ad_type: row.ad_type ?? "Standard",
    industry: row.industry,
    interest: row.interest,
    lifestyle: row.lifestyle,
    behavior: row.behavior,
    personality: row.personality,
    age_range: row.age_range,
    targeting_all: Boolean(row.targeting_all),
    impressions: row.impressions,
    country: row.country,
    state: row.state,
    province: row.province,
    gender: row.gender,
    employment_status: row.employment_status,
    target_behavior_segments: row.target_behavior_segments ?? null,
    target_user_emails: row.target_user_emails ?? null,
    ...("retarget_spec" in row ? { retarget_spec: row.retarget_spec ?? null } : {}),
    ...("saved_audience_enrolled" in row
      ? { saved_audience_enrolled: Math.max(0, Number(row.saved_audience_enrolled ?? 0)) }
      : {}),
    ad_media_type: row.ad_media_type,
    ad_content: row.ad_content,
    ad_media_url: pickNonEmptyString(row.ad_media) ?? pickNonEmptyString(row.ad_media_url) ?? null,
    hls_url: row.hls_url ?? null,
    ad_action_buttons: row.ad_action_buttons,
    action_phone: row.action_phone,
    action_whatsapp: row.action_whatsapp,
    action_website: row.action_website,
    action_email: row.action_email,
    action_ios: row.action_ios ?? null,
    action_android: row.action_android ?? null,
    action_watch_now: row.action_watch_now ?? null,
    product_name: row.product_name ?? null,
    product_price: row.product_price ?? null,
    product_cta_type: row.product_cta_type ?? null,
    product_cta_link: row.product_cta_link ?? null,
    cost_per_impression: row.cost_per_impression,
    total_cost: row.total_cost,
    is_boosted: Boolean(row.is_boosted || boostedAmount > 0),
    boosted_amount: boostedAmount,
    boosted_at: row.boosted_at ?? null,
    is_bidded: Boolean(row.is_bidded),
    bid_price: row.bid_price ?? null,
    campaign_days: row.campaign_days ?? 1,
    user_frequency_cap: Number(row.user_frequency_cap ?? 1),
    approved_at: row.approved_at ?? null,
    scheduled_start_at: row.scheduled_start_at ?? null,
    scheduled_end_at: row.scheduled_end_at ?? null,
    daily_impression_cap: row.daily_impression_cap ?? null,
    daily_impression_count: Number(row.daily_impression_count ?? 0),
    last_reset_date: row.last_reset_date ?? null,
    rollover_balance: Number(row.rollover_balance ?? 0),
    is_rollover: Boolean(row.is_rollover),
    rollover_started_at: row.rollover_started_at ?? null,
    rollover_notified_at: row.rollover_notified_at ?? null,
    broadening_stage: Number(row.broadening_stage ?? 0),
    rollover_tier: row.rollover_tier ?? null,
    expires_at: row.expires_at ?? null,
    ...("extension_days_used" in row
      ? { extension_days_used: Math.max(0, Math.min(30, Number(row.extension_days_used ?? 0))) }
      : {}),
    ...("allow_new_signups" in row
      ? { allow_new_signups: Boolean(row.allow_new_signups) }
      : {}),
    ...("allow_smart_broadening" in row
      ? { allow_smart_broadening: row.allow_smart_broadening !== false }
      : {}),
    ...("broadening_control_updated_at" in row
      ? { broadening_control_updated_at: row.broadening_control_updated_at ?? null }
      : {}),
    ...("is_ad_credit_campaign" in row
      ? { is_ad_credit_campaign: Boolean(row.is_ad_credit_campaign) }
      : {}),
    ...("unmonetized_only" in row
      ? { unmonetized_only: Boolean(row.unmonetized_only) }
      : {}),
    ...("ad_credit_id" in row ? { ad_credit_id: row.ad_credit_id ?? null } : {}),
    ...("unique_viewers" in row
      ? { unique_viewers: Math.max(0, Number(row.unique_viewers ?? 0)) }
      : {}),
    ...("summary_notified_at" in row
      ? { summary_notified_at: row.summary_notified_at ?? null }
      : {}),
    ...("ad_credit_summary" in row
      ? { ad_credit_summary: row.ad_credit_summary ?? null }
      : {}),
    allow_bookmark: row.allow_bookmark !== false,
    bookmark_count: Number(row.bookmark_count ?? 0),
    ...("pin_count" in row ? { pin_count: Math.max(0, Number(row.pin_count ?? 0)) } : {}),
    ...("reminder_sent_count" in row
      ? { reminder_sent_count: Math.max(0, Number(row.reminder_sent_count ?? 0)) }
      : {}),
    last_bookmark_message: row.last_bookmark_message ?? null,
    last_bookmark_message_at: row.last_bookmark_message_at ?? null,
    bookmark_moderation_notice: row.bookmark_moderation_notice ?? null,
    pitch_request_count: Number(row.pitch_request_count ?? 0),
    pending_pitch_count: Number(row.pending_pitch_count ?? 0),
    display_mutual_button: row.display_mutual_button !== false,
    mutual_targets: Array.isArray(row.mutual_targets) ? row.mutual_targets : [],
    mutual_impression_count: Number(row.mutual_impression_count ?? 0),
    mutual_adds_count: Number(row.mutual_adds_count ?? 0),
    fraud_intercepted_count: Number(row.fraud_intercepted_count ?? 0),
    inquiry_bought_count: Number(row.inquiry_bought_count ?? 0),
    inquiry_talking_count: Number(row.inquiry_talking_count ?? 0),
    inquiry_not_yet_count: Number(row.inquiry_not_yet_count ?? 0),
    clicks_phone: Number(row.clicks_phone ?? 0),
    clicks_whatsapp: Number(row.clicks_whatsapp ?? 0),
    clicks_website: Number(row.clicks_website ?? 0),
    clicks_share: Number(row.clicks_share ?? 0),
    clicks_email: Number(row.clicks_email ?? 0),
    clicks_product_cta: Number(row.clicks_product_cta ?? 0),
    clicks_ios: Number(row.clicks_ios ?? 0),
    clicks_android: Number(row.clicks_android ?? 0),
    clicks_watch_now: Number(row.clicks_watch_now ?? 0),
    clicks_read_more: Number(row.clicks_read_more ?? 0),
    clicks_poll: Number(row.clicks_poll ?? 0),
    ...("geo_views" in row ? { geo_views: row.geo_views ?? {} } : {}),
    ...("geo_clicks" in row ? { geo_clicks: row.geo_clicks ?? {} } : {}),
    ...("geo_region_views" in row ? { geo_region_views: row.geo_region_views ?? {} } : {}),
    ...("geo_region_clicks" in row ? { geo_region_clicks: row.geo_region_clicks ?? {} } : {}),
    poll_question: row.poll_question ?? null,
    poll_options: row.poll_options ?? [],
    poll_vote_counts: row.poll_vote_counts ?? [],
    poll_total_votes: Number(row.poll_total_votes ?? 0),
    post_style: row.post_style ?? "standard",
    custom_brand_name: row.custom_brand_name ?? null,
    custom_logo_url: row.custom_logo_url ?? null,
    custom_sponsor_name: row.custom_sponsor_name ?? null,
    custom_sponsor_handle: row.custom_sponsor_handle ?? null,
    custom_sponsor_logo: row.custom_sponsor_logo ?? null,
    is_admin_post: Boolean(row.is_admin_post),
    is_ai_content: Boolean(row.is_ai_content),
    is_paused: Boolean(row.is_paused),
    admin_statement: row.admin_statement ?? null,
    created_at: row.created_at ?? nowIso,
    completed_at: nowIso,
    user_id: row.user_id ?? null,
    user_email: row.user_email ?? null,
    user_email_hash: row.user_email_hash ?? null,
    email: row.email ?? null,
    impression_count: effectiveImpressionCount,
  };
}
