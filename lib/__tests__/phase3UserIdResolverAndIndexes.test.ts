import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import ts from "typescript";

const mockRedisGet = vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => null);
const mockRedisSet = vi.fn<(...args: unknown[]) => Promise<string>>(async () => "OK");
const mockRedisDel = vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1);
let mockRedisReady = true;

vi.mock("../redis", () => ({
  default: {
    get: (...args: unknown[]) => mockRedisGet(...args),
    set: (...args: unknown[]) => mockRedisSet(...args),
    del: (...args: unknown[]) => mockRedisDel(...args),
  },
  isRedisReady: () => mockRedisReady,
}));

type QueryResult = { data: unknown; error: unknown };
const mockDbCalls: Array<{
  client: "primary" | "replica";
  table: string;
  select?: string;
  filters: Array<{ op: string; col: string; val?: unknown; opArg?: string }>;
  limit?: number;
  order?: { col: string; ascending: boolean };
}> = [];

let mockDbHandler: (call: (typeof mockDbCalls)[number]) => Promise<QueryResult> = async () => ({
  data: [],
  error: null,
});

function createMockSupabase(client: "primary" | "replica" = "primary") {
  return {
    from(table: string) {
      const callRecord: (typeof mockDbCalls)[number] = { client, table, filters: [] };
      const builder = {
        select(cols: string) {
          callRecord.select = cols;
          return builder;
        },
        not(col: string, opArg: string, val: unknown) {
          callRecord.filters.push({ op: "not", col, opArg, val });
          return builder;
        },
        neq(col: string, val: unknown) {
          callRecord.filters.push({ op: "neq", col, val });
          return builder;
        },
        eq(col: string, val: unknown) {
          callRecord.filters.push({ op: "eq", col, val });
          return builder;
        },
        in(col: string, val: unknown) {
          callRecord.filters.push({ op: "in", col, val });
          return builder;
        },
        order(col: string, opts: { ascending: boolean }) {
          callRecord.order = { col, ascending: opts.ascending };
          return builder;
        },
        limit(count: number) {
          callRecord.limit = count;
          mockDbCalls.push(callRecord);
          return mockDbHandler(callRecord);
        },
        then<TResult1 = QueryResult, TResult2 = never>(
          onfulfilled?: ((value: QueryResult) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
        ) {
          mockDbCalls.push(callRecord);
          return mockDbHandler(callRecord).then(onfulfilled, onrejected);
        },
      };
      return builder;
    },
  };
}

const mockPrimarySupabase = createMockSupabase("primary");
const mockReplicaSupabase = createMockSupabase("replica");
let mockUseSeparateReplica = false;

vi.mock("../utils/dbAdmin", () => ({
  default: mockPrimarySupabase,
  supabaseAdmin: mockPrimarySupabase,
  get supabaseReadOnly() {
    return mockUseSeparateReplica ? mockReplicaSupabase : mockPrimarySupabase;
  },
}));

const UUID_1 = "11111111-2222-3333-4444-555555555555";
const UUID_2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const UUID_3 = "99999999-8888-7777-6666-555555555555";

function makeUuidFromIndex(i: number): string {
  const hex = i.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

function loadEdgeUserIdResolver(stubs: {
  upstashPipeline: (cmds: Array<Array<string | number>>, timeoutMs?: number) => Promise<Array<{ result?: unknown; error?: string }> | null>;
  delEdgeRedisKeys: (keys: string[]) => Promise<void>;
}) {
  const filePath = path.join(process.cwd(), "supabase/functions/_shared/userIdResolver.ts");
  const source = fs.readFileSync(filePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      esModuleInterop: true,
    },
    reportDiagnostics: true,
  });

  const diagErrors = (transpiled.diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error
  );
  expect(diagErrors).toHaveLength(0);

  const modExports: Record<string, unknown> = {};
  const customRequire = (specifier: string) => {
    if (specifier === "./rateLimit.ts") {
      return {
        upstashPipeline: stubs.upstashPipeline,
        delEdgeRedisKeys: stubs.delEdgeRedisKeys,
      };
    }
    throw new Error(`Unexpected Edge import: ${specifier}`);
  };

  const fn = new Function("require", "exports", transpiled.outputText);
  fn(customRequire, modExports);

  return modExports as {
    USER_ID_REDIS_KEY_PREFIX: string;
    MAX_EDGE_L1_USER_ID_ENTRIES: number;
    EDGE_L1_USER_ID_TTL_MS: number;
    EDGE_L1_USER_ID_NEG_TTL_MS: number;
    EDGE_REDIS_USER_ID_TTL_SEC: number;
    getUserIdRedisKeyEdge: (email: string) => string;
    resolveUserIdByEmailEdge: (
      supabase: ReturnType<typeof createMockSupabase>,
      email: string,
      options?: { skipCache?: boolean }
    ) => Promise<string | null>;
    primeUserIdCacheEdge: (email: string, userId: string) => void;
    evictUserIdCacheEdge: (email: string) => Promise<void>;
    clearUserIdL1CacheEdge: () => void;
  };
}

