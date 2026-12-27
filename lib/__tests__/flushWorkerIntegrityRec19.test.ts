import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * In-memory Redis simulator supporting the exact Lua scripts used by Rec #19.
 */
function createFakeRedis(initial: Record<string, Record<string, string>> = {}) {
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const strings = new Map<string, string>();
  const ttls = new Map<string, number>();

  for (const [k, obj] of Object.entries(initial)) {
    hashes.set(k, new Map(Object.entries(obj)));
    const procIdx = k.indexOf(":processing:");
    if (procIdx > 0) {
      const idxKey = `${k.slice(0, procIdx)}:processing_index`;
      let s = sets.get(idxKey);
      if (!s) {
        s = new Set();
        sets.set(idxKey, s);
      }
      s.add(k);
    }
  }

  const getHash = (k: string) => {
    let h = hashes.get(k);
    if (!h) {
      h = new Map();
      hashes.set(k, h);
    }
    return h;
  };

  const redis = {
    status: "ready",
    hashes,
    sets,
    strings,
    ttls,
    sscan: vi.fn(async (key: string) => ["0", Array.from(sets.get(key) ?? [])]),
    smembers: vi.fn(async (key: string) => Array.from(sets.get(key) ?? [])),
    sadd: vi.fn(async (key: string, ...members: string[]) => {
      let s = sets.get(key);
      if (!s) {
        s = new Set();
        sets.set(key, s);
      }
      for (const m of members) s.add(m);
      return members.length;
    }),
    srem: vi.fn(async (key: string, ...members: string[]) => {
      const s = sets.get(key);
      if (!s) return 0;
      let removed = 0;
      for (const m of members) {
        if (s.delete(m)) removed++;
      }
      return removed;
    }),
    exists: vi.fn(async (key: string) =>
      hashes.has(key) || sets.has(key) || strings.has(key) ? 1 : 0
    ),
    set: vi.fn(async (key: string, val: string, ...args: any[]) => {
      const hasNx = args.includes("NX");
      if (hasNx && strings.has(key)) return null;
      strings.set(key, val);
      const pxIdx = args.indexOf("PX");
      if (pxIdx >= 0 && Number.isFinite(Number(args[pxIdx + 1]))) {
        ttls.set(key, Number(args[pxIdx + 1]));
      }
      const exIdx = args.indexOf("EX");
      if (exIdx >= 0 && Number.isFinite(Number(args[exIdx + 1]))) {
        ttls.set(key, Number(args[exIdx + 1]) * 1000);
      }
      return "OK";
    }),
    get: vi.fn(async (key: string) => strings.get(key) ?? null),
    hincrby: vi.fn(async (key: string, field: string, delta: number) => {
      const h = getHash(key);
      const next = (Number(h.get(field)) || 0) + delta;
      h.set(field, String(next));
      return next;
    }),
    hmget: vi.fn(async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      return fields.map((f) => (h?.has(f) ? h.get(f)! : null));
    }),
    hdel: vi.fn(async (key: string, ...fields: string[]) => {
      const h = hashes.get(key);
      if (!h) return 0;
      let removed = 0;
      for (const f of fields) {
        if (h.delete(f)) removed++;
      }
      return removed;
    }),
    del: vi.fn(async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        if (hashes.delete(k)) count++;
        if (strings.delete(k)) count++;
        ttls.delete(k);
      }
      return count;
    }),
    scan: vi.fn(async (_cursor: string, _match: string, pattern: string) => {
      const prefix = pattern.endsWith("*") ? pattern.slice(0, -1) : pattern;
      const matched = Array.from(hashes.keys()).filter((k) => k.startsWith(prefix));
      return ["0", matched];
    }),
    eval: vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
      const keys = rest.slice(0, numKeys);
      const args = rest.slice(numKeys);

      // Lock renew script (pexpire)
      if (script.includes("pexpire")) {
        const [lockKey] = keys;
        const [owner, ttlMs] = args;
        if (strings.get(lockKey) === owner) {
          ttls.set(lockKey, Number(ttlMs));
          return 1;
        }
        return 0;
      }

      // Lock release script
      if (script.includes('redis.call("get", KEYS[1]) == ARGV[1]') && script.includes("del")) {
        const [lockKey] = keys;
        const [owner] = args;
        if (strings.get(lockKey) === owner) {
          strings.delete(lockKey);
          ttls.delete(lockKey);
          return 1;
        }
        return 0;
      }

      // LUA_RENAME_TO_PROCESSING
      if (script.includes("RENAME")) {
        const [srcKey, dstKey, idxKey] = keys;
        const src = hashes.get(srcKey);
        if (!src || src.size === 0) return [];
        const copy = new Map(src);
        hashes.set(dstKey, copy);
        hashes.delete(srcKey);
        if (idxKey) {
          let s = sets.get(idxKey);
          if (!s) {
            s = new Set();
            sets.set(idxKey, s);
          }
          s.add(dstKey);
        }
        const flat: string[] = [];
        for (const [f, v] of copy) flat.push(f, v);
        return flat;
      }

      // LUA_RESTORE_EXCEPT_FIELDS
      if (script.includes("local skip = {}")) {
        const [srcKey, dstKey, idxKey] = keys;
        const skipSet = new Set(args);
        const src = hashes.get(srcKey);
        let restored = 0;
        if (src && src.size > 0) {
          const dst = getHash(dstKey);
          for (const [f, v] of src) {
            if (!skipSet.has(f)) {
              dst.set(f, String((Number(dst.get(f)) || 0) + Number(v)));
              restored++;
            }
          }
          hashes.delete(srcKey);
        }
        if (idxKey) sets.get(idxKey)?.delete(srcKey);
        return restored;
      }

      // LUA_RESTORE_PROCESSING_BUFFER
      if (script.includes("HINCRBY")) {
        const [srcKey, dstKey, idxKey] = keys;
        const src = hashes.get(srcKey);
        if (src && src.size > 0) {
          const dst = getHash(dstKey);
          for (const [f, v] of src) {
            dst.set(f, String((Number(dst.get(f)) || 0) + Number(v)));
          }
          hashes.delete(srcKey);
        }
        if (idxKey) sets.get(idxKey)?.delete(srcKey);
        return true;
      }

      return null;
    }),
  };

  return redis;
}

