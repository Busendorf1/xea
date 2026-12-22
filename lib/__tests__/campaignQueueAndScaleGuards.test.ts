import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { evaluateCampaignQueueLimits, MAX_APPROVED_UNPAID_QUEUE, MAX_IN_REVIEW_QUEUE } from "../ads/queueLimits";
import { interleaveSafeFeedHighlights } from "../highlights/highlightLifecycle";
import { SAFE_GENERIC_CLIENT_ERROR } from "../utils/clientError";

describe("Campaign & Highlight Queue Limits (3 in review max, 2 approved unpaid max)", () => {
  it("allows up to 3 in-review items when 0 are approved, then blocks the 4th", () => {
    expect(MAX_IN_REVIEW_QUEUE).toBe(3);
    expect(MAX_APPROVED_UNPAID_QUEUE).toBe(2);

    const twoInReview = evaluateCampaignQueueLimits([
      { id: "ad-1", admin_statement: null },
      { id: "ad-2", admin_statement: "PENDING" },
    ]);
    expect(twoInReview.canSubmitNew).toBe(true);
    expect(twoInReview.inReviewCount).toBe(2);
    expect(twoInReview.approvedUnpaidCount).toBe(0);

    const threeInReview = evaluateCampaignQueueLimits([
      { id: "ad-1", admin_statement: null },
      { id: "ad-2", admin_statement: null },
      { id: "ad-3", admin_statement: null },
    ]);
    expect(threeInReview.canSubmitNew).toBe(false);
    expect(threeInReview.blockReason).toBe("in_review");
    expect(threeInReview.canApproveMore).toBe(true);
  });

  it("blocks new submissions AND admin approvals when 2 items are approved unpaid", () => {
    const nowIso = new Date().toISOString();
    const twoApproved = evaluateCampaignQueueLimits(
      [
        { id: "hl-1", admin_statement: `APPROVED: ${nowIso}` },
        { id: "hl-2", admin_statement: `APPROVED: ${nowIso}` },
      ],
      "highlight"
    );
    expect(twoApproved.approvedUnpaidCount).toBe(2);
    expect(twoApproved.canSubmitNew).toBe(false);
    expect(twoApproved.canApproveMore).toBe(false);
    expect(twoApproved.blockReason).toBe("approved_unpaid");
    expect(twoApproved.errorMessage).toMatch(/2 approved highlights awaiting payment/i);
  });

  it("permits adding when 1 is approved + 1 is in review (total 2), and blocks at 1 approved + 2 in review (total 3)", () => {
    const nowIso = new Date().toISOString();
    const oneAppOneRev = evaluateCampaignQueueLimits([
      { id: "ad-1", admin_statement: `APPROVED: ${nowIso}` },
      { id: "ad-2", admin_statement: null },
    ]);
    expect(oneAppOneRev.canSubmitNew).toBe(true);
    expect(oneAppOneRev.canApproveMore).toBe(true);

    const oneAppTwoRev = evaluateCampaignQueueLimits([
      { id: "ad-1", admin_statement: `APPROVED: ${nowIso}` },
      { id: "ad-2", admin_statement: null },
      { id: "ad-3", admin_statement: null },
    ]);
    expect(oneAppTwoRev.canSubmitNew).toBe(false);
    expect(oneAppTwoRev.blockReason).toBe("in_review");
    expect(oneAppTwoRev.canApproveMore).toBe(true);
  });

  it("ignores completed items and >72h expired approvals", () => {
    const expiredIso = new Date(Date.now() - 80 * 3600 * 1000).toISOString();
    const res = evaluateCampaignQueueLimits([
      { id: "ad-1", admin_statement: `APPROVED: ${expiredIso}` },
      { id: "ad-2", admin_statement: `APPROVED: ${new Date().toISOString()}`, completed_at: new Date().toISOString() },
    ]);
    expect(res.approvedUnpaidCount).toBe(0);
    expect(res.inReviewCount).toBe(0);
    expect(res.canSubmitNew).toBe(true);
  });
});