describe("Phase 3.1 — Web userIdResolver", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mockRedisReady = true;
    mockUseSeparateReplica = false;
    mockDbCalls.length = 0;
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
    mockRedisDel.mockResolvedValue(1);
    mockDbHandler = async () => ({ data: [], error: null });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns null immediately for invalid/empty emails without hitting Redis or DB", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    expect(await mod.resolveUserIdByEmail("")).toBeNull();
    expect(await mod.resolveUserIdByEmail("   ")).toBeNull();
    expect(await mod.resolveUserIdByEmail("service_role")).toBeNull();
    expect(await mod.resolveUserIdByEmail("bad email@example.com")).toBeNull();
    expect(await mod.resolveUserIdByEmail(`${"a".repeat(310)}@example.com`)).toBeNull();
    expect(mockRedisGet).not.toHaveBeenCalled();
    expect(mockDbCalls).toHaveLength(0);
  });

  it("serves L1 hit with 0 Redis/DB calls and warms L1 on Redis L2 hit with 0 DB calls", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    mockRedisGet.mockResolvedValueOnce(UUID_1.toUpperCase());

    const first = await mod.resolveUserIdByEmail("  Alice@Example.COM ");
    expect(first).toBe(UUID_1);
    expect(mockRedisGet).toHaveBeenCalledTimes(1);
    expect(mockRedisGet).toHaveBeenCalledWith("auth:user_id:alice@example.com");
    expect(mockDbCalls).toHaveLength(0);

    // Second lookup must hit L1 (0 extra Redis or DB calls).
    const second = await mod.resolveUserIdByEmail("alice@example.com");
    expect(second).toBe(UUID_1);
    expect(mockRedisGet).toHaveBeenCalledTimes(1);
    expect(mockDbCalls).toHaveLength(0);
  });

  it("deduplicates concurrent misses via single-flight and enforces partial index predicate", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    let resolveDb!: (res: QueryResult) => void;
    mockDbHandler = () =>
      new Promise<QueryResult>((resolve) => {
        resolveDb = resolve;
      });

    const p1 = mod.resolveUserIdByEmail("single@example.com");
    const p2 = mod.resolveUserIdByEmail("SINGLE@example.com");
    const p3 = mod.resolveUserIdByEmail(" single@example.com ");

    // Allow Redis GET microtask to resolve and trigger DB query.
    await new Promise((r) => setTimeout(r, 15));
    expect(mockRedisGet).toHaveBeenCalledTimes(1);
    expect(mockDbCalls).toHaveLength(1);
    expect(mockDbCalls[0].table).toBe("users");
    expect(mockDbCalls[0].select).toBe("id");
    expect(mockDbCalls[0].filters).toEqual([
      { op: "not", col: "email", opArg: "is", val: null },
      { op: "neq", col: "email", val: "" },
      { op: "eq", col: "email", val: "single@example.com" },
    ]);
    expect(mockDbCalls[0].limit).toBe(1);

    resolveDb({ data: [{ id: UUID_2 }], error: null });
    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual([UUID_2, UUID_2, UUID_2]);
    expect(mockRedisSet).toHaveBeenCalledWith(
      "auth:user_id:single@example.com",
      UUID_2,
      "EX",
      86_400
    );
  });

  it("validates UUID strictly on DB, Redis L2, and primeUserIdCache", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    // Malformed value in Redis L2 is ignored and falls through to DB.
    mockRedisGet.mockResolvedValueOnce("not-a-uuid");
    mockDbHandler = async () => ({ data: [{ id: "bad-id-123" }], error: null });
    expect(await mod.resolveUserIdByEmail("bad@example.com")).toBeNull();
    expect(mockRedisSet).not.toHaveBeenCalled();

    // Malformed DB result is NOT negative-cached, so retry succeeds.
    mockDbHandler = async () => ({ data: [{ id: UUID_1 }], error: null });
    expect(await mod.resolveUserIdByEmail("bad@example.com")).toBe(UUID_1);

    // Malformed prime is ignored.
    mod.primeUserIdCache("invalid-prime@example.com", "12345");
    expect(mockRedisSet).toHaveBeenCalledTimes(1); // Only the valid DB lookup above
  });

  it("never poisons L1 or Redis L2 on transient DB error or thrown exception", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    mockDbHandler = async () => ({ data: null, error: { message: "Replica timeout" } });
    expect(await mod.resolveUserIdByEmail("flaky@example.com")).toBeNull();
    expect(mockRedisSet).not.toHaveBeenCalled();

    mockDbHandler = async () => {
      throw new Error("Socket reset");
    };
    expect(await mod.resolveUserIdByEmail("flaky@example.com")).toBeNull();
    expect(mockRedisSet).not.toHaveBeenCalled();

    // Subsequent call retries DB instead of reading a poisoned negative cache.
    mockDbHandler = async () => ({ data: [{ id: UUID_3 }], error: null });
    expect(await mod.resolveUserIdByEmail("flaky@example.com")).toBe(UUID_3);
    expect(mockDbCalls).toHaveLength(3);
    expect(mockRedisSet).toHaveBeenCalledWith(
      "auth:user_id:flaky@example.com",
      UUID_3,
      "EX",
      86_400
    );
  });

  it("negative-caches confirmed zero rows in L1 for 30s without writing Redis L2", async () => {
    vi.useFakeTimers();
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    mockDbHandler = async () => ({ data: [], error: null });
    expect(await mod.resolveUserIdByEmail("missing@example.com")).toBeNull();
    expect(mockDbCalls).toHaveLength(1);
    expect(mockRedisSet).not.toHaveBeenCalled();

    // Within 30s: L1 negative hit avoids Redis & DB.
    expect(await mod.resolveUserIdByEmail("missing@example.com")).toBeNull();
    expect(mockDbCalls).toHaveLength(1);
    expect(mockRedisGet).toHaveBeenCalledTimes(1);

    // After 30s: negative entry expires and retries DB.
    vi.advanceTimersByTime(30_001);
    mockDbHandler = async () => ({ data: [{ id: UUID_1 }], error: null });
    expect(await mod.resolveUserIdByEmail("missing@example.com")).toBe(UUID_1);
    expect(mockDbCalls).toHaveLength(2);
  });

  it("supports primeUserIdCache, evictUserIdCache, skipCache, and prevents stale in-flight overwrites", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    let resolveStale!: (res: QueryResult) => void;
    mockDbHandler = () =>
      new Promise<QueryResult>((resolve) => {
        resolveStale = resolve;
      });

    const staleFlight = mod.resolveUserIdByEmail("race@example.com");
    await new Promise((r) => setTimeout(r, 15));
    expect(mockDbCalls).toHaveLength(1);

    // Prime while stale lookup is in-flight.
    mod.primeUserIdCache("RACE@example.com", UUID_2);
    expect(mockRedisSet).toHaveBeenCalledWith(
      "auth:user_id:race@example.com",
      UUID_2,
      "EX",
      86_400
    );

    // Stale lookup finishes later with UUID_1 — must NOT overwrite primed UUID_2!
    resolveStale({ data: [{ id: UUID_1 }], error: null });
    await staleFlight;

    expect(await mod.resolveUserIdByEmail("race@example.com")).toBe(UUID_2);

    // evictUserIdCache clears L1 and deletes Redis L2 key.
    await mod.evictUserIdCache("race@example.com");
    expect(mockRedisDel).toHaveBeenCalledWith("auth:user_id:race@example.com");

    mockDbHandler = async () => ({ data: [{ id: UUID_3 }], error: null });
    expect(await mod.resolveUserIdByEmail("race@example.com")).toBe(UUID_3);
    expect(mockDbCalls).toHaveLength(2);

    // skipCache bypasses L1/L2 and queries DB directly.
    mockDbHandler = async () => ({ data: [{ id: UUID_1 }], error: null });
    expect(await mod.resolveUserIdByEmail("race@example.com", { skipCache: true })).toBe(UUID_1);
    expect(mockDbCalls).toHaveLength(3);
  });

  it("batches resolveUserIdsByEmails using single-key Redis GETs and bounded .in() chunks without poisoning errors", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    // Seed L1 hit
    mod.primeUserIdCache("l1@example.com", UUID_1);
    mockRedisSet.mockClear();

    // Seed Redis L2 hit
    mockRedisGet.mockImplementation(async (key: unknown) => {
      if (key === "auth:user_id:l2@example.com") return UUID_2;
      return null;
    });

    // Generate 205 DB misses so 2 chunks (200 + 5) run; fail chunk 2 transiently.
    const dbMissEmails = Array.from({ length: 205 }, (_, i) => `user${i}@example.com`);
    mockDbHandler = async (call) => {
      const inFilter = call.filters.find((f) => f.op === "in");
      const batch = (inFilter?.val as string[]) ?? [];
      if (batch.includes("user204@example.com")) {
        return { data: null, error: { message: "transient chunk failure" } };
      }
      // Omit user0 to verify confirmed-missing L1 negative caching
      const rows = batch
        .filter((e) => e !== "user0@example.com")
        .map((email) => {
          const idx = Number(email.replace("user", "").replace("@example.com", ""));
          return { id: makeUuidFromIndex(idx + 1), email };
        });
      return { data: rows, error: null };
    };

    const map = await mod.resolveUserIdsByEmails([
      "L1@example.com",
      "l1@example.com", // duplicate
      "l2@example.com",
      "not-an-email",
      "",
      ...dbMissEmails,
    ]);

    expect(map.get("l1@example.com")).toBe(UUID_1);
    expect(map.get("l2@example.com")).toBe(UUID_2);
    expect(map.has("user0@example.com")).toBe(false);
    expect(map.get("user1@example.com")).toBe(makeUuidFromIndex(2));
    expect(map.get("user199@example.com")).toBe(makeUuidFromIndex(200));
    expect(map.has("user204@example.com")).toBe(false);
    expect(mockDbCalls).toHaveLength(2);
    expect(((mockDbCalls[0].filters.find((f) => f.op === "in")?.val as string[]) ?? []).length).toBe(200);
    expect(((mockDbCalls[1].filters.find((f) => f.op === "in")?.val as string[]) ?? []).length).toBe(5);

    // Confirm failed chunk was NOT negative-cached (retry queries DB for user204)
    mockDbCalls.length = 0;
    mockDbHandler = async () => ({
      data: [{ id: makeUuidFromIndex(205), email: "user204@example.com" }],
      error: null,
    });
    const retryMap = await mod.resolveUserIdsByEmails(["user0@example.com", "user204@example.com"]);
    expect(mockDbCalls).toHaveLength(1);
    const retryBatch = (mockDbCalls[0].filters.find((f) => f.op === "in")?.val as string[]) ?? [];
    expect(retryBatch).toEqual(["user204@example.com"]);
    expect(retryMap.get("user204@example.com")).toBe(makeUuidFromIndex(205));
    expect(retryMap.has("user0@example.com")).toBe(false);
  });

  it("evicts oldest entries via bounded FIFO at MAX_L1_USER_ID_ENTRIES (10,000)", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    // Disable Redis so only L1 serves hits.
    mockRedisReady = false;
    for (let i = 0; i < mod.MAX_L1_USER_ID_ENTRIES + 1; i++) {
      mod.primeUserIdCache(`fifo${i}@example.com`, makeUuidFromIndex(i + 1));
    }

    // Entry 1 should still be in L1 (0 DB calls).
    expect(await mod.resolveUserIdByEmail("fifo1@example.com")).toBe(makeUuidFromIndex(2));
    expect(mockDbCalls).toHaveLength(0);

    // Oldest entry 0 must have been evicted by FIFO (triggers DB lookup).
    mockDbHandler = async () => ({ data: [{ id: makeUuidFromIndex(1) }], error: null });
    expect(await mod.resolveUserIdByEmail("fifo0@example.com")).toBe(makeUuidFromIndex(1));
    expect(mockDbCalls).toHaveLength(1);
  });

  it("does not negative-cache non-array DB responses or malformed UUID rows in batch lookup", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();

    // Non-array data with null error must not negative-cache single lookup.
    mockDbHandler = async () => ({ data: null, error: null });
    expect(await mod.resolveUserIdByEmail("nonarray@example.com")).toBeNull();

    // Retry must hit DB again (not L1 negative cache).
    mockDbHandler = async () => ({ data: [{ id: UUID_1 }], error: null });
    expect(await mod.resolveUserIdByEmail("nonarray@example.com")).toBe(UUID_1);
    expect(mockDbCalls).toHaveLength(2);

    // Batch non-array response must not negative-cache chunk.
    mockDbCalls.length = 0;
    mockDbHandler = async () => ({ data: null, error: null });
    const emptyBatch = await mod.resolveUserIdsByEmails(["b1@example.com"]);
    expect(emptyBatch.size).toBe(0);

    // Batch row with malformed UUID must NOT be negative-cached either.
    mockDbHandler = async () => ({
      data: [{ id: "not-a-uuid", email: "b1@example.com" }],
      error: null,
    });
    const malformedBatch = await mod.resolveUserIdsByEmails(["b1@example.com"]);
    expect(malformedBatch.size).toBe(0);

    mockDbHandler = async () => ({
      data: [{ id: UUID_2, email: "b1@example.com" }],
      error: null,
    });
    const retryBatch = await mod.resolveUserIdsByEmails(["b1@example.com"]);
    expect(retryBatch.get("b1@example.com")).toBe(UUID_2);
    expect(mockDbCalls).toHaveLength(3);
  });

  it("falls back from replica to primary on error, skips negative cache on replica miss, and routes skipCache to primary without writing cache", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();
    mockUseSeparateReplica = true;

    // 1. Replica error falls back once to primary and caches valid result.
    mockDbHandler = async (call) => {
      if (call.client === "replica") return { data: null, error: { message: "replica down" } };
      return { data: [{ id: UUID_1 }], error: null };
    };
    expect(await mod.resolveUserIdByEmail("fallback@example.com")).toBe(UUID_1);
    expect(mockDbCalls.map((c) => c.client)).toEqual(["replica", "primary"]);

    // 2. Replica empty [] does NOT negative-cache (protects brand-new signups on lag).
    mockDbCalls.length = 0;
    mockDbHandler = async () => ({ data: [], error: null });
    expect(await mod.resolveUserIdByEmail("lag@example.com")).toBeNull();
    expect(mockDbCalls.map((c) => c.client)).toEqual(["replica"]);

    mockDbHandler = async () => ({ data: [{ id: UUID_2 }], error: null });
    expect(await mod.resolveUserIdByEmail("lag@example.com")).toBe(UUID_2);
    expect(mockDbCalls).toHaveLength(2);

    // 3. skipCache queries primary directly and does NOT overwrite primed/evicted cache.
    mockDbCalls.length = 0;
    mockRedisSet.mockClear();
    let resolveSkip!: (res: QueryResult) => void;
    mockDbHandler = () =>
      new Promise<QueryResult>((resolve) => {
        resolveSkip = resolve;
      });
    const skipFlight = mod.resolveUserIdByEmail("skip@example.com", { skipCache: true });
    await new Promise((r) => setTimeout(r, 15));
    expect(mockDbCalls.map((c) => c.client)).toEqual(["primary"]);

    mod.primeUserIdCache("skip@example.com", UUID_3);
    mockRedisSet.mockClear();
    resolveSkip({ data: [{ id: UUID_1 }], error: null });
    expect(await skipFlight).toBe(UUID_1);
    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(await mod.resolveUserIdByEmail("skip@example.com")).toBe(UUID_3);
  });

  it("coalesces resolveUserIdsByEmails with resolveUserIdByEmail and blocks stale prime/evict overwrites while handling Redis offline", async () => {
    const mod = await import("../auth/userIdResolver");
    mod.clearUserIdL1Cache();
    mockRedisReady = false;

    let resolveChunk!: (res: QueryResult) => void;
    mockDbHandler = () =>
      new Promise<QueryResult>((resolve) => {
        resolveChunk = resolve;
      });

    const batchPromise = mod.resolveUserIdsByEmails([
      "coalesce@example.com",
      "primed-mid@example.com",
      "evicted-mid@example.com",
    ]);
    await new Promise((r) => setTimeout(r, 15));

    // Concurrent single lookup for coalesce@example.com shares the in-flight batch chunk!
    const singlePromise = mod.resolveUserIdByEmail("coalesce@example.com");
    expect(mockDbCalls).toHaveLength(1);

    // Prime & evict the other two emails mid-chunk.
    mod.primeUserIdCache("primed-mid@example.com", UUID_2);
    await mod.evictUserIdCache("evicted-mid@example.com");

    resolveChunk({
      data: [
        { id: UUID_1, email: "coalesce@example.com" },
        { id: UUID_3, email: "primed-mid@example.com" },
        { id: UUID_3, email: "evicted-mid@example.com" },
      ],
      error: null,
    });

    const [batchMap, singleVal] = await Promise.all([batchPromise, singlePromise]);
    expect(singleVal).toBe(UUID_1);
    expect(batchMap.get("coalesce@example.com")).toBe(UUID_1);

    // primed-mid must retain UUID_2 (batch chunk did NOT overwrite it with UUID_3).
    expect(await mod.resolveUserIdByEmail("primed-mid@example.com")).toBe(UUID_2);
    expect(mockDbCalls).toHaveLength(1);

    // evicted-mid must NOT have been resurrected into L1 by the stale chunk.
    mockDbHandler = async () => ({ data: [{ id: UUID_1 }], error: null });
    expect(await mod.resolveUserIdByEmail("evicted-mid@example.com")).toBe(UUID_1);
    expect(mockDbCalls).toHaveLength(2);

    // Synchronous throw in redisConnection.set must never break primeUserIdCache.
    mockRedisReady = true;
    mockRedisSet.mockImplementationOnce(() => {
      throw new Error("sync redis failure");
    });
    expect(() => mod.primeUserIdCache("sync@example.com", UUID_1)).not.toThrow();
  });
});

