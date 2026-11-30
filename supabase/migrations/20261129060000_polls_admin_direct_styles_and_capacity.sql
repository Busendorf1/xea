-- ==============================================================================
-- MIGRATION: 20261129060000_polls_admin_direct_styles_and_capacity.sql
-- Purpose:
--   1. Add Poll CTA columns (poll_question, poll_options, poll_vote_counts,
--      poll_total_votes, clicks_poll) and Admin Direct Post style columns
--      (post_style, custom_brand_name, custom_logo_url, is_admin_post) to
--      adds, addsactive, completed_ads, and addscompleted.
--   2. Add Admin Direct Post style columns (post_style, custom_brand_name,
--      custom_logo_url, is_admin_post) to news and newsactive.
--   3. Create public.ad_poll_votes table with UNIQUE (ad_id, user_email),
--      option_index CHECK (0..4), B-Tree index (user_email, ad_id), and RLS.
--   4. Create atomic RPC public.vote_ad_poll_atomic(p_ad_id, p_user_email, p_option_index)
--      returning JSONB { success, already_voted, option_index, counts, total_votes, percentages }.
--   5. Update increment_ad_clicks_bulk & increment_ad_click to support 'poll' -> clicks_poll.
--   6. Update archive_completed_ad to preserve clicks_poll, poll_*, post_style,
--      custom_brand_name, custom_logo_url, and is_admin_post.
--   7. Ensure B-Tree composite index on ad_impressions (user_email, ad_id) for
--      O(log N) feed max-frequency exclusion at 500M+ scale.
--
-- Self-contained & Idempotent: Safe to run multiple times.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ==============================================================================
-- SECTION 1: POLL & ADMIN POST STYLE COLUMNS ON AD & HIGHLIGHT TABLES
-- ==============================================================================

DO $$
DECLARE
    v_table TEXT;
    v_ad_tables TEXT[] := ARRAY['adds', 'addsactive', 'completed_ads', 'addscompleted'];
    v_highlight_tables TEXT[] := ARRAY['news', 'newsactive'];