describe("Feed Highlights Seen Exclusion & Retarget Cooldown", () => {
  const adsPool = Array.from({ length: 12 }, (_, idx) => ({ id: `ad-${idx + 1}` }));

  it("excludes seen feed highlight on refresh when daily_retarget_cap is 1", () => {
    const nowMs = Date.UTC(2026, 11, 3, 12, 0, 0);
    const hl = {
      id: "hl-feed-1",
      highlight_type: "feed",
      daily_retarget_cap: 1,
      bid_price: 25000,
      user_email: "brand@example.com",
    };

    const initialFeed = interleaveSafeFeedHighlights(adsPool, [hl], {
      highlightExposureHistory: [],
      nowMs,
    });
    expect(initialFeed.some((it: any) => it.id === "hl-feed-1")).toBe(true);

    const refreshedFeed = interleaveSafeFeedHighlights(adsPool, [hl], {
      highlightExposureHistory: [{ id: "hl-feed-1", brandKey: "brand@example.com", ts: nowMs - 60_000 }],
      nowMs,
    });
    expect(refreshedFeed.some((it: any) => it.id === "hl-feed-1")).toBe(false);
  });

  it("excludes retargeted highlight during cooldown and allows it after cooldown elapses up to cap", () => {
    const nowMs = Date.UTC(2026, 11, 3, 18, 0, 0);
    const hl = {
      id: "hl-feed-2",
      highlight_type: "feed",
      daily_retarget_cap: 2,
      bid_price: 68750,
      user_email: "brand@example.com",
    };

    // Seen 1 hour ago (< 12h cooldown for cap=2) -> hidden on refresh
    const withinCooldown = interleaveSafeFeedHighlights(adsPool, [hl], {
      highlightExposureHistory: [{ id: "hl-feed-2", brandKey: "brand@example.com", ts: nowMs - 3600 * 1000 }],
      nowMs,
    });
    expect(withinCooldown.some((it: any) => it.id === "hl-feed-2")).toBe(false);

    // Seen 13 hours ago (>= 12h cooldown for cap=2) -> eligible for 2nd view
    const afterCooldown = interleaveSafeFeedHighlights(adsPool, [hl], {
      highlightExposureHistory: [{ id: "hl-feed-2", brandKey: "brand@example.com", ts: nowMs - 13 * 3600 * 1000 }],
      nowMs,
    });
    expect(afterCooldown.some((it: any) => it.id === "hl-feed-2")).toBe(true);

    // Seen twice already -> blocked by daily_retarget_cap=2
    const atCap = interleaveSafeFeedHighlights(adsPool, [hl], {
      highlightExposureHistory: [
        { id: "hl-feed-2", brandKey: "brand@example.com", ts: nowMs - 20 * 3600 * 1000 },
        { id: "hl-feed-2", brandKey: "brand@example.com", ts: nowMs - 13 * 3600 * 1000 },
      ],
      nowMs,
    });
    expect(atCap.some((it: any) => it.id === "hl-feed-2")).toBe(false);
  });
});

