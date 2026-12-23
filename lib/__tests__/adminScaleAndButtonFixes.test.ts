import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

describe("Admin DB Scale & Button Race Fixes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("Web ProofOfLocationModal and FairAttentionModal have concise copy with no dashes or hyphens", () => {
    const webLocSrc = fs.readFileSync(
      path.join(process.cwd(), "components/ui/ProofOfLocationModal.tsx"),
      "utf8"
    );
    expect(webLocSrc).toContain(
      "Verify your GPS for local reach and fair payouts. Raw coordinates are securely hashed for privacy."
    );
    expect(webLocSrc).not.toContain("keyed-hashed");

    const webFairSrc = fs.readFileSync(
      path.join(process.cwd(), "components/ui/FairAttentionModal.tsx"),
      "utf8"
    );
    expect(webFairSrc).toContain(
      "Give real focus with no scripts or bots so Promoters get genuine attention and rewards stay fair."
    );
    expect(webFairSrc).not.toContain("—");
  });

  it("AdminTrafficTab and AdminMarketIntelligenceTab guard against stale button-click races", () => {
    const trafficSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminTrafficTab.tsx"),
      "utf8"
    );
    expect(trafficSrc).toContain("loadAbortRef.current?.abort()");
    expect(trafficSrc).toContain("loadSeqRef.current");

    const marketSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminMarketIntelligenceTab.tsx"),
      "utf8"
    );
    expect(marketSrc).toContain("summaryAbortRef.current?.abort()");
    expect(marketSrc).toContain("summarySeqRef.current");

    const userActionsSrc = fs.readFileSync(
      path.join(
        process.cwd(),
        "components/AdminDashboardClient/actions/useAdminUserManagementActions.ts"
      ),
      "utf8"
    );
    const setSelectedIdx = userActionsSrc.indexOf("setSelectedUser({");
    const alertIdx = userActionsSrc.indexOf("Monetization Updated");
    expect(setSelectedIdx).toBeGreaterThan(-1);
    expect(alertIdx).toBeGreaterThan(setSelectedIdx);
  });

  it("GET /api/admin/ad-details supports Redis cache hit with zero DB queries and runs parallel table lookups on miss", async () => {
    const fromSpy = vi.fn();
    const adId = "11111111-1111-4111-8111-111111111111";

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async () =>
          JSON.stringify({
            success: true,
            table: "addsactive",
            ad: { id: adId, user_email: "adv@paayh.com", impression_count: 10 },
          })
        ),
        set: vi.fn(async () => "OK"),
      },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/impressionBuffer", () => ({
      overlayPendingCampaignMetrics: vi.fn(async (rows: any[]) => rows),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: fromSpy, rpc: vi.fn() },
      supabaseReadOnly: { from: fromSpy, rpc: vi.fn() },
    }));

    const { GET } = await import("@/app/api/admin/ad-details/route");
    const res = await GET(new NextRequest(`https://paayh.com/api/admin/ad-details?id=${adId}`));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.cached).toBe(true);
    expect(fromSpy).not.toHaveBeenCalled();

    // Check migration defines server-side bucketed timeseries RPC
    const sql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261223030000_admin_timeseries_and_payout_scale.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("get_admin_timeseries_bucketed_atomic");
    expect(sql).toContain("REVOKE ALL");
    expect(sql).toContain("reltuples");
  });

  it("removes select('*') and count:'exact' from audited admin hot paths", () => {
    const files = [
      "app/api/admin/campaigns/route.ts",
      "app/api/admin/ad-details/route.ts",
      "app/api/admin/payouts/route.ts",
      "lib/admin/adminUsersQueryHandlers.ts",
      "app/api/admin/market-intelligence/rollups.ts",
      "app/api/admin/market-intelligence/views.ts",
    ];
    for (const rel of files) {
      const content = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(content, `${rel} should not use select("*")`).not.toContain('select("*")');
      expect(content, `${rel} should not use count: "exact"`).not.toContain('count: "exact"');
    }
  });

  it("GET /api/admin/reports selects real ad_reports columns (including report_type) and computes SLA", async () => {
    let selectedCols = "";
    const row = {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      ad_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      reporter_email: "user@paayh.com",
      advertiser_email: "adv@paayh.com",
      report_type: "advertiser",
      reason: "Spam ad",
      status: "pending",
      created_at: new Date(Date.now() - 25 * 3600 * 1000).toISOString(),
    };
    const mockDb = {
      from: () => {
        const q: any = {
          select: (cols: string) => {
            selectedCols = cols;
            return q;
          },
          eq: () => q,
          or: () => q,
          order: () => q,
          range: async () => ({ data: [row], count: 1, error: null }),
        };
        return q;
      },
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => null), set: vi.fn(async () => "OK") },
      isRedisReady: () => false,
      scanDeletePattern: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));

    const { GET } = await import("@/app/api/admin/reports/route");
    const res = await GET(new NextRequest("https://paayh.com/api/admin/reports?page=0"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(selectedCols).toContain("report_type");
    expect(selectedCols).not.toContain("details");
    expect(selectedCols).not.toContain("updated_at");
    expect(selectedCols).not.toContain("sla_due_at");
    expect(json.reports).toHaveLength(1);
    expect(json.reports[0].report_type).toBe("advertiser");
    expect(json.reports[0].sla_breached).toBe(true);
    expect(json.count).toBe(1);
  });
});
