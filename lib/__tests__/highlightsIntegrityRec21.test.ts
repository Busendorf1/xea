import fs from "fs";
import path from "path";
import ts from "typescript";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const repoRoot = process.cwd();
const mobileRoot = "C:\\Users\\USER\\Desktop\\xea-mobile";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

function loadEdgeModule(
  relPath: string,
  options: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {}
): Record<string, unknown> {
  const fullPath = path.join(repoRoot, relPath);
  const src = fs.readFileSync(fullPath, "utf8");
  const transpiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  }).outputText;

  const customRequire = (spec: string) => {
    if (options.moduleExports && spec in options.moduleExports) {
      return options.moduleExports[spec];
    }
    if (spec === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (spec === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts");
    }
    if (spec === "../_shared/replayGuardDb.ts") {
      return {
        dbCheckReplayGuardKeys: async () => ({ ok: false }),
        dbAcquireReplayGuard: async () => ({ ok: false, unavailable: true }),
        dbReleaseReplayGuard: async () => true,
        dbSetReplayGuardKey: async () => false,
        dbAcquireNamedLock: async () => ({ ok: false, unavailable: true }),
        dbReleaseNamedLock: async () => false,
      };
    }
    throw new Error(`Unexpected Edge import "${spec}" in ${relPath}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    UPSTASH_REDIS_REST_URL: "https://redis.example.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "test-redis-token",
    EARN_TOKEN_SECRET: "test-rec21-dedicated-secret-32-chars!!",
    ADMIN_EMAIL: "admin@paayh.com",
    ...(options.env || {}),
  };

  const denoStub = {
    env: {
      get: (k: string) => envMap[k],
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

function makeInMemoryRedis() {
  const strings = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const commands: Array<Array<string | number>> = [];

  const evalLuaCap = (
    dailyKey: string,
    lifetimeKey: string,
    field: string,
    dailyCap: number,
    lifetimeCap: number
  ): [number, string, number, number] => {
    const dHash = hashes.get(dailyKey) || new Map<string, string>();
    const lHash = hashes.get(lifetimeKey) || new Map<string, string>();
    const daily = Number(dHash.get(field) || "0");
    const lifetime = Number(lHash.get(field) || "0");
    if (daily >= dailyCap) return [0, "daily_cap", daily, lifetime];
    if (lifetime >= lifetimeCap) return [0, "lifetime_cap", daily, lifetime];
    const nextDaily = daily + 1;
    const nextLifetime = lifetime + 1;
    dHash.set(field, String(nextDaily));
    lHash.set(field, String(nextLifetime));
    hashes.set(dailyKey, dHash);
    hashes.set(lifetimeKey, lHash);
    return [1, "ok", nextDaily, nextLifetime];
  };

  const connection = {
    status: "ready",
    get: vi.fn(async (k: string) => {
      commands.push(["GET", k]);
      return strings.get(k) ?? null;
    }),
    set: vi.fn(async (k: string, v: string, ...args: Array<string | number>) => {
      commands.push(["SET", k, v, ...args]);
      if (args.includes("NX") && strings.has(k)) return null;
      strings.set(k, String(v));
      return "OK";
    }),
    del: vi.fn(async (...keys: string[]) => {
      commands.push(["DEL", ...keys]);
      let n = 0;
      for (const k of keys) {
        if (strings.delete(k)) n++;
        if (hashes.delete(k)) n++;
      }
      return n;
    }),
    incr: vi.fn(async (k: string) => {
      commands.push(["INCR", k]);
      const next = (Number(strings.get(k)) || 0) + 1;
      strings.set(k, String(next));
      return next;
    }),
    hget: vi.fn(async (k: string, f: string) => {
      return hashes.get(k)?.get(f) ?? null;
    }),
    hgetall: vi.fn(async (k: string) => {
      const m = hashes.get(k);
      if (!m) return {};
      return Object.fromEntries(m.entries());
    }),
    hincrby: vi.fn(async (k: string, f: string, by: number) => {
      let m = hashes.get(k);
      if (!m) {
        m = new Map();
        hashes.set(k, m);
      }
      const next = (Number(m.get(f)) || 0) + by;
      m.set(f, String(next));
      return next;
    }),
    expire: vi.fn(async () => 1),
    eval: vi.fn(
      async (
        _lua: string,
        _numKeys: number,
        dailyKey: string,
        lifetimeKey: string,
        field: string,
        dailyCap: string,
        lifetimeCap: string
      ) => evalLuaCap(dailyKey, lifetimeKey, field, Number(dailyCap), Number(lifetimeCap))
    ),
  };

  const pipeline = async (cmds: Array<Array<string | number>>) => {
    commands.push(...cmds);
    return cmds.map((cmd) => {
      const op = String(cmd[0]).toUpperCase();
      if (op === "GET") return { result: strings.get(String(cmd[1])) ?? null };
      if (op === "SET") {
        strings.set(String(cmd[1]), String(cmd[2]));
        return { result: "OK" };
      }
      if (op === "DEL") {
        let count = 0;
        for (const k of cmd.slice(1)) {
          if (strings.delete(String(k))) count++;
          if (hashes.delete(String(k))) count++;
        }
        return { result: count };
      }
      if (op === "INCR") {
        const key = String(cmd[1]);
        const next = (Number(strings.get(key)) || 0) + 1;
        strings.set(key, String(next));
        return { result: next };
      }
      if (op === "EVAL") {
        return {
          result: evalLuaCap(
            String(cmd[3]),
            String(cmd[4]),
            String(cmd[5]),
            Number(cmd[6]),
            Number(cmd[7])
          ),
        };
      }
      if (op === "SMEMBERS") return { result: [] };
      return { result: null };
    });
  };

  return { strings, hashes, commands, connection, pipeline };
}

describe("Recommendation #21: Highlights integrity, caching, sharding, cron cleanup & HMAC impressions", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = {
      ...origEnv,
      NODE_ENV: "test",
      EARN_TOKEN_SECRET: "test-rec21-dedicated-secret-32-chars!!",
      AUTH0_SECRET: "test-rec21-other-auth0-secret-32-chars!!",
    };
  });

  afterEach(() => {
    process.env = origEnv;
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/utils/storageCleaner");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/impressionBuffer");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("1. Newsdisplay excludes feed highlights & passes type=sidebar", () => {
    it("filters highlight_type === 'feed' out of Newsdisplay on initial state, cache read, and fetchAll", () => {
      const src = readRepoFile("components/Newsdisplay/page.tsx");
      expect(src).toContain('normalizeHighlightType(item.highlight_type) === "feed"');
      expect(src).toContain("isSidebarHighlight(item, nowMs)");
      expect(src).toContain("&type=sidebar&limit=");
      expect(src).toContain("getHighlightsClientCacheKey(\"sidebar\", userEmail)");
      expect(src).toContain("impression_token");
      expect(src).not.toContain('"paayh_highlights_cache"');
    });

    it("useFeedHighlights uses scoped feed cache key, passes type=feed, and preserves impression_token", () => {
      const src = readRepoFile("lib/hooks/useFeedHighlights.ts");
      expect(src).toContain('getHighlightsClientCacheKey("feed", userEmail)');
      expect(src).toContain("&type=feed");
      expect(src).toContain("impression_token:");
      expect(src).not.toContain('"paayh_highlights_cache"');
    });
  });

  describe("2. Split paayh_highlights_cache keys (surface + viewer email hash)", () => {
    it("generates distinct deterministic keys per surface and viewer email, and clears scoped + legacy keys", async () => {
      const {
        getHighlightsClientCacheKey,
        clearHighlightsClientCache,
        hashHighlightViewerEmail,
        HIGHLIGHTS_CACHE_LEGACY_KEY,
      } = await import("@/lib/highlights/highlightClientCache");

      const aliceSidebar = getHighlightsClientCacheKey("sidebar", "Alice@Example.com ");
      const aliceSidebarNorm = getHighlightsClientCacheKey("sidebar", "alice@example.com");
      const aliceFeed = getHighlightsClientCacheKey("feed", "alice@example.com");
      const bobSidebar = getHighlightsClientCacheKey("sidebar", "bob@example.com");
      const anonSidebar = getHighlightsClientCacheKey("sidebar", null);

      expect(aliceSidebar).toBe(aliceSidebarNorm);
      expect(aliceSidebar).not.toBe(aliceFeed);
      expect(aliceSidebar).not.toBe(bobSidebar);
      expect(aliceSidebar).not.toBe(anonSidebar);
      expect(aliceSidebar).toMatch(/^paayh_highlights_cache:sidebar:[0-9a-f]{16}$/);
      expect(aliceFeed).toMatch(/^paayh_highlights_cache:feed:[0-9a-f]{16}$/);
      expect(aliceSidebar).not.toContain("alice@example.com");
      expect(hashHighlightViewerEmail("")).toBe("anon");

      const store = new Map<string, string>();
      const sessionStorageMock = {
        get length() {
          return store.size;
        },
        key: (idx: number) => Array.from(store.keys())[idx] ?? null,
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
        clear: () => store.clear(),
      };
      vi.stubGlobal("window", { sessionStorage: sessionStorageMock });

      store.set(HIGHLIGHTS_CACHE_LEGACY_KEY, "legacy");
      store.set(aliceSidebar, "a-side");
      store.set(aliceFeed, "a-feed");
      store.set(bobSidebar, "b-side");
      store.set("unrelated_key", "keep");

      clearHighlightsClientCache("alice@example.com");
      expect(store.has(HIGHLIGHTS_CACHE_LEGACY_KEY)).toBe(false);
      expect(store.has(aliceSidebar)).toBe(false);
      expect(store.has(aliceFeed)).toBe(false);
      expect(store.has(bobSidebar)).toBe(true);
      expect(store.has("unrelated_key")).toBe(true);

      clearHighlightsClientCache();
      expect(store.has(bobSidebar)).toBe(false);
      expect(store.has("unrelated_key")).toBe(true);
    });
  });

  describe("3. Redis highlight result cache key includes resolvedCity (Web & Edge parity)", () => {
    it("produces distinct keys for different cities in the same country/state with exact Web/Edge parity", async () => {
      const { getHighlightResultCacheKey } = await import("@/lib/highlights/highlightLifecycle");
      const edgeMod = loadEdgeModule("supabase/functions/campaigns-action/feedHighlights.ts", {
        moduleExports: {
          "../_shared/auth.ts": {},
          "../_shared/behavioralSegments.ts": {},
          "../_shared/cors.ts": { isAdminEmail: () => false, jsonResponse: () => new Response() },
          "../_shared/highlightImpressionToken.ts": {
            signHighlightImpressionTokenEdge: async () => null,
          },
          "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
          "../_shared/targeting.ts": { normalizeStringList: () => [] },
          "./feedProfiles.ts": {
            hydrateEdgePublisherProfiles: async () => ({}),
            isEdgePublisherAccountBlocked: () => false,
            sanitizeEdgePublicFeedItems: async (x: unknown) => x,
          },
        },
      });
      const getEdgeKey = edgeMod.getHighlightResultCacheKeyEdge as typeof getHighlightResultCacheKey;

      const webIkeja = getHighlightResultCacheKey("7", "Nigeria", "Lagos State", "Ikeja", ["Tech", "Fashion"]);
      const webLekki = getHighlightResultCacheKey("7", "Nigeria", "Lagos State", "Lekki", ["Fashion", "Tech"]);
      const edgeIkeja = getEdgeKey("7", "Nigeria", "Lagos State", "Ikeja", ["Tech", "Fashion"]);
      const edgeLekki = getEdgeKey("7", "Nigeria", "Lagos State", "Lekki", ["Fashion", "Tech"]);

      expect(webIkeja).toBe(edgeIkeja);
      expect(webLekki).toBe(edgeLekki);
      expect(webIkeja).not.toBe(webLekki);
      expect(webIkeja).toContain(":ikeja:");
      expect(webLekki).toContain(":lekki:");
    });
  });

  describe("4. Zero read-path writes in highlightsPool.ts & fail-closed cron cleanup", () => {
    it("highlightsPool.ts contains zero DB writes, deletes, archival imports, or storage purges", () => {
      const poolSrc = readRepoFile("app/api/highlights/highlightsPool.ts");
      expect(poolSrc).not.toContain("supabaseAdmin");
      expect(poolSrc).not.toMatch(/\.from\([^)]*\)\s*\.delete\(/);
      expect(poolSrc).not.toContain("archiveRowsToRecoveryTrash");
      expect(poolSrc).not.toContain("purgeStorageMedia");
      expect(poolSrc).not.toContain("lastExpiredHighlightCleanupMs");
    });

    it("purgeExpiredHighlightsTask refuses to delete or purge media when recovery_trash archive fails", async () => {
      const expiredRow = {
        id: "hl-exp-1",
        user_email: "owner@example.com",
        image_url: "https://cdn.example.com/news/expired.jpg",
        created_at: new Date(Date.now() - 10 * 86_400_000).toISOString(),
        expires_at: new Date(Date.now() - 86_400_000).toISOString(),
        campaign_days: 1,
      };
      const deleteSpy = vi.fn();
      const purgeSpy = vi.fn(async () => {});

      const mockAdmin = {
        rpc: vi.fn(async () => ({ error: { message: "rpc unavailable" } })),
        from: vi.fn(() => {
          const chain: Record<string, unknown> = {
            select: () => chain,
            or: () => chain,
            order: () => chain,
            limit: async () => ({ data: [expiredRow], error: null }),
            delete: () => {
              deleteSpy();
              return { in: () => ({ select: async () => ({ data: [{ id: "hl-exp-1" }], error: null }) }) };
            },
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockAdmin,
        supabaseReadOnly: mockAdmin,
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        purgeStorageMedia: purgeSpy,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateAllHighlights: vi.fn(async () => {}),
      }));

      const { purgeExpiredHighlightsTask } = await import("@/lib/cron/databaseCleanupTasks");
      await purgeExpiredHighlightsTask({
        cronBatchId: "batch-rec21",
        archiveRows: vi.fn(async () => null),
      });

      expect(deleteSpy).not.toHaveBeenCalled();
      expect(purgeSpy).not.toHaveBeenCalled();
    });
  });

  describe("5. Sharded highlight pool cap by country + highlight_type & versioned invalidation", () => {
    it("loads distinct shards per (country, type) so Nigeria status highlights never starve Ghana feed highlights", async () => {
      const redis = makeInMemoryRedis();
      const queriedShards: Array<{ country?: string; type?: string }> = [];

      const dbRows = [
        {
          id: "ng-status-1",
          country: "Nigeria",
          highlight_type: "status",
          is_paused: false,
          created_at: new Date().toISOString(),
          campaign_days: 5,
        },
        {
          id: "gh-feed-1",
          country: "Ghana",
          highlight_type: "feed",
          is_paused: false,
          created_at: new Date().toISOString(),
          campaign_days: 5,
        },
        {
          id: "global-feed-1",
          country: null,
          highlight_type: "feed",
          is_paused: false,
          created_at: new Date().toISOString(),
          campaign_days: 5,
        },
      ];

      const mockDb = {
        from: vi.fn(() => {
          let filterCountry: string | undefined;
          let filterType: string | undefined;
          const chain: Record<string, unknown> = {
            select: () => chain,
            gte: () => chain,
            in: (col: string, vals: string[]) => {
              if (col === "country" && Array.isArray(vals) && vals.length > 0) {
                filterCountry = String(vals[0] || "").toLowerCase();
              }
              return chain;
            },
            ilike: (col: string, val: string) => {
              if (col === "country") filterCountry = val.toLowerCase();
              return chain;
            },
            eq: (col: string, val: string) => {
              if (col === "highlight_type") filterType = val;
              if (col === "country") filterCountry = val.toLowerCase();
              return chain;
            },
            or: (expr: string) => {
              if (expr.includes("country.is.null")) filterCountry = "__global__";
              if (expr.includes("highlight_type.eq.status")) filterType = "status";
              return chain;
            },
            order: () => chain,
            limit: async () => {
              queriedShards.push({ country: filterCountry, type: filterType });
              const rows = dbRows.filter((r) => {
                const cOk =
                  filterCountry === "__global__"
                    ? !r.country
                    : r.country?.toLowerCase() === filterCountry;
                const tOk =
                  filterType === "feed"
                    ? r.highlight_type === "feed"
                    : r.highlight_type === "status";
                return cOk && tOk;
              });
              return { data: rows, error: null };
            },
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: redis.connection,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));

      const { loadActiveHighlightsPoolWithStatus } = await import("@/app/api/highlights/highlightsPool");
      const { invalidateAllHighlights } = await import("@/lib/utils/cache/highlightsCache");

      const ghanaRes = await loadActiveHighlightsPoolWithStatus({
        country: "Ghana",
        highlightType: "feed",
      });
      expect(ghanaRes.failed).toBe(false);
      expect(ghanaRes.rows.map((r) => r.id).sort()).toEqual(["gh-feed-1", "global-feed-1"]);
      expect(redis.strings.has("highlights:active_pool:v4:0:ghana:feed")).toBe(true);
      expect(redis.strings.has("highlights:active_pool:v4:0:__global__:feed")).toBe(true);

      await invalidateAllHighlights();
      expect(redis.strings.get("highlights:v4:ver")).toBe("1");
      expect(queriedShards).toEqual(
        expect.arrayContaining([
          { country: "ghana", type: "feed" },
          { country: "__global__", type: "feed" },
        ])
      );
    });
  });

  describe("6. HMAC token + Redis-cached existence/owner + daily/lifetime caps (Web & Edge)", () => {
    it("signs and verifies CNSA 2.0 HMAC-SHA-384 highlight tokens and rejects tampering, wrong user, wrong id, expiry, and missing prod secret", async () => {
      const {
        signHighlightImpressionToken,
        verifyHighlightImpressionToken,
      } = await import("@/lib/highlights/highlightImpressionToken");

      const tok = signHighlightImpressionToken("hl-123", "Viewer@Example.com", 600);
      expect(tok).toMatch(/^hlimp:v1\.\d+\.[0-9a-f]{96}$/);
      expect(verifyHighlightImpressionToken(tok, "hl-123", "viewer@example.com").valid).toBe(true);

      // Wrong highlightId / viewer / tampered sig / expired / missing
      expect(verifyHighlightImpressionToken(tok, "hl-999", "viewer@example.com").valid).toBe(false);
      expect(verifyHighlightImpressionToken(tok, "hl-123", "attacker@example.com").valid).toBe(false);
      expect(verifyHighlightImpressionToken(`${tok!.slice(0, -1)}${tok!.endsWith("0") ? "1" : "0"}`, "hl-123", "viewer@example.com").valid).toBe(false);
      expect(verifyHighlightImpressionToken("", "hl-123", "viewer@example.com")).toEqual({
        valid: false,
        reason: "missing",
      });

      const expiredTok = signHighlightImpressionToken("hl-123", "viewer@example.com", 1);
      const origNow = Date.now;
      Date.now = () => origNow() + 10_000;
      try {
        expect(verifyHighlightImpressionToken(expiredTok, "hl-123", "viewer@example.com")).toEqual({
          valid: false,
          reason: "expired",
        });
      } finally {
        Date.now = origNow;
      }

      // Production missing secret must NOT fall back to hardcoded default
      vi.resetModules();
      vi.spyOn(console, "error").mockImplementation(() => {});
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete process.env.EARN_TOKEN_SECRET;
      delete process.env.AUTH0_SECRET;
      delete process.env.NEXTAUTH_SECRET;
      const prodMod = await import("@/lib/highlights/highlightImpressionToken");
      expect(prodMod.signHighlightImpressionToken("hl-123", "viewer@example.com")).toBeNull();
      expect(prodMod.verifyHighlightImpressionToken(tok, "hl-123", "viewer@example.com").valid).toBe(false);
    });

    it("Web POST /api/highlights/impression enforces HMAC (403), Redis-cached existence/owner (404/200), dedup, and daily cap (429)", async () => {
      const redis = makeInMemoryRedis();
      let dbLookups = 0;
      const buffered: Array<{ id: string; count: number }> = [];
      let currentRow: Record<string, unknown> | null = {
        id: "hl-live-1",
        user_email: "owner@example.com",
        impression_count: 10,
      };
      let currentViewer = "viewer@example.com";

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => currentViewer),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: redis.connection,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        bufferHighlightImpression: vi.fn(async (id: string, count: number) => {
          buffered.push({ id, count });
        }),
        getPendingHighlightImpressionDeltas: vi.fn(async () => ({})),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => {
                  dbLookups += 1;
                  return { data: currentRow, error: null };
                },
              }),
            }),
          }),
        },
      }));

      const { signHighlightImpressionToken } = await import("@/lib/highlights/highlightImpressionToken");
      const { POST } = await import("@/app/api/highlights/impression/route");

      const postImp = (body: Record<string, unknown>) =>
        POST(
          new NextRequest("https://paayh.com/api/highlights/impression", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          })
        );

      // Missing / wrong-user / wrong-highlight token -> 403, 0 DB lookups
      expect((await postImp({ highlightId: "hl-live-1" })).status).toBe(403);
      const otherUserTok = signHighlightImpressionToken("hl-live-1", "other@example.com")!;
      expect((await postImp({ highlightId: "hl-live-1", impression_token: otherUserTok })).status).toBe(403);
      const wrongIdTok = signHighlightImpressionToken("hl-other", "viewer@example.com")!;
      expect((await postImp({ highlightId: "hl-live-1", impression_token: wrongIdTok })).status).toBe(403);
      expect(dbLookups).toBe(0);

      // Missing highlight -> 404 and negative-cached in hl:meta:*
      currentRow = null;
      const missingTok = signHighlightImpressionToken("hl-missing", "viewer@example.com")!;
      expect((await postImp({ highlightId: "hl-missing", impression_token: missingTok })).status).toBe(404);
      expect((await postImp({ highlightId: "hl-missing", impression_token: missingTok })).status).toBe(404);
      expect(dbLookups).toBe(1);
      expect(redis.strings.get("hl:meta:hl-missing")).toBe('{"exists":false}');

      // Self-impression -> 200 isOwner:true, zero buffer writes
      currentRow = { id: "hl-live-1", user_email: "owner@example.com", impression_count: 10 };
      currentViewer = "owner@example.com";
      const ownerTok = signHighlightImpressionToken("hl-live-1", "owner@example.com")!;
      const ownerRes = await postImp({ highlightId: "hl-live-1", impression_token: ownerTok });
      expect(ownerRes.status).toBe(200);
      expect((await ownerRes.json()).isOwner).toBe(true);
      expect(buffered).toHaveLength(0);

      // Non-owner hits daily cap after 3 unique impressions (4th -> 429 DAILY_CAP_REACHED)
      currentViewer = "viewer@example.com";
      const viewerTok = signHighlightImpressionToken("hl-live-1", "viewer@example.com")!;
      for (let i = 1; i <= 3; i++) {
        // Clear 15s dedup lock to simulate later views the same day
        redis.strings.delete("lock:hl:imp:viewer@example.com:hl-live-1");
        // Advance beyond L1 dedup map by testing through distinct daily count check
        const origNow = Date.now;
        Date.now = () => origNow() + i * 20_000;
        try {
          const r = await postImp({ highlightId: "hl-live-1", impression_token: viewerTok });
          expect(r.status).toBe(200);
        } finally {
          Date.now = origNow;
        }
      }
      expect(buffered).toHaveLength(3);

      const origNow = Date.now;
      Date.now = () => origNow() + 120_000;
      try {
        redis.strings.delete("lock:hl:imp:viewer@example.com:hl-live-1");
        const cappedRes = await postImp({ highlightId: "hl-live-1", impression_token: viewerTok });
        expect(cappedRes.status).toBe(429);
        expect((await cappedRes.json()).code).toBe("DAILY_CAP_REACHED");
      } finally {
        Date.now = origNow;
      }

      // Lifetime cap check: pre-seed lifetime hash at 10 with daily at 0 -> 429 LIFETIME_CAP_REACHED
      const lifeMap = new Map<string, string>([["hl-life-1", "10"]]);
      redis.hashes.set("hl:views_lifetime:{viewer@example.com}", lifeMap);
      redis.strings.set("hl:meta:hl-life-1", JSON.stringify({ exists: true, ownerEmail: "owner@example.com", impressionCount: 5 }));
      const lifeTok = signHighlightImpressionToken("hl-life-1", "viewer@example.com")!;
      const lifeRes = await postImp({ highlightId: "hl-life-1", impression_token: lifeTok });
      expect(lifeRes.status).toBe(429);
      expect((await lifeRes.json()).code).toBe("LIFETIME_CAP_REACHED");
    });

    it("Edge record_highlight_impression enforces HMAC (403) and daily/lifetime caps (429)", async () => {
      const redis = makeInMemoryRedis();
      const makeJson = (d: unknown, s = 200) =>
        new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json" } });
      const makeErr = (error: string, s = 400, extra: Record<string, unknown> = {}) =>
        makeJson({ success: false, error, ...extra }, s);

      const tokenMod = loadEdgeModule("supabase/functions/_shared/highlightImpressionToken.ts");
      const engMod = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: vi.fn() },
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}) },
          "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set(), errorResponse: makeErr, jsonResponse: makeJson },
          "../_shared/highlightImpressionToken.ts": tokenMod,
          "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn() },
          "../_shared/rateLimit.ts": {
            checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 59, retryAfter: 0 })),
            upstashPipeline: redis.pipeline,
          },
        },
      });

      const handleImp = engMod.handleRecordHighlightImpression as (
        sb: unknown,
        email: string,
        body: Record<string, unknown>
      ) => Promise<Response>;
      const signEdge = tokenMod.signHighlightImpressionTokenEdge as (
        id: string,
        email: string
      ) => Promise<string | null>;

      const sb = {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: "hl-edge-1", user_email: "owner@example.com", impression_count: 1 },
                error: null,
              }),
            }),
          }),
        }),
        rpc: vi.fn(async () => ({ data: { impression_count: 2 }, error: null })),
      };

      expect((await handleImp(sb, "viewer@example.com", { highlightId: "hl-edge-1" })).status).toBe(403);
      const tok = await signEdge("hl-edge-1", "viewer@example.com");
      expect(tok).toMatch(/^hlimp:v1\.\d+\.[0-9a-f]{96}$/);

      for (let i = 0; i < 3; i++) {
        const origNow = Date.now;
        Date.now = () => origNow() + i * 20_000;
        try {
          expect((await handleImp(sb, "viewer@example.com", { highlightId: "hl-edge-1", impression_token: tok })).status).toBe(200);
        } finally {
          Date.now = origNow;
        }
      }
      const origNow = Date.now;
      Date.now = () => origNow() + 120_000;
      let fourth: Response;
      try {
        fourth = await handleImp(sb, "viewer@example.com", { highlightId: "hl-edge-1", impression_token: tok });
      } finally {
        Date.now = origNow;
      }
      expect(fourth.status).toBe(429);
      expect((await fourth.json()).code).toBe("DAILY_CAP_REACHED");
    });

    it("xea-mobile highlight callers preserve and forward impression_token", () => {
      if (!fs.existsSync(path.join(mobileRoot, "lib/highlightsHelper.ts"))) return;
      const helperSrc = fs.readFileSync(path.join(mobileRoot, "lib/highlightsHelper.ts"), "utf8");
      const formatterSrc = fs.readFileSync(path.join(mobileRoot, "lib/feedAdFormatter.ts"), "utf8");
      const carouselSrc = fs.readFileSync(path.join(mobileRoot, "components/feed/FeedAdMediaCarousel.tsx"), "utf8");
      const impApiSrc = fs.readFileSync(path.join(mobileRoot, "lib/api/feedCacheAndImpressions.ts"), "utf8");
      const cardSrc = fs.readFileSync(path.join(mobileRoot, "components/HighlightCard.tsx"), "utf8");
      const modalSrc = fs.readFileSync(path.join(mobileRoot, "components/feed/FeedModals.tsx"), "utf8");
      const ctrlSrc = fs.readFileSync(path.join(mobileRoot, "lib/hooks/useFeedController.ts"), "utf8");
      const feedSrc = fs.readFileSync(path.join(mobileRoot, "app/(tabs)/feed.tsx"), "utf8");
      const failoverSrc = fs.readFileSync(path.join(mobileRoot, "lib/edgeFailover.ts"), "utf8");

      expect(helperSrc).toContain("impression_token");
      expect(helperSrc).toContain("impressionToken");
      expect(formatterSrc).toContain("impression_token");
      expect(formatterSrc).toContain("impressionToken");
      expect(carouselSrc).toContain("impression_token?: string | null;");
      expect(carouselSrc).toContain("impressionToken?: string | null;");
      expect(impApiSrc).toContain("impression_token: cleanToken");
      expect(cardSrc).toContain("impression_token");
      expect(cardSrc).toContain("if (!impToken) return;");
      expect(modalSrc).toContain("selectedHighlight.impression_token");
      expect(modalSrc).toContain("if (!impToken) return;");
      expect(ctrlSrc).toContain("impression_token");
      expect(ctrlSrc).toContain("if (!impToken) return;");
      expect(feedSrc).toContain("recordHighlightImpressionApi(id, 0, token)");
      expect(failoverSrc).toContain('"INVALID_IMPRESSION_TOKEN"');
    });

    it("xea-mobile formatFeedHighlightRow and interleaveFeedItems preserve signed impression_token and handle impressionToken edge cases", async () => {
      if (!fs.existsSync(path.join(mobileRoot, "lib/currency.ts"))) return;
      const loadMobileTs = (relPath: string, mocks: Record<string, unknown> = {}) => {
        const fullPath = path.join(mobileRoot, relPath);
        const src = fs.readFileSync(fullPath, "utf8");
        const transpiled = ts.transpileModule(src, {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2020,
            esModuleInterop: true,
          },
          fileName: fullPath,
        }).outputText;
        const mod = { exports: {} as Record<string, unknown> };
        const fn = new Function("exports", "require", "module", transpiled);
        fn(
          mod.exports,
          (spec: string) => {
            if (spec in mocks) return mocks[spec];
            throw new Error(`Unexpected mobile import "${spec}" in ${relPath}`);
          },
          mod
        );
        return mod.exports;
      };

      const currencyMod = loadMobileTs("lib/currency.ts");
      const helperMod = loadMobileTs("lib/highlightsHelper.ts", {
        "./advertiserMeta": { isAccountExemptOrSpecial: () => false },
        "./currency": currencyMod,
      });
      const formatterMod = loadMobileTs("lib/feedAdFormatter.ts", {
        "../components/feed/FeedAdCard": { formatFeedTimestamp: () => "1min" },
        "./highlightsHelper": helperMod,
      });

      const formatFeedHighlightRow = formatterMod.formatFeedHighlightRow as (
        h: Record<string, unknown>,
        profiles: Record<string, unknown>
      ) => Record<string, unknown>;
      const interleaveFeedItems = formatterMod.interleaveFeedItems as (
        ads: Array<Record<string, unknown>>,
        highlights: Array<Record<string, unknown>>,
        opts?: Record<string, unknown>
      ) => Array<Record<string, unknown>>;

      const { signHighlightImpressionToken, verifyHighlightImpressionToken } = await import(
        "@/lib/highlights/highlightImpressionToken"
      );
      const signed = signHighlightImpressionToken("hl-mob-p04", "viewer@example.com");
      expect(signed).toMatch(/^hlimp:v1\.\d+\.[0-9a-f]{96}$/);

      // 1. Preserves trimmed snake_case impression_token (and takes precedence over stale impressionToken)
      const snakeRow = formatFeedHighlightRow(
        {
          id: "hl-mob-p04",
          title: "Signed Highlight",
          content: "Body",
          highlight_type: "feed",
          user_email: "owner@example.com",
          impression_token: `  ${signed}  `,
          impressionToken: "stale-camel-token",
        },
        {}
      );
      expect(snakeRow.impression_token).toBe(signed);
      expect(snakeRow.user_email).toBeNull();
      expect(verifyHighlightImpressionToken(snakeRow.impression_token, "hl-mob-p04", "viewer@example.com").valid).toBe(true);

      // 2. Falls back to trimmed camelCase impressionToken when impression_token is missing or whitespace
      const camelRow = formatFeedHighlightRow(
        {
          id: "hl-mob-camel",
          title: "Camel Token Highlight",
          highlight_type: "status",
          impression_token: "   ",
          impressionToken: `  ${signed}  `,
        },
        {}
      );
      expect(camelRow.impression_token).toBe(signed);

      // 3. Omits impression_token for missing, null, whitespace-only, or non-string inputs
      for (const badToken of [undefined, null, "", "   ", 12345]) {
        const badRow = formatFeedHighlightRow(
          {
            id: "hl-mob-bad",
            title: "No Token",
            highlight_type: "feed",
            impression_token: badToken,
            impressionToken: badToken,
          },
          {}
        );
        expect(badRow).not.toHaveProperty("impression_token");
      }

      // 4. Survives interleaveFeedItems into feed cards
      const ads = Array.from({ length: 6 }, (_, i) => ({ id: `ad-${i}` }));
      const combined = interleaveFeedItems(ads, [snakeRow], { adsSeenIn24h: 0, highlightsSeenIn24h: 0 });
      const placed = combined.find((item) => item.feedType === "highlight");
      expect(placed).toBeDefined();
      expect(placed?.impression_token).toBe(signed);
    });
  });

  describe("7. Review regressions: version preservation, partial shard failure, pagination & L1 eviction", () => {
    it("adminCampaignShared & walletPayHighlightActivations never wipe highlights:v4:ver via scanDeletePattern('highlights:*')", () => {
      const adminShared = readRepoFile("lib/admin/adminCampaignShared.ts");
      const walletPay = readRepoFile("lib/payment/walletPayHighlightActivations.ts");
      const reportsRoute = readRepoFile("app/api/admin/reports/route.ts");
      const edgeDeact = readRepoFile("supabase/functions/user-action/deactivation.ts");
      const submitRoute = readRepoFile("app/api/highlights/submit/route.ts");

      expect(adminShared).not.toContain('scanDeletePattern("highlights:*")');
      expect(adminShared).toContain("hl:meta:");
      expect(walletPay).not.toContain('scanDeletePattern("highlights:*")');
      expect(reportsRoute).toContain("invalidateAllHighlights()");
      expect(edgeDeact).toContain("invalidateHighlightsPoolCacheEdge()");
      expect(submitRoute).toContain("invalidateAllHighlights()");
    });

    it("Newsdisplay and HighlightCard skip POST /api/highlights/impression when impression_token is missing", () => {
      const newsSrc = readRepoFile("components/Newsdisplay/page.tsx");
      const cardSrc = readRepoFile("components/ui/HighlightCard.tsx");
      expect(newsSrc).toContain("if (!impToken)");
      expect(newsSrc).toContain('credentials: "same-origin"');
      expect(cardSrc).toContain("if (!impToken) return;");
    });

    it("invalidateSharedHighlightsPool clears L1 result cache in highlightsCache.ts as well as pool L1", async () => {
      const redis = makeInMemoryRedis();
      vi.doMock("@/lib/redis", () => ({
        default: redis.connection,
        isRedisReady: () => true,
      }));
      const { getCachedHighlights, setCachedHighlights } = await import(
        "@/lib/utils/cache/highlightsCache"
      );
      const { invalidateSharedHighlightsPool } = await import(
        "@/lib/utils/cache/evictionRegistry"
      );

      await setCachedHighlights(["tech"], [{ id: "hl-stale" }], "Nigeria", "Lagos", "Ikeja");
      expect(await getCachedHighlights(["tech"], "Nigeria", "Lagos", "Ikeja")).toEqual([
        { id: "hl-stale" },
      ]);

      invalidateSharedHighlightsPool();
      expect(redis.strings.get("highlights:v4:ver")).toBe("1");
      expect(await getCachedHighlights(["tech"], "Nigeria", "Lagos", "Ikeja")).toBeNull();
    });

    it("partial shard failure sets partialFailure=true while keeping healthy shard rows", async () => {
      const redis = makeInMemoryRedis();
      const mockDb = {
        from: vi.fn(() => {
          let filterCountry: string | undefined;
          let filterType: string | undefined;
          const chain: Record<string, unknown> = {
            select: () => chain,
            gte: () => chain,
            in: (col: string, vals: string[]) => {
              if (col === "country" && Array.isArray(vals) && vals.length > 0) {
                filterCountry = String(vals[0] || "").toLowerCase();
              }
              return chain;
            },
            ilike: (col: string, val: string) => {
              if (col === "country") filterCountry = val.toLowerCase();
              return chain;
            },
            eq: (col: string, val: string) => {
              if (col === "highlight_type") filterType = val;
              return chain;
            },
            or: (expr: string) => {
              if (expr.includes("country.is.null")) filterCountry = "__global__";
              if (expr.includes("highlight_type.eq.status")) filterType = "status";
              return chain;
            },
            order: () => chain,
            limit: async () => {
              if (filterCountry === "nigeria" && filterType === "feed") {
                return { data: null, error: { code: "57014", message: "timeout" } };
              }
              if (filterCountry === "__global__" && filterType === "status") {
                return {
                  data: [
                    {
                      id: "global-status-ok",
                      country: null,
                      highlight_type: "status",
                      is_paused: false,
                      created_at: new Date().toISOString(),
                      campaign_days: 3,
                    },
                  ],
                  error: null,
                };
              }
              return { data: [], error: null };
            },
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: redis.connection,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));

      const { loadActiveHighlightsPoolWithStatus } = await import("@/app/api/highlights/highlightsPool");
      const res = await loadActiveHighlightsPoolWithStatus({
        country: "Nigeria",
        highlightType: "all",
      });
      expect(res.failed).toBe(false);
      expect(res.partialFailure).toBe(true);
      expect(res.rows.map((r) => r.id)).toEqual(["global-status-ok"]);
    });

    it("matchAndFormatSharedHighlights does not let caller limit=1 truncate shared fallback pool", async () => {
      const { matchAndFormatSharedHighlights } = await import("@/app/api/highlights/highlightsMatcher");
      const nowIso = new Date().toISOString();
      const rawHighlights = Array.from({ length: 25 }, (_, i) => ({
        id: `hl-${i}`,
        title: `HL ${i}`,
        content: "Body",
        interest: "Fashion",
        country: "Ghana",
        created_at: nowIso,
        campaign_days: 5,
      }));

      const matched = matchAndFormatSharedHighlights({
        rawHighlights,
        interests: ["Tech"],
        resolvedCountry: "Nigeria",
        resolvedState: "Lagos",
        resolvedCity: "Ikeja",
        limit: 1,
      });
      expect(matched.length).toBe(20);
    });

    it("purgeExpiredHighlightsTask fallback paginates past 500 non-expired rows to purge newer expired rows", async () => {
      const now = Date.now();
      const liveRows = Array.from({ length: 500 }, (_, i) => ({
        id: `live-${i}`,
        user_email: "owner@example.com",
        created_at: new Date(now - 5 * 86_400_000).toISOString(),
        expires_at: new Date(now + 85 * 86_400_000).toISOString(),
        campaign_days: 90,
      }));
      const expiredRow = {
        id: "hl-exp-page2",
        user_email: "owner@example.com",
        image_url: "https://cdn.example.com/news/exp2.jpg",
        created_at: new Date(now - 2 * 86_400_000).toISOString(),
        expires_at: new Date(now - 3600_000).toISOString(),
        campaign_days: 1,
      };
      const allRows = [...liveRows, expiredRow];
      const deletedIds: string[] = [];
      const purgedUrls: string[] = [];

      const mockAdmin = {
        rpc: vi.fn(async () => ({ error: { message: "rpc unavailable" } })),
        from: vi.fn(() => {
          const chain: Record<string, unknown> = {
            select: () => chain,
            or: () => chain,
            order: () => chain,
            limit: async () => ({ data: [], error: null }),
            range: async (from: number, to: number) => ({
              data: allRows.slice(from, to + 1),
              error: null,
            }),
            delete: () => ({
              in: (_col: string, ids: string[]) => {
                deletedIds.push(...ids);
                return { select: async () => ({ data: ids.map((id) => ({ id })), error: null }) };
              },
            }),
          };
          return chain;
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockAdmin,
        supabaseReadOnly: mockAdmin,
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        purgeStorageMedia: vi.fn(async (urls: string[]) => {
          purgedUrls.push(...urls);
        }),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateAllHighlights: vi.fn(async () => {}),
      }));

      const { purgeExpiredHighlightsTask } = await import("@/lib/cron/databaseCleanupTasks");
      await purgeExpiredHighlightsTask({
        cronBatchId: "batch-rec21-page2",
        archiveRows: vi.fn(async () => "archive-ok"),
      });

      expect(deletedIds).toEqual(["hl-exp-page2"]);
      expect(purgedUrls).toEqual(["https://cdn.example.com/news/exp2.jpg"]);
    });
  });
});
