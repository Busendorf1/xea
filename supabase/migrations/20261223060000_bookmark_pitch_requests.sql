-- ==============================================================================
-- Migration: 20261223060000_bookmark_pitch_requests.sql
-- Purpose:
--   1. Adds O(1) `pitch_request_count` counter across ad lifecycle tables.
--   2. Creates `public.ad_pitch_requests` (1 lifetime request & pitch per ad+buyer).
--   3. Strict RLS (service_role only), keyset-paginated indexes, and atomic RPCs:
--        - request_ad_pitch_atomic(p_buyer_email, p_ad_id)
--        - send_ad_pitch_atomic(p_advertiser_email, p_request_id, p_pitch_message)
--   Note: Once a pitch is sent, it CANNOT be unsent, deleted, or sent again.
--   (1 irreversible pitch per buyer for the lifetime of the ad.)
-- ==============================================================================

BEGIN;

ALTER TABLE IF EXISTS public.addsactive
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_pitch_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_pitch_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS public.addscompleted
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_pitch_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS public.successful_ads
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_pitch_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS public.unsuccessful_ads
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_pitch_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS public.archived_ads
  ADD COLUMN IF NOT EXISTS pitch_request_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS pending_pitch_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS public.ad_pitch_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ad_id UUID NOT NULL,
  buyer_email TEXT NOT NULL,
  advertiser_email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'pitched')),
  pitch_message TEXT CHECK (pitch_message IS NULL OR char_length(pitch_message) <= 500),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  pitched_at TIMESTAMPTZ,
  CONSTRAINT uq_ad_pitch_requests_ad_buyer UNIQUE (ad_id, buyer_email)
);

