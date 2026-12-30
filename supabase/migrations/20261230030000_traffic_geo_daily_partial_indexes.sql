-- ==============================================================================
-- Migration: Partial Covering Indexes on public.traffic_geo_daily (CONCURRENTLY)
-- ------------------------------------------------------------------------------
-- Purpose:
--   Matches the partial covering index pattern on traffic_fallback_geo_shards so
--   get_traffic_geo_aggregated_atomic satisfies country (city = '') and city
--   (city <> '') range aggregations via tight Index-Only Scans without heap
--   fetches across 90D+ windows.
--
-- Non-transactional: run each statement individually outside a transaction block.
-- ==============================================================================

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_traffic_geo_daily_countries_date
  ON public.traffic_geo_daily (day_date DESC, country_code)
  INCLUDE (visits)
  WHERE city = '';

CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_traffic_geo_daily_cities_date
  ON public.traffic_geo_daily (day_date DESC, country_code, city)
  INCLUDE (visits)
  WHERE city <> '';
