import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function makeSyncReq(url: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(url, {
    method: "GET",
    headers,
  });
}

describe("Recommendation #25: Remove WAL postgres_changes, consolidated ETag /api/sync, and stop eager preloads", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // =========================================================================
  // 1. ZERO WAL postgres_changes IN useViewerProfile & HOT PATHS
  // =========================================================================
  describe("1. Zero Supabase WAL postgres_changes", () => {
    it("removes postgres_changes from useViewerProfile.ts and uses Broadcast + subscribeAppSync", () => {
      const src = readRepoFile("lib/hooks/useViewerProfile.ts");
      expect(src).not.toMatch(/\.on\(\s*["']postgres_changes["']/);
      expect(src).toContain('"broadcast"');
      expect(src).toContain("balance_update");
      expect(src).toContain("profile_update");
      expect(src).toContain("subscribeAppSync");
    });

    it("leaves zero .on('postgres_changes') listeners across lib/hooks, components, and app", () => {
      const roots = ["lib/hooks", "components", "app"];
      const offenders: string[] = [];
      const walk = (dir: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (/\.(ts|tsx)$/.test(entry.name)) {
            const text = fs.readFileSync(full, "utf8");
            if (/\.on\(\s*["']postgres_changes["']/.test(text)) {
              offenders.push(path.relative(REPO_ROOT, full));
            }
          }
        }
      };
      for (const r of roots) walk(path.join(REPO_ROOT, r));
      expect(offenders).toEqual([]);
    });
  });

  // =========================================================================
  // 2. GET /api/sync ENDPOINT
  // =========================================================================
  describe("2. GET /api/sync consolidated ETag endpoint", () => {
    function setupSyncMocks(opts?: {
      email?: string | null;
      blocked?: Record<string, unknown> | null;
      deactivated?: boolean;
      rateLimitAllowed?: boolean;
      cachedProfile?: Record<string, unknown> | null;
      bookmarkSummary?: Record<string, unknown>;
      bookmarkThrows?: boolean;
      redisMap?: Record<string, string>;
      cachedCampaigns?: Record<string, unknown> | null;
      withdrawalsError?: boolean;
      notifCount?: number;
      globalAnnouncements?: Array<Record<string, unknown>>;
      readAnnouncementIds?: string[];
      pendingPayoutsCount?: number;
    }) {
      const redisMap = new Map<string, string>(Object.entries(opts?.redisMap || {}));
      const mockDb = {
        from: vi.fn((table: string) => {
          const b: any = {
            select: vi.fn(() => b),
            eq: vi.fn(() => b),
            is: vi.fn(() => b),
            in: vi.fn(() => b),
            gte: vi.fn(() => b),
            order: vi.fn(() => b),
            limit: vi.fn(() => b),
            maybeSingle: vi.fn(async () => ({
              data: opts?.cachedProfile ?? {
                email: opts?.email ?? "alice@paayh.com",
                balance: 1500,
                withdrawal: 200,
                monetization_clicks: 520,
                monetized: true,
                has_cancelled_monetization: false,
                mutual_count: 12,
                atw_tier: "ATW2",
                is_career: false,
                is_affiliate: false,
                affiliate_role: null,
                is_agent: true,
                referral_code: "REF1",
                suspended_until: null,
                ad_account_status: "active",
                created_at: "2026-01-01T00:00:00.000Z",
                lastUpdated: "2026-12-01T00:00:00.000Z",
              },
              error: null,
            })),
            then: (resolve: any) => {
              if (table === "withdrawals") {
                return resolve(
                  opts?.withdrawalsError
                    ? { count: null, error: { message: "withdrawals timeout" } }
                    : { count: opts?.pendingPayoutsCount ?? 1, error: null }
                );
              }
              if (table === "notifications") {
                return resolve({ count: opts?.notifCount ?? 3, error: null });
              }
              if (table === "global_announcements") {
                return resolve({ data: opts?.globalAnnouncements ?? [], error: null });
              }
              if (table === "read_announcements") {
                return resolve({
                  data: (opts?.readAnnouncementIds ?? []).map((id) => ({ announcement_id: id })),
                  error: null,
                });
              }
              return resolve({ count: 2, error: null });
            },
          };
          return b;
        }),
      };

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => opts?.email ?? null),
        getAuthenticatedEmailWithBlockInfo: vi.fn(async () => ({
          email: opts?.blocked ? null : (opts?.email ?? null),
          blocked: opts?.blocked ?? null,
        })),
        isEmailDeactivated: vi.fn(async () => Boolean(opts?.deactivated)),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () =>
          opts?.rateLimitAllowed === false
            ? {
                allowed: false,
                response: new Response(JSON.stringify({ error: "Too many requests" }), {
                  status: 429,
                  headers: { "Retry-After": "30", "Content-Type": "application/json" },
                }),
              }
            : { allowed: true }
        ),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: mockDb,
        supabaseReadOnly: mockDb,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (key: string) => redisMap.get(key) ?? null),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn(async () => opts?.cachedProfile ?? null),
        getCachedUserCampaigns: vi.fn(async () => opts?.cachedCampaigns ?? null),
        invalidateCachedProfile: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
        getBookmarkSummaryForUser: vi.fn(async () => {
          if (opts?.bookmarkThrows) throw new Error("bookmark db down");
          return (
            opts?.bookmarkSummary ?? {
              unreadCount: 4,
              totalBookmarks: 50000,
              version: 1,
              updatedAt: 1700000000,
              // Even if upstream ever included an array, /api/sync MUST strip it
              bookmarkedAdIds: ["id-1", "id-2"],
              bookmarkedMap: { "id-1": true },
            }
          );
        }),
      }));
      return { mockDb };
    }

    it("returns 401 when unauthenticated", async () => {
      setupSyncMocks({ email: null });
      const { GET } = await import("../../app/api/sync/route");
      const res = await GET(makeSyncReq("http://localhost/api/sync"));
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("private, no-cache, must-revalidate");
    });

    it("returns 403 ACCOUNT_BLOCKED for blocked accounts", async () => {
      setupSyncMocks({
        email: "blocked@paayh.com",
        blocked: { blockType: "permanent", message: "Suspended" },
      });
      const { GET } = await import("../../app/api/sync/route");
      const res = await GET(makeSyncReq("http://localhost/api/sync"));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe("ACCOUNT_BLOCKED");
      expect(body.blocked).toBe(true);
    });

    it("returns 403 deactivated for permanently deactivated accounts", async () => {
      setupSyncMocks({ email: "gone@paayh.com", deactivated: true });
      const { GET } = await import("../../app/api/sync/route");
      const res = await GET(makeSyncReq("http://localhost/api/sync"));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.deactivated).toBe(true);
    });

    it("returns 403 deactivated when cached profile has ad_account_status=deactivated", async () => {
      setupSyncMocks({
        email: "stale@paayh.com",
        cachedProfile: { email: "stale@paayh.com", ad_account_status: "deactivated" },
      });
      const { GET } = await import("../../app/api/sync/route");
      const res = await GET(makeSyncReq("http://localhost/api/sync"));
      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.deactivated).toBe(true);
    });

    it("returns 429 when rate limited", async () => {
      setupSyncMocks({ email: "alice@paayh.com", rateLimitAllowed: false });
      const { GET } = await import("../../app/api/sync/route");
      const res = await GET(makeSyncReq("http://localhost/api/sync"));
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("30");
    });

    it("returns 400 on invalid ?sections= allowlist", async () => {
      setupSyncMocks({ email: "alice@paayh.com" });
      const { GET } = await import("../../app/api/sync/route");
      const res = await GET(makeSyncReq("http://localhost/api/sync?sections=bogus,nope"));
      expect(res.status).toBe(400);
    });

    it("returns compact digest (no bookmark ID arrays), weak ETag, Cache-Control, and 304 on If-None-Match", async () => {
      setupSyncMocks({
        email: "alice@paayh.com",
        redisMap: {
          "highlights:v4:ver": "42",
          "notifications:ver:alice@paayh.com": "7",
          "notifications:global_announcements:ver:v1": "3",
          "user:live_clicks:v2:alice@paayh.com": "555",
          "user:frozen:alice@paayh.com": "false",
          "system:transfers_paused": "false",
          "system:readonly_lockdown": "false",
        },
        cachedCampaigns: {
          adsQueue: [{ id: "q1" }],
          adsActive: [{ id: "a1" }, { id: "a2" }],
          highlightsQueue: [],
          highlightsActive: [{ id: "h1" }],
        },
      });
      const { GET } = await import("../../app/api/sync/route");

      const res1 = await GET(makeSyncReq("http://localhost/api/sync"));
      expect(res1.status).toBe(200);
      expect(res1.headers.get("cache-control")).toBe("private, no-cache, must-revalidate");
      expect(res1.headers.get("vary")).toContain("Cookie");
      const etag = res1.headers.get("etag");
      expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);

      const body = await res1.json();
      expect(body.email).toBe("alice@paayh.com");
      expect(body.profile.monetization_clicks).toBe(555);
      expect(body.notifications).toEqual({ unreadCount: 3, version: "7:3" });
      expect(body.bookmarks).toEqual({
        unreadCount: 4,
        totalBookmarks: 50000,
        version: 1,
        updatedAt: 1700000000,
      });
      // MUST NEVER leak 50k bookmark arrays
      expect(body.bookmarks.bookmarkedAdIds).toBeUndefined();
      expect(body.bookmarks.bookmarkedMap).toBeUndefined();
      expect(body.campaigns).toEqual({
        queueCount: 1,
        activeCount: 2,
        highlightsQueueCount: 0,
        highlightsActiveCount: 1,
        totalCount: 4,
        version: "1:2:0:1",
      });
      expect(body.highlights).toEqual({ version: "42" });
      expect(body.security).toEqual({
        frozen: false,
        transfersPaused: false,
        readonlyLockdown: false,
      });

      const res2 = await GET(
        makeSyncReq("http://localhost/api/sync", { "if-none-match": etag! })
      );
      expect(res2.status).toBe(304);
      expect(res2.headers.get("etag")).toBe(etag);
      expect(res2.headers.get("cache-control")).toBe("private, no-cache, must-revalidate");
    });

    it("normalizes ?sections= order so ETag is invariant and supports cheap subsets", async () => {
      setupSyncMocks({
        email: "alice@paayh.com",
        redisMap: { "highlights:v4:ver": "9" },
      });
      const { GET } = await import("../../app/api/sync/route");
      const r1 = await GET(makeSyncReq("http://localhost/api/sync?sections=security,highlights"));
      const r2 = await GET(makeSyncReq("http://localhost/api/sync?sections=highlights,security"));
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r1.headers.get("etag")).toBe(r2.headers.get("etag"));
      const j = await r1.json();
      expect(j.sections).toEqual(["highlights", "security"]);
      expect(j.profile).toBeUndefined();
      expect(j.bookmarks).toBeUndefined();
    });

    it("degrades gracefully when one optional section fails and does not return 304", async () => {
      setupSyncMocks({
        email: "alice@paayh.com",
        bookmarkThrows: true,
        redisMap: { "highlights:v4:ver": "12" },
      });
      const { GET } = await import("../../app/api/sync/route");
      const r1 = await GET(makeSyncReq("http://localhost/api/sync"));
      expect(r1.status).toBe(200);
      expect(r1.headers.get("x-sync-degraded")).toContain("bookmarks");
      const j = await r1.json();
      expect(j.degraded).toContain("bookmarks");
      expect(j.highlights).toEqual({ version: "12" });
      const etag = r1.headers.get("etag")!;

      const r2 = await GET(makeSyncReq("http://localhost/api/sync", { "if-none-match": etag }));
      // Must NOT serve 304 for a degraded payload
      expect(r2.status).toBe(200);
    });

    it("produces distinct ETags and payloads across different users", async () => {
      setupSyncMocks({ email: "alice@paayh.com", redisMap: { "highlights:v4:ver": "5" } });
      const mod1 = await import("../../app/api/sync/route");
      const rA = await mod1.GET(makeSyncReq("http://localhost/api/sync"));
      const etagA = rA.headers.get("etag");

      vi.resetModules();
      setupSyncMocks({ email: "bob@paayh.com", redisMap: { "highlights:v4:ver": "5" } });
      const mod2 = await import("../../app/api/sync/route");
      const rB = await mod2.GET(makeSyncReq("http://localhost/api/sync"));
      const etagB = rB.headers.get("etag");

      expect(etagA).not.toBe(etagB);
      expect((await rB.json()).email).toBe("bob@paayh.com");
    });

    it("counts unread global_announcements on cold Redis miss (no oscillation) and falls back to active suspended_until when Redis cooldown expired", async () => {
      const futureSuspended = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      const expiredCooldown = new Date(Date.now() - 5 * 60 * 1000).toISOString();
      setupSyncMocks({
        email: "alice@paayh.com",
        notifCount: 1,
        globalAnnouncements: [
          { id: "ga-unread", target: "all", created_at: new Date().toISOString() },
          { id: "ga-read", target: "all", created_at: new Date().toISOString() },
          { id: "ga-unmon-only", target: "unmonetized", created_at: new Date().toISOString() },
        ],
        readAnnouncementIds: ["ga-read"],
        cachedProfile: {
          email: "alice@paayh.com",
          balance: 1500,
          withdrawal: 0,
          monetization_clicks: 520,
          monetized: true,
          has_cancelled_monetization: false,
          mutual_count: 10,
          atw_tier: "ATW2",
          is_career: false,
          is_affiliate: false,
          affiliate_role: null,
          is_agent: false,
          referral_code: null,
          suspended_until: futureSuspended,
          ad_account_status: "active",
          created_at: "2026-01-01T00:00:00.000Z",
          lastUpdated: "2026-12-01T00:00:00.000Z",
        },
        redisMap: {
          [`user:cooldown:alice@paayh.com`]: JSON.stringify({
            cooldownUntil: expiredCooldown,
            cooldownType: "pacing_15m",
          }),
        },
      });
      const { GET } = await import("../../app/api/sync/route");
      const res = await GET(makeSyncReq("http://localhost/api/sync"));
      expect(res.status).toBe(200);
      const body = await res.json();
      // 1 private + 1 unread matching global announcement (ga-unread only)
      expect(body.notifications.unreadCount).toBe(2);
      // Expired Redis cooldown must NOT mask active DB suspended_until
      expect(body.profile.cooldown_until).toBe(futureSuspended);
      expect(body.profile.cooldown_type).toBe("review_hours");
    });
  });

  // =========================================================================
  // 3. CLIENT SYNC COORDINATOR
  // =========================================================================
  describe("3. Client sync coordinator", () => {
    function installBrowserStub(hidden = false) {
      const winListeners = new Map<string, Set<() => void>>();
      const docListeners = new Map<string, Set<() => void>>();
      const docObj = {
        hidden,
        visibilityState: hidden ? "hidden" : "visible",
        addEventListener: (ev: string, fn: () => void) => {
          if (!docListeners.has(ev)) docListeners.set(ev, new Set());
          docListeners.get(ev)!.add(fn);
        },
        removeEventListener: (ev: string, fn: () => void) => {
          docListeners.get(ev)?.delete(fn);
        },
        setHidden(next: boolean) {
          docObj.hidden = next;
          docObj.visibilityState = next ? "hidden" : "visible";
          docListeners.get("visibilitychange")?.forEach((fn) => fn());
        },
      };
      const winObj = {
        addEventListener: (ev: string, fn: () => void) => {
          if (!winListeners.has(ev)) winListeners.set(ev, new Set());
          winListeners.get(ev)!.add(fn);
        },
        removeEventListener: (ev: string, fn: () => void) => {
          winListeners.get(ev)?.delete(fn);
        },
      };
      vi.stubGlobal("window", winObj);
      vi.stubGlobal("document", docObj);
      return { docObj };
    }

    it("computes jittered delays within ±20% (not fixed intervals)", async () => {
      const mod = await import("@/lib/sync/clientSyncCoordinator");
      expect(mod.computeJitteredSyncDelayMs(60_000, 0.2, () => 0)).toBe(48_000);
      expect(mod.computeJitteredSyncDelayMs(60_000, 0.2, () => 0.5)).toBe(60_000);
      expect(mod.computeJitteredSyncDelayMs(60_000, 0.2, () => 1)).toBe(72_000);

      const src = readRepoFile("lib/sync/clientSyncCoordinator.ts");
      expect(src).not.toContain("setInterval(");
      expect(src).toContain("setTimeout(");
    });

    it("ref-counts 5 subscribers into 1 HTTP request, fans out updates, and sends If-None-Match", async () => {
      vi.useFakeTimers();
      installBrowserStub(false);
      const calls: Array<{ url: string; ifNoneMatch?: string }> = [];
      let callCount = 0;

      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init?: RequestInit) => {
          callCount += 1;
          const headers = (init?.headers || {}) as Record<string, string>;
          calls.push({ url, ifNoneMatch: headers["If-None-Match"] });
          if (callCount === 1) {
            return new Response(
              JSON.stringify({
                email: "alice@paayh.com",
                sections: ["highlights"],
                highlights: { version: "10" },
              }),
              {
                status: 200,
                headers: {
                  "Content-Type": "application/json",
                  ETag: 'W/"etag-v1"',
                },
              }
            );
          }
          return new Response(null, {
            status: 304,
            headers: { ETag: 'W/"etag-v1"' },
          });
        })
      );

      const coord = await import("@/lib/sync/clientSyncCoordinator");
      coord.clearClientSyncState();
      coord.__configureClientSyncForTests({
        baseIntervalMs: 10_000,
        jitterFraction: 0.2,
        initialDelayMs: 500,
        randomFn: () => 0.5,
      });

      const received: Array<{ status: number; ver?: string }> = [];
      const unsubs = [1, 2, 3, 4, 5].map((i) =>
        coord.subscribeAppSync("alice@paayh.com", (payload, meta) => {
          // One throwing subscriber must not break fan-out to the rest
          if (i === 2) throw new Error("boom");
          received.push({ status: meta.status, ver: payload.highlights?.version });
        })
      );

      await vi.advanceTimersByTimeAsync(600);
      expect(calls).toHaveLength(1);
      expect(calls[0].ifNoneMatch).toBeUndefined();
      // 4 healthy subscribers received the 200 snapshot
      expect(received.filter((r) => r.status === 200)).toHaveLength(4);

      // Next jittered poll sends If-None-Match and receives 304
      await vi.advanceTimersByTimeAsync(10_500);
      expect(calls).toHaveLength(2);
      expect(calls[1].ifNoneMatch).toBe('W/"etag-v1"');
      expect(received.filter((r) => r.status === 304)).toHaveLength(4);

      unsubs.forEach((u) => u());
      coord.clearClientSyncState();
    });

    it("clears ETag and cached state when switching viewer emails (Rec #22 isolation)", async () => {
      vi.useFakeTimers();
      installBrowserStub(false);
      const seenHeaders: Array<string | undefined> = [];

      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          const headers = (init?.headers || {}) as Record<string, string>;
          seenHeaders.push(headers["If-None-Match"]);
          const isAlice = seenHeaders.length === 1;
          return new Response(
            JSON.stringify({
              email: isAlice ? "alice@paayh.com" : "bob@paayh.com",
              sections: ["highlights"],
              highlights: { version: isAlice ? "1" : "2" },
            }),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                ETag: isAlice ? 'W/"alice-etag"' : 'W/"bob-etag"',
              },
            }
          );
        })
      );

      const coord = await import("@/lib/sync/clientSyncCoordinator");
      coord.clearClientSyncState();
      coord.__configureClientSyncForTests({ initialDelayMs: 100, randomFn: () => 0.5 });

      const unsubAlice = coord.subscribeAppSync("alice@paayh.com", () => {});
      await vi.advanceTimersByTimeAsync(400);
      expect(coord.getClientSyncDebugState().lastEtag).toBe('W/"alice-etag"');

      const bobSeen: string[] = [];
      const unsubBob = coord.subscribeAppSync("bob@paayh.com", (p) => {
        bobSeen.push(p.email);
      });
      // Must have cleared Alice's ETag and snapshot immediately
      expect(coord.getClientSyncDebugState().lastEtag).toBeNull();
      expect(bobSeen).toEqual([]);

      await vi.advanceTimersByTimeAsync(400);
      expect(seenHeaders[1]).toBeUndefined();
      expect(bobSeen).toEqual(["bob@paayh.com"]);

      unsubAlice();
      unsubBob();
      coord.clearClientSyncState();
    });

    it("pauses when document.hidden is true and respects exponential backoff + Retry-After on 429/5xx", async () => {
      vi.useFakeTimers();
      const { docObj } = installBrowserStub(true);
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ error: "rate limited" }), {
          status: 429,
          headers: { "Retry-After": "120" },
        })
      );
      vi.stubGlobal("fetch", fetchMock);

      const coord = await import("@/lib/sync/clientSyncCoordinator");
      coord.clearClientSyncState();
      coord.__configureClientSyncForTests({
        baseIntervalMs: 10_000,
        initialDelayMs: 100,
        visibilityStaleMs: 1_000,
        randomFn: () => 0.5,
      });

      const unsub = coord.subscribeAppSync("alice@paayh.com", () => {});
      await vi.advanceTimersByTimeAsync(30_000);
      // Zero requests while hidden
      expect(fetchMock).toHaveBeenCalledTimes(0);

      // Become visible -> triggers single sync -> gets 429 Retry-After: 120s
      docObj.setHidden(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(coord.getClientSyncDebugState().consecutiveFailures).toBe(1);
      expect(coord.getClientSyncDebugState().nextAllowedAtMs).toBeGreaterThan(Date.now() + 100_000);

      // During backoff window, no retry fires
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Also verify 5xx exponential backoff helper
      expect(coord.parseRetryAfterMs("45")).toBe(45_000);
      expect(coord.parseRetryAfterMs("9999")).toBe(300_000);

      unsub();
      coord.clearClientSyncState();
    });
  });

  // =========================================================================
  // 4. STOP EAGER CHUNK + PAYMENT HISTORY PRELOAD IN useLoggedInNavigation
  // =========================================================================
  describe("4. No eager mount-time preloads in useLoggedInNavigation.ts", () => {
    it("removes all 9 eager route chunk imports and eager /api/payments/history?type=all fetch", () => {
      const navSrc = readRepoFile("app/user/logged-in/_components/useLoggedInNavigation.ts");
      const forbiddenChunks = [
        '@/components/Ad/page',
        '@/components/Monetize/page',
        '@/components/MyAds/page',
        '@/components/MyNews/page',
        '@/components/News/page',
        '@/components/Statement/page',
        '@/components/Analytics/ClientAnalyticsPage',
        '@/components/Update/page',
        '@/components/Deactivate/page',
      ];
      for (const chunk of forbiddenChunks) {
        expect(navSrc).not.toContain(chunk);
      }
      expect(navSrc).not.toContain("/api/payments/history?type=all");
      expect(navSrc).not.toContain("requestIdleCallback");
      expect(navSrc).not.toContain("warmIdleResources");
      // On-intent campaignsClient import stays gated to campaign tabs
      expect(navSrc).toContain('import("@/lib/campaignsClient")');
      expect(navSrc).toContain('activeTab === "myads" || activeTab === "adPage" || activeTab === "news"');
    });

    it("wires dashboard/wallet/campaigns/highlights hooks to subscribeAppSync with zero polling setInterval", () => {
      const stripComments = (src: string) =>
        src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

      const dashSync = readRepoFile("components/DashboardClient/useDashboardSync.ts");
      const wallet = readRepoFile("lib/hooks/useWallet.ts");
      const campaigns = readRepoFile("lib/hooks/useCampaigns.ts");
      const highlights = readRepoFile("lib/hooks/useFeedHighlights.ts");
      const logout = readRepoFile("lib/utils/clientLogout.ts");

      expect(dashSync).toContain("subscribeAppSync");
      expect(stripComments(dashSync)).not.toMatch(/\bsetInterval\s*\(/);
      expect(stripComments(dashSync)).not.toContain('addEventListener("focus"');
      expect(dashSync).toContain("data.lastUpdated ?? prev.lastUpdated");
      expect(wallet).toContain("subscribeAppSync");
      expect(wallet).toContain("isExplicitlyDisabledMonetized");
      expect(stripComments(wallet)).not.toMatch(/\bsetInterval\s*\(/);
      expect(campaigns).toContain("subscribeAppSync");
      expect(stripComments(campaigns)).not.toMatch(/\bsetInterval\s*\(/);
      expect(highlights).toContain("subscribeAppSync");
      expect(logout).toContain("clearClientSyncState()");
    });

    it("updates cooldown_until/cooldown_type and clears suspended_until on explicit null in applyRealtimeUserRowUpdate", async () => {
      const { applyRealtimeUserRowUpdate } = await import(
        "@/lib/hooks/viewerProfile/profileStateReducers"
      );
      const prev = {
        email: "alice@paayh.com",
        balance: 500,
        monetization_clicks: 100,
        mutual_count: 2,
        mutuals: [],
        monetized: false,
        suspended_until: "2026-12-24T20:00:00.000Z",
        cooldown_until: "2026-12-24T18:00:00.000Z",
        cooldown_type: "pacing_15m" as const,
      };
      // Omitted fields in partial broadcast preserve existing values
      const afterPartial = applyRealtimeUserRowUpdate(prev, "alice@paayh.com", { balance: 600 });
      expect(afterPartial?.suspended_until).toBe("2026-12-24T20:00:00.000Z");
      expect(afterPartial?.cooldown_until).toBe("2026-12-24T18:00:00.000Z");
      expect(afterPartial?.cooldown_type).toBe("pacing_15m");

      // Explicit nulls from /api/sync clear lifted suspension/cooldown
      const afterSyncClear = applyRealtimeUserRowUpdate(prev, "alice@paayh.com", {
        balance: 600,
        suspended_until: null,
        cooldown_until: null,
        cooldown_type: null,
      });
      expect(afterSyncClear?.suspended_until).toBeNull();
      expect(afterSyncClear?.cooldown_until).toBeNull();
      expect(afterSyncClear?.cooldown_type).toBeNull();

      // Explicit new cooldown updates state
      const afterSyncSet = applyRealtimeUserRowUpdate(afterSyncClear, "alice@paayh.com", {
        cooldown_until: "2026-12-24T22:00:00.000Z",
        cooldown_type: "review_hours",
      });
      expect(afterSyncSet?.cooldown_until).toBe("2026-12-24T22:00:00.000Z");
      expect(afterSyncSet?.cooldown_type).toBe("review_hours");
    });
  });

  // =========================================================================
  // 5. SUPABASE EDGE sync_state PARITY & STRICT TS TRANSPILE
  // =========================================================================
  describe("5. Edge user-action sync_state parity", () => {
    it("registers sync_state in ALLOWED_USER_ACTIONS and USER_READ_OR_SIGNOUT_ACTIONS and uses ad_bookmarks", () => {
      const idxSrc = readRepoFile("supabase/functions/user-action/index.ts");
      const syncSrc = readRepoFile("supabase/functions/user-action/syncState.ts");

      expect(idxSrc).toContain('"sync_state"');
      expect(idxSrc).toContain("handleGetSyncStateEdge");
      expect(syncSrc).toContain("ad_bookmarks");
      expect(syncSrc).not.toContain("bookmarked_ads");
      expect(syncSrc).toContain("bookmark:summary:");
      expect(syncSrc).toContain("highlights:v4:ver");
      expect(syncSrc).toContain("private, no-cache, must-revalidate");
    });

    it("transpiles Edge syncState.ts and user-action/index.ts cleanly with strict TS", () => {
      for (const rel of [
        "supabase/functions/user-action/syncState.ts",
        "supabase/functions/user-action/index.ts",
      ]) {
        const src = readRepoFile(rel);
        const result = ts.transpileModule(src, {
          compilerOptions: {
            target: ts.ScriptTarget.ES2022,
            module: ts.ModuleKind.ESNext,
            strict: true,
          },
          reportDiagnostics: true,
          fileName: rel,
        });
        expect(result.diagnostics || []).toEqual([]);
      }
    });

    it("executes handleGetSyncStateEdge for compact digest, ETag/304 (header & body), 400 invalid sections, 403 deactivated, and partial degradation", async () => {
      vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
        corsHeaders: { "Access-Control-Allow-Origin": "https://paayh.com" },
        errorResponse: (msg: string, status = 400, extra: Record<string, unknown> = {}) =>
          new Response(JSON.stringify({ error: msg, ...extra }), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
      }));
      vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
        upstashPipeline: vi.fn(async (cmds: Array<Array<string | number>>) =>
          cmds.map((cmd) => {
            const key = String(cmd[1] || "");
            if (key.startsWith("bookmark:summary:")) {
              return {
                result: JSON.stringify({
                  unreadCount: 2,
                  totalBookmarks: 50000,
                  version: 1,
                  updatedAt: 1700000000,
                  bookmarkedAdIds: ["should-never-leak"],
                }),
              };
            }
            if (key === "highlights:v4:ver") return { result: "19" };
            if (key.startsWith("notifications:ver:")) return { result: "5" };
            if (key === "notifications:global_announcements:ver:v1") return { result: "2" };
            if (key.startsWith("user:live_clicks:v2:")) return { result: "510" };
            if (key.startsWith("user:campaigns:")) {
              return {
                result: JSON.stringify({
                  __rawCampaignCacheV2: true,
                  base: {
                    adsQueue: [{ id: "q1" }],
                    adsActive: [{ id: "a1" }, { id: "a2" }],
                    highlightsQueue: [],
                    highlightsActive: [{ id: "h1" }],
                  },
                }),
              };
            }
            if (key.startsWith("user:cooldown:")) {
              return {
                result: JSON.stringify({
                  cooldownUntil: new Date(Date.now() - 60_000).toISOString(),
                  cooldownType: "pacing_15m",
                }),
              };
            }
            return { result: null };
          })
        ),
      }));

      const futureSuspendedEdge = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
      const queriedTables: string[] = [];
      const makeEdgeDb = (opts?: {
        deactivated?: boolean;
        withdrawalsErr?: boolean;
        globalAnnErr?: boolean;
        suspendedUntil?: string | null;
      }) => ({
        from: vi.fn((table: string) => {
          queriedTables.push(table);
          const b: any = {
            select: vi.fn(() => b),
            eq: vi.fn(() => b),
            is: vi.fn(() => b),
            in: vi.fn(() => b),
            gte: vi.fn(() => b),
            order: vi.fn(() => b),
            limit: vi.fn(() => b),
            maybeSingle: vi.fn(async () => ({
              data: {
                email: "edge@paayh.com",
                balance: 900,
                withdrawal: 100,
                monetization_clicks: 500,
                monetized: true,
                has_cancelled_monetization: false,
                mutual_count: 5,
                atw_tier: "ATW2",
                is_career: false,
                is_affiliate: false,
                affiliate_role: null,
                is_agent: false,
                referral_code: null,
                suspended_until: opts?.suspendedUntil ?? null,
                ad_account_status: opts?.deactivated ? "deactivated" : "active",
                created_at: "2026-01-01T00:00:00.000Z",
                lastUpdated: "2026-12-01T00:00:00.000Z",
              },
              error: null,
            })),
            then: (resolve: any) => {
              if (table === "withdrawals" && opts?.withdrawalsErr) {
                return resolve({ count: null, error: { message: "db error" } });
              }
              if (table === "global_announcements") {
                return resolve(
                  opts?.globalAnnErr
                    ? { data: null, error: { message: "ann timeout" } }
                    : {
                        data: [
                          { id: "ga-edge-1", target: "all", created_at: new Date().toISOString() },
                          { id: "ga-edge-read", target: "all", created_at: new Date().toISOString() },
                        ],
                        error: null,
                      }
                );
              }
              if (table === "read_announcements") {
                return resolve({ data: [{ announcement_id: "ga-edge-read" }], error: null });
              }
              return resolve({ count: 1, error: null });
            },
          };
          return b;
        }),
      });

      const edgeSyncSpec = [
        "..",
        "..",
        "supabase",
        "functions",
        "user-action",
        "syncState",
      ].join("/");
      const { handleGetSyncStateEdge } = (await import(
        /* @vite-ignore */ edgeSyncSpec
      )) as {
        handleGetSyncStateEdge: (
          supabase: unknown,
          cleanEmail: string,
          req: Request,
          body: Record<string, unknown>
        ) => Promise<Response>;
      };

      // 1) Invalid sections -> 400
      const badRes = await handleGetSyncStateEdge(
        makeEdgeDb(),
        "edge@paayh.com",
        new Request("https://edge.local/user-action"),
        { sections: "invalid_only" }
      );
      expect(badRes.status).toBe(400);

      // 2) Deactivated account -> 403
      const deactRes = await handleGetSyncStateEdge(
        makeEdgeDb({ deactivated: true }),
        "edge@paayh.com",
        new Request("https://edge.local/user-action"),
        {}
      );
      expect(deactRes.status).toBe(403);
      expect((await deactRes.json()).deactivated).toBe(true);

      // 3) Happy path -> compact 200 + ETag (reusing warm Redis user:campaigns cache & counting unread global announcement)
      queriedTables.length = 0;
      const okRes = await handleGetSyncStateEdge(
        makeEdgeDb(),
        "edge@paayh.com",
        new Request("https://edge.local/user-action"),
        {}
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("cache-control")).toBe("private, no-cache, must-revalidate");
      const etag = okRes.headers.get("etag");
      expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
      const data = await okRes.json();
      expect(data.profile.monetization_clicks).toBe(510);
      expect(data.bookmarks.totalBookmarks).toBe(50000);
      expect(data.bookmarks.bookmarkedAdIds).toBeUndefined();
      expect(data.highlights).toEqual({ version: "19" });
      // 1 private + 1 unread global announcement (ga-edge-1)
      expect(data.notifications).toEqual({ unreadCount: 2, version: "5:2" });
      // Campaigns digest served from warm Redis cache (0 DB queries to adds/addsactive/news/newsactive)
      expect(data.campaigns).toEqual({
        queueCount: 1,
        activeCount: 2,
        highlightsQueueCount: 0,
        highlightsActiveCount: 1,
        totalCount: 4,
        version: "1:2:0:1",
      });
      expect(queriedTables).not.toContain("adds");
      expect(queriedTables).not.toContain("addsactive");
      expect(queriedTables).not.toContain("news");
      expect(queriedTables).not.toContain("newsactive");

      // 3b) Expired Redis cooldown does not mask active suspended_until
      const suspRes = await handleGetSyncStateEdge(
        makeEdgeDb({ suspendedUntil: futureSuspendedEdge }),
        "edge@paayh.com",
        new Request("https://edge.local/user-action"),
        {}
      );
      const suspData = await suspRes.json();
      expect(suspData.profile.cooldown_until).toBe(futureSuspendedEdge);
      expect(suspData.profile.cooldown_type).toBe("review_hours");

      // 3c) global_announcements DB error marks notifications degraded (never silently drops unread count)
      const annDegRes = await handleGetSyncStateEdge(
        makeEdgeDb({ globalAnnErr: true }),
        "edge@paayh.com",
        new Request("https://edge.local/user-action"),
        {}
      );
      expect(annDegRes.headers.get("x-sync-degraded")).toContain("notifications");
      expect((await annDegRes.json()).degraded).toContain("notifications");

      // 4) Matching If-None-Match header -> 304
      const notModHdr = await handleGetSyncStateEdge(
        makeEdgeDb(),
        "edge@paayh.com",
        new Request("https://edge.local/user-action", {
          headers: { "if-none-match": etag! },
        }),
        {}
      );
      expect(notModHdr.status).toBe(304);

      // 5) Matching body.ifNoneMatch -> 304
      const notModBody = await handleGetSyncStateEdge(
        makeEdgeDb(),
        "edge@paayh.com",
        new Request("https://edge.local/user-action"),
        { ifNoneMatch: etag! }
      );
      expect(notModBody.status).toBe(304);

      // 6) Partial section failure -> 200 with X-Sync-Degraded and NO 304
      const degRes = await handleGetSyncStateEdge(
        makeEdgeDb({ withdrawalsErr: true }),
        "edge@paayh.com",
        new Request("https://edge.local/user-action", {
          headers: { "if-none-match": etag! },
        }),
        {}
      );
      expect(degRes.status).toBe(200);
      expect(degRes.headers.get("x-sync-degraded")).toContain("wallet");
      expect((await degRes.json()).degraded).toContain("wallet");
    });
  });
});
