import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {},
) {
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
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    if (specifier === "../_shared/replayGuardDb.ts" || specifier === "./replayGuardDb.ts") {
      return loadEdgeModule("supabase/functions/_shared/replayGuardDb.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/telemetryReplay.ts") {
      return loadEdgeModule("supabase/functions/_shared/telemetryReplay.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/completedAdSnapshot.ts") {
      return loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/bufferShards.ts") {
      return loadEdgeModule("supabase/functions/_shared/bufferShards.ts", { env: mocks.env });
    }
    if (specifier === "../_shared/userIdResolver.ts") {
      return { resolveUserIdByEmailEdge: async () => "u-1", primeUserIdCacheEdge: () => {} };
    }
    if (specifier === "../_shared/moderation.ts") {
      return loadEdgeModule("supabase/functions/_shared/moderation.ts", { env: mocks.env });
    }
    const fallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
    if (fallback) return fallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    UPSTASH_REDIS_REST_URL: "https://mock.upstash.io",
    UPSTASH_REDIS_REST_TOKEN: "mock-token",
    SUPABASE_URL: "https://prod.supabase.co",
    EARN_TOKEN_SECRET: "test-earn-secret-key",
    ...(mocks.env || {}),
  };

  const fakeDeno = {
    env: {
      get: (k: string) => envMap[k],
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, fakeDeno);
  return mod.exports;
}

/**
 * In-memory faithful simulator of `20261229140000_replay_guard_and_lock_fallback.sql`
 * RPC contracts (check_absent, non-optional/optional set_nx, set_ex, owner-verified release, TTL).
 */
function createReplayGuardDbSim() {
  const store = new Map<string, { value: string; expiresAt: number }>();
  const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];

  const isLive = (key: string, now = Date.now()) => {
    const row = store.get(key);
    return Boolean(row && row.expiresAt > now);
  };

  const rpc = vi.fn(async (fn: string, args: Record<string, unknown> = {}) => {
    rpcCalls.push({ fn, args });
    const now = Date.now();
    if (fn === "replay_guard_check_atomic") {
      const keys = Array.isArray(args.p_keys) ? args.p_keys.map(String) : [];
      const present: Record<string, string> = {};
      for (const k of keys) {
        if (isLive(k, now)) present[k] = store.get(k)!.value;
      }
      return { data: { ok: true, present }, error: null };
    }
    if (fn === "replay_guard_acquire_atomic") {
      const absent = Array.isArray(args.p_check_absent) ? args.p_check_absent.map(String) : [];
      const setNx = Array.isArray(args.p_set_nx) ? (args.p_set_nx as Array<Record<string, unknown>>) : [];
      const setEx = Array.isArray(args.p_set_ex) ? (args.p_set_ex as Array<Record<string, unknown>>) : [];

      for (const k of absent) {
        if (isLive(k, now)) {
          return { data: { ok: false, reason: "absent_check_failed", conflict_key: k }, error: null };
        }
      }
      for (const entry of setNx) {
        if (typeof entry.key !== "string" || typeof entry.value !== "string") {
          return { data: { ok: false, reason: "invalid_input", error: "Invalid set_nx key or value" }, error: null };
        }
        if ("optional" in entry && entry.optional !== null && typeof entry.optional !== "boolean") {
          return { data: { ok: false, reason: "invalid_input", error: "Invalid set_nx optional flag" }, error: null };
        }
        if ("if_new_key" in entry && entry.if_new_key !== null && typeof entry.if_new_key !== "string") {
          return { data: { ok: false, reason: "invalid_input", error: "Invalid set_nx if_new_key" }, error: null };
        }
        const key = entry.key.trim();
        const opt = entry.optional === true;
        const ifNewKey = typeof entry.if_new_key === "string" ? entry.if_new_key.trim() : "";
        if (ifNewKey && !opt) {
          return { data: { ok: false, reason: "invalid_input", error: "Invalid set_nx if_new_key" }, error: null };
        }
        if (!opt && isLive(key, now)) {
          return { data: { ok: false, reason: "nx_conflict", conflict_key: key }, error: null };
        }
      }
      const newKeys: string[] = [];
      for (const entry of setNx) {
        if (entry.if_new_key) continue;
        const key = String(entry.key || "").trim();
        const value = String(entry.value || "");
        const ttl = Math.max(1, Math.min(86_400, Math.floor(Number(entry.ttl_seconds) || 0)));
        if (!isLive(key, now)) {
          store.set(key, { value, expiresAt: now + ttl * 1000 });
          newKeys.push(key);
        }
      }
      for (const entry of setNx) {
        const ifNewKey = entry.if_new_key ? String(entry.if_new_key).trim() : "";
        if (!ifNewKey || !newKeys.includes(ifNewKey)) continue;
        const key = String(entry.key || "").trim();
        const value = String(entry.value || "");
        const ttl = Math.max(1, Math.min(86_400, Math.floor(Number(entry.ttl_seconds) || 0)));
        if (!isLive(key, now)) {
          store.set(key, { value, expiresAt: now + ttl * 1000 });
          newKeys.push(key);
        }
      }
      for (const entry of setEx) {
        const key = String(entry.key || "").trim();
        const value = String(entry.value || "");
        const ttl = Math.max(1, Math.min(86_400, Math.floor(Number(entry.ttl_seconds) || 0)));
        store.set(key, { value, expiresAt: now + ttl * 1000 });
      }
      return { data: { ok: true, new_keys: newKeys }, error: null };
    }
    if (fn === "replay_guard_release_atomic") {
      const keys = Array.isArray(args.p_keys) ? args.p_keys.map(String) : [];
      const owner = String(args.p_owner || "");
      let deleted = 0;
      for (const k of keys) {
        const row = store.get(k);
        if (row && row.value === owner) {
          store.delete(k);
          deleted += 1;
        }
      }
      return { data: { ok: true, deleted }, error: null };
    }
    if (fn === "replay_guard_incr_atomic") {
      const key = String(args.p_key || "").trim();
      const ttl = Number(args.p_ttl_seconds);
      const maxLimit = args.p_max_limit === null || args.p_max_limit === undefined ? null : Number(args.p_max_limit);
      if (!key || key.length > 512 || !Number.isInteger(ttl) || ttl < 1 || ttl > 86_400) {
        return { data: { ok: false, reason: "invalid_input" }, error: null };
      }
      if (maxLimit !== null && (!Number.isInteger(maxLimit) || maxLimit < 1 || maxLimit > 1_000_000)) {
        return { data: { ok: false, reason: "invalid_input" }, error: null };
      }
      const existing = store.get(key);
      if (!existing || existing.expiresAt <= now) {
        store.set(key, { value: "1", expiresAt: now + ttl * 1000 });
        return { data: { ok: true, allowed: true, count: 1 }, error: null };
      }
      const cur = /^[0-9]{1,9}$/.test(existing.value) ? Number(existing.value) : 0;
      if (maxLimit !== null && cur >= maxLimit) {
        return { data: { ok: true, allowed: false, count: cur }, error: null };
      }
      const next = cur + 1;
      store.set(key, { value: String(next), expiresAt: existing.expiresAt });
      return { data: { ok: true, allowed: true, count: next }, error: null };
    }
    return { data: null, error: { code: "PGRST202", message: `RPC ${fn} not found` } };
  });

  return { store, rpcCalls, rpc };
}

const makeJson = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

const makeError = (error: string, status = 400, extra: Record<string, unknown> = {}) =>
  makeJson({ success: false, error, ...extra }, status);

function signHmacSha384(payload: string, secret: string): string {
  return crypto.createHmac("sha384", secret).update(payload).digest("hex");
}

function makeChain(result: unknown) {
  const obj: Record<string, unknown> = {};
  for (const m of ["select", "eq", "neq", "in", "order", "limit", "update", "upsert", "insert", "delete"]) {
    obj[m] = () => obj;
  }
  obj.maybeSingle = async () => result;
  obj.single = async () => result;
  obj.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return obj;
}

describe("PostgreSQL Replay Guard & Lock Fallback (Upstash Quota Exhaustion)", () => {
  const origVitest = process.env.VITEST;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (origVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = origVitest;
  });

  it("1. migration 20261229140000 enforces logged table, strict RLS, grants, sorted advisory locks, atomic pre-validation & bounded prune", () => {
    const sqlPath = path.join(
      process.cwd(),
      "supabase/migrations/20261229140000_replay_guard_and_lock_fallback.sql",
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.replay_guard_keys");
    expect(sql).not.toMatch(/CREATE\s+UNLOGGED\s+TABLE/i);
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE ALL ON TABLE public.replay_guard_keys FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.replay_guard_check_atomic");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.replay_guard_acquire_atomic");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.replay_guard_release_atomic");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.prune_expired_replay_guard_keys");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.replay_guard_incr_atomic");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.replay_guard_incr_atomic(TEXT, INT, INT) TO service_role");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.replay_guard_incr_atomic(TEXT, INT, INT) FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("SET search_path = pg_catalog, public, pg_temp");
    expect(sql).toContain("hashtextextended('rg:' || k, 0) AS lock_id");
    expect(sql).toContain("ORDER BY lock_id");
    expect(sql).toContain("PERFORM pg_advisory_xact_lock(v_lock_id);");
    expect(sql).not.toContain("ORDER BY k");
    expect(sql).toContain("v_now := clock_timestamp();");
    expect(sql).toContain("COALESCE(jsonb_typeof(v_elem->'key'), '') <> 'string'");
    expect(sql).toContain("COALESCE(jsonb_typeof(v_elem->'value'), '') <> 'string'");
    expect(sql).toContain("jsonb_typeof(v_elem->'optional') NOT IN ('boolean', 'null')");
    expect(sql).toContain("jsonb_typeof(v_elem->'if_new_key') NOT IN ('string', 'null')");
    expect(sql).toContain("COALESCE(v_elem->'optional' = 'true'::jsonb, false)");
    expect(sql).not.toContain("(v_elem->>'optional')::BOOLEAN");
    expect(sql).toContain("COALESCE(jsonb_typeof(v_elem->'ttl_seconds'), '') <> 'number'");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("WITH ORDINALITY");
    expect(sql).toContain("ORDER BY first_ord");
    expect(sql).toContain("if_new_key");
    expect(sql).toContain("RETURNING guard_key INTO v_written_key");
    expect(sql).toContain("WHERE public.replay_guard_keys.expires_at <= v_now");
    expect(sql).toContain("AND owner_value = v_owner");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.replay_guard_acquire_atomic(TEXT[], JSONB, JSONB) TO service_role");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.replay_guard_acquire_atomic(TEXT[], JSONB, JSONB) FROM PUBLIC, anon, authenticated");
    const acquireBody = sql.slice(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.replay_guard_acquire_atomic"),
      sql.indexOf("CREATE OR REPLACE FUNCTION public.replay_guard_release_atomic"),
    );
    const releaseBody = sql.slice(
      sql.indexOf("CREATE OR REPLACE FUNCTION public.replay_guard_release_atomic"),
      sql.indexOf("CREATE OR REPLACE FUNCTION public.prune_expired_replay_guard_keys"),
    );
    expect(acquireBody).toContain("hashtextextended('rg:' || k, 0) AS lock_id");
    expect(acquireBody).toContain("ORDER BY lock_id");
    expect(releaseBody).toContain("hashtextextended('rg:' || k, 0) AS lock_id");
    expect(releaseBody).toContain("ORDER BY lock_id");
    expect(releaseBody).not.toContain("FOREACH v_lock_key IN ARRAY v_clean");
  });

  it("2. Edge replayGuardDb fails closed on missing RPC, error, throw, malformed payload, and oversized batches", async () => {
    const mod = loadEdgeModule("supabase/functions/_shared/replayGuardDb.ts");
    const dbCheck = mod.dbCheckReplayGuardKeys as (sb: unknown, keys: string[]) => Promise<Record<string, unknown>>;
    const dbAcq = mod.dbAcquireReplayGuard as (sb: unknown, p: Record<string, unknown>) => Promise<Record<string, unknown>>;

    expect(await dbCheck(null, ["k1"])).toEqual({ ok: false });
    expect(await dbAcq({ rpc: async () => ({ data: null, error: { code: "PGRST202" } }) }, { setNx: [{ key: "k", value: "v", ttlSeconds: 10 }] })).toEqual({ ok: false, unavailable: true });
    expect(await dbAcq({ rpc: async () => { throw new Error("boom"); } }, { setNx: [{ key: "k", value: "v", ttlSeconds: 10 }] })).toEqual({ ok: false, unavailable: true });
    expect(await dbAcq({ rpc: async () => ({ data: { ok: false, reason: "nx_conflict" }, error: null }) }, { setNx: [{ key: "k", value: "v", ttlSeconds: 10 }] })).toEqual({ ok: false, unavailable: true });
    expect(await dbCheck({ rpc: async () => ({ data: { ok: true, present: [] }, error: null }) }, ["k1"])).toEqual({ ok: false });
    const tooMany = Array.from({ length: 33 }, (_, i) => `k${i}`);
    expect(await dbCheck({ rpc: vi.fn() }, tooMany)).toEqual({ ok: false });
  });

  it("3. Edge earn-payout tokenAndArchive uses Postgres fallback seamlessly when Upstash returns null (quota exceeded)", async () => {
    const pipe = vi.fn(async () => null);
    const db = createReplayGuardDbSim();
    const sb = { rpc: db.rpc };
    const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe },
      },
    });

    const burnProg = mod.tryBurnEdgeFeedProgressWithStatus as (t: string, ttl?: number, s?: unknown) => Promise<string>;
    const checkReplay = mod.checkEdgeEarnTokenReplay as (
      e: string, t: string, tk?: string, tc?: string, tx?: string[], s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string; tokenHash?: string; progressAlreadyCounted?: boolean; mutualOnlyProgress?: boolean; usedDb?: boolean }>;
    const acqMutual = mod.acquireEdgeMutualLockAndPace as (
      e: string, h: string, s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string; lockOwner?: string; lockedInRedis?: boolean; lockedInDb?: boolean; progWasNew?: boolean }>;
    const relMutual = mod.releaseEdgeMutualLock as (h: string, o: string, rp: boolean, s?: unknown, inDb?: boolean) => Promise<void>;
    const acqEarn = mod.acquireEdgeEarnClaimLockAndPace as (
      e: string, h: string, tk?: string, tc?: string, tx?: string[], s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string; lockOwner?: string; lockedInRedis?: boolean; lockedInDb?: boolean }>;
    const commitEarn = mod.commitEdgeEarnTokens as (
      e: string, h: string, o: string, tk?: string, tc?: string, tx?: string[], s?: unknown, inDb?: boolean,
    ) => Promise<void>;
    const relEarn = mod.releaseEdgeEarnClaimLockAndPace as (
      e: string, h: string, o: string, tk?: string, tc?: string, tx?: string[], s?: unknown, inDb?: boolean,
    ) => Promise<void>;
    const burnEarn = mod.burnEdgeEarnTokensAndPace as (
      e: string, h: string, tk?: string, tc?: string, tx?: string[], s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string }>;

    // Seen progress burn -> ok, duplicate -> duplicate
    expect(await burnProg("tok-seen-1", 7500, sb)).toBe("ok");
    expect(await burnProg("tok-seen-1", 7500, sb)).toBe("duplicate");

    // Earn check sees prior seen progress
    const check1 = await checkReplay("u@test.com", "tok-seen-1", "tel:1", "", [], sb);
    expect(check1).toMatchObject({ ok: true, progressAlreadyCounted: true, mutualOnlyProgress: false, usedDb: true });

    // Mutual soft-NX sets used:feed_progress & used:feed_progress_mutual atomically in a SINGLE RPC call
    const mutHash = crypto.createHash("sha256").update("tok-mut-1").digest("hex");
    const rpcCountBeforeMut = db.rpcCalls.length;
    const m1 = await acqMutual("m@test.com", mutHash, sb);
    expect(m1).toMatchObject({ ok: true, lockedInRedis: false, lockedInDb: true, progWasNew: true });
    expect(db.rpcCalls.length - rpcCountBeforeMut).toBe(1);
    expect(db.store.has(`used:feed_progress_mutual:${mutHash}`)).toBe(true);
    // Earn precheck sees mutualOnlyProgress = true
    expect(await checkReplay("m@test.com", "tok-mut-1", "tel:m", "", [], sb)).toMatchObject({
      ok: true,
      progressAlreadyCounted: true,
      mutualOnlyProgress: true,
      usedDb: true,
    });
    // Mutual on a token that already has used:feed_progress from /seen must NOT set used:feed_progress_mutual
    const mutHashSeen = crypto.createHash("sha256").update("tok-seen-1").digest("hex");
    const mSeen = await acqMutual("m2@test.com", mutHashSeen, sb);
    expect(mSeen).toMatchObject({ ok: true, lockedInRedis: false, lockedInDb: true, progWasNew: false });
    expect(db.store.has(`used:feed_progress_mutual:${mutHashSeen}`)).toBe(false);
    // Same user within 2s hits mutual pace -> 429
    expect(await acqMutual("m@test.com", "other-hash", sb)).toMatchObject({ ok: false, status: 429, code: "RATE_PACING" });
    // Release mutual cleans owned keys
    await relMutual(mutHash, m1.lockOwner!, true, sb, true);
    expect(db.store.has(`used:mutual_token:${mutHash}`)).toBe(false);
    expect(db.store.has(`used:feed_progress:${mutHash}`)).toBe(false);
    expect(db.store.has(`used:feed_progress_mutual:${mutHash}`)).toBe(false);

    // Earn acquire -> concurrent claim (409) -> release -> re-acquire -> commit -> replay (409) + telemetry replay (400)
    const earnHash = crypto.createHash("sha256").update("tok-earn-1").digest("hex");
    const l1 = await acqEarn("e@test.com", earnHash, "tel:e1", "", [], sb);
    expect(l1).toMatchObject({ ok: true, lockedInRedis: false, lockedInDb: true });
    // Concurrent claim on same token fails 409
    expect(await acqEarn("e2@test.com", earnHash, "tel:e2", "", [], sb)).toMatchObject({ ok: false, status: 409, code: "CONCURRENT_CLAIM" });
    // Same user pacing fails 429
    expect(await acqEarn("e@test.com", "diff-hash", "tel:e3", "", [], sb)).toMatchObject({ ok: false, status: 429, code: "RATE_PACING" });
    // Release clears claim, pace & telemetry
    await relEarn("e@test.com", earnHash, l1.lockOwner!, "tel:e1", "", [], sb, true);
    expect(db.store.has(`lock:earn_claim:${earnHash}`)).toBe(false);
    expect(db.store.has("lock:attention_pace:e@test.com")).toBe(false);
    expect(db.store.has("tel:e1")).toBe(false);

    // Re-acquire & commit promotes replay keys and releases claim lock
    const l2 = await acqEarn("e@test.com", earnHash, "tel:e1", "", [], sb);
    expect(l2.ok).toBe(true);
    await commitEarn("e@test.com", earnHash, l2.lockOwner!, "tel:e1", "", [], sb, true);
    expect(db.store.has(`lock:earn_claim:${earnHash}`)).toBe(false);
    expect(db.store.has(`used:feed_token:${earnHash}`)).toBe(true);
    expect(db.store.has(`used:earn_token:${earnHash}`)).toBe(true);
    expect(await checkReplay("e@test.com", "tok-earn-1", "tel:e1", "", [], sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });
    expect(await acqEarn("other@test.com", "fresh-hash", "tel:e1", "", [], sb)).toMatchObject({
      ok: false,
      status: 400,
      code: "TELEMETRY_REPLAY",
    });

    // burnEdgeEarnTokensAndPace uses DB fallback cleanly and prioritizes 409 TOKEN_REPLAYED over 400 TELEMETRY_REPLAY
    expect(await burnEarn("b@test.com", "tok-burn-h", "tel:b1", "", [], sb)).toEqual({ ok: true });
    expect(await burnEarn("b@test.com", "tok-burn-h", "tel:b1", "", [], sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });

    // Redis healthy during acquire, dies (or truncates < cmds.length) during commit -> commit still persists permanent token burn & telemetry to DB
    const flakyPipe = vi.fn(async () => [{ result: "OK" }, { result: "OK" }, { result: "OK" }]);
    const modFlaky = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline: flakyPipe },
      },
    });
    await (modFlaky.commitEdgeEarnTokens as typeof commitEarn)(
      "f@test.com", "hash-flaky", "own-1", "tel:f1", "", [], sb, false,
    );
    expect(db.store.has("used:feed_token:hash-flaky")).toBe(true);
    expect(db.store.has("used:earn_token:hash-flaky")).toBe(true);
    expect(db.store.has("tel:f1")).toBe(true);
  });

  it("4. Edge earn-payout handleSeenAction succeeds via DB fallback on Upstash outage and enforces duplicate + fail-closed 503", async () => {
    const secret = "test-earn-secret-key";
    const adId = "ad-seen-db-1";
    const email = "viewer@test.com";
    const servedAt = String(Date.now() - 5_000);
    const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
    const pipe = vi.fn(async () => null);
    const db = createReplayGuardDbSim();

    const realTokenMod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe },
      },
    });

    const engMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", effectiveClicks: 10 }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: makeError,
          jsonResponse: makeJson,
        },
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: vi.fn(async () => ({ valid: true, expSec: Math.floor(Date.now() / 1000) + 3600 })),
        },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })) },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe, isUpstashQuotaCircuitOpen: () => true },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
        "./tokenAndArchive.ts": realTokenMod,
        "./claimGuards.ts": {
          reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, skipAdCounter: false })),
          releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
        },
      },
    });

    const makeSb = (rpcFn: typeof db.rpc) => ({
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn.startsWith("replay_guard_")) return rpcFn(fn, args);
        if (fn === "consume_ad_8h_window_quota") return { data: { allowed: true, count: 1, reset_in_seconds: 28800 }, error: null };
        if (fn === "record_ad_seen") return { data: { success: true, impression_count: 2 }, error: null };
        if (fn === "increment_user_monetization_clicks_atomic") return { data: { clicks: 11, monetized: false }, error: null };
        return { data: null, error: null };
      }),
      from: (table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: {
              id: adId,
              user_email: "owner@test.com",
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              cost_per_impression: 15,
              impressions: 100,
              impression_count: 1,
              user_frequency_cap: 1,
              campaign_days: 7,
            },
            error: null,
          });
        }
        if (table === "users") {
          return makeChain({
            data: { id: "u-1", monetization_clicks: 10, monetized: false, atw_tier: "ATW1" },
            error: null,
          });
        }
        return makeChain({ data: null, error: null });
      },
    });

    const handleSeen = engMod.handleSeenAction as (
      sb: unknown, adId: string, cleanEmail: string, reqEmail: string, body: Record<string, unknown>,
    ) => Promise<Response>;

    const res1 = await handleSeen(makeSb(db.rpc), adId, email, email, { token, servedAt });
    expect(res1.status).toBe(200);
    expect((await res1.json()).success).toBe(true);

    // Anti-rapid-click & pace locks stay held briefly on committed 200 (matching Redis parity)
    expect(db.store.has(`lock:click:${email}:${adId}:seen`)).toBe(true);
    expect(db.store.has(`lock:seen_pace:${email}`)).toBe(true);

    // Replaying exact same token returns duplicate: true (progressAlreadyRecorded)
    const res2 = await handleSeen(makeSb(db.rpc), adId, email, email, { token, servedAt });
    expect(res2.status).toBe(200);
    expect(await res2.json()).toMatchObject({ success: true, duplicate: true, progressAlreadyRecorded: true });

    // On 503 quota failure, DB seen lock IS released cleanly
    const tokenQuotaFail = signHmacSha384(`${adId}:${email}:${Number(servedAt) - 10}`, secret);
    const noQuotaSb = {
      ...makeSb(db.rpc),
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn.startsWith("replay_guard_")) return db.rpc(fn, args);
        if (fn === "consume_ad_8h_window_quota") return { data: null, error: { message: "quota down" } };
        return { data: null, error: null };
      }),
    };
    db.store.delete(`lock:click:${email}:${adId}:seen`);
    db.store.delete(`lock:seen_pace:${email}`);
    const resQuotaFail = await handleSeen(noQuotaSb, adId, email, email, {
      token: tokenQuotaFail,
      servedAt: String(Number(servedAt) - 10),
    });
    expect(resQuotaFail.status).toBe(503);
    expect((await resQuotaFail.json()).code).toBe("QUOTA_GUARD_UNAVAILABLE");
    expect(db.store.has(`lock:click:${email}:${adId}:seen`)).toBe(false);
    expect(db.store.has(`lock:seen_pace:${email}`)).toBe(false);

    // Missing DB fallback RPC still fails closed 503 REPLAY_GUARD_UNAVAILABLE
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const res3 = await handleSeen(makeSb(brokenRpc), adId, email, email, { token, servedAt });
    expect(res3.status).toBe(503);
    expect((await res3.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");

    // Partial Upstash error array on preSeenRes (e.g. non-quota error on lock/pace) must trigger DB fallback, NOT run unguarded
    const tokenPartialErr = signHmacSha384(`${adId}:${email}:${Number(servedAt) - 20}`, secret);
    const partialPipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
      if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
        return [
          { result: null },
          { error: "ERR transient lock failure" },
          { error: "ERR transient pace failure" },
          { result: null },
          { result: 0 },
          { result: 0 },
          { result: 0 },
          { result: 0 },
        ];
      }
      return null;
    });
    const engPartialMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", effectiveClicks: 10 }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: makeError,
          jsonResponse: makeJson,
        },
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: vi.fn(async () => ({ valid: true, expSec: Math.floor(Date.now() / 1000) + 3600 })),
        },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })) },
        "../_shared/rateLimit.ts": { upstashPipeline: partialPipe, isUpstashQuotaCircuitOpen: () => true },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
        "./tokenAndArchive.ts": realTokenMod,
        "./claimGuards.ts": {
          reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, skipAdCounter: false })),
          releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
        },
      },
    });
    const resPartialFailClosed = await (engPartialMod.handleSeenAction as typeof handleSeen)(
      makeSb(brokenRpc), adId, email, email, { token: tokenPartialErr, servedAt: String(Number(servedAt) - 20) },
    );
    expect(resPartialFailClosed.status).toBe(503);
    expect((await resPartialFailClosed.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");

    // Truncated length-4 preSeenRes with token must also trigger DB fallback
    const truncPipe = vi.fn(async () => [{ result: null }, { result: "OK" }, { result: "OK" }, { result: null }]);
    const engTruncMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", effectiveClicks: 10 }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: makeError,
          jsonResponse: makeJson,
        },
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: vi.fn(async () => ({ valid: true, expSec: Math.floor(Date.now() / 1000) + 3600 })),
        },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })) },
        "../_shared/rateLimit.ts": { upstashPipeline: truncPipe, isUpstashQuotaCircuitOpen: () => true },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
        "./tokenAndArchive.ts": realTokenMod,
        "./claimGuards.ts": {
          reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, skipAdCounter: false })),
          releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
        },
      },
    });
    const resTrunc = await (engTruncMod.handleSeenAction as typeof handleSeen)(
      makeSb(brokenRpc), adId, email, email, { token: tokenPartialErr, servedAt: String(Number(servedAt) - 20) },
    );
    expect(resTrunc.status).toBe(503);
    expect((await resTrunc.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");

    // Write-behind failure after DB progress burn must release the DB progress row cleanly
    const wbFailToken = signHmacSha384(`${adId}:${email}:${Number(servedAt) - 30}`, secret);
    const wbFailHash = crypto.createHash("sha256").update(wbFailToken).digest("hex");
    const wbPipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
      if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
        return [
          { result: null }, { result: "OK" }, { result: "OK" }, { result: null },
          { result: 0 }, { result: 0 }, { result: 0 }, { result: 0 },
        ];
      }
      if (cmds[0]?.[0] === "SET" && String(cmds[0]?.[1]).startsWith("used:feed_progress:")) {
        return null; // Force DB progress burn
      }
      if (cmds[0]?.[0] === "HINCRBY") {
        return null; // Force write-behind failure
      }
      return cmds.map(() => ({ result: 1 }));
    });
    const wbTokMod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline: wbPipe },
      },
    });
    const wbEngMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", effectiveClicks: 10 }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          errorResponse: makeError,
          jsonResponse: makeJson,
        },
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: vi.fn(async () => ({ valid: true, expSec: Math.floor(Date.now() / 1000) + 3600 })),
        },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })) },
        "../_shared/rateLimit.ts": { upstashPipeline: wbPipe, isUpstashQuotaCircuitOpen: () => false },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
        "./tokenAndArchive.ts": wbTokMod,
        "./claimGuards.ts": {
          reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, skipAdCounter: false })),
          releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
        },
      },
    });
    const wbRes = await (wbEngMod.handleSeenAction as typeof handleSeen)(
      makeSb(db.rpc), adId, email, email, { token: wbFailToken, servedAt: String(Number(servedAt) - 30) },
    );
    expect(wbRes.status).toBe(503);
    expect((await wbRes.json()).code).toBe("SEEN_RECORD_UNAVAILABLE");
    expect(db.store.has(`used:feed_progress:${wbFailHash}`)).toBe(false);
  });

  it("5. Edge manageBoostAndList acquires & releases lock:boost and lock:wallet via DB fallback when Upstash returns null", async () => {
    const pipe = vi.fn(async () => null);
    const db = createReplayGuardDbSim();
    const adId = "ad-boost-db-1";
    const email = "adv@test.com";

    const mod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
      moduleExports: {
        "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
        "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: async () => "t" },
        "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => ({ restricted: false }) },
        "../_shared/paymentActivation.ts": {
          deductWalletAtomic: vi.fn(async () => ({ success: true, newBalance: 5000 })),
          refundWalletAtomic: vi.fn(async () => ({ success: true })),
        },
        "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: async () => {},
          invalidateAdBudgetCacheEdge: async () => {},
          invalidateHighlightsPoolCacheEdge: async () => {},
          invalidateUserCampaignsCacheEdge: async () => {},
          syncBiddedAdActivationEdge: async () => {},
        },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
        "../_shared/securityControls.ts": {
          checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }),
          checkEdgeRedisSecurityHold: async () => ({ active: false }),
        },
        "../_shared/urlValidation.ts": { validateSafeUrl: () => ({ valid: true, sanitized: "https://paayh.com" }) },
        "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
        "./analytics.ts": { buildEdgeCampaignAnalyticsPayload: () => ({}), computeAdSpendMetricsEdge: () => ({}) },
        "./engagementPollVote.ts": { normalizePollCountsEdge: () => [], normalizePollOptionsEdge: () => [] },
        "./manageBoostPlan.ts": {
          buildBoostPlan: async () => ({
            ok: true,
            totalCost: 1500,
            effectiveCostPerUnit: 15,
            addImpNum: 100,
            addDays: 0,
            updateFields: { impressions: 200, cost_per_impression: 15, is_bidded: false },
          }),
        },
      },
    });

    const makeBoostSb = (rpcOverride?: typeof db.rpc) => ({
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn.startsWith("replay_guard_")) return (rpcOverride || db.rpc)(fn, args);
        if (fn === "apply_ad_boost_atomic") return { data: { success: true, cost_per_impression: 15, is_bidded: false }, error: null };
        if (fn === "write_double_entry_ledger_pair") return { data: { success: true }, error: null };
        return { data: null, error: null };
      }),
      from: (table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: { id: adId, user_email: email, is_paused: false, impressions: 100, impression_count: 10, cost_per_impression: 15 },
            error: null,
          });
        }
        if (table === "users") {
          return makeChain({ data: { id: "u-adv", wallet_pin_hash: "h" }, error: null });
        }
        if (table === "ad_reports" || table === "deactivated_users") {
          return makeChain({ data: table === "ad_reports" ? [] : null, error: null });
        }
        return makeChain({ data: null, error: null });
      },
    });

    const handleBoost = mod.handleBoostCampaignOrHighlight as (
      sb: unknown, cleanEmail: string, action: "boost_ad", body: Record<string, unknown>,
    ) => Promise<Response>;

    // Succeeds via DB fallback and releases both locks afterward
    const okRes = await handleBoost(makeBoostSb(), email, "boost_ad", {
      adId,
      additionalImpressions: 100,
      paymentMethod: "wallet",
      pin: "1234",
    });
    expect(okRes.status).toBe(200);
    expect(db.store.has(`lock:boost:${adId}`)).toBe(false);
    expect(db.store.has(`lock:wallet:${email}`)).toBe(false);

    // Pre-existing DB boost lock returns 409
    db.store.set(`lock:boost:${adId}`, { value: "other-owner", expiresAt: Date.now() + 60_000 });
    const conflictRes = await handleBoost(makeBoostSb(), email, "boost_ad", {
      adId,
      additionalImpressions: 100,
      paymentMethod: "wallet",
      pin: "1234",
    });
    expect(conflictRes.status).toBe(409);
    db.store.delete(`lock:boost:${adId}`);

    // Missing DB fallback RPC still fails closed 503
    const missingRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const failRes = await handleBoost(makeBoostSb(missingRpc), email, "boost_ad", {
      adId,
      additionalImpressions: 100,
      paymentMethod: "wallet",
      pin: "1234",
    });
    expect(failRes.status).toBe(503);
  });

  it("6. Web pohTokenBurn works via DB fallback in strict prod when Redis is not ready and enforces replay/pacing/503", async () => {
    const db = createReplayGuardDbSim();
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.VITEST;

    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(), del: vi.fn(async () => 1), eval: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: db.rpc },
    }));
    vi.doMock("@/lib/security/fraudTelemetry", () => ({
      recordFraudIntercepted: vi.fn(async () => {}),
    }));

    const { burnEarnTokensAndPace, releaseMutualTokensAndProgress } = await import("../earn/pohTokenBurn");

    // Mutual succeeds in DB fallback & releases owned keys cleanly
    const mutCtx: import("../earn/pohTokenBurn").EarnTokenBurnContext = {
      type: "mutual",
      adId: "ad-w1",
      emailKey: "w@test.com",
      tokenHash: "whash-mut",
      telemetryReplayKey: "",
      verifiedViewDurationMs: 25_000,
    };
    expect(await burnEarnTokensAndPace(mutCtx)).toBeNull();
    expect(mutCtx.lockedInDb).toBe(true);
    expect(mutCtx.progWasNew).toBe(true);
    await releaseMutualTokensAndProgress("whash-mut", mutCtx.lockOwner, true, true);
    expect(db.store.has("used:mutual_token:whash-mut")).toBe(false);
    expect(db.store.has("used:feed_progress:whash-mut")).toBe(false);

    // Earn succeeds, duplicate hits 409 TOKEN_REPLAYED, different token within pace window hits 429
    const earnCtx = {
      type: "earn" as const,
      adId: "ad-w2",
      emailKey: "we@test.com",
      tokenHash: "whash-earn-1",
      telemetryReplayKey: "tel:we1",
      verifiedViewDurationMs: 25_000,
    };
    expect(await burnEarnTokensAndPace(earnCtx)).toBeNull();
    const replayRes = await burnEarnTokensAndPace(earnCtx);
    expect(replayRes?.status).toBe(409);
    const paceRes = await burnEarnTokensAndPace({ ...earnCtx, tokenHash: "whash-earn-2", telemetryReplayKey: "tel:we2" });
    expect(paceRes?.status).toBe(429);

    // Missing DB RPC still fails closed 503
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(), del: vi.fn(async () => 1), eval: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: null, error: { code: "PGRST202" } })) },
    }));
    const { burnEarnTokensAndPace: burnFail } = await import("../earn/pohTokenBurn");
    const res503 = await burnFail(earnCtx);
    expect(res503?.status).toBe(503);
    expect((await res503?.json())?.code).toBe("REPLAY_GUARD_UNAVAILABLE");
  });

  it("7. Web POST /api/campaigns/boost and executeBoostWalletPayment succeed via DB fallback in strict prod when Redis is down", async () => {
    const db = createReplayGuardDbSim();
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.VITEST;

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "adv@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(), get: vi.fn(), del: vi.fn(), eval: vi.fn(), incr: vi.fn(async () => 1) },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: db.rpc,
        from: () => makeChain({ data: null, error: null }),
      },
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      spendWalletBalanceAtomic: vi.fn(async () => ({ success: true, newBalance: 4000 })),
      refundWalletDeductionAtomic: vi.fn(async () => ({ success: true })),
    }));
    vi.doMock("@/lib/ads/boostHelpers", () => ({
      applyCampaignBoostDatabaseUpdates: vi.fn(async () => {}),
      checkAccountSecurityHold: vi.fn(async () => ({ active: false })),
      computeBoostPricingAndPayload: vi.fn(async () => ({
        adFloorRate: 15,
        highlightFloorNgn: 1000,
        currentCost: 15,
        effectiveCost: 15,
        customPriorityBidNgn: 0,
        totalCost: 1500,
        updatePayload: { impressions: 200 },
      })),
      resolveBoostTargetAndContext: vi.fn(async () => ({
        ad: { id: "ad-web-1", user_email: "adv@paayh.com", is_paused: false, approved_at: "2026-01-01T00:00:00Z", impressions: 100, impression_count: 10, cost_per_impression: 15 },
        sourceTable: "addsactive",
        isHighlight: false,
        userRow: { id: "u-web", country: "Nigeria", wallet_pin_hash: "h" },
        userHasLockCols: false,
        userHasHoldCol: true,
        userFetchError: null,
        hasActiveReports: false,
      })),
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      resolveStoredWalletPinHash: () => "h",
      verifyTransactionPin: vi.fn(async () => ({ valid: true })),
    }));
    vi.doMock("@/lib/ads/capacityEstimator", () => ({
      assessAdDeliveryCapacity: vi.fn(async () => ({ telemetryAvailable: false, allowed: true })),
      isConcreteTargetingValue: () => false,
      toPublicAdCapacityResponse: () => ({}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn(async () => "u-web"),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));

    const { POST } = await import("../../app/api/campaigns/boost/route");
    const okRes = await POST(
      new NextRequest("http://localhost:3000/api/campaigns/boost", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          adId: "ad-web-1",
          additionalImpressions: 100,
          paymentMethod: "wallet",
          pin: "1234",
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(db.store.has("lock:boost:ad-web-1")).toBe(false);
    expect(db.store.has("lock:wallet:adv@paayh.com")).toBe(false);

    // Pre-existing DB lock returns 409
    db.store.set("lock:boost:ad-web-1", { value: "other", expiresAt: Date.now() + 60_000 });
    const busyRes = await POST(
      new NextRequest("http://localhost:3000/api/campaigns/boost", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          adId: "ad-web-1",
          additionalImpressions: 100,
          paymentMethod: "wallet",
          pin: "1234",
        }),
      }),
    );
    expect(busyRes.status).toBe(409);
  });

  it("8. Web pohHmacChecks uses DB fallback in strict prod when Redis is down for both mutual and earn (closes mutual bypass)", async () => {
    const db = createReplayGuardDbSim();
    const secret = "test-web-earn-secret-key";
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EARN_TOKEN_SECRET", secret);
    vi.stubEnv("AUTH0_SECRET", "test-auth0-secret-32-chars-minimum-123456");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    delete process.env.VITEST;

    const adId = "ad-hmac-db-1";
    const email = "hmac@test.com";
    const servedAt = Date.now() - 30_000;
    const viewStartedAt = Date.now() - 25_000;
    const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
    const viewToken = signHmacSha384(`view:${adId}:${email}:${viewStartedAt}:${servedAt}`, secret);
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    // Pre-populate mutual-only progress from Edge /seen or /mutual in PostgreSQL
    db.store.set(`used:feed_progress:${tokenHash}`, { value: "m-owner", expiresAt: Date.now() + 60_000 });
    db.store.set(`used:feed_progress_mutual:${tokenHash}`, { value: "m-owner", expiresAt: Date.now() + 60_000 });

    vi.doMock("@/lib/redis", () => ({
      default: { exists: vi.fn(), get: vi.fn(), set: vi.fn(), del: vi.fn(), eval: vi.fn(), pipeline: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: db.rpc },
    }));
    vi.doMock("@/lib/security/fraudTelemetry", () => ({
      recordFraudIntercepted: vi.fn(async () => {}),
    }));

    const { verifyEarnHmacAndDwell } = await import("../earn/pohHmacChecks");

    // Mutual with deferTokenBurn MUST return burnContext (previously undefined when Redis down!)
    const mutOut = await verifyEarnHmacAndDwell(
      { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: true },
      null,
    );
    expect(mutOut.progressAlreadyCounted).toBe(true);
    expect(mutOut.earlyReturn?.errorResponse).toBeUndefined();
    expect(mutOut.earlyReturn?.burnContext).toMatchObject({ type: "mutual", adId, emailKey: email, tokenHash });

    // Mutual replay in DB returns 409 TOKEN_REPLAYED
    db.store.set(`used:mutual_token:${tokenHash}`, { value: "m-owner", expiresAt: Date.now() + 60_000 });
    const mutReplay = await verifyEarnHmacAndDwell(
      { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: true },
      null,
    );
    expect(mutReplay.earlyReturn?.errorResponse?.status).toBe(409);

    // Earn sees mutualOnlyProgress from DB
    const earnOut = await verifyEarnHmacAndDwell(
      { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt, deferTokenBurn: true },
      null,
    );
    expect(earnOut.earlyReturn).toBeUndefined();
    expect(earnOut.progressAlreadyCounted).toBe(true);
    expect(earnOut.mutualOnlyProgress).toBe(true);
    expect(earnOut.progressBurnedWithoutViewTelemetry).toBe(true);

    // Earn replay in DB returns 409 TOKEN_REPLAYED
    db.store.set(`used:feed_token:${tokenHash}`, { value: email, expiresAt: Date.now() + 60_000 });
    const earnReplay = await verifyEarnHmacAndDwell(
      { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt, deferTokenBurn: true },
      null,
    );
    expect(earnReplay.earlyReturn?.errorResponse?.status).toBe(409);

    // Missing DB RPC fails closed 503 REPLAY_GUARD_UNAVAILABLE for both mutual and earn
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: { exists: vi.fn(), get: vi.fn(), set: vi.fn(), del: vi.fn(), eval: vi.fn(), pipeline: vi.fn() },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: vi.fn(async () => ({ data: null, error: { code: "PGRST202" } })) },
    }));
    vi.doMock("@/lib/security/fraudTelemetry", () => ({
      recordFraudIntercepted: vi.fn(async () => {}),
    }));
    const { verifyEarnHmacAndDwell: verifyDown } = await import("../earn/pohHmacChecks");
    const mut503 = await verifyDown(
      { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: true },
      null,
    );
    expect(mut503.earlyReturn?.errorResponse?.status).toBe(503);
    const earn503 = await verifyDown(
      { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt, deferTokenBurn: true },
      null,
    );
    expect(earn503.earlyReturn?.errorResponse?.status).toBe(503);
  });

  it("9. Web POST /api/earn does not return spurious 429 when Redis quota trips mid-rapidClickLock set()", async () => {
    let redisReady = true;
    vi.doMock("@/lib/auth0", () => ({ auth0: { getSession: vi.fn(async () => null) } }));
    vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => "u@test.com") }));
    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        set: vi.fn(async () => {
          redisReady = false;
          return null;
        }),
        get: vi.fn(async () => null),
      },
      isRedisReady: () => redisReady,
    }));
    vi.doMock("@/lib/earn/pohValidator", () => ({
      validateEarnSecurityAndPoh: vi.fn(async () => ({
        verifiedViewDurationMs: 25_000,
        bonusSeconds: 0,
        attentionSharePercent: 0.492,
        burnContext: undefined,
      })),
      burnEarnTokensAndPace: vi.fn(async () => null),
    }));
    vi.doMock("@/lib/earn/redisSync", () => ({
      checkVelocityAndAdCache: vi.fn(async () => ({ rawCpi: 20, isPlatformPost: false, adDetail: { user_email: "adv@test.com" }, cachedProf: { monetized: true } })),
      recordEarnVelocityHistory: vi.fn(async () => {}),
      syncPacingAndSeenSet: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/earn/claimProcessor", () => ({
      processEarnClaim: vi.fn(async () => ({
        adIdToUnlock: null,
        earnedRateNumber: 9.84,
        updatedBalance: 100,
        liveClicks: 501,
        atomicViews: 1,
        atomicCap: 1,
      })),
    }));
    vi.doMock("@/lib/earn/mutualHandler", () => ({ processMutualClaim: vi.fn() }));
    vi.doMock("@/lib/utils/cache", () => ({ releaseEarnLock: vi.fn(async () => {}) }));

    const { POST } = await import("../../app/api/earn/route");
    const res = await POST(
      new NextRequest("http://localhost:3000/api/earn", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId: "ad-1", type: "earn", token: "tok", servedAt: String(Date.now() - 25_000) }),
      }),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).success).toBe(true);
  });

  it("10. Edge earn-payout handleEarnClaim succeeds end-to-end via DB fallback when Upstash returns null, blocks replay (409), and fails closed (503) without RPC", async () => {
    const secret = "test-earn-secret-key";
    const adId = "ad-claim-db-1";
    const email = "earner@test.com";
    const servedAt = String(Date.now() - 30_000);
    const viewStartedAt = String(Date.now() - 25_000);
    const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
    const viewToken = signHmacSha384(`view:${adId}:${email}:${viewStartedAt}:${servedAt}`, secret);
    const vectors = Array.from({ length: 8 }, (_, i) => ({
      x: 100 + i * 18 + (i % 2 === 0 ? 1 : -1),
      y: 220 + Math.round(Math.sin(i * 0.7) * 9),
      t: 1000 + i * 32,
      p: 0.45 + (i % 3) * 0.08,
      mode: "swipe",
    }));

    const pipe = vi.fn(async () => null);
    const db = createReplayGuardDbSim();
    const realTokenMod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe },
      },
    });
    const claimMod = loadEdgeModule("supabase/functions/earn-payout/claimProcessor.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "ATW1", holdingCap: 30000 }) },
        "../_shared/botDetection.ts": { evaluateEarningVelocity: () => ({ isBotSuspect: false }) },
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set<string>(),
          isAdminEmail: () => false,
          jsonResponse: makeJson,
        },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true, botScore: 5, reasons: [] }) },
        "../_shared/ledgerSeal.ts": { recordLedgerSealEdge: async () => ({ persisted: true }) },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({ monetizationNotified: false, atwNotified: false }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe },
        "../_shared/targetingRank.ts": {
          computeCampaignBroadeningPlanEdge: () => ({
            effectiveUserCap: 1,
            maxPossibleUserCap: 1,
            dailyUserCap: 1,
          }),
        },
        "../_shared/geoDistribution.ts": {
          buildGeoPipelineCommandsEdge: () => [],
          extractViewerGeoFromHeadersEdge: () => ({ country: "NG", region: "LA" }),
          reconcileGeoTailEdge: () => {},
          scheduleGeoDeltaEdge: () => {},
        },
        "./claimFallback.ts": { executeDirectDbEarnFallback: vi.fn() },
        "./claimGuards.ts": {
          MAX_POH_RETRIES: 2,
          POH_CHALLENGE_TYPES: ["swipe", "hold", "tap"],
          checkPollVoteSatisfiedEdge: async () => true,
          clearEdgePerAdPohRetry: async () => {},
          enrichRpcEarningPaymentMetadata: async () => {},
          incrementEdgePerAdPohRetry: async () => 1,
          releaseEdgeAdBudgetSlot: async () => {},
          reserveEdgeAdBudgetSlot: async () => ({ reserved: false, exhausted: false, skipAdCounter: false }),
        },
        "./tokenAndArchive.ts": realTokenMod,
      },
    });

    const makeSb = (rpcFn: typeof db.rpc) => ({
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn.startsWith("replay_guard_")) return rpcFn(fn, args);
        if (fn === "claim_ad_earning_atomic") {
          return {
            data: {
              success: true,
              code: "EARN_SUCCESS",
              earned_amount: 9.84,
              net_credited: 9.84,
              new_balance: 109.84,
              new_clicks: 501,
              monetized: true,
              impression_count: 2,
              views_used: 1,
              max_views: 1,
            },
            error: null,
          };
        }
        return { data: null, error: null };
      }),
      from: (table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: {
              id: adId,
              user_email: "owner@test.com",
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              cost_per_impression: 20,
              impressions: 100,
              impression_count: 1,
              user_frequency_cap: 1,
              campaign_days: 7,
              mutual_targets: [],
              poll_options: [],
            },
            error: null,
          });
        }
        if (table === "users") {
          return makeChain({
            data: {
              id: "u-earner",
              email,
              balance: 100,
              monetization_clicks: 500,
              monetized: true,
              has_cancelled_monetization: false,
              suspended_until: null,
              ad_account_status: "active",
              mutuals: [],
            },
            error: null,
          });
        }
        return makeChain({ data: null, error: null });
      },
    });

    const handleEarnClaim = claimMod.handleEarnClaim as (
      sb: unknown, adId: string, cleanEmail: string, reqEmail: string, body: Record<string, unknown>,
    ) => Promise<Response>;

    const body = { token, servedAt, viewToken, viewStartedAt, telemetry: vectors, bonusSeconds: 0 };
    const okRes = await handleEarnClaim(makeSb(db.rpc), adId, email, email, body);
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).success).toBe(true);

    // Exact replay rejected 409 TOKEN_REPLAYED (not 400 TELEMETRY_REPLAY)
    const replayRes = await handleEarnClaim(makeSb(db.rpc), adId, email, email, body);
    expect(replayRes.status).toBe(409);
    expect((await replayRes.json()).code).toBe("TOKEN_REPLAYED");

    // Missing DB RPC still fails closed 503 REPLAY_GUARD_UNAVAILABLE
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const fail503 = await handleEarnClaim(makeSb(brokenRpc), adId, email, email, body);
    expect(fail503.status).toBe(503);
    expect((await fail503.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
  });

  it("11. Edge tokenAndArchive treats [], [null], and arrays containing null entries as invalid and falls back to DB", async () => {
    let pipeImpl: (cmds: Array<Array<string | number>>) => Promise<unknown> = async () => [];
    const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => pipeImpl(cmds));
    const db = createReplayGuardDbSim();
    const sb = { rpc: db.rpc };
    const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe },
      },
    });

    const burnProg = mod.tryBurnEdgeFeedProgressWithStatus as (t: string, ttl?: number, s?: unknown) => Promise<string>;
    const acqMutual = mod.acquireEdgeMutualLockAndPace as (
      e: string, h: string, s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string; lockedInDb?: boolean }>;
    const acqEarn = mod.acquireEdgeEarnClaimLockAndPace as (
      e: string, h: string, tk?: string, tc?: string, tx?: string[], s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string; lockedInDb?: boolean }>;
    const burnEarn = mod.burnEdgeEarnTokensAndPace as (
      e: string, h: string, tk?: string, tc?: string, tx?: string[], s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string }>;

    // tryBurnEdgeFeedProgressWithStatus: [] and [null] fall back to DB instead of returning "duplicate"
    pipeImpl = async () => [];
    expect(await burnProg("tok-empty-arr", 7500, sb)).toBe("ok");
    pipeImpl = async () => [null];
    expect(await burnProg("tok-null-elem", 7500, sb)).toBe("ok");
    expect(await burnProg("tok-null-elem", 7500, null)).toBe("unavailable");

    // acquireEdgeMutualLockAndPace: preRes [] / [null] fall back to DB and respect pre-existing DB burn
    db.store.set("used:mutual_token:mut-replayed", { value: "other", expiresAt: Date.now() + 60_000 });
    pipeImpl = async () => [];
    expect(await acqMutual("m1@test.com", "mut-replayed", sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });
    pipeImpl = async () => [null];
    expect(await acqMutual("m1@test.com", "mut-replayed", sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });

    // acquireEdgeMutualLockAndPace: paceRes [] / [null] fall back to DB instead of returning 429 RATE_PACING
    pipeImpl = async (cmds) => (cmds[0]?.[0] === "EXISTS" ? [{ result: 0 }] : []);
    expect(await acqMutual("m-pace-empty@test.com", "mut-pace-empty", sb)).toMatchObject({
      ok: true,
      lockedInDb: true,
    });
    pipeImpl = async (cmds) => (cmds[0]?.[0] === "EXISTS" ? [{ result: 0 }] : [null]);
    expect(await acqMutual("m-pace-null@test.com", "mut-pace-null", sb)).toMatchObject({
      ok: true,
      lockedInDb: true,
    });

    // acquireEdgeMutualLockAndPace: burnRes containing null falls back to DB (and rolls back Redis)
    pipeImpl = async (cmds) => {
      if (cmds[0]?.[0] === "EXISTS") return [{ result: 0 }];
      if (cmds.length === 1 && cmds[0]?.[0] === "SET") return [{ result: "OK" }];
      if (cmds.length === 2 && cmds[0]?.[0] === "SET") return [{ result: "OK" }, null];
      return cmds.map(() => ({ result: 1 }));
    };
    expect(await acqMutual("m-burn-null@test.com", "mut-burn-null", sb)).toMatchObject({
      ok: true,
      lockedInDb: true,
    });

    // acquireEdgeEarnClaimLockAndPace: checkRes & lockRes containing null fall back to DB
    db.store.set("used:feed_token:earn-replayed", { value: "other", expiresAt: Date.now() + 60_000 });
    pipeImpl = async (cmds) => (cmds[0]?.[0] === "EXISTS" ? [null, { result: 0 }] : cmds.map(() => ({ result: "OK" })));
    expect(await acqEarn("e1@test.com", "earn-replayed", "", "", [], sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });
    pipeImpl = async (cmds) => {
      if (cmds[0]?.[0] === "EXISTS") return [{ result: 0 }, { result: 0 }];
      if (cmds[0]?.[0] === "SET") return [{ result: "OK" }, null];
      return cmds.map(() => ({ result: 1 }));
    };
    expect(await acqEarn("e2@test.com", "earn-lock-null", "", "", [], sb)).toMatchObject({
      ok: true,
      lockedInDb: true,
    });

    // burnEdgeEarnTokensAndPace: existsRes & burnRes containing null fall back to DB
    pipeImpl = async (cmds) => (cmds[0]?.[0] === "EXISTS" ? [null, { result: 0 }] : cmds.map(() => ({ result: "OK" })));
    expect(await burnEarn("b1@test.com", "earn-replayed", "", "", [], sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });
    pipeImpl = async (cmds) => {
      if (cmds[0]?.[0] === "EXISTS") return [{ result: 0 }, { result: 0 }];
      if (cmds[0]?.[0] === "SET") return [null, { result: "OK" }, { result: "OK" }, { result: "OK" }];
      return cmds.map(() => ({ result: 1 }));
    };
    expect(await burnEarn("b2@test.com", "earn-burn-null", "", "", [], sb)).toEqual({ ok: true });
  });

  it("12. Edge handleSeenAction falls back to DB when paidClaimRes returns [] or [null] after mutual-only progress", async () => {
    const secret = "test-earn-secret-key";
    const adId = "ad-seen-paid-null";
    const email = "viewer-paid@test.com";
    const db = createReplayGuardDbSim();

    const makeSb = (rpcFn: typeof db.rpc) => ({
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn.startsWith("replay_guard_")) return rpcFn(fn, args);
        if (fn === "consume_ad_8h_window_quota") return { data: { allowed: true, count: 1, reset_in_seconds: 28800 }, error: null };
        if (fn === "record_ad_seen") return { data: { success: true, impression_count: 2 }, error: null };
        if (fn === "increment_user_monetization_clicks_atomic") return { data: { clicks: 11, monetized: false }, error: null };
        return { data: null, error: null };
      }),
      from: (table: string) => {
        if (table === "addsactive") {
          return makeChain({
            data: {
              id: adId,
              user_email: "owner@test.com",
              is_paused: false,
              completed_at: null,
              is_admin_post: false,
              cost_per_impression: 15,
              impressions: 100,
              impression_count: 1,
              user_frequency_cap: 1,
              campaign_days: 7,
            },
            error: null,
          });
        }
        if (table === "users") {
          return makeChain({
            data: { id: "u-1", monetization_clicks: 10, monetized: false, atw_tier: "ATW1" },
            error: null,
          });
        }
        return makeChain({ data: null, error: null });
      },
    });

    const runWithPaidClaimResponse = async (paidRes: unknown, servedAt: string, rpcFn: typeof db.rpc) => {
      const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
      const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
        if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
          return [
            { result: null }, { result: "OK" }, { result: "OK" }, { result: null },
            { result: 1 }, { result: 1 }, { result: 0 }, { result: 0 },
          ];
        }
        if (cmds[0]?.[0] === "SET" && String(cmds[0]?.[1]).startsWith("used:feed_progress_paid:")) {
          return paidRes;
        }
        return cmds.map(() => ({ result: 1 }));
      });
      const tokMod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
        moduleExports: {
          "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
          "../_shared/cors.ts": { jsonResponse: makeJson },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe },
        },
      });
      const engMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
        moduleExports: {
          "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", effectiveClicks: 10 }) },
          "../_shared/cors.ts": {
            AFFILIATE_EMAILS: new Set<string>(),
            errorResponse: makeError,
            jsonResponse: makeJson,
          },
          "../_shared/highlightImpressionToken.ts": {
            HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
            HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
            HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
            HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
            HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
            verifyHighlightImpressionTokenEdge: vi.fn(async () => ({ valid: true, expSec: Math.floor(Date.now() / 1000) + 3600 })),
          },
          "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })) },
          "../_shared/rateLimit.ts": { upstashPipeline: pipe, isUpstashQuotaCircuitOpen: () => true },
          "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
          "./tokenAndArchive.ts": tokMod,
          "./claimGuards.ts": {
            reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, skipAdCounter: false })),
            releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
          },
        },
      });
      const handleSeen = engMod.handleSeenAction as (
        sb: unknown, adId: string, cleanEmail: string, reqEmail: string, body: Record<string, unknown>,
      ) => Promise<Response>;
      return await handleSeen(makeSb(rpcFn), adId, email, email, { token, servedAt });
    };

    const servedEmpty = String(Date.now() - 5_000);
    const servedNull = String(Date.now() - 6_000);
    const served503 = String(Date.now() - 7_000);

    const resEmpty = await runWithPaidClaimResponse([], servedEmpty, db.rpc);
    expect(resEmpty.status).toBe(200);
    const bodyEmpty = await resEmpty.json();
    expect(bodyEmpty.success).toBe(true);
    expect(bodyEmpty.duplicate).not.toBe(true);

    const resNull = await runWithPaidClaimResponse([null], servedNull, db.rpc);
    expect(resNull.status).toBe(200);
    const bodyNull = await resNull.json();
    expect(bodyNull.success).toBe(true);
    expect(bodyNull.duplicate).not.toBe(true);

    // Replaying exact token whose paid claim landed in DB returns duplicate: true
    const resDup = await runWithPaidClaimResponse([null], servedNull, db.rpc);
    expect(resDup.status).toBe(200);
    expect(await resDup.json()).toMatchObject({ success: true, duplicate: true, progressAlreadyRecorded: true });

    // Missing DB RPC fails closed 503 instead of falsely reporting duplicate
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const res503 = await runWithPaidClaimResponse([], served503, brokenRpc);
    expect(res503.status).toBe(503);
    expect((await res503.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");
  });

  it("13. Web pohHmacChecks non-pipeline Redis branches fall back to DB on transient errors or null while isRedisReady() stays true", async () => {
    const db = createReplayGuardDbSim();
    const secret = "test-web-earn-secret-key";
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EARN_TOKEN_SECRET", secret);
    vi.stubEnv("AUTH0_SECRET", "test-auth0-secret-32-chars-minimum-123456");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    delete process.env.VITEST;

    const adId = "ad-hmac-nopipe-1";
    const email = "nopipe@test.com";
    const servedAt = Date.now() - 30_000;
    const viewStartedAt = Date.now() - 25_000;
    const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
    const viewToken = signHmacSha384(`view:${adId}:${email}:${viewStartedAt}:${servedAt}`, secret);
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

    db.store.set(`used:feed_token:${tokenHash}`, { value: email, expiresAt: Date.now() + 60_000 });
    db.store.set(`used:mutual_token:${tokenHash}`, { value: email, expiresAt: Date.now() + 60_000 });

    const loadVerify = async (
      redisMock: { get: () => Promise<unknown>; exists: () => Promise<unknown> },
      rpcFn: typeof db.rpc,
    ) => {
      vi.resetModules();
      vi.doMock("@/lib/utils/cache", () => ({
        registerL1FeedEvictionHandler: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: rpcFn } }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      return (await import("../earn/pohHmacChecks")).verifyEarnHmacAndDwell;
    };

    const throwingRedis = {
      get: vi.fn(async () => null),
      exists: vi.fn(async () => {
        throw new Error("ETIMEDOUT transient read error");
      }),
    };
    const verifyThrow = await loadVerify(throwingRedis, db.rpc);
    const earnReplay = await verifyThrow(
      { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt, deferTokenBurn: true },
      null,
    );
    expect(earnReplay.earlyReturn?.errorResponse?.status).toBe(409);

    const mutReplay = await verifyThrow(
      { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: true },
      null,
    );
    expect(mutReplay.earlyReturn?.errorResponse?.status).toBe(409);

    // Non-numeric/null exists response also triggers DB fallback rather than treating as 0
    const nullRedis = {
      get: vi.fn(async () => null),
      exists: vi.fn(async () => null),
    };
    const verifyNull = await loadVerify(nullRedis, db.rpc);
    expect(
      (await verifyNull(
        { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt, deferTokenBurn: true },
        null,
      )).earlyReturn?.errorResponse?.status,
    ).toBe(409);
    expect(
      (await verifyNull(
        { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: true },
        null,
      )).earlyReturn?.errorResponse?.status,
    ).toBe(409);

    // When DB RPC is unavailable too, both earn and mutual fail closed 503
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const verifyDown = await loadVerify(throwingRedis, brokenRpc);
    expect(
      (await verifyDown(
        { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt, deferTokenBurn: true },
        null,
      )).earlyReturn?.errorResponse?.status,
    ).toBe(503);
    expect(
      (await verifyDown(
        { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: true },
        null,
      )).earlyReturn?.errorResponse?.status,
    ).toBe(503);
  });

  it("14. pruneExpiredReplayGuardKeysTask prunes replay_guard_keys in bounded batches and is wired into database-cleanup cron", async () => {
    const routeSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/cron/database-cleanup/route.ts"),
      "utf8",
    );
    expect(routeSrc).toContain("await pruneExpiredReplayGuardKeysTask();");

    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const loadTask = async (handler: (callIdx: number) => Promise<{ data: unknown; error: { message: string } | null }>) => {
      vi.resetModules();
      rpcCalls.length = 0;
      let idx = 0;
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
            rpcCalls.push({ fn, params });
            return await handler(idx++);
          }),
        },
      }));
      return (await import("../cron/databaseCleanupTasks")).pruneExpiredReplayGuardKeysTask;
    };

    // Stops immediately once deleted < 5000
    const prunePartial = await loadTask(async (i) => ({ data: i === 0 ? 5000 : 123, error: null }));
    await prunePartial();
    expect(rpcCalls).toEqual([
      { fn: "prune_expired_replay_guard_keys", params: { p_limit: 5000 } },
      { fn: "prune_expired_replay_guard_keys", params: { p_limit: 5000 } },
    ]);

    // Caps at CRON_DELETE_MAX_BATCHES (5) even when every batch is full
    const pruneCapped = await loadTask(async () => ({ data: 5000, error: null }));
    await pruneCapped();
    expect(rpcCalls).toHaveLength(5);

    // Gracefully skips on RPC error (e.g. migration not yet applied)
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pruneErr = await loadTask(async () => ({ data: null, error: { message: "PGRST202" } }));
    await pruneErr();
    expect(rpcCalls).toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("prune_expired_replay_guard_keys"), "PGRST202");
    warnSpy.mockRestore();

    // Stops cleanly on non-numeric / 0 / empty response
    const pruneNaN = await loadTask(async () => ({ data: "not-a-number", error: null }));
    await pruneNaN();
    expect(rpcCalls).toHaveLength(1);

    const pruneEmptyStr = await loadTask(async () => ({ data: "", error: null }));
    await pruneEmptyStr();
    expect(rpcCalls).toHaveLength(1);
  });

  it("15. Edge tokenAndArchive & engagementActions reject malformed [{}] and non-numeric EXISTS entries and fall back to DB", async () => {
    let pipeImpl: (cmds: Array<Array<string | number>>) => Promise<unknown> = async () => [{}];
    const pipe = vi.fn(async (cmds: Array<Array<string | number>>) => pipeImpl(cmds));
    const db = createReplayGuardDbSim();
    const sb = { rpc: db.rpc };
    const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline: pipe },
      },
    });

    const burnProg = mod.tryBurnEdgeFeedProgressWithStatus as (t: string, ttl?: number, s?: unknown) => Promise<string>;
    const acqMutual = mod.acquireEdgeMutualLockAndPace as (
      e: string, h: string, s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string; lockedInDb?: boolean }>;
    const acqEarn = mod.acquireEdgeEarnClaimLockAndPace as (
      e: string, h: string, tk?: string, tc?: string, tx?: string[], s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string; lockedInDb?: boolean }>;
    const checkReplay = mod.checkEdgeEarnTokenReplay as (
      e: string, t: string, tk?: string, tc?: string, tx?: string[], s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string; usedDb?: boolean }>;
    const burnEarn = mod.burnEdgeEarnTokensAndPace as (
      e: string, h: string, tk?: string, tc?: string, tx?: string[], s?: unknown,
    ) => Promise<{ ok: boolean; status?: number; code?: string }>;

    // [{}] (missing "result") on progress burn falls back to DB -> "ok" instead of "duplicate"
    pipeImpl = async () => [{}];
    expect(await burnProg("tok-empty-obj", 7500, sb)).toBe("ok");

    // { result: null } and { result: "" } on EXISTS checks trigger DB fallback and block replayed token
    db.store.set("used:mutual_token:mut-bad-exists", { value: "other", expiresAt: Date.now() + 60_000 });
    pipeImpl = async () => [{ result: null }];
    expect(await acqMutual("mx@test.com", "mut-bad-exists", sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });
    pipeImpl = async () => [{ result: "" }];
    expect(await acqMutual("mx@test.com", "mut-bad-exists", sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });

    // paceRes [{}] falls back to DB instead of returning 429 RATE_PACING
    pipeImpl = async (cmds) => (cmds[0]?.[0] === "EXISTS" ? [{ result: 0 }] : [{}]);
    expect(await acqMutual("mp@test.com", "mut-pace-obj", sb)).toMatchObject({
      ok: true,
      lockedInDb: true,
    });

    // checkEdgeEarnTokenReplay: { result: null } on EXISTS index 3 triggers DB fallback
    pipeImpl = async () => [
      { result: null }, { result: null }, { result: null },
      { result: null }, { result: 0 }, { result: 0 },
    ];
    expect(await checkReplay("cx@test.com", "tok-check-null-exists", "", "", [], sb)).toMatchObject({
      ok: true,
      usedDb: true,
    });

    // acquireEdgeEarnClaimLockAndPace & burnEdgeEarnTokensAndPace: { result: null } on EXISTS falls back to DB
    db.store.set("used:feed_token:earn-bad-exists", { value: "other", expiresAt: Date.now() + 60_000 });
    pipeImpl = async (cmds) =>
      cmds[0]?.[0] === "EXISTS" ? [{ result: null }, { result: 0 }] : cmds.map(() => ({ result: "OK" }));
    expect(await acqEarn("ex@test.com", "earn-bad-exists", "", "", [], sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });
    expect(await burnEarn("bx@test.com", "earn-bad-exists", "", "", [], sb)).toMatchObject({
      ok: false,
      status: 409,
      code: "TOKEN_REPLAYED",
    });

    // handleSeenAction paidClaimRes [{}] falls back to DB instead of returning duplicate
    const secret = "test-earn-secret-key";
    const adId = "ad-seen-paid-emptyobj";
    const email = "viewer-emptyobj@test.com";
    const servedAt = String(Date.now() - 5_000);
    const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
    const engPipe = vi.fn(async (cmds: Array<Array<string | number>>) => {
      if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("user:cooldown:")) {
        return [
          { result: null }, { result: "OK" }, { result: "OK" }, { result: null },
          { result: 1 }, { result: 1 }, { result: 0 }, { result: 0 },
        ];
      }
      if (cmds[0]?.[0] === "SET" && String(cmds[0]?.[1]).startsWith("used:feed_progress_paid:")) {
        return [{}];
      }
      return cmds.map(() => ({ result: 1 }));
    });
    const tokMod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { jsonResponse: makeJson },
        "../_shared/rateLimit.ts": { upstashPipeline: engPipe },
      },
    });
    const engMod = loadEdgeModule("supabase/functions/earn-payout/engagementActions.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", effectiveClicks: 10 }) },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set<string>(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/highlightImpressionToken.ts": {
          HIGHLIGHT_IMP_DEDUP_SECONDS_EDGE: 15,
          HIGHLIGHT_DAILY_IMP_CAP_EDGE: 3,
          HIGHLIGHT_LIFETIME_IMP_CAP_EDGE: 10,
          HIGHLIGHT_META_CACHE_TTL_SEC_EDGE: 300,
          HIGHLIGHT_META_NEG_TTL_SEC_EDGE: 60,
          verifyHighlightImpressionTokenEdge: vi.fn(async () => ({ valid: true, expSec: Math.floor(Date.now() / 1000) + 3600 })),
        },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({ monetizationNotified: false, atwNotified: false })) },
        "../_shared/rateLimit.ts": { upstashPipeline: engPipe, isUpstashQuotaCircuitOpen: () => true },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1 }) },
        "./tokenAndArchive.ts": tokMod,
        "./claimGuards.ts": {
          reserveEdgeAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, skipAdCounter: false })),
          releaseEdgeAdBudgetSlot: vi.fn(async () => {}),
        },
      },
    });
    const seenSb = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn.startsWith("replay_guard_")) return db.rpc(fn, args);
        if (fn === "consume_ad_8h_window_quota") return { data: { allowed: true, count: 1, reset_in_seconds: 28800 }, error: null };
        if (fn === "record_ad_seen") return { data: { success: true, impression_count: 2 }, error: null };
        if (fn === "increment_user_monetization_clicks_atomic") return { data: { clicks: 11, monetized: false }, error: null };
        return { data: null, error: null };
      }),
      from: (table: string) =>
        table === "addsactive"
          ? makeChain({
              data: { id: adId, user_email: "owner@test.com", is_paused: false, completed_at: null, is_admin_post: false, cost_per_impression: 15, impressions: 100, impression_count: 1, user_frequency_cap: 1, campaign_days: 7 },
              error: null,
            })
          : table === "users"
            ? makeChain({ data: { id: "u-1", monetization_clicks: 10, monetized: false, atw_tier: "ATW1" }, error: null })
            : makeChain({ data: null, error: null }),
    };
    const seenRes = await (engMod.handleSeenAction as (sb: unknown, a: string, e: string, r: string, b: Record<string, unknown>) => Promise<Response>)(
      seenSb, adId, email, email, { token, servedAt },
    );
    expect(seenRes.status).toBe(200);
    expect((await seenRes.json()).duplicate).not.toBe(true);
  });

  it("16. Edge manageBoostAndList treats [null], [{}], and non-array lock responses as invalid and falls back to DB", async () => {
    const db = createReplayGuardDbSim();
    const adId = "ad-boost-malformed";
    const email = "adv@test.com";

    const runBoost = async (pipeFn: (cmds: Array<Array<string | number>>) => Promise<unknown>, rpcOverride?: typeof db.rpc) => {
      const mod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
        moduleExports: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: async () => "t" },
          "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => ({ restricted: false }) },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: vi.fn(async () => ({ success: true, newBalance: 5000 })),
            refundWalletAtomic: vi.fn(async () => ({ success: true })),
          },
          "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: async () => {},
            invalidateAdBudgetCacheEdge: async () => {},
            invalidateHighlightsPoolCacheEdge: async () => {},
            invalidateUserCampaignsCacheEdge: async () => {},
            syncBiddedAdActivationEdge: async () => {},
          },
          "../_shared/rateLimit.ts": { upstashPipeline: pipeFn },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }),
            checkEdgeRedisSecurityHold: async () => ({ active: false }),
          },
          "../_shared/urlValidation.ts": { validateSafeUrl: () => ({ valid: true, sanitized: "https://paayh.com" }) },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
          "./analytics.ts": { buildEdgeCampaignAnalyticsPayload: () => ({}), computeAdSpendMetricsEdge: () => ({}) },
          "./engagementPollVote.ts": { normalizePollCountsEdge: () => [], normalizePollOptionsEdge: () => [] },
          "./manageBoostPlan.ts": {
            buildBoostPlan: async () => ({
              ok: true,
              totalCost: 1500,
              effectiveCostPerUnit: 15,
              addImpNum: 100,
              addDays: 0,
              updateFields: { impressions: 200, cost_per_impression: 15, is_bidded: false },
            }),
          },
        },
      });
      const sb = {
        rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
          if (fn.startsWith("replay_guard_")) return (rpcOverride || db.rpc)(fn, args);
          if (fn === "apply_ad_boost_atomic") return { data: { success: true, cost_per_impression: 15, is_bidded: false }, error: null };
          if (fn === "write_double_entry_ledger_pair") return { data: { success: true }, error: null };
          return { data: null, error: null };
        }),
        from: (table: string) =>
          table === "addsactive"
            ? makeChain({ data: { id: adId, user_email: email, is_paused: false, impressions: 100, impression_count: 10, cost_per_impression: 15 }, error: null })
            : table === "users"
              ? makeChain({ data: { id: "u-adv", wallet_pin_hash: "h" }, error: null })
              : makeChain({ data: table === "ad_reports" ? [] : null, error: null }),
      };
      return await (mod.handleBoostCampaignOrHighlight as (sb: unknown, e: string, a: string, b: Record<string, unknown>) => Promise<Response>)(
        sb, email, "boost_ad", { adId, additionalImpressions: 100, paymentMethod: "wallet", pin: "1234" },
      );
    };

    // [null], [{}], and non-array object on lock:boost fall back to DB -> 200 (never bogus 409)
    for (const badPayload of [[null], [{}], { unexpected: true }] as unknown[]) {
      const res = await runBoost(async () => badPayload);
      expect(res.status).toBe(200);
      expect(db.store.has(`lock:boost:${adId}`)).toBe(false);
      expect(db.store.has(`lock:wallet:${email}`)).toBe(false);
    }

    // Malformed [null] on lock:wallet also falls back to DB -> 200
    const resWallet = await runBoost(async (cmds) => {
      if (cmds[0]?.[0] === "SET" && cmds[0]?.[1] === `lock:boost:${adId}`) return [{ result: "OK" }];
      if (cmds[0]?.[0] === "SET" && cmds[0]?.[1] === `lock:wallet:${email}`) return [null];
      return [{ result: 1 }];
    });
    expect(resWallet.status).toBe(200);
    expect(db.store.has(`lock:wallet:${email}`)).toBe(false);

    // Missing DB RPC fails closed 503 on [null]
    const missingRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    expect((await runBoost(async () => [null], missingRpc)).status).toBe(503);
  });

  it("17. Real lib/redis.ts runWithRedisErrorsThrown surfaces transient timeout errors while status stays 'ready', and pohHmacChecks pipeline rejects null/empty EXISTS", async () => {
    vi.resetModules();
    vi.doUnmock("@/lib/redis");
    const fakeRawClient: Record<string, unknown> = {
      status: "ready",
      on: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      connect: vi.fn(async () => {}),
      exists: vi.fn(async () => {
        throw new Error("Command timed out");
      }),
      set: vi.fn(async () => {
        throw new Error("Command timed out");
      }),
      pipeline: vi.fn(() => ({
        exists: function () { return this; },
        exec: async () => {
          throw new Error("Command timed out");
        },
      })),
    };
    vi.doMock("ioredis", () => ({
      default: function MockRedis() {
        return fakeRawClient;
      },
    }));

    const redisMod = await import("../redis");
    // Outside runWithRedisErrorsThrown, existing fail-safe fallback contract is preserved
    expect(await redisMod.default.exists("k")).toBe(0);
    expect(await redisMod.default.set("lock:x", "1", "EX", 10, "NX")).toBeNull();
    expect(await redisMod.default.pipeline().exists("k").exec()).toEqual([]);

    // Inside runWithRedisErrorsThrown, timeouts throw instead of masking as 0 / null / []
    await expect(redisMod.runWithRedisErrorsThrown(() => redisMod.default.exists("k"))).rejects.toThrow("Command timed out");
    await expect(
      redisMod.runWithRedisErrorsThrown(() => redisMod.default.set("lock:x", "1", "EX", 10, "NX")),
    ).rejects.toThrow("Command timed out");
    await expect(
      redisMod.runWithRedisErrorsThrown(() => redisMod.default.pipeline().exists("k").exec()),
    ).rejects.toThrow("Command timed out");

    // pohHmacChecks pipeline rejects [null, null] / [null, ""] on EXISTS and falls back to DB
    const db = createReplayGuardDbSim();
    const secret = "test-web-earn-secret-key";
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EARN_TOKEN_SECRET", secret);
    vi.stubEnv("AUTH0_SECRET", "test-auth0-secret-32-chars-minimum-123456");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    delete process.env.VITEST;

    const adId = "ad-hmac-pipe-null";
    const email = "pipenull@test.com";
    const servedAt = Date.now() - 30_000;
    const viewStartedAt = Date.now() - 25_000;
    const token = signHmacSha384(`${adId}:${email}:${servedAt}`, secret);
    const viewToken = signHmacSha384(`view:${adId}:${email}:${viewStartedAt}:${servedAt}`, secret);
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    db.store.set(`used:feed_token:${tokenHash}`, { value: email, expiresAt: Date.now() + 60_000 });
    db.store.set(`used:mutual_token:${tokenHash}`, { value: email, expiresAt: Date.now() + 60_000 });

    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: () => {
          const p: Record<string, unknown> = {};
          p.get = () => p;
          p.exists = () => p;
          p.exec = async () => [
            [null, null], [null, null], [null, ""], [null, 0], [null, 0], [null, 0], [null, 0],
          ];
          return p;
        },
      },
      isRedisReady: () => true,
      runWithRedisErrorsThrown: <T>(fn: () => Promise<T>) => fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: db.rpc } }));
    vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
    const { verifyEarnHmacAndDwell } = await import("../earn/pohHmacChecks");
    expect(
      (await verifyEarnHmacAndDwell(
        { adId, type: "earn", emailKey: email, rawEmail: email, token, servedAt, viewToken, viewStartedAt, deferTokenBurn: true },
        null,
      )).earlyReturn?.errorResponse?.status,
    ).toBe(409);
    expect(
      (await verifyEarnHmacAndDwell(
        { adId, type: "mutual", emailKey: email, rawEmail: email, token, servedAt, deferTokenBurn: true },
        null,
      )).earlyReturn?.errorResponse?.status,
    ).toBe(409);
  });

  it("18. database-cleanup cron falls back to PostgreSQL distributed lock during sustained Redis outage and still prunes replay_guard_keys", async () => {
    const db = createReplayGuardDbSim();
    const pruneSpy = vi.fn(async () => {});
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CRON_SECRET", "test-cron-secret");
    delete process.env.VITEST;

    const loadRoute = async (opts: {
      redisReady: boolean;
      redisSet?: () => Promise<unknown>;
      rpcFn?: typeof db.rpc;
    }) => {
      vi.resetModules();
      vi.doMock("@/lib/utils/cache", () => ({
        registerL1FeedEvictionHandler: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: opts.redisSet || vi.fn(async () => "OK"),
          get: vi.fn(async () => null),
          del: vi.fn(async () => 1),
          eval: vi.fn(async () => 1),
        },
        isRedisReady: () => opts.redisReady,
        runWithRedisErrorsThrown: <T>(fn: () => Promise<T>) => fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: opts.rpcFn || db.rpc,
          from: () => makeChain({ count: 0, data: [], error: null }),
        },
      }));
      vi.doMock("@/lib/services/recoveryService", () => ({
        archiveRowsToRecoveryTrash: vi.fn(async () => "b-1"),
        purgeExpiredRecoveryTrash: vi.fn(async () => ({ purgedCount: 0, partitionsDropped: 0, hasMore: false })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        processPendingClickHouseErasures: vi.fn(async () => {}),
        isClickHouseCircuitOpen: () => true,
      }));
      vi.doMock("@/lib/cron/databaseCleanupTasks", () => ({
        advanceHighlightBroadeningStagesTask: vi.fn(async () => {}),
        archiveExpiredPlatformAdsTask: vi.fn(async () => {}),
        classifyAndPurgeExpiredCompletedAdsTask: vi.fn(async () => {}),
        deleteTableRowsInBoundedBatches: vi.fn(async () => 0),
        flushRealtimeBuffersAndShards: vi.fn(async () => {}),
        forfeitDormantAccountsTask: vi.fn(async () => {}),
        inspectAutoPartitionThresholdTask: vi.fn(async () => {}),
        logDbGrowthSnapshotTask: vi.fn(async () => {}),
        pruneEphemeralOperationalTablesTask: vi.fn(async () => {}),
        pruneExpiredReplayGuardKeysTask: pruneSpy,
        pruneExpiredSessionDataTask: vi.fn(async () => {}),
        pruneOldTrafficFallbackShardsTask: vi.fn(async () => {}),
        pruneTransferIdempotencyKeysTask: vi.fn(async () => {}),
        purgeExpiredApprovedCampaignsTask: vi.fn(async () => {}),
        purgeExpiredHighlightsTask: vi.fn(async () => {}),
        purgeExpiredNotificationsAndReadsTask: vi.fn(async () => {}),
        purgeResolvedHelpTicketsTask: vi.fn(async () => {}),
        resetInactiveMonetizedUsersTask: vi.fn(async () => {}),
        runRolloverSweepTask: vi.fn(async () => {}),
      }));
      return (await import("../../app/api/cron/database-cleanup/route")).POST;
    };

    const makeReq = () =>
      new NextRequest("http://localhost/api/cron/database-cleanup", {
        method: "POST",
        headers: { authorization: "Bearer test-cron-secret" },
      });

    // Redis offline -> acquires DB lock, executes pruneExpiredReplayGuardKeysTask, releases DB lock
    const postOffline = await loadRoute({ redisReady: false });
    const resOffline = await postOffline(makeReq());
    expect(resOffline.status).toBe(200);
    expect(pruneSpy).toHaveBeenCalledTimes(1);
    expect(db.store.has("lock:flush:database-cleanup")).toBe(false);

    // Redis ready but set() throws timeout -> still falls back to DB lock and prunes
    const postTimeout = await loadRoute({
      redisReady: true,
      redisSet: vi.fn(async () => {
        throw new Error("Command timed out");
      }),
    });
    const resTimeout = await postTimeout(makeReq());
    expect(resTimeout.status).toBe(200);
    expect(pruneSpy).toHaveBeenCalledTimes(2);
    expect(db.store.has("lock:flush:database-cleanup")).toBe(false);

    // Active DB lock held by another worker -> skips cleanly
    db.store.set("lock:flush:database-cleanup", { value: "other-worker", expiresAt: Date.now() + 60_000 });
    const resSkipped = await postOffline(makeReq());
    expect(resSkipped.status).toBe(200);
    expect(await resSkipped.json()).toMatchObject({ success: true, skipped: true, reason: "lock_held" });
    expect(pruneSpy).toHaveBeenCalledTimes(2);
    db.store.delete("lock:flush:database-cleanup");

    // Both Redis and DB RPC unavailable -> fails closed 503
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const postDown = await loadRoute({ redisReady: false, rpcFn: brokenRpc });
    expect((await postDown(makeReq())).status).toBe(503);
  });

  it("19. Edge manageBoostAndList enforces PostgreSQL locking in production even when UPSTASH env vars are missing, while keeping non-prod test mode optional", async () => {
    const db = createReplayGuardDbSim();
    const adId = "ad-boost-no-redis-env";
    const email = "adv@test.com";

    const runNoRedisBoost = async (
      envOverrides: Record<string, string | undefined>,
      rpcOverride?: typeof db.rpc,
    ) => {
      const mod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
        env: {
          UPSTASH_REDIS_REST_URL: undefined,
          UPSTASH_REDIS_REST_TOKEN: undefined,
          ...envOverrides,
        },
        moduleExports: {
          "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
          "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: async () => "t" },
          "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => ({ restricted: false }) },
          "../_shared/paymentActivation.ts": {
            deductWalletAtomic: vi.fn(async () => ({ success: true, newBalance: 5000 })),
            refundWalletAtomic: vi.fn(async () => ({ success: true })),
          },
          "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
          "../_shared/categoryPool.ts": {
            evictAdFromRedisCategoryPoolsEdge: async () => {},
            invalidateAdBudgetCacheEdge: async () => {},
            invalidateHighlightsPoolCacheEdge: async () => {},
            invalidateUserCampaignsCacheEdge: async () => {},
            syncBiddedAdActivationEdge: async () => {},
          },
          "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
          "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
          "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
          "../_shared/securityControls.ts": {
            checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }),
            checkEdgeRedisSecurityHold: async () => ({ active: false }),
          },
          "../_shared/urlValidation.ts": { validateSafeUrl: () => ({ valid: true, sanitized: "https://paayh.com" }) },
          "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
          "./analytics.ts": { buildEdgeCampaignAnalyticsPayload: () => ({}), computeAdSpendMetricsEdge: () => ({}) },
          "./engagementPollVote.ts": { normalizePollCountsEdge: () => [], normalizePollOptionsEdge: () => [] },
          "./manageBoostPlan.ts": {
            buildBoostPlan: async () => ({
              ok: true,
              totalCost: 1500,
              effectiveCostPerUnit: 15,
              addImpNum: 100,
              addDays: 0,
              updateFields: { impressions: 200, cost_per_impression: 15, is_bidded: false },
            }),
          },
        },
      });
      const sb = {
        rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
          if (fn.startsWith("replay_guard_")) return (rpcOverride || db.rpc)(fn, args);
          if (fn === "apply_ad_boost_atomic") return { data: { success: true, cost_per_impression: 15, is_bidded: false }, error: null };
          if (fn === "write_double_entry_ledger_pair") return { data: { success: true }, error: null };
          return { data: null, error: null };
        }),
        from: (table: string) =>
          table === "addsactive"
            ? makeChain({ data: { id: adId, user_email: email, is_paused: false, impressions: 100, impression_count: 10, cost_per_impression: 15 }, error: null })
            : table === "users"
              ? makeChain({ data: { id: "u-adv", wallet_pin_hash: "h" }, error: null })
              : makeChain({ data: table === "ad_reports" ? [] : null, error: null }),
      };
      return await (mod.handleBoostCampaignOrHighlight as (sb: unknown, e: string, a: string, b: Record<string, unknown>) => Promise<Response>)(
        sb, email, "boost_ad", { adId, additionalImpressions: 100, paymentMethod: "wallet", pin: "1234" },
      );
    };

    // Production (.supabase.co URL, no UPSTASH env vars) MUST use DB locks -> 200 and releases both
    db.rpcCalls.length = 0;
    const prodOk = await runNoRedisBoost({ SUPABASE_URL: "https://prod.supabase.co" });
    expect(prodOk.status).toBe(200);
    expect(db.rpcCalls.some((c) => c.fn === "replay_guard_acquire_atomic")).toBe(true);
    expect(db.rpcCalls.some((c) => c.fn === "replay_guard_release_atomic")).toBe(true);
    expect(db.store.has(`lock:boost:${adId}`)).toBe(false);
    expect(db.store.has(`lock:wallet:${email}`)).toBe(false);

    // Production with active lock:wallet in DB -> 409 and releases lock:boost
    db.store.set(`lock:wallet:${email}`, { value: "other-owner", expiresAt: Date.now() + 60_000 });
    const prodWalletConflict = await runNoRedisBoost({ SUPABASE_URL: "https://prod.supabase.co" });
    expect(prodWalletConflict.status).toBe(409);
    expect(db.store.has(`lock:boost:${adId}`)).toBe(false);
    db.store.delete(`lock:wallet:${email}`);

    // Production with DENO_DEPLOYMENT_ID even on non-.supabase.co URL -> missing DB RPC fails closed 503
    const missingRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const prodNoRpc = await runNoRedisBoost(
      { SUPABASE_URL: "http://127.0.0.1:54321", DENO_DEPLOYMENT_ID: "dep-123" },
      missingRpc,
    );
    expect(prodNoRpc.status).toBe(503);

    // Explicit test env without Redis config keeps lock-optional dev/test behavior even if DB RPC is missing
    missingRpc.mockClear();
    db.rpcCalls.length = 0;
    const testOk = await runNoRedisBoost(
      { SUPABASE_URL: "https://prod.supabase.co", DENO_ENV: "test" },
      missingRpc,
    );
    expect(testOk.status).toBe(200);
    expect(missingRpc).not.toHaveBeenCalled();

    // Non-boolean optional strings rejected cleanly as invalid_input (no throw)
    for (const badOpt of ["true", "false", "maybe", 1, []]) {
      const res = await db.rpc("replay_guard_acquire_atomic", {
        p_check_absent: [],
        p_set_nx: [{ key: "k-opt", value: "v", ttl_seconds: 10, optional: badOpt }],
        p_set_ex: [],
      });
      expect(res).toEqual({
        data: { ok: false, reason: "invalid_input", error: "Invalid set_nx optional flag" },
        error: null,
      });
    }
  });

  it("20. Review fixes: replayGuardDb rejects invalid entries, pohHmacChecks rejects truncated <7 pipelines, boost rejects bad adId, and Web/Edge PIN mutexes fall back to DB during Redis outage", async () => {
    const db = createReplayGuardDbSim();

    // 20a. Both Web & Edge replayGuardDb fail closed on blank key, empty value, or oversized entries (never silently drop!)
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: db.rpc } }));
    const webRg = await import("../security/replayGuardDb");
    const edgeRg = loadEdgeModule("supabase/functions/_shared/replayGuardDb.ts");
    const edgeAcquire = edgeRg.dbAcquireReplayGuard as (
      sb: unknown,
      params: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;

    const invalidCases = [
      { setNx: [{ key: "   ", value: "owner", ttlSeconds: 60 }] },
      { setNx: [{ key: "lock:boost:1", value: "", ttlSeconds: 60 }] },
      { setNx: [{ key: "lock:boost:1", value: "ok", ttlSeconds: 60 }, { key: "lock:wallet:1", value: "", ttlSeconds: 60 }] },
      { setNx: [{ key: "k".repeat(513), value: "ok", ttlSeconds: 60 }] },
      { setNx: [{ key: "lock:boost:1", value: "v".repeat(513), ttlSeconds: 60 }] },
      { setNx: [{ key: "lock:boost:1", value: "ok", ttlSeconds: 60, optional: true, ifNewKey: "x".repeat(513) }] },
      { setEx: [{ key: "used:x", value: "", ttlSeconds: 60 }] },
      { setEx: [{ key: "   ", value: "1", ttlSeconds: 60 }] },
    ];
    for (const badParams of invalidCases) {
      expect(await webRg.dbAcquireReplayGuard(badParams as Parameters<typeof webRg.dbAcquireReplayGuard>[0])).toEqual({
        ok: false,
        unavailable: true,
      });
      expect(await edgeAcquire({ rpc: db.rpc }, badParams)).toEqual({
        ok: false,
        unavailable: true,
      });
    }
    expect(db.rpc).not.toHaveBeenCalled();

    // 20b. pohHmacChecks rejects truncated length-6 pipeline result (missing used:feed_progress_paid) and falls back to DB
    const secret = "test-web-earn-secret-key";
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EARN_TOKEN_SECRET", secret);
    vi.stubEnv("AUTH0_SECRET", "test-auth0-secret-32-chars-minimum-123456");
    vi.stubEnv("PII_ENCRYPTION_KEY", "review-fix-master-secret-key-0123456789abcdef");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    delete process.env.VITEST;

    const truncAdId = "ad-trunc-6";
    const truncEmail = "trunc6@test.com";
    const servedAt = Date.now() - 30_000;
    const viewStartedAt = Date.now() - 25_000;
    const token = signHmacSha384(`${truncAdId}:${truncEmail}:${servedAt}`, secret);
    const viewToken = signHmacSha384(`view:${truncAdId}:${truncEmail}:${viewStartedAt}:${servedAt}`, secret);
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    db.store.set(`used:feed_progress:${tokenHash}`, { value: "m", expiresAt: Date.now() + 60_000 });
    db.store.set(`used:feed_progress_mutual:${tokenHash}`, { value: "m", expiresAt: Date.now() + 60_000 });
    db.store.set(`used:feed_progress_paid:${tokenHash}`, { value: "p", expiresAt: Date.now() + 60_000 });

    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({
      default: {
        pipeline: () => {
          const p: Record<string, unknown> = {};
          p.get = () => p;
          p.exists = () => p;
          // Truncated to 6 entries (missing index 6: used:feed_progress_paid)
          p.exec = async () => [
            [null, null], [null, 0], [null, 0], [null, 1], [null, 0], [null, 1],
          ];
          return p;
        },
      },
      isRedisReady: () => true,
      runWithRedisErrorsThrown: <T>(fn: () => Promise<T>) => fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: db.rpc } }));
    vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
    const { verifyEarnHmacAndDwell } = await import("../earn/pohHmacChecks");
    const truncOut = await verifyEarnHmacAndDwell(
      { adId: truncAdId, type: "earn", emailKey: truncEmail, rawEmail: truncEmail, token, servedAt, viewToken, viewStartedAt, deferTokenBurn: true },
      null,
    );
    expect(truncOut.progressAlreadyCounted).toBe(true);
    expect(truncOut.mutualOnlyProgress).toBe(false);

    // 20c. Real Web POST /api/campaigns/boost with REAL verifyTransactionPin succeeds via DB fallback when Redis is down
    // and releases lock:boost, lock:pin_verify, and lock:wallet afterward!
    const { hashWalletPinAsync } = await import("../security/piiCrypto");
    const boostEmail = "realpin@paayh.com";
    const boostAdId = "ad-realpin-1";
    const realPinHash = await hashWalletPinAsync("4829", boostEmail);
    const boostDb = createReplayGuardDbSim();
    const boostRpc = vi.fn(async (fn: string, args: Record<string, unknown>) => {
      if (fn.startsWith("replay_guard_")) return boostDb.rpc(fn, args);
      if (fn === "check_wallet_pin_lockout") {
        return { data: { is_locked: false, failed_attempts: 0 }, error: null };
      }
      return { data: null, error: null };
    });

    vi.resetModules();
    vi.doUnmock("@/lib/security/walletPinHelper");
    vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn(async () => boostEmail) }));
    vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn(), get: vi.fn(), del: vi.fn(), eval: vi.fn(), incr: vi.fn(async () => 1) },
      isRedisReady: () => false,
      runWithRedisErrorsThrown: <T>(fn: () => Promise<T>) => fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: boostRpc,
        from: () => makeChain({ data: null, error: null }),
      },
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      spendWalletBalanceAtomic: vi.fn(async () => ({ success: true, newBalance: 3500 })),
      refundWalletDeductionAtomic: vi.fn(async () => ({ success: true })),
    }));
    vi.doMock("@/lib/ads/boostHelpers", () => ({
      applyCampaignBoostDatabaseUpdates: vi.fn(async () => {}),
      checkAccountSecurityHold: vi.fn(async () => ({ active: false })),
      computeBoostPricingAndPayload: vi.fn(async () => ({
        adFloorRate: 15,
        highlightFloorNgn: 1000,
        currentCost: 15,
        effectiveCost: 15,
        customPriorityBidNgn: 0,
        totalCost: 1500,
        updatePayload: { impressions: 200 },
      })),
      resolveBoostTargetAndContext: vi.fn(async () => ({
        ad: { id: boostAdId, user_email: boostEmail, is_paused: false, approved_at: "2026-01-01T00:00:00Z", impressions: 100, impression_count: 10, cost_per_impression: 15 },
        sourceTable: "addsactive",
        isHighlight: false,
        userRow: { id: "u-rp", country: "Nigeria", wallet_pin_hash: realPinHash, wallet_pin_failed_attempts: 0, wallet_pin_locked_until: null },
        userHasLockCols: true,
        userHasHoldCol: true,
        userFetchError: null,
        hasActiveReports: false,
      })),
    }));
    vi.doMock("@/lib/ads/capacityEstimator", () => ({
      assessAdDeliveryCapacity: vi.fn(async () => ({ telemetryAvailable: false, allowed: true })),
      isConcreteTargetingValue: () => false,
      toPublicAdCapacityResponse: () => ({}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: vi.fn(async () => "u-rp") }));
    vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchNotificationWebhook: vi.fn(async () => {}) }));

    const { POST: boostPost } = await import("../../app/api/campaigns/boost/route");
    const realPinBoostRes = await boostPost(
      new NextRequest("http://localhost:3000/api/campaigns/boost", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          adId: boostAdId,
          additionalImpressions: 100,
          paymentMethod: "wallet",
          pin: "4829",
        }),
      }),
    );
    expect(realPinBoostRes.status).toBe(200);
    expect(boostDb.store.has(`lock:boost:${boostAdId}`)).toBe(false);
    expect(boostDb.store.has(`lock:pin_verify:${boostEmail}`)).toBe(false);
    expect(boostDb.store.has(`lock:wallet:${boostEmail}`)).toBe(false);
    const acquiredKeys = boostDb.rpcCalls
      .filter((c) => c.fn === "replay_guard_acquire_atomic")
      .flatMap((c) => ((c.args.p_set_nx as Array<{ key: string }>) || []).map((e) => e.key));
    expect(acquiredKeys).toContain(`lock:boost:${boostAdId}`);
    expect(acquiredKeys).toContain(`lock:pin_verify:${boostEmail}`);
    expect(acquiredKeys).toContain(`lock:wallet:${boostEmail}`);

    // Whitespace-only and oversized (>256) adIds rejected with 400
    for (const badAdId of ["   ", "a".repeat(257)]) {
      const badRes = await boostPost(
        new NextRequest("http://localhost:3000/api/campaigns/boost", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ adId: badAdId, paymentMethod: "wallet", pin: "4829" }),
        }),
      );
      expect(badRes.status).toBe(400);
    }

    // 20d. Real Web acquirePinVerificationMutex falls back to DB when Redis is ready but throws timeout
    vi.resetModules();
    const timeoutDb = createReplayGuardDbSim();
    vi.doMock("@/lib/redis", () => ({
      default: {
        set: vi.fn(async () => {
          throw new Error("Command timed out");
        }),
        eval: vi.fn(),
        del: vi.fn(),
      },
      isRedisReady: () => true,
      runWithRedisErrorsThrown: <T>(fn: () => Promise<T>) => fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: timeoutDb.rpc } }));
    const { acquirePinVerificationMutex } = await import("../security/walletPinHelper");
    const m1 = await acquirePinVerificationMutex("timeout-pin@paayh.com");
    expect(m1.acquired).toBe(true);
    expect(timeoutDb.store.has("lock:pin_verify:timeout-pin@paayh.com")).toBe(true);
    await m1.release();
    expect(timeoutDb.store.has("lock:pin_verify:timeout-pin@paayh.com")).toBe(false);

    // 20e. Real Edge verifyTransactionPinEdge falls back to DB for lock:pin_verify when Upstash is unset
    const origDeno = (globalThis as { Deno?: unknown }).Deno;
    try {
      (globalThis as { Deno?: unknown }).Deno = {
        env: {
          get: (k: string) =>
            k === "PII_ENCRYPTION_KEY" ? "review-fix-master-secret-key-0123456789abcdef" : "",
        },
      };
      const edgePinDb = createReplayGuardDbSim();
      const edgePinSb = {
        rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
          if (fn.startsWith("replay_guard_")) return edgePinDb.rpc(fn, args);
          if (fn === "check_wallet_pin_lockout") {
            return { data: { is_locked: false, failed_attempts: 0 }, error: null };
          }
          return { data: null, error: null };
        }),
        from: vi.fn(() =>
          makeChain({
            data: {
              wallet_pin_hash: realPinHash,
              passphrase: null,
              wallet_pin_failed_attempts: 0,
              wallet_pin_locked_until: null,
            },
            error: null,
          }),
        ),
      };
      const edgeSharedPath = "../../supabase/functions/_shared/walletPin.ts";
      const edgePinMod = await import(/* @vite-ignore */ edgeSharedPath);
      const okEdgePin = await edgePinMod.verifyTransactionPinEdge(edgePinSb, boostEmail, "4829");
      expect(okEdgePin.valid).toBe(true);
      expect(edgePinDb.store.has(`lock:pin_verify:${boostEmail}`)).toBe(false);

      // Held lock in DB -> 429 PIN_CHECK_IN_PROGRESS
      edgePinDb.store.set(`lock:pin_verify:${boostEmail}`, { value: "other", expiresAt: Date.now() + 10_000 });
      const busyEdgePin = await edgePinMod.verifyTransactionPinEdge(edgePinSb, boostEmail, "4829");
      expect(busyEdgePin.valid).toBe(false);
      expect(busyEdgePin.statusCode).toBe(429);
      expect(busyEdgePin.code).toBe("PIN_CHECK_IN_PROGRESS");
      edgePinDb.store.delete(`lock:pin_verify:${boostEmail}`);

      // Missing DB RPC -> 503 PIN_SERVICE_UNAVAILABLE (fail-closed)
      const noRpcEdgeSb = {
        ...edgePinSb,
        rpc: vi.fn(async (fn: string) =>
          fn === "check_wallet_pin_lockout"
            ? { data: { is_locked: false, failed_attempts: 0 }, error: null }
            : { data: null, error: { code: "PGRST202", message: "missing" } },
        ),
      };
      const downEdgePin = await edgePinMod.verifyTransactionPinEdge(noRpcEdgeSb, boostEmail, "4829");
      expect(downEdgePin.valid).toBe(false);
      expect(downEdgePin.statusCode).toBe(503);
      expect(downEdgePin.code).toBe("PIN_SERVICE_UNAVAILABLE");
    } finally {
      if (origDeno === undefined) delete (globalThis as { Deno?: unknown }).Deno;
      else (globalThis as { Deno?: unknown }).Deno = origDeno;
    }

    // 20f. Edge manageBoostAndList rejects oversized adId (>256) with 400
    const edgeBoostMod = loadEdgeModule("supabase/functions/campaigns-action/manageBoostAndList.ts", {
      moduleExports: {
        "../_shared/cors.ts": { errorResponse: makeError, isAdminEmail: () => false, jsonResponse: makeJson },
        "../_shared/bookmarkSendToken.ts": { signBookmarkSendTokenEdge: async () => "t" },
        "../_shared/bookmarkRestrictionGuard.ts": { getBookmarkRestrictionStatusEdge: async () => ({ restricted: false }) },
        "../_shared/paymentActivation.ts": { deductWalletAtomic: vi.fn(), refundWalletAtomic: vi.fn() },
        "../_shared/payoutProvider.ts": { initializePayment: vi.fn() },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: async () => {},
          invalidateAdBudgetCacheEdge: async () => {},
          invalidateHighlightsPoolCacheEdge: async () => {},
          invalidateUserCampaignsCacheEdge: async () => {},
          syncBiddedAdActivationEdge: async () => {},
        },
        "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
        "../_shared/securityControls.ts": {
          checkEdgeFinancialSecurityGuards: async () => ({ allowed: true }),
          checkEdgeRedisSecurityHold: async () => ({ active: false }),
        },
        "../_shared/urlValidation.ts": { validateSafeUrl: () => ({ valid: true, sanitized: "https://paayh.com" }) },
        "../_shared/walletPin.ts": { verifyTransactionPinEdge: async () => ({ valid: true }) },
        "./analytics.ts": { buildEdgeCampaignAnalyticsPayload: () => ({}), computeAdSpendMetricsEdge: () => ({}) },
        "./engagementPollVote.ts": { normalizePollCountsEdge: () => [], normalizePollOptionsEdge: () => [] },
        "./manageBoostPlan.ts": { buildBoostPlan: vi.fn() },
      },
    });
    const oversizedEdgeRes = await (edgeBoostMod.handleBoostCampaignOrHighlight as (
      sb: unknown, e: string, a: string, b: Record<string, unknown>,
    ) => Promise<Response>)({}, boostEmail, "boost_ad", { adId: "b".repeat(257) });
    expect(oversizedEdgeRes.status).toBe(400);
  });

  it("21. dbIncrReplayGuard (Web/Edge), incrementPerAdPohRetry, and incrementEdgePerAdPohRetry fall back to replay_guard_incr_atomic", async () => {
    const db = createReplayGuardDbSim();
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.VITEST;

    // Edge dbIncrReplayGuard + incrementEdgePerAdPohRetry
    const edgeGuardMod = loadEdgeModule("supabase/functions/_shared/replayGuardDb.ts");
    const dbIncrEdge = edgeGuardMod.dbIncrReplayGuard as (
      sb: unknown, k: string, ttl: number, max?: number,
    ) => Promise<{ ok: boolean; allowed?: boolean; count?: number }>;
    expect(await dbIncrEdge({ rpc: db.rpc }, "rl:t:1", 60, 2)).toEqual({ ok: true, allowed: true, count: 1 });
    expect(await dbIncrEdge({ rpc: db.rpc }, "rl:t:1", 60, 2)).toEqual({ ok: true, allowed: true, count: 2 });
    expect(await dbIncrEdge({ rpc: db.rpc }, "rl:t:1", 60, 2)).toEqual({ ok: true, allowed: false, count: 2 });
    expect(await dbIncrEdge({ rpc: brokenRpc }, "rl:t:1", 60, 2)).toEqual({ ok: false });
    expect(await dbIncrEdge({ rpc: db.rpc }, "   ", 60, 2)).toEqual({ ok: false });

    const claimGuardsMod = loadEdgeModule("supabase/functions/earn-payout/claimGuards.ts", {
      moduleExports: {
        "../_shared/crypto.ts": { decryptSensitiveFieldEdge: async (v: string) => v },
        "../_shared/rateLimit.ts": { upstashPipeline: vi.fn(async () => null) },
      },
    });
    const incrEdgeRetry = claimGuardsMod.incrementEdgePerAdPohRetry as (e: string, a: string, sb?: unknown) => Promise<number>;
    expect(await incrEdgeRetry("u-poh@test.com", "ad-poh-1", { rpc: db.rpc })).toBe(1);
    expect(await incrEdgeRetry("u-poh@test.com", "ad-poh-1", { rpc: db.rpc })).toBe(2);
    expect(await incrEdgeRetry("u-poh@test.com", "ad-poh-1", { rpc: db.rpc })).toBe(3);

    // Web incrementPerAdPohRetry falls back to DB when Redis is offline, and throws PohRetryUnavailableError when DB is down
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({ default: { eval: vi.fn(), incr: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: db.rpc } }));
    const { incrementPerAdPohRetry, PohRetryUnavailableError } = await import("../earn/pohTokenBurn");
    expect(await incrementPerAdPohRetry("web-poh@test.com", "ad-poh-2")).toBe(1);
    expect(await incrementPerAdPohRetry("web-poh@test.com", "ad-poh-2")).toBe(2);

    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({ default: { eval: vi.fn(), incr: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: brokenRpc } }));
    const pohDown = await import("../earn/pohTokenBurn");
    await expect(pohDown.incrementPerAdPohRetry("web-poh@test.com", "ad-poh-3")).rejects.toBeInstanceOf(
      pohDown.PohRetryUnavailableError,
    );
    expect(PohRetryUnavailableError).toBeDefined();
  });

  it("22. Web consumeAccessibleTriggerGuard falls back to PostgreSQL for replay burn, 6/min rate limit, owner release & 503", async () => {
    const db = createReplayGuardDbSim();
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    vi.stubEnv("NODE_ENV", "production");
    delete process.env.VITEST;

    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({ default: { set: vi.fn(), eval: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: db.rpc } }));
    const { consumeAccessibleTriggerGuard } = await import("../security/accessibleTrigger");

    const g1 = await consumeAccessibleTriggerGuard({ emailLower: "acc@test.com", token: "tok-a1", channel: "website" });
    expect(g1.ok).toBe(true);
    // Replay of same token/channel blocked with 403 FRAUD_INTERCEPTED
    const gReplay = await consumeAccessibleTriggerGuard({ emailLower: "acc@test.com", token: "tok-a1", channel: "website" });
    expect(gReplay).toMatchObject({ ok: false, status: 403, code: "FRAUD_INTERCEPTED" });
    // Release removes DB replay lock so same token can be retried
    await g1.release();
    const gAfterRelease = await consumeAccessibleTriggerGuard({ emailLower: "acc@test.com", token: "tok-a1", channel: "website" });
    expect(gAfterRelease.ok).toBe(true);

    // Hit 6/min cap: g1(1), gAfterRelease(2), tok-a4(3), tok-a5(4), tok-a6(5), tok-a7(6) pass; tok-a8(7) gets 429 and releases its replay key
    for (let i = 4; i <= 7; i++) {
      expect((await consumeAccessibleTriggerGuard({ emailLower: "acc@test.com", token: `tok-a${i}`, channel: "website" })).ok).toBe(true);
    }
    const g8 = await consumeAccessibleTriggerGuard({ emailLower: "acc@test.com", token: "tok-a8", channel: "website" });
    expect(g8).toMatchObject({ ok: false, status: 429, code: "ACCESSIBLE_RATE_LIMITED" });
    const tok8Hash = crypto.createHash("sha256").update("tok-a8").digest("hex");
    expect(db.store.has(`used:accessible:acc@test.com:${tok8Hash}:website`)).toBe(false);

    // Missing DB RPC fails closed 503
    vi.resetModules();
    vi.doMock("@/lib/redis", () => ({ default: { set: vi.fn(), eval: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { rpc: brokenRpc } }));
    const accDown = await import("../security/accessibleTrigger");
    expect(
      await accDown.consumeAccessibleTriggerGuard({ emailLower: "acc@test.com", token: "tok-down", channel: "website" }),
    ).toMatchObject({ ok: false, status: 503, code: "REPLAY_GUARD_UNAVAILABLE" });
  });

  it("23. Web pollVoteHelpers processNewPollVoteSideEffects succeeds via DB fallback when Redis is down, rolls back on seen failure, and fails closed 503 without RPC", async () => {
    const db = createReplayGuardDbSim();
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTH0_SECRET", "test-auth0-secret-32-chars-minimum-123456");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    vi.stubEnv("EARN_TOKEN_SECRET", "test-web-earn-secret-key");
    delete process.env.VITEST;

    const loadHelper = async (
      rpcFn: typeof db.rpc,
      recordSeenImpl: () => Promise<number>,
    ) => {
      vi.resetModules();
      vi.doMock("@/lib/utils/cache", () => ({
        registerL1FeedEvictionHandler: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(), get: vi.fn(), exists: vi.fn(), hget: vi.fn(), del: vi.fn(), eval: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcFn,
          from: () => makeChain({ data: null, error: null }),
        },
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: true })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
        recordCoalescedAdSeen: vi.fn(recordSeenImpl),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 11,
          isMonetized: false,
          isExempt: false,
          milestoneNotified: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
        })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdCtaClick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/ads/adGeoBuffer", () => ({ scheduleAdGeoDelta: vi.fn() }));
      return (await import("../../app/api/campaigns/poll/vote/pollVoteHelpers")).processNewPollVoteSideEffects;
    };

    const makeInput = (tok: string) => ({
      request: new NextRequest("http://localhost/api/campaigns/poll/vote", { method: "POST" }),
      body: {},
      adId: "ad-poll-db-1",
      emailLower: "voter@test.com",
      adOwnerEmail: "owner@test.com",
      targetAd: { id: "ad-poll-db-1", cost_per_impression: 15, impressions: 100, impression_count: 1, user_frequency_cap: 1, campaign_days: 7 },
      token: tok,
      validSignedToken: true,
      isRecentlyCompleted: false,
      now: Date.now(),
    });

    const fnOk = await loadHelper(db.rpc, async () => 2);
    const resOk = await fnOk(makeInput("poll-tok-ok"));
    expect(resOk.progressUnavailable).not.toBe(true);
    expect(resOk.clicksCount).toBe(11);
    const okHash = crypto.createHash("sha256").update("poll-tok-ok").digest("hex");
    expect(db.store.has(`used:feed_progress:${okHash}`)).toBe(true);
    expect(db.store.has(`used:feed_progress_nonview:${okHash}`)).toBe(true);

    // Duplicate token skips crediting without marking unavailable
    const resDup = await fnOk(makeInput("poll-tok-ok"));
    expect(resDup.progressUnavailable).not.toBe(true);
    expect(resDup.clicksCount).toBeUndefined();

    // Seen failure rolls back DB progress + nonview burn keys
    const fnRollback = await loadHelper(db.rpc, async () => {
      throw new Error("seen write failed");
    });
    await fnRollback(makeInput("poll-tok-rb"));
    const rbHash = crypto.createHash("sha256").update("poll-tok-rb").digest("hex");
    expect(db.store.has(`used:feed_progress:${rbHash}`)).toBe(false);
    expect(db.store.has(`used:feed_progress_nonview:${rbHash}`)).toBe(false);

    // Missing DB RPC still fails closed with progressUnavailable = true
    const fnDown = await loadHelper(brokenRpc, async () => 2);
    const resDown = await fnDown(makeInput("poll-tok-down"));
    expect(resDown.progressUnavailable).toBe(true);
  });

  it("24. Edge campaigns-action engagementHelpers, engagementSeenClick, and engagementPollVote fall back to DB when Upstash is down", async () => {
    const db = createReplayGuardDbSim();
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const secret = "test-earn-secret-key";

    // 24a. Edge tryBurnSeenFeedProgressWithStatus handles null / [{}] via DB
    const helpersMod = loadEdgeModule("supabase/functions/campaigns-action/engagementHelpers.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze" }) },
        "../_shared/categoryPool.ts": { evictAdFromRedisCategoryPoolsEdge: async () => {} },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set<string>(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/highlightImpressionToken.ts": { verifyHighlightImpressionTokenEdge: async () => ({ valid: true, expSec: Math.floor(Date.now() / 1000) + 3600 }) },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}) },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true }), upstashPipeline: vi.fn(async () => [{}]) },
      },
    });
    const burnSeen = helpersMod.tryBurnSeenFeedProgressWithStatus as (
      t: string, sb?: unknown, meta?: { usedDb?: boolean; owner?: string },
    ) => Promise<string>;
    const meta: { usedDb?: boolean; owner?: string } = {};
    expect(await burnSeen("edge-seen-tok-1", { rpc: db.rpc }, meta)).toBe("ok");
    expect(meta.usedDb).toBe(true);
    expect(meta.owner).toBeTruthy();
    expect(await burnSeen("edge-seen-tok-1", { rpc: db.rpc })).toBe("duplicate");
    expect(await burnSeen("edge-seen-tok-2", { rpc: brokenRpc })).toBe("unavailable");

    // 24b. Edge engagementSeenClick handleRecordSeen & handleRecordClick (accessibleTrigger) via DB fallback
    const seenClickMod = loadEdgeModule("supabase/functions/campaigns-action/engagementSeenClick.ts", {
      moduleExports: {
        "../_shared/adPricing.ts": { isCtaButtonAllowedForCategoryEdge: () => true },
        "../_shared/cors.ts": { errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
          isUpstashQuotaCircuitOpen: () => true,
          releaseEdgeLocalRateLimit: () => {},
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/targeting.ts": { computeCampaignBroadeningPlanEdge: () => ({ effectiveUserCap: 1, maxPossibleUserCap: 1 }) },
        "../_shared/eightHourWindowCap.ts": {
          consumeEightHourWindowQuotaEdge: async () => ({ allowed: true, count: 1, resetInSeconds: 28800 }),
          resolveDailyRetargetMultiplierEdge: () => 1,
        },
        "./engagementHelpers.ts": {
          ...helpersMod,
          applySeenFallbackWrites: async () => 2,
          evictExhaustedAdCachesEdge: async () => {},
          finalizeSeenUserProgress: async () => makeJson({ success: true, clicksCount: 11 }),
          handleRecordHighlightImpression: async () => makeJson({ success: true }),
          releaseCampaignBudgetSlotEdge: async () => {},
          reserveCampaignBudgetSlotEdge: async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: true }),
          tryBufferEdgeUserClickProgress: async () => null,
          verifySignedFeedTokenEdge: async ({ body }: { body: Record<string, unknown> }) => ({
            ok: true,
            token: String(body.token || "tok"),
            nowMs: Date.now(),
            tokenScope: "feed",
          }),
        },
      },
    });
    const edgeSb = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn.startsWith("replay_guard_")) return db.rpc(fn, args);
        if (fn === "record_ad_seen") return { data: { success: true, impression_count: 2 }, error: null };
        if (fn === "increment_user_click_progress") return { data: 11, error: null };
        if (fn === "increment_ad_cta_click") return { data: { success: true }, error: null };
        if (fn === "increment_ad_fraud_intercepted_atomic") return { data: null, error: null };
        return { data: null, error: null };
      }),
      from: (table: string) =>
        table === "addsactive"
          ? makeChain({
              data: { id: "ad-ec-1", user_email: "owner@test.com", ad_type: "business", is_paused: false, completed_at: null, is_admin_post: false, cost_per_impression: 15, impressions: 100, impression_count: 1, user_frequency_cap: 1, campaign_days: 7, allow_bookmark: true },
              error: null,
            })
          : table === "users"
            ? makeChain({ data: { id: "u-ec", monetization_clicks: 10, monetized: false, atw_tier: "ATW1", ad_account_status: "active" }, error: null })
            : makeChain({ data: null, error: null }),
    };
    const seenRes = await (seenClickMod.handleRecordSeen as (sb: unknown, e: string, b: Record<string, unknown>) => Promise<Response>)(
      edgeSb, "ec@test.com", { adId: "ad-ec-1", token: "ec-seen-1" },
    );
    expect(seenRes.status).toBe(200);
    expect((await seenRes.json()).duplicate).not.toBe(true);
    expect(db.store.has("lock:click:ec@test.com:ad-ec-1:seen")).toBe(true);

    const clickRes = await (seenClickMod.handleRecordClick as (sb: unknown, e: string, b: Record<string, unknown>) => Promise<Response>)(
      edgeSb, "ec@test.com", { adId: "ad-ec-1", clickType: "website", token: "ec-click-1", accessibleTrigger: "keyboard" },
    );
    expect(clickRes.status).toBe(200);
    const clickReplay = await (seenClickMod.handleRecordClick as (sb: unknown, e: string, b: Record<string, unknown>) => Promise<Response>)(
      edgeSb, "ec@test.com", { adId: "ad-ec-1", clickType: "website", token: "ec-click-1", accessibleTrigger: "keyboard" },
    );
    expect(clickReplay.status).toBe(403);

    // 24c. Edge engagementPollVote handleVotePoll accessibleTrigger succeeds via DB fallback and blocks replay (403)
    const pollMod = loadEdgeModule("supabase/functions/campaigns-action/engagementPollVote.ts", {
      moduleExports: {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "Bronze", isUnlimited: false, holdingCap: 1000 }) },
        "../_shared/cors.ts": { AFFILIATE_EMAILS: new Set<string>(), errorResponse: makeError, jsonResponse: makeJson },
        "../_shared/kinematics.ts": { evaluateKinematics: () => ({ isHuman: true }) },
        "../_shared/milestoneNotifications.ts": { checkAndInsertEdgeMilestoneNotifications: async () => ({}) },
        "../_shared/rateLimit.ts": { checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }), upstashPipeline: vi.fn(async () => null) },
        "./engagementHelpers.ts": {
          ...helpersMod,
          applySeenFallbackWrites: async () => 2,
          evictExhaustedAdCachesEdge: async () => {},
          getFeedSigningCandidateSecrets: () => [secret],
          releaseCampaignBudgetSlotEdge: async () => {},
          reserveCampaignBudgetSlotEdge: async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: true }),
        },
      },
    });
    const pollServedAt = String(Date.now() - 5_000);
    const pollTok = signHmacSha384(`ad-poll-e1:pv@test.com:${pollServedAt}`, secret);
    const pollSb = {
      rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
        if (fn.startsWith("replay_guard_")) return db.rpc(fn, args);
        if (fn === "record_poll_vote_atomic") return { data: { already_voted: false, counts: [1, 0], total_votes: 1, clicks_poll: 1 }, error: null };
        if (fn === "record_ad_seen") return { data: { success: true, impression_count: 2 }, error: null };
        if (fn === "increment_user_click_progress") return { data: 11, error: null };
        if (fn === "increment_ad_fraud_intercepted_atomic") return { data: null, error: null };
        return { data: null, error: null };
      }),
      from: (table: string) =>
        table === "addsactive"
          ? makeChain({ data: { id: "ad-poll-e1", user_email: "owner@test.com", is_paused: false, completed_at: null, poll_options: ["A", "B"], poll_vote_counts: [0, 0], poll_total_votes: 0, cost_per_impression: 15, impressions: 100, impression_count: 1, user_frequency_cap: 1, campaign_days: 7 }, error: null })
          : table === "users"
            ? makeChain({ data: { id: "u-pv", monetization_clicks: 10, monetized: false, atw_tier: "ATW1" }, error: null })
            : makeChain({ data: null, error: null }),
    };
    const pvOk = await (pollMod.handleVotePoll as (sb: unknown, e: string, b: Record<string, unknown>) => Promise<Response>)(
      pollSb, "pv@test.com", { adId: "ad-poll-e1", optionIndex: 0, token: pollTok, servedAt: pollServedAt, accessibleTrigger: "keyboard" },
    );
    expect(pvOk.status).toBe(200);
    const pvReplay = await (pollMod.handleVotePoll as (sb: unknown, e: string, b: Record<string, unknown>) => Promise<Response>)(
      pollSb, "pv@test.com", { adId: "ad-poll-e1", optionIndex: 0, token: pollTok, servedAt: pollServedAt, accessibleTrigger: "keyboard" },
    );
    expect(pvReplay.status).toBe(403);
  });

  it("25. Web POST /api/seen and POST /api/campaigns/click succeed via PostgreSQL fallback when Redis is offline in strict prod, enforce duplicates/replay, and fail closed 503 without RPC", async () => {
    const db = createReplayGuardDbSim();
    const brokenRpc = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "missing" } }));
    const secret = "test-web-earn-secret-key";
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("EARN_TOKEN_SECRET", secret);
    vi.stubEnv("AUTH0_SECRET", "test-auth0-secret-32-chars-minimum-123456");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://test.supabase.co");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "test-anon-key");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
    delete process.env.VITEST;

    const loadWebSeen = async (rpcFn: typeof db.rpc) => {
      vi.resetModules();
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "ws@test.com"),
        isAdminEmail: () => false,
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(), get: vi.fn(), del: vi.fn(), exists: vi.fn(), hget: vi.fn(), eval: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcFn,
          from: (table: string) =>
            table === "addsactive"
              ? makeChain({
                  data: { id: "ad-ws-1", user_email: "owner@test.com", is_admin_post: false, cost_per_impression: 15, impressions: 100, impression_count: 1, user_frequency_cap: 1, campaign_days: 7 },
                  error: null,
                })
              : makeChain({ data: null, error: null }),
        },
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: true })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
        recordCoalescedAdSeen: vi.fn(async () => 2),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 11, isMonetized: false, isExempt: false, milestoneNotified: false, monetizationUnlocked: false, atwUpgraded: false,
        })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({ bufferAdImpressionTelemetry: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/timeseriesBuffer", () => ({ recordLiveTimeseriesTick: vi.fn(async () => {}) }));
      vi.doMock("@/lib/utils/cache", () => ({
        registerL1FeedEvictionHandler: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({ allowed: true, count: 1, resetInSeconds: 28800 })),
        resolveDailyRetargetMultiplier: () => 1,
      }));
      vi.doMock("@/lib/earn/claimPostProcess", () => ({ evictExhaustedAdCaches: vi.fn(async () => {}) }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      return (await import("../../app/api/seen/route")).POST;
    };

    const seenServedAt = String(Date.now() - 5_000);
    const seenTok = signHmacSha384(`ad-ws-1:ws@test.com:${seenServedAt}`, secret);
    const postSeenOk = await loadWebSeen(db.rpc);
    const wsRes = await postSeenOk(
      new NextRequest("http://localhost/api/seen", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId: "ad-ws-1", token: seenTok, servedAt: seenServedAt }),
      }),
    );
    expect(wsRes.status).toBe(200);
    expect((await wsRes.json()).duplicate).not.toBe(true);

    // Replaying exact token hits DB used:feed_progress and returns duplicate: true
    const wsDup = await postSeenOk(
      new NextRequest("http://localhost/api/seen", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId: "ad-ws-1", token: seenTok, servedAt: seenServedAt }),
      }),
    );
    expect(wsDup.status).toBe(200);
    expect(await wsDup.json()).toMatchObject({ success: true, duplicate: true });

    // Missing DB RPC fails closed 503 REPLAY_GUARD_UNAVAILABLE
    const postSeenDown = await loadWebSeen(brokenRpc);
    const ws503 = await postSeenDown(
      new NextRequest("http://localhost/api/seen", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId: "ad-ws-1", token: seenTok, servedAt: seenServedAt }),
      }),
    );
    expect(ws503.status).toBe(503);
    expect((await ws503.json()).code).toBe("REPLAY_GUARD_UNAVAILABLE");

    // Web POST /api/campaigns/click (accessibleTrigger) via DB fallback
    const loadWebClick = async (rpcFn: typeof db.rpc) => {
      vi.resetModules();
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "wc@test.com"),
        isAdminEmail: () => false,
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true })) }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: vi.fn(), get: vi.fn(), del: vi.fn(), eval: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcFn,
          from: (table: string) =>
            table === "addsactive"
              ? makeChain({
                  data: { id: "ad-wc-1", user_email: "owner@test.com", ad_type: "business", is_paused: false, completed_at: null, is_admin_post: false, cost_per_impression: 15, impressions: 100, impression_count: 1, user_frequency_cap: 1, campaign_days: 7, allow_bookmark: true },
                  error: null,
                })
              : makeChain({ data: null, error: null }),
        },
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        reserveAdBudgetSlot: vi.fn(async () => ({ reserved: false, exhausted: false, fallbackToDbCounter: true })),
        releaseAdBudgetSlot: vi.fn(async () => {}),
        recordCoalescedAdClick: vi.fn(async () => {}),
        recordCoalescedAdSeen: vi.fn(async () => 2),
      }));
      vi.doMock("@/lib/clickhouse", () => ({ streamImpressionsToClickHouse: vi.fn(async () => {}) }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchImpressionWebhook: vi.fn(async () => {}) }));
      vi.doMock("@/lib/admin/marketTelemetryBuffer", () => ({
        bufferAdImpressionTelemetry: vi.fn(async () => {}),
        bufferAdCtaClick: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        registerL1FeedEvictionHandler: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/ads/eightHourWindowCap", () => ({
        consumeEightHourWindowQuota: vi.fn(async () => ({ allowed: true, count: 1, resetInSeconds: 28800 })),
        resolveDailyRetargetMultiplier: () => 1,
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({ recordFraudIntercepted: vi.fn(async () => {}) }));
      return (await import("../../app/api/campaigns/click/route")).POST;
    };

    const clickServedAt = String(Date.now() - 5_000);
    const clickTok = signHmacSha384(`ad-wc-1:wc@test.com:${clickServedAt}`, secret);
    const postClickOk = await loadWebClick(db.rpc);
    const wcRes = await postClickOk(
      new NextRequest("http://localhost/api/campaigns/click", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId: "ad-wc-1", clickType: "website", token: clickTok, servedAt: clickServedAt, accessibleTrigger: "keyboard" }),
      }),
    );
    expect(wcRes.status).toBe(200);

    // Missing DB RPC fails closed 503 CLICK_DEDUP_UNAVAILABLE
    const postClickDown = await loadWebClick(brokenRpc);
    const wc503 = await postClickDown(
      new NextRequest("http://localhost/api/campaigns/click", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ adId: "ad-wc-2", clickType: "website", token: signHmacSha384(`ad-wc-2:wc@test.com:${clickServedAt}`, secret), servedAt: clickServedAt, accessibleTrigger: "keyboard" }),
      }),
    );
    expect(wc503.status).toBe(503);
    expect((await wc503.json()).code).toBe("CLICK_DEDUP_UNAVAILABLE");
  });
});
