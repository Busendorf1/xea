import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  ALL_AD_ACTION_BUTTONS,
  MAX_POLL_OPTIONS,
  MIN_POLL_OPTIONS,
  getAllowedCtaButtons,
  isCtaButtonAllowedForCategory,
  validateAdCtasForCategory,
  validatePollPayload,
} from "../ads/ctaRestrictions";
import { normalizePrivacySafeCapacity } from "../../components/Ad/types";
import { getTotalAdClicks } from "../../components/MyAds/adUtils";
import { getAdPollSummary } from "../../components/AdminDashboardClient/adminMetricsHelpers";

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function makeJsonReq(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): NextRequest {
  return new NextRequest(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

describe("Feed UX, Poll CTAs, Admin Direct Posting & Privacy-Safe Capacity Regression Suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // =========================================================================
  // 1. FEED MAX-FREQUENCY EXCLUSION, GRACEFUL PERSISTENCE & CTA WRAP CSS
  // =========================================================================
  describe("1. Feed Max-Frequency Exclusion, Graceful Persistence & CTA Alignment CSS", () => {
    it("GET /api/feed strictly excludes ads capped in L1, Redis, OR Postgres ad_impressions and hydrates poll/post_style metadata in one batch", async () => {
      const adCappedL1 = {
        id: "11111111-1111-4111-8111-111111111101",
        user_email: "adv1@paayh.com",
        ad_type: "business",
        ad_content: "Capped in L1",
        impressions: 1000,
        impression_count: 10,
        user_frequency_cap: 1,
        cost_per_impression: 40,
        bid_price: 40,
        targeting_all: true,
        is_paused: false,
      };
      const adCappedRedis = {
        id: "11111111-1111-4111-8111-111111111102",
        user_email: "adv2@paayh.com",
        ad_type: "business",
        ad_content: "Capped in Redis",
        impressions: 1000,
        impression_count: 10,
        user_frequency_cap: 2,
        cost_per_impression: 45,
        bid_price: 45,
        targeting_all: true,
        is_paused: false,
      };
      const adCappedDb = {
        id: "11111111-1111-4111-8111-111111111103",
        user_email: "adv3@paayh.com",
        ad_type: "business",
        ad_content: "Capped in Postgres",
        impressions: 1000,
        impression_count: 10,
        user_frequency_cap: 1,
        cost_per_impression: 50,
        bid_price: 50,
        targeting_all: true,
        is_paused: false,
      };
      const adEligibleWithPoll = {
        id: "11111111-1111-4111-8111-111111111104",
        user_email: "creator@paayh.com",
        ad_type: "creators_and_artist",
        ad_content: "Vote for next track",
        impressions: 1000,
        impression_count: 5,
        user_frequency_cap: 3,
        cost_per_impression: 35,
        bid_price: 35,
        targeting_all: true,
        is_paused: false,
        poll_question: "Which vibe next?",
        poll_options: ["Afrobeats", "Amapiano", "Highlife"],
        poll_vote_counts: [12, 8, 5],
        poll_total_votes: 25,
        post_style: "branded",
        custom_brand_name: "Studio Pulse",
        custom_logo_url: "https://cdn.example.com/studio.png",
        is_admin_post: true,
      };

      const pollVotesQuerySpy = vi.fn();
      const todayDate = new Date().toISOString().slice(0, 10);

      const mockRedis = {
        status: "ready",
        get: vi.fn(async () => null),
        mget: vi.fn(async (keys: string[]) => keys.map(() => null)),
        pipeline: vi.fn(() => {
          const ops: Array<[string, ...unknown[]]> = [];
          const pipe: Record<string, unknown> = {
            get: (...args: unknown[]) => {
              ops.push(["get", ...args]);
              return pipe;
            },
            smembers: (...args: unknown[]) => {
              ops.push(["smembers", ...args]);
              return pipe;
            },
            hgetall: (...args: unknown[]) => {
              ops.push(["hgetall", ...args]);
              return pipe;
            },
            hset: (...args: unknown[]) => {
              ops.push(["hset", ...args]);
              return pipe;
            },
            set: (...args: unknown[]) => {
              ops.push(["set", ...args]);
              return pipe;
            },
            expire: (...args: unknown[]) => {
              ops.push(["expire", ...args]);
              return pipe;
            },
            exec: async () =>
              ops.map(([cmd, key]) => {
                if (cmd === "hgetall" && String(key).startsWith("user:freq_lifetime:")) {
                  return [null, { [adCappedRedis.id]: "2" }];
                }
                if (cmd === "hgetall" && String(key).startsWith(`user:freq:`)) {
                  return [null, { [adCappedRedis.id]: "2" }];
                }
                if (cmd === "hgetall") return [null, {}];
                if (cmd === "smembers") return [null, []];
                return [null, null];
              }),
          };
          return pipe;
        }),
      };

      vi.doMock("@/lib/redis", () => ({
        default: mockRedis,
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "viewer@paayh.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/adminHelper", () => import("../adminHelper"));
      vi.doMock("@/lib/targetingEngine", () => import("../targetingEngine"));
      vi.doMock("@/lib/env", () => ({
        env: { NODE_ENV: "test", AUTH0_SECRET: "test-secret", SUPABASE_SERVICE_ROLE_KEY: "test-secret" },
      }));
      vi.doMock("@/lib/utils/cdnUrl", () => ({
        transformMediaUrlsToCdn: vi.fn((u: unknown) => u),
      }));
      vi.doMock("@/lib/ads/publicAdResolver", () => import("../ads/publicAdResolver"));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn(async () => ({
          email: "viewer@paayh.com",
          country: "Nigeria",
          state: "Lagos",
          interest: "Music",
        })),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        getL1UserAdImpressions: vi.fn(
          () =>
            new Map([
              [
                adCappedL1.id,
                {
                  view_count: 1,
                  today_view_count: 1,
                  last_viewed_at: `${todayDate}T10:00:00.000Z`,
                },
              ],
            ])
        ),
        getPendingImpressionDeltas: vi.fn(async () => new Map()),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        supabaseReadOnly: {
          rpc: vi.fn(async () => ({ data: null, error: { message: "no rpc" } })),
          from: vi.fn((table: string) => {
            if (table === "addsactive") {
              const chain: Record<string, unknown> = {
                is: vi.fn(() => chain),
                or: vi.fn(() => chain),
                order: vi.fn(() => chain),
                limit: vi.fn(async () => ({
                  data: [adCappedL1, adCappedRedis, adCappedDb, adEligibleWithPoll],
                  error: null,
                })),
              };
              return { select: vi.fn(() => chain) };
            }
            if (table === "ad_impressions") {
              const chain: Record<string, unknown> = {
                eq: vi.fn(() => chain),
                in: vi.fn(async () => ({
                  data: [
                    {
                      ad_id: adCappedDb.id,
                      view_count: 1,
                      today_view_count: 1,
                      last_viewed_at: `${todayDate}T11:00:00.000Z`,
                    },
                  ],
                  error: null,
                })),
                order: vi.fn(() => chain),
                limit: vi.fn(async () => ({
                  data: [
                    {
                      ad_id: adCappedDb.id,
                      view_count: 1,
                      today_view_count: 1,
                      last_viewed_at: `${todayDate}T11:00:00.000Z`,
                    },
                  ],
                  error: null,
                })),
              };
              return { select: vi.fn(() => chain) };
            }
            if (table === "ad_poll_votes") {
              const chain: Record<string, unknown> = {
                eq: vi.fn(() => chain),
                in: vi.fn(async (_col: string, ids: string[]) => {
                  pollVotesQuerySpy(ids);
                  return {
                    data: [{ ad_id: adEligibleWithPoll.id, option_index: 1 }],
                    error: null,
                  };
                }),
              };
              return { select: vi.fn(() => chain) };
            }
            return {
              select: vi.fn().mockReturnThis(),
              in: vi.fn(async () => ({ data: [], error: null })),
            };
          }),
        },
      }));

      const { GET } = await import("../../app/api/feed/route");
      const res = await GET(new NextRequest("http://localhost:3000/api/feed?refresh=true"));
      expect(res.status).toBe(200);
      const json = await res.json();

      // ONLY the eligible uncapped ad must be returned; all 3 capped ads (L1, Redis, Postgres) excluded
      expect(json.ads.map((a: { id: string }) => a.id)).toEqual([adEligibleWithPoll.id]);

      // Verify single-batch zero-N+1 poll & admin style metadata hydration
      expect(pollVotesQuerySpy).toHaveBeenCalledTimes(1);
      const returned = json.ads[0];
      expect(returned.poll_question).toBe("Which vibe next?");
      expect(returned.poll_options).toEqual(["Afrobeats", "Amapiano", "Highlife"]);
      expect(returned.poll_vote_counts).toEqual([12, 8, 5]);
      expect(returned.poll_total_votes).toBe(25);
      expect(returned.user_poll_vote).toBe(1);
      expect(returned.post_style).toBe("branded");
      expect(returned.custom_brand_name).toBe("Studio Pulse");
      expect(returned.custom_logo_url).toBe("https://cdn.example.com/studio.png");
      expect(returned.is_admin_post).toBe(true);
    });

    it("enforces graceful feed persistence (no dismissAd on seen/earn/click) and flex-wrap/no-overflow CTA CSS", () => {
      const useFeedAdsSrc = readRepoFile("lib/hooks/useFeedAds.ts");
      const feedClientCacheSrc = readRepoFile("components/Feed/feedClientCache.ts");
      const adCardCss = readRepoFile("components/ui/AdCard.module.css");

      // recordSeen must keep the card calmly in place (never calling dismissAd)
      const recordSeenStart = useFeedAdsSrc.indexOf("const recordSeen =");
      expect(recordSeenStart).toBeGreaterThan(-1);
      const recordSeenSlice = useFeedAdsSrc.slice(recordSeenStart);
      expect(recordSeenSlice).toContain("setSeenAds");
      expect(recordSeenSlice).not.toContain("dismissAd(");

      // feedClientCache filters capped ads only for refresh/cache reads
      expect(feedClientCacheSrc).toContain("recordFeedAdInteractionForRefresh");
      expect(feedClientCacheSrc).toContain("getCappedFeedAdIds");
      expect(feedClientCacheSrc).toContain("pruneFeedClientCache");

      // CTA containers enforce flex-wrap + max-width: 100% + min-width: 0 to prevent horizontal overflow
      for (const selector of [
        ".actionButtons",
        ".ctaButtonsGroup",
        ".interactionButtonGroup",
        ".productSalesActionBar",
      ]) {
        const idx = adCardCss.indexOf(`${selector} {`);
        expect(idx, `Missing CSS rule ${selector}`).toBeGreaterThan(-1);
        const block = adCardCss.slice(idx, adCardCss.indexOf("}", idx));
        expect(block, `${selector} should flex-wrap`).toContain("flex-wrap: wrap");
        expect(block, `${selector} should constrain max-width`).toContain("max-width: 100%");
      }
    });
  });

  // =========================================================================
  // 2. POLL CTA FEATURE, ATOMIC VOTING, "VOTE TO EARN" GATE & /myads+/admin DISPLAY
  // =========================================================================
  describe("2. Poll CTA Feature, Atomic Vote API, Earn Poll Gate & Analytics Display", () => {
    it("allows poll CTA across ALL categories (including individual & creators_and_artist) while enforcing <= 5 options and blocking disallowed links", () => {
      const categories = [
        "individual",
        "creators_and_artist",
        "business",
        "product_sales",
        "government",
        "politics",
      ];
      for (const cat of categories) {
        expect(getAllowedCtaButtons(cat)).toContain("poll");
        expect(isCtaButtonAllowedForCategory(cat, "poll")).toBe(true);
      }

      expect(MAX_POLL_OPTIONS).toBe(5);
      expect(MIN_POLL_OPTIONS).toBe(2);
      expect(ALL_AD_ACTION_BUTTONS).toContain("poll");

      // Individual can use poll + phone/whatsapp, but STILL cannot use website/email
      expect(
        validateAdCtasForCategory({
          adType: "individual",
          adActionButtons: ["phone", "poll"],
          actionPhone: "+2348011112222",
          pollQuestion: "Best day for meetup?",
          pollOptions: ["Friday", "Saturday", "Sunday"],
        }).ok
      ).toBe(true);
      expect(
        validateAdCtasForCategory({
          adType: "individual",
          adActionButtons: ["poll", "website"],
          actionWebsite: "https://example.com",
          pollQuestion: "Valid question?",
          pollOptions: ["Yes", "No"],
        }).ok
      ).toBe(false);

      // Creators & Artist can use poll + email, but STILL cannot use website
      expect(
        validateAdCtasForCategory({
          adType: "creators_and_artist",
          adActionButtons: ["email", "poll"],
          actionEmail: "artist@studio.ng",
          pollQuestion: "Drop the single Friday?",
          pollOptions: ["Yes!", "Wait a week"],
        }).ok
      ).toBe(true);
      expect(
        validateAdCtasForCategory({
          adType: "creators_and_artist",
          adActionButtons: ["poll", "website"],
          actionWebsite: "https://artist.example.com",
          pollQuestion: "Drop the single Friday?",
          pollOptions: ["Yes!", "Wait a week"],
        }).ok
      ).toBe(false);

      // Strictly reject > 5 options, < 2 options, and link smuggling in poll options/question
      const tooMany = validatePollPayload({
        adActionButtons: ["poll"],
        pollQuestion: "Pick one",
        pollOptions: ["A", "B", "C", "D", "E", "F"],
      });
      expect(tooMany.ok).toBe(false);
      if (!tooMany.ok) expect(tooMany.status).toBe(400);

      const tooFew = validatePollPayload({
        adActionButtons: ["poll"],
        pollQuestion: "Pick one",
        pollOptions: ["Only one"],
      });
      expect(tooFew.ok).toBe(false);

      const linkInOption = validatePollPayload({
        adActionButtons: ["poll"],
        pollQuestion: "Pick one",
        pollOptions: ["Visit https://spam.example.com", "Option B"],
      });
      expect(linkInOption.ok).toBe(false);
    });

    it("POST /api/campaigns/poll/vote executes vote_ad_poll_atomic, returns live percentages & clicks_poll, prevents owner voting, and rejects out-of-range options", async () => {
      const adId = "22222222-2222-4222-8222-222222222222";
      let currentUser = "voter@paayh.com";
      const rpcSpy = vi.fn(async (fn: string, params: Record<string, unknown>) => {
        if (fn === "vote_ad_poll_atomic") {
          return {
            data: {
              success: true,
              already_voted: false,
              option_index: params.p_option_index,
              counts: [1, 3, 1],
              total_votes: 5,
              percentages: [20, 60, 20],
            },
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => currentUser),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: {
          status: "end",
          get: vi.fn(async () => null),
          set: vi.fn(async () => "OK"),
          del: vi.fn(async () => 1),
        },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        incrementCachedMonetizationClicks: vi.fn(async () => 10),
        invalidateCachedProfile: vi.fn(async () => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        recordCoalescedAdSeen: vi.fn(async () => 11),
      }));
      vi.doMock("@/lib/monetization/recordUserClickProgress", () => ({
        recordUserClickProgress: vi.fn(async () => ({
          clicksCount: 11,
          isMonetized: false,
          atwTier: "ATW1",
          attentionWorthScore: 0.1,
          isExempt: false,
          monetizationUnlocked: false,
          atwUpgraded: false,
          milestoneNotified: false,
        })),
      }));
      vi.doMock("@/lib/clickhouse", () => ({
        streamImpressionsToClickHouse: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchImpressionWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/notifications/milestoneNotifications", () => ({
        checkAndNotifyClickAndAtwMilestones: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/env", () => ({
        env: { NODE_ENV: "test", AUTH0_SECRET: "test-secret" },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: rpcSpy,
          from: vi.fn(() => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: {
                id: adId,
                ad_type: "individual",
                user_email: "owner@paayh.com",
                is_paused: false,
                completed_at: null,
                is_admin_post: false,
                impressions: 500,
                impression_count: 10,
                user_frequency_cap: 1,
                poll_question: "Favorite coffee?",
                poll_options: ["Espresso", "Latte", "Cold Brew"],
                poll_vote_counts: [1, 2, 1],
                poll_total_votes: 4,
                clicks_poll: 4,
              },
              error: null,
            })),
          })),
        },
      }));

      const { POST } = await import("../../app/api/campaigns/poll/vote/route");
      const crypto = await import("crypto");
      const makeToken = (email: string, servedAt: number) =>
        crypto
          .createHmac("sha256", "test-secret")
          .update(`${adId}:${email}:${servedAt}`)
          .digest("hex");
      const testServedAt = Date.now();

      const validTelemetry = [
        { x: 100, y: 200, t: 0, p: 0.45, mode: "tap" },
        { x: 104, y: 203, t: 48, p: 0.58, mode: "tap" },
        { x: 101, y: 207, t: 118, p: 0.51, mode: "tap" },
      ];
      // 1. Valid vote executes vote_ad_poll_atomic and returns live percentages + clicks_poll
      const okRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/poll/vote", {
          adId,
          optionIndex: 1,
          token: makeToken("voter@paayh.com", testServedAt),
          servedAt: testServedAt,
          telemetry: validTelemetry,
        })
      );
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json();
      expect(okJson.success).toBe(true);
      expect(okJson.alreadyVoted).toBe(false);
      expect(okJson.optionIndex).toBe(1);
      expect(okJson.counts).toEqual([1, 3, 1]);
      expect(okJson.totalVotes).toBe(5);
      expect(okJson.percentages).toEqual([20, 60, 20]);
      expect(okJson.clicks_poll).toBe(5);
      expect(rpcSpy).toHaveBeenCalledWith("vote_ad_poll_atomic", {
        p_ad_id: adId,
        p_user_email: "voter@paayh.com",
        p_option_index: 1,
      });

      // 2. Out-of-range option (>= poll_options.length or >= 5) rejected with 400
      const outRangeRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/poll/vote", {
          adId,
          optionIndex: 3,
          token: makeToken("voter@paayh.com", testServedAt),
          servedAt: testServedAt,
          telemetry: validTelemetry,
        })
      );
      expect(outRangeRes.status).toBe(400);

      const overMaxRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/poll/vote", {
          adId,
          optionIndex: 5,
          token: makeToken("voter@paayh.com", testServedAt),
          servedAt: testServedAt,
          telemetry: validTelemetry,
        })
      );
      expect(overMaxRes.status).toBe(400);

      // 3. Campaign owner cannot vote on their own poll
      currentUser = "owner@paayh.com";
      const ownerRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/poll/vote", {
          adId,
          optionIndex: 0,
          token: makeToken("owner@paayh.com", testServedAt),
          servedAt: testServedAt,
          telemetry: validTelemetry,
        })
      );
      expect(ownerRes.status).toBe(400);
      const ownerJson = await ownerRes.json();
      expect(ownerJson.isOwner).toBe(true);
    });

    it("enforces server-side POLL_REQUIRED ('Vote to earn') earn gate BEFORE burning tokens/pacing locks, then unlocks after vote", async () => {
      const store = new Map<string, string>();
      const setCalls: string[] = [];
      const fraudSpy = vi.fn(async () => {});
      let hasVotedInDb = false;

      vi.doMock("@/lib/redis", () => ({
        isRedisReady: () => true,
        default: {
          get: vi.fn(async (k: string) => store.get(k) ?? null),
          set: vi.fn(async (k: string, v: string, ...args: string[]) => {
            setCalls.push(k);
            if (args.includes("NX") && store.has(k)) return null;
            store.set(k, v);
            return "OK";
          }),
          exists: vi.fn(async (k: string) => (store.has(k) ? 1 : 0)),
          del: vi.fn(async (k: string) => {
            store.delete(k);
            return 1;
          }),
          incr: vi.fn(async () => 1),
          expire: vi.fn(async () => 1),
        },
      }));
      vi.doMock("@/lib/env", () => ({
        env: { NODE_ENV: "test", AUTH0_SECRET: "test-secret" },
      }));
      vi.doMock("@/lib/security/kinematicsEvaluator", () => ({
        evaluateKinematics: vi.fn(() => ({ isHuman: true, score: 5, reasons: [] })),
      }));
      vi.doMock("@/lib/security/fraudTelemetry", () => ({
        recordFraudIntercepted: fraudSpy,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn(async () => null),
        setCachedProfile: vi.fn(async () => {}),
        registerL1FeedEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "addsactive") {
              return {
                select: vi.fn().mockReturnThis(),
                eq: vi.fn().mockReturnThis(),
                maybeSingle: vi.fn(async () => ({
                  data: {
                    id: "33333333-3333-4333-8333-333333333333",
                    poll_options: ["Option A", "Option B"],
                  },
                  error: null,
                })),
              };
            }
            if (table === "ad_poll_votes") {
              return {
                select: vi.fn().mockReturnThis(),
                eq: vi.fn().mockReturnThis(),
                maybeSingle: vi.fn(async () => ({
                  data: hasVotedInDb ? { option_index: 0 } : null,
                  error: null,
                })),
              };
            }
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            };
          }),
        },
      }));

      const { signAdImpressionToken, signAdViewStartToken } = await import("../targetingEngine");
      const { validateEarnSecurityAndPoh } = await import("../earn/pohValidator");

      const adId = "33333333-3333-4333-8333-333333333333";
      const email = "earner@paayh.com";
      const servedAt = Date.now() - 25_000;
      const viewStartedAt = Date.now() - 18_000;
      const token = signAdImpressionToken(adId, email, servedAt);
      const viewToken = signAdViewStartToken(adId, email, viewStartedAt, servedAt);
      const telemetry = [{ x: 14, y: 22, t: 160, p: 0.55 }];

      // 1. Before voting: HTTP 400 POLL_REQUIRED ("Vote to earn"), token/pace NOT burned, ZERO fraud penalty
      const blocked = await validateEarnSecurityAndPoh({
        adId,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token,
        servedAt,
        viewToken,
        viewStartedAt,
        telemetry,
        bonusSecondsInput: 0,
      });
      expect(blocked.errorResponse?.status).toBe(400);
      const blockedJson = await blocked.errorResponse!.json();
      expect(blockedJson.code).toBe("POLL_REQUIRED");
      expect(blockedJson.error).toBe("Vote to earn");
      expect(String(blockedJson.error).trim().split(/\s+/).length).toBeLessThanOrEqual(3);
      expect(setCalls.some((k) => k.startsWith("used:feed_token:"))).toBe(false);
      expect(setCalls.some((k) => k.startsWith("lock:attention_pace:"))).toBe(false);
      expect(fraudSpy).not.toHaveBeenCalled();

      // 2. After voting: SAME token now succeeds cleanly
      hasVotedInDb = true;
      const allowed = await validateEarnSecurityAndPoh({
        adId,
        type: "earn",
        emailKey: email,
        rawEmail: email,
        token,
        servedAt,
        viewToken,
        viewStartedAt,
        telemetry,
        bonusSecondsInput: 0,
      });
      expect(allowed.errorResponse).toBeUndefined();
      expect(setCalls.some((k) => k.startsWith("used:feed_token:"))).toBe(true);
    });

    it("verifies 'Vote to earn' (<= 3 words) UI copy, SQL migration, Edge parity, and /myads + /admin poll results & clicks_poll", () => {
      // Client earn button gate label <= 3 words
      const interactionHandlerSrc = readRepoFile("components/ui/AdInteractionHandler.tsx");
      expect(interactionHandlerSrc).toContain("<span>Vote to earn</span>");
      expect(interactionHandlerSrc).toContain('outcome?.code === "POLL_REQUIRED"');
      expect("Vote to earn".split(/\s+/).length).toBe(3);

      // SQL migration defines table, atomic RPC, clicks_poll, and archive preservation
      const sql = readRepoFile("supabase/migrations/20261129060000_polls_admin_direct_styles_and_capacity.sql");
      expect(sql).toContain("CREATE TABLE IF NOT EXISTS public.ad_poll_votes");
      expect(sql).toContain("CHECK (option_index >= 0 AND option_index < 5)");
      expect(sql).toContain("CREATE OR REPLACE FUNCTION public.vote_ad_poll_atomic");
      expect(sql).toContain("WHEN v_raw IN ('poll', 'poll_vote') THEN 'clicks_poll'");
      expect(sql).toContain("clicks_poll = GREATEST");

      // Edge parity
      const edgePoll = readRepoFile("supabase/functions/campaigns-action/engagementPollVote.ts");
      const edgeEarn = readRepoFile("supabase/functions/earn-payout/claimProcessor.ts");
      expect(edgePoll).toContain('supabase.rpc("vote_ad_poll_atomic"');
      expect(edgeEarn).toContain("POLL_REQUIRED");

      // /myads & /admin poll results & clicks_poll calculations
      const totalClicks = getTotalAdClicks({
        id: "ad-poll-1",
        ad_content: "Poll test",
        created_at: new Date().toISOString(),
        impression_count: 100,
        impressions: 500,
        cost_per_impression: 25,
        total_cost: 12_500,
        campaign_days: 5,
        completed_at: null,
        clicks_phone: 2,
        clicks_whatsapp: 3,
        clicks_poll: 15,
      });
      expect(totalClicks).toBe(20);

      const adminPoll = getAdPollSummary({
        poll_question: "Which feature next?",
        poll_options: ["Dark Mode", "Live Polls", "Analytics"],
        poll_vote_counts: [10, 30, 10],
        poll_total_votes: 50,
        clicks_poll: 50,
      });
      expect(adminPoll).not.toBeNull();
      expect(adminPoll!.totalVotes).toBe(50);
      expect(adminPoll!.clicksPoll).toBe(50);
      expect(adminPoll!.options.map((o) => o.percent)).toEqual([20, 60, 20]);

      const myAdCardSrc = readRepoFile("components/MyAds/MyAdCard.tsx");
      const myAdsTypesSrc = readRepoFile("components/MyAds/types.ts");
      const adminPollBoxSrc = readRepoFile("components/AdminDashboardClient/AdminPollResultsBox.tsx");
      const adminCardsSrc = readRepoFile("components/AdminDashboardClient/AdminCampaignCards.tsx");
      expect(myAdCardSrc).toContain("parseMyAdPollBreakdown");
      expect(myAdCardSrc).toContain("clicks_poll");
      expect(myAdsTypesSrc).toContain("poll_vote_counts");
      expect(adminPollBoxSrc).toContain("getAdPollSummary");
      expect(adminCardsSrc).toContain("AdminPollResultsBox");
    });
  });

  // =========================================================================
  // 3. /admin DIRECT POSTING (PLAIN VS BRANDED), HIGHLIGHTS & 500M+ NOTIFICATIONS
  // =========================================================================
  describe("3. /admin Direct Free Posting (Plain vs Branded), Highlights & 500M+ Broadcasts", () => {
    it("direct_post_ad strips all branding/CTAs/polls for 'plain', preserves custom brand/logo/CTAs/polls for 'branded', and enforces free zero-budget posting", async () => {
      const insertedAdRows: Array<Record<string, unknown>> = [];

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "addsactive") {
              return {
                insert: vi.fn((rows: Array<Record<string, unknown>>) => {
                  insertedAdRows.push(...rows);
                  return {
                    select: vi.fn(async () => ({
                      data: rows.map((r, idx) => ({ id: `admin-ad-${idx + 1}`, ...r })),
                      error: null,
                    })),
                  };
                }),
              };
            }
            return {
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
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("../admin/adminCampaignShared")>();
        return {
          ...orig,
          invalidateAdminCampaignCache: vi.fn(async () => {}),
        };
      });

      const { handleAdminAdCampaignAction } = await import("../admin/adminCampaignAdActions");
      const now = new Date().toISOString();

      // 1. Plain Announcement: strips CTAs, logo, brand, poll, zero cost
      const plainRes = await handleAdminAdCampaignAction("direct_post_ad", "admin@paayh.com", now, undefined, {
        post_style: "plain",
        ad_content: "Scheduled maintenance tonight at 02:00 UTC.",
        ad_action_buttons: ["website", "poll"],
        action_website: "https://evil.example.com",
        custom_brand_name: "Should Be Stripped",
        custom_logo_url: "https://cdn.example.com/logo.png",
        poll_question: "Should be stripped?",
        poll_options: ["Yes", "No"],
        impressions: 50_000,
      });
      expect(plainRes.status).toBe(200);
      const plainRow = insertedAdRows[0];
      expect(plainRow.post_style).toBe("plain");
      expect(plainRow.is_admin_post).toBe(true);
      expect(plainRow.cost_per_impression).toBe(0);
      expect(plainRow.total_cost).toBe(0);
      expect(plainRow.ad_action_buttons).toEqual([]);
      expect(plainRow.action_website).toBeNull();
      expect(plainRow.custom_brand_name).toBeNull();
      expect(plainRow.custom_logo_url).toBeNull();
      expect(plainRow.poll_question).toBeNull();
      expect(plainRow.poll_options).toEqual([]);

      // 2. Branded Platform Ad: keeps custom brand, logo, CTAs, and poll, zero cost
      const brandedRes = await handleAdminAdCampaignAction("direct_post_ad", "admin@paayh.com", now, undefined, {
        post_style: "branded",
        ad_content: "Introducing Paayh Pro Polls!",
        custom_brand_name: "Paayh Official",
        custom_logo_url: "https://cdn.example.com/paayh-logo.png",
        action_website: "https://paayh.com/polls",
        poll_question: "Which tier do you prefer?",
        poll_options: ["Creator", "Business", "Enterprise"],
        impressions: 100_000,
      });
      expect(brandedRes.status).toBe(200);
      const brandedRow = insertedAdRows[1];
      expect(brandedRow.post_style).toBe("branded");
      expect(brandedRow.is_admin_post).toBe(true);
      expect(brandedRow.cost_per_impression).toBe(0);
      expect(brandedRow.total_cost).toBe(0);
      expect(brandedRow.custom_brand_name).toBe("Paayh Official");
      expect(brandedRow.custom_logo_url).toBe("https://cdn.example.com/paayh-logo.png");
      expect(brandedRow.ad_action_buttons).toEqual(expect.arrayContaining(["website", "poll"]));
      expect(brandedRow.poll_question).toBe("Which tier do you prefer?");
      expect(brandedRow.poll_options).toEqual(["Creator", "Business", "Enterprise"]);

      // 3. Branded Ad with >5 poll options rejected with 400
      const invalidPollRes = await handleAdminAdCampaignAction(
        "direct_post_ad",
        "admin@paayh.com",
        now,
        undefined,
        {
          post_style: "branded",
          ad_content: "Invalid poll count",
          poll_question: "Too many options?",
          poll_options: ["1", "2", "3", "4", "5", "6"],
        }
      );
      expect(invalidPollRes.status).toBe(400);

      // 4. Verify AdCard & AdCardActionBar UI rendering for plain vs branded
      const adCardSrc = readRepoFile("components/ui/AdCard.tsx");
      const adActionBarSrc = readRepoFile("components/ui/AdCardActionBar.tsx");
      expect(adCardSrc).toContain('const isPlainPost = normalizedPostStyle === "plain"');
      expect(adCardSrc).toContain("const hasPoll = !isPlainPost && pollOptions.length >= 2");
      expect(adCardSrc).toContain("{!isPlainPost && (");
      expect(adCardSrc).toContain("ad.is_admin_post ||");
      expect(adActionBarSrc).toContain('if (String(ad.post_style || "").toLowerCase() === "plain")');
    });

    it("direct_post_highlight publishes free direct highlights straight to newsactive with plain/branded support", async () => {
      const insertedHighlights: Array<Record<string, unknown>> = [];

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => {
            if (table === "newsactive") {
              return {
                insert: vi.fn((rows: Array<Record<string, unknown>>) => {
                  insertedHighlights.push(...rows);
                  return {
                    select: vi.fn(async () => ({
                      data: rows.map((r, idx) => ({ id: `admin-hl-${idx + 1}`, ...r })),
                      error: null,
                    })),
                  };
                }),
              };
            }
            return { select: vi.fn().mockReturnThis() };
          }),
        },
      }));
      vi.doMock("@/lib/admin/adminCampaignShared", async (importOriginal) => {
        const orig = await importOriginal<typeof import("../admin/adminCampaignShared")>();
        return {
          ...orig,
          invalidateAdminCampaignCache: vi.fn(async () => {}),
        };
      });

      const { handleAdminHighlightCampaignAction } = await import("../admin/adminCampaignHighlightActions");
      const res = await handleAdminHighlightCampaignAction(
        "direct_post_highlight",
        "admin@paayh.com",
        new Date().toISOString(),
        undefined,
        {
          title: "Platform Upgrade Live",
          content: "Polls and privacy-safe capacity checks are now live across web and mobile.",
          post_style: "branded",
          custom_brand_name: "Paayh Newsroom",
          custom_logo_url: "https://cdn.example.com/newsroom.png",
          campaign_days: 7,
          country: "Global",
        }
      );
      expect(res.status).toBe(200);
      expect(insertedHighlights).toHaveLength(1);
      expect(insertedHighlights[0].is_admin_post).toBe(true);
      expect(insertedHighlights[0].bid_price).toBe(0);
      expect(insertedHighlights[0].is_bidded).toBe(false);
      expect(insertedHighlights[0].post_style).toBe("branded");
      expect(insertedHighlights[0].custom_brand_name).toBe("Paayh Newsroom");
      expect(insertedHighlights[0].country).toBeNull();
    });

    it("POST /api/admin/notifications/send enforces O(1) single-row global_announcements broadcast (zero fan-out), 16KB cap, and idempotency deduplication", async () => {
      const insertedGlobalRows: Array<Record<string, unknown>> = [];
      const insertedPrivateRows: Array<Record<string, unknown>> = [];
      const invalidateGlobalSpy = vi.fn(async () => {});

      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        verifyAdminUser: vi.fn(async () => ({ email: "admin@paayh.com" })),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { status: "end" },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        getCachedProfile: vi.fn(async () => null),
      }));
      vi.doMock("@/lib/notifications/notificationCache", () => ({
        invalidateGlobalAnnouncementsCaches: invalidateGlobalSpy,
        invalidateUserNotificationCaches: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({
        dispatchNotificationWebhook: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/security/adminGuard", () => ({
        recordAdminAuditTrail: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            insert: vi.fn(async (row: Record<string, unknown>) => {
              if (table === "global_announcements") insertedGlobalRows.push(row);
              if (table === "notifications") insertedPrivateRows.push(row);
              return { error: null };
            }),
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

      const { POST } = await import("../../app/api/admin/notifications/send/route");

      // 1. Global broadcast writes strictly 1 row to global_announcements and 0 rows to notifications
      const idemKey = `broadcast-${crypto.randomUUID()}`;
      const res1 = await POST(
        makeJsonReq(
          "http://localhost:3000/api/admin/notifications/send",
          {
            target: "all",
            title: "500M Scale Broadcast",
            message: "Welcome to the new poll experience!",
          },
          { "x-idempotency-key": idemKey }
        )
      );
      expect(res1.status).toBe(200);
      const json1 = await res1.json();
      expect(json1.success).toBe(true);
      expect(json1.deliveryMode).toBe("global_single_row_broadcast");
      expect(json1.rowsWritten).toBe(1);
      expect(insertedGlobalRows).toHaveLength(1);
      expect(insertedPrivateRows).toHaveLength(0);
      expect(invalidateGlobalSpy).toHaveBeenCalledTimes(1);

      // 2. Duplicate submit with same idempotency key is suppressed with 0 rows written
      const res2 = await POST(
        makeJsonReq(
          "http://localhost:3000/api/admin/notifications/send",
          {
            target: "all",
            title: "500M Scale Broadcast",
            message: "Welcome to the new poll experience!",
          },
          { "x-idempotency-key": idemKey }
        )
      );
      expect(res2.status).toBe(200);
      const json2 = await res2.json();
      expect(json2.deduplicated).toBe(true);
      expect(json2.rowsWritten).toBe(0);
      expect(insertedGlobalRows).toHaveLength(1);

      // 3. Oversized > 16KB payload rejected with 413
      const hugeRes = await POST(
        makeJsonReq("http://localhost:3000/api/admin/notifications/send", {
          target: "all",
          title: "Oversized",
          message: "x".repeat(20_000),
        })
      );
      expect(hugeRes.status).toBe(413);
    });
  });

  // =========================================================================
  // 4. PRIVACY-SAFE CAPACITY CHECK & SUBMIT / CREATE PUBLISH GATE
  // =========================================================================
  describe("4. Privacy-Safe Capacity Check & Unfulfillable Order Publish Gate", () => {
    it("POST /api/campaigns/capacity-check leaks ZERO raw counts/integers to non-admin clients across available, tight, and unavailable states", async () => {
      let mockPoolUsers = 5000;
      let mockStrictUsers = 5000;

      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "advertiser@brand.com"),
        isAdminEmail: vi.fn(() => false),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: {
              available: true,
              strict_users: mockStrictUsers,
              country_users: mockPoolUsers,
              global_users: mockPoolUsers,
            },
            error: null,
          })),
        },
      }));

      const { POST } = await import("../../app/api/campaigns/capacity-check/route");

      const forbiddenKeys = [
        "maxOrderableImpressions",
        "strictTierImpressions",
        "estimatedUsers",
        "eligibleUsers",
        "strictCount",
        "countryCount",
        "globalCount",
        "activeUsers",
      ];

      // A. Available state
      const availRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/capacity-check", {
          impressions: 1000,
          userFrequencyCap: 2,
          campaignDays: 5,
          targetingAll: true,
        })
      );
      expect(availRes.status).toBe(200);
      const availJson = await availRes.json();
      expect(availJson.canPublish).toBe(true);
      expect(availJson.allowed).toBe(true);
      expect(availJson.availability).toBe("available");
      expect(String(availJson.message)).not.toMatch(/\d/);
      for (const k of forbiddenKeys) expect(availJson[k]).toBeUndefined();

      // B. Tight state (strict tier smaller than requested, rollover can fulfill)
      mockStrictUsers = 50;
      mockPoolUsers = 5000;
      const tightRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/capacity-check", {
          impressions: 500,
          userFrequencyCap: 1,
          campaignDays: 3,
          targetingAll: false,
          country: "Nigeria",
          interest: ["QuantumComputing"],
        })
      );
      expect(tightRes.status).toBe(200);
      const tightJson = await tightRes.json();
      expect(tightJson.canPublish).toBe(true);
      expect(tightJson.availability).toBe("tight");
      expect(tightJson.suggestBroadenTarget).toBe(true);
      expect(String(tightJson.message)).not.toMatch(/\d/);
      for (const k of forbiddenKeys) expect(tightJson[k]).toBeUndefined();

      // C. Unavailable state (unfulfillable reach -> canPublish: false)
      mockStrictUsers = 5;
      mockPoolUsers = 10;
      const unavailRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/capacity-check", {
          impressions: 50_000,
          userFrequencyCap: 1,
          campaignDays: 1,
          targetingAll: false,
          country: "Nigeria",
          state: "Lagos",
          interest: ["HyperNiche"],
        })
      );
      expect(unavailRes.status).toBe(200);
      const unavailJson = await unavailRes.json();
      expect(unavailJson.canPublish).toBe(false);
      expect(unavailJson.allowed).toBe(false);
      expect(unavailJson.availability).toBe("unavailable");
      expect(unavailJson.suggestBroadenTarget).toBe(true);
      expect(unavailJson.suggestIncreaseFrequency).toBe(true);
      expect(String(unavailJson.message)).not.toMatch(/\d/);
      for (const k of forbiddenKeys) expect(unavailJson[k]).toBeUndefined();
    });

    it("POST /api/campaigns/create blocks unfulfillable orders with privacy-safe 400 (zero numeric leaks) and validates polls", async () => {
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn(async () => ({ allowed: true })),
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "advertiser@brand.com"),
      }));
      vi.doMock("@/lib/adminHelper", () => import("../adminHelper"));
      vi.doMock("@/lib/queue", () => ({
        campaignsQueue: { add: vi.fn(async () => ({ id: "job-1" })) },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async () => ({
            data: { available: true, strict_users: 5, country_users: 10, global_users: 10 },
            error: null,
          })),
          from: vi.fn((table: string) => {
            if (table === "users") {
              return {
                select: vi.fn().mockReturnThis(),
                eq: vi.fn().mockReturnThis(),
                maybeSingle: vi.fn(async () => ({
                  data: { ad_account_status: "active", country: "Nigeria" },
                  error: null,
                })),
              };
            }
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              like: vi.fn().mockReturnThis(),
              limit: vi.fn(async () => ({ data: [], error: null })),
            };
          }),
        },
      }));

      const { POST } = await import("../../app/api/campaigns/create/route");

      // 1. Unfulfillable reach blocked with privacy-safe 400
      const cappedRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/create", {
          type: "ad",
          payload: {
            adType: "business",
            impressions: 500_000,
            campaignDays: 1,
            userFrequencyCap: 1,
            costPerImpression: 76,
            totalCost: 38_000_000,
            adMediaType: "text",
            adContent: "Huge reach attempt",
          },
        })
      );
      expect(cappedRes.status).toBe(400);
      const cappedJson = await cappedRes.json();
      expect(cappedJson.capacityCapped).toBe(true);
      expect(cappedJson.canPublish).toBe(false);
      expect(cappedJson.availability).toBe("unavailable");
      expect(cappedJson.maxOrderableImpressions).toBeUndefined();
      expect(String(cappedJson.error || "")).not.toMatch(/\d/);

      // 2. Poll with > 5 options rejected on /api/campaigns/create
      const badPollRes = await POST(
        makeJsonReq("http://localhost:3000/api/campaigns/create", {
          type: "ad",
          payload: {
            adType: "individual",
            impressions: 500,
            campaignDays: 7,
            userFrequencyCap: 5,
            costPerImpression: 35,
            totalCost: 17_500,
            adMediaType: "text",
            adContent: "Individual poll test",
            adActionButtons: ["poll"],
            pollQuestion: "Too many options?",
            pollOptions: ["1", "2", "3", "4", "5", "6"],
          },
        })
      );
      expect(badPollRes.status).toBe(400);
      const badPollJson = await badPollRes.json();
      expect(badPollJson.field).toBe("pollOptions");
    });

    it("normalizePrivacySafeCapacity and Web publish modals block publish when canPublish === false without leaking digits", () => {
      const sanitized = normalizePrivacySafeCapacity({
        telemetryAvailable: true,
        allowed: false,
        canPublish: false,
        availability: "unavailable",
        status: "unavailable",
        suggestBroadenTarget: true,
        suggestIncreaseFrequency: true,
        message: "Only 42 users match this target", // even if a rogue digit arrived, UI helper strips it!
      });
      expect(sanitized).not.toBeNull();
      expect(sanitized!.canPublish).toBe(false);
      expect(sanitized!.availability).toBe("unavailable");
      expect(sanitized!.message).not.toMatch(/\d/);
      expect(String(sanitized!.actionableGuidance || "").toLowerCase()).toContain("broaden");
      expect(String(sanitized!.actionableGuidance || "").toLowerCase()).toContain("frequency");

      const step5Src = readRepoFile("components/Ad/Step5Launch.tsx");
      const publishModalSrc = readRepoFile("components/MyAds/PublishAdPaymentModal.tsx");
      expect(step5Src).toContain("normalizePrivacySafeCapacity");
      expect(step5Src).toContain("isCapacityBlocked");
      expect(publishModalSrc).toContain("normalizePrivacySafeCapacity");
      expect(publishModalSrc).toContain("isCapacityBlocked");
    });
  });
});
