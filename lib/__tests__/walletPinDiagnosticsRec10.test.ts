import crypto from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const redisState = vi.hoisted(() => ({
  ready: false,
  store: new Map<string, string>(),
  get: vi.fn(async (key: string) => redisState.store.get(key) ?? null),
  set: vi.fn(async (key: string, value: string) => {
    redisState.store.set(key, value);
    return "OK";
  }),
  del: vi.fn(async (key: string) => {
    redisState.store.delete(key);
    return 1;
  }),
}));

vi.mock("../redis", () => ({
  default: {
    get: (key: string) => redisState.get(key),
    set: (key: string, value: string, ...args: unknown[]) =>
      (redisState.set as (...a: unknown[]) => Promise<string>)(key, value, ...args),
    del: (key: string) => redisState.del(key),
  },
  isRedisReady: () => redisState.ready,
}));

import {
  deriveWalletPinKeyId,
  hashWalletPinAsync,
  verifyWalletPinDetailedAsync,
} from "../security/piiCrypto";
import { verifyTransactionPin } from "../security/walletPinHelper";

let deriveWalletPinKeyIdEdge: (secret: string) => Promise<string>;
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
  matchedKid?: boolean;
}>;
let verifyTransactionPinEdge: (
  supabaseAdmin: any,
  email: string,
  pin: unknown,
  walletUnlockToken?: unknown
) => Promise<Record<string, unknown>>;

const ORIG_ENV = { ...process.env };
let fakeNowMs = 1_800_000_000_000;

function setDenoEnvFromProcess() {
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => process.env[k],
    },
  };
}

function parseDiagnosticWarnings(
  warnSpy: { mock: { calls: unknown[][] } }
): Array<{ prefix: string; data: Record<string, unknown>; raw: string }> {
  const out: Array<{ prefix: string; data: Record<string, unknown>; raw: string }> = [];
  for (const args of warnSpy.mock.calls) {
    if (
      typeof args[0] === "string" &&
      args[0].includes("wallet_pin_verify_diagnostic") &&
      typeof args[1] === "string"
    ) {
      out.push({
        prefix: args[0],
        data: JSON.parse(args[1]) as Record<string, unknown>,
        raw: args.map((a) => String(a)).join(" "),
      });
    }
  }
  return out;
}

function assertNoSensitiveLeak(raw: string, secrets: string[]) {
  for (const s of secrets) {
    if (!s) continue;
    expect(raw).not.toContain(s);
  }
}

beforeAll(async () => {
  const edgeCryptoPath = "../../supabase/functions/_shared/crypto.ts";
  const edgeWalletPinPath = "../../supabase/functions/_shared/walletPin.ts";
  const edgeCryptoMod = await import(/* @vite-ignore */ edgeCryptoPath);
  const edgeWalletPinMod = await import(/* @vite-ignore */ edgeWalletPinPath);
  deriveWalletPinKeyIdEdge = edgeCryptoMod.deriveWalletPinKeyIdEdge;
  verifyWalletPinDetailedEdge = edgeCryptoMod.verifyWalletPinDetailedEdge;
  verifyTransactionPinEdge = edgeWalletPinMod.verifyTransactionPinEdge;
});

beforeEach(() => {
  // Advance past the 60s diagnostic throttle window before each test so tests are isolated.
  fakeNowMs += 120_000;
  vi.spyOn(Date, "now").mockImplementation(() => fakeNowMs);
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.env = { ...ORIG_ENV };
  delete (globalThis as any).Deno;
  redisState.ready = false;
  redisState.store.clear();
  redisState.get.mockClear();
  redisState.set.mockClear();
  redisState.del.mockClear();
  vi.restoreAllMocks();
});

