-- ==============================================================================
-- Help Center 500M+ Scale, Status Lifecycle & Append-Only Audit History
-- 1. Expands public.help_tickets with lifecycle, priority, idempotency, metadata,
--    reference_code, reply counters, client_type, and preferred_language.
-- 2. Adds append-only public.help_ticket_events (ON DELETE CASCADE for GDPR).
-- 3. Adds keyset, partial, unique-idempotency, and BRIN indexes for 500M+ scale.
-- 4. Provides atomic SECURITY DEFINER RPCs for create, reply, status update,
--    and bounded status counts.
-- 5. Extends delete_resolved_help_tickets() retention from 24h to 365 days so
--    complaint history remains intact (still archived to recovery_trash and
--    still hard-deleted immediately upon GDPR account deactivation).
-- ==============================================================================

-- 1. Ensure help_tickets columns exist (additive, zero table rewrite)
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS user_id UUID;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS assigned_admin_email TEXT;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS resolution_note TEXT;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS last_reply_at TIMESTAMPTZ;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS last_reply_by TEXT;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS reply_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS client_type TEXT NOT NULL DEFAULT 'web';
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS preferred_language TEXT;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS idempotency_key TEXT;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS reference_code TEXT;
ALTER TABLE public.help_tickets ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::JSONB;

-- Replace any narrower legacy status/priority constraints safely
DO $$
DECLARE
  v_con RECORD;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'help_tickets'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ~* '(status|priority|client_type|last_reply_by)'
  LOOP
    EXECUTE format('ALTER TABLE public.help_tickets DROP CONSTRAINT IF EXISTS %I', v_con.conname);
  END LOOP;
END;
$$;

ALTER TABLE public.help_tickets
  ADD CONSTRAINT help_tickets_status_check
  CHECK (status IN ('open', 'in_progress', 'pending', 'replied', 'resolved', 'closed', 'reopened')) NOT VALID;

ALTER TABLE public.help_tickets
  ADD CONSTRAINT help_tickets_priority_check
  CHECK (priority IN ('low', 'normal', 'high', 'urgent')) NOT VALID;

ALTER TABLE public.help_tickets
  ADD CONSTRAINT help_tickets_client_type_check
  CHECK (client_type IN ('web', 'ios', 'android')) NOT VALID;

ALTER TABLE public.help_tickets
  ADD CONSTRAINT help_tickets_last_reply_by_check
  CHECK (last_reply_by IS NULL OR last_reply_by IN ('user', 'admin', 'system')) NOT VALID;

-- Harden RLS on help_tickets (service_role API & Edge Functions only)
ALTER TABLE public.help_tickets ENABLE ROW LEVEL SECURITY;

-- 2. Append-only ticket history table (normalized for 500M+ scale)
CREATE TABLE IF NOT EXISTS public.help_ticket_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES public.help_tickets(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'admin', 'system')),
  actor_email TEXT,
  actor_label TEXT,
  event_type TEXT NOT NULL CHECK (
    event_type IN (
      'created',
      'status_change',
      'admin_reply',
      'user_reply',
      'priority_change',
      'assigned',
      'note',
      'reopened',
      'resolved',
      'closed'
    )
  ),
  from_status TEXT,
  to_status TEXT,
  message TEXT,
  is_internal BOOLEAN NOT NULL DEFAULT FALSE,
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.help_ticket_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.help_ticket_events FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.help_ticket_events TO service_role;

