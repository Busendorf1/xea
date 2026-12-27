import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

describe("Bookmark Cost Guard: circuit breaker, shedding, singleflight & L1 caches", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
  });

  afterEach(async () => {
    const guard = await import("../bookmarks/bookmarkCostGuard");
    guard.resetBookmarkGuardsForTest();
    vi.useRealTimers();
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("opens circuit for 30s after 5 failures within 30s and allows single half-open probe", async () => {
    const guard = await import("../bookmarks/bookmarkCostGuard");
    guard.resetBookmarkGuardsForTest();

    expect(guard.isBookmarkDbCircuitOpen()).toBe(false);
    for (let i = 0; i < 4; i++) {
      guard.recordBookmarkDbFailure(new Error("timeout"));
      expect(guard.isBookmarkDbCircuitOpen()).toBe(false);
    }

    // 5th consecutive failure opens circuit
    guard.recordBookmarkDbFailure(new Error("timeout"));
    expect(guard.isBookmarkDbCircuitOpen()).toBe(true);
    expect(guard.tryAcquireBookmarkDbSlot("read")).toBeNull();

    // Advance 29s: still open
    vi.advanceTimersByTime(29_000);
    expect(guard.isBookmarkDbCircuitOpen()).toBe(true);
    expect(guard.tryAcquireBookmarkDbSlot("read")).toBeNull();

    // Advance past 30s: half-open probe allowed once while concurrent requests wait
    vi.advanceTimersByTime(1_500);
    expect(guard.isBookmarkDbCircuitOpen()).toBe(false);
    const probeRelease = guard.tryAcquireBookmarkDbSlot("read");
    expect(probeRelease).not.toBeNull();
    expect(guard.isBookmarkDbCircuitOpen()).toBe(true);
    expect(guard.tryAcquireBookmarkDbSlot("read")).toBeNull();

    // If probe fails, circuit re-opens immediately for another 30s
    probeRelease!();
    guard.recordBookmarkDbFailure(new Error("still down"));
    expect(guard.isBookmarkDbCircuitOpen()).toBe(true);
    expect(guard.tryAcquireBookmarkDbSlot("read")).toBeNull();

    // Advance 30s again and succeed -> circuit closes
    vi.advanceTimersByTime(30_500);
    const probe2 = guard.tryAcquireBookmarkDbSlot("write");
    expect(probe2).not.toBeNull();
    probe2!();
    guard.recordBookmarkDbSuccess();
    expect(guard.isBookmarkDbCircuitOpen()).toBe(false);
  });

  it("enforces read (15 in-flight, 60/s) and write (8 in-flight, 25/s) shedding", async () => {
    const guard = await import("../bookmarks/bookmarkCostGuard");
    guard.resetBookmarkGuardsForTest();

    const readReleases: Array<() => void> = [];
    for (let i = 0; i < 15; i++) {
      const rel = guard.tryAcquireBookmarkDbSlot("read");
      expect(rel).not.toBeNull();
      readReleases.push(rel!);
    }
    expect(guard.tryAcquireBookmarkDbSlot("read")).toBeNull();
    for (const rel of readReleases) rel();

    // Remaining 45 read slots in the same 1s window succeed, 61st sheds
    for (let i = 0; i < 45; i++) {
      const rel = guard.tryAcquireBookmarkDbSlot("read");
      expect(rel).not.toBeNull();
      rel!();
    }
    expect(guard.tryAcquireBookmarkDbSlot("read")).toBeNull();

    // Write slots: 8 concurrent, 25/s
    const writeReleases: Array<() => void> = [];
    for (let i = 0; i < 8; i++) {
      const rel = guard.tryAcquireBookmarkDbSlot("write");
      expect(rel).not.toBeNull();
      writeReleases.push(rel!);
    }
    expect(guard.tryAcquireBookmarkDbSlot("write")).toBeNull();
    for (const rel of writeReleases) rel();
    for (let i = 0; i < 17; i++) {
      const rel = guard.tryAcquireBookmarkDbSlot("write");
      expect(rel).not.toBeNull();
      rel!();
    }
    expect(guard.tryAcquireBookmarkDbSlot("write")).toBeNull();

    // Next 1s window resets rate counter
    vi.advanceTimersByTime(1_001);
    const freshRead = guard.tryAcquireBookmarkDbSlot("read");
    const freshWrite = guard.tryAcquireBookmarkDbSlot("write");
    expect(freshRead).not.toBeNull();
    expect(freshWrite).not.toBeNull();
    freshRead!();
    freshWrite!();
  });

  it("deduplicates concurrent requests via singleflight coalesceBookmarkRequest and tracks throttles/cooldowns", async () => {
    const guard = await import("../bookmarks/bookmarkCostGuard");
    guard.resetBookmarkGuardsForTest();

    let execCount = 0;
    const work = async () => {
      execCount += 1;
      await Promise.resolve();
      return { total: 999 };
    };

    const [a, b, c] = await Promise.all([
      guard.coalesceBookmarkRequest("summary:user@example.com", work),
      guard.coalesceBookmarkRequest("summary:user@example.com", work),
      guard.coalesceBookmarkRequest("summary:user@example.com", work),
    ]);
    expect(execCount).toBe(1);
    expect(a).toEqual({ total: 999 });
    expect(b).toEqual({ total: 999 });
    expect(c).toEqual({ total: 999 });

    // Last-viewed DB fallback throttle (5 minutes)
    expect(guard.shouldThrottleLastViewedDbFallback("User@Example.com")).toBe(false);
    guard.markLastViewedDbFallbackWritten("User@Example.com");
    expect(guard.shouldThrottleLastViewedDbFallback("user@example.com")).toBe(true);
    vi.advanceTimersByTime(5 * 60 * 1_000 + 1);
    expect(guard.shouldThrottleLastViewedDbFallback("user@example.com")).toBe(false);

    // 24h message cooldown L1 cache
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    guard.setL1MessageCooldown("ad-1", futureIso);
    expect(guard.getL1MessageCooldown("ad-1")).toBe(futureIso);
    vi.advanceTimersByTime(3_600_001);
    expect(guard.getL1MessageCooldown("ad-1")).toBeNull();
  });
});

