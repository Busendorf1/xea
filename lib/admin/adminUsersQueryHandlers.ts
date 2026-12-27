import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "../utils/dbAdmin";
import redisConnection, { isRedisReady } from "../redis";
import { getSpecialRoleProfile } from "../adminHelper";
import { getPhoneBlindHashCandidates } from "../security/piiCrypto";
import { checkRateLimit } from "../edgeRateLimit";
import { recordAdminAuditTrail } from "../security/adminGuard";
import {
  getAdminListsVersion,
  parseSafeInt,
  sanitizeAdminUserRow,
} from "./adminAgentsQueryHandlers";
import { convertNgnToUsd, getAdCategoryLabel, getCurrencyConfig } from "../utils/currency";
import { maskAdminStatementRow } from "../payment/historyHelpers";

export { handleGetAgentsList, handleGetFollowersList, handleGetAffiliatesList } from "./adminAgentsQueryHandlers";

function escapeAdminCsvCell(val: unknown): string {
  let str = val === null || val === undefined ? "" : String(val);
  if (/^[=+\-@\t\r]/.test(str) || /^[\s\u0000-\u001f]*[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function maskStatementRowMetadata(tx: any) {
  return maskAdminStatementRow(tx);
}

export async function handleGetUserDetails(searchParams: URLSearchParams) {
  const userId = searchParams.get("userId")?.trim();
  const userEmail = searchParams.get("email")?.trim();
  if (!userId && !userEmail) {
    return NextResponse.json({ error: "userId or email is required" }, { status: 400 });
  }

  const fresh = searchParams.get("fresh") === "true" || searchParams.get("fresh") === "1";
  const cacheKey = `admin:user_detail:v1:${userId ? `id:${userId}` : `em:${(userEmail || "").toLowerCase().trim()}`}`;
  if (!fresh && isRedisReady()) {
    try {
      const cachedRaw = await redisConnection.get(cacheKey);
      if (cachedRaw) {
        return NextResponse.json({ ...JSON.parse(cachedRaw), cached: true });
      }
    } catch {}
  }

  const dbClient = fresh ? supabaseAdmin : supabaseReadOnly || supabaseAdmin;
  const ADMIN_USER_DETAIL_COLS =
    'id, email, username, "firstName", "lastName", business_name, "profileImage", country, state, location, phone, gender, monetized, monetization_clicks, monetization_type, monetized_until, monetized_at, has_cancelled_monetization, balance, withdrawal, atw_tier, atw_score, referral_code, is_agent, agent_banned_until, agent_ban_reason, agent_registered_at, is_career, is_affiliate, affiliate_role, suspended_until, suspension_reason, created_at, last_active_at';
  let userQuery = dbClient.from("users").select(ADMIN_USER_DETAIL_COLS);
  if (userId) {
    userQuery = userQuery.eq("id", userId);
  } else {
    userQuery = userQuery.eq("email", (userEmail || "").toLowerCase().trim());
  }
  const { data: userRows, error: userErr } = await userQuery.limit(1);
  if (userErr || !userRows || userRows.length === 0) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const user = sanitizeAdminUserRow(userRows[0]);
  const emailLower = (user.email || "").toLowerCase().trim();

  const { getAgentNetworkData, checkIsUserAgent } = await import("../agentSystem");

  const USER_AD_PENDING_COLS =
    "id, user_email, ad_type, product_name, ad_content, status, is_paused, is_bidded, bid_price, total_cost, boosted_amount, impressions, admin_statement, created_at";
  const USER_AD_ACTIVE_COLS =
    "id, user_email, ad_type, product_name, ad_content, is_paused, is_bidded, bid_price, total_cost, boosted_amount, impressions, impression_count, mutual_adds_count, admin_statement, created_at, completed_at";
  const USER_HL_PENDING_COLS =
    "id, user_email, title, content, interest, status, is_paused, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, admin_statement, created_at";
  const USER_HL_ACTIVE_COLS =
    "id, user_email, title, content, interest, is_paused, is_bidded, bid_price, total_cost, boosted_amount, campaign_days, impression_count, total_clicks, admin_statement, created_at";

  const [statementRes, networkTree, agentStatus, adsRes, activeAdsRes, newsRes, activeNewsRes, referralsRes] = await Promise.all([
    dbClient
      .from("payments")
      .select("id, user_email, reference, amount, type, status, description, metadata, created_at")
      .eq("user_email", emailLower)
      .order("created_at", { ascending: false })
      .limit(200),
    getAgentNetworkData(emailLower),
    checkIsUserAgent(emailLower),
    dbClient.from("adds").select(USER_AD_PENDING_COLS).eq("user_email", emailLower).order("created_at", { ascending: false }).limit(30),
    dbClient.from("addsactive").select(USER_AD_ACTIVE_COLS).eq("user_email", emailLower).order("created_at", { ascending: false }).limit(30),
    dbClient.from("news").select(USER_HL_PENDING_COLS).eq("user_email", emailLower).order("created_at", { ascending: false }).limit(30),
    dbClient.from("newsactive").select(USER_HL_ACTIVE_COLS).eq("user_email", emailLower).order("created_at", { ascending: false }).limit(30),
    dbClient
      .from("referrals")
      .select("id, referrer_email, referee_email, status, total_commission_earned, created_at")
      .eq("referrer_email", emailLower)
      .order("created_at", { ascending: false })
      .limit(50),
  ]);

  const special = getSpecialRoleProfile(emailLower, user);
  const adsList = adsRes.data || [];
  const activeAdsList = activeAdsRes.data || [];
  const newsList = newsRes.data || [];
  const activeNewsList = activeNewsRes.data || [];
  const totalClicksOnAds = activeAdsList.reduce(
    (sum: number, ad: any) => sum + (Number(ad.impression_count) || 0) + (Number(ad.mutual_adds_count) || 0),
    0
  );

  const detailPayload = {
    user: {
      ...user,
      is_agent: agentStatus.isAgent,
      is_agent_banned: agentStatus.isBanned,
      agent_banned_until: agentStatus.bannedUntil,
      agent_ban_reason: agentStatus.banReason,
      agent_registered_at: agentStatus.registeredAt,
      is_career: special.isCareer,
      is_affiliate: special.isAffiliate,
      affiliate_role: special.affiliateRole,
      reviewAdsCount: adsList.length,
      activeAdsCount: activeAdsList.length,
      reviewHighlightsCount: newsList.length,
      activeHighlightsCount: activeNewsList.length,
      totalClicksOnAds,
    },
    statement: (statementRes.data || []).map(maskStatementRowMetadata),
    network: networkTree,
    referrals: referralsRes.data || [],
    campaigns: {
      ads: adsList,
      activeAds: activeAdsList,
      news: newsList,
      activeNews: activeNewsList,
    },
  };
  if (isRedisReady()) {
    redisConnection
      .set(cacheKey, JSON.stringify(detailPayload), "EX", 30)
      .catch(() => {});
  }
  return NextResponse.json(detailPayload);
}

export async function handleExportUserStatement(
  searchParams: URLSearchParams,
  context?: { adminEmail?: string; req?: NextRequest }
) {
  const userId = searchParams.get("userId")?.trim();
  const userEmail = searchParams.get("email")?.trim();
  const exportCsv = searchParams.get("exportCsv") === "true";

  if (!userId && !userEmail) {
    return NextResponse.json({ error: "userId or email is required" }, { status: 400 });
  }

  if (exportCsv && context?.req) {
    const rl = await checkRateLimit(context.req, {
      limit: 10,
      windowSeconds: 60,
      identifierPrefix: "admin_user_stmt_csv",
      identifier: context.adminEmail ? context.adminEmail.toLowerCase().trim() : undefined,
    });
    if (!rl.allowed) {
      return (
        (rl.response as NextResponse) ||
        NextResponse.json({ error: "Rate limit exceeded for statement CSV exports." }, { status: 429 })
      );
    }
  }

  const dbClient = supabaseReadOnly || supabaseAdmin;
  let userQuery = dbClient
    .from("users")
    .select('id, email, username, "firstName", "lastName", business_name, country');
  if (userId) {
    userQuery = userQuery.eq("id", userId);
  } else {
    userQuery = userQuery.eq("email", (userEmail || "").toLowerCase().trim());
  }

  const { data: userRows, error: userErr } = await userQuery.limit(1);
  if (userErr || !userRows || userRows.length === 0) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  const user = sanitizeAdminUserRow(userRows[0]);
  const emailLower = String(user.email || "").toLowerCase().trim();

  const { data: rows, error: stmtErr } = await dbClient
    .from("payments")
    .select("id, user_email, reference, amount, currency, type, status, description, metadata, created_at")
    .eq("user_email", emailLower)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(2000);

  if (stmtErr) {
    return NextResponse.json({ error: "Failed to load user statement" }, { status: 500 });
  }

  const statementRows = rows || [];
  if (!exportCsv) {
    let auditStatus: "ok" | "failed" | "skipped" = "skipped";
    if (context?.adminEmail) {
      const auditRes = await recordAdminAuditTrail({
        adminEmail: context.adminEmail,
        action: "export_user_statement_json",
        targetId: String(user.id || "unknown"),
        targetType: "user_statement",
        reason: "Exported user statement JSON",
        newState: {
          rowCount: statementRows.length,
          targetUserId: String(user.id || "unknown"),
        },
        req: context.req,
      });
      if (auditRes && auditRes.ok === false) {
        auditStatus = "failed";
        console.error("❌ Failed to record audit log for user statement JSON export:", auditRes.error);
      } else {
        auditStatus = "ok";
      }
    }
    return NextResponse.json(
      {
        user,
        statement: statementRows.map(maskStatementRowMetadata),
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
          Pragma: "no-cache",
          "X-Content-Type-Options": "nosniff",
          "X-Audit-Log-Status": auditStatus,
        },
      }
    );
  }

  const currencyCfg = getCurrencyConfig(user.country);
  const headers = [
    "Date & Time",
    "Transaction ID / Reference",
    "Type",
    "Description",
    `Amount (${currencyCfg.code})`,
    "Status",
  ];

  const creditTypes = new Set([
    "earning",
    "earn",
    "ad_earning",
    "poll_earning",
    "transfer_received",
    "refund",
    "campaign_refund",
    "wallet_credit",
    "funding",
    "deposit",
  ]);

  const csvLines = statementRows.map((rawTx: any) => {
    const tx = maskStatementRowMetadata(rawTx);
    const meta = tx.metadata && typeof tx.metadata === "object" ? tx.metadata : {};
    const t = String(tx.type || "").toLowerCase().trim();
    const isEarning = t === "earning" || t === "earn" || t === "ad_earning" || t === "poll_earning";
    const isCredit = creditTypes.has(t);
    const rawAmt = Number(tx.amount || 0);
    const localizedAbs = currencyCfg.code === "USD" ? convertNgnToUsd(rawAmt) : rawAmt;
    const formattedSigned = `${isCredit ? "+" : "-"}${currencyCfg.symbol}${localizedAbs.toFixed(2)}`;

    const brand =
      typeof meta.brand_name === "string" && !/^enc:v[12]:/.test(meta.brand_name)
        ? meta.brand_name.trim()
        : "";
    const adId = typeof meta.ad_id === "string" ? meta.ad_id.trim() : "";
    const catLabel =
      (typeof meta.ad_category_label === "string" && meta.ad_category_label.trim()) ||
      (typeof meta.ad_category === "string" && meta.ad_category.trim()
        ? getAdCategoryLabel(meta.ad_category)
        : "");
    const sourceLabel =
      typeof meta.earning_source_label === "string"
        ? meta.earning_source_label.trim()
        : meta.is_bidded && meta.is_poll
        ? "Bidded Ad • From Poll"
        : meta.is_bidded
        ? "Bidded Ad"
        : meta.is_poll
        ? "From Poll"
        : "";

    const fullDesc = isEarning
      ? [
          tx.description || (brand ? `Earned from ${brand}` : "Earnings"),
          brand ? `Brand: ${brand}` : "",
          catLabel ? `Category: ${catLabel}` : "",
          adId ? `Ad ID: ${adId}` : "",
          sourceLabel ? `Source: ${sourceLabel}` : "",
        ]
          .filter(Boolean)
          .join(" | ")
      : tx.description || tx.reference || "";

    const typeCell = isEarning && sourceLabel ? `${tx.type} (${sourceLabel})` : tx.type || "transaction";

    return [
      escapeAdminCsvCell(tx.created_at ? new Date(tx.created_at).toISOString() : ""),
      escapeAdminCsvCell(tx.reference || tx.id || ""),
      escapeAdminCsvCell(typeCell),
      escapeAdminCsvCell(fullDesc),
      escapeAdminCsvCell(formattedSigned),
      escapeAdminCsvCell(tx.status || "success"),
    ].join(",");
  });

  const safeHandle = String(user.username || user.id || "user")
    .replace(/^@+/, "")
    .replace(/[^a-zA-Z0-9_-]/g, "_");
  const filename = `Paayh_Statement_${safeHandle}_${new Date().toISOString().slice(0, 10)}.csv`;

  let auditStatus: "ok" | "failed" | "skipped" = "skipped";
  if (context?.adminEmail) {
    const auditRes = await recordAdminAuditTrail({
      adminEmail: context.adminEmail,
      action: "export_user_statement_csv",
      targetId: String(user.id || "unknown"),
      targetType: "user_statement",
      reason: "Exported user statement CSV",
      newState: {
        rowCount: statementRows.length,
        currency: currencyCfg.code,
        targetUserId: String(user.id || "unknown"),
      },
      req: context.req,
    });
    if (auditRes && auditRes.ok === false) {
      auditStatus = "failed";
      console.error("❌ Failed to record audit log for user statement CSV export:", auditRes.error);
    } else {
      auditStatus = "ok";
    }
  }

  return new NextResponse([headers.join(","), ...csvLines].join("\n"), {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Audit-Log-Status": auditStatus,
    },
  });
}

export async function handleGetStats() {
  const cacheKey = "admin:overview:stats";

  try {
    const cachedStatsStr = await redisConnection.get(cacheKey);
    if (cachedStatsStr) {
      return NextResponse.json(JSON.parse(cachedStatsStr));
    }
  } catch (redisErr) {
    console.warn("⚠️ Redis read warning in admin stats:", redisErr);
  }

  const dbClient = supabaseReadOnly || supabaseAdmin;
  const { data: statsJson, error: rpcError } = await dbClient.rpc("get_admin_overview_stats");

  if (!rpcError && statsJson) {
    await Promise.allSettled([
      redisConnection.set(cacheKey, JSON.stringify(statsJson), "EX", 60),
      redisConnection.set("admin:overview:stats:v2", JSON.stringify(statsJson), "EX", 60),
    ]).catch(() => {});
    return NextResponse.json(statsJson);
  }

  console.warn("⚠️ get_admin_overview_stats RPC fallback triggered in users route:", rpcError?.message);
  const { count: totalUsersCnt } = await dbClient.from("users").select("id", { count: "estimated", head: true });
  const fallbackStats = {
    totalUsers: totalUsersCnt || 0,
    totalBalance: 0,
    totalWithdrawal: 0,
    totalMutuals: 0,
    monetizedUsers: 0,
    suspendedUsers: 0,
  };

  await redisConnection.set(cacheKey, JSON.stringify(fallbackStats), "EX", 60).catch(() => {});
  return NextResponse.json(fallbackStats);
}

export async function handleGetUsersList(searchParams: URLSearchParams) {
  const page = Math.max(0, parseSafeInt(searchParams.get("page"), 0));
  const limit = Math.min(Math.max(parseSafeInt(searchParams.get("limit"), 10), 1), 100);
  const search = searchParams.get("search")?.trim() || "";
  const filter = searchParams.get("filter")?.trim() || "";
  const fresh = searchParams.get("fresh") === "true";

  const ver = await getAdminListsVersion();
  const cacheKey = `admin:users:list:v${ver}:${page}:${limit}:${filter}:${search.toLowerCase()}`;

  if (!fresh && isRedisReady()) {
    try {
      const cached = await redisConnection.get(cacheKey);
      if (cached) {
        return NextResponse.json({ ...JSON.parse(cached), cached: true }, {
          headers: {
            "Cache-Control": "private, max-age=15, stale-while-revalidate=30",
            "X-Cache": "HIT",
          },
        });
      }
    } catch (err) {
      console.warn("⚠️ Redis read error in /api/admin/users:", err);
    }
  }

  const dbClient = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
  const selectedColumns =
    'id, username, email, "firstName", "lastName", "profileImage", business_name, phone, state, country, location, bio, industry, interest, lifestyle, behavior, personality, gender, balance, withdrawal, monetized, monetization_type, monetized_until, monetized_at, monetization_clicks, referral_code, referred_by, suspended_until, ad_account_status, ad_ban_until, ad_ban_reason, mutual_count, created_at, last_active_at, atw_tier, employment, is_career, is_affiliate, affiliate_role, affiliate_earned_total, is_agent, agent_registered_at, agent_banned_until, agent_ban_reason';
  const fallbackSelectedColumns =
    'id, username, email, "firstName", "lastName", "profileImage", business_name, phone, state, country, location, bio, industry, interest, lifestyle, behavior, personality, gender, balance, withdrawal, monetized, monetization_type, monetized_until, monetized_at, monetization_clicks, referral_code, referred_by, suspended_until, ad_account_status, ad_ban_until, ad_ban_reason, mutual_count, created_at, last_active_at, atw_tier, employment, is_career, is_affiliate, affiliate_role, affiliate_earned_total, is_agent, agent_registered_at';
  const cleanSearch = search.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();

  // Use planned count on unfiltered 500M-scale listings to prevent full-table seq scans
  const countMode = !cleanSearch && !filter ? "planned" : "estimated";
  const buildUsersQuery = (cols: string, mode: "planned" | "estimated" = countMode) => {
    let q = dbClient.from("users").select(cols, { count: mode });

    if (filter === "affiliates") {
      q = q.eq("is_affiliate", true);
    } else if (filter === "career") {
      q = q.eq("is_career", true);
    } else if (filter === "monetized") {
      q = q.or("monetized.eq.yes,monetized.eq.true");
    }

    if (cleanSearch) {
      // Only search indexed plaintext columns via exact B-tree equality (never scan AES-256-GCM ciphertexts)
      const lower = cleanSearch.toLowerCase();
      const upper = cleanSearch.toUpperCase();
      const cleanHandle = lower.replace(/^@+/, "");
      const searchClauses = [
        `email.eq.${lower}`,
        `username.eq.${cleanHandle}`,
        `username.eq.@${cleanHandle}`,
        `business_name.eq.${cleanSearch}`,
        `referral_code.eq.${upper}`,
      ];

      const phoneCandidate = search.replace(/[\s\-()]/g, "");
      if (/^\+?\d{7,16}$/.test(phoneCandidate)) {
        const hashes = getPhoneBlindHashCandidates(phoneCandidate);
        for (const h of hashes) {
          searchClauses.push(`phone_hash.eq.${h}`);
        }
      }

      q = q.or(searchClauses.join(","));
    }

    return q.order("created_at", { ascending: false }).range(page * limit, (page + 1) * limit - 1);
  };

  let { data: users, count, error } = await buildUsersQuery(selectedColumns);

  // Resilient fallback if optional columns (e.g. agent_banned_*, affiliate_earned_total, withdrawal) have not been migrated yet
  if (error && (error.code === "42703" || /does not exist|agent_ban/i.test(String(error.message || "")))) {
    console.warn("⚠️ Retrying admin users query without optional agent_banned_* columns:", error.message);
    ({ data: users, count, error } = await buildUsersQuery(fallbackSelectedColumns));
  }

  if (error && (error.code === "42703" || /does not exist/i.test(String(error.message || "")))) {
    console.warn("⚠️ Retrying admin users query with lean fallback columns:", error.message);
    ({ data: users, count, error } = await buildUsersQuery(fallbackSelectedColumns, "estimated"));
  }

  if (error && countMode === "planned") {
    console.warn("⚠️ Retrying admin users query with estimated count fallback:", error.message);
    ({ data: users, count, error } = await buildUsersQuery(fallbackSelectedColumns, "estimated"));
  }

  if (error) {
    console.error("❌ Admin API get users error:", error);
    return NextResponse.json({ error: "Failed to load users" }, { status: 500 });
  }

  const resolvedUsers = (users || []).map((u: any) => sanitizeAdminUserRow(u));

  let enrichedUsers = resolvedUsers;
  if (resolvedUsers.length > 0) {
    const emails = resolvedUsers.map((u: any) => (u.email || "").toLowerCase().trim()).filter(Boolean);

    type CampaignSummaryRow = {
      reviewAdsCount: number;
      activeAdsCount: number;
      reviewHighlightsCount: number;
      activeHighlightsCount: number;
      totalClicksOnAds: number;
    };
    const summaryMap = new Map<string, CampaignSummaryRow>();

    const { data: rpcRows, error: rpcErr } = await dbClient.rpc("get_users_campaign_summary", {
      p_emails: emails,
    });

    if (!rpcErr && Array.isArray(rpcRows)) {
      for (const row of rpcRows) {
        const em = String(row.user_email || "").toLowerCase().trim();
        if (!em) continue;
        summaryMap.set(em, {
          reviewAdsCount: Number(row.review_ads_count || 0),
          activeAdsCount: Number(row.active_ads_count || 0),
          reviewHighlightsCount: Number(row.review_highlights_count || 0),
          activeHighlightsCount: Number(row.active_highlights_count || 0),
          totalClicksOnAds: Number(row.total_clicks || 0),
        });
      }
    } else {
      const fetchTableRowsForEmails = async (table: string, cols: string) => {
        const out: any[] = [];
        const batchEmailsSize = 20;
        const pageSize = 500;
        for (let i = 0; i < emails.length; i += batchEmailsSize) {
          const emailChunk = emails.slice(i, i + batchEmailsSize);
          for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
            const baseQ: any = dbClient.from(table).select(cols).in("user_email", emailChunk);
            const q: any = typeof baseQ?.order === "function" ? baseQ.order("id", { ascending: true }) : baseQ;
            const hasRange = typeof q?.range === "function";
            const res = hasRange
              ? await q.range(pageIdx * pageSize, (pageIdx + 1) * pageSize - 1)
              : await q.limit(pageSize);
            if (res?.error) break;
            const rows = Array.isArray(res?.data) ? res.data : [];
            out.push(...rows);
            if (!hasRange || rows.length < pageSize) break;
          }
        }
        return out;
      };

      const [adsRows, activeAdsRows, newsRows, activeNewsRows] = await Promise.all([
        // Pending `adds` table has no impression_count / mutual_adds_count columns
        fetchTableRowsForEmails("adds", "user_email"),
        fetchTableRowsForEmails("addsactive", "user_email, impression_count, mutual_adds_count"),
        fetchTableRowsForEmails("news", "user_email"),
        fetchTableRowsForEmails("newsactive", "user_email"),
      ]);

      for (const em of emails) {
        summaryMap.set(em, {
          reviewAdsCount: 0,
          activeAdsCount: 0,
          reviewHighlightsCount: 0,
          activeHighlightsCount: 0,
          totalClicksOnAds: 0,
        });
      }
      for (const ad of adsRows) {
        const em = String(ad.user_email || "").toLowerCase().trim();
        const entry = summaryMap.get(em);
        if (entry) {
          entry.reviewAdsCount += 1;
        }
      }
      for (const ad of activeAdsRows) {
        const em = String(ad.user_email || "").toLowerCase().trim();
        const entry = summaryMap.get(em);
        if (entry) {
          entry.activeAdsCount += 1;
          entry.totalClicksOnAds += (parseInt(ad.impression_count || 0, 10) || 0) + (parseInt(ad.mutual_adds_count || 0, 10) || 0);
        }
      }
      for (const h of newsRows) {
        const em = String(h.user_email || "").toLowerCase().trim();
        const entry = summaryMap.get(em);
        if (entry) entry.reviewHighlightsCount += 1;
      }
      for (const h of activeNewsRows) {
        const em = String(h.user_email || "").toLowerCase().trim();
        const entry = summaryMap.get(em);
        if (entry) entry.activeHighlightsCount += 1;
      }
    }

    const redisBanMap = new Map<string, { bannedUntil?: string | null; reason?: string | null }>();
    if (isRedisReady() && emails.length > 0) {
      try {
        const banKeys = emails.map((em) => `agent:ban:${em}`);
        const banVals = await redisConnection.mget(...banKeys);
        banVals.forEach((raw, idx) => {
          if (!raw) return;
          try {
            const parsed = JSON.parse(raw);
            if (parsed?.banned && parsed.bannedUntil && new Date(parsed.bannedUntil).getTime() > Date.now()) {
              redisBanMap.set(emails[idx], { bannedUntil: parsed.bannedUntil, reason: parsed.reason || null });
            }
          } catch {}
        });
      } catch {}
    }

    enrichedUsers = resolvedUsers.map((user: any) => {
      const emailLower = (user.email || "").toLowerCase().trim();
      const summary = summaryMap.get(emailLower);
      const special = getSpecialRoleProfile(emailLower, user);
      const redisBan = redisBanMap.get(emailLower);
      const dbBanned = Boolean(user.agent_banned_until && new Date(user.agent_banned_until).getTime() > Date.now());
      const isAgentBanned = Boolean(redisBan || dbBanned);
      const isAgent = isAgentBanned ? false : Boolean(user.is_agent);

      return {
        ...user,
        is_career: special.isCareer,
        is_affiliate: special.isAffiliate,
        affiliate_role: special.affiliateRole,
        is_agent: isAgent,
        is_agent_banned: isAgentBanned,
        agent_banned_until: redisBan?.bannedUntil || user.agent_banned_until || null,
        agent_ban_reason: redisBan?.reason || user.agent_ban_reason || null,
        totalClicksOnAds: summary?.totalClicksOnAds || 0,
        reviewAdsCount: summary?.reviewAdsCount || 0,
        activeAdsCount: summary?.activeAdsCount || 0,
        reviewHighlightsCount: summary?.reviewHighlightsCount || 0,
        activeHighlightsCount: summary?.activeHighlightsCount || 0,
      };
    });
  }

  const responsePayload = { users: enrichedUsers, count: count || 0, page, limit };

  try {
    await redisConnection.set(cacheKey, JSON.stringify(responsePayload), "EX", 30);
  } catch (err) {
    console.warn("⚠️ Redis write error in /api/admin/users:", err);
  }

  return NextResponse.json(responsePayload);
}
