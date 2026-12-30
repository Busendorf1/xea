-- ==============================================================================
-- Migration: 20261229170000_shorten_ad_credit_notification_copy.sql
-- Purpose:
--   Keep `public._build_ad_credit_notification(...)` concise (<= 250 chars),
--   emoji-free, using "Listeners", matching the requested wording for issued
--   credits, and even shorter copy for sign-in ad credits.
--
--   LOCAL MIGRATION FILE ONLY — apply manually during deployment review.
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public._build_ad_credit_notification(
  p_total_attentions INTEGER,
  p_frequency_cap INTEGER,
  p_campaign_days INTEGER,
  p_is_new_signup BOOLEAN,
  p_referral_code TEXT,
  p_expires_at TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_reach INTEGER := GREATEST(1, CEIL(p_total_attentions::NUMERIC / GREATEST(1, p_frequency_cap))::INTEGER);
  v_title TEXT;
  v_msg TEXT;
  v_exp TEXT := '';
  v_ref TEXT;
BEGIN
  IF p_expires_at IS NOT NULL THEN
    v_exp := ' It expires ' || TO_CHAR(p_expires_at AT TIME ZONE 'UTC', 'Mon DD, YYYY') || ' if unused.';
  END IF;
  IF COALESCE(NULLIF(TRIM(p_referral_code), ''), '') <> '' THEN
    v_ref := ' Code: ' || TRIM(p_referral_code) || ' (/referrals).';
  ELSE
    v_ref := ' Visit /referrals.';
  END IF;

  IF p_is_new_signup THEN
    v_title := 'Welcome! You Have a Free Ad Credit';
    v_msg := 'Welcome! Free sign-in ad credit: '
      || p_total_attentions || ' attentions (' || p_frequency_cap || 'x, '
      || p_campaign_days || 'd, ~' || v_reach || ' Listeners).'
      || v_exp
      || ' Try it in Create Ad & invite friends!'
      || v_ref;
  ELSE
    v_title := 'You Received a Free Ad Credit';
    v_msg := 'You received a free ad credit: '
      || p_total_attentions || ' attentions (' || p_frequency_cap || 'x, '
      || p_campaign_days || 'd, ~' || v_reach || ' Listeners).'
      || v_exp
      || ' Go to Create Ad to try it, and invite friends or business owners to join Paayh just like you have!'
      || v_ref;
  END IF;

  RETURN jsonb_build_object(
    'title', v_title,
    'message', v_msg
  );
END;
$$;

COMMIT;
