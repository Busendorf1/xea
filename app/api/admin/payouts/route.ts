// app/api/admin/payouts/route.ts
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { KoraService } from "@/lib/payment/kora";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import {
  DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS,
  DEFAULT_WITHDRAWAL_DAILY_CAP_NGN,
  DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN,
  DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN,
  evaluateWithdrawalSecurityGate,
  getWithdrawalCapConfig,
} from "@/lib/security/withdrawalSecurityGate";
import {
  getAutoRestoreExpiryDetails,
  sweepExpiredWithdrawalsForAutoRestore,
} from "@/lib/services/payoutAutoRestoreService";
import {
  handleDeleteSinglePayout,
  handlePauseSinglePayout,
  handleProcessAllQueuedPayouts,
  handleReconcileSinglePayout,
  handleResumeSinglePayout,
  handleRetryBulkPayouts,
  handleRetrySinglePayout,
  invalidatePayoutCaches,
  parseSafeInt,
} from "@/lib/admin/adminPayoutActions";
import {
  derivePayoutSecurityMeta,
  getNetDisburseAmount,
  resolveDecryptedAccountNumber,
} from "@/lib/admin/adminPayoutHelpers";
import {
  hasAdminPermission,
  monitorCompromisedAdminAction,
  requireAdminAccess,
} from "@/lib/security/adminRbac";
import { checkRateLimit } from "@/lib/edgeRateLimit";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
};

const ALLOWED_PAYOUT_STATUSES = new Set([
  "all",
  "queued",
  "pending",
  "processing",
  "failed",
  "success",
  "completed",
  "paid",
  "reversed",
  "cancelled",
  "auto_restored",
]);

