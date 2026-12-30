-- ==============================================================================
-- Migration: 20261230000000_optimize_disk_io_capacity_stats_and_cron.sql
-- Purpose:
--   Eliminate the #1 and #2 Disk IO / WAL burners found in production
--   `extensions.pg_stat_statements` on udgaognmnfsiwvvqvxdq:
--     1. `public.refresh_ad_capacity_stats()` — previously rewrote every row
--        unconditionally on every run (175.8 MB WAL, 72k dirtied blocks,
--        326k UPDATEs, 2,376 autovacuums for a 143-row table).
--        Now computes into `_ad_cap_next` and applies ONLY changed/new/deleted
--        rows (0 writes, 0 WAL, 0 autovacuum when counts haven't changed).
--     2. Excessive `pg_cron` job frequency logging into `cron.job_run_details`
--        (~51.5 MB WAL across 14k+ runs):
--        - `backfill-hot-table-user-ids` (already caught up, cursors NULL):
--          every 10m (144/day) -> daily (0 4 * * *)
--        - `prune-ephemeral-operational-tables`:
--          every 15m (96/day) -> hourly (7 * * * *)
--        - `refresh-ad-capacity-stats`:
--          every 30m (48/day) -> hourly (15 * * * *)
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.refresh_ad_capacity_stats()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = pg_catalog, public, pg_temp
AS $function$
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
    v_changed_rows BIGINT := 0;
    v_deleted_rows BIGINT := 0;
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

    CREATE TEMP TABLE IF NOT EXISTS _ad_cap_next (
        scope_type TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        estimated_users BIGINT NOT NULL,
        is_sampled BOOLEAN NOT NULL,
        PRIMARY KEY (scope_type, scope_key)
    ) ON COMMIT DROP;

    TRUNCATE _ad_cap_sample;
    TRUNCATE _ad_cap_next;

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

    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    VALUES
        ('global', 'all', COALESCE(v_global_est, 0), v_is_sampled),
        ('unmon_global', 'all', COALESCE(v_unmon_global_est, 0), v_is_sampled);

    -- Country rollup (all + unmonetized)
    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'country', country_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM _ad_cap_sample
    WHERE country_norm IS NOT NULL AND length(country_norm) <= 80
    GROUP BY country_norm
    UNION ALL
    SELECT 'unmon_country', country_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM _ad_cap_sample
    WHERE is_unmonetized AND country_norm IS NOT NULL AND length(country_norm) <= 80
    GROUP BY country_norm;

    -- Gender rollup (all + unmonetized)
    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'gender', gender_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM _ad_cap_sample
    WHERE gender_norm IS NOT NULL AND length(gender_norm) <= 40
    GROUP BY gender_norm
    UNION ALL
    SELECT 'unmon_gender', gender_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM _ad_cap_sample
    WHERE is_unmonetized AND gender_norm IS NOT NULL AND length(gender_norm) <= 40
    GROUP BY gender_norm;

    -- Country + Gender rollup (all + unmonetized)
    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'country_gender', country_norm || '|' || gender_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM _ad_cap_sample
    WHERE country_norm IS NOT NULL AND gender_norm IS NOT NULL
      AND length(country_norm) <= 80 AND length(gender_norm) <= 40
    GROUP BY country_norm, gender_norm
    UNION ALL
    SELECT 'unmon_country_gender', country_norm || '|' || gender_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM _ad_cap_sample
    WHERE is_unmonetized AND country_norm IS NOT NULL AND gender_norm IS NOT NULL
      AND length(country_norm) <= 80 AND length(gender_norm) <= 40
    GROUP BY country_norm, gender_norm;

    -- Country + State rollup (all + unmonetized)
    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'country_state', country_norm || '|' || state_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM _ad_cap_sample
    WHERE country_norm IS NOT NULL AND state_norm IS NOT NULL
      AND length(country_norm) <= 80 AND length(state_norm) <= 80
    GROUP BY country_norm, state_norm
    ORDER BY COUNT(*) DESC
    LIMIT CASE WHEN v_is_sampled THEN 3000 ELSE NULL END;

    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'unmon_country_state', country_norm || '|' || state_norm, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM _ad_cap_sample
    WHERE is_unmonetized AND country_norm IS NOT NULL AND state_norm IS NOT NULL
      AND length(country_norm) <= 80 AND length(state_norm) <= 80
    GROUP BY country_norm, state_norm
    ORDER BY COUNT(*) DESC
    LIMIT CASE WHEN v_is_sampled THEN 3000 ELSE NULL END;

    -- Interest rollup (global & country, all + unmonetized)
    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'interest', tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM (
        SELECT DISTINCT ON (ctid, tok) tok
        FROM (
            SELECT ctid, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(interest, ARRAY[]::TEXT[])) AS u_tok
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY tok;

    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'unmon_interest', tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM (
        SELECT DISTINCT ON (ctid, tok) tok
        FROM (
            SELECT ctid, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(interest, ARRAY[]::TEXT[])) AS u_tok
            WHERE is_unmonetized
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY tok;

    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'country_interest', country_norm || '|' || tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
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
    LIMIT 5000;

    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'unmon_country_interest', country_norm || '|' || tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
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
    LIMIT 5000;

    -- Industry rollup (global & country, all + unmonetized)
    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'industry', tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM (
        SELECT DISTINCT ON (ctid, tok) tok
        FROM (
            SELECT ctid, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(industry, ARRAY[]::TEXT[])) AS u_tok
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY tok;

    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'unmon_industry', tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
    FROM (
        SELECT DISTINCT ON (ctid, tok) tok
        FROM (
            SELECT ctid, lower(trim(u_tok)) AS tok
            FROM _ad_cap_sample, unnest(COALESCE(industry, ARRAY[]::TEXT[])) AS u_tok
            WHERE is_unmonetized
        ) raw_t
        WHERE tok <> '' AND length(tok) <= 80
    ) dedup_t
    GROUP BY tok;

    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'country_industry', country_norm || '|' || tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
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
    LIMIT 5000;

    INSERT INTO _ad_cap_next (scope_type, scope_key, estimated_users, is_sampled)
    SELECT 'unmon_country_industry', country_norm || '|' || tok, ROUND(COUNT(*) * v_scale)::BIGINT, v_is_sampled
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
    LIMIT 5000;

    -- Diff-only upsert: ZERO writes, ZERO WAL, ZERO autovacuum for unchanged rows
    INSERT INTO public.ad_capacity_stats (scope_type, scope_key, estimated_users, is_sampled, updated_at)
    SELECT scope_type, scope_key, estimated_users, is_sampled, v_run_at
    FROM _ad_cap_next
    ON CONFLICT (scope_type, scope_key)
    DO UPDATE SET
        estimated_users = EXCLUDED.estimated_users,
        is_sampled = EXCLUDED.is_sampled,
        updated_at = EXCLUDED.updated_at
    WHERE public.ad_capacity_stats.estimated_users IS DISTINCT FROM EXCLUDED.estimated_users
       OR public.ad_capacity_stats.is_sampled IS DISTINCT FROM EXCLUDED.is_sampled;
    GET DIAGNOSTICS v_changed_rows = ROW_COUNT;

    -- Delete only stale keys no longer present in _ad_cap_next
    DELETE FROM public.ad_capacity_stats a
    WHERE NOT EXISTS (
        SELECT 1 FROM _ad_cap_next n
        WHERE n.scope_type = a.scope_type AND n.scope_key = a.scope_key
    );
    GET DIAGNOSTICS v_deleted_rows = ROW_COUNT;

    RETURN jsonb_build_object(
        'success', true,
        'skipped', false,
        'sampled', v_is_sampled,
        'sample_pct', v_sample_pct,
        'global_users', COALESCE(v_global_est, 0),
        'unmonetized_global_users', COALESCE(v_unmon_global_est, 0),
        'changed_rows', v_changed_rows,
        'deleted_rows', v_deleted_rows,
        'refreshed_at', v_run_at
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.refresh_ad_capacity_stats() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_ad_capacity_stats() TO service_role;

-- Reduce unnecessary pg_cron job_run_details WAL churn (~83% reduction)
DO $$
DECLARE
  v_jobid BIGINT;
BEGIN
  -- uuid backfill cursors are already NULL/caught up: run once daily instead of 144x/day
  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = 'backfill-hot-table-user-ids' LIMIT 1;
  IF v_jobid IS NOT NULL THEN
    PERFORM cron.alter_job(v_jobid, schedule => '0 4 * * *');
  END IF;

  -- ephemeral prune: hourly instead of every 15m (96x/day -> 24x/day)
  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = 'prune-ephemeral-operational-tables' LIMIT 1;
  IF v_jobid IS NOT NULL THEN
    PERFORM cron.alter_job(v_jobid, schedule => '7 * * * *');
  END IF;

  -- capacity stats refresh: hourly instead of every 30m (48x/day -> 24x/day)
  SELECT jobid INTO v_jobid FROM cron.job WHERE jobname = 'refresh-ad-capacity-stats' LIMIT 1;
  IF v_jobid IS NOT NULL THEN
    PERFORM cron.alter_job(v_jobid, schedule => '15 * * * *');
  END IF;
END;
$$;

COMMIT;
