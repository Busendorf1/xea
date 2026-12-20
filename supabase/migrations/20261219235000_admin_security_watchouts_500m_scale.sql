-- 500M+ Scale Indexes & SQL Aggregates for Admin Security Watchouts
-- Run in Supabase SQL Editor. Uses IF NOT EXISTS so it is safe to re-run idempotently.

-- 1. Active users in last 24h watchout (used by getDbActive24hCount in securitySignals.ts)
CREATE INDEX IF NOT EXISTS idx_users_last_active_at_not_null
  ON public.users (last_active_at DESC)
  WHERE last_active_at IS NOT NULL;

-- 2. Reconciliation audit logs ordered by recency
CREATE INDEX IF NOT EXISTS idx_reconciliation_logs_created_at_desc
  ON public.system_reconciliation_logs (created_at DESC);

-- 3. Admin velocity cap DB fallback query (admin_email + created_at window)
CREATE INDEX IF NOT EXISTS idx_admin_audit_admin_created
  ON public.admin_audit_logs (admin_email, created_at DESC);

-- 4. Partial index for withdrawal payout queue management
CREATE INDEX IF NOT EXISTS idx_payments_withdrawal_status_created
  ON public.payments (status, created_at DESC)
  WHERE type = 'withdrawal';

-- 5. Partial index for P2P transfer reconciliation windows
CREATE INDEX IF NOT EXISTS idx_payments_transfers_success_created
  ON public.payments (created_at DESC)
  WHERE status = 'success' AND type IN ('transfer_sent', 'transfer_received');

-- 6. Database-side campaign aggregate RPC (replaces fetching up to 10,000 rows into Node.js)
CREATE OR REPLACE FUNCTION public.get_admin_campaign_aggregates()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_active_views bigint := 0;
  v_completed_views bigint := 0;
  v_active_clicks bigint := 0;
  v_completed_clicks bigint := 0;
  v_active_polls bigint := 0;
  v_completed_polls bigint := 0;
  v_active_fraud bigint := 0;
  v_completed_fraud bigint := 0;
  v_active_spend numeric := 0;
  v_completed_spend numeric := 0;
BEGIN
  SELECT
    COALESCE(SUM(GREATEST(0, COALESCE(impression_count, 0))), 0),
    COALESCE(SUM(
      GREATEST(0, COALESCE(clicks_website, 0)) +
      GREATEST(0, COALESCE(clicks_whatsapp, 0)) +
      GREATEST(0, COALESCE(clicks_phone, 0)) +
      GREATEST(0, COALESCE(clicks_email, 0)) +
      GREATEST(0, COALESCE(clicks_product, 0)) +
      GREATEST(0, COALESCE(clicks_ios, 0)) +
      GREATEST(0, COALESCE(clicks_android, 0)) +
      GREATEST(0, COALESCE(clicks_watch_now, 0)) +
      GREATEST(0, COALESCE(clicks_poll, 0))
    ), 0),
    COALESCE(SUM(GREATEST(GREATEST(0, COALESCE(poll_total_votes, 0)), GREATEST(0, COALESCE(clicks_poll, 0)))), 0),
    COALESCE(SUM(GREATEST(0, COALESCE(fraud_intercepted_count, 0))), 0),
    COALESCE(SUM(
      CASE WHEN COALESCE(is_admin_post, false) THEN 0
           ELSE GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))
      END
    ), 0)
  INTO v_active_views, v_active_clicks, v_active_polls, v_active_fraud, v_active_spend
  FROM public.addsactive;

  SELECT
    COALESCE(SUM(GREATEST(0, COALESCE(impression_count, 0))), 0),
    COALESCE(SUM(
      GREATEST(0, COALESCE(clicks_website, 0)) +
      GREATEST(0, COALESCE(clicks_whatsapp, 0)) +
      GREATEST(0, COALESCE(clicks_phone, 0)) +
      GREATEST(0, COALESCE(clicks_email, 0)) +
      GREATEST(0, COALESCE(clicks_product, 0)) +
      GREATEST(0, COALESCE(clicks_ios, 0)) +
      GREATEST(0, COALESCE(clicks_android, 0)) +
      GREATEST(0, COALESCE(clicks_watch_now, 0)) +
      GREATEST(0, COALESCE(clicks_poll, 0))
    ), 0),
    COALESCE(SUM(GREATEST(GREATEST(0, COALESCE(poll_total_votes, 0)), GREATEST(0, COALESCE(clicks_poll, 0)))), 0),
    COALESCE(SUM(GREATEST(0, COALESCE(fraud_intercepted_count, 0))), 0),
    COALESCE(SUM(
      CASE WHEN COALESCE(is_admin_post, false) THEN 0
           ELSE GREATEST(0, COALESCE(total_cost, 0)) + GREATEST(0, COALESCE(boosted_amount, 0))
      END
    ), 0)
  INTO v_completed_views, v_completed_clicks, v_completed_polls, v_completed_fraud, v_completed_spend
  FROM public.completed_ads;

  RETURN jsonb_build_object(
    'totalViews', v_active_views + v_completed_views,
    'totalCtaClicks', v_active_clicks + v_completed_clicks,
    'totalPollVotes', v_active_polls + v_completed_polls,
    'totalFraudIntercepted', v_active_fraud + v_completed_fraud,
    'totalAdSpend', ROUND((v_active_spend + v_completed_spend)::numeric, 2)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_admin_campaign_aggregates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_campaign_aggregates() TO service_role;
