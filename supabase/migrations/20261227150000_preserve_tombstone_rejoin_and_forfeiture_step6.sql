-- ============================================================================
-- Migration: 20261227150000_preserve_tombstone_rejoin_and_forfeiture_step6.sql
-- Purpose (Holistic System Audit — Step 6: P0-7 & P0-9):
--   1. Preserve public.deactivated_users AML pseudonym linkage on rejoin:
--        - Adds nullable rejoined_at TIMESTAMPTZ and rejoined_count INT NOT NULL DEFAULT 0
--          (and ensures pseudonym TEXT exists idempotently).
--        - Updates all active-deactivation SQL readers to treat rows as active
--          ONLY when rejoined_at IS NULL OR reason IN ('admin_perm_banned','perm_banned','banned').
--   2. Protect permanent-ban tombstones at the database boundary:
--        - BEFORE UPDATE OR DELETE trigger public.trg_protect_perm_banned_deactivated_users
--          blocks deleting permanent-ban tombstones, downgrading their reason, or
--          setting rejoined_at IS NOT NULL (unless called through service_role-only
--          public.unblock_perm_ban_tombstone(TEXT)), and prevents overwriting/blanking
--          any existing non-empty AML pseudonym.
--   3. Harden public.deactivate_user_atomic (preserving 100% of Step 1 FK/GDPR/
--      advertiser_email fixes and 2-arg backward compatibility):
--        - Adds optional p_enforce_self_service_guards BOOLEAN DEFAULT FALSE
--          (drops 2-arg overload first to avoid PostgREST PGRST203 ambiguity).
--        - Never overwrites reason on conflict; resets rejoined_at = NULL on re-deactivation.
--        - Returns previous_balance for accurate post-RPC forfeiture accounting.
--   4. Harden dormancy forfeiture RPCs (forfeit_dormant_user_balances_60_days &
--      forfeit_single_dormant_user_60_days):
--        - Include metadata->>'security_status' IN ('hold_review','pending_recon')
--          in pending withdrawal guards.
--        - Exclude perm_banned/banned/deactivated users.
--        - Run deactivate_user_atomic FIRST and check success = TRUE before
--          inserting forfeited_balances (using ledger_pseudonym & previous_balance).
--   5. Ensure perm_ban_user_atomic resets rejoined_at = NULL on conflict so
--      re-banning a previously rejoined user reactivates the permanent-ban tombstone.
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- 1. Extend public.deactivated_users with rejoin tracking (metadata-only)
-- ----------------------------------------------------------------------------
ALTER TABLE public.deactivated_users
  ADD COLUMN IF NOT EXISTS pseudonym TEXT,
  ADD COLUMN IF NOT EXISTS rejoined_at TIMESTAMPTZ DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS rejoined_count INT NOT NULL DEFAULT 0;

-- ----------------------------------------------------------------------------
-- 2. Trigger protecting permanent-ban tombstones & immutable AML pseudonyms
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.protect_perm_banned_deactivated_users()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old_reason TEXT := lower(btrim(COALESCE(OLD.reason, '')));
  v_new_reason TEXT;
  v_allow_unblock BOOLEAN := (current_setting('paayh.allow_perm_ban_unblock', true) = 'on');
  v_is_old_perm_ban BOOLEAN := v_old_reason IN ('admin_perm_banned', 'perm_banned', 'banned');
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF v_is_old_perm_ban AND NOT v_allow_unblock THEN
      RAISE EXCEPTION 'PERM_BAN_TOMBSTONE_PROTECTED: Cannot delete permanent-ban tombstone for %', OLD.email
        USING ERRCODE = 'P0001';
    END IF;
    RETURN OLD;
  END IF;

  -- Preserve any existing non-empty AML pseudonym immutably on UPDATE.
  IF NULLIF(btrim(COALESCE(OLD.pseudonym, '')), '') IS NOT NULL
     AND COALESCE(NEW.pseudonym, '') IS DISTINCT FROM OLD.pseudonym THEN
    NEW.pseudonym := OLD.pseudonym;
  END IF;

  IF v_is_old_perm_ban AND NOT v_allow_unblock THEN
    v_new_reason := lower(btrim(COALESCE(NEW.reason, '')));
    IF v_new_reason NOT IN ('admin_perm_banned', 'perm_banned', 'banned') THEN
      RAISE EXCEPTION 'PERM_BAN_TOMBSTONE_PROTECTED: Cannot downgrade permanent-ban reason (%) to (%)', OLD.reason, NEW.reason
        USING ERRCODE = 'P0001';
    END IF;
    IF NEW.rejoined_at IS NOT NULL THEN
      RAISE EXCEPTION 'PERM_BAN_TOMBSTONE_PROTECTED: Cannot mark permanent-ban tombstone as rejoined'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_perm_banned_deactivated_users ON public.deactivated_users;
CREATE TRIGGER trg_protect_perm_banned_deactivated_users
  BEFORE UPDATE OR DELETE ON public.deactivated_users
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_perm_banned_deactivated_users();

REVOKE ALL ON FUNCTION public.protect_perm_banned_deactivated_users() FROM PUBLIC, anon, authenticated;

