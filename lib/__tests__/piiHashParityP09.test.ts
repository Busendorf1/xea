import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  blindHashPII,
  blindHashPIICnsa2,
  getPhoneBlindHashCandidates,
  hashPhoneSqlCompatible,
  matchesBlindOrSqlPhoneHash,
} from "../security/piiCrypto";
import { detectGenuinePhoneChange } from "../security/securityHoldHelper";

let blindHashPIIEdge: (v: string | null | undefined) => Promise<string>;
let blindHashPIICnsa2Edge: (v: string | null | undefined) => Promise<string>;
let hashPhoneSqlCompatibleEdge: (v: string | null | undefined) => Promise<string>;
let getPhoneBlindHashCandidatesEdge: (v: string | null | undefined) => Promise<string[]>;
let matchesCandidatePhoneHashEdge: (candidates: string[], storedHash: string | null | undefined) => boolean;
let matchesBlindOrSqlPhoneHashEdge: (
  phone: string | null | undefined,
  storedHash: string | null | undefined
) => Promise<boolean>;
let encryptSensitiveFieldEdge: (plaintext: string | null | undefined) => Promise<string | null>;
let computeEmailHashEdge: (email: string) => Promise<string>;
let computePhoneHashEdge: (phone: string) => Promise<string>;

const ORIG_ENV = { ...process.env };

function setDenoEnvFromProcess() {
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => process.env[k],
    },
  };
}

function unkeyedPhoneSha256(digits: string): string {
  return crypto.createHash("sha256").update(`xea-phone-v1:${digits}`).digest("hex");
}

function unkeyedEmailSha256(email: string): string {
  return crypto.createHash("sha256").update(`xea-pii-v1:${email.trim().toLowerCase()}`).digest("hex");
}

beforeAll(async () => {
  setDenoEnvFromProcess();
  const edgeCryptoPath = "../../supabase/functions/_shared/crypto.ts";
  const edgeCorsPath = "../../supabase/functions/_shared/cors.ts";
  const edgeCrypto = await import(/* @vite-ignore */ edgeCryptoPath);
  const edgeCors = await import(/* @vite-ignore */ edgeCorsPath);

  blindHashPIIEdge = edgeCrypto.blindHashPIIEdge;
  blindHashPIICnsa2Edge = edgeCrypto.blindHashPIICnsa2Edge;
  hashPhoneSqlCompatibleEdge = edgeCrypto.hashPhoneSqlCompatibleEdge;
  getPhoneBlindHashCandidatesEdge = edgeCrypto.getPhoneBlindHashCandidatesEdge;
  matchesCandidatePhoneHashEdge = edgeCrypto.matchesCandidatePhoneHashEdge;
  matchesBlindOrSqlPhoneHashEdge = edgeCrypto.matchesBlindOrSqlPhoneHashEdge;
  encryptSensitiveFieldEdge = edgeCrypto.encryptSensitiveFieldEdge;
  computeEmailHashEdge = edgeCors.computeEmailHash;
  computePhoneHashEdge = edgeCors.computePhoneHash;
});

