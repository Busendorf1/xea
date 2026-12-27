import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const PAST_ISO = new Date(Date.now() - 60 * 60_000).toISOString();
const FUTURE_ISO = new Date(Date.now() + 60 * 60_000).toISOString();
const REQ = new NextRequest("https://paayh.com/api/admin/payouts", {
  method: "POST",
  headers: { "user-agent": "vitest-step5" },
});

function loadEdgeLedgerSeal(envMap: Record<string, string | undefined>) {
  const filePath = path.resolve(process.cwd(), "supabase/functions/_shared/ledgerSeal.ts");
  const source = fs.readFileSync(filePath, "utf8");
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
    },
  }).outputText;

  const mod = { exports: {} as Record<string, any> };
  const denoStub = {
    env: {
      get: (k: string) => envMap[k],
    },
  };
  const fn = new Function("exports", "module", "Deno", transpiled);
  fn(mod.exports, mod, denoStub);
  return mod.exports;
}

describe("Step 5 — H1.6 & H3.8: payoutApprovals expiry, race conditions & audit req threading", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("checkOrCreatePayoutApproval expires stale active approval and creates a fresh pending_checker request", async () => {
    const auditMock = vi.fn().mockResolvedValue({ ok: false, error: "audit_down" });
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const updatePayloads: any[] = [];
    const insertedPayloads: any[] = [];

    const fromMock = vi.fn((table: string) => {
      expect(table).toBe("payout_approval_requests");
      return {
        select: () => ({
          eq: () => ({
            eq: () => ({
              in: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: "apr-expired-1",
                        reference: "wdr_exp_1",
                        request_type: "single_payout",
                        status: "approved",
                        gross_amount: 100_000,
                        net_amount: 99_940,
                        expires_at: PAST_ISO,
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          }),
        }),
        update: (payload: any) => {
          updatePayloads.push(payload);
          return {
            eq: () => ({
              in: () => ({
                select: () => ({
                  maybeSingle: async () => ({ data: { id: "apr-expired-1" }, error: null }),
                }),
              }),
            }),
          };
        },
        insert: (payload: any) => {
          insertedPayloads.push(payload);
          return {
            select: () => ({
              single: async () => ({
                data: { id: "apr-fresh-2", status: "pending_checker" },
                error: null,
              }),
            }),
          };
        },
      };
    });

    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { from: fromMock } }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: auditMock }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: vi.fn().mockResolvedValue(undefined),
    }));

    const { checkOrCreatePayoutApproval } = await import("@/lib/security/payoutApprovals");
    const res = await checkOrCreatePayoutApproval({
      reference: "wdr_exp_1",
      requestType: "single_payout",
      grossAmount: 100_000,
      netAmount: 99_940,
      instantMaxNgn: 50_000,
      makerEmail: "maker@paayh.com",
      makerRole: "L2_PAYOUT_OFFICER",
      reason: "Retry expired approval",
      req: REQ,
    });

    expect(res.readyToExecute).toBe(false);
    expect(res.status).toBe("pending_checker");
    expect(res.requestId).toBe("apr-fresh-2");
    expect(res.httpStatus).toBe(202);
    expect(updatePayloads).toHaveLength(1);
    expect(updatePayloads[0].status).toBe("expired");
    expect(insertedPayloads).toHaveLength(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "payout_approval_expired", req: REQ })
    );
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "payout_approval_requested", req: REQ })
    );
    // H3.8: logs loudly when recordAdminAuditTrail returns { ok: false }
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("[payoutApprovals] CRITICAL"),
      expect.objectContaining({ error: "audit_down" })
    );
  });

  it("checkOrCreatePayoutApproval returns 409 on unique conflict (23505) during insert", async () => {
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                in: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () => ({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
          insert: () => ({
            select: () => ({
              single: async () => ({ data: null, error: { code: "23505", message: "duplicate" } }),
            }),
          }),
        }),
      },
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn().mockResolvedValue({ ok: true }),
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: vi.fn().mockResolvedValue(undefined),
    }));

    const { checkOrCreatePayoutApproval } = await import("@/lib/security/payoutApprovals");
    const res = await checkOrCreatePayoutApproval({
      reference: "wdr_dup_1",
      grossAmount: 80_000,
      netAmount: 79_940,
      instantMaxNgn: 50_000,
      makerEmail: "maker@paayh.com",
      makerRole: "L2_PAYOUT_OFFICER",
      reason: "Concurrent create",
      req: REQ,
    });
    expect(res.success).toBe(false);
    expect(res.httpStatus).toBe(409);
    expect(res.status).toBe("conflict");
  });

  it("decidePayoutApprovalRequest expires stale pending request and refuses approval", async () => {
    const auditMock = vi.fn().mockResolvedValue({ ok: true });
    const updates: any[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: "req-exp",
                  reference: "wdr_exp_dec",
                  status: "pending_checker",
                  required_tier: "tier_2_dual",
                  maker_email: "maker@paayh.com",
                  expires_at: PAST_ISO,
                },
                error: null,
              }),
            }),
          }),
          update: (payload: any) => {
            updates.push(payload);
            return {
              eq: () => ({
                in: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: { id: "req-exp" }, error: null }),
                  }),
                }),
              }),
            };
          },
        }),
      },
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: auditMock }));

    const { decidePayoutApprovalRequest } = await import("@/lib/security/payoutApprovals");
    const res = await decidePayoutApprovalRequest({
      requestId: "req-exp",
      actorEmail: "checker@paayh.com",
      actorRole: "L3_FINANCE_RISK",
      decision: "approve",
      reason: "Approve stale request",
      req: REQ,
    });

    expect(res.success).toBe(false);
    expect(res.status).toBe("expired");
    expect(res.httpStatus).toBe(409);
    expect(updates[0].status).toBe("expired");
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "payout_approval_expired", req: REQ })
    );
  });

  it("decidePayoutApprovalRequest guards pending_checker and pending_l4 approve UPDATEs and returns 409 without bogus audit logs", async () => {
    const auditMock = vi.fn().mockResolvedValue({ ok: true });
    const neqCalls: Array<[string, any]> = [];
    const gtCalls: Array<[string, any]> = [];

    const buildChain = () => {
      const chain: any = {
        eq: () => chain,
        neq: (col: string, val: any) => {
          neqCalls.push([col, val]);
          return chain;
        },
        gt: (col: string, val: any) => {
          gtCalls.push([col, val]);
          return chain;
        },
        select: () => chain,
        maybeSingle: async () => ({ data: null, error: null }), // 0 rows matched (race loss)
      };
      return chain;
    };

    let currentRow: any = {
      id: "req-race-1",
      reference: "wdr_race",
      status: "pending_checker",
      required_tier: "tier_2_dual",
      maker_email: "maker@paayh.com",
      expires_at: FUTURE_ISO,
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: currentRow, error: null }),
            }),
          }),
          update: () => buildChain(),
        }),
      },
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: auditMock }));

    const { decidePayoutApprovalRequest } = await import("@/lib/security/payoutApprovals");

    const r1 = await decidePayoutApprovalRequest({
      requestId: "req-race-1",
      actorEmail: "checker@paayh.com",
      actorRole: "L3_FINANCE_RISK",
      decision: "approve",
      reason: "Checker approve race",
      req: REQ,
    });
    expect(r1.success).toBe(false);
    expect(r1.httpStatus).toBe(409);
    expect(neqCalls).toContainEqual(["maker_email", "checker@paayh.com"]);
    expect(gtCalls.some(([c]) => c === "expires_at")).toBe(true);
    expect(auditMock).not.toHaveBeenCalled();

    neqCalls.length = 0;
    gtCalls.length = 0;
    currentRow = {
      id: "req-race-2",
      reference: "wdr_race_l4",
      status: "pending_l4",
      required_tier: "tier_3_triple",
      maker_email: "maker@paayh.com",
      checker_email: "checker@paayh.com",
      expires_at: FUTURE_ISO,
    };

    const r2 = await decidePayoutApprovalRequest({
      requestId: "req-race-2",
      actorEmail: "super@paayh.com",
      actorRole: "L4_SUPER_ADMIN",
      decision: "approve",
      reason: "L4 approve race",
      req: REQ,
    });
    expect(r2.success).toBe(false);
    expect(r2.httpStatus).toBe(409);
    expect(neqCalls).toContainEqual(["maker_email", "super@paayh.com"]);
    expect(neqCalls).toContainEqual(["checker_email", "super@paayh.com"]);
    expect(gtCalls.some(([c]) => c === "expires_at")).toBe(true);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("markPayoutApprovalExecuted threads req to recordAdminAuditTrail", async () => {
    const auditMock = vi.fn().mockResolvedValue({ ok: true });
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          update: () => ({
            eq: () => ({
              eq: () => ({
                select: () => ({
                  maybeSingle: async () => ({ data: { id: "apr-exec-1" }, error: null }),
                }),
              }),
            }),
          }),
        }),
      },
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: auditMock }));

    const { markPayoutApprovalExecuted } = await import("@/lib/security/payoutApprovals");
    const ok = await markPayoutApprovalExecuted("apr-exec-1", "Admin@Paayh.com", REQ);
    expect(ok).toBe(true);
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        adminEmail: "admin@paayh.com",
        action: "payout_approval_executed",
        targetId: "apr-exec-1",
        req: REQ,
      })
    );
  });
});

