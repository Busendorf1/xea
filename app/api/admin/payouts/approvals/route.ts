import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { verifyAdminUser } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import {
  hasAdminPermission,
  isAdminIpAllowed,
  monitorCompromisedAdminAction,
  resolveAdminRole,
} from "@/lib/security/adminRbac";
import { decidePayoutApprovalRequest } from "@/lib/security/payoutApprovals";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

const decisionSchema = z.object({
  requestId: z.string().uuid("Valid approval requestId (UUID) is required."),
  decision: z.enum(["approve", "reject"]),
  reason: z.string().trim().min(4, "Please provide a brief audit reason (min 4 chars).").max(500),
});

export async function GET(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json(
        { error: "Unauthorized access: Admin privilege required." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const access = await resolveAdminRole(admin.email);
    if (!access.isActive || !hasAdminPermission(access.role, "payouts:read")) {
      return NextResponse.json(
        { error: "Forbidden: Insufficient RBAC role to view payout approvals." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }
    if (!isAdminIpAllowed(access, req)) {
      return NextResponse.json(
        { error: "Forbidden: Request IP is not in this admin role's allowlist." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const { searchParams } = new URL(req.url);
    const statusFilter = (searchParams.get("status") || "pending").toLowerCase().trim();
    const limit = Math.min(Math.max(1, Number(searchParams.get("limit") || 50) || 50), 100);
    const db = supabaseReadOnly || supabaseAdmin;

    let query = db
      .from("payout_approval_requests")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(limit);

    if (statusFilter === "pending") {
      query = query.in("status", ["pending_checker", "pending_l4"]);
    } else if (statusFilter !== "all") {
      query = query.eq("status", statusFilter);
    }

    const { data, error } = await query;
    if (error) {
      const msg = String(error.message || "").toLowerCase();
      if (error.code === "42P01" || msg.includes("does not exist")) {
        return NextResponse.json(
          {
            success: true,
            approvals: [],
            migrationRequired: true,
            adminRole: access.role,
          },
          { status: 200, headers: NO_STORE_HEADERS }
        );
      }
      return NextResponse.json(
        { error: "Failed to load approval queue." },
        { status: 500, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        approvals: data || [],
        adminRole: access.role,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    console.error("❌ GET /api/admin/payouts/approvals error:", err);
    return NextResponse.json(
      { error: "Failed to load payout approvals." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  try {
    const admin = await verifyAdminUser(req);
    if (!admin) {
      return NextResponse.json(
        { error: "Unauthorized access: Admin privilege required." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const access = await resolveAdminRole(admin.email);
    if (!access.isActive) {
      return NextResponse.json(
        { error: "Forbidden: Admin role is inactive or denied." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }
    if (!isAdminIpAllowed(access, req)) {
      return NextResponse.json(
        { error: "Forbidden: Request IP is not in this admin role's allowlist." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const body = await req.json().catch(() => null);
    const parsed = decisionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid approval decision payload." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    await monitorCompromisedAdminAction({
      adminEmail: admin.email,
      action: `payout_approval_${parsed.data.decision}`,
      req,
    });

    const result = await decidePayoutApprovalRequest({
      requestId: parsed.data.requestId,
      actorEmail: admin.email,
      actorRole: access.role,
      decision: parsed.data.decision,
      reason: parsed.data.reason,
    });

    return NextResponse.json(result, {
      status: result.httpStatus || (result.success ? 200 : 400),
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error("❌ POST /api/admin/payouts/approvals error:", err);
    return NextResponse.json(
      { error: "Failed to process approval decision." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
