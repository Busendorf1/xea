-- ============================================================================
-- Migration: 20261221020000_permanent_deactivation_hmac_and_biz_hardening.sql
-- Purpose:
--   1. C-13 / BIZ-15 (Permanent Deletion & Keyed HMAC-SHA-256 Erasure):
--      - Add `public.compute_pseudonym_hmac_v1(p_email, p_secret)` using env/
--        GUC `app.pseudonym_hmac_secret` (fallback: CSPRNG per-erasure token,
--        NEVER unsalted `md5(v_email)` and NEVER a hardcoded secret).
--      - Replace `public.deactivate_user_atomic(p_email, p_pseudonym DEFAULT NULL)`:
--          * ALL deactivations (self, 60d dormant, admin) delete permanently.
--          * ZERO `recovery_trash` snapshots for deactivated/deleted users.
--          * Purge any legacy `recovery_trash` rows belonging to the user.
--          * Pseudonymise ALL statutory financial & engagement ledgers:
--              payments, forfeited_balances, agent_commission_logs,
--              ad_bookmarks, ad_bookmark_messages, ad_bookmark_latest,
--              ad_poll_votes, ad_8h_engagement_windows,
--              wallet_atomic_ops, ledger_entries, ledger_hmac_seals,
--              withdrawal_security_audits, platform_fee_ledger,
--              user_consent_logs.
--      - Note on `ledger_hmac_seals`: because `v1` `row_hash` covers `user_email`,
--        pseudonymisation of `user_email` keeps the seal chain immutable and
--        prevents raw PII retention while retaining financial amounts/hashes.
--        Original `user_email` linkage requires the external HMAC secret.
--      - Harden `restore_recovery_trash_item` and `restore_recovery_trash_batch`
--        to permanently reject user deactivation / dormancy restoration and
--        remove ALL un-pseudonymisation restore loops.
--   2. BIZ-03 / BIZ-04 / BIZ-13:
--      - Remove ALL hardcoded personal Gmail/static email exemptions from
--        `reset_inactive_monetized_users`, `forfeit_dormant_user_balances_60_days`,
--        `record_mutual_click_atomic`, and `check_and_update_monetization_status`
--        (use `is_affiliate`, `is_career`, `is_admin`, `role = 'admin'`, and
--        active `public.admin_roles`).
--      - Add pending-withdrawal guard (`queued`, `pending`, `processing`,
--        `hold_review`, `pending_recon`) to `forfeit_dormant_user_balances_60_days`.
--      - Fix dead ATW upgrade notification in `check_and_update_monetization_status`
--        by parsing `v_old_level` from `v_user.atw_tier` BEFORE recomputing `v_new_level`.
--
-- Idempotent & transaction-safe.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Keyed HMAC-SHA-256 AML Pseudonym Helper (Zero MD5, Zero Hardcoded Secret)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.compute_pseudonym_hmac_v1(
  p_email TEXT,
  p_secret TEXT DEFAULT NULL
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_email, '')));
  v_secret TEXT;
BEGIN
  IF v_email = '' THEN
    RETURN NULL;
  END IF;

  v_secret := COALESCE(
    NULLIF(btrim(p_secret), ''),
    NULLIF(btrim(current_setting('app.pseudonym_hmac_secret', true)), '')
  );

  IF v_secret IS NOT NULL AND length(v_secret) >= 16 THEN
    RETURN 'deleted_hmac_' || encode(
      hmac(
        convert_to('paayh:aml-pseudonym:v1:' || v_email, 'UTF8'),
        convert_to(v_secret, 'UTF8'),
        'sha256'
      ),
      'hex'
    );
  END IF;

  -- Secret not configured in current session/DB GUC: emit warning and use a
  -- non-recoverable 256-bit CSPRNG token (consistent within a single erasure).
  RAISE WARNING 'app.pseudonym_hmac_secret is unset or < 16 chars; using ephemeral CSPRNG erasure pseudonym.';
  RETURN 'deleted_anon_' || encode(gen_random_bytes(32), 'hex');
END;
$$;

