-- ==============================================================================
-- Migration: 20261213200000_separate_mutual_impressions_and_earn_guard.sql
-- Purpose:
--   1. Separate paid impressions (`impression_count` / `impressions`, e.g., 100)
--      from free mutual views (`mutual_impression_count` / `mutual_targets`, e.g., 50).
--   2. Campaign completion & 72h archival remain strictly governed by paid
--      `impression_count >= impressions` so campaigns never stall waiting for
--      offline mutuals and never pay non-mutual earners out of platform funds.
--   3. Add atomic `increment_ad_mutual_impressions_bulk` and
--      `increment_ad_mutual_impressions_batch` RPCs (never touch paid counters or
--      `completed_at`).
--   4. Update `record_ad_seen` to route `mutual_targets` views to
--      `mutual_impression_count` (deduplicated per mutual) instead of paid
--      `impression_count`.
--   5. Harden `claim_ad_earning_atomic` to reject `mutual_targets` with
--      `MUTUAL_AD_NOT_EARNABLE` before touching paid budget or crediting wallet.
--   6. Update `archive_completed_ad` to preserve `mutual_targets` and
--      `mutual_impression_count` across `completed_ads` and `addscompleted`.
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- SECTION 1: ADD SEPARATE MUTUAL IMPRESSION COLUMNS ACROSS AD TABLES
-- ==============================================================================

ALTER TABLE IF EXISTS public.adds
    ADD COLUMN IF NOT EXISTS mutual_targets TEXT[] DEFAULT '{}'::TEXT[],
    ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS mutual_adds_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.addsactive
    ADD COLUMN IF NOT EXISTS mutual_targets TEXT[] DEFAULT '{}'::TEXT[],
    ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS mutual_adds_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE IF EXISTS public.completed_ads
    ADD COLUMN IF NOT EXISTS mutual_targets TEXT[] DEFAULT '{}'::TEXT[],
    ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS mutual_adds_count INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        EXECUTE 'ALTER TABLE public.addscompleted ADD COLUMN IF NOT EXISTS mutual_targets TEXT[] DEFAULT ''{}''::TEXT[]';
        EXECUTE 'ALTER TABLE public.addscompleted ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0';
        EXECUTE 'ALTER TABLE public.addscompleted ADD COLUMN IF NOT EXISTS mutual_adds_count INTEGER NOT NULL DEFAULT 0';
    END IF;
    IF to_regclass('public.successful_ads') IS NOT NULL THEN
        EXECUTE 'ALTER TABLE public.successful_ads ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0';
    END IF;
    IF to_regclass('public.unsuccessful_ads') IS NOT NULL THEN
        EXECUTE 'ALTER TABLE public.unsuccessful_ads ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0';
    END IF;
    IF to_regclass('public.archived_ads') IS NOT NULL THEN
        EXECUTE 'ALTER TABLE public.archived_ads ADD COLUMN IF NOT EXISTS mutual_impression_count INTEGER NOT NULL DEFAULT 0';
    END IF;
END $$;

-- ==============================================================================
-- SECTION 2: UPDATE archive_completed_ad TO PRESERVE MUTUAL METRICS & TARGETS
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
            created_at, completed_at, user_id, user_email, impression_count,
            mutual_targets, mutual_impression_count, mutual_adds_count, fraud_intercepted_count,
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
            COALESCE(impression_count, 0),
            COALESCE(mutual_targets, '{}'::TEXT[]),
            COALESCE(mutual_impression_count, 0),
            COALESCE(mutual_adds_count, 0),
            COALESCE(fraud_intercepted_count, 0),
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
            mutual_targets = CASE
                WHEN COALESCE(array_length(EXCLUDED.mutual_targets, 1), 0) > 0 THEN EXCLUDED.mutual_targets
                ELSE COALESCE(public.completed_ads.mutual_targets, '{}'::TEXT[])
            END,
            mutual_impression_count = GREATEST(
                COALESCE(public.completed_ads.mutual_impression_count, 0),
                COALESCE(EXCLUDED.mutual_impression_count, 0)
            ),
            mutual_adds_count = GREATEST(
                COALESCE(public.completed_ads.mutual_adds_count, 0),
                COALESCE(EXCLUDED.mutual_adds_count, 0)
            ),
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
                'mutual_targets = CASE WHEN COALESCE(array_length(EXCLUDED.mutual_targets, 1), 0) > 0 THEN EXCLUDED.mutual_targets ELSE COALESCE(public.addscompleted.mutual_targets, ''{}''::TEXT[]) END, ' ||
                'mutual_impression_count = GREATEST(COALESCE(public.addscompleted.mutual_impression_count, 0), COALESCE(EXCLUDED.mutual_impression_count, 0)), ' ||
                'mutual_adds_count = GREATEST(COALESCE(public.addscompleted.mutual_adds_count, 0), COALESCE(EXCLUDED.mutual_adds_count, 0)), ' ||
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

