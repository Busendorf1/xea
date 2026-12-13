-- ============================================================================
-- MIGRATION: XEA Security, Kora Refund Guard, RLS Partition Lockdown,
--            SECURITY DEFINER RPC Revocation, Approval 72h Cron & Timeout Fix
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. C1 Defense-in-Depth: Harden refund_wallet_atomic against settled/undeducted
--    withdrawal replay refunds
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.refund_wallet_atomic(
    p_user_email TEXT,
    p_amount NUMERIC,
    p_reason TEXT DEFAULT 'wallet_spend_rollback',
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_amount NUMERIC(12,2);
    v_current_balance NUMERIC(12,2);
    v_current_withdrawal NUMERIC(12,2);
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_is_withdrawal_rollback BOOLEAN := (COALESCE(p_reason, '') LIKE 'withdrawal%');
    v_payment_status TEXT;
    v_has_deduct BOOLEAN := FALSE;
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'User email is required');
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid refund amount');
    END IF;

    v_amount := ROUND(p_amount::numeric, 2);

    IF v_ref IS NOT NULL AND v_is_withdrawal_rollback THEN
        SELECT status INTO v_payment_status
        FROM public.payments
        WHERE reference = v_ref AND type = 'withdrawal'
        LIMIT 1;

        IF v_payment_status = 'success' THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Cannot refund an already-settled withdrawal',
                'reference', v_ref
            );
        END IF;

        SELECT EXISTS (
            SELECT 1 FROM public.wallet_atomic_ops
            WHERE op_reference = v_ref AND op_type = 'deduct' AND lower(user_email) = v_email
        ) INTO v_has_deduct;

        IF NOT v_has_deduct AND v_payment_status IS NULL THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Cannot refund withdrawal without a matching deduction record',
                'reference', v_ref
            );
        END IF;
    END IF;

    IF v_ref IS NOT NULL THEN
        INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)
        VALUES (v_ref, 'refund', v_email, v_amount, p_reason)
        ON CONFLICT (op_reference, op_type) DO NOTHING;

        IF NOT FOUND THEN
            SELECT COALESCE(balance, 0.00), COALESCE(withdrawal, 0.00)
            INTO v_current_balance, v_current_withdrawal
            FROM public.users
            WHERE lower(email) = v_email;

            RETURN jsonb_build_object(
                'success', true,
                'already_processed', true,
                'previous_balance', COALESCE(v_current_balance, 0.00),
                'new_balance', COALESCE(v_current_balance, 0.00),
                'new_withdrawal', COALESCE(v_current_withdrawal, 0.00),
                'amount_refunded', 0.00,
                'reference', v_ref,
                'reason', p_reason
            );
        END IF;
    END IF;

    SELECT COALESCE(balance, 0.00), COALESCE(withdrawal, 0.00)
    INTO v_current_balance, v_current_withdrawal
    FROM public.users
    WHERE lower(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        IF v_ref IS NOT NULL THEN
            DELETE FROM public.wallet_atomic_ops WHERE op_reference = v_ref AND op_type = 'refund';
        END IF;
        RETURN jsonb_build_object('success', false, 'error', 'User not found');
    END IF;

    v_new_balance := ROUND(v_current_balance + v_amount, 2);
    v_new_withdrawal := CASE
        WHEN v_is_withdrawal_rollback THEN GREATEST(0.00, ROUND(v_current_withdrawal - v_amount, 2))
        ELSE v_current_withdrawal
    END;

    UPDATE public.users
    SET balance = v_new_balance,
        withdrawal = v_new_withdrawal
    WHERE lower(email) = v_email;

    RETURN jsonb_build_object(
        'success', true,
        'already_processed', false,
        'previous_balance', v_current_balance,
        'new_balance', v_new_balance,
        'new_withdrawal', v_new_withdrawal,
        'amount_refunded', v_amount,
        'reference', v_ref,
        'reason', p_reason
    );
END;
$$;

REVOKE ALL ON FUNCTION public.refund_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refund_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. C6: Lock down ALL existing & future recovery_trash child partitions
--    (PostgreSQL does not propagate RLS or REVOKE from parent to partitions)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_child RECORD;
BEGIN
  IF to_regclass('public.recovery_trash') IS NOT NULL THEN
    ALTER TABLE public.recovery_trash ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.recovery_trash FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.recovery_trash TO service_role;

    FOR v_child IN
      SELECT c.relname AS part_name
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE i.inhparent = 'public.recovery_trash'::regclass
        AND n.nspname = 'public'
    LOOP
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_child.part_name);
      EXECUTE format('DROP POLICY IF EXISTS recovery_trash_service_role_all ON public.%I', v_child.part_name);
      EXECUTE format(
        'CREATE POLICY recovery_trash_service_role_all ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        v_child.part_name
      );
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_child.part_name);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_child.part_name);
    END LOOP;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.ensure_recovery_trash_partitions(
  p_weeks_ahead INTEGER DEFAULT 4
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET lock_timeout = '1500ms'
SET statement_timeout = '4000ms'
AS $$
DECLARE
  v_weeks INTEGER := LEAST(GREATEST(COALESCE(p_weeks_ahead, 4), 1), 16);
  v_base_week TIMESTAMPTZ := date_trunc('week', timezone('UTC', now())) AT TIME ZONE 'UTC';
  v_start TIMESTAMPTZ;
  v_end TIMESTAMPTZ;
  v_part_name TEXT;
  v_created INTEGER := 0;
  v_i INTEGER;
BEGIN
  FOR v_i IN 0..v_weeks LOOP
    v_start := v_base_week + (v_i * INTERVAL '7 days');
    v_end := v_start + INTERVAL '7 days';
    v_part_name := 'recovery_trash_w' || to_char(v_start AT TIME ZONE 'UTC', 'YYYYMMDD');
    IF to_regclass('public.' || v_part_name) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE IF NOT EXISTS public.%I PARTITION OF public.recovery_trash FOR VALUES FROM (%L) TO (%L)',
        v_part_name,
        v_start,
        v_end
      );
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_part_name);
      EXECUTE format('DROP POLICY IF EXISTS recovery_trash_service_role_all ON public.%I', v_part_name);
      EXECUTE format(
        'CREATE POLICY recovery_trash_service_role_all ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        v_part_name
      );
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_part_name);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_part_name);
      v_created := v_created + 1;
    END IF;
  END LOOP;

  RETURN v_created;
