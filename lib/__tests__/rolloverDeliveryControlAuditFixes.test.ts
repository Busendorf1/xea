import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi, afterEach } from "vitest";
import { verifyModerationWindowAndBuildActiveAd } from "@/lib/payment/processPaymentAdActions";
import {
  mergeActiveAdEditCounters,
  ACTIVE_AD_PRESERVED_SELECT_COLS,
} from "@/lib/ads/activeEditMerge";
import {
  hasSufficientNewSignupSupply,
  validateDeliveryControlInput,
} from "@/lib/ads/deliveryControl";
import { buildCompletedAdSnapshot } from "@/lib/ads/completedAdSnapshot";
import { getCampaignDaysInfo } from "@/components/MyAds/adUtils";
import {
  COMMERCE_BETA_DICTIONARIES,
  COMMERCE_ENGLISH_DICTIONARY,
} from "@/lib/i18n/commerceDictionaries";

function loadEdgeSharedModule(
  relPath: string,
  mocks: Record<string, Record<string, unknown>> = {}
): Record<string, any> {
  const absPath = path.join(process.cwd(), relPath);
  const raw = fs.readFileSync(absPath, "utf8");
  const transpiled = ts.transpileModule(raw, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: absPath,
  }).outputText;
  const mod = { exports: {} as Record<string, any> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(
    (id: string) => {
      if (id in mocks) return mocks[id];
      if (id === "../_shared/replayGuardDb.ts") {
        return {
          dbCheckReplayGuardKeys: async () => ({ ok: false }),
          dbAcquireReplayGuard: async () => ({ ok: false, unavailable: true }),
          dbReleaseReplayGuard: async () => true,
          dbSetReplayGuardKey: async () => false,
          dbAcquireNamedLock: async () => ({ ok: false, unavailable: true }),
          dbReleaseNamedLock: async () => false,
        };
      }
      throw new Error(`Unexpected Edge import in ${relPath}: ${id}`);
    },
    mod,
    mod.exports,
    { env: { get: () => undefined } }
  );
  return mod.exports;
}

const edgeDeliveryControl = loadEdgeSharedModule("supabase/functions/_shared/deliveryControl.ts");
const edgeCategoryPool = loadEdgeSharedModule("supabase/functions/_shared/categoryPool.ts", {
  "./rateLimit.ts": { upstashPipeline: async () => null },
});
const edgeTargetingRank = loadEdgeSharedModule("supabase/functions/_shared/targetingRank.ts", {
  "./deliveryControl.ts": edgeDeliveryControl,
  "./categoryPool.ts": edgeCategoryPool,
});
const edgeCompletedAdSnapshot = loadEdgeSharedModule(
  "supabase/functions/_shared/completedAdSnapshot.ts"
);
const { computeCampaignBroadeningPlanEdge } = edgeTargetingRank;
const { hasSufficientNewSignupSupplyEdge } = edgeDeliveryControl;
const { buildCompletedAdSnapshot: buildCompletedAdSnapshotEdge } = edgeCompletedAdSnapshot;

