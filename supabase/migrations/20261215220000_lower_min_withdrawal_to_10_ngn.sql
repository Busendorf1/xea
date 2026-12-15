-- ==============================================================================
-- MIGRATION: 20261215220000_lower_min_withdrawal_to_10_ngn.sql
-- Purpose: Lower default NGN withdrawal minimum in initiate_atomic_withdrawal
--          from ₦100.00 to ₦10.00 (USD users remain $1.00 = ₦1,500.00).
-- ==============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.initiate_atomic_withdrawal(
    p_email TEXT,
    p_amount NUMERIC(12, 2),
    p_min_amount NUMERIC(12, 2) DEFAULT NULL,
    p_is_admin BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user RECORD;
    v_email_clean TEXT;
    v_current_bal NUMERIC(12, 2);
    v_current_withdrawn NUMERIC(12, 2);
    v_new_bal NUMERIC(12, 2);
    v_new_withdrawn NUMERIC(12, 2);
    v_effective_min NUMERIC(12, 2);
    v_country_clean TEXT;
BEGIN
    v_email_clean := LOWER(TRIM(COALESCE(p_email, '')));

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid withdrawal amount');
    END IF;

    SELECT id, email, country, balance, withdrawal, phone, monetized, monetization_clicks, atw_tier
    INTO v_user
    FROM public.users
    WHERE LOWER(email) = v_email_clean
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'User account not found');
    END IF;

    v_country_clean := LOWER(TRIM(COALESCE(v_user.country, 'nigeria')));
    IF p_min_amount IS NOT NULL AND p_min_amount > 0 THEN
        v_effective_min := p_min_amount;
    ELSIF v_country_clean = ''
       OR v_country_clean IN ('nigeria', 'ng', 'nga', 'ngn', 'federal republic of nigeria', 'null', 'undefined', 'placeholder')
       OR v_country_clean ~* '\mnigeria\M' THEN
        v_effective_min := 10.00;
    ELSE
        -- $1 USD = ₦1,500 NGN at NGN_PER_USD = 1500
        v_effective_min := 1500.00;
    END IF;

    v_current_bal := COALESCE(v_user.balance, 0.00);
    v_current_withdrawn := COALESCE(v_user.withdrawal, 0.00);

    IF NOT p_is_admin AND v_current_bal < v_effective_min THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Minimum wallet balance required is ₦' || TO_CHAR(v_effective_min, 'FM999,999,990.00') || '. Current balance is ₦' || TO_CHAR(v_current_bal, 'FM999,999,990.00')
        );
    END IF;

    IF NOT p_is_admin AND p_amount < v_effective_min THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Minimum withdrawal amount per transaction is ₦' || TO_CHAR(v_effective_min, 'FM999,999,990.00')
        );
    END IF;

    IF p_amount > v_current_bal THEN
        RETURN jsonb_build_object(
            'success', false,
            'error', 'Insufficient available balance. Your balance is ₦' || TO_CHAR(v_current_bal, 'FM999,999,990.00')
        );
    END IF;

    v_new_bal := ROUND(v_current_bal - p_amount, 2);
    v_new_withdrawn := ROUND(v_current_withdrawn + p_amount, 2);

    UPDATE public.users
    SET balance = v_new_bal,
        withdrawal = v_new_withdrawn
    WHERE id = v_user.id;

    RETURN jsonb_build_object(
        'success', true,
        'previous_balance', v_current_bal,
        'new_balance', v_new_bal,
        'new_withdrawal', v_new_withdrawn,
        'phone', v_user.phone
    );
END;
$$;

REVOKE ALL ON FUNCTION public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.initiate_atomic_withdrawal(TEXT, NUMERIC, NUMERIC, BOOLEAN) TO service_role;

COMMIT;