describe("500M+ Scale, Migration Cleanup, Admin Security, Agent Aliases & 30-Day Inactivity", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("removes all .ilike table scans from poolLoader.ts, agentNetwork.ts, and feedAds.ts", () => {
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const poolLoaderSrc = stripComments(
      fs.readFileSync(path.join(process.cwd(), "lib/feed/poolLoader.ts"), "utf8")
    );
    const agentNetSrc = stripComments(
      fs.readFileSync(path.join(process.cwd(), "lib/agent/agentNetwork.ts"), "utf8")
    );
    const feedAdsSrc = stripComments(
      fs.readFileSync(
        path.join(process.cwd(), "supabase/functions/campaigns-action/feedAds.ts"),
        "utf8"
      )
    );
    expect(poolLoaderSrc).not.toMatch(/\.ilike\s*\(|country\.ilike/i);
    expect(agentNetSrc).not.toMatch(/\.ilike\s*\(|email\.ilike/i);
    expect(feedAdsSrc).not.toMatch(/\.ilike\s*\(|country\.ilike/i);
  });

  it("removes missing public.premium_subscribers index from 20261203000000 migration and enforces 30-day inactivity SQL", () => {
    const oldMigSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261203000000_fixes_scale_columns_cleanup_indexes.sql"),
      "utf8"
    );
    expect(oldMigSrc).not.toMatch(/CREATE\s+INDEX[^;]*public\.premium_subscribers/i);

    const newMigSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261203030000_30day_inactivity_and_scale_indexes.sql"),
      "utf8"
    );
    expect(newMigSrc).toContain("INTERVAL '30 days'");
    expect(newMigSrc).toContain("idx_addsactive_country_exact_active");
  });

  it("removes Quick Wallet Adjustments UI and blocks adjust_balance on /api/admin/users with 403", async () => {
    const tabSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdminDashboardClient/AdminUserSuiteStatementTab.tsx"),
      "utf8"
    );
    expect(tabSrc).not.toMatch(/Custom Amount|\+₦1,000|\+₦5,000|<h[1-6][^>]*>\s*Quick Wallet Adjustments/i);

    vi.doMock("@/lib/authHelper", () => ({
      verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      isAdminEmail: vi.fn(() => true),
      getAuthenticatedEmail: vi.fn(async () => "admin@paayh.com"),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
        })),
      },
      supabaseReadOnly: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({ data: null, error: null })),
        })),
      },
    }));

    const { POST } = await import("../../app/api/admin/users/route");
    const req = new NextRequest("https://paayh.com/api/admin/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "adjust_balance", userId: "u-1", payload: { amount: 1000 } }),
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/disabled for security/i);
  });

  it("accepts both 'register' and 'agent_register' aliases in Web /api/agent and Edge user-action", () => {
    const webAgentRoute = fs.readFileSync(path.join(process.cwd(), "app/api/agent/route.ts"), "utf8");
    const edgeUserIndex = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/index.ts"),
      "utf8"
    );
    expect(webAgentRoute).toContain('"agent_register"');
    expect(webAgentRoute).toContain('"register"');
    expect(edgeUserIndex).toContain('"register"');
    expect(edgeUserIndex).toContain('"agent_register"');
    expect(SAFE_GENERIC_CLIENT_ERROR).toBe("Something went wrong, please try again.");
  });

  it("updates policy sales framing, removes email-username hint, guards Step5 checkingCapacity, and protects 015 RLS SQL", () => {
    const guidelinesSrc = fs.readFileSync(
      path.join(process.cwd(), "components/AdvertiserGuidelines/page.tsx"),
      "utf8"
    );
    const termsSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Terms/TermsEligibilityAndEarnSections.tsx"),
      "utf8"
    );
    const promoterSrc = fs.readFileSync(
      path.join(process.cwd(), "components/ModalLanding/flowPromoterNodes.ts"),
      "utf8"
    );
    const setupSrc = fs.readFileSync(
      path.join(process.cwd(), "app/user/profile-setup/page.tsx"),
      "utf8"
    );
    const step5Src = fs.readFileSync(
      path.join(process.cwd(), "components/Ad/Step5Launch.tsx"),
      "utf8"
    );
    const rlsSqlSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/015_enable_rls_on_exposed_tables.sql"),
      "utf8"
    );

    expect(guidelinesSrc).not.toMatch(/never sales/i);
    expect(guidelinesSrc).toMatch(/measurable,\s+predictable sales/i);
    expect(termsSrc).not.toMatch(/never sales/i);
    expect(termsSrc).toMatch(/verified human attention delivery/i);
    expect(promoterSrc).toMatch(/measurable and predictable sales/i);
    expect(setupSrc).not.toMatch(/no email addresses/i);
    expect(step5Src).toContain("isCheckingCapacity");
    expect(rlsSqlSrc).toContain("to_regclass('public.premium_subscribers')");
  });
});
