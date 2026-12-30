-- ==============================================================================
-- Migration: 20261229120000_ad_credits_system.sql
-- Purpose:
--   500M+-scale, non-withdrawable, single-ad, one-time Ad Credits system.
--   Key guarantees:
--     1. Strictly separate from users.balance / users.withdrawal (non-withdrawable).
--     2. Ads posted with credit carry is_ad_credit_campaign = TRUE and
--        unmonetized_only = TRUE (shown exclusively to unmonetized users).
--     3. Admin sets total_attentions, frequency_cap, campaign_days, and optional expiry.
--     4. Single-row ad_credit_programs + global_announcements avoid 500M-row fan-out;
--        eligible users lazily materialize 1 user_ad_credits row in O(1).
--     5. "Reset all" bumps global_reset_epoch in O(1) (1 row update, zero table scans)
--        and deactivates prior-epoch broadcast announcements while already-published
--        credit ads continue delivering to completion.
--     6. Atomic FOR UPDATE redemption with dedicated redeem_idempotency_key enforces
--        exact 1-ad, 1-time exhaustion and idempotent retries.
--     7. Zero-cash view credit for unmonetized viewers increments monetization_clicks (+1),
--        tracks unique_viewers via ad_credit_view_counts, and uses 32-way
--        ad_credit_impression_shards to avoid hot single-row locks at millions scale.
--     8. At completion/expiry, process_ad_credit_expiry_batch computes and persists a
--        personalized per-advertiser achievement summary (varying by delivery %, unique
--        unmonetized reach, duration outcome, CTR, achieved actions, fraud blocked,
--        tier, and tailored advice) and notifies the advertiser exactly once.
--
--   LOCAL MIGRATION FILE ONLY — apply manually after staging verification.
-- ==============================================================================

BEGIN;

-- 1. Metadata-only instant column additions on ALL 4 ad tables (PG 11+)
ALTER TABLE IF EXISTS public.adds
  ADD COLUMN IF NOT EXISTS is_ad_credit_campaign BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS unmonetized_only BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ad_credit_id UUID NULL,
  ADD COLUMN IF NOT EXISTS unique_viewers INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS summary_notified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS ad_credit_summary JSONB NULL;

ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS is_ad_credit_campaign BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS unmonetized_only BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ad_credit_id UUID NULL,
  ADD COLUMN IF NOT EXISTS unique_viewers INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS summary_notified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS ad_credit_summary JSONB NULL;

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS is_ad_credit_campaign BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS unmonetized_only BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ad_credit_id UUID NULL,
  ADD COLUMN IF NOT EXISTS unique_viewers INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS summary_notified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS ad_credit_summary JSONB NULL;

ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS is_ad_credit_campaign BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS unmonetized_only BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS ad_credit_id UUID NULL,
  ADD COLUMN IF NOT EXISTS unique_viewers INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS summary_notified_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS ad_credit_summary JSONB NULL;

-- Partial indexes for O(batch) ad-credit expiry and summary notification sweeps
CREATE INDEX IF NOT EXISTS idx_addsactive_ad_credit_live -- ci:allow-blocking-index (partial empty predicate on new column)
  ON public.addsactive (scheduled_end_at ASC NULLS LAST, id ASC)
  WHERE is_ad_credit_campaign = TRUE AND completed_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_addsactive_ad_credit_unnotified -- ci:allow-blocking-index (partial empty predicate on new column)
  ON public.addsactive (completed_at ASC, id ASC)
  WHERE is_ad_credit_campaign = TRUE AND completed_at IS NOT NULL AND summary_notified_at IS NULL;

-- 2. Singleton settings row (auto-grant for new sign-ups + O(1) global reset epoch)
CREATE TABLE IF NOT EXISTS public.ad_credit_settings (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  new_signup_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  new_signup_total_attentions INTEGER NOT NULL DEFAULT 100 CHECK (new_signup_total_attentions >= 100 AND new_signup_total_attentions <= 5000000),
  new_signup_frequency_cap INTEGER NOT NULL DEFAULT 1 CHECK (new_signup_frequency_cap >= 1 AND new_signup_frequency_cap <= 100),
  new_signup_campaign_days INTEGER NOT NULL DEFAULT 3 CHECK (new_signup_campaign_days >= 1 AND new_signup_campaign_days <= 90),
  new_signup_expires_in_days INTEGER NULL CHECK (new_signup_expires_in_days IS NULL OR (new_signup_expires_in_days >= 1 AND new_signup_expires_in_days <= 365)),
  global_reset_epoch BIGINT NOT NULL DEFAULT 0,
  global_reset_at TIMESTAMPTZ NULL,
  updated_by TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.ad_credit_settings (id) VALUES (1)
ON CONFLICT (id) DO NOTHING;

-- 3. Single-row program table for category-wide & global credit issuance
CREATE TABLE IF NOT EXISTS public.ad_credit_programs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  target_type TEXT NOT NULL,
  filter_params JSONB NOT NULL DEFAULT '{}'::JSONB,
  total_attentions INTEGER NOT NULL CHECK (total_attentions >= 100 AND total_attentions <= 5000000),
  frequency_cap INTEGER NOT NULL CHECK (frequency_cap >= 1 AND frequency_cap <= 100),
  campaign_days INTEGER NOT NULL CHECK (campaign_days >= 1 AND campaign_days <= 90),
  expires_at TIMESTAMPTZ NULL,
  reset_epoch BIGINT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  note TEXT NULL,
  issued_by TEXT NOT NULL,
  announcement_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ad_credit_programs_active_created -- ci:allow-blocking-index (new empty table)
  ON public.ad_credit_programs (is_active, reset_epoch, created_at DESC);

-- 4. Separate non-withdrawable Ad Credit ledger (never mixed with users.balance)
CREATE TABLE IF NOT EXISTS public.user_ad_credits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_email TEXT NOT NULL,
  program_id UUID NULL REFERENCES public.ad_credit_programs(id) ON DELETE SET NULL,
  source TEXT NOT NULL CHECK (source IN ('new_signup', 'admin_direct', 'program_claim')),
  total_attentions INTEGER NOT NULL CHECK (total_attentions >= 100 AND total_attentions <= 5000000),
  remaining_attentions INTEGER NOT NULL CHECK (remaining_attentions >= 0),
  frequency_cap INTEGER NOT NULL CHECK (frequency_cap >= 1 AND frequency_cap <= 100),
  campaign_days INTEGER NOT NULL CHECK (campaign_days >= 1 AND campaign_days <= 90),
  status TEXT NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'consumed', 'expired', 'reset')),
  consumed_ad_id UUID NULL,
  consumed_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NULL,
  reset_epoch BIGINT NOT NULL DEFAULT 0,
  issued_by TEXT NULL,
  idempotency_key TEXT NULL UNIQUE,
  redeem_idempotency_key TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS public.user_ad_credits
  ADD COLUMN IF NOT EXISTS redeem_idempotency_key TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_ad_credits_user_program -- ci:allow-blocking-index (new empty table)
  ON public.user_ad_credits (user_email, program_id)
  WHERE program_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_ad_credits_redeem_idem -- ci:allow-blocking-index (new empty table/column)
  ON public.user_ad_credits (redeem_idempotency_key)
  WHERE redeem_idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_user_ad_credits_available_lookup -- ci:allow-blocking-index (new empty table)
  ON public.user_ad_credits (user_email, status, created_at DESC)
  WHERE status = 'available';

-- 5. Deterministic per-viewer frequency-cap tracking + 32-way sharded hot-ad counter buffer
CREATE TABLE IF NOT EXISTS public.ad_credit_view_counts (
  ad_id UUID NOT NULL,
  user_email TEXT NOT NULL,
  view_count INTEGER NOT NULL DEFAULT 0,
  last_viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ad_id, user_email)
);

CREATE TABLE IF NOT EXISTS public.ad_credit_impression_shards (
  ad_id UUID NOT NULL,
  shard_id SMALLINT NOT NULL CHECK (shard_id >= 0 AND shard_id < 32),
  impression_delta INTEGER NOT NULL DEFAULT 0,
  unique_viewer_delta INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ad_id, shard_id)
);

-- Enable RLS (service_role only — zero direct client access to credit tables)
ALTER TABLE public.ad_credit_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_credit_programs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_ad_credits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_credit_view_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ad_credit_impression_shards ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.ad_credit_settings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.ad_credit_programs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_ad_credits FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.ad_credit_view_counts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.ad_credit_impression_shards FROM PUBLIC, anon, authenticated;

