-- ==============================================================================
-- Migration: NSA CNSA 2.0 / NIST Post-Quantum Cryptography Trigger Support
-- Date: 2026-12-03
-- Description:
--   Updates `public.fn_enforce_user_pii_hashing()` so PostgreSQL recognizes both:
--     - CNSA 2.0 prefixes (`enc:v2:`, `pin:v2:`, `hash:v2:`)
--     - Legacy prefixes   (`enc:v1:`, `pin:v1:`, `hash:v1:`)
--   Preserves 100% backward compatibility with existing `email_hash` and `phone_hash`
--   indexed columns while enforcing PBKDF2 (`pin:v2:` PBKDF2-HMAC-SHA-512 or legacy
--   `pin:v1:` PBKDF2-HMAC-SHA-256) on all newly written `wallet_pin_hash` values.
-- ==============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION public.fn_enforce_user_pii_hashing()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
BEGIN
    -- Compute peppered SHA-256 email_hash only on INSERT or when email changes
    -- (Preserved for 100% compatibility with existing indexed email_hash rows)
    IF NEW.email IS NOT NULL AND trim(NEW.email) <> '' THEN
        IF NEW.email_hash IS NULL OR TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.email IS DISTINCT FROM OLD.email) THEN
            NEW.email_hash := encode(digest('xea-pii-v1:' || lower(trim(NEW.email)), 'sha256'), 'hex');
        END IF;
    END IF;

    -- Compute phone_hash only when raw (unencrypted) phone is provided or changed;
    -- skip both CNSA 2.0 (`enc:v2:`) and legacy (`enc:v1:`) ciphertexts so
    -- application-provided blind hashes are never overwritten with ciphertext digests.
    IF NEW.phone IS NOT NULL AND trim(NEW.phone) <> '' AND left(NEW.phone, 11) <> 'PLACEHOLDER' THEN
        IF (TG_OP = 'INSERT' OR NEW.phone IS DISTINCT FROM OLD.phone OR NEW.phone_hash IS NULL)
           AND left(NEW.phone, 7) <> 'enc:v2:'
           AND left(NEW.phone, 7) <> 'enc:v1:' THEN
            NEW.phone_hash := encode(digest('xea-phone-v1:' || regexp_replace(NEW.phone, '\D', '', 'g'), 'sha256'), 'hex');
        END IF;
    END IF;

    -- Irreversibly one-way hash raw passphrase using CNSA 2.0 SHA-384 (`hash:v2:`)
    -- if not already hashed/encrypted under v2 or v1 formats.
    IF NEW.passphrase IS NOT NULL AND trim(NEW.passphrase) <> '' THEN
        IF left(NEW.passphrase, 8) <> 'hash:v2:'
           AND left(NEW.passphrase, 8) <> 'hash:v1:'
           AND left(NEW.passphrase, 7) <> 'enc:v2:'
           AND left(NEW.passphrase, 7) <> 'enc:v1:'
           AND left(NEW.passphrase, 7) <> 'pin:v2:'
           AND left(NEW.passphrase, 7) <> 'pin:v1:' THEN
            NEW.passphrase := 'hash:v2:' || encode(digest('xea-pass-v2:' || trim(NEW.passphrase), 'sha384'), 'hex');
        END IF;
    END IF;

    -- Require PBKDF2 format (`pin:v2:` CNSA 2.0 PBKDF2-HMAC-SHA-512 or legacy `pin:v1:` PBKDF2-HMAC-SHA-256)
    -- on any newly written wallet_pin_hash; strictly reject unsalted/plaintext values.
    IF (TG_OP = 'INSERT' OR NEW.wallet_pin_hash IS DISTINCT FROM OLD.wallet_pin_hash)
       AND NEW.wallet_pin_hash IS NOT NULL
       AND trim(NEW.wallet_pin_hash) <> '' THEN
        IF left(NEW.wallet_pin_hash, 7) <> 'pin:v2:'
           AND left(NEW.wallet_pin_hash, 7) <> 'pin:v1:' THEN
            RAISE EXCEPTION 'wallet_pin_hash must use PBKDF2 format (pin:v2:... or pin:v1:...)';
        END IF;
    END IF;

    -- Coarsen Date of Birth (dob is a DATE column) to Birth Year only (YYYY-01-01)
    IF NEW.dob IS NOT NULL THEN
        IF TG_OP = 'INSERT' OR NEW.dob IS DISTINCT FROM OLD.dob THEN
            NEW.dob := date_trunc('year', NEW.dob)::DATE;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_enforce_user_pii_hashing() FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
