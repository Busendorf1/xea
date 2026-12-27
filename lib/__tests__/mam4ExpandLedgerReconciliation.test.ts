import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateExtendedReconciliationAlerts } from "@/lib/admin/adminReconciliationActions";

const ROOT = path.resolve(__dirname, "../..");
const MIG_MAIN = "supabase/migrations/20261225170000_expand_ledger_reconciliation_mam4.sql";
const MIG_IDX = "supabase/migrations/20261225170100_reconciliation_mam4_indexes.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function stripSqlComments(rawSql: string): string {
  return rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionBlock(sql: string, fnSignatureStart: string): string {
  const start = sql.indexOf(fnSignatureStart);
  expect(start, `Function not found: ${fnSignatureStart}`).toBeGreaterThanOrEqual(0);
  const endMarker = "\n$$;";
  const end = sql.indexOf(endMarker, start);
  expect(end, `Closing $$; not found for: ${fnSignatureStart}`).toBeGreaterThan(start);
  return sql.slice(start, end + endMarker.length);
}

describe("MAM #4 (P0 #4): migration SQL invariants & CI lint", () => {
  it("passes every .github/workflows/db-migration.yml lint rule including both MAM #4 migrations", () => {
    const migDir = path.join(ROOT, "supabase/migrations");
    const legacyKnownDuplicates = new Set(["003", "008", "20261220020000"]);
    // Narrow allowlist for exact-value (zero `%` wildcard) `NOT ILIKE` predicates in
    // the already-live partial-index migration, matching PostgREST `.not.ilike.` filters
    // in `lib/services/payoutAutoRestoreService.ts` for PostgreSQL `predtest.c`.
    const EXACT_NOT_ILIKE_INDEX_ALLOWLIST = new Map<string, Set<string>>([
      [
        "20261226140000_auto_restore_withdrawal_indexes_rec1.sql",
        new Set([
          "OR (metadata->>'gateway_status') NOT ILIKE 'success'",
          "OR (metadata->>'security_status') NOT ILIKE 'expired_restored'",
        ]),
      ],
    ]);
    const files = fs
      .readdirSync(migDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    expect(files).toContain("20261225170000_expand_ledger_reconciliation_mam4.sql");
    expect(files).toContain("20261225170100_reconciliation_mam4_indexes.sql");

    const seen = new Map<string, string>();
    const errors: string[] = [];

    for (const file of files) {
      const prefix = file.split("_")[0];
      if (seen.has(prefix)) {
        if (!legacyKnownDuplicates.has(prefix) || file >= "20261221") {
          errors.push(`Duplicate prefix ${prefix}: ${seen.get(prefix)} & ${file}`);
        }
      } else {
        seen.set(prefix, file);
      }

      if (file >= "20261221") {
        const rawSql = fs.readFileSync(path.join(migDir, file), "utf8");
        const stripped = stripSqlComments(rawSql);
        if (!stripped.trim()) errors.push(`Empty migration: ${file}`);
        if (/SECURITY\s+DEFINER/i.test(stripped)) {
          if (!/SET\s+search_path\s*=/i.test(stripped)) {
            errors.push(`SECURITY DEFINER missing SET search_path in ${file}`);
          }
          if (!/REVOKE\s+ALL/i.test(stripped)) {
            errors.push(`SECURITY DEFINER missing REVOKE ALL in ${file}`);
          }
        }
        if (/\bILIKE\b/i.test(stripped)) {
          const allowedLines = EXACT_NOT_ILIKE_INDEX_ALLOWLIST.get(file);
          const disallowedIlikeLines = stripped
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(
              (l) =>
                /\bILIKE\b/i.test(l) &&
                (!allowedLines || !allowedLines.has(l) || l.includes("%"))
            );
          if (disallowedIlikeLines.length > 0) {
            errors.push(`Active ILIKE found in ${file}:\n  ${disallowedIlikeLines.join("\n  ")}`);
          }
        }
        const bareIndexLines = rawSql
          .split(/\r?\n/)
          .filter(
            (l) =>
              /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) &&
              !/CONCURRENTLY/i.test(l) &&
              !/ci:allow-blocking-index/i.test(l)
          );
        if (bareIndexLines.length > 0) {
          errors.push(`Non-CONCURRENTLY CREATE INDEX in ${file}: ${bareIndexLines.join("; ")}`);
        }
      }
    }

    expect(errors).toEqual([]);
  });

  it("covers all 6 reconciliation streams with bounded sargable windows and verified column names", () => {
    const rawSql = readRepo(MIG_MAIN);
    const sql = stripSqlComments(rawSql);

    // Zero CREATE INDEX in transactional migration
    expect(sql).not.toMatch(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/i);
    // Zero hardcoded emails
    expect(sql).not.toMatch(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    // Zero silent exception swallows
    expect(sql).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    // Zero full-table scans on public.users
    expect(sql).not.toMatch(/FROM\s+public\.users\b/i);
    // No nonexistent user_email column on ledger_entries
    expect(sql).not.toMatch(/le\.user_email/i);
    // Legacy 0-arg overloads dropped before recreating with DEFAULT 24 (zero 42725 ambiguity)
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.get_admin_reconciliation_metrics();");
    expect(sql).toContain("DROP FUNCTION IF EXISTS public.run_ledger_reconciliation_cron();");

    const helperFn = extractFunctionBlock(
      sql,
      "CREATE OR REPLACE FUNCTION public._compute_extended_reconciliation_streams("
    );
    const metricsFn = extractFunctionBlock(
      sql,
      "CREATE OR REPLACE FUNCTION public.get_admin_reconciliation_metrics("
    );
    const cronFn = extractFunctionBlock(
      sql,
      "CREATE OR REPLACE FUNCTION public.run_ledger_reconciliation_cron("
    );

    // Security & header timeout hardening on every function (no inner SET LOCAL)
    for (const [label, fn] of [
      ["_compute_extended_reconciliation_streams", helperFn],
      ["get_admin_reconciliation_metrics", metricsFn],
      ["run_ledger_reconciliation_cron", cronFn],
    ] as const) {
      expect(fn, label).toContain("SECURITY DEFINER");
      expect(fn, label).toContain("SET search_path = pg_catalog, public, pg_temp");
      expect(fn, label).toContain("SET statement_timeout = '15s'");
      expect(fn, label).toContain("SET lock_timeout = '2s'");
      expect(fn, label).not.toMatch(/\bSET\s+LOCAL\b/i);
    }

    // Strict service_role-only grants on exact signatures
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public._compute_extended_reconciliation_streams(INT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public._compute_extended_reconciliation_streams(INT, TIMESTAMPTZ) TO service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.get_admin_reconciliation_metrics(INT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.get_admin_reconciliation_metrics(INT) TO service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.run_ledger_reconciliation_cron(INT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.run_ledger_reconciliation_cron(INT) TO service_role;"
    );

    // Bounded window clamp (1..168h), LIMIT cap & dynamic MAM #3 cutoff persisted on checkpoint row
    expect(helperFn).toContain("v_window_hours INT := GREATEST(1, LEAST(COALESCE(p_window_hours, 24), 168));");
    expect(helperFn).toContain("v_stream_limit CONSTANT INT := 10000;");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS mam3_cutoff_at TIMESTAMPTZ;");
    expect(helperFn).toContain("SELECT mam3_cutoff_at");
    expect(helperFn).toContain("v_mam3_cutoff_ts TIMESTAMPTZ := '2026-12-25T22:00:00Z'::timestamptz;");

    // Stream 2: Double-entry canonical pair check + DESC boundary trim + partial timestamp deferral
    expect(helperFn).toContain("to_regclass('public.ledger_entries') IS NOT NULL");
    expect(helperFn).toContain("metadata->>'base_reference'");
    expect(helperFn).toContain("metadata->>'leg'");
    expect(helperFn).toContain("r.created_at > b.min_ts");
    expect(helperFn).toContain("v_le_partial_ts_batch := (v_le_truncated AND NOT v_le_has_later);");
    expect(helperFn).toContain("v_le_status := 'DEFERRED';");
    expect(helperFn).toContain("'partial_timestamp_batch', v_le_partial_ts_batch");
    expect(helperFn).toContain("'double_entry'");
    expect(helperFn).toContain("'non_canonical_single_leg_count'");

    // Stream 3: Ad earnings parity (guarded by IF v_le_table_present THEN, empty-ref safe)
    expect(helperFn).toContain("('earning', 'earn', 'ad_earning', 'poll_earning')");
    expect(helperFn).toContain("NULLIF(TRIM(COALESCE(ew.reference, '')), '') IS NOT NULL");
    expect(helperFn).toContain("le.reference = ew.reference || '_credit'");
    expect(helperFn).toContain("'ad_earnings'");
    expect(helperFn).toContain("'legacy_rows_skipped'");

    // Stream 4: Agent commissions parity (payments + ledger + post-cutoff logs + shards, empty-ref & negative safe)
    expect(helperFn).toContain("('agent_commission', 'referral_commission', 'follower_commission')");
    expect(helperFn).toContain("NULLIF(TRIM(COALESCE(aw.reference, '')), '') IS NOT NULL");
    expect(helperFn).toContain("to_regclass('public.agent_commission_logs') IS NOT NULL");
    expect(helperFn).toContain("deducted_commission");
    expect(helperFn).toContain("v_agent_logs_post_cutoff_diff_naira");
    expect(helperFn).toContain("v_agent_negative_count");
    expect(helperFn).toContain("to_regclass('public.agent_commission_shards') IS NOT NULL");
    expect(helperFn).toContain("FROM public.agent_commission_shards\n        WHERE pending_amount > 0;");
    expect(helperFn).toContain("'agent_commissions'");

    // Stream 5: Affiliate yields visibility (partial index + honest flush flag)
    expect(helperFn).toContain("to_regclass('public.affiliate_yield_shards') IS NOT NULL");
    expect(helperFn).toContain("FROM public.affiliate_yield_shards\n        WHERE pending_amount > 0;");
    expect(helperFn).toContain("('affiliate', 'affiliate_yield', 'affiliate_commission')");
    expect(helperFn).toContain("'flush_writes_payments', false");
    expect(helperFn).toContain("'affiliate_yields'");

    // Stream 6: Withdrawals parity (payments vs guarded legacy withdrawals, empty-ref & negative safe)
    expect(helperFn).toContain("type = 'withdrawal'");
    expect(helperFn).toContain("to_regclass('public.withdrawals') IS NOT NULL");
    expect(helperFn).toContain("NULLIF(TRIM(COALESCE(w.reference, '')), '') IS NOT NULL");
    expect(helperFn).toContain("ROUND((COALESCE(w.amount, 0)::NUMERIC) * 100)::BIGINT");
    expect(helperFn).toContain("v_wd_legacy_negative_count");
    expect(helperFn).toContain("'withdrawals'");

    // Zero uncast SUM(...) inside ROUND(..., 2) so DOUBLE PRECISION legacy columns never throw 42883
    expect(helperFn).not.toMatch(/ROUND\s*\(\s*COALESCE\s*\(\s*SUM\s*\(\s*(?!COALESCE\([^)]*::NUMERIC\))[a-z_.]+\s*\)/i);

    // Ensure every reference to public.ledger_entries inside Streams 3 & 4 is guarded by IF v_le_table_present
    const s3Marker = helperFn.indexOf("v_earn_rows := COALESCE(");
    const s3Guard = helperFn.lastIndexOf("IF v_le_table_present THEN", s3Marker);
    expect(s3Guard).toBeGreaterThan(0);
    const s3Else = helperFn.indexOf("    ELSE\n        WITH earner_window AS", s3Guard);
    expect(s3Else).toBeGreaterThan(s3Guard);
    expect(helperFn.slice(s3Else, s3Marker)).not.toContain("public.ledger_entries");

    const s4Marker = helperFn.indexOf("v_agent_pay_rows := COALESCE(");
    const s4Guard = helperFn.lastIndexOf("IF v_le_table_present THEN", s4Marker);
    expect(s4Guard).toBeGreaterThan(s3Marker);
    const s4Else = helperFn.indexOf("    ELSE\n        WITH agent_window AS", s4Guard);
    expect(s4Else).toBeGreaterThan(s4Guard);
    expect(helperFn.slice(s4Else, s4Marker)).not.toContain("public.ledger_entries");

    // Backward-compatible keys preserved on get_admin_reconciliation_metrics
    for (const key of [
      "'total_sent_naira'",
      "'total_received_naira'",
      "'variance_naira'",
      "'transfer_variance_naira'",
      "'raw_transfer_variance_naira'",
      "'reconciliation_in_progress'",
      "'pending_window_truncated'",
      "'settlement_lag_seconds'",
      "'total_user_wallets_naira'",
      "'wallet_total_source'",
      "'wallet_rollup_updated_at'",
      "'total_pending_shards_naira'",
      "'wallet_conservation_variance_naira'",
      "'conservation_variance_naira'",
      "'conservation_status'",
      "'status'",
      "'checkpoint_at'",
      "'checkpoint_id'",
      "'cumulative_rows'",
      "'window_end'",
      "'extended_variance_naira'",
      "'extended_has_anomalies'",
      "'extended_alerts'",
      "'streams'",
    ]) {
      expect(metricsFn, `metrics missing key ${key}`).toContain(key);
    }

    // Backward-compatible keys preserved on run_ledger_reconciliation_cron
    for (const key of [
      "'success'",
      "'skipped'",
      "'status'",
      "'circuit_breaker_tripped'",
      "'settlement_lag_seconds'",
      "'window_start'",
      "'window_end'",
      "'cursor_id'",
      "'rows_processed'",
      "'has_more'",
      "'partial_timestamp_batch'",
      "'window_sent'",
      "'window_received'",
      "'total_sent'",
      "'total_received'",
      "'cumulative_rows'",
      "'total_user_wallets_naira'",
      "'wallet_total_source'",
      "'wallet_rollup_updated_at'",
      "'variance'",
      "'extended_variance_naira'",
      "'extended_has_anomalies'",
      "'extended_alerts'",
      "'streams'",
    ]) {
      expect(cronFn, `cron missing key ${key}`).toContain(key);
    }

    // Extended anomalies flag audit log WITHOUT falsely tripping system_controls
    expect(cronFn).toContain("ELSIF v_ext_has_anomalies THEN");
    expect(cronFn).toContain("'ledger_reconciliation_extended_variance'");
    const elsIfIdx = cronFn.indexOf("ELSIF v_ext_has_anomalies THEN");
    const elsIfEnd = cronFn.indexOf("ELSE\n            v_notes := 'Windowed DB audit passed", elsIfIdx);
    expect(cronFn.slice(elsIfIdx, elsIfEnd)).not.toContain("system_controls");
  });

  it("creates 6 partial covering indexes CONCURRENTLY outside any transaction block", () => {
    const rawSql = readRepo(MIG_IDX);
    const sql = stripSqlComments(rawSql);

    expect(sql).not.toMatch(/\bBEGIN\s*;/i);
    expect(sql).not.toMatch(/\bCOMMIT\s*;/i);
    expect(sql).not.toMatch(/\bDO\s+\$\$/i);

    const idxMatches = sql.match(/CREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS/gi) || [];
    expect(idxMatches).toHaveLength(6);
    expect(sql).toContain("idx_ledger_entries_canonical_window");
    expect(sql).toContain("idx_payments_earnings_reconcile_window");
    expect(sql).toContain("idx_payments_agent_comm_reconcile_window");
    expect(sql).toContain("idx_payments_affiliate_reconcile_window");
    expect(sql).toContain("idx_payments_withdrawals_reconcile_window");
    expect(sql).toContain("idx_agent_comm_logs_created_window");
  });
});

describe("MAM #4: evaluateExtendedReconciliationAlerts helper", () => {
  it("stays backward-compatible with legacy pre-MAM-#4 payloads and null/malformed inputs", () => {
    expect(evaluateExtendedReconciliationAlerts(null)).toEqual({
      hasAnomalies: false,
      extendedVarianceNaira: 0,
      extendedVarianceKobo: 0,
      alerts: [],
      streams: null,
      totalPendingShardsNaira: null,
      windowHours: null,
    });

    expect(
      evaluateExtendedReconciliationAlerts({
        total_sent_naira: 1000,
        total_received_naira: 1000,
        variance_naira: 0,
        status: "HEALTHY",
      })
    ).toEqual({
      hasAnomalies: false,
      extendedVarianceNaira: 0,
      extendedVarianceKobo: 0,
      alerts: [],
      streams: null,
      totalPendingShardsNaira: null,
      windowHours: null,
    });
  });

  it("ignores non-finite values and returns healthy when all streams have zero variance", () => {
    const res = evaluateExtendedReconciliationAlerts({
      window_hours: 24,
      total_pending_shards_naira: 12.5,
      extended_variance_naira: "NaN",
      extended_has_anomalies: false,
      extended_alerts: [],
      streams: {
        double_entry: { status: "HEALTHY", variance_naira: 0, unbalanced_pair_count: 0 },
        ad_earnings: { status: "HEALTHY", variance_naira: 0, missing_ledger_count: 0, mismatch_count: 0 },
        agent_commissions: { status: "HEALTHY", variance_naira: 0, missing_ledger_count: 0, mismatch_count: 0 },
        affiliate_yields: { status: "OBSERVED", pending_shards_naira: 12.5 },
        withdrawals: { status: "HEALTHY", variance_naira: 0, amount_mismatch_count: 0, status_mismatch_count: 0 },
      },
    });
    expect(res.hasAnomalies).toBe(false);
    expect(res.extendedVarianceNaira).toBe(0);
    expect(res.alerts).toEqual([]);
    expect(res.totalPendingShardsNaira).toBe(12.5);
    expect(res.windowHours).toBe(24);
  });

  it("detects anomalies in every extended stream even when extended_alerts is omitted", () => {
    const res = evaluateExtendedReconciliationAlerts({
      streams: {
        double_entry: { status: "FLAGGED", variance_naira: 15.25, unbalanced_pair_count: 1 },
        ad_earnings: { status: "HEALTHY", variance_naira: 0, missing_ledger_count: 2, mismatch_count: 0 },
        agent_commissions: { status: "HEALTHY", variance_naira: 3.1, missing_ledger_count: 0, mismatch_count: 1 },
        withdrawals: { status: "HEALTHY", variance_naira: 0, amount_mismatch_count: 0, status_mismatch_count: 1 },
      },
    });

    expect(res.hasAnomalies).toBe(true);
    expect(res.extendedVarianceNaira).toBe(15.25);
    expect(res.extendedVarianceKobo).toBe(1525);
    expect(res.alerts.map((a) => a.stream)).toEqual([
      "double_entry",
      "ad_earnings",
      "agent_commissions",
      "withdrawals",
    ]);
  });

  it("deduplicates alerts when SQL already provided extended_alerts", () => {
    const res = evaluateExtendedReconciliationAlerts({
      extended_has_anomalies: true,
      extended_variance_naira: 42,
      extended_alerts: [
        { stream: "double_entry", variance_naira: 42, message: "SQL imbalance alert" },
      ],
      streams: {
        double_entry: { status: "FLAGGED", variance_naira: 42, unbalanced_pair_count: 2 },
      },
    });
    expect(res.alerts).toHaveLength(1);
    expect(res.alerts[0].message).toBe("SQL imbalance alert");
  });

  it("emits a generic alert if extended_has_anomalies is true with empty details", () => {
    const res = evaluateExtendedReconciliationAlerts({
      extended_has_anomalies: true,
      extended_variance_naira: 9.5,
      extended_alerts: [],
    });
    expect(res.hasAnomalies).toBe(true);
    expect(res.alerts).toHaveLength(1);
    expect(res.alerts[0].stream).toBe("extended");
    expect(res.alerts[0].variance_naira).toBe(9.5);
  });

  it("uses Math.abs for negative signed variance and ignores deferred partial-timestamp double-entry batches", () => {
    const negRes = evaluateExtendedReconciliationAlerts({
      extended_variance_naira: -18.75,
      streams: {
        double_entry: { status: "DEFERRED", partial_timestamp_batch: true, variance_naira: 50, unbalanced_pair_count: 3 },
        agent_commissions: { status: "HEALTHY", variance_naira: -4.2, negative_amount_count: 1 },
        withdrawals: { status: "HEALTHY", variance_naira: 0, legacy_negative_count: 2 },
      },
    });
    expect(negRes.hasAnomalies).toBe(true);
    expect(negRes.extendedVarianceNaira).toBe(18.75);
    expect(negRes.extendedVarianceKobo).toBe(1875);
    expect(negRes.alerts.map((a) => a.stream)).toEqual(["agent_commissions", "withdrawals"]);
    expect(negRes.alerts[0].variance_naira).toBe(4.2);
    expect(negRes.alerts[1].negative_amount_count).toBe(2);
  });
});

describe("MAM #4: POST /api/cron/reconcile-ledger extended stream handling", () => {
  const CRON_SECRET = "mam4-test-cron-secret";
  const rpcMock = vi.fn();
  const systemControlsUpsertMock = vi.fn(async () => ({ error: null }));
  const auditInsertMock = vi.fn(async () => ({ error: null }));
  const reconLogInsertMock = vi.fn();
  const redisSetMock = vi.fn(async () => "OK");
  const redisDelMock = vi.fn(async () => 1);
  const recordSecuritySignalMock = vi.fn(async () => {});

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.CRON_SECRET = CRON_SECRET;

    reconLogInsertMock.mockImplementation((rows: any[]) => ({
      select: () => ({
        single: async () => ({ data: rows[0], error: null }),
      }),
    }));

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcMock,
        from: (table: string) => {
          if (table === "system_controls") {
            return { upsert: systemControlsUpsertMock };
          }
          if (table === "admin_audit_logs") {
            return { insert: auditInsertMock };
          }
          if (table === "system_reconciliation_logs") {
            return { insert: reconLogInsertMock };
          }
          throw new Error(`Unexpected table access: ${table}`);
        },
      },
    }));

    vi.doMock("@/lib/redis", () => ({
      default: {
        set: redisSetMock,
        eval: vi.fn(async () => 1),
        get: vi.fn(async () => null),
        del: redisDelMock,
      },
      isRedisReady: () => true,
    }));

    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: recordSecuritySignalMock,
    }));
  });

  function makeReq() {
    return new NextRequest("http://localhost:3000/api/cron/reconcile-ledger", {
      method: "POST",
      headers: { authorization: `Bearer ${CRON_SECRET}` },
    });
  }

  it("stays HEALTHY and backward-compatible when connected to legacy pre-MAM-#4 RPC output", async () => {
    rpcMock.mockResolvedValueOnce({
      data: {
        total_sent_naira: 500,
        total_received_naira: 500,
        variance_naira: 0,
        reconciliation_in_progress: false,
        total_user_wallets_naira: 2000,
      },
      error: null,
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "HEALTHY",
      transfers_paused: false,
      variance_naira: 0,
      extended_variance_naira: 0,
      extended_has_anomalies: false,
      extended_alerts: [],
      streams: null,
    });
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
    expect(auditInsertMock).not.toHaveBeenCalled();
    expect(recordSecuritySignalMock).not.toHaveBeenCalled();
  });

  it("flags & alerts on extended-stream variance WITHOUT tripping the global P2P circuit breaker", async () => {
    rpcMock.mockResolvedValueOnce({
      data: {
        total_sent_naira: 1000,
        total_received_naira: 1000,
        variance_naira: 0,
        reconciliation_in_progress: false,
        total_user_wallets_naira: 5000,
        window_hours: 24,
        total_pending_shards_naira: 18.75,
        extended_variance_naira: 25.5,
        extended_has_anomalies: true,
        extended_alerts: [
          {
            stream: "ad_earnings",
            variance_naira: 25.5,
            missing_ledger_count: 1,
            mismatch_count: 0,
            message: "Ad earnings <-> ledger_entries parity mismatch: 1 missing, 0 mismatched, variance ₦25.5",
          },
        ],
        streams: {
          double_entry: { status: "HEALTHY", variance_naira: 0, unbalanced_pair_count: 0 },
          ad_earnings: { status: "FLAGGED", variance_naira: 25.5, missing_ledger_count: 1, mismatch_count: 0 },
          agent_commissions: { status: "HEALTHY", variance_naira: 0, pending_shards_naira: 10.25 },
          affiliate_yields: { status: "OBSERVED", pending_shards_naira: 8.5, flush_writes_payments: false },
          withdrawals: { status: "HEALTHY", variance_naira: 0, amount_mismatch_count: 0, status_mismatch_count: 0 },
        },
      },
      error: null,
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "FLAGGED",
      transfers_paused: false,
      variance_naira: 0,
      extended_variance_naira: 25.5,
      extended_has_anomalies: true,
      total_pending_shards_naira: 18.75,
      window_hours: 24,
    });
    expect(body.extended_alerts).toHaveLength(1);
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
    expect(redisSetMock).not.toHaveBeenCalledWith("system:transfers_paused", "true");
    expect(auditInsertMock).toHaveBeenCalledWith([
      expect.objectContaining({
        action: "ledger_reconciliation_extended_variance",
        target_id: "ledger_reconciliation:extended",
      }),
    ]);
    expect(reconLogInsertMock).toHaveBeenCalledWith([
      expect.objectContaining({
        status: "FLAGGED",
        variance_kobo: 2550,
      }),
    ]);
    expect(recordSecuritySignalMock).toHaveBeenCalledWith(
      "ledger_variance_alert",
      expect.objectContaining({ detail: expect.stringContaining("extended_reconciliation_anomaly") })
    );
  });

  it("trips global circuit breaker on P2P variance and still includes extended_alerts", async () => {
    rpcMock.mockResolvedValueOnce({
      data: {
        total_sent_naira: 1050,
        total_received_naira: 1000,
        variance_naira: 50,
        reconciliation_in_progress: false,
        total_user_wallets_naira: 5000,
        extended_variance_naira: 12,
        extended_has_anomalies: true,
        extended_alerts: [{ stream: "double_entry", variance_naira: 12, message: "Unbalanced pair" }],
      },
      error: null,
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "FLAGGED",
      transfers_paused: true,
      variance_naira: 50,
      extended_variance_naira: 12,
      extended_has_anomalies: true,
    });
    expect(systemControlsUpsertMock).toHaveBeenCalledTimes(1);
    expect(redisSetMock).toHaveBeenCalledWith("system:transfers_paused", "true");
    expect(auditInsertMock).toHaveBeenCalledWith([
      expect.objectContaining({
        action: "auto_trip_emergency_circuit_breaker",
        new_state: expect.objectContaining({
          extended_variance_naira: 12,
          extended_alerts: expect.arrayContaining([
            expect.objectContaining({ stream: "double_entry" }),
          ]),
        }),
      }),
    ]);
  });

  it("defers extended-stream alerting while reconciliation_in_progress is true", async () => {
    rpcMock.mockResolvedValueOnce({
      data: {
        total_sent_naira: 1000,
        total_received_naira: 1000,
        variance_naira: 0,
        reconciliation_in_progress: true,
        extended_variance_naira: 50,
        extended_has_anomalies: true,
        extended_alerts: [{ stream: "double_entry", variance_naira: 50, message: "Partial batch" }],
      },
      error: null,
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "HEALTHY",
      reconciliation_in_progress: true,
      transfers_paused: false,
      extended_has_anomalies: false,
    });
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
    expect(auditInsertMock).not.toHaveBeenCalled();
    expect(recordSecuritySignalMock).not.toHaveBeenCalled();
  });
});