BEGIN
    FOREACH v_table IN ARRAY v_ad_tables LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS poll_question TEXT', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS poll_options JSONB DEFAULT ''[]''::jsonb', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS poll_vote_counts JSONB DEFAULT ''[]''::jsonb', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS poll_total_votes INT NOT NULL DEFAULT 0', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS clicks_poll INT NOT NULL DEFAULT 0', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS post_style TEXT NOT NULL DEFAULT ''standard''', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS custom_brand_name TEXT', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS custom_logo_url TEXT', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS is_admin_post BOOLEAN NOT NULL DEFAULT FALSE', v_table);
        END IF;
    END LOOP;

    FOREACH v_table IN ARRAY v_highlight_tables LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS post_style TEXT NOT NULL DEFAULT ''standard''', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS custom_brand_name TEXT', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS custom_logo_url TEXT', v_table);
            EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS is_admin_post BOOLEAN NOT NULL DEFAULT FALSE', v_table);
        END IF;
    END LOOP;
END $$;

-- ==============================================================================
-- SECTION 2: AD POLL VOTES TABLE, INDEXES & RLS
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.ad_poll_votes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    ad_id UUID NOT NULL,
    user_email TEXT NOT NULL,
    option_index SMALLINT NOT NULL CHECK (option_index >= 0 AND option_index < 5),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_ad_poll_votes_ad_user UNIQUE (ad_id, user_email)
);

CREATE INDEX IF NOT EXISTS idx_ad_poll_votes_user_ad
    ON public.ad_poll_votes (user_email, ad_id);

ALTER TABLE public.ad_poll_votes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "service_role_full_access_ad_poll_votes" ON public.ad_poll_votes;
CREATE POLICY "service_role_full_access_ad_poll_votes"
    ON public.ad_poll_votes
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.ad_poll_votes FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_poll_votes TO service_role;

-- Composite index for O(log N) batched feed frequency-cap lookup
DO $$
BEGIN
    IF to_regclass('public.ad_impressions') IS NOT NULL THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_ad_impressions_user_email_ad_id ON public.ad_impressions (user_email, ad_id)';
    END IF;
END $$;

-- ==============================================================================
-- SECTION 3: ATOMIC POLL VOTE RPC (vote_ad_poll_atomic)
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.vote_ad_poll_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_option_index SMALLINT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_poll_options JSONB := NULL;
    v_poll_counts JSONB := NULL;
    v_option_count INT := 0;
    v_counts INT[] := ARRAY[]::INT[];
    v_percentages INT[] := ARRAY[]::INT[];
    v_total_votes INT := 0;
    v_inserted_option SMALLINT := NULL;
    v_existing_option SMALLINT := NULL;
    v_idx INT;
    v_val INT;
    v_counts_json JSONB;
    v_percentages_json JSONB;
    v_table TEXT;
    v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];
    v_found BOOLEAN := FALSE;
BEGIN
    IF p_ad_id IS NULL OR v_email = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'ad_id and user_email are required'
        );
    END IF;

    IF p_option_index IS NULL OR p_option_index < 0 OR p_option_index >= 5 THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Invalid poll option index'
        );
    END IF;

    -- Lock and read poll metadata from addsactive first, falling back to adds or completed_ads
    IF to_regclass('public.addsactive') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.addsactive
        WHERE id = p_ad_id
        FOR UPDATE;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found AND to_regclass('public.adds') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.adds
        WHERE id = p_ad_id
        FOR UPDATE;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found AND to_regclass('public.completed_ads') IS NOT NULL THEN
        SELECT poll_options, poll_vote_counts
        INTO v_poll_options, v_poll_counts
        FROM public.completed_ads
        WHERE id = p_ad_id
        FOR UPDATE;
        IF FOUND THEN
            v_found := TRUE;
        END IF;
    END IF;

    IF NOT v_found THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Campaign not found'
        );
    END IF;

    IF v_poll_options IS NULL OR jsonb_typeof(v_poll_options) <> 'array' THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'This campaign does not have a poll'
        );
    END IF;

    v_option_count := LEAST(5, jsonb_array_length(v_poll_options));
    IF v_option_count < 2 THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'This campaign does not have a valid poll'
        );
    END IF;

    IF p_option_index >= v_option_count THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Selected poll option does not exist'
        );
    END IF;

    -- Initialize normalized integer counts array matching poll_options length
    FOR v_idx IN 0..(v_option_count - 1) LOOP
        v_val := 0;
        IF v_poll_counts IS NOT NULL AND jsonb_typeof(v_poll_counts) = 'array' AND v_idx < jsonb_array_length(v_poll_counts) THEN
            BEGIN
                v_val := GREATEST(0, COALESCE((v_poll_counts ->> v_idx)::INT, 0));
            EXCEPTION WHEN others THEN
                v_val := 0;
            END;
        END IF;
        v_counts := array_append(v_counts, v_val);
        v_total_votes := v_total_votes + v_val;
    END LOOP;

    -- Atomic idempotent vote insertion
    INSERT INTO public.ad_poll_votes (ad_id, user_email, option_index)
    VALUES (p_ad_id, v_email, p_option_index)
    ON CONFLICT (ad_id, user_email) DO NOTHING
    RETURNING option_index INTO v_inserted_option;

    IF v_inserted_option IS NULL THEN
        -- User already voted; return current tallies without double-counting
        SELECT option_index
        INTO v_existing_option
        FROM public.ad_poll_votes
        WHERE ad_id = p_ad_id AND user_email = v_email
        LIMIT 1;

        v_counts_json := to_jsonb(v_counts);
        FOR v_idx IN 1..v_option_count LOOP
            IF v_total_votes > 0 THEN
                v_percentages := array_append(v_percentages, ROUND((v_counts[v_idx]::NUMERIC * 100.0) / v_total_votes)::INT);
            ELSE
                v_percentages := array_append(v_percentages, 0);
            END IF;
        END LOOP;
        v_percentages_json := to_jsonb(v_percentages);

        RETURN jsonb_build_object(
            'success', true,
            'already_voted', true,
            'option_index', COALESCE(v_existing_option, p_option_index),
            'counts', v_counts_json,
            'total_votes', v_total_votes,
            'percentages', v_percentages_json
        );
    END IF;

    -- New vote recorded: increment selected bucket (1-based array index) & total
    v_counts[p_option_index + 1] := v_counts[p_option_index + 1] + 1;
    v_total_votes := v_total_votes + 1;
    v_counts_json := to_jsonb(v_counts);

    FOR v_idx IN 1..v_option_count LOOP
        IF v_total_votes > 0 THEN
            v_percentages := array_append(v_percentages, ROUND((v_counts[v_idx]::NUMERIC * 100.0) / v_total_votes)::INT);
        ELSE
            v_percentages := array_append(v_percentages, 0);
        END IF;
    END LOOP;
    v_percentages_json := to_jsonb(v_percentages);

    -- Synchronize poll_vote_counts, poll_total_votes, and clicks_poll across all ad tables
    FOREACH v_table IN ARRAY v_tables LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format(
                'UPDATE public.%I SET poll_vote_counts = $1, poll_total_votes = GREATEST(COALESCE(poll_total_votes, 0) + 1, $2), clicks_poll = COALESCE(clicks_poll, 0) + 1 WHERE id = $3',
                v_table
            ) USING v_counts_json, v_total_votes, p_ad_id;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'already_voted', false,
        'option_index', p_option_index,
        'counts', v_counts_json,
        'total_votes', v_total_votes,
        'percentages', v_percentages_json
    );
END;
$$;

REVOKE ALL ON FUNCTION public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.vote_ad_poll_atomic(UUID, TEXT, SMALLINT) TO service_role;

-- ==============================================================================
-- SECTION 4: UPDATE increment_ad_clicks_bulk & increment_ad_click TO INCLUDE 'poll'
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_ad_clicks_bulk(
    p_ad_id UUID,
    p_click_type TEXT,
    p_count INT DEFAULT 1
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_count INT := GREATEST(1, COALESCE(p_count, 1));
    v_raw TEXT := lower(trim(COALESCE(p_click_type, '')));
    v_col TEXT;
    v_updated BOOLEAN := FALSE;
    v_new_val INT := 0;
    v_tmp INT;
    v_table TEXT;
    v_tables TEXT[] := ARRAY['addsactive', 'adds', 'completed_ads', 'addscompleted'];
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'p_ad_id is required');
    END IF;

    v_col := CASE
        WHEN v_raw = 'phone' THEN 'clicks_phone'
        WHEN v_raw = 'whatsapp' THEN 'clicks_whatsapp'
        WHEN v_raw IN ('website', 'visit_website', 'brand_visit', 'share') THEN 'clicks_website'
        WHEN v_raw = 'email' THEN 'clicks_email'
        WHEN v_raw = 'ios' THEN 'clicks_ios'
        WHEN v_raw = 'android' THEN 'clicks_android'
        WHEN v_raw IN ('watch_now', 'action_watch_now') THEN 'clicks_watch_now'
        WHEN v_raw = 'read_more' THEN 'clicks_read_more'
        WHEN v_raw IN ('poll', 'poll_vote') THEN 'clicks_poll'
        WHEN v_raw IN (
            'product_cta', 'card', 'buy', 'buy_now', 'shop', 'order', 'get',
            'add', 'book', 'comment', 'learn_more', 'sign_up', 'download',
            'apply', 'contact'
        ) THEN 'clicks_product_cta'
        ELSE 'clicks_product_cta'
    END;

    FOREACH v_table IN ARRAY v_tables LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format(
                'UPDATE public.%I SET %I = COALESCE(%I, 0) + $1 WHERE id = $2 RETURNING %I',
                v_table, v_col, v_col, v_col
            )
            INTO v_tmp
            USING v_count, p_ad_id;

            IF v_tmp IS NOT NULL THEN
                v_updated := TRUE;
                v_new_val := GREATEST(v_new_val, v_tmp);
            END IF;
        END IF;
    END LOOP;

    RETURN jsonb_build_object(
        'success', v_updated,
        'ad_id', p_ad_id,
        'column', v_col,
        'delta', v_count,
        'new_count', v_new_val
    );
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_clicks_bulk(UUID, TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_clicks_bulk(UUID, TEXT, INT) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_ad_click(
    p_ad_id UUID,
    p_click_type TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    PERFORM public.increment_ad_clicks_bulk(p_ad_id, p_click_type, 1);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_click(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_click(UUID, TEXT) TO service_role;

-- ==============================================================================
-- SECTION 5: UPDATE archive_completed_ad TO PRESERVE POLL, CLICKS_POLL & POST STYLE
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_common_cols TEXT;
BEGIN
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
        INSERT INTO public.completed_ads (
            id, ad_type, industry, interest, lifestyle, behavior, personality, age_range,
            targeting_all, impressions, country, state, province, gender, employment_status,
            ad_media_type, ad_content, ad_media_url, ad_action_buttons, action_phone,
            action_whatsapp, action_website, action_email, cost_per_impression, total_cost,
            created_at, completed_at, user_id, user_email, impression_count, fraud_intercepted_count,
            clicks_phone, clicks_whatsapp, clicks_website, clicks_email,
            clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more,
            clicks_poll, poll_question, poll_options, poll_vote_counts, poll_total_votes,
            post_style, custom_brand_name, custom_logo_url, is_admin_post
        )
        SELECT
            id, ad_type, industry, interest, lifestyle, behavior, personality, age_range,
            targeting_all, impressions, country, state, province, gender, employment_status,
            ad_media_type, ad_content, ad_media, ad_action_buttons, action_phone,
            action_whatsapp, action_website, action_email, cost_per_impression, total_cost,
            created_at, COALESCE(completed_at, timezone('utc'::text, now())), user_id, user_email,
            COALESCE(impression_count, 0), COALESCE(fraud_intercepted_count, 0),
            COALESCE(clicks_phone, 0), COALESCE(clicks_whatsapp, 0), COALESCE(clicks_website, 0),
            COALESCE(clicks_email, 0), COALESCE(clicks_product_cta, 0), COALESCE(clicks_ios, 0),
            COALESCE(clicks_android, 0), COALESCE(clicks_watch_now, 0), COALESCE(clicks_read_more, 0),
            COALESCE(clicks_poll, 0), poll_question, COALESCE(poll_options, '[]'::jsonb),
            COALESCE(poll_vote_counts, '[]'::jsonb), COALESCE(poll_total_votes, 0),
            COALESCE(post_style, 'standard'), custom_brand_name, custom_logo_url,
            COALESCE(is_admin_post, FALSE)
        FROM public.addsactive
        WHERE id = p_ad_id
        ON CONFLICT (id) DO UPDATE SET
            completed_at = COALESCE(EXCLUDED.completed_at, timezone('utc'::text, now())),
            impression_count = GREATEST(COALESCE(public.completed_ads.impression_count, 0), COALESCE(EXCLUDED.impression_count, 0)),
            fraud_intercepted_count = GREATEST(COALESCE(public.completed_ads.fraud_intercepted_count, 0), COALESCE(EXCLUDED.fraud_intercepted_count, 0)),
            clicks_phone = GREATEST(COALESCE(public.completed_ads.clicks_phone, 0), COALESCE(EXCLUDED.clicks_phone, 0)),
            clicks_whatsapp = GREATEST(COALESCE(public.completed_ads.clicks_whatsapp, 0), COALESCE(EXCLUDED.clicks_whatsapp, 0)),
            clicks_website = GREATEST(COALESCE(public.completed_ads.clicks_website, 0), COALESCE(EXCLUDED.clicks_website, 0)),
            clicks_email = GREATEST(COALESCE(public.completed_ads.clicks_email, 0), COALESCE(EXCLUDED.clicks_email, 0)),
            clicks_product_cta = GREATEST(COALESCE(public.completed_ads.clicks_product_cta, 0), COALESCE(EXCLUDED.clicks_product_cta, 0)),
            clicks_ios = GREATEST(COALESCE(public.completed_ads.clicks_ios, 0), COALESCE(EXCLUDED.clicks_ios, 0)),
            clicks_android = GREATEST(COALESCE(public.completed_ads.clicks_android, 0), COALESCE(EXCLUDED.clicks_android, 0)),
            clicks_watch_now = GREATEST(COALESCE(public.completed_ads.clicks_watch_now, 0), COALESCE(EXCLUDED.clicks_watch_now, 0)),
            clicks_read_more = GREATEST(COALESCE(public.completed_ads.clicks_read_more, 0), COALESCE(EXCLUDED.clicks_read_more, 0)),
            clicks_poll = GREATEST(COALESCE(public.completed_ads.clicks_poll, 0), COALESCE(EXCLUDED.clicks_poll, 0)),
            poll_question = COALESCE(EXCLUDED.poll_question, public.completed_ads.poll_question),
            poll_options = CASE
                WHEN jsonb_typeof(EXCLUDED.poll_options) = 'array' AND jsonb_array_length(EXCLUDED.poll_options) > 0
                THEN EXCLUDED.poll_options
                ELSE public.completed_ads.poll_options
            END,
            poll_vote_counts = CASE
                WHEN COALESCE(EXCLUDED.poll_total_votes, 0) >= COALESCE(public.completed_ads.poll_total_votes, 0)
                THEN EXCLUDED.poll_vote_counts
                ELSE public.completed_ads.poll_vote_counts
            END,
            poll_total_votes = GREATEST(COALESCE(public.completed_ads.poll_total_votes, 0), COALESCE(EXCLUDED.poll_total_votes, 0)),
            post_style = COALESCE(EXCLUDED.post_style, public.completed_ads.post_style, 'standard'),
            custom_brand_name = COALESCE(EXCLUDED.custom_brand_name, public.completed_ads.custom_brand_name),
            custom_logo_url = COALESCE(EXCLUDED.custom_logo_url, public.completed_ads.custom_logo_url),
            is_admin_post = COALESCE(EXCLUDED.is_admin_post, public.completed_ads.is_admin_post, FALSE);
    END IF;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        SELECT string_agg(quote_ident(c1.column_name), ', ' ORDER BY c1.ordinal_position)
        INTO v_common_cols
        FROM information_schema.columns c1
        JOIN information_schema.columns c2
          ON c1.table_schema = c2.table_schema
         AND c1.column_name = c2.column_name
        WHERE c1.table_schema = 'public'
          AND c1.table_name = 'addscompleted'
          AND c2.table_name = 'addsactive';

        IF v_common_cols IS NOT NULL AND v_common_cols <> '' THEN
            EXECUTE format(
                'INSERT INTO public.addscompleted (%s) SELECT %s FROM public.addsactive WHERE id = $1 ' ||
                'ON CONFLICT (id) DO UPDATE SET ' ||
                'completed_at = COALESCE(EXCLUDED.completed_at, timezone(''utc''::text, now())), ' ||
                'impression_count = GREATEST(COALESCE(public.addscompleted.impression_count, 0), COALESCE(EXCLUDED.impression_count, 0)), ' ||
                'fraud_intercepted_count = GREATEST(COALESCE(public.addscompleted.fraud_intercepted_count, 0), COALESCE(EXCLUDED.fraud_intercepted_count, 0)), ' ||
                'clicks_phone = GREATEST(COALESCE(public.addscompleted.clicks_phone, 0), COALESCE(EXCLUDED.clicks_phone, 0)), ' ||
                'clicks_whatsapp = GREATEST(COALESCE(public.addscompleted.clicks_whatsapp, 0), COALESCE(EXCLUDED.clicks_whatsapp, 0)), ' ||
                'clicks_website = GREATEST(COALESCE(public.addscompleted.clicks_website, 0), COALESCE(EXCLUDED.clicks_website, 0)), ' ||
                'clicks_email = GREATEST(COALESCE(public.addscompleted.clicks_email, 0), COALESCE(EXCLUDED.clicks_email, 0)), ' ||
                'clicks_product_cta = GREATEST(COALESCE(public.addscompleted.clicks_product_cta, 0), COALESCE(EXCLUDED.clicks_product_cta, 0)), ' ||
                'clicks_ios = GREATEST(COALESCE(public.addscompleted.clicks_ios, 0), COALESCE(EXCLUDED.clicks_ios, 0)), ' ||
                'clicks_android = GREATEST(COALESCE(public.addscompleted.clicks_android, 0), COALESCE(EXCLUDED.clicks_android, 0)), ' ||
                'clicks_watch_now = GREATEST(COALESCE(public.addscompleted.clicks_watch_now, 0), COALESCE(EXCLUDED.clicks_watch_now, 0)), ' ||
                'clicks_read_more = GREATEST(COALESCE(public.addscompleted.clicks_read_more, 0), COALESCE(EXCLUDED.clicks_read_more, 0)), ' ||
                'clicks_poll = GREATEST(COALESCE(public.addscompleted.clicks_poll, 0), COALESCE(EXCLUDED.clicks_poll, 0)), ' ||
                'poll_question = COALESCE(EXCLUDED.poll_question, public.addscompleted.poll_question), ' ||
                'poll_options = CASE WHEN jsonb_typeof(EXCLUDED.poll_options) = ''array'' AND jsonb_array_length(EXCLUDED.poll_options) > 0 THEN EXCLUDED.poll_options ELSE public.addscompleted.poll_options END, ' ||
                'poll_vote_counts = CASE WHEN COALESCE(EXCLUDED.poll_total_votes, 0) >= COALESCE(public.addscompleted.poll_total_votes, 0) THEN EXCLUDED.poll_vote_counts ELSE public.addscompleted.poll_vote_counts END, ' ||
                'poll_total_votes = GREATEST(COALESCE(public.addscompleted.poll_total_votes, 0), COALESCE(EXCLUDED.poll_total_votes, 0)), ' ||
                'post_style = COALESCE(EXCLUDED.post_style, public.addscompleted.post_style, ''standard''), ' ||
                'custom_brand_name = COALESCE(EXCLUDED.custom_brand_name, public.addscompleted.custom_brand_name), ' ||
                'custom_logo_url = COALESCE(EXCLUDED.custom_logo_url, public.addscompleted.custom_logo_url), ' ||
                'is_admin_post = COALESCE(EXCLUDED.is_admin_post, public.addscompleted.is_admin_post, FALSE)',
                v_common_cols,
                v_common_cols
            ) USING p_ad_id;
        END IF;
    END IF;

    IF to_regclass('public.bidded_ads') IS NOT NULL THEN
        DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;
    END IF;

    DELETE FROM public.addsactive WHERE id = p_ad_id;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

COMMIT;
