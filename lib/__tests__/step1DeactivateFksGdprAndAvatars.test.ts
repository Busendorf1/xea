import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MIG_STEP1 = "supabase/migrations/20261227110000_fix_deactivate_fks_and_gdpr_step1.sql";
const IMMUTABLE_OR_AUDIT_TABLES = [
  "ledger_entries",
  "ledger_hmac_seals",
  "wallet_atomic_ops",
  "platform_fee_ledger",
  "withdrawal_security_audits",
] as const;

const USER_ID = "11111111-1111-4111-8111-111111111111";
const USER_EMAIL = "step1user@example.com";
const MOBILE_AVATAR_URL =
  "https://proj.supabase.co/storage/v1/object/public/avatars/avatars/step1user_example_com_1700000000.jpg";
const LEGACY_DP_URL =
  "https://proj.supabase.co/storage/v1/object/public/dp/step1user_legacy.png";

function readRepo(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function stripSqlComments(sql: string): string {
  return sql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
}

function makeFreshBearer(): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({ auth_time: Math.floor(Date.now() / 1000) - 30 })
  ).toString("base64url");
  return `Bearer ${hdr}.${payload}.sig`;
}

function loadEdgeDeactivationModule() {
  const absPath = path.join(process.cwd(), "supabase/functions/user-action/deactivation.ts");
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

  const denoStub = {
    env: {
      get: (k: string) =>
        k === "PSEUDONYM_SALT" ? "test-step1-pseudonym-salt-minimum-32-chars" : "",
    },
  };

  const mod = {
    exports: {} as {
      handleDeactivateAccount: (
        supabase: unknown,
        cleanEmail: string,
        body: Record<string, unknown>,
        req?: Request
      ) => Promise<Response>;
    },
  };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(stubMod, mod, mod.exports, denoStub);
  return mod.exports;
}

interface RecordedOp {
  table: string;
  action: "select" | "insert" | "update" | "upsert" | "delete";
  payload?: Record<string, unknown>;
  filters: Array<{ method: string; args: unknown[] }>;
}

