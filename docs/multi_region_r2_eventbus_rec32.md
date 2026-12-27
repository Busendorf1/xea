# Recommendation #32 — Multi-Region Compute Blueprint, Cloudflare R2 CDN Cutover & Kafka/Redpanda Event Bus

> **Backwards-compatibility guarantee:** When optional env vars (`R2_PUBLIC_URL`, `NEXT_PUBLIC_R2_PUBLIC_URL`, `EVENT_BUS_MODE`, `EVENT_BUS_HTTP_URL`, `EVENT_BUS_AUTH_TOKEN`) are unset, the platform stays on single-region Oregon compute + direct Supabase Storage CDN + Rec #20 Redis Cluster hash-tagged ClickHouse queues with zero runtime changes.

---

## 1. Multi-Region Active-Active Compute Architecture

Template: commented EU/APAC service blocks in `render.yaml` (left commented so Render does not bill extra regions until operators intentionally enable them).

### Regional Topology

| Region | Services | Primary Role | Read DB / Pooler | Cron Ownership |
| --- | --- | --- | --- | --- |
| **US West (`oregon`)** | `xea-web`, `xea-background-worker`, `xea-hls-worker`, `xea-cron-*` (6 jobs) | Authoritative write primary, HLS transcoding, **sole cron scheduler** | Supabase Primary + PgBouncer | **Authoritative (Rec #19)** |
| **EU (`frankfurt`)** *(template)* | `xea-web-eu`, `xea-background-worker-eu` | Low-latency EU/Africa API + BullMQ/queue consumer | Supabase EU Read Replica (`SUPABASE_READONLY_URL`) | **NONE** |
| **APAC (`singapore`)** *(template)* | `xea-web-apac`, `xea-background-worker-apac` | Low-latency APAC API + BullMQ/queue consumer | Supabase APAC Read Replica (`SUPABASE_READONLY_URL`) | **NONE** |

### Traffic Steering, Data Layer & Affinity

1. **Cloudflare Geo-Steering + Health Checks**
   - Configure Cloudflare Load Balancer with three origin pools (`oregon`, `frankfurt`, `singapore`) probed via `GET /api/livez` (every `15s`, `2` consecutive failures to evict).
   - Enable proximity/geo-steering so EMEA traffic routes to `frankfurt`, APAC traffic routes to `singapore`, and Americas/fallback traffic routes to `oregon`.
   - Keep `GET /api/livez` dependency-free so transient replica lag never causes cascading origin eviction.
2. **Supabase Primary + Regional Read Replicas**
   - Writes (ledger mutations, payouts, campaign creation, impressions persistence) always hit the primary via `SUPABASE_SERVICE_ROLE_KEY` / transaction pooler.
   - Regional `xea-web-*` instances override `SUPABASE_READONLY_URL` + `SUPABASE_READONLY_SERVICE_ROLE_KEY` to point at their nearest read replica for feed, profile, and analytics reads.
3. **Redis Cluster / Global Upstash Replication**
   - Rec #31 already hash-tagged all multi-key buffer/processing/index keys (`buffer:{...}`, `ch:{...}:queue`, `queue:{bm_sN}:bookmark_messages:N`) for `CROSSSLOT`-safe Redis Cluster sharding.
   - For multi-region deployments, use Upstash Global Redis (single primary write region + low-latency read replicas) or a regional Redis Cluster per write domain with distributed flush locks.
   - Edge middleware rate/blocklist reads use `lib/security/edgeBlocklistSnapshot.ts` (warm in-isolate TTL cache + Cloudflare WAF IP Lists) to avoid cross-region Redis RTT on every request.
4. **Edge Function Regional Affinity**
   - Pin Supabase Edge Function invocations to the nearest region via the `x-region` header when calling read-only endpoints; keep payout/earn mutation functions pinned close to the Postgres primary to minimize transactional roundtrip latency.
5. **Single-Region Cron Ownership (NEVER fire 3×)**
   - **NEVER** duplicate `xea-cron-flush-impressions`, `xea-cron-process-payouts`, `xea-cron-process-rollover`, `xea-cron-reconcile-ledger`, `xea-cron-refresh-admin-rollups`, or `xea-cron-database-cleanup` in Frankfurt or Singapore.
   - All `xea-background-worker-*` instances **must** receive the exact same `PSEUDONYM_SALT` (Rec #20) so `user_hash` stays identical across regions for deduplication and GDPR erasure.

---

## 2. Cloudflare R2 CDN Cutover Runbook (Zero-Egress Media)

Shared validation & rewriting helpers live in `lib/utils/cdnUrl.ts`:
- `resolveR2PublicBaseUrl()` — validates `R2_PUBLIC_URL` (server) or `NEXT_PUBLIC_R2_PUBLIC_URL` (client-safe) via `new URL(...)`, allows only `http:` / `https:`, rejects embedded credentials/query/hash, and strips trailing slashes. **Never expose R2 access keys or secret tokens via `NEXT_PUBLIC_*`.**
- `isSafeStorageObjectPath(path)` — 3-pass decode check blocking `..`, `%2e%2e`, double/triple encoding, `\`, `\0`, `//`, leading `/`, empty segments, and standalone `.` / `..`.
- `R2_PUBLIC_ALLOWED_BUCKETS` — exact public storage buckets used by this repo: `ad-media`, `news`, `avatars`, `dp`, `banners`. (Logical media categories such as highlights and news media live inside `ad-media` and `news`.)
- `toVercelCdnUrl()` — rewrites matching Supabase Storage public URLs to `${r2BaseUrl}/<validated-path>` while preserving `?search`/`#hash`, Rec #24 origin/subdomain spoofing guards, and direct `.m3u8` HLS playlist handling.

### Pre-Cutover Checklist

1. **Create R2 bucket & custom domain**
   - Create Cloudflare R2 bucket (e.g., `paayh-media-prod`) and attach a custom CDN domain (e.g., `https://cdn.paayh.com`).
   - Disable direct `.r2.dev` public URLs in production once custom domain caching/WAF rules are active.
2. **Configure CORS & Caching Rules**
   - Allow `GET`, `HEAD`, `OPTIONS` with exposed headers `Accept-Ranges`, `Content-Range`, `Content-Length`, `ETag` and allowed origins matching web/mobile clients.
   - Set Cache Rule for versioned objects: `Cache-Control: public, max-age=31536000, immutable`.
3. **Backfill existing objects (zero downtime)**
   - Run `rclone copy supabase:<bucket> r2:paayh-media-prod/<bucket> --checksum --transfers 16` for each bucket in `ad-media`, `news`, `avatars`, `dp`, `banners`.
   - Re-run incrementally right before cutover so delta objects (including HLS `.m3u8` + `.ts` segments under `ad-media/hls/...`) are synced.
4. **Enable dual-write / upload-path parity BEFORE flipping `R2_PUBLIC_URL`**
   - **Important caveat:** `app/api/campaigns/upload-video-url/route.ts` returns an R2 `publicUrl` immediately whenever `R2_PUBLIC_URL` / `NEXT_PUBLIC_R2_PUBLIC_URL` is set, while client uploads still target Supabase presigned URLs and `lib/utils/transcoder.ts` uploads HLS artifacts to Supabase Storage. Before enabling `R2_PUBLIC_URL` in production, enable either:
     - Object replication / dual-write sync (Supabase -> R2 event webhook / continuous `rclone` sync), OR
     - Presigned R2 `PUT` uploads + R2 upload step inside `transcoder.ts`.
   - `toVercelCdnUrl()` intentionally leaves `.m3u8` playlists on their direct URL so relative segment paths never 404 during partial cutover.
5. **Cutover**
   - Set `R2_PUBLIC_URL=https://cdn.paayh.com` and `NEXT_PUBLIC_R2_PUBLIC_URL=https://cdn.paayh.com` in Render (`xea-web`) and Vercel/frontend build env.
   - Note: `lib/security/csp.ts` automatically adds `R2_PUBLIC_URL` / `NEXT_PUBLIC_R2_PUBLIC_URL` to CSP directives.
   - Legacy `/api/media/[...path]` requests automatically resolve to `R2_PUBLIC_URL` (`307` redirect with `max-age=300` for videos/Range requests; streaming immutable cache for small images).
6. **Verification**
   - Verify HTTP `200`/`206` Range requests on a sample MP4 from `cdn.paayh.com`.
   - Verify `cf-cache-status: HIT` on repeat requests and declining Supabase Storage egress metrics.
   - Spot-check `GET /api/media/ad-media/sample.mp4` returns `307 Location: https://cdn.paayh.com/ad-media/sample.mp4`.
7. **Instant Rollback**
   - Unset `R2_PUBLIC_URL` and `NEXT_PUBLIC_R2_PUBLIC_URL` and redeploy. Both `toVercelCdnUrl()` and `/api/media/[...path]` immediately revert to Supabase Storage CDN; `307` redirect `max-age=300` bounds browser transition to 5 minutes.

---

## 3. Kafka / Redpanda -> ClickHouse Event Bus Cutover Runbook

Modules:
- `lib/analytics/eventBusAdapter.ts` (zero-dependency pluggable adapter)
- `lib/clickhouse.ts` (opt-in hook; default remains `"redis_queue"`)
- `scripts/clickhouse/003_kafka_redpanda_event_bus_blueprint.sql` (commented ClickHouse Kafka Engine + MV + DLQ DDL)

### Topics & Partitioning

| Stream | Default Topic | Env Override | Partition Key | Target ClickHouse Table | Retention |
| --- | --- | --- | --- | --- | --- |
| Impressions | `xea.analytics.impressions.v1` | `EVENT_BUS_TOPIC_IMPRESSIONS` | `ad_id` | `default.ad_impressions_v2` (`ReplacingMergeTree(event_ver)`) | `7d` (RF >= 3) |
| CTA Clicks | `xea.analytics.cta_clicks.v1` | `EVENT_BUS_TOPIC_CTA_CLICKS` | `ad_id` | `default.ad_cta_clicks` (`ReplacingMergeTree(event_ver)`) | `7d` (RF >= 3) |
| Traffic Geo | `xea.analytics.traffic_geo.v1` | `EVENT_BUS_TOPIC_TRAFFIC_GEO` | `day_date:country_code` | `default.traffic_geo_daily` (`ReplacingMergeTree(event_ver)`) | `7d` (RF >= 3) |

### HTTP/REST Proxy Contract (PandaProxy / Confluent REST Proxy v2–v3 / Upstash Kafka REST)

- Endpoint: `POST ${EVENT_BUS_HTTP_URL}/topics/${encodeURIComponent(kafkaTopic)}`
- Headers:
  - `Content-Type: application/vnd.kafka.json.v2+json` (overridable via `EVENT_BUS_CONTENT_TYPE`)
  - `Authorization: Bearer ${EVENT_BUS_AUTH_TOKEN}` (only when `EVENT_BUS_AUTH_TOKEN` is set)
- Payload: `{ "records": [{ "key": "<partition_key>", "value": <EventBusEnvelope> }] }`
- Reliability:
  - Strict timeout (`3s` default, clamped `250ms..15s`).
  - Bounded transient retries (`2` retries on `429`, `5xx`, or network/timeout; never retries `400`/`401`/`403`/`404`).
  - **Zero `event_id` / `event_ver` regeneration** across retries or Redis fallback.
  - Per-record `offsets` inspection routes only failed records into the Rec #20 Redis queue fallback.
  - Raw `user_email` PII is rejected before publish (envelopes carry only `user_hash`).

### Cutover Steps

1. **Provision Redpanda / Kafka cluster** in the same VPC/region as ClickHouse Cloud and expose PandaProxy over TLS (`https://...`) with Bearer auth or mTLS gateway.
2. **Create topics** (`xea.analytics.impressions.v1`, `xea.analytics.cta_clicks.v1`, `xea.analytics.traffic_geo.v1`) with replication factor >= 3, `cleanup.policy=delete`, `retention.ms=604800000` (7d).
3. **Apply ClickHouse DDL**: review and uncomment `scripts/clickhouse/003_kafka_redpanda_event_bus_blueprint.sql`, replacing `<REDPANDA_BROKERS>`, and execute `event_bus_dlq`, `kafka_*`, and `mv_kafka_*` statements in ClickHouse SQL Console.
4. **Shadow / Parity Verification**
   - Point a canary worker / staging traffic at `EVENT_BUS_MODE=http_proxy` + `EVENT_BUS_HTTP_URL` + `EVENT_BUS_AUTH_TOKEN`.
   - Compare deduplicated counts (`SELECT count(), sum(count_delta) FROM default.ad_impressions_v2 FINAL WHERE event_date = today()`) against Redis queue flush totals and confirm `SELECT count() FROM default.event_bus_dlq` stays near `0`.
   - Monitor consumer lag on `clickhouse_impressions_v1_cg` / `clickhouse_cta_clicks_v1_cg`.
5. **Production Rollout**
   - Set `EVENT_BUS_MODE=http_proxy`, `EVENT_BUS_HTTP_URL`, and `EVENT_BUS_AUTH_TOKEN` on `xea-web` and `xea-background-worker`.
   - Keep `xea-background-worker` running its ClickHouse Redis flush timer so any transient HTTP fallback records in `ch:{...}:queue` drain automatically without data loss.
6. **Instant Rollback**
   - Set `EVENT_BUS_MODE=redis_queue` (or unset `EVENT_BUS_MODE` / `EVENT_BUS_HTTP_URL`). All producers immediately revert to the Rec #20 Cluster-tagged Redis queues with zero code deploy or data loss.

---

## 4. 500M+ DAU Capacity & Cost Guardrails Summary

Paired with [Recommendation #31](scale_redis_cluster_waf_bloom_rec31.md):

| Bottleneck | Rec #31 / #32 Mitigation | Primary Cost / Latency Guardrail |
| --- | --- | --- |
| Redis `CROSSSLOT` & `SCAN` | Hash-tagged `{stream}` keys + `:processing_index` SETs (Rec #31) | Eliminates cluster-wide keyspace scans & enables horizontal Redis Cluster sharding |
| Edge WAF / Rate-Limit RTT | Warm in-isolate blocklist snapshot + Cloudflare WAF IP Lists (Rec #31) | Drops abusive traffic at Cloudflare PoPs with 0 Upstash REST calls on warm path |
| Seen-Ad Memory Footprint | Compact Bloom filter (`1.25 KB`/user vs `36 KB` UUID set = `28.8×` smaller) (Rec #31) | Saves `~15.8 TiB` RAM at 500M users (pre-filter only; billing remains exact) |
| Media Egress Costs | Cloudflare R2 CDN (`R2_PUBLIC_URL`) + `307` direct video redirect | Eliminates Supabase Storage & serverless proxy bandwidth egress charges |
| Analytics Write Amplification | Redpanda/Kafka HTTP REST sink + ClickHouse `ReplacingMergeTree(event_ver)` MV | Decouples hot-path producers from ClickHouse; idempotent dedup + DLQ isolation |
| Multi-Region Compute Spend | Commented `frankfurt`/`singapore` blueprints + single `oregon` cron owner | Zero accidental regional billing until traffic justifies enabling; zero 3× cron runs |