afterEach(() => {
  process.env = { ...ORIG_ENV };
  delete (globalThis as any).Deno;
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("P0-9: Unified Web ↔ Edge keyed HMAC-SHA-256 PII blind hashing", () => {
  const PRIMARY = "primary-pii-master-key-0123456789abcdef0123456789abcdef01234567";
  const PREVIOUS = "previous-pii-master-key-fedcba9876543210fedcba9876543210fedcba98";
  const UNRELATED = "unrelated-pii-master-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  it("produces byte-for-byte identical HMAC-SHA-256, CNSA 2.0 HMAC-SHA-384, and legacy SQL SHA-256 across Node and Edge", async () => {
    process.env.PII_ENCRYPTION_KEY = PRIMARY;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    setDenoEnvFromProcess();

    const phoneE164 = "+2348012345678";
    const phoneDigits = "2348012345678";
    const email = "  User.Test@Paayh.COM ";
    const emailLower = "user.test@paayh.com";

    // Canonical phone_hash write format (must NOT be unkeyed SHA-256!)
    const webPhoneHash = blindHashPII(phoneDigits);
    const edgePhoneHash = await computePhoneHashEdge(phoneE164);
    const edgePhoneHashFormatted = await computePhoneHashEdge("+234 801-234-5678");
    const edgeBlindDigits = await blindHashPIIEdge(phoneDigits);

    expect(webPhoneHash).toMatch(/^[0-9a-f]{64}$/);
    expect(edgePhoneHash).toBe(webPhoneHash);
    expect(edgePhoneHashFormatted).toBe(webPhoneHash);
    expect(edgeBlindDigits).toBe(webPhoneHash);
    expect(webPhoneHash).not.toBe(unkeyedPhoneSha256(phoneDigits));

    // Canonical email_hash write format (must NOT be unkeyed SHA-256!)
    const webEmailHash = blindHashPII(emailLower);
    const edgeEmailHash = await computeEmailHashEdge(email);
    const edgeBlindEmail = await blindHashPIIEdge(email);

    expect(webEmailHash).toMatch(/^[0-9a-f]{64}$/);
    expect(edgeEmailHash).toBe(webEmailHash);
    expect(edgeBlindEmail).toBe(webEmailHash);
    expect(webEmailHash).not.toBe(unkeyedEmailSha256(emailLower));

    // CNSA 2.0 HMAC-SHA-384 parity
    const webCnsa2 = blindHashPIICnsa2(phoneDigits);
    const edgeCnsa2 = await blindHashPIICnsa2Edge(phoneDigits);
    expect(webCnsa2).toMatch(/^[0-9a-f]{96}$/);
    expect(edgeCnsa2).toBe(webCnsa2);

    // Legacy SQL SHA-256 compatibility helper parity
    const webLegacy = hashPhoneSqlCompatible(phoneE164);
    const edgeLegacy = await hashPhoneSqlCompatibleEdge(phoneE164);
    expect(webLegacy).toBe(unkeyedPhoneSha256(phoneDigits));
    expect(edgeLegacy).toBe(webLegacy);
  });

  it("returns empty string for empty, whitespace, and case-insensitive PLACEHOLDER values on Web and Edge", async () => {
    process.env.PII_ENCRYPTION_KEY = PRIMARY;
    setDenoEnvFromProcess();

    for (const val of ["", "   ", "PLACEHOLDER", "placeholder-123", "Placeholder_8012345678", "abc", "+++", "---"]) {
      expect(blindHashPII(val === "abc" || val === "+++" || val === "---" ? "" : val)).toBe("");
      expect(hashPhoneSqlCompatible(val)).toBe("");
      expect(getPhoneBlindHashCandidates(val)).toEqual([]);
      expect(await computePhoneHashEdge(val)).toBe("");
      expect(await hashPhoneSqlCompatibleEdge(val)).toBe("");
      expect(await getPhoneBlindHashCandidatesEdge(val)).toEqual([]);
      if (val !== "abc" && val !== "+++" && val !== "---") {
        expect(await computeEmailHashEdge(val)).toBe("");
      }
    }
  });

  it("skips sub-16-char secrets identically in production across Node and Edge", async () => {
    const validFallback = "valid-auth0-fallback-secret-0123456789abcdef0123456789";
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    process.env.PII_ENCRYPTION_KEY = "too-short";
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    delete process.env.EARN_TOKEN_SECRET;
    process.env.AUTH0_SECRET = validFallback;
    setDenoEnvFromProcess();

    const webHash = blindHashPII("2348012345678");
    const edgeHash = await computePhoneHashEdge("+2348012345678");
    expect(edgeHash).toBe(webHash);

    const webCands = getPhoneBlindHashCandidates("+2348012345678");
    const edgeCands = await getPhoneBlindHashCandidatesEdge("+2348012345678");
    expect(new Set(edgeCands)).toEqual(new Set(webCands));
  });

  it("fails closed on Edge when no master secret is configured", async () => {
    delete process.env.PII_ENCRYPTION_KEY;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    delete process.env.AUTH0_SECRET_PREVIOUS;
    setDenoEnvFromProcess();

    await expect(computePhoneHashEdge("+2348012345678")).rejects.toThrow(/PII_ENCRYPTION_KEY/);
    await expect(computeEmailHashEdge("test@paayh.com")).rejects.toThrow(/PII_ENCRYPTION_KEY/);
    await expect(getPhoneBlindHashCandidatesEdge("+2348012345678")).rejects.toThrow(/PII_ENCRYPTION_KEY/);
  });

  it("produces identical candidate sets across Web and Edge including variants, CNSA 2.0, legacy SHA-256, and rotated previous keys", async () => {
    // Step 1: Register hashes under PREVIOUS secret (simulate pre-rotation records)
    process.env.PII_ENCRYPTION_KEY = PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    setDenoEnvFromProcess();

    const prevWebHmac = blindHashPII("2348012345678");
    const prevWebCnsa2 = blindHashPIICnsa2("2348012345678");
    const prevEdgeHmac = await computePhoneHashEdge("08012345678");

    // Step 2: Rotate to PRIMARY with PREVIOUS in CSV env var (with quotes/spaces)
    process.env.PII_ENCRYPTION_KEY = `  "${PRIMARY}"  `;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = ` ' "${PREVIOUS}" , ${UNRELATED} ' `;
    setDenoEnvFromProcess();

    const curWebHmac = blindHashPII("2348012345678");
    const curEdgeHmac = await computePhoneHashEdge("+2348012345678");
    const curWebCnsa2 = blindHashPIICnsa2("2348012345678");
    const legacySqlSha = unkeyedPhoneSha256("2348012345678");
    const otherPhoneHmac = blindHashPII("2348099998888");

    // New writes must use PRIMARY (not PREVIOUS)
    expect(curWebHmac).toBe(curEdgeHmac);
    expect(curWebHmac).not.toBe(prevWebHmac);

    const webCandidates = getPhoneBlindHashCandidates("+2348012345678");
    const edgeCandidates = await getPhoneBlindHashCandidatesEdge("+2348012345678");
    const webLocalCandidates = getPhoneBlindHashCandidates("08012345678");
    const edgeLocalCandidates = await getPhoneBlindHashCandidatesEdge("08012345678");

    // Exact set parity between Node and Edge
    expect(new Set(edgeCandidates)).toEqual(new Set(webCandidates));
    expect(new Set(edgeLocalCandidates)).toEqual(new Set(webLocalCandidates));

    // All historical & cross-platform formats must be caught
    for (const storedHash of [
      curWebHmac,
      curEdgeHmac,
      curWebCnsa2,
      prevWebHmac,
      prevWebCnsa2,
      prevEdgeHmac,
      legacySqlSha,
      legacySqlSha.toUpperCase(),
    ]) {
      expect(matchesBlindOrSqlPhoneHash("+2348012345678", storedHash)).toBe(true);
      expect(await matchesBlindOrSqlPhoneHashEdge("+2348012345678", storedHash)).toBe(true);
      expect(matchesCandidatePhoneHashEdge(edgeLocalCandidates, storedHash)).toBe(true);
    }

    // Different phone number must NOT match
    expect(matchesBlindOrSqlPhoneHash("+2348012345678", otherPhoneHmac)).toBe(false);
    expect(await matchesBlindOrSqlPhoneHashEdge("+2348012345678", otherPhoneHmac)).toBe(false);
    expect(matchesCandidatePhoneHashEdge(edgeCandidates, otherPhoneHmac)).toBe(false);
  });

  it("treats Web HMAC, Edge HMAC, CNSA 2.0, rotated HMAC, and legacy SHA-256 as the same phone in detectGenuinePhoneChange (no oscillation or false 24h hold)", async () => {
    process.env.PII_ENCRYPTION_KEY = PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    setDenoEnvFromProcess();
    const prevHmac = blindHashPII("2348012345678");

    process.env.PII_ENCRYPTION_KEY = PRIMARY;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = PREVIOUS;
    setDenoEnvFromProcess();

    const candidates = getPhoneBlindHashCandidates("+2348012345678");
    const samePhoneHashes = [
      blindHashPII("2348012345678"),
      await computePhoneHashEdge("+2348012345678"),
      blindHashPIICnsa2("2348012345678"),
      unkeyedPhoneSha256("2348012345678"),
      unkeyedPhoneSha256("2348012345678").toUpperCase(),
      prevHmac,
    ];

    for (const storedHash of samePhoneHashes) {
      expect(
        detectGenuinePhoneChange({
          rawIncomingPhone: "+2348012345678",
          newPhoneDigits: "2348012345678",
          newPhoneHashes: candidates,
          existingUser: {
            phone: "enc:v2:0011223344556677:001122334455:deadbeef:cafebabe",
            phone_hash: storedHash,
          },
          decryptPhoneFn: () => null, // simulate undecryptable ciphertext
        })
      ).toBe(false);
    }

    // Genuine phone change MUST still trigger 24h security hold
    expect(
      detectGenuinePhoneChange({
        rawIncomingPhone: "+2348099998888",
        newPhoneDigits: "2348099998888",
        newPhoneHashes: getPhoneBlindHashCandidates("+2348099998888"),
        existingUser: {
          phone: "enc:v2:0011223344556677:001122334455:deadbeef:cafebabe",
          phone_hash: blindHashPII("2348012345678"),
        },
        decryptPhoneFn: () => null,
      })
    ).toBe(true);

    // Lowercase placeholder must never trigger hold
    expect(
      detectGenuinePhoneChange({
        rawIncomingPhone: "+2348099998888",
        newPhoneDigits: "2348099998888",
        newPhoneHashes: getPhoneBlindHashCandidates("+2348099998888"),
        existingUser: {
          phone: "placeholder-temp",
          phone_hash: blindHashPII("2348012345678"),
        },
        decryptPhoneFn: () => null,
      })
    ).toBe(false);

    // Cross-platform write stability: Web write == Edge write (no oscillation)
    const webWrite = blindHashPII("+2348012345678".replace(/\D/g, ""));
    const edgeWrite = await computePhoneHashEdge("+2348012345678");
    expect(edgeWrite).toBe(webWrite);
  });

  it("POST /api/update checks full candidate set (Edge/CNSA2/rotated/legacy) and writes canonical HMAC-SHA-256 without false hold on legacy upgrade", async () => {
    process.env.PII_ENCRYPTION_KEY = PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    setDenoEnvFromProcess();
    const rotatedHash = blindHashPII("2348011112222");

    process.env.PII_ENCRYPTION_KEY = PRIMARY;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = PREVIOUS;
    setDenoEnvFromProcess();

    const expectedPhoneHash = blindHashPII("2348011112222");
    const expectedEmailHash = blindHashPII("up@paayh.com");
    const legacyPhoneHash = unkeyedPhoneSha256("2348011112222");

    const buildAndCallUpdate = async (opts: {
      existingUser: Record<string, any>;
      conflictRow: Record<string, any> | null;
      incomingPhone: string;
    }) => {
      vi.resetModules();
      const inCalls: Array<[string, string[]]> = [];
      let capturedUpdate: Record<string, any> | undefined;

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("up@paayh.com"),
        isAdminEmail: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
        invalidateCachedRecipient: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/utils/profileCooldown", () => ({
        getProfileEditCooldownState: vi.fn().mockReturnValue({ isLocked: false }),
      }));
      vi.doMock("@/lib/security/profileUrlValidator", () => ({
        validateProfileImageUrl: vi.fn().mockReturnValue({ valid: true, sanitized: undefined }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn().mockResolvedValue(null), set: vi.fn(), del: vi.fn() },
        isRedisReady: vi.fn().mockReturnValue(false),
      }));

      let maybeSingleCall = 0;
      const usersChain: any = {
        select: vi.fn(() => usersChain),
        eq: vi.fn(() => usersChain),
        neq: vi.fn(() => usersChain),
        in: vi.fn((col: string, vals: string[]) => {
          inCalls.push([col, vals]);
          return usersChain;
        }),
        limit: vi.fn(() => usersChain),
        maybeSingle: vi.fn(async () => {
          maybeSingleCall += 1;
          if (maybeSingleCall === 1) {
            return { data: opts.existingUser, error: null };
          }
          if (maybeSingleCall === 2) {
            return { data: opts.conflictRow, error: null };
          }
          return { data: null, error: null };
        }),
        update: vi.fn((payload: Record<string, any>) => {
          capturedUpdate = payload;
          return {
            eq: vi.fn().mockResolvedValue({ error: null }),
          };
        }),
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn().mockResolvedValue({ error: { message: "rpc unavailable" } }),
          from: vi.fn((table: string) => {
            if (table === "users") return usersChain;
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  maybeSingle: vi.fn().mockResolvedValue({ data: { id: "notif-1" }, error: null }),
                })),
              })),
            };
          }),
        },
      }));

      const { POST } = await import("../../app/api/update/route");
      const res = await POST(
        new NextRequest("https://paayh.com/api/update", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            firstName: "Jane",
            phone: opts.incomingPhone,
          }),
        })
      );
      return {
        res,
        inCalls,
        capturedUpdate: capturedUpdate as Record<string, any> | undefined,
      };
    };

    // 1. Conflict check includes rotated previous secret, CNSA 2.0, Edge HMAC, and legacy SHA-256
    const conflictRun = await buildAndCallUpdate({
      existingUser: { id: "u1", username: "upuser", has_updated_profile: true, country: "Nigeria" },
      conflictRow: { id: "other-user" },
      incomingPhone: "+2348011112222",
    });
    expect(conflictRun.res.status).toBe(400);
    const phoneHashCall = conflictRun.inCalls.find(([col]) => col === "phone_hash");
    expect(phoneHashCall).toBeTruthy();
    const queried = phoneHashCall![1];
    expect(queried).toContain(expectedPhoneHash);
    expect(queried).toContain(await computePhoneHashEdge("+2348011112222"));
    expect(queried).toContain(blindHashPIICnsa2("2348011112222"));
    expect(queried).toContain(legacyPhoneHash);
    expect(queried).toContain(rotatedHash);

    // 2. Same phone with legacy SHA-256 phone_hash & undecryptable ciphertext -> NO false 24h hold, upgrades phone_hash & email_hash
    const upgradeRun = await buildAndCallUpdate({
      existingUser: {
        id: "u1",
        username: "upuser",
        has_updated_profile: true,
        country: "Nigeria",
        phone: "enc:v2:0011223344556677:001122334455:deadbeef:cafebabe",
        phone_hash: legacyPhoneHash,
      },
      conflictRow: null,
      incomingPhone: "+2348011112222",
    });
    expect(upgradeRun.res.status).toBe(200);
    expect(upgradeRun.capturedUpdate?.phone_hash).toBe(expectedPhoneHash);
    expect(upgradeRun.capturedUpdate?.email_hash).toBe(expectedEmailHash);
    expect(upgradeRun.capturedUpdate?.security_hold_until).toBeUndefined();

    // 3. Different phone -> triggers 24h security hold and writes canonical HMAC-SHA-256
    const changeRun = await buildAndCallUpdate({
      existingUser: {
        id: "u1",
        username: "upuser",
        has_updated_profile: true,
        country: "Nigeria",
        phone: "enc:v2:0011223344556677:001122334455:deadbeef:cafebabe",
        phone_hash: legacyPhoneHash,
      },
      conflictRow: null,
      incomingPhone: "+2348099998888",
    });
    expect(changeRun.res.status).toBe(200);
    expect(changeRun.capturedUpdate?.phone_hash).toBe(blindHashPII("2348099998888"));
    expect(typeof changeRun.capturedUpdate?.security_hold_until).toBe("string");
  });

  it("Edge handleUpdateProfile catches Web HMAC & legacy SHA-256 conflicts, upgrades legacy phone_hash/email_hash without false 24h hold, and holds on genuine phone change", async () => {
    process.env.PII_ENCRYPTION_KEY = PRIMARY;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    setDenoEnvFromProcess();

    const edgeProfilePath = "../../supabase/functions/user-action/profileUpdate.ts";
    const { handleUpdateProfile } = await import(/* @vite-ignore */ edgeProfilePath);

    const expectedPhoneHash = blindHashPII("2348011112222");
    const expectedEmailHash = blindHashPII("edgeuser@paayh.com");
    const legacyPhoneHash = unkeyedPhoneSha256("2348011112222");
    const legacyEmailHash = unkeyedEmailSha256("edgeuser@paayh.com");

    const runEdgeUpdate = async (opts: {
      existingUser: Record<string, any>;
      conflictRows: Array<{ email: string }>;
      conflictError?: { code?: string; message: string } | null;
      phone: string;
    }) => {
      const inCalls: Array<[string, string[]]> = [];
      const neqCalls: Array<[string, string]> = [];
      let capturedUpdate: Record<string, any> | undefined;

      const usersChain: any = {
        select: vi.fn(() => usersChain),
        eq: vi.fn(() => usersChain),
        neq: vi.fn((col: string, val: string) => {
          neqCalls.push([col, val]);
          return usersChain;
        }),
        limit: vi.fn(() =>
          Promise.resolve({ data: opts.conflictRows, error: opts.conflictError ?? null })
        ),
        maybeSingle: vi.fn().mockResolvedValue({ data: opts.existingUser, error: null }),
        update: vi.fn((payload: Record<string, any>) => {
          capturedUpdate = payload;
          const updChain: any = {
            eq: vi.fn(() => updChain),
            select: vi.fn(() => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { ...opts.existingUser, ...payload },
                error: null,
              }),
            })),
          };
          return updChain;
        }),
      };
      // Support chained .in("phone_hash", ...).neq("email", ...).limit(5)
      usersChain.in = vi.fn((col: string, vals: string[]) => {
        inCalls.push([col, vals]);
        const inChain: any = {
          neq: vi.fn((nCol: string, nVal: string) => {
            neqCalls.push([nCol, nVal]);
            return inChain;
          }),
          limit: vi.fn().mockResolvedValue({
            data: opts.conflictError ? null : opts.conflictRows,
            error: opts.conflictError ?? null,
          }),
        };
        return inChain;
      });

      const fakeSupabase = {
        from: vi.fn((table: string) => {
          if (table === "users") return usersChain;
          return {
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
              })),
            })),
          };
        }),
      };

      const res = await handleUpdateProfile(fakeSupabase, "edgeuser@paayh.com", {
        phone: opts.phone,
        country: "Nigeria",
      });
      return { res, inCalls, neqCalls, capturedUpdate };
    };

    // 1. Edge uniqueness check catches Web-registered HMAC-SHA-256 phone hash and excludes caller email
    const conflictRun = await runEdgeUpdate({
      existingUser: {
        id: "u-edge-1",
        email: "edgeuser@paayh.com",
        country: "Nigeria",
        has_updated_profile: true,
        phone: "PLACEHOLDER",
        phone_hash: null,
        email_hash: legacyEmailHash,
        ad_account_status: "active",
      },
      conflictRows: [{ email: "web-owner@paayh.com" }],
      phone: "+2348011112222",
    });
    expect(conflictRun.res.status).toBe(409);
    const phoneInCall = conflictRun.inCalls.find(([c]) => c === "phone_hash");
    expect(phoneInCall).toBeTruthy();
    expect(conflictRun.neqCalls).toContainEqual(["email", "edgeuser@paayh.com"]);
    expect(phoneInCall![1]).toContain(expectedPhoneHash);
    expect(phoneInCall![1]).toContain(legacyPhoneHash);
    expect(phoneInCall![1]).toContain(blindHashPIICnsa2("2348011112222"));

    // 1b. Edge uniqueness check fails closed (500) on DB error
    const dbErrRun = await runEdgeUpdate({
      existingUser: {
        id: "u-edge-1",
        email: "edgeuser@paayh.com",
        country: "Nigeria",
        has_updated_profile: true,
        phone: "PLACEHOLDER",
        phone_hash: null,
        email_hash: legacyEmailHash,
        ad_account_status: "active",
      },
      conflictRows: [],
      conflictError: { code: "57014", message: "canceling statement due to statement timeout" },
      phone: "+2348011112222",
    });
    expect(dbErrRun.res.status).toBe(500);
    expect(dbErrRun.capturedUpdate).toBeUndefined();

    // 1c. Encrypted PLACEHOLDER phone with stale phone_hash must NOT trigger false 24h hold
    const encryptedPlaceholder = await encryptSensitiveFieldEdge("placeholder-temp");
    const placeholderUpgradeRun = await runEdgeUpdate({
      existingUser: {
        id: "u-edge-1",
        email: "edgeuser@paayh.com",
        country: "Nigeria",
        has_updated_profile: true,
        phone: encryptedPlaceholder,
        phone_hash: "stale-non-matching-hash",
        email_hash: legacyEmailHash,
        ad_account_status: "active",
      },
      conflictRows: [],
      phone: "+2348011112222",
    });
    expect(placeholderUpgradeRun.res.status).toBe(200);
    expect(placeholderUpgradeRun.capturedUpdate?.phone_hash).toBe(expectedPhoneHash);
    expect(placeholderUpgradeRun.capturedUpdate?.security_hold_until).toBeUndefined();

    // 2. Same phone with legacy SHA-256 phone_hash & email_hash -> NO false 24h hold, upgrades BOTH hashes to canonical HMAC-SHA-256
    const upgradeRun = await runEdgeUpdate({
      existingUser: {
        id: "u-edge-1",
        email: "edgeuser@paayh.com",
        country: "Nigeria",
        has_updated_profile: true,
        phone: "enc:v2:0011223344556677:001122334455:deadbeef:cafebabe",
        phone_hash: legacyPhoneHash,
        email_hash: legacyEmailHash,
        ad_account_status: "active",
      },
      conflictRows: [],
      phone: "+2348011112222",
    });
    expect(upgradeRun.res.status).toBe(200);
    expect(upgradeRun.capturedUpdate?.phone_hash).toBe(expectedPhoneHash);
    expect(upgradeRun.capturedUpdate?.email_hash).toBe(expectedEmailHash);
    expect(upgradeRun.capturedUpdate?.security_hold_until).toBeUndefined();

    // 3. Genuine phone change -> sets 24h security hold and writes canonical HMAC-SHA-256
    const changeRun = await runEdgeUpdate({
      existingUser: {
        id: "u-edge-1",
        email: "edgeuser@paayh.com",
        country: "Nigeria",
        has_updated_profile: true,
        phone: "enc:v2:0011223344556677:001122334455:deadbeef:cafebabe",
        phone_hash: legacyPhoneHash,
        email_hash: legacyEmailHash,
        ad_account_status: "active",
      },
      conflictRows: [],
      phone: "+2348099998888",
    });
    expect(changeRun.res.status).toBe(200);
    expect(changeRun.capturedUpdate?.phone_hash).toBe(blindHashPII("2348099998888"));
    expect(changeRun.capturedUpdate?.email_hash).toBe(expectedEmailHash);
    expect(typeof changeRun.capturedUpdate?.security_hold_until).toBe("string");
  });

  it("SQL migration preserves app-supplied email_hash and phone_hash and does NOT add UNIQUE indexes (P0-11)", () => {
    const migPath = path.join(
      process.cwd(),
      "supabase",
      "migrations",
      "20261226070000_preserve_app_hmac_in_pii_hash_trigger_p09.sql"
    );
    const sql = fs.readFileSync(migPath, "utf8");
    expect(sql).toMatch(/CREATE OR REPLACE FUNCTION public\.fn_enforce_user_pii_hashing\(\)/);
    expect(sql).toMatch(/NULLIF\(trim\(NEW\.email_hash\), ''\) IS NULL/);
    expect(sql).toMatch(/ELSIF TG_OP = 'UPDATE' THEN/);
    expect(sql).toMatch(/lower\(trim\(NEW\.email\)\) IS DISTINCT FROM lower\(trim\(COALESCE\(OLD\.email, ''\)\)\)/);
    expect(sql).toMatch(/NEW\.email_hash IS NOT DISTINCT FROM OLD\.email_hash/);
    expect(sql).toMatch(/NULLIF\(trim\(NEW\.phone_hash\), ''\) IS NULL/);
    expect(sql).toMatch(/NEW\.phone_hash IS NOT DISTINCT FROM OLD\.phone_hash/);
    expect(sql).toMatch(/v_new_phone_digits <> ''/);
    expect(sql).toMatch(/left\(trim\(COALESCE\(OLD\.phone, ''\)\), 7\) IN \('enc:v2:', 'enc:v1:'\)/);
    expect(sql).toMatch(/upper\(left\(trim\(NEW\.phone\), 11\)\) <> 'PLACEHOLDER'/);
    expect(sql).toMatch(/REVOKE ALL ON FUNCTION public\.fn_enforce_user_pii_hashing\(\) FROM PUBLIC, anon, authenticated;/);
    expect(sql).not.toMatch(/CREATE\s+UNIQUE\s+INDEX/i);
  });
});