-- 6. Helper: check if viewer is monetized (matching app/lib rules)
CREATE OR REPLACE FUNCTION public._ad_credit_is_monetized(p_monetized TEXT, p_clicks INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT LOWER(TRIM(COALESCE(p_monetized, ''))) IN ('true', 'yes', '1', 't')
         OR COALESCE(p_clicks, 0) >= 500;
$$;

-- 7. Helper: format standard credit notification with referral nudge
CREATE OR REPLACE FUNCTION public._build_ad_credit_notification(
  p_total_attentions INTEGER,
  p_frequency_cap INTEGER,
  p_campaign_days INTEGER,
  p_is_new_signup BOOLEAN,
  p_referral_code TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_reach INTEGER := GREATEST(1, CEIL(p_total_attentions::NUMERIC / GREATEST(1, p_frequency_cap))::INTEGER);
  v_title TEXT;
  v_lead TEXT;
  v_exp TEXT := '';
  v_ref TEXT;
BEGIN
  IF p_expires_at IS NOT NULL THEN
    v_exp := ' Expires ' || TO_CHAR(p_expires_at AT TIME ZONE 'UTC', 'Mon DD, YYYY') || ' if unused.';
  END IF;
  IF COALESCE(NULLIF(TRIM(p_referral_code), ''), '') <> '' THEN
    v_ref := ' Share your invite code (' || TRIM(p_referral_code) || ') or visit /referrals.';
  ELSE
    v_ref := ' Visit /referrals to invite them.';
  END IF;

  IF p_is_new_signup THEN
    v_title := 'Welcome! You Have a Free Ad Credit';
    v_lead := 'Welcome to Paayh! Try your free, non-withdrawable ad credit now: '
      || p_total_attentions || ' attentions (' || p_frequency_cap || 'x cap over '
      || p_campaign_days || ' day' || CASE WHEN p_campaign_days = 1 THEN '' ELSE 's' END
      || ', ~' || v_reach || ' unmonetized people).';
  ELSE
    v_title := 'You Received a Free Ad Credit';
    v_lead := 'You received a free, non-withdrawable ad credit: '
      || p_total_attentions || ' attentions (' || p_frequency_cap || 'x cap over '
      || p_campaign_days || ' day' || CASE WHEN p_campaign_days = 1 THEN '' ELSE 's' END
      || ', ~' || v_reach || ' unmonetized people).';
  END IF;

  RETURN jsonb_build_object(
    'title', v_title,
    'message', v_lead || ' Applies to 1 ad, one time only (must be exhausted at once), delivers exclusively to unmonetized users, and does not enter rollover — it runs for its assigned days until exhausted, then expires.'
      || v_exp
      || ' Open Create Ad to try it now — and invite your friends and business owners to join Paayh and claim free sign-in ad credit just like you have!'
      || v_ref
  );
END;
$$;

-- 7b. Helper: personalized per-advertiser end-of-duration achievement summary
CREATE OR REPLACE FUNCTION public._build_ad_credit_achievement_summary(
  p_ad JSONB,
  p_end_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_goal INTEGER := GREATEST(0, COALESCE((p_ad->>'impressions')::INTEGER, 0));
  v_delivered INTEGER := GREATEST(0, COALESCE((p_ad->>'impression_count')::INTEGER, 0));
  v_freq_cap INTEGER := GREATEST(1, COALESCE((p_ad->>'user_frequency_cap')::INTEGER, 1));
  v_days INTEGER := GREATEST(1, COALESCE((p_ad->>'campaign_days')::INTEGER, 1));
  v_unique_raw INTEGER := GREATEST(0, COALESCE((p_ad->>'unique_viewers')::INTEGER, 0));
  v_is_est BOOLEAN := FALSE;
  v_unique INTEGER := 0;
  v_avg_views NUMERIC := 0;
  v_deliv_pct INTEGER := 0;
  v_end_reason TEXT;
  v_start_ts TIMESTAMPTZ;
  v_end_ts TIMESTAMPTZ;
  v_elapsed_hours NUMERIC := 0;
  v_elapsed_days INTEGER := 0;
  v_rem_hours INTEGER := 0;
  v_duration_label TEXT;
  v_clicks_phone INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_phone')::INTEGER, 0));
  v_clicks_wa INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_whatsapp')::INTEGER, 0));
  v_clicks_web INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_website')::INTEGER, 0));
  v_clicks_share INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_share')::INTEGER, 0));
  v_clicks_email INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_email')::INTEGER, 0));
  v_clicks_prod INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_product_cta')::INTEGER, 0));
  v_clicks_ios INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_ios')::INTEGER, 0));
  v_clicks_android INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_android')::INTEGER, 0));
  v_clicks_watch INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_watch_now')::INTEGER, 0));
  v_clicks_read INTEGER := GREATEST(0, COALESCE((p_ad->>'clicks_read_more')::INTEGER, 0));
  v_poll_votes INTEGER := GREATEST(
    GREATEST(0, COALESCE((p_ad->>'clicks_poll')::INTEGER, 0)),
    GREATEST(0, COALESCE((p_ad->>'poll_total_votes')::INTEGER, 0))
  );
  v_bookmarks INTEGER := GREATEST(0, COALESCE((p_ad->>'bookmark_count')::INTEGER, 0));
  v_pins INTEGER := GREATEST(0, COALESCE((p_ad->>'pin_count')::INTEGER, 0));
  v_pitches INTEGER := GREATEST(0, COALESCE((p_ad->>'pitch_request_count')::INTEGER, 0));
  v_fraud INTEGER := GREATEST(0, COALESCE((p_ad->>'fraud_intercepted_count')::INTEGER, 0));
  v_total_actions INTEGER := 0;
  v_ctr NUMERIC := 0;
  v_has_ctas BOOLEAN := FALSE;
  v_tier TEXT := 'Low';
  v_headline TEXT;
  v_advice TEXT;
  v_highlights JSONB := '[]'::JSONB;
  v_highlight_text TEXT := '';
  v_ad_label TEXT;
  v_title TEXT;
  v_msg TEXT;
BEGIN
  IF v_goal > 0 THEN
    v_deliv_pct := LEAST(100, ROUND((v_delivered::NUMERIC / v_goal::NUMERIC) * 100)::INTEGER);
  END IF;

  IF v_unique_raw > 0 THEN
    v_unique := CASE WHEN v_delivered > 0 THEN LEAST(v_delivered, v_unique_raw) ELSE v_unique_raw END;
    v_is_est := FALSE;
  ELSIF v_delivered > 0 THEN
    v_unique := GREATEST(1, CEIL(v_delivered::NUMERIC / v_freq_cap::NUMERIC)::INTEGER);
    v_is_est := TRUE;
  ELSE
    v_unique := 0;
    v_is_est := FALSE;
  END IF;

  IF v_unique > 0 THEN
    v_avg_views := ROUND(v_delivered::NUMERIC / v_unique::NUMERIC, 2);
  END IF;

  v_end_reason := COALESCE(
    NULLIF(LOWER(TRIM(COALESCE(p_end_reason, ''))), ''),
    CASE WHEN v_goal > 0 AND v_delivered >= v_goal THEN 'exhausted' ELSE 'expired' END
  );

  v_start_ts := COALESCE(
    NULLIF(p_ad->>'approved_at', '')::TIMESTAMPTZ,
    NULLIF(p_ad->>'created_at', '')::TIMESTAMPTZ,
    NOW()
  );
  v_end_ts := COALESCE(NULLIF(p_ad->>'completed_at', '')::TIMESTAMPTZ, NOW());
  v_elapsed_hours := GREATEST(0, EXTRACT(EPOCH FROM (v_end_ts - v_start_ts)) / 3600.0);
  v_elapsed_days := FLOOR(v_elapsed_hours / 24.0)::INTEGER;
  v_rem_hours := ROUND(v_elapsed_hours - (v_elapsed_days * 24.0))::INTEGER;
  IF v_rem_hours >= 24 THEN
    v_elapsed_days := v_elapsed_days + 1;
    v_rem_hours := 0;
  END IF;

  IF v_end_reason = 'exhausted' THEN
    IF v_elapsed_days > 0 THEN
      v_duration_label := 'Exhausted in ' || v_elapsed_days || 'd ' || v_rem_hours || 'h of ' || v_days || 'd';
    ELSE
      v_duration_label := 'Exhausted in ' || GREATEST(1, ROUND(v_elapsed_hours)::INTEGER) || 'h of ' || v_days || 'd';
    END IF;
  ELSE
    v_duration_label := 'Completed full ' || v_days || ' day' || CASE WHEN v_days = 1 THEN '' ELSE 's' END || ' window';
  END IF;

  v_total_actions := v_clicks_phone + v_clicks_wa + v_clicks_web + v_clicks_share
    + v_clicks_email + v_clicks_prod + v_clicks_ios + v_clicks_android
    + v_clicks_watch + v_clicks_read + v_poll_votes;

  IF v_delivered > 0 THEN
    v_ctr := ROUND((v_total_actions::NUMERIC / v_delivered::NUMERIC) * 100.0, 2);
  END IF;

  v_has_ctas := (
    COALESCE(NULLIF(TRIM(COALESCE(p_ad->>'action_phone', '')), ''), '') <> ''
    OR COALESCE(NULLIF(TRIM(COALESCE(p_ad->>'action_whatsapp', '')), ''), '') <> ''
    OR COALESCE(NULLIF(TRIM(COALESCE(p_ad->>'action_website', '')), ''), '') <> ''
    OR COALESCE(NULLIF(TRIM(COALESCE(p_ad->>'action_email', '')), ''), '') <> ''
    OR COALESCE(NULLIF(TRIM(COALESCE(p_ad->>'action_ios', '')), ''), '') <> ''
    OR COALESCE(NULLIF(TRIM(COALESCE(p_ad->>'action_android', '')), ''), '') <> ''
    OR COALESCE(NULLIF(TRIM(COALESCE(p_ad->>'action_watch_now', '')), ''), '') <> ''
    OR (COALESCE(NULLIF(TRIM(COALESCE(p_ad->>'product_cta_link', '')), ''), '') <> ''
        AND LOWER(TRIM(COALESCE(p_ad->>'product_cta_type', ''))) NOT IN ('', 'none'))
    OR (jsonb_typeof(p_ad->'poll_options') = 'array' AND jsonb_array_length(p_ad->'poll_options') >= 2)
    OR v_total_actions > 0
  );

  -- Build dynamic achieved-action highlights (only non-zero entries)
  IF v_clicks_wa > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'whatsapp', 'label', 'WhatsApp clicks', 'count', v_clicks_wa); END IF;
  IF v_clicks_web > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'website', 'label', 'Website clicks', 'count', v_clicks_web); END IF;
  IF v_clicks_prod > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'product_cta', 'label', 'Product CTA clicks', 'count', v_clicks_prod); END IF;
  IF v_clicks_phone > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'phone', 'label', 'Phone clicks', 'count', v_clicks_phone); END IF;
  IF v_clicks_email > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'email', 'label', 'Email clicks', 'count', v_clicks_email); END IF;
  IF v_clicks_ios > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'ios', 'label', 'iOS clicks', 'count', v_clicks_ios); END IF;
  IF v_clicks_android > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'android', 'label', 'Android clicks', 'count', v_clicks_android); END IF;
  IF v_clicks_watch > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'watch_now', 'label', 'Watch Now clicks', 'count', v_clicks_watch); END IF;
  IF v_clicks_read > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'read_more', 'label', 'Read More clicks', 'count', v_clicks_read); END IF;
  IF v_poll_votes > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'poll', 'label', 'Poll votes', 'count', v_poll_votes); END IF;
  IF v_clicks_share > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'share', 'label', 'Shares', 'count', v_clicks_share); END IF;
  IF v_bookmarks > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'bookmarks', 'label', 'Bookmarks', 'count', v_bookmarks); END IF;
  IF v_pins > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'pins', 'label', 'Pins', 'count', v_pins); END IF;
  IF v_pitches > 0 THEN v_highlights := v_highlights || jsonb_build_object('key', 'pitches', 'label', 'Pitch requests', 'count', v_pitches); END IF;

  SELECT COALESCE(string_agg((h->>'count') || ' ' || (h->>'label'), ', '), '')
  INTO v_highlight_text
  FROM jsonb_array_elements(v_highlights) AS h;

  -- Tier varies genuinely per advertiser based on delivery % AND real engagement rate
  IF v_deliv_pct >= 80 AND ((v_has_ctas AND (v_ctr >= 2.0 OR v_bookmarks + v_pitches >= 3)) OR (NOT v_has_ctas AND v_deliv_pct >= 90)) THEN
    v_tier := 'Outstanding';
    v_headline := 'Strong campaign result on your free ad credit';
    v_advice := 'Your ad resonated with unmonetized viewers. Launch a paid campaign or invite others to grow your reach to monetized users too.';
  ELSIF v_deliv_pct >= 65 AND (NOT v_has_ctas OR v_total_actions > 0 OR v_bookmarks > 0 OR v_pitches > 0) THEN
    v_tier := 'Strong';
    v_headline := 'Solid reach achieved during your ad credit window';
    v_advice := CASE
      WHEN v_has_ctas AND v_ctr < 1.0 THEN 'Good delivery — sharpen your headline or offer to turn more views into clicks next time.'
      ELSE 'Good performance. Consider broadening to monetized users with a standard campaign to scale conversions.'
    END;
  ELSIF v_deliv_pct >= 30 OR (v_delivered >= 25 AND (v_total_actions > 0 OR v_bookmarks > 0)) THEN
    v_tier := 'Moderate';
    v_headline := CASE
      WHEN v_has_ctas AND v_delivered >= 25 AND v_total_actions = 0 AND v_bookmarks = 0
        THEN 'Reached viewers, but few tapped your actions'
      ELSE 'Partial delivery completed before your ad credit ended'
    END;
    v_advice := CASE
      WHEN v_has_ctas AND v_delivered >= 25 AND v_total_actions = 0 AND v_bookmarks = 0
        THEN 'People saw your ad, but didn''t engage. Test a clearer call to action, sharper visual, or stronger offer next time.'
      ELSE 'Try broader city/state targeting or a slightly wider audience next time to consume 100% of your duration.'
    END;
  ELSE
    v_tier := 'Low';
    v_headline := 'Limited delivery achieved during your ad credit window';
    v_advice := 'Only ' || v_deliv_pct || '% of your free attentions were delivered before expiry. Broaden your location or audience targeting and refine your creative for stronger results next time.';
  END IF;

  v_ad_label := COALESCE(
    NULLIF(TRIM(COALESCE(p_ad->>'title', '')), ''),
    NULLIF(LEFT(TRIM(COALESCE(p_ad->>'ad_content', '')), 42), ''),
    'Your ad credit campaign'
  );

  v_title := 'Ad Credit Summary (' || v_tier || '): ' || v_deliv_pct || '% Delivered';
  v_msg := '"' || v_ad_label || '" has ended (' || v_duration_label || '). Results: '
    || v_delivered || ' / ' || v_goal || ' attentions delivered (' || v_deliv_pct || '%), '
    || CASE WHEN v_is_est THEN '~' ELSE '' END || v_unique || ' unique unmonetized '
    || CASE WHEN v_unique = 1 THEN 'person' ELSE 'people' END
    || CASE WHEN v_avg_views > 0 THEN ' (avg ' || v_avg_views || 'x/person)' ELSE '' END
    || CASE WHEN v_has_ctas OR v_total_actions > 0 THEN ', ' || v_total_actions || ' total actions (' || v_ctr || '% action rate)' ELSE '' END
    || CASE WHEN v_highlight_text <> '' THEN ' — ' || v_highlight_text ELSE '' END
    || CASE WHEN v_fraud > 0 THEN ' | ' || v_fraud || ' invalid attempts blocked' ELSE '' END
    || '. ' || v_headline || '. ' || v_advice
    || ' (Free non-withdrawable ad credit, ₦0 spent, unmonetized audience only, no rollover.)';

  RETURN jsonb_build_object(
    'attentionsGoal', v_goal,
    'attentionsDelivered', v_delivered,
    'deliveryPercent', v_deliv_pct,
    'uniquePeopleReached', v_unique,
    'isEstimatedUnique', v_is_est,
    'avgViewsPerPerson', v_avg_views,
    'frequencyCap', v_freq_cap,
    'campaignDays', v_days,
    'elapsedHours', ROUND(v_elapsed_hours, 1),
    'durationLabel', v_duration_label,
    'endReason', v_end_reason,
    'totalActions', v_total_actions,
    'ctrPercent', v_ctr,
    'bookmarkCount', v_bookmarks,
    'pinCount', v_pins,
    'pitchRequestCount', v_pitches,
    'pollVotes', v_poll_votes,
    'fraudBlocked', v_fraud,
    'actionHighlights', v_highlights,
    'performanceTier', v_tier,
    'headline', v_headline,
    'adviceMessage', v_advice,
    'notificationTitle', v_title,
    'notificationMessage', v_msg,
    'summaryMessage', v_msg
  );
