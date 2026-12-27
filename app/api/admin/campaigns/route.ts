import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { decryptSensitiveField } from "@/lib/security/piiCrypto";
import { NGN_AD_RATES } from "@/lib/utils/currency";
import {
  ADMIN_CAMPAIGNS_CACHE_PREFIX,
  CACHE_TTL_SECONDS,
  adminCampaignActionSchema,
  getAdminCampaignsCacheVersion,
  normalizeAdminAdRecord,
  sanitizePostgrestSearch,
} from "@/lib/admin/adminCampaignShared";
import { handleAdminAdCampaignAction } from "@/lib/admin/adminCampaignAdActions";
import { handleAdminHighlightCampaignAction } from "@/lib/admin/adminCampaignHighlightActions";
import {
  overlayPendingCampaignMetrics,
  overlayPendingHighlightMetrics,
} from "@/lib/impressionBuffer";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

const AD_ACTIONS = new Set([
  "approve_ad",
  "reject_ad",
  "pause_ad",
  "resume_ad",
  "deactivate_ad",
  "delete_ad",
  "save_ad_edit",
  "direct_post_ad",
]);

const HIGHLIGHT_ACTIONS = new Set([
  "approve_highlight",
  "reject_highlight",
  "pause_highlight",
  "resume_highlight",
  "delete_highlight",
  "save_highlight_edit",
  "direct_post_highlight",
]);

import { requireAdminAccess } from "@/lib/security/adminRbac";

/**
 * GET /api/admin/campaigns?tab=active-ads&page=0&limit=10&search=
 */
