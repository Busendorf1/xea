import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import {
  handleResolveForfeiture,
  handleResolveReconciliationIssue,
  handleToggleEmergencyPause,
  parseSafeInt,
  readTransfersPausedState,
} from "@/lib/admin/adminReconciliationActions";

export const dynamic = "force-dynamic";

import { requireAdminAccess } from "@/lib/security/adminRbac";

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

    const dbRead = supabaseReadOnly || supabaseAdmin;
    const { data: logs, error: logsError } = await dbRead
      .from("system_reconciliation_logs")
      .select("id, status, total_credits_kobo, total_debits_kobo, variance_kobo, notes, created_at")
      .order("created_at", { ascending: false })
      .limit(50);

    if (logsError) {
      console.warn("⚠️ Error fetching system_reconciliation_logs:", logsError.message);
    }

    const transfersPaused = await readTransfersPausedState();
    const fresh = req.nextUrl.searchParams.get("fresh") === "true";
    const cacheKey = "admin:reconciliation:metrics_cache";

    let metrics = null;
    if (!fresh) {
      try {
        const cached = await redisConnection.get(cacheKey);
        if (cached) metrics = JSON.parse(cached);
      } catch {}
    }

    if (!metrics) {
      const { data: rpcMetrics, error: rpcErr } = await dbRead.rpc("get_admin_reconciliation_metrics");
      if (!rpcErr && rpcMetrics) {
        metrics = rpcMetrics;
      } else {
        console.warn("⚠️ get_admin_reconciliation_metrics RPC unavailable:", rpcErr?.message);
        metrics = {
          total_sent_naira: 0,
          total_received_naira: 0,
          variance_naira: 0,
          status: "DEGRADED",
          metricsDegraded: true,
        };
      }

      try {
        await redisConnection.set(cacheKey, JSON.stringify(metrics), "EX", 60);
      } catch {}
    }

    const forfeitPage = Math.max(1, parseSafeInt(req.nextUrl.searchParams.get("forfeitPage"), 1));
    const forfeitLimit = Math.min(Math.max(1, parseSafeInt(req.nextUrl.searchParams.get("forfeitLimit"), 20)), 100);
    const forfeitStatus = (req.nextUrl.searchParams.get("forfeitStatus") || "ALL").toUpperCase();
    const forfeitSearch = req.nextUrl.searchParams.get("forfeitSearch")?.trim().toLowerCase() || "";

    const summaryCacheKey = "admin:reconciliation:treasury_and_summary";
    let treasurySummary: {
      platformTreasury: { balance: number; total_forfeited_absorbed: number };
      pendingForfeituresCount: number;
      pendingForfeituresTotal: number;
    } | null = null;

    if (!fresh) {
      try {
        const cachedSummary = await redisConnection.get(summaryCacheKey);
        if (cachedSummary) {
          treasurySummary = JSON.parse(cachedSummary);
        }
      } catch {}
    }

    if (!treasurySummary) {
      let platformTreasury = { balance: 0, total_forfeited_absorbed: 0 };
      let pendingForfeituresCount = 0;
      let pendingForfeituresTotal = 0;

      try {
        const [{ data: tData }, { data: rpcSummary, error: rpcSumErr }] = await Promise.all([
          dbRead
            .from("platform_treasury")
            .select("balance, total_forfeited_absorbed")
            .eq("id", "primary")
            .maybeSingle(),
          dbRead.rpc("get_forfeited_balances_summary"),
        ]);

        if (tData) {
          platformTreasury = {
            balance: Number(tData.balance) || 0,
            total_forfeited_absorbed: Number(tData.total_forfeited_absorbed) || 0,
          };
        }

        if (!rpcSumErr && rpcSummary) {
          pendingForfeituresCount = Number(rpcSummary.pending_count) || 0;
          pendingForfeituresTotal = Number(rpcSummary.pending_total) || 0;
        } else {
          console.warn("⚠️ get_forfeited_balances_summary RPC unavailable:", rpcSumErr?.message);
          const { count } = await dbRead
            .from("forfeited_balances")
            .select("id", { count: "estimated", head: true })
            .eq("status", "PENDING");

          pendingForfeituresCount = count || 0;
          pendingForfeituresTotal = 0;
        }

        treasurySummary = {
          platformTreasury,
          pendingForfeituresCount,
          pendingForfeituresTotal,
        };

        try {
          await redisConnection.set(summaryCacheKey, JSON.stringify(treasurySummary), "EX", 60);
        } catch {}
      } catch (fErr) {
        console.warn("⚠️ Forfeited balances summary warning:", fErr);
        treasurySummary = {
          platformTreasury: { balance: 0, total_forfeited_absorbed: 0 },
          pendingForfeituresCount: 0,
          pendingForfeituresTotal: 0,
        };
      }
    }

    let forfeitedBalances: any[] = [];
    let forfeituresTotalCount = 0;
    let forfeituresTotalPages = 1;

    const pageCacheKey =
      !fresh && !forfeitSearch && forfeitPage === 1
        ? `admin:reconciliation:forfeited_page_${forfeitStatus}_${forfeitLimit}`
        : null;

    let hasCachedPage = false;
    if (pageCacheKey) {
      try {
        const cachedPage = await redisConnection.get(pageCacheKey);
        if (cachedPage) {
          const parsed = JSON.parse(cachedPage);
          forfeitedBalances = parsed.forfeitedBalances || [];
          forfeituresTotalCount = parsed.forfeituresTotalCount || 0;
          forfeituresTotalPages = parsed.forfeituresTotalPages || 1;
          hasCachedPage = true;
        }
      } catch {}
    }

    if (!hasCachedPage) {
      try {
        const from = (forfeitPage - 1) * forfeitLimit;
        const to = from + forfeitLimit - 1;

        let query = dbRead
          .from("forfeited_balances")
          .select(
            "id, user_email, username, amount, currency, reason, status, resolved_at, resolved_by, resolution_notes, created_at",
            { count: !forfeitSearch && forfeitStatus === "ALL" ? "planned" : "exact" }
          );

        if (forfeitStatus === "PENDING" || forfeitStatus === "RESOLVED" || forfeitStatus === "REVERSED") {
          query = query.eq("status", forfeitStatus);
        }

        if (forfeitSearch) {
          const cleanForfeitSearch = forfeitSearch.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
          if (cleanForfeitSearch) {
            const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanForfeitSearch);
            if (isUuid) {
              query = query.eq("id", cleanForfeitSearch);
            } else if (
              cleanForfeitSearch.includes("@") &&
              !cleanForfeitSearch.includes(" ") &&
              !cleanForfeitSearch.startsWith("@")
            ) {
              query = query.eq("user_email", cleanForfeitSearch);
            } else if (
              cleanForfeitSearch === "pending" ||
              cleanForfeitSearch === "resolved" ||
              cleanForfeitSearch === "reversed"
            ) {
              query = query.eq("status", cleanForfeitSearch.toUpperCase());
            } else {
              const handle = cleanForfeitSearch.replace(/^@+/, "");
              const variants = Array.from(new Set([cleanForfeitSearch, handle, `@${handle}`].filter(Boolean)));
              query =
                variants.length === 1
                  ? query.eq("username", variants[0])
                  : query.in("username", variants);
            }
          }
        }

        const { data: fList, count: totalCount, error: listErr } = await query
          .order("created_at", { ascending: false })
          .range(from, to);

        if (!listErr && fList) {
          forfeitedBalances = fList;
          forfeituresTotalCount = totalCount || 0;
          forfeituresTotalPages = Math.max(1, Math.ceil((totalCount || 0) / forfeitLimit));

          if (pageCacheKey) {
            try {
              await redisConnection.set(
                pageCacheKey,
                JSON.stringify({
                  forfeitedBalances: fList,
                  forfeituresTotalCount,
                  forfeituresTotalPages,
                }),
                "EX",
                30
              );
            } catch {}
          }
        }
      } catch (listCatchErr) {
        console.warn("⚠️ Forfeited balances paginated fetch warning:", listCatchErr);
      }
    }

    return NextResponse.json({
      success: true,
      transfersPaused,
      metrics,
      logs: logs || [],
      logsError: logsError ? logsError.message : null,
      forfeitedBalances,
      forfeituresPagination: {
        page: forfeitPage,
        limit: forfeitLimit,
        totalCount: forfeituresTotalCount,
        totalPages: forfeituresTotalPages,
        status: forfeitStatus,
      },
      platformTreasury: treasurySummary.platformTreasury,
      pendingForfeituresCount: treasurySummary.pendingForfeituresCount,
      pendingForfeituresTotal: treasurySummary.pendingForfeituresTotal,
    });
  } catch (err) {
    console.error("❌ GET /api/admin/reconciliation error:", err);
    return NextResponse.json({ error: "Failed to fetch reconciliation state" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const authGate = await requireAdminAccess(req, "reconciliation:manage");
    if (authGate.response) return authGate.response;
    const userEmail = authGate.admin.email;
    const body = await req.json();
    const { action, logId, notes, forfeitureId } = body;
    if (action === "toggle_pause") {
      const pauseGate = await requireAdminAccess(req, "system:emergency_pause");
      if (pauseGate.response) return pauseGate.response;
    }

    if (action === "toggle_pause") {
      return handleToggleEmergencyPause(userEmail, req);
    }

    if (action === "resolve_issue") {
      return handleResolveReconciliationIssue(userEmail, logId, notes, req);
    }

    if (action === "resolve_forfeiture") {
      return handleResolveForfeiture(userEmail, forfeitureId, notes, req);
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    console.error("❌ POST /api/admin/reconciliation error:", err);
    return NextResponse.json({ error: "Failed to execute reconciliation action" }, { status: 500 });
  }
}