END;
$$;

-- 7c. Safe JSONB -> typed array helpers for dynamic schema-safe inserts into public.adds
CREATE OR REPLACE FUNCTION public._ad_credit_jsonb_to_text_array(p_val JSONB)
RETURNS TEXT[]
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_out TEXT[];
  v_txt TEXT;
BEGIN
  IF p_val IS NULL OR jsonb_typeof(p_val) = 'null' THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(p_val) = 'array' THEN
    SELECT COALESCE(array_agg(TRIM(x)), ARRAY[]::TEXT[])
    INTO v_out
    FROM jsonb_array_elements_text(p_val) AS x
    WHERE TRIM(COALESCE(x, '')) <> '';
    RETURN COALESCE(v_out, ARRAY[]::TEXT[]);
  END IF;
  v_txt := TRIM(COALESCE(p_val #>> '{}', ''));
  IF v_txt = '' THEN
    RETURN NULL;
  END IF;
  IF LEFT(v_txt, 1) = '[' AND RIGHT(v_txt, 1) = ']' THEN
    BEGIN
      SELECT COALESCE(array_agg(TRIM(x)), ARRAY[]::TEXT[])
      INTO v_out
      FROM jsonb_array_elements_text(v_txt::JSONB) AS x
      WHERE TRIM(COALESCE(x, '')) <> '';
      RETURN COALESCE(v_out, ARRAY[]::TEXT[]);
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
  SELECT COALESCE(array_agg(TRIM(x)), ARRAY[]::TEXT[])
  INTO v_out
  FROM unnest(string_to_array(v_txt, ',')) AS x
  WHERE TRIM(COALESCE(x, '')) <> '';
  RETURN COALESCE(v_out, ARRAY[]::TEXT[]);
END;
$$;

CREATE OR REPLACE FUNCTION public._ad_credit_jsonb_to_int_array(p_val JSONB)
RETURNS INTEGER[]
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_out INTEGER[];
BEGIN
  IF p_val IS NULL OR jsonb_typeof(p_val) <> 'array' THEN
    RETURN NULL;
  END IF;
  SELECT array_agg(TRIM(x)::NUMERIC::INTEGER)
  INTO v_out
  FROM jsonb_array_elements_text(p_val) AS x
  WHERE TRIM(COALESCE(x, '')) ~ '^-?\d+(?:\.\d+)?$';
  RETURN v_out;
END;
$$;

-- 7d. Case-insensitive indexed @username -> email resolver (uses uq_users_lower_trim_username)
CREATE OR REPLACE FUNCTION public.resolve_user_emails_by_usernames(
  p_handles TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_emails TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF p_handles IS NULL OR COALESCE(array_length(p_handles, 1), 0) = 0 THEN
    RETURN jsonb_build_object('emails', '[]'::JSONB);
  END IF;

  SELECT COALESCE(array_agg(DISTINCT LOWER(TRIM(u.email))), ARRAY[]::TEXT[])
  INTO v_emails
  FROM public.users u
  WHERE LOWER(TRIM(u.username)) = ANY (
    SELECT DISTINCT LOWER(TRIM(h))
    FROM unnest(p_handles) AS h
    WHERE TRIM(COALESCE(h, '')) <> ''
    LIMIT 500
  )
  AND COALESCE(TRIM(u.email), '') <> '';

  RETURN jsonb_build_object('emails', to_jsonb(COALESCE(v_emails, ARRAY[]::TEXT[])));
END;
$$;

-- 8. O(1) Auto-grant for new sign-ups (safe to call on every auto_provision_user)
CREATE OR REPLACE FUNCTION public.grant_new_signup_ad_credit_if_enabled(
  p_user_email TEXT,
  p_referral_code TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_user_email, '')));
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_expires TIMESTAMPTZ := NULL;
  v_idem TEXT;
  v_credit public.user_ad_credits%ROWTYPE;
  v_notif JSONB;
  v_ref TEXT := NULLIF(TRIM(COALESCE(p_referral_code, '')), '');
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('granted', FALSE, 'reason', 'INVALID_EMAIL');
  END IF;

  SELECT * INTO v_cfg FROM public.ad_credit_settings WHERE id = 1;
  IF NOT FOUND OR NOT v_cfg.new_signup_enabled THEN
    RETURN jsonb_build_object('granted', FALSE, 'reason', 'DISABLED');
  END IF;

  v_idem := 'new_signup:' || v_email;
  IF v_cfg.new_signup_expires_in_days IS NOT NULL AND v_cfg.new_signup_expires_in_days > 0 THEN
    v_expires := NOW() + make_interval(days => v_cfg.new_signup_expires_in_days);
  END IF;

  INSERT INTO public.user_ad_credits (
    user_email, source, total_attentions, remaining_attentions,
    frequency_cap, campaign_days, status, expires_at, reset_epoch,
    issued_by, idempotency_key
  ) VALUES (
    v_email, 'new_signup', v_cfg.new_signup_total_attentions, v_cfg.new_signup_total_attentions,
    v_cfg.new_signup_frequency_cap, v_cfg.new_signup_campaign_days, 'available', v_expires, v_cfg.global_reset_epoch,
    'system:new_signup', v_idem
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING * INTO v_credit;

  IF v_credit.id IS NULL THEN
    RETURN jsonb_build_object('granted', FALSE, 'reason', 'ALREADY_GRANTED');
  END IF;

  IF v_ref IS NULL THEN
    SELECT referral_code INTO v_ref FROM public.users WHERE email = v_email LIMIT 1;
  END IF;

  v_notif := public._build_ad_credit_notification(
    v_credit.total_attentions, v_credit.frequency_cap, v_credit.campaign_days,
    TRUE, v_ref, v_expires
  );

  INSERT INTO public.notifications (user_email, title, message)
  VALUES (v_email, v_notif->>'title', v_notif->>'message');

  RETURN jsonb_build_object('granted', TRUE, 'credit', to_jsonb(v_credit));
END;
$$;

-- 9. O(1) Direct single-user issuance (kept for backwards compatibility)
CREATE OR REPLACE FUNCTION public.issue_specific_user_ad_credit_atomic(
  p_user_email TEXT,
  p_total_attentions INTEGER,
  p_frequency_cap INTEGER,
  p_campaign_days INTEGER,
  p_issued_by TEXT,
  p_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_user_email, '')));
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_credit public.user_ad_credits%ROWTYPE;
  v_ref TEXT := NULL;
  v_notif JSONB;
  v_exists BOOLEAN := FALSE;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_EMAIL', 'error', 'Invalid user email.');
  END IF;
  IF p_total_attentions < 100 OR p_total_attentions > 5000000
     OR p_frequency_cap < 1 OR p_frequency_cap > 100
     OR p_campaign_days < 1 OR p_campaign_days > 90 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_PARAMS', 'error', 'Invalid credit parameters.');
  END IF;

  SELECT TRUE, referral_code INTO v_exists, v_ref
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  IF NOT COALESCE(v_exists, FALSE) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'USER_NOT_FOUND', 'error', 'User not found.');
  END IF;

  SELECT * INTO v_cfg FROM public.ad_credit_settings WHERE id = 1;

  INSERT INTO public.user_ad_credits (
    user_email, source, total_attentions, remaining_attentions,
    frequency_cap, campaign_days, status, expires_at, reset_epoch,
    issued_by, idempotency_key
  ) VALUES (
    v_email, 'admin_direct', p_total_attentions, p_total_attentions,
    p_frequency_cap, p_campaign_days, 'available', p_expires_at, COALESCE(v_cfg.global_reset_epoch, 0),
    LOWER(TRIM(COALESCE(p_issued_by, 'admin'))),
    NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '')
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING * INTO v_credit;

  IF v_credit.id IS NULL THEN
    RETURN jsonb_build_object('success', TRUE, 'deduplicated', TRUE);
  END IF;

  v_notif := public._build_ad_credit_notification(
    v_credit.total_attentions, v_credit.frequency_cap, v_credit.campaign_days,
    FALSE, v_ref, p_expires_at
  );

  INSERT INTO public.notifications (user_email, title, message)
  VALUES (v_email, v_notif->>'title', v_notif->>'message');

  RETURN jsonb_build_object('success', TRUE, 'credit', to_jsonb(v_credit));
