-- ==============================================================================
-- Admin Market & Financial Intelligence Telemetry
-- 1. Per-user CTA click tracking table (`ad_cta_clicks`)
-- 2. Dwell/focus seconds & earned totals on `ad_impressions`
-- 3. Lock-free telemetry RPCs & partial analytics indexes on `payments`
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.ad_cta_clicks (
    id BIGSERIAL PRIMARY KEY,
    ad_id UUID NOT NULL,
    user_email TEXT NOT NULL,
    click_type TEXT NOT NULL,
    click_count INT NOT NULL DEFAULT 1,
    first_clicked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_clicked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_ad_cta_clicks_ad_user_type UNIQUE (ad_id, user_email, click_type)
);

CREATE INDEX IF NOT EXISTS idx_ad_cta_clicks_ad_last
    ON public.ad_cta_clicks (ad_id, last_clicked_at DESC);

CREATE INDEX IF NOT EXISTS idx_ad_cta_clicks_user_last
    ON public.ad_cta_clicks (user_email, last_clicked_at DESC);

ALTER TABLE public.ad_cta_clicks ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.ad_cta_clicks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ad_cta_clicks TO service_role;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'ad_cta_clicks' AND policyname = 'ad_cta_clicks_service_role_all'
    ) THEN
        CREATE POLICY ad_cta_clicks_service_role_all
            ON public.ad_cta_clicks
            FOR ALL
            TO service_role
            USING (true)
            WITH CHECK (true);
    END IF;
END $$;

ALTER TABLE IF EXISTS public.ad_impressions
    ADD COLUMN IF NOT EXISTS total_focus_seconds INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS total_earned NUMERIC(12,2) NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_ad_impressions_ad_focus
    ON public.ad_impressions (ad_id, total_earned DESC, total_focus_seconds DESC);

CREATE INDEX IF NOT EXISTS idx_payments_type_status_created
    ON public.payments (type, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payments_meta_ad_id
    ON public.payments ((metadata->>'ad_id'))
    WHERE type IN ('earning', 'earn', 'ad_earning', 'poll_earning');

CREATE OR REPLACE FUNCTION public.record_ad_cta_click_atomic(
    p_ad_id UUID,
    p_user_email TEXT,
    p_click_type TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_click_type TEXT := lower(trim(COALESCE(p_click_type, 'product_cta')));
BEGIN
    IF p_ad_id IS NULL OR v_email = '' THEN
        RETURN;
    END IF;
    IF v_click_type = '' THEN
        v_click_type := 'product_cta';
    END IF;

    INSERT INTO public.ad_cta_clicks (
        ad_id, user_email, click_type, click_count, first_clicked_at, last_clicked_at
    )
    VALUES (
        p_ad_id, v_email, v_click_type, 1, now(), now()
    )
    ON CONFLICT (ad_id, user_email, click_type) DO UPDATE
    SET
        click_count = public.ad_cta_clicks.click_count + 1,
        last_clicked_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.record_ad_cta_click_atomic(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ad_cta_click_atomic(UUID, TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.record_ad_impression_telemetry(
    p_ad_id UUID,
    p_user_email TEXT,
    p_focus_seconds INT DEFAULT 0,
    p_earned_delta NUMERIC DEFAULT 0
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_email TEXT := lower(trim(COALESCE(p_user_email, '')));
    v_focus INT := GREATEST(0, LEAST(120, COALESCE(p_focus_seconds, 0)));
    v_earned NUMERIC(12,2) := GREATEST(0, COALESCE(p_earned_delta, 0));
BEGIN
    IF p_ad_id IS NULL OR v_email = '' THEN
        RETURN;
    END IF;

    UPDATE public.ad_impressions
    SET
        total_focus_seconds = COALESCE(total_focus_seconds, 0) + v_focus,
        total_earned = ROUND(COALESCE(total_earned, 0) + v_earned, 2),
        last_viewed_at = COALESCE(last_viewed_at, now())
    WHERE ad_id = p_ad_id AND lower(user_email) = v_email;

    IF NOT FOUND THEN
        INSERT INTO public.ad_impressions (
            ad_id, user_email, view_count, today_view_count, last_viewed_at, total_focus_seconds, total_earned
        )
        VALUES (
            p_ad_id, v_email, 1, 1, now(), v_focus, v_earned
        )
        ON CONFLICT DO NOTHING;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.record_ad_impression_telemetry(UUID, TEXT, INT, NUMERIC) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_ad_impression_telemetry(UUID, TEXT, INT, NUMERIC) TO service_role;
