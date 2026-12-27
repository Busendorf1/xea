import fs from "fs";
import path from "path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("Pre-Production Security Audit Remediation Suite", () => {
  const originalAdminEmail = process.env.ADMIN_EMAIL;
  const originalAdminEmails = process.env.ADMIN_EMAILS;
  const originalNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (originalAdminEmail === undefined) delete process.env.ADMIN_EMAIL;
    else process.env.ADMIN_EMAIL = originalAdminEmail;
    if (originalAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = originalAdminEmails;
    (process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv;
  });

  it("APP-C1: highlight boost amortizes customPriorityBid across total days and eliminates 99.8% extension discount", async () => {
    const { computeBoostPricingAndPayload } = await import("../ads/boostHelpers");
    const { computeHighlightBoostQuote } = await import("../ads/boostQuote");

    // 10-day highlight with existing ₦50,000/day bid extended by 10 days with ₦1,000 customPriorityBid
    // Must charge 10 * ₦50,000 + ₦1,000 = ₦501,000 (NOT 10 * ₦1,000 + ₦1,000 = ₦11,000!)
    const evalRes = await computeBoostPricingAndPayload({
      isHighlight: true,
      ad: {
        highlight_type: "status",
        campaign_days: 10,
        bid_price: 50000,
        is_bidded: true,
        total_cost: 500000,
      },
      addImpressionsNum: 0,
      addDaysNum: 10,
      newCostPerImpression: 50000,
      customPriorityBid: 1000,
      userCountry: "Nigeria",
      isAdmin: false,
    });
    expect(evalRes.error).toBeUndefined();
    expect(evalRes.totalCost).toBe(501000);
    // Amortized effective daily bid: 50,000 + 1,000 / 20 = 50,050 (NOT 51,000!)
    expect(evalRes.effectiveCost).toBe(50050);

    // Quote engine must agree on amortized effective daily bid & extension base daily cost
    const quote = computeHighlightBoostQuote({
      highlightType: "status",
      campaignDays: 10,
      additionalDays: 10,
      bidPriceNgn: 50000,
      isBidded: true,
      customPriorityBidLocal: 1000,
      pricingCountry: "Nigeria",
    });
    expect(quote.totalCostNgn).toBe(501000);
    expect(quote.effectiveDailyNgn).toBe(50050);

    // Non-finite / NaN customPriorityBid must be rejected
    const badRes = await computeBoostPricingAndPayload({
      isHighlight: true,
      ad: { highlight_type: "status", campaign_days: 5, bid_price: 1000 },
      addImpressionsNum: 0,
      addDaysNum: 1,
      newCostPerImpression: 1000,
      customPriorityBid: Number.NaN,
      userCountry: "Nigeria",
      isAdmin: false,
    });
    expect(badRes.error).toBeDefined();

    // Settlement cap + Edge parity checks
    const procPay = readRepoFile("lib/payment/processPayment.ts");
    const edgeBoostPlan = readRepoFile("supabase/functions/campaigns-action/manageBoostPlan.ts");
    const edgeActivator = readRepoFile("supabase/functions/_shared/paymentResourceActivator.ts");
    expect(procPay).toContain("custom_priority_bid_ngn");
    expect(edgeBoostPlan).toContain("customPriorityNgn / totalHighlightDays");
    expect(edgeActivator).toContain("maxFundedDailyBid");
  });

  it("M-3: strictly uses ADMIN_EMAIL with zero hardcoded admin@paayh.com or support@paayh.com defaults", async () => {
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_EMAILS;
    const { isAdminEmail } = await import("../adminHelper");

    expect(isAdminEmail("admin@paayh.com")).toBe(false);
    expect(isAdminEmail("support@paayh.com")).toBe(false);

    process.env.ADMIN_EMAIL = "ops-root@example.com";
    vi.resetModules();
    const fresh = await import("../adminHelper");
    expect(fresh.isAdminEmail("ops-root@example.com")).toBe(true);
    expect(fresh.isAdminEmail("admin@paayh.com")).toBe(false);

    const edgeCors = readRepoFile("supabase/functions/_shared/cors.ts");
    const edgeDeact = readRepoFile("supabase/functions/user-action/deactivation.ts");
    const webDeact = readRepoFile("app/api/profile/deactivate/route.ts");
    const sqlMig = readRepoFile(
      "supabase/migrations/20261213210000_preprod_security_rls_and_trigger_hardening.sql",
    );

    expect(edgeCors).not.toContain('"admin@paayh.com"');
    expect(edgeCors).not.toContain('"support@paayh.com"');
    expect(edgeDeact).not.toContain('"admin@paayh.com"');
    expect(webDeact).toContain("process.env.ADMIN_EMAIL");
    expect(webDeact).not.toContain("process.env.ADMIN_EMAILS");
    expect(sqlMig).not.toContain("'admin@paayh.com'");
    expect(sqlMig).not.toContain("'support@paayh.com'");
  });

  it("H-1 & H-3: strips Auth0 tokenSet from RSC pages and protects all non-webhook /api mutations with CSRF + chunked cookies", () => {
    const adminPage = readRepoFile("app/admin/page.tsx");
    const loggedInPage = readRepoFile("app/logged-in/page.tsx");
    const helpPage = readRepoFile("app/help/page.tsx");
    const middleware = readRepoFile("middleware.ts");
    const logoutRoute = readRepoFile("app/auth/logout/route.ts");

    for (const pageSrc of [adminPage, loggedInPage, helpPage]) {
      expect(pageSrc).not.toContain("session={session}");
      expect(pageSrc).toContain("user:");
    }
    expect(adminPage).toContain("isSessionRevokedByLogout");
    expect(loggedInPage).toContain("isSessionRevokedByLogout");

    // Global CSRF check runs BEFORE isPublicPage early return
    const csrfPos = middleware.indexOf("isCsrfExemptPath");
    const publicReturnPos = middleware.indexOf("if (isPublicPage)");
    expect(csrfPos).toBeGreaterThan(-1);
    expect(publicReturnPos).toBeGreaterThan(csrfPos);
    expect(middleware).toContain("__session__");
    expect(logoutRoute).toContain("__session__");
  });

  it("H-2, H-5, H-9, H-12: hardens Edge feed identity, cancel_ad ownership, pause moderation, and publish approval checks", () => {
    const feedAds = readRepoFile("supabase/functions/campaigns-action/feedAds.ts");
    const feedHl = readRepoFile("supabase/functions/campaigns-action/feedHighlights.ts");
    const engManage = readRepoFile("supabase/functions/campaigns-action/engagementManage.ts");
    const activator = readRepoFile("supabase/functions/_shared/paymentResourceActivator.ts");
    const edgeAuth = readRepoFile("supabase/functions/_shared/auth.ts");
    const accountBlock = readRepoFile("supabase/functions/_shared/accountBlock.ts");

    expect(feedAds).toContain('verifiedEmail === "service_role"');
    expect(feedAds).toContain("canSignFeedTokens");
    expect(feedHl).toContain('verifiedEmail === "service_role"');

    // cancel_ad returns 404 before clearAdBookmarksEdge when caller owns no rows
    expect(engManage).toContain("if (!draftRow && !ownedCompleted)");
    expect(engManage).toContain("isAdminPauseStatementEdge");
    expect(engManage).toContain("isNewsStoragePathSafeToDeleteEdge");

    // Edge publish_ad & publish_highlight re-verify APPROVED: statement + 72h expiry
    expect(activator).toContain('!stmt.startsWith("APPROVED:")');
    expect(activator).toContain("72 * 60 * 60 * 1000");

    // Edge JWKS cache bounded & timing-safe service key comparison
    expect(edgeAuth).toContain("timingSafeEqualStrings");
    expect(edgeAuth).toContain("loadAuth0Jwks");
    expect(accountBlock).toContain('status === "deactivated"');
    expect(accountBlock).toContain("account_status_unavailable");
  });

  it("H-6, H-7, M-2, M-3: enforces ownership-checked storage cleanup, execFile + protocol_whitelist in FFmpeg/ffprobe, and TLS verification", () => {
    const deactivateRoute = readRepoFile("app/api/profile/deactivate/route.ts");
    const transcoder = readRepoFile("lib/utils/transcoder.ts");
    const faststart = readRepoFile("lib/utils/faststart.ts");
    const queue = readRepoFile("lib/queue.ts");
    const lifecycle = readRepoFile("lib/workers/lifecycle.ts");
    const mediaRoute = readRepoFile("app/api/media/[...path]/route.ts");

    expect(deactivateRoute).toContain('purgeStorageMedia(adUrlsToPurge, "ad-media", emailLower, ownerUserId)');
    expect(deactivateRoute).toContain('purgeStorageMedia(newsUrlsToPurge, "news", emailLower, ownerUserId)');
    expect(deactivateRoute).toContain('purgeStorageMedia(avatarUrlToPurge, "dp", emailLower, ownerUserId)');
    expect(deactivateRoute).not.toContain('supabaseAdmin.storage.from("ad-media").remove');

    expect(transcoder).not.toContain('promisify(exec)');
    expect(transcoder).toContain('promisify(execFile)');
    expect(transcoder).toContain('"-protocol_whitelist"');
    expect(transcoder).toContain("isAllowedTranscodeSourceUrl");

    expect(faststart).not.toContain("execAsync");
    expect(faststart).toContain('"-protocol_whitelist"');
    expect(faststart).toContain("MAX_BOX_DEPTH");
    expect(faststart).toContain("finally");

    expect(queue).toContain("REDIS_TLS_REJECT_UNAUTHORIZED");
    expect(lifecycle).toContain("RELEASE_LOCK_LUA");
    expect(mediaRoute).toContain('responseHeaders.set("Cache-Control", "no-store")');
  });

  it("H-10, H-11, H-13, H-14: enforces scoped bm:/sh: HMAC tokens, full 64-hex hashes, unified currency cooldown, and strips target_user_emails", async () => {
    const {
      getEarnTokenCandidateSecrets,
      signAdImpressionToken,
      parseImpressionTokenScope,
      verifyScopedImpressionToken,
    } = await import("../targeting/tokensAndGeo");
    const { sanitizePublicFeedItems } = await import("../feed/publisherProfiles");

    const now = Date.now();
    const bmTok = signAdImpressionToken("ad-1", "user@example.com", now, "bookmark");
    const shTok = signAdImpressionToken("ad-1", "user@example.com", now, "shared");
    const feedTok = signAdImpressionToken("ad-1", "user@example.com", now, "feed");

    expect(bmTok.startsWith("bm:")).toBe(true);
    expect(shTok.startsWith("sh:")).toBe(true);
    expect(parseImpressionTokenScope(bmTok)).toBe("bookmark");
    expect(parseImpressionTokenScope(shTok)).toBe("shared");
    expect(parseImpressionTokenScope(feedTok)).toBe("feed");

    const candidateKeys = getEarnTokenCandidateSecrets();
    expect(
      verifyScopedImpressionToken({
        adId: "ad-1",
        emails: ["user@example.com"],
        servedAt: now,
        token: bmTok,
        candidateKeys,
      }),
    ).toEqual({
      valid: true,
      scope: "bookmark",
    });
    // Cross-scope forgery rejected (stripping bm: prefix fails HMAC verification!)
    expect(
      verifyScopedImpressionToken({
        adId: "ad-1",
        emails: ["user@example.com"],
        servedAt: now,
        token: bmTok.slice(3),
        candidateKeys,
      }).valid,
    ).toBe(false);

    // Public feed sanitizer strips private advertiser targeting email lists
    const sanitized = sanitizePublicFeedItems(
      [
        {
          id: "ad-1",
          user_email: "adv@example.com",
          target_user_emails: ["secret@example.com"],
          target_behavior_segments: ["high_value"],
        },
      ],
      {},
      { viewerEmail: "viewer@example.com" },
    );
    expect((sanitized.items[0] as Record<string, unknown>).target_user_emails).toBeUndefined();
    expect((sanitized.items[0] as Record<string, unknown>).target_behavior_segments).toBeUndefined();

    // Full 64-hex token hashes (no 32-char truncation mismatch)
    const clickRoute = readRepoFile("app/api/campaigns/click/route.ts");
    const pollHelpers = readRepoFile("app/api/campaigns/poll/vote/pollVoteHelpers.ts");
    const pohValidator = readRepoFile("lib/earn/pohValidator.ts");
    const pohBurn = readRepoFile("lib/earn/pohTokenBurn.ts");
    expect(clickRoute).not.toContain('.digest("hex").slice(0, 32)');
    expect(pollHelpers).not.toContain('.digest("hex").slice(0, 32)');
    expect(pohValidator).not.toContain('.digest("hex").slice(0, 32)');
    expect(pohBurn).not.toContain('.digest("hex").slice(0, 32)');

    // Unified currency-tier cooldown across Web & Edge
    const webUpdate = readRepoFile("app/api/update/route.ts");
    const webRecal = readRepoFile("app/api/user/recalibrate-location/route.ts");
    const edgeProfileUpd = readRepoFile("supabase/functions/user-action/profileUpdate.ts");
    expect(webUpdate).toContain("currency_tier_cooldown:");
    expect(webRecal).toContain("cooldown:country_tier:");
    expect(edgeProfileUpd).toContain("cooldown:country_tier:");
  });

  it("H-15 & SQL: migration 20261213210000 locks down all public tables, adds newsactive budget trigger, fixes FOUND bug, and pins search_path", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261213210000_preprod_security_rls_and_trigger_hardening.sql",
    );
    expect(sql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(sql).toContain("FORCE ROW LEVEL SECURITY");
    expect(sql).toContain("REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated");
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.guard_newsactive_bid_paid_budget()");
    expect(sql).toContain("trg_guard_newsactive_bid_paid_budget");
    expect(sql).toContain("IF v_impressions > 0 AND v_cpi > 0 THEN");
    expect(sql).toContain("v_acct_status IN ('banned', 'perm_banned'");
    expect(sql).toContain("v_user_found := FOUND;");
    expect(sql).toContain("ALTER FUNCTION public.%I(%s) SET search_path = public");
  });
});