describe("Step 5 — H3.3, L-10 & M-3: fail-closed ledger seal verification & transfer_fee parity", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    process.env.LEDGER_HMAC_SECRET = "test-ledger-hmac-secret-at-least-32-chars-long";
    delete process.env.STRICT_LEDGER_SEAL;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("H3.3: runPreDispatchSecurityGateForPayment fails closed when verifyWithdrawalLedgerSeal throws", async () => {
    const updatePayloads: any[] = [];
    const signalMock = vi.fn().mockResolvedValue(undefined);
    const gateMock = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});

    vi.doMock("@/lib/security/ledgerSeal", () => ({
      verifyWithdrawalLedgerSeal: vi.fn().mockRejectedValue(new Error("kms_timeout")),
    }));
    vi.doMock("@/lib/security/withdrawalSecurityGate", () => ({
      evaluateWithdrawalSecurityGate: gateMock,
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: signalMock,
    }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      getAutoRestoreExpiryDetails: () => ({ expired: false, anchorAt: null, ageHours: 1 }),
      restoreSingleExpiredWithdrawal: vi.fn(),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          update: (payload: any) => {
            updatePayloads.push(payload);
            return { eq: async () => ({ error: null }) };
          },
        }),
      },
    }));

    const { runPreDispatchSecurityGateForPayment } = await import("@/lib/admin/adminPayoutHelpers");
    const res = await runPreDispatchSecurityGateForPayment(
      {
        id: "p_throw",
        reference: "wdr_seal_throw",
        user_email: "alice@paayh.com",
        amount: 5000,
        status: "queued",
        metadata: {
          bankCode: "011",
          accountNumber: "0123456789",
          accountName: "Alice",
        },
      },
      "admin_single",
      "admin@paayh.com",
      { skipAutoRestore: true }
    );

    expect(res.outcome).toBe("blocked");
    if (res.outcome === "blocked") {
      expect(res.code).toBe("LEDGER_HMAC_CHECK_ERROR");
      expect(res.riskScore).toBe(100);
    }
    expect(gateMock).not.toHaveBeenCalled();
    expect(updatePayloads[0].metadata.security_status).toBe("ledger_mismatch");
    expect(updatePayloads[0].metadata.security_code).toBe("LEDGER_HMAC_CHECK_ERROR");
    expect(signalMock).toHaveBeenCalledWith(
      "withdrawal_gate_blocked",
      expect.objectContaining({ email: "alice@paayh.com" })
    );
  });

  it("L-10: verifyWithdrawalLedgerSeal reads meta.transfer_fee ?? meta.fee matching getNetDisburseAmount", async () => {
    vi.doUnmock("@/lib/security/ledgerSeal");
    const dbSeals = new Map<string, any>();
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            order: () => ({
              limit: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
              }),
            }),
            eq: (_col: string, val: string) => ({
              maybeSingle: async () => ({ data: dbSeals.get(val) || null, error: null }),
            }),
          }),
          insert: async (row: any) => {
            dbSeals.set(row.reference, row);
            return { error: null };
          },
        }),
      },
    }));

    const { recordWithdrawalLedgerSeal, verifyWithdrawalLedgerSeal } = await import(
      "@/lib/security/ledgerSeal"
    );
    const seal = await recordWithdrawalLedgerSeal({
      reference: "wdr_tf_1",
      userEmail: "bob@paayh.com",
      grossAmountNgn: 1000,
      netAmountNgn: 946.25,
      totalFeeNgn: 53.75,
      bankCode: "011",
      accountLast4: "4321",
    });

    const check = await verifyWithdrawalLedgerSeal({
      reference: "wdr_tf_1",
      user_email: "bob@paayh.com",
      amount: 1000,
      metadata: {
        transfer_fee: 53.75, // ONLY transfer_fee, no meta.fee
        net_amount: 946.25,
        bankCode: "011",
        account_last4: "4321",
        hmac_seal: seal!.rowHash,
        hmac_prev_hash: seal!.prevHash,
        hmac_seal_version: seal!.sealVersion,
      },
    });

    expect(check.valid).toBe(true);
    expect(check.source).toBe("both");
  });

  it("M-3: verifyWithdrawalLedgerSeal logs loudly and fails closed on non-42P01 DB errors", async () => {
    vi.doUnmock("@/lib/security/ledgerSeal");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: null,
                error: { code: "57014", message: "statement timeout" },
              }),
            }),
          }),
        }),
      },
    }));

    const { verifyWithdrawalLedgerSeal } = await import("@/lib/security/ledgerSeal");
    const check = await verifyWithdrawalLedgerSeal({
      reference: "wdr_m3_1",
      user_email: "bob@paayh.com",
      amount: 1000,
      metadata: { fee: 53.75, net_amount: 946.25, bankCode: "011", account_last4: "4321" },
    });

    expect(check.valid).toBe(false);
    expect(check.checked).toBe(true);
    expect(check.reason).toContain("statement timeout");
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("[ledgerSeal] Error reading ledger_hmac_seals"),
      expect.objectContaining({ reference: "wdr_m3_1", code: "57014" })
    );
  });
});

