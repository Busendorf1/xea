import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { describe, it, expect, vi, afterEach } from "vitest";

const MIG_MAM6 = "supabase/migrations/20261225190000_harden_deactivation_immutable_ledger_mam6.sql";
const IMMUTABLE_OR_AUDIT_TABLES = [
  "ledger_entries",
  "ledger_hmac_seals",
  "wallet_atomic_ops",
  "platform_fee_ledger",
  "withdrawal_security_audits",
] as const;

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function walkSourceFiles(dirRel: string): string[] {
  const root = path.join(process.cwd(), dirRel);
  if (!fs.existsSync(root)) return [];
  const results: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "__tests__" || entry.name === "node_modules") continue;
        stack.push(full);
      } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
        results.push(path.relative(process.cwd(), full).replace(/\\/g, "/"));
      }
    }
  }
  return results.sort();
}

function loadEdgeDeactivationModule(envOverrides: Record<string, string> = {}) {
  const relPath = "supabase/functions/user-action/deactivation.ts";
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

  const stubMod = (specifier: string) => {
    switch (specifier) {
      case "../_shared/auth.ts":
        return { invalidateEdgeAuthCacheForUser: vi.fn() };
      case "../_shared/categoryPool.ts":
        return { invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}) };
      case "../_shared/cors.ts":
        return {
          errorResponse: (message: string, status = 400, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error: message, ...(extra || {}) }), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
          jsonResponse: (payload: unknown, status = 200) =>
            new Response(JSON.stringify(payload), {
              status,
              headers: { "Content-Type": "application/json" },
            }),
        };
      case "../_shared/rateLimit.ts":
        return { upstashPipeline: vi.fn(async () => null) };
      case "../_shared/walletPin.ts":
        return { verifyTransactionPinEdge: vi.fn(async () => ({ valid: true })) };
      case "../_shared/userIdResolver.ts":
        return {
          evictUserIdCacheEdge: vi.fn(async () => {}),
          primeUserIdCacheEdge: vi.fn(),
          resolveUserIdByEmailEdge: vi.fn(async () => null),
        };
      default:
        throw new Error(`Unexpected import in deactivation.ts: ${specifier}`);
    }
  };

  const envMap: Record<string, string> = {
    PSEUDONYM_SALT: "test-mam6-pseudonym-salt-minimum-32-chars",
    ...envOverrides,
  };
  const denoStub = {
    env: {
      get: (k: string) => envMap[k] ?? "",
    },
  };

  const mod = { exports: {} as { handleDeactivateAccount: (supabase: unknown, cleanEmail: string, body: Record<string, unknown>, req?: Request) => Promise<Response> } };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(stubMod, mod, mod.exports, denoStub);
  return mod.exports;
}

interface RecordedOp {
  table: string;
  action: "select" | "insert" | "update" | "upsert" | "delete";
  payload?: unknown;
  filters: Array<{ method: string; args: unknown[] }>;
  limit?: number;
}

