-- ============================================================================
-- MIGRATION: 20261203020000_ads_insights_highlights_tiers_and_cleanup.sql
-- Purpose:
--   1. Create `successful_ads` (>=75%), `unsuccessful_ads` (<=25%), and
--      `archived_ads` (26-74% auto-archived + admin archived items) tables
--      with B-tree indexes and strict service_role RLS for 500M+ user scale.
--   2. Add two-tier highlight columns (`highlight_type`, `daily_retarget_cap`,
--      `broadening_stage`) to `public.news` and `public.newsactive`.
--   3. Remove deleted Business Subscribe / Premium Subscriber tables cleanly
--      (`public.premium_subscribers`, `public.business_subscribers`).
--   4. Ensure `public.global_announcements` permits anon + authenticated SELECT
--      so direct mobile fallback queries never disappear on token/refresh transitions.
--
-- Transaction-safe: uses BEGIN/COMMIT and never CREATE INDEX CONCURRENTLY.
-- ============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ----------------------------------------------------------------------------
-- 1. Remove deleted Business Subscribe / Premium Subscriber tables
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS public.business_subscribers CASCADE;
DROP TABLE IF EXISTS public.premium_subscribers CASCADE;

-- ----------------------------------------------------------------------------
-- 2. Ensure `global_announcements` SELECT works for both anon & authenticated
--    (mutations remain strictly service_role only)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.global_announcements') IS NOT NULL THEN
    ALTER TABLE public.global_announcements ENABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS "Users can view global announcements" ON public.global_announcements;
    CREATE POLICY "Users can view global announcements"
      ON public.global_announcements
      FOR SELECT
      TO anon, authenticated
      USING (true);

    DROP POLICY IF EXISTS "Service role only for global announcements" ON public.global_announcements;
    CREATE POLICY "Service role only for global announcements"
      ON public.global_announcements
      FOR ALL
      TO service_role
      USING (true)
      WITH CHECK (true);

    GRANT SELECT ON public.global_announcements TO anon, authenticated;
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Add two-tier Highlight & Retarget/Broadening columns to news & newsactive
-- ----------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.news
  ADD COLUMN IF NOT EXISTS highlight_type TEXT NOT NULL DEFAULT 'status',
  ADD COLUMN IF NOT EXISTS daily_retarget_cap INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS broadening_stage INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_boosted BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS boosted_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.newsactive
  ADD COLUMN IF NOT EXISTS highlight_type TEXT NOT NULL DEFAULT 'status',
  ADD COLUMN IF NOT EXISTS daily_retarget_cap INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS broadening_stage INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS is_boosted BOOLEAN DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS boosted_amount NUMERIC(12, 2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS boosted_at TIMESTAMPTZ;

-- Clamp highlight_type & daily_retarget_cap constraints safely if missing
DO $$
BEGIN
  IF to_regclass('public.news') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'news_highlight_type_chk'
  ) THEN
    ALTER TABLE public.news
      ADD CONSTRAINT news_highlight_type_chk CHECK (highlight_type IN ('status', 'feed'));
  END IF;

  IF to_regclass('public.newsactive') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'newsactive_highlight_type_chk'
  ) THEN
    ALTER TABLE public.newsactive
      ADD CONSTRAINT newsactive_highlight_type_chk CHECK (highlight_type IN ('status', 'feed'));
  END IF;

  IF to_regclass('public.news') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'news_daily_retarget_cap_chk'
  ) THEN
    ALTER TABLE public.news
      ADD CONSTRAINT news_daily_retarget_cap_chk CHECK (daily_retarget_cap BETWEEN 1 AND 3);
  END IF;

  IF to_regclass('public.newsactive') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'newsactive_daily_retarget_cap_chk'
  ) THEN
    ALTER TABLE public.newsactive
      ADD CONSTRAINT newsactive_daily_retarget_cap_chk CHECK (daily_retarget_cap BETWEEN 1 AND 3);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_newsactive_type_bidded_bid
  ON public.newsactive (highlight_type, is_bidded, bid_price DESC, created_at DESC);