const UUID_LOOKUP_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function maskPayoutRowForAdmin(payment: any, autoRestoreHours: number) {
  const secMeta = derivePayoutSecurityMeta(payment, autoRestoreHours);
  const meta = { ...(payment?.metadata || {}) };
  const last4 = secMeta.account_last4;

  // Mask raw / encrypted destination account numbers for display
  if (last4) {
    meta.accountNumber = `••••${last4}`;
    meta.account_last4 = last4;
  } else if ("accountNumber" in meta) {
    meta.accountNumber = meta.accountNumber ? "••••••••" : "";
  }
  delete meta.account_number_enc;
  delete meta.account_number;

  return {
    ...payment,
    metadata: meta,
    account_last4: last4,
    securityStatus: secMeta.securityStatus,
    securityReasons: secMeta.securityReasons,
    riskScore: secMeta.riskScore,
    isExpired24h: secMeta.isExpired24h,
    anchorAt: secMeta.anchorAt,
    ageHours: secMeta.ageHours,
  };
}

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "payouts:read");
    if (gate.response) return gate.response;
    const readAccess = gate.access;

    const { searchParams } = new URL(req.url);
    const page = Math.max(1, parseSafeInt(searchParams.get("page"), 1));
    const limit = Math.min(Math.max(1, parseSafeInt(searchParams.get("limit"), 20)), 100);
    const rawStatus = (searchParams.get("status") || "all").trim().toLowerCase();
    const status = ALLOWED_PAYOUT_STATUSES.has(rawStatus) ? rawStatus : "all";
    const search = searchParams.get("search")?.trim() || "";
    const cursorCreatedAt = searchParams.get("cursorCreatedAt")?.trim() || "";
    const includeDeleted = searchParams.get("includeDeleted") === "true";

    const from = (page - 1) * limit;
    const to = from + limit - 1;
    const refresh = searchParams.get("refresh") === "true" || searchParams.get("fresh") === "true";

    if (refresh) {
      const rl = await checkRateLimit(req, {
        limit: 6,
        windowSeconds: 60,
        identifierPrefix: "admin_payouts_refresh",
        identifier: gate.admin.email.toLowerCase().trim(),
      });
      if (!rl.allowed) {
        return (
          rl.response ||
          NextResponse.json(
            { error: "Too many refresh requests. Please wait a moment before refreshing again." },
            { status: 429, headers: NO_STORE_HEADERS }
          )
        );
      }
    }

    const ADMIN_PAYOUT_COLS =
      "id, user_email, reference, amount, type, status, description, metadata, created_at";
    const isDirectLookup =
      includeDeleted ||
      (Boolean(search) &&
        (UUID_LOOKUP_RE.test(search) ||
          search.startsWith("trsf_") ||
          search.startsWith("wd_")));
    const isCacheableList = !refresh && !search && !cursorCreatedAt && page <= 3;
    const listCacheKey = `admin:payouts:list:v1:${status}:${page}:${limit}:${includeDeleted ? 1 : 0}`;
    if (isCacheableList && isRedisReady()) {
      try {
        const cachedRaw = await redisConnection.get(listCacheKey);
        if (cachedRaw) {
          return NextResponse.json(
            { ...JSON.parse(cachedRaw), cached: true },
            { headers: NO_STORE_HEADERS }
          );
        }
      } catch {}
    }

    const dbClient = refresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
    let query = dbClient
      .from("payments")
      .select(ADMIN_PAYOUT_COLS, { count: status === "all" && !search ? "planned" : "estimated" })
      .eq("type", "withdrawal");

    if (status !== "all") {
      query = query.eq("status", status);
    }

    if (!isDirectLookup && typeof (query as any).or === "function") {
      query = (query as any).or("metadata->>admin_deleted.is.null,metadata->>admin_deleted.neq.true");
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

    if (cursorCreatedAt && Number.isFinite(Date.parse(cursorCreatedAt))) {
      query = query.lt("created_at", cursorCreatedAt);
    }

    const { data: payouts, count: totalCount, error: fetchErr } = cursorCreatedAt
      ? await query.order("created_at", { ascending: false }).limit(limit)
      : await query.order("created_at", { ascending: false }).range(from, to);

    if (fetchErr) {
      console.error("❌ Error fetching admin payouts:", fetchErr);
      return NextResponse.json({ error: "Failed to fetch payouts" }, { status: 500, headers: NO_STORE_HEADERS });
    }

    let capConfig = {
      hourlyCapNgn: DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN,
      dailyCapNgn: DEFAULT_WITHDRAWAL_DAILY_CAP_NGN,
      instantMaxNgn: DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN,
      autoRestoreHours: DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS,
    };
    try {
      const loaded = await getWithdrawalCapConfig();
      if (loaded) {
        capConfig = {
          hourlyCapNgn: Number(loaded.hourlyCapNgn || DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN),
          dailyCapNgn: Number(loaded.dailyCapNgn || DEFAULT_WITHDRAWAL_DAILY_CAP_NGN),
          instantMaxNgn: Number(loaded.instantMaxNgn || DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN),
          autoRestoreHours: Number(loaded.autoRestoreHours || DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS),
        };
      }
    } catch {}

    const activeGateway = PayoutProvider.getActiveGateway();
    let floatBalance = 0;
    try {
      floatBalance = await KoraService.getNairaBalance(refresh);
    } catch (balErr: any) {
      const status = Number(balErr?.status || 0);
      if (status === 401 || status === 403) {
        if (!balErr?.isAuthBackoff) {
          console.warn(
            `⚠️ Kora float check unauthorized (HTTP ${status}); pausing retries for 5m. Verify KORA_SECRET_KEY permissions and IP allowlist.`
          );
        }
      } else {
        console.warn("⚠️ Failed to check gateway float for admin:", balErr?.message || balErr);
      }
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
          dbClient.from("payments").select("amount", { count: "estimated" }).eq("type", "withdrawal").eq("status", "queued").limit(250),
          dbClient.from("payments").select("id", { count: "estimated", head: true }).eq("type", "withdrawal").eq("status", "failed"),
          dbClient.from("payments").select("id", { count: "estimated", head: true }).eq("type", "withdrawal").eq("status", "pending"),
          dbClient.from("payments").select("id", { count: "estimated", head: true }).eq("type", "withdrawal").eq("status", "processing"),
        ]);

        const queuedCount = queuedRes.count || 0;
        const failedCount = failedRes.count || 0;
        const pendingCount = pendingRes.count || 0;
        const processingCount = processingRes.count || 0;
        const queuedRows = queuedRes.data || [];
        const totalQueuedAmount = queuedRows.reduce((sum, p) => sum + (parseFloat(p.amount) || 0), 0);
        const totalQueuedAmountTruncated = queuedCount > queuedRows.length;

        countMetrics = {
          queuedCount,
          failedCount,
          pendingCount,
          processingCount,
          totalQueuedAmount,
          totalQueuedAmountTruncated,
        };
      }

      if (isRedisReady()) {
        try {
          await redisConnection.set(countsCacheKey, JSON.stringify(countMetrics), "EX", 15);
        } catch {}
      }
    }

    const { queuedCount, failedCount, pendingCount, processingCount, totalQueuedAmount } = countMetrics;
    const totalQueuedAmountTruncated = Boolean(countMetrics.totalQueuedAmountTruncated);
    const visiblePayouts = isDirectLookup
      ? payouts || []
      : (payouts || []).filter((p: any) => p?.metadata?.admin_deleted !== true);
    const maskedPayouts = visiblePayouts.map((p: any) =>
      maskPayoutRowForAdmin(p, capConfig.autoRestoreHours)
    );

    const responsePayload = {
        success: true,
        payouts: maskedPayouts,
        adminRole: readAccess.role,
        capConfig,
        nextCursor:
          maskedPayouts.length === limit
            ? maskedPayouts[maskedPayouts.length - 1]?.created_at || null
            : null,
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
          totalQueuedAmountTruncated,
          circuitBreakerCap: capConfig,
        },
      };
    if (isCacheableList && isRedisReady()) {
      redisConnection
        .set(listCacheKey, JSON.stringify(responsePayload), "EX", 15)
        .catch(() => {});
    }
    return NextResponse.json(responsePayload, {
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    console.error("❌ Error in GET /api/admin/payouts:", err);
    return NextResponse.json({ error: "Failed to load payouts" }, { status: 500, headers: NO_STORE_HEADERS });
  }
}

