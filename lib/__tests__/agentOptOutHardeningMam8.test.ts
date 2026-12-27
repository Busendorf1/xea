import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach } from "vitest";

function loadEdgeModule(
  relPath: string,
  moduleExports: Record<string, Record<string, unknown>>
): Record<string, any> {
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
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const denoStub = {
    env: {
      get: () => "",
    },
  };

  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

function makeJsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeErrorResponse(message: string, status = 400, extra?: Record<string, unknown>) {
  return makeJsonResponse({ error: message, ...(extra || {}) }, status);
}

function createEdgeHarness(opts?: {
  pipelineImpl?: (cmds: Array<Array<string | number>>) => Promise<Array<{ result?: unknown; error?: string }> | null>;
  buildNetworkImpl?: (supabase: any, email: string) => Promise<Record<string, unknown>>;
}) {
  const delKeysCalls: string[][] = [];
  const pipelineCalls: Array<Array<Array<string | number>>> = [];
  const networkCalls: string[] = [];

  const upstashPipeline = vi.fn(async (cmds: Array<Array<string | number>>) => {
    pipelineCalls.push(cmds);
    if (opts?.pipelineImpl) return opts.pipelineImpl(cmds);
    return cmds.map(() => ({ result: 0 }));
  });

  const delEdgeRedisKeys = vi.fn(async (keys: string[]) => {
    delKeysCalls.push(keys);
    await upstashPipeline(keys.map((k) => ["DEL", k]));
  });

  const buildAgentNetworkResponse = vi.fn(async (supabase: any, email: string) => {
    networkCalls.push(email);
    if (opts?.buildNetworkImpl) return opts.buildNetworkImpl(supabase, email);
    return { success: true, isAgent: false, invites: [], uplineAgent: null };
  });

  const mod = loadEdgeModule("supabase/functions/user-action/agentActions.ts", {
    "../_shared/cors.ts": {
      errorResponse: makeErrorResponse,
      jsonResponse: makeJsonResponse,
    },
    "../_shared/crypto.ts": {
      decryptSensitiveFieldEdge: vi.fn(async (v: string) => v),
      isEncryptedFieldValueEdge: vi.fn(() => false),
    },
    "../_shared/rateLimit.ts": {
      checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, remaining: 19, retryAfter: 0 })),
      delEdgeRedisKeys,
      upstashPipeline,
    },
    "./agentNetwork.ts": {
      buildAgentNetworkResponse,
    },
  });

  return {
    mod,
    handleAgentOptOut: mod.handleAgentOptOut as (
      supabase: any,
      cleanEmail: string,
      body: Record<string, unknown>
    ) => Promise<Response>,
    invalidateAgentCachesEdge: mod.invalidateAgentCachesEdge as (
      cleanEmail: string,
      referralCode?: string | null,
      options?: { includeDownline?: boolean; downlineEmails?: string[]; uplineEmail?: string | null }
    ) => Promise<void>,
    delKeysCalls,
    pipelineCalls,
    networkCalls,
    upstashPipeline,
  };
}

