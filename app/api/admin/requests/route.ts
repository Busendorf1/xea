import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import redisConnection from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { invalidateUserNotificationCaches } from "@/lib/notifications/notificationCache";
import { executeDualAuthUnpauseApproval } from "@/lib/admin/adminReconciliationActions";

export const dynamic = "force-dynamic";

function parseSafeInt(raw: string | null, fallback: number): number {
  const n = parseInt(raw || "", 10);
  return Number.isFinite(n) ? n : fallback;
}

function sanitizePostgrestSearch(raw: string): string {
  return raw.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
}

const DUAL_AUTH_VERSION_KEY = "admin:dual_auth:ver";

async function getDualAuthCacheVersion(): Promise<string> {
  try {
    const raw = await redisConnection.get(DUAL_AUTH_VERSION_KEY);
    if (raw !== null && raw !== undefined && /^\d+$/.test(String(raw))) {
      return String(raw);
    }
  } catch {}
  return "0";
}

async function invalidateDualAuthCaches() {
  try {
    const keysToDelete = [
      "admin:reconciliation:metrics_cache",
      "admin:reconciliation:treasury_and_summary",
      "admin:overview:stats",
      "admin:overview:stats:v2",
    ];
    await Promise.all([
      redisConnection.incr(DUAL_AUTH_VERSION_KEY).catch(() => 0),
      ...keysToDelete.map((k) => redisConnection.del(k).catch(() => 0)),
      redisConnection.incr("admin:lists:version").catch(() => 0),
    ]);
  } catch {}
}

import { hasAdminPermission, requireAdminAccess } from "@/lib/security/adminRbac";
import { TIER_3_TRIPLE_APPROVAL_NGN } from "@/lib/security/payoutApprovals";

