-- ==============================================================================
-- Migration: 20261229080000_help_center_reply_status_and_archival_window.sql
-- Purpose:
--   1. Normalize v_ticket.status via LOWER(TRIM(COALESCE(..., ''))) in
--      public.append_help_ticket_reply_atomic() so legacy uppercase rows never
--      produce spurious status_change transitions or stamp status_updated_at.
--   2. Add public.help_ticket_archival_skips (ON DELETE CASCADE) so
--      public.delete_resolved_help_tickets() never gets stalled when 50+ old
--      closed tickets exceed the 5,000-event inline archival cap.
-- ==============================================================================

-- 1. Normalized status comparisons in append_help_ticket_reply_atomic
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

-- 2. Skip-marker table for oversized (>5,000 events) closed tickets (GDPR cascade safe)
CREATE TABLE IF NOT EXISTS public.help_ticket_archival_skips (
  ticket_id UUID PRIMARY KEY REFERENCES public.help_tickets(id) ON DELETE CASCADE,
  reason TEXT NOT NULL DEFAULT 'events_gt_5000',
  skipped_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.help_ticket_archival_skips ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.help_ticket_archival_skips FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.help_ticket_archival_skips TO service_role;

-- 3. delete_resolved_help_tickets(): record >5,000-event tickets in skip table
--    so repeated cron runs never stall re-scanning the same ancient tickets.
CREATE OR REPLACE FUNCTION public.delete_resolved_help_tickets()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '365 days';
  v_deleted INTEGER := 0;
  v_batch_id UUID := gen_random_uuid();
  v_has_events BOOLEAN := (to_regclass('public.help_ticket_events') IS NOT NULL);
  v_cand public.help_tickets%ROWTYPE;
  v_event_count INTEGER := 0;
  v_related_rows JSONB;
BEGIN
  IF to_regclass('public.help_tickets') IS NULL THEN
    RETURN 0;
  END IF;

  IF v_has_events THEN
    FOR v_cand IN
      SELECT ht.*
      FROM public.help_tickets ht
      WHERE ht.status = 'closed'
        AND ht.resolved_at IS NOT NULL
        AND ht.resolved_at < v_cutoff
        AND NOT EXISTS (
          SELECT 1
          FROM public.help_ticket_archival_skips s
          WHERE s.ticket_id = ht.id
        )
      ORDER BY ht.resolved_at ASC, ht.id ASC
      LIMIT 200
      FOR UPDATE OF ht SKIP LOCKED
    LOOP
      EXIT WHEN v_deleted >= 50;

      SELECT COUNT(*)
      INTO v_event_count
      FROM (
        SELECT 1
        FROM public.help_ticket_events ec
        WHERE ec.ticket_id = v_cand.id
        LIMIT 5001
      ) ev_cap;

      IF v_event_count > 5000 THEN
        INSERT INTO public.help_ticket_archival_skips (ticket_id, reason, skipped_at)
        VALUES (v_cand.id, 'events_gt_5000', NOW())
        ON CONFLICT (ticket_id) DO NOTHING;
        CONTINUE;
      END IF;

      SELECT COALESCE(
        (
          SELECT jsonb_build_array(
            jsonb_build_object(
              'table', 'help_ticket_events',
              'rows', jsonb_agg(to_jsonb(ev) ORDER BY ev.created_at ASC, ev.id ASC)
            )
          )
          FROM (
            SELECT *
            FROM public.help_ticket_events e
            WHERE e.ticket_id = v_cand.id
            ORDER BY e.created_at ASC, e.id ASC
            LIMIT 5000
          ) ev
          HAVING COUNT(*) > 0
        ),
        '[]'::JSONB
      )
      INTO v_related_rows;

      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, related_rows, restore_mode, deleted_by, reason
      ) VALUES (
        v_batch_id,
        'cron_resolved_ticket',
        'help_tickets',
        v_cand.id::text,
        NULLIF(lower(trim(COALESCE(v_cand.user_email, ''))), ''),
        left(COALESCE(NULLIF(trim(v_cand.subject), ''), 'Help Ticket ' || v_cand.id::text), 140),
        to_jsonb(v_cand),
        v_related_rows,
        'insert',
        'rpc:delete_resolved_help_tickets',
        'Archived closed support ticket (>365d retention)'
      );

      DELETE FROM public.help_tickets WHERE id = v_cand.id;
      v_deleted := v_deleted + 1;
    END LOOP;
  ELSE
    WITH doomed AS (
      SELECT *
      FROM public.help_tickets
      WHERE status = 'closed'
        AND resolved_at IS NOT NULL
        AND resolved_at < v_cutoff
      ORDER BY resolved_at ASC, id ASC
      LIMIT 50
      FOR UPDATE SKIP LOCKED
    ),
    archived AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, related_rows, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_resolved_ticket',
        'help_tickets',
        d.id::text,
        NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
        left(COALESCE(NULLIF(trim(d.subject), ''), 'Help Ticket ' || d.id::text), 140),
        to_jsonb(d),
        '[]'::JSONB,
        'insert',
        'rpc:delete_resolved_help_tickets',
        'Archived closed support ticket (>365d retention)'
      FROM doomed d
      RETURNING source_id
    )
    DELETE FROM public.help_tickets t
    USING archived a
    WHERE t.id = a.source_id::uuid;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
  END IF;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_resolved_help_tickets() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_resolved_help_tickets() TO service_role;

NOTIFY pgrst, 'reload schema';
