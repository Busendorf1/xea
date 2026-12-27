import { describe, it, expect, vi, beforeEach } from "vitest";
import { bufferAdImpression, bufferAdClick, flushImpressionBuffersToDB, getPendingImpressionDeltas } from "../impressionBuffer";
import redisConnection from "../redis";
import supabaseAdmin from "../utils/dbAdmin";

// Mock dependencies
vi.mock("../redis", () => ({
  default: {
    status: "ready",
    hincrby: vi.fn().mockResolvedValue(1),
    hmget: vi.fn().mockResolvedValue([]),
    hdel: vi.fn().mockResolvedValue(1),
    del: vi.fn().mockResolvedValue(1),
    eval: vi.fn(),
  },
  isRedisReady: vi.fn().mockReturnValue(true),
}));

vi.mock("../utils/dbAdmin", () => ({
  default: {
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    from: vi.fn().mockReturnValue({
      update: vi.fn().mockReturnValue({
        eq: vi.fn().mockResolvedValue({ data: null, error: null }),
      }),
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          maybeSingle: vi.fn().mockResolvedValue({ data: { impression_count: 5 }, error: null }),
        }),
      }),
    }),
  },
}));

describe("Impression Buffer Engine", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("bufferAdImpression", () => {
    it("should write impression to Redis hash when Redis is ready", async () => {
      await bufferAdImpression("ad-123");
      expect(redisConnection.hincrby).toHaveBeenCalledWith("buffer:{ad_impressions}", "ad-123", 1);
    });

    it("should fall back to Supabase DB RPC when Redis throws an error", async () => {
      (redisConnection.hincrby as any).mockRejectedValueOnce(new Error("Redis offline"));

      await bufferAdImpression("ad-456");

      expect(supabaseAdmin.rpc).toHaveBeenCalledWith("increment_ad_impressions_bulk", { p_ad_id: "ad-456", p_count: 1 });
    });
  });

  describe("getPendingImpressionDeltas", () => {
    it("should return pending deltas from Redis when ready", async () => {
      (redisConnection.hmget as any).mockResolvedValueOnce(["12", "7"]);
      const deltas = await getPendingImpressionDeltas(["ad-1", "ad-2"]);
      expect(redisConnection.hmget).toHaveBeenCalledWith("buffer:{ad_impressions}", "ad-1", "ad-2");
      expect(deltas["ad-1"]).toBe(12);
      expect(deltas["ad-2"]).toBe(7);
    });
  });

  describe("bufferAdClick", () => {
    it("should write phone click to Redis hash key buffer:{clicks_phone}", async () => {
      await bufferAdClick("ad-789", "phone");
      expect(redisConnection.hincrby).toHaveBeenCalledWith("buffer:{clicks_phone}", "ad-789", 1);
    });

    it("should write website click to Redis hash key buffer:{clicks_website}", async () => {
      await bufferAdClick("ad-789", "website");
      expect(redisConnection.hincrby).toHaveBeenCalledWith("buffer:{clicks_website}", "ad-789", 1);
    });
  });

  describe("flushImpressionBuffersToDB", () => {
    it("should execute Lua script and flush impression batches to PostgreSQL RPC", async () => {
      // Mock Lua return for impressions: ["ad-101", "5"]
      (redisConnection.eval as any).mockImplementation((script: string, numKeys: number, key: string) => {
        if (key === "buffer:{ad_impressions}") {
          return Promise.resolve(["ad-101", "5"]);
        }
        return Promise.resolve([]);
      });
      (supabaseAdmin.rpc as any).mockImplementation((fn: string) => {
        if (fn === "increment_ad_impressions_batch") {
          return Promise.resolve({
            data: [{ ad_id: "ad-101", new_impression_count: 5, target_impressions: 100, is_exhausted: false }],
            error: null,
          });
        }
        return Promise.resolve({ data: null, error: null });
      });

      const result = await flushImpressionBuffersToDB();

      expect(result.flushedImpressions).toBe(5);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith("increment_ad_impressions_batch", {
        p_ad_ids: ["ad-101"],
        p_deltas: [5],
      });
      expect((redisConnection as any).hdel).toHaveBeenCalledWith(
        expect.stringMatching(/^buffer:\{ad_impressions\}:processing:/),
        "ad-101"
      );
    });

    it("should fall back to increment_ad_impressions_bulk when batch RPC is unavailable", async () => {
      (redisConnection.eval as any).mockImplementation((script: string, numKeys: number, key: string) => {
        if (key === "buffer:{ad_impressions}") {
          return Promise.resolve(["ad-202", "3"]);
        }
        return Promise.resolve([]);
      });
      (supabaseAdmin.rpc as any).mockImplementation((fn: string) => {
        if (fn === "increment_ad_impressions_batch") {
          return Promise.resolve({ data: null, error: { message: "function does not exist" } });
        }
        return Promise.resolve({ data: { completed: false }, error: null });
      });

      const result = await flushImpressionBuffersToDB();

      expect(result.flushedImpressions).toBe(3);
      expect(supabaseAdmin.rpc).toHaveBeenCalledWith("increment_ad_impressions_bulk", {
        p_ad_id: "ad-202",
        p_count: 3,
      });
      expect((redisConnection as any).hdel).toHaveBeenCalledWith(
        expect.stringMatching(/^buffer:\{ad_impressions\}:processing:/),
        "ad-202"
      );
    });
  });

  describe("Platform Post Detection & Zero-Budget Guard", () => {
    it("should correctly identify platform posts without budget", () => {
      const isPlatformPost = (ad: any) => Boolean(
        ad.is_admin_post ||
        !ad.cost_per_impression ||
        Number(ad.cost_per_impression) <= 0 ||
        !ad.impressions ||
        Number(ad.impressions) <= 0
      );

      // Unpaid platform post
      expect(isPlatformPost({ is_admin_post: true, cost_per_impression: 0, impressions: 0 })).toBe(true);

      // Post with 0 CPI
      expect(isPlatformPost({ cost_per_impression: 0, impressions: 500 })).toBe(true);

      // Post with 0 impressions budget
      expect(isPlatformPost({ cost_per_impression: 25, impressions: 0 })).toBe(true);

      // Normal monetized ad with budget
      expect(isPlatformPost({ is_admin_post: false, cost_per_impression: 25, impressions: 500 })).toBe(false);
    });
  });
});
