import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

const root = process.cwd();
const readRepoFile = (relPath: string) => fs.readFileSync(path.join(root, relPath), "utf8");

describe("XEA Security, Kora Float Hardening, Approval Panel & 500M Scale Regression Suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("C1: POST /api/withdrawals/initiate returns 409 and never refunds when deduct_wallet_atomic reports already_processed=true", async () => {
    const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
    const paymentInserts: any[] = [];

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "attacker@paayh.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/withdrawals/initiateGuards", () => ({
      acquireWithdrawalMutex: vi.fn(async () => ({
        l1Acquired: true,
        redisMutexKey: "lock:wd:attacker@paayh.com",
        errorResponse: null,
      })),
      releaseWithdrawalMutex: vi.fn(async () => {}),
      checkWithdrawalSecurityGuards: vi.fn(async () => null),
      acquireWithdrawalIdempotency: vi.fn(async () => ({
        l1IdempotencyKey: "idem_l1",
        redisIdempotencyKey: "idem_redis",
        suppliedIdempotencyKey: "replayed_key_after_24h",
        effectiveIdemToken: "replayed_key_after_24h",
        errorResponse: null,
      })),
      releaseWithdrawalIdempotency: vi.fn(async () => {}),
      fetchAndFlushWithdrawalUser: vi.fn(async () => ({
        user: {
          email: "attacker@paayh.com",
          balance: 5100,
          withdrawal: 0,
          phone: "08012345678",
          country: "Nigeria",
          wallet_pin_hash: "pin:v2:test:hash",
        },
        flushedAgentCredit: 0,
        isExemptFromBarriers: () => false,
        errorResponse: null,
      })),
      invalidateWithdrawalSyncCaches: vi.fn(async () => {}),
      isTerminalBankAccountError: vi.fn(() => false),
    }));
    vi.doMock("@/lib/security/walletPinHelper", () => ({
      verifyTransactionPin: vi.fn(async () => ({ valid: true })),
      resolveStoredWalletPinHash: vi.fn(() => "pin:v2:test:hash"),
    }));
    vi.doMock("@/lib/security/piiCrypto", () => ({
      decryptSensitiveField: vi.fn((v: string) => v),
    }));
    vi.doMock("@/lib/payment/payoutProvider", () => ({
      PayoutProvider: {
        resolveAccount: vi.fn(async () => ({ account_name: "TEST USER" })),
        getActiveGateway: vi.fn(() => "kora"),
        calculateTransferFee: vi.fn(() => 15),
      },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string, params: Record<string, unknown>) => {
          rpcCalls.push({ fn, params });
          if (fn === "evaluate_withdrawal_security_gate") {
            return {
              data: {
                decision: "allow",
                risk_score: 0,
                reasons: [],
                code: "ALLOW",
                ledger_verified: true,
                hourly_cap_ngn: 500000,
                daily_cap_ngn: 2000000,
                instant_max_ngn: 100000,
                auto_restore_hours: 24,
              },
              error: null,
            };
          }
          if (fn === "deduct_wallet_atomic") {
            return {
              data: {
                success: true,
                already_processed: true,
                new_balance: 5100,
                new_withdrawal: 0,
                amount_deducted: 0,
              },
              error: null,
            };
          }
          return { data: { success: true }, error: null };
        }),
        from: vi.fn((table: string) => ({
          insert: vi.fn(async (payload: any) => {
            if (table === "payments") {
              paymentInserts.push(payload);
            }
            return { error: table === "payments" ? { code: "23505", message: "duplicate key value violates unique constraint" } : null };
          }),
        })),
      },
    }));

    const { POST } = await import("../../app/api/withdrawals/initiate/route");
    const req = new NextRequest("https://paayh.com/api/withdrawals/initiate", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-idempotency-key": "replayed_key_after_24h",
      },
      body: JSON.stringify({
        bankCode: "058",
        bankName: "GTBank",
        accountNumber: "0123456789",
        amount: 5000,
        phone: "08012345678",
        pin: "4829",
        idempotencyKey: "replayed_key_after_24h",
      }),
    });

    const res = await POST(req);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.already_processed).toBe(true);
    expect(paymentInserts).toHaveLength(0);
    expect(rpcCalls.some((c) => c.fn === "refund_wallet_atomic")).toBe(false);
    expect(rpcCalls.some((c) => c.fn === "refund_wallet_deduction_atomic")).toBe(false);
  }, 30000);

  it("C2 & C3: Edge wallet_pay strips client is_admin_post, active edit locks volume/duration, and highlight expires_at is server-computed", () => {
    const walletHandlers = readRepoFile("supabase/functions/payments-action/walletHandlers.ts");
    const activator = readRepoFile("supabase/functions/_shared/paymentResourceActivator.ts");
    const manageHl = readRepoFile("supabase/functions/campaigns-action/manageHighlights.ts");
    const shared = readRepoFile("lib/admin/adminCampaignShared.ts");
    const adActions = readRepoFile("lib/admin/adminCampaignAdActions.ts");
    const hlActions = readRepoFile("lib/admin/adminCampaignHighlightActions.ts");

    expect(walletHandlers).not.toContain("Boolean(metadata.is_admin_post)");
    expect(activator).toContain("const isAdmin = isAdminEmail(cleanEmail);");
    expect(activator).not.toContain("Boolean(metadata.is_admin_post");

    expect(manageHl).not.toContain("h?.expires_at || h?.expiresAt");
    expect(activator).not.toContain("draft.expires_at || draft.scheduled_end_at");

    const editAdFieldsBlock = shared.match(/ALLOWED_AD_EDIT_FIELDS\s*=\s*\[[\s\S]*?\] as const;/)?.[0] || "";
    expect(editAdFieldsBlock).not.toContain('"impressions"');
    expect(editAdFieldsBlock).not.toContain('"campaign_days"');

    const editHlFieldsBlock = shared.match(/ALLOWED_HIGHLIGHT_EDIT_FIELDS\s*=\s*\[[\s\S]*?\] as const;/)?.[0] || "";
    expect(editHlFieldsBlock).not.toContain('"campaign_days"');
    expect(editHlFieldsBlock).not.toContain('"expires_at"');
    expect(editHlFieldsBlock).not.toContain('"scheduled_end_at"');

    expect(adActions).toContain("Number(pendingAd.impressions || 0) > Number(activeAd?.impressions || 0)");
    expect(adActions).toContain("Number(pendingAd.campaign_days || 0) > Number(activeAd?.campaign_days || 0)");
    expect(hlActions).toContain("getCanonicalHighlightFloorRateNgn");
    expect(hlActions).not.toContain("? Number(activeHl.bid_price) : 1000");
  });

  it("C4 & Edge Withdrawals: ambiguous Kora errors stay processing, cron skips needs_reconciliation & caps limit(100), Edge uses idempotency", () => {
    const dispatch = readRepoFile("lib/withdrawals/initiatePayoutDispatch.ts");
    const cronRoute = readRepoFile("app/api/cron/process-payouts/route.ts");
    const cron = `${cronRoute}\n${readRepoFile("lib/services/payoutDispatcherService.ts")}`;
    const edgeWd = readRepoFile("supabase/functions/withdrawals-action/index.ts");
    const edgePayAct = readRepoFile("supabase/functions/_shared/paymentActivation.ts");

    expect(dispatch).toContain('status: "processing"');
    expect(dispatch).not.toContain('status: "pending",\n        metadata: {\n          ...paymentMetadata,\n          needs_reconciliation: true');

    expect(cronRoute).toContain("runPayoutDispatchCycle");
    expect(cron).toContain(".limit(fetchLimit)");
    expect(cron).toContain("DEFAULT_PAYOUT_FETCH_LIMIT = 100");
    expect(cron).toContain("row?.metadata?.needs_reconciliation === true");
    expect(cron).toContain("KoraService.verifyPayout(payment.reference)");

    expect(edgePayAct).toContain("alreadyProcessed: Boolean(data.already_processed)");
    expect(edgeWd).toContain("x-idempotency-key");
    expect(edgeWd).toContain("if (deduction.alreadyProcessed)");
    expect(edgeWd).not.toContain(".update({ withdrawal: nextWithdrawn })");
  });

  it("C5, H3, H4, H5: passphrase removed from /api/update, failed checkout activation holds for review, webhook checks NGN, Kora encodes ref", () => {
    const updateRoute = readRepoFile("app/api/update/route.ts");
    const checkout = readRepoFile("supabase/functions/payments-action/checkoutHandlers.ts");
    const webhook = readRepoFile("app/api/payments/kora-webhook/route.ts");
    const kora = readRepoFile("lib/payment/kora.ts");

    const allowedFieldsMatch = updateRoute.match(/const allowedFields\s*=\s*\[[\s\S]*?\];/)?.[0] || "";
    expect(allowedFieldsMatch).not.toContain('"passphrase"');

    expect(checkout).toContain('status: "activation_failed"');
    expect(checkout).not.toContain("gateway_activation_fallback:");

    expect(webhook).toContain('verifiedCurrency !== "NGN"');
    expect(kora).toContain("encodeURIComponent(cleanRef)");
  });

  it("C6, C7, H8 & Cron SQL migration locks recovery_trash partitions, revokes SECURITY DEFINER RPCs, fixes 72h cron & timeout leak", () => {
    const sql = readRepoFile("supabase/migrations/20261213120000_xea_security_approval_and_scale_hardening.sql");

    expect(sql).toContain("pg_inherits");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.increment_referral_commission_atomic");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.increment_user_balance_atomic");
    expect(sql).toContain("p.prosecdef = true");
    expect(sql).toContain("ARRAY['global_announcements', 'addsactive', 'newsactive']");
    expect(sql).toContain("COALESCE(approved_at, created_at) < NOW() - INTERVAL '3 days'");
    expect(sql).toContain("SET statement_timeout = '5000ms'");
    expect(sql).not.toContain("SET LOCAL statement_timeout");
    expect(sql).toContain("Cannot refund an already-settled withdrawal");
  });

  it("C8, C9, H7, H9, H10, H11: Edge agent ownership, media XSS sandbox, storage traversal, localhost prod gate, CSRF & Bearer fail-closed", async () => {
    const agentEdge = readRepoFile("supabase/functions/user-action/agentActions.ts");
    const mediaRoute = readRepoFile("app/api/media/[...path]/route.ts");
    const nextConfig = readRepoFile("next.config.ts");
    const bearerVerifier = readRepoFile("lib/auth/bearerAndAdminVerifier.ts");
    const agentRoute = readRepoFile("app/api/agent/route.ts");
    const ratelimitRoute = readRepoFile("app/api/auth/ratelimit/route.ts");

    expect(agentEdge).toMatch(
      /if\s*\(\s*refUpdErr\s*\)\s*\{[\s\S]*?return errorResponse\("Something went wrong, please try again\.", 500\);[\s\S]*?\}\s*if\s*\(\s*!updatedRef\s*\)\s*\{[\s\S]*?return errorResponse\("No pending referee opt-out request found or unauthorized\.", 403\);[\s\S]*?\}/
    );
    expect(mediaRoute).toContain('responseHeaders.set("X-Content-Type-Options", "nosniff")');
    expect(mediaRoute).toContain('responseHeaders.set("Content-Security-Policy", "default-src \'none\'; sandbox;")');
    expect(mediaRoute).toContain('responseHeaders.set("Content-Disposition", "attachment")');
    expect(nextConfig).toContain('process.env.NODE_ENV !== "production"');
    expect(bearerVerifier).toContain("return { email: null };");
    expect(agentRoute).not.toContain('searchParams.get("bindRef")');
    expect(ratelimitRoute).toContain("status: 405");

    // Verify extractStoragePaths blocks path traversal
    const { extractStoragePaths } = await import("../utils/storageCleaner");
    expect(extractStoragePaths("https://x.supabase.co/storage/v1/object/public/ad-media/../../secret.png", "ad-media")).toEqual([]);
    expect(extractStoragePaths("https://x.supabase.co/storage/v1/object/public/ad-media/ok/file.png", "ad-media")).toEqual(["ok/file.png"]);

    // Verify dump.sql.gz is absent from workspace root
    expect(fs.existsSync(path.join(root, "dump.sql.gz"))).toBe(false);
  });

  it("Approval Panel & 500M Scale fixes: approved_at written, ZSET invalidated, queue fallback, in-place poll patch, pipelined seen, video presigned URL, unified flush lock", () => {
    const adActions = readRepoFile("lib/admin/adminCampaignAdActions.ts");
    const hlActions = readRepoFile("lib/admin/adminCampaignHighlightActions.ts");
    const shared = readRepoFile("lib/admin/adminCampaignShared.ts");
    const createRoute = readRepoFile("app/api/campaigns/create/route.ts");
    const pollHelpers = readRepoFile("app/api/campaigns/poll/vote/pollVoteHelpers.ts");
    const seenRoute = readRepoFile("app/api/seen/route.ts");
    const cancelRoute = readRepoFile("app/api/campaigns/cancel/route.ts");
    const renderYaml = readRepoFile("render.yaml");
    const liveFeed = readRepoFile("lib/hooks/useLiveFeedUpdates.ts");
    const adSub = readRepoFile("components/Ad/useAdSubmission.ts");
    const flushWorker = readRepoFile("lib/services/impressionFlushWorker.ts");
    const flushCron = readRepoFile("app/api/cron/flush-impressions/route.ts");

    expect(adActions).toContain('status: "approved_pending_publish"');
    expect(adActions).toContain("approved_at: now");
    expect(hlActions).toContain('status: "approved_pending_publish"');
    expect(hlActions).toContain("approved_at: now");
    expect(shared).toContain('scanDeletePattern("pool:cat:zset:*")');

    expect(createRoute).toContain("if (!queuedJob)");
    expect(pollHelpers).not.toContain("redisConnection.del(`ad:detail:${adId}`)");
    expect(seenRoute).toContain("pipe.hsetnx(freqKey, adId, valStr)");
    expect(seenRoute).toContain("pipe.hset(freqKey, adId, valStr)");
    expect(cancelRoute).toContain('.from("ad_bookmarks").select("*").eq("ad_id", adId).limit(500)');
    expect(renderYaml).toContain("SUPABASE_READONLY_SERVICE_ROLE_KEY");
    expect(liveFeed).toContain("Math.random()");
    expect(adSub).toContain("/api/campaigns/upload-video-url");
    expect(flushWorker).toContain('DISTRIBUTED_LOCK_KEY = "lock:flush:impressions"');
    expect(flushWorker).toContain('redis.call("get", KEYS[1]) == ARGV[1]');
    const fencedLock = readRepoFile("lib/redis/fencedLock.ts");
    expect(flushCron).toContain("runWithFencedDistributedLock");
    expect(flushCron).toContain("lock:flush:impressions:ad_impressions");
    expect(fencedLock).toContain('redis.call("GET", KEYS[1]) == ARGV[1]');
  });
});
