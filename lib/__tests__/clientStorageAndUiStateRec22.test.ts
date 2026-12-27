import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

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

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

describe("Recommendation #22: Cross-account client storage isolation & UI state fixes", () => {
  let localStore: Storage;
  let sessionStore: Storage;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    localStore = createMemoryStorage();
    sessionStore = createMemoryStorage();
    vi.stubGlobal("window", {
      localStorage: localStore,
      sessionStorage: sessionStore,
      location: { hostname: "localhost" },
      dispatchEvent: vi.fn(),
    });
    vi.stubGlobal("localStorage", localStore);
    vi.stubGlobal("sessionStorage", sessionStore);
    vi.stubGlobal("document", { cookie: "" });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. scopes all client storage keys by email hash (no raw PII) and isolates accounts across logout/switch", async () => {
    const {
      hashViewerEmailForStorage,
      getHighlightImpressionKey,
      getFeedHighlightExposureKey,
      getMonetizeCacheKey,
      getLocationSkippedKey,
      getInactivityDismissedKey,
      readLocationSkippedForViewer,
      setLocationSkippedForViewer,
      readInactivityDismissedForViewer,
      setInactivityDismissedForViewer,
      writePendingSharedAdId,
      readPendingSharedAdId,
      clearPendingSharedAdId,
      clearScopedAndLegacyUserStorage,
      registerInMemoryAuthCacheClearer,
      SHARED_AD_TTL_MS,
      FEED_HL_EXPOSURE_LEGACY_KEY,
      MONETIZE_CACHE_LEGACY_KEY,
      MONETIZE_CACHE_V2_LEGACY_KEY,
      LOCATION_SKIPPED_LEGACY_KEY,
      INACTIVITY_DISMISSED_LEGACY_KEY,
      SHARED_AD_ID_KEY,
    } = await import("../utils/scopedClientStorage");
    const { hashHighlightViewerEmail } = await import("../highlights/highlightClientCache");

    const alice = "alice@example.com";
    const bob = "bob@example.com";

    // Reuses Rec #21 email hash helper and never embeds raw email in keys
    expect(hashViewerEmailForStorage(alice)).toBe(hashHighlightViewerEmail(alice));
    expect(hashViewerEmailForStorage(alice)).not.toBe(hashViewerEmailForStorage(bob));

    const keysForAlice = [
      getHighlightImpressionKey("hl_1", alice),
      getFeedHighlightExposureKey(alice),
      getMonetizeCacheKey(alice),
      getLocationSkippedKey(alice),
      getInactivityDismissedKey(alice),
    ];
    for (const k of keysForAlice) {
      expect(k).not.toContain("alice");
      expect(k).not.toContain("@");
      expect(k).toContain(hashViewerEmailForStorage(alice));
    }

    // Legacy unscoped location/inactivity flags are discarded and never bleed into another account
    sessionStore.setItem(LOCATION_SKIPPED_LEGACY_KEY, "true");
    sessionStore.setItem(INACTIVITY_DISMISSED_LEGACY_KEY, "true");
    expect(readLocationSkippedForViewer(alice)).toBe(false);
    expect(sessionStore.getItem(LOCATION_SKIPPED_LEGACY_KEY)).toBeNull();
    expect(readInactivityDismissedForViewer(alice)).toBe(false);
    expect(sessionStore.getItem(INACTIVITY_DISMISSED_LEGACY_KEY)).toBeNull();

    setLocationSkippedForViewer(alice, true);
    setInactivityDismissedForViewer(alice, true);
    expect(readLocationSkippedForViewer(alice)).toBe(true);
    expect(readLocationSkippedForViewer(bob)).toBe(false);
    expect(readInactivityDismissedForViewer(alice)).toBe(true);
    expect(readInactivityDismissedForViewer(bob)).toBe(false);

    // sharedAdId supports pre-login handoff with short TTL, discards legacy raw strings, and rejects wrong scope
    localStore.setItem(SHARED_AD_ID_KEY, "legacy_unscoped_ad");
    expect(readPendingSharedAdId(alice)).toBeNull();
    expect(localStore.getItem(SHARED_AD_ID_KEY)).toBeNull();

    const t0 = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(t0);
    writePendingSharedAdId("ad_shared_123"); // pre-login (unscoped)
    expect(readPendingSharedAdId(alice, t0 + 1000)).toBe("ad_shared_123");
    expect(readPendingSharedAdId(alice, t0 + SHARED_AD_TTL_MS + 1)).toBeNull(); // expired

    writePendingSharedAdId("ad_alice_only", alice);
    expect(readPendingSharedAdId(undefined, t0 + 1000)).toBeNull(); // scoped entry must not leak without email
    expect(readPendingSharedAdId("", t0 + 1000)).toBeNull();
    expect(readPendingSharedAdId(alice, t0 + 1000)).toBe("ad_alice_only");
    expect(readPendingSharedAdId(bob, t0 + 1000)).toBeNull(); // cross-account blocked & cleared
    expect(localStore.getItem(SHARED_AD_ID_KEY)).toBeNull();

    writePendingSharedAdId("ad_temp", alice);
    clearPendingSharedAdId();
    expect(localStore.getItem(SHARED_AD_ID_KEY)).toBeNull();

    // Global wipe clears legacy + all scoped keys across both localStorage & sessionStorage + in-memory clearers
    const inMemClearSpy = vi.fn();
    registerInMemoryAuthCacheClearer(inMemClearSpy);

    localStore.setItem(FEED_HL_EXPOSURE_LEGACY_KEY, "{}");
    localStore.setItem(getFeedHighlightExposureKey(alice), "{}");
    localStore.setItem(getFeedHighlightExposureKey(bob), "{}");
    localStore.setItem(MONETIZE_CACHE_LEGACY_KEY, "{}");
    localStore.setItem(MONETIZE_CACHE_V2_LEGACY_KEY, "{}");
    localStore.setItem(getMonetizeCacheKey(alice), "{}");
    sessionStore.setItem(getMonetizeCacheKey(bob), "{}");
    sessionStore.setItem("hl_impression_hl_9", "1");
    sessionStore.setItem(getHighlightImpressionKey("hl_9", alice), "1");
    sessionStore.setItem(getHighlightImpressionKey("hl_9", bob), "1");
    sessionStore.setItem(LOCATION_SKIPPED_LEGACY_KEY, "true");
    sessionStore.setItem(INACTIVITY_DISMISSED_LEGACY_KEY, "true");
    localStore.setItem(SHARED_AD_ID_KEY, JSON.stringify({ id: "ad_x", ts: t0 }));
    localStore.setItem("paayh_theme", "dark");

    clearScopedAndLegacyUserStorage();

    expect(inMemClearSpy).toHaveBeenCalledTimes(1);
    expect(localStore.getItem(FEED_HL_EXPOSURE_LEGACY_KEY)).toBeNull();
    expect(localStore.getItem(getFeedHighlightExposureKey(alice))).toBeNull();
    expect(localStore.getItem(getFeedHighlightExposureKey(bob))).toBeNull();
    expect(localStore.getItem(MONETIZE_CACHE_LEGACY_KEY)).toBeNull();
    expect(localStore.getItem(MONETIZE_CACHE_V2_LEGACY_KEY)).toBeNull();
    expect(localStore.getItem(getMonetizeCacheKey(alice))).toBeNull();
    expect(sessionStore.getItem(getMonetizeCacheKey(bob))).toBeNull();
    expect(sessionStore.getItem("hl_impression_hl_9")).toBeNull();
    expect(sessionStore.getItem(getHighlightImpressionKey("hl_9", alice))).toBeNull();
    expect(sessionStore.getItem(getHighlightImpressionKey("hl_9", bob))).toBeNull();
    expect(sessionStore.getItem(LOCATION_SKIPPED_LEGACY_KEY)).toBeNull();
    expect(sessionStore.getItem(INACTIVITY_DISMISSED_LEGACY_KEY)).toBeNull();
    expect(localStore.getItem(SHARED_AD_ID_KEY)).toBeNull();
    expect(localStore.getItem("paayh_theme")).toBe("dark");

    // clearClientAuthCaches also wipes paayh_highlights_cache (legacy & scoped) while preserving paayh_theme
    const { clearClientAuthCaches } = await import("../utils/clientLogout");
    sessionStore.setItem("paayh_highlights_cache", "[]");
    sessionStore.setItem(`paayh_highlights_cache:feed:${hashViewerEmailForStorage(alice)}`, "[]");
    sessionStore.setItem(`paayh_highlights_cache:sidebar:${hashViewerEmailForStorage(bob)}`, "[]");
    localStore.setItem("paayh_theme", "dark");
    clearClientAuthCaches();
    expect(sessionStore.getItem("paayh_highlights_cache")).toBeNull();
    expect(sessionStore.getItem(`paayh_highlights_cache:feed:${hashViewerEmailForStorage(alice)}`)).toBeNull();
    expect(sessionStore.getItem(`paayh_highlights_cache:sidebar:${hashViewerEmailForStorage(bob)}`)).toBeNull();
    expect(localStore.getItem("paayh_theme")).toBe("dark");
    vi.restoreAllMocks();
  });

  it("2. isolates monetizeCache, feed highlight exposure, useLoggedInNavigation, and AdInteractionHandler sharedViewStartMap", async () => {
    const {
      readInitialMonetizeCache,
      writeMonetizeCache,
      mergeMonotonicMonetizeCacheEntry,
    } = await import("../../components/Monetize/monetizeCache");
    const {
      MONETIZE_CACHE_LEGACY_KEY,
      MONETIZE_CACHE_V2_LEGACY_KEY,
      FEED_HL_EXPOSURE_LEGACY_KEY,
    } = await import("../utils/scopedClientStorage");

    // Seed legacy unscoped monetize keys — must be ignored & removed
    localStore.setItem(MONETIZE_CACHE_LEGACY_KEY, JSON.stringify({ clicksCount: 999, isMonetized: true }));
    localStore.setItem(MONETIZE_CACHE_V2_LEGACY_KEY, JSON.stringify({ clicksCount: 999, isMonetized: true }));

    expect(readInitialMonetizeCache("alice@paayh.com")).toEqual({ hasCached: false });
    expect(localStore.getItem(MONETIZE_CACHE_LEGACY_KEY)).toBeNull();
    expect(localStore.getItem(MONETIZE_CACHE_V2_LEGACY_KEY)).toBeNull();

    writeMonetizeCache("alice@paayh.com", {
      hasCancelled: false,
      isMonetized: true,
      clicksCount: 620,
      clicksRemaining: 0,
      atwTier: "ATW2",
      attentionScore: 15,
      daysInactive: 0,
    });
    expect(readInitialMonetizeCache("alice@paayh.com").clicksCount).toBe(620);
    expect(readInitialMonetizeCache("bob@paayh.com")).toEqual({ hasCached: false });

    mergeMonotonicMonetizeCacheEntry("bob@paayh.com", { clicksCount: 5, isMonetized: false });
    expect(readInitialMonetizeCache("alice@paayh.com").clicksCount).toBe(620);
    expect(readInitialMonetizeCache("bob@paayh.com").clicksCount).toBe(5);

    // Feed highlight 24h exposure is scoped per viewer email hash and discards legacy key
    const {
      readFeedHighlightExposure24h,
      recordFeedHighlightExposure24h,
    } = await import("../hooks/useFeedHighlights");
    localStore.setItem(
      FEED_HL_EXPOSURE_LEGACY_KEY,
      JSON.stringify({ ads: [{ id: "legacy_ad", ts: 1000 }], highlights: [] })
    );
    const now = 1_700_000_000_000;
    expect(readFeedHighlightExposure24h(now, "alice@paayh.com").adIds).toEqual([]);
    expect(localStore.getItem(FEED_HL_EXPOSURE_LEGACY_KEY)).toBeNull();

    recordFeedHighlightExposure24h([{ id: "alice_ad_1" }], now, "alice@paayh.com");
    expect(readFeedHighlightExposure24h(now, "alice@paayh.com").adIds).toEqual(["alice_ad_1"]);
    expect(readFeedHighlightExposure24h(now, "bob@paayh.com").adIds).toEqual([]);

    // useLoggedInNavigation no longer reads/writes legacy paayh_monetize_cache
    const navSrc = readRepoFile("app/user/logged-in/_components/useLoggedInNavigation.ts");
    expect(navSrc).not.toContain('safeSessionGet("paayh_monetize_cache")');
    expect(navSrc).not.toContain('safeSessionSet(\n            "paayh_monetize_cache"');
    expect(navSrc).toContain("getMonetizeCacheKey(resolvedEmail)");

    // AdInteractionHandler scopes sharedViewStartMap by email hash and registers logout cleaner
    const { buildSharedViewStartKey } = await import("../../components/ui/AdInteractionHandler");
    const kAlice = buildSharedViewStartKey("alice@paayh.com", "ad_1", "100");
    const kBob = buildSharedViewStartKey("bob@paayh.com", "ad_1", "100");
    expect(kAlice).not.toBe(kBob);
    expect(kAlice).not.toContain("alice");

    const interactionSrc = readRepoFile("components/ui/AdInteractionHandler.tsx");
    expect(interactionSrc).toContain("registerInMemoryAuthCacheClearer(clearSharedViewStartCaches)");
    expect(interactionSrc).toContain("const pohStatusKey = ad?.id ? `${hashViewerEmailForStorage(userEmail)}:${ad.id}` : \"\";");

    const highlightCardSrc = readRepoFile("components/ui/HighlightCard.tsx");
    expect(highlightCardSrc).toMatch(
      /\},\s*\[ad\.is_highlight,\s*ad\.id,\s*isHighlightInView,\s*userEmail,\s*\(ad as any\)\.impression_token,\s*\(ad as any\)\.impressionToken\]\);/
    );
  });

  it("3. AdModalBottomBar respects earnedAds, is_earned, and is_seen without rendering active earn CTA", async () => {
    vi.doMock("../../components/ui/AdInteractionHandler", () => ({
      default: () => React.createElement("button", { "data-testid": "active-earn-cta" }, "Earn+"),
    }));
    const { AdModalBottomBar } = await import("../../components/ui/ad-card/AdModalBottomBar");

    const baseProps: any = {
      userEmail: "viewer@paayh.com",
      brandName: "Acme",
      targetLink: "https://acme.example",
      actionButtons: [],
      isPlatformPost: false,
      isOwner: false,
      isBookmarkView: false,
      isMutualTarget: false,
      isAlreadyMutual: true,
      viewerProfile: { mutual_count: 0 },
      isProcessing: false,
      isSuspended: false,
      seenAds: [],
      earnedAds: [],
      activeAction: null,
      successAction: null,
      interactionSecondsLeft: 5,
      setInteractionSecondsLeft: vi.fn(),
      interactionStage: "countdown",
      setInteractionStage: vi.fn(),
      handleAction: vi.fn(),
      onMarkSeen: vi.fn(),
      onAdEarn: vi.fn(),
      onAdMutual: vi.fn(),
      onShare: vi.fn(),
      handleCtaClick: vi.fn(),
      handleDismiss: vi.fn(),
      showToast: vi.fn(),
      getHref: () => "#",
      getIcon: () => null,
      keyPrefix: "lb",
      isBookmarked: false,
      onToggleBookmark: vi.fn(),
    };

    const adBase: any = { id: "ad_1", user_email: "pub@paayh.com", ad_type: "standard" };

    // Unseen, unearned -> shows active earn CTA
    const unseenHtml = renderToStaticMarkup(React.createElement(AdModalBottomBar, { ...baseProps, ad: adBase }));
    expect(unseenHtml).toContain("Earn+");

    // In earnedAds -> hides active earn CTA and shows Earned
    const earnedArrHtml = renderToStaticMarkup(
      React.createElement(AdModalBottomBar, { ...baseProps, ad: adBase, earnedAds: ["ad_1"] })
    );
    expect(earnedArrHtml).not.toContain("Earn+");
    expect(earnedArrHtml).toContain("Earned");

    // ad.is_earned = true -> hides active earn CTA and shows Earned
    const isEarnedHtml = renderToStaticMarkup(
      React.createElement(AdModalBottomBar, { ...baseProps, ad: { ...adBase, is_earned: true } })
    );
    expect(isEarnedHtml).not.toContain("Earn+");
    expect(isEarnedHtml).toContain("Earned");

    // ad.is_seen = true -> hides active earn CTA and shows Seen
    const isSeenHtml = renderToStaticMarkup(
      React.createElement(AdModalBottomBar, { ...baseProps, ad: { ...adBase, is_seen: true } })
    );
    expect(isSeenHtml).not.toContain("Earn+");
    expect(isSeenHtml).toContain("Seen");

    // AdCard passes earnedAds inside sharedModalProps to lightbox & text reader modals
    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    expect(adCardSrc).toMatch(/const sharedModalProps = \{[\s\S]*?seenAds,\s*earnedAds,/);
  });

  it("4. Feed/page.tsx removes writeFeedClientCache and stopPagination side-effects from setState updaters", () => {
    const feedSrc = readRepoFile("components/Feed/page.tsx");
    const fetchIdx = feedSrc.indexOf("const fetchRelevantAds = useCallback");
    expect(fetchIdx).toBeGreaterThan(-1);
    const fetchBlock = feedSrc.slice(fetchIdx, fetchIdx + 4800);

    // Neither writeFeedClientCache nor stopPagination assignment should live inside setAdvertiserProfiles/setAds updaters
    expect(fetchBlock).not.toMatch(/setAdvertiserProfiles\(\(prev\)\s*=>\s*\{[\s\S]*?writeFeedClientCache/);
    expect(fetchBlock).not.toMatch(/setAds\(\(prev\)\s*=>\s*\{[\s\S]*?stopPagination\s*=/);
    expect(fetchBlock).toContain("advertiserProfilesRef.current");
    expect(fetchBlock).toContain("adsRef.current");
  });

  it("5. feedResponseHelpers.ts prefers fresh tokens and never pins stale/expired tokens for 25m", async () => {
    const { mergeFeedAdsList, MAX_FALLBACK_TOKEN_AGE_MS } = await import(
      "../../components/Feed/feedResponseHelpers"
    );
    const now = Date.now();

    // Case A: fresh response carries a brand-new token -> ALWAYS overrides existing token (even if <5m old)
    const prevA: any[] = [
      { id: "a1", verification_token: "old_tok", _token: "old_tok", served_at: now - 60_000, _served_at: now - 60_000 },
    ];
    const freshA: any[] = [
      { id: "a1", verification_token: "new_tok", _token: "new_tok", served_at: now, _served_at: now, impression_count: 42 },
    ];
    const resA = mergeFeedAdsList(prevA, freshA, false, true, false);
    expect(resA.nextAds[0].verification_token).toBe("new_tok");
    expect((resA.nextAds[0] as any)._token).toBe("new_tok");
    expect(resA.nextAds[0].served_at).toBe(now);
    expect(resA.nextAds[0].impression_count).toBe(42);

    // Case B: fresh omits token, existing is stale (e.g. 20m old, previously pinned for 25m!) -> DROPPED
    const prevB: any[] = [
      { id: "b1", verification_token: "stale_tok", _token: "stale_tok", served_at: now - 20 * 60_000, _served_at: now - 20 * 60_000 },
    ];
    const freshB: any[] = [{ id: "b1", impression_count: 10 }];
    const resB = mergeFeedAdsList(prevB, freshB, false, true, false);
    expect(resB.nextAds[0].verification_token).toBeUndefined();
    expect((resB.nextAds[0] as any)._token).toBeUndefined();
    expect(resB.nextAds[0].served_at).toBeUndefined();

    // Case C: fresh has empty-string token, existing is still within MAX_FALLBACK_TOKEN_AGE_MS -> kept cleanly
    const prevC: any[] = [
      { id: "c1", verification_token: "fresh_enough_tok", _token: "fresh_enough_tok", served_at: now - Math.min(30_000, MAX_FALLBACK_TOKEN_AGE_MS - 1), _served_at: now - 30_000 },
    ];
    const freshC: any[] = [{ id: "c1", verification_token: "   ", impression_count: 3 }];
    const resC = mergeFeedAdsList(prevC, freshC, false, true, false);
    expect(resC.nextAds[0].verification_token).toBe("fresh_enough_tok");

    // Case D: fresh omits token, existing timestamp is in the far future (clock skew) -> DROPPED
    const prevD: any[] = [
      { id: "d1", verification_token: "skew_tok", served_at: now + 10 * 60_000 },
    ];
    const resD = mergeFeedAdsList(prevD, [{ id: "d1" } as any], false, true, false);
    expect(resD.nextAds[0].verification_token).toBeUndefined();
  });

  it("6. handleAdSeenAction returns false and rolls back on 400/401/403/404 and non-cooldown 429, true only on success/idempotent codes", async () => {
    const { executeAdSeenAction } = await import("../hooks/feedActions/handleAdSeenAction");

    const runWithResponse = async (status: number, body: Record<string, any>) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({
          ok: status >= 200 && status < 300,
          status,
          json: async () => body,
        })
      );
      const processingRef = { current: new Set<string>() };
      const seenIdsRef = { current: new Set<string>() };
      let seenState: string[] = [];
      const setSeenAds = vi.fn((updater: any) => {
        seenState = typeof updater === "function" ? updater(seenState) : updater;
      });
      const setProcessingAds = vi.fn();
      const incrementClicks = vi.fn();
      const setViewerProfile = vi.fn();
      const ok = await executeAdSeenAction(
        { id: "ad_test_1", cost_per_impression: 0.05, impressions: 100 } as any,
        {
          userEmail: "viewer@paayh.com",
          viewerProfile: { email: "viewer@paayh.com" } as any,
          setViewerProfile,
          incrementClicks,
          persistMonotonicMonetizeCache: vi.fn(),
          processingRef,
          seenIdsRef,
          setProcessingAds,
          setSeenAds,
        }
      );
      return { ok, seenState, seenIdsRef, incrementClicks, setViewerProfile };
    };

    // Permanent & rate-limit non-idempotent errors must return false & roll back optimistic click/seen
    for (const [status, body] of [
      [400, { code: "CAMPAIGN_COMPLETED" }],
      [401, { error: "Unauthorized" }],
      [403, { code: "FRAUD_INTERCEPTED" }],
      [404, { error: "Not found" }],
      [429, { error: "Too many requests" }], // non-cooldown 429!
      [429, { code: "COOLDOWN_ACTIVE", cooldownUntil: "2026-12-25T00:00:00Z" }],
    ] as const) {
      const r = await runWithResponse(status, body);
      expect(r.ok).toBe(false);
      expect(r.seenState).toEqual([]);
      expect(r.seenIdsRef.current.has("ad_test_1")).toBe(false);
      expect(r.incrementClicks).toHaveBeenCalledWith(1);
      expect(r.incrementClicks).toHaveBeenCalledWith(-1);
    }

    // Explicit idempotent server codes return true, stay settled, and roll back optimistic click bump
    for (const code of ["ALREADY_SEEN", "RETARGET_COOLDOWN", "DAILY_CAP_REACHED", "FREQUENCY_CAP_REACHED"]) {
      const r = await runWithResponse(409, { code });
      expect(r.ok).toBe(true);
      expect(r.seenState).toEqual(["ad_test_1"]);
      expect(r.incrementClicks).toHaveBeenCalledWith(1);
      expect(r.incrementClicks).toHaveBeenCalledWith(-1);
    }

    // Normal 200 OK returns true
    const okRes = await runWithResponse(200, { success: true, impressionCount: 5 });
    expect(okRes.ok).toBe(true);
    expect(okRes.seenState).toEqual(["ad_test_1"]);

    // AdCard caps auto-seen retries to prevent tight infinite loop on permanent 4xx rejections
    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    expect(adCardSrc).toContain("autoSeenAttemptsRef.current < 2");
  });

  it("7. publicAdResolver & sharedAdResolver block deactivated/banned advertisers and evictionRegistry clears publicAdResolver L1", async () => {
    let pubStatus = "active";
    let deactivatedSet = new Set<string>();
    let dbReads = 0;

    const GUARD_AD_ID = "00000000-0000-4000-8000-000000000001";
    const adRow = {
      id: GUARD_AD_ID,
      user_email: "adv@paayh.com",
      ad_content: "Guarded ad",
      ad_media: "",
      completed_at: null,
      is_paused: false,
      cost_per_impression: 0.05,
      impressions: 100,
      impression_count: 1,
    };

    vi.doMock("../redis", () => ({
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
      isRedisReady: vi.fn().mockReturnValue(false),
      redisConnection: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
    }));
    vi.doMock("../utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(async () => {
                  dbReads += 1;
                  return { data: adRow, error: null };
                }),
              })),
            };
          }
          if (table === "deactivated_users") {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn((_c: string, email: string) => ({
                maybeSingle: vi.fn(async () => ({
                  data: deactivatedSet.has(email) ? { email } : null,
                  error: null,
                })),
              })),
            };
          }
          if (table === "users") {
            return {
              select: vi.fn().mockReturnThis(),
              in: vi.fn(async () => ({
                data: [
                  {
                    email: "adv@paayh.com",
                    business_name: "Adv Co",
                    monetized: true,
                    ad_account_status: pubStatus,
                  },
                ],
                error: null,
              })),
            };
          }
          return { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis() };
        }),
      },
    }));

    const { evictAdFromL1FeedCaches } = await import("../utils/cache/evictionRegistry");
    const {
      resolvePublicAdAvailability,
      resolvePublicSharedAdDetail,
      isAdvertiserAccountBlocked,
    } = await import("../ads/publicAdResolver");
    const { resolveSharedAdForFeed } = await import("../feed/sharedAdResolver");

    expect(isAdvertiserAccountBlocked({ ad_account_status: "active" })).toBe(false);
    expect(isAdvertiserAccountBlocked({ ad_account_status: "deactivated" })).toBe(true);
    expect(isAdvertiserAccountBlocked({ ad_account_status: "perm_banned" })).toBe(true);
    expect(isAdvertiserAccountBlocked({ ad_account_status: "temp_banned", ad_ban_until: "2099-01-01T00:00:00Z" })).toBe(true);
    expect(isAdvertiserAccountBlocked({ ad_account_status: "temp_banned", ad_ban_until: "2020-01-01T00:00:00Z" })).toBe(false);

    // 1. Active advertiser -> cached in L1
    expect(await resolvePublicAdAvailability(GUARD_AD_ID)).toEqual({ available: true, adId: GUARD_AD_ID });
    const readsAfterWarm = dbReads;
    expect(await resolvePublicAdAvailability(GUARD_AD_ID)).toEqual({ available: true, adId: GUARD_AD_ID });
    expect(dbReads).toBe(readsAfterWarm); // L1 hit

    // 2. Ban advertiser + call evictAdFromL1FeedCaches() -> immediately evicted from publicAdResolver L1 & blocked
    pubStatus = "perm_banned";
    evictAdFromL1FeedCaches();
    expect(await resolvePublicAdAvailability(GUARD_AD_ID)).toEqual({ available: false, reason: "expired" });
    expect(await resolvePublicSharedAdDetail(GUARD_AD_ID)).toEqual({ available: false, reason: "expired" });
    const sharedRes = await resolveSharedAdForFeed({
      sharedAdId: GUARD_AD_ID,
      offset: 0,
      pageAds: [adRow as any],
      profilesMap: { "adv@paayh.com": { email: "adv@paayh.com" } as any },
    });
    expect(sharedRes.sharedAdUnavailable).toBe(true);
    expect(sharedRes.pageAds).toEqual([]);

    // 3. Deactivated user in deactivated_users table -> also blocked even if users.ad_account_status is active
    pubStatus = "active";
    deactivatedSet = new Set(["adv@paayh.com"]);
    evictAdFromL1FeedCaches();
    expect(await resolvePublicSharedAdDetail(GUARD_AD_ID)).toEqual({ available: false, reason: "expired" });
  });

  it("8. publisherBlockStatus, publicAdResolver, and sharedAdResolver only fall back on missing-column errors and never cache blocked=false on transient DB errors", async () => {
    const ERR_AD_ID = "00000000-0000-4000-8000-000000000002";
    const selectedUserCols: string[] = [];
    let usersError: { code?: string; message: string } | null = null;
    let deactivatedError: { code?: string; message: string } | null = null;
    let pubStatus = "perm_banned";

    const adRow = {
      id: ERR_AD_ID,
      user_email: "flaky@paayh.com",
      ad_content: "Flaky ad",
      ad_media: "",
      completed_at: null,
      is_paused: false,
      cost_per_impression: 0.05,
      impressions: 100,
      impression_count: 1,
    };

    vi.doMock("../redis", () => ({
      default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
      isRedisReady: vi.fn().mockReturnValue(false),
      redisConnection: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
    }));
    vi.doMock("../utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({ data: adRow, error: null })),
              })),
            };
          }
          if (table === "deactivated_users") {
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({
                  data: null,
                  error: deactivatedError,
                })),
              })),
            };
          }
          if (table === "users") {
            let cols = "";
            return {
              select: vi.fn((c: string) => {
                cols = c;
                selectedUserCols.push(c);
                return {
                  in: vi.fn(async () => {
                    if (usersError) return { data: null, error: usersError };
                    if (cols.includes("ad_ban_until")) {
                      return {
                        data: null,
                        error: { code: "42703", message: "column users.ad_ban_until does not exist" },
                      };
                    }
                    return {
                      data: [
                        {
                          email: "flaky@paayh.com",
                          business_name: "Flaky Co",
                          ad_account_status: pubStatus,
                        },
                      ],
                      error: null,
                    };
                  }),
                };
              }),
            };
          }
          return { select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis() };
        }),
      },
    }));

    const {
      isMissingColumnError,
      checkPublisherBlockedByEmail,
      clearBlockedPublisherCache,
      l1BlockedPublisherCache,
    } = await import("../ads/publisherBlockStatus");
    const { resolvePublicSharedAdDetail, evictPublicAdL1Caches } = await import(
      "../ads/publicAdResolver"
    );
    const { resolveSharedAdForFeed } = await import("../feed/sharedAdResolver");

    expect(isMissingColumnError({ code: "42703", message: "missing" })).toBe(true);
    expect(isMissingColumnError({ code: "PGRST204", message: "missing" })).toBe(true);
    expect(isMissingColumnError({ code: "08006", message: "connection reset" })).toBe(false);
    expect(isMissingColumnError({ code: "57014", message: "statement timeout" })).toBe(false);

    // 1. Transient users DB error: NO column-stripped fallback AND does NOT cache blocked=false
    clearBlockedPublisherCache();
    selectedUserCols.length = 0;
    usersError = { code: "08006", message: "connection reset" };
    expect(await checkPublisherBlockedByEmail("flaky@paayh.com")).toBe(false);
    expect(selectedUserCols.length).toBe(1);
    expect(l1BlockedPublisherCache.has("flaky@paayh.com")).toBe(false);

    // 2. Same guard in publicAdResolver & sharedAdResolver (plus non-UUID rejected with zero DB queries)
    evictPublicAdL1Caches();
    selectedUserCols.length = 0;
    await resolvePublicSharedAdDetail(ERR_AD_ID);
    expect(selectedUserCols.length).toBe(1);
    expect(l1BlockedPublisherCache.has("flaky@paayh.com")).toBe(false);

    evictPublicAdL1Caches();
    selectedUserCols.length = 0;
    const nonUuidRes = await resolveSharedAdForFeed({
      sharedAdId: "ad_err_1",
      offset: 0,
      pageAds: [adRow as any],
      profilesMap: {},
    });
    expect(nonUuidRes.sharedAdUnavailable).toBe(true);
    expect(selectedUserCols.length).toBe(0);

    evictPublicAdL1Caches();
    selectedUserCols.length = 0;
    await resolveSharedAdForFeed({
      sharedAdId: ERR_AD_ID,
      offset: 0,
      pageAds: [adRow as any],
      profilesMap: {},
    });
    expect(selectedUserCols.length).toBe(1);
    expect(l1BlockedPublisherCache.has("flaky@paayh.com")).toBe(false);

    // 3. Transient deactivated_users DB error: does NOT cache blocked=false
    usersError = null;
    pubStatus = "active";
    deactivatedError = { code: "57014", message: "statement timeout" };
    evictPublicAdL1Caches();
    expect(await checkPublisherBlockedByEmail("flaky@paayh.com")).toBe(false);
    expect(l1BlockedPublisherCache.has("flaky@paayh.com")).toBe(false);

    // 4. Genuine 42703 missing ad_ban_until column: DOES fall back to ad_account_status and blocks perm_banned
    deactivatedError = null;
    pubStatus = "perm_banned";
    evictPublicAdL1Caches();
    selectedUserCols.length = 0;
    expect(await resolvePublicSharedAdDetail("ad_err_1")).toEqual({
      available: false,
      reason: "expired",
    });
    expect(selectedUserCols.length).toBe(2);
    expect(selectedUserCols[1]).toContain("ad_account_status");
    expect(selectedUserCols[1]).not.toContain("ad_ban_until");
    expect(l1BlockedPublisherCache.get("flaky@paayh.com")?.blocked).toBe(true);
  });
});