ALTER TABLE IF EXISTS public.completed_ads
  ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS clicks_product_cta INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS clicks_ios INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS clicks_android INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS clicks_watch_now INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS clicks_read_more INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS clicks_poll INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS poll_question TEXT,
  ADD COLUMN IF NOT EXISTS poll_options JSONB DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS poll_vote_counts JSONB DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS poll_total_votes INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS product_cta_type TEXT,
  ADD COLUMN IF NOT EXISTS product_cta_link TEXT,
  ADD COLUMN IF NOT EXISTS product_name TEXT,
  ADD COLUMN IF NOT EXISTS product_price NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS custom_sponsor_name TEXT,
  ADD COLUMN IF NOT EXISTS custom_sponsor_handle TEXT,
  ADD COLUMN IF NOT EXISTS custom_sponsor_logo TEXT;

-- ----------------------------------------------------------------------------
-- 4. Create `successful_ads`, `unsuccessful_ads`, and `archived_ads`
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.successful_ads (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_ad_id        UUID UNIQUE NOT NULL,
  ad_type             TEXT NOT NULL DEFAULT 'Standard',
  industry            TEXT[] DEFAULT '{}'::TEXT[],
  interest            TEXT[] DEFAULT '{}'::TEXT[],
  lifestyle           TEXT[] DEFAULT '{}'::TEXT[],
  behavior            TEXT[] DEFAULT '{}'::TEXT[],
  personality         TEXT[] DEFAULT '{}'::TEXT[],
  age_range           INTEGER[] DEFAULT ARRAY[18, 65],
  targeting_all       BOOLEAN DEFAULT FALSE,
  impressions         INTEGER NOT NULL DEFAULT 0,
  impression_count    INTEGER NOT NULL DEFAULT 0,
  clicks_phone        INTEGER NOT NULL DEFAULT 0,
  clicks_whatsapp     INTEGER NOT NULL DEFAULT 0,
  clicks_website      INTEGER NOT NULL DEFAULT 0,
  clicks_email        INTEGER NOT NULL DEFAULT 0,
  clicks_product_cta  INTEGER NOT NULL DEFAULT 0,
  clicks_ios          INTEGER NOT NULL DEFAULT 0,
  clicks_android      INTEGER NOT NULL DEFAULT 0,
  clicks_watch_now    INTEGER NOT NULL DEFAULT 0,
  clicks_read_more    INTEGER NOT NULL DEFAULT 0,
  clicks_poll         INTEGER NOT NULL DEFAULT 0,
  poll_question       TEXT,
  poll_options        JSONB DEFAULT '[]'::JSONB,
  poll_vote_counts    JSONB DEFAULT '[]'::JSONB,
  poll_total_votes    INTEGER NOT NULL DEFAULT 0,
  product_cta_type    TEXT,
  product_cta_link    TEXT,
  product_name        TEXT,
  product_price       NUMERIC(12, 2),
  custom_sponsor_name TEXT,
  custom_sponsor_handle TEXT,
  custom_sponsor_logo TEXT,
  country             TEXT,
  state               TEXT,
  province            TEXT,
  gender              TEXT,
  employment_status   TEXT,
  ad_media_type       TEXT,
  ad_content          TEXT,
  ad_media_url        TEXT,
  ad_action_buttons   TEXT[] DEFAULT '{}'::TEXT[],
  action_phone        TEXT,
  action_whatsapp     TEXT,
  action_website      TEXT,
  action_email        TEXT,
  action_product_cta  TEXT,
  action_ios          TEXT,
  action_android      TEXT,
  action_watch_now    TEXT,
  action_read_more    TEXT,
  campaign_days       INTEGER DEFAULT 1,
  cost_per_impression NUMERIC(10, 2),
  total_cost          NUMERIC(12, 2),
  user_id             UUID,
  user_email          TEXT,
  approved_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  archived_at         TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  success_percentage  NUMERIC(5, 2) NOT NULL DEFAULT 0,
  performance_rating  TEXT NOT NULL DEFAULT 'Excellent',
  report_summary      TEXT,
  outcome_bucket      TEXT NOT NULL DEFAULT 'successful',
  raw_payload         JSONB DEFAULT '{}'::JSONB
);

