import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { overlayPendingCampaignMetrics } from "@/lib/impressionBuffer";
import {
  applyPinShardDeltasToRows,
  getPendingPinShardDeltas,
} from "@/lib/bookmarks/pinShardDeltas";
import {
  getPendingAdGeoDeltas,
  overlayPendingGeoMetrics,
} from "@/lib/ads/adGeoBuffer";
import { normalizeAdminAdRecord } from "@/lib/admin/adminCampaignShared";
import { decryptProfilePII } from "@/lib/security/piiCrypto";
import {
  computeAdFinancials,
  mergeAdAudienceEntries,
  type AdvertiserProfileLite,
} from "@/lib/admin/adminMarketMetrics";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const EARNING_TYPES = ["earning", "earn", "ad_earning", "poll_earning"];

import redisConnection, { isRedisReady } from "@/lib/redis";
import { requireAdminAccess } from "@/lib/security/adminRbac";

const AD_DETAIL_CACHE_TTL_SEC = 30;
const AD_DETAIL_TABLES = ["addsactive", "adds", "completed_ads", "addscompleted"] as const;
type AdDetailTable = (typeof AD_DETAIL_TABLES)[number];

const AD_DETAIL_COLS =
  "id, user_email, ad_type, ad_content, ad_media, ad_media_type, ad_media_url, ad_action_buttons, action_phone, action_whatsapp, action_website, action_email, action_ios, action_android, action_watch_now, product_name, product_price, product_cta_type, product_cta_link, poll_question, poll_options, poll_vote_counts, poll_total_votes, allow_bookmark, bookmark_count, pin_count, post_style, custom_brand_name, custom_logo_url, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, is_admin_post, is_paused, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, daily_impression_cap, user_frequency_cap, industry, interest, country, state, province, gender, age_range, targeting_all, employment_status, lifestyle, behavior, personality, target_behavior_segments, target_user_emails, mutual_adds_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_share, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_poll, geo_views, geo_clicks, geo_region_views, geo_region_clicks, fraud_intercepted_count, admin_statement, created_at, completed_at";

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const includeAudience = searchParams.get("includeAudience") === "true";
    const audienceTabRaw = searchParams.get("audienceTab")?.trim().toLowerCase() || "";
    const audienceTab = ["viewers", "clickers", "time", "earners"].includes(audienceTabRaw)
      ? (audienceTabRaw as "viewers" | "clickers" | "time" | "earners")
      : null;
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "25", 10) || 25));
    const tableHintRaw = (searchParams.get("table") || "").trim().toLowerCase();
    const tableHint = (AD_DETAIL_TABLES as readonly string[]).includes(tableHintRaw)
      ? (tableHintRaw as AdDetailTable)
      : null;
    const fresh = searchParams.get("fresh") === "true" || searchParams.get("fresh") === "1";

    if (!id) {
      return NextResponse.json({ error: "Ad ID parameter is required" }, { status: 400 });
    }

    const cleanId = id.trim();
    const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    if (!UUID_RE.test(cleanId)) {
      return NextResponse.json({ error: "Invalid Ad ID format (must be a valid UUID)" }, { status: 400 });
    }

    const cacheKey = `admin:ad_detail:v1:${cleanId}:${includeAudience ? audienceTab || "full" : "core"}:${page}:${limit}`;
    if (!fresh && isRedisReady()) {
      try {
        const cachedRaw = await redisConnection.get(cacheKey);
        if (cachedRaw) {
          const parsed = JSON.parse(cachedRaw);
          if (parsed?.ad) {
            const cachedAdId = String(parsed.ad.id || "");
            const [metricRows, pinDeltas, geoDeltas] = await Promise.all([
              overlayPendingCampaignMetrics([parsed.ad]),
              getPendingPinShardDeltas([cachedAdId]).catch(() => ({})),
              getPendingAdGeoDeltas([cachedAdId]).catch(() => ({})),
            ]);
            const [overlaidCached] = overlayPendingGeoMetrics(
              applyPinShardDeltasToRows(metricRows, pinDeltas),
              geoDeltas
            );
            parsed.ad = normalizeAdminAdRecord(overlaidCached || parsed.ad);
          }
          return NextResponse.json({ ...parsed, cached: true }, { headers: NO_STORE_HEADERS });
        }
      } catch {}
    }

    const dbRead = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;
    const fetchByTable = async (tbl: AdDetailTable) => {
      try {
        let res = await dbRead.from(tbl).select(AD_DETAIL_COLS).eq("id", cleanId).maybeSingle();
        if (
          res?.error &&
          (res.error.code === "42703" || String(res.error.message || "").includes("does not exist"))
        ) {
          res = await dbRead
            .from(tbl)
            .select(
              "id, user_email, ad_type, ad_content, ad_media, ad_media_type, product_name, is_admin_post, is_paused, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, country, state, created_at, completed_at, mutual_adds_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more"
            )
            .eq("id", cleanId)
            .maybeSingle();
        }
        return !res?.error && res?.data ? { ad: res.data, table: tbl } : null;
      } catch {
        return null;
      }
    };

    let matched: { ad: any; table: AdDetailTable } | null = null;
    if (tableHint) {
      matched = await fetchByTable(tableHint);
    }
    if (!matched) {
      const remainingTables = AD_DETAIL_TABLES.filter((t) => t !== tableHint);
      const parallelHits = await Promise.all(remainingTables.map((t) => fetchByTable(t)));
      matched = parallelHits.find(Boolean) || null;
    }

    const ad = matched?.ad || null;
    const table: string = matched?.table || "addsactive";

    if (!ad) {
      return NextResponse.json(
        { error: `Ad campaign with ID '${cleanId}' was not found in database.` },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const targetAdId = String(ad.id || "");
    const [metricRows, pinDeltas, geoDeltas] = await Promise.all([
      overlayPendingCampaignMetrics([ad]),
      getPendingPinShardDeltas([targetAdId], { usePrimary: fresh }).catch(() => ({})),
      getPendingAdGeoDeltas([targetAdId]).catch(() => ({})),
    ]);
    const [overlaidAd] = overlayPendingGeoMetrics(
      applyPinShardDeltasToRows(metricRows, pinDeltas),
      geoDeltas
    );
    const normalizedAd = normalizeAdminAdRecord(overlaidAd || ad);

    if (!includeAudience) {
      const corePayload = { success: true, ad: normalizedAd, table };
      if (isRedisReady()) {
        redisConnection
          .set(cacheKey, JSON.stringify(corePayload), "EX", AD_DETAIL_CACHE_TTL_SEC)
          .catch(() => {});
      }
      return NextResponse.json(corePayload, { headers: NO_STORE_HEADERS });
    }

    const financials = computeAdFinancials(normalizedAd, table);
    const advEmail = String(normalizedAd.user_email || "").trim().toLowerCase();

    // 500M+ Fast Paginated Path: fetch ONLY summary counts + the requested 25-row audience tab
    if (audienceTab) {
      const from = (page - 1) * limit;
      const to = from + limit - 1;

      // Exact summary counts via indexed RPC (or head-count fallback)
      let summary = {
        uniqueViewers: 0,
        uniqueClickers: 0,
        uniqueEarners: 0,
        totalViews: financials.totalViews,
        totalCtaClicksLogged: financials.totalCtaClicks,
        totalFocusSeconds: 0,
        avgFocusSecondsPerViewer: 0,
        totalPaidToEarners: 0,
        ctaPerUserTrackingActive: true,
      };

      try {
        if (typeof (dbRead as any)?.rpc === "function") {
          const { data: rpcSummary, error: rpcErr } = await (dbRead as any).rpc(
            "get_ad_audience_summary",
            { p_ad_id: cleanId }
          );
          if (!rpcErr && rpcSummary && typeof rpcSummary === "object") {
            summary = {
              uniqueViewers: Number(rpcSummary.uniqueViewers || 0),
              uniqueClickers: Number(rpcSummary.uniqueClickers || 0),
              uniqueEarners: Number(rpcSummary.uniqueEarners || 0),
              totalViews: Math.max(financials.totalViews, Number(rpcSummary.totalViews || 0)),
              totalCtaClicksLogged: Number(rpcSummary.totalCtaClicksLogged || 0),
              totalFocusSeconds: Number(rpcSummary.totalFocusSeconds || 0),
              avgFocusSecondsPerViewer: Number(rpcSummary.avgFocusSecondsPerViewer || 0),
              totalPaidToEarners: Number(rpcSummary.totalPaidToEarners || 0),
              ctaPerUserTrackingActive: rpcSummary.ctaPerUserTrackingActive !== false,
            };
          } else {
            throw new Error("summary_rpc_unavailable");
          }
        } else {
          throw new Error("summary_rpc_unavailable");
        }
      } catch {
        const [vCnt, eCnt, cCnt] = await Promise.all([
          dbRead
            .from("ad_impressions")
            .select("user_email", { count: "estimated", head: true })
            .eq("ad_id", cleanId)
            .then((r: any) => Number(r?.count || 0), () => 0),
          dbRead
            .from("ad_impressions")
            .select("user_email", { count: "estimated", head: true })
            .eq("ad_id", cleanId)
            .gt("total_earned", 0)
            .then((r: any) => Number(r?.count || 0), () => 0),
          dbRead
            .from("ad_cta_clicks")
            .select("user_email", { count: "estimated", head: true })
            .eq("ad_id", cleanId)
            .then(
              (r: any) => ({ count: Number(r?.count || 0), active: !r?.error }),
              () => ({ count: 0, active: false })
            ),
        ]);
        summary.uniqueViewers = vCnt;
        summary.uniqueEarners = eCnt;
        summary.uniqueClickers = cCnt.count;
        summary.ctaPerUserTrackingActive = cCnt.active;
      }

      // Query ONLY the currently active audience sub-tab using covering indexes
      let pageTotal = 0;
      let tabImpressions: Array<Record<string, any>> = [];
      let tabClicks: Array<Record<string, any>> = [];
      let tabPollVotes: Array<Record<string, any>> = [];
      let tabEarnPayments: Array<Record<string, any>> = [];

      if (audienceTab === "clickers") {
        try {
          const clkRes = await dbRead
            .from("ad_cta_clicks")
            .select("user_email, click_type, click_count, first_clicked_at, last_clicked_at", {
              count: "estimated",
            })
            .eq("ad_id", cleanId)
            .order("click_count", { ascending: false })
            .order("last_clicked_at", { ascending: false })
            .range(from, to);

          if (!clkRes?.error && Array.isArray(clkRes?.data)) {
            tabClicks = clkRes.data;
            pageTotal = Number(clkRes.count ?? tabClicks.length);
            summary.ctaPerUserTrackingActive = true;
          } else {
            summary.ctaPerUserTrackingActive = false;
          }
        } catch {
          summary.ctaPerUserTrackingActive = false;
        }
        if (tabClicks.length === 0) {
          const pvRes = await dbRead
            .from("ad_poll_votes")
            .select("user_email, option_index, created_at", { count: "estimated" })
            .eq("ad_id", cleanId)
            .order("created_at", { ascending: false })
            .range(from, to);
          if (!pvRes?.error && Array.isArray(pvRes?.data)) {
            tabPollVotes = pvRes.data;
            pageTotal = Math.max(pageTotal, Number(pvRes.count ?? tabPollVotes.length));
          }
        }
      } else {
        let q = dbRead
          .from("ad_impressions")
          .select("user_email, view_count, today_view_count, last_viewed_at, total_focus_seconds, total_earned", {
            count: "estimated",
          })
          .eq("ad_id", cleanId);

        if (audienceTab === "earners") {
          q = q
            .gt("total_earned", 0)
            .order("total_earned", { ascending: false })
            .order("total_focus_seconds", { ascending: false });
        } else if (audienceTab === "time") {
          q = q
            .order("total_focus_seconds", { ascending: false })
            .order("view_count", { ascending: false });
        } else {
          q = q.order("last_viewed_at", { ascending: false });
        }

        const impRes = await q.range(from, to);
        if (!impRes?.error && Array.isArray(impRes?.data)) {
          tabImpressions = impRes.data;
          pageTotal = Number(impRes.count ?? tabImpressions.length);
        }

        // Indexed fallback for earners when ad_impressions.total_earned is not populated
        if (audienceTab === "earners" && tabImpressions.length === 0) {
          const payRes = await dbRead
            .from("payments")
            .select("user_email, amount, metadata, created_at", { count: "estimated" })
            .in("type", EARNING_TYPES)
            .eq("status", "success")
            .eq("metadata->>ad_id", cleanId)
            .order("amount", { ascending: false })
            .range(from, to);
          if (!payRes?.error && Array.isArray(payRes?.data)) {
            tabEarnPayments = payRes.data;
            pageTotal = Number(payRes.count ?? tabEarnPayments.length);
            summary.uniqueEarners = Math.max(summary.uniqueEarners, pageTotal);
          }
        }
      }

      const pageEmails = new Set<string>();
      if (advEmail) pageEmails.add(advEmail);
      for (const r of tabImpressions) {
        const em = String(r?.user_email || "").trim().toLowerCase();
        if (em) pageEmails.add(em);
      }
      for (const r of tabClicks) {
        const em = String(r?.user_email || "").trim().toLowerCase();
        if (em) pageEmails.add(em);
      }
      for (const r of tabPollVotes) {
        const em = String(r?.user_email || "").trim().toLowerCase();
        if (em) pageEmails.add(em);
      }
      for (const r of tabEarnPayments) {
        const em = String(r?.user_email || "").trim().toLowerCase();
        if (em) pageEmails.add(em);
      }

      // Enrich the <= 25 page users with their CTA clicks/poll votes/payments if needed
      if (pageEmails.size > 0 && audienceTab !== "clickers") {
        const emList = Array.from(pageEmails).filter((e) => e !== advEmail);
        if (emList.length > 0) {
          const [extraClk, extraPoll] = await Promise.all([
            dbRead
              .from("ad_cta_clicks")
              .select("user_email, click_type, click_count, last_clicked_at")
              .eq("ad_id", cleanId)
              .in("user_email", emList)
              .then((r: any) => (!r?.error && Array.isArray(r?.data) ? r.data : []), () => []),
            dbRead
              .from("ad_poll_votes")
              .select("user_email, option_index, created_at")
              .eq("ad_id", cleanId)
              .in("user_email", emList)
              .then((r: any) => (!r?.error && Array.isArray(r?.data) ? r.data : []), () => []),
          ]);
          tabClicks = extraClk;
          tabPollVotes = extraPoll;
        }
      }

      const profilesMap: Record<string, Partial<AdvertiserProfileLite>> = {};
      const emailList = Array.from(pageEmails);
      if (emailList.length > 0) {
        try {
          const uRes = await dbRead
            .from("users")
            .select('email, username, "firstName", "lastName", business_name, country, monetized, atw_tier')
            .in("email", emailList);
          if (!uRes?.error && Array.isArray(uRes?.data)) {
            for (const rawUser of uRes.data) {
              const dec = (decryptProfilePII(rawUser) || rawUser) as Record<string, any>;
              const em = String(dec.email || "").trim().toLowerCase();
              if (em) profilesMap[em] = dec;
            }
          }
        } catch {}
      }

      const merged = mergeAdAudienceEntries({
        impressions: tabImpressions,
        ctaClicks: tabClicks,
        pollVotes: tabPollVotes,
        earnPayments: tabEarnPayments,
        profilesMap,
        fallbackCpi: financials.costPerImpression,
        ctaPerUserTrackingActive: summary.ctaPerUserTrackingActive,
      });

      const items =
        audienceTab === "viewers"
          ? merged.viewers
          : audienceTab === "clickers"
          ? merged.clickers
          : audienceTab === "time"
          ? merged.topTimeSpent
          : merged.topEarners;

      const tabPayload = {
          success: true,
          ad: normalizedAd,
          table,
          financials,
          advertiserProfile: advEmail ? profilesMap[advEmail] || null : null,
          audience: {
            summary: {
              ...summary,
              uniqueViewers: Math.max(summary.uniqueViewers, audienceTab === "viewers" ? pageTotal : 0),
              uniqueClickers: Math.max(summary.uniqueClickers, audienceTab === "clickers" ? pageTotal : 0),
              uniqueEarners: Math.max(summary.uniqueEarners, audienceTab === "earners" ? pageTotal : 0),
            },
            viewers: audienceTab === "viewers" ? items : [],
            clickers: audienceTab === "clickers" ? items : [],
            topTimeSpent: audienceTab === "time" ? items : [],
            topEarners: audienceTab === "earners" ? items : [],
          },
          audiencePage: {
            tab: audienceTab,
            page,
            limit,
            total: pageTotal,
            hasMore: from + items.length < pageTotal,
            items,
          },
        };
      if (isRedisReady()) {
        redisConnection
          .set(cacheKey, JSON.stringify(tabPayload), "EX", AD_DETAIL_CACHE_TTL_SEC)
          .catch(() => {});
      }
      return NextResponse.json(tabPayload, { headers: NO_STORE_HEADERS });
    }

    const [impressionsRes, ctaClicksRes, pollVotesRes, earnPaymentsRes] = await Promise.all([
      (async () => {
        try {
          let res: { data: Record<string, any>[] | null; error: any } = await dbRead
            .from("ad_impressions")
            .select("user_email, view_count, today_view_count, last_viewed_at, total_focus_seconds, total_earned")
            .eq("ad_id", cleanId)
            .order("last_viewed_at", { ascending: false })
            .limit(2000);
          if (
            res?.error &&
            (res.error.code === "42703" || String(res.error.message || "").includes("does not exist"))
          ) {
            res = await dbRead
              .from("ad_impressions")
              .select("user_email, view_count, today_view_count, last_viewed_at")
              .eq("ad_id", cleanId)
              .order("last_viewed_at", { ascending: false })
              .limit(2000);
          }
          return !res?.error && Array.isArray(res?.data) ? res.data : [];
        } catch {
          return [];
        }
      })(),
      (async () => {
        try {
          const res = await dbRead
            .from("ad_cta_clicks")
            .select("user_email, click_type, click_count, first_clicked_at, last_clicked_at")
            .eq("ad_id", cleanId)
            .order("last_clicked_at", { ascending: false })
            .limit(2000);
          if (res?.error) {
            return { rows: [] as Array<Record<string, any>>, active: false };
          }
          return {
            rows: Array.isArray(res?.data) ? res.data : [],
            active: true,
          };
        } catch {
          return { rows: [] as Array<Record<string, any>>, active: false };
        }
      })(),
      (async () => {
        try {
          const res = await dbRead
            .from("ad_poll_votes")
            .select("user_email, option_index, created_at")
            .eq("ad_id", cleanId)
            .order("created_at", { ascending: false })
            .limit(2000);
          return !res?.error && Array.isArray(res?.data) ? res.data : [];
        } catch {
          return [];
        }
      })(),
      (async () => {
        try {
          const res = await dbRead
            .from("payments")
            .select("user_email, amount, metadata, created_at")
            .in("type", EARNING_TYPES)
            .eq("status", "success")
            .eq("metadata->>ad_id", cleanId)
            .order("created_at", { ascending: false })
            .limit(2000);
          return !res?.error && Array.isArray(res?.data) ? res.data : [];
        } catch {
          return [];
        }
      })(),
    ]);

    const audienceEmails = new Set<string>();
    if (advEmail) audienceEmails.add(advEmail);
    for (const r of impressionsRes) {
      const em = String(r?.user_email || "").trim().toLowerCase();
      if (em) audienceEmails.add(em);
    }
    for (const r of ctaClicksRes.rows) {
      const em = String(r?.user_email || "").trim().toLowerCase();
      if (em) audienceEmails.add(em);
    }
    for (const r of pollVotesRes) {
      const em = String(r?.user_email || "").trim().toLowerCase();
      if (em) audienceEmails.add(em);
    }
    for (const r of earnPaymentsRes) {
      const em = String(r?.user_email || "").trim().toLowerCase();
      if (em) audienceEmails.add(em);
    }

    const profilesMap: Record<string, Partial<AdvertiserProfileLite>> = {};
    const emailList = Array.from(audienceEmails);
    for (let i = 0; i < emailList.length; i += 200) {
      const chunk = emailList.slice(i, i + 200);
      try {
        const pRes = await dbRead
          .from("users")
          .select('email, username, "firstName", "lastName", business_name, "profileImage", country, monetized, atw_tier')
          .in("email", chunk);
        if (!pRes?.error && Array.isArray(pRes?.data)) {
          for (const rawUser of pRes.data) {
            const dec = (decryptProfilePII(rawUser) || rawUser) as Record<string, any>;
            const em = String(dec.email || "").trim().toLowerCase();
            if (em) profilesMap[em] = dec;
          }
        }
      } catch {}
    }

    const audience = mergeAdAudienceEntries({
      impressions: impressionsRes,
      ctaClicks: ctaClicksRes.rows,
      pollVotes: pollVotesRes,
      earnPayments: earnPaymentsRes,
      profilesMap,
      fallbackCpi: financials.costPerImpression,
      ctaPerUserTrackingActive: ctaClicksRes.active,
    });

    return NextResponse.json(
      {
        success: true,
        ad: normalizedAd,
        table,
        financials,
        audience,
        advertiserProfile: advEmail ? profilesMap[advEmail] || null : null,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("❌ Error in GET /api/admin/ad-details:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
