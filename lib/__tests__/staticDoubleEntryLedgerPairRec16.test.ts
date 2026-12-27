import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const MIGRATIONS_DIR = path.join(process.cwd(), "supabase", "migrations");
const REC15_MIG = "20261225090000_harden_remaining_rpcs_rec15.sql";
const REC16_MIG = "20261225100000_static_double_entry_ledger_pair_rec16.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function normalizePgType(rawParam: string): string {
  const withoutDefault = rawParam.replace(/\bDEFAULT\b[\s\S]*$/i, "").trim();
  const tokens = withoutDefault.split(/\s+/);
  const typeTokens =
    tokens.length >= 2 &&
    /^(p_|v_)?[a-z_][a-z0-9_]*$/i.test(tokens[0]) &&
    !/^(timestamp|double|character|bit|varying|time|with|without|zone)$/i.test(tokens[0])
      ? tokens.slice(1)
      : tokens;
  return typeTokens
    .join(" ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\bint4\b/g, "integer")
    .replace(/\bint\b/g, "integer")
    .replace(/\bint8\b/g, "bigint")
    .replace(/\btimestamptz\b/g, "timestamp with time zone")
    .replace(/\s*\[\s*\]/g, "[]");
}

function extractFunction(sql: string, fnName: string): {
  sig: string;
  header: string;
  body: string;
  tailAfterBody: string;
} {
  const pattern = new RegExp(
    `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?${fnName}\\s*\\(([^)]*)\\)([\\s\\S]*?)AS\\s+\\$\\$`,
    "i"
  );
  const match = pattern.exec(sql);
  if (!match) {
    throw new Error(`Function public.${fnName} not found`);
  }
  const rawArgs = match[1].trim();
  const normArgs = rawArgs
    ? rawArgs
        .split(",")
        .map((p) => normalizePgType(p))
        .join(",")
    : "";
  const bodyStart = match.index + match[0].length;
  const bodyEnd = sql.indexOf("$$;", bodyStart);
  if (bodyEnd < 0) {
    throw new Error(`Closing $$; not found for public.${fnName}`);
  }
  return {
    sig: `public.${fnName}(${normArgs})`,
    header: match[2],
    body: sql.slice(bodyStart, bodyEnd),
    tailAfterBody: sql.slice(bodyEnd + 3, bodyEnd + 450),
  };
}

interface LedgerAccountRow {
  id: string;
  user_id: string | null;
  user_email: string;
  balance_kobo: number;
}

interface LedgerEntryRow {
  reference: string;
  sender_email: string;
  recipient_email: string;
  account_id: string;
  counterparty_account_id: string;
  amount_kobo: number;
  entry_type: "DEBIT" | "CREDIT";
  status: "POSTED";
  metadata: Record<string, unknown>;
}

/**
 * In-memory behavioral mirror of the static PL/pgSQL `write_double_entry_ledger_pair`
 * logic in 20261225100000_static_double_entry_ledger_pair_rec16.sql.
 */
