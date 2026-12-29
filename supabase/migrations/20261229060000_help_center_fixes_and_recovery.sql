-- ==============================================================================
-- Help Center Audit Fixes & History Recovery (Forward Migration)
-- 1. Enforces canonical HELP_CATEGORIES allowlist in create_help_ticket_atomic.
-- 2. Fixes update_help_ticket_status_atomic:
--    - Supports clearing resolution_note via empty string '' (NULL leaves it unchanged).
--    - Avoids duplicate public status_change events when status & note are unchanged.
--    - Logs internal event when clearing a resolution_note without status change.
-- 3. Removes unbounded full-table scan fallback in get_help_ticket_status_counts()
--    (returns O(1) pg_class.reltuples estimate with degraded=true when uninitialized).
-- 4. Adds help_ticket_events to restore_recovery_trash_item() v_allowed_tables
--    (preserving Step 6 tombstone/rejoin/forfeiture/search_path hardening verbatim).
-- 5. Preserves help_ticket_events in recovery_trash.related_rows inside
--    delete_resolved_help_tickets() (skipping tickets with >5000 events so history
--    is never silently truncated).
-- ==============================================================================

-- 1. create_help_ticket_atomic with canonical HELP_CATEGORIES allowlist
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
  v_category_raw TEXT := TRIM(COALESCE(p_category, ''));
  v_category TEXT := NULL;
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

  v_category := CASE LOWER(v_category_raw)
    WHEN 'account issue' THEN 'Account Issue'
    WHEN 'ad or highlight problem' THEN 'Ad or Highlight Problem'
    WHEN 'payment / earnings' THEN 'Payment / Earnings'
    WHEN 'suspended account' THEN 'Suspended Account'
    WHEN 'bug report' THEN 'Bug Report'
    WHEN 'collaboration' THEN 'Collaboration'
    WHEN 'information request' THEN 'Information Request'
    WHEN 'other' THEN 'Other'
    ELSE NULL
  END;

  IF v_category IS NULL THEN
    RETURN jsonb_build_object('success', FALSE, 'code', 'INVALID_CATEGORY', 'error', 'Select a valid category.');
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
          v_category, v_priority, TRIM(p_subject), TRIM(p_message),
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
    jsonb_build_object('category', v_category, 'priority', v_priority, 'client_type', v_client),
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

