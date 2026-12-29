-- ============================================================================
-- Migration: 20261224000000_fix_boost_spend_double_counting_rec1.sql
-- Purpose (Recommendation #1 / P0 #1):
--   Eliminate boost spend double-counting across ads and highlights using the
--   canonical single-source-of-truth invariant:
--     - total_cost     = base (initial, pre-boost) funded budget (0 for admin)
--     - boosted_amount = cumulative boost spend added on top (0 for admin)
--     - total_spend    = total_cost + boosted_amount (0 for admin)
--
--   1. Update DB budget-guard triggers (`guard_newsactive_bid_paid_budget` &
--      `guard_addsactive_cpi_paid_budget`) to validate `total_cost + boosted_amount`.
--   2. Update `public.archive_completed_ad(UUID)` to preserve `is_boosted`,
--      `boosted_amount`, `boosted_at`, `is_bidded`, `bid_price` when archiving.
--   3. Ensure `public.campaign_insights.boosted_amount` column exists.
--   4. Run a safe, conservative, fully idempotent backfill (recorded in
--      `public._migration_rec1_boost_backfill`) to separate previously-mutated
--      boost spend out of `total_cost` into `boosted_amount`.
--
--   DEPLOY ORDER: Apply this migration to Supabase BEFORE deploying updated
--   Web/Edge boost writers, because prior triggers only checked `total_cost`.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Highlight budget-guard trigger: check (total_cost + boosted_amount)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_newsactive_bid_paid_budget()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_days NUMERIC;
    v_funded_total NUMERIC;
    v_bid_price NUMERIC;
    v_max_funded_daily NUMERIC;
BEGIN
    IF COALESCE(NEW.is_admin_post, FALSE) = TRUE THEN
        RETURN NEW;
    END IF;

    v_days := GREATEST(1, LEAST(90, COALESCE(NEW.campaign_days, 1)));
    v_funded_total := GREATEST(0, COALESCE(NEW.total_cost, 0))
                    + GREATEST(0, COALESCE(NEW.boosted_amount, 0));
    v_bid_price := COALESCE(NEW.bid_price, 0);

    IF v_bid_price > 0 THEN
        -- Allow ₦1.00 rounding slack for currency conversions and amortization rounding
        v_max_funded_daily := ROUND((v_funded_total / v_days)::NUMERIC, 4) + 1.00;
        IF v_bid_price > v_max_funded_daily THEN
            RAISE EXCEPTION 'HIGHLIGHT_BID_EXCEEDS_PAID_BUDGET: bid_price (%) exceeds funded daily budget ((total_cost % + boosted_amount %) / days % = %)',
                v_bid_price, COALESCE(NEW.total_cost, 0), COALESCE(NEW.boosted_amount, 0), v_days, v_max_funded_daily;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_newsactive_bid_paid_budget() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF to_regclass('public.newsactive') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_guard_newsactive_bid_paid_budget ON public.newsactive;
        CREATE TRIGGER trg_guard_newsactive_bid_paid_budget
            BEFORE INSERT OR UPDATE OF bid_price, campaign_days, total_cost, boosted_amount, is_admin_post
            ON public.newsactive
            FOR EACH ROW
            EXECUTE FUNCTION public.guard_newsactive_bid_paid_budget();
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 2. Ad CPI budget-guard trigger: check (total_cost + boosted_amount)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_addsactive_cpi_paid_budget()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_impressions NUMERIC;
    v_funded_total NUMERIC;
    v_cpi NUMERIC;
    v_max_funded_cpi NUMERIC;
BEGIN
    IF COALESCE(NEW.is_admin_post, FALSE) = TRUE THEN
        RETURN NEW;
    END IF;

    v_impressions := COALESCE(NEW.impressions, 0);
    v_funded_total := GREATEST(0, COALESCE(NEW.total_cost, 0))
                    + GREATEST(0, COALESCE(NEW.boosted_amount, 0));
    v_cpi := COALESCE(NEW.cost_per_impression, 0);

    IF v_impressions > 0 AND v_cpi > 0 THEN
        v_max_funded_cpi := ROUND((v_funded_total / v_impressions)::NUMERIC, 4) + 1.00;
        IF v_cpi > v_max_funded_cpi THEN
            IF TG_OP = 'UPDATE' AND OLD.id IS NOT NULL THEN
                DECLARE
                    v_old_cpi NUMERIC := COALESCE(OLD.cost_per_impression, 0);
                    v_old_funded NUMERIC := GREATEST(0, COALESCE(OLD.total_cost, 0))
                                          + GREATEST(0, COALESCE(OLD.boosted_amount, 0));
                    v_old_rem NUMERIC := GREATEST(0, COALESCE(OLD.impressions, 0) - COALESCE(OLD.impression_count, 0));
                    v_add_imps NUMERIC := GREATEST(0, v_impressions - COALESCE(OLD.impressions, 0));
                    v_required_delta NUMERIC :=
                        GREATEST(0, (v_cpi - v_old_cpi) * v_old_rem) + (v_add_imps * v_cpi);
                BEGIN
                    IF v_funded_total <= 0 OR (v_funded_total - v_old_funded) + 1.00 < v_required_delta THEN
                        RAISE EXCEPTION 'CPI_EXCEEDS_PAID_BUDGET: cost_per_impression (%) exceeds funded boost delta (paid delta %, required %)',
                            v_cpi, (v_funded_total - v_old_funded), v_required_delta;
                    END IF;
                END;
            ELSE
                RAISE EXCEPTION 'CPI_EXCEEDS_PAID_BUDGET: cost_per_impression (%) exceeds (total_cost + boosted_amount)/impressions (%)',
                    v_cpi, v_max_funded_cpi;
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_addsactive_cpi_paid_budget() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF to_regclass('public.addsactive') IS NOT NULL THEN
        DROP TRIGGER IF EXISTS trg_guard_addsactive_cpi_paid_budget ON public.addsactive;
        CREATE TRIGGER trg_guard_addsactive_cpi_paid_budget
            BEFORE INSERT OR UPDATE OF cost_per_impression, impressions, total_cost, boosted_amount, is_admin_post
            ON public.addsactive
            FOR EACH ROW
            EXECUTE FUNCTION public.guard_addsactive_cpi_paid_budget();
    END IF;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. Ensure archive_completed_ad preserves boost & bid metadata
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.archive_completed_ad(p_ad_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_common_cols TEXT;
BEGIN
    IF to_regclass('public.completed_ads') IS NOT NULL THEN
        INSERT INTO public.completed_ads (
            id, ad_type, industry, interest, lifestyle, behavior, personality, age_range,
            targeting_all, impressions, country, state, province, gender, employment_status,
            ad_media_type, ad_content, ad_media_url, ad_action_buttons, action_phone,
            action_whatsapp, action_website, action_email, cost_per_impression, total_cost,
            is_boosted, boosted_amount, boosted_at, is_bidded, bid_price,
            created_at, completed_at, user_id, user_email, impression_count,
            mutual_targets, mutual_impression_count, mutual_adds_count, fraud_intercepted_count,
            clicks_phone, clicks_whatsapp, clicks_website, clicks_email,
            clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more,
            clicks_poll, poll_question, poll_options, poll_vote_counts, poll_total_votes,
            post_style, custom_brand_name, custom_logo_url, is_admin_post
        )
        SELECT
            id, ad_type, industry, interest, lifestyle, behavior, personality, age_range,
            targeting_all, impressions, country, state, province, gender, employment_status,
            ad_media_type, ad_content, ad_media, ad_action_buttons, action_phone,
            action_whatsapp, action_website, action_email, cost_per_impression, total_cost,
            COALESCE(is_boosted, FALSE), COALESCE(boosted_amount, 0), boosted_at,
            COALESCE(is_bidded, FALSE), bid_price,
            created_at, COALESCE(completed_at, timezone('utc'::text, now())), user_id, user_email,
            COALESCE(impression_count, 0),
            COALESCE(mutual_targets, '{}'::TEXT[]),
            COALESCE(mutual_impression_count, 0),
            COALESCE(mutual_adds_count, 0),
            COALESCE(fraud_intercepted_count, 0),
            COALESCE(clicks_phone, 0), COALESCE(clicks_whatsapp, 0), COALESCE(clicks_website, 0),
            COALESCE(clicks_email, 0), COALESCE(clicks_product_cta, 0), COALESCE(clicks_ios, 0),
            COALESCE(clicks_android, 0), COALESCE(clicks_watch_now, 0), COALESCE(clicks_read_more, 0),
            COALESCE(clicks_poll, 0), poll_question, COALESCE(poll_options, '[]'::jsonb),
            COALESCE(poll_vote_counts, '[]'::jsonb), COALESCE(poll_total_votes, 0),
            COALESCE(post_style, 'standard'), custom_brand_name, custom_logo_url,
            COALESCE(is_admin_post, FALSE)
        FROM public.addsactive
        WHERE id = p_ad_id
        ON CONFLICT (id) DO UPDATE SET
            completed_at = COALESCE(EXCLUDED.completed_at, timezone('utc'::text, now())),
            total_cost = COALESCE(EXCLUDED.total_cost, public.completed_ads.total_cost),
            is_boosted = COALESCE(public.completed_ads.is_boosted, FALSE) OR COALESCE(EXCLUDED.is_boosted, FALSE),
            boosted_amount = GREATEST(COALESCE(public.completed_ads.boosted_amount, 0), COALESCE(EXCLUDED.boosted_amount, 0)),
            boosted_at = COALESCE(EXCLUDED.boosted_at, public.completed_ads.boosted_at),
            is_bidded = COALESCE(public.completed_ads.is_bidded, FALSE) OR COALESCE(EXCLUDED.is_bidded, FALSE),
            bid_price = GREATEST(COALESCE(public.completed_ads.bid_price, 0), COALESCE(EXCLUDED.bid_price, 0)),
            impression_count = GREATEST(COALESCE(public.completed_ads.impression_count, 0), COALESCE(EXCLUDED.impression_count, 0)),
            mutual_targets = CASE
                WHEN COALESCE(array_length(EXCLUDED.mutual_targets, 1), 0) > 0 THEN EXCLUDED.mutual_targets
                ELSE COALESCE(public.completed_ads.mutual_targets, '{}'::TEXT[])
            END,
            mutual_impression_count = GREATEST(
                COALESCE(public.completed_ads.mutual_impression_count, 0),
                COALESCE(EXCLUDED.mutual_impression_count, 0)
            ),
            mutual_adds_count = GREATEST(
                COALESCE(public.completed_ads.mutual_adds_count, 0),
                COALESCE(EXCLUDED.mutual_adds_count, 0)
            ),
            fraud_intercepted_count = GREATEST(COALESCE(public.completed_ads.fraud_intercepted_count, 0), COALESCE(EXCLUDED.fraud_intercepted_count, 0)),
            clicks_phone = GREATEST(COALESCE(public.completed_ads.clicks_phone, 0), COALESCE(EXCLUDED.clicks_phone, 0)),
            clicks_whatsapp = GREATEST(COALESCE(public.completed_ads.clicks_whatsapp, 0), COALESCE(EXCLUDED.clicks_whatsapp, 0)),
            clicks_website = GREATEST(COALESCE(public.completed_ads.clicks_website, 0), COALESCE(EXCLUDED.clicks_website, 0)),
            clicks_email = GREATEST(COALESCE(public.completed_ads.clicks_email, 0), COALESCE(EXCLUDED.clicks_email, 0)),
            clicks_product_cta = GREATEST(COALESCE(public.completed_ads.clicks_product_cta, 0), COALESCE(EXCLUDED.clicks_product_cta, 0)),
            clicks_ios = GREATEST(COALESCE(public.completed_ads.clicks_ios, 0), COALESCE(EXCLUDED.clicks_ios, 0)),
            clicks_android = GREATEST(COALESCE(public.completed_ads.clicks_android, 0), COALESCE(EXCLUDED.clicks_android, 0)),
            clicks_watch_now = GREATEST(COALESCE(public.completed_ads.clicks_watch_now, 0), COALESCE(EXCLUDED.clicks_watch_now, 0)),
            clicks_read_more = GREATEST(COALESCE(public.completed_ads.clicks_read_more, 0), COALESCE(EXCLUDED.clicks_read_more, 0)),
            clicks_poll = GREATEST(COALESCE(public.completed_ads.clicks_poll, 0), COALESCE(EXCLUDED.clicks_poll, 0)),
            poll_question = COALESCE(EXCLUDED.poll_question, public.completed_ads.poll_question),
            poll_options = CASE
                WHEN jsonb_typeof(EXCLUDED.poll_options) = 'array' AND jsonb_array_length(EXCLUDED.poll_options) > 0
                THEN EXCLUDED.poll_options
                ELSE public.completed_ads.poll_options
            END,
            poll_vote_counts = CASE
                WHEN COALESCE(EXCLUDED.poll_total_votes, 0) >= COALESCE(public.completed_ads.poll_total_votes, 0)
                THEN EXCLUDED.poll_vote_counts
                ELSE public.completed_ads.poll_vote_counts
            END,
            poll_total_votes = GREATEST(COALESCE(public.completed_ads.poll_total_votes, 0), COALESCE(EXCLUDED.poll_total_votes, 0)),
            post_style = COALESCE(EXCLUDED.post_style, public.completed_ads.post_style, 'standard'),
            custom_brand_name = COALESCE(EXCLUDED.custom_brand_name, public.completed_ads.custom_brand_name),
            custom_logo_url = COALESCE(EXCLUDED.custom_logo_url, public.completed_ads.custom_logo_url),
            is_admin_post = COALESCE(EXCLUDED.is_admin_post, public.completed_ads.is_admin_post, FALSE);
    END IF;

    IF to_regclass('public.addscompleted') IS NOT NULL THEN
        SELECT string_agg(quote_ident(c1.column_name), ', ' ORDER BY c1.ordinal_position)
        INTO v_common_cols
        FROM information_schema.columns c1
        JOIN information_schema.columns c2
          ON c1.table_schema = c2.table_schema
         AND c1.column_name = c2.column_name
        WHERE c1.table_schema = 'public'
          AND c1.table_name = 'addscompleted'
          AND c2.table_name = 'addsactive';

        IF v_common_cols IS NOT NULL AND v_common_cols <> '' THEN
            EXECUTE format(
                'INSERT INTO public.addscompleted (%s) SELECT %s FROM public.addsactive WHERE id = $1 ' ||
                'ON CONFLICT (id) DO UPDATE SET ' ||
                'completed_at = COALESCE(EXCLUDED.completed_at, timezone(''utc''::text, now())), ' ||
                'impression_count = GREATEST(COALESCE(public.addscompleted.impression_count, 0), COALESCE(EXCLUDED.impression_count, 0))',
                v_common_cols,
                v_common_cols
            )
            USING p_ad_id;
        END IF;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Ensure campaign_insights supports boosted_amount
-- ----------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.campaign_insights
    ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2) DEFAULT 0;

-- ----------------------------------------------------------------------------
-- 5. Safe, conservative, idempotent backfill audit table & reconciliation
--    Separates previously-doubled boost spend out of `total_cost` into
--    `boosted_amount`. Uses a primary-key ledger table so re-runs are no-ops.
--
--    Conservative safety invariants:
--      - For legacy ad rows (boosted_amount = 0), every pre-migration boost
--        payment was added directly into `total_cost` (including partial CPI
--        upgrades). When `total_cost >= boost_sum`, we move `boost_sum` from
--        `total_cost` into `boosted_amount`, strictly preserving
--        `new_total_cost + new_boosted_amount == original_total_cost`. When
--        `total_cost < boost_sum`, we leave both columns untouched and record
--        `subtracted_amount = 0` for manual review (never fabricating spend).
--      - For legacy highlight rows, both `total_cost` and `boosted_amount`
--        were incremented. We only subtract from `total_cost` when the sum
--        exceeds `bid_price * campaign_days` (with rounding margin). When
--        `subtracted_amount = 0`, we never inflate `boosted_amount` from
--        `payments` above its existing DB value.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public._migration_rec1_boost_backfill (
    table_name TEXT NOT NULL,
    row_id TEXT NOT NULL,
    original_total_cost NUMERIC(18, 2) NOT NULL DEFAULT 0,
    original_boosted_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
    subtracted_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
    new_boosted_amount NUMERIC(18, 2) NOT NULL DEFAULT 0,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (table_name, row_id)
);

ALTER TABLE public._migration_rec1_boost_backfill ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public._migration_rec1_boost_backfill FROM PUBLIC, anon, authenticated;

DO $$
DECLARE
    v_tbl TEXT;
BEGIN
    -- 5a. Ads tables: addsactive, adds, completed_ads
    -- Prior writers incremented `total_cost` and left `boosted_amount = 0`.
    FOR v_tbl IN SELECT unnest(ARRAY['addsactive', 'adds', 'completed_ads']) LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL AND to_regclass('public.payments') IS NOT NULL THEN
            EXECUTE format($fmt$
                WITH pay_agg AS (
                    SELECT
                        COALESCE(NULLIF(TRIM(metadata->>'ad_id'), ''), NULLIF(TRIM(metadata->>'adId'), '')) AS target_id,
                        ROUND(SUM(GREATEST(0, COALESCE(amount, 0)))::NUMERIC, 2) AS boost_sum,
                        MAX(created_at) AS last_boost_at
                    FROM public.payments
                    WHERE status = 'success'
                      AND type IN ('boost_campaign', 'boost')
                      AND LOWER(COALESCE(metadata->>'is_highlight', 'false')) <> 'true'
                      AND COALESCE(NULLIF(TRIM(metadata->>'ad_id'), ''), NULLIF(TRIM(metadata->>'adId'), '')) IS NOT NULL
                    GROUP BY 1
                    HAVING SUM(GREATEST(0, COALESCE(amount, 0))) > 0
                ),
                candidates AS (
                    SELECT
                        t.id::TEXT AS row_id,
                        GREATEST(0, COALESCE(t.total_cost, 0))::NUMERIC(18,2) AS orig_total,
                        GREATEST(0, COALESCE(t.boosted_amount, 0))::NUMERIC(18,2) AS orig_boost,
                        p.boost_sum::NUMERIC(18,2) AS boost_sum,
                        p.last_boost_at,
                        CASE
                            WHEN GREATEST(0, COALESCE(t.total_cost, 0)) >= p.boost_sum
                            THEN p.boost_sum::NUMERIC(18,2)
                            ELSE 0::NUMERIC(18,2)
                        END AS subtract_amt,
                        CASE
                            WHEN GREATEST(0, COALESCE(t.total_cost, 0)) >= p.boost_sum
                            THEN p.boost_sum::NUMERIC(18,2)
                            ELSE GREATEST(0, COALESCE(t.boosted_amount, 0))::NUMERIC(18,2)
                        END AS target_boost
                    FROM public.%I t
                    JOIN pay_agg p ON p.target_id = t.id::TEXT
                    LEFT JOIN public._migration_rec1_boost_backfill m
                      ON m.table_name = %L AND m.row_id = t.id::TEXT
                    WHERE m.row_id IS NULL
                      AND COALESCE(t.is_admin_post, FALSE) = FALSE
                      AND COALESCE(t.boosted_amount, 0) = 0
                ),
                recorded AS (
                    INSERT INTO public._migration_rec1_boost_backfill (
                        table_name, row_id, original_total_cost, original_boosted_amount,
                        subtracted_amount, new_boosted_amount
                    )
                    SELECT %L, row_id, orig_total, orig_boost, subtract_amt, target_boost
                    FROM candidates
                    ON CONFLICT (table_name, row_id) DO NOTHING
                    RETURNING row_id, subtracted_amount, new_boosted_amount
                )
                UPDATE public.%I t
                SET
                    total_cost = GREATEST(0, COALESCE(t.total_cost, 0) - r.subtracted_amount),
                    boosted_amount = r.new_boosted_amount,
                    is_boosted = CASE WHEN r.new_boosted_amount > 0 THEN TRUE ELSE COALESCE(t.is_boosted, FALSE) END,
                    boosted_at = CASE
                        WHEN r.new_boosted_amount > 0 THEN COALESCE(t.boosted_at, c.last_boost_at, timezone('utc'::text, now()))
                        ELSE t.boosted_at
                    END
                FROM recorded r
                JOIN candidates c ON c.row_id = r.row_id
                WHERE t.id::TEXT = r.row_id;
            $fmt$, v_tbl, v_tbl, v_tbl, v_tbl);
        END IF;
    END LOOP;

    -- 5b. Highlight tables: newsactive, news
    -- Prior writers incremented BOTH `total_cost` AND `boosted_amount`.
    FOR v_tbl IN SELECT unnest(ARRAY['newsactive', 'news']) LOOP
        IF to_regclass('public.' || v_tbl) IS NOT NULL AND to_regclass('public.payments') IS NOT NULL THEN
            EXECUTE format($fmt$
                WITH pay_agg AS (
                    SELECT
                        COALESCE(NULLIF(TRIM(metadata->>'highlight_id'), ''), NULLIF(TRIM(metadata->>'highlightId'), ''), NULLIF(TRIM(metadata->>'ad_id'), ''), NULLIF(TRIM(metadata->>'adId'), '')) AS target_id,
                        ROUND(SUM(GREATEST(0, COALESCE(amount, 0)))::NUMERIC, 2) AS boost_sum,
                        MAX(created_at) AS last_boost_at
                    FROM public.payments
                    WHERE status = 'success'
                      AND (
                        type = 'boost_highlight'
                        OR (
                            type = 'boost'
                            AND (
                                LOWER(COALESCE(metadata->>'is_highlight', 'false')) = 'true'
                                OR metadata ? 'highlight_id'
                                OR metadata ? 'highlightId'
                            )
                        )
                      )
                      AND COALESCE(NULLIF(TRIM(metadata->>'highlight_id'), ''), NULLIF(TRIM(metadata->>'highlightId'), ''), NULLIF(TRIM(metadata->>'ad_id'), ''), NULLIF(TRIM(metadata->>'adId'), '')) IS NOT NULL
                    GROUP BY 1
                    HAVING SUM(GREATEST(0, COALESCE(amount, 0))) > 0
                ),
                calc_base AS (
                    SELECT
                        t.id::TEXT AS row_id,
                        GREATEST(0, COALESCE(t.total_cost, 0))::NUMERIC(18,2) AS orig_total,
                        GREATEST(0, COALESCE(t.boosted_amount, 0))::NUMERIC(18,2) AS orig_boost,
                        GREATEST(GREATEST(0, COALESCE(t.boosted_amount, 0)), COALESCE(p.boost_sum, 0))::NUMERIC(18,2) AS effective_boost,
                        GREATEST(0, COALESCE(t.bid_price, 0)) * GREATEST(1, COALESCE(t.campaign_days, 1)) AS expected_total,
                        p.last_boost_at
                    FROM public.%I t
                    LEFT JOIN pay_agg p ON p.target_id = t.id::TEXT
                    LEFT JOIN public._migration_rec1_boost_backfill m
                      ON m.table_name = %L AND m.row_id = t.id::TEXT
                    WHERE m.row_id IS NULL
                      AND COALESCE(t.is_admin_post, FALSE) = FALSE
                      AND GREATEST(GREATEST(0, COALESCE(t.boosted_amount, 0)), COALESCE(p.boost_sum, 0)) > 0
                ),
                candidates AS (
                    SELECT
                        row_id,
                        orig_total,
                        orig_boost,
                        last_boost_at,
                        CASE
                            WHEN orig_total >= effective_boost
                             AND (
                                expected_total <= 0
                                OR (orig_total + effective_boost)
                                   > expected_total + GREATEST(5, expected_total * 0.02)
                             )
                            THEN effective_boost
                            ELSE 0::NUMERIC(18,2)
                        END AS subtract_amt,
                        CASE
                            WHEN orig_total >= effective_boost
                             AND (
                                expected_total <= 0
                                OR (orig_total + effective_boost)
                                   > expected_total + GREATEST(5, expected_total * 0.02)
                             )
                            THEN effective_boost
                            ELSE orig_boost
                        END AS target_boost
                    FROM calc_base
                ),
                recorded AS (
                    INSERT INTO public._migration_rec1_boost_backfill (
                        table_name, row_id, original_total_cost, original_boosted_amount,
                        subtracted_amount, new_boosted_amount
                    )
                    SELECT %L, row_id, orig_total, orig_boost, subtract_amt, target_boost
                    FROM candidates
                    ON CONFLICT (table_name, row_id) DO NOTHING
                    RETURNING row_id, subtracted_amount, new_boosted_amount
                )
                UPDATE public.%I t
                SET
                    total_cost = GREATEST(0, COALESCE(t.total_cost, 0) - r.subtracted_amount),
                    boosted_amount = r.new_boosted_amount,
                    is_boosted = CASE WHEN r.new_boosted_amount > 0 THEN TRUE ELSE COALESCE(t.is_boosted, FALSE) END,
                    boosted_at = CASE
                        WHEN r.new_boosted_amount > 0 THEN COALESCE(t.boosted_at, c.last_boost_at, timezone('utc'::text, now()))
                        ELSE t.boosted_at
                    END
                FROM recorded r
                JOIN candidates c ON c.row_id = r.row_id
                WHERE t.id::TEXT = r.row_id;
            $fmt$, v_tbl, v_tbl, v_tbl, v_tbl);
        END IF;
    END LOOP;
END;
$$;

COMMIT;
