import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  areSameRedisSlot,
  getProcessingBatchKey,
  getProcessingIndexKey,
} from "../redis/clusterKeys";

const ROOT = process.cwd();
const MIGRATION_PATH = path.join(
  ROOT,
  "supabase/migrations/20261225120000_batched_user_impressions_and_progress_rec19.sql"
);

function signFeedToken(adId: string, email: string, servedAt: number, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${adId}:${email.toLowerCase().trim()}:${servedAt}`)
    .digest("hex");
}

function createFakeRedisForFlush(initial: Record<string, Record<string, string>> = {}) {
  const hashes = new Map<string, Map<string, string>>();
  const sets = new Map<string, Set<string>>();
  const strings = new Map<string, string>();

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

  return {
    status: "ready",
    hashes,
    sets,
    strings,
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
      for (const m of members) if (s.delete(m)) removed++;
      return removed;
    }),
    exists: vi.fn(async (key: string) =>
      hashes.has(key) || sets.has(key) || strings.has(key) ? 1 : 0
    ),
    get: vi.fn(async (key: string) => strings.get(key) ?? null),
    set: vi.fn(async (key: string, val: string) => {
      strings.set(key, val);
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      let count = 0;
      for (const k of keys) {
        if (hashes.delete(k)) count++;
        if (strings.delete(k)) count++;
      }
      return count;
    }),
    hget: vi.fn(async (key: string, field: string) => hashes.get(key)?.get(field) ?? null),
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
      for (const f of fields) if (h.delete(f)) removed++;
      return removed;
    }),
    eval: vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
      const keys = rest.slice(0, numKeys);
      const args = rest.slice(numKeys);

      // LUA_RENAME_TO_PROCESSING
      if (script.includes("RENAME")) {
        const [src, dst, idx] = keys;
        const srcHash = hashes.get(src);
        if (!srcHash || srcHash.size === 0) return [];
        hashes.set(dst, new Map(srcHash));
        hashes.delete(src);
        if (idx) {
          let s = sets.get(idx);
          if (!s) {
            s = new Set();
            sets.set(idx, s);
          }
          s.add(dst);
        }
        const out: string[] = [];
        for (const [f, v] of hashes.get(dst)!.entries()) {
          out.push(f, v);
        }
        return out;
      }

      // LUA_RESTORE_EXCEPT_FIELDS
      if (script.includes("local skip")) {
        const [proc, base, idx] = keys;
        const skip = new Set(args);
        const procHash = hashes.get(proc);
        let restored = 0;
        if (procHash) {
          const baseHash = getHash(base);
          for (const [f, v] of procHash.entries()) {
            if (!skip.has(f)) {
              baseHash.set(f, String((Number(baseHash.get(f)) || 0) + Number(v)));
              restored++;
            }
          }
          hashes.delete(proc);
        }
        if (idx) sets.get(idx)?.delete(proc);
        return restored;
      }

      // LUA_RESTORE_PROCESSING_BUFFER
      if (script.includes("inFlight")) {
        const [proc, base, idx] = keys;
        const procHash = hashes.get(proc);
        if (procHash) {
          const baseHash = getHash(base);
          for (const [f, v] of procHash.entries()) {
            baseHash.set(f, String((Number(baseHash.get(f)) || 0) + Number(v)));
          }
          hashes.delete(proc);
        }
        if (idx) sets.get(idx)?.delete(proc);
        return true;
      }

      return null;
    }),
  };
}

describe("Recommendation #19 (P2 #4): Batched user ad_impressions & monetization_clicks write-behind", () => {
  const origEnv = { ...process.env };
  const SECRET = "test-secret-rec19-p2-4-verification-32ch!";

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...origEnv, EARN_TOKEN_SECRET: SECRET };
  });

  afterEach(() => {
    process.env = { ...origEnv };
  });

  describe("1. Redis Cluster slot safety", () => {
    it("co-locates base buffer, :processing:<batchId>, and :processing_index in the same slot", () => {
      const keys = ["buffer:{user_ad_impressions}", "buffer:{user_click_progress}"];
      for (const base of keys) {
        const proc = getProcessingBatchKey(base, "12345_abcde");
        const idx = getProcessingIndexKey(base);
        expect(areSameRedisSlot(base, proc, idx)).toBe(true);
      }
    });
  });

  describe("2. coalescer.ts awaits buffer:{user_ad_impressions} with zero unawaited Postgres RPC storm", () => {
    it("buffers per-user impression in Redis pipeline and makes ZERO record_user_ad_impression_atomic RPC calls when Redis is ready", async () => {
      const pipeOps: Array<{ cmd: string; args: unknown[] }> = [];
      const rpcSpy = vi.fn(async () => ({ data: null, error: null }));

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          pipeline: vi.fn(() => {
            const p: Record<string, any> = {
              hincrby: vi.fn((...args: unknown[]) => {
                pipeOps.push({ cmd: "hincrby", args });
                return p;
              }),
              expire: vi.fn((...args: unknown[]) => {
                pipeOps.push({ cmd: "expire", args });
                return p;
              }),
              hset: vi.fn((...args: unknown[]) => {
                pipeOps.push({ cmd: "hset", args });
                return p;
              }),
              sadd: vi.fn((...args: unknown[]) => {
                pipeOps.push({ cmd: "sadd", args });
                return p;
              }),
              exec: vi.fn(async () => pipeOps.map(() => [null, 1])),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      const out = await recordCoalescedAdSeen("ad-rec19-1", "viewer@paayh.com", {
        userCap: 2,
        isPlatformPost: false,
        dbImpressionCount: 10,
      });

      expect(out).toBe(11);
      expect(rpcSpy).not.toHaveBeenCalled();
      expect(pipeOps).toContainEqual({
        cmd: "hincrby",
        args: ["buffer:{ad_impressions}", "ad-rec19-1", 1],
      });
      expect(pipeOps).toContainEqual({
        cmd: "hincrby",
        args: ["buffer:{user_ad_impressions}", "ad-rec19-1|viewer@paayh.com", 1],
      });
    });

    it("throws when Redis pipeline returns null or errors specifically on buffer:{user_ad_impressions} (preserves Rec #6 rollback)", async () => {
      let mode: "null" | "user_imp_err" = "null";
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          pipeline: vi.fn(() => {
            const cmds: Array<string> = [];
            const p: Record<string, any> = {
              hincrby: vi.fn((key: string) => {
                cmds.push(key);
                return p;
              }),
              expire: vi.fn(() => {
                cmds.push("expire");
                return p;
              }),
              hset: vi.fn(() => {
                cmds.push("hset");
                return p;
              }),
              sadd: vi.fn(() => {
                cmds.push("sadd");
                return p;
              }),
              exec: vi.fn(async () => {
                if (mode === "null") return null;
                return cmds.map((c) =>
                  c === "buffer:{user_ad_impressions}"
                    ? [new Error("OOM user_ad_impressions"), null]
                    : [null, 1]
                );
              }),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: vi.fn(), from: vi.fn() },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await expect(
        recordCoalescedAdSeen("ad-rec19-null", "u@paayh.com", {
          userCap: 1,
          isPlatformPost: false,
          dbImpressionCount: 1,
        })
      ).rejects.toThrow(/returned null/i);

      mode = "user_imp_err";
      await expect(
        recordCoalescedAdSeen("ad-rec19-err", "u@paayh.com", {
          userCap: 1,
          isPlatformPost: false,
          dbImpressionCount: 1,
        })
      ).rejects.toThrow(/OOM user_ad_impressions/i);
    });

    it("falls back to awaited record_user_ad_impression_atomic RPC when Redis is offline", async () => {
      const rpcSpy = vi.fn(async () => ({ data: null, error: null }));

      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcSpy,
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          })),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await recordCoalescedAdSeen("ad-offline", "offline@paayh.com", {
        userCap: 1,
        isPlatformPost: false,
        dbImpressionCount: 0,
      });

      expect(rpcSpy).toHaveBeenCalledWith("record_user_ad_impression_atomic", {
        p_ad_id: "ad-offline",
        p_user_email: "offline@paayh.com",
      });
    });

    it("awaits bufferUserAdImpression directly when Redis lacks pipeline()", async () => {
      const hincrbySpy = vi.fn(async () => 1);
      const rpcSpy = vi.fn(async () => ({ data: null, error: null }));

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          hincrby: hincrbySpy,
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await recordCoalescedAdSeen("ad-nopipe", "nopipe@paayh.com", {
        userCap: 1,
        isPlatformPost: false,
        dbImpressionCount: 2,
      });

      expect(rpcSpy).not.toHaveBeenCalled();
      expect(hincrbySpy).toHaveBeenCalledWith("buffer:{ad_impressions}", "ad-nopipe", 1);
      expect(hincrbySpy).toHaveBeenCalledWith(
        "buffer:{user_ad_impressions}",
        "ad-nopipe|nopipe@paayh.com",
        1
      );
    });
  });

  describe("3. recordUserClickProgress buffered mode & /api/seen end-to-end hot path", () => {
    it("buffers non-milestone progress in Redis on warm cache hit with ZERO DB SELECT/RPC calls", async () => {
      const redisStore = new Map<string, string>([
        ["user:live_clicks:v2:warm@paayh.com", "42"],
        [
          "user:profile:warm@paayh.com",
          JSON.stringify({
            monetized: false,
            has_cancelled_monetization: false,
            atw_tier: "ATW1",
            attention_worth_score: 0.1,
            is_affiliate: false,
            is_career: false,
          }),
        ],
      ]);
      const pipeOps: Array<[string, ...unknown[]]> = [];
      const rpcSpy = vi.fn();
      const fromSpy = vi.fn();

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
          pipeline: vi.fn(() => {
            const p: Record<string, any> = {
              hincrby: vi.fn((...args: unknown[]) => {
                pipeOps.push(["hincrby", ...args]);
                return p;
              }),
              incrby: vi.fn((k: string, d: number) => {
                pipeOps.push(["incrby", k, d]);
                const next = (Number(redisStore.get(k)) || 0) + d;
                redisStore.set(k, String(next));
                return p;
              }),
              set: vi.fn((...args: unknown[]) => {
                pipeOps.push(["set", ...args]);
                return p;
              }),
              expire: vi.fn((...args: unknown[]) => {
                pipeOps.push(["expire", ...args]);
                return p;
              }),
              del: vi.fn((...args: unknown[]) => {
                pipeOps.push(["del", ...args]);
                return p;
              }),
              exec: vi.fn(async () =>
                pipeOps.map(([cmd, k]) =>
                  cmd === "incrby" ? [null, Number(redisStore.get(String(k)))] : [null, 1]
                )
              ),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: fromSpy },
      }));

      const { recordUserClickProgress } = await import(
        "@/lib/monetization/recordUserClickProgress"
      );
      const res = await recordUserClickProgress({
        email: "Warm@Paayh.com",
        count: 1,
        mode: "buffered",
      });

      expect(res.clicksCount).toBe(43);
      expect(res.isMonetized).toBe(false);
      expect(res.atwTier).toBe("ATW1");
      expect(rpcSpy).not.toHaveBeenCalled();
      expect(fromSpy).not.toHaveBeenCalled();
      expect(pipeOps).toContainEqual(["hincrby", "buffer:{user_click_progress}", "warm@paayh.com", 1]);
      expect(pipeOps).toContainEqual(["incrby", "user:live_clicks:v2:warm@paayh.com", 1]);
      expect(pipeOps).toContainEqual(["del", "monetize:status:v2:warm@paayh.com"]);
    });

    it("seeds cold cache from read-only users SELECT + pending buffer delta using SET NX + INCRBY (zero FOR UPDATE RPC)", async () => {
      const pipeOps: Array<[string, ...unknown[]]> = [];
      const rpcSpy = vi.fn();

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async () => null),
          hget: vi.fn(async (k: string, f: string) =>
            k === "buffer:{user_click_progress}" && f === "cold@paayh.com" ? "3" : null
          ),
          pipeline: vi.fn(() => {
            const p: Record<string, any> = {
              hincrby: vi.fn((...args: unknown[]) => {
                pipeOps.push(["hincrby", ...args]);
                return p;
              }),
              set: vi.fn((...args: unknown[]) => {
                pipeOps.push(["set", ...args]);
                return p;
              }),
              incrby: vi.fn((...args: unknown[]) => {
                pipeOps.push(["incrby", ...args]);
                return p;
              }),
              expire: vi.fn((...args: unknown[]) => {
                pipeOps.push(["expire", ...args]);
                return p;
              }),
              del: vi.fn((...args: unknown[]) => {
                pipeOps.push(["del", ...args]);
                return p;
              }),
              exec: vi.fn(async () =>
                pipeOps.map(([cmd]) => (cmd === "incrby" ? [null, 14] : [null, 1]))
              ),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcSpy,
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: "u-cold",
                monetization_clicks: 10,
                monetized: "false",
                has_cancelled_monetization: false,
                atw_tier: "ATW1",
                attention_worth_score: 0.1,
                is_affiliate: false,
                is_career: false,
              },
              error: null,
            })),
          })),
        },
      }));

      const { recordUserClickProgress } = await import(
        "@/lib/monetization/recordUserClickProgress"
      );
      const res = await recordUserClickProgress({
        email: "cold@paayh.com",
        count: 1,
        mode: "buffered",
      });

      expect(res.prevClicks).toBe(13); // 10 DB + 3 pending
      expect(res.clicksCount).toBe(14);
      expect(rpcSpy).not.toHaveBeenCalled();
      expect(pipeOps).toContainEqual([
        "set",
        "user:live_clicks:v2:cold@paayh.com",
        "13",
        "EX",
        86400 * 30,
        "NX",
      ]);
      expect(pipeOps).toContainEqual(["incrby", "user:live_clicks:v2:cold@paayh.com", 1]);
    });

    it("falls back to immediate RPC on milestone crossing (499 -> 500) AND on Redis buffer failure", async () => {
      const rpcSpy = vi.fn(async () => ({
        data: {
          success: true,
          prev_clicks: 499,
          new_click_count: 500,
          prev_monetized: false,
          is_now_monetized: true,
          has_cancelled: false,
          is_exempt: false,
          prev_atw_tier: "ATW1",
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
        },
        error: null,
      }));
      let redisClicks = "499";
      let pipeReturnNull = false;

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async (k: string) =>
            k.startsWith("user:live_clicks:v2:") ? redisClicks : null
          ),
          pipeline: vi.fn(() => {
            const p: Record<string, any> = {
              hincrby: vi.fn(() => p),
              incrby: vi.fn(() => p),
              set: vi.fn(() => p),
              expire: vi.fn(() => p),
              del: vi.fn(() => p),
              exec: vi.fn(async () => (pipeReturnNull ? null : [[null, 1]])),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({
          monetizationNotified: true,
          atwNotified: false,
        })),
      }));

      const { recordUserClickProgress } = await import(
        "@/lib/monetization/recordUserClickProgress"
      );

      // 1. Milestone crossing (499 -> 500) escalates to immediate RPC
      const milestoneRes = await recordUserClickProgress({
        email: "unlock@paayh.com",
        mode: "buffered",
      });
      expect(milestoneRes.clicksCount).toBe(500);
      expect(milestoneRes.isMonetized).toBe(true);
      expect(rpcSpy).toHaveBeenCalledTimes(1);

      // 2. Redis pipeline returning null falls back cleanly to immediate RPC
      redisClicks = "50";
      pipeReturnNull = true;
      await recordUserClickProgress({ email: "fail@paayh.com", mode: "buffered" });
      expect(rpcSpy).toHaveBeenCalledTimes(2);
    });

    it("does NOT inflate user:live_clicks:v2 or flip monetized for cancelled non-exempt users", async () => {
      const pipeOps: Array<[string, ...unknown[]]> = [];
      const rpcSpy = vi.fn();

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async (k: string) => {
            if (k === "user:live_clicks:v2:optout@paayh.com") return "600";
            if (k === "user:profile:optout@paayh.com") {
              return JSON.stringify({
                monetized: false,
                has_cancelled_monetization: true,
                atw_tier: "ATW1",
              });
            }
            return null;
          }),
          pipeline: vi.fn(() => {
            const p: Record<string, any> = {
              hincrby: vi.fn((...args: unknown[]) => {
                pipeOps.push(["hincrby", ...args]);
                return p;
              }),
              incrby: vi.fn((...args: unknown[]) => {
                pipeOps.push(["incrby", ...args]);
                return p;
              }),
              del: vi.fn((...args: unknown[]) => {
                pipeOps.push(["del", ...args]);
                return p;
              }),
              exec: vi.fn(async () => pipeOps.map(() => [null, 1])),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));

      const { recordUserClickProgress } = await import(
        "@/lib/monetization/recordUserClickProgress"
      );
      const res = await recordUserClickProgress({ email: "optout@paayh.com", mode: "buffered" });

      expect(res.isMonetized).toBe(false);
      expect(res.clicksCount).toBe(600);
      expect(rpcSpy).not.toHaveBeenCalled();
      expect(pipeOps.some(([cmd]) => cmd === "incrby")).toBe(false);
      expect(pipeOps).toContainEqual(["hincrby", "buffer:{user_click_progress}", "optout@paayh.com", 1]);
    });

    it("POST /api/seen hot path writes both Redis write-behind buffers with ZERO Postgres RPCs", async () => {
      const adId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const email = "hotpath@paayh.com";
      const servedAt = Date.now() - 1000;
      const token = signFeedToken(adId, email, servedAt, SECRET);
      const rpcSpy = vi.fn(async () => ({ data: null, error: null }));
      const hincrbyCalls: Array<[string, string, number]> = [];
      const redisStrings = new Map<string, string>([
        [
          `ad:detail:${adId}`,
          JSON.stringify({
            id: adId,
            user_email: "owner@paayh.com",
            is_admin_post: false,
            cost_per_impression: 25,
            impressions: 1000,
            impression_count: 20,
            user_frequency_cap: 2,
          }),
        ],
        [`user:live_clicks:v2:${email}`, "120"],
        [
          `user:profile:${email}`,
          JSON.stringify({
            monetized: false,
            has_cancelled_monetization: false,
            atw_tier: "ATW1",
            attention_worth_score: 0.1,
          }),
        ],
        [`ad:budget_rem:${adId}`, "50"],
      ]);

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async (k: string) => redisStrings.get(k) ?? null),
          set: vi.fn(async (k: string, v: string, ...args: unknown[]) => {
            if (args.includes("NX") && redisStrings.has(k)) return null;
            redisStrings.set(k, v);
            return "OK";
          }),
          hget: vi.fn(async () => "0"),
          hset: vi.fn(async () => 1),
          exists: vi.fn(async () => 0),
          del: vi.fn(async (k: string) => {
            redisStrings.delete(k);
            return 1;
          }),
          eval: vi.fn(async (_s: string, _n: number, key: string) =>
            String(key).startsWith("ad:8h_win:") ? [1, 1, 28800] : [1, 49]
          ),
          pipeline: vi.fn(() => {
            const cmds: Array<[string, ...unknown[]]> = [];
            const p: Record<string, any> = {
              hincrby: vi.fn((key: string, field: string, delta: number) => {
                hincrbyCalls.push([key, field, delta]);
                cmds.push(["hincrby", key, field, delta]);
                return p;
              }),
              incrby: vi.fn((key: string, delta: number) => {
                const next = (Number(redisStrings.get(key)) || 0) + delta;
                redisStrings.set(key, String(next));
                cmds.push(["incrby", key, delta]);
                return p;
              }),
              set: vi.fn((...args: unknown[]) => {
                cmds.push(["set", ...args]);
                return p;
              }),
              expire: vi.fn((...args: unknown[]) => {
                cmds.push(["expire", ...args]);
                return p;
              }),
              hset: vi.fn((...args: unknown[]) => {
                cmds.push(["hset", ...args]);
                return p;
              }),
              sadd: vi.fn((...args: unknown[]) => {
                cmds.push(["sadd", ...args]);
                return p;
              }),
              del: vi.fn((...args: unknown[]) => {
                cmds.push(["del", ...args]);
                return p;
              }),
              exec: vi.fn(async () =>
                cmds.map(([cmd, k]) =>
                  cmd === "incrby" ? [null, Number(redisStrings.get(String(k)))] : [null, 1]
                )
              ),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdImpressionTelemetry: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
        recordLiveTimeseriesTick: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/earn/claimPostProcess", () => ({
        evictExhaustedAdCaches: vi.fn(async () => {}),
      }));

      const { POST } = await import("@/app/api/seen/route");
      const res = await POST(
        new NextRequest("http://localhost:3000/api/seen", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ adId, token, servedAt }),
        })
      );
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.clicksCount).toBe(121);
      expect(body.isMonetized).toBe(false);
      expect(body.atwTier).toBe("ATW1");
      expect(rpcSpy).not.toHaveBeenCalled();
      expect(hincrbyCalls).toContainEqual(["buffer:{ad_impressions}", adId, 1]);
      expect(hincrbyCalls).toContainEqual(["buffer:{user_ad_impressions}", `${adId}|${email}`, 1]);
      expect(hincrbyCalls).toContainEqual(["buffer:{user_click_progress}", email, 1]);
    });
  });

  describe("4. Flush worker drains both new buffers safely (two-phase claim/commit/restore)", () => {
    it("drains buffer:{user_ad_impressions} and buffer:{user_click_progress} into batch RPCs, drops invalid fields, and handles reset cache eviction without clobbering concurrent live_clicks", async () => {
      const fakeRedis = createFakeRedisForFlush({
        "buffer:{user_ad_impressions}": {
          "ad-b|z@paayh.com": "2",
          "ad-a|a@paayh.com": "1",
          "bad-field-no-sep": "5",
        },
        "buffer:{user_click_progress}": {
          "zeta@paayh.com": "4",
          "alpha@paayh.com": "1",
          "reset@paayh.com": "2",
          "": "3",
        },
      });
      fakeRedis.strings.set("user:live_clicks:v2:alpha@paayh.com", "999");
      fakeRedis.strings.set("user:live_clicks:v2:reset@paayh.com", "600");
      fakeRedis.strings.set("user:profile:reset@paayh.com", "{}");
      fakeRedis.strings.set("monetize:status:v2:reset@paayh.com", "{}");

      const rpcSpy = vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn === "record_user_ad_impressions_batch") {
          return {
            data: { success: true, upserted_count: 2, inserted_count: 2, cohort_updated_count: 1 },
            error: null,
          };
        }
        if (fn === "increment_user_click_progress_batch") {
          return {
            data: {
              success: true,
              processed_count: 3,
              results: [
                {
                  email: "alpha@paayh.com",
                  success: true,
                  prev_clicks: 10,
                  new_click_count: 11,
                  prev_monetized: false,
                  is_now_monetized: false,
                  prev_atw_tier: "ATW1",
                  atw_tier: "ATW1",
                  was_reset: false,
                  monetization_notified: false,
                  atw_notified: false,
                },
                {
                  email: "reset@paayh.com",
                  success: true,
                  prev_clicks: 600,
                  new_click_count: 2,
                  prev_monetized: true,
                  is_now_monetized: false,
                  prev_atw_tier: "ATW1",
                  atw_tier: "ATW1",
                  was_reset: true,
                  monetization_notified: false,
                  atw_notified: false,
                },
              ],
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));

      const { runTwoPhaseImpressionAndClickFlush } = await import(
        "@/lib/ads/impressionFlushWorker"
      );
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:{ad_impressions}",
        clickBufferRedisKeys: {},
      });

      expect(res.flushedUserAdImpressions).toBe(3); // 1 + 2 (invalid dropped)
      expect(res.flushedUserClickProgress).toBe(7); // 1 + 2 + 4 (empty dropped)

      // Verify canonical sorted order sent to batch RPCs
      expect(rpcSpy).toHaveBeenCalledWith("record_user_ad_impressions_batch", {
        p_ad_ids: ["ad-a", "ad-b"],
        p_user_emails: ["a@paayh.com", "z@paayh.com"],
        p_deltas: [1, 2],
      });
      expect(rpcSpy).toHaveBeenCalledWith("increment_user_click_progress_batch", {
        p_emails: ["alpha@paayh.com", "reset@paayh.com", "zeta@paayh.com"],
        p_deltas: [1, 2, 4],
      });

      // Ordinary non-reset user's live_clicks MUST remain untouched (never clobbers concurrent INCRBYs)
      expect(fakeRedis.strings.get("user:live_clicks:v2:alpha@paayh.com")).toBe("999");
      // Reset user's live_clicks + profile + monetize caches MUST be evicted
      expect(fakeRedis.strings.has("user:live_clicks:v2:reset@paayh.com")).toBe(false);
      expect(fakeRedis.strings.has("user:profile:reset@paayh.com")).toBe(false);
      expect(fakeRedis.strings.has("monetize:status:v2:reset@paayh.com")).toBe(false);

      // Processing indexes are completely clean
      expect(fakeRedis.sets.get("buffer:{user_ad_impressions}:processing_index")?.size ?? 0).toBe(0);
      expect(fakeRedis.sets.get("buffer:{user_click_progress}:processing_index")?.size ?? 0).toBe(0);
    });

    it("restores both buffers cleanly on ambiguous RPC timeout (zero data loss)", async () => {
      const fakeRedis = createFakeRedisForFlush({
        "buffer:{user_ad_impressions}": { "ad-1|u1@paayh.com": "3" },
        "buffer:{user_click_progress}": { "u1@paayh.com": "4" },
      });

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: null,
            error: { code: "57014", message: "statement timeout" },
          })),
          from: vi.fn(),
        },
      }));

      const { runTwoPhaseImpressionAndClickFlush } = await import(
        "@/lib/ads/impressionFlushWorker"
      );
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:{ad_impressions}",
        clickBufferRedisKeys: {},
      });

      expect(res.flushedUserAdImpressions).toBe(0);
      expect(res.flushedUserClickProgress).toBe(0);
      expect(fakeRedis.hashes.get("buffer:{user_ad_impressions}")?.get("ad-1|u1@paayh.com")).toBe(
        "3"
      );
      expect(fakeRedis.hashes.get("buffer:{user_click_progress}")?.get("u1@paayh.com")).toBe("4");
    });

    it("falls back to single-row RPCs when batch RPCs are not yet deployed", async () => {
      const fakeRedis = createFakeRedisForFlush({
        "buffer:{user_ad_impressions}": { "ad-fb|fb@paayh.com": "1" },
        "buffer:{user_click_progress}": { "fb@paayh.com": "2" },
      });
      const rpcSpy = vi.fn(async (fn: string) => {
        if (
          fn === "record_user_ad_impressions_batch" ||
          fn === "increment_user_click_progress_batch"
        ) {
          return { data: null, error: { code: "42883", message: "function does not exist" } };
        }
        return { data: { success: true }, error: null };
      });

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));

      const { runTwoPhaseImpressionAndClickFlush } = await import(
        "@/lib/ads/impressionFlushWorker"
      );
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:{ad_impressions}",
        clickBufferRedisKeys: {},
      });

      expect(res.flushedUserAdImpressions).toBe(1);
      expect(res.flushedUserClickProgress).toBe(2);
      expect(rpcSpy).toHaveBeenCalledWith("record_user_ad_impression_atomic", {
        p_ad_id: "ad-fb",
        p_user_email: "fb@paayh.com",
      });
      expect(rpcSpy).toHaveBeenCalledWith("increment_user_click_progress", {
        p_email: "fb@paayh.com",
        p_count: 2,
      });
    });

    it("recovers orphaned processing keys older than 5 minutes for both new buffers", async () => {
      const staleTs = Date.now() - 400_000;
      const fakeRedis = createFakeRedisForFlush({
        [`buffer:{user_ad_impressions}:processing:${staleTs}_old1`]: {
          "ad-orphan|o@paayh.com": "2",
        },
        [`buffer:{user_click_progress}:processing:${staleTs}_old2`]: {
          "o@paayh.com": "5",
        },
      });
      const rpcSpy = vi.fn(async (fn: string) => ({
        data:
          fn === "record_user_ad_impressions_batch"
            ? { success: true, upserted_count: 1 }
            : { success: true, processed_count: 1, results: [] },
        error: null,
      }));

      vi.doMock("@/lib/redis", () => ({
        default: fakeRedis,
        isRedisReady: () => true,
        isRedisDegradedOrCooldown: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));

      const { runTwoPhaseImpressionAndClickFlush } = await import(
        "@/lib/ads/impressionFlushWorker"
      );
      const res = await runTwoPhaseImpressionAndClickFlush({
        drainL1: async () => {},
        redisKeyImpressions: "buffer:{ad_impressions}",
        clickBufferRedisKeys: {},
      });

      expect(res.flushedUserAdImpressions).toBe(2);
      expect(res.flushedUserClickProgress).toBe(5);
    });
  });

  describe("5. SQL migration invariants & CI/db-migration policy compliance", () => {
    it("enforces unique forward prefix, pg_temp/timeouts/grants, ad_cohort_counters sync, canonical locks, zero hardcoded emails, and zero bare CREATE INDEX / ILIKE", () => {
      expect(fs.existsSync(MIGRATION_PATH)).toBe(true);
      const rawSql = fs.readFileSync(MIGRATION_PATH, "utf8");
      const stripped = rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

      // CI rules
      expect(/\bILIKE\b/i.test(stripped)).toBe(false);
      expect(/CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(stripped)).toBe(false);

      // Unique prefix strictly after 20261225110000
      const migFiles = fs
        .readdirSync(path.join(ROOT, "supabase/migrations"))
        .filter((f) => f.endsWith(".sql") && f >= "20261225110000");
      const prefixes = migFiles.map((f) => f.split("_")[0]);
      expect(new Set(prefixes).size).toBe(prefixes.length);
      expect(prefixes).toContain("20261225120000");

      // Both RPCs defined with exact signatures & hardening
      expect(stripped).toContain("public.record_user_ad_impressions_batch");
      expect(stripped).toContain("public.increment_user_click_progress_batch");

      const secMatches = stripped.match(/SECURITY\s+DEFINER/gi) || [];
      expect(secMatches.length).toBe(2);
      const pathMatches = stripped.match(/SET\s+search_path\s*=\s*public,\s*pg_temp/gi) || [];
      expect(pathMatches.length).toBe(2);
      const stmtTimeoutMatches = stripped.match(/SET\s+statement_timeout\s*=\s*'10s'/gi) || [];
      expect(stmtTimeoutMatches.length).toBe(2);
      const lockTimeoutMatches = stripped.match(/SET\s+lock_timeout\s*=\s*'2s'/gi) || [];
      expect(lockTimeoutMatches.length).toBe(2);

      expect(stripped).toContain(
        "REVOKE ALL ON FUNCTION public.record_user_ad_impressions_batch(UUID[], TEXT[], INT[]) FROM PUBLIC, anon, authenticated"
      );
      expect(stripped).toContain(
        "GRANT EXECUTE ON FUNCTION public.record_user_ad_impressions_batch(UUID[], TEXT[], INT[]) TO service_role"
      );
      expect(stripped).toContain(
        "REVOKE ALL ON FUNCTION public.increment_user_click_progress_batch(TEXT[], INT[]) FROM PUBLIC, anon, authenticated"
      );
      expect(stripped).toContain(
        "GRANT EXECUTE ON FUNCTION public.increment_user_click_progress_batch(TEXT[], INT[]) TO service_role"
      );

      // Canonical lock order & ad_cohort_counters sync in record_user_ad_impressions_batch
      const impFnBody = stripped.split("public.increment_user_click_progress_batch")[0];
      expect(impFnBody).toContain("public.ad_cohort_counters");
      expect(impFnBody).toContain("get_campaign_rollover_state");
      expect(impFnBody).toContain("GROUP BY ad_id, user_email");
      expect(impFnBody).toContain("ORDER BY t.ad_id ASC, t.user_email ASC");
      expect(impFnBody).toContain("ORDER BY acc.ad_id ASC");
      expect(impFnBody.indexOf("FROM public.ad_impressions t")).toBeLessThan(
        impFnBody.indexOf("FROM public.ad_cohort_counters acc")
      );
      expect(impFnBody).toContain("mutual_targets");
      expect(impFnBody).toContain("v_len_ads <> v_len_emails OR v_len_ads <> v_len_deltas");

      // Zero hardcoded emails & DB-driven exemptions in increment_user_click_progress_batch
      const progFnBody = stripped.split("CREATE OR REPLACE FUNCTION public.increment_user_click_progress_batch")[1];
      expect(progFnBody).toBeDefined();
      expect(/@[a-z0-9.-]+\.[a-z]{2,}/i.test(progFnBody)).toBe(false);
      expect(progFnBody).toContain("public.admin_roles");
      expect(progFnBody).toContain("public.platform_affiliates");
      expect(progFnBody).toContain("u.is_affiliate");
      expect(progFnBody).toContain("u.is_career");
      expect(progFnBody).toContain("public.compute_atw_level");
      expect(progFnBody).toContain("ORDER BY u.email ASC, u.created_at ASC, u.id ASC");
      expect(progFnBody).toContain("v_days_diff >= 30");
      expect(impFnBody).toContain("LEAST(SUM(delta::BIGINT), 2147483647)::INT");
      expect(progFnBody).toContain("LEAST(SUM(raw_t.d::BIGINT), 2147483647)::INT");
      // Empty vs non-empty mismatch must raise 2202E instead of returning success:true
      expect(impFnBody).toContain("IF v_len_ads = 0 AND v_len_emails = 0 AND v_len_deltas = 0 THEN");
      expect(progFnBody).toContain("IF v_len_emails = 0 AND v_len_deltas = 0 THEN");
    });
  });

  describe("6. Review-pass regression guards (buffered/immediate race, profile miss, 30d reset, offline fail-closed, reset cleanup)", () => {
    it("atomically claims pending buffer:{user_click_progress} on milestone escalation so clicks never jump backwards (495 + 4 + 1 = 500)", async () => {
      const fakeRedis = createFakeRedisForFlush({
        "buffer:{user_click_progress}": { "milestone@paayh.com": "4" },
      });
      fakeRedis.strings.set("user:live_clicks:v2:milestone@paayh.com", "499");
      fakeRedis.strings.set(
        "user:profile:milestone@paayh.com",
        JSON.stringify({
          monetized: false,
          has_cancelled_monetization: false,
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
        })
      );

      let rpcCountArg = 0;
      const rpcSpy = vi.fn(async (_fn: string, args: { p_email: string; p_count: number }) => {
        rpcCountArg = args.p_count;
        return {
          data: {
            success: true,
            prev_clicks: 495,
            new_click_count: 495 + args.p_count,
            prev_monetized: false,
            is_now_monetized: 495 + args.p_count >= 500,
            has_cancelled: false,
            is_exempt: false,
            prev_atw_tier: "ATW1",
            atw_tier: "ATW1",
            attention_worth_score: 0.1,
          },
          error: null,
        };
      });

      const pipe = () => {
        const p: Record<string, any> = {
          set: vi.fn((k: string, v: string) => {
            fakeRedis.strings.set(k, v);
            return p;
          }),
          del: vi.fn((k: string) => {
            fakeRedis.strings.delete(k);
            return p;
          }),
          exec: vi.fn(async () => []),
        };
        return p;
      };

      const evalOrig = fakeRedis.eval;
      fakeRedis.eval = vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
        if (script.includes("HDEL")) {
          const [key] = rest.slice(0, numKeys);
          const [field] = rest.slice(numKeys);
          const h = fakeRedis.hashes.get(key);
          const val = h?.get(field);
          if (val && Number(val) > 0) {
            h!.delete(field);
            return Number(val);
          }
          return 0;
        }
        return evalOrig(script, numKeys, ...rest);
      });

      vi.doMock("@/lib/redis", () => ({
        default: { ...fakeRedis, pipeline: vi.fn(pipe) },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => ({
          monetizationNotified: true,
          atwNotified: false,
        })),
      }));

      const { recordUserClickProgress } = await import(
        "@/lib/monetization/recordUserClickProgress"
      );
      const res = await recordUserClickProgress({
        email: "milestone@paayh.com",
        count: 1,
        mode: "buffered",
      });

      expect(rpcCountArg).toBe(5);
      expect(res.clicksCount).toBe(500);
      expect(res.isMonetized).toBe(true);
      expect(fakeRedis.hashes.get("buffer:{user_click_progress}")?.has("milestone@paayh.com")).toBe(
        false
      );
      expect(fakeRedis.strings.get("user:live_clicks:v2:milestone@paayh.com")).toBe("500");
    });

    it("restores claimed pending delta if immediate RPC throws non-ambiguous error, and avoids regressing live_clicks when claimedPending=0", async () => {
      const fakeRedis = createFakeRedisForFlush({
        "buffer:{user_click_progress}": { "restore@paayh.com": "3" },
      });
      const evalOrig = fakeRedis.eval;
      fakeRedis.eval = vi.fn(async (script: string, numKeys: number, ...rest: string[]) => {
        if (script.includes("HDEL")) {
          const [key] = rest.slice(0, numKeys);
          const [field] = rest.slice(numKeys);
          const h = fakeRedis.hashes.get(key);
          const val = h?.get(field);
          if (val && Number(val) > 0) {
            h!.delete(field);
            return Number(val);
          }
          return 0;
        }
        return evalOrig(script, numKeys, ...rest);
      });

      const rpcSpy = vi.fn<() => Promise<{ data: unknown; error: unknown }>>(async () => {
        throw new Error("DB role permission error");
      });

      vi.doMock("@/lib/redis", () => ({
        default: {
          ...fakeRedis,
          pipeline: vi.fn(() => {
            const p: Record<string, any> = {
              set: vi.fn((k: string, v: string) => {
                fakeRedis.strings.set(k, v);
                return p;
              }),
              del: vi.fn(() => p),
              exec: vi.fn(async () => []),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { rpc: rpcSpy, from: vi.fn() },
      }));

      const { recordUserClickProgress } = await import(
        "@/lib/monetization/recordUserClickProgress"
      );

      await expect(
        recordUserClickProgress({ email: "restore@paayh.com", count: 1, mode: "immediate" })
      ).rejects.toThrow(/DB role permission error/);
      expect(fakeRedis.hashes.get("buffer:{user_click_progress}")?.get("restore@paayh.com")).toBe(
        "3"
      );

      // Now simulate claimedPending=0 while an in-flight batch left live_clicks at 200 > DB 196
      fakeRedis.strings.set("user:live_clicks:v2:inflight@paayh.com", "200");
      rpcSpy.mockImplementationOnce(async () => ({
        data: {
          success: true,
          prev_clicks: 195,
          new_click_count: 196,
          prev_monetized: false,
          is_now_monetized: false,
          has_cancelled: false,
          is_exempt: false,
          prev_atw_tier: "ATW1",
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
          was_reset: false,
        },
        error: null,
      }));
      await recordUserClickProgress({ email: "inflight@paayh.com", count: 1, mode: "immediate" });
      expect(fakeRedis.strings.get("user:live_clicks:v2:inflight@paayh.com")).toBe("200");
    });

    it("loads read-only users row when live_clicks is warm but user:profile is evicted (preserves cancelled & exempt flags)", async () => {
      const pipeOps: Array<[string, ...unknown[]]> = [];
      const rpcSpy = vi.fn();

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async (k: string) =>
            k === "user:live_clicks:v2:evicted-optout@paayh.com" ? "600" : null
          ),
          pipeline: vi.fn(() => {
            const p: Record<string, any> = {
              hincrby: vi.fn((...args: unknown[]) => {
                pipeOps.push(["hincrby", ...args]);
                return p;
              }),
              incrby: vi.fn((...args: unknown[]) => {
                pipeOps.push(["incrby", ...args]);
                return p;
              }),
              del: vi.fn((...args: unknown[]) => {
                pipeOps.push(["del", ...args]);
                return p;
              }),
              exec: vi.fn(async () => pipeOps.map(() => [null, 1])),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcSpy,
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: "u-optout",
                monetization_clicks: 600,
                monetized: "false",
                has_cancelled_monetization: true,
                atw_tier: "ATW1",
                attention_worth_score: 0.1,
                is_affiliate: false,
                is_career: false,
                last_active_at: new Date().toISOString(),
              },
              error: null,
            })),
          })),
        },
      }));

      const { recordUserClickProgress } = await import(
        "@/lib/monetization/recordUserClickProgress"
      );
      const res = await recordUserClickProgress({
        email: "evicted-optout@paayh.com",
        mode: "buffered",
      });

      expect(res.isMonetized).toBe(false);
      expect(res.hasCancelled).toBe(true);
      expect(pipeOps.some(([cmd]) => cmd === "incrby")).toBe(false);
      expect(rpcSpy).not.toHaveBeenCalled();
    });

    it("escalates cold-miss user inactive >= 30 days to immediate RPC instead of returning stale clicks", async () => {
      const rpcSpy = vi.fn(async () => ({
        data: {
          success: true,
          prev_clicks: 480,
          new_click_count: 1,
          prev_monetized: false,
          is_now_monetized: false,
          has_cancelled: false,
          is_exempt: false,
          prev_atw_tier: "ATW1",
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
          was_reset: true,
        },
        error: null,
      }));

      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          get: vi.fn(async () => null),
          hget: vi.fn(async () => null),
          pipeline: vi.fn(() => {
            const p: Record<string, any> = {
              set: vi.fn(() => p),
              del: vi.fn(() => p),
              exec: vi.fn(async () => []),
            };
            return p;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcSpy,
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: "u-stale",
                monetization_clicks: 480,
                monetized: "false",
                has_cancelled_monetization: false,
                atw_tier: "ATW1",
                attention_worth_score: 0.1,
                is_affiliate: false,
                is_career: false,
                last_active_at: new Date(Date.now() - 45 * 86_400_000).toISOString(),
              },
              error: null,
            })),
          })),
        },
      }));

      const { recordUserClickProgress } = await import(
        "@/lib/monetization/recordUserClickProgress"
      );
      const res = await recordUserClickProgress({ email: "stale30d@paayh.com", mode: "buffered" });

      expect(rpcSpy).toHaveBeenCalledTimes(1);
      expect(res.wasReset).toBe(true);
      expect(res.clicksCount).toBe(1);
    });

    it("propagates offline coalescer DB error instead of silently swallowing (Rec #6 fail-closed)", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
        isRedisDegradedOrCooldown: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({ data: null, error: { message: "rpc down" } })),
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            insert: vi.fn(async () => ({ error: { message: "insert failed" } })),
          })),
        },
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));

      const { recordCoalescedAdSeen } = await import("@/lib/impressions/coalescer");
      await expect(
        recordCoalescedAdSeen("ad-offline-fail", "u@paayh.com", {
          userCap: 1,
          isPlatformPost: false,
          dbImpressionCount: 0,
        })
      ).rejects.toMatchObject({ message: "insert failed" });
    });

    it("clears buffer:{user_click_progress} in cancel, resume, activityTracker, and admin reset flows", () => {
      for (const relPath of [
        "app/api/monetize/cancel/route.ts",
        "app/api/monetize/resume/route.ts",
        "lib/utils/activityTracker.ts",
        "lib/admin/adminUserRoleActions.ts",
      ]) {
        const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
        const clearsUnsharded = src.includes('hdel("buffer:{user_click_progress}"');
        const clearsShardedAndLegacy =
          src.includes("getBufferRoutedAndLegacyKeys(REDIS_KEY_USER_CLICK_PROGRESS") &&
          src.includes(".hdel(");
        expect(clearsUnsharded || clearsShardedAndLegacy).toBe(true);
      }
    });
  });
});
