import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { computeCampaignBroadeningPlan } from "../targeting/broadeningPlan";
import { buildOrderedCandidateFeed } from "../feed/feedRankerAndInterleaver";
import {
  sanitizePublicFeedItems,
  getOpaquePublisherKey,
} from "../feed/publisherProfiles";
import { formatVersionedCacheKey, FEED_POOL_VERSION_KEY } from "../feed/categoryPoolKeys";

const ROOT = process.cwd();
const readRepoFile = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

describe("Platform Ad Bug Fixes, Custom Brand Name, Styles & Optimizations", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("1. Web & Edge broadening plans honor real user_frequency_cap and 1-365 campaign_days for platform ads", async () => {
    const edgeTargetingPath = "../../supabase/functions/_shared/targetingRank.ts";
    const edgeMod = (await import(/* @vite-ignore */ edgeTargetingPath)) as {
      computeCampaignBroadeningPlanEdge: (
        ad: Record<string, unknown>,
        nowMs?: number
      ) => {
        isUnpaidPlatform: boolean;
        baseUserCap: number;
        effectiveUserCap: number;
        dailyUserCap: number;
        minSpacingMs: number;
        isExpiredPlatformPost: boolean;
      };
    };
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    const dayMs = 86_400_000;

    for (const cap of [1, 3, 25, 1000]) {
      const ad = {
        id: `plat-cap-${cap}`,
        is_admin_post: true,
        cost_per_impression: 0,
        impressions: 5000,
        impression_count: 100,
        user_frequency_cap: cap,
        campaign_days: 10,
        created_at: new Date(now - 2 * dayMs).toISOString(),
      };
      const webPlan = computeCampaignBroadeningPlan(ad, now);
      const edgePlan = edgeMod.computeCampaignBroadeningPlanEdge(ad, now);

      expect(webPlan.isPlatformPost).toBe(true);
      expect(webPlan.baseUserCap).toBe(cap);
      expect(webPlan.effectiveUserCap).toBe(cap);
      expect(webPlan.maxPossibleUserCap).toBe(cap);
      expect(webPlan.dailyUserCap).toBe(Math.max(1, Math.ceil(cap / 10)));

      expect(edgePlan.isUnpaidPlatform).toBe(true);
      expect(edgePlan.baseUserCap).toBe(cap);
      expect(edgePlan.effectiveUserCap).toBe(cap);
      expect(edgePlan.dailyUserCap).toBe(webPlan.dailyUserCap);
      expect(edgePlan.minSpacingMs).toBe(webPlan.minSpacingMs);
    }

    // campaign_days > 90 must NOT expire at day 91
    const ad180Active = {
      id: "plat-180-active",
      is_admin_post: true,
      cost_per_impression: 0,
      impressions: 0,
      campaign_days: 180,
      user_frequency_cap: 2,
      created_at: new Date(now - 120 * dayMs).toISOString(),
    };
    expect(computeCampaignBroadeningPlan(ad180Active, now).isExpiredPlatformPost).toBe(false);
    expect(edgeMod.computeCampaignBroadeningPlanEdge(ad180Active, now).isExpiredPlatformPost).toBe(false);

    const ad365Active = {
      ...ad180Active,
      id: "plat-365-active",
      campaign_days: 365,
      created_at: new Date(now - 364 * dayMs).toISOString(),
    };
    expect(computeCampaignBroadeningPlan(ad365Active, now).isExpiredPlatformPost).toBe(false);
    expect(edgeMod.computeCampaignBroadeningPlanEdge(ad365Active, now).isExpiredPlatformPost).toBe(false);

    const ad365Expired = {
      ...ad365Active,
      id: "plat-365-expired",
      created_at: new Date(now - 366 * dayMs).toISOString(),
    };
    expect(computeCampaignBroadeningPlan(ad365Expired, now).isExpiredPlatformPost).toBe(true);
    expect(edgeMod.computeCampaignBroadeningPlanEdge(ad365Expired, now).isExpiredPlatformPost).toBe(true);

    // Null/unset cap defaults to 1 (no hardcoded 10)
    const adNullCap = {
      id: "plat-null-cap",
      is_admin_post: true,
      cost_per_impression: 0,
      impressions: 0,
      user_frequency_cap: null,
      campaign_days: 5,
      created_at: new Date(now - dayMs).toISOString(),
    };
    expect(computeCampaignBroadeningPlan(adNullCap, now).baseUserCap).toBe(1);
    expect(edgeMod.computeCampaignBroadeningPlanEdge(adNullCap, now).baseUserCap).toBe(1);
  });

  it("2. Feed ranker enforces cap/dailyCap/spacing on is_admin_post, skips seen:ads lockout, and skips impression exhaustion", () => {
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    const todayDate = new Date(now).toISOString().slice(0, 10);
    const viewer = { email: "viewer@example.com", country: "Nigeria", state: "Lagos" };

    // Platform ad with cap=3, campaign_days=3 -> dailyUserCap=1, minSpacingMs=24h
    // Also impression_count >= impressions must STILL serve (matches SQL RPCs & Edge)
    const platformAd = {
      id: "plat-ranker-1",
      user_email: "admin@paayh.com",
      ad_type: "business",
      ad_content: "Platform broadcast",
      targeting_all: true,
      is_admin_post: true,
      post_style: "branded",
      cost_per_impression: 0,
      impressions: 100,
      impression_count: 150,
      user_frequency_cap: 3,
      campaign_days: 3,
      created_at: new Date(now - 3600_000).toISOString(),
    };

    // Unseen -> eligible even though impression_count (150) >= impressions (100)
    const fresh = buildOrderedCandidateFeed({
      rawAds: [platformAd],
      viewerProfile: viewer,
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs: now,
    });
    expect(fresh.orderedCandidateAds.map((a) => a.id)).toEqual(["plat-ranker-1"]);

    // Seen 1 time today -> blocked by dailyUserCap=1
    const dailyCapped = buildOrderedCandidateFeed({
      rawAds: [platformAd],
      viewerProfile: viewer,
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map([
        [
          "plat-ranker-1",
          {
            view_count: 1,
            today_view_count: 1,
            last_viewed_at: new Date(now - 60_000).toISOString(),
          },
        ],
      ]),
      todayPacingMap: { "plat-ranker-1": "1" },
      todayDate,
      nowMs: now,
    });
    expect(dailyCapped.orderedCandidateAds).toEqual([]);

    // Seen 3 times (hits cap=3) -> excluded AND NOT pushed to completedOrCappedAdIds (seen:ads)
    const lifetimeCapped = buildOrderedCandidateFeed({
      rawAds: [platformAd],
      viewerProfile: viewer,
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map([
        [
          "plat-ranker-1",
          {
            view_count: 3,
            today_view_count: 0,
            last_viewed_at: new Date(now - 48 * 3600_000).toISOString(),
          },
        ],
      ]),
      todayPacingMap: {},
      todayDate,
      nowMs: now,
    });
    expect(lifetimeCapped.orderedCandidateAds).toEqual([]);
    expect(lifetimeCapped.completedOrCappedAdIds).toEqual([]);

    // Admin later raises user_frequency_cap from 3 to 5 -> previously capped viewer immediately qualifies!
    const raisedCap = buildOrderedCandidateFeed({
      rawAds: [{ ...platformAd, user_frequency_cap: 5 }],
      viewerProfile: viewer,
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map([
        [
          "plat-ranker-1",
          {
            view_count: 3,
            today_view_count: 0,
            last_viewed_at: new Date(now - 48 * 3600_000).toISOString(),
          },
        ],
      ]),
      todayPacingMap: {},
      todayDate,
      nowMs: now,
    });
    expect(raisedCap.orderedCandidateAds.map((a) => a.id)).toEqual(["plat-ranker-1"]);

    // Legacy entry in seen:ads (without imp row) must NOT lock out platform ad when cap is raised
    const legacySeenEntry = buildOrderedCandidateFeed({
      rawAds: [{ ...platformAd, user_frequency_cap: 5 }],
      viewerProfile: viewer,
      emailKey: "viewer@example.com",
      isViewerAdmin: false,
      seenAdIdsSet: new Set(["plat-ranker-1"]),
      blockedAdIdsSet: new Set(),
      blockedAdvertisersSet: new Set(),
      userImpressionMap: new Map(),
      todayPacingMap: {},
      todayDate,
      nowMs: now,
    });
    expect(legacySeenEntry.orderedCandidateAds.map((a) => a.id)).toEqual(["plat-ranker-1"]);
  });

  it("3. isAdRowActiveAndAvailable keeps is_admin_post live past impressions target but expires past 180 campaign_days", async () => {
    vi.doMock("@/lib/redis", () => ({ default: { status: "end" }, isRedisReady: () => false }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({ default: {}, supabaseReadOnly: {} }));
    vi.doMock("@/lib/utils/cache", () => ({
      registerL1FeedEvictionHandler: vi.fn(),
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    const { isAdRowActiveAndAvailable } = await import("../ads/publicAdResolver");
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    const dayMs = 86_400_000;

    expect(
      isAdRowActiveAndAvailable(
        {
          is_admin_post: true,
          cost_per_impression: 0,
          impressions: 100,
          impression_count: 250,
          campaign_days: 180,
          created_at: new Date(now - 100 * dayMs).toISOString(),
        },
        now
      )
    ).toBe(true);

    expect(
      isAdRowActiveAndAvailable(
        {
          is_admin_post: true,
          cost_per_impression: 0,
          impressions: 100,
          impression_count: 250,
          campaign_days: 180,
          created_at: new Date(now - 181 * dayMs).toISOString(),
        },
        now
      )
    ).toBe(false);
  });

  it("4. Web & Edge sanitizers use custom brand name, fall back to Paayh, and force display_mutual_button=false on platform posts", async () => {
    vi.doMock("../../supabase/functions/_shared/crypto.ts", () => ({
      decryptSensitiveFieldEdge: vi.fn(async (v: string) => v),
    }));
    vi.doMock("../../supabase/functions/_shared/cors.ts", () => ({
      isAdminEmail: (email: string) =>
        String(email || "").toLowerCase().trim() === "admin@paayh.com",
    }));
    vi.doMock("../../supabase/functions/_shared/rateLimit.ts", () => ({
      upstashPipeline: vi.fn(async () => []),
    }));
    const edgeProfilesPath = "../../supabase/functions/campaigns-action/feedProfiles.ts";
    const edgeMod = (await import(/* @vite-ignore */ edgeProfilesPath)) as {
      sanitizeEdgePublicFeedItems: <T extends Record<string, unknown>>(
        items: T[],
        viewerEmail?: string | null,
        viewerMutuals?: string[] | null,
        profilesMap?: Record<string, Record<string, unknown>> | null
      ) => Promise<T[]>;
    };

    const adminEmail = "admin@paayh.com";
    const pubKey = getOpaquePublisherKey(adminEmail);
    const personalAdminProfile = {
      email: adminEmail,
      firstName: "PrivateFirstName",
      business_name: "PersonalBiz",
      username: "privateadmin",
      profileImage: "https://cdn.example.com/private-admin-selfie.jpg",
      gender: "female",
      monetized: true,
      publisher_key: pubKey,
    };

    const blankBrandAd = {
      id: "plat-blank-brand",
      user_email: adminEmail,
      is_admin_post: true,
      post_style: "branded",
      author_name: "polluted@paayh.com",
      custom_brand_name: "",
      display_mutual_button: true,
      cost_per_impression: 0,
      impressions: 1000,
    };
    const customBrandAd = {
      id: "plat-custom-brand",
      user_email: adminEmail,
      is_admin_post: true,
      post_style: "branded",
      author_name: "PrivateAdminName",
      author_handle: "privateadmin",
      author_avatar: "https://cdn.example.com/private-admin-selfie.jpg",
      author_gender: "female",
      custom_brand_name: "Team",
      custom_sponsor_handle: "@paayh_team",
      custom_logo_url: "https://cdn.example.com/team-logo.png",
      display_mutual_button: true,
      cost_per_impression: 0,
      impressions: 1000,
    };
    const pollutedPlatformAd = {
      id: "plat-polluted-fields",
      user_email: adminEmail,
      is_admin_post: true,
      post_style: "branded",
      author_name: "PrivateAdminName",
      author_handle: "privateadmin",
      author_avatar: "https://cdn.example.com/private-admin-selfie.jpg",
      author_gender: "female",
      display_mutual_button: true,
      cost_per_impression: 0,
      impressions: 1000,
    };
    const whitespaceAndEmailAd = {
      id: "plat-ws-fallback",
      user_email: adminEmail,
      is_admin_post: true,
      post_style: "branded",
      author_name: "ShouldNotLeak",
      author_handle: "shouldnotleak",
      custom_brand_name: "   ",
      custom_sponsor_name: "Admin Desk",
      custom_sponsor_handle: "admin@paayh.com",
      display_mutual_button: true,
      cost_per_impression: 0,
      impressions: 1000,
    };
    const encryptedBrandAd = {
      id: "plat-enc-brand",
      user_email: adminEmail,
      is_admin_post: true,
      post_style: "branded",
      author_name: "ShouldNotLeak",
      custom_brand_name: "enc:v1:secretciphertext",
      display_mutual_button: true,
      cost_per_impression: 0,
      impressions: 1000,
    };
    const plainNoticeAd = {
      id: "plat-plain-notice",
      user_email: adminEmail,
      is_admin_post: true,
      post_style: "plain",
      author_name: "ShouldBeStripped",
      author_handle: "shouldbestripped",
      author_avatar: "https://cdn.example.com/strip-me.png",
      author_gender: "female",
      custom_brand_name: "ShouldBeStrippedBrand",
      custom_sponsor_name: "ShouldBeStrippedSponsor",
      custom_sponsor_handle: "shouldbestrippedhandle",
      custom_logo_url: "https://cdn.example.com/strip-logo.png",
      custom_sponsor_logo: "https://cdn.example.com/strip-sponsor-logo.png",
      mutual_targets: ["viewer@example.com"],
      is_mutual: true,
      is_mutual_target: true,
      display_mutual_button: true,
      cost_per_impression: 0,
      impressions: 1000,
    };
    const mutualPollutedPlatformAd = {
      id: "plat-mutual-polluted",
      user_email: adminEmail,
      is_admin_post: true,
      post_style: "branded",
      custom_brand_name: "Team",
      custom_logo_url: "   ",
      custom_sponsor_logo: "   ",
      mutual_targets: ["viewer@example.com"],
      is_mutual: true,
      is_mutual_target: true,
      display_mutual_button: true,
      cost_per_impression: 0,
      impressions: 1000,
    };
    const nonPlatformUserAd = {
      id: "user-paid-ad",
      user_email: "creator@example.com",
      is_admin_post: false,
      post_style: "standard",
      cost_per_impression: 25,
      impressions: 1000,
    };
    const userProfile = {
      email: "creator@example.com",
      firstName: "Creator",
      username: "creator_ok",
      publisher_key: getOpaquePublisherKey("creator@example.com"),
    };

    const webSanitized = sanitizePublicFeedItems(
      [
        blankBrandAd,
        customBrandAd,
        pollutedPlatformAd,
        whitespaceAndEmailAd,
        encryptedBrandAd,
        plainNoticeAd,
        mutualPollutedPlatformAd,
        nonPlatformUserAd,
      ],
      {
        [adminEmail]: personalAdminProfile,
        "creator@example.com": userProfile,
      },
      {
        viewerEmail: "viewer@example.com",
        viewerMutuals: [adminEmail],
      }
    );
    const webOut = webSanitized.items as Array<Record<string, unknown>>;

    // Personal admin profile must NOT be emitted in public profiles map; non-platform user profile IS preserved
    expect(pubKey in webSanitized.profiles).toBe(false);
    expect(getOpaquePublisherKey("creator@example.com") in webSanitized.profiles).toBe(true);

    const edgeOut = (await edgeMod.sanitizeEdgePublicFeedItems(
      [
        blankBrandAd,
        customBrandAd,
        pollutedPlatformAd,
        whitespaceAndEmailAd,
        encryptedBrandAd,
        plainNoticeAd,
        mutualPollutedPlatformAd,
        nonPlatformUserAd,
      ],
      "viewer@example.com",
      [adminEmail],
      {
        [pubKey]: personalAdminProfile,
        [getOpaquePublisherKey("creator@example.com")]: userProfile,
      }
    )) as Array<Record<string, unknown>>;

    for (const out of [webOut, edgeOut]) {
      expect(out[0].author_name).toBe("Paayh");
      expect("author_handle" in out[0]).toBe(false);
      expect("author_avatar" in out[0]).toBe(false);
      expect("author_gender" in out[0]).toBe(false);
      expect("custom_brand_name" in out[0]).toBe(false);
      expect("custom_sponsor_name" in out[0]).toBe(false);
      expect(out[0].is_mutual).toBe(false);
      expect(out[0].is_mutual_target).toBe(false);
      expect(out[0].display_mutual_button).toBe(false);
      expect(out[0].is_platform_post).toBe(true);

      // Custom brand/handle/logo overwrite stale personal admin fields and strip author_gender
      expect(out[1].author_name).toBe("Team");
      expect(out[1].author_handle).toBe("paayh_team");
      expect(out[1].author_avatar).toBe("https://cdn.example.com/team-logo.png");
      expect("author_gender" in out[1]).toBe(false);
      expect(out[1].is_mutual).toBe(false);
      expect(out[1].is_mutual_target).toBe(false);
      expect(out[1].display_mutual_button).toBe(false);
      expect(out[1].is_platform_post).toBe(true);

      // Pre-populated personal admin name/handle/avatar/gender cannot leak when custom fields are absent
      expect(out[2].author_name).toBe("Paayh");
      expect("author_handle" in out[2]).toBe(false);
      expect("author_avatar" in out[2]).toBe(false);
      expect("author_gender" in out[2]).toBe(false);
      expect(out[2].display_mutual_button).toBe(false);
      expect(out[2].is_platform_post).toBe(true);

      // Whitespace custom_brand_name falls through to custom_sponsor_name; email-like handle rejected & stripped
      expect(out[3].author_name).toBe("Admin Desk");
      expect(out[3].custom_brand_name).toBe("Admin Desk");
      expect("author_handle" in out[3]).toBe(false);
      expect("custom_sponsor_handle" in out[3]).toBe(false);

      // Encrypted custom_brand_name falls back to Paayh and is stripped from raw field
      expect(out[4].author_name).toBe("Paayh");
      expect("custom_brand_name" in out[4]).toBe(false);
      expect("custom_sponsor_name" in out[4]).toBe(false);

      // Plain notice strips author_* AND leftover custom_* brand/logo fields AND mutual flags
      expect(out[5].author_name).toBeUndefined();
      expect(out[5].author_handle).toBeUndefined();
      expect(out[5].author_avatar).toBeUndefined();
      expect(out[5].author_gender).toBeUndefined();
      expect(out[5].author_verified).toBeUndefined();
      expect(out[5].custom_brand_name).toBeUndefined();
      expect(out[5].custom_sponsor_name).toBeUndefined();
      expect(out[5].custom_sponsor_handle).toBeUndefined();
      expect(out[5].custom_logo_url).toBeUndefined();
      expect(out[5].custom_sponsor_logo).toBeUndefined();
      expect(out[5].is_mutual).toBe(false);
      expect(out[5].is_mutual_target).toBe(false);
      expect(out[5].display_mutual_button).toBe(false);
      expect(out[5].is_platform_post).toBe(true);

      // Mutual flags forced false and whitespace logos stripped on platform posts
      expect(out[6].is_mutual).toBe(false);
      expect(out[6].is_mutual_target).toBe(false);
      expect(out[6].display_mutual_button).toBe(false);
      expect("author_avatar" in out[6]).toBe(false);
      expect("custom_logo_url" in out[6]).toBe(false);
      expect("custom_sponsor_logo" in out[6]).toBe(false);
    }

    const edgeFeedAdsSrc = readRepoFile("supabase/functions/campaigns-action/feedAds.ts");
    expect(edgeFeedAdsSrc).toContain("const nonPlatformPubKeys = new Set<string>();");
    expect(edgeFeedAdsSrc).toContain("profiles: safeProfiles");
  });

  it("5. handleDirectPostAd validates scheduled_start_at/scheduled_end_at and forces display_mutual_button=false", async () => {
    const insertedRows: Array<Record<string, unknown>> = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => {
          if (table === "addsactive") {
            return {
              insert: vi.fn((rows: Array<Record<string, unknown>>) => {
                insertedRows.push(...rows);
                return {
                  select: vi.fn(async () => ({
                    data: rows.map((r, i) => ({ id: `dir-${i}`, ...r })),
                    error: null,
                  })),
                };
              }),
            };
          }
          return {
            insert: vi.fn(async () => ({ error: null })),
            delete: vi.fn().mockReturnThis(),
            eq: vi.fn(async () => ({ error: null })),
          };
        }),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "end", del: vi.fn(async () => 1) },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/webhookDispatcher", () => ({
      dispatchFeedDropWebhook: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/admin/adminCampaignShared", async (orig) => ({
      ...(await orig<typeof import("../admin/adminCampaignShared")>()),
      invalidateAdminCampaignCache: vi.fn(async () => {}),
    }));

    const { ALLOWED_DIRECT_AD_FIELDS } = await import("../admin/adminCampaignShared");
    expect(ALLOWED_DIRECT_AD_FIELDS).toContain("scheduled_start_at");
    expect(ALLOWED_DIRECT_AD_FIELDS).toContain("scheduled_end_at");

    const { handleDirectPostAd } = await import("../admin/adminCampaignEditAndDirect");
    const now = "2026-12-28T10:00:00.000Z";

    // Reject invalid scheduled_start_at
    const badStart = await handleDirectPostAd("admin@paayh.com", now, undefined, {
      post_style: "branded",
      ad_content: "Scheduled test",
      scheduled_start_at: "not-a-date",
    });
    expect(badStart.status).toBe(400);

    // Reject end <= start
    const badRange = await handleDirectPostAd("admin@paayh.com", now, undefined, {
      post_style: "branded",
      ad_content: "Scheduled test",
      scheduled_start_at: "2027-01-10T00:00:00Z",
      scheduled_end_at: "2027-01-05T00:00:00Z",
    });
    expect(badRange.status).toBe(400);

    // Valid scheduled branded post with custom brand name & campaign_days=180
    const okRes = await handleDirectPostAd("admin@paayh.com", now, undefined, {
      post_style: "branded",
      custom_brand_name: "Paayh Team",
      custom_sponsor_handle: "@" + "a".repeat(80),
      ad_content: "Welcome announcement!",
      display_mutual_button: true,
      campaign_days: 180,
      user_frequency_cap: 4,
      scheduled_start_at: "2027-01-01T00:00:00Z",
      scheduled_end_at: "2027-06-30T00:00:00Z",
    });
    expect(okRes.status).toBe(200);
    expect(insertedRows).toHaveLength(1);
    expect(insertedRows[0].display_mutual_button).toBe(false);
    expect(insertedRows[0].custom_brand_name).toBe("Paayh Team");
    expect(insertedRows[0].custom_sponsor_handle).toBe("a".repeat(60));
    expect(insertedRows[0].campaign_days).toBe(180);
    expect(insertedRows[0].user_frequency_cap).toBe(4);
    expect(insertedRows[0].scheduled_start_at).toBe("2027-01-01T00:00:00.000Z");
    expect(insertedRows[0].scheduled_end_at).toBe("2027-06-30T00:00:00.000Z");
  });

  it("6. invalidateAdminCampaignCache uses O(1) INCR epoch bumps without SCAN on feed pools", async () => {
    vi.doUnmock("@/lib/admin/adminCampaignShared");
    const incrSpy = vi.fn(() => pipe);
    const delSpy = vi.fn(() => pipe);
    const zremSpy = vi.fn(() => pipe);
    const pipe: any = { incr: incrSpy, del: delSpy, zrem: zremSpy, exec: vi.fn(async () => []) };
    const scanDeleteSpy = vi.fn(async () => 0);

    vi.doMock("@/lib/redis", () => ({
      default: { pipeline: () => pipe, get: vi.fn(async () => "1") },
      isRedisReady: () => true,
      scanDeletePattern: scanDeleteSpy,
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: { from: () => ({ insert: async () => ({ error: null }) }) },
    }));

    const { invalidateAdminCampaignCache, ADMIN_CAMPAIGNS_VERSION_KEY } = await import(
      "../admin/adminCampaignShared"
    );

    await invalidateAdminCampaignCache("admin@paayh.com", "direct_post_ad", "ad-1");
    expect(incrSpy).toHaveBeenCalledWith(ADMIN_CAMPAIGNS_VERSION_KEY);
    expect(incrSpy).toHaveBeenCalledWith(FEED_POOL_VERSION_KEY);
    expect(scanDeleteSpy).not.toHaveBeenCalledWith("feed:ads:*");
    expect(scanDeleteSpy).not.toHaveBeenCalledWith("feed:ad_ids:*");
    expect(scanDeleteSpy).not.toHaveBeenCalledWith("pool:cat:zset:*");

    expect(formatVersionedCacheKey("pool:cat:zset:nigeria:business", "0")).toBe(
      "pool:cat:zset:nigeria:business"
    );
    expect(formatVersionedCacheKey("pool:cat:zset:nigeria:business", "7")).toBe(
      "pool:cat:zset:nigeria:business:v7"
    );
  });

  it("7. Forward SQL migration passes hygiene checks and updates get_campaign_rollover_state", () => {
    const rawSql = readRepoFile(
      "supabase/migrations/20261228100000_fix_platform_ad_cap_and_days.sql"
    );
    const stripped = rawSql.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(stripped).toContain("CREATE OR REPLACE FUNCTION public.get_campaign_rollover_state");
    expect(stripped).toContain("LEAST(365, COALESCE(p_campaign_days, 1))");
    expect(stripped).toContain("v_base_cap := GREATEST(1, LEAST(5000000, COALESCE(p_user_frequency_cap, 1)));");
    expect(stripped).not.toContain("THEN 10");
    expect(stripped).toMatch(/SET\s+search_path\s*=/i);
    expect(stripped).not.toMatch(/\bILIKE\b/i);
    expect(stripped).not.toMatch(/^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\b/im);
  });

  it("8. Static parity checks for AdCard isAdminEmail, parallel uploads, video checks, and seen:ads exclusion", () => {
    const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
    expect(adCardSrc).toContain("isAdminEmail(emailLower)");
    expect(adCardSrc).not.toContain('"admin@paayh.com"');
    expect(adCardSrc).not.toContain('"system@paayh.com"');

    const actionsSrc = readRepoFile(
      "components/AdminDashboardClient/actions/useAdminAdCampaignActions.ts"
    );
    expect(actionsSrc).toContain("Promise.all([");
    expect(actionsSrc).toContain("mediaUploadPromise");
    expect(actionsSrc).toContain("logoUploadPromise");

    const formSrc = readRepoFile("components/AdminDashboardClient/directPost/DirectAdForm.tsx");
    expect(formSrc).toContain("MAX_VIDEO_BYTES = 50 * 1024 * 1024");
    expect(formSrc).toContain("MAX_VIDEO_DURATION_SECONDS = 180");
    expect(formSrc).toContain("checkVideoDuration");

    const resolverSrc = readRepoFile("app/api/feed/feedCandidateResolver.ts");
    expect(resolverSrc).not.toContain("if (!ad.is_admin_post && viewsToday >= plan.dailyUserCap)");

    const seenSrc = readRepoFile("app/api/seen/route.ts");
    expect(seenSrc).not.toContain("isPlatformPost || isMutualView || newLifetimeViews >= effectiveMaxCap");

    const edgeHelpersSrc = readRepoFile("supabase/functions/campaigns-action/engagementHelpers.ts");
    expect(edgeHelpersSrc).toContain("!Boolean(isPlatformPost) && nextLifetimeViews >= Math.max(1, maxPossibleCap)");

    const edgeEngageSrc = readRepoFile("supabase/functions/earn-payout/engagementActions.ts");
    expect(edgeEngageSrc).toContain("!isPlatformPost && newLifetimeViews >= maxPossibleCap");
    expect(edgeEngageSrc).toContain("if (isMutualView || (!isPlatformPost && currentViews >= maxPossibleCap))");

    const edgeSeenClickSrc = readRepoFile("supabase/functions/campaigns-action/engagementSeenClick.ts");
    expect(edgeSeenClickSrc).toContain("if (isMutualView || (!isPlatformPost && currentViews >= maxPossibleCap))");

    const edgePollSrc = readRepoFile("supabase/functions/campaigns-action/engagementPollVote.ts");
    expect(edgePollSrc).not.toContain("if (isPollPlatformPost || isPollMutualView)");

    const webPollSrc = readRepoFile("app/api/campaigns/poll/vote/pollVoteHelpers.ts");
    expect(webPollSrc).toContain("isPollMutualView || (!isPollPlatformPost && pollCurrentViews + 1 >= pollMaxPossibleCap)");

    const webClickSrc = readRepoFile("app/api/campaigns/click/route.ts");
    expect(webClickSrc).toContain("isClickMutualView || (!isClickPlatformPost && clickCurrentViews + 1 >= clickMaxPossibleCap)");

    const actionBarSrc = readRepoFile("components/ui/AdCardActionBar.tsx");
    expect(actionBarSrc).toContain("isPlatformPost || ad.is_admin_post || (ad as any).is_platform_post");
    expect(actionBarSrc).toContain("!effectiveIsPlatformPost &&");
    expect(actionBarSrc).not.toContain("isPlatformPost ? ad.display_mutual_button === true");

    const modalBarSrc = readRepoFile("components/ui/ad-card/AdModalBottomBar.tsx");
    expect(modalBarSrc).toContain("isPlatformPost || ad.is_admin_post || (ad as any).is_platform_post");
    expect(modalBarSrc).toContain("!effectiveIsPlatformPost &&");
    expect(modalBarSrc).not.toContain("isPlatformPost ? ad.display_mutual_button === true");

    const editModalSrc = readRepoFile("components/AdminDashboardClient/modals/EditAdCampaignModal.tsx");
    expect(editModalSrc).toContain("editAdData.custom_brand_name ?? editAdData.custom_sponsor_name");
    expect(editModalSrc).toContain("custom_sponsor_name: e.target.value");
    expect(editModalSrc).toContain("editAdData.custom_logo_url ?? editAdData.custom_sponsor_logo");
  });

  it("9. handleSaveAdEdit validates schedule range, allows scheduled_end_at, forces display_mutual_button=false on branded edits, and getUserFeedCacheKeys handles versions", async () => {
    const updatedPayloads: Array<Record<string, unknown>> = [];
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        from: vi.fn((table: string) => ({
          update: vi.fn((patch: Record<string, unknown>) => {
            if (table === "addsactive") updatedPayloads.push(patch);
            return {
              eq: vi.fn(() => ({
                select: vi.fn(() => ({
                  maybeSingle: vi.fn(async () => ({
                    data: table === "addsactive" ? { id: "ad-edit-1", is_admin_post: true, display_mutual_button: true, user_email: "admin@paayh.com" } : null,
                    error: null,
                  })),
                })),
                then: (resolve: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
              })),
            };
          }),
          delete: vi.fn(() => ({
            eq: vi.fn(() => ({
              then: (resolve: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(resolve),
            })),
          })),
          insert: vi.fn(async () => ({ error: null })),
        })),
      },
    }));
    vi.doMock("@/lib/redis", () => ({
      default: { status: "end", del: vi.fn(async () => 1) },
      isRedisReady: () => false,
    }));
    vi.doMock("@/lib/admin/adminCampaignShared", async (orig) => ({
      ...(await orig<typeof import("../admin/adminCampaignShared")>()),
      invalidateAdminCampaignCache: vi.fn(async () => {}),
    }));

    const { ALLOWED_AD_EDIT_FIELDS } = await import("../admin/adminCampaignShared");
    expect(ALLOWED_AD_EDIT_FIELDS).toContain("scheduled_start_at");
    expect(ALLOWED_AD_EDIT_FIELDS).toContain("scheduled_end_at");

    const { handleSaveAdEdit } = await import("../admin/adminCampaignEditAndDirect");
    const badRange = await handleSaveAdEdit("admin@paayh.com", "ad-edit-1", {
      scheduled_start_at: "2027-02-10T00:00:00Z",
      scheduled_end_at: "2027-02-01T00:00:00Z",
    });
    expect(badRange.status).toBe(400);

    const okEdit = await handleSaveAdEdit("admin@paayh.com", "ad-edit-1", {
      post_style: "branded",
      custom_brand_name: "",
      scheduled_start_at: "2027-02-01T00:00:00Z",
      scheduled_end_at: "2027-02-15T00:00:00Z",
    });
    expect(okEdit.status).toBe(200);
    expect(updatedPayloads[0]).toMatchObject({
      custom_brand_name: null,
      custom_sponsor_name: null,
      display_mutual_button: false,
      scheduled_start_at: "2027-02-01T00:00:00.000Z",
      scheduled_end_at: "2027-02-15T00:00:00.000Z",
    });

    // Bidirectional mirroring when only legacy custom_sponsor_* fields are supplied
    updatedPayloads.length = 0;
    const sponsorOnlyUpdate = await handleSaveAdEdit("admin@paayh.com", "ad-edit-1", {
      custom_sponsor_name: "@LegacyTeam",
      custom_sponsor_logo: "https://cdn.example.com/legacy-logo.png",
    });
    expect(sponsorOnlyUpdate.status).toBe(200);
    expect(updatedPayloads[0]).toMatchObject({
      custom_sponsor_name: "LegacyTeam",
      custom_brand_name: "LegacyTeam",
      custom_sponsor_logo: "https://cdn.example.com/legacy-logo.png",
      custom_logo_url: "https://cdn.example.com/legacy-logo.png",
    });

    // Clearing via only legacy custom_sponsor_* fields clears modern fields too
    updatedPayloads.length = 0;
    const sponsorOnlyClear = await handleSaveAdEdit("admin@paayh.com", "ad-edit-1", {
      custom_sponsor_name: "",
      custom_sponsor_logo: "",
    });
    expect(sponsorOnlyClear.status).toBe(200);
    expect(updatedPayloads[0]).toMatchObject({
      custom_sponsor_name: null,
      custom_brand_name: null,
      custom_sponsor_logo: null,
      custom_logo_url: null,
    });

    // Updating modern custom_brand_name/custom_logo_url overrides stale legacy values
    updatedPayloads.length = 0;
    const modernWins = await handleSaveAdEdit("admin@paayh.com", "ad-edit-1", {
      custom_brand_name: "ModernTeam",
      custom_sponsor_name: "StaleTeam",
      custom_logo_url: "https://cdn.example.com/modern.png",
      custom_sponsor_logo: "https://cdn.example.com/stale.png",
    });
    expect(modernWins.status).toBe(200);
    expect(updatedPayloads[0]).toMatchObject({
      custom_brand_name: "ModernTeam",
      custom_sponsor_name: "ModernTeam",
      custom_logo_url: "https://cdn.example.com/modern.png",
      custom_sponsor_logo: "https://cdn.example.com/modern.png",
    });

    const { getUserFeedCacheKeys } = await import("../feed/feedCaches");
    expect(getUserFeedCacheKeys("u@paayh.com", "0")).toEqual([
      "feed:ad_ids:u@paayh.com",
      "feed:ads:u@paayh.com",
      "feed:profiles:u@paayh.com",
    ]);
    expect(getUserFeedCacheKeys("u@paayh.com", "5")).toEqual([
      "feed:ad_ids:u@paayh.com",
      "feed:ads:u@paayh.com",
      "feed:profiles:u@paayh.com",
      "feed:ad_ids:u@paayh.com:v5",
      "feed:profiles:u@paayh.com:v5",
    ]);
  });

  it("10. AdvertiserHoverCard hides personal profile metadata on platform posts; ActionBar & ModalBottomBar omit Earn+/Seen/Mutual+", async () => {
    const React = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");

    vi.stubGlobal("document", { body: {} });
    const capturedAvatarProps: Array<Record<string, unknown>> = [];
    const capturedRoleProps: Array<Record<string, unknown>> = [];

    vi.doMock("react", async (orig) => {
      const actual = await orig<typeof import("react")>();
      let stateCall = 0;
      return {
        ...actual,
        useState: (init: unknown) => {
          stateCall += 1;
          // First useState inside AdvertiserHoverCard is isOpen -> force true to render popover
          if (stateCall === 1) return [true, vi.fn()];
          return actual.useState(init);
        },
      };
    });
    vi.doMock("react-dom", () => ({
      createPortal: (node: unknown) => node,
    }));
    vi.doMock("@/lib/i18n/I18nProvider", () => ({
      useI18n: () => ({
        language: "en",
        t: (_k: string, fallback?: string) => fallback || _k,
      }),
    }));
    vi.doMock("@/components/ui/useInlineTranslation", () => ({
      useInlineTranslation: () => ({
        activeTranslation: null,
        isTranslating: false,
        notice: null,
        toggleTranslate: vi.fn(),
      }),
    }));
    vi.doMock("@/components/ui/Avatar", () => ({
      default: (props: Record<string, unknown>) => {
        capturedAvatarProps.push(props);
        return React.createElement("div", { "data-avatar": String(props.name || "") });
      },
    }));
    vi.doMock("@/components/ui/RoleStarBadges", () => ({
      default: (props: Record<string, unknown>) => {
        capturedRoleProps.push(props);
        return React.createElement("span", { "data-role-stars": "true" }, "ROLE_BADGE");
      },
    }));
    vi.doMock("@/components/ui/VerifiedBadge", () => ({
      default: () => React.createElement("span", { "data-verified": "true" }),
    }));
    vi.doMock("@/components/ui/AdInteractionHandler", () => ({
      default: () => React.createElement("div", { "data-interaction-handler": "true" }, "Earn+"),
    }));
    vi.doMock("@/lib/hooks/useBookmarks", () => ({
      useBookmarkSummary: () => ({
        bookmarkedIds: [],
        toggleBookmark: vi.fn(),
        resolveIsAdBookmarked: () => false,
      }),
    }));

    const { default: AdvertiserHoverCard } = await import(
      "../../components/ui/AdvertiserHoverCard"
    );
    const adminProfile = {
      email: "private-admin@paayh.com",
      firstName: "PrivateFirst",
      business_name: "PrivateBiz",
      username: "privateuser",
      profileImage: "https://cdn.example.com/private.jpg",
      bio: "Private admin bio",
      location: "Abuja",
      country: "Nigeria",
      created_at: "2023-05-10T00:00:00.000Z",
      gender: "female",
      monetized: true,
      is_career: true,
      is_affiliate: true,
      affiliate_role: "Lead",
    };

    type HoverCardPropsForCreate = Omit<
      React.ComponentProps<typeof AdvertiserHoverCard>,
      "children"
    > & { children?: React.ReactNode };
    const HoverCard = AdvertiserHoverCard as React.FC<HoverCardPropsForCreate>;
    const platformHtml = renderToStaticMarkup(
      React.createElement(
        HoverCard,
        {
          isPlatformPost: true,
          profile: adminProfile,
          customName: "Team",
          customLogo: "   ",
        },
        React.createElement("span", null, "Trigger")
      )
    );
    expect(platformHtml).not.toContain("Abuja");
    expect(platformHtml).not.toContain("Nigeria");
    expect(platformHtml).not.toContain("Joined");
    expect(platformHtml).not.toContain("PrivateFirst");
    expect(platformHtml).not.toContain("PrivateBiz");
    expect(platformHtml).not.toContain("Private admin bio");
    expect(platformHtml).not.toContain("ROLE_BADGE");
    expect(platformHtml).toContain("Team");
    expect(capturedAvatarProps).toHaveLength(1);
    expect(capturedAvatarProps[0].src).toBeNull();
    expect(capturedAvatarProps[0].email).toBeUndefined();
    expect(capturedAvatarProps[0].gender).toBeUndefined();
    expect(capturedRoleProps).toHaveLength(0);

    // Non-platform post with the same profile still renders metadata and role badges (control check)
    vi.resetModules();
    vi.doMock("react", async (orig) => {
      const actual = await orig<typeof import("react")>();
      let stateCall = 0;
      return {
        ...actual,
        useState: (init: unknown) => {
          stateCall += 1;
          if (stateCall === 1) return [true, vi.fn()];
          return actual.useState(init);
        },
      };
    });
    const { default: AdvertiserHoverCardCtrl } = await import(
      "../../components/ui/AdvertiserHoverCard"
    );
    const HoverCardCtrl = AdvertiserHoverCardCtrl as React.FC<HoverCardPropsForCreate>;
    const regularHtml = renderToStaticMarkup(
      React.createElement(
        HoverCardCtrl,
        {
          isPlatformPost: false,
          profile: adminProfile,
        },
        React.createElement("span", null, "Trigger")
      )
    );
    expect(regularHtml).toContain("Abuja, Nigeria");
    expect(regularHtml).toContain("Joined");
    expect(regularHtml).toContain("ROLE_BADGE");

    // Verify AdCardActionBar and AdModalBottomBar omit Earn+, Seen, and Mutual+ across standard, product_sales, and plain platform posts
    const { AdCardActionBar } = await import("../../components/ui/AdCardActionBar");
    const { AdModalBottomBar } = await import("../../components/ui/ad-card/AdModalBottomBar");
    const baseBarProps = {
      userEmail: "viewer@example.com",
      brandName: "Team",
      targetLink: "https://example.com",
      actionButtons: ["action_website"],
      isPlatformPost: true,
      isOwner: false,
      isVerified: true,
      isBookmarkView: false,
      isMutualTarget: false,
      isAlreadyMutual: false,
      viewerProfile: { mutual_count: 0 },
      isProcessing: false,
      isSuspended: false,
      seenAds: [],
      earnedAds: [],
      activeAction: null,
      successAction: null,
      interactionSecondsLeft: 10,
      setInteractionSecondsLeft: vi.fn(),
      interactionStage: "countdown" as const,
      setInteractionStage: vi.fn(),
      isTextReaderOpen: false,
      setIsTextReaderOpen: vi.fn(),
      handleAction: vi.fn(async () => {}),
      handleCtaClick: vi.fn(),
      handleDismiss: vi.fn(),
      onMarkSeen: vi.fn(async () => true),
      onAdEarn: vi.fn(async () => true),
      onAdMutual: vi.fn(async () => true),
      onShare: vi.fn(),
      showToast: vi.fn(),
      getIcon: () => React.createElement("span", null, "ICON"),
      getHref: (_t: string, v: string) => v,
    };

    for (const ad of [
      {
        id: "p-std",
        ad_type: "business",
        post_style: "branded",
        is_admin_post: true,
        display_mutual_button: true,
        product_cta_link: "https://example.com/cta",
        product_cta_type: "Learn More",
      },
      {
        id: "p-prod",
        ad_type: "product_sales",
        post_style: "branded",
        is_admin_post: true,
        display_mutual_button: true,
        product_price: 25,
        product_cta_link: "https://example.com/buy",
        product_cta_type: "Buy",
      },
      {
        id: "p-plain",
        ad_type: "admin_broadcast",
        post_style: "plain",
        is_admin_post: true,
        display_mutual_button: true,
      },
    ]) {
      const actionBarHtml = renderToStaticMarkup(
        React.createElement(AdCardActionBar, {
          ...baseBarProps,
          ad: ad as any,
        })
      );
      if (ad.post_style === "plain") {
        expect(actionBarHtml).toBe("");
      } else {
        expect(actionBarHtml).not.toContain("Earn+");
        expect(actionBarHtml).not.toContain("Mutual+");
        expect(actionBarHtml).not.toContain("data-interaction-handler");
        expect(actionBarHtml).not.toContain(">Seen<");
        expect(actionBarHtml).toContain(ad.product_cta_type as string);
      }

      const modalHtml = renderToStaticMarkup(
        React.createElement(AdModalBottomBar, {
          ...baseBarProps,
          ad: ad as any,
          keyPrefix: "lb",
          showProductPrice: true,
          isBookmarked: false,
          onToggleBookmark: vi.fn(),
        })
      );
      if (ad.post_style === "plain") {
        expect(modalHtml).toBe("");
      } else {
        expect(modalHtml).not.toContain("Earn+");
        expect(modalHtml).not.toContain("Mutual+");
        expect(modalHtml).not.toContain("data-interaction-handler");
        expect(modalHtml).not.toContain(">Seen<");
      }
    }

    // Even when a caller forgets isPlatformPost={true}, ad.is_admin_post blocks Earn+/Seen/Mutual+
    for (const ad of [
      {
        id: "p-flag-std",
        ad_type: "business",
        post_style: "branded",
        is_admin_post: true,
        display_mutual_button: true,
        product_cta_link: "https://example.com/cta",
        product_cta_type: "Learn More",
      },
      {
        id: "p-flag-prod",
        ad_type: "product_sales",
        post_style: "branded",
        is_admin_post: true,
        display_mutual_button: true,
        country: "Nigeria",
        product_price: 25,
        product_cta_link: "https://example.com/buy",
        product_cta_type: "Buy",
      },
    ]) {
      const actionBarHtml = renderToStaticMarkup(
        React.createElement(AdCardActionBar, {
          ...baseBarProps,
          isPlatformPost: false,
          ad: ad as any,
        })
      );
      const modalHtml = renderToStaticMarkup(
        React.createElement(AdModalBottomBar, {
          ...baseBarProps,
          isPlatformPost: false,
          targetLink: "#",
          ad: ad as any,
          keyPrefix: "lb",
          showProductPrice: true,
          isBookmarked: false,
          onToggleBookmark: vi.fn(),
        })
      );
      for (const html of [actionBarHtml, modalHtml]) {
        expect(html).not.toContain("Earn+");
        expect(html).not.toContain("Mutual+");
        expect(html).not.toContain("data-interaction-handler");
        expect(html).not.toContain(">Seen<");
      }
      expect(modalHtml).not.toContain("Visit Team");
      if (ad.ad_type === "product_sales") {
        // Platform product_sales must not leak ad.country currency formatting in modal bottom bar either
        expect(modalHtml).toContain(actionBarHtml.includes("$") ? "$" : "₦");
        const modalPriceMatch = modalHtml.match(/<span[^>]*productPriceText[^>]*>([^<]+)<\/span>/);
        const barPriceMatch = actionBarHtml.match(/<span[^>]*productPriceText[^>]*>([^<]+)<\/span>/);
        expect(modalPriceMatch?.[1]).toBe(barPriceMatch?.[1]);
      }
    }

    // AdTextReaderModal hides personal admin avatar & gender on platform posts, keeps them for regular posts
    capturedAvatarProps.length = 0;
    const { AdTextReaderModal } = await import("../../components/ui/ad-card/AdTextReaderModal");
    renderToStaticMarkup(
      React.createElement(AdTextReaderModal, {
        ...baseBarProps,
        ad: {
          id: "reader-plat",
          ad_type: "business",
          post_style: "branded",
          is_admin_post: true,
          gender: "female",
        } as any,
        advertiserProfile: adminProfile,
        isTextReaderClosing: false,
        closeTextReader: vi.fn(),
        adWordCount: 10,
        showReaderMenu: false,
        setShowReaderMenu: vi.fn(),
        formattedAdContent: "Platform announcement body",
        formatTimestamp: () => "Just now",
      })
    );
    expect(capturedAvatarProps).toHaveLength(1);
    expect(capturedAvatarProps[0].src).toBeUndefined();
    expect(capturedAvatarProps[0].gender).toBeNull();

    // Control check: non-platform post keeps advertiser avatar & gender in AdTextReaderModal
    capturedAvatarProps.length = 0;
    renderToStaticMarkup(
      React.createElement(AdTextReaderModal, {
        ...baseBarProps,
        isPlatformPost: false,
        ad: {
          id: "reader-reg",
          ad_type: "business",
          post_style: "standard",
          is_admin_post: false,
        } as any,
        advertiserProfile: adminProfile,
        isTextReaderClosing: false,
        closeTextReader: vi.fn(),
        adWordCount: 10,
        showReaderMenu: false,
        setShowReaderMenu: vi.fn(),
        formattedAdContent: "Regular ad body",
        formatTimestamp: () => "Just now",
      })
    );
    expect(capturedAvatarProps).toHaveLength(1);
    expect(capturedAvatarProps[0].src).toBe(adminProfile.profileImage);
    expect(capturedAvatarProps[0].gender).toBe("female");

    // AdCardHeaderRow never renders "Mutual Ad" for platform posts even if mutual flags leak
    const { AdCardHeaderRow } = await import("../../components/ui/ad-card/AdCardHeaderAndBody");
    const platHeaderHtml = renderToStaticMarkup(
      React.createElement(AdCardHeaderRow, {
        ad: {
          id: "hdr-plat",
          ad_type: "business",
          post_style: "branded",
          is_admin_post: true,
        } as any,
        advertiserProfile: null,
        brandName: "Team",
        brandHandle: "",
        isBrandedAdminPost: true,
        isPlatformPost: true,
        isMutualTarget: true,
        isAlreadyMutual: true,
        showThreeDotMenu: false,
        onToggleMenu: vi.fn(),
        onDismiss: vi.fn(),
        onShowToast: vi.fn(),
      })
    );
    expect(platHeaderHtml).not.toContain("Mutual Ad");
    expect(platHeaderHtml).toContain(">Ad<");

    // useAdCardDerivedMeta.ts guards encrypted custom brand names
    const derivedMetaSrc = readRepoFile("components/ui/ad-card/useAdCardDerivedMeta.ts");
    expect(derivedMetaSrc).toContain("!/^enc:v[12]:/.test(cleaned)");

    vi.unstubAllGlobals();
  });
});