function createMockSupabase(opts?: {
  rpcHandler?: (
    fnName: string,
    params: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message: string; code?: string } | null }>;
  selectHandler?: (
    table: string,
    filters: RecordedOp["filters"]
  ) => { data: unknown; error: { message: string; code?: string } | null };
}) {
  const ops: RecordedOp[] = [];
  const storageRemoves: Array<{ bucket: string; paths: string[] }> = [];

  const from = (table: string) => {
    let op: RecordedOp | null = null;
    const ensureOp = (action: RecordedOp["action"], payload?: unknown) => {
      op = {
        table,
        action,
        payload: payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined,
        filters: [],
      };
      ops.push(op);
      return op;
    };

    const execute = async () => {
      const current = op || ensureOp("select");
      if (current.action === "select") {
        if (opts?.selectHandler) return opts.selectHandler(table, current.filters);
        return { data: [], error: null };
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
      neq: (col: string, val: unknown) => {
        (op || ensureOp("select")).filters.push({ method: "neq", args: [col, val] });
        return chain;
      },
      like: (col: string, val: unknown) => {
        (op || ensureOp("select")).filters.push({ method: "like", args: [col, val] });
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
      limit: () => chain,
      maybeSingle: () => execute(),
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        execute().then(resolve, reject),
    };
    return chain;
  };

  return {
    ops,
    storageRemoves,
    client: {
      from,
      rpc: async (fnName: string, params: Record<string, unknown> = {}) => {
        if (opts?.rpcHandler) return opts.rpcHandler(fnName, params);
        return { data: null, error: null };
      },
      storage: {
        from: (bucket: string) => ({
          remove: async (paths: string[]) => {
            storageRemoves.push({ bucket, paths });
            return { data: [], error: null };
          },
        }),
      },
    },
  };
}

describe("Step 1: Account Deletion FKs, GDPR Omissions, advertiser_email & avatars Purge", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("SQL migration 20261227110000 drops NOT NULL on retained FK tables, nulls user_id, adds 7 omitted PII tables, deduplicates 23505 collisions, and preserves C-2/MAM6 hardening", () => {
    const migDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
    expect(files).toContain(path.basename(MIG_STEP1));

    const prefix = path.basename(MIG_STEP1).split("_")[0];
    expect(prefix > "20261227100000").toBe(true);
    expect(files.filter((f) => f.startsWith(`${prefix}_`))).toHaveLength(1);

    const rawSql = readRepo(MIG_STEP1);
    const stripped = stripSqlComments(rawSql);

    // Lint / safety checks
    expect(stripped).not.toMatch(/\bILIKE\b/i);
    expect(stripped).not.toMatch(/\bON\s+DELETE\s+SET\s+NULL\b/i);
    expect(stripped).not.toMatch(/\bON\s+DELETE\s+CASCADE\b/i);
    expect(stripped).not.toContain("paayh.allow_ledger_pseudonymise");
    expect(stripped).not.toContain("sender_email");
    expect(stripped).not.toContain("nonsom019@gmail.com");
    expect(stripped).not.toContain("admin@paayh.com");
    const bareIndexLines = rawSql.split(/\r?\n/).filter(
      (l) => /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(l) && !/CONCURRENTLY/i.test(l)
    );
    expect(bareIndexLines).toEqual([]);

    // Immutable/audit ledger tables remain untouched
    for (const tbl of IMMUTABLE_OR_AUDIT_TABLES) {
      expect(stripped).not.toMatch(new RegExp(`\\bUPDATE\\s+public\\.${tbl}\\b`, "i"));
      expect(stripped).not.toMatch(new RegExp(`\\bDELETE\\s+FROM\\s+public\\.${tbl}\\b`, "i"));
      expect(stripped).not.toMatch(new RegExp(`'${tbl}'`, "i"));
    }

    // Metadata-only DROP NOT NULL on the 4 retained/pseudonymized FK tables
    for (const tbl of ["payments", "ad_bookmarks", "ad_8h_engagement_windows", "ad_cta_clicks"]) {
      expect(stripped).toContain(`'${tbl}'`);
    }
    expect(stripped).toContain("ALTER COLUMN user_id DROP NOT NULL");
    expect(stripped).toContain("pg_get_constraintdef(c.oid) ~*");

    // Function hardening preserved
    expect(stripped).toMatch(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.deactivate_user_atomic\(/i);
    expect(stripped).toMatch(/SECURITY\s+DEFINER/i);
    expect(stripped).toMatch(/SET\s+search_path\s*=\s*pg_catalog,\s*public,\s*extensions,\s*pg_temp/i);
    expect(stripped).toMatch(/SET\s+statement_timeout\s*=\s*'30s'/i);
    expect(stripped).toMatch(/SET\s+lock_timeout\s*=\s*'3s'/i);
    expect(stripped).toMatch(
      /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.deactivate_user_atomic\(TEXT,\s*TEXT\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i
    );
    expect(stripped).toMatch(
      /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.deactivate_user_atomic\(TEXT,\s*TEXT\)\s+TO\s+service_role/i
    );
    expect(stripped).toContain("ADMIN_PROTECTED");
    expect(stripped).toContain("has_more_downlines");
    expect(stripped).toContain("FOR UPDATE SKIP LOCKED");
    expect(stripped).toContain("public.remove_agent_followers_batch(v_email, v_batch_size)");
    expect(stripped).toMatch(/RAISE\s+WARNING\s+'deactivate_user_atomic failed for pseudonym %/i);

    // Nulling user_id & matching user_id on FK tables
    expect(stripped).toContain("SET user_email = $2, user_id = NULL WHERE lower(trim(user_email)) = $1 OR user_id = $3");
    expect(stripped).toContain("DELETE FROM public.%I WHERE lower(trim(user_email)) = $1 OR user_id = $2");

    // All 7 omitted PII tables handled
    for (const tbl of [
      "user_sessions",
      "user_security_events",
      "user_monetization_daily",
      "language_requests",
      "ad_inquiry_outcomes",
      "ad_pitch_requests",
      "ad_cta_clicks",
    ]) {
      expect(stripped).toContain(`'${tbl}'`);
    }
    expect(stripped).toContain("column_name = 'buyer_email'");
    expect(stripped).toContain("column_name = 'advertiser_email'");
    expect(stripped).toContain("'ad_bookmark_messages', 'ad_bookmark_latest'");

    // Repeat-deactivation & mixed-case/mismatched-user_id collision dedup (ROW_NUMBER window)
    expect(stripped).toContain("DELETE FROM public.ad_bookmarks b");
    expect(stripped).toContain("DELETE FROM public.ad_poll_votes v");
    expect(stripped).toContain("DELETE FROM public.ad_8h_engagement_windows w");
    expect(stripped).toContain("DELETE FROM public.ad_cta_clicks c");
    expect(stripped).toContain("ORDER BY (user_email = v_pseudonym) DESC, ctid ASC");
    expect(stripped).toContain("AND r.rn > 1");

    // Step 4 collects highlight IDs independently per table (never coupled newsactive AND news)
    expect(stripped).toContain("FOREACH v_tbl IN ARRAY ARRAY['newsactive', 'news'] LOOP");
    expect(stripped).toContain("FOREACH v_tbl IN ARRAY ARRAY['addsactive', 'adds'] LOOP");

    // Step 9 resolves notifications.user_id via public.users so ghost/orphan peers never cause 23502 rollback
    expect(stripped).toContain("INSERT INTO public.notifications (user_email, user_id, title, message, read, created_at)");
    expect(stripped).toContain("CROSS JOIN LATERAL (");
    expect(stripped).toContain("AND lower(usr.email) = target_email");

    // Step 1 drops any CHECK (user_id IS NOT NULL) constraint regardless of auto-generated name
    expect(stripped).toContain("FOR v_chk_name IN");
    expect(stripped).not.toContain("v_con_type");
    expect(stripped).not.toContain("v_con_def");
  });

  it("storageCleaner supports both dp and avatars without aliasing, parses Mobile avatars/<path>, ignores external Auth0/Gravatar URLs, and enforces cross-user ownership on avatars", async () => {
    const removeSpy = vi.fn().mockResolvedValue({ error: null });
    const sharedCompAdUrl = "https://proj.supabase.co/storage/v1/object/public/ad-media/shared_comp.png";
    let dbMode: "none" | "other_user" | "error" | "addscompleted_json" = "none";

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        storage: { from: vi.fn(() => ({ remove: removeSpy })) },
        from: vi.fn((table: string) => {
          const chain: Record<string, unknown> = {
            select: () => chain,
            like: () => chain,
            neq: () => chain,
            limit: async () => {
              if (dbMode === "error") return { data: null, error: { message: "timeout" } };
              if (dbMode === "addscompleted_json" && table === "addscompleted") {
                return {
                  data: [
                    {
                      id: "victim-comp-1",
                      user_email: "victim@example.com",
                      ad_media: JSON.stringify([`${sharedCompAdUrl}#t=1`]),
                    },
                  ],
                  error: null,
                };
              }
              if (dbMode === "other_user" && table === "users") {
                return {
                  data: [
                    {
                      id: "victim-1",
                      email: "victim@example.com",
                      profileImage: MOBILE_AVATAR_URL,
                    },
                  ],
                  error: null,
                };
              }
              return { data: [], error: null };
            },
          };
          return chain;
        }),
      },
    }));

    const { extractStoragePaths, normalizeStorageBucketName, purgeStorageMedia } = await import(
      "@/lib/utils/storageCleaner"
    );

    expect(normalizeStorageBucketName("avatars")).toBe("avatars");
    expect(normalizeStorageBucketName("dp")).toBe("dp");
    expect(normalizeStorageBucketName("adds")).toBe("ad-media");

    // Mobile double-segment avatars/avatars/<file>
    expect(extractStoragePaths(MOBILE_AVATAR_URL, "avatars")).toEqual([
      "avatars/step1user_example_com_1700000000.jpg",
    ]);
    expect(extractStoragePaths(MOBILE_AVATAR_URL, "dp")).toEqual([]);

    // Flat CDN avatars/<file>
    expect(extractStoragePaths("https://cdn.paayh.com/avatars/u1.png?v=2", "avatars")).toEqual([
      "u1.png",
    ]);

    // Legacy dp URL stays in dp bucket
    expect(extractStoragePaths(LEGACY_DP_URL, "dp")).toEqual(["step1user_legacy.png"]);
    expect(extractStoragePaths(LEGACY_DP_URL, "avatars")).toEqual([]);

    // Cross-bucket path segments never collide (dp/avatars/file.png != avatars/file.png, and vice versa)
    expect(
      extractStoragePaths(
        "https://proj.supabase.co/storage/v1/object/public/dp/avatars/alice.png",
        "dp"
      )
    ).toEqual(["avatars/alice.png"]);
    expect(
      extractStoragePaths(
        "https://proj.supabase.co/storage/v1/object/public/dp/avatars/alice.png",
        "avatars"
      )
    ).toEqual([]);
    expect(
      extractStoragePaths(
        "https://proj.supabase.co/storage/v1/object/public/avatars/dp/alice.png",
        "dp"
      )
    ).toEqual([]);
    expect(
      extractStoragePaths(
        "https://proj.supabase.co/storage/v1/render/image/public/avatars/avatars/rendered.jpg?width=128",
        "avatars"
      )
    ).toEqual(["avatars/rendered.jpg"]);

    // External provider URLs and arbitrary-prefix/query-string spoofs are ignored
    expect(extractStoragePaths("https://cdn.auth0.com/avatars/no.png", "avatars")).toEqual([]);
    expect(
      extractStoragePaths("https://evil.example/user/avatars/hack.png", "avatars")
    ).toEqual([]);
    expect(
      extractStoragePaths(
        "https://s.gravatar.com/avatar/abc?d=https%3A%2F%2Fcdn.auth0.com%2Favatars%2Fno.png",
        "avatars"
      )
    ).toEqual([]);
    expect(
      extractStoragePaths("https://example.com/profile?next=/avatars/hack.png", "avatars")
    ).toEqual([]);
    expect(
      extractStoragePaths(
        "https://proj.supabase.co/storage/v1/object/public/avatars/../../secret.png",
        "avatars"
      )
    ).toEqual([]);

    // Unreferenced avatar -> deleted from "avatars" bucket
    dbMode = "none";
    const ok = await purgeStorageMedia(MOBILE_AVATAR_URL, "avatars", USER_EMAIL);
    expect(ok).toEqual([
      { bucket: "avatars", path: "avatars/step1user_example_com_1700000000.jpg" },
    ]);
    expect(removeSpy).toHaveBeenCalledWith(["avatars/step1user_example_com_1700000000.jpg"]);
    removeSpy.mockClear();

    // Cross-user referenced avatar -> BLOCKED
    dbMode = "other_user";
    const blocked = await purgeStorageMedia(MOBILE_AVATAR_URL, "avatars", USER_EMAIL);
    expect(blocked).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();

    // DB error -> FAIL CLOSED
    dbMode = "error";
    const failedClosed = await purgeStorageMedia(MOBILE_AVATAR_URL, "avatars", USER_EMAIL);
    expect(failedClosed).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();

    // JSON-encoded + #fragment reference inside addscompleted -> BLOCKED
    dbMode = "addscompleted_json";
    const blockedComp = await purgeStorageMedia(sharedCompAdUrl, "ad-media", USER_EMAIL);
    expect(blockedComp).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();
  });

  it("Web POST /api/profile/deactivate removes dead avatarPathToRemove/adFilesToRemove/newsFilesToRemove, fixes advertiser_email + ad_bookmark_latest, nulls user_id, deletes 7 omitted PII tables, and purges avatars bucket", async () => {
    const src = readRepo("app/api/profile/deactivate/route.ts");
    expect(src).not.toContain("avatarPathToRemove");
    expect(src).not.toContain("adFilesToRemove");
    expect(src).not.toContain("newsFilesToRemove");
    expect(src).not.toContain("sender_email");

    const fake = createMockSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") return { data: null, error: { message: "rpc down" } };
        if (fnName === "remove_agent_followers_batch") return { data: 0, error: null };
        return { data: null, error: null };
      },
      selectHandler: (table, filters) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: USER_ID,
              username: "step1web",
              balance: 0,
              country: "NG",
              referral_code: null,
              profileImage: MOBILE_AVATAR_URL,
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      },
    });
    const purgeSpy = vi.fn().mockResolvedValue([]);

    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }) }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue(USER_EMAIL),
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
      purgeStorageMedia: purgeSpy,
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      evictUserIdCache: vi.fn().mockResolvedValue(undefined),
      primeUserIdCache: vi.fn(),
      resolveUserIdByEmail: vi.fn().mockResolvedValue(USER_ID),
      resolveUserIdsByEmails: vi.fn().mockResolvedValue(new Map()),
    }));

    const { POST } = await import("@/app/api/profile/deactivate/route");
    const req = new NextRequest("http://localhost/api/profile/deactivate", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: makeFreshBearer() },
      body: JSON.stringify({ confirmText: "DEACTIVATE" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    // advertiser_email on both ad_bookmark_messages & ad_bookmark_latest (no sender_email)
    for (const tbl of ["ad_bookmark_messages", "ad_bookmark_latest"]) {
      const op = fake.ops.find((o) => o.table === tbl && o.action === "update");
      expect(op?.payload?.advertiser_email, tbl).toMatch(/^deleted_hmac_/);
      expect(op?.filters).toContainEqual({ method: "eq", args: ["advertiser_email", USER_EMAIL] });
    }

    // Retained FK tables nullify user_id for both user_email & user_id lookups
    for (const tbl of ["payments", "ad_bookmarks", "ad_8h_engagement_windows", "ad_cta_clicks"]) {
      const updates = fake.ops.filter((o) => o.table === tbl && o.action === "update");
      expect(updates.some((o) => o.payload?.user_id === null && o.filters.some((f) => f.args[0] === "user_email")), tbl).toBe(true);
      expect(updates.some((o) => o.payload?.user_id === null && o.filters.some((f) => f.args[0] === "user_id" && f.args[1] === USER_ID)), tbl).toBe(true);
    }

    // Hard-deleted FK tables also delete by user_id
    for (const tbl of ["addsactive", "notifications", "ad_impressions"]) {
      expect(
        fake.ops.some(
          (o) => o.table === tbl && o.action === "delete" && o.filters.some((f) => f.args[0] === "user_id" && f.args[1] === USER_ID)
        ),
        tbl
      ).toBe(true);
    }

    // Omitted PII tables deleted
    for (const tbl of [
      "user_sessions",
      "user_security_events",
      "user_monetization_daily",
      "language_requests",
      "ad_inquiry_outcomes",
      "ad_pitch_requests",
    ]) {
      expect(fake.ops.some((o) => o.table === tbl && o.action === "delete"), tbl).toBe(true);
    }
    const pitchDel = fake.ops.find((o) => o.table === "ad_pitch_requests" && o.action === "delete");
    expect(pitchDel?.filters).toContainEqual({
      method: "or",
      args: [`buyer_email.eq.${USER_EMAIL},advertiser_email.eq.${USER_EMAIL}`],
    });

    // Both dp and avatars buckets purged (passing ownerUserId)
    expect(purgeSpy).toHaveBeenCalledWith(MOBILE_AVATAR_URL, "dp", USER_EMAIL, USER_ID);
    expect(purgeSpy).toHaveBeenCalledWith(MOBILE_AVATAR_URL, "avatars", USER_EMAIL, USER_ID);
  });

  it("Admin handleDeleteUser fixes advertiser_email + ad_bookmark_latest, nulls user_id, deletes omitted PII tables, and purges avatars bucket", async () => {
    const src = readRepo("lib/admin/adminUserSecurityActions.ts");
    expect(src).not.toContain("sender_email");

    const fake = createMockSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") return { data: null, error: { message: "rpc down" } };
        if (fnName === "remove_agent_followers_batch") return { data: 0, error: null };
        return { data: null, error: null };
      },
      selectHandler: (table, filters) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "id")) {
          return {
            data: {
              id: USER_ID,
              email: USER_EMAIL,
              username: "step1admin",
              profileImage: MOBILE_AVATAR_URL,
              referral_code: null,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      },
    });
    const purgeSpy = vi.fn().mockResolvedValue([]);

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: fake.client }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      invalidateAdminRbacCache: vi.fn().mockResolvedValue(undefined),
      isProtectedAdminAccount: vi.fn().mockResolvedValue(false),
    }));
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
      purgeStorageMedia: purgeSpy,
    }));

    const { handleDeleteUser } = await import("@/lib/admin/adminUserSecurityActions");
    const res = await handleDeleteUser("admin@paayh.com", USER_ID);
    expect(res.status).toBe(200);

    for (const tbl of ["ad_bookmark_messages", "ad_bookmark_latest"]) {
      const op = fake.ops.find((o) => o.table === tbl && o.action === "update");
      expect(op?.payload?.advertiser_email, tbl).toMatch(/^deleted_hmac_/);
    }
    for (const tbl of ["payments", "ad_bookmarks", "ad_8h_engagement_windows", "ad_cta_clicks"]) {
      const updates = fake.ops.filter((o) => o.table === tbl && o.action === "update");
      expect(updates.some((o) => o.payload?.user_id === null && o.filters.some((f) => f.args[0] === "user_id" && f.args[1] === USER_ID)), tbl).toBe(true);
    }
    for (const tbl of ["addsactive", "notifications", "ad_impressions"]) {
      expect(
        fake.ops.some(
          (o) => o.table === tbl && o.action === "delete" && o.filters.some((f) => f.args[0] === "user_id" && f.args[1] === USER_ID)
        ),
        tbl
      ).toBe(true);
    }
    for (const tbl of [
      "user_sessions",
      "user_security_events",
      "user_monetization_daily",
      "language_requests",
      "ad_inquiry_outcomes",
      "ad_pitch_requests",
    ]) {
      expect(fake.ops.some((o) => o.table === tbl && o.action === "delete"), tbl).toBe(true);
    }
    expect(purgeSpy).toHaveBeenCalledWith(MOBILE_AVATAR_URL, "dp", USER_EMAIL, USER_ID);
    expect(purgeSpy).toHaveBeenCalledWith(MOBILE_AVATAR_URL, "avatars", USER_EMAIL, USER_ID);
  });

  it("Edge deactivation.ts fixes advertiser_email + ad_bookmark_latest, nulls user_id, deletes omitted PII & FK tables, purges avatars, and enforces cross-user ownership checks fail-closed", async () => {
    const src = readRepo("supabase/functions/user-action/deactivation.ts");
    expect(src).not.toContain("sender_email");

    const { handleDeactivateAccount } = loadEdgeDeactivationModule();
    const ownerSha = crypto.createHash("sha256").update(USER_EMAIL).digest("hex");
    const sharedAdUrl = "https://proj.supabase.co/storage/v1/object/public/ad-media/shared_banner.png";
    const jsonSharedAdUrl = "https://proj.supabase.co/storage/v1/object/public/ad-media/json_shared.png";
    const jsonOwnAdUrl = `https://proj.supabase.co/storage/v1/object/public/ad-media/${ownerSha}/json_mine.png`;
    const ownShaAdUrl = `https://proj.supabase.co/storage/v1/object/public/ad-media/${ownerSha}/mine.png`;
    const ownUuidNewsUrl = `https://proj.supabase.co/storage/v1/object/public/news/${USER_ID}/hl.jpg`;
    const sharedNewsUrl = "https://proj.supabase.co/storage/v1/object/public/news/shared_news.jpg";
    const crossBucketAvatarUrl = "https://proj.supabase.co/storage/v1/object/public/dp/avatars/cross_bucket.png";

    let storageCheckMode: "shared_block" | "db_error" = "shared_block";

    const fake = createMockSupabase({
      rpcHandler: async (fnName) => {
        if (fnName === "deactivate_user_atomic") return { data: null, error: { message: "rpc down" } };
        if (fnName === "remove_agent_followers_batch") return { data: 0, error: null };
        return { data: null, error: null };
      },
      selectHandler: (table, filters) => {
        const isOwnershipCheck = filters.some((f) => f.method === "like") && filters.some((f) => f.method === "neq");
        if (isOwnershipCheck) {
          if (storageCheckMode === "db_error") {
            return { data: null, error: { message: "storage check db timeout" } };
          }
          if (table === "addsactive" && filters.some((f) => String(f.args[1]).replace(/\\_/g, "_").includes("shared_banner.png"))) {
            return {
              data: [{ id: "victim-ad", user_email: "victim@example.com", ad_media: sharedAdUrl }],
              error: null,
            };
          }
          if (table === "addscompleted" && filters.some((f) => String(f.args[1]).replace(/\\_/g, "_").includes("json_shared.png"))) {
            return {
              data: [
                {
                  id: "victim-completed",
                  user_email: "victim@example.com",
                  ad_media: JSON.stringify([jsonSharedAdUrl]),
                },
              ],
              error: null,
            };
          }
          if (table === "newsactive" && filters.some((f) => String(f.args[1]).replace(/\\_/g, "_").includes("shared_news.jpg"))) {
            return {
              data: [{ id: "victim-news", user_email: "victim@example.com", image_url: sharedNewsUrl }],
              error: null,
            };
          }
          return { data: [], error: null };
        }
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: USER_ID,
              email: USER_EMAIL,
              username: "step1edge",
              balance: 0,
              mutuals: [],
              referred_by: null,
              referral_code: null,
              profileImage: MOBILE_AVATAR_URL,
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        if (table === "addsactive") {
          return {
            data: [
              { ad_media: sharedAdUrl, custom_sponsor_logo: null },
              { ad_media: ownShaAdUrl, custom_sponsor_logo: null },
              { ad_media: JSON.stringify([jsonSharedAdUrl, jsonOwnAdUrl]), custom_sponsor_logo: null },
            ],
            error: null,
          };
        }
        if (table === "newsactive") {
          return {
            data: [{ image_url: sharedNewsUrl }, { image_url: ownUuidNewsUrl }],
            error: null,
          };
        }
        return { data: [], error: null };
      },
    });

    const req = new Request("https://edge.test/user-action", {
      headers: { Authorization: makeFreshBearer() },
    });
    const res = await handleDeactivateAccount(fake.client, USER_EMAIL, { confirmText: "DEACTIVATE" }, req);
    expect(res.status).toBe(200);

    // 1. advertiser_email on both ad_bookmark_messages & ad_bookmark_latest
    for (const tbl of ["ad_bookmark_messages", "ad_bookmark_latest"]) {
      const op = fake.ops.find((o) => o.table === tbl && o.action === "update");
      expect(op?.payload?.advertiser_email, tbl).toMatch(/^deleted_[0-9a-f]{32}@pseudonym\.paayh\.invalid$/);
    }

    // 2. Null user_id on all 4 pseudonymized FK tables + delete all 3 deleted FK tables by user_id
    for (const tbl of ["payments", "ad_bookmarks", "ad_8h_engagement_windows", "ad_cta_clicks"]) {
      const updates = fake.ops.filter((o) => o.table === tbl && o.action === "update");
      expect(updates.some((o) => o.payload?.user_id === null && o.filters.some((f) => f.args[0] === "user_id" && f.args[1] === USER_ID)), tbl).toBe(true);
    }
    for (const tbl of ["addsactive", "notifications", "ad_impressions"]) {
      expect(
        fake.ops.some(
          (o) => o.table === tbl && o.action === "delete" && o.filters.some((f) => f.args[0] === "user_id" && f.args[1] === USER_ID)
        ),
        tbl
      ).toBe(true);
    }

    // 3. Omitted PII tables deleted
    for (const tbl of [
      "user_sessions",
      "user_security_events",
      "user_monetization_daily",
      "language_requests",
      "ad_inquiry_outcomes",
      "ad_pitch_requests",
    ]) {
      expect(fake.ops.some((o) => o.table === tbl && o.action === "delete"), tbl).toBe(true);
    }

    // 4. Cross-user shared ad-media (including JSON-encoded addscompleted ref) & news blocked; owned SHA-256 / UUID paths & unreferenced Mobile avatar removed
    expect(fake.storageRemoves).toContainEqual({
      bucket: "ad-media",
      paths: [`${ownerSha}/mine.png`, `${ownerSha}/json_mine.png`],
    });
    expect(fake.storageRemoves).toContainEqual({
      bucket: "news",
      paths: [`${USER_ID}/hl.jpg`],
    });
    expect(fake.storageRemoves).toContainEqual({
      bucket: "avatars",
      paths: ["avatars/step1user_example_com_1700000000.jpg"],
    });
    expect(fake.storageRemoves.some((r) => r.bucket === "dp")).toBe(false);

    // 5. DB error during ownership check fails closed (only SHA/UUID owned paths allowed; unprefixed avatar & shared assets blocked)
    storageCheckMode = "db_error";
    fake.storageRemoves.length = 0;
    const res2 = await handleDeactivateAccount(fake.client, USER_EMAIL, { confirmText: "DEACTIVATE" }, req);
    expect(res2.status).toBe(200);
    expect(fake.storageRemoves).toContainEqual({
      bucket: "ad-media",
      paths: [`${ownerSha}/mine.png`, `${ownerSha}/json_mine.png`],
    });
    expect(fake.storageRemoves).toContainEqual({
      bucket: "news",
      paths: [`${USER_ID}/hl.jpg`],
    });
    expect(fake.storageRemoves.some((r) => r.bucket === "avatars")).toBe(false);

    // 6. Cross-bucket dp/avatars/<file> only targets "dp" (never "avatars")
    const crossFake = createMockSupabase({
      rpcHandler: async (fnName) =>
        fnName === "deactivate_user_atomic" ? { data: { success: true, notifications_sent: 1 }, error: null } : { data: null, error: null },
      selectHandler: (table, filters) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: USER_ID,
              email: USER_EMAIL,
              username: "crossuser",
              balance: 0,
              mutuals: [],
              referred_by: null,
              referral_code: null,
              profileImage: crossBucketAvatarUrl,
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      },
    });
    const resCross = await handleDeactivateAccount(crossFake.client, USER_EMAIL, { confirmText: "DEACTIVATE" }, req);
    expect(resCross.status).toBe(200);
    expect(crossFake.storageRemoves).toEqual([{ bucket: "dp", paths: ["avatars/cross_bucket.png"] }]);

    // 7. External Auth0 avatar URL never triggers storage removal
    const auth0Fake = createMockSupabase({
      rpcHandler: async (fnName) =>
        fnName === "deactivate_user_atomic" ? { data: { success: true, notifications_sent: 1 }, error: null } : { data: null, error: null },
      selectHandler: (table, filters) => {
        if (table === "users" && filters.some((f) => f.method === "eq" && f.args[0] === "email")) {
          return {
            data: {
              id: USER_ID,
              email: USER_EMAIL,
              username: "auth0user",
              balance: 0,
              mutuals: [],
              referred_by: null,
              referral_code: null,
              profileImage: "https://cdn.auth0.com/avatars/au.png",
              wallet_pin_hash: null,
              passphrase: null,
            },
            error: null,
          };
        }
        return { data: [], error: null };
      },
    });
    const res3 = await handleDeactivateAccount(auth0Fake.client, USER_EMAIL, { confirmText: "DEACTIVATE" }, req);
    expect(res3.status).toBe(200);
    expect(auth0Fake.storageRemoves).toEqual([]);
  });
});