END;
$$;

-- 9b. Set-based bulk issuance for "specific people" (1 roundtrip for up to 500 emails)
CREATE OR REPLACE FUNCTION public.issue_specific_user_ad_credits_bulk_atomic(
  p_user_emails TEXT[],
  p_total_attentions INTEGER,
  p_frequency_cap INTEGER,
  p_campaign_days INTEGER,
  p_issued_by TEXT,
  p_batch_id TEXT,
  p_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_epoch BIGINT := 0;
  v_admin TEXT := LOWER(TRIM(COALESCE(p_issued_by, 'admin')));
  v_batch TEXT := NULLIF(TRIM(COALESCE(p_batch_id, '')), '');
  v_input_count INTEGER := COALESCE(array_length(p_user_emails, 1), 0);
  v_issued_count INTEGER := 0;
  v_matched_count INTEGER := 0;
  v_issued_emails TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF v_input_count = 0 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'EMPTY_RECIPIENTS', 'error', 'No valid user emails provided.');
  END IF;
  IF v_input_count > 500 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'BATCH_TOO_LARGE', 'error', 'Maximum 500 specific recipients per batch.');
  END IF;
  IF p_total_attentions < 100 OR p_total_attentions > 5000000
     OR p_frequency_cap < 1 OR p_frequency_cap > 100
     OR p_campaign_days < 1 OR p_campaign_days > 90 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_PARAMS', 'error', 'Invalid credit parameters.');
  END IF;
  IF v_batch IS NULL THEN
    v_batch := gen_random_uuid()::TEXT;
  END IF;

  SELECT * INTO v_cfg FROM public.ad_credit_settings WHERE id = 1;
  v_epoch := COALESCE(v_cfg.global_reset_epoch, 0);

  WITH clean_emails AS (
    SELECT DISTINCT LOWER(TRIM(e)) AS email
    FROM unnest(p_user_emails) AS e
    WHERE COALESCE(TRIM(e), '') <> ''
    LIMIT 500
  ),
  matched_users AS (
    SELECT u.email, u.referral_code
    FROM public.users u
    JOIN clean_emails c ON c.email = u.email
  ),
  inserted_credits AS (
    INSERT INTO public.user_ad_credits (
      user_email, source, total_attentions, remaining_attentions,
      frequency_cap, campaign_days, status, expires_at, reset_epoch,
      issued_by, idempotency_key
    )
    SELECT
      m.email, 'admin_direct', p_total_attentions, p_total_attentions,
      p_frequency_cap, p_campaign_days, 'available', p_expires_at, v_epoch,
      v_admin, 'admin_direct:' || v_batch || ':' || m.email
    FROM matched_users m
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING user_email
  ),
  inserted_notifs AS (
    INSERT INTO public.notifications (user_email, title, message)
    SELECT
      ic.user_email,
      (public._build_ad_credit_notification(
        p_total_attentions, p_frequency_cap, p_campaign_days,
        FALSE, m.referral_code, p_expires_at
      ))->>'title',
      (public._build_ad_credit_notification(
        p_total_attentions, p_frequency_cap, p_campaign_days,
        FALSE, m.referral_code, p_expires_at
      ))->>'message'
    FROM inserted_credits ic
    JOIN matched_users m ON m.email = ic.user_email
    RETURNING user_email
  )
  SELECT
    (SELECT COUNT(*)::INTEGER FROM matched_users),
    COUNT(*)::INTEGER,
    COALESCE(array_agg(user_email), ARRAY[]::TEXT[])
  INTO v_matched_count, v_issued_count, v_issued_emails
  FROM inserted_credits;

  RETURN jsonb_build_object(
    'success', TRUE,
    'issuedCount', v_issued_count,
    'skippedCount', GREATEST(0, v_input_count - v_issued_count),
    'matchedCount', v_matched_count,
    'issuedEmails', to_jsonb(v_issued_emails)
  );
END;
$$;

