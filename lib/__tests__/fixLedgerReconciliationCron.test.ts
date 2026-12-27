import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = path.resolve(__dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(root, relPath), "utf8");
}

function stripSqlComments(rawSql: string): string {
  return rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

describe("Recommendation #4: reconciliation migrations & CI lint", () => {
  const migDir = path.join(root, "supabase/migrations");
  const rpcMigName = "20261223080000_fix_ledger_reconciliation_cron_and_metrics.sql";
  const idxMigName = "20261223090000_payments_reconcile_composite_index.sql";

  it("passes every .github/workflows/db-migration.yml lint rule across all migrations", () => {
    const legacyKnownDuplicates = new Set(["003", "008", "20261220020000"]);
    const files = fs
      .readdirSync(migDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    expect(files).toContain(rpcMigName);
    expect(files).toContain(idxMigName);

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

    const seen = new Map<string, string>();
    const errors: string[] = [];

    for (const file of files) {
      const prefix = file.split("_")[0];
      if (seen.has(prefix)) {
        if (!legacyKnownDuplicates.has(prefix) || file >= "20261221") {
          errors.push(`Duplicate migration prefix ${prefix}: ${seen.get(prefix)} & ${file}`);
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
            errors.push(
              `Active ILIKE found in forward migration ${file}:\n  ${disallowedIlikeLines.join("\n  ")}`
            );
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
          errors.push(`Non-CONCURRENTLY CREATE INDEX in ${file}:\n  ${bareIndexLines.join("\n  ")}`);
        }
      }
    }

    expect(errors).toEqual([]);
  });

  it("removes full-table public.users/payments scans and uses >=60s lag + composite cursor in both RPCs", () => {
    const rawSql = readRepoFile(`supabase/migrations/${rpcMigName}`);
    const sql = stripSqlComments(rawSql);

    // Schema columns added idempotently
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS last_reconciled_id UUID NOT NULL");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS cumulative_rows BIGINT NOT NULL DEFAULT 0");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS in_progress_timestamp TIMESTAMPTZ");
    expect(sql).toContain("ALTER TABLE public.ledger_reconciliation_checkpoints ENABLE ROW LEVEL SECURITY;");
    expect(sql).toContain("REVOKE ALL ON TABLE public.ledger_reconciliation_checkpoints FROM PUBLIC, anon, authenticated;");
    expect(sql).toContain("GRANT ALL ON TABLE public.ledger_reconciliation_checkpoints TO service_role;");

    // No full-table scans anywhere in active SQL
    expect(sql).not.toMatch(/FROM\s+public\.users\b/i);
    expect(sql).not.toMatch(/SUM\s*\(\s*GREATEST\s*\(\s*balance/i);
    expect(sql).not.toMatch(/FROM\s+public\.platform_fee_ledger\b/i);
    expect(sql).not.toMatch(/FROM\s+public\.forfeited_balances\b/i);
    expect(sql).not.toMatch(/FROM\s+public\.affiliate_yield_shards\b/i);
    expect(sql).not.toMatch(/FROM\s+public\.agent_commission_shards\b/i);

    // Exact 0-arg signatures preserved (no pg_cron ambiguity)
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.run_ledger_reconciliation_cron()");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.get_admin_reconciliation_metrics()");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.run_ledger_reconciliation_cron() FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.run_ledger_reconciliation_cron() TO service_role;"
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.get_admin_reconciliation_metrics() FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.get_admin_reconciliation_metrics() TO service_role;"
    );

    const metricsStart = sql.indexOf("CREATE OR REPLACE FUNCTION public.get_admin_reconciliation_metrics()");
    const cronStart = sql.indexOf("CREATE OR REPLACE FUNCTION public.run_ledger_reconciliation_cron()");
    const metricsFn = sql.slice(metricsStart, cronStart);
    const cronFn = sql.slice(cronStart);

    for (const [name, fn] of [
      ["get_admin_reconciliation_metrics", metricsFn],
      ["run_ledger_reconciliation_cron", cronFn],
    ] as const) {
      // Settlement lag strictly >= 60s
      const lagMatch = fn.match(/v_settlement_lag\s+CONSTANT\s+INTERVAL\s*:=\s*INTERVAL\s*'(\d+)\s+seconds'/i);
      expect(lagMatch, `${name} settlement lag declaration`).not.toBeNull();
      expect(Number(lagMatch![1]), `${name} settlement lag >= 60s`).toBeGreaterThanOrEqual(60);

      // Security & timeout hardening
      expect(fn, name).toContain("SECURITY DEFINER");
      expect(fn, name).toContain("SET search_path = pg_catalog, public");
      expect(fn, name).toContain("SET LOCAL lock_timeout = '3s'");
      expect(fn, name).toContain("SET LOCAL statement_timeout = '10s'");

      // Incremental composite cursor + strict upper bound + bounded batch + timestamp alignment
      expect(fn, name).toContain("AND (created_at, id) > (v_last_ts, v_last_id)");
      expect(fn, name).toContain("AND created_at < v_cutoff_ts");
      expect(fn, name).toContain("ORDER BY created_at ASC, id ASC");
      expect(fn, name).toContain("LIMIT v_batch_size");
      expect(fn, name).toContain("COALESCE(MIN(created_at) < MAX(created_at), FALSE) AS has_earlier");
      expect(fn, name).toContain("rb.created_at < bs.max_ts");

      // O(1) wallet rollup lookup
      expect(fn, name).toContain("FROM public.platform_stats_rollup");
      expect(fn, name).toContain("WHERE id = 1");

      // Manual reset guard (covers BOTH mismatched and NULL in_progress_timestamp) & COALESCE after SELECT INTO
      expect(fn, name).toContain("v_last_id := COALESCE(v_last_id, v_nil_uuid);");
      expect(fn, name).toContain("v_cum_sent := COALESCE(v_cum_sent, 0.00);");
      expect(fn, name).toContain("v_cum_received := COALESCE(v_cum_received, 0.00);");
      expect(fn, name).toContain("v_cum_rows := COALESCE(v_cum_rows, 0);");
      expect(fn, name).toContain("IF v_in_progress_ts IS NULL OR v_in_progress_ts <> v_last_ts THEN");
      expect(fn, name).toContain("WHEN lock_not_available THEN");
    }

    // run_ledger_reconciliation_cron persists stale cursor cleanup even when skipping on no_settled_window
    expect(cronFn).toContain("v_cursor_reset_needed");
    expect(cronFn).toContain("IF v_cursor_reset_needed THEN");

    // reset_money_for_kora_live.sql resets new composite cursor columns safely
    const resetSql = readRepoFile("scripts/sql/reset_money_for_kora_live.sql");
    expect(resetSql).toContain("column_name = 'last_reconciled_id'");
    expect(resetSql).toContain("last_reconciled_id = '00000000-0000-0000-0000-000000000000'::uuid");
    expect(resetSql).toContain("cumulative_rows = 0");
    expect(resetSql).toContain("in_progress_timestamp = NULL");

    // Explicitly documents known ledger_entries schema divergence
    expect(rawSql).toContain("ledger_entries");
    expect(rawSql).toContain("schema conflict");
  });

  it("creates the composite reconciliation cursor index CONCURRENTLY outside any transaction block", () => {
    const rawSql = readRepoFile(`supabase/migrations/${idxMigName}`);
    const sql = stripSqlComments(rawSql);

    expect(sql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_payments_transfers_reconcile_cursor");
    expect(sql).toContain("ON public.payments (created_at ASC, id ASC)");
    expect(sql).toContain("INCLUDE (type, amount)");
    expect(sql).toContain("WHERE status = 'success' AND type IN ('transfer_sent', 'transfer_received')");
    expect(sql).not.toMatch(/\bBEGIN\s*;/i);
    expect(sql).not.toMatch(/\bCOMMIT\s*;/i);
    expect(sql).not.toMatch(/\bDO\s+\$\$/i);
  });

  it("keeps legacy 20261221030000 migration untouched (forward-only policy)", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261221030000_financial_rpcs_locks_withdrawals_and_reconciliation.sql"
    );
    expect(sql).toContain("INTERVAL '5 seconds'");
  });
});

