// app/api/cron/process-payouts/route.ts
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  DEFAULT_PAYOUT_FETCH_LIMIT,
  runPayoutDispatchCycle,
} from "@/lib/services/payoutDispatcherService";

function isTimingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function GET(req: NextRequest) {
  return handleCron(req);
}

export async function POST(req: NextRequest) {
  return handleCron(req);
}

async function handleCron(req: NextRequest) {
  // 1. Mandatory timing-safe CRON_SECRET verification
  const authHeader = req.headers.get("authorization") || "";
  const cronSecret = process.env.CRON_SECRET || "";
  if (!cronSecret || !isTimingSafeEqual(authHeader, `Bearer ${cronSecret}`)) {
    console.warn("⚠️ Unauthorized cron trigger attempt.");
    import("@/lib/security/securitySignals")
      .then((m) =>
        m.recordSecuritySignal("cron_unauthorized_probe", {
          req,
          detail: "cron: process-payouts",
        })
      )
      .catch(() => {});
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // 2. Delegate to the shared fenced, rate-limited payout dispatch engine
  // (shared identically with xea-background-worker in lib/workers/lifecycle.ts).
  const result = await runPayoutDispatchCycle({
    source: "cron_auto",
    actorEmail: "SYSTEM_CRON",
    fetchLimit: DEFAULT_PAYOUT_FETCH_LIMIT,
    maxBatchesPerTick: 10,
  });

  if (result.status === "lock_unavailable") {
    return NextResponse.json(
      { error: result.error || "Distributed payout lock unavailable. Retrying on next window." },
      { status: 503 }
    );
  }
  if (result.status === "lock_held") {
    return NextResponse.json({
      success: true,
      message: result.message,
    });
  }
  if (result.status === "paused") {
    return NextResponse.json(
      {
        success: true,
        paused: true,
        message: result.message,
      },
      { status: 503 }
    );
  }
  if (result.status === "security_check_failed") {
    return NextResponse.json(
      { error: result.error || "Failed to verify payout recipient security status." },
      { status: 503 }
    );
  }
  if (result.status === "error") {
    return NextResponse.json(
      { error: result.error || "Cron task failed" },
      { status: result.httpStatus || 500 }
    );
  }

  return NextResponse.json({
    success: true,
    gateway: result.gateway,
    processedCount: result.processedCount,
    failedCount: result.failedCount,
    autoRestoredCount: result.autoRestoredCount,
    blockedBySecurityCount: result.blockedBySecurityCount,
    heldForReviewCount: result.heldForReviewCount,
    heldRestrictedCount: result.heldRestrictedCount,
    reconciliationHoldCount: result.reconciliationHoldCount,
    outOfOrderAlertCount: result.outOfOrderAlertCount,
    rateLimited: result.rateLimited,
    ...(result.backoffMs > 0 ? { backoffMs: result.backoffMs } : {}),
    ...(result.heldCount !== undefined ? { heldCount: result.heldCount } : {}),
    message: result.message,
  });
}
