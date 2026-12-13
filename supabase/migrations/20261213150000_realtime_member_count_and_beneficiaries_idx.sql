-- ============================================================================
-- Migration: 20261213150000_realtime_member_count_and_beneficiaries_idx
-- Purpose:
--   1. Maintain an O(1) real-time member counter (`public.platform_member_counter`)
--      updated atomically via AFTER INSERT / DELETE trigger on `public.users`,
--      avoiding expensive O(N) COUNT(*) scans at 500M+ scale.
--   2. Expose `public.get_public_member_count()` SECURITY DEFINER RPC returning
--      the live member count safely without granting public read access to `users`.
--   3. Add a partial composite index on `public.payments (user_email, created_at DESC)`
--      for `type = 'transfer_sent'` to accelerate Send Money Beneficiaries &
--      per-beneficiary transfer history queries in O(log N).
--
-- Transaction-safe: uses BEGIN/COMMIT and CREATE INDEX IF NOT EXISTS (never
-- CONCURRENTLY) so it executes cleanly in Supabase CLI and SQL Editor.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- 1. O(1) Real-Time Platform Member Counter Table
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.platform_member_counter (
    id SMALLINT PRIMARY KEY CHECK (id = 1),
    member_count BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

ALTER TABLE public.platform_member_counter ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_member_counter FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.platform_member_counter TO service_role;

-- Seed / synchronize initial count accurately from `public.users`
INSERT INTO public.platform_member_counter (id, member_count, updated_at)
SELECT 1, COUNT(*)::BIGINT, timezone('utc'::text, now())
FROM public.users
ON CONFLICT (id) DO UPDATE
SET
    member_count = EXCLUDED.member_count,
    updated_at = EXCLUDED.updated_at;

-- ----------------------------------------------------------------------------
-- 2. Trigger to Increment / Decrement Member Counter in Real Time
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.maintain_platform_member_counter()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO public.platform_member_counter (id, member_count, updated_at)
        VALUES (1, 1, timezone('utc'::text, now()))
        ON CONFLICT (id) DO UPDATE
        SET
            member_count = public.platform_member_counter.member_count + 1,
            updated_at = timezone('utc'::text, now());
        RETURN NEW;
    ELSIF TG_OP = 'DELETE' THEN
        UPDATE public.platform_member_counter
        SET
            member_count = GREATEST(0, member_count - 1),
            updated_at = timezone('utc'::text, now())
        WHERE id = 1;
        RETURN OLD;
    END IF;
    RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.maintain_platform_member_counter() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.maintain_platform_member_counter() TO service_role;

DROP TRIGGER IF EXISTS trg_users_maintain_member_counter ON public.users;
CREATE TRIGGER trg_users_maintain_member_counter
    AFTER INSERT OR DELETE ON public.users
    FOR EACH ROW
    EXECUTE FUNCTION public.maintain_platform_member_counter();

-- ----------------------------------------------------------------------------
-- 3. Public Safe RPC to Read Live Member Count in O(1)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_public_member_count()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_count BIGINT := 0;
    v_updated TIMESTAMPTZ := timezone('utc'::text, now());
BEGIN
    SELECT member_count, updated_at
    INTO v_count, v_updated
    FROM public.platform_member_counter
    WHERE id = 1;

    IF NOT FOUND OR v_count IS NULL THEN
        SELECT COUNT(*)::BIGINT INTO v_count FROM public.users;
        v_updated := timezone('utc'::text, now());
        BEGIN
            INSERT INTO public.platform_member_counter (id, member_count, updated_at)
            VALUES (1, COALESCE(v_count, 0), v_updated)
            ON CONFLICT (id) DO UPDATE
            SET member_count = EXCLUDED.member_count, updated_at = EXCLUDED.updated_at;
        EXCEPTION
            WHEN read_only_sql_transaction THEN
                NULL;
        END;
    END IF;

    RETURN jsonb_build_object(
        'member_count', GREATEST(0, COALESCE(v_count, 0)),
        'updated_at', v_updated
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_member_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_member_count() TO service_role, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 4. Partial Index for Fast Send Money Beneficiaries & History Lookups
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_payments_sender_transfers_sent
    ON public.payments (user_email, created_at DESC)
    WHERE type = 'transfer_sent';

COMMIT;