function makeMockSupabase(config: {
  referralsRow?: Record<string, unknown> | null;
  referralsSelErr?: { message: string } | null;
  referralsUpdData?: Record<string, unknown> | null;
  referralsUpdErr?: { message: string } | null;
  downlineBatches?: Array<Array<Record<string, unknown>>>;
  downlineSelErr?: { message: string } | null;
  downlineUpdErr?: { message: string } | null;
  usersUpdErr?: { message: string } | null;
  rpcImpl?: (fn: string, params: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;
}) {
  const refUpdates: Array<{ payload: Record<string, unknown>; filters: Record<string, unknown> }> = [];
  const userUpdates: Array<{ payload: Record<string, unknown>; filters: Record<string, unknown> }> = [];
  const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  let downlineBatchIdx = 0;

  const supabase = {
    rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
      rpcCalls.push({ fn, params });
      if (config.rpcImpl) return config.rpcImpl(fn, params);
      return { data: 0, error: null };
    }),
    from: vi.fn((table: string) => {
      let mode: "select" | "update" = "select";
      let selectedCols = "";
      let payload: Record<string, unknown> = {};
      const filters: Record<string, unknown> = {};
      let hasIn = false;

      const execUpdate = async () => {
        if (table === "referrals") {
          refUpdates.push({ payload, filters: { ...filters } });
          if (hasIn && config.downlineUpdErr) return { data: null, error: config.downlineUpdErr };
          if (config.referralsUpdErr) return { data: null, error: config.referralsUpdErr };
          return {
            data: "referralsUpdData" in config ? config.referralsUpdData : { id: "ref-1" },
            error: null,
          };
        }
        if (table === "users") {
          userUpdates.push({ payload, filters: { ...filters } });
          if (config.usersUpdErr) return { data: null, error: config.usersUpdErr };
          return { data: { id: "u-1" }, error: null };
        }
        return { data: null, error: null };
      };

      const chain: any = {
        select: vi.fn((cols?: string) => {
          if (mode !== "update") {
            mode = "select";
            selectedCols = String(cols || "");
          }
          return chain;
        }),
        update: vi.fn((p: Record<string, unknown>) => {
          mode = "update";
          payload = p;
          return chain;
        }),
        eq: vi.fn((k: string, v: unknown) => {
          filters[k] = v;
          return chain;
        }),
        neq: vi.fn((k: string, v: unknown) => {
          filters[`neq:${k}`] = v;
          return chain;
        }),
        in: vi.fn((k: string, v: unknown) => {
          hasIn = true;
          filters[`in:${k}`] = v;
          return chain;
        }),
        limit: vi.fn(async () => {
          if (table === "referrals" && mode === "select" && selectedCols.includes("referee_email")) {
            if (config.downlineSelErr) return { data: null, error: config.downlineSelErr };
            const batch = config.downlineBatches?.[downlineBatchIdx++] || [];
            return { data: batch, error: null };
          }
          return { data: [], error: null };
        }),
        maybeSingle: vi.fn(async () => {
          if (mode === "update") return execUpdate();
          if (table === "referrals") {
            if (config.referralsSelErr) return { data: null, error: config.referralsSelErr };
            return { data: config.referralsRow ?? null, error: null };
          }
          return { data: null, error: null };
        }),
        then: (resolve: (val: unknown) => unknown, reject?: (err: unknown) => unknown) => {
          const p =
            mode === "update"
              ? execUpdate()
              : Promise.resolve({ data: config.referralsRow ?? null, error: config.referralsSelErr ?? null });
          return p.then(resolve, reject);
        },
      };
      return chain;
    }),
  };

  return { supabase, refUpdates, userUpdates, rpcCalls };
}