const ADMIN_REQUEST_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_REQUEST_STATUSES = new Set(["ALL", "PENDING", "APPROVED", "EXECUTED", "REJECTED"]);

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "payouts:approve_l3");
    if (gate.response) return gate.response;

    const searchParams = req.nextUrl.searchParams;
    const page = Math.max(1, parseSafeInt(searchParams.get("page"), 1));
    const limit = Math.min(Math.max(1, parseSafeInt(searchParams.get("limit"), 10)), 100);
    const rawStatus = (searchParams.get("status") || "PENDING").trim().toUpperCase();
    const status = ALLOWED_REQUEST_STATUSES.has(rawStatus) ? rawStatus : "PENDING";
    const search = sanitizePostgrestSearch(searchParams.get("search")?.trim().toLowerCase() || "");
    const fresh = searchParams.get("fresh") === "true";

    const cacheVersion = !fresh ? await getDualAuthCacheVersion() : "0";
    const summaryCacheKey = `admin:dual_auth:v${cacheVersion}:summary`;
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
            dbRead.from("pending_admin_requests").select("id", { count: "estimated", head: true }).eq("status", "PENDING"),
            dbRead.from("pending_admin_requests").select("id", { count: "estimated", head: true }).in("status", ["APPROVED", "EXECUTED"]),
            dbRead.from("pending_admin_requests").select("id", { count: "estimated", head: true }).eq("status", "REJECTED"),
            dbRead.from("pending_admin_requests").select("id", { count: "estimated", head: true }),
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
        ? `admin:dual_auth:v${cacheVersion}:page_${status}_${limit}`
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
    const gate = await requireAdminAccess(req, "payouts:approve_l3");
    if (gate.response) return gate.response;
    const adminEmail = gate.admin.email.toLowerCase().trim();
    const adminRole = gate.access.role;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    const { action, requestId, rejectionReason } = body as {
      action?: unknown;
      requestId?: unknown;
      rejectionReason?: unknown;
    };

    if (action !== "approve" && action !== "reject") {
      return NextResponse.json({ error: "Invalid action. Must be 'approve' or 'reject'" }, { status: 400 });
    }

    const cleanRequestId = typeof requestId === "string" ? requestId.trim().toLowerCase() : "";
    if (!ADMIN_REQUEST_UUID_RE.test(cleanRequestId)) {
      return NextResponse.json({ error: "A valid UUID requestId is required" }, { status: 400 });
    }

    const { data: reqMeta, error: fetchReqErr } = await supabaseAdmin
      .from("pending_admin_requests")
      .select("id, status, requested_by, target_identifier, amount_naira, payload, action_type, reason")
      .eq("id", cleanRequestId)
      .maybeSingle();

    if (fetchReqErr) {
      console.error("❌ Error reading pending admin request:", fetchReqErr);
      return NextResponse.json({ error: "Failed to load admin request" }, { status: 500 });
    }
    if (!reqMeta) {
      return NextResponse.json({ error: "Request not found." }, { status: 404 });
    }

    const actionType = String(reqMeta.action_type || "");

    // Permanently disabled to match SQL migration & POST /api/admin/users (HTTP 403 policy)
    if (actionType === "balance_adjustment") {
      return NextResponse.json(
        { error: "Manual wallet balance adjustments are permanently disabled for security." },
        { status: 403 }
      );
    }

    // L4_SUPER_ADMIN (system:emergency_pause) required for BOTH approve AND reject
    if (actionType === "unpause_circuit_breaker") {
      if (!hasAdminPermission(adminRole, "system:emergency_pause")) {
        return NextResponse.json(
          {
            error:
              "Forbidden: L4_SUPER_ADMIN permission (system:emergency_pause) is required to approve or reject circuit breaker unpause requests.",
          },
          { status: 403 }
        );
      }
    } else if (actionType === "transfer_reversal") {
      if (!hasAdminPermission(adminRole, "transfers:reverse")) {
        return NextResponse.json(
          { error: "Forbidden: Insufficient RBAC permission (transfers:reverse)." },
          { status: 403 }
        );
      }
      const reqAmount = Number(reqMeta.amount_naira ?? 0);
      if (!Number.isFinite(reqAmount) || reqAmount < 0) {
        return NextResponse.json(
          { error: "Invalid transfer reversal request: malformed amount_naira." },
          { status: 400 }
        );
      }
      const payloadObj =
        reqMeta.payload && typeof reqMeta.payload === "object" && !Array.isArray(reqMeta.payload)
          ? (reqMeta.payload as Record<string, unknown>)
          : null;
      const targetRef = String(reqMeta.target_identifier || "").trim();
      const payloadRef =
        payloadObj && typeof payloadObj.reference === "string" ? payloadObj.reference.trim() : "";
      if (action === "approve" && payloadRef && targetRef && payloadRef !== targetRef) {
        return NextResponse.json(
          { error: "Invalid transfer reversal request: payload reference does not match target identifier." },
          { status: 400 }
        );
      }
      const rawPayloadAmt = payloadObj?.amount_naira;
      const hasPayloadAmt = rawPayloadAmt !== undefined && rawPayloadAmt !== null && String(rawPayloadAmt).trim() !== "";
      const payloadAmt = hasPayloadAmt ? Number(rawPayloadAmt) : 0;
      if (hasPayloadAmt && (!Number.isFinite(payloadAmt) || payloadAmt < 0)) {
        return NextResponse.json(
          { error: "Invalid transfer reversal request: malformed payload amount_naira." },
          { status: 400 }
        );
      }
      if (action === "approve" && hasPayloadAmt && reqAmount > 0 && Math.abs(payloadAmt - reqAmount) > 0.01) {
        return NextResponse.json(
          { error: "Invalid transfer reversal request: payload amount does not match request amount." },
          { status: 400 }
        );
      }
      const effectiveAmount = Math.max(reqAmount, hasPayloadAmt ? payloadAmt : 0);
      if (
        action === "approve" &&
        effectiveAmount > TIER_3_TRIPLE_APPROVAL_NGN &&
        !hasAdminPermission(adminRole, "payouts:approve_l4")
      ) {
        return NextResponse.json(
          {
            error:
              "Forbidden: Transfer reversals above ₦500,000 require L4_SUPER_ADMIN approval (payouts:approve_l4).",
          },
          { status: 403 }
        );
      }
    } else {
      return NextResponse.json(
        { error: `Unsupported administrative action type: ${actionType || "NULL"}` },
        { status: 400 }
      );
    }

    const requesterEmail = String(reqMeta.requested_by || "").toLowerCase().trim();
    if (!requesterEmail) {
      return NextResponse.json(
        { error: "Invalid administrative request: missing requester identity" },
        { status: 400 }
      );
    }

    if (action === "approve") {
      if (reqMeta.status !== "PENDING") {
        return NextResponse.json({ error: `Request is already ${reqMeta.status}` }, { status: 400 });
      }
      if (requesterEmail === adminEmail) {
        return NextResponse.json(
          { error: "Dual authorization violation: You cannot approve your own administrative request" },
          { status: 403 }
        );
      }

      if (actionType === "unpause_circuit_breaker") {
        return executeDualAuthUnpauseApproval({
          requestId: cleanRequestId,
          requestedBy: requesterEmail,
          reason: reqMeta.reason,
          approverEmail: adminEmail,
          req,
        });
      }

      const { data: result, error: rpcErr } = await supabaseAdmin.rpc("approve_admin_request", {
        p_approving_admin_email: adminEmail,
        p_request_id: cleanRequestId,
      });

      if (rpcErr) {
        console.error("❌ approve_admin_request RPC error:", rpcErr);
        const rpcCode = String((rpcErr as { code?: string }).code || "");
        if (rpcCode === "23514" || rpcCode === "42501") {
          return NextResponse.json(
            { error: "Dual authorization or permission violation." },
            { status: 403 }
          );
        }
        if (rpcCode === "P0001") {
          return NextResponse.json(
            { error: "Request could not be finalized due to a concurrent update or dual authorization violation." },
            { status: 409 }
          );
        }
        return NextResponse.json(
          { error: "Failed to approve admin request" },
          { status: 500 }
        );
      }

      if (!result?.success) {
        const errMsg = String(result?.error || "Failed to approve admin request");
        const isAuthOrDisabled =
          /^(forbidden|dual authorization violation)/i.test(errMsg) ||
          /permanently disabled/i.test(errMsg);
        return NextResponse.json(
          { error: errMsg },
          { status: isAuthOrDisabled ? 403 : 400 }
        );
      }

      const affectedEmails = new Set<string>();
      if (Array.isArray(result?.affected_emails)) {
        result.affected_emails.forEach((em: any) => {
          if (typeof em === "string" && em.includes("@")) affectedEmails.add(em.toLowerCase().trim());
        });
      }
      if (typeof reqMeta.target_identifier === "string" && reqMeta.target_identifier.includes("@")) {
        affectedEmails.add(reqMeta.target_identifier.toLowerCase().trim());
      }
      if (typeof reqMeta.payload?.userEmail === "string" && reqMeta.payload.userEmail.includes("@")) {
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
        targetId: cleanRequestId,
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
    }

    if (requesterEmail === adminEmail) {
      return NextResponse.json(
        { error: "Dual authorization violation: You cannot reject your own administrative request" },
        { status: 403 }
      );
    }

    const safeRejectionReason =
      typeof rejectionReason === "string" && rejectionReason.trim()
        ? rejectionReason.trim()
        : "Rejected by administrator";

    const { data: rejectedRow, error: updateErr } = await supabaseAdmin
      .from("pending_admin_requests")
      .update({
        status: "REJECTED",
        rejected_by: adminEmail,
        rejection_reason: safeRejectionReason,
        updated_at: new Date().toISOString(),
      })
      .eq("id", cleanRequestId)
      .eq("status", "PENDING")
      .eq("action_type", actionType)
      .neq("requested_by", adminEmail)
      .select("id")
      .maybeSingle();

    if (updateErr) {
      if (String((updateErr as { code?: string }).code || "") === "23514") {
        return NextResponse.json(
          { error: "Dual authorization violation: You cannot reject your own administrative request" },
          { status: 403 }
        );
      }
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
      targetId: cleanRequestId,
      targetType: "pending_admin_request",
      reason: safeRejectionReason,
      req,
    });

    await invalidateDualAuthCaches();

    return NextResponse.json({
      success: true,
      message: "Request successfully rejected.",
    });
  } catch (err) {
    console.error("❌ POST /api/admin/requests error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