describe("Phase 3.1 — Edge userIdResolver", () => {
  const mockUpstashPipeline = vi.fn<
    (cmds: Array<Array<string | number>>, timeoutMs?: number) => Promise<Array<{ result?: unknown; error?: string }> | null>
  >(async () => [{ result: null }]);
  const mockDelEdgeRedisKeys = vi.fn<(keys: string[]) => Promise<void>>(async () => {});

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mockDbCalls.length = 0;
    mockUpstashPipeline.mockResolvedValue([{ result: null }]);
    mockDelEdgeRedisKeys.mockResolvedValue(undefined);
    mockDbHandler = async () => ({ data: [], error: null });
  });

  it("transpiles cleanly under strict: true and shares exact auth:user_id:<email> key with Web", () => {
    const edge = loadEdgeUserIdResolver({
      upstashPipeline: mockUpstashPipeline,
      delEdgeRedisKeys: mockDelEdgeRedisKeys,
    });
    expect(edge.USER_ID_REDIS_KEY_PREFIX).toBe("auth:user_id:");
    expect(edge.getUserIdRedisKeyEdge("  Alice@Example.COM ")).toBe("auth:user_id:alice@example.com");
    expect(edge.EDGE_REDIS_USER_ID_TTL_SEC).toBe(86_400);
    expect(edge.MAX_EDGE_L1_USER_ID_ENTRIES).toBe(5000);
  });

  it("supports L2 hit -> warms L1, single-flight dedup, error fail-safe, prime, and evict", async () => {
    const edge = loadEdgeUserIdResolver({
      upstashPipeline: mockUpstashPipeline,
      delEdgeRedisKeys: mockDelEdgeRedisKeys,
    });
    const supabase = createMockSupabase();

    // L2 hit
    mockUpstashPipeline.mockResolvedValueOnce([{ result: UUID_1 }]);
    expect(await edge.resolveUserIdByEmailEdge(supabase, "Bob@Example.com")).toBe(UUID_1);
    expect(mockUpstashPipeline).toHaveBeenCalledWith([["GET", "auth:user_id:bob@example.com"]], 1200);
    expect(mockDbCalls).toHaveLength(0);

    // L1 hit
    expect(await edge.resolveUserIdByEmailEdge(supabase, "bob@example.com")).toBe(UUID_1);
    expect(mockUpstashPipeline).toHaveBeenCalledTimes(1);

    // Transient DB error never poisons L1/L2
    mockUpstashPipeline.mockResolvedValue([{ result: null }]);
    mockDbHandler = async () => ({ data: null, error: { message: "DB unavailable" } });
    expect(await edge.resolveUserIdByEmailEdge(supabase, "err@example.com")).toBeNull();
    expect(mockUpstashPipeline).toHaveBeenCalledTimes(2); // Only GET, no SET

    // Retry succeeds and sets 24h TTL
    let resolveDb!: (res: QueryResult) => void;
    mockDbHandler = () =>
      new Promise<QueryResult>((resolve) => {
        resolveDb = resolve;
      });
    const f1 = edge.resolveUserIdByEmailEdge(supabase, "err@example.com");
    const f2 = edge.resolveUserIdByEmailEdge(supabase, "ERR@example.com");
    await new Promise((r) => setTimeout(r, 15));
    expect(mockDbCalls).toHaveLength(2); // 1 failed + 1 coalesced
    resolveDb({ data: [{ id: UUID_2 }], error: null });
    expect(await Promise.all([f1, f2])).toEqual([UUID_2, UUID_2]);
    expect(mockUpstashPipeline).toHaveBeenCalledWith(
      [["SET", "auth:user_id:err@example.com", UUID_2, "EX", 86_400]],
      1200
    );

    // Prime & evict
    edge.primeUserIdCacheEdge("prime@example.com", UUID_3);
    expect(await edge.resolveUserIdByEmailEdge(supabase, "prime@example.com")).toBe(UUID_3);
    await edge.evictUserIdCacheEdge("prime@example.com");
    expect(mockDelEdgeRedisKeys).toHaveBeenCalledWith(["auth:user_id:prime@example.com"]);
  });

  it("enforces bounded FIFO eviction at MAX_EDGE_L1_USER_ID_ENTRIES (5,000)", async () => {
    const edge = loadEdgeUserIdResolver({
      upstashPipeline: mockUpstashPipeline,
      delEdgeRedisKeys: mockDelEdgeRedisKeys,
    });
    const supabase = createMockSupabase();

    for (let i = 0; i < edge.MAX_EDGE_L1_USER_ID_ENTRIES + 1; i++) {
      edge.primeUserIdCacheEdge(`efifo${i}@example.com`, makeUuidFromIndex(i + 1));
    }
    mockUpstashPipeline.mockClear();

    // Entry 1 still in L1 (0 Redis/DB calls)
    expect(await edge.resolveUserIdByEmailEdge(supabase, "efifo1@example.com")).toBe(
      makeUuidFromIndex(2)
    );
    expect(mockUpstashPipeline).not.toHaveBeenCalled();

    // Oldest entry 0 was evicted -> probes L2/DB
    mockUpstashPipeline.mockResolvedValueOnce([{ result: null }]);
    mockDbHandler = async () => ({ data: [{ id: makeUuidFromIndex(1) }], error: null });
    expect(await edge.resolveUserIdByEmailEdge(supabase, "efifo0@example.com")).toBe(
      makeUuidFromIndex(1)
    );
    expect(mockDbCalls).toHaveLength(1);
  });

  it("guards Edge against non-array data, malformed emails, and stale prime/evict/skipCache races", async () => {
    const edge = loadEdgeUserIdResolver({
      upstashPipeline: mockUpstashPipeline,
      delEdgeRedisKeys: mockDelEdgeRedisKeys,
    });
    const supabase = createMockSupabase();

    // Invalid whitespace / oversized email short-circuit
    expect(await edge.resolveUserIdByEmailEdge(supabase, "bad email@example.com")).toBeNull();
    expect(await edge.resolveUserIdByEmailEdge(supabase, `${"a".repeat(310)}@example.com`)).toBeNull();
    expect(mockUpstashPipeline).not.toHaveBeenCalled();

    // Non-array data with null error does not negative-cache
    mockDbHandler = async () => ({ data: null, error: null });
    expect(await edge.resolveUserIdByEmailEdge(supabase, "enonarray@example.com")).toBeNull();
    mockDbHandler = async () => ({ data: [{ id: UUID_1 }], error: null });
    expect(await edge.resolveUserIdByEmailEdge(supabase, "enonarray@example.com")).toBe(UUID_1);
    expect(mockDbCalls).toHaveLength(2);

    // Concurrent prime prevents stale in-flight overwrite; skipCache never writes cache
    let resolveStale!: (res: QueryResult) => void;
    mockDbHandler = () =>
      new Promise<QueryResult>((resolve) => {
        resolveStale = resolve;
      });
    const staleFlight = edge.resolveUserIdByEmailEdge(supabase, "erace@example.com");
    await new Promise((r) => setTimeout(r, 15));
    edge.primeUserIdCacheEdge("erace@example.com", UUID_2);
    mockUpstashPipeline.mockClear();
    resolveStale({ data: [{ id: UUID_1 }], error: null });
    await staleFlight;
    expect(mockUpstashPipeline).not.toHaveBeenCalled();
    expect(await edge.resolveUserIdByEmailEdge(supabase, "erace@example.com")).toBe(UUID_2);

    mockDbHandler = async () => ({ data: [{ id: UUID_3 }], error: null });
    expect(
      await edge.resolveUserIdByEmailEdge(supabase, "erace@example.com", { skipCache: true })
    ).toBe(UUID_3);
    expect(mockUpstashPipeline).not.toHaveBeenCalled();
    expect(await edge.resolveUserIdByEmailEdge(supabase, "erace@example.com")).toBe(UUID_2);
  });
});