describe("MAM #8 (P1 #4): Agent opt-out state machine, error guards, cache invalidation & remove_agent_followers_batch", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/utils/cache");
  });

  // ---------------------------------------------------------------------------
  // 1. Edge invalidateAgentCachesEdge
  // ---------------------------------------------------------------------------
  it("Edge invalidateAgentCachesEdge deletes agent:upline_fast, agent:edge, counterparty & sampled downline keys using single-key DEL commands", async () => {
    const h = createEdgeHarness();
    const downlines = Array.from({ length: 505 }, (_, i) => `dl${i}@paayh.com`);
    await h.invalidateAgentCachesEdge("agent@paayh.com", "pa12345", {
      includeDownline: true,
      uplineEmail: "upline@paayh.com",
      downlineEmails: downlines,
    });

    expect(h.delKeysCalls).toHaveLength(1);
    const keys = h.delKeysCalls[0];
    expect(keys).toContain("agent:upline_fast:agent@paayh.com");
    expect(keys).toContain("agent:edge:agent@paayh.com");
    expect(keys).toContain("agent:status:agent@paayh.com");
    expect(keys).toContain("agent:net_cache:agent@paayh.com");
    expect(keys).toContain("agent:inv_gate:agent@paayh.com");
    expect(keys).toContain("agent:downline:agent@paayh.com");
    expect(keys).toContain("agent:code:PA12345");
    expect(keys).toContain("user:profile:agent@paayh.com");
    expect(keys).toContain("profile:agent@paayh.com");
    // Counterparty upline keys
    expect(keys).toContain("agent:upline_fast:upline@paayh.com");
    expect(keys).toContain("agent:edge:upline@paayh.com");
    expect(keys).toContain("agent:net_cache:upline@paayh.com");
    // Downline keys capped at 500 emails
    expect(keys).toContain("agent:edge:dl0@paayh.com");
    expect(keys).toContain("agent:upline_fast:dl499@paayh.com");
    expect(keys).not.toContain("agent:edge:dl500@paayh.com");

    // Every Redis command MUST be a single-key DEL (length 2: ["DEL", key]), never multi-key CROSSSLOT DEL
    const delCmds = h.pipelineCalls[0];
    expect(delCmds.length).toBe(keys.length);
    for (const cmd of delCmds) {
      expect(cmd[0]).toBe("DEL");
      expect(cmd).toHaveLength(2);
    }
  });

  // ---------------------------------------------------------------------------
  // 2. Edge request / agent_request guards
  // ---------------------------------------------------------------------------
  it("Edge handleAgentOptOut blocks request and agent_request on already opted_out / is_opted_out rows and never resurrects them", async () => {
    const h = createEdgeHarness();

    for (const optedRow of [
      { id: "r1", referrer_email: "up@paayh.com", referee_email: "me@paayh.com", status: "opted_out", opt_out_status: "accepted", is_opted_out: true },
      { id: "r2", referrer_email: "up@paayh.com", referee_email: "me@paayh.com", status: "qualified", opt_out_status: "none", is_opted_out: true },
      { id: "r3", referrer_email: "up@paayh.com", referee_email: "me@paayh.com", status: "qualified", opt_out_status: "forced", is_opted_out: false },
    ]) {
      const m1 = makeMockSupabase({ referralsRow: optedRow });
      const resReq = await h.handleAgentOptOut(m1.supabase, "me@paayh.com", { optOutAction: "request" });
      expect(resReq.status).toBe(409);
      expect(m1.refUpdates).toHaveLength(0);

      const m2 = makeMockSupabase({ referralsRow: optedRow });
      const resAgentReq = await h.handleAgentOptOut(m2.supabase, "up@paayh.com", {
        optOutAction: "agent_request",
        refereeEmail: "me@paayh.com",
      });
      expect(resAgentReq.status).toBe(409);
      expect(m2.refUpdates).toHaveLength(0);
    }

    // Active pending row: request preserves status (does not overwrite "pending") and invalidates upline
    const mOk = makeMockSupabase({
      referralsRow: {
        id: "r-pend",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "pending",
        opt_out_status: "none",
        is_opted_out: false,
        qualified_at: null,
      },
    });
    const resOk = await h.handleAgentOptOut(mOk.supabase, "ref@paayh.com", { optOutAction: "request" });
    expect(resOk.status).toBe(200);
    expect(mOk.refUpdates[0].payload.status).toBeUndefined();
    expect(mOk.refUpdates[0].payload.opt_out_status).toBe("requested");
    expect(mOk.refUpdates[0].payload.opt_out_requested_by).toBe("referee");
    expect(h.delKeysCalls.at(-1)).toContain("agent:edge:agent@paayh.com");
    expect(h.delKeysCalls.at(-1)).toContain("agent:upline_fast:ref@paayh.com");
  });

  it("Edge handleAgentOptOut enforces 2/7-day toggle limit on request, agent_request, and force", async () => {
    const now = Date.now();
    const h = createEdgeHarness({
      pipelineImpl: async (cmds) =>
        cmds.map((c) => {
          if (c[0] === "ZRANGEBYSCORE") return { result: [String(now - 1000), String(now - 500)] };
          return { result: 0 };
        }),
    });

    const m = makeMockSupabase({
      referralsRow: {
        id: "r1",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "pending",
        opt_out_status: "none",
        is_opted_out: false,
      },
    });

    expect((await h.handleAgentOptOut(m.supabase, "ref@paayh.com", { optOutAction: "request" })).status).toBe(429);
    expect(
      (
        await h.handleAgentOptOut(m.supabase, "agent@paayh.com", {
          optOutAction: "agent_request",
          refereeEmail: "ref@paayh.com",
        })
      ).status
    ).toBe(429);
    expect((await h.handleAgentOptOut(m.supabase, "ref@paayh.com", { optOutAction: "force" })).status).toBe(429);
    expect(m.refUpdates).toHaveLength(0);
    expect(m.userUpdates).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // 3. Edge cancel / cancel_request / agent_cancel / referee_reject guards
  // ---------------------------------------------------------------------------
  it("Edge cancel/cancel_request/agent_cancel reject opted_out rows and counterparty requests, and preserve pending vs qualified status", async () => {
    const h = createEdgeHarness();

    // Referee CANNOT cancel an opted_out row
    const mOpted = makeMockSupabase({
      referralsRow: {
        id: "r1",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "opted_out",
        opt_out_status: "accepted",
        is_opted_out: true,
      },
    });
    expect((await h.handleAgentOptOut(mOpted.supabase, "ref@paayh.com", { optOutAction: "cancel" })).status).toBe(409);
    expect((await h.handleAgentOptOut(mOpted.supabase, "ref@paayh.com", { optOutAction: "cancel_request" })).status).toBe(409);
    expect(
      (await h.handleAgentOptOut(mOpted.supabase, "agent@paayh.com", { optOutAction: "agent_cancel", refereeEmail: "ref@paayh.com" })).status
    ).toBe(409);
    expect(mOpted.refUpdates).toHaveLength(0);

    // Referee CANNOT cancel an agent-initiated request
    const mAgentReq = makeMockSupabase({
      referralsRow: {
        id: "r2",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "pending",
        opt_out_status: "agent_requested",
        opt_out_requested_by: "agent",
        is_opted_out: false,
      },
    });
    expect((await h.handleAgentOptOut(mAgentReq.supabase, "ref@paayh.com", { optOutAction: "cancel" })).status).toBe(409);
    expect(mAgentReq.refUpdates).toHaveLength(0);

    // Agent CANNOT cancel a referee-initiated request
    const mRefReq = makeMockSupabase({
      referralsRow: {
        id: "r3",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "pending",
        opt_out_status: "requested",
        opt_out_requested_by: "referee",
        is_opted_out: false,
      },
    });
    expect(
      (await h.handleAgentOptOut(mRefReq.supabase, "agent@paayh.com", { optOutAction: "agent_cancel", refereeEmail: "ref@paayh.com" })).status
    ).toBe(409);
    expect(mRefReq.refUpdates).toHaveLength(0);

    // Missing targetReferee returns 400 (never silently falls through to 200 OK)
    for (const act of ["agent_request", "agent_cancel", "approve", "accept", "reject"]) {
      const mEmpty = makeMockSupabase({});
      expect((await h.handleAgentOptOut(mEmpty.supabase, "agent@paayh.com", { optOutAction: act })).status).toBe(400);
    }

    // Legacy req_unfollow row with qualified_at = null restores status: "pending" (NOT "qualified"!)
    const mLegacyPend = makeMockSupabase({
      referralsRow: {
        id: "r4",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "req_unfollow",
        opt_out_status: "requested",
        opt_out_requested_by: "referee",
        is_opted_out: false,
        qualified_at: null,
      },
    });
    expect((await h.handleAgentOptOut(mLegacyPend.supabase, "ref@paayh.com", { optOutAction: "cancel_request" })).status).toBe(200);
    expect(mLegacyPend.refUpdates[0].payload.status).toBe("pending");

    // Legacy req_remove row with qualified_at set restores status: "qualified"
    const mLegacyQual = makeMockSupabase({
      referralsRow: {
        id: "r5",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "req_remove",
        opt_out_status: "agent_requested",
        opt_out_requested_by: "agent",
        is_opted_out: false,
        qualified_at: "2026-12-01T00:00:00.000Z",
      },
    });
    expect(
      (await h.handleAgentOptOut(mLegacyQual.supabase, "agent@paayh.com", { optOutAction: "agent_cancel", refereeEmail: "ref@paayh.com" })).status
    ).toBe(200);
    expect(mLegacyQual.refUpdates[0].payload.status).toBe("qualified");

    // referee_reject on pending row preserves "pending"
    const mRefRej = makeMockSupabase({
      referralsRow: {
        id: "r6",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "pending",
        opt_out_status: "agent_requested",
        opt_out_requested_by: "agent",
        is_opted_out: false,
        qualified_at: null,
      },
    });
    expect((await h.handleAgentOptOut(mRefRej.supabase, "ref@paayh.com", { optOutAction: "referee_reject" })).status).toBe(200);
    expect(mRefRej.refUpdates[0].payload.status).toBe("pending");
  });

  // ---------------------------------------------------------------------------
  // 4. Edge never swallows DB errors across EVERY action
  // ---------------------------------------------------------------------------
  it("Edge handleAgentOptOut returns 500 on DB errors across request, cancel, agent_request, agent_cancel, accept, reject, referee_accept, referee_reject & force", async () => {
    const h = createEdgeHarness();
    const secretErr = { message: "secret internal pg crash password=xyz" };

    const refReqRow = {
      id: "r1",
      referrer_email: "agent@paayh.com",
      referee_email: "ref@paayh.com",
      status: "pending",
      opt_out_status: "requested",
      opt_out_requested_by: "referee",
      is_opted_out: false,
    };
    const agentReqRow = {
      ...refReqRow,
      opt_out_status: "agent_requested",
      opt_out_requested_by: "agent",
    };

    const cases: Array<{ action: string; email: string; referee?: string; row: Record<string, unknown> }> = [
      { action: "request", email: "ref@paayh.com", row: { ...refReqRow, opt_out_status: "none", opt_out_requested_by: null } },
      { action: "cancel", email: "ref@paayh.com", row: refReqRow },
      { action: "cancel_request", email: "ref@paayh.com", row: refReqRow },
      { action: "agent_request", email: "agent@paayh.com", referee: "ref@paayh.com", row: { ...agentReqRow, opt_out_status: "none", opt_out_requested_by: null } },
      { action: "agent_cancel", email: "agent@paayh.com", referee: "ref@paayh.com", row: agentReqRow },
      { action: "accept", email: "agent@paayh.com", referee: "ref@paayh.com", row: refReqRow },
      { action: "reject", email: "agent@paayh.com", referee: "ref@paayh.com", row: refReqRow },
      { action: "referee_accept", email: "ref@paayh.com", row: agentReqRow },
      { action: "referee_reject", email: "ref@paayh.com", row: agentReqRow },
      { action: "force", email: "agent@paayh.com", row: refReqRow },
    ];

    for (const c of cases) {
      // Read error -> 500
      const mSel = makeMockSupabase({ referralsSelErr: secretErr });
      const resSel = await h.handleAgentOptOut(mSel.supabase, c.email, {
        optOutAction: c.action,
        refereeEmail: c.referee,
      });
      expect(resSel.status, `select err on ${c.action}`).toBe(500);
      expect(await resSel.text()).not.toContain("password=xyz");

      // Write error -> 500
      const mUpd = makeMockSupabase({ referralsRow: c.row, referralsUpdErr: secretErr });
      const resUpd = await h.handleAgentOptOut(mUpd.supabase, c.email, {
        optOutAction: c.action,
        refereeEmail: c.referee,
      });
      expect(resUpd.status, `update err on ${c.action}`).toBe(500);
      expect(await resUpd.text()).not.toContain("password=xyz");
    }

    // accept user unlink error -> 500
    const mAccUserErr = makeMockSupabase({ referralsRow: refReqRow, usersUpdErr: secretErr });
    expect(
      (await h.handleAgentOptOut(mAccUserErr.supabase, "agent@paayh.com", { optOutAction: "accept", refereeEmail: "ref@paayh.com" })).status
    ).toBe(500);

    // force downline referrals select error -> 500 (no unbounded UPDATE fallback)
    const mForceSelErr = makeMockSupabase({
      referralsRow: { referrer_email: "up@paayh.com" },
      downlineSelErr: secretErr,
    });
    expect((await h.handleAgentOptOut(mForceSelErr.supabase, "force1@paayh.com", { optOutAction: "force" })).status).toBe(500);
    expect(mForceSelErr.rpcCalls).toHaveLength(0);

    // force remove_agent_followers_batch RPC error -> 500 (no unbounded users.referred_by UPDATE fallback!)
    const mForceRpcErr = makeMockSupabase({
      referralsRow: { referrer_email: "up@paayh.com" },
      downlineBatches: [],
      rpcImpl: async () => ({ data: null, error: secretErr }),
    });
    expect((await h.handleAgentOptOut(mForceRpcErr.supabase, "force2@paayh.com", { optOutAction: "force" })).status).toBe(500);
    expect(mForceRpcErr.rpcCalls).toHaveLength(1);
    expect(mForceRpcErr.userUpdates.some((u) => "referred_by" in u.filters)).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 5. Edge force uses bounded remove_agent_followers_batch & reports removedCount/hasMore
  // ---------------------------------------------------------------------------
  it("Edge force invokes remove_agent_followers_batch(cleanEmail, 1000) in bounded loop, reports removedCount/hasMore, and ignores spoofed targetReferee", async () => {
    const h = createEdgeHarness();
    const m = makeMockSupabase({
      referralsRow: { referrer_email: "up@paayh.com" },
      downlineBatches: [[{ id: "d1", referee_email: "child1@paayh.com" }]],
      rpcImpl: async () => ({ data: 1000, error: null }),
    });

    const res = await h.handleAgentOptOut(m.supabase, "mega@paayh.com", {
      optOutAction: "force",
      refereeEmail: "victim@paayh.com",
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.removedCount).toBe(10000);
    expect(json.hasMore).toBe(true);
    expect(m.rpcCalls).toHaveLength(10);
    expect(m.rpcCalls[0]).toEqual({
      fn: "remove_agent_followers_batch",
      params: { p_agent_email: "mega@paayh.com", p_limit: 1000 },
    });
    // No unbounded users.update().eq("referred_by", ...)
    expect(m.userUpdates.some((u) => "referred_by" in u.filters)).toBe(false);
    // Victim cache must NOT be invalidated on spoofed force body
    const lastKeys = h.delKeysCalls.at(-1) || [];
    expect(lastKeys.some((k) => k.includes("victim@paayh.com"))).toBe(false);
    expect(lastKeys).toContain("agent:edge:child1@paayh.com");
    expect(lastKeys).toContain("agent:upline_fast:up@paayh.com");
  });

  // ---------------------------------------------------------------------------
  // 6. Web lib/agent/agentOptOut.ts uses bounded remove_agent_followers_batch & single-key Redis DEL
  // ---------------------------------------------------------------------------
  it("Web handleAgentOptOut('force') invokes remove_agent_followers_batch bounded, reports removedCount/hasMore, uses single-key DEL, and returns 500 on RPC error with zero unbounded UPDATE fallback", async () => {
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const redisDelArgs: string[][] = [];
    const userUpdates: Array<{ payload: Record<string, unknown>; filters: Record<string, unknown> }> = [];
    let rpcMode: "cap" | "error" = "cap";

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: vi.fn(async (...args: string[]) => {
          redisDelArgs.push(args);
          return 1;
        }),
        set: vi.fn(async () => "OK"),
        srem: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
          rpcCalls.push({ fn, params });
          if (rpcMode === "error") {
            return { data: null, error: { message: "rpc timeout internal secret" } };
          }
          return { data: 1000, error: null };
        }),
        from: vi.fn((table: string) => {
          let mode: "select" | "update" = "select";
          let payload: Record<string, unknown> = {};
          const filters: Record<string, unknown> = {};
          const chain: any = {
            select: vi.fn(() => {
              mode = "select";
              return chain;
            }),
            update: vi.fn((p: Record<string, unknown>) => {
              mode = "update";
              payload = p;
              return chain;
            }),
            eq: vi.fn((k: string, v: unknown) => {
              filters[k] = v;
              return chain;
            }),
            neq: vi.fn(() => chain),
            in: vi.fn(async () => ({ error: null })),
            maybeSingle: vi.fn(async () => ({ data: { referrer_email: "up@paayh.com" }, error: null })),
            limit: vi.fn(async () => ({
              data:
                table === "referrals" && mode === "select"
                  ? [{ referee_email: "dl1@paayh.com" }, { referee_email: "dl2@paayh.com" }]
                  : [],
              error: null,
            })),
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
              if (table === "users" && mode === "update") {
                userUpdates.push({ payload, filters: { ...filters } });
              }
              return Promise.resolve({ error: null }).then(resolve, reject);
            },
          };
          return chain;
        }),
      },
    }));

    const { handleAgentOptOut } = await import("../agent/agentOptOut");
    const capRes = await handleAgentOptOut({ actorEmail: "bigagent@paayh.com", action: "force" });
    expect(capRes.success).toBe(true);
    expect(capRes.removedCount).toBe(10000);
    expect(capRes.hasMore).toBe(true);
    expect(rpcCalls).toHaveLength(10);
    expect(rpcCalls[0]).toEqual({
      fn: "remove_agent_followers_batch",
      params: { p_agent_email: "bigagent@paayh.com", p_limit: 1000 },
    });
    // Single-key DEL for agent:edge:* keys
    const edgeDelCalls = redisDelArgs.filter((a) => a.some((k) => k.startsWith("agent:edge:")));
    expect(edgeDelCalls.length).toBeGreaterThanOrEqual(2);
    for (const args of edgeDelCalls) {
      expect(args).toHaveLength(1);
    }

    // RPC error -> 500, no unbounded users.referred_by UPDATE fallback, no secret leak
    rpcCalls.length = 0;
    userUpdates.length = 0;
    rpcMode = "error";
    const errRes = await handleAgentOptOut({ actorEmail: "bigagent@paayh.com", action: "force" });
    expect(errRes.success).toBe(false);
    expect(errRes.statusCode).toBe(500);
    expect(errRes.error).not.toContain("internal secret");
    expect(rpcCalls).toHaveLength(1);
    expect(userUpdates.some((u) => "referred_by" in u.filters)).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // 7. Regression tests for counterparty request-overwrite bypass, chunked
  //    delEdgeRedisKeys, strict RPC count validation, Web force cache/error
  //    handling, and POST /api/agent forwarding removedCount / hasMore
  // ---------------------------------------------------------------------------
  it("Edge request and agent_request block counterparty overwrite bypass (409) and reject null/boolean/empty remove_agent_followers_batch counts", async () => {
    const h = createEdgeHarness();

    // Referee cannot overwrite a pending agent_requested row (would allow cancel bypass)
    const mAgentPending = makeMockSupabase({
      referralsRow: {
        id: "r-agent",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "pending",
        opt_out_status: "agent_requested",
        opt_out_requested_by: "agent",
        is_opted_out: false,
      },
    });
    expect(
      (await h.handleAgentOptOut(mAgentPending.supabase, "ref@paayh.com", { optOutAction: "request" })).status
    ).toBe(409);
    expect(mAgentPending.refUpdates).toHaveLength(0);

    // Agent cannot overwrite a pending referee requested row (would allow agent_cancel bypass)
    const mRefPending = makeMockSupabase({
      referralsRow: {
        id: "r-ref",
        referrer_email: "agent@paayh.com",
        referee_email: "ref@paayh.com",
        status: "pending",
        opt_out_status: "requested",
        opt_out_requested_by: "referee",
        is_opted_out: false,
      },
    });
    expect(
      (
        await h.handleAgentOptOut(mRefPending.supabase, "agent@paayh.com", {
          optOutAction: "agent_request",
          refereeEmail: "ref@paayh.com",
        })
      ).status
    ).toBe(409);
    expect(mRefPending.refUpdates).toHaveLength(0);

    // Invalid non-numeric RPC return values (null, undefined, boolean, empty string) must fail 500
    for (const badCount of [null, undefined, true, false, "", "   ", -5, "nan"]) {
      const mBadRpc = makeMockSupabase({
        referralsRow: { referrer_email: "up@paayh.com" },
        downlineBatches: [],
        rpcImpl: async () => ({ data: badCount, error: null }),
      });
      const res = await h.handleAgentOptOut(mBadRpc.supabase, `bad-${String(badCount)}@paayh.com`, {
        optOutAction: "force",
      });
      expect(res.status, `Edge bad rpc count=${JSON.stringify(badCount)}`).toBe(500);
      expect(mBadRpc.userUpdates.some((u) => "referred_by" in u.filters)).toBe(false);
    }
  });

  it("Edge _shared/rateLimit delEdgeRedisKeys chunks 500+ keys into bounded <=200 single-key DEL pipelines", async () => {
    const pipelineBatches: Array<Array<Array<string | number>>> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "[]")) as Array<Array<string | number>>;
      pipelineBatches.push(body);
      return new Response(JSON.stringify(body.map(() => ({ result: 1 }))), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const absPath = path.join(process.cwd(), "supabase/functions/_shared/rateLimit.ts");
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
      const fn = new Function("require", "module", "exports", "Deno", transpiled);
      fn(
        (s: string) => {
          throw new Error(`Unexpected import: ${s}`);
        },
        mod,
        mod.exports,
        {
          env: {
            get: (k: string) =>
              k === "UPSTASH_REDIS_REST_URL"
                ? "https://redis.example.test"
                : k === "UPSTASH_REDIS_REST_TOKEN"
                ? "tok"
                : "",
          },
        }
      );

      const delEdgeRedisKeys = mod.exports.delEdgeRedisKeys as (keys: string[]) => Promise<void>;
      const inputKeys = Array.from({ length: 450 }, (_, i) => `agent:edge:u${i}@paayh.com`);
      inputKeys.push("agent:edge:u0@paayh.com", ""); // duplicate + empty must be deduped/ignored
      await delEdgeRedisKeys(inputKeys);

      expect(pipelineBatches).toHaveLength(3); // 200 + 200 + 50
      expect(pipelineBatches.map((b) => b.length)).toEqual([200, 200, 50]);
      for (const batch of pipelineBatches) {
        for (const cmd of batch) {
          expect(cmd[0]).toBe("DEL");
          expect(cmd).toHaveLength(2);
        }
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Web force invalidates up to 500 downlines even when >500 cleared, rejects invalid RPC counts, checks upRow error, invalidates caches on users.update error, and sets opt_out_requested_at", async () => {
    const redisDelArgs: string[][] = [];
    const refUpdates: Array<Record<string, unknown>> = [];
    let rpcReturn: unknown = 0;
    let upRowError: { message: string } | null = null;
    let usersUpdError: { message: string } | null = null;
    const batchRows = Array.from({ length: 505 }, (_, i) => ({ referee_email: `dl${i}@paayh.com` }));
    let selCalled = false;

    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: vi.fn(async (...args: string[]) => {
          redisDelArgs.push(args);
          return 1;
        }),
        set: vi.fn(async () => "OK"),
        srem: vi.fn(async () => 1),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ data: rpcReturn, error: null })),
        from: vi.fn((table: string) => {
          let mode: "select" | "update" = "select";
          let payload: Record<string, unknown> = {};
          const chain: Record<string, unknown> = {};
          chain.select = vi.fn(() => {
            mode = "select";
            return chain;
          });
          chain.update = vi.fn((p: Record<string, unknown>) => {
            mode = "update";
            payload = p;
            return chain;
          });
          chain.eq = vi.fn(() => chain);
          chain.neq = vi.fn(() => chain);
          chain.in = vi.fn(async () => {
            if (table === "referrals") refUpdates.push(payload);
            return { error: null };
          });
          chain.maybeSingle = vi.fn(async () => ({
            data: upRowError ? null : { referrer_email: "up@paayh.com" },
            error: upRowError,
          }));
          chain.limit = vi.fn(async () => {
            if (table === "referrals" && mode === "select" && !selCalled) {
              selCalled = true;
              return { data: batchRows, error: null };
            }
            return { data: [], error: null };
          });
          chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
            if (table === "referrals" && mode === "update") {
              refUpdates.push(payload);
              return Promise.resolve({ error: null }).then(resolve, reject);
            }
            if (table === "users" && mode === "update") {
              return Promise.resolve({ error: usersUpdError }).then(resolve, reject);
            }
            return Promise.resolve({ error: null }).then(resolve, reject);
          };
          return chain;
        }),
      },
    }));

    const { handleAgentOptOut } = await import("../agent/agentOptOut");

    // >500 downlines still invalidate first 500 via invalidateAgentCaches and set opt_out_requested_at
    const okRes = await handleAgentOptOut({ actorEmail: "big@paayh.com", action: "force" });
    expect(okRes.success).toBe(true);
    expect(refUpdates.length).toBeGreaterThanOrEqual(2);
    for (const upd of refUpdates) {
      expect(typeof upd.opt_out_requested_at).toBe("string");
    }
    const flatDeleted = redisDelArgs.flat();
    expect(flatDeleted).toContain("agent:upline_fast:dl0@paayh.com");
    expect(flatDeleted).toContain("agent:upline_fast:dl499@paayh.com");
    expect(flatDeleted).not.toContain("agent:upline_fast:dl500@paayh.com");

    // Invalid RPC return value (null) -> 500
    rpcReturn = null;
    selCalled = false;
    const nullRes = await handleAgentOptOut({ actorEmail: "big@paayh.com", action: "force" });
    expect(nullRes.success).toBe(false);
    expect(nullRes.statusCode).toBe(500);

    // Invalid RPC return value (boolean true) -> 500
    rpcReturn = true;
    const boolRes = await handleAgentOptOut({ actorEmail: "big@paayh.com", action: "force" });
    expect(boolRes.success).toBe(false);
    expect(boolRes.statusCode).toBe(500);

    // users.update error -> 500 AND still invalidates actor/upline cache
    rpcReturn = 0;
    usersUpdError = { message: "db write fail" };
    redisDelArgs.length = 0;
    const userErrRes = await handleAgentOptOut({ actorEmail: "big@paayh.com", action: "force" });
    expect(userErrRes.success).toBe(false);
    expect(userErrRes.statusCode).toBe(500);
    expect(redisDelArgs.flat()).toContain("agent:upline_fast:big@paayh.com");
    expect(redisDelArgs.flat()).toContain("agent:upline_fast:up@paayh.com");

    // upRow select error -> 500
    usersUpdError = null;
    upRowError = { message: "db read fail" };
    const selErrRes = await handleAgentOptOut({ actorEmail: "big@paayh.com", action: "force" });
    expect(selErrRes.success).toBe(false);
    expect(selErrRes.statusCode).toBe(500);
  });

  it("POST /api/agent forwards removedCount and hasMore on force opt-out", async () => {
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "agent@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
      getTrustedClientIp: vi.fn(() => "203.0.113.1"),
    }));
    vi.doMock("@/lib/agentSystem", () => ({
      getAgentNetworkData: vi.fn(async () => ({
        isAgent: false,
        invites: [],
        uplineAgent: null,
      })),
      registerUserAsAgent: vi.fn(),
      bindUserToAgentByCode: vi.fn(),
      handleAgentOptOut: vi.fn(async () => ({
        success: true,
        message: "Opted out.",
        removedCount: 10000,
        hasMore: true,
      })),
      checkIsUserAgent: vi.fn(),
      checkAgencyStatusChangeRateLimit: vi.fn(async () => ({ allowed: true })),
      recordAgencyStatusChange: vi.fn(async () => {}),
    }));

    const { NextRequest } = await import("next/server");
    const { POST } = await import("../../app/api/agent/route");
    const req = new NextRequest("http://localhost/api/agent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "opt_out", optOutAction: "force" }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.removedCount).toBe(10000);
    expect(json.hasMore).toBe(true);
  });
});
