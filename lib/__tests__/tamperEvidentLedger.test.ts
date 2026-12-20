import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sealRows = new Map<string, any>();

vi.mock("@/lib/utils/dbAdmin", () => ({
  default: {
    from: (table: string) => {
      if (table !== "ledger_hmac_seals") {
        throw new Error(`Unexpected table: ${table}`);
      }
      return {
        select: () => ({
          order: () => ({
            limit: () => ({
              maybeSingle: async () => {
                const values = Array.from(sealRows.values());
                return { data: values.length > 0 ? values[values.length - 1] : null, error: null };
              },
            }),
          }),
          eq: (_col: string, val: string) => ({
            maybeSingle: async () => ({ data: sealRows.get(val) || null, error: null }),
          }),
        }),
        insert: async (row: any) => {
          sealRows.set(row.reference, { ...row });
          return { error: null };
        },
      };
    },
  },
}));

describe("Tamper-evident append-only ledger protection", () => {
  beforeEach(() => {
    sealRows.clear();
    process.env.LEDGER_HMAC_SECRET = "test-ledger-hmac-secret-at-least-32-chars-long";
    delete process.env.LEDGER_HMAC_SECRET_PREVIOUS;
    delete process.env.STRICT_LEDGER_SEAL;
  });

  it("seals and verifies a valid withdrawal row and chains prev_hash -> row_hash", async () => {
    const {
      GENESIS_PREV_HASH,
      recordWithdrawalLedgerSeal,
      verifyWithdrawalLedgerSeal,
    } = await import("@/lib/security/ledgerSeal");

    const seal1 = await recordWithdrawalLedgerSeal({
      reference: "trsf_chain_1",
      userEmail: "alice@paayh.com",
      grossAmountNgn: 170,
      netAmountNgn: 106.25,
      totalFeeNgn: 63.75,
      bankCode: "011",
      accountLast4: "4391",
    });
    expect(seal1).not.toBeNull();
    expect(seal1!.prevHash).toBe(GENESIS_PREV_HASH);
    expect(seal1!.persisted).toBe(true);

    const seal2 = await recordWithdrawalLedgerSeal({
      reference: "trsf_chain_2",
      userEmail: "bob@paayh.com",
      grossAmountNgn: 5000,
      netAmountNgn: 4936.25,
      totalFeeNgn: 63.75,
      bankCode: "305",
      accountLast4: "7771",
    });
    expect(seal2).not.toBeNull();
    expect(seal2!.prevHash).toBe(seal1!.rowHash);

    const check = await verifyWithdrawalLedgerSeal({
      reference: "trsf_chain_2",
      user_email: "bob@paayh.com",
      amount: 5000,
      metadata: {
        fee: 63.75,
        net_amount: 4936.25,
        bankCode: "305",
        account_last4: "7771",
        hmac_seal: seal2!.rowHash,
        hmac_prev_hash: seal2!.prevHash,
        hmac_seal_version: seal2!.sealVersion,
      },
    });
    expect(check.valid).toBe(true);
    expect(check.checked).toBe(true);
    expect(check.source).toBe("both");
  });

  it("blocks payout immediately if payments.amount, net_amount, bankCode, or account_last4 is tampered", async () => {
    const { recordWithdrawalLedgerSeal, verifyWithdrawalLedgerSeal } = await import(
      "@/lib/security/ledgerSeal"
    );

    const seal = await recordWithdrawalLedgerSeal({
      reference: "trsf_tamper_1",
      userEmail: "victim@paayh.com",
      grossAmountNgn: 1000,
      netAmountNgn: 936.25,
      totalFeeNgn: 63.75,
      bankCode: "011",
      accountLast4: "1234",
    });

    const baseRow = {
      reference: "trsf_tamper_1",
      user_email: "victim@paayh.com",
      amount: 1000,
      metadata: {
        fee: 63.75,
        net_amount: 936.25,
        bankCode: "011",
        account_last4: "1234",
        hmac_seal: seal!.rowHash,
        hmac_prev_hash: seal!.prevHash,
        hmac_seal_version: seal!.sealVersion,
      },
    };

    // Tamper gross amount by ₦0.01
    expect((await verifyWithdrawalLedgerSeal({ ...baseRow, amount: 1000.01 })).valid).toBe(false);
    // Tamper net_amount
    expect(
      (
        await verifyWithdrawalLedgerSeal({
          ...baseRow,
          metadata: { ...baseRow.metadata, net_amount: 99999 },
        })
      ).valid
    ).toBe(false);
    // Tamper bankCode
    expect(
      (
        await verifyWithdrawalLedgerSeal({
          ...baseRow,
          metadata: { ...baseRow.metadata, bankCode: "305" },
        })
      ).valid
    ).toBe(false);
    // Tamper account_last4
    expect(
      (
        await verifyWithdrawalLedgerSeal({
          ...baseRow,
          metadata: { ...baseRow.metadata, account_last4: "9999" },
        })
      ).valid
    ).toBe(false);
    // Strip metadata.hmac_seal while changing amount -> DB append-only seal still catches it!
    const strippedMeta: any = { ...baseRow.metadata };
    delete strippedMeta.hmac_seal;
    expect(
      (
        await verifyWithdrawalLedgerSeal({
          ...baseRow,
          amount: 50000,
          metadata: strippedMeta,
        })
      ).valid
    ).toBe(false);
  });

  it("allows legacy pre-seal rows by default and rejects them when STRICT_LEDGER_SEAL=true", async () => {
    const { verifyWithdrawalLedgerSeal } = await import("@/lib/security/ledgerSeal");
    const legacy = {
      reference: "trsf_legacy_old",
      user_email: "old@paayh.com",
      amount: 200,
      metadata: { fee: 53.75, net_amount: 146.25, bankCode: "011", account_last4: "0001" },
    };

    const okLegacy = await verifyWithdrawalLedgerSeal(legacy);
    expect(okLegacy.valid).toBe(true);
    expect(okLegacy.source).toBe("legacy_unsealed");

    process.env.STRICT_LEDGER_SEAL = "true";
    const blockedStrict = await verifyWithdrawalLedgerSeal(legacy);
    expect(blockedStrict.valid).toBe(false);
  });

  it("migration defines append-only immutable triggers for wallet_atomic_ops, ledger_entries, and ledger_hmac_seals", () => {
    const sqlPath = path.join(
      process.cwd(),
      "supabase/migrations/20261220050000_tamper_evident_ledger.sql"
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    expect(sql).toContain("prevent_ledger_mutation");
    expect(sql).toContain("trg_wallet_atomic_ops_immutable");
    expect(sql).toContain("trg_ledger_entries_immutable");
    expect(sql).toContain("trg_ledger_hmac_seals_immutable");
    expect(sql).toContain("BEFORE UPDATE OR DELETE");
    expect(sql).toContain("REVOKE ALL ON TABLE public.ledger_hmac_seals FROM PUBLIC, anon, authenticated");
  });
});
