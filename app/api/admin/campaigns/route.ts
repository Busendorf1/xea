import { NextRequest, NextResponse } from "next/server";
import { verifyAdminUser } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { decryptSensitiveField } from "@/lib/security/piiCrypto";
import { NGN_AD_RATES } from "@/lib/utils/currency";
import {
  ADMIN_CAMPAIGNS_CACHE_PREFIX,
  CACHE_TTL_SECONDS,
  adminCampaignActionSchema,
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

/**
 * GET /api/admin/campaigns?tab=active-ads&page=0&limit=10&search=
 */
export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json({ error: "Forbidden: Admin access required" }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const tab = searchParams.get("tab") || "active-ads";
    const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
    const limit = Math.min(Math.max(parseSafeInt(searchParams.get("limit"), 10), 1), 50);
    const rawSearch = (searchParams.get("search") || "").trim();
    const search = sanitizePostgrestSearch(rawSearch);
    const fresh = searchParams.get("fresh") === "true";

    const cacheKey = `${ADMIN_CAMPAIGNS_CACHE_PREFIX}${tab}:${page}:${limit}:${search.toLowerCase()}`;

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

    const dbClient = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
    let query = dbClient.from(targetTable).select("*", { count: "exact" });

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

    const { data, count, error } = await query
      .order("created_at", { ascending: false })
      .range(page * limit, (page + 1) * limit - 1);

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
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json({ error: "Forbidden: Admin access required" }, { status: 403 });
    }

    const rawBody = await req.json();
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
