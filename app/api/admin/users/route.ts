import { NextRequest, NextResponse } from "next/server";
import redisConnection from "@/lib/redis";
import { z } from "zod";
import {
  overlayPendingCampaignMetrics,
  overlayPendingHighlightMetrics,
} from "@/lib/impressionBuffer";
import {
  getPendingAtwScoreDelta,
  getPendingAtwScoreDeltas,
} from "@/lib/atwBuffer";

import {
  handleExportUserStatement,
  handleGetUserDetails,
  handleGetStats,
  handleGetUsersList,
} from "@/lib/admin/adminUsersQueryHandlers";

import {
  handleGetAgentsList,
  handleGetFollowersList,
  handleGetAffiliatesList,
} from "@/lib/admin/adminAgentsQueryHandlers";

import {
  handleDeleteUser,
} from "@/lib/admin/adminUserSecurityActions";

import {
  handleSuspendUser,
  handleBlockUser,
  handleUnblockUser,
  handleAdAccountAction,
  handleDeactivateAccount,
} from "@/lib/admin/adminUserBanActions";

import {
  handleToggleMonetization,
  handleResetClicks,
  handleUpdateUserProfile,
  handleUpdateSpecialRoles,
  handleToggleAgent,
  handleBanAgent,
} from "@/lib/admin/adminUserRoleActions";

import {
  handleRemoveFollower,
  handleRemoveAllFollowers,
  handleDetachUplineAgent,
} from "@/lib/admin/adminUserNetworkActions";

export const dynamic = "force-dynamic";

// Zod validation schema for POST actions
const adminActionSchema = z.object({
  action: z.enum([
    "toggle_monetization",
    "suspend",
    "block_user",
    "unblock_user",
    "adjust_balance",
    "delete",
    "ad_account_action",
    "update_profile",
    "update_special_roles",
    "toggle_agent",
    "deactivate_account",
    "reset_clicks",
    "ban_agent",
    "remove_follower",
    "remove_all_followers",
    "detach_upline_agent",
  ]),
  userId: z.string().min(1, "userId is required"),
  payload: z.record(z.string(), z.any()).optional(),
});

const NO_STORE_HEADER_VALUE = "no-store, no-cache, must-revalidate, max-age=0";

function withNoStoreHeader(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", NO_STORE_HEADER_VALUE);
  return response;
}

import { hasAdminPermission, requireAdminAccess } from "@/lib/security/adminRbac";

export async function GET(req: NextRequest) {
  const searchParams = req.nextUrl.searchParams;
  const type = searchParams.get("type") || "list";
  const requiredPerm = type === "user_statement" ? "reconciliation:manage" : "admin:read";

  const gate = await requireAdminAccess(req, requiredPerm);
  if (gate.response) return gate.response;
  const canReadFinancialStatement = hasAdminPermission(gate.access.role, "reconciliation:manage");

  try {

    if (type === "user_details") {
      const res = await handleGetUserDetails(searchParams);
      if (res.status !== 200) return withNoStoreHeader(res);
      const fallbackRes = res.clone();
      try {
        const data = await res.json();
        const rawActiveAds = Array.isArray(data?.campaigns?.activeAds) ? data.campaigns.activeAds : [];
        const rawPendingAds = Array.isArray(data?.campaigns?.ads) ? data.campaigns.ads : [];
        const rawActiveNews = Array.isArray(data?.campaigns?.activeNews) ? data.campaigns.activeNews : [];
        const rawPendingNews = Array.isArray(data?.campaigns?.news) ? data.campaigns.news : [];
        const userEmail = String(data?.user?.email || "").toLowerCase().trim();

        const [overlaidActiveAds, overlaidPendingAds, overlaidActiveNews, overlaidPendingNews, pendingAtwDelta] =
          await Promise.all([
            overlayPendingCampaignMetrics(rawActiveAds),
            overlayPendingCampaignMetrics(rawPendingAds),
            overlayPendingHighlightMetrics(rawActiveNews),
            overlayPendingHighlightMetrics(rawPendingNews),
            userEmail ? getPendingAtwScoreDelta(userEmail).catch(() => 0) : Promise.resolve(0),
          ]);

        const allAds = [...overlaidActiveAds, ...overlaidPendingAds];
        const totalViewsOnAds = allAds.reduce(
          (sum, ad) => sum + Math.max(0, Number(ad?.seen ?? ad?.impression_count ?? 0) || 0),
          0
        );
        const totalCtaClicksOnAds = allAds.reduce(
          (sum, ad) => sum + Math.max(0, Number(ad?.total_clicks ?? 0) || 0),
          0
        );
        const totalFraudInterceptedOnAds = allAds.reduce(
          (sum, ad) => sum + Math.max(0, Number(ad?.fraud_intercepted_count ?? 0) || 0),
          0
        );

        const nextUser = data?.user
          ? {
              ...data.user,
              attention_worth_score:
                Math.round(((Number(data.user.attention_worth_score || 0) || 0) + pendingAtwDelta) * 10000) / 10000,
              totalViewsOnAds,
              totalCtaClicksOnAds,
              totalFraudInterceptedOnAds,
              totalClicksOnAds: totalViewsOnAds,
            }
          : data?.user;

        return NextResponse.json(
          {
            ...data,
            user: nextUser,
            ...(canReadFinancialStatement
              ? {}
              : { statement: [], statementRestricted: true }),
            campaigns: {
              ...(data?.campaigns || {}),
              ads: overlaidPendingAds,
              activeAds: overlaidActiveAds,
              news: overlaidPendingNews,
              activeNews: overlaidActiveNews,
            },
          },
          { headers: { "Cache-Control": NO_STORE_HEADER_VALUE } }
        );
      } catch {
        return withNoStoreHeader(fallbackRes as NextResponse);
      }
    } else if (type === "user_statement") {
      return withNoStoreHeader(
        await handleExportUserStatement(searchParams, {
          adminEmail: gate.admin.email,
          req,
        })
      );
    } else if (type === "agents_list") {
      return withNoStoreHeader(await handleGetAgentsList(searchParams));
    } else if (type === "followers_list") {
      return withNoStoreHeader(await handleGetFollowersList(searchParams));
    } else if (type === "affiliates_list") {
      return withNoStoreHeader(await handleGetAffiliatesList(searchParams));
    } else if (type === "stats") {
      return withNoStoreHeader(await handleGetStats());
    } else {
      const res = await handleGetUsersList(searchParams);
      if (res.status !== 200) return withNoStoreHeader(res);
      const fallbackRes = res.clone();
      try {
        const data = await res.json();
        const usersList = Array.isArray(data?.users) ? data.users : [];
        const emails = usersList
          .map((u: any) => String(u?.email || "").toLowerCase().trim())
          .filter(Boolean);
        const atwDeltas =
          emails.length > 0 ? await getPendingAtwScoreDeltas(emails).catch(() => ({} as Record<string, number>)) : {};

        const enrichedUsers = usersList.map((u: any) => {
          const em = String(u?.email || "").toLowerCase().trim();
          const delta = em ? Number(atwDeltas[em] || 0) : 0;
          const nextScore =
            delta > 0 && typeof u?.attention_worth_score === "number"
              ? Math.round((u.attention_worth_score + delta) * 10000) / 10000
              : u?.attention_worth_score;
          return {
            ...u,
            ...(nextScore !== undefined ? { attention_worth_score: nextScore } : {}),
            totalViewsOnAds: Number(u?.totalViewsOnAds ?? u?.totalClicksOnAds ?? 0) || 0,
          };
        });

        return NextResponse.json(
          { ...data, users: enrichedUsers },
          { headers: { "Cache-Control": NO_STORE_HEADER_VALUE } }
        );
      } catch {
        return withNoStoreHeader(fallbackRes as NextResponse);
      }
    }
  } catch (err: any) {
    console.error("❌ Unexpected error in GET /api/admin/users:", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500, headers: { "Cache-Control": NO_STORE_HEADER_VALUE } }
    );
  }
}

