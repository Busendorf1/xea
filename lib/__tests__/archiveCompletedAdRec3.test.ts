import { resolveNewEdgeSharedFallback } from "./helpers/edgeNewSharedMocks";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCompletedAdSnapshot as buildWebSnapshot } from "../ads/completedAdSnapshot";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(process.cwd(), relPath), "utf8");
}

function loadEdgeModule(
  relPath: string,
  mocks: {
    moduleExports?: Record<string, Record<string, unknown>>;
    env?: Record<string, string | undefined>;
  } = {},
) {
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

  const customRequire = (specifier: string) => {
    if (mocks.moduleExports && specifier in mocks.moduleExports) {
      return mocks.moduleExports[specifier];
    }
    const sharedFallback = resolveNewEdgeSharedFallback(relPath, specifier, mocks.moduleExports);
    if (sharedFallback) return sharedFallback;
    throw new Error(`Unexpected import in ${relPath}: ${specifier}`);
  };

  const envMap: Record<string, string | undefined> = {
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    ...(mocks.env || {}),
  };

  const denoStub = { env: { get: (k: string) => envMap[k] } };
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function("require", "module", "exports", "Deno", transpiled);
  fn(customRequire, mod, mod.exports, denoStub);
  return mod.exports;
}

const FULL_AD_ROW: Record<string, unknown> = {
  id: "11111111-2222-4333-8444-555555555555",
  ad_type: "product_sales",
  industry: ["business"],
  interest: ["tech"],
  lifestyle: ["urban"],
  behavior: ["buyers"],
  personality: ["analytical"],
  age_range: [21, 45],
  targeting_all: false,
  impressions: 1000,
  impression_count: 999,
  country: "Nigeria",
  state: "Lagos",
  province: "Ikeja",
  gender: "All",
  employment_status: "Employed",
  target_behavior_segments: ["high_intent"],
  target_user_emails: ["vip@example.com"],
  ad_media_type: "image",
  ad_content: "Buy our gadget",
  ad_media: "https://cdn.example.com/primary.jpg",
  ad_media_url: "https://cdn.example.com/stale.jpg",
  hls_url: "https://cdn.example.com/video.m3u8",
  ad_action_buttons: ["website", "ios"],
  action_phone: "+2348000000000",
  action_whatsapp: "+2348000000001",
  action_website: "https://example.com",
  action_email: "sales@example.com",
  action_ios: "https://apps.apple.com/app/id123",
  action_android: "https://play.google.com/store/apps/details?id=com.example",
  action_watch_now: "https://youtube.com/watch?v=abc",
  action_read_more: "should-not-leak",
  product_name: "Gadget Pro",
  product_price: 15000,
  product_cta_type: "buy_now",
  product_cta_link: "https://example.com/buy",
  cost_per_impression: 50,
  total_cost: 50000,
  is_boosted: false,
  boosted_amount: 12500,
  boosted_at: "2026-12-20T10:00:00.000Z",
  is_bidded: true,
  bid_price: 75,
  campaign_days: 7,
  user_frequency_cap: 3,
  approved_at: "2026-12-19T08:00:00.000Z",
  scheduled_start_at: "2026-12-19T09:00:00.000Z",
  scheduled_end_at: "2026-12-26T09:00:00.000Z",
  daily_impression_cap: 200,
  daily_impression_count: 150,
  last_reset_date: "2026-12-24",
  rollover_balance: 50,
  is_rollover: true,
  rollover_started_at: "2026-12-23T00:00:00.000Z",
  rollover_notified_at: "2026-12-23T00:05:00.000Z",
  broadening_stage: 2,
  rollover_tier: "stage_2",
  expires_at: "2026-12-28T00:00:00.000Z",
  allow_bookmark: false,
  bookmark_count: 42,
  last_bookmark_message: "Flash sale!",
  last_bookmark_message_at: "2026-12-24T12:00:00.000Z",
  bookmark_moderation_notice: { status: "ok" },
  pitch_request_count: 9,
  pending_pitch_count: 2,
  display_mutual_button: false,
  mutual_targets: ["m1@example.com", "m2@example.com"],
  mutual_impression_count: 12,
  mutual_adds_count: 4,
  fraud_intercepted_count: 3,
  clicks_phone: 5,
  clicks_whatsapp: 8,
  clicks_website: 20,
  clicks_email: 2,
  clicks_product_cta: 14,
  clicks_ios: 6,
  clicks_android: 7,
  clicks_watch_now: 3,
  clicks_read_more: 11,
  clicks_poll: 15,
  poll_question: "Best color?",
  poll_options: ["Black", "White"],
  poll_vote_counts: [10, 5],
  poll_total_votes: 15,
  post_style: "brand",
  custom_brand_name: "Acme",
  custom_logo_url: "https://cdn.example.com/logo.png",
  custom_sponsor_name: "Acme Sponsor",
  custom_sponsor_handle: "@acme",
  custom_sponsor_logo: "https://cdn.example.com/sponsor.png",
  is_admin_post: false,
  is_ai_content: true,
  is_paused: true,
  admin_statement: "Approved",
  created_at: "2026-12-19T07:00:00.000Z",
  user_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
  user_email: "owner@paayh.com",
  user_email_hash: "hash123",
  email: "owner@paayh.com",
};