REVOKE ALL ON FUNCTION public.compute_pseudonym_hmac_v1(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.compute_pseudonym_hmac_v1(TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 2. Permanent Account Deactivation & Deletion (Zero `recovery_trash` Snapshot)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.deactivate_user_atomic(TEXT);
DROP FUNCTION IF EXISTS public.deactivate_user_atomic(TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.deactivate_user_atomic(
  p_email TEXT,
  p_pseudonym TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
AS $$
DECLARE
  v_email            TEXT := lower(trim(COALESCE(p_email, '')));
  v_user_row         public.users%ROWTYPE;
  v_user_found       BOOLEAN := FALSE;
  v_username         TEXT;
  v_ref_code         TEXT;
  v_pseudonym        TEXT;
  v_referrer         TEXT;
  v_referees         TEXT[] := '{}';
  v_mutual_holders   TEXT[] := '{}';
  v_ad_ids           UUID[] := '{}';
  v_highlight_ids    UUID[] := '{}';
  v_notif_targets    TEXT[] := '{}';
  v_notifs_sent      INT := 0;
  v_tbl              TEXT;
  v_pseudo_re CONSTANT TEXT := '^deleted_(hmac|anon)_[0-9a-f]{64}$';
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid email address');
  END IF;

  SET LOCAL lock_timeout = '3s';
  SET LOCAL statement_timeout = '30s';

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

  INSERT INTO public.deactivated_users (email, deactivated_at, reason)
  VALUES (v_email, now(), 'user_deactivated')
  ON CONFLICT (email) DO UPDATE SET deactivated_at = now();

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
      'notice', 'Account tombstone recorded; user record already removed'
    );
  END IF;

  v_username := v_user_row.username;
  v_ref_code := v_user_row.referral_code;

  -- Immediately revoke all active multi-device sessions before row removal
  UPDATE public.users
  SET sessions_revoked_at = clock_timestamp()
  WHERE id = v_user_row.id;

  -- 2. Capture full social/referral graph for peer notification before scrubbing
  IF to_regclass('public.referrals') IS NOT NULL THEN
    SELECT lower(trim(referrer_email)) INTO v_referrer
    FROM public.referrals
    WHERE lower(trim(referee_email)) = v_email
    LIMIT 1;

    SELECT COALESCE(array_agg(DISTINCT lower(trim(referee_email))), '{}')
    INTO v_referees
    FROM public.referrals
    WHERE lower(trim(referrer_email)) = v_email;
  END IF;

  SELECT COALESCE(array_agg(DISTINCT lower(trim(email))), '{}')
  INTO v_mutual_holders
  FROM public.users
  WHERE mutuals IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(mutuals) m WHERE lower(trim(m)) = v_email);

  -- 3. Scrub mutuals & referrals
  UPDATE public.users
  SET
    mutuals = COALESCE(ARRAY(SELECT m FROM unnest(mutuals) m WHERE lower(trim(m)) <> v_email), '{}'),
    mutual_count = COALESCE(array_length(ARRAY(SELECT m FROM unnest(mutuals) m WHERE lower(trim(m)) <> v_email), 1), 0)
  WHERE mutuals IS NOT NULL
    AND EXISTS (SELECT 1 FROM unnest(mutuals) m WHERE lower(trim(m)) = v_email);

  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'referred_by') THEN
    UPDATE public.users SET referred_by = NULL WHERE lower(trim(referred_by)) = v_email;
    IF v_ref_code IS NOT NULL AND trim(v_ref_code) <> '' THEN
      UPDATE public.users SET referred_by = NULL WHERE lower(trim(referred_by)) = lower(trim(v_ref_code));
    END IF;
  END IF;

  IF to_regclass('public.referrals') IS NOT NULL THEN
    DELETE FROM public.referrals WHERE lower(trim(referrer_email)) = v_email;
    DELETE FROM public.referrals WHERE lower(trim(referee_email)) = v_email;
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

  -- 7. Pseudonymise ALL statutory financial, security, consent & engagement records
  FOREACH v_tbl IN ARRAY ARRAY[
    'payments',
    'forfeited_balances',
    'ad_bookmarks',
    'ad_poll_votes',
    'ad_8h_engagement_windows',
    'withdrawal_security_audits',
    'platform_fee_ledger',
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

  -- Narrow one-way pseudonymisation on append-only ledger tables (amounts/refs/hashes immutable)
  SET LOCAL paayh.allow_ledger_pseudonymise = 'on';

  IF to_regclass('public.wallet_atomic_ops') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'wallet_atomic_ops' AND column_name = 'user_email') THEN
    UPDATE public.wallet_atomic_ops
    SET user_email = v_pseudonym
    WHERE lower(trim(user_email)) = v_email;
  END IF;

  IF to_regclass('public.ledger_hmac_seals') IS NOT NULL
     AND EXISTS (SELECT 1 FROM information_schema.columns
                 WHERE table_schema = 'public' AND table_name = 'ledger_hmac_seals' AND column_name = 'user_email') THEN
    UPDATE public.ledger_hmac_seals
    SET user_email = v_pseudonym
    WHERE lower(trim(user_email)) = v_email;
  END IF;

  IF to_regclass('public.ledger_entries') IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'ledger_entries' AND column_name = 'sender_email') THEN
      EXECUTE 'UPDATE public.ledger_entries SET sender_email = $2 WHERE lower(trim(sender_email)) = $1'
        USING v_email, v_pseudonym;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = 'public' AND table_name = 'ledger_entries' AND column_name = 'recipient_email') THEN
      EXECUTE 'UPDATE public.ledger_entries SET recipient_email = $2 WHERE lower(trim(recipient_email)) = $1'
        USING v_email, v_pseudonym;
    END IF;
  END IF;

  SET LOCAL paayh.allow_ledger_pseudonymise = 'off';

  -- 8. Permanently delete the primary user record
  DELETE FROM public.users WHERE id = v_user_row.id;

  -- 9. Batch-insert notifications for remaining peers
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
    'notifications_sent', v_notifs_sent
  );
