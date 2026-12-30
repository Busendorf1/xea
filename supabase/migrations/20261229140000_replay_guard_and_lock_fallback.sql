-- ==============================================================================
-- Migration: 20261229140000_replay_guard_and_lock_fallback.sql
-- Purpose:
--   Durable, deadlock-free PostgreSQL fallback for Redis replay guards &
--   distributed locks (`earn-payout`, `/api/earn`, `campaigns-action` boost,
--   `/api/campaigns/boost`, `boostPaymentHandlers`) when Upstash Redis is
--   unreachable or exceeds its monthly command quota.
--
--   - Logged table (crash-safe so burned earn/feed tokens survive failover).
--   - Strict RLS with zero anon/authenticated access; service_role only via RPCs.
--   - Deterministic sorted `pg_advisory_xact_lock` prevents deadlocks across
--     multi-key atomic acquisitions.
--   - Bounded pruning helper (`prune_expired_replay_guard_keys`) keeps table lean.
--
--   LOCAL MIGRATION FILE ONLY — apply manually in staging/production before
--   relying on the PostgreSQL fallback during Redis outages.
-- ==============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.replay_guard_keys (
    guard_key TEXT PRIMARY KEY,
    owner_value TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.replay_guard_keys ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.replay_guard_keys FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.replay_guard_keys TO service_role;

-- 1. Read-only multi-key presence check (returns unexpired key -> owner_value map)
CREATE OR REPLACE FUNCTION public.replay_guard_check_atomic(
    p_keys TEXT[] DEFAULT ARRAY[]::TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_clean TEXT[];
    v_now TIMESTAMPTZ := NOW();
    v_present JSONB := '{}'::jsonb;
BEGIN
    SELECT COALESCE(array_agg(DISTINCT trim(k)), ARRAY[]::TEXT[])
      INTO v_clean
      FROM unnest(COALESCE(p_keys, ARRAY[]::TEXT[])) AS k
     WHERE k IS NOT NULL AND trim(k) <> '';

    IF cardinality(v_clean) > 32 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Too many keys');
    END IF;

    IF cardinality(v_clean) = 0 THEN
        RETURN jsonb_build_object('ok', true, 'present', v_present);
    END IF;

    IF EXISTS (SELECT 1 FROM unnest(v_clean) AS k WHERE length(k) > 512) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Key too long');
    END IF;

    SELECT COALESCE(jsonb_object_agg(r.guard_key, r.owner_value), '{}'::jsonb)
      INTO v_present
      FROM public.replay_guard_keys AS r
     WHERE r.guard_key = ANY(v_clean)
       AND r.expires_at > v_now;

    RETURN jsonb_build_object('ok', true, 'present', v_present);
END;
$$;

REVOKE ALL ON FUNCTION public.replay_guard_check_atomic(TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replay_guard_check_atomic(TEXT[]) TO service_role;

-- 2. All-or-nothing atomic replay check + SET NX (+ optional soft-NX) + SET EX upsert
CREATE OR REPLACE FUNCTION public.replay_guard_acquire_atomic(
    p_check_absent TEXT[] DEFAULT ARRAY[]::TEXT[],
    p_set_nx JSONB DEFAULT '[]'::jsonb,
    p_set_ex JSONB DEFAULT '[]'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_now TIMESTAMPTZ := NOW();
    v_absent TEXT[];
    v_nx JSONB := COALESCE(p_set_nx, '[]'::jsonb);
    v_ex JSONB := COALESCE(p_set_ex, '[]'::jsonb);
    v_lock_id BIGINT;
    v_conflict TEXT;
    v_elem JSONB;
    v_key TEXT;
    v_val TEXT;
    v_ttl INT;
    v_opt BOOLEAN;
    v_if_new TEXT;
    v_existing_exp TIMESTAMPTZ;
    v_written_key TEXT;
    v_new_keys TEXT[] := ARRAY[]::TEXT[];
BEGIN
    IF jsonb_typeof(v_nx) <> 'array' OR jsonb_typeof(v_ex) <> 'array' THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Expected JSON arrays');
    END IF;

    -- Preserve caller input order for p_check_absent (array_agg(DISTINCT ...) would sort lexicographically)
    SELECT COALESCE(array_agg(k ORDER BY first_ord), ARRAY[]::TEXT[])
      INTO v_absent
      FROM (
          SELECT trim(k) AS k, min(ord) AS first_ord
            FROM unnest(COALESCE(p_check_absent, ARRAY[]::TEXT[])) WITH ORDINALITY AS u(k, ord)
           WHERE k IS NOT NULL AND trim(k) <> ''
           GROUP BY trim(k)
      ) AS ordered_absent;

    IF cardinality(v_absent) > 32
       OR jsonb_array_length(v_nx) > 32
       OR jsonb_array_length(v_ex) > 32 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Too many guard operations');
    END IF;

    IF EXISTS (SELECT 1 FROM unnest(v_absent) AS k WHERE length(k) > 512) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Key too long');
    END IF;

    -- Validate all p_set_nx and p_set_ex entries before acquiring locks or mutating rows
    FOR v_elem IN SELECT value FROM jsonb_array_elements(v_nx)
    LOOP
        IF jsonb_typeof(v_elem) <> 'object' THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Malformed set_nx entry');
        END IF;
        IF COALESCE(jsonb_typeof(v_elem->'key'), '') <> 'string'
           OR COALESCE(jsonb_typeof(v_elem->'value'), '') <> 'string' THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_nx key or value');
        END IF;
        v_key := NULLIF(trim(v_elem->>'key'), '');
        v_val := NULLIF(v_elem->>'value', '');
        IF v_key IS NULL OR length(v_key) > 512 OR v_val IS NULL OR length(v_val) > 512 THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_nx key or value');
        END IF;
        IF COALESCE(jsonb_typeof(v_elem->'ttl_seconds'), '') <> 'number'
           OR (v_elem->>'ttl_seconds') IS NULL
           OR (v_elem->>'ttl_seconds') !~ '^[0-9]+$'
           OR (v_elem->>'ttl_seconds')::NUMERIC < 1
           OR (v_elem->>'ttl_seconds')::NUMERIC > 86400 THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_nx ttl_seconds');
        END IF;
        IF v_elem ? 'optional' AND jsonb_typeof(v_elem->'optional') NOT IN ('boolean', 'null') THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_nx optional flag');
        END IF;
        IF v_elem ? 'if_new_key' AND jsonb_typeof(v_elem->'if_new_key') NOT IN ('string', 'null') THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_nx if_new_key');
        END IF;
        v_opt := COALESCE(v_elem->'optional' = 'true'::jsonb, false);
        v_if_new := NULLIF(trim(COALESCE(v_elem->>'if_new_key', '')), '');
        IF v_if_new IS NOT NULL THEN
            IF length(v_if_new) > 512 OR NOT v_opt THEN
                RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_nx if_new_key');
            END IF;
        END IF;
    END LOOP;

    FOR v_elem IN SELECT value FROM jsonb_array_elements(v_ex)
    LOOP
        IF jsonb_typeof(v_elem) <> 'object' THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Malformed set_ex entry');
        END IF;
        IF COALESCE(jsonb_typeof(v_elem->'key'), '') <> 'string'
           OR COALESCE(jsonb_typeof(v_elem->'value'), '') <> 'string' THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_ex key or value');
        END IF;
        v_key := NULLIF(trim(v_elem->>'key'), '');
        v_val := NULLIF(v_elem->>'value', '');
        IF v_key IS NULL OR length(v_key) > 512 OR v_val IS NULL OR length(v_val) > 512 THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_ex key or value');
        END IF;
        IF COALESCE(jsonb_typeof(v_elem->'ttl_seconds'), '') <> 'number'
           OR (v_elem->>'ttl_seconds') IS NULL
           OR (v_elem->>'ttl_seconds') !~ '^[0-9]+$'
           OR (v_elem->>'ttl_seconds')::NUMERIC < 1
           OR (v_elem->>'ttl_seconds')::NUMERIC > 86400 THEN
            RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid set_ex ttl_seconds');
        END IF;
    END LOOP;

    -- Acquire deterministic sorted advisory locks by 64-bit hash ID across all touched keys (deadlock-free)
    FOR v_lock_id IN
        SELECT DISTINCT hashtextextended('rg:' || k, 0) AS lock_id
          FROM (
              SELECT unnest(v_absent) AS k
              UNION ALL
              SELECT trim(e->>'key') AS k FROM jsonb_array_elements(v_nx) AS e
              UNION ALL
              SELECT NULLIF(trim(COALESCE(e->>'if_new_key', '')), '') AS k FROM jsonb_array_elements(v_nx) AS e
              UNION ALL
              SELECT trim(e->>'key') AS k FROM jsonb_array_elements(v_ex) AS e
          ) AS all_keys
         WHERE k IS NOT NULL AND k <> ''
         ORDER BY lock_id
    LOOP
        PERFORM pg_advisory_xact_lock(v_lock_id);
    END LOOP;

    -- Capture consistent post-lock instant so lock wait time does not skew short-TTL leases
    v_now := clock_timestamp();

    -- Phase 1: check_absent (read-only)
    IF cardinality(v_absent) > 0 THEN
        SELECT r.guard_key
          INTO v_conflict
          FROM public.replay_guard_keys AS r
         WHERE r.guard_key = ANY(v_absent)
           AND r.expires_at > v_now
         ORDER BY array_position(v_absent, r.guard_key)
         LIMIT 1;
        IF v_conflict IS NOT NULL THEN
            RETURN jsonb_build_object(
                'ok', false,
                'reason', 'absent_check_failed',
                'conflict_key', v_conflict
            );
        END IF;
    END IF;

    -- Phase 2: validate all non-optional p_set_nx keys BEFORE writing any row
    FOR v_elem IN SELECT value FROM jsonb_array_elements(v_nx)
    LOOP
        v_key := trim(v_elem->>'key');
        v_opt := COALESCE(v_elem->'optional' = 'true'::jsonb, false);
        IF NOT v_opt THEN
            SELECT r.expires_at
              INTO v_existing_exp
              FROM public.replay_guard_keys AS r
             WHERE r.guard_key = v_key;
            IF FOUND AND v_existing_exp > v_now THEN
                RETURN jsonb_build_object(
                    'ok', false,
                    'reason', 'nx_conflict',
                    'conflict_key', v_key
                );
            END IF;
        END IF;
    END LOOP;

    -- Phase 3a: write unconditional p_set_nx entries (skipping active optional keys)
    FOR v_elem IN SELECT value FROM jsonb_array_elements(v_nx)
    LOOP
        v_if_new := NULLIF(trim(COALESCE(v_elem->>'if_new_key', '')), '');
        IF v_if_new IS NOT NULL THEN
            CONTINUE;
        END IF;
        v_key := trim(v_elem->>'key');
        v_val := v_elem->>'value';
        v_ttl := LEAST(GREATEST((v_elem->>'ttl_seconds')::INT, 1), 86400);
        v_written_key := NULL;

        INSERT INTO public.replay_guard_keys (guard_key, owner_value, expires_at, created_at)
        VALUES (v_key, v_val, v_now + make_interval(secs => v_ttl), v_now)
        ON CONFLICT (guard_key) DO UPDATE
            SET owner_value = EXCLUDED.owner_value,
                expires_at = EXCLUDED.expires_at,
                created_at = v_now
          WHERE public.replay_guard_keys.expires_at <= v_now
        RETURNING guard_key INTO v_written_key;

        IF v_written_key IS NOT NULL THEN
            v_new_keys := array_append(v_new_keys, v_key);
        END IF;
    END LOOP;

    -- Phase 3b: write conditional p_set_nx entries only when their if_new_key was newly inserted above
    FOR v_elem IN SELECT value FROM jsonb_array_elements(v_nx)
    LOOP
        v_if_new := NULLIF(trim(COALESCE(v_elem->>'if_new_key', '')), '');
        IF v_if_new IS NULL OR NOT (v_if_new = ANY(v_new_keys)) THEN
            CONTINUE;
        END IF;
        v_key := trim(v_elem->>'key');
        v_val := v_elem->>'value';
        v_ttl := LEAST(GREATEST((v_elem->>'ttl_seconds')::INT, 1), 86400);
        v_written_key := NULL;

        INSERT INTO public.replay_guard_keys (guard_key, owner_value, expires_at, created_at)
        VALUES (v_key, v_val, v_now + make_interval(secs => v_ttl), v_now)
        ON CONFLICT (guard_key) DO UPDATE
            SET owner_value = EXCLUDED.owner_value,
                expires_at = EXCLUDED.expires_at,
                created_at = v_now
          WHERE public.replay_guard_keys.expires_at <= v_now
        RETURNING guard_key INTO v_written_key;

        IF v_written_key IS NOT NULL THEN
            v_new_keys := array_append(v_new_keys, v_key);
        END IF;
    END LOOP;

    -- Phase 4: unconditional upsert for p_set_ex entries (e.g. promoting 30s locks to 7500s burns)
    FOR v_elem IN SELECT value FROM jsonb_array_elements(v_ex)
    LOOP
        v_key := trim(v_elem->>'key');
        v_val := v_elem->>'value';
        v_ttl := LEAST(GREATEST((v_elem->>'ttl_seconds')::INT, 1), 86400);

        INSERT INTO public.replay_guard_keys (guard_key, owner_value, expires_at, created_at)
        VALUES (v_key, v_val, v_now + make_interval(secs => v_ttl), v_now)
        ON CONFLICT (guard_key) DO UPDATE
            SET owner_value = EXCLUDED.owner_value,
                expires_at = EXCLUDED.expires_at,
                created_at = v_now;
    END LOOP;

    RETURN jsonb_build_object('ok', true, 'new_keys', to_jsonb(v_new_keys));
END;
$$;

REVOKE ALL ON FUNCTION public.replay_guard_acquire_atomic(TEXT[], JSONB, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replay_guard_acquire_atomic(TEXT[], JSONB, JSONB) TO service_role;

-- 3. Owner-verified lock release (deletes only rows matching owner_value)
CREATE OR REPLACE FUNCTION public.replay_guard_release_atomic(
    p_keys TEXT[],
    p_owner TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_clean TEXT[];
    v_owner TEXT := NULLIF(COALESCE(p_owner, ''), '');
    v_lock_id BIGINT;
    v_deleted INT := 0;
BEGIN
    IF v_owner IS NULL OR length(v_owner) > 512 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Owner token required');
    END IF;

    SELECT COALESCE(array_agg(DISTINCT trim(k) ORDER BY trim(k)), ARRAY[]::TEXT[])
      INTO v_clean
      FROM unnest(COALESCE(p_keys, ARRAY[]::TEXT[])) AS k
     WHERE k IS NOT NULL AND trim(k) <> '';

    IF cardinality(v_clean) > 32 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Too many keys');
    END IF;

    IF cardinality(v_clean) = 0 THEN
        RETURN jsonb_build_object('ok', true, 'deleted', 0);
    END IF;

    IF EXISTS (SELECT 1 FROM unnest(v_clean) AS k WHERE length(k) > 512) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Key too long');
    END IF;

    FOR v_lock_id IN
        SELECT DISTINCT hashtextextended('rg:' || k, 0) AS lock_id
          FROM unnest(v_clean) AS k
         ORDER BY lock_id
    LOOP
        PERFORM pg_advisory_xact_lock(v_lock_id);
    END LOOP;

    DELETE FROM public.replay_guard_keys
     WHERE guard_key = ANY(v_clean)
       AND owner_value = v_owner;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;

    RETURN jsonb_build_object('ok', true, 'deleted', v_deleted);
END;
$$;

REVOKE ALL ON FUNCTION public.replay_guard_release_atomic(TEXT[], TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replay_guard_release_atomic(TEXT[], TEXT) TO service_role;

-- 4. Bounded cleanup helper for cron/maintenance
CREATE OR REPLACE FUNCTION public.prune_expired_replay_guard_keys(
    p_limit INT DEFAULT 1000
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_lim INT := LEAST(GREATEST(COALESCE(p_limit, 1000), 1), 10000);
    v_deleted INT := 0;
BEGIN
    DELETE FROM public.replay_guard_keys
     WHERE guard_key IN (
         SELECT guard_key
           FROM public.replay_guard_keys
          WHERE expires_at <= NOW()
          ORDER BY expires_at ASC
          LIMIT v_lim
          FOR UPDATE SKIP LOCKED
     );
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.prune_expired_replay_guard_keys(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_expired_replay_guard_keys(INT) TO service_role;

-- 5. Atomic fixed-window counter / optional-cap rate-limiter fallback (e.g. PoH retries, accessible trigger limits)
CREATE OR REPLACE FUNCTION public.replay_guard_incr_atomic(
    p_key TEXT,
    p_ttl_seconds INT,
    p_max_limit INT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_key TEXT := NULLIF(trim(COALESCE(p_key, '')), '');
    v_ttl INT := LEAST(GREATEST(COALESCE(p_ttl_seconds, 0), 1), 86400);
    v_now TIMESTAMPTZ;
    v_existing RECORD;
    v_cur INT;
    v_next INT;
BEGIN
    IF v_key IS NULL OR length(v_key) > 512 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid counter key');
    END IF;
    IF p_ttl_seconds IS NULL OR p_ttl_seconds < 1 OR p_ttl_seconds > 86400 THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid ttl_seconds');
    END IF;
    IF p_max_limit IS NOT NULL AND (p_max_limit < 1 OR p_max_limit > 1000000) THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'invalid_input', 'error', 'Invalid max_limit');
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('rg:' || v_key, 0));
    v_now := clock_timestamp();

    SELECT owner_value, expires_at
      INTO v_existing
      FROM public.replay_guard_keys
     WHERE guard_key = v_key;

    IF NOT FOUND OR v_existing.expires_at <= v_now THEN
        INSERT INTO public.replay_guard_keys (guard_key, owner_value, expires_at, created_at)
        VALUES (v_key, '1', v_now + make_interval(secs => v_ttl), v_now)
        ON CONFLICT (guard_key) DO UPDATE
            SET owner_value = '1',
                expires_at = EXCLUDED.expires_at,
                created_at = v_now;
        RETURN jsonb_build_object('ok', true, 'allowed', true, 'count', 1);
    END IF;

    v_cur := CASE
        WHEN COALESCE(v_existing.owner_value, '') ~ '^[0-9]{1,9}$' THEN v_existing.owner_value::INT
        ELSE 0
    END;

    IF p_max_limit IS NOT NULL AND v_cur >= p_max_limit THEN
        RETURN jsonb_build_object('ok', true, 'allowed', false, 'count', v_cur);
    END IF;

    v_next := v_cur + 1;
    UPDATE public.replay_guard_keys
       SET owner_value = v_next::TEXT
     WHERE guard_key = v_key;

    RETURN jsonb_build_object('ok', true, 'allowed', true, 'count', v_next);
END;
$$;

REVOKE ALL ON FUNCTION public.replay_guard_incr_atomic(TEXT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.replay_guard_incr_atomic(TEXT, INT, INT) TO service_role;

COMMIT;
