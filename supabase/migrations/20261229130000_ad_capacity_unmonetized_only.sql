-- ==============================================================================
-- Migration: 20261229130000_ad_capacity_unmonetized_only.sql
-- Purpose:
--   Add unmonetized-only audience rollups to `refresh_ad_capacity_stats()` in the
--   EXACT same single scan / TABLESAMPLE pass (zero extra table scan at 500M+ users)
--   and add `p_unmonetized_only BOOLEAN DEFAULT FALSE` to `get_ad_capacity_counts(...)`
--   so Ad Credit location reach advice reflects unmonetized-only capacity.
--
--   LOCAL MIGRATION FILE ONLY — apply manually after staging verification.
-- ==============================================================================

BEGIN;

-- 1. Single-pass refresh computing both ALL active users and UNMONETIZED-ONLY active users
CREATE OR REPLACE FUNCTION public.refresh_ad_capacity_stats()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_lock_acquired BOOLEAN;
    v_reltuples BIGINT := 0;
    v_is_sampled BOOLEAN := FALSE;
    v_sample_pct NUMERIC := 100.0;
    v_scale NUMERIC := 1.0;
    v_cutoff TIMESTAMPTZ := timezone('utc'::text, now()) - INTERVAL '45 days';
    v_run_at TIMESTAMPTZ := timezone('utc'::text, now());
    v_global_est BIGINT := 0;
    v_unmon_global_est BIGINT := 0;
