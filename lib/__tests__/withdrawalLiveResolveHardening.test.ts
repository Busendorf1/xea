import fs from "fs";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { mockUndiciFetch, mockProxyAgentCtor, mockRedisGet, mockRedisSet, mockListBanksWithSource } =
  vi.hoisted(() => ({
    mockUndiciFetch: vi.fn(),
    mockProxyAgentCtor: vi.fn(),
    mockRedisGet: vi.fn(),
    mockRedisSet: vi.fn(),
    mockListBanksWithSource: vi.fn(),
  }));

vi.mock("undici", () => ({
  fetch: (...args: any[]) => mockUndiciFetch(...args),
  ProxyAgent: function MockProxyAgent(this: any, url: string) {
    mockProxyAgentCtor(url);
    this.url = url;
  },
}));

vi.mock("@/lib/redis", () => ({
  __esModule: true,
  isRedisReady: () => true,
  default: {
    get: (...args: any[]) => mockRedisGet(...args),
    set: (...args: any[]) => mockRedisSet(...args),
    del: vi.fn().mockResolvedValue(1),
  },
}));

vi.mock("@/lib/edgeRateLimit", () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  getClientIp: () => "127.0.0.1",
}));

describe("Withdrawal live bank list, koraFetch proxy pairing, and resolve modal hardening", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    mockRedisGet.mockResolvedValue(null);
    mockRedisSet.mockResolvedValue("OK");
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("koraFetch pairs undici.fetch with undici ProxyAgent when FIXIE_URL is set, and uses global fetch when unset", async () => {
    const { koraFetch } = await import("@/lib/payment/koraFetch");

    const globalMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = globalMock as unknown as typeof fetch;

    vi.stubEnv("FIXIE_URL", "");
    vi.stubEnv("KORA_PROXY_URL", "");
    await koraFetch("https://api.korapay.com/test", { method: "GET" }, 5000);
    expect(globalMock).toHaveBeenCalledTimes(1);
    expect(mockUndiciFetch).not.toHaveBeenCalled();

    vi.stubEnv("FIXIE_URL", "https://proxy.example.com:443");
    mockUndiciFetch.mockResolvedValueOnce({ ok: true, status: 200 });
    await koraFetch("https://api.korapay.com/merchant/api/v1/misc/banks/resolve", {
      method: "POST",
      body: "{}",
    });
    expect(mockProxyAgentCtor).toHaveBeenCalledWith("https://proxy.example.com:443");
    expect(mockUndiciFetch).toHaveBeenCalledTimes(1);
    expect(mockUndiciFetch.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      body: "{}",
      dispatcher: { url: "https://proxy.example.com:443" },
    });
    expect(globalMock).toHaveBeenCalledTimes(1);

    // allowDirectFallback=true falls back to direct global fetch on proxy transport error or 407
    mockUndiciFetch.mockRejectedValueOnce(new Error("Proxy connection failed"));
    globalMock.mockResolvedValueOnce({ ok: true, status: 200 });
    await koraFetch(
      "https://api.korapay.com/merchant/api/v1/misc/banks/resolve",
      { method: "POST", body: "{}" },
      5000,
      { allowDirectFallback: true }
    );
    expect(globalMock).toHaveBeenCalledTimes(2);

    mockUndiciFetch.mockResolvedValueOnce({ ok: false, status: 407 });
    globalMock.mockResolvedValueOnce({ ok: true, status: 200 });
    const res407Fallback = await koraFetch(
      "https://api.korapay.com/merchant/api/v1/misc/banks/resolve",
      { method: "POST", body: "{}" },
      5000,
      { allowDirectFallback: true }
    );
    expect(res407Fallback.status).toBe(200);
    expect(globalMock).toHaveBeenCalledTimes(3);

    // Third consecutive proxy failure opens the circuit breaker so the 4th call bypasses undiciFetch immediately
    mockUndiciFetch.mockRejectedValueOnce(new Error("Proxy still down"));
    globalMock.mockResolvedValueOnce({ ok: true, status: 200 });
    await koraFetch(
      "https://api.korapay.com/merchant/api/v1/misc/banks/resolve",
      { method: "POST", body: "{}" },
      5000,
      { allowDirectFallback: true }
    );
    const undiciCallsBeforeOpen = mockUndiciFetch.mock.calls.length;
    globalMock.mockResolvedValueOnce({ ok: true, status: 200 });
    await koraFetch(
      "https://api.korapay.com/merchant/api/v1/misc/banks/resolve",
      { method: "POST", body: "{}" },
      5000,
      { allowDirectFallback: true }
    );
    expect(mockUndiciFetch).toHaveBeenCalledTimes(undiciCallsBeforeOpen);
    expect(globalMock).toHaveBeenCalledTimes(5);

    // Without allowDirectFallback (e.g. disbursements), proxy errors still fail closed
    mockUndiciFetch.mockRejectedValueOnce(new Error("Proxy connection failed"));
    await expect(
      koraFetch("https://api.korapay.com/merchant/api/v1/transactions/disburse", {
        method: "POST",
        body: "{}",
      })
    ).rejects.toThrow("Proxy connection failed");
  });

  it("KoraService.listBanksWithSource marks fallback when keys are missing or /misc/banks returns 401 without caching fallback in Redis", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KORA_SECRET_KEY", "");
    vi.stubEnv("KORAPAY_SECRET_KEY", "");
    vi.stubEnv("KORA_SECRET", "");
    vi.stubEnv("NEXT_PUBLIC_KORA_PUBLIC_KEY", "");
    vi.stubEnv("KORA_PUBLIC_KEY", "");
    vi.stubEnv("KORAPAY_PUBLIC_KEY", "");
    vi.stubEnv("KORA_LIVE_PUBLIC_KEY", "");

    const { KoraService } = await import("@/lib/payment/kora");
    const noKeyRes = await KoraService.listBanksWithSource();
    expect(noKeyRes.isFallback).toBe(true);
    expect(noKeyRes.banks.length).toBeGreaterThanOrEqual(35);
    expect(mockRedisSet).not.toHaveBeenCalled();

    // Missing pk_* while sk_* is present triggers 401 on /misc/banks -> must return isFallback=true
    // and activate short L1 cooldown so subsequent calls don't stampede /misc/banks
    vi.stubEnv("KORA_SECRET_KEY", "sk_live_only_secret");
    const bank401Fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ status: false, message: "Invalid authentication token" }),
    });
    global.fetch = bank401Fetch as unknown as typeof fetch;

    const authFailRes = await KoraService.listBanksWithSource();
    expect(authFailRes.isFallback).toBe(true);
    expect(mockRedisSet).not.toHaveBeenCalled();

    const cooldownRes = await KoraService.listBanksWithSource();
    expect(cooldownRes.isFallback).toBe(true);
    expect(bank401Fetch).toHaveBeenCalledTimes(1);

    // Reset module state to test pk_* success path cleanly without waiting for cooldown
    vi.resetModules();
    vi.stubEnv("KORA_SECRET_KEY", "");
    vi.stubEnv("NEXT_PUBLIC_KORA_PUBLIC_KEY", "pk_live_public_ok");
    const { KoraService: FreshKora } = await import("@/lib/payment/kora");
    const liveFetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        status: true,
        data: [{ name: "Opay", code: "305" }],
      }),
    });
    global.fetch = liveFetch as unknown as typeof fetch;

    // Concurrent calls coalesce into a single upstream request (single-flight)
    const [liveRes1, liveRes2] = await Promise.all([
      FreshKora.listBanksWithSource(),
      FreshKora.listBanksWithSource(),
    ]);
    expect(liveFetch).toHaveBeenCalledTimes(1);
    expect(liveRes1.isFallback).toBe(false);
    expect(liveRes2.isFallback).toBe(false);
    expect(liveRes1.banks).toEqual([
      { name: "Opay", code: "305", slug: undefined, country: undefined },
    ]);
    expect(mockRedisSet).toHaveBeenCalledTimes(1);
  });

  it("KoraService.resolveAccount coalesces concurrent lookups and negatively caches terminal 400 errors", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("FIXIE_URL", "");
    vi.stubEnv("KORA_PROXY_URL", "");
    vi.stubEnv("KORA_SECRET_KEY", "sk_live_test_secret");

    const { KoraService } = await import("@/lib/payment/kora");

    // 1. Concurrent identical lookups share one upstream call
    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFetch = r;
    });
    const okFetch = vi.fn(async () => {
      await gate;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: { account_number: "0123456789", account_name: "JANE DOE", bank_code: "058" },
        }),
      };
    });
    global.fetch = okFetch as unknown as typeof fetch;

    const p1 = KoraService.resolveAccount("0123456789", "058");
    const p2 = KoraService.resolveAccount("0123456789", "058");
    releaseFetch();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(okFetch).toHaveBeenCalledTimes(1);
    expect(r1.account_name).toBe("JANE DOE");
    expect(r2.account_name).toBe("JANE DOE");

    // 2. Terminal 400 invalid account is negatively cached (L1 + Redis 5m)
    const badFetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ status: false, message: "We couldn't find this bank account." }),
    });
    global.fetch = badFetch as unknown as typeof fetch;

    await expect(KoraService.resolveAccount("9999999999", "058")).rejects.toThrow(
      /couldn't find this bank account/i
    );
    await expect(KoraService.resolveAccount("9999999999", "058")).rejects.toThrow(
      /couldn't find this bank account/i
    );
    expect(badFetch).toHaveBeenCalledTimes(1);
    expect(mockRedisSet).toHaveBeenCalledWith(
      "bank:resolve:neg:058:9999999999",
      expect.stringContaining("couldn't find this bank account"),
      "EX",
      300
    );
  });

  it("GET /api/withdrawals/banks uses a short edge TTL on fallback and caches live lists for 24h", async () => {
    vi.doMock("@/lib/payment/payoutProvider", () => ({
      PayoutProvider: {
        listBanksWithSource: (...args: any[]) => mockListBanksWithSource(...args),
      },
    }));
    const { GET } = await import("@/app/api/withdrawals/banks/route");

    mockListBanksWithSource.mockResolvedValueOnce({
      banks: [{ name: "Opay (Paycom)", code: "305" }],
      isFallback: true,
    });
    const fallbackRes = await GET(new NextRequest("http://localhost:3000/api/withdrawals/banks"));
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("Cache-Control")).toContain("s-maxage=30");
    expect(fallbackRes.headers.get("CDN-Cache-Control")).toContain("s-maxage=30");
    expect(fallbackRes.headers.get("X-Bank-List-Source")).toBe("fallback");

    mockListBanksWithSource.mockResolvedValueOnce({
      banks: [{ name: "Opay", code: "305" }],
      isFallback: false,
    });
    const liveRes = await GET(new NextRequest("http://localhost:3000/api/withdrawals/banks"));
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get("CDN-Cache-Control")).toContain("s-maxage=86400");
    expect(liveRes.headers.get("X-Bank-List-Source")).toBe("live");
  });

  it("next.config.ts externalizes undici and WithdrawalModal clears stale name on beneficiary select + surfaces retryable 502 error", () => {
    const root = process.cwd();
    const nextCfg = fs.readFileSync(path.join(root, "next.config.ts"), "utf8");
    const modalSrc = fs.readFileSync(
      path.join(root, "components/DashboardClient/WithdrawalModal.tsx"),
      "utf8"
    );

    expect(nextCfg).toMatch(/serverExternalPackages:[^\n]*"undici"/);
    expect(modalSrc).toContain('setResolvedAccountName("");');
    expect(modalSrc).toContain("const ctrl = new AbortController();");
    expect(modalSrc).toContain('cache: "no-store"');
    expect(modalSrc).toContain("res.status === 502");
  });

  it("Edge koraDisbursement matches web hardening (proxy circuit breaker, direct fallback, banks cache/cooldown, single-flight, negative cache, retry jitter)", () => {
    const edgeSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/_shared/koraDisbursement.ts"),
      "utf8"
    );

    expect(edgeSrc).toContain("EDGE_PROXY_FAIL_THRESHOLD");
    expect(edgeSrc).toContain("EDGE_PROXY_OPEN_MS");
    expect(edgeSrc).toContain("EDGE_RESOLVE_PROXY_TIMEOUT_MS");
    expect(edgeSrc).toContain("allowDirectFallback: true");
    expect(edgeSrc).toContain("edgeBanksCache");
    expect(edgeSrc).toContain("edgeBanksFallbackUntil");
    expect(edgeSrc).toContain("inFlightBanksPromise");
    expect(edgeSrc).toContain("inFlightResolveMap");
    expect(edgeSrc).toContain("resolveNegCache");
    expect(edgeSrc).toContain("retryDelayWithJitter");
    // Disbursement must keep strict proxy options (allowDirectFallback: false)
    expect(edgeSrc).toMatch(
      /proxyOpts\s*=\s*getKoraProxyFetchOptions\(koraKey,\s*\{\s*allowDirectFallback:\s*false\s*\}\)/
    );
    expect(edgeSrc).toMatch(/transactions\/disburse[\s\S]*\.\.\.proxyOpts/);
  });
});
