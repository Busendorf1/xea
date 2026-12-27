import crypto from "crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
const redisState = vi.hoisted(() => ({
  ready: false,
  store: new Map<string, string>(),
  get: vi.fn(async (key: string) => redisState.store.get(key) ?? null),
  set: vi.fn(async (key: string, value: string) => {
    redisState.store.set(key, value);
    return "OK";
  }),
}));

vi.mock("../redis", () => ({
  default: {
    get: (key: string) => redisState.get(key),
    set: (key: string, value: string, ...args: unknown[]) =>
      (redisState.set as (...a: unknown[]) => Promise<string>)(key, value, ...args),
  },
  isRedisReady: () => redisState.ready,
}));

import {
  computeWalletPinProofKey,
  deriveWalletPinKeyId,
  getCandidateMasterSecrets,
  hashWalletPinAsync,
  isWalletPinHashValue,
  verifyWalletPinDetailedAsync,
} from "../security/piiCrypto";

let deriveWalletPinKeyIdEdge: (secret: string) => Promise<string>;
let hashWalletPinEdge: (pin: string, email: string) => Promise<string>;
let isWalletPinHashValueEdge: (value: unknown) => boolean;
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

const ORIG_ENV = { ...process.env };

function setDenoEnvFromProcess() {
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => process.env[k],
    },
  };
}

function makeUntaggedPinV2(pin: string, email: string, secret: string): string {
  const cleanEmail = email.trim().toLowerCase();
  const cleanPin = pin.trim();
  const randomSalt = crypto.randomBytes(16);
  const pinSaltKey = Buffer.from(
    crypto.hkdfSync("sha384", secret, randomSalt, "xea-cnsa2-wallet-pin-salt-v2", 48)
  );
  const compositeSalt = crypto
    .createHmac("sha384", pinSaltKey)
    .update(`wallet-pin-salt-v2:${cleanEmail}:`)
    .update(randomSalt)
    .digest();
  const dk = crypto.pbkdf2Sync(
    `pin:v2:${cleanEmail}:${cleanPin}`,
    compositeSalt,
    210_000,
    48,
    "sha512"
  );
  return `pin:v2:${randomSalt.toString("hex")}:${dk.toString("hex")}`;
}

function makeLegacyPinV1(pin: string, email: string, secret: string): string {
  const cleanEmail = email.trim().toLowerCase();
  const cleanPin = pin.trim();
  const randomSalt = crypto.randomBytes(16);
  const legacyMaster = crypto.createHash("sha256").update(`xea-aes256gcm:${secret}`).digest();
  const compositeSalt = crypto
    .createHmac("sha256", legacyMaster)
    .update(`wallet-pin-salt:${cleanEmail}:`)
    .update(randomSalt)
    .digest();
  const dk = crypto.pbkdf2Sync(`pin:${cleanEmail}:${cleanPin}`, compositeSalt, 100_000, 32, "sha256");
  return `pin:v1:${randomSalt.toString("hex")}:${dk.toString("hex")}`;
}

beforeAll(async () => {
  const edgePath = "../../supabase/functions/_shared/crypto.ts";
  const edgeMod = await import(/* @vite-ignore */ edgePath);
  deriveWalletPinKeyIdEdge = edgeMod.deriveWalletPinKeyIdEdge;
  hashWalletPinEdge = edgeMod.hashWalletPinEdge;
  isWalletPinHashValueEdge = edgeMod.isWalletPinHashValueEdge;
  verifyWalletPinDetailedEdge = edgeMod.verifyWalletPinDetailedEdge;
});

afterEach(() => {
  process.env = { ...ORIG_ENV };
  delete (globalThis as any).Deno;
  redisState.ready = false;
  redisState.store.clear();
  redisState.get.mockClear();
  redisState.set.mockClear();
  vi.restoreAllMocks();
});

