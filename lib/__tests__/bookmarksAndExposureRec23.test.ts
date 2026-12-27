import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

const REPO_ROOT = process.cwd();
const MOBILE_ROOT = "C:\\Users\\USER\\Desktop\\xea-mobile";

function readFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(String(key), String(value));
    },
  };
}

describe("Recommendation #23: BookmarksFeed, Nudge, Highlight Exposure & Compact bookmark:summary", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("1. BookmarksFeed virtualization, concurrency-safe rollback, multi-item removal & advertiser block", () => {
    it("wires @tanstack/react-virtual, AbortController + sequence counter on xea:bookmark-mutated, and removingIds Set", () => {
      const src = readFile("components/Feed/BookmarksFeed.tsx");

      // Virtualization matching Feed/page.tsx
      expect(src).toContain('from "@tanstack/react-virtual"');
      expect(src).toContain("useVirtualizer(");
      expect(src).toContain("parentRef.current?.parentElement || null");
      expect(src).toContain("virtualizer.measureElement");
      expect(src).toContain("overscan: 3");
      expect(src).toContain("--grid-height");
      expect(src).toContain("--row-y");
      expect(src).toContain("--row-z");

      // Preserves infinite-scroll sentinel, states & poll/mutual listeners
      expect(src).toContain("IntersectionObserver");
      expect(src).toContain("BookmarksLoadMoreFooter");
      expect(src).toContain("Action Required!");
      expect(src).toContain("xea:ad-poll-voted");
      expect(src).toContain("xea:mutual-added");

      // Request cancellation & generation guard for xea:bookmark-mutated reloads
      expect(src).toContain("loadSeqRef");
      expect(src).toContain("new AbortController()");
      expect(src).toContain("loadAbortRef.current?.abort()");
      expect(src).toContain("loadMoreAbortRef.current?.abort()");
      expect(src).toContain('window.addEventListener("xea:bookmark-mutated"');
      expect(src).toContain("removingIdsRef.current.has(idStr)");
      expect(src).toContain("externalRemovedAtSeqRef");
      expect(src).toContain("hasAuthoritativeTotal ? Math.max(0, Number(data.totalBookmarks)) : undefined");

      // Multi-item removingIds Set instead of single removingId string
      expect(src).toContain("const [removingIds, setRemovingIds] = useState<Set<string>>");
      expect(src).toContain("removingIds.has(String(ad.id))");
      expect(src).not.toContain("const [removingId, setRemovingId]");
      expect(src).not.toContain("const previousAds = ads;");
    });

    it("restores only failed items at their original indices without clobbering concurrent edits or loaded pages", async () => {
      const { restoreRemovedBookmarkEntries } = await import(
        "@/components/Feed/BookmarksFeed"
      );

      const adA = { id: "ad-a", ad_content: "A" } as any;
      const adB = { id: "ad-b", ad_content: "B" } as any;
      const adC = { id: "ad-c", ad_content: "C" } as any;
      const adD = { id: "ad-d", ad_content: "D (loaded page 2)" } as any;

      // Suppose user removed A (index 0) and B (index 1), page 2 appended D, then ONLY A failed.
      const currentAfterConcurrentEdits = [adC, adD];
      const rolledBack = restoreRemovedBookmarkEntries(currentAfterConcurrentEdits, [
        { item: adA, index: 0 },
      ]);
      // B stays removed, D stays present, A returns at index 0
      expect(rolledBack.map((x) => x.id)).toEqual(["ad-a", "ad-c", "ad-d"]);

      // Re-running rollback when A is already present must NOT duplicate A
      const noDup = restoreRemovedBookmarkEntries(rolledBack, [{ item: adA, index: 0 }]);
      expect(noDup.map((x) => x.id)).toEqual(["ad-a", "ad-c", "ad-d"]);

      // Restoring multiple failed items preserves relative original order and clamps index
      const multiRestore = restoreRemovedBookmarkEntries([adC], [
        { item: adD, index: 99 },
        { item: adA, index: 0 },
      ]);
      expect(multiRestore.map((x) => x.id)).toEqual(["ad-a", "ad-c", "ad-d"]);
    });

    it("collects ALL bookmarked ads belonging to a blocked/reported advertiser (normalized publisher_key & user_email)", async () => {
      const { collectAdvertiserBookmarkIds } = await import(
        "@/components/Feed/BookmarksFeed"
      );

      const ads = [
        { id: "1", publisher_key: "PK_Acme", user_email: "Acme@Shop.com" },
        { id: "2", publisher_key: "pk_acme", user_email: "" },
        { id: "3", publisher_key: "other_pk", user_email: "acme@shop.com" },
        { id: "4", publisher_key: "pk_beta", user_email: "beta@shop.com" },
      ] as any[];

      // Block advertiser matches all 3 ads from Acme (case-insensitive) via publisher_key OR user_email
      expect(collectAdvertiserBookmarkIds(ads, "1", "PK_ACME", "advertiser")).toEqual([
        "1",
        "2",
        "3",
      ]);

      // Even if advertiserKeyOrEmail is omitted, targetAd's own publisher_key/email matches all 3
      expect(collectAdvertiserBookmarkIds(ads, "1", undefined, "advertiser")).toEqual([
        "1",
        "2",
        "3",
      ]);

      // Single ad block or dont_show removes ONLY that one ad
      expect(collectAdvertiserBookmarkIds(ads, "1", "pk_acme", "ad")).toEqual(["1"]);
      expect(collectAdvertiserBookmarkIds(ads, "1", "pk_acme", "dont_show")).toEqual(["1"]);
    });
  });

  describe("2. useBookmarkFeedNudge & BookmarkNudgeStrip mark shown only on view", () => {
    it("does NOT call markBookmarkNudgeShown during selection effect and marks shown only via markNudgeViewed / IntersectionObserver", () => {
      const hookSrc = readFile("lib/hooks/useBookmarkFeedNudge.ts");
      const stripSrc = readFile("components/Feed/BookmarkNudgeStrip.tsx");
      const gridSrc = readFile("components/Feed/FeedVirtualizedGrid.tsx");
      const feedSrc = readFile("components/Feed/page.tsx");

      // Selection effect must NOT persist shown state before view
      const effectBody = hookSrc.slice(
        hookSrc.indexOf("useEffect(() => {"),
        hookSrc.indexOf("const markNudgeViewed")
      );
      expect(effectBody).not.toContain("markBookmarkNudgeShown(");

      // markNudgeViewed persists shown state on view and guards against partial page-scoped pruning
      expect(hookSrc).toContain("const markNudgeViewed = useCallback");
      expect(hookSrc).toContain("markBookmarkNudgeShown(currentState, targetId, Date.now())");
      expect(hookSrc).toContain(
        "bookmarkedIds.size > 0 && bookmarkedIds.size >= totalBookmarks ? bookmarkedIds : null"
      );

      // BookmarkNudgeStrip observes viewport intersection and has zero inline styles
      expect(stripSrc).toContain("IntersectionObserver");
      expect(stripSrc).toContain("onViewed(item.id)");
      expect(stripSrc).not.toContain("style={{");

      // Wired from Feed -> FeedVirtualizedGrid -> BookmarkNudgeStrip
      expect(feedSrc).toContain("onBookmarkNudgeViewed={markBookmarkNudgeViewed}");
      expect(gridSrc).toContain("onViewed={onBookmarkNudgeViewed}");
    });
  });

  describe("3. useFeedEvents & useFeedHighlights record highlight exposure on view and deduplicate by id", () => {
    it("excludes highlights from eager feed-load recordFeedExposure and deduplicates batch highlight IDs", async () => {
      const eventsSrc = readFile("components/Feed/useFeedEvents.ts");
      const cardSrc = readFile("components/ui/HighlightCard.tsx");

      // useFeedEvents must NOT eagerly call recordFeedExposure(displayFeed) with highlights
      expect(eventsSrc).not.toContain("recordFeedExposure(displayFeed)");
      expect(eventsSrc).toContain("isHighlightFeedItem");
      expect(eventsSrc).toContain("recordedAdIdsRef");
      expect(eventsSrc).toContain("viewedHighlightIdsRef");
      expect(eventsSrc).toContain("recordHighlightViewed");

      // HighlightCard guards markFeedHighlightSeen24h against repeated effect triggers
      expect(cardSrc).toContain("seenExposureKeyRef");

      // Functional check on recordFeedHighlightExposure24h deduplication & scoped key
      const localStore = createMemoryStorage();
      const sessionStore = createMemoryStorage();
      vi.stubGlobal("window", {
        localStorage: localStore,
        sessionStorage: sessionStore,
        dispatchEvent: vi.fn(),
      });
      vi.stubGlobal("localStorage", localStore);
      vi.stubGlobal("sessionStorage", sessionStore);

      const {
        recordFeedHighlightExposure24h,
        markFeedHighlightSeen24h,
        readFeedHighlightExposure24h,
      } = await import("@/lib/hooks/useFeedHighlights");
      const { getFeedHighlightExposureKey } = await import("@/lib/utils/scopedClientStorage");

      const viewer = "reader@example.com";
      const now = 1_800_000_000_000;
      const hl = {
        id: "hl-dup-1",
        is_highlight: true,
        highlight_type: "feed",
        daily_retarget_cap: 3,
        custom_brand_name: "DupBrand",
      };

      // Duplicate highlight entries in the same feed batch only record ONCE
      const snap = recordFeedHighlightExposure24h([hl, hl, { id: "ad-1" }, { id: "ad-1" }], now, viewer);
      expect(snap.highlightsSeenIn24h).toBe(1);
      expect(snap.adsSeenIn24h).toBe(1);
      expect(localStore.getItem(getFeedHighlightExposureKey(viewer))).toBeTruthy();

      // Subsequent on-view mark within 8h cooldown does NOT double-write
      const afterView = markFeedHighlightSeen24h(hl, now + 30_000, viewer);
      expect(afterView.highlightsSeenIn24h).toBe(1);

      // Re-reading returns the exact deduplicated state under scoped key
      const reread = readFeedHighlightExposure24h(now + 60_000, viewer);
      expect(reread.highlightsSeenIn24h).toBe(1);
      expect(reread.brandSeenCounts24h["brand:dupbrand"]).toBe(1);
    });
  });

  describe("4. Compact bookmark:summary Redis cache, SMISMEMBER page checks & Web/Edge/Mobile parity", () => {
    it("stores compact summary ONLY (no 50k bookmarkedAdIds blob), serves SMISMEMBER checks when warm, and falls back to Postgres when cold", async () => {
      const kv = new Map<string, string>();
      const sets = new Map<string, Set<string>>();

      const ad1 = "11111111-1111-4111-8111-111111111111";
      const ad2 = "22222222-2222-4222-8222-222222222222";
      const ad3 = "33333333-3333-4333-8333-333333333333";
      const ad4 = "44444444-4444-4444-8444-444444444444";

      const mockRedis = {
        status: "ready",
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (...keys: string[]) => {
          let count = 0;
          for (const k of keys) {
            if (kv.delete(k)) count += 1;
            if (sets.delete(k)) count += 1;
          }
          return count;
        }),
        exists: vi.fn(async (k: string) => (sets.has(k) || kv.has(k) ? 1 : 0)),
        sadd: vi.fn(async (k: string, ...members: string[]) => {
          const s = sets.get(k) || new Set<string>();
          for (const m of members) s.add(m);
          sets.set(k, s);
          return s.size;
        }),
        srem: vi.fn(async (k: string, ...members: string[]) => {
          const s = sets.get(k);
          if (!s) return 0;
          let removed = 0;
          for (const m of members) if (s.delete(m)) removed += 1;
          if (s.size === 0) sets.delete(k);
          return removed;
        }),
        expire: vi.fn(async () => 1),
        eval: vi.fn(
          async (
            script: string,
            _numKeys: number,
            key: string,
            arg1: string,
            arg2?: string,
            _arg3?: string,
            arg4?: string
          ) => {
            if (script.includes("cjson.decode")) {
              const raw = kv.get(key);
              if (!raw) return null;
              const obj = JSON.parse(raw);
              if (Number(obj.version) !== Number(arg4)) {
                kv.delete(key);
                return null;
              }
              const delta = Number(arg1 || 0);
              const nowMs = Number(arg2 || Date.now());
              const unread = Math.max(0, Number(obj.unreadCount || 0));
              const total = Math.max(0, Number(obj.totalBookmarks || 0) + delta);
              const updated = {
                unreadCount: unread,
                totalBookmarks: total,
                updatedAt: nowMs,
                version: Number(arg4 || 1),
                etag: `W/"bm-${unread}-${total}-${nowMs}"`,
              };
              const encoded = JSON.stringify(updated);
              kv.set(key, encoded);
              return encoded;
            }
            if (sets.has(key)) {
              sets.get(key)!.add(arg1);
              return 1;
            }
            return 0;
          }
        ),
        smismember: vi.fn(async (k: string, ...members: string[]) => {
          const s = sets.get(k);
          return members.map((m) => (s?.has(m) ? 1 : 0));
        }),
        pipeline: vi.fn(() => {
          const ops: Array<() => [null, any]> = [];
          const pipe: any = {
            del: (k: string) => {
              ops.push(() => {
                kv.delete(k);
                sets.delete(k);
                return [null, 1];
              });
              return pipe;
            },
            sadd: (k: string, ...members: string[]) => {
              ops.push(() => {
                const s = sets.get(k) || new Set<string>();
                for (const m of members) s.add(m);
                sets.set(k, s);
                return [null, members.length];
              });
              return pipe;
            },
            expire: () => {
              ops.push(() => [null, 1]);
              return pipe;
            },
            exists: (k: string) => {
              ops.push(() => [null, sets.has(k) || kv.has(k) ? 1 : 0]);
              return pipe;
            },
            smismember: (k: string, ...members: string[]) => {
              ops.push(() => {
                const s = sets.get(k);
                return [null, members.map((m) => (s?.has(m) ? 1 : 0))];
              });
              return pipe;
            },
            exec: vi.fn(async () => ops.map((fn) => fn())),
          };
          return pipe;
        }),
      };

      const dbBookmarkHits = new Set<string>([ad2, ad3]);
      const dbQueries: string[] = [];
      const readRpcMock = vi.fn(async (fnName: string) => {
        if (fnName === "get_user_bookmark_summary_atomic") {
          // Simulate a power user with 50,000 bookmarks (RPC returns bounded 250 recent IDs)
          return {
            data: {
              unreadCount: 12,
              totalBookmarks: 50000,
              bookmarkedAdIds: [ad1, ad2],
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      const readFromMock = vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          in: vi.fn((_col: string, ids: string[]) => {
            dbQueries.push(`${table}:${ids.join(",")}`);
            return Promise.resolve({
              data: ids.filter((id) => dbBookmarkHits.has(id)).map((ad_id) => ({ ad_id })),
              error: null,
            });
          }),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
        };
        return chain;
      });

      const adminRpcMock = vi.fn(async (fnName: string, params: any) => {
        if (fnName === "toggle_ad_bookmark_atomic") {
          return {
            data: {
              success: true,
              bookmarked: params.p_action !== "remove",
              changed: true,
              bookmarkCount: 99,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "power@example.com"),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        resolveUserIdByEmail: vi.fn(async () => null),
        primeUserIdCache: vi.fn(),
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

      const summaryMod = await import("@/lib/bookmarks/bookmarkSummaryAndToggle");
      const { GET } = await import("@/app/api/bookmarks/route");

      // 1. Seed a legacy bloated blob -> must be ignored and replaced with compact v1 payload
      kv.set(
        "bookmark:summary:power@example.com",
        JSON.stringify({
          unreadCount: 1,
          totalBookmarks: 999,
          bookmarkedAdIds: Array.from({ length: 50 }, (_, i) => `legacy-${i}`),
        })
      );

      const res = await GET(new NextRequest("http://localhost/api/bookmarks?mode=summary"));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.totalBookmarks).toBe(50000);
      expect(body.unreadCount).toBe(12);
      expect(body.bookmarkedAdIds).toBeUndefined();

      // Redis cache payload is strictly compact (NO bookmarkedAdIds array!)
      const storedRaw = kv.get("bookmark:summary:power@example.com");
      expect(storedRaw).toBeTruthy();
      const storedObj = JSON.parse(storedRaw!);
      expect(storedObj.bookmarkedAdIds).toBeUndefined();
      expect(storedObj.version).toBe(1);
      expect(storedObj.totalBookmarks).toBe(50000);
      expect(storedObj.unreadCount).toBe(12);
      expect(typeof storedObj.etag).toBe("string");
      expect(storedObj.updatedAt).toBeGreaterThan(0);

      // Because totalBookmarks (50000) > warmIds.length (2), NO partial Redis Set was written!
      expect(sets.has("bookmark:ids:power@example.com")).toBe(false);

      // 2. Cold-Set page-scoped check falls back safely to indexed Postgres lookup
      const coldRes = await GET(
        new NextRequest(
          `http://localhost/api/bookmarks?mode=summary&adIds=${ad1},${ad2},${ad3},${ad4}`
        )
      );
      expect(coldRes.status).toBe(200);
      const coldJson = await coldRes.json();
      expect(coldJson.bookmarkedAdIds).toEqual([ad2, ad3]);
      expect(coldJson.bookmarkedMap).toEqual({
        [ad1]: false,
        [ad2]: true,
        [ad3]: true,
        [ad4]: false,
      });
      expect(dbQueries.length).toBe(1);

      // 3. Toggle add when Set is cold must NOT create a partial Set
      await summaryMod.toggleBookmarkForUser("power@example.com", ad4, "add");
      expect(sets.has("bookmark:ids:power@example.com")).toBe(false);
      expect(JSON.parse(kv.get("bookmark:summary:power@example.com")!).totalBookmarks).toBe(50001);

      // 3b. Concurrent removals atomically decrement via Lua without lost-update race (50001 -> 49998)
      await Promise.all([
        summaryMod.toggleBookmarkForUser("power@example.com", ad1, "remove"),
        summaryMod.toggleBookmarkForUser("power@example.com", ad2, "remove"),
        summaryMod.toggleBookmarkForUser("power@example.com", ad3, "remove"),
      ]);
      expect(JSON.parse(kv.get("bookmark:summary:power@example.com")!).totalBookmarks).toBe(49998);

      // 4. When Redis Set IS warm, SMISMEMBER serves page checks with ZERO Postgres queries!
      sets.set("bookmark:ids:power@example.com", new Set([ad1, ad4]));
      const beforeWarmQueries = dbQueries.length;
      const warmRes = await GET(
        new NextRequest(
          `http://localhost/api/bookmarks?mode=summary&adIds=${ad1},${ad2},${ad4}`
        )
      );
      expect(warmRes.status).toBe(200);
      const warmJson = await warmRes.json();
      expect(warmJson.bookmarkedAdIds).toEqual([ad1, ad4]);
      expect(warmJson.bookmarkedMap).toEqual({
        [ad1]: true,
        [ad2]: false,
        [ad4]: true,
      });
      expect(dbQueries.length).toBe(beforeWarmQueries);

      // 4b. Scoped ETags differ when requestedAdIds differ even if matchedAdIds are identical
      const scopedA = await GET(
        new NextRequest(`http://localhost/api/bookmarks?mode=summary&adIds=${ad1},${ad2}`)
      );
      const scopedB = await GET(
        new NextRequest(`http://localhost/api/bookmarks?mode=summary&adIds=${ad1},${ad3}`)
      );
      expect(scopedA.headers.get("etag")).toBeTruthy();
      expect(scopedB.headers.get("etag")).toBeTruthy();
      expect(scopedA.headers.get("etag")).not.toBe(scopedB.headers.get("etag"));

      // 5. Cold Set + DB error returns membershipSkipped: true (no fake false map) & Cache-Control: no-store
      sets.delete("bookmark:ids:power@example.com");
      readFromMock.mockImplementationOnce(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          in: vi.fn(async () => ({ data: null, error: { message: "transient db error" } })),
        };
        return chain;
      });
      const skippedRes = await GET(
        new NextRequest(`http://localhost/api/bookmarks?mode=summary&adIds=${ad1},${ad2}`)
      );
      expect(skippedRes.status).toBe(200);
      expect(skippedRes.headers.get("cache-control")).toContain("no-store");
      const skippedJson = await skippedRes.json();
      expect(skippedJson.membershipSkipped).toBe(true);
      expect(skippedJson.bookmarkedMap).toBeUndefined();
      expect(skippedJson.bookmarkedAdIds).toBeUndefined();

      // 6. invalidateBookmarkSummaryCache deletes BOTH compact summary and bookmark:ids Set
      await summaryMod.invalidateBookmarkSummaryCache("power@example.com");
      expect(kv.has("bookmark:summary:power@example.com")).toBe(false);
      expect(sets.has("bookmark:ids:power@example.com")).toBe(false);
    });

    it("enforces Web, Edge, Payment invalidation, and Mobile parity for compact summary & SMISMEMBER", () => {
      const webSummary = readFile("lib/bookmarks/bookmarkSummaryAndToggle.ts");
      const webFeedRoute = readFile("app/api/feed/route.ts");
      const edgeBookmarks = readFile("supabase/functions/campaigns-action/bookmarks.ts");
      const edgeFeedAds = readFile("supabase/functions/campaigns-action/feedAds.ts");
      const edgeIndex = readFile("supabase/functions/campaigns-action/index.ts");
      const processPay = readFile("lib/payment/processPayment.ts");
      const walletPay = readFile("lib/payment/walletPayActivations.ts");
      const webUseBookmarks = readFile("lib/hooks/useBookmarks.ts");

      // Key & TTL parity
      expect(webSummary).toContain("BOOKMARK_SUMMARY_TTL_SEC = 90");
      expect(webSummary).toContain("BOOKMARK_IDS_TTL_SEC = 900");
      expect(webSummary).toContain("bookmark:summary:${emailLower}");
      expect(webSummary).toContain("bookmark:ids:${emailLower}");
      expect(webSummary).toContain("BOOKMARK_SUMMARY_SCHEMA_VERSION = 1");

      expect(edgeBookmarks).toContain("BOOKMARK_SUMMARY_TTL_SEC = 90");
      expect(edgeBookmarks).toContain("BOOKMARK_IDS_TTL_SEC = 900");
      expect(edgeBookmarks).toContain("bookmark:summary:${email}");
      expect(edgeBookmarks).toContain("bookmark:ids:${email}");
      expect(edgeBookmarks).toContain("BOOKMARK_SUMMARY_SCHEMA_VERSION = 1");
      expect(edgeBookmarks).toContain('"SMISMEMBER"');
      expect(edgeIndex).toContain("handleGetBookmarkSummary(supabaseReadOnly, cleanEmail, req, body)");

      // Feed endpoints use shared SMISMEMBER + Postgres fallback helpers
      expect(webFeedRoute).toContain("checkBookmarkedAdIdsForUser");
      expect(edgeFeedAds).toContain("checkBookmarkedAdIdsEdge");

      // Payment continuation invalidates both keys (Web + Edge)
      const edgePayActivator = readFile("supabase/functions/_shared/paymentResourceActivator.ts");
      expect(processPay).toContain("`bookmark:summary:${em}`, `bookmark:ids:${em}`");
      expect(walletPay).toContain("`bookmark:summary:${em}`, `bookmark:ids:${em}`");
      expect(edgePayActivator).toContain("`bookmark:summary:${em}`, `bookmark:ids:${em}`");
      expect(edgeBookmarks).toContain("LUA_ADJUST_BOOKMARK_SUMMARY_TOTAL");
      expect(edgeBookmarks).toContain("membershipSkipped");

      // Web client supports scoped adIds, doesn't wipe state on compact/skipped summary, and preserves in-flight total
      expect(webUseBookmarks).toContain("mode=summary&adIds=");
      expect(webUseBookmarks).toContain("mergeGlobalBookmarkSummary");
      expect(webUseBookmarks).toContain("data.bookmarkedMap");
      expect(webUseBookmarks).toContain("data.membershipSkipped === true");
      expect(webUseBookmarks).toContain("unreadClearedVersion");

      // Mobile parity check (never touches baggyt-mobile)
      const mobileApiPath = path.join(MOBILE_ROOT, "lib/api/bookmarksApi.ts");
      if (fs.existsSync(mobileApiPath)) {
        const mobileApi = fs.readFileSync(mobileApiPath, "utf8");
        expect(mobileApi).toContain("mode=summary&adIds=");
        expect(mobileApi).toContain("data.bookmarkedMap");
        expect(mobileApi).toContain("data.membershipSkipped === true");
        expect(mobileApi).toContain("globalTotalBookmarks");
      }
    });

    it("preserves in-flight 50k summary totalBookmarks when page-1 merge and clearGlobalBookmarkUnreadBadge fire first", async () => {
      const dispatchEvent = vi.fn();
      vi.stubGlobal("window", { dispatchEvent });

      let resolveSummary!: (val: any) => void;
      const summaryFetchPromise = new Promise((resolve) => {
        resolveSummary = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(() => summaryFetchPromise)
      );

      const useBookmarks = await import("@/lib/hooks/useBookmarks");
      useBookmarks.clearWebBookmarkClientCache();

      const pending = useBookmarks.refreshBookmarkSummaryShared(true);
      // Simulate GET /api/bookmarks?limit=20 (hasMore=true, no totalBookmarks) resolving BEFORE summary
      useBookmarks.mergeGlobalBookmarkSummary(["page1-ad-1", "page1-ad-2"], 0, undefined);
      useBookmarks.clearGlobalBookmarkUnreadBadge();

      resolveSummary({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          success: true,
          totalBookmarks: 50000,
          unreadCount: 12,
        }),
      });

      const finalState = await pending;
      expect(finalState.totalBookmarks).toBe(50000);
      // Unread badge stayed cleared to 0 because BookmarksFeed already marked viewed
      expect(finalState.unreadCount).toBe(0);
      expect(finalState.bookmarkedIds.has("page1-ad-1")).toBe(true);
      expect(finalState.bookmarkedIds.has("page1-ad-2")).toBe(true);
    });
  });
});
