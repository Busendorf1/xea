import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

type EdgePinModule = {
  handleWalletPinStatus: (
    supabase: unknown,
    cleanEmail: string,
  ) => Promise<Response>;
};

describe("Recommendation #2 — Wallet PIN status must not return hasPin: false on DB errors", () => {
  const email = "pin-status-rec2@paayh.com";
  let mockGetAuthenticatedEmail: ReturnType<typeof vi.fn>;
  let mockCheckRateLimit: ReturnType<typeof vi.fn>;
  let mockFetchUserForPin: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    mockGetAuthenticatedEmail = vi.fn().mockResolvedValue(email);
    mockCheckRateLimit = vi.fn().mockResolvedValue({ allowed: true });
    mockFetchUserForPin = vi.fn();

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: mockGetAuthenticatedEmail,
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: mockCheckRateLimit,
      getClientIp: () => "127.0.0.1",
    }));
    vi.doMock("../../app/api/wallet/pin/pinStorageAndReset", () => ({
      fetchUserForPin: mockFetchUserForPin,
      formatTryAgainMins: (m: number) => `${m} mins`,
      handleWalletPinReset: vi.fn(),
      saveUserPinHash: vi.fn(),
      saveUserPinHashWithSecurityHold: vi.fn(),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete (globalThis as unknown as { Deno?: unknown }).Deno;
  });

  describe("Web GET /api/wallet/pin", () => {
    it("returns 503 PIN_STATUS_UNAVAILABLE (not 200 hasPin: false) when fetchUserForPin returns a DB error", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetchUserForPin.mockResolvedValue({
        user: null,
        usePassphraseFallback: false,
        error: { code: "57014", message: "canceling statement due to statement timeout" },
      });

      const { GET } = await import("../../app/api/wallet/pin/route");
      const res = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      const json = await res.json();

      expect(res.status).toBe(503);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(json.code).toBe("PIN_STATUS_UNAVAILABLE");
      expect(json).not.toHaveProperty("hasPin");
      expect(errSpy).toHaveBeenCalled();
    });

    it("returns 503 PIN_STATUS_UNAVAILABLE (not 200 hasPin: false) when fetchUserForPin throws", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFetchUserForPin.mockRejectedValue(new Error("ECONNRESET"));

      const { GET } = await import("../../app/api/wallet/pin/route");
      const res = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      const json = await res.json();

      expect(res.status).toBe(503);
      expect(json.code).toBe("PIN_STATUS_UNAVAILABLE");
      expect(json).not.toHaveProperty("hasPin");
      expect(errSpy).toHaveBeenCalled();
    });

    it("returns 404 USER_NOT_FOUND (not 200 hasPin: false) when user row is missing", async () => {
      mockFetchUserForPin.mockResolvedValue({
        user: null,
        usePassphraseFallback: false,
        error: null,
      });

      const { GET } = await import("../../app/api/wallet/pin/route");
      const res = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      const json = await res.json();

      expect(res.status).toBe(404);
      expect(json.code).toBe("USER_NOT_FOUND");
      expect(json).not.toHaveProperty("hasPin");
    });

    it("returns 200 { hasPin: true } for users with wallet_pin_hash or legacy passphrase PIN", async () => {
      const { GET } = await import("../../app/api/wallet/pin/route");

      mockFetchUserForPin.mockResolvedValueOnce({
        user: { id: "u1", email, wallet_pin_hash: "pin:v2:salt:hash", passphrase: null },
        usePassphraseFallback: false,
        error: null,
      });
      const r1 = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      expect(r1.status).toBe(200);
      expect(await r1.json()).toEqual({ hasPin: true });

      mockFetchUserForPin.mockResolvedValueOnce({
        user: { id: "u1", email, wallet_pin_hash: null, passphrase: "pin:v2:legacy:hash" },
        usePassphraseFallback: true,
        error: null,
      });
      const r2 = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      expect(r2.status).toBe(200);
      expect(await r2.json()).toEqual({ hasPin: true });
    });

    it("returns 200 { hasPin: false } only when user row exists with no stored PIN hash", async () => {
      mockFetchUserForPin.mockResolvedValue({
        user: { id: "u1", email, wallet_pin_hash: null, passphrase: null },
        usePassphraseFallback: false,
        error: null,
      });

      const { GET } = await import("../../app/api/wallet/pin/route");
      const res = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ hasPin: false });
    });

    it("preserves 401 when unauthenticated and 429 when rate-limited", async () => {
      const { GET } = await import("../../app/api/wallet/pin/route");

      mockGetAuthenticatedEmail.mockResolvedValueOnce(null);
      const r401 = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      expect(r401.status).toBe(401);

      mockCheckRateLimit.mockResolvedValueOnce({ allowed: false });
      const r429 = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      expect(r429.status).toBe(429);
    });
  });

  describe("Edge handleWalletPinStatus", () => {
    let edgePin: EdgePinModule;

    beforeEach(async () => {
      (globalThis as unknown as { Deno: { env: { get: (k: string) => string | undefined } } }).Deno = {
        env: { get: () => "" },
      };
      const edgePinPath = "../../supabase/functions/user-action/pin.ts";
      edgePin = (await import(/* @vite-ignore */ edgePinPath)) as EdgePinModule;
    });

    function makeMockSupabase(result: () => Promise<{ data: unknown; error: unknown }>) {
      return {
        from: vi.fn(() => ({
          select: vi.fn(() => {
            const chain: Record<string, unknown> = {
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn(result),
            };
            return chain;
          }),
        })),
        rpc: vi.fn(async () => ({ data: null, error: { message: "rpc unavailable" } })),
      };
    }

    it("returns 503 PIN_STATUS_UNAVAILABLE (not 200 hasPin: false) on DB error", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const supabase = makeMockSupabase(async () => ({
        data: null,
        error: { code: "57014", message: "statement timeout" },
      }));

      const res = await edgePin.handleWalletPinStatus(supabase, email);
      const json = await res.json();

      expect(res.status).toBe(503);
      expect(json.code).toBe("PIN_STATUS_UNAVAILABLE");
      expect(json).not.toHaveProperty("hasPin");
      expect(errSpy).toHaveBeenCalled();
    });

    it("returns 503 PIN_STATUS_UNAVAILABLE when fallback query after missing lockout column fails", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let call = 0;
      const supabase = makeMockSupabase(async () => {
        call += 1;
        if (call === 1) {
          return {
            data: null,
            error: { message: "column users.wallet_pin_failed_attempts does not exist" },
          };
        }
        return { data: null, error: { code: "08006", message: "connection failure" } };
      });

      const res = await edgePin.handleWalletPinStatus(supabase, email);
      const json = await res.json();

      expect(res.status).toBe(503);
      expect(json.code).toBe("PIN_STATUS_UNAVAILABLE");
      expect(json).not.toHaveProperty("hasPin");
      expect(errSpy).toHaveBeenCalled();
    });

    it("returns 503 immediately without running fallback query when transient error mentions lockout column", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let call = 0;
      const supabase = makeMockSupabase(async () => {
        call += 1;
        return {
          data: null,
          error: { code: "57014", message: "statement timeout reading wallet_pin_failed_attempts" },
        };
      });

      const res = await edgePin.handleWalletPinStatus(supabase, email);
      const json = await res.json();

      expect(res.status).toBe(503);
      expect(json.code).toBe("PIN_STATUS_UNAVAILABLE");
      expect(json).not.toHaveProperty("hasPin");
      expect(call).toBe(1);
      expect(errSpy).toHaveBeenCalled();
    });

    it("returns 503 PIN_STATUS_UNAVAILABLE when Supabase query throws", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const supabase = makeMockSupabase(async () => {
        throw new Error("network unreachable");
      });

      const res = await edgePin.handleWalletPinStatus(supabase, email);
      const json = await res.json();

      expect(res.status).toBe(503);
      expect(json.code).toBe("PIN_STATUS_UNAVAILABLE");
      expect(json).not.toHaveProperty("hasPin");
      expect(errSpy).toHaveBeenCalled();
    });

    it("returns 404 USER_NOT_FOUND when user row is missing", async () => {
      const supabase = makeMockSupabase(async () => ({ data: null, error: null }));

      const res = await edgePin.handleWalletPinStatus(supabase, email);
      const json = await res.json();

      expect(res.status).toBe(404);
      expect(json.code).toBe("USER_NOT_FOUND");
      expect(json).not.toHaveProperty("hasPin");
    });

    it("returns 200 hasPin: true/false with lockout metadata for valid user rows", async () => {
      const futureLock = new Date(Date.now() + 120_000).toISOString();
      const supabaseWithPin = makeMockSupabase(async () => ({
        data: {
          id: "u1",
          email,
          wallet_pin_hash: "pin:v2:salt:hash",
          passphrase: null,
          wallet_pin_failed_attempts: 5,
          wallet_pin_locked_until: futureLock,
        },
        error: null,
      }));
      const rTrue = await edgePin.handleWalletPinStatus(supabaseWithPin, email);
      const jTrue = await rTrue.json();
      expect(rTrue.status).toBe(200);
      expect(jTrue.hasPin).toBe(true);
      expect(jTrue.isLocked).toBe(true);
      expect(jTrue.remainingSeconds).toBeGreaterThan(0);
      expect(jTrue.attemptsLeft).toBe(0);

      const supabaseWithoutPin = makeMockSupabase(async () => ({
        data: {
          id: "u2",
          email,
          wallet_pin_hash: null,
          passphrase: null,
          wallet_pin_failed_attempts: 0,
          wallet_pin_locked_until: null,
        },
        error: null,
      }));
      const rFalse = await edgePin.handleWalletPinStatus(supabaseWithoutPin, email);
      const jFalse = await rFalse.json();
      expect(rFalse.status).toBe(200);
      expect(jFalse).toEqual({
        hasPin: false,
        isLocked: false,
        remainingSeconds: 0,
        attemptsLeft: 5,
      });
    });
  });

  describe("Real fetchUserForPin + GET /api/wallet/pin circuit-breaker regression", () => {
    it("does NOT poison walletPinColumnMissingUntil on transient DB errors mentioning wallet_pin_hash", async () => {
      vi.resetModules();
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const selectedCols: string[] = [];
      let callIndex = 0;
      const responses = [
        {
          data: null,
          error: { code: "57014", message: "canceling statement due to statement timeout on wallet_pin_hash" },
        },
        {
          data: null,
          error: { code: "42501", message: "permission denied for column wallet_pin_hash" },
        },
        {
          data: null,
          error: { message: "timeout while reading wallet_pin_hash" },
        },
        {
          data: {
            id: "u1",
            email,
            wallet_pin_hash: "pin:v2:salt:hash",
            passphrase: null,
            wallet_pin_failed_attempts: 0,
            wallet_pin_locked_until: null,
          },
          error: null,
        },
      ];

      vi.doUnmock("../../app/api/wallet/pin/pinStorageAndReset");
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn((cols: string) => {
              selectedCols.push(cols);
              const chain: Record<string, unknown> = {
                eq: vi.fn(() => chain),
                maybeSingle: vi.fn(async () => responses[callIndex++]),
              };
              return chain;
            }),
            update: vi.fn(() => ({
              eq: vi.fn(async () => ({
                error: { code: "57014", message: "statement timeout updating wallet_pin_hash" },
              })),
            })),
          })),
          rpc: vi.fn(),
        },
      }));

      const storage = await import("../../app/api/wallet/pin/pinStorageAndReset");
      storage.__resetWalletPinColumnMissingCacheForTests();
      const { GET } = await import("../../app/api/wallet/pin/route");

      // Three transient errors mentioning wallet_pin_hash must all return 503 (never fallback to passphrase / hasPin: false)
      for (let i = 0; i < 3; i++) {
        const res = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
        const json = await res.json();
        expect(res.status).toBe(503);
        expect(json.code).toBe("PIN_STATUS_UNAVAILABLE");
        expect(json).not.toHaveProperty("hasPin");
      }

      // saveUserPinHash transient error mentioning wallet_pin_hash must NOT trip the circuit breaker either
      const saveRes = await storage.saveUserPinHash("u1", "pin:v2:new:hash", false);
      expect(saveRes.error?.code).toBe("57014");

      // Recovery request must STILL select wallet_pin_hash and report hasPin: true
      const okRes = await GET(new NextRequest("https://paayh.com/api/wallet/pin"));
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ hasPin: true });
      expect(selectedCols).toHaveLength(4);
      expect(selectedCols[3]).toContain("wallet_pin_hash");
      expect(errSpy).toHaveBeenCalled();
    });

    it("falls back cleanly on real 42703 missing lockout column without dropping wallet_pin_hash, and refuses unrelated 42703", async () => {
      vi.resetModules();
      const selectedCols: string[] = [];
      let mode: "missing_lockout" | "missing_other" | "missing_pin_hash" = "missing_lockout";
      let step = 0;

      vi.doUnmock("../../app/api/wallet/pin/pinStorageAndReset");
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn(() => ({
            select: vi.fn((cols: string) => {
              selectedCols.push(cols);
              const chain: Record<string, unknown> = {
                eq: vi.fn(() => chain),
                maybeSingle: vi.fn(async () => {
                  step += 1;
                  if (mode === "missing_lockout") {
                    if (step === 1) {
                      return {
                        data: null,
                        error: { code: "42703", message: "column users.wallet_pin_failed_attempts does not exist" },
                      };
                    }
                    return {
                      data: { id: "u1", email, wallet_pin_hash: "pin:v2:salt:hash", passphrase: null },
                      error: null,
                    };
                  }
                  if (mode === "missing_other") {
                    return {
                      data: null,
                      error: { code: "42703", message: "column users.username does not exist" },
                    };
                  }
                  if (step === 1) {
                    return {
                      data: null,
                      error: { code: "PGRST204", message: "Could not find the 'wallet_pin_hash' column of 'users' in the schema cache" },
                    };
                  }
                  return {
                    data: { id: "u1", email, passphrase: "pin:v2:legacy:hash" },
                    error: null,
                  };
                }),
              };
              return chain;
            }),
          })),
          rpc: vi.fn(),
        },
      }));

      const storage = await import("../../app/api/wallet/pin/pinStorageAndReset");

      storage.__resetWalletPinColumnMissingCacheForTests();
      step = 0;
      selectedCols.length = 0;
      mode = "missing_lockout";
      const rLockout = await storage.fetchUserForPin(email);
      expect(rLockout.error).toBeNull();
      expect(rLockout.usePassphraseFallback).toBe(false);
      expect(rLockout.user?.wallet_pin_hash).toBe("pin:v2:salt:hash");
      expect(selectedCols[1]).toContain("wallet_pin_hash");

      storage.__resetWalletPinColumnMissingCacheForTests();
      step = 0;
      selectedCols.length = 0;
      mode = "missing_other";
      const rOther = await storage.fetchUserForPin(email);
      expect(rOther.error?.code).toBe("42703");
      expect(rOther.usePassphraseFallback).toBe(false);
      expect(selectedCols).toHaveLength(1);

      storage.__resetWalletPinColumnMissingCacheForTests();
      step = 0;
      selectedCols.length = 0;
      mode = "missing_pin_hash";
      const rMissingPin = await storage.fetchUserForPin(email);
      expect(rMissingPin.error).toBeNull();
      expect(rMissingPin.usePassphraseFallback).toBe(true);
      expect(rMissingPin.user?.passphrase).toBe("pin:v2:legacy:hash");
    });
  });

  describe("Web DashboardWalletCard & WalletPinModal status-error guard", () => {
    it("opens retryable status_error mode instead of setup mode on both prompt and change flows, with stale-request cancellation", () => {
      const cardSrc = fs.readFileSync(
        path.join(process.cwd(), "components/DashboardClient/DashboardWalletCard.tsx"),
        "utf8",
      );
      const modalSrc = fs.readFileSync(
        path.join(process.cwd(), "components/DashboardClient/WalletPinModal.tsx"),
        "utf8",
      );

      expect(cardSrc).toContain('setPinMode("status_error")');
      expect(cardSrc).toContain("confirmHasPinOrShowError");
      expect(cardSrc).toContain("pinStatusReqSeqRef");
      expect(cardSrc).toContain('cache: "no-store"');
      expect(cardSrc).toContain("pendingStatusRetryRef");
      expect(cardSrc).not.toContain('setPinMode(hasPin ? "change" : "setup")');
      expect(cardSrc).toMatch(/if\s*\(!r\.ok\)\s*\{\s*if\s*\(active\)\s*pinStatusCheckedRef\.current\s*=\s*false;/);
      expect(modalSrc).toContain('"status_error"');
      expect(modalSrc).toContain("onRetryStatus?.()");
    });
  });
});
