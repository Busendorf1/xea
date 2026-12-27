import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  hashWalletPinAsync,
  verifyWalletPinDetailedAsync,
} from "../security/piiCrypto";
import {
  mintWalletUnlockToken,
  verifyTransactionPin,
} from "../security/walletPinHelper";
import { isWalletPinErrorResponse } from "../../components/ui/WalletPinField";

let verifyWalletPinDetailedEdge: (
  pin: string | null | undefined,
  email: string | null | undefined,
  storedHash: string | null | undefined
) => Promise<{
  valid: boolean;
  needsUpgrade: boolean;
  matchedPrimarySecret: boolean;
  configError?: boolean;
  legacyFormat?: "pin:v1" | "hash:v1";
}>;
let verifyTransactionPinEdge: (
  supabaseAdmin: any,
  email: string,
  pin: unknown,
  walletUnlockToken?: unknown
) => Promise<{ valid: boolean; statusCode: number; error?: string; code?: string }>;

let mintWalletUnlockTokenEdge: (email: string, storedPinHash: string) => Promise<string | null>;

const ORIG_ENV = { ...process.env };

function setDenoEnvFromProcess() {
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => process.env[k],
    },
  };
}

function makeLegacyHashV1(pin: string, email: string): string {
  const cleanEmail = email.toLowerCase().trim();
  const digest = crypto
    .createHash("sha256")
    .update(`xea-wallet-pin-v1:${cleanEmail}:${pin}`)
    .digest("hex");
  return `hash:v1:${digest}`;
}