BEGIN
    v_lock_acquired := pg_try_advisory_xact_lock(hashtext('refresh_ad_capacity_stats_v1'));
    IF NOT v_lock_acquired THEN
        RETURN jsonb_build_object('success', true, 'skipped', true, 'reason', 'ALREADY_REFRESHING');
    END IF;

    SELECT GREATEST(0, COALESCE(c.reltuples, 0))::BIGINT
    INTO v_reltuples
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'users';

    IF v_reltuples > 250000 THEN
        v_is_sampled := TRUE;
        v_sample_pct := GREATEST(0.02, LEAST(25.0, ROUND((100000.0 / GREATEST(1.0, v_reltuples::NUMERIC)) * 100.0, 4)));
        v_scale := 100.0 / v_sample_pct;
    END IF;

    CREATE TEMP TABLE IF NOT EXISTS _ad_cap_sample (
        country_norm TEXT,
        state_norm TEXT,
        gender_norm TEXT,
        interest TEXT[],
        industry TEXT[],
        is_unmonetized BOOLEAN
    ) ON COMMIT DROP;

    TRUNCATE _ad_cap_sample;

    IF v_is_sampled THEN
        EXECUTE format(
            'INSERT INTO _ad_cap_sample (country_norm, state_norm, gender_norm, interest, industry, is_unmonetized)
             SELECT
                 NULLIF(lower(trim(country)), ''''),
                 NULLIF(lower(trim(state)), ''''),
                 NULLIF(lower(trim(gender)), ''''),
                 interest,
                 industry,
                 NOT (
                     lower(trim(COALESCE(monetized::TEXT, ''''))) IN (''true'', ''yes'', ''1'', ''t'')
                     OR COALESCE(monetization_clicks, 0) >= 500
                 )
             FROM public.users TABLESAMPLE SYSTEM (%s)
             WHERE ad_account_status IS DISTINCT FROM ''deactivated''
               AND (last_active_at >= $1 OR (last_active_at IS NULL AND created_at >= $1))',
            v_sample_pct
        ) USING v_cutoff;
    ELSE
        INSERT INTO _ad_cap_sample (country_norm, state_norm, gender_norm, interest, industry, is_unmonetized)
        SELECT
            NULLIF(lower(trim(country)), ''),
            NULLIF(lower(trim(state)), ''),
            NULLIF(lower(trim(gender)), ''),
            interest,
            industry,
            NOT (
                lower(trim(COALESCE(monetized::TEXT, ''))) IN ('true', 'yes', '1', 't')
                OR COALESCE(monetization_clicks, 0) >= 500
            )
        FROM public.users
        WHERE ad_account_status IS DISTINCT FROM 'deactivated'
          AND (last_active_at >= v_cutoff OR (last_active_at IS NULL AND created_at >= v_cutoff));
    END IF;

    SELECT
        ROUND(COUNT(*) * v_scale)::BIGINT,
        ROUND(COUNT(*) FILTER (WHERE is_unmonetized) * v_scale)::BIGINT
    INTO v_global_est, v_unmon_global_est
    FROM _ad_cap_sample;

    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    VALUES
        ('global', 'all', COALESCE(v_global_est, 0), v_is_sampled, v_run_at),
        ('unmon_global', 'all', COALESCE(v_unmon_global_est, 0), v_is_sampled, v_run_at)
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET
        estimated_users = EXCLUDED.estimated_users,
        is_sampled = EXCLUDED.is_sampled,
        updated_at = EXCLUDED.updated_at;

    -- Country rollup (all + unmonetized)
    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'country', country_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM _ad_cap_sample
    WHERE country_norm IS NOT NULL AND length(country_norm) <= 80
    GROUP BY country_norm
    UNION ALL
    SELECT 'unmon_country', country_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM _ad_cap_sample
    WHERE is_unmonetized AND country_norm IS NOT NULL AND length(country_norm) <= 80
    GROUP BY country_norm
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET
        estimated_users = EXCLUDED.estimated_users,
        is_sampled = EXCLUDED.is_sampled,
        updated_at = EXCLUDED.updated_at;

    -- Gender rollup (all + unmonetized)
    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'gender', gender_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM _ad_cap_sample
    WHERE gender_norm IS NOT NULL AND length(gender_norm) <= 40
    GROUP BY gender_norm
    UNION ALL
    SELECT 'unmon_gender', gender_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM _ad_cap_sample
    WHERE is_unmonetized AND gender_norm IS NOT NULL AND length(gender_norm) <= 40
    GROUP BY gender_norm
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET
        estimated_users = EXCLUDED.estimated_users,
        is_sampled = EXCLUDED.is_sampled,
        updated_at = EXCLUDED.updated_at;

    -- Country + Gender rollup (all + unmonetized)
    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'country_gender', country_norm || '|' || gender_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM _ad_cap_sample
    WHERE country_norm IS NOT NULL AND gender_norm IS NOT NULL
      AND length(country_norm) <= 80 AND length(gender_norm) <= 40
    GROUP BY country_norm, gender_norm
    UNION ALL
    SELECT 'unmon_country_gender', country_norm || '|' || gender_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM _ad_cap_sample
    WHERE is_unmonetized AND country_norm IS NOT NULL AND gender_norm IS NOT NULL
      AND length(country_norm) <= 80 AND length(gender_norm) <= 40
    GROUP BY country_norm, gender_norm
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET
        estimated_users = EXCLUDED.estimated_users,
        is_sampled = EXCLUDED.is_sampled,
        updated_at = EXCLUDED.updated_at;

    -- Country + State rollup (all + unmonetized)
    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'country_state', country_norm || '|' || state_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM _ad_cap_sample
    WHERE country_norm IS NOT NULL AND state_norm IS NOT NULL
      AND length(country_norm) <= 80 AND length(state_norm) <= 80
    GROUP BY country_norm, state_norm
    ORDER BY COUNT(*) DESC
    LIMIT CASE WHEN v_is_sampled THEN 3000 ELSE NULL END
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET
        estimated_users = EXCLUDED.estimated_users,
        is_sampled = EXCLUDED.is_sampled,
        updated_at = EXCLUDED.updated_at;

    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'unmon_country_state', country_norm || '|' || state_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM _ad_cap_sample
    WHERE is_unmonetized AND country_norm IS NOT NULL AND state_norm IS NOT NULL
      AND length(country_norm) <= 80 AND length(state_norm) <= 80
    GROUP BY country_norm, state_norm
    ORDER BY COUNT(*) DESC
    LIMIT CASE WHEN v_is_sampled THEN 3000 ELSE NULL END
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET
        estimated_users = EXCLUDED.estimated_users,
        is_sampled = EXCLUDED.is_sampled,
        updated_at = EXCLUDED.updated_at;

    -- Interest rollup (global & country, all + unmonetized)
    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'interest', tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM (
        SELECT DISTINCT ON (ctid, tok) tok
        FROM (
            SELECT ctid, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(interest, ARRAY[]::TEXT[])) AS u_tok
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY tok
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET estimated_users = EXCLUDED.estimated_users, is_sampled = EXCLUDED.is_sampled, updated_at = EXCLUDED.updated_at;

    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'unmon_interest', tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM (
        SELECT DISTINCT ON (ctid, tok) tok
        FROM (
            SELECT ctid, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(interest, ARRAY[]::TEXT[])) AS u_tok
            WHERE is_unmonetized
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY tok
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET estimated_users = EXCLUDED.estimated_users, is_sampled = EXCLUDED.is_sampled, updated_at = EXCLUDED.updated_at;

    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'country_interest', country_norm || '|' || tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM (
        SELECT DISTINCT ON (ctid, country_norm, tok) country_norm, tok
        FROM (
            SELECT ctid, country_norm, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(interest, ARRAY[]::TEXT[])) AS u_tok
            WHERE country_norm IS NOT NULL AND length(country_norm) <= 80
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY country_norm, tok
    ORDER BY COUNT(*) DESC
    LIMIT 5000
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET estimated_users = EXCLUDED.estimated_users, is_sampled = EXCLUDED.is_sampled, updated_at = EXCLUDED.updated_at;

    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'unmon_country_interest', country_norm || '|' || tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM (
        SELECT DISTINCT ON (ctid, country_norm, tok) country_norm, tok
        FROM (
            SELECT ctid, country_norm, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(interest, ARRAY[]::TEXT[])) AS u_tok
            WHERE is_unmonetized AND country_norm IS NOT NULL AND length(country_norm) <= 80
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY country_norm, tok
    ORDER BY COUNT(*) DESC
    LIMIT 5000
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET estimated_users = EXCLUDED.estimated_users, is_sampled = EXCLUDED.is_sampled, updated_at = EXCLUDED.updated_at;

    -- Industry rollup (global & country, all + unmonetized)
    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'industry', tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM (
        SELECT DISTINCT ON (ctid, tok) tok
        FROM (
            SELECT ctid, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(industry, ARRAY[]::TEXT[])) AS u_tok
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY tok
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET estimated_users = EXCLUDED.estimated_users, is_sampled = EXCLUDED.is_sampled, updated_at = EXCLUDED.updated_at;

    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'unmon_industry', tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM (
        SELECT DISTINCT ON (ctid, tok) tok
        FROM (
            SELECT ctid, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(industry, ARRAY[]::TEXT[])) AS u_tok
            WHERE is_unmonetized
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY tok
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET estimated_users = EXCLUDED.estimated_users, is_sampled = EXCLUDED.is_sampled, updated_at = EXCLUDED.updated_at;

    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'country_industry', country_norm || '|' || tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM (
        SELECT DISTINCT ON (ctid, country_norm, tok) country_norm, tok
        FROM (
            SELECT ctid, country_norm, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(industry, ARRAY[]::TEXT[])) AS u_tok
            WHERE country_norm IS NOT NULL AND length(country_norm) <= 80
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY country_norm, tok
    ORDER BY COUNT(*) DESC
    LIMIT 5000
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET estimated_users = EXCLUDED.estimated_users, is_sampled = EXCLUDED.is_sampled, updated_at = EXCLUDED.updated_at;

    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT 'unmon_country_industry', country_norm || '|' || tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled, v_run_at
    FROM (
        SELECT DISTINCT ON (ctid, country_norm, tok) country_norm, tok
        FROM (
            SELECT ctid, country_norm, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(industry, ARRAY[]::TEXT[])) AS u_tok
            WHERE is_unmonetized AND country_norm IS NOT NULL AND length(country_norm) <= 80
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY country_norm, tok
    ORDER BY COUNT(*) DESC
    LIMIT 5000
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET estimated_users = EXCLUDED.estimated_users, is_sampled = EXCLUDED.is_sampled, updated_at = EXCLUDED.updated_at;

    DELETE FROM public.ad_capacity_stats WHERE updated_at < v_run_at;

    RETURN jsonb_build_object(
        'success', true,
        'skipped', false,
        'sampled', v_is_sampled,
        'sample_pct', v_sample_pct,
        'global_users', COALESCE(v_global_est, 0),
        'unmonetized_global_users', COALESCE(v_unmon_global_est, 0),
        'refreshed_at', v_run_at
    );
END;
$$;

-- 2. Replace 8-arg get_ad_capacity_counts with 9-arg signature (avoids PGRST203 overload ambiguity)
DROP FUNCTION IF EXISTS public.get_ad_capacity_counts(
    TEXT, TEXT, TEXT, TEXT[], TEXT[], TEXT[], TEXT[], TEXT[]
);

CREATE OR REPLACE FUNCTION public.get_ad_capacity_counts(
    p_country TEXT DEFAULT NULL,
    p_state TEXT DEFAULT NULL,
    p_gender TEXT DEFAULT NULL,
    p_interest TEXT[] DEFAULT NULL,
    p_industry TEXT[] DEFAULT NULL,
    p_lifestyle TEXT[] DEFAULT NULL,
    p_behavior TEXT[] DEFAULT NULL,
    p_personality TEXT[] DEFAULT NULL,
    p_unmonetized_only BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_country TEXT := NULLIF(lower(trim(COALESCE(p_country, ''))), '');
    v_state TEXT := NULLIF(lower(trim(COALESCE(p_state, ''))), '');
    v_gender TEXT := NULLIF(lower(trim(COALESCE(p_gender, ''))), '');
    v_prefix TEXT := CASE WHEN COALESCE(p_unmonetized_only, FALSE) THEN 'unmon_' ELSE '' END;
    v_global BIGINT := 0;
    v_country_users BIGINT := 0;
    v_strict_users BIGINT := 0;
    v_sampled BOOLEAN := FALSE;
    v_updated_at TIMESTAMPTZ := NULL;
    v_stats_found BOOLEAN := FALSE;
    v_gender_users BIGINT := NULL;
    v_state_users BIGINT := NULL;
    v_tok_sum BIGINT := 0;
    v_has_fine_array BOOLEAN := FALSE;
BEGIN
    SELECT estimated_users, is_sampled, updated_at
    INTO v_global, v_sampled, v_updated_at
    FROM public.ad_capacity_stats
    WHERE scope_type = v_prefix || 'global' AND scope_key = 'all';
    v_stats_found := FOUND;

    IF NOT v_stats_found
       OR v_updated_at IS NULL
       OR v_updated_at < timezone('utc'::text, now()) - INTERVAL '6 hours'
       OR (COALESCE(v_global, 0) < 1000 AND v_updated_at < timezone('utc'::text, now()) - INTERVAL '15 seconds')
    THEN
        PERFORM public.refresh_ad_capacity_stats();
        SELECT estimated_users, is_sampled, updated_at
        INTO v_global, v_sampled, v_updated_at
        FROM public.ad_capacity_stats
        WHERE scope_type = v_prefix || 'global' AND scope_key = 'all';
    END IF;

    v_global := GREATEST(0, COALESCE(v_global, 0));

    -- Country pool
    IF v_country IS NULL THEN
        v_country_users := v_global;
    ELSE
        SELECT estimated_users
        INTO v_country_users
        FROM public.ad_capacity_stats
        WHERE scope_type = v_prefix || 'country' AND scope_key = v_country;

        IF NOT FOUND THEN
            v_country_users := 0;
        END IF;
    END IF;

    v_strict_users := v_country_users;

    -- Gender slice
    IF v_gender IS NOT NULL THEN
        IF v_country IS NOT NULL THEN
            SELECT estimated_users
            INTO v_gender_users
            FROM public.ad_capacity_stats
            WHERE scope_type = v_prefix || 'country_gender' AND scope_key = (v_country || '|' || v_gender);
        ELSE
            SELECT estimated_users
            INTO v_gender_users
            FROM public.ad_capacity_stats
            WHERE scope_type = v_prefix || 'gender' AND scope_key = v_gender;
        END IF;

        IF FOUND THEN
            v_strict_users := LEAST(v_strict_users, GREATEST(0, v_gender_users));
        ELSE
            v_strict_users := 0;
        END IF;
    END IF;

    -- State slice
    IF v_state IS NOT NULL THEN
        IF v_country IS NOT NULL THEN
            SELECT estimated_users
            INTO v_state_users
            FROM public.ad_capacity_stats
            WHERE scope_type = v_prefix || 'country_state' AND scope_key = (v_country || '|' || v_state);
        END IF;

        IF FOUND AND v_state_users IS NOT NULL THEN
            IF v_gender IS NOT NULL AND v_country_users > 0 THEN
                v_strict_users := ROUND(v_strict_users::NUMERIC * (v_state_users::NUMERIC / v_country_users::NUMERIC))::BIGINT;
            ELSE
                v_strict_users := LEAST(v_strict_users, GREATEST(0, v_state_users));
            END IF;
        ELSE
            IF NOT v_sampled AND v_country IS NOT NULL THEN
                v_strict_users := 0;
            ELSE
                v_strict_users := FLOOR(v_strict_users * 0.18)::BIGINT;
            END IF;
        END IF;
    END IF;

    -- Interest slice
    IF p_interest IS NOT NULL AND cardinality(p_interest) > 0 THEN
        SELECT COALESCE(SUM(s.estimated_users), 0)::BIGINT
        INTO v_tok_sum
        FROM public.ad_capacity_stats s
        WHERE s.scope_type = CASE WHEN v_country IS NOT NULL THEN v_prefix || 'country_interest' ELSE v_prefix || 'interest' END
          AND s.scope_key IN (
              SELECT DISTINCT CASE WHEN v_country IS NOT NULL THEN v_country || '|' || lower(trim(t)) ELSE lower(trim(t)) END
              FROM unnest(p_interest) AS t
              WHERE trim(t) <> '' AND length(trim(t)) <= 80
              LIMIT 10
          );

        IF v_country_users > 0 THEN
            v_strict_users := LEAST(
                v_strict_users,
                ROUND(v_strict_users::NUMERIC * LEAST(1.0, v_tok_sum::NUMERIC / GREATEST(1, v_country_users)::NUMERIC))::BIGINT
            );
        ELSE
            v_strict_users := 0;
        END IF;
    END IF;

    -- Industry slice
    IF p_industry IS NOT NULL AND cardinality(p_industry) > 0 THEN
        SELECT COALESCE(SUM(s.estimated_users), 0)::BIGINT
        INTO v_tok_sum
        FROM public.ad_capacity_stats s
        WHERE s.scope_type = CASE WHEN v_country IS NOT NULL THEN v_prefix || 'country_industry' ELSE v_prefix || 'industry' END
          AND s.scope_key IN (
              SELECT DISTINCT CASE WHEN v_country IS NOT NULL THEN v_country || '|' || lower(trim(t)) ELSE lower(trim(t)) END
              FROM unnest(p_industry) AS t
              WHERE trim(t) <> '' AND length(trim(t)) <= 80
              LIMIT 10
          );

        IF v_country_users > 0 THEN
            v_strict_users := LEAST(
                v_strict_users,
                ROUND(v_strict_users::NUMERIC * LEAST(1.0, v_tok_sum::NUMERIC / GREATEST(1, v_country_users)::NUMERIC))::BIGINT
            );
        ELSE
            v_strict_users := 0;
        END IF;
    END IF;

    v_has_fine_array := (
        (p_lifestyle IS NOT NULL AND cardinality(p_lifestyle) > 0)
        OR (p_behavior IS NOT NULL AND cardinality(p_behavior) > 0)
        OR (p_personality IS NOT NULL AND cardinality(p_personality) > 0)
    );
    IF v_has_fine_array THEN
        v_strict_users := FLOOR(v_strict_users * 0.35)::BIGINT;
    END IF;

    RETURN jsonb_build_object(
        'available', true,
        'unmonetized_only', COALESCE(p_unmonetized_only, FALSE),
        'global_users', v_global,
        'country_users', v_country_users,
        'strict_users', GREATEST(0, v_strict_users),
        'sampled', v_sampled,
        'updated_at', v_updated_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_ad_capacity_stats() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_ad_capacity_stats() TO service_role;

REVOKE ALL ON FUNCTION public.get_ad_capacity_counts(TEXT, TEXT, TEXT, TEXT[], TEXT[], TEXT[], TEXT[], TEXT[], BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_ad_capacity_counts(TEXT, TEXT, TEXT, TEXT[], TEXT[], TEXT[], TEXT[], TEXT[], BOOLEAN) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