-- 10. O(1) Global Reset (1-row epoch bump + expire prior broadcast announcements; live ads finish)
CREATE OR REPLACE FUNCTION public.reset_all_ad_credits_atomic(
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_ann_ids TEXT[];
BEGIN
  UPDATE public.ad_credit_settings
  SET
    global_reset_epoch = global_reset_epoch + 1,
    global_reset_at = NOW(),
    updated_by = LOWER(TRIM(COALESCE(p_admin_email, 'admin'))),
    updated_at = NOW()
  WHERE id = 1
  RETURNING * INTO v_cfg;

  -- Mark active programs from prior epochs inactive and collect their broadcast announcement IDs
  WITH deactivated AS (
    UPDATE public.ad_credit_programs
    SET is_active = FALSE
    WHERE is_active = TRUE AND reset_epoch < v_cfg.global_reset_epoch
    RETURNING announcement_id
  )
  SELECT COALESCE(array_agg(announcement_id::TEXT), ARRAY[]::TEXT[])
  INTO v_ann_ids
  FROM deactivated
  WHERE announcement_id IS NOT NULL;

  IF COALESCE(array_length(v_ann_ids, 1), 0) > 0 AND to_regclass('public.global_announcements') IS NOT NULL THEN
    DELETE FROM public.global_announcements WHERE id::TEXT = ANY(v_ann_ids);
  END IF;

  RETURN jsonb_build_object(
    'success', TRUE,
    'global_reset_epoch', v_cfg.global_reset_epoch,
    'global_reset_at', v_cfg.global_reset_at,
    'cleared_announcements', COALESCE(array_length(v_ann_ids, 1), 0)
  );
END;
$$;

-- 11. O(1) Single-row category/all program issuance + single-row global_announcements
CREATE OR REPLACE FUNCTION public.create_ad_credit_program_atomic(
  p_target_type TEXT,
  p_filter_params JSONB,
  p_total_attentions INTEGER,
  p_frequency_cap INTEGER,
  p_campaign_days INTEGER,
  p_expires_at TIMESTAMPTZ,
  p_note TEXT,
  p_issued_by TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_target TEXT := LOWER(TRIM(COALESCE(p_target_type, '')));
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_prog public.ad_credit_programs%ROWTYPE;
  v_ann_target TEXT := 'all';
  v_notif JSONB;
  v_ann_id TEXT := NULL;
BEGIN
  IF p_total_attentions < 100 OR p_total_attentions > 5000000
     OR p_frequency_cap < 1 OR p_frequency_cap > 100
     OR p_campaign_days < 1 OR p_campaign_days > 90 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_PARAMS', 'error', 'Invalid credit parameters.');
  END IF;

  SELECT * INTO v_cfg FROM public.ad_credit_settings WHERE id = 1;

  IF v_target = 'monetized_users' THEN
    v_ann_target := 'monetized';
  ELSIF v_target = 'unmonetized_users' THEN
    v_ann_target := 'unmonetized';
  ELSE
    v_ann_target := 'all';
  END IF;

  v_notif := public._build_ad_credit_notification(
    p_total_attentions, p_frequency_cap, p_campaign_days,
    FALSE, NULL, p_expires_at
  );

  -- Write 1 broadcast row for broad segments; eligible accounts see & materialize their credit on demand.
  IF v_target IN ('all_users', 'monetized_users', 'unmonetized_users') THEN
    INSERT INTO public.global_announcements (title, message, target)
    VALUES (v_notif->>'title', v_notif->>'message', v_ann_target)
    RETURNING id::TEXT INTO v_ann_id;
  END IF;

  INSERT INTO public.ad_credit_programs (
    target_type, filter_params, total_attentions, frequency_cap,
    campaign_days, expires_at, reset_epoch, is_active, note, issued_by, announcement_id
  ) VALUES (
    v_target, COALESCE(p_filter_params, '{}'::JSONB), p_total_attentions, p_frequency_cap,
    p_campaign_days, p_expires_at, COALESCE(v_cfg.global_reset_epoch, 0), TRUE,
    NULLIF(TRIM(COALESCE(p_note, '')), ''),
    LOWER(TRIM(COALESCE(p_issued_by, 'admin'))),
    v_ann_id
  )
  RETURNING * INTO v_prog;

  RETURN jsonb_build_object('success', TRUE, 'program', to_jsonb(v_prog), 'announcementId', v_ann_id);
END;
$$;

-- 12. O(1) Fetch active user credit OR lazily claim latest eligible active program
CREATE OR REPLACE FUNCTION public.get_active_user_ad_credit_atomic(
  p_user_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_user_email, '')));
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_credit public.user_ad_credits%ROWTYPE;
  v_user RECORD;
  v_prog public.ad_credit_programs%ROWTYPE;
  v_eligible BOOLEAN;
  v_days INTEGER;
  v_cat TEXT;
  v_min_spend NUMERIC;
  v_min_refs INTEGER;
  v_country TEXT;
  v_state TEXT;
  v_paid_count INTEGER;
  v_total_ads INTEGER;
  v_paid_spend NUMERIC;
  v_last_paid_at TIMESTAMPTZ;
  v_has_cat BOOLEAN;
  v_is_mon BOOLEAN;
  v_has_eng BOOLEAN;
  v_notif JSONB;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('credit', NULL, 'resetEpoch', 0);
  END IF;

  SELECT * INTO v_cfg FROM public.ad_credit_settings WHERE id = 1;

  -- Fast path: existing available credit from current reset epoch and unexpired
  SELECT * INTO v_credit
  FROM public.user_ad_credits
  WHERE user_email = v_email
    AND status = 'available'
    AND reset_epoch >= COALESCE(v_cfg.global_reset_epoch, 0)
    AND (expires_at IS NULL OR expires_at > NOW())
  ORDER BY created_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object('credit', to_jsonb(v_credit), 'resetEpoch', COALESCE(v_cfg.global_reset_epoch, 0));
  END IF;

  -- Lazy O(1) check against active programs since global_reset_epoch
  SELECT
    id, email, monetized, monetization_clicks, created_at, last_active_at,
    has_updated_profile, country, state, is_affiliate, is_agent,
    agent_invites_count, referral_code
  INTO v_user
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('credit', NULL, 'resetEpoch', COALESCE(v_cfg.global_reset_epoch, 0));
  END IF;

  v_is_mon := public._ad_credit_is_monetized(v_user.monetized::TEXT, v_user.monetization_clicks);

  -- Pre-filter geo_cohort / monetized / unmonetized programs in SQL so >10 country cohorts never starve other segments
  FOR v_prog IN
    SELECT p.*
    FROM public.ad_credit_programs p
    WHERE p.is_active = TRUE
      AND p.reset_epoch = COALESCE(v_cfg.global_reset_epoch, 0)
      AND (p.expires_at IS NULL OR p.expires_at > NOW())
      AND v_user.created_at <= p.created_at + INTERVAL '1 minute'
      AND (p.target_type <> 'monetized_users' OR v_is_mon = TRUE)
      AND (p.target_type <> 'unmonetized_users' OR v_is_mon = FALSE)
      AND (
        p.target_type <> 'geo_cohort'
        OR (
          LOWER(TRIM(COALESCE(p.filter_params->>'country', ''))) = LOWER(TRIM(COALESCE(v_user.country, '')))
          AND (
            COALESCE(NULLIF(TRIM(COALESCE(p.filter_params->>'state', '')), ''), '') = ''
            OR LOWER(TRIM(COALESCE(p.filter_params->>'state', ''))) = LOWER(TRIM(COALESCE(v_user.state, '')))
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.user_ad_credits c
        WHERE c.user_email = v_email AND c.program_id = p.id
      )
    ORDER BY p.created_at DESC
    LIMIT 50
  LOOP
    v_eligible := FALSE;
    v_days := GREATEST(1, LEAST(3650, COALESCE((v_prog.filter_params->>'daysWindow')::INTEGER, 30)));
    v_cat := LOWER(TRIM(COALESCE(v_prog.filter_params->>'adCategory', '')));
    v_min_spend := GREATEST(0, COALESCE((v_prog.filter_params->>'minSpendNgn')::NUMERIC, 10000));
    v_min_refs := GREATEST(1, COALESCE((v_prog.filter_params->>'minReferrals')::INTEGER, 1));
    v_country := LOWER(TRIM(COALESCE(v_prog.filter_params->>'country', '')));
    v_state := LOWER(TRIM(COALESCE(v_prog.filter_params->>'state', '')));

    CASE v_prog.target_type
      WHEN 'all_users' THEN
        v_eligible := TRUE;
      WHEN 'monetized_users' THEN
        v_eligible := v_is_mon;
      WHEN 'unmonetized_users' THEN
        v_eligible := NOT v_is_mon;
      WHEN 'frequent_advertisers' THEN
        -- UNION deduplicates ids mirrored across both completed_ads and legacy addscompleted
        SELECT COUNT(*)::INTEGER INTO v_paid_count FROM (
          SELECT id FROM public.addsactive
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          UNION
          SELECT id FROM public.completed_ads
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          UNION
          SELECT id FROM public.addscompleted
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
        ) t;
        v_eligible := COALESCE(v_paid_count, 0) > 5;
      WHEN 'advertised_past_x_days' THEN
        SELECT EXISTS (
          SELECT 1 FROM public.addsactive
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE
            AND created_at >= NOW() - make_interval(days => v_days)
          UNION ALL
          SELECT 1 FROM public.completed_ads
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE
            AND created_at >= NOW() - make_interval(days => v_days)
          UNION ALL
          SELECT 1 FROM public.addscompleted
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE
            AND created_at >= NOW() - make_interval(days => v_days)
          UNION ALL
          SELECT 1 FROM public.adds
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE
            AND created_at >= NOW() - make_interval(days => v_days)
        ) INTO v_eligible;
      WHEN 'ad_category' THEN
        IF v_cat <> '' THEN
          SELECT EXISTS (
            SELECT 1 FROM public.addsactive WHERE user_email = v_email AND LOWER(COALESCE(ad_type, '')) = v_cat
            UNION ALL
            SELECT 1 FROM public.completed_ads WHERE user_email = v_email AND LOWER(COALESCE(ad_type, '')) = v_cat
            UNION ALL
            SELECT 1 FROM public.addscompleted WHERE user_email = v_email AND LOWER(COALESCE(ad_type, '')) = v_cat
            UNION ALL
            SELECT 1 FROM public.adds WHERE user_email = v_email AND LOWER(COALESCE(ad_type, '')) = v_cat
          ) INTO v_has_cat;
          v_eligible := COALESCE(v_has_cat, FALSE);
        END IF;
      WHEN 'first_time_advertisers' THEN
        SELECT COUNT(*)::INTEGER INTO v_total_ads FROM (
          SELECT id FROM public.adds WHERE user_email = v_email
          UNION
          SELECT id FROM public.addsactive WHERE user_email = v_email
          UNION
          SELECT id FROM public.completed_ads WHERE user_email = v_email
          UNION
          SELECT id FROM public.addscompleted WHERE user_email = v_email
        ) t;
        v_eligible := COALESCE(v_total_ads, 0) = 0;
      WHEN 'dormant_advertisers' THEN
        SELECT MAX(created_at) INTO v_last_paid_at FROM (
          SELECT created_at FROM public.addsactive
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          UNION ALL
          SELECT created_at FROM public.completed_ads
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          UNION ALL
          SELECT created_at FROM public.addscompleted
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
        ) t;
        v_eligible := v_last_paid_at IS NOT NULL AND v_last_paid_at < NOW() - make_interval(days => v_days);
      WHEN 'high_spend_advertisers' THEN
        SELECT COALESCE(SUM(total_cost), 0) INTO v_paid_spend FROM (
          SELECT id, MAX(COALESCE(total_cost, 0)) AS total_cost FROM (
            SELECT id, total_cost FROM public.addsactive
            WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
            UNION ALL
            SELECT id, total_cost FROM public.completed_ads
            WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
            UNION ALL
            SELECT id, total_cost FROM public.addscompleted
            WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          ) raw_s
          GROUP BY id
        ) dedup_s;
        v_eligible := COALESCE(v_paid_spend, 0) >= v_min_spend;
      WHEN 'completed_profile' THEN
        v_eligible := COALESCE(v_user.has_updated_profile, FALSE) = TRUE
          AND UPPER(TRIM(COALESCE(v_user.country, ''))) NOT IN ('', 'PLACEHOLDER');
      WHEN 'active_affiliates_agents' THEN
        v_eligible := COALESCE(v_user.is_affiliate, FALSE) = TRUE
          OR COALESCE(v_user.is_agent, FALSE) = TRUE
          OR COALESCE(v_user.agent_invites_count, 0) >= v_min_refs;
      WHEN 'geo_cohort' THEN
        v_eligible := v_country <> ''
          AND LOWER(TRIM(COALESCE(v_user.country, ''))) = v_country
          AND (v_state = '' OR LOWER(TRIM(COALESCE(v_user.state, ''))) = v_state);
      WHEN 'returning_inactive' THEN
        v_eligible := v_user.last_active_at IS NOT NULL
          AND v_user.last_active_at < NOW() - make_interval(days => v_days);
      WHEN 'high_engagement_earners' THEN
        SELECT EXISTS (
          SELECT 1 FROM public.ad_bookmarks WHERE user_email = v_email
          UNION ALL
          SELECT 1 FROM public.ad_poll_votes WHERE user_email = v_email
        ) INTO v_has_eng;
        v_eligible := COALESCE(v_has_eng, FALSE);
      ELSE
        v_eligible := FALSE;
    END CASE;

    IF v_eligible THEN
      INSERT INTO public.user_ad_credits (
        user_email, program_id, source, total_attentions, remaining_attentions,
        frequency_cap, campaign_days, status, expires_at, reset_epoch,
        issued_by, idempotency_key
      ) VALUES (
        v_email, v_prog.id, 'program_claim', v_prog.total_attentions, v_prog.total_attentions,
        v_prog.frequency_cap, v_prog.campaign_days, 'available', v_prog.expires_at, v_prog.reset_epoch,
        v_prog.issued_by, 'prog:' || v_prog.id::TEXT || ':' || v_email
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING * INTO v_credit;

      IF v_credit.id IS NOT NULL THEN
        IF v_prog.announcement_id IS NULL THEN
          v_notif := public._build_ad_credit_notification(
            v_credit.total_attentions, v_credit.frequency_cap, v_credit.campaign_days,
            FALSE, v_user.referral_code, v_prog.expires_at
          );
          INSERT INTO public.notifications (user_email, title, message)
          VALUES (v_email, v_notif->>'title', v_notif->>'message');
        END IF;
        RETURN jsonb_build_object('credit', to_jsonb(v_credit), 'resetEpoch', COALESCE(v_cfg.global_reset_epoch, 0));
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('credit', NULL, 'resetEpoch', COALESCE(v_cfg.global_reset_epoch, 0));
END;
$$;

-- 13. Atomic one-time, single-ad redemption (dedicated redeem_idempotency_key for safe retries)
CREATE OR REPLACE FUNCTION public.redeem_ad_credit_for_ad_atomic(
  p_user_email TEXT,
  p_credit_id UUID,
  p_ad_id UUID,
  p_ad_row JSONB,
  p_idempotency_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_user_email, '')));
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_credit public.user_ad_credits%ROWTYPE;
  v_ad_id UUID := COALESCE(p_ad_id, gen_random_uuid());
  v_redeem_key TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
  v_now TIMESTAMPTZ := NOW();
  v_payload JSONB;
  v_col RECORD;
  v_cols TEXT := '';
  v_vals TEXT := '';
  v_expr TEXT;
BEGIN
  IF v_email = '' OR p_credit_id IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_INPUT', 'error', 'Invalid credit redemption request.');
  END IF;

  SELECT * INTO v_cfg FROM public.ad_credit_settings WHERE id = 1;

  SELECT * INTO v_credit
  FROM public.user_ad_credits
  WHERE id = p_credit_id AND user_email = v_email
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'CREDIT_NOT_FOUND', 'error', 'Ad credit not found.');
  END IF;

  IF v_credit.status = 'consumed' AND v_credit.consumed_ad_id IS NOT NULL THEN
    IF v_redeem_key IS NOT NULL AND v_credit.redeem_idempotency_key = v_redeem_key THEN
      RETURN jsonb_build_object(
        'success', TRUE,
        'deduplicated', TRUE,
        'adId', v_credit.consumed_ad_id,
        'creditId', v_credit.id,
        'totalAttentions', v_credit.total_attentions,
        'frequencyCap', v_credit.frequency_cap,
        'campaignDays', v_credit.campaign_days
      );
    END IF;
    RETURN jsonb_build_object('success', FALSE, 'code', 'CREDIT_ALREADY_USED', 'error', 'This ad credit has already been used.');
  END IF;

  IF v_credit.status <> 'available' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'CREDIT_UNAVAILABLE', 'error', 'This ad credit is no longer available.');
  END IF;

  IF v_credit.reset_epoch < COALESCE(v_cfg.global_reset_epoch, 0) THEN
    UPDATE public.user_ad_credits SET status = 'reset', updated_at = v_now WHERE id = v_credit.id;
    RETURN jsonb_build_object('success', FALSE, 'code', 'CREDIT_RESET', 'error', 'This ad credit was reset by an administrator.');
  END IF;

  IF v_credit.expires_at IS NOT NULL AND v_credit.expires_at <= v_now THEN
    UPDATE public.user_ad_credits SET status = 'expired', updated_at = v_now WHERE id = v_credit.id;
    RETURN jsonb_build_object('success', FALSE, 'code', 'CREDIT_EXPIRED', 'error', 'This ad credit has expired.');
  END IF;

  -- Build authoritative server-locked row payload (impressions, frequency_cap, campaign_days, cost=0, unmonetized_only)
  v_payload := COALESCE(p_ad_row, '{}'::JSONB) || jsonb_build_object(
    'id', v_ad_id::TEXT,
    'user_email', v_email,
    'ad_type', COALESCE(NULLIF(LOWER(TRIM(COALESCE(p_ad_row->>'ad_type', ''))), ''), 'individual'),
    'impressions', v_credit.total_attentions,
    'user_frequency_cap', v_credit.frequency_cap,
    'campaign_days', v_credit.campaign_days,
    'cost_per_impression', 0,
    'total_cost', 0,
    'is_bidded', FALSE,
    'bid_price', 0,
    'is_paused', FALSE,
    'is_admin_post', FALSE,
    'payment_status', 'paid',
    'is_rollover', FALSE,
    'broadening_stage', 0,
    'allow_smart_broadening', FALSE,
    'allow_new_signups', FALSE,
    'admin_statement', 'Status: Pending review',
    'status', 'pending_review',
    'poll_total_votes', 0,
    'is_ad_credit_campaign', TRUE,
    'unmonetized_only', TRUE,
    'ad_credit_id', v_credit.id::TEXT,
    'unique_viewers', 0,
    'created_at', v_now::TEXT
  );

  -- Dynamically cast each column to the actual public.adds schema type (TEXT, TEXT[], INT[], JSONB, etc.)
  -- and safely skip optional columns absent on legacy schemas (e.g. title).
  FOR v_col IN
    SELECT column_name, data_type, udt_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'adds'
      AND COALESCE(is_generated, 'NEVER') = 'NEVER'
      AND column_name = ANY (ARRAY[
        'id', 'user_email', 'title', 'ad_content', 'ad_type', 'ad_media', 'ad_media_type', 'hls_url',
        'impressions', 'user_frequency_cap', 'campaign_days',
        'cost_per_impression', 'total_cost', 'is_bidded', 'bid_price',
        'targeting_all', 'country', 'state', 'province', 'gender', 'age_range', 'employment_status',
        'industry', 'interest', 'lifestyle', 'behavior', 'personality',
        'display_mutual_button', 'mutual_targets', 'allow_bookmark',
        'product_name', 'product_price', 'product_cta_type', 'product_cta_link',
        'action_phone', 'action_whatsapp', 'action_email', 'action_website',
        'action_ios', 'action_android', 'action_watch_now', 'ad_action_buttons',
        'poll_question', 'poll_options', 'poll_vote_counts', 'poll_total_votes',
        'is_ai_content', 'is_paused', 'is_admin_post', 'payment_status',
        'is_rollover', 'broadening_stage', 'allow_smart_broadening', 'allow_new_signups',
        'admin_statement', 'status',
        'is_ad_credit_campaign', 'unmonetized_only', 'ad_credit_id', 'unique_viewers', 'created_at'
      ])
    ORDER BY ordinal_position
  LOOP
    v_expr := NULL;
    IF v_col.udt_name IN ('uuid') THEN
      v_expr := format('NULLIF(TRIM(COALESCE(j->>%L, '''')), '''')::UUID', v_col.column_name);
    ELSIF v_col.data_type IN ('boolean') THEN
      v_expr := format(
        'CASE WHEN jsonb_typeof(j->%L) = ''boolean'' THEN (j->>%L)::BOOLEAN WHEN LOWER(TRIM(COALESCE(j->>%L, ''''))) IN (''true'',''1'',''yes'',''t'') THEN TRUE WHEN %L = ''allow_bookmark'' THEN TRUE ELSE FALSE END',
        v_col.column_name, v_col.column_name, v_col.column_name, v_col.column_name
      );
    ELSIF v_col.data_type IN ('integer', 'smallint', 'bigint') THEN
      v_expr := format(
        'CASE WHEN TRIM(COALESCE(j->>%L, '''')) ~ ''^-?\d+(?:\.\d+)?$'' THEN (TRIM(j->>%L)::NUMERIC)::%s ELSE %s END',
        v_col.column_name,
        v_col.column_name,
        v_col.data_type,
        CASE WHEN v_col.column_name IN ('impressions','user_frequency_cap','campaign_days','poll_total_votes','broadening_stage','unique_viewers') THEN '0' ELSE 'NULL' END
      );
    ELSIF v_col.data_type IN ('numeric', 'double precision', 'real') THEN
      v_expr := format(
        'CASE WHEN REPLACE(TRIM(COALESCE(j->>%L, '''')), '','', '''') ~ ''^-?\d+(?:\.\d+)?$'' THEN REPLACE(TRIM(j->>%L), '','', '''')::%s ELSE %s END',
        v_col.column_name,
        v_col.column_name,
        v_col.data_type,
        CASE WHEN v_col.column_name IN ('cost_per_impression','total_cost','bid_price') THEN '0' ELSE 'NULL' END
      );
    ELSIF v_col.data_type IN ('timestamp with time zone', 'timestamp without time zone') THEN
      v_expr := format('NULLIF(TRIM(COALESCE(j->>%L, '''')), '''')::%s', v_col.column_name, v_col.data_type);
    ELSIF v_col.data_type IN ('jsonb', 'json') THEN
      v_expr := format(
        'CASE WHEN j->%L IS NULL OR jsonb_typeof(j->%L) = ''null'' THEN %s ELSE (j->%L)::%s END',
        v_col.column_name,
        v_col.column_name,
        CASE WHEN v_col.column_name IN ('poll_options','poll_vote_counts','mutual_targets','ad_media') THEN '''[]''::' || v_col.data_type ELSE 'NULL::' || v_col.data_type END,
        v_col.column_name,
        v_col.data_type
      );
    ELSIF v_col.udt_name IN ('_int4', '_int2', '_int8') THEN
      v_expr := format('public._ad_credit_jsonb_to_int_array(j->%L)', v_col.column_name);
    ELSIF v_col.data_type = 'ARRAY' THEN
      v_expr := format('COALESCE(public._ad_credit_jsonb_to_text_array(j->%L), %s)',
        v_col.column_name,
        CASE WHEN v_col.column_name = 'mutual_targets' THEN '''{}''::TEXT[]' ELSE 'NULL::TEXT[]' END
      );
    ELSE
      -- TEXT / VARCHAR columns (including ad_media, employment_status, ad_content, title, etc.)
      IF v_col.column_name = 'ad_media' THEN
        v_expr := 'CASE WHEN j->''ad_media'' IS NULL OR jsonb_typeof(j->''ad_media'') = ''null'' THEN NULL WHEN jsonb_typeof(j->''ad_media'') = ''array'' THEN CASE WHEN jsonb_array_length(j->''ad_media'') = 0 THEN NULL WHEN jsonb_array_length(j->''ad_media'') = 1 THEN NULLIF(TRIM(j->''ad_media''->>0), '''') ELSE (j->''ad_media'')::TEXT END ELSE NULLIF(TRIM(j->>''ad_media''), '''') END';
      ELSIF v_col.column_name = 'employment_status' THEN
        v_expr := 'CASE WHEN j->''employment_status'' IS NULL OR jsonb_typeof(j->''employment_status'') = ''null'' THEN NULL WHEN jsonb_typeof(j->''employment_status'') = ''array'' THEN NULLIF(array_to_string(public._ad_credit_jsonb_to_text_array(j->''employment_status''), '', ''), '''') ELSE NULLIF(TRIM(j->>''employment_status''), '''') END';
      ELSIF v_col.column_name = 'ad_content' THEN
        v_expr := 'COALESCE(j->>''ad_content'', '''')';
      ELSE
        v_expr := format('NULLIF(TRIM(COALESCE(j->>%L, '''')), '''')', v_col.column_name);
      END IF;
    END IF;

    v_cols := CASE WHEN v_cols = '' THEN quote_ident(v_col.column_name) ELSE v_cols || ', ' || quote_ident(v_col.column_name) END;
    v_vals := CASE WHEN v_vals = '' THEN v_expr ELSE v_vals || ', ' || v_expr END;
  END LOOP;

  EXECUTE format(
    'INSERT INTO public.adds (%s) SELECT %s FROM (SELECT $1::JSONB AS j) AS _src',
    v_cols,
    v_vals
  ) USING v_payload;

  UPDATE public.user_ad_credits
  SET
    status = 'consumed',
    remaining_attentions = 0,
    consumed_ad_id = v_ad_id,
    consumed_at = v_now,
    redeem_idempotency_key = v_redeem_key,
    updated_at = v_now
  WHERE id = v_credit.id;

  RETURN jsonb_build_object(
    'success', TRUE,
    'adId', v_ad_id,
    'creditId', v_credit.id,
    'totalAttentions', v_credit.total_attentions,
    'frequencyCap', v_credit.frequency_cap,
    'campaignDays', v_credit.campaign_days
  );
END;
$$;

-- 14. Internal helper: idempotently finalize & notify advertiser with achievement summary
CREATE OR REPLACE FUNCTION public._finalize_ad_credit_summary_if_needed(
  p_ad_id UUID,
  p_end_reason TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_ad RECORD;
  v_imp_delta INTEGER := 0;
  v_uniq_delta INTEGER := 0;
  v_summary JSONB;
  v_now TIMESTAMPTZ := NOW();
  v_owner TEXT;
BEGIN
  IF p_ad_id IS NULL THEN
    RETURN jsonb_build_object('finalized', FALSE);
  END IF;

  -- Canonical lock order: lock addsactive row BEFORE draining shards
  SELECT * INTO v_ad
  FROM public.addsactive
  WHERE id = p_ad_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('finalized', FALSE, 'reason', 'NOT_FOUND');
  END IF;

  IF NOT (COALESCE(v_ad.is_ad_credit_campaign, FALSE) OR COALESCE(v_ad.unmonetized_only, FALSE)) THEN
    RETURN jsonb_build_object('finalized', FALSE, 'reason', 'NOT_CREDIT_AD');
  END IF;

  IF v_ad.summary_notified_at IS NOT NULL THEN
    RETURN jsonb_build_object('finalized', FALSE, 'reason', 'ALREADY_NOTIFIED');
  END IF;

  -- Drain remaining shards so summary numbers are exact
  PERFORM 1
  FROM public.ad_credit_impression_shards s
  WHERE s.ad_id = p_ad_id
  ORDER BY s.shard_id ASC
  FOR UPDATE;

  WITH drained AS (
    DELETE FROM public.ad_credit_impression_shards
    WHERE ad_id = p_ad_id
    RETURNING impression_delta, unique_viewer_delta
  )
  SELECT
    COALESCE(SUM(impression_delta), 0)::INTEGER,
    COALESCE(SUM(unique_viewer_delta), 0)::INTEGER
  INTO v_imp_delta, v_uniq_delta
  FROM drained;

  IF v_imp_delta > 0 OR v_uniq_delta > 0 THEN
    UPDATE public.addsactive
    SET
      impression_count = CASE
        WHEN COALESCE(impressions, 0) > 0 THEN LEAST(impressions, COALESCE(impression_count, 0) + v_imp_delta)
        ELSE COALESCE(impression_count, 0) + v_imp_delta
      END,
      unique_viewers = LEAST(
        CASE
          WHEN COALESCE(impressions, 0) > 0 THEN LEAST(impressions, COALESCE(impression_count, 0) + v_imp_delta)
          ELSE COALESCE(impression_count, 0) + v_imp_delta
        END,
        COALESCE(unique_viewers, 0) + v_uniq_delta
      )
    WHERE id = p_ad_id
    RETURNING * INTO v_ad;
  END IF;

  -- Recompute end reason AFTER draining shards so exhausted ads never get mislabeled 'expired'
  v_summary := public._build_ad_credit_achievement_summary(
    to_jsonb(v_ad) || jsonb_build_object('completed_at', COALESCE(v_ad.completed_at, v_now)),
    CASE
      WHEN COALESCE(v_ad.impressions, 0) > 0 AND COALESCE(v_ad.impression_count, 0) >= v_ad.impressions THEN 'exhausted'
      ELSE p_end_reason
    END
  );

  UPDATE public.addsactive
  SET
    completed_at = COALESCE(completed_at, v_now),
    summary_notified_at = v_now,
    ad_credit_summary = v_summary
  WHERE id = p_ad_id
    AND summary_notified_at IS NULL;

  v_owner := LOWER(TRIM(COALESCE(v_ad.user_email, '')));
  IF v_owner <> '' THEN
    INSERT INTO public.notifications (user_email, title, message)
    VALUES (v_owner, v_summary->>'notificationTitle', v_summary->>'notificationMessage');
  END IF;

  -- Archive cleanly into completed_ads / addscompleted when archive helper exists
  IF to_regprocedure('public.archive_completed_ad(uuid)') IS NOT NULL THEN
    PERFORM public.archive_completed_ad(p_ad_id);
  END IF;

  RETURN jsonb_build_object(
    'finalized', TRUE,
    'adId', p_ad_id,
    'userEmail', v_owner,
    'summary', v_summary
  );
END;
$$;

-- 15. Millions-scale zero-hot-lock view credit for unmonetized viewers (+1 monetization_clicks)
CREATE OR REPLACE FUNCTION public.record_unmonetized_credit_ad_view_atomic(
  p_ad_id UUID,
  p_viewer_email TEXT,
  p_use_shards BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_viewer_email, '')));
  v_ad RECORD;
  v_user RECORD;
  v_cap INTEGER := 1;
  v_views INTEGER := 0;
  v_is_new_unique BOOLEAN := FALSE;
  v_new_clicks INTEGER := 0;
  v_unlocked BOOLEAN := FALSE;
  v_new_imp INTEGER := 0;
  v_completed BOOLEAN := FALSE;
  v_shard SMALLINT;
  v_use_shards_eff BOOLEAN := FALSE;
