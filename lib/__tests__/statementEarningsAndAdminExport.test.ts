import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  extractEarningDetails,
  formatStatementAmount,
  isStatementCredit,
  isStatementEarning,
  escapeStatementCsvCell,
} from "../../components/Statement/statementUtils";

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

describe("Statement Earnings, Currency Formatting & Admin User Statement Download", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // ===========================================================================
  // 1. Statement Utils: Earning Detection, Metadata Extraction & Currency
  // ===========================================================================
  describe("1. Statement Utils & Currency Formatting", () => {
    it("identifies earning & credit types and formats +₦30.00 (Nigeria) vs +$3.00 (USD/Global)", () => {
      expect(isStatementEarning("earning")).toBe(true);
      expect(isStatementEarning("earn")).toBe(true);
      expect(isStatementEarning("poll_earning")).toBe(true);
      expect(isStatementEarning("withdrawal")).toBe(false);

      expect(isStatementCredit("earning")).toBe(true);
      expect(isStatementCredit("earn")).toBe(true);
      expect(isStatementCredit("transfer_received")).toBe(true);
      expect(isStatementCredit("transfer_sent")).toBe(false);
      expect(isStatementCredit("withdrawal")).toBe(false);

      expect(formatStatementAmount(30, "Nigeria")).toBe("₦30.00");
      expect(formatStatementAmount(30, null)).toBe("₦30.00");
      expect(formatStatementAmount(4500, "United States")).toBe("$3.00");
      expect(formatStatementAmount(4500, "United Kingdom")).toBe("$3.00");
    });

    it("extracts brand, ad_id, transaction_id, category, and bidded/poll source while stripping enc:v1 ciphertexts", () => {
      const biddedPoll = extractEarningDetails({
        id: "tx-1",
        reference: "earn_abc123",
        amount: 45,
        status: "success",
        type: "earning",
        description: "Earned from Studio Pulse",
        created_at: "2026-12-03T00:00:00Z",
        metadata: {
          ad_id: "11111111-2222-3333-4444-555555555555",
          transaction_id: "earn_abc123",
          brand_name: "Studio Pulse",
          ad_category: "creators_and_artist",
          is_bidded: true,
          is_poll: true,
        },
      });
      expect(biddedPoll.isEarning).toBe(true);
      expect(biddedPoll.brandName).toBe("Studio Pulse");
      expect(biddedPoll.adId).toBe("11111111-2222-3333-4444-555555555555");
      expect(biddedPoll.transactionId).toBe("earn_abc123");
      expect(biddedPoll.categoryLabel).toBe("Creators and Artist");
      expect(biddedPoll.isBidded).toBe(true);
      expect(biddedPoll.isPoll).toBe(true);
      expect(biddedPoll.sourceLabel).toBe("Bidded Ad • From Poll");

      const pollOnly = extractEarningDetails({
        id: "tx-2",
        reference: "earn_poll_1",
        type: "earning",
        metadata: {
          ad_id: "ad-poll-1",
          brand_name: "enc:v1:iv:tag:cipher",
          ad_category: "business",
          is_bidded: false,
          is_poll: true,
        },
      });
      expect(pollOnly.brandName).toBeNull();
      expect(pollOnly.isBidded).toBe(false);
      expect(pollOnly.isPoll).toBe(true);
      expect(pollOnly.sourceLabel).toBe("From Poll");

      const biddedOnly = extractEarningDetails({
        id: "tx-3",
        reference: "earn_bid_1",
        type: "earning",
        metadata: {
          ad_id: "ad-bid-1",
          brand_name: "Acme Corp",
          ad_category: "product_sales",
          is_bidded: true,
          is_poll: false,
        },
      });
      expect(biddedOnly.isBidded).toBe(true);
      expect(biddedOnly.isPoll).toBe(false);
      expect(biddedOnly.sourceLabel).toBe("Bidded Ad");
    });

    it("neutralizes CSV formula injection in statement export cells", () => {
      expect(escapeStatementCsvCell("=SUM(A1:A2)")).toBe(`"'=SUM(A1:A2)"`);
      expect(escapeStatementCsvCell("+30.00")).toBe(`"'+30.00"`);
      expect(escapeStatementCsvCell("Normal Brand")).toBe(`"Normal Brand"`);
    });
  });

  // ===========================================================================
  // 2. Statement Sheet Column Preservation & UI Contracts
  // ===========================================================================
  describe("2. Statement Sheet Column Count & UI Contracts", () => {
    it("hides Reference/Tx ID and Ad ID from user statement tables (kept on receipt and admin statement)", () => {
      const tableSrc = readRepoFile("components/Statement/StatementTableViews.tsx");
      const theadMatches = Array.from(tableSrc.matchAll(/<thead>([\s\S]*?)<\/thead>/g));
      expect(theadMatches).toHaveLength(2);

      const paymentsThCount = (theadMatches[0][1].match(/<th\b/g) || []).length;
      const withdrawalsThCount = (theadMatches[1][1].match(/<th\b/g) || []).length;
      expect(paymentsThCount).toBe(6);
      expect(withdrawalsThCount).toBe(5);

      expect(tableSrc).toContain("Bidded Ad");
      expect(tableSrc).toContain("From Poll");
      expect(tableSrc).toContain("earning.brandName");
      expect(tableSrc).toContain("earning.categoryLabel");
      expect(tableSrc).not.toContain("Ad ID:");
      expect(tableSrc).not.toContain("Tx ID:");
      expect(tableSrc).not.toContain("Ref: {");
      expect(tableSrc).toContain("userCountry");
    });

    it("preserves 6 CSV columns in Statement/page.tsx and includes Earnings filter card", () => {
      const pageSrc = readRepoFile("components/Statement/page.tsx");
      expect(pageSrc).toContain('handleCardClick("earning")');
      expect(pageSrc).toContain("Earnings");
      expect(pageSrc).toContain('["Date & Time", "Reference", "Type", "Description", `Amount (${currencyCfg.code})`, "Status"]');
      expect(pageSrc).toContain("currentUserCountry={profile?.country}");
    });

    it("TransactionReceiptModal treats earning as credit and renders brand, category, source, and ad id", () => {
      const receiptSrc = readRepoFile("components/Receipt/TransactionReceiptModal.tsx");
      expect(receiptSrc).toContain('txTypeLower === "earning"');
      expect(receiptSrc).toContain("Earned From (Brand)");
      expect(receiptSrc).toContain("Ad Category");
      expect(receiptSrc).toContain("Earning Source");
      expect(receiptSrc).toContain("Ad ID");
      expect(receiptSrc).toContain("formatCurrency(val, currentUserCountry, { convertFromNgn: true })");
    });
  });

  // ===========================================================================
  // 3. Admin Users Statement Button, Modal View & CSV Export Endpoint
  // ===========================================================================
  describe("3. Admin /admin Users Statement Button & Download Endpoint", () => {
    it("AdminAccountsTab exposes Statement button opening initialTab: statement, and AdminUserSuiteStatementTab preserves 5 columns with Download buttons", () => {
      const accountsSrc = readRepoFile("components/AdminDashboardClient/AdminAccountsTab.tsx");
      expect(accountsSrc).toContain('initialTab: "statement"');
      expect(accountsSrc).toContain("Statement");

      const suiteStmtSrc = readRepoFile("components/AdminDashboardClient/AdminUserSuiteStatementTab.tsx");
      const theadMatch = suiteStmtSrc.match(/<thead>([\s\S]*?)<\/thead>/);
      expect(theadMatch).toBeTruthy();
      const thCount = (theadMatch![1].match(/<th\b/g) || []).length;
      expect(thCount).toBe(5);
      expect(suiteStmtSrc).toContain("Download Statement (CSV)");
      expect(suiteStmtSrc).toContain("Print / PDF");
      expect(suiteStmtSrc).toContain("/api/admin/users?type=user_statement");
    });

    it("GET /api/admin/users?type=user_statement enforces admin auth and exports formula-safe CSV with earning metadata", async () => {
      const mockVerifyAdmin = vi.fn();
      const dbCalls: Array<{ table: string; filters: Record<string, any> }> = [];

      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: mockVerifyAdmin,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK"), del: vi.fn(async () => 1), incr: vi.fn(async () => 1) },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const makeBuilder = (table: string) => {
          const filters: Record<string, any> = {};
          const builder: any = {
            select: vi.fn(() => builder),
            eq: vi.fn((col: string, val: any) => {
              filters[col] = val;
              return builder;
            }),
            order: vi.fn(() => builder),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            limit: vi.fn(async () => {
              dbCalls.push({ table, filters: { ...filters } });
              if (table === "users") {
                return {
                  data: [
                    {
                      id: "user-123",
                      email: "earner@example.com",
                      username: "earner1",
                      country: "United States",
                    },
                  ],
                  error: null,
                };
              }
              if (table === "payments") {
                return {
                  data: [
                    {
                      id: "pay-1",
                      user_email: "earner@example.com",
                      reference: "earn_tx_001",
                      amount: 4500,
                      currency: "NGN",
                      type: "earning",
                      status: "success",
                      description: "Earned from Nike (Business • Bidded Ad • From Poll)",
                      metadata: {
                        ad_id: "ad-uuid-99",
                        brand_name: "Nike",
                        ad_category: "business",
                        ad_category_label: "Business",
                        is_bidded: true,
                        is_poll: true,
                        earning_source_label: "Bidded Ad • From Poll",
                      },
                      created_at: "2026-12-03T00:10:00.000Z",
                    },
                    {
                      id: "pay-2",
                      user_email: "earner@example.com",
                      reference: "wd_001",
                      amount: 1500,
                      currency: "NGN",
                      type: "withdrawal",
                      status: "success",
                      description: "=CMD|calc",
                      metadata: {},
                      created_at: "2026-12-02T00:10:00.000Z",
                    },
                  ],
                  error: null,
                };
              }
              return { data: [], error: null };
            }),
          };
          return builder;
        };
        const client = { from: vi.fn((t: string) => makeBuilder(t)), rpc: vi.fn(async () => ({ data: null, error: null })) };
        return { default: client, supabaseReadOnly: client };
      });

      const { GET } = await import("../../app/api/admin/users/route");

      // Non-admin rejected 403
      mockVerifyAdmin.mockResolvedValueOnce(null);
      const unauthRes = await GET(new NextRequest("http://localhost:3000/api/admin/users?type=user_statement&userId=user-123&exportCsv=true"));
      expect(unauthRes.status).toBe(403);

      // Admin succeeds with CSV attachment
      mockVerifyAdmin.mockResolvedValueOnce({ email: "admin@paayh.com" });
      const res = await GET(new NextRequest("http://localhost:3000/api/admin/users?type=user_statement&userId=user-123&exportCsv=true"));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/csv");
      expect(res.headers.get("content-disposition")).toContain("Paayh_Statement_earner1_");

      const csvText = await res.text();
      expect(csvText).toContain("Amount (USD)");
      expect(csvText).toContain("earn_tx_001");
      expect(csvText).toContain("Nike");
      expect(csvText).toContain("ad-uuid-99");
      expect(csvText).toContain("Bidded Ad • From Poll");
      expect(csvText).toContain("+$3.00");
      expect(csvText).toContain("-$1.00");
      expect(csvText).toContain("'=CMD|calc");

      // Indexed exact lookup verification
      expect(dbCalls.find((c) => c.table === "payments")?.filters.user_email).toBe("earner@example.com");
    });
  });

  // ===========================================================================
  // 4. Earn Pipeline, Redis Cache Versioning & Canonical SQL / Edge Parity
  // ===========================================================================
  describe("4. Earn Pipeline Statement Ledger & Canonical SQL/Edge Parity", () => {
    it("syncPostEarnCaches increments statement:ver:<email> and deletes legacy statement keys", async () => {
      const delSpy = vi.fn(async (..._keys: string[]) => 1);
      const incrSpy = vi.fn(async (_key: string) => 2);
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "ready",
          set: vi.fn(async () => "OK"),
          del: delSpy,
          incr: incrSpy,
          hincrby: vi.fn(async () => 1),
          expire: vi.fn(async () => 1),
          hset: vi.fn(async () => 1),
          sadd: vi.fn(async () => 1),
          get: vi.fn(async () => JSON.stringify({ email: "earner@paayh.com", balance: 100 })),
          pipeline: () => {
            const ops: Array<() => void> = [];
            const p: any = {
              set: vi.fn(() => p),
              del: vi.fn((...keys: string[]) => {
                ops.push(() => keys.forEach((k) => delSpy(k)));
                return p;
              }),
              incr: vi.fn((key: string) => {
                ops.push(() => incrSpy(key));
                return p;
              }),
              hincrby: vi.fn(() => p),
              expire: vi.fn(() => p),
              hset: vi.fn(() => p),
              sadd: vi.fn(() => p),
              get: vi.fn(() => p),
              exec: vi.fn(async () => {
                ops.forEach((fn) => fn());
                return [[null, "OK"]];
              }),
            };
            return p;
          },
        },
        isRedisReady: () => true,
      }));

      const { syncPostEarnCaches } = await import("../earn/redisSync");
      await syncPostEarnCaches({
        emailKey: "earner@paayh.com",
        adId: "ad-1",
        liveClicks: 501,
        updatedBalance: 130,
        atomicViews: 1,
        atomicCap: 1,
      });

      expect(incrSpy).toHaveBeenCalledWith("statement:ver:earner@paayh.com");
      expect(delSpy).toHaveBeenCalledWith("statement:payments:earner@paayh.com");
      expect(delSpy).toHaveBeenCalledWith("statement:all:earner@paayh.com");
    });

    it("claimFallback inserts earning row into public.payments with brand, ad_id, category, bidded & poll metadata", async () => {
      const insertedPayments: any[] = [];
      vi.doMock("@/lib/authHelper", () => ({
        isAdminEmail: () => false,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => {
        const client: any = {
          from: vi.fn((table: string) => {
            const q: any = {
              select: vi.fn(() => q),
              eq: vi.fn(() => q),
              update: vi.fn(() => q),
              insert: vi.fn(async (row: any) => {
                if (table === "payments") insertedPayments.push(row);
                return { data: [row], error: null };
              }),
              upsert: vi.fn(async () => ({ data: null, error: null })),
              delete: vi.fn(() => q),
              maybeSingle: vi.fn(async () => {
                if (table === "users") {
                  return {
                    data: {
                      id: "u1",
                      balance: 100,
                      monetization_clicks: 500,
                      monetized: "true",
                      has_cancelled_monetization: false,
                      atw_tier: "ATW1",
                      business_name: "Alpha Brand",
                    },
                    error: null,
                  };
                }
                if (table === "addsactive") {
                  return {
                    data: {
                      cost_per_impression: 50,
                      user_frequency_cap: 1,
                      impressions: 100,
                      impression_count: 10,
                      completed_at: null,
                      is_paused: false,
                      is_admin_post: false,
                      user_email: "brand@alpha.com",
                      ad_type: "product_sales",
                      is_bidded: true,
                      poll_options: ["Yes", "No"],
                      custom_brand_name: "Alpha Brand",
                    },
                    error: null,
                  };
                }
                if (table === "deactivated_users" || table === "ad_impressions") {
                  return { data: null, error: null };
                }
                return { data: null, error: null };
              }),
            };
            return q;
          }),
          rpc: vi.fn(async () => ({ data: null, error: null })),
        };
        return { default: client, supabaseAdmin: client };
      });
      vi.doMock("@/lib/affiliateEngine", () => ({ creditAffiliatePlatformShare: vi.fn(async () => {}) }));
      vi.doMock("@/lib/impressionBuffer", () => ({ bufferAdImpression: vi.fn(async () => {}) }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
      }));

      const { runEarnClaimFallback } = await import("../earn/claimFallback");
      const res = await runEarnClaimFallback({
        adId: "11111111-1111-4111-8111-111111111111",
        emailKey: "earner@paayh.com",
        adIdToUnlock: null,
        rawCpi: 50,
        bonusSeconds: 0,
        now: Date.now(),
        evictExhaustedAdCaches: async () => {},
      });

      expect(res.errorResponse).toBeUndefined();
      expect(res.earnedRateNumber).toBeGreaterThan(0);
      expect(insertedPayments).toHaveLength(1);
      expect(insertedPayments[0]).toMatchObject({
        user_email: "earner@paayh.com",
        type: "earning",
        status: "success",
        amount: res.earnedRateNumber,
      });
      expect(insertedPayments[0].metadata).toMatchObject({
        ad_id: "11111111-1111-4111-8111-111111111111",
        brand_name: "Alpha Brand",
        ad_category: "product_sales",
        ad_category_label: "Product Sales",
        is_bidded: true,
        is_poll: true,
        earning_source: "bidded_poll",
        earning_source_label: "Bidded Ad • From Poll",
      });
    });

    it("claimProcessor updates payments earning row when agent commission is deducted", async () => {
      const updatedPayments: any[] = [];
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        atomicCheckAndAcquireEarnLock: vi.fn(async () => ({ allowed: true })),
        getCachedProfile: vi.fn(async () => null),
        evictAdFromL1FeedCaches: vi.fn(),
      }));
      vi.doMock("@/lib/agentSystem", () => ({
        applyAgentCommissionOnEarning: vi.fn(async () => ({
          netEarnerAmount: 29.4,
          deductedAmount: 0.6,
          adjustedEarnerBalance: 129.4,
          uplineAgentEmail: "agent@paayh.com",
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
        const client: any = {
          rpc: vi.fn(async () => ({
            data: {
              success: true,
              new_balance: 130,
              net_credited: 30,
              clicks: 510,
              is_monetized: true,
              affiliate_credited: true,
              transaction_reference: "earn_rpc_ref_1",
              earning_metadata: {
                ad_id: "ad-99",
                brand_name: "Studio X",
                ad_category: "business",
                ad_category_label: "Business",
                is_bidded: true,
                is_poll: false,
                earning_source: "bidded_ad",
                earning_source_label: "Bidded Ad",
              },
            },
            error: null,
          })),
          from: vi.fn((table: string) => {
            const q: any = {
              update: vi.fn((payload: any) => {
                if (table === "payments") updatedPayments.push(payload);
                return q;
              }),
              eq: vi.fn(() => q),
            };
            return q;
          }),
        };
        return { default: client, supabaseAdmin: client };
      });

      const { processEarnClaim } = await import("../earn/claimProcessor");
      const req = new NextRequest("http://localhost:3000/api/earn", { method: "POST" });
      const out = await processEarnClaim({
        request: req,
        adId: "ad-99",
        emailKey: "earner@paayh.com",
        rawCpi: 50,
        bonusSeconds: 0,
        attentionSharePercent: 0.6,
        now: Date.now(),
        logToTerminal: () => {},
      });

      expect(out.earnedRateNumber).toBe(29.4);
      expect(out.updatedBalance).toBe(129.4);
      expect(updatedPayments).toHaveLength(1);
      expect(updatedPayments[0].amount).toBe(29.4);
      expect(updatedPayments[0].metadata.net_amount).toBe(29.4);
      expect(updatedPayments[0].metadata.agent_commission_deducted).toBe(0.6);
    });

    it("canonical SQL migration & Edge Function maintain 500M-scale safety and statement ledger parity", () => {
      const migrationSql = readRepoFile("supabase/migrations/20261203010000_statement_earnings_and_admin_export.sql");
      expect(migrationSql).toContain("BEGIN;");
      expect(migrationSql).toContain("COMMIT;");
      expect(migrationSql).not.toMatch(/\bCONCURRENTLY\b/i);
      expect(migrationSql).toContain("INSERT INTO public.payments");
      expect(migrationSql).toContain("'earning'");
      expect(migrationSql).toContain("'transaction_reference'");
      expect(migrationSql).toContain("'earning_metadata'");
      expect(migrationSql).toContain("NOT IN ('withdrawal', 'transfer_sent', 'transfer_reversal_debit', 'earning'");

      const edgeClaimSrc = readRepoFile("supabase/functions/earn-payout/claimProcessor.ts");
      expect(edgeClaimSrc).toContain("rpcResult.transaction_reference");
      expect(edgeClaimSrc).toContain("statement:ver:");
      expect(edgeClaimSrc).toContain('type: "earning"');
      expect(edgeClaimSrc).toContain("Bidded Ad");
      expect(edgeClaimSrc).toContain("From Poll");
    });
  });
});