-- ==============================================================================
-- SECTION 3: ATOMIC SEPARATE MUTUAL IMPRESSION INCREMENT RPCS (SINGLE & BATCH)
-- Never increments paid `impression_count`, never touches `daily_impression_count`,
-- and never triggers campaign completion or archival.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.increment_ad_mutual_impressions_bulk(
    p_ad_id UUID,
    p_delta INT DEFAULT 1
)
RETURNS TABLE (
    new_mutual_impression_count INT,
    mutual_target_count INT,
    paid_impression_count INT,
    paid_target_impressions INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_delta INT := GREATEST(1, COALESCE(p_delta, 1));
    v_new_mutual INT := 0;
    v_mutual_cap INT := 0;
    v_paid_count INT := 0;
    v_paid_target INT := 0;
    v_found_active BOOLEAN := FALSE;
BEGIN
    IF p_ad_id IS NULL THEN
        RETURN;
    END IF;

    UPDATE public.addsactive a
    SET mutual_impression_count = CASE
        WHEN COALESCE(array_length(a.mutual_targets, 1), 0) > 0
        THEN LEAST(
            COALESCE(array_length(a.mutual_targets, 1), 0),
            COALESCE(a.mutual_impression_count, 0) + v_delta
        )
        ELSE COALESCE(a.mutual_impression_count, 0) + v_delta
    END
    WHERE a.id = p_ad_id
    RETURNING
        COALESCE(a.mutual_impression_count, 0),
        COALESCE(array_length(a.mutual_targets, 1), 0),
        COALESCE(a.impression_count, 0),
        COALESCE(a.impressions, 0)
    INTO v_new_mutual, v_mutual_cap, v_paid_count, v_paid_target;

    IF FOUND THEN
        v_found_active := TRUE;
        UPDATE public.adds
        SET mutual_impression_count = GREATEST(COALESCE(mutual_impression_count, 0), v_new_mutual)
        WHERE id = p_ad_id;
    ELSE
        -- Late buffered flush after campaign already archived to completed_ads / addscompleted
        IF to_regclass('public.completed_ads') IS NOT NULL THEN
            UPDATE public.completed_ads ca
            SET mutual_impression_count = CASE
                WHEN COALESCE(array_length(ca.mutual_targets, 1), 0) > 0
                THEN LEAST(
                    COALESCE(array_length(ca.mutual_targets, 1), 0),
                    COALESCE(ca.mutual_impression_count, 0) + v_delta
                )
                ELSE COALESCE(ca.mutual_impression_count, 0) + v_delta
            END
            WHERE ca.id = p_ad_id
            RETURNING
                COALESCE(ca.mutual_impression_count, 0),
                COALESCE(array_length(ca.mutual_targets, 1), 0),
                COALESCE(ca.impression_count, 0),
                COALESCE(ca.impressions, 0)
            INTO v_new_mutual, v_mutual_cap, v_paid_count, v_paid_target;
        END IF;

        IF to_regclass('public.addscompleted') IS NOT NULL THEN
            UPDATE public.addscompleted ac
            SET mutual_impression_count = GREATEST(
                COALESCE(ac.mutual_impression_count, 0),
                CASE
                    WHEN v_new_mutual > 0 THEN v_new_mutual
                    WHEN COALESCE(array_length(ac.mutual_targets, 1), 0) > 0
                    THEN LEAST(
                        COALESCE(array_length(ac.mutual_targets, 1), 0),
                        COALESCE(ac.mutual_impression_count, 0) + v_delta
                    )
                    ELSE COALESCE(ac.mutual_impression_count, 0) + v_delta
                END
            )
            WHERE ac.id = p_ad_id;
        END IF;

        IF to_regclass('public.adds') IS NOT NULL THEN
            UPDATE public.adds
            SET mutual_impression_count = GREATEST(COALESCE(mutual_impression_count, 0), v_new_mutual)
            WHERE id = p_ad_id;
        END IF;
    END IF;

    IF v_found_active OR v_new_mutual > 0 OR v_paid_target > 0 THEN
        RETURN QUERY SELECT v_new_mutual, v_mutual_cap, v_paid_count, v_paid_target;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_mutual_impressions_bulk(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_impressions_bulk(UUID, INT) TO service_role;

CREATE OR REPLACE FUNCTION public.increment_ad_mutual_impressions_batch(
    p_ad_ids UUID[],
    p_deltas INT[]
)
RETURNS TABLE (
    ad_id UUID,
    new_mutual_impression_count BIGINT,
    mutual_target_count BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH agg AS (
        SELECT a_id AS id, SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
        FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
        WHERE a_id IS NOT NULL
        GROUP BY a_id
    ),
    upd_active AS (
        UPDATE public.addsactive a
        SET mutual_impression_count = CASE
            WHEN COALESCE(array_length(a.mutual_targets, 1), 0) > 0
            THEN LEAST(
                COALESCE(array_length(a.mutual_targets, 1), 0),
                COALESCE(a.mutual_impression_count, 0) + agg.delta
            )
            ELSE COALESCE(a.mutual_impression_count, 0) + agg.delta
        END
        FROM agg
        WHERE a.id = agg.id
        RETURNING
            a.id AS ad_id,
            COALESCE(a.mutual_impression_count, 0)::BIGINT AS new_mutual,
            COALESCE(array_length(a.mutual_targets, 1), 0)::BIGINT AS target_mutual
    ),
    upd_completed AS (
        UPDATE public.completed_ads ca
        SET mutual_impression_count = CASE
            WHEN COALESCE(array_length(ca.mutual_targets, 1), 0) > 0
            THEN LEAST(
                COALESCE(array_length(ca.mutual_targets, 1), 0),
                COALESCE(ca.mutual_impression_count, 0) + agg.delta
            )
            ELSE COALESCE(ca.mutual_impression_count, 0) + agg.delta
        END
        FROM agg
        WHERE ca.id = agg.id
          AND NOT EXISTS (SELECT 1 FROM upd_active ua WHERE ua.ad_id = agg.id)
        RETURNING
            ca.id AS ad_id,
            COALESCE(ca.mutual_impression_count, 0)::BIGINT AS new_mutual,
            COALESCE(array_length(ca.mutual_targets, 1), 0)::BIGINT AS target_mutual
    ),
    combined AS (
        SELECT ua.ad_id, ua.new_mutual, ua.target_mutual FROM upd_active ua
        UNION ALL
        SELECT uc.ad_id, uc.new_mutual, uc.target_mutual FROM upd_completed uc
    ),
    upd_adds AS (
        UPDATE public.adds a
        SET mutual_impression_count = GREATEST(COALESCE(a.mutual_impression_count, 0), c.new_mutual::INT)
        FROM combined c
        WHERE a.id = c.ad_id
        RETURNING a.id
    )
    SELECT c.ad_id, c.new_mutual, c.target_mutual
    FROM combined c;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        EXECUTE $mirror$
            WITH agg AS (
                SELECT a_id AS id, SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
                FROM unnest($1, $2) AS t(a_id, d)
                WHERE a_id IS NOT NULL
                GROUP BY a_id
            )
            UPDATE public.addscompleted ac
            SET mutual_impression_count = GREATEST(
                COALESCE(ac.mutual_impression_count, 0),
                COALESCE(
                    (SELECT ca.mutual_impression_count FROM public.completed_ads ca WHERE ca.id = ac.id),
                    CASE
                        WHEN COALESCE(array_length(ac.mutual_targets, 1), 0) > 0
                        THEN LEAST(
                            COALESCE(array_length(ac.mutual_targets, 1), 0),
                            COALESCE(ac.mutual_impression_count, 0) + agg.delta
                        )
                        ELSE COALESCE(ac.mutual_impression_count, 0) + agg.delta
                    END
                )
            )
            FROM agg
            WHERE ac.id = agg.id
              AND NOT EXISTS (SELECT 1 FROM public.addsactive aa WHERE aa.id = agg.id)
        $mirror$
        USING p_ad_ids, p_deltas;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_mutual_impressions_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_impressions_batch(UUID[], INT[]) TO service_role;

-- ==============================================================================
-- SECTION 4: UPDATE record_ad_seen TO ROUTE MUTUALS TO SEPARATE COUNTER
-- ==============================================================================

DROP FUNCTION IF EXISTS public.record_ad_seen(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.record_ad_seen(
    p_ad_id UUID,
    p_user_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email_clean TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_today DATE := (timezone('utc'::text, now()))::date;
    v_mutual_targets TEXT[] := '{}'::TEXT[];
    v_existing_mutual_count INT := 0;
    v_existing_paid_count INT := 0;
    v_paid_target INT := 0;
    v_found_active BOOLEAN := FALSE;
    v_is_mutual_view BOOLEAN := FALSE;
    v_new_user_views INT := 0;
    v_mutual_res RECORD;
    v_res RECORD;
BEGIN
    IF p_ad_id IS NULL OR v_email_clean = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'ad_id and user_email are required');
    END IF;

    SELECT
        COALESCE(mutual_targets, '{}'::TEXT[]),
        COALESCE(mutual_impression_count, 0),
        COALESCE(impression_count, 0),
        COALESCE(impressions, 0)
    INTO
        v_mutual_targets,
        v_existing_mutual_count,
        v_existing_paid_count,
        v_paid_target
    FROM public.addsactive
    WHERE id = p_ad_id
    LIMIT 1;

    v_found_active := FOUND;

    IF NOT v_found_active AND to_regclass('public.completed_ads') IS NOT NULL THEN
        SELECT
            COALESCE(mutual_targets, '{}'::TEXT[]),
            COALESCE(mutual_impression_count, 0),
            COALESCE(impression_count, 0),
            COALESCE(impressions, 0)
        INTO
            v_mutual_targets,
            v_existing_mutual_count,
            v_existing_paid_count,
            v_paid_target
        FROM public.completed_ads
        WHERE id = p_ad_id
        LIMIT 1;
    END IF;

    v_is_mutual_view := EXISTS (
        SELECT 1
        FROM unnest(COALESCE(v_mutual_targets, '{}'::TEXT[])) AS mt
        WHERE lower(trim(COALESCE(mt, ''))) = v_email_clean
    );

    -- If ad is no longer active and viewer is not a mutual target, do not increment paid impressions.
    IF NOT v_found_active AND NOT v_is_mutual_view THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_NOT_ACTIVE',
            'error', 'Active campaign not found.',
            'ad_id', p_ad_id
        );
    END IF;

    -- Atomic upsert into ad_impressions returning new view_count so concurrent calls
    -- for the same (ad_id, user_email) can NEVER both observe view_count = 1.
    INSERT INTO public.ad_impressions (ad_id, user_email, view_count, today_view_count, last_viewed_at)
    VALUES (p_ad_id, v_email_clean, 1, 1, now())
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = COALESCE(public.ad_impressions.view_count, 0) + 1,
        today_view_count = CASE
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = v_today
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = now()
    RETURNING view_count INTO v_new_user_views;

    IF v_is_mutual_view THEN
        IF COALESCE(v_new_user_views, 0) = 1 THEN
            SELECT
                new_mutual_impression_count,
                mutual_target_count,
                paid_impression_count,
                paid_target_impressions
            INTO v_mutual_res
            FROM public.increment_ad_mutual_impressions_bulk(p_ad_id, 1)
            LIMIT 1;

            RETURN jsonb_build_object(
                'success', true,
                'ad_id', p_ad_id,
                'is_mutual_view', true,
                'already_seen', false,
                'mutual_impression_count', COALESCE(v_mutual_res.new_mutual_impression_count, v_existing_mutual_count + 1),
                'mutual_target_count', COALESCE(v_mutual_res.mutual_target_count, COALESCE(array_length(v_mutual_targets, 1), 0)),
                'impression_count', COALESCE(v_mutual_res.paid_impression_count, v_existing_paid_count),
                'target_impressions', COALESCE(v_mutual_res.paid_target_impressions, v_paid_target),
                'is_exhausted', false
            );
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'ad_id', p_ad_id,
            'is_mutual_view', true,
            'already_seen', true,
            'mutual_impression_count', v_existing_mutual_count,
            'mutual_target_count', COALESCE(array_length(v_mutual_targets, 1), 0),
            'impression_count', v_existing_paid_count,
            'target_impressions', v_paid_target,
            'is_exhausted', false
        );
    END IF;

    SELECT new_impression_count, target_impressions, is_exhausted
    INTO v_res
    FROM public.increment_ad_impressions_bulk(p_ad_id, 1, NULL)
    LIMIT 1;

    RETURN jsonb_build_object(
        'success', true,
        'ad_id', p_ad_id,
        'is_mutual_view', false,
        'already_seen', false,
        'mutual_impression_count', v_existing_mutual_count,
        'mutual_target_count', COALESCE(array_length(v_mutual_targets, 1), 0),
        'impression_count', COALESCE(v_res.new_impression_count, 0),
        'target_impressions', COALESCE(v_res.target_impressions, 0),
        'is_exhausted', COALESCE(v_res.is_exhausted, false)
    );
END;
$$;

REVOKE ALL ON FUNCTION public.record_ad_seen(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ad_seen(UUID, TEXT) TO service_role;

-- ==============================================================================
-- SECTION 5: HARDEN claim_ad_earning_atomic TO BLOCK MUTUAL TARGET EARNING
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_expected_rate NUMERIC DEFAULT NULL,
    p_device_id TEXT DEFAULT NULL,
    p_skip_ad_counter BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_user_id UUID;
    v_current_bal NUMERIC(12,2);
    v_current_clicks INT;
    v_attention_score NUMERIC(12,4);
    v_current_tier TEXT;
    v_old_level INT;
    v_monetized_val TEXT;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_is_exempt BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;

    v_raw_cpi NUMERIC(12,2);
    v_user_freq_cap INT;
    v_impressions_target INT;
    v_impressions_count INT;
    v_ad_completed BOOLEAN;
    v_ad_paused BOOLEAN;
    v_ad_is_admin BOOLEAN;
    v_ad_created_at TIMESTAMPTZ;
    v_ad_approved_at TIMESTAMPTZ;
    v_sched_start TIMESTAMPTZ;
    v_sched_end TIMESTAMPTZ;
    v_campaign_days INT;
    v_ad_owner_email TEXT;
    v_ad_mutual_targets TEXT[] := '{}'::TEXT[];
    v_ad_category TEXT;
    v_ad_is_bidded BOOLEAN := FALSE;
    v_ad_poll_options JSONB := NULL;
    v_ad_custom_brand TEXT;
    v_ad_custom_sponsor TEXT;
    v_ad_product_name TEXT;

    v_is_platform BOOLEAN := FALSE;
    v_is_future BOOLEAN := FALSE;
    v_dur_ratio NUMERIC := 0;
    v_imp_ratio NUMERIC := 0;
    v_broadening_stage SMALLINT := 0;
    v_is_rollover BOOLEAN := FALSE;
    v_effective_cap INT := 1;
    v_is_expired_platform BOOLEAN := FALSE;
    v_eff_start TIMESTAMPTZ;
    v_eff_end TIMESTAMPTZ;

    v_existing_views INT := NULL;
    v_next_clicks INT;
    v_next_level INT;
    v_next_tier TEXT;
    v_holding_cap NUMERIC(12,2);
    v_earn_rate NUMERIC(12,2) := 0.00;
    v_next_bal NUMERIC(12,2);
    v_net_credited NUMERIC(12,2) := 0.00;
    v_is_capped BOOLEAN := FALSE;
    v_effective_cpi NUMERIC(12,2) := 0.00;
    v_affiliate_credited BOOLEAN := FALSE;
    v_next_monetized TEXT;
    v_next_monetized_bool BOOLEAN := FALSE;
    v_monetization_notified BOOLEAN := FALSE;
    v_atw_notified BOOLEAN := FALSE;
    v_inserted_rows INT := 0;
    v_updated_ad RECORD;
    v_is_exhausted BOOLEAN := FALSE;

    v_owner_biz_name TEXT;
    v_owner_first_name TEXT;
    v_owner_username TEXT;
    v_brand_name TEXT := 'Advertiser';
    v_category_key TEXT := 'business';
    v_category_label TEXT := 'Business';
    v_is_bidded BOOLEAN := FALSE;
    v_is_poll BOOLEAN := FALSE;
    v_source_kind TEXT := 'ad';
    v_source_label TEXT := 'Ad View';
    v_tx_ref TEXT := NULL;
    v_description TEXT;
    v_earning_meta JSONB := '{}'::jsonb;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_USER', 'error', 'Invalid user identity.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_DEACTIVATED', 'error', 'Account is deactivated.');
    END IF;

    SELECT
        id,
        COALESCE(balance, 0),
        COALESCE(monetization_clicks, 0),
        COALESCE(attention_worth_score, 0.1000),
        COALESCE(atw_tier, 'ATW1'),
        lower(COALESCE(monetized::TEXT, 'false')),
        COALESCE(is_affiliate, FALSE),
        COALESCE(is_career, FALSE),
        COALESCE(has_cancelled_monetization, FALSE),
        suspended_until
    INTO
        v_user_id,
        v_current_bal,
        v_current_clicks,
        v_attention_score,
        v_current_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_has_cancelled,
        v_suspended_until
    FROM public.users
    WHERE email = v_email_lower
    ORDER BY created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found.');
    END IF;

    IF v_suspended_until IS NOT NULL AND v_suspended_until > now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently suspended.',
            'suspended_until', v_suspended_until
        );
    END IF;

    v_is_exempt := (
        v_is_affiliate
        OR v_is_career
        OR v_email_lower IN ('admin@paayh.com', 'support@paayh.com')
    );

    v_is_monetized := (
        NOT COALESCE(v_has_cancelled, FALSE)
        AND (
            v_monetized_val IN ('true', 'yes', '1', 't')
            OR v_current_clicks >= 500
            OR v_is_exempt
        )
    );

    IF NOT v_is_monetized THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MONETIZATION_REQUIRED',
            'error', 'Account is not yet monetized.',
            'monetized', false,
            'has_cancelled_monetization', v_has_cancelled
        );
    END IF;

    v_old_level := public.compute_atw_level(v_current_clicks, v_attention_score, v_current_tier);

    SELECT
        cost_per_impression,
        COALESCE(user_frequency_cap, 1),
        COALESCE(impressions, 0),
        COALESCE(impression_count, 0),
        (completed_at IS NOT NULL),
        COALESCE(is_paused, FALSE),
        COALESCE(is_admin_post, FALSE),
        created_at,
        approved_at,
        scheduled_start_at,
        scheduled_end_at,
        COALESCE(campaign_days, 1),
        user_email,
        COALESCE(mutual_targets, '{}'::TEXT[]),
        ad_type,
        COALESCE(is_bidded, FALSE),
        poll_options,
        custom_brand_name,
        custom_sponsor_name,
        product_name
    INTO
        v_raw_cpi,
        v_user_freq_cap,
        v_impressions_target,
        v_impressions_count,
        v_ad_completed,
        v_ad_paused,
        v_ad_is_admin,
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_ad_owner_email,
        v_ad_mutual_targets,
        v_ad_category,
        v_ad_is_bidded,
        v_ad_poll_options,
        v_ad_custom_brand,
        v_ad_custom_sponsor,
        v_ad_product_name
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_NOT_FOUND', 'error', 'Ad campaign is not active or does not exist.');
    END IF;

    IF v_ad_is_admin OR COALESCE(v_raw_cpi, 0) <= 0 OR COALESCE(v_impressions_target, 0) <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    IF v_ad_owner_email IS NOT NULL AND lower(trim(v_ad_owner_email)) = v_email_lower THEN
        RETURN jsonb_build_object('success', false, 'code', 'SELF_EARN_FORBIDDEN', 'error', 'You cannot earn from your own campaign.');
    END IF;

    -- Server-side mutual guard: mutual targets receive free mutual delivery and NEVER earn from paid budget
    IF EXISTS (
        SELECT 1
        FROM unnest(COALESCE(v_ad_mutual_targets, '{}'::TEXT[])) AS mt
        WHERE lower(trim(COALESCE(mt, ''))) = v_email_lower
    ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MUTUAL_AD_NOT_EARNABLE',
            'error', 'Mutual ads do not pay earning rewards.'
        );
    END IF;

    SELECT
        rs.is_platform_post,
        rs.is_scheduled_future,
        rs.duration_ratio,
        rs.impression_ratio,
        rs.broadening_stage,
        rs.is_rollover,
        rs.effective_user_cap,
        rs.is_expired_platform,
        rs.effective_start_at,
        rs.effective_end_at
    INTO
        v_is_platform,
        v_is_future,
        v_dur_ratio,
        v_imp_ratio,
        v_broadening_stage,
        v_is_rollover,
        v_effective_cap,
        v_is_expired_platform,
        v_eff_start,
        v_eff_end
    FROM public.get_campaign_rollover_state(
        v_ad_created_at,
        v_ad_approved_at,
        v_sched_start,
        v_sched_end,
        v_campaign_days,
        v_impressions_target,
        v_impressions_count,
        v_raw_cpi,
        v_ad_is_admin,
        v_user_freq_cap,
        now()
    ) rs;

    IF v_is_platform THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    IF v_ad_completed
       OR v_ad_paused
       OR v_is_future
       OR v_is_expired_platform
       OR (v_impressions_target > 0 AND v_impressions_count >= v_impressions_target) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_COMPLETED',
            'error', 'Campaign has finished, is paused, or is outside its active schedule.'
        );
    END IF;

    SELECT COALESCE(view_count, 0)
    INTO v_existing_views
    FROM public.ad_impressions
    WHERE ad_id = p_ad_id
      AND user_email = v_email_lower
    FOR UPDATE;

    IF FOUND AND v_existing_views >= v_effective_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'FREQUENCY_CAP_REACHED',
            'error', 'Frequency cap reached for this campaign.',
            'views', v_existing_views,
            'views_used', v_existing_views,
            'cap', v_effective_cap,
            'max_views', v_effective_cap,
            'is_rollover', v_is_rollover,
            'broadening_stage', v_broadening_stage
        );
    END IF;

    IF NOT COALESCE(p_skip_ad_counter, FALSE) THEN
        UPDATE public.addsactive
        SET
            impression_count = COALESCE(impression_count, 0) + 1,
            is_rollover = v_is_rollover,
            broadening_stage = GREATEST(COALESCE(broadening_stage, 0), v_broadening_stage),
            rollover_started_at = CASE
                WHEN v_is_rollover THEN COALESCE(rollover_started_at, now())
                ELSE rollover_started_at
            END,
            completed_at = CASE
                WHEN (impressions > 0 AND (COALESCE(impression_count, 0) + 1) >= impressions) THEN now()
                ELSE completed_at
            END
        WHERE id = p_ad_id
          AND completed_at IS NULL
          AND (is_paused IS NULL OR is_paused = FALSE)
          AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
        RETURNING * INTO v_updated_ad;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished, is paused, or reached its impression budget.'
            );
        END IF;

        v_is_exhausted := (v_updated_ad.completed_at IS NOT NULL);
        IF v_is_exhausted THEN
            PERFORM public.archive_completed_ad(p_ad_id);
        END IF;
    END IF;

    v_next_clicks := v_current_clicks + 1;
    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;
    v_holding_cap := CASE WHEN v_is_exempt THEN 999999999.00 ELSE (v_next_level * 30000.00)::NUMERIC(12,2) END;

    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 15.00));
    IF p_expected_rate IS NOT NULL AND p_expected_rate > 0 THEN
        v_earn_rate := LEAST(ROUND((v_raw_cpi * 0.85)::numeric, 2), ROUND(p_expected_rate::numeric, 2));
    ELSE
        v_earn_rate := ROUND((v_raw_cpi * 0.51)::numeric, 2);
    END IF;

    IF v_current_bal >= v_holding_cap THEN
        v_is_capped := TRUE;
        v_next_bal := v_current_bal;
        v_net_credited := 0.00;
    ELSE
        v_next_bal := LEAST(v_holding_cap, ROUND((v_current_bal + v_earn_rate)::numeric, 2));
        v_net_credited := GREATEST(0.00, ROUND((v_next_bal - v_current_bal)::numeric, 2));
        v_is_capped := (v_next_bal >= v_holding_cap AND v_net_credited < v_earn_rate);
    END IF;

    INSERT INTO public.ad_impressions (ad_id, user_email, view_count, today_view_count, last_viewed_at)
    VALUES (p_ad_id, v_email_lower, 1, 1, now())
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = COALESCE(public.ad_impressions.view_count, 0) + 1,
        today_view_count = CASE
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = (timezone('utc'::text, now()))::date
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = now();

    v_next_monetized_bool := (NOT v_has_cancelled AND (v_is_monetized OR v_next_clicks >= 500));
    v_next_monetized := CASE WHEN v_next_monetized_bool THEN 'true' ELSE 'false' END;

    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
        last_active_at = now()
    WHERE id = v_user_id;

    IF v_net_credited > 0 AND to_regclass('public.payments') IS NOT NULL THEN
        v_is_bidded := COALESCE(v_ad_is_bidded, FALSE);
        IF NOT v_is_bidded AND to_regclass('public.bidded_ads') IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1 FROM public.bidded_ads ba
                WHERE ba.ad_id = p_ad_id AND COALESCE(ba.is_active, TRUE) = TRUE
            ) INTO v_is_bidded;
        END IF;

        v_is_poll := (
            v_ad_poll_options IS NOT NULL
            AND jsonb_typeof(v_ad_poll_options) = 'array'
            AND jsonb_array_length(v_ad_poll_options) >= 2
        );
        IF NOT v_is_poll AND to_regclass('public.ad_poll_votes') IS NOT NULL THEN
            SELECT EXISTS (
                SELECT 1 FROM public.ad_poll_votes pv
                WHERE pv.ad_id = p_ad_id AND pv.user_email = v_email_lower
            ) INTO v_is_poll;
        END IF;

        IF v_ad_owner_email IS NOT NULL AND trim(v_ad_owner_email) <> '' THEN
            SELECT business_name, "firstName", username
            INTO v_owner_biz_name, v_owner_first_name, v_owner_username
            FROM public.users
            WHERE email = lower(trim(v_ad_owner_email))
            LIMIT 1;
        END IF;

        v_brand_name := COALESCE(
            NULLIF(CASE WHEN COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_ad_custom_brand, '') NOT LIKE 'enc:v2:%' THEN trim(v_ad_custom_brand) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_ad_custom_sponsor, '') NOT LIKE 'enc:v2:%' THEN trim(v_ad_custom_sponsor) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_owner_biz_name, '') NOT LIKE 'enc:v2:%' THEN trim(v_owner_biz_name) ELSE '' END, ''),
            NULLIF(CASE WHEN COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v1:%' AND COALESCE(v_owner_first_name, '') NOT LIKE 'enc:v2:%' THEN trim(v_owner_first_name) ELSE '' END, ''),
            NULLIF(regexp_replace(trim(COALESCE(v_owner_username, '')), '^@+', ''), ''),
            NULLIF(trim(COALESCE(v_ad_product_name, '')), ''),
            CASE WHEN v_ad_is_admin THEN 'Paayh' ELSE 'Advertiser' END
        );

        v_category_key := COALESCE(NULLIF(lower(trim(COALESCE(v_ad_category, ''))), ''), 'business');
        v_category_label := CASE v_category_key
            WHEN 'individual' THEN 'Individual'
            WHEN 'creators_and_artist' THEN 'Creators and Artist'
            WHEN 'business' THEN 'Business'
            WHEN 'product_sales' THEN 'Product Sales'
            WHEN 'government' THEN 'Government'
            WHEN 'politics' THEN 'Politics'
            WHEN 'religion' THEN 'Religion (Legacy)'
            ELSE initcap(replace(v_category_key, '_', ' '))
        END;

        IF v_is_bidded AND v_is_poll THEN
            v_source_kind := 'bidded_poll';
            v_source_label := 'Bidded Ad • From Poll';
        ELSIF v_is_bidded THEN
            v_source_kind := 'bidded_ad';
            v_source_label := 'Bidded Ad';
        ELSIF v_is_poll THEN
            v_source_kind := 'poll';
            v_source_label := 'From Poll';
        ELSE
            v_source_kind := 'ad';
            v_source_label := 'Ad View';
        END IF;

        v_tx_ref := 'earn_' || replace(gen_random_uuid()::text, '-', '');
        v_description := 'Earned from ' || v_brand_name || ' (' || v_category_label || ' • ' || v_source_label || ')';
        v_earning_meta := jsonb_build_object(
            'ad_id', p_ad_id::TEXT,
            'transaction_id', v_tx_ref,
            'brand_name', v_brand_name,
            'advertiser_email', lower(trim(COALESCE(v_ad_owner_email, ''))),
            'ad_category', v_category_key,
            'ad_category_label', v_category_label,
            'is_bidded', v_is_bidded,
            'is_poll', v_is_poll,
            'earning_source', v_source_kind,
            'earning_source_label', v_source_label,
            'raw_cpi', v_raw_cpi,
            'gross_amount', v_net_credited
        );

        BEGIN
            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_email_lower, v_tx_ref, v_net_credited, 'NGN', 'success', 'earning', v_description, v_earning_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_monetized_bool
       AND v_next_clicks >= 500
       AND (NOT v_is_monetized OR v_current_clicks < 500 OR v_next_clicks = 500)
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'Monetization Unlocked! Welcome to ATW1',
            'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'Monetization Unlocked! Welcome to ATW1'
              AND n.created_at >= now() - INTERVAL '7 days'
        );
        GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;
        v_monetization_notified := (v_inserted_rows > 0);
    END IF;

    IF NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_level >= 2
       AND v_next_level > v_old_level
       AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message)
        SELECT
            v_email_lower,
            'ATW Level Upgraded to ' || v_next_tier,
            'Congratulations! Your ATW level has increased to ' || v_next_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(v_next_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.'
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email_lower
              AND n.title = 'ATW Level Upgraded to ' || v_next_tier
              AND n.created_at >= now() - INTERVAL '180 days'
        );
        GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;
        v_atw_notified := (v_inserted_rows > 0);
    END IF;

    IF v_is_monetized AND v_net_credited > 0 AND v_earn_rate > 0 THEN
        v_effective_cpi := ROUND(v_raw_cpi * (v_net_credited / v_earn_rate), 2);
        IF v_effective_cpi > 0 THEN
            PERFORM public.credit_affiliate_platform_share_atomic(v_effective_cpi, p_ad_id::TEXT, v_email_lower);
            v_affiliate_credited := TRUE;
        END IF;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'CLAIMED',
        'new_balance', v_next_bal,
        'credited', v_net_credited,
        'net_credited', v_net_credited,
        'raw_cpi', v_raw_cpi,
        'affiliate_credited', v_affiliate_credited,
        'is_capped', v_is_capped,
        'holding_cap', v_holding_cap,
        'clicks', v_next_clicks,
        'atw_tier', v_next_tier,
        'atw_level', v_next_level,
        'prev_atw_tier', v_current_tier,
        'prev_monetized', v_is_monetized,
        'is_monetized', v_next_monetized_bool,
        'monetized', v_next_monetized_bool,
        'has_cancelled_monetization', v_has_cancelled,
        'attention_worth_score', v_attention_score,
        'monetization_notified', v_monetization_notified,
        'atw_notified', v_atw_notified,
        'is_exhausted', v_is_exhausted,
        'views_used', COALESCE(v_existing_views, 0) + 1,
        'max_views', v_effective_cap,
        'effective_user_cap', v_effective_cap,
        'is_rollover', v_is_rollover,
        'broadening_stage', v_broadening_stage,
        'transaction_reference', v_tx_ref,
        'earning_metadata', v_earning_meta
    );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN) TO service_role;

COMMIT;