function countEdgePbkdf2Calls(spy: { mock: { calls: unknown[][] } }): number {
  return spy.mock.calls.filter(
    (args) => typeof args[0] === "object" && args[0] !== null && (args[0] as { name?: string }).name === "PBKDF2"
  ).length;
}

describe("Recommendation #7 — Wallet PIN key-ID tag (kid) & PBKDF2 saturation fix", () => {
  it("derives byte-for-byte identical non-secret kid tags on Web and Edge and mints SQL-compatible tagged pin:v2 hashes", async () => {
    const primary = "rec7-primary-pii-secret-key-0123456789abcdef";
    process.env.PII_ENCRYPTION_KEY = primary;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = "rec7-prev-pii-secret-key-fedcba9876543210";
    process.env.EARN_TOKEN_SECRET = "rec7-earn-token-secret-key-1111222233334444";
    process.env.AUTH0_SECRET = "rec7-auth0-secret-key-55556666777788889999";
    setDenoEnvFromProcess();

    const nodeKid = deriveWalletPinKeyId(primary);
    const edgeKid = await deriveWalletPinKeyIdEdge(primary);
    expect(nodeKid).toMatch(/^k_[0-9a-f]{8}$/);
    expect(edgeKid).toBe(nodeKid);
    expect(primary.includes(nodeKid.slice(2))).toBe(false);

    // Distinct secrets produce distinct kids
    expect(deriveWalletPinKeyId(process.env.PII_ENCRYPTION_KEY_PREVIOUS!)).not.toBe(nodeKid);
    expect(deriveWalletPinKeyId(process.env.EARN_TOKEN_SECRET!)).not.toBe(nodeKid);
    expect(deriveWalletPinKeyId(process.env.AUTH0_SECRET!)).not.toBe(nodeKid);

    const email = "rec7-kid@example.com";
    const nodeHash = await hashWalletPinAsync("4829", email);
    const edgeHash = await hashWalletPinEdge("4829", email);

    const expectedPattern = new RegExp(`^pin:v2:${nodeKid}:[0-9a-f]{32}:[0-9a-f]{96}$`);
    expect(nodeHash).toMatch(expectedPattern);
    expect(edgeHash).toMatch(expectedPattern);

    // Existing prefix checks & SQL trigger check pass with zero migration
    expect(isWalletPinHashValue(nodeHash)).toBe(true);
    expect(isWalletPinHashValueEdge(edgeHash)).toBe(true);
    expect(nodeHash.slice(0, 7)).toBe("pin:v2:");
    expect(edgeHash.slice(0, 7)).toBe("pin:v2:");

    const sql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261203040000_cnsa2_post_quantum_crypto_trigger_support.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("left(NEW.wallet_pin_hash, 7) <> 'pin:v2:'");
    expect(sql).toContain("left(NEW.passphrase, 7) <> 'pin:v2:'");

    // Cross-runtime verification succeeds with matchedKid: true & no upgrade needed
    const n2e = await verifyWalletPinDetailedEdge("4829", email, nodeHash);
    const e2n = await verifyWalletPinDetailedAsync("4829", email, edgeHash);
    expect(n2e).toEqual({
      valid: true,
      needsUpgrade: false,
      matchedPrimarySecret: true,
      matchedKid: true,
    });
    expect(e2n).toEqual({
      valid: true,
      needsUpgrade: false,
      matchedPrimarySecret: true,
      matchedKid: true,
    });

    // Warm L1 cache hit preserves matchedKid: true and needsUpgrade: false
    const pbkdf2Spy = vi.spyOn(crypto, "pbkdf2");
    const deriveBitsSpy = vi.spyOn(globalThis.crypto.subtle, "deriveBits");
    const warmNode = await verifyWalletPinDetailedAsync("4829", email, edgeHash);
    const warmEdge = await verifyWalletPinDetailedEdge("4829", email, nodeHash);
    expect(warmNode).toEqual({
      valid: true,
      needsUpgrade: false,
      matchedPrimarySecret: true,
      matchedKid: true,
    });
    expect(warmEdge).toEqual({
      valid: true,
      needsUpgrade: false,
      matchedPrimarySecret: true,
      matchedKid: true,
    });
    expect(pbkdf2Spy).toHaveBeenCalledTimes(0);
    expect(deriveBitsSpy).toHaveBeenCalledTimes(0);
  });

  it("runs only 1 PBKDF2 call on wrong PIN even with 4 configured secrets (primary & fallback kids)", async () => {
    const primary = "rec7-4sec-primary-secret-0123456789abcdef";
    const prev = "rec7-4sec-prev-secret-fedcba987654321000";
    const earn = "rec7-4sec-earn-secret-111122223333444455";
    const auth0 = "rec7-4sec-auth0-secret-66667777888899990";

    const email = "rec7-wrong@example.com";

    // Mint hash under primary secret
    process.env.PII_ENCRYPTION_KEY = primary;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    setDenoEnvFromProcess();
    const primaryHash = await hashWalletPinAsync("1357", email);

    // Mint hash under EARN_TOKEN_SECRET
    delete process.env.PII_ENCRYPTION_KEY;
    process.env.EARN_TOKEN_SECRET = earn;
    setDenoEnvFromProcess();
    const earnHash = await hashWalletPinEdge("2468", email);

    // Configure all 4 secrets
    process.env.PII_ENCRYPTION_KEY = primary;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = prev;
    process.env.EARN_TOKEN_SECRET = earn;
    process.env.AUTH0_SECRET = auth0;
    setDenoEnvFromProcess();
    expect(getCandidateMasterSecrets().length).toBeGreaterThanOrEqual(4);

    // Wrong PIN against primary-kid hash -> 1 PBKDF2 call on Web & 1 on Edge
    const pbkdf2Spy = vi.spyOn(crypto, "pbkdf2");
    const deriveBitsSpy = vi.spyOn(globalThis.crypto.subtle, "deriveBits");

    const wrongPrimaryNode = await verifyWalletPinDetailedAsync("0000", email, primaryHash);
    const wrongPrimaryEdge = await verifyWalletPinDetailedEdge("0000", email, primaryHash);
    expect(wrongPrimaryNode).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(wrongPrimaryEdge).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(pbkdf2Spy).toHaveBeenCalledTimes(1);
    expect(countEdgePbkdf2Calls(deriveBitsSpy)).toBe(1);

    // Wrong PIN against fallback-kid (EARN_TOKEN_SECRET) hash -> STILL only 1 PBKDF2 call each!
    pbkdf2Spy.mockClear();
    deriveBitsSpy.mockClear();
    const wrongEarnNode = await verifyWalletPinDetailedAsync("9999", email, earnHash);
    const wrongEarnEdge = await verifyWalletPinDetailedEdge("9999", email, earnHash);
    expect(wrongEarnNode).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(wrongEarnEdge).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(pbkdf2Spy).toHaveBeenCalledTimes(1);
    expect(countEdgePbkdf2Calls(deriveBitsSpy)).toBe(1);

    // Correct PIN against fallback-kid hash -> 1 PBKDF2 call each & needsUpgrade: true
    pbkdf2Spy.mockClear();
    deriveBitsSpy.mockClear();
    const okEarnNode = await verifyWalletPinDetailedAsync("2468", email, earnHash);
    const okEarnEdge = await verifyWalletPinDetailedEdge("2468", email, earnHash);
    expect(okEarnNode).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(okEarnEdge).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(pbkdf2Spy).toHaveBeenCalledTimes(1);
    expect(countEdgePbkdf2Calls(deriveBitsSpy)).toBe(1);
  });

  it("fails closed with 0 PBKDF2 calls for unknown kid and malformed tagged hashes", async () => {
    process.env.PII_ENCRYPTION_KEY = "rec7-unknown-kid-primary-0123456789abcdef";
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = "rec7-unknown-kid-prev-0123456789abcdef";
    process.env.EARN_TOKEN_SECRET = "rec7-unknown-kid-earn-0123456789abcdef";
    setDenoEnvFromProcess();

    const email = "rec7-unknown@example.com";
    const removedSecret = "rec7-removed-rotated-out-secret-999999999";
    const removedKid = deriveWalletPinKeyId(removedSecret);
    const validSaltHex = "aa".repeat(16);
    const validDkHex = "bb".repeat(48);
    const unknownKidHash = `pin:v2:${removedKid}:${validSaltHex}:${validDkHex}`;

    const pbkdf2Spy = vi.spyOn(crypto, "pbkdf2");
    const deriveBitsSpy = vi.spyOn(globalThis.crypto.subtle, "deriveBits");

    const nodeUnknown = await verifyWalletPinDetailedAsync("4829", email, unknownKidHash);
    const edgeUnknown = await verifyWalletPinDetailedEdge("4829", email, unknownKidHash);
    expect(nodeUnknown).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: false,
      configError: true,
    });
    expect(edgeUnknown).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: false,
      configError: true,
    });

    const malformedHashes = [
      `pin:v2:k_ABCDEF01:${validSaltHex}:${validDkHex}`, // uppercase kid
      `pin:v2:k_1234567:${validSaltHex}:${validDkHex}`, // short kid
      `pin:v2:x_12345678:${validSaltHex}:${validDkHex}`, // wrong tag prefix
      `pin:v2:${deriveWalletPinKeyId(process.env.PII_ENCRYPTION_KEY!)}:short:${validDkHex}`,
      `pin:v2:${deriveWalletPinKeyId(process.env.PII_ENCRYPTION_KEY!)}:${validSaltHex}:short`,
      `pin:v2:${deriveWalletPinKeyId(process.env.PII_ENCRYPTION_KEY!)}:${validSaltHex}:${validDkHex}:extra`,
      `pin:v2:${deriveWalletPinKeyId(process.env.PII_ENCRYPTION_KEY!)}:${"zz".repeat(16)}:${validDkHex}`,
    ];

    for (const bad of malformedHashes) {
      expect((await verifyWalletPinDetailedAsync("4829", email, bad)).valid).toBe(false);
      expect((await verifyWalletPinDetailedEdge("4829", email, bad)).valid).toBe(false);
    }

    expect(pbkdf2Spy).toHaveBeenCalledTimes(0);
    expect(deriveBitsSpy).toHaveBeenCalledTimes(0);
  });

  it("keeps legacy untagged pin:v2: and pin:v1: backward compatible and always flags needsUpgrade: true", async () => {
    const primary = "rec7-legacy-primary-secret-0123456789abcd";
    const fallback = "rec7-legacy-fallback-secret-fedcba9876543";
    process.env.PII_ENCRYPTION_KEY = primary;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = fallback;
    setDenoEnvFromProcess();

    const email = "rec7-legacy@example.com";
    const untaggedV2Primary = makeUntaggedPinV2("1234", email, primary);
    const untaggedV2Fallback = makeUntaggedPinV2("5678", email, fallback);
    const legacyV1Primary = makeLegacyPinV1("4321", email, primary);

    // Untagged v2 created with primary MUST still flag needsUpgrade: true to migrate to tagged format
    const nV2P = await verifyWalletPinDetailedAsync("1234", email, untaggedV2Primary);
    const eV2P = await verifyWalletPinDetailedEdge("1234", email, untaggedV2Primary);
    expect(nV2P).toMatchObject({ valid: true, needsUpgrade: true, matchedPrimarySecret: true });
    expect(eV2P).toMatchObject({ valid: true, needsUpgrade: true, matchedPrimarySecret: true });

    // Warm L1 cache hit for untagged primary v2 MUST STILL report needsUpgrade: true
    const pbkdf2Spy = vi.spyOn(crypto, "pbkdf2");
    const deriveBitsSpy = vi.spyOn(globalThis.crypto.subtle, "deriveBits");
    expect(await verifyWalletPinDetailedAsync("1234", email, untaggedV2Primary)).toMatchObject({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: true,
    });
    expect(await verifyWalletPinDetailedEdge("1234", email, untaggedV2Primary)).toMatchObject({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: true,
    });
    expect(pbkdf2Spy).toHaveBeenCalledTimes(0);
    expect(deriveBitsSpy).toHaveBeenCalledTimes(0);

    // Untagged v2 created with fallback secret
    expect(await verifyWalletPinDetailedAsync("5678", email, untaggedV2Fallback)).toMatchObject({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: false,
    });
    expect(await verifyWalletPinDetailedEdge("5678", email, untaggedV2Fallback)).toMatchObject({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: false,
    });

    // Legacy pin:v1: created with primary secret
    expect(await verifyWalletPinDetailedAsync("4321", email, legacyV1Primary)).toMatchObject({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: true,
    });
    expect(await verifyWalletPinDetailedEdge("4321", email, legacyV1Primary)).toMatchObject({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: true,
    });
  });

  it("caps legacy untagged PBKDF2 fallback attempts at 6 while tagged kid hashes still match secret #8 in 1 call", async () => {
    const primary = "rec7-cap-secret-0-0123456789abcdef000000";
    const previousSecrets = Array.from(
      { length: 7 },
      (_, idx) => `rec7-cap-secret-${idx + 1}-0123456789abcdef000000`
    );
    const eighthSecret = previousSecrets[6]; // index 7 overall

    const email = "rec7-cap@example.com";
    const untaggedHash = makeUntaggedPinV2("2468", email, eighthSecret);

    // Mint tagged hash under secret #8
    process.env.PII_ENCRYPTION_KEY = eighthSecret;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    delete process.env.AUTH0_SECRET_PREVIOUS;
    setDenoEnvFromProcess();
    const taggedHashEighth = await hashWalletPinAsync("2468", email);

    // Configure 8 unique secrets
    process.env.PII_ENCRYPTION_KEY = primary;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = previousSecrets.join(",");
    setDenoEnvFromProcess();
    expect(getCandidateMasterSecrets().length).toBeGreaterThanOrEqual(8);

    const pbkdf2Spy = vi.spyOn(crypto, "pbkdf2");
    const deriveBitsSpy = vi.spyOn(globalThis.crypto.subtle, "deriveBits");

    // Untagged legacy hash stops after 6 PBKDF2 attempts (bounded CPU)
    expect((await verifyWalletPinDetailedAsync("0000", email, untaggedHash)).valid).toBe(false);
    expect((await verifyWalletPinDetailedEdge("0000", email, untaggedHash)).valid).toBe(false);
    expect(pbkdf2Spy).toHaveBeenCalledTimes(6);
    expect(countEdgePbkdf2Calls(deriveBitsSpy)).toBe(6);

    // Tagged hash belonging to secret #8 still verifies cleanly with exactly 1 PBKDF2 call
    pbkdf2Spy.mockClear();
    deriveBitsSpy.mockClear();
    const okNode = await verifyWalletPinDetailedAsync("2468", email, taggedHashEighth);
    const okEdge = await verifyWalletPinDetailedEdge("2468", email, taggedHashEighth);
    expect(okNode).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(okEdge).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(pbkdf2Spy).toHaveBeenCalledTimes(1);
    expect(countEdgePbkdf2Calls(deriveBitsSpy)).toBe(1);
  });

  it("rejects unknown kid, malformed tagged/untagged pin:v2/pin:v1, and whitespace-padded hex with 0 Redis calls and 0 PBKDF2 calls", async () => {
    const primary = "rec7-ws-primary-secret-0123456789abcdef";
    process.env.PII_ENCRYPTION_KEY = primary;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = "rec7-ws-prev-secret-0123456789abcdef00";
    process.env.DISABLE_LEGACY_PIN_HASH_V1 = "true";
    setDenoEnvFromProcess();
    redisState.ready = true;

    const email = "rec7-malformed@example.com";
    const validKid = deriveWalletPinKeyId(primary);
    const unknownKid = deriveWalletPinKeyId("rec7-ws-removed-secret-99999999999999");
    const validSaltHex = "aa".repeat(16);
    const validDkV2Hex = "bb".repeat(48);
    const validDkV1Hex = "cc".repeat(32);

    const pbkdf2Spy = vi.spyOn(crypto, "pbkdf2");
    const deriveBitsSpy = vi.spyOn(globalThis.crypto.subtle, "deriveBits");

    // Disabled hash:v1: must fail before Redis
    const disabledV1 = `hash:v1:${"dd".repeat(32)}`;
    expect(await verifyWalletPinDetailedAsync("4829", email, disabledV1)).toEqual({
      valid: false,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      legacyFormat: "hash:v1",
    });
    expect(await verifyWalletPinDetailedEdge("4829", email, disabledV1)).toEqual({
      valid: false,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      legacyFormat: "hash:v1",
    });

    // Unknown kid + malformed tagged, untagged pin:v2, pin:v1, and whitespace-padded hex
    const rejectedInputs = [
      `pin:v2:${unknownKid}:${validSaltHex}:${validDkV2Hex}`,
      `pin:v2:${validKid}:  ${"aa".repeat(15)}:${validDkV2Hex}`, // 32-char whitespace-padded salt (previously burned 1 PBKDF2 on Edge!)
      `pin:v2:${validKid}:${validSaltHex}:  ${"bb".repeat(47)}`, // 96-char whitespace-padded dk
      `pin:v2:  ${validSaltHex}:${validDkV2Hex}`, // untagged pin:v2 whitespace-padded salt (previously burned 6 PBKDF2 on Edge!)
      `pin:v2:${validSaltHex}:  ${validDkV2Hex}`, // untagged pin:v2 whitespace-padded dk
      `pin:v2:nothex:nothex`,
      `pin:v2:abcd:1234`,
      `pin:v1:  ${validSaltHex}:${validDkV1Hex}`, // pin:v1 whitespace-padded salt (previously burned 6 PBKDF2 on Edge!)
      `pin:v1:${validSaltHex}:  ${validDkV1Hex}`, // pin:v1 whitespace-padded dk
      `pin:v1:onlyonepart`,
      `pin:v1:abcd:1234`,
      `pin:v1:${"zz".repeat(16)}:${validDkV1Hex}`,
    ];

    for (const bad of rejectedInputs) {
      expect((await verifyWalletPinDetailedAsync("4829", email, bad)).valid).toBe(false);
      expect((await verifyWalletPinDetailedEdge("4829", email, bad)).valid).toBe(false);
    }

    expect(redisState.get).toHaveBeenCalledTimes(0);
    expect(pbkdf2Spy).toHaveBeenCalledTimes(0);
    expect(deriveBitsSpy).toHaveBeenCalledTimes(0);
  });

  it("handles warm Redis cache hits accurately for untagged (needsUpgrade: true) and tagged (matchedKid: true) pin:v2 hashes", async () => {
    const primary = "rec7-redis-primary-secret-0123456789abcd";
    process.env.PII_ENCRYPTION_KEY = primary;
    setDenoEnvFromProcess();
    redisState.ready = true;

    const untaggedEmail = "rec7-redis-untagged@example.com";
    const untaggedHash = `pin:v2:${"11".repeat(16)}:${"22".repeat(48)}`;
    const untaggedProofKey = computeWalletPinProofKey(untaggedEmail, "4829", untaggedHash);
    redisState.store.set(`pin:verified:v1:${untaggedProofKey}`, "1");

    const taggedEmail = "rec7-redis-tagged@example.com";
    const taggedHash = `pin:v2:${deriveWalletPinKeyId(primary)}:${"33".repeat(16)}:${"44".repeat(48)}`;
    const taggedProofKey = computeWalletPinProofKey(taggedEmail, "4829", taggedHash);
    redisState.store.set(`pin:verified:v1:${taggedProofKey}`, "1");

    const pbkdf2Spy = vi.spyOn(crypto, "pbkdf2");

    // Cold L1, warm Redis -> untagged MUST still flag needsUpgrade: true
    expect(await verifyWalletPinDetailedAsync("4829", untaggedEmail, untaggedHash)).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: true,
    });
    // Cold L1, warm Redis -> tagged MUST preserve matchedKid: true and needsUpgrade: false
    expect(await verifyWalletPinDetailedAsync("4829", taggedEmail, taggedHash)).toEqual({
      valid: true,
      needsUpgrade: false,
      matchedPrimarySecret: true,
      matchedKid: true,
    });
    expect(redisState.get).toHaveBeenCalledTimes(2);
    expect(pbkdf2Spy).toHaveBeenCalledTimes(0);
  });

  it("handles a real 8-hex SHA-384 kid collision cleanly without caching the fallback secret or probing non-colliding secrets", async () => {
    const colPrimary = "rec7-col-test-secret-0021521";
    const colFallback = "rec7-col-test-secret-0102871";
    const otherA = "rec7-col-other-secret-alpha-0123456789";
    const otherB = "rec7-col-other-secret-beta-0123456789";

    expect(deriveWalletPinKeyId(colPrimary)).toBe("k_9da53c44");
    expect(deriveWalletPinKeyId(colFallback)).toBe("k_9da53c44");
    expect(deriveWalletPinKeyId(otherA)).not.toBe("k_9da53c44");
    expect(deriveWalletPinKeyId(otherB)).not.toBe("k_9da53c44");

    const email = "rec7-collision@example.com";

    // Mint hash under colliding fallback secret
    process.env.PII_ENCRYPTION_KEY = colFallback;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    setDenoEnvFromProcess();
    const fallbackHash = await hashWalletPinAsync("7391", email);
    expect(fallbackHash.startsWith("pin:v2:k_9da53c44:")).toBe(true);

    // Configure 4 secrets: colliding primary, non-colliding otherA, non-colliding otherB, colliding fallback
    process.env.PII_ENCRYPTION_KEY = colPrimary;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = otherA;
    process.env.EARN_TOKEN_SECRET = otherB;
    process.env.AUTH0_SECRET = colFallback;
    setDenoEnvFromProcess();
    redisState.ready = true;

    const pbkdf2Spy = vi.spyOn(crypto, "pbkdf2");
    const deriveBitsSpy = vi.spyOn(globalThis.crypto.subtle, "deriveBits");

    // Wrong PIN probes ONLY the 2 colliding secrets (not all 4!)
    const wrongNode = await verifyWalletPinDetailedAsync("0000", email, fallbackHash);
    const wrongEdge = await verifyWalletPinDetailedEdge("0000", email, fallbackHash);
    expect(wrongNode).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(wrongEdge).toEqual({
      valid: false,
      needsUpgrade: false,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(pbkdf2Spy).toHaveBeenCalledTimes(2);
    expect(countEdgePbkdf2Calls(deriveBitsSpy)).toBe(2);

    // Correct PIN verifies via colliding fallback secret with needsUpgrade: true & NO Redis cache write
    pbkdf2Spy.mockClear();
    deriveBitsSpy.mockClear();
    const okNode = await verifyWalletPinDetailedAsync("7391", email, fallbackHash);
    const okEdge = await verifyWalletPinDetailedEdge("7391", email, fallbackHash);
    expect(okNode).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(okEdge).toEqual({
      valid: true,
      needsUpgrade: true,
      matchedPrimarySecret: false,
      matchedKid: true,
    });
    expect(pbkdf2Spy).toHaveBeenCalledTimes(2);
    expect(countEdgePbkdf2Calls(deriveBitsSpy)).toBe(2);
    expect(redisState.set).toHaveBeenCalledTimes(0);
  });
});