function createFakeSupabase(opts: {
  rpcHandler: (fnName: string, params: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
  selectHandler?: (table: string, filters: RecordedOp["filters"], limit?: number) => { data: unknown; error: { message: string; code?: string } | null };
  mutateHandler?: (op: RecordedOp) => { data?: unknown; error: { message: string; code?: string } | null };
}) {
  const ops: RecordedOp[] = [];
  const rpcs: Array<{ fnName: string; params: Record<string, unknown> }> = [];

  const from = (table: string) => {
    let op: RecordedOp | null = null;
    const ensureOp = (action: RecordedOp["action"], payload?: unknown) => {
      op = { table, action, payload, filters: [] };
      ops.push(op);
      return op;
    };

    const execute = async () => {
      const current = op || ensureOp("select");
      if (current.action === "select") {
        if (opts.selectHandler) return opts.selectHandler(table, current.filters, current.limit);
        if (table === "users") {
          const isEmailEq = current.filters.some((f) => f.method === "eq" && f.args[0] === "email");
          if (isEmailEq) {
            return {
              data: {
                id: "11111111-1111-4111-8111-111111111111",
                email: "agent@example.com",
                username: "megaagent",
                balance: 0,
                mutuals: [],
                referred_by: null,
                profileImage: null,
                wallet_pin_hash: null,
                passphrase: null,
              },
              error: null,
            };
          }
          return { data: [], error: null };
        }
        return { data: [], error: null };
      }
      if (opts.mutateHandler) {
        const res = opts.mutateHandler(current);
        return { data: res.data ?? null, error: res.error ?? null };
      }
      return { data: null, error: null };
    };

    const chain: Record<string, unknown> = {
      select: () => {
        if (!op) ensureOp("select");
        return chain;
      },
      insert: (payload: unknown) => {
        ensureOp("insert", payload);
        return chain;
      },
      update: (payload: unknown) => {
        ensureOp("update", payload);
        return chain;
      },
      upsert: (payload: unknown) => {
        ensureOp("upsert", payload);
        return chain;
      },
      delete: () => {
        ensureOp("delete");
        return chain;
      },
      eq: (col: string, val: unknown) => {
        (op || ensureOp("select")).filters.push({ method: "eq", args: [col, val] });
        return chain;
      },
      in: (col: string, vals: unknown[]) => {
        (op || ensureOp("select")).filters.push({ method: "in", args: [col, vals] });
        return chain;
      },
      or: (expr: string) => {
        (op || ensureOp("select")).filters.push({ method: "or", args: [expr] });
        return chain;
      },
      contains: (col: string, vals: unknown) => {
        (op || ensureOp("select")).filters.push({ method: "contains", args: [col, vals] });
        return chain;
      },
      limit: (n: number) => {
        (op || ensureOp("select")).limit = n;
        return chain;
      },
      maybeSingle: () => execute(),
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        execute().then(resolve, reject),
    };
    return chain;
  };

  return {
    ops,
    rpcs,
    client: {
      from,
      rpc: async (fnName: string, params: Record<string, unknown> = {}) => {
        rpcs.push({ fnName, params });
        return opts.rpcHandler(fnName, params);
      },
      storage: {
        from: () => ({ remove: async () => ({ data: [], error: null }) }),
      },
    },
  };
}

describe("MAM #6 (P1 #2): Immutable ledger/HMAC seal protection & bounded downline deactivation cleanup", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("zero .update()/.delete()/.upsert() calls remain on immutable/sealed/audit ledger tables across app/, lib/, and supabase/functions/", () => {
    const files = [
      ...walkSourceFiles("app"),
      ...walkSourceFiles("lib"),
      ...walkSourceFiles("supabase/functions"),
    ];
    expect(files.length).toBeGreaterThan(50);

    const violations: string[] = [];
    for (const rel of files) {
      const src = readRepo(rel);
      for (const tbl of IMMUTABLE_OR_AUDIT_TABLES) {
        const re = new RegExp(
          `\\.from\\(\\s*["'\`]${tbl}["'\`]\\s*\\)\\s*\\.\\s*(update|delete|upsert)\\s*\\(`,
          "g",
        );
        if (re.test(src)) {
          violations.push(`${rel} mutates ${tbl}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("Edge deactivation.ts fallback makes ZERO mutations on immutable ledger/HMAC tables, persists pseudonym with 42703 fallback, bounds mega-agent downline cleanup, and logs errors", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { handleDeactivateAccount } = loadEdgeDeactivationModule();

    let upsertAttempt = 0;
    const fake = createFakeSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") {
          return { data: null, error: { message: "function unavailable" } };
        }
        if (fnName === "remove_agent_followers_batch") {
          // Simulate mega-agent with >10k downlines (always returns full batch of 1000)
          return { data: 1000, error: null };
        }
        return { data: null, error: null };
      },
      selectHandler: (table, filters, limit) => {
        if (table === "referrals" && filters.some((f) => f.method === "eq" && f.args[0] === "referrer_email")) {
          // Simulate bounded referral chunks of 1000 rows each
          if (limit === 1000) {
            return {
              data: Array.from({ length: 1000 }, (_, i) => ({ id: i + 1 })),
              error: null,
            };
          }
          return { data: [], error: null };
        }
        if (table === "referrals" && filters.some((f) => f.method === "eq" && f.args[0] === "referee_email")) {
          return { data: [{ id: 999999 }], error: null };
        }
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: "11111111-1111-4111-8111-111111111111",
              email: "agent@example.com",
              username: "megaagent",
              balance: 0,
              mutuals: [],
              referred_by: null,
              profileImage: null,
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      },
      mutateHandler: (op) => {
        if (op.table === "deactivated_users" && op.action === "insert") {
          upsertAttempt += 1;
          if (upsertAttempt === 1) {
            return { error: { code: "42703", message: 'column "pseudonym" of relation "deactivated_users" does not exist' } };
          }
          return { error: null };
        }
        if (op.table === "adds" && op.action === "delete") {
          return { error: { message: "simulated adds delete failure" } };
        }
        return { error: null };
      },
    });

    const freshAuthReq = () =>
      new Request("https://edge.test/user-action", {
        headers: {
          Authorization: `Bearer ${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })).toString("base64url")}.sig`,
        },
      });
    const res = await handleDeactivateAccount(fake.client, "agent@example.com", {
      confirmText: "DEACTIVATE",
    }, freshAuthReq());
    expect(res.status).toBe(200);

    // 1. ZERO update/delete/upsert calls on immutable ledger / HMAC / audit tables
    const badOps = fake.ops.filter(
      (o) =>
        (IMMUTABLE_OR_AUDIT_TABLES as readonly string[]).includes(o.table) &&
        (o.action === "update" || o.action === "delete" || o.action === "upsert"),
    );
    expect(badOps).toEqual([]);

    // 2. Tombstone attempted with pseudonym, retried cleanly without pseudonym on 42703
    const tombstones = fake.ops.filter((o) => o.table === "deactivated_users" && o.action === "insert");
    expect(tombstones.length).toBe(2);
    expect((tombstones[0].payload as Record<string, unknown>).pseudonym).toMatch(/^deleted_[0-9a-f]{32}@pseudonym\.paayh\.invalid$/);
    expect(tombstones[1].payload as Record<string, unknown>).not.toBeNull();
    expect("pseudonym" in (tombstones[1].payload as Record<string, unknown>)).toBe(false);

    // 3. remove_agent_followers_batch called with bounded p_limit=1000 and capped at 10 batches
    const batchRpcCalls = fake.rpcs.filter((r) => r.fnName === "remove_agent_followers_batch");
    expect(batchRpcCalls.length).toBe(10);
    for (const c of batchRpcCalls) {
      expect(c.params).toEqual({ p_agent_email: "agent@example.com", p_limit: 1000 });
    }

    // 4. Referrals delete is strictly bounded via .in("id", ids) with 1000-row chunks and capped at 10 batches
    const refDeletes = fake.ops.filter((o) => o.table === "referrals" && o.action === "delete");
    expect(refDeletes.length).toBe(11); // 10 referrer chunks + 1 referee single-row delete
    for (const d of refDeletes) {
      expect(d.filters.some((f) => f.method === "in" && f.args[0] === "id")).toBe(true);
    }

    // 5. Warnings & errors logged instead of silently swallowed
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("pseudonym"))).toBe(true);
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("bounded batch cap"))).toBe(true);
    expect(errSpy.mock.calls.some((args) => String(args[1] ?? args[0]).includes("simulated adds delete failure"))).toBe(true);
  });

  it("Edge deactivation.ts falls back from failing remove_agent_followers_batch RPC to bounded users.referred_by SELECT+UPDATE loop and logs errors", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { handleDeactivateAccount } = loadEdgeDeactivationModule();

    let followerSelectCount = 0;
    const fake = createFakeSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") {
          return { data: null, error: { message: "rpc down" } };
        }
        if (fnName === "remove_agent_followers_batch") {
          return { data: null, error: { message: "rpc missing" } };
        }
        return { data: null, error: null };
      },
      selectHandler: (table, filters, limit) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "referred_by")) {
          followerSelectCount += 1;
          expect(limit).toBe(1000);
          return followerSelectCount === 1
            ? { data: [{ id: "u-1" }, { id: "u-2" }], error: null }
            : { data: [], error: null };
        }
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: "11111111-1111-4111-8111-111111111111",
              email: "agent@example.com",
              username: "agent",
              balance: 0,
              mutuals: [],
              referred_by: null,
              profileImage: null,
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      },
      mutateHandler: (op) => {
        if (op.table === "users" && op.action === "update") {
          return { error: { message: "bounded update error" } };
        }
        return { error: null };
      },
    });

    const freshAuthReq = () =>
      new Request("https://edge.test/user-action", {
        headers: {
          Authorization: `Bearer ${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })).toString("base64url")}.sig`,
        },
      });
    const res = await handleDeactivateAccount(fake.client, "agent@example.com", {
      confirmText: "DEACTIVATE",
    }, freshAuthReq());
    expect(res.status).toBe(200);

    const usersUpdates = fake.ops.filter((o) => o.table === "users" && o.action === "update");
    expect(usersUpdates.length).toBe(1);
    expect(usersUpdates[0].filters).toContainEqual({ method: "in", args: ["id", ["u-1", "u-2"]] });
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("remove_agent_followers_batch"))).toBe(true);
    expect(errSpy.mock.calls.some((args) => String(args[1] ?? args[0]).includes("bounded update error"))).toBe(true);
    expect(errSpy.mock.calls.some((args) => String(args[0]).includes("encountered one or more errors"))).toBe(true);
    // Error path must NOT emit misleading "bounded batch cap" warning
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes("bounded batch cap"))).toBe(false);
  });

  it("Edge deactivation.ts fallback unlinks legacy referral_code, cleans mutuals without N+1 when preloaded, and returns 500 when users.delete fails", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { handleDeactivateAccount } = loadEdgeDeactivationModule();

    const fake = createFakeSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") {
          return { data: null, error: { message: "rpc down" } };
        }
        if (fnName === "remove_agent_followers_batch") {
          return { data: 2, error: null };
        }
        return { data: null, error: null };
      },
      selectHandler: (table, filters, limit) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: "22222222-2222-4222-8222-222222222222",
              email: "agent2@example.com",
              username: "agent2",
              balance: 0,
              mutuals: [],
              referred_by: null,
              referral_code: "PA1234ABCD",
              profileImage: null,
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        if (table === "users" && filters.some((f) => f.method === "contains" && f.args[0] === "mutuals")) {
          expect(limit).toBe(1000);
          return {
            data: [{ email: "peer@example.com", mutuals: ["agent2@example.com", "other@example.com"], mutual_count: 9 }],
            error: null,
          };
        }
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "referred_by")) {
          return { data: [{ id: "legacy-1" }], error: null };
        }
        return { data: [], error: null };
      },
      mutateHandler: (op) => {
        if (op.table === "users" && op.action === "delete") {
          return { error: { message: "users delete failed" } };
        }
        return { error: null };
      },
    });

    const freshAuthReq = () =>
      new Request("https://edge.test/user-action", {
        headers: {
          Authorization: `Bearer ${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })).toString("base64url")}.sig`,
        },
      });
    const res = await handleDeactivateAccount(fake.client, "agent2@example.com", {
      confirmText: "DEACTIVATE",
    }, freshAuthReq());
    expect(res.status).toBe(500);

    // Mixed-case referral_code unlinked via exact SELECT+UPDATE, plus lowercased RPC call
    const rpcTargets = fake.rpcs
      .filter((r) => r.fnName === "remove_agent_followers_batch")
      .map((r) => r.params.p_agent_email);
    expect(rpcTargets).toEqual(["agent2@example.com", "pa1234abcd"]);
    const legacyUnlink = fake.ops.find(
      (o) => o.table === "users" && o.action === "update" && o.filters.some((f) => f.method === "in"),
    );
    expect(legacyUnlink).toBeTruthy();

    // Preloaded mutual updated directly with accurate mutual_count=1 (no extra maybeSingle lookup)
    const peerLookup = fake.ops.filter(
      (o) => o.table === "users" && o.action === "select" && o.filters.some((f) => f.method === "eq" && f.args[1] === "peer@example.com"),
    );
    expect(peerLookup.length).toBe(0);
    const peerUpdate = fake.ops.find(
      (o) => o.table === "users" && o.action === "update" && o.filters.some((f) => f.method === "eq" && f.args[1] === "peer@example.com"),
    );
    expect(peerUpdate?.payload).toEqual({ mutuals: ["other@example.com"], mutual_count: 1 });
    expect(errSpy.mock.calls.some((args) => String(args[1] ?? args[0]).includes("users delete failed"))).toBe(true);
  });

  it("Web POST /api/profile/deactivate fallback uses users.mutuals (never user_mutuals), unlinks referral_code, bounds referrals, and avoids immutable ledger mutations", async () => {
    vi.resetModules();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const fake = createFakeSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") return { data: null, error: { message: "rpc unavailable" } };
        if (fnName === "remove_agent_followers_batch") return { data: 1, error: null };
        return { data: null, error: null };
      },
      selectHandler: (table, filters, limit) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: "33333333-3333-4333-8333-333333333333",
              username: "webagent",
              balance: 0,
              country: "NG",
              referral_code: "PAWEBCODE",
              profileImage: null,
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        if (table === "users" && filters.some((f) => f.method === "contains" && f.args[0] === "mutuals")) {
          expect(limit).toBe(1000);
          return {
            data: [{ email: "holder@example.com", mutuals: ["webagent@example.com", "keep@example.com"], mutual_count: 5 }],
            error: null,
          };
        }
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "referred_by")) {
          return { data: [{ id: "ref-legacy-1" }], error: null };
        }
        if (table === "referrals" && filters.some((f) => f.method === "eq" && f.args[0] === "referee_email")) {
          return { data: [{ id: 77 }], error: null };
        }
        return { data: [], error: null };
      },
      mutateHandler: (op) => {
        if (op.table === "adds" && op.action === "delete") {
          return { error: { message: "adds fallback error" } };
        }
        return { error: null };
      },
    });

    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("webagent@example.com"),
      invalidateAuthStatusCache: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: vi.fn().mockResolvedValue(1), incr: vi.fn().mockResolvedValue(1), set: vi.fn().mockResolvedValue("OK") },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
      invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/agent/agentCache", () => ({
      purgeDeletedUserFromAgentCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      deleteAuth0IdentitiesByEmail: vi.fn().mockResolvedValue(true),
    }));
    vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
      recordLiveTimeseriesTick: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      extractStoragePaths: vi.fn().mockReturnValue([]),
      purgeStorageMedia: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      evictUserIdCache: vi.fn().mockResolvedValue(undefined),
      primeUserIdCache: vi.fn(),
      resolveUserIdByEmail: vi.fn().mockResolvedValue("33333333-3333-4333-8333-333333333333"),
      resolveUserIdsByEmails: vi.fn().mockResolvedValue(new Map()),
    }));

    const { POST } = await import("@/app/api/profile/deactivate/route");
    const req = new NextRequest("http://localhost/api/profile/deactivate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })).toString("base64url")}.sig`,
      },
      body: JSON.stringify({ confirmText: "DEACTIVATE" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    // Never queries non-existent user_mutuals table
    expect(fake.ops.some((o) => o.table === "user_mutuals")).toBe(false);
    // Zero immutable/audit table mutations
    expect(
      fake.ops.filter(
        (o) =>
          (IMMUTABLE_OR_AUDIT_TABLES as readonly string[]).includes(o.table) &&
          (o.action === "update" || o.action === "delete" || o.action === "upsert"),
      ),
    ).toEqual([]);
    // Mutual holder cleaned with accurate mutual_count=1
    const holderUpd = fake.ops.find(
      (o) => o.table === "users" && o.action === "update" && o.filters.some((f) => f.args[1] === "holder@example.com"),
    );
    expect(holderUpd?.payload).toEqual({ mutuals: ["keep@example.com"], mutual_count: 1 });
    // Legacy referral_code unlinked & referee delete bounded by .in("id", [77])
    expect(fake.rpcs.filter((r) => r.fnName === "remove_agent_followers_batch").map((r) => r.params.p_agent_email)).toEqual([
      "webagent@example.com",
      "pawebcode",
    ]);
    const refDeletes = fake.ops.filter((o) => o.table === "referrals" && o.action === "delete");
    expect(refDeletes.length).toBe(1);
    expect(refDeletes[0].filters).toContainEqual({ method: "in", args: ["id", [77]] });
    expect(errSpy.mock.calls.some((args) => String(args[1] ?? args[0]).includes("adds fallback error"))).toBe(true);
  });

  it("Web POST /api/profile/deactivate RPC-success preserves authoritative SQL ledger_pseudonym on deactivated_users", async () => {
    vi.resetModules();
    const sqlPseudonym = `deleted_hmac_${"a".repeat(64)}`;
    const fake = createFakeSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") {
          return {
            data: {
              success: true,
              ledger_pseudonym: sqlPseudonym,
              referrer_email: null,
              referee_emails: [],
              mutual_holder_emails: [],
            },
            error: null,
          };
        }
        return { data: null, error: null };
      },
      selectHandler: (table, filters) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: "44444444-4444-4444-8444-444444444444",
              username: "rpcuser",
              balance: 0,
              country: "NG",
              referral_code: "PARPC",
              profileImage: null,
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      },
    });

    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue("rpcuser@example.com"),
      invalidateAuthStatusCache: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: vi.fn().mockResolvedValue(1), incr: vi.fn().mockResolvedValue(1), set: vi.fn().mockResolvedValue("OK") },
      isRedisReady: vi.fn().mockReturnValue(true),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
      invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/agent/agentCache", () => ({
      purgeDeletedUserFromAgentCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      deleteAuth0IdentitiesByEmail: vi.fn().mockResolvedValue(true),
    }));
    vi.doMock("@/lib/admin/timeseriesBuffer", () => ({
      recordLiveTimeseriesTick: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      extractStoragePaths: vi.fn().mockReturnValue([]),
      purgeStorageMedia: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      evictUserIdCache: vi.fn().mockResolvedValue(undefined),
      primeUserIdCache: vi.fn(),
      resolveUserIdByEmail: vi.fn().mockResolvedValue("44444444-4444-4444-8444-444444444444"),
      resolveUserIdsByEmails: vi.fn().mockResolvedValue(new Map()),
    }));

    const { POST } = await import("@/app/api/profile/deactivate/route");
    const req = new NextRequest("http://localhost/api/profile/deactivate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })).toString("base64url")}.sig`,
      },
      body: JSON.stringify({ confirmText: "DEACTIVATE" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    const tombstone = fake.ops.find((o) => o.table === "deactivated_users" && o.action === "insert");
    expect((tombstone?.payload as Record<string, unknown>)?.pseudonym).toBe(sqlPseudonym);
    const eventInsert = fake.ops.find((o) => o.table === "account_deactivation_events" && o.action === "insert");
    expect((eventInsert?.payload as Record<string, unknown>)?.user_pseudonym).toBe(`deact_${"a".repeat(32)}`);
  });

  it("Web handleDeleteUser fallback avoids immutable ledger mutations, bounds referrals deletes, sets accurate mutual_count, and logs errors", async () => {
    vi.resetModules();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const fake = createFakeSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") return { data: null, error: { message: "rpc down" } };
        if (fnName === "remove_agent_followers_batch") return { data: 0, error: null };
        return { data: null, error: null };
      },
      selectHandler: (table, filters) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "id")) {
          return {
            data: {
              id: "55555555-5555-4555-8555-555555555555",
              email: "deltarget@example.com",
              username: "deltarget",
              profileImage: null,
              referral_code: "PADEL",
            },
            error: null,
          };
        }
        if (table === "users" && filters.some((f) => f.method === "contains" && f.args[0] === "mutuals")) {
          return {
            data: [{ email: "friend@example.com", mutuals: ["deltarget@example.com", "stay@example.com"], mutual_count: 10 }],
            error: null,
          };
        }
        if (table === "referrals" && filters.some((f) => f.method === "eq" && f.args[0] === "referee_email")) {
          return { data: [{ id: 88 }], error: null };
        }
        return { data: [], error: null };
      },
      mutateHandler: (op) => {
        if (op.table === "payments" && op.action === "update") {
          return { error: { message: "payments pseudo error" } };
        }
        return { error: null };
      },
    });

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));
    vi.doMock("@/lib/adminHelper", () => ({ isAdminEmail: vi.fn().mockReturnValue(false) }));
    vi.doMock("@/lib/authHelper", () => ({ invalidateAuthStatusCache: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({ invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock("@/lib/admin/adminAudit", () => ({ recordAdminAudit: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: vi.fn().mockResolvedValue(1), set: vi.fn().mockResolvedValue("OK") },
      scanDeletePattern: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
      invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/agent/agentCache", () => ({ purgeDeletedUserFromAgentCaches: vi.fn().mockResolvedValue(undefined) }));
    vi.doMock("@/lib/security/auth0Management", () => ({ deleteAuth0IdentitiesByEmail: vi.fn().mockResolvedValue(true) }));
    vi.doMock("@/lib/utils/storageCleaner", () => ({
      extractStoragePaths: vi.fn().mockReturnValue([]),
      purgeStorageMedia: vi.fn().mockResolvedValue(undefined),
    }));

    const { handleDeleteUser } = await import("@/lib/admin/adminUserSecurityActions");
    const res = await handleDeleteUser("admin@paayh.com", "55555555-5555-4555-8555-555555555555");
    expect(res.status).toBe(200);

    expect(
      fake.ops.filter(
        (o) =>
          (IMMUTABLE_OR_AUDIT_TABLES as readonly string[]).includes(o.table) &&
          (o.action === "update" || o.action === "delete" || o.action === "upsert"),
      ),
    ).toEqual([]);
    const friendUpd = fake.ops.find(
      (o) => o.table === "users" && o.action === "update" && o.filters.some((f) => f.args[1] === "friend@example.com"),
    );
    expect(friendUpd?.payload).toEqual({ mutuals: ["stay@example.com"], mutual_count: 1 });
    const refDeletes = fake.ops.filter((o) => o.table === "referrals" && o.action === "delete");
    expect(refDeletes.length).toBe(1);
    expect(refDeletes[0].filters).toContainEqual({ method: "in", args: ["id", [88]] });
    expect(errSpy.mock.calls.some((args) => String(args[1] ?? args[0]).includes("payments pseudo error"))).toBe(true);
  });

  it("Web deactivation route and admin delete fallback enforce bounded cleanup and zero immutable-ledger mutations", () => {
    for (const rel of [
      "app/api/profile/deactivate/route.ts",
      "lib/admin/adminUserSecurityActions.ts",
      "supabase/functions/user-action/deactivation.ts",
    ]) {
      const src = readRepo(rel);
      expect(src).toContain("remove_agent_followers_batch");
      expect(src).toContain("DOWNLINE_CLEANUP_BATCH_SIZE = 1000");
      expect(src).toContain("DOWNLINE_CLEANUP_MAX_BATCHES = 10");
      expect(src).toContain("GDPR Art. 17(3)(b)");
      expect(src).not.toMatch(/\.from\(\s*["']referrals["']\s*\)\.delete\(\)\.eq\(\s*["']referrer_email["']/);
      expect(src).not.toMatch(/\.from\(\s*["']users["']\s*\)\.update\(\{\s*referred_by:\s*null\s*\}\)\.eq\(\s*["']referred_by["']/);
      expect(src).not.toMatch(/\.from\(\s*["']referrals["']\s*\)\.delete\(\)\.or\(/);
    }
  });

  it("SQL migration 20261225190000 passes db-migration lint rules, locks down prevent_ledger_mutation, avoids immutable ledger mutations, and bounds downline cleanup", () => {
    const migDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain(path.basename(MIG_MAM6));

    const prefix = path.basename(MIG_MAM6).split("_")[0];
    expect(prefix > "20261225180000").toBe(true);
    expect(files.filter((f) => f.startsWith(`${prefix}_`)).length).toBe(1);

    const rawSql = readRepo(MIG_MAM6);
    const stripped = stripSqlComments(rawSql);

    // db-migration.yml lint rules
    expect(stripped.trim().length).toBeGreaterThan(0);
    expect(stripped).not.toMatch(/\bILIKE\b/i);
    expect(stripped).toMatch(/SECURITY\s+DEFINER/i);
    expect(stripped).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*extensions,\s*pg_temp/i);
    expect(stripped).toMatch(/SET\s+statement_timeout\s*=\s*'30s'/i);
    expect(stripped).toMatch(/SET\s+lock_timeout\s*=\s*'3s'/i);
    expect(stripped).toMatch(/REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.deactivate_user_atomic\(TEXT,\s*TEXT\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i);
    expect(stripped).toMatch(/GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.deactivate_user_atomic\(TEXT,\s*TEXT\)\s+TO\s+service_role/i);
    const bareIndexLines = rawSql.split(/\r?\n/).filter(
      (l) => /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) && !/CONCURRENTLY/i.test(l),
    );
    expect(bareIndexLines).toEqual([]);

    // Zero hardcoded emails
    expect(stripped).not.toContain("nonsom019@gmail.com");
    expect(stripped).not.toContain("nonsom2023@gmail.com");
    expect(stripped).not.toContain("admin@paayh.com");

    // Zero GUC bypass & zero mutations on immutable/sealed/audit tables
    expect(stripped).not.toContain("paayh.allow_ledger_pseudonymise");
    for (const tbl of IMMUTABLE_OR_AUDIT_TABLES) {
      expect(stripped).not.toMatch(new RegExp(`\\bUPDATE\\s+public\\.${tbl}\\b`, "i"));
      expect(stripped).not.toMatch(new RegExp(`\\bDELETE\\s+FROM\\s+public\\.${tbl}\\b`, "i"));
      expect(stripped).not.toMatch(new RegExp(`'${tbl}'`, "i"));
    }

    // Bounded downline cleanup & sanitized error logging
    expect(stripped).toContain("public.remove_agent_followers_batch(v_email, v_batch_size)");
    expect(stripped).toContain("FOR UPDATE SKIP LOCKED");
    expect(stripped).toContain("has_more_downlines");
    expect(stripped).toContain("ADD COLUMN IF NOT EXISTS pseudonym TEXT");
    expect(stripped).toMatch(/pseudonym\s*=\s*COALESCE\(\s*NULLIF\(\s*btrim\(\s*public\.deactivated_users\.pseudonym\s*\),\s*''\s*\),\s*EXCLUDED\.pseudonym\s*\)/i);
    expect(stripped).toMatch(/RETURNING\s+COALESCE\(\s*NULLIF\(\s*btrim\(\s*pseudonym\s*\),\s*''\s*\),\s*v_pseudonym\s*\)\s+INTO\s+v_pseudonym/i);
    expect(stripped).toMatch(/RAISE\s+WARNING\s+'deactivate_user_atomic failed for pseudonym %/i);
  });
});
