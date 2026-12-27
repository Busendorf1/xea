import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

afterEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
});

describe("Step 7 — Web & Edge P2 parity polish", () => {
  it("walletPinHelper pre-mutex 429 lockout includes code: PIN_LOCKED", async () => {
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      default: {
        get: vi.fn().mockResolvedValue("5"),
        ttl: vi.fn().mockResolvedValue(1800),
      },
    }));

    const { verifyTransactionPin } = await import("@/lib/security/walletPinHelper");
    const res = await verifyTransactionPin({
      email: "locked@paayh.com",
      pin: "1234",
      storedPinHash: "pin:v2:dummy:salt:hash",
    });
    expect(res.valid).toBe(false);
    expect(res.statusCode).toBe(429);
    expect(res.code).toBe("PIN_LOCKED");
    expect(res.retryAfter).toBeGreaterThan(0);
  });

  it("POST /api/wallet/pin pre-mutex 429 lockouts include code: PIN_LOCKED", async () => {
    const lockedUntil = new Date(Date.now() + 20 * 60 * 1000).toISOString();
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("locked@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: "u1",
                  email: "locked@paayh.com",
                  wallet_pin_hash: "pin:v2:dummy",
                  wallet_pin_failed_attempts: 5,
                  wallet_pin_locked_until: lockedUntil,
                },
                error: null,
              }),
            }),
          }),
        }),
      },
    }));
    vi.doMock("@/lib/security/walletPinHelper", async () => {
      const actual = await vi.importActual<any>("@/lib/security/walletPinHelper");
      return {
        ...actual,
        getPinLockoutStatus: vi.fn().mockResolvedValue({
          locked: true,
          secondsLeft: 1200,
          minsLeft: 20,
          failedCount: 5,
          checkedRedis: true,
        }),
        getPinLockoutStatusDetailed: vi.fn().mockResolvedValue({
          locked: true,
          secondsLeft: 1200,
          minsLeft: 20,
          failedCount: 5,
          checkedRedis: true,
        }),
      };
    });

    const { POST } = await import("@/app/api/wallet/pin/route");
    const req = new NextRequest("https://paayh.com/api/wallet/pin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "verify", pin: "4829" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(429);
    const json = await res.json();
    expect(json.code).toBe("PIN_LOCKED");
  });

  it("Edge _shared/walletPin.ts and user-action/pin.ts emit code: PIN_LOCKED on every 429 lockout response", () => {
    const sharedSrc = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/_shared/walletPin.ts"),
      "utf8"
    );
    const shared429s = sharedSrc.split("statusCode: 429,").slice(1);
    expect(shared429s.length).toBeGreaterThanOrEqual(5);
    for (const chunk of shared429s) {
      const head = chunk.slice(0, 120);
      expect(head).toMatch(/code:\s*"(?:PIN_LOCKED|PIN_CHECK_IN_PROGRESS)"/);
    }

    const pinSrc = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/user-action/pin.ts"),
      "utf8"
    );
    const lockBlocks = pinSrc.match(/Too many (?:wrong|failed) PIN (?:reset )?attempts[\s\S]{0,220}429,[\s\S]{0,120}\)/g) || [];
    expect(lockBlocks.length).toBeGreaterThanOrEqual(4);
    for (const block of lockBlocks) {
      expect(block).toContain('code: "PIN_LOCKED"');
    }
  });

  it("GET /api/profile selects passphrase, computes has_wallet_pin: true on passphrase-fallback rows, and strips passphrase", async () => {
    const selectedCols: string[] = [];
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("legacy@paayh.com"),
      getAuthenticatedEmailWithBlockInfo: vi.fn().mockResolvedValue({
        email: "legacy@paayh.com",
        blocked: null,
      }),
      isEmailDeactivated: vi.fn().mockResolvedValue(false),
      isAdminEmail: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedProfile: vi.fn().mockResolvedValue(null),
      setCachedProfile: vi.fn().mockResolvedValue(undefined),
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => false,
      default: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
    }));
    vi.doMock("@/lib/utils/activityTracker", () => ({
      touchUserActivity: vi.fn().mockResolvedValue({ isDeMonetized: false }),
    }));
    const legacyRow = {
      id: "u_legacy",
      email: "legacy@paayh.com",
      username: "legacyuser",
      firstName: "Legacy",
      lastName: "User",
      country: "Nigeria",
      wallet_pin_hash: null,
      passphrase: "pin:v2:k1:11223344556677889900aabbccddeeff:00112233445566778899aabbccddeeff",
      balance: 1000,
    };
    const dbMock = {
      from: () => ({
        select: (cols: string) => {
          selectedCols.push(cols);
          return {
            eq: () => ({
              order: () => ({
                limit: async () => ({ data: [legacyRow], error: null }),
              }),
              limit: async () => ({ data: [legacyRow], error: null }),
            }),
          };
        },
      }),
      rpc: vi.fn(),
    };
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: dbMock,
      supabaseReadOnly: dbMock,
    }));

    const { GET } = await import("@/app/api/profile/route");
    const req = new NextRequest("https://paayh.com/api/profile", { method: "GET" });
    const res = await GET(req);
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(selectedCols.length).toBeGreaterThan(0);
    expect(selectedCols[0]).toContain("passphrase");
    expect(json.has_wallet_pin).toBe(true);
    expect("passphrase" in json).toBe(false);
    expect("wallet_pin_hash" in json).toBe(false);
  });

  it("receiptPrintBuilder.resolveWithdrawalCharge replaces legacy 15/25/35 with canonical Kora + Paayh fee", async () => {
    const { resolveWithdrawalCharge } = await import("@/components/Receipt/receiptPrintBuilder");

    expect(resolveWithdrawalCharge(1000, {}, true, "Nigeria")).toBe(63.75);
    expect(resolveWithdrawalCharge(10000, {}, true, "Nigeria")).toBe(63.75);
    expect(resolveWithdrawalCharge(100000, {}, true, "Nigeria")).toBe(63.75);
    expect(resolveWithdrawalCharge(1000, {}, true, "United States")).toBe(68.75);
    expect(resolveWithdrawalCharge(1000, { kora_fee: 50, paayh_fee: 10 }, true, "Nigeria")).toBe(60);
    expect(resolveWithdrawalCharge(1000, { paayh_fee: 15 }, true, "Nigeria")).toBe(68.75);
    expect(resolveWithdrawalCharge(1000, { fee: 55 }, true, "Nigeria")).toBe(55);
    expect(resolveWithdrawalCharge(1000, {}, false, "Nigeria")).toBe(0);
  });

  it("adminPayoutHelpers.getNetDisburseAmount includes paayhFee when net_amount is absent", async () => {
    const { getNetDisburseAmount } = await import("@/lib/admin/adminPayoutHelpers");

    // No net_amount, no transfer_fee/fee -> deducts Kora 53.75 + Paayh 10 (NGN)
    expect(getNetDisburseAmount({ amount: 1000, metadata: {} })).toBe(936.25);
    // USD user -> deducts Kora 53.75 + Paayh 15 ($0.01)
    expect(getNetDisburseAmount({ amount: 2000, metadata: { country: "United States" } })).toBe(1931.25);
    // Explicit kora_fee + paayh_fee
    expect(getNetDisburseAmount({ amount: 1000, metadata: { kora_fee: 50, paayh_fee: 12 } })).toBe(938);
    // Explicit net_amount wins
    expect(getNetDisburseAmount({ amount: 1000, metadata: { net_amount: 940 } })).toBe(940);
    // Explicit transfer_fee still honored (L-10 parity) when standalone
    expect(getNetDisburseAmount({ amount: 1000, metadata: { transfer_fee: 53.75 } })).toBe(946.25);
    // When transfer_fee equals kora_fee alongside explicit paayh_fee (no fee/net_amount), include paayh_fee
    expect(getNetDisburseAmount({ amount: 1000, metadata: { transfer_fee: 53.75, kora_fee: 53.75, paayh_fee: 10 } })).toBe(936.25);
  });

  it("Edge user-action/notificationsStatement.ts handleGetStatement supports cursor/limit pagination", async () => {
    vi.doMock("@/supabase/functions/_shared/cors.ts", () => ({}));
    const edgeSrc = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/user-action/notificationsStatement.ts"),
      "utf8"
    );
    expect(edgeSrc).toContain("decodeStatementCursorEdge");
    expect(edgeSrc).toContain("encodeStatementCursorEdge");
    expect(edgeSrc).toContain("nextCursor,");
    expect(edgeSrc).toContain("hasMore,");

    const ts = await import("typescript");
    const vm = await import("node:vm");
    const transpiled = ts.transpileModule(edgeSrc, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    }).outputText;

    const mod = { exports: {} };
    const seenOrFilters: string[] = [];
    const seenLimits: number[] = [];
    const seenWdLt: string[] = [];
    vm.runInNewContext(transpiled, {
      module: mod,
      exports: mod.exports,
      require: (id: string) => {
        if (id.includes("cors")) {
          return {
            jsonResponse: (body: unknown, status = 200) =>
              new Response(JSON.stringify(body), { status }),
          };
        }
        if (id.includes("crypto")) {
          return { decryptSensitiveFieldEdge: async (v: string) => v };
        }
        if (id.includes("userIdResolver")) {
          return {
            resolveUserIdByEmailEdge: async () => "user_1",
            primeUserIdCacheEdge: () => {},
          };
        }
        return {};
      },
      Response,
      JSON,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Set,
      Map,
      WeakSet,
      Object,
      RegExp,
      Promise,
      atob,
      btoa,
    });

    const { handleGetStatement } = mod.exports as {
      handleGetStatement: (sb: any, email: string, body?: any) => Promise<Response>;
    };

    const mockSupabase = {
      from: (table: string) => {
        const chain: any = {
          select: () => chain,
          eq: () => chain,
          or: (expr: string) => {
            seenOrFilters.push(expr);
            return chain;
          },
          lt: (_col: string, val: string) => {
            seenWdLt.push(val);
            return chain;
          },
          order: () => chain,
          limit: async (n: number) => {
            if (table === "payments") {
              seenLimits.push(n);
              return {
                data: [
                  { id: "p3", reference: "r3", amount: 300, status: "success", type: "earning", description: "Earn 3", metadata: {}, created_at: "2026-12-20T10:00:00Z" },
                  { id: "p2", reference: "r2", amount: 200, status: "success", type: "earning", description: "Earn 2", metadata: {}, created_at: "2026-12-19T10:00:00Z" },
                  { id: "p1", reference: "r1", amount: 100, status: "success", type: "earning", description: "Earn 1", metadata: {}, created_at: "2026-12-18T10:00:00Z" },
                ],
                error: null,
              };
            }
            return { data: [], error: null };
          },
        };
        return chain;
      },
    };

    // Invalid cursor -> 400
    const badRes = await handleGetStatement(mockSupabase, "u@paayh.com", { cursor: "not-a-valid-cursor!" });
    expect(badRes.status).toBe(400);

    // Page 1 with limit 2 -> returns 2 rows + hasMore: true + nextCursor
    const p1Res = await handleGetStatement(mockSupabase, "u@paayh.com", { limit: 2 });
    expect(p1Res.status).toBe(200);
    const p1Json = await p1Res.json();
    expect(p1Json.payments).toHaveLength(2);
    expect(p1Json.hasMore).toBe(true);
    expect(typeof p1Json.nextCursor).toBe("string");
    expect(seenLimits[0]).toBe(3);

    // Page 2 with cursor from Page 1 -> applies keyset filter to payments and lt(created_at) to withdrawals
    await handleGetStatement(mockSupabase, "u@paayh.com", { cursor: p1Json.nextCursor, limit: 2 });
    expect(seenOrFilters[0]).toContain("created_at.lt.2026-12-19T10:00:00Z");
    expect(seenOrFilters[0]).toContain("id.lt.p2");
    expect(seenWdLt[0]).toBe("2026-12-19T10:00:00Z");
  });
});
