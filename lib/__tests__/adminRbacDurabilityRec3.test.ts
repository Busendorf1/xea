import fs from "node:fs";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const ROOT = process.cwd();

describe("Recommendation #3: RBAC decoupling, audit durability, durable readonly_lockdown, L1 scoping & CSV hygiene", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "owner@paayh.com");
    vi.stubEnv("SUPER_ADMIN_EMAIL", "super@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // =========================================================================
  // 1. RBAC decoupling & owner-lockout trap + strict email verification
  // =========================================================================
  describe("1. adminRbac decoupling & 42P01 owner bootstrap fallback", () => {
    it("allows active public.admin_roles account NOT in ADMIN_EMAIL via requireAdminAccess()", async () => {
      const redisStore = new Map<string, string>();
      const trackFp = vi.fn(async () => {});
      const recordSig = vi.fn(async () => {});

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
          set: vi.fn(async (k: string, v: string) => {
            redisStore.set(k, v);
            return "OK";
          }),
          del: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: recordSig,
        trackAdminFingerprint: trackFp,
      }));
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminIdentity: vi.fn(async () => ({ email: "l2officer@paayh.com" })),
        // Strict ADMIN_EMAIL-only verifier returns null for non-env RBAC account!
        verifyAdminUser: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            expect(table).toBe("admin_roles");
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      email: "l2officer@paayh.com",
                      role: "L2_PAYOUT_OFFICER",
                      is_active: true,
                      allowed_ips: [],
                      max_single_approval_ngn: 50000,
                    },
                    error: null,
                  }),
                }),
              }),
            };
          }),
        },
      }));

      const { requireAdminAccess } = await import("@/lib/security/adminRbac");
      const req = new NextRequest("https://paayh.com/api/admin/payouts");

      // L2 officer succeeds on payouts:retry
      const allowed = await requireAdminAccess(req, "payouts:retry");
      expect(allowed.response).toBeNull();
      expect(allowed.admin?.email).toBe("l2officer@paayh.com");
      expect(allowed.access?.role).toBe("L2_PAYOUT_OFFICER");

      // L2 officer is denied on payouts:process_batch (L3/L4)
      const denied = await requireAdminAccess(req, "payouts:process_batch");
      expect(denied.response?.status).toBe(403);
      expect(denied.admin).toBeNull();

      await new Promise((r) => setTimeout(r, 10));
      expect(trackFp).toHaveBeenCalledWith("l2officer@paayh.com", req);
      expect(recordSig).toHaveBeenCalledWith(
        "admin_access_denied",
        expect.objectContaining({ email: "l2officer@paayh.com" })
      );
    });

    it("denies unknown authenticated email (not in ADMIN_EMAIL and not in admin_roles)", async () => {
      const recordSig = vi.fn(async () => {});
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: recordSig,
        trackAdminFingerprint: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminIdentity: vi.fn(async () => ({ email: "random@example.com" })),
        verifyAdminUser: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
          }),
        },
      }));

      const { requireAdminAccess } = await import("@/lib/security/adminRbac");
      const gate = await requireAdminAccess(
        new NextRequest("https://paayh.com/api/admin/stats"),
        "admin:read"
      );
      expect(gate.response?.status).toBe(403);
      expect(recordSig).toHaveBeenCalledWith(
        "admin_access_denied",
        expect.objectContaining({ email: "random@example.com" })
      );
    });

    it("allows explicit ADMIN_EMAIL owner bootstrap with loud warning on 42P01 in strict production, does NOT cache it, and fails closed on transient DB errors", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const redisSet = vi.fn(async () => "OK");
      let dbResponse: any = { data: null, error: { code: "42P01", message: 'relation "public.admin_roles" does not exist' } };

      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("VITEST", "");

      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: redisSet },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => dbResponse,
              }),
            }),
          }),
        },
      }));

      const { resolveAdminRole } = await import("@/lib/security/adminRbac");

      // 1. 42P01 + explicit owner => owner_bootstrap WITH loud warning, NOT cached
      const ownerRes = await resolveAdminRole("owner@paayh.com");
      expect(ownerRes.isActive).toBe(true);
      expect(ownerRes.role).toBe("L4_SUPER_ADMIN");
      expect(ownerRes.source).toBe("owner_bootstrap");
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("42P01"));
      expect(redisSet).not.toHaveBeenCalled();

      // 2. 42P01 + non-owner => denied
      const nonOwnerRes = await resolveAdminRole("stranger@paayh.com");
      expect(nonOwnerRes.isActive).toBe(false);
      expect(nonOwnerRes.source).toBe("denied");
      expect(redisSet).not.toHaveBeenCalled();

      // 3. Transient DB error (500 / timeout) => strictly FAIL CLOSED even for owner, NOT cached
      dbResponse = { data: null, error: { code: "57014", message: "statement timeout" } };
      const transientRes = await resolveAdminRole("owner@paayh.com");
      expect(transientRes.isActive).toBe(false);
      expect(transientRes.source).toBe("denied");
      expect(redisSet).not.toHaveBeenCalled();

      errSpy.mockRestore();
    });

    it("never bypasses email_verified for admin access (including Apple private relay) in bearerAndAdminVerifier", async () => {
      const getSessionMock = vi.fn(async () => ({
        user: {
          sub: "apple|001234.abcdef",
          email: "abc@privaterelay.appleid.com",
          email_verified: false,
        },
      }));
      vi.doMock("@/lib/auth0", () => ({
        auth0: { getSession: getSessionMock },
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: vi.fn(async () => {}),
        trackAdminFingerprint: vi.fn(async () => {}),
      }));

      const { resolveAuthenticatedEmailCore, verifyAdminUserCore } = await import(
        "@/lib/auth/bearerAndAdminVerifier"
      );

      const req = new NextRequest("https://paayh.com/api/admin/stats");

      // Normal user flow still permits Apple private relay
      const normalRes = await resolveAuthenticatedEmailCore(
        req,
        "auth.paayh.com",
        async () => ({ allowed: true }),
        { allowMobileHeader: false }
      );
      expect(normalRes.email).toBe("abc@privaterelay.appleid.com");

      // Strict requireEmailVerified rejects unverified Apple private relay
      const strictRes = await resolveAuthenticatedEmailCore(
        req,
        "auth.paayh.com",
        async () => ({ allowed: true }),
        { allowMobileHeader: false, requireEmailVerified: true }
      );
      expect(strictRes.email).toBeNull();

      // verifyAdminUserCore rejects unverified / undefined email_verified cookie sessions
      getSessionMock.mockResolvedValue({
        user: {
          sub: "apple|001234.abcdef",
          email: "owner@paayh.com",
          email_verified: undefined as any,
        },
      });
      const adminRes = await verifyAdminUserCore(
        req,
        async (_r, opts) => {
          expect(opts?.requireEmailVerified).toBe(true);
          return "owner@paayh.com";
        },
        { skipEnvAdminEmailCheck: true }
      );
      expect(adminRes).toBeNull();

      // Verified email succeeds with skipEnvAdminEmailCheck even if not in ADMIN_EMAIL
      getSessionMock.mockResolvedValue({
        user: {
          sub: "auth0|staff1",
          email: "staff@paayh.com",
          email_verified: true,
        },
      });
      const staffRes = await verifyAdminUserCore(
        req,
        async () => "staff@paayh.com",
        { skipEnvAdminEmailCheck: true }
      );
      expect(staffRes).toEqual({ email: "staff@paayh.com" });
    });

    it("app/admin/page.tsx uses resolveAdminRole and passes adminRole (not hardcoded isAdmin: true)", () => {
      const src = fs.readFileSync(path.join(ROOT, "app/admin/page.tsx"), "utf8");
      expect(src).toContain("resolveAdminRole(email)");
      expect(src).toContain("if (!access.isActive)");
      expect(src).toContain("adminRole: access.role");
      expect(src).not.toContain("isAdmin: true");
      expect(src).not.toContain("access.allowedIps");
      expect(src).not.toContain("allowedIps:");
    });
  });

  // =========================================================================
  // 2. Audit durability & Redis daily-limit mid-flight disconnect fix
  // =========================================================================
  describe("2. adminGuard & adminAudit durability + Redis disconnect handling", () => {
    it("recordAdminAuditTrail checks { error } from insert, logs loudly, and returns { ok: false }", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let insertRes: any = { error: { code: "42501", message: "permission denied for admin_audit_logs" } };

      vi.doMock("@/lib/redis", () => ({
        default: { eval: vi.fn() },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            insert: vi.fn(async () => insertRes),
          }),
        },
      }));

      const { recordAdminAuditTrail } = await import("@/lib/security/adminGuard");
      const req = new NextRequest("https://paayh.com/api/admin/transactions", {
        headers: { "x-real-ip": "203.0.113.10", "user-agent": "Vitest/1.0" },
      });

      const failRes = await recordAdminAuditTrail({
        adminEmail: "owner@paayh.com",
        action: "test_action",
        reason: "testing failure",
        req,
      });
      expect(failRes.ok).toBe(false);
      expect(failRes.error).toContain("permission denied");
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to persist admin_audit_logs row"),
        expect.objectContaining({ action: "test_action", code: "42501" })
      );

      insertRes = { error: null };
      const okRes = await recordAdminAuditTrail({
        adminEmail: "owner@paayh.com",
        action: "test_action_ok",
        reason: "testing success",
        req,
      });
      expect(okRes).toEqual({ ok: true });
      errSpy.mockRestore();
    });

    it("recordAdminAudit forwards IP/UA when req is provided and surfaces insert { error }", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let capturedRows: Array<Record<string, any>> = [];
      let insertRes: any = { error: { code: "23502", message: "null value violation" } };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            insert: vi.fn(async (rows: any[]) => {
              capturedRows = rows;
              return insertRes;
            }),
          }),
        },
      }));

      const { recordAdminAudit } = await import("@/lib/admin/adminAudit");
      const req = new NextRequest("https://paayh.com/api/admin/users", {
        headers: { "x-real-ip": "198.51.100.7", "user-agent": "AdminAgent/2.0" },
      });

      const res = await recordAdminAudit(
        "owner@paayh.com",
        "ban_user",
        "u-1",
        "user",
        "fraud",
        { status: "active" },
        { status: "banned" },
        req
      );
      expect(res.ok).toBe(false);
      expect(capturedRows?.[0]?.new_state?._security_context).toMatchObject({
        ip: "198.51.100.7",
        user_agent: "AdminAgent/2.0",
      });
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining("adminAudit: Failed to persist admin_audit_logs row"),
        expect.objectContaining({ action: "ban_user", code: "23502" })
      );

      insertRes = { error: null };
      const okRes = await recordAdminAudit("owner@paayh.com", "unban_user", "u-1");
      expect(okRes).toEqual({ ok: true });
      errSpy.mockRestore();
    });

    it("checkAdminVelocityLimit returns RATE_LIMIT_UNAVAILABLE (503) instead of false DAILY_LIMIT (Current: ₦0) when Redis eval returns null/undefined/malformed", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const evalMock = vi.fn();
      const recordSignalMock = vi.fn(async () => {});

      vi.doMock("@/lib/redis", () => ({
        default: { eval: evalMock },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: recordSignalMock,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                in: () => ({
                  gte: () => ({
                    limit: async () => ({ data: [], error: null }),
                  }),
                }),
              }),
            }),
          }),
        },
      }));

      const { checkAdminVelocityLimit } = await import("@/lib/security/adminGuard");

      for (const badReturn of [null, undefined, "OK", [0, "UNKNOWN_CODE", "0", "0"]]) {
        evalMock.mockResolvedValueOnce(badReturn);
        const res = await checkAdminVelocityLimit("owner@paayh.com", 5000);
        expect(res.allowed).toBe(false);
        expect(res.code).toBe("RATE_LIMIT_UNAVAILABLE");
        expect(res.statusCode).toBe(503);
        expect(res.reason).not.toContain("Current: ₦0");
        expect(res.reason).not.toContain("daily velocity limit exceeded");
      }

      // Should NOT have emitted admin_velocity_limit for infra unavailability
      await new Promise((r) => setTimeout(r, 10));
      expect(recordSignalMock).not.toHaveBeenCalled();

      // Real DAILY_LIMIT still works properly
      evalMock.mockResolvedValueOnce([0, "DAILY_LIMIT", "195000", "2"]);
      const dailyBlocked = await checkAdminVelocityLimit("owner@paayh.com", 10000);
      expect(dailyBlocked.allowed).toBe(false);
      expect(dailyBlocked.code).toBe("DAILY_LIMIT");
      expect(dailyBlocked.statusCode).toBe(429);

      errSpy.mockRestore();
    });
  });

  // =========================================================================
  // 3. Durable readonly_lockdown (Postgres system_controls + Redis mirror)
  // =========================================================================
  describe("3. Durable readonly_lockdown migration, persistence & Redis-restart fallback", () => {
    it("migration 20261226160000 adds durable readonly_lockdown columns safely with RLS", () => {
      const sqlPath = path.join(
        ROOT,
        "supabase/migrations/20261226160000_durable_readonly_lockdown_rec3.sql"
      );
      const sql = fs.readFileSync(sqlPath, "utf8");
      expect(sql).toContain("ADD COLUMN IF NOT EXISTS readonly_lockdown BOOLEAN NOT NULL DEFAULT FALSE");
      expect(sql).toContain("ADD COLUMN IF NOT EXISTS readonly_lockdown_updated_at TIMESTAMPTZ");
      expect(sql).toContain("ADD COLUMN IF NOT EXISTS readonly_lockdown_by TEXT");
      expect(sql).toContain("ADD COLUMN IF NOT EXISTS readonly_lockdown_reason TEXT");
      expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
      expect(sql).toContain("REVOKE ALL ON TABLE public.system_controls FROM PUBLIC, anon, authenticated");
    });

    it("readReadonlyLockdownState falls back to durable Postgres when Redis key is missing and re-hydrates Redis", async () => {
      const redisStore = new Map<string, string>();
      const redisSet = vi.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
        return "OK";
      });

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
          set: redisSet,
          del: vi.fn(async (k: string) => {
            redisStore.delete(k);
            return 1;
          }),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { readonly_lockdown: true },
                  error: null,
                }),
              }),
            }),
          }),
        },
      }));

      const { readReadonlyLockdownState, READONLY_LOCKDOWN_REDIS_KEY } = await import(
        "@/lib/security/readonlyLockdown"
      );

      // Redis empty (simulated restart), Postgres still has readonly_lockdown = true
      expect(await readReadonlyLockdownState()).toBe(true);
      expect(redisSet).toHaveBeenCalledWith(READONLY_LOCKDOWN_REDIS_KEY, "1");
    });

    it("setReadonlyLockdownState persists to Postgres first, mirrors to Redis, rolls back on Redis failure, and returns 503 on DB error", async () => {
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      let dbActive = false;
      let dbUpsertError: any = null;
      let redisReady = true;
      let redisSetError: Error | null = null;
      const upsertEvents: any[] = [];
      const redisSet = vi.fn(async () => {
        if (redisSetError) throw redisSetError;
        return "OK";
      });
      const redisDel = vi.fn(async () => 1);

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: redisSet,
          del: redisDel,
        },
        isRedisReady: () => redisReady,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: { readonly_lockdown: dbActive },
                  error: null,
                }),
              }),
            }),
            upsert: vi.fn(async (payload: any) => {
              upsertEvents.push(payload);
              if (dbUpsertError) return { error: dbUpsertError };
              dbActive = Boolean(payload.readonly_lockdown);
              return { error: null };
            }),
          }),
        },
      }));

      const { setReadonlyLockdownState } = await import("@/lib/security/readonlyLockdown");

      // 1. Redis offline -> 503 without touching Postgres
      redisReady = false;
      const offlineRes = await setReadonlyLockdownState({
        enable: true,
        adminEmail: "owner@paayh.com",
      });
      expect(offlineRes.ok).toBe(false);
      expect(offlineRes.statusCode).toBe(503);
      expect(upsertEvents).toHaveLength(0);

      // 2. DB upsert error -> 503 without calling Redis
      redisReady = true;
      dbUpsertError = { code: "57014", message: "db timeout" };
      const dbFailRes = await setReadonlyLockdownState({
        enable: true,
        adminEmail: "owner@paayh.com",
      });
      expect(dbFailRes.ok).toBe(false);
      expect(dbFailRes.statusCode).toBe(503);
      expect(redisSet).not.toHaveBeenCalled();

      // 3. Redis write failure -> rolls back Postgres to false and returns 503
      upsertEvents.length = 0;
      dbUpsertError = null;
      redisSetError = new Error("CLUSTERDOWN");
      const rollbackRes = await setReadonlyLockdownState({
        enable: true,
        adminEmail: "owner@paayh.com",
      });
      expect(rollbackRes.ok).toBe(false);
      expect(rollbackRes.statusCode).toBe(503);
      expect(dbActive).toBe(false);
      expect(upsertEvents.map((e) => e.readonly_lockdown)).toEqual([true, false]);

      // 4. Success enable + lift
      redisSetError = null;
      const enableRes = await setReadonlyLockdownState({
        enable: true,
        adminEmail: "owner@paayh.com",
        reason: "Incident #42",
      });
      expect(enableRes.ok).toBe(true);
      expect(enableRes.readonlyLockdown).toBe(true);
      expect(dbActive).toBe(true);
      expect(redisSet).toHaveBeenCalledWith("system:readonly_lockdown", "1");

      const liftRes = await setReadonlyLockdownState({
        enable: false,
        adminEmail: "owner@paayh.com",
        reason: "Resolved",
      });
      expect(liftRes.ok).toBe(true);
      expect(liftRes.readonlyLockdown).toBe(false);
      expect(dbActive).toBe(false);
      expect(redisDel).toHaveBeenCalledWith("system:readonly_lockdown");

      errSpy.mockRestore();
    });

    it("blocks L1_SUPPORT/L2/L3 from toggling readonly_lockdown on POST /api/admin/security-signals", async () => {
      for (const role of ["L1_SUPPORT", "L2_PAYOUT_OFFICER", "L3_FINANCE_RISK"] as const) {
        vi.resetModules();
        vi.doMock("@/lib/authHelper", () => ({
          verifyAdminIdentity: vi.fn(async () => ({ email: `${role.toLowerCase()}@paayh.com` })),
          verifyAdminUser: vi.fn(async () => null),
        }));
        vi.doMock("@/lib/redis", () => ({
          default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
          isRedisReady: () => true,
        }));
        vi.doMock("@/lib/security/securitySignals", () => ({
          recordSecuritySignal: vi.fn(async () => {}),
          trackAdminFingerprint: vi.fn(async () => {}),
        }));
        vi.doMock("@/lib/utils/dbAdmin", () => ({
          default: {
            from: () => ({
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      email: `${role.toLowerCase()}@paayh.com`,
                      role,
                      is_active: true,
                      allowed_ips: [],
                      max_single_approval_ngn: 50000,
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          },
        }));

        const { POST } = await import("@/app/api/admin/security-signals/route");
        const res = await POST(
          new NextRequest("https://paayh.com/api/admin/security-signals", {
            method: "POST",
            body: JSON.stringify({ action: "toggle_readonly_lockdown", enable: false }),
          })
        );
        expect(res.status).toBe(403);
      }
    });
  });

  // =========================================================================
  // 4. L1_SUPPORT scoping & CSV export hygiene
  // =========================================================================
  describe("4. L1_SUPPORT RBAC scoping & CSV export security headers + auditing", () => {
    function mockAdminRole(email: string, role: string) {
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminIdentity: vi.fn(async () => ({ email })),
        verifyAdminUser: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
          eval: vi.fn(async () => [1, 60]),
          hscan: vi.fn(async () => ["0", []]),
        },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: vi.fn(async () => {}),
        trackAdminFingerprint: vi.fn(async () => {}),
        markUserOnline: vi.fn(),
        getOnlineUserCounts: vi.fn(async () => ({ available: true, onlineNow: 1 })),
        getSecuritySignalsSnapshot: vi.fn(async () => ({ available: true, signals: [] })),
        listBlockedIps: vi.fn(async () => []),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const client = {
          from: (table: string) => {
            if (table === "admin_roles") {
              return {
                select: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        email,
                        role,
                        is_active: true,
                        allowed_ips: [],
                        max_single_approval_ngn: 50000,
                      },
                      error: null,
                    }),
                  }),
                }),
              };
            }
            const chain: any = {
              select: () => chain,
              eq: () => chain,
              in: () => chain,
              order: () => chain,
              range: async () => ({ data: [], count: 0, error: null }),
              limit: async () => ({ data: [], error: null }),
              insert: async () => ({ error: null }),
              maybeSingle: async () => ({ data: null, error: null }),
            };
            return chain;
          },
          rpc: async () => ({ data: null, error: null }),
        };
        return { default: client, supabaseReadOnly: client };
      });
    }

    it("blocks L1_SUPPORT from Master Statement CSV, user statement export, recovery, reconciliation, requests, queues, and security-signals", async () => {
      mockAdminRole("support@paayh.com", "L1_SUPPORT");

      const { GET: getTx } = await import("@/app/api/admin/transactions/route");
      const { GET: getUsers } = await import("@/app/api/admin/users/route");
      const { GET: getRecovery } = await import("@/app/api/admin/recovery/route");
      const { GET: getReconcile } = await import("@/app/api/admin/reconciliation/route");
      const { GET: getRequests } = await import("@/app/api/admin/requests/route");
      const { GET: getQueues } = await import("@/app/api/admin/queues/route");
      const { GET: getSignals } = await import("@/app/api/admin/security-signals/route");

      expect((await getTx(new NextRequest("https://paayh.com/api/admin/transactions?exportCsv=true"))).status).toBe(403);
      expect((await getTx(new NextRequest("https://paayh.com/api/admin/transactions"))).status).toBe(403);
      expect((await getUsers(new NextRequest("https://paayh.com/api/admin/users?type=user_statement&userId=u1&exportCsv=true"))).status).toBe(403);
      expect((await getRecovery(new NextRequest("https://paayh.com/api/admin/recovery?mode=detail&id=1"))).status).toBe(403);
      expect((await getReconcile(new NextRequest("https://paayh.com/api/admin/reconciliation"))).status).toBe(403);
      expect((await getRequests(new NextRequest("https://paayh.com/api/admin/requests"))).status).toBe(403);
      expect((await getQueues(new NextRequest("https://paayh.com/api/admin/queues"))).status).toBe(403);
      expect((await getSignals(new NextRequest("https://paayh.com/api/admin/security-signals"))).status).toBe(403);
    });

    it("Master Statement CSV export enforces security headers, audits row count/filters without PII, and rate-limits bursts", async () => {
      const auditCalls: any[] = [];
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminIdentity: vi.fn(async () => ({ email: "finance@paayh.com" })),
        verifyAdminUser: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async (entry: any) => {
          auditCalls.push(entry);
          return { ok: true };
        }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
        },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        recordSecuritySignal: vi.fn(async () => {}),
        trackAdminFingerprint: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const client = {
          from: (table: string) => {
            if (table === "admin_roles") {
              return {
                select: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        email: "finance@paayh.com",
                        role: "L3_FINANCE_RISK",
                        is_active: true,
                        allowed_ips: [],
                        max_single_approval_ngn: 250000,
                      },
                      error: null,
                    }),
                  }),
                }),
              };
            }
            const chain: any = {
              select: () => chain,
              eq: () => chain,
              order: () => chain,
              limit: async () => ({
                data: [
                  {
                    id: "tx-1",
                    created_at: "2026-12-26T10:00:00.000Z",
                    reference: "ref_1",
                    user_email: "secret-user@example.com",
                    type: "withdrawal",
                    amount: 1000,
                    status: "success",
                    description: "Withdrawal",
                    metadata: { account_last4: "4321" },
                  },
                ],
                error: null,
              }),
            };
            return chain;
          },
        };
        return { default: client, supabaseReadOnly: client };
      });

      const { GET } = await import("@/app/api/admin/transactions/route");
      const { clearInMemoryRateLimitPrefix } = await import("@/lib/edgeRateLimit");
      clearInMemoryRateLimitPrefix("admin_master_csv");

      const res = await GET(
        new NextRequest(
          "https://paayh.com/api/admin/transactions?exportCsv=true&email=secret-user@example.com"
        )
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/csv");
      expect(res.headers.get("cache-control")).toBe("no-store, no-cache, must-revalidate, max-age=0");
      expect(res.headers.get("pragma")).toBe("no-cache");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-audit-log-status")).toBe("ok");

      expect(auditCalls).toHaveLength(1);
      expect(auditCalls[0].action).toBe("export_master_statement_csv");
      expect(auditCalls[0].newState.rowCount).toBe(1);
      expect(auditCalls[0].newState.filters.hasEmailFilter).toBe(true);
      // Never leak target user PII into audit log
      expect(JSON.stringify(auditCalls[0])).not.toContain("secret-user@example.com");

      // Exhaust 5/min rate limit => 6th request gets 429
      for (let i = 0; i < 4; i++) {
        const ok = await GET(new NextRequest("https://paayh.com/api/admin/transactions?exportCsv=true"));
        expect(ok.status).toBe(200);
      }
      const rateLimited = await GET(
        new NextRequest("https://paayh.com/api/admin/transactions?exportCsv=true")
      );
      expect(rateLimited.status).toBe(429);
    });

    it("app/api/admin/payouts/route.ts uses requireAdminAccess instead of verifyAdminUser", () => {
      const src = fs.readFileSync(path.join(ROOT, "app/api/admin/payouts/route.ts"), "utf8");
      expect(src).toContain('requireAdminAccess(req, "payouts:read")');
      expect(src).not.toContain("verifyAdminUser");
    });

    it("prevents Apple private relay / unverified bearer token L1 & L2 cache bypass on requireEmailVerified routes", async () => {
      const crypto = await import("node:crypto");
      const opaqueToken = "opaque_apple_relay_token_123456";
      const digest = crypto.createHash("sha256").update(opaqueToken).digest("hex");
      const redisStore = new Map<string, string>();
      const fetchSpy = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          sub: "apple|009988.priv",
          email: "relay@privaterelay.appleid.com",
          email_verified: false,
        }),
      }));
      vi.stubGlobal("fetch", fetchSpy);

      vi.doMock("@/lib/auth0", () => ({
        auth0: { getSession: vi.fn(async () => null) },
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
          set: vi.fn(async (k: string, v: string) => {
            redisStore.set(k, v);
            return "OK";
          }),
          del: vi.fn(async (k: string) => {
            redisStore.delete(k);
            return 1;
          }),
        },
        isRedisReady: () => true,
      }));

      const { resolveAuthenticatedEmailCore, tokenCache, invalidTokenCache } = await import(
        "@/lib/auth/bearerAndAdminVerifier"
      );
      tokenCache.clear();
      invalidTokenCache.clear();

      const req = new NextRequest("https://paayh.com/api/admin/stats", {
        headers: { Authorization: `Bearer ${opaqueToken}` },
      });

      // 1. Regular user flow allows Apple relay and populates L1 + L2 with emailVerified: false
      const userRes = await resolveAuthenticatedEmailCore(
        req,
        "auth.paayh.com",
        async () => ({ allowed: true }),
        { allowMobileHeader: false }
      );
      expect(userRes.email).toBe("relay@privaterelay.appleid.com");
      expect(tokenCache.get(digest)?.emailVerified).toBe(false);
      expect(JSON.parse(redisStore.get(`auth:bearer:${digest}`) || "{}").emailVerified).toBe(false);

      // 2. Admin flow (requireEmailVerified: true) MUST reject cached L1 token
      const adminL1Res = await resolveAuthenticatedEmailCore(
        req,
        "auth.paayh.com",
        async () => ({ allowed: true }),
        { allowMobileHeader: false, requireEmailVerified: true }
      );
      expect(adminL1Res.email).toBeNull();

      // 3. Admin flow MUST also reject cached L2 Redis token when L1 is cold
      tokenCache.clear();
      const adminL2Res = await resolveAuthenticatedEmailCore(
        req,
        "auth.paayh.com",
        async () => ({ allowed: true }),
        { allowMobileHeader: false, requireEmailVerified: true }
      );
      expect(adminL2Res.email).toBeNull();

      // 4. Legacy Redis entry lacking emailVerified MUST bypass cache and re-verify via /userinfo
      redisStore.set(
        `auth:bearer:${digest}`,
        JSON.stringify({ email: "relay@privaterelay.appleid.com", expMs: Date.now() + 60_000 })
      );
      const callsBefore = fetchSpy.mock.calls.length;
      const legacyAdminRes = await resolveAuthenticatedEmailCore(
        req,
        "auth.paayh.com",
        async () => ({ allowed: true }),
        { allowMobileHeader: false, requireEmailVerified: true }
      );
      expect(legacyAdminRes.email).toBeNull();
      expect(fetchSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    });

    it("does not trigger owner_bootstrap on non-42P01 errors mentioning 'does not exist'", async () => {
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: null,
                  error: { code: "42703", message: "column max_single_approval_ngn does not exist" },
                }),
              }),
            }),
          }),
        },
      }));

      const { resolveAdminRole } = await import("@/lib/security/adminRbac");
      const res = await resolveAdminRole("owner@paayh.com");
      expect(res.isActive).toBe(false);
      expect(res.source).toBe("denied");
    });

    it("readonlyLockdown classifies transient errors accurately and preserves prior metadata on Redis rollback", async () => {
      const upserts: any[] = [];
      let dbError: any = { code: "57014", message: "statement timeout reading readonly_lockdown" };
      let redisSetShouldThrow = false;

      vi.doMock("@/lib/redis", () => ({
        default: {
          get: vi.fn(async () => null),
          set: vi.fn(async () => {
            if (redisSetShouldThrow) throw new Error("Redis write timeout");
            return "OK";
          }),
          del: vi.fn(async () => 1),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () =>
                  dbError
                    ? { data: null, error: dbError }
                    : {
                        data: {
                          readonly_lockdown: false,
                          readonly_lockdown_updated_at: "2026-12-20T00:00:00.000Z",
                          readonly_lockdown_by: "orig-super@paayh.com",
                          readonly_lockdown_reason: "Original baseline",
                        },
                        error: null,
                      },
              }),
            }),
            upsert: vi.fn(async (payload: any) => {
              upserts.push(payload);
              return { error: null };
            }),
          }),
        },
      }));

      const { readDurableReadonlyLockdownFromDb, setReadonlyLockdownState } = await import(
        "@/lib/security/readonlyLockdown"
      );
      const transient = await readDurableReadonlyLockdownFromDb();
      expect(transient.missingSchema).toBe(false);
      expect(transient.error).toContain("timeout");

      dbError = null;
      redisSetShouldThrow = true;
      const failRes = await setReadonlyLockdownState({
        enable: true,
        adminEmail: "actor@paayh.com",
        reason: "Enable lockdown",
      });
      expect(failRes.ok).toBe(false);
      expect(failRes.statusCode).toBe(503);
      expect(upserts).toHaveLength(2);
      expect(upserts[1]).toMatchObject({
        readonly_lockdown: false,
        readonly_lockdown_updated_at: "2026-12-20T00:00:00.000Z",
        readonly_lockdown_by: "orig-super@paayh.com",
        readonly_lockdown_reason: "Original baseline",
      });
    });

    it("propagates HTTP 503 RATE_LIMIT_UNAVAILABLE from checkAdminVelocityLimit callers", async () => {
      vi.doMock("@/lib/security/adminRbac", () => ({
        requireAdminAccess: vi.fn(async () => ({
          admin: { email: "super@paayh.com" },
          access: {
            email: "super@paayh.com",
            role: "L4_SUPER_ADMIN",
            isActive: true,
            allowedIps: [],
            maxSingleApprovalNgn: 100_000_000,
            source: "db",
          },
          response: null,
        })),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        checkAdminVelocityLimit: vi.fn(async () => ({
          allowed: false,
          code: "RATE_LIMIT_UNAVAILABLE",
          statusCode: 503,
          reason: "Unable to verify admin velocity limits (RATE_LIMIT_UNAVAILABLE). Retry shortly.",
        })),
        requiresDualApproval: vi.fn(() => false),
        createPendingAdminRequest: vi.fn(),
        recordAdminAuditTrail: vi.fn(async () => ({ ok: true })),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: { id: "tx-1", amount: 5000, user_email: "a@example.com", metadata: {} },
                      error: null,
                    }),
                  }),
                }),
                in: () => ({
                  order: () => ({
                    limit: async () => ({
                      data: [
                        {
                          id: "wd-1",
                          reference: "wd-ref-1",
                          amount: 5000,
                          user_email: "a@example.com",
                          status: "queued",
                          metadata: { bankCode: "058" },
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }),
        },
      }));

      const { POST: reversePost } = await import("@/app/api/admin/transfers/reverse/route");
      const reverseRes = await reversePost(
        new NextRequest("https://paayh.com/api/admin/transfers/reverse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reference: "ref-123", reason: "Refund test" }),
        })
      );
      expect(reverseRes.status).toBe(503);
      const reverseBody = await reverseRes.json();
      expect(reverseBody.code).toBe("RATE_LIMIT_UNAVAILABLE");

      const { handleProcessAllQueuedPayouts } = await import("@/lib/admin/adminPayoutActions");
      const payoutRes = await handleProcessAllQueuedPayouts({
        adminEmail: "super@paayh.com",
        isTestMode: true,
        req: new NextRequest("https://paayh.com/api/admin/payouts", { method: "POST" }),
      });
      expect(payoutRes.status).toBe(503);
      const payoutBody = await payoutRes.json();
      expect(payoutBody.code).toBe("RATE_LIMIT_UNAVAILABLE");
    });

    it("strips financial statement rows for L1_SUPPORT in GET /api/admin/users?type=user_details and surfaces auditLogged: false on security-signals", async () => {
      let currentRole: "L1_SUPPORT" | "L3_FINANCE_RISK" | "L4_SUPER_ADMIN" = "L1_SUPPORT";
      vi.doMock("@/lib/security/adminRbac", () => ({
        hasAdminPermission: vi.fn((role: string, perm: string) => {
          if (role === "L4_SUPER_ADMIN") return true;
          if (role === "L3_FINANCE_RISK") return perm !== "system:emergency_pause";
          return perm === "admin:read";
        }),
        requireAdminAccess: vi.fn(async (_req: any, perm: string) => {
          if (perm === "system:emergency_pause" && currentRole !== "L4_SUPER_ADMIN") {
            return { admin: null, access: null, response: new Response("forbidden", { status: 403 }) };
          }
          return {
            admin: { email: `${currentRole.toLowerCase()}@paayh.com` },
            access: {
              email: `${currentRole.toLowerCase()}@paayh.com`,
              role: currentRole,
              isActive: true,
              allowedIps: [],
              maxSingleApprovalNgn: 0,
              source: "db",
            },
            response: null,
          };
        }),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));
      vi.doMock("@/lib/atwBuffer", () => ({
        getPendingAtwScoreDelta: vi.fn(async () => 0),
        getPendingAtwScoreDeltas: vi.fn(async () => ({})),
      }));
      vi.doMock("@/lib/admin/adminUsersQueryHandlers", () => ({
        handleGetUserDetails: vi.fn(async () => {
          const { NextResponse } = await import("next/server");
          return NextResponse.json({
            user: { id: "u1", email: "user@example.com" },
            statement: [{ id: "p1", amount: 5000 }],
            campaigns: { ads: [], activeAds: [], news: [], activeNews: [] },
          });
        }),
        handleExportUserStatement: vi.fn(),
        handleGetStats: vi.fn(),
        handleGetUsersList: vi.fn(),
      }));

      const { GET: getUsers } = await import("@/app/api/admin/users/route");
      const l1Res = await getUsers(
        new NextRequest("https://paayh.com/api/admin/users?type=user_details&email=user@example.com")
      );
      expect(l1Res.status).toBe(200);
      const l1Body = await l1Res.json();
      expect(l1Body.statement).toEqual([]);
      expect(l1Body.statementRestricted).toBe(true);

      currentRole = "L3_FINANCE_RISK";
      const l3Res = await getUsers(
        new NextRequest("https://paayh.com/api/admin/users?type=user_details&email=user@example.com")
      );
      expect(l3Res.status).toBe(200);
      const l3Body = await l3Res.json();
      expect(l3Body.statement).toHaveLength(1);
      expect(l3Body.statementRestricted).toBeUndefined();

      currentRole = "L4_SUPER_ADMIN";
      vi.doMock("@/lib/security/readonlyLockdown", () => ({
        readReadonlyLockdownState: vi.fn(async () => false),
        setReadonlyLockdownState: vi.fn(async () => ({
          ok: true,
          statusCode: 200,
          readonlyLockdown: true,
          previousState: false,
        })),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async () => ({ ok: false, error: "insert_failed" })),
      }));
      vi.doMock("@/lib/security/securitySignals", () => ({
        markUserOnline: vi.fn(),
        getOnlineUserCounts: vi.fn(async () => ({})),
        getSecuritySignalsSnapshot: vi.fn(async () => ({})),
      }));
      vi.spyOn(console, "error").mockImplementation(() => {});

      const { POST: signalsPost } = await import("@/app/api/admin/security-signals/route");
      const sigRes = await signalsPost(
        new NextRequest("https://paayh.com/api/admin/security-signals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "toggle_readonly_lockdown", enable: true }),
        })
      );
      expect(sigRes.status).toBe(200);
      const sigBody = await sigRes.json();
      expect(sigBody.auditLogged).toBe(false);
    });
  });
});
