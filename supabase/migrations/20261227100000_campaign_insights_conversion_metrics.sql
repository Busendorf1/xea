-- ==============================================================================
-- Migration: 20261227100000_campaign_insights_conversion_metrics.sql
-- Purpose:
--   1. Add conversion & safety telemetry columns (bookmark_count,
--      pitch_request_count, fraud_intercepted_count, inquiry_*_count) across
--      campaign insight/archive tables (`successful_ads`, `unsuccessful_ads`,
--      `archived_ads`) and inquiry outcome counters across lifecycle tables
--      (`addsactive`, `completed_ads`, `addscompleted`).
--   2. Create `public.ad_inquiry_outcomes` (1 mutable response per user+ad)
--      with strict RLS (service_role only) and atomic RPC
--      `public.record_ad_inquiry_outcome_atomic(...)`.
--   Note: Constant defaults -> instant metadata-only DDL on PostgreSQL 11+.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- 1. Conversion, spend & safety columns on outcome/archive tables
ALTER TABLE IF EXISTS public.successful_ads
  ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bookmark_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_bought_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_talking_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_not_yet_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.unsuccessful_ads
  ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bookmark_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_bought_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_talking_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_not_yet_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.archived_ads
  ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS bookmark_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS fraud_intercepted_count BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_bought_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_talking_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_not_yet_count INTEGER NOT NULL DEFAULT 0;

-- 2. Denormalized inquiry outcome counters on active & completed tables
--    (automatically preserved by dynamic archive_completed_ad intersection)
ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS inquiry_bought_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_talking_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_not_yet_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS inquiry_bought_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_talking_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_not_yet_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS inquiry_bought_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_talking_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inquiry_not_yet_count INTEGER NOT NULL DEFAULT 0;

-- 3. Optional 1-tap inquiry outcome feedback (1 row per user+ad)
CREATE TABLE IF NOT EXISTS public.ad_inquiry_outcomes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ad_id UUID NOT NULL,
  user_email TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('whatsapp', 'email', 'phone', 'website', 'product_cta', 'other')),
  outcome TEXT NOT NULL CHECK (outcome IN ('bought_booked', 'talking', 'not_yet')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT uq_ad_inquiry_outcomes_user_ad UNIQUE (user_email, ad_id)
);

CREATE INDEX IF NOT EXISTS idx_ad_inquiry_outcomes_ad_outcome -- ci:allow-blocking-index (new empty table)
  ON public.ad_inquiry_outcomes (ad_id, outcome);

ALTER TABLE public.ad_inquiry_outcomes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ad_inquiry_outcomes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_inquiry_outcomes TO service_role;

-- 4. Atomic upsert + denormalized counter maintenance RPC
--    Function-level timeouts prevent leaking SET LOCAL into caller transactions.
--    Canonical lock order: addsactive / completed_ads (FOR UPDATE) -> ad_inquiry_outcomes.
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
      RETURN jsonb_build_object('success', true, 'outcome', v_outcome, 'changed', false);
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

  RETURN jsonb_build_object(
    'success', true,
    'outcome', v_outcome,
    'previousOutcome', v_prev_outcome,
    'changed', true
  );
END;
$$;

REVOKE ALL ON FUNCTION public.record_ad_inquiry_outcome_atomic(TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ad_inquiry_outcome_atomic(TEXT, UUID, TEXT, TEXT) TO service_role;

-- 5. Preserve inquiry_*_count monotonically in archive_completed_ad (Rec #3/#6 + GREATEST guard)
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
            ELSIF v_col.column_name IN (
                'boosted_amount', 'impression_count', 'mutual_impression_count',
                'mutual_adds_count', 'fraud_intercepted_count', 'bookmark_count',
                'pitch_request_count', 'pending_pitch_count',
                'inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count',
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
            ELSIF v_col.column_name IN (
                'boosted_amount', 'bid_price',
                'impression_count', 'mutual_impression_count', 'mutual_adds_count',
                'fraud_intercepted_count', 'bookmark_count',
                'pitch_request_count', 'pending_pitch_count',
                'inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count',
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
