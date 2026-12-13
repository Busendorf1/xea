-- ============================================================================
-- MIGRATION: Harden live `public.submit_ad_campaign` RPC
--   Audited from live `pg_get_functiondef` output:
--   1. Fixes CRITICAL unfunded mutual-impression minting bug:
--      Previously `v_final_impressions := p_impressions + v_user_mutual_count`
--      minted up to +50 FREE paid-CPI impressions per campaign (allowing +27.5%
--      net-profit infinite wallet/Kora drain with sockpuppet mutuals, and
--      conflicting with `trg_guard_addsactive_cpi_paid_budget`).
--      Mutual targets are now served strictly WITHIN paid `p_impressions`.
--   2. Adds `SET search_path = public` to the `SECURITY DEFINER` function.
--   3. Normalizes and stores `lower(trim(p_user_email))` into `adds.user_email`.
--   4. Rejects banned, suspended, or deactivated advertisers.
--   5. Enforces paid-budget & bounds invariants (`impressions > 0`,
--      `campaign_days` 1..90, `total_cost >= impressions * cost_per_impression`).
--   6. Preserves the exact 36-parameter live signature and restricts EXECUTE
--      exclusively to `service_role`.
-- ============================================================================

BEGIN;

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

  IF EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(trim(du.email)) = v_email_lower) THEN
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

COMMIT;
