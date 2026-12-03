-- Reset all Wallet PIN failed attempts and temporary lockouts across all users
-- Safe, idempotent migration (only touches rows with non-zero attempts or active lockouts).

BEGIN;

UPDATE public.users
SET wallet_pin_failed_attempts = 0,
    wallet_pin_locked_until = NULL
WHERE COALESCE(wallet_pin_failed_attempts, 0) <> 0
   OR wallet_pin_locked_until IS NOT NULL;

COMMIT;