describe("Recommendation #4: incremental checkpoint reconciliation algorithm simulation", () => {
  const NIL_UUID = "00000000-0000-0000-0000-000000000000";
  const SETTLEMENT_LAG_MS = 120_000;

  type PaymentRow = {
    id: string;
    created_at: number;
    type: "transfer_sent" | "transfer_received";
    status: "success" | "pending" | "failed";
    amount: number;
  };

  type Checkpoint = {
    last_reconciled_at: number;
    last_reconciled_id: string;
    in_progress_timestamp: number | null;
    cumulative_sent: number;
    cumulative_received: number;
    cumulative_rows: number;
  };

  function runCronStep(
    payments: PaymentRow[],
    checkpoint: Checkpoint,
    nowMs: number,
    batchSize: number
  ) {
    const cutoffTs = nowMs - SETTLEMENT_LAG_MS;
    if (checkpoint.in_progress_timestamp === null || checkpoint.in_progress_timestamp !== checkpoint.last_reconciled_at) {
      checkpoint.in_progress_timestamp = null;
      checkpoint.last_reconciled_id = NIL_UUID;
    }

    if (checkpoint.last_reconciled_at >= cutoffTs) {
      return {
        skipped: true,
        reason: "no_settled_window",
        status: checkpoint.cumulative_sent === checkpoint.cumulative_received ? "HEALTHY" : "FLAGGED",
        circuitBreakerTripped: false,
        rowsProcessed: 0,
        partialTimestampBatch: false,
      };
    }

    const startedMidTs =
      checkpoint.in_progress_timestamp !== null || checkpoint.last_reconciled_id !== NIL_UUID;

    const rawBatch = payments
      .filter(
        (p) =>
          p.status === "success" &&
          (p.type === "transfer_sent" || p.type === "transfer_received") &&
          p.created_at < cutoffTs &&
          (p.created_at > checkpoint.last_reconciled_at ||
            (p.created_at === checkpoint.last_reconciled_at && p.id > checkpoint.last_reconciled_id))
      )
      .sort((a, b) => (a.created_at !== b.created_at ? a.created_at - b.created_at : a.id.localeCompare(b.id)))
      .slice(0, batchSize);

    const rowsFetched = rawBatch.length;
    const edgeTs = rowsFetched > 0 ? rawBatch[rowsFetched - 1].created_at : null;
    const minTs = rowsFetched > 0 ? rawBatch[0].created_at : null;
    const hasEarlier = edgeTs !== null && minTs !== null && minTs < edgeTs;

    const safeBatch =
      rowsFetched < batchSize || !hasEarlier
        ? rawBatch
        : rawBatch.filter((r) => r.created_at < edgeTs!);

    let deltaSent = 0;
    let deltaReceived = 0;
    for (const r of safeBatch) {
      if (r.type === "transfer_sent") deltaSent += r.amount;
      if (r.type === "transfer_received") deltaReceived += r.amount;
    }

    let nextTs: number;
    let nextId: string;
    let nextInProgress: number | null;
    let partialTimestampBatch: boolean;
    let hasMore: boolean;

    if (rowsFetched < batchSize) {
      nextTs = cutoffTs;
      nextId = NIL_UUID;
      nextInProgress = null;
      hasMore = false;
      partialTimestampBatch = false;
    } else if (hasEarlier) {
      nextTs = edgeTs!;
      nextId = NIL_UUID;
      nextInProgress = null;
      hasMore = true;
      partialTimestampBatch = false;
    } else {
      nextTs = edgeTs!;
      nextId = safeBatch[safeBatch.length - 1].id;
      nextInProgress = edgeTs!;
      hasMore = true;
      partialTimestampBatch = true;
    }

    const totalSent = Math.round((checkpoint.cumulative_sent + deltaSent) * 100) / 100;
    const totalReceived = Math.round((checkpoint.cumulative_received + deltaReceived) * 100) / 100;
    const deltaVariance = Math.abs(Math.round((deltaSent - deltaReceived) * 100) / 100);
    const cumVariance = Math.abs(Math.round((totalSent - totalReceived) * 100) / 100);

    checkpoint.last_reconciled_at = nextTs;
    checkpoint.last_reconciled_id = nextId;
    checkpoint.in_progress_timestamp = nextInProgress;
    checkpoint.cumulative_sent = totalSent;
    checkpoint.cumulative_received = totalReceived;
    checkpoint.cumulative_rows += safeBatch.length;

    let status: "HEALTHY" | "FLAGGED" = "HEALTHY";
    let circuitBreakerTripped = false;
    let variance = 0;

    if (!partialTimestampBatch) {
      variance = startedMidTs ? cumVariance : Math.max(deltaVariance, cumVariance);
      if (variance > 0) {
        status = "FLAGGED";
        circuitBreakerTripped = true;
      }
    }

    return {
      skipped: false,
      status,
      circuitBreakerTripped,
      rowsProcessed: safeBatch.length,
      hasMore,
      partialTimestampBatch,
      variance,
    };
  }

  it("excludes in-flight transfers inside the 120s settlement lag and reconciles them after settlement", () => {
    const t0 = 1_700_000_000_000;
    const cp: Checkpoint = {
      last_reconciled_at: t0,
      last_reconciled_id: NIL_UUID,
      in_progress_timestamp: null,
      cumulative_sent: 0,
      cumulative_received: 0,
      cumulative_rows: 0,
    };
    const payments: PaymentRow[] = [
      // Only sent leg visible so far, inside 120s settlement lag
      { id: "00000000-0000-4000-8000-000000000001", created_at: t0 + 100_000, type: "transfer_sent", status: "success", amount: 500 },
    ];

    // Run at t0 + 150s -> cutoff = t0 + 30s -> in-flight row excluded
    const r1 = runCronStep(payments, cp, t0 + 150_000, 100);
    expect(r1).toMatchObject({ skipped: false, status: "HEALTHY", circuitBreakerTripped: false, rowsProcessed: 0 });
    expect(cp.last_reconciled_at).toBe(t0 + 30_000);

    // Matching received leg commits with the same created_at before settlement lag expires
    payments.push({
      id: "00000000-0000-4000-8000-000000000002",
      created_at: t0 + 100_000,
      type: "transfer_received",
      status: "success",
      amount: 500,
    });

    // Run at t0 + 230s -> cutoff = t0 + 110s -> both legs settled & reconciled together
    const r2 = runCronStep(payments, cp, t0 + 230_000, 100);
    expect(r2).toMatchObject({ skipped: false, status: "HEALTHY", circuitBreakerTripped: false, rowsProcessed: 2, variance: 0 });
    expect(cp.cumulative_sent).toBe(500);
    expect(cp.cumulative_received).toBe(500);
    expect(cp.cumulative_rows).toBe(2);
  });

  it("trims batch boundaries to complete timestamps so identical created_at pairs are never split, dropped, or double-counted", () => {
    const t0 = 1_700_000_000_000;
    const cp: Checkpoint = {
      last_reconciled_at: t0,
      last_reconciled_id: NIL_UUID,
      in_progress_timestamp: null,
      cumulative_sent: 0,
      cumulative_received: 0,
      cumulative_rows: 0,
    };

    const payments: PaymentRow[] = [
      // Pair at t0+1s
      { id: "00000000-0000-4000-8000-000000000001", created_at: t0 + 1000, type: "transfer_sent", status: "success", amount: 100 },
      { id: "00000000-0000-4000-8000-000000000002", created_at: t0 + 1000, type: "transfer_received", status: "success", amount: 100 },
      // Pair at t0+2s — batchSize=3 cuts RIGHT BETWEEN sent and received!
      { id: "00000000-0000-4000-8000-000000000003", created_at: t0 + 2000, type: "transfer_sent", status: "success", amount: 250 },
      { id: "00000000-0000-4000-8000-000000000004", created_at: t0 + 2000, type: "transfer_received", status: "success", amount: 250 },
    ];

    const r1 = runCronStep(payments, cp, t0 + 300_000, 3);
    expect(r1).toMatchObject({
      status: "HEALTHY",
      circuitBreakerTripped: false,
      rowsProcessed: 2,
      hasMore: true,
      partialTimestampBatch: false,
    });
    expect(cp.last_reconciled_at).toBe(t0 + 2000);
    expect(cp.last_reconciled_id).toBe(NIL_UUID);
    expect(cp.cumulative_sent).toBe(100);
    expect(cp.cumulative_received).toBe(100);

    const r2 = runCronStep(payments, cp, t0 + 300_000, 3);
    expect(r2).toMatchObject({
      status: "HEALTHY",
      circuitBreakerTripped: false,
      rowsProcessed: 2,
      hasMore: false,
      partialTimestampBatch: false,
    });
    expect(cp.cumulative_sent).toBe(350);
    expect(cp.cumulative_received).toBe(350);
    expect(cp.cumulative_rows).toBe(4);
  });

  it("handles a single identical timestamp spanning 3 batches via composite cursor without false-positive auto-pause", () => {
    const t0 = 1_700_000_000_000;
    const cp: Checkpoint = {
      last_reconciled_at: t0,
      last_reconciled_id: NIL_UUID,
      in_progress_timestamp: null,
      cumulative_sent: 0,
      cumulative_received: 0,
      cumulative_rows: 0,
    };
    const sameTs = t0 + 5000;
    const payments: PaymentRow[] = [
      { id: "00000000-0000-4000-8000-000000000001", created_at: sameTs, type: "transfer_sent", status: "success", amount: 100 },
      { id: "00000000-0000-4000-8000-000000000002", created_at: sameTs, type: "transfer_sent", status: "success", amount: 200 },
      { id: "00000000-0000-4000-8000-000000000003", created_at: sameTs, type: "transfer_sent", status: "success", amount: 300 },
      { id: "00000000-0000-4000-8000-000000000004", created_at: sameTs, type: "transfer_received", status: "success", amount: 300 },
      { id: "00000000-0000-4000-8000-000000000005", created_at: sameTs, type: "transfer_received", status: "success", amount: 300 },
    ];

    const r1 = runCronStep(payments, cp, t0 + 300_000, 2);
    expect(r1).toMatchObject({ status: "HEALTHY", circuitBreakerTripped: false, partialTimestampBatch: true, rowsProcessed: 2 });
    const r2 = runCronStep(payments, cp, t0 + 300_000, 2);
    expect(r2).toMatchObject({ status: "HEALTHY", circuitBreakerTripped: false, partialTimestampBatch: true, rowsProcessed: 2 });
    // Final slice has ONLY +300 received (delta variance = 300), but cumulative is 600 == 600 -> HEALTHY!
    const r3 = runCronStep(payments, cp, t0 + 300_000, 2);
    expect(r3).toMatchObject({ status: "HEALTHY", circuitBreakerTripped: false, partialTimestampBatch: false, rowsProcessed: 1, variance: 0 });
    expect(cp.in_progress_timestamp).toBeNull();
    expect(cp.last_reconciled_id).toBe(NIL_UUID);
    expect(cp.cumulative_sent).toBe(600);
    expect(cp.cumulative_received).toBe(600);
  });

  it("finalizes exact-batch-size single timestamp on the next 0-row run and still catches genuine variance", () => {
    const t0 = 1_700_000_000_000;
    const cp: Checkpoint = {
      last_reconciled_at: t0,
      last_reconciled_id: NIL_UUID,
      in_progress_timestamp: null,
      cumulative_sent: 0,
      cumulative_received: 0,
      cumulative_rows: 0,
    };
    const sameTs = t0 + 5000;
    const payments: PaymentRow[] = [
      { id: "00000000-0000-4000-8000-000000000001", created_at: sameTs, type: "transfer_sent", status: "success", amount: 500 },
      { id: "00000000-0000-4000-8000-000000000002", created_at: sameTs, type: "transfer_sent", status: "success", amount: 200 },
    ];

    const r1 = runCronStep(payments, cp, t0 + 300_000, 2);
    expect(r1).toMatchObject({ status: "HEALTHY", circuitBreakerTripped: false, partialTimestampBatch: true });

    const r2 = runCronStep(payments, cp, t0 + 300_000, 2);
    expect(r2).toMatchObject({
      status: "FLAGGED",
      circuitBreakerTripped: true,
      partialTimestampBatch: false,
      rowsProcessed: 0,
      variance: 700,
    });
  });

  it("skips cleanly with no mutation when last_reconciled_at >= cutoff_ts and handles stale manual resets", () => {
    const t0 = 1_700_000_000_000;
    const cp: Checkpoint = {
      last_reconciled_at: t0,
      last_reconciled_id: "00000000-0000-4000-8000-000000000099",
      in_progress_timestamp: t0 - 10_000, // stale after manual reset
      cumulative_sent: 100,
      cumulative_received: 100,
      cumulative_rows: 2,
    };

    const skipped = runCronStep([], cp, t0 + 60_000, 100);
    expect(skipped).toMatchObject({ skipped: true, reason: "no_settled_window", status: "HEALTHY", circuitBreakerTripped: false });
    expect(cp.in_progress_timestamp).toBeNull();
    expect(cp.last_reconciled_id).toBe(NIL_UUID);
  });
});