CREATE TABLE IF NOT EXISTS public.unsuccessful_ads (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_ad_id        UUID UNIQUE NOT NULL,
  ad_type             TEXT NOT NULL DEFAULT 'Standard',
  industry            TEXT[] DEFAULT '{}'::TEXT[],
  interest            TEXT[] DEFAULT '{}'::TEXT[],
  lifestyle           TEXT[] DEFAULT '{}'::TEXT[],
  behavior            TEXT[] DEFAULT '{}'::TEXT[],
  personality         TEXT[] DEFAULT '{}'::TEXT[],
  age_range           INTEGER[] DEFAULT ARRAY[18, 65],
  targeting_all       BOOLEAN DEFAULT FALSE,
  impressions         INTEGER NOT NULL DEFAULT 0,
  impression_count    INTEGER NOT NULL DEFAULT 0,
  clicks_phone        INTEGER NOT NULL DEFAULT 0,
  clicks_whatsapp     INTEGER NOT NULL DEFAULT 0,
  clicks_website      INTEGER NOT NULL DEFAULT 0,
  clicks_email        INTEGER NOT NULL DEFAULT 0,
  clicks_product_cta  INTEGER NOT NULL DEFAULT 0,
  clicks_ios          INTEGER NOT NULL DEFAULT 0,
  clicks_android      INTEGER NOT NULL DEFAULT 0,
  clicks_watch_now    INTEGER NOT NULL DEFAULT 0,
  clicks_read_more    INTEGER NOT NULL DEFAULT 0,
  clicks_poll         INTEGER NOT NULL DEFAULT 0,
  poll_question       TEXT,
  poll_options        JSONB DEFAULT '[]'::JSONB,
  poll_vote_counts    JSONB DEFAULT '[]'::JSONB,
  poll_total_votes    INTEGER NOT NULL DEFAULT 0,
  product_cta_type    TEXT,
  product_cta_link    TEXT,
  product_name        TEXT,
  product_price       NUMERIC(12, 2),
  custom_sponsor_name TEXT,
  custom_sponsor_handle TEXT,
  custom_sponsor_logo TEXT,
  country             TEXT,
  state               TEXT,
  province            TEXT,
  gender              TEXT,
  employment_status   TEXT,
  ad_media_type       TEXT,
  ad_content          TEXT,
  ad_media_url        TEXT,
  ad_action_buttons   TEXT[] DEFAULT '{}'::TEXT[],
  action_phone        TEXT,
  action_whatsapp     TEXT,
  action_website      TEXT,
  action_email        TEXT,
  action_product_cta  TEXT,
  action_ios          TEXT,
  action_android      TEXT,
  action_watch_now    TEXT,
  action_read_more    TEXT,
  campaign_days       INTEGER DEFAULT 1,
  cost_per_impression NUMERIC(10, 2),
  total_cost          NUMERIC(12, 2),
  user_id             UUID,
  user_email          TEXT,
  approved_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  archived_at         TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  success_percentage  NUMERIC(5, 2) NOT NULL DEFAULT 0,
  performance_rating  TEXT NOT NULL DEFAULT 'Fair',
  report_summary      TEXT,
  outcome_bucket      TEXT NOT NULL DEFAULT 'unsuccessful',
  raw_payload         JSONB DEFAULT '{}'::JSONB
);

