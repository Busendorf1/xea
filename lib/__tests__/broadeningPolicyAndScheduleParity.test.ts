import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { computeCampaignBroadeningPlan } from "../targeting/broadeningPlan";
import { evaluateAdTargeting as evalWeb } from "../targeting/matchEvaluator";
import type { TargetableAd, ViewerTargetingProfile } from "../targeting/types";
import {
  isoToDatetimeLocal,
  validateScheduleRange,
} from "../../components/AdminDashboardClient/directPost/scheduleDateUtils";

const ROOT = process.cwd();
const readRepoFile = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

async function loadEdgeTargeting() {
  const rankPath = "../../supabase/functions/_shared/targetingRank.ts";
  const targetPath = "../../supabase/functions/_shared/targeting.ts";
  const rankMod = (await import(/* @vite-ignore */ rankPath)) as {
    computeCampaignBroadeningPlanEdge: (
      ad: Record<string, unknown>,
      nowMs?: number
    ) => {
      broadeningStage: number;
      isRolloverMode: boolean;
      baseUserCap: number;
      effectiveUserCap: number;
      dailyUserCap: number;
      minSpacingMs: number;
    };
  };
  const targetMod = (await import(/* @vite-ignore */ targetPath)) as {
    evaluateAdTargeting: (
      ad: Record<string, unknown>,
      viewer: ViewerTargetingProfile | null,
      options?: { allowRolloverPsychographics?: boolean; broadeningStage?: number }
    ) => {
      eligible: boolean;
      relevanceScore: number;
      isStrictMatch?: boolean;
      reason?: string;
      matchedDimensions?: string[];
    };
    matchesViewerLocationHashedEdge: (params: {
      viewer: ViewerTargetingProfile;
      targetCountries: string[];
      targetStates: string[];
      secretOverride?: string;
    }) => Promise<{ countryMatched: boolean; stateMatched: boolean }>;
  };
  return {
    ...rankMod,
    evalEdge: targetMod.evaluateAdTargeting,
    matchesViewerLocationHashedEdge: targetMod.matchesViewerLocationHashedEdge,
  };
}

