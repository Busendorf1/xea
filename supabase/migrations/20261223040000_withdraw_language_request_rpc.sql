-- Atomic undo/withdraw RPC for upcoming language requests
-- Strictly service_role-only; decrements aggregate totals safely with GREATEST(0, ...).

CREATE OR REPLACE FUNCTION public.withdraw_language_request_atomic(
  p_email TEXT,
  p_language_code TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(coalesce(p_email, '')));
  v_lang TEXT := trim(coalesce(p_language_code, ''));
  v_deleted_id UUID;
BEGIN
  IF v_email = '' OR v_lang = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'invalid_input');
  END IF;

  DELETE FROM public.language_requests
  WHERE user_email = v_email
    AND language_code = v_lang
  RETURNING id INTO v_deleted_id;

  IF v_deleted_id IS NOT NULL THEN
    UPDATE public.language_request_totals
    SET request_count = GREATEST(0, request_count - 1),
        updated_at = now()
    WHERE language_code = v_lang;

    RETURN jsonb_build_object(
      'success', true,
      'removed', true,
      'languageCode', v_lang
    );
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'removed', false,
    'languageCode', v_lang
  );
END;
$$;

REVOKE ALL ON FUNCTION public.withdraw_language_request_atomic(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_language_request_atomic(TEXT, TEXT) TO service_role;
