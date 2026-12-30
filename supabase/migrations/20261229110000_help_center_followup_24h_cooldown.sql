-- ==============================================================================
-- Migration: 20261229110000_help_center_followup_24h_cooldown.sql
-- Purpose:
--   Enforce at most 1 user follow-up reply per 24 hours per ticket when no
--   public admin action has occurred since the user's last follow-up reply.
--   Race-free under the existing help_tickets FOR UPDATE lock; O(1) fast-path
--   on ticket columns with a single indexed EXISTS probe only during cooldown.
-- ==============================================================================

CREATE OR REPLACE FUNCTION public.append_help_ticket_reply_atomic(
  p_ticket_id UUID,
  p_actor_type TEXT,
  p_actor_email TEXT,
  p_message TEXT,
  p_is_internal BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_actor TEXT := LOWER(TRIM(COALESCE(p_actor_type, '')));
  v_email TEXT := LOWER(TRIM(COALESCE(p_actor_email, '')));
  v_msg TEXT := TRIM(COALESCE(p_message, ''));
  v_internal BOOLEAN := COALESCE(p_is_internal, FALSE) AND v_actor = 'admin';
  v_ticket public.help_tickets%ROWTYPE;
  v_event public.help_ticket_events%ROWTYPE;
  v_old_status_norm TEXT;
  v_next_status TEXT;
  v_now TIMESTAMPTZ := NOW();
  v_has_admin_action BOOLEAN := FALSE;
  v_retry_seconds INTEGER := 0;
BEGIN
  IF v_actor NOT IN ('user', 'admin') THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_ACTOR', 'error', 'Invalid actor type.');
  END IF;
  IF v_msg = '' OR LENGTH(v_msg) > 2000 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_MESSAGE', 'error', 'Reply must be between 1 and 2000 characters.');
  END IF;

  SELECT * INTO v_ticket
  FROM public.help_tickets
  WHERE id = p_ticket_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'NOT_FOUND', 'error', 'Ticket not found.');
  END IF;

  IF v_actor = 'user' AND LOWER(TRIM(v_ticket.user_email)) <> v_email THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'NOT_FOUND', 'error', 'Ticket not found.');
  END IF;

  v_old_status_norm := LOWER(TRIM(COALESCE(v_ticket.status, '')));

  IF NOT v_internal AND v_old_status_norm = 'closed' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'TICKET_CLOSED', 'error', 'Cannot reply to a closed support ticket.');
  END IF;

  IF v_internal THEN
    -- Do not bump help_tickets.updated_at for internal staff notes (avoids leaking internal activity timing to users)
    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, 'admin', v_email, 'Support Staff', 'note',
      v_ticket.status, v_ticket.status, v_msg, TRUE, '{}'::JSONB, v_now
    )
    RETURNING * INTO v_event;

    RETURN jsonb_build_object('success', TRUE, 'ticket', to_jsonb(v_ticket), 'event', to_jsonb(v_event));
  END IF;

  IF v_actor = 'user' THEN
    -- Enforce 1 follow-up message per 24h while no public admin action has occurred.
    -- Internal notes (is_internal = TRUE) are intentionally excluded.
    IF LOWER(TRIM(COALESCE(v_ticket.last_reply_by, ''))) = 'user'
       AND v_ticket.last_reply_at IS NOT NULL
       AND v_now < v_ticket.last_reply_at + INTERVAL '24 hours'
    THEN
      IF v_ticket.replied_at IS NOT NULL AND v_ticket.replied_at > v_ticket.last_reply_at THEN
        v_has_admin_action := TRUE;
      ELSE
        SELECT EXISTS (
          SELECT 1
          FROM public.help_ticket_events e
          WHERE e.ticket_id = p_ticket_id
            AND e.is_internal = FALSE
            AND e.actor_type = 'admin'
            AND e.created_at > v_ticket.last_reply_at
        ) INTO v_has_admin_action;
      END IF;

      IF NOT v_has_admin_action THEN
        v_retry_seconds := GREATEST(
          1,
          CEIL(EXTRACT(EPOCH FROM ((v_ticket.last_reply_at + INTERVAL '24 hours') - v_now)))::INTEGER
        );
        RETURN jsonb_build_object(
          'success', FALSE,
          'code', 'FOLLOWUP_COOLDOWN',
          'retryAfterSeconds', v_retry_seconds,
          'error', 'You can send 1 follow-up message every 24 hours while waiting for support.'
        );
      END IF;
    END IF;
  END IF;

  IF v_actor = 'admin' THEN
    v_next_status := CASE
      WHEN v_old_status_norm IN ('open', 'in_progress', 'pending', 'reopened', 'replied', 'resolved') THEN 'replied'
      ELSE COALESCE(NULLIF(v_old_status_norm, ''), 'open')
    END;

    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, 'admin', v_email, 'Support Team', 'admin_reply',
      CASE WHEN v_next_status <> v_old_status_norm THEN v_ticket.status ELSE NULL END,
      v_next_status, v_msg, FALSE, '{}'::JSONB, v_now
    )
    RETURNING * INTO v_event;

    UPDATE public.help_tickets
    SET
      admin_reply = v_msg,
      replied_at = v_now,
      last_reply_at = v_now,
      last_reply_by = 'admin',
      reply_count = GREATEST(COALESCE(reply_count, 0), CASE WHEN admin_reply IS NOT NULL THEN 1 ELSE 0 END) + 1,
      status = v_next_status,
      resolved_at = CASE WHEN v_old_status_norm = 'resolved' AND v_next_status = 'replied' THEN NULL ELSE resolved_at END,
      status_updated_at = CASE WHEN v_next_status <> v_old_status_norm THEN v_now ELSE status_updated_at END,
      updated_at = v_now,
      assigned_admin_email = COALESCE(assigned_admin_email, NULLIF(v_email, ''))
    WHERE id = p_ticket_id
    RETURNING * INTO v_ticket;
  ELSE
    v_next_status := CASE
      WHEN v_old_status_norm = 'resolved' THEN 'reopened'
      WHEN v_old_status_norm IN ('replied', 'pending') THEN 'open'
      ELSE COALESCE(NULLIF(v_old_status_norm, ''), 'open')
    END;

    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, 'user', v_email, 'User', 'user_reply',
      CASE WHEN v_next_status <> v_old_status_norm THEN v_ticket.status ELSE NULL END,
      v_next_status, v_msg, FALSE, '{}'::JSONB, v_now
    )
    RETURNING * INTO v_event;

    UPDATE public.help_tickets
    SET
      status = v_next_status,
      resolved_at = CASE WHEN v_next_status IN ('open', 'reopened') THEN NULL ELSE resolved_at END,
      status_updated_at = CASE WHEN v_next_status <> v_old_status_norm THEN v_now ELSE status_updated_at END,
      last_reply_at = v_now,
      last_reply_by = 'user',
      reply_count = GREATEST(COALESCE(reply_count, 0), CASE WHEN admin_reply IS NOT NULL THEN 1 ELSE 0 END) + 1,
      updated_at = v_now
    WHERE id = p_ticket_id
    RETURNING * INTO v_ticket;
  END IF;

  RETURN jsonb_build_object('success', TRUE, 'ticket', to_jsonb(v_ticket), 'event', to_jsonb(v_event));
END;
$$;

REVOKE ALL ON FUNCTION public.append_help_ticket_reply_atomic(UUID, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.append_help_ticket_reply_atomic(UUID, TEXT, TEXT, TEXT, BOOLEAN) TO service_role;