EXCEPTION
  WHEN lock_not_available THEN
    RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
  WHEN OTHERS THEN
    RETURN jsonb_build_object('success', false, 'code', 'DEACTIVATION_FAILED', 'error', 'Account deactivation could not be completed safely.');
END;
$$;

REVOKE ALL ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.deactivate_user_atomic(TEXT, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Block Un-Pseudonymisation / Deactivated Account Restore in `recovery_trash`
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.restore_recovery_trash_item(
  p_trash_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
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

  -- Permanent erasure policy: deactivated/deleted users & dormancy forfeitures CANNOT be restored
  IF v_item.action_type IN (
    'account_deactivation',
    'account_deactivation_asset',
    'cron_dormancy_forfeiture'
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
     AND EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(trim(du.email)) = v_email) THEN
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

CREATE OR REPLACE FUNCTION public.restore_recovery_trash_batch(
  p_batch_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  r RECORD;
  v_res JSONB;
  v_restored_count INT := 0;
  v_failed_count INT := 0;
  v_storage JSONB := '[]'::jsonb;
  v_emails TEXT[] := '{}';
  v_tables TEXT[] := '{}';
  v_ad_ids TEXT[] := '{}';
BEGIN
  SET LOCAL statement_timeout = '15000ms';
  SET LOCAL lock_timeout = '3000ms';

  FOR r IN
    SELECT id, source_table, source_id, user_email
    FROM public.recovery_trash
    WHERE batch_id = p_batch_id
      AND restored_at IS NULL
      AND action_type NOT IN ('account_deactivation', 'account_deactivation_asset', 'cron_dormancy_forfeiture')
      AND NOT (source_table = 'users' AND restore_mode <> 'update_fields')
    ORDER BY deleted_at ASC, id ASC
    LIMIT 500
  LOOP
    v_res := public.restore_recovery_trash_item(r.id, p_admin_email);
    IF COALESCE((v_res->>'success')::boolean, false) THEN
      v_restored_count := v_restored_count + 1;
      IF jsonb_typeof(v_res->'storageObjects') = 'array' THEN
        v_storage := v_storage || (v_res->'storageObjects');
      END IF;
      IF COALESCE(v_res->>'userEmail', '') <> '' THEN
        v_emails := array_append(v_emails, v_res->>'userEmail');
      END IF;
      IF COALESCE(r.source_table, '') <> '' THEN
        v_tables := array_append(v_tables, r.source_table);
      END IF;
      IF r.source_table IN ('adds', 'addsactive', 'completed_ads', 'addscompleted') AND COALESCE(r.source_id, '') <> '' THEN
        v_ad_ids := array_append(v_ad_ids, r.source_id);
      END IF;
    ELSE
      v_failed_count := v_failed_count + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'success', v_restored_count > 0,
    'batchId', p_batch_id,
    'restoredCount', v_restored_count,
    'failedCount', v_failed_count,
    'storageObjects', v_storage,
    'userEmails', to_jsonb(ARRAY(SELECT DISTINCT x FROM unnest(v_emails) AS x)),
    'sourceTables', to_jsonb(ARRAY(SELECT DISTINCT x FROM unnest(v_tables) AS x)),
    'adIds', to_jsonb(ARRAY(SELECT DISTINCT x FROM unnest(v_ad_ids) AS x))
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_recovery_trash_batch(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_recovery_trash_batch(UUID, TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. BIZ-03 / BIZ-13: `reset_inactive_monetized_users()` (Zero Hardcoded Emails)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reset_inactive_monetized_users()
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
SET statement_timeout = '10s'
SET lock_timeout = '3s'
AS $$
DECLARE
  v_count INT := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  WITH stale AS (
    SELECT u.id, u.email, u.monetized, u.monetized_at, u.monetization_clicks, u.atw_tier, u.attention_worth_score, u.last_active_at
    FROM public.users u
    WHERE u.last_active_at < (now() - INTERVAL '30 days')
      AND (COALESCE(u.monetized::text, 'false') IN ('true', 'yes', '1', 't') OR COALESCE(u.monetization_clicks, 0) > 0)
      AND COALESCE(u.is_affiliate, false) = false
      AND COALESCE(u.is_career, false) = false
      AND COALESCE((to_jsonb(u)->>'is_admin')::boolean, false) = false
      AND lower(COALESCE(to_jsonb(u)->>'role', '')) <> 'admin'
      AND NOT EXISTS (
        SELECT 1 FROM public.admin_roles ar
        WHERE lower(ar.email) = lower(trim(u.email)) AND ar.is_active = TRUE
      )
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
      '30-day monetization reset',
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

REVOKE ALL ON FUNCTION public.reset_inactive_monetized_users() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reset_inactive_monetized_users() TO service_role;

-- ----------------------------------------------------------------------------
-- 5. BIZ-03 / BIZ-13: `forfeit_dormant_user_balances_60_days()`
--    - Zero hardcoded personal Gmail exemptions (uses DB flags + `admin_roles`)
--    - Skips accounts with pending withdrawals (`queued`, `pending`, `processing`,
--      `hold_review`, `pending_recon`)
--    - Permanent deletion: NO `recovery_trash` snapshot!
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.forfeit_dormant_user_balances_60_days()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, extensions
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
  r RECORD;
BEGIN
  FOR r IN
    SELECT u.id, lower(trim(u.email)) AS email, COALESCE(u.balance, 0.00) AS balance
    FROM public.users u
    WHERE COALESCE(u.ad_account_status, 'active') <> 'deactivated'
      AND COALESCE(u.is_affiliate, FALSE) = FALSE
      AND COALESCE(u.is_career, FALSE) = FALSE
      AND COALESCE((to_jsonb(u)->>'is_admin')::boolean, FALSE) = FALSE
      AND lower(COALESCE(to_jsonb(u)->>'role', '')) <> 'admin'
      AND NOT EXISTS (
        SELECT 1 FROM public.admin_roles ar
        WHERE lower(ar.email) = lower(trim(u.email)) AND ar.is_active = TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.payments p
        WHERE lower(p.user_email) = lower(trim(u.email))
          AND p.type = 'withdrawal'
          AND p.status IN ('queued', 'pending', 'processing', 'hold_review', 'pending_recon')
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
      IF r.balance > 0 THEN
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
          r.balance,
          'NGN',
          '60-day dormant inactivity forfeiture',
          'PENDING',
          NOW()
        );

        v_forfeited_count := v_forfeited_count + 1;
        v_total_forfeited := v_total_forfeited + r.balance;
      END IF;

      v_deactivated_count := v_deactivated_count + 1;
    END IF;
  END LOOP;

  SELECT EXISTS (
    SELECT 1 FROM public.users u
    WHERE COALESCE(u.ad_account_status, 'active') <> 'deactivated'
      AND COALESCE(u.is_affiliate, FALSE) = FALSE
      AND COALESCE(u.is_career, FALSE) = FALSE
      AND COALESCE((to_jsonb(u)->>'is_admin')::boolean, FALSE) = FALSE
      AND lower(COALESCE(to_jsonb(u)->>'role', '')) <> 'admin'
      AND NOT EXISTS (
        SELECT 1 FROM public.admin_roles ar
        WHERE lower(ar.email) = lower(trim(u.email)) AND ar.is_active = TRUE
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.payments p
        WHERE lower(p.user_email) = lower(trim(u.email))
          AND p.type = 'withdrawal'
          AND p.status IN ('queued', 'pending', 'processing', 'hold_review', 'pending_recon')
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

-- ----------------------------------------------------------------------------
-- 6. BIZ-03: `record_mutual_click_atomic()` (Zero Hardcoded Emails + Timeouts)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.record_mutual_click_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_skip_ad_impression BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_email_lower TEXT := lower(trim(COALESCE(p_user_email, '')));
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
    v_next_imp INT := 0;
    v_next_mut_adds INT := 0;
    v_already_mutual BOOLEAN := FALSE;
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF v_email_lower = '' THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'INVALID_USER',
            'error', 'Invalid user identity.'
        );
    END IF;

    IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE du.email = v_email_lower) THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'ACCOUNT_DEACTIVATED',
            'error', 'Account is deactivated.'
        );
    END IF;

    SELECT
        lower(trim(COALESCE(user_email, ''))),
        COALESCE(is_paused, FALSE),
        (completed_at IS NOT NULL)
    INTO
        v_publisher_email,
        v_ad_paused,
        v_ad_completed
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
            COALESCE((to_jsonb(u)->>'is_admin')::boolean, FALSE)
            OR lower(COALESCE(to_jsonb(u)->>'role', '')) = 'admin'
            OR EXISTS (
                SELECT 1 FROM public.admin_roles ar
                WHERE lower(ar.email) = v_email_lower AND ar.is_active = TRUE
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

    IF v_publisher_email <> '' AND NOT v_already_mutual AND v_mutual_count >= 50 THEN
        RETURN jsonb_build_object(
            'success', false,
            'code', 'MUTUAL_LIMIT_REACHED',
            'error', 'Mutual limit reached (50 max).',
            'balance', v_balance,
            'clicks', v_prev_clicks
        );
    END IF;

    IF v_publisher_email <> '' AND NOT v_already_mutual AND COALESCE(array_length(v_mutuals, 1), 0) < 50 THEN
        v_mutuals := array_append(v_mutuals, v_publisher_email);
    END IF;

    v_mutual_count := LEAST(50, GREATEST(v_mutual_count, COALESCE(array_length(v_mutuals, 1), 0)));
    v_next_clicks := v_prev_clicks + 1;
    v_is_exempt := (v_is_affiliate OR v_is_career OR v_is_db_admin);

    v_prev_monetized := (
        NOT v_has_cancelled
        AND (
            v_is_exempt
            OR v_monetized_val IN ('true', 'yes', '1', 't')
        )
    );
    v_next_monetized := (
        NOT v_has_cancelled
        AND (
            v_prev_monetized
            OR v_next_clicks >= 500
        )
    );

    v_next_level := public.compute_atw_level(v_next_clicks, v_attention_score, v_prev_tier);
    v_next_tier := CASE WHEN v_is_exempt THEN 'Unlimited' ELSE 'ATW' || v_next_level::TEXT END;

    UPDATE public.users
    SET
        mutuals = v_mutuals,
        mutual_count = v_mutual_count,
        monetization_clicks = v_next_clicks,
        atw_tier = v_next_tier,
        monetized = CASE WHEN v_next_monetized THEN 'true' ELSE monetized END,
        monetized_at = CASE
            WHEN v_next_monetized AND NOT v_prev_monetized THEN COALESCE(monetized_at, now())
            ELSE monetized_at
        END,
        last_active_at = now()
    WHERE id = v_user_id;

    UPDATE public.addsactive
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        impression_count = CASE
            WHEN COALESCE(p_skip_ad_impression, FALSE) THEN COALESCE(impression_count, 0)
            ELSE COALESCE(impression_count, 0) + 1
        END
    WHERE id = p_ad_id
    RETURNING COALESCE(impression_count, 0), COALESCE(mutual_adds_count, 0)
    INTO v_next_imp, v_next_mut_adds;

    UPDATE public.adds
    SET
        mutual_adds_count = COALESCE(mutual_adds_count, 0) + 1,
        impression_count = CASE
            WHEN COALESCE(p_skip_ad_impression, FALSE) THEN COALESCE(impression_count, 0)
            ELSE COALESCE(impression_count, 0) + 1
        END
    WHERE id = p_ad_id;

    RETURN jsonb_build_object(
        'success', true,
        'code', 'MUTUAL_RECORDED',
        'balance', v_balance,
        'prev_clicks', v_prev_clicks,
        'clicks', v_next_clicks,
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
        'mutual_adds_count', v_next_mut_adds
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object('success', false, 'code', 'LOCK_TIMEOUT', 'error', 'Account busy, please retry.');
END;
$$;

REVOKE ALL ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_mutual_click_atomic(UUID, TEXT, BOOLEAN) TO service_role;

-- ----------------------------------------------------------------------------
-- 7. BIZ-03 / BIZ-04: `check_and_update_monetization_status()`
--    - Zero hardcoded personal/static emails
--    - Parses `v_old_level` from stored `v_user.atw_tier` BEFORE computing
--      `v_new_level` so ATW upgrade notifications actually fire!
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.check_and_update_monetization_status(user_email_param TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(user_email_param, '')));
    v_user RECORD;
    v_days_inactive NUMERIC := 0;
    v_is_exempt BOOLEAN := FALSE;
    v_was_monetized BOOLEAN := FALSE;
    v_should_monetize BOOLEAN := FALSE;
    v_old_level INT := 1;
    v_new_level INT := 1;
    v_next_tier TEXT := 'ATW1';
BEGIN
    SET LOCAL lock_timeout = '3s';
    SET LOCAL statement_timeout = '10s';

    IF v_email = '' THEN
        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', false,
            'clicks', 0,
            'days_inactive', 0,
            'was_reset', false
        );
    END IF;

    SELECT u.id, u.email, COALESCE(u.monetization_clicks, 0) AS clicks,
           lower(COALESCE(u.monetized::text, 'false')) AS monetized_str,
           COALESCE(u.has_cancelled_monetization, false) AS has_cancelled,
           COALESCE(u.attention_worth_score, 0.1000) AS score,
           COALESCE(u.atw_tier, 'ATW1') AS atw_tier,
           u.last_active_at,
           COALESCE(u.is_affiliate, false) AS is_affiliate,
           COALESCE(u.is_career, false) AS is_career,
           (
               COALESCE((to_jsonb(u)->>'is_admin')::boolean, false)
               OR lower(COALESCE(to_jsonb(u)->>'role', '')) = 'admin'
               OR EXISTS (
                   SELECT 1 FROM public.admin_roles ar
                   WHERE lower(ar.email) = v_email AND ar.is_active = TRUE
               )
           ) AS is_db_admin
    INTO v_user
    FROM public.users u
    WHERE u.email = v_email
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', false,
            'clicks', 0,
            'days_inactive', 0,
            'was_reset', false
        );
    END IF;

    IF v_user.is_affiliate THEN
        PERFORM public.flush_affiliate_yield_shards_atomic(v_email);
    END IF;

    v_is_exempt := (v_user.is_affiliate OR v_user.is_career OR v_user.is_db_admin);

    IF v_is_exempt THEN
        IF v_user.monetized_str NOT IN ('true', 'yes', '1', 't') OR COALESCE(v_user.atw_tier, '') <> 'Unlimited' THEN
            UPDATE public.users SET monetized = 'true', atw_tier = 'Unlimited' WHERE id = v_user.id;
        END IF;
        RETURN jsonb_build_object(
            'is_monetized', true,
            'has_cancelled', false,
            'clicks', v_user.clicks,
            'days_inactive', 0,
            'was_reset', false
        );
    END IF;

    IF v_user.last_active_at IS NOT NULL THEN
        v_days_inactive := FLOOR(EXTRACT(EPOCH FROM (now() - v_user.last_active_at)) / 86400);
    END IF;

    IF v_days_inactive >= 30 AND (v_user.monetized_str IN ('true', 'yes', '1', 't') OR v_user.clicks > 0) THEN
        UPDATE public.users
        SET monetized = CASE WHEN v_user.monetized_str = 'no' THEN 'no' ELSE 'false' END,
            monetized_at = NULL,
            monetization_clicks = 0,
            atw_tier = 'ATW1',
            attention_worth_score = 0.1000,
            last_active_at = now()
        WHERE id = v_user.id;

        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', v_user.has_cancelled,
            'clicks', 0,
            'days_inactive', 0,
            'was_reset', true
        );
    END IF;

    IF v_user.has_cancelled THEN
        IF v_user.monetized_str IN ('true', 'yes', '1', 't') THEN
            UPDATE public.users SET monetized = 'false' WHERE id = v_user.id;
        END IF;
        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', true,
            'clicks', v_user.clicks,
            'days_inactive', v_days_inactive,
            'was_reset', false
        );
    END IF;

    IF v_user.monetized_str = 'no' THEN
        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', false,
            'clicks', v_user.clicks,
            'days_inactive', v_days_inactive,
            'was_reset', false
        );
    END IF;

    v_was_monetized := (v_user.monetized_str IN ('true', 'yes', '1', 't'));
    v_should_monetize := (v_was_monetized OR v_user.clicks >= 500);

    -- Parse prior persisted ATW tier BEFORE recomputing `v_new_level` (fixes dead upgrade notification)
    v_old_level := LEAST(
        14,
        GREATEST(
            1,
            COALESCE(NULLIF(substring(upper(trim(COALESCE(v_user.atw_tier, 'ATW1'))) FROM '^ATW([0-9]+)$'), '')::INT, 1)
        )
    );
    v_new_level := public.compute_atw_level(v_user.clicks, v_user.score, v_user.atw_tier);
    v_next_tier := 'ATW' || v_new_level::TEXT;

    IF (v_should_monetize AND NOT v_was_monetized) OR v_next_tier <> v_user.atw_tier THEN
        UPDATE public.users
        SET monetized = CASE WHEN v_should_monetize THEN 'true' ELSE 'false' END,
            monetized_at = CASE WHEN v_should_monetize THEN COALESCE(monetized_at, now()) ELSE monetized_at END,
            atw_tier = v_next_tier
        WHERE id = v_user.id;
    END IF;

    IF v_should_monetize AND NOT v_was_monetized AND v_user.clicks >= 500 AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message, read)
        SELECT
            v_email,
            'Monetization Unlocked! Welcome to ATW1',
            'Congratulations! You have reached 500 clicks and unlocked monetization (ATW1, ₦30,000 balance cap). Start earning on ads now, and remember to withdraw promptly.',
            FALSE
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email
              AND n.title = 'Monetization Unlocked! Welcome to ATW1'
              AND n.created_at >= now() - INTERVAL '7 days'
        );
    END IF;

    IF v_new_level >= 2 AND v_new_level > v_old_level AND to_regclass('public.notifications') IS NOT NULL THEN
        INSERT INTO public.notifications (user_email, title, message, read)
        SELECT
            v_email,
            'ATW Level Upgraded to ' || v_next_tier,
            'Congratulations! Your ATW level has increased to ' || v_next_tier ||
            ', raising your new balance cap to ₦' || trim(to_char(v_new_level * 30000, '999,999,990')) ||
            '. Please withdraw your earnings promptly so you don''t hit your limit.',
            FALSE
        WHERE NOT EXISTS (
            SELECT 1 FROM public.notifications n
            WHERE n.user_email = v_email
              AND n.title = 'ATW Level Upgraded to ' || v_next_tier
              AND n.created_at >= now() - INTERVAL '180 days'
        );
    END IF;

    RETURN jsonb_build_object(
        'is_monetized', v_should_monetize,
        'has_cancelled', false,
        'clicks', v_user.clicks,
        'atw_tier', v_next_tier,
        'days_inactive', v_days_inactive,
        'was_reset', false
    );
EXCEPTION
    WHEN lock_not_available THEN
        RETURN jsonb_build_object(
            'is_monetized', false,
            'has_cancelled', false,
            'clicks', 0,
            'days_inactive', 0,
            'was_reset', false,
            'code', 'LOCK_TIMEOUT'
        );
END;
$$;

REVOKE ALL ON FUNCTION public.check_and_update_monetization_status(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_update_monetization_status(TEXT) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
