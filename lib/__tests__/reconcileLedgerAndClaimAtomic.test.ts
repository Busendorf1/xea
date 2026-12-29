import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const MIG_1 = "supabase/migrations/20261223100000_reconcile_ledger_schema_and_claim_atomic.sql";
const MIG_2 = "supabase/migrations/20261223110000_ledger_entries_reconcile_indexes.sql";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function loadRealSharedBufferShards(): Record<string, unknown> {
  const absPath = path.join(process.cwd(), "supabase/functions/_shared/bufferShards.ts");
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", transpiled);
  fn(
    (s: string) => {
      throw new Error(`Unexpected import in bufferShards.ts: ${s}`);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function loadEdgeModule(
  relPath: string,
  moduleExports: Record<string, Record<string, unknown>>,
  envOverrides: Record<string, string> = {},
): Record<string, unknown> {
  const absPath = path.join(process.cwd(), relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  const customRequire = (specifier: string) => {
    if (specifier in moduleExports) return moduleExports[specifier];
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => null, primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadRealSharedBufferShards();
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const denoStub = {
    env: {
      get: (k: string) => {
        if (k in envOverrides) return envOverrides[k];
        return k === "LEDGER_HMAC_SECRET" ? "test-ledger-hmac-secret-at-least-32-chars-long" : "";
      },
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

describe("Recommendation #5: claim_ad_earning_atomic silent ledger loss & ledger_entries schema reconciliation", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.LEDGER_HMAC_SECRET = "test-ledger-hmac-secret-at-least-32-chars-long";
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forward migrations pass all CI migration-lint rules and preserve non-destructive dual-schema reconciliation", () => {
    const migDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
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
                (!allowedLines || !allowedLines.has(l) || l.includes("%")),
            );
          if (disallowedIlikeLines.length > 0) {
            errors.push(`ILIKE found in ${file}:\n  ${disallowedIlikeLines.join("\n  ")}`);
          }
        }
        const bareIndexes = rawSql.split(/\r?\n/).filter(
          (l) =>
            /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) &&
            !/CONCURRENTLY/i.test(l) &&
            !/ci:allow-blocking-index/i.test(l),
        );
        if (bareIndexes.length > 0) {
          errors.push(`Non-CONCURRENTLY index in ${file}: ${bareIndexes.join("; ")}`);
        }
      }
    }

    expect(errors).toEqual([]);

    const sql1 = readRepo(MIG_1);
    const stripped1 = stripSqlComments(sql1);

    // Zero silent swallows
    expect(stripped1).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS/i);
    // Zero destructive drops on ledger tables
    expect(stripped1).not.toMatch(/DROP\s+TABLE\s+.*ledger_(entries|accounts)/i);
    expect(stripped1).not.toMatch(/DROP\s+COLUMN/i);
    // Non-destructive dual-schema checks
    expect(stripped1).toContain("to_regclass('public.ledger_entries')");
    expect(stripped1).toContain("to_regclass('public.ledger_accounts')");
    expect(stripped1).toContain("information_schema.columns");
    expect(stripped1).toContain("ADD COLUMN IF NOT EXISTS sender_email TEXT");
    expect(stripped1).toContain("ADD COLUMN IF NOT EXISTS recipient_email TEXT");
    expect(stripped1).toContain("ADD COLUMN IF NOT EXISTS account_id UUID");
    expect(stripped1).toContain("ADD COLUMN IF NOT EXISTS counterparty_account_id UUID");
    // Non-rewriting created_at addition (avoids STABLE DEFAULT NOW() table rewrite)
    expect(stripped1).toContain("ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ;");
    expect(stripped1).toContain("ALTER COLUMN created_at SET DEFAULT NOW();");
    // Canonical sorted, case-insensitive ledger_accounts resolution without hot-row lock churn
    expect(stripped1).toContain("WHERE LOWER(user_email) = v_curr_email");
    expect(stripped1).toContain("ON CONFLICT (user_email) DO NOTHING");
    expect(stripped1).toContain("ELSIF v_sender_email < v_recipient_email THEN");
    // Valid, non-partial, non-expression unique index detection on reference
    expect(stripped1).toContain("AND i.indisvalid = TRUE");
    expect(stripped1).toContain("AND i.indisready = TRUE");
    expect(stripped1).toContain("AND i.indpred IS NULL");
    expect(stripped1).toContain("AND i.indexprs IS NULL");
    expect(stripped1).toContain("AND a.attnum > 0");
    // Security & immutability
    expect(stripped1).toContain("ENABLE ROW LEVEL SECURITY");
    expect(stripped1).toContain("REVOKE ALL ON TABLE public.ledger_accounts FROM PUBLIC, anon, authenticated");
    expect(stripped1).toContain("REVOKE ALL ON TABLE public.ledger_entries FROM PUBLIC, anon, authenticated");
    expect(stripped1).toContain("trg_ledger_entries_immutable");
    expect(stripped1).toContain("prevent_ledger_mutation()");
    // Widens ledger_hmac_seals.op_type CHECK for 'earning' using NOT VALID + VALIDATE CONSTRAINT
    expect(stripped1).toContain("CHECK (op_type IN ('withdrawal', 'p2p_transfer', 'refund', 'earning'))");
    expect(stripped1).toContain("NOT VALID");
    expect(stripped1).toContain("VALIDATE CONSTRAINT ledger_hmac_seals_op_type_check");
    // Bounded timeouts
    expect(stripped1).toContain("SET LOCAL lock_timeout = '3s'");
    expect(stripped1).toContain("SET LOCAL statement_timeout = '10s'");
    // Preserves 18% min platform charge & 64-bit advisory locks
    expect(stripped1).toContain("v_raw_cpi * 0.82");
    expect(stripped1).toContain("v_raw_cpi * 0.492");
    expect(stripped1).toContain("hashtextextended(");
    // Fails closed if public.payments is missing
    expect(stripped1).toContain("IF to_regclass('public.payments') IS NULL THEN");
    expect(stripped1).toContain("ERRCODE = '42P01'");
    // Both claim_ad_earning_atomic and execute_p2p_transfer_atomic use write_double_entry_ledger_pair
    const helperCalls = stripped1.match(/PERFORM\s+public\.write_double_entry_ledger_pair\(/g) || [];
    expect(helperCalls.length).toBeGreaterThanOrEqual(2);
    // Idempotency handles both unique and non-unique reference columns
    expect(stripped1).toContain("ON CONFLICT (reference) DO NOTHING");
    expect(stripped1).toContain("WHERE NOT EXISTS (SELECT 1 FROM public.ledger_entries WHERE reference =");
    // Refuses silent drop if NOT NULL account_id cannot be resolved
    expect(stripped1).toContain("ERRCODE = '23502'");

    // Concurrent index migration must NOT be wrapped in BEGIN/COMMIT
    const sql2 = readRepo(MIG_2);
    const stripped2 = stripSqlComments(sql2);
    expect(stripped2).not.toMatch(/\bBEGIN\s*;/i);
    expect(stripped2).not.toMatch(/\bCOMMIT\s*;/i);
    const idxMatches = stripped2.match(/CREATE\s+INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS/gi) || [];
    expect(idxMatches.length).toBe(4);
  });

  it("Edge deactivation.ts does NOT mutate append-only ledger_entries or ledger_hmac_seals (superseded by MAM #6)", () => {
    const src = readRepo("supabase/functions/user-action/deactivation.ts");
    expect(src).not.toMatch(/from\(\s*["']ledger_entries["']\s*\)\s*\.\s*(update|delete|upsert)\s*\(/);
    expect(src).not.toMatch(/from\(\s*["']ledger_hmac_seals["']\s*\)\s*\.\s*(update|delete|upsert)\s*\(/);
    expect(src).toContain("GDPR Art. 17(3)(b)");
  });

  it("Web and Edge ledgerSeal produce byte-for-byte identical HMAC-SHA-256 chained seals for op_type='earning'", async () => {
    const webSeals: Array<Record<string, unknown>> = [];
    const edgeSeals: Array<Record<string, unknown>> = [];

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            order: () => ({
              limit: () => ({
                maybeSingle: async () => ({
                  data: webSeals.length ? webSeals[webSeals.length - 1] : null,
                  error: null,
                }),
              }),
            }),
          }),
          insert: async (row: Record<string, unknown>) => {
            webSeals.push(row);
            return { error: null };
          },
        }),
      },
    }));

    const { recordLedgerSeal, GENESIS_PREV_HASH } = await import("@/lib/security/ledgerSeal");
    const webRes = await recordLedgerSeal({
      reference: "earn_seal_parity_1",
      userEmail: "earner@paayh.com",
      opType: "earning",
      grossAmountNgn: 24.6,
      netAmountNgn: 24.35,
      totalFeeNgn: 0.25,
      bankCode: "",
      accountLast4: "",
    });

    const edgeMod = loadEdgeModule(
      "supabase/functions/_shared/ledgerSeal.ts",
      {},
      {
        UPSTASH_REDIS_REST_URL: "https://test-upstash.local",
        UPSTASH_REDIS_REST_TOKEN: "test-upstash-token",
      },
    );
    const recordLedgerSealEdge = edgeMod.recordLedgerSealEdge as (
      sb: unknown,
      input: Record<string, unknown>,
    ) => Promise<Record<string, unknown> | null>;

    const edgeSupabase = {
      from: () => ({
        select: () => ({
          order: () => ({
            limit: () => ({
              maybeSingle: async () => ({
                data: edgeSeals.length ? edgeSeals[edgeSeals.length - 1] : null,
                error: null,
              }),
            }),
          }),
        }),
        insert: async (row: Record<string, unknown>) => {
          edgeSeals.push(row);
          return { error: null };
        },
      }),
    };

    const origFetch = globalThis.fetch;
    let edgeRes: Record<string, unknown> | null;
    try {
      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify([{ result: "OK" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ) as unknown as typeof fetch;

      edgeRes = await recordLedgerSealEdge(edgeSupabase, {
        reference: "earn_seal_parity_1",
        userEmail: "earner@paayh.com",
        opType: "earning",
        grossAmountNgn: 24.6,
        netAmountNgn: 24.35,
        totalFeeNgn: 0.25,
      });
    } finally {
      globalThis.fetch = origFetch;
    }

    const expectedCanonical = [
      "v1",
      GENESIS_PREV_HASH,
      "earn_seal_parity_1",
      "earner@paayh.com",
      "earning",
      "2460",
      "2435",
      "25",
      "",
      "",
    ].join("|");
    const expectedHash = crypto
      .createHmac("sha256", "test-ledger-hmac-secret-at-least-32-chars-long")
      .update(expectedCanonical)
      .digest("hex");

    expect(webRes?.persisted).toBe(true);
    expect(edgeRes?.persisted).toBe(true);
    expect(webRes?.rowHash).toBe(expectedHash);
    expect(edgeRes?.hmac_seal).toBe(expectedHash);
    expect(webSeals[0].op_type).toBe("earning");
    expect(edgeSeals[0].op_type).toBe("earning");
    expect(webSeals[0].gross_amount_kobo).toBe(2460);
    expect(webSeals[0].net_amount_kobo).toBe(2435);
    expect(webSeals[0].total_fee_kobo).toBe(25);
  });

  it("Web claimFallback rolls back user balance, impression, and ad slot and skips side effects if payments.insert fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const creditAffiliate = vi.fn(async () => {});
    const notifyMilestones = vi.fn(async () => ({ monetizationNotified: false, atwNotified: false }));

    const state = {
      ad: {
        id: "ad-pay-fail",
        user_email: "adv@paayh.com",
        impressions: 10,
        impression_count: 2,
        completed_at: null as string | null,
        cost_per_impression: 50,
        user_frequency_cap: 1,
        ad_type: "business",
      },
      user: {
        id: "u-pay-fail",
        email: "earner@paayh.com",
        balance: 100,
        monetization_clicks: 500,
        monetized: "true",
        has_cancelled_monetization: false,
        atw_tier: "ATW1",
        attention_worth_score: 0.1,
        is_affiliate: false,
        is_career: false,
        mutuals: [],
      },
      impressions: [] as Array<Record<string, unknown>>,
    };

    vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
    vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: creditAffiliate }));
    vi.doMock("@/lib/impressionBuffer", () => ({ bufferAdImpression: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: notifyMilestones,
    }));
    vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedUserCampaigns: vi.fn(async () => {}) }));
    vi.doMock("@/lib/utils/dbAdmin", () => {
      const db = {
        rpc: vi.fn(async () => ({ data: { success: true }, error: null })),
        from: (table: string) => {
          let op: "select" | "update" | "insert" | "delete" = "select";
          let patch: Record<string, unknown> = {};
          const filters: Array<[string, unknown]> = [];
          const exec = () => {
            if (table === "deactivated_users") return { data: null, error: null };
            if (table === "users") {
              const emailFilter = filters.find(([k]) => k === "email")?.[1];
              if (emailFilter === "adv@paayh.com") return { data: null, error: null };
              if (op === "select") return { data: { ...state.user }, error: null };
              if (op === "update") {
                if (filters.every(([k, v]) => (state.user as Record<string, unknown>)[k] === v)) {
                  state.user = { ...state.user, ...patch };
                  return { data: { id: state.user.id }, error: null };
                }
                return { data: null, error: null };
              }
            }
            if (table === "addsactive") {
              if (op === "select") return { data: { ...state.ad }, error: null };
              if (op === "update") {
                if (filters.every(([k, v]) => (state.ad as Record<string, unknown>)[k] === v)) {
                  state.ad = { ...state.ad, ...patch };
                  return { data: { ...state.ad }, error: null };
                }
                return { data: null, error: null };
              }
            }
            if (table === "ad_impressions") {
              if (op === "select") return { data: state.impressions[0] || null, error: null };
              if (op === "insert") {
                state.impressions.push(patch);
                return { data: patch, error: null };
              }
              if (op === "delete") {
                state.impressions = [];
                return { data: null, error: null };
              }
            }
            if (table === "payments" && op === "insert") {
              return { data: null, error: { message: "check constraint violated" } };
            }
            return { data: null, error: null };
          };
          const q: Record<string, unknown> = {
            select: () => q,
            update: (p: Record<string, unknown>) => {
              op = "update";
              patch = p;
              return q;
            },
            insert: (p: Record<string, unknown>) => {
              op = "insert";
              patch = Array.isArray(p) ? p[0] : p;
              return Promise.resolve(exec());
            },
            delete: () => {
              op = "delete";
              return q;
            },
            eq: (k: string, v: unknown) => {
              filters.push([k, v]);
              return q;
            },
            is: (k: string, v: unknown) => {
              filters.push([k, v]);
              return q;
            },
            maybeSingle: () => Promise.resolve(exec()),
            then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
              Promise.resolve(exec()).then(onFulfilled, onRejected),
          };
          return q;
        },
      };
      return { default: db, supabaseAdmin: db };
    });

    const { runEarnClaimFallback } = await import("@/lib/earn/claimFallback");
    const res = await runEarnClaimFallback({
      adId: "ad-pay-fail",
      emailKey: "earner@paayh.com",
      adIdToUnlock: null,
      rawCpi: 50,
      bonusSeconds: 0,
      now: Date.now(),
      evictExhaustedAdCaches: async () => {},
    });

    expect(res.errorResponse?.status).toBe(503);
    const body = await res.errorResponse!.json();
    expect(body.code).toBe("LEDGER_INSERT_FAILED");
    // Full rollback verified
    expect(state.user.balance).toBe(100);
    expect(state.user.monetization_clicks).toBe(500);
    expect(state.ad.impression_count).toBe(2);
    expect(state.impressions).toHaveLength(0);
    // Irreversible side effects were NOT executed
    expect(creditAffiliate).not.toHaveBeenCalled();
    expect(notifyMilestones).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it("Web claimFallback writes balanced double-entry ledger_entries (via RPC and via 42883 direct fallback)", async () => {
    for (const rpcMissing of [false, true]) {
      vi.resetModules();
      const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
      const ledgerInserts: Array<Record<string, unknown>> = [];
      const paymentsInserts: Array<Record<string, unknown>> = [];

      vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
      vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({ bufferAdImpression: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/utils/cache", () => ({ invalidateCachedUserCampaigns: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const db = {
          rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
            rpcCalls.push({ fn, params });
            if (rpcMissing) {
              return { data: null, error: { code: "42883", message: "function does not exist" } };
            }
            return { data: { success: true }, error: null };
          }),
          from: (table: string) => {
            let op: "select" | "update" | "insert" | "delete" = "select";
            let patch: unknown = {};
            const filters: Array<[string, unknown]> = [];
            const exec = () => {
              if (table === "deactivated_users") return { data: null, error: null };
              if (table === "users") {
                const emailFilter = filters.find(([k]) => k === "email")?.[1];
                if (emailFilter === "adv@paayh.com") {
                  return { data: { id: "adv-1", business_name: "Acme Ads" }, error: null };
                }
                if (op === "select") {
                  return {
                    data: {
                      id: "u-1",
                      email: "earner@paayh.com",
                      balance: 100,
                      monetization_clicks: 500,
                      monetized: "true",
                      has_cancelled_monetization: false,
                      atw_tier: "ATW1",
                      attention_worth_score: 0.1,
                      is_affiliate: false,
                      is_career: false,
                      mutuals: [],
                    },
                    error: null,
                  };
                }
                return { data: { id: "u-1" }, error: null };
              }
              if (table === "addsactive") {
                return {
                  data: {
                    id: "ad-le-ok",
                    user_email: "adv@paayh.com",
                    impressions: 10,
                    impression_count: 1,
                    completed_at: null,
                    cost_per_impression: 50,
                    user_frequency_cap: 1,
                    ad_type: "business",
                  },
                  error: null,
                };
              }
              if (table === "payments" && op === "insert") {
                paymentsInserts.push(patch as Record<string, unknown>);
                return { data: patch, error: null };
              }
              if (table === "ledger_entries" && op === "insert") {
                const rows = Array.isArray(patch) ? patch : [patch];
                ledgerInserts.push(...(rows as Array<Record<string, unknown>>));
                return { data: rows, error: null };
              }
              return { data: null, error: null };
            };
            const q: Record<string, unknown> = {
              select: () => q,
              update: (p: unknown) => {
                op = "update";
                patch = p;
                return q;
              },
              insert: (p: unknown) => {
                op = "insert";
                patch = p;
                return Promise.resolve(exec());
              },
              delete: () => {
                op = "delete";
                return q;
              },
              eq: (k: string, v: unknown) => {
                filters.push([k, v]);
                return q;
              },
              is: (k: string, v: unknown) => {
                filters.push([k, v]);
                return q;
              },
              maybeSingle: () => Promise.resolve(exec()),
              then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
                Promise.resolve(exec()).then(onFulfilled, onRejected),
            };
            return q;
          },
        };
        return { default: db, supabaseAdmin: db };
      });

      const { runEarnClaimFallback } = await import("@/lib/earn/claimFallback");
      const res = await runEarnClaimFallback({
        adId: "ad-le-ok",
        emailKey: "earner@paayh.com",
        adIdToUnlock: null,
        rawCpi: 50,
        bonusSeconds: 0,
        now: Date.now(),
        evictExhaustedAdCaches: async () => {},
      });

      expect(res.errorResponse).toBeUndefined();
      expect(paymentsInserts).toHaveLength(1);
      expect(paymentsInserts[0].amount).toBe(24.6);

      if (!rpcMissing) {
        expect(rpcCalls).toHaveLength(1);
        expect(rpcCalls[0].fn).toBe("write_double_entry_ledger_pair");
        expect(rpcCalls[0].params.p_amount_kobo).toBe(2460);
        expect(rpcCalls[0].params.p_sender_email).toBe("adv@paayh.com");
        expect(rpcCalls[0].params.p_recipient_email).toBe("earner@paayh.com");
      } else {
        expect(ledgerInserts).toHaveLength(2);
        const debit = ledgerInserts.find((r) => r.entry_type === "DEBIT");
        const credit = ledgerInserts.find((r) => r.entry_type === "CREDIT");
        expect(debit?.amount_kobo).toBe(2460);
        expect(credit?.amount_kobo).toBe(2460);
        expect(String(debit?.reference)).toMatch(/_debit$/);
        expect(String(credit?.reference)).toMatch(/_credit$/);
      }
    }
  });

  it("Edge claimFallback rolls back balance, impression, and slot and skips side effects when onRecordPayment throws", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const notifyMilestones = vi.fn(async () => ({ monetizationNotified: false, atwNotified: false }));
    const archiveAd = vi.fn(async () => {});
    const state = {
      ad: {
        id: "ad-edge-pay-fail",
        user_email: "adv@paayh.com",
        impressions: 10,
        impression_count: 9,
        completed_at: null as string | null,
        cost_per_impression: 50,
        user_frequency_cap: 1,
        ad_type: "business",
      },
      user: {
        id: "u-edge-pf",
        email: "earner@paayh.com",
        balance: 50,
        monetization_clicks: 500,
        monetized: "true",
        has_cancelled_monetization: false,
        atw_tier: "ATW1",
        attention_worth_score: 0,
        is_affiliate: false,
        is_career: false,
        mutuals: [],
      },
      impressions: [] as Array<Record<string, unknown>>,
    };
    const rpcCalls: string[] = [];

    const edgeMod = loadEdgeModule("supabase/functions/earn-payout/claimFallback.ts", {
      "../_shared/atwEngine.ts": {
        computeAtwTierDetails: () => ({ tier: "ATW1", tierLevel: 1, holdingCap: 30000, isUnlimited: false, score: 0.1 }),
      },
      "../_shared/cors.ts": {
        AFFILIATE_EMAILS: new Set<string>(),
        errorResponse: (msg: string, status: number) =>
          new Response(JSON.stringify({ success: false, error: msg }), { status }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      },
      "../_shared/milestoneNotifications.ts": {
        checkAndInsertEdgeMilestoneNotifications: notifyMilestones,
      },
      "./tokenAndArchive.ts": {
        archiveExhaustedAd: archiveAd,
      },
      "../_shared/targetingRank.ts": {
        computeCampaignBroadeningPlanEdge: () => ({
          effectiveUserCap: 1,
          dailyUserCap: 1,
          minSpacingMs: 86_400_000,
          broadeningStage: 0,
          isUnpaidPlatform: false,
        }),
      },
      "../_shared/retargetCohort.ts": {
        evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true, reservedSlots: 0, unreservedSlots: 1 }),
        loadReservedSlotsByAdIdsEdge: async () => ({}),
      },
    });

    const mockSupabase = {
      rpc: async (fn: string) => {
        rpcCalls.push(fn);
        return { data: null, error: null };
      },
      from: (table: string) => {
        let op: "select" | "update" | "insert" | "delete" = "select";
        let patch: Record<string, unknown> = {};
        const filters: Array<[string, unknown]> = [];
        const exec = () => {
          if (table === "users") {
            const emailFilter = filters.find(([k]) => k === "email")?.[1];
            if (emailFilter === "adv@paayh.com") return { data: null, error: null };
            if (op === "select") return { data: { ...state.user }, error: null };
            if (op === "update") {
              if (filters.every(([k, v]) => (state.user as Record<string, unknown>)[k] === v)) {
                state.user = { ...state.user, ...patch };
                return { data: { id: state.user.id }, error: null };
              }
              return { data: null, error: null };
            }
          }
          if (table === "addsactive") {
            if (op === "select") return { data: { ...state.ad }, error: null };
            if (op === "update") {
              if (filters.every(([k, v]) => (state.ad as Record<string, unknown>)[k] === v)) {
                state.ad = { ...state.ad, ...patch };
                return { data: { ...state.ad }, error: null };
              }
              return { data: null, error: null };
            }
          }
          if (table === "ad_impressions") {
            if (op === "select") return { data: state.impressions[0] || null, error: null };
            if (op === "insert") {
              state.impressions.push(patch);
              return { data: patch, error: null };
            }
            if (op === "delete") {
              state.impressions = [];
              return { data: null, error: null };
            }
          }
          return { data: null, error: null };
        };
        const q: Record<string, unknown> = {
          select: () => q,
          update: (p: Record<string, unknown>) => {
            op = "update";
            patch = p;
            return q;
          },
          insert: (p: Record<string, unknown>) => {
            op = "insert";
            patch = Array.isArray(p) ? p[0] : p;
            return Promise.resolve(exec());
          },
          delete: () => {
            op = "delete";
            return q;
          },
          eq: (k: string, v: unknown) => {
            filters.push([k, v]);
            return q;
          },
          is: (k: string, v: unknown) => {
            filters.push([k, v]);
            return q;
          },
          maybeSingle: () => Promise.resolve(exec()),
          then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            Promise.resolve(exec()).then(onFulfilled, onRejected),
        };
        return q;
      },
    };

    const executeDirectDbEarnFallback = edgeMod.executeDirectDbEarnFallback as (
      params: Record<string, unknown>,
    ) => Promise<Response>;

    const res = await executeDirectDbEarnFallback({
      supabase: mockSupabase,
      adId: "ad-edge-pay-fail",
      cleanEmail: "earner@paayh.com",
      adRow: state.ad,
      currentImpCount: 9,
      targetImpressions: 10,
      rawCpi: 50,
      earnedRate: 24.6,
      onRecordPayment: async () => {
        throw new Error("payments.insert failed: constraint error");
      },
    });

    expect(res.status).toBe(503);
    const data = await res.json();
    expect(data.code).toBe("LEDGER_INSERT_FAILED");
    expect(state.user.balance).toBe(50);
    expect(state.user.monetization_clicks).toBe(500);
    expect(state.ad.impression_count).toBe(9);
    expect(state.ad.completed_at).toBeNull();
    expect(state.impressions).toHaveLength(0);
    expect(notifyMilestones).not.toHaveBeenCalled();
    expect(archiveAd).not.toHaveBeenCalled();
    expect(rpcCalls).not.toContain("credit_affiliate_platform_share_atomic");
    expect(errorSpy).toHaveBeenCalled();
  });

  it("Edge claimProcessor records earning HMAC seal with finalized gross/net/fee after agent commission and skips seal when net_credited=0", async () => {
    const sealCalls: Array<Record<string, unknown>> = [];
    const buildEdge = (claimResult: Record<string, unknown>, commResult?: Record<string, unknown>) =>
      loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
        "../_shared/botDetection.ts": {
          evaluateEarningVelocity: () => ({ isBotSuspect: false }),
        },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          isAdminEmail: () => false,
          jsonResponse: (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
        },
        "../_shared/kinematics.ts": {
          evaluateKinematics: () => ({ isHuman: true, botScore: 0, reasons: [] }),
        },
        "../_shared/ledgerSeal.ts": {
          recordLedgerSealEdge: async (_sb: unknown, input: Record<string, unknown>) => {
            sealCalls.push(input);
            return { hmac_seal: "a".repeat(64), hmac_prev_hash: "0".repeat(64), hmac_seal_version: "v1", persisted: true };
          },
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, dailyUserCap: 1, minSpacingMs: 86_400_000 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockedInRedis: false, lockOwner: "o" }),
          archiveExhaustedAd: async () => {},
          buildEdgeTelemetryReplayKeys: async () => ({
            primary: "used:telemetry:earner@paayh.com:000000000000000000000000",
            coarse: "",
          }),
          checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "h" }),
          commitEdgeEarnTokens: async () => {},
          extractFeedTokenParams: () => ({ token: "t" }),
          releaseEdgeEarnClaimLockAndPace: async () => {},
          verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 20_000 }),
        },
        "./claimGuards.ts": {
          checkPollVoteSatisfiedEdge: async () => true,
          clearEdgePerAdPohRetry: async () => {},
          enrichRpcEarningPaymentMetadata: async () => {},
          incrementEdgePerAdPohRetry: async () => 1,
          MAX_POH_RETRIES: 2,
          POH_CHALLENGE_TYPES: ["tap", "swipe", "hold"],
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false, skipAdCounter: false }),
        },
        "./claimFallback.ts": {
          executeDirectDbEarnFallback: async () => new Response(JSON.stringify({ success: false }), { status: 503 }),
        },
      }).handleEarnClaim as (
        sb: unknown,
        adId: string,
        email: string,
        reqEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

    const makeSb = (claimResult: Record<string, unknown>, commResult?: Record<string, unknown>) => ({
      from: (table: string) => {
        const q: Record<string, unknown> = {
          select: () => q,
          eq: () => q,
          maybeSingle: async () => {
            if (table === "addsactive") {
              return {
                data: {
                  id: "ad-seal-1",
                  user_email: "adv@paayh.com",
                  cost_per_impression: 50,
                  impressions: 100,
                  impression_count: 1,
                  is_admin_post: false,
                },
                error: null,
              };
            }
            return {
              data: {
                id: "u-seal-1",
                email: "earner@paayh.com",
                balance: 100,
                monetization_clicks: 510,
                monetized: "true",
                has_cancelled_monetization: false,
                is_affiliate: false,
                is_career: false,
                mutuals: [],
              },
              error: null,
            };
          },
        };
        return q;
      },
      rpc: async (fn: string) => {
        if (fn === "claim_ad_earning_atomic") return { data: claimResult, error: null };
        if (fn === "apply_agent_commission_atomic") return { data: commResult ?? { applied: false, deducted: 0 }, error: null };
        return { data: { success: true }, error: null };
      },
    });

    // Case 1: Credited earn with agent commission -> sealed with gross/net/fee
    const claimWithComm = {
      success: true,
      net_credited: 24.6,
      new_balance: 124.6,
      clicks: 511,
      is_monetized: true,
      affiliate_credited: true,
      transaction_reference: "earn_ref_seal_1",
      earning_metadata: { brand_name: "Acme" },
    };
    const handler1 = buildEdge(claimWithComm);
    await handler1(
      makeSb(claimWithComm, { applied: true, deducted: 0.25, net_earner_amount: 24.35, earner_new_balance: 124.35 }),
      "ad-seal-1",
      "earner@paayh.com",
      "earner@paayh.com",
      {},
    );
    expect(sealCalls).toHaveLength(1);
    expect(sealCalls[0]).toMatchObject({
      reference: "earn_ref_seal_1",
      userEmail: "earner@paayh.com",
      opType: "earning",
      grossAmountNgn: 24.6,
      netAmountNgn: 24.35,
      totalFeeNgn: 0.25,
    });

    // Case 2: Capped earn (net_credited=0) -> NO seal written
    sealCalls.length = 0;
    const cappedClaim = {
      success: true,
      net_credited: 0,
      new_balance: 30000,
      clicks: 512,
      is_monetized: true,
      is_capped: true,
      affiliate_credited: false,
      transaction_reference: null,
    };
    const handler2 = buildEdge(cappedClaim);
    await handler2(makeSb(cappedClaim), "ad-seal-1", "earner@paayh.com", "earner@paayh.com", {});
    expect(sealCalls).toHaveLength(0);
  });

  it("Web claimProcessor records earning HMAC seal with finalized gross/net/fee after agent commission", async () => {
    const sealRows: Array<Record<string, unknown>> = [];
    vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/cache", () => ({
      atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
      getCachedProfile: vi.fn(async () => null),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/agentSystem", () => ({
      applyAgentCommissionOnEarning: vi.fn(async () => ({
        netEarnerAmount: 24.35,
        deductedAmount: 0.25,
        adjustedEarnerBalance: 124.35,
      })),
    }));
    vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      bufferAdImpression: vi.fn(async () => {}),
      recordL1UserAdImpression: vi.fn(),
    }));
    vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
    vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
      checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/earn/redisSync", () => ({
      syncPostEarnCaches: vi.fn(async () => {}),
      publishEarnSideEffects: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => {
      const client = {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            new_balance: 124.6,
            net_credited: 24.6,
            clicks: 511,
            is_monetized: true,
            affiliate_credited: true,
            transaction_reference: "earn_web_seal_1",
            earning_metadata: { brand_name: "Acme" },
          },
          error: null,
        })),
        from: vi.fn((table: string) => {
          const q: Record<string, unknown> = {
            select: () => q,
            order: () => q,
            limit: () => q,
            update: () => q,
            eq: () => q,
            maybeSingle: async () => ({ data: null, error: null }),
            insert: async (row: Record<string, unknown>) => {
              if (table === "ledger_hmac_seals") sealRows.push(row);
              return { error: null };
            },
            then: (onFulfilled: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(onFulfilled),
          };
          return q;
        }),
      };
      return { default: client, supabaseAdmin: client };
    });

    const { processEarnClaim } = await import("@/lib/earn/claimProcessor");
    const req = new NextRequest("http://localhost:3000/api/earn", { method: "POST" });
    await processEarnClaim({
      request: req,
      adId: "ad-web-seal-1",
      emailKey: "earner@paayh.com",
      rawCpi: 50,
      bonusSeconds: 0,
      attentionSharePercent: 0.492,
      now: Date.now(),
      logToTerminal: () => {},
    });

    expect(sealRows).toHaveLength(1);
    expect(sealRows[0]).toMatchObject({
      reference: "earn_web_seal_1",
      user_email: "earner@paayh.com",
      op_type: "earning",
      gross_amount_kobo: 2460,
      net_amount_kobo: 2435,
      total_fee_kobo: 25,
      bank_code: "",
      account_last4: "",
    });
  });

  it("Edge handleEarnClaim fallback (insertFallbackEarningPayment) syncs IDs/balance, falls back on 42883, rolls back on payments failure, and never orphans payment on RPC throw", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const runScenario = async (mode: "payment_fail" | "rpc_ok" | "rpc_42883" | "rpc_throw") => {
      const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
      const paymentsInserts: Array<Record<string, unknown>> = [];
      const ledgerInserts: Array<Record<string, unknown>> = [];
      const sealCalls: Array<Record<string, unknown>> = [];
      const state = {
        ad: {
          id: "ad-edge-fb-1",
          user_email: "adv@paayh.com",
          impressions: 10,
          impression_count: 1,
          completed_at: null as string | null,
          cost_per_impression: 50,
          user_frequency_cap: 1,
          ad_type: "business",
          is_admin_post: false,
        },
        user: {
          id: "u-earner-42",
          email: "earner@paayh.com",
          balance: 100,
          monetization_clicks: 500,
          monetized: "true",
          has_cancelled_monetization: false,
          atw_tier: "ATW1",
          attention_worth_score: 0.1,
          is_affiliate: false,
          is_career: false,
          mutuals: [],
        },
        impressions: [] as Array<Record<string, unknown>>,
      };

      const corsStub = {
        AFFILIATE_EMAILS: new Set<string>(),
        errorResponse: (msg: string, status: number) =>
          new Response(JSON.stringify({ success: false, error: msg }), { status }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      };

      const fallbackMod = loadEdgeModule("supabase/functions/earn-payout/claimFallback.ts", {
        "../_shared/atwEngine.ts": {
          computeAtwTierDetails: () => ({ tier: "ATW1", tierLevel: 1, holdingCap: 30000, isUnlimited: false, score: 0.1 }),
        },
        "../_shared/cors.ts": corsStub,
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "./tokenAndArchive.ts": { archiveExhaustedAd: async () => {} },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 1,
            dailyUserCap: 1,
            minSpacingMs: 86_400_000,
            broadeningStage: 0,
            isUnpaidPlatform: false,
          }),
        },
        "../_shared/retargetCohort.ts": {
          evaluateFreshCohortEnrollmentEdge: () => ({ allowed: true, reservedSlots: 0, unreservedSlots: 9 }),
          loadReservedSlotsByAdIdsEdge: async () => ({}),
        },
      });

      const procMod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
        "../_shared/botDetection.ts": {
          evaluateEarningVelocity: () => ({ isBotSuspect: false }),
        },
        "../_shared/cors.ts": { ...corsStub, isAdminEmail: () => false },
        "../_shared/kinematics.ts": {
          evaluateKinematics: () => ({ isHuman: true, botScore: 0, reasons: [] }),
        },
        "../_shared/ledgerSeal.ts": {
          recordLedgerSealEdge: async (_sb: unknown, input: Record<string, unknown>) => {
            sealCalls.push(input);
            return { hmac_seal: "b".repeat(64), hmac_prev_hash: "0".repeat(64), hmac_seal_version: "v1", persisted: true };
          },
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: async () => null },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, dailyUserCap: 1, minSpacingMs: 86_400_000 }),
        },
        "./tokenAndArchive.ts": {
          acquireEdgeEarnClaimLockAndPace: async () => ({ ok: true, lockedInRedis: false, lockOwner: "o" }),
          archiveExhaustedAd: async () => {},
          buildEdgeTelemetryReplayKeys: async () => ({
            primary: "used:telemetry:earner@paayh.com:000000000000000000000000",
            coarse: "",
          }),
          checkEdgeEarnTokenReplay: async () => ({ ok: true, tokenHash: "h" }),
          commitEdgeEarnTokens: async () => {},
          extractFeedTokenParams: () => ({ token: "t" }),
          releaseEdgeEarnClaimLockAndPace: async () => {},
          verifyEarnDwellAndTokens: async () => ({ ok: true, viewDuration: 20_000 }),
        },
        "./claimGuards.ts": {
          checkPollVoteSatisfiedEdge: async () => true,
          clearEdgePerAdPohRetry: async () => {},
          enrichRpcEarningPaymentMetadata: async () => {},
          incrementEdgePerAdPohRetry: async () => 1,
          MAX_POH_RETRIES: 2,
          POH_CHALLENGE_TYPES: ["tap", "swipe", "hold"],
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false, skipAdCounter: false }),
        },
        "./claimFallback.ts": fallbackMod,
      });

      const mockSb = {
        rpc: async (fn: string, params: Record<string, unknown>) => {
          rpcCalls.push({ fn, params });
          if (fn === "claim_ad_earning_atomic") {
            return { data: null, error: { code: "42883", message: "function does not exist" } };
          }
          if (fn === "write_double_entry_ledger_pair") {
            if (mode === "rpc_throw") throw new Error("network timeout");
            if (mode === "rpc_42883") return { data: null, error: { code: "42883", message: "function does not exist" } };
            return { data: { success: true }, error: null };
          }
          return { data: { success: true }, error: null };
        },
        from: (table: string) => {
          let op: "select" | "update" | "insert" | "delete" = "select";
          let patch: unknown = {};
          const filters: Array<[string, unknown]> = [];
          const exec = () => {
            if (table === "users") {
              const emailFilter = filters.find(([k]) => k === "email")?.[1];
              if (emailFilter === "adv@paayh.com") {
                return { data: { id: "u-adv-99", business_name: "Acme Ads" }, error: null };
              }
              if (op === "select") return { data: { ...state.user }, error: null };
              if (op === "update") {
                if (filters.every(([k, v]) => (state.user as Record<string, unknown>)[k] === v)) {
                  state.user = { ...state.user, ...(patch as Record<string, unknown>) };
                  return { data: { id: state.user.id }, error: null };
                }
                return { data: null, error: null };
              }
            }
            if (table === "addsactive") {
              if (op === "select") return { data: { ...state.ad }, error: null };
              if (op === "update") {
                if (filters.every(([k, v]) => (state.ad as Record<string, unknown>)[k] === v)) {
                  state.ad = { ...state.ad, ...(patch as Record<string, unknown>) };
                  return { data: { ...state.ad }, error: null };
                }
                return { data: null, error: null };
              }
            }
            if (table === "ad_impressions") {
              if (op === "select") return { data: state.impressions[0] || null, error: null };
              if (op === "insert") {
                const row = Array.isArray(patch) ? patch[0] : patch;
                state.impressions.push(row as Record<string, unknown>);
                return { data: row, error: null };
              }
              if (op === "delete") {
                state.impressions = [];
                return { data: null, error: null };
              }
            }
            if (table === "payments" && op === "insert") {
              if (mode === "payment_fail") {
                return { data: null, error: { message: "payments constraint failed" } };
              }
              paymentsInserts.push(patch as Record<string, unknown>);
              return { data: patch, error: null };
            }
            if (table === "ledger_entries" && op === "insert") {
              const rows = Array.isArray(patch) ? patch : [patch];
              ledgerInserts.push(...(rows as Array<Record<string, unknown>>));
              return { data: rows, error: null };
            }
            return { data: null, error: null };
          };
          const q: Record<string, unknown> = {
            select: () => q,
            update: (p: unknown) => {
              op = "update";
              patch = p;
              return q;
            },
            insert: (p: unknown) => {
              op = "insert";
              patch = p;
              return Promise.resolve(exec());
            },
            delete: () => {
              op = "delete";
              return q;
            },
            eq: (k: string, v: unknown) => {
              filters.push([k, v]);
              return q;
            },
            is: (k: string, v: unknown) => {
              filters.push([k, v]);
              return q;
            },
            maybeSingle: () => Promise.resolve(exec()),
            then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
              Promise.resolve(exec()).then(onFulfilled, onRejected),
          };
          return q;
        },
      };

      const handleEarnClaim = procMod.handleEarnClaim as (
        sb: unknown,
        adId: string,
        email: string,
        reqEmail: string,
        body: Record<string, unknown>,
      ) => Promise<Response>;

      const res = await handleEarnClaim(mockSb, "ad-edge-fb-1", "earner@paayh.com", "earner@paayh.com", {});
      return { res, state, rpcCalls, paymentsInserts, ledgerInserts, sealCalls };
    };

    // A: payments.insert fails -> 503 LEDGER_INSERT_FAILED + full rollback, no seal
    const failRun = await runScenario("payment_fail");
    expect(failRun.res.status).toBe(503);
    expect((await failRun.res.json()).code).toBe("LEDGER_INSERT_FAILED");
    expect(failRun.state.user.balance).toBe(100);
    expect(failRun.state.user.monetization_clicks).toBe(500);
    expect(failRun.state.ad.impression_count).toBe(1);
    expect(failRun.state.impressions).toHaveLength(0);
    expect(failRun.sealCalls).toHaveLength(0);

    // B: RPC succeeds -> passes senderUserId, recipientUserId, recipientBalanceKobo + seals earning
    const okRun = await runScenario("rpc_ok");
    expect(okRun.res.status).toBe(200);
    expect(okRun.paymentsInserts).toHaveLength(1);
    const pairCall = okRun.rpcCalls.find((c) => c.fn === "write_double_entry_ledger_pair");
    expect(pairCall?.params).toMatchObject({
      p_sender_email: "adv@paayh.com",
      p_recipient_email: "earner@paayh.com",
      p_amount_kobo: 2460,
      p_sender_user_id: "u-adv-99",
      p_recipient_user_id: "u-earner-42",
      p_recipient_balance_kobo: 12460,
    });
    expect(okRun.sealCalls).toHaveLength(1);
    expect(okRun.sealCalls[0]).toMatchObject({
      userEmail: "earner@paayh.com",
      opType: "earning",
      grossAmountNgn: 24.6,
      netAmountNgn: 24.6,
      totalFeeNgn: 0,
    });

    // C: Helper missing (42883) -> direct balanced DEBIT/CREDIT pair + seals earning
    const fbRun = await runScenario("rpc_42883");
    expect(fbRun.res.status).toBe(200);
    expect(fbRun.ledgerInserts).toHaveLength(2);
    expect(fbRun.ledgerInserts.find((r) => r.entry_type === "DEBIT")?.amount_kobo).toBe(2460);
    expect(fbRun.ledgerInserts.find((r) => r.entry_type === "CREDIT")?.amount_kobo).toBe(2460);
    expect(fbRun.sealCalls).toHaveLength(1);

    // D: Helper THROWS after payments.insert succeeded -> MUST NOT roll back balance / orphan payment
    errorSpy.mockClear();
    const throwRun = await runScenario("rpc_throw");
    expect(throwRun.res.status).toBe(200);
    expect(throwRun.paymentsInserts).toHaveLength(1);
    expect(throwRun.state.user.balance).toBe(124.6);
    expect(throwRun.state.ad.impression_count).toBe(2);
    expect(throwRun.sealCalls).toHaveLength(1);
    expect(errorSpy).toHaveBeenCalled();
  });
});
