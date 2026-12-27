# Recommendation #31 — Redis Cluster Readiness, Active Processing SET Indexes, Edge Blocklist Snapshot & Compact Bloom Seen-Tracking

> **Scope note:** Strictly Recommendation #31. Multi-region compute topology, Cloudflare R2 CDN cutover, and Kafka/Redpanda -> ClickHouse event bus migration are deferred to Recommendation #32.

---

## 1. Redis Cluster `CROSSSLOT` Remediation

Shared helper: `lib/redis/clusterKeys.ts` (zero Node-only imports; implements official CRC16-XMODEM `% 16384` slot hashing and Redis Cluster `{hash_tag}` extraction).

### A. Single-slot `{hash_tag}` Buffer ↔ Processing Keys (Web + Edge Lockstep)

| Logical Stream | Previous Key | Cluster-Safe Key | Co-Located Index SET | Web / Edge Files |
| --- | --- | --- | --- | --- |
| Ad impressions | `buffer:ad_impressions` | `buffer:{ad_impressions}` | `buffer:{ad_impressions}:processing_index` | `lib/impressions/constants.ts`, `budgetReservation.ts`, `impressionFlushWorker.ts`, `earn-payout/claimGuards.ts`, `claimProcessor.ts`, `engagementActions.ts`, `campaigns-action/engagementHelpers.ts` |
| Mutual impressions | `buffer:ad_mutual_impressions` | `buffer:{ad_mutual_impressions}` | `buffer:{ad_mutual_impressions}:processing_index` | `lib/impressions/constants.ts`, `impressionFlushWorker.ts` |
| Highlight impressions | `buffer:highlight_impressions` | `buffer:{highlight_impressions}` | `buffer:{highlight_impressions}:processing_index` | `lib/impressions/constants.ts`, `highlightBuffer.ts` |
| Poll votes | `buffer:ad_poll_votes` | `buffer:{ad_poll_votes}` | `buffer:{ad_poll_votes}:processing_index` | `lib/impressions/constants.ts`, `impressionFlushWorker.ts`, `campaigns-action/engagementPollVote.ts` |
| Mutual adds | `buffer:ad_mutual_adds` | `buffer:{ad_mutual_adds}` | `buffer:{ad_mutual_adds}:processing_index` | `lib/impressions/constants.ts`, `lib/earn/mutualHandler.ts`, `earn-payout/engagementActions.ts` |
| CTA clicks (10 types) | `buffer:clicks_<type>` | `buffer:{clicks_<type>}` | `buffer:{clicks_<type>}:processing_index` | `lib/impressions/constants.ts`, `campaigns-action/engagementSeenClick.ts` |
| Admin market telemetry | `buffer:admin_ad_cta_clicks`, `buffer:admin_imp_*` | `buffer:{admin_ad_cta_clicks}`, `buffer:{admin_imp_*}` | `...:processing_index` | `lib/admin/marketTelemetryBuffer.ts`, `campaigns-action/engagementPollVote.ts`, `engagementSeenClick.ts` |
| ATW score deltas | `buffer:atw_score_deltas` | `buffer:{atw_score_deltas}` | `buffer:{atw_score_deltas}:processing_index` | `lib/atwBuffer.ts`, `lib/utils/activityTracker.ts`, `app/api/monetize/*`, `user-action/monetization.ts` |
| Affiliate yield | `xea:affiliate:yield:buffer:v1` | `xea:affiliate:{yield}:buffer:v1` | `xea:affiliate:{yield}:buffer:v1:processing_index` | `lib/affiliateEngine.ts` |
| Fraud intercepted | `fraud:intercepted:buffer:v1` | `fraud:{intercepted}:buffer:v1` | `fraud:{intercepted}:buffer:v1:processing_index` | `lib/security/fraudTelemetry.ts` |
| Bookmark deltas | `buffer:ad_bookmark_deltas` | `buffer:{ad_bookmark_deltas}` | `buffer:{ad_bookmark_deltas}:processing_index` | `lib/bookmarks/bookmarkBuffers.ts`, `campaigns-action/bookmarks.ts` |
| Bookmark last viewed | `buffer:bookmark_last_viewed` | `buffer:{bookmark_last_viewed}` | `buffer:{bookmark_last_viewed}:processing_index` | `lib/bookmarks/bookmarkBuffers.ts` |
| Bookmark msg shards | `queue:bookmark_messages:<0..15>` / `bookmark:msg_cd:<adId>` | `queue:{bm_s<shard>}:bookmark_messages:<shard>` / `bookmark:{bm_s<shard>}:msg_cd:<adId>` | `queue:{bm_s<shard>}:bookmark_messages:<shard>:processing_index` | `lib/bookmarks/bookmarkBuffers.ts`, `bookmarkCampaignActions.ts`, `campaigns-action/bookmarks.ts` |
| Bookmark msg legacy | `queue:bookmark_messages` | `queue:{bm_legacy}:bookmark_messages` | `queue:{bm_legacy}:bookmark_messages:processing_index` | `lib/bookmarks/bookmarkBuffers.ts` |
| ClickHouse queues | `ch:{impressions}:queue`, `ch:{cta_clicks}:queue`, `ch:{traffic_geo}:queue` | unchanged (already hash-tagged) | `ch:{...}:processing_index` | `lib/clickhouse.ts` |