CREATE INDEX IF NOT EXISTS idx_ad_pitch_requests_ad_requested -- ci:allow-blocking-index (new empty table)
  ON public.ad_pitch_requests (ad_id, requested_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_ad_pitch_requests_buyer_ad -- ci:allow-blocking-index (new empty table)
  ON public.ad_pitch_requests (buyer_email, ad_id);

CREATE INDEX IF NOT EXISTS idx_ad_pitch_requests_advertiser_requested -- ci:allow-blocking-index (new empty table)
  ON public.ad_pitch_requests (advertiser_email, requested_at DESC);

ALTER TABLE public.ad_pitch_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.ad_pitch_requests FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_pitch_requests TO service_role;

CREATE OR REPLACE FUNCTION public.request_ad_pitch_atomic(
  p_buyer_email TEXT,
  p_ad_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_buyer TEXT := lower(trim(COALESCE(p_buyer_email, '')));
  v_adv_email TEXT;
  v_allow_bm BOOLEAN := TRUE;
  v_existing public.ad_pitch_requests%ROWTYPE;
  v_inserted public.ad_pitch_requests%ROWTYPE;
  v_new_count INTEGER := 0;
  v_pending_count INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF p_ad_id IS NULL OR v_buyer = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing buyer or ad.');
  END IF;

  SELECT * INTO v_existing
  FROM public.ad_pitch_requests
  WHERE ad_id = p_ad_id AND buyer_email = v_buyer
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true,
      'alreadyRequested', true,
      'request', jsonb_build_object(
        'id', v_existing.id,
        'ad_id', v_existing.ad_id,
        'status', v_existing.status,
        'pitch_message', CASE WHEN v_existing.status = 'pitched' THEN v_existing.pitch_message ELSE NULL END,
        'requested_at', v_existing.requested_at,
        'pitched_at', v_existing.pitched_at
      )
    );
  END IF;

  SELECT lower(trim(COALESCE(user_email, ''))), COALESCE(allow_bookmark, true)
  INTO v_adv_email, v_allow_bm
  FROM public.addsactive
  WHERE id = p_ad_id
    AND completed_at IS NULL
    AND COALESCE(is_paused, false) = false
  LIMIT 1;

  IF NOT FOUND OR v_adv_email = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'AD_NOT_FOUND', 'error', 'This ad is no longer active.');
  END IF;

  IF NOT v_allow_bm THEN
    RETURN jsonb_build_object('success', false, 'code', 'BOOKMARKS_DISABLED', 'error', 'Bookmarks and pitch requests are disabled for this ad.');
  END IF;

  IF v_adv_email = v_buyer THEN
    RETURN jsonb_build_object('success', false, 'code', 'SELF_PITCH', 'error', 'You cannot request a pitch on your own ad.');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.ad_bookmarks
    WHERE user_email = v_buyer AND ad_id = p_ad_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_BOOKMARKED', 'error', 'Bookmark this ad first before requesting a pitch.');
  END IF;

  INSERT INTO public.ad_pitch_requests (ad_id, buyer_email, advertiser_email, status)
  VALUES (p_ad_id, v_buyer, v_adv_email, 'pending')
  ON CONFLICT (ad_id, buyer_email) DO NOTHING
  RETURNING * INTO v_inserted;

  IF NOT FOUND THEN
    SELECT * INTO v_existing
    FROM public.ad_pitch_requests
    WHERE ad_id = p_ad_id AND buyer_email = v_buyer
    LIMIT 1;
    RETURN jsonb_build_object(
      'success', true,
      'alreadyRequested', true,
      'request', jsonb_build_object(
        'id', v_existing.id,
        'ad_id', v_existing.ad_id,
        'status', v_existing.status,
        'pitch_message', CASE WHEN v_existing.status = 'pitched' THEN v_existing.pitch_message ELSE NULL END,
        'requested_at', v_existing.requested_at,
        'pitched_at', v_existing.pitched_at
      )
    );
  END IF;

  UPDATE public.addsactive
  SET pitch_request_count = COALESCE(pitch_request_count, 0) + 1,
      pending_pitch_count = COALESCE(pending_pitch_count, 0) + 1
  WHERE id = p_ad_id
  RETURNING pitch_request_count, pending_pitch_count INTO v_new_count, v_pending_count;

  RETURN jsonb_build_object(
    'success', true,
    'alreadyRequested', false,
    'pitchRequestCount', COALESCE(v_new_count, 1),
    'pendingPitchCount', COALESCE(v_pending_count, 1),
    'request', jsonb_build_object(
      'id', v_inserted.id,
      'ad_id', v_inserted.ad_id,
      'status', v_inserted.status,
      'pitch_message', NULL,
      'requested_at', v_inserted.requested_at,
      'pitched_at', NULL
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.send_ad_pitch_atomic(
  p_advertiser_email TEXT,
  p_request_id UUID,
  p_pitch_message TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_adv TEXT := lower(trim(COALESCE(p_advertiser_email, '')));
  v_msg TEXT := trim(COALESCE(p_pitch_message, ''));
  v_row public.ad_pitch_requests%ROWTYPE;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF p_request_id IS NULL OR v_adv = '' OR v_msg = '' THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing pitch details.');
  END IF;

  IF char_length(v_msg) > 500 THEN
    RETURN jsonb_build_object('success', false, 'code', 'TOO_LONG', 'error', 'Pitch must be 500 characters or fewer.');
  END IF;

  SELECT * INTO v_row
  FROM public.ad_pitch_requests
  WHERE id = p_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'code', 'NOT_FOUND', 'error', 'Pitch request not found.');
  END IF;

  IF v_row.advertiser_email <> v_adv THEN
    RETURN jsonb_build_object('success', false, 'code', 'FORBIDDEN', 'error', 'Not authorized to pitch this request.');
  END IF;

  IF v_row.pitched_at IS NOT NULL OR v_row.status = 'pitched' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'PITCH_LIMIT_REACHED',
      'error', 'This pitch has already been sent. It cannot be unsent or sent again.'
    );
  END IF;

  UPDATE public.ad_pitch_requests
  SET pitch_message = v_msg,
      status = 'pitched',
      pitched_at = now()
  WHERE id = p_request_id
  RETURNING * INTO v_row;

  UPDATE public.addsactive
  SET pending_pitch_count = GREATEST(0, COALESCE(pending_pitch_count, 0) - 1)
  WHERE id = v_row.ad_id;

  -- `buyer_email` is returned strictly to service_role callers to send the buyer notification
  -- and MUST be stripped before replying to the advertiser client.
  RETURN jsonb_build_object(
    'success', true,
    'buyer_email', v_row.buyer_email,
    'request', jsonb_build_object(
      'id', v_row.id,
      'ad_id', v_row.ad_id,
      'status', v_row.status,
      'pitch_message', v_row.pitch_message,
      'requested_at', v_row.requested_at,
      'pitched_at', v_row.pitched_at
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.request_ad_pitch_atomic(TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.send_ad_pitch_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.request_ad_pitch_atomic(TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.send_ad_pitch_atomic(TEXT, UUID, TEXT) TO service_role;

COMMIT;