describe("Recommendation #10 — Structured non-sensitive PIN failure diagnostics", () => {
  it("logs safe structured unknown_kid diagnostics on Web and Edge with zero PII/secret/salt/digest leakage", async () => {
    const primary = "rec10-primary-master-secret-0123456789abcd";
    const secondary = "rec10-secondary-master-secret-fedcba987654";
    const removed = "rec10-removed-rotated-secret-999988887777";
    process.env.PII_ENCRYPTION_KEY = primary;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = secondary;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    setDenoEnvFromProcess();

    const activePrimaryKid = deriveWalletPinKeyId(primary);
    expect(await deriveWalletPinKeyIdEdge(primary)).toBe(activePrimaryKid);
    const removedKid = deriveWalletPinKeyId(removed);

    const pin = "4829";
    const email = "secret-user-rec10@example.com";
    const saltHex = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
    const dkHex = "f0e1d2c3b4a5968778695a4b3c2d1e0f".repeat(3);
    const unknownKidHash = `pin:v2:${removedKid}:${saltHex}:${dkHex}`;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const webRes = await verifyWalletPinDetailedAsync(pin, email, unknownKidHash);
    const edgeRes = await verifyWalletPinDetailedEdge(pin, email, unknownKidHash);

    expect(webRes).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: false,
      configError: true,
    });
    expect(edgeRes).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: false,
      configError: true,
    });

    const logs = parseDiagnosticWarnings(warnSpy);
    expect(logs).toHaveLength(2);

    const webLog = logs.find((l) => l.data.runtime === "web")!;
    const edgeLog = logs.find((l) => l.data.runtime === "edge")!;
    expect(webLog.data).toEqual({
      event: "wallet_pin_verify_diagnostic",
      runtime: "web",
      reason: "unknown_kid",
      hashFormat: "pin:v2:tagged",
      candidateCount: 2,
      matchedKid: false,
      storedKid: removedKid,
      activePrimaryKid,
      primaryKidMatches: false,
    });
    expect(edgeLog.data).toEqual({
      event: "wallet_pin_verify_diagnostic",
      runtime: "edge",
      reason: "unknown_kid",
      hashFormat: "pin:v2:tagged",
      candidateCount: 2,
      matchedKid: false,
      storedKid: removedKid,
      activePrimaryKid,
      primaryKidMatches: false,
    });

    const forbidden = [pin, email, saltHex, dkHex, unknownKidHash, primary, secondary, removed];
    assertNoSensitiveLeak(webLog.raw, forbidden);
    assertNoSensitiveLeak(edgeLog.raw, forbidden);
  });

  it("logs malformed_hash diagnostics with exact hashFormat and never logs raw stored values or invalid kids", async () => {
    const primary = "rec10-malformed-primary-secret-0123456789";
    process.env.PII_ENCRYPTION_KEY = primary;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    setDenoEnvFromProcess();

    const activePrimaryKid = deriveWalletPinKeyId(primary);
    const email = "malformed-user-rec10@example.com";
    const pin = "7391";
    const validSalt = "11".repeat(16);
    const validDkV2 = "22".repeat(48);

    const cases: Array<{
      name: string;
      stored: string;
      expectedFormat: string;
      sensitiveFragments: string[];
    }> = [
      {
        name: "tagged pin:v2 bad salt",
        stored: `pin:v2:${activePrimaryKid}:deadbeef:${validDkV2}`,
        expectedFormat: "pin:v2:tagged",
        sensitiveFragments: ["deadbeef", validDkV2],
      },
      {
        name: "invalid uppercase kid regex",
        stored: `pin:v2:k_ABCDEF01:${validSalt}:${validDkV2}`,
        expectedFormat: "unknown",
        sensitiveFragments: ["k_ABCDEF01", validSalt, validDkV2],
      },
      {
        name: "untagged pin:v2 bad length",
        stored: `pin:v2:${validSalt}:shortdk`,
        expectedFormat: "pin:v2:untagged",
        sensitiveFragments: [validSalt, "shortdk"],
      },
      {
        name: "pin:v1 bad parts",
        stored: `pin:v1:onlyonepart-secret-fragment`,
        expectedFormat: "pin:v1",
        sensitiveFragments: ["onlyonepart-secret-fragment"],
      },
      {
        name: "hash:v1 non-hex",
        stored: `hash:v1:${"zz".repeat(32)}`,
        expectedFormat: "hash:v1",
        sensitiveFragments: ["zz".repeat(16)],
      },
      {
        name: "unknown prefix",
        stored: `bcrypt:$2a$10$sensitiveRawPayloadValue123456`,
        expectedFormat: "unknown",
        sensitiveFragments: ["bcrypt", "sensitiveRawPayloadValue123456"],
      },
    ];

    for (const c of cases) {
      fakeNowMs += 120_000;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const webRes = await verifyWalletPinDetailedAsync(pin, email, c.stored);
      const edgeRes = await verifyWalletPinDetailedEdge(pin, email, c.stored);
      expect(webRes.valid, c.name).toBe(false);
      expect(edgeRes.valid, c.name).toBe(false);

      const logs = parseDiagnosticWarnings(warnSpy);
      expect(logs, c.name).toHaveLength(2);
      for (const l of logs) {
        expect(l.data.reason, c.name).toBe("malformed_hash");
        expect(l.data.hashFormat, c.name).toBe(c.expectedFormat);
        expect(l.data.candidateCount, c.name).toBe(1);
        expect(l.data.activePrimaryKid, c.name).toBe(activePrimaryKid);
        expect(l.data.storedKid, c.name).toBeUndefined();
        assertNoSensitiveLeak(l.raw, [pin, email, primary, c.stored, ...c.sensitiveFragments]);
      }

      warnSpy.mockRestore();
    }
  });

  it("logs legacy_hash_v1_disabled and config_error safely without leaking secrets, emails, or digests", async () => {
    const email = "legacy-disabled-rec10@example.com";
    const pin = "6152";
    const legacyDigest = crypto
      .createHash("sha256")
      .update(`xea-wallet-pin-v1:${email}:${pin}`)
      .digest("hex");
    const legacyHash = `hash:v1:${legacyDigest}`;

    // 1. Secretless production env -> legacy_hash_v1_disabled reports candidateCount: 0
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.PII_ENCRYPTION_KEY;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    delete process.env.AUTH0_SECRET_PREVIOUS;
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    setDenoEnvFromProcess();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const webLegacy = await verifyWalletPinDetailedAsync(pin, email, legacyHash);
    const edgeLegacy = await verifyWalletPinDetailedEdge(pin, email, legacyHash);
    expect(webLegacy).toEqual({
      valid: false,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      legacyFormat: "hash:v1",
    });
    expect(edgeLegacy).toEqual(webLegacy);

    const legacyLogs = parseDiagnosticWarnings(warnSpy);
    expect(legacyLogs).toHaveLength(2);
    for (const l of legacyLogs) {
      expect(l.data.reason).toBe("legacy_hash_v1_disabled");
      expect(l.data.hashFormat).toBe("hash:v1");
      expect(l.data.candidateCount).toBe(0);
      expect(l.data.activePrimaryKid).toBeUndefined();
      assertNoSensitiveLeak(l.raw, [pin, email, legacyDigest, legacyHash]);
    }

    // 2. Secretless production env with tagged pin:v2: -> config_error with candidateCount: 0
    warnSpy.mockClear();
    const fakeKid = deriveWalletPinKeyId("some-old-secret-for-config-err-0123456");
    const saltHex = "cc".repeat(16);
    const dkHex = "dd".repeat(48);
    const taggedHash = `pin:v2:${fakeKid}:${saltHex}:${dkHex}`;

    const webCfg = await verifyWalletPinDetailedAsync(pin, email, taggedHash);
    const edgeCfg = await verifyWalletPinDetailedEdge(pin, email, taggedHash);
    expect(webCfg.configError).toBe(true);
    expect(edgeCfg.configError).toBe(true);

    const cfgLogs = parseDiagnosticWarnings(warnSpy);
    expect(cfgLogs).toHaveLength(2);
    for (const l of cfgLogs) {
      expect(l.data.reason).toBe("config_error");
      expect(l.data.hashFormat).toBe("pin:v2:tagged");
      expect(l.data.candidateCount).toBe(0);
      expect(l.data.activePrimaryKid).toBeUndefined();
      assertNoSensitiveLeak(l.raw, [pin, email, saltHex, dkHex, taggedHash]);
    }
  });

  it("throttles diagnostic warnings per reason/kid (max once per 60s), caps unknown_kid churn without starving other reasons, and recovers from backward clock jump", async () => {
    const primary = "rec10-throttle-primary-secret-0123456789";
    process.env.PII_ENCRYPTION_KEY = primary;
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    setDenoEnvFromProcess();

    const email = "throttle-rec10@example.com";
    const saltHex = "aa".repeat(16);
    const dkHex = "bb".repeat(48);
    const unknownKid = deriveWalletPinKeyId("rec10-throttle-removed-secret-0001");
    const unknownHash = `pin:v2:${unknownKid}:${saltHex}:${dkHex}`;
    const disabledLegacy = `hash:v1:${"ee".repeat(32)}`;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    // Burst 50 identical unknown_kid + 50 identical legacy_hash_v1_disabled calls inside 60s
    for (let i = 0; i < 50; i++) {
      await verifyWalletPinDetailedAsync("1234", email, unknownHash);
      await verifyWalletPinDetailedEdge("1234", email, unknownHash);
      await verifyWalletPinDetailedAsync("1234", email, disabledLegacy);
      await verifyWalletPinDetailedEdge("1234", email, disabledLegacy);
    }

    const burstLogs = parseDiagnosticWarnings(warnSpy);
    expect(burstLogs.filter((l) => l.data.reason === "unknown_kid" && l.data.runtime === "web")).toHaveLength(1);
    expect(burstLogs.filter((l) => l.data.reason === "unknown_kid" && l.data.runtime === "edge")).toHaveLength(1);
    expect(
      burstLogs.filter((l) => l.data.reason === "legacy_hash_v1_disabled" && l.data.runtime === "web")
    ).toHaveLength(1);
    expect(
      burstLogs.filter((l) => l.data.reason === "legacy_hash_v1_disabled" && l.data.runtime === "edge")
    ).toHaveLength(1);

    // Advance 60s -> emits again (once)
    fakeNowMs += 60_000;
    await verifyWalletPinDetailedAsync("1234", email, unknownHash);
    await verifyWalletPinDetailedEdge("1234", email, unknownHash);
    expect(
      parseDiagnosticWarnings(warnSpy).filter((l) => l.data.reason === "unknown_kid")
    ).toHaveLength(4); // 2 initial + 2 after 60s

    // Backward clock jump does not permanently silence diagnostics
    fakeNowMs -= 5_000;
    await verifyWalletPinDetailedAsync("1234", email, unknownHash);
    await verifyWalletPinDetailedEdge("1234", email, unknownHash);
    expect(
      parseDiagnosticWarnings(warnSpy).filter((l) => l.data.reason === "unknown_kid")
    ).toHaveLength(6);

    // Flood 80 distinct unknown_kid values inside a fresh 60s window:
    // capped at 64 per runtime AND must NOT starve malformed_hash diagnostics!
    fakeNowMs += 120_000;
    warnSpy.mockClear();
    for (let i = 0; i < 80; i++) {
      const syntheticKid = `k_${i.toString(16).padStart(8, "0")}`;
      const syntheticHash = `pin:v2:${syntheticKid}:${saltHex}:${dkHex}`;
      await verifyWalletPinDetailedAsync("1234", email, syntheticHash);
      await verifyWalletPinDetailedEdge("1234", email, syntheticHash);
    }
    const floodLogs = parseDiagnosticWarnings(warnSpy);
    expect(
      floodLogs.filter((l) => l.data.reason === "unknown_kid" && l.data.runtime === "web")
    ).toHaveLength(64);
    expect(
      floodLogs.filter((l) => l.data.reason === "unknown_kid" && l.data.runtime === "edge")
    ).toHaveLength(64);

    // Other reasons live in a separate bucket so they still emit immediately during an unknown_kid flood
    warnSpy.mockClear();
    await verifyWalletPinDetailedAsync("1234", email, "not-a-valid-pin-hash");
    await verifyWalletPinDetailedEdge("1234", email, "not-a-valid-pin-hash");
    const malformedLogs = parseDiagnosticWarnings(warnSpy);
    expect(malformedLogs).toHaveLength(2);
    expect(malformedLogs.map((l) => l.data.reason)).toEqual(["malformed_hash", "malformed_hash"]);
  });

  it("stays silent on normal wrong-PIN mismatches across tagged pin:v2, untagged pin:v2, pin:v1, and valid-length hash:v1", async () => {
    const primary = "rec10-mismatch-primary-secret-0123456789";
    process.env.PII_ENCRYPTION_KEY = primary;
    delete process.env.DISABLE_LEGACY_PIN_HASH_V1;
    setDenoEnvFromProcess();

    const email = "mismatch-user-rec10@example.com";
    const taggedHash = await hashWalletPinAsync("4829", email);
    const untaggedHash = `pin:v2:${"11".repeat(16)}:${"22".repeat(48)}`;
    const pinV1Hash = `pin:v1:${"33".repeat(16)}:${"44".repeat(32)}`;
    const validLenHashV1 = `hash:v1:${"55".repeat(32)}`;

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (const stored of [taggedHash, untaggedHash, pinV1Hash, validLenHashV1]) {
      expect((await verifyWalletPinDetailedAsync("0000", email, stored)).valid).toBe(false);
      expect((await verifyWalletPinDetailedEdge("0000", email, stored)).valid).toBe(false);
    }

    expect(parseDiagnosticWarnings(warnSpy)).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalledTimes(0);
  });

  it("never exposes internal diagnostic metadata in Web or Edge caller responses", async () => {
    const primary = "rec10-resp-primary-secret-0123456789abcdef";
    const removed = "rec10-resp-removed-secret-fedcba9876543210";
    process.env.PII_ENCRYPTION_KEY = primary;
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    delete process.env.DISABLE_LEGACY_PIN_HASH_V1;
    setDenoEnvFromProcess();

    const email = "resp-isolation-rec10@example.com";
    const removedKid = deriveWalletPinKeyId(removed);
    const unknownKidHash = `pin:v2:${removedKid}:${"aa".repeat(16)}:${"bb".repeat(48)}`;
    const disabledV1Hash = `hash:v1:${"cc".repeat(32)}`;

    const makeMockSupabase = (storedHash: string) => ({
      rpc: vi.fn(async () => ({
        data: { failed_attempts: 1, is_locked: false, remaining_seconds: 0 },
        error: null,
      })),
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({
              data: {
                wallet_pin_hash: storedHash,
                passphrase: null,
                wallet_pin_failed_attempts: 0,
                wallet_pin_locked_until: null,
              },
              error: null,
            }),
          }),
        }),
        update: () => ({
          eq: () => ({
            eq: async () => ({ data: [], error: null }),
          }),
        }),
      }),
    });

    const forbiddenKeys = [
      "storedKid",
      "activePrimaryKid",
      "primaryKidMatches",
      "candidateCount",
      "failureReason",
      "hashFormat",
      "matchedKid",
    ];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // unknown_kid (stub Upstash env + fetch so Edge fail-closed mutex allows reaching PIN key-id check)
    process.env.UPSTASH_REDIS_REST_URL = "https://mock.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "mock-upstash-token";
    setDenoEnvFromProcess();
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const cmds = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
      return new Response(
        JSON.stringify(cmds.map((c) => ({ result: c[0] === "SET" ? "OK" : null }))),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });
    try {
      const webUnknown = await verifyTransactionPin({ email, pin: "4829", storedPinHash: unknownKidHash });
      const edgeUnknown = await verifyTransactionPinEdge(
        makeMockSupabase(unknownKidHash),
        email,
        "4829"
      );

      // legacy_hash_v1_disabled
      process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
      setDenoEnvFromProcess();
      const webDisabled = await verifyTransactionPin({ email, pin: "4829", storedPinHash: disabledV1Hash });
      const edgeDisabled = await verifyTransactionPinEdge(
        makeMockSupabase(disabledV1Hash),
        email,
        "4829"
      );

      // config_error (keep Redis ready so prod fail-closed mutex check does not short-circuit before secret check)
      redisState.ready = true;
      vi.stubEnv("NODE_ENV", "production");
      delete process.env.PII_ENCRYPTION_KEY;
      delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
      delete process.env.PII_ENCRYPTION_KEY_OLD;
      delete process.env.EARN_TOKEN_SECRET;
      delete process.env.AUTH0_SECRET;
      delete process.env.AUTH0_SECRET_PREVIOUS;
      setDenoEnvFromProcess();
      const webCfg = await verifyTransactionPin({
        email,
        pin: "4829",
        storedPinHash: unknownKidHash,
        dbLockState: { wallet_pin_failed_attempts: 0, wallet_pin_locked_until: null },
      });
      const edgeCfg = await verifyTransactionPinEdge(
        makeMockSupabase(unknownKidHash),
        email,
        "4829"
      );

      for (const res of [webUnknown, edgeUnknown, webDisabled, edgeDisabled, webCfg, edgeCfg]) {
        const serialized = JSON.stringify(res);
        for (const key of forbiddenKeys) {
          expect(res).not.toHaveProperty(key);
          expect(serialized).not.toContain(key);
        }
        expect(serialized).not.toContain(removedKid);
        expect(serialized).not.toContain(deriveWalletPinKeyId(primary));
        expect(serialized).not.toContain("wallet_pin_verify_diagnostic");
      }

      // Verify exact status codes (unknown_kid -> 503 PIN_CONFIG_ERROR) & zero metadata leakage
      expect(webUnknown.statusCode).toBe(503);
      expect(webUnknown.code).toBe("PIN_CONFIG_ERROR");
      expect(edgeUnknown.statusCode).toBe(503);
      expect(edgeUnknown.code).toBe("PIN_CONFIG_ERROR");
      expect(webDisabled.statusCode).toBe(403);
      expect(edgeDisabled.statusCode).toBe(403);
      expect(webCfg.statusCode).toBe(503);
      expect(edgeCfg.statusCode).toBe(503);

      // Edge missing-secret burst must NOT spam unthrottled console.error per attempt
      for (let i = 0; i < 10; i++) {
        const r = await verifyTransactionPinEdge(makeMockSupabase(unknownKidHash), email, "4829");
        expect(r.statusCode).toBe(503);
      }
      expect(errorSpy).toHaveBeenCalledTimes(0);

      // Internal logs DID fire for ALL 6 paths (including pre-verification short-circuits
      // in walletPinHelper.ts and _shared/walletPin.ts).
      const diagReasons = parseDiagnosticWarnings(warnSpy).map(
        (l) => `${l.data.runtime}:${l.data.reason}`
      );
      expect(diagReasons).toEqual([
        "web:unknown_kid",
        "edge:unknown_kid",
        "web:legacy_hash_v1_disabled",
        "edge:legacy_hash_v1_disabled",
        "web:config_error",
        "edge:config_error",
      ]);
    } finally {
      globalThis.fetch = origFetch;
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
    }
  });

  it("emits a fresh unknown_kid diagnostic when activePrimaryKid rotates within 60s and handles throwing Deno.env.get cleanly", async () => {
    const primaryA = "rec10-rot-primary-a-0123456789abcdef000";
    const primaryB = "rec10-rot-primary-b-fedcba9876543210000";
    const removed = "rec10-rot-removed-99998888777766665555";
    const kidA = deriveWalletPinKeyId(primaryA);
    const kidB = deriveWalletPinKeyId(primaryB);
    const removedKid = deriveWalletPinKeyId(removed);
    expect(kidA).not.toBe(kidB);

    const email = "rotate-rec10@example.com";
    const unknownHash = `pin:v2:${removedKid}:${"11".repeat(16)}:${"22".repeat(48)}`;

    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    delete process.env.AUTH0_SECRET_PREVIOUS;
    process.env.PII_ENCRYPTION_KEY = primaryA;
    setDenoEnvFromProcess();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await verifyWalletPinDetailedAsync("4829", email, unknownHash);
    await verifyWalletPinDetailedEdge("4829", email, unknownHash);

    // Same primary key within 60s -> throttled
    await verifyWalletPinDetailedAsync("4829", email, unknownHash);
    await verifyWalletPinDetailedEdge("4829", email, unknownHash);
    expect(parseDiagnosticWarnings(warnSpy)).toHaveLength(2);

    // Primary key rotates 5s later (still inside 60s window) -> MUST emit with new activePrimaryKid
    fakeNowMs += 5_000;
    process.env.PII_ENCRYPTION_KEY = primaryB;
    setDenoEnvFromProcess();

    await verifyWalletPinDetailedAsync("4829", email, unknownHash);
    await verifyWalletPinDetailedEdge("4829", email, unknownHash);

    const rotLogs = parseDiagnosticWarnings(warnSpy);
    expect(rotLogs).toHaveLength(4);
    expect(rotLogs[0].data.activePrimaryKid).toBe(kidA);
    expect(rotLogs[1].data.activePrimaryKid).toBe(kidA);
    expect(rotLogs[2].data.activePrimaryKid).toBe(kidB);
    expect(rotLogs[3].data.activePrimaryKid).toBe(kidB);

    // Throwing Deno.env.get inside verifyWalletPinDetailedEdge must not throw unhandled error
    fakeNowMs += 120_000;
    warnSpy.mockClear();
    (globalThis as any).Deno = {
      env: {
        get: (k: string) => {
          if (k === "DISABLE_LEGACY_PIN_HASH_V1") return "true";
          throw new Error("env permission denied");
        },
      },
    };
    const disabledThrowRes = await verifyWalletPinDetailedEdge(
      "4829",
      email,
      `hash:v1:${"33".repeat(32)}`
    );
    expect(disabledThrowRes).toEqual({
      valid: false,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      legacyFormat: "hash:v1",
    });

    const cfgThrowRes = await verifyWalletPinDetailedEdge("4829", email, unknownHash);
    expect(cfgThrowRes).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      configError: true,
    });

    const throwLogs = parseDiagnosticWarnings(warnSpy).map((l) => `${l.data.runtime}:${l.data.reason}`);
    expect(throwLogs).toEqual(["edge:legacy_hash_v1_disabled", "edge:config_error"]);
  });

  it("forwards Web wallet_pin_config_error and Edge PIN failure/lockout/config signals into secsig:v1:* with zero leaks", async () => {
    const email = "watch-user@example.com";
    const secretA = "watch-secret-A-aaaaaaaaaaaaaaaaaaaa";
    const secretOld = "watch-secret-OLD-bbbbbbbbbbbbbbbbbb";
    const unknownKid = deriveWalletPinKeyId(secretOld);
    const activeKid = deriveWalletPinKeyId(secretA);
    const unknownHash = `pin:v2:${unknownKid}:${"11".repeat(16)}:${"22".repeat(48)}`;

    process.env.PII_ENCRYPTION_KEY = secretA;
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.example.test";
    process.env.UPSTASH_REDIS_REST_TOKEN = "test-upstash-token";
    setDenoEnvFromProcess();

    const sigMod = await import("../security/securitySignals");
    sigMod.resetInMemorySecurityTelemetryForTests();

    const edgeSigPath = "../../supabase/functions/_shared/securitySignals.ts";
    const edgeSigMod = await import(/* @vite-ignore */ edgeSigPath);
    edgeSigMod.__resetEdgeSecuritySignalDedupForTests();

    const edgeWalletPinPath = "../../supabase/functions/_shared/walletPin.ts";
    const edgeWalletPinMod = await import(/* @vite-ignore */ edgeWalletPinPath);

    const pipelineCommands: Array<Array<string | number>> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      if (String(url).includes("/pipeline") && typeof init?.body === "string") {
        const cmds = JSON.parse(init.body) as Array<Array<string | number>>;
        pipelineCommands.push(...cmds);
        return new Response(JSON.stringify(cmds.map(() => ({ result: 1 }))), { status: 200 });
      }
      return new Response(JSON.stringify({ result: null }), { status: 200 });
    });

    try {
      // 1) Web unknown_kid forwards to Admin Security Watch (zero email/secret/hash)
      await verifyWalletPinDetailedAsync("4829", email, unknownHash);
      await new Promise((r) => setTimeout(r, 20));
      const snap = await sigMod.getSecuritySignalsSnapshot({ fresh: true });
      const cfgSig = snap.signals.find((s) => s.type === "wallet_pin_config_error");
      expect(cfgSig?.lastHour).toBeGreaterThanOrEqual(1);
      const cfgEvent = snap.recentEvents.find((e) => e.type === "wallet_pin_config_error");
      expect(cfgEvent?.detail).toContain("runtime=web");
      expect(cfgEvent?.detail).toContain("reason=unknown_kid");
      expect(cfgEvent?.detail).toContain(`storedKid=${unknownKid}`);
      expect(cfgEvent?.detail).toContain(`activePrimaryKid=${activeKid}`);
      const serializedEvent = JSON.stringify(cfgEvent || {});
      expect(serializedEvent).not.toContain(email);
      expect(serializedEvent).not.toContain("4829");
      expect(serializedEvent).not.toContain(secretA);
      expect(serializedEvent).not.toContain(secretOld);
      expect(serializedEvent).not.toContain(unknownHash);

      // 2) Edge unknown_kid writes secsig:v1:* wallet_pin_config_error
      await verifyWalletPinDetailedEdge("4829", email, unknownHash);
      const edgeCfgKeys = pipelineCommands.map((c) => `${c[0]}:${c[1]}`);
      expect(edgeCfgKeys.some((k) => k.startsWith("INCR:secsig:v1:5m:wallet_pin_config_error:"))).toBe(true);
      expect(edgeCfgKeys.some((k) => k.startsWith("INCR:secsig:v1:1h:wallet_pin_config_error:"))).toBe(true);
      const edgeCfgPush = pipelineCommands.find(
        (c) => c[0] === "LPUSH" && c[1] === "secsig:v1:recent" && String(c[2]).includes("wallet_pin_config_error")
      );
      expect(edgeCfgPush).toBeDefined();
      expect(String(edgeCfgPush?.[2])).not.toContain(email);
      expect(String(edgeCfgPush?.[2])).not.toContain(secretA);
      expect(String(edgeCfgPush?.[2])).not.toContain(unknownHash);

      // 3) Edge failed PIN attempt + lockout write wallet_pin_failed and wallet_pin_lockout
      pipelineCommands.length = 0;
      const mockSupa = {
        rpc: vi.fn(async () => ({
          data: { failed_attempts: 5, is_locked: true, remaining_seconds: 2700 },
          error: null,
        })),
      };
      const lockStatus = await edgeWalletPinMod.recordPinAttemptDb(mockSupa, email, false);
      expect(lockStatus.locked).toBe(true);
      const failKeys = pipelineCommands.map((c) => `${c[0]}:${c[1]}`);
      expect(failKeys.some((k) => k.startsWith("INCR:secsig:v1:5m:wallet_pin_failed:"))).toBe(true);
      expect(failKeys.some((k) => k.startsWith("INCR:secsig:v1:1h:wallet_pin_failed:"))).toBe(true);
      expect(failKeys.some((k) => k.startsWith("INCR:secsig:v1:5m:wallet_pin_lockout:"))).toBe(true);
      expect(failKeys.some((k) => k.startsWith("INCR:secsig:v1:1h:wallet_pin_lockout:"))).toBe(true);
      const failPush = pipelineCommands.find(
        (c) => c[0] === "LPUSH" && c[1] === "secsig:v1:recent" && String(c[2]).includes("wallet_pin_failed")
      );
      expect(String(failPush?.[2])).toContain("runtime=edge");
      expect(String(failPush?.[2])).toContain(email);
    } finally {
      fetchSpy.mockRestore();
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      setDenoEnvFromProcess();
    }
  });
});
