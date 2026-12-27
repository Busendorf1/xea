-- ==============================================================================
-- Migration: 20261225090000_harden_remaining_rpcs_rec15.sql
-- Purpose:   Recommendation #15 (P1 #7) — Harden remaining unhardened My Ads,
--            /seen, /click, /earn, moderation, pitch, rating, and ledger RPCs
--            via idempotent ALTER FUNCTION (zero body drift / zero regression
--            risk on existing logic).
--
-- Scope:
--   1. Explicitly required targets:
--      - public.record_user_ad_impression_atomic(uuid,text)
--      - public.consume_ad_8h_window_quota(uuid,text,text,integer,integer)
--      - public.get_campaign_moderation_counts(uuid[])
--        (Fixes Rec #11 regression: 20261225080000 replaced the function with
--        SET search_path = public, dropping pg_temp added in Rec #27.)
--   2. Additional SECURITY DEFINER RPCs missed by Rec #27 (20261223160000):
--      - public.apply_ad_rating_to_listeners(uuid,text,integer)
--        (Also lacked REVOKE ALL / GRANT EXECUTE to service_role!)
--      - public.apply_ad_rating_chunk(uuid,integer,integer,text)
--        (Also lacked REVOKE ALL / GRANT EXECUTE to service_role!)
--      - public.submit_ad_report_atomic(text,uuid,text,text,text,integer)
--      - public.request_ad_pitch_atomic(text,uuid)
--      - public.send_ad_pitch_atomic(text,uuid,text)
--      - public.apply_agent_commission_atomic(text,numeric,uuid)
--      - public.write_double_entry_ledger_pair(text,text,text,bigint,uuid,uuid,bigint,bigint,jsonb)
--      - public.check_and_update_monetization_status(text)
--      - public.deduct_wallet_atomic(text,numeric,text,text)
--      - public.refund_wallet_atomic(text,numeric,text,text)
--      - public.spend_wallet_balance_atomic(text,numeric,text,text)
--        (Recreated in 20261112230000 after 007's REVOKE loop; re-assert grants)
--      - public.refund_wallet_deduction_atomic(text,numeric,text,text)
--        (Recreated in 20261112230000 after 007's REVOKE loop; re-assert grants)
--
--   Already hardened (verified in migrations, untouched here):
--      - public.increment_user_click_progress(text,int)         [20261225060000]
--      - public.get_campaign_daily_stats_buckets(uuid[],timestamptz)      [20261225070000]
--      - public.get_campaign_daily_impression_buckets(uuid[],timestamptz) [20261225070000]
--      - public.archive_completed_ad(uuid)                      [20261225050000]
--
-- Idempotent & transaction-safe.
-- ==============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$
DECLARE
    v_spec RECORD;
BEGIN
    FOR v_spec IN
        SELECT * FROM (VALUES
            ('public.record_user_ad_impression_atomic(uuid,text)', 'public, pg_temp', '5s', '2s'),
            ('public.consume_ad_8h_window_quota(uuid,text,text,integer,integer)', 'public, pg_temp', '5s', '2s'),
            ('public.get_campaign_moderation_counts(uuid[])', 'public, pg_temp', '5s', '2s'),
            ('public.apply_ad_rating_to_listeners(uuid,text,integer)', 'public, pg_temp', '15s', '2s'),
            ('public.apply_ad_rating_chunk(uuid,integer,integer,text)', 'public, pg_temp', '15s', '2s'),
            ('public.submit_ad_report_atomic(text,uuid,text,text,text,integer)', 'public, pg_temp', '5s', '2s'),
            ('public.request_ad_pitch_atomic(text,uuid)', 'public, pg_temp', '5s', '2s'),
            ('public.send_ad_pitch_atomic(text,uuid,text)', 'public, pg_temp', '5s', '2s'),
            ('public.apply_agent_commission_atomic(text,numeric,uuid)', 'pg_catalog, public, pg_temp', '10s', '2s'),
            ('public.write_double_entry_ledger_pair(text,text,text,bigint,uuid,uuid,bigint,bigint,jsonb)', 'pg_catalog, public, pg_temp', '10s', '2s'),
            ('public.check_and_update_monetization_status(text)', 'pg_catalog, public, pg_temp', '5s', '2s'),
            ('public.deduct_wallet_atomic(text,numeric,text,text)', 'pg_catalog, public, pg_temp', '10s', '2s'),
            ('public.refund_wallet_atomic(text,numeric,text,text)', 'public, pg_temp', '10s', '2s'),
            ('public.spend_wallet_balance_atomic(text,numeric,text,text)', 'public, pg_temp', '10s', '2s'),
            ('public.refund_wallet_deduction_atomic(text,numeric,text,text)', 'public, pg_temp', '10s', '2s')
        ) AS t(sig, search_path_val, stmt_timeout, lck_timeout)
    LOOP
        IF to_regprocedure(v_spec.sig) IS NOT NULL THEN
            EXECUTE format(
                'ALTER FUNCTION %s SET search_path = %s',
                v_spec.sig,
                v_spec.search_path_val
            );
            EXECUTE format(
                'ALTER FUNCTION %s SET statement_timeout = %L',
                v_spec.sig,
                v_spec.stmt_timeout
            );
            EXECUTE format(
                'ALTER FUNCTION %s SET lock_timeout = %L',
                v_spec.sig,
                v_spec.lck_timeout
            );
            EXECUTE format(
                'REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated',
                v_spec.sig
            );
            EXECUTE format(
                'GRANT EXECUTE ON FUNCTION %s TO service_role',
                v_spec.sig
            );
        END IF;
    END LOOP;
END $$;

COMMIT;