describe("Step 5 — H3.2: cross-domain secret fallbacks removed in strict production", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("withdrawalAuthToken refuses cross-domain secret fallbacks in strict prod", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    vi.stubEnv("WITHDRAWAL_AUTH_SECRET", "");
    vi.stubEnv("WITHDRAWAL_GATE_SECRET", "gate-secret-1234567890-abcdef");
    vi.stubEnv("PII_ENCRYPTION_KEY", "pii-secret-1234567890-abcdef");
    vi.stubEnv("EARN_TOKEN_SECRET", "earn-secret-1234567890-abcdef");
    vi.stubEnv("AUTH0_SECRET", "auth0-secret-1234567890-abcdef");

    const { mintWithdrawalAuthToken } = await import("@/lib/security/withdrawalAuthToken");
    const blocked = mintWithdrawalAuthToken({
      email: "user@paayh.com",
      amount: 1000,
      bankCode: "011",
      accountNumber: "0123456789",
    });
    expect(blocked).toBeNull();

    vi.stubEnv("WITHDRAWAL_AUTH_SECRET", "dedicated-withdrawal-auth-secret-32c");
    const allowed = mintWithdrawalAuthToken({
      email: "user@paayh.com",
      amount: 1000,
      bankCode: "011",
      accountNumber: "0123456789",
    });
    expect(allowed).toMatch(/^wauth:v1:/);
  });

  it("Edge ledgerSeal refuses cross-domain secret fallbacks in Deno production", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const prodEdge = loadEdgeLedgerSeal({
      DENO_ENV: "production",
      WITHDRAWAL_GATE_SECRET: "gate-secret-1234567890-abcdef",
      EARN_TOKEN_SECRET: "earn-secret-1234567890-abcdef",
      AUTH0_SECRET: "auth0-secret-1234567890-abcdef",
    });

    const supaMock = {
      from: () => ({
        select: () => ({
          order: () => ({
            limit: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
          }),
        }),
        insert: async () => ({ error: null }),
      }),
    };

    const resMissing = await prodEdge.recordWithdrawalLedgerSealEdge(supaMock, {
      reference: "wdr_edge_1",
      userEmail: "user@paayh.com",
      grossAmountNgn: 1000,
      netAmountNgn: 946.25,
      totalFeeNgn: 53.75,
      bankCode: "011",
      accountLast4: "6789",
    });
    expect(resMissing).toBeNull();
    expect(errSpy).toHaveBeenCalled();

    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn(async () =>
        new Response(JSON.stringify([{ result: "OK" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      ) as unknown as typeof fetch;

      const prodEdgeNoRedis = loadEdgeLedgerSeal({
        DENO_ENV: "production",
        LEDGER_HMAC_SECRET: "dedicated-edge-ledger-hmac-secret-32c",
      });
      const resNoRedis = await prodEdgeNoRedis.recordWithdrawalLedgerSealEdge(supaMock, {
        reference: "wdr_edge_noredis",
        userEmail: "user@paayh.com",
        grossAmountNgn: 1000,
        netAmountNgn: 946.25,
        totalFeeNgn: 53.75,
        bankCode: "011",
        accountLast4: "6789",
      });
      expect(resNoRedis).not.toBeNull();
      expect(resNoRedis.persisted).toBe(false);
      expect(resNoRedis.error).toBe("ledger_seal_lock_unavailable");

      const prodEdgeWithSecret = loadEdgeLedgerSeal({
        DENO_ENV: "production",
        LEDGER_HMAC_SECRET: "dedicated-edge-ledger-hmac-secret-32c",
        AUTH0_SECRET: "auth0-secret-1234567890-abcdef",
        UPSTASH_REDIS_REST_URL: "https://test-upstash.local",
        UPSTASH_REDIS_REST_TOKEN: "test-upstash-token",
      });
      const resOk = await prodEdgeWithSecret.recordWithdrawalLedgerSealEdge(supaMock, {
        reference: "wdr_edge_2",
        userEmail: "user@paayh.com",
        grossAmountNgn: 1000,
        netAmountNgn: 946.25,
        totalFeeNgn: 53.75,
        bankCode: "011",
        accountLast4: "6789",
      });
      expect(resOk).not.toBeNull();
      expect(resOk.persisted).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("Step 5 — H3.4: payoutSettlementService CAS exhaustion & ops error recovery", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  function mockCommon() {
    vi.doMock("@/lib/redis", () => ({
      default: { incr: vi.fn().mockResolvedValue(1), del: vi.fn().mockResolvedValue(1) },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
    }));
  }

  it("reverts payments.status and stamps needs_reconciliation=true when CAS exhausts on success", async () => {
    mockCommon();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const paymentUpdates: any[] = [];

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "42883", message: "function settle_withdrawal_atomic does not exist" },
        }),
        from: (table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: "pay_cas_succ",
                        user_email: "u@paayh.com",
                        amount: 3000,
                        status: "processing",
                        metadata: { retry_deduct_reference: "r_1" },
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (payload: any) => {
                paymentUpdates.push(payload);
                return {
                  eq: () => ({
                    in: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: { id: "pay_cas_succ" }, error: null }),
                      }),
                    }),
                    eq: async () => ({ error: null }),
                  }),
                };
              },
            };
          }
          if (table === "users") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { balance: 1000, withdrawal: 3000 },
                    error: null,
                  }),
                }),
              }),
              update: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: null, error: null }), // CAS always loses
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          throw new Error(`Unexpected table ${table}`);
        },
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_cas_1", "success", "ok");

    expect(res.success).toBe(false);
    expect(res.status).toBe("needs_reconciliation");
    expect(paymentUpdates).toHaveLength(2);
    expect(paymentUpdates[1].status).toBe("processing");
    expect(paymentUpdates[1].metadata.needs_reconciliation).toBe(true);
    expect(paymentUpdates[1].metadata.retry_deduct_reference).toBe("r_1");
    expect(paymentUpdates[1].metadata.settled_at).toBeUndefined();
  });

  it("reverts payments.status and stamps needs_reconciliation=true when wallet_atomic_ops insert fails (non-23505, non-42P01)", async () => {
    mockCommon();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const paymentUpdates: any[] = [];

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "42883", message: "function settle_withdrawal_atomic does not exist" },
        }),
        from: (table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: "pay_ops_err",
                        user_email: "u@paayh.com",
                        amount: 4000,
                        status: "processing",
                        metadata: {},
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (payload: any) => {
                paymentUpdates.push(payload);
                return {
                  eq: () => ({
                    in: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: { id: "pay_ops_err" }, error: null }),
                      }),
                    }),
                    eq: async () => ({ error: null }),
                  }),
                };
              },
            };
          }
          if (table === "wallet_atomic_ops") {
            return {
              insert: async () => ({ error: { code: "57014", message: "ops insert timeout" } }),
            };
          }
          throw new Error(`Unexpected table ${table}`);
        },
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_ops_err", "failed", "bank_err");

    expect(res.success).toBe(false);
    expect(res.status).toBe("needs_reconciliation");
    expect(paymentUpdates).toHaveLength(2);
    expect(paymentUpdates[1].status).toBe("processing");
    expect(paymentUpdates[1].metadata.needs_reconciliation).toBe(true);
    expect(paymentUpdates[1].metadata.refunded_at).toBeUndefined();
  });

  it("keeps terminal status and flags pending_user_ledger_reconciliation when CAS exhausts after refund op recorded", async () => {
    mockCommon();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const paymentUpdates: any[] = [];

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "PGRST202", message: "Could not find the function" },
        }),
        from: (table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: "pay_cas_fail",
                        user_email: "u@paayh.com",
                        amount: 4000,
                        status: "processing",
                        metadata: {},
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (payload: any) => {
                paymentUpdates.push(payload);
                return {
                  eq: () => ({
                    in: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: { id: "pay_cas_fail" }, error: null }),
                      }),
                    }),
                    eq: async () => ({ error: null }),
                  }),
                };
              },
            };
          }
          if (table === "wallet_atomic_ops") {
            return { insert: async () => ({ error: null }) };
          }
          if (table === "users") {
            return {
              select: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { balance: 1000, withdrawal: 4000 },
                    error: null,
                  }),
                }),
              }),
              update: () => ({
                eq: () => ({
                  eq: () => ({
                    eq: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: null, error: null }),
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          throw new Error(`Unexpected table ${table}`);
        },
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_cas_2", "failed", "bank_err");

    expect(res.success).toBe(false);
    expect(res.status).toBe("needs_reconciliation");
    expect(paymentUpdates).toHaveLength(2);
    expect(paymentUpdates[1].status).toBeUndefined(); // keeps terminal failed status
    expect(paymentUpdates[1].metadata.needs_reconciliation).toBe(true);
    expect(paymentUpdates[1].metadata.pending_user_ledger_reconciliation).toBe(true);
  });
});