export async function POST(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "payouts:read");
    if (gate.response) return gate.response;
    const admin = gate.admin;
    const postAccess = gate.access;

    const body = await req.json();
    const { action, reference, references, allowTestMode, simulate, reason } = body;
    const requestedTestMode = allowTestMode === true || simulate === true;
    if (requestedTestMode && process.env.NODE_ENV === "production") {
      return NextResponse.json(
        { error: "Test simulation mode is disabled in production environments." },
        { status: 400 }
      );
    }
    const isTestMode = requestedTestMode && process.env.NODE_ENV !== "production";

    // Read-only security inspection and 24h expired balance restoration are allowed even during emergency pause
    if (action === "security_check") {
      if (!hasAdminPermission(postAccess.role, "payouts:inspect")) {
        return NextResponse.json(
          { error: "Forbidden: payouts:inspect permission required." },
          { status: 403 }
        );
      }
      if (!reference) {
        return NextResponse.json({ error: "Transaction reference is required." }, { status: 400 });
      }
      const { data: payment, error: fetchErr } = await supabaseAdmin
        .from("payments")
        .select("id, user_email, reference, amount, type, status, description, metadata, created_at")
        .eq("reference", reference)
        .eq("type", "withdrawal")
        .maybeSingle();

      if (fetchErr || !payment) {
        return NextResponse.json({ error: `Withdrawal with reference "${reference}" not found.` }, { status: 404 });
      }

      const expiry = getAutoRestoreExpiryDetails(payment, 24);
      const accountNumber = resolveDecryptedAccountNumber(payment);
      const accountLast4 =
        accountNumber.length >= 4
          ? accountNumber.slice(-4)
          : String(payment.metadata?.account_last4 || "");
      const bankCode = String(payment.metadata?.bankCode || payment.metadata?.bank_code || "").trim();

      const gateResult = await evaluateWithdrawalSecurityGate({
        source: "admin_inspect",
        mode: "inspect",
        reference: payment.reference,
        userEmail: String(payment.user_email || "").toLowerCase().trim(),
        grossAmount: Number(payment.amount || 0),
        netAmount: getNetDisburseAmount(payment),
        bankCode,
        accountNumber,
        accountLast4,
        actorEmail: admin.email,
        deferredVerify: payment.metadata?.deferred_verification === true,
      });

      const secMeta = derivePayoutSecurityMeta(payment, 24);
      return NextResponse.json({
        success: true,
        reference: payment.reference,
        decision: gateResult.decision,
        riskScore: gateResult.riskScore,
        reasons: gateResult.reasons,
        code: gateResult.code,
        ledgerVerified: gateResult.ledgerVerified,
        isExpired24h: expiry.expired,
        anchorAt: expiry.anchorAt,
        ageHours: Number((expiry.ageHours || 0).toFixed(2)),
        securityStatus: secMeta.securityStatus,
        gateResult,
      });
    }

    if (action === "restore_expired") {
      if (!hasAdminPermission(postAccess.role, "payouts:restore_expired")) {
        return NextResponse.json(
          { error: "Forbidden: L2 Payout Officer or higher required to restore expired payouts." },
          { status: 403 }
        );
      }
      await monitorCompromisedAdminAction({ adminEmail: admin.email, action, req });
      const sweep = await sweepExpiredWithdrawalsForAutoRestore({
        limit: 100,
        actorEmail: admin.email,
        source: "admin_manual_restore_expired",
      });
      if (sweep.lockUnavailable) {
        return NextResponse.json(
          {
            success: false,
            lockUnavailable: true,
            error:
              "Auto-restore sweep is temporarily unavailable because the distributed lock service (Redis) is offline. Please retry once Redis is healthy.",
          },
          { status: 503, headers: NO_STORE_HEADERS }
        );
      }
      await invalidatePayoutCaches();
      await recordAdminAuditTrail({
        adminEmail: admin.email,
        action: "admin_payout_restore_expired",
        targetType: "payout_batch",
        reason: "Manual trigger to auto-restore expired (>24h) withdrawals",
        newState: {
          checkedCount: sweep.checkedCount,
          restoredCount: sweep.restoredCount,
          settledSuccessCount: sweep.settledSuccessCount,
          keptProcessingCount: sweep.keptProcessingCount,
          errorCount: sweep.errorCount,
        },
        req,
      });

      return NextResponse.json({
        success: true,
        ...sweep,
        message: `Auto-restore sweep complete. Restored: ${sweep.restoredCount}, Settled Success: ${sweep.settledSuccessCount}, Kept Processing (Verify Pending): ${sweep.keptProcessingCount}, Errors: ${sweep.errorCount}.`,
      });
    }

    // Pause, resume, and safe cancel/delete controls are ALWAYS available even during emergency pause
    if (action === "pause_single") {
      if (!hasAdminPermission(postAccess.role, "payouts:retry")) {
        return NextResponse.json(
          { error: "Forbidden: L2 Payout Officer or higher required to pause payouts." },
          { status: 403 }
        );
      }
      await monitorCompromisedAdminAction({ adminEmail: admin.email, action, req });
      return handlePauseSinglePayout({ adminEmail: admin.email, reference, reason, req });
    }

    if (action === "resume_single") {
      if (!hasAdminPermission(postAccess.role, "payouts:retry")) {
        return NextResponse.json(
          { error: "Forbidden: L2 Payout Officer or higher required to resume payouts." },
          { status: 403 }
        );
      }
      await monitorCompromisedAdminAction({ adminEmail: admin.email, action, req });
      return handleResumeSinglePayout({ adminEmail: admin.email, reference, req });
    }

    if (action === "reconcile_single") {
      if (!hasAdminPermission(postAccess.role, "payouts:retry")) {
        return NextResponse.json(
          { error: "Forbidden: L2 Payout Officer or higher required to sync payouts with Kora." },
          { status: 403 }
        );
      }
      await monitorCompromisedAdminAction({ adminEmail: admin.email, action, req });
      return handleReconcileSinglePayout({ adminEmail: admin.email, reference, req });
    }

    if (action === "delete_single") {
      if (!hasAdminPermission(postAccess.role, "payouts:process_batch")) {
        return NextResponse.json(
          { error: "Forbidden: L3 Finance/Risk or L4 Super Admin role required to cancel/delete payouts." },
          { status: 403 }
        );
      }
      await monitorCompromisedAdminAction({ adminEmail: admin.email, action, req });
      return handleDeleteSinglePayout({
        adminEmail: admin.email,
        reference,
        reason,
        isTestMode,
        req,
      });
    }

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
      if (!hasAdminPermission(postAccess.role, "payouts:process_batch")) {
        return NextResponse.json(
          { error: "Forbidden: L3 Finance/Risk or L4 Super Admin role required to process payout batches." },
          { status: 403 }
        );
      }
      await monitorCompromisedAdminAction({ adminEmail: admin.email, action, req });
      return handleProcessAllQueuedPayouts({ adminEmail: admin.email, isTestMode, req });
    }

    if (action === "retry_single") {
      if (!hasAdminPermission(postAccess.role, "payouts:retry")) {
        return NextResponse.json(
          { error: "Forbidden: L2 Payout Officer or higher required to retry payouts." },
          { status: 403 }
        );
      }
      await monitorCompromisedAdminAction({ adminEmail: admin.email, action, req });
      return handleRetrySinglePayout({ adminEmail: admin.email, reference, isTestMode, req });
    }

    if (action === "retry_bulk") {
      if (!hasAdminPermission(postAccess.role, "payouts:process_batch")) {
        return NextResponse.json(
          { error: "Forbidden: L3 Finance/Risk or L4 Super Admin role required for bulk retries." },
          { status: 403 }
        );
      }
      await monitorCompromisedAdminAction({ adminEmail: admin.email, action, req });
      return handleRetryBulkPayouts({ adminEmail: admin.email, references, isTestMode, req });
    }

    return NextResponse.json({ error: "Invalid action" }, { status: 400 });
  } catch (err) {
    console.error("❌ Error in POST /api/admin/payouts:", err);
    return NextResponse.json({ error: "Failed to process admin payout action" }, { status: 500 });
  }
}