BEGIN
  IF p_ad_id IS NULL OR v_email = '' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_INPUT', 'error', 'Invalid request.');
  END IF;

  -- Lock-free MVCC read avoids serializing millions of concurrent viewers onto 1 addsactive row lock
  SELECT
    id, user_email, impressions, impression_count, user_frequency_cap,
    campaign_days, approved_at, created_at, scheduled_end_at,
    completed_at, is_paused, is_ad_credit_campaign, unmonetized_only
  INTO v_ad
  FROM public.addsactive
  WHERE id = p_ad_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'AD_NOT_FOUND', 'error', 'Campaign not found.');
  END IF;

  IF NOT (COALESCE(v_ad.is_ad_credit_campaign, FALSE) OR COALESCE(v_ad.unmonetized_only, FALSE)) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'NOT_CREDIT_AD', 'error', 'Not an ad-credit campaign.');
  END IF;

  IF LOWER(TRIM(COALESCE(v_ad.user_email, ''))) = v_email THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'SELF_EARN_FORBIDDEN', 'error', 'Cannot view your own ad for credit.');
  END IF;

  IF COALESCE(v_ad.is_paused, FALSE) OR v_ad.completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign is not active.');
  END IF;

  -- Ad-credit campaigns never enter rollover: expire once assigned days elapse.
  IF COALESCE(
       v_ad.scheduled_end_at,
       COALESCE(v_ad.approved_at, v_ad.created_at) + make_interval(days => GREATEST(1, COALESCE(v_ad.campaign_days, 1)))
     ) <= NOW()
  THEN
    PERFORM public._finalize_ad_credit_summary_if_needed(p_ad_id, 'expired');
    RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_EXPIRED', 'error', 'This ad-credit campaign has expired.');
  END IF;

  IF COALESCE(v_ad.impressions, 0) > 0 AND COALESCE(v_ad.impression_count, 0) >= v_ad.impressions THEN
    PERFORM public._finalize_ad_credit_summary_if_needed(p_ad_id, 'exhausted');
    RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign impressions reached.');
  END IF;

  SELECT id, monetized, monetization_clicks, has_cancelled_monetization, ad_account_status
  INTO v_user
  FROM public.users
  WHERE email = v_email
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'USER_NOT_FOUND', 'error', 'User not found.');
  END IF;

  IF LOWER(TRIM(COALESCE(v_user.ad_account_status, ''))) = 'deactivated' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'ACCOUNT_DEACTIVATED', 'error', 'Account deactivated.');
  END IF;

  IF public._ad_credit_is_monetized(v_user.monetized::TEXT, v_user.monetization_clicks) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'AD_CREDIT_UNMONETIZED_ONLY', 'error', 'Ad-credit campaigns are shown only to unmonetized users.');
  END IF;

  v_cap := GREATEST(1, COALESCE(v_ad.user_frequency_cap, 1));

  -- Atomic per-(ad, viewer) frequency cap gate: zero lock on addsactive for capped repeats
  INSERT INTO public.ad_credit_view_counts (ad_id, user_email, view_count, last_viewed_at)
  VALUES (p_ad_id, v_email, 1, NOW())
  ON CONFLICT (ad_id, user_email)
  DO UPDATE SET
    view_count = public.ad_credit_view_counts.view_count + 1,
    last_viewed_at = NOW()
  WHERE public.ad_credit_view_counts.view_count < v_cap
  RETURNING view_count INTO v_views;

  IF v_views IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'FREQUENCY_CAP_REACHED', 'error', 'Frequency cap reached for this ad.');
  END IF;

  v_is_new_unique := (v_views = 1);
  -- Small credits (<= 2000 attentions) enforce exact synchronous capping to avoid burst over-delivery;
  -- larger campaigns (> 2000) use 32-way sharding to eliminate hot single-row lock contention at scale.
  v_use_shards_eff := COALESCE(p_use_shards, FALSE) AND (COALESCE(v_ad.impressions, 0) <= 0 OR v_ad.impressions > 2000);

  IF v_use_shards_eff THEN
    -- 32-way bitmask shard eliminates hot single-row lock contention and avoids INT64_MIN ABS() overflow
    v_shard := ((hashtextextended(v_email, 0) & 31))::SMALLINT;
    INSERT INTO public.ad_credit_impression_shards (ad_id, shard_id, impression_delta, unique_viewer_delta, updated_at)
    VALUES (p_ad_id, v_shard, 1, CASE WHEN v_is_new_unique THEN 1 ELSE 0 END, NOW())
    ON CONFLICT (ad_id, shard_id)
    DO UPDATE SET
      impression_delta = public.ad_credit_impression_shards.impression_delta + 1,
      unique_viewer_delta = public.ad_credit_impression_shards.unique_viewer_delta + (CASE WHEN v_is_new_unique THEN 1 ELSE 0 END),
      updated_at = NOW();
    v_new_imp := COALESCE(v_ad.impression_count, 0) + 1;
    v_completed := COALESCE(v_ad.impressions, 0) > 0 AND v_new_imp >= v_ad.impressions;
  ELSE
    -- Short atomic conditional update on addsactive (never held across user lock)
    UPDATE public.addsactive
    SET
      impression_count = COALESCE(impression_count, 0) + 1,
      unique_viewers = COALESCE(unique_viewers, 0) + CASE WHEN v_is_new_unique THEN 1 ELSE 0 END,
      completed_at = CASE
        WHEN COALESCE(impressions, 0) > 0 AND COALESCE(impression_count, 0) + 1 >= impressions THEN NOW()
        ELSE completed_at
      END
    WHERE id = p_ad_id
      AND completed_at IS NULL
      AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
    RETURNING impression_count, (COALESCE(impressions, 0) > 0 AND impression_count >= impressions)
    INTO v_new_imp, v_completed;

    IF v_new_imp IS NULL THEN
      -- Roll back view count slot cleanly if the final impression just closed concurrently
      IF v_is_new_unique THEN
        DELETE FROM public.ad_credit_view_counts WHERE ad_id = p_ad_id AND user_email = v_email AND view_count = 1;
      ELSE
        UPDATE public.ad_credit_view_counts SET view_count = GREATEST(0, view_count - 1) WHERE ad_id = p_ad_id AND user_email = v_email;
      END IF;
      RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign impressions reached.');
    END IF;
  END IF;

  v_new_clicks := COALESCE(v_user.monetization_clicks, 0) + 1;
  IF v_new_clicks >= 500 AND NOT COALESCE(v_user.has_cancelled_monetization, FALSE) THEN
    v_unlocked := TRUE;
  END IF;

  UPDATE public.users
  SET
    monetization_clicks = v_new_clicks,
    monetized = CASE WHEN v_unlocked THEN 'true' ELSE monetized END,
    monetized_at = CASE WHEN v_unlocked AND monetized_at IS NULL THEN NOW() ELSE monetized_at END,
    last_active_at = NOW()
  WHERE id = v_user.id;

  IF v_completed AND NOT v_use_shards_eff THEN
    PERFORM public._finalize_ad_credit_summary_if_needed(p_ad_id, 'exhausted');
  END IF;

  RETURN jsonb_build_object(
    'success', TRUE,
    'earnedAmount', 0,
    'liveClicks', v_new_clicks,
    'monetizationUnlocked', v_unlocked,
    'atomicViews', v_views,
    'atomicCap', v_cap,
    'isNewUniqueViewer', v_is_new_unique,
    'impressionCount', v_new_imp,
    'campaignCompleted', v_completed
  );