beforeAll(async () => {
  const edgeCryptoPath = "../../supabase/functions/_shared/crypto.ts";
  const edgeWalletPinPath = "../../supabase/functions/_shared/walletPin.ts";
  const edgeCryptoMod = await import(/* @vite-ignore */ edgeCryptoPath);
  const edgeWalletPinMod = await import(/* @vite-ignore */ edgeWalletPinPath);
  verifyWalletPinDetailedEdge = edgeCryptoMod.verifyWalletPinDetailedEdge;
  verifyTransactionPinEdge = edgeWalletPinMod.verifyTransactionPinEdge;
  mintWalletUnlockTokenEdge = edgeWalletPinMod.mintWalletUnlockTokenEdge;
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.env = { ...ORIG_ENV };
  delete (globalThis as any).Deno;
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("Recommendation #4 — DISABLE_LEGACY_PIN_HASH_V1 parity & reset/change UI state", () => {
  it("matches Web and Edge behavior for hash:v1: with DISABLE_LEGACY_PIN_HASH_V1 off, true, and TRUE with whitespace (even with warm L1 cache)", async () => {
    process.env.PII_ENCRYPTION_KEY = "rec4-primary-pii-secret-key-0123456789abcdef";
    delete process.env.DISABLE_LEGACY_PIN_HASH_V1;
    setDenoEnvFromProcess();

    const email = "legacy-rec4@paayh.com";
    const legacyHash = makeLegacyHashV1("4829", email);

    // 1. Flag unset: both Web and Edge accept valid hash:v1: and flag needsUpgrade + legacyFormat
    const webOk = await verifyWalletPinDetailedAsync("4829", email, legacyHash);
    const edgeOk = await verifyWalletPinDetailedEdge("4829", email, legacyHash);
    expect(webOk).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: true,
      legacyFormat: "hash:v1",
    });
    expect(edgeOk).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: true,
      legacyFormat: "hash:v1",
    });

    // Wrong PIN does NOT carry legacyFormat
    const webWrong = await verifyWalletPinDetailedAsync("1111", email, legacyHash);
    const edgeWrong = await verifyWalletPinDetailedEdge("1111", email, legacyHash);
    expect(webWrong).toEqual({ valid: false, needsUpgrade: false, matchedPrimarySecret: false });
    expect(edgeWrong).toEqual({ valid: false, needsUpgrade: false, matchedPrimarySecret: false });

    // 2. Flag enabled AFTER L1 proof cache was warmed above: MUST immediately reject on both Web & Edge
    for (const flagVal of ["true", "TRUE", "  True  "]) {
      process.env.DISABLE_LEGACY_PIN_HASH_V1 = flagVal;
      setDenoEnvFromProcess();

      const webRejected = await verifyWalletPinDetailedAsync("4829", email, legacyHash);
      const edgeRejected = await verifyWalletPinDetailedEdge("4829", email, legacyHash);
      expect(webRejected).toEqual({
        valid: false,
        needsUpgrade: true,
        matchedPrimarySecret: false,
        legacyFormat: "hash:v1",
      });
      expect(edgeRejected).toEqual({
        valid: false,
        needsUpgrade: true,
        matchedPrimarySecret: false,
        legacyFormat: "hash:v1",
      });
    }

    // 3. Modern pin:v2: hash continues verifying cleanly when DISABLE_LEGACY_PIN_HASH_V1=true
    const v2Hash = await hashWalletPinAsync("4829", email);
    expect((await verifyWalletPinDetailedAsync("4829", email, v2Hash)).valid).toBe(true);
    expect((await verifyWalletPinDetailedEdge("4829", email, v2Hash)).valid).toBe(true);
  });

  it("Web verifyTransactionPin and Edge verifyTransactionPinEdge return 403 PIN_RESET_REQUIRED without burning brute-force attempts", async () => {
    process.env.PII_ENCRYPTION_KEY = "rec4-primary-pii-secret-key-0123456789abcdef";
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    setDenoEnvFromProcess();

    const email = "noburn-rec4@paayh.com";
    const legacyHash = makeLegacyHashV1("7391", email);

    const webRes = await verifyTransactionPin({
      email,
      pin: "7391",
      storedPinHash: legacyHash,
    });
    expect(webRes.valid).toBe(false);
    expect(webRes.statusCode).toBe(403);
    expect(webRes.code).toBe("PIN_RESET_REQUIRED");
    expect(webRes.error).toMatch(/reset your Wallet PIN/i);
    expect(webRes.attemptsRemaining).toBeUndefined();

    const rpcSpy = vi.fn();
    const updateSpy = vi.fn();
    const mockSupabase = {
      rpc: rpcSpy,
      from: vi.fn(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          update: updateSpy,
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              wallet_pin_hash: legacyHash,
              passphrase: null,
              wallet_pin_failed_attempts: 0,
              wallet_pin_locked_until: null,
            },
            error: null,
          }),
        };
        return chain;
      }),
    };

    const edgeRes = await verifyTransactionPinEdge(mockSupabase, email, "7391");
    expect(edgeRes.valid).toBe(false);
    expect(edgeRes.statusCode).toBe(403);
    expect(edgeRes.code).toBe("PIN_RESET_REQUIRED");
    expect(edgeRes.error).toMatch(/reset your Wallet PIN/i);
    expect(rpcSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("Edge handleWalletPinAction returns 403 PIN_RESET_REQUIRED on both verify and change without burning attempts", async () => {
    process.env.PII_ENCRYPTION_KEY = "rec4-primary-pii-secret-key-0123456789abcdef";
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-upstash-token";
    setDenoEnvFromProcess();

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("upstash.test/pipeline")) {
        const cmds = JSON.parse(String(init?.body || "[]")) as unknown[][];
        const results = cmds.map((cmd) => {
          const op = String(cmd?.[0] || "").toUpperCase();
          if (op === "SET") return { result: "OK" };
          if (op === "GET") return { result: null };
          if (op === "EVAL" || op === "DEL" || op === "INCR" || op === "EXPIRE") return { result: 1 };
          return { result: null };
        });
        return new Response(JSON.stringify(results), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const email = "edge-pin-rec4@paayh.com";
    const legacyHash = makeLegacyHashV1("6284", email);
    const rpcSpy = vi.fn();
    const updateSpy = vi.fn();

    const mockSupabase = {
      rpc: rpcSpy,
      from: vi.fn(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          update: updateSpy,
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: "u-rec4-edge",
              email,
              wallet_pin_hash: legacyHash,
              passphrase: null,
              wallet_pin_failed_attempts: 0,
              wallet_pin_locked_until: null,
            },
            error: null,
          }),
        };
        return chain;
      }),
    };

    const edgePinPath = "../../supabase/functions/user-action/pin.ts";
    const { handleWalletPinAction } = await import(/* @vite-ignore */ edgePinPath);

    const verifyResp = await handleWalletPinAction(mockSupabase, email, "verify", { pin: "6284" });
    const verifyJson = await verifyResp.json();
    expect(verifyResp.status).toBe(403);
    expect(verifyJson.code).toBe("PIN_RESET_REQUIRED");
    expect(verifyJson.error).toMatch(/reset your Wallet PIN/i);

    const changeResp = await handleWalletPinAction(mockSupabase, email, "change", {
      currentPin: "6284",
      newPin: "8392",
      confirmPin: "8392",
    });
    globalThis.fetch = origFetch;
    const changeJson = await changeResp.json();
    expect(changeResp.status).toBe(403);
    expect(changeJson.code).toBe("PIN_RESET_REQUIRED");
    expect(changeJson.error).toMatch(/reset your Wallet PIN/i);

    expect(rpcSpy).not.toHaveBeenCalled();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("Web POST /api/wallet/pin returns 403 PIN_RESET_REQUIRED on both verify and change without calling recordFailedPinAttempt", async () => {
    process.env.PII_ENCRYPTION_KEY = "rec4-primary-pii-secret-key-0123456789abcdef";
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    const email = "web-route-rec4@paayh.com";
    const legacyHash = makeLegacyHashV1("5913", email);
    const recordFailedSpy = vi.fn();

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
      getClientIp: vi.fn(() => "127.0.0.1"),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {},
      isRedisReady: vi.fn(() => false),
    }));
    vi.doMock("@/app/api/wallet/pin/pinStorageAndReset", async () => {
      const actual = await vi.importActual<typeof import("../../app/api/wallet/pin/pinStorageAndReset")>(
        "../../app/api/wallet/pin/pinStorageAndReset"
      );
      return {
        ...actual,
        fetchUserForPin: vi.fn(async () => ({
          user: {
            id: "u-rec4-web",
            email,
            wallet_pin_hash: legacyHash,
            wallet_pin_failed_attempts: 0,
            wallet_pin_locked_until: null,
          },
          usePassphraseFallback: false,
          error: null,
        })),
      };
    });
    vi.doMock("@/lib/security/walletPinHelper", async () => {
      const actual = await vi.importActual<typeof import("../security/walletPinHelper")>(
        "../security/walletPinHelper"
      );
      return {
        ...actual,
        getPinLockoutStatus: vi.fn(async () => ({ locked: false, secondsLeft: 0, minsLeft: 0 })),
        recordFailedPinAttempt: recordFailedSpy,
      };
    });

    const { POST } = await import("../../app/api/wallet/pin/route");

    const verifyReq = new NextRequest("https://paayh.com/api/wallet/pin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "verify", pin: "5913" }),
    });
    const verifyResp = await POST(verifyReq);
    const verifyJson = await verifyResp.json();
    expect(verifyResp.status).toBe(403);
    expect(verifyJson.code).toBe("PIN_RESET_REQUIRED");
    expect(verifyJson.error).toMatch(/reset your Wallet PIN/i);

    const changeReq = new NextRequest("https://paayh.com/api/wallet/pin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "change",
        currentPin: "5913",
        newPin: "8392",
        confirmPin: "8392",
      }),
    });
    const changeResp = await POST(changeReq);
    const changeJson = await changeResp.json();
    expect(changeResp.status).toBe(403);
    expect(changeJson.code).toBe("PIN_RESET_REQUIRED");
    expect(changeJson.error).toMatch(/reset your Wallet PIN/i);

    expect(recordFailedSpy).not.toHaveBeenCalled();
  });

  it("Web UI clears unlock token, locks balance, and displays 24-hour security hold notice on PIN reset and change", () => {
    const cardSrc = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/DashboardWalletCard.tsx"),
      "utf8"
    );
    const modalSrc = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/WalletPinModal.tsx"),
      "utf8"
    );
    const fieldSrc = fs.readFileSync(
      path.join(process.cwd(), "components/ui/WalletPinField.tsx"),
      "utf8"
    );

    // handleForgotPinSubmit must not call completeUnlock(true, ...)
    const forgotStart = cardSrc.indexOf("const handleForgotPinSubmit");
    const changeStart = cardSrc.indexOf("const handleChangePinSubmit");
    const forgotBlock = cardSrc.slice(forgotStart, changeStart);
    expect(forgotBlock).not.toContain("completeUnlock(");
    expect(forgotBlock).toContain('onPinUnlocked?.("")');
    expect(forgotBlock).toContain("onToggleShowBalance(false)");
    expect(forgotBlock).toContain('setPendingAction("none")');
    expect(forgotBlock).toContain("24-hour security hold");

    // handleChangePinSubmit must lock balance and clear unlock token
    const changeEnd = cardSrc.indexOf("const pinPromptModal", changeStart);
    const changeBlock = cardSrc.slice(changeStart, changeEnd);
    expect(changeBlock).toContain('onPinUnlocked?.("")');
    expect(changeBlock).toContain("onToggleShowBalance(false)");
    expect(changeBlock).toContain('setPendingAction("none")');
    expect(changeBlock).toContain("24-hour security hold");

    // Modal renders pinSuccessMsg in both forgot and change modes and disables buttons when set
    const forgotModalIdx = modalSrc.indexOf('pinMode === "forgot"');
    const changeModalIdx = modalSrc.indexOf('pinMode === "change"');
    const forgotModalBlock = modalSrc.slice(forgotModalIdx, changeModalIdx);
    const changeModalBlock = modalSrc.slice(changeModalIdx);
    expect(forgotModalBlock).toContain("{pinSuccessMsg && (");
    expect(forgotModalBlock).toContain("Boolean(pinSuccessMsg)");
    expect(changeModalBlock).toContain("{pinSuccessMsg && (");
    expect(changeModalBlock).toContain("Boolean(pinSuccessMsg)");

    // WalletPinField clears PIN and shows 24h hold copy instead of "You can confirm below now."
    expect(fieldSrc).not.toContain("You can confirm below now.");
    expect(fieldSrc).toContain('onChange("")');
    expect(fieldSrc).toContain("24-hour security hold");
    expect(isWalletPinErrorResponse(403, { code: "PIN_RESET_REQUIRED", error: "Reset required." })).toBe(true);
    expect(isWalletPinErrorResponse(401, { code: "INVALID_PIN", error: "Wrong value." })).toBe(true);

    // Inputs disabled & submit handlers guarded while 3.5s pinSuccessMsg banner is shown
    expect(modalSrc).toContain("disabled={pinLoading || Boolean(pinSuccessMsg)}");
    expect(forgotBlock).toContain("if (pinLoading || pinSuccessMsg) return;");
    expect(changeBlock).toContain("if (pinLoading || pinSuccessMsg) return;");
  });

  it("rejects pre-existing walletUnlockToken against hash:v1: when DISABLE_LEGACY_PIN_HASH_V1=true on both Web and Edge", async () => {
    process.env.PII_ENCRYPTION_KEY = "rec4-primary-pii-secret-key-0123456789abcdef";
    delete process.env.DISABLE_LEGACY_PIN_HASH_V1;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    setDenoEnvFromProcess();

    const email = "wut-legacy-rec4@paayh.com";
    const legacyHash = makeLegacyHashV1("4829", email);
    const webToken = mintWalletUnlockToken(email, legacyHash)!;
    const edgeToken = (await mintWalletUnlockTokenEdge(email, legacyHash))!;
    expect(webToken).toBeTruthy();
    expect(edgeToken).toBeTruthy();

    // Flip flag ON while tokens are still inside their 5-min TTL
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    setDenoEnvFromProcess();

    const webRes = await verifyTransactionPin({
      email,
      walletUnlockToken: webToken,
      storedPinHash: legacyHash,
    });
    expect(webRes.valid).toBe(false);
    expect(webRes.statusCode).toBe(403);
    expect(webRes.code).toBe("PIN_RESET_REQUIRED");

    const rpcSpy = vi.fn();
    const mockSupabase = {
      rpc: rpcSpy,
      from: vi.fn(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              wallet_pin_hash: legacyHash,
              passphrase: null,
              wallet_pin_failed_attempts: 0,
              wallet_pin_locked_until: null,
            },
            error: null,
          }),
        };
        return chain;
      }),
    };

    const edgeRes = await verifyTransactionPinEdge(mockSupabase, email, undefined, edgeToken);
    expect(edgeRes.valid).toBe(false);
    expect(edgeRes.statusCode).toBe(403);
    expect(edgeRes.code).toBe("PIN_RESET_REQUIRED");
    expect(rpcSpy).not.toHaveBeenCalled();
  });

  it("keeps hash:v1: uncached on Edge (returning legacyFormat on repeated hits) and rejects secretless hash:v1: on Web when disabled", async () => {
    delete process.env.DISABLE_LEGACY_PIN_HASH_V1;
    process.env.PII_ENCRYPTION_KEY = "rec4-primary-pii-secret-key-0123456789abcdef";
    setDenoEnvFromProcess();

    const email = "nocache-edge-rec4@paayh.com";
    const legacyHash = makeLegacyHashV1("4829", email);

    const firstEdge = await verifyWalletPinDetailedEdge("4829", email, legacyHash);
    const secondEdge = await verifyWalletPinDetailedEdge("4829", email, legacyHash);
    expect(firstEdge.legacyFormat).toBe("hash:v1");
    expect(secondEdge.legacyFormat).toBe("hash:v1");

    // Secretless Web parity with Edge when DISABLE_LEGACY_PIN_HASH_V1=true
    delete process.env.PII_ENCRYPTION_KEY;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    vi.stubEnv("NODE_ENV", "production");
    setDenoEnvFromProcess();

    const webNoSecret = await verifyWalletPinDetailedAsync("4829", email, legacyHash);
    const edgeNoSecret = await verifyWalletPinDetailedEdge("4829", email, legacyHash);
    expect(webNoSecret).toEqual({
      valid: false,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      legacyFormat: "hash:v1",
    });
    expect(edgeNoSecret).toEqual(webNoSecret);
  });

  it("forwards pinCheck.code in all 5 Edge callers of verifyTransactionPinEdge", () => {
    const callers = [
      "supabase/functions/user-action/deactivation.ts",
      "supabase/functions/campaigns-action/manageBoostAndList.ts",
      "supabase/functions/payments-action/walletHandlers.ts",
      "supabase/functions/withdrawals-action/index.ts",
    ];
    for (const rel of callers) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      const matches = src.match(/\.\.\.\(pinCheck\.code \? \{ code: pinCheck\.code \} : \{\}\)/g) || [];
      const expectedCount = rel.endsWith("walletHandlers.ts") ? 2 : 1;
      expect(matches.length, `${rel} must forward pinCheck.code`).toBe(expectedCount);
    }
  });
});
