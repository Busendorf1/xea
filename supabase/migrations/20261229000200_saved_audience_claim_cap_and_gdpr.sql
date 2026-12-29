-- ==============================================================================
-- Migration: 20261229000200_saved_audience_claim_cap_and_gdpr.sql
-- Purpose:
--   1. Update `public.claim_ad_earning_atomic` so matched saved-audience viewers
--      (verified via `public.advertiser_audience` + `public.paayh_saved_audience_row_matches`,
--      never cold/new viewers and never excluded viewers) can earn up to
--      `LEAST(5000000, GREATEST(effective_cap, user_frequency_cap, savedFrequencyCap))`
--      with matching `daily_user_cap` and `min_spacing_ms`, while keeping
--      `ad_cohort_counters` isolated on `v_cohort_cap` and failing safe when
--      `retarget_spec` is NULL or missing.
--   2. Update `public.deactivate_user_atomic` to run bounded, migration-safe GDPR
--      erasure via `public.delete_advertiser_audience_for_user(uuid, integer)`
--      so `advertiser_audience_stats_shards` decrements stay consistent.
--
-- LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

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
  v_saved_aud_cleaned    BOOLEAN := FALSE;
  v_saved_aud_has_more   BOOLEAN := FALSE;
  v_saved_aud_res        JSONB := NULL;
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
      'saved_audience_cleaned', false,
      'has_more_saved_audience', false,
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

  -- 7b. Bounded GDPR erasure of compact Saved Audience history (decrements stats shards)
  IF to_regclass('public.advertiser_audience') IS NOT NULL
     AND to_regprocedure('public.delete_advertiser_audience_for_user(uuid,integer)') IS NOT NULL THEN
    BEGIN
      v_saved_aud_cleaned := TRUE;
      FOR v_iter IN 1..3 LOOP
        v_saved_aud_res := public.delete_advertiser_audience_for_user(v_user_row.id, 5000);
        v_saved_aud_has_more := COALESCE((v_saved_aud_res->>'hasMore')::boolean, FALSE);
        EXIT WHEN NOT v_saved_aud_has_more;
      END LOOP;
    EXCEPTION
      WHEN undefined_table OR undefined_function OR lock_not_available OR query_canceled THEN
        v_saved_aud_cleaned := FALSE;
        v_saved_aud_has_more := TRUE;
        RAISE WARNING 'deactivate_user_atomic saved audience cleanup deferred for pseudonym % (SQLSTATE %)', v_pseudonym, SQLSTATE;
    END;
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
    'has_more_downlines', v_has_more_downlines,
    'saved_audience_cleaned', v_saved_aud_cleaned,
    'has_more_saved_audience', v_saved_aud_has_more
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
    v_cohort_cap INT := 1;
    v_cohort_min_spacing_ms NUMERIC := 0;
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
    v_ad_owner_user_id UUID := NULL;
    v_ad_retarget_spec JSONB := NULL;
    v_ad_saved_enrolled INT := 0;
    v_retarget_mode TEXT := '';
    v_retarget_adv_text TEXT := '';
    v_retarget_adv_id UUID := NULL;
    v_expected_adv_id UUID := NULL;
    v_claimant_id_pre UUID := NULL;
    v_saved_cap_raw TEXT := '';
    v_saved_freq_cap INT := 1;
    v_target_count_raw TEXT := '';
    v_retarget_target_count INT := NULL;
    v_aud_flags SMALLINT := 0;
    v_aud_cta_mask SMALLINT := 0;
    v_aud_cat_mask SMALLINT := 0;
    v_aud_view_count INT := 0;
    v_aud_last_seen_at TIMESTAMPTZ := NULL;
    v_aud_last_engaged_at TIMESTAMPTZ := NULL;
    v_aud_first_seen_at TIMESTAMPTZ := NULL;
    v_is_saved_match BOOLEAN := FALSE;
    v_retarget_active BOOLEAN := FALSE;
    v_retarget_include_new BOOLEAN := TRUE;
    v_retarget_auto_broaden BOOLEAN := TRUE;
    v_retarget_exclude_mask INT := 0;
    v_aud_row_found BOOLEAN := FALSE;
    v_retarget_grace_ok BOOLEAN := FALSE;
    v_saved_enrolled_now BIGINT := 0;
    v_saved_daily_cap INT := 1;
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
        product_name,
        CASE WHEN (to_jsonb(addsactive)->>'user_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             THEN (to_jsonb(addsactive)->>'user_id')::UUID ELSE NULL END,
        to_jsonb(addsactive)->'retarget_spec',
        CASE WHEN COALESCE(to_jsonb(addsactive)->>'saved_audience_enrolled', '') ~ '^[0-9]{1,9}$'
             THEN (to_jsonb(addsactive)->>'saved_audience_enrolled')::INT ELSE 0 END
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
        v_ad_product_name,
        v_ad_owner_user_id,
        v_ad_retarget_spec,
        v_ad_saved_enrolled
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
                to_jsonb(ca)->>'product_name',
                CASE WHEN (to_jsonb(ca)->>'user_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                     THEN (to_jsonb(ca)->>'user_id')::UUID ELSE NULL END,
                to_jsonb(ca)->'retarget_spec',
                CASE WHEN COALESCE(to_jsonb(ca)->>'saved_audience_enrolled', '') ~ '^[0-9]{1,9}$'
                     THEN (to_jsonb(ca)->>'saved_audience_enrolled')::INT ELSE 0 END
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
                v_ad_product_name,
                v_ad_owner_user_id,
                v_ad_retarget_spec,
                v_ad_saved_enrolled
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
    v_cohort_cap := v_effective_cap;
    v_cohort_min_spacing_ms := v_min_spacing_ms;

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

    -- Saved-audience match check (read-only PK lookup in Phase 1; skipped when retarget_spec is NULL).
    -- Never promotes cold/new viewers and never overrides excluded viewers.
    IF v_ad_retarget_spec IS NOT NULL
       AND jsonb_typeof(v_ad_retarget_spec) = 'object'
       AND to_regclass('public.advertiser_audience') IS NOT NULL
       AND to_regprocedure('public.paayh_saved_audience_row_matches(jsonb,smallint,smallint,smallint,integer,timestamp with time zone,timestamp with time zone,timestamp with time zone,timestamp with time zone)') IS NOT NULL THEN
        v_retarget_mode := lower(trim(COALESCE(v_ad_retarget_spec->>'mode', '')));
        v_retarget_adv_text := lower(trim(COALESCE(v_ad_retarget_spec->>'advertiserId', '')));
        IF v_retarget_mode IN ('all', 'all_plus_new', 'custom')
           AND v_retarget_adv_text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            v_retarget_adv_id := v_retarget_adv_text::UUID;
            v_expected_adv_id := COALESCE(v_ad_owner_user_id, v_owner_user_id);
            v_saved_cap_raw := trim(COALESCE(v_ad_retarget_spec->>'savedFrequencyCap', ''));
            IF v_saved_cap_raw ~ '^[0-9]{1,9}(\.[0-9]+)?$' THEN
                v_saved_freq_cap := LEAST(5000000, GREATEST(1, FLOOR(v_saved_cap_raw::NUMERIC)::INT));
            ELSIF v_saved_cap_raw ~ '^[0-9]+(\.[0-9]+)?$' THEN
                v_saved_freq_cap := 5000000;
            ELSE
                v_saved_freq_cap := 1;
            END IF;

            IF v_retarget_mode = 'custom' THEN
                v_target_count_raw := trim(COALESCE(v_ad_retarget_spec->>'targetCount', ''));
                IF v_target_count_raw ~ '^[0-9]{1,9}(\.[0-9]+)?$' THEN
                    v_retarget_target_count := LEAST(5000000, GREATEST(1, FLOOR(v_target_count_raw::NUMERIC)::INT));
                ELSIF v_target_count_raw ~ '^[0-9]+(\.[0-9]+)?$' THEN
                    v_retarget_target_count := 5000000;
                ELSE
                    v_retarget_target_count := 1;
                END IF;
            END IF;

            SELECT u.id INTO v_claimant_id_pre
            FROM public.users u
            WHERE u.email IS NOT NULL AND u.email <> '' AND lower(u.email) = v_email_lower
            ORDER BY u.created_at ASC
            LIMIT 1;

            IF v_claimant_id_pre IS NOT NULL
               AND v_expected_adv_id IS NOT NULL
               AND v_retarget_adv_id = v_expected_adv_id
               AND v_retarget_adv_id <> v_claimant_id_pre THEN
                v_retarget_active := TRUE;
                v_retarget_include_new := (
                    v_retarget_mode = 'all_plus_new'
                    OR (
                        v_retarget_mode = 'custom'
                        AND lower(trim(COALESCE(v_ad_retarget_spec->>'includeNew', v_ad_retarget_spec->>'include_new', 'false'))) IN ('true', 't', '1')
                    )
                );
                v_retarget_auto_broaden := (
                    lower(trim(COALESCE(v_ad_retarget_spec->>'autoBroaden', v_ad_retarget_spec->>'auto_broaden', 'true'))) <> 'false'
                );
                v_retarget_exclude_mask := GREATEST(0, COALESCE(
                    CASE WHEN trim(COALESCE(v_ad_retarget_spec->>'excludeMask', '')) ~ '^[0-9]+$'
                         THEN (v_ad_retarget_spec->>'excludeMask')::INT ELSE 0 END,
                    0
                )) & 2047;

                SELECT a.flags, a.cta_mask, a.category_mask, a.view_count, a.last_seen_at, a.last_engaged_at, a.first_seen_at
                INTO v_aud_flags, v_aud_cta_mask, v_aud_cat_mask, v_aud_view_count, v_aud_last_seen_at, v_aud_last_engaged_at, v_aud_first_seen_at
                FROM public.advertiser_audience a
                WHERE a.advertiser_id = v_retarget_adv_id
                  AND a.viewer_id = v_claimant_id_pre
                LIMIT 1;
                v_aud_row_found := FOUND;

                IF v_aud_row_found AND public.paayh_saved_audience_row_matches(
                    v_ad_retarget_spec,
                    v_aud_flags,
                    v_aud_cta_mask,
                    v_aud_cat_mask,
                    v_aud_view_count,
                    v_aud_last_seen_at,
                    v_aud_last_engaged_at,
                    v_aud_first_seen_at,
                    v_ad_created_at
                ) THEN
                    v_is_saved_match := TRUE;
                END IF;
            END IF;
        END IF;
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

    -- Enforce custom saved-audience targetCount on fresh enrollment, then apply savedFrequencyCap
    -- strictly to matched saved viewers (never cold/new or excluded viewers) without inflating v_cohort_cap.
    IF v_is_saved_match
       AND v_retarget_mode = 'custom'
       AND v_retarget_target_count IS NOT NULL
       AND COALESCE(v_existing_views, 0) = 0 THEN
        v_saved_enrolled_now := GREATEST(0, COALESCE(v_ad_saved_enrolled, 0))::BIGINT;
        IF to_regclass('public.ad_saved_audience_shards') IS NOT NULL THEN
            SELECT v_saved_enrolled_now + COALESCE(SUM(s.enrolled_delta), 0)::BIGINT
            INTO v_saved_enrolled_now
            FROM public.ad_saved_audience_shards s
            WHERE s.ad_id = p_ad_id;
        END IF;
        IF v_saved_enrolled_now >= v_retarget_target_count THEN
            v_is_saved_match := FALSE;
        END IF;
    END IF;

    -- Enforce autoBroaden=false parity with Web/Edge delivery evaluators:
    -- when a legacy/direct row has autoBroaden=false and includeNew=false, reject non-saved
    -- viewers even at Stage 1/2 broadening (preserving enrolled-viewer grace only).
    IF v_retarget_active
       AND NOT v_is_saved_match
       AND NOT v_retarget_include_new
       AND NOT v_retarget_auto_broaden THEN
        v_retarget_grace_ok := (
            COALESCE(v_existing_views, 0) > 0
            AND v_aud_row_found
            AND v_aud_first_seen_at IS NOT NULL
            AND v_ad_created_at IS NOT NULL
            AND v_aud_first_seen_at < v_ad_created_at
            AND (v_retarget_exclude_mask = 0 OR (COALESCE(v_aud_flags, 0)::INT & v_retarget_exclude_mask) = 0)
            AND COALESCE(v_existing_views, 0) < v_saved_freq_cap
        );
        IF NOT v_retarget_grace_ok THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'RETARGET_ONLY',
                'error', 'This campaign is restricted to saved audience matches.'
            );
        END IF;
        v_is_saved_match := TRUE;
    END IF;

    IF v_is_saved_match THEN
        v_effective_cap := LEAST(5000000, GREATEST(v_effective_cap, GREATEST(1, COALESCE(v_user_freq_cap, 1)), v_saved_freq_cap));
        v_saved_daily_cap := GREATEST(1, CEIL(v_effective_cap::DOUBLE PRECISION / v_safe_days::DOUBLE PRECISION)::INT);
        IF v_saved_daily_cap > v_daily_user_cap OR v_effective_cap > v_cohort_cap THEN
            v_daily_user_cap := GREATEST(v_daily_user_cap, v_saved_daily_cap);
            IF v_effective_cap <= 1 THEN
                v_min_spacing_ms := v_duration_ms * 2.0;
            ELSIF v_daily_user_cap > 12 THEN
                v_min_spacing_ms := GREATEST(300000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap)));
            ELSE
                v_min_spacing_ms := GREATEST(7200000.0, LEAST(86400000.0, FLOOR(86400000.0 / GREATEST(1, v_daily_user_cap))));
            END IF;
        END IF;
    END IF;

    -- Rec #28: O(1) Cohort Lock-In Guard via public.ad_cohort_counters (uses v_cohort_cap so
    -- a matched saved viewer's higher savedFrequencyCap never inflates cold-viewer reservations).
    IF NOT v_skip_progress AND v_is_fresh_enrollment AND v_cohort_cap > 1 THEN
        IF v_broadening_stage >= 2 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(21600.0, v_cohort_min_spacing_ms / 1000.0));
        ELSIF v_broadening_stage = 1 THEN
            v_stale_cutoff := now() - make_interval(secs => GREATEST(86400.0, (v_cohort_min_spacing_ms * 2.0) / 1000.0));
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
                COALESCE(SUM(v_cohort_cap - ai.view_count), 0)::INT,
                v_cohort_cap,
                v_broadening_stage,
                CASE WHEN v_broadening_stage >= 1 THEN now() ELSE NULL END,
                now()
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_cohort_cap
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
        ELSIF v_cc_effective_cap <> v_cohort_cap
              OR v_cc_stage < v_broadening_stage
              OR (v_broadening_stage >= 1 AND (v_cc_stale_synced_at IS NULL OR v_cc_stale_synced_at < now() - INTERVAL '1 hour')) THEN
            SELECT
                COUNT(*)::INT,
                COALESCE(SUM(v_cohort_cap - ai.view_count), 0)::INT
            INTO v_cc_enrolled_count, v_cc_reserved_slots
            FROM public.ad_impressions ai
            WHERE ai.ad_id = p_ad_id
              AND ai.view_count > 0
              AND ai.view_count < v_cohort_cap
              AND (v_stale_cutoff IS NULL OR ai.last_viewed_at >= v_stale_cutoff)
              AND NOT EXISTS (
                  SELECT 1 FROM public.deactivated_users du
                  WHERE du.email = ai.user_email
                    AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))
              );

            UPDATE public.ad_cohort_counters
            SET enrolled_count = v_cc_enrolled_count,
                reserved_slots = v_cc_reserved_slots,
                effective_cap = v_cohort_cap,
                broadening_stage = GREATEST(broadening_stage, v_broadening_stage),
                stale_synced_at = CASE WHEN v_broadening_stage >= 1 THEN now() ELSE stale_synced_at END,
                updated_at = now()
            WHERE ad_id = p_ad_id;
            v_cc_effective_cap := v_cohort_cap;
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

        IF NOT v_is_saved_match
           AND v_unreserved_slots < v_cohort_cap
           AND v_broadening_stage < 2
           AND NOT ((v_impressions_target < v_cohort_cap OR v_reserved_slots = 0) AND v_unreserved_slots > 0) THEN
            RETURN jsonb_build_object(
                'success', false,
                'code', 'SLOTS_RESERVED',
                'error', 'This campaign''s remaining slots are currently reserved for enrolled viewers.',
                'reserved_slots', v_reserved_slots,
                'unreserved_slots', v_unreserved_slots,
                'effective_user_cap', v_cohort_cap,
                'broadening_stage', v_broadening_stage
            );
        END IF;
    ELSIF NOT v_skip_progress AND v_cohort_cap > 1 THEN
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

    -- Rec #28: Atomic O(1) cohort counter maintenance (uses v_cohort_cap for non-saved parity).
    IF NOT v_skip_progress AND v_cohort_cap > 1 AND v_counter_locked THEN
        IF v_is_exhausted THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = 0,
                reserved_slots = 0,
                effective_cap = v_cohort_cap,
                broadening_stage = GREATEST(broadening_stage, v_broadening_stage),
                updated_at = now()
            WHERE ad_id = p_ad_id;
        ELSIF v_is_fresh_enrollment THEN
            UPDATE public.ad_cohort_counters
            SET enrolled_count = enrolled_count + 1,
                reserved_slots = reserved_slots + GREATEST(0, v_cohort_cap - 1),
                updated_at = now()
            WHERE ad_id = p_ad_id
              AND effective_cap = v_cohort_cap;
        ELSIF v_cc_effective_cap = v_cohort_cap AND COALESCE(v_existing_views, 0) < v_cohort_cap THEN
            IF (COALESCE(v_existing_views, 0) + 1) >= v_cohort_cap THEN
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

COMMIT;