END;
$$;

-- 16. Batched shard flush (aggregates 32 shards -> 1 addsactive update per ad)
CREATE OR REPLACE FUNCTION public.flush_ad_credit_impression_shards_atomic(
  p_batch_size INTEGER DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_limit INTEGER := GREATEST(1, LEAST(1000, COALESCE(p_batch_size, 200)));
  v_ad_id UUID;
  v_imp_delta INTEGER;
  v_uniq_delta INTEGER;
  v_flushed_ads INTEGER := 0;
  v_exhausted_ids UUID[] := ARRAY[]::UUID[];
  v_now_exhausted BOOLEAN;
BEGIN
  FOR v_ad_id IN
    SELECT DISTINCT s.ad_id
    FROM public.ad_credit_impression_shards s
    ORDER BY s.ad_id ASC
    LIMIT v_limit
  LOOP
    -- Canonical lock order: lock addsactive row before draining shards; skip locked rows to prevent lost deltas
    PERFORM 1 FROM public.addsactive WHERE id = v_ad_id FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      -- Check if ad no longer exists in addsactive (orphan shards) before deleting
      IF EXISTS (SELECT 1 FROM public.addsactive WHERE id = v_ad_id) THEN
        CONTINUE;
      END IF;
      DELETE FROM public.ad_credit_impression_shards WHERE ad_id = v_ad_id;
      CONTINUE;
    END IF;

    WITH locked_shards AS (
      SELECT shard_id
      FROM public.ad_credit_impression_shards
      WHERE ad_id = v_ad_id
      ORDER BY shard_id ASC
      FOR UPDATE SKIP LOCKED
    ),
    drained AS (
      DELETE FROM public.ad_credit_impression_shards s
      USING locked_shards ls
      WHERE s.ad_id = v_ad_id AND s.shard_id = ls.shard_id
      RETURNING s.impression_delta, s.unique_viewer_delta
    )
    SELECT
      COALESCE(SUM(impression_delta), 0)::INTEGER,
      COALESCE(SUM(unique_viewer_delta), 0)::INTEGER
    INTO v_imp_delta, v_uniq_delta
    FROM drained;

    IF v_imp_delta > 0 OR v_uniq_delta > 0 THEN
      v_now_exhausted := FALSE;
      UPDATE public.addsactive
      SET
        impression_count = CASE
          WHEN COALESCE(impressions, 0) > 0 THEN LEAST(impressions, COALESCE(impression_count, 0) + v_imp_delta)
          ELSE COALESCE(impression_count, 0) + v_imp_delta
        END,
        unique_viewers = LEAST(
          CASE
            WHEN COALESCE(impressions, 0) > 0 THEN LEAST(impressions, COALESCE(impression_count, 0) + v_imp_delta)
            ELSE COALESCE(impression_count, 0) + v_imp_delta
          END,
          COALESCE(unique_viewers, 0) + v_uniq_delta
        ),
        completed_at = CASE
          WHEN COALESCE(impressions, 0) > 0 AND COALESCE(impression_count, 0) + v_imp_delta >= impressions
            THEN COALESCE(completed_at, NOW())
          ELSE completed_at
        END
      WHERE id = v_ad_id
      RETURNING (COALESCE(impressions, 0) > 0 AND impression_count >= impressions AND summary_notified_at IS NULL)
      INTO v_now_exhausted;

      IF COALESCE(v_now_exhausted, FALSE) THEN
        v_exhausted_ids := array_append(v_exhausted_ids, v_ad_id);
      END IF;
      v_flushed_ads := v_flushed_ads + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'success', TRUE,
    'flushedAds', v_flushed_ads,
    'exhaustedAdIds', to_jsonb(v_exhausted_ids)
  );
