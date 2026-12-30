-- ==============================================================================
-- Migration: 20261229150000_ad_credits_scale_and_guards.sql
-- Purpose:
--   High-scale correctness & zero-burst upgrades layered on top of 20261229120000:
--     1. Preserve users.prev_last_active_at via in-tuple BEFORE UPDATE trigger
--        (zero extra I/O, zero extra locks, zero extra roundtrips) so
--        returning_inactive ad-credit cohorts work even after login/heartbeat
--        advances users.last_active_at to NOW().
--     2. Hard-bounded 32-way pre-partitioned shard slot budgets (slot_quota +
--        consumed_total) for >2000-attention ad-credit campaigns, with a single
--        non-blocking SKIP LOCKED steal CTE for hash skew. Mathematically guarantees
--        SUM(granted +1 monetization_clicks) <= impressions under extreme bursts
--        with zero hot single-row locks on addsactive.
--     3. Reset notification: reset_all_ad_credits_atomic writes 1 O(1)
--        global_announcements row informing users that unused promotional ad
--        credits from the previous cycle were reset (already-published credit
--        ads continue to completion) — zero 500M-row notification fan-out.
--
--   LOCAL MIGRATION FILE ONLY — apply manually after staging verification.
-- ==============================================================================

BEGIN;

-- 1. Metadata-only instant column additions (PG 11+, zero table rewrite)
ALTER TABLE IF EXISTS public.users
  ADD COLUMN IF NOT EXISTS prev_last_active_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS prev_last_active_captured_at TIMESTAMPTZ NULL;

ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS credit_shards_initialized BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE IF EXISTS public.ad_credit_impression_shards
  ADD COLUMN IF NOT EXISTS slot_quota INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS consumed_total INTEGER NOT NULL DEFAULT 0;

-- 2. In-tuple trigger preserving previous inactivity timestamp without extra locks or RTTs
CREATE OR REPLACE FUNCTION public._preserve_prev_last_active_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF OLD.last_active_at IS NOT NULL
     AND NEW.last_active_at IS NOT NULL
     AND (NEW.last_active_at - OLD.last_active_at) >= INTERVAL '24 hours'
     AND (
       OLD.prev_last_active_at IS NULL
       OR OLD.prev_last_active_captured_at IS NULL
       OR (NEW.last_active_at - OLD.prev_last_active_captured_at) > INTERVAL '7 days'
       OR (NEW.last_active_at - OLD.last_active_at) >= (OLD.prev_last_active_captured_at - OLD.prev_last_active_at)
     )
  THEN
    NEW.prev_last_active_at := OLD.last_active_at;
    NEW.prev_last_active_captured_at := NEW.last_active_at;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_preserve_prev_last_active_at ON public.users;
CREATE TRIGGER trg_preserve_prev_last_active_at
  BEFORE UPDATE OF last_active_at ON public.users
  FOR EACH ROW
  WHEN (OLD.last_active_at IS DISTINCT FROM NEW.last_active_at)
  EXECUTE FUNCTION public._preserve_prev_last_active_at();

