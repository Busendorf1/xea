-- ============================================================================
-- Migration: 20261227110000_fix_deactivate_fks_and_gdpr_step1.sql
-- Purpose (Holistic System Audit — Step 1: P0-1 & P0-8):
--   1. Fix account deletion `23503` FK failures across all 7 live
--      `ON DELETE NO ACTION` foreign keys referencing `public.users(id)`:
--        - `fk_payments_user_id` (`public.payments`)
--        - `fk_ad_bookmarks_user_id` (`public.ad_bookmarks`)
--        - `fk_ad_8h_engagement_windows_user_id` (`public.ad_8h_engagement_windows`)
--        - `fk_ad_cta_clicks_user_id` (`public.ad_cta_clicks`)
--        - `fk_ad_impressions_user_id` (`public.ad_impressions`)
--        - `fk_addsactive_user_id` (`public.addsactive`)
--        - `fk_notifications_user_id` (`public.notifications`)
--      Drops `NOT NULL` (and any unpromoted `chk_<table>_user_id_not_null`)
--      ONLY on the 4 retained/pseudonymized tables (`payments`, `ad_bookmarks`,
--      `ad_8h_engagement_windows`, `ad_cta_clicks`) so `user_id` can be nulled
--      without hitting `23502` after `20261225030000` Phase C.
--      Foreign keys intentionally remain `ON DELETE NO ACTION` (preventing
--      accidental raw `DELETE FROM public.users` from silently orphaning rows
--      without pseudonymizing `user_email`, and avoiding `SHARE ROW EXCLUSIVE`
--      FK drop/re-add locks on `public.users`).
--   2. Update `public.deactivate_user_atomic(p_email, p_pseudonym)` to:
--        - Null `user_id` and match `user_id = v_user_row.id OR lower(trim(user_email)) = v_email`
--          on `payments`, `ad_bookmarks`, `ad_8h_engagement_windows`, and `ad_cta_clicks`
--          (deduplicating repeat-deactivation unique-key collisions before UPDATE).
--        - Delete all rows matching `user_id = v_user_row.id OR lower(trim(user_email)) = v_email`
--          (plus `email` where present) on `addsactive`, `notifications`, and `ad_impressions`.
--        - Include all 7 previously omitted PII tables:
--            * Hard-delete: `user_sessions`, `user_security_events`,
--              `user_monetization_daily`, `language_requests`,
--              `ad_inquiry_outcomes`, `ad_pitch_requests` (buyer & advertiser).
--            * Pseudonymize (+ `user_id = NULL`): `ad_cta_clicks`.
--        - Preserve `ad_bookmark_messages` and `ad_bookmark_latest` pseudonymization
--          on `advertiser_email`.
--        - Preserve all `20261226200000` / MAM #6 hardening: active `admin_roles`
--          protection before & under `FOR UPDATE`, `deactivated_users` pseudonym
--          preservation, `recovery_trash` purge, bounded downline cleanup,
--          `has_more_downlines`, immutable-ledger non-mutation, `pg_temp` pinned
--          `search_path`, function-header timeouts, and `service_role`-only grants.
--
-- Note on self-service balance/withdrawal guards (deferred to Step 6):
--   This migration preserves the 2-arg signature `(TEXT, TEXT)` and existing
--   admin/user deletion contract; `deactivate_user_atomic` does NOT enforce
--   `balance >= 10000` or pending-withdrawal checks or write `forfeited_balances`
--   inside SQL yet (tracked with forfeiture reordering / admin guard in Step 6).
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. Metadata-only: allow NULL `user_id` on retained/pseudonymized tables
--    referenced by `ON DELETE NO ACTION` FKs to `public.users(id)`.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_tbl       TEXT;
  v_reg       REGCLASS;
  v_chk_name  TEXT;
  v_not_null  BOOLEAN;
BEGIN
  FOREACH v_tbl IN ARRAY ARRAY[
    'payments',
    'ad_bookmarks',
    'ad_8h_engagement_windows',
    'ad_cta_clicks'
  ] LOOP
    v_reg := to_regclass('public.' || v_tbl);
    IF v_reg IS NULL THEN
      CONTINUE;
    END IF;

    FOR v_chk_name IN
      SELECT c.conname
        FROM pg_constraint c
       WHERE c.conrelid = v_reg
         AND c.contype = 'c'
         AND pg_get_constraintdef(c.oid) ~* '^CHECK\s*\(\s*\(*\s*user_id\s+IS\s+NOT\s+NULL\s*\)*\s*\)$'
    LOOP
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', v_tbl, v_chk_name);
    END LOOP;

    SELECT a.attnotnull
      INTO v_not_null
      FROM pg_attribute a
     WHERE a.attrelid = v_reg
       AND a.attname = 'user_id'
       AND a.attnum > 0
       AND NOT a.attisdropped;

    IF COALESCE(v_not_null, FALSE) THEN
      EXECUTE format('ALTER TABLE public.%I ALTER COLUMN user_id DROP NOT NULL', v_tbl);
    END IF;
  END LOOP;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Replace `public.deactivate_user_atomic(p_email, p_pseudonym)`
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.deactivate_user_atomic(
  p_email TEXT,
  p_pseudonym TEXT DEFAULT NULL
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

  -- Record tombstone + keyed HMAC pseudonym mapping (RLS-locked, service_role only).
  -- Preserve any existing non-empty pseudonym so retries never break prior linkage.
  INSERT INTO public.deactivated_users (email, pseudonym, deactivated_at, reason)
  VALUES (v_email, v_pseudonym, now(), 'user_deactivated')
  ON CONFLICT (email) DO UPDATE
    SET deactivated_at = now(),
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
      AND NOT EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = t);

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

REVOKE ALL ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