function simulateStaticWriteDoubleEntry(
  state: {
    accounts: Map<string, LedgerAccountRow>;
    entries: Map<string, LedgerEntryRow>;
    users: Map<string, string>;
    updateCount: number;
    usersLookupCount: number;
    resolvedOrder: string[];
    seq: number;
  },
  params: {
    p_base_reference: string | null;
    p_sender_email: string | null;
    p_recipient_email: string | null;
    p_amount_kobo: number | null;
    p_sender_user_id?: string | null;
    p_recipient_user_id?: string | null;
    p_sender_balance_kobo?: number | null;
    p_recipient_balance_kobo?: number | null;
    p_metadata?: Record<string, unknown> | null;
  }
) {
  const baseRef = (params.p_base_reference ?? "").trim() || null;
  const senderEmail = (params.p_sender_email ?? "").trim().toLowerCase() || "platform@paayh.com";
  const recipientEmail = (params.p_recipient_email ?? "").trim().toLowerCase();
  const amountKobo = params.p_amount_kobo;

  if (!baseRef) {
    throw Object.assign(new Error("Ledger base reference is required."), { code: "22023" });
  }
  if (!recipientEmail) {
    throw Object.assign(new Error("Ledger recipient email is required."), { code: "22023" });
  }
  if (amountKobo === null || amountKobo === undefined || amountKobo <= 0) {
    throw Object.assign(new Error(`Ledger amount_kobo must be strictly positive (got ${amountKobo}).`), {
      code: "22023",
    });
  }

  const debitRef = `${baseRef}_debit`;
  const creditRef = `${baseRef}_credit`;
  const meta =
    params.p_metadata && typeof params.p_metadata === "object" && !Array.isArray(params.p_metadata)
      ? params.p_metadata
      : {};
  const senderUid = params.p_sender_user_id ?? null;
  const recipientUid = params.p_recipient_user_id ?? null;
  const senderBal = params.p_sender_balance_kobo ?? null;
  const recipientBal = params.p_recipient_balance_kobo ?? null;

  const emails: string[] = [];
  const uids: Array<string | null> = [];
  const bals: Array<number | null> = [];
  if (senderEmail === recipientEmail) {
    emails.push(senderEmail);
    uids.push(recipientUid ?? senderUid);
    bals.push(recipientBal ?? senderBal);
  } else if (senderEmail < recipientEmail) {
    emails.push(senderEmail, recipientEmail);
    uids.push(senderUid, recipientUid);
    bals.push(senderBal, recipientBal);
  } else {
    emails.push(recipientEmail, senderEmail);
    uids.push(recipientUid, senderUid);
    bals.push(recipientBal, senderBal);
  }

  const acctIds: string[] = [];
  for (let i = 0; i < emails.length; i++) {
    const email = emails[i];
    let uid = uids[i];
    const bal = bals[i];
    state.resolvedOrder.push(email);

    let acct = state.accounts.get(email) ?? null;
    if (!acct) {
      if (!uid) {
        state.usersLookupCount++;
        uid = state.users.get(email) ?? null;
      }
      acct = {
        id: `acct-${++state.seq}`,
        user_id: uid,
        user_email: email,
        balance_kobo: bal ?? 0,
      };
      state.accounts.set(email, acct);
    }

    if (bal !== null && acct.balance_kobo !== bal) {
      acct.balance_kobo = bal;
      state.updateCount++;
    }
    acctIds.push(acct.id);
  }

  let senderAcct: string;
  let recipientAcct: string;
  if (senderEmail === recipientEmail) {
    senderAcct = acctIds[0];
    recipientAcct = acctIds[0];
  } else if (senderEmail < recipientEmail) {
    senderAcct = acctIds[0];
    recipientAcct = acctIds[1];
  } else {
    recipientAcct = acctIds[0];
    senderAcct = acctIds[1];
  }

  let debitInserted = false;
  if (!state.entries.has(debitRef)) {
    state.entries.set(debitRef, {
      reference: debitRef,
      sender_email: senderEmail,
      recipient_email: recipientEmail,
      account_id: senderAcct,
      counterparty_account_id: recipientAcct,
      amount_kobo: amountKobo,
      entry_type: "DEBIT",
      status: "POSTED",
      metadata: { ...meta, leg: "debit", base_reference: baseRef },
    });
    debitInserted = true;
  }

  let creditInserted = false;
  if (!state.entries.has(creditRef)) {
    state.entries.set(creditRef, {
      reference: creditRef,
      sender_email: senderEmail,
      recipient_email: recipientEmail,
      account_id: recipientAcct,
      counterparty_account_id: senderAcct,
      amount_kobo: amountKobo,
      entry_type: "CREDIT",
      status: "POSTED",
      metadata: { ...meta, leg: "credit", base_reference: baseRef },
    });
    creditInserted = true;
  }

  return {
    success: true,
    debit_reference: debitRef,
    credit_reference: creditRef,
    amount_kobo: amountKobo,
    debit_inserted: debitInserted,
    credit_inserted: creditInserted,
    already_exists: !debitInserted && !creditInserted,
  };
}