export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const { searchParams } = new URL(req.url);
    const tab = searchParams.get("tab") || "active-ads";
    const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
    const limit = Math.min(Math.max(parseSafeInt(searchParams.get("limit"), 10), 1), 50);
    const rawSearch = (searchParams.get("search") || "").trim();
    const search = sanitizePostgrestSearch(rawSearch);
    const fresh = searchParams.get("fresh") === "true";

    const cursorCreatedAt = (searchParams.get("cursorCreatedAt") || "").trim();
    const validCursor =
      cursorCreatedAt && Number.isFinite(Date.parse(cursorCreatedAt))
        ? new Date(cursorCreatedAt).toISOString()
        : "";
    const cacheVersion = await getAdminCampaignsCacheVersion();
    const baseCacheKey = `${ADMIN_CAMPAIGNS_CACHE_PREFIX}${tab}:${page}:${limit}:${search.toLowerCase()}:${validCursor}`;
    const cacheKey = cacheVersion === "0" ? baseCacheKey : `${baseCacheKey}:v${cacheVersion}`;

    let targetTable = "addsactive";
    let isHighlight = false;

    if (tab === "ad-approvals") {
      targetTable = "adds";
    } else if (tab === "active-ads") {
      targetTable = "addsactive";
    } else if (tab === "highlight-approvals") {
      targetTable = "news";
      isHighlight = true;
    } else if (tab === "active-highlights") {
      targetTable = "newsactive";
      isHighlight = true;
    } else {
      return NextResponse.json({ error: `Invalid tab parameter: ${tab}` }, { status: 400, headers: NO_STORE_HEADERS });
    }

    if (!fresh && isRedisReady()) {
      try {
        const cached = await redisConnection.get(cacheKey);
        if (cached) {
          const parsed = JSON.parse(cached);
          const rawCachedRows = Array.isArray(parsed?.data) ? parsed.data : [];
          const overlaidRows = isHighlight
            ? await overlayPendingHighlightMetrics(rawCachedRows)
            : (await overlayPendingCampaignMetrics(rawCachedRows)).map((row: any) =>
                normalizeAdminAdRecord(row)
              );

          return NextResponse.json(
            { ...parsed, data: overlaidRows, cached: true },
            {
              headers: {
                ...NO_STORE_HEADERS,
                "X-Cache": "HIT",
              },
            }
          );
        }
      } catch (err) {
        console.warn("⚠️ Redis cache read error in /api/admin/campaigns:", err);
      }
    }

    const ADMIN_CAMPAIGN_AD_COLS =
      tab === "ad-approvals"
        ? "id, user_email, ad_type, ad_content, ad_media, ad_media_type, ad_media_url, ad_action_buttons, action_phone, action_whatsapp, action_website, action_email, action_ios, action_android, action_watch_now, product_name, product_price, product_cta_type, product_cta_link, poll_question, poll_options, allow_bookmark, post_style, custom_brand_name, custom_logo_url, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, is_admin_post, is_paused, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, daily_impression_cap, user_frequency_cap, industry, interest, country, state, province, gender, age_range, targeting_all, employment_status, lifestyle, behavior, personality, target_behavior_segments, target_user_emails, admin_statement, status, payment_status, approved_at, created_at"
        : "id, user_email, ad_type, ad_content, ad_media, ad_media_type, ad_media_url, ad_action_buttons, action_phone, action_whatsapp, action_website, action_email, action_ios, action_android, action_watch_now, product_name, product_price, product_cta_type, product_cta_link, poll_question, poll_options, poll_vote_counts, poll_total_votes, allow_bookmark, post_style, custom_brand_name, custom_logo_url, custom_sponsor_name, custom_sponsor_handle, custom_sponsor_logo, is_admin_post, is_paused, is_bidded, bid_price, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, daily_impression_cap, user_frequency_cap, industry, interest, country, state, province, gender, age_range, targeting_all, employment_status, lifestyle, behavior, personality, target_behavior_segments, target_user_emails, mutual_adds_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_share, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more, clicks_poll, fraud_intercepted_count, admin_statement, created_at, completed_at";
    const ADMIN_CAMPAIGN_HL_COLS =
      tab === "highlight-approvals"
        ? "id, user_email, title, content, interest, image_url, country, state, province, post_style, custom_brand_name, custom_logo_url, scheduled_start_at, target_behavior_segments, target_user_emails, is_admin_post, is_paused, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, admin_statement, status, payment_status, approved_at, created_at"
        : "id, user_email, title, content, interest, image_url, country, state, province, post_style, custom_brand_name, custom_logo_url, scheduled_start_at, target_behavior_segments, target_user_emails, is_admin_post, is_paused, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, impression_count, total_clicks, admin_statement, created_at";

    const dbClient = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
    const buildCampaignQuery = (cols: string) => {
      let q = dbClient.from(targetTable).select(cols, { count: "estimated" });
      if (validCursor) {
        q = q.lt("created_at", validCursor);
      }
      return q;
    };
    let query = buildCampaignQuery(isHighlight ? ADMIN_CAMPAIGN_HL_COLS : ADMIN_CAMPAIGN_AD_COLS);

    if (search) {
      const s = search.trim();
      const lower = s.toLowerCase();
      const isUuid = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(rawSearch);
      if (isHighlight) {
        if (isUuid) {
          query = query.eq("id", rawSearch);
        } else if (lower.includes("@") && !lower.includes(" ")) {
          query = query.eq("user_email", lower);
        } else {
          const safeQ = s.replace(/"/g, "");
          query = query.or(
            `interest.eq."${safeQ}",title.eq."${safeQ}",and(title.gte."${safeQ}",title.lt."${safeQ}\uffff")`
          );
        }
      } else {
        if (isUuid) {
          query = query.eq("id", rawSearch);
        } else if (lower.includes("@") && !lower.includes(" ")) {
          query = query.eq("user_email", lower);
        } else if (Object.prototype.hasOwnProperty.call(NGN_AD_RATES, lower)) {
          query = query.or(`ad_type.eq.${lower},industry.eq.${lower}`);
        } else {
          query = query.gte("product_name", s).lt("product_name", `${s}\uffff`);
        }
      }
    }

    const orderedQ = query.order("created_at", { ascending: false });
    let { data, count, error } = validCursor
      ? await orderedQ.limit(limit)
      : await orderedQ.range(page * limit, (page + 1) * limit - 1);

    if (
      error &&
      (error.code === "42703" || String(error.message || "").includes("does not exist"))
    ) {
      const fbQ = buildCampaignQuery(
        isHighlight
          ? "id, user_email, title, content, interest, image_url, is_admin_post, is_paused, bid_price, total_cost, campaign_days, created_at"
          : "id, user_email, ad_type, ad_content, ad_media, ad_media_type, product_name, is_admin_post, is_paused, cost_per_impression, total_cost, boosted_amount, impressions, impression_count, country, state, created_at, completed_at, mutual_adds_count, clicks_phone, clicks_whatsapp, clicks_website, clicks_email, clicks_product_cta, clicks_ios, clicks_android, clicks_watch_now, clicks_read_more"
      ).order("created_at", { ascending: false });
      const fbRes = validCursor
        ? await fbQ.limit(limit)
        : await fbQ.range(page * limit, (page + 1) * limit - 1);
      data = fbRes.data;
      count = fbRes.count;
      error = fbRes.error;
    }

    if (error) {
      console.error(`❌ Error fetching admin campaigns for ${tab}:`, error);
      return NextResponse.json({ error: "Failed to fetch campaigns" }, { status: 500, headers: NO_STORE_HEADERS });
    }

    const rawItems = data || [];
    const emailCandidates = new Set<string>();
    rawItems.forEach((item: any) => {
      if (item.user_email) {
        const trimmed = String(item.user_email).trim();
        emailCandidates.add(trimmed);
        emailCandidates.add(trimmed.toLowerCase());
      }
    });
    const emails = Array.from(emailCandidates).filter(Boolean);
    const profilesMap: Record<string, any> = {};

    if (emails.length > 0) {
      const { data: users } = await dbClient
        .from("users")
        .select('email, username, business_name, "firstName", "lastName"')
        .in("email", emails);

      (users || []).forEach((u: any) => {
        if (u.email) {
          profilesMap[u.email.toLowerCase().trim()] = {
            ...u,
            firstName: decryptSensitiveField(u.firstName) || "",
            lastName: decryptSensitiveField(u.lastName) || "",
          };
        }
      });
    }

    const enrichedData = rawItems.map((item: any) => {
      const emailLower = (item.user_email || "").toLowerCase().trim();
      const prof = profilesMap[emailLower] || null;
      const isPlainPost = item.post_style === "plain";
      const customBrand = item.custom_brand_name || item.custom_sponsor_name || null;

      const pubName = isPlainPost
        ? "Plain Announcement"
        : customBrand ||
          prof?.business_name ||
          (prof?.firstName ? `${prof.firstName} ${prof.lastName || ""}`.trim() : null) ||
          null;

      const pubHandle = isPlainPost
        ? ""
        : item.custom_sponsor_handle
          ? `@${String(item.custom_sponsor_handle).replace(/^@/, "")}`
          : prof?.username
            ? `@${String(prof.username).replace(/^@/, "")}`
            : item.user_email
              ? `@${item.user_email.split("@")[0]}`
              : "@user";

      return {
        ...item,
        publisher_name: pubName,
        publisher_handle: pubHandle,
        publisher_email: item.user_email,
      };
    });

    // Store PRE-overlay DB snapshot in Redis so cache hits overlay fresh live deltas without double-counting
    const rawResponseSnapshot = {
      success: true,
      tab,
      data: enrichedData,
      count: count || 0,
      page,
      limit,
      nextCursor:
        rawItems.length === limit ? (rawItems[rawItems.length - 1] as any)?.created_at || null : null,
      cached: false,
    };

    if (isRedisReady()) {
      redisConnection.set(cacheKey, JSON.stringify(rawResponseSnapshot), "EX", CACHE_TTL_SECONDS).catch(() => {});
    }

    const overlaidData = isHighlight
      ? await overlayPendingHighlightMetrics(enrichedData)
      : (await overlayPendingCampaignMetrics(enrichedData)).map((row: any) =>
          normalizeAdminAdRecord(row)
        );

    return NextResponse.json(
      {
        ...rawResponseSnapshot,
        data: overlaidData,
      },
      {
        headers: NO_STORE_HEADERS,
      }
    );
  } catch (err) {
    console.error("❌ Unexpected error in GET /api/admin/campaigns:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * POST /api/admin/campaigns (Action handler)
 */
export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "campaigns:manage");
    if (gate.response) return gate.response;
    const admin = gate.admin;

    let rawBody: unknown;
    try {
      rawBody = await req.json();
    } catch {
      return NextResponse.json({ error: "Malformed JSON request body" }, { status: 400 });
    }
    const parseResult = adminCampaignActionSchema.safeParse(rawBody);

    if (!parseResult.success) {
      return NextResponse.json(
        { error: "Invalid action payload", details: parseResult.error.format() },
        { status: 400 }
      );
    }

    const { action, id, payload } = parseResult.data;
    const now = new Date().toISOString();
    const adminEmail = admin.email.toLowerCase();

    if (AD_ACTIONS.has(action)) {
      return await handleAdminAdCampaignAction(action, adminEmail, now, id, payload);
    }

    if (HIGHLIGHT_ACTIONS.has(action)) {
      return await handleAdminHighlightCampaignAction(action, adminEmail, now, id, payload);
    }

    return NextResponse.json({ error: "Unhandled action" }, { status: 400 });
  } catch (err) {
    console.error("❌ Unexpected error in POST /api/admin/campaigns:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