CREATE TABLE IF NOT EXISTS public.archived_ads (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_ad_id        UUID UNIQUE NOT NULL,
  ad_type             TEXT NOT NULL DEFAULT 'Standard',
  industry            TEXT[] DEFAULT '{}'::TEXT[],
  interest            TEXT[] DEFAULT '{}'::TEXT[],
  lifestyle           TEXT[] DEFAULT '{}'::TEXT[],
  behavior            TEXT[] DEFAULT '{}'::TEXT[],
  personality         TEXT[] DEFAULT '{}'::TEXT[],
  age_range           INTEGER[] DEFAULT ARRAY[18, 65],
  targeting_all       BOOLEAN DEFAULT FALSE,
  impressions         INTEGER NOT NULL DEFAULT 0,
  impression_count    INTEGER NOT NULL DEFAULT 0,
  clicks_phone        INTEGER NOT NULL DEFAULT 0,
  clicks_whatsapp     INTEGER NOT NULL DEFAULT 0,
  clicks_website      INTEGER NOT NULL DEFAULT 0,
  clicks_email        INTEGER NOT NULL DEFAULT 0,
  clicks_product_cta  INTEGER NOT NULL DEFAULT 0,
  clicks_ios          INTEGER NOT NULL DEFAULT 0,
  clicks_android      INTEGER NOT NULL DEFAULT 0,
  clicks_watch_now    INTEGER NOT NULL DEFAULT 0,
  clicks_read_more    INTEGER NOT NULL DEFAULT 0,
  clicks_poll         INTEGER NOT NULL DEFAULT 0,
  poll_question       TEXT,
  poll_options        JSONB DEFAULT '[]'::JSONB,
  poll_vote_counts    JSONB DEFAULT '[]'::JSONB,
  poll_total_votes    INTEGER NOT NULL DEFAULT 0,
  product_cta_type    TEXT,
  product_cta_link    TEXT,
  product_name        TEXT,
  product_price       NUMERIC(12, 2),
  custom_sponsor_name TEXT,
  custom_sponsor_handle TEXT,
  custom_sponsor_logo TEXT,
  country             TEXT,
  state               TEXT,
  province            TEXT,
  gender              TEXT,
  employment_status   TEXT,
  ad_media_type       TEXT,
  ad_content          TEXT,
  ad_media_url        TEXT,
  ad_action_buttons   TEXT[] DEFAULT '{}'::TEXT[],
  action_phone        TEXT,
  action_whatsapp     TEXT,
  action_website      TEXT,
  action_email        TEXT,
  action_product_cta  TEXT,
  action_ios          TEXT,
  action_android      TEXT,
  action_watch_now    TEXT,
  action_read_more    TEXT,
  campaign_days       INTEGER DEFAULT 1,
  cost_per_impression NUMERIC(10, 2),
  total_cost          NUMERIC(12, 2),
  user_id             UUID,
  user_email          TEXT,
  approved_at         TIMESTAMPTZ,
  created_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  archived_at         TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
  success_percentage  NUMERIC(5, 2) NOT NULL DEFAULT 0,
  performance_rating  TEXT NOT NULL DEFAULT 'Good',
  report_summary      TEXT,
  outcome_bucket      TEXT NOT NULL DEFAULT 'other',
  archive_reason      TEXT DEFAULT 'expired_exit',
  raw_payload         JSONB DEFAULT '{}'::JSONB
);

-- Idempotent column upgrades if outcome tables already existed
ALTER TABLE IF EXISTS public.successful_ads
  ADD COLUMN IF NOT EXISTS clicks_poll INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS poll_question TEXT,
  ADD COLUMN IF NOT EXISTS poll_options JSONB DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS poll_vote_counts JSONB DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS poll_total_votes INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS product_cta_type TEXT,
  ADD COLUMN IF NOT EXISTS product_cta_link TEXT,
  ADD COLUMN IF NOT EXISTS product_name TEXT,
  ADD COLUMN IF NOT EXISTS product_price NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS custom_sponsor_name TEXT,
  ADD COLUMN IF NOT EXISTS custom_sponsor_handle TEXT,
  ADD COLUMN IF NOT EXISTS custom_sponsor_logo TEXT;

