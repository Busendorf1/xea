-- ============================================================================
-- Migration: 20261225190000_harden_deactivation_immutable_ledger_mam6.sql
-- Purpose (MAM #6 / P1 #2):
--   1. Enforce absolute append-only immutability on `public.wallet_atomic_ops`,
--      `public.ledger_entries`, and `public.ledger_hmac_seals`:
--      - Remove the `paayh.allow_ledger_pseudonymise` GUC UPDATE bypass from
--        `public.prevent_ledger_mutation()`. Mutating `user_email` on
--        `public.ledger_hmac_seals` breaks HMAC-SHA-256 chain seal verification
--        (`verifyWithdrawalLedgerSeal`), and mutating `public.ledger_entries`
--        violates append-only double-entry accounting integrity.
--      - GDPR-compliant alternative (Art. 17(3)(b) legal/financial recordkeeping
--        obligation): immutable financial records and HMAC chain seals are
--        retained intact; pseudonymized mapping is recorded in RLS-locked
--        `public.deactivated_users(email, pseudonym, deactivated_at, reason)`
--        (`service_role` only).
--   2. Harden `public.deactivate_user_atomic(p_email, p_pseudonym)`:
--      - ZERO `UPDATE`/`DELETE` on `public.ledger_entries`,
--        `public.ledger_hmac_seals`, or `public.wallet_atomic_ops` (and zero
--        `paayh.allow_ledger_pseudonymise` toggle).
--      - Do not mutate `public.withdrawal_security_audits` or
--        `public.platform_fee_ledger` (audit/fee records retained intact under
--        legal/financial recordkeeping obligation alongside `deactivated_users`
--        pseudonym mapping; prevents overwriting admin `actor_email`).
--      - Replace unbounded `users.referred_by`, `users.mutuals`, and
--        `referrals` updates/deletes (which time out or hold massive row locks
--        for mega-agents with 100k+ downlines) with bounded, sargable batched
--        cleanup (`remove_agent_followers_batch(v_email, 1000)` + bounded
--        `LIMIT 1000 FOR UPDATE SKIP LOCKED` loops, capped per RPC call) and
--        report `has_more_downlines` when additional async drain batches remain.
--      - Log sanitized diagnostics (`v_pseudonym`, `SQLERRM`, `SQLSTATE`) on
--        unexpected errors instead of silently swallowing them.
--      - Pin `SET search_path = pg_catalog, public, extensions, pg_temp`,
--        `statement_timeout = '30s'`, `lock_timeout = '3s'`, and preserve
--        `service_role`-only EXECUTE privileges.
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ----------------------------------------------------------------------------
-- 1. Nullable pseudonym mapping column on RLS-locked `public.deactivated_users`
--    Maps deactivated accounts to their keyed HMAC-SHA-256 pseudonym for AML /
--    financial recordkeeping & DSAR traceability WITHOUT mutating immutable
--    ledger rows or breaking HMAC chain seals.
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.deactivated_users') IS NOT NULL THEN
    ALTER TABLE public.deactivated_users
      ADD COLUMN IF NOT EXISTS pseudonym TEXT;
  END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Tighten `public.prevent_ledger_mutation()` — zero GUC UPDATE bypasses
--    All UPDATE/DELETE operations on `wallet_atomic_ops`, `ledger_entries`,
--    and `ledger_hmac_seals` are unconditionally prohibited.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.prevent_ledger_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only: % is strictly prohibited for ledger integrity.',
    TG_TABLE_NAME, TG_OP
    USING ERRCODE = '55000';
END;
$$;

REVOKE ALL ON FUNCTION public.prevent_ledger_mutation() FROM PUBLIC, anon, authenticated;

-- ----------------------------------------------------------------------------
-- 3. Harden `public.deactivate_user_atomic(p_email, p_pseudonym)`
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

  -- 4. Collect user's Ad IDs & Highlight IDs
  IF to_regclass('public.addsactive') IS NOT NULL AND to_regclass('public.adds') IS NOT NULL THEN
    SELECT COALESCE(array_agg(id), '{}') INTO v_ad_ids
    FROM (
      SELECT id FROM public.addsactive WHERE lower(trim(user_email)) = v_email
      UNION
      SELECT id FROM public.adds WHERE lower(trim(user_email)) = v_email
    ) ads_union;
  END IF;

  IF to_regclass('public.newsactive') IS NOT NULL AND to_regclass('public.news') IS NOT NULL THEN
    SELECT COALESCE(array_agg(id), '{}') INTO v_highlight_ids
    FROM (
      SELECT id FROM public.newsactive WHERE lower(trim(user_email)) = v_email
      UNION
      SELECT id FROM public.news WHERE lower(trim(user_email)) = v_email
    ) news_union;
  END IF;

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
  FOREACH v_tbl IN ARRAY ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive',
    'notifications', 'ad_impressions', 'read_announcements', 'help_tickets',
    'premium_subscribers', 'user_devices', 'push_subscriptions', 'user_interests'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL
       AND EXISTS (SELECT 1 FROM information_schema.columns
                   WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
      EXECUTE format('DELETE FROM public.%I WHERE lower(trim(user_email)) = $1', v_tbl) USING v_email;
    END IF;
  END LOOP;

  FOREACH v_tbl IN ARRAY ARRAY['ad_reports', 'blocked_advertisers', 'blocked_ads'] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'reporter_email') THEN
        EXECUTE format('DELETE FROM public.%I WHERE lower(trim(reporter_email)) = $1', v_tbl) USING v_email;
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
  IF to_regclass('public.admin_roles') IS NOT NULL THEN
    DELETE FROM public.admin_roles WHERE lower(trim(email)) = v_email;
  END IF;

  -- 7. Pseudonymise mutable operational, consent & engagement records.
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
    'user_consent_logs'
  ] LOOP
    IF to_regclass('public.' || v_tbl) IS NOT NULL THEN
      IF EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = v_tbl AND column_name = 'user_email') THEN
        EXECUTE format('UPDATE public.%I SET user_email = $2 WHERE lower(trim(user_email)) = $1', v_tbl)
          USING v_email, v_pseudonym;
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
      INSERT INTO public.notifications (user_email, title, message, read, created_at)
      SELECT
        target_email,
        'Connection Account Deactivated',
        COALESCE(NULLIF(trim(v_username), ''), 'A connected user') || ' has permanently deleted their account and been removed from your connections.',
        FALSE,
        now()
      FROM unnest(v_notif_targets) AS target_email;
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
