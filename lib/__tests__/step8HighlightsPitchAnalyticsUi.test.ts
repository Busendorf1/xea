import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const REPO_ROOT = process.cwd();
const UUID_AD = "11111111-1111-4111-8111-111111111111";
const UUID_REQ_1 = "22222222-2222-4222-8222-222222222222";
const UUID_REQ_2 = "33333333-3333-4333-8333-333333333333";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

describe("Step 8: Highlights blocked-publisher, pause RL, clicks_share, AdCard rollback, MRC 50%/1s, Edge pitch & analytics parity", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("1. GET /api/highlights enforces isPublisherAccountBlocked() on both cache-MISS and cache-HIT paths and honors limit", async () => {
    const blockedEmail = "banned@example.com";
    const okEmail1 = "ok1@example.com";
    const okEmail2 = "ok2@example.com";
    const blockedSet = new Set([blockedEmail]);
    const nowIso = new Date().toISOString();

    const poolRows = [
      { id: "hl-banned", title: "Banned", user_email: blockedEmail, highlight_type: "status", created_at: nowIso, campaign_days: 7, is_paused: false, bid_price: 5000, is_bidded: true },
      { id: "hl-ok-1", title: "OK 1", user_email: okEmail1, highlight_type: "status", created_at: nowIso, campaign_days: 7, is_paused: false, bid_price: 4000, is_bidded: true },
      { id: "hl-ok-2", title: "OK 2", user_email: okEmail2, highlight_type: "status", created_at: nowIso, campaign_days: 7, is_paused: false, bid_price: 3000, is_bidded: true },
    ];

    const hydrateMock = vi.fn(async (rows: Array<{ user_email?: string | null }>) => {
      const map: Record<string, any> = {};
      for (const r of rows) {
        const em = String(r.user_email || "").toLowerCase();
        if (em) map[em] = { publisher_key: `pub_${em}`, username: em.split("@")[0] };
      }
      return map;
    });

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "viewer@example.com"),
      getAuthenticatedEmailWithBlockInfo: vi.fn(async () => ({ email: "viewer@example.com", blocked: null })),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 100, reset: 60 })),
      isRateLimitExceeded: vi.fn(async () => false),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { hgetall: vi.fn(async () => ({})), get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedProfile: vi.fn(async () => ({ interest: ["tech"], country: "Nigeria" })),
      getCachedHighlights: vi.fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(poolRows),
      setCachedHighlights: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/highlights/highlightImpressionToken", () => ({
      signHighlightImpressionToken: (id: string) => `tok_${id}`,
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
    }));
    vi.doMock("@/lib/targeting/behavioralSegments", () => ({
      getUserBehavioralSnapshot: vi.fn(async () => null),
      matchesBehavioralTargeting: () => true,
    }));
    vi.doMock("../../app/api/highlights/highlightsPool", () => ({
      handleHighestBidQuery: vi.fn(),
      hydrateHighlightProfiles: hydrateMock,
      loadActiveHighlightsPoolWithStatus: vi.fn(async () => ({
        rows: poolRows,
        failed: false,
        partialFailure: false,
      })),
    }));
    vi.doMock("../../app/api/highlights/highlightsMatcher", () => ({
      matchAndFormatSharedHighlights: vi.fn(({ rawHighlights }: any) => rawHighlights),
    }));
    vi.doMock("../../lib/feed/publisherProfiles", () => ({
      isPublisherAccountBlocked: (em: string) => blockedSet.has(String(em || "").toLowerCase().trim()),
      sanitizePublicFeedItems: (items: any[], profiles: any) => ({ items, profiles }),
    }));

    const { GET } = await import("../../app/api/highlights/route");

    // Cache MISS path with limit=2 should filter out hl-banned and still return 2 unblocked items
    const missRes = await GET(new NextRequest("https://paayh.com/api/highlights?limit=2"));
    expect(missRes.status).toBe(200);
    const missJson = await missRes.json();
    expect(missJson.highlights.map((h: any) => h.id)).toEqual(["hl-ok-1", "hl-ok-2"]);

    // Cache HIT path with limit=2 should also filter out hl-banned and still return 2 unblocked items
    const hitRes = await GET(new NextRequest("https://paayh.com/api/highlights?limit=2"));
    expect(hitRes.status).toBe(200);
    const hitJson = await hitRes.json();
    expect(hitJson.highlights.map((h: any) => h.id)).toEqual(["hl-ok-1", "hl-ok-2"]);
    expect(hydrateMock).toHaveBeenCalledTimes(2);
  });

  it("2. POST /api/highlights/pause uses atomic checkRateLimit() and enforces 429 cleanly", async () => {
    const checkRateLimitMock = vi.fn(async () => ({
      allowed: false,
      remaining: 0,
      reset: 3600,
      response: new Response(null, { status: 429, headers: { "Retry-After": "3600" } }),
    }));
    const redisGetSpy = vi.fn();
    const redisIncrSpy = vi.fn();

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "owner@example.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: checkRateLimitMock,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: redisGetSpy, incr: redisIncrSpy, expire: vi.fn(), del: vi.fn() },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: "hl-1", user_email: "owner@example.com", admin_statement: null },
                error: null,
              }),
            }),
          }),
          update: () => ({ eq: async () => ({ error: null }) }),
        }),
      },
    }));

    const { POST } = await import("../../app/api/highlights/pause/route");
    const req = new NextRequest("https://paayh.com/api/highlights/pause", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ highlightId: "hl-1", isPaused: true }),
    });
    const res = await POST(req);
    expect(res.status).toBe(429);
    const json = await res.json();
    expect(json.error).toBe("Limit reached, try again later.");
    expect(res.headers.get("retry-after")).toBe("3600");
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        limit: 5,
        windowSeconds: 43200,
        identifierPrefix: "pause_highlight",
        identifier: "owner@example.com",
      })
    );
    expect(redisGetSpy).not.toHaveBeenCalled();
    expect(redisIncrSpy).not.toHaveBeenCalled();
  });

  it("2b. POST /api/highlights/pause preserves 403 blocked-IP response instead of converting to 429", async () => {
    const checkRateLimitMock = vi.fn(async () => ({
      allowed: false,
      remaining: 0,
      reset: 3600,
      response: new Response(JSON.stringify({ error: "Access denied. This IP address is temporarily blocked." }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      }),
    }));

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "owner@example.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: checkRateLimitMock,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(), incr: vi.fn(), expire: vi.fn(), del: vi.fn() },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: "hl-1", user_email: "owner@example.com", admin_statement: null },
                error: null,
              }),
            }),
          }),
          update: () => ({ eq: async () => ({ error: null }) }),
        }),
      },
    }));

    const { POST } = await import("../../app/api/highlights/pause/route");
    const req = new NextRequest("https://paayh.com/api/highlights/pause", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ highlightId: "hl-1", isPaused: true }),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
    const json = await res.json();
    expect(json.error).toContain("blocked");
  });

  it("3. Edge feedHighlights.ts chunks deactivated_users and profile hydration, and re-filters blocked publishers AFTER hydration", () => {
    const src = readRepoFile("supabase/functions/campaigns-action/feedHighlights.ts");
    expect(src).not.toContain("ownerEmails.slice(0, 100)");
    expect(src).toContain("const DEACT_CHUNK_SIZE = 100;");
    expect(src).toContain("for (let i = 0; i < ownerEmails.length; i += DEACT_CHUNK_SIZE)");
    expect(src).toContain("const PROFILE_CHUNK_SIZE = 200;");
    expect(src).toContain("const unblockedHighlights = liveHighlights.filter(");
    const hydrateIdx = src.indexOf("hydrateEdgePublisherProfiles(supabase, chunk)");
    const refilterIdx = src.indexOf("const unblockedHighlights = liveHighlights.filter(");
    expect(hydrateIdx).toBeGreaterThan(-1);
    expect(refilterIdx).toBeGreaterThan(hydrateIdx);
  });

  it("4. Web UI displays clicks_share, fixes stale 8h bookmark copy, rolls back AdCard bookmark ref, and enforces MRC 50%/1s in HighlightCard", () => {
    const myAdCard = readRepoFile("components/MyAds/MyAdCard.tsx");
    expect(myAdCard).toContain("const shareClicks = ad.clicks_share ?? 0;");
    expect(myAdCard).toContain("Share: <strong>{shareClicks.toLocaleString()}</strong>");

    const specsDrawer = readRepoFile("components/MyAds/CampaignSpecsDrawer.tsx");
    expect(specsDrawer).toContain("Share2");
    expect(specsDrawer).toContain("const shareClicks = ad.clicks_share || 0;");
    expect(specsDrawer).toContain("Share: <strong>{shareClicks.toLocaleString()}</strong>");
    expect(specsDrawer).toContain("1x per 90d unique cap");
    expect(specsDrawer).not.toContain("2x per 8h by default");

    const adCard = readRepoFile("components/ui/AdCard.tsx");
    expect(adCard).toMatch(/if\s*\(!res\.ok\)\s*\{[\s\S]*?clickedChannelsSessionRef\.current\.delete\(clickType\)/);
    expect(adCard).toMatch(/\.catch\(\(err\)\s*=>\s*\{[\s\S]*?clickedChannelsSessionRef\.current\.delete\(clickType\)/);

    const hlCard = readRepoFile("components/ui/HighlightCard.tsx");
    expect(hlCard).toContain("entry.intersectionRatio >= 0.5");
    expect(hlCard).toContain("threshold: [0, 0.5, 1]");
    expect(hlCard).toContain("}, 1000);");
    expect(hlCard).toContain("document.visibilityState");
    expect(hlCard).toContain('document.addEventListener("visibilitychange"');
    expect(hlCard).toContain('document.removeEventListener("visibilitychange"');
    expect(hlCard).not.toContain("entry.intersectionRatio >= 0.2");
  });

  it("5. Edge pitch.ts supports cache invalidation, (requested_at, id) keyset tie-break, and notification cache/webhook parity", async () => {
    const pipelineCalls: Array<Array<Array<string | number>>> = [];
    const oldDeno = (globalThis as any).Deno;
    (globalThis as any).Deno = { env: { get: () => "" } };

    try {
      vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
        errorResponse: (msg: string, status: number) =>
          new Response(JSON.stringify({ error: msg }), { status, headers: { "Content-Type": "application/json" } }),
        jsonResponse: (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
      }));
      vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
        checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 30, retryAfter: 0 })),
        upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) => {
          pipelineCalls.push(cmds);
          return cmds.map(() => ({ result: null }));
        }),
      }));
      vi.doMock("../../supabase/functions/_shared/bookmarkRestrictionGuard.ts", () => ({
        getBookmarkRestrictionStatusEdge: vi.fn(async () => ({ restricted: false, unavailable: false })),
      }));
      vi.doMock("../../supabase/functions/_shared/userIdResolver.ts", () => ({
        resolveUserIdByEmailEdge: vi.fn(async () => "uid-buyer"),
      }));
      vi.doMock("../../supabase/functions/campaigns-action/feedProfiles.ts", () => ({
        getOpaquePublisherKeyEdge: vi.fn(async (em: string) => `pub_${em}`),
        hydrateEdgePublisherProfiles: vi.fn(async () => ({
          "pub_adv@example.com": { business_name: "Acme Store" },
          "buyer@example.com": { username: "buyer1" },
        })),
      }));

      const pitchPath = "../../supabase/functions/campaigns-action/" + "pitch";
      const pitchMod: any = await import(/* @vite-ignore */ pitchPath);

      // Cursor round-trip & ISO compat
      const ts = "2026-12-01T12:00:00.000Z";
      const encoded = pitchMod.encodePitchCursorEdge(ts, UUID_REQ_1);
      expect(pitchMod.decodePitchCursorEdge(encoded)).toEqual({ requestedAt: ts, id: UUID_REQ_1 });
      expect(pitchMod.decodePitchCursorEdge(ts)).toEqual({ requestedAt: ts, id: "" });
      expect(pitchMod.decodePitchCursorEdge("not-a-cursor!!!")).toBeNull();

      const appliedOrs: string[] = [];
      const appliedOrders: Array<[string, boolean]> = [];
      const supabaseMock: any = {
        rpc: vi.fn(async (name: string) => {
          if (name === "send_ad_pitch_atomic") {
            return {
              data: {
                success: true,
                buyer_email: "buyer@example.com",
                request: {
                  id: UUID_REQ_1,
                  ad_id: UUID_AD,
                  status: "pitched",
                  pitch_message: "Hello from Acme",
                  requested_at: ts,
                  pitched_at: ts,
                },
              },
              error: null,
            };
          }
          return { data: { success: true }, error: null };
        }),
        from: vi.fn((tbl: string) => {
          if (tbl === "notifications") {
            return { insert: async () => ({ error: null }) };
          }
          if (tbl === "addsactive") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      id: UUID_AD,
                      user_email: "adv@example.com",
                      product_name: "Acme Widget",
                      bookmark_count: 5,
                      pitch_request_count: 2,
                      pending_pitch_count: 1,
                    },
                    error: null,
                  }),
                }),
              }),
            };
          }
          if (tbl === "ad_pitch_requests") {
            const chain: any = {
              select: () => chain,
              eq: () => chain,
              or: (expr: string) => {
                appliedOrs.push(expr);
                return chain;
              },
              lt: () => chain,
              order: (col: string, opts: { ascending: boolean }) => {
                appliedOrders.push([col, opts.ascending]);
                return chain;
              },
              limit: async () => ({
                data: [
                  { id: UUID_REQ_1, ad_id: UUID_AD, buyer_email: "buyer@example.com", status: "pending", requested_at: ts },
                  { id: UUID_REQ_2, ad_id: UUID_AD, buyer_email: "buyer@example.com", status: "pending", requested_at: ts },
                ],
                error: null,
              }),
            };
            return chain;
          }
          return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null }) }) }) };
        }),
      };

      // Page 1 caches under pitch:list:v1:<adId>
      const listP1 = await pitchMod.handleListPitchRequestsEdge(supabaseMock, "adv@example.com", { adId: UUID_AD });
      expect(listP1.status).toBe(200);
      expect(pipelineCalls.some((cmds) => cmds.some((c) => c[0] === "GET" && c[1] === `pitch:list:v1:${UUID_AD}`))).toBe(true);
      expect(pipelineCalls.some((cmds) => cmds.some((c) => c[0] === "SET" && c[1] === `pitch:list:v1:${UUID_AD}`))).toBe(true);

      // Bogus non-empty cursor must NOT hit page-1 cache
      pipelineCalls.length = 0;
      const listBadCursor = await pitchMod.handleListPitchRequestsEdge(supabaseMock, "adv@example.com", {
        adId: UUID_AD,
        cursor: "not-a-cursor!!!",
      });
      expect(listBadCursor.status).toBe(200);
      expect(pipelineCalls.some((cmds) => cmds.some((c) => c[0] === "GET" && c[1] === `pitch:list:v1:${UUID_AD}`))).toBe(false);

      // Cache-HIT strips Web-written `status: 200` property before returning JSON
      const cachedWebShape = JSON.stringify({
        success: true,
        status: 200,
        adTitle: "Cached Widget",
        bookmarkCount: 5,
        pitchRequestCount: 1,
        pendingPitchCount: 1,
        items: [],
        nextCursor: null,
        hasMore: false,
      });
      const rateLimitPath = "../../supabase/functions/_shared/" + "rateLimit.ts";
      const rateLimitMod = await import(rateLimitPath);
      vi.mocked(rateLimitMod.upstashPipeline).mockResolvedValueOnce([{ result: cachedWebShape }] as any);
      const listHit = await pitchMod.handleListPitchRequestsEdge(supabaseMock, "adv@example.com", { adId: UUID_AD });
      expect(listHit.status).toBe(200);
      const hitJson = await listHit.json();
      expect(hitJson.adTitle).toBe("Cached Widget");
      expect("status" in hitJson).toBe(false);

      // Cursor page uses tie-breaking (requested_at, id) filter and returns encoded cursor
      const listP2 = await pitchMod.handleListPitchRequestsEdge(supabaseMock, "adv@example.com", {
        adId: UUID_AD,
        limit: 1,
        cursor: encoded,
      });
      expect(listP2.status).toBe(200);
      const p2Json = await listP2.json();
      expect(appliedOrs).toEqual([
        `requested_at.lt.${ts},and(requested_at.eq.${ts},id.lt.${UUID_REQ_1})`,
      ]);
      expect(appliedOrders).toContainEqual(["requested_at", false]);
      expect(appliedOrders).toContainEqual(["id", false]);
      expect(pitchMod.decodePitchCursorEdge(p2Json.nextCursor)).toEqual({ requestedAt: ts, id: UUID_REQ_1 });

      // Send pitch invalidates pitch:list:v1:<adId>, buyer notif caches, and publishes webhook event
      pipelineCalls.length = 0;
      const sendRes = await pitchMod.handleSendPitchEdge(supabaseMock, "adv@example.com", {
        requestId: UUID_REQ_1,
        message: "Hello from Acme",
      });
      expect(sendRes.status).toBe(200);
      const flatCmds = pipelineCalls.flat();
      expect(flatCmds.some((c) => c[0] === "DEL" && c[1] === `pitch:list:v1:${UUID_AD}`)).toBe(true);
      expect(flatCmds.some((c) => c[0] === "DEL" && c[1] === "notifications:user:buyer@example.com")).toBe(true);
      expect(flatCmds.some((c) => c[0] === "INCR" && c[1] === "notifications:ver:buyer@example.com")).toBe(true);
      expect(flatCmds.some((c) => c[0] === "PUBLISH" && c[1] === "live:notifications")).toBe(true);
    } finally {
      (globalThis as any).Deno = oldDeno;
    }
  });

  it("6. Edge analytics.ts merges ClickHouse counts & live pending deltas without double-counting", async () => {
    const oldDeno = (globalThis as any).Deno;
    (globalThis as any).Deno = { env: { get: () => "" } };
    try {
      const analyticsPath = "../../supabase/functions/campaigns-action/" + "analytics";
      const {
        buildEdgeCampaignAnalyticsPayload,
        fetchEdgeClickHouseDeliveryCounts,
      }: any = await import(/* @vite-ignore */ analyticsPath);

      // Gracefully returns {} when ClickHouse env vars are unset
      expect(await fetchEdgeClickHouseDeliveryCounts([UUID_AD])).toEqual({});

      const now = new Date("2026-12-27T08:00:00.000Z");
      const supabaseMock = {
        rpc: vi.fn(async () => ({
          data: [
            {
              ad_id: UUID_AD,
              stat_date: "2026-12-27",
              views: 10,
              mutual_views: 1,
              clicks: 2,
            },
          ],
          error: null,
        })),
      };

      const res = await buildEdgeCampaignAnalyticsPayload({
        supabase: supabaseMock,
        adIds: [UUID_AD],
        adsQueue: [],
        adsActive: [
          {
            id: UUID_AD,
            impression_count: 10,
            mutual_impression_count: 1,
            mutual_target_count: 3,
            daily_impression_count: 10,
            last_reset_date: "2026-12-27",
            clicks_share: 2,
            total_cost: 1000,
          },
        ],
        clickhouseDeliveryCounts: { [UUID_AD]: 15 },
        pendingImpressionDeltas: { [UUID_AD]: 4 },
        pendingMutualImpressionDeltas: { [UUID_AD]: 5 }, // exceeds remaining mutual cap (2)
        pendingClickDeltas: { [UUID_AD]: { clicks_share: 3 } },
        now,
      });

      // max(effectivePaid(14) + effectiveMutual(3), chViews(15)) = 17
      expect(res.analyticsSummary.totalViews).toBe(17);
      expect(res.analyticsSummary.totalClicks).toBe(5);
      const todayPoint = res.analyticsSeries[res.analyticsSeries.length - 1];
      expect(todayPoint.date).toBe("2026-12-27");
      expect(todayPoint.views).toBe(17);
      expect(todayPoint.clicks).toBe(5);

      // When _pendingMetricsOverlaid is true, paid/mutual/click deltas are NOT double-counted in summary
      const overlaidRes = await buildEdgeCampaignAnalyticsPayload({
        supabase: supabaseMock,
        adIds: [UUID_AD],
        adsQueue: [],
        adsActive: [
          {
            id: UUID_AD,
            _pendingMetricsOverlaid: true,
            impression_count: 14,
            mutual_impression_count: 3,
            mutual_target_count: 3,
            daily_impression_count: 14,
            last_reset_date: "2026-12-27",
            clicks_share: 5,
            total_cost: 1000,
          },
        ],
        clickhouseDeliveryCounts: {},
        pendingImpressionDeltas: { [UUID_AD]: 4 },
        pendingMutualImpressionDeltas: { [UUID_AD]: 2 },
        pendingClickDeltas: { [UUID_AD]: { clicks_share: 3 } },
        now,
      });
      expect(overlaidRes.analyticsSummary.totalViews).toBe(17);
      expect(overlaidRes.analyticsSummary.totalClicks).toBe(5);

      // Mocked ClickHouse fetch handles valid rows, malformed lines, negative/NaN counts, and non-OK responses
      const origFetch = globalThis.fetch;
      (globalThis as any).Deno = {
        env: {
          get: (k: string) =>
            k === "CLICKHOUSE_HOST"
              ? "https://ch.example.com"
              : k === "CLICKHOUSE_PASSWORD"
              ? "secret"
              : "",
        },
      };
      try {
        globalThis.fetch = vi.fn(async () =>
          new Response(
            [
              JSON.stringify({ ad_id: UUID_AD, total_delivered: "42" }),
              "{bad json line",
              JSON.stringify({ ad_id: "neg-ad", total_delivered: -5 }),
              JSON.stringify({ ad_id: "nan-ad", total_delivered: "oops" }),
            ].join("\n"),
            { status: 200 }
          )
        ) as any;
        expect(await fetchEdgeClickHouseDeliveryCounts([UUID_AD])).toEqual({ [UUID_AD]: 42 });

        globalThis.fetch = vi.fn(async () => new Response("error", { status: 503 })) as any;
        expect(await fetchEdgeClickHouseDeliveryCounts([UUID_AD])).toEqual({});
      } finally {
        globalThis.fetch = origFetch;
      }

      // Edge manageBoostAndList.ts caps mutualImps delta at mutual_target_count in applyEdgeLiveOverlays
      const mblSrc = readRepoFile("supabase/functions/campaigns-action/manageBoostAndList.ts");
      expect(mblSrc).toContain("Math.min(rawMutualDelta, Math.max(0, mutualTargetCount - baseMutual))");
    } finally {
      (globalThis as any).Deno = oldDeno;
    }
  });
});
