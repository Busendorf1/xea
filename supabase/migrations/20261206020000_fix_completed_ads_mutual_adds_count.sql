-- ==============================================================================
-- Migration: Ensure mutual_adds_count exists on adds, addsactive, completed_ads
-- and re-establish public.increment_ad_mutual_adds_batch(UUID[], INT[]).
-- Fixes PostgreSQL 42703 ("column t.mutual_adds_count does not exist") during
-- Redis write-behind mutual adds flush when completed_ads lacks the column.
-- ==============================================================================

DO $$
BEGIN
    IF to_regclass('public.adds') IS NOT NULL THEN
        ALTER TABLE public.adds
            ADD COLUMN IF NOT EXISTS mutual_adds_count INTEGER NOT NULL DEFAULT 0;
        UPDATE public.adds
            SET mutual_adds_count = 0
            WHERE mutual_adds_count IS NULL;
    END IF;

    IF to_regclass('public.addsactive') IS NOT NULL THEN
        ALTER TABLE public.addsactive
            ADD COLUMN IF NOT EXISTS mutual_adds_count INTEGER NOT NULL DEFAULT 0;
        UPDATE public.addsactive
            SET mutual_adds_count = 0
            WHERE mutual_adds_count IS NULL;
    END IF;

    IF to_regclass('public.completed_ads') IS NOT NULL THEN
        ALTER TABLE public.completed_ads
            ADD COLUMN IF NOT EXISTS mutual_adds_count INTEGER NOT NULL DEFAULT 0;
        UPDATE public.completed_ads
            SET mutual_adds_count = 0
            WHERE mutual_adds_count IS NULL;
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.increment_ad_mutual_adds_batch(
    p_ad_ids UUID[],
    p_deltas INT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_updated_count INT := 0;
BEGIN
    IF p_ad_ids IS NULL OR p_deltas IS NULL OR array_length(p_ad_ids, 1) IS NULL THEN
        RETURN jsonb_build_object('success', true, 'updated_count', 0);
    END IF;

    WITH agg AS (
        SELECT a_id, SUM(GREATEST(1, COALESCE(d, 1)))::INT AS delta
        FROM unnest(p_ad_ids, p_deltas) AS t(a_id, d)
        WHERE a_id IS NOT NULL
        GROUP BY a_id
    ),
    u1 AS (
        UPDATE public.addsactive t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u2 AS (
        UPDATE public.adds t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    ),
    u3 AS (
        UPDATE public.completed_ads t
        SET mutual_adds_count = COALESCE(t.mutual_adds_count, 0) + agg.delta
        FROM agg WHERE t.id = agg.a_id
        RETURNING t.id
    )
    SELECT (
        SELECT COUNT(DISTINCT id)::INT FROM (
            SELECT id FROM u1 UNION SELECT id FROM u2 UNION SELECT id FROM u3
        ) all_ids
    ) INTO v_updated_count;

    RETURN jsonb_build_object('success', true, 'updated_count', COALESCE(v_updated_count, 0));
END;
$$;

REVOKE ALL ON FUNCTION public.increment_ad_mutual_adds_batch(UUID[], INT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_ad_mutual_adds_batch(UUID[], INT[]) TO service_role;