### B. Per-Entity Multi-Key Lua Scripts

- `lib/security/adminGuard.ts`: `admin:velocity:{<email>}:daily:<YYYY-MM-DD>` and `admin:velocity:{<email>}:hourly:<YYYY-MM-DDTHH>` share `{<email>}`.
- `app/api/highlights/impression/route.ts`, `app/api/highlights/route.ts`, and `supabase/functions/campaigns-action/engagementHelpers.ts`: `hl:views:{<email>}:<YYYY-MM-DD>` and `hl:views_lifetime:{<email>}` share `{<email>}`.

### C. Cross-Entity Scripts Split into Single-Slot / Single-Key Atomic Operations

- **`LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG`** (`lib/bookmarks/bookmarkBuffers.ts` + `supabase/functions/campaigns-action/bookmarks.ts`): reduced from 5 cross-slot keys to 2 keys sharing `{bm_s<shard>}` (`cdKey` + `shardKey`). Pending bucket writes (`pending:bm_msg:<bucket>`) and cache invalidations (`ad:detail:<adId>`, `user:campaigns:<email>`) run in a follow-up pipeline immediately after Lua returns `OK`, keeping all existing `pending:bm_msg:*` readers unchanged.
- **`lib/earn/pohTokenBurn.ts` & `supabase/functions/earn-payout/tokenAndArchive.ts`**: cross-entity earn/mutual/PoH Lua scripts combining user-scoped keys (`lock:attention_pace:<email>`, `lock:mutual_pace:<email>`, `user:poh_retries:<email>:<adId>`, `used:telemetry:<email>:<hash>`) with token-scoped keys (`used:feed_token:<hash>`, `used:earn_token:<hash>`, `used:mutual_token:<hash>`, `used:feed_progress:<hash>`, `lock:earn_claim:<hash>`) were split into single-key atomic `SET ... NX EX` / `EXISTS` / 1-key `ATOMIC_INCR_EXPIRE_LUA` / 1-key `RELEASE_OWNER_LOCK_LUA` rollback steps. All existing key names remain intact for full Web ↔ Edge parity and zero hot-key co-location.

---

## 2. Active `:processing_index` SET Replacing Keyspace `SCAN MATCH`

Hot-path keyspace `SCAN MATCH` loops have been removed from:
- `lib/impressions/budgetReservation.ts` (`getInFlightProcessingCount`)
- `lib/ads/impressionFlushWorker.ts` (`recoverOrphanedProcessingKeys`)
- `lib/impressions/highlightBuffer.ts` (uses `recoverOrphanedProcessingKeys` + 3-key Lua `SADD`/`SREM`)
- `lib/clickhouse.ts` (`recoverOrphanedClickHouseProcessingKeys`)
- `lib/affiliateEngine.ts` (`recoverOrphanedAffiliateProcessingKeys`)

Every rename/claim atomically registers the processing batch key with `SADD` into `<baseKey>:processing_index`. Completion and recovery remove it with `SREM`. Recovery reads only that tiny SET via bounded `SSCAN` (fallback `SMEMBERS`) and prunes missing (`EXISTS === 0`) or malformed entries with `SREM`.

### Rolling Deploy / Pre-Rec-#31 Key Drain

1. Deploy Web and Edge functions together so writers and flushers use the hash-tagged keys and `:processing_index` SETs in lockstep.
2. During cutover, run a one-time maintenance script invoking `legacyScanOrphanedProcessingKeysOnce("<old_base_key>")` (exported from `lib/ads/impressionFlushWorker.ts`) for any pre-deploy unindexed `:processing:*` keys (not called on the hot path).
3. Drain legacy un-tagged buffers (`buffer:ad_impressions`, `buffer:clicks_*`, etc.) once before removing any transition monitoring.

---

## 3. Edge Blocklist Snapshot & Cloudflare WAF / Vercel Edge Config Rollout

Module: `lib/security/edgeBlocklistSnapshot.ts`, wired into `middleware.ts`.

### Runtime Flow