ALTER TABLE IF EXISTS public.unsuccessful_ads
  ADD COLUMN IF NOT EXISTS clicks_poll INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS poll_question TEXT,
  ADD COLUMN IF NOT EXISTS poll_options JSONB DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS poll_vote_counts JSONB DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS poll_total_votes INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS product_cta_type TEXT,
  ADD COLUMN IF NOT EXISTS product_cta_link TEXT,
  ADD COLUMN IF NOT EXISTS product_name TEXT,
  ADD COLUMN IF NOT EXISTS product_price NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS custom_sponsor_name TEXT,
  ADD COLUMN IF NOT EXISTS custom_sponsor_handle TEXT,
  ADD COLUMN IF NOT EXISTS custom_sponsor_logo TEXT;

ALTER TABLE IF EXISTS public.archived_ads
  ADD COLUMN IF NOT EXISTS clicks_poll INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS poll_question TEXT,
  ADD COLUMN IF NOT EXISTS poll_options JSONB DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS poll_vote_counts JSONB DEFAULT '[]'::JSONB,
  ADD COLUMN IF NOT EXISTS poll_total_votes INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS product_cta_type TEXT,
  ADD COLUMN IF NOT EXISTS product_cta_link TEXT,
  ADD COLUMN IF NOT EXISTS product_name TEXT,
  ADD COLUMN IF NOT EXISTS product_price NUMERIC(12, 2),
  ADD COLUMN IF NOT EXISTS custom_sponsor_name TEXT,
  ADD COLUMN IF NOT EXISTS custom_sponsor_handle TEXT,
  ADD COLUMN IF NOT EXISTS custom_sponsor_logo TEXT;

-- B-tree indexes for 500M+ user scale (zero sequential scans)
CREATE INDEX IF NOT EXISTS idx_successful_ads_archived_at ON public.successful_ads (archived_at DESC);
CREATE INDEX IF NOT EXISTS idx_successful_ads_user_email ON public.successful_ads (lower(user_email), archived_at DESC);
CREATE INDEX IF NOT EXISTS idx_successful_ads_ad_type ON public.successful_ads (ad_type, archived_at DESC);

CREATE INDEX IF NOT EXISTS idx_unsuccessful_ads_archived_at ON public.unsuccessful_ads (archived_at DESC);
CREATE INDEX IF NOT EXISTS idx_unsuccessful_ads_user_email ON public.unsuccessful_ads (lower(user_email), archived_at DESC);
CREATE INDEX IF NOT EXISTS idx_unsuccessful_ads_ad_type ON public.unsuccessful_ads (ad_type, archived_at DESC);

CREATE INDEX IF NOT EXISTS idx_archived_ads_archived_at ON public.archived_ads (archived_at DESC);
CREATE INDEX IF NOT EXISTS idx_archived_ads_user_email ON public.archived_ads (lower(user_email), archived_at DESC);
CREATE INDEX IF NOT EXISTS idx_archived_ads_ad_type ON public.archived_ads (ad_type, archived_at DESC);

-- RLS & Least Privilege Grants
ALTER TABLE public.successful_ads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.unsuccessful_ads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.archived_ads ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.successful_ads FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.unsuccessful_ads FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.archived_ads FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.successful_ads TO service_role;
GRANT ALL ON TABLE public.unsuccessful_ads TO service_role;
GRANT ALL ON TABLE public.archived_ads TO service_role;

DROP POLICY IF EXISTS "Service role full access on successful_ads" ON public.successful_ads;
CREATE POLICY "Service role full access on successful_ads"
  ON public.successful_ads
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on unsuccessful_ads" ON public.unsuccessful_ads;
CREATE POLICY "Service role full access on unsuccessful_ads"
  ON public.unsuccessful_ads
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on archived_ads" ON public.archived_ads;
CREATE POLICY "Service role full access on archived_ads"
  ON public.archived_ads
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

COMMIT;