-- 2. update_help_ticket_status_atomic: allow clearing resolution_note with ''
--    and skip duplicate status_change events when unchanged.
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
  v_old_status_norm TEXT;
  v_old_priority TEXT;
  v_old_assignee TEXT;
  v_old_note TEXT;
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
  v_old_status_norm := LOWER(TRIM(COALESCE(v_old_status, '')));
  v_old_priority := v_ticket.priority;
  v_old_assignee := v_ticket.assigned_admin_email;
  v_old_note := NULLIF(TRIM(COALESCE(v_ticket.resolution_note, '')), '');

  UPDATE public.help_tickets
  SET
    status = COALESCE(v_status, status),
    priority = COALESCE(v_priority, priority),
    assigned_admin_email = CASE WHEN p_assigned_admin_email IS NOT NULL THEN v_assignee ELSE assigned_admin_email END,
    -- Never let a user reopen reason overwrite or clear the admin's prior resolution_note.
    -- For admin/system: NULL leaves unchanged; '' clears to NULL; non-empty updates.
    resolution_note = CASE
      WHEN v_actor <> 'user' AND p_resolution_note IS NOT NULL THEN v_note
      ELSE resolution_note
    END,
    resolved_at = CASE
      WHEN v_status IN ('resolved', 'closed') THEN
        CASE
          WHEN v_old_status_norm = v_status AND resolved_at IS NOT NULL THEN resolved_at
          ELSE v_now
        END
      WHEN v_status IN ('open', 'in_progress', 'pending', 'replied', 'reopened') THEN NULL
      ELSE resolved_at
    END,
    status_updated_at = CASE WHEN v_status IS NOT NULL AND v_status <> v_old_status_norm THEN v_now ELSE status_updated_at END,
    updated_at = v_now
  WHERE id = p_ticket_id
  RETURNING * INTO v_ticket;

  IF v_status IS NOT NULL AND v_status <> v_old_status_norm THEN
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
  ELSIF v_actor <> 'user' AND p_resolution_note IS NOT NULL AND v_note IS DISTINCT FROM v_old_note THEN
    IF v_note IS NOT NULL THEN
      -- Only log a public status_change event when the resolution note actually changed to a new non-empty value
      INSERT INTO public.help_ticket_events (
        ticket_id, actor_type, actor_email, actor_label, event_type,
        from_status, to_status, message, is_internal, metadata, created_at
      ) VALUES (
        p_ticket_id, v_actor, NULLIF(v_email, ''),
        CASE WHEN v_actor = 'admin' THEN 'Support Team' ELSE 'System' END,
        'status_change', v_old_status, v_ticket.status, v_note, FALSE, '{}'::JSONB, v_now
      );
    ELSE
      -- Clearing a note logs an internal audit event rather than a blank public entry
      INSERT INTO public.help_ticket_events (
        ticket_id, actor_type, actor_email, actor_label, event_type,
        from_status, to_status, message, is_internal, metadata, created_at
      ) VALUES (
        p_ticket_id, v_actor, NULLIF(v_email, ''),
        CASE WHEN v_actor = 'admin' THEN 'Support Team' ELSE 'System' END,
        'status_change', v_old_status, v_ticket.status, 'Resolution note cleared', TRUE,
        jsonb_build_object('note_cleared', TRUE), v_now
      );
    END IF;
  END IF;

  IF v_priority IS NOT NULL AND v_priority <> LOWER(TRIM(COALESCE(v_old_priority, 'normal'))) THEN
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

  IF p_assigned_admin_email IS NOT NULL AND COALESCE(v_assignee, '') <> LOWER(TRIM(COALESCE(v_old_assignee, ''))) THEN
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
    'statusChanged', (v_status IS NOT NULL AND v_status <> v_old_status_norm)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.update_help_ticket_status_atomic(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_help_ticket_status_atomic(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;

-- 3. get_help_ticket_status_counts: never run unbounded full-table scan when uninitialized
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
  v_est_total BIGINT := 0;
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

  -- Uninitialized shard counter: use O(1) pg_class.reltuples estimate instead of full-table scan.
  -- Run public.rebuild_help_ticket_status_counts() during a maintenance window to populate exact shards.
  SELECT GREATEST(0, COALESCE(c.reltuples::BIGINT, 0))
  INTO v_est_total
  FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relname = 'help_tickets'
  LIMIT 1;

  RETURN jsonb_build_object(
    'open', 0,
    'in_progress', 0,
    'pending', 0,
    'replied', 0,
    'resolved', 0,
    'closed', 0,
    'reopened', 0,
    'total', COALESCE(v_est_total, 0),
    'degraded', TRUE,
    'source', 'estimate_uninitialized'
  );
EXCEPTION
  WHEN query_canceled OR lock_not_available THEN
    RETURN jsonb_build_object(
      'open', 0, 'in_progress', 0, 'pending', 0, 'replied', 0,
      'resolved', 0, 'closed', 0, 'reopened', 0, 'total', 0,
      'degraded', TRUE,
      'source', 'degraded_timeout'
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_help_ticket_status_counts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_help_ticket_status_counts() TO service_role;

-- Safe bounded one-time initialization: only auto-rebuild inline on small tables (<= 50k est. rows)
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
    NULL;
END;
$$;

-- 4. Allow restoring archived help_ticket_events rows alongside help_tickets
CREATE OR REPLACE FUNCTION public.restore_recovery_trash_item(
  p_trash_id UUID,
  p_admin_email TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_item public.recovery_trash%ROWTYPE;
  v_clean_row JSONB;
  v_email TEXT;
  v_rel JSONB;
  v_rel_table TEXT;
  v_has_resolved_forfeiture BOOLEAN := FALSE;
  v_allowed_tables CONSTANT TEXT[] := ARRAY[
    'adds', 'addsactive', 'completed_ads', 'addscompleted',
    'news', 'newsactive', 'users', 'help_tickets', 'help_ticket_events',
    'notifications', 'global_announcements', 'read_announcements',
    'bidded_ads', 'bidded_highlights', 'ad_reports',
    'ad_bookmarks', 'ad_bookmark_messages', 'ad_bookmark_latest',
    'successful_ads', 'unsuccessful_ads', 'archived_ads',
    'referrals', 'blocked_ads', 'blocked_advertisers',
    'completed_ads_ratings', 'forfeited_balances',
    'newsletter_subscribers', 'affiliate_yield_shards', 'ad_impressions'
  ];
BEGIN
  SET LOCAL statement_timeout = '10s';
  SET LOCAL lock_timeout = '3s';

  SELECT *
  INTO v_item
  FROM public.recovery_trash
  WHERE id = p_trash_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Recovery item not found');
  END IF;

  IF v_item.restored_at IS NOT NULL THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'This item was already restored',
      'restoredAt', v_item.restored_at
    );
  END IF;

  -- Permanent erasure policy: deactivated/deleted users, bans & dormancy forfeitures CANNOT be restored
  IF v_item.action_type IN (
    'user_deactivate',
    'admin_delete_user',
    'account_deactivation',
    'account_deactivation_asset',
    'cron_dormancy_forfeiture',
    'report_ban_advertiser'
  )
  OR (v_item.source_table = 'users' AND v_item.restore_mode <> 'update_fields') THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'PERMANENT_ERASURE_NON_RESTORABLE',
      'error', 'Account deactivation and permanent deletion records cannot be restored or un-pseudonymised.'
    );
  END IF;

  IF NOT (v_item.source_table = ANY(v_allowed_tables)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Unsupported source_table: ' || v_item.source_table);
  END IF;

  IF to_regclass('public.' || v_item.source_table) IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'Target table does not exist: ' || v_item.source_table);
  END IF;

  v_email := NULLIF(lower(trim(COALESCE(v_item.user_email, v_item.row_data->>'email', v_item.row_data->>'user_email', ''))), '');

  -- Do not restore assets for a permanently deactivated user
  IF v_email IS NOT NULL AND to_regclass('public.deactivated_users') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.deactivated_users du WHERE lower(trim(du.email)) = v_email AND (du.rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned'))) THEN
    RETURN jsonb_build_object(
      'success', false,
      'code', 'ACCOUNT_PERMANENTLY_DELETED',
      'error', 'Cannot restore records for a permanently deleted account.'
    );
  END IF;

  IF v_email IS NOT NULL AND to_regclass('public.forfeited_balances') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM public.forfeited_balances
      WHERE lower(trim(user_email)) = v_email
        AND status = 'RESOLVED'
    ) INTO v_has_resolved_forfeiture;
  END IF;

  IF v_item.restore_mode = 'update_fields' AND v_item.source_table = 'users' THEN
    -- Reversible non-deletion field rollback only (e.g. 30-day monetization reset)
    v_clean_row := v_item.row_data;
    UPDATE public.users
    SET
      monetized = COALESCE(v_clean_row->>'monetized', monetized),
      monetized_at = COALESCE(NULLIF(v_clean_row->>'monetized_at', '')::timestamptz, monetized_at),
      monetization_clicks = COALESCE(NULLIF(v_clean_row->>'monetization_clicks', '')::integer, monetization_clicks),
      atw_tier = COALESCE(NULLIF(v_clean_row->>'atw_tier', ''), atw_tier),
      attention_worth_score = COALESCE(NULLIF(v_clean_row->>'attention_worth_score', '')::numeric, attention_worth_score),
      balance = CASE
        WHEN v_has_resolved_forfeiture THEN balance
        ELSE COALESCE(NULLIF(v_clean_row->>'balance', '')::numeric, balance)
      END,
      ad_account_status = COALESCE(NULLIF(v_clean_row->>'ad_account_status', ''), ad_account_status),
      ad_ban_until = CASE
        WHEN v_clean_row ? 'ad_ban_until' THEN NULLIF(v_clean_row->>'ad_ban_until', '')::timestamptz
        ELSE ad_ban_until
      END,
      ad_ban_reason = CASE
        WHEN v_clean_row ? 'ad_ban_reason' THEN NULLIF(v_clean_row->>'ad_ban_reason', '')
        ELSE ad_ban_reason
      END,
      last_active_at = GREATEST(COALESCE(last_active_at, now()), now())
    WHERE id::text = v_item.source_id
       OR (v_email IS NOT NULL AND lower(trim(email)) = v_email);
  ELSE
    v_clean_row := v_item.row_data - '_recovery_ledger_pseudonym';
    EXECUTE format(
      'INSERT INTO public.%I SELECT (jsonb_populate_record(NULL::public.%I, $1)).* ON CONFLICT DO NOTHING',
      v_item.source_table,
      v_item.source_table
    ) USING v_clean_row;
  END IF;

  IF jsonb_typeof(v_item.related_rows) = 'array' AND jsonb_array_length(v_item.related_rows) > 0 THEN
    FOR v_rel IN SELECT * FROM jsonb_array_elements(v_item.related_rows) LOOP
      v_rel_table := COALESCE(v_rel->>'table', '');
      IF v_rel_table = ANY(v_allowed_tables) AND v_rel_table <> 'users' AND to_regclass('public.' || v_rel_table) IS NOT NULL THEN
        IF jsonb_typeof(v_rel->'rows') = 'array' AND jsonb_array_length(v_rel->'rows') > 0 THEN
          EXECUTE format(
            'INSERT INTO public.%I SELECT * FROM jsonb_populate_recordset(NULL::public.%I, $1) ON CONFLICT DO NOTHING',
            v_rel_table,
            v_rel_table
          ) USING v_rel->'rows';
        END IF;
      END IF;
    END LOOP;
  END IF;

  UPDATE public.recovery_trash
  SET restored_at = now(),
      restored_by = COALESCE(NULLIF(lower(trim(p_admin_email)), ''), 'admin')
  WHERE id = v_item.id;

  RETURN jsonb_build_object(
    'success', true,
    'id', v_item.id,
    'batchId', v_item.batch_id,
    'sourceTable', v_item.source_table,
    'sourceId', v_item.source_id,
    'userEmail', v_email,
    'balanceZeroedDueToResolvedForfeiture', v_has_resolved_forfeiture,
    'storageObjects', COALESCE(v_item.storage_objects, '[]'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.restore_recovery_trash_item(UUID, TEXT) TO service_role;

-- 5. Preserve help_ticket_events in recovery_trash.related_rows during 365-day archival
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
BEGIN
  IF to_regclass('public.help_tickets') IS NOT NULL THEN
    IF v_has_events THEN
      WITH doomed AS (
        SELECT ht.*
        FROM public.help_tickets ht
        WHERE ht.status = 'closed'
          AND ht.resolved_at IS NOT NULL
          AND ht.resolved_at < v_cutoff
          AND (
            SELECT COUNT(*)
            FROM (
              SELECT 1
              FROM public.help_ticket_events ec
              WHERE ec.ticket_id = ht.id
              LIMIT 5001
            ) ev_cap
          ) <= 5000
        ORDER BY ht.resolved_at ASC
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
          COALESCE(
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
                WHERE e.ticket_id = d.id
                ORDER BY e.created_at ASC, e.id ASC
                LIMIT 5000
              ) ev
              HAVING COUNT(*) > 0
            ),
            '[]'::JSONB
          ),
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
    ELSE
      WITH doomed AS (
        SELECT *
        FROM public.help_tickets
        WHERE status = 'closed'
          AND resolved_at IS NOT NULL
          AND resolved_at < v_cutoff
        ORDER BY resolved_at ASC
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
  END IF;

  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_resolved_help_tickets() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_resolved_help_tickets() TO service_role;

NOTIFY pgrst, 'reload schema';