describe("Recommendation #19: Flush Worker Data Integrity & Canonical Cron Scheduler", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("1. lib/ads/impressionFlushWorker.ts — hdelCommittedChunk & ack integrity", () => {
    it("retries transient HDEL failure and succeeds without critical failure when retry works", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:ad_impressions": { "ad-1": "4" },
      });
      let hdelCalls = 0;
      const origHdel = fakeRedis.hdel.getMockImplementation()!;
      fakeRedis.hdel.mockImplementation(async (k: string, ...fields: string[]) => {
        hdelCalls++;
        if (hdelCalls === 1) throw new Error("transient redis reset");
        return origHdel(k, ...fields);
      });

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: [{ ad_id: "ad-1", is_exhausted: false }],
            error: null,
          })),
        },
      }));

      const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:ad_impressions",
        clickBufferRedisKeys: {},
      });

      expect(res.flushedImpressions).toBe(4);
      expect(hdelCalls).toBe(2);
      expect(fakeRedis.hashes.get("buffer:ad_impressions")).toBeUndefined();
    });

    it.each<
      {
        label: string;
        initial: Record<string, Record<string, string>>;
        clickBufferRedisKeys: Record<string, string>;
        activeKey: string;
      }
    >([
      {
        label: "impressions",
        initial: { "buffer:ad_impressions": { "ad-1": "5" } },
        clickBufferRedisKeys: {},
        activeKey: "buffer:ad_impressions",
      },
      {
        label: "clicks",
        initial: { "buffer:clicks_phone": { "ad-1": "3" } },
        clickBufferRedisKeys: { phone: "buffer:clicks_phone" },
        activeKey: "buffer:clicks_phone",
      },
      {
        label: "poll votes",
        initial: { "buffer:{ad_poll_votes}": { "ad-1:0": "2" } },
        clickBufferRedisKeys: {},
        activeKey: "buffer:{ad_poll_votes}",
      },
      {
        label: "mutual adds",
        initial: { "buffer:{ad_mutual_adds}": { "ad-1": "7" } },
        clickBufferRedisKeys: {},
        activeKey: "buffer:{ad_mutual_adds}",
      },
      {
        label: "mutual impressions",
        initial: { "buffer:{ad_mutual_impressions}": { "ad-1": "6" } },
        clickBufferRedisKeys: {},
        activeKey: "buffer:{ad_mutual_impressions}",
      },
    ])(
      "never restores already-committed $label when HDEL persistently fails (prevents double-count)",
      async ({ initial, clickBufferRedisKeys, activeKey }) => {
        const fakeRedis = createFakeRedis(initial);
        fakeRedis.hdel.mockRejectedValue(new Error("redis hdel down"));
        const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

        vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: {
            rpc: vi.fn(async (fn: string) => {
              if (fn === "increment_ad_impressions_batch") {
                return { data: [{ ad_id: "ad-1", is_exhausted: false }], error: null };
              }
              return { data: { success: true, updated_count: 1 }, error: null };
            }),
          },
        }));

        const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
        await runTwoPhaseImpressionAndClickFlush({
          drainL1: async () => {},
          redisKeyImpressions: "buffer:ad_impressions",
          clickBufferRedisKeys,
        });

        // Must log critical HDEL failure
        const loggedCritical = errSpy.mock.calls.some((args) =>
          String(args[0]).includes("impression_flush_hdel_failed")
        );
        expect(loggedCritical).toBe(true);

        // Active buffer must NOT contain the committed item (would double-count!)
        expect(fakeRedis.hashes.get(activeKey)?.size ?? 0).toBe(0);

        // Processing key must be deleted so orphan recovery won't double-count later
        const remainingProcKeys = Array.from(fakeRedis.hashes.keys()).filter((k) =>
          k.startsWith(`${activeKey}:processing:`)
        );
        expect(remainingProcKeys).toEqual([]);
      }
    );

    it("selectively restores uncommitted chunk 2 without double-counting committed chunk 1 on HDEL failure", async () => {
      const impData: Record<string, string> = {};
      for (let i = 0; i < 120; i++) {
        impData[`ad-${String(i).padStart(3, "0")}`] = "1";
      }
      const fakeRedis = createFakeRedis({ "buffer:ad_impressions": impData });
      fakeRedis.hdel.mockRejectedValue(new Error("hdel failed after chunk 1"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const rpc = vi.fn(async (fn: string, args: any) => {
        if (fn === "increment_ad_impressions_batch") {
          return {
            data: args.p_ad_ids.map((id: string) => ({ ad_id: id, is_exhausted: false })),
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc } }));

      const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:ad_impressions",
        clickBufferRedisKeys: {},
      });

      // Only chunk 1 (100 items) was committed before HDEL failed
      expect(res.flushedImpressions).toBe(100);
      expect(rpc).toHaveBeenCalledTimes(1);

      // Active buffer must contain ONLY the 20 uncommitted items (ad-100..ad-119)
      const restored = fakeRedis.hashes.get("buffer:ad_impressions");
      expect(restored?.size).toBe(20);
      expect(restored?.has("ad-000")).toBe(false);
      expect(restored?.has("ad-099")).toBe(false);
      expect(restored?.has("ad-100")).toBe(true);
      expect(restored?.has("ad-119")).toBe(true);
    });

    it("handles partial HDEL accurately (unresolved vs externally removed vs unverified)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      // Case A: Field already removed externally -> hmget returns [null, null] -> ok: true, partial: true
      const redisA = createFakeRedis({ "proc:a": {} });
      redisA.hdel.mockResolvedValueOnce(1); // less than 2
      vi.doMock("@/lib/redis", () => ({ default: redisA, isRedisReady: () => true }));
      let mod = await import("../ads/impressionFlushWorker");
      const resA = await mod.hdelCommittedChunk("proc:a", ["f1", "f2"], "clicks:phone");
      expect(resA).toEqual({ ok: true, partial: true, removed: 1, remainingFields: [] });
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("impression_flush_hdel_partial"))).toBe(true);

      // Case B: Field genuinely still remains after retries -> ok: false, remainingFields: ["f2"]
      vi.resetModules();
      const redisB = createFakeRedis({ "proc:b": { f2: "9" } });
      redisB.hdel.mockImplementation(async () => 0); // simulate stuck field
      vi.doMock("@/lib/redis", () => ({ default: redisB, isRedisReady: () => true }));
      mod = await import("../ads/impressionFlushWorker");
      const resB = await mod.hdelCommittedChunk("proc:b", ["f1", "f2"], "mutual_adds");
      expect(resB.ok).toBe(false);
      expect(resB.partial).toBe(true);
      expect(resB.remainingFields).toEqual(["f2"]);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("impression_flush_hdel_partial_unresolved"))).toBe(true);

      // Case C: Non-numeric return value -> ok: false
      vi.resetModules();
      const redisC = createFakeRedis({ "proc:c": { f1: "1" } });
      redisC.hdel.mockResolvedValueOnce(undefined as any);
      vi.doMock("@/lib/redis", () => ({ default: redisC, isRedisReady: () => true }));
      mod = await import("../ads/impressionFlushWorker");
      const resC = await mod.hdelCommittedChunk("proc:c", ["f1"], "impressions");
      expect(resC.ok).toBe(false);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("impression_flush_hdel_invalid_response"))).toBe(true);
    });

    it("rolls back uncommitted items when DB commit fails and never falls back to RMW on click timeout", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:clicks_website": { "ad-timeout": "4" },
      });
      const rpc = vi.fn(async () => ({
        data: null,
        error: { message: "statement timeout exceeded", code: "57014" },
      }));
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc } }));

      const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:ad_impressions",
        clickBufferRedisKeys: { website: "buffer:clicks_website" },
      });

      expect(res.flushedClicks).toBe(0);
      // Must NOT fall back to increment_ad_clicks_bulk on ambiguous timeout
      expect(rpc).toHaveBeenCalledTimes(1);
      expect(rpc).toHaveBeenCalledWith("increment_ad_clicks_batch", expect.anything());
      // Must restore back to active buffer for retry
      expect(fakeRedis.hashes.get("buffer:clicks_website")?.get("ad-timeout")).toBe("4");
    });

    it("recoverOrphanedProcessingKeys does not count failed evals and recovers only stale keys", async () => {
      const oldTs = Date.now() - 400_000;
      const freshTs = Date.now() - 10_000;
      const fakeRedis = createFakeRedis({
        [`buffer:ad_impressions:processing:${oldTs}_ok`]: { "ad-old": "2" },
        [`buffer:ad_impressions:processing:${oldTs}_fail`]: { "ad-err": "3" },
        [`buffer:ad_impressions:processing:${freshTs}_new`]: { "ad-new": "4" },
      });
      const origEval = fakeRedis.eval.getMockImplementation()!;
      fakeRedis.eval.mockImplementation(async (script: string, n: number, ...rest: string[]) => {
        if (rest[0]?.endsWith("_fail")) throw new Error("eval failed");
        return origEval(script, n, ...rest);
      });
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      const { recoverOrphanedProcessingKeys } = await import("../ads/impressionFlushWorker");
      const recovered = await recoverOrphanedProcessingKeys("buffer:ad_impressions");

      expect(recovered).toBe(1);
      expect(fakeRedis.hashes.get("buffer:ad_impressions")?.get("ad-old")).toBe("2");
      expect(fakeRedis.hashes.has(`buffer:ad_impressions:processing:${freshTs}_new`)).toBe(true);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("orphan_processing_key_recover_failed"))).toBe(true);
    });
  });

  describe("2. lib/impressions/highlightBuffer.ts — orphan recovery, concurrency & failure isolation", () => {
    it("recovers orphaned :processing:* keys and keeps concurrent increments safe via atomic rename", async () => {
      const oldTs = Date.now() - 400_000;
      const fakeRedis = createFakeRedis({
        [`buffer:{highlight_impressions}:processing:${oldTs}_old`]: { "hl-orphan": "3" },
        "buffer:{highlight_impressions}": { "hl-live": "2" },
      });

      const rpc = vi.fn(async (fn: string, args: any) => {
        // Simulate a concurrent increment arriving while DB flush is in flight
        if (fn === "increment_highlight_impressions_bulk" && args.p_highlight_id === "hl-live") {
          await fakeRedis.hincrby("buffer:{highlight_impressions}", "hl-live", 9);
        }
        return { data: { success: true, highlight_id: args.p_highlight_id }, error: null };
      });

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc } }));

      const { flushHighlightImpressionsBufferToDB } = await import("../impressions/highlightBuffer");
      const flushed = await flushHighlightImpressionsBufferToDB();

      expect(flushed).toBe(5); // 3 orphan + 2 live
      // Concurrent increment of 9 must remain intact in active buffer!
      expect(fakeRedis.hashes.get("buffer:{highlight_impressions}")?.get("hl-live")).toBe("9");
      expect(fakeRedis.hashes.has(`buffer:{highlight_impressions}:processing:${oldTs}_old`)).toBe(false);
    });

    it("isolates per-item failures: flushes healthy, quarantines permanent/missing, preserves transient", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:{highlight_impressions}": {
          "hl-healthy": "5",
          "not-a-uuid": "2",
          "hl-deleted": "3",
          "hl-transient": "4",
        },
      });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const rpc = vi.fn(async (_fn: string, args: any) => {
        const id = args.p_highlight_id;
        if (id === "hl-healthy") {
          return { data: { success: true, highlight_id: id }, error: null };
        }
        if (id === "not-a-uuid") {
          return { data: null, error: { code: "22P02", message: "invalid input syntax for type uuid" } };
        }
        if (id === "hl-deleted") {
          return { data: { success: false, highlight_id: id }, error: null };
        }
        if (id === "hl-transient") {
          return { data: null, error: { code: "57014", message: "statement timeout" } };
        }
        return { data: { success: true }, error: null };
      });

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc } }));

      const { flushHighlightImpressionsBufferToDB } = await import("../impressions/highlightBuffer");
      const flushed = await flushHighlightImpressionsBufferToDB();

      expect(flushed).toBe(5);
      // Only hl-transient should be restored to active buffer for retry
      const active = fakeRedis.hashes.get("buffer:{highlight_impressions}");
      expect(active?.size).toBe(1);
      expect(active?.get("hl-transient")).toBe("4");
      expect(active?.has("hl-healthy")).toBe(false);
      expect(active?.has("not-a-uuid")).toBe(false);
      expect(active?.has("hl-deleted")).toBe(false);

      // Quarantined & transient events logged clearly
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes("highlight_flush_item_quarantined"))).toBe(true);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("highlight_flush_item_transient_failure"))).toBe(true);
    });

    it("checks fallback update error and preserves item instead of silently dropping it", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:{highlight_impressions}": { "hl-fallback-fail": "6" },
      });
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { message: "function does not exist" } })),
          from: vi.fn(() => ({
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn(async () => ({
                  data: { id: "hl-fallback-fail", impression_count: 10 },
                  error: null,
                })),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn(async () => ({ data: null, error: { message: "write failed 503" } })),
            }),
          })),
        },
      }));

      const { flushHighlightImpressionsBufferToDB } = await import("../impressions/highlightBuffer");
      const flushed = await flushHighlightImpressionsBufferToDB();

      expect(flushed).toBe(0);
      expect(fakeRedis.hashes.get("buffer:{highlight_impressions}")?.get("hl-fallback-fail")).toBe("6");
    });

    it("does not double-count committed highlights when HDEL fails alongside a transient failure", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:{highlight_impressions}": {
          "hl-ok": "5",
          "hl-retry": "3",
        },
      });
      fakeRedis.hdel.mockRejectedValue(new Error("hdel down"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (_fn: string, args: any) => {
            if (args.p_highlight_id === "hl-ok") {
              return { data: { success: true }, error: null };
            }
            return { data: null, error: { code: "57014", message: "timeout" } };
          }),
        },
      }));

      const { flushHighlightImpressionsBufferToDB } = await import("../impressions/highlightBuffer");
      const flushed = await flushHighlightImpressionsBufferToDB();

      expect(flushed).toBe(5);
      const active = fakeRedis.hashes.get("buffer:{highlight_impressions}");
      expect(active?.has("hl-ok")).toBe(false); // Never double-counted!
      expect(active?.get("hl-retry")).toBe("3"); // Transient item preserved!
    });
  });

  describe("3. lib/services/impressionFlushWorker.ts — owner-token lock renewal & abort", () => {
    it("acquires owner-token lock, renews TTL via heartbeat, and releases via Lua compare-and-delete", async () => {
      vi.useFakeTimers();
      const fakeRedis = createFakeRedis();
      let resolveFlush!: (v: { flushedImpressions: number; flushedClicks: number }) => void;

      const flushMock = vi.fn(
        () =>
          new Promise<{ flushedImpressions: number; flushedClicks: number }>((resolve) => {
            resolveFlush = resolve;
          })
      );

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: flushMock }));

      const { runImpressionFlushTick } = await import("../services/impressionFlushWorker");
      const tickPromise = runImpressionFlushTick();

      // Wait for async set() to complete
      await vi.advanceTimersByTimeAsync(10);
      const ownerToken = fakeRedis.strings.get("lock:flush:impressions");
      expect(ownerToken).toBeTruthy();
      expect(fakeRedis.ttls.get("lock:flush:impressions")).toBe(30_000);

      // Simulate time advancing past two renewal heartbeats (20s)
      await vi.advanceTimersByTimeAsync(20_000);
      const renewCalls = fakeRedis.eval.mock.calls.filter(([script]) =>
        String(script).includes("pexpire")
      );
      expect(renewCalls.length).toBeGreaterThanOrEqual(2);
      expect(renewCalls[0][3]).toBe(ownerToken);

      // Complete flush and verify owner-safe release
      resolveFlush({ flushedImpressions: 12, flushedClicks: 3 });
      const res = await tickPromise;
      expect(res).toEqual({ flushedImpressions: 12, flushedClicks: 3 });
      expect(fakeRedis.strings.has("lock:flush:impressions")).toBe(false);

      // No further renewal heartbeats after completion
      const renewCountAfterDone = fakeRedis.eval.mock.calls.filter(([script]) =>
        String(script).includes("pexpire")
      ).length;
      await vi.advanceTimersByTimeAsync(30_000);
      const renewCountLater = fakeRedis.eval.mock.calls.filter(([script]) =>
        String(script).includes("pexpire")
      ).length;
      expect(renewCountLater).toBe(renewCountAfterDone);
    });

    it("sets abort flag on lock loss (eval returns 0) and never deletes another worker's lock", async () => {
      vi.useFakeTimers();
      const fakeRedis = createFakeRedis();
      let capturedShouldAbort: (() => boolean) | undefined;
      let resolveFlush!: (v: { flushedImpressions: number; flushedClicks: number; aborted?: boolean }) => void;

      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});

      const flushMock = vi.fn((opts?: { shouldAbort?: () => boolean }) => {
        capturedShouldAbort = opts?.shouldAbort;
        return new Promise<{ flushedImpressions: number; flushedClicks: number; aborted?: boolean }>(
          (resolve) => {
            resolveFlush = resolve;
          }
        );
      });

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/impressionBuffer", () => ({ flushImpressionBuffersToDB: flushMock }));

      const { runImpressionFlushTick } = await import("../services/impressionFlushWorker");
      const tickPromise = runImpressionFlushTick();

      await vi.advanceTimersByTimeAsync(10);
      expect(capturedShouldAbort?.()).toBe(false);

      // Another worker takes over the lock!
      fakeRedis.strings.set("lock:flush:impressions", "other-worker-token");

      // Next heartbeat detects owner mismatch (eval returns 0)
      await vi.advanceTimersByTimeAsync(10_000);
      expect(capturedShouldAbort?.()).toBe(true);

      resolveFlush({ flushedImpressions: 5, flushedClicks: 0, aborted: true });
      await tickPromise;

      // Must NOT delete the other worker's lock
      expect(fakeRedis.strings.get("lock:flush:impressions")).toBe("other-worker-token");
    });

    it("clears renewal interval cleanly even when flush throws", async () => {
      vi.useFakeTimers();
      const fakeRedis = createFakeRedis();
      const clearSpy = vi.spyOn(globalThis, "clearInterval");
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        flushImpressionBuffersToDB: vi.fn(async () => {
          throw new Error("boom");
        }),
      }));

      const { runImpressionFlushTick } = await import("../services/impressionFlushWorker");
      const res = await runImpressionFlushTick();
      expect(res).toBeNull();
      expect(clearSpy).toHaveBeenCalled();
      expect(fakeRedis.strings.has("lock:flush:impressions")).toBe(false);
    });
  });

  describe("4. Canonical cron scheduler (vercel.json vs render.yaml & POST auth)", () => {
    it("disables duplicate vercel.json crons and keeps all 5 canonical Render crons", () => {
      const vercel = JSON.parse(
        fs.readFileSync(path.join(process.cwd(), "vercel.json"), "utf8")
      ) as { crons?: unknown[] };
      expect(vercel.crons).toEqual([]);

      const renderYaml = fs.readFileSync(path.join(process.cwd(), "render.yaml"), "utf8");
      const expected: Array<[string, string, string]> = [
        ["xea-cron-flush-impressions", "*/5 * * * *", "/api/cron/flush-impressions"],
        ["xea-cron-process-payouts", "*/10 * * * *", "/api/cron/process-payouts"],
        ["xea-cron-process-rollover", "0 * * * *", "/api/cron/process-rollover"],
        ["xea-cron-reconcile-ledger", "15 * * * *", "/api/cron/reconcile-ledger"],
        ["xea-cron-database-cleanup", "0 6 * * *", "/api/cron/database-cleanup"],
      ];
      for (const [name, schedule, endpoint] of expected) {
        expect(renderYaml).toContain(`name: ${name}`);
        expect(renderYaml).toContain(`schedule: "${schedule}"`);
        expect(renderYaml).toContain(endpoint);
      }
    });

    it.each([
      ["flush-impressions", "../../app/api/cron/flush-impressions/route"],
      ["process-payouts", "../../app/api/cron/process-payouts/route"],
      ["process-rollover", "../../app/api/cron/process-rollover/route"],
      ["reconcile-ledger", "../../app/api/cron/reconcile-ledger/route"],
      ["database-cleanup", "../../app/api/cron/database-cleanup/route"],
    ])("cron route %s exports POST and rejects unauthorized calls with 401", async (slug, modPath) => {
      process.env.CRON_SECRET = "test-cron-secret-rec19";
      vi.doMock("@/lib/redis", () => ({
        default: createFakeRedis(),
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: vi.fn(async () => {}),
      }));

      const route = await import(modPath);
      expect(typeof route.POST).toBe("function");

      const req = new NextRequest(`http://localhost/api/cron/${slug}`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-secret" },
      });
      const res = await route.POST(req);
      expect(res.status).toBe(401);
    });
  });

  describe("5. Regression tests for Rec #19 deep-review fixes", () => {
    it("falls back to per-item impression RPC when batch RPC returns unexpected { data: null, error: null } instead of silently dropping counts", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:ad_impressions": { "ad-null-batch": "8" },
      });
      const rpc = vi.fn(async (fn: string) => {
        if (fn === "increment_ad_impressions_batch") {
          return { data: null, error: null };
        }
        if (fn === "increment_ad_impressions_bulk") {
          return { data: { new_impression_count: 8, is_exhausted: false }, error: null };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc } }));

      const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:ad_impressions",
        clickBufferRedisKeys: {},
      });

      expect(res.flushedImpressions).toBe(8);
      expect(rpc).toHaveBeenCalledWith("increment_ad_impressions_batch", expect.anything());
      expect(rpc).toHaveBeenCalledWith("increment_ad_impressions_bulk", {
        p_ad_id: "ad-null-batch",
        p_count: 8,
      });
    });

    it("never falls back to RMW in mutual impressions per-item fallback when RPC times out", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:ad_mutual_impressions": { "ad-mut-to": "4" },
      });
      const fromSpy = vi.fn();
      const rpc = vi.fn(async (fn: string) => {
        if (fn === "increment_ad_mutual_impressions_batch") {
          return { data: null, error: { code: "42883", message: "function does not exist" } };
        }
        if (fn === "increment_ad_mutual_impressions_bulk") {
          return { data: null, error: { code: "57014", message: "statement timeout" } };
        }
        return { data: null, error: null };
      });
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc, from: fromSpy } }));

      const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
      await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:ad_impressions",
        clickBufferRedisKeys: {},
      });

      // Must NOT fall back to table RMW on timeout
      expect(fromSpy).not.toHaveBeenCalled();
      // Must preserve item in active buffer for retry
      expect(fakeRedis.hashes.get("buffer:ad_mutual_impressions")?.get("ad-mut-to")).toBe("4");
    });

    it("does not delete from addsactive in archiveExhaustedFallbackAd when completed_ads upsert fails", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:ad_impressions": { "ad-exhaust": "5" },
      });
      const deleteSpy = vi.fn();
      const rpc = vi.fn(async () => ({
        data: null,
        error: { code: "42883", message: "function does not exist" },
      }));
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc,
          from: vi.fn((table: string) => {
            if (table === "addsactive") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn(async () => ({
                      data: {
                        id: "ad-exhaust",
                        impression_count: 95,
                        impressions: 100,
                        cost_per_impression: 1,
                        is_admin_post: false,
                      },
                      error: null,
                    })),
                  }),
                }),
                update: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      select: vi.fn().mockReturnValue({
                        maybeSingle: vi.fn(async () => ({
                          data: {
                            id: "ad-exhaust",
                            impression_count: 100,
                            impressions: 100,
                            completed_at: "2026-12-24T00:00:00Z",
                          },
                          error: null,
                        })),
                      }),
                    }),
                  }),
                }),
                delete: deleteSpy,
              };
            }
            if (table === "adds") {
              return {
                update: vi.fn().mockReturnValue({ eq: vi.fn(async () => ({ error: null })) }),
              };
            }
            if (table === "completed_ads") {
              return {
                upsert: vi.fn(async () => ({ error: { message: "archive write failed" } })),
              };
            }
            return { upsert: vi.fn(async () => ({ error: null })) };
          }),
        },
      }));

      const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
      await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:ad_impressions",
        clickBufferRedisKeys: {},
      });

      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it("rejects HDEL counts greater than pendingFields.length as invalid", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const fakeRedis = createFakeRedis({ "proc:over": { f1: "1" } });
      fakeRedis.hdel.mockResolvedValueOnce(5);
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));

      const { hdelCommittedChunk } = await import("../ads/impressionFlushWorker");
      const res = await hdelCommittedChunk("proc:over", ["f1"], "impressions");
      expect(res.ok).toBe(false);
      expect(errSpy.mock.calls.some((c) => String(c[0]).includes("impression_flush_hdel_invalid_response"))).toBe(true);
    });

    it("drops invalid poll vote fields immediately so DB errors never resurrect poison entries", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:{ad_poll_votes}": {
          "ad-1:99": "2",
          "no-colon": "3",
          "ad-1:0": "4",
        },
      });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: null,
            error: { code: "57014", message: "timeout" },
          })),
        },
      }));

      const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
      await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:ad_impressions",
        clickBufferRedisKeys: {},
      });

      const active = fakeRedis.hashes.get("buffer:{ad_poll_votes}");
      expect(active?.size).toBe(1);
      expect(active?.get("ad-1:0")).toBe("4");
      expect(active?.has("ad-1:99")).toBe(false);
      expect(active?.has("no-colon")).toBe(false);
    });

    it("acks succeeded legacy click subChunk before throwing on a later subChunk failure (no double-count)", async () => {
      const clicksData: Record<string, string> = {};
      for (let i = 0; i < 15; i++) {
        clicksData[`ad-${String(i).padStart(2, "0")}`] = "2";
      }
      const fakeRedis = createFakeRedis({ "buffer:clicks_phone": clicksData });
      vi.spyOn(console, "error").mockImplementation(() => {});

      const rpc = vi.fn(async (fn: string, args: any) => {
        if (fn === "increment_ad_clicks_batch") {
          return { data: null, error: { code: "42883", message: "missing" } };
        }
        if (fn === "increment_ad_clicks_bulk" && args.p_ad_id === "ad-12") {
          return { data: null, error: { code: "57014", message: "timeout on subchunk 2" } };
        }
        return { data: { success: true }, error: null };
      });

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc } }));

      const { runTwoPhaseImpressionAndClickFlush } = await import("../ads/impressionFlushWorker");
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:ad_impressions",
        clickBufferRedisKeys: { phone: "buffer:clicks_phone" },
      });

      // SubChunk 0 (10 items) + 4 succeeded items in subChunk 1 = 14 items * 2 = 28 clicks
      expect(res.flushedClicks).toBe(28);
      // Only ad-12 should remain in the active buffer
      const active = fakeRedis.hashes.get("buffer:clicks_phone");
      expect(active?.size).toBe(1);
      expect(active?.get("ad-12")).toBe("2");
    });

    it("highlightBuffer.ts HDELs per chunk immediately and stops with bounded selective rollback on chunk HDEL failure", async () => {
      const hlData: Record<string, string> = {};
      for (let i = 0; i < 40; i++) {
        hlData[`hl-${String(i).padStart(2, "0")}`] = "1";
      }
      const fakeRedis = createFakeRedis({ "buffer:{highlight_impressions}": hlData });
      fakeRedis.hdel.mockRejectedValue(new Error("hdel dead"));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const rpc = vi.fn(async () => ({ data: { success: true }, error: null }));
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc } }));

      const { flushHighlightImpressionsBufferToDB } = await import("../impressions/highlightBuffer");
      const flushed = await flushHighlightImpressionsBufferToDB();

      // Only chunk 1 (25 items) should execute before HDEL failure stops chunk 2
      expect(flushed).toBe(25);
      expect(rpc).toHaveBeenCalledTimes(25);

      // Active buffer must contain ONLY the 15 deferred items from chunk 2 (no double-count of chunk 1)
      const active = fakeRedis.hashes.get("buffer:{highlight_impressions}");
      expect(active?.size).toBe(15);
      expect(active?.has("hl-00")).toBe(false);
      expect(active?.has("hl-24")).toBe(false);
      expect(active?.has("hl-25")).toBe(true);
      expect(active?.has("hl-39")).toBe(true);
    });

    it("highlightBuffer.ts drops invalid fields immediately so unexpected errors never resurrect them", async () => {
      const fakeRedis = createFakeRedis({
        "buffer:{highlight_impressions}": {
          "bad-zero": "0",
          "hl-1": "3",
        },
      });
      vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});

      const rpc = vi.fn(async () => {
        throw new Error("transient failure");
      });
      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc } }));

      const { flushHighlightImpressionsBufferToDB } = await import("../impressions/highlightBuffer");
      await flushHighlightImpressionsBufferToDB();

      const active = fakeRedis.hashes.get("buffer:{highlight_impressions}");
      expect(active?.size).toBe(1);
      expect(active?.get("hl-1")).toBe("3");
      expect(active?.has("bad-zero")).toBe(false);
    });

    it("services/impressionFlushWorker.ts sets lockLost when renewal eval hangs past TTL margin", async () => {
      vi.useFakeTimers();
      const fakeRedis = createFakeRedis();
      const origEval = fakeRedis.eval.getMockImplementation()!;
      fakeRedis.eval.mockImplementation((script: string, n: number, ...rest: string[]) => {
        if (String(script).includes("pexpire")) {
          // Hang forever (simulate stalled Redis socket)
          return new Promise<number>(() => {});
        }
        return origEval(script, n, ...rest);
      });

      let capturedShouldAbort: (() => boolean) | undefined;
      let resolveFlush!: (v: { flushedImpressions: number; flushedClicks: number; aborted?: boolean }) => void;
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});

      vi.doMock("@/lib/redis", () => ({ default: fakeRedis, isRedisReady: () => true }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        flushImpressionBuffersToDB: vi.fn((opts?: { shouldAbort?: () => boolean }) => {
          capturedShouldAbort = opts?.shouldAbort;
          return new Promise((resolve) => {
            resolveFlush = resolve;
          });
        }),
      }));

      const { runImpressionFlushTick } = await import("../services/impressionFlushWorker");
      const tickPromise = runImpressionFlushTick();

      await vi.advanceTimersByTimeAsync(10);
      expect(capturedShouldAbort?.()).toBe(false);

      // Tick 1 at 10s hangs; Tick 2 at 20s must detect hung renewal past TTL margin (20s >= 30s - 10s)
      await vi.advanceTimersByTimeAsync(20_000);
      expect(capturedShouldAbort?.()).toBe(true);

      resolveFlush({ flushedImpressions: 0, flushedClicks: 0, aborted: true });
      await tickPromise;
    });
  });
});
