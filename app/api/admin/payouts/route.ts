// app/api/admin/payouts/route.ts
import { NextRequest, NextResponse } from "next/server";
import { verifyAdminUser } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import redisConnection, { isRedisReady } from "@/lib/redis";
import {
  handleProcessAllQueuedPayouts,
  handleRetryBulkPayouts,
  handleRetrySinglePayout,
  parseSafeInt,
} from "@/lib/admin/adminPayoutActions";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json({ error: "Unauthorized access: Admin privilege required." }, { status: 403 });
    }

    const { searchParams } = new URL(req.url);
    const page = Math.max(1, parseSafeInt(searchParams.get("page"), 1));
    const limit = Math.min(Math.max(1, parseSafeInt(searchParams.get("limit"), 20)), 100);
    const status = (searchParams.get("status") || "all").toLowerCase();
    const search = searchParams.get("search")?.trim() || "";

    const from = (page - 1) * limit;
    const to = from + limit - 1;
    const refresh = searchParams.get("refresh") === "true" || searchParams.get("fresh") === "true";

    const dbClient = refresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
    let query = dbClient
      .from("payments")
      .select("*", { count: "exact" })
      .eq("type", "withdrawal");

    if (status !== "all") {
      query = query.eq("status", status);
    }

    if (search) {
      const cleanSearch = search.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
      if (cleanSearch) {
        const lower = cleanSearch.toLowerCase();
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanSearch);
        if (isUuid) {
          query = query.eq("id", cleanSearch);
        } else if (lower.includes("@") && !lower.includes(" ")) {
          query = query.eq("user_email", lower);
        } else if (/^(queued|failed|pending|processing|success|completed|paid)$/i.test(lower)) {
          query = query.eq("status", lower);
        } else {
          query = query.eq("reference", cleanSearch);
        }
      }
    }

    const { data: payouts, count: totalCount, error: fetchErr } = await query
      .order("created_at", { ascending: false })
      .range(from, to);

    if (fetchErr) {
      console.error("❌ Error fetching admin payouts:", fetchErr);
      return NextResponse.json({ error: "Failed to fetch payouts" }, { status: 500 });
    }

    const activeGateway = PayoutProvider.getActiveGateway();
    let floatBalance = 0;
    try {
      floatBalance = await KoraService.getNairaBalance(refresh);
    } catch (balErr) {
      console.warn("⚠️ Failed to check gateway float for admin:", balErr);
    }

    const countsCacheKey = "admin:payouts:count_summaries";
    let countMetrics = null;
    if (!refresh) {
      try {
        const raw = await redisConnection.get(countsCacheKey);
        if (raw) countMetrics = JSON.parse(raw);
      } catch {}
    }

    if (!countMetrics) {
      const { data: rpcSummary, error: rpcSumErr } = await dbClient.rpc("get_admin_payouts_summary");
      if (!rpcSumErr && rpcSummary) {
        countMetrics = {
          queuedCount: Number(rpcSummary.queuedCount || 0),
          failedCount: Number(rpcSummary.failedCount || 0),
          pendingCount: Number(rpcSummary.pendingCount || 0),
          processingCount: Number(rpcSummary.processingCount || 0),
          totalQueuedAmount: Number(rpcSummary.totalQueuedAmount || 0),
        };
      } else {
        const [queuedRes, failedRes, pendingRes, processingRes] = await Promise.all([
          dbClient.from("payments").select("amount", { count: "exact" }).eq("type", "withdrawal").eq("status", "queued").limit(500),
          dbClient.from("payments").select("id", { count: "exact", head: true }).eq("type", "withdrawal").eq("status", "failed"),
          dbClient.from("payments").select("id", { count: "exact", head: true }).eq("type", "withdrawal").eq("status", "pending"),
          dbClient.from("payments").select("id", { count: "exact", head: true }).eq("type", "withdrawal").eq("status", "processing"),
        ]);

        const queuedCount = queuedRes.count || 0;
        const failedCount = failedRes.count || 0;
        const pendingCount = pendingRes.count || 0;
        const processingCount = processingRes.count || 0;
        const totalQueuedAmount = (queuedRes.data || []).reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);

        countMetrics = {
          queuedCount,
          failedCount,
          pendingCount,
          processingCount,
          totalQueuedAmount,
        };
      }

      if (isRedisReady()) {
        try {
          await redisConnection.set(countsCacheKey, JSON.stringify(countMetrics), "EX", 15);
        } catch {}
      }
    }

    const { queuedCount, failedCount, pendingCount, processingCount, totalQueuedAmount } = countMetrics;

    return NextResponse.json(
      {
        success: true,
        payouts: payouts || [],
        pagination: {
          page,
          limit,
          totalCount: totalCount || 0,
          totalPages: Math.max(1, Math.ceil((totalCount || 0) / limit)),
          status,
        },
        metrics: {
          floatBalance,
          activeGateway,
          queuedCount,
          failedCount,
          pendingCount,
          processingCount,
          totalQueuedAmount,
        },
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      }
    );
  } catch (err) {
    console.error("❌ Error in GET /api/admin/payouts:", err);
    return NextResponse.json({ error: "Failed to load payouts" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json({ error: "Unauthorized access: Admin privilege required." }, { status: 403 });
    }

    const body = await req.json();
    const { action, reference, references, allowTestMode, simulate } = body;
    const requestedTestMode = allowTestMode === true || simulate === true;
    if (requestedTestMode && process.env.NODE_ENV === "production") {
      return NextResponse.json(
        { error: "Test simulation mode is disabled in production environments." },
        { status: 400 }
      );
    }
    const isTestMode = requestedTestMode && process.env.NODE_ENV !== "production";

    if (!isTestMode) {
      const { checkEmergencyPause } = await import("@/lib/security/rateLimiter");
      const pauseStatus = await checkEmergencyPause();
      if (!pauseStatus.allowed) {
        return NextResponse.json(
          {
            error:
              pauseStatus.reason ||
              "Payout disbursement is halted while the emergency circuit breaker is active.",
          },
          { status: pauseStatus.statusCode || 503 }
        );
      }
    }

    if (action === "process_all_queued") {
      return handleProcessAllQueuedPayouts({ adminEmail: admin.email, isTestMode, req });
    }

    if (action === "retry_single") {
      return handleRetrySinglePayout({ adminEmail: admin.email, reference, isTestMode, req });
    }

    if (action === "retry_bulk") {
      return handleRetryBulkPayouts({ adminEmail: admin.email, references, isTestMode, req });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    console.error("❌ Error in POST /api/admin/payouts:", err);
    return NextResponse.json({ error: "Failed to process admin payout action" }, { status: 500 });
  }
}
