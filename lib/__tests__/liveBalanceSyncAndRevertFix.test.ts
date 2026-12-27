import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyRealtimeUserRowUpdate } from "@/lib/hooks/viewerProfile/profileStateReducers";
import {
  clearClientSyncState,
  patchClientSyncBalance,
  subscribeAppSync,
  triggerAppSyncNow,
  __configureClientSyncForTests,
} from "@/lib/sync/clientSyncCoordinator";
import type { AppSyncPayload } from "@/app/api/sync/route";
import type { ViewerProfileState } from "@/lib/hooks/viewerProfile/types";

function makeViewerProfile(balance: number): ViewerProfileState {
  return {
    email: "earner@paayh.com",
    balance,
    monetization_clicks: 505,
    mutual_count: 10,
    mutuals: [],
    monetized: true,
    has_cancelled_monetization: false,
    monetization_disabled: false,
    is_career: false,
    is_affiliate: false,
    affiliate_role: null,
    suspended_until: null,
    cooldown_until: null,
    cooldown_type: null,
    interest: null,
    country: "Nigeria",
  };
}

function makeSyncPayload(balance: number, clicks = 505): AppSyncPayload {
  return {
    email: "earner@paayh.com",
    sections: ["profile", "wallet"],
    profile: {
      email: "earner@paayh.com",
      balance,
      monetization_clicks: clicks,
      monetized: true,
      has_cancelled_monetization: false,
      mutual_count: 10,
      atw_tier: "ATW1",
      is_career: false,
      is_affiliate: false,
      affiliate_role: null,
      is_agent: false,
      referral_code: null,
      suspended_until: null,
      cooldown_until: null,
      cooldown_type: null,
      lastUpdated: null,
      version: `${balance}|${clicks}`,
    },
    wallet: {
      balance,
      withdrawal: 0,
      pendingPayoutsCount: 0,
      version: `${balance}`,
    },
  };
}