describe("Step 5 — H3.1, H3.7 & L-9: stale metadata preservation, bulk retry ordering/velocity, list cache invalidation", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("H3.1: mergeFreshPaymentMetadata preserves authoritative DB fields over stale snapshot", async () => {
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  metadata: {
                    retry_deduct_reference: "retry_deduct_live_999",
                    dispatched_at: "2026-12-26T22:00:00.000Z",
                    refunded_at: "2026-12-26T22:01:00.000Z",
                    bulk_claimed_by: "admin@paayh.com",
                  },
                },
                error: null,
              }),
            }),
          }),
        }),
      },
    }));

    const { mergeFreshPaymentMetadata } = await import("@/lib/admin/adminPayoutHelpers");
    const merged = await mergeFreshPaymentMetadata(
      { id: "p_1" },
      { bankCode: "011", accountName: "Stale Name" },
      { gateway_status: "processing", needs_reconciliation: false }
    );

    expect(merged.retry_deduct_reference).toBe("retry_deduct_live_999");
    expect(merged.dispatched_at).toBe("2026-12-26T22:00:00.000Z");
    expect(merged.refunded_at).toBe("2026-12-26T22:01:00.000Z");
    expect(merged.bulk_claimed_by).toBe("admin@paayh.com");
    expect(merged.gateway_status).toBe("processing");
    expect(merged.bankCode).toBe("011");
  });

  it("H3.1 + H3.7: handleRetryBulkPayouts runs security gate before approval, allows approved ABOVE_INSTANT_MAX, passes cumulative NGN to velocity check, and preserves claim metadata", async () => {
    const callOrder: string[] = [];
    const velocityMock = vi.fn().mockResolvedValue({ allowed: true });
    const approvalMock = vi.fn(async (params: any) => {
      callOrder.push(`approval:${params.reference}`);
      return {
        success: true,
        status: "approved",
        readyToExecute: true,
        requestId: `apr-${params.reference}`,
      };
    });
    const markExecutedMock = vi.fn().mockResolvedValue(true);
    const initiatePayoutMock = vi.fn().mockResolvedValue({
      status: "processing",
      reference: "wdr_big_ok",
    });

    const rows = [
      {
        id: "p_blocked",
        reference: "wdr_blocked",
        user_email: "blocked@paayh.com",
        amount: 60_000,
        status: "queued",
        created_at: new Date().toISOString(),
        metadata: { bankCode: "011", accountNumber: "0123456789", accountName: "Blocked User" },
      },
      {
        id: "p_big",
        reference: "wdr_big_ok",
        user_email: "ok@paayh.com",
        amount: 80_000,
        status: "queued",
        created_at: new Date().toISOString(),
        metadata: { bankCode: "011", accountNumber: "0987654321", accountName: "Approved User" },
      },
      {
        id: "p_nobank",
        reference: "wdr_nobank",
        user_email: "nobank@paayh.com",
        amount: 100_000,
        status: "queued",
        created_at: new Date().toISOString(),
        metadata: {},
      },
    ];
    const metaStore = new Map<string, Record<string, any>>(
      rows.map((r) => [r.id, { ...r.metadata }])
    );

    vi.doMock("@/lib/security/adminGuard", () => ({
      checkAdminVelocityLimit: velocityMock,
      recordAdminAuditTrail: vi.fn().mockResolvedValue({ ok: true }),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      resolveAdminRole: vi.fn().mockResolvedValue({ role: "L3_FINANCE_RISK" }),
    }));
    vi.doMock("@/lib/security/withdrawalSecurityGate", () => ({
      getWithdrawalCapConfig: vi.fn().mockResolvedValue({ instantMaxNgn: 50_000 }),
      consumeWithdrawalClearanceTicket: vi.fn().mockResolvedValue({ valid: true }),
    }));
    vi.doMock("@/lib/security/payoutApprovals", () => ({
      checkOrCreatePayoutApproval: approvalMock,
      markPayoutApprovalExecuted: markExecutedMock,
    }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      getAutoRestoreExpiryDetails: () => ({ expired: false, anchorAt: null, ageHours: 1 }),
      sweepExpiredWithdrawalsForAutoRestore: vi.fn().mockResolvedValue({
        restoredCount: 0,
        settledSuccessCount: 0,
      }),
    }));
    vi.doMock("@/lib/payment/payoutProvider", () => ({
      PayoutProvider: {
        initiatePayout: initiatePayoutMock,
        calculateTransferFee: () => 50,
      },
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn().mockResolvedValue({ success: true }),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      acquirePayoutLock: vi.fn().mockResolvedValue("tok"),
      releasePayoutLock: vi.fn().mockResolvedValue(undefined),
      invalidatePayoutCaches: vi.fn().mockResolvedValue(undefined),
      classifyPayoutDispatchError: () => ({ kind: "deterministic_4xx", message: "err" }),
      getNetDisburseAmount: (p: any) => Number(p.amount) - 50,
      resolveDecryptedAccountNumber: (p: any) => String(p.metadata?.accountNumber || ""),
      handleDisbursementFailure: vi.fn().mockResolvedValue("queued"),
      verifyKoraPayoutBeforeDispatch: vi.fn().mockResolvedValue({ outcome: "safe_to_dispatch" }),
      mergeFreshPaymentMetadata: async (match: any, fallback: any, patch: any) => ({
        ...(fallback || {}),
        ...(metaStore.get(match.id) || {}),
        ...patch,
      }),
      runPreDispatchSecurityGateForPayment: vi.fn(async (p: any) => {
        callOrder.push(`gate:${p.reference}`);
        if (p.reference === "wdr_blocked") {
          return {
            outcome: "blocked",
            reason: "Ledger HMAC tamper",
            reasons: ["Ledger HMAC tamper"],
            code: "LEDGER_HMAC_TAMPER",
            riskScore: 100,
          };
        }
        return {
          outcome: "hold_review",
          reason: "Above instant max",
          reasons: ["Above instant max"],
          code: "ABOVE_INSTANT_MAX",
          riskScore: 10,
        };
      }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => {
            const q: any = {
              eq: () => q,
              in: () => q,
              limit: async () => ({ data: rows, error: null }),
            };
            return q;
          },
          update: (payload: any) => ({
            eq: (_col: string, id: string) => {
              if (payload?.metadata) {
                metaStore.set(id, { ...payload.metadata });
              }
              return {
                in: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: { id }, error: null }),
                  }),
                }),
                then: (resolve: any) => resolve({ error: null }),
              };
            },
          }),
        }),
      },
    }));

    const { handleRetryBulkPayouts } = await import("@/lib/admin/adminPayoutRetryActions");
    const res = await handleRetryBulkPayouts({
      adminEmail: "admin@paayh.com",
      references: ["wdr_blocked", "wdr_big_ok", "wdr_nobank"],
      isTestMode: false,
      req: REQ,
    });
    const body = await res.json();

    // H3.7: cumulative NGN excludes missing-bank row (60_000 + 80_000 = 140_000)
    expect(velocityMock).toHaveBeenCalledWith("admin@paayh.com", 140_000);
    // H3.7: security gate ran BEFORE approval, and blocked row NEVER created an approval
    expect(callOrder).toEqual([
      "gate:wdr_blocked",
      "gate:wdr_big_ok",
      "approval:wdr_big_ok",
    ]);
    expect(approvalMock).toHaveBeenCalledTimes(1);
    expect(approvalMock).toHaveBeenCalledWith(
      expect.objectContaining({ reference: "wdr_big_ok", req: REQ })
    );
    // H3.7: approved ABOVE_INSTANT_MAX row executed
    expect(body.successCount).toBe(1);
    expect(body.blockedBySecurityCount).toBe(1);
    expect(body.skippedCount).toBe(1);
    expect(initiatePayoutMock).toHaveBeenCalledTimes(1);
    expect(markExecutedMock).toHaveBeenCalledWith("apr-wdr_big_ok", "admin@paayh.com", REQ);
    // H3.1: claim metadata was preserved across pre-Kora and post-Kora processing updates
    const finalBigMeta = metaStore.get("p_big")!;
    expect(finalBigMeta.bulk_claimed_by).toBe("admin@paayh.com");
    expect(finalBigMeta.bulk_claimed_at).toBeTruthy();
    expect(finalBigMeta.dispatched_at).toBeTruthy();
    expect(finalBigMeta.gateway_status).toBe("processing");
  });

  it("H3.1: handleRetrySinglePayout preserves retry_deduct_reference & dispatched_at when post-dispatch stays processing", async () => {
    const metaStore = new Map<string, Record<string, any>>([
      [
        "p_single_fail",
        {
          bankCode: "011",
          accountNumber: "0123456789",
          accountName: "Retry User",
        },
      ],
    ]);
    let savedStatus = "failed";

    vi.doUnmock("@/lib/admin/adminPayoutHelpers");
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn().mockResolvedValue({ success: true }),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      checkAdminVelocityLimit: vi.fn().mockResolvedValue({ allowed: true }),
      recordAdminAuditTrail: vi.fn().mockResolvedValue({ ok: true }),
    }));
    vi.doMock("@/lib/security/withdrawalSecurityGate", () => ({
      getWithdrawalCapConfig: vi.fn().mockResolvedValue({ instantMaxNgn: 50_000 }),
      consumeWithdrawalClearanceTicket: vi.fn().mockResolvedValue({ valid: true }),
      evaluateWithdrawalSecurityGate: vi.fn().mockResolvedValue({
        decision: "allow",
        riskScore: 5,
        reasons: [],
      }),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      resolveAdminRole: vi.fn().mockResolvedValue({ role: "L3_FINANCE_RISK" }),
    }));
    vi.doMock("@/lib/security/payoutApprovals", () => ({
      checkOrCreatePayoutApproval: vi.fn().mockResolvedValue({
        success: true,
        status: "auto_cleared",
        readyToExecute: true,
      }),
      markPayoutApprovalExecuted: vi.fn().mockResolvedValue(true),
    }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      getAutoRestoreExpiryDetails: () => ({ expired: false, anchorAt: null, ageHours: 1 }),
      restoreSingleExpiredWithdrawal: vi.fn(),
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(),
    }));
    vi.doMock("@/lib/security/ledgerSeal", () => ({
      verifyWithdrawalLedgerSeal: vi.fn().mockResolvedValue({ valid: true, checked: true }),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        hasLiveKey: () => false,
        invalidateBalanceCache: vi.fn().mockResolvedValue(undefined),
      },
    }));
    vi.doMock("@/lib/payment/payoutProvider", () => ({
      PayoutProvider: {
        initiatePayout: vi.fn().mockResolvedValue({ status: "processing", reference: "wdr_sf_r1" }),
        calculateTransferFee: () => 50,
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn().mockResolvedValue("OK"), del: vi.fn().mockResolvedValue(1), eval: vi.fn().mockResolvedValue(1) },
      isRedisReady: () => false,
      scanDeletePattern: vi.fn().mockResolvedValue(0),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
        from: () => ({
          select: (cols: string) => ({
            eq: () => {
              const chain: any = {
                eq: () => chain,
                maybeSingle: async () =>
                  cols === "metadata"
                    ? { data: { metadata: metaStore.get("p_single_fail") }, error: null }
                    : {
                        data: {
                          id: "p_single_fail",
                          reference: "wdr_sf",
                          user_email: "retry@paayh.com",
                          amount: 5000,
                          status: savedStatus,
                          created_at: new Date().toISOString(),
                          metadata: { bankCode: "011", accountNumber: "0123456789", accountName: "Retry User" },
                        },
                        error: null,
                      },
              };
              return chain;
            },
          }),
          update: (payload: any) => {
            if (payload.status) savedStatus = payload.status;
            if (payload.metadata) metaStore.set("p_single_fail", { ...payload.metadata });
            const chain: any = {
              eq: () => chain,
              in: () => chain,
              select: () => chain,
              maybeSingle: async () => ({ data: { id: "p_single_fail" }, error: null }),
              then: (resolve: any) => resolve({ error: null }),
            };
            return chain;
          },
        }),
      },
    }));

    const { handleRetrySinglePayout } = await import("@/lib/admin/adminPayoutRetryActions");
    const res = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "wdr_sf",
      isTestMode: false,
      req: REQ,
    });
    expect(res.status).toBe(200);
    const finalMeta = metaStore.get("p_single_fail")!;
    expect(finalMeta.retry_deduct_reference).toMatch(/^payout_retry_wdr_sf_/);
    expect(finalMeta.dispatched_at).toBeTruthy();
    expect(finalMeta.claimed_by).toBe("admin@paayh.com");
    expect(finalMeta.gateway_status).toBe("processing");
  });

  it("L-9: payoutAutoRestoreService invalidates admin:payouts:list:v1:* on auto-restore", async () => {
    vi.doUnmock("@/lib/services/payoutAutoRestoreService");
    vi.doUnmock("@/lib/security/withdrawalSecurityGate");
    const scanDelMock = vi.fn().mockResolvedValue(2);
    const delMock = vi.fn().mockResolvedValue(1);
    vi.doMock("@/lib/redis", () => ({
      default: { del: delMock, incr: vi.fn().mockResolvedValue(1), set: vi.fn(), eval: vi.fn() },
      isRedisReady: () => true,
      scanDeletePattern: scanDelMock,
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        hasLiveKey: () => false,
        invalidateBalanceCache: vi.fn().mockResolvedValue(undefined),
      },
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn().mockResolvedValue({
        success: true,
        alreadySettled: false,
        status: "failed",
      }),
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: { from: vi.fn() } }));

    const { restoreSingleExpiredWithdrawal } = await import(
      "@/lib/services/payoutAutoRestoreService"
    );
    const res = await restoreSingleExpiredWithdrawal(
      {
        id: "p_old",
        reference: "wdr_old_1",
        user_email: "old@paayh.com",
        amount: 2000,
        status: "queued",
        created_at: new Date(Date.now() - 30 * 3_600_000).toISOString(),
        metadata: {},
      },
      "admin@paayh.com",
      "admin_single_retry_expired"
    );

    expect(res.outcome).toBe("restored");
    expect(delMock).toHaveBeenCalledWith("admin:payouts:count_summaries");
    expect(scanDelMock).toHaveBeenCalledWith("admin:payouts:list:v1:*");
  });

  it("H1.6: decidePayoutApprovalRequest reject pins .eq('status', r.status) and checkOrCreatePayoutApproval treats null expires_at as expired", async () => {
    vi.doUnmock("@/lib/security/payoutApprovals");
    vi.doUnmock("@/lib/security/adminRbac");
    const eqCalls: Array<[string, any]> = [];
    const inCalls: Array<[string, any]> = [];
    const auditMock = vi.fn().mockResolvedValue({ ok: true });

    const buildRejectChain = () => {
      const chain: any = {
        eq: (c: string, v: any) => {
          eqCalls.push([c, v]);
          return chain;
        },
        in: (c: string, v: any) => {
          inCalls.push([c, v]);
          return chain;
        },
        neq: () => chain,
        gt: () => chain,
        select: () => chain,
        maybeSingle: async () => ({ data: null, error: null }),
      };
      return chain;
    };

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  id: "req-rej-race",
                  reference: "wdr_rej_race",
                  status: "pending_checker",
                  required_tier: "tier_3_triple",
                  maker_email: "maker@paayh.com",
                  expires_at: FUTURE_ISO,
                },
                error: null,
              }),
            }),
          }),
          update: () => buildRejectChain(),
        }),
      },
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({ recordAdminAuditTrail: auditMock }));

    const { decidePayoutApprovalRequest } = await import("@/lib/security/payoutApprovals");
    const rejRes = await decidePayoutApprovalRequest({
      requestId: "req-rej-race",
      actorEmail: "l3@paayh.com",
      actorRole: "L3_FINANCE_RISK",
      decision: "reject",
      reason: "Reject test",
      req: REQ,
    });
    expect(rejRes.httpStatus).toBe(409);
    expect(eqCalls).toContainEqual(["status", "pending_checker"]);
    expect(inCalls.some(([c]) => c === "status")).toBe(false);
    expect(auditMock).not.toHaveBeenCalled();

    // Now verify null expires_at is treated as expired in checkOrCreatePayoutApproval
    vi.resetModules();
    const expiredUpdates: any[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                in: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: async () => ({
                        data: {
                          id: "apr-null-exp",
                          reference: "wdr_null_exp",
                          request_type: "single_payout",
                          status: "approved",
                          gross_amount: 100_000,
                          net_amount: 99_940,
                          expires_at: null,
                        },
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
            }),
          }),
          update: (payload: any) => {
            expiredUpdates.push(payload);
            return {
              eq: () => ({
                in: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: { id: "apr-null-exp" }, error: null }),
                  }),
                }),
              }),
            };
          },
          insert: () => ({
            select: () => ({
              single: async () => ({
                data: { id: "apr-fresh-null", status: "pending_checker" },
                error: null,
              }),
            }),
          }),
        }),
      },
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn().mockResolvedValue({ ok: true }),
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: vi.fn().mockResolvedValue(undefined),
    }));

    const { checkOrCreatePayoutApproval, markPayoutApprovalExecuted } = await import(
      "@/lib/security/payoutApprovals"
    );
    const freshRes = await checkOrCreatePayoutApproval({
      reference: "wdr_null_exp",
      grossAmount: 100_000,
      netAmount: 99_940,
      instantMaxNgn: 50_000,
      makerEmail: "maker@paayh.com",
      makerRole: "L2_PAYOUT_OFFICER",
      reason: "Null expiry should expire",
      req: REQ,
    });
    expect(freshRes.readyToExecute).toBe(false);
    expect(freshRes.requestId).toBe("apr-fresh-null");
    expect(expiredUpdates[0]?.status).toBe("expired");

    // And markPayoutApprovalExecuted sets executed_at
    vi.resetModules();
    const execPayloads: any[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          update: (payload: any) => {
            execPayloads.push(payload);
            return {
              eq: () => ({
                eq: () => ({
                  select: () => ({
                    maybeSingle: async () => ({ data: { id: "apr-exec-2" }, error: null }),
                  }),
                }),
              }),
            };
          },
        }),
      },
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn().mockResolvedValue({ ok: true }),
    }));
    const { markPayoutApprovalExecuted: markExec } = await import("@/lib/security/payoutApprovals");
    expect(await markExec("apr-exec-2", "admin@paayh.com", REQ)).toBe(true);
    expect(execPayloads[0]?.status).toBe("executed");
    expect(typeof execPayloads[0]?.executed_at).toBe("string");
    expect(typeof markPayoutApprovalExecuted).toBe("function");
  });

  it("M-3: verifyWithdrawalLedgerSeal fails closed on thrown DB exception even in non-prod", async () => {
    vi.doUnmock("@/lib/security/ledgerSeal");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => {
                throw new Error("socket reset reading seals");
              },
            }),
          }),
        }),
      },
    }));

    const { verifyWithdrawalLedgerSeal } = await import("@/lib/security/ledgerSeal");
    const res = await verifyWithdrawalLedgerSeal({
      reference: "wdr_seal_exc",
      user_email: "bob@paayh.com",
      amount: 1000,
      metadata: { fee: 53.75, net_amount: 946.25, bankCode: "011", account_last4: "4321" },
    });
    expect(res.valid).toBe(false);
    expect(res.checked).toBe(true);
    expect(res.reason).toContain("socket reset reading seals");
  });

  it("H3.4: fallback revert does not leak auto_restored_24h or expired_restored markers from extraMetadata", async () => {
    vi.doUnmock("@/lib/services/payoutSettlementService");
    vi.doMock("@/lib/redis", () => ({
      default: { incr: vi.fn().mockResolvedValue(1), del: vi.fn().mockResolvedValue(1) },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.spyOn(console, "error").mockImplementation(() => {});

    const paymentUpdates: any[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({
          data: null,
          error: { code: "42883", message: "function settle_withdrawal_atomic does not exist" },
        }),
        from: (table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        id: "pay_ar_revert",
                        user_email: "u@paayh.com",
                        amount: 4000,
                        status: "queued",
                        metadata: { bankCode: "011" },
                      },
                      error: null,
                    }),
                  }),
                }),
              }),
              update: (payload: any) => {
                paymentUpdates.push(payload);
                return {
                  eq: () => ({
                    in: () => ({
                      select: () => ({
                        maybeSingle: async () => ({ data: { id: "pay_ar_revert" }, error: null }),
                      }),
                    }),
                    eq: async () => ({ error: null }),
                  }),
                };
              },
            };
          }
          if (table === "wallet_atomic_ops") {
            return { insert: async () => ({ error: { code: "57014", message: "ops timeout" } }) };
          }
          throw new Error(`Unexpected table ${table}`);
        },
      },
    }));

    const { settleWithdrawalByReference } = await import("@/lib/services/payoutSettlementService");
    const res = await settleWithdrawalByReference("wdr_ar_rev", "failed", "auto_restored_after_24h", {
      auto_restored_24h: true,
      auto_restored_at: new Date().toISOString(),
      refunded_at: new Date().toISOString(),
      retry_refunded_at: new Date().toISOString(),
      security_status: "expired_restored",
    });

    expect(res.success).toBe(false);
    expect(res.status).toBe("needs_reconciliation");
    expect(paymentUpdates[1].status).toBe("queued");
    expect(paymentUpdates[1].metadata.needs_reconciliation).toBe(true);
    expect(paymentUpdates[1].metadata.auto_restored_24h).toBeUndefined();
    expect(paymentUpdates[1].metadata.auto_restored_at).toBeUndefined();
    expect(paymentUpdates[1].metadata.security_status).toBeUndefined();
    expect(paymentUpdates[1].metadata.refunded_at).toBeUndefined();
    expect(paymentUpdates[1].metadata.retry_refunded_at).toBeUndefined();
  });

  it("H3.1 + H3.7: handleRetryBulkPayouts surfaces approvalBlockedCount in response, message, and audit log", async () => {
    const auditMock = vi.fn().mockResolvedValue({ ok: true });
    vi.doMock("@/lib/security/adminGuard", () => ({
      checkAdminVelocityLimit: vi.fn().mockResolvedValue({ allowed: true }),
      recordAdminAuditTrail: auditMock,
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      resolveAdminRole: vi.fn().mockResolvedValue({ role: "L3_FINANCE_RISK" }),
    }));
    vi.doMock("@/lib/security/withdrawalSecurityGate", () => ({
      getWithdrawalCapConfig: vi.fn().mockResolvedValue({ instantMaxNgn: 50_000 }),
      consumeWithdrawalClearanceTicket: vi.fn().mockResolvedValue({ valid: true }),
    }));
    vi.doMock("@/lib/security/payoutApprovals", () => ({
      checkOrCreatePayoutApproval: vi.fn().mockResolvedValue({
        success: false,
        status: "pending_checker",
        requestId: "apr-pending-1",
        readyToExecute: false,
      }),
      markPayoutApprovalExecuted: vi.fn().mockResolvedValue(true),
    }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      getAutoRestoreExpiryDetails: () => ({ expired: false, anchorAt: null, ageHours: 1 }),
      sweepExpiredWithdrawalsForAutoRestore: vi.fn().mockResolvedValue({
        restoredCount: 0,
        settledSuccessCount: 0,
      }),
    }));
    vi.doMock("@/lib/admin/adminPayoutHelpers", () => ({
      acquirePayoutLock: vi.fn().mockResolvedValue("tok"),
      releasePayoutLock: vi.fn().mockResolvedValue(undefined),
      invalidatePayoutCaches: vi.fn().mockResolvedValue(undefined),
      classifyPayoutDispatchError: () => ({ kind: "deterministic_4xx", message: "err" }),
      getNetDisburseAmount: (p: any) => Number(p.amount) - 50,
      resolveDecryptedAccountNumber: (p: any) => String(p.metadata?.accountNumber || ""),
      handleDisbursementFailure: vi.fn().mockResolvedValue("queued"),
      verifyKoraPayoutBeforeDispatch: vi.fn().mockResolvedValue({ outcome: "safe_to_dispatch" }),
      mergeFreshPaymentMetadata: async (_m: any, fb: any, patch: any) => ({ ...fb, ...patch }),
      runPreDispatchSecurityGateForPayment: vi.fn().mockResolvedValue({
        outcome: "hold_review",
        reason: "Above instant max",
        reasons: ["Above instant max"],
        code: "ABOVE_INSTANT_MAX",
        riskScore: 10,
      }),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => {
            const q: any = {
              eq: () => q,
              in: () => q,
              limit: async () => ({
                data: [
                  {
                    id: "p_wait",
                    reference: "wdr_wait",
                    user_email: "wait@paayh.com",
                    amount: 75_000,
                    status: "queued",
                    created_at: new Date().toISOString(),
                    metadata: { bankCode: "011", accountNumber: "0123456789", accountName: "Wait" },
                  },
                ],
                error: null,
              }),
            };
            return q;
          },
        }),
      },
    }));

    const { handleRetryBulkPayouts } = await import("@/lib/admin/adminPayoutRetryActions");
    const res = await handleRetryBulkPayouts({
      adminEmail: "admin@paayh.com",
      references: ["wdr_wait"],
      isTestMode: false,
      req: REQ,
    });
    const body = await res.json();
    expect(body.approvalBlockedCount).toBe(1);
    expect(body.message).toContain("Awaiting Approval: 1");
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({
        newState: expect.objectContaining({ approvalBlockedCount: 1 }),
      })
    );
  });

  it("H3.1: handleRetrySinglePayout preserves retry_deduct_reference, last_dispatch_reference, and dispatched_at on ambiguous gateway timeout", async () => {
    const metaStore = new Map<string, Record<string, any>>([
      ["p_single_timeout", { bankCode: "011", accountNumber: "0123456789", accountName: "Timeout User" }],
    ]);
    let savedStatus = "failed";

    vi.doUnmock("@/lib/admin/adminPayoutHelpers");
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn().mockResolvedValue({ success: true }),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      checkAdminVelocityLimit: vi.fn().mockResolvedValue({ allowed: true }),
      recordAdminAuditTrail: vi.fn().mockResolvedValue({ ok: true }),
    }));
    vi.doMock("@/lib/security/withdrawalSecurityGate", () => ({
      getWithdrawalCapConfig: vi.fn().mockResolvedValue({ instantMaxNgn: 50_000 }),
      consumeWithdrawalClearanceTicket: vi.fn().mockResolvedValue({ valid: true }),
      evaluateWithdrawalSecurityGate: vi.fn().mockResolvedValue({
        decision: "allow",
        riskScore: 5,
        reasons: [],
      }),
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      resolveAdminRole: vi.fn().mockResolvedValue({ role: "L3_FINANCE_RISK" }),
    }));
    vi.doMock("@/lib/security/payoutApprovals", () => ({
      checkOrCreatePayoutApproval: vi.fn().mockResolvedValue({
        success: true,
        status: "auto_cleared",
        readyToExecute: true,
      }),
      markPayoutApprovalExecuted: vi.fn().mockResolvedValue(true),
    }));
    vi.doMock("@/lib/services/payoutAutoRestoreService", () => ({
      getAutoRestoreExpiryDetails: () => ({ expired: false, anchorAt: null, ageHours: 1 }),
      restoreSingleExpiredWithdrawal: vi.fn(),
      sweepExpiredWithdrawalsForAutoRestore: vi.fn(),
    }));
    vi.doMock("@/lib/security/ledgerSeal", () => ({
      verifyWithdrawalLedgerSeal: vi.fn().mockResolvedValue({ valid: true, checked: true }),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        hasLiveKey: () => false,
        invalidateBalanceCache: vi.fn().mockResolvedValue(undefined),
      },
    }));
    vi.doMock("@/lib/payment/payoutProvider", () => ({
      PayoutProvider: {
        initiatePayout: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error("502 Bad Gateway"), { status: 502 })),
        calculateTransferFee: () => 50,
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { set: vi.fn().mockResolvedValue("OK"), del: vi.fn().mockResolvedValue(1), eval: vi.fn().mockResolvedValue(1) },
      isRedisReady: () => false,
      scanDeletePattern: vi.fn().mockResolvedValue(0),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
        from: () => ({
          select: (cols: string) => ({
            eq: () => {
              const chain: any = {
                eq: () => chain,
                maybeSingle: async () =>
                  cols === "metadata"
                    ? { data: { metadata: metaStore.get("p_single_timeout") }, error: null }
                    : {
                        data: {
                          id: "p_single_timeout",
                          reference: "wdr_to",
                          user_email: "to@paayh.com",
                          amount: 5000,
                          status: savedStatus,
                          created_at: new Date().toISOString(),
                          metadata: { bankCode: "011", accountNumber: "0123456789", accountName: "Timeout User" },
                        },
                        error: null,
                      },
              };
              return chain;
            },
          }),
          update: (payload: any) => {
            if (payload.status) savedStatus = payload.status;
            if (payload.metadata) metaStore.set("p_single_timeout", { ...payload.metadata });
            const chain: any = {
              eq: () => chain,
              in: () => chain,
              select: () => chain,
              maybeSingle: async () => ({ data: { id: "p_single_timeout" }, error: null }),
              then: (resolve: any) => resolve({ error: null }),
            };
            return chain;
          },
        }),
      },
    }));

    const { handleRetrySinglePayout } = await import("@/lib/admin/adminPayoutRetryActions");
    const res = await handleRetrySinglePayout({
      adminEmail: "admin@paayh.com",
      reference: "wdr_to",
      isTestMode: false,
      req: REQ,
    });
    const body = await res.json();
    expect(body.status).toBe("processing");
    expect(body.needsReconciliation).toBe(true);
    const finalMeta = metaStore.get("p_single_timeout")!;
    expect(finalMeta.retry_deduct_reference).toMatch(/^payout_retry_wdr_to_/);
    expect(finalMeta.last_dispatch_reference).toMatch(/^wdr_to_r\d+$/);
    expect(finalMeta.dispatched_at).toBeTruthy();
    expect(finalMeta.needs_reconciliation).toBe(true);
  });

  it("H3.1: handleDisbursementFailure and verifyKoraPayoutBeforeDispatch preserve authoritative DB metadata over stale snapshot", async () => {
    vi.doUnmock("@/lib/admin/adminPayoutHelpers");
    const metaStore = new Map<string, Record<string, any>>([
      [
        "p_stale_helper",
        {
          bankCode: "011",
          retry_deduct_reference: "retry_live_42",
          dispatched_at: "2026-12-26T22:10:00.000Z",
          last_dispatch_reference: "wdr_stale_r1",
          refunded_at: "2026-12-26T22:12:00.000Z",
        },
      ],
    ]);
    vi.doMock("@/lib/redis", () => ({
      default: {},
      isRedisReady: () => false,
      scanDeletePattern: vi.fn().mockResolvedValue(0),
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn(),
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        hasLiveKey: () => true,
        verifyPayout: vi.fn().mockResolvedValue({ status: "processing" }),
        invalidateBalanceCache: vi.fn().mockResolvedValue(undefined),
      },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: { metadata: metaStore.get("p_stale_helper") }, error: null }),
            }),
          }),
          update: (payload: any) => {
            if (payload.metadata) metaStore.set("p_stale_helper", { ...payload.metadata });
            const chain: any = {
              eq: () => chain,
              in: () => chain,
              then: (resolve: any) => resolve({ error: null }),
            };
            return chain;
          },
        }),
      },
    }));

    const { handleDisbursementFailure, verifyKoraPayoutBeforeDispatch } = await import(
      "@/lib/admin/adminPayoutHelpers"
    );
    const stalePayment = {
      id: "p_stale_helper",
      reference: "wdr_stale",
      status: "processing",
      metadata: { bankCode: "011" }, // stale snapshot missing authoritative fields
    };

    const vRes = await verifyKoraPayoutBeforeDispatch(stalePayment, "admin@paayh.com", "test", false);
    expect(vRes.outcome).toBe("still_processing");
    expect(metaStore.get("p_stale_helper")?.retry_deduct_reference).toBe("retry_live_42");
    expect(metaStore.get("p_stale_helper")?.dispatched_at).toBe("2026-12-26T22:10:00.000Z");

    const fRes = await handleDisbursementFailure(
      stalePayment,
      Object.assign(new Error("504 timeout"), { status: 504 }),
      "timeout"
    );
    expect(fRes).toBe("processing");
    expect(metaStore.get("p_stale_helper")?.retry_deduct_reference).toBe("retry_live_42");
    expect(metaStore.get("p_stale_helper")?.refunded_at).toBe("2026-12-26T22:12:00.000Z");
    expect(metaStore.get("p_stale_helper")?.last_dispatch_reference).toBe("wdr_stale_r1");
  });

  it("L-9: restoreSingleExpiredWithdrawal invalidates admin:payouts:list:v1:* on kept_processing", async () => {
    vi.doUnmock("@/lib/services/payoutAutoRestoreService");
    vi.doUnmock("@/lib/security/withdrawalSecurityGate");
    const scanDelMock = vi.fn().mockResolvedValue(1);
    const delMock = vi.fn().mockResolvedValue(1);
    vi.doMock("@/lib/redis", () => ({
      default: { del: delMock, incr: vi.fn().mockResolvedValue(1), set: vi.fn(), eval: vi.fn() },
      isRedisReady: () => true,
      scanDeletePattern: scanDelMock,
    }));
    vi.doMock("@/lib/payment/kora", () => ({
      KoraService: {
        hasLiveKey: () => true,
        verifyPayout: vi.fn().mockResolvedValue({ status: "processing" }),
        invalidateBalanceCache: vi.fn().mockResolvedValue(undefined),
      },
    }));
    vi.doMock("@/lib/services/payoutSettlementService", () => ({
      settleWithdrawalByReference: vi.fn(),
    }));
    vi.doMock("@/lib/security/securitySignals", () => ({
      recordSecuritySignal: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateUserNotificationCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: () => ({
          update: () => ({
            eq: () => ({
              in: async () => ({ error: null }),
            }),
          }),
        }),
      },
    }));

    const { restoreSingleExpiredWithdrawal } = await import(
      "@/lib/services/payoutAutoRestoreService"
    );
    const res = await restoreSingleExpiredWithdrawal(
      {
        id: "p_kept",
        reference: "wdr_kept_1",
        user_email: "kept@paayh.com",
        amount: 2000,
        status: "processing",
        created_at: new Date(Date.now() - 30 * 3_600_000).toISOString(),
        metadata: {},
      },
      "admin@paayh.com",
      "admin_single_retry_expired"
    );
    expect(res.outcome).toBe("kept_processing");
    expect(delMock).toHaveBeenCalledWith("admin:payouts:count_summaries");
    expect(scanDelMock).toHaveBeenCalledWith("admin:payouts:list:v1:*");
  });
});