-- 3. O(1) Global Reset with single-row broadcast notification (zero 500M-row fan-out)
CREATE OR REPLACE FUNCTION public.reset_all_ad_credits_atomic(
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_ann_ids TEXT[];
  v_reset_ann_id TEXT := NULL;
BEGIN
  UPDATE public.ad_credit_settings
  SET
    global_reset_epoch = global_reset_epoch + 1,
    global_reset_at = NOW(),
    updated_by = LOWER(TRIM(COALESCE(p_admin_email, 'admin'))),
    updated_at = NOW()
  WHERE id = 1
  RETURNING * INTO v_cfg;

  WITH deactivated AS (
    UPDATE public.ad_credit_programs
    SET is_active = FALSE
    WHERE is_active = TRUE AND reset_epoch < v_cfg.global_reset_epoch
    RETURNING announcement_id
  )
  SELECT COALESCE(array_agg(announcement_id::TEXT), ARRAY[]::TEXT[])
  INTO v_ann_ids
  FROM deactivated
  WHERE announcement_id IS NOT NULL;

  IF to_regclass('public.global_announcements') IS NOT NULL THEN
    IF COALESCE(array_length(v_ann_ids, 1), 0) > 0 THEN
      DELETE FROM public.global_announcements WHERE id::TEXT = ANY(v_ann_ids);
    END IF;
    DELETE FROM public.global_announcements
    WHERE title = 'Ad Credits Reset' AND target = 'all';

    INSERT INTO public.global_announcements (title, message, target)
    VALUES (
      'Ad Credits Reset',
      'Unused promotional ad credits from the previous cycle have been reset by an administrator. Any ad-credit campaign already published continues delivering to completion.',
      'all'
    )
    RETURNING id::TEXT INTO v_reset_ann_id;
  END IF;

  RETURN jsonb_build_object(
    'success', TRUE,
    'global_reset_epoch', v_cfg.global_reset_epoch,
    'global_reset_at', v_cfg.global_reset_at,
    'cleared_announcements', COALESCE(array_length(v_ann_ids, 1), 0),
    'reset_announcement_id', v_reset_ann_id
  );
END;
$$;

-- 4. Active user credit lookup reading preserved prev_last_active_at for returning_inactive
CREATE OR REPLACE FUNCTION public.get_active_user_ad_credit_atomic(
  p_user_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_user_email, '')));
  v_cfg public.ad_credit_settings%ROWTYPE;
  v_credit public.user_ad_credits%ROWTYPE;
  v_user RECORD;
  v_prog public.ad_credit_programs%ROWTYPE;
  v_eligible BOOLEAN;
  v_days INTEGER;
  v_cat TEXT;
  v_min_spend NUMERIC;
  v_min_refs INTEGER;
  v_country TEXT;
  v_state TEXT;
  v_paid_count INTEGER;
  v_total_ads INTEGER;
  v_paid_spend NUMERIC;
  v_last_paid_at TIMESTAMPTZ;
  v_has_cat BOOLEAN;
  v_is_mon BOOLEAN;
  v_has_eng BOOLEAN;
  v_notif JSONB;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('credit', NULL, 'resetEpoch', 0);
  END IF;

  SELECT * INTO v_cfg FROM public.ad_credit_settings WHERE id = 1;

  -- Fast path: existing available credit from current reset epoch and unexpired
  SELECT * INTO v_credit
  FROM public.user_ad_credits
  WHERE user_email = v_email
    AND status = 'available'
    AND reset_epoch >= COALESCE(v_cfg.global_reset_epoch, 0)
    AND (expires_at IS NULL OR expires_at > NOW())
  ORDER BY created_at DESC
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object('credit', to_jsonb(v_credit), 'resetEpoch', COALESCE(v_cfg.global_reset_epoch, 0));
  END IF;

  SELECT
    id, email, monetized, monetization_clicks, created_at,
    last_active_at, prev_last_active_at, prev_last_active_captured_at,
    has_updated_profile, country, state, is_affiliate, is_agent,
    agent_invites_count, referral_code
  INTO v_user
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('credit', NULL, 'resetEpoch', COALESCE(v_cfg.global_reset_epoch, 0));
  END IF;

  v_is_mon := public._ad_credit_is_monetized(v_user.monetized::TEXT, v_user.monetization_clicks);

  FOR v_prog IN
    SELECT p.*
    FROM public.ad_credit_programs p
    WHERE p.is_active = TRUE
      AND p.reset_epoch = COALESCE(v_cfg.global_reset_epoch, 0)
      AND (p.expires_at IS NULL OR p.expires_at > NOW())
      AND v_user.created_at <= p.created_at + INTERVAL '1 minute'
      AND (p.target_type <> 'monetized_users' OR v_is_mon = TRUE)
      AND (p.target_type <> 'unmonetized_users' OR v_is_mon = FALSE)
      AND (
        p.target_type <> 'geo_cohort'
        OR (
          LOWER(TRIM(COALESCE(p.filter_params->>'country', ''))) = LOWER(TRIM(COALESCE(v_user.country, '')))
          AND (
            COALESCE(NULLIF(TRIM(COALESCE(p.filter_params->>'state', '')), ''), '') = ''
            OR LOWER(TRIM(COALESCE(p.filter_params->>'state', ''))) = LOWER(TRIM(COALESCE(v_user.state, '')))
          )
        )
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.user_ad_credits c
        WHERE c.user_email = v_email AND c.program_id = p.id
      )
    ORDER BY p.created_at DESC
    LIMIT 50
  LOOP
    v_eligible := FALSE;
    v_days := GREATEST(1, LEAST(3650, COALESCE((v_prog.filter_params->>'daysWindow')::INTEGER, 30)));
    v_cat := LOWER(TRIM(COALESCE(v_prog.filter_params->>'adCategory', '')));
    v_min_spend := GREATEST(0, COALESCE((v_prog.filter_params->>'minSpendNgn')::NUMERIC, 10000));
    v_min_refs := GREATEST(1, COALESCE((v_prog.filter_params->>'minReferrals')::INTEGER, 1));
    v_country := LOWER(TRIM(COALESCE(v_prog.filter_params->>'country', '')));
    v_state := LOWER(TRIM(COALESCE(v_prog.filter_params->>'state', '')));

    CASE v_prog.target_type
      WHEN 'all_users' THEN
        v_eligible := TRUE;
      WHEN 'monetized_users' THEN
        v_eligible := v_is_mon;
      WHEN 'unmonetized_users' THEN
        v_eligible := NOT v_is_mon;
      WHEN 'frequent_advertisers' THEN
        SELECT COUNT(*)::INTEGER INTO v_paid_count FROM (
          SELECT id FROM public.addsactive
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          UNION
          SELECT id FROM public.completed_ads
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          UNION
          SELECT id FROM public.addscompleted
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
        ) t;
        v_eligible := COALESCE(v_paid_count, 0) > 5;
      WHEN 'advertised_past_x_days' THEN
        SELECT EXISTS (
          SELECT 1 FROM public.addsactive
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE
            AND created_at >= NOW() - make_interval(days => v_days)
          UNION ALL
          SELECT 1 FROM public.completed_ads
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE
            AND created_at >= NOW() - make_interval(days => v_days)
          UNION ALL
          SELECT 1 FROM public.addscompleted
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE
            AND created_at >= NOW() - make_interval(days => v_days)
          UNION ALL
          SELECT 1 FROM public.adds
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE
            AND created_at >= NOW() - make_interval(days => v_days)
        ) INTO v_eligible;
      WHEN 'ad_category' THEN
        IF v_cat <> '' THEN
          SELECT EXISTS (
            SELECT 1 FROM public.addsactive WHERE user_email = v_email AND LOWER(COALESCE(ad_type, '')) = v_cat
            UNION ALL
            SELECT 1 FROM public.completed_ads WHERE user_email = v_email AND LOWER(COALESCE(ad_type, '')) = v_cat
            UNION ALL
            SELECT 1 FROM public.addscompleted WHERE user_email = v_email AND LOWER(COALESCE(ad_type, '')) = v_cat
            UNION ALL
            SELECT 1 FROM public.adds WHERE user_email = v_email AND LOWER(COALESCE(ad_type, '')) = v_cat
          ) INTO v_has_cat;
          v_eligible := COALESCE(v_has_cat, FALSE);
        END IF;
      WHEN 'first_time_advertisers' THEN
        SELECT COUNT(*)::INTEGER INTO v_total_ads FROM (
          SELECT id FROM public.adds WHERE user_email = v_email
          UNION
          SELECT id FROM public.addsactive WHERE user_email = v_email
          UNION
          SELECT id FROM public.completed_ads WHERE user_email = v_email
          UNION
          SELECT id FROM public.addscompleted WHERE user_email = v_email
        ) t;
        v_eligible := COALESCE(v_total_ads, 0) = 0;
      WHEN 'dormant_advertisers' THEN
        SELECT MAX(created_at) INTO v_last_paid_at FROM (
          SELECT created_at FROM public.addsactive
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          UNION ALL
          SELECT created_at FROM public.completed_ads
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          UNION ALL
          SELECT created_at FROM public.addscompleted
          WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
        ) t;
        v_eligible := v_last_paid_at IS NOT NULL AND v_last_paid_at < NOW() - make_interval(days => v_days);
      WHEN 'high_spend_advertisers' THEN
        SELECT COALESCE(SUM(total_cost), 0) INTO v_paid_spend FROM (
          SELECT id, MAX(COALESCE(total_cost, 0)) AS total_cost FROM (
            SELECT id, total_cost FROM public.addsactive
            WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
            UNION ALL
            SELECT id, total_cost FROM public.completed_ads
            WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
            UNION ALL
            SELECT id, total_cost FROM public.addscompleted
            WHERE user_email = v_email AND COALESCE(is_ad_credit_campaign, FALSE) = FALSE AND COALESCE(total_cost, 0) > 0
          ) raw_s
          GROUP BY id
        ) dedup_s;
        v_eligible := COALESCE(v_paid_spend, 0) >= v_min_spend;
      WHEN 'completed_profile' THEN
        v_eligible := COALESCE(v_user.has_updated_profile, FALSE) = TRUE
          AND UPPER(TRIM(COALESCE(v_user.country, ''))) NOT IN ('', 'PLACEHOLDER');
      WHEN 'active_affiliates_agents' THEN
        v_eligible := COALESCE(v_user.is_affiliate, FALSE) = TRUE
          OR COALESCE(v_user.is_agent, FALSE) = TRUE
          OR COALESCE(v_user.agent_invites_count, 0) >= v_min_refs;
      WHEN 'geo_cohort' THEN
        v_eligible := v_country <> ''
          AND LOWER(TRIM(COALESCE(v_user.country, ''))) = v_country
          AND (v_state = '' OR LOWER(TRIM(COALESCE(v_user.state, ''))) = v_state);
      WHEN 'returning_inactive' THEN
        v_eligible := (
          v_user.last_active_at IS NOT NULL
          AND v_user.last_active_at < NOW() - make_interval(days => v_days)
        ) OR (
          v_user.prev_last_active_at IS NOT NULL
          AND v_user.prev_last_active_captured_at IS NOT NULL
          AND v_user.prev_last_active_captured_at >= NOW() - INTERVAL '7 days'
          AND (v_user.prev_last_active_captured_at - v_user.prev_last_active_at) > make_interval(days => v_days)
        );
      WHEN 'high_engagement_earners' THEN
        SELECT EXISTS (
          SELECT 1 FROM public.ad_bookmarks WHERE user_email = v_email
          UNION ALL
          SELECT 1 FROM public.ad_poll_votes WHERE user_email = v_email
        ) INTO v_has_eng;
        v_eligible := COALESCE(v_has_eng, FALSE);
      ELSE
        v_eligible := FALSE;
    END CASE;

    IF v_eligible THEN
      INSERT INTO public.user_ad_credits (
        user_email, program_id, source, total_attentions, remaining_attentions,
        frequency_cap, campaign_days, status, expires_at, reset_epoch,
        issued_by, idempotency_key
      ) VALUES (
        v_email, v_prog.id, 'program_claim', v_prog.total_attentions, v_prog.total_attentions,
        v_prog.frequency_cap, v_prog.campaign_days, 'available', v_prog.expires_at, v_prog.reset_epoch,
        v_prog.issued_by, 'prog:' || v_prog.id::TEXT || ':' || v_email
      )
      ON CONFLICT (idempotency_key) DO NOTHING
      RETURNING * INTO v_credit;

      IF v_credit.id IS NOT NULL THEN
        IF v_prog.announcement_id IS NULL THEN
          v_notif := public._build_ad_credit_notification(
            v_credit.total_attentions, v_credit.frequency_cap, v_credit.campaign_days,
            FALSE, v_user.referral_code, v_prog.expires_at
          );
          INSERT INTO public.notifications (user_email, title, message)
          VALUES (v_email, v_notif->>'title', v_notif->>'message');
        END IF;
        RETURN jsonb_build_object('credit', to_jsonb(v_credit), 'resetEpoch', COALESCE(v_cfg.global_reset_epoch, 0));
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object('credit', NULL, 'resetEpoch', COALESCE(v_cfg.global_reset_epoch, 0));
END;
$$;

