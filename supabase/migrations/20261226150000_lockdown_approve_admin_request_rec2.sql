-- ==============================================================================
-- MIGRATION: 20261226150000_lockdown_approve_admin_request_rec2.sql
-- Purpose (Web Admin Audit — Recommendation #2):
--   1. Enforce DB-level maker != checker CHECK constraints on
--      public.pending_admin_requests for both approved_by and rejected_by
--      (using NOT VALID so historical rows never block deployment while all
--      new writes are strictly enforced).
--   2. Replace public.approve_admin_request(TEXT, UUID):
--        - Hardened SECURITY DEFINER config:
--            SET search_path = pg_catalog, public, pg_temp
--            SET statement_timeout = '10s'
--            SET lock_timeout = '2s'
--        - Strictly enforces maker != checker (requested_by <> approver) for
--          ALL action types.
--        - Strictly verifies approver holds an active row in
--          public.admin_roles (fail-closed; no hardcoded emails).
--        - Permanently disables action_type = 'balance_adjustment' so no
--          admin role can mutate public.users.balance directly without
--          double-entry ledger_entries + wallet_atomic_ops.
--        - Locks down action_type = 'unpause_circuit_breaker' to active
--          L4_SUPER_ADMIN and requires execution through the coordinated
--          Redis + system_controls dual-auth unpause workflow (never marks
--          EXECUTED in isolation without unpausing Redis + system_controls).
--        - Enforces L3_FINANCE_RISK / L4_SUPER_ADMIN RBAC and amount/payload
--          integrity bounds for action_type = 'transfer_reversal' (transfers
--          > ₦500,000 require L4_SUPER_ADMIN, matching TIER_3_TRIPLE_APPROVAL_NGN).
--        - Re-asserts REVOKE ALL FROM PUBLIC, anon, authenticated and
--          GRANT EXECUTE TO service_role.
--
-- Idempotent: Safe to run multiple times.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ------------------------------------------------------------------------------
-- 1. DB-level Maker != Checker Constraints on public.pending_admin_requests
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF to_regclass('public.pending_admin_requests') IS NOT NULL THEN
        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = 'chk_pending_admin_req_maker_ne_approver'
              AND conrelid = 'public.pending_admin_requests'::regclass
        ) THEN
            ALTER TABLE public.pending_admin_requests
                ADD CONSTRAINT chk_pending_admin_req_maker_ne_approver
                CHECK (
                    approved_by IS NULL
                    OR (
                        NULLIF(TRIM(approved_by), '') IS NOT NULL
                        AND LOWER(TRIM(approved_by)) <> LOWER(TRIM(requested_by))
                    )
                ) NOT VALID;
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM pg_constraint
            WHERE conname = 'chk_pending_admin_req_maker_ne_rejector'
              AND conrelid = 'public.pending_admin_requests'::regclass
        ) THEN
            ALTER TABLE public.pending_admin_requests
                ADD CONSTRAINT chk_pending_admin_req_maker_ne_rejector
                CHECK (
                    rejected_by IS NULL
                    OR (
                        NULLIF(TRIM(rejected_by), '') IS NOT NULL
                        AND LOWER(TRIM(rejected_by)) <> LOWER(TRIM(requested_by))
                    )
                ) NOT VALID;
        END IF;
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. Locked-down public.approve_admin_request(TEXT, UUID)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.approve_admin_request(
    p_approving_admin_email TEXT,
    p_request_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET statement_timeout = '10s'
SET lock_timeout = '2s'
AS $$
DECLARE
    v_admin_clean TEXT;
    v_req RECORD;
    v_approver_role TEXT;
    v_approver_active BOOLEAN := FALSE;
    v_target_ref TEXT;
    v_payload_ref TEXT;
    v_payload_amount_raw TEXT;
    v_payload_amount NUMERIC(15,2);
    v_orig_payment RECORD;
    v_orig_amount NUMERIC(15,2);
    v_req_amount NUMERIC(15,2);
    v_exec_res JSONB;
    v_affected_emails TEXT[] := ARRAY[]::TEXT[];
    v_updated_id UUID;
BEGIN
    v_admin_clean := LOWER(TRIM(COALESCE(p_approving_admin_email, '')));

    IF v_admin_clean = '' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Approving admin email is required');
    END IF;

    IF p_request_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Request ID is required');
    END IF;

    -- Fail-closed RBAC lookup against active public.admin_roles.
    -- Order by is_active ASC so any deactivated duplicate row (differing only in case/whitespace) fails closed.
    SELECT ar.role, ar.is_active
    INTO v_approver_role, v_approver_active
    FROM public.admin_roles ar
    WHERE LOWER(TRIM(ar.email)) = v_admin_clean
    ORDER BY COALESCE(ar.is_active, FALSE) ASC, (ar.email = v_admin_clean) DESC, ar.updated_at DESC
    LIMIT 1;

    IF NOT FOUND OR COALESCE(v_approver_active, FALSE) = FALSE THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Forbidden: Approving admin does not hold an active admin role'
        );
    END IF;

    SELECT * INTO v_req
    FROM public.pending_admin_requests
    WHERE id = p_request_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Pending admin request not found');
    END IF;

    IF v_req.status IS DISTINCT FROM 'PENDING' THEN
        RETURN jsonb_build_object('success', false, 'error', 'Request is already ' || COALESCE(v_req.status, 'UNKNOWN'));
    END IF;

    -- Maker != Checker (Four-Eyes Rule) enforced unconditionally across ALL action types
    IF NULLIF(TRIM(COALESCE(v_req.requested_by, '')), '') IS NULL THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Invalid administrative request: missing requester identity'
        );
    END IF;

    IF LOWER(TRIM(v_req.requested_by)) = v_admin_clean THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Dual authorization violation: You cannot approve your own administrative request'
        );
    END IF;

    IF v_req.action_type = 'balance_adjustment' THEN
        -- Permanently disabled: matches HTTP 403 policy on POST /api/admin/users
        -- and POST /api/admin/requests. Never mutate public.users.balance directly
        -- without double-entry ledger_entries + wallet_atomic_ops.
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Manual wallet balance adjustments are permanently disabled for security.'
        );

    ELSIF v_req.action_type = 'unpause_circuit_breaker' THEN
        -- Only L4_SUPER_ADMIN may approve circuit-breaker unpause requests.
        -- Even for L4, refuse direct SQL-only execution so pending_admin_requests
        -- cannot be marked EXECUTED without coordinating Redis + system_controls.
        IF v_approver_role IS DISTINCT FROM 'L4_SUPER_ADMIN' THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Forbidden: L4_SUPER_ADMIN role is required to approve unpause_circuit_breaker requests'
            );
        END IF;

        RETURN jsonb_build_object(
            'success', false,
            'error', 'unpause_circuit_breaker must be executed via the coordinated dual-auth unpause workflow (Redis + system_controls)'
        );

    ELSIF v_req.action_type = 'transfer_reversal' THEN
        -- Enforce transfers:reverse permission equivalent (L3_FINANCE_RISK or L4_SUPER_ADMIN)
        IF COALESCE(v_approver_role, '') NOT IN ('L3_FINANCE_RISK', 'L4_SUPER_ADMIN') THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Forbidden: L3_FINANCE_RISK or L4_SUPER_ADMIN role is required to approve transfer reversals'
            );
        END IF;

        v_target_ref := NULLIF(TRIM(COALESCE(v_req.target_identifier, '')), '');
        IF v_target_ref IS NULL THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Invalid transfer reversal request: missing target transfer reference'
            );
        END IF;

        -- Prevent request payload/target tampering
        v_payload_ref := NULLIF(TRIM(COALESCE(v_req.payload->>'reference', '')), '');
        IF v_payload_ref IS NOT NULL AND v_payload_ref <> v_target_ref THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Invalid transfer reversal request: payload reference does not match target identifier'
            );
        END IF;

        v_req_amount := ROUND(COALESCE(v_req.amount_naira, 0)::NUMERIC, 2);
        IF v_req_amount < 0 THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Invalid transfer reversal request: amount cannot be negative'
            );
        END IF;

        SELECT id, amount, user_email, status, type
        INTO v_orig_payment
        FROM public.payments
        WHERE reference = v_target_ref
          AND type = 'transfer_sent'
          AND status = 'success'
        LIMIT 1;

        IF NOT FOUND THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Original successful transfer record not found for reference: ' || v_target_ref
            );
        END IF;

        v_orig_amount := ROUND(COALESCE(v_orig_payment.amount, 0)::NUMERIC, 2);
        IF v_orig_amount <= 0 THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Invalid original transfer amount for reference: ' || v_target_ref
            );
        END IF;

        IF v_req_amount > 0 AND ABS(v_req_amount - v_orig_amount) > 0.01 THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Transfer reversal request amount does not match original transfer record'
            );
        END IF;

        v_payload_amount_raw := NULLIF(TRIM(COALESCE(v_req.payload->>'amount_naira', '')), '');
        IF v_payload_amount_raw IS NOT NULL THEN
            IF v_payload_amount_raw !~ '^\d+(\.\d+)?$' THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'error', 'Invalid transfer reversal request: malformed payload amount_naira'
                );
            END IF;
            v_payload_amount := ROUND(v_payload_amount_raw::NUMERIC, 2);
            IF ABS(v_payload_amount - v_orig_amount) > 0.01 THEN
                RETURN jsonb_build_object(
                    'success', false,
                    'error', 'Transfer reversal payload amount does not match original transfer record'
                );
            END IF;
        END IF;

        -- High-value bound (matches TIER_3_TRIPLE_APPROVAL_NGN = ₦500,000)
        IF v_orig_amount > 500000.00 AND v_approver_role IS DISTINCT FROM 'L4_SUPER_ADMIN' THEN
            RETURN jsonb_build_object(
                'success', false,
                'error', 'Forbidden: Transfer reversals above ₦500,000 require L4_SUPER_ADMIN approval'
            );
        END IF;

        v_exec_res := public.reverse_user_transfer(
            v_admin_clean,
            v_target_ref,
            'Dual-Approved [Req by ' || v_req.requested_by || ']: ' || COALESCE(v_req.reason, '')
        );

        IF COALESCE((v_exec_res->>'success')::BOOLEAN, FALSE) = FALSE THEN
            RETURN v_exec_res;
        END IF;

        IF NULLIF(TRIM(COALESCE(v_exec_res->>'sender_email', '')), '') IS NOT NULL THEN
            v_affected_emails := array_append(v_affected_emails, LOWER(TRIM(v_exec_res->>'sender_email')));
        END IF;
        IF NULLIF(TRIM(COALESCE(v_exec_res->>'recipient_email', '')), '') IS NOT NULL THEN
            v_affected_emails := array_append(v_affected_emails, LOWER(TRIM(v_exec_res->>'recipient_email')));
        END IF;

    ELSE
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Unsupported administrative action type: ' || COALESCE(v_req.action_type, 'NULL')
        );
    END IF;

    UPDATE public.pending_admin_requests
    SET status = 'EXECUTED',
        approved_by = v_admin_clean,
        updated_at = NOW()
    WHERE id = p_request_id
      AND status = 'PENDING'
      AND LOWER(TRIM(requested_by)) <> v_admin_clean
    RETURNING id INTO v_updated_id;

    IF v_updated_id IS NULL THEN
        -- Abort transaction so reverse_user_transfer changes cannot commit without EXECUTED state
        RAISE EXCEPTION 'Failed to finalize pending admin request % (concurrent modification or maker-checker violation)', p_request_id;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'action_type', v_req.action_type,
        'affected_emails', to_jsonb(v_affected_emails),
        'message', 'Administrative action approved and successfully executed'
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 3. Lock Down EXECUTE Permissions to service_role ONLY
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.approve_admin_request(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_admin_request(TEXT, UUID) TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