END;
$$;

-- 17. Millions-scale bounded expiry + achievement summary cron RPC (FOR UPDATE SKIP LOCKED)
CREATE OR REPLACE FUNCTION public.process_ad_credit_expiry_batch(
  p_batch_size INTEGER DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_limit INTEGER := GREATEST(1, LEAST(500, COALESCE(p_batch_size, 200)));
  v_rec RECORD;
  v_res JSONB;
  v_finalized_count INTEGER := 0;
  v_expired_count INTEGER := 0;
  v_exhausted_count INTEGER := 0;
  v_ad_ids UUID[] := ARRAY[]::UUID[];
  v_owner_emails TEXT[] := ARRAY[]::TEXT[];
  v_reason TEXT;
BEGIN
  FOR v_rec IN
    SELECT
      id,
      impressions,
      impression_count,
      completed_at,
      user_email
    FROM public.addsactive
    WHERE is_ad_credit_campaign = TRUE
      AND summary_notified_at IS NULL
      AND (
        completed_at IS NOT NULL
        OR (COALESCE(impressions, 0) > 0 AND COALESCE(impression_count, 0) >= impressions)
        OR COALESCE(
             scheduled_end_at,
             COALESCE(approved_at, created_at) + make_interval(days => GREATEST(1, COALESCE(campaign_days, 1)))
           ) <= NOW()
      )
    ORDER BY completed_at ASC NULLS FIRST, scheduled_end_at ASC NULLS LAST, id ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    v_reason := CASE
      WHEN COALESCE(v_rec.impressions, 0) > 0 AND COALESCE(v_rec.impression_count, 0) >= v_rec.impressions THEN 'exhausted'
      ELSE 'expired'
    END;

    v_res := public._finalize_ad_credit_summary_if_needed(v_rec.id, v_reason);
    IF COALESCE((v_res->>'finalized')::BOOLEAN, FALSE) THEN
      v_finalized_count := v_finalized_count + 1;
      v_ad_ids := array_append(v_ad_ids, v_rec.id);
      IF COALESCE(NULLIF(TRIM(COALESCE(v_res->>'userEmail', '')), ''), '') <> '' THEN
        v_owner_emails := array_append(v_owner_emails, v_res->>'userEmail');
      END IF;
      IF COALESCE(NULLIF(TRIM(COALESCE(v_res->'summary'->>'endReason', '')), ''), v_reason) = 'exhausted' THEN
        v_exhausted_count := v_exhausted_count + 1;
      ELSE
        v_expired_count := v_expired_count + 1;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'success', TRUE,
    'finalizedCount', v_finalized_count,
    'expiredCount', v_expired_count,
    'exhaustedCount', v_exhausted_count,
    'finalizedAdIds', to_jsonb(v_ad_ids),
    'ownerEmails', to_jsonb(v_owner_emails)
  );
END;
$$;

-- Strict least-privilege RPC grants
REVOKE ALL ON FUNCTION public._ad_credit_is_monetized(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._build_ad_credit_notification(INTEGER, INTEGER, INTEGER, BOOLEAN, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._build_ad_credit_achievement_summary(JSONB, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._ad_credit_jsonb_to_text_array(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._ad_credit_jsonb_to_int_array(JSONB) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.resolve_user_emails_by_usernames(TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._finalize_ad_credit_summary_if_needed(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.grant_new_signup_ad_credit_if_enabled(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.issue_specific_user_ad_credit_atomic(TEXT, INTEGER, INTEGER, INTEGER, TEXT, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.issue_specific_user_ad_credits_bulk_atomic(TEXT[], INTEGER, INTEGER, INTEGER, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reset_all_ad_credits_atomic(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_ad_credit_program_atomic(TEXT, JSONB, INTEGER, INTEGER, INTEGER, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_active_user_ad_credit_atomic(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.redeem_ad_credit_for_ad_atomic(TEXT, UUID, UUID, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_unmonetized_credit_ad_view_atomic(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_ad_credit_impression_shards_atomic(INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.process_ad_credit_expiry_batch(INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.resolve_user_emails_by_usernames(TEXT[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.grant_new_signup_ad_credit_if_enabled(TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.issue_specific_user_ad_credit_atomic(TEXT, INTEGER, INTEGER, INTEGER, TEXT, TIMESTAMPTZ, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.issue_specific_user_ad_credits_bulk_atomic(TEXT[], INTEGER, INTEGER, INTEGER, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
GRANT EXECUTE ON FUNCTION public.reset_all_ad_credits_atomic(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_ad_credit_program_atomic(TEXT, JSONB, INTEGER, INTEGER, INTEGER, TIMESTAMPTZ, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_active_user_ad_credit_atomic(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.redeem_ad_credit_for_ad_atomic(TEXT, UUID, UUID, JSONB, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_unmonetized_credit_ad_view_atomic(UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_ad_credit_impression_shards_atomic(INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.process_ad_credit_expiry_batch(INTEGER) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