describe("Recommendation #3 (P0 #3): Full dynamic archive_completed_ad & fallback parity", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it("SQL migration ensures full completed_ads/addscompleted schema parity, dynamic column intersection, ad_media mapping, Rec #1 boost preservation, cleanup restore, and security hardening", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261225020000_fix_archive_completed_ad_dynamic_cols_rec3.sql",
    );

    // Schema parity ALTER TABLE covers both archive tables with constant defaults
    expect(sql).toContain("ARRAY['completed_ads', 'addscompleted']");
    expect(sql).toContain("ADD COLUMN IF NOT EXISTS last_reset_date DATE DEFAULT NULL");
    expect(sql).not.toMatch(/ADD COLUMN IF NOT EXISTS last_reset_date DATE DEFAULT CURRENT_DATE/i);

    const requiredColumns = [
      "is_boosted",
      "boosted_amount",
      "boosted_at",
      "bid_price",
      "is_bidded",
      "campaign_days",
      "user_frequency_cap",
      "approved_at",
      "scheduled_start_at",
      "scheduled_end_at",
      "daily_impression_cap",
      "allow_bookmark",
      "bookmark_count",
      "action_ios",
      "action_android",
      "action_watch_now",
      "product_name",
      "product_price",
      "product_cta_type",
      "product_cta_link",
      "is_ai_content",
      "clicks_phone",
      "clicks_whatsapp",
      "clicks_website",
      "clicks_email",
      "ad_media_url",
      "pitch_request_count",
      "pending_pitch_count",
      "bookmark_moderation_notice",
      "target_behavior_segments",
      "target_user_emails",
      "user_email_hash",
    ];
    for (const col of requiredColumns) {
      expect(sql).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS ${col}\\b`));
    }
    // Must NOT fabricate action_read_more onto completed_ads / addsactive
    expect(sql).not.toMatch(/ADD COLUMN IF NOT EXISTS action_read_more\b/);

    // Dynamic intersection & generated column guard
    expect(sql).toContain("information_schema.columns");
    expect(sql).toContain("COALESCE(c_tgt.is_generated, 'NEVER') = 'NEVER'");

    // ad_media -> ad_media_url mapping guarded by schema introspection
    expect(sql).toContain("v_src_has_ad_media");
    expect(sql).toContain("v_src_has_ad_media_url");
    expect(sql).toContain("COALESCE(NULLIF(BTRIM(src.ad_media), ''''), NULLIF(BTRIM(src.ad_media_url), ''''))");

    // completed_at populated on first INSERT as well as ON CONFLICT
    expect(sql).toContain("COALESCE(src.completed_at, timezone(''utc''::text, now()))");

    // Rec #1 boost & bid preservation + ON CONFLICT monotonicity guards
    expect(sql).toContain("v_src_has_boosted_amount");
    expect(sql).toContain("(COALESCE(src.is_boosted, FALSE) OR COALESCE(src.boosted_amount, 0) > 0)");
    expect(sql).toContain("'is_boosted', 'is_bidded', 'is_rollover', 'is_ai_content'");
    expect(sql).toContain("OR COALESCE(EXCLUDED.%I, FALSE)");
    expect(sql).toContain("GREATEST(COALESCE(public.%I.%I, 0), COALESCE(EXCLUDED.%I, 0))");
    expect(sql).toContain("boosted_amount");
    expect(sql).toContain("bid_price");
    expect(sql).toContain("mutual_targets");
    expect(sql).toContain("poll_options");
    expect(sql).toContain("v_tgt_has_poll_total_votes AND v_src_has_poll_total_votes");
    expect(sql).toContain("post_style");
    expect(sql).toContain("is_admin_post");
    expect(sql).toContain("last_reset_date = GREATEST(");

    // Restores deletion of bidded_ads & addsactive (regressed by Rec #1)
    expect(sql).toContain("DELETE FROM public.bidded_ads WHERE ad_id = p_ad_id;");
    expect(sql).toContain("DELETE FROM public.addsactive WHERE id = p_ad_id;");

    // Hardens legacy archive_exhausted_ad_fn() from 008 (check non-comment SQL only)
    const sqlNoComments = sql
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");
    expect(sqlNoComments).toContain("CREATE OR REPLACE FUNCTION public.archive_exhausted_ad_fn()");
    expect(sqlNoComments).toContain("NOT COALESCE(NEW.is_admin_post, FALSE)");
    expect(sqlNoComments).toContain("PERFORM public.archive_completed_ad(NEW.id);");
    expect(sqlNoComments).not.toMatch(/EXCEPTION\s+WHEN\s+OTHERS\s+THEN\s+NULL/i);
    expect(sqlNoComments).not.toMatch(/INSERT\s+INTO\s+public\.completed_ads\s+SELECT\s+NEW\.\*/i);

    // Security & timeout hardening
    expect(sql).toContain("SET search_path = public, pg_temp");
    expect(sql).toContain("SET statement_timeout = '10s'");
    expect(sql).toContain("SET lock_timeout = '2s'");
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.archive_completed_ad(UUID) FROM PUBLIC, anon, authenticated;",
    );
    expect(sql).toContain(
      "GRANT EXECUTE ON FUNCTION public.archive_completed_ad(UUID) TO service_role;",
    );
    expect(sql).toContain(
      "REVOKE ALL ON FUNCTION public.archive_exhausted_ad_fn() FROM PUBLIC, anon, authenticated;",
    );
  });

  it("Web and Edge buildCompletedAdSnapshot produce identical snapshots with all Rec #3 & Rec #1 fields and clean ad_media_url mapping", () => {
    const edgeMod = loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts");
    const buildEdgeSnapshot = edgeMod.buildCompletedAdSnapshot as typeof buildWebSnapshot;

    const completedAt = "2026-12-25T08:00:00.000Z";
    const webSnap = buildWebSnapshot(FULL_AD_ROW, { completedAt, impressionCount: 1000 });
    const edgeSnap = buildEdgeSnapshot(FULL_AD_ROW, { completedAt, impressionCount: 1000 });

    expect(webSnap).toEqual(edgeSnap);
    expect(webSnap.ad_media_url).toBe("https://cdn.example.com/primary.jpg");
    expect("ad_media" in webSnap).toBe(false);
    expect("action_read_more" in webSnap).toBe(false);

    // Rec #1 invariants: total_cost unchanged, boosted_amount preserved, is_boosted inferred true
    expect(webSnap.total_cost).toBe(50000);
    expect(webSnap.boosted_amount).toBe(12500);
    expect(webSnap.is_boosted).toBe(true);
    expect(webSnap.boosted_at).toBe("2026-12-20T10:00:00.000Z");
    expect(webSnap.is_bidded).toBe(true);
    expect(webSnap.bid_price).toBe(75);

    // All Rec #3 fields preserved faithfully (including explicit false booleans)
    expect(webSnap.campaign_days).toBe(7);
    expect(webSnap.user_frequency_cap).toBe(3);
    expect(webSnap.approved_at).toBe("2026-12-19T08:00:00.000Z");
    expect(webSnap.scheduled_start_at).toBe("2026-12-19T09:00:00.000Z");
    expect(webSnap.scheduled_end_at).toBe("2026-12-26T09:00:00.000Z");
    expect(webSnap.daily_impression_cap).toBe(200);
    expect(webSnap.allow_bookmark).toBe(false);
    expect(webSnap.bookmark_count).toBe(42);
    expect(webSnap.display_mutual_button).toBe(false);
    expect(webSnap.action_ios).toBe("https://apps.apple.com/app/id123");
    expect(webSnap.action_android).toBe("https://play.google.com/store/apps/details?id=com.example");
    expect(webSnap.action_watch_now).toBe("https://youtube.com/watch?v=abc");
    expect(webSnap.product_name).toBe("Gadget Pro");
    expect(webSnap.product_price).toBe(15000);
    expect(webSnap.product_cta_type).toBe("buy_now");
    expect(webSnap.product_cta_link).toBe("https://example.com/buy");
    expect(webSnap.is_ai_content).toBe(true);
    expect(webSnap.impression_count).toBe(1000);
    expect(webSnap.completed_at).toBe(completedAt);

    // Fallback to ad_media_url when ad_media is blank/whitespace
    const fallbackMedia = buildWebSnapshot(
      { id: "ad-2", ad_media: "   ", ad_media_url: "https://cdn.example.com/fallback.png" },
      { completedAt },
    );
    expect(fallbackMedia.ad_media_url).toBe("https://cdn.example.com/fallback.png");

    // impression_count never regresses below row.impression_count
    const nonRegressing = buildWebSnapshot(
      { id: "ad-3", impression_count: 500 },
      { completedAt, impressionCount: 400 },
    );
    expect(nonRegressing.impression_count).toBe(500);
  });

  describe("POST /api/campaigns/cancel archival safety", () => {
    async function loadCancelRoute(opts: {
      rpcResult?: { error: any } | "throw";
      completedInsertResult?: { error: any } | "throw";
      legacyInsertResult?: { error: any };
    }) {
      const events: string[] = [];
      const insertedPayloads: Record<string, any[]> = {};

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "owner@paayh.com"),
      }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({
        purgeStorageMedia: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({
        clearAdBookmarks: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(() => {}),
        invalidateCachedUserCampaigns: vi.fn(async () => {}),
      }));
      vi.doMock("@/lib/redis", () => ({
        default: { del: vi.fn(async () => 1), set: vi.fn(async () => "OK") },
        isRedisReady: vi.fn(() => false),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          rpc: vi.fn(async (fn: string) => {
            events.push(`rpc:${fn}`);
            if (opts.rpcResult === "throw") throw new Error("RPC down");
            return opts.rpcResult ?? { error: null };
          }),
          from: vi.fn((table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => ({
              data: table === "addsactive" ? { ...FULL_AD_ROW, completed_at: null } : null,
              error: null,
            })),
            insert: vi.fn(async (rows: any[]) => {
              events.push(`insert:${table}`);
              insertedPayloads[table] = rows;
              if (table === "completed_ads") {
                if (opts.completedInsertResult === "throw") throw new Error("Insert threw");
                return opts.completedInsertResult ?? { error: null };
              }
              return opts.legacyInsertResult ?? { error: null };
            }),
            delete: vi.fn(() => {
              events.push(`delete:${table}`);
              const chain: any = {
                eq: vi.fn(() => chain),
                then: (resolve: any) => resolve({ error: null }),
              };
              return chain;
            }),
          })),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/cancel/route");
      return { POST, events, insertedPayloads };
    }

    it("uses archive_completed_ad RPC on happy path without fallback insert or duplicate deletes", async () => {
      const ctx = await loadCancelRoute({ rpcResult: { error: null } });
      const res = await ctx.POST(
        new NextRequest("http://localhost:3000/api/campaigns/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: FULL_AD_ROW.id }),
        }),
      );
      expect(res.status).toBe(200);
      expect(ctx.events).toEqual(["rpc:archive_completed_ad", "delete:adds"]);
    });

    it("falls back to full snapshot insert on RPC error and deletes live rows only after insert succeeds", async () => {
      const ctx = await loadCancelRoute({
        rpcResult: { error: { message: "function missing" } },
        completedInsertResult: { error: null },
      });
      const res = await ctx.POST(
        new NextRequest("http://localhost:3000/api/campaigns/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: FULL_AD_ROW.id }),
        }),
      );
      expect(res.status).toBe(200);
      expect(ctx.events).toEqual([
        "rpc:archive_completed_ad",
        "insert:completed_ads",
        "insert:addscompleted",
        "delete:bidded_ads",
        "delete:addsactive",
        "delete:adds",
      ]);
      const snap = ctx.insertedPayloads.completed_ads[0];
      expect(snap.ad_media_url).toBe("https://cdn.example.com/primary.jpg");
      expect("ad_media" in snap).toBe(false);
      expect(snap.campaign_days).toBe(7);
      expect(snap.boosted_amount).toBe(12500);
      expect(snap.is_boosted).toBe(true);
      expect(snap.action_ios).toBe("https://apps.apple.com/app/id123");
      expect(snap.product_name).toBe("Gadget Pro");
      expect(snap.is_ai_content).toBe(true);
    });

    it("aborts live delete and returns 500 if completed_ads.insert fails with non-23505 error", async () => {
      const ctx = await loadCancelRoute({
        rpcResult: { error: { message: "rpc unavailable" } },
        completedInsertResult: { error: { code: "PGRST204", message: "column missing" } },
      });
      const res = await ctx.POST(
        new NextRequest("http://localhost:3000/api/campaigns/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: FULL_AD_ROW.id }),
        }),
      );
      expect(res.status).toBe(500);
      expect(ctx.events).toEqual(["rpc:archive_completed_ad", "insert:completed_ads"]);
      expect(ctx.events).not.toContain("delete:addsactive");
      expect(ctx.events).not.toContain("delete:bidded_ads");
    });

    it("treats 23505 duplicate key on completed_ads.insert as already archived and proceeds cleanly", async () => {
      const ctx = await loadCancelRoute({
        rpcResult: "throw",
        completedInsertResult: { error: { code: "23505", message: "duplicate key" } },
      });
      const res = await ctx.POST(
        new NextRequest("http://localhost:3000/api/campaigns/cancel", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ adId: FULL_AD_ROW.id }),
        }),
      );
      expect(res.status).toBe(200);
      expect(ctx.events).toContain("delete:bidded_ads");
      expect(ctx.events).toContain("delete:addsactive");
    });
  });

  it("Edge archiveExhaustedAd uses shared buildCompletedAdSnapshot and aborts live delete when completed_ads.upsert fails", async () => {
    const sharedSnapMod = loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts");
    const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/completedAdSnapshot.ts": sharedSnapMod,
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
        },
        "../_shared/cors.ts": {
          jsonResponse: (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s }),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async () => []),
        },
        "../_shared/telemetryReplay.ts": {
          buildEdgeTelemetryReplayKey: vi.fn(async () => ""),
          buildEdgeTelemetryReplayKeys: vi.fn(async () => ({ primary: "", coarse: "", extraKeys: [] })),
        },
      },
    });
    const archiveExhaustedAd = mod.archiveExhaustedAd as (
      sb: any,
      row: Record<string, unknown>,
      finalCount: number,
    ) => Promise<void>;

    const events: string[] = [];
    let upsertedCompleted: any = null;
    const makeSb = (upsertErr: any) => ({
      rpc: vi.fn(async () => {
        events.push("rpc:archive_completed_ad");
        return { error: { message: "rpc failed" } };
      }),
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({ data: { ...FULL_AD_ROW }, error: null })),
        upsert: vi.fn(async (payload: any) => {
          events.push(`upsert:${table}`);
          if (table === "completed_ads") {
            upsertedCompleted = payload;
            return { error: upsertErr };
          }
          return { error: null };
        }),
        delete: vi.fn(() => {
          events.push(`delete:${table}`);
          const chain: any = {
            eq: vi.fn(() => chain),
            then: (resolve: any) => resolve({ error: null }),
          };
          return chain;
        }),
      })),
    });

    // Failure case: must abort live delete
    await archiveExhaustedAd(makeSb({ message: "db error" }), FULL_AD_ROW, 1000);
    expect(events).not.toContain("delete:addsactive");
    expect(events).not.toContain("delete:bidded_ads");

    // Success case: preserves all Rec #3 fields and ad_media_url
    events.length = 0;
    await archiveExhaustedAd(makeSb(null), FULL_AD_ROW, 1000);
    expect(upsertedCompleted.ad_media_url).toBe("https://cdn.example.com/primary.jpg");
    expect("ad_media" in upsertedCompleted).toBe(false);
    expect(upsertedCompleted.campaign_days).toBe(7);
    expect(upsertedCompleted.daily_impression_cap).toBe(200);
    expect(upsertedCompleted.action_watch_now).toBe("https://youtube.com/watch?v=abc");
    expect(upsertedCompleted.product_cta_link).toBe("https://example.com/buy");
    expect(upsertedCompleted.is_ai_content).toBe(true);
    expect(upsertedCompleted.boosted_amount).toBe(12500);
    expect(upsertedCompleted.total_cost).toBe(50000);
    expect(events).toContain("delete:addsactive");
  });

  it("Edge archiveExhaustedAd enters checked fallback when archive_completed_ad RPC throws", async () => {
    const sharedSnapMod = loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts");
    const mod = loadEdgeModule("supabase/functions/earn-payout/tokenAndArchive.ts", {
      moduleExports: {
        "../_shared/completedAdSnapshot.ts": sharedSnapMod,
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
        },
        "../_shared/cors.ts": {
          jsonResponse: (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s }),
        },
        "../_shared/rateLimit.ts": {
          upstashPipeline: vi.fn(async () => []),
        },
        "../_shared/telemetryReplay.ts": {
          buildEdgeTelemetryReplayKey: vi.fn(async () => ""),
          buildEdgeTelemetryReplayKeys: vi.fn(async () => ({ primary: "", coarse: "", extraKeys: [] })),
        },
      },
    });
    const archiveExhaustedAd = mod.archiveExhaustedAd as (
      sb: any,
      row: Record<string, unknown>,
      finalCount: number,
    ) => Promise<void>;

    const events: string[] = [];
    const sb = {
      rpc: vi.fn(async () => {
        events.push("rpc:throw");
        throw new Error("network timeout");
      }),
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({ data: { ...FULL_AD_ROW }, error: null })),
        upsert: vi.fn(async () => {
          events.push(`upsert:${table}`);
          return table === "completed_ads" ? { error: { message: "write failed" } } : { error: null };
        }),
        delete: vi.fn(() => {
          events.push(`delete:${table}`);
          const chain: any = {
            eq: vi.fn(() => chain),
            then: (resolve: any) => resolve({ error: null }),
          };
          return chain;
        }),
      })),
    };

    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});
    await archiveExhaustedAd(sb, FULL_AD_ROW, 1000);
    expect(events).toEqual(["rpc:throw", "upsert:completed_ads"]);
    expect(consoleErr).toHaveBeenCalled();
  });

  it("Edge engagementManage cancel_ad enters checked fallback when archive_completed_ad RPC throws", async () => {
    const sharedSnapMod = loadEdgeModule("supabase/functions/_shared/completedAdSnapshot.ts");
    const mod = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
      moduleExports: {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: vi.fn() },
        "../_shared/completedAdSnapshot.ts": sharedSnapMod,
        "../_shared/atwEngine.ts": { calculateTierForScore: () => ({}) },
        "../_shared/cors.ts": {
          jsonResponse: (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s }),
          errorResponse: (m: string, s = 400) => new Response(JSON.stringify({ error: m }), { status: s }),
        },
        "../_shared/milestoneNotifications.ts": {
          checkAndInsertEdgeMilestoneNotifications: vi.fn(async () => ({})),
          parseNumericAtwLevel: () => 1,
        },
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: vi.fn(async () => {}),
          invalidateHighlightsPoolCacheEdge: vi.fn(async () => {}),
        },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: vi.fn(async () => ({ allowed: true, retryAfter: 0 })),
          upstashPipeline: vi.fn(async () => null),
        },
        "../_shared/recovery.ts": {
          archiveRowsToRecoveryTrashEdge: vi.fn(async () => {}),
        },
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: vi.fn() },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: vi.fn() },
      },
    });

    const events: string[] = [];
    let upsertedCompleted: any = null;
    const sb = {
      rpc: vi.fn(async () => {
        events.push("rpc:throw");
        throw new Error("edge rpc threw");
      }),
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({
          data: table === "addsactive" ? { ...FULL_AD_ROW, completed_at: null } : null,
          error: null,
        })),
        upsert: vi.fn(async (rows: any[]) => {
          events.push(`upsert:${table}`);
          if (table === "completed_ads") upsertedCompleted = rows[0];
          return { error: null };
        }),
        delete: vi.fn(() => {
          events.push(`delete:${table}`);
          const chain: any = {
            eq: vi.fn(() => chain),
            then: (resolve: any) => resolve({ error: null }),
          };
          return chain;
        }),
      })),
    };

    const res = await (mod.handlePauseOrCancel as (
      s: any,
      e: string,
      a: string,
      b: Record<string, unknown>,
    ) => Promise<Response>)(sb, "owner@paayh.com", "cancel_ad", { adId: FULL_AD_ROW.id });

    expect(res.status).toBe(200);
    expect(events).toContain("rpc:throw");
    expect(events).toContain("upsert:completed_ads");
    expect(upsertedCompleted.ad_media_url).toBe("https://cdn.example.com/primary.jpg");
    expect("ad_media" in upsertedCompleted).toBe(false);
    expect(upsertedCompleted.is_boosted).toBe(true);
    expect(upsertedCompleted.boosted_amount).toBe(12500);
    expect(upsertedCompleted.campaign_days).toBe(7);
  });

  it("Web impressionFlushWorker fallback calls archive_completed_ad first, uses buildCompletedAdSnapshot on RPC error, aborts deletes on completed_ads failure, and logs addscompleted errors", async () => {
    const events: string[] = [];
    let upsertedCompleted: any = null;
    let completedErr: any = null;
    const adId = FULL_AD_ROW.id as string;
    let redisEvalImpl: (...args: any[]) => Promise<any> = async () => 1;
    let hgetallImpl: (k: string) => Promise<Record<string, string>> = async () => ({});

    vi.doMock("@/lib/utils/cache", () => ({
      evictAdFromL1FeedCaches: vi.fn(),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        eval: vi.fn((...args: any[]) => redisEvalImpl(...args)),
        hgetall: vi.fn((k: string) => hgetallImpl(k)),
        hdel: vi.fn(async () => 1),
        hlen: vi.fn(async () => 0),
        hset: vi.fn(async () => 1),
        smembers: vi.fn(async () => []),
        srem: vi.fn(async () => 1),
        del: vi.fn(async () => 1),
        set: vi.fn(async () => "OK"),
        scan: vi.fn(async () => ["0", []]),
      },
      isRedisReady: vi.fn(() => true),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: vi.fn(async (fn: string) => {
          events.push(`rpc:${fn}`);
          if (fn === "archive_completed_ad") return { error: { message: "rpc down" } };
          return { data: null, error: { code: "42883", message: "function does not exist" } };
        }),
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          update: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn(async () => ({
            data: table === "addsactive" ? { ...FULL_AD_ROW, impression_count: 999, impressions: 1000, completed_at: null } : null,
            error: null,
          })),
          upsert: vi.fn(async (rows: any[]) => {
            events.push(`upsert:${table}`);
            if (table === "completed_ads") {
              upsertedCompleted = rows[0];
              return { error: completedErr };
            }
            if (table === "addscompleted") {
              return { error: { message: "legacy failure" } };
            }
            return { error: null };
          }),
          delete: vi.fn(() => {
            events.push(`delete:${table}`);
            const chain: any = {
              eq: vi.fn(() => chain),
              then: (resolve: any) => resolve({ error: null }),
            };
            return chain;
          }),
        })),
      },
    }));

    const { runTwoPhaseImpressionAndClickFlush } = await import("@/lib/ads/impressionFlushWorker");
    const setupRedisBatch = () => {
      redisEvalImpl = async (_s: string, _n: number, src: string, dst: string) =>
        src === "buffer:ad_impressions" && String(dst || "").includes("processing")
          ? [adId, "1"]
          : 0;
      hgetallImpl = async (k: string) =>
        k.includes("processing") && k.includes("buffer:ad_impressions") ? { [adId]: "1" } : {};
    };
    const flushParams = {
      drainL1: async () => {},
      redisKeyImpressions: "buffer:ad_impressions",
      clickBufferRedisKeys: {},
    };

    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => {});

    // Case 1: completed_ads.upsert error aborts live delete
    setupRedisBatch();
    completedErr = { code: "PGRST204", message: "missing column" };
    await runTwoPhaseImpressionAndClickFlush(flushParams).catch(() => {});
    expect(events).toContain("rpc:archive_completed_ad");
    expect(events).toContain("upsert:completed_ads");
    expect(events).not.toContain("delete:addsactive");
    expect(events).not.toContain("delete:bidded_ads");

    // Case 2: completed_ads.upsert succeeds -> snapshot maps ad_media->ad_media_url, logs addscompleted failure, then deletes live rows
    events.length = 0;
    upsertedCompleted = null;
    completedErr = null;
    consoleErr.mockClear();
    setupRedisBatch();
    await runTwoPhaseImpressionAndClickFlush(flushParams);
    expect(events).toContain("rpc:archive_completed_ad");
    expect(events).toContain("upsert:completed_ads");
    expect(events).toContain("upsert:addscompleted");
    expect(events).toContain("delete:addsactive");
    expect(events).toContain("delete:bidded_ads");
    expect(upsertedCompleted.ad_media_url).toBe("https://cdn.example.com/primary.jpg");
    expect("ad_media" in upsertedCompleted).toBe(false);
    expect(upsertedCompleted.is_boosted).toBe(true);
    expect(upsertedCompleted.boosted_amount).toBe(12500);
    expect(upsertedCompleted.campaign_days).toBe(7);
    expect(upsertedCompleted.is_ai_content).toBe(true);
    expect(consoleErr).toHaveBeenCalledWith(
      expect.stringContaining("impression_flush_archive_addscompleted_failed"),
    );
  });

  it("Web claimFallback, coalescer, and Edge engagementManage wire RPC-first + buildCompletedAdSnapshot + checked abort + addscompleted logging", () => {
    const claimFallbackSrc = readRepoFile("lib/earn/claimFallback.ts");
    expect(claimFallbackSrc).toContain('supabaseAdmin.rpc("archive_completed_ad"');
    expect(claimFallbackSrc).toContain("buildCompletedAdSnapshot");
    expect(claimFallbackSrc).toContain("Aborting live delete because completed_ads.upsert failed");
    expect(claimFallbackSrc).toContain("[claimFallback] addscompleted.upsert failed after completed_ads succeeded:");

    const coalescerSrc = readRepoFile("lib/impressions/coalescer.ts");
    expect(coalescerSrc).toContain('if (targetTable === "addsactive" && isNowExhausted)');
    expect(coalescerSrc).toContain('supabaseAdmin.rpc("archive_completed_ad"');
    expect(coalescerSrc).toContain("buildCompletedAdSnapshot");
    expect(coalescerSrc).toContain("Aborting live delete because completed_ads.upsert failed");
    expect(coalescerSrc).toContain("[coalescer] addscompleted.upsert failed after completed_ads succeeded:");

    const engagementManageSrc = readRepoFile("supabase/functions/campaigns-action/engagementManage.ts");
    expect(engagementManageSrc).toContain('from "../_shared/completedAdSnapshot.ts"');
    expect(engagementManageSrc).toContain("buildCompletedAdSnapshot(activeAd");
    expect(engagementManageSrc).toContain("Aborting live delete because completed_ads.upsert failed");
  });
});