1. **Warm in-isolate snapshot** (default TTL `45s`, configurable via `EDGE_BLOCKLIST_SNAPSHOT_TTL_MS`, clamped `5s..300s`): O(1) synchronous `Set` lookup for exact IP, IPv4 `/24` subnet, optional blocked user tokens, and `readonlyLockdown`. **0 Upstash REST calls on the hot path.**
2. **Optional Edge KV / Config snapshot URL** (`EDGE_BLOCKLIST_SNAPSHOT_URL` + optional `EDGE_BLOCKLIST_SNAPSHOT_TOKEN` Bearer auth): serves compact JSON `{ version, readonlyLockdown, blockedIps, blockedSubnets24, blockedUsers }`.
3. **Single-flight coalesced Upstash REST fallback**: when cold/expired and no snapshot URL succeeds, concurrent requests share **one** `inFlightRefresh` calling `HGETALL secsig:v1:blocked_ips` + `GET system:readonly_lockdown`.
4. **Fail-closed transient handling**: on timeout/error/non-200, keeps the previous warm snapshot (so known-blocked IPs/users and active lockdown stay enforced) with a `5s` retry backoff.
5. Rec #9 per-request CSP nonce generation, `x-nonce` forwarding, trusted IP extraction, and CSRF verification remain unchanged.

### Zero-Origin-Hit Rollout at 500M+ DAU

1. **Cloudflare WAF IP Lists push sync**: Admin `blockIpAddress` / `unblockIpAddress` mutations emit to a queue/cron worker that syncs active exact IPs and `/24` CIDRs to a Cloudflare Account IP List via API (`PATCH /accounts/{id}/rules/lists/{list_id}/items`) attached to a WAF Custom Rule (`ip.src in $paayh_blocklist -> Block`). Malicious traffic is dropped at Cloudflare PoPs before invoking Next.js middleware.
2. **Edge Snapshot JSON publication**: Publish the signed/authenticated snapshot JSON to **Cloudflare KV / R2** (via Worker endpoint) or **Vercel Edge Config**, and set `EDGE_BLOCKLIST_SNAPSHOT_URL` + `EDGE_BLOCKLIST_SNAPSHOT_TOKEN`.
3. **Emergency read-only lockdown**: Flip `readonlyLockdown: true` in the snapshot (and Redis `system:readonly_lockdown`) so every PoP isolate enforces HTTP `503` on mutations within 1 TTL window with zero per-request Upstash traffic.

---

## 4. Compact Bloom Filter Seen-Tracking Strategy (500M+ Users)

Module: `lib/feed/seenBloomFilter.ts` (zero-dependency pure TS; FNV-1a + Murmur3-style double hashing; binary versioned header + packed bitset; Base64 & `Uint8Array` round-trip).

> **Authoritative contract:** Bloom filters are strictly for **feed candidate pre-filtering** (`mightContain(adId) === false` => definitely NOT seen; `true` => probably seen, MUST confirm authoritative cap via `user:freq_lifetime` / PostgreSQL `ad_impressions`). Billing, payouts, and Rec #15 / Rec #18 frequency caps remain exact.

### Memory Math at 500,000,000 Users

| Design | Per User (1,000 recent ad IDs) | 500M Users Total | False Negative Rate | False Positive Rate |
| --- | --- | --- | --- | --- |
| Raw UUID String Set (`36 B/ID`) | `36,000 B` (~35.2 KiB) | `16,764 GiB` (~16.4 TiB) | 0% | 0% |
| Compact Bloom (`m = 10,000 bits`, `k = 7`) | `1,250 B` (~1.22 KiB, + `6 B` header in serialized payload) | `582 GiB` (~0.57 TiB) | **0%** | ~0.82% |
| **Savings** | **28.8× smaller** | **~15.8 TiB saved** | Guaranteed 0% | Pre-filter only |

Exact values can be computed anytime via `estimateFleetBloomMemoryBytes(500_000_000, 1000, 0.0082)` in `lib/feed/seenBloomFilter.ts`.

### Storage Options

- **Pure-byte Redis strings (`GETRANGE` / `SETBIT`)**: Works on vanilla Redis Cluster & Upstash without modules. Store raw `filter.rawBits()` at `seen:bf:{<email>}` with TTL; update single-user bits in O(k) `SETBIT` calls or load compact `1.25 KB` payload once per feed request.
- **Redis Stack / RedisBloom (`BF.RESERVE` / `BF.ADD` / `BF.MEXISTS`)**: If migrating to Redis Enterprise/Stack with Bloom module, reserve with `BF.RESERVE seen:bf:{<email>} 0.0082 1000` for native server-side bit manipulation and automatic scaling filters.

### False-Positive Handling

1. Feed ranker checks `bloom.mightContain(adId)`:
   - `false` -> candidate is guaranteed unseen; keep eligible for feed immediately.
   - `true` -> candidate is *probably* seen; deprioritize or verify against `user:freq_lifetime` / DB `ad_impressions` before hard-excluding or paying out.
2. When a user's filter fill ratio approaches 50%, rotate/refresh from recent `ad_impressions` so FPR stays near ~0.82%.