describe("Recommendation #16 (P2 #1): static write_double_entry_ledger_pair & escrow reconciliation", () => {
  it("places 20261225100000 strictly after Rec #15 and passes all migration-lint rules", () => {
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const rec15Idx = files.indexOf(REC15_MIG);
    const rec16Idx = files.indexOf(REC16_MIG);
    expect(rec15Idx).toBeGreaterThanOrEqual(0);
    expect(rec16Idx).toBeGreaterThan(rec15Idx);

    const rawSql = readRepo(`supabase/migrations/${REC16_MIG}`);
    const stripped = stripSqlComments(rawSql);

    expect(stripped).toContain("BEGIN;");
    expect(stripped).toContain("COMMIT;");
    expect(stripped).toContain("SET LOCAL lock_timeout = '5s';");
    expect(stripped).toContain("SET LOCAL statement_timeout = '30s';");
    expect(stripped).toContain("NOTIFY pgrst, 'reload schema';");
    expect(stripped).not.toMatch(/\bILIKE\b/i);
    expect(stripped).not.toMatch(/DROP\s+(TABLE|COLUMN)/i);

    const bareIndexes = rawSql.split(/\r?\n/).filter(
      (line) =>
        /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(line) &&
        !/CONCURRENTLY/i.test(line) &&
        !/ci:allow-blocking-index/i.test(line)
    );
    expect(bareIndexes).toEqual([]);

    // One-time DDL reconciles canonical columns, unique constraints, RLS, and immutability trigger
    // without unconditional top-level ALTER TABLE statements (zero ACCESS EXCLUSIVE locks when reconciled).
    expect(stripped).toContain("ADD CONSTRAINT uq_ledger_accounts_user_email UNIQUE (user_email)");
    expect(stripped).toContain("ADD CONSTRAINT uq_ledger_entries_reference UNIQUE (reference)");
    expect(stripped).toContain("v_entries_relkind = 'p'");
    expect(stripped).toContain("ALTER COLUMN %I SET DEFAULT NOW()");
    expect(stripped).toContain("ALTER COLUMN created_at SET DEFAULT NOW()");
    expect(stripped).toContain("i.indimmediate = TRUE");
    expect(stripped).toContain("to_regclass('public.uq_ledger_accounts_user_email') IS NOT NULL");
    expect(stripped).toContain("to_regclass('public.uq_ledger_entries_reference') IS NOT NULL");
    expect(stripped).toContain("trg_ledger_entries_immutable");
    expect(stripped).toContain("ALTER TABLE public.ledger_accounts ENABLE ROW LEVEL SECURITY;");
    expect(stripped).toContain("ALTER TABLE public.ledger_entries ENABLE ROW LEVEL SECURITY;");
    expect(stripped).toContain("IF v_acct_relkind IS NOT NULL AND NOT COALESCE(v_acct_rls, FALSE) THEN");
    expect(stripped).toContain("IF v_entries_relkind IS NOT NULL AND NOT COALESCE(v_entries_rls, FALSE) THEN");
    expect(stripped).toContain("column_default IS NULL");
    // Ensure NO unguarded top-level ALTER TABLE outside the DO $$ blocks
    const withoutDoBlocks = stripped.replace(/DO\s+\$\$[\s\S]*?\$\$;/gi, "");
    expect(withoutDoBlocks).not.toMatch(/\bALTER\s+TABLE\b/i);
    // Both pg_index arbiter checks must enforce indimmediate = TRUE (non-deferrable)
    expect((stripped.match(/i\.indimmediate\s*=\s*TRUE/gi) || []).length).toBe(2);
  });

  it("rewrites write_double_entry_ledger_pair as pure static SQL with Rec #15 hardening preserved", () => {
    const rawSql = readRepo(`supabase/migrations/${REC16_MIG}`);
    const fn = extractFunction(rawSql, "write_double_entry_ledger_pair");
    const body = stripSqlComments(fn.body);

    // Exact 9-arg signature & Rec #15 security/timeout hardening
    expect(fn.sig).toBe(
      "public.write_double_entry_ledger_pair(text,text,text,bigint,uuid,uuid,bigint,bigint,jsonb)"
    );
    expect(fn.header).toMatch(/SECURITY\s+DEFINER/i);
    expect(fn.header).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*pg_temp/i);
    expect(fn.header).toContain("SET statement_timeout = '10s'");
    expect(fn.header).toContain("SET lock_timeout = '2s'");
    expect(fn.tailAfterBody).toMatch(
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.write_double_entry_ledger_pair\(TEXT,\s*TEXT,\s*TEXT,\s*BIGINT,\s*UUID,\s*UUID,\s*BIGINT,\s*BIGINT,\s*JSONB\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated;/i
    );
    expect(fn.tailAfterBody).toMatch(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.write_double_entry_ledger_pair\(TEXT,\s*TEXT,\s*TEXT,\s*BIGINT,\s*UUID,\s*UUID,\s*BIGINT,\s*BIGINT,\s*JSONB\)\s+TO\s+service_role;/i
    );

    // ZERO per-call catalog introspection, ZERO dynamic SQL, ZERO SET LOCAL overrides, ZERO swallows
    expect(body).not.toMatch(/information_schema/i);
    expect(body).not.toMatch(/\bpg_index\b|\bpg_class\b|\bpg_namespace\b|\bpg_attribute\b/i);
    expect(body).not.toMatch(/\bto_regclass\b/i);
    expect(body).not.toMatch(/\bEXECUTE\b/i);
    expect(body).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    expect(body).not.toMatch(/SET\s+LOCAL/i);

    // Uses UNIQUE (user_email) btree index directly (no seq-scan LOWER(user_email) on every earn)
    expect(body).toContain("WHERE user_email = v_curr_email;");
    expect(body).not.toMatch(/WHERE\s+LOWER\(user_email\)/i);

    // Canonical sorted deadlock-free resolution & NULL balance safety
    expect(body).toContain("IF v_sender_email = v_recipient_email THEN");
    expect(body).toContain("ELSIF v_sender_email < v_recipient_email THEN");
    expect(body).toContain("IF v_curr_acct IS NOT NULL AND v_curr_bal IS NOT NULL THEN");
    expect(body).toContain("AND balance_kobo IS DISTINCT FROM v_curr_bal;");

    // Exact validation error codes & safe JSONB metadata object guard
    expect(body).toContain("ERRCODE = '22023'");
    expect(body).toContain("ERRCODE = '23502'");
    expect(body).toContain("jsonb_typeof(p_metadata) = 'object'");

    // Parameter list & defaults match Rec #5 (20261223100000) verbatim
    const rec5Raw = readRepo("supabase/migrations/20261223100000_reconcile_ledger_schema_and_claim_atomic.sql");
    const rec5Fn = extractFunction(rec5Raw, "write_double_entry_ledger_pair");
    expect(fn.sig).toBe(rec5Fn.sig);
    const paramDefaults = (sql: string) => {
      const m = /FUNCTION\s+public\.write_double_entry_ledger_pair\s*\(([^)]*)\)/i.exec(sql);
      return m ? m[1].replace(/\s+/g, " ").trim() : "";
    };
    expect(paramDefaults(rawSql)).toBe(paramDefaults(rec5Raw));

    // Pure static INSERTs with canonical columns & ON CONFLICT (reference) DO NOTHING for both legs
    const staticInserts = body.match(/INSERT\s+INTO\s+public\.ledger_entries\s*\(/gi) || [];
    expect(staticInserts.length).toBe(2);
    const conflictClauses = body.match(/ON\s+CONFLICT\s*\(reference\)\s+DO\s+NOTHING/gi) || [];
    expect(conflictClauses.length).toBe(2);

    // Exact JSONB return keys preserved
    for (const key of [
      "'success'",
      "'debit_reference'",
      "'credit_reference'",
      "'amount_kobo'",
      "'debit_inserted'",
      "'credit_inserted'",
      "'already_exists'",
    ]) {
      expect(body).toContain(key);
    }
  });

  it("remains compatible with all callers and confirms reconcile-ledger & ad-funding escrow semantics", () => {
    // Web fallback caller passes exact 9 named params and p_sender_balance_kobo: null
    const webFallback = readRepo("lib/earn/claimFallback.ts");
    expect(webFallback).toContain('rpc("write_double_entry_ledger_pair"');
    for (const param of [
      "p_base_reference:",
      "p_sender_email:",
      "p_recipient_email:",
      "p_amount_kobo:",
      "p_sender_user_id:",
      "p_recipient_user_id:",
      "p_sender_balance_kobo: null",
      "p_recipient_balance_kobo:",
      "p_metadata:",
    ]) {
      expect(webFallback).toContain(param);
    }

    // Edge fallback caller passes exact 9 named params and p_sender_balance_kobo: null
    const edgeFallback = readRepo("supabase/functions/earn-payout/claimProcessor.ts");
    expect(edgeFallback).toContain('rpc("write_double_entry_ledger_pair"');
    expect(edgeFallback).toContain("p_sender_balance_kobo: null");

    // Latest claim_ad_earning_atomic (Rec #28) is untouched & passes NULL sender balance
    const rec28Sql = readRepo("supabase/migrations/20261223180000_decouple_claim_earning_hot_locks_rec28.sql");
    expect(rec28Sql).toContain("PERFORM public.write_double_entry_ledger_pair(");
    expect(rec28Sql).toContain("v_owner_user_id,\n            v_user_id,\n            NULL,\n            ROUND(v_next_bal * 100)::BIGINT,");

    // execute_p2p_transfer_atomic passes both sender & recipient balances
    const rec5Sql = readRepo("supabase/migrations/20261223100000_reconcile_ledger_schema_and_claim_atomic.sql");
    expect(rec5Sql).toContain("ROUND(v_new_sender_balance * 100)::BIGINT,\n        ROUND(v_new_recipient_balance * 100)::BIGINT,");

    // reconcile-ledger route & SQL cron reconcile public.payments + platform_stats_rollup (NOT ledger_accounts)
    const reconcileRoute = readRepo("app/api/cron/reconcile-ledger/route.ts");
    expect(reconcileRoute).not.toContain("ledger_accounts");
    const reconcileCronSql = readRepo("supabase/migrations/20261223080000_fix_ledger_reconciliation_cron_and_metrics.sql");
    expect(reconcileCronSql).not.toContain("FROM public.ledger_accounts");

    // Ad funding RPCs do NOT credit ledger_accounts (documenting why claim_ad_earning_atomic keeps NULL)
    const submitAdSql = readRepo("supabase/migrations/20261213190000_harden_submit_ad_campaign_rpc.sql");
    expect(submitAdSql).not.toContain("ledger_accounts");
    const deductWalletSql = stripSqlComments(
      extractFunction(
        readRepo("supabase/migrations/20261221030000_financial_rpcs_locks_withdrawals_and_reconciliation.sql"),
        "deduct_wallet_atomic"
      ).body
    );
    expect(deductWalletSql).not.toContain("ledger_accounts");
    const rec1BoostSql = readRepo("supabase/migrations/20261224000000_fix_boost_spend_double_counting_rec1.sql");
    expect(rec1BoostSql).not.toContain("ledger_accounts");
  });

  it("handles NULL sender balance, idempotency, partial retry, P2P ordering, self-transfer, and validation errors", () => {
    const state = {
      accounts: new Map<string, LedgerAccountRow>([
        [
          "advertiser@paayh.com",
          { id: "acct-adv", user_id: "uid-adv", user_email: "advertiser@paayh.com", balance_kobo: 50000 },
        ],
      ]),
      entries: new Map<string, LedgerEntryRow>(),
      users: new Map<string, string>([["earner@paayh.com", "uid-earner"]]),
      updateCount: 0,
      usersLookupCount: 0,
      resolvedOrder: [] as string[],
      seq: 1,
    };

    // 1. Earning with NULL sender balance preserves advertiser balance_kobo without hot-row UPDATE
    const r1 = simulateStaticWriteDoubleEntry(state, {
      p_base_reference: "earn_1",
      p_sender_email: "advertiser@paayh.com",
      p_recipient_email: "earner@paayh.com",
      p_amount_kobo: 2460,
      p_sender_balance_kobo: null,
      p_recipient_balance_kobo: 2460,
      p_metadata: { source_type: "ad_earning" },
    });
    expect(r1).toEqual({
      success: true,
      debit_reference: "earn_1_debit",
      credit_reference: "earn_1_credit",
      amount_kobo: 2460,
      debit_inserted: true,
      credit_inserted: true,
      already_exists: false,
    });
    expect(state.accounts.get("advertiser@paayh.com")?.balance_kobo).toBe(50000);
    expect(state.updateCount).toBe(0);
    expect(state.entries.get("earn_1_debit")?.account_id).toBe("acct-adv");
    expect(state.entries.get("earn_1_credit")?.counterparty_account_id).toBe("acct-adv");

    // 2. Duplicate retry is completely idempotent and skips public.users lookup on existing accounts
    const lookupsBefore = state.usersLookupCount;
    const rDup = simulateStaticWriteDoubleEntry(state, {
      p_base_reference: "earn_1",
      p_sender_email: "advertiser@paayh.com",
      p_recipient_email: "earner@paayh.com",
      p_amount_kobo: 2460,
      p_sender_balance_kobo: null,
      p_recipient_balance_kobo: 2460,
    });
    expect(rDup.already_exists).toBe(true);
    expect(rDup.debit_inserted).toBe(false);
    expect(rDup.credit_inserted).toBe(false);
    expect(state.usersLookupCount).toBe(lookupsBefore);
    expect(state.updateCount).toBe(0);

    // 3. Partial retry inserts only missing leg
    state.entries.delete("earn_1_credit");
    const rPartial = simulateStaticWriteDoubleEntry(state, {
      p_base_reference: "earn_1",
      p_sender_email: "advertiser@paayh.com",
      p_recipient_email: "earner@paayh.com",
      p_amount_kobo: 2460,
      p_sender_balance_kobo: null,
      p_recipient_balance_kobo: 2460,
    });
    expect(rPartial).toMatchObject({ debit_inserted: false, credit_inserted: true, already_exists: false });

    // 4. Platform escrow NULL fallback when sender email is blank
    const rPlatform = simulateStaticWriteDoubleEntry(state, {
      p_base_reference: "earn_platform_1",
      p_sender_email: "   ",
      p_recipient_email: "earner@paayh.com",
      p_amount_kobo: 1000,
      p_sender_balance_kobo: null,
      p_recipient_balance_kobo: 3460,
    });
    expect(rPlatform.debit_inserted).toBe(true);
    expect(state.accounts.get("platform@paayh.com")?.balance_kobo).toBe(0);
    expect(state.accounts.get("earner@paayh.com")?.balance_kobo).toBe(3460);
    expect(state.updateCount).toBe(1);

    // 5. P2P transfer resolves accounts in canonical sorted order (ada < zoe)
    state.resolvedOrder = [];
    simulateStaticWriteDoubleEntry(state, {
      p_base_reference: "p2p_1",
      p_sender_email: "zoe@paayh.com",
      p_recipient_email: "ada@paayh.com",
      p_amount_kobo: 500,
      p_sender_user_id: "uid-zoe",
      p_recipient_user_id: "uid-ada",
      p_sender_balance_kobo: 9500,
      p_recipient_balance_kobo: 1500,
    });
    expect(state.resolvedOrder).toEqual(["ada@paayh.com", "zoe@paayh.com"]);

    // 6. Self-transfer with mixed casing resolves a single normalized account slot
    state.resolvedOrder = [];
    simulateStaticWriteDoubleEntry(state, {
      p_base_reference: "self_1",
      p_sender_email: "Ada@Paayh.com",
      p_recipient_email: "ada@paayh.com",
      p_amount_kobo: 100,
      p_sender_balance_kobo: 1500,
      p_recipient_balance_kobo: 1500,
    });
    expect(state.resolvedOrder).toEqual(["ada@paayh.com"]);
    expect(state.entries.get("self_1_debit")?.account_id).toBe(
      state.entries.get("self_1_debit")?.counterparty_account_id
    );

    // 8. Non-object p_metadata (JSON null / array / scalar) safely falls back to {} instead of array-concatenation
    for (const badMeta of [null, "null" as unknown as Record<string, unknown>, [] as unknown as Record<string, unknown>]) {
      const ref = `meta_guard_${String(badMeta)}`;
      simulateStaticWriteDoubleEntry(state, {
        p_base_reference: ref,
        p_sender_email: "ada@paayh.com",
        p_recipient_email: "zoe@paayh.com",
        p_amount_kobo: 100,
        p_metadata: badMeta,
      });
      expect(state.entries.get(`${ref}_debit`)?.metadata).toEqual({ leg: "debit", base_reference: ref });
      expect(state.entries.get(`${ref}_credit`)?.metadata).toEqual({ leg: "credit", base_reference: ref });
    }

    // 7. Validation errors raise SQLSTATE 22023
    expect(() =>
      simulateStaticWriteDoubleEntry(state, {
        p_base_reference: "   ",
        p_sender_email: "a@b.com",
        p_recipient_email: "c@d.com",
        p_amount_kobo: 100,
      })
    ).toThrow(/reference/i);
    expect(() =>
      simulateStaticWriteDoubleEntry(state, {
        p_base_reference: "bad_rcpt",
        p_sender_email: "a@b.com",
        p_recipient_email: "",
        p_amount_kobo: 100,
      })
    ).toThrow(/recipient/i);
    for (const badAmt of [null, 0, -50]) {
      expect(() =>
        simulateStaticWriteDoubleEntry(state, {
          p_base_reference: "bad_amt",
          p_sender_email: "a@b.com",
          p_recipient_email: "c@d.com",
          p_amount_kobo: badAmt,
        })
      ).toThrow(/strictly positive/i);
    }
  });
});
