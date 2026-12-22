import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  hashWalletPinAsync,
  verifyWalletPinAsync,
  verifyWalletPinDetailedAsync,
} from "../security/piiCrypto";

let hashWalletPinEdge: (pin: string, email: string) => Promise<string>;
let verifyWalletPinEdge: (pin: string | null | undefined, email: string | null | undefined, storedHash: string | null | undefined) => Promise<boolean>;
let verifyWalletPinDetailedEdge: (pin: string | null | undefined, email: string | null | undefined, storedHash: string | null | undefined) => Promise<{ valid: boolean; needsUpgrade: boolean; matchedPrimarySecret: boolean; configError?: boolean }>;

beforeAll(async () => {
  const edgePath = "../../supabase/functions/_shared/crypto.ts";
  const edgeMod = await import(/* @vite-ignore */ edgePath);
  hashWalletPinEdge = edgeMod.hashWalletPinEdge;
  verifyWalletPinEdge = edgeMod.verifyWalletPinEdge;
  verifyWalletPinDetailedEdge = edgeMod.verifyWalletPinDetailedEdge;
});

const ORIG_ENV = { ...process.env };

function setDenoEnvFromProcess() {
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => process.env[k],
    },
  };
}

afterEach(() => {
  process.env = { ...ORIG_ENV };
  delete (globalThis as any).Deno;
  vi.restoreAllMocks();
});

describe("Wallet PIN cross-secret & cross-runtime compatibility", () => {
  it("verifies primary-secret pin:v2 hashes across Node and Edge without upgrade", async () => {
    process.env.PII_ENCRYPTION_KEY = "primary-pii-secret-key-0123456789abcdef";
    process.env.EARN_TOKEN_SECRET = "earn-token-secret-key-0123456789abcdef";
    process.env.AUTH0_SECRET = "auth0-secret-key-0123456789abcdef012345";
    setDenoEnvFromProcess();

    const email = "owner@example.com";
    const nodeHash = await hashWalletPinAsync("4829", email);
    const edgeHash = await hashWalletPinEdge("4829", email);

    const n2n = await verifyWalletPinDetailedAsync("4829", email, nodeHash);
    expect(n2n).toMatchObject({ valid: true, needsUpgrade: false, matchedPrimarySecret: true });

    const n2e = await verifyWalletPinDetailedEdge("4829", email, nodeHash);
    expect(n2e).toMatchObject({ valid: true, needsUpgrade: false, matchedPrimarySecret: true });

    const e2n = await verifyWalletPinDetailedAsync("4829", email, edgeHash);
    expect(e2n).toMatchObject({ valid: true, needsUpgrade: false, matchedPrimarySecret: true });

    expect(await verifyWalletPinAsync("9999", email, nodeHash)).toBe(false);
    expect(await verifyWalletPinEdge("9999", email, edgeHash)).toBe(false);
  });

  it("verifies legacy PINs created under AUTH0_SECRET, EARN_TOKEN_SECRET, or PII_ENCRYPTION_KEY_PREVIOUS and flags needsUpgrade", async () => {
    const email = "legacy@example.com";

    // Simulate PIN originally created when only AUTH0_SECRET was configured
    delete process.env.PII_ENCRYPTION_KEY;
    delete process.env.EARN_TOKEN_SECRET;
    process.env.AUTH0_SECRET = "auth0-secret-key-0123456789abcdef012345";
    setDenoEnvFromProcess();
    const auth0PinHash = await hashWalletPinAsync("7391", email);

    // Simulate PIN originally created under a previous PII_ENCRYPTION_KEY
    process.env.PII_ENCRYPTION_KEY = "old-pii-secret-key-0123456789abcdef0000";
    setDenoEnvFromProcess();
    const oldPiiPinHash = await hashWalletPinEdge("5824", email);

    // Simulate PIN originally created under EARN_TOKEN_SECRET
    delete process.env.PII_ENCRYPTION_KEY;
    process.env.EARN_TOKEN_SECRET = "earn-token-secret-key-0123456789abcdef";
    setDenoEnvFromProcess();
    const earnPinHash = await hashWalletPinAsync("6142", email);

    // Now rotate to a brand-new primary PII_ENCRYPTION_KEY
    process.env.PII_ENCRYPTION_KEY = "new-pii-secret-key-0123456789abcdef9999";
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = "old-pii-secret-key-0123456789abcdef0000";
    setDenoEnvFromProcess();

    const cases = [
      ["7391", auth0PinHash],
      ["5824", oldPiiPinHash],
      ["6142", earnPinHash],
    ] as const;

    const validResults = await Promise.all(
      cases.map(async ([pin, hash]) => ({
        nodeRes: await verifyWalletPinDetailedAsync(pin, email, hash),
        edgeRes: await verifyWalletPinDetailedEdge(pin, email, hash),
      }))
    );

    for (const { nodeRes, edgeRes } of validResults) {
      expect(nodeRes).toMatchObject({ valid: true, needsUpgrade: true, matchedPrimarySecret: false });
      expect(edgeRes).toMatchObject({ valid: true, needsUpgrade: true, matchedPrimarySecret: false });
    }

    // Wrong PIN must still be rejected across every candidate secret
    const wrongNode = await verifyWalletPinDetailedAsync("0001", email, auth0PinHash);
    expect(wrongNode.valid).toBe(false);
  }, 60000);

  it("ignores whitespace-only PII_ENCRYPTION_KEY and surfaces configError in production when no secret exists", async () => {
    const email = "cfg@example.com";
    process.env.AUTH0_SECRET = "auth0-secret-key-0123456789abcdef012345";
    delete process.env.PII_ENCRYPTION_KEY;
    delete process.env.EARN_TOKEN_SECRET;
    setDenoEnvFromProcess();
    const pinHash = await hashWalletPinAsync("3579", email);

    // Whitespace-only PII_ENCRYPTION_KEY must not break fallback verification
    process.env.PII_ENCRYPTION_KEY = "   ";
    setDenoEnvFromProcess();
    expect((await verifyWalletPinDetailedAsync("3579", email, pinHash)).valid).toBe(true);
    expect((await verifyWalletPinDetailedEdge("3579", email, pinHash)).valid).toBe(true);

    // No secrets at all in production -> configError: true (must NOT look like wrong PIN)
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    delete process.env.PII_ENCRYPTION_KEY;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    delete process.env.AUTH0_SECRET_PREVIOUS;
    setDenoEnvFromProcess();

    const edgeMissing = await verifyWalletPinDetailedEdge("3579", email, pinHash);
    expect(edgeMissing.valid).toBe(false);
    expect(edgeMissing.configError).toBe(true);
  });
});