describe("Two-Phase Write-Behind Bookmark Buffers & Chunked Cleanup", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("buffers deltas, last_viewed, and sales messages, and restores processing keys on DB error", async () => {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    const lists = new Map<string, string[]>();
    const sets = new Map<string, Set<string>>();

    const getHash = (k: string) => {
      let h = hashes.get(k);
      if (!h) {
        h = new Map<string, string>();
        hashes.set(k, h);
      }
      return h;
    };

    const mockRedis = {
      status: "ready",
      hincrby: vi.fn(async (k: string, f: string, d: number) => {
        const h = getHash(k);
        const next = Number(h.get(f) || 0) + d;
        h.set(f, String(next));
        return next;
      }),
      hmget: vi.fn(async (k: string, ...fields: string[]) => {
        const h = hashes.get(k);
        return fields.map((f) => (h?.has(f) ? h.get(f)! : null));
      }),
      hset: vi.fn(async (k: string, f: string, v: string) => {
        getHash(k).set(f, v);
        return 1;
      }),
      hget: vi.fn(async (k: string, f: string) => hashes.get(k)?.get(f) ?? null),
      hdel: vi.fn(async (k: string, ...fields: string[]) => {
        const h = hashes.get(k);
        if (!h) return 0;
        let count = 0;
        for (const f of fields) {
          if (h.delete(f)) count += 1;
        }
        return count;
      }),
      set: vi.fn(async (k: string, v: string) => {
        kv.set(k, v);
        return "OK";
      }),
      get: vi.fn(async (k: string) => kv.get(k) ?? null),
      del: vi.fn(async (...keys: string[]) => {
        let count = 0;
        for (const k of keys) {
          if (kv.delete(k)) count += 1;
          if (hashes.delete(k)) count += 1;
          if (lists.delete(k)) count += 1;
        }
        return count;
      }),
      llen: vi.fn(async (k: string) => (lists.get(k) || []).length),
      rpush: vi.fn(async (k: string, v: string) => {
        const arr = lists.get(k) || [];
        arr.push(v);
        lists.set(k, arr);
        return arr.length;
      }),
      expire: vi.fn(async () => 1),
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null)),
      sadd: vi.fn(async (k: string, m: string) => {
        let s = sets.get(k);
        if (!s) {
          s = new Set();
          sets.set(k, s);
        }
        s.add(m);
        return 1;
      }),
      srandmember: vi.fn(async (k: string, count: number) => Array.from(sets.get(k) || []).slice(0, count)),
      srem: vi.fn(async (k: string, m: string) => (sets.get(k)?.delete(m) ? 1 : 0)),
      keys: vi.fn(async () => []),
      eval: vi.fn(async (lua: string, numKeys: number, ...rest: any[]) => {
        const keys = rest.slice(0, numKeys);
        const argv = rest.slice(numKeys);
        const key1 = keys[0];
        const key2 = keys[1];
        const key3 = keys[2];
        const arg1 = argv[0];
        if (lua.includes("LRANGE") && lua.includes("LTRIM")) {
          const src = lists.get(key1) || [];
          const n = Math.min(src.length, Number(arg1 || 500));
          if (n === 0) return [];
          const popped = src.splice(0, n);
          lists.set(key1, src);
          lists.set(key2, [...(lists.get(key2) || []), ...popped]);
          if (key3) {
            let s = sets.get(key3);
            if (!s) {
              s = new Set();
              sets.set(key3, s);
            }
            s.add(key2);
          }
          return popped;
        }
        if (lua.includes("LPUSH")) {
          const proc = lists.get(key1) || [];
          const dest = lists.get(key2) || [];
          lists.set(key2, [...proc, ...dest]);
          lists.delete(key1);
          if (key3) sets.get(key3)?.delete(key1);
          return true;
        }
        if (lua.includes("RENAME")) {
          const src = hashes.get(key1);
          if (!src || src.size === 0) return [];
          hashes.set(key2, new Map(src));
          hashes.delete(key1);
          if (key3) {
            let s = sets.get(key3);
            if (!s) {
              s = new Set();
              sets.set(key3, s);
            }
            s.add(key2);
          }
          const flat: string[] = [];
          for (const [f, v] of src.entries()) flat.push(f, v);
          return flat;
        }
        if (lua.includes("HINCRBY")) {
          const proc = hashes.get(key1);
          if (proc) {
            const dest = getHash(key2);
            for (const [f, v] of proc.entries()) {
              dest.set(f, String(Number(dest.get(f) || 0) + Number(v)));
            }
            hashes.delete(key1);
          }
          if (key3) sets.get(key3)?.delete(key1);
          return true;
        }
        if (lua.includes("oldTs > curTs")) {
          const proc = hashes.get(key1);
          if (proc) {
            const dest = getHash(key2);
            for (const [f, v] of proc.entries()) {
              const cur = dest.get(f);
              if (!cur || v > cur) dest.set(f, v);
            }
            hashes.delete(key1);
          }
          if (key3) sets.get(key3)?.delete(key1);
          return true;
        }
        return [];
      }),
    };

    let failFlush = false;
    let clearCalls = 0;
    const rpcMock = vi.fn(async (fnName: string, args: any) => {
      if (failFlush) {
        return { data: null, error: { message: "DB transient failure" } };
      }
      if (fnName === "flush_bookmark_messages_batch") {
        return { data: { inserted: args.p_ad_ids.length, skipped: 0 }, error: null };
      }
      if (fnName === "apply_ad_bookmark_count_deltas_batch") {
        return { data: args.p_ad_ids.length, error: null };
      }
      if (fnName === "flush_bookmark_last_viewed_batch") {
        return { data: args.p_emails.length, error: null };
      }
      if (fnName === "clear_ad_bookmarks_atomic") {
        clearCalls += 1;
        // 1st chunk deletes 5000 with hasMore=true, 2nd chunk deletes 250 with hasMore=false
        return clearCalls === 1
          ? { data: { deleted: 5000, hasMore: true }, error: null }
          : { data: { deleted: 250, hasMore: false }, error: null };
      }
      return { data: null, error: null };
    });

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcMock },
      supabaseReadOnly: { rpc: rpcMock },
    }));
    vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
      recoverOrphanedProcessingKeys: vi.fn(async () => {}),
    }));

    const buffers = await import("../bookmarks/bookmarkBuffers");

    // 1. Buffer deltas, last_viewed, and sales message + deleted ad cleanup
    expect(await buffers.bufferAdBookmarkCountDelta("ad-1", 1)).toBe(true);
    expect(await buffers.bufferAdBookmarkCountDelta("ad-1", 1)).toBe(true);
    expect(await buffers.bufferAdBookmarkCountDelta("ad-2", -1)).toBe(true);
    expect(await buffers.getPendingBookmarkCountDeltas(["ad-1", "ad-2"])).toEqual({
      "ad-1": 2,
      "ad-2": -1,
    });

    const viewedIso = "2026-12-08T12:00:00.000Z";
    const msgSentIso = new Date().toISOString();
    expect(await buffers.bufferUserBookmarkLastViewed("Viewer@Example.com", viewedIso)).toBe(true);
    expect(await buffers.getBufferedBookmarkLastViewed("viewer@example.com")).toBe(viewedIso);

    kv.set("ad:detail:ad-msg-1", JSON.stringify({ id: "ad-msg-1" }));
    const enq = await buffers.enqueueBookmarkSalesMessage({
      adId: "ad-msg-1",
      advertiserEmail: "adv@example.com",
      message: "Hello, your saved offer is live.",
      sentAt: msgSentIso,
    });
    expect(enq).toEqual({ ok: true });
    expect(kv.has("ad:detail:ad-msg-1")).toBe(false);

    const pendingMsgs = await buffers.getPendingBookmarkMessagesByAdIds(["ad-msg-1"]);
    expect(pendingMsgs.get("ad-msg-1")?.message).toBe("Hello, your saved offer is live.");

    await buffers.enqueueDeletedAdBookmarkCleanup("ad-del-1");

    const shardKey = buffers.getBookmarkMsgShardKey(buffers.getBookmarkMsgShard("ad-msg-1"));

    // 2. Simulate DB failure -> two-phase rollback restores messages, deltas, and last_viewed
    failFlush = true;
    const failedRes = await buffers.flushBookmarkBuffersToDB();
    expect(failedRes.flushedMessages).toBe(0);
    expect(failedRes.flushedCounts).toBe(0);
    expect(failedRes.flushedViews).toBe(0);
    expect((lists.get(shardKey) || []).length).toBe(1);
    expect(hashes.get(buffers.REDIS_KEY_BOOKMARK_DELTAS)?.get("ad-1")).toBe("2");
    expect(hashes.get(buffers.REDIS_KEY_BOOKMARK_LAST_VIEWED)?.get("viewer@example.com")).toBe(
      viewedIso
    );

    // 3. Recover DB -> flush succeeds and drains both chunks of deleted-ad cleanup
    failFlush = false;
    const okRes = await buffers.flushBookmarkBuffersToDB();
    expect(okRes).toEqual({
      flushedMessages: 1,
      flushedCounts: 2,
      flushedViews: 1,
      cleanedBookmarkRows: 5250,
    });
    expect(sets.get(buffers.REDIS_KEY_DELETED_BOOKMARK_ADS)?.has("ad-del-1")).toBe(false);
    expect((lists.get(shardKey) || []).length).toBe(0);
  });

  it("sheds sales message enqueue with queue_full when shard depth reaches 100,000 (1.6M total capacity)", async () => {
    const mockRedis = {
      status: "ready",
      llen: vi.fn(async () => 100_000),
      rpush: vi.fn(),
    };
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn() },
    }));
    vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
      recoverOrphanedProcessingKeys: vi.fn(async () => {}),
    }));

    const buffers = await import("../bookmarks/bookmarkBuffers");
    const res = await buffers.enqueueBookmarkSalesMessage({
      adId: "ad-full",
      advertiserEmail: "adv@example.com",
      message: "Still available today.",
      sentAt: new Date().toISOString(),
    });
    expect(res).toEqual({ ok: false, reason: "queue_full" });
    expect(mockRedis.rpush).not.toHaveBeenCalled();
  });
});