const DAY_MS = 86_400_000;
const now = Date.UTC(2026, 11, 29, 12, 0, 0);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Rollover, Delivery Control, Boost, & Admin Scale Audit Fixes", () => {
  it("1. continue_campaign resets approved_at, schedule, extension_days_used, broadening toggles, and rollover_balance", () => {
    const staleDate = new Date(now - 20 * DAY_MS).toISOString();
    const beforeContinueMs = Date.now();
    const built = verifyModerationWindowAndBuildActiveAd(
      {
        id: "ad-cont",
        ad_content: "Relunched ad",
        approved_at: staleDate,
        scheduled_start_at: staleDate,
        scheduled_end_at: new Date(now - 10 * DAY_MS).toISOString(),
        campaign_days: 35,
        extension_days_used: 5,
        allow_new_signups: true,
        allow_smart_broadening: false,
        broadening_control_updated_at: staleDate,
        rollover_balance: 250,
        daily_impression_count: 99,
        last_reset_date: "2026-12-01",
        is_rollover: true,
        broadening_stage: 2,
        rollover_started_at: staleDate,
        rollover_notified_at: staleDate,
      },
      true,
      4,
      2
    );

    expect(built.campaign_days).toBe(30); // stripped old 5 extended days back to base 30
    expect(built.scheduled_start_at).toBeNull();
    expect(built.scheduled_end_at).toBeNull();
    expect(built.extension_days_used).toBe(0);
    expect(built.allow_new_signups).toBe(false);
    expect(built.allow_smart_broadening).toBe(true);
    expect(built.broadening_control_updated_at).toBeNull();
    expect(built.rollover_balance).toBe(0);
    expect(built.daily_impression_count).toBe(0);
    expect(built.last_reset_date).toBeNull();
    expect(built.is_rollover).toBe(false);
    expect(built.broadening_stage).toBe(0);
    expect(built.rollover_started_at).toBeNull();
    expect(built.rollover_notified_at).toBeNull();
    expect(new Date(built.approved_at).getTime()).toBeGreaterThanOrEqual(beforeContinueMs);
    expect(new Date(built.approved_at).getTime()).toBeGreaterThan(new Date(staleDate).getTime());
    expect(built.bookmark_count).toBe(4);
  });

  it("2. activeEditMerge preserves delivery-control fields, scheduled_end_at, and extended campaign_days", () => {
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("scheduled_end_at");
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("extension_days_used");
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("allow_new_signups");
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("allow_smart_broadening");
    expect(ACTIVE_AD_PRESERVED_SELECT_COLS).toContain("broadening_control_updated_at");

    const futureEnd = new Date(now + 12 * DAY_MS).toISOString();
    const ctrlAt = new Date(now - 3600_000).toISOString();
    const merged = mergeActiveAdEditCounters(
      {
        id: "draft-1",
        campaign_days: 90,
        extension_days_used: 0,
        allow_new_signups: false,
        allow_smart_broadening: true,
        broadening_control_updated_at: null,
        scheduled_end_at: null,
      },
      {
        id: "active-1",
        campaign_days: 102,
        extension_days_used: 12,
        allow_new_signups: true,
        allow_smart_broadening: false,
        broadening_control_updated_at: ctrlAt,
        scheduled_end_at: futureEnd,
      },
      { targetId: "active-1" }
    );

    expect(merged.campaign_days).toBe(102);
    expect(merged.extension_days_used).toBe(12);
    expect(merged.allow_new_signups).toBe(true);
    expect(merged.allow_smart_broadening).toBe(false);
    expect(merged.broadening_control_updated_at).toBe(ctrlAt);
    expect(merged.scheduled_end_at).toBe(futureEnd);
  });

  it("3. validateDeliveryControlInput rejects null/null no-op, flags inRolloverExtensionRequired, and sets exitedRollover", () => {
    const rolloverAd = {
      id: "ad-r",
      impressions: 1000,
      impression_count: 200,
      cost_per_impression: 25,
      campaign_days: 5,
      approved_at: new Date(now - 7 * DAY_MS).toISOString(),
      created_at: new Date(now - 7 * DAY_MS).toISOString(),
      is_rollover: true,
      broadening_stage: 2,
      extension_days_used: 0,
      allow_new_signups: false,
      allow_smart_broadening: true,
    };

    const noopNull = validateDeliveryControlInput(
      { extendDays: 0, allowNewSignups: null, allowSmartBroadening: null, applyAll: false },
      rolloverAd,
      now
    );
    expect(noopNull.ok).toBe(false);
    if (!noopNull.ok) expect(noopNull.code).toBe("NO_CHANGES");

    const toggleOnlyInRollover = validateDeliveryControlInput(
      { extendDays: 0, allowNewSignups: true, allowSmartBroadening: false, applyAll: false },
      rolloverAd,
      now
    );
    expect(toggleOnlyInRollover.ok).toBe(true);
    if (toggleOnlyInRollover.ok) {
      expect(toggleOnlyInRollover.nextIsRollover).toBe(true);
      expect(toggleOnlyInRollover.exitedRollover).toBe(false);
      expect(toggleOnlyInRollover.inRolloverExtensionRequired).toBe(true);
    }

    const extendToExit = validateDeliveryControlInput(
      { extendDays: 3, applyAll: false },
      rolloverAd,
      now
    );
    expect(extendToExit.ok).toBe(true);
    if (extendToExit.ok) {
      expect(extendToExit.nextIsRollover).toBe(false);
      expect(extendToExit.exitedRollover).toBe(true);
      expect(extendToExit.inRolloverExtensionRequired).toBe(false);
    }
  });

  it("4. hasSufficientNewSignupSupply scales minimumUsefulPool past 10 up to 500 cache cap (Web & Edge parity)", () => {
    // 100,000 remaining impressions with cap 1 should NOT stall in Stage 1 on just 12 new sign-ups
    expect(
      hasSufficientNewSignupSupply({ availableNewSignups: 12, remainingImpressions: 100_000, effectiveUserCap: 1 })
    ).toBe(false);
    expect(
      hasSufficientNewSignupSupplyEdge({ availableNewSignups: 12, remainingImpressions: 100_000, effectiveUserCap: 1 })
    ).toBe(false);

    // Saturated pool (500) satisfies large campaigns
    expect(
      hasSufficientNewSignupSupply({ availableNewSignups: 500, remainingImpressions: 100_000, effectiveUserCap: 1 })
    ).toBe(true);
    expect(
      hasSufficientNewSignupSupplyEdge({ availableNewSignups: 500, remainingImpressions: 100_000, effectiveUserCap: 1 })
    ).toBe(true);

    // Small campaign still scales proportionally (200 remaining / 2 cap = 100 users needed -> 25 min pool)
    expect(
      hasSufficientNewSignupSupply({ availableNewSignups: 24, remainingImpressions: 200, effectiveUserCap: 2 })
    ).toBe(false);
    expect(
      hasSufficientNewSignupSupply({ availableNewSignups: 25, remainingImpressions: 200, effectiveUserCap: 2 })
    ).toBe(true);
  });

  it("5. completedAdSnapshot (Web & Edge) preserves all 4 delivery-control fields when present", () => {
    const ctrlAt = new Date(now - 3600_000).toISOString();
    const row = {
      id: "ad-c",
      impressions: 1000,
      impression_count: 1000,
      extension_days_used: 7,
      allow_new_signups: true,
      allow_smart_broadening: false,
      broadening_control_updated_at: ctrlAt,
    };
    const webSnap = buildCompletedAdSnapshot(row, { completedAt: ctrlAt });
    const edgeSnap = buildCompletedAdSnapshotEdge(row, { completedAt: ctrlAt });
    for (const snap of [webSnap, edgeSnap]) {
      expect(snap.extension_days_used).toBe(7);
      expect(snap.allow_new_signups).toBe(true);
      expect(snap.allow_smart_broadening).toBe(false);
      expect(snap.broadening_control_updated_at).toBe(ctrlAt);
    }
  });

  it("6. Edge computeCampaignBroadeningPlanEdge returns finite durationMs (no NaN in feedAds)", () => {
    const plan = computeCampaignBroadeningPlanEdge(
      {
        id: "ad-edge",
        impressions: 1000,
        impression_count: 50,
        cost_per_impression: 25,
        campaign_days: 7,
        approved_at: new Date(now - DAY_MS).toISOString(),
        user_frequency_cap: 1,
      } as any,
      now
    );
    expect(Number.isFinite(plan.durationMs)).toBe(true);
    expect(plan.durationMs).toBe(7 * DAY_MS);
  });

  it("7. getCampaignDaysInfo resolves Paused + Rollover contradiction cleanly", () => {
    const pausedOverdue = getCampaignDaysInfo(
      {
        id: "ad-paused-overdue",
        ad_content: "Paused overdue",
        created_at: new Date(now - 10 * DAY_MS).toISOString(),
        approved_at: new Date(now - 10 * DAY_MS).toISOString(),
        campaign_days: 5,
        is_paused: true,
        is_rollover: true,
        rollover_started_at: new Date(now - 3 * DAY_MS).toISOString(),
        cost_per_impression: 25,
        impressions: 1000,
        impression_count: 200,
        completed_at: null,
      },
      now
    );
    expect(pausedOverdue.isRollover).toBe(false);
    expect(pausedOverdue.isOverduePaused).toBe(true);
    expect(pausedOverdue.overdueDays).toBeGreaterThanOrEqual(3);
  });

  it("8. Web i18n dictionaries define myads.extendBroaden across all beta languages", () => {
    expect(COMMERCE_ENGLISH_DICTIONARY["myads.extendBroaden"]).toBe("Extend / Broaden");
    for (const [lang, dict] of Object.entries(COMMERCE_BETA_DICTIONARIES)) {
      expect(dict?.["myads.extendBroaden"], `missing myads.extendBroaden in ${lang}`).toBeTruthy();
    }
  });

  it("9. Forward SQL migrations 20261229070000 & 20261229070100 contain every required invariant without dead branch", () => {
    const m07 = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229070000_rollover_delivery_control_boost_and_admin_scale.sql"),
      "utf8"
    );
    const m07Idx = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261229070100_rollover_delivery_control_concurrent_indexes.sql"),
      "utf8"
    );

    // 1. completed_ads columns
    expect(m07).toContain("to_regclass('public.completed_ads')");
    // 2. apply_ad_delivery_control clears rollover_notified_at on exit & returns flags
    expect(m07).toContain("rollover_notified_at = v_next_rollover_notified_at");
    expect(m07).toContain("'exited_rollover', v_exited_rollover");
    expect(m07).toContain("'in_rollover_extension_required', v_in_rollover_ext_required");
    // 3. count_eligible_new_signups_for_ad state guard & scan-before-limit
    expect(m07).toContain("NULLIF(btrim(u.state), '') IS NOT NULL");
    expect(m07).not.toContain("LIKE '%' || lower(btrim(NULLIF(u.state, ''))) || '%'");
    expect(m07).toContain("LIMIT v_scan_cap");
    expect(m07).toContain("LIMIT v_cap\n        )\n        SELECT COUNT(*)::INT INTO v_count FROM matched;");
    // 4. process_ad_rollover_batch restores daily cap rollover, 'success': TRUE, ad meta, stage1_transitioned
    expect(m07).toContain("v_today DATE := (now() AT TIME ZONE 'UTC')::DATE;");
    expect(m07).toContain("daily_due AS (");
    expect(m07).toContain("rollover_balance = CASE");
    expect(m07).toContain("'success', TRUE");
    expect(m07).toContain("'stage1_transitioned'");
    expect(m07).toContain("'ad_type', ad_type");
    // 5. apply_ad_boost_atomic preserves extension_days_used, updates scheduled_end_at & rollover exit
    expect(m07).toContain("v_max_total_days := 90 + v_ext_used;");
    expect(m07).toContain("WHEN v_add_days > 0 THEN LEAST(365, v_cur_days + v_add_days)");
    expect(m07).toContain("'exited_rollover', v_exited_rollover");
    // 6. claim_ad_earning_atomic dead branch eliminated and no duplicate declaration
    expect(m07).toContain("v_raw_broadening_stage := v_broadening_stage;");
    expect(m07).toContain("AND (v_raw_broadening_stage = 1 OR COALESCE(broadening_stage, 0) = 1)");
    expect(m07).not.toMatch(/AND v_broadening_stage = 1\r?\n\s+THEN 0::SMALLINT/);
    expect((m07.match(/v_raw_broadening_stage SMALLINT := 0;/g) || []).length).toBe(1);
    // 7. GRANT/REVOKE hygiene & single BEGIN/COMMIT
    expect(m07).not.toContain("FROM service_role;");
    expect((m07.match(/^BEGIN;/gm) || []).length).toBe(1);
    expect((m07.match(/^COMMIT;/gm) || []).length).toBe(1);
    // 8. Concurrent indexes outside transaction block (no duplicate rollover/daily-cap indexes)
    const m1114 = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261114000000_rollover_scale_and_correctness.sql"),
      "utf8"
    );
    expect(m07Idx).not.toMatch(/^BEGIN;/gm);
    expect(m1114).toContain("idx_addsactive_rollover_candidates_keyset");
    expect(m1114).toContain("idx_addsactive_daily_cap_reset_partial");
    expect(m07Idx).not.toContain("idx_addsactive_rollover_scan");
    expect(m07Idx).not.toContain("idx_addsactive_daily_cap_reset\n");
    expect(m07Idx).not.toMatch(/^\s*CREATE\s+INDEX[\s\S]{0,80}idx_addsactive_rollover_candidates_keyset/m);
    expect(m07Idx).not.toMatch(/^\s*CREATE\s+INDEX[\s\S]{0,80}idx_addsactive_daily_cap_reset_partial/m);
    expect(m07Idx).toContain("idx_addsactive_rollover_active");
    expect(m07Idx).toContain("idx_addsactive_stage1_active");
    expect(m07Idx).toContain("idx_addsactive_new_signups_only_created");
    expect(m07Idx).toContain("idx_addsactive_extended_active");
    expect(m07Idx).toContain("idx_addsactive_paused_active");
    // 9. completed_ads reactivation in apply_ad_boost_atomic resets daily counters & mirrors to public.adds
    expect(m07).toContain("ELSIF v_col.column_name = 'daily_impression_count' THEN");
    expect(m07).toContain("ELSIF v_col.column_name = 'last_reset_date' THEN");
    expect(m07).toContain("IF v_reactivated AND v_peer_table = 'adds' THEN");
  });

  it("10. Missed 90-day clamps, Kora webhook boost, active-edit extended duration, and overdue toggle warnings are fixed", () => {
    const overduePreCron = validateDeliveryControlInput(
      { extendDays: 0, allowNewSignups: true, applyAll: false },
      {
        id: "ad-overdue-pre-cron",
        impressions: 1000,
        impression_count: 100,
        cost_per_impression: 25,
        campaign_days: 5,
        approved_at: new Date(now - 8 * DAY_MS).toISOString(),
        created_at: new Date(now - 8 * DAY_MS).toISOString(),
        is_rollover: false,
        broadening_stage: 0,
        allow_new_signups: false,
        allow_smart_broadening: true,
      },
      now
    );
    expect(overduePreCron.ok).toBe(true);
    if (overduePreCron.ok) {
      expect(overduePreCron.inRolloverExtensionRequired).toBe(true);
    }

    const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    expect(read("lib/payment/processPayment.ts")).toContain("computeExtendedSchedule(ad, addDaysNum");
    expect(read("lib/payment/processPayment.ts")).not.toMatch(/updatePayload\.campaign_days\s*=\s*Math\.min\(\s*90/);
    expect(read("lib/payment/processPaymentAdActions.ts")).toContain("rollover:notified:");
    expect(read("lib/payment/processPaymentAdActions.ts")).toContain("admin:campaigns:version");
    expect(read("components/MyAds/CampaignBoosterModal.tsx")).toContain("const maxTotalCampaignDays = 90 + extensionDaysUsed;");
    expect(read("components/MyAds/CampaignBoosterModal.tsx")).not.toContain("Math.min(90, currentCampaignDays");
    expect(read("supabase/functions/_shared/paymentValidation.ts")).toContain("const maxTotalCampaignDays = 90 + extensionDaysUsed;");
    expect(read("supabase/functions/_shared/adCapacity.ts")).toContain("Math.min(365, Math.floor(Number(input.campaignDays)");
    expect(read("app/api/campaigns/boost/route.ts")).toContain("campaignDays: Math.min(365,");
    expect(read("app/api/campaigns/submit/route.ts")).toContain("const maxAllowedCampaignDays = preloadedActiveAd ? 90 + activeExtUsedForValidation : 90;");
    expect(read("supabase/functions/campaigns-action/manageAds.ts")).toContain("const maxAllowedDaysEdge = isActiveEdit ? MAX_AD_DURATION_DAYS + activeExtUsedEdge : MAX_AD_DURATION_DAYS;");
    expect(read("lib/admin/adminCampaignShared.ts")).toContain("affectsAdFeedPool");
    expect(read("components/AdminDashboardClient/AdminLayoutAndCampaignTabs.tsx")).toContain("Bulk delivery control actions");
  });

  it("11. completed_ads reactivation strips prior extension_days_used (clamped 1..90) in SQL and all 4 TS/Edge fallback paths", async () => {
    const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    const m07 = read("supabase/migrations/20261229070000_rollover_delivery_control_boost_and_admin_scale.sql");

    // SQL: computed from completed_ads BEFORE INSERT/DELETE, guards DURATION_LIMIT early, writes v_base_days
    const prevExtIdx = m07.indexOf("v_prev_ext_used := GREATEST(0, LEAST(30, COALESCE((v_row->>'extension_days_used')::int, 0)));");
    const insertIdx = m07.indexOf("INSERT INTO public.addsactive (%s) SELECT %s FROM public.completed_ads");
    const earlyGuardIdx = m07.indexOf("IF v_add_days > 0 AND (v_base_days + v_add_days) > 90 THEN");
    const rowCountIdx = m07.indexOf("GET DIAGNOSTICS v_inserted_rows = ROW_COUNT;");
    const reactivatedFlagIdx = m07.indexOf("v_reactivated := (v_inserted_rows > 0);");
    const curDaysGuardIdx = m07.indexOf("WHEN v_reactivated THEN v_base_days");
    const maxDaysGuardIdx = m07.indexOf("IF v_add_days > 0 AND (v_cur_days + v_add_days) > v_max_total_days THEN");
    const deferredDeleteIdx = m07.indexOf("IF v_matched_completed THEN\n        DELETE FROM public.completed_ads WHERE id = p_ad_id;");
    expect(prevExtIdx).toBeGreaterThan(-1);
    expect(earlyGuardIdx).toBeGreaterThan(prevExtIdx);
    expect(insertIdx).toBeGreaterThan(earlyGuardIdx);
    expect(rowCountIdx).toBeGreaterThan(insertIdx);
    expect(reactivatedFlagIdx).toBeGreaterThan(rowCountIdx);
    expect(curDaysGuardIdx).toBeGreaterThan(reactivatedFlagIdx);
    expect(maxDaysGuardIdx).toBeGreaterThan(curDaysGuardIdx);
    expect(deferredDeleteIdx).toBeGreaterThan(maxDaysGuardIdx);
    expect(m07).toContain("ELSIF v_col.column_name = 'campaign_days' THEN\n                    v_sel_expr := v_base_days::text;");

    // Parity across Edge & Web reactivation fallback source code
    for (const rel of [
      "lib/ads/boostHelpers.ts",
      "lib/payment/processPaymentAdActions.ts",
      "supabase/functions/campaigns-action/manageBoostAndList.ts",
      "supabase/functions/_shared/paymentResourceActivator.ts",
    ]) {
      const src = read(rel);
      expect(src, `${rel} missing prevExtUsed subtraction`).toContain("rawBaseDays - prevExtUsed");
      expect(src, `${rel} missing 1..90 clamp`).toContain("Math.max(1, Math.min(90, rawBaseDays - prevExtUsed))");
      expect(src, `${rel} missing completed_at reset`).toContain("completed_at: null");
      expect(src, `${rel} missing is_paused reset`).toContain("is_paused: false");
    }

    // Runtime verification of boostHelpers.applyCampaignBoostDatabaseUpdates on completed_ads fallback
    const upserts: Array<{ table: string; rows: any[] }> = [];
    const makeChain = () => {
      const chain: any = {
        eq: () => chain,
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve({ error: null }).then(resolve, reject),
      };
      return chain;
    };
    const mockDb = {
      rpc: vi.fn(async () => ({ error: { code: "42883", message: "function does not exist" } })),
      from: (table: string) => ({
        upsert: async (rows: any[]) => {
          upserts.push({ table, rows });
          return { error: null };
        },
        update: () => makeChain(),
        delete: () => makeChain(),
      }),
    };
    const mockRedis = {
      del: vi.fn(async () => 1),
      incr: vi.fn(async () => 1),
      pipeline: vi.fn(() => {
        const pipe = {
          del: vi.fn(() => pipe),
          exec: vi.fn(async () => []),
        };
        return pipe;
      }),
    };

    vi.resetModules();
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: mockDb }));
    vi.doMock("@/lib/redis", () => ({
      default: mockRedis,
      isRedisReady: () => false,
      scanDeletePattern: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth/userIdResolver", () => ({
      resolveUserIdByEmail: vi.fn(async () => "user-123"),
    }));
    vi.doMock("@/lib/ads/biddedAdsSync", () => ({
      syncBiddedAdActivation: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn(async () => {}),
      invalidateSharedHighlightsPool: vi.fn(),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));

    const { applyCampaignBoostDatabaseUpdates } = await import("@/lib/ads/boostHelpers");
    const cases = [
      { name: "105d with 15 ext + 0d -> 90d", days: 105, ext: 15, addDays: 0, expected: 90 },
      { name: "95d with 15 ext + 5d -> 85d", days: 95, ext: 15, addDays: 5, expected: 85 },
      { name: "10d with 15 ext + 0d -> 1d", days: 10, ext: 15, addDays: 0, expected: 1 },
      { name: "30d with 0 ext + 5d -> 35d", days: 30, ext: 0, addDays: 5, expected: 35 },
      { name: "105d with 15 ext + 5d -> clamped 90d", days: 105, ext: 15, addDays: 5, expected: 90 },
    ];
    for (const c of cases) {
      upserts.length = 0;
      await applyCampaignBoostDatabaseUpdates({
        ad: {
          id: `ad-${c.days}-${c.ext}-${c.addDays}`,
          user_email: "owner@example.com",
          campaign_days: c.days,
          extension_days_used: c.ext,
          impressions: 1000,
          cost_per_impression: 25,
          is_admin_post: false,
        },
        adId: `ad-${c.days}-${c.ext}-${c.addDays}`,
        emailLower: "owner@example.com",
        isHighlight: false,
        sourceTable: "completed_ads",
        updatePayload: { campaign_days: c.days + 40, impressions: 2000 },
        effectiveCost: 25,
        adFloorRate: 25,
        addImpressionsNum: 1000,
        addDaysNum: c.addDays,
        boostAmount: 25000,
      });
      expect(upserts[0]?.table, c.name).toBe("addsactive");
      expect(upserts[0]?.rows[0]?.campaign_days, c.name).toBe(c.expected);
      expect(upserts[0]?.rows[0]?.extension_days_used, c.name).toBe(0);
    }

    // Runtime verification of processPaymentAdActions.persistBoostedAdAndSync fallback
    const payUpserts: any[] = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({ error: { code: "PGRST202", message: "Could not find the function" } })),
        from: () => ({
          upsert: async (rows: any[]) => {
            payUpserts.push(...rows);
            return { error: null };
          },
          update: () => makeChain(),
          delete: () => makeChain(),
        }),
      },
    }));
    const { persistBoostedAdAndSync } = await import("@/lib/payment/processPaymentAdActions");
    await persistBoostedAdAndSync({
      ad_id: "ad-pay-comp",
      user_email: "owner@example.com",
      ad: {
        id: "ad-pay-comp",
        campaign_days: 95,
        extension_days_used: 15,
        impressions: 1000,
        cost_per_impression: 25,
      },
      updatePayload: { campaign_days: 140, impressions: 2000 },
      isCompletedTable: true,
      isBiddedBoost: false,
      effectiveCost: 25,
      sourceTable: "completed_ads",
      addDaysNum: 5,
    });
    expect(payUpserts[0]?.campaign_days).toBe(85);
    expect(payUpserts[0]?.extension_days_used).toBe(0);
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/auth/userIdResolver");
    vi.doUnmock("@/lib/ads/biddedAdsSync");
    vi.doUnmock("@/lib/utils/cache");
  });

  it("12. deleteRedisKeysClusterSafe eliminates CROSSSLOT multi-key DEL across Admin & Rollover services", async () => {
    const { deleteRedisKeysClusterSafe } = await import("@/lib/redis/clusterKeys");

    const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    for (const rel of [
      "lib/admin/adminCampaignAdActions.ts",
      "lib/services/rolloverService.ts",
      "lib/ads/boostHelpers.ts",
      "lib/payment/processPaymentAdActions.ts",
      "lib/payment/processPayment.ts",
      "lib/payment/processPaymentHighlights.ts",
      "lib/payment/walletPayActivations.ts",
      "lib/payment/walletPayHighlightActivations.ts",
      "lib/impressions/budgetReservation.ts",
    ]) {
      const src = read(rel);
      expect(src, `${rel} still contains variadic redisConnection.del(...`).not.toMatch(
        /redisConnection\.del\(\s*\.\.\./
      );
      expect(src, `${rel} still contains multi-key redisConnection.del(...)`).not.toMatch(
        /redisConnection\s*\.del\([^)]*,[^)]*\)/
      );
    }
    expect(read("lib/admin/adminCampaignShared.ts")).not.toMatch(
      /pipeline\.del\([^)]*,[^)]*\)/
    );
    expect(read("supabase/functions/_shared/paymentResourceActivator.ts")).not.toMatch(
      /\["DEL"\s*,[^\]\n]*,/
    );

    // Also guard delivery-control, rollover pool eviction, categoryPool, engagementManage,
    // engagementHelpers, earn-payout exhaustion, campaign routes, impression flush, and lib/redis scanDeletePattern
    for (const rel of [
      "app/api/campaigns/delivery-control/route.ts",
      "app/api/campaigns/pause/route.ts",
      "app/api/campaigns/cancel/route.ts",
      "app/api/campaigns/report/route.ts",
      "app/api/campaigns/submit/route.ts",
      "app/api/campaigns/create/route.ts",
      "app/api/campaigns/click/route.ts",
      "lib/ads/impressionFlushWorker.ts",
      "lib/impressions/coalescer.ts",
      "lib/earn/claimPostProcess.ts",
      "lib/utils/cache/highlightsCache.ts",
      "lib/feed/categoryPoolKeys.ts",
      "lib/admin/adminCampaignShared.ts",
      "lib/redis.ts",
    ]) {
      const src = read(rel);
      expect(src, `${rel} still contains variadic redisConnection.del(...`).not.toMatch(
        /redisConnection\.del\(\s*\.\.\./
      );
      expect(src, `${rel} still contains multi-key redisConnection.del(...)`).not.toMatch(
        /redisConnection\s*\.del\([^)]*,[^)]*\)/
      );
      expect(src, `${rel} still contains multi-key pipeline.del(...)`).not.toMatch(
        /pipeline\.del\([^)]*,[^)]*\)/
      );
    }
    expect(read("lib/utils/cache/highlightsCache.ts")).not.toMatch(/conn\.del\(\s*\.\.\./);
    expect(read("app/api/campaigns/delivery-control/route.ts")).toContain(
      "deleteRedisKeysClusterSafe"
    );
    expect(read("lib/admin/adminCampaignShared.ts")).toContain(
      'action !== "bulk_update_delivery_control"'
    );

    for (const rel of [
      "supabase/functions/campaigns-action/manageDeliveryControl.ts",
      "supabase/functions/_shared/categoryPool.ts",
      "supabase/functions/campaigns-action/engagementManage.ts",
      "supabase/functions/campaigns-action/engagementHelpers.ts",
      "supabase/functions/earn-payout/engagementActions.ts",
    ]) {
      const src = read(rel);
      const delCommands = [...src.matchAll(/\[\s*["']DEL["']\s*,\s*([^\]]+)\]/g)];
      for (const m of delCommands) {
        const inner = m[1].trim().replace(/,\s*$/, "");
        expect(
          inner,
          `${rel} still contains multi-key Upstash DEL: ${m[0].replace(/\s+/g, " ")}`
        ).not.toMatch(/,|\.\.\./);
      }
    }
    expect(read("supabase/functions/campaigns-action/manageDeliveryControl.ts")).not.toContain(
      "delCmd.push"
    );

    // Runtime verification: Edge categoryPool helpers emit strictly single-key chunked ["DEL", k]
    const recordedPipelines: Array<Array<Array<string | number>>> = [];
    let scanServed = false;
    const mockCategoryPool = loadEdgeSharedModule("supabase/functions/_shared/categoryPool.ts", {
      "./rateLimit.ts": {
        upstashPipeline: async (cmds: Array<Array<string | number>>) => {
          recordedPipelines.push(cmds);
          if (cmds[0]?.[0] === "GET" && cmds[0]?.[1] === "feed:pool:version") {
            return [{ result: "7" }];
          }
          if (cmds[0]?.[0] === "SCAN") {
            if (scanServed) return [{ result: ["0", []] }];
            scanServed = true;
            const keys = Array.from({ length: 205 }, (_, i) => `hl:highest_bid:k${i}`);
            return [{ result: ["0", [...keys, "hl:highest_bid:k0", ""]] }];
          }
          return cmds.map(() => ({ result: 1 }));
        },
      },
    });
    const assertOnlySingleKeyDel = (batches: Array<Array<Array<string | number>>>) => {
      for (const batch of batches) {
        for (const cmd of batch) {
          if (String(cmd[0]).toUpperCase() === "DEL") {
            expect(cmd.length, `multi-key DEL emitted: ${JSON.stringify(cmd)}`).toBe(2);
          }
        }
      }
    };

    await mockCategoryPool.evictAdFromRedisCategoryPoolsEdge("ad-edge-1", {
      adType: "business",
      country: "Nigeria",
    });
    await mockCategoryPool.invalidateAdBudgetCacheEdge("ad-edge-1");
    await mockCategoryPool.invalidateUserCampaignsCacheEdge("Owner@Example.com");
    const flatBeforeScan = recordedPipelines.flat();
    expect(flatBeforeScan).toContainEqual(["DEL", "ad:detail:ad-edge-1"]);
    expect(flatBeforeScan).toContainEqual(["DEL", "ad:public:status:ad-edge-1"]);
    expect(flatBeforeScan).toContainEqual(["DEL", "ad:budget_rem:ad-edge-1"]);
    expect(flatBeforeScan).toContainEqual(["DEL", "ad:unavailable:ad-edge-1"]);
    expect(flatBeforeScan).toContainEqual(["DEL", "user:campaigns:owner@example.com"]);
    expect(flatBeforeScan).toContainEqual(["DEL", "edge:campaigns:v1:owner@example.com"]);
    expect(flatBeforeScan).toContainEqual(["DEL", "user:campaign_analytics:owner@example.com"]);
    assertOnlySingleKeyDel(recordedPipelines);

    recordedPipelines.length = 0;
    await mockCategoryPool.invalidateHighlightsPoolCacheEdge("hl-1");
    const bidDelBatches = recordedPipelines.filter(
      (b) => b.length > 0 && b.every((c) => c[0] === "DEL" && String(c[1]).startsWith("hl:highest_bid:"))
    );
    expect(bidDelBatches.map((b) => b.length)).toEqual([200, 5]);
    assertOnlySingleKeyDel(recordedPipelines);

    // Runtime verification: Edge manageDeliveryControl emits single-key DEL incl. rollover:notified on exit
    const edgeCtrlPipelines: Array<Array<Array<string | number>>> = [];
    const mockManageDelivery = loadEdgeSharedModule(
      "supabase/functions/campaigns-action/manageDeliveryControl.ts",
      {
        "../_shared/cors.ts": {
          errorResponse: (error: string, status = 400, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error, ...extra }), { status }),
          isAdminEmail: () => false,
          jsonResponse: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status }),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: async (cmds: Array<Array<string | number>>) => {
            edgeCtrlPipelines.push(cmds);
            return cmds.map(() => ({ result: 1 }));
          },
        },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: async () => {},
          invalidateUserCampaignsCacheEdge: async () => {},
        },
        "../_shared/deliveryControl.ts": edgeDeliveryControl,
        "../_shared/newSignupSupply.ts": {
          NEW_SIGNUP_SUPPLY_DIRTY_SET_KEY_EDGE: "dirty:new_signup_supply",
          NEW_SIGNUP_SUPPLY_DIRTY_TTL_SEC_EDGE: 3600,
          warmNewSignupSupplyForAdEdge: async () => null,
        },
        "./feedAds.ts": {
          evictAdFromEdgeL1FeedCaches: () => {},
        },
      }
    );
    const edgeCtrlRes = await mockManageDelivery.handleUpdateDeliveryControl(
      {
        rpc: async () => ({
          data: {
            success: true,
            user_email: "owner@example.com",
            ad_type: "business",
            country: "Nigeria",
            campaign_days: 8,
            scheduled_end_at: new Date(now + 3 * DAY_MS).toISOString(),
            extension_days_used: 3,
            remaining_extension_days: 27,
            applied_extend_days: 3,
            allow_new_signups: false,
            allow_smart_broadening: true,
            is_rollover: false,
            broadening_stage: 0,
            exited_rollover: true,
          },
          error: null,
        }),
      },
      "owner@example.com",
      { adId: "ad-ctrl-1", extendDays: 3 }
    );
    expect(edgeCtrlRes.status).toBe(200);
    assertOnlySingleKeyDel(edgeCtrlPipelines);
    const edgeCtrlFlat = edgeCtrlPipelines.flat();
    expect(edgeCtrlFlat).toContainEqual(["DEL", "ad:detail:ad-ctrl-1"]);
    expect(edgeCtrlFlat).toContainEqual(["DEL", "ad:public:status:ad-ctrl-1"]);
    expect(edgeCtrlFlat).toContainEqual(["DEL", "rollover:notified:ad-ctrl-1"]);

    // Runtime verification: Edge engagementManage pause_ad & handleReportAd emit single-key DEL
    const engPipelines: Array<Array<Array<string | number>>> = [];
    const mockEng = loadEdgeSharedModule(
      "supabase/functions/campaigns-action/engagementManage.ts",
      {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: () => ({}) },
        "../_shared/atwEngine.ts": { getScoreIncrementForStars: () => 0.1 },
        "../_shared/cors.ts": {
          errorResponse: (error: string, status = 400, extra?: Record<string, unknown>) =>
            new Response(JSON.stringify({ error, ...extra }), { status }),
          jsonResponse: (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status }),
        },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: async () => {},
          invalidateAdBudgetCacheEdge: async () => {},
          invalidateHighlightsPoolCacheEdge: async () => {},
        },
        "../_shared/completedAdSnapshot.ts": edgeCompletedAdSnapshot,
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
          upstashPipeline: async (cmds: Array<Array<string | number>>) => {
            engPipelines.push(cmds);
            if (cmds[0]?.[0] === "GET" && cmds[0]?.[1] === "feed:pool:version") {
              return [{ result: "4" }];
            }
            if (cmds[0]?.[0] === "GET" && String(cmds[0]?.[1]).startsWith("ad:detail:")) {
              return [{ result: JSON.stringify({ id: "11111111-1111-1111-1111-111111111111", user_email: "adv@example.com" }) }];
            }
            if (cmds[0]?.[0] === "EVAL") {
              return [{ result: [1, 1] }];
            }
            return cmds.map(() => ({ result: 1 }));
          },
        },
        "../_shared/recovery.ts": { archiveRowsToRecoveryTrashEdge: async () => null },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
      }
    );
    const makePauseDb = () => ({
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: { id: "ad-pause-1", is_paused: false, admin_statement: null, ad_type: "business", country: "Nigeria" },
                error: null,
              }),
            }),
          }),
        }),
        update: () => ({
          eq: () => ({
            eq: async () => ({ error: null }),
          }),
        }),
      }),
    });
    const pauseRes = await mockEng.handlePauseOrCancel(makePauseDb(), "owner@example.com", "pause_ad", {
      adId: "ad-pause-1",
      isPaused: true,
    });
    expect(pauseRes.status).toBe(200);
    assertOnlySingleKeyDel(engPipelines);
    expect(engPipelines.flat()).toContainEqual(["DEL", "ad:detail:ad-pause-1"]);
    expect(engPipelines.flat()).toContainEqual(["DEL", "ad:public:status:ad-pause-1"]);

    engPipelines.length = 0;
    const reportDb = {
      rpc: async () => ({ data: { success: true, alreadyReported: false }, error: null }),
    };
    const reportAdRes = await mockEng.handleReportAd(reportDb, "viewer@example.com", {
      adId: "11111111-1111-1111-1111-111111111111",
      reportType: "ad",
    });
    expect(reportAdRes.status).toBe(200);
    assertOnlySingleKeyDel(engPipelines);
    expect(engPipelines.flat()).toContainEqual(["DEL", "feed:ad_ids:viewer@example.com"]);
    expect(engPipelines.flat()).toContainEqual(["DEL", "feed:ads:viewer@example.com"]);
    expect(engPipelines.flat()).toContainEqual(["DEL", "feed:profiles:viewer@example.com"]);
    expect(engPipelines.flat()).toContainEqual(["DEL", "feed:ad_ids:viewer@example.com:v4"]);
    expect(engPipelines.flat()).toContainEqual(["DEL", "feed:profiles:viewer@example.com:v4"]);

    engPipelines.length = 0;
    const reportAdvRes = await mockEng.handleReportAd(reportDb, "viewer@example.com", {
      adId: "11111111-1111-1111-1111-111111111111",
      reportType: "advertiser",
    });
    expect(reportAdvRes.status).toBe(200);
    assertOnlySingleKeyDel(engPipelines);
    expect(engPipelines.flat()).toContainEqual(["DEL", "feed:ad_ids:viewer@example.com"]);
    expect(engPipelines.flat()).toContainEqual(["DEL", "feed:ads:viewer@example.com"]);
    expect(engPipelines.flat()).toContainEqual(["DEL", "feed:profiles:viewer@example.com:v4"]);

    // Runtime verification: Edge evictExhaustedAdCachesEdge emits single-key DEL & array country
    const exhaustedPipelines: Array<Array<Array<string | number>>> = [];
    const mockExhaustedCatPool = {
      evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
    };
    const mockEngHelpers = loadEdgeSharedModule(
      "supabase/functions/campaigns-action/engagementHelpers.ts",
      {
        "../_shared/atwEngine.ts": { computeAtwTierDetails: () => ({ tier: "bronze" }) },
        "../_shared/bufferShards.ts": {
          getBufferRoutedAndLegacyKeysEdge: (k: string) => [k],
          resolveBufferShardKeyEdge: (k: string) => k,
        },
        "../_shared/categoryPool.ts": mockExhaustedCatPool,
        "../_shared/cors.ts": {
          AFFILIATE_EMAILS: new Set(),
          errorResponse: (e: string, s = 400) => new Response(JSON.stringify({ error: e }), { status: s }),
          jsonResponse: (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: async () => ({}),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true, retryAfter: 0 }),
          upstashPipeline: async (cmds: Array<Array<string | number>>) => {
            exhaustedPipelines.push(cmds);
            return cmds.map(() => ({ result: 1 }));
          },
        },
        "../_shared/userIdResolver.ts": { resolveUserIdByEmailEdge: async () => null },
        "../_shared/highlightImpressionToken.ts": {},
      }
    );
    await mockEngHelpers.evictExhaustedAdCachesEdge("ad-ex-1", {
      ad_type: "business",
      is_admin_post: false,
      country: ["Nigeria", "Ghana"],
    });
    assertOnlySingleKeyDel(exhaustedPipelines);
    expect(exhaustedPipelines.flat()).toContainEqual(["DEL", "ad:detail:ad-ex-1"]);
    expect(exhaustedPipelines.flat()).toContainEqual(["DEL", "campaigns:shared_pool:v1"]);
    expect(mockExhaustedCatPool.evictAdFromRedisCategoryPoolsEdge).toHaveBeenCalledWith("ad-ex-1", {
      adType: "business",
      isAdminPost: false,
      country: ["Nigeria", "Ghana"],
    });

    // Runtime verification: Edge evictAdFromRedisCategoryPoolsEdge chunks pipelines at 200 commands
    recordedPipelines.length = 0;
    const manyCountries = Array.from({ length: 15 }, (_, i) => `Country${i}`);
    await mockCategoryPool.evictAdFromRedisCategoryPoolsEdge("ad-chunk-1", {
      country: manyCountries,
    });
    const evictBatches = recordedPipelines.filter((b) => b[0]?.[0] !== "GET");
    expect(evictBatches.length).toBeGreaterThan(1);
    expect(evictBatches.every((b) => b.length <= 200)).toBe(true);
    assertOnlySingleKeyDel(evictBatches);

    // Runtime verification: Web evictAdFromRedisCategoryPools handles country string[] parity
    const webZremKeys: string[] = [];
    const { evictAdFromRedisCategoryPools } = await import("@/lib/feed/categoryPoolKeys");
    await evictAdFromRedisCategoryPools(
      {
        get: async () => "3",
        pipeline: () => {
          const pipe = {
            zrem: (key: string) => {
              webZremKeys.push(key);
              return pipe;
            },
            exec: async () => [],
          };
          return pipe;
        },
      },
      "ad-arr-country",
      { adType: "business", country: ["Nigeria", "Ghana"] }
    );
    expect(webZremKeys).toContain("pool:cat:zset:nigeria:business:v3");
    expect(webZremKeys).toContain("pool:cat:zset:ghana:business:v3");

    // Runtime verification: lib/redis scanDeletePattern uses pipelined single-key DEL (no CROSSSLOT)
    const scanPipeDelArgs: unknown[][] = [];
    const fakeIoredisKeys = Array.from({ length: 205 }, (_, i) => `admin:campaigns:k${i}`);
    let scanCalled = false;
    vi.resetModules();
    vi.doMock("ioredis", () => {
      class FakeRedis {
        status = "ready";
        on() { return this; }
        async config() { return "OK"; }
        async scan() {
          if (scanCalled) return ["0", []];
          scanCalled = true;
          return ["0", [...fakeIoredisKeys, "admin:campaigns:k0", ""]];
        }
        async del(...args: unknown[]) {
          if (args.length > 1) throw new Error("CROSSSLOT");
          return 1;
        }
        pipeline() {
          let chunkDels = 0;
          const pipe = {
            del: (...args: unknown[]) => {
              if (args.length > 1) throw new Error("CROSSSLOT");
              scanPipeDelArgs.push(args);
              chunkDels++;
              return pipe;
            },
            exec: async () => Array.from({ length: chunkDels }, () => [null, 1]),
          };
          return pipe;
        }
      }
      return { default: FakeRedis };
    });
    const prevRedisUrl = process.env.REDIS_URL;
    const prevGlobalRaw = (global as any).redisRaw;
    const prevGlobalSafe = (global as any).redisSafe;
    process.env.REDIS_URL = "redis://127.0.0.1:6379";
    delete (global as any).redisRaw;
    delete (global as any).redisSafe;
    try {
      const redisMod = await import("@/lib/redis");
      const deletedCount = await redisMod.scanDeletePattern("admin:campaigns:*");
      expect(scanPipeDelArgs.length).toBe(205);
      expect(scanPipeDelArgs.every((a) => a.length === 1)).toBe(true);
      expect(deletedCount).toBe(205);
    } finally {
      vi.doUnmock("ioredis");
      if (prevRedisUrl === undefined) delete process.env.REDIS_URL;
      else process.env.REDIS_URL = prevRedisUrl;
      if (prevGlobalRaw === undefined) delete (global as any).redisRaw;
      else (global as any).redisRaw = prevGlobalRaw;
      if (prevGlobalSafe === undefined) delete (global as any).redisSafe;
      else (global as any).redisSafe = prevGlobalSafe;
    }

    // Runtime verification: Web POST /api/campaigns/delivery-control under strict CROSSSLOT Redis Cluster mock
    const webPipeDelArgs: unknown[][] = [];
    const strictWebRedis = {
      del: vi.fn(async (...args: unknown[]) => {
        if (args.length > 1) throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
        return 1;
      }),
      incr: vi.fn(async () => 1),
      pipeline: vi.fn(() => {
        const pipe = {
          del: vi.fn((...args: unknown[]) => {
            if (args.length > 1) throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
            webPipeDelArgs.push(args);
            return pipe;
          }),
          exec: vi.fn(async () => []),
        };
        return pipe;
      }),
    };
    vi.resetModules();
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "owner@example.com"),
      isAdminEmail: vi.fn(() => false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async () => ({
          data: {
            success: true,
            user_email: "owner@example.com",
            ad_type: "business",
            country: "Nigeria",
            campaign_days: 8,
            scheduled_end_at: new Date(now + 3 * DAY_MS).toISOString(),
            extension_days_used: 3,
            remaining_extension_days: 27,
            applied_extend_days: 3,
            allow_new_signups: false,
            allow_smart_broadening: true,
            is_rollover: false,
            broadening_stage: 0,
            exited_rollover: true,
          },
          error: null,
        })),
        from: vi.fn(),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: strictWebRedis,
      isRedisReady: () => true,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/feed/categoryPoolKeys", () => ({
      evictAdFromRedisCategoryPools: vi.fn(async () => {}),
    }));
    const { NextRequest } = await import("next/server");
    const { POST: deliveryControlPost } = await import(
      "../../app/api/campaigns/delivery-control/route"
    );
    const webRes = await deliveryControlPost(
      new NextRequest("http://localhost/api/campaigns/delivery-control", {
        method: "POST",
        body: JSON.stringify({ adId: "ad-web-1", extendDays: 3 }),
      })
    );
    expect(webRes.status).toBe(200);
    expect(strictWebRedis.del).not.toHaveBeenCalled();
    expect(webPipeDelArgs).toEqual([
      ["ad:detail:ad-web-1"],
      ["ad:public:status:ad-web-1"],
      ["rollover:notified:ad-web-1"],
    ]);

    // Runtime verification: Admin bulk_update_delivery_control evicts all updated ads' category pools
    // using a single GET feed:pool:version and does not asymmetrically wipe adIds[0] in invalidateAdminCampaignCache
    const bulkGetCalls: string[] = [];
    const bulkPipeDelArgs: unknown[][] = [];
    const bulkPipeZremArgs: unknown[][] = [];
    const bulkRedis = {
      get: vi.fn(async (k: string) => {
        bulkGetCalls.push(k);
        return k === "feed:pool:version" ? "9" : null;
      }),
      incr: vi.fn(async () => 10),
      del: vi.fn(async (...args: unknown[]) => {
        if (args.length > 1) throw new Error("CROSSSLOT");
        return 1;
      }),
      pipeline: vi.fn(() => {
        const pipe = {
          del: vi.fn((...args: unknown[]) => {
            if (args.length > 1) throw new Error("CROSSSLOT");
            bulkPipeDelArgs.push(args);
            return pipe;
          }),
          zrem: vi.fn((key: string, member: string) => {
            bulkPipeZremArgs.push([key, member]);
            return pipe;
          }),
          incr: vi.fn(() => pipe),
          exec: vi.fn(async () => []),
        };
        return pipe;
      }),
    };
    vi.doUnmock("@/lib/feed/categoryPoolKeys");
    vi.resetModules();
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (_name: string, args: Record<string, any>) => ({
          data: {
            success: true,
            user_email: `${args.p_ad_id}@example.com`,
            ad_type: "business",
            country: ["Nigeria", "Ghana"],
            exited_rollover: args.p_ad_id === "ad-bulk-2",
            in_rollover_extension_required: false,
            allow_new_signups: true,
            allow_smart_broadening: true,
          },
          error: null,
        })),
        from: () => ({ insert: async () => ({ error: null }) }),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: bulkRedis,
      isRedisReady: () => true,
      scanDeletePattern: vi.fn(async () => 0),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
      invalidateAllHighlights: vi.fn(async () => {}),
      invalidateCachedUserCampaigns: vi.fn(async () => {}),
    }));
    const { handleAdminAdCampaignAction } = await import("@/lib/admin/adminCampaignAdActions");
    const bulkRes = await handleAdminAdCampaignAction(
      "bulk_update_delivery_control",
      "admin@example.com",
      new Date(now).toISOString(),
      undefined,
      { adIds: ["ad-bulk-1", "ad-bulk-2"], extendDays: 2 }
    );
    expect(bulkRes.status).toBe(200);
    expect(bulkGetCalls.filter((k) => k === "feed:pool:version").length).toBe(1);
    expect(bulkPipeZremArgs).toContainEqual(["pool:cat:zset:nigeria:business:v9", "ad-bulk-1"]);
    expect(bulkPipeZremArgs).toContainEqual(["pool:cat:zset:ghana:business:v9", "ad-bulk-2"]);
    expect(bulkPipeDelArgs).toContainEqual(["ad:detail:ad-bulk-1"]);
    expect(bulkPipeDelArgs).toContainEqual(["ad:detail:ad-bulk-2"]);
    expect(bulkPipeDelArgs).toContainEqual(["rollover:notified:ad-bulk-2"]);
    expect(bulkPipeDelArgs).not.toContainEqual(["ad:budget_rem:ad-bulk-1"]);
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/feed/categoryPoolKeys");

    // Case A: pipelined single-key DEL with chunking + deduplication + empty filtering
    const pipeDelArgs: unknown[][] = [];
    let pipeCount = 0;
    const clusterClient = {
      del: vi.fn(async (...args: unknown[]) => {
        if (args.length > 1) throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
        return 1;
      }),
      pipeline: vi.fn(() => {
        pipeCount++;
        const pipe = {
          del: vi.fn((...args: unknown[]) => {
            if (args.length > 1) throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
            pipeDelArgs.push(args);
            return pipe;
          }),
          exec: vi.fn(async () => []),
        };
        return pipe;
      }),
    };
    const manyKeys = Array.from({ length: 205 }, (_, i) => `ad:detail:${i}`);
    await deleteRedisKeysClusterSafe(clusterClient, [...manyKeys, "ad:detail:0", ""], 200);
    expect(pipeCount).toBe(2);
    expect(pipeDelArgs.length).toBe(205);
    expect(pipeDelArgs.every((a) => a.length === 1)).toBe(true);
    expect(clusterClient.del).not.toHaveBeenCalled();

    // Case B: fallback to single-key Promise.allSettled when pipeline is unavailable
    const noPipeCalls: unknown[][] = [];
    const noPipeClient = {
      del: vi.fn(async (...args: unknown[]) => {
        if (args.length > 1) throw new Error("CROSSSLOT");
        noPipeCalls.push(args);
        if (args[0] === "k2") throw new Error("transient");
        return 1;
      }),
    };
    await expect(deleteRedisKeysClusterSafe(noPipeClient, ["k1", "k2", "k3"])).resolves.toBeUndefined();
    expect(noPipeCalls).toEqual([["k1"], ["k2"], ["k3"]]);

    // Case C: fallback when pipeline() throws synchronously
    const brokenPipeCalls: unknown[][] = [];
    const brokenPipeClient = {
      pipeline: () => {
        throw new Error("pipeline disabled");
      },
      del: vi.fn(async (...args: unknown[]) => {
        brokenPipeCalls.push(args);
        return 1;
      }),
    };
    await deleteRedisKeysClusterSafe(brokenPipeClient, ["a", "b"]);
    expect(brokenPipeCalls).toEqual([["a"], ["b"]]);

    // Case D: async pipe.exec() rejection does NOT throw or storm individual DEL calls
    const rejectExecClient = {
      pipeline: () => ({
        del: vi.fn(),
        exec: vi.fn(async () => {
          throw new Error("timeout");
        }),
      }),
      del: vi.fn(async () => 1),
    };
    await expect(deleteRedisKeysClusterSafe(rejectExecClient, ["x", "y"])).resolves.toBeUndefined();
    expect(rejectExecClient.del).not.toHaveBeenCalled();

    // Case E: NaN chunkSize does not cause an infinite loop
    const nanPipeDel: unknown[][] = [];
    const nanClient = {
      pipeline: () => {
        const pipe = {
          del: vi.fn((...args: unknown[]) => {
            nanPipeDel.push(args);
            return pipe;
          }),
          exec: vi.fn(async () => []),
        };
        return pipe;
      },
    };
    await deleteRedisKeysClusterSafe(nanClient, ["n1", "n2"], Number.NaN);
    expect(nanPipeDel).toEqual([["n1"], ["n2"]]);
  });

  it("13. Admin bulk delivery UI uses CSS module tokens, WCAG contrast, and full ARIA semantics", () => {
    const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");
    const layoutSrc = read("components/AdminDashboardClient/AdminLayoutAndCampaignTabs.tsx");
    const cardsSrc = read("components/AdminDashboardClient/AdminCampaignCards.tsx");
    const cssSrc = read("components/AdminDashboardClient/AdminCampaignsExtras.module.css");

    // Inline styles removed from filter row, bulk toolbar, and checkbox label
    expect(layoutSrc).not.toContain('style={{ display: "flex", flexWrap: "wrap"');
    expect(layoutSrc).not.toContain("fontSize: \"0.75rem\"");
    expect(cardsSrc).not.toContain("gap: \"4px\"");

    // ARIA attributes
    expect(layoutSrc).toContain('role="group"');
    expect(layoutSrc).toContain('aria-label="Filter active ads by delivery state"');
    expect(layoutSrc).toContain("aria-pressed={isActive}");
    expect(layoutSrc).toContain('aria-live="polite"');
    expect(layoutSrc).toContain('aria-atomic="true"');
    expect(cssSrc).toContain(".srOnly");
    expect(layoutSrc).toContain('aria-label="Run rollover batch sweep for active campaigns"');
    expect(layoutSrc).toContain('aria-label="Select all eligible campaigns on this page"');
    expect(layoutSrc).toContain('aria-label="Clear campaign selection"');

    // Light & dark mode contrast tokens + focus-visible
    expect(cssSrc).toContain(".bulkToolbar");
    expect(cssSrc).toContain(".bulkActionBtnPrimary");
    expect(cssSrc).toContain("#0369a1");
    expect(cssSrc).toContain("#38bdf8");
    expect(cssSrc).toContain("#082f49");
    expect(cssSrc).toContain(":focus-visible");
    expect(cssSrc).toContain(".adSelectCheckboxLabel");
  });
});