export async function POST(req: NextRequest) {
  const gate = await requireAdminAccess(req, "users:manage");
  if (gate.response) return gate.response;
  const admin = gate.admin;

  try {
    const rawBody = await req.json();
    const parseResult = adminActionSchema.safeParse(rawBody);

    if (!parseResult.success) {
      return NextResponse.json({ error: "Invalid input payload", details: parseResult.error.format() }, { status: 400 });
    }

    const { action, userId, payload } = parseResult.data;
    const adminEmail = admin.email.toLowerCase();

    let response: NextResponse;
    switch (action) {
      case "toggle_monetization":
        response = await handleToggleMonetization(adminEmail, userId, payload);
        break;
      case "suspend":
        response = await handleSuspendUser(adminEmail, userId, payload, req);
        break;
      case "block_user":
        response = await handleBlockUser(adminEmail, userId, payload, req);
        break;
      case "unblock_user":
        response = await handleUnblockUser(adminEmail, userId, payload, req);
        break;
      case "adjust_balance":
        response = NextResponse.json(
          { error: "Manual wallet balance adjustments are disabled for security." },
          { status: 403 }
        );
        break;
      case "delete":
        response = await handleDeleteUser(adminEmail, userId, req);
        break;
      case "ad_account_action":
        response = await handleAdAccountAction(adminEmail, userId, payload, req);
        break;
      case "update_profile":
        response = await handleUpdateUserProfile(adminEmail, userId, payload);
        break;
      case "update_special_roles":
        response = await handleUpdateSpecialRoles(adminEmail, userId, payload);
        break;
      case "toggle_agent":
        response = await handleToggleAgent(adminEmail, userId, payload);
        break;
      case "ban_agent":
        response = await handleBanAgent(adminEmail, userId, payload);
        break;
      case "remove_follower":
        response = await handleRemoveFollower(adminEmail, userId, payload);
        break;
      case "remove_all_followers":
        response = await handleRemoveAllFollowers(adminEmail, userId, payload);
        break;
      case "detach_upline_agent":
        response = await handleDetachUplineAgent(adminEmail, userId, payload);
        break;
      case "deactivate_account":
        response = await handleDeactivateAccount(adminEmail, userId, payload, req);
        break;
      case "reset_clicks":
        response = await handleResetClicks(adminEmail, userId, payload);
        break;
      default:
        return NextResponse.json({ error: "Invalid action" }, { status: 400 });
    }

    if (response.status >= 200 && response.status < 300) {
      try {
        await Promise.allSettled([
          redisConnection.del("admin:overview:stats"),
          redisConnection.del("admin:overview:stats:v2"),
          redisConnection.incr("admin:lists:version"),
        ]);
      } catch {}
    }

    return response;
  } catch (err) {
    console.error("❌ Unexpected error in POST /api/admin/users:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