describe("Unlimited Bookmarks, ETag 304, Cursor Pagination & Write-Behind Route/Service", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("supports unlimited summary (>100), ETag 304, cursor pagination, and DB-SHED degraded headers", async () => {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    const lists = new Map<string, string[]>();

    const ad1 = "11111111-1111-4111-8111-111111111111";
    const ad2 = "22222222-2222-4222-8222-222222222222";
    const ad3 = "33333333-3333-4333-8333-333333333333";

    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => kv.get(k) ?? null),
      set: vi.fn(async (k: string, v: string) => {
        kv.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (...keys: string[]) => {
        let n = 0;
        for (const k of keys) {
          if (kv.delete(k)) n += 1;
        }
        return n;
      }),
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null)),
      hset: vi.fn(async (k: string, f: string, v: string) => {
        const h = hashes.get(k) || new Map<string, string>();
        h.set(f, v);
        hashes.set(k, h);
        return 1;
      }),
      hget: vi.fn(async (k: string, f: string) => hashes.get(k)?.get(f) ?? null),
      hincrby: vi.fn(async (k: string, f: string, d: number) => {
        const h = hashes.get(k) || new Map<string, string>();
        const next = Number(h.get(f) || 0) + d;
        h.set(f, String(next));
        hashes.set(k, h);
        return next;
      }),
      hmget: vi.fn(async (k: string, ...fields: string[]) =>
        fields.map((f) => hashes.get(k)?.get(f) ?? null)
      ),
      pipeline: vi.fn(() => {
        const ops: Array<() => any> = [];
        const pipe: any = {
          smismember: vi.fn((_k: string, ...ids: string[]) => {
            ops.push(() => [null, ids.map(() => 0)]);
            return pipe;
          }),
          sismember: vi.fn(() => {
            ops.push(() => [null, 0]);
            return pipe;
          }),
          exec: vi.fn(async () => ops.map((fn) => fn())),
        };
        return pipe;
      }),
    };

    const readRpcMock = vi.fn(async (fnName: string, params: any) => {
      if (fnName === "get_user_bookmark_summary_atomic") {
        return {
          data: {
            unreadCount: 142,
            totalBookmarks: 1250,
            bookmarkedAdIds: [ad1, ad2, ad3],
          },
          error: null,
        };
      }
      if (fnName === "get_user_bookmarks_page_atomic") {
        if (!params.p_cursor_sort_ts) {
          // limit=2 -> returns 3 rows (limit+1) so hasMore=true
          return {
            data: [
              {
                ad_id: ad1,
                bookmarked_at: "2026-12-08T10:00:00.000Z",
                sort_ts: "2026-12-08T11:00:00.000Z",
                last_bookmark_message: "Offer still active",
                last_bookmark_message_at: "2026-12-08T11:00:00.000Z",
              },
              {
                ad_id: ad2,
                bookmarked_at: "2026-12-08T09:00:00.000Z",
                sort_ts: "2026-12-08T09:00:00.000Z",
                last_bookmark_message: null,
                last_bookmark_message_at: null,
              },
              {
                ad_id: ad3,
                bookmarked_at: "2026-12-08T08:00:00.000Z",
                sort_ts: "2026-12-08T08:00:00.000Z",
                last_bookmark_message: null,
                last_bookmark_message_at: null,
              },
            ],
            error: null,
          };
        }
        return {
          data: [
            {
              ad_id: ad3,
              bookmarked_at: "2026-12-08T08:00:00.000Z",
              sort_ts: "2026-12-08T08:00:00.000Z",
              last_bookmark_message: null,
              last_bookmark_message_at: null,
            },
          ],
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const adminRpcMock = vi.fn(async (fnName: string, params: any) => {
      if (fnName === "toggle_ad_bookmark_atomic") {
        expect(params.p_skip_ad_counter).toBe(true);
        return {
          data: { success: true, bookmarked: true, changed: true, bookmarkCount: 10 },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const readFromMock = vi.fn((table: string) => {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        maybeSingle: vi.fn(async () => ({
          data: { mutuals: [], bookmarks_last_viewed_at: null },
          error: null,
        })),
        then: (resolve: any) => {
          if (table === "addsactive") {
            return Promise.resolve({
              data: [ad1, ad2, ad3].map((id) => ({
                id,
                user_email: "adv@example.com",
                ad_content: `Ad ${id}`,
                impressions: 500,
                impression_count: 10,
                completed_at: null,
                is_paused: false,
              })),
              error: null,
            }).then(resolve);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve);
        },
      };
      return chain;
    });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "viewer@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: adminRpcMock, from: readFromMock },
      supabaseReadOnly: { rpc: readRpcMock, from: readFromMock },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/feed/publisherProfiles", () => ({
      hydratePublisherProfiles: vi.fn(async () => {}),
      sanitizePublicFeedItems: vi.fn((items: any[]) => ({ items, profiles: {} })),
    }));
    vi.doMock("@/lib/feed/pollVoteCache", () => ({
      hydrateFeedPollAndStyleMetadata: vi.fn(async (_db: any, items: any[]) => items),
    }));
    vi.doMock("@/lib/targeting/tokensAndGeo", () => ({
      signAdImpressionToken: vi.fn(() => "tok"),
    }));

    const { GET, POST } = await import("../../app/api/bookmarks/route");

    // 1. Summary returns unlimited unreadCount=142 & totalBookmarks=1250 + ETag
    const s1 = await GET(new NextRequest("http://localhost/api/bookmarks?mode=summary"));
    expect(s1.status).toBe(200);
    const etag = s1.headers.get("ETag");
    expect(etag).toBeTruthy();
    expect(s1.headers.get("Cache-Control")).toBe("private, no-cache, must-revalidate");
    const s1Json = await s1.json();
    expect(s1Json.unreadCount).toBe(142);
    expect(s1Json.totalBookmarks).toBe(1250);

    // 2. Conditional GET with matching If-None-Match returns 304 Not Modified
    const s304 = await GET(
      new NextRequest("http://localhost/api/bookmarks?mode=summary", {
        headers: { "if-none-match": etag! },
      })
    );
    expect(s304.status).toBe(304);

    // 3. Cursor-paginated feed page 1 -> nextCursor + write-behind last_viewed
    const p1 = await GET(new NextRequest("http://localhost/api/bookmarks?limit=2"));
    expect(p1.status).toBe(200);
    const p1Json = await p1.json();
    expect(p1Json.ads).toHaveLength(2);
    expect(p1Json.hasMore).toBe(true);
    expect(p1Json.nextCursor).toBeTruthy();
    expect(hashes.get("buffer:{bookmark_last_viewed}")?.get("viewer@example.com")).toBeTruthy();
    expect(kv.has(`ad:detail:${ad1}`)).toBe(true);

    // Page 2 using nextCursor
    const p2 = await GET(
      new NextRequest(`http://localhost/api/bookmarks?limit=2&cursor=${encodeURIComponent(p1Json.nextCursor)}`)
    );
    expect(p2.status).toBe(200);
    const p2Json = await p2.json();
    expect(p2Json.ads).toHaveLength(1);
    expect(p2Json.ads[0].id).toBe(ad3);
    expect(p2Json.hasMore).toBe(false);
    expect(p2Json.nextCursor).toBeNull();

    // 4. Toggle skips addsactive counter lock and buffers delta into Redis
    const toggleRes = await POST(
      new NextRequest("http://localhost/api/bookmarks", {
        method: "POST",
        body: JSON.stringify({ adId: ad1, action: "add" }),
      })
    );
    expect(toggleRes.status).toBe(200);
    expect(hashes.get("buffer:{ad_bookmark_deltas}")?.get(ad1)).toBe("1");

    // 5. Open circuit breaker -> summary returns DB-SHED + Retry-After: 60 (never 304) and POST returns 503 Retry-After: 15
    const guard = await import("../bookmarks/bookmarkCostGuard");
    for (let i = 0; i < 5; i++) guard.recordBookmarkDbFailure(new Error("boom"));
    const summaryModule = await import("../bookmarks/bookmarkSummaryAndToggle");
    await summaryModule.invalidateBookmarkSummaryCache("viewer@example.com");

    const shedSummary = await GET(
      new NextRequest("http://localhost/api/bookmarks?mode=summary", {
        headers: { "if-none-match": etag! },
      })
    );
    expect(shedSummary.status).toBe(200);
    expect(shedSummary.headers.get("Retry-After")).toBe("60");
    expect(shedSummary.headers.get("X-Guard")).toBe("DB-SHED");
    const shedJson = await shedSummary.json();
    expect(shedJson.degraded).toBe(true);

    const shedToggle = await POST(
      new NextRequest("http://localhost/api/bookmarks", {
        method: "POST",
        body: JSON.stringify({ adId: ad1, action: "toggle" }),
      })
    );
    expect(shedToggle.status).toBe(503);
    expect(shedToggle.headers.get("Retry-After")).toBe("15");

    guard.resetBookmarkGuardsForTest();
    void lists;
  });
});

