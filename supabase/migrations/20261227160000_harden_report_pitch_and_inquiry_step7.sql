-- ==============================================================================
-- Migration: 20261227160000_harden_report_pitch_and_inquiry_step7.sql
-- Purpose (Holistic System Audit — Step 7A):
--   1. public.submit_ad_report_atomic:
--        - SET search_path = public, pg_temp + function-header timeouts (no body SET LOCAL)
--        - Per-reporter pg_advisory_xact_lock BEFORE COUNT(*) < v_limit
--        - Ad/highlight existence check for all report types including dont_show & ad
--        - Catch lock_not_available -> retryable BUSY JSONB response
--   2. public.request_ad_pitch_atomic & public.send_ad_pitch_atomic:
--        - SET search_path = public, pg_temp + function-header timeouts (no body SET LOCAL)
--        - Catch lock_not_available -> retryable BUSY JSONB response
--        - Decrement completed_ads.pending_pitch_count (and addscompleted) on mid-flight archive
--   3. public.record_ad_inquiry_outcome_atomic:
--        - Verify caller interacted with the ad (ad_impressions / ad_cta_clicks / ad_bookmarks)
--        - Catch lock_not_available -> retryable BUSY JSONB response
--        - Propagate inquiry_*_count delta to addscompleted where present
--        - Return advertiser_email for service_role cache invalidation (stripped before client reply)
--   4. public.archive_completed_ad:
--        - Preserve all Step 1 / Rec #1 / Rec #3 / Rec #6 / clicks_share / bidded_ads & addsactive
--          delete semantics from 20261227100000
--        - Fix GREATEST() double-count on mutated inquiry_*_count by computing authoritative counts
--          from public.ad_inquiry_outcomes when rows exist and using EXCLUDED.<col> on conflict
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. public.submit_ad_report_atomic
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_ad_report_atomic(
  p_reporter_email TEXT,
  p_ad_id UUID,
  p_advertiser_email TEXT,
  p_report_type TEXT,
  p_reason TEXT,
  p_daily_limit INTEGER DEFAULT 4
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_reporter TEXT := lower(trim(COALESCE(p_reporter_email, '')));
  v_advertiser TEXT := NULLIF(lower(trim(COALESCE(p_advertiser_email, ''))), '');
  v_raw_type TEXT := lower(trim(COALESCE(p_report_type, '')));
  v_type TEXT;
  v_reason TEXT := NULLIF(left(trim(COALESCE(p_reason, '')), 500), '');
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_daily_limit, 4), 1), 50);
  v_already_reported BOOLEAN := FALSE;
  v_recent_count INTEGER := 0;
  v_inserted INTEGER := 0;
  v_ad_exists BOOLEAN := FALSE;
  v_resolved_adv TEXT := NULL;