-- 5. Hard-bounded 32-way pre-partitioned shard slot budgets (exact cap under extreme bursts)
CREATE OR REPLACE FUNCTION public.record_unmonetized_credit_ad_view_atomic(
  p_ad_id UUID,
  p_viewer_email TEXT,
  p_use_shards BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_email TEXT := LOWER(TRIM(COALESCE(p_viewer_email, '')));
  v_ad RECORD;
  v_user RECORD;
  v_cap INTEGER := 1;
  v_views INTEGER := 0;
  v_is_new_unique BOOLEAN := FALSE;
  v_new_clicks INTEGER := 0;
  v_unlocked BOOLEAN := FALSE;
  v_new_imp INTEGER := 0;
  v_completed BOOLEAN := FALSE;
  v_shard SMALLINT;
  v_use_shards_eff BOOLEAN := FALSE;
  v_init_remaining INTEGER := NULL;
  v_slot_consumed INTEGER := NULL;
  v_slot_quota INTEGER := NULL;
  v_any_spare BOOLEAN := FALSE;
  v_base_quota INTEGER := 0;
  v_rem_quota INTEGER := 0;
  v_existing_imp_delta INTEGER := 0;
  v_existing_uniq_delta INTEGER := 0;
BEGIN
  IF p_ad_id IS NULL OR v_email = '' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_INPUT', 'error', 'Invalid request.');
  END IF;

  -- Lock-free MVCC read avoids serializing millions of concurrent viewers onto 1 addsactive row lock
  SELECT
    id, user_email, impressions, impression_count, user_frequency_cap,
    campaign_days, approved_at, created_at, scheduled_end_at,
    completed_at, is_paused, is_ad_credit_campaign, unmonetized_only,
    COALESCE(credit_shards_initialized, FALSE) AS credit_shards_initialized
  INTO v_ad
  FROM public.addsactive
  WHERE id = p_ad_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'AD_NOT_FOUND', 'error', 'Campaign not found.');
  END IF;

  IF NOT (COALESCE(v_ad.is_ad_credit_campaign, FALSE) OR COALESCE(v_ad.unmonetized_only, FALSE)) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'NOT_CREDIT_AD', 'error', 'Not an ad-credit campaign.');
  END IF;

  IF LOWER(TRIM(COALESCE(v_ad.user_email, ''))) = v_email THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'SELF_EARN_FORBIDDEN', 'error', 'Cannot view your own ad for credit.');
  END IF;

  IF COALESCE(v_ad.is_paused, FALSE) OR v_ad.completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign is not active.');
  END IF;

  IF COALESCE(
       v_ad.scheduled_end_at,
       COALESCE(v_ad.approved_at, v_ad.created_at) + make_interval(days => GREATEST(1, COALESCE(v_ad.campaign_days, 1)))
     ) <= NOW()
  THEN
    PERFORM public._finalize_ad_credit_summary_if_needed(p_ad_id, 'expired');
    RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_EXPIRED', 'error', 'This ad-credit campaign has expired.');
  END IF;

  IF COALESCE(v_ad.impressions, 0) > 0 AND COALESCE(v_ad.impression_count, 0) >= v_ad.impressions THEN
    PERFORM public._finalize_ad_credit_summary_if_needed(p_ad_id, 'exhausted');
    RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign impressions reached.');
  END IF;

  SELECT id, monetized, monetization_clicks, has_cancelled_monetization, ad_account_status
  INTO v_user
  FROM public.users
  WHERE email = v_email
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'USER_NOT_FOUND', 'error', 'User not found.');
  END IF;

  IF LOWER(TRIM(COALESCE(v_user.ad_account_status, ''))) = 'deactivated' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'ACCOUNT_DEACTIVATED', 'error', 'Account deactivated.');
  END IF;

  IF public._ad_credit_is_monetized(v_user.monetized::TEXT, v_user.monetization_clicks) THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'AD_CREDIT_UNMONETIZED_ONLY', 'error', 'Ad-credit campaigns are shown only to unmonetized users.');
  END IF;

  v_cap := GREATEST(1, COALESCE(v_ad.user_frequency_cap, 1));

  -- Atomic per-(ad, viewer) frequency cap gate: zero lock on addsactive for capped repeats
  INSERT INTO public.ad_credit_view_counts (ad_id, user_email, view_count, last_viewed_at)
  VALUES (p_ad_id, v_email, 1, NOW())
  ON CONFLICT (ad_id, user_email)
  DO UPDATE SET
    view_count = public.ad_credit_view_counts.view_count + 1,
    last_viewed_at = NOW()
  WHERE public.ad_credit_view_counts.view_count < v_cap
  RETURNING view_count INTO v_views;

  IF v_views IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'FREQUENCY_CAP_REACHED', 'error', 'Frequency cap reached for this ad.');
  END IF;

  v_is_new_unique := (v_views = 1);
  v_use_shards_eff := (COALESCE(p_use_shards, FALSE) AND COALESCE(v_ad.impressions, 0) > 2000)
    OR v_ad.credit_shards_initialized;

  IF v_use_shards_eff THEN
    -- One-time canonical shard budget initialization: SUM(slot_quota) = GREATEST(0, impressions - impression_count)
    -- Guarantees total granted +1 monetization_clicks across ALL 32 shards <= impressions even under huge bursts.
    IF NOT v_ad.credit_shards_initialized THEN
      UPDATE public.addsactive
      SET credit_shards_initialized = TRUE
      WHERE id = p_ad_id
        AND COALESCE(credit_shards_initialized, FALSE) = FALSE
        AND completed_at IS NULL
      RETURNING GREATEST(0, COALESCE(impressions, 0) - COALESCE(impression_count, 0))::INTEGER
      INTO v_init_remaining;

      IF v_init_remaining IS NOT NULL THEN
        -- Account for any pre-upgrade un-flushed shard deltas (if upgrading mid-campaign)
        SELECT
          COALESCE(SUM(impression_delta), 0)::INTEGER,
          COALESCE(SUM(unique_viewer_delta), 0)::INTEGER
        INTO v_existing_imp_delta, v_existing_uniq_delta
        FROM public.ad_credit_impression_shards
        WHERE ad_id = p_ad_id;

        v_init_remaining := GREATEST(0, v_init_remaining - v_existing_imp_delta);
        v_base_quota := v_init_remaining / 32;
        v_rem_quota := v_init_remaining % 32;

        INSERT INTO public.ad_credit_impression_shards (
          ad_id, shard_id, impression_delta, unique_viewer_delta, slot_quota, consumed_total, updated_at
        )
        SELECT
          p_ad_id,
          gs::SMALLINT,
          0,
          0,
          v_base_quota + CASE WHEN gs < v_rem_quota THEN 1 ELSE 0 END,
          0,
          NOW()
        FROM generate_series(0, 31) AS gs
        ON CONFLICT (ad_id, shard_id) DO UPDATE
        SET
          slot_quota = EXCLUDED.slot_quota + public.ad_credit_impression_shards.impression_delta,
          consumed_total = public.ad_credit_impression_shards.impression_delta,
          updated_at = NOW();
      END IF;
    END IF;

    -- Fast path: single-row lock-free conditional decrement on hashed shard (zero lock on addsactive)
    v_shard := ((hashtextextended(v_email, 0) & 31))::SMALLINT;
    UPDATE public.ad_credit_impression_shards
    SET
      impression_delta = impression_delta + 1,
      unique_viewer_delta = unique_viewer_delta + CASE WHEN v_is_new_unique THEN 1 ELSE 0 END,
      consumed_total = consumed_total + 1,
      updated_at = NOW()
    WHERE ad_id = p_ad_id
      AND shard_id = v_shard
      AND consumed_total < slot_quota
    RETURNING consumed_total, slot_quota
    INTO v_slot_consumed, v_slot_quota;

    -- Skew recovery path: non-blocking SKIP LOCKED single steal from shard with largest spare quota
    IF v_slot_consumed IS NULL THEN
      WITH donor AS (
        SELECT shard_id
        FROM public.ad_credit_impression_shards
        WHERE ad_id = p_ad_id
          AND consumed_total < slot_quota
        ORDER BY (slot_quota - consumed_total) DESC, shard_id ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE public.ad_credit_impression_shards s
      SET
        impression_delta = s.impression_delta + 1,
        unique_viewer_delta = s.unique_viewer_delta + CASE WHEN v_is_new_unique THEN 1 ELSE 0 END,
        consumed_total = s.consumed_total + 1,
        updated_at = NOW()
      FROM donor d
      WHERE s.ad_id = p_ad_id
        AND s.shard_id = d.shard_id
        AND s.consumed_total < s.slot_quota
      RETURNING s.consumed_total, s.slot_quota
      INTO v_slot_consumed, v_slot_quota;
    END IF;

    IF v_slot_consumed IS NULL THEN
      -- Budget strictly exhausted across all unlocked shards; roll back view slot & grant 0 clicks
      IF v_is_new_unique THEN
        DELETE FROM public.ad_credit_view_counts WHERE ad_id = p_ad_id AND user_email = v_email AND view_count = 1;
      ELSE
        UPDATE public.ad_credit_view_counts SET view_count = GREATEST(0, view_count - 1) WHERE ad_id = p_ad_id AND user_email = v_email;
      END IF;
      RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign impressions reached.');
    END IF;

    v_new_imp := LEAST(COALESCE(v_ad.impressions, 0), COALESCE(v_ad.impression_count, 0) + 1);
    IF v_slot_consumed >= v_slot_quota THEN
      SELECT EXISTS (
        SELECT 1 FROM public.ad_credit_impression_shards
        WHERE ad_id = p_ad_id AND consumed_total < slot_quota
      ) INTO v_any_spare;
      v_completed := NOT COALESCE(v_any_spare, FALSE);
    END IF;
  ELSE
    -- Exact synchronous conditional update on addsactive (<= 2000 attentions)
    UPDATE public.addsactive
    SET
      impression_count = COALESCE(impression_count, 0) + 1,
      unique_viewers = COALESCE(unique_viewers, 0) + CASE WHEN v_is_new_unique THEN 1 ELSE 0 END,
      completed_at = CASE
        WHEN COALESCE(impressions, 0) > 0 AND COALESCE(impression_count, 0) + 1 >= impressions THEN NOW()
        ELSE completed_at
      END
    WHERE id = p_ad_id
      AND completed_at IS NULL
      AND COALESCE(credit_shards_initialized, FALSE) = FALSE
      AND (COALESCE(impressions, 0) <= 0 OR COALESCE(impression_count, 0) < impressions)
    RETURNING impression_count, (COALESCE(impressions, 0) > 0 AND impression_count >= impressions)
    INTO v_new_imp, v_completed;

    IF v_new_imp IS NULL THEN
      IF v_is_new_unique THEN
        DELETE FROM public.ad_credit_view_counts WHERE ad_id = p_ad_id AND user_email = v_email AND view_count = 1;
      ELSE
        UPDATE public.ad_credit_view_counts SET view_count = GREATEST(0, view_count - 1) WHERE ad_id = p_ad_id AND user_email = v_email;
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.addsactive
        WHERE id = p_ad_id
          AND COALESCE(credit_shards_initialized, FALSE) = TRUE
          AND completed_at IS NULL
      ) THEN
        RETURN jsonb_build_object('success', FALSE, 'code', 'CREDIT_VIEW_RETRY', 'error', 'Campaign transitioned to sharded counting. Please retry.');
      END IF;
      RETURN jsonb_build_object('success', FALSE, 'code', 'CAMPAIGN_COMPLETED', 'error', 'Campaign impressions reached.');
    END IF;
  END IF;

  v_new_clicks := COALESCE(v_user.monetization_clicks, 0) + 1;
  IF v_new_clicks >= 500 AND NOT COALESCE(v_user.has_cancelled_monetization, FALSE) THEN
    v_unlocked := TRUE;
  END IF;

  UPDATE public.users
  SET
    monetization_clicks = v_new_clicks,
    monetized = CASE WHEN v_unlocked THEN 'true' ELSE monetized END,
    monetized_at = CASE WHEN v_unlocked AND monetized_at IS NULL THEN NOW() ELSE monetized_at END,
    last_active_at = NOW()
  WHERE id = v_user.id;

  IF v_completed AND NOT v_use_shards_eff THEN
    PERFORM public._finalize_ad_credit_summary_if_needed(p_ad_id, 'exhausted');
  END IF;

  RETURN jsonb_build_object(
    'success', TRUE,
    'earnedAmount', 0,
    'liveClicks', v_new_clicks,
    'monetizationUnlocked', v_unlocked,
    'atomicViews', v_views,
    'atomicCap', v_cap,
    'isNewUniqueViewer', v_is_new_unique,
    'impressionCount', v_new_imp,
    'campaignCompleted', v_completed
  );