-- Explicit L4 unblock RPC: preserves the row + AML pseudonym while transitioning
-- reason -> 'admin_unblocked' and setting rejoined_at = now().
CREATE OR REPLACE FUNCTION public.unblock_perm_ban_tombstone(p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := lower(btrim(COALESCE(p_email, '')));
  v_updated INT := 0;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid email');
  END IF;

  PERFORM set_config('paayh.allow_perm_ban_unblock', 'on', true);

  UPDATE public.deactivated_users
     SET reason = 'admin_unblocked',
         rejoined_at = COALESCE(rejoined_at, now()),
         rejoined_count = COALESCE(rejoined_count, 0) + CASE WHEN rejoined_at IS NULL THEN 1 ELSE 0 END
   WHERE email = v_email
     AND lower(btrim(COALESCE(reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned');
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  PERFORM set_config('paayh.allow_perm_ban_unblock', 'off', true);

  RETURN jsonb_build_object('success', true, 'updated', v_updated);
END;
$$;

REVOKE ALL ON FUNCTION public.unblock_perm_ban_tombstone(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unblock_perm_ban_tombstone(TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. deactivate_user_atomic (preserves Step 1 FKs/GDPR + adds optional guards)
-- ----------------------------------------------------------------------------

DROP FUNCTION IF EXISTS public.deactivate_user_atomic(TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.deactivate_user_atomic(
  p_email TEXT,
  p_pseudonym TEXT DEFAULT NULL,
  p_enforce_self_service_guards BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_email                TEXT := lower(trim(COALESCE(p_email, '')));
  v_user_row             public.users%ROWTYPE;
  v_user_found           BOOLEAN := FALSE;
  v_username             TEXT;
  v_ref_code             TEXT;
  v_ref_code_clean       TEXT;
  v_ref_code_lower       TEXT;
  v_pseudonym            TEXT;
  v_referrer             TEXT;
  v_referees             TEXT[] := '{}';
  v_mutual_holders       TEXT[] := '{}';
  v_ad_ids               UUID[] := '{}';
  v_highlight_ids        UUID[] := '{}';
  v_notif_targets        TEXT[] := '{}';
  v_notifs_sent          INT := 0;
  v_tbl                  TEXT;
  v_has_user_id          BOOLEAN := FALSE;
  v_has_email_col        BOOLEAN := FALSE;
  v_batch_count          INT := 0;
  v_iter                 INT := 0;
  v_referees_unlinked    INT := 0;
  v_referrals_deleted    INT := 0;
  v_mutuals_cleared      INT := 0;
  v_has_more_downlines   BOOLEAN := FALSE;
  v_batch_size  CONSTANT INT := 1000;
  v_max_batches CONSTANT INT := 5;
  v_peer_limit  CONSTANT INT := 5000;
  v_pseudo_re   CONSTANT TEXT := '^deleted_(hmac|anon)_[0-9a-f]{64}$';
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid email address');
  END IF;

  -- Protect active RBAC administrators at the database boundary (C-2):
  -- check BEFORE computing/recording any tombstone, purging recovery_trash,
  -- revoking sessions, or mutating any user data.
  IF to_regclass('public.admin_roles') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.admin_roles
      WHERE lower(trim(email)) = v_email
        AND is_active = TRUE
    ) THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'ADMIN_PROTECTED',
        'error', 'Cannot permanently delete or deactivate an active administrator account.'
      );
    END IF;
  END IF;

  IF p_pseudonym IS NOT NULL AND btrim(p_pseudonym) ~ v_pseudo_re THEN
    v_pseudonym := btrim(p_pseudonym);
  ELSE
    v_pseudonym := public.compute_pseudonym_hmac_v1(v_email, NULL);
  END IF;

  -- 1. Lock user row and capture FOUND before tombstone upsert
  SELECT *
  INTO v_user_row
  FROM public.users
  WHERE lower(trim(email)) = v_email
  FOR UPDATE;
  v_user_found := FOUND;

  -- Re-check active admin_roles under user row lock to close any concurrent grant race
  IF to_regclass('public.admin_roles') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.admin_roles
      WHERE lower(trim(email)) = v_email
        AND is_active = TRUE
    ) THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'ADMIN_PROTECTED',
        'error', 'Cannot permanently delete or deactivate an active administrator account.'
      );
    END IF;
  END IF;

  -- Optional self-service guards (pending withdrawals + balance >= 10,000)
  -- enforced strictly under the FOR UPDATE lock on public.users.
  IF COALESCE(p_enforce_self_service_guards, FALSE) AND v_user_found THEN
    IF COALESCE(v_user_row.balance, 0) >= 10000 THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'BALANCE_TOO_HIGH_FOR_FORFEITURE',
        'balance', COALESCE(v_user_row.balance, 0),
        'error', 'Accounts with a wallet balance of 10,000 or more cannot be deactivated with forfeiture.'
      );
    END IF;
    IF to_regclass('public.payments') IS NOT NULL AND EXISTS (
      SELECT 1
      FROM public.payments p
      WHERE p.type = 'withdrawal'
        AND (p.user_id = v_user_row.id OR lower(trim(COALESCE(p.user_email, ''))) = v_email)
        AND (
          lower(trim(COALESCE(p.status, ''))) IN ('pending', 'processing', 'queued', 'hold_review', 'pending_recon')
          OR lower(trim(COALESCE(p.metadata->>'security_status', ''))) IN ('hold_review', 'pending_recon')
        )
    ) THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'PENDING_WITHDRAWAL',
        'error', 'Pending or processing withdrawal blocks account deactivation.'
      );
    END IF;
  END IF;

  -- Record tombstone + keyed HMAC pseudonym mapping (RLS-locked, service_role only).
  -- Never overwrite existing reason on conflict (protects admin_perm_banned / perm_banned)
  -- and preserve any existing non-empty pseudonym while resetting rejoined_at = NULL.
  INSERT INTO public.deactivated_users (email, pseudonym, deactivated_at, reason, rejoined_at)
  VALUES (v_email, v_pseudonym, now(), 'user_deactivated', NULL)
  ON CONFLICT (email) DO UPDATE
    SET deactivated_at = now(),
        rejoined_at = NULL,
        pseudonym = COALESCE(NULLIF(btrim(public.deactivated_users.pseudonym), ''), EXCLUDED.pseudonym)
  RETURNING COALESCE(NULLIF(btrim(pseudonym), ''), v_pseudonym) INTO v_pseudonym;

  -- Always purge any pre-existing recovery_trash snapshots for this user
  IF to_regclass('public.recovery_trash') IS NOT NULL THEN
    DELETE FROM public.recovery_trash
    WHERE lower(trim(COALESCE(user_email, ''))) = v_email;
  END IF;

  IF NOT v_user_found THEN
    RETURN jsonb_build_object(
      'success', true,
      'permanent', true,
      'email', v_email,
      'ledger_pseudonym', v_pseudonym,
      'referrer_email', NULL,
      'referee_emails', '[]'::jsonb,
      'mutual_holder_emails', '[]'::jsonb,
      'notifications_sent', 0,
      'referees_unlinked', 0,
      'referrals_deleted', 0,
      'mutuals_cleared', 0,
      'has_more_downlines', false,
      'notice', 'Account tombstone recorded; user record already removed'
    );
  END IF;

  v_username := v_user_row.username;
  v_ref_code := v_user_row.referral_code;
  v_ref_code_clean := NULLIF(btrim(COALESCE(v_ref_code, '')), '');
  v_ref_code_lower := NULLIF(lower(v_ref_code_clean), '');

  -- Immediately revoke all active multi-device sessions before row removal
  UPDATE public.users
  SET sessions_revoked_at = clock_timestamp()
  WHERE id = v_user_row.id;

  -- 2. Capture BOUNDED social/referral graph sample for peer notifications
  --    (sargable index predicates + hard LIMIT to prevent OOM on mega-agents)
  IF to_regclass('public.referrals') IS NOT NULL THEN
    SELECT lower(trim(referrer_email)) INTO v_referrer
    FROM public.referrals
    WHERE lower(referee_email) = v_email
    LIMIT 1;

    SELECT COALESCE(array_agg(DISTINCT r.e), '{}')
    INTO v_referees
    FROM (
      SELECT lower(referee_email) AS e
      FROM public.referrals
      WHERE lower(referrer_email) = v_email
      LIMIT v_peer_limit
    ) r;
  END IF;

  SELECT COALESCE(array_agg(DISTINCT m.e), '{}')
  INTO v_mutual_holders
  FROM (
    SELECT lower(email) AS e
    FROM public.users
    WHERE mutuals @> ARRAY[v_email]
    LIMIT v_batch_size
  ) m;

  -- 3. Bounded batched mutuals & downline cleanup (prevents 100k-row lock storms)
  FOR v_iter IN 1..v_max_batches LOOP
    WITH batch AS (
      SELECT id
      FROM public.users
      WHERE mutuals @> ARRAY[v_email]
      LIMIT v_batch_size
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public.users u
    SET
      mutuals = COALESCE(ARRAY(SELECT x FROM unnest(u.mutuals) x WHERE lower(trim(x)) <> v_email), '{}'),
      mutual_count = COALESCE(array_length(ARRAY(SELECT x FROM unnest(u.mutuals) x WHERE lower(trim(x)) <> v_email), 1), 0)
    FROM batch b
    WHERE u.id = b.id;

    GET DIAGNOSTICS v_batch_count = ROW_COUNT;
    v_mutuals_cleared := v_mutuals_cleared + v_batch_count;
    EXIT WHEN v_batch_count < v_batch_size;
    IF v_iter = v_max_batches THEN
      v_has_more_downlines := TRUE;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'referred_by') THEN
    -- Primary email-based downline unlink via existing batched RPC
    FOR v_iter IN 1..v_max_batches LOOP
      v_batch_count := public.remove_agent_followers_batch(v_email, v_batch_size);
      v_referees_unlinked := v_referees_unlinked + COALESCE(v_batch_count, 0);
      EXIT WHEN COALESCE(v_batch_count, 0) < v_batch_size;
      IF v_iter = v_max_batches THEN
        v_has_more_downlines := TRUE;
      END IF;
    END LOOP;

    -- Referral-code-based legacy downline unlink (exact sargable equality, bounded)
    IF v_ref_code_clean IS NOT NULL THEN
      FOR v_iter IN 1..v_max_batches LOOP
        WITH batch AS (
          SELECT id
          FROM public.users
          WHERE referred_by = v_ref_code_clean
          LIMIT v_batch_size
          FOR UPDATE SKIP LOCKED
        )
        UPDATE public.users u
        SET referred_by = NULL
        FROM batch b
        WHERE u.id = b.id;

        GET DIAGNOSTICS v_batch_count = ROW_COUNT;
        v_referees_unlinked := v_referees_unlinked + v_batch_count;
        EXIT WHEN v_batch_count < v_batch_size;
        IF v_iter = v_max_batches THEN
          v_has_more_downlines := TRUE;
        END IF;
      END LOOP;

      IF v_ref_code_lower IS NOT NULL AND v_ref_code_lower <> v_ref_code_clean THEN
        FOR v_iter IN 1..v_max_batches LOOP
          v_batch_count := public.remove_agent_followers_batch(v_ref_code_lower, v_batch_size);
          v_referees_unlinked := v_referees_unlinked + COALESCE(v_batch_count, 0);
          EXIT WHEN COALESCE(v_batch_count, 0) < v_batch_size;
          IF v_iter = v_max_batches THEN
            v_has_more_downlines := TRUE;
          END IF;
        END LOOP;
      END IF;
    END IF;
  END IF;

  IF to_regclass('public.referrals') IS NOT NULL THEN
    -- Bounded chunk delete for referrer side (hits idx_referrals_referrer_lower)
    FOR v_iter IN 1..v_max_batches LOOP
      WITH batch AS (
        SELECT ctid
        FROM public.referrals
        WHERE lower(referrer_email) = v_email
        LIMIT v_batch_size
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM public.referrals r
      USING batch b
      WHERE r.ctid = b.ctid;

      GET DIAGNOSTICS v_batch_count = ROW_COUNT;
      v_referrals_deleted := v_referrals_deleted + v_batch_count;
      EXIT WHEN v_batch_count < v_batch_size;
      IF v_iter = v_max_batches THEN
        v_has_more_downlines := TRUE;
      END IF;
    END LOOP;

    -- Referee side is UNIQUE (at most 1 row; hits idx_referrals_referee_lower)
    DELETE FROM public.referrals WHERE lower(referee_email) = v_email;
    GET DIAGNOSTICS v_batch_count = ROW_COUNT;
    v_referrals_deleted := v_referrals_deleted + v_batch_count;
  END IF;

  -- 4. Collect user's Ad IDs & Highlight IDs independently per table
  --    (matching user_email, user_id, and email where present)
  FOREACH v_tbl IN ARRAY ARRAY['addsactive', 'adds'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'id') THEN
      v_has_user_id := EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_id'
      );
      v_has_email_col := EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'email'
      );

      IF v_has_user_id AND v_has_email_col THEN
        EXECUTE format(
          'SELECT COALESCE(array_agg(DISTINCT id), ''{}'') FROM (
             SELECT unnest($1::uuid[]) AS id
             UNION
             SELECT id FROM public.%I
              WHERE lower(trim(user_email)) = $2
                 OR user_id = $3
                 OR lower(trim(COALESCE(email, ''''))) = $2
           ) s',
          v_tbl
        ) INTO v_ad_ids USING v_ad_ids, v_email, v_user_row.id;
      ELSIF v_has_user_id THEN
        EXECUTE format(
          'SELECT COALESCE(array_agg(DISTINCT id), ''{}'') FROM (
             SELECT unnest($1::uuid[]) AS id
             UNION
             SELECT id FROM public.%I
              WHERE lower(trim(user_email)) = $2
                 OR user_id = $3
           ) s',
          v_tbl
        ) INTO v_ad_ids USING v_ad_ids, v_email, v_user_row.id;
      ELSIF v_has_email_col THEN
        EXECUTE format(
          'SELECT COALESCE(array_agg(DISTINCT id), ''{}'') FROM (
             SELECT unnest($1::uuid[]) AS id
             UNION
             SELECT id FROM public.%I
              WHERE lower(trim(user_email)) = $2
                 OR lower(trim(COALESCE(email, ''''))) = $2
           ) s',
          v_tbl
        ) INTO v_ad_ids USING v_ad_ids, v_email;
      ELSE
        EXECUTE format(
          'SELECT COALESCE(array_agg(DISTINCT id), ''{}'') FROM (
             SELECT unnest($1::uuid[]) AS id
             UNION
             SELECT id FROM public.%I
              WHERE lower(trim(user_email)) = $2
           ) s',
          v_tbl
        ) INTO v_ad_ids USING v_ad_ids, v_email;
      END IF;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY ARRAY['newsactive', 'news'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'id') THEN
      v_has_user_id := EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_id'
      );
      v_has_email_col := EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'email'
      );

      IF v_has_user_id AND v_has_email_col THEN
        EXECUTE format(
          'SELECT COALESCE(array_agg(DISTINCT id), ''{}'') FROM (
             SELECT unnest($1::uuid[]) AS id
             UNION
             SELECT id FROM public.%I
              WHERE lower(trim(user_email)) = $2
                 OR user_id = $3
                 OR lower(trim(COALESCE(email, ''''))) = $2
           ) s',
          v_tbl
        ) INTO v_highlight_ids USING v_highlight_ids, v_email, v_user_row.id;
      ELSIF v_has_user_id THEN
        EXECUTE format(
          'SELECT COALESCE(array_agg(DISTINCT id), ''{}'') FROM (
             SELECT unnest($1::uuid[]) AS id
             UNION
             SELECT id FROM public.%I
              WHERE lower(trim(user_email)) = $2
                 OR user_id = $3
           ) s',
          v_tbl
        ) INTO v_highlight_ids USING v_highlight_ids, v_email, v_user_row.id;
      ELSIF v_has_email_col THEN
        EXECUTE format(
          'SELECT COALESCE(array_agg(DISTINCT id), ''{}'') FROM (
             SELECT unnest($1::uuid[]) AS id
             UNION
             SELECT id FROM public.%I
              WHERE lower(trim(user_email)) = $2
                 OR lower(trim(COALESCE(email, ''''))) = $2
           ) s',
          v_tbl
        ) INTO v_highlight_ids USING v_highlight_ids, v_email;
      ELSE
        EXECUTE format(
          'SELECT COALESCE(array_agg(DISTINCT id), ''{}'') FROM (
             SELECT unnest($1::uuid[]) AS id
             UNION
             SELECT id FROM public.%I
              WHERE lower(trim(user_email)) = $2
           ) s',
          v_tbl
        ) INTO v_highlight_ids USING v_highlight_ids, v_email;
      END IF;
    END IF;
  END LOOP;

  -- 5. Remove bidded_ads, bidded_highlights & impression shards
  IF to_regclass('public.bidded_ads') IS NOT NULL THEN
    IF array_length(v_ad_ids, 1) IS NOT NULL THEN
      DELETE FROM public.bidded_ads WHERE ad_id = ANY(v_ad_ids);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'bidded_ads' AND column_name = 'user_email') THEN
      DELETE FROM public.bidded_ads WHERE lower(trim(user_email)) = v_email;
    END IF;
  END IF;

  IF to_regclass('public.bidded_highlights') IS NOT NULL THEN
    IF array_length(v_highlight_ids, 1) IS NOT NULL THEN
      DELETE FROM public.bidded_highlights WHERE highlight_id = ANY(v_highlight_ids);
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'bidded_highlights' AND column_name = 'user_email') THEN
      DELETE FROM public.bidded_highlights WHERE lower(trim(user_email)) = v_email;
    END IF;
  END IF;

  IF array_length(v_ad_ids, 1) IS NOT NULL THEN
    IF to_regclass('public.ad_impressions') IS NOT NULL THEN
      DELETE FROM public.ad_impressions WHERE ad_id = ANY(v_ad_ids);
    END IF;
    IF to_regclass('public.ad_impression_shards') IS NOT NULL THEN
      DELETE FROM public.ad_impression_shards WHERE ad_id = ANY(v_ad_ids);
    END IF;
  END IF;

  -- 6. Hard-delete user-owned campaigns & PII tables (NO recovery_trash snapshot)
  --    Includes omitted PII tables: `user_sessions`, `user_security_events`,
  --    `user_monetization_daily`, `language_requests`, `ad_inquiry_outcomes`
  --    (plus `ad_pitch_requests` below). Matches `user_id` on FK tables
  --    (`addsactive`, `notifications`, `ad_impressions`) and `email` where present.
  FOREACH v_tbl IN ARRAY ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive',
    'notifications', 'ad_impressions', 'read_announcements', 'help_tickets',
    'premium_subscribers', 'user_devices', 'push_subscriptions', 'user_interests',
    'user_sessions', 'user_security_events', 'user_monetization_daily',
    'language_requests', 'ad_inquiry_outcomes'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
      v_has_user_id := EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_id'
      );
      v_has_email_col := v_tbl IN ('adds', 'addsactive', 'completed_ads', 'addscompleted', 'news', 'newsactive')
        AND EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'email'
        );

      IF v_has_user_id AND v_has_email_col THEN
        EXECUTE format(
          'DELETE FROM public.%I WHERE lower(trim(user_email)) = $1 OR user_id = $2 OR lower(trim(COALESCE(email, ''''))) = $1',
          v_tbl
        ) USING v_email, v_user_row.id;
      ELSIF v_has_user_id THEN
        EXECUTE format(
          'DELETE FROM public.%I WHERE lower(trim(user_email)) = $1 OR user_id = $2',
          v_tbl
        ) USING v_email, v_user_row.id;
      ELSIF v_has_email_col THEN
        EXECUTE format(
          'DELETE FROM public.%I WHERE lower(trim(user_email)) = $1 OR lower(trim(COALESCE(email, ''''))) = $1',
          v_tbl
        ) USING v_email;
      ELSE
        EXECUTE format(
          'DELETE FROM public.%I WHERE lower(trim(user_email)) = $1',
          v_tbl
        ) USING v_email;
      END IF;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY ARRAY['ad_reports', 'blocked_advertisers', 'blocked_ads', 'ad_pitch_requests'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'reporter_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(reporter_email)) = $1', v_tbl) USING v_email;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'buyer_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(buyer_email)) = $1', v_tbl) USING v_email;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(user_email)) = $1', v_tbl) USING v_email;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'advertiser_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(advertiser_email)) = $1', v_tbl) USING v_email;
      END IF;
    END IF;
  END LOOP;

  IF to_regclass('public.completed_ads_ratings') IS NOT NULL THEN
    DELETE FROM public.completed_ads_ratings WHERE lower(trim(advertiser_email)) = v_email;
  END IF;
  IF to_regclass('public.newsletter_subscribers') IS NOT NULL THEN
    DELETE FROM public.newsletter_subscribers WHERE lower(trim(email)) = v_email;
  END IF;
  IF to_regclass('public.affiliate_yield_shards') IS NOT NULL THEN
    DELETE FROM public.affiliate_yield_shards WHERE lower(trim(affiliate_email)) = v_email;
  END IF;
  IF to_regclass('public.agent_commission_shards') IS NOT NULL THEN
    DELETE FROM public.agent_commission_shards WHERE lower(trim(agent_email)) = v_email;
  END IF;
  -- Only inactive admin_roles rows reach this point (active admins already returned ADMIN_PROTECTED).
  IF to_regclass('public.admin_roles') IS NOT NULL THEN
    DELETE FROM public.admin_roles WHERE lower(trim(email)) = v_email AND is_active = FALSE;
  END IF;

  -- 7. Pseudonymise mutable operational, consent & engagement records.
  --    Null `user_id` on all retained FK-referencing rows (`payments`,
  --    `ad_bookmarks`, `ad_8h_engagement_windows`, `ad_cta_clicks`) so
  --    `DELETE FROM public.users` never fails with `23503`.
  --    Deduplicates repeat-deactivation unique-key collisions (`23505`) before UPDATE.
  --    GDPR Art. 17(3)(b) legal/financial recordkeeping obligation:
  --      Append-only immutable ledgers (`ledger_entries`, `ledger_hmac_seals`,
  --      `wallet_atomic_ops`) and financial/security audit tables
  --      (`platform_fee_ledger`, `withdrawal_security_audits`) are NEVER
  --      mutated or deleted. Pseudonymized mapping is retained in RLS-locked
  --      `public.deactivated_users(email, pseudonym)` (`service_role` only).
  FOREACH v_tbl IN ARRAY ARRAY[
    'payments',
    'forfeited_balances',
    'ad_bookmarks',
    'ad_poll_votes',
    'ad_8h_engagement_windows',
    'ad_cta_clicks',
    'user_consent_logs'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
      v_has_user_id := EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_id'
      );

      IF v_tbl = 'ad_bookmarks' THEN
        IF v_has_user_id THEN
          WITH ranked AS (
            SELECT ctid,
                   ROW_NUMBER() OVER (
                     PARTITION BY ad_id
                     ORDER BY (user_email = v_pseudonym) DESC, ctid ASC
                   ) AS rn
              FROM public.ad_bookmarks
             WHERE user_email = v_pseudonym
                OR lower(trim(user_email)) = v_email
                OR user_id = v_user_row.id
          )
          DELETE FROM public.ad_bookmarks b
          USING ranked r
          WHERE b.ctid = r.ctid
            AND r.rn > 1;
        ELSE
          WITH ranked AS (
            SELECT ctid,
                   ROW_NUMBER() OVER (
                     PARTITION BY ad_id
                     ORDER BY (user_email = v_pseudonym) DESC, ctid ASC
                   ) AS rn
              FROM public.ad_bookmarks
             WHERE user_email = v_pseudonym
                OR lower(trim(user_email)) = v_email
          )
          DELETE FROM public.ad_bookmarks b
          USING ranked r
          WHERE b.ctid = r.ctid
            AND r.rn > 1;
        END IF;
      ELSIF v_tbl = 'ad_poll_votes' THEN
        IF v_has_user_id THEN
          WITH ranked AS (
            SELECT ctid,
                   ROW_NUMBER() OVER (
                     PARTITION BY ad_id
                     ORDER BY (user_email = v_pseudonym) DESC, ctid ASC
                   ) AS rn
              FROM public.ad_poll_votes
             WHERE user_email = v_pseudonym
                OR lower(trim(user_email)) = v_email
                OR user_id = v_user_row.id
          )
          DELETE FROM public.ad_poll_votes v
          USING ranked r
          WHERE v.ctid = r.ctid
            AND r.rn > 1;
        ELSE
          WITH ranked AS (
            SELECT ctid,
                   ROW_NUMBER() OVER (
                     PARTITION BY ad_id
                     ORDER BY (user_email = v_pseudonym) DESC, ctid ASC
                   ) AS rn
              FROM public.ad_poll_votes
             WHERE user_email = v_pseudonym
                OR lower(trim(user_email)) = v_email
          )
          DELETE FROM public.ad_poll_votes v
          USING ranked r
          WHERE v.ctid = r.ctid
            AND r.rn > 1;
        END IF;
      ELSIF v_tbl = 'ad_8h_engagement_windows' THEN
        IF v_has_user_id THEN
          WITH ranked AS (
            SELECT ctid,
                   ROW_NUMBER() OVER (
                     PARTITION BY ad_id, channel
                     ORDER BY (user_email = v_pseudonym) DESC, ctid ASC
                   ) AS rn
              FROM public.ad_8h_engagement_windows
             WHERE user_email = v_pseudonym
                OR lower(trim(user_email)) = v_email
                OR user_id = v_user_row.id
          )
          DELETE FROM public.ad_8h_engagement_windows w
          USING ranked r
          WHERE w.ctid = r.ctid
            AND r.rn > 1;
        ELSE
          WITH ranked AS (
            SELECT ctid,
                   ROW_NUMBER() OVER (
                     PARTITION BY ad_id, channel
                     ORDER BY (user_email = v_pseudonym) DESC, ctid ASC
                   ) AS rn
              FROM public.ad_8h_engagement_windows
             WHERE user_email = v_pseudonym
                OR lower(trim(user_email)) = v_email
          )
          DELETE FROM public.ad_8h_engagement_windows w
          USING ranked r
          WHERE w.ctid = r.ctid
            AND r.rn > 1;
        END IF;
      ELSIF v_tbl = 'ad_cta_clicks' THEN
        IF v_has_user_id THEN
          WITH ranked AS (
            SELECT ctid,
                   ROW_NUMBER() OVER (
                     PARTITION BY ad_id, click_type
                     ORDER BY (user_email = v_pseudonym) DESC, ctid ASC
                   ) AS rn
              FROM public.ad_cta_clicks
             WHERE user_email = v_pseudonym
                OR lower(trim(user_email)) = v_email
                OR user_id = v_user_row.id
          )
          DELETE FROM public.ad_cta_clicks c
          USING ranked r
          WHERE c.ctid = r.ctid
            AND r.rn > 1;
        ELSE
          WITH ranked AS (
            SELECT ctid,
                   ROW_NUMBER() OVER (
                     PARTITION BY ad_id, click_type
                     ORDER BY (user_email = v_pseudonym) DESC, ctid ASC
                   ) AS rn
              FROM public.ad_cta_clicks
             WHERE user_email = v_pseudonym
                OR lower(trim(user_email)) = v_email
          )
          DELETE FROM public.ad_cta_clicks c
          USING ranked r
          WHERE c.ctid = r.ctid
            AND r.rn > 1;
        END IF;
      END IF;

      IF v_has_user_id THEN
        EXECUTE format(
          'UPDATE public.%I SET user_email = $2, user_id = NULL WHERE lower(trim(user_email)) = $1 OR user_id = $3',
          v_tbl
        ) USING v_email, v_pseudonym, v_user_row.id;
      ELSE
        EXECUTE format(
          'UPDATE public.%I SET user_email = $2 WHERE lower(trim(user_email)) = $1',
          v_tbl
        ) USING v_email, v_pseudonym;
      END IF;

      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'username') THEN
        EXECUTE format('UPDATE public.%I SET username = NULL WHERE user_email = $1', v_tbl)
          USING v_pseudonym;
      END IF;
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'actor_email') THEN
        EXECUTE format('UPDATE public.%I SET actor_email = $2 WHERE lower(trim(COALESCE(actor_email, ''''))) = $1', v_tbl)
          USING v_email, v_pseudonym;
      END IF;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY ARRAY['ad_bookmark_messages', 'ad_bookmark_latest'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'advertiser_email') THEN
      EXECUTE format('UPDATE public.%I SET advertiser_email = $2 WHERE lower(trim(advertiser_email)) = $1', v_tbl)
        USING v_email, v_pseudonym;
    END IF;
  END LOOP;

  IF to_regclass('public.agent_commission_logs') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'agent_commission_logs' AND column_name = 'agent_email') THEN
      EXECUTE 'UPDATE public.agent_commission_logs SET agent_email = $2 WHERE lower(trim(agent_email)) = $1'
        USING v_email, v_pseudonym;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'agent_commission_logs' AND column_name = 'referee_email') THEN
      EXECUTE 'UPDATE public.agent_commission_logs SET referee_email = $2 WHERE lower(trim(referee_email)) = $1'
        USING v_email, v_pseudonym;
    END IF;
  END IF;

  -- 8. Permanently delete the primary user record
  DELETE FROM public.users WHERE id = v_user_row.id;

  -- 9. Batch-insert notifications for remaining sampled peers
  IF to_regclass('public.notifications') IS NOT NULL THEN
    SELECT COALESCE(array_agg(DISTINCT t), '{}')
    INTO v_notif_targets
    FROM (
      SELECT v_referrer AS t WHERE v_referrer IS NOT NULL AND v_referrer <> '' AND v_referrer <> v_email
      UNION
      SELECT unnest(v_referees) AS t
      UNION
      SELECT unnest(v_mutual_holders) AS t
    ) peers
    WHERE t IS NOT NULL
      AND t <> ''
      AND t <> v_email
      AND NOT EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = t AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned')));

    IF array_length(v_notif_targets, 1) IS NOT NULL THEN
      v_has_user_id := EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'user_id'
      );

      IF v_has_user_id THEN
        INSERT INTO public.notifications (user_email, user_id, title, message, read, created_at)
        SELECT
          target_email,
          u.id,
          'Connection Account Deactivated',
          COALESCE(NULLIF(trim(v_username), ''), 'A connected user') || ' has permanently deleted their account and been removed from your connections.',
          FALSE,
          now()
        FROM unnest(v_notif_targets) AS target_email
        CROSS JOIN LATERAL (
          SELECT usr.id
          FROM public.users usr
          WHERE usr.email IS NOT NULL
            AND usr.email <> ''
            AND lower(usr.email) = target_email
          ORDER BY usr.id ASC
          LIMIT 1
        ) u;
      ELSE
        INSERT INTO public.notifications (user_email, title, message, read, created_at)
        SELECT
          target_email,
          'Connection Account Deactivated',
          COALESCE(NULLIF(trim(v_username), ''), 'A connected user') || ' has permanently deleted their account and been removed from your connections.',
          FALSE,
          now()
        FROM unnest(v_notif_targets) AS target_email
        WHERE EXISTS (
          SELECT 1
          FROM public.users usr
          WHERE usr.email IS NOT NULL
            AND usr.email <> ''
            AND lower(usr.email) = target_email
        );
      END IF;
      GET DIAGNOSTICS v_notifs_sent = ROW_COUNT;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'permanent', true,
    'email', v_email,
    'referrer_email', v_referrer,
    'referee_emails', to_jsonb(v_referees),
    'mutual_holder_emails', to_jsonb(v_mutual_holders),
    'ledger_pseudonym', v_pseudonym,
    'previous_balance', COALESCE(v_user_row.balance, 0),
    'notifications_sent', v_notifs_sent,
    'referees_unlinked', v_referees_unlinked,
    'referrals_deleted', v_referrals_deleted,
    'mutuals_cleared', v_mutuals_cleared,
    'has_more_downlines', v_has_more_downlines
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
  WHEN OTHERS THEN
    RAISE WARNING 'deactivate_user_atomic failed for pseudonym %: % (SQLSTATE %)', v_pseudonym, SQLERRM, SQLSTATE;
    RETURN jsonb_build_object('success', false, 'code', 'DEACTIVATION_FAILED', 'error', 'Account deactivation could not be completed safely.');
END;
$$;

REVOKE ALL ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT, BOOLEAN) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Dormancy forfeiture RPCs (pending metadata status + ADMIN_PROTECTED check)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.forfeit_dormant_user_balances_60_days()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_forfeited_count INT := 0;
  v_deactivated_count INT := 0;
  v_total_forfeited NUMERIC(15,2) := 0.00;
  v_has_more BOOLEAN := FALSE;
  v_deact_res JSONB;
  v_pseudonym TEXT;
  v_prev_bal NUMERIC(15,2);
  r RECORD;
BEGIN
  FOR r IN
    SELECT u.id, lower(trim(u.email)) AS email, COALESCE(u.balance, 0.00) AS balance
    FROM public.users u
    WHERE COALESCE(lower(trim(u.ad_account_status)), 'active') NOT IN ('deactivated', 'perm_banned', 'banned')
      AND COALESCE(u.is_affiliate, FALSE) = FALSE
      AND COALESCE(u.is_career, FALSE) = FALSE
      AND (
        lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) NOT IN ('true', 't', '1', 'yes')
      )
      AND lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) NOT IN ('admin', 'super_admin')
      AND NOT EXISTS (
        SELECT 1 FROM public.admin_roles ar
        WHERE lower(trim(ar.email)) = lower(trim(u.email)) AND ar.is_active = TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.platform_affiliates pa
        WHERE lower(trim(pa.email)) = lower(trim(u.email)) AND pa.is_active = TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.payments p
        WHERE (p.user_id = u.id OR lower(trim(COALESCE(p.user_email, ''))) = lower(trim(u.email)))
          AND p.type = 'withdrawal'
          AND (
            lower(trim(COALESCE(p.status, ''))) IN ('queued', 'pending', 'processing', 'hold_review', 'pending_recon')
            OR lower(trim(COALESCE(p.metadata->>'security_status', ''))) IN ('hold_review', 'pending_recon')
          )
      )
      AND u.last_active_at IS NOT NULL
      AND u.last_active_at < NOW() - INTERVAL '60 days'
    ORDER BY u.last_active_at ASC
    LIMIT 500
    FOR UPDATE SKIP LOCKED
  LOOP
    v_pseudonym := public.compute_pseudonym_hmac_v1(r.email, NULL);

    -- Permanently erase user & pseudonymise statutory ledgers (NO recovery_trash)
    v_deact_res := public.deactivate_user_atomic(r.email, v_pseudonym);

    IF COALESCE((v_deact_res->>'success')::boolean, FALSE) THEN
      v_prev_bal := COALESCE(
        NULLIF(v_deact_res->>'previous_balance', '')::NUMERIC(15,2),
        r.balance
      );
      IF v_prev_bal > 0 THEN
        INSERT INTO public.forfeited_balances (
          user_email,
          username,
          amount,
          currency,
          reason,
          status,
          created_at
        ) VALUES (
          COALESCE(NULLIF(v_deact_res->>'ledger_pseudonym', ''), v_pseudonym),
          NULL,
          v_prev_bal,
          'NGN',
          '60-day dormant inactivity forfeiture',
          'PENDING',
          NOW()
        );

        v_forfeited_count := v_forfeited_count + 1;
        v_total_forfeited := v_total_forfeited + v_prev_bal;
      END IF;

      v_deactivated_count := v_deactivated_count + 1;
    END IF;
  END LOOP;

  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE COALESCE(lower(trim(u.ad_account_status)), 'active') NOT IN ('deactivated', 'perm_banned', 'banned')
      AND COALESCE(u.is_affiliate, FALSE) = FALSE
      AND COALESCE(u.is_career, FALSE) = FALSE
      AND (
        lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) NOT IN ('true', 't', '1', 'yes')
      )
      AND lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) NOT IN ('admin', 'super_admin')
      AND NOT EXISTS (
        SELECT 1 FROM public.admin_roles ar
        WHERE lower(trim(ar.email)) = lower(trim(u.email)) AND ar.is_active = TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.platform_affiliates pa
        WHERE lower(trim(pa.email)) = lower(trim(u.email)) AND pa.is_active = TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.payments p
        WHERE (p.user_id = u.id OR lower(trim(COALESCE(p.user_email, ''))) = lower(trim(u.email)))
          AND p.type = 'withdrawal'
          AND (
            lower(trim(COALESCE(p.status, ''))) IN ('queued', 'pending', 'processing', 'hold_review', 'pending_recon')
            OR lower(trim(COALESCE(p.metadata->>'security_status', ''))) IN ('hold_review', 'pending_recon')
          )
      )
      AND u.last_active_at IS NOT NULL
      AND u.last_active_at < NOW() - INTERVAL '60 days'
    LIMIT 1
  ) INTO v_has_more;

  RETURN jsonb_build_object(
    'success', true,
    'permanent', true,
    'dormant_accounts_forfeited', v_forfeited_count,
    'dormant_accounts_deactivated', v_deactivated_count,
    'total_amount_forfeited', v_total_forfeited,
    'has_more', v_has_more,
    'executed_at', NOW()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.forfeit_dormant_user_balances_60_days() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forfeit_dormant_user_balances_60_days() TO service_role;

CREATE OR REPLACE FUNCTION public.forfeit_single_dormant_user_60_days(p_email TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := LOWER(TRIM(COALESCE(p_email, '')));
    v_user RECORD;
    v_is_db_admin BOOLEAN := FALSE;
    v_is_platform_affiliate BOOLEAN := FALSE;
    v_forfeited NUMERIC(15,2) := 0.00;
    v_pseudonym TEXT;
    v_deact_res JSONB;
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'forfeited', false, 'error', 'Email is required');
    END IF;

    SELECT
        u.id,
        LOWER(TRIM(u.email)) AS email_norm,
        u.username,
        COALESCE(u.balance, 0.00) AS balance,
        LOWER(TRIM(COALESCE(u.ad_account_status, 'active'))) AS ad_account_status,
        COALESCE(u.is_affiliate, FALSE) AS is_affiliate,
        COALESCE(u.is_career, FALSE) AS is_career,
        (
            CASE
                WHEN lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes') THEN TRUE
                ELSE FALSE
            END
            OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
            OR EXISTS (
                SELECT 1
                FROM public.admin_roles ar
                WHERE lower(trim(ar.email)) = LOWER(TRIM(u.email))
                  AND ar.is_active = TRUE
            )
        ) AS is_db_admin,
        EXISTS (
            SELECT 1
            FROM public.platform_affiliates pa
            WHERE lower(trim(pa.email)) = LOWER(TRIM(u.email))
              AND pa.is_active = TRUE
        ) AS is_platform_affiliate,
        u.last_active_at
    INTO v_user
    FROM public.users u
    WHERE LOWER(u.email) = v_email
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE OF u;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', true, 'forfeited', false, 'reason', 'user_not_found');
    END IF;

    v_is_db_admin := COALESCE(v_user.is_db_admin, FALSE);
    v_is_platform_affiliate := COALESCE(v_user.is_platform_affiliate, FALSE);

    IF v_user.ad_account_status IN ('deactivated', 'perm_banned', 'banned')
       OR v_user.is_affiliate
       OR v_user.is_career
       OR v_is_db_admin
       OR v_is_platform_affiliate
       OR v_user.last_active_at IS NULL
       OR v_user.last_active_at >= NOW() - INTERVAL '60 days' THEN
        RETURN jsonb_build_object('success', true, 'forfeited', false, 'amount_forfeited', 0.00);
    END IF;

    IF to_regclass('public.payments') IS NOT NULL AND EXISTS (
        SELECT 1
        FROM public.payments p
        WHERE (p.user_id = v_user.id OR lower(trim(COALESCE(p.user_email, ''))) = v_user.email_norm)
          AND p.type = 'withdrawal'
          AND (
              lower(trim(COALESCE(p.status, ''))) IN ('queued', 'pending', 'processing', 'hold_review', 'pending_recon')
              OR lower(trim(COALESCE(p.metadata->>'security_status', ''))) IN ('hold_review', 'pending_recon')
          )
    ) THEN
        RETURN jsonb_build_object('success', true, 'forfeited', false, 'reason', 'pending_withdrawal', 'amount_forfeited', 0.00);
    END IF;

    -- Execute deactivate_user_atomic FIRST and check JSONB success BEFORE recording
    -- forfeited_balances or modifying balances (prevents orphans on ADMIN_PROTECTED / LOCK_TIMEOUT).
    v_pseudonym := public.compute_pseudonym_hmac_v1(v_user.email_norm, NULL);
    v_deact_res := public.deactivate_user_atomic(v_user.email_norm, v_pseudonym);
    IF NOT COALESCE((v_deact_res->>'success')::boolean, FALSE) THEN
        RETURN jsonb_build_object(
            'success', false,
            'forfeited', false,
            'code', COALESCE(v_deact_res->>'code', 'DEACTIVATION_FAILED'),
            'amount_forfeited', 0.00
        );
    END IF;

    v_forfeited := COALESCE(
        NULLIF(v_deact_res->>'previous_balance', '')::NUMERIC(15,2),
        v_user.balance
    );
    IF v_forfeited > 0 THEN
        INSERT INTO public.forfeited_balances (
            user_email,
            username,
            amount,
            currency,
            reason,
            status,
            created_at
        ) VALUES (
            COALESCE(NULLIF(v_deact_res->>'ledger_pseudonym', ''), v_pseudonym),
            NULL,
            v_forfeited,
            'NGN',
            '60-day dormant inactivity forfeiture',
            'PENDING',
            NOW()
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'forfeited', (v_forfeited > 0),
        'amount_forfeited', v_forfeited,
        'executed_at', NOW()
    );
END;
$$;

REVOKE ALL ON FUNCTION public.forfeit_single_dormant_user_60_days(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.forfeit_single_dormant_user_60_days(TEXT) TO service_role;


-- ----------------------------------------------------------------------------
-- 5. Active-tombstone updates across all remaining SQL readers + perm_ban
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.perm_ban_user_atomic(
    p_admin_email TEXT,
    p_user_id UUID,
    p_reason TEXT DEFAULT NULL,
    p_suspended_until TIMESTAMPTZ DEFAULT '2099-12-31T23:59:59Z'::timestamptz,
    p_ad_ban_until TIMESTAMPTZ DEFAULT '2099-12-31T23:59:59Z'::timestamptz,
    p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '3s'
AS $$
DECLARE
    v_admin_email      TEXT := NULLIF(LOWER(TRIM(COALESCE(p_admin_email, ''))), '');
    v_clean_reason     TEXT := NULLIF(LEFT(BTRIM(COALESCE(p_reason, '')), 500), '');
    v_suspended_until  TIMESTAMPTZ := COALESCE(p_suspended_until, '2099-12-31T23:59:59Z'::timestamptz);
    v_ad_ban_until     TIMESTAMPTZ := COALESCE(p_ad_ban_until, '2099-12-31T23:59:59Z'::timestamptz);
    v_user             public.users%ROWTYPE;
    v_email            TEXT;
    v_username         TEXT;
    v_prev_status      TEXT;
    v_bal              NUMERIC(15,2) := 0.00;
    v_amount_kobo      BIGINT := 0;
    v_op_token         TEXT;
    v_idem_key         TEXT;
    v_ref              TEXT;
    v_forfeiture_id    UUID;
    v_safe_handle      TEXT;
BEGIN
    IF p_user_id IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_USER_ID',
            'error', 'Valid user_id is required.'
        );
    END IF;

    IF v_admin_email IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_ADMIN_EMAIL',
            'error', 'Valid admin_email is required.'
        );
    END IF;

    -- Lock target user row to serialize concurrent bans, withdrawals, and transfers.
    SELECT *
    INTO v_user
    FROM public.users
    WHERE id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_NOT_FOUND',
            'error', 'Target user not found'
        );
    END IF;

    v_email := LOWER(TRIM(COALESCE(v_user.email, '')));
    v_username := COALESCE(NULLIF(BTRIM(COALESCE(v_user.username, '')), ''), SPLIT_PART(v_email, '@', 1));
    v_prev_status := COALESCE(v_user.ad_account_status, 'active');

    IF v_email = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_EMAIL',
            'error', 'Target user has no valid email address.'
        );
    END IF;

    -- Protect active RBAC administrators at the database boundary as well.
    IF to_regclass('public.admin_roles') IS NOT NULL THEN
        IF EXISTS (
            SELECT 1
            FROM public.admin_roles
            WHERE LOWER(TRIM(email)) = v_email
              AND is_active = TRUE
        ) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'ADMIN_PROTECTED',
                'error', 'Cannot permanently ban or forfeit an active administrator account.'
            );
        END IF;
    END IF;

    -- Strict idempotency: never double-forfeit an account that is already perm_banned.
    IF v_prev_status = 'perm_banned' THEN
        RETURN jsonb_build_object(
            'success', true,
            'already_perm_banned', true,
            'forfeited', false,
            'forfeited_amount', 0,
            'forfeiture_id', NULL,
            'reference', NULL,
            'user_id', v_user.id,
            'email', v_email,
            'username', v_username,
            'previous_status', v_prev_status,
            'status', 'perm_banned',
            'previous_balance', COALESCE(ROUND(COALESCE(v_user.balance, 0)::NUMERIC, 2), 0)
        );
    END IF;

    v_bal := ROUND(COALESCE(v_user.balance, 0)::NUMERIC, 2);
    v_amount_kobo := ROUND(v_bal * 100)::BIGINT;

    IF v_amount_kobo > 0 THEN
        IF NULLIF(BTRIM(COALESCE(p_idempotency_key, '')), '') IS NULL THEN
            v_op_token := REPLACE(gen_random_uuid()::TEXT, '-', '');
        ELSE
            -- Hash raw key so punctuation differences (e.g. 'ban-1' vs 'ban:1') never collide.
            v_op_token := LEFT(
                ENCODE(
                    pg_catalog.sha256(pg_catalog.convert_to(BTRIM(p_idempotency_key), 'UTF8')),
                    'hex'
                ),
                32
            );
        END IF;

        v_idem_key := 'perm_ban:' || p_user_id::TEXT || ':' || v_op_token;
        v_ref := 'PERM-BAN-FORFEIT-' || SUBSTRING(p_user_id::TEXT, 1, 8) || '-' || v_op_token;
        v_safe_handle := '@' || REGEXP_REPLACE(COALESCE(NULLIF(v_username, ''), 'user'), '@.*$', '');

        -- Append-only idempotency gate BEFORE mutating user balance.
        INSERT INTO public.wallet_atomic_ops (
            op_reference,
            idempotency_key,
            op_type,
            user_email,
            amount,
            reason
        ) VALUES (
            v_ref,
            v_idem_key,
            'deduct',
            v_email,
            v_bal,
            'perm_ban_forfeiture'
        )
        ON CONFLICT (op_reference, op_type) DO NOTHING;

        IF NOT FOUND THEN
            -- We already verified v_prev_status <> 'perm_banned' under FOR UPDATE above,
            -- so a conflict here means this idempotency key was reused for a prior forfeiture.
            -- Fail closed with IDEMPOTENCY_CONFLICT instead of falsely reporting perm_banned.
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key was already used for a prior permanent-ban forfeiture. Provide a new idempotency key.',
                'reference', v_ref,
                'user_id', v_user.id,
                'email', v_email,
                'status', v_prev_status
            );
        END IF;
    END IF;

    -- Atomically ban, revoke sessions, and zero positive wallet balance in one UPDATE.
    UPDATE public.users
    SET ad_account_status = 'perm_banned',
        ad_ban_reason = v_clean_reason,
        ad_ban_until = v_ad_ban_until,
        suspended_until = v_suspended_until,
        sessions_revoked_at = NOW(),
        balance = CASE WHEN v_amount_kobo > 0 THEN 0 ELSE balance END
    WHERE id = p_user_id;

    IF v_amount_kobo > 0 THEN
        -- Record pending forfeiture in dedicated table (NEVER in system_reconciliation_logs).
        INSERT INTO public.forfeited_balances (
            user_email,
            username,
            amount,
            currency,
            reason,
            status,
            ledger_reference
        ) VALUES (
            v_email,
            v_username,
            v_bal,
            'NGN',
            'Permanent ban forfeiture — Paayh Platform Payment Rail & Maintenance Fee (Balance: ₦' || TO_CHAR(v_bal, 'FM9999999999990.00') || ')',
            'PENDING',
            v_ref
        )
        RETURNING id INTO v_forfeiture_id;

        -- Statement/audit row in public.payments.
        INSERT INTO public.payments (
            user_email,
            reference,
            amount,
            status,
            type,
            description,
            metadata,
            created_at
        ) VALUES (
            v_email,
            v_ref,
            v_bal,
            'success',
            'perm_ban_forfeiture',
            'Permanent ban balance forfeiture (' || v_safe_handle || ')',
            jsonb_build_object(
                'forfeiture_id', v_forfeiture_id,
                'admin_email', v_admin_email,
                'previous_status', v_prev_status,
                'previous_balance', v_bal,
                'reason', v_clean_reason
            ),
            NOW()
        )
        ON CONFLICT (reference) DO NOTHING;

        -- Balanced double-entry pair: DEBIT user (balance_kobo -> 0), CREDIT canonical escrow
        -- `platform@paayh.com` (recipient_balance_kobo = NULL to avoid hot-row lock contention).
        PERFORM public.write_double_entry_ledger_pair(
            v_ref,
            v_email,
            'platform@paayh.com',
            v_amount_kobo,
            v_user.id,
            NULL,
            0,
            NULL,
            jsonb_build_object(
                'source_type', 'perm_ban_forfeiture',
                'forfeiture_id', v_forfeiture_id,
                'admin_email', v_admin_email,
                'previous_status', v_prev_status,
                'reason', v_clean_reason,
                'stage', 'escrow_pending'
            )
        );
    END IF;

    -- Durable tombstone for auth/rejoin blocking.
    IF to_regclass('public.deactivated_users') IS NOT NULL THEN
        INSERT INTO public.deactivated_users (email, deactivated_at, reason, rejoined_at)
        VALUES (v_email, NOW(), 'admin_perm_banned', NULL)
        ON CONFLICT (email) DO UPDATE
            SET deactivated_at = NOW(),
                reason = 'admin_perm_banned',
                rejoined_at = NULL;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'already_perm_banned', false,
        'user_id', v_user.id,
        'email', v_email,
        'username', v_username,
        'previous_status', v_prev_status,
        'status', 'perm_banned',
        'previous_balance', v_bal,
        'forfeited', (v_amount_kobo > 0),
        'forfeited_amount', CASE WHEN v_amount_kobo > 0 THEN v_bal ELSE 0 END,
        'forfeiture_id', v_forfeiture_id,
        'reference', v_ref
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'LOCK_TIMEOUT',
            'error', 'Target account is busy processing another operation. Please retry.'
        );
END;
$$;

REVOKE ALL ON FUNCTION public.perm_ban_user_atomic(TEXT, UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.perm_ban_user_atomic(TEXT, UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT) TO service_role;


CREATE OR REPLACE FUNCTION public.claim_ad_earning_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_expected_rate NUMERIC DEFAULT NULL, -- DEPRECATED & IGNORED (Rec #11): rate is computed authoritatively in SQL
    p_device_id TEXT DEFAULT NULL,
    p_skip_ad_counter BOOLEAN DEFAULT FALSE,
    p_bonus_seconds INT DEFAULT 0,
    p_skip_progress_counter BOOLEAN DEFAULT FALSE -- Rec #15: TRUE when used:feed_progress was already burned for this token
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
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
    v_is_db_admin BOOLEAN := FALSE;
    v_is_admin_role BOOLEAN := FALSE;
    v_is_platform_affiliate BOOLEAN := FALSE;
    v_earner_is_agent BOOLEAN := FALSE;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_acct_status TEXT;
    v_is_exempt BOOLEAN := FALSE;
    v_is_monetized BOOLEAN := FALSE;

    -- Read-only agent referral pre-flight (Phase 1 — zero FOR UPDATE on agent row)
    v_ref_id BIGINT := NULL;
    v_agent_email TEXT := NULL;
    v_agent_user_id UUID := NULL;
    v_agent_is_agent BOOLEAN := FALSE;
    v_agent_banned_until TIMESTAMPTZ := NULL;
    v_agent_suspended_until TIMESTAMPTZ := NULL;
    v_agent_acct_status TEXT := 'active';
    v_agent_ad_ban_until TIMESTAMPTZ := NULL;
    v_agent_eligible BOOLEAN := FALSE;
    v_agent_rate NUMERIC(6,4) := 0.0100;
    v_agent_commission NUMERIC(12,2) := 0.00;
    v_agent_shard SMALLINT := 0;
    v_agent_sharded BOOLEAN := FALSE;
    v_comm_tx_ref TEXT := NULL;
    v_comm_meta JSONB := '{}'::jsonb;
    v_agent_comm_kobo BIGINT := 0;

    v_raw_cpi NUMERIC(12,2);
    v_user_freq_cap INT;
    v_impressions_target INT;
    v_impressions_count INT;
    v_ad_completed BOOLEAN;
    v_ad_completed_at TIMESTAMPTZ := NULL;
    v_is_final_seen_completion BOOLEAN := FALSE;
    v_from_completed_ads BOOLEAN := FALSE;
    v_ad_paused BOOLEAN;
    v_ad_is_admin BOOLEAN;
    v_ad_admin_stmt TEXT;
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

    v_duration_ms NUMERIC := 86400000;
    v_elapsed_ms NUMERIC := 0;
    v_safe_days INT := 1;
    v_base_daily_cap INT := 1;
    v_remaining_days INT := 1;
    v_daily_user_cap INT := 1;
    v_min_spacing_ms NUMERIC := 0;
    v_elapsed_since_last_ms NUMERIC := 0;
    v_retry_after_sec INT := 0;

    v_stale_cutoff TIMESTAMPTZ := NULL;
    v_remaining_budget INT := 0;
    v_reserved_slots INT := 0;
    v_unreserved_slots INT := 0;
    v_cc_enrolled_count INT := 0;
    v_cc_reserved_slots INT := 0;
    v_cc_effective_cap INT := 1;
    v_cc_stage SMALLINT := 0;
    v_cc_stale_synced_at TIMESTAMPTZ := NULL;
    v_counter_locked BOOLEAN := FALSE;

    v_imp_found BOOLEAN := FALSE;
    v_is_fresh_enrollment BOOLEAN := FALSE;
    v_existing_views INT := NULL;
    v_existing_today_views INT := 0;
    v_last_viewed_at TIMESTAMPTZ := NULL;
    v_last_earned_at TIMESTAMPTZ := NULL;
    v_earned_count INT := 0;
    v_today_earned_count INT := 0;
    v_total_earned NUMERIC(12,2) := 0.00;
    v_has_prior_earn BOOLEAN := FALSE;
    v_effective_earned_count INT := 0;
    v_effective_last_earned_at TIMESTAMPTZ := NULL;
    v_effective_today_earns INT := 0;
    v_skip_progress BOOLEAN := COALESCE(p_skip_progress_counter, FALSE);
    v_today_utc DATE := (timezone('utc'::text, now()))::date;

    v_next_clicks INT;
    v_next_level INT;
    v_next_tier TEXT;
    v_holding_cap NUMERIC(12,2);
    v_bonus_seconds INT := 0;
    v_attention_share NUMERIC(10,6) := 0.492000;
    v_earn_rate NUMERIC(12,2) := 0.00;
    v_next_bal NUMERIC(12,2);
    v_gross_credited NUMERIC(12,2) := 0.00;
    v_earner_net NUMERIC(12,2) := 0.00;
    v_platform_fee NUMERIC(12,2) := 0.00;
    v_is_capped BOOLEAN := FALSE;
    v_effective_cpi NUMERIC(12,2) := 0.00;
    v_aff_res JSONB := NULL;
    v_affiliate_credited BOOLEAN := FALSE;
    v_next_monetized TEXT;
    v_next_monetized_bool BOOLEAN := FALSE;
    v_monetization_notified BOOLEAN := FALSE;
    v_atw_notified BOOLEAN := FALSE;
    v_notifications_to_emit JSONB := '[]'::jsonb;
    v_updated_ad RECORD;
    v_is_exhausted BOOLEAN := FALSE;

    v_owner_user_id UUID := NULL;
    v_owner_biz_name TEXT;
    v_owner_first_name TEXT;
    v_owner_username TEXT;
    v_payer_email TEXT := 'platform@paayh.com';
    v_earner_net_kobo BIGINT := 0;
    v_ledger_written BOOLEAN := FALSE;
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

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_DEACTIVATED', 'error', 'Account is deactivated.');
    END IF;

    -- ========================================================================
    -- PHASE 1: READ-ONLY PRE-FLIGHT, EXEMPTION, REFERRAL & ADVERTISER LOOKUPS
    -- Executed strictly BEFORE acquiring claimant public.users FOR UPDATE so
    -- the row-lock hold window is kept as short as possible (Rec #28).
    -- ========================================================================
    SELECT
        cost_per_impression,
        COALESCE(user_frequency_cap, 1),
        COALESCE(impressions, 0),
        COALESCE(impression_count, 0),
        (completed_at IS NOT NULL),
        completed_at,
        COALESCE(is_paused, FALSE),
        COALESCE(is_admin_post, FALSE),
        admin_statement,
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
        v_ad_completed_at,
        v_ad_paused,
        v_ad_is_admin,
        v_ad_admin_stmt,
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
        IF v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN
            SELECT
                ca.cost_per_impression,
                COALESCE(ca.user_frequency_cap, 1),
                COALESCE(ca.impressions, 0),
                COALESCE(ca.impression_count, 0),
                (ca.completed_at IS NOT NULL),
                ca.completed_at,
                COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE),
                COALESCE(ca.is_admin_post, FALSE),
                to_jsonb(ca)->>'admin_statement',
                ca.created_at,
                public.safe_parse_timestamptz(to_jsonb(ca)->>'approved_at'),
                public.safe_parse_timestamptz(to_jsonb(ca)->>'scheduled_start_at'),
                public.safe_parse_timestamptz(to_jsonb(ca)->>'scheduled_end_at'),
                COALESCE(ca.campaign_days, 1),
                ca.user_email,
                CASE
                    WHEN jsonb_typeof(to_jsonb(ca)->'mutual_targets') = 'array'
                    THEN ARRAY(SELECT jsonb_array_elements_text(to_jsonb(ca)->'mutual_targets'))
                    ELSE '{}'::TEXT[]
                END,
                ca.ad_type,
                COALESCE((to_jsonb(ca)->>'is_bidded')::boolean, FALSE),
                to_jsonb(ca)->'poll_options',
                to_jsonb(ca)->>'custom_brand_name',
                to_jsonb(ca)->>'custom_sponsor_name',
                to_jsonb(ca)->>'product_name'
            INTO
                v_raw_cpi,
                v_user_freq_cap,
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused,
                v_ad_is_admin,
                v_ad_admin_stmt,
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
            FROM public.completed_ads ca
            WHERE ca.id = p_ad_id;

            IF FOUND THEN
                IF NOT v_ad_paused
                   AND NOT v_ad_is_admin
                   AND COALESCE(v_raw_cpi, 0) > 0
                   AND v_impressions_target > 0
                   AND v_impressions_count = v_impressions_target
                   AND v_ad_completed_at IS NOT NULL
                   AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
                   AND v_ad_completed_at <= now() + INTERVAL '1 minute' THEN
                    v_from_completed_ads := TRUE;
                ELSE
                    RETURN jsonb_build_object(
                        'success', false,
                        'code', 'CAMPAIGN_COMPLETED',
                        'error', 'Campaign has finished, is paused, or is outside its active schedule.'
                    );
                END IF;
            END IF;
        END IF;

        IF NOT v_from_completed_ads THEN
            RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_NOT_FOUND', 'error', 'Ad campaign is not active or does not exist.');
        END IF;
    END IF;

    IF upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'REJECTED:%'
       OR upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'BLOCKED:%' THEN
        RETURN jsonb_build_object('success', false, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign has been moderated and is not eligible for rewards.');
    END IF;

    IF v_ad_is_admin OR COALESCE(v_raw_cpi, 0) <= 0 OR COALESCE(v_impressions_target, 0) <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'PLATFORM_POST', 'error', 'Platform announcements do not pay direct earning rewards.');
    END IF;

    IF v_ad_owner_email IS NOT NULL AND lower(trim(v_ad_owner_email)) = v_email_lower THEN
        RETURN jsonb_build_object('success', false, 'code', 'SELF_EARN_FORBIDDEN', 'error', 'You cannot earn from your own campaign.');
    END IF;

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

    -- MAM #3: Enforce DB remaining-budget check even when p_skip_ad_counter = TRUE.
    -- When v_skip_progress = TRUE, /api/seen -> record_ad_seen -> increment_ad_impressions_bulk
    -- may have just incremented impression_count to equal impressions AND stamped completed_at = now()
    -- for the legitimate final viewer (allow = target within 10m when not paused; reject > or stale).
    -- When v_skip_progress = FALSE, reject completed_at or impression_count >= impressions.
    v_is_final_seen_completion := (
        v_skip_progress
        AND NOT v_ad_paused
        AND NOT v_ad_is_admin
        AND v_impressions_target > 0
        AND v_impressions_count = v_impressions_target
        AND v_ad_completed_at IS NOT NULL
        AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
        AND v_ad_completed_at <= now() + INTERVAL '1 minute'
    );
    IF (v_ad_completed AND NOT v_is_final_seen_completion)
       OR v_ad_paused
       OR v_is_future
       OR v_is_expired_platform
       OR (
           NOT v_ad_is_admin
           AND v_impressions_target > 0
           AND (
               CASE
                   WHEN v_skip_progress THEN v_impressions_count > v_impressions_target
                   ELSE v_impressions_count >= v_impressions_target
               END
           )
       ) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_COMPLETED',
            'error', 'Campaign has finished, is paused, or is outside its active schedule.'
        );
    END IF;

    v_safe_days := GREATEST(1, LEAST(90, COALESCE(v_campaign_days, 1)));
    v_duration_ms := GREATEST(3600000.0, EXTRACT(EPOCH FROM (v_eff_end - v_eff_start)) * 1000.0);
    v_elapsed_ms := GREATEST(0.0, EXTRACT(EPOCH FROM (now() - v_eff_start)) * 1000.0);
    v_remaining_days := GREATEST(1, CEIL((v_duration_ms - LEAST(v_elapsed_ms, v_duration_ms * 0.95)) / 86400000.0)::INT);
    v_base_daily_cap := GREATEST(1, CEIL(GREATEST(1, COALESCE(v_user_freq_cap, 1))::DOUBLE PRECISION / v_safe_days::DOUBLE PRECISION)::INT);

    IF v_broadening_stage >= 2 THEN
        v_daily_user_cap := GREATEST(v_base_daily_cap + 1, CEIL(v_effective_cap::DOUBLE PRECISION / GREATEST(1, v_remaining_days)::DOUBLE PRECISION)::INT);
    ELSIF v_broadening_stage = 1 THEN
        v_daily_user_cap := GREATEST(v_base_daily_cap, CEIL(v_effective_cap::DOUBLE PRECISION / GREATEST(1, v_remaining_days)::DOUBLE PRECISION)::INT);
    ELSE
        v_daily_user_cap := v_base_daily_cap;
    END IF;

    IF v_effective_cap <= 1 THEN
        v_min_spacing_ms := v_duration_ms * 2.0;
    ELSIF v_daily_user_cap > 12 THEN
        v_min_spacing_ms := GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap)));
    ELSE
        v_min_spacing_ms := GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap))));
    END IF;

    -- Read-only DB-driven exemption checks (zero hardcoded emails — matches Rec #8 / Rec #22 / MAM #2)
    SELECT EXISTS (
        SELECT 1
        FROM public.admin_roles ar
        WHERE lower(trim(ar.email)) = v_email_lower
          AND ar.is_active = TRUE
    ) INTO v_is_admin_role;

    SELECT EXISTS (
        SELECT 1
        FROM public.platform_affiliates pa
        WHERE lower(trim(pa.email)) = v_email_lower
          AND pa.is_active = TRUE
    ) INTO v_is_platform_affiliate;

    -- Read-only active referral & agent eligibility lookup (strictly NO FOR UPDATE on agent row)
    SELECT r.id, lower(trim(r.referrer_email))
    INTO v_ref_id, v_agent_email
    FROM public.referrals r
    WHERE r.referee_email = v_email_lower
      AND r.status IS DISTINCT FROM 'opted_out'
      AND COALESCE(r.is_opted_out, FALSE) = FALSE
      AND COALESCE(r.opt_out_status, 'none') NOT IN ('accepted', 'forced')
    LIMIT 1;

    IF v_ref_id IS NOT NULL
       AND v_agent_email IS NOT NULL
       AND v_agent_email <> ''
       AND v_agent_email <> v_email_lower
       AND NOT EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_agent_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        SELECT
            u.id,
            COALESCE(u.is_agent, FALSE),
            u.agent_banned_until,
            u.suspended_until,
            lower(trim(COALESCE(u.ad_account_status, 'active'))),
            public.safe_parse_timestamptz(to_jsonb(u)->>'ad_ban_until')
        INTO
            v_agent_user_id,
            v_agent_is_agent,
            v_agent_banned_until,
            v_agent_suspended_until,
            v_agent_acct_status,
            v_agent_ad_ban_until
        FROM public.users u
        WHERE u.email = v_agent_email
        ORDER BY u.created_at ASC
        LIMIT 1;

        v_agent_eligible := (
            v_agent_user_id IS NOT NULL
            AND COALESCE(v_agent_is_agent, FALSE) = TRUE
            AND (v_agent_banned_until IS NULL OR v_agent_banned_until <= now())
            AND (v_agent_suspended_until IS NULL OR v_agent_suspended_until <= now())
            AND v_agent_acct_status NOT IN ('perm_banned', 'banned', 'deactivated')
            AND NOT (
                v_agent_acct_status IN ('temp_banned', 'temp_blocked', 'suspended')
                AND (v_agent_ad_ban_until IS NULL OR v_agent_ad_ban_until > now())
            )
            AND (v_agent_ad_ban_until IS NULL OR v_agent_ad_ban_until <= now())
        );
    END IF;

    -- Read-only advertiser & statement enrichment lookups (strictly BEFORE users FOR UPDATE)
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
        v_payer_email := lower(trim(v_ad_owner_email));
        SELECT id, business_name, "firstName", username
        INTO v_owner_user_id, v_owner_biz_name, v_owner_first_name, v_owner_username
        FROM public.users
        WHERE email = v_payer_email
        ORDER BY created_at ASC
        LIMIT 1;
    ELSE
        v_payer_email := 'platform@paayh.com';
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

    -- ========================================================================
    -- PHASE 2: MINIMAL CRITICAL SECTION (claimant users FOR UPDATE)
    -- ========================================================================
    SELECT
        u.id,
        COALESCE(u.balance, 0),
        COALESCE(u.monetization_clicks, 0),
        COALESCE(u.attention_worth_score, 0.1000),
        COALESCE(u.atw_tier, 'ATW1'),
        lower(COALESCE(u.monetized::TEXT, 'false')),
        COALESCE(u.is_affiliate, FALSE),
        COALESCE(u.is_career, FALSE),
        (
            lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes')
            OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
        ),
        COALESCE(u.is_agent, FALSE),
        COALESCE(u.has_cancelled_monetization, FALSE),
        u.suspended_until,
        lower(trim(COALESCE(u.ad_account_status, 'active')))
    INTO
        v_user_id,
        v_current_bal,
        v_current_clicks,
        v_attention_score,
        v_current_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_is_db_admin,
        v_earner_is_agent,
        v_has_cancelled,
        v_suspended_until,
        v_acct_status
    FROM public.users u
    WHERE u.email = v_email_lower
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found.');
    END IF;

    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'temp_banned', 'suspended', 'deactivated') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently restricted from earning.'
        );
    END IF;

    IF v_suspended_until IS NOT NULL AND v_suspended_until > now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently suspended.',
            'suspended_until', v_suspended_until
        );
    END IF;

    -- MAM #3: Full DB-driven exemption parity (zero hardcoded emails)
    v_is_exempt := (v_is_affiliate OR v_is_career OR v_is_db_admin OR v_is_admin_role OR v_is_platform_affiliate);

    v_is_monetized := (
        NOT COALESCE(v_has_cancelled, FALSE)
        AND v_monetized_val <> 'no'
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
        COALESCE(view_count, 0),
        CASE
            WHEN last_viewed_at IS NOT NULL AND (last_viewed_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(today_view_count, 0)
            ELSE 0
        END,
        last_viewed_at,
        last_earned_at,
        COALESCE(earned_count, 0),
        CASE
            WHEN last_earned_at IS NOT NULL AND (last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(today_earned_count, 0)
            ELSE 0
        END,
        COALESCE(total_earned, 0.00)
    INTO
        v_existing_views,
        v_existing_today_views,
        v_last_viewed_at,
        v_last_earned_at,
        v_earned_count,
        v_today_earned_count,
        v_total_earned
    FROM public.ad_impressions
    WHERE ad_id = p_ad_id
      AND user_email = v_email_lower
    FOR UPDATE;

    v_imp_found := FOUND;
    v_is_fresh_enrollment := (NOT v_imp_found OR COALESCE(v_existing_views, 0) = 0);

    -- Rec #15: Derive authoritative earn-only history so prior /api/seen, CTA clicks, or Poll votes
    -- NEVER falsely trigger FREQUENCY_CAP_REACHED or 429 RETARGET_COOLDOWN on a user's first Earn+.
    v_has_prior_earn := (
        v_last_earned_at IS NOT NULL
        OR COALESCE(v_earned_count, 0) > 0
        OR (COALESCE(v_existing_views, 0) > 0 AND COALESCE(v_total_earned, 0.00) > 0)
    );
    v_effective_earned_count := CASE
        WHEN COALESCE(v_earned_count, 0) > 0 THEN v_earned_count
        WHEN v_last_earned_at IS NOT NULL THEN GREATEST(1, COALESCE(v_existing_views, 1))
        WHEN COALESCE(v_existing_views, 0) > 0 AND COALESCE(v_total_earned, 0.00) > 0 THEN GREATEST(1, v_existing_views)
        ELSE 0
    END;
    v_effective_last_earned_at := COALESCE(
        v_last_earned_at,
        CASE WHEN COALESCE(v_total_earned, 0.00) > 0 THEN v_last_viewed_at ELSE NULL END
    );
    v_effective_today_earns := CASE
        WHEN v_effective_last_earned_at IS NOT NULL AND (v_effective_last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
        THEN CASE
            WHEN COALESCE(v_today_earned_count, 0) > 0 THEN v_today_earned_count
            ELSE COALESCE(v_existing_today_views, 0)
        END
        ELSE 0
    END;

    -- Step 4 / P0-5: When reading from archived completed_ads inside the 10-minute
    -- final-viewer grace window, require database-level ad_impressions seen proof
    -- so only a viewer who actually recorded a view within 10 minutes can earn.
    IF v_from_completed_ads THEN
        IF NOT v_imp_found
           OR COALESCE(v_existing_views, 0) <= 0
           OR v_last_viewed_at IS NULL
           OR v_last_viewed_at < now() - INTERVAL '10 minutes'
           OR v_last_viewed_at > now() + INTERVAL '1 minute'
           OR (v_has_prior_earn AND COALESCE(v_existing_views, 0) <= v_effective_earned_count) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished and final-viewer eligibility could not be verified.'
            );
        END IF;
    END IF;

    -- Rec #28: O(1) Cohort Lock-In Guard via public.ad_cohort_counters.
    IF NOT v_skip_progress AND v_is_fresh_enrollment AND v_effective_cap > 1 THEN
        IF v_broadening_stage >= 2 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(21600.0, v_min_spacing_ms / 1000.0));
        ELSIF v_broadening_stage = 1 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(86400.0, (v_min_spacing_ms * 2.0) / 1000.0));
        ELSE
            v_stale_cutoff := NULL;
        END IF;

        SELECT acc.enrolled_count, acc.reserved_slots, acc.effective_cap, acc.broadening_stage, acc.stale_synced_at
        INTO v_cc_enrolled_count, v_cc_reserved_slots, v_cc_effective_cap, v_cc_stage, v_cc_stale_synced_at
        FROM public.ad_cohort_counters acc
        WHERE acc.ad_id = p_ad_id
        FOR UPDATE;

        v_counter_locked := FOUND;

        IF NOT v_counter_locked THEN
            INSERT INTO public.ad_cohort_counters (
                ad_id, enrolled_count, reserved_slots, effective_cap, broadening_stage, stale_synced_at, updated_at
            )
            SELECT
                p_ad_id,
                COUNT(*)::INT,
                COALESCE(SUM(v_effective_cap - ai.view_count), 0)::INT,
                v_effective_cap,
                v_broadening_stage,
                CASE WHEN v_broadening_stage >= 1 THEN now() ELSE NULL END,
                now()
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_effective_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
                    AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
              )
            ON CONFLICT (ad_id) DO NOTHING;

            SELECT acc.enrolled_count, acc.reserved_slots, acc.effective_cap, acc.broadening_stage, acc.stale_synced_at
            INTO v_cc_enrolled_count, v_cc_reserved_slots, v_cc_effective_cap, v_cc_stage, v_cc_stale_synced_at
            FROM public.ad_cohort_counters acc
            WHERE acc.ad_id = p_ad_id
            FOR UPDATE;

            v_counter_locked := FOUND;
        ELSIF v_cc_effective_cap <> v_effective_cap
              OR v_cc_stage < v_broadening_stage
              OR (v_broadening_stage >= 1 AND (v_cc_stale_synced_at IS NULL OR v_cc_stale_synced_at < now() - INTERVAL '1 hour')) THEN
            SELECT
                COUNT(*)::INT,
                COALESCE(SUM(v_effective_cap - ai.view_count), 0)::INT
            INTO v_cc_enrolled_count, v_cc_reserved_slots
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_effective_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
                    AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
              );

            UPDATE public.ad_cohort_counters
            SET enrolled_count = v_cc_enrolled_count,
                reserved_slots = v_cc_reserved_slots,
                effective_cap = v_effective_cap,
                broadening_stage = GREATEST(broadening_stage, v_broadening_stage),
                stale_synced_at = CASE WHEN v_broadening_stage >= 1 THEN now() ELSE stale_synced_at END,
                updated_at = now()
            WHERE ad_id = p_ad_id;
            v_cc_effective_cap := v_effective_cap;
        END IF;

        SELECT GREATEST(0, COALESCE(impressions, 0) - COALESCE(impression_count, 0))
        INTO v_remaining_budget
        FROM public.addsactive
        WHERE id = p_ad_id;

        v_reserved_slots := LEAST(v_remaining_budget, GREATEST(0, COALESCE(v_cc_reserved_slots, 0)));
        v_unreserved_slots := GREATEST(0, v_remaining_budget - v_reserved_slots);

        IF v_remaining_budget <= 0 THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has reached its impression budget.'
            );
        END IF;

        IF v_unreserved_slots < v_effective_cap
           AND v_broadening_stage < 2
           AND NOT ((v_impressions_target < v_effective_cap OR v_reserved_slots = 0) AND v_unreserved_slots > 0) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'SLOTS_RESERVED',
                'error', 'This campaign''s remaining slots are currently reserved for enrolled viewers.',
                'reserved_slots', v_reserved_slots,
                'unreserved_slots', v_unreserved_slots,
                'effective_user_cap', v_effective_cap,
                'broadening_stage', v_broadening_stage
            );
        END IF;
    ELSIF NOT v_skip_progress AND v_effective_cap > 1 THEN
        SELECT acc.effective_cap
        INTO v_cc_effective_cap
        FROM public.ad_cohort_counters acc
        WHERE acc.ad_id = p_ad_id
        FOR UPDATE;

        v_counter_locked := FOUND;
    END IF;

    IF v_effective_earned_count >= v_effective_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'FREQUENCY_CAP_REACHED',
            'error', 'Frequency cap reached for this campaign.',
            'views', COALESCE(v_existing_views, v_effective_earned_count),
            'views_used', COALESCE(v_existing_views, v_effective_earned_count),
            'earned_count', v_effective_earned_count,
            'cap', v_effective_cap,
            'max_views', v_effective_cap,
            'daily_user_cap', v_daily_user_cap,
            'is_rollover', v_is_rollover,
            'broadening_stage', v_broadening_stage
        );
    END IF;

    IF v_has_prior_earn AND v_effective_today_earns >= v_daily_user_cap THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'RETARGET_COOLDOWN',
            'error', 'Daily retarget earn limit reached for this campaign. Please try again tomorrow.',
            'views', COALESCE(v_existing_views, 0),
            'views_used', COALESCE(v_existing_views, 0),
            'earned_count', v_effective_earned_count,
            'cap', v_effective_cap,
            'daily_user_cap', v_daily_user_cap,
            'retryAfterSeconds', 3600
        );
    END IF;

    IF v_has_prior_earn AND v_effective_last_earned_at IS NOT NULL THEN
        v_elapsed_since_last_ms := GREATEST(0.0, EXTRACT(EPOCH FROM (now() - v_effective_last_earned_at)) * 1000.0);
        IF (v_elapsed_since_last_ms + 120000.0) < v_min_spacing_ms THEN
            v_retry_after_sec := GREATEST(1, CEIL((v_min_spacing_ms - v_elapsed_since_last_ms) / 1000.0)::INT);
            RETURN jsonb_build_object(
                'success', false,
                'code', 'RETARGET_COOLDOWN',
                'error', 'Retarget earn reward is spaced across 24 hours. Please try again later.',
                'views', COALESCE(v_existing_views, 0),
                'views_used', COALESCE(v_existing_views, 0),
                'earned_count', v_effective_earned_count,
                'cap', v_effective_cap,
                'daily_user_cap', v_daily_user_cap,
                'retryAfterSeconds', v_retry_after_sec
            );
        END IF;
    END IF;

    IF NOT v_from_completed_ads AND NOT COALESCE(p_skip_ad_counter, FALSE) THEN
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
    ELSE
        -- MAM #3: Live DB remaining-budget guard even when p_skip_ad_counter = TRUE
        -- (does NOT increment impression_count, does NOT take FOR UPDATE hot-row lock).
        -- When v_skip_progress = TRUE (/api/seen already reserved/counted this exact view),
        -- impression_count = impressions is allowed for the legitimate final viewer;
        -- strictly reject when impression_count > impressions.
        IF v_from_completed_ads THEN
            SELECT
                COALESCE(ca.impressions, 0),
                COALESCE(ca.impression_count, 0),
                (ca.completed_at IS NOT NULL),
                ca.completed_at,
                COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE)
            INTO
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused
            FROM public.completed_ads ca
            WHERE ca.id = p_ad_id;
        ELSE
            SELECT
                COALESCE(impressions, 0),
                COALESCE(impression_count, 0),
                (completed_at IS NOT NULL),
                completed_at,
                COALESCE(is_paused, FALSE)
            INTO
                v_impressions_target,
                v_impressions_count,
                v_ad_completed,
                v_ad_completed_at,
                v_ad_paused
            FROM public.addsactive
            WHERE id = p_ad_id;

            IF NOT FOUND AND v_skip_progress AND to_regclass('public.completed_ads') IS NOT NULL THEN
                SELECT
                    COALESCE(ca.impressions, 0),
                    COALESCE(ca.impression_count, 0),
                    (ca.completed_at IS NOT NULL),
                    ca.completed_at,
                    COALESCE((to_jsonb(ca)->>'is_paused')::boolean, FALSE),
                    COALESCE(ca.is_admin_post, FALSE),
                    ca.cost_per_impression,
                    to_jsonb(ca)->>'admin_statement'
                INTO
                    v_impressions_target,
                    v_impressions_count,
                    v_ad_completed,
                    v_ad_completed_at,
                    v_ad_paused,
                    v_ad_is_admin,
                    v_raw_cpi,
                    v_ad_admin_stmt
                FROM public.completed_ads ca
                WHERE ca.id = p_ad_id;

                IF FOUND THEN
                    IF upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'REJECTED:%'
                       OR upper(trim(COALESCE(v_ad_admin_stmt, ''))) LIKE 'BLOCKED:%'
                       OR v_ad_is_admin
                       OR COALESCE(v_raw_cpi, 0) <= 0
                       OR NOT v_imp_found
                       OR COALESCE(v_existing_views, 0) <= 0
                       OR v_last_viewed_at IS NULL
                       OR v_last_viewed_at < now() - INTERVAL '10 minutes'
                       OR v_last_viewed_at > now() + INTERVAL '1 minute'
                       OR (v_has_prior_earn AND COALESCE(v_existing_views, 0) <= v_effective_earned_count) THEN
                        RETURN jsonb_build_object(
                            'success', false,
                            'code', 'CAMPAIGN_COMPLETED',
                            'error', 'Campaign has finished and final-viewer eligibility could not be verified.'
                        );
                    END IF;
                    v_from_completed_ads := TRUE;
                END IF;
            END IF;
        END IF;

        v_is_final_seen_completion := (
            v_skip_progress
            AND NOT v_ad_paused
            AND NOT v_ad_is_admin
            AND v_impressions_target > 0
            AND v_impressions_count = v_impressions_target
            AND v_ad_completed_at IS NOT NULL
            AND v_ad_completed_at >= now() - INTERVAL '10 minutes'
            AND v_ad_completed_at <= now() + INTERVAL '1 minute'
        );

        IF NOT FOUND
           OR (v_ad_completed AND NOT v_is_final_seen_completion)
           OR v_ad_paused
           OR (
               NOT v_ad_is_admin
               AND v_impressions_target > 0
               AND (
                   CASE
                       WHEN v_skip_progress THEN v_impressions_count > v_impressions_target
                       ELSE v_impressions_count >= v_impressions_target
                   END
               )
           ) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'CAMPAIGN_COMPLETED',
                'error', 'Campaign has finished, is paused, or reached its impression budget.'
            );
        END IF;
        IF v_is_final_seen_completion THEN
            v_is_exhausted := TRUE;
        END IF;
    END IF;

    -- Rec #15: Do not double-increment monetization_clicks when /api/seen, click, or poll
    -- already credited progress for this exact feed token.
    v_next_clicks := CASE WHEN v_skip_progress THEN v_current_clicks ELSE v_current_clicks + 1 END;
    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_current_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;
    v_holding_cap := CASE WHEN v_is_exempt THEN 999999999.00 ELSE (v_next_level * 30000.00)::NUMERIC(12,2) END;

    -- Rec #11: Authoritative payout rate from addsactive.cost_per_impression and bounded
    -- server-verified p_bonus_seconds. Caller-supplied p_expected_rate is NEVER trusted.
    -- Mandate: 18% minimum platform charge (49.2% mandatory 20s -> 82.0% max w/ optional 20s).
    v_raw_cpi := GREATEST(0.00, COALESCE(v_raw_cpi, 25.00));
    v_bonus_seconds := LEAST(GREATEST(COALESCE(p_bonus_seconds, 0), 0), 20);
    IF v_has_prior_earn AND v_effective_last_earned_at IS NOT NULL THEN
        v_bonus_seconds := LEAST(
            v_bonus_seconds,
            LEAST(20, GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - v_effective_last_earned_at))) - 20))::INT
        );
    END IF;
    v_attention_share := 0.492 + (v_bonus_seconds::NUMERIC / 20.0) * 0.328;
    v_earn_rate := ROUND((v_raw_cpi * v_attention_share)::numeric, 2);

    IF v_current_bal >= v_holding_cap THEN
        v_is_capped := TRUE;
        v_gross_credited := 0.00;
    ELSE
        v_gross_credited := GREATEST(
            0.00,
            ROUND((LEAST(v_holding_cap, ROUND((v_current_bal + v_earn_rate)::numeric, 2)) - v_current_bal)::numeric, 2)
        );
        v_is_capped := ((v_current_bal + v_gross_credited) >= v_holding_cap AND v_gross_credited < v_earn_rate);
    END IF;

    -- MAM #3: Atomic agent commission calculation (deducted from earner's gross share).
    -- Conservation invariant: v_earner_net + v_agent_commission = v_gross_credited (kobo-exact).
    -- Mandate: 1% if earner is NOT an agent, 2% if earner IS an agent.
    v_agent_rate := CASE WHEN v_earner_is_agent THEN 0.0200 ELSE 0.0100 END;
    IF v_is_monetized AND v_gross_credited > 0 AND v_agent_eligible THEN
        v_agent_commission := LEAST(v_gross_credited, ROUND(v_gross_credited * v_agent_rate, 2));
    ELSE
        v_agent_commission := 0.00;
    END IF;
    v_earner_net := GREATEST(0.00, ROUND(v_gross_credited - v_agent_commission, 2));
    v_next_bal := ROUND(v_current_bal + v_earner_net, 2);

    -- Platform fee & affiliate pool basis (computed from gross_credited so agent cut never shrinks 1.8% pool)
    IF v_gross_credited > 0 AND v_earn_rate > 0 THEN
        v_effective_cpi := ROUND(v_raw_cpi * (v_gross_credited / v_earn_rate), 2);
        v_platform_fee := GREATEST(0.00, ROUND(v_effective_cpi - v_gross_credited, 2));
    ELSE
        v_effective_cpi := 0.00;
        v_platform_fee := 0.00;
    END IF;

    -- MAM #3: Fix ad_impressions.view_count double-count race.
    -- When v_skip_progress = TRUE (/api/seen already buffered +1 in Redis), insert
    -- initial view_count = 0 & today_view_count = 0 (and do NOT force GREATEST(1, ...)
    -- on conflict) so the flush worker's +1 lands at exactly 1 (never 2).
    INSERT INTO public.ad_impressions (
        ad_id, user_email, view_count, today_view_count, last_viewed_at,
        last_earned_at, earned_count, today_earned_count
    )
    VALUES (
        p_ad_id,
        v_email_lower,
        CASE WHEN v_skip_progress THEN 0 ELSE 1 END,
        CASE WHEN v_skip_progress THEN 0 ELSE 1 END,
        now(),
        now(),
        1,
        1
    )
    ON CONFLICT (ad_id, user_email) DO UPDATE SET
        view_count = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.view_count, 0)
            ELSE COALESCE(public.ad_impressions.view_count, 0) + 1
        END,
        today_view_count = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.today_view_count, 0)
            WHEN public.ad_impressions.last_viewed_at IS NOT NULL
                 AND (public.ad_impressions.last_viewed_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN COALESCE(public.ad_impressions.today_view_count, 0) + 1
            ELSE 1
        END,
        last_viewed_at = CASE
            WHEN v_skip_progress THEN COALESCE(public.ad_impressions.last_viewed_at, now())
            ELSE now()
        END,
        last_earned_at = now(),
        earned_count = GREATEST(COALESCE(public.ad_impressions.earned_count, 0), v_effective_earned_count) + 1,
        today_earned_count = CASE
            WHEN v_effective_last_earned_at IS NOT NULL
                 AND (v_effective_last_earned_at AT TIME ZONE 'utc')::date = v_today_utc
            THEN v_effective_today_earns + 1
            ELSE 1
        END;

    -- Rec #28: Atomic O(1) cohort counter maintenance.
    IF NOT v_skip_progress AND v_effective_cap > 1 AND v_counter_locked THEN
        IF v_is_exhausted THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = 0,
                reserved_slots = 0,
                effective_cap = v_effective_cap,
                broadening_stage = GREATEST(broadening_stage, v_broadening_stage),
                updated_at = now()
            WHERE ad_id = p_ad_id;
        ELSIF v_is_fresh_enrollment THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = enrolled_count + 1,
                reserved_slots = reserved_slots + GREATEST(0, v_effective_cap - 1),
                updated_at = now()
            WHERE ad_id = p_ad_id
              AND effective_cap = v_effective_cap;
        ELSIF v_cc_effective_cap = v_effective_cap AND COALESCE(v_existing_views, 0) < v_effective_cap THEN
            IF (COALESCE(v_existing_views, 0) + 1) >= v_effective_cap THEN
                UPDATE public.ad_cohort_counters
                SET enrolled_count = GREATEST(0, enrolled_count - 1),
                    reserved_slots = GREATEST(0, reserved_slots - 1),
                    updated_at = now()
                WHERE ad_id = p_ad_id;
            ELSE
                UPDATE public.ad_cohort_counters
                SET reserved_slots = GREATEST(0, reserved_slots - 1),
                    updated_at = now()
                WHERE ad_id = p_ad_id;
            END IF;
        END IF;
    END IF;

    v_next_monetized_bool := (NOT v_has_cancelled AND (v_is_monetized OR v_next_clicks >= 500));
    v_next_monetized := CASE WHEN v_next_monetized_bool THEN 'true' ELSE 'false' END;

    -- Updates strictly the claimant's own row (never any agent or affiliate row)
    UPDATE public.users
    SET
        balance = v_next_bal,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = v_next_monetized,
        monetized_at = CASE WHEN v_next_monetized_bool THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- MANDATORY statement + balanced double-entry ledger writes (Rec #5 & MAM #3 — ZERO silent swallows)
    IF v_gross_credited > 0 THEN
        IF to_regclass('public.payments') IS NULL THEN
            RAISE EXCEPTION 'Cannot credit user earning: public.payments statement table is missing.'
                USING ERRCODE = '42P01';
        END IF;

        v_tx_ref := 'earn_' || replace(gen_random_uuid()::text, '-', '');
        IF v_agent_commission > 0 THEN
            v_comm_tx_ref := v_tx_ref || '_agent_comm';
        END IF;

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
            'bonus_seconds', v_bonus_seconds,
            'focus_duration_seconds', 20 + v_bonus_seconds,
            'attention_share', ROUND(v_attention_share, 4),
            'gross_amount', v_gross_credited,
            'net_amount', v_earner_net,
            'platform_fee', v_platform_fee,
            'agent_commission_deducted', v_agent_commission,
            'agent_commission_rate', CASE WHEN v_agent_commission > 0 THEN v_agent_rate ELSE 0 END,
            'agent_email', CASE WHEN v_agent_commission > 0 THEN v_agent_email ELSE NULL END,
            'agent_commission_reference', v_comm_tx_ref
        );

        -- 1. Earner net payments row + balanced double-entry ledger pair (exact match: earner_net)
        IF v_earner_net > 0 THEN
            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_email_lower, v_tx_ref, v_earner_net, 'NGN', 'success', 'earning', v_description, v_earning_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;

            v_earner_net_kobo := ROUND(v_earner_net * 100)::BIGINT;
            PERFORM public.write_double_entry_ledger_pair(
                v_tx_ref,
                v_payer_email,
                v_email_lower,
                v_earner_net_kobo,
                v_owner_user_id,
                v_user_id,
                NULL,
                ROUND(v_next_bal * 100)::BIGINT,
                v_earning_meta || jsonb_build_object('source_type', 'ad_earning')
            );
            v_ledger_written := TRUE;
        END IF;

        -- 2. Agent commission: 64-way sharded credit + referral stats + log + payments row + ledger pair
        IF v_agent_commission > 0 THEN
            IF to_regclass('public.agent_commission_shards') IS NULL THEN
                RAISE EXCEPTION 'Cannot credit agent commission: public.agent_commission_shards table is missing.'
                    USING ERRCODE = '42P01';
            END IF;

            v_agent_sharded := TRUE;
            v_agent_shard := (
                (hashtextextended(v_email_lower || ':' || COALESCE(p_ad_id::TEXT, ''), 0) & 9223372036854775807) % 64
            )::SMALLINT;

            INSERT INTO public.agent_commission_shards (agent_email, shard_id, pending_amount, updated_at)
            VALUES (v_agent_email, v_agent_shard, v_agent_commission, timezone('utc'::text, now()))
            ON CONFLICT (agent_email, shard_id)
            DO UPDATE SET
                pending_amount = ROUND(public.agent_commission_shards.pending_amount + EXCLUDED.pending_amount, 4),
                updated_at = timezone('utc'::text, now());

            UPDATE public.referrals
            SET total_commission_earned = ROUND(COALESCE(total_commission_earned, 0) + v_agent_commission, 2),
                commission_rate = v_agent_rate
            WHERE id = v_ref_id;

            IF to_regclass('public.agent_commission_logs') IS NOT NULL THEN
                INSERT INTO public.agent_commission_logs (
                    agent_email, referee_email, source_type, ad_id, gross_earning, deducted_commission, net_referee_earning, commission_rate
                ) VALUES (
                    v_agent_email, v_email_lower, 'ad_earn', p_ad_id, v_gross_credited, v_agent_commission, v_earner_net, v_agent_rate
                );
            END IF;

            v_comm_meta := jsonb_build_object(
                'ad_id', p_ad_id::TEXT,
                'parent_earning_reference', v_tx_ref,
                'referee_email', v_email_lower,
                'gross_earning', v_gross_credited,
                'net_referee_earning', v_earner_net,
                'commission_amount', v_agent_commission,
                'commission_rate', v_agent_rate,
                'sharded', TRUE
            );

            INSERT INTO public.payments (
                user_email, reference, amount, currency, status, type, description, metadata, created_at
            ) VALUES (
                v_agent_email, v_comm_tx_ref, v_agent_commission, 'NGN', 'success', 'agent_commission',
                'Agent commission from ad earning', v_comm_meta, now()
            )
            ON CONFLICT (reference) DO NOTHING;

            v_agent_comm_kobo := ROUND(v_agent_commission * 100)::BIGINT;
            PERFORM public.write_double_entry_ledger_pair(
                v_comm_tx_ref,
                v_payer_email,
                v_agent_email,
                v_agent_comm_kobo,
                v_owner_user_id,
                v_agent_user_id,
                NULL,
                NULL,
                v_comm_meta || jsonb_build_object('source_type', 'agent_commission')
            );
            v_ledger_written := TRUE;
        END IF;
    END IF;

    -- Rec #28: Always write affiliate yield (1.8% of effective CPI) to 64-way affiliate_yield_shards
    IF v_is_monetized AND v_gross_credited > 0 AND v_effective_cpi > 0 THEN
        v_aff_res := public.credit_affiliate_platform_share_atomic(v_effective_cpi, p_ad_id::TEXT, v_email_lower);
        v_affiliate_credited := COALESCE((v_aff_res->>'success')::boolean, FALSE);
    END IF;

    -- MAM #10: Populate public.user_monetization_daily atomically with committed earn claims.
    -- Zero double-count:
    --   - When v_skip_progress = TRUE (/api/seen already buffered +1 view & +20s base in Redis),
    --     only add bonus focus seconds [0..20] and exact earner net payout (matches payments.amount).
    --   - When v_skip_progress = FALSE (direct earn without prior /api/seen),
    --     also record +1 click and +20s mandatory base attention.
    IF v_skip_progress THEN
        IF v_earner_net > 0 OR v_bonus_seconds > 0 THEN
            INSERT INTO public.user_monetization_daily (
                user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn, updated_at
            )
            VALUES (
                v_email_lower,
                v_today_utc,
                GREATEST(0, v_bonus_seconds)::BIGINT,
                0,
                0,
                GREATEST(0, v_earner_net)::NUMERIC(18, 4),
                now()
            )
            ON CONFLICT (user_email, day_date) DO UPDATE SET
                time_spent_seconds = public.user_monetization_daily.time_spent_seconds + EXCLUDED.time_spent_seconds,
                amount_earned_ngn = public.user_monetization_daily.amount_earned_ngn + EXCLUDED.amount_earned_ngn,
                updated_at = now();
        END IF;
    ELSE
        INSERT INTO public.user_monetization_daily (
            user_email, day_date, time_spent_seconds, clicks_count, cta_clicks_count, amount_earned_ngn, updated_at
        )
        VALUES (
            v_email_lower,
            v_today_utc,
            (20 + GREATEST(0, v_bonus_seconds))::BIGINT,
            1,
            0,
            GREATEST(0, v_earner_net)::NUMERIC(18, 4),
            now()
        )
        ON CONFLICT (user_email, day_date) DO UPDATE SET
            time_spent_seconds = public.user_monetization_daily.time_spent_seconds + EXCLUDED.time_spent_seconds,
            clicks_count = LEAST(
                2147483647,
                public.user_monetization_daily.clicks_count::BIGINT + EXCLUDED.clicks_count::BIGINT
            )::INTEGER,
            amount_earned_ngn = public.user_monetization_daily.amount_earned_ngn + EXCLUDED.amount_earned_ngn,
            updated_at = now();
    END IF;

    -- ========================================================================
    -- PHASE 3: ASYNC MILESTONE NOTIFICATION PAYLOAD (Rec #28)
    -- ========================================================================
    IF NOT v_skip_progress
       AND NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_monetized_bool
       AND v_next_clicks >= 500
       AND (NOT v_is_monetized OR v_current_clicks < 500 OR v_next_clicks = 500) THEN
        v_notifications_to_emit := v_notifications_to_emit || jsonb_build_array(
            jsonb_build_object(
                'type', 'monetization_unlocked',
                'title', 'Monetization Unlocked! Welcome to ATW1',
                'message', 'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.',
                'dedup_lookback_days', 7
            )
        );
    END IF;

    IF NOT v_skip_progress
       AND NOT v_is_exempt
       AND NOT v_has_cancelled
       AND v_next_level >= 2
       AND v_next_level > v_old_level THEN
        v_notifications_to_emit := v_notifications_to_emit || jsonb_build_array(
            jsonb_build_object(
                'type', 'atw_upgraded',
                'title', 'ATW Level Upgraded to ' || v_next_tier,
                'message', 'Congratulations! Your ATW level has increased to ' || v_next_tier ||
                ', raising your new balance cap to ₦' || trim(to_char(v_next_level * 30000, '999,999,990')) ||
                '. Please withdraw your earnings promptly so you don''t hit your limit.',
                'dedup_lookback_days', 180
            )
        );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'CLAIMED',
        'new_balance', v_next_bal,
        'credited', v_earner_net,
        'net_credited', v_earner_net,
        'earner_net_amount', v_earner_net,
        'gross_credited', v_gross_credited,
        'platform_fee', v_platform_fee,
        'agent_commission_applied', TRUE,
        'agent_commission_amount', v_agent_commission,
        'agent_commission_rate', CASE WHEN v_agent_commission > 0 THEN v_agent_rate ELSE 0 END,
        'agent_email', CASE WHEN v_agent_commission > 0 THEN v_agent_email ELSE NULL END,
        'agent_commission_reference', v_comm_tx_ref,
        'agent_commission_sharded', v_agent_sharded,
        'raw_cpi', v_raw_cpi,
        'raw_earn_rate', v_earn_rate,
        'bonus_seconds', v_bonus_seconds,
        'attention_share', ROUND(v_attention_share, 4),
        'affiliate_credited', v_affiliate_credited,
        'ledger_entries_written', v_ledger_written,
        'is_exempt', v_is_exempt,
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
        'notifications_to_emit', v_notifications_to_emit,
        'is_exhausted', v_is_exhausted,
        'from_completed_ads', v_from_completed_ads,
        'progress_skipped', v_skip_progress,
        'last_earned_at', now(),
        'earned_count', v_effective_earned_count + 1,
        'views_used', CASE WHEN v_skip_progress THEN GREATEST(1, COALESCE(v_existing_views, 1)) ELSE COALESCE(v_existing_views, 0) + 1 END,
        'today_views_used', CASE WHEN v_skip_progress THEN GREATEST(1, COALESCE(v_existing_today_views, 1)) ELSE COALESCE(v_existing_today_views, 0) + 1 END,
        'max_views', v_effective_cap,
        'effective_user_cap', v_effective_cap,
        'daily_user_cap', v_daily_user_cap,
        'min_spacing_ms', v_min_spacing_ms,
        'is_rollover', v_is_rollover,
        'broadening_stage', v_broadening_stage,
        'transaction_reference', v_tx_ref,
        'earning_metadata', v_earning_meta
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Campaign or account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_earning_atomic(UUID, TEXT, NUMERIC, TEXT, BOOLEAN, INT, BOOLEAN) TO service_role;


CREATE OR REPLACE FUNCTION public.apply_agent_commission_atomic(
    p_earner_email TEXT,
    p_gross_amount NUMERIC,
    p_ad_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_earner_email TEXT := lower(trim(COALESCE(p_earner_email, '')));
    v_ref_row RECORD;
    v_agent_email TEXT;
    v_earner_id UUID;
    v_earner_bal NUMERIC(12,2);
    v_earner_is_agent BOOLEAN;
    v_earner_monetized BOOLEAN;
    v_is_admin_role BOOLEAN := FALSE;
    v_is_platform_affiliate BOOLEAN := FALSE;
    v_agent_id UUID;
    v_agent_is_agent BOOLEAN := FALSE;
    v_agent_banned_until TIMESTAMPTZ;
    v_agent_suspended_until TIMESTAMPTZ;
    v_agent_acct_status TEXT := 'active';
    v_agent_ad_ban_until TIMESTAMPTZ;
    v_rate NUMERIC(6,4);
    v_requested_deduct NUMERIC(12,2);
    v_deducted NUMERIC(12,2);
    v_net_earner NUMERIC(12,2);
    v_earner_new_bal NUMERIC(12,2);
    v_agent_new_bal NUMERIC(12,2) := NULL;
    v_drained NUMERIC(14,2) := 0.00;
    v_shard SMALLINT;
    v_sharded BOOLEAN := FALSE;
BEGIN
    IF v_earner_email = '' OR p_gross_amount IS NULL OR p_gross_amount <= 0 THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_earner_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'EARNER_DEACTIVATED');
    END IF;

    SELECT id, lower(trim(referrer_email)) AS referrer_email, status, opt_out_status, is_opted_out
    INTO v_ref_row
    FROM public.referrals
    WHERE referee_email = v_earner_email
      AND status IS DISTINCT FROM 'opted_out'
      AND COALESCE(is_opted_out, FALSE) = FALSE
      AND COALESCE(opt_out_status, 'none') NOT IN ('accepted', 'forced')
    LIMIT 1;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    v_agent_email := v_ref_row.referrer_email;
    IF v_agent_email IS NULL OR v_agent_email = '' OR v_agent_email = v_earner_email THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0);
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_agent_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_DEACTIVATED');
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.admin_roles ar
        WHERE lower(trim(ar.email)) = v_earner_email
          AND ar.is_active = TRUE
    ) INTO v_is_admin_role;

    SELECT EXISTS (
        SELECT 1
        FROM public.platform_affiliates pa
        WHERE lower(trim(pa.email)) = v_earner_email
          AND pa.is_active = TRUE
    ) INTO v_is_platform_affiliate;

    SELECT
        u.id,
        GREATEST(0, COALESCE(u.balance, 0.00)),
        COALESCE(u.is_agent, FALSE),
        (
            COALESCE(u.has_cancelled_monetization, FALSE) = FALSE
            AND (
                COALESCE(u.monetized::text, 'false') IN ('true', 'yes', '1', 't')
                OR COALESCE(u.monetization_clicks, 0) >= 500
                OR COALESCE(u.is_affiliate, FALSE) = TRUE
                OR COALESCE(u.is_career, FALSE) = TRUE
                OR lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes')
                OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
                OR v_is_admin_role
                OR v_is_platform_affiliate
            )
        )
    INTO v_earner_id, v_earner_bal, v_earner_is_agent, v_earner_monetized
    FROM public.users u
    WHERE u.email = v_earner_email
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND OR NOT COALESCE(v_earner_monetized, FALSE) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'EARNER_NOT_MONETIZED');
    END IF;

    SELECT
        u.id,
        COALESCE(u.is_agent, FALSE),
        u.agent_banned_until,
        u.suspended_until,
        lower(trim(COALESCE(u.ad_account_status, 'active'))),
        public.safe_parse_timestamptz(to_jsonb(u)->>'ad_ban_until')
    INTO
        v_agent_id,
        v_agent_is_agent,
        v_agent_banned_until,
        v_agent_suspended_until,
        v_agent_acct_status,
        v_agent_ad_ban_until
    FROM public.users u
    WHERE u.email = v_agent_email
    ORDER BY u.created_at ASC
    LIMIT 1;

    IF v_agent_id IS NULL THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_NOT_FOUND');
    END IF;

    IF NOT COALESCE(v_agent_is_agent, FALSE) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_NOT_AGENT');
    END IF;

    IF (v_agent_banned_until IS NOT NULL AND v_agent_banned_until > now())
       OR (v_agent_suspended_until IS NOT NULL AND v_agent_suspended_until > now())
       OR v_agent_acct_status IN ('perm_banned', 'banned', 'deactivated')
       OR (
           v_agent_acct_status IN ('temp_banned', 'temp_blocked', 'suspended')
           AND (v_agent_ad_ban_until IS NULL OR v_agent_ad_ban_until > now())
       )
       OR (v_agent_ad_ban_until IS NOT NULL AND v_agent_ad_ban_until > now()) THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'REFERRER_BANNED_OR_SUSPENDED');
    END IF;

    -- Mandate: keep earnerIsAgent (1% if earner NOT agent, 2% if earner IS agent), deducted from earner's share
    v_rate := CASE WHEN v_earner_is_agent THEN 0.0200 ELSE 0.0100 END;
    v_requested_deduct := ROUND(p_gross_amount * v_rate, 2);
    v_deducted := LEAST(v_earner_bal, v_requested_deduct);

    IF v_deducted <= 0 THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'INSUFFICIENT_EARNER_BALANCE');
    END IF;

    v_net_earner := ROUND(p_gross_amount - v_deducted, 2);

    UPDATE public.users
    SET balance = ROUND(COALESCE(balance, 0) - v_deducted, 2)
    WHERE id = v_earner_id
    RETURNING balance INTO v_earner_new_bal;

    IF pg_try_advisory_xact_lock(hashtextextended('agent_yield_' || v_agent_email, 0)) THEN
        WITH drained AS (
            UPDATE public.agent_commission_shards
            SET pending_amount = 0,
                updated_at = timezone('utc'::text, now())
            WHERE agent_email = v_agent_email
              AND pending_amount > 0
            RETURNING pending_amount
        )
        SELECT ROUND(COALESCE(SUM(pending_amount), 0), 2)
        INTO v_drained
        FROM drained;

        UPDATE public.users
        SET balance = ROUND(COALESCE(balance, 0) + v_deducted + COALESCE(v_drained, 0), 2),
            agent_total_earned = ROUND(COALESCE(agent_total_earned, 0) + v_deducted + COALESCE(v_drained, 0), 2)
        WHERE id = v_agent_id
        RETURNING balance INTO v_agent_new_bal;
    ELSE
        v_sharded := TRUE;
        v_shard := ((hashtextextended(v_earner_email, 0) & 9223372036854775807) % 64)::SMALLINT;
        INSERT INTO public.agent_commission_shards (agent_email, shard_id, pending_amount, updated_at)
        VALUES (v_agent_email, v_shard, v_deducted, timezone('utc'::text, now()))
        ON CONFLICT (agent_email, shard_id)
        DO UPDATE SET
            pending_amount = ROUND(public.agent_commission_shards.pending_amount + EXCLUDED.pending_amount, 2),
            updated_at = timezone('utc'::text, now());
    END IF;

    UPDATE public.referrals
    SET total_commission_earned = ROUND(COALESCE(total_commission_earned, 0) + v_deducted, 2),
        commission_rate = v_rate
    WHERE id = v_ref_row.id;

    IF to_regclass('public.agent_commission_logs') IS NOT NULL THEN
        INSERT INTO public.agent_commission_logs (
            agent_email, referee_email, source_type, ad_id, gross_earning, deducted_commission, net_referee_earning, commission_rate
        ) VALUES (
            v_agent_email, v_earner_email, 'ad_earn', p_ad_id, p_gross_amount, v_deducted, v_net_earner, v_rate
        );
    END IF;

    RETURN jsonb_build_object(
        'applied', true,
        'deducted', v_deducted,
        'net_earner_amount', v_net_earner,
        'earner_new_balance', v_earner_new_bal,
        'agent1_email', v_agent_email,
        'agent1_credit', v_deducted,
        'agent1_new_balance', v_agent_new_bal,
        'sharded', v_sharded,
        'rate', v_rate
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('applied', false, 'deducted', 0, 'reason', 'LOCK_TIMEOUT');
END;
$$;

REVOKE ALL ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_agent_commission_atomic(TEXT, NUMERIC, UUID) TO service_role;


CREATE OR REPLACE FUNCTION public.restore_recovery_trash_item(
  p_trash_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_item public.recovery_trash%ROWTYPE;
  v_clean_row JSONB;
  v_email TEXT;
  v_rel JSONB;
  v_rel_table TEXT;
  v_rel_elem JSONB;
  v_has_resolved_forfeiture BOOLEAN := FALSE;
  v_allowed_tables CONSTANT TEXT[] := ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive', 'users', 'help_tickets',
    'notifications', 'global_announcements', 'read_announcements',
    'bidded_ads', 'bidded_highlights', 'ad_reports',
    'ad_bookmarks', 'ad_bookmark_messages', 'ad_bookmark_latest',
    'successful_ads', 'unsuccessful_ads', 'archived_ads',
    'referrals', 'blocked_ads', 'blocked_advertisers',
    'completed_ads_ratings', 'forfeited_balances',
    'newsletter_subscribers', 'affiliate_yield_shards', 'ad_impressions'
  ];
BEGIN
  SET LOCAL statement_timeout = '10s';
  SET LOCAL lock_timeout = '3s';

  SELECT *
  INTO v_item
  FROM public.recovery_trash
  WHERE id = p_trash_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Recovery item not found');
  END IF;

  IF v_item.restored_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'This item was already restored',
      'restoredAt', v_item.restored_at
    );
  END IF;

  -- Permanent erasure policy: deactivated/deleted users, bans & dormancy forfeitures CANNOT be restored
  IF v_item.action_type IN (
    'user_deactivate',
    'admin_delete_user',
    'account_deactivation',
    'account_deactivation_asset',
    'cron_dormancy_forfeiture',
    'report_ban_advertiser'
  )
  OR (v_item.source_table = 'users' AND v_item.restore_mode <> 'update_fields') THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'PERMANENT_ERASURE_NON_RESTORABLE',
      'error', 'Account deactivation and permanent deletion records cannot be restored or un-pseudonymised.'
    );
  END IF;

  IF NOT (v_item.source_table = ANY(v_allowed_tables)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported source_table: ' || v_item.source_table);
  END IF;

  IF to_regclass('public.' || v_item.source_table) IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target table does not exist: ' || v_item.source_table);
  END IF;

  v_email := NULLIF(lower(trim(COALESCE(v_item.user_email, v_item.row_data->>'email', v_item.row_data->>'user_email', ''))), '');

  -- Do not restore assets for a permanently deactivated user
  IF v_email IS NOT NULL AND to_regclass('public.deactivated_users') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(trim(du.email)) = v_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'ACCOUNT_PERMANENTLY_DELETED',
      'error', 'Cannot restore records for a permanently deleted account.'
    );
  END IF;

  IF v_email IS NOT NULL AND to_regclass('public.forfeited_balances') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.forfeited_balances
      WHERE lower(trim(user_email)) = v_email
        AND status = 'RESOLVED'
    ) INTO v_has_resolved_forfeiture;
  END IF;

  IF v_item.restore_mode = 'update_fields' AND v_item.source_table = 'users' THEN
    -- Reversible non-deletion field rollback only (e.g. 30-day monetization reset)
    v_clean_row := v_item.row_data;
    UPDATE public.users
    SET
      monetized = COALESCE(v_clean_row->>'monetized', monetized),
      monetized_at = COALESCE(NULLIF(v_clean_row->>'monetized_at', '')::timestamptz, monetized_at),
      monetization_clicks = COALESCE(NULLIF(v_clean_row->>'monetization_clicks', '')::integer, monetization_clicks),
      atw_tier = COALESCE(NULLIF(v_clean_row->>'atw_tier', ''), atw_tier),
      attention_worth_score = COALESCE(NULLIF(v_clean_row->>'attention_worth_score', '')::numeric, attention_worth_score),
      balance = CASE
        WHEN v_has_resolved_forfeiture THEN balance
        ELSE COALESCE(NULLIF(v_clean_row->>'balance', '')::numeric, balance)
      END,
      ad_account_status = COALESCE(NULLIF(v_clean_row->>'ad_account_status', ''), ad_account_status),
      ad_ban_until = CASE
        WHEN v_clean_row ? 'ad_ban_until' THEN NULLIF(v_clean_row->>'ad_ban_until', '')::timestamptz
        ELSE ad_ban_until
      END,
      ad_ban_reason = CASE
        WHEN v_clean_row ? 'ad_ban_reason' THEN NULLIF(v_clean_row->>'ad_ban_reason', '')
        ELSE ad_ban_reason
      END,
      last_active_at = GREATEST(COALESCE(last_active_at, now()), now())
    WHERE id::text = v_item.source_id
       OR (v_email IS NOT NULL AND lower(trim(email)) = v_email);
  ELSE
    v_clean_row := v_item.row_data - '_recovery_ledger_pseudonym';
    EXECUTE format(
      'INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).* ON CONFLICT DO NOTHING',
      v_item.source_table,
      v_item.source_table
    ) USING v_clean_row;
  END IF;

  IF jsonb_typeof(v_item.related_rows) = 'array' AND jsonb_array_length(v_item.related_rows) > 0 THEN
    FOR v_rel IN SELECT * FROM jsonb_array_elements(v_item.related_rows) LOOP
      v_rel_table := COALESCE(v_rel->>'table', '');
      IF v_rel_table = ANY(v_allowed_tables) AND v_rel_table <> 'users' AND to_regclass('public.' || v_rel_table) IS NOT NULL THEN
        IF jsonb_typeof(v_rel->'rows') = 'array' THEN
          FOR v_rel_elem IN SELECT * FROM jsonb_array_elements(v_rel->'rows') LOOP
            EXECUTE format(
              'INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).* ON CONFLICT DO NOTHING',
              v_rel_table,
              v_rel_table
            ) USING v_rel_elem;
          END LOOP;
        END IF;
      END IF;
    END LOOP;
  END IF;

  UPDATE public.recovery_trash
  SET restored_at = now(),
      restored_by = COALESCE(NULLIF(lower(trim(p_admin_email)), ''), 'admin')
  WHERE id = v_item.id;

  RETURN jsonb_build_object(
    'success', true,
    'id', v_item.id,
    'batchId', v_item.batch_id,
    'sourceTable', v_item.source_table,
    'sourceId', v_item.source_id,
    'userEmail', v_email,
    'balanceZeroedDueToResolvedForfeiture', v_has_resolved_forfeiture,
    'storageObjects', COALESCE(v_item.storage_objects, '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) TO service_role;


CREATE OR REPLACE FUNCTION public.record_mutual_click_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_skip_ad_impression BOOLEAN DEFAULT FALSE,
    p_skip_progress_counter BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_skip_progress BOOLEAN := COALESCE(p_skip_progress_counter, FALSE);
    v_user_id UUID;
    v_balance NUMERIC(12,2);
    v_prev_clicks INT;
    v_next_clicks INT;
    v_attention_score NUMERIC(12,4);
    v_prev_tier TEXT;
    v_next_tier TEXT;
    v_next_level INT;
    v_monetized_val TEXT;
    v_is_affiliate BOOLEAN;
    v_is_career BOOLEAN;
    v_is_db_admin BOOLEAN := FALSE;
    v_has_cancelled BOOLEAN;
    v_suspended_until TIMESTAMPTZ;
    v_is_exempt BOOLEAN := FALSE;
    v_prev_monetized BOOLEAN := FALSE;
    v_next_monetized BOOLEAN := FALSE;
    v_mutuals TEXT[];
    v_mutual_count INT := 0;

    v_publisher_email TEXT;
    v_ad_paused BOOLEAN;
    v_ad_completed BOOLEAN;
    v_is_mutual_target BOOLEAN := FALSE;
    v_next_imp INT := 0;
    v_next_mutual_imp INT := 0;
    v_next_mut_adds INT := 0;
    v_already_mutual BOOLEAN := FALSE;
BEGIN
    IF v_email_lower = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_USER',
            'error', 'Invalid user identity.'
        );
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACCOUNT_DEACTIVATED',
            'error', 'Account is deactivated.'
        );
    END IF;

    SELECT
        lower(trim(COALESCE(user_email, ''))),
        COALESCE(is_paused, FALSE),
        (completed_at IS NOT NULL),
        EXISTS (
            SELECT 1
            FROM unnest(COALESCE(mutual_targets, '{}'::TEXT[])) AS mt
            WHERE lower(trim(COALESCE(mt, ''))) = v_email_lower
        ),
        COALESCE(impression_count, 0),
        COALESCE(mutual_impression_count, 0)
    INTO
        v_publisher_email,
        v_ad_paused,
        v_ad_completed,
        v_is_mutual_target,
        v_next_imp,
        v_next_mutual_imp
    FROM public.addsactive
    WHERE id = p_ad_id;

    IF NOT FOUND OR v_ad_paused OR v_ad_completed THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CAMPAIGN_NOT_FOUND',
            'error', 'Active campaign not found.'
        );
    END IF;

    IF v_publisher_email <> '' AND v_publisher_email = v_email_lower THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SELF_MUTUAL_FORBIDDEN',
            'error', 'You cannot add mutual from your own advertisement.'
        );
    END IF;

    SELECT
        u.id,
        COALESCE(u.balance, 0),
        COALESCE(u.monetization_clicks, 0),
        COALESCE(u.attention_worth_score, 0.1000),
        COALESCE(u.atw_tier, 'ATW1'),
        lower(COALESCE(u.monetized::TEXT, 'false')),
        COALESCE(u.is_affiliate, FALSE),
        COALESCE(u.is_career, FALSE),
        (
            CASE
                WHEN lower(trim(COALESCE(to_jsonb(u)->>'is_admin', 'false'))) IN ('true', 't', '1', 'yes') THEN TRUE
                ELSE FALSE
            END
            OR lower(trim(COALESCE(to_jsonb(u)->>'role', ''))) IN ('admin', 'super_admin')
            OR EXISTS (
                SELECT 1
                FROM public.admin_roles ar
                WHERE lower(trim(ar.email)) = v_email_lower
                  AND ar.is_active = TRUE
            )
        ),
        COALESCE(u.has_cancelled_monetization, FALSE),
        u.suspended_until,
        COALESCE(u.mutuals, '{}'::TEXT[]),
        COALESCE(u.mutual_count, 0)
    INTO
        v_user_id,
        v_balance,
        v_prev_clicks,
        v_attention_score,
        v_prev_tier,
        v_monetized_val,
        v_is_affiliate,
        v_is_career,
        v_is_db_admin,
        v_has_cancelled,
        v_suspended_until,
        v_mutuals,
        v_mutual_count
    FROM public.users u
    WHERE u.email = v_email_lower
    ORDER BY u.created_at ASC
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_NOT_FOUND',
            'error', 'User account not found.'
        );
    END IF;

    IF v_suspended_until IS NOT NULL AND v_suspended_until > now() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'USER_SUSPENDED',
            'error', 'Account is currently suspended.'
        );
    END IF;

    SELECT COALESCE(array_agg(DISTINCT lower(trim(m))), '{}'::TEXT[])
    INTO v_mutuals
    FROM unnest(v_mutuals) AS m
    WHERE trim(m) <> '';

    v_mutual_count := GREATEST(v_mutual_count, COALESCE(array_length(v_mutuals, 1), 0));
    v_already_mutual := (v_publisher_email <> '' AND v_publisher_email = ANY(v_mutuals));

    -- Stop ALREADY_MUTUAL click farming: exit immediately before any counter mutation
    IF v_already_mutual THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ALREADY_MUTUAL',
            'already_mutual', true,
            'error', 'You are already mutual with this advertiser.',
            'balance', v_balance,
            'clicks', v_prev_clicks,
            'mutual_count', v_mutual_count,
            'mutuals', v_mutuals
        );
    END IF;

    IF v_publisher_email <> '' AND v_mutual_count >= 50 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MUTUAL_LIMIT_REACHED',
            'error', 'Mutual limit reached (50 max).',
            'balance', v_balance,
            'clicks', v_prev_clicks
        );
    END IF;

    IF v_publisher_email <> '' AND COALESCE(array_length(v_mutuals, 1), 0) < 50 THEN
        v_mutuals := array_append(v_mutuals, v_publisher_email);
    END IF;

    v_mutual_count := LEAST(50, GREATEST(v_mutual_count, COALESCE(array_length(v_mutuals, 1), 0)));

    v_is_exempt := (
        v_is_affiliate
        OR v_is_career
        OR v_is_db_admin
        OR EXISTS (
            SELECT 1
            FROM public.platform_affiliates pa
            WHERE lower(trim(pa.email)) = v_email_lower
              AND pa.is_active = TRUE
        )
    );

    -- Cancelled users and already-counted feed tokens (p_skip_progress_counter = TRUE)
    -- can still add mutuals, but NEVER increment monetization_clicks or flip monetized.
    v_next_clicks := CASE
        WHEN v_has_cancelled OR v_skip_progress THEN v_prev_clicks
        ELSE v_prev_clicks + 1
    END;

    v_prev_monetized := (
        NOT v_has_cancelled
        AND (
            v_is_exempt
            OR v_monetized_val IN ('true', 'yes', '1', 't')
        )
    );
    v_next_monetized := CASE
        WHEN v_has_cancelled THEN FALSE
        WHEN v_skip_progress THEN v_prev_monetized
        ELSE (v_prev_monetized OR v_next_clicks >= 500)
    END;

    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_prev_tier);
    v_next_tier := CASE
        WHEN v_has_cancelled OR v_skip_progress THEN v_prev_tier
        WHEN v_is_exempt THEN 'Unlimited'
        ELSE 'ATW' || v_next_level::TEXT
    END;

    UPDATE public.users
    SET
        mutuals = v_mutuals,
        mutual_count = v_mutual_count,
        monetization_clicks = CASE
            WHEN v_has_cancelled OR v_skip_progress THEN monetization_clicks
            ELSE v_next_clicks
        END,
        atw_tier = CASE
            WHEN v_has_cancelled OR v_skip_progress THEN atw_tier
            ELSE v_next_tier
        END,
        monetized = CASE
            WHEN v_has_cancelled THEN 'false'
            WHEN v_skip_progress THEN monetized
            WHEN v_next_monetized THEN 'true'
            ELSE monetized
        END,
        monetized_at = CASE
            WHEN NOT v_has_cancelled AND NOT v_skip_progress AND v_next_monetized AND NOT v_prev_monetized
                THEN COALESCE(monetized_at, now())
            ELSE monetized_at
        END,
        last_active_at = now()
    WHERE id = v_user_id;

    -- Single source of truth: increment mutual_adds_count by +1 directly in Postgres
    -- regardless of p_skip_ad_impression. Callers must NOT also buffer buffer:{ad_mutual_adds}.
    -- Paid impression_count is NEVER touched by Mutual+; mutual_impression_count is
    -- incremented strictly for viewers already in mutual_targets (capped at mutual_targets
    -- length) so non-mutual Mutual+ clicks never corrupt the advertiser's mutual reach metric.
    UPDATE public.addsactive
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        mutual_impression_count = CASE
            WHEN NOT v_is_mutual_target OR COALESCE(p_skip_ad_impression, FALSE) OR v_skip_progress
                THEN COALESCE(mutual_impression_count, 0)
            WHEN COALESCE(array_length(mutual_targets, 1), 0) > 0
                THEN LEAST(COALESCE(array_length(mutual_targets, 1), 0), COALESCE(mutual_impression_count, 0) + 1)
            ELSE COALESCE(mutual_impression_count, 0) + 1
        END
    WHERE id = p_ad_id
    RETURNING COALESCE(impression_count, 0), COALESCE(mutual_impression_count, 0), COALESCE(mutual_adds_count, 0)
    INTO v_next_imp, v_next_mutual_imp, v_next_mut_adds;

    UPDATE public.adds
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        mutual_impression_count = CASE
            WHEN NOT v_is_mutual_target OR COALESCE(p_skip_ad_impression, FALSE) OR v_skip_progress
                THEN COALESCE(mutual_impression_count, 0)
            WHEN COALESCE(array_length(mutual_targets, 1), 0) > 0
                THEN LEAST(COALESCE(array_length(mutual_targets, 1), 0), COALESCE(mutual_impression_count, 0) + 1)
            ELSE COALESCE(mutual_impression_count, 0) + 1
        END
    WHERE id = p_ad_id;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'MUTUAL_RECORDED',
        'already_mutual', false,
        'is_mutual_target', v_is_mutual_target,
        'balance', v_balance,
        'prev_clicks', v_prev_clicks,
        'clicks', v_next_clicks,
        'progress_skipped', v_skip_progress,
        'prev_monetized', v_prev_monetized,
        'monetized', v_next_monetized,
        'has_cancelled_monetization', v_has_cancelled,
        'prev_atw_tier', v_prev_tier,
        'atw_tier', v_next_tier,
        'attention_worth_score', v_attention_score,
        'is_exempt', v_is_exempt,
        'publisher_email', NULLIF(v_publisher_email, ''),
        'mutual_count', v_mutual_count,
        'mutuals', v_mutuals,
        'impression_count', v_next_imp,
        'mutual_impression_count', v_next_mutual_imp,
        'mutual_adds_count', v_next_mut_adds
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
    WHEN query_canceled THEN
        RETURN jsonb_build_object('success', false, 'code', 'STATEMENT_TIMEOUT', 'error', 'Request timed out, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN, BOOLEAN) TO service_role;


CREATE OR REPLACE FUNCTION public.deduct_wallet_atomic(
    p_user_email TEXT,
    p_amount NUMERIC,
    p_reason TEXT DEFAULT 'wallet_spend',
    p_reference TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := NULLIF(trim(COALESCE(p_reference, '')), '');
    v_amount NUMERIC(12,2);
    v_existing_email TEXT;
    v_existing_amount NUMERIC(12,2);
    v_current_balance NUMERIC(12,2);
    v_current_withdrawal NUMERIC(12,2);
    v_country_clean TEXT;
    v_acct_status TEXT;
    v_suspended_until TIMESTAMPTZ;
    v_security_hold_until TIMESTAMPTZ;
    v_new_balance NUMERIC(12,2);
    v_new_withdrawal NUMERIC(12,2);
    v_is_withdrawal BOOLEAN := (lower(trim(COALESCE(p_reason, ''))) LIKE 'withdrawal%');
    v_unwithdrawable_reserve CONSTANT NUMERIC(12,2) := 100.00;
    v_min_withdrawal NUMERIC(12,2) := 165.00;
BEGIN
    IF v_email = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'User email is required');
    END IF;

    IF p_amount IS NULL OR p_amount = 'NaN'::numeric OR p_amount <= 0 OR p_amount > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid deduction amount');
    END IF;

    IF public.is_financial_circuit_breaker_active(COALESCE(p_reason, 'wallet_spend')) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CIRCUIT_BREAKER_ACTIVE',
            'error', 'Wallet debits and withdrawals are temporarily paused for security reconciliation'
        );
    END IF;

    v_amount := ROUND(p_amount::numeric, 2);
    IF v_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid deduction amount');
    END IF;

    -- Fast read-only idempotency check verifying exact user_email AND amount match
    IF v_ref IS NOT NULL THEN
        SELECT lower(trim(user_email)), ROUND(amount::numeric, 2)
        INTO v_existing_email, v_existing_amount
        FROM public.wallet_atomic_ops
        WHERE op_reference = v_ref AND op_type = 'deduct'
        LIMIT 1;

        IF FOUND THEN
            IF v_existing_email IS DISTINCT FROM v_email OR v_existing_amount IS DISTINCT FROM v_amount THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'code', 'IDEMPOTENCY_CONFLICT',
                    'error', 'Idempotency key conflict.',
                    'reference', v_ref
                );
            END IF;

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
                'amount_deducted', 0.00,
                'reference', v_ref,
                'reason', p_reason
            );
        END IF;
    END IF;

    -- Lock user row FIRST so concurrent retries with the same reference serialize safely
    SELECT
        COALESCE(balance, 0.00),
        COALESCE(withdrawal, 0.00),
        LOWER(TRIM(COALESCE(country, 'nigeria'))),
        LOWER(COALESCE(ad_account_status, 'active')),
        suspended_until,
        security_hold_until
    INTO v_current_balance, v_current_withdrawal, v_country_clean, v_acct_status, v_suspended_until, v_security_hold_until
    FROM public.users
    WHERE lower(email) = v_email
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User not found');
    END IF;

    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_suspended_until IS NOT NULL AND v_suspended_until > NOW())
       OR EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(du.email) = v_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACCOUNT_RESTRICTED',
            'error', 'Account is restricted or deactivated'
        );
    END IF;

    IF v_security_hold_until IS NOT NULL AND v_security_hold_until > NOW() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SECURITY_HOLD',
            'error', 'Account is on a temporary 24-hour security hold.'
        );
    END IF;

    IF v_is_withdrawal THEN
        IF v_country_clean = ''
           OR v_country_clean IN ('nigeria', 'ng', 'nga', 'ngn', 'federal republic of nigeria', 'null', 'undefined', 'placeholder')
           OR v_country_clean ~* '\mnigeria\M' THEN
            v_min_withdrawal := 165.00;
        ELSE
            v_min_withdrawal := 1500.00;
        END IF;

        IF v_amount < v_min_withdrawal THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'BELOW_MIN_WITHDRAWAL',
                'error', 'Minimum withdrawal amount per transaction is ₦' || TO_CHAR(v_min_withdrawal, 'FM999,999,990.00'),
                'current_balance', v_current_balance
            );
        END IF;

        IF v_current_balance < (v_min_withdrawal + v_unwithdrawable_reserve) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'WITHDRAWAL_RESERVE_VIOLATION',
                'error', 'Minimum wallet balance required to withdraw is ₦' || TO_CHAR(v_min_withdrawal + v_unwithdrawable_reserve, 'FM999,999,990.00') || ' (includes ₦100.00 unwithdrawable reserve).',
                'current_balance', v_current_balance
            );
        END IF;
    END IF;

    IF v_current_balance < v_amount THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INSUFFICIENT_BALANCE',
            'error', 'Insufficient wallet balance',
            'current_balance', v_current_balance
        );
    END IF;

    v_new_balance := ROUND(v_current_balance - v_amount, 2);

    IF v_is_withdrawal AND v_new_balance < v_unwithdrawable_reserve THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'WITHDRAWAL_RESERVE_VIOLATION',
            'error', 'Withdrawals must leave at least ₦100.00 unwithdrawable reserve in your wallet.',
            'current_balance', v_current_balance
        );
    END IF;

    -- Insert idempotency marker ONLY after all validations succeed (append-only safe)
    IF v_ref IS NOT NULL THEN
        INSERT INTO public.wallet_atomic_ops (op_reference, op_type, user_email, amount, reason)
        VALUES (v_ref, 'deduct', v_email, v_amount, p_reason)
        ON CONFLICT (op_reference, op_type) DO NOTHING;

        IF NOT FOUND THEN
            SELECT lower(trim(user_email)), ROUND(amount::numeric, 2)
            INTO v_existing_email, v_existing_amount
            FROM public.wallet_atomic_ops
            WHERE op_reference = v_ref AND op_type = 'deduct'
            LIMIT 1;

            IF v_existing_email IS DISTINCT FROM v_email OR v_existing_amount IS DISTINCT FROM v_amount THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'code', 'IDEMPOTENCY_CONFLICT',
                    'error', 'Idempotency key conflict.',
                    'reference', v_ref
                );
            END IF;

            RETURN jsonb_build_object(
                'success', true,
                'already_processed', true,
                'previous_balance', v_current_balance,
                'new_balance', v_current_balance,
                'new_withdrawal', v_current_withdrawal,
                'amount_deducted', 0.00,
                'reference', v_ref,
                'reason', p_reason
            );
        END IF;
    END IF;

    v_new_withdrawal := CASE
        WHEN v_is_withdrawal THEN ROUND(v_current_withdrawal + v_amount, 2)
        ELSE v_current_withdrawal
    END;

    UPDATE public.users
    SET balance = v_new_balance,
        withdrawal = v_new_withdrawal,
        last_active_at = now()
    WHERE lower(email) = v_email;

    RETURN jsonb_build_object(
        'success', true,
        'already_processed', false,
        'previous_balance', v_current_balance,
        'new_balance', v_new_balance,
        'new_withdrawal', v_new_withdrawal,
        'amount_deducted', v_amount,
        'reference', v_ref,
        'reason', p_reason
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deduct_wallet_atomic(TEXT, NUMERIC, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.initiate_atomic_withdrawal(
    p_email TEXT,
    p_amount NUMERIC(12, 2),
    p_min_amount NUMERIC(12, 2) DEFAULT NULL,
    p_is_admin BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_user RECORD;
    v_email_clean TEXT;
    v_current_bal NUMERIC(12, 2);
    v_current_withdrawn NUMERIC(12, 2);
    v_new_bal NUMERIC(12, 2);
    v_new_withdrawn NUMERIC(12, 2);
    v_effective_min NUMERIC(12, 2);
    v_unwithdrawable_reserve CONSTANT NUMERIC(12, 2) := 100.00;
    v_required_bal NUMERIC(12, 2);
    v_country_clean TEXT;
    v_acct_status TEXT;
BEGIN
    v_email_clean := LOWER(TRIM(COALESCE(p_email, '')));

    IF public.is_financial_circuit_breaker_active('withdrawal') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CIRCUIT_BREAKER_ACTIVE',
            'error', 'Withdrawals are temporarily paused for security reconciliation.'
        );
    END IF;

    IF v_email_clean = '' THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid user email');
    END IF;

    IF p_amount IS NULL OR p_amount = 'NaN'::numeric OR p_amount <= 0 OR p_amount > 9999999999.99 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Invalid withdrawal amount');
    END IF;

    SELECT
        id,
        email,
        country,
        balance,
        withdrawal,
        phone,
        monetized,
        monetization_clicks,
        atw_tier,
        ad_account_status,
        suspended_until,
        security_hold_until
    INTO v_user
    FROM public.users
    WHERE LOWER(email) = v_email_clean
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'code', 'USER_NOT_FOUND', 'error', 'User account not found');
    END IF;

    v_acct_status := LOWER(COALESCE(v_user.ad_account_status, 'active'));
    IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_user.suspended_until IS NOT NULL AND v_user.suspended_until > NOW())
       OR EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(du.email) = v_email_clean AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Account is restricted or deactivated');
    END IF;

    IF v_user.security_hold_until IS NOT NULL AND v_user.security_hold_until > NOW() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SECURITY_HOLD',
            'error', 'Account is on a temporary 24-hour security hold.'
        );
    END IF;

    v_country_clean := LOWER(TRIM(COALESCE(v_user.country, 'nigeria')));
    IF v_country_clean = ''
       OR v_country_clean IN ('nigeria', 'ng', 'nga', 'ngn', 'federal republic of nigeria', 'null', 'undefined', 'placeholder')
       OR v_country_clean ~* '\mnigeria\M' THEN
        -- Enforce floor of ₦165 even if a caller passes a lower p_min_amount
        v_effective_min := GREATEST(COALESCE(p_min_amount, 165.00), 165.00);
    ELSE
        -- $1 USD = ₦1,500 NGN at NGN_PER_USD = 1500
        v_effective_min := GREATEST(COALESCE(p_min_amount, 1500.00), 1500.00);
    END IF;

    v_current_bal := COALESCE(v_user.balance, 0.00);
    v_current_withdrawn := COALESCE(v_user.withdrawal, 0.00);
    v_required_bal := ROUND(v_effective_min + v_unwithdrawable_reserve, 2);

    IF p_amount < v_effective_min THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'BELOW_MIN_WITHDRAWAL',
            'error', 'Minimum withdrawal amount per transaction is ₦' || TO_CHAR(v_effective_min, 'FM999,999,990.00')
        );
    END IF;

    IF v_current_bal < v_required_bal THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'WITHDRAWAL_RESERVE_VIOLATION',
            'error', 'Minimum wallet balance required to withdraw is ₦' || TO_CHAR(v_required_bal, 'FM999,999,990.00') || ' (includes ₦100.00 unwithdrawable reserve). Current balance is ₦' || TO_CHAR(v_current_bal, 'FM999,999,990.00')
        );
    END IF;

    IF p_amount > v_current_bal THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INSUFFICIENT_BALANCE',
            'error', 'Insufficient available balance. Your balance is ₦' || TO_CHAR(v_current_bal, 'FM999,999,990.00')
        );
    END IF;

    v_new_bal := ROUND(v_current_bal - p_amount, 2);
    IF v_new_bal < v_unwithdrawable_reserve THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'WITHDRAWAL_RESERVE_VIOLATION',
            'error', 'Withdrawals must leave at least ₦100.00 unwithdrawable reserve in your wallet. Maximum withdrawable right now is ₦' || TO_CHAR(GREATEST(0.00, v_current_bal - v_unwithdrawable_reserve), 'FM999,999,990.00')
        );
    END IF;

    v_new_withdrawn := ROUND(v_current_withdrawn + p_amount, 2);

    UPDATE public.users
    SET balance = v_new_bal,
        withdrawal = v_new_withdrawn,
        last_active_at = now()
    WHERE id = v_user.id;

    RETURN jsonb_build_object(
        'success', true,
        'previous_balance', v_current_bal,
        'new_balance', v_new_bal,
        'new_withdrawal', v_new_withdrawn,
        'unwithdrawable_reserve', v_unwithdrawable_reserve,
        'phone', v_user.phone
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN) TO service_role;


CREATE OR REPLACE FUNCTION public.execute_p2p_transfer_atomic(
    p_sender_email TEXT,
    p_recipient_email TEXT,
    p_amount_kobo BIGINT,
    p_idempotency_key TEXT,
    p_sender_username TEXT DEFAULT NULL,
    p_recipient_username TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
    v_sender_email TEXT := LOWER(TRIM(COALESCE(p_sender_email, '')));
    v_recipient_email TEXT := LOWER(TRIM(COALESCE(p_recipient_email, '')));
    v_idempotency_key TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
    v_row RECORD;
    v_existing_op_email TEXT;
    v_existing_op_amount NUMERIC(12,2);
    v_existing_recipient TEXT;
    v_sender_id UUID := NULL;
    v_sender_balance NUMERIC(12,2) := 0.00;
    v_sender_hold TIMESTAMPTZ := NULL;
    v_sender_status TEXT := NULL;
    v_sender_suspended TIMESTAMPTZ := NULL;
    v_sender_uname TEXT := NULL;
    v_recipient_id UUID := NULL;
    v_recipient_balance NUMERIC(12,2) := 0.00;
    v_recipient_hold TIMESTAMPTZ := NULL;
    v_recipient_status TEXT := NULL;
    v_recipient_suspended TIMESTAMPTZ := NULL;
    v_recipient_uname TEXT := NULL;
    v_sender_handle TEXT;
    v_recipient_handle TEXT;
    v_amount_naira NUMERIC(12,2);
    v_new_sender_balance NUMERIC(12,2);
    v_new_recipient_balance NUMERIC(12,2);
    v_max_allowed_kobo BIGINT;
    v_recent_tx_count INTEGER := 0;
    v_recent_unique_recipients INTEGER := 0;
    v_recipient_seen_today BOOLEAN := FALSE;
    v_sender_ref TEXT;
    v_recipient_ref TEXT;
    v_formatted_naira TEXT;
BEGIN
    IF public.is_financial_circuit_breaker_active('transfer') THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'CIRCUIT_BREAKER_ACTIVE',
            'error', 'P2P transfers are temporarily paused for security reconciliation'
        );
    END IF;

    IF v_idempotency_key IS NULL OR char_length(v_idempotency_key) < 8 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'A valid idempotency key (minimum 8 characters) is required'
        );
    END IF;

    IF v_sender_email = '' OR v_recipient_email = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'Sender and recipient emails are required'
        );
    END IF;

    IF v_sender_email = v_recipient_email THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'Sender and recipient cannot be identical'
        );
    END IF;

    IF p_amount_kobo IS NULL OR p_amount_kobo <= 0 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_INPUT',
            'error', 'Amount must be greater than zero'
        );
    END IF;

    v_amount_naira := ROUND((p_amount_kobo::NUMERIC / 100.0), 2);
    v_sender_ref := v_idempotency_key;
    v_recipient_ref := v_sender_ref || '_rcv';

    -- 1. Read-only idempotency check first (verify sender, recipient, and amount match)
    SELECT user_email, amount
    INTO v_existing_op_email, v_existing_op_amount
    FROM public.wallet_atomic_ops
    WHERE op_reference = v_sender_ref
      AND op_type = 'transfer'
    LIMIT 1;

    IF FOUND THEN
        SELECT LOWER(TRIM(COALESCE(metadata->>'recipient_email', metadata->>'counterparty_email', '')))
        INTO v_existing_recipient
        FROM public.payments
        WHERE reference = v_sender_ref
          AND type = 'transfer_sent'
        LIMIT 1;

        IF v_existing_recipient IS NULL OR v_existing_recipient = '' THEN
            SELECT LOWER(TRIM(COALESCE(user_email, '')))
            INTO v_existing_recipient
            FROM public.payments
            WHERE reference = v_recipient_ref
              AND type = 'transfer_received'
            LIMIT 1;
        END IF;

        IF LOWER(TRIM(COALESCE(v_existing_op_email, ''))) <> v_sender_email
           OR COALESCE(v_existing_op_amount, -1) <> v_amount_naira
           OR v_existing_recipient IS NULL
           OR v_existing_recipient = ''
           OR v_existing_recipient <> v_recipient_email THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key has already been used with different transfer parameters'
            );
        END IF;

        SELECT COALESCE(balance, 0.00), username
        INTO v_sender_balance, v_sender_uname
        FROM public.users
        WHERE LOWER(email) = v_sender_email
        LIMIT 1;

        SELECT COALESCE(balance, 0.00), username
        INTO v_recipient_balance, v_recipient_uname
        FROM public.users
        WHERE LOWER(email) = v_recipient_email
        LIMIT 1;

        v_sender_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_sender_username, v_sender_uname, '')), ''), 'user'), '@');
        v_recipient_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_recipient_username, v_recipient_uname, '')), ''), 'user'), '@');

        RETURN jsonb_build_object(
            'success', true,
            'already_processed', true,
            'reference', v_sender_ref,
            'idempotency_key', v_idempotency_key,
            'sender_email', v_sender_email,
            'recipient_email', v_recipient_email,
            'sender_handle', v_sender_handle,
            'recipient_handle', v_recipient_handle,
            'amount_naira', COALESCE(v_existing_op_amount, v_amount_naira),
            'amount_kobo', ROUND(COALESCE(v_existing_op_amount, v_amount_naira) * 100)::BIGINT,
            'new_sender_balance', COALESCE(v_sender_balance, 0.00),
            'new_recipient_balance', COALESCE(v_recipient_balance, 0.00)
        );
    END IF;

    -- 2. Canonical ordered row-level locking (ORDER BY id ASC FOR UPDATE) prevents AB-BA deadlocks
    FOR v_row IN
        SELECT
            id,
            LOWER(TRIM(email)) AS email_norm,
            username,
            COALESCE(balance, 0.00) AS balance,
            security_hold_until,
            LOWER(COALESCE(ad_account_status, 'active')) AS acct_status,
            suspended_until
        FROM public.users
        WHERE LOWER(email) IN (v_sender_email, v_recipient_email)
        ORDER BY id ASC
        FOR UPDATE
    LOOP
        IF v_row.email_norm = v_sender_email THEN
            v_sender_id := v_row.id;
            v_sender_balance := v_row.balance;
            v_sender_hold := v_row.security_hold_until;
            v_sender_status := v_row.acct_status;
            v_sender_suspended := v_row.suspended_until;
            v_sender_uname := v_row.username;
        ELSIF v_row.email_norm = v_recipient_email THEN
            v_recipient_id := v_row.id;
            v_recipient_balance := v_row.balance;
            v_recipient_hold := v_row.security_hold_until;
            v_recipient_status := v_row.acct_status;
            v_recipient_suspended := v_row.suspended_until;
            v_recipient_uname := v_row.username;
        END IF;
    END LOOP;

    IF v_sender_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'SENDER_NOT_FOUND', 'error', 'Sender account not found');
    END IF;

    IF v_recipient_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'code', 'RECIPIENT_UNAVAILABLE', 'error', 'Recipient cannot receive transfers right now.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE LOWER(du.email) = v_sender_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Your account is deactivated.');
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE LOWER(du.email) = v_recipient_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
        RETURN jsonb_build_object('success', false, 'code', 'RECIPIENT_UNAVAILABLE', 'error', 'Recipient cannot receive transfers right now.');
    END IF;

    IF v_sender_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_sender_suspended IS NOT NULL AND v_sender_suspended > NOW()) THEN
        RETURN jsonb_build_object('success', false, 'code', 'ACCOUNT_RESTRICTED', 'error', 'Sender account is restricted from transfers');
    END IF;

    -- BIZ-07 / H-06: Neutral message — NEVER disclose another user's ban, suspension, or security hold
    IF v_recipient_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
       OR (v_recipient_suspended IS NOT NULL AND v_recipient_suspended > NOW())
       OR (v_recipient_hold IS NOT NULL AND v_recipient_hold > NOW()) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'RECIPIENT_UNAVAILABLE',
            'error', 'Recipient cannot receive transfers right now.'
        );
    END IF;

    IF v_sender_hold IS NOT NULL AND v_sender_hold > NOW() THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'SECURITY_HOLD',
            'error', 'Your account is on a temporary 24-hour security hold.'
        );
    END IF;

    -- 2b. Durable 24-hour P2P drain & unique recipient limits (6/day total, 6 unique/day)
    SELECT
        COUNT(*)::INTEGER,
        COUNT(DISTINCT LOWER(TRIM(COALESCE(metadata->>'recipient_email', metadata->>'counterparty_email', ''))))::INTEGER,
        COALESCE(BOOL_OR(LOWER(TRIM(COALESCE(metadata->>'recipient_email', metadata->>'counterparty_email', ''))) = v_recipient_email), FALSE)
    INTO v_recent_tx_count, v_recent_unique_recipients, v_recipient_seen_today
    FROM public.payments
    WHERE LOWER(user_email) = v_sender_email
      AND type = 'transfer_sent'
      AND status = 'success'
      AND created_at >= NOW() - INTERVAL '24 hours';

    IF v_recent_tx_count >= 6 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'DAILY_TRANSFER_COUNT_EXCEEDED',
            'error', 'Daily transfer limit reached (maximum 6 outbound transfers per 24 hours).'
        );
    END IF;

    IF NOT v_recipient_seen_today AND v_recent_unique_recipients >= 6 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'DAILY_RECIPIENT_LIMIT_EXCEEDED',
            'error', 'Daily limit reached. You can only send money to up to 6 unique users per day.'
        );
    END IF;

    IF v_sender_balance < v_amount_naira OR (v_sender_balance * 100.0) < p_amount_kobo THEN
        RETURN jsonb_build_object('success', false, 'code', 'INSUFFICIENT_BALANCE', 'error', 'Insufficient balance');
    END IF;

    v_max_allowed_kobo := FLOOR((v_sender_balance * 100.0) * 0.20);
    IF p_amount_kobo > v_max_allowed_kobo THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'TRANSFER_LIMIT_EXCEEDED',
            'error', format('Transfer exceeds 20%% balance limit (Max: ₦%s)', ROUND(v_max_allowed_kobo::NUMERIC / 100.0, 2))
        );
    END IF;

    v_new_sender_balance := ROUND(v_sender_balance - v_amount_naira, 2);
    v_new_recipient_balance := ROUND(v_recipient_balance + v_amount_naira, 2);

    IF v_new_sender_balance < 0 THEN
        RETURN jsonb_build_object('success', false, 'code', 'INSUFFICIENT_BALANCE', 'error', 'Insufficient balance');
    END IF;

    v_sender_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_sender_username, v_sender_uname, '')), ''), 'user'), '@');
    v_recipient_handle := '@' || ltrim(COALESCE(NULLIF(TRIM(COALESCE(p_recipient_username, v_recipient_uname, '')), ''), 'user'), '@');

    -- 3. Append-only idempotency insert ONLY after all validations succeed (zero DELETEs)
    INSERT INTO public.wallet_atomic_ops (
        op_reference,
        idempotency_key,
        op_type,
        user_email,
        amount,
        reason
    ) VALUES (
        v_sender_ref,
        v_idempotency_key,
        'transfer',
        v_sender_email,
        v_amount_naira,
        'p2p_transfer'
    )
    ON CONFLICT (op_reference, op_type) DO NOTHING;

    IF NOT FOUND THEN
        -- Concurrent loser race: verify matching (sender_email, recipient_email, amount)
        SELECT user_email, amount
        INTO v_existing_op_email, v_existing_op_amount
        FROM public.wallet_atomic_ops
        WHERE op_reference = v_sender_ref
          AND op_type = 'transfer'
        LIMIT 1;

        SELECT LOWER(TRIM(COALESCE(metadata->>'recipient_email', metadata->>'counterparty_email', '')))
        INTO v_existing_recipient
        FROM public.payments
        WHERE reference = v_sender_ref
          AND type = 'transfer_sent'
        LIMIT 1;

        IF v_existing_recipient IS NULL OR v_existing_recipient = '' THEN
            SELECT LOWER(TRIM(COALESCE(user_email, '')))
            INTO v_existing_recipient
            FROM public.payments
            WHERE reference = v_recipient_ref
              AND type = 'transfer_received'
            LIMIT 1;
        END IF;

        IF v_existing_op_email IS NULL
           OR LOWER(TRIM(v_existing_op_email)) <> v_sender_email
           OR COALESCE(v_existing_op_amount, -1) <> v_amount_naira
           OR v_existing_recipient IS NULL
           OR v_existing_recipient = ''
           OR v_existing_recipient <> v_recipient_email THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'IDEMPOTENCY_CONFLICT',
                'error', 'Idempotency key has already been used with different transfer parameters'
            );
        END IF;

        RETURN jsonb_build_object(
            'success', true,
            'already_processed', true,
            'reference', v_sender_ref,
            'idempotency_key', v_idempotency_key,
            'sender_email', v_sender_email,
            'recipient_email', v_recipient_email,
            'sender_handle', v_sender_handle,
            'recipient_handle', v_recipient_handle,
            'amount_naira', COALESCE(v_existing_op_amount, v_amount_naira),
            'amount_kobo', ROUND(COALESCE(v_existing_op_amount, v_amount_naira) * 100)::BIGINT,
            'new_sender_balance', v_sender_balance,
            'new_recipient_balance', v_recipient_balance
        );
    END IF;

    -- 4. Atomic debit & credit in one commit
    UPDATE public.users SET balance = v_new_sender_balance, last_active_at = NOW() WHERE id = v_sender_id;
    UPDATE public.users SET balance = v_new_recipient_balance WHERE id = v_recipient_id;

    -- 5. Both statement ledger records (`transfer_sent` and `transfer_received`)
    INSERT INTO public.payments (
        user_email, reference, amount, status, type, description, metadata, created_at
    ) VALUES (
        v_sender_email,
        v_sender_ref,
        v_amount_naira,
        'success',
        'transfer_sent',
        'Sent money to ' || v_recipient_handle,
        jsonb_build_object(
            'recipient_email', v_recipient_email,
            'recipientEmail', v_recipient_email,
            'counterparty_email', v_recipient_email,
            'recipient_username', v_recipient_handle,
            'counterparty_username', v_recipient_handle,
            'amount', v_amount_naira,
            'amount_kobo', p_amount_kobo,
            'transfer_type', 'outbound',
            'idempotency_key', v_idempotency_key
        ),
        NOW()
    )
    ON CONFLICT (reference) DO UPDATE
    SET status = 'success';

    INSERT INTO public.payments (
        user_email, reference, amount, status, type, description, metadata, created_at
    ) VALUES (
        v_recipient_email,
        v_recipient_ref,
        v_amount_naira,
        'success',
        'transfer_received',
        'Received money from ' || v_sender_handle,
        jsonb_build_object(
            'sender_email', v_sender_email,
            'senderEmail', v_sender_email,
            'counterparty_email', v_sender_email,
            'sender_username', v_sender_handle,
            'counterparty_username', v_sender_handle,
            'amount', v_amount_naira,
            'amount_kobo', p_amount_kobo,
            'transfer_type', 'inbound',
            'idempotency_key', v_idempotency_key
        ),
        NOW()
    )
    ON CONFLICT (reference) DO UPDATE
    SET status = 'success';

    -- 6. Balanced double-entry ledger write (works on BOTH email & account_id schemas)
    PERFORM public.write_double_entry_ledger_pair(
        v_sender_ref,
        v_sender_email,
        v_recipient_email,
        p_amount_kobo,
        v_sender_id,
        v_recipient_id,
        ROUND(v_new_sender_balance * 100)::BIGINT,
        ROUND(v_new_recipient_balance * 100)::BIGINT,
        jsonb_build_object(
            'source_type', 'p2p_transfer',
            'idempotency_key', v_idempotency_key,
            'sender_handle', v_sender_handle,
            'recipient_handle', v_recipient_handle
        )
    );

    -- 7. In-App Notifications
    IF to_regclass('public.notifications') IS NOT NULL THEN
        v_formatted_naira := '₦' || TO_CHAR(v_amount_naira, 'FM999,999,990.00');

        INSERT INTO public.notifications (user_email, title, message, read, created_at)
        VALUES
            (
                v_sender_email,
                'Money Sent',
                'You successfully sent ' || v_formatted_naira || ' to ' || v_recipient_handle,
                FALSE,
                NOW()
            ),
            (
                v_recipient_email,
                'Money Received',
                'You received ' || v_formatted_naira || ' from ' || v_sender_handle,
                FALSE,
                NOW()
            );
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'already_processed', false,
        'reference', v_sender_ref,
        'idempotency_key', v_idempotency_key,
        'sender_email', v_sender_email,
        'recipient_email', v_recipient_email,
        'sender_handle', v_sender_handle,
        'recipient_handle', v_recipient_handle,
        'amount_naira', v_amount_naira,
        'amount_kobo', p_amount_kobo,
        'new_sender_balance', v_new_sender_balance,
        'new_recipient_balance', v_new_recipient_balance
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Transfer could not acquire account lock, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.execute_p2p_transfer_atomic(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.execute_p2p_transfer_atomic(TEXT, TEXT, BIGINT, TEXT, TEXT, TEXT) TO service_role;


CREATE OR REPLACE FUNCTION public.get_user_feed(
  p_user_email TEXT,
  p_limit INTEGER DEFAULT 100,
  p_offset INTEGER DEFAULT 0,
  p_user_country TEXT DEFAULT NULL,
  p_user_state TEXT DEFAULT NULL,
  p_user_location TEXT DEFAULT NULL
)
RETURNS TABLE (
  id TEXT,
  user_email TEXT,
  ad_media TEXT,
  ad_media_type TEXT,
  ad_content TEXT,
  ad_type TEXT,
  product_name TEXT,
  product_price DOUBLE PRECISION,
  product_cta_type TEXT,
  product_cta_link TEXT,
  action_phone TEXT,
  action_whatsapp TEXT,
  action_email TEXT,
  action_website TEXT,
  action_ios TEXT,
  action_android TEXT,
  action_watch_now TEXT,
  ad_action_buttons JSONB,
  cost_per_impression DOUBLE PRECISION,
  bid_price DOUBLE PRECISION,
  is_bidded BOOLEAN,
  is_boosted BOOLEAN,
  boosted_amount DOUBLE PRECISION,
  boosted_at TIMESTAMPTZ,
  display_mutual_button BOOLEAN,
  mutual_targets JSONB,
  mutual_adds_count INTEGER,
  interest JSONB,
  industry JSONB,
  behavior JSONB,
  lifestyle JSONB,
  personality JSONB,
  country TEXT,
  state TEXT,
  province TEXT,
  gender TEXT,
  employment_status TEXT,
  age_range JSONB,
  targeting_all BOOLEAN,
  is_paused BOOLEAN,
  is_admin_post BOOLEAN,
  user_frequency_cap INTEGER,
  campaign_days INTEGER,
  impressions INTEGER,
  impression_count INTEGER,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ,
  approved_at TIMESTAMPTZ,
  scheduled_start_at TIMESTAMPTZ,
  scheduled_end_at TIMESTAMPTZ,
  is_rollover BOOLEAN,
  rollover_started_at TIMESTAMPTZ,
  broadening_stage INTEGER,
  rollover_balance DOUBLE PRECISION,
  daily_impression_cap INTEGER,
  daily_impression_count INTEGER,
  last_reset_date DATE,
  is_ai_content BOOLEAN,
  relevance_score DOUBLE PRECISION,
  viewer_view_count INTEGER,
  effective_user_cap INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email_lower TEXT := LOWER(BTRIM(COALESCE(p_user_email, '')));
  v_now TIMESTAMPTZ := clock_timestamp();
  v_today DATE := (clock_timestamp() AT TIME ZONE 'UTC')::DATE;
  v_limit INTEGER := LEAST(GREATEST(COALESCE(p_limit, 100), 1), 200);
  v_offset INTEGER := GREATEST(COALESCE(p_offset, 0), 0);

  v_db_country TEXT := NULL;
  v_db_state TEXT := NULL;
  v_db_location TEXT := NULL;
  v_country_hash TEXT := NULL;
  v_state_hash TEXT := NULL;
  v_location_hash TEXT := NULL;
  v_has_hash_secret BOOLEAN := (length(COALESCE(BTRIM(current_setting('app.location_hash_secret', true)), '')) >= 16);

  v_caller_country_raw TEXT := NULLIF(BTRIM(COALESCE(p_user_country, '')), '');
  v_caller_state_raw TEXT := NULLIF(BTRIM(COALESCE(p_user_state, '')), '');
  v_caller_loc_raw TEXT := NULLIF(BTRIM(COALESCE(p_user_location, '')), '');

  v_country_lower TEXT := '';
  v_state_norm TEXT := '';
  v_loc_norm TEXT := '';
  v_gender_lower TEXT := '';
  v_emp_lower TEXT := '';
  v_dob_text TEXT := NULL;
  v_user_age INTEGER := NULL;
  v_ad_status TEXT := 'active';
  v_u_interest TEXT[] := ARRAY[]::TEXT[];
  v_u_industry TEXT[] := ARRAY[]::TEXT[];
  v_u_behavior TEXT[] := ARRAY[]::TEXT[];
  v_u_lifestyle TEXT[] := ARRAY[]::TEXT[];
  v_u_personality TEXT[] := ARRAY[]::TEXT[];
BEGIN
  IF v_email_lower = '' THEN
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE LOWER(du.email) = v_email_lower AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
    RETURN;
  END IF;

  SELECT
    u.country,
    u.state,
    u.location,
    u.country_hash,
    u.state_hash,
    u.location_hash,
    LOWER(BTRIM(COALESCE(u.gender, ''))),
    LOWER(BTRIM(COALESCE(NULLIF(BTRIM(u.employment_status), ''), u.employment, ''))),
    NULLIF(BTRIM(u.dob::TEXT), ''),
    LOWER(BTRIM(COALESCE(u.ad_account_status, 'active'))),
    public.normalize_targeting_tokens(to_jsonb(u.interest)),
    public.normalize_targeting_tokens(to_jsonb(u.industry)),
    public.normalize_targeting_tokens(to_jsonb(u.behavior)),
    public.normalize_targeting_tokens(to_jsonb(u.lifestyle)),
    public.normalize_targeting_tokens(to_jsonb(u.personality))
  INTO
    v_db_country,
    v_db_state,
    v_db_location,
    v_country_hash,
    v_state_hash,
    v_location_hash,
    v_gender_lower,
    v_emp_lower,
    v_dob_text,
    v_ad_status,
    v_u_interest,
    v_u_industry,
    v_u_behavior,
    v_u_lifestyle,
    v_u_personality
  FROM public.users u
  WHERE LOWER(u.email) = v_email_lower
  LIMIT 1;

  IF NOT FOUND OR v_ad_status IN ('deactivated', 'perm_banned') THEN
    RETURN;
  END IF;

  -- Calendar-safe DOB parsing (immune to impossible dates like 2020-02-31 / 2023-02-29)
  IF v_dob_text IS NOT NULL
     AND v_dob_text ~ '^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])'
     AND LEFT(v_dob_text, 10) <> '1970-01-01'
     AND UPPER(v_dob_text) <> 'PLACEHOLDER' THEN
    BEGIN
      v_user_age := EXTRACT(YEAR FROM age(v_now::DATE, LEFT(v_dob_text, 10)::DATE))::INTEGER;
    EXCEPTION WHEN OTHERS THEN
      v_user_age := NULL;
    END;
  END IF;

  -- Blind-index location-hash resolution (20261220020000_hash_user_location.sql):
  --   1. Extract any loc_v1_<64-hex> hash from hash columns, legacy plaintext cols, or caller hints.
  --   2. Never treat loc_v1_... hashes or enc:v1:/enc:v2: ciphertext as plaintext geo tokens.
  --   3. Normalize plaintext country/state/location using normalize_location_for_hash / normalize_geo_token.
  --   4. If both DB hash and app.location_hash_secret GUC are present, verify caller-supplied plaintext hints.
  IF v_country_hash IS NULL OR v_country_hash !~ '^loc_v1_[0-9a-f]{64}$' THEN
    IF BTRIM(COALESCE(v_db_country, '')) ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_country_hash := BTRIM(v_db_country);
    ELSIF v_caller_country_raw ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_country_hash := v_caller_country_raw;
    ELSE
      v_country_hash := NULL;
    END IF;
  END IF;

  IF v_state_hash IS NULL OR v_state_hash !~ '^loc_v1_[0-9a-f]{64}$' THEN
    IF BTRIM(COALESCE(v_db_state, '')) ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_state_hash := BTRIM(v_db_state);
    ELSIF v_caller_state_raw ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_state_hash := v_caller_state_raw;
    ELSE
      v_state_hash := NULL;
    END IF;
  END IF;

  IF v_location_hash IS NULL OR v_location_hash !~ '^loc_v1_[0-9a-f]{64}$' THEN
    IF BTRIM(COALESCE(v_db_location, '')) ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_location_hash := BTRIM(v_db_location);
    ELSIF v_caller_loc_raw ~ '^loc_v1_[0-9a-f]{64}$' THEN
      v_location_hash := v_caller_loc_raw;
    ELSE
      v_location_hash := NULL;
    END IF;
  END IF;

  IF v_db_country IS NOT NULL
     AND BTRIM(v_db_country) !~ '^loc_v1_[0-9a-f]{64}$'
     AND BTRIM(v_db_country) !~ '^enc:v[12]:' THEN
    v_country_lower := public.normalize_location_for_hash(v_db_country, 'country');
  END IF;

  IF v_country_lower = ''
     AND v_caller_country_raw IS NOT NULL
     AND v_caller_country_raw !~ '^loc_v1_[0-9a-f]{64}$'
     AND v_caller_country_raw !~ '^enc:v[12]:' THEN
    IF v_country_hash IS NULL
       OR NOT v_has_hash_secret
       OR public.matches_hashed_geo(v_country_hash, v_caller_country_raw, 'country') THEN
      v_country_lower := public.normalize_location_for_hash(v_caller_country_raw, 'country');
    END IF;
  END IF;

  IF v_db_state IS NOT NULL
     AND BTRIM(v_db_state) !~ '^loc_v1_[0-9a-f]{64}$'
     AND BTRIM(v_db_state) !~ '^enc:v[12]:' THEN
    v_state_norm := public.normalize_location_for_hash(v_db_state, 'state');
  END IF;

  IF v_state_norm = ''
     AND v_caller_state_raw IS NOT NULL
     AND v_caller_state_raw !~ '^loc_v1_[0-9a-f]{64}$'
     AND v_caller_state_raw !~ '^enc:v[12]:' THEN
    IF v_state_hash IS NULL
       OR NOT v_has_hash_secret
       OR public.matches_hashed_geo(v_state_hash, v_caller_state_raw, 'state') THEN
      v_state_norm := public.normalize_location_for_hash(v_caller_state_raw, 'state');
    END IF;
  END IF;

  IF v_db_location IS NOT NULL
     AND BTRIM(v_db_location) !~ '^loc_v1_[0-9a-f]{64}$'
     AND BTRIM(v_db_location) !~ '^enc:v[12]:' THEN
    v_loc_norm := public.normalize_location_for_hash(v_db_location, 'location');
  END IF;

  IF v_loc_norm = ''
     AND v_caller_loc_raw IS NOT NULL
     AND v_caller_loc_raw !~ '^loc_v1_[0-9a-f]{64}$'
     AND v_caller_loc_raw !~ '^enc:v[12]:' THEN
    IF v_location_hash IS NULL
       OR NOT v_has_hash_secret
       OR public.matches_hashed_geo(v_location_hash, v_caller_loc_raw, 'location') THEN
      v_loc_norm := public.normalize_location_for_hash(v_caller_loc_raw, 'location');
    END IF;
  END IF;

  IF v_country_lower = '' AND v_country_hash IS NULL THEN
    RETURN;
  END IF;

  -- Resolve hashed-only viewer country ONCE against distinct active country tokens
  -- (~50-195 countries max) instead of running HMAC per ad row in eligible_country_ads.
  IF v_country_lower = '' AND v_country_hash IS NOT NULL AND v_has_hash_secret THEN
    SELECT d.ct
    INTO v_country_lower
    FROM (
      SELECT DISTINCT tok AS ct
      FROM public.addsactive a
      CROSS JOIN LATERAL unnest(public.normalize_country_tokens(a.country)) AS tok
      WHERE a.completed_at IS NULL
        AND COALESCE(a.is_paused, false) = false
        AND a.country IS NOT NULL
        AND BTRIM(a.country) <> ''
    ) d
    WHERE public.matches_hashed_geo(v_country_hash, d.ct, 'country')
    LIMIT 1;
    v_country_lower := COALESCE(v_country_lower, '');
  END IF;

  RETURN QUERY
  WITH eligible_country_ads AS (
    SELECT
      a.*,
      public.normalize_ad_pool_category(a.ad_type::TEXT, a.is_admin_post) AS norm_category,
      (
        COALESCE(a.is_admin_post, false) = false
        AND (
          COALESCE(a.is_bidded, false) = true
          OR COALESCE(a.bid_price::DOUBLE PRECISION, 0) > COALESCE(a.cost_per_impression::DOUBLE PRECISION, 0)
        )
      ) AS prelim_is_bidded
    FROM public.addsactive a
    WHERE a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (a.scheduled_start_at IS NULL OR a.scheduled_start_at <= v_now)
      AND (
        COALESCE(a.targeting_all, false) = true
        OR COALESCE(a.is_admin_post, false) = true
        OR a.country IS NULL
        OR BTRIM(a.country) = ''
        OR LOWER(BTRIM(a.country)) IN ('all', 'any', 'global', 'everyone', 'worldwide', 'placeholder')
        OR (
          v_country_lower <> ''
          AND (
            LOWER(BTRIM(a.country)) = v_country_lower
            OR (
              v_country_lower = 'nigeria'
              AND LOWER(BTRIM(a.country)) IN ('ng', 'nga', 'ngn', 'federal republic of nigeria')
            )
            OR (
              (position(',' IN a.country) > 0 OR LEFT(BTRIM(a.country), 1) IN ('[', '{', '"'))
              AND (
                v_country_lower = ANY(public.normalize_country_tokens(a.country))
                OR cardinality(public.normalize_country_tokens(a.country)) = 0
              )
            )
          )
        )
        OR (
          v_country_lower = ''
          AND (position(',' IN a.country) > 0 OR LEFT(BTRIM(a.country), 1) IN ('[', '{', '"'))
          AND cardinality(public.normalize_country_tokens(a.country)) = 0
        )
      )
  ),
  -- Per-category bounded slices guarantee high bids in one category (e.g. Individual)
  -- never evict/starve Politics or other categories before ranking.
  main_pool_ranked AS (
    SELECT
      ec.*,
      ROW_NUMBER() OVER (
        PARTITION BY ec.norm_category
        ORDER BY
          CASE WHEN ec.prelim_is_bidded THEN 0 ELSE 1 END ASC,
          COALESCE(ec.bid_price, 0) DESC,
          ec.cost_per_impression DESC,
          ec.created_at DESC
      ) AS cat_rn
    FROM eligible_country_ads ec
  ),
  main_pool AS (
    SELECT
      m.id, m.user_email, m.ad_media, m.ad_media_type, m.ad_content, m.ad_type,
      m.product_name, m.product_price, m.product_cta_type, m.product_cta_link,
      m.action_phone, m.action_whatsapp, m.action_email, m.action_website,
      m.action_ios, m.action_android, m.action_watch_now, m.ad_action_buttons,
      m.cost_per_impression, m.bid_price, m.is_bidded, m.is_boosted, m.boosted_amount,
      m.boosted_at, m.display_mutual_button, m.mutual_targets, m.mutual_adds_count,
      m.interest, m.industry, m.behavior, m.lifestyle, m.personality,
      m.country, m.state, m.province, m.gender, m.employment_status, m.age_range,
      m.targeting_all, m.is_paused, m.is_admin_post, m.user_frequency_cap,
      m.campaign_days, m.impressions, m.impression_count, m.completed_at,
      m.created_at, m.approved_at, m.scheduled_start_at, m.scheduled_end_at,
      m.is_rollover, m.rollover_started_at, m.broadening_stage, m.rollover_balance,
      m.daily_impression_cap, m.daily_impression_count, m.last_reset_date,
      m.is_ai_content, m.norm_category
    FROM main_pool_ranked m
    WHERE m.cat_rn <= 80
  ),
  standard_pool_ranked AS (
    SELECT
      ec.*,
      ROW_NUMBER() OVER (
        PARTITION BY ec.norm_category
        ORDER BY ec.cost_per_impression DESC, ec.created_at DESC
      ) AS cat_rn
    FROM eligible_country_ads ec
    WHERE ec.prelim_is_bidded = false
  ),
  standard_pool AS (
    SELECT
      s.id, s.user_email, s.ad_media, s.ad_media_type, s.ad_content, s.ad_type,
      s.product_name, s.product_price, s.product_cta_type, s.product_cta_link,
      s.action_phone, s.action_whatsapp, s.action_email, s.action_website,
      s.action_ios, s.action_android, s.action_watch_now, s.ad_action_buttons,
      s.cost_per_impression, s.bid_price, s.is_bidded, s.is_boosted, s.boosted_amount,
      s.boosted_at, s.display_mutual_button, s.mutual_targets, s.mutual_adds_count,
      s.interest, s.industry, s.behavior, s.lifestyle, s.personality,
      s.country, s.state, s.province, s.gender, s.employment_status, s.age_range,
      s.targeting_all, s.is_paused, s.is_admin_post, s.user_frequency_cap,
      s.campaign_days, s.impressions, s.impression_count, s.completed_at,
      s.created_at, s.approved_at, s.scheduled_start_at, s.scheduled_end_at,
      s.is_rollover, s.rollover_started_at, s.broadening_stage, s.rollover_balance,
      s.daily_impression_cap, s.daily_impression_count, s.last_reset_date,
      s.is_ai_content, s.norm_category
    FROM standard_pool_ranked s
    WHERE s.cat_rn <= 40
  ),
  rollover_pool_ranked AS (
    SELECT
      ec.*,
      ROW_NUMBER() OVER (
        PARTITION BY ec.norm_category
        ORDER BY COALESCE(ec.bid_price, 0) DESC, ec.cost_per_impression DESC, ec.created_at DESC
      ) AS cat_rn
    FROM eligible_country_ads ec
    WHERE COALESCE(ec.is_rollover, false) = true OR COALESCE(ec.broadening_stage, 0) >= 1
  ),
  rollover_pool AS (
    SELECT
      r.id, r.user_email, r.ad_media, r.ad_media_type, r.ad_content, r.ad_type,
      r.product_name, r.product_price, r.product_cta_type, r.product_cta_link,
      r.action_phone, r.action_whatsapp, r.action_email, r.action_website,
      r.action_ios, r.action_android, r.action_watch_now, r.ad_action_buttons,
      r.cost_per_impression, r.bid_price, r.is_bidded, r.is_boosted, r.boosted_amount,
      r.boosted_at, r.display_mutual_button, r.mutual_targets, r.mutual_adds_count,
      r.interest, r.industry, r.behavior, r.lifestyle, r.personality,
      r.country, r.state, r.province, r.gender, r.employment_status, r.age_range,
      r.targeting_all, r.is_paused, r.is_admin_post, r.user_frequency_cap,
      r.campaign_days, r.impressions, r.impression_count, r.completed_at,
      r.created_at, r.approved_at, r.scheduled_start_at, r.scheduled_end_at,
      r.is_rollover, r.rollover_started_at, r.broadening_stage, r.rollover_balance,
      r.daily_impression_cap, r.daily_impression_count, r.last_reset_date,
      r.is_ai_content, r.norm_category
    FROM rollover_pool_ranked r
    WHERE r.cat_rn <= 25
  ),
  -- Live bidded_ads sync-lag rescue pool (uses idx_bidded_ads_active_bid_desc)
  -- Ensures active high bids in public.bidded_ads enter candidate ranking even if
  -- addsactive.is_bidded/bid_price temporarily lags behind.
  top_active_bids AS (
    SELECT ba.ad_id, COALESCE(ba.bid_price::DOUBLE PRECISION, 0) AS ba_bid_price
    FROM public.bidded_ads ba
    WHERE ba.is_active = true
    ORDER BY ba.bid_price DESC NULLS LAST
    LIMIT 200
  ),
  bid_sync_pool_ranked AS (
    SELECT
      ec.*,
      ROW_NUMBER() OVER (
        PARTITION BY ec.norm_category
        ORDER BY tab.ba_bid_price DESC, ec.created_at DESC
      ) AS cat_rn
    FROM top_active_bids tab
    INNER JOIN eligible_country_ads ec ON ec.id = tab.ad_id
    WHERE COALESCE(ec.is_admin_post, false) = false
  ),
  bid_sync_pool AS (
    SELECT
      b.id, b.user_email, b.ad_media, b.ad_media_type, b.ad_content, b.ad_type,
      b.product_name, b.product_price, b.product_cta_type, b.product_cta_link,
      b.action_phone, b.action_whatsapp, b.action_email, b.action_website,
      b.action_ios, b.action_android, b.action_watch_now, b.ad_action_buttons,
      b.cost_per_impression, b.bid_price, b.is_bidded, b.is_boosted, b.boosted_amount,
      b.boosted_at, b.display_mutual_button, b.mutual_targets, b.mutual_adds_count,
      b.interest, b.industry, b.behavior, b.lifestyle, b.personality,
      b.country, b.state, b.province, b.gender, b.employment_status, b.age_range,
      b.targeting_all, b.is_paused, b.is_admin_post, b.user_frequency_cap,
      b.campaign_days, b.impressions, b.impression_count, b.completed_at,
      b.created_at, b.approved_at, b.scheduled_start_at, b.scheduled_end_at,
      b.is_rollover, b.rollover_started_at, b.broadening_stage, b.rollover_balance,
      b.daily_impression_cap, b.daily_impression_count, b.last_reset_date,
      b.is_ai_content, b.norm_category
    FROM bid_sync_pool_ranked b
    WHERE b.cat_rn <= 40
  ),
  -- Cross-country active ads explicitly targeting this viewer via mutual_targets
  -- (accelerated by GIN index idx_addsactive_mutual_targets_gin)
  mutual_pool AS (
    SELECT
      a.id, a.user_email, a.ad_media, a.ad_media_type, a.ad_content, a.ad_type,
      a.product_name, a.product_price, a.product_cta_type, a.product_cta_link,
      a.action_phone, a.action_whatsapp, a.action_email, a.action_website,
      a.action_ios, a.action_android, a.action_watch_now, a.ad_action_buttons,
      a.cost_per_impression, a.bid_price, a.is_bidded, a.is_boosted, a.boosted_amount,
      a.boosted_at, a.display_mutual_button, a.mutual_targets, a.mutual_adds_count,
      a.interest, a.industry, a.behavior, a.lifestyle, a.personality,
      a.country, a.state, a.province, a.gender, a.employment_status, a.age_range,
      a.targeting_all, a.is_paused, a.is_admin_post, a.user_frequency_cap,
      a.campaign_days, a.impressions, a.impression_count, a.completed_at,
      a.created_at, a.approved_at, a.scheduled_start_at, a.scheduled_end_at,
      a.is_rollover, a.rollover_started_at, a.broadening_stage, a.rollover_balance,
      a.daily_impression_cap, a.daily_impression_count, a.last_reset_date,
      a.is_ai_content,
      public.normalize_ad_pool_category(a.ad_type::TEXT, a.is_admin_post) AS norm_category
    FROM public.addsactive a
    WHERE a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (a.scheduled_start_at IS NULL OR a.scheduled_start_at <= v_now)
      AND a.mutual_targets @> ARRAY[v_email_lower]::TEXT[]
    ORDER BY a.created_at DESC
    LIMIT 25
  ),
  country_pool AS (
    SELECT DISTINCT ON (u_pool.id) u_pool.*
    FROM (
      SELECT * FROM main_pool
      UNION ALL
      SELECT * FROM standard_pool
      UNION ALL
      SELECT * FROM rollover_pool
      UNION ALL
      SELECT * FROM bid_sync_pool
      UNION ALL
      SELECT * FROM mutual_pool
    ) u_pool
  ),
  candidate_ids AS (
    SELECT cp.id FROM country_pool cp
  ),
  -- Deduplicated, candidate-bounded active bids lookup (avoids row multiplication)
  active_bids AS (
    SELECT DISTINCT ON (ba.ad_id)
      ba.ad_id,
      COALESCE(ba.bid_price::DOUBLE PRECISION, 0) AS ba_bid_price
    FROM public.bidded_ads ba
    INNER JOIN candidate_ids cid ON cid.id = ba.ad_id
    WHERE ba.is_active = true
    ORDER BY ba.ad_id, ba.bid_price DESC NULLS LAST
  ),
  evaluated AS (
    SELECT
      a.*,
      COALESCE(a.mutual_targets @> ARRAY[v_email_lower]::TEXT[], false) AS is_mutual_viewer,
      rs.is_scheduled_future,
      rs.is_expired_platform,
      rs.is_rollover AS calc_is_rollover,
      GREATEST(COALESCE(a.broadening_stage, 0), rs.broadening_stage::INTEGER) AS eff_stage,
      rs.effective_user_cap AS eff_cap,
      GREATEST(1, COALESCE(a.campaign_days, 1)) AS safe_days,
      GREATEST(3600000.0, EXTRACT(EPOCH FROM (rs.effective_end_at - rs.effective_start_at)) * 1000.0) AS duration_ms,
      GREATEST(0.0, EXTRACT(EPOCH FROM (v_now - rs.effective_start_at)) * 1000.0) AS elapsed_ms,
      rs.duration_ratio,
      rs.impression_ratio,
      COALESCE(ai.view_count, 0)::INTEGER AS cur_views,
      CASE
        WHEN ai.last_viewed_at IS NOT NULL AND (ai.last_viewed_at AT TIME ZONE 'UTC')::DATE = v_today
        THEN COALESCE(ai.today_view_count, 0)::INTEGER
        ELSE 0
      END AS cur_today_views,
      ai.last_viewed_at AS cur_last_viewed_at,
      public.normalize_targeting_tokens(to_jsonb(a.state)) || public.normalize_targeting_tokens(to_jsonb(a.province)) AS ad_states,
      public.normalize_targeting_tokens(to_jsonb(a.gender)) AS ad_genders,
      public.normalize_targeting_tokens(to_jsonb(a.employment_status)) AS ad_emps,
      public.normalize_targeting_tokens(to_jsonb(a.interest)) AS ad_interest,
      public.normalize_targeting_tokens(to_jsonb(a.industry)) AS ad_industry,
      public.normalize_targeting_tokens(to_jsonb(a.behavior)) AS ad_behavior,
      public.normalize_targeting_tokens(to_jsonb(a.lifestyle)) AS ad_lifestyle,
      public.normalize_targeting_tokens(to_jsonb(a.personality)) AS ad_personality,
      to_jsonb(a.age_range) AS ad_age_json,
      COALESCE(ab.ba_bid_price, 0)::DOUBLE PRECISION AS ba_bid_price,
      GREATEST(
        COALESCE(a.bid_price::DOUBLE PRECISION, 0),
        COALESCE(ab.ba_bid_price, 0),
        COALESCE(a.cost_per_impression::DOUBLE PRECISION, 0)
      ) AS auction_bid
    FROM country_pool a
    LEFT JOIN active_bids ab ON ab.ad_id = a.id
    LEFT JOIN public.ad_impressions ai ON ai.ad_id = a.id AND LOWER(ai.user_email) = v_email_lower
    CROSS JOIN LATERAL public.get_campaign_rollover_state(
      a.created_at::TIMESTAMPTZ,
      a.approved_at::TIMESTAMPTZ,
      a.scheduled_start_at::TIMESTAMPTZ,
      a.scheduled_end_at::TIMESTAMPTZ,
      COALESCE(a.campaign_days, 1)::INT,
      COALESCE(a.impressions, 0)::INT,
      COALESCE(a.impression_count, 0)::INT,
      COALESCE(a.cost_per_impression, 0)::NUMERIC,
      COALESCE(a.is_admin_post, FALSE)::BOOLEAN,
      COALESCE(a.user_frequency_cap, 1)::INT,
      v_now
    ) rs
    WHERE rs.is_scheduled_future = false
      AND rs.is_expired_platform = false
      AND (COALESCE(a.is_admin_post, false) = true OR LOWER(COALESCE(a.user_email, '')) <> v_email_lower)
      AND NOT EXISTS (
        SELECT 1 FROM public.deactivated_users du
        WHERE LOWER(du.email) = LOWER(a.user_email)
          AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
      )
      -- Rec #7 parity: suppress non-admin ads from banned/suspended/temp_blocked advertisers
      AND (
        COALESCE(a.is_admin_post, false) = true
        OR NOT EXISTS (
          SELECT 1 FROM public.users adv
          WHERE LOWER(adv.email) = LOWER(a.user_email)
            AND (
              LOWER(BTRIM(COALESCE(adv.ad_account_status, 'active'))) IN ('deactivated', 'perm_banned', 'suspended', 'temp_blocked')
              OR (
                LOWER(BTRIM(COALESCE(adv.ad_account_status, 'active'))) = 'temp_banned'
                AND COALESCE(
                  public.safe_parse_timestamptz(to_jsonb(adv)->>'ad_ban_until') > v_now,
                  TRUE
                )
              )
            )
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.blocked_ads ba_blk
        WHERE LOWER(ba_blk.reporter_email) = v_email_lower AND ba_blk.ad_id::TEXT = a.id::TEXT
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.blocked_advertisers bv_blk
        WHERE LOWER(bv_blk.reporter_email) = v_email_lower AND LOWER(bv_blk.advertiser_email) = LOWER(a.user_email)
      )
      AND (
        COALESCE(a.mutual_targets @> ARRAY[v_email_lower]::TEXT[], false) = true
        OR COALESCE(a.daily_impression_cap, 0) <= 0
        OR a.last_reset_date IS NULL
        OR a.last_reset_date < v_today
        OR COALESCE(a.daily_impression_count, 0) < (COALESCE(a.daily_impression_cap, 0) + COALESCE(a.rollover_balance, 0))
      )
  ),
  pacing_eval AS (
    SELECT
      e.*,
      GREATEST(1, CEIL(COALESCE(e.user_frequency_cap, 1)::DOUBLE PRECISION / e.safe_days::DOUBLE PRECISION))::INTEGER AS base_daily_cap,
      GREATEST(1, CEIL((e.duration_ms - LEAST(e.elapsed_ms, e.duration_ms * 0.95)) / 86400000.0))::INTEGER AS remaining_days
    FROM evaluated e
  ),
  pacing_daily AS (
    SELECT
      p.*,
      CASE
        WHEN p.eff_stage >= 2 THEN GREATEST(p.base_daily_cap + 1, CEIL(p.eff_cap::DOUBLE PRECISION / GREATEST(1, p.remaining_days)::DOUBLE PRECISION)::INTEGER)
        WHEN p.eff_stage = 1 THEN GREATEST(p.base_daily_cap, CEIL(p.eff_cap::DOUBLE PRECISION / GREATEST(1, p.remaining_days)::DOUBLE PRECISION)::INTEGER)
        ELSE p.base_daily_cap
      END AS eff_daily_cap
    FROM pacing_eval p
  ),
  pacing_bounds AS (
    SELECT
      p.*,
      CASE
        WHEN p.eff_cap <= 1 THEN p.duration_ms * 2.0
        WHEN p.eff_daily_cap > 12 THEN GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, p.eff_daily_cap)))
        ELSE GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, p.eff_daily_cap))))
      END AS eff_spacing_ms,
      (
        (CASE WHEN COALESCE(p.is_boosted, false) OR COALESCE(p.boosted_amount, 0) > 0 THEN 1.25 ELSE 1.0 END)
        * (
          CASE
            WHEN p.eff_stage >= 2 THEN 1.45
            WHEN p.eff_stage = 1 THEN 1.22
            ELSE 1.0 + GREATEST(0.0, LEAST(1.5, p.duration_ratio::DOUBLE PRECISION) - p.impression_ratio::DOUBLE PRECISION) * 0.35
          END
        )
      )::DOUBLE PRECISION AS eff_urgency,
      GREATEST(0, COALESCE(p.impressions, 0) - COALESCE(p.impression_count, 0))::INTEGER AS remaining_budget
    FROM pacing_daily p
  ),
  -- Non-correlated pre-aggregated cohort reservation calculation:
  -- single bounded pass over ad_impressions for fresh multi-view candidates only.
  cohort_candidates AS (
    SELECT
      pb.id,
      pb.eff_cap,
      CASE
        WHEN pb.eff_stage >= 2 THEN v_now - make_interval(secs => GREATEST(21600.0, pb.eff_spacing_ms / 1000.0))
        WHEN pb.eff_stage = 1 THEN v_now - make_interval(secs => GREATEST(86400.0, (pb.eff_spacing_ms * 2.0) / 1000.0))
        ELSE NULL
      END AS stale_cutoff_at
    FROM pacing_bounds pb
    WHERE COALESCE(pb.is_admin_post, false) = false
      AND pb.is_mutual_viewer = false
      AND pb.eff_cap > 1
      AND pb.cur_views = 0
  ),
  cohort_stats AS (
    SELECT
      ri.ad_id,
      COALESCE(SUM(cc.eff_cap - ri.view_count), 0)::INTEGER AS active_reserved_slots
    FROM cohort_candidates cc
    INNER JOIN public.ad_impressions ri
      ON ri.ad_id = cc.id
     AND ri.view_count > 0
     AND ri.view_count < cc.eff_cap
     AND (cc.stale_cutoff_at IS NULL OR ri.last_viewed_at >= cc.stale_cutoff_at)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.deactivated_users du
      WHERE LOWER(du.email) = LOWER(ri.user_email)
        AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
    )
    GROUP BY ri.ad_id
  ),
  cohort_reserved AS (
    SELECT
      pb.*,
      COALESCE(cs.active_reserved_slots, 0)::INTEGER AS active_reserved_slots
    FROM pacing_bounds pb
    LEFT JOIN cohort_stats cs ON cs.ad_id = pb.id
  ),
  matched AS (
    SELECT
      e.*,
      (
        e.is_mutual_viewer = true
        OR COALESCE(e.targeting_all, false) = true
        OR COALESCE(e.is_admin_post, false) = true
        OR e.eff_stage >= 2
        OR cardinality(e.ad_states) = 0
        OR (v_state_norm = '' AND v_loc_norm = '' AND v_state_hash IS NULL AND v_location_hash IS NULL)
        OR (
          (v_state_norm <> '' OR v_loc_norm <> '')
          AND EXISTS (
            SELECT 1
            FROM unnest(e.ad_states) AS raw_st
            CROSS JOIN LATERAL (SELECT public.normalize_location_for_hash(raw_st, 'state') AS st_norm) tok
            WHERE tok.st_norm <> ''
              AND (
                (v_state_norm <> '' AND (v_state_norm = tok.st_norm OR position(tok.st_norm IN v_state_norm) > 0 OR position(v_state_norm IN tok.st_norm) > 0))
                OR (v_loc_norm <> '' AND (v_loc_norm = tok.st_norm OR position(tok.st_norm IN v_loc_norm) > 0 OR position(v_loc_norm IN tok.st_norm) > 0))
              )
          )
        )
        OR (
          v_state_norm = '' AND v_loc_norm = ''
          AND v_has_hash_secret
          AND (v_state_hash IS NOT NULL OR v_location_hash IS NOT NULL)
          AND EXISTS (
            SELECT 1
            FROM unnest(e.ad_states) AS raw_st
            WHERE (v_state_hash IS NOT NULL AND public.matches_hashed_geo(v_state_hash, raw_st, 'state'))
               OR (v_location_hash IS NOT NULL AND public.matches_hashed_geo(v_location_hash, raw_st, 'location'))
          )
        )
      ) AS geo_state_ok,
      (
        e.is_mutual_viewer = true
        OR COALESCE(e.targeting_all, false) = true
        OR COALESCE(e.is_admin_post, false) = true
        OR e.eff_stage >= 2
        OR cardinality(e.ad_genders) = 0
        OR v_gender_lower = ''
        OR v_gender_lower = ANY(e.ad_genders)
      ) AS gender_ok,
      (
        e.is_mutual_viewer = true
        OR COALESCE(e.targeting_all, false) = true
        OR COALESCE(e.is_admin_post, false) = true
        OR e.eff_stage >= 2
        OR cardinality(e.ad_emps) = 0
        OR v_emp_lower = ''
        OR v_emp_lower = ANY(e.ad_emps)
      ) AS emp_ok,
      (
        e.is_mutual_viewer = true
        OR COALESCE(e.targeting_all, false) = true
        OR COALESCE(e.is_admin_post, false) = true
        OR e.eff_stage >= 2
        OR v_user_age IS NULL
        OR e.ad_age_json IS NULL
        OR jsonb_typeof(e.ad_age_json) <> 'array'
        OR jsonb_array_length(e.ad_age_json) < 2
        OR NOT ((e.ad_age_json ->> 0) ~ '^\d+$' AND (e.ad_age_json ->> 1) ~ '^\d+$')
        OR v_user_age BETWEEN LEAST((e.ad_age_json ->> 0)::INTEGER, (e.ad_age_json ->> 1)::INTEGER)
                           AND GREATEST((e.ad_age_json ->> 0)::INTEGER, (e.ad_age_json ->> 1)::INTEGER)
      ) AS age_ok,
      (
        CASE WHEN e.is_mutual_viewer THEN 10 ELSE 0 END +
        CASE WHEN cardinality(e.ad_interest) > 0 AND e.ad_interest && v_u_interest THEN 3 ELSE 0 END +
        CASE WHEN cardinality(e.ad_industry) > 0 AND e.ad_industry && v_u_industry THEN 3 ELSE 0 END +
        CASE WHEN cardinality(e.ad_behavior) > 0 AND e.ad_behavior && v_u_behavior THEN 2 ELSE 0 END +
        CASE WHEN cardinality(e.ad_lifestyle) > 0 AND e.ad_lifestyle && v_u_lifestyle THEN 2 ELSE 0 END +
        CASE WHEN cardinality(e.ad_personality) > 0 AND e.ad_personality && v_u_personality THEN 2 ELSE 0 END
      ) AS psych_score,
      (
        cardinality(e.ad_interest) = 0
        AND cardinality(e.ad_industry) = 0
        AND cardinality(e.ad_behavior) = 0
        AND cardinality(e.ad_lifestyle) = 0
        AND cardinality(e.ad_personality) = 0
      ) AS psych_wildcard
    FROM cohort_reserved e
    WHERE
      (
        (e.is_mutual_viewer = true AND e.cur_views < 1)
        OR (
          e.is_mutual_viewer = false
          AND (COALESCE(e.is_admin_post, false) = true OR e.cur_views < e.eff_cap)
          AND (COALESCE(e.is_admin_post, false) = true OR e.cur_today_views < e.eff_daily_cap)
          AND (
            COALESCE(e.is_admin_post, false) = true
            OR e.cur_views = 0
            OR e.cur_last_viewed_at IS NULL
            OR EXTRACT(EPOCH FROM (v_now - e.cur_last_viewed_at)) * 1000.0 >= e.eff_spacing_ms
          )
          AND (
            COALESCE(e.is_admin_post, false) = true
            OR e.eff_cap <= 1
            OR e.cur_views > 0
            OR GREATEST(0, e.remaining_budget - LEAST(e.remaining_budget, e.active_reserved_slots)) >= e.eff_cap
            OR (e.eff_stage >= 2 AND GREATEST(0, e.remaining_budget - LEAST(e.remaining_budget, e.active_reserved_slots)) > 0)
            OR (
              (COALESCE(e.impressions, 0) < e.eff_cap OR LEAST(e.remaining_budget, e.active_reserved_slots) = 0)
              AND GREATEST(0, e.remaining_budget - LEAST(e.remaining_budget, e.active_reserved_slots)) > 0
            )
          )
        )
      )
  ),
  scored AS (
    SELECT
      m.*,
      -- Category-neutral relevance score (NO global bidded boost so bids never
      -- outrank higher-value floor ads from other categories).
      (
        (CASE WHEN m.cur_views > 0 THEN 500.0 ELSE 0.0 END)
        + (CASE WHEN m.psych_wildcard OR m.psych_score > 0 OR m.eff_stage >= 1 THEN 250.0 ELSE 0.0 END)
        + (m.psych_score * 15.0)
        + (CASE WHEN COALESCE(m.is_boosted, false) THEN 80.0 ELSE 0.0 END)
        + ((m.eff_urgency - 1.0) * 60.0)
        + (CASE WHEN m.created_at >= (v_now - interval '24 hours') THEN 35.0 ELSE 0.0 END)
      )::DOUBLE PRECISION AS raw_score,
      -- Rec #12: admin/platform posts are NEVER part of the bidded tier.
      (
        COALESCE(m.is_admin_post, false) = false
        AND (
          COALESCE(m.is_bidded, false) = true
          OR GREATEST(COALESCE(m.bid_price::DOUBLE PRECISION, 0), m.ba_bid_price) > COALESCE(m.cost_per_impression::DOUBLE PRECISION, 0)
        )
      ) AS is_bidded_tier
    FROM matched m
    WHERE m.geo_state_ok AND m.gender_ok AND m.emp_ok AND m.age_ok
  ),
  fair_spaced AS (
    SELECT
      s.*,
      (s.cur_views > 0) AS is_retarget_priority,
      ROW_NUMBER() OVER (
        PARTITION BY (s.cur_views > 0), s.norm_category, LOWER(COALESCE(s.user_email, ''))
        ORDER BY
          CASE WHEN s.is_bidded_tier THEN s.auction_bid ELSE 0 END DESC,
          s.raw_score DESC,
          s.created_at DESC
      ) AS advertiser_slot_idx
    FROM scored s
  ),
  cat_tier_ranked AS (
    SELECT
      f.*,
      ROW_NUMBER() OVER (
        PARTITION BY f.is_retarget_priority, f.norm_category, f.is_bidded_tier
        ORDER BY
          f.advertiser_slot_idx ASC,
          CASE WHEN f.is_bidded_tier THEN f.auction_bid ELSE 0 END DESC,
          f.raw_score DESC,
          f.created_at DESC
      ) AS cat_tier_pos
    FROM fair_spaced f
  ),
  cat_interleaved AS (
    SELECT
      c.*,
      CASE
        WHEN c.is_bidded_tier THEN c.cat_tier_pos + ((c.cat_tier_pos - 1) / 3)
        ELSE c.cat_tier_pos * 4
      END AS cat_slot_pos
    FROM cat_tier_ranked c
  ),
  final_ranked AS (
    SELECT
      ci.*,
      ROW_NUMBER() OVER (
        PARTITION BY ci.is_retarget_priority, ci.norm_category
        ORDER BY
          ci.cat_slot_pos ASC,
          ci.advertiser_slot_idx ASC,
          CASE WHEN ci.is_bidded_tier THEN ci.auction_bid ELSE 0 END DESC,
          ci.raw_score DESC,
          ci.created_at DESC
      ) AS cat_round_pos,
      MAX(ci.psych_score) OVER (
        PARTITION BY ci.is_retarget_priority, ci.norm_category
      ) AS cat_max_psych_score,
      MAX(ci.auction_bid) OVER (
        PARTITION BY ci.is_retarget_priority, ci.norm_category
      ) AS cat_max_effective_price,
      MAX(ci.created_at) OVER (
        PARTITION BY ci.is_retarget_priority, ci.norm_category
      ) AS cat_latest_created_at
    FROM cat_interleaved ci
  )
  SELECT
    f.id::TEXT,
    f.user_email::TEXT,
    f.ad_media::TEXT,
    f.ad_media_type::TEXT,
    f.ad_content::TEXT,
    f.ad_type::TEXT,
    f.product_name::TEXT,
    f.product_price::DOUBLE PRECISION,
    f.product_cta_type::TEXT,
    f.product_cta_link::TEXT,
    f.action_phone::TEXT,
    f.action_whatsapp::TEXT,
    f.action_email::TEXT,
    f.action_website::TEXT,
    f.action_ios::TEXT,
    f.action_android::TEXT,
    f.action_watch_now::TEXT,
    to_jsonb(f.ad_action_buttons),
    COALESCE(f.cost_per_impression, 0)::DOUBLE PRECISION,
    GREATEST(COALESCE(f.bid_price::DOUBLE PRECISION, 0), f.ba_bid_price)::DOUBLE PRECISION,
    f.is_bidded_tier,
    COALESCE(f.is_boosted, false),
    COALESCE(f.boosted_amount, 0)::DOUBLE PRECISION,
    f.boosted_at::TIMESTAMPTZ,
    COALESCE(f.display_mutual_button, true),
    to_jsonb(f.mutual_targets),
    COALESCE(f.mutual_adds_count, 0)::INTEGER,
    to_jsonb(f.interest),
    to_jsonb(f.industry),
    to_jsonb(f.behavior),
    to_jsonb(f.lifestyle),
    to_jsonb(f.personality),
    f.country::TEXT,
    f.state::TEXT,
    f.province::TEXT,
    f.gender::TEXT,
    f.employment_status::TEXT,
    to_jsonb(f.age_range),
    COALESCE(f.targeting_all, false),
    COALESCE(f.is_paused, false),
    COALESCE(f.is_admin_post, false),
    COALESCE(f.user_frequency_cap, 1)::INTEGER,
    COALESCE(f.campaign_days, 1)::INTEGER,
    COALESCE(f.impressions, 0)::INTEGER,
    COALESCE(f.impression_count, 0)::INTEGER,
    f.completed_at::TIMESTAMPTZ,
    f.created_at::TIMESTAMPTZ,
    f.approved_at::TIMESTAMPTZ,
    f.scheduled_start_at::TIMESTAMPTZ,
    f.scheduled_end_at::TIMESTAMPTZ,
    COALESCE(f.calc_is_rollover, f.is_rollover, false),
    f.rollover_started_at::TIMESTAMPTZ,
    f.eff_stage::INTEGER,
    COALESCE(f.rollover_balance, 0)::DOUBLE PRECISION,
    f.daily_impression_cap::INTEGER,
    COALESCE(f.daily_impression_count, 0)::INTEGER,
    f.last_reset_date::DATE,
    COALESCE(f.is_ai_content, false),
    f.raw_score,
    f.cur_views,
    f.eff_cap
  FROM final_ranked f
  ORDER BY
    CASE WHEN f.is_retarget_priority THEN 0 ELSE 1 END ASC,
    f.cat_round_pos ASC,
    f.cat_max_psych_score DESC,
    f.cat_max_effective_price DESC,
    f.cat_latest_created_at DESC,
    f.norm_category ASC,
    f.cat_slot_pos ASC,
    f.created_at DESC
  LIMIT v_limit
  OFFSET v_offset;
END;
$$;

REVOKE ALL ON FUNCTION public.get_user_feed(TEXT, INTEGER, INTEGER, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_feed(TEXT, INTEGER, INTEGER, TEXT, TEXT, TEXT) TO service_role;


CREATE OR REPLACE FUNCTION public.submit_ad_campaign(
  p_id uuid,
  p_ad_type text,
  p_industry text[],
  p_interest text[],
  p_lifestyle text[],
  p_behavior text[],
  p_personality text[],
  p_age_range integer[],
  p_targeting_all boolean,
  p_impressions integer,
  p_campaign_days integer,
  p_user_frequency_cap integer,
  p_country text,
  p_state text,
  p_province text,
  p_gender text,
  p_employment_status text,
  p_ad_media_type text,
  p_ad_content text,
  p_ad_action_buttons text[],
  p_action_phone text,
  p_action_whatsapp text,
  p_action_website text,
  p_action_email text,
  p_cost_per_impression numeric,
  p_total_cost numeric,
  p_user_email text,
  p_ad_media text,
  p_display_mutual_button boolean,
  p_product_price numeric DEFAULT NULL::numeric,
  p_product_name text DEFAULT NULL::text,
  p_product_cta_type text DEFAULT NULL::text,
  p_product_cta_link text DEFAULT NULL::text,
  p_action_ios text DEFAULT NULL::text,
  p_action_android text DEFAULT NULL::text,
  p_action_watch_now text DEFAULT NULL::text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $function$
DECLARE
  v_user_mutual_count INT;
  v_user_mutuals TEXT[];
  v_acct_status TEXT;
  v_suspended_until TIMESTAMPTZ;
  v_final_impressions INT;
  v_final_mutual_targets TEXT[];
  v_email_lower TEXT;
  v_safe_days INT;
  v_safe_cpi NUMERIC;
  v_safe_total NUMERIC;
BEGIN
  v_email_lower := lower(trim(COALESCE(p_user_email, '')));
  IF v_email_lower = '' THEN
    RAISE EXCEPTION 'User email is required';
  END IF;

  IF p_impressions IS NULL OR p_impressions <= 0 THEN
    RAISE EXCEPTION 'Impressions must be greater than zero';
  END IF;

  v_safe_days := GREATEST(1, LEAST(90, COALESCE(p_campaign_days, 1)));
  v_safe_cpi := COALESCE(p_cost_per_impression, 0);
  v_safe_total := COALESCE(p_total_cost, 0);

  IF v_safe_cpi < 0 OR v_safe_total < 0 THEN
    RAISE EXCEPTION 'Campaign pricing values cannot be negative';
  END IF;

  -- Paid campaigns must fund every impression (allow ₦1.00 currency-conversion rounding slack)
  IF v_safe_cpi > 0 AND (v_safe_total + 1.00) < (p_impressions::NUMERIC * v_safe_cpi) THEN
    RAISE EXCEPTION 'PAID_BUDGET_INSUFFICIENT: total_cost (%) does not cover % impressions at CPI %',
      v_safe_total, p_impressions, v_safe_cpi;
  END IF;

  IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(trim(du.email)) = v_email_lower AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
    RAISE EXCEPTION 'Account is deactivated and cannot submit campaigns';
  END IF;

  SELECT
    COALESCE(mutual_count, 0),
    COALESCE(mutuals, '{}'::TEXT[]),
    lower(COALESCE(ad_account_status, 'active')),
    suspended_until
  INTO v_user_mutual_count, v_user_mutuals, v_acct_status, v_suspended_until
  FROM public.users
  WHERE lower(email) = v_email_lower
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'User profile not found for email %', v_email_lower;
  END IF;

  IF v_acct_status IN ('banned', 'perm_banned', 'temp_blocked', 'suspended', 'deactivated')
     OR (v_suspended_until IS NOT NULL AND v_suspended_until > NOW()) THEN
    RAISE EXCEPTION 'Account is restricted from submitting ad campaigns';
  END IF;

  -- Strictly never inflate `impressions` above paid `p_impressions`:
  -- mutual targets are served within the funded impression budget.
  v_final_impressions := p_impressions;
  IF COALESCE(p_display_mutual_button, FALSE) AND v_user_mutual_count > 0 THEN
    v_final_mutual_targets := v_user_mutuals;
  ELSE
    v_final_mutual_targets := '{}'::TEXT[];
  END IF;

  -- Insert ONLY into 'adds' table (Pending Review Queue) using canonical normalized owner email
  INSERT INTO public.adds (
    id,
    ad_type,
    industry,
    interest,
    lifestyle,
    behavior,
    personality,
    age_range,
    targeting_all,
    impressions,
    campaign_days,
    user_frequency_cap,
    country,
    state,
    province,
    gender,
    employment_status,
    ad_media_type,
    ad_content,
    ad_action_buttons,
    action_phone,
    action_whatsapp,
    action_website,
    action_email,
    cost_per_impression,
    total_cost,
    user_email,
    ad_media,
    display_mutual_button,
    mutual_targets,
    product_price,
    product_name,
    product_cta_type,
    product_cta_link,
    action_ios,
    action_android,
    action_watch_now
  ) VALUES (
    p_id,
    p_ad_type,
    p_industry,
    p_interest,
    p_lifestyle,
    p_behavior,
    p_personality,
    p_age_range,
    p_targeting_all,
    v_final_impressions,
    v_safe_days,
    p_user_frequency_cap,
    p_country,
    p_state,
    p_province,
    p_gender,
    p_employment_status,
    p_ad_media_type,
    p_ad_content,
    p_ad_action_buttons,
    p_action_phone,
    p_action_whatsapp,
    p_action_website,
    p_action_email,
    v_safe_cpi,
    v_safe_total,
    v_email_lower,
    p_ad_media,
    p_display_mutual_button,
    v_final_mutual_targets,
    p_product_price,
    p_product_name,
    p_product_cta_type,
    p_product_cta_link,
    p_action_ios,
    p_action_android,
    p_action_watch_now
  );

  RETURN TRUE;
END;
$function$;

REVOKE ALL ON FUNCTION public.submit_ad_campaign(
  uuid, text, text[], text[], text[], text[], text[], integer[], boolean,
  integer, integer, integer, text, text, text, text, text, text, text, text[],
  text, text, text, text, numeric, numeric, text, text, boolean, numeric, text,
  text, text, text, text, text
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.submit_ad_campaign(
  uuid, text, text[], text[], text[], text[], text[], integer[], boolean,
  integer, integer, integer, text, text, text, text, text, text, text, text[],
  text, text, text, text, numeric, numeric, text, text, boolean, numeric, text,
  text, text, text, text, text
) TO service_role;

-- ----------------------------------------------------------------------------
-- 6. Additional active-tombstone SQL readers (previously missed in Step 6):
--    - cleanup_orphaned_referrals_batch
--    - credit_affiliate_platform_share_atomic
--    - get_ads_reserved_slots
--    - evaluate_withdrawal_security_gate (+ 'temp_banned' restriction parity)
-- ----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.cleanup_orphaned_referrals_batch(p_batch_size INT DEFAULT 5000)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_updated INT := 0;
BEGIN
    WITH target_rows AS (
        SELECT u.id
        FROM public.users u
        INNER JOIN public.deactivated_users du
            ON LOWER(du.email) = LOWER(u.referred_by)
           AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
        WHERE u.referred_by IS NOT NULL
        LIMIT GREATEST(1, LEAST(COALESCE(p_batch_size, 5000), 10000))
    )
    UPDATE public.users u
    SET referred_by = NULL
    FROM target_rows t
    WHERE u.id = t.id;

    GET DIAGNOSTICS v_updated = ROW_COUNT;
    RETURN v_updated;
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_orphaned_referrals_batch(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_orphaned_referrals_batch(INT) TO service_role;

CREATE OR REPLACE FUNCTION public.credit_affiliate_platform_share_atomic(
    p_raw_cpi NUMERIC,
    p_ad_id TEXT DEFAULT NULL,
    p_earner_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_cpi NUMERIC(15,4);
    v_aff_emails TEXT[];
    v_aff_count INT;
    v_per_aff_cut NUMERIC(15,4);
    v_email TEXT;
    v_shard_id INT;
    v_sharded_count INT := 0;
BEGIN
    v_cpi := COALESCE(p_raw_cpi, 0);
    IF v_cpi <= 0 THEN
        RETURN jsonb_build_object(
            'success', true,
            'credited', 0,
            'per_affiliate_cut', 0,
            'credited_direct', 0,
            'credited_sharded', 0
        );
    END IF;

    IF to_regclass('public.affiliate_yield_shards') IS NULL THEN
        RAISE EXCEPTION 'Cannot credit affiliate yield: public.affiliate_yield_shards table is missing.'
            USING ERRCODE = '42P01';
    END IF;

    SELECT ARRAY_AGG(pa.email ORDER BY pa.email)
    INTO v_aff_emails
    FROM public.platform_affiliates pa
    WHERE pa.is_active = TRUE
      AND NOT EXISTS (
          SELECT 1 FROM public.deactivated_users du
          WHERE du.email = pa.email
            AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
      );

    v_aff_count := COALESCE(array_length(v_aff_emails, 1), 0);
    IF v_aff_count = 0 THEN
        RETURN jsonb_build_object(
            'success', true,
            'credited', 0,
            'affiliate_count', 0,
            'per_affiliate_cut', 0,
            'credited_direct', 0,
            'credited_sharded', 0
        );
    END IF;

    -- Mandate: Affiliate pool stays status quo (1.8% of ad CPI, shared evenly across active affiliates)
    v_per_aff_cut := ROUND((v_cpi * 0.018) / v_aff_count, 4);
    IF v_per_aff_cut <= 0 THEN
        RETURN jsonb_build_object(
            'success', true,
            'credited', 0,
            'affiliate_count', v_aff_count,
            'per_affiliate_cut', 0,
            'credited_direct', 0,
            'credited_sharded', 0
        );
    END IF;

    -- Deterministic 64-way shard routing: NEVER locks or updates affiliate rows in public.users
    v_shard_id := (
        (hashtextextended(
            COALESCE(lower(trim(p_earner_email)), '') || ':' || COALESCE(p_ad_id, ''),
            0
        ) & 9223372036854775807) % 64
    )::INT;

    FOREACH v_email IN ARRAY v_aff_emails LOOP
        INSERT INTO public.affiliate_yield_shards (affiliate_email, shard_id, pending_amount, updated_at)
        VALUES (v_email, v_shard_id, v_per_aff_cut, NOW())
        ON CONFLICT (affiliate_email, shard_id)
        DO UPDATE SET
            pending_amount = ROUND(public.affiliate_yield_shards.pending_amount + EXCLUDED.pending_amount, 4),
            updated_at = NOW();
        v_sharded_count := v_sharded_count + 1;
    END LOOP;

    RETURN jsonb_build_object(
        'success', true,
        'affiliate_count', v_aff_count,
        'total_pool_share_pct', 1.8,
        'platform_fee_share_pct', 10,
        'per_affiliate_cut', v_per_aff_cut,
        'credited_direct', 0,
        'credited_sharded', v_sharded_count
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'LOCK_TIMEOUT',
            'credited_direct', 0,
            'credited_sharded', 0
        );
END;
$$;

REVOKE ALL ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_affiliate_platform_share_atomic(NUMERIC, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.get_ads_reserved_slots(
    p_ad_ids UUID[]
)
RETURNS TABLE (
    ad_id UUID,
    reserved_slots INTEGER,
    enrolled_active_count INTEGER,
    effective_user_cap INTEGER,
    broadening_stage INTEGER
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_now TIMESTAMPTZ := clock_timestamp();
BEGIN
    IF p_ad_ids IS NULL OR cardinality(p_ad_ids) = 0 THEN
        RETURN;
    END IF;

    RETURN QUERY
    WITH target_ads AS (
        SELECT
            a.id,
            GREATEST(1, COALESCE(a.user_frequency_cap, 1)) AS base_cap,
            rs.effective_user_cap AS eff_cap,
            GREATEST(COALESCE(a.broadening_stage, 0), rs.broadening_stage::INTEGER) AS eff_stage,
            GREATEST(1, LEAST(90, COALESCE(a.campaign_days, 1))) AS safe_days,
            GREATEST(3600000.0, EXTRACT(EPOCH FROM (rs.effective_end_at - rs.effective_start_at)) * 1000.0) AS duration_ms,
            GREATEST(0.0, EXTRACT(EPOCH FROM (v_now - rs.effective_start_at)) * 1000.0) AS elapsed_ms
        FROM public.addsactive a
        CROSS JOIN LATERAL public.get_campaign_rollover_state(
            a.created_at::TIMESTAMPTZ,
            a.approved_at::TIMESTAMPTZ,
            a.scheduled_start_at::TIMESTAMPTZ,
            a.scheduled_end_at::TIMESTAMPTZ,
            COALESCE(a.campaign_days, 1)::INT,
            COALESCE(a.impressions, 0)::INT,
            COALESCE(a.impression_count, 0)::INT,
            COALESCE(a.cost_per_impression, 0)::NUMERIC,
            COALESCE(a.is_admin_post, FALSE)::BOOLEAN,
            COALESCE(a.user_frequency_cap, 1)::INT,
            v_now
        ) rs
        WHERE a.id = ANY(p_ad_ids)
          AND a.completed_at IS NULL
          AND COALESCE(a.is_paused, FALSE) = FALSE
          AND COALESCE(a.is_admin_post, FALSE) = FALSE
          AND rs.effective_user_cap > 1
    ),
    ad_pacing AS (
        SELECT
            t.id,
            t.eff_cap,
            t.eff_stage,
            GREATEST(1, CEIL(t.base_cap::DOUBLE PRECISION / t.safe_days::DOUBLE PRECISION)::INT) AS base_daily_cap,
            GREATEST(1, CEIL((t.duration_ms - LEAST(t.elapsed_ms, t.duration_ms * 0.95)) / 86400000.0)::INT) AS remaining_days
        FROM target_ads t
    ),
    ad_cutoffs AS (
        SELECT
            p.id,
            p.eff_cap,
            p.eff_stage,
            CASE
                WHEN p.eff_stage >= 2 THEN
                    GREATEST(p.base_daily_cap + 1, CEIL(p.eff_cap::DOUBLE PRECISION / GREATEST(1, p.remaining_days)::DOUBLE PRECISION)::INT)
                WHEN p.eff_stage = 1 THEN
                    GREATEST(p.base_daily_cap, CEIL(p.eff_cap::DOUBLE PRECISION / GREATEST(1, p.remaining_days)::DOUBLE PRECISION)::INT)
                ELSE
                    p.base_daily_cap
            END AS eff_daily_cap
        FROM ad_pacing p
    ),
    ad_thresholds AS (
        SELECT
            c.id,
            c.eff_cap,
            c.eff_stage,
            CASE
                WHEN c.eff_daily_cap > 12 THEN GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, c.eff_daily_cap)))
                ELSE GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, c.eff_daily_cap))))
            END AS eff_spacing_ms
        FROM ad_cutoffs c
    ),
    ad_stale AS (
        SELECT
            th.id,
            th.eff_cap,
            th.eff_stage,
            CASE
                WHEN th.eff_stage >= 2 THEN
                    v_now - make_interval(secs => GREATEST(21600.0, th.eff_spacing_ms / 1000.0))
                WHEN th.eff_stage = 1 THEN
                    v_now - make_interval(secs => GREATEST(86400.0, (th.eff_spacing_ms * 2.0) / 1000.0))
                ELSE NULL
            END AS stale_cutoff_at
        FROM ad_thresholds th
    ),
    ad_with_counter AS (
        SELECT
            s.id,
            s.eff_cap,
            s.eff_stage,
            s.stale_cutoff_at,
            acc.reserved_slots AS cc_reserved_slots,
            acc.enrolled_count AS cc_enrolled_count,
            (
                acc.ad_id IS NOT NULL
                AND acc.effective_cap = s.eff_cap
                AND (
                    s.eff_stage = 0
                    OR (
                        acc.stale_synced_at IS NOT NULL
                        AND acc.stale_synced_at >= v_now - INTERVAL '1 hour'
                    )
                )
            ) AS acc_fresh
        FROM ad_stale s
        LEFT JOIN public.ad_cohort_counters acc ON acc.ad_id = s.id
    )
    SELECT
        awc.id AS ad_id,
        CASE
            WHEN awc.acc_fresh THEN GREATEST(0, awc.cc_reserved_slots)::INTEGER
            ELSE COALESCE(fb.reserved_slots, 0)::INTEGER
        END AS reserved_slots,
        CASE
            WHEN awc.acc_fresh THEN GREATEST(0, awc.cc_enrolled_count)::INTEGER
            ELSE COALESCE(fb.enrolled_active_count, 0)::INTEGER
        END AS enrolled_active_count,
        awc.eff_cap::INTEGER AS effective_user_cap,
        awc.eff_stage::INTEGER AS broadening_stage
    FROM ad_with_counter awc
    LEFT JOIN LATERAL (
        SELECT
            COALESCE(SUM(awc.eff_cap - ai.view_count), 0)::INTEGER AS reserved_slots,
            COUNT(ai.id)::INTEGER AS enrolled_active_count
        FROM public.ad_impressions ai
        WHERE NOT awc.acc_fresh
          AND ai.ad_id = awc.id
          AND ai.view_count > 0
          AND ai.view_count < awc.eff_cap
          AND (awc.stale_cutoff_at IS NULL OR ai.last_viewed_at >= awc.stale_cutoff_at)
          AND NOT EXISTS (
              SELECT 1 FROM public.deactivated_users du
              WHERE du.email = ai.user_email
                AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
          )
    ) fb ON TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.get_ads_reserved_slots(UUID[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_ads_reserved_slots(UUID[]) TO service_role;

CREATE OR REPLACE FUNCTION public.evaluate_withdrawal_security_gate(
    p_user_email TEXT,
    p_reference TEXT,
    p_source TEXT,
    p_mode TEXT,
    p_gross_amount NUMERIC,
    p_net_amount NUMERIC,
    p_bank_code TEXT,
    p_account_last4 TEXT,
    p_is_new_bank BOOLEAN DEFAULT false,
    p_deferred_verify BOOLEAN DEFAULT false,
    p_actor_email TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_ref TEXT := trim(COALESCE(p_reference, ''));
    v_mode TEXT := lower(trim(COALESCE(p_mode, 'inspect')));
    v_gross NUMERIC(14,2) := ROUND(COALESCE(p_gross_amount, 0)::NUMERIC, 2);
    v_net NUMERIC(14,2) := ROUND(COALESCE(p_net_amount, 0)::NUMERIC, 2);

    v_transfers_paused BOOLEAN := FALSE;
    v_withdrawals_paused BOOLEAN := FALSE;
    v_hourly_cap NUMERIC(14,2) := 500000;
    v_daily_cap NUMERIC(14,2) := 2000000;
    v_instant_max NUMERIC(14,2) := 100000;
    v_auto_restore_hours INTEGER := 24;

    v_decision TEXT := 'allow';
    v_code TEXT := 'ALLOW';
    v_risk_score INTEGER := 0;
    v_reasons JSONB := '[]'::jsonb;
    v_ledger_verified BOOLEAN := TRUE;

    v_user_row JSONB;
    v_account_status TEXT;
    v_suspended_until_raw TEXT;
    v_suspended_until TIMESTAMPTZ;
    v_security_hold_raw TEXT;
    v_security_hold_until TIMESTAMPTZ;

    v_deactivated BOOLEAN := FALSE;
    v_retry_ref TEXT;
    v_has_primary_deduct BOOLEAN := FALSE;
    v_has_primary_refund BOOLEAN := FALSE;
    v_has_retry_deduct BOOLEAN := FALSE;
    v_has_retry_refund BOOLEAN := FALSE;

    v_user_hourly_count INTEGER := 0;
    v_user_daily_count INTEGER := 0;
    v_user_daily_sum NUMERIC(14,2) := 0;
    v_global_hourly_sum NUMERIC(14,2) := 0;
    v_global_daily_sum NUMERIC(14,2) := 0;
    v_now TIMESTAMPTZ := now();
    v_one_hour_ago TIMESTAMPTZ := v_now - interval '1 hour';
    v_one_day_ago TIMESTAMPTZ := v_now - interval '24 hours';
BEGIN
    -- Load durable system controls & caps
    SELECT
        COALESCE(transfers_paused, FALSE),
        COALESCE(withdrawals_paused, FALSE),
        COALESCE(withdrawal_hourly_cap_ngn, 500000),
        COALESCE(withdrawal_daily_cap_ngn, 2000000),
        COALESCE(withdrawal_instant_max_ngn, 100000),
        COALESCE(withdrawal_auto_restore_hours, 24)
    INTO
        v_transfers_paused,
        v_withdrawals_paused,
        v_hourly_cap,
        v_daily_cap,
        v_instant_max,
        v_auto_restore_hours
    FROM public.system_controls
    WHERE id = 'primary'
    LIMIT 1;

    -- Basic payload sanity checks
    IF v_email = '' OR position('@' IN v_email) = 0 THEN
        v_decision := 'block';
        v_code := 'INVALID_EMAIL';
        v_risk_score := 100;
        v_reasons := v_reasons || jsonb_build_array('Invalid user email');
    END IF;

    IF v_gross <= 0 OR v_net <= 0 OR v_net > v_gross THEN
        v_decision := 'block';
        v_code := 'INVALID_AMOUNT';
        v_risk_score := 100;
        v_reasons := v_reasons || jsonb_build_array('Invalid withdrawal gross/net amount');
    END IF;

    -- 1. Circuit breaker check
    IF v_decision <> 'block' AND (v_transfers_paused OR v_withdrawals_paused) THEN
        v_decision := 'block';
        v_code := 'CIRCUIT_BREAKER_PAUSED';
        v_risk_score := 100;
        v_reasons := v_reasons || jsonb_build_array(
            CASE
                WHEN v_transfers_paused THEN 'System emergency circuit breaker is active (transfers paused)'
                ELSE 'Withdrawals are currently paused by circuit breaker'
            END
        );
    END IF;

    -- 2. Deactivated tombstone check (ignore rejoined non-permanent-ban AML linkage rows)
    IF v_decision <> 'block' AND to_regclass('public.deactivated_users') IS NOT NULL THEN
        SELECT EXISTS (
            SELECT 1 FROM public.deactivated_users du
            WHERE lower(du.email) = v_email
              AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
        ) INTO v_deactivated;

        IF v_deactivated THEN
            v_decision := 'block';
            v_code := 'ACCOUNT_DEACTIVATED';
            v_risk_score := 100;
            v_reasons := v_reasons || jsonb_build_array('Account has been deactivated');
        END IF;
    END IF;

    -- 3. User status, suspension & 24h security hold checks
    IF v_decision <> 'block' AND to_regclass('public.users') IS NOT NULL THEN
        SELECT to_jsonb(u)
        INTO v_user_row
        FROM public.users u
        WHERE lower(u.email) = v_email
        LIMIT 1;

        IF v_user_row IS NULL THEN
            v_decision := 'block';
            v_code := 'USER_NOT_FOUND';
            v_risk_score := 100;
            v_reasons := v_reasons || jsonb_build_array('User account not found');
        ELSE
            v_account_status := lower(trim(COALESCE(v_user_row->>'ad_account_status', 'active')));
            IF v_account_status IN ('banned', 'perm_banned', 'temp_blocked', 'temp_banned', 'suspended', 'deactivated') THEN
                v_decision := 'block';
                v_code := 'ACCOUNT_RESTRICTED';
                v_risk_score := 100;
                v_reasons := v_reasons || jsonb_build_array('Account status restricted: ' || v_account_status);
            END IF;

            v_suspended_until_raw := NULLIF(trim(COALESCE(v_user_row->>'suspended_until', '')), '');
            IF v_decision <> 'block' AND v_suspended_until_raw IS NOT NULL THEN
                BEGIN
                    v_suspended_until := v_suspended_until_raw::TIMESTAMPTZ;
                    IF v_suspended_until > v_now THEN
                        v_decision := 'block';
                        v_code := 'ACCOUNT_SUSPENDED';
                        v_risk_score := 100;
                        v_reasons := v_reasons || jsonb_build_array('Account is temporarily suspended');
                    END IF;
                EXCEPTION WHEN OTHERS THEN
                    NULL; -- Ignore unparseable timestamp value
                END;
            END IF;

            v_security_hold_raw := NULLIF(trim(COALESCE(v_user_row->>'security_hold_until', '')), '');
            IF v_decision <> 'block' AND v_security_hold_raw IS NOT NULL THEN
                BEGIN
                    v_security_hold_until := v_security_hold_raw::TIMESTAMPTZ;
                    IF v_security_hold_until > v_now THEN
                        v_decision := 'block';
                        v_code := 'SECURITY_HOLD_ACTIVE';
                        v_risk_score := 95;
                        v_reasons := v_reasons || jsonb_build_array('Active 24-hour security hold on account');
                    END IF;
                EXCEPTION WHEN OTHERS THEN
                    NULL; -- Ignore unparseable timestamp value
                END;
            END IF;
        END IF;
    END IF;

    -- 4. Ledger debit integrity verification when pre_debited
    IF v_mode = 'pre_debited' THEN
        IF to_regclass('public.wallet_atomic_ops') IS NULL THEN
            -- Tolerate missing table only if to_regclass is null
            v_ledger_verified := TRUE;
            v_reasons := v_reasons || jsonb_build_array('wallet_atomic_ops table not present; ledger check skipped');
        ELSE
            v_ledger_verified := FALSE;

            SELECT EXISTS (
                SELECT 1
                FROM public.wallet_atomic_ops
                WHERE op_type = 'deduct'
                  AND op_reference = v_ref
                  AND lower(user_email) = v_email
                  AND amount = v_gross
            ) INTO v_has_primary_deduct;

            SELECT EXISTS (
                SELECT 1
                FROM public.wallet_atomic_ops
                WHERE op_type = 'refund'
                  AND op_reference = v_ref
                  AND lower(user_email) = v_email
            ) INTO v_has_primary_refund;

            IF v_has_primary_deduct AND NOT v_has_primary_refund THEN
                v_ledger_verified := TRUE;
            END IF;

            -- Gracefully verify retry_deduct_reference stored in payments.metadata
            IF NOT v_ledger_verified AND to_regclass('public.payments') IS NOT NULL THEN
                SELECT NULLIF(trim(COALESCE(metadata->>'retry_deduct_reference', '')), '')
                INTO v_retry_ref
                FROM public.payments
                WHERE reference = v_ref
                  AND lower(user_email) = v_email
                  AND type = 'withdrawal'
                LIMIT 1;

                IF v_retry_ref IS NOT NULL THEN
                    SELECT EXISTS (
                        SELECT 1
                        FROM public.wallet_atomic_ops
                        WHERE op_type = 'deduct'
                          AND op_reference = v_retry_ref
                          AND lower(user_email) = v_email
                          AND amount = v_gross
                    ) INTO v_has_retry_deduct;

                    SELECT EXISTS (
                        SELECT 1
                        FROM public.wallet_atomic_ops
                        WHERE op_type = 'refund'
                          AND op_reference = v_retry_ref
                          AND lower(user_email) = v_email
                    ) INTO v_has_retry_refund;

                    IF v_has_retry_deduct AND NOT v_has_retry_refund THEN
                        v_ledger_verified := TRUE;
                    END IF;
                END IF;
            END IF;

            IF NOT v_ledger_verified AND v_decision <> 'block' THEN
                v_decision := 'block';
                v_code := 'LEDGER_DEBIT_MISSING';
                v_risk_score := 100;
                v_reasons := v_reasons || jsonb_build_array('Matching wallet_atomic_ops debit entry not found or already refunded');
            END IF;
        END IF;
    END IF;

    -- 5. Durable User & Global Outflow Velocity Metrics
    IF to_regclass('public.payments') IS NOT NULL THEN
        SELECT
            COUNT(*) FILTER (WHERE created_at >= v_one_hour_ago)::INTEGER,
            COUNT(*)::INTEGER,
            COALESCE(SUM(amount), 0)::NUMERIC(14,2)
        INTO
            v_user_hourly_count,
            v_user_daily_count,
            v_user_daily_sum
        FROM public.payments
        WHERE type = 'withdrawal'
          AND lower(user_email) = v_email
          AND created_at >= v_one_day_ago
          AND lower(COALESCE(status, '')) NOT IN ('failed', 'reversed', 'cancelled', 'auto_restored')
          AND COALESCE(reference, '') <> v_ref;

        SELECT
            COALESCE(SUM(amount) FILTER (WHERE created_at >= v_one_hour_ago), 0)::NUMERIC(14,2),
            COALESCE(SUM(amount), 0)::NUMERIC(14,2)
        INTO
            v_global_hourly_sum,
            v_global_daily_sum
        FROM public.payments
        WHERE type = 'withdrawal'
          AND created_at >= v_one_day_ago
          AND lower(COALESCE(status, '')) NOT IN ('failed', 'reversed', 'cancelled', 'auto_restored')
          AND COALESCE(reference, '') <> v_ref;
    END IF;

    -- 6. Risk score & velocity enforcement
    IF p_is_new_bank THEN
        v_risk_score := v_risk_score + 15;
        v_reasons := v_reasons || jsonb_build_array('First withdrawal to this bank account');
    END IF;

    IF p_deferred_verify THEN
        v_risk_score := v_risk_score + 15;
        v_reasons := v_reasons || jsonb_build_array('Bank verification was deferred');
    END IF;

    IF v_user_hourly_count >= 3 THEN
        v_risk_score := v_risk_score + 15;
        v_reasons := v_reasons || jsonb_build_array('Elevated user hourly withdrawal frequency');
    END IF;

    IF v_user_daily_count >= 7 THEN
        v_risk_score := v_risk_score + 15;
        v_reasons := v_reasons || jsonb_build_array('Elevated user daily withdrawal frequency');
    END IF;

    IF v_gross > v_instant_max THEN
        v_risk_score := v_risk_score + 25;
        v_reasons := v_reasons || jsonb_build_array('Amount exceeds instant payout threshold');
    END IF;

    IF v_decision <> 'block' AND v_user_hourly_count >= 5 THEN
        v_decision := 'block';
        v_code := 'USER_HOURLY_VELOCITY';
        v_risk_score := GREATEST(v_risk_score, 90);
        v_reasons := v_reasons || jsonb_build_array('User hourly withdrawal count cap exceeded (max 5/hr)');
    END IF;

    IF v_decision <> 'block' AND v_user_daily_count >= 10 THEN
        v_decision := 'block';
        v_code := 'USER_DAILY_VELOCITY';
        v_risk_score := GREATEST(v_risk_score, 90);
        v_reasons := v_reasons || jsonb_build_array('User daily withdrawal count cap exceeded (max 10/24h)');
    END IF;

    IF v_decision <> 'block' AND (v_user_daily_sum + v_gross) > v_daily_cap THEN
        v_decision := 'block';
        v_code := 'USER_DAILY_CAP';
        v_risk_score := GREATEST(v_risk_score, 90);
        v_reasons := v_reasons || jsonb_build_array('User 24h withdrawal NGN cap exceeded');
    END IF;

    -- 7. Durable Global Outflow Circuit Breaker
    IF v_decision <> 'block' AND (
        (v_global_hourly_sum + v_gross) > v_hourly_cap
        OR (v_global_daily_sum + v_gross) > v_daily_cap
    ) THEN
        v_decision := 'block';
        v_code := 'GLOBAL_OUTFLOW_CAP';
        v_risk_score := 100;
        v_reasons := v_reasons || jsonb_build_array(
            CASE
                WHEN (v_global_hourly_sum + v_gross) > v_hourly_cap
                    THEN 'Global 1h outflow cap tripped'
                ELSE 'Global 24h outflow cap tripped'
            END
        );

        -- NEVER auto-pause in read-only inspect mode
        IF v_mode <> 'inspect' THEN
            UPDATE public.system_controls
            SET
                withdrawals_paused = TRUE,
                updated_by = COALESCE(NULLIF(trim(COALESCE(p_actor_email, '')), ''), 'withdrawal_security_gate'),
                reason = CASE
                    WHEN (v_global_hourly_sum + v_gross) > v_hourly_cap
                        THEN format('Auto-paused: global 1h outflow cap exceeded (sum=%s, incoming=%s, cap=%s)', v_global_hourly_sum, v_gross, v_hourly_cap)
                    ELSE format('Auto-paused: global 24h outflow cap exceeded (sum=%s, incoming=%s, cap=%s)', v_global_daily_sum, v_gross, v_hourly_cap)
                END,
                updated_at = v_now
            WHERE id = 'primary';
        END IF;
    END IF;

    -- 8. Review threshold if not blocked
    IF v_decision = 'allow' AND v_gross > v_instant_max THEN
        v_decision := 'hold_review';
        v_code := 'ABOVE_INSTANT_MAX';
    ELSIF v_decision = 'allow' AND v_risk_score >= 60 THEN
        v_decision := 'hold_review';
        v_code := 'HIGH_RISK_SCORE';
    END IF;

    v_risk_score := LEAST(GREATEST(v_risk_score, 0), 100);

    RETURN jsonb_build_object(
        'decision', v_decision,
        'risk_score', v_risk_score,
        'reasons', v_reasons,
        'code', v_code,
        'ledger_verified', v_ledger_verified,
        'hourly_cap_ngn', v_hourly_cap,
        'daily_cap_ngn', v_daily_cap,
        'instant_max_ngn', v_instant_max,
        'auto_restore_hours', v_auto_restore_hours,
        'global_hourly_sum', v_global_hourly_sum,
        'global_daily_sum', v_global_daily_sum,
        'user_hourly_count', v_user_hourly_count,
        'user_daily_count', v_user_daily_count,
        'user_daily_sum', v_user_daily_sum
    );
END;
$$;

REVOKE ALL ON FUNCTION public.evaluate_withdrawal_security_gate(
    TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.evaluate_withdrawal_security_gate(
    TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT
) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