describe("Live balance sync setState-in-render & revert fix", () => {
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    clearClientSyncState();
    __configureClientSyncForTests({ initialDelayMs: 60_000, baseIntervalMs: 60_000 });
    Object.defineProperty(globalThis, "window", {
      value: {
        dispatchEvent: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: {
        hidden: false,
        visibilityState: "visible",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    clearClientSyncState();
    __configureClientSyncForTests(null);
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: origDocument, configurable: true, writable: true });
    globalThis.fetch = origFetch;
  });

  it("applyRealtimeUserRowUpdate is pure and never dispatches window events inside state updater", () => {
    const dispatchSpy = vi.spyOn(globalThis.window, "dispatchEvent");
    const next = applyRealtimeUserRowUpdate(makeViewerProfile(100), "earner@paayh.com", {
      email: "earner@paayh.com",
      balance: 115,
      monetization_clicks: 506,
    });
    expect(next?.balance).toBe(115);
    expect(next?.monetization_clicks).toBe(506);
    expect(dispatchSpy).not.toHaveBeenCalled();
  });

  it("patchClientSyncBalance blocks stale pre-earn /api/sync responses and lagging replicas from reverting balance", async () => {
    let resolveInFlight!: (res: Response) => void;
    const fetchMock = vi.fn().mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveInFlight = resolve;
        })
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const receivedBalances: number[] = [];
    const unsub = subscribeAppSync("earner@paayh.com", (snap) => {
      if (snap.profile) receivedBalances.push(snap.profile.balance);
    });

    // Start /api/sync BEFORE earn commits
    const syncPromise = triggerAppSyncNow({ force: true });

    // Earn completes with authoritative balance 115
    patchClientSyncBalance("earner@paayh.com", 115, { clicks: 506, isEarn: true });

    // Now the stale pre-earn /api/sync resolves with old balance 100
    resolveInFlight(
      new Response(JSON.stringify(makeSyncPayload(100, 505)), {
        status: 200,
        headers: { "Content-Type": "application/json", etag: 'W/"stale"' },
      })
    );
    const out = await syncPromise;
    expect(out?.profile?.balance).toBe(115);
    expect(out?.wallet?.balance).toBe(115);
    expect(receivedBalances).toEqual([115]);

    // A second /api/sync hitting a lagging replica within 15s still cannot revert 115 -> 100
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(makeSyncPayload(100, 505)), {
        status: 200,
        headers: { "Content-Type": "application/json", etag: 'W/"lag"' },
      })
    );
    const lagOut = await triggerAppSyncNow({ force: true });
    expect(lagOut?.profile?.balance).toBe(115);
    expect(lagOut?.wallet?.balance).toBe(115);

    // A legitimate withdrawal/transfer lowering balance (isEarn: false) clears the earn floor immediately
    patchClientSyncBalance("earner@paayh.com", 50, { isEarn: false });
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(makeSyncPayload(50, 506)), {
        status: 200,
        headers: { "Content-Type": "application/json", etag: 'W/"after-wd"' },
      })
    );
    const wdOut = await triggerAppSyncNow({ force: true });
    expect(wdOut?.profile?.balance).toBe(50);

    unsub();
  });

  it("useFeedActions never optimistically inflates wallet balance before server response", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.join(process.cwd(), "lib/hooks/useFeedActions.ts"),
      "utf8"
    );
    const earnStart = src.indexOf("const handleAdEarn = useCallback(");
    const earnEnd = src.indexOf("const handleAdMutual = useCallback(");
    expect(earnStart).toBeGreaterThan(-1);
    expect(earnEnd).toBeGreaterThan(earnStart);

    const handleAdEarnSrc = src.slice(earnStart, earnEnd);
    const fetchIdx = handleAdEarnSrc.indexOf('fetch("/api/earn"');
    expect(fetchIdx).toBeGreaterThan(-1);

    const preFetch = handleAdEarnSrc.slice(0, fetchIdx);
    const postFetch = handleAdEarnSrc.slice(fetchIdx);

    expect(preFetch).not.toContain("updateBalance(");
    expect(preFetch).not.toContain("onEarnSuccess?.(");
    expect(postFetch).not.toContain("diff = isMonetized ? rate - expectedRate");
    expect(postFetch).toContain("syncEarnSuccessResponse({");
    expect(postFetch).toContain("else if (isMonetized && Number.isFinite(rate) && rate > 0)");
  });

  it("profileCache shares one globalThis L1 map with short TTL and expires stale balances quickly", async () => {
    const { setCachedProfile, getCachedProfile, evictL1ProfileCache } = await import(
      "@/lib/utils/cache/profileCache"
    );
    const email = "l1cache-test@paayh.com";
    await setCachedProfile(email, { email, balance: 113 });
    expect((globalThis as any).__xeaL1ProfileCache?.has(email)).toBe(true);
    expect((await getCachedProfile<any>(email))?.balance).toBe(113);

    // Expires after 5s instead of lingering for 60s across separate workers
    vi.advanceTimersByTime(5_001);
    expect(await getCachedProfile<any>(email)).toBeNull();

    // Explicit eviction clears immediately
    await setCachedProfile(email, { email, balance: 125 });
    evictL1ProfileCache(email);
    expect((globalThis as any).__xeaL1ProfileCache?.has(email)).toBe(false);
  });

  it("syncPostEarnCaches evicts L1 profile cache unconditionally even before Redis guard", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(path.join(process.cwd(), "lib/earn/redisSync.ts"), "utf8");
    const fnStart = src.indexOf("export async function syncPostEarnCaches");
    expect(fnStart).toBeGreaterThan(-1);
    const fnEnd = src.indexOf("export async function syncPacingAndSeenSet", fnStart);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const body = src.slice(fnStart, fnEnd);
    const evictIdx = body.indexOf("evictL1ProfileCache?.(emailKey)");
    const guardIdx = body.indexOf("if (!isRedisReady()) return;");
    expect(evictIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeGreaterThan(evictIdx);
  });
});
