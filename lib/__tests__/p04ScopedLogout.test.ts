import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";

function loadEdgeUserActionHandler(mocks: {
  sb: Record<string, unknown>;
  upstashPipeline: ReturnType<typeof vi.fn>;
  recordLocalWalletRevocationEdge: ReturnType<typeof vi.fn>;
  invalidateEdgeAuthCacheForUser: ReturnType<typeof vi.fn>;
  extractDeviceIdEdge: ReturnType<typeof vi.fn>;
  hashDeviceIdEdge: ReturnType<typeof vi.fn>;
  email?: string;
}): (req: Request) => Promise<Response> {
  const absPath = path.join(process.cwd(), "supabase/functions/user-action/index.ts");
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
  const email = mocks.email || "user@paayh.com";
  const makeJson = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const stub = vi.fn(async () => makeJson({ ok: true }));

  const moduleExports: Record<string, Record<string, unknown>> = {
    "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn(() => mocks.sb) },
    "../_shared/auth.ts": {
      checkAccountBlockedEdge: vi.fn(async () => ({ blocked: false })),
      getVerifiedUserEmail: vi.fn(async () => email),
      getVerifiedUserIdentity: vi.fn(async () => ({ email })),
      invalidateEdgeAuthCacheForUser: mocks.invalidateEdgeAuthCacheForUser,
    },
    "../_shared/cors.ts": {
      errorResponse: (message: string, status = 400, extra?: Record<string, unknown>) =>
        makeJson({ error: message, ...(extra || {}) }, status),
      handleCorsOptions: () => new Response(null, { status: 204 }),
      jsonResponse: makeJson,
      withCors: (res: Response) => res,
    },
    "../_shared/rateLimit.ts": {
      checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0, blockedIp: false })),
      upstashPipeline: mocks.upstashPipeline,
    },
    "../_shared/securityControls.ts": {
      checkEdgeSecurityControls: vi.fn(async () => ({ allowed: true, statusCode: 200 })),
    },
    "../_shared/trafficTelemetry.ts": { scheduleEdgeTrafficRecord: vi.fn() },
    "../_shared/walletPin.ts": {
      recordLocalWalletRevocationEdge: mocks.recordLocalWalletRevocationEdge,
    },
    "./agent.ts": {
      handleAgentNetwork: stub,
      handleAgentOptOut: stub,
      handleAgentRegister: stub,
    },
    "./deactivation.ts": { handleDeactivateAccount: stub },
    "./monetization.ts": {
      fetchMonetizationData: vi.fn(async () => ({ ok: true, data: {} })),
      handleCancelMonetization: stub,
      handleGetMonetization: stub,
      handleResumeMonetization: stub,
    },
    "./notificationsStatement.ts": {
      fetchUnreadNotificationsCount: vi.fn(async () => 0),
      handleDeleteNotifications: stub,
      handleGetNotifications: stub,
      handleGetStatement: stub,
      handleMarkNotificationsRead: stub,
    },
    "./pin.ts": { handleWalletPinAction: stub, handleWalletPinStatus: stub },
    "./syncState.ts": { handleGetSyncStateEdge: stub },
    "./sessions.ts": {
      handleListSessionsEdge: stub,
      handleRevokeSessionEdge: stub,
      extractDeviceIdEdge: mocks.extractDeviceIdEdge,
      hashDeviceIdEdge: mocks.hashDeviceIdEdge,
    },
    "./sessionHistory.ts": {
      handleGetSessionHistoryEdge: stub,
      handleSessionHeartbeatEdge: stub,
    },
    "./monetizeAnalytics.ts": { handleGetMonetizationAnalyticsEdge: stub },
    "./languageRequests.ts": {
      handleGetLanguageRequestsEdge: stub,
      handleRequestLanguageEdge: stub,
      handleWithdrawLanguageRequestEdge: stub,
    },
    "./helpCenter.ts": {
      handleCreateHelpTicketEdge: stub,
      handleGetHelpTicketDetailEdge: stub,
      handleGetHelpTicketsEdge: stub,
      handleReopenHelpTicketEdge: stub,
      handleReplyHelpTicketEdge: stub,
    },
    "./profile.ts": {
      fetchProfileData: vi.fn(async () => ({ ok: true, data: {}, rawUserRow: null })),
      handleCheckUsername: stub,
      handleGetProfile: stub,
      handleRecalibrateLocation: stub,
      handleUpdateProfile: stub,
    },
  };

  const customRequire = (specifier: string) => {
    if (specifier === "https://deno.land/std@0.224.0/http/server.ts") {
      return {
        serve: (fn: (req: Request) => Promise<Response>) => {
          capturedHandler = fn;
        },
      };
    }
    if (specifier in moduleExports) return moduleExports[specifier];
    throw new Error(`Unexpected import: ${specifier}`);
  };

  const denoStub = {
    env: {
      get: (k: string) =>
        ({
          SUPABASE_URL: "https://example.supabase.co",
          SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
        })[k],
    },
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  if (!capturedHandler) throw new Error("Handler not captured");
  return capturedHandler;
}