END;
$$;

REVOKE ALL ON FUNCTION public.ensure_recovery_trash_partitions(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_recovery_trash_partitions(INTEGER) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. H8: Revoke direct anon/authenticated SELECT on global_announcements,
--    addsactive, and newsactive (all app reads go through server APIs)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl TEXT;
  v_pol RECORD;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY['global_announcements', 'addsactive', 'newsactive'] LOOP
    IF EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = v_tbl
    ) THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_tbl);
      FOR v_pol IN
        SELECT policyname
        FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = v_tbl
          AND policyname <> ('xea_service_role_all_' || v_tbl)
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_pol.policyname, v_tbl);
      END LOOP;
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'xea_service_role_all_' || v_tbl, v_tbl);
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        'xea_service_role_all_' || v_tbl,
        v_tbl
      );
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', v_tbl);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', v_tbl);
    END IF;
  END LOOP;
END;
$$;

-- ----------------------------------------------------------------------------
-- 4. Approval Panel 72h Cron Fix: Expire approved unpaid campaigns 3 days
--    after approved_at (falling back to created_at only when approved_at is NULL)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.run_database_cleanup_cron()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expired_ads INT := 0;
  v_expired_news INT := 0;
  v_completed_ads INT := 0;
  v_tickets INT := 0;
  v_cooldowns INT := 0;
