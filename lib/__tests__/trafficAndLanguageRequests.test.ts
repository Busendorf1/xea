import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { shouldRecordTrafficRequest } from "@/lib/analytics/trafficTelemetry";

describe("Language Request Tracking & Scalable Geo/Daily Traffic Telemetry", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("defines strict service_role tables and atomic rollup RPCs in SQL migration", () => {
    const sql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261223010000_language_requests_and_traffic_rollups.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("public.language_requests");
    expect(sql).toContain("public.language_request_totals");
    expect(sql).toContain("submit_language_request_atomic");
    expect(sql).toContain("public.traffic_daily_totals");
    expect(sql).toContain("public.traffic_geo_daily");
    expect(sql).toContain("upsert_traffic_rollups_batch_atomic");
    expect(sql).toContain("prune_old_traffic_geo_daily");
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE ALL");
  });

  it("filters edge traffic capture to real HTML pageviews and initial mobile opens only", () => {
    const webHtml = new NextRequest("https://paayh.com/logged-in", {
      headers: {
        accept: "text/html,application/xhtml+xml",
        "user-agent": "Mozilla/5.0 Chrome/120.0",
      },
    });
    expect(shouldRecordTrafficRequest(webHtml)).toBe(true);

    const prefetch = new NextRequest("https://paayh.com/logged-in", {
      headers: { accept: "text/html", "next-router-prefetch": "1" },
    });
    expect(shouldRecordTrafficRequest(prefetch)).toBe(false);

    const bot = new NextRequest("https://paayh.com/", {
      headers: { accept: "text/html", "user-agent": "Googlebot/2.1" },
    });
    expect(shouldRecordTrafficRequest(bot)).toBe(false);

    const staticAsset = new NextRequest("https://paayh.com/logo.png");
    expect(shouldRecordTrafficRequest(staticAsset)).toBe(false);

    const webApi = new NextRequest("https://paayh.com/api/feed", {
      headers: { accept: "application/json" },
    });
    expect(shouldRecordTrafficRequest(webApi)).toBe(false);

    const mobileInitialFeed = new NextRequest("https://paayh.com/api/feed?offset=0", {
      headers: { "x-client-platform": "ios" },
    });
    expect(shouldRecordTrafficRequest(mobileInitialFeed)).toBe(true);

    const mobileScrollFeed = new NextRequest("https://paayh.com/api/feed?offset=20", {
      headers: { "x-client-platform": "android" },
    });
    expect(shouldRecordTrafficRequest(mobileScrollFeed)).toBe(false);

    const adminPath = new NextRequest("https://paayh.com/admin", {
      headers: { accept: "text/html" },
    });
    expect(shouldRecordTrafficRequest(adminPath)).toBe(false);
  });

  it("POST /api/language-request validates coming_soon codes, records atomically, and evicts admin cache", async () => {
    const rpcMock = vi.fn(async () => ({
      data: { success: true, alreadyRequested: false, languageCode: "de" },
      error: null,
    }));
    const delMock = vi.fn(async () => 1);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcMock },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: delMock },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/i18n/languages", () => ({
      PAAYH_LANGUAGES: [
        { code: "en", name: "English", status: "available" },
        { code: "de", name: "German", status: "coming_soon" },
      ],
    }));

    const { POST } = await import("@/app/api/language-request/route");

    const badReq = new NextRequest("https://paayh.com/api/language-request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ languageCode: "en" }),
    });
    expect((await POST(badReq)).status).toBe(400);

    const okReq = new NextRequest("https://paayh.com/api/language-request", {
      method: "POST",
      headers: { "content-type": "application/json", "x-client-platform": "android" },
      body: JSON.stringify({ languageCode: "de" }),
    });
    const okRes = await POST(okReq);
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.success).toBe(true);
    expect(json.alreadyRequested).toBe(false);
    expect(rpcMock).toHaveBeenCalledWith("submit_language_request_atomic", {
      p_email: "user@paayh.com",
      p_language_code: "de",
      p_client_type: "android",
    });
    expect(delMock).toHaveBeenCalledWith("admin:traffic_lang:v1:30");
  });

  it("DELETE /api/language-request validates codes, withdraws atomically, and evicts admin cache", async () => {
    const sql = fs.readFileSync(
      path.join(
        process.cwd(),
        "supabase/migrations/20261223040000_withdraw_language_request_rpc.sql"
      ),
      "utf8"
    );
    expect(sql).toContain("withdraw_language_request_atomic");
    expect(sql).toContain("GREATEST(0, request_count - 1)");
    expect(sql).toContain("REVOKE ALL");

    const rpcMock = vi.fn(async () => ({
      data: { success: true, removed: true, languageCode: "de" },
      error: null,
    }));
    const delMock = vi.fn(async () => 1);

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: rpcMock },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { del: delMock },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/i18n/languages", () => ({
      PAAYH_LANGUAGES: [
        { code: "en", name: "English", status: "available" },
        { code: "de", name: "German", status: "coming_soon" },
      ],
    }));

    const { DELETE } = await import("@/app/api/language-request/route");
    const badRes = await DELETE(
      new NextRequest("https://paayh.com/api/language-request?languageCode=en", {
        method: "DELETE",
      })
    );
    expect(badRes.status).toBe(400);

    const okRes = await DELETE(
      new NextRequest("https://paayh.com/api/language-request?languageCode=de", {
        method: "DELETE",
      })
    );
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.success).toBe(true);
    expect(json.removed).toBe(true);
    expect(rpcMock).toHaveBeenCalledWith("withdraw_language_request_atomic", {
      p_email: "user@paayh.com",
      p_language_code: "de",
    });
    expect(delMock).toHaveBeenCalledWith("admin:traffic_lang:v1:30");

    const webPageSrc = fs.readFileSync(
      path.join(process.cwd(), "components/DashboardClient/LanguageSelectionPage.tsx"),
      "utf8"
    );
    expect(webPageSrc).toContain("Undo");
    expect(webPageSrc).not.toContain("style={{");
  });

  it("GET /api/admin/traffic serves from Redis cache with zero DB round trips and enforces admin RBAC", async () => {
    const fromSpy = vi.fn();
    const cachedPayload = {
      success: true,
      generatedAt: new Date().toISOString(),
      days: 30,
      storageMode: "redis+db",
      totals: {
        pageViews: 1200,
        uniqueVisitorsEst: 480,
        webViews: 900,
        iosViews: 180,
        androidViews: 120,
        activeDays: 5,
        topCountry: "NG",
        totalLanguageRequests: 42,
      },
      dailySeries: [],
      countries: [{ countryCode: "NG", visits: 1000, sharePct: 83.3 }],
      cities: [{ countryCode: "NG", city: "Lagos", visits: 600, sharePct: 50 }],
      languageRequests: [{ languageCode: "de", requestCount: 42, updatedAt: null }],
    };

    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@paayh.com" }, response: null })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { get: vi.fn(async () => JSON.stringify(cachedPayload)), set: vi.fn(async () => "OK") },
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: fromSpy, rpc: vi.fn() },
      supabaseReadOnly: { from: fromSpy },
    }));

    const { GET } = await import("@/app/api/admin/traffic/route");
    const res = await GET(new NextRequest("https://paayh.com/api/admin/traffic?days=30"));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.totals.pageViews).toBe(1200);
    expect(json.languageRequests[0].requestCount).toBe(42);
    expect(fromSpy).not.toHaveBeenCalled();

    const tabSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminTrafficTab.tsx"),
      "utf8"
    );
    expect(tabSrc).not.toContain("style={{");
    const cssSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminTrafficTab.module.css"),
      "utf8"
    );
    expect(cssSrc).toContain("--font-geist-sans");
    expect(tabSrc).toContain("telemetryConfigured === false");
    expect(tabSrc).toContain("db_only");

    // Verify middleware avoids double-counting 307 redirects on / and /login
    const mwSrc = fs.readFileSync(path.join(process.cwd(), "middleware.ts"), "utf8");
    expect(mwSrc).toContain("Do NOT record telemetry here");
    expect(mwSrc).toContain("scheduleTrafficTelemetry()");

    // Verify Edge Functions record mobile traffic with zero DB cost
    const edgeHelper = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/_shared/trafficTelemetry.ts"),
      "utf8"
    );
    expect(edgeHelper).toContain("traffic:daily:");
    expect(edgeHelper).toContain("traffic:uv:");
    expect(edgeHelper).toContain("PFADD");
    const campaignsEdge = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/campaigns-action/index.ts"),
      "utf8"
    );
    expect(campaignsEdge).toContain("scheduleEdgeTrafficRecord");
    const userEdge = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/index.ts"),
      "utf8"
    );
    expect(userEdge).toContain("scheduleEdgeTrafficRecord");
  });
});
