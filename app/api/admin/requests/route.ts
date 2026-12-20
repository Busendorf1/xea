import { NextRequest, NextResponse } from "next/server";
import { verifyAdminUser } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import redisConnection from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";

export const dynamic = "force-dynamic";

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizePostgrestSearch(raw: string): string {
  return raw.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
}

async function invalidateDualAuthCaches() {
  try {
    const keysToDelete = [
      "admin:dual_auth:summary",
      "admin:dual_auth:page_PENDING_10",
      "admin:dual_auth:page_PENDING_20",
      "admin:dual_auth:page_APPROVED_10",
      "admin:dual_auth:page_APPROVED_20",
      "admin:dual_auth:page_EXECUTED_10",
      "admin:dual_auth:page_EXECUTED_20",
      "admin:dual_auth:page_REJECTED_10",
      "admin:dual_auth:page_REJECTED_20",
      "admin:dual_auth:page_ALL_10",
      "admin:dual_auth:page_ALL_20",
      "admin:reconciliation:metrics_cache",
      "admin:reconciliation:treasury_and_summary",
      "admin:overview:stats",
      "admin:overview:stats:v2",
    ];
    await Promise.all([
      ...keysToDelete.map((k) => redisConnection.del(k).catch(() => 0)),
      redisConnection.incr("admin:lists:version").catch(() => 0),
    ]);
  } catch {}
}

