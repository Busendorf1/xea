import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const root = path.resolve(__dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(root, relPath), "utf8");
}

describe("Recommendation #3: hourly-purge-expired-approved-campaigns migration & CI lint", () => {
  const migDir = path.join(root, "supabase/migrations");
  const newMigName = "20261223070000_fix_hourly_purge_expired_approved_campaigns.sql";
  const newMigPath = `supabase/migrations/${newMigName}`;

  it("passes every .github/workflows/db-migration.yml lint rule across all migrations", () => {
    const legacyKnownDuplicates = new Set(["003", "008", "20261220020000"]);
    const EXACT_NOT_ILIKE_INDEX_ALLOWLIST = new Map([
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
    expect(files).toContain(newMigName);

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
        const stripped = rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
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
            .filter((l) => /\bILIKE\b/i.test(l) && (!allowedLines || !allowedLines.has(l) || l.includes("%")));
          if (disallowedIlikeLines.length > 0) {
            errors.push(`Active ILIKE found in forward migration ${file}`);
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

  it("replaces hourly-purge-expired-approved-campaigns with bounded, paid-guarded, recovery_trash-archiving RPC", () => {
    const rawSql = readRepoFile(newMigPath);
    const sql = rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.purge_expired_approved_campaigns(");
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toContain("SET search_path = pg_catalog, public");
    expect(sql).toContain("SET LOCAL statement_timeout = '5000ms'");
    expect(sql).toContain("SET LOCAL lock_timeout = '1500ms'");
    expect(sql).toContain("LEAST(GREATEST(COALESCE(p_batch_size, 500), 1), 2000)");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.purge_expired_approved_campaigns(INT) FROM PUBLIC, anon, authenticated;"
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.purge_expired_approved_campaigns(INT) TO service_role;"
    );

    // Split into adds & news CTE blocks and verify both independently
    const addsStart = sql.indexOf("WITH doomed_ads AS");
    const newsStart = sql.indexOf("WITH doomed_news AS");
    expect(addsStart).toBeGreaterThan(-1);
    expect(newsStart).toBeGreaterThan(addsStart);

    const addsBlock = sql.slice(addsStart, newsStart);
    const newsBlock = sql.slice(newsStart, sql.indexOf("RETURN jsonb_build_object"));

    for (const [label, block, table, actionType, alias] of [
      ["adds", addsBlock, "public.adds", "'cron_expired_approved_ad'", "a"],
      ["news", newsBlock, "public.news", "'cron_expired_approved_highlight'", "n"],
    ] as const) {
      expect(block, label).toContain(`FROM ${table}`);
      expect(block, label).toContain("COALESCE(payment_status, 'unpaid') <> 'paid'");
      expect(block, label).toContain("COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days'");
      expect(block, label).toContain("LIMIT v_batch_size");
      expect(block, label).toContain("FOR UPDATE SKIP LOCKED");
      expect(block, label).toContain("INSERT INTO public.recovery_trash");
      expect(block, label).toContain(actionType);
      expect(block, label).toContain(
        `public.extract_storage_objects_from_row('${label}', to_jsonb(d))`
      );
      // Archive MUST happen before DELETE in the CTE
      expect(block.indexOf("INSERT INTO public.recovery_trash"), label).toBeLessThan(
        block.indexOf(`DELETE FROM ${table}`)
      );
      expect(block, label).toContain(`WHERE ${alias}.id = ar.source_id::uuid;`);
    }

    // Reschedules the pg_cron job safely inside pg_cron + cron schema guards
    expect(sql).toContain("EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron')");
    expect(sql).toContain("EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'cron')");
    expect(sql).toContain("cron.unschedule('hourly-purge-expired-approved-campaigns')");
    expect(sql).toContain("'hourly-purge-expired-approved-campaigns'");
    expect(sql).toContain("'0 * * * *'");
    expect(sql).toContain("SELECT public.purge_expired_approved_campaigns(500);");

    // Must not use the old premature created_at-only deletion branch
    expect(sql).not.toContain("created_at < NOW() - INTERVAL '3 days' AND admin_statement LIKE 'APPROVED:%'");
    expect(sql).not.toMatch(/\bILIKE\b/i);
  });

  it("confirms run_database_cleanup_cron in 20261213210000 also guards paid campaigns and archives before delete", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261213210000_preprod_security_rls_and_trigger_hardening.sql"
    );
    const start = sql.indexOf("CREATE OR REPLACE FUNCTION public.run_database_cleanup_cron()");
    expect(start).toBeGreaterThan(-1);
    const fn = sql.slice(start, sql.indexOf("REVOKE ALL ON FUNCTION public.run_database_cleanup_cron()", start));

    const paidGuards = fn.match(/COALESCE\(payment_status,\s*'unpaid'\)\s*<>\s*'paid'/g) || [];
    expect(paidGuards.length).toBe(2);
    expect(fn).toContain("INSERT INTO public.recovery_trash");
    expect(fn).toContain("cron_expired_approved_ad");
    expect(fn).toContain("cron_expired_approved_highlight");
    expect(fn).toContain("COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days'");
    expect(fn).toContain("FOR UPDATE SKIP LOCKED");
  });

  it("confirms legacy migration 013 remains untouched (forward-only migration policy)", () => {
    const sql013 = readRepoFile("supabase/migrations/013_campaign_approval_and_statement_sync.sql");
    expect(sql013).toContain("hourly-purge-expired-approved-campaigns");
  });
});

describe("Recommendation #3: cleanupExpiredApprovedCampaigns() app/cron safeguard", () => {
  type FilterOp = { type: string; args: any[] };
  type OrderOp = { col: string; opts?: { ascending?: boolean; nullsFirst?: boolean } };

  let tables: Record<string, any[]>;
  let recordedOps: Array<{
    table: string;
    op: string;
    filters: FilterOp[];
    orders: OrderOp[];
    ids?: string[];
  }>;
  let concurrentPaidIds: Set<string>;
  let injectedErrors: Partial<Record<`${string}:${"select" | "delete"}`, { message: string }>>;
  let archiveMock: ReturnType<typeof vi.fn>;
  let purgeMediaMock: ReturnType<typeof vi.fn>;
  let redisSetMock: ReturnType<typeof vi.fn>;
  let redisReady = true;

  function makeQueryBuilder(table: string) {
    let op: "select" | "delete" = "select";
    const filters: FilterOp[] = [];
    const orders: OrderOp[] = [];
    let limitN = Infinity;

    const applyFilters = (rows: any[]) =>
      rows.filter((row) => {
        for (const f of filters) {
          if (f.type === "like") {
            const [col, pat] = f.args;
            const prefix = String(pat).replace(/%$/, "");
            if (!String(row[col] ?? "").startsWith(prefix)) return false;
          } else if (f.type === "in") {
            const [col, vals] = f.args;
            if (!vals.includes(String(row[col]))) return false;
          } else if (f.type === "or") {
            const expr = String(f.args[0]);
            if (expr === "payment_status.is.null,payment_status.neq.paid") {
              // Simulate PostgreSQL exact case-sensitive comparison so JS defense-in-depth is also exercised
              const val = row.payment_status;
              if (val !== null && val !== undefined && val === "paid") return false;
            } else if (expr === "status.eq.approved_pending_publish,admin_statement.like.APPROVED:*") {
              const statusOk = row.status === "approved_pending_publish";
              const stmtOk =
                typeof row.admin_statement === "string" &&
                row.admin_statement.startsWith("APPROVED:");
              if (!statusOk && !stmtOk) return false;
            } else if (/^approved_at\.lt\.(.+),approved_at\.is\.null$/.test(expr)) {
              const m = expr.match(/^approved_at\.lt\.(.+),approved_at\.is\.null$/)!;
              const cutoffMs = new Date(m[1]).getTime();
              const val = row.approved_at;
              if (val !== null && val !== undefined) {
                const rowMs = new Date(val).getTime();
                if (!(rowMs < cutoffMs)) return false;
              }
            }
          }
        }
        return true;
      });

    const applyOrders = (rows: any[]) => {
      if (orders.length === 0) return rows;
      const copy = [...rows];
      for (const ord of orders) {
        const asc = ord.opts?.ascending !== false;
        const nullsFirst = ord.opts?.nullsFirst ?? asc;
        copy.sort((a, b) => {
          const av = a[ord.col];
          const bv = b[ord.col];
          const aNull = av === null || av === undefined;
          const bNull = bv === null || bv === undefined;
          if (aNull && bNull) return 0;
          if (aNull) return nullsFirst ? -1 : 1;
          if (bNull) return nullsFirst ? 1 : -1;
          const diff = new Date(av).getTime() - new Date(bv).getTime();
          return asc ? diff : -diff;
        });
      }
      return copy;
    };

    const execute = () => {
      recordedOps.push({
        table,
        op,
        filters: [...filters],
        orders: [...orders],
        ids: filters.find((f) => f.type === "in")?.args[1],
      });
      const injectedErr = injectedErrors[`${table}:${op}`];
      if (injectedErr) {
        return { data: null, error: injectedErr };
      }
      const current = tables[table] || [];
      if (op === "select") {
        return { data: applyOrders(applyFilters(current)).slice(0, limitN), error: null };
      }
      // Simulate TOCTOU concurrent payment right before DELETE executes
      const afterRace = current.map((r) =>
        concurrentPaidIds.has(String(r.id)) ? { ...r, payment_status: "paid" } : r
      );
      const doomed = applyFilters(afterRace);
      const doomedIds = new Set(doomed.map((r) => String(r.id)));
      tables[table] = afterRace.filter((r) => !doomedIds.has(String(r.id)));
      return { data: doomed.map((r) => ({ id: r.id })), error: null };
    };

    const builder: any = {
      select: () => builder,
      delete: () => {
        op = "delete";
        return builder;
      },
      like: (...args: any[]) => {
        filters.push({ type: "like", args });
        return builder;
      },
      in: (...args: any[]) => {
        filters.push({ type: "in", args });
        return builder;
      },
      or: (...args: any[]) => {
        filters.push({ type: "or", args });
        return builder;
      },
      order: (col: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) => {
        orders.push({ col, opts });
        return builder;
      },
      limit: (n: number) => {
        limitN = n;
        return builder;
      },
      then: (resolve: any, reject: any) => Promise.resolve(execute()).then(resolve, reject),
    };
    return builder;
  }

  beforeEach(() => {
    vi.resetModules();
    tables = { adds: [], news: [] };
    recordedOps = [];
    concurrentPaidIds = new Set();
    injectedErrors = {};
    redisReady = true;
    archiveMock = vi.fn(async () => "batch-uuid-123");
    purgeMediaMock = vi.fn(async () => undefined);
    redisSetMock = vi.fn(async () => "OK");

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: (table: string) => makeQueryBuilder(table) },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: redisSetMock },
      isRedisReady: () => redisReady,
    }));
    vi.doMock("@/lib/services/recoveryService", () => ({
      archiveRowsToRecoveryTrash: archiveMock,
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      purgeStorageMedia: purgeMediaMock,
    }));
  });

  const isoDaysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

  it("preserves paid (paid/PAID/' paid ') and recently-approved campaigns while archiving & deleting only expired unpaid adds and news", async () => {
    const oldTs = isoDaysAgo(5);
    const freshTs = isoDaysAgo(1);

    tables.adds = [
      { id: "ad-paid", payment_status: "paid", admin_statement: `APPROVED:${oldTs}`, approved_at: oldTs, user_email: "a@x.com", ad_media: "https://x/ad-media/paid.png" },
      { id: "ad-paid-upper", payment_status: "PAID", admin_statement: `APPROVED:${oldTs}`, approved_at: oldTs, user_email: "a@x.com", ad_media: "https://x/ad-media/upper.png" },
      { id: "ad-paid-space", payment_status: " paid ", admin_statement: `APPROVED:${oldTs}`, approved_at: oldTs, user_email: "a@x.com", ad_media: "https://x/ad-media/space.png" },
      { id: "ad-fresh-approved-at", payment_status: "unpaid", admin_statement: `APPROVED:${oldTs}`, approved_at: freshTs, user_email: "a@x.com", ad_media: "https://x/ad-media/fresh.png" },
      { id: "ad-unpaid-exp", payment_status: "unpaid", admin_statement: `APPROVED:${oldTs}`, approved_at: oldTs, user_email: "u1@x.com", ad_media: "https://x/ad-media/exp1.png" },
      { id: "ad-null-exp", payment_status: null, admin_statement: `APPROVED:${oldTs}`, approved_at: null, user_email: "u2@x.com", ad_media_url: "https://x/ad-media/exp2.png" },
    ];

    tables.news = [
      { id: "hl-paid", payment_status: "paid", admin_statement: `APPROVED:${oldTs}`, approved_at: oldTs, user_email: "h@x.com", image_url: "https://x/news/paid.png" },
      { id: "hl-paid-upper", payment_status: "PAID", admin_statement: `APPROVED:${oldTs}`, approved_at: oldTs, user_email: "h@x.com", image_url: "https://x/news/upper.png" },
      { id: "hl-fresh", payment_status: "unpaid", admin_statement: `APPROVED:${oldTs}`, approved_at: freshTs, user_email: "h@x.com", image_url: "https://x/news/fresh.png" },
      { id: "hl-null-exp", payment_status: null, admin_statement: `APPROVED:${oldTs}`, approved_at: null, user_email: "h1@x.com", image_url: "https://x/news/exp1.png" },
    ];

    const { cleanupExpiredApprovedCampaigns } = await import("@/lib/services/cleanupService");
    const res = await cleanupExpiredApprovedCampaigns(true);

    expect(res).toEqual({ adsPurged: 2, newsPurged: 1, skipped: false });

    // Surviving rows
    expect(tables.adds.map((r) => r.id).sort()).toEqual([
      "ad-fresh-approved-at",
      "ad-paid",
      "ad-paid-space",
      "ad-paid-upper",
    ]);
    expect(tables.news.map((r) => r.id).sort()).toEqual([
      "hl-fresh",
      "hl-paid",
      "hl-paid-upper",
    ]);

    // Archived to recovery_trash strictly BEFORE delete for both tables
    expect(archiveMock).toHaveBeenCalledTimes(2);
    expect(archiveMock.mock.calls[0][0]).toMatchObject({
      actionType: "cron_expired_approved_ad",
      sourceTable: "adds",
    });
    expect(archiveMock.mock.calls[0][0].rows.map((r: any) => r.id).sort()).toEqual([
      "ad-null-exp",
      "ad-unpaid-exp",
    ]);
    expect(archiveMock.mock.calls[1][0]).toMatchObject({
      actionType: "cron_expired_approved_highlight",
      sourceTable: "news",
    });
    expect(archiveMock.mock.calls[1][0].rows.map((r: any) => r.id)).toEqual(["hl-null-exp"]);

    // Every SELECT and DELETE enforces payment_status.is.null,payment_status.neq.paid
    for (const table of ["adds", "news"]) {
      const sel = recordedOps.find((o) => o.table === table && o.op === "select");
      const del = recordedOps.find((o) => o.table === table && o.op === "delete");
      expect(sel?.filters).toContainEqual({
        type: "or",
        args: ["payment_status.is.null,payment_status.neq.paid"],
      });
      expect(del?.filters).toContainEqual({
        type: "or",
        args: ["payment_status.is.null,payment_status.neq.paid"],
      });
    }

    // Storage media purged only for actually-deleted rows
    expect(purgeMediaMock).toHaveBeenCalledWith(["https://x/ad-media/exp1.png"], "ad-media", "u1@x.com");
    expect(purgeMediaMock).toHaveBeenCalledWith(["https://x/ad-media/exp2.png"], "ad-media", "u2@x.com");
    expect(purgeMediaMock).toHaveBeenCalledWith(["https://x/news/exp1.png"], "news", "h1@x.com");
    expect(purgeMediaMock).toHaveBeenCalledTimes(3);
  });

  it("aborts DELETE and storage purge when archiveRowsToRecoveryTrash fails (returns null)", async () => {
    const oldTs = isoDaysAgo(5);
    tables.adds = [
      { id: "ad-unpaid-exp", payment_status: "unpaid", admin_statement: `APPROVED:${oldTs}`, user_email: "u@x.com", ad_media: "https://x/ad-media/1.png" },
    ];
    tables.news = [
      { id: "hl-unpaid-exp", payment_status: "unpaid", admin_statement: `APPROVED:${oldTs}`, user_email: "h@x.com", image_url: "https://x/news/1.png" },
    ];
    archiveMock.mockResolvedValue(null);

    const { cleanupExpiredApprovedCampaigns } = await import("@/lib/services/cleanupService");
    const res = await cleanupExpiredApprovedCampaigns(true);

    expect(res).toEqual({ adsPurged: 0, newsPurged: 0, skipped: false });
    expect(tables.adds).toHaveLength(1);
    expect(tables.news).toHaveLength(1);
    expect(recordedOps.filter((o) => o.op === "delete")).toHaveLength(0);
    expect(purgeMediaMock).not.toHaveBeenCalled();
  });

  it("handles TOCTOU concurrent payment between SELECT and DELETE without deleting the row or its media", async () => {
    const oldTs = isoDaysAgo(5);
    tables.adds = [
      { id: "ad-raced", payment_status: "unpaid", admin_statement: `APPROVED:${oldTs}`, user_email: "raced@x.com", ad_media: "https://x/ad-media/raced.png" },
      { id: "ad-unpaid", payment_status: "unpaid", admin_statement: `APPROVED:${oldTs}`, user_email: "del@x.com", ad_media: "https://x/ad-media/del.png" },
    ];
    concurrentPaidIds.add("ad-raced");

    const { cleanupExpiredApprovedCampaigns } = await import("@/lib/services/cleanupService");
    const res = await cleanupExpiredApprovedCampaigns(true);

    expect(res).toEqual({ adsPurged: 1, newsPurged: 0, skipped: false });
    expect(tables.adds).toHaveLength(1);
    expect(tables.adds[0].id).toBe("ad-raced");
    expect(tables.adds[0].payment_status).toBe("paid");
    expect(purgeMediaMock).toHaveBeenCalledTimes(1);
    expect(purgeMediaMock).toHaveBeenCalledWith(["https://x/ad-media/del.png"], "ad-media", "del@x.com");
  });

  it("skips work cleanly when there are no expired rows or Redis throttle lock is held", async () => {
    const freshTs = isoDaysAgo(1);
    tables.adds = [
      { id: "ad-fresh", payment_status: "unpaid", admin_statement: `APPROVED:${freshTs}`, user_email: "u@x.com" },
    ];

    const { cleanupExpiredApprovedCampaigns } = await import("@/lib/services/cleanupService");
    const resEmpty = await cleanupExpiredApprovedCampaigns(true);
    expect(resEmpty).toEqual({ adsPurged: 0, newsPurged: 0, skipped: false });
    expect(archiveMock).not.toHaveBeenCalled();
    expect(purgeMediaMock).not.toHaveBeenCalled();
    expect(recordedOps.filter((o) => o.op === "delete")).toHaveLength(0);

    redisSetMock.mockResolvedValue(null);
    const resThrottled = await cleanupExpiredApprovedCampaigns(false);
    expect(resThrottled).toEqual({ adsPurged: 0, newsPurged: 0, skipped: true });
  });

  it("prevents fresh-row batch starvation and covers status=approved_pending_publish without APPROVED: prefix", async () => {
    const oldTs = isoDaysAgo(5);
    const freshTs = isoDaysAgo(1);

    // 500 fresh approved unpaid ads placed BEFORE the expired rows in table order
    const freshAds = Array.from({ length: 500 }, (_, i) => ({
      id: `ad-fresh-${i}`,
      status: "approved_pending_publish",
      payment_status: "unpaid",
      admin_statement: `APPROVED:${freshTs}`,
      approved_at: freshTs,
      created_at: oldTs,
      user_email: "fresh@x.com",
    }));

    tables.adds = [
      ...freshAds,
      // Expired via status='approved_pending_publish' with NULL admin_statement and valid approved_at
      {
        id: "ad-status-only-exp",
        status: "approved_pending_publish",
        payment_status: "unpaid",
        admin_statement: null,
        approved_at: oldTs,
        created_at: oldTs,
        user_email: "s1@x.com",
      },
      // Expired via status='approved_pending_publish' with NULL approved_at falling back to created_at
      {
        id: "ad-status-created-fallback",
        status: "approved_pending_publish",
        payment_status: null,
        admin_statement: null,
        approved_at: null,
        created_at: oldTs,
        user_email: "s2@x.com",
      },
      // Must SURVIVE: fresh APPROVED: timestamp in admin_statement despite old created_at & NULL approved_at
      {
        id: "ad-fresh-stmt-null-approved-at",
        status: "approved_pending_publish",
        payment_status: "unpaid",
        admin_statement: `APPROVED:${freshTs}`,
        approved_at: null,
        created_at: oldTs,
        user_email: "keep@x.com",
      },
      // Must SURVIVE: unapproved pending_review row with old created_at
      {
        id: "ad-pending-review-old",
        status: "pending_review",
        payment_status: "unpaid",
        admin_statement: null,
        approved_at: null,
        created_at: oldTs,
        user_email: "pending@x.com",
      },
    ];

    tables.news = [
      {
        id: "hl-status-only-exp",
        status: "approved_pending_publish",
        payment_status: "unpaid",
        admin_statement: null,
        approved_at: oldTs,
        created_at: oldTs,
        user_email: "hs@x.com",
      },
    ];

    const { cleanupExpiredApprovedCampaigns } = await import("@/lib/services/cleanupService");
    const res = await cleanupExpiredApprovedCampaigns(true);

    expect(res).toEqual({ adsPurged: 2, newsPurged: 1, skipped: false });
    expect(tables.adds.some((r) => r.id === "ad-status-only-exp")).toBe(false);
    expect(tables.adds.some((r) => r.id === "ad-status-created-fallback")).toBe(false);
    expect(tables.adds.some((r) => r.id === "ad-fresh-stmt-null-approved-at")).toBe(true);
    expect(tables.adds.some((r) => r.id === "ad-pending-review-old")).toBe(true);
    expect(tables.news).toHaveLength(0);

    // SELECT queries apply approved filter, unpaid filter, cutoff filter, and oldest-first ordering
    for (const table of ["adds", "news"]) {
      const sel = recordedOps.find((o) => o.table === table && o.op === "select");
      expect(sel?.filters).toContainEqual({
        type: "or",
        args: ["status.eq.approved_pending_publish,admin_statement.like.APPROVED:*"],
      });
      expect(sel?.filters).toContainEqual({
        type: "or",
        args: ["payment_status.is.null,payment_status.neq.paid"],
      });
      expect(
        sel?.filters.some(
          (f) => f.type === "or" && /^approved_at\.lt\..+,approved_at\.is\.null$/.test(String(f.args[0]))
        )
      ).toBe(true);
      expect(sel?.orders).toEqual([
        { col: "approved_at", opts: { ascending: true, nullsFirst: false } },
      ]);
    }
  });

  it("logs warnings instead of silently swallowing DB query/delete errors", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const oldTs = isoDaysAgo(5);
    tables.news = [
      { id: "hl-exp", status: "approved_pending_publish", payment_status: "unpaid", approved_at: oldTs, user_email: "h@x.com" },
    ];
    injectedErrors["adds:select"] = { message: "adds timeout" };
    injectedErrors["news:delete"] = { message: "news delete failed" };

    const { cleanupExpiredApprovedCampaigns } = await import("@/lib/services/cleanupService");
    const res = await cleanupExpiredApprovedCampaigns(true);

    expect(res).toEqual({ adsPurged: 0, newsPurged: 0, skipped: false });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Error querying expired approved ads"),
      "adds timeout"
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("Error deleting expired approved highlights"),
      "news delete failed"
    );
    warnSpy.mockRestore();
  });

  it("serializes chained .or() / .order() / .delete() filters cleanly via real @supabase/postgrest-js", async () => {
    const { PostgrestClient } = await import("@supabase/postgrest-js");
    const capturedUrls: URL[] = [];
    const client = new PostgrestClient("http://localhost:54321", {
      fetch: async (input) => {
        capturedUrls.push(new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url));
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const cutoffIso = "2026-12-20T00:00:00.000Z";

    await client
      .from("adds")
      .select("*")
      .or("status.eq.approved_pending_publish,admin_statement.like.APPROVED:*")
      .or("payment_status.is.null,payment_status.neq.paid")
      .or(`approved_at.lt.${cutoffIso},approved_at.is.null`)
      .order("approved_at", { ascending: true, nullsFirst: false })
      .limit(500);

    await client
      .from("news")
      .delete()
      .in("id", ["11111111-1111-1111-1111-111111111111"])
      .or("payment_status.is.null,payment_status.neq.paid")
      .select("id");

    expect(capturedUrls).toHaveLength(2);
    const [selectUrl, deleteUrl] = capturedUrls;

    expect(selectUrl.searchParams.getAll("or")).toEqual([
      "(status.eq.approved_pending_publish,admin_statement.like.APPROVED:*)",
      "(payment_status.is.null,payment_status.neq.paid)",
      `(approved_at.lt.${cutoffIso},approved_at.is.null)`,
    ]);
    expect(selectUrl.searchParams.get("order")).toBe("approved_at.asc.nullslast");
    expect(selectUrl.searchParams.get("limit")).toBe("500");

    expect(deleteUrl.searchParams.get("id")).toBe("in.(11111111-1111-1111-1111-111111111111)");
    expect(deleteUrl.searchParams.getAll("or")).toEqual([
      "(payment_status.is.null,payment_status.neq.paid)",
    ]);
    expect(deleteUrl.searchParams.get("select")).toBe("id");
  });
});
