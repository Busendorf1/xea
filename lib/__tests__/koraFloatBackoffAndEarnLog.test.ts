import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

describe("Kora float 401/403 auth backoff & earn log email masking", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("caches 401 from Kora /balances for 5m, retries on bypassCache or invalidateBalanceCache()", async () => {
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockResolvedValue("OK"),
        del: vi.fn().mockResolvedValue(1),
      },
      isRedisReady: () => false,
    }));

    const { KoraService } = await import("@/lib/payment/kora");
    const unauthorizedErr = Object.assign(new Error("You are not authorized to access this resource"), {
      status: 401,
    });
    const spy = vi.spyOn(KoraService, "getBalances").mockRejectedValueOnce(unauthorizedErr);

    // 1. First call hits Kora and throws 401
    await expect(KoraService.getNairaBalance(false)).rejects.toMatchObject({ status: 401 });
    expect(spy).toHaveBeenCalledTimes(1);

    // 2. Subsequent non-bypass call uses cached auth backoff without hitting Kora
    await expect(KoraService.getNairaBalance(false)).rejects.toMatchObject({
      status: 401,
      isAuthBackoff: true,
    });
    expect(spy).toHaveBeenCalledTimes(1);

    // 3. Explicit refresh (bypassCache = true) retries Kora and clears backoff on success
    spy.mockResolvedValueOnce([{ currency: "NGN", available_balance: 250000, pending_balance: 0 }]);
    await expect(KoraService.getNairaBalance(true)).resolves.toBe(250000);
    expect(spy).toHaveBeenCalledTimes(2);

    // 4. Subsequent non-bypass call returns cached success balance
    await expect(KoraService.getNairaBalance(false)).resolves.toBe(250000);
    expect(spy).toHaveBeenCalledTimes(2);

    // 5. invalidateBalanceCache clears both balance and auth failure caches
    await KoraService.invalidateBalanceCache();
    spy.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { status: 403 }));
    await expect(KoraService.getNairaBalance(false)).rejects.toMatchObject({ status: 403 });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it("masks personal email addresses before writing earn initiation logs", async () => {
    const { maskEmailForLog } = await import("@/lib/earn/claimProcessor");
    expect(maskEmailForLog("nonsom019@gmail.com")).toBe("no***@gmail.com");
    expect(maskEmailForLog("a@paayh.com")).toBe("a***@paayh.com");
    expect(maskEmailForLog("ab@paayh.com")).toBe("a***@paayh.com");
    expect(maskEmailForLog("")).toBe("***");
    expect(maskEmailForLog("not-an-email")).toBe("***");
  });
});
