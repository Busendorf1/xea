import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  buildAdCreditAchievementSummary,
  buildAdCreditNotificationContent,
  clampAdCreditParams,
  computeAdCreditReachSummary,
  isViewerMonetizedAccount,
} from "../ads/adCredits";
import { assessAdDeliveryCapacity } from "../ads/capacityEstimator";
import { evaluateAdTargeting } from "../targeting/matchEvaluator";
import { computeCampaignBroadeningPlan } from "../targeting/broadeningPlan";
import { classifyLocationPrecision } from "../ads/capacityEstimatorTypes";
import { searchGlobalLocations } from "../locations/globalSearch";

describe("Ad Credits & Local City/LGA Location Cap", () => {
  it("computes reach spread accurately for 500 attentions / 2x cap / 3 days", () => {
    const res = computeAdCreditReachSummary({
      totalAttentions: 500,
      frequencyCap: 2,
      campaignDays: 3,
    });
    expect(res.estimatedUniqueReach).toBe(250);
    expect(res.dailyAttentionPace).toBe(167);
    expect(res.perUserDailyPace).toBe(1);
  });

  it("validates admin credit bounds strictly", () => {
    expect(clampAdCreditParams({ totalAttentions: 50, frequencyCap: 1, campaignDays: 3 }).valid).toBe(false);
    expect(clampAdCreditParams({ totalAttentions: 100, frequencyCap: 0, campaignDays: 3 }).valid).toBe(false);
    expect(clampAdCreditParams({ totalAttentions: 100, frequencyCap: 101, campaignDays: 3 }).valid).toBe(false);
    expect(clampAdCreditParams({ totalAttentions: 100, frequencyCap: 2, campaignDays: 91 }).valid).toBe(false);
    expect(clampAdCreditParams({ totalAttentions: 300, frequencyCap: 2, campaignDays: 5 }).valid).toBe(true);
  });

  it("builds notification copy with non-withdrawable, unmonetized-only, 1-time terms and referral nudge", () => {
    const n = buildAdCreditNotificationContent({
      totalAttentions: 500,
      frequencyCap: 2,
      campaignDays: 3,
      isNewSignup: true,
      referralCode: "PAAYH123",
      expiresInDays: 14,
    });
    expect(n.title).toMatch(/Welcome/i);
    expect(n.message.length).toBeLessThanOrEqual(250);
    expect(n.message).toContain("500 attentions");
    expect(n.message).toContain("2x");
    expect(n.message).toContain("3d");
    expect(n.message).toContain("~250 Listeners");
    expect(n.message).toMatch(/sign-in ad credit/i);
    expect(n.message).toMatch(/invite friends/i);
    expect(n.message).toContain("PAAYH123");
    expect(n.message).not.toMatch(/non-withdrawable/i);
    expect(n.message).not.toMatch(/must be exhausted at once/i);

    const gift = buildAdCreditNotificationContent({
      totalAttentions: 500,
      frequencyCap: 2,
      campaignDays: 3,
      isNewSignup: false,
      referralCode: "CB50D11B",
      expiresInDays: 14,
    });
    expect(gift.title).toBe("You Received a Free Ad Credit");
    expect(gift.message.length).toBeLessThanOrEqual(250);
    expect(gift.message.length).toBeGreaterThan(n.message.length);
    expect(gift.message).toContain("~250 Listeners");
    expect(gift.message).not.toMatch(/sign-in/i);
    expect(gift.message).not.toMatch(/non-withdrawable/i);
    expect(gift.message).not.toMatch(/must be exhausted at once/i);
    expect(gift.message).toContain("CB50D11B");

    const huge = buildAdCreditNotificationContent({
      totalAttentions: 1_000_000,
      frequencyCap: 10,
      campaignDays: 90,
      isNewSignup: false,
      referralCode: "PAAYH12345",
      expiresInDays: 30,
    });
    expect(huge.message.length).toBeLessThanOrEqual(250);
  });

  it("enforces unmonetized-only delivery on ad-credit campaigns regardless of broadening or mutuals", () => {
    const creditAd: any = {
      id: "00000000-0000-0000-0000-000000000001",
      user_email: "owner@example.com",
      impressions: 500,
      impression_count: 10,
      user_frequency_cap: 2,
      campaign_days: 3,
      targeting_all: true,
      is_ad_credit_campaign: true,
      unmonetized_only: true,
      mutual_targets: ["monetized@example.com"],
    };

    const monetizedViewer: any = {
      email: "monetized@example.com",
      monetized: true,
      monetization_clicks: 600,
    };
    expect(isViewerMonetizedAccount(monetizedViewer)).toBe(true);
    const blocked = evaluateAdTargeting(creditAd, monetizedViewer, { broadeningStage: 2 });
    expect(blocked.matches).toBe(false);
    expect(blocked.reason).toBe("unmonetized_only");

    const unmonetizedViewer: any = {
      email: "newuser@example.com",
      monetized: "false",
      monetization_clicks: 12,
    };
    expect(isViewerMonetizedAccount(unmonetizedViewer)).toBe(false);
    const allowed = evaluateAdTargeting(creditAd, unmonetizedViewer, { broadeningStage: 0 });
    expect(allowed.matches).toBe(true);
  });

  it("ad-credit campaigns never enter rollover, keep exact frequency cap, and expire when days elapse", () => {
    const startMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    const creditAd: any = {
      id: "00000000-0000-0000-0000-000000000002",
      user_email: "owner@example.com",
      cost_per_impression: 0,
      impressions: 500,
      impression_count: 120,
      user_frequency_cap: 2,
      campaign_days: 3,
      approved_at: new Date(startMs).toISOString(),
      targeting_all: true,
      is_ad_credit_campaign: true,
      unmonetized_only: true,
    };

    const day1 = computeCampaignBroadeningPlan(creditAd, startMs + 1 * 86_400_000);
    expect(day1.isPlatformPost).toBe(false);
    expect(day1.isRollover).toBe(false);
    expect(day1.broadeningStage).toBe(0);
    expect(day1.effectiveUserCap).toBe(2);
    expect(day1.remainingImpressions).toBe(380);
    expect(day1.isExpiredPlatformPost).toBe(false);

    const day4 = computeCampaignBroadeningPlan(creditAd, startMs + 4 * 86_400_000);
    expect(day4.isRollover).toBe(false);
    expect(day4.broadeningStage).toBe(0);
    expect(day4.effectiveUserCap).toBe(2);
    expect(day4.maxPossibleUserCap).toBe(2);
    expect(day4.isExpiredPlatformPost).toBe(true);

    const expiredEval = evaluateAdTargeting(
      { ...creditAd, approved_at: new Date(Date.now() - 5 * 86_400_000).toISOString() },
      { email: "u@example.com", monetized: "false", monetization_clicks: 0 }
    );
    expect(expiredEval.matches).toBe(false);
    expect(expiredEval.reason).toBe("expired");
  });

  it("caps location search at pure local Country -> State -> City/LGA with zero external fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const res = await searchGlobalLocations({ query: "Ikeja", country: "Nigeria", limit: 5 });
    expect(res.source).toBe("local");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(res.items.every((i) => i.precision !== ("street" as any))).toBe(true);
    fetchSpy.mockRestore();

    expect(
      classifyLocationPrecision({ country: "Nigeria", state: "Lagos", province: "12 Allen Avenue, Ikeja" })
    ).toBe("city");
  });

  it("migration enforces security hygiene, singleton reset epoch, and least-privilege grants", () => {
    const sqlPath = path.resolve(
      process.cwd(),
      "supabase/migrations/20261229120000_ad_credits_system.sql"
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).toContain("SET search_path = pg_catalog, public, pg_temp");
    expect(sql).toContain("global_reset_epoch");
    expect(sql).toContain("redeem_idempotency_key");
    expect(sql).toContain("ALTER TABLE IF EXISTS public.completed_ads");
    expect(sql).toContain("ad_poll_votes");
    expect(sql).toContain("ad_credit_impression_shards");
    expect(sql).toContain("flush_ad_credit_impression_shards_atomic");
    expect(sql).toContain("issue_specific_user_ad_credits_bulk_atomic");
    expect(sql).toContain("process_ad_credit_expiry_batch");
    expect(sql).toContain("_build_ad_credit_achievement_summary");
    expect(sql).toContain("SKIP LOCKED");
    expect(sql).toContain("DELETE FROM public.global_announcements");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.redeem_ad_credit_for_ad_atomic");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.record_unmonetized_credit_ad_view_atomic");
    expect(sql).toContain("FOR UPDATE");

    const capSqlPath = path.resolve(
      process.cwd(),
      "supabase/migrations/20261229130000_ad_capacity_unmonetized_only.sql"
    );
    const capSql = fs.readFileSync(capSqlPath, "utf8");
    expect(capSql).not.toMatch(/\bILIKE\b/i);
    expect(capSql).toContain("p_unmonetized_only BOOLEAN DEFAULT FALSE");
    expect(capSql).toContain("unmon_global");
    expect(capSql).toContain("FILTER (WHERE is_unmonetized)");
    expect(capSql).toContain("DROP FUNCTION IF EXISTS public.get_ad_capacity_counts(");
  });

  it("builds distinct per-advertiser end-of-duration achievement summaries", () => {
    const startMs = Date.UTC(2026, 11, 1, 0, 0, 0);

    // Advertiser A: high delivery exhausted early + strong WhatsApp/website CTR -> Outstanding
    const high = buildAdCreditAchievementSummary({
      title: "Holiday Promo",
      impressions: 500,
      impression_count: 500,
      unique_viewers: 260,
      user_frequency_cap: 2,
      campaign_days: 3,
      approved_at: new Date(startMs).toISOString(),
      completed_at: new Date(startMs + 30 * 3_600_000).toISOString(),
      action_whatsapp: "+2348012345678",
      clicks_whatsapp: 18,
      clicks_website: 7,
      bookmark_count: 5,
      fraud_intercepted_count: 4,
    });
    expect(high.performanceTier).toBe("Outstanding");
    expect(high.endReason).toBe("exhausted");
    expect(high.deliveryPercent).toBe(100);
    expect(high.uniquePeopleReached).toBe(260);
    expect(high.isEstimatedUnique).toBe(false);
    expect(high.totalActions).toBe(25);
    expect(high.ctrPercent).toBe(5);
    expect(high.durationLabel).toMatch(/Exhausted in 1d 6h of 3d/);
    expect(high.summaryMessage).toContain("18 WhatsApp clicks");
    expect(high.summaryMessage).toContain("4 invalid attempts blocked");

    // Advertiser B: full delivery with CTAs but 0 clicks -> Moderate with hook/CTA advice
    const zeroClick = buildAdCreditAchievementSummary({
      title: "Silent Launch",
      impressions: 500,
      impression_count: 480,
      unique_viewers: 0,
      user_frequency_cap: 2,
      campaign_days: 3,
      approved_at: new Date(startMs).toISOString(),
      completed_at: new Date(startMs + 3 * 86_400_000).toISOString(),
      action_website: "https://example.com",
    });
    expect(zeroClick.performanceTier).toBe("Moderate");
    expect(zeroClick.isEstimatedUnique).toBe(true);
    expect(zeroClick.uniquePeopleReached).toBe(240);
    expect(zeroClick.totalActions).toBe(0);
    expect(zeroClick.adviceMessage).toMatch(/didn't engage/i);

    // Advertiser C: low delivery before expiry -> Low with broaden targeting advice
    const low = buildAdCreditAchievementSummary({
      title: "Narrow Local Ad",
      impressions: 500,
      impression_count: 60,
      unique_viewers: 45,
      user_frequency_cap: 2,
      campaign_days: 3,
      approved_at: new Date(startMs).toISOString(),
      completed_at: new Date(startMs + 3 * 86_400_000).toISOString(),
      action_phone: "+2348011111111",
    });
    expect(low.performanceTier).toBe("Low");
    expect(low.endReason).toBe("expired");
    expect(low.deliveryPercent).toBe(12);
    expect(low.adviceMessage).toMatch(/Broaden your location/i);
    expect(low.summaryMessage).not.toEqual(high.summaryMessage);
    expect(low.summaryMessage).not.toEqual(zeroClick.summaryMessage);
  });

  it("passes p_unmonetized_only to get_ad_capacity_counts and isolates cache keys", async () => {
    const rpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
    const mockClient = {
      rpc: vi.fn(async (name: string, params: Record<string, unknown>) => {
        rpcCalls.push({ name, params });
        if (params.p_unmonetized_only) {
          return {
            data: { available: true, global_users: 400, country_users: 200, strict_users: 80 },
            error: null,
          };
        }
        return {
          data: { available: true, global_users: 1000, country_users: 800, strict_users: 600 },
          error: null,
        };
      }),
    };

    const allRes = await assessAdDeliveryCapacity(mockClient, {
      requestedImpressions: 500,
      userFrequencyCap: 2,
      campaignDays: 3,
      country: "Nigeria",
      unmonetizedOnly: false,
    });
    const unmonRes = await assessAdDeliveryCapacity(mockClient, {
      requestedImpressions: 500,
      userFrequencyCap: 2,
      campaignDays: 3,
      country: "Nigeria",
      unmonetizedOnly: true,
    });

    expect(rpcCalls.length).toBe(2);
    expect(rpcCalls[0].params.p_unmonetized_only).toBeUndefined();
    expect(rpcCalls[1].params.p_unmonetized_only).toBe(true);
    expect(allRes.maxOrderableImpressions).toBeGreaterThan(unmonRes.maxOrderableImpressions);
  });

  it("preserves ad-credit flags in snapshot fallback and guards /api/earn & /api/seen", () => {
    const snapWeb = fs.readFileSync(path.resolve(process.cwd(), "lib/ads/completedAdSnapshot.ts"), "utf8");
    const snapEdge = fs.readFileSync(path.resolve(process.cwd(), "supabase/functions/_shared/completedAdSnapshot.ts"), "utf8");
    expect(snapWeb).toContain("is_ad_credit_campaign");
    expect(snapWeb).toContain("ad_credit_summary");
    expect(snapEdge).toContain("is_ad_credit_campaign");
    expect(snapEdge).toContain("ad_credit_summary");

    const earnRoute = fs.readFileSync(path.resolve(process.cwd(), "app/api/earn/route.ts"), "utf8");
    expect(earnRoute).toContain("isCreditAdReq");
    expect(earnRoute).toContain("!isCreditAdReq");

    const seenRoute = fs.readFileSync(path.resolve(process.cwd(), "app/api/seen/route.ts"), "utf8");
    expect(seenRoute).toContain("record_unmonetized_credit_ad_view_atomic");
    expect(seenRoute).toContain("AD_CREDIT_UNMONETIZED_ONLY");

    const edgeSeen = fs.readFileSync(path.resolve(process.cwd(), "supabase/functions/campaigns-action/engagementSeenClick.ts"), "utf8");
    expect(edgeSeen).toContain("record_unmonetized_credit_ad_view_atomic");

    const edgeEarn = fs.readFileSync(path.resolve(process.cwd(), "supabase/functions/earn-payout/claimProcessor.ts"), "utf8");
    expect(edgeEarn).toContain("record_unmonetized_credit_ad_view_atomic");

    const rolloverSvc = fs.readFileSync(path.resolve(process.cwd(), "lib/services/rolloverService.ts"), "utf8");
    expect(rolloverSvc).toContain("flush_ad_credit_impression_shards_atomic");
    expect(rolloverSvc).toContain("process_ad_credit_expiry_batch");
  });

  it("handles 24h duration rollover and caps unique_viewers <= attentionsDelivered", () => {
    const startMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    // 47.9 hours should roll over to 2d 0h (never 1d 24h)
    const rounded = buildAdCreditAchievementSummary({
      impressions: 500,
      impression_count: 500,
      unique_viewers: 650, // simulate burst over-count before clamp
      user_frequency_cap: 2,
      campaign_days: 3,
      approved_at: new Date(startMs).toISOString(),
      completed_at: new Date(startMs + 47.9 * 3_600_000).toISOString(),
    });
    expect(rounded.durationLabel).toBe("Exhausted in 2d 0h of 3d");
    expect(rounded.uniquePeopleReached).toBe(500);
    expect(rounded.avgViewsPerPerson).toBe(1);
  });

  it("fixes schema-safe dynamic redeem, unmonetized announcements, click/poll guards, and Edge parity", () => {
    const sql = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/migrations/20261229120000_ad_credits_system.sql"),
      "utf8"
    );
    expect(sql).toContain("announcement_id TEXT NULL");
    expect(sql).toContain("id::TEXT = ANY(v_ann_ids)");
    expect(sql).toContain("_ad_credit_jsonb_to_text_array");
    expect(sql).toContain("_ad_credit_jsonb_to_int_array");
    expect(sql).toContain("information_schema.columns");
    expect(sql).toContain("resolve_user_emails_by_usernames");
    expect(sql).toContain("(hashtextextended(v_email, 0) & 31))::SMALLINT");
    expect(sql).toContain("v_ad.impressions > 2000");
    expect(sql).toContain("v_rem_hours >= 24");
    expect(sql).toContain("COALESCE(v_ad.impressions, 0) > 0 AND COALESCE(v_ad.impression_count, 0) >= v_ad.impressions THEN 'exhausted'");
    expect(sql).toContain("v_res->'summary'->>'endReason'");

    const edgeNotif = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/user-action/notificationsStatement.ts"),
      "utf8"
    );
    const unmonMatches = edgeNotif.match(/unmonetized/g) || [];
    expect(unmonMatches.length).toBeGreaterThanOrEqual(3);

    const edgeCredit = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/campaigns-action/adCredits.ts"),
      "utf8"
    );
    expect(edgeCredit).toContain("ad_account_status");
    expect(edgeCredit).toContain("isSafeExternalOrMediaUrl");
    expect(edgeCredit).toContain("normalizeMutualTargetsEdge");
    expect(edgeCredit).toContain("normalizeAdMediaForStorage");

    const edgeEarn = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/earn-payout/claimProcessor.ts"),
      "utf8"
    );
    expect(edgeEarn).toContain("if (replayPrecheck.progressAlreadyCounted)");
    expect(edgeEarn).toContain("commitEdgeEarnTokens(");

    const clickRoute = fs.readFileSync(
      path.resolve(process.cwd(), "app/api/campaigns/click/route.ts"),
      "utf8"
    );
    expect(clickRoute).toContain("AD_CREDIT_UNMONETIZED_ONLY");
    expect(clickRoute).toContain("record_unmonetized_credit_ad_view_atomic");

    const pollRoute = fs.readFileSync(
      path.resolve(process.cwd(), "app/api/campaigns/poll/vote/route.ts"),
      "utf8"
    );
    expect(pollRoute).toContain("AD_CREDIT_UNMONETIZED_ONLY");

    const pollHelpers = fs.readFileSync(
      path.resolve(process.cwd(), "app/api/campaigns/poll/vote/pollVoteHelpers.ts"),
      "utf8"
    );
    expect(pollHelpers).toContain("record_unmonetized_credit_ad_view_atomic");

    const edgeClick = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/campaigns-action/engagementSeenClick.ts"),
      "utf8"
    );
    expect(edgeClick).toContain("isCreditAdClickEdge");
    expect(edgeClick).toContain("AD_CREDIT_UNMONETIZED_ONLY");

    const adminRoute = fs.readFileSync(
      path.resolve(process.cwd(), "app/api/admin/ad-credits/route.ts"),
      "utf8"
    );
    expect(adminRoute).toContain("resolve_user_emails_by_usernames");
    expect(adminRoute).toContain("deactivate_ad_credit_program");
    expect(adminRoute).toContain('from("addscompleted")');
  });

  it("does not cache legacy 8-arg all-users RPC fallback under unmonetizedOnly cache key", async () => {
    let calls = 0;
    const mockClient = {
      rpc: vi.fn(async (_name: string, params: Record<string, unknown>) => {
        calls += 1;
        if ("p_unmonetized_only" in params) {
          return { data: null, error: { code: "PGRST202", message: "could not find p_unmonetized_only" } };
        }
        return { data: { available: true, global_users: 1000, country_users: 800, strict_users: 600 }, error: null };
      }),
    };
    await assessAdDeliveryCapacity(mockClient, {
      requestedImpressions: 500,
      userFrequencyCap: 2,
      campaignDays: 3,
      country: "Ghana",
      unmonetizedOnly: true,
    });
    await assessAdDeliveryCapacity(mockClient, {
      requestedImpressions: 500,
      userFrequencyCap: 2,
      campaignDays: 3,
      country: "Ghana",
      unmonetizedOnly: true,
    });
    // Because legacy fallback wasn't cached, second call retries the 9-arg RPC (4 calls total, not 2)
    expect(calls).toBe(4);
  });

  it("caches positive/negative ad credits with ad_credit:epoch, single-key CROSSSLOT safety, jittered/expiry-capped TTL, singleflight abort, and fail-open", async () => {
    const store = new Map<string, string>();
    const setTtls = new Map<string, number>();
    const ops: Array<{ op: string; key: string }> = [];
    let redisReady = true;
    let throwOnGet = false;

    vi.resetModules();
    vi.doMock("../redis", () => {
      const conn = {
        get: vi.fn(async (key: string) => {
          ops.push({ op: "GET", key });
          if (throwOnGet) throw new Error("Simulated Redis blip");
          return store.has(key) ? store.get(key)! : null;
        }),
        set: vi.fn(async (key: string, val: string, _ex?: string, ttl?: number) => {
          ops.push({ op: "SET", key });
          store.set(key, val);
          if (typeof ttl === "number") setTtls.set(key, ttl);
          return "OK";
        }),
        del: vi.fn(async (key: string) => {
          ops.push({ op: "DEL", key });
          store.delete(key);
          return 1;
        }),
        incr: vi.fn(async (key: string) => {
          ops.push({ op: "INCR", key });
          const next = Number(store.get(key) || "0") + 1;
          store.set(key, String(next));
          return next;
        }),
      };
      return {
        default: conn,
        redisConnection: conn,
        isRedisReady: () => redisReady,
      };
    });

    const cache = await import("../ads/adCreditCache");
    cache.__resetAdCreditCacheForTests();

    // 1. Negative caching: { credit: null } cached and served without hitting loader again
    let loadCount = 0;
    const neg1 = await cache.getOrLoadCachedUserAdCredit("none@example.com", async () => {
      loadCount += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    const neg2 = await cache.getOrLoadCachedUserAdCredit("none@example.com", async () => {
      loadCount += 1;
      return { cacheable: true, payload: { credit: { id: "should-not-run" }, reachSummary: null } };
    });
    expect(loadCount).toBe(1);
    expect(neg1.fromCache).toBe(false);
    expect(neg2.fromCache).toBe(true);
    expect(neg2.fromCache && neg2.payload.credit).toBeNull();
    const negTtl = setTtls.get("ad_credit:active:none@example.com") ?? 0;
    expect(negTtl).toBeGreaterThanOrEqual(30);
    expect(negTtl).toBeLessThanOrEqual(45);
    // Only single-key GETs (CROSSSLOT-safe)
    expect(ops.every((o) => !o.op.includes("MGET"))).toBe(true);

    // 2. Non-cacheable DB errors are never cached
    let errLoads = 0;
    await cache.getOrLoadCachedUserAdCredit("err@example.com", async () => {
      errLoads += 1;
      return { cacheable: false, value: "DB_ERR" as const };
    });
    const errRes2 = await cache.getOrLoadCachedUserAdCredit("err@example.com", async () => {
      errLoads += 1;
      return { cacheable: false, value: "DB_ERR" as const };
    });
    expect(errLoads).toBe(2);
    expect(errRes2.fromCache).toBe(false);

    // 3. Positive cache hit + TTL capped by credit.expires_at
    const soonIso = new Date(Date.now() + 12_000).toISOString();
    let posLoads = 0;
    await cache.getOrLoadCachedUserAdCredit("alice@example.com", async () => {
      posLoads += 1;
      return {
        cacheable: true,
        payload: {
          credit: { id: "c-1", status: "available", expires_at: soonIso },
          reachSummary: {
            totalAttentions: 500,
            frequencyCap: 2,
            campaignDays: 3,
            estimatedUniqueReach: 250,
            dailyAttentionPace: 167,
            perUserDailyPace: 1,
          },
        },
      };
    });
    const posTtl = setTtls.get("ad_credit:active:alice@example.com") ?? 999;
    expect(posTtl).toBeGreaterThan(0);
    expect(posTtl).toBeLessThanOrEqual(12);

    const posHit = await cache.getOrLoadCachedUserAdCredit("alice@example.com", async () => {
      posLoads += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    expect(posLoads).toBe(1);
    expect(posHit.fromCache).toBe(true);

    // 4. Cross-runtime DEL (Redis returns null even though L1 still holds alice): must miss and reload
    store.delete("ad_credit:active:alice@example.com");
    const afterRemoteDel = await cache.getOrLoadCachedUserAdCredit("alice@example.com", async () => {
      posLoads += 1;
      return { cacheable: true, payload: { credit: { id: "c-2", status: "available" }, reachSummary: null } };
    });
    expect(posLoads).toBe(2);
    expect(afterRemoteDel.fromCache).toBe(false);

    // 5. O(1) global epoch bump invalidates active-credit users while re-stamping credit===null users with 0 DB hits
    await cache.bumpAdCreditEpoch();
    expect(store.get("ad_credit:epoch")).toBe("1");
    expect(store.get("ad_credit:active_programs_count")).toBe("0");
    // none@example.com had credit===null -> 0 DB hits, re-stamped cleanly to epoch "1"
    const afterEpochBumpNull = await cache.getOrLoadCachedUserAdCredit("none@example.com", async () => {
      loadCount += 1;
      return { cacheable: true, payload: { credit: { id: "should-not-run" }, reachSummary: null } };
    });
    expect(loadCount).toBe(1);
    expect(afterEpochBumpNull.fromCache).toBe(true);
    expect(afterEpochBumpNull.fromCache && afterEpochBumpNull.payload.credit).toBeNull();
    expect(JSON.parse(store.get("ad_credit:active:none@example.com")!).v).toBe("1");
    // alice@example.com had an active credit -> MUST reload from DB after reset_all
    store.set(
      "ad_credit:active:alice@example.com",
      JSON.stringify({ v: "0", p: "0", u: "0", c: { id: "c-2", status: "available" }, r: null, e: Date.now() })
    );
    const afterEpochBumpActive = await cache.getOrLoadCachedUserAdCredit("alice@example.com", async () => {
      posLoads += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    expect(posLoads).toBe(3);
    expect(afterEpochBumpActive.fromCache).toBe(false);
    expect(JSON.parse(store.get("ad_credit:active:alice@example.com")!).v).toBe("1");

    // 6. Expired credit stored in Redis is rejected immediately and never served
    store.set(
      "ad_credit:active:expired@example.com",
      JSON.stringify({
        v: "1",
        c: { id: "old", expires_at: new Date(Date.now() - 5000).toISOString() },
        r: null,
        e: Date.now(),
      })
    );
    let expLoads = 0;
    const expRes = await cache.getOrLoadCachedUserAdCredit("expired@example.com", async () => {
      expLoads += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    expect(expLoads).toBe(1);
    expect(expRes.fromCache).toBe(false);

    // 7. Singleflight coalesces concurrent calls + invalidateCachedUserAdCredit aborts stale write
    let sfLoads = 0;
    let releaseLoader!: () => void;
    let markLoaderStarted!: () => void;
    const loaderStarted = new Promise<void>((resolve) => {
      markLoaderStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseLoader = resolve;
    });
    const p1 = cache.getOrLoadCachedUserAdCredit("race@example.com", async () => {
      sfLoads += 1;
      markLoaderStarted();
      await gate;
      return { cacheable: true, payload: { credit: { id: "stale" }, reachSummary: null } };
    });
    const p2 = cache.getOrLoadCachedUserAdCredit("race@example.com", async () => {
      sfLoads += 1;
      return { cacheable: true, payload: { credit: { id: "dup" }, reachSummary: null } };
    });
    await loaderStarted;
    expect(sfLoads).toBe(1);
    await cache.invalidateCachedUserAdCredit("race@example.com");
    releaseLoader();
    await Promise.all([p1, p2]);
    // Because invalidate aborted the in-flight entry, stale payload must NOT be written back
    expect(store.has("ad_credit:active:race@example.com")).toBe(false);

    // 8. Redis unavailable falls back to bounded L1 and still respects per-user invalidation
    redisReady = false;
    let l1Loads = 0;
    await cache.getOrLoadCachedUserAdCredit("offline@example.com", async () => {
      l1Loads += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    const l1Hit = await cache.getOrLoadCachedUserAdCredit("offline@example.com", async () => {
      l1Loads += 1;
      return { cacheable: true, payload: { credit: { id: "new" }, reachSummary: null } };
    });
    expect(l1Loads).toBe(1);
    expect(l1Hit.fromCache).toBe(true);
    await cache.invalidateCachedUserAdCredit("offline@example.com");
    const afterL1Inv = await cache.getOrLoadCachedUserAdCredit("offline@example.com", async () => {
      l1Loads += 1;
      return { cacheable: true, payload: { credit: { id: "fresh" }, reachSummary: null } };
    });
    expect(l1Loads).toBe(2);
    expect(afterL1Inv.fromCache).toBe(false);

    // 9. Mid-flight Redis throw fails open to loader cleanly without crashing
    redisReady = true;
    throwOnGet = true;
    let blipLoads = 0;
    const blipRes = await cache.getOrLoadCachedUserAdCredit("blip@example.com", async () => {
      blipLoads += 1;
      return { cacheable: true, payload: { credit: { id: "from-db" }, reachSummary: null } };
    });
    expect(blipLoads).toBe(1);
    expect(blipRes.fromCache).toBe(false);
    expect(!blipRes.fromCache && blipRes.cacheable && blipRes.payload.credit?.id).toBe("from-db");

    vi.doUnmock("../redis");
    vi.resetModules();
  });

  it("Edge adCreditCache shares wire format with Web and fails open when Upstash is unavailable", async () => {
    const ts = await import("typescript");
    const edgeCachePath = path.resolve(process.cwd(), "supabase/functions/_shared/adCreditCache.ts");
    const src = fs.readFileSync(edgeCachePath, "utf8");
    const { outputText } = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
      fileName: edgeCachePath,
    });

    const store = new Map<string, string>();
    let upstashOnline = true;
    const sentCommands: Array<Array<string | number>> = [];

    const mockRateLimit = {
      upstashPipeline: async (cmds: Array<Array<string | number>>) => {
        if (!upstashOnline) return null;
        sentCommands.push(...cmds);
        return cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "GET") {
            const k = String(cmd[1]);
            return { result: store.has(k) ? store.get(k)! : null };
          }
          if (op === "SET") {
            store.set(String(cmd[1]), String(cmd[2]));
            return { result: "OK" };
          }
          if (op === "DEL") {
            store.delete(String(cmd[1]));
            return { result: 1 };
          }
          return { result: null };
        });
      },
    };

    const mod: { exports: any } = { exports: {} };
    const fn = new Function("exports", "require", "module", outputText);
    fn(mod.exports, (id: string) => {
      if (id === "./rateLimit.ts") return mockRateLimit;
      throw new Error(`Unexpected import: ${id}`);
    }, mod);

    const edgeCache = mod.exports;
    edgeCache.__resetAdCreditCacheEdgeForTests();

    // Reads entry written in Web wire format at epoch 2
    store.set("ad_credit:epoch", "2");
    store.set(
      "ad_credit:active:edge@example.com",
      JSON.stringify({ v: "2", c: { id: "web-written" }, r: null, e: Date.now() })
    );
    let dbCalls = 0;
    const hit = await edgeCache.getOrLoadCachedUserAdCreditEdge("edge@example.com", async () => {
      dbCalls += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    expect(dbCalls).toBe(0);
    expect(hit.fromCache).toBe(true);
    expect(hit.payload.credit.id).toBe("web-written");

    // Epoch bump from Web invalidates Edge read immediately
    store.set("ad_credit:epoch", "3");
    const miss = await edgeCache.getOrLoadCachedUserAdCreditEdge("edge@example.com", async () => {
      dbCalls += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    expect(dbCalls).toBe(1);
    expect(miss.fromCache).toBe(false);
    expect(JSON.parse(store.get("ad_credit:active:edge@example.com")!).v).toBe("3");

    // Edge invalidate sends DEL and clears key
    await edgeCache.invalidateUserAdCreditEdge("edge@example.com");
    expect(store.has("ad_credit:active:edge@example.com")).toBe(false);
    expect(sentCommands.some((c) => c[0] === "DEL" && c[1] === "ad_credit:active:edge@example.com")).toBe(true);

    // Upstash offline: fails open to loader + bounded L1 fallback without throwing
    upstashOnline = false;
    let offlineCalls = 0;
    await edgeCache.getOrLoadCachedUserAdCreditEdge("down@example.com", async () => {
      offlineCalls += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    const offlineHit = await edgeCache.getOrLoadCachedUserAdCreditEdge("down@example.com", async () => {
      offlineCalls += 1;
      return { cacheable: true, payload: { credit: { id: "x" }, reachSummary: null } };
    });
    expect(offlineCalls).toBe(1);
    expect(offlineHit.fromCache).toBe(true);

    // Wire-up checks across routes and Edge handlers
    const webRoute = fs.readFileSync(path.resolve(process.cwd(), "app/api/ad-credits/route.ts"), "utf8");
    expect(webRoute).toContain("getOrLoadCachedUserAdCredit");
    expect(webRoute).toContain("invalidateCachedUserAdCredit");

    const adminRoute = fs.readFileSync(path.resolve(process.cwd(), "app/api/admin/ad-credits/route.ts"), "utf8");
    expect((adminRoute.match(/bumpAdCreditEpoch/g) || []).length).toBe(2); // 1 import + reset_all
    expect((adminRoute.match(/bumpAdCreditProgramEpoch/g) || []).length).toBe(3); // 1 import + issue_program + deactivate_program
    expect(adminRoute).toContain("invalidateCachedUserAdCredit");
    expect(adminRoute).toContain("delRes?.error");

    const profileRoute = fs.readFileSync(path.resolve(process.cwd(), "app/api/profile/route.ts"), "utf8");
    expect(profileRoute).toContain("invalidateCachedUserAdCredit");

    const dashProfile = fs.readFileSync(path.resolve(process.cwd(), "lib/dashboard/dashboardAccountAndProfile.ts"), "utf8");
    expect(dashProfile).toContain("invalidateCachedUserAdCredit");

    const edgeCredit = fs.readFileSync(path.resolve(process.cwd(), "supabase/functions/campaigns-action/adCredits.ts"), "utf8");
    expect(edgeCredit).toContain("getOrLoadCachedUserAdCreditEdge");
    expect(edgeCredit).toContain("invalidateUserAdCreditEdge");

    const edgeProfile = fs.readFileSync(path.resolve(process.cwd(), "supabase/functions/user-action/profileRead.ts"), "utf8");
    expect(edgeProfile).toContain("invalidateUserAdCreditEdge");
  });

  it("blocks cross-isolate stale writes via ad_credit:ver, remote epoch bumps, and mid-flight disconnects (Web & Edge)", async () => {
    const store = new Map<string, string>();
    const expMap = new Map<string, number>();
    let redisReady = true;
    let disconnectMidFlight = false;

    vi.resetModules();
    vi.doMock("../redis", () => {
      const conn = {
        get: vi.fn(async (key: string) => {
          if (disconnectMidFlight) {
            redisReady = false;
            return null;
          }
          return store.has(key) ? store.get(key)! : null;
        }),
        set: vi.fn(async (key: string, val: string) => {
          store.set(key, val);
          return "OK";
        }),
        del: vi.fn(async (key: string) => {
          store.delete(key);
          return 1;
        }),
        incr: vi.fn(async (key: string) => {
          const next = Number(store.get(key) || "0") + 1;
          store.set(key, String(next));
          return next;
        }),
        expire: vi.fn(async (key: string, sec: number) => {
          expMap.set(key, sec);
          return 1;
        }),
      };
      return {
        default: conn,
        redisConnection: conn,
        isRedisReady: () => redisReady,
      };
    });

    const cache = await import("../ads/adCreditCache");
    cache.__resetAdCreditCacheForTests();

    // 1. Cross-isolate race: GET misses at ver=0, remote invalidate bumps ver->1 & deletes key,
    //    GET finishes with stale value -> stored with u:"0", next GET sees ver="1" and MUST miss.
    store.set("ad_credit:epoch", "5");
    let releaseSlow!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => { markStarted = r; });
    const slowGate = new Promise<void>((r) => { releaseSlow = r; });

    const slowGet = cache.getOrLoadCachedUserAdCredit("xrace@example.com", async () => {
      markStarted();
      await slowGate;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    await started;

    // Simulate Isolate B issuing a credit (DEL + INCR ver + EXPIRE 300)
    store.delete("ad_credit:active:xrace@example.com");
    store.set("ad_credit:ver:xrace@example.com", "1");
    releaseSlow();
    await slowGet;

    const afterCrossRace = await cache.getOrLoadCachedUserAdCredit("xrace@example.com", async () => ({
      cacheable: true,
      payload: { credit: { id: "fresh-after-issue" }, reachSummary: null },
    }));
    expect(afterCrossRace.fromCache).toBe(false);
    expect(!afterCrossRace.fromCache && afterCrossRace.cacheable && afterCrossRace.payload.credit?.id).toBe(
      "fresh-after-issue"
    );
    expect(JSON.parse(store.get("ad_credit:active:xrace@example.com")!).u).toBe("1");

    // Local invalidate sets EXPIRE 300 on ver key
    await cache.invalidateCachedUserAdCredit("xrace@example.com");
    expect(store.get("ad_credit:ver:xrace@example.com")).toBe("2");
    expect(expMap.get("ad_credit:ver:xrace@example.com")).toBe(300);

    // 2. Remote epoch bump while in-flight GET is running on same isolate:
    //    stale epoch=5 loader must NOT overwrite L1/Redis after Isolate A observes epoch=6.
    let releaseOld!: () => void;
    let markOldStarted!: () => void;
    const oldStarted = new Promise<void>((r) => { markOldStarted = r; });
    const oldGate = new Promise<void>((r) => { releaseOld = r; });
    const oldRead = cache.getOrLoadCachedUserAdCredit("stale-ep@example.com", async () => {
      markOldStarted();
      await oldGate;
      return { cacheable: true, payload: { credit: { id: "old-ep5" }, reachSummary: null } };
    });
    await oldStarted;

    store.set("ad_credit:epoch", "6");
    await cache.getOrLoadCachedUserAdCredit("other@example.com", async () => ({
      cacheable: true,
      payload: { credit: null, reachSummary: null },
    }));
    releaseOld();
    await oldRead;
    expect(store.has("ad_credit:active:stale-ep@example.com")).toBe(false);

    // Going offline must NOT serve stale epoch=5 L1 entry
    redisReady = false;
    const offlineRead = await cache.getOrLoadCachedUserAdCredit("stale-ep@example.com", async () => ({
      cacheable: true,
      payload: { credit: { id: "fresh-ep6" }, reachSummary: null },
    }));
    expect(offlineRead.fromCache).toBe(false);
    expect(!offlineRead.fromCache && offlineRead.cacheable && offlineRead.payload.credit?.id).toBe(
      "fresh-ep6"
    );

    // 3. Mid-flight silent proxy disconnect returning null while !isRedisReady():
    //    must NOT regress lastSeenRedisEpoch to "0" or write bogus v:"0" entry to Redis.
    redisReady = true;
    store.set("ad_credit:epoch", "6");
    await cache.getOrLoadCachedUserAdCredit("warm@example.com", async () => ({
      cacheable: true,
      payload: { credit: null, reachSummary: null },
    }));
    disconnectMidFlight = true;
    await cache.getOrLoadCachedUserAdCredit("blip2@example.com", async () => ({
      cacheable: true,
      payload: { credit: null, reachSummary: null },
    }));
    expect(store.has("ad_credit:active:blip2@example.com")).toBe(false);

    // 4. Edge adCreditCache cross-isolate ver protection + pipeline DEL/INCR/EXPIRE
    const ts = await import("typescript");
    const edgeCachePath = path.resolve(process.cwd(), "supabase/functions/_shared/adCreditCache.ts");
    const src = fs.readFileSync(edgeCachePath, "utf8");
    const { outputText } = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        esModuleInterop: true,
      },
      fileName: edgeCachePath,
    });
    const edgeStore = new Map<string, string>();
    const edgePipeCalls: Array<Array<Array<string | number>>> = [];
    const mockRl = {
      upstashPipeline: async (cmds: Array<Array<string | number>>) => {
        edgePipeCalls.push(cmds);
        return cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          const k = String(cmd[1]);
          if (op === "GET") return { result: edgeStore.has(k) ? edgeStore.get(k)! : null };
          if (op === "SET") {
            edgeStore.set(k, String(cmd[2]));
            return { result: "OK" };
          }
          if (op === "DEL") {
            edgeStore.delete(k);
            return { result: 1 };
          }
          if (op === "INCR") {
            const next = Number(edgeStore.get(k) || "0") + 1;
            edgeStore.set(k, String(next));
            return { result: next };
          }
          if (op === "EXPIRE") return { result: 1 };
          return { result: null };
        });
      },
    };
    const mod: { exports: any } = { exports: {} };
    new Function("exports", "require", "module", outputText)(
      mod.exports,
      (id: string) => {
        if (id === "./rateLimit.ts") return mockRl;
        throw new Error(`Unexpected import: ${id}`);
      },
      mod
    );
    const edgeCache = mod.exports;
    edgeCache.__resetAdCreditCacheEdgeForTests();
    edgeStore.set("ad_credit:epoch", "2");
    edgeStore.set("ad_credit:ver:u@example.com", "3");
    edgeStore.set(
      "ad_credit:active:u@example.com",
      JSON.stringify({ v: "2", u: "2", c: { id: "stale-ver" }, r: null, e: Date.now() })
    );
    const edgeMiss = await edgeCache.getOrLoadCachedUserAdCreditEdge("u@example.com", async () => ({
      cacheable: true,
      payload: { credit: { id: "fresh-ver" }, reachSummary: null },
    }));
    expect(edgeMiss.fromCache).toBe(false);
    expect(edgeMiss.payload.credit.id).toBe("fresh-ver");
    expect(JSON.parse(edgeStore.get("ad_credit:active:u@example.com")!).u).toBe("3");

    await edgeCache.invalidateUserAdCreditEdge("u@example.com");
    expect(edgeStore.get("ad_credit:ver:u@example.com")).toBe("4");
    expect(edgePipeCalls.some((batch) =>
      batch.length === 3 &&
      batch[0][0] === "DEL" &&
      batch[1][0] === "INCR" &&
      batch[2][0] === "EXPIRE" &&
      batch[2][2] === 300
    )).toBe(true);

    vi.doUnmock("../redis");
    vi.resetModules();
  });

  it("handles /api/ad-credits GET/POST, /api/admin/ad-credits actions, and Edge x-idempotency-key forwarding", async () => {
    const { NextRequest } = await import("next/server");
    const invalidateCachedUserAdCredit = vi.fn(async () => {});
    const bumpAdCreditEpoch = vi.fn(async () => {});
    const bumpAdCreditProgramEpoch = vi.fn(async () => {});
    const invalidateGlobalAnnouncementsCaches = vi.fn(async () => {});
    const invalidateUserNotificationCaches = vi.fn(async () => {});
    const invalidateCachedUserCampaigns = vi.fn(async () => {});
    const checkRateLimit = vi.fn(async () => ({ allowed: true }));
    let rpcHandler = vi.fn(async (_fn: string, _args: any): Promise<any> => ({ data: { credit: null }, error: null }));
    let fromHandler = vi.fn((_table: string): any => ({}));

    vi.resetModules();
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { rpc: (...a: any[]) => (rpcHandler as any)(...a), from: (...a: any[]) => (fromHandler as any)(...a) },
      supabaseAdmin: { rpc: (...a: any[]) => (rpcHandler as any)(...a), from: (...a: any[]) => (fromHandler as any)(...a) },
    }));
    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@example.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedUserCampaigns,
    }));
    vi.doMock("@/lib/notifications/notificationCache", () => ({
      invalidateGlobalAnnouncementsCaches,
      invalidateUserNotificationCaches,
    }));
    vi.doMock("@/lib/security/adminRbac", () => ({
      requireAdminAccess: vi.fn(async () => ({ admin: { email: "admin@example.com" }, response: null })),
    }));
    vi.doMock("@/lib/security/adminGuard", () => ({
      recordAdminAuditTrail: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/ads/adCreditCache", () => ({
      getOrLoadCachedUserAdCredit: async (_em: string, loader: any) => {
        const res = await loader();
        return res.cacheable
          ? { fromCache: false, cacheable: true, payload: res.payload }
          : { fromCache: false, cacheable: false, value: res.value };
      },
      invalidateCachedUserAdCredit,
      bumpAdCreditEpoch,
      bumpAdCreditProgramEpoch,
    }));

    // 1. /api/ad-credits GET uses CGNAT-safe IP limit (3000) + per-user limit (60) and handles PGRST202 / 500
    const adCreditsRoute = await import("../../app/api/ad-credits/route");
    rpcHandler = vi.fn(async () => ({ data: { credit: null }, error: null }));
    const g1 = await adCreditsRoute.GET(new NextRequest("http://localhost/api/ad-credits"));
    expect(g1.status).toBe(200);
    expect(await g1.json()).toEqual({ credit: null, reachSummary: null });
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ identifierPrefix: "ad_credits_get_ip", limit: 3000 })
    );
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        identifierPrefix: "ad_credits_get_user",
        identifier: "user@example.com",
        limit: 60,
      })
    );

    rpcHandler = vi.fn(async () => ({ data: null, error: { code: "PGRST202", message: "could not find" } }));
    const gMissing = await adCreditsRoute.GET(new NextRequest("http://localhost/api/ad-credits"));
    expect(gMissing.status).toBe(200);
    expect(await gMissing.json()).toEqual({ credit: null, reachSummary: null });

    rpcHandler = vi.fn(async () => ({ data: null, error: { code: "XX000", message: "boom" } }));
    const gErr = await adCreditsRoute.GET(new NextRequest("http://localhost/api/ad-credits"));
    expect(gErr.status).toBe(500);

    // 2. /api/ad-credits POST invalidates cache on success, stale code, and ambiguous RPC error
    const validCreditId = "11111111-1111-4111-8111-111111111111";
    fromHandler = vi.fn(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: { id: "u1", ad_account_status: "active", mutuals: [] },
            error: null,
          }),
        }),
      }),
    }));
    const makePost = () =>
      new NextRequest("http://localhost/api/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-idempotency-key": "idem-abc-123" },
        body: JSON.stringify({
          creditId: validCreditId,
          adData: { adType: "individual", adContent: "Hello world!" },
        }),
      });

    rpcHandler = vi.fn(async () => ({
      data: { success: true, adId: "ad-99", creditId: validCreditId, totalAttentions: 500, frequencyCap: 2, campaignDays: 3 },
      error: null,
    }));
    const pOk = await adCreditsRoute.POST(makePost());
    expect(pOk.status).toBe(200);
    expect(invalidateCachedUserAdCredit).toHaveBeenCalledWith("user@example.com");
    expect(invalidateCachedUserCampaigns).toHaveBeenCalledWith("user@example.com");

    invalidateCachedUserAdCredit.mockClear();
    rpcHandler = vi.fn(async () => ({ data: { success: false, code: "CREDIT_EXPIRED", error: "expired" }, error: null }));
    expect((await adCreditsRoute.POST(makePost())).status).toBe(409);
    expect(invalidateCachedUserAdCredit).toHaveBeenCalledWith("user@example.com");

    invalidateCachedUserAdCredit.mockClear();
    rpcHandler = vi.fn(async () => ({ data: null, error: { message: "connection terminated" } }));
    expect((await adCreditsRoute.POST(makePost())).status).toBe(400);
    expect(invalidateCachedUserAdCredit).toHaveBeenCalledWith("user@example.com");

    // 3. /api/admin/ad-credits POST actions: reset_all, issue_program, deactivate_program (UUID + BIGINT + error + missing), issue_specific (bulk & fallback)
    const adminRoute = await import("../../app/api/admin/ad-credits/route");
    const makeAdminPost = (body: Record<string, unknown>) =>
      new NextRequest("http://localhost/api/admin/ad-credits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    rpcHandler = vi.fn(async () => ({ data: { success: true, global_reset_epoch: 3, global_reset_at: "2026-12-29T00:00:00Z" }, error: null }));
    expect((await adminRoute.POST(makeAdminPost({ action: "reset_all" }))).status).toBe(200);
    expect(bumpAdCreditEpoch).toHaveBeenCalledTimes(1);
    expect(invalidateGlobalAnnouncementsCaches).toHaveBeenCalledTimes(1);

    bumpAdCreditEpoch.mockClear();
    bumpAdCreditProgramEpoch.mockClear();
    invalidateGlobalAnnouncementsCaches.mockClear();
    rpcHandler = vi.fn(async () => ({ data: { success: true, program: { id: "p1" }, announcementId: "42" }, error: null }));
    expect(
      (await adminRoute.POST(makeAdminPost({ action: "issue_program", targetType: "all_users", totalAttentions: 500, frequencyCap: 2, campaignDays: 3 }))).status
    ).toBe(200);
    expect(bumpAdCreditEpoch).not.toHaveBeenCalled();
    expect(bumpAdCreditProgramEpoch).toHaveBeenCalledTimes(1);
    expect(invalidateGlobalAnnouncementsCaches).toHaveBeenCalledTimes(1);

    // deactivate_program with BIGINT string announcement_id -> passes exact string (no Number() coercion)
    const deletedAnnIds: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const progId = "22222222-2222-4222-8222-222222222222";
    let annDelErr: any = null;
    let mockUpdatedProg: any = { id: progId, announcement_id: "9007199254740993", target_type: "all_users" };
    fromHandler = vi.fn((table: string) => {
      if (table === "ad_credit_programs") {
        return {
          update: () => ({
            eq: () => ({
              select: () => ({
                maybeSingle: async () => ({ data: mockUpdatedProg, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "global_announcements") {
        return {
          delete: () => ({
            eq: async (_col: string, val: string) => {
              deletedAnnIds.push(val);
              return { error: annDelErr };
            },
          }),
        };
      }
      return {};
    });

    bumpAdCreditEpoch.mockClear();
    bumpAdCreditProgramEpoch.mockClear();
    expect((await adminRoute.POST(makeAdminPost({ action: "deactivate_program", programId: progId }))).status).toBe(200);
    expect(deletedAnnIds).toEqual(["9007199254740993"]);
    expect(bumpAdCreditEpoch).not.toHaveBeenCalled();
    expect(bumpAdCreditProgramEpoch).toHaveBeenCalledTimes(1);

    // PostgREST error on announcement delete is logged, UUID string passed untouched
    annDelErr = { message: "rls denied" };
    mockUpdatedProg = { id: progId, announcement_id: "33333333-3333-4333-8333-333333333333", target_type: "unmonetized_users" };
    expect((await adminRoute.POST(makeAdminPost({ action: "deactivate_program", programId: progId }))).status).toBe(200);
    expect(deletedAnnIds[1]).toBe("33333333-3333-4333-8333-333333333333");
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();

    // Nonexistent program (!updatedProg) does NOT bump global or program epoch
    bumpAdCreditEpoch.mockClear();
    bumpAdCreditProgramEpoch.mockClear();
    mockUpdatedProg = null;
    expect((await adminRoute.POST(makeAdminPost({ action: "deactivate_program", programId: progId }))).status).toBe(200);
    expect(bumpAdCreditEpoch).not.toHaveBeenCalled();
    expect(bumpAdCreditProgramEpoch).not.toHaveBeenCalled();

    // issue_specific bulk path invalidates affected users
    invalidateCachedUserAdCredit.mockClear();
    invalidateUserNotificationCaches.mockClear();
    rpcHandler = vi.fn(async (name: string) => {
      if (name === "issue_specific_user_ad_credits_bulk_atomic") {
        return { data: { success: true, issuedCount: 2, skippedCount: 0, issuedEmails: ["a@example.com", "b@example.com"] }, error: null };
      }
      return { data: null, error: null };
    });
    expect(
      (await adminRoute.POST(makeAdminPost({ action: "issue_specific", targetEmails: "a@example.com, b@example.com", totalAttentions: 500, frequencyCap: 2, campaignDays: 3 }))).status
    ).toBe(200);
    expect(invalidateCachedUserAdCredit).toHaveBeenCalledWith("a@example.com");
    expect(invalidateCachedUserAdCredit).toHaveBeenCalledWith("b@example.com");

    // issue_specific fallback path invalidates affected users
    invalidateCachedUserAdCredit.mockClear();
    rpcHandler = vi.fn(async (name: string) => {
      if (name === "issue_specific_user_ad_credits_bulk_atomic") {
        return { data: null, error: { code: "PGRST202", message: "missing" } };
      }
      return { data: { success: true, deduplicated: false }, error: null };
    });
    expect(
      (await adminRoute.POST(makeAdminPost({ action: "issue_specific", targetEmails: "c@example.com", totalAttentions: 500, frequencyCap: 2, campaignDays: 3 }))).status
    ).toBe(200);
    expect(invalidateCachedUserAdCredit).toHaveBeenCalledWith("c@example.com");

    // 4. Edge campaigns-action/index.ts forwards x-idempotency-key header on submit_ad_credit_ad
    const idxSrc = fs.readFileSync(
      path.resolve(process.cwd(), "supabase/functions/campaigns-action/index.ts"),
      "utf8"
    );
    const submitBlock = idxSrc.slice(idxSrc.indexOf('if (action === "submit_ad_credit_ad")'));
    expect(submitBlock).toContain('req.headers.get("x-idempotency-key")');
    expect(submitBlock).toContain("idempotencyKey: headerIdemKey");

    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/edgeRateLimit");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/notifications/notificationCache");
    vi.doUnmock("@/lib/security/adminRbac");
    vi.doUnmock("@/lib/security/adminGuard");
    vi.doUnmock("@/lib/ads/adCreditCache");
    vi.resetModules();
  });

  it("validates 20261229150000 scalability migration (prev_last_active_at, bounded shard quotas, reset notice)", () => {
    const sqlPath = path.resolve(
      process.cwd(),
      "supabase/migrations/20261229150000_ad_credits_scale_and_guards.sql"
    );
    const sql = fs.readFileSync(sqlPath, "utf8");
    expect(sql).not.toMatch(/\bILIKE\b/i);
    expect(sql).toContain("prev_last_active_at");
    expect(sql).toContain("prev_last_active_captured_at");
    expect(sql).toContain("trg_preserve_prev_last_active_at");
    expect(sql).toContain("INTERVAL '24 hours'");
    expect(sql).toContain("v_prog.filter_params->>'country'");
    expect(sql).toContain("slot_quota");
    expect(sql).toContain("consumed_total");
    expect(sql).toContain("credit_shards_initialized");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("Ad Credits Reset");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public._preserve_prev_last_active_at()");
    expect(sql).toContain("GRANT EXECUTE ON FUNCTION public.reset_all_ad_credits_atomic");
    // Ensure migration actually commits and reloads PostgREST schema
    expect(sql).toContain("NOTIFY pgrst, 'reload schema';");
    expect(sql.trim().endsWith("COMMIT;")).toBe(true);
    // Longer inactivity gaps stay preserved within 7-day window instead of being clobbered after 24h
    expect(sql).toContain("(NEW.last_active_at - OLD.prev_last_active_captured_at) > INTERVAL '7 days'");
    expect(sql).toContain("OLD.prev_last_active_captured_at - OLD.prev_last_active_at");
    // Once shards are initialized, even p_use_shards=FALSE must use the shard budget
    expect(sql).toContain("OR v_ad.credit_shards_initialized");
    // Repeated resets replace prior reset announcement instead of stacking duplicates
    expect(sql).toContain("DELETE FROM public.global_announcements\n    WHERE title = 'Ad Credits Reset' AND target = 'all';");
  });

  it("avoids miss-wave storms on program epoch bumps via active-credit retention, stagger window, and zero-program shortcut", async () => {
    const store = new Map<string, string>();
    vi.resetModules();
    vi.doMock("../redis", () => {
      const conn = {
        get: vi.fn(async (key: string) => (store.has(key) ? store.get(key)! : null)),
        set: vi.fn(async (key: string, val: string) => {
          store.set(key, val);
          return "OK";
        }),
        del: vi.fn(async (key: string) => {
          store.delete(key);
          return 1;
        }),
        incr: vi.fn(async (key: string) => {
          const next = Number(store.get(key) || "0") + 1;
          store.set(key, String(next));
          return next;
        }),
      };
      return { default: conn, redisConnection: conn, isRedisReady: () => true };
    });

    const cache = await import("../ads/adCreditCache");
    cache.__resetAdCreditCacheForTests();
    store.set("ad_credit:epoch", "0");
    store.set("ad_credit:prog_epoch", `1:${Date.now()}`);

    // 1. User who already holds an active credit MUST NOT hit DB on program epoch bump
    store.set(
      "ad_credit:active:holder@example.com",
      JSON.stringify({ v: "0", p: "1", u: "0", c: { id: "c-keep", status: "available" }, r: null, e: Date.now() })
    );
    await cache.bumpAdCreditProgramEpoch(2);
    let holderLoads = 0;
    const holderRes = await cache.getOrLoadCachedUserAdCredit("holder@example.com", async () => {
      holderLoads += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    expect(holderLoads).toBe(0);
    expect(holderRes.fromCache).toBe(true);
    expect(holderRes.fromCache && holderRes.payload.credit?.id).toBe("c-keep");

    // 2. Null user during fresh stagger window MUST stay cached (0 DB spike right at t=0)
    let targetEmail = "";
    for (let i = 0; i < 100; i++) {
      const candidate = `user${i}@example.com`;
      if (cache.getUserAdCreditStaggerMs(candidate) > 5000) {
        targetEmail = candidate;
        break;
      }
    }
    expect(targetEmail).not.toBe("");
    store.set(
      `ad_credit:active:${targetEmail}`,
      JSON.stringify({ v: "0", p: "1", u: "0", c: null, r: null, e: Date.now() })
    );
    let nullLoads = 0;
    const staggeredRes = await cache.getOrLoadCachedUserAdCredit(targetEmail, async () => {
      nullLoads += 1;
      return { cacheable: true, payload: { credit: { id: "new" }, reachSummary: null } };
    });
    expect(nullLoads).toBe(0);
    expect(staggeredRes.fromCache).toBe(true);

    // 3. After stagger window expires, if active_programs_count === 0, STILL 0 DB queries (re-stamped in Redis)
    store.set("ad_credit:prog_epoch", `3:${Date.now() - 60_000}`);
    store.set("ad_credit:active_programs_count", "0");
    const zeroProgRes = await cache.getOrLoadCachedUserAdCredit(targetEmail, async () => {
      nullLoads += 1;
      return { cacheable: true, payload: { credit: { id: "never" }, reachSummary: null } };
    });
    expect(nullLoads).toBe(0);
    expect(zeroProgRes.fromCache).toBe(true);
    expect(JSON.parse(store.get(`ad_credit:active:${targetEmail}`)!).p).toBe("3");

    // 4. After stagger window expires with active programs > 0, reloads once cleanly
    store.set("ad_credit:prog_epoch", `4:${Date.now() - 60_000}`);
    store.set("ad_credit:active_programs_count", "2");
    const reloadRes = await cache.getOrLoadCachedUserAdCredit(targetEmail, async () => {
      nullLoads += 1;
      return { cacheable: true, payload: { credit: { id: "prog-4" }, reachSummary: null } };
    });
    expect(nullLoads).toBe(1);
    expect(reloadRes.fromCache).toBe(false);
    expect(!reloadRes.fromCache && reloadRes.cacheable && reloadRes.payload.credit?.id).toBe("prog-4");

    // 5. Concurrent program epoch bumps use atomic INCR on ad_credit:prog_seq
    const incrBefore = Number(store.get("ad_credit:prog_seq") || "0");
    await Promise.all([cache.bumpAdCreditProgramEpoch(2), cache.bumpAdCreditProgramEpoch(3)]);
    expect(Number(store.get("ad_credit:prog_seq") || "0")).toBe(incrBefore + 2);

    // 6. On global reset_all (ad_credit:epoch bump) with activeProgramsCount === 0:
    //    - credit === null users skip Postgres & re-stamp new epoch in Redis
    //    - credit !== null users STILL miss so their reset credit clears immediately
    store.set(
      "ad_credit:active:empty@example.com",
      JSON.stringify({ v: "0", p: "1", u: "0", c: null, r: null, e: Date.now() })
    );
    store.set(
      "ad_credit:active:hadcredit@example.com",
      JSON.stringify({ v: "0", p: "1", u: "0", c: { id: "c-old", status: "available" }, r: null, e: Date.now() })
    );
    await cache.bumpAdCreditEpoch();
    let emptyLoads = 0;
    const emptyAfterReset = await cache.getOrLoadCachedUserAdCredit("empty@example.com", async () => {
      emptyLoads += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    expect(emptyLoads).toBe(0);
    expect(emptyAfterReset.fromCache).toBe(true);
    expect(JSON.parse(store.get("ad_credit:active:empty@example.com")!).v).toBe(
      store.get("ad_credit:epoch")
    );
    let hadCreditLoads = 0;
    const hadAfterReset = await cache.getOrLoadCachedUserAdCredit("hadcredit@example.com", async () => {
      hadCreditLoads += 1;
      return { cacheable: true, payload: { credit: null, reachSummary: null } };
    });
    expect(hadCreditLoads).toBe(1);
    expect(hadAfterReset.fromCache).toBe(false);
    expect(!hadAfterReset.fromCache && hadAfterReset.cacheable && hadAfterReset.payload.credit).toBeNull();

    vi.doUnmock("../redis");
    vi.resetModules();
  });

  it("enforces no boost / no bid / no ad fund guards on ad credits across Web, Edge, and UI", () => {
    const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
    expect(read("app/api/campaigns/boost/route.ts")).toContain("AD_CREDIT_NO_BOOST");
    expect(read("supabase/functions/campaigns-action/manageBoostAndList.ts")).toContain("AD_CREDIT_NO_BOOST");
    expect(read("supabase/functions/_shared/paymentValidation.ts")).toContain("Ad-credit campaigns cannot be boosted");
    expect(read("app/api/payments/initialize/route.ts")).toContain("AD_CREDIT_NO_FUND");
    expect(read("app/api/payments/wallet-pay/route.ts")).toContain("AD_CREDIT_NO_FUND");
    expect(read("app/api/ad-credits/route.ts")).toContain("AD_CREDIT_NO_BID");
    expect(read("app/api/ad-credits/route.ts")).toContain("AD_CREDIT_NO_FUND");
    expect(read("supabase/functions/campaigns-action/adCredits.ts")).toContain("AD_CREDIT_NO_BID");
    expect(read("app/api/campaigns/submit/route.ts")).toContain("AD_CREDIT_IMMUTABLE");
    expect(read("supabase/functions/campaigns-action/manageAds.ts")).toContain("AD_CREDIT_IMMUTABLE");
    expect(read("components/MyAds/adUtils.ts")).toContain("Ad-credit campaigns cannot be boosted");
    expect(read("components/MyAds/MyAdCardFooter.tsx")).toContain("isUnsuccessful && !isAdCreditCampaign");
    expect(read("lib/ads/deliveryControl.ts")).toContain("Boolean(ad.is_ad_credit_campaign)");
    expect(read("app/api/payments/initialize/route.ts")).toContain("existingActiveAd?.is_ad_credit_campaign === true");
    expect(read("app/api/payments/wallet-pay/route.ts")).toContain("existingActiveAd?.is_ad_credit_campaign === true");
    expect(read("app/api/ad-credits/route.ts")).toContain("body.payment_method");
    expect(read("supabase/functions/campaigns-action/adCredits.ts")).toContain("body.payment_method");
    expect(read("components/Ad/Step4Summary.tsx")).toContain("Free Ad Credit Mode");
    expect(read("components/DashboardClient/page.tsx")).toContain("AdCreditQuickBanner");
    expect(read("components/DashboardClient/AdCreditQuickBanner.tsx")).toContain("paayh_ad_credit_changed");
  });

  it("computes unmonetized monetization progress banner state accurately with exact copy", async () => {
    const { getMonetizationProgressState } = await import(
      "../../components/Feed/MonetizationProgressBanner"
    );
    const s0 = getMonetizationProgressState({ clicks: 0, monetized: false });
    expect(s0.eligible).toBe(true);
    expect(s0.remaining).toBe(500);
    expect(s0.message).toBe("You have 500 clicks/seen to reach monetization. Almost there.");

    const s499 = getMonetizationProgressState({ clicks: 499, monetized: "false" });
    expect(s499.eligible).toBe(true);
    expect(s499.remaining).toBe(1);
    expect(s499.percent).toBe(100);
    expect(s499.message).toBe("You have 1 click/seen to reach monetization. Almost there.");

    expect(getMonetizationProgressState({ clicks: 500, monetized: false }).eligible).toBe(false);
    expect(getMonetizationProgressState({ clicks: 120, monetized: "true" }).eligible).toBe(false);
    expect(getMonetizationProgressState({ clicks: 120, monetized: false, isExempt: true }).eligible).toBe(false);
    expect(getMonetizationProgressState({ clicks: 120, monetized: false, hasCancelled: true }).eligible).toBe(false);
  });
});