BEGIN
  v_type := CASE
    WHEN v_raw_type IN ('ad', 'block_ad') THEN 'ad'
    WHEN v_raw_type IN ('advertiser', 'block_advertiser') THEN 'advertiser'
    WHEN v_raw_type = 'dont_show' THEN 'dont_show'
    ELSE ''
  END;

  IF v_reporter = '' OR p_ad_id IS NULL OR v_type = '' THEN
    RETURN jsonb_build_object(
      'success', false,
      'alreadyReported', false,
      'rateLimited', false,
      'code', 'INVALID_INPUT',
      'reportType', COALESCE(NULLIF(v_type, ''), v_raw_type),
      'error', 'Invalid report parameters.'
    );
  END IF;

  -- Verify ad/highlight exists across lifecycle tables so fake IDs never bloat blocked_ads / ad_reports.
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    SELECT TRUE, NULLIF(lower(trim(COALESCE(user_email, ''))), '')
      INTO v_ad_exists, v_resolved_adv
    FROM public.addsactive
    WHERE id = p_ad_id
    LIMIT 1;
  END IF;

  IF NOT COALESCE(v_ad_exists, FALSE) AND to_regclass('public.newsactive') IS NOT NULL THEN
    SELECT TRUE, NULLIF(lower(trim(COALESCE(user_email, ''))), '')
      INTO v_ad_exists, v_resolved_adv
    FROM public.newsactive
    WHERE id = p_ad_id
    LIMIT 1;
  END IF;

  IF NOT COALESCE(v_ad_exists, FALSE) AND to_regclass('public.adds') IS NOT NULL THEN
    SELECT TRUE, NULLIF(lower(trim(COALESCE(user_email, ''))), '')
      INTO v_ad_exists, v_resolved_adv
    FROM public.adds
    WHERE id = p_ad_id
    LIMIT 1;
  END IF;

  IF NOT COALESCE(v_ad_exists, FALSE) AND to_regclass('public.completed_ads') IS NOT NULL THEN
    SELECT TRUE, NULLIF(lower(trim(COALESCE(user_email, ''))), '')
      INTO v_ad_exists, v_resolved_adv
    FROM public.completed_ads
    WHERE id = p_ad_id
    LIMIT 1;
  END IF;

  IF NOT COALESCE(v_ad_exists, FALSE) AND to_regclass('public.addscompleted') IS NOT NULL THEN
    SELECT TRUE, NULLIF(lower(trim(COALESCE(user_email, ''))), '')
      INTO v_ad_exists, v_resolved_adv
    FROM public.addscompleted
    WHERE id = p_ad_id
    LIMIT 1;
  END IF;

  IF NOT COALESCE(v_ad_exists, FALSE) AND to_regclass('public.news') IS NOT NULL THEN
    SELECT TRUE, NULLIF(lower(trim(COALESCE(user_email, ''))), '')
      INTO v_ad_exists, v_resolved_adv
    FROM public.news
    WHERE id = p_ad_id
    LIMIT 1;
  END IF;

  IF NOT COALESCE(v_ad_exists, FALSE) THEN
    RETURN jsonb_build_object(
      'success', false,
      'alreadyReported', false,
      'rateLimited', false,
      'code', 'AD_NOT_FOUND',
      'reportType', v_type,
      'error', 'Campaign not found.'
    );
  END IF;

  IF v_resolved_adv IS NOT NULL THEN
    v_advertiser := v_resolved_adv;
  END IF;

  IF v_type = 'advertiser' AND v_advertiser IS NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'alreadyReported', false,
      'rateLimited', false,
      'code', 'ADVERTISER_NOT_FOUND',
      'reportType', v_type,
      'error', 'Advertiser not found for this campaign.'
    );
  END IF;

  IF v_type IN ('ad', 'advertiser') THEN
    -- Serialize concurrent report submissions per reporter BEFORE checking COUNT(*) < v_limit.
    PERFORM pg_advisory_xact_lock(hashtextextended('ad_report:' || v_reporter, 0));

    SELECT EXISTS(
      SELECT 1
      FROM public.ad_reports
      WHERE reporter_email = v_reporter
        AND ad_id = p_ad_id
        AND report_type = v_type
    ) INTO v_already_reported;

    IF NOT v_already_reported THEN
      SELECT COUNT(*)::INTEGER
        INTO v_recent_count
      FROM (
        SELECT 1
        FROM public.ad_reports
        WHERE reporter_email = v_reporter
          AND created_at >= now() - interval '24 hours'
        LIMIT v_limit
      ) recent;

      IF v_recent_count >= v_limit THEN
        RETURN jsonb_build_object(
          'success', false,
          'alreadyReported', false,
          'rateLimited', true,
          'reportType', v_type,
          'error', 'Limit reached, try again later.'
        );
      END IF;

      INSERT INTO public.ad_reports (
        reporter_email,
        ad_id,
        advertiser_email,
        report_type,
        reason,
        status
      )
      VALUES (
        v_reporter,
        p_ad_id,
        v_advertiser,
        v_type,
        v_reason,
        'pending'
      )
      ON CONFLICT (reporter_email, ad_id, report_type) DO NOTHING;

      GET DIAGNOSTICS v_inserted = ROW_COUNT;
      IF v_inserted = 0 THEN
        v_already_reported := TRUE;
      END IF;
    END IF;
  END IF;

  IF v_type IN ('ad', 'dont_show') THEN
    INSERT INTO public.blocked_ads (reporter_email, ad_id)
    VALUES (v_reporter, p_ad_id)
    ON CONFLICT (reporter_email, ad_id) DO NOTHING;
  ELSIF v_type = 'advertiser' AND v_advertiser IS NOT NULL THEN
    INSERT INTO public.blocked_advertisers (reporter_email, advertiser_email)
    VALUES (v_reporter, v_advertiser)
    ON CONFLICT (reporter_email, advertiser_email) DO NOTHING;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'alreadyReported', v_already_reported,
    'rateLimited', false,
    'reportType', v_type
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'alreadyReported', false,
      'rateLimited', false,
      'code', 'BUSY',
      'reportType', COALESCE(NULLIF(v_type, ''), v_raw_type),
      'error', 'Report service is busy, please try again shortly.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_ad_report_atomic(TEXT, UUID, TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_ad_report_atomic(TEXT, UUID, TEXT, TEXT, TEXT, INTEGER) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. public.request_ad_pitch_atomic
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_ad_pitch_atomic(
  p_buyer_email TEXT,
  p_ad_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_buyer TEXT := lower(trim(COALESCE(p_buyer_email, '')));
  v_adv_email TEXT;
  v_allow_bm BOOLEAN := TRUE;
  v_existing public.ad_pitch_requests%ROWTYPE;
  v_inserted public.ad_pitch_requests%ROWTYPE;
  v_new_count INTEGER := 0;
  v_pending_count INTEGER := 0;
BEGIN
  IF p_ad_id IS NULL OR v_buyer = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing buyer or ad.');
  END IF;

  SELECT * INTO v_existing
  FROM public.ad_pitch_requests
  WHERE ad_id = p_ad_id AND buyer_email = v_buyer
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true,
      'alreadyRequested', true,
      'request', jsonb_build_object(
        'id', v_existing.id,
        'ad_id', v_existing.ad_id,
        'status', v_existing.status,
        'pitch_message', CASE WHEN v_existing.status = 'pitched' THEN v_existing.pitch_message ELSE NULL END,
        'requested_at', v_existing.requested_at,
        'pitched_at', v_existing.pitched_at
      )
    );
  END IF;

  SELECT lower(trim(COALESCE(user_email, ''))), COALESCE(allow_bookmark, true)
  INTO v_adv_email, v_allow_bm
  FROM public.addsactive
  WHERE id = p_ad_id
    AND completed_at IS NULL
    AND COALESCE(is_paused, false) = false
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND OR v_adv_email = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'AD_NOT_FOUND', 'error', 'This ad is no longer active.');
  END IF;

  IF NOT v_allow_bm THEN
    RETURN jsonb_build_object('success', false, 'code', 'BOOKMARKS_DISABLED', 'error', 'Bookmarks and pitch requests are disabled for this ad.');
  END IF;

  IF v_adv_email = v_buyer THEN
    RETURN jsonb_build_object('success', false, 'code', 'SELF_PITCH', 'error', 'You cannot request a pitch on your own ad.');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.ad_bookmarks
    WHERE user_email = v_buyer AND ad_id = p_ad_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_BOOKMARKED', 'error', 'Bookmark this ad first before requesting a pitch.');
  END IF;

  INSERT INTO public.ad_pitch_requests (ad_id, buyer_email, advertiser_email, status)
  VALUES (p_ad_id, v_buyer, v_adv_email, 'pending')
  ON CONFLICT (ad_id, buyer_email) DO NOTHING
  RETURNING * INTO v_inserted;

  IF NOT FOUND THEN
    SELECT * INTO v_existing
    FROM public.ad_pitch_requests
    WHERE ad_id = p_ad_id AND buyer_email = v_buyer
    LIMIT 1;
    RETURN jsonb_build_object(
      'success', true,
      'alreadyRequested', true,
      'request', jsonb_build_object(
        'id', v_existing.id,
        'ad_id', v_existing.ad_id,
        'status', v_existing.status,
        'pitch_message', CASE WHEN v_existing.status = 'pitched' THEN v_existing.pitch_message ELSE NULL END,
        'requested_at', v_existing.requested_at,
        'pitched_at', v_existing.pitched_at
      )
    );
  END IF;

  UPDATE public.addsactive
  SET pitch_request_count = COALESCE(pitch_request_count, 0) + 1,
      pending_pitch_count = COALESCE(pending_pitch_count, 0) + 1
  WHERE id = p_ad_id
  RETURNING pitch_request_count, pending_pitch_count INTO v_new_count, v_pending_count;

  RETURN jsonb_build_object(
    'success', true,
    'alreadyRequested', false,
    'pitchRequestCount', COALESCE(v_new_count, 1),
    'pendingPitchCount', COALESCE(v_pending_count, 1),
    'request', jsonb_build_object(
      'id', v_inserted.id,
      'ad_id', v_inserted.ad_id,
      'status', v_inserted.status,
      'pitch_message', NULL,
      'requested_at', v_inserted.requested_at,
      'pitched_at', NULL
    )
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Campaign is busy, please try again shortly.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.request_ad_pitch_atomic(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.request_ad_pitch_atomic(TEXT, UUID) TO service_role;

-- ------------------------------------------------------------------------------
-- 3. public.send_ad_pitch_atomic
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.send_ad_pitch_atomic(
  p_advertiser_email TEXT,
  p_request_id UUID,
  p_pitch_message TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_adv TEXT := lower(trim(COALESCE(p_advertiser_email, '')));
  v_msg TEXT := trim(COALESCE(p_pitch_message, ''));
  v_row public.ad_pitch_requests%ROWTYPE;
BEGIN
  IF p_request_id IS NULL OR v_adv = '' OR v_msg = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing pitch details.');
  END IF;

  IF char_length(v_msg) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'TOO_LONG', 'error', 'Pitch must be 500 characters or fewer.');
  END IF;

  SELECT * INTO v_row
  FROM public.ad_pitch_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Pitch request not found.');
  END IF;

  IF v_row.advertiser_email <> v_adv THEN
    RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Not authorized to pitch this request.');
  END IF;

  IF v_row.pitched_at IS NOT NULL OR v_row.status = 'pitched' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'PITCH_LIMIT_REACHED',
      'error', 'This pitch has already been sent. It cannot be unsent or sent again.'
    );
  END IF;

  UPDATE public.ad_pitch_requests
  SET pitch_message = v_msg,
      status = 'pitched',
      pitched_at = now()
  WHERE id = p_request_id
  RETURNING * INTO v_row;

  UPDATE public.addsactive
  SET pending_pitch_count = GREATEST(0, COALESCE(pending_pitch_count, 0) - 1)
  WHERE id = v_row.ad_id;

  -- Handle mid-flight archive cleanly by updating completed_ads & addscompleted.
  IF NOT FOUND THEN
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
      UPDATE public.completed_ads
      SET pending_pitch_count = GREATEST(0, COALESCE(pending_pitch_count, 0) - 1)
      WHERE id = v_row.ad_id;
    END IF;
    IF to_regclass('public.addscompleted') IS NOT NULL THEN
      UPDATE public.addscompleted
      SET pending_pitch_count = GREATEST(0, COALESCE(pending_pitch_count, 0) - 1)
      WHERE id = v_row.ad_id;
    END IF;
  END IF;

  -- `buyer_email` is returned strictly to service_role callers to send the buyer notification
  -- and MUST be stripped before replying to the advertiser client.
  RETURN jsonb_build_object(
    'success', true,
    'buyer_email', v_row.buyer_email,
    'request', jsonb_build_object(
      'id', v_row.id,
      'ad_id', v_row.ad_id,
      'status', v_row.status,
      'pitch_message', v_row.pitch_message,
      'requested_at', v_row.requested_at,
      'pitched_at', v_row.pitched_at
    )
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Pitch request is busy, please try again shortly.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.send_ad_pitch_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.send_ad_pitch_atomic(TEXT, UUID, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 4. public.record_ad_inquiry_outcome_atomic
--    Canonical lock order: addsactive / completed_ads (FOR UPDATE) -> ad_inquiry_outcomes.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_ad_inquiry_outcome_atomic(
  p_user_email TEXT,
  p_ad_id UUID,
  p_channel TEXT,
  p_outcome TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_user TEXT := lower(trim(COALESCE(p_user_email, '')));
  v_channel TEXT := lower(trim(COALESCE(p_channel, 'other')));
  v_outcome TEXT := lower(trim(COALESCE(p_outcome, '')));
  v_target_table TEXT := NULL;
  v_adv_email TEXT := '';
  v_has_interaction BOOLEAN := FALSE;
  v_existing public.ad_inquiry_outcomes%ROWTYPE;
  v_inserted public.ad_inquiry_outcomes%ROWTYPE;
  v_prev_outcome TEXT := NULL;
  v_bought_delta INTEGER := 0;
  v_talking_delta INTEGER := 0;
  v_not_yet_delta INTEGER := 0;
BEGIN
  IF p_ad_id IS NULL OR v_user = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing user or ad.');
  END IF;

  IF v_channel NOT IN ('whatsapp', 'email', 'phone', 'website', 'product_cta', 'other') THEN
    v_channel := 'other';
  END IF;

  IF v_outcome NOT IN ('bought_booked', 'talking', 'not_yet') THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_OUTCOME', 'error', 'Invalid inquiry outcome.');
  END IF;

  SELECT lower(trim(COALESCE(user_email, '')))
  INTO v_adv_email
  FROM public.addsactive
  WHERE id = p_ad_id
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    v_target_table := 'addsactive';
  ELSE
    SELECT lower(trim(COALESCE(user_email, '')))
    INTO v_adv_email
    FROM public.completed_ads
    WHERE id = p_ad_id
    LIMIT 1
    FOR UPDATE;

    IF FOUND THEN
      v_target_table := 'completed_ads';
    ELSE
      RETURN jsonb_build_object('success', false, 'code', 'AD_NOT_FOUND', 'error', 'Campaign not found.');
    END IF;
  END IF;

  IF v_adv_email <> '' AND v_adv_email = v_user THEN
    RETURN jsonb_build_object('success', false, 'code', 'SELF_RESPONSE', 'error', 'You cannot submit feedback on your own ad.');
  END IF;

  -- Require proof that caller actually interacted with the ad (view, CTA click, or bookmark).
  IF to_regclass('public.ad_impressions') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.ad_impressions
      WHERE ad_id = p_ad_id
        AND lower(trim(user_email)) = v_user
    ) INTO v_has_interaction;
  END IF;

  IF NOT v_has_interaction AND to_regclass('public.ad_cta_clicks') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.ad_cta_clicks
      WHERE ad_id = p_ad_id
        AND lower(trim(user_email)) = v_user
    ) INTO v_has_interaction;
  END IF;

  IF NOT v_has_interaction AND to_regclass('public.ad_bookmarks') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.ad_bookmarks
      WHERE ad_id = p_ad_id
        AND lower(trim(user_email)) = v_user
    ) INTO v_has_interaction;
  END IF;

  IF NOT v_has_interaction THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'NO_INTERACTION',
      'error', 'You must view, click, or bookmark this campaign before submitting feedback.'
    );
  END IF;

  SELECT * INTO v_existing
  FROM public.ad_inquiry_outcomes
  WHERE user_email = v_user AND ad_id = p_ad_id
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.ad_inquiry_outcomes (ad_id, user_email, channel, outcome)
    VALUES (p_ad_id, v_user, v_channel, v_outcome)
    ON CONFLICT (user_email, ad_id) DO NOTHING
    RETURNING * INTO v_inserted;

    IF NOT FOUND THEN
      SELECT * INTO v_existing
      FROM public.ad_inquiry_outcomes
      WHERE user_email = v_user AND ad_id = p_ad_id
      FOR UPDATE;
    END IF;
  END IF;

  IF v_inserted.id IS NULL AND v_existing.id IS NOT NULL THEN
    v_prev_outcome := v_existing.outcome;
    IF v_prev_outcome = v_outcome THEN
      RETURN jsonb_build_object(
        'success', true,
        'outcome', v_outcome,
        'changed', false,
        'advertiser_email', NULLIF(v_adv_email, '')
      );
    END IF;

    UPDATE public.ad_inquiry_outcomes
    SET outcome = v_outcome,
        channel = v_channel,
        updated_at = now()
    WHERE id = v_existing.id;
  END IF;

  IF v_prev_outcome = 'bought_booked' THEN v_bought_delta := v_bought_delta - 1; END IF;
  IF v_prev_outcome = 'talking' THEN v_talking_delta := v_talking_delta - 1; END IF;
  IF v_prev_outcome = 'not_yet' THEN v_not_yet_delta := v_not_yet_delta - 1; END IF;

  IF v_outcome = 'bought_booked' THEN v_bought_delta := v_bought_delta + 1; END IF;
  IF v_outcome = 'talking' THEN v_talking_delta := v_talking_delta + 1; END IF;
  IF v_outcome = 'not_yet' THEN v_not_yet_delta := v_not_yet_delta + 1; END IF;

  IF v_target_table = 'addsactive' THEN
    UPDATE public.addsactive
    SET inquiry_bought_count = GREATEST(0, COALESCE(inquiry_bought_count, 0) + v_bought_delta),
        inquiry_talking_count = GREATEST(0, COALESCE(inquiry_talking_count, 0) + v_talking_delta),
        inquiry_not_yet_count = GREATEST(0, COALESCE(inquiry_not_yet_count, 0) + v_not_yet_delta)
    WHERE id = p_ad_id;
  ELSE
    UPDATE public.completed_ads
    SET inquiry_bought_count = GREATEST(0, COALESCE(inquiry_bought_count, 0) + v_bought_delta),
        inquiry_talking_count = GREATEST(0, COALESCE(inquiry_talking_count, 0) + v_talking_delta),
        inquiry_not_yet_count = GREATEST(0, COALESCE(inquiry_not_yet_count, 0) + v_not_yet_delta)
    WHERE id = p_ad_id;
  END IF;

  -- Keep legacy addscompleted in sync when present.
  IF to_regclass('public.addscompleted') IS NOT NULL THEN
    UPDATE public.addscompleted
    SET inquiry_bought_count = GREATEST(0, COALESCE(inquiry_bought_count, 0) + v_bought_delta),
        inquiry_talking_count = GREATEST(0, COALESCE(inquiry_talking_count, 0) + v_talking_delta),
        inquiry_not_yet_count = GREATEST(0, COALESCE(inquiry_not_yet_count, 0) + v_not_yet_delta)
    WHERE id = p_ad_id;
  END IF;

  -- advertiser_email is strictly for service_role cache invalidation and MUST be stripped before client response.
  RETURN jsonb_build_object(
    'success', true,
    'outcome', v_outcome,
    'previousOutcome', v_prev_outcome,
    'changed', true,
    'advertiser_email', NULLIF(v_adv_email, '')
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BUSY',
      'error', 'Campaign is busy, please try again shortly.'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_ad_inquiry_outcome_atomic(TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ad_inquiry_outcome_atomic(TEXT, UUID, TEXT, TEXT) TO service_role;

-- ------------------------------------------------------------------------------
-- 5. public.archive_completed_ad
--    Preserves all Step 1 / Rec #1 / Rec #3 / Rec #6 column intersection & deletes
--    while eliminating GREATEST() double-counts on mutated inquiry_*_count.
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_target_table TEXT;
    v_src_has_ad_media BOOLEAN := FALSE;
    v_src_has_ad_media_url BOOLEAN := FALSE;
    v_src_has_boosted_amount BOOLEAN := FALSE;
    v_tgt_has_poll_total_votes BOOLEAN := FALSE;
    v_src_has_poll_total_votes BOOLEAN := FALSE;
    v_tgt_has_id BOOLEAN := FALSE;
    v_has_inq_rows BOOLEAN := FALSE;
    v_inq_bought INTEGER := 0;
    v_inq_talking INTEGER := 0;
    v_inq_not_yet INTEGER := 0;
    v_col RECORD;
    v_insert_cols TEXT;
    v_select_exprs TEXT;
    v_update_sets TEXT;
    v_select_expr TEXT;
    v_update_expr TEXT;
    v_sql TEXT;
BEGIN
    IF p_ad_id IS NULL OR to_regclass('public.addsactive') IS NULL THEN
        RETURN;
    END IF;

    -- Canonical lock order: lock addsactive row BEFORE reading ad_inquiry_outcomes
    -- so concurrent record_ad_inquiry_outcome_atomic calls never slip past the snapshot.
    PERFORM 1 FROM public.addsactive WHERE id = p_ad_id FOR UPDATE;

    -- Compute authoritative mutable inquiry outcome counts directly from ad_inquiry_outcomes
    -- so transitions (e.g., talking -> bought_booked) never double-count under GREATEST().
    IF to_regclass('public.ad_inquiry_outcomes') IS NOT NULL THEN
        SELECT
            COALESCE(COUNT(*) FILTER (WHERE outcome = 'bought_booked'), 0)::INTEGER,
            COALESCE(COUNT(*) FILTER (WHERE outcome = 'talking'), 0)::INTEGER,
            COALESCE(COUNT(*) FILTER (WHERE outcome = 'not_yet'), 0)::INTEGER
        INTO v_inq_bought, v_inq_talking, v_inq_not_yet
        FROM public.ad_inquiry_outcomes
        WHERE ad_id = p_ad_id;
        v_has_inq_rows := (v_inq_bought + v_inq_talking + v_inq_not_yet) > 0;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'ad_media'
    ) INTO v_src_has_ad_media;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'ad_media_url'
    ) INTO v_src_has_ad_media_url;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'boosted_amount'
    ) INTO v_src_has_boosted_amount;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'addsactive' AND column_name = 'poll_total_votes'
    ) INTO v_src_has_poll_total_votes;

    FOREACH v_target_table IN ARRAY ARRAY['completed_ads', 'addscompleted'] LOOP
        IF to_regclass('public.' || v_target_table) IS NULL THEN
            CONTINUE;
        END IF;

        v_insert_cols := NULL;
        v_select_exprs := NULL;
        v_update_sets := NULL;
        v_tgt_has_id := FALSE;
        v_tgt_has_poll_total_votes := FALSE;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = v_target_table AND column_name = 'id'
        ) INTO v_tgt_has_id;

        SELECT EXISTS (
            SELECT 1 FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = v_target_table AND column_name = 'poll_total_votes'
        ) INTO v_tgt_has_poll_total_votes;

        FOR v_col IN
            SELECT c_tgt.column_name, c_src.column_name AS src_column_name
            FROM information_schema.columns c_tgt
            LEFT JOIN information_schema.columns c_src
              ON c_src.table_schema = c_tgt.table_schema
             AND c_src.table_name = 'addsactive'
             AND c_src.column_name = c_tgt.column_name
            WHERE c_tgt.table_schema = 'public'
              AND c_tgt.table_name = v_target_table
              AND COALESCE(c_tgt.is_generated, 'NEVER') = 'NEVER'
              AND (
                    c_src.column_name IS NOT NULL
                    OR (c_tgt.column_name = 'ad_media_url' AND (v_src_has_ad_media OR v_src_has_ad_media_url))
                    OR c_tgt.column_name = 'completed_at'
              )
            ORDER BY c_tgt.ordinal_position
        LOOP
            v_select_expr := NULL;
            IF v_col.column_name = 'ad_media_url' THEN
                IF v_src_has_ad_media AND v_src_has_ad_media_url THEN
                    v_select_expr := 'COALESCE(NULLIF(BTRIM(src.ad_media), ''''), NULLIF(BTRIM(src.ad_media_url), ''''))';
                ELSIF v_src_has_ad_media THEN
                    v_select_expr := 'src.ad_media';
                ELSE
                    v_select_expr := 'src.ad_media_url';
                END IF;
            ELSIF v_col.column_name = 'completed_at' THEN
                IF v_col.src_column_name IS NOT NULL THEN
                    v_select_expr := 'COALESCE(src.completed_at, timezone(''utc''::text, now()))';
                ELSE
                    v_select_expr := 'timezone(''utc''::text, now())';
                END IF;
            ELSIF v_col.column_name = 'is_boosted' THEN
                IF v_src_has_boosted_amount THEN
                    v_select_expr := '(COALESCE(src.is_boosted, FALSE) OR COALESCE(src.boosted_amount, 0) > 0)';
                ELSE
                    v_select_expr := 'COALESCE(src.is_boosted, FALSE)';
                END IF;
            ELSIF v_col.column_name IN ('is_bidded', 'is_admin_post', 'is_ai_content', 'is_rollover') THEN
                v_select_expr := format('COALESCE(src.%I, FALSE)', v_col.src_column_name);
            ELSIF v_col.column_name IN ('allow_bookmark', 'display_mutual_button') THEN
                v_select_expr := format('COALESCE(src.%I, TRUE)', v_col.src_column_name);
            ELSIF v_col.column_name = 'inquiry_bought_count' THEN
                v_select_expr := CASE WHEN v_has_inq_rows THEN format('%s::INTEGER', v_inq_bought) ELSE format('COALESCE(src.%I, 0)', v_col.src_column_name) END;
            ELSIF v_col.column_name = 'inquiry_talking_count' THEN
                v_select_expr := CASE WHEN v_has_inq_rows THEN format('%s::INTEGER', v_inq_talking) ELSE format('COALESCE(src.%I, 0)', v_col.src_column_name) END;
            ELSIF v_col.column_name = 'inquiry_not_yet_count' THEN
                v_select_expr := CASE WHEN v_has_inq_rows THEN format('%s::INTEGER', v_inq_not_yet) ELSE format('COALESCE(src.%I, 0)', v_col.src_column_name) END;
            ELSIF v_col.column_name IN (
                'boosted_amount', 'impression_count', 'mutual_impression_count',
                'mutual_adds_count', 'fraud_intercepted_count', 'bookmark_count',
                'pitch_request_count', 'pending_pitch_count',
                'clicks_phone', 'clicks_whatsapp', 'clicks_website', 'clicks_share', 'clicks_email',
                'clicks_product_cta', 'clicks_ios', 'clicks_android',
                'clicks_watch_now', 'clicks_read_more', 'clicks_poll',
                'poll_total_votes', 'daily_impression_count', 'rollover_balance',
                'broadening_stage'
            ) THEN
                v_select_expr := format('COALESCE(src.%I, 0)', v_col.src_column_name);
            ELSIF v_col.column_name = 'mutual_targets' THEN
                v_select_expr := 'COALESCE(src.mutual_targets, ''{}''::TEXT[])';
            ELSIF v_col.column_name IN ('poll_options', 'poll_vote_counts') THEN
                v_select_expr := format('COALESCE(src.%I, ''[]''::JSONB)', v_col.src_column_name);
            ELSIF v_col.column_name = 'post_style' THEN
                v_select_expr := 'COALESCE(src.post_style, ''standard'')';
            ELSIF v_col.column_name = 'ad_type' THEN
                v_select_expr := 'COALESCE(src.ad_type, ''Standard'')';
            ELSE
                v_select_expr := format('src.%I', v_col.src_column_name);
            END IF;

            v_insert_cols := CASE WHEN v_insert_cols IS NULL THEN quote_ident(v_col.column_name) ELSE v_insert_cols || ', ' || quote_ident(v_col.column_name) END;
            v_select_exprs := CASE WHEN v_select_exprs IS NULL THEN v_select_expr ELSE v_select_exprs || ', ' || v_select_expr END;

            IF v_col.column_name = 'id' THEN
                CONTINUE;
            END IF;

            IF v_col.column_name = 'completed_at' THEN
                v_update_expr := 'completed_at = COALESCE(EXCLUDED.completed_at, timezone(''utc''::text, now()))';
            ELSIF v_col.column_name = 'created_at' THEN
                v_update_expr := format('created_at = COALESCE(public.%I.created_at, EXCLUDED.created_at)', v_target_table);
            ELSIF v_col.column_name IN ('is_boosted', 'is_bidded', 'is_rollover', 'is_ai_content') THEN
                v_update_expr := format('%I = COALESCE(public.%I.%I, FALSE) OR COALESCE(EXCLUDED.%I, FALSE)', v_col.column_name, v_target_table, v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN ('inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count') THEN
                -- Authoritative replacement avoids GREATEST() double-count when a user mutates their outcome.
                v_update_expr := format('%I = COALESCE(EXCLUDED.%I, 0)', v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'bid_price',
                'impression_count', 'mutual_impression_count', 'mutual_adds_count',
                'fraud_intercepted_count', 'bookmark_count',
                'pitch_request_count', 'pending_pitch_count',
                'clicks_phone', 'clicks_whatsapp', 'clicks_website', 'clicks_share', 'clicks_email',
                'clicks_product_cta', 'clicks_ios', 'clicks_android',
                'clicks_watch_now', 'clicks_read_more', 'clicks_poll',
                'poll_total_votes', 'daily_impression_count', 'rollover_balance',
                'broadening_stage'
            ) THEN
                v_update_expr := format('%I = GREATEST(COALESCE(public.%I.%I, 0), COALESCE(EXCLUDED.%I, 0))', v_col.column_name, v_target_table, v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name = 'mutual_targets' THEN
                v_update_expr := format('mutual_targets = CASE WHEN COALESCE(array_length(EXCLUDED.mutual_targets, 1), 0) > 0 THEN EXCLUDED.mutual_targets ELSE COALESCE(public.%I.mutual_targets, ''{}''::TEXT[]) END', v_target_table);
            ELSIF v_col.column_name = 'poll_options' THEN
                v_update_expr := format('poll_options = CASE WHEN jsonb_typeof(EXCLUDED.poll_options) = ''array'' AND jsonb_array_length(EXCLUDED.poll_options) > 0 THEN EXCLUDED.poll_options ELSE public.%I.poll_options END', v_target_table);
            ELSIF v_col.column_name = 'poll_vote_counts' THEN
                IF v_tgt_has_poll_total_votes AND v_src_has_poll_total_votes THEN
                    v_update_expr := format('poll_vote_counts = CASE WHEN COALESCE(EXCLUDED.poll_total_votes, 0) >= COALESCE(public.%I.poll_total_votes, 0) THEN EXCLUDED.poll_vote_counts ELSE public.%I.poll_vote_counts END', v_target_table, v_target_table);
                ELSE
                    v_update_expr := format('poll_vote_counts = COALESCE(EXCLUDED.poll_vote_counts, public.%I.poll_vote_counts)', v_target_table);
                END IF;
            ELSIF v_col.column_name = 'post_style' THEN
                v_update_expr := format('post_style = COALESCE(EXCLUDED.post_style, public.%I.post_style, ''standard'')', v_target_table);
            ELSIF v_col.column_name = 'is_admin_post' THEN
                v_update_expr := format('is_admin_post = COALESCE(EXCLUDED.is_admin_post, public.%I.is_admin_post, FALSE)', v_target_table);
            ELSIF v_col.column_name IN ('allow_bookmark', 'display_mutual_button') THEN
                v_update_expr := format('%I = COALESCE(EXCLUDED.%I, public.%I.%I, TRUE)', v_col.column_name, v_col.column_name, v_target_table, v_col.column_name);
            ELSIF v_col.column_name IN ('ad_media_url', 'ad_media') THEN
                v_update_expr := format('%I = COALESCE(NULLIF(BTRIM(EXCLUDED.%I), ''''), public.%I.%I)', v_col.column_name, v_col.column_name, v_target_table, v_col.column_name);
            ELSIF v_col.column_name = 'last_reset_date' THEN
                v_update_expr := format('last_reset_date = GREATEST(public.%I.last_reset_date, EXCLUDED.last_reset_date)', v_target_table);
            ELSE
                v_update_expr := format('%I = COALESCE(EXCLUDED.%I, public.%I.%I)', v_col.column_name, v_col.column_name, v_target_table, v_col.column_name);
            END IF;

            v_update_sets := CASE WHEN v_update_sets IS NULL THEN v_update_expr ELSE v_update_sets || ', ' || v_update_expr END;
        END LOOP;

        IF v_insert_cols IS NOT NULL AND v_insert_cols <> '' AND v_tgt_has_id THEN
            IF v_update_sets IS NOT NULL AND v_update_sets <> '' THEN
                v_sql := format('INSERT INTO public.%I (%s) SELECT %s FROM public.addsactive src WHERE src.id = $1 ON CONFLICT (id) DO UPDATE SET %s', v_target_table, v_insert_cols, v_select_exprs, v_update_sets);
            ELSE
                v_sql := format('INSERT INTO public.%I (%s) SELECT %s FROM public.addsactive src WHERE src.id = $1 ON CONFLICT (id) DO NOTHING', v_target_table, v_insert_cols, v_select_exprs);
            END IF;

            EXECUTE v_sql USING p_ad_id;
        END IF;
    END LOOP;

    IF to_regclass('public.bidded_ads') IS NOT NULL THEN
        DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;
    END IF;

    DELETE FROM public.addsactive WHERE id = p_ad_id;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

COMMIT;
