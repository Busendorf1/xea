import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import {
  encryptSensitiveField,
  decryptSensitiveField,
  getCandidateMasterSecrets,
} from "../security/piiCrypto";
import {
  normalizeReceiptTransaction,
  sanitizeStatementMetadata,
  sanitizeCachedStatementPayload,
} from "../payment/historyHelpers";
import { resolveReceiptData } from "../../components/Receipt/receiptFormatters";

function makeLegacyEncV1(plaintext: string): string {
  const secret = getCandidateMasterSecrets()[0];
  const key = crypto.createHash("sha256").update(`xea-aes256gcm:${secret}`).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

function loadEdgeModule(relPath: string, stubs: Record<string, unknown>) {
  const fullPath = path.join(process.cwd(), relPath);
  const source = fs.readFileSync(fullPath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      esModuleInterop: true,
    },
    reportDiagnostics: true,
  });
  const errors = (transpiled.diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error
  );
  if (errors.length > 0) {
    const msgs = errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("\n");
    throw new Error(`Strict transpile errors in ${relPath}:\n${msgs}`);
  }
  const mod = { exports: {} as Record<string, any> };
  const fakeRequire = (id: string) => {
    if (id in stubs) return stubs[id];
    throw new Error(`Unexpected require('${id}') while loading ${relPath}`);
  };
  const fn = new Function("exports", "require", "module", transpiled.outputText);
  fn(mod.exports, fakeRequire, mod);
  return mod.exports;
}

const PLAINTEXT_NUBAN = "0123456789";
const EXPECTED_LAST4 = "6789";
const EXPECTED_MASKED = "******6789";
const BAD_ENC_V2 =
  "enc:v2:00112233445566778899aabbccddeeff:00112233445566778899aabb:00112233445566778899aabbccddeeff:deadbeef1234567890";
const BAD_ENC_V1 = "enc:v1:00112233445566778899aabb:00112233445566778899aabbccddeeff:deadbeef1234567890";

