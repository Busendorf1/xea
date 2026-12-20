import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedEmail, verifyAdminUser } from "@/lib/authHelper";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { recordSecuritySignal } from "@/lib/security/securitySignals";
import {
  MAX_WITHDRAWAL_CAP_NGN,
  MIN_WITHDRAWAL_CAP_NGN,
  getWithdrawalCapConfig,
  updateWithdrawalCapConfig,
} from "@/lib/security/withdrawalSecurityGate";
import {
  hasAdminPermission,
  isAdminIpAllowed,
  monitorCompromisedAdminAction,
  resolveAdminRole,
} from "@/lib/security/adminRbac";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

const EXCLUDED_STATUSES = new Set(["failed", "reversed", "cancelled", "auto_restored"]);

const updateCapSchema = z.object({
  hourlyCapNgn: z
    .number()
    .finite()
    .min(MIN_WITHDRAWAL_CAP_NGN, `hourlyCapNgn must be at least ₦${MIN_WITHDRAWAL_CAP_NGN}`)
    .max(MAX_WITHDRAWAL_CAP_NGN, `hourlyCapNgn cannot exceed ₦${MAX_WITHDRAWAL_CAP_NGN}`),
  dailyCapNgn: z
    .number()
    .finite()
    .min(MIN_WITHDRAWAL_CAP_NGN, `dailyCapNgn must be at least ₦${MIN_WITHDRAWAL_CAP_NGN}`)
    .max(MAX_WITHDRAWAL_CAP_NGN, `dailyCapNgn cannot exceed ₦${MAX_WITHDRAWAL_CAP_NGN}`)
    .optional(),
  instantMaxNgn: z
    .number()
    .finite()
    .min(MIN_WITHDRAWAL_CAP_NGN, `instantMaxNgn must be at least ₦${MIN_WITHDRAWAL_CAP_NGN}`)
    .max(MAX_WITHDRAWAL_CAP_NGN, `instantMaxNgn cannot exceed ₦${MAX_WITHDRAWAL_CAP_NGN}`)
    .optional(),
  reason: z.string().min(3).max(500).optional(),
});

async function requireAdmin(
  req: NextRequest
): Promise<{ email: string } | NextResponse> {
  const sessionEmail = await getAuthenticatedEmail(req);
  if (!sessionEmail) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }
  const admin = await verifyAdminUser(req);
  if (!admin) {
    void recordSecuritySignal("admin_access_denied", {
      req,
      email: sessionEmail,
      detail: "Non-admin access attempt on /api/admin/payouts/cap",
    });
    return NextResponse.json(
      { error: "Forbidden: Admin privilege required." },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }
  return admin;
}

async function computeGlobalOutflowUsage(): Promise<{
  globalHourlySum: number;
  globalDailySum: number;
  hourlyCount: number;
  dailyCount: number;
}> {
  const nowMs = Date.now();
  const oneHourAgoIso = new Date(nowMs - 3_600_000).toISOString();
  const oneDayAgoIso = new Date(nowMs - 86_400_000).toISOString();

  let globalHourlySum = 0;
  let globalDailySum = 0;
  let hourlyCount = 0;
  let dailyCount = 0;

  try {
    const { data, error } = await supabaseAdmin
      .from("payments")
      .select("amount, status, created_at")
      .eq("type", "withdrawal")
      .gte("created_at", oneDayAgoIso)
      .limit(5000);

    if (!error && Array.isArray(data)) {
      for (const row of data) {
        const status = String((row as any).status || "").toLowerCase();
        if (EXCLUDED_STATUSES.has(status)) continue;
        const amt = Number((row as any).amount || 0);
        if (!Number.isFinite(amt) || amt <= 0) continue;
        globalDailySum += amt;
        dailyCount++;
        if (String((row as any).created_at || "") >= oneHourAgoIso) {
          globalHourlySum += amt;
          hourlyCount++;
        }
      }
    }
  } catch {}

  return {
    globalHourlySum: Math.round(globalHourlySum * 100) / 100,
    globalDailySum: Math.round(globalDailySum * 100) / 100,
    hourlyCount,
    dailyCount,
  };
}

export async function GET(req: NextRequest) {
  const adminOrRes = await requireAdmin(req);
  if (adminOrRes instanceof NextResponse) return adminOrRes;

  try {
    const [config, usage] = await Promise.all([
      getWithdrawalCapConfig({ bypassCache: true }),
      computeGlobalOutflowUsage(),
    ]);

    return NextResponse.json(
      {
        success: true,
        config,
        usage: {
          ...usage,
          globalHourlyOutflow: usage.globalHourlySum,
          globalDailyOutflow: usage.globalDailySum,
          withdrawalsPaused: config.withdrawalsPaused,
          transfersPaused: config.transfersPaused,
        },
        paused: config.withdrawalsPaused || config.transfersPaused,
        withdrawalsPaused: config.withdrawalsPaused,
        transfersPaused: config.transfersPaused,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("❌ GET /api/admin/payouts/cap error:", err?.message || err);
    return NextResponse.json(
      { error: "Failed to load withdrawal cap configuration." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(req: NextRequest) {
  const adminOrRes = await requireAdmin(req);
  if (adminOrRes instanceof NextResponse) return adminOrRes;

  try {
    const body = await req.json().catch(() => null);
    const parsed = updateCapSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid cap configuration payload." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const { hourlyCapNgn, dailyCapNgn, instantMaxNgn, reason } = parsed.data;
    if (dailyCapNgn !== undefined && dailyCapNgn < hourlyCapNgn) {
      return NextResponse.json(
        { error: "dailyCapNgn must be greater than or equal to hourlyCapNgn." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const access = await resolveAdminRole(adminOrRes.email);
    if (!access.isActive || !hasAdminPermission(access.role, "caps:update")) {
      return NextResponse.json(
        { error: "Forbidden: L3 Finance/Risk or L4 Super Admin role required to modify withdrawal caps." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }
    if (!isAdminIpAllowed(access, req)) {
      return NextResponse.json(
        { error: "Forbidden: Request IP is not in this admin role's allowlist." },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }
    await monitorCompromisedAdminAction({
      adminEmail: adminOrRes.email,
      action: "update_withdrawal_cap",
      req,
      amountNgn: dailyCapNgn ?? hourlyCapNgn,
    });

    const res = await updateWithdrawalCapConfig({
      hourlyCapNgn,
      dailyCapNgn,
      instantMaxNgn,
      adminEmail: adminOrRes.email,
      reason: reason || "Updated via /api/admin/payouts/cap",
    });

    if (!res.success) {
      return NextResponse.json(
        { error: res.error || "Failed to update withdrawal cap configuration." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const usage = await computeGlobalOutflowUsage();
    return NextResponse.json(
      {
        success: true,
        message: "Withdrawal circuit breaker caps updated successfully.",
        config: res.config,
        usage: {
          ...usage,
          globalHourlyOutflow: usage.globalHourlySum,
          globalDailyOutflow: usage.globalDailySum,
          withdrawalsPaused: Boolean(res.config?.withdrawalsPaused),
          transfersPaused: Boolean(res.config?.transfersPaused),
        },
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (err: any) {
    console.error("❌ POST /api/admin/payouts/cap error:", err?.message || err);
    return NextResponse.json(
      { error: "Failed to update withdrawal cap configuration." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
