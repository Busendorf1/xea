-- ==============================================================================
-- Migration: 20261229100000_bookmark_archive_epq_hardening.sql
-- Purpose:
--   1. Restore `reminder_sent_count` preservation in `public.archive_completed_ad`
--      (accidentally omitted in 20261229030000 after being added in 20261229010000),
--      while preserving all 20261229030000 invariants (exact pin_count on re-archive,
--      pitch/pin shard draining, inquiry recount, canonical lock order).
--   2. Eliminate the EPQ vs. statement-snapshot race between
--      `public.flush_bookmark_messages_batch` and `public.clear_ad_bookmarks_atomic`:
--      - `flush_bookmark_messages_batch` splits snapshot selection (Statement 1),
--        canonical `FOR NO KEY UPDATE OF a SKIP LOCKED` locking (Statement 2), and
--        the final UPDATE + INSERT (Statement 3), so Statement 3 obtains a fresh
--        READ COMMITTED snapshot AFTER holding the `addsactive` row lock (re-checking
--        `bookmark_count > 0 OR EXISTS (ad_bookmarks)` and ban status with zero stale
--        statement snapshot).
--      - `clear_ad_bookmarks_atomic` locks `public.addsactive` `FOR NO KEY UPDATE`
--        first (canonical order: addsactive -> completed_ads -> addscompleted -> adds
--        -> ad_pin_shards) before deleting `ad_bookmark_messages`,
--        `ad_bookmark_latest`, and `ad_bookmarks`, serializing concurrent clears
--        against bookmark message flushes cleanly.
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ------------------------------------------------------------------------------
-- 1. public.flush_bookmark_messages_batch (3-statement fresh READ COMMITTED snapshot)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.flush_bookmark_messages_batch(
  p_ad_ids UUID[],
  p_advertiser_emails TEXT[],
  p_messages TEXT[],
  p_sent_ats TIMESTAMPTZ[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '6000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_total_input INTEGER := COALESCE(array_length(p_ad_ids, 1), 0);
  v_cand_ad_ids UUID[] := '{}'::UUID[];
  v_cand_emails TEXT[] := '{}'::TEXT[];
  v_cand_msgs TEXT[] := '{}'::TEXT[];
  v_cand_sent_ats TIMESTAMPTZ[] := '{}'::TIMESTAMPTZ[];
  v_locked_ids UUID[] := '{}'::UUID[];
  v_busy_ad_ids UUID[] := '{}'::UUID[];
  v_inserted INTEGER := 0;
  v_skipped INTEGER := 0;
BEGIN
  IF v_total_input = 0 THEN
    RETURN jsonb_build_object(
      'inserted', 0,
      'skipped', 0,
      'busy_ad_ids', '[]'::JSONB
    );
  END IF;

  -- Statement 1: validate, deduplicate, filter banned advertisers, and snapshot eligible ads.
  WITH raw_inputs AS (
    SELECT
      t.ad_id,
      lower(trim(COALESCE(t.adv_email, ''))) AS advertiser_email,
      trim(COALESCE(t.msg, '')) AS message,
      COALESCE(t.sent_at, now()) AS sent_at,
      t.ord
    FROM unnest(p_ad_ids, p_advertiser_emails, p_messages, p_sent_ats)
      WITH ORDINALITY AS t(ad_id, adv_email, msg, sent_at, ord)
  ),
  valid_format AS (
    SELECT *
    FROM raw_inputs
    WHERE ad_id IS NOT NULL
      AND advertiser_email <> ''
      AND char_length(message) BETWEEN 1 AND 180
      AND message ~ '^[A-Za-z0-9\s.,?!''’:/()%$₦-]+$'
      AND message !~* '(//|\m(https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\M|\m[a-z0-9-]{2,}\.[a-z]{2,}\M)'
      AND message !~* '(<[[:space:]]*script|javascript[[:space:]]*:|vbscript[[:space:]]*:|data[[:space:]]*:[[:space:]]*(text|image|application|video|audio|xml|multipart)([[:space:]]*[/;,]|$)|onerror[[:space:]]*=|onload[[:space:]]*=|--|/\*|\*/|union[[:space:]]+select|drop[[:space:]]+table|insert[[:space:]]+into|delete[[:space:]]+from|alter[[:space:]]+table|truncate[[:space:]]+table|select[[:space:]]+\*[[:space:]]+from)'
  ),
  deduped AS (
    SELECT DISTINCT ON (ad_id)
      ad_id,
      advertiser_email,
      message,
      sent_at
    FROM valid_format
    ORDER BY ad_id ASC, sent_at DESC, ord DESC
  ),
  candidate_rows AS (
    SELECT
      d.ad_id,
      d.advertiser_email,
      d.message,
      d.sent_at
    FROM deduped d
    JOIN public.addsactive a ON a.id = d.ad_id
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.email = d.advertiser_email
        AND (
          COALESCE(u.bookmark_perm_banned, false) = true
          OR (u.bookmark_restricted_until IS NOT NULL AND u.bookmark_restricted_until > now())
        )
    )
      AND lower(trim(a.user_email)) = d.advertiser_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (
        a.last_bookmark_message_at IS NULL
        OR a.last_bookmark_message_at <= d.sent_at - interval '24 hours'
      )
      AND (
        COALESCE(a.bookmark_count, 0) > 0
        OR EXISTS (SELECT 1 FROM public.ad_bookmarks b WHERE b.ad_id = a.id LIMIT 1)
      )
  )
  SELECT
    COALESCE(array_agg(c.ad_id ORDER BY c.ad_id ASC), '{}'::UUID[]),
    COALESCE(array_agg(c.advertiser_email ORDER BY c.ad_id ASC), '{}'::TEXT[]),
    COALESCE(array_agg(c.message ORDER BY c.ad_id ASC), '{}'::TEXT[]),
    COALESCE(array_agg(c.sent_at ORDER BY c.ad_id ASC), '{}'::TIMESTAMPTZ[])
  INTO v_cand_ad_ids, v_cand_emails, v_cand_msgs, v_cand_sent_ats
  FROM candidate_rows c;

  IF COALESCE(array_length(v_cand_ad_ids, 1), 0) = 0 THEN
    RETURN jsonb_build_object(
      'inserted', 0,
      'skipped', v_total_input,
      'busy_ad_ids', '[]'::JSONB
    );
  END IF;

  -- Statement 2: lock strictly candidate ads in canonical id ASC order via SKIP LOCKED.
  -- Keeping eligibility predicates out of this SELECT prevents EPQ false busy_ad_ids.
  SELECT COALESCE(array_agg(locked.id ORDER BY locked.id ASC), '{}'::UUID[])
  INTO v_locked_ids
  FROM (
    SELECT a.id
    FROM public.addsactive a
    WHERE a.id = ANY(v_cand_ad_ids)
    ORDER BY a.id ASC
    FOR NO KEY UPDATE OF a SKIP LOCKED
  ) locked;

  SELECT COALESCE(array_agg(x.id ORDER BY x.id ASC), '{}'::UUID[])
  INTO v_busy_ad_ids
  FROM unnest(v_cand_ad_ids) AS x(id)
  WHERE NOT (x.id = ANY(COALESCE(v_locked_ids, '{}'::UUID[])));

  IF COALESCE(array_length(v_locked_ids, 1), 0) = 0 THEN
    v_skipped := GREATEST(0, v_total_input - COALESCE(array_length(v_busy_ad_ids, 1), 0));
    RETURN jsonb_build_object(
      'inserted', 0,
      'skipped', v_skipped,
      'busy_ad_ids', to_jsonb(COALESCE(v_busy_ad_ids, '{}'::UUID[]))
    );
  END IF;

  -- Statement 3: executes under a fresh READ COMMITTED snapshot AFTER holding FOR NO KEY
  -- UPDATE on v_locked_ids, so EXISTS(ad_bookmarks) and ban checks observe commits finalized
  -- before the lock was acquired (prevents cleared-ad resurrection under concurrent clear).
  WITH locked_payload AS (
    SELECT
      t.ad_id,
      t.advertiser_email,
      t.message,
      t.sent_at
    FROM unnest(v_cand_ad_ids, v_cand_emails, v_cand_msgs, v_cand_sent_ats)
      AS t(ad_id, advertiser_email, message, sent_at)
    WHERE t.ad_id = ANY(v_locked_ids)
  ),
  updated_ads AS (
    UPDATE public.addsactive a
    SET
      last_bookmark_message = d.message,
      last_bookmark_message_at = d.sent_at,
      reminder_sent_count = COALESCE(a.reminder_sent_count, 0) + 1
    FROM locked_payload d
    WHERE a.id = d.ad_id
      AND NOT EXISTS (
        SELECT 1
        FROM public.users u
        WHERE u.email = d.advertiser_email
          AND (
            COALESCE(u.bookmark_perm_banned, false) = true
            OR (u.bookmark_restricted_until IS NOT NULL AND u.bookmark_restricted_until > now())
          )
      )
      AND lower(trim(a.user_email)) = d.advertiser_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (
        a.last_bookmark_message_at IS NULL
        OR a.last_bookmark_message_at <= d.sent_at - interval '24 hours'
      )
      AND (
        COALESCE(a.bookmark_count, 0) > 0
        OR EXISTS (SELECT 1 FROM public.ad_bookmarks b WHERE b.ad_id = a.id LIMIT 1)
      )
    RETURNING a.id AS ad_id, d.advertiser_email, d.message, d.sent_at
  ),
  upserted_latest AS (
    INSERT INTO public.ad_bookmark_latest (ad_id, advertiser_email, message, sent_at)
    SELECT u.ad_id, u.advertiser_email, u.message, u.sent_at
    FROM updated_ads u
    ORDER BY u.ad_id ASC
    ON CONFLICT (ad_id) DO UPDATE
    SET
      advertiser_email = EXCLUDED.advertiser_email,
      message = EXCLUDED.message,
      sent_at = EXCLUDED.sent_at
    WHERE public.ad_bookmark_latest.sent_at <= EXCLUDED.sent_at
    RETURNING ad_id
  ),
  inserted_msgs AS (
    INSERT INTO public.ad_bookmark_messages (ad_id, advertiser_email, message, created_at)
    SELECT u.ad_id, u.advertiser_email, u.message, u.sent_at
    FROM updated_ads u
    RETURNING ad_id
  )
  SELECT COUNT(*)::INTEGER
  INTO v_inserted
  FROM inserted_msgs
  WHERE ad_id IN (SELECT ad_id FROM upserted_latest);

  v_skipped := GREATEST(
    0,
    v_total_input - COALESCE(v_inserted, 0) - COALESCE(array_length(v_busy_ad_ids, 1), 0)
  );

  RETURN jsonb_build_object(
    'inserted', COALESCE(v_inserted, 0),
    'skipped', v_skipped,
    'busy_ad_ids', to_jsonb(COALESCE(v_busy_ad_ids, '{}'::UUID[]))
  );
END;
$$;

-- ------------------------------------------------------------------------------
-- 2. public.clear_ad_bookmarks_atomic (canonical addsactive lock first)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.clear_ad_bookmarks_atomic(
  p_ad_id UUID,
  p_batch_limit INTEGER DEFAULT 5000
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '3000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_batch_limit, 5000), 1), 20000);
  v_deleted INTEGER := 0;
  v_has_more BOOLEAN := FALSE;
BEGIN
  IF p_ad_id IS NULL THEN
    RETURN jsonb_build_object('deleted', 0, 'hasMore', false);
  END IF;

  -- Canonical lock order: acquire addsactive row lock BEFORE deleting bookmark messages
  -- or bookmark rows so concurrent flush_bookmark_messages_batch commits cannot interleave
  -- between ad_bookmarks deletion and the addsactive counter reset.
  IF to_regclass('public.addsactive') IS NOT NULL THEN
    PERFORM 1
    FROM public.addsactive
    WHERE id = p_ad_id
    FOR NO KEY UPDATE;
  END IF;

  DELETE FROM public.ad_bookmark_messages WHERE ad_id = p_ad_id;
  IF to_regclass('public.ad_bookmark_latest') IS NOT NULL THEN
    DELETE FROM public.ad_bookmark_latest WHERE ad_id = p_ad_id;
  END IF;

  WITH target_rows AS (
    SELECT ctid
    FROM public.ad_bookmarks
    WHERE ad_id = p_ad_id
    LIMIT v_limit
  ),
  deleted_rows AS (
    DELETE FROM public.ad_bookmarks b
    USING target_rows t
    WHERE b.ctid = t.ctid
    RETURNING 1
  )
  SELECT COUNT(*)::INTEGER INTO v_deleted FROM deleted_rows;

  v_has_more := EXISTS(SELECT 1 FROM public.ad_bookmarks WHERE ad_id = p_ad_id LIMIT 1);

  IF NOT v_has_more THEN
    -- Canonical lock order: addsactive -> completed_ads -> addscompleted (then adds) -> ad_pin_shards
    UPDATE public.addsactive SET bookmark_count = 0, pin_count = 0, reminder_sent_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
      UPDATE public.completed_ads SET bookmark_count = 0, pin_count = 0, reminder_sent_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    END IF;
    IF to_regclass('public.addscompleted') IS NOT NULL THEN
      UPDATE public.addscompleted SET bookmark_count = 0, pin_count = 0, reminder_sent_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    END IF;
    UPDATE public.adds SET bookmark_count = 0, pin_count = 0, reminder_sent_count = 0, last_bookmark_message = NULL, last_bookmark_message_at = NULL WHERE id = p_ad_id;
    IF to_regclass('public.ad_pin_shards') IS NOT NULL THEN
      DELETE FROM public.ad_pin_shards WHERE ad_id = p_ad_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'deleted', COALESCE(v_deleted, 0),
    'hasMore', v_has_more
  );
EXCEPTION
  WHEN lock_not_available OR deadlock_detected THEN
    RETURN jsonb_build_object(
      'deleted', COALESCE(v_deleted, 0),
      'hasMore', true,
      'busy', true
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. public.archive_completed_ad (restore reminder_sent_count + keep 20261229030000 invariants)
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
    v_pitch_req_delta INTEGER := 0;
    v_pitch_pending_delta INTEGER := 0;
    v_pin_delta INTEGER := 0;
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

    -- Canonical lock order: lock addsactive row BEFORE draining shard tables.
    PERFORM 1 FROM public.addsactive WHERE id = p_ad_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF to_regclass('public.ad_pitch_shards') IS NOT NULL THEN
        PERFORM s.ad_id
        FROM public.ad_pitch_shards s
        WHERE s.ad_id = p_ad_id
        ORDER BY s.ad_id ASC, s.shard_id ASC
        FOR UPDATE OF s;

        WITH drained_pitch AS (
            DELETE FROM public.ad_pitch_shards
            WHERE ad_id = p_ad_id
            RETURNING request_delta, pending_delta
        )
        SELECT
            COALESCE(SUM(request_delta), 0)::INTEGER,
            COALESCE(SUM(pending_delta), 0)::INTEGER
        INTO v_pitch_req_delta, v_pitch_pending_delta
        FROM drained_pitch;
    END IF;

    IF to_regclass('public.ad_pin_shards') IS NOT NULL THEN
        PERFORM s.ad_id
        FROM public.ad_pin_shards s
        WHERE s.ad_id = p_ad_id
        ORDER BY s.ad_id ASC, s.shard_id ASC
        FOR UPDATE OF s;

        WITH drained_pins AS (
            DELETE FROM public.ad_pin_shards
            WHERE ad_id = p_ad_id
            RETURNING pin_delta
        )
        SELECT COALESCE(SUM(pin_delta), 0)::INTEGER
        INTO v_pin_delta
        FROM drained_pins;
    END IF;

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
            ELSIF v_col.column_name = 'pitch_request_count' THEN
                v_select_expr := format('GREATEST(0, COALESCE(src.%I, 0) + (%s))', v_col.src_column_name, v_pitch_req_delta);
            ELSIF v_col.column_name = 'pending_pitch_count' THEN
                v_select_expr := format('GREATEST(0, COALESCE(src.%I, 0) + (%s))', v_col.src_column_name, v_pitch_pending_delta);
            ELSIF v_col.column_name = 'pin_count' THEN
                v_select_expr := format('GREATEST(0, COALESCE(src.%I, 0) + (%s))', v_col.src_column_name, v_pin_delta);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'impression_count', 'mutual_impression_count',
                'mutual_adds_count', 'fraud_intercepted_count', 'bookmark_count',
                'reminder_sent_count',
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
            ELSIF v_col.column_name IN ('inquiry_bought_count', 'inquiry_talking_count', 'inquiry_not_yet_count', 'pending_pitch_count', 'pin_count') THEN
                v_update_expr := format('%I = GREATEST(0, COALESCE(EXCLUDED.%I, 0))', v_col.column_name, v_col.column_name);
            ELSIF v_col.column_name IN (
                'boosted_amount', 'bid_price',
                'impression_count', 'mutual_impression_count', 'mutual_adds_count',
                'fraud_intercepted_count', 'bookmark_count',
                'reminder_sent_count',
                'pitch_request_count',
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

-- ------------------------------------------------------------------------------
-- 4. Strict service_role EXECUTE lockdown
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.clear_ad_bookmarks_atomic(UUID, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
