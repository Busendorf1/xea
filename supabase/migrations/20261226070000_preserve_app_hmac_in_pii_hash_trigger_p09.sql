-- ==============================================================================
-- Migration: Preserve App-Supplied Keyed HMAC PII Blind Hashes (P0-9)
-- Date: 2026-12-26
-- Description:
--   Updates `public.fn_enforce_user_pii_hashing()` so PostgreSQL NEVER overwrites
--   an application-computed keyed HMAC-SHA-256 `email_hash` or `phone_hash`
--   (on INSERT or UPDATE when the app supplies a new hash), while keeping the
--   legacy unkeyed SHA-256 fallback ONLY when a raw SQL write omits the hash or
--   changes `email`/`phone` without updating its hash column.
--   Does NOT add UNIQUE indexes (tracked separately under P0-11).
-- ==============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE OR REPLACE FUNCTION public.fn_enforce_user_pii_hashing()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
    v_new_phone_digits TEXT;
BEGIN
    -- Compute legacy SHA-256 email_hash ONLY when the caller did not supply one
    -- (INSERT/UPDATE with NULL/blank hash, or UPDATE changing normalized email without
    -- changing email_hash). Never clobber an app-computed keyed HMAC-SHA-256 email_hash.
    IF NEW.email IS NOT NULL AND trim(NEW.email) <> '' THEN
        IF NULLIF(trim(NEW.email_hash), '') IS NULL THEN
            NEW.email_hash := encode(digest('xea-pii-v1:' || lower(trim(NEW.email)), 'sha256'), 'hex');
        ELSIF TG_OP = 'UPDATE' THEN
            IF lower(trim(NEW.email)) IS DISTINCT FROM lower(trim(COALESCE(OLD.email, '')))
               AND NEW.email_hash IS NOT DISTINCT FROM OLD.email_hash THEN
                NEW.email_hash := encode(digest('xea-pii-v1:' || lower(trim(NEW.email)), 'sha256'), 'hex');
            END IF;
        END IF;
    END IF;

    -- Compute legacy SHA-256 phone_hash ONLY when a raw (unencrypted) non-placeholder phone
    -- containing at least one digit is written without an app-supplied phone_hash (or phone
    -- digits changed — or transitioned from ciphertext to raw — without changing phone_hash).
    -- Never clobber an app-computed keyed HMAC-SHA-256 phone_hash or hash enc:v1:/enc:v2: ciphertexts.
    IF NEW.phone IS NOT NULL
       AND trim(NEW.phone) <> ''
       AND upper(left(trim(NEW.phone), 11)) <> 'PLACEHOLDER'
       AND left(trim(NEW.phone), 7) <> 'enc:v2:'
       AND left(trim(NEW.phone), 7) <> 'enc:v1:' THEN
        v_new_phone_digits := regexp_replace(NEW.phone, '\D', '', 'g');
        IF v_new_phone_digits <> '' THEN
            IF NULLIF(trim(NEW.phone_hash), '') IS NULL THEN
                NEW.phone_hash := encode(digest('xea-phone-v1:' || v_new_phone_digits, 'sha256'), 'hex');
            ELSIF TG_OP = 'UPDATE' THEN
                IF NEW.phone_hash IS NOT DISTINCT FROM OLD.phone_hash
                   AND (
                       left(trim(COALESCE(OLD.phone, '')), 7) IN ('enc:v2:', 'enc:v1:')
                       OR v_new_phone_digits IS DISTINCT FROM regexp_replace(COALESCE(OLD.phone, ''), '\D', '', 'g')
                   ) THEN
                    NEW.phone_hash := encode(digest('xea-phone-v1:' || v_new_phone_digits, 'sha256'), 'hex');
                END IF;
            END IF;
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