describe("Broadening Policy (Stages 0-2), Web/Edge Parity, Schedule UI & SSR Fallback", () => {
  const now = Date.UTC(2026, 11, 28, 12, 0, 0);
  const dayMs = 86_400_000;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("1. Enforces Stage 1 zero cap expansion and Stage 2 (+1 <85%, +2 <50%) identically on Web & Edge", async () => {
    const { computeCampaignBroadeningPlanEdge } = await loadEdgeTargeting();

    // Stage 0: 50% duration elapsed, 20% delivered -> stage 0, capExpansion = 0
    const stage0Ad: TargetableAd = {
      id: "ad-s0",
      campaign_days: 10,
      created_at: new Date(now - 5 * dayMs).toISOString(),
      approved_at: new Date(now - 5 * dayMs).toISOString(),
      impressions: 1000,
      impression_count: 200,
      cost_per_impression: 25,
      user_frequency_cap: 2,
    };
    const w0 = computeCampaignBroadeningPlan(stage0Ad, now);
    const e0 = computeCampaignBroadeningPlanEdge(stage0Ad, now);
    expect(w0.broadeningStage).toBe(0);
    expect(w0.effectiveUserCap).toBe(2);
    expect(e0.broadeningStage).toBe(0);
    expect(e0.effectiveUserCap).toBe(2);
    expect(e0.minSpacingMs).toBe(w0.minSpacingMs);

    // Stage 1: 85% duration elapsed, 40% delivered (even <65%!) -> stage 1, ZERO cap expansion
    const stage1Ad: TargetableAd = {
      ...stage0Ad,
      id: "ad-s1",
      created_at: new Date(now - 8.5 * dayMs).toISOString(),
      approved_at: new Date(now - 8.5 * dayMs).toISOString(),
      impression_count: 400,
      user_frequency_cap: 2,
    };
    const w1 = computeCampaignBroadeningPlan(stage1Ad, now);
    const e1 = computeCampaignBroadeningPlanEdge(stage1Ad, now);
    expect(w1.broadeningStage).toBe(1);
    expect(w1.effectiveUserCap).toBe(2);
    expect(w1.isRollover).toBe(false);
    expect(e1.broadeningStage).toBe(1);
    expect(e1.effectiveUserCap).toBe(2);
    expect(e1.isRolloverMode).toBe(false);
    expect(e1.minSpacingMs).toBe(w1.minSpacingMs);

    // Stage 2 (<50% delivered): +2 cap expansion
    const stage2Low: TargetableAd = {
      ...stage0Ad,
      id: "ad-s2-low",
      created_at: new Date(now - 11 * dayMs).toISOString(),
      approved_at: new Date(now - 11 * dayMs).toISOString(),
      impression_count: 490,
      user_frequency_cap: 2,
    };
    const w2l = computeCampaignBroadeningPlan(stage2Low, now);
    const e2l = computeCampaignBroadeningPlanEdge(stage2Low, now);
    expect(w2l.broadeningStage).toBe(2);
    expect(w2l.effectiveUserCap).toBe(4);
    expect(e2l.broadeningStage).toBe(2);
    expect(e2l.effectiveUserCap).toBe(4);
    expect(e2l.minSpacingMs).toBe(w2l.minSpacingMs);

    // Stage 2 (50%..84.9% delivered): +1 cap expansion
    const stage2Mid: TargetableAd = {
      ...stage2Low,
      id: "ad-s2-mid",
      impression_count: 600,
    };
    const w2m = computeCampaignBroadeningPlan(stage2Mid, now);
    const e2m = computeCampaignBroadeningPlanEdge(stage2Mid, now);
    expect(w2m.broadeningStage).toBe(2);
    expect(w2m.effectiveUserCap).toBe(3);
    expect(e2m.effectiveUserCap).toBe(3);
    expect(e2m.minSpacingMs).toBe(w2m.minSpacingMs);

    // Stage 2 (>=85% delivered): 0 cap expansion
    const stage2High: TargetableAd = {
      ...stage2Low,
      id: "ad-s2-high",
      impression_count: 900,
    };
    const w2h = computeCampaignBroadeningPlan(stage2High, now);
    const e2h = computeCampaignBroadeningPlanEdge(stage2High, now);
    expect(w2h.broadeningStage).toBe(2);
    expect(w2h.effectiveUserCap).toBe(2);
    expect(e2h.effectiveUserCap).toBe(2);
  });

  it("2. Rejects blank viewer profiles at Stage 0 and enforces identical Stage 0/1/2 matrix (country locked) on Web & Edge", async () => {
    const { evalEdge } = await loadEdgeTargeting();

    const targetedAd: TargetableAd = {
      id: "ad-strict-matrix",
      user_email: "adv@example.com",
      country: "Nigeria",
      state: ["Lagos"],
      gender: ["Female"],
      age_range: ["25-34"],
      employment_status: ["Self-Employed"],
      interest: ["FinTech"],
      campaign_days: 5,
      created_at: new Date(now - 10 * dayMs).toISOString(),
      impressions: 1000,
      impression_count: 100, // <50% delivered & expired -> would be Stage 2 if caller didn't pass stage
      cost_per_impression: 25,
    };

    const fullMatch: ViewerTargetingProfile = {
      email: "viewer@example.com",
      country: "Nigeria",
      state: "Lagos",
      gender: "Female",
      dob: "1996-05-15",
      employment_status: "Self-Employed",
      interest: ["FinTech"],
    };

    // Exact match passes on Web & Edge with identical relevanceScore
    const webOk = evalWeb(targetedAd, fullMatch, { broadeningStage: 0 });
    const edgeOk = evalEdge(targetedAd, fullMatch, { broadeningStage: 0 });
    expect(webOk.matches).toBe(true);
    expect(edgeOk.eligible).toBe(true);
    expect(edgeOk.relevanceScore).toBe(webOk.relevanceScore);

    // Explicit broadeningStage: 0 must NOT be overridden by ad expiry on either Web or Edge
    const stage0BlankCases: Array<{
      label: string;
      viewer: ViewerTargetingProfile;
      reason: string;
      stage1Allows: boolean;
      stage2Allows: boolean;
    }> = [
      {
        label: "blank country",
        viewer: { ...fullMatch, country: "" },
        reason: "country_mismatch",
        stage1Allows: false,
        stage2Allows: false, // country LOCKED at Stage 2
      },
      {
        label: "wrong country (<50% delivered)",
        viewer: { ...fullMatch, country: "Ghana" },
        reason: "country_mismatch",
        stage1Allows: false,
        stage2Allows: false, // NO silent global spillover
      },
      {
        label: "blank state",
        viewer: { ...fullMatch, state: "", location: "" },
        reason: "state_mismatch",
        stage1Allows: true,
        stage2Allows: true,
      },
      {
        label: "blank gender",
        viewer: { ...fullMatch, gender: "" },
        reason: "gender_mismatch",
        stage1Allows: false, // gender stays strict at Stage 1
        stage2Allows: true, // relaxed only at Stage 2
      },
      {
        label: "wrong gender",
        viewer: { ...fullMatch, gender: "Male" },
        reason: "gender_mismatch",
        stage1Allows: false,
        stage2Allows: true,
      },
      {
        label: "blank dob/age",
        viewer: { ...fullMatch, dob: null, age: null },
        reason: "age_mismatch",
        stage1Allows: true,
        stage2Allows: true,
      },
      {
        label: "blank employment",
        viewer: { ...fullMatch, employment: null, employment_status: null },
        reason: "employment_mismatch",
        stage1Allows: true,
        stage2Allows: true,
      },
      {
        label: "zero persona tags",
        viewer: { ...fullMatch, interest: [], industry: [], behavior: [], lifestyle: [], personality: [] },
        reason: "psychographic_mismatch",
        stage1Allows: true,
        stage2Allows: true,
      },
    ];

    for (const tc of stage0BlankCases) {
      const w0 = evalWeb(targetedAd, tc.viewer, { broadeningStage: 0, allowRolloverPsychographics: true });
      const e0 = evalEdge(targetedAd, tc.viewer, { broadeningStage: 0, allowRolloverPsychographics: true });
      expect(w0.matches, `${tc.label} Web Stage 0`).toBe(false);
      expect(w0.reason, `${tc.label} Web Stage 0 reason`).toBe(tc.reason);
      expect(e0.eligible, `${tc.label} Edge Stage 0`).toBe(false);
      expect(e0.reason, `${tc.label} Edge Stage 0 reason`).toBe(tc.reason);

      const w1 = evalWeb(targetedAd, tc.viewer, { broadeningStage: 1, allowRolloverPsychographics: true });
      const e1 = evalEdge(targetedAd, tc.viewer, { broadeningStage: 1, allowRolloverPsychographics: true });
      expect(w1.matches, `${tc.label} Web Stage 1`).toBe(tc.stage1Allows);
      expect(e1.eligible, `${tc.label} Edge Stage 1`).toBe(tc.stage1Allows);

      const w2 = evalWeb(targetedAd, tc.viewer, { broadeningStage: 2, allowRolloverPsychographics: true });
      const e2 = evalEdge(targetedAd, tc.viewer, { broadeningStage: 2, allowRolloverPsychographics: true });
      expect(w2.matches, `${tc.label} Web Stage 2`).toBe(tc.stage2Allows);
      expect(e2.eligible, `${tc.label} Edge Stage 2`).toBe(tc.stage2Allows);
    }

    // Multi-location country lock & blank-state parity + score parity
    const multiLocAd: TargetableAd = {
      id: "ad-multiloc-parity",
      user_email: "adv@example.com",
      country: "Nigeria",
      province: "Ikeja, Lagos, Nigeria; Wuse, FCT, Nigeria",
      impressions: 1000,
      impression_count: 10,
    };
    const abujaViewer: ViewerTargetingProfile = {
      email: "v@example.com",
      country: "Nigeria",
      state: "Abuja",
    };
    const wml = evalWeb(multiLocAd, abujaViewer, { broadeningStage: 0 });
    const eml = evalEdge(multiLocAd, abujaViewer, { broadeningStage: 0 });
    expect(wml.matches).toBe(true);
    expect(eml.eligible).toBe(true);
    // 45 (country + state) + 20 (no psychographic restriction) = 65 on both Web & Edge
    expect(wml.relevanceScore).toBe(65);
    expect(eml.relevanceScore).toBe(65);

    const blankStateViewer: ViewerTargetingProfile = {
      email: "v@example.com",
      country: "Nigeria",
      state: "",
    };
    expect(evalWeb(multiLocAd, blankStateViewer, { broadeningStage: 0 }).reason).toBe("state_mismatch");
    expect(evalEdge(multiLocAd, blankStateViewer, { broadeningStage: 0 }).reason).toBe("state_mismatch");
    expect(evalWeb(multiLocAd, blankStateViewer, { broadeningStage: 1 }).matches).toBe(true);
    expect(evalEdge(multiLocAd, blankStateViewer, { broadeningStage: 1 }).eligible).toBe(true);

    const ghanaViewer: ViewerTargetingProfile = {
      email: "v@example.com",
      country: "Ghana",
      state: "Greater Accra",
    };
    expect(evalWeb(multiLocAd, ghanaViewer, { broadeningStage: 2 }).reason).toBe("country_mismatch");
    expect(evalEdge(multiLocAd, ghanaViewer, { broadeningStage: 2 }).reason).toBe("country_mismatch");

    // Mixed wildcard array ["Nigeria", "All"] treated as unrestricted on both Web & Edge
    const wildcardAd: TargetableAd = {
      id: "ad-mixed-wildcard",
      user_email: "adv@example.com",
      country: ["Nigeria", "All"],
      impressions: 1000,
      impression_count: 0,
    };
    expect(evalWeb(wildcardAd, ghanaViewer, { broadeningStage: 0 }).matches).toBe(true);
    expect(evalEdge(wildcardAd, ghanaViewer, { broadeningStage: 0 }).eligible).toBe(true);
  });

  it("3. Forward SQL migration 20261228120000 aligns Stage 1 cap expansion = 0 while preserving 20261228100000 fixes", () => {
    const rawSql = readRepoFile("supabase/migrations/20261228120000_stage1_zero_cap_expansion.sql");
    const stripped = rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

    expect(stripped).toContain("CREATE OR REPLACE FUNCTION public.get_campaign_rollover_state");
    expect(stripped).toContain("LEAST(365, COALESCE(p_campaign_days, 1))");
    expect(stripped).toContain("v_base_cap := GREATEST(1, LEAST(5000000, COALESCE(p_user_frequency_cap, 1)));");
    expect(stripped).toMatch(/SET\s+search_path\s*=\s*public,\s*pg_temp/i);
    expect(stripped).not.toContain("0.65");
    expect(stripped).toContain("ELSIF NOT v_is_future AND v_dur_ratio >= 0.8 AND v_imp_ratio < 0.8 THEN");
    expect(stripped).toMatch(/v_stage := 1;\s*v_rollover := FALSE;\s*v_cap_expansion := 0;/);
    expect(stripped).toContain("IF v_imp_ratio < 0.50 THEN");
    expect(stripped).toContain("v_cap_expansion := 2;");
    expect(stripped).toContain("ELSIF v_imp_ratio < 0.85 THEN");
    expect(stripped).toContain("v_cap_expansion := 1;");
    expect(stripped).not.toMatch(/\bILIKE\b/i);
    expect(stripped).not.toMatch(/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/im);
    expect(stripped).toContain("NOTIFY pgrst, 'reload schema';");
  });

  it("4. AdvertiserGuidelines Section 8 documents Stages 0-2, relaxation order, country lock, spacing & blank-profile rules", () => {
    const src = readRepoFile("components/AdvertiserGuidelines/page.tsx");
    const norm = src.replace(/\s+/g, " ");

    expect(norm).toContain('translate="no" lang="en" dir="ltr"');
    expect(norm).toContain("notranslate");
    expect(norm).toContain("December 21, 2026");
    expect(norm).toContain("Stage 0");
    expect(norm).toContain("Stage 1");
    expect(norm).toContain("Stage 2 / Rollover");
    expect(norm).toContain("blank-profile rule");
    expect(norm).toContain("zero cap expansion");
    expect(norm).toContain("no silent global spillover");
    expect(norm).toContain("24h / dailyUserCap");
    expect(norm).toContain("less than 85%");
    expect(norm).toContain("less than 50%");
    expect(norm).toContain("72 Hour Exit Window");
    expect(norm).toContain("Campaign Performance Reports");
  });

  it("5. Schedule date utilities & admin UI wiring handle empty, valid, local pass-through, and inverted ranges", () => {
    expect(isoToDatetimeLocal(null)).toBe("");
    expect(isoToDatetimeLocal("")).toBe("");
    expect(isoToDatetimeLocal("not-a-date")).toBe("");
    expect(isoToDatetimeLocal("2027-01-15T14:30")).toBe("2027-01-15T14:30");

    const iso = "2027-01-15T14:30:00.000Z";
    const localFormatted = isoToDatetimeLocal(iso);
    expect(localFormatted).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(new Date(localFormatted).toISOString()).toBe(iso);

    expect(validateScheduleRange("", "")).toEqual({ ok: true, startIso: null, endIso: null });
    expect(validateScheduleRange("bad", "")).toMatchObject({ ok: false });
    expect(validateScheduleRange("2027-02-10T10:00", "2027-02-05T10:00")).toMatchObject({ ok: false });
    expect(validateScheduleRange("2027-02-10T10:00", "2027-02-10T10:00")).toMatchObject({ ok: false });

    const valid = validateScheduleRange("2027-02-01T09:00", "2027-02-05T18:00");
    expect(valid.ok).toBe(true);

    const directFormSrc = readRepoFile("components/AdminDashboardClient/directPost/DirectAdForm.tsx");
    const editModalSrc = readRepoFile("components/AdminDashboardClient/modals/EditAdCampaignModal.tsx");
    const actionsSrc = readRepoFile("components/AdminDashboardClient/actions/useAdminAdCampaignActions.ts");

    expect(directFormSrc).toContain('type="datetime-local"');
    expect(directFormSrc).toContain("adForm.scheduledStartAt");
    expect(directFormSrc).toContain("adForm.scheduledEndAt");
    expect(editModalSrc).toContain('type="datetime-local"');
    expect(editModalSrc).toContain("scheduled_start_at");
    expect(editModalSrc).toContain("scheduled_end_at");
    expect(actionsSrc).toContain("scheduled_start_at: directSchedCheck.startIso");
    expect(actionsSrc).toContain("scheduled_end_at: directSchedCheck.endIso");
    expect(actionsSrc).toContain("validateScheduleRange(");
  });

  it("6. SSR getUserProfileForDashboard falls back to Postgres ad_impressions when Redis freq keys are cold or failing, skips DB when hydrated, and strips dob/employment from RSC payload", async () => {
    const setupSsrMocks = (opts: {
      seenHydrated: string | null;
      throwOnHgetAll?: boolean;
      dbRows: Array<{ ad_id: string; view_count: number; today_view_count: number; last_viewed_at: string }>;
      adRow?: Record<string, unknown>;
    }) => {
      const adImpressionsSpy = vi.fn();
      const adObj = opts.adRow ?? {
        id: "ad-ssr-seen",
        ad_content: "Already seen ad",
        ad_type: "business",
        user_email: "adv@paayh.com",
        country: "Nigeria",
        state: "Lagos",
        gender: "female",
        age_range: ["25-34"],
        employment_status: ["Self-Employed"],
        interest: ["FinTech"],
        impressions: 1000,
        impression_count: 10,
        cost_per_impression: 25,
        user_frequency_cap: 1,
      };

      vi.doMock("@/lib/utils/parsers", () => ({
        safeParseArray: vi.fn((val: unknown) => (Array.isArray(val) ? val : val ? [String(val)] : [])),
      }));
      vi.doMock("@/lib/utils/avatar", () => ({ isDefaultProviderAvatar: () => false }));
      vi.doMock("@/components/DashboardClient/page", () => ({}));
      vi.doMock("@/types/ads", () => ({}));
      vi.doMock("@/components/MyNews/types", () => ({}));
      vi.doMock("@/lib/authHelper", () => ({
        isAdminEmail: () => false,
        isEmailDeactivated: async () => false,
        isEmailPermanentlyBanned: async () => false,
      }));
      vi.doMock("@/lib/adminHelper", () => ({
        isAdminEmail: () => false,
        getSpecialRoleProfile: () => ({ isCareer: false, isAffiliate: false, affiliateRole: null }),
        isExemptFromBarriersAndInactivity: () => false,
      }));
      vi.doMock("@/lib/utils/activityTracker", () => ({
        touchUserActivity: vi.fn(async () => ({ touched: true, isDeMonetized: false })),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn(async () => ({
          id: "usr-1",
          email: "viewer@paayh.com",
          country: "Nigeria",
          state: "Lagos",
          gender: "Female",
          dob: "1996-05-15",
          employment_status: "Self-Employed",
          interest: ["FinTech"],
          monetized: true,
          monetization_clicks: 10,
          last_active_at: new Date().toISOString(),
          has_updated_profile: true,
        })),
        setCachedProfile: vi.fn(async () => {}),
        invalidateCachedProfile: vi.fn(async () => {}),
        getCachedHighlights: vi.fn(async () => []),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          mget: vi.fn(async (keys: string[]) => {
            if (keys[0]?.startsWith("user:profile:")) {
              return [null, null, JSON.stringify(["ad-ssr-seen"]), JSON.stringify({}), null, "0"];
            }
            if (keys[0]?.startsWith("ad:detail:")) {
              return [JSON.stringify(adObj)];
            }
            return [];
          }),
          smembers: vi.fn(async () => []),
          hgetall: vi.fn(async () => {
            if (opts.throwOnHgetAll) throw new Error("ERR max requests limit exceeded");
            return {};
          }),
          get: vi.fn(async () => opts.seenHydrated),
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "ad_impressions") {
              adImpressionsSpy(table);
              const chain: any = {
                select: vi.fn(() => chain),
                eq: vi.fn(() => chain),
                in: vi.fn(() => chain),
                limit: vi.fn(async () => ({ data: opts.dbRows, error: null })),
              };
              return chain;
            }
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              in: vi.fn(async () => ({ data: [] })),
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            };
          }),
        },
      }));
      vi.doMock("@/lib/security/piiCrypto", () => ({
        decryptProfilePII: (u: Record<string, unknown>) => u,
        encryptSensitiveField: (v: unknown) => v,
        maskPhoneNumber: (v: string) => v,
      }));
      vi.doMock("@/lib/highlights/highlightLifecycle", () => ({
        isHighlightCurrentlyActive: () => false,
        sortHighlightsByBidAndRecency: () => 0,
      }));
      vi.doMock("@/lib/feed/pollVoteCache", () => ({
        hydrateFeedPollAndStyleMetadata: async (_db: unknown, ads: unknown[]) => ads,
      }));
      vi.doMock("@/lib/feed/publisherProfiles", () => ({
        sanitizePublicFeedItems: (items: unknown[], profiles: Record<string, unknown>) => ({ items, profiles }),
      }));
      vi.doMock("@/lib/targetingEngine", () => import("../targetingEngine"));

      return { adImpressionsSpy };
    };

    // Case A: Cold Redis (seen:hydrated absent, empty freq hashes) -> DB fallback suppresses viewed ad
    const spyA = setupSsrMocks({
      seenHydrated: null,
      dbRows: [{ ad_id: "ad-ssr-seen", view_count: 1, today_view_count: 1, last_viewed_at: new Date().toISOString() }],
    });
    const modA = await import("../getUserProfileForDashboard");
    const resA = await modA.getUserProfileForDashboard({ user: { email: "viewer@paayh.com" } });
    expect(spyA.adImpressionsSpy).toHaveBeenCalledTimes(1);
    expect(resA.initialAds).toEqual([]);
    // Targeting-only fields must NOT leak into RSC user payload
    const rscUser = (resA.user ?? {}) as unknown as Record<string, unknown>;
    expect("dob" in rscUser).toBe(false);
    expect("employment_status" in rscUser).toBe(false);

    // Case B: Quota-exhausted Redis (hgetall throws even with seen:hydrated="1") -> DB fallback catches viewed ad
    vi.resetModules();
    const spyB = setupSsrMocks({
      seenHydrated: "1",
      throwOnHgetAll: true,
      dbRows: [{ ad_id: "ad-ssr-seen", view_count: 1, today_view_count: 0, last_viewed_at: new Date(Date.now() - 86_400_000).toISOString() }],
    });
    const modB = await import("../getUserProfileForDashboard");
    const resB = await modB.getUserProfileForDashboard({ user: { email: "viewer@paayh.com" } });
    expect(spyB.adImpressionsSpy).toHaveBeenCalledTimes(1);
    expect(resB.initialAds).toEqual([]);

    // Case C: Warm hydrated Redis (seen:hydrated="1", no Redis errors) -> skips DB query & returns strictly targeted ad
    vi.resetModules();
    const spyC = setupSsrMocks({
      seenHydrated: "1",
      dbRows: [],
    });
    const modC = await import("../getUserProfileForDashboard");
    const resC = await modC.getUserProfileForDashboard({ user: { email: "viewer@paayh.com" } });
    expect(spyC.adImpressionsSpy).not.toHaveBeenCalled();
    expect(resC.initialAds).toHaveLength(1);
    expect(resC.initialAds?.[0].id).toBe("ad-ssr-seen");

    // Case D: Silent null return from hgetall (no thrown error) -> falls back to Postgres and suppresses viewed ad
    vi.resetModules();
    const spyD = setupSsrMocks({
      seenHydrated: "1",
      dbRows: [{ ad_id: "ad-ssr-seen", view_count: 1, today_view_count: 1, last_viewed_at: new Date().toISOString() }],
    });
    vi.doMock("@/lib/redis", () => ({
      default: {
        mget: vi.fn(async (keys: string[]) => {
          if (keys[0]?.startsWith("user:profile:")) {
            return [null, null, JSON.stringify(["ad-ssr-seen"]), JSON.stringify({}), null, "0"];
          }
          if (keys[0]?.startsWith("ad:detail:")) {
            return [
              JSON.stringify({
                id: "ad-ssr-seen",
                ad_content: "Already seen ad",
                ad_type: "business",
                user_email: "adv@paayh.com",
                country: "Nigeria",
                state: "Lagos",
                gender: "female",
                age_range: ["25-34"],
                employment_status: ["Self-Employed"],
                interest: ["FinTech"],
                impressions: 1000,
                impression_count: 10,
                cost_per_impression: 25,
                user_frequency_cap: 1,
              }),
            ];
          }
          return [];
        }),
        smembers: vi.fn(async () => []),
        hgetall: vi.fn(async () => null),
        get: vi.fn(async () => "1"),
      },
      isRedisReady: () => true,
    }));
    const modD = await import("../getUserProfileForDashboard");
    const resD = await modD.getUserProfileForDashboard({ user: { email: "viewer@paayh.com" } });
    expect(spyD.adImpressionsSpy).toHaveBeenCalledTimes(1);
    expect(resD.initialAds).toEqual([]);

    // Case E: Both Redis and Postgres ad_impressions fail -> fail closed (initialAds undefined, defer to /api/feed)
    vi.resetModules();
    setupSsrMocks({
      seenHydrated: null,
      throwOnHgetAll: true,
      dbRows: [],
    });
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          if (table === "ad_impressions") {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              limit: vi.fn(async () => ({ data: null, error: new Error("db down") })),
            };
            return chain;
          }
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            in: vi.fn(async () => ({ data: [] })),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
          };
        }),
      },
    }));
    const modE = await import("../getUserProfileForDashboard");
    const resE = await modE.getUserProfileForDashboard({ user: { email: "viewer@paayh.com" } });
    expect(resE.initialAds).toBeUndefined();

    // Case F: Numeric timestamp comparison beats lexicographical comparison across space-separated PG timestamp vs ISO "T"
    vi.resetModules();
    const olderIso = new Date(Date.now() - 48 * 3600_000).toISOString();
    const recentPgSpace = new Date(Date.now() - 30 * 60_000)
      .toISOString()
      .replace("T", " ")
      .replace(/\.\d{3}Z$/, "+00");
    setupSsrMocks({
      seenHydrated: null,
      dbRows: [{ ad_id: "ad-ssr-seen", view_count: 1, today_view_count: 0, last_viewed_at: recentPgSpace }],
      adRow: {
        id: "ad-ssr-seen",
        ad_content: "Spacing test ad",
        ad_type: "business",
        user_email: "adv@paayh.com",
        country: "Nigeria",
        state: "Lagos",
        gender: "female",
        age_range: ["25-34"],
        employment_status: ["Self-Employed"],
        interest: ["FinTech"],
        impressions: 1000,
        impression_count: 10,
        cost_per_impression: 25,
        user_frequency_cap: 4,
        campaign_days: 2, // dailyUserCap = 2 -> minSpacingMs = 12h
      },
    });
    vi.doMock("@/lib/redis", () => ({
      default: {
        mget: vi.fn(async (keys: string[]) => {
          if (keys[0]?.startsWith("user:profile:")) {
            return [null, null, JSON.stringify(["ad-ssr-seen"]), JSON.stringify({}), null, "0"];
          }
          if (keys[0]?.startsWith("ad:detail:")) {
            return [
              JSON.stringify({
                id: "ad-ssr-seen",
                ad_content: "Spacing test ad",
                ad_type: "business",
                user_email: "adv@paayh.com",
                country: "Nigeria",
                state: "Lagos",
                gender: "female",
                age_range: ["25-34"],
                employment_status: ["Self-Employed"],
                interest: ["FinTech"],
                impressions: 1000,
                impression_count: 10,
                cost_per_impression: 25,
                user_frequency_cap: 4,
                campaign_days: 2,
              }),
            ];
          }
          return [];
        }),
        smembers: vi.fn(async () => []),
        hgetall: vi.fn(async (key: string) =>
          key.startsWith("user:last_viewed:") ? { "ad-ssr-seen": olderIso } : {}
        ),
        get: vi.fn(async () => null),
      },
      isRedisReady: () => true,
    }));
    const modF = await import("../getUserProfileForDashboard");
    const resF = await modF.getUserProfileForDashboard({ user: { email: "viewer@paayh.com" } });
    // Even though "T" > " " lexicographically, recentPgSpace is 30m ago (<12h spacing) so ad MUST be suppressed
    expect(resF.initialAds).toEqual([]);
  });

  it("7. Regression checks: Niger-vs-Nigeria multi-location leak, blank hashed state, ad.location parity, nested arrays, ['0','0'] age, stale Edge rollover flags & schedule date validation", async () => {
    const {
      evalEdge,
      computeCampaignBroadeningPlanEdge,
      matchesViewerLocationHashedEdge,
    } = await loadEdgeTargeting();

    // 7a. Niger State viewer must NOT bypass "Lagos, Nigeria; Kano, Nigeria" at Stage 0
    const ngMultiLocAd: TargetableAd = {
      id: "ad-ng-multiloc",
      user_email: "adv@example.com",
      country: "Nigeria",
      province: "Lagos, Nigeria; Kano, Nigeria",
      impressions: 1000,
      impression_count: 10,
    };
    const nigerStateViewer: ViewerTargetingProfile = {
      email: "v@example.com",
      country: "Nigeria",
      state: "Niger State",
    };
    expect(evalWeb(ngMultiLocAd, nigerStateViewer, { broadeningStage: 0 }).reason).toBe("state_mismatch");
    expect(evalEdge(ngMultiLocAd, nigerStateViewer, { broadeningStage: 0 }).reason).toBe("state_mismatch");

    // 7b. Edge matchesViewerLocationHashedEdge must reject blank state/location when targetStates is non-empty
    const blankHashed = await matchesViewerLocationHashedEdge({
      viewer: { country: "Nigeria", state: "", location: "" },
      targetCountries: ["Nigeria"],
      targetStates: ["Lagos"],
    });
    expect(blankHashed).toEqual({ countryMatched: true, stateMatched: false });

    // 7c. ad.location parity between Web & Edge
    const adWithLocationOnly: TargetableAd = {
      id: "ad-loc-only",
      user_email: "adv@example.com",
      country: "Nigeria",
      location: "Ikeja",
      impressions: 1000,
      impression_count: 10,
    };
    const riversViewer: ViewerTargetingProfile = {
      email: "v@example.com",
      country: "Nigeria",
      state: "Rivers",
      location: "Port Harcourt",
    };
    expect(evalWeb(adWithLocationOnly, riversViewer, { broadeningStage: 0 }).reason).toBe("state_mismatch");
    expect(evalEdge(adWithLocationOnly, riversViewer, { broadeningStage: 0 }).reason).toBe("state_mismatch");

    // 7d. Nested array flattening parity on Web & Edge
    const nestedPsychAd: TargetableAd = {
      id: "ad-nested-psych",
      user_email: "adv@example.com",
      country: "Nigeria",
      interest: [["FinTech", "Tech"]] as unknown as string[],
      impressions: 1000,
      impression_count: 10,
    };
    const fintechViewer: ViewerTargetingProfile = {
      email: "v@example.com",
      country: "Nigeria",
      interest: ["FinTech"],
    };
    expect(evalWeb(nestedPsychAd, fintechViewer, { broadeningStage: 0 }).matches).toBe(true);
    expect(evalEdge(nestedPsychAd, fintechViewer, { broadeningStage: 0 }).eligible).toBe(true);

    // 7e. Stringified numeric zero tuple ["0", "0"] treated as unrestricted on both Web & Edge
    const zeroAgeAd: TargetableAd = {
      id: "ad-zero-age",
      user_email: "adv@example.com",
      country: "Nigeria",
      age_range: ["0", "0"],
      impressions: 1000,
      impression_count: 10,
    };
    const blankDobViewer: ViewerTargetingProfile = {
      email: "v@example.com",
      country: "Nigeria",
      dob: null,
    };
    expect(evalWeb(zeroAgeAd, blankDobViewer, { broadeningStage: 0 }).matches).toBe(true);
    expect(evalEdge(zeroAgeAd, blankDobViewer, { broadeningStage: 0 }).eligible).toBe(true);

    // 7f. Stale DB broadening_stage / is_rollover must NOT override extended schedule or paused status on Edge
    const extendedAd = {
      id: "ad-extended-schedule",
      created_at: new Date(now - 2 * dayMs).toISOString(),
      approved_at: new Date(now - 2 * dayMs).toISOString(),
      scheduled_end_at: new Date(now + 8 * dayMs).toISOString(),
      campaign_days: 10,
      impressions: 1000,
      impression_count: 100,
      cost_per_impression: 25,
      user_frequency_cap: 2,
      is_rollover: true,
      broadening_stage: 2,
    };
    const webExt = computeCampaignBroadeningPlan(extendedAd, now);
    const edgeExt = computeCampaignBroadeningPlanEdge(extendedAd, now);
    expect(webExt.broadeningStage).toBe(0);
    expect(edgeExt.broadeningStage).toBe(0);
    expect(edgeExt.effectiveUserCap).toBe(2);
    expect(edgeExt.isRolloverMode).toBe(false);

    const pausedAd = { ...extendedAd, is_paused: true, scheduled_end_at: new Date(now - dayMs).toISOString() };
    expect(computeCampaignBroadeningPlanEdge(pausedAd, now).broadeningStage).toBe(0);

    // 7g. scheduleDateUtils handles PG space-separated timestamps and rejects impossible calendar dates
    expect(isoToDatetimeLocal("2027-01-15 14:30:00+00")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(isoToDatetimeLocal("2027-02-31T10:00")).toBe("");
    expect(validateScheduleRange("2027-02-31T10:00", "")).toMatchObject({ ok: false });
  });
});