describe("Phase 3.1 — Concurrent user_id query indexes migration", () => {
  const migrationPath = path.join(
    process.cwd(),
    "supabase/migrations/20261225010000_phase3_user_id_query_indexes.sql"
  );

  it("contains zero BEGIN/COMMIT/DO $$ blocks and declares all 8 verified concurrent indexes", () => {
    const rawSql = fs.readFileSync(migrationPath, "utf8");
    const stripped = rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

    expect(stripped).not.toMatch(/\bBEGIN\s*;/i);
    expect(stripped).not.toMatch(/\bCOMMIT\s*;/i);
    expect(stripped).not.toMatch(/\bDO\s*\$\$/i);
    expect(stripped).not.toMatch(/\bILIKE\b/i);
    expect(stripped).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(stripped).not.toMatch(/\bSET\s+NOT\s+NULL\b/i);
    expect(stripped).not.toMatch(/\bFOREIGN\s+KEY\b/i);

    const expectedIndexes = [
      {
        name: "idx_ad_impressions_user_id_ad_id",
        target: "public.ad_impressions (user_id, ad_id)",
      },
      {
        name: "idx_ad_impressions_user_id_last_viewed_desc",
        target: "public.ad_impressions (user_id, last_viewed_at DESC)",
      },
      {
        name: "idx_payments_user_id_created_id_desc",
        target: "public.payments (user_id, created_at DESC, id DESC)",
      },
      {
        name: "idx_notifications_user_id_created_id_desc",
        target: "public.notifications (user_id, created_at DESC, id DESC)",
      },
      {
        name: "idx_ad_bookmarks_user_id_created",
        target: "public.ad_bookmarks (user_id, created_at DESC)",
      },
      {
        name: "idx_ad_cta_clicks_user_id_last",
        target: "public.ad_cta_clicks (user_id, last_clicked_at DESC)",
      },
      {
        name: "idx_ad_8h_windows_user_id_ad_channel",
        target: "public.ad_8h_engagement_windows (user_id, ad_id, channel)",
      },
      {
        name: "idx_addsactive_user_id_created",
        target: "public.addsactive (user_id, created_at DESC)",
      },
    ];

    const createMatches = stripped.match(/CREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+/gi) ?? [];
    expect(createMatches).toHaveLength(8);

    const normalizedSql = stripped.replace(/\s+/g, " ");
    for (const idx of expectedIndexes) {
      const expectedClause = `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${idx.name} ON ${idx.target}`;
      expect(normalizedSql).toContain(expectedClause);
    }

    // Header documents Supabase SQL Editor single-statement / psql execution requirement.
    expect(rawSql).toMatch(/1 statement per Run/i);
    expect(rawSql).toMatch(/psql -f/i);
  });
});