describe("Bookmark Campaign Actions: Redis Queue Enqueue, Rollback & Chunked Clear", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("enqueues reminder messages with NX cooldown lock, rolls back on queue_full, and enqueues chunked cleanup", async () => {
    const adId = "44444444-4444-4444-8444-444444444444";
    const kv = new Map<string, string>();
    const lists = new Map<string, string[]>();
    const sets = new Map<string, Set<string>>();
    let queueLenOverride: number | null = null;

    kv.set(
      `ad:detail:${adId}`,
      JSON.stringify({
        id: adId,
        user_email: "adv@example.com",
        impressions: 1000,
        impression_count: 50,
        completed_at: null,
        is_paused: false,
        bookmark_count: 3,
        campaign_days: 5,
      })
    );

    const mockRedis = {
      status: "ready",
      get: vi.fn(async (k: string) => kv.get(k) ?? null),
      set: vi.fn(async (k: string, v: string, ...args: any[]) => {
        if (args.includes("NX") && kv.has(k)) return null;
        kv.set(k, v);
        return "OK";
      }),
      del: vi.fn(async (...keys: string[]) => {
        let c = 0;
        for (const k of keys) if (kv.delete(k)) c += 1;
        return c;
      }),
      hmget: vi.fn(async () => ["2"]),
      llen: vi.fn(async (k: string) =>
        queueLenOverride !== null ? queueLenOverride : (lists.get(k) || []).length
      ),
      rpush: vi.fn(async (k: string, v: string) => {
        const arr = lists.get(k) || [];
        arr.push(v);
        lists.set(k, arr);
        return arr.length;
      }),
      sadd: vi.fn(async (k: string, m: string) => {
        const s = sets.get(k) || new Set<string>();
        s.add(m);
        sets.set(k, s);
        return 1;
      }),
    };

    const rpcMock = vi.fn(async (fnName: string) => {
      if (fnName === "clear_ad_bookmarks_atomic") {
        return { data: { deleted: 5000, hasMore: true }, error: null };
      }
      return { data: null, error: null };
    });

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcMock },
      supabaseReadOnly: { rpc: rpcMock },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
      getBookmarkRestrictionStatus: vi.fn(async () => ({
        restricted: false,
        permanent: false,
        restrictedUntil: null,
        reason: null,
      })),
    }));
    vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
      recoverOrphanedProcessingKeys: vi.fn(async () => {}),
    }));

    const actions = await import("../bookmarks/bookmarkCampaignActions");
    const buffers = await import("../bookmarks/bookmarkBuffers");
    const guard = await import("../bookmarks/bookmarkCostGuard");
    guard.resetBookmarkGuardsForTest();
    const expectedShardKey = buffers.getBookmarkMsgShardKey(buffers.getBookmarkMsgShard(adId));

    // 1. Queue full -> 503 and NX cooldown lock released
    queueLenOverride = 100_000;
    const fullRes = await actions.sendBookmarkSalesMessage(
      "adv@example.com",
      adId,
      "Limited offer still available today."
    );
    expect(fullRes.status).toBe(503);
    expect(fullRes.code).toBe("QUEUE_FULL");
    expect(kv.has(`bookmark:msg_cd:${adId}`)).toBe(false);

    // 2. Normal enqueue -> queued: true, pending delta included in recipientCount (3 + 2 = 5)
    queueLenOverride = null;
    const okRes = await actions.sendBookmarkSalesMessage(
      "adv@example.com",
      adId,
      "Limited offer still available today."
    );
    expect(okRes.success).toBe(true);
    expect(okRes.queued).toBe(true);
    expect(okRes.recipientCount).toBe(5);
    expect((lists.get(expectedShardKey) || []).length).toBe(1);
    expect(kv.has(buffers.getBookmarkMsgCooldownKey(adId))).toBe(true);

    // 3. Immediate second send hits L1 24h cooldown (429) without touching DB
    const cdRes = await actions.sendBookmarkSalesMessage(
      "adv@example.com",
      adId,
      "Second attempt."
    );
    expect(cdRes.status).toBe(429);
    expect(cdRes.code).toBe("COOLDOWN_24H");

    // 4. Chunked clearAdBookmarks enqueues adId into cleanup:deleted_bookmark_ads when hasMore=true
    await actions.clearAdBookmarks(adId);
    expect(rpcMock).toHaveBeenCalledWith("clear_ad_bookmarks_atomic", {
      p_ad_id: adId,
      p_batch_limit: 5000,
    });
    expect(sets.get("cleanup:deleted_bookmark_ads")?.has(adId)).toBe(true);

    guard.resetBookmarkGuardsForTest();
  });
});