describe("P0-7: Web & Edge statement bank field masking & stripping", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("masks plaintext NUBAN across all aliases and strips raw/sensitive keys", () => {
    const aliases = [
      "accountNumber",
      "account_number",
      "destinationAccount",
      "destination_account",
      "bank_account",
      "bankAccount",
      "bank_account_number",
      "nuban",
      "account_no",
      "accountNo",
    ];

    for (const key of aliases) {
      const normalized = normalizeReceiptTransaction({
        id: `tx-${key}`,
        type: "withdrawal",
        amount: 5000,
        status: "success",
        description: `Withdrawal to GTBank (${PLAINTEXT_NUBAN})`,
        created_at: "2026-12-26T00:00:00.000Z",
        metadata: {
          bankName: "GTBank",
          accountName: "Ada Obi",
          [key]: PLAINTEXT_NUBAN,
          account_number_enc: BAD_ENC_V2,
          accountNumberEnc: BAD_ENC_V1,
          account_hash: "sha256:secret-hash",
          accountHash: "sha256:secret-hash-2",
          bvn: "22233344455",
          bvn_hash: "bvn-hash-secret",
          nin: "11122233344",
          nin_hash: "nin-hash-secret",
        },
      });

      const serialized = JSON.stringify(normalized);
      expect(serialized, `raw NUBAN leaked for ${key}`).not.toContain(PLAINTEXT_NUBAN);
      expect(serialized, `enc leaked for ${key}`).not.toMatch(/enc:v[12]:/i);
      expect(serialized, `account_hash leaked for ${key}`).not.toContain("secret-hash");
      expect(serialized, `bvn leaked for ${key}`).not.toContain("22233344455");
      expect(serialized, `nin leaked for ${key}`).not.toContain("11122233344");
      expect(serialized, `bvn_hash leaked for ${key}`).not.toContain("bvn-hash-secret");
      expect(serialized, `nin_hash leaked for ${key}`).not.toContain("nin-hash-secret");

      expect(normalized.metadata[key]).toBeUndefined();
      expect(normalized.metadata.account_number_enc).toBeUndefined();
      expect(normalized.metadata.accountNumberEnc).toBeUndefined();
      expect(normalized.metadata.account_hash).toBeUndefined();
      expect(normalized.metadata.bvn).toBeUndefined();
      expect(normalized.metadata.nin).toBeUndefined();
      expect(normalized.metadata.account_last4).toBe(EXPECTED_LAST4);
      expect(normalized.metadata.account_number_masked).toBe(EXPECTED_MASKED);
      expect(normalized.metadata.bankName).toBe("GTBank");
      expect(normalized.metadata.accountName).toBe("Ada Obi");
      expect(normalized.description).toBe("Withdrawal to GTBank (******6789)");
    }
  });

  it("decrypts enc:v2: and enc:v1: only to extract last 4 digits and never exposes ciphertext", () => {
    const encV2 = encryptSensitiveField(PLAINTEXT_NUBAN)!;
    const encV1 = makeLegacyEncV1(PLAINTEXT_NUBAN);
    expect(encV2.startsWith("enc:v2:")).toBe(true);
    expect(encV1.startsWith("enc:v1:")).toBe(true);

    for (const [label, cipher] of [
      ["enc:v2", encV2],
      ["enc:v1", encV1],
    ] as const) {
      const row = normalizeReceiptTransaction({
        id: `wd-${label}`,
        type: "withdrawal",
        amount: 10000,
        status: "paid",
        created_at: "2026-12-26T00:00:00.000Z",
        metadata: {
          bankName: "Zenith Bank",
          account_number_enc: cipher,
        },
      });
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain(PLAINTEXT_NUBAN);
      expect(serialized).not.toContain(cipher);
      expect(serialized).not.toMatch(/enc:v[12]:/i);
      expect(row.metadata.account_number_enc).toBeUndefined();
      expect(row.metadata.account_last4).toBe(EXPECTED_LAST4);
      expect(row.metadata.account_number_masked).toBe(EXPECTED_MASKED);
    }
  });

  it("returns **** and empty account_last4 for undecryptable ciphertext and short account numbers", () => {
    const undecryptable = normalizeReceiptTransaction({
      id: "wd-bad-enc",
      type: "withdrawal",
      amount: 5000,
      status: "processing",
      description: `Withdrawal to Bank (${BAD_ENC_V2})`,
      created_at: "2026-12-26T00:00:00.000Z",
      metadata: {
        accountNumber: BAD_ENC_V2,
        account_number_enc: BAD_ENC_V1,
      },
    });
    expect(JSON.stringify(undecryptable)).not.toMatch(/enc:v[12]:/i);
    expect(undecryptable.metadata.account_last4).toBe("");
    expect(undecryptable.metadata.account_number_masked).toBe("****");
    expect(undecryptable.description).toBe("Withdrawal to Bank (****)");

    for (const shortVal of ["1", "12", "123", "1234"]) {
      const shortRow = normalizeReceiptTransaction({
        id: `wd-short-${shortVal}`,
        type: "withdrawal",
        amount: 5000,
        status: "pending",
        created_at: "2026-12-26T00:00:00.000Z",
        metadata: { accountNumber: shortVal },
      });
      expect(shortRow.metadata.account_last4, `short=${shortVal}`).toBe("");
      expect(shortRow.metadata.account_number_masked, `short=${shortVal}`).toBe("****");
    }

    // Undecryptable ciphertext WITH valid explicit account_last4 falls back cleanly to last 4
    const withFallbackLast4 = normalizeReceiptTransaction({
      id: "wd-fallback-last4",
      type: "withdrawal",
      amount: 5000,
      status: "success",
      created_at: "2026-12-26T00:00:00.000Z",
      metadata: { accountNumber: BAD_ENC_V2, account_last4: "4321" },
    });
    expect(withFallbackLast4.metadata.account_last4).toBe("4321");
    expect(withFallbackLast4.metadata.account_number_masked).toBe("******4321");

    // Partial mask with prefix+suffix must not synthesize bogus digits across mask chars
    const partialMasked = sanitizeStatementMetadata({ accountNumber: "012****789" });
    expect(partialMasked.last4).toBe("");
    expect(partialMasked.masked).toBe("****");

    // Standard pre-masked keeps last 4
    const preMasked = sanitizeStatementMetadata({ accountNumber: "••••6789" });
    expect(preMasked.last4).toBe("6789");
    expect(preMasked.masked).toBe("******6789");
  });

  it("handles JSON-string metadata, malformed strings, non-withdrawal rows, nested objects, and top-level bank fields", () => {
    const encV2 = encryptSensitiveField(PLAINTEXT_NUBAN)!;

    // 1. JSON-string metadata on a NON-withdrawal row
    const nonWdJson = normalizeReceiptTransaction({
      id: "pay-json-1",
      type: "refund",
      amount: 2500,
      status: "success",
      description: "Ref: TXN_1700000000 refund",
      created_at: "2026-12-26T00:00:00.000Z",
      metadata: JSON.stringify({
        provider: "kora",
        account_number_enc: encV2,
        account_hash: "hash-xyz",
        bvn: "22233344455",
        nin: "99988877766",
        recipient_username: "@alice",
        recipient_email: "alice@example.com",
        kora_data: {
          fee: 10,
          bank_account: { bank: "058", account: PLAINTEXT_NUBAN },
          bvn: "22233344455",
        },
      }),
    });

    const s1 = JSON.stringify(nonWdJson);
    expect(s1).not.toContain(PLAINTEXT_NUBAN);
    expect(s1).not.toContain("hash-xyz");
    expect(s1).not.toContain("22233344455");
    expect(s1).not.toContain("99988877766");
    expect(s1).not.toMatch(/enc:v[12]:/i);
    expect(nonWdJson.metadata.account_last4).toBe(EXPECTED_LAST4);
    expect(nonWdJson.metadata.account_number_masked).toBe(EXPECTED_MASKED);
    expect(nonWdJson.metadata.kora_data.bank_account.account).toBe(EXPECTED_MASKED);
    expect(nonWdJson.metadata.kora_data.bank_account.bank).toBe("058");
    expect(nonWdJson.metadata.kora_data.bvn).toBeUndefined();
    expect(nonWdJson.metadata.recipient_username).toBe("@alice");
    expect(nonWdJson.metadata.recipient_email).toBeUndefined();
    expect(nonWdJson.description).toBe("Ref: TXN_1700000000 refund");

    // 2. Malformed non-JSON string metadata containing raw NUBAN leaks nothing
    const malformedMeta = normalizeReceiptTransaction({
      id: "pay-bad-json",
      type: "funding",
      amount: 1000,
      status: "success",
      created_at: "2026-12-26T00:00:00.000Z",
      metadata: `not-json ${PLAINTEXT_NUBAN} ${BAD_ENC_V2}`,
    });
    expect(JSON.stringify(malformedMeta)).not.toContain(PLAINTEXT_NUBAN);
    expect(JSON.stringify(malformedMeta)).not.toMatch(/enc:v[12]:/i);
    expect(malformedMeta.metadata).toEqual({});

    // 3. Normal P2P row without bank fields stays clean (no spurious account_last4/masked)
    const normalP2p = normalizeReceiptTransaction({
      id: "pay-p2p",
      type: "transfer_sent",
      amount: 1500,
      status: "success",
      description: "Sent money to @bob",
      created_at: "2026-12-26T00:00:00.000Z",
      metadata: {
        recipient_username: "@bob",
        recipient_email: "bob@example.com",
      },
    });
    expect(normalP2p.metadata.recipient_username).toBe("@bob");
    expect(normalP2p.metadata.recipient_email).toBeUndefined();
    expect("account_last4" in normalP2p.metadata).toBe(false);
    expect("account_number_masked" in normalP2p.metadata).toBe(false);

    // 4. Top-level sensitive columns and corrupted account_last4 / account_number_masked
    const topLevelRow = normalizeReceiptTransaction({
      id: "wd-top",
      type: "withdrawal",
      amount: 5000,
      status: "paid",
      account_number: PLAINTEXT_NUBAN,
      accountNumber: PLAINTEXT_NUBAN,
      account_number_enc: BAD_ENC_V2,
      account_hash: "top-hash",
      bvn: "22233344455",
      nin: "99988877766",
      created_at: "2026-12-26T00:00:00.000Z",
      metadata: {
        account_last4: PLAINTEXT_NUBAN,
        account_number_masked: PLAINTEXT_NUBAN,
      },
    });
    const s4 = JSON.stringify(topLevelRow);
    expect(s4).not.toContain(PLAINTEXT_NUBAN);
    expect(s4).not.toContain("top-hash");
    expect(s4).not.toContain("22233344455");
    expect(s4).not.toContain("99988877766");
    expect(s4).not.toMatch(/enc:v[12]:/i);
    expect(topLevelRow.account_number).toBe(EXPECTED_MASKED);
    expect(topLevelRow.accountNumber).toBeUndefined();
    expect(topLevelRow.account_number_enc).toBeUndefined();
    expect(topLevelRow.account_hash).toBeUndefined();
    expect(topLevelRow.bvn).toBeUndefined();
    expect(topLevelRow.nin).toBeUndefined();
    expect(topLevelRow.account_last4).toBe(EXPECTED_LAST4);
    expect(topLevelRow.metadata.account_last4).toBe(EXPECTED_LAST4);
    expect(topLevelRow.metadata.account_number_masked).toBe(EXPECTED_MASKED);
  });

  it("receiptFormatters renders masked last-4 destinationAccount from sanitized API output", () => {
    const sanitized = normalizeReceiptTransaction({
      id: "wd-rcpt",
      reference: "WD_123",
      type: "withdrawal",
      amount: 10000,
      status: "success",
      description: `Withdrawal to GTBank (${PLAINTEXT_NUBAN})`,
      created_at: "2026-12-26T00:00:00.000Z",
      metadata: {
        bankName: "GTBank",
        accountName: "Ada Obi",
        accountNumber: encryptSensitiveField(PLAINTEXT_NUBAN),
        account_hash: "secret-hash",
        bvn: "22233344455",
      },
    });
    const resolved = resolveReceiptData(sanitized as any, "ada@example.com", "Ada");
    expect(resolved.destinationBank).toBe("GTBank");
    expect(resolved.destinationAccount).toBe("••••6789");
    expect(resolved.destinationName).toBe("Ada Obi");
  });

  it("GET /api/payments/history stores only masked metadata in Redis and sanitizes stale pre-deploy cache entries", async () => {
    const encV2 = encryptSensitiveField(PLAINTEXT_NUBAN)!;
    const redisStore = new Map<string, string>();
    const setSpy = vi.fn(async (key: string, value: string) => {
      redisStore.set(key, value);
      return "OK";
    });
    const getSpy = vi.fn(async (key: string) => redisStore.get(key) ?? null);

    const dbRows = [
      {
        id: "wd-1",
        reference: "WD_REF_1",
        amount: 20000,
        status: "paid",
        type: "withdrawal",
        description: `Withdrawal to GTBank (${PLAINTEXT_NUBAN})`,
        metadata: {
          bankName: "GTBank",
          accountNumber: encV2,
          account_hash: "secret-hash-1",
          bvn: "22233344455",
          nin: "11122233344",
        },
        created_at: "2026-12-26T01:00:00.000Z",
      },
      {
        id: "pay-1",
        reference: "PAY_REF_1",
        amount: 5000,
        status: "success",
        type: "refund",
        description: "Refund",
        metadata: JSON.stringify({
          account_number: PLAINTEXT_NUBAN,
          account_number_enc: BAD_ENC_V1,
          account_hash: "secret-hash-2",
          bvn: "22233344455",
        }),
        created_at: "2026-12-26T00:00:00.000Z",
      },
    ];

    const chain: any = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      not: vi.fn(() => chain),
      or: vi.fn(() => chain),
      order: vi.fn(() => chain),
      limit: vi.fn(async () => ({ data: dbRows, error: null })),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn(async () => "11111111-2222-4333-8444-555555555555"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, response: null })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => chain) },
      supabaseReadOnly: { from: vi.fn(() => chain) },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: getSpy,
        set: setSpy,
        del: vi.fn(async () => 1),
        incr: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
    }));

    const { GET } = await import("../../app/api/payments/history/route");

    // 1. Cache MISS path: both response and Redis cached payload must be sanitized
    const resMiss = await GET(new NextRequest("https://paayh.com/api/payments/history?type=all"));
    expect(resMiss.status).toBe(200);
    expect(resMiss.headers.get("X-Cache")).toBe("MISS");
    const missText = await resMiss.text();
    expect(missText).not.toContain(PLAINTEXT_NUBAN);
    expect(missText).not.toMatch(/enc:v[12]:/i);
    expect(missText).not.toContain("secret-hash-1");
    expect(missText).not.toContain("secret-hash-2");
    expect(missText).not.toContain("22233344455");
    expect(missText).not.toContain("11122233344");

    expect(setSpy).toHaveBeenCalledTimes(1);
    const [cacheKey, cachedJson] = setSpy.mock.calls[0];
    expect(cachedJson).not.toContain(PLAINTEXT_NUBAN);
    expect(cachedJson).not.toMatch(/enc:v[12]:/i);
    expect(cachedJson).not.toContain("secret-hash-1");
    expect(cachedJson).not.toContain("secret-hash-2");
    expect(cachedJson).not.toContain("22233344455");
    expect(cachedJson).not.toContain("11122233344");

    // 2. Stale pre-deploy unmasked Redis cache HIT path must also be sanitized before returning
    redisStore.set(
      cacheKey,
      JSON.stringify({
        payments: [dbRows[1]],
        withdrawals: [dbRows[0]],
        all: dbRows,
        nextCursor: null,
        hasMore: false,
        limit: 250,
      })
    );
    const resHit = await GET(new NextRequest("https://paayh.com/api/payments/history?type=all"));
    expect(resHit.status).toBe(200);
    expect(resHit.headers.get("X-Cache")).toBe("HIT");
    const hitText = await resHit.text();
    expect(hitText).not.toContain(PLAINTEXT_NUBAN);
    expect(hitText).not.toMatch(/enc:v[12]:/i);
    expect(hitText).not.toContain("secret-hash-1");
    expect(hitText).not.toContain("secret-hash-2");
    expect(hitText).not.toContain("22233344455");
    expect(hitText).not.toContain("11122233344");
  });

  it("GET /api/withdrawals/history stores only masked metadata in Redis and sanitizes stale pre-deploy cache entries", async () => {
    const encV2 = encryptSensitiveField(PLAINTEXT_NUBAN)!;
    const redisStore = new Map<string, string>();
    const setSpy = vi.fn(async (key: string, value: string) => {
      redisStore.set(key, value);
      return "OK";
    });
    const getSpy = vi.fn(async (key: string) => redisStore.get(key) ?? null);

    const dbRows = [
      {
        id: "wd-1",
        reference: "WD_REF_1",
        amount: 20000,
        status: "paid",
        type: "withdrawal",
        description: `Withdrawal to GTBank (${PLAINTEXT_NUBAN})`,
        metadata: {
          bankName: "GTBank",
          accountNumber: encV2,
          destinationAccount: PLAINTEXT_NUBAN,
          account_hash: "secret-hash-wd",
          bvn: "22233344455",
          nin: "11122233344",
        },
        created_at: "2026-12-26T01:00:00.000Z",
      },
    ];

    const chain: any = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      order: vi.fn(() => chain),
      limit: vi.fn(async () => ({ data: dbRows, error: null })),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn(async () => "11111111-2222-4333-8444-555555555555"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true, response: null })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => chain) },
      supabaseReadOnly: { from: vi.fn(() => chain) },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: getSpy,
        set: setSpy,
        del: vi.fn(async () => 1),
        incr: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
    }));

    const { GET } = await import("../../app/api/withdrawals/history/route");

    const resMiss = await GET(new NextRequest("https://paayh.com/api/withdrawals/history"));
    expect(resMiss.status).toBe(200);
    const missText = await resMiss.text();
    expect(missText).not.toContain(PLAINTEXT_NUBAN);
    expect(missText).not.toMatch(/enc:v[12]:/i);
    expect(missText).not.toContain("secret-hash-wd");
    expect(missText).not.toContain("22233344455");
    expect(missText).not.toContain("11122233344");

    const [cacheKey, cachedJson] = setSpy.mock.calls[0];
    expect(cachedJson).not.toContain(PLAINTEXT_NUBAN);
    expect(cachedJson).not.toMatch(/enc:v[12]:/i);
    expect(cachedJson).not.toContain("secret-hash-wd");

    // Stale pre-deploy cache HIT
    redisStore.set(cacheKey, JSON.stringify(dbRows));
    const resHit = await GET(new NextRequest("https://paayh.com/api/withdrawals/history"));
    expect(resHit.status).toBe(200);
    const hitText = await resHit.text();
    expect(hitText).not.toContain(PLAINTEXT_NUBAN);
    expect(hitText).not.toMatch(/enc:v[12]:/i);
    expect(hitText).not.toContain("secret-hash-wd");
    expect(hitText).not.toContain("22233344455");
    expect(hitText).not.toContain("11122233344");
  });

  it("Edge handleGetStatement passes strict TS and achieves masking/stripping parity across payments, withdrawals, and legacy withdrawals", async () => {
    const encV2 = encryptSensitiveField(PLAINTEXT_NUBAN)!;
    const encV1 = makeLegacyEncV1(PLAINTEXT_NUBAN);

    const mod = loadEdgeModule("supabase/functions/user-action/notificationsStatement.ts", {
      "../_shared/cors.ts": {
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
      },
      "../_shared/crypto.ts": {
        decryptSensitiveFieldEdge: async (v: string) => decryptSensitiveField(v),
      },
      "../_shared/userIdResolver.ts": {
        resolveUserIdByEmailEdge: async () => "11111111-2222-4333-8444-555555555555",
        primeUserIdCacheEdge: () => {},
      },
    });

    const paymentsRows = [
      {
        id: "p-non-wd",
        reference: "REF_NON_WD",
        amount: 3000,
        status: "success",
        type: "refund",
        description: `Refund for bank ${PLAINTEXT_NUBAN}`,
        created_at: "2026-12-26T03:00:00.000Z",
        metadata: JSON.stringify({
          account_number_enc: encV2,
          account_hash: "edge-hash-1",
          bvn: "22233344455",
          nin: "11122233344",
          kora_data: {
            bank_account: { bank: "058", account: PLAINTEXT_NUBAN },
            bvn: "22233344455",
          },
          recipient_username: "@carol",
        }),
      },
      {
        id: "p-wd-enc-v1",
        reference: "REF_WD_V1",
        amount: 10000,
        status: "paid",
        type: "withdrawal",
        description: `Withdrawal to GTBank (${PLAINTEXT_NUBAN})`,
        created_at: "2026-12-26T02:00:00.000Z",
        metadata: {
          bankName: "GTBank",
          accountNumber: encV1,
          account_hash: "edge-hash-2",
          bvn: "22233344455",
        },
      },
      {
        id: "p-wd-bad-enc",
        reference: "REF_WD_BAD",
        amount: 5000,
        status: "pending",
        type: "withdrawal",
        description: `Withdrawal to Bank (${BAD_ENC_V2})`,
        created_at: "2026-12-26T01:00:00.000Z",
        metadata: {
          bank_name: "Access Bank",
          accountNumberEnc: BAD_ENC_V2,
          nuban: "123",
        },
      },
    ];

    const withdrawalRows = [
      {
        id: "leg-wd-1",
        reference: "REF_LEG_1",
        amount: 7000,
        fee: 50,
        bank_name: "UBA",
        account_number: encV2,
        account_name: "Ada Obi",
        status: "paid",
        created_at: "2026-12-25T23:00:00.000Z",
      },
      {
        id: "leg-wd-bad",
        reference: "REF_LEG_BAD",
        amount: 4000,
        fee: 50,
        bank_name: "Fidelity",
        account_number: BAD_ENC_V1,
        account_name: "Ada Obi",
        status: "pending",
        created_at: "2026-12-25T22:00:00.000Z",
      },
    ];

    const mockSupabase = {
      from: (table: string) => {
        const b: any = {
          select: () => b,
          eq: () => b,
          order: () => b,
          limit: async () => ({
            data: table === "payments" ? paymentsRows : withdrawalRows,
            error: null,
          }),
        };
        return b;
      },
    };

    const res = await mod.handleGetStatement(mockSupabase, "user@paayh.com");
    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain(PLAINTEXT_NUBAN);
    expect(rawText).not.toMatch(/enc:v[12]:/i);
    expect(rawText).not.toContain("edge-hash-1");
    expect(rawText).not.toContain("edge-hash-2");
    expect(rawText).not.toContain("22233344455");
    expect(rawText).not.toContain("11122233344");

    const json = JSON.parse(rawText);
    const nonWd = json.payments.find((r: any) => r.id === "p-non-wd");
    expect(nonWd.metadata.account_last4).toBe(EXPECTED_LAST4);
    expect(nonWd.metadata.account_number_masked).toBe(EXPECTED_MASKED);
    expect(nonWd.metadata.account_number_enc).toBeUndefined();
    expect(nonWd.metadata.account_hash).toBeUndefined();
    expect(nonWd.metadata.bvn).toBeUndefined();
    expect(nonWd.metadata.nin).toBeUndefined();
    expect(nonWd.metadata.kora_data.bank_account.account).toBe(EXPECTED_MASKED);
    expect(nonWd.metadata.kora_data.bvn).toBeUndefined();
    expect(nonWd.metadata.recipient_username).toBe("@carol");
    expect(nonWd.description).toBe("Refund for bank ******6789");

    const wdV1 = json.withdrawals.find((r: any) => r.id === "p-wd-enc-v1");
    const webWdV1 = normalizeReceiptTransaction(paymentsRows[1] as any);
    expect(wdV1.account_number).toBe(EXPECTED_MASKED);
    expect(wdV1.account_last4).toBe(EXPECTED_LAST4);
    expect(wdV1.metadata.account_last4).toBe(webWdV1.metadata.account_last4);
    expect(wdV1.metadata.account_number_masked).toBe(webWdV1.metadata.account_number_masked);

    const wdBad = json.withdrawals.find((r: any) => r.id === "p-wd-bad-enc");
    const webWdBad = normalizeReceiptTransaction(paymentsRows[2] as any);
    expect(wdBad.account_number).toBe("****");
    expect(wdBad.account_last4).toBe("");
    expect(wdBad.metadata.account_last4).toBe(webWdBad.metadata.account_last4);
    expect(wdBad.metadata.account_number_masked).toBe(webWdBad.metadata.account_number_masked);
    expect(wdBad.description).toBe("Withdrawal to Bank (****)");

    const legOk = json.withdrawals.find((r: any) => r.id === "leg-wd-1");
    expect(legOk.account_number).toBe(EXPECTED_MASKED);
    expect(legOk.account_last4).toBe(EXPECTED_LAST4);

    const legBad = json.withdrawals.find((r: any) => r.id === "leg-wd-bad");
    expect(legBad.account_number).toBe("****");
    expect(legBad.account_last4).toBe("");
    expect(legBad.description).toBe("Withdrawal to Fidelity (****)");
  });

  it("sanitizeCachedStatementPayload handles arrays and object envelopes", () => {
    const dirtyRow = {
      id: "w-dirty",
      type: "withdrawal",
      amount: 1000,
      metadata: { accountNumber: PLAINTEXT_NUBAN, bvn: "22233344455" },
    };
    const arrOut = sanitizeCachedStatementPayload([dirtyRow]);
    expect(JSON.stringify(arrOut)).not.toContain(PLAINTEXT_NUBAN);
    expect(JSON.stringify(arrOut)).not.toContain("22233344455");

    const envOut = sanitizeCachedStatementPayload({
      items: [dirtyRow],
      payments: [],
      withdrawals: [dirtyRow],
      all: [dirtyRow],
    });
    expect(JSON.stringify(envOut)).not.toContain(PLAINTEXT_NUBAN);
    expect(JSON.stringify(envOut)).not.toContain("22233344455");
  });

  it("scrubs enc:v* ciphertext in arbitrary non-account fields, parses nested JSON strings, handles extended aliases, DAGs, BVN/NIN & formatted NUBAN in description (Web + Edge parity)", async () => {
    const encV2 = encryptSensitiveField(PLAINTEXT_NUBAN)!;
    const sharedBank = { bank: "058", account: PLAINTEXT_NUBAN };
    const attackMetadata: Record<string, any> = {
      phone: encV2,
      recipient_phone: BAD_ENC_V1,
      note: `internal ref ${BAD_ENC_V2}`,
      // Nested JSON string inside metadata
      kora_data: JSON.stringify({
        fee: 10,
        bank_account: { bank: "058", account: PLAINTEXT_NUBAN },
        bvn: "22233344455",
        account_number_enc: encV2,
      }),
      // Extended account & sensitive key aliases
      acct_no: PLAINTEXT_NUBAN,
      acct_number: PLAINTEXT_NUBAN,
      account_num: PLAINTEXT_NUBAN,
      account_number_raw: PLAINTEXT_NUBAN,
      beneficiary_account: PLAINTEXT_NUBAN,
      beneficiary_account_number: PLAINTEXT_NUBAN,
      recipient_account: PLAINTEXT_NUBAN,
      recipient_account_number: PLAINTEXT_NUBAN,
      payout_account: PLAINTEXT_NUBAN,
      payout_account_number: PLAINTEXT_NUBAN,
      bank_account_no: PLAINTEXT_NUBAN,
      settlement_account: PLAINTEXT_NUBAN,
      virtual_account: PLAINTEXT_NUBAN,
      account_masked: PLAINTEXT_NUBAN,
      masked_account: PLAINTEXT_NUBAN,
      bvn_number: "22233344455",
      nin_number: "11122233344",
      user_bvn: "22233344455",
      user_nin: "11122233344",
      account_number_encrypted: encV2,
      encrypted_account_number: encV2,
      account_no_enc: encV2,
      destination_account_enc: encV2,
      destination_account_hash: "dest-hash-secret",
      beneficiary_account_enc: encV2,
      beneficiary_account_hash: "ben-hash-secret",
      recipient_account_enc: encV2,
      recipient_account_hash: "rec-hash-secret",
      account_hash_v2: "hash-v2-secret",
      // Nested bank object aliases
      bank_account: sharedBank,
      destination: sharedBank,
      bank_details: { account: PLAINTEXT_NUBAN, number: PLAINTEXT_NUBAN },
      bank: { account: PLAINTEXT_NUBAN },
      recipient_bank: { account: PLAINTEXT_NUBAN },
      payout_details: { account: PLAINTEXT_NUBAN },
      // Benign fields containing "nin" substring MUST NOT be stripped
      remaining: 42,
      earnings: 1200,
      opinion: "ok",
      timing: "fast",
      opening_balance: 500,
      winning: true,
    };

    const rows = [
      {
        id: "atk-1",
        reference: "ATK_1",
        type: "funding",
        amount: 5000,
        status: "success",
        description: "Verified BVN 22233344455 and NIN: 11122233344",
        created_at: "2026-12-26T04:00:00.000Z",
        metadata: attackMetadata,
      },
      {
        id: "atk-2",
        reference: "ATK_2",
        type: "withdrawal",
        amount: 5000,
        status: "paid",
        description: "Withdrawal to GTBank 0123-456-789 and 0123 456 789",
        created_at: "2026-12-26T03:00:00.000Z",
        metadata: {
          bankName: "GTBank",
          accountNumber: PLAINTEXT_NUBAN,
          account_name: `Holder ${BAD_ENC_V2}`,
        },
      },
      {
        id: "atk-3",
        reference: "ATK_3",
        type: "WITHDRAWAL",
        amount: 5000,
        status: "paid",
        description: `Payout ${PLAINTEXT_NUBAN}`,
        created_at: "2026-12-26T02:00:00.000Z",
        metadata: {
          accountNumber: PLAINTEXT_NUBAN,
        },
      },
    ];

    const assertNoLeaks = (label: string, obj: unknown) => {
      const s = JSON.stringify(obj);
      expect(s, `${label}: raw NUBAN`).not.toContain(PLAINTEXT_NUBAN);
      expect(s, `${label}: hyphen NUBAN`).not.toContain("0123-456-789");
      expect(s, `${label}: spaced NUBAN`).not.toContain("0123 456 789");
      expect(s, `${label}: enc ciphertext`).not.toMatch(/enc:v[12]:/i);
      expect(s, `${label}: BVN`).not.toContain("22233344455");
      expect(s, `${label}: NIN`).not.toContain("11122233344");
      expect(s, `${label}: dest hash`).not.toContain("dest-hash-secret");
      expect(s, `${label}: ben hash`).not.toContain("ben-hash-secret");
      expect(s, `${label}: rec hash`).not.toContain("rec-hash-secret");
      expect(s, `${label}: hash v2`).not.toContain("hash-v2-secret");
    };

    // Web assertions
    const webOut1 = normalizeReceiptTransaction(rows[0] as any);
    assertNoLeaks("web atk-1", webOut1);
    expect(webOut1.metadata.bank_account.account).toBe(EXPECTED_MASKED);
    expect(webOut1.metadata.destination.account).toBe(EXPECTED_MASKED);
    expect(webOut1.metadata.bank_details.account).toBe(EXPECTED_MASKED);
    expect(webOut1.metadata.bank_details.number).toBe(EXPECTED_MASKED);
    expect(webOut1.metadata.remaining).toBe(42);
    expect(webOut1.metadata.earnings).toBe(1200);
    expect(webOut1.metadata.opinion).toBe("ok");
    expect(webOut1.metadata.timing).toBe("fast");
    expect(webOut1.metadata.opening_balance).toBe(500);
    expect(webOut1.metadata.winning).toBe(true);
    expect(webOut1.metadata.phone).toBe("****");
    expect(webOut1.metadata.recipient_phone).toBe("****");

    const webOut2 = normalizeReceiptTransaction(rows[1] as any);
    assertNoLeaks("web atk-2", webOut2);
    expect(webOut2.description).toContain(EXPECTED_MASKED);

    const webOut3 = normalizeReceiptTransaction(rows[2] as any);
    assertNoLeaks("web atk-3", webOut3);
    expect(webOut3.metadata.account_last4).toBe(EXPECTED_LAST4);
    expect(webOut3.metadata.account_number_masked).toBe(EXPECTED_MASKED);
    expect(webOut3.description).toBe(`Payout ${EXPECTED_MASKED}`);

    // Genuine circular metadata must not throw
    const cyclicMeta: Record<string, any> = { bankName: "GTBank", accountNumber: PLAINTEXT_NUBAN };
    cyclicMeta.self = cyclicMeta;
    const cyclicOut = normalizeReceiptTransaction({
      id: "atk-cyclic",
      type: "withdrawal",
      amount: 1000,
      status: "paid",
      created_at: "2026-12-26T01:00:00.000Z",
      metadata: cyclicMeta,
    });
    assertNoLeaks("web cyclic", cyclicOut);
    expect(cyclicOut.metadata.account_last4).toBe(EXPECTED_LAST4);

    // Edge parity assertions
    const mod = loadEdgeModule("supabase/functions/user-action/notificationsStatement.ts", {
      "../_shared/cors.ts": {
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
      },
      "../_shared/crypto.ts": {
        decryptSensitiveFieldEdge: async (v: string) => decryptSensitiveField(v),
      },
      "../_shared/userIdResolver.ts": {
        resolveUserIdByEmailEdge: async () => "11111111-2222-4333-8444-555555555555",
        primeUserIdCacheEdge: () => {},
      },
    });
    const mockSupabase = {
      from: (table: string) => {
        const b: any = {
          select: () => b,
          eq: () => b,
          order: () => b,
          limit: async () => ({
            data: table === "payments" ? rows : [],
            error: null,
          }),
        };
        return b;
      },
    };
    const res = await mod.handleGetStatement(mockSupabase, "user@paayh.com");
    const json = await res.json();
    assertNoLeaks("edge all", json);
    const edge1 = json.payments.find((r: any) => r.id === "atk-1");
    expect(edge1.metadata.bank_account.account).toBe(EXPECTED_MASKED);
    expect(edge1.metadata.destination.account).toBe(EXPECTED_MASKED);
    expect(edge1.metadata.remaining).toBe(42);
    expect(edge1.metadata.earnings).toBe(1200);
    expect(edge1.metadata.opinion).toBe("ok");
    const edge3 = json.withdrawals.find((r: any) => r.id === "atk-3");
    expect(edge3).toBeDefined();
    expect(edge3.account_number).toBe(EXPECTED_MASKED);
    expect(edge3.account_last4).toBe(EXPECTED_LAST4);
  });
});
