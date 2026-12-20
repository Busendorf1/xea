import crypto from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  decryptSensitiveField,
  encryptSensitiveField,
} from "../security/piiCrypto";
import {
  inspectPaymentDestinationDetails,
  resolveDecryptedAccountNumber,
} from "../admin/adminPayoutHelpers";

let encryptSensitiveFieldEdge: (plaintext: string | null | undefined) => Promise<string | null>;
let decryptSensitiveFieldEdge: (value: string | null | undefined) => Promise<string | null>;

beforeAll(async () => {
  const edgePath = "../../supabase/functions/_shared/crypto.ts";
  const edgeMod = await import(/* @vite-ignore */ edgePath);
  encryptSensitiveFieldEdge = edgeMod.encryptSensitiveFieldEdge;
  decryptSensitiveFieldEdge = edgeMod.decryptSensitiveFieldEdge;
});

const ORIG_ENV = { ...process.env };

function setDenoEnvFromProcess() {
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => process.env[k],
    },
  };
}

function encryptLegacyV1(plaintext: string, secret: string): string {
  const key = crypto.createHash("sha256").update(`xea-aes256gcm:${secret}`).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}

afterEach(() => {
  process.env = { ...ORIG_ENV };
  delete (globalThis as any).Deno;
  vi.restoreAllMocks();
});

describe("Withdrawal PII crypto cross-runtime round-trip & quote normalization", () => {
  it("produces 100% byte-identical decryptions between Node and Edge for enc:v2: and enc:v1:", async () => {
    const primary = "primary-pii-secret-key-0123456789abcdef0123456789abcdef01234567";
    process.env.PII_ENCRYPTION_KEY = primary;
    process.env.EARN_TOKEN_SECRET = "earn-token-secret-key-0123456789abcdef0123456789abcdef012345678";
    process.env.AUTH0_SECRET = "auth0-secret-key-0123456789abcdef0123456789abcdef0123456789abc";
    setDenoEnvFromProcess();

    const account = "0123456789";

    // Edge -> Node (enc:v2:)
    const edgeCipher = await encryptSensitiveFieldEdge(account);
    expect(edgeCipher).toMatch(/^enc:v2:/);
    expect(edgeCipher).toHaveLength(118);
    expect(decryptSensitiveField(edgeCipher)).toBe(account);
    expect(decryptSensitiveField(`  ${edgeCipher}\r\n`)).toBe(account);

    // Node -> Edge (enc:v2:)
    const nodeCipher = encryptSensitiveField(account);
    expect(nodeCipher).toMatch(/^enc:v2:/);
    expect(nodeCipher).toHaveLength(118);
    expect(await decryptSensitiveFieldEdge(nodeCipher)).toBe(account);
    expect(await decryptSensitiveFieldEdge(`\n${nodeCipher}  `)).toBe(account);

    // Legacy enc:v1: -> Node & Edge
    const v1Cipher = encryptLegacyV1(account, primary);
    expect(decryptSensitiveField(v1Cipher)).toBe(account);
    expect(await decryptSensitiveFieldEdge(v1Cipher)).toBe(account);
  });

  it("strips accidental surrounding quotes and whitespace from master secrets and CSV rotation keys", async () => {
    const cleanPrimary = "clean-primary-key-0123456789abcdef0123456789abcdef0123456789ab";
    const cleanPrev = "clean-previous-key-fedcba9876543210fedcba9876543210fedcba987654";

    process.env.PII_ENCRYPTION_KEY = cleanPrimary;
    setDenoEnvFromProcess();
    const encWithCleanPrimary = encryptSensitiveField("3012345678")!;
    const encEdgeWithCleanPrimary = (await encryptSensitiveFieldEdge("8098765432"))!;

    process.env.PII_ENCRYPTION_KEY = cleanPrev;
    setDenoEnvFromProcess();
    const encWithPrev = encryptSensitiveField("9011223344")!;

    // Simulate dashboard paste artifacts: double quotes, single quotes, trailing CRLF, quoted CSV
    process.env.PII_ENCRYPTION_KEY = `  "${cleanPrimary}"\r\n`;
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = ` ' "${cleanPrev}" , another-old-secret-0123456789abcdef ' `;
    setDenoEnvFromProcess();

    expect(decryptSensitiveField(encWithCleanPrimary)).toBe("3012345678");
    expect(await decryptSensitiveFieldEdge(encWithCleanPrimary)).toBe("3012345678");
    expect(decryptSensitiveField(encEdgeWithCleanPrimary)).toBe("8098765432");
    expect(await decryptSensitiveFieldEdge(encEdgeWithCleanPrimary)).toBe("8098765432");
    expect(decryptSensitiveField(encWithPrev)).toBe("9011223344");
    expect(await decryptSensitiveFieldEdge(encWithPrev)).toBe("9011223344");

    // Re-encrypting under the quoted primary env var must decrypt with the clean primary key
    const reEnc = encryptSensitiveField("1234567890")!;
    const reEncEdge = (await encryptSensitiveFieldEdge("0987654321"))!;
    process.env.PII_ENCRYPTION_KEY = cleanPrimary;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    setDenoEnvFromProcess();

    expect(await decryptSensitiveFieldEdge(reEnc)).toBe("1234567890");
    expect(decryptSensitiveField(reEncEdge)).toBe("0987654321");
  });

  it("parses individually quoted, outer-wrapped, and single-item quoted CSV rotation lists", async () => {
    const keyA = "csv-rotation-key-a-0123456789abcdef0123456789abcdef0123456789";
    const keyB = "csv-rotation-key-b-fedcba9876543210fedcba9876543210fedcba9876";
    const active = "csv-active-primary-1111222233334444555566667777888899990000";

    process.env.PII_ENCRYPTION_KEY = keyA;
    setDenoEnvFromProcess();
    const encA = encryptSensitiveField("1111111111")!;
    const encAEdge = (await encryptSensitiveFieldEdge("2222222222"))!;

    process.env.PII_ENCRYPTION_KEY = keyB;
    setDenoEnvFromProcess();
    const encB = encryptSensitiveField("3333333333")!;
    const encBEdge = (await encryptSensitiveFieldEdge("4444444444"))!;

    const csvVariants = [
      `'${keyA}'`,
      `"${keyA}","${keyB}"`,
      `'${keyA}','${keyB}'`,
      `" '${keyA}', '${keyB}' "`,
      `' "${keyA}" , "${keyB}" '`,
      `" ${keyA}, ${keyB} "`,
      `${keyA}, "${keyB}"`,
    ];

    process.env.PII_ENCRYPTION_KEY = active;
    for (const csv of csvVariants) {
      process.env.PII_ENCRYPTION_KEY_PREVIOUS = csv;
      setDenoEnvFromProcess();

      expect(decryptSensitiveField(encA)).toBe("1111111111");
      expect(await decryptSensitiveFieldEdge(encA)).toBe("1111111111");
      expect(decryptSensitiveField(encAEdge)).toBe("2222222222");
      expect(await decryptSensitiveFieldEdge(encAEdge)).toBe("2222222222");

      if (csv !== `'${keyA}'`) {
        expect(decryptSensitiveField(encB)).toBe("3333333333");
        expect(await decryptSensitiveFieldEdge(encB)).toBe("3333333333");
        expect(decryptSensitiveField(encBEdge)).toBe("4444444444");
        expect(await decryptSensitiveFieldEdge(encBEdge)).toBe("4444444444");
      }
    }
  });

  it("rejects malformed or non-hex enc:v2:/enc:v1: payloads cleanly in both Node and Edge", async () => {
    process.env.PII_ENCRYPTION_KEY = "strict-hex-check-key-0123456789abcdef0123456789abcdef0123456789";
    setDenoEnvFromProcess();

    const badPayloads = [
      `enc:v2:${"a".repeat(32)}:${"b".repeat(24)}:${"c".repeat(32)}:${"z".repeat(20)}`,
      `enc:v2:${"a".repeat(31)}:${"b".repeat(24)}:${"c".repeat(32)}:${"d".repeat(20)}`,
      `enc:v2:short:bad`,
      `enc:v1:${"a".repeat(24)}:${"b".repeat(32)}:zz`,
    ];

    for (const p of badPayloads) {
      expect(decryptSensitiveField(p)).toBeNull();
      expect(await decryptSensitiveFieldEdge(p)).toBeNull();
    }
  });
});