describe("SQL Migration & Mobile Edge Parity Invariants", () => {
  const root = path.resolve(__dirname, "../..");

  it("verifies SQL migration 20261208000000 defines unlimited RPCs, timeouts, ctid chunking, and service_role grants", () => {
    const sql = fs.readFileSync(
      path.join(root, "supabase/migrations/20261208000000_unlimited_bookmarks_and_batched_scale.sql"),
      "utf8"
    );

    const sqlNoComments = sql.replace(/--.*$/gm, "");
    expect(sql).toContain("DROP INDEX IF EXISTS public.idx_ad_bookmarks_user_created;");
    expect(sql).toContain("idx_addsactive_active_bm_msg_cover");
    expect(sql).toContain("get_user_bookmark_summary_atomic");
    expect(sql).toContain("p_last_viewed_override TIMESTAMPTZ DEFAULT NULL");
    expect(sql).toContain("p_recent_ids_limit INTEGER DEFAULT 250");
    expect(sql).toContain("totalBookmarks");
    expect(sqlNoComments).not.toContain("LIMIT 100");
    expect(sql).toContain("get_user_bookmarks_page_atomic");
    expect(sql).toContain("toggle_ad_bookmark_atomic");
    expect(sql).toContain("p_skip_ad_counter BOOLEAN DEFAULT false");
    expect(sql).toContain("GET DIAGNOSTICS v_affected = ROW_COUNT");
    expect(sql).toContain("apply_ad_bookmark_count_deltas_batch");
    expect(sql).toContain("flush_bookmark_last_viewed_batch");
    expect(sql).toContain("flush_bookmark_messages_batch");
    expect(sql).toContain("send_ad_bookmark_message_atomic");
    expect(sql).toContain("FOR NO KEY UPDATE");
    expect(sql).toContain("clear_ad_bookmarks_atomic");
    expect(sql).toContain("WHERE b.ctid = t.ctid");
    expect(sql).toContain("SET LOCAL statement_timeout = '3000ms'");
    expect(sql).toContain("SET LOCAL statement_timeout = '5000ms'");
    expect(sql).toContain("SET LOCAL lock_timeout = '1500ms'");
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toContain("SET search_path = public");
    expect(sql).toContain("FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("TO service_role");
  });

  it("verifies Mobile Edge parity across bookmarkCostGuard, auth, index, bookmarks, engagement, and feed", () => {
    const edgeGuard = fs.readFileSync(
      path.join(root, "supabase/functions/_shared/bookmarkCostGuard.ts"),
      "utf8"
    );
    const edgeAuth = fs.readFileSync(path.join(root, "supabase/functions/_shared/auth.ts"), "utf8");
    const edgeIndex = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/index.ts"),
      "utf8"
    );
    const edgeBookmarks = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/bookmarks.ts"),
      "utf8"
    );
    const edgeClick = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/engagementSeenClick.ts"),
      "utf8"
    );
    const edgeProfiles = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/feedProfiles.ts"),
      "utf8"
    );
    const edgeFeed = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/feedAds.ts"),
      "utf8"
    );
    const edgeManage = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/engagementManage.ts"),
      "utf8"
    );

    expect(edgeGuard).toContain("isEdgeDbCircuitOpen");
    expect(edgeGuard).toContain("tryAcquireEdgeDbSlot");
    expect(edgeGuard).toContain("coalesceEdgeRequest");
    expect(edgeGuard).toContain("MAX_EDGE_SUMMARY_CACHE = 2000");

    expect(edgeAuth).toContain("MAX_EDGE_REV_NEG = 5000");
    expect(edgeAuth).toContain("EDGE_REV_NEG_TTL_MS = 10 * 1000");

    expect(edgeIndex).toContain("SUPABASE_READONLY_URL");
    expect(edgeIndex).toContain("supabaseReadOnly");

    expect(edgeBookmarks).toContain("BOOKMARK_SUMMARY_TTL_SEC = 90");
    expect(edgeBookmarks).toContain("get_user_bookmark_summary_atomic");
    expect(edgeBookmarks).toContain("get_user_bookmarks_page_atomic");
    expect(edgeBookmarks).toContain("p_skip_ad_counter");
    expect(edgeBookmarks).toContain("buffer:{ad_bookmark_deltas}");
    expect(edgeBookmarks).toContain("buffer:{bookmark_last_viewed}");
    expect(edgeBookmarks).toContain("queue:{bm_s${shard}}:bookmark_messages:${shard}");
    expect(edgeBookmarks).toContain("bookmark:msg_pending:");
    expect(edgeBookmarks).toContain("X-Guard");
    expect(edgeBookmarks).toContain("304");

    expect(edgeClick).toContain("buffer:{clicks_${canonicalClickType}}");
    expect(edgeClick).toContain("if (!bufferedInRedis)");

    expect(edgeProfiles).toContain("MAX_EDGE_PROFILE_CACHE = 5000");
    expect(edgeFeed).toContain("is_bookmarked: bookmarkedAdIdSet.has(adId)");
    expect(edgeManage).toContain("p_batch_limit: 5000");
    expect(edgeManage).toContain("cleanup:deleted_bookmark_ads");
  });
});