-- 3. 500M+ Scale Indexes
--    Existing-table indexes on `public.help_tickets` live in standalone
--    non-transactional `20261228140100_help_center_concurrent_indexes.sql`
--    using CREATE [UNIQUE] INDEX CONCURRENTLY.
--    Indexes below target the brand-new empty `public.help_ticket_events` table.
CREATE INDEX IF NOT EXISTS idx_help_ticket_events_ticket_created -- ci:allow-blocking-index (new empty table)
  ON public.help_ticket_events (ticket_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_help_ticket_events_ticket_public -- ci:allow-blocking-index (new empty table)
  ON public.help_ticket_events (ticket_id, created_at ASC, id ASC)
  WHERE is_internal = FALSE;

CREATE INDEX IF NOT EXISTS idx_help_ticket_events_created_brin -- ci:allow-blocking-index (new empty table)
  ON public.help_ticket_events USING brin (created_at);

-- 4. Atomic Ticket Creation RPC (idempotent + initial history event)
CREATE OR REPLACE FUNCTION public.create_help_ticket_atomic(
  p_user_email TEXT,
  p_name TEXT,
  p_username TEXT,
  p_category TEXT,
  p_priority TEXT,
  p_subject TEXT,
  p_message TEXT,
  p_client_type TEXT DEFAULT 'web',
  p_preferred_language TEXT DEFAULT NULL,
  p_idempotency_key TEXT DEFAULT NULL,
  p_metadata JSONB DEFAULT '{}'::JSONB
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
  v_idem TEXT := NULLIF(TRIM(COALESCE(p_idempotency_key, '')), '');
  v_priority TEXT := LOWER(TRIM(COALESCE(p_priority, 'normal')));
  v_client TEXT := LOWER(TRIM(COALESCE(p_client_type, 'web')));
  v_lang TEXT := NULLIF(TRIM(COALESCE(p_preferred_language, '')), '');
  v_user_id UUID := NULL;
  v_existing public.help_tickets%ROWTYPE;
  v_ticket public.help_tickets%ROWTYPE;
  v_ref TEXT;
  v_now TIMESTAMPTZ := NOW();
  v_recent_count INTEGER := 0;
BEGIN
  IF v_email = '' THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_EMAIL', 'error', 'Valid account email is required.');
  END IF;

  IF TRIM(COALESCE(p_category, '')) = '' OR LENGTH(TRIM(COALESCE(p_category, ''))) > 80 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_CATEGORY', 'error', 'Valid category (1-80 chars) is required.');
  END IF;

  IF LENGTH(TRIM(COALESCE(p_subject, ''))) < 3 OR LENGTH(TRIM(COALESCE(p_subject, ''))) > 150 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_SUBJECT', 'error', 'Subject must be between 3 and 150 characters.');
  END IF;

  IF LENGTH(TRIM(COALESCE(p_message, ''))) < 1 OR LENGTH(TRIM(COALESCE(p_message, ''))) > 2000 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_MESSAGE', 'error', 'Message must be between 1 and 2000 characters.');
  END IF;

  IF v_priority NOT IN ('low', 'normal', 'high', 'urgent') THEN
    v_priority := 'normal';
  END IF;

  IF v_client NOT IN ('web', 'ios', 'android') THEN
    v_client := 'web';
  END IF;

  IF v_lang IS NOT NULL AND (
    LENGTH(v_lang) < 2
    OR LENGTH(v_lang) > 16
    OR v_lang !~ '^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?$'
  ) THEN
    v_lang := NULL;
  END IF;

  -- Idempotency fast path
  IF v_idem IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.help_tickets
    WHERE LOWER(user_email) = v_email AND idempotency_key = v_idem
    LIMIT 1;
    IF FOUND THEN
      RETURN jsonb_build_object(
        'success', TRUE,
        'deduplicated', TRUE,
        'ticket', to_jsonb(v_existing)
      );
    END IF;
  END IF;

  -- DB backstop anti-spam cap: max 5 new tickets in 24h per user
  SELECT COUNT(*) INTO v_recent_count
  FROM (
    SELECT 1
    FROM public.help_tickets
    WHERE LOWER(user_email) = v_email
      AND created_at >= (v_now - INTERVAL '24 hours')
    LIMIT 6
  ) recent_q;

  IF v_recent_count >= 5 THEN
    RETURN jsonb_build_object(
      'success', FALSE,
      'code', 'RATE_LIMIT',
      'error', 'Daily ticket limit reached. Please reply to an existing open request or try again later.'
    );
  END IF;

  IF to_regclass('public.users') IS NOT NULL THEN
    SELECT id INTO v_user_id
    FROM public.users
    WHERE LOWER(email) = v_email
    LIMIT 1;
  END IF;

  -- 12 hex chars (48 bits = 281T namespace) avoids 32-bit birthday collisions at 500M+ tickets
  v_ref := 'SUP-' || UPPER(SUBSTRING(REPLACE(gen_random_uuid()::TEXT, '-', '') FROM 1 FOR 12));

  DECLARE
    v_attempt INTEGER := 0;
  BEGIN
    LOOP
      v_attempt := v_attempt + 1;
      BEGIN
        INSERT INTO public.help_tickets (
          user_id, user_email, name, username, category, priority, subject, message,
          status, status_updated_at, updated_at, reply_count, client_type,
          preferred_language, idempotency_key, reference_code, metadata, created_at
        ) VALUES (
          v_user_id, v_email, NULLIF(TRIM(COALESCE(p_name, '')), ''),
          NULLIF(TRIM(COALESCE(p_username, '')), ''),
          TRIM(p_category), v_priority, TRIM(p_subject), TRIM(p_message),
          'open', v_now, v_now, 0, v_client,
          v_lang, v_idem, v_ref, COALESCE(p_metadata, '{}'::JSONB), v_now
        )
        RETURNING * INTO v_ticket;
        EXIT;
      EXCEPTION WHEN unique_violation THEN
        IF v_idem IS NOT NULL THEN
          SELECT * INTO v_existing
          FROM public.help_tickets
          WHERE LOWER(user_email) = v_email AND idempotency_key = v_idem
          LIMIT 1;
          IF FOUND THEN
            RETURN jsonb_build_object(
              'success', TRUE,
              'deduplicated', TRUE,
              'ticket', to_jsonb(v_existing)
            );
          END IF;
        END IF;
        IF v_attempt >= 3 THEN
          RAISE;
        END IF;
        v_ref := 'SUP-' || UPPER(SUBSTRING(REPLACE(gen_random_uuid()::TEXT, '-', '') FROM 1 FOR 12));
      END;
    END LOOP;
  END;

  INSERT INTO public.help_ticket_events (
    ticket_id, actor_type, actor_email, actor_label, event_type,
    from_status, to_status, message, is_internal, metadata, created_at
  ) VALUES (
    v_ticket.id, 'user', v_email, COALESCE(NULLIF(TRIM(COALESCE(p_username, '')), ''), 'User'),
    'created', NULL, 'open', TRIM(p_message), FALSE,
    jsonb_build_object('category', TRIM(p_category), 'priority', v_priority, 'client_type', v_client),
    v_now
  );

  RETURN jsonb_build_object(
    'success', TRUE,
    'deduplicated', FALSE,
    'ticket', to_jsonb(v_ticket)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_help_ticket_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_help_ticket_atomic(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, JSONB) TO service_role;

-- 5. Atomic Reply RPC (supports user follow-up and admin reply + history log)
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

  IF NOT v_internal AND LOWER(v_ticket.status) = 'closed' THEN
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
      WHEN LOWER(v_ticket.status) IN ('open', 'in_progress', 'pending', 'reopened', 'replied', 'resolved') THEN 'replied'
      ELSE v_ticket.status
    END;

    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, 'admin', v_email, 'Support Team', 'admin_reply',
      CASE WHEN v_next_status <> v_ticket.status THEN v_ticket.status ELSE NULL END,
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
      resolved_at = CASE WHEN LOWER(v_ticket.status) = 'resolved' AND v_next_status = 'replied' THEN NULL ELSE resolved_at END,
      status_updated_at = CASE WHEN v_next_status <> v_ticket.status THEN v_now ELSE status_updated_at END,
      updated_at = v_now,
      assigned_admin_email = COALESCE(assigned_admin_email, NULLIF(v_email, ''))
    WHERE id = p_ticket_id
    RETURNING * INTO v_ticket;
  ELSE
    v_next_status := CASE
      WHEN LOWER(v_ticket.status) = 'resolved' THEN 'reopened'
      WHEN LOWER(v_ticket.status) IN ('replied', 'pending') THEN 'open'
      ELSE v_ticket.status
    END;

    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, 'user', v_email, 'User', 'user_reply',
      CASE WHEN v_next_status <> v_ticket.status THEN v_ticket.status ELSE NULL END,
      v_next_status, v_msg, FALSE, '{}'::JSONB, v_now
    )
    RETURNING * INTO v_event;

    UPDATE public.help_tickets
    SET
      status = v_next_status,
      resolved_at = CASE WHEN v_next_status IN ('open', 'reopened') THEN NULL ELSE resolved_at END,
      status_updated_at = CASE WHEN v_next_status <> v_ticket.status THEN v_now ELSE status_updated_at END,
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

-- 6. Atomic Status / Priority / Assignment Update RPC
CREATE OR REPLACE FUNCTION public.update_help_ticket_status_atomic(
  p_ticket_id UUID,
  p_actor_type TEXT,
  p_actor_email TEXT,
  p_new_status TEXT DEFAULT NULL,
  p_priority TEXT DEFAULT NULL,
  p_assigned_admin_email TEXT DEFAULT NULL,
  p_resolution_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $$
DECLARE
  v_actor TEXT := LOWER(TRIM(COALESCE(p_actor_type, 'admin')));
  v_email TEXT := LOWER(TRIM(COALESCE(p_actor_email, '')));
  v_status TEXT := NULLIF(LOWER(TRIM(COALESCE(p_new_status, ''))), '');
  v_priority TEXT := NULLIF(LOWER(TRIM(COALESCE(p_priority, ''))), '');
  v_assignee TEXT := NULLIF(LOWER(TRIM(COALESCE(p_assigned_admin_email, ''))), '');
  v_note TEXT := NULLIF(TRIM(COALESCE(p_resolution_note, '')), '');
  v_ticket public.help_tickets%ROWTYPE;
  v_old_status TEXT;
  v_old_priority TEXT;
  v_old_assignee TEXT;
  v_event_type TEXT;
  v_now TIMESTAMPTZ := NOW();
BEGIN
  IF v_actor NOT IN ('user', 'admin', 'system') THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_ACTOR', 'error', 'Invalid actor type.');
  END IF;
  IF v_status IS NOT NULL AND v_status NOT IN ('open', 'in_progress', 'pending', 'replied', 'resolved', 'closed', 'reopened') THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_STATUS', 'error', 'Invalid ticket status.');
  END IF;
  IF v_priority IS NOT NULL AND v_priority NOT IN ('low', 'normal', 'high', 'urgent') THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_PRIORITY', 'error', 'Invalid ticket priority.');
  END IF;
  IF v_note IS NOT NULL AND LENGTH(v_note) > 1000 THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_NOTE', 'error', 'Note cannot exceed 1000 characters.');
  END IF;

  SELECT * INTO v_ticket
  FROM public.help_tickets
  WHERE id = p_ticket_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'NOT_FOUND', 'error', 'Ticket not found.');
  END IF;

  IF v_actor = 'user' THEN
    IF LOWER(TRIM(v_ticket.user_email)) <> v_email THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'NOT_FOUND', 'error', 'Ticket not found.');
    END IF;
    -- Use IS DISTINCT FROM so NULL p_new_status cannot bypass the check; check raw p_assigned_admin_email so '' cannot unassign
    IF v_status IS DISTINCT FROM 'reopened' OR v_priority IS NOT NULL OR p_assigned_admin_email IS NOT NULL THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'FORBIDDEN', 'error', 'Users may only reopen their own resolved or closed tickets.');
    END IF;
    IF LOWER(v_ticket.status) NOT IN ('resolved', 'closed') THEN
      RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_TRANSITION', 'error', 'Only resolved or closed tickets can be reopened.');
    END IF;
  END IF;

  v_old_status := v_ticket.status;
  v_old_priority := v_ticket.priority;
  v_old_assignee := v_ticket.assigned_admin_email;

  UPDATE public.help_tickets
  SET
    status = COALESCE(v_status, status),
    priority = COALESCE(v_priority, priority),
    assigned_admin_email = CASE WHEN p_assigned_admin_email IS NOT NULL THEN v_assignee ELSE assigned_admin_email END,
    -- Never let a user reopen reason overwrite the admin's prior resolution_note
    resolution_note = CASE WHEN v_actor <> 'user' AND v_note IS NOT NULL THEN v_note ELSE resolution_note END,
    resolved_at = CASE
      WHEN v_status IN ('resolved', 'closed') THEN v_now
      WHEN v_status IN ('open', 'in_progress', 'pending', 'replied', 'reopened') THEN NULL
      ELSE resolved_at
    END,
    status_updated_at = CASE WHEN v_status IS NOT NULL AND v_status <> v_old_status THEN v_now ELSE status_updated_at END,
    updated_at = v_now
  WHERE id = p_ticket_id
  RETURNING * INTO v_ticket;

  IF v_status IS NOT NULL AND v_status <> v_old_status THEN
    v_event_type := CASE
      WHEN v_status = 'reopened' THEN 'reopened'
      WHEN v_status = 'resolved' THEN 'resolved'
      WHEN v_status = 'closed' THEN 'closed'
      ELSE 'status_change'
    END;
    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, v_actor, NULLIF(v_email, ''),
      CASE WHEN v_actor = 'admin' THEN 'Support Team' WHEN v_actor = 'user' THEN 'User' ELSE 'System' END,
      v_event_type, v_old_status, v_status, v_note, FALSE, '{}'::JSONB, v_now
    );
  ELSIF v_actor <> 'user' AND v_note IS NOT NULL THEN
    -- Log resolution/status note changes even when status itself stayed unchanged
    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, v_actor, NULLIF(v_email, ''),
      CASE WHEN v_actor = 'admin' THEN 'Support Team' ELSE 'System' END,
      'status_change', v_old_status, v_ticket.status, v_note, FALSE, '{}'::JSONB, v_now
    );
  END IF;

  IF v_priority IS NOT NULL AND v_priority <> COALESCE(v_old_priority, 'normal') THEN
    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, v_actor, NULLIF(v_email, ''), 'Support Team',
      'priority_change', v_ticket.status, v_ticket.status,
      'Priority changed from ' || COALESCE(v_old_priority, 'normal') || ' to ' || v_priority,
      TRUE, jsonb_build_object('from_priority', COALESCE(v_old_priority, 'normal'), 'to_priority', v_priority),
      v_now
    );
  END IF;

  IF p_assigned_admin_email IS NOT NULL AND COALESCE(v_assignee, '') <> COALESCE(v_old_assignee, '') THEN
    INSERT INTO public.help_ticket_events (
      ticket_id, actor_type, actor_email, actor_label, event_type,
      from_status, to_status, message, is_internal, metadata, created_at
    ) VALUES (
      p_ticket_id, v_actor, NULLIF(v_email, ''), 'Support Team',
      'assigned', v_ticket.status, v_ticket.status,
      CASE WHEN v_assignee IS NULL THEN 'Ticket unassigned' ELSE 'Assigned to ' || v_assignee END,
      TRUE, jsonb_build_object('assigned_to', v_assignee),
      v_now
    );
  END IF;

  RETURN jsonb_build_object(
    'success', TRUE,
    'ticket', to_jsonb(v_ticket),
    'previousStatus', v_old_status,
    'statusChanged', (v_status IS NOT NULL AND v_status <> v_old_status)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_help_ticket_status_atomic(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_help_ticket_status_atomic(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- 7. Sharded O(1) Status Counts Rollup + RPC (avoids full-table scan at 500M+ rows)
CREATE TABLE IF NOT EXISTS public.help_ticket_status_counts (
  bucket SMALLINT NOT NULL CHECK (bucket >= 0 AND bucket < 16),
  status TEXT NOT NULL,
  cnt BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (bucket, status)
);

CREATE TABLE IF NOT EXISTS public.help_ticket_status_counts_state (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  initialized BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.help_ticket_status_counts_state (id, initialized, updated_at)
VALUES (1, FALSE, NOW())
ON CONFLICT (id) DO NOTHING;

ALTER TABLE public.help_ticket_status_counts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.help_ticket_status_counts_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.help_ticket_status_counts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.help_ticket_status_counts_state FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.help_ticket_status_counts TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.help_ticket_status_counts_state TO service_role;

CREATE OR REPLACE FUNCTION public.apply_help_ticket_status_count_delta(
  p_bucket SMALLINT,
  p_status TEXT,
  p_delta BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_st TEXT := LOWER(TRIM(COALESCE(p_status, 'open')));
BEGIN
  IF v_st NOT IN ('open', 'in_progress', 'pending', 'replied', 'resolved', 'closed', 'reopened') THEN
    v_st := 'open';
  END IF;
  INSERT INTO public.help_ticket_status_counts (bucket, status, cnt, updated_at)
  VALUES (p_bucket, v_st, GREATEST(0, p_delta), NOW())
  ON CONFLICT (bucket, status) DO UPDATE
    SET cnt = GREATEST(0, public.help_ticket_status_counts.cnt + p_delta),
        updated_at = NOW();
END;
$$;

REVOKE ALL ON FUNCTION public.apply_help_ticket_status_count_delta(SMALLINT, TEXT, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_help_ticket_status_count_delta(SMALLINT, TEXT, BIGINT) TO service_role;

CREATE OR REPLACE FUNCTION public.trg_help_ticket_status_counts_fn()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_ready BOOLEAN := FALSE;
  v_bucket SMALLINT;
BEGIN
  SELECT initialized INTO v_ready
  FROM public.help_ticket_status_counts_state
  WHERE id = 1;

  IF NOT COALESCE(v_ready, FALSE) THEN
    RETURN COALESCE(NEW, OLD);
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_bucket := (ABS(HASHTEXT(NEW.id::TEXT)) % 16)::SMALLINT;
    PERFORM public.apply_help_ticket_status_count_delta(v_bucket, NEW.status, 1);
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    v_bucket := (ABS(HASHTEXT(OLD.id::TEXT)) % 16)::SMALLINT;
    PERFORM public.apply_help_ticket_status_count_delta(v_bucket, OLD.status, -1);
    RETURN OLD;
  ELSIF TG_OP = 'UPDATE' THEN
    IF LOWER(COALESCE(OLD.status, 'open')) IS DISTINCT FROM LOWER(COALESCE(NEW.status, 'open')) THEN
      v_bucket := (ABS(HASHTEXT(NEW.id::TEXT)) % 16)::SMALLINT;
      PERFORM public.apply_help_ticket_status_count_delta(v_bucket, OLD.status, -1);
      PERFORM public.apply_help_ticket_status_count_delta(v_bucket, NEW.status, 1);
    END IF;
    RETURN NEW;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

REVOKE ALL ON FUNCTION public.trg_help_ticket_status_counts_fn() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_help_ticket_status_counts ON public.help_tickets;
CREATE TRIGGER trg_help_ticket_status_counts
  AFTER INSERT OR UPDATE OF status OR DELETE ON public.help_tickets
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_help_ticket_status_counts_fn();

CREATE OR REPLACE FUNCTION public.rebuild_help_ticket_status_counts()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '30s'
SET lock_timeout = '2s'
AS $$
BEGIN
  -- Serialize rebuild so concurrent writers cannot double-apply deltas
  LOCK TABLE public.help_tickets IN SHARE MODE;

  DELETE FROM public.help_ticket_status_counts;

  INSERT INTO public.help_ticket_status_counts (bucket, status, cnt, updated_at)
  SELECT
    (ABS(HASHTEXT(id::TEXT)) % 16)::SMALLINT AS bucket,
    CASE
      WHEN LOWER(TRIM(COALESCE(status, 'open'))) IN ('open', 'in_progress', 'pending', 'replied', 'resolved', 'closed', 'reopened')
        THEN LOWER(TRIM(COALESCE(status, 'open')))
      ELSE 'open'
    END AS norm_status,
    COUNT(*)::BIGINT,
    NOW()
  FROM public.help_tickets
  GROUP BY 1, 2;

  INSERT INTO public.help_ticket_status_counts_state (id, initialized, updated_at)
  VALUES (1, TRUE, NOW())
  ON CONFLICT (id) DO UPDATE SET initialized = TRUE, updated_at = NOW();

  RETURN jsonb_build_object('success', TRUE, 'initialized', TRUE);
EXCEPTION
  WHEN query_canceled OR lock_not_available THEN
    RETURN jsonb_build_object('success', FALSE, 'initialized', FALSE, 'degraded', TRUE);
END;
$$;

REVOKE ALL ON FUNCTION public.rebuild_help_ticket_status_counts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rebuild_help_ticket_status_counts() TO service_role;

-- One-time bounded initialization on small tables (<= 50k est. rows); large tables stay initialized=FALSE until operator runs rebuild RPC
DO $$
DECLARE
  v_is_ready BOOLEAN := FALSE;
  v_est_rows BIGINT := 0;
BEGIN
  SELECT initialized INTO v_is_ready
  FROM public.help_ticket_status_counts_state
  WHERE id = 1;

  IF NOT COALESCE(v_is_ready, FALSE) THEN
    SELECT GREATEST(0, COALESCE(c.reltuples::BIGINT, 0))
    INTO v_est_rows
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'help_tickets'
    LIMIT 1;

    IF COALESCE(v_est_rows, 0) <= 50000 THEN
      PERFORM public.rebuild_help_ticket_status_counts();
    END IF;
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    -- Keep initialized=FALSE safely; never corrupt counters with partial data
    NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.get_help_ticket_status_counts()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '1s'
AS $$
DECLARE
  v_ready BOOLEAN := FALSE;
  v_result JSONB;
BEGIN
  SELECT initialized INTO v_ready
  FROM public.help_ticket_status_counts_state
  WHERE id = 1;

  IF COALESCE(v_ready, FALSE) THEN
    SELECT jsonb_build_object(
      'open', COALESCE(SUM(cnt) FILTER (WHERE status = 'open'), 0),
      'in_progress', COALESCE(SUM(cnt) FILTER (WHERE status = 'in_progress'), 0),
      'pending', COALESCE(SUM(cnt) FILTER (WHERE status = 'pending'), 0),
      'replied', COALESCE(SUM(cnt) FILTER (WHERE status = 'replied'), 0),
      'resolved', COALESCE(SUM(cnt) FILTER (WHERE status = 'resolved'), 0),
      'closed', COALESCE(SUM(cnt) FILTER (WHERE status = 'closed'), 0),
      'reopened', COALESCE(SUM(cnt) FILTER (WHERE status = 'reopened'), 0),
      'total', COALESCE(SUM(cnt), 0)
    )
    INTO v_result
    FROM public.help_ticket_status_counts;

    RETURN COALESCE(
      v_result,
      jsonb_build_object(
        'open', 0, 'in_progress', 0, 'pending', 0, 'replied', 0,
        'resolved', 0, 'closed', 0, 'reopened', 0, 'total', 0
      )
    );
  END IF;

  -- Fallback when shard counter is not yet initialized (e.g. migration skipped initial lock on huge table)
  SELECT jsonb_build_object(
    'open', COUNT(*) FILTER (WHERE status = 'open'),
    'in_progress', COUNT(*) FILTER (WHERE status = 'in_progress'),
    'pending', COUNT(*) FILTER (WHERE status = 'pending'),
    'replied', COUNT(*) FILTER (WHERE status = 'replied'),
    'resolved', COUNT(*) FILTER (WHERE status = 'resolved'),
    'closed', COUNT(*) FILTER (WHERE status = 'closed'),
    'reopened', COUNT(*) FILTER (WHERE status = 'reopened'),
    'total', COUNT(*)
  )
  INTO v_result
  FROM public.help_tickets;

  RETURN COALESCE(
    v_result,
    jsonb_build_object(
      'open', 0, 'in_progress', 0, 'pending', 0, 'replied', 0,
      'resolved', 0, 'closed', 0, 'reopened', 0, 'total', 0
    )
  );
EXCEPTION
  WHEN query_canceled OR lock_not_available THEN
    RETURN jsonb_build_object(
      'open', 0, 'in_progress', 0, 'pending', 0, 'replied', 0,
      'resolved', 0, 'closed', 0, 'reopened', 0, 'total', 0,
      'degraded', TRUE
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_help_ticket_status_counts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_help_ticket_status_counts() TO service_role;

-- 8. Preserve ticket history: only archive closed tickets older than 365 days
--    (replaces destructive 24-hour wipe while keeping bounded cold archival).
CREATE OR REPLACE FUNCTION public.delete_resolved_help_tickets()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '5s'
SET lock_timeout = '1500ms'
AS $$
DECLARE
  v_cutoff TIMESTAMPTZ := NOW() - INTERVAL '365 days';
  v_deleted INTEGER := 0;
  v_batch_id UUID := gen_random_uuid();
BEGIN
  IF to_regclass('public.help_tickets') IS NOT NULL THEN
    WITH doomed AS (
      SELECT *
      FROM public.help_tickets
      WHERE status = 'closed'
        AND resolved_at IS NOT NULL
        AND resolved_at < v_cutoff
      ORDER BY resolved_at ASC
      LIMIT 500
      FOR UPDATE SKIP LOCKED
    ),
    archived AS (
      INSERT INTO public.recovery_trash (
        batch_id, action_type, source_table, source_id, user_email, title,
        row_data, restore_mode, deleted_by, reason
      )
      SELECT
        v_batch_id,
        'cron_resolved_ticket',
        'help_tickets',
        d.id::text,
        NULLIF(lower(trim(COALESCE(d.user_email, ''))), ''),
        left(COALESCE(NULLIF(trim(d.subject), ''), 'Help Ticket ' || d.id::text), 140),
        to_jsonb(d),
        'insert',
        'rpc:delete_resolved_help_tickets',
        'Archived closed support ticket (>365d retention)'
      FROM doomed d
      RETURNING source_id
    )
    DELETE FROM public.help_tickets t
    USING archived a
    WHERE t.id::text = a.source_id;
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
  END IF;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_resolved_help_tickets() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_resolved_help_tickets() TO service_role;

NOTIFY pgrst, 'reload schema';
