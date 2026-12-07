-- ============================================================================
-- MIGRATION: 20261207010000_resolve_transfer_recipient_rpc.sql
-- Purpose:
--   500M+ Scale O(log N) case-insensitive & optional-'@' recipient lookup RPC
--   for P2P transfers, backed by existing B-tree functional indexes:
--     - idx_users_lower_email    ON public.users (lower(email))
--     - idx_users_lower_username ON public.users (lower(username))
--   Fixes false "User with this username does not exist" errors when a
--   recipient's stored username has mixed casing (e.g. "JohnDoe") or a
--   leading '@' prefix (e.g. "@johndoe").
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_users_lower_email
  ON public.users (lower(email));

CREATE INDEX IF NOT EXISTS idx_users_lower_username
  ON public.users (lower(username));

CREATE OR REPLACE FUNCTION public.resolve_transfer_recipient(
  p_identifier TEXT
)
RETURNS TABLE (
  id UUID,
  email TEXT,
  username TEXT,
  "firstName" TEXT,
  "lastName" TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_raw TEXT := trim(COALESCE(p_identifier, ''));
  v_is_email BOOLEAN;
  v_clean TEXT;
BEGIN
  IF v_raw = '' THEN
    RETURN;
  END IF;

  v_is_email := (position('@' IN v_raw) > 1 AND position('.' IN v_raw) > 0 AND left(v_raw, 1) <> '@');

  IF v_is_email THEN
    v_clean := lower(v_raw);
    RETURN QUERY
      SELECT u.id, u.email, u.username, u."firstName", u."lastName"
      FROM public.users u
      WHERE lower(u.email) = v_clean
      LIMIT 1;
  ELSE
    v_clean := lower(regexp_replace(v_raw, '^@+', ''));
    IF v_clean = '' THEN
      RETURN;
    END IF;
    RETURN QUERY
      SELECT u.id, u.email, u.username, u."firstName", u."lastName"
      FROM public.users u
      WHERE lower(u.username) IN (v_clean, '@' || v_clean)
      LIMIT 1;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_transfer_recipient(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_transfer_recipient(TEXT) TO service_role;
