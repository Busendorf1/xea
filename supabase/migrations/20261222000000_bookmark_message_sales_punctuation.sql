-- Align bookmark reminder SQL validation with Web (`lib/bookmarks/messageValidation.ts`)
-- and Edge (`supabase/functions/campaigns-action/bookmarks.ts`).
--
-- Keeps all RPCs strictly parameterized (no dynamic SQL / EXECUTE) and preserves
-- anti-spam / defense-in-depth blocking of URLs, domains, `//`, script/URI schemes,
-- and SQL comments/statements (`--`, `/*`, `*/`, etc.), while permitting normal
-- sales copy punctuation and currency symbols: . , ? ! ' ’ - : / ( ) % $ ₦.

BEGIN;

CREATE OR REPLACE FUNCTION public.send_ad_bookmark_message_atomic(
  p_advertiser_email TEXT,
  p_ad_id UUID,
  p_message TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email TEXT := lower(trim(COALESCE(p_advertiser_email, '')));
  v_msg TEXT := trim(COALESCE(p_message, ''));
  v_perm_banned BOOLEAN := false;
  v_restricted_until TIMESTAMPTZ;
  v_restrict_reason TEXT;
  v_ad RECORD;
  v_recipient_count INTEGER := 0;
  v_has_any_bookmark BOOLEAN := false;
  v_sent_at TIMESTAMPTZ := now();
  v_next_allowed TIMESTAMPTZ;
BEGIN
  SET LOCAL statement_timeout = '3000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_email = '' OR p_ad_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_INPUT', 'error', 'Missing advertiser or campaign ID.');
  END IF;

  IF char_length(v_msg) < 1 OR char_length(v_msg) > 180 THEN
    RETURN jsonb_build_object('success', false, 'code', 'INVALID_MESSAGE', 'error', 'Message must be between 1 and 180 characters.');
  END IF;

  IF v_msg !~ '^[A-Za-z0-9\s.,?!''’:/()%$₦-]+$' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'UNSAFE_CHARACTERS',
      'error', 'Only letters, numbers, spaces, and basic sales punctuation (. , ? ! '' - : / ( ) % $ ₦) are allowed. Links, scripts, and emojis are blocked.'
    );
  END IF;

  IF v_msg ~* '(//|\m(https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\M|\m[a-z0-9-]{2,}\.[a-z]{2,}\M)' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'UNSAFE_CHARACTERS',
      'error', 'Links or website addresses are not allowed in bookmark messages.'
    );
  END IF;

  IF v_msg ~* '(<[[:space:]]*script|javascript[[:space:]]*:|vbscript[[:space:]]*:|data[[:space:]]*:[[:space:]]*(text|image|application|video|audio|xml|multipart)([[:space:]]*[/;,]|$)|onerror[[:space:]]*=|onload[[:space:]]*=|--|/\*|\*/|union[[:space:]]+select|drop[[:space:]]+table|insert[[:space:]]+into|delete[[:space:]]+from|alter[[:space:]]+table|truncate[[:space:]]+table|select[[:space:]]+\*[[:space:]]+from)' THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'UNSAFE_CHARACTERS',
      'error', 'Message contains blocked syntax.'
    );
  END IF;

  SELECT
    COALESCE(bookmark_perm_banned, false),
    bookmark_restricted_until,
    bookmark_restriction_reason
  INTO v_perm_banned, v_restricted_until, v_restrict_reason
  FROM public.users
  WHERE email = v_email
  LIMIT 1;

  IF COALESCE(v_perm_banned, false) = true OR (v_restricted_until IS NOT NULL AND v_restricted_until > now()) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'BOOKMARK_RESTRICTED',
      'permanent', COALESCE(v_perm_banned, false),
      'restrictedUntil', v_restricted_until,
      'reason', v_restrict_reason,
      'error', CASE
        WHEN COALESCE(v_perm_banned, false) THEN 'Your bookmark privileges have been permanently restricted.'
        ELSE 'Your bookmark privileges are temporarily restricted.'
      END
    );
  END IF;

  SELECT id, user_email, completed_at, is_paused, impressions, impression_count, last_bookmark_message_at, bookmark_count
    INTO v_ad
  FROM public.addsactive
  WHERE id = p_ad_id
    AND lower(trim(user_email)) = v_email
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'CAMPAIGN_NOT_ACTIVE',
      'error', 'Only active campaigns you own can send bookmark reminders.'
    );
  END IF;

  IF v_ad.completed_at IS NOT NULL OR COALESCE(v_ad.is_paused, false) = true OR (COALESCE(v_ad.impressions, 0) > 0 AND COALESCE(v_ad.impression_count, 0) >= v_ad.impressions) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'CAMPAIGN_EXPIRED',
      'error', 'This campaign is paused or completed. Active campaigns only.'
    );
  END IF;

  v_recipient_count := GREATEST(0, COALESCE(v_ad.bookmark_count, 0));
  IF v_recipient_count <= 0 THEN
    SELECT EXISTS(
      SELECT 1 FROM public.ad_bookmarks WHERE ad_id = p_ad_id LIMIT 1
    ) INTO v_has_any_bookmark;

    IF NOT v_has_any_bookmark THEN
      RETURN jsonb_build_object(
        'success', false,
        'code', 'NO_BOOKMARKS',
        'error', 'No users have bookmarked this ad yet.'
      );
    END IF;
    v_recipient_count := 1;
  END IF;

  IF v_ad.last_bookmark_message_at IS NOT NULL AND v_ad.last_bookmark_message_at > v_sent_at - interval '24 hours' THEN
    v_next_allowed := v_ad.last_bookmark_message_at + interval '24 hours';
    RETURN jsonb_build_object(
      'success', false,
      'code', 'COOLDOWN_24H',
      'nextAllowedAt', v_next_allowed,
      'error', 'You can only send 1 bookmark sales message every 24 hours per ad.'
    );
  END IF;

  INSERT INTO public.ad_bookmark_messages (ad_id, advertiser_email, message, created_at)
  VALUES (p_ad_id, v_email, v_msg, v_sent_at);

  UPDATE public.addsactive
  SET
    bookmark_count = GREATEST(COALESCE(bookmark_count, 0), v_recipient_count),
    last_bookmark_message = v_msg,
    last_bookmark_message_at = v_sent_at
  WHERE id = p_ad_id;

  INSERT INTO public.ad_bookmark_latest (ad_id, advertiser_email, message, sent_at)
  VALUES (p_ad_id, v_email, v_msg, v_sent_at)
  ON CONFLICT (ad_id) DO UPDATE
  SET
    advertiser_email = EXCLUDED.advertiser_email,
    message = EXCLUDED.message,
    sent_at = EXCLUDED.sent_at
  WHERE public.ad_bookmark_latest.sent_at <= EXCLUDED.sent_at;

  RETURN jsonb_build_object(
    'success', true,
    'adId', p_ad_id,
    'message', v_msg,
    'sentAt', v_sent_at,
    'recipientCount', v_recipient_count
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.flush_bookmark_messages_batch(
  p_ad_ids UUID[],
  p_advertiser_emails TEXT[],
  p_messages TEXT[],
  p_sent_ats TIMESTAMPTZ[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total_input INTEGER := COALESCE(array_length(p_ad_ids, 1), 0);
  v_inserted INTEGER := 0;
  v_skipped INTEGER := 0;
BEGIN
  SET LOCAL statement_timeout = '6000ms';
  SET LOCAL lock_timeout = '1500ms';

  IF v_total_input = 0 THEN
    RETURN jsonb_build_object('inserted', 0, 'skipped', 0);
  END IF;

  WITH raw_inputs AS (
    SELECT
      t.ad_id,
      lower(trim(COALESCE(t.adv_email, ''))) AS advertiser_email,
      trim(COALESCE(t.msg, '')) AS message,
      COALESCE(t.sent_at, now()) AS sent_at,
      t.ord
    FROM unnest(p_ad_ids, p_advertiser_emails, p_messages, p_sent_ats) WITH ORDINALITY AS t(ad_id, adv_email, msg, sent_at, ord)
  ),
  valid_format AS (
    SELECT *
    FROM raw_inputs
    WHERE ad_id IS NOT NULL
      AND advertiser_email <> ''
      AND char_length(message) BETWEEN 1 AND 180
      AND message ~ '^[A-Za-z0-9\s.,?!''’:/()%$₦-]+$'
      AND message !~* '(//|\m(https?|ftp|www|wa\.me|t\.me|bit\.ly|tinyurl|goo\.gl|youtu\.be|linktr\.ee)\M|\m[a-z0-9-]{2,}\.[a-z]{2,}\M)'
      AND message !~* '(<[[:space:]]*script|javascript[[:space:]]*:|vbscript[[:space:]]*:|data[[:space:]]*:[[:space:]]*(text|image|application|video|audio|xml|multipart)([[:space:]]*[/;,]|$)|onerror[[:space:]]*=|onload[[:space:]]*=|--|/\*|\*/|union[[:space:]]+select|drop[[:space:]]+table|insert[[:space:]]+into|delete[[:space:]]+from|alter[[:space:]]+table|truncate[[:space:]]+table|select[[:space:]]+\*[[:space:]]+from)'
  ),
  deduped AS (
    SELECT DISTINCT ON (ad_id)
      ad_id,
      advertiser_email,
      message,
      sent_at
    FROM valid_format
    ORDER BY ad_id ASC, sent_at DESC, ord DESC
  ),
  deduped_ordered AS (
    SELECT
      d.ad_id,
      d.advertiser_email,
      d.message,
      d.sent_at
    FROM deduped d
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.email = d.advertiser_email
        AND (
          COALESCE(u.bookmark_perm_banned, false) = true
          OR (u.bookmark_restricted_until IS NOT NULL AND u.bookmark_restricted_until > now())
        )
    )
    ORDER BY d.ad_id ASC
  ),
  updated_ads AS (
    UPDATE public.addsactive a
    SET
      last_bookmark_message = d.message,
      last_bookmark_message_at = d.sent_at
    FROM deduped_ordered d
    WHERE a.id = d.ad_id
      AND lower(trim(a.user_email)) = d.advertiser_email
      AND a.completed_at IS NULL
      AND COALESCE(a.is_paused, false) = false
      AND (COALESCE(a.impressions, 0) <= 0 OR COALESCE(a.impression_count, 0) < a.impressions)
      AND (
        a.last_bookmark_message_at IS NULL
        OR a.last_bookmark_message_at <= d.sent_at - interval '24 hours'
      )
    RETURNING a.id AS ad_id, d.advertiser_email, d.message, d.sent_at
  ),
  upserted_latest AS (
    INSERT INTO public.ad_bookmark_latest (ad_id, advertiser_email, message, sent_at)
    SELECT u.ad_id, u.advertiser_email, u.message, u.sent_at
    FROM updated_ads u
    ORDER BY u.ad_id ASC
    ON CONFLICT (ad_id) DO UPDATE
    SET
      advertiser_email = EXCLUDED.advertiser_email,
      message = EXCLUDED.message,
      sent_at = EXCLUDED.sent_at
    WHERE public.ad_bookmark_latest.sent_at <= EXCLUDED.sent_at
    RETURNING ad_id
  ),
  inserted_msgs AS (
    INSERT INTO public.ad_bookmark_messages (ad_id, advertiser_email, message, created_at)
    SELECT u.ad_id, u.advertiser_email, u.message, u.sent_at
    FROM updated_ads u
    RETURNING ad_id
  )
  SELECT COUNT(*)::INTEGER
    INTO v_inserted
  FROM inserted_msgs
  WHERE ad_id IN (SELECT ad_id FROM upserted_latest);

  v_skipped := GREATEST(0, v_total_input - COALESCE(v_inserted, 0));

  RETURN jsonb_build_object(
    'inserted', COALESCE(v_inserted, 0),
    'skipped', v_skipped
  );
END;
$$;

REVOKE ALL ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.send_ad_bookmark_message_atomic(TEXT, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.flush_bookmark_messages_batch(UUID[], TEXT[], TEXT[], TIMESTAMPTZ[]) TO service_role;

COMMIT;