describe("5x Broadcast Surge: Sharding, Compact Packing, 1-Call Enqueue, HMAC Send Tokens & 503 Backpressure", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...origEnv, EARN_TOKEN_SECRET: "test-bookmark-send-secret-32-chars!" };
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.useRealTimers();
  });

  it("routes across 16 FNV-1a shards identically in Node and Edge with 1.6M total capacity", async () => {
    const buffers = await import("../bookmarks/bookmarkBuffers");
    expect(buffers.BOOKMARK_MSG_SHARD_COUNT).toBe(16);
    expect(buffers.BOOKMARK_MSG_SHARD_CAP).toBe(100_000);
    expect(buffers.MAX_BOOKMARK_MSG_QUEUE_DEPTH).toBe(1_600_000);

    const root = path.resolve(__dirname, "../..");
    const edgeBookmarks = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/bookmarks.ts"),
      "utf8"
    );

    const match = edgeBookmarks.match(
      /export function getBookmarkMsgShard\(adId: string\): number \{([\s\S]*?)\n\}/
    );
    expect(match).toBeTruthy();
    const edgeShardFn = new Function(
      "adId",
      "BOOKMARK_MSG_SHARD_COUNT",
      match![1]
    ) as (adId: string, count: number) => number;

    const seenShards = new Set<number>();
    for (let i = 0; i < 128; i++) {
      const a = ((i * 2654435761) >>> 0).toString(16).padStart(8, "0");
      const b = ((i * 1597334677) >>> 0).toString(16).padStart(12, "0").slice(0, 12);
      const id = `${a}-1111-4111-8111-${b}`;
      const nodeShard = buffers.getBookmarkMsgShard(id);
      const edgeShard = edgeShardFn(id, 16);
      expect(nodeShard).toBeGreaterThanOrEqual(0);
      expect(nodeShard).toBeLessThan(16);
      expect(nodeShard).toBe(edgeShard);
      expect(buffers.getBookmarkMsgShard(`  ${id.toUpperCase()}  `)).toBe(nodeShard);
      expect(buffers.getBookmarkMsgShardKey(nodeShard)).toBe(`queue:{bm_s${nodeShard}}:bookmark_messages:${nodeShard}`);
      seenShards.add(nodeShard);
    }
    expect(seenShards.size).toBe(16);
  });

  it("packs/unpacks compact v1|... entries, retains JSON backwards compatibility, and reads 10s pending buckets", async () => {
    vi.useFakeTimers();
    const nowMs = Date.parse("2026-12-08T12:00:25.000Z");
    vi.setSystemTime(nowMs);

    const hashes = new Map<string, Map<string, string>>();
    const kv = new Map<string, string>();
    const setHashVal = (key: string, field: string, val: string) => {
      const h = hashes.get(key) || new Map<string, string>();
      h.set(field, val);
      hashes.set(key, h);
    };

    const currentBucket = Math.floor(nowMs / 10_000);
    setHashVal(
      `pending:bm_msg:${currentBucket - 1}`,
      "ad-bucket-pipe",
      `${Math.floor(nowMs / 1000) - 8}|Fresh pipe reminder.`
    );
    setHashVal(
      `pending:bm_msg:${currentBucket - 2}`,
      "ad-bucket-json",
      JSON.stringify({
        message: "Bucket JSON reminder.",
        sentAt: new Date(nowMs - 15_000).toISOString(),
      })
    );
    kv.set(
      "bookmark:msg_pending:ad-legacy-kv",
      JSON.stringify({
        message: "Legacy key reminder.",
        sentAt: new Date(nowMs - 20_000).toISOString(),
      })
    );

    const mockRedis = {
      status: "ready",
      pipeline: vi.fn(() => {
        const ops: Array<() => [null, unknown]> = [];
        const pipe: any = {
          hmget: vi.fn((k: string, ...fields: string[]) => {
            ops.push(() => [null, fields.map((f) => hashes.get(k)?.get(f) ?? null)]);
            return pipe;
          }),
          exec: vi.fn(async () => ops.map((fn) => fn())),
        };
        return pipe;
      }),
      mget: vi.fn(async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null)),
    };

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn() },
    }));
    vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
      recoverOrphanedProcessingKeys: vi.fn(async () => {}),
    }));

    const buffers = await import("../bookmarks/bookmarkBuffers");

    const packed = buffers.packBookmarkQueueEntry({
      adId: "ad-pack-1",
      advertiserEmail: "  Adv@Example.COM ",
      message: "Hello\nworld | limited   offer.",
      sentAt: "2026-12-08T12:00:25.999Z",
    });
    expect(packed).toBe(
      `v1|ad-pack-1|adv@example.com|${Math.floor(Date.parse("2026-12-08T12:00:25.999Z") / 1000)}|Hello world limited offer.`
    );

    const unpackedV1 = buffers.unpackBookmarkQueueEntry(packed);
    expect(unpackedV1).toEqual({
      adId: "ad-pack-1",
      advertiserEmail: "adv@example.com",
      message: "Hello world limited offer.",
      sentAt: new Date(Math.floor(Date.parse("2026-12-08T12:00:25.999Z") / 1000) * 1000).toISOString(),
    });
    expect(buffers.unpackBookmarkQueueEntry("v1|bad|only3")).toBeNull();

    const legacyJson = JSON.stringify({
      adId: "ad-legacy-1",
      advertiserEmail: "LEGACY@EXAMPLE.COM",
      message: "Legacy JSON payload.",
      sentAt: "2026-12-08T12:00:10.000Z",
    });
    expect(buffers.unpackBookmarkQueueEntry(legacyJson)).toEqual({
      adId: "ad-legacy-1",
      advertiserEmail: "legacy@example.com",
      message: "Legacy JSON payload.",
      sentAt: "2026-12-08T12:00:10.000Z",
    });

    const pending = await buffers.getPendingBookmarkMessagesByAdIds([
      "ad-bucket-pipe",
      "ad-bucket-json",
      "ad-legacy-kv",
    ]);
    expect(pending.get("ad-bucket-pipe")?.message).toBe("Fresh pipe reminder.");
    expect(pending.get("ad-bucket-json")?.message).toBe("Bucket JSON reminder.");
    expect(pending.get("ad-legacy-kv")?.message).toBe("Legacy key reminder.");
    expect(mockRedis.mget).toHaveBeenCalledWith("bookmark:msg_pending:ad-legacy-kv");
  });

  it("handles 1-call LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG (OK, COOLDOWN, QUEUE_FULL) and drains shards continuously", async () => {
    const kv = new Map<string, string>();
    const hashes = new Map<string, Map<string, string>>();
    const lists = new Map<string, string[]>();
    let shardLenOverride: number | null = null;

    const mockRedis = {
      status: "ready",
      del: vi.fn(async (...keys: string[]) => {
        let count = 0;
        for (const k of keys) if (kv.delete(k)) count++;
        return count;
      }),
      hset: vi.fn(async (k: string, f: string, v: string) => {
        const h = hashes.get(k) || new Map<string, string>();
        h.set(f, String(v));
        hashes.set(k, h);
        return 1;
      }),
      expire: vi.fn(async () => 1),
      srem: vi.fn(async () => 1),
      eval: vi.fn(async (lua: string, numKeys: number, ...args: any[]) => {
        const keys = args.slice(0, numKeys);
        const argv = args.slice(numKeys);
        if (lua.includes("QUEUE_FULL")) {
          const [cdKey, shardKey] = keys;
          const [nextCd, _ttl, capStr, packed] = argv;
          const existingCd = kv.get(cdKey);
          if (existingCd) return ["COOLDOWN", existingCd];
          const depth = shardLenOverride !== null ? shardLenOverride : (lists.get(shardKey) || []).length;
          if (depth >= Number(capStr)) return ["QUEUE_FULL", String(depth)];
          kv.set(cdKey, String(nextCd));
          const arr = lists.get(shardKey) || [];
          arr.push(String(packed));
          lists.set(shardKey, arr);
          return ["OK", String(arr.length)];
        }
        if (lua.includes("LRANGE") && lua.includes("LTRIM")) {
          const [listKey, processingKey] = keys;
          const [batchSize] = argv;
          const src = lists.get(listKey) || [];
          const popped = src.splice(0, Number(batchSize));
          lists.set(listKey, src);
          if (popped.length > 0) lists.set(processingKey, popped);
          return popped;
        }
        return [];
      }),
    };

    const rpcCalls: any[] = [];
    const rpcMock = vi.fn(async (fnName: string, params: any) => {
      rpcCalls.push({ fnName, params });
      return { data: { inserted: params.p_ad_ids.length, skipped: 0 }, error: null };
    });

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcMock },
    }));
    vi.doMock("@/lib/ads/impressionFlushWorker", () => ({
      recoverOrphanedProcessingKeys: vi.fn(async () => {}),
    }));

    const buffers = await import("../bookmarks/bookmarkBuffers");
    const adId = "55555555-5555-4555-8555-555555555555";
    const shard = buffers.getBookmarkMsgShard(adId);
    const shardKey = buffers.getBookmarkMsgShardKey(shard);
    const sentAt = new Date().toISOString();
    const nextAllowedAt = new Date(Date.now() + 86_400_000).toISOString();

    kv.set(`ad:detail:${adId}`, "{}");
    kv.set("user:campaigns:adv@example.com", "{}");

    // 1. OK
    const ok = await buffers.atomicEnqueueBookmarkSalesMessage({
      adId,
      advertiserEmail: "adv@example.com",
      message: "Single call enqueue works.",
      sentAt,
      nextAllowedAt,
    });
    expect(ok).toEqual({ ok: true, queueDepth: 1 });
    expect(kv.has(`ad:detail:${adId}`)).toBe(false);
    expect(kv.has("user:campaigns:adv@example.com")).toBe(false);
    expect(lists.get(shardKey)?.[0]).toMatch(/^v1\|55555555-5555-4555-8555-555555555555\|adv@example\.com\|/);
    const expectedBucketKey = buffers.getPendingBookmarkMsgBucketKey(Date.parse(sentAt));
    expect(hashes.get(expectedBucketKey)?.get(adId)).toContain("|Single call enqueue works.");
    expect(mockRedis.expire).toHaveBeenCalledWith(expectedBucketKey, expect.any(Number));

    // 2. COOLDOWN
    const cd = await buffers.atomicEnqueueBookmarkSalesMessage({
      adId,
      advertiserEmail: "adv@example.com",
      message: "Duplicate send.",
      sentAt,
      nextAllowedAt,
    });
    expect(cd).toEqual({ ok: false, reason: "cooldown", nextAllowedAt });

    // 3. QUEUE_FULL
    kv.delete(buffers.getBookmarkMsgCooldownKey(adId));
    shardLenOverride = 100_000;
    const full = await buffers.atomicEnqueueBookmarkSalesMessage({
      adId,
      advertiserEmail: "adv@example.com",
      message: "Queue full check.",
      sentAt,
      nextAllowedAt,
    });
    expect(full).toEqual({ ok: false, reason: "queue_full" });

    // 4. Continuous shard flush loop drains 5 items (4 v1 + 1 legacy JSON) in 3 batches of 2
    shardLenOverride = null;
    lists.set(shardKey, [
      buffers.packBookmarkQueueEntry({ adId, advertiserEmail: "adv@example.com", message: "Msg 1", sentAt }),
      buffers.packBookmarkQueueEntry({ adId, advertiserEmail: "adv@example.com", message: "Msg 2", sentAt }),
      buffers.packBookmarkQueueEntry({ adId, advertiserEmail: "adv@example.com", message: "Msg 3", sentAt }),
      buffers.packBookmarkQueueEntry({ adId, advertiserEmail: "adv@example.com", message: "Msg 4", sentAt }),
      JSON.stringify({ adId, advertiserEmail: "adv@example.com", message: "Msg 5", sentAt }),
    ]);

    const flushRes = await buffers.flushBookmarkMessageShardToDB(shard, 2, 10);
    expect(flushRes).toEqual({ flushed: 5, skipped: 0, batches: 3 });
    expect(rpcCalls).toHaveLength(3);
    expect((lists.get(shardKey) || []).length).toBe(0);
  });

  it("signs/verifies HMAC sendToken (valid, tampered, expired, wrong email) and bypasses DB reads on valid sendToken", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));

    const { signBookmarkSendToken, verifyBookmarkSendToken } = await import("../bookmarks/sendToken");
    const adId = "66666666-6666-4666-8666-666666666666";
    const token = signBookmarkSendToken(adId, "Adv@Example.com", 42, 900);
    expect(token).toMatch(/^v2\.\d+\.42\.[0-9a-f]{96}$/);

    // Valid
    expect(verifyBookmarkSendToken(token, adId, "adv@example.com")).toMatchObject({
      valid: true,
      recipientCount: 42,
    });

    // Wrong email
    expect(verifyBookmarkSendToken(token, adId, "other@example.com")).toEqual({
      valid: false,
      recipientCount: 0,
    });

    // Tampered count or signature
    const parts = token!.split(".");
    const tamperedCount = `${parts[0]}.${parts[1]}.999.${parts[3]}`;
    const tamperedSig = `${parts[0]}.${parts[1]}.${parts[2]}.${"0".repeat(96)}`;
    expect(verifyBookmarkSendToken(tamperedCount, adId, "adv@example.com")).toEqual({
      valid: false,
      recipientCount: 0,
    });
    expect(verifyBookmarkSendToken(tamperedSig, adId, "adv@example.com")).toEqual({
      valid: false,
      recipientCount: 0,
    });

    // Expired
    vi.advanceTimersByTime(901_000);
    expect(verifyBookmarkSendToken(token, adId, "adv@example.com")).toEqual({
      valid: false,
      recipientCount: 0,
    });

    // Live campaign re-check in sendBookmarkSalesMessage even when valid sendToken is provided
    vi.setSystemTime(new Date("2026-12-08T12:00:00Z"));
    const freshToken = signBookmarkSendToken(adId, "adv@example.com", 77, 900);

    const lists = new Map<string, string[]>();
    const kv = new Map<string, string>();
    const mockRedis = {
      status: "ready",
      get: vi.fn(),
      set: vi.fn(async () => "OK"),
      hmget: vi.fn(async () => [null]),
      del: vi.fn(async () => 1),
      eval: vi.fn(async (_lua: string, _n: number, cdKey: string, shardKey: string, _bk: string, _dk: string, _ck: string, nextCd: string, _ttl: string, _cap: string, packed: string) => {
        if (kv.has(cdKey)) return ["COOLDOWN", kv.get(cdKey)!];
        kv.set(cdKey, nextCd);
        const arr = lists.get(shardKey) || [];
        arr.push(packed);
        lists.set(shardKey, arr);
        return ["OK", String(arr.length)];
      }),
    };
    const dbFromMock = vi.fn(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              id: adId,
              user_email: "adv@example.com",
              is_paused: false,
              completed_at: null,
              impressions: 1000,
              impression_count: 10,
              bookmark_count: 77,
              last_bookmark_message_at: null,
            },
            error: null,
          }),
        }),
      }),
    }));
    const dbRpcMock = vi.fn();

    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: vi.fn(() => true),
      isRedisDegradedOrCooldown: vi.fn(() => false),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: dbFromMock, rpc: dbRpcMock },
      supabaseReadOnly: { from: dbFromMock, rpc: dbRpcMock },
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkRestrictionGuard", () => ({
      getBookmarkRestrictionStatus: vi.fn(async () => ({
        restricted: false,
        permanent: false,
        restrictedUntil: null,
        reason: null,
      })),
    }));

    const actions = await import("../bookmarks/bookmarkCampaignActions");
    const guard = await import("../bookmarks/bookmarkCostGuard");
    guard.resetBookmarkGuardsForTest();

    const res = await actions.sendBookmarkSalesMessage(
      "adv@example.com",
      adId,
      "Flash deal ends tonight.",
      freshToken
    );
    expect(res.success).toBe(true);
    expect(res.queued).toBe(true);
    expect(res.recipientCount).toBe(77);
    expect(dbFromMock).toHaveBeenCalledWith("addsactive");
    expect(dbRpcMock).not.toHaveBeenCalled();
    expect(mockRedis.get).not.toHaveBeenCalled();
    expect(mockRedis.eval).toHaveBeenCalledTimes(1);

    guard.resetBookmarkGuardsForTest();
  });

  it("returns 503 with Retry-After: 15 on POST /api/campaigns/bookmark-message when queue is full", async () => {
    const adId = "77777777-7777-4777-8777-777777777777";
    const sendMock = vi.fn(async () => ({
      success: false,
      code: "QUEUE_FULL",
      error: "Bookmark message queue is temporarily full. Please retry shortly.",
      status: 503,
    }));

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "adv@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
      sendBookmarkSalesMessage: sendMock,
    }));

    const { POST } = await import("../../app/api/campaigns/bookmark-message/route");
    const res = await POST(
      new NextRequest("http://localhost/api/campaigns/bookmark-message", {
        method: "POST",
        body: JSON.stringify({
          adId,
          message: "Limited stock available.",
          sendToken: "v1.9999999999.10.abc",
        }),
      })
    );

    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBe("15");
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(json.code).toBe("QUEUE_FULL");
    expect(json.retryAfter).toBe(15);
    expect(sendMock).toHaveBeenCalledWith(
      "adv@example.com",
      adId,
      "Limited stock available.",
      "v1.9999999999.10.abc"
    );
  });

  it("verifies 5x SQL migration (fillfactor=80, ad_bookmark_latest, ORDER BY ad_id ASC) and Edge parity", async () => {
    const root = path.resolve(__dirname, "../..");
    const sql5x = fs.readFileSync(
      path.join(root, "supabase/migrations/20261208010000_bookmark_5x_sharded_hot_and_latest.sql"),
      "utf8"
    );
    const edgeToken = fs.readFileSync(
      path.join(root, "supabase/functions/_shared/bookmarkSendToken.ts"),
      "utf8"
    );
    const edgeBookmarks = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/bookmarks.ts"),
      "utf8"
    );
    const edgeManageBoost = fs.readFileSync(
      path.join(root, "supabase/functions/campaigns-action/manageBoostAndList.ts"),
      "utf8"
    );

    // SQL migration checks
    expect(sql5x).toContain("ALTER TABLE public.addsactive SET (fillfactor = 80);");
    expect(sql5x).toContain("CREATE TABLE IF NOT EXISTS public.ad_bookmark_latest");
    expect(sql5x).toContain("WITH (fillfactor = 80)");
    expect(sql5x).toContain("ALTER TABLE public.ad_bookmark_latest ENABLE ROW LEVEL SECURITY;");
    expect(sql5x).toContain("REVOKE ALL ON TABLE public.ad_bookmark_latest FROM PUBLIC, anon, authenticated;");
    expect(sql5x).toContain("GRANT ALL ON TABLE public.ad_bookmark_latest TO service_role;");
    expect(sql5x).toContain("SET LOCAL statement_timeout = '6000ms'");
    expect(sql5x).toContain("ORDER BY ad_id ASC");
    expect(sql5x).toContain("INSERT INTO public.ad_bookmark_latest");
    expect(sql5x).toContain("DELETE FROM public.ad_bookmark_latest WHERE ad_id = p_ad_id;");

    // Edge parity checks
    expect(edgeToken).toContain("signBookmarkSendTokenEdge");
    expect(edgeToken).toContain("verifyBookmarkSendTokenEdge");
    expect(edgeToken).toContain("bm_send:v1:");
    expect(edgeToken).toContain("constantTimeEqualBytes");

    expect(edgeBookmarks).toContain("BOOKMARK_MSG_SHARD_COUNT = 16");
    expect(edgeBookmarks).toContain("BOOKMARK_MSG_SHARD_CAP = 100_000");
    expect(edgeBookmarks).toContain("BOOKMARK_MSG_BUCKET_MS = 10_000");
    expect(edgeBookmarks).toContain("LUA_ATOMIC_ENQUEUE_BOOKMARK_MSG");
    expect(edgeBookmarks).toContain("pending:bm_msg:");
    expect(edgeBookmarks).toContain("verifyBookmarkSendTokenEdge");
    expect(edgeBookmarks).toContain('"Retry-After": "15"');

    expect(edgeManageBoost).toContain("signBookmarkSendTokenEdge");
    expect(edgeManageBoost).toContain("bookmark_send_token");
  });
});