BEGIN
  -- 1. Purge expired approved unpaid campaigns (> 3 days from approval timestamp)
  DELETE FROM public.adds
  WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
    AND COALESCE(payment_status, 'unpaid') <> 'paid'
    AND COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days';
  GET DIAGNOSTICS v_expired_ads = ROW_COUNT;

  DELETE FROM public.news
  WHERE (status = 'approved_pending_publish' OR admin_statement LIKE 'APPROVED:%')
    AND COALESCE(payment_status, 'unpaid') <> 'paid'
    AND COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days';
  GET DIAGNOSTICS v_expired_news = ROW_COUNT;

  -- 2. Purge completed ads older than 48 hours
  DELETE FROM public.completed_ads
  WHERE completed_at < NOW() - INTERVAL '48 hours';
  GET DIAGNOSTICS v_completed_ads = ROW_COUNT;

  -- 3. Purge resolved help tickets older than 24 hours
  DELETE FROM public.help_tickets
  WHERE resolved_at IS NOT NULL
    AND resolved_at < NOW() - INTERVAL '24 hours';
  GET DIAGNOSTICS v_tickets = ROW_COUNT;

  -- 4. Lift expired account suspensions / pacing cooldowns
  UPDATE public.users
  SET suspended_until = NULL
  WHERE suspended_until IS NOT NULL AND suspended_until < NOW();
  GET DIAGNOSTICS v_cooldowns = ROW_COUNT;

  RETURN jsonb_build_object(
    'success', true,
    'expired_approved_ads_purged', v_expired_ads,
    'expired_approved_news_purged', v_expired_news,
    'completed_ads_purged', v_completed_ads,
    'resolved_tickets_purged', v_tickets,
    'cooldowns_cleared', v_cooldowns,
    'executed_at', NOW()
  );
END;
$$;

-- ----------------------------------------------------------------------------
-- 5. Fix statement_timeout Leak in reset_inactive_monetized_users()
--    (Function-level SET automatically restores caller's statement_timeout)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reset_inactive_monetized_users()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '5000ms'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_count INT := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  WITH stale AS (
    SELECT id, email, monetized, monetized_at, monetization_clicks, atw_tier, attention_worth_score, last_active_at
    FROM public.users
    WHERE last_active_at < (now() - INTERVAL '30 days')
      AND (COALESCE(monetized::text, 'false') IN ('true', 'yes', '1', 't') OR COALESCE(monetization_clicks, 0) > 0)
      AND COALESCE(is_affiliate, false) = false
      AND COALESCE(is_career, false) = false
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
  ),
  archived AS (
    INSERT INTO public.recovery_trash (
      batch_id, action_type, source_table, source_id, user_email, title,
      row_data, restore_mode, deleted_by, reason
    )
    SELECT
      v_batch_id,
      'cron_inactivity_reset',
      'users',
      s.id::text,
      lower(trim(s.email)),
      '30-day monetization reset: ' || lower(trim(s.email)),
      jsonb_build_object(
        'monetized', s.monetized,
        'monetized_at', s.monetized_at,
        'monetization_clicks', s.monetization_clicks,
        'atw_tier', s.atw_tier,
        'attention_worth_score', s.attention_worth_score,
        'last_active_at', s.last_active_at
      ),
      'update_fields',
      'rpc:reset_inactive_monetized_users',
      '30-day inactivity monetization & ATW reset'
    FROM stale s
    RETURNING source_id
  )
  UPDATE public.users u
  SET monetized = 'false',
      monetized_at = NULL,
      monetization_clicks = 0,
      atw_tier = 'ATW1',
      attention_worth_score = 0.1000
  FROM archived a
  WHERE u.id::text = a.source_id;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

-- ----------------------------------------------------------------------------
-- 6. C7: Explicitly revoke increment_referral_commission_atomic,
--    increment_user_balance_atomic, and ALL SECURITY DEFINER RPCs in public
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_fn RECORD;
BEGIN
  IF to_regprocedure('public.increment_referral_commission_atomic(text,text,numeric,numeric)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.increment_referral_commission_atomic(TEXT, TEXT, NUMERIC, NUMERIC) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.increment_referral_commission_atomic(TEXT, TEXT, NUMERIC, NUMERIC) TO service_role;
  END IF;

  IF to_regprocedure('public.increment_user_balance_atomic(text,numeric,text,boolean,boolean,text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.increment_user_balance_atomic(TEXT, NUMERIC, TEXT, BOOLEAN, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.increment_user_balance_atomic(TEXT, NUMERIC, TEXT, BOOLEAN, BOOLEAN, TEXT) TO service_role;
  END IF;

  FOR v_fn IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef = true
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', v_fn.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', v_fn.sig);
  END LOOP;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';
