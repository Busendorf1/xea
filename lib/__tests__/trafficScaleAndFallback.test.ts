import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

describe("1B+ Traffic Telemetry Coalescing, Quota Circuit & Sharded Postgres Fallback", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  const makeReq = (url: string, headers: Record<string, string> = {}) =>
    new NextRequest(url, { headers });

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
  });

  it("coalesces bursts into 1 Upstash pipeline with variadic PFADD and once-per-day EXPIRE", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";

    const calls: Array<{ url: string; cmds: Array<Array<string | number>> }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const cmds = JSON.parse(String(init?.body || "[]"));
      calls.push({ url: String(url), cmds });
      return new Response(JSON.stringify(cmds.map(() => ({ result: 1 }))), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const mod = await import("@/lib/analytics/trafficTelemetry");
    mod.resetTrafficTelemetryBufferForTest();

    // 1st cold event flushes immediately (with EXPIRE once for the day)
    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", {
        headers: {
          accept: "text/html",
          "user-agent": "Mozilla/5.0 Chrome/120.0",
          "x-vercel-ip-country": "NG",
          "x-vercel-ip-city": "Lagos",
          "x-real-ip": "10.0.0.1",
        },
      })
    );
    expect(calls).toHaveLength(1);
    const firstExpireCount = calls[0].cmds.filter((c) => c[0] === "EXPIRE").length;
    expect(firstExpireCount).toBe(4);

    // Next 50 events coalesce into exactly ONE additional pipeline (no EXPIRE spam!)
    for (let i = 0; i < 50; i++) {
      const isAndroid = i % 2 === 0;
      await mod.recordEdgeTrafficNonBlocking(
        new NextRequest(
          isAndroid ? "https://paayh.com/api/feed?offset=0" : "https://paayh.com/logged-in",
          {
            headers: {
              accept: "text/html",
              "user-agent": "Mozilla/5.0 Chrome/120.0",
              ...(isAndroid ? { "x-client-platform": "android" } : {}),
              "x-vercel-ip-country": "NG",
              "x-vercel-ip-city": "Lagos",
              "x-real-ip": `10.0.1.${i}`,
            },
          }
        )
      );
    }

    expect(calls).toHaveLength(2);
    const burstCmds = calls[1].cmds;
    expect(burstCmds.filter((c) => c[0] === "EXPIRE")).toHaveLength(0);
    expect(burstCmds.find((c) => c[0] === "HINCRBY" && c[2] === "pv")?.[3]).toBe(50);
    expect(burstCmds.find((c) => c[0] === "HINCRBY" && c[2] === "android")?.[3]).toBe(25);
    expect(burstCmds.find((c) => c[0] === "HINCRBY" && c[2] === "web")?.[3]).toBe(25);
    const pfaddCmds = burstCmds.filter((c) => c[0] === "PFADD");
    expect(pfaddCmds).toHaveLength(1);
    expect(pfaddCmds[0].length).toBeGreaterThan(2); // variadic PFADD with multiple hashes

    mod.resetTrafficTelemetryBufferForTest();
  });

  it("trips quota circuit on HTTP 200 Upstash error payload and falls back to sharded Postgres RPC with 30s rate cap", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";

    const upstashCalls: string[] = [];
    const fallbackCalls: Array<{ p_daily_rows: Array<Record<string, unknown>>; p_geo_rows: Array<Record<string, unknown>> }> = [];

    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("upstash.io")) {
        upstashCalls.push(u);
        return new Response(
          JSON.stringify([{ error: "ERR max requests limit exceeded. Limit: 500000, Usage: 500001" }]),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.includes("/rest/v1/rpc/increment_traffic_fallback_batch_atomic")) {
        fallbackCalls.push(JSON.parse(String(init?.body || "{}")));
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const mod = await import("@/lib/analytics/trafficTelemetry");
    mod.resetTrafficTelemetryBufferForTest();

    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/api/feed?offset=0", {
        headers: {
          "x-client-platform": "ios",
          "x-vercel-ip-country": "NG",
          "x-vercel-ip-city": "Abuja",
        },
      })
    );

    expect(upstashCalls).toHaveLength(1);
    expect(fallbackCalls).toHaveLength(1);
    expect(fallbackCalls[0].p_daily_rows[0]).toMatchObject({
      page_views: 1,
      ios_views: 1,
      web_views: 0,
      android_views: 0,
    });
    expect(fallbackCalls[0].p_geo_rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ country_code: "NG", city: "", visits: 1 }),
        expect.objectContaining({ country_code: "NG", city: "Abuja", visits: 1 }),
      ])
    );

    // Viral spike of 120 events right after quota trips must NOT call Upstash again OR spam Postgres RPC
    for (let i = 0; i < 120; i++) {
      await mod.recordEdgeTrafficNonBlocking(
        new NextRequest("https://paayh.com/logged-in", {
          headers: { accept: "text/html", "x-vercel-ip-country": "GH" },
        })
      );
    }
    expect(upstashCalls).toHaveLength(1);
    expect(fallbackCalls).toHaveLength(1);

    // Explicit flush sends all 120 coalesced events in ONE single RPC call
    await mod.flushPendingTrafficTelemetry();
    expect(fallbackCalls).toHaveLength(2);
    expect(fallbackCalls[1].p_daily_rows[0]).toMatchObject({
      page_views: 120,
      web_views: 120,
    });

    mod.resetTrafficTelemetryBufferForTest();
  });

  it("opens fallback circuit breaker cleanly when Postgres RPC is missing (404/PGRST202)", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";

    let dbHits = 0;
    globalThis.fetch = vi.fn(async () => {
      dbHits += 1;
      return new Response(JSON.stringify({ code: "PGRST202", message: "Could not find function" }), {
        status: 404,
      });
    }) as typeof fetch;

    const mod = await import("@/lib/analytics/trafficTelemetry");
    mod.resetTrafficTelemetryBufferForTest();

    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", { headers: { accept: "text/html" } })
    );
    expect(dbHits).toBe(1);

    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", { headers: { accept: "text/html" } })
    );
    await mod.flushPendingTrafficTelemetry();
    expect(dbHits).toBe(1);

    mod.resetTrafficTelemetryBufferForTest();
  });

  it("merges sharded fallback counters additively in getAdminTrafficAnalytics without breaking denominators", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const dbMock = {
      from: (table: string) => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          gte: () => chain,
          lte: () => chain,
          lt: () => chain,
          eq: () => chain,
          neq: () => chain,
          order: () => chain,
          limit: async () => {
            if (table === "traffic_daily_totals") {
              return {
                data: [
                  {
                    day_date: today,
                    page_views: 100,
                    unique_visitors_est: 60,
                    web_views: 80,
                    ios_views: 10,
                    android_views: 10,
                  },
                ],
                error: null,
              };
            }
            return { data: [], error: null };
          },
        };
        return chain;
      },
      rpc: async (name: string) => {
        if (name === "get_traffic_geo_aggregated_atomic") {
          return {
            data: {
              countries: [{ country_code: "NG", visits: 100 }],
              cities: [{ country_code: "NG", city: "Lagos", visits: 70 }],
              totalCountryVisits: 100,
              totalCityVisits: 70,
            },
            error: null,
          };
        }
        if (name === "get_traffic_fallback_summary_atomic") {
          return {
            data: {
              source: "traffic_fallback_shards",
              daily: [
                {
                  day_date: today,
                  page_views: 50,
                  web_views: 10,
                  ios_views: 25,
                  android_views: 15,
                },
              ],
              countries: [{ country_code: "NG", visits: 50 }],
              cities: [{ country_code: "NG", city: "Lagos", visits: 30 }],
              totalCountryVisits: 50,
              totalCityVisits: 30,
            },
            error: null,
          };
        }
        return { data: null, error: { code: "PGRST202" } };
      },
    };

    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: dbMock,
      supabaseReadOnly: dbMock,
    }));

    const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
    const res = await getAdminTrafficAnalytics(7, { fresh: true });
    expect(res.fallbackActive).toBe(true);
    expect(res.fallbackPageViews).toBe(50);
    expect(res.totals.pageViews).toBe(150);
    expect(res.totals.webViews).toBe(90);
    expect(res.totals.iosViews).toBe(35);
    expect(res.totals.androidViews).toBe(25);
    expect(res.countries[0]).toMatchObject({ countryCode: "NG", visits: 150, sharePct: 100 });
    expect(res.cities[0]).toMatchObject({ countryCode: "NG", city: "Lagos", visits: 100, sharePct: 100 });
  });

  it("flushTrafficRollupsToDB skips redundant writes when Redis snapshot is unchanged (idle-burn guard)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    let pvVal = "12";
    const rpcMock = vi.fn(async () => ({ data: { success: true }, error: null }));

    vi.doMock("@/lib/redis", () => ({
      default: {
        hscan: vi.fn(async (key: string) =>
          key === `traffic:geo:country:${today}` ? ["0", ["NG", pvVal]] : ["0", []]
        ),
        pipeline: () => {
          const ops: string[] = [];
          const p = {
            hgetall: (k: string) => { ops.push(k); return p; },
            pfcount: (k: string) => { ops.push(k); return p; },
            exec: async () =>
              ops.map((k) => {
                if (!k.endsWith(today)) return [null, k.includes(":uv:") ? 0 : {}];
                return k === `traffic:daily:${today}`
                  ? [null, { pv: pvVal, web: pvVal, ios: "0", android: "0" }]
                  : [null, 4];
              }),
          };
          return p;
        },
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcMock },
      supabaseReadOnly: { rpc: rpcMock },
    }));

    const { flushTrafficRollupsToDB, resetTrafficFlushFingerprintForTest } = await import(
      "@/lib/analytics/trafficRollupService"
    );
    resetTrafficFlushFingerprintForTest();

    const r1 = await flushTrafficRollupsToDB(2);
    expect(r1.flushedDays).toBe(1);
    const callsAfterFirst = rpcMock.mock.calls.length;

    const r2 = await flushTrafficRollupsToDB(2);
    expect(r2.skippedUnchanged).toBe(true);
    expect(rpcMock.mock.calls.length).toBe(callsAfterFirst);

    pvVal = "15";
    const r3 = await flushTrafficRollupsToDB(2);
    expect(r3.flushedDays).toBe(1);
    expect(rpcMock.mock.calls.length).toBeGreaterThan(callsAfterFirst);

    const r4 = await flushTrafficRollupsToDB(2, { force: true });
    expect(r4.flushedDays).toBe(1);
  });

  it("forward migration 20261230010000_traffic_fallback_shards.sql satisfies CI security & hygiene checks", () => {
    const sql = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261230010000_traffic_fallback_shards.sql"),
      "utf8"
    );
    expect(sql).toContain("public.traffic_fallback_daily_shards");
    expect(sql).toContain("public.traffic_fallback_geo_shards");
    expect(sql).toContain("INCLUDE (visits)");
    expect(sql).toContain("idx_traffic_fallback_geo_shards_countries_date");
    expect(sql).toContain("idx_traffic_fallback_geo_shards_cities_date");
    expect(sql).toContain("WHERE city = ''");
    expect(sql).toContain("WHERE city <> ''");
    expect(sql).not.toContain("idx_traffic_fallback_geo_shards_date_city");
    expect(sql).toContain("safe_parse_traffic_date");
    expect(sql).toContain("safe_parse_traffic_delta");
    expect(sql).toContain("increment_traffic_fallback_batch_atomic");
    expect(sql).toContain("get_traffic_fallback_summary_atomic");
    expect(sql).toContain("prune_old_traffic_fallback_shards");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("SET search_path = pg_catalog, public, pg_temp");
    expect(sql).toContain("SET statement_timeout = '10s'");
    expect(sql).toContain("SET lock_timeout = '3s'");
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
    expect(sql).toContain("~ '^[A-Z]{2}$'");
    expect(sql).toContain("REVOKE ALL");
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).not.toContain("\\x00");
    expect(sql).toContain("-- ci:allow-blocking-index");

    const partialSqlPath = path.join(
      process.cwd(),
      "supabase",
      "migrations",
      "20261230030000_traffic_geo_daily_partial_indexes.sql"
    );
    const partialSql = fs.readFileSync(partialSqlPath, "utf8");
    expect(partialSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_traffic_geo_daily_countries_date");
    expect(partialSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_traffic_geo_daily_cities_date");
    expect(partialSql).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/im);
  });

  it("tracks EXPIRE per key so late-arriving city/country/UV keys never leak without TTL", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";

    const calls: Array<Array<Array<string | number>>> = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const cmds = JSON.parse(String(init?.body || "[]"));
      calls.push(cmds);
      return new Response(JSON.stringify(cmds.map(() => ({ result: 1 }))), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const mod = await import("@/lib/analytics/trafficTelemetry");
    mod.resetTrafficTelemetryBufferForTest();

    // Event 1 has NO city header -> city key EXPIRE is NOT sent yet
    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", {
        headers: {
          accept: "text/html",
          "user-agent": "Mozilla/5.0 Chrome/120.0",
          "x-vercel-ip-country": "NG",
          "x-real-ip": "10.0.0.1",
        },
      })
    );
    const firstExpires = calls[0].filter((c) => c[0] === "EXPIRE").map((c) => String(c[1]));
    expect(firstExpires.some((k) => k.startsWith("traffic:daily:"))).toBe(true);
    expect(firstExpires.some((k) => k.startsWith("traffic:geo:country:"))).toBe(true);
    expect(firstExpires.some((k) => k.startsWith("traffic:uv:"))).toBe(true);
    expect(firstExpires.some((k) => k.startsWith("traffic:geo:city:"))).toBe(false);

    // Event 2 arrives WITH city="Lagos" -> city key EXPIRE MUST now be sent, while daily/country/uv are NOT re-sent
    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", {
        headers: {
          accept: "text/html",
          "user-agent": "Mozilla/5.0 Chrome/120.0",
          "x-vercel-ip-country": "NG",
          "x-vercel-ip-city": "Lagos",
          "x-real-ip": "10.0.0.2",
        },
      })
    );
    await mod.flushPendingTrafficTelemetry();
    expect(calls).toHaveLength(2);
    const secondExpires = calls[1].filter((c) => c[0] === "EXPIRE").map((c) => String(c[1]));
    expect(secondExpires.some((k) => k.startsWith("traffic:geo:city:"))).toBe(true);
    expect(secondExpires.some((k) => k.startsWith("traffic:daily:"))).toBe(false);
    expect(secondExpires.some((k) => k.startsWith("traffic:geo:country:"))).toBe(false);
    expect(secondExpires.some((k) => k.startsWith("traffic:uv:"))).toBe(false);

    mod.resetTrafficTelemetryBufferForTest();
  });

  it("does NOT double-count HINCRBY pv into Postgres fallback on partial Upstash pipeline error", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";

    const fallbackBodies: Array<{ p_daily_rows: Array<Record<string, unknown>>; p_geo_rows: Array<Record<string, unknown>> }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("upstash.io")) {
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        // Simulate PFADD failing while all HINCRBY succeeded (and city HINCRBY failed)
        return new Response(
          JSON.stringify(
            cmds.map((c) => {
              if (c[0] === "PFADD") return { error: "ERR pfadd transient failure" };
              if (c[0] === "HINCRBY" && String(c[1]).startsWith("traffic:geo:city:")) {
                return { error: "ERR city write failed" };
              }
              return { result: 1 };
            })
          ),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      fallbackBodies.push(JSON.parse(String(init?.body || "{}")));
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const mod = await import("@/lib/analytics/trafficTelemetry");
    mod.resetTrafficTelemetryBufferForTest();

    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", {
        headers: {
          accept: "text/html",
          "x-vercel-ip-country": "NG",
          "x-vercel-ip-city": "Abuja",
          "x-real-ip": "10.0.0.9",
        },
      })
    );

    expect(fallbackBodies).toHaveLength(1);
    expect(fallbackBodies[0].p_daily_rows).toHaveLength(0);
    expect(fallbackBodies[0].p_geo_rows).toEqual([
      expect.objectContaining({ country_code: "NG", city: "Abuja", visits: 1 }),
    ]);

    mod.resetTrafficTelemetryBufferForTest();
  });

  it("applies 30s transient cooldown on non-quota Upstash 500 so fallback stays rate-capped", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";

    let upstashHits = 0;
    let fallbackHits = 0;
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes("upstash.io")) {
        upstashHits += 1;
        return new Response("upstream error", { status: 500 });
      }
      fallbackHits += 1;
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const mod = await import("@/lib/analytics/trafficTelemetry");
    mod.resetTrafficTelemetryBufferForTest();

    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", { headers: { accept: "text/html" } })
    );
    expect(upstashHits).toBe(1);
    expect(fallbackHits).toBe(1);

    // Burst of 60 events immediately after 500 must NOT retry Upstash OR hit Postgres again
    for (let i = 0; i < 60; i++) {
      await mod.recordEdgeTrafficNonBlocking(
        new NextRequest("https://paayh.com/logged-in", { headers: { accept: "text/html" } })
      );
    }
    expect(upstashHits).toBe(1);
    expect(fallbackHits).toBe(1);

    mod.resetTrafficTelemetryBufferForTest();
  });

  it("uses exact fallback global denominators even when main DB has zero country rows", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const setMock = vi.fn(async () => "OK");
    const dbMock = {
      from: () => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          gte: () => chain,
          lte: () => chain,
          lt: () => chain,
          eq: () => chain,
          neq: () => chain,
          order: () => chain,
          limit: async () => ({ data: [], error: null }),
        };
        return chain;
      },
      rpc: async (name: string) => {
        if (name === "get_traffic_geo_aggregated_atomic") {
          return {
            data: { countries: [], cities: [], totalCountryVisits: 0, totalCityVisits: 0 },
            error: null,
          };
        }
        if (name === "get_traffic_fallback_summary_atomic") {
          return {
            data: {
              source: "traffic_fallback_shards",
              daily: [
                { day_date: today, page_views: 200, web_views: 150, ios_views: 30, android_views: 20 },
              ],
              countries: [{ country_code: "NG", visits: 50 }],
              cities: [{ country_code: "NG", city: "Lagos", visits: 25 }],
              totalCountryVisits: 200,
              totalCityVisits: 100,
            },
            error: null,
          };
        }
        return { data: null, error: { code: "PGRST202" } };
      },
    };

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: setMock,
        del: vi.fn(async () => 1),
        pipeline: () => {
          const ops: string[] = [];
          const p = {
            hgetall: (k: string) => { ops.push(k); return p; },
            pfcount: (k: string) => { ops.push(k); return p; },
            exec: async () => ops.map((k) => [null, k.includes(":uv:") ? 0 : {}]),
          };
          return p;
        },
        hscan: vi.fn(async () => ["0", []]),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: dbMock,
      supabaseReadOnly: dbMock,
    }));

    const { getAdminTrafficAnalytics, flushTrafficRollupsToDB, resetTrafficFlushFingerprintForTest } =
      await import("@/lib/analytics/trafficRollupService");
    resetTrafficFlushFingerprintForTest();

    // Even when Redis is healthy & empty AND flag key is missing, fresh=true MUST discover fallback shards and set flag
    const res = await getAdminTrafficAnalytics(30, { fresh: true });
    expect(res.fallbackActive).toBe(true);
    expect(res.totals.pageViews).toBe(200);
    // 50 / 200 = 25.0% (NOT 50 / 50 = 100%!)
    expect(res.countries[0]).toMatchObject({ countryCode: "NG", visits: 50, sharePct: 25 });
    // 25 / 100 = 25.0% (NOT 25 / 25 = 100%!)
    expect(res.cities[0]).toMatchObject({ countryCode: "NG", city: "Lagos", visits: 25, sharePct: 25 });
    expect(setMock).toHaveBeenCalledWith("traffic:fallback:has_data", "1", "EX", 86400);

    // Flush when Redis is empty also probes & sets fallback flag
    setMock.mockClear();
    resetTrafficFlushFingerprintForTest();
    await flushTrafficRollupsToDB(3, { force: true });
    expect(setMock).toHaveBeenCalledWith("traffic:fallback:has_data", "1", "EX", 86400);
  });

  it("Supabase Edge _shared/trafficTelemetry.ts coalesces, tracks per-key EXPIRE, and avoids partial double-counting", async () => {
    const ts = await import("typescript");
    const edgePath = path.join(process.cwd(), "supabase/functions/_shared/trafficTelemetry.ts");
    const src = fs.readFileSync(edgePath, "utf8");
    const { outputText } = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
      fileName: edgePath,
    });

    const envMap = new Map<string, string>([
      ["UPSTASH_REDIS_REST_URL", "https://example.upstash.io"],
      ["UPSTASH_REDIS_REST_TOKEN", "tok"],
      ["SUPABASE_URL", "https://proj.supabase.co"],
      ["SUPABASE_SERVICE_ROLE_KEY", "srv-key"],
    ]);
    const prevDeno = (globalThis as Record<string, unknown>).Deno;
    (globalThis as Record<string, unknown>).Deno = {
      env: { get: (k: string) => envMap.get(k) },
    };

    const upstashCalls: Array<Array<Array<string | number>>> = [];
    const fallbackBodies: Array<{ p_daily_rows: Array<Record<string, unknown>>; p_geo_rows: Array<Record<string, unknown>> }> = [];
    let quotaOpen = false;
    let partialFail = false;

    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/rest/v1/rpc/increment_traffic_fallback_batch_atomic")) {
        fallbackBodies.push(JSON.parse(String(init?.body || "{}")));
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const mod = { exports: {} as Record<string, (...args: unknown[]) => unknown> };
    const mockRequire = (spec: string) => {
      if (spec === "./rateLimit.ts") {
        return {
          isUpstashQuotaCircuitOpen: () => quotaOpen,
          upstashPipeline: async (cmds: Array<Array<string | number>>) => {
            if (quotaOpen) return null;
            upstashCalls.push(cmds);
            return cmds.map((c) => {
              if (partialFail && c[0] === "PFADD") return { error: "ERR pfadd failed" };
              return { result: 1 };
            });
          },
        };
      }
      throw new Error(`Unexpected import: ${spec}`);
    };
    const fn = new Function("exports", "require", "module", outputText);
    fn(mod.exports, mockRequire, mod);

    try {
      mod.exports.resetEdgeTrafficTelemetryForTest();

      const waitQueue: Promise<unknown>[] = [];
      const prevEdgeRuntime = (globalThis as Record<string, unknown>).EdgeRuntime;
      (globalThis as Record<string, unknown>).EdgeRuntime = {
        waitUntil: (p: Promise<unknown>) => waitQueue.push(p),
      };

      // Event 1: no city header -> city EXPIRE skipped
      mod.exports.scheduleEdgeTrafficRecord(
        new Request("https://proj.supabase.co/functions/v1/campaigns-action", {
          headers: { "x-client-platform": "ios", "cf-ipcountry": "NG" },
        }),
        "u1@paayh.com"
      );
      await Promise.all(waitQueue.splice(0));
      expect(upstashCalls).toHaveLength(1);
      expect(upstashCalls[0].filter((c) => c[0] === "EXPIRE").map((c) => String(c[1])).some((k) => k.startsWith("traffic:geo:city:"))).toBe(false);

      // Event 2 with city + partial PFADD error -> city EXPIRE sent, NO double-count fallback
      partialFail = true;
      mod.exports.scheduleEdgeTrafficRecord(
        new Request("https://proj.supabase.co/functions/v1/campaigns-action", {
          headers: { "x-client-platform": "android", "cf-ipcountry": "NG", "cf-ipcity": "Lagos" },
        }),
        "u2@paayh.com"
      );
      await Promise.all(waitQueue.splice(0));
      await mod.exports.flushPendingEdgeTrafficTelemetry();
      expect(upstashCalls).toHaveLength(2);
      expect(upstashCalls[1].filter((c) => c[0] === "EXPIRE").map((c) => String(c[1])).some((k) => k.startsWith("traffic:geo:city:"))).toBe(true);
      expect(fallbackBodies).toHaveLength(0);

      // Quota circuit opens -> next burst flushes once to sharded Postgres fallback
      quotaOpen = true;
      mod.exports.scheduleEdgeTrafficRecord(
        new Request("https://proj.supabase.co/functions/v1/user-action", {
          headers: { "x-client-platform": "ios", "cf-ipcountry": "GH", "cf-ipcity": "Accra" },
        }),
        "u3@paayh.com"
      );
      await Promise.all(waitQueue.splice(0));
      await mod.exports.flushPendingEdgeTrafficTelemetry();
      expect(fallbackBodies).toHaveLength(1);
      expect(fallbackBodies[0].p_daily_rows[0]).toMatchObject({ page_views: 1, ios_views: 1 });

      mod.exports.resetEdgeTrafficTelemetryForTest();
      (globalThis as Record<string, unknown>).EdgeRuntime = prevEdgeRuntime;
    } finally {
      (globalThis as Record<string, unknown>).Deno = prevDeno;
    }
  });

  it("reconciles partial HTTP 200 Upstash quota error without double-counting already-applied HINCRBY", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";

    let upstashHits = 0;
    const fallbackBodies: Array<{
      p_daily_rows: Array<Record<string, unknown>>;
      p_geo_rows: Array<Record<string, unknown>>;
    }> = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("upstash.io")) {
        upstashHits += 1;
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        // Simulate pv/web succeeding, then Upstash hits quota limit on city HINCRBY
        return new Response(
          JSON.stringify(
            cmds.map((c) => {
              if (c[0] === "HINCRBY" && String(c[1]).startsWith("traffic:geo:city:")) {
                return { error: "ERR max requests limit exceeded. Limit: 500000, Usage: 500001" };
              }
              return { result: 1 };
            })
          ),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      fallbackBodies.push(JSON.parse(String(init?.body || "{}")));
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    const mod = await import("@/lib/analytics/trafficTelemetry");
    mod.resetTrafficTelemetryBufferForTest();

    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", {
        headers: {
          accept: "text/html",
          "x-vercel-ip-country": "NG",
          "x-vercel-ip-city": "Lagos",
          "x-real-ip": "10.0.0.15",
        },
      })
    );

    expect(upstashHits).toBe(1);
    expect(mod.isUpstashQuotaCircuitOpenInProcess()).toBe(true);
    expect(fallbackBodies).toHaveLength(1);
    // Daily pv/web & country already succeeded in Upstash -> MUST NOT be double-counted!
    expect(fallbackBodies[0].p_daily_rows).toHaveLength(0);
    expect(fallbackBodies[0].p_geo_rows).toEqual([
      expect.objectContaining({ country_code: "NG", city: "Lagos", visits: 1 }),
    ]);

    // Subsequent event while quota circuit is open bypasses Upstash completely
    await mod.recordEdgeTrafficNonBlocking(
      new NextRequest("https://paayh.com/logged-in", {
        headers: { accept: "text/html", "x-vercel-ip-country": "NG" },
      })
    );
    expect(upstashHits).toBe(1);

    mod.resetTrafficTelemetryBufferForTest();
  });

  it("discovers fallback shards when older DB days exist and today has no Redis/DB rows (fresh=false & fresh=true)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const delMock = vi.fn(async () => 1);
    const setMock = vi.fn(async () => "OK");
    let fallbackRpcCalls = 0;

    const dbMock = {
      from: (table: string) => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          gte: () => chain,
          lte: () => chain,
          lt: () => chain,
          eq: () => chain,
          neq: () => chain,
          order: () => chain,
          limit: async () => {
            if (table === "traffic_daily_totals") {
              return {
                data: [
                  {
                    day_date: yesterday,
                    page_views: 100,
                    unique_visitors_est: 50,
                    web_views: 100,
                    ios_views: 0,
                    android_views: 0,
                  },
                ],
                error: null,
              };
            }
            return { data: [], error: null };
          },
        };
        return chain;
      },
      rpc: async (name: string) => {
        if (name === "get_traffic_geo_aggregated_atomic") {
          return {
            data: {
              countries: [{ country_code: "NG", visits: 100 }],
              cities: [],
              totalCountryVisits: 100,
              totalCityVisits: 0,
            },
            error: null,
          };
        }
        if (name === "get_traffic_fallback_summary_atomic") {
          fallbackRpcCalls += 1;
          return {
            data: {
              source: "traffic_fallback_shards",
              daily: [
                {
                  day_date: today,
                  page_views: 42,
                  web_views: 30,
                  ios_views: 7,
                  android_views: 5,
                },
              ],
              countries: [{ country_code: "GH", visits: 42 }],
              cities: [{ country_code: "GH", city: "Accra", visits: 42 }],
              totalCountryVisits: 42,
              totalCityVisits: 42,
            },
            error: null,
          };
        }
        return { data: null, error: { code: "PGRST202" } };
      },
    };

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: setMock,
        del: delMock,
        pipeline: () => {
          const ops: string[] = [];
          const p = {
            hgetall: (k: string) => { ops.push(k); return p; },
            pfcount: (k: string) => { ops.push(k); return p; },
            exec: async () => ops.map((k) => [null, k.includes(":uv:") ? 0 : {}]),
          };
          return p;
        },
        hscan: vi.fn(async () => ["0", []]),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: dbMock,
      supabaseReadOnly: dbMock,
    }));

    const { getAdminTrafficAnalytics, resetTrafficFlushFingerprintForTest } = await import(
      "@/lib/analytics/trafficRollupService"
    );
    resetTrafficFlushFingerprintForTest();

    // Initial uncached load (fresh = false) with historical DB row & empty today MUST check fallback
    const res = await getAdminTrafficAnalytics(30, { fresh: false });
    expect(fallbackRpcCalls).toBe(1);
    expect(res.fallbackActive).toBe(true);
    expect(res.fallbackPageViews).toBe(42);
    expect(res.totals.pageViews).toBe(142);
    expect(setMock).toHaveBeenCalledWith("traffic:fallback:has_data", "1", "EX", 86400);
    // Flag transitioned unset -> "1", so all three admin caches are invalidated
    expect(delMock).toHaveBeenCalledWith("admin:traffic_lang:v1:7");
    expect(delMock).toHaveBeenCalledWith("admin:traffic_lang:v1:30");
    expect(delMock).toHaveBeenCalledWith("admin:traffic_lang:v1:90");
  });

  it("POST /api/admin/traffic?days=7 invalidates all cached windows and returns requested days window", async () => {
    const delMock = vi.fn(async () => 1);
    const dbMock = {
      from: () => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          gte: () => chain,
          lte: () => chain,
          lt: () => chain,
          eq: () => chain,
          neq: () => chain,
          order: () => chain,
          limit: async () => ({ data: [], error: null }),
        };
        return chain;
      },
      rpc: async () => ({ data: null, error: null }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => undefined),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: delMock,
        pipeline: () => {
          const ops: string[] = [];
          const p = {
            hgetall: (k: string) => { ops.push(k); return p; },
            pfcount: (k: string) => { ops.push(k); return p; },
            exec: async () => ops.map((k) => [null, k.includes(":uv:") ? 0 : {}]),
          };
          return p;
        },
        hscan: vi.fn(async () => ["0", []]),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: dbMock,
      supabaseReadOnly: dbMock,
    }));

    const { POST } = await import("@/app/api/admin/traffic/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/admin/traffic?days=7", { method: "POST" })
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.days).toBe(7);
    expect(json.dailySeries).toHaveLength(7);
    expect(delMock).toHaveBeenCalledWith("admin:traffic_lang:v1:7");
    expect(delMock).toHaveBeenCalledWith("admin:traffic_lang:v1:30");
    expect(delMock).toHaveBeenCalledWith("admin:traffic_lang:v1:90");

    const tabSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminTrafficTab.tsx"),
      "utf8"
    );
    expect(tabSrc).toContain("/api/admin/traffic?${qs.toString()}");
    expect(tabSrc).toContain("TRAFFIC_POLL_INTERVAL_MS");
    expect(tabSrc).toContain("document.hidden");
    expect(tabSrc).toContain("fallbackCooldownActive");

    const edgeRateLimit = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/_shared/rateLimit.ts"),
      "utf8"
    );
    expect(edgeRateLimit).toContain("returnPartialOnQuota");
    const edgeTelemetry = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/_shared/trafficTelemetry.ts"),
      "utf8"
    );
    expect(edgeTelemetry).toContain("returnPartialOnQuota: true");
  });

  it("does not clear traffic:fallback:has_data on a 30D empty summary (only safeDays >= 90 clears)", async () => {
    const delMock = vi.fn(async () => 1);
    const dbMock = {
      from: () => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          gte: () => chain,
          lte: () => chain,
          lt: () => chain,
          eq: () => chain,
          neq: () => chain,
          order: () => chain,
          limit: async () => ({ data: [], error: null }),
        };
        return chain;
      },
      rpc: async (name: string) => {
        if (name === "get_traffic_fallback_summary_atomic") {
          return {
            data: {
              source: "traffic_fallback_shards",
              daily: [],
              countries: [],
              cities: [],
              totalCountryVisits: 0,
              totalCityVisits: 0,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
    };

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => "1"),
        set: vi.fn(async () => "OK"),
        del: delMock,
        pipeline: () => {
          const ops: string[] = [];
          const p = {
            hgetall: (k: string) => { ops.push(k); return p; },
            pfcount: (k: string) => { ops.push(k); return p; },
            exec: async () => ops.map((k) => [null, k.includes(":uv:") ? 0 : {}]),
          };
          return p;
        },
        hscan: vi.fn(async () => ["0", []]),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: dbMock,
      supabaseReadOnly: dbMock,
    }));

    const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
    await getAdminTrafficAnalytics(30, { fresh: true });
    expect(delMock).not.toHaveBeenCalledWith("traffic:fallback:has_data");

    await getAdminTrafficAnalytics(90, { fresh: true });
    expect(delMock).toHaveBeenCalledWith("traffic:fallback:has_data");
  });

  it("surfaces fallbackCooldownActive only when telemetryConfigured is true and quota circuit is open", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-token";
    (globalThis as Record<string, unknown>).__xeaUpstashTrafficQuotaCooldownUntil =
      Date.now() + 60_000;

    const dbMock = {
      from: () => {
        const chain: Record<string, unknown> = {
          select: () => chain,
          gte: () => chain,
          lte: () => chain,
          lt: () => chain,
          eq: () => chain,
          neq: () => chain,
          order: () => chain,
          limit: async () => ({ data: [], error: null }),
        };
        return chain;
      },
      rpc: async () => ({ data: null, error: null }),
    };

    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: dbMock,
      supabaseReadOnly: dbMock,
    }));

    try {
      const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
      const res = await getAdminTrafficAnalytics(30, { fresh: true });
      expect(res.telemetryConfigured).toBe(true);
      expect(res.fallbackCooldownActive).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).__xeaUpstashTrafficQuotaCooldownUntil = 0;
    }
  });

  it("flushTrafficRollupsToDB probes a full 90-day window so 31-90 day fallback data never gets cleared", async () => {
    const delMock = vi.fn(async () => 1);
    const setMock = vi.fn(async () => "OK");
    const probeArgs: Array<Record<string, unknown>> = [];

    const dbMock = {
      rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === "get_traffic_fallback_summary_atomic") {
          probeArgs.push(args);
          return {
            data: {
              source: "traffic_fallback_shards",
              daily: [],
              countries: [],
              cities: [],
              totalCountryVisits: 0,
              totalCityVisits: 0,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
    };

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => "1"),
        set: setMock,
        del: delMock,
        pipeline: () => {
          const ops: string[] = [];
          const p = {
            hgetall: (k: string) => { ops.push(k); return p; },
            pfcount: (k: string) => { ops.push(k); return p; },
            exec: async () => ops.map((k) => [null, k.includes(":uv:") ? 0 : {}]),
          };
          return p;
        },
        hscan: vi.fn(async () => ["0", []]),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: dbMock,
      supabaseReadOnly: dbMock,
    }));

    const { flushTrafficRollupsToDB, resetTrafficFlushFingerprintForTest } = await import(
      "@/lib/analytics/trafficRollupService"
    );
    resetTrafficFlushFingerprintForTest();
    await flushTrafficRollupsToDB(3, { force: true });

    expect(probeArgs).toHaveLength(1);
    const startMs = Date.parse(`${String(probeArgs[0].p_start_date)}T00:00:00.000Z`);
    const endMs = Date.parse(`${String(probeArgs[0].p_end_date)}T00:00:00.000Z`);
    const spanDays = Math.round((endMs - startMs) / 86_400_000) + 1;
    expect(spanDays).toBe(90);
    expect(delMock).toHaveBeenCalledWith("traffic:fallback:has_data");
  });

  it("Edge _shared/rateLimit.ts + trafficTelemetry.ts reconcile real partial HTTP 200 quota response without double-counting", async () => {
    const ts = await import("typescript");
    const compileTs = (relPath: string) => {
      const fullPath = path.join(process.cwd(), relPath);
      const src = fs.readFileSync(fullPath, "utf8");
      return ts.transpileModule(src, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2020,
          esModuleInterop: true,
        },
        fileName: fullPath,
      }).outputText;
    };

    const envMap = new Map<string, string>([
      ["UPSTASH_REDIS_REST_URL", "https://example.upstash.io"],
      ["UPSTASH_REDIS_REST_TOKEN", "tok"],
      ["SUPABASE_URL", "https://proj.supabase.co"],
      ["SUPABASE_SERVICE_ROLE_KEY", "srv-key"],
    ]);
    const prevDeno = (globalThis as Record<string, unknown>).Deno;
    const prevQuotaGlobal = (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil;
    (globalThis as Record<string, unknown>).Deno = {
      env: { get: (k: string) => envMap.get(k) },
    };
    (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil = 0;

    let upstashHits = 0;
    const fallbackBodies: Array<{
      p_daily_rows: Array<Record<string, unknown>>;
      p_geo_rows: Array<Record<string, unknown>>;
    }> = [];

    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.includes("upstash.io")) {
        upstashHits += 1;
        const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
        return new Response(
          JSON.stringify(
            cmds.map((c) => {
              if (c[0] === "HINCRBY" && String(c[1]).startsWith("traffic:geo:city:")) {
                return { error: "ERR max requests limit exceeded" };
              }
              return { result: 1 };
            })
          ),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.includes("/rest/v1/rpc/increment_traffic_fallback_batch_atomic")) {
        fallbackBodies.push(JSON.parse(String(init?.body || "{}")));
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;

    const rateLimitMod = { exports: {} as Record<string, (...args: unknown[]) => unknown> };
    new Function("exports", "require", "module", compileTs("supabase/functions/_shared/rateLimit.ts"))(
      rateLimitMod.exports,
      (s: string) => {
        throw new Error(`Unexpected import in rateLimit: ${s}`);
      },
      rateLimitMod
    );

    // 1. Default upstashPipeline without returnPartialOnQuota still returns null & trips circuit
    const defaultRes = await rateLimitMod.exports.upstashPipeline(
      [["HINCRBY", "traffic:geo:city:2026-12-30", "NG|Lagos", 1]],
      1500
    );
    expect(defaultRes).toBeNull();
    expect(rateLimitMod.exports.isUpstashQuotaCircuitOpen()).toBe(true);

    // Reset quota circuit and wire real rateLimit module into trafficTelemetry module
    const rateLimitMod2 = { exports: {} as Record<string, (...args: unknown[]) => unknown> };
    (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil = 0;
    upstashHits = 0;
    new Function("exports", "require", "module", compileTs("supabase/functions/_shared/rateLimit.ts"))(
      rateLimitMod2.exports,
      (s: string) => {
        throw new Error(`Unexpected import in rateLimit: ${s}`);
      },
      rateLimitMod2
    );

    const edgeTelMod = { exports: {} as Record<string, (...args: unknown[]) => unknown> };
    new Function(
      "exports",
      "require",
      "module",
      compileTs("supabase/functions/_shared/trafficTelemetry.ts")
    )(
      edgeTelMod.exports,
      (s: string) => {
        if (s === "./rateLimit.ts") return rateLimitMod2.exports;
        throw new Error(`Unexpected import in trafficTelemetry: ${s}`);
      },
      edgeTelMod
    );

    const waitQueue: Promise<unknown>[] = [];
    const prevEdgeRuntime = (globalThis as Record<string, unknown>).EdgeRuntime;
    (globalThis as Record<string, unknown>).EdgeRuntime = {
      waitUntil: (p: Promise<unknown>) => waitQueue.push(p),
    };

    try {
      edgeTelMod.exports.resetEdgeTrafficTelemetryForTest();
      edgeTelMod.exports.scheduleEdgeTrafficRecord(
        new Request("https://proj.supabase.co/functions/v1/campaigns-action", {
          headers: { "x-client-platform": "ios", "cf-ipcountry": "NG", "cf-ipcity": "Lagos" },
        }),
        "u1@paayh.com"
      );
      await Promise.all(waitQueue.splice(0));

      expect(upstashHits).toBe(1);
      expect(rateLimitMod2.exports.isUpstashQuotaCircuitOpen()).toBe(true);
      expect(fallbackBodies).toHaveLength(1);
      // pv/ios/country already succeeded in Upstash -> only failed city goes to fallback
      expect(fallbackBodies[0].p_daily_rows).toHaveLength(0);
      expect(fallbackBodies[0].p_geo_rows).toEqual([
        expect.objectContaining({ country_code: "NG", city: "Lagos", visits: 1 }),
      ]);
      edgeTelMod.exports.resetEdgeTrafficTelemetryForTest();
    } finally {
      (globalThis as Record<string, unknown>).EdgeRuntime = prevEdgeRuntime;
      (globalThis as Record<string, unknown>).Deno = prevDeno;
      (globalThis as Record<string, unknown>).__xeaEdgeRedisQuotaCooldownUntil = prevQuotaGlobal;
    }
  });

  it("pruneOldTrafficFallbackShardsTask loops bounded batches independently and ignores missing RPC", async () => {
    const calls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const responses = [
      { data: { dailyDeleted: 0, geoDeleted: 5000 }, error: null },
      { data: { dailyDeleted: 2, geoDeleted: 120 }, error: null },
    ];
    let idx = 0;

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
          calls.push({ fn, params });
          return responses[idx++] ?? { data: { dailyDeleted: 0, geoDeleted: 0 }, error: null };
        }),
      },
    }));

    const { pruneOldTrafficFallbackShardsTask } = await import("@/lib/cron/databaseCleanupTasks");
    await pruneOldTrafficFallbackShardsTask();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({ fn: "prune_old_traffic_fallback_shards", params: { p_retain_days: 120 } });
    expect(calls[1]).toEqual({ fn: "prune_old_traffic_fallback_shards", params: { p_retain_days: 120 } });

    // Missing RPC returns cleanly without looping or throwing
    vi.resetModules();
    const missingCalls: string[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          missingCalls.push(fn);
          return { data: null, error: { code: "PGRST202", message: "missing" } };
        }),
      },
    }));
    const mod2 = await import("@/lib/cron/databaseCleanupTasks");
    await mod2.pruneOldTrafficFallbackShardsTask();
    expect(missingCalls).toEqual(["prune_old_traffic_fallback_shards"]);
  });

  it("excludes RSC soft-navigations and well-known paths, normalizes ISO-2 country, and caps emitted cities per day", async () => {
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-key";

    const mod = await import("@/lib/analytics/trafficTelemetry");
    mod.resetTrafficTelemetryBufferForTest();

    expect(
      mod.shouldRecordTrafficRequest(
        makeReq("https://paayh.com/logged-in?view=feed", { rsc: "1", accept: "*/*" })
      )
    ).toBe(false);
    expect(
      mod.shouldRecordTrafficRequest(
        makeReq("https://paayh.com/.well-known/assetlinks.json", { accept: "*/*" })
      )
    ).toBe(false);
    expect(
      mod.shouldRecordTrafficRequest(
        makeReq("https://paayh.com/apple-app-site-association", { accept: "*/*" })
      )
    ).toBe(false);

    const batches: Array<{ p_geo_rows: Array<{ country_code: string; city: string; visits: number }> }> = [];
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      batches.push(JSON.parse(String(init?.body || "{}")));
      return new Response(null, { status: 204 });
    }) as typeof fetch;

    // Invalid country codes normalize to XX; valid lowercase normalizes to uppercase ISO-2
    await mod.recordEdgeTrafficNonBlocking(
      makeReq("https://paayh.com/", { "x-vercel-ip-country": "NG-99", "x-vercel-ip-city": "CityA" })
    );
    await mod.recordEdgeTrafficNonBlocking(
      makeReq("https://paayh.com/", { "x-vercel-ip-country": "ng", "x-vercel-ip-city": "Lagos" })
    );
    // Flood 260 distinct cities across two flushes -> total unique cities emitted must stay <= 250
    for (let i = 0; i < 255; i++) {
      await mod.recordEdgeTrafficNonBlocking(
        makeReq("https://paayh.com/", {
          "x-vercel-ip-country": "NG",
          "x-vercel-ip-city": `SpoofCity${i}`,
        })
      );
    }
    await mod.flushPendingTrafficTelemetry({ drain: true });

    // Second flush with brand-new spoofed cities on the same UTC day must NOT admit new keys
    for (let i = 0; i < 20; i++) {
      await mod.recordEdgeTrafficNonBlocking(
        makeReq("https://paayh.com/", {
          "x-vercel-ip-country": "NG",
          "x-vercel-ip-city": `LateSpoof${i}`,
        })
      );
    }
    await mod.flushPendingTrafficTelemetry({ drain: true });

    const seenCountries = new Set<string>();
    const seenCities = new Set<string>();
    for (const b of batches) {
      for (const r of b.p_geo_rows || []) {
        seenCountries.add(r.country_code);
        if (r.city) seenCities.add(`${r.country_code}|${r.city}`);
      }
    }
    expect(batches.length).toBeGreaterThanOrEqual(2);
    expect(seenCountries.has("XX")).toBe(true);
    expect(seenCountries.has("NG")).toBe(true);
    expect(seenCountries.has("NG-99")).toBe(false);
    expect(seenCities.size).toBeLessThanOrEqual(250);
    expect(Array.from(seenCities).some((c) => c.includes("LateSpoof"))).toBe(false);
  });

  it("skips partial ClickHouse mirrors and includes live today geo totals in sharePct denominators", async () => {
    vi.resetModules();
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const rpcMock = vi.fn(async () => ({
      data: {
        countries: [{ country_code: "NG", visits: 100 }],
        cities: [{ country_code: "NG", city: "Lagos", visits: 100 }],
        totalCountryVisits: 200,
        totalCityVisits: 200,
      },
      error: null,
    }));

    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        pipeline: () => {
          const ops: string[] = [];
          const p = {
            hgetall: (k: string) => { ops.push(k); return p; },
            pfcount: (k: string) => { ops.push(k); return p; },
            exec: async () => ops.map((k) => {
              if (k === `traffic:daily:${today}`) return [null, { pv: "200", web: "200" }];
              if (k === `traffic:uv:${today}`) return [null, 50];
              if (k === `traffic:geo:country:${today}`) return [null, { NG: "200" }];
              if (k === `traffic:geo:city:${today}`) return [null, { "NG|Lagos": "200" }];
              return [null, {}];
            }),
          };
          return p;
        },
      },
    }));
    vi.doMock("@/lib/clickhouse", () => ({
      getTrafficGeoRollupsFromClickHouse: vi.fn(async () => ({
        countries: [{ country_code: "US", visits: 10 }],
        cities: [],
        totalCountryVisits: 10,
        totalCityVisits: 0,
        coveredDays: 1, // Partial mirror: Postgres has 2 days in range
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => {
      const makeBuilder = (table: string) => {
        const b: Record<string, any> = {};
        for (const m of ["select", "gte", "lte", "lt", "eq", "neq", "order", "limit"]) {
          b[m] = () => b;
        }
        b.then = (resolve: (v: unknown) => void) => {
          if (table === "traffic_daily_totals") {
            return Promise.resolve(
              resolve({
                data: [
                  { day_date: yesterday, page_views: 100, unique_visitors_est: 50, web_views: 100, ios_views: 0, android_views: 0 },
                  { day_date: "2026-12-01", page_views: 100, unique_visitors_est: 40, web_views: 100, ios_views: 0, android_views: 0 },
                ],
                error: null,
              })
            );
          }
          return Promise.resolve(resolve({ data: [], error: null }));
        };
        return b;
      };
      const db = { from: makeBuilder, rpc: rpcMock };
      return { default: db, supabaseReadOnly: db };
    });

    const { getAdminTrafficAnalytics } = await import("@/lib/analytics/trafficRollupService");
    const res = await getAdminTrafficAnalytics(30, { fresh: true });
    // Partial ClickHouse mirror (coveredDays=1 < 2) must fall back to Postgres RPC
    expect(rpcMock).toHaveBeenCalled();
    // NG has 100 (RPC) + 200 (today Redis) = 300; denominator = 200 (RPC total) + 200 (today) = 400 -> 75.0%
    const ng = res.countries.find((c) => c.countryCode === "NG");
    expect(ng?.visits).toBe(300);
    expect(ng?.sharePct).toBe(75);
  });
});