describe("P0-4: Scoped per-device logout vs explicit global logout", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("Web POST /auth/logout with scope=device ends only that device, blacklists exact token, revokes wallet unlock, and skips global revocation", async () => {
    const email = "p04-device@paayh.com";
    const rawDev = "device_phone_b_1234567890abcdef";
    const token = "phone-b-bearer-token";
    const expectedDigest = crypto.createHash("sha256").update(token).digest("hex");

    const setSpy = vi.fn(async () => "OK");
    const delSpy = vi.fn(async () => 1);
    const dbUpdateSpy = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
    const endDeviceSpy = vi.fn(async () => {});
    const revokeAuth0Spy = vi.fn(async () => true);
    const revokeWalletSpy = vi.fn(async () => {});

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      revokeUserTokensLocally: vi.fn(),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: setSpy, del: delSpy },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => ({ update: dbUpdateSpy })) },
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      revokeAuth0SessionsByEmail: revokeAuth0Spy,
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      revokeWalletUnlockTokens: revokeWalletSpy,
    }));
    vi.doMock("@/lib/security/deviceSessions", () => ({
      endCurrentDeviceSession: endDeviceSpy,
      getRawDeviceIdFromRequest: () => rawDev,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));

    const { POST } = await import("../../app/auth/logout/route");
    const res = await POST(
      new NextRequest("https://paayh.com/auth/logout", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "x-device-id": rawDev,
        },
        body: JSON.stringify({ scope: "device", reason: "expired_24h" }),
      })
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ success: true, scope: "device", reason: "expired_24h" });

    // Ends only Phone B with exact reason
    expect(endDeviceSpy).toHaveBeenCalledTimes(1);
    expect(endDeviceSpy).toHaveBeenCalledWith(email, rawDev, "expired_24h", expect.any(Number));

    // Blacklists exact bearer token digest & deletes bearer cache
    expect(delSpy).toHaveBeenCalledWith(`auth:bearer:${expectedDigest}`);
    expect(setSpy).toHaveBeenCalledWith(`auth:revoked_token:${expectedDigest}`, "1", "EX", 2592000);

    // Revokes walletUnlockToken (P0-3)
    expect(revokeWalletSpy).toHaveBeenCalledWith(email, expect.any(Number));

    // Must NOT perform any global revocation side effects
    expect(dbUpdateSpy).not.toHaveBeenCalled();
    expect(revokeAuth0Spy).not.toHaveBeenCalled();
    expect(setSpy.mock.calls.some((c: any[]) => String(c[0]).startsWith("revoked_before:"))).toBe(false);
    // Clears local browser cookies
    expect(res.headers.get("Clear-Site-Data")).toBe('"cache", "cookies", "storage"');
  });

  it("Web GET /auth/logout?scope=device&reason=revoked stays device-scoped while clearing cookies and redirecting", async () => {
    const email = "p04-get-device@paayh.com";
    const rawDev = "device_web_tab_1234567890abcdef";
    const setSpy = vi.fn(async () => "OK");
    const delSpy = vi.fn(async () => 1);
    const dbUpdateSpy = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
    const endDeviceSpy = vi.fn(async () => {});
    const revokeAuth0Spy = vi.fn(async () => true);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      revokeUserTokensLocally: vi.fn(),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: setSpy, del: delSpy },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => ({ update: dbUpdateSpy })) },
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      revokeAuth0SessionsByEmail: revokeAuth0Spy,
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      revokeWalletUnlockTokens: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/deviceSessions", () => ({
      endCurrentDeviceSession: endDeviceSpy,
      getRawDeviceIdFromRequest: () => rawDev,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));

    const { GET } = await import("../../app/auth/logout/route");
    const res = await GET(
      new NextRequest("https://paayh.com/auth/logout?scope=device&reason=inactive&returnTo=/")
    );

    expect(res.status).toBe(307);
    expect(res.headers.get("Clear-Site-Data")).toBe('"cache", "cookies", "storage"');
    expect(endDeviceSpy).toHaveBeenCalledWith(email, rawDev, "inactive_1h", expect.any(Number));
    expect(dbUpdateSpy).not.toHaveBeenCalled();
    expect(revokeAuth0Spy).not.toHaveBeenCalled();
    expect(setSpy.mock.calls.some((c: any[]) => String(c[0]).startsWith("revoked_before:"))).toBe(false);
  });

  it("Web POST /auth/logout with scope=device and NO device ID never calls endCurrentDeviceSession(null)", async () => {
    const email = "p04-nodev@paayh.com";
    const token = "nodev-bearer-token";
    const expectedDigest = crypto.createHash("sha256").update(token).digest("hex");
    const setSpy = vi.fn(async () => "OK");
    const delSpy = vi.fn(async () => 1);
    const dbUpdateSpy = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
    const endDeviceSpy = vi.fn(async () => {});
    const revokeAuth0Spy = vi.fn(async () => true);
    const revokeWalletSpy = vi.fn(async () => {});

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      revokeUserTokensLocally: vi.fn(),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: setSpy, del: delSpy },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => ({ update: dbUpdateSpy })) },
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      revokeAuth0SessionsByEmail: revokeAuth0Spy,
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      revokeWalletUnlockTokens: revokeWalletSpy,
    }));
    vi.doMock("@/lib/security/deviceSessions", () => ({
      endCurrentDeviceSession: endDeviceSpy,
      getRawDeviceIdFromRequest: () => null,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));

    const { POST } = await import("../../app/auth/logout/route");
    const res = await POST(
      new NextRequest("https://paayh.com/auth/logout?scope=device&reason=revoked", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      })
    );

    expect(res.status).toBe(200);
    // CRITICAL: Must NOT call endCurrentDeviceSession with null (SQL treats null as ALL devices!)
    expect(endDeviceSpy).not.toHaveBeenCalled();
    expect(setSpy).toHaveBeenCalledWith(`auth:revoked_token:${expectedDigest}`, "1", "EX", 2592000);
    expect(revokeWalletSpy).toHaveBeenCalledWith(email, expect.any(Number));
    expect(dbUpdateSpy).not.toHaveBeenCalled();
    expect(revokeAuth0Spy).not.toHaveBeenCalled();
    expect(setSpy.mock.calls.some((c: any[]) => String(c[0]).startsWith("revoked_before:"))).toBe(false);
  });

  it("Web POST /auth/logout with explicit scope=global still performs full global revocation", async () => {
    const email = "p04-global@paayh.com";
    const token = "global-bearer-token";
    const rawDev = "device_web_admin_1234567890abcdef";
    const setSpy = vi.fn(async () => "OK");
    const delSpy = vi.fn(async () => 1);
    const dbUpdateEqSpy = vi.fn(async () => ({ error: null }));
    const dbUpdateSpy = vi.fn(() => ({ eq: dbUpdateEqSpy }));
    const endDeviceSpy = vi.fn(async () => {});
    const revokeAuth0Spy = vi.fn(async () => true);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => email),
      revokeUserTokensLocally: vi.fn(),
      invalidateAuthStatusCache: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: setSpy, del: delSpy },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: vi.fn(() => ({ update: dbUpdateSpy })) },
    }));
    vi.doMock("@/lib/security/auth0Management", () => ({
      revokeAuth0SessionsByEmail: revokeAuth0Spy,
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      revokeWalletUnlockTokens: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/security/deviceSessions", () => ({
      endCurrentDeviceSession: endDeviceSpy,
      getRawDeviceIdFromRequest: () => rawDev,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn(async () => {}),
    }));

    const { POST } = await import("../../app/auth/logout/route");
    const res = await POST(
      new NextRequest("https://paayh.com/auth/logout", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ scope: "global", reason: "signout" }),
      })
    );

    expect(res.status).toBe(200);
    expect(dbUpdateSpy).toHaveBeenCalledWith({ sessions_revoked_at: expect.any(String) });
    expect(dbUpdateEqSpy).toHaveBeenCalledWith("email", email);
    expect(setSpy).toHaveBeenCalledWith(`revoked_before:${email}`, expect.any(String), "EX", 2592000);
    expect(revokeAuth0Spy).toHaveBeenCalledWith(email);
    expect(endDeviceSpy).toHaveBeenCalledWith(email, null, "signout", expect.any(Number));
  });

  it("Edge user-action logout scope=device skips users.sessions_revoked_at and revoked_before, sets session:revoked_dev + wallet unlock + bearer blacklist", async () => {
    const email = "edge-p04@paayh.com";
    const rawDev = "device_mobile_p04_1234567890abcd";
    const devHash = "hash_phone_b_deadbeef";
    const token = "edge-phone-b-token";
    const tokenDigest = crypto.createHash("sha256").update(token).digest("hex");

    const dbUpdateSpy = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
    const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));
    const upstashSpy = vi.fn(async (cmds: Array<Array<string | number>>) =>
      cmds.map(() => ({ result: "OK" }))
    );
    const localWalletRevSpy = vi.fn();
    const invAuthSpy = vi.fn();

    const handler = loadEdgeUserActionHandler({
      email,
      sb: { from: vi.fn(() => ({ update: dbUpdateSpy })), rpc: rpcSpy },
      upstashPipeline: upstashSpy,
      recordLocalWalletRevocationEdge: localWalletRevSpy,
      invalidateEdgeAuthCacheForUser: invAuthSpy,
      extractDeviceIdEdge: vi.fn(() => rawDev),
      hashDeviceIdEdge: vi.fn(async () => devHash),
    });

    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/user-action", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-user-authorization": `Bearer ${token}`,
          "x-device-id": rawDev,
        },
        body: JSON.stringify({ action: "logout", scope: "device", reason: "expired_24h" }),
      })
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.scope).toBe("device");
    expect(json.reason).toBe("expired_24h");

    // Must NOT update users.sessions_revoked_at
    expect(dbUpdateSpy).not.toHaveBeenCalled();
    // Calls RPC ONLY for that device hash with exact reason
    expect(rpcSpy).toHaveBeenCalledWith("end_current_user_session_atomic", {
      p_email: email,
      p_device_id: devHash,
      p_end_reason: "expired_24h",
    });

    const cmds = upstashSpy.mock.calls[0][0] as Array<Array<string | number>>;
    expect(cmds.some((c) => c[1] === `revoked_before:${email}`)).toBe(false);
    expect(cmds.some((c) => c[1] === `session:revoked_dev:${email}:${devHash}` && c[4] === 2592000)).toBe(true);
    expect(cmds.some((c) => c[1] === `wallet_unlock_revoked_before:${email}` && c[4] === 600)).toBe(true);
    expect(cmds.some((c) => c[1] === `auth:revoked_token:${tokenDigest}` && c[4] === 2592000)).toBe(true);
    expect(localWalletRevSpy).toHaveBeenCalledTimes(1);
    expect(invAuthSpy).toHaveBeenCalledWith(email);
  });

  it("Edge user-action logout scope=device WITHOUT device ID skips end_current_user_session_atomic(null) and global keys", async () => {
    const email = "edge-nodev@paayh.com";
    const dbUpdateSpy = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
    const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));
    const upstashSpy = vi.fn(async (cmds: Array<Array<string | number>>) =>
      cmds.map(() => ({ result: "OK" }))
    );

    const handler = loadEdgeUserActionHandler({
      email,
      sb: { from: vi.fn(() => ({ update: dbUpdateSpy })), rpc: rpcSpy },
      upstashPipeline: upstashSpy,
      recordLocalWalletRevocationEdge: vi.fn(),
      invalidateEdgeAuthCacheForUser: vi.fn(),
      extractDeviceIdEdge: vi.fn(() => ""),
      hashDeviceIdEdge: vi.fn(async () => ""),
    });

    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/user-action", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-user-authorization": "Bearer edge-nodev-tok",
        },
        body: JSON.stringify({ action: "logout", scope: "device", reason: "revoked" }),
      })
    );

    expect(res.status).toBe(200);
    expect(dbUpdateSpy).not.toHaveBeenCalled();
    expect(rpcSpy).not.toHaveBeenCalled();
    const cmds = upstashSpy.mock.calls[0][0] as Array<Array<string | number>>;
    expect(cmds.some((c) => String(c[1]).startsWith("revoked_before:"))).toBe(false);
    expect(cmds.some((c) => String(c[1]).startsWith("session:revoked_dev:"))).toBe(false);
    expect(cmds.some((c) => String(c[1]).startsWith("auth:revoked_token:"))).toBe(true);
  });

  it("Edge user-action logout default (no scope) still performs global logout", async () => {
    const email = "edge-global@paayh.com";
    const dbUpdateEqSpy = vi.fn(async () => ({ error: null }));
    const dbUpdateSpy = vi.fn(() => ({ eq: dbUpdateEqSpy }));
    const rpcSpy = vi.fn(async () => ({ data: { success: true }, error: null }));
    const upstashSpy = vi.fn(async (cmds: Array<Array<string | number>>) =>
      cmds.map(() => ({ result: "OK" }))
    );

    const handler = loadEdgeUserActionHandler({
      email,
      sb: { from: vi.fn(() => ({ update: dbUpdateSpy })), rpc: rpcSpy },
      upstashPipeline: upstashSpy,
      recordLocalWalletRevocationEdge: vi.fn(),
      invalidateEdgeAuthCacheForUser: vi.fn(),
      extractDeviceIdEdge: vi.fn(() => ""),
      hashDeviceIdEdge: vi.fn(async () => ""),
    });

    const res = await handler(
      new Request("https://example.supabase.co/functions/v1/user-action", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-user-authorization": "Bearer edge-global-tok",
        },
        body: JSON.stringify({ action: "logout" }),
      })
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.scope).toBe("global");
    expect(dbUpdateSpy).toHaveBeenCalledWith({ sessions_revoked_at: expect.any(String) });
    expect(dbUpdateEqSpy).toHaveBeenCalledWith("email", email);
    const cmds = upstashSpy.mock.calls[0][0] as Array<Array<string | number>>;
    expect(cmds.some((c) => c[1] === `revoked_before:${email}`)).toBe(true);
  });

  it("Web POST /auth/logout with scope=device in JSON body WITHOUT Content-Type or with text/plain stays device-scoped", async () => {
    for (const contentType of [null, "text/plain;charset=UTF-8"]) {
      vi.resetModules();
      vi.clearAllMocks();

      const email = "p04-noct@paayh.com";
      const rawDev = "device_phone_noct_1234567890abcd";
      const token = "noct-bearer-token";
      const expectedDigest = crypto.createHash("sha256").update(token).digest("hex");

      const setSpy = vi.fn(async () => "OK");
      const delSpy = vi.fn(async () => 1);
      const dbUpdateSpy = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
      const endDeviceSpy = vi.fn(async () => {});
      const revokeAuth0Spy = vi.fn(async () => true);

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => email),
        revokeUserTokensLocally: vi.fn(),
        invalidateAuthStatusCache: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { set: setSpy, del: delSpy },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: { from: vi.fn(() => ({ update: dbUpdateSpy })) },
      }));
      vi.doMock("@/lib/security/auth0Management", () => ({
        revokeAuth0SessionsByEmail: revokeAuth0Spy,
      }));
      vi.doMock("@/lib/security/walletPinHelper", () => ({
        revokeWalletUnlockTokens: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/deviceSessions", () => ({
        endCurrentDeviceSession: endDeviceSpy,
        getRawDeviceIdFromRequest: () => rawDev,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateCachedProfile: vi.fn(async () => {}),
      }));

      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        "x-device-id": rawDev,
      };
      if (contentType) headers["Content-Type"] = contentType;

      const { POST } = await import("../../app/auth/logout/route");
      const req = new NextRequest("https://paayh.com/auth/logout", {
        method: "POST",
        headers,
        body: JSON.stringify({ scope: "device", reason: "revoked" }),
      });
      if (!contentType) {
        req.headers.delete("content-type");
      }
      const res = await POST(req);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true, scope: "device", reason: "revoked" });
      expect(endDeviceSpy).toHaveBeenCalledWith(email, rawDev, "revoked", expect.any(Number));
      expect(setSpy).toHaveBeenCalledWith(`auth:revoked_token:${expectedDigest}`, "1", "EX", 2592000);
      expect(dbUpdateSpy).not.toHaveBeenCalled();
      expect(revokeAuth0Spy).not.toHaveBeenCalled();
      expect(setSpy.mock.calls.some((c: any[]) => String(c[0]).startsWith("revoked_before:"))).toBe(false);
    }
  });

  it("Web client callers route single-device revoke/expiry/idle/signout to scope=device and keep explicit panic logout global", () => {
    const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    const heartbeat = read("lib/hooks/useSessionHeartbeat.ts");
    const activePage = read("components/DashboardClient/ActiveDevicesPage.tsx");
    const activeModal = read("components/DashboardClient/ActiveSessionsModal.tsx");
    const historyPanel = read("components/DashboardClient/SessionHistoryPanel.tsx");
    const userLogoutPage = read("app/user/logout/page.tsx");
    const loginPage = read("app/login/page.tsx");
    const adminPage = read("app/admin/page.tsx");
    const polModal = read("components/ui/ProofOfLocationModal.tsx");
    const logoutRedirect = read("app/logout/page.tsx");
    const dynamicLogoutRedirect = read("app/user/[id]/logout/page.tsx");

    expect(heartbeat).toContain('performDeviceLogout("/?reason=expired", "expired_24h")');
    expect(heartbeat).toContain("performDeviceLogout(`/?reason=${targetReason}`, endReason)");
    expect(heartbeat).not.toContain("performGlobalLogout");

    expect(activePage).toContain("/user/logout?scope=device&reason=");
    expect(activePage).toContain("/user/logout?scope=device&reason=revoked");
    expect(activeModal).toContain("/user/logout?scope=device&reason=");
    expect(activeModal).toContain("/user/logout?scope=device&reason=revoked");

    expect(historyPanel).toContain('await performDeviceLogout("/", "revoked")');
    expect(historyPanel).toContain("/user/logout?scope=device&reason=");
    // Security notice explicit panic sign-out remains global
    expect(historyPanel).toContain('onClick={() => void performGlobalLogout("/")}');

    expect(userLogoutPage).toContain('nextParams.set("scope", scope)');
    expect(userLogoutPage).toContain('nextParams.set("reason", reason)');

    // Secondary Web single-browser sign-out/recovery paths stay device-scoped
    expect(loginPage).toContain("/user/logout?scope=device&reason=${logoutReason}&returnTo=");
    expect(loginPage).not.toContain('primaryHref: "/user/logout",');
    expect(adminPage).toContain('href="/user/logout?scope=device&reason=signout"');
    expect(polModal).toContain('href="/user/logout?scope=device&reason=signout"');
    expect(logoutRedirect).toContain('redirect("/user/logout?scope=device&reason=signout")');
    expect(dynamicLogoutRedirect).toContain('redirect("/user/logout?scope=device&reason=signout")');
  });
});
