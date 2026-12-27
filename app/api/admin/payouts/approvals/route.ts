import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import {
  monitorCompromisedAdminAction,
  requireAdminAccess,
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
    const gate = await requireAdminAccess(req, "payouts:read");
    if (gate.response) return gate.response;
    const access = gate.access;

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
    const gate = await requireAdminAccess(req, "payouts:approve_l3");
    if (gate.response) return gate.response;
    const admin = gate.admin;
    const access = gate.access;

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
      req,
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
