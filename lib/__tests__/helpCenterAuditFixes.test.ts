import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { helpSchema } from "../validationSchemas";

const ROOT = process.cwd();
const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u;

function readRepo(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function loadEdgeModule(relPath: string, mocks: Record<string, Record<string, unknown>> = {}) {
  const absPath = path.join(ROOT, relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;

  let capturedHandler: ((req: Request) => Promise<Response>) | null = null;
  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(
    (id: string) => {
      if (id === "https://deno.land/std@0.224.0/http/server.ts") {
        return {
          serve: (h: (req: Request) => Promise<Response>) => {
            capturedHandler = h;
          },
        };
      }
      if (id in mocks) return mocks[id];
      throw new Error(`Unexpected import in ${relPath}: ${id}`);
    },
    mod,
    mod.exports,
    {
      env: {
        get: (k: string) =>
          k === "SUPABASE_URL"
            ? "https://example.supabase.co"
            : k === "SUPABASE_SERVICE_ROLE_KEY"
            ? "svc-key"
            : undefined,
      },
    }
  );
  return {
    exports: mod.exports,
    handler: capturedHandler as ((req: Request) => Promise<Response>) | null,
  };
}

function makeChain(result: { data?: any; count?: number | null; error?: any } = { data: [], error: null }) {
  const c: any = {
    select: vi.fn(() => c),
    insert: vi.fn(() => c),
    update: vi.fn(() => c),
    delete: vi.fn(() => c),
    eq: vi.fn(() => c),
    neq: vi.fn(() => c),
    is: vi.fn(() => c),
    in: vi.fn(() => c),
    gte: vi.fn(() => c),
    lte: vi.fn(() => c),
    lt: vi.fn(() => c),
    not: vi.fn(() => c),
    or: vi.fn(() => c),
    order: vi.fn(() => c),
    limit: vi.fn(() => c),
    range: vi.fn(async () => result),
    maybeSingle: vi.fn(async () => result),
    single: vi.fn(async () => result),
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return c;
}

describe("Help Center end-to-end audit fixes", () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("Finding 1: Edge accountBlock classifies accountState and user-action allows temp_blocked/perm_banned/USER_FROZEN appeals only on Help Center actions", async () => {
    const accountBlockMod = loadEdgeModule("supabase/functions/_shared/accountBlock.ts", {
      "./rateLimit.ts": {
        isUpstashQuotaCircuitOpen: () => false,
        isUpstashQuotaErrorMessage: () => false,
        tripUpstashQuotaCircuit: () => {},
      },
    }).exports;

    const fakeSupa = { from: vi.fn(() => makeChain()) };
    expect(
      (await accountBlockMod.evaluateAccountBlockRows(fakeSupa, { reason: "perm_banned" }, null))
        .accountState
    ).toBe("perm_banned");
    expect(
      (await accountBlockMod.evaluateAccountBlockRows(fakeSupa, { reason: "user_deactivated" }, null))
        .accountState
    ).toBe("deactivated");
    expect(
      (
        await accountBlockMod.evaluateAccountBlockRows(fakeSupa, null, {
          id: UUID_1,
          ad_account_status: "suspended",
          suspended_until: new Date(Date.now() + 86_400_000).toISOString(),
        })
      ).accountState
    ).toBe("temp_blocked");
    expect(
      (await accountBlockMod.evaluateAccountBlockRows(fakeSupa, null, { ad_account_status: "active" }))
        .accountState
    ).toBe("active");

    let mockBlockStatus: Record<string, any> = { blocked: false, accountState: "active" };
    let mockSecGuard: Record<string, any> = { allowed: true, statusCode: 200 };
    const createTicketSpy = vi.fn(
      async () => new Response(JSON.stringify({ success: true }), { status: 201 })
    );
    const updateProfileSpy = vi.fn(
      async () => new Response(JSON.stringify({ success: true }), { status: 200 })
    );

    const { handler } = loadEdgeModule("supabase/functions/user-action/index.ts", {
      "https://esm.sh/@supabase/supabase-js@2": { createClient: () => ({}) },
      "../_shared/auth.ts": {
        checkAccountBlockedEdge: async () => mockBlockStatus,
        getVerifiedUserIdentity: async () => ({ email: "user@example.com", iatMs: Date.now() }),
        invalidateEdgeAuthCacheForUser: () => {},
      },
      "../_shared/cors.ts": {
        errorResponse: (error: string, status: number, extra?: Record<string, unknown>) =>
          new Response(JSON.stringify({ error, ...(extra || {}) }), { status }),
        handleCorsOptions: () => new Response(null, { status: 204 }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status }),
        withCors: (r: Response) => r,
      },
      "../_shared/rateLimit.ts": {
        checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
        upstashPipeline: async () => [],
      },
      "../_shared/securityControls.ts": {
        checkEdgeSecurityControls: async () => mockSecGuard,
      },
      "../_shared/walletPin.ts": { recordLocalWalletRevocationEdge: () => {} },
      "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: () => {} },
      "./agent.ts": {},
      "./deactivation.ts": {},
      "./monetization.ts": {},
      "./notificationsStatement.ts": {},
      "./pin.ts": {},
      "./syncState.ts": {},
      "./sessions.ts": {},
      "./sessionHistory.ts": {},
      "./monetizeAnalytics.ts": {},
      "./languageRequests.ts": {},
      "./helpCenter.ts": {
        handleCreateHelpTicketEdge: createTicketSpy,
        handleGetHelpTicketDetailEdge: createTicketSpy,
        handleGetHelpTicketsEdge: createTicketSpy,
        handleReopenHelpTicketEdge: createTicketSpy,
        handleReplyHelpTicketEdge: createTicketSpy,
      },
      "./profile.ts": { handleUpdateProfile: updateProfileSpy },
    });

    const post = (body: Record<string, unknown>) =>
      handler!(
        new Request("https://example.supabase.co/functions/v1/user-action", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      );

    // perm_banned and temp_blocked can submit Help Center appeals, NOT update_profile
    mockBlockStatus = { blocked: true, accountState: "perm_banned", blockType: "permanent" };
    expect((await post({ action: "create_help_ticket" })).status).toBe(201);
    expect((await post({ action: "update_profile" })).status).toBe(403);

    mockBlockStatus = { blocked: true, accountState: "temp_blocked", blockType: "temporary" };
    expect((await post({ action: "reply_help_ticket" })).status).toBe(201);

    // deactivated and unavailable status (missing accountState) remain blocked
    mockBlockStatus = { blocked: true, accountState: "deactivated", blockType: "permanent" };
    expect((await post({ action: "create_help_ticket" })).status).toBe(403);

    mockBlockStatus = {
      blocked: true,
      blockType: "temporary",
      reason: "account_status_unavailable",
    };
    expect((await post({ action: "get_help_tickets" })).status).toBe(403);

    // USER_FROZEN allows Help Center appeals; READONLY_LOCKDOWN stays blocked
    mockBlockStatus = { blocked: false, accountState: "active" };
    mockSecGuard = { allowed: false, statusCode: 403, code: "USER_FROZEN", error: "Frozen" };
    expect((await post({ action: "create_help_ticket" })).status).toBe(201);
    expect((await post({ action: "update_profile" })).status).toBe(403);

    mockSecGuard = { allowed: false, statusCode: 503, code: "READONLY_LOCKDOWN", error: "Locked" };
    expect((await post({ action: "create_help_ticket" })).status).toBe(503);
  });

  it("Finding 2: Admin delete snapshots help_ticket_events into recovery_trash.related_rows and aborts on events read failure", async () => {
    const archiveMock = vi.fn(async () => "batch-123");
    let eventsError: any = null;
    const sampleEvent = { id: UUID_2, ticket_id: UUID_1, message: "Full thread message", is_internal: true };

    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === "help_ticket_events") {
          return makeChain(eventsError ? { data: null, error: eventsError } : { data: [sampleEvent], error: null });
        }
        const c = makeChain({
          data: { id: UUID_1, user_email: "alice@example.com", subject: "Help", status: "open" },
          error: null,
        });
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/services/recoveryService", () => ({
      archiveRowsToRecoveryTrash: archiveMock,
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
    }));

    const { POST } = await import("../../app/api/admin/help-tickets/route");

    const okRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "delete", ticketId: UUID_1 }),
      })
    );
    expect(okRes.status).toBe(200);
    expect(archiveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceTable: "help_tickets",
        relatedRowsBySourceId: {
          [UUID_1]: [{ table: "help_ticket_events", rows: [sampleEvent] }],
        },
      })
    );

    // Non-schema DB error while snapshotting events aborts deletion (500)
    archiveMock.mockClear();
    eventsError = { code: "57014", message: "timeout" };
    const failRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "delete", ticketId: UUID_1 }),
      })
    );
    expect(failRes.status).toBe(500);
    expect(archiveMock).not.toHaveBeenCalled();

    // Missing table compatibility error (42P01) still deletes after archiving parent
    eventsError = { code: "42P01", message: "relation help_ticket_events does not exist" };
    const compatRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "delete", ticketId: UUID_1 }),
      })
    );
    expect(compatRes.status).toBe(200);
    expect(archiveMock).toHaveBeenCalledWith(
      expect.objectContaining({ relatedRowsBySourceId: undefined })
    );
  });

  it("Finding 3 & 9: Web and Edge return 503 on pre-migration reply fallback, enforce HELP_CATEGORIES, use 86400s create rate limit, and return historyAvailable", async () => {
    const rlCalls: Array<Record<string, any>> = [];
    const webUpdateSpy = vi.fn();
    const mockDb = {
      rpc: vi.fn(async () => ({
        data: null,
        error: { code: "42883", message: "function missing" },
      })),
      from: vi.fn((table: string) => {
        if (table === "help_tickets") {
          const c = makeChain({
            data: {
              id: UUID_1,
              user_email: "alice@example.com",
              status: "open",
              subject: "Test",
              message: "Long enough message body here.",
              created_at: "2026-12-28T10:00:00.000Z",
            },
            error: null,
          });
          c.update = webUpdateSpy;
          return c;
        }
        return makeChain({ data: null, error: { code: "42P01", message: "missing" } });
      }),
    };

    const getAuthMock = vi.fn(async () => "alice@example.com");
    vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: getAuthMock }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async (_req: any, cfg: any) => {
        rlCalls.push(cfg);
        return { allowed: true };
      }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
    }));

    const { POST, PATCH } = await import("../../app/api/helpcenter/route");

    // Web passes allowBlocked: true and rejects arbitrary category
    const badCat = await POST(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          category: "Payments",
          subject: "Invalid category",
          message: "Trying to submit an unsupported category name.",
          username: "<script>alert(1)</script>",
        }),
      })
    );
    expect(badCat.status).toBe(400);
    expect(getAuthMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ allowBlocked: true })
    );
    expect(rlCalls.find((c) => c.identifierPrefix === "helpcenter_post_user")?.windowSeconds).toBe(86400);

    // Web rejects disallowed markup in username even with valid category
    const badHandle = await POST(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          category: "Payment / Earnings",
          subject: "Valid subject",
          message: "Trying to submit markup inside the username handle.",
          email: "<script>alert(1)</script>",
        }),
      })
    );
    expect(badHandle.status).toBe(400);

    // Web pre-migration reply fallback returns 503 and does NOT mutate status
    const repRes = await PATCH(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reply", ticketId: UUID_1, message: "Please do not drop this!" }),
      })
    );
    expect(repRes.status).toBe(503);
    expect(webUpdateSpy).not.toHaveBeenCalled();

    // Edge parity checks
    const edgeRlCalls: Array<any[]> = [];
    const edgeMod = loadEdgeModule("supabase/functions/user-action/helpCenter.ts", {
      "../_shared/cors.ts": {
        errorResponse: (error: string, status: number) =>
          new Response(JSON.stringify({ error }), { status }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status }),
      },
      "../_shared/rateLimit.ts": {
        checkEdgeRateLimit: async (...args: any[]) => {
          edgeRlCalls.push(args);
          return { allowed: true, retryAfter: 0 };
        },
        upstashPipeline: async () => [],
      },
    }).exports;

    const edgeUpdateSpy = vi.fn();
    const edgeSupa = {
      rpc: async () => ({ data: null, error: { code: "42883", message: "missing" } }),
      from: (table: string) => {
        if (table === "help_ticket_events") {
          return makeChain({ data: null, error: { code: "42P01", message: "missing" } });
        }
        const c = makeChain({
          data: {
            id: UUID_1,
            user_email: "alice@example.com",
            status: "open",
            category: "Bug Report",
            subject: "Edge",
            message: "Edge message with enough length.",
            created_at: "2026-12-28T10:00:00.000Z",
          },
          error: null,
        });
        c.update = edgeUpdateSpy;
        return c;
      },
    };

    const edgeDet = await edgeMod.handleGetHelpTicketDetailEdge(edgeSupa, "alice@example.com", {
      ticketId: UUID_1,
    });
    expect((await edgeDet.json()).historyAvailable).toBe(false);

    const edgeBadCat = await edgeMod.handleCreateHelpTicketEdge(
      edgeSupa,
      "alice@example.com",
      new Request("https://example.supabase.co/functions/v1/user-action", { method: "POST" }),
      {
        category: "Arbitrary",
        subject: "Bad category",
        message: "Submitting an arbitrary category on Edge.",
      }
    );
    expect(edgeBadCat.status).toBe(400);
    expect(edgeRlCalls.find((c) => c[0].startsWith("helpcenter:create:"))?.[2]).toBe(86400);

    const edgeReply = await edgeMod.handleReplyHelpTicketEdge(edgeSupa, "alice@example.com", {
      ticketId: UUID_1,
      message: "Must not be dropped!",
    });
    expect(edgeReply.status).toBe(503);
    expect(edgeUpdateSpy).not.toHaveBeenCalled();

    // Whitespace-padded short inputs fail client Zod validation
    expect(
      helpSchema.safeParse({
        name: "Alice",
        email: "alice@example.com",
        category: "Bug Report",
        subject: "  ab  ",
        message: "Valid message longer than twenty characters.",
      }).success
    ).toBe(false);
    expect(
      helpSchema.safeParse({
        name: "Alice",
        email: "alice@example.com",
        category: "Bug Report",
        subject: "Valid subject",
        message: "     too short     ",
      }).success
    ).toBe(false);
  });

  it("Findings 5, 6, 7 & 10: Admin GET fixes estimated hasMore, legacy SUP-8hex search, degraded status count caching, note clearing, and bulk_update", async () => {
    const kv = new Map<string, string>();
    const orCalls: string[] = [];
    const eqCalls: Array<[string, any]> = [];
    const rpcMock = vi.fn();

    const rowsEleven = Array.from({ length: 11 }, (_, i) => ({
      id: `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`,
      user_email: "alice@example.com",
      category: "Bug Report",
      subject: `Ticket ${i}`,
      message: "Detailed complaint body.",
      status: "open",
      created_at: new Date(Date.UTC(2026, 11, 28, 10, 0, 100 - i)).toISOString(),
    }));

    const mockDb = {
      rpc: rpcMock,
      from: vi.fn((table: string) => {
        if (table === "admin_roles") {
          return makeChain({
            data: [{ email: "ops@paayh.com", role: "L3_FINANCE_RISK", is_active: true }],
            error: null,
          });
        }
        const c = makeChain({ data: rowsEleven, count: 0, error: null });
        c.or = vi.fn((expr: string) => {
          orCalls.push(expr);
          return c;
        });
        c.eq = vi.fn((col: string, val: any) => {
          eqCalls.push([col, val]);
          return c;
        });
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          kv.delete(k);
          return 1;
        }),
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
      },
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
    }));

    const { GET, POST } = await import("../../app/api/admin/help-tickets/route");

    // Non-cursor hasMore is true even when Postgres estimated count is 0, and degraded counts are NOT cached
    rpcMock.mockResolvedValueOnce({
      data: { open: 0, total: 99, degraded: true, source: "estimate_uninitialized" },
      error: null,
    });
    const listRes = await GET(
      new NextRequest(
        "https://paayh.com/api/admin/help-tickets?page=0&limit=10&counts=true&includeAssignees=true&assignee=me"
      )
    );
    const listJson = await listRes.json();
    expect(listRes.status).toBe(200);
    expect(listJson.tickets).toHaveLength(10);
    expect(listJson.hasMore).toBe(true);
    expect(listJson.count).toBeGreaterThanOrEqual(11);
    expect(listJson.assignableAdmins).toEqual(["admin@paayh.com", "ops@paayh.com"]);
    expect(eqCalls).toContainEqual(["assigned_admin_email", "admin@paayh.com"]);
    expect(kv.has("admin:tickets:counts:v1")).toBe(false);

    // Legacy SUP-<8-hex> search uses bounded UUID PK range scan for reference_code IS NULL
    await GET(new NextRequest("https://paayh.com/api/admin/help-tickets?search=SUP-11111111"));
    expect(orCalls).toContain(
      "reference_code.eq.SUP-11111111,and(reference_code.is.null,id.gte.11111111-0000-0000-0000-000000000000,id.lte.11111111-ffff-ffff-ffff-ffffffffffff)"
    );

    // Clearing resolution_note sends "" (not null) to update_help_ticket_status_atomic
    rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        statusChanged: false,
        ticket: { id: UUID_1, user_email: "alice@example.com", status: "open", resolution_note: null },
      },
      error: null,
    });
    const clearRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "update_status", ticketId: UUID_1, resolutionNote: "" }),
      })
    );
    expect(clearRes.status).toBe(200);
    expect(rpcMock).toHaveBeenLastCalledWith(
      "update_help_ticket_status_atomic",
      expect.objectContaining({ p_resolution_note: "" })
    );

    // Bulk update validates cap and reports partial failure cleanly
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "bulk_update", ticketIds: [], status: "resolved" }),
          })
        )
      ).status
    ).toBe(400);

    rpcMock
      .mockResolvedValueOnce({
        data: { success: true, statusChanged: true, ticket: { id: UUID_1, user_email: "a@x.com", subject: "S1" } },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { success: false, code: "NOT_FOUND" },
        error: null,
      });
    const bulkRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1, UUID_2],
          status: "in_progress",
          assignedAdminEmail: "ops@paayh.com",
        }),
      })
    );
    const bulkJson = await bulkRes.json();
    expect(bulkRes.status).toBe(200);
    expect(bulkJson.updatedCount).toBe(1);
    expect(bulkJson.failedCount).toBe(1);
    expect(bulkJson.failedIds).toEqual([UUID_2]);
  });

  it("Forward SQL migrations, recoveryService, HelpCenter, and AdminHelpCenterTab preserve contracts and design constraints", () => {
    const fixSql = readRepo("supabase/migrations/20261229060000_help_center_fixes_and_recovery.sql");
    expect(fixSql).toContain("'help_ticket_events'");
    expect(fixSql).toContain("estimate_uninitialized");
    expect(fixSql).toContain("WHEN v_actor <> 'user' AND p_resolution_note IS NOT NULL THEN v_note");
    expect(fixSql).toContain("v_note IS DISTINCT FROM v_old_note");
    expect(fixSql).toContain("<= 50000");
    expect(fixSql).toContain("related_rows");
    expect(fixSql).toContain("HAVING COUNT(*) > 0");
    expect(fixSql).toContain("rejoined_at IS NULL OR lower(btrim(COALESCE(du.reason, ''))) IN ('admin_perm_banned', 'perm_banned', 'banned')");

    const idxSql = readRepo("supabase/migrations/20261229060100_help_center_assignee_concurrent_index.sql");
    expect(idxSql).toContain("CONCURRENTLY");
    expect(idxSql).not.toMatch(/\bBEGIN\s*;/i);

    const recoverySrc = readRepo("lib/services/recoveryService.ts");
    expect(recoverySrc).toContain('"help_ticket_events"');

    const userHelp = readRepo("components/HelpCenter/page.tsx");
    expect(userHelp).not.toContain('"@member"');
    expect(userHelp).toContain('params.get("subject")');
    expect(userHelp).toContain("encodeURIComponent(loginReturnTo)");
    expect(userHelp).toContain("Retry ad report");
    expect(userHelp).toContain("if (!reportRes.ok)");
    expect(userHelp).toContain("!adReportFailed && typeof window !== \"undefined\"");

    const adminTab = readRepo("components/AdminDashboardClient/AdminHelpCenterTab.tsx");
    expect(adminTab).toContain("!usingFilter && !hasSearch");
    expect(adminTab).toContain("paayh:admin-refresh");
    expect(adminTab).toContain("bulk_update");
    expect(adminTab).toContain("Send &amp; Resolve");
    expect(adminTab).toContain("Assign to me");
    expect(adminTab).toContain("Clear note");
    expect(adminTab).toContain("REPLY_MACROS");
    expect(EMOJI_RE.test(adminTab)).toBe(false);
    expect(adminTab).not.toMatch(/\bShield(Check|Alert|Off)?\b/);
    expect(adminTab).not.toMatch(/#10b981|#22c55e|liveDot|bg-green/i);
  });

  it("Finding 1 (Web): getAuthenticatedEmail allows perm_banned/temp_blocked only when allowBlocked=true and still blocks deactivated & revoked sessions", async () => {
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/services/recoveryService");
    vi.resetModules();

    let mockAuthStatus: Record<string, any> = {
      state: "perm_banned",
      blocked: true,
      blockType: "permanent",
      reason: "policy",
    };
    let mockRevokedBefore: string | null = null;
    const markOnlineSpy = vi.fn();

    vi.doMock("@/lib/auth0", () => ({
      auth0: {
        getSession: vi.fn(async () => ({
          user: {
            email: "banned@example.com",
            email_verified: true,
            loginAt: Date.now() - 10_000,
          },
        })),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      isRedisReady: () => true,
      default: {
        get: vi.fn(async (k: string) => {
          if (k.startsWith("revoked_before:")) return mockRevokedBefore;
          if (k.startsWith("auth:status:")) return JSON.stringify(mockAuthStatus);
          return null;
        }),
        pipeline: () => {
          const ops: string[] = [];
          const p = {
            get: (k: string) => {
              ops.push(k);
              return p;
            },
            exec: async () =>
              ops.map((k) => {
                if (k.startsWith("revoked_before:")) return [null, mockRevokedBefore];
                if (k.startsWith("auth:status:")) return [null, JSON.stringify(mockAuthStatus)];
                return [null, null];
              }),
          };
          return p;
        },
        del: vi.fn(async () => 1),
        set: vi.fn(async () => "OK"),
      },
    }));
    vi.doMock("@/lib/security/deviceSessions", () => ({
      getDeviceIdCandidatesFromRequest: () => ({ deviceIds: [], invalidCookie: false }),
      isDeviceSessionRevoked: vi.fn(async () => false),
      recordActiveDeviceSession: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      markUserOnline: markOnlineSpy,
      recordSecuritySignal: vi.fn(),
      checkAndRecordSessionGeoJump: vi.fn(async () => {}),
      trackAdminFingerprint: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => makeChain({ data: null, error: null })) },
      supabaseReadOnly: { from: vi.fn(() => makeChain({ data: null, error: null })) },
    }));

    const { getAuthenticatedEmail } = await import("../authHelper");
    const req = new NextRequest("https://paayh.com/api/helpcenter");

    // Default (allowBlocked omitted/false) still rejects perm_banned
    expect(await getAuthenticatedEmail(req)).toBeNull();
    // allowBlocked: true allows perm_banned appeal without marking user online
    expect(await getAuthenticatedEmail(req, { allowBlocked: true })).toBe("banned@example.com");
    await new Promise((r) => setTimeout(r, 20));
    expect(markOnlineSpy).not.toHaveBeenCalled();

    // temp_blocked also allowed with allowBlocked: true
    vi.resetModules();
    mockAuthStatus = {
      state: "temp_blocked",
      blocked: true,
      blockType: "temporary",
      blockedUntil: new Date(Date.now() + 86_400_000).toISOString(),
    };
    const mod2 = await import("../authHelper");
    expect(await mod2.getAuthenticatedEmail(req, { allowBlocked: true })).toBe("banned@example.com");

    // deactivated stays rejected even when allowBlocked: true
    vi.resetModules();
    mockAuthStatus = { state: "deactivated", blocked: false };
    const mod3 = await import("../authHelper");
    expect(await mod3.getAuthenticatedEmail(req, { allowBlocked: true })).toBeNull();

    // Revoked session stays rejected even when allowBlocked: true
    vi.resetModules();
    mockAuthStatus = { state: "perm_banned", blocked: true, blockType: "permanent" };
    mockRevokedBefore = String(Date.now());
    const mod4 = await import("../authHelper");
    expect(await mod4.getAuthenticatedEmail(req, { allowBlocked: true })).toBeNull();
  });

  it("Final audit hardening: statusCounts null not cached, pre-migration resolutionNote returns 503, bulk_update supports resolutionNote & skips duplicate fallback notifications, recovery busts Help Center caches, Edge deactivation deletes help_tickets, and Admin efficiency UI", async () => {
    const kv = new Map<string, string>();
    const rpcMock = vi.fn();
    const notificationsInserted: any[] = [];
    let updateErrQueue: Array<any> = [];
    let existingTicketStatus = "open";

    const mockDb = {
      rpc: rpcMock,
      from: vi.fn((table: string) => {
        if (table === "notifications") {
          return {
            insert: vi.fn(async (row: any) => {
              notificationsInserted.push(row);
              return { error: null };
            }),
          };
        }
        const c = makeChain({
          data: { id: UUID_1, user_email: "alice@example.com", subject: "Help", status: existingTicketStatus },
          error: null,
        });
        c.update = vi.fn(() => {
          const err = updateErrQueue.shift() ?? null;
          return makeChain({
            data: err ? null : { id: UUID_1, user_email: "alice@example.com", subject: "Help" },
            error: err,
          });
        });
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          kv.delete(k);
          return 1;
        }),
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
      },
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
    }));

    const { GET, POST } = await import("../../app/api/admin/help-tickets/route");

    // 1. Failed statusCounts RPC must NOT cache statusCounts: null in page cache
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "57014", message: "timeout" } });
    const cntRes = await GET(
      new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10&counts=true")
    );
    expect(cntRes.status).toBe(200);
    expect(Array.from(kv.keys()).some((k) => k.startsWith("admin:tickets:page:"))).toBe(false);

    // 2. Pre-migration update_status with ONLY resolutionNote returns 503 instead of silent 200
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    updateErrQueue = [{ code: "42703", message: "column resolution_note does not exist" }];
    const noteOnlyRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "update_status",
          ticketId: UUID_1,
          resolutionNote: "Should not be silently dropped",
        }),
      })
    );
    expect(noteOnlyRes.status).toBe(503);

    // 3. bulk_update rejects disallowed markup in resolutionNote and forwards valid note
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({
              action: "bulk_update",
              ticketIds: [UUID_1],
              status: "resolved",
              resolutionNote: "<script>alert(1)</script>",
            }),
          })
        )
      ).status
    ).toBe(400);

    rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        statusChanged: true,
        ticket: { id: UUID_1, user_email: "alice@example.com", subject: "Bulk note test" },
      },
      error: null,
    });
    const bulkNoteRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1],
          status: "resolved",
          resolutionNote: "Issue resolved across affected batch.",
        }),
      })
    );
    expect(bulkNoteRes.status).toBe(200);
    expect(rpcMock).toHaveBeenLastCalledWith(
      "update_help_ticket_status_atomic",
      expect.objectContaining({ p_resolution_note: "Issue resolved across affected batch." })
    );

    // 4. bulk_update pre-migration fallback skips duplicate notification when status unchanged
    notificationsInserted.length = 0;
    existingTicketStatus = "resolved";
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const bulkDupRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1],
          status: "resolved",
        }),
      })
    );
    expect(bulkDupRes.status).toBe(200);
    expect(notificationsInserted).toHaveLength(0);

    // 5. Recovery cache bust, Edge deactivation GDPR cleanup, cron comment & Admin efficiency UI
    const recoverySrc = readRepo("lib/services/recoveryService.ts");
    expect(recoverySrc).toContain('tables.has("help_tickets") || tables.has("help_ticket_events")');
    expect(recoverySrc).toContain("invalidateAdminHelpTicketCaches");
    expect(recoverySrc).toContain("invalidateUserHelpTicketCache");

    const edgeDeact = readRepo("supabase/functions/user-action/deactivation.ts");
    expect(edgeDeact).toContain('supabase.from("help_tickets").delete().eq("user_email", cleanEmail)');

    const cronRoute = readRepo("app/api/cron/database-cleanup/route.ts");
    expect(cronRoute).toContain("365 days");
    expect(cronRoute).not.toMatch(/Purge resolved help tickets older than 24 hours/i);

    const adminTab = readRepo("components/AdminDashboardClient/AdminHelpCenterTab.tsx");
    expect(adminTab).toContain("useMemo(");
    expect(adminTab).toContain("parentStaleRef");
    expect(adminTab).toContain('aria-label="Bulk assignee"');
    expect(adminTab).toContain('aria-label="Bulk resolution note"');
    expect(adminTab).toContain("My Queue");
    expect(adminTab).toContain('aria-label="Quick queue filters"');
    expect(adminTab).toContain("Clear filters");

    const baseMigSql = readRepo("supabase/migrations/20261228140000_help_center_500m_history_and_status.sql");
    expect(baseMigSql).toContain("<= 50000");

    const userHelpSrc = readRepo("components/HelpCenter/page.tsx");
    expect(userHelpSrc).not.toContain("if (seq !== listSeqRef.current && !isAppend) return;");
    expect(userHelpSrc).toContain("setLoadingMore(false);");
  });

  it("Round 2 audit fixes: rejects non-string payload coercion, skips duplicate resolve notifications, handles legacy schema filters & errors", async () => {
    const rpcMock = vi.fn();
    const notificationsInserted: any[] = [];
    const auditEntries: any[] = [];
    let selectErr: any = null;
    let updateErrQueue: any[] = [];
    let existingStatus = "resolved";

    const mockDb = {
      rpc: rpcMock,
      from: vi.fn((table: string) => {
        if (table === "notifications") {
          return {
            insert: vi.fn(async (row: any) => {
              notificationsInserted.push(row);
              return { error: null };
            }),
          };
        }
        if (selectErr) {
          return makeChain({ data: null, error: selectErr });
        }
        const c = makeChain({
          data: { id: UUID_1, user_email: "alice@example.com", subject: "Dup test", status: existingStatus },
          error: null,
        });
        c.update = vi.fn(() => {
          const err = updateErrQueue.shift() ?? null;
          return makeChain({
            data: err ? null : { id: UUID_1, user_email: "alice@example.com", subject: "Dup test" },
            error: err,
          });
        });
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
      },
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async (e: any) => {
        auditEntries.push(e);
        return { ok: true };
      }),
    }));

    const { GET, POST } = await import("../../app/api/admin/help-tickets/route");

    // 1. Non-string assignedAdminEmail / resolutionNote rejected with 400 (no silent unassign/note wipe)
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "bulk_update", ticketIds: [UUID_1], assignedAdminEmail: 123 }),
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "update_status", ticketId: UUID_1, resolutionNote: 999 }),
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await POST(
          new NextRequest("https://paayh.com/api/admin/help-tickets", {
            method: "POST",
            body: JSON.stringify({ action: "resolve", ticketId: UUID_1, resolutionNote: { bad: true } }),
          })
        )
      ).status
    ).toBe(400);

    // 2. Duplicate resolve on RPC (statusChanged: false) skips duplicate user notification
    rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        statusChanged: false,
        ticket: { id: UUID_1, user_email: "alice@example.com", subject: "Dup test", status: "resolved" },
      },
      error: null,
    });
    const dupResolveRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "resolve", ticketId: UUID_1 }),
      })
    );
    expect(dupResolveRes.status).toBe(200);
    expect(notificationsInserted).toHaveLength(0);

    // 3. Fallback resolve with missing resolution_note column omits unsaved note from notification & flags resolutionNoteSaved: false
    existingStatus = "open";
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    updateErrQueue = [{ code: "42703", message: "column resolution_note does not exist" }];
    const legacyResolveRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "resolve", ticketId: UUID_1, resolutionNote: "Will not persist" }),
      })
    );
    const legacyResolveJson = await legacyResolveRes.json();
    expect(legacyResolveRes.status).toBe(200);
    expect(legacyResolveJson.resolutionNoteSaved).toBe(false);
    expect(notificationsInserted).toHaveLength(1);
    expect(notificationsInserted[0].message).not.toContain("Will not persist");

    // 4. bulk_update returns 503 when every ticket failed due to pre-migration schema & logs noteLength on success
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const bulk503 = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "bulk_update", ticketIds: [UUID_1], priority: "high" }),
      })
    );
    expect(bulk503.status).toBe(503);

    rpcMock.mockResolvedValueOnce({
      data: {
        success: true,
        statusChanged: false,
        ticket: { id: UUID_1, user_email: "alice@example.com", subject: "Dup test", status: "resolved" },
      },
      error: null,
    });
    const bulkAuditRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1],
          resolutionNote: "Short note",
        }),
      })
    );
    expect(bulkAuditRes.status).toBe(200);
    expect(auditEntries.at(-1).newState.noteLength).toBe(10);

    // 5. update_status pre-migration fallback returns 500 (not 404) on DB select error
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    selectErr = { code: "57014", message: "statement timeout" };
    const updErrRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "update_status", ticketId: UUID_1, status: "open" }),
      })
    );
    expect(updErrRes.status).toBe(500);

    // 6. GET with priority/assignee filter on pre-migration schema returns 503 instead of ignoring filter
    selectErr = { code: "42703", message: "column assigned_admin_email does not exist" };
    const get503 = await GET(
      new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10&assignee=me")
    );
    expect(get503.status).toBe(503);
  });

  it("Round 3 verification fixes: reopen fallback DB error returns 500, status search normalizes spaces/hyphens & cache tokens, bulk_update surfaces schemaUnavailableCount, resolve fallback returns 500 on DB error, and UI warns on resolutionNoteSaved: false", async () => {
    // 1. User PATCH reopen pre-migration fallback: DB error -> 500, missing row -> 404
    let lookupResult: { data: any; error: any } = {
      data: null,
      error: { code: "57014", message: "statement timeout" },
    };
    const userDb = {
      rpc: vi.fn(async () => ({
        data: null,
        error: { code: "42883", message: "function update_help_ticket_status_atomic does not exist" },
      })),
      from: vi.fn(() => makeChain(lookupResult)),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "alice@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: userDb, supabaseReadOnly: userDb }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1) },
    }));

    const { PATCH: userPatch } = await import("../../app/api/helpcenter/route");
    const reopenDbErrRes = await userPatch(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reopen", ticketId: UUID_1 }),
      })
    );
    expect(reopenDbErrRes.status).toBe(500);
    expect((await reopenDbErrRes.json()).error).toBe("Failed to load ticket.");

    lookupResult = { data: null, error: null };
    const reopenMissingRes = await userPatch(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reopen", ticketId: UUID_1 }),
      })
    );
    expect(reopenMissingRes.status).toBe(404);
    expect((await reopenMissingRes.json()).error).toBe("Ticket not found.");

    // 2. Admin GET search & status param normalization + cache key deduplication,
    //    bulk_update partial schemaUnavailableCount, resolve fallback DB error,
    //    and uppercase existing.status notification dedup
    vi.resetModules();
    const kv = new Map<string, string>();
    const eqCalls: Array<[string, any]> = [];
    const notificationsInserted: any[] = [];
    const rpcMock = vi.fn();
    let adminSelectResult: { data: any; count?: number | null; error: any } = {
      data: [],
      count: 0,
      error: null,
    };

    const adminDb = {
      rpc: rpcMock,
      from: vi.fn((table: string) => {
        if (table === "notifications") {
          return {
            insert: vi.fn(async (row: any) => {
              notificationsInserted.push(row);
              return { error: null };
            }),
          };
        }
        const c = makeChain(adminSelectResult);
        c.eq = vi.fn((col: string, val: any) => {
          eqCalls.push([col, val]);
          return c;
        });
        c.update = vi.fn(() => makeChain({ data: { id: UUID_1 }, error: null }));
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: adminDb, supabaseReadOnly: adminDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          kv.delete(k);
          return 1;
        }),
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
      },
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
    }));

    const { GET: adminGet, POST: adminPost } = await import("../../app/api/admin/help-tickets/route");

    // "In Progress" search maps to eq("status", "in_progress") and caches under st:in_progress
    const searchSpaceRes = await adminGet(
      new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10&search=In%20Progress")
    );
    expect(searchSpaceRes.status).toBe(200);
    expect(eqCalls).toContainEqual(["status", "in_progress"]);
    expect(kv.has("admin:tickets:page:v0:0:10:st:in_progress")).toBe(true);

    // "in-progress" hits the exact same normalized cache entry
    const searchHyphenRes = await adminGet(
      new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10&search=in-progress")
    );
    expect(searchHyphenRes.status).toBe(200);
    expect(searchHyphenRes.headers.get("x-cache")).toBe("HIT");

    // status query param also normalizes "In Progress" -> "in_progress"
    eqCalls.length = 0;
    const statusParamRes = await adminGet(
      new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10&status=In%20Progress")
    );
    expect(statusParamRes.status).toBe(200);
    expect(eqCalls).toContainEqual(["status", "in_progress"]);

    // bulk_update partial success with schemaUnavailableCount > 0 surfaces count explicitly
    rpcMock
      .mockResolvedValueOnce({
        data: { success: true, statusChanged: true, ticket: { id: UUID_1, user_email: "a@x.com", subject: "S1" } },
        error: null,
      })
      .mockResolvedValueOnce({
        data: null,
        error: { code: "42883", message: "missing rpc" },
      });
    const partialSchemaRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1, UUID_2],
          priority: "high",
        }),
      })
    );
    const partialSchemaJson = await partialSchemaRes.json();
    expect(partialSchemaRes.status).toBe(200);
    expect(partialSchemaJson.updatedCount).toBe(1);
    expect(partialSchemaJson.failedCount).toBe(1);
    expect(partialSchemaJson.schemaUnavailableCount).toBe(1);

    // bulk_update with 0 updates and mixed non-schema + schema errors returns 500 with detail
    rpcMock
      .mockResolvedValueOnce({ data: null, error: { code: "57014", message: "timeout" } })
      .mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const mixedFailRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1, UUID_2],
          priority: "high",
        }),
      })
    );
    const mixedFailJson = await mixedFailRes.json();
    expect(mixedFailRes.status).toBe(500);
    expect(mixedFailJson.schemaUnavailableCount).toBe(1);
    expect(mixedFailJson.error).toContain("1 requires the latest help center migration");

    // bulk_update allSchemaUnavailable returns 503 with schemaUnavailableCount
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const allSchemaRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1],
          priority: "high",
        }),
      })
    );
    const allSchemaJson = await allSchemaRes.json();
    expect(allSchemaRes.status).toBe(503);
    expect(allSchemaJson.schemaUnavailableCount).toBe(1);

    // update_status pre-migration fallback refuses to silently drop priority/assignee even with status
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const dropPriorityRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "update_status",
          ticketId: UUID_1,
          status: "in_progress",
          priority: "urgent",
        }),
      })
    );
    expect(dropPriorityRes.status).toBe(503);

    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const dropAssigneeRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "update_status",
          ticketId: UUID_1,
          status: "in_progress",
          assignedAdminEmail: "ops@paayh.com",
        }),
      })
    );
    expect(dropAssigneeRes.status).toBe(503);

    // reply pre-migration fallback rejects uppercase "CLOSED" ticket with 400
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    adminSelectResult = {
      data: { id: UUID_1, user_email: "alice@example.com", subject: "Closed", status: "CLOSED" },
      error: null,
    };
    const replyClosedRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "reply", ticketId: UUID_1, replyText: "Should be blocked" }),
      })
    );
    expect(replyClosedRes.status).toBe(400);

    // resolve pre-migration fallback returns 500 (not 404) on DB lookup error
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    adminSelectResult = { data: null, error: { code: "57014", message: "timeout" } };
    const resolveErrRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "resolve", ticketId: UUID_1 }),
      })
    );
    expect(resolveErrRes.status).toBe(500);

    // update_status fallback normalizes existing.status ("RESOLVED") to avoid duplicate notification
    notificationsInserted.length = 0;
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    adminSelectResult = {
      data: { id: UUID_1, user_email: "alice@example.com", subject: "Case test", status: "RESOLVED" },
      error: null,
    };
    const caseDedupRes = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "update_status", ticketId: UUID_1, status: "resolved" }),
      })
    );
    expect(caseDedupRes.status).toBe(200);
    expect(notificationsInserted).toHaveLength(0);

    // 3. UI warnings when resolutionNoteSaved === false or bulk schemaUnavailableCount > 0,
    //    plus draft preservation across reply/refresh and partial bulk failure retries
    const adminTab = readRepo("components/AdminDashboardClient/AdminHelpCenterTab.tsx");
    const loadHistoryStart = adminTab.indexOf("const loadHistory =");
    const resetPagingStart = adminTab.indexOf("const resetPaging =");
    const submitActionStart = adminTab.indexOf("const submitAdminAction =");
    const submitReplyStart = adminTab.indexOf("const submitReplyAndOptionallyTransition =");
    const submitBulkStart = adminTab.indexOf("const submitBulkUpdate =");
    const rowsStart = adminTab.indexOf("const rows = useMemo(");

    const loadHistoryBody = adminTab.slice(loadHistoryStart, resetPagingStart);
    expect(loadHistoryBody).toContain("preserveNoteDraftIdsRef.current.has(ticketId)");
    expect(loadHistoryBody).toContain("if (!preserveNote)");

    const submitActionBody = adminTab.slice(submitActionStart, submitReplyStart);
    expect(submitActionBody).toContain("json?.resolutionNoteSaved === false");
    expect(submitActionBody).toContain("{ preserveNote: noteDropped }");
    expect(submitActionBody).toContain("preserveNoteDraftIdsRef.current.add(ticketId)");
    expect(submitActionBody).toContain("ok: !noteDropped");
    expect(submitActionBody).toContain("resolution note could not be saved");

    const submitReplyBody = adminTab.slice(submitReplyStart, submitBulkStart);
    expect(submitReplyBody.indexOf("const noteDraft =")).toBeLessThan(
      submitReplyBody.indexOf('action: "reply"')
    );
    expect(submitReplyBody).toContain("preserveNote: hasEditedNote || Boolean(afterAction)");
    expect(submitReplyBody).toContain("transJson?.resolutionNoteSaved === false");
    expect(submitReplyBody).toContain("preserveNoteDraftIdsRef.current.add(ticketId)");
    expect(submitReplyBody).toContain("ok: !noteDropped");
    expect(submitReplyBody).toContain("resolution note could not be saved");
    expect(submitReplyBody).toContain("typeof transJson?.status === \"string\"");

    const submitBulkBody = adminTab.slice(submitBulkStart, rowsStart);
    expect(submitBulkBody).toContain("json.schemaUnavailableCount");
    expect(submitBulkBody).toContain('"requires" : "require"');
    expect(submitBulkBody).toContain("latest migration");
    expect(submitBulkBody).toContain("setSelectedIds(failedIdsList)");

    const adminHook = readRepo("components/AdminDashboardClient/useAdminSupportAndNotifications.ts");
    const closeStart = adminHook.indexOf("const handleCloseTicket =");
    const deleteStart = adminHook.indexOf("const handleDeleteTicket =");
    const closeBody = adminHook.slice(closeStart, deleteStart);
    expect(closeBody).toContain("data.resolutionNoteSaved === false");
    expect(closeBody).toContain("previousTicketSnapshot.resolution_note ?? null");
    expect(closeBody).toContain("Ticket Closed (Note Not Saved)");
    expect(closeBody).toContain("resolution note could not be saved");
  });

  it("Round 4 fixes: legacy 12-char SUP ref search returns 503, over-long assignee returns 400 (no silent slice), SQL normalizes v_old_status & preserves resolved_at, priority concurrent indexes exist, user Refresh reloads expanded history, and AdminHelpCenterTab fixes concurrent busy state & adds Urgent/Bulk Resolve/Bulk Close/Esc", async () => {
    const eqCalls: Array<[string, any]> = [];
    let selectErr: any = null;
    const rpcMock = vi.fn();
    const mockDb = {
      rpc: rpcMock,
      from: vi.fn(() => {
        const c = makeChain({ data: [], count: 0, error: selectErr });
        c.eq = vi.fn((col: string, val: any) => {
          eqCalls.push([col, val]);
          return c;
        });
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
      },
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
    }));

    const { GET, POST } = await import("../../app/api/admin/help-tickets/route");

    // 1. 12-char SUP reference search on pre-migration schema returns 503 instead of unfiltered rows
    selectErr = { code: "42703", message: "column reference_code does not exist" };
    const ref12Res = await GET(
      new NextRequest("https://paayh.com/api/admin/help-tickets?page=0&limit=10&search=SUP-A1B2C3D4E5F6")
    );
    expect(ref12Res.status).toBe(503);
    expect((await ref12Res.json()).error).toContain("reference code");

    // 2. Over-long assignedAdminEmail rejected with 400 (never silently truncated into another email)
    selectErr = null;
    const longEmail = `${"a".repeat(196)}@x.com`;
    expect(longEmail.length).toBeGreaterThan(200);
    const updLongRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "update_status",
          ticketId: UUID_1,
          assignedAdminEmail: longEmail,
        }),
      })
    );
    expect(updLongRes.status).toBe(400);

    const bulkLongRes = await POST(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1],
          assignedAdminEmail: longEmail,
        }),
      })
    );
    expect(bulkLongRes.status).toBe(400);

    // 3. SQL migration normalizes v_old_status and preserves resolved_at on unchanged resolved/closed status
    const migSql = readRepo("supabase/migrations/20261229060000_help_center_fixes_and_recovery.sql");
    expect(migSql).toContain("v_old_status_norm := LOWER(TRIM(COALESCE(v_old_status, '')))");
    expect(migSql).toContain("WHEN v_old_status_norm = v_status AND resolved_at IS NOT NULL THEN resolved_at");
    expect(migSql).toContain("IF v_status IS NOT NULL AND v_status <> v_old_status_norm THEN");
    expect(migSql).toContain("'statusChanged', (v_status IS NOT NULL AND v_status <> v_old_status_norm)");

    // 4. Standalone concurrent priority/status index migration complies with zero-lock CI rules
    const prioIdxSql = readRepo(
      "supabase/migrations/20261229060200_help_center_priority_status_concurrent_indexes.sql"
    );
    expect(prioIdxSql).not.toMatch(/^\s*(?:BEGIN|COMMIT|DO\s+\$\$)/im);
    expect(prioIdxSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_priority_created_id");
    expect(prioIdxSql).toContain("CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_help_tickets_priority_status_created_id");

    // 5. User Help Center Refresh also reloads expanded ticket history
    const userHelp = readRepo("components/HelpCenter/page.tsx");
    expect(userHelp).toContain("if (expandedTicketId) {");
    expect(userHelp).toContain("void loadTicketHistory(expandedTicketId, true);");

    // 6. Admin Help Center concurrent busy map, Close/Delete guards, Urgent pill, Bulk Resolve/Close, Escape shortcut
    const adminTab = readRepo("components/AdminDashboardClient/AdminHelpCenterTab.tsx");
    expect(adminTab).toContain("busyTicketIdsRef");
    expect(adminTab).toContain("const setTicketBusy =");
    expect(adminTab).not.toMatch(/\bbusyTicketId\b/);
    expect(adminTab).toContain('aria-pressed={priorityFilter === "urgent"}');
    expect(adminTab).toContain("Bulk Resolve");
    expect(adminTab).toContain("Bulk Close");
    expect(adminTab).toContain('e.key === "Escape" && expandedId');
    expect(adminTab).toContain("styles.bulkSelectLabel");
    expect(adminTab).toContain("styles.bulkNoteInput");
    expect(EMOJI_RE.test(adminTab)).toBe(false);
  });

  it("Round 5 review fixes: bulk_update isolates thrown ticket errors, JS fallbacks preserve resolved_at, over-long resolutionNote returns 400, reply events strip actor_email (Web + Edge), Edge rejects over-long name/reason, cron fallback guards closed status, and UI fixes listError/bulkBusy lock/note preservation/controller guard", async () => {
    const rpcMock = vi.fn();
    const auditLogs: any[] = [];
    const notificationsInserted: any[] = [];
    const capturedUpdates: Array<Record<string, any>> = [];
    let existingTicket: Record<string, any> = {
      id: UUID_1,
      user_email: "alice@example.com",
      subject: "Retention",
      status: "RESOLVED",
      resolved_at: "2025-01-15T00:00:00.000Z",
    };

    const mockDb = {
      rpc: rpcMock,
      from: vi.fn((table: string) => {
        if (table === "notifications") {
          return {
            insert: vi.fn(async (row: any) => {
              notificationsInserted.push(row);
              return { error: null };
            }),
          };
        }
        const c = makeChain({ data: existingTicket, error: null });
        c.update = vi.fn((patch: Record<string, any>) => {
          capturedUpdates.push(patch);
          return makeChain({
            data: { id: existingTicket.id, user_email: existingTicket.user_email, subject: existingTicket.subject },
            error: null,
          });
        });
        return c;
      }),
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({
        admin: { email: "admin@paayh.com" },
        access: { role: "L4_SUPER_ADMIN", isActive: true },
        response: null,
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb, supabaseReadOnly: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
        del: vi.fn(async () => 1),
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
      },
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchNotificationWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async (e: any) => {
        auditLogs.push(e);
        return { ok: true };
      }),
    }));

    const { GET: adminGet, POST: adminPost } = await import("../../app/api/admin/help-tickets/route");

    // 1. Over-long assignee query param does not blow up and ignores malformed input
    const longAssigneeGet = await adminGet(
      new NextRequest(`https://paayh.com/api/admin/help-tickets?assignee=${"a".repeat(200)}@x.com`)
    );
    expect(longAssigneeGet.status).toBe(200);

    // 2. bulk_update isolates per-ticket thrown exceptions without dropping other successes or audit log
    rpcMock
      .mockResolvedValueOnce({
        data: { success: true, statusChanged: true, ticket: { id: UUID_1, user_email: "a@x.com", subject: "S1" } },
        error: null,
      })
      .mockRejectedValueOnce(new Error("socket reset"));
    const bulkPartialThrow = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "bulk_update",
          ticketIds: [UUID_1, UUID_2],
          status: "in_progress",
        }),
      })
    );
    const bulkPartialJson = await bulkPartialThrow.json();
    expect(bulkPartialThrow.status).toBe(200);
    expect(bulkPartialJson.updatedIds).toEqual([UUID_1]);
    expect(bulkPartialJson.failedIds).toEqual([UUID_2]);
    expect(auditLogs.length).toBeGreaterThan(0);

    // 3. Over-long resolutionNote (>1000 chars) returns 400 across bulk_update, resolve, update_status
    const overLongNote = `${"x".repeat(999)}<script>`;
    for (const payload of [
      { action: "bulk_update", ticketIds: [UUID_1], status: "resolved", resolutionNote: overLongNote },
      { action: "resolve", ticketId: UUID_1, resolutionNote: overLongNote },
      { action: "update_status", ticketId: UUID_1, status: "resolved", resolutionNote: overLongNote },
    ]) {
      const res = await adminPost(
        new NextRequest("https://paayh.com/api/admin/help-tickets", {
          method: "POST",
          body: JSON.stringify(payload),
        })
      );
      expect(res.status).toBe(400);
    }

    // 4. Pre-migration fallbacks preserve existing resolved_at on repeated resolved status
    capturedUpdates.length = 0;
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const bulkSame = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "bulk_update", ticketIds: [UUID_1], status: "resolved" }),
      })
    );
    expect(bulkSame.status).toBe(200);
    expect(capturedUpdates.at(-1)?.resolved_at).toBeUndefined();

    capturedUpdates.length = 0;
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const resolveSame = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "resolve", ticketId: UUID_1 }),
      })
    );
    const resolveSameJson = await resolveSame.json();
    expect(resolveSame.status).toBe(200);
    expect(resolveSameJson.resolved_at).toBe("2025-01-15T00:00:00.000Z");
    expect(capturedUpdates.at(-1)?.resolved_at).toBeUndefined();

    capturedUpdates.length = 0;
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const updSame = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({ action: "update_status", ticketId: UUID_1, status: "resolved" }),
      })
    );
    expect(updSame.status).toBe(200);
    expect(capturedUpdates.at(-1)?.resolved_at).toBeUndefined();

    // 5. update_status pre-migration fallback includes Note when resolution_note succeeded
    existingTicket = { ...existingTicket, status: "open", resolved_at: null };
    notificationsInserted.length = 0;
    rpcMock.mockResolvedValueOnce({ data: null, error: { code: "42883", message: "missing rpc" } });
    const updWithNote = await adminPost(
      new NextRequest("https://paayh.com/api/admin/help-tickets", {
        method: "POST",
        body: JSON.stringify({
          action: "update_status",
          ticketId: UUID_1,
          status: "resolved",
          resolutionNote: "Fixed payout batch.",
        }),
      })
    );
    expect(updWithNote.status).toBe(200);
    expect(notificationsInserted.at(-1)?.message).toContain("Note: Fixed payout batch.");

    // 6. Web PATCH reply sanitizes event (no actor_email, actor_label="You")
    vi.resetModules();
    const userRpcMock = vi.fn(async () => ({
      data: {
        success: true,
        ticket: { id: UUID_1, user_email: "alice@example.com", status: "open", subject: "S", message: "M", category: "Other", created_at: "2026-12-28T10:00:00.000Z" },
        event: {
          id: UUID_2,
          ticket_id: UUID_1,
          actor_type: "user",
          actor_email: "alice@example.com",
          actor_label: "User",
          event_type: "user_reply",
          message: "Follow-up",
          is_internal: false,
          metadata: {},
          created_at: "2026-12-28T11:00:00.000Z",
        },
      },
      error: null,
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "alice@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: userRpcMock, from: vi.fn(() => makeChain()) },
      supabaseReadOnly: { rpc: userRpcMock, from: vi.fn(() => makeChain()) },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), incr: vi.fn(async () => 1), expire: vi.fn(async () => 1) },
    }));
    const { PATCH: userPatch } = await import("../../app/api/helpcenter/route");
    const webReplyRes = await userPatch(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "reply", ticketId: UUID_1, message: "Follow-up" }),
      })
    );
    const webReplyJson = await webReplyRes.json();
    expect(webReplyRes.status).toBe(200);
    expect(webReplyJson.event.actor_label).toBe("You");
    expect(webReplyJson.event.actor_email).toBeUndefined();

    // 7. Edge reply sanitizes event and Edge create/reopen reject over-long name/reason with 400
    const edgeMod = loadEdgeModule("supabase/functions/user-action/helpCenter.ts", {
      "../_shared/cors.ts": {
        errorResponse: (error: string, status: number) =>
          new Response(JSON.stringify({ error }), { status }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status }),
      },
      "../_shared/rateLimit.ts": {
        checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
        upstashPipeline: async () => [],
      },
    }).exports;
    const edgeSupa = {
      rpc: async () => ({
        data: {
          success: true,
          ticket: { id: UUID_1, user_email: "alice@example.com", status: "open", subject: "S", message: "M", category: "Other", created_at: "2026-12-28T10:00:00.000Z" },
          event: {
            id: UUID_2,
            ticket_id: UUID_1,
            actor_type: "user",
            actor_email: "alice@example.com",
            actor_label: "User",
            event_type: "user_reply",
            message: "Follow-up",
            is_internal: false,
            metadata: {},
            created_at: "2026-12-28T11:00:00.000Z",
          },
        },
        error: null,
      }),
      from: () => makeChain(),
    };
    const edgeReplyJson = await (
      await edgeMod.handleReplyHelpTicketEdge(edgeSupa, "alice@example.com", {
        ticketId: UUID_1,
        message: "Follow-up",
      })
    ).json();
    expect(edgeReplyJson.event.actor_label).toBe("You");
    expect(edgeReplyJson.event.actor_email).toBeUndefined();

    const edgeLongName = await edgeMod.handleCreateHelpTicketEdge(
      edgeSupa,
      "alice@example.com",
      new Request("https://example.supabase.co/functions/v1/user-action", { method: "POST" }),
      {
        name: "A".repeat(101),
        category: "Bug Report",
        subject: "Valid subject",
        message: "Valid message longer than twenty characters.",
      }
    );
    expect(edgeLongName.status).toBe(400);

    const edgeLongReason = await edgeMod.handleReopenHelpTicketEdge(edgeSupa, "alice@example.com", {
      ticketId: UUID_1,
      reason: `${"r".repeat(501)}<script>`,
    });
    expect(edgeLongReason.status).toBe(400);

    // 8. Static hygiene & race guards across cron cleanup, SQL migration, user & admin UI
    const cleanupSrc = readRepo("lib/cron/databaseCleanupTasks.ts");
    expect(cleanupSrc).toContain('.eq("status", "closed")');
    expect(cleanupSrc).toContain('.lt("resolved_at", retentionCutoff)');

    const migSql = readRepo("supabase/migrations/20261229060000_help_center_fixes_and_recovery.sql");
    expect(migSql).toContain("LOWER(TRIM(COALESCE(v_old_priority, 'normal')))");
    expect(migSql).toContain("LOWER(TRIM(COALESCE(v_old_assignee, '')))");

    const userHelp = readRepo("components/HelpCenter/page.tsx");
    expect(userHelp).toContain("if (historyAbortMapRef.current[ticketId] !== controller) return;");

    const adminTab = readRepo("components/AdminDashboardClient/AdminHelpCenterTab.tsx");
    expect(adminTab).toContain("const [listError, setListError]");
    expect(adminTab).toContain("const isTicketLocked =");
    expect(adminTab).toContain("bulkBusy && selectedIds.includes(id)");
    expect(adminTab).toContain("onResolutionNoteNotSaved");
    expect(adminTab).toContain("await Promise.all([");
    expect(adminTab.indexOf('e.key === "Escape" && expandedId')).toBeLessThan(
      adminTab.indexOf("if (rows.length === 0) return;")
    );

    const adminHook = readRepo("components/AdminDashboardClient/useAdminSupportAndNotifications.ts");
    expect(adminHook).toContain("options?.onResolutionNoteNotSaved?.();");
  });

  it("Round 6 quoted-notes fixes: forward migration normalizes append_help_ticket_reply_atomic status & skips >5000-event tickets, cron fallback advances keyset cursor, adminTicketReplySchema uses safeHelpStr, RBAC invalidation clears assignableAdmins cache, and idempotency retries succeed even when 24h user rate limit is exhausted (Web & Edge)", async () => {
    // 1. Forward migration 20261229080000: normalized reply status & non-stalling archival skip table
    const fwdSql = readRepo(
      "supabase/migrations/20261229080000_help_center_reply_status_and_archival_window.sql"
    );
    expect(fwdSql).toContain("v_old_status_norm := LOWER(TRIM(COALESCE(v_ticket.status, '')));");
    expect(fwdSql).toContain("CASE WHEN v_next_status <> v_old_status_norm THEN v_ticket.status ELSE NULL END");
    expect(fwdSql).toContain("WHEN v_old_status_norm = 'resolved' AND v_next_status = 'replied' THEN NULL");
    expect(fwdSql).toContain("CREATE TABLE IF NOT EXISTS public.help_ticket_archival_skips");
    expect(fwdSql).toContain("ON DELETE CASCADE");
    expect(fwdSql).toContain("ALTER TABLE public.help_ticket_archival_skips ENABLE ROW LEVEL SECURITY");
    expect(fwdSql).toContain("REVOKE ALL ON TABLE public.help_ticket_archival_skips FROM PUBLIC, anon, authenticated");
    expect(fwdSql).toContain("INSERT INTO public.help_ticket_archival_skips");
    expect(fwdSql).toContain("LIMIT 200");
    expect(fwdSql).toContain("EXIT WHEN v_deleted >= 50;");
    expect(fwdSql).toContain("REVOKE ALL ON FUNCTION public.append_help_ticket_reply_atomic");
    expect(fwdSql).toContain("REVOKE ALL ON FUNCTION public.delete_resolved_help_tickets");

    // 2. Cron fallback advances keyset cursor instead of stopping when an entire batch exceeds 5000 events
    const cleanupSrc = readRepo("lib/cron/databaseCleanupTasks.ts");
    expect(cleanupSrc).toContain("let cursor: { resolvedAt: string; id: string } | null = null;");
    expect(cleanupSrc).toContain("resolved_at.gt.${cursor.resolvedAt},and(resolved_at.eq.${cursor.resolvedAt},id.gt.${cursor.id})");
    expect(cleanupSrc).toContain("if (eligibleTickets.length === 0) {");
    expect(cleanupSrc).toContain("continue;");

    // 3. adminTicketReplySchema allows ordinary complaint/reply prose ('select', '--') while blocking XSS/SQLi
    const { adminTicketReplySchema } = await import("../validationSchemas");
    expect(
      adminTicketReplySchema.safeParse({
        ticketId: UUID_1,
        replyText: "Please select your bank account again -- it should work now.",
      }).success
    ).toBe(true);
    expect(
      adminTicketReplySchema.safeParse({
        ticketId: UUID_1,
        replyText: "<script>alert(1)</script>",
      }).success
    ).toBe(false);
    expect(
      adminTicketReplySchema.safeParse({
        ticketId: UUID_1,
        replyText: "a".repeat(2001),
      }).success
    ).toBe(false);

    // 4. invalidateAdminRbacCache also clears assignableAdmins cache
    vi.doUnmock("@/lib/security/adminRbac");
    vi.resetModules();
    const delCalls: string[] = [];
    vi.doMock("@/lib/redis", () => ({
      default: {
        status: "ready",
        del: vi.fn(async (k: string) => {
          delCalls.push(k);
          return 1;
        }),
        get: vi.fn(async () => null),
        set: vi.fn(async () => "OK"),
      },
      isRedisReady: () => true,
    }));
    const { invalidateAdminRbacCache } = await import("../security/adminRbac");
    const { ASSIGNABLE_ADMINS_CACHE_KEY } = await import("../helpcenter/cache");
    await invalidateAdminRbacCache("ops@paayh.com");
    expect(delCalls).toContain("admin:rbac:ops@paayh.com");
    expect(delCalls).toContain(ASSIGNABLE_ADMINS_CACHE_KEY);

    // 5. Web POST /api/helpcenter: retry with same idempotencyKey succeeds 200 even when 24h user rate limit is exhausted
    vi.resetModules();
    const kv = new Map<string, string>();
    const rlAllowByPrefix = (prefix: string) => prefix !== "helpcenter_post_user";
    const sampleTicket = {
      id: UUID_1,
      reference_code: "SUP-111111111111",
      user_email: "alice@example.com",
      name: "Alice",
      category: "Bug Report",
      priority: "normal",
      subject: "Fifth ticket retry",
      message: "Detailed issue description with more than twenty chars.",
      status: "open",
      created_at: "2026-12-28T10:00:00.000Z",
    };
    const webDb = {
      rpc: vi.fn(async () => ({
        data: { success: true, deduplicated: false, ticket: sampleTicket },
        error: null,
      })),
      from: vi.fn(() => {
        const c = makeChain({ data: sampleTicket, error: null });
        c.maybeSingle = vi.fn(async () => ({ data: sampleTicket, error: null }));
        return c;
      }),
    };
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "alice@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async (_req: any, cfg: any) => ({
        allowed: rlAllowByPrefix(cfg.identifierPrefix),
      })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: webDb, supabaseReadOnly: webDb }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => kv.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          kv.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          kv.delete(k);
          return 1;
        }),
        incr: vi.fn(async () => 1),
        expire: vi.fn(async () => 1),
      },
    }));
    const { POST: webPost } = await import("../../app/api/helpcenter/route");
    const retryBody = {
      name: "Alice",
      category: "Bug Report",
      subject: "Fifth ticket retry",
      message: "Detailed issue description with more than twenty chars.",
      idempotencyKey: "help-fifth-retry-key",
    };
    // DB fallback path (Redis idem cache cold while userRl exhausted) -> 200 deduplicated + warms Redis
    const dbDedupRes = await webPost(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "POST",
        headers: { "content-type": "application/json", "x-idempotency-key": "help-fifth-retry-key" },
        body: JSON.stringify(retryBody),
      })
    );
    expect(dbDedupRes.status).toBe(200);
    expect((await dbDedupRes.json()).deduplicated).toBe(true);
    expect(kv.size).toBeGreaterThan(0);

    // Subsequent retry hits Redis idempotency cache directly without DB call
    webDb.from.mockClear();
    const redisDedupRes = await webPost(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "POST",
        headers: { "content-type": "application/json", "x-idempotency-key": "help-fifth-retry-key" },
        body: JSON.stringify(retryBody),
      })
    );
    expect(redisDedupRes.status).toBe(200);
    expect((await redisDedupRes.json()).deduplicated).toBe(true);
    expect(webDb.from).not.toHaveBeenCalled();

    // New ticket without matching idempotencyKey still gets 429
    const sixthBlockedRes = await webPost(
      new NextRequest("https://paayh.com/api/helpcenter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...retryBody, idempotencyKey: undefined }),
      })
    );
    expect(sixthBlockedRes.status).toBe(429);

    // 6. Edge handleCreateHelpTicketEdge: idempotency retry succeeds 200 even when 24h user rate limit is exhausted
    const edgeKv = new Map<string, string>();
    const edgeMod = loadEdgeModule("supabase/functions/user-action/helpCenter.ts", {
      "../_shared/cors.ts": {
        errorResponse: (error: string, status: number) =>
          new Response(JSON.stringify({ error }), { status }),
        jsonResponse: (body: unknown, status = 200) =>
          new Response(JSON.stringify(body), { status }),
      },
      "../_shared/rateLimit.ts": {
        checkEdgeRateLimit: async (key: string) => ({
          allowed: !key.startsWith("helpcenter:create:"),
          retryAfter: key.startsWith("helpcenter:create:") ? 3600 : 0,
        }),
        upstashPipeline: async (cmds: Array<Array<string | number>>) =>
          cmds.map((cmd) => {
            if (cmd[0] === "GET") return { result: edgeKv.get(String(cmd[1])) ?? null };
            if (cmd[0] === "SET") {
              edgeKv.set(String(cmd[1]), String(cmd[2]));
              return { result: "OK" };
            }
            return { result: 1 };
          }),
      },
    }).exports;
    const edgeDbFrom = vi.fn(() => {
      const c = makeChain({ data: sampleTicket, error: null });
      c.maybeSingle = vi.fn(async () => ({ data: sampleTicket, error: null }));
      return c;
    });
    const edgeSupa = { rpc: vi.fn(), from: edgeDbFrom };
    const edgeDbDedupRes = await edgeMod.handleCreateHelpTicketEdge(
      edgeSupa,
      "alice@example.com",
      new Request("https://example.supabase.co/functions/v1/user-action", {
        method: "POST",
        headers: { "x-idempotency-key": "help-edge-retry-key" },
      }),
      { ...retryBody, idempotencyKey: "help-edge-retry-key" }
    );
    expect(edgeDbDedupRes.status).toBe(200);
    expect((await edgeDbDedupRes.json()).deduplicated).toBe(true);

    edgeDbFrom.mockClear();
    const edgeRedisDedupRes = await edgeMod.handleCreateHelpTicketEdge(
      edgeSupa,
      "alice@example.com",
      new Request("https://example.supabase.co/functions/v1/user-action", {
        method: "POST",
        headers: { "x-idempotency-key": "help-edge-retry-key" },
      }),
      { ...retryBody, idempotencyKey: "help-edge-retry-key" }
    );
    expect(edgeRedisDedupRes.status).toBe(200);
    expect((await edgeRedisDedupRes.json()).deduplicated).toBe(true);
    expect(edgeDbFrom).not.toHaveBeenCalled();

    const edgeSixthRes = await edgeMod.handleCreateHelpTicketEdge(
      edgeSupa,
      "alice@example.com",
      new Request("https://example.supabase.co/functions/v1/user-action", { method: "POST" }),
      { ...retryBody, idempotencyKey: undefined }
    );
    expect(edgeSixthRes.status).toBe(429);
  });
});
