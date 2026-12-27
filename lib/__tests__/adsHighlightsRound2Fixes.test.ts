import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

describe("Round 2 surgical fixes: paymentResourceActivator, highlights/details, highlightsPool", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.doUnmock("@/lib/authHelper");
    vi.doUnmock("@/lib/utils/dbAdmin");
    vi.doUnmock("@/lib/impressionBuffer");
    vi.doUnmock("@/lib/redis");
    vi.doUnmock("@/lib/utils/cache");
    vi.doUnmock("@/lib/highlights/highlightLifecycle");
    vi.restoreAllMocks();
  });

  describe("1. paymentResourceActivator publish_ad active-edit missing-column retry", () => {
    async function loadActivator() {
      const origDeno = (globalThis as any).Deno;
      (globalThis as any).Deno = { env: { get: () => undefined } };
      const activatorPath = "../../supabase/functions/_shared/" + "paymentResourceActivator.ts";
      const mod = await import(activatorPath);
      return {
        activatePaidResource: mod.activatePaidResource,
        restoreDeno: () => {
          (globalThis as any).Deno = origDeno;
        },
      };
    }

    function makeMockSupabase(
      draft: Record<string, unknown>,
      activeRow: Record<string, unknown>,
      onUpdate: (payload: Record<string, unknown>, attempt: number) => { error: { code?: string; message: string } | null }
    ) {
      let attempt = 0;
      const updatePayloads: Array<Record<string, unknown>> = [];
      const sb = {
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            eq: vi.fn(() => chain),
            neq: vi.fn(() => chain),
            maybeSingle: vi.fn(async () => {
              if (table === "adds") return { data: draft, error: null };
              if (table === "addsactive") return { data: activeRow, error: null };
              return { data: null, error: null };
            }),
            update: vi.fn((payload: Record<string, unknown>) => {
              const snapshot = { ...payload };
              updatePayloads.push(snapshot);
              const res = onUpdate(snapshot, attempt++);
              return {
                eq: vi.fn(async () => res),
              };
            }),
            delete: vi.fn(() => ({
              eq: vi.fn(async () => ({ error: null })),
            })),
            insert: vi.fn(async () => ({ error: null })),
          };
          return chain;
        }),
      };
      return { sb, updatePayloads };
    }

    const baseDraft = (overrides: Record<string, unknown> = {}) => ({
      id: "ad-edit-1",
      editing_id: "ad-live-1",
      user_email: "adv@paayh.com",
      ad_type: "business",
      ad_content: "Updated copy",
      ad_media_type: "image",
      ad_media: "https://cdn.example/a.png",
      hls_url: "https://cdn.example/a.m3u8",
      product_name: "Widget",
      product_price: 5000,
      impressions: 1000,
      total_cost: 25000,
      cost_per_impression: 25,
      bid_price: 25,
      is_bidded: true,
      is_admin_post: false,
      country: "Nigeria",
      admin_statement: `APPROVED:${new Date().toISOString()}`,
      ...overrides,
    });

    const baseActive = {
      id: "ad-live-1",
      user_email: "adv@paayh.com",
      poll_question: null,
      poll_options: [],
      poll_vote_counts: [],
      poll_total_votes: 0,
    };

    it("omits title when not an own property on draft", async () => {
      const draft = baseDraft();
      expect(Object.prototype.hasOwnProperty.call(draft, "title")).toBe(false);
      const { sb, updatePayloads } = makeMockSupabase(draft, baseActive, () => ({ error: null }));
      const { activatePaidResource, restoreDeno } = await loadActivator();
      try {
        const res = await activatePaidResource(sb, "publish_ad", "adv@paayh.com", 25000, {
          ad_id: "ad-edit-1",
        });
        expect(res.success).toBe(true);
        expect(updatePayloads).toHaveLength(1);
        expect(Object.prototype.hasOwnProperty.call(updatePayloads[0], "title")).toBe(false);
      } finally {
        restoreDeno();
      }
    });

    it("strips multiple missing optional columns across 42703 and PGRST204 retries and preserves core fields", async () => {
      const draft = baseDraft({ title: "New Title" });
      const { sb, updatePayloads } = makeMockSupabase(draft, baseActive, (payload) => {
        if ("title" in payload) {
          return {
            error: {
              code: "42703",
              message: 'column "title" of relation "addsactive" does not exist',
            },
          };
        }
        if ("hls_url" in payload) {
          return {
            error: {
              code: "PGRST204",
              message: "Could not find the 'hls_url' column of 'addsactive' in the schema cache",
            },
          };
        }
        if ("product_name" in payload) {
          return {
            error: {
              code: "42703",
              message: "column addsactive.product_name does not exist",
            },
          };
        }
        return { error: null };
      });
      const { activatePaidResource, restoreDeno } = await loadActivator();
      try {
        const res = await activatePaidResource(sb, "publish_ad", "adv@paayh.com", 25000, {
          ad_id: "ad-edit-1",
        });
        expect(res.success).toBe(true);
        expect(updatePayloads).toHaveLength(4);
        const finalPayload = updatePayloads[3];
        expect("title" in finalPayload).toBe(false);
        expect("hls_url" in finalPayload).toBe(false);
        expect("product_name" in finalPayload).toBe(false);
        expect(finalPayload.total_cost).toBe(25000);
        expect(finalPayload.cost_per_impression).toBe(25);
        expect(finalPayload.bid_price).toBe(25);
        expect(finalPayload.is_bidded).toBe(true);
        expect(finalPayload.country).toBe("Nigeria");
        expect(finalPayload.impressions).toBe(1000);
        expect(finalPayload.admin_statement).toBeNull();
        expect(finalPayload.is_paused).toBe(false);
        expect(finalPayload.completed_at).toBeNull();
      } finally {
        restoreDeno();
      }
    });

    it("never strips core pricing/targeting/approval fields even on 42703", async () => {
      const draft = baseDraft({ title: "Kept Title" });
      for (const coreCol of ["total_cost", "cost_per_impression", "bid_price", "is_bidded", "country", "impressions", "admin_statement"]) {
        const { sb, updatePayloads } = makeMockSupabase(draft, baseActive, () => ({
          error: {
            code: "42703",
            message: `column "${coreCol}" of relation "addsactive" does not exist`,
          },
        }));
        const { activatePaidResource, restoreDeno } = await loadActivator();
        try {
          const res = await activatePaidResource(sb, "publish_ad", "adv@paayh.com", 25000, {
            ad_id: "ad-edit-1",
          });
          expect(res.success).toBe(false);
          expect(res.error).toContain(coreCol);
          expect(updatePayloads).toHaveLength(1);
        } finally {
          restoreDeno();
        }
      }
    });

    it("does not retry on non-missing-column error codes or loop when same optional column repeats", async () => {
      const draft = baseDraft({ title: "Title" });
      const { sb: rlsSb, updatePayloads: rlsPayloads } = makeMockSupabase(draft, baseActive, () => ({
        error: {
          code: "42501",
          message: 'permission denied for column "title" on relation "addsactive"',
        },
      }));
      const { sb: repeatSb, updatePayloads: repeatPayloads } = makeMockSupabase(draft, baseActive, () => ({
        error: {
          code: "42703",
          message: 'column "title" of relation "addsactive" does not exist',
        },
      }));
      const { activatePaidResource, restoreDeno } = await loadActivator();
      try {
        const rlsRes = await activatePaidResource(rlsSb, "publish_ad", "adv@paayh.com", 25000, {
          ad_id: "ad-edit-1",
        });
        expect(rlsRes.success).toBe(false);
        expect(rlsPayloads).toHaveLength(1);

        const repeatRes = await activatePaidResource(repeatSb, "publish_ad", "adv@paayh.com", 25000, {
          ad_id: "ad-edit-1",
        });
        expect(repeatRes.success).toBe(false);
        expect(repeatPayloads).toHaveLength(2);
      } finally {
        restoreDeno();
      }
    });

    it("omits title when own property is undefined, writes null when explicitly null, handles multi-qualifier 42703, ignores other relations, and falls back on missing poll_* SELECT", async () => {
      const { activatePaidResource, restoreDeno } = await loadActivator();
      try {
        // 1. title: undefined omitted; title: null preserved
        const undefDraft = baseDraft({ title: undefined });
        expect(Object.prototype.hasOwnProperty.call(undefDraft, "title")).toBe(true);
        const undefCase = makeMockSupabase(undefDraft, baseActive, () => ({ error: null }));
        const undefRes = await activatePaidResource(undefCase.sb, "publish_ad", "adv@paayh.com", 25000, {
          ad_id: "ad-edit-1",
        });
        expect(undefRes.success).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(undefCase.updatePayloads[0], "title")).toBe(false);

        const nullCase = makeMockSupabase(baseDraft({ title: null }), baseActive, () => ({ error: null }));
        const nullRes = await activatePaidResource(nullCase.sb, "publish_ad", "adv@paayh.com", 25000, {
          ad_id: "ad-edit-1",
        });
        expect(nullRes.success).toBe(true);
        expect(Object.prototype.hasOwnProperty.call(nullCase.updatePayloads[0], "title")).toBe(true);
        expect(nullCase.updatePayloads[0].title).toBeNull();

        // 2. Multi-qualifier Postgres 42703 variants
        const multiQual = makeMockSupabase(baseDraft({ title: "T" }), baseActive, (payload) => {
          if ("title" in payload) {
            return { error: { code: "42703", message: 'column "public"."addsactive"."title" does not exist' } };
          }
          if ("hls_url" in payload) {
            return { error: { code: "42703", message: "column public.addsactive.hls_url does not exist" } };
          }
          if ("product_name" in payload) {
            return { error: { code: "42703", message: 'column "addsactive.product_name" does not exist' } };
          }
          return { error: null };
        });
        const multiRes = await activatePaidResource(multiQual.sb, "publish_ad", "adv@paayh.com", 25000, {
          ad_id: "ad-edit-1",
        });
        expect(multiRes.success).toBe(true);
        expect(multiQual.updatePayloads).toHaveLength(4);
        expect("title" in multiQual.updatePayloads[3]).toBe(false);
        expect("hls_url" in multiQual.updatePayloads[3]).toBe(false);
        expect("product_name" in multiQual.updatePayloads[3]).toBe(false);

        // 3. Errors naming a different relation must NOT strip addsactive columns
        for (const err of [
          { code: "42703", message: 'column "title" of relation "ad_audit_log" does not exist' },
          { code: "PGRST204", message: "Could not find the 'title' column of 'ad_audit_log' in the schema cache" },
          { code: "42703", message: "column ad_audit_log.title does not exist" },
          { code: "42703", message: 'column "other_schema"."addsactive"."title" does not exist' },
        ]) {
          const otherRel = makeMockSupabase(baseDraft({ title: "T" }), baseActive, () => ({ error: err }));
          const otherRes = await activatePaidResource(otherRel.sb, "publish_ad", "adv@paayh.com", 25000, {
            ad_id: "ad-edit-1",
          });
          expect(otherRes.success).toBe(false);
          expect(otherRel.updatePayloads).toHaveLength(1);
        }

        // 4. activeRow SELECT falls back to "id, user_email" when addsactive lacks poll_* columns
        const activeSelects: string[] = [];
        const pollFallbackSb = {
          from: vi.fn((table: string) => {
            let selected = "";
            const chain: any = {
              select: vi.fn((cols: string) => {
                selected = cols;
                if (table === "addsactive") activeSelects.push(cols);
                return chain;
              }),
              eq: vi.fn(() => chain),
              maybeSingle: vi.fn(async () => {
                if (table === "adds") return { data: baseDraft(), error: null };
                if (table === "addsactive") {
                  if (selected.includes("poll_question")) {
                    return {
                      data: null,
                      error: {
                        code: "42703",
                        message: 'column "poll_question" of relation "addsactive" does not exist',
                      },
                    };
                  }
                  return { data: { id: "ad-live-1", user_email: "adv@paayh.com" }, error: null };
                }
                return { data: null, error: null };
              }),
              update: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
              delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
            };
            return chain;
          }),
        };
        const pollFallbackRes = await activatePaidResource(pollFallbackSb, "publish_ad", "adv@paayh.com", 25000, {
          ad_id: "ad-edit-1",
        });
        expect(pollFallbackRes.success).toBe(true);
        expect(activeSelects).toEqual([
          "id, user_email, poll_question, poll_options, poll_vote_counts, poll_total_votes",
          "id, user_email",
        ]);
      } finally {
        restoreDeno();
      }
    });
  });

  describe("2. GET /api/highlights/details preserves live total_cost and boosted_amount for pending edits", () => {
    async function callDetails(
      draftRow: Record<string, unknown>,
      activeRow: Record<string, unknown>
    ) {
      let capturedActiveSelect = "";
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "owner@paayh.com"),
      }));
      vi.doMock("@/lib/impressionBuffer", () => ({
        overlayPendingHighlightMetrics: vi.fn(async (rows: any[]) => rows),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => {
            const chain: any = {
              select: (cols: string) => {
                if (table === "newsactive") capturedActiveSelect = cols;
                return chain;
              },
              eq: () => chain,
              maybeSingle: async () => {
                if (table === "news") return { data: draftRow, error: null };
                if (table === "newsactive") return { data: activeRow, error: null };
                if (table === "users") return { data: { country: "Nigeria" }, error: null };
                return { data: null, error: null };
              },
            };
            return chain;
          },
        },
      }));
      const { GET } = await import("../../app/api/highlights/details/route");
      const res = await GET(new NextRequest("http://localhost/api/highlights/details?id=hl-edit-1"));
      const json = await res.json();
      return { res, json, capturedActiveSelect };
    }

    it("selects and merges live total_cost & boosted_amount when draft values are zero or missing", async () => {
      const { res, json, capturedActiveSelect } = await callDetails(
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          campaign_days: 2,
          is_bidded: false,
          impression_count: 5,
          total_cost: 0,
          boosted_amount: null,
          is_admin_post: false,
        },
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          campaign_days: 2,
          bid_price: 2500,
          is_bidded: true,
          impression_count: 42,
          total_cost: 50000,
          boosted_amount: 12000,
        }
      );

      expect(res.status).toBe(200);
      expect(capturedActiveSelect).toContain("user_email");
      expect(capturedActiveSelect).toContain("total_cost");
      expect(capturedActiveSelect).toContain("boosted_amount");
      expect(json.isDeliveringActive).toBe(true);
      expect(json.highlight.impression_count).toBe(42);
      expect(json.highlight.total_cost).toBe(50000);
      expect(json.highlight.boosted_amount).toBe(12000);
      expect(json.originalTotalCost).toBe(62000);
    });

    it("refuses to merge mismatched newsactive owner, skips newsactive lookup on 403 draft, and ignores Infinity values", async () => {
      const mismatched = await callDetails(
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          campaign_days: 2,
          impression_count: 3,
          total_cost: 2000,
          boosted_amount: 0,
          is_admin_post: false,
        },
        {
          id: "hl-edit-1",
          user_email: "other@paayh.com",
          campaign_days: 2,
          impression_count: 999,
          total_cost: 500000,
          boosted_amount: 100000,
        }
      );
      expect(mismatched.res.status).toBe(200);
      expect(mismatched.json.isDeliveringActive).toBe(false);
      expect(mismatched.json.highlight.impression_count).toBe(3);
      expect(mismatched.json.highlight.total_cost).toBe(2000);
      expect(mismatched.json.highlight.boosted_amount).toBe(0);
      expect(mismatched.json.originalTotalCost).toBe(2000);

      vi.resetModules();
      const nonOwnerDraft = await callDetails(
        {
          id: "hl-edit-1",
          user_email: "someoneelse@paayh.com",
          campaign_days: 2,
          total_cost: 2000,
          is_admin_post: false,
        },
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          total_cost: 50000,
        }
      );
      expect(nonOwnerDraft.res.status).toBe(403);
      expect(nonOwnerDraft.capturedActiveSelect).toBe("");

      vi.resetModules();
      const infVals = await callDetails(
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          campaign_days: 2,
          impression_count: "Infinity",
          total_cost: "Infinity",
          boosted_amount: Infinity,
          is_admin_post: false,
        },
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          impression_count: 10,
          total_cost: 5000,
          boosted_amount: 1000,
        }
      );
      expect(infVals.res.status).toBe(200);
      expect(infVals.json.highlight.impression_count).toBe(10);
      expect(infVals.json.highlight.total_cost).toBe(5000);
      expect(infVals.json.highlight.boosted_amount).toBe(1000);
      expect(infVals.json.originalTotalCost).toBe(6000);
    });

    it("merges max of draft and live amounts without mutating null pairs or charging admin posts", async () => {
      const upgraded = await callDetails(
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          campaign_days: 3,
          total_cost: 75000,
          boosted_amount: 1000,
          is_admin_post: false,
        },
        {
          id: "hl-edit-1",
          campaign_days: 3,
          total_cost: 50000,
          boosted_amount: 10000,
          impression_count: 10,
        }
      );
      expect(upgraded.json.highlight.total_cost).toBe(75000);
      expect(upgraded.json.highlight.boosted_amount).toBe(10000);
      expect(upgraded.json.originalTotalCost).toBe(85000);

      vi.resetModules();
      const nullBoth = await callDetails(
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          campaign_days: 2,
          total_cost: null,
          boosted_amount: null,
          is_admin_post: false,
        },
        {
          id: "hl-edit-1",
          campaign_days: 2,
          total_cost: null,
          boosted_amount: null,
          impression_count: 0,
        }
      );
      expect(nullBoth.json.highlight.total_cost).toBeNull();
      expect(nullBoth.json.highlight.boosted_amount).toBeNull();
      expect(nullBoth.json.originalTotalCost).toBe(2000);

      vi.resetModules();
      const adminPost = await callDetails(
        {
          id: "hl-edit-1",
          user_email: "owner@paayh.com",
          campaign_days: 2,
          total_cost: 0,
          boosted_amount: 0,
          is_admin_post: true,
        },
        {
          id: "hl-edit-1",
          campaign_days: 2,
          total_cost: 50000,
          boosted_amount: 10000,
          impression_count: 10,
        }
      );
      expect(adminPost.json.originalTotalCost).toBe(0);
    });
  });

  describe("3. highlightsPool handleHighestBidQuery compact URL-safe currency pre-filter", () => {
    it("keeps PostgREST currency filter compact while isolating NGN vs USD bids (including Niger/England/Singapore)", async () => {
      const orExprs: string[] = [];
      const notExprs: Array<[string, string, unknown]> = [];

      vi.doMock("@/lib/utils/cache", () => ({
        registerL1HighlightsEvictionHandler: vi.fn(),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue("OK") },
        isRedisReady: () => false,
      }));
      vi.doMock("@/lib/highlights/highlightLifecycle", async () => {
        const actual = await vi.importActual<typeof import("../highlights/highlightLifecycle")>(
          "../highlights/highlightLifecycle"
        );
        return { ...actual, isHighlightCurrentlyActive: () => true };
      });
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {},
        supabaseReadOnly: {
          from: () => {
            let mode: "ngn" | "usd" | null = null;
            const c: any = {
              select: () => c,
              eq: () => c,
              neq: () => c,
              ilike: () => c,
              not: (col: string, op: string, val: unknown) => {
                notExprs.push([col, op, val]);
                if (col === "country" && op === "in") mode = "usd";
                return c;
              },
              or: (expr: string) => {
                orExprs.push(expr);
                if (expr.includes("country.is.null")) mode = "ngn";
                return c;
              },
              order: () => c,
              limit: async (n: number) => {
                const allRows = [
                  { bid_price: 200000, interest: "Tech", country: "Niger" },
                  { bid_price: 180000, interest: "Tech", country: "England" },
                  { bid_price: 160000, interest: "Tech", country: "Singapore" },
                  { bid_price: 48000, interest: "Tech", country: "Lagos, Nigeria" },
                ];
                const filtered =
                  mode === "ngn"
                    ? allRows.filter((r) => /nigeria/i.test(r.country))
                    : mode === "usd"
                      ? allRows.filter((r) => !/nigeria/i.test(r.country))
                      : allRows;
                return { data: filtered.slice(0, n), error: null };
              },
            };
            return c;
          },
        },
      }));

      const { handleHighestBidQuery } = await import("../../app/api/highlights/highlightsPool");
      const ngRes = await handleHighestBidQuery("Tech", "feed", "Nigeria");
      const ngJson = await ngRes.json();
      expect(ngJson.currency).toBe("NGN");
      expect(ngJson.highestBid).toBe(48000);

      const ngCountryOr = orExprs.find((e) => e.includes("country.is.null")) || "";
      expect(ngCountryOr.length).toBeGreaterThan(0);
      expect(ngCountryOr.length).toBeLessThan(300);
      expect(encodeURIComponent(ngCountryOr).length).toBeLessThan(400);
      expect(ngCountryOr).toContain("country.imatch.nigeria");
      expect(ngCountryOr).toContain("NG");
      expect(ngCountryOr).toContain("NGA");
      expect(ngCountryOr).toContain("NGN");
      expect(ngCountryOr).toContain("placeholder");
      expect(ngCountryOr).toContain("undefined");
      expect(ngCountryOr).toContain('"null"');
      expect(ngCountryOr).toContain('"NULL"');
      expect(ngCountryOr).toContain('"Null"');
      expect(ngCountryOr).not.toMatch(/[,(]null[,)]/i);
      expect(ngCountryOr).not.toContain("adamawa");

      const usRes = await handleHighestBidQuery("Tech", "feed", "United States");
      const usJson = await usRes.json();
      expect(usJson.currency).toBe("USD");
      expect(usJson.highestBid).toBe(200000);

      const usdCountryNotIn = notExprs.find(([col, op]) => col === "country" && op === "in");
      expect(usdCountryNotIn).toBeDefined();
      const notInVal = String(usdCountryNotIn?.[2] || "");
      expect(notInVal.length).toBeLessThan(200);
      expect(encodeURIComponent(notInVal).length).toBeLessThan(300);
      expect(notInVal).toContain('"null"');
      expect(notInVal).toContain('"NULL"');
      expect(notInVal).toContain('"Null"');
      expect(notInVal).not.toMatch(/[,(]null[,)]/i);
      expect(notExprs.some(([col, op, val]) => col === "country" && op === "imatch" && val === "nigeria")).toBe(true);
    });
  });
});
