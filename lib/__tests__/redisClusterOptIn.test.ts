import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface GlobalRedisSlot {
  redisRaw: unknown;
  redisSafe: unknown;
  redisQuotaExceededUntil: number | undefined;
}

const globalSlot = global as unknown as GlobalRedisSlot;

const ENV_KEYS = [
  "REDIS_URL",
  "REDIS_HOST",
  "REDIS_PORT",
  "REDIS_PASSWORD",
  "REDIS_TLS",
  "REDIS_CLUSTER_URLS",
  "REDIS_CLUSTER_MODE",
  "REDIS_TLS_REJECT_UNAUTHORIZED",
  "RENDER",
] as const;

describe("opt-in Redis Cluster support in lib/redis", () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    globalSlot.redisRaw = undefined;
    globalSlot.redisSafe = undefined;
    globalSlot.redisQuotaExceededUntil = undefined;
    vi.resetModules();
    vi.doUnmock("ioredis");
    vi.doUnmock("@/lib/redis");
  });

  afterEach(() => {
    vi.doUnmock("ioredis");
    vi.doUnmock("@/lib/redis");
    for (const key of ENV_KEYS) {
      const val = savedEnv[key];
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    globalSlot.redisRaw = undefined;
    globalSlot.redisSafe = undefined;
    globalSlot.redisQuotaExceededUntil = undefined;
  });

  it("parseRedisClusterNodes stays disabled when cluster env vars are unset or explicitly false", async () => {
    const { parseRedisClusterNodes } = await import("@/lib/redis");

    expect(parseRedisClusterNodes({})).toEqual({ nodes: [], useTls: false });
    expect(
      parseRedisClusterNodes({ REDIS_URL: "rediss://:secret@upstash.example.com:6379" })
    ).toEqual({ nodes: [], useTls: false });
    expect(
      parseRedisClusterNodes({
        REDIS_CLUSTER_URLS: "redis://node1:6379,redis://node2:6379",
        REDIS_CLUSTER_MODE: "false",
      })
    ).toEqual({ nodes: [], useTls: false });
    expect(
      parseRedisClusterNodes({
        REDIS_CLUSTER_URLS: "   , http://bad-scheme:6379, foo:notaport, :6379, bad:99999 ",
      })
    ).toEqual({ nodes: [], useTls: false });
  });

  it("parseRedisClusterNodes parses URLs, host:port, IPv6, deduplicates nodes, and decodes credentials", async () => {
    const { parseRedisClusterNodes } = await import("@/lib/redis");

    const parsed = parseRedisClusterNodes({
      REDIS_CLUSTER_URLS:
        " rediss://appuser:p%40ss%2F1@node1.internal:6379 , node2.internal:6380 , node1.internal:6379 , [::1]:6381 , node3.internal ",
    });

    expect(parsed).toEqual({
      nodes: [
        { host: "node1.internal", port: 6379 },
        { host: "node2.internal", port: 6380 },
        { host: "::1", port: 6381 },
        { host: "node3.internal", port: 6379 },
      ],
      username: "appuser",
      password: "p@ss/1",
      useTls: true,
    });

    expect(
      parseRedisClusterNodes({
        REDIS_CLUSTER_MODE: "true",
        REDIS_URL: "rediss://:clust%2Fpass@clust.cache.example.com:6380",
      })
    ).toEqual({
      nodes: [{ host: "clust.cache.example.com", port: 6380 }],
      username: undefined,
      password: "clust/pass",
      useTls: true,
    });

    expect(
      parseRedisClusterNodes({
        REDIS_CLUSTER_MODE: "1",
        REDIS_HOST: "10.0.0.5",
        REDIS_PORT: "6382",
        REDIS_PASSWORD: "secret",
        REDIS_TLS: "true",
      })
    ).toEqual({
      nodes: [{ host: "10.0.0.5", port: 6382 }],
      username: undefined,
      password: "secret",
      useTls: true,
    });
  });

  it("uses standalone Redis client when cluster env vars are absent", async () => {
    process.env.REDIS_URL = "rediss://:secret@standalone.example.com:6379";

    const standaloneCalls: unknown[] = [];
    const clusterCalls: unknown[] = [];

    class FakeCluster extends EventEmitter {
      status = "wait";
      constructor(nodes: unknown, opts: unknown) {
        super();
        clusterCalls.push({ nodes, opts });
      }
      connect = vi.fn(async () => {});
    }

    class FakeRedis extends EventEmitter {
      static Cluster = FakeCluster;
      status = "wait";
      constructor(url: string, opts: unknown) {
        super();
        standaloneCalls.push({ url, opts });
      }
      connect = vi.fn(async () => {});
    }

    vi.doMock("ioredis", () => ({ default: FakeRedis }));

    const { isRedisClusterConfigured } = await import("@/lib/redis");
    expect(isRedisClusterConfigured()).toBe(false);
    expect(standaloneCalls).toHaveLength(1);
    expect(clusterCalls).toHaveLength(0);
  });

  it("instantiates Redis.Cluster, keeps nodes() synchronous, inspects all masters, and scans/deduplicates across shards", async () => {
    process.env.REDIS_CLUSTER_URLS =
      "rediss://svc:my%2Fpw@node-a.internal:6379,rediss://svc:my%2Fpw@node-b.internal:6379";
    process.env.REDIS_URL = "redis://legacy-non-tls.internal:6379";

    const standaloneCalls: unknown[] = [];
    const clusterCalls: Array<{
      nodes: Array<{ host: string; port: number }>;
      opts: Record<string, unknown>;
    }> = [];

    const master1 = {
      config: vi.fn(async () => ["maxmemory-policy", "volatile-lru"]),
      scan: vi
        .fn()
        .mockResolvedValueOnce(["1", ["feed:a", "feed:shared"]])
        .mockResolvedValueOnce(["0", ["feed:b"]]),
    };
    const master2 = {
      config: vi.fn(async () => ["maxmemory-policy", "noeviction"]),
      scan: vi.fn().mockResolvedValueOnce(["0", ["feed:shared", "feed:c", "feed:d"]]),
    };

    const clusterInstances: FakeCluster[] = [];
    class FakeCluster extends EventEmitter {
      status = "wait";
      nodes = vi.fn((role?: string) => (role === "master" ? [master1, master2] : []));
      connect = vi.fn(async () => {
        this.status = "ready";
        this.emit("ready");
      });
      constructor(nodes: Array<{ host: string; port: number }>, opts: Record<string, unknown>) {
        super();
        clusterCalls.push({ nodes, opts });
        clusterInstances.push(this);
      }
    }

    class FakeRedis extends EventEmitter {
      static Cluster = FakeCluster;
      status = "wait";
      constructor(url: string) {
        super();
        standaloneCalls.push(url);
      }
      connect = vi.fn(async () => {});
    }

    vi.doMock("ioredis", () => ({ default: FakeRedis }));

    const {
      isRedisClusterConfigured,
      ensureRedisConnected,
      redisConnection,
      scanKeys,
      enforceRedisMemoryPolicy,
    } = await import("@/lib/redis");

    expect(isRedisClusterConfigured()).toBe(true);
    expect(standaloneCalls).toHaveLength(0);
    expect(clusterCalls).toHaveLength(1);
    expect(clusterCalls[0].nodes).toEqual([
      { host: "node-a.internal", port: 6379 },
      { host: "node-b.internal", port: 6379 },
    ]);
    expect(clusterCalls[0].opts.enableOfflineQueue).toBe(false);
    expect(clusterCalls[0].opts.scaleReads).toBe("master");
    expect((clusterCalls[0].opts.redisOptions as Record<string, unknown>).username).toBe("svc");
    expect((clusterCalls[0].opts.redisOptions as Record<string, unknown>).password).toBe("my/pw");
    expect((clusterCalls[0].opts.redisOptions as Record<string, unknown>).tls).toEqual({
      rejectUnauthorized: true,
    });

    expect(await ensureRedisConnected(200)).toBe(true);
    expect((redisConnection as unknown as { nodes: (role: string) => unknown[] }).nodes("master")).toHaveLength(2);

    // Explicitly verify per-master memory policy check (in addition to ready listener)
    master1.config.mockClear();
    master2.config.mockClear();
    await enforceRedisMemoryPolicy(clusterInstances[0] as unknown as never);
    expect(master1.config).toHaveBeenCalledWith("GET", "maxmemory-policy");
    expect(master2.config).toHaveBeenCalledWith("GET", "maxmemory-policy");

    // Multi-master SCAN deduplicates overlapping keys and respects maxKeys across shards
    const allKeys = await scanKeys("feed:*", 10);
    expect(allKeys).toEqual(["feed:a", "feed:shared", "feed:b", "feed:c", "feed:d"]);
    expect(master1.scan).toHaveBeenCalledTimes(2);
    expect(master2.scan).toHaveBeenCalledTimes(1);

    master1.scan.mockReset().mockResolvedValueOnce(["0", ["feed:1", "feed:2"]]);
    master2.scan.mockReset().mockResolvedValueOnce(["0", ["feed:3", "feed:4"]]);
    const cappedKeys = await scanKeys("feed:*", 3);
    expect(cappedKeys).toEqual(["feed:1", "feed:2", "feed:3"]);
  });

  it("uses Redis.Cluster without TLS when REDIS_CLUSTER_URLS uses redis:// even if legacy REDIS_URL uses rediss://", async () => {
    process.env.REDIS_CLUSTER_URLS = "redis://node-a.internal:6379,redis://node-b.internal:6379";
    process.env.REDIS_URL = "rediss://:legacy@upstash.example.com:6379";

    const clusterOptsSeen: Array<Record<string, unknown>> = [];
    class FakeCluster extends EventEmitter {
      status = "wait";
      connect = vi.fn(async () => {});
      constructor(_nodes: unknown, opts: Record<string, unknown>) {
        super();
        clusterOptsSeen.push(opts);
      }
    }
    class FakeRedis extends EventEmitter {
      static Cluster = FakeCluster;
      status = "wait";
      connect = vi.fn(async () => {});
    }

    vi.doMock("ioredis", () => ({ default: FakeRedis }));
    await import("@/lib/redis");

    expect(clusterOptsSeen).toHaveLength(1);
    expect((clusterOptsSeen[0].redisOptions as Record<string, unknown>).tls).toBeUndefined();
  });

  it("continues scanning healthy master shards if one master shard fails SCAN", async () => {
    process.env.REDIS_CLUSTER_URLS = "redis://node-a.internal:6379,redis://node-b.internal:6379";

    const badMaster = {
      scan: vi.fn().mockRejectedValueOnce(new Error("READONLY")),
    };
    const goodMaster = {
      scan: vi.fn().mockResolvedValueOnce(["0", ["ok:1", "ok:2"]]),
    };

    class FakeCluster extends EventEmitter {
      status = "ready";
      nodes = vi.fn((role?: string) => (role === "master" ? [badMaster, goodMaster] : []));
      connect = vi.fn(async () => {});
    }
    class FakeRedis extends EventEmitter {
      static Cluster = FakeCluster;
      status = "wait";
      connect = vi.fn(async () => {});
    }

    vi.doMock("ioredis", () => ({ default: FakeRedis }));

    const { scanKeys } = await import("@/lib/redis");
    const keys = await scanKeys("ok:*", 10);
    expect(keys).toEqual(["ok:1", "ok:2"]);
    expect(badMaster.scan).toHaveBeenCalledTimes(1);
    expect(goodMaster.scan).toHaveBeenCalledTimes(1);
  });

  it("does not call root cluster.config() when Cluster#nodes('master') returns empty", async () => {
    process.env.REDIS_CLUSTER_URLS = "redis://node-a.internal:6379";

    const clusterInstances: FakeCluster[] = [];
    class FakeCluster extends EventEmitter {
      status = "ready";
      isCluster = true;
      config = vi.fn(async () => ["maxmemory-policy", "volatile-lru"]);
      nodes = vi.fn(() => []);
      connect = vi.fn(async () => {});
      constructor() {
        super();
        clusterInstances.push(this);
      }
    }
    class FakeRedis extends EventEmitter {
      static Cluster = FakeCluster;
      status = "wait";
      connect = vi.fn(async () => {});
    }

    vi.doMock("ioredis", () => ({ default: FakeRedis }));
    const { enforceRedisMemoryPolicy } = await import("@/lib/redis");
    await enforceRedisMemoryPolicy(clusterInstances[0] as unknown as never);
    expect(clusterInstances[0].config).not.toHaveBeenCalled();
  });

  it("groups cross-shard pipeline DELs by Cluster slot allocation group in scanDeletePattern and deleteRedisKeysClusterSafe, with single-key fallback on pipeline rejection", async () => {
    process.env.REDIS_CLUSTER_URLS = "redis://node-a.internal:6379,redis://node-b.internal:6379";

    const { deleteRedisKeysClusterSafe, getRedisClusterSlot, groupRedisKeysByClusterShard } =
      await import("@/lib/redis/clusterKeys");

    // Pick 3 concrete keys where k1 & k2 share group 1 and k3 lives in group 2
    const k1 = "feed:{grpA}:1";
    const k2 = "feed:{grpB}:2";
    const k3 = "feed:{grpC}:3";
    const slot1 = getRedisClusterSlot(k1);
    const slot2 = getRedisClusterSlot(k2);
    const slot3 = getRedisClusterSlot(k3);
    expect(new Set([slot1, slot2, slot3]).size).toBe(3);

    const groupsBySlot = new Array<number | undefined>(16384);
    groupsBySlot[slot1] = 1;
    groupsBySlot[slot2] = 1;
    groupsBySlot[slot3] = 2;

    const deletedStore = new Set<string>([k1, k2, k3]);
    const pipelineBatches: string[][] = [];

    class FakeCluster extends EventEmitter {
      status = "ready";
      isCluster = true;
      _groupsBySlot = groupsBySlot;
      nodes = vi.fn((role?: string) =>
        role === "master"
          ? [
              { scan: vi.fn().mockResolvedValueOnce(["0", [k1, k2]]) },
              { scan: vi.fn().mockResolvedValueOnce(["0", [k3]]) },
            ]
          : []
      );
      connect = vi.fn(async () => {});
      del = vi.fn(async (key: string) => (deletedStore.delete(key) ? 1 : 0));
      pipeline = vi.fn(() => {
        const queued: string[] = [];
        return {
          del: (key: string) => {
            queued.push(key);
          },
          exec: async () => {
            // Mirror real ioredis Pipeline.js generateMultiWithNodes enforcement
            const groups = new Set(queued.map((k) => groupsBySlot[getRedisClusterSlot(k)]));
            if (groups.size > 1) {
              throw new Error(
                "All keys in the pipeline should belong to the same slots allocation group"
              );
            }
            pipelineBatches.push([...queued]);
            return queued.map((k) => [null, deletedStore.delete(k) ? 1 : 0]);
          },
        };
      });
    }
    class FakeRedis extends EventEmitter {
      static Cluster = FakeCluster;
      status = "wait";
      connect = vi.fn(async () => {});
    }

    vi.doMock("ioredis", () => ({ default: FakeRedis }));

    const { scanDeletePattern } = await import("@/lib/redis");
    const deletedCount = await scanDeletePattern("feed:*");
    expect(deletedCount).toBe(3);
    expect(deletedStore.size).toBe(0);
    // Exact 2 shard pipelines: [k1, k2] on group 1 and [k3] on group 2
    expect(pipelineBatches).toEqual([[k1, k2], [k3]]);

    // Verify groupRedisKeysByClusterShard keeps standalone keys in a single batch
    expect(groupRedisKeysByClusterShard({ pipeline: vi.fn() }, [k1, k2, k3])).toEqual([
      [k1, k2, k3],
    ]);

    // Verify deleteRedisKeysClusterSafe falls back to single-key DEL when pipeline.exec rejects (e.g. mid-reshard)
    const fallbackDeleted: string[] = [];
    const reshardingClient = {
      isCluster: true,
      _groupsBySlot: groupsBySlot,
      del: vi.fn(async (key: string) => {
        fallbackDeleted.push(key);
        return 1;
      }),
      pipeline: vi.fn(() => {
        const queued: string[] = [];
        return {
          del: (k: string) => {
            queued.push(k);
          },
          exec: async () => {
            if (queued.includes(k1)) {
              throw new Error(
                "All keys in the pipeline should belong to the same slots allocation group"
              );
            }
            return queued.map(() => [null, 1]);
          },
        };
      }),
    };
    await deleteRedisKeysClusterSafe(reshardingClient, [k1, k2, k3]);
    expect(fallbackDeleted).toEqual([k1, k2]);
    expect(reshardingClient.del).toHaveBeenCalledTimes(2);
  });
});
