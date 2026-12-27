import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const REPO_ROOT = path.resolve(__dirname, "../..");
const MIG_RPC = "supabase/migrations/20261223190000_ephemeral_ttl_throughput_and_batched_cleanup_rec29.sql";
const MIG_IDX = "supabase/migrations/20261223200000_ephemeral_prune_indexes_rec29.sql";
const CUTOVER = "supabase/maintenance/monthly_partition_cutover.sql";
const PREV_CLEANUP_MIG = "supabase/migrations/20261213210000_preprod_security_rls_and_trigger_hardening.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractFunctionBlock(sql: string, fnSignatureStart: string): string {
  const start = sql.indexOf(fnSignatureStart);
  expect(start, `Missing function start: ${fnSignatureStart}`).toBeGreaterThanOrEqual(0);
  const end = sql.indexOf("$$;", start);
  expect(end, `Missing function terminator $$; for: ${fnSignatureStart}`).toBeGreaterThan(start);
  return sql.slice(start, end + 3);
}

describe("Recommendation #29: Ephemeral TTL throughput, batched suspended_until reset, and partition cutover", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("20261223190000 upgrades prune_ephemeral_operational_tables_batch for >25k/day throughput with SKIP LOCKED and deadline cap", () => {
    const raw = readRepo(MIG_RPC);
    const stripped = stripSqlComments(raw);

    // Overload hygiene: drops legacy 5-arg function before creating 7-arg defaulted RPC
    expect(stripped).toContain(
      "DROP FUNCTION IF EXISTS public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER);",
    );

    const fnBlock = extractFunctionBlock(
      stripped,
      "CREATE OR REPLACE FUNCTION public.prune_ephemeral_operational_tables_batch(",
    );

    // Hardened function-level settings
    expect(fnBlock).toContain("SECURITY DEFINER");
    expect(fnBlock).toContain("SET search_path = public, pg_temp");
    expect(fnBlock).toContain("SET statement_timeout = '25s'");
    expect(fnBlock).toContain("SET lock_timeout = '2s'");

    // Bounded high-throughput looping + wall-clock deadline (using clock_timestamp, NOT frozen now())
    expect(fnBlock).toMatch(/p_batch_limit\s+INTEGER\s+DEFAULT\s+5000/i);
    expect(fnBlock).toMatch(/p_max_batches\s+INTEGER\s+DEFAULT\s+10/i);
    expect(fnBlock).toMatch(/p_max_seconds\s+INTEGER\s+DEFAULT\s+20/i);
    expect(fnBlock).toContain("clock_timestamp() + make_interval(secs => v_max_seconds)");
    expect(fnBlock).toContain("IF clock_timestamp() >= v_deadline THEN");
    expect(fnBlock).toContain("FOR v_batch IN 1..v_max_batches LOOP");

    // All 4 ephemeral streams covered with ordered, SKIP LOCKED bounded deletes
    expect(fnBlock).toContain("FROM public.ad_8h_engagement_windows w");
    expect(fnBlock).toContain("w.channel NOT LIKE 'bm:%'");
    expect(fnBlock).toContain("w.channel LIKE 'bm:%'");
    expect(fnBlock).toContain("ORDER BY w.window_started_at ASC");
    expect(fnBlock).toContain("FOR UPDATE OF w SKIP LOCKED");

    expect(fnBlock).toContain("FROM public.webhook_events e");
    expect(fnBlock).toContain("ORDER BY e.received_at ASC");
    expect(fnBlock).toContain("FOR UPDATE OF e SKIP LOCKED");

    expect(fnBlock).toContain("FROM public.ad_cta_clicks c");
    expect(fnBlock).toContain("NOT EXISTS (");
    expect(fnBlock).toContain("FROM public.addsactive a WHERE a.id = c.ad_id");
    expect(fnBlock).toContain("ORDER BY c.last_clicked_at ASC");
    expect(fnBlock).toContain("FOR UPDATE OF c SKIP LOCKED");

    // Accurate drain/continuation flags returned
    expect(fnBlock).toContain("'hasMore', v_has_more");
    expect(fnBlock).toContain("'stoppedEarly', v_stopped_early");
    expect(fnBlock).toContain("'batchesRun', v_batches_run");

    // Service-role-only execution grant
    expect(stripped).toContain(
      "REVOKE ALL ON FUNCTION public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;",
    );
    expect(stripped).toContain(
      "GRANT EXECUTE ON FUNCTION public.prune_ephemeral_operational_tables_batch(INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER, INTEGER) TO service_role;",
    );

    // pg_cron schedule guard, unschedule-first, staggered non-0/30 minutes, >25k/day math
    expect(stripped).toContain("pg_extension WHERE extname = 'pg_cron'");
    expect(stripped).toContain("cron.unschedule('prune-ephemeral-operational-tables')");
    const schedMatch = stripped.match(
      /cron\.schedule\(\s*'prune-ephemeral-operational-tables',\s*'([^']+)',\s*'SELECT public\.prune_ephemeral_operational_tables_batch\((\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+),\s*(\d+)\);'/,
    );
    expect(schedMatch, "Expected staggered pg_cron schedule for prune-ephemeral-operational-tables").not.toBeNull();
    const cronExpr = schedMatch![1];
    const [minuteField, hourField] = cronExpr.split(" ");
    const minutes = minuteField.split(",").map(Number);
    expect(hourField).toBe("*");
    expect(minutes.every((m) => m !== 0 && m !== 30)).toBe(true);
    const runsPerDay = minutes.length * 24;
    const batchLimit = Number(schedMatch![6]);
    const maxBatches = Number(schedMatch![7]);
    const maxSeconds = Number(schedMatch![8]);
    expect(maxSeconds).toBeLessThan(25);
    const dailyThroughputPerStream = runsPerDay * batchLimit * maxBatches;
    expect(dailyThroughputPerStream).toBeGreaterThan(25_000);
    expect(dailyThroughputPerStream).toBe(4_800_000);

    // No silent swallows or active ILIKE
    expect(stripped).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    expect(stripped).not.toMatch(/\bILIKE\b/i);
  });

  it("20261223190000 ensures ensure_monthly_partitions guards RANGE strategy and allowlists ephemeral tables", () => {
    const stripped = stripSqlComments(readRepo(MIG_RPC));
    const fnBlock = extractFunctionBlock(
      stripped,
      "CREATE OR REPLACE FUNCTION public.ensure_monthly_partitions(",
    );
    expect(fnBlock).toContain("SET search_path = public, pg_temp");
    expect(fnBlock).toContain("SET statement_timeout = '25s'");
    expect(fnBlock).toContain("SET lock_timeout = '2s'");
    expect(fnBlock).toContain("LEFT JOIN pg_partitioned_table pt ON pt.partrelid = c.oid");
    expect(fnBlock).toContain("IF v_partstrat IS DISTINCT FROM 'r' THEN");
    expect(fnBlock).toContain("'not_range_partitioned'");
    // DST/timezone-safe month arithmetic on timezone-naive UTC TIMESTAMP
    expect(fnBlock).toContain("v_base_month TIMESTAMP := date_trunc('month', now() AT TIME ZONE 'UTC');");
    expect(fnBlock).toContain("(v_base_month + make_interval(months => v_i)) AT TIME ZONE 'UTC'");
    expect(fnBlock).toContain("(v_base_month + make_interval(months => v_i + 1)) AT TIME ZONE 'UTC'");
    for (const tbl of [
      "payments",
      "ledger_entries",
      "ad_impressions",
      "webhook_events",
      "ad_8h_engagement_windows",
      "ad_cta_clicks",
    ]) {
      expect(fnBlock).toContain(`'${tbl}'`);
      expect(fnBlock).toContain(`'${tbl}_p'`);
    }
    expect(stripped).toContain(
      "REVOKE ALL ON FUNCTION public.ensure_monthly_partitions(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;",
    );
    expect(stripped).toContain(
      "GRANT EXECUTE ON FUNCTION public.ensure_monthly_partitions(TEXT, INTEGER, INTEGER) TO service_role;",
    );
  });

  it("20261223190000 batches suspended_until reset in run_database_cleanup_cron and preserves ALL existing steps", () => {
    const stripped = stripSqlComments(readRepo(MIG_RPC));
    const fnBlock = extractFunctionBlock(
      stripped,
      "CREATE OR REPLACE FUNCTION public.run_database_cleanup_cron()",
    );

    // Hardened function-level settings
    expect(fnBlock).toContain("SECURITY DEFINER");
    expect(fnBlock).toContain("SET search_path = public, pg_temp");
    expect(fnBlock).toContain("SET statement_timeout = '25s'");
    expect(fnBlock).toContain("SET lock_timeout = '2s'");

    // Bounded SKIP LOCKED loop for suspended_until (zero unbatched UPDATE public.users)
    expect(fnBlock).toContain("v_cooldowns_batch_size CONSTANT INT := 2000;");
    expect(fnBlock).toContain("v_cooldowns_max_batches CONSTANT INT := 10;");
    expect(fnBlock).toContain("clock_timestamp() + INTERVAL '8 seconds'");
    expect(fnBlock).toContain("ORDER BY u_sel.suspended_until ASC, u_sel.id ASC");
    expect(fnBlock).toContain("LIMIT v_cooldowns_batch_size");
    expect(fnBlock).toContain("FOR UPDATE OF u_sel SKIP LOCKED");
    expect(fnBlock).toContain("WHERE u.id = eu.id;");
    expect(fnBlock).toContain("'cooldowns_has_more', v_cooldowns_has_more");
    expect(fnBlock).toContain("'cooldowns_stopped_early', v_cooldowns_stopped_early");

    // Restores statement_timeout/lock_timeout after sub-RPCs that call SET LOCAL without function-level SET
    expect(fnBlock).toMatch(
      /delete_expired_news\(\);[\s\S]{0,80}SET LOCAL statement_timeout = '25s';[\s\S]{0,60}SET LOCAL lock_timeout = '2s';/,
    );
    expect(fnBlock).toMatch(
      /delete_resolved_help_tickets\(\);[\s\S]{0,80}SET LOCAL statement_timeout = '25s';[\s\S]{0,60}SET LOCAL lock_timeout = '2s';/,
    );

    // Verify no bare unbatched `UPDATE public.users SET suspended_until = NULL WHERE suspended_until ...`
    expect(fnBlock).not.toMatch(
      /UPDATE\s+public\.users\s+SET\s+suspended_until\s*=\s*NULL\s+WHERE\s+suspended_until\s+IS\s+NOT\s+NULL/i,
    );

    // Verify every single RPC/step & response key from 20261213210000 is preserved
    const prevFn = extractFunctionBlock(
      stripSqlComments(readRepo(PREV_CLEANUP_MIG)),
      "CREATE OR REPLACE FUNCTION public.run_database_cleanup_cron()",
    );
    const prevKeys = Array.from(prevFn.matchAll(/'([a-z0-9_]+)',\s*v_|'([a-z0-9_]+)',\s*(?:true|NOW)/g))
      .map((m) => m[1] || m[2])
      .filter(Boolean);
    expect(prevKeys.length).toBeGreaterThanOrEqual(10);
    for (const key of prevKeys) {
      expect(fnBlock, `Missing legacy response key '${key}' in run_database_cleanup_cron`).toContain(
        `'${key}'`,
      );
    }

    for (const preservedCall of [
      "FROM public.adds",
      "FROM public.news",
      "public.delete_expired_news()",
      "FROM public.addsactive",
      "public.delete_resolved_help_tickets()",
      "public.reset_inactive_monetized_users()",
      "public.forfeit_dormant_user_balances_60_days()",
      "public.flush_affiliate_yield_shards_atomic(NULL)",
      "public.flush_agent_commission_shards_atomic(NULL, 500)",
      "public.refresh_ad_capacity_stats()",
      "public.purge_expired_recovery_trash(2000, 10)",
    ]) {
      expect(fnBlock).toContain(preservedCall);
    }

    expect(stripped).toContain(
      "REVOKE ALL ON FUNCTION public.run_database_cleanup_cron() FROM PUBLIC, anon, authenticated;",
    );
    expect(stripped).toContain(
      "GRANT EXECUTE ON FUNCTION public.run_database_cleanup_cron() TO service_role;",
    );
  });

  it("20261223200000 creates partial CONCURRENTLY indexes with zero BEGIN/COMMIT/DO blocks", () => {
    const raw = readRepo(MIG_IDX);
    const stripped = stripSqlComments(raw);
    expect(stripped).not.toMatch(/\bBEGIN\s*;/i);
    expect(stripped).not.toMatch(/\bCOMMIT\s*;/i);
    expect(stripped).not.toMatch(/\bDO\s+\$\$/i);
    expect(stripped).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_8h_windows_non_bm_expiry");
    expect(stripped).toContain("WHERE channel NOT LIKE 'bm:%'");
    expect(stripped).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ad_8h_windows_bm_expiry");
    expect(stripped).toContain("WHERE channel LIKE 'bm:%'");
  });

  it("monthly_partition_cutover.sql fixes ad_impressions HASH partitioning, matches Rec #5 ledger_entries, covers all tables, and never auto-drops financial data", () => {
    // Must stay outside supabase/migrations/
    expect(fs.existsSync(path.join(REPO_ROOT, CUTOVER))).toBe(true);
    expect(CUTOVER.startsWith("supabase/maintenance/")).toBe(true);

    const raw = readRepo(CUTOVER);
    // Strip leading `-- ` playbook comment marker so we can validate the documented DDL itself
    const ddl = raw.replace(/^--\s?/gm, "");

    // 1. ad_impressions MUST use HASH (user_email) — NEVER RANGE (last_viewed_at)
    expect(ddl).toContain("PARTITION BY HASH (user_email)");
    expect(ddl).not.toMatch(/CREATE TABLE public\.ad_impressions_p[\s\S]{0,400}PARTITION BY RANGE\s*\(\s*last_viewed_at\s*\)/i);
    expect(ddl).not.toMatch(/SELECT\s+public\.ensure_monthly_partitions\s*\(\s*'ad_impressions_p'/i);
    expect(ddl).toContain("MODULUS 64");
    expect(ddl).toContain("Rec #30");
    expect(ddl).toContain("HASH (user_id)");

    // 2. ledger_entries matches Rec #5 reconciled superset columns & immutability trigger
    for (const col of [
      "id UUID NOT NULL",
      "reference TEXT NOT NULL",
      "sender_email TEXT NOT NULL",
      "recipient_email TEXT NOT NULL",
      "account_id UUID NULL",
      "counterparty_account_id UUID NULL",
      "amount_kobo BIGINT NOT NULL",
      "entry_type TEXT NOT NULL",
      "status TEXT NOT NULL",
      "metadata JSONB NOT NULL",
      "created_at TIMESTAMPTZ NOT NULL",
    ]) {
      expect(ddl).toContain(col);
    }
    expect(ddl).toContain("PRIMARY KEY (id, created_at)");
    expect(ddl).toContain("UNIQUE (reference, created_at)");
    expect(ddl).toContain("trg_ledger_entries_immutable");
    expect(ddl).toContain("prevent_ledger_mutation()");
    expect(ddl).toContain("idx_ledger_entries_p_account_created");

    // 3. All RANGE tables include their partition key in PK/UNIQUE constraints
    expect(ddl).toContain("PRIMARY KEY (provider, event_key, received_at)");
    expect(ddl).toContain("PARTITION BY RANGE (received_at)");

    expect(ddl).toContain("PRIMARY KEY (user_email, ad_id, channel, window_started_at)");
    expect(ddl).toContain("PARTITION BY RANGE (window_started_at)");
    expect(ddl).toContain("95 days"); // bm:% safety note before dropping partitions

    expect(ddl).toContain("PRIMARY KEY (id, first_clicked_at)");
    expect(ddl).toContain("UNIQUE (ad_id, user_email, click_type, first_clicked_at)");
    expect(ddl).toContain("PARTITION BY RANGE (first_clicked_at)");

    expect(ddl).toContain("PARTITION BY RANGE (created_at)");
    expect(ddl).toContain("ALTER TABLE public.payments_p ADD PRIMARY KEY (id, created_at);");
    expect(ddl).toContain("idx_payments_p_transfers_reconcile_cursor");

    // 4. Financial safety: NEVER auto-drop payments or ledger_entries
    expect(ddl).not.toMatch(/^\s*DROP TABLE\s+(?:IF EXISTS\s+)?public\.(?:payments|ledger_entries)_m\d+/im);
    expect(ddl).toContain("payments_archive");
    expect(ddl).toContain("DETACH PARTITION public.payments_m202501 CONCURRENTLY");
    expect(ddl).toContain("DETACH PARTITION public.ledger_entries_m202501 CONCURRENTLY");
    // No crashing DROP CONSTRAINT payments_p_pkey after LIKE ... INCLUDING CONSTRAINTS
    expect(ddl).not.toContain("DROP CONSTRAINT payments_p_pkey");
    expect(ddl).toContain("idx_payments_p_user_created_id_desc");
    expect(ddl).toContain("idx_payments_p_withdrawal_status_created");
    // ad_impressions preserves active Rec #27 indexes & rollback swap
    expect(ddl).toContain("idx_ad_impressions_p_ad_id_user_email_exact");
    expect(ddl).toContain("idx_ad_impressions_p_ad_user_lower");
    expect(ddl).toContain("RENAME TO ad_impressions_legacy");
    // ad_cta_clicks advances sequence and verifies BOTH active ads AND recent last_clicked_at before drop
    expect(ddl).toContain("pg_get_serial_sequence('public.ad_cta_clicks_p', 'id')");
    expect(ddl).toContain("c.last_clicked_at >= NOW() - INTERVAL '90 days'");
    // Variant B NULL-safety for ledger_entries backfill
    expect(ddl).toContain("COALESCE(sender_email, 'platform@paayh.com')");

    // 5. Cutover safety: keyset-paginated backfill (no infinite offset-less loop), atomic rename swap, child rename note, rollback
    expect(ddl).toContain("(received_at, provider, event_key) >");
    expect(ddl).toContain("(window_started_at, user_email, ad_id, channel)");
    expect(ddl).toContain("(first_clicked_at, id) >");
    expect(ddl).toContain("(created_at, id) >");
    expect(ddl).toContain("webhook_events_p_");
    expect(ddl).toContain("ACCESS EXCLUSIVE MODE");
    expect(ddl).toContain("RENAME TO webhook_events_legacy");
    expect(ddl).toContain("Rollback");
  });

  it("pruneEphemeralOperationalTablesTask respects hasMore and stoppedEarly flags cleanly", async () => {
    const rpcCalls: Array<{ fn: string; params: Record<string, any> }> = [];
    const responses = [
      // Case 1: single call deletes 50k rows and reports hasMore=false -> MUST break immediately (no 2nd call)
      {
        windowsDeleted: 50000,
        bookmarkWindowsDeleted: 0,
        webhooksDeleted: 0,
        ctaClicksDeleted: 0,
        hasMore: false,
        stoppedEarly: false,
      },
    ];
    let idx = 0;
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
          rpcCalls.push({ fn, params });
          return { data: responses[idx++] ?? { hasMore: false }, error: null };
        }),
      },
    }));
    const tasks1 = await import("@/lib/cron/databaseCleanupTasks");
    await tasks1.pruneEphemeralOperationalTablesTask();
    expect(rpcCalls).toHaveLength(1);

    // Case 2: stoppedEarly=true with hasMore=true -> MUST stop immediately to respect DB wall-clock budget
    vi.resetModules();
    rpcCalls.length = 0;
    const responses2 = [
      {
        windowsDeleted: 20000,
        bookmarkWindowsDeleted: 5000,
        webhooksDeleted: 0,
        ctaClicksDeleted: 0,
        hasMore: true,
        stoppedEarly: true,
      },
    ];
    let idx2 = 0;
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
          rpcCalls.push({ fn, params });
          return { data: responses2[idx2++] ?? { hasMore: false }, error: null };
        }),
      },
    }));
    const tasks2 = await import("@/lib/cron/databaseCleanupTasks");
    await tasks2.pruneEphemeralOperationalTablesTask();
    expect(rpcCalls).toHaveLength(1);

    // Case 3: hasMore=true and stoppedEarly=false -> loops until hasMore=false
    vi.resetModules();
    rpcCalls.length = 0;
    const responses3 = [
      {
        windowsDeleted: 50000,
        bookmarkWindowsDeleted: 1000,
        webhooksDeleted: 200,
        ctaClicksDeleted: 0,
        hasMore: true,
        stoppedEarly: false,
      },
      {
        windowsDeleted: 12000,
        bookmarkWindowsDeleted: 0,
        webhooksDeleted: 0,
        ctaClicksDeleted: 0,
        hasMore: false,
        stoppedEarly: false,
      },
    ];
    let idx3 = 0;
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
          rpcCalls.push({ fn, params });
          return { data: responses3[idx3++] ?? { hasMore: false }, error: null };
        }),
      },
    }));
    const tasks3 = await import("@/lib/cron/databaseCleanupTasks");
    await tasks3.pruneEphemeralOperationalTablesTask();
    expect(rpcCalls).toHaveLength(2);

    // Case 4: zero-progress response with hasMore=true -> MUST break immediately instead of spinning
    vi.resetModules();
    rpcCalls.length = 0;
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, any>) => {
          rpcCalls.push({ fn, params });
          return {
            data: {
              windowsDeleted: 0,
              bookmarkWindowsDeleted: 0,
              webhooksDeleted: 0,
              ctaClicksDeleted: 0,
              hasMore: true,
              stoppedEarly: false,
            },
            error: null,
          };
        }),
      },
    }));
    const tasks4 = await import("@/lib/cron/databaseCleanupTasks");
    await tasks4.pruneEphemeralOperationalTablesTask();
    expect(rpcCalls).toHaveLength(1);
  });
});