describe("Recommendation #4: /api/cron/reconcile-ledger & discrepancyAuditor behavior", () => {
  const CRON_SECRET = "test-reconcile-cron-secret";
  let rpcMock: ReturnType<typeof vi.fn>;
  let redisSetMock: ReturnType<typeof vi.fn>;
  let redisGetMock: ReturnType<typeof vi.fn>;
  let redisMgetMock: ReturnType<typeof vi.fn>;
  let redisDelMock: ReturnType<typeof vi.fn>;
  let systemControlsUpsertMock: ReturnType<typeof vi.fn>;
  let auditInsertMock: ReturnType<typeof vi.fn>;
  let reconLogInsertMock: ReturnType<typeof vi.fn>;
  let fromCalls: Array<{ table: string; ops: Array<{ method: string; args: any[] }> }>;
  let fallbackResponses: Record<string, { data: any; error: any }>;

  function buildFromStub(table: string) {
    const ops: Array<{ method: string; args: any[] }> = [];
    fromCalls.push({ table, ops });

    if (table === "system_controls") {
      return { upsert: (...args: any[]) => systemControlsUpsertMock(...args) };
    }
    if (table === "admin_audit_logs") {
      return { insert: (...args: any[]) => auditInsertMock(...args) };
    }
    if (table === "system_reconciliation_logs") {
      return {
        insert: (...args: any[]) => {
          reconLogInsertMock(...args);
          return {
            select: () => ({
              single: async () => ({ data: { id: "log-1", ...(args[0]?.[0] || {}) }, error: null }),
            }),
          };
        },
      };
    }

    const resolveFallback = () => {
      const typeFilter = ops.find((o) => o.method === "eq" && o.args[0] === "type")?.args[1];
      const key = typeFilter ? `${table}:${typeFilter}` : table;
      return fallbackResponses[key] || { data: [], error: null };
    };

    const builder: any = {
      select: (...args: any[]) => {
        ops.push({ method: "select", args });
        return builder;
      },
      eq: (...args: any[]) => {
        ops.push({ method: "eq", args });
        return builder;
      },
      lt: (...args: any[]) => {
        ops.push({ method: "lt", args });
        return builder;
      },
      maybeSingle: async () => resolveFallback(),
      then: (resolve: any, reject: any) => Promise.resolve(resolveFallback()).then(resolve, reject),
    };
    return builder;
  }

  beforeEach(() => {
    vi.resetModules();
    process.env.CRON_SECRET = CRON_SECRET;
    fromCalls = [];
    fallbackResponses = {
      "payments:transfer_sent": { data: [{ sum: "250.00" }], error: null },
      "payments:transfer_received": { data: [{ sum: "250.00" }], error: null },
      platform_stats_rollup: { data: { total_balance: "1000.00" }, error: null },
    };

    rpcMock = vi.fn(async () => ({ data: null, error: null }));
    redisSetMock = vi.fn(async () => "OK");
    redisGetMock = vi.fn(async () => null);
    redisMgetMock = vi.fn(async () => ["0", "0"]);
    redisDelMock = vi.fn(async () => 1);
    systemControlsUpsertMock = vi.fn(async () => ({ error: null }));
    auditInsertMock = vi.fn(async () => ({ error: null }));
    reconLogInsertMock = vi.fn();

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcMock,
        from: (table: string) => buildFromStub(table),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        set: redisSetMock,
        get: redisGetMock,
        mget: redisMgetMock,
        del: redisDelMock,
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: vi.fn(async () => {}),
    }));
  });

  function makeCronReq() {
    return new NextRequest("http://localhost:3000/api/cron/reconcile-ledger", {
      method: "POST",
      headers: { authorization: `Bearer ${CRON_SECRET}` },
    });
  }

  it("rejects unauthorized requests with 401", async () => {
    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const req = new NextRequest("http://localhost:3000/api/cron/reconcile-ledger", { method: "POST" });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("does NOT false-positive auto-pause when total_user_wallets_naira rollup is unavailable (null)", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "get_admin_reconciliation_metrics") {
        return {
          data: {
            total_sent_naira: 1000,
            total_received_naira: 1000,
            variance_naira: 0,
            total_user_wallets_naira: null,
            wallet_total_source: "unavailable",
            reconciliation_in_progress: false,
            wallet_conservation_variance_naira: null,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeCronReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "HEALTHY",
      transfers_paused: false,
      has_wallet_total: false,
      total_user_wallets_naira: null,
      variance_naira: 0,
    });
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
    expect(auditInsertMock).not.toHaveBeenCalled();
    expect(redisSetMock).not.toHaveBeenCalledWith("system:transfers_paused", "true");
  });

  it("defers circuit-breaker verdict while reconciliation_in_progress is true", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "get_admin_reconciliation_metrics") {
        return {
          data: {
            total_sent_naira: 500,
            total_received_naira: 0,
            variance_naira: 500,
            reconciliation_in_progress: true,
            total_user_wallets_naira: 1000,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeCronReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "HEALTHY",
      reconciliation_in_progress: true,
      transfers_paused: false,
      variance_naira: 0,
    });
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
  });

  it("trips circuit breaker on genuine variance and reads wallet_conservation_variance_naira", async () => {
    rpcMock.mockImplementation(async (name: string) => {
      if (name === "get_admin_reconciliation_metrics") {
        return {
          data: {
            total_sent_naira: 1000,
            total_received_naira: 1000,
            variance_naira: 0,
            wallet_conservation_variance_naira: 75.5,
            total_user_wallets_naira: 5000,
            reconciliation_in_progress: false,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeCronReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "FLAGGED",
      transfers_paused: true,
      variance_naira: 75.5,
      conservation_variance_naira: 75.5,
    });
    expect(systemControlsUpsertMock).toHaveBeenCalledTimes(1);
    expect(redisSetMock).toHaveBeenCalledWith("system:transfers_paused", "true");
  });

  it("uses >=60s settlement lag and platform_stats_rollup (never public.users scan) in RPC-unavailable fallback", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "rpc timeout" } });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const beforeMs = Date.now();
    const res = await POST(makeCronReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      status: "HEALTHY",
      transfers_paused: false,
      total_user_wallets_naira: 1000,
      has_wallet_total: true,
    });

    // Must never scan public.users in fallback
    expect(fromCalls.some((c) => c.table === "users")).toBe(false);
    expect(fromCalls.some((c) => c.table === "platform_stats_rollup")).toBe(true);

    // Both payments sum queries MUST include .lt("created_at", cutoffIso) >= 60s ago
    const paymentCalls = fromCalls.filter((c) => c.table === "payments");
    expect(paymentCalls).toHaveLength(2);
    for (const call of paymentCalls) {
      const ltOp = call.ops.find((o) => o.method === "lt" && o.args[0] === "created_at");
      expect(ltOp).toBeDefined();
      const cutoffMs = new Date(ltOp!.args[1]).getTime();
      expect(beforeMs - cutoffMs).toBeGreaterThanOrEqual(119_000);
    }
  });

  it("returns 503 without falsely auto-pausing when fallback payments queries fail", async () => {
    rpcMock.mockResolvedValue({ data: null, error: { message: "rpc down" } });
    fallbackResponses["payments:transfer_sent"] = { data: null, error: { message: "statement timeout" } };

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeCronReq());

    expect(res.status).toBe(503);
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
    expect(auditInsertMock).not.toHaveBeenCalled();
    expect(redisSetMock).not.toHaveBeenCalledWith("system:transfers_paused", "true");
  });

  it("skips logging a fake HEALTHY row when RPC returns DEGRADED / lock_busy", async () => {
    rpcMock.mockResolvedValue({
      data: {
        status: "DEGRADED",
        error: "lock_busy",
        reconciliation_in_progress: true,
        variance_naira: 0,
        settlement_lag_seconds: 120,
      },
      error: null,
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const res = await POST(makeCronReq());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      skipped: true,
      status: "DEGRADED",
      reason: "lock_busy",
      transfers_paused: false,
    });
    expect(reconLogInsertMock).not.toHaveBeenCalled();
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
  });

  it("returns 503 without false-positive auto-pause on non-finite RPC or fallback metrics", async () => {
    rpcMock.mockResolvedValueOnce({
      data: {
        total_sent_naira: "1000.00",
        total_received_naira: "1000.00",
        variance_naira: "NaN",
        reconciliation_in_progress: false,
      },
      error: null,
    });

    const { POST } = await import("@/app/api/cron/reconcile-ledger/route");
    const resRpc = await POST(makeCronReq());
    expect(resRpc.status).toBe(503);
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
    expect(reconLogInsertMock).not.toHaveBeenCalled();

    rpcMock.mockResolvedValueOnce({ data: null, error: { message: "rpc down" } });
    fallbackResponses["payments:transfer_sent"] = { data: [{ sum: "not-a-number" }], error: null };
    const resFallback = await POST(makeCronReq());
    expect(resFallback.status).toBe(503);
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();
  });

  it("discrepancyAuditor fails closed on DEGRADED, skips in-progress without false pause, takes Math.abs on variance, and trips on real variance", async () => {
    rpcMock.mockResolvedValueOnce({
      data: { variance_naira: 500, reconciliation_in_progress: true },
      error: null,
    });

    const { runAutomatedDiscrepancyCheck } = await import("@/lib/security/discrepancyAuditor");
    const resInProgress = await runAutomatedDiscrepancyCheck();
    expect(resInProgress).toMatchObject({ healthy: true, circuitBreakerTripped: false, varianceNaira: 0 });
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();

    rpcMock.mockResolvedValueOnce({
      data: { status: "DEGRADED", error: "lock_busy", variance_naira: 250, reconciliation_in_progress: false },
      error: null,
    });
    const resDegraded = await runAutomatedDiscrepancyCheck();
    expect(resDegraded).toMatchObject({
      healthy: false,
      status: "DEGRADED",
      reconciliationError: "lock_busy",
      circuitBreakerTripped: false,
      varianceNaira: 0,
    });
    expect(systemControlsUpsertMock).not.toHaveBeenCalled();

    rpcMock.mockResolvedValueOnce({
      data: {
        total_sent_naira: 500,
        total_received_naira: 400,
        variance_naira: -100,
        reconciliation_in_progress: false,
      },
      error: null,
    });

    const resReal = await runAutomatedDiscrepancyCheck();
    expect(resReal).toMatchObject({ healthy: false, circuitBreakerTripped: true, varianceNaira: 100 });
    expect(systemControlsUpsertMock).toHaveBeenCalledTimes(1);
  });
});