END;
$$;

-- 6. Shard flush preserves slot_quota & consumed_total while zeroing flushed deltas
CREATE OR REPLACE FUNCTION public.flush_ad_credit_impression_shards_atomic(
  p_batch_size INTEGER DEFAULT 200
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '15s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_limit INTEGER := GREATEST(1, LEAST(1000, COALESCE(p_batch_size, 200)));
  v_ad_id UUID;
  v_shards_init BOOLEAN := FALSE;
  v_imp_delta INTEGER;
  v_uniq_delta INTEGER;
  v_flushed_ads INTEGER := 0;
  v_exhausted_ids UUID[] := ARRAY[]::UUID[];
  v_now_exhausted BOOLEAN;
  v_all_consumed BOOLEAN := FALSE;
BEGIN
  FOR v_ad_id IN
    SELECT DISTINCT s.ad_id
    FROM public.ad_credit_impression_shards s
    WHERE s.impression_delta > 0 OR s.unique_viewer_delta > 0
    ORDER BY s.ad_id ASC
    LIMIT v_limit
  LOOP
    SELECT COALESCE(credit_shards_initialized, FALSE)
    INTO v_shards_init
    FROM public.addsactive
    WHERE id = v_ad_id
    FOR UPDATE SKIP LOCKED;

    IF NOT FOUND THEN
      IF EXISTS (SELECT 1 FROM public.addsactive WHERE id = v_ad_id) THEN
        CONTINUE;
      END IF;
      DELETE FROM public.ad_credit_impression_shards WHERE ad_id = v_ad_id;
      CONTINUE;
    END IF;

    IF v_shards_init THEN
      WITH locked_old AS (
        SELECT shard_id, impression_delta, unique_viewer_delta
        FROM public.ad_credit_impression_shards
        WHERE ad_id = v_ad_id
          AND (impression_delta > 0 OR unique_viewer_delta > 0)
        ORDER BY shard_id ASC
        FOR UPDATE SKIP LOCKED
      ),
      zeroed AS (
        UPDATE public.ad_credit_impression_shards s
        SET
          impression_delta = 0,
          unique_viewer_delta = 0,
          updated_at = NOW()
        FROM locked_old lo
        WHERE s.ad_id = v_ad_id AND s.shard_id = lo.shard_id
        RETURNING lo.impression_delta, lo.unique_viewer_delta
      )
      SELECT
        COALESCE(SUM(impression_delta), 0)::INTEGER,
        COALESCE(SUM(unique_viewer_delta), 0)::INTEGER
      INTO v_imp_delta, v_uniq_delta
      FROM zeroed;
    ELSE
      WITH locked_shards AS (
        SELECT shard_id
        FROM public.ad_credit_impression_shards
        WHERE ad_id = v_ad_id
        ORDER BY shard_id ASC
        FOR UPDATE SKIP LOCKED
      ),
      drained AS (
        DELETE FROM public.ad_credit_impression_shards s
        USING locked_shards ls
        WHERE s.ad_id = v_ad_id AND s.shard_id = ls.shard_id
        RETURNING s.impression_delta, s.unique_viewer_delta
      )
      SELECT
        COALESCE(SUM(impression_delta), 0)::INTEGER,
        COALESCE(SUM(unique_viewer_delta), 0)::INTEGER
      INTO v_imp_delta, v_uniq_delta
      FROM drained;
    END IF;

    IF COALESCE(v_imp_delta, 0) > 0 OR COALESCE(v_uniq_delta, 0) > 0 THEN
      v_now_exhausted := FALSE;
      v_all_consumed := FALSE;
      IF v_shards_init THEN
        SELECT NOT EXISTS (
          SELECT 1 FROM public.ad_credit_impression_shards
          WHERE ad_id = v_ad_id AND consumed_total < slot_quota
        ) INTO v_all_consumed;
      END IF;

      UPDATE public.addsactive
      SET
        impression_count = CASE
          WHEN COALESCE(impressions, 0) > 0 THEN LEAST(impressions, COALESCE(impression_count, 0) + v_imp_delta)
          ELSE COALESCE(impression_count, 0) + v_imp_delta
        END,
        unique_viewers = LEAST(
          CASE
            WHEN COALESCE(impressions, 0) > 0 THEN LEAST(impressions, COALESCE(impression_count, 0) + v_imp_delta)
            ELSE COALESCE(impression_count, 0) + v_imp_delta
          END,
          COALESCE(unique_viewers, 0) + v_uniq_delta
        ),
        completed_at = CASE
          WHEN (COALESCE(impressions, 0) > 0 AND COALESCE(impression_count, 0) + v_imp_delta >= impressions)
            OR v_all_consumed
            THEN COALESCE(completed_at, NOW())
          ELSE completed_at
        END
      WHERE id = v_ad_id
      RETURNING (
        ((COALESCE(impressions, 0) > 0 AND impression_count >= impressions) OR v_all_consumed)
        AND summary_notified_at IS NULL
      )
      INTO v_now_exhausted;

      IF COALESCE(v_now_exhausted, FALSE) THEN
        v_exhausted_ids := array_append(v_exhausted_ids, v_ad_id);
      END IF;
      v_flushed_ads := v_flushed_ads + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'success', TRUE,
    'flushedAds', v_flushed_ads,
    'exhaustedAdIds', to_jsonb(v_exhausted_ids)
  );
END;
$$;

-- Strict least-privilege RPC grants
REVOKE ALL ON FUNCTION public._preserve_prev_last_active_at() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reset_all_ad_credits_atomic(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_active_user_ad_credit_atomic(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_unmonetized_credit_ad_view_atomic(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_ad_credit_impression_shards_atomic(INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.reset_all_ad_credits_atomic(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_active_user_ad_credit_atomic(TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_unmonetized_credit_ad_view_atomic(UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_ad_credit_impression_shards_atomic(INTEGER) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