describe("Admin payout destination diagnostics", () => {
  it("distinguishes missing bankCode, missing accountNumber, decrypt failure (safe prefix only), and ok fallback", () => {
    const keyA = "origin-key-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const keyB = "other-key-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    process.env.PII_ENCRYPTION_KEY = keyA;
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    delete process.env.EARN_TOKEN_SECRET;
    delete process.env.AUTH0_SECRET;
    const encryptedUnderA = encryptSensitiveField("0123456789")!;

    // 1. Missing bankCode
    const missingBank = inspectPaymentDestinationDetails({
      metadata: { accountNumber: encryptedUnderA },
    });
    expect(missingBank.ok).toBe(false);
    expect(missingBank.status).toBe("missing_bank_code");
    expect(missingBank.diagnostic).toContain("bankCode");

    // 2. Missing accountNumber
    const missingAcct = inspectPaymentDestinationDetails({
      metadata: { bankCode: "305" },
    });
    expect(missingAcct.ok).toBe(false);
    expect(missingAcct.status).toBe("missing_account_number");
    expect(missingAcct.diagnostic).toContain("accountNumber");

    // 3. Key mismatch -> decrypt_failed, never leaks ciphertext, account number, or secret
    process.env.PII_ENCRYPTION_KEY = keyB;
    const mismatch = inspectPaymentDestinationDetails({
      metadata: { bankCode: "305", accountNumber: encryptedUnderA },
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.status).toBe("decrypt_failed");
    expect(mismatch.diagnostic).toContain("accountNumber");
    expect(mismatch.diagnostic).toContain("enc:v2:");
    expect(mismatch.diagnostic).toContain("len=118");
    expect(mismatch.diagnostic).toContain("format=valid_hex");
    expect(mismatch.diagnostic).not.toContain(encryptedUnderA.slice(10));
    expect(mismatch.diagnostic).not.toContain("0123456789");
    expect(mismatch.diagnostic).not.toContain(keyA);
    expect(mismatch.diagnostic).not.toContain(keyB);
    expect(
      resolveDecryptedAccountNumber({
        metadata: { bankCode: "305", accountNumber: encryptedUnderA },
      })
    ).toBe("");

    // 4. Empty accountNumber falls through to account_number_enc and decrypts cleanly
    process.env.PII_ENCRYPTION_KEY = keyA;
    const fallbackOk = inspectPaymentDestinationDetails({
      metadata: {
        bank_code: "305",
        accountNumber: "   ",
        account_number_enc: encryptedUnderA,
      },
    });
    expect(fallbackOk).toEqual({
      ok: true,
      status: "ok",
      bankCode: "305",
      accountNumber: "0123456789",
      accountField: "account_number_enc",
      diagnostic: null,
    });
    expect(
      resolveDecryptedAccountNumber({
        metadata: {
          bank_code: "305",
          accountNumber: "   ",
          account_number_enc: encryptedUnderA,
        },
      })
    ).toBe("0123456789");
  });
});