export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json({ error: "Unauthorized access" }, { status: 403 });
    }

    const searchParams = req.nextUrl.searchParams;
    const page = Math.max(1, parseSafeInt(searchParams.get("page"), 1));
    const limit = Math.min(Math.max(1, parseSafeInt(searchParams.get("limit"), 10)), 100);
    const status = (searchParams.get("status") || "PENDING").toUpperCase();
    const search = sanitizePostgrestSearch(searchParams.get("search")?.trim().toLowerCase() || "");
    const fresh = searchParams.get("fresh") === "true";

    const summaryCacheKey = "admin:dual_auth:summary";
    let summary: { pending_count: number; approved_count: number; rejected_count: number; total_count: number } | null = null;

    if (!fresh) {
      try {
        const cached = await redisConnection.get(summaryCacheKey);
        if (cached) summary = JSON.parse(cached);
      } catch {}
    }

    const dbRead = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);

    if (!summary) {
      try {
        const { data: rpcSum, error: rpcErr } = await dbRead.rpc("get_admin_requests_summary");
        if (!rpcErr && rpcSum) {
          summary = rpcSum;
        } else {
          const [{ count: pCount }, { count: aCount }, { count: rCount }, { count: tCount }] = await Promise.all([
            dbRead.from("pending_admin_requests").select("id", { count: "exact", head: true }).eq("status", "PENDING"),
            dbRead.from("pending_admin_requests").select("id", { count: "exact", head: true }).in("status", ["APPROVED", "EXECUTED"]),
            dbRead.from("pending_admin_requests").select("id", { count: "exact", head: true }).eq("status", "REJECTED"),
            dbRead.from("pending_admin_requests").select("id", { count: "exact", head: true }),
          ]);
          summary = {
            pending_count: pCount || 0,
            approved_count: aCount || 0,
            rejected_count: rCount || 0,
            total_count: tCount || 0,
          };
        }

        try {
          await redisConnection.set(summaryCacheKey, JSON.stringify(summary), "EX", 60);
        } catch {}
      } catch {
        summary = { pending_count: 0, approved_count: 0, rejected_count: 0, total_count: 0 };
      }
    }

    const pageCacheKey =
      !fresh && !search && page === 1
        ? `admin:dual_auth:page_${status}_${limit}`
        : null;

    let hasCachedPage = false;
    let requests: any[] = [];
    let totalCount = 0;
    let totalPages = 1;

    if (pageCacheKey) {
      try {
        const cachedPage = await redisConnection.get(pageCacheKey);
        if (cachedPage) {
          const parsed = JSON.parse(cachedPage);
          requests = parsed.requests || [];
          totalCount = parsed.totalCount || 0;
          totalPages = parsed.totalPages || 1;
          hasCachedPage = true;
        }
      } catch {}
    }

    if (!hasCachedPage) {
      const from = (page - 1) * limit;
      const to = from + limit - 1;

      let query = dbRead
        .from("pending_admin_requests")
        .select(
          "id, action_type, requested_by, target_identifier, amount_naira, payload, reason, status, approved_by, rejected_by, rejection_reason, created_at, updated_at",
          { count: !search && status === "ALL" ? "planned" : "exact" }
        );

      if (status && status !== "ALL") {
        if (status === "APPROVED" || status === "EXECUTED") {
          query = query.in("status", ["APPROVED", "EXECUTED"]);
        } else {
          query = query.eq("status", status);
        }
      }

      if (search) {
        const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(search);
        if (isUuid) {
          query = query.eq("id", search);
        } else if (search.includes("@") && !search.includes(" ")) {
          query = query.or(`requested_by.eq.${search},target_identifier.eq.${search}`);
        } else if (
          search === "pending" ||
          search === "approved" ||
          search === "executed" ||
          search === "rejected"
        ) {
          query = query.eq("status", search.toUpperCase());
        } else {
          query = query.eq("target_identifier", search);
        }
      }

      const { data: dbRequests, count, error } = await query
        .order("created_at", { ascending: false })
        .range(from, to);

      if (error) {
        console.error("❌ Error fetching pending admin requests:", error);
        return NextResponse.json({ error: "Failed to fetch admin requests" }, { status: 500 });
      }

      requests = dbRequests || [];
      totalCount = count || 0;
      totalPages = Math.max(1, Math.ceil(totalCount / limit));

      if (pageCacheKey) {
        try {
          await redisConnection.set(
            pageCacheKey,
            JSON.stringify({ requests, totalCount, totalPages }),
            "EX",
            30
          );
        } catch {}
      }
    }

    return NextResponse.json({
      success: true,
      requests: requests || [],
      pagination: {
        page,
        limit,
        totalCount,
        totalPages,
        status,
      },
      summary,
    });
  } catch (err) {
    console.error("❌ GET /api/admin/requests error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json({ error: "Unauthorized access" }, { status: 403 });
    }
    const adminEmail = admin.email.toLowerCase().trim();

    const body = await req.json();
    const { action, requestId, rejectionReason } = body;

    if (!requestId) {
      return NextResponse.json({ error: "requestId is required" }, { status: 400 });
    }

    if (action === "approve") {
      const { data: reqMeta } = await supabaseAdmin
        .from("pending_admin_requests")
        .select("id, status, requested_by, target_identifier, payload, action_type, reason")
        .eq("id", requestId)
        .maybeSingle();

      if (reqMeta?.action_type === "unpause_circuit_breaker") {
        if (reqMeta.status !== "PENDING") {
          return NextResponse.json({ error: `Request is already ${reqMeta.status}` }, { status: 400 });
        }
        if (String(reqMeta.requested_by || "").toLowerCase().trim() === adminEmail) {
          return NextResponse.json(
            { error: "Dual authorization violation: You cannot approve your own administrative request" },
            { status: 403 }
          );
        }

        const { data: execRow, error: execErr } = await supabaseAdmin
          .from("pending_admin_requests")
          .update({
            status: "EXECUTED",
            approved_by: adminEmail,
            updated_at: new Date().toISOString(),
          })
          .eq("id", requestId)
          .eq("status", "PENDING")
          .select("id")
          .maybeSingle();

        if (execErr || !execRow) {
          return NextResponse.json(
            { error: "Request is no longer PENDING (already executed or rejected)." },
            { status: 409 }
          );
        }

        try {
          await redisConnection.set("system:transfers_paused", "false");
        } catch (redisErr) {
          console.warn("⚠️ Redis unpause set warning:", redisErr);
        }

        try {
          await supabaseAdmin.from("system_controls").upsert(
            {
              id: "primary",
              transfers_paused: false,
              withdrawals_paused: false,
              updated_by: adminEmail,
              reason: `Dual-Approved unpause by ${adminEmail}`,
              updated_at: new Date().toISOString(),
            },
            { onConflict: "id" }
          );
        } catch {}

        await recordAdminAuditTrail({
          adminEmail,
          action: "toggle_emergency_p2p_pause",
          targetId: requestId,
          targetType: "pending_admin_request",
          reason: `Dual-Approved [Req by ${reqMeta.requested_by}]: ${reqMeta.reason || "Emergency P2P pause lifted"}`,
          previousState: { transfers_paused: true, requested_by: reqMeta.requested_by },
          newState: { transfers_paused: false, approved_by: adminEmail },
          req,
        });

        await invalidateDualAuthCaches();
        return NextResponse.json({
          success: true,
          message: "Emergency P2P transfer pause lifted after dual authorization.",
        });
      }

      const { data: result, error: rpcErr } = await supabaseAdmin.rpc("approve_admin_request", {
        p_approving_admin_email: adminEmail,
        p_request_id: requestId,
      });

      if (rpcErr || !result?.success) {
        return NextResponse.json(
          { error: result?.error || "Failed to approve admin request" },
          { status: 400 }
        );
      }

      const affectedEmails = new Set<string>();
      if (Array.isArray(result?.affected_emails)) {
        result.affected_emails.forEach((em: any) => {
          if (typeof em === "string" && em.includes("@")) affectedEmails.add(em.toLowerCase().trim());
        });
      }
      if (typeof reqMeta?.target_identifier === "string" && reqMeta.target_identifier.includes("@")) {
        affectedEmails.add(reqMeta.target_identifier.toLowerCase().trim());
      }
      if (typeof reqMeta?.payload?.userEmail === "string" && reqMeta.payload.userEmail.includes("@")) {
        affectedEmails.add(reqMeta.payload.userEmail.toLowerCase().trim());
      }
      await Promise.allSettled(
        Array.from(affectedEmails).flatMap((em) => [
          invalidateCachedProfile(em),
          invalidateUserNotificationCaches(em),
        ])
      );

      await recordAdminAuditTrail({
        adminEmail,
        action: "approve_dual_auth_request",
        targetId: requestId,
        targetType: "pending_admin_request",
        reason: "Approved by second administrator",
        newState: result,
        req,
      });

      await invalidateDualAuthCaches();

      return NextResponse.json({
        success: true,
        message: result.message || "Request approved and executed successfully.",
      });
    } else if (action === "reject") {
      const { data: existingReq, error: fetchReqErr } = await supabaseAdmin
        .from("pending_admin_requests")
        .select("id, requested_by, status")
        .eq("id", requestId)
        .maybeSingle();

      if (fetchReqErr) {
        console.error("❌ Error reading pending admin request before reject:", fetchReqErr);
        return NextResponse.json({ error: "Failed to reject request" }, { status: 500 });
      }
      if (!existingReq) {
        return NextResponse.json({ error: "Request not found." }, { status: 404 });
      }
      if (String(existingReq.requested_by || "").toLowerCase().trim() === adminEmail) {
        return NextResponse.json(
          { error: "Dual authorization violation: You cannot reject your own administrative request" },
          { status: 403 }
        );
      }

      const { data: rejectedRow, error: updateErr } = await supabaseAdmin
        .from("pending_admin_requests")
        .update({
          status: "REJECTED",
          rejected_by: adminEmail,
          rejection_reason: rejectionReason || "Rejected by administrator",
          updated_at: new Date().toISOString(),
        })
        .eq("id", requestId)
        .eq("status", "PENDING")
        .neq("requested_by", adminEmail)
        .select("id")
        .maybeSingle();

      if (updateErr) {
        console.error("❌ Error rejecting admin request:", updateErr);
        return NextResponse.json({ error: "Failed to reject request" }, { status: 500 });
      }

      if (!rejectedRow) {
        return NextResponse.json(
          { error: "Request not found or is no longer PENDING (already executed or rejected)." },
          { status: 409 }
        );
      }

      await recordAdminAuditTrail({
        adminEmail,
        action: "reject_dual_auth_request",
        targetId: requestId,
        targetType: "pending_admin_request",
        reason: rejectionReason || "Rejected by administrator",
        req,
      });

      await invalidateDualAuthCaches();

      return NextResponse.json({
        success: true,
        message: "Request successfully rejected.",
      });
    }

    return NextResponse.json({ error: "Invalid action. Must be 'approve' or 'reject'" }, { status: 400 });
  } catch (err) {
    console.error("❌ POST /api/admin/requests error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
