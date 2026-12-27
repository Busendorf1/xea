// app/api/cron/process-payouts/route.ts
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { KoraService } from "@/lib/payment/kora";
import { extractKoraFee } from "@/lib/payment/koraTypesAndUtils";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { getPaayhPlatformFee } from "@/lib/utils/currency";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { settleWithdrawalByReference } from "@/lib/services/payoutSettlementService";
import { checkEmergencyPause } from "@/lib/security/rateLimiter";
import { isUserAccountFrozen } from "@/lib/security/discrepancyAuditor";
import { consumeWithdrawalClearanceTicket } from "@/lib/security/withdrawalSecurityGate";
import { sweepExpiredWithdrawalsForAutoRestore } from "@/lib/services/payoutAutoRestoreService";
import {
  resolveDecryptedAccountNumber,
  runPreDispatchSecurityGateForPayment,
} from "@/lib/admin/adminPayoutHelpers";

// Kora supports up to 50 payouts per bulk batch; use 45 as a safe threshold.
const BATCH_SIZE = 45;

const RELEASE_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function resolveCanonicalPayoutNetAmount(payment: any, fallbackUserCountry?: string | null): number {
  const rawNet = payment?.metadata?.net_amount;
  if (rawNet !== undefined && rawNet !== null && String(rawNet).trim() !== "") {
    const parsedNet = Number(rawNet);
    if (Number.isFinite(parsedNet) && parsedNet >= 0) {
      return Number(parsedNet.toFixed(2));
    }
  }
  const gross = Number(payment?.amount || 0);
  if (!Number.isFinite(gross) || gross <= 0) return 0;

  const country = payment?.metadata?.user_country ?? payment?.user_country ?? fallbackUserCountry ?? null;
  const rawExplicitFee = payment?.metadata?.transfer_fee ?? payment?.metadata?.fee;
  let totalFee: number;
  if (rawExplicitFee !== undefined && rawExplicitFee !== null && String(rawExplicitFee).trim() !== "") {
    const parsedFee = Number(rawExplicitFee);
    totalFee =
      Number.isFinite(parsedFee) && parsedFee >= 0
        ? parsedFee
        : PayoutProvider.calculateTransferFee(gross, "kora") +
          getPaayhPlatformFee(country).amountNgn;
  } else {
    totalFee =
      PayoutProvider.calculateTransferFee(gross, "kora") +
      getPaayhPlatformFee(country).amountNgn;
  }
  return Math.max(0, Number((gross - totalFee).toFixed(2)));
}

function isTimingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAmbiguousGatewayError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toLowerCase();
  const code = String((err as any)?.code || "").toLowerCase();
  const status = Number((err as any)?.status || (err as any)?.statusCode || 0);
  if (status >= 500 || status === 408 || status === 429) return true;
  if (
    code === "etimedout" ||
    code === "econnreset" ||
    code === "econnrefused" ||
    code === "enotfound" ||
    code === "econnaborted" ||
    code === "und_err_headers_timeout" ||
    code === "und_err_body_timeout"
  ) {
    return true;
  }
  return (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("aborted") ||
    msg.includes("network") ||
    msg.includes("fetch failed") ||
    msg.includes("socket") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504") ||
    msg.includes("bad gateway") ||
    msg.includes("service unavailable") ||
    msg.includes("gateway timeout")
  );
}

function isTerminalAccountError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toLowerCase();
  return (
    msg.includes("invalid account") ||
    msg.includes("account closed") ||
    msg.includes("no such account") ||
    msg.includes("invalid bank") ||
    msg.includes("invalid nuban")
  );
}

export async function GET(req: NextRequest) {
  return handleCron(req);
}

export async function POST(req: NextRequest) {
  return handleCron(req);
}

async function claimPaymentForProcessing(payment: any, batchMeta: Record<string, unknown> = {}): Promise<boolean> {
  const nowIso = new Date().toISOString();
  const { data: claimed, error } = await supabaseAdmin
    .from("payments")
    .update({
      status: "processing",
      metadata: {
        ...(payment.metadata || {}),
        ...batchMeta,
        gateway: "kora",
        claimed_at: nowIso,
        last_dispatch_reference: payment.reference,
      },
    })
    .eq("id", payment.id)
    .in("status", ["pending", "queued"])
    .select("id")
    .maybeSingle();

  if (error || !claimed) {
    return false;
  }
  return true;
}

const RENEW_LOCK_LUA = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("EXPIRE", KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

async function handleCron(req: NextRequest) {
  const lockKey = "REDIS_LOCK:cron:process_payouts";
  const lockOwner = crypto.randomUUID();
  let lockAcquired = false;
  let lockRenewTimer: NodeJS.Timeout | null = null;

  try {
    // 1. Mandatory timing-safe CRON_SECRET verification
    const authHeader = req.headers.get("authorization") || "";
    const cronSecret = process.env.CRON_SECRET || "";
    if (!cronSecret || !isTimingSafeEqual(authHeader, `Bearer ${cronSecret}`)) {
      console.warn("⚠️ Unauthorized cron trigger attempt.");
      import("@/lib/security/securitySignals")
        .then((m) => m.recordSecuritySignal("cron_unauthorized_probe", { req, detail: "cron: process-payouts" }))
        .catch(() => {});
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // 2. Fail-closed Distributed Mutex Lock (TTL 5 minutes) to prevent concurrent double-disbursement
    if (!isRedisReady()) {
      console.error("❌ Payout cron aborted: Redis distributed lock unavailable (fail-closed).");
      return NextResponse.json(
        { error: "Distributed payout lock unavailable. Retrying on next window." },
        { status: 503 }
      );
    }

    try {
      const lockRes = await redisConnection.set(lockKey, lockOwner, "EX", 300, "NX");
      if (!lockRes) {
        console.warn("⚠️ Payout cron skipped: Previous payout batch job is still running.");
        return NextResponse.json({
          success: true,
          message: "Previous payout cron is currently running. Skipping duplicate trigger.",
        });
      }
      lockAcquired = true;
      if (typeof (redisConnection as any).eval === "function") {
        lockRenewTimer = setInterval(() => {
          if (isRedisReady()) {
            (redisConnection as any).eval(RENEW_LOCK_LUA, 1, lockKey, lockOwner, 300).catch(() => {});
          }
        }, 60_000);
        if (typeof lockRenewTimer.unref === "function") lockRenewTimer.unref();
      }
    } catch (redisLockErr) {
      console.error("❌ Distributed cron lock error (fail-closed):", redisLockErr);
      return NextResponse.json(
        { error: "Failed to acquire distributed payout lock." },
        { status: 503 }
      );
    }

    // 2b. Mandatory Emergency Circuit Breaker check (halts automated Kora disbursement during emergency pause)
    const emergencyPause = await checkEmergencyPause();
    if (!emergencyPause.allowed) {
      console.warn("🚨 Payout cron halted: Emergency circuit breaker is active.");
      return NextResponse.json(
        {
          success: true,
          paused: true,
          message: emergencyPause.reason || "Payouts are paused by emergency circuit breaker.",
        },
        { status: 503 }
      );
    }

    // 2c. Auto-restore any withdrawals older than 24h BEFORE fetching candidates for dispatch
    let autoRestoredCount = 0;
    let blockedBySecurityCount = 0;
    let heldForReviewCount = 0;
    try {
      const sweep = await sweepExpiredWithdrawalsForAutoRestore({
        limit: 100,
        actorEmail: "SYSTEM_AUTO_RESTORE",
        source: "cron_auto_restore",
      });
      autoRestoredCount += sweep.restoredCount;
    } catch (sweepErr) {
      console.warn("⚠️ Cron: 24h auto-restore sweep warning:", sweepErr);
    }

    // 3. Fetch bounded pending and queued withdrawals, oldest first (excludes needs_reconciliation rows below)
    const { data: rawPendingPayments, error: fetchErr } = await supabaseAdmin
      .from("payments")
      .select("*")
      .eq("type", "withdrawal")
      .in("status", ["pending", "queued"])
      .order("created_at", { ascending: true })
      .limit(100);

    if (fetchErr) {
      console.error("❌ Cron: Error fetching pending payouts:", fetchErr);
      return NextResponse.json({ error: "Failed to fetch payouts" }, { status: 500 });
    }

    // Never auto-dispatch rows flagged needs_reconciliation OR belonging to banned/suspended/deactivated/security-held/frozen accounts
    const uniqueEmails = Array.from(
      new Set(
        (rawPendingPayments || [])
          .map((r: any) => String(r?.user_email || "").toLowerCase().trim())
          .filter(Boolean)
      )
    );
    const restrictedEmails = new Set<string>();
    const userCountryByEmail = new Map<string, string | null>();
    if (uniqueEmails.length > 0) {
      try {
        const { isMissingTombstoneColumnError, isTombstoneRowActive } = await import(
          "@/lib/security/deactivatedTombstone"
        );
        const userQuery: any = supabaseAdmin
          .from("users")
          ?.select("email, country, ad_account_status, suspended_until, security_hold_until");
        const fetchDeactRows = async () => {
          const deactQuery: any = supabaseAdmin
            .from("deactivated_users")
            ?.select("email, reason, rejoined_at");
          if (!deactQuery || typeof deactQuery.in !== "function") {
            return { data: [], error: null };
          }
          const res = await deactQuery.in("email", uniqueEmails);
          if (res?.error && isMissingTombstoneColumnError(res.error, "rejoined_at")) {
            return await supabaseAdmin
              .from("deactivated_users")
              .select("email, reason")
              .in("email", uniqueEmails);
          }
          return res;
        };

        if (userQuery && typeof userQuery.in === "function") {
          const [{ data: userRows, error: userErr }, deactRes] = await Promise.all([
            userQuery.in("email", uniqueEmails),
            fetchDeactRows(),
          ]);
          const deactRows = deactRes?.data;
          const deactErr = deactRes?.error;
          if (userErr || deactErr) {
            throw userErr || deactErr;
          }
          for (const d of deactRows || []) {
            if (isTombstoneRowActive(d as any)) {
              const em = String((d as any)?.email || "").toLowerCase().trim();
              if (em) restrictedEmails.add(em);
            }
          }
          const nowMs = Date.now();
          for (const u of userRows || []) {
            const em = String((u as any).email || "").toLowerCase().trim();
            if (em && (u as any).country) {
              userCountryByEmail.set(em, String((u as any).country));
            }
            const st = String((u as any).ad_account_status || "").toLowerCase().trim();
            const suspMs = (u as any).suspended_until ? new Date((u as any).suspended_until).getTime() : 0;
            const secHoldMs = (u as any).security_hold_until ? new Date((u as any).security_hold_until).getTime() : 0;
            if (
              st === "banned" ||
              st === "perm_banned" ||
              st === "temp_blocked" ||
              st === "temp_banned" ||
              st === "suspended" ||
              st === "deactivated" ||
              (Number.isFinite(suspMs) && suspMs > nowMs) ||
              (Number.isFinite(secHoldMs) && secHoldMs > nowMs)
            ) {
              restrictedEmails.add(em);
            }
          }
        }
      } catch (acctCheckErr) {
        console.error("❌ Payout cron failed verifying recipient account statuses (fail-closed):", acctCheckErr);
        return NextResponse.json(
          { error: "Failed to verify payout recipient security status." },
          { status: 503 }
        );
      }

      await Promise.all(
        uniqueEmails.map(async (em) => {
          if (restrictedEmails.has(em)) return;
          try {
            const frozen = await isUserAccountFrozen(em);
            if (frozen?.frozen) restrictedEmails.add(em);
          } catch {}
        })
      );
    }

    const pendingPayments: any[] = [];
    let heldRestrictedCount = 0;
    for (const row of rawPendingPayments || []) {
      if (row?.metadata?.admin_paused === true) {
        heldRestrictedCount += 1;
        console.log(`⏸️ Cron: Skipping admin-paused payout ${row.reference}.`);
        continue;
      }
      if (row?.metadata?.needs_reconciliation === true) {
        await supabaseAdmin
          .from("payments")
          .update({ status: "processing" })
          .eq("id", row.id)
          .in("status", ["pending", "queued"]);
        continue;
      }
      const rowEmail = String(row?.user_email || "").toLowerCase().trim();
      if (rowEmail && restrictedEmails.has(rowEmail)) {
        heldRestrictedCount += 1;
        console.warn(`🛡️ Cron: Holding queued payout ${row.reference} for restricted/frozen/security-held account.`);
        continue;
      }
      pendingPayments.push(row);
    }

    if (!pendingPayments || pendingPayments.length === 0) {
      return NextResponse.json({
        success: true,
        autoRestoredCount,
        blockedBySecurityCount,
        heldForReviewCount,
        heldRestrictedCount,
        message: "No pending or queued payouts to process.",
      });
    }

    console.log(`🏦 Cron: Found ${pendingPayments.length} pending/queued payouts. Using gateway: [KORA].`);

    // 4. Pre-flight Kora Float Verification
    let eligiblePayments = pendingPayments;
    try {
      const floatBalance = await KoraService.getNairaBalance();
      const getNetAmt = (p: any) =>
        resolveCanonicalPayoutNetAmount(
          p,
          userCountryByEmail.get(String(p?.user_email || "").toLowerCase().trim())
        );
      const totalPendingNet = pendingPayments.reduce((sum, p) => sum + getNetAmt(p), 0);
      console.log(
        `💰 Kora Available Float: ₦${floatBalance.toLocaleString()} | Required Net: ₦${totalPendingNet.toLocaleString()}`
      );

      if (floatBalance <= 0) {
        console.warn("⚠️ Kora float balance is empty (₦0). Holding all queued withdrawals until merchant funds account.");
        return NextResponse.json({
          success: true,
          autoRestoredCount,
          blockedBySecurityCount,
          heldForReviewCount,
          message: "Disbursement float balance is ₦0. All withdrawal requests held safely in queue.",
          heldCount: pendingPayments.length,
        });
      }

      if (floatBalance < totalPendingNet) {
        console.warn("⚠️ Insufficient Kora float balance to process all payouts. Batching up to available float.");
        let runningTotal = 0;
        eligiblePayments = [];
        for (const payment of pendingPayments) {
          const netAmt = getNetAmt(payment);
          if (runningTotal + netAmt <= floatBalance) {
            runningTotal += netAmt;
            eligiblePayments.push(payment);
          } else {
            console.log(`⏳ Holding payout ${payment.reference} in queue (surpasses available float).`);
          }
        }
      }
    } catch (balErr) {
      console.warn("⚠️ Failed to check Kora float balance before dispatch:", balErr);
    }

    if (eligiblePayments.length === 0) {
      return NextResponse.json({
        success: true,
        autoRestoredCount,
        blockedBySecurityCount,
        heldForReviewCount,
        message: "No payouts eligible within current float limit.",
      });
    }

    // 5. Split eligible payouts into safe chunks (<= 45)
    const chunks: any[][] = [];
    for (let i = 0; i < eligiblePayments.length; i += BATCH_SIZE) {
      chunks.push(eligiblePayments.slice(i, i + BATCH_SIZE));
    }

    let processedCount = 0;
    let failedCount = 0;
    let reconciliationHoldCount = 0;

    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx];
      console.log(`🏦 Cron: Processing batch ${idx + 1}/${chunks.length} containing ${chunk.length} items via KORA.`);

      const validPayouts: any[] = [];
      const paymentUpdates: Promise<any>[] = [];

      for (const payment of chunk) {
        const bankCode = String(payment.metadata?.bankCode || payment.metadata?.bank_code || "").trim();
        const bankName = payment.metadata?.bankName || payment.metadata?.bank_name;
        const decryptedAccountNumber = resolveDecryptedAccountNumber(payment);

        if (!bankCode || !decryptedAccountNumber) {
          console.error(`❌ Cron: Missing or undecryptable bank metadata for payment reference ${payment.reference}`);
          failedCount++;
          paymentUpdates.push(failPayment(payment, "Missing bank details"));
          continue;
        }

        // Run central pre-dispatch security gate (24h expiry, deferred NUBAN resolve, ledger integrity, caps, bans/holds)
        const gateRes = await runPreDispatchSecurityGateForPayment(
          payment,
          "cron_auto",
          "SYSTEM_CRON",
          { skipAutoRestore: false }
        );

        if (gateRes.outcome === "auto_restored") {
          autoRestoredCount++;
          continue;
        }
        if (gateRes.outcome === "settled_success") {
          processedCount++;
          continue;
        }
        if (gateRes.outcome === "kept_processing") {
          reconciliationHoldCount++;
          continue;
        }
        if (gateRes.outcome === "blocked") {
          blockedBySecurityCount++;
          continue;
        }
        if (gateRes.outcome === "hold_review") {
          heldForReviewCount++;
          continue;
        }

        // Atomically transition to 'processing' BEFORE dispatching to Kora (prevents concurrent double-payouts)
        const claimed = await claimPaymentForProcessing(payment, {
          accountName: gateRes.resolvedAccountName,
          security_status: "cleared",
          risk_score: gateRes.riskScore,
          security_checked_at: new Date().toISOString(),
        });
        if (!claimed) {
          console.warn(`⚠️ Cron: Payment ${payment.reference} already claimed by another worker. Skipping.`);
          continue;
        }

        // Cross-check Kora before dispatching any previously attempted or pending payout
        if (
          payment.status === "pending" ||
          Boolean(payment.metadata?.dispatched_at) ||
          Boolean(payment.metadata?.ambiguous_error_at)
        ) {
          try {
            const verifyRef = String(payment.metadata?.last_dispatch_reference || payment.reference).trim() || payment.reference;
            const existingPayout =
              verifyRef === payment.reference
                ? await KoraService.verifyPayout(payment.reference)
                : await KoraService.verifyPayout(verifyRef);
            const existingStatus = String(existingPayout?.status || "").toLowerCase().trim();
            if (existingStatus === "success" || existingStatus === "successful") {
              const actualFee = extractKoraFee(existingPayout?.fee);
              paymentUpdates.push(
                settleWithdrawalByReference(
                  payment.reference,
                  "success",
                  "Reconciled via Kora verifyPayout before dispatch",
                  actualFee !== undefined ? { kora_fee: actualFee, gateway_fee: actualFee } : undefined
                )
              );
              processedCount++;
              continue;
            }
            if (existingStatus === "processing" || existingStatus === "pending") {
              reconciliationHoldCount++;
              paymentUpdates.push(
                updatePaymentStatus(payment.id, "processing", {
                  ...(payment.metadata || {}),
                  needs_reconciliation: true,
                  reconciliation_reason: `Already ${existingStatus} on Kora`,
                })
              );
              continue;
            }
          } catch (verifyErr: any) {
            const vMsg = String(verifyErr?.message || "").toLowerCase();
            if (!vMsg.includes("not found") && !vMsg.includes("404") && !vMsg.includes("does not exist")) {
              reconciliationHoldCount++;
              paymentUpdates.push(
                updatePaymentStatus(payment.id, "processing", {
                  ...(payment.metadata || {}),
                  needs_reconciliation: true,
                  reconciliation_reason: `Pre-dispatch verifyPayout ambiguous: ${verifyErr?.message || "error"}`,
                })
              );
              continue;
            }
          }
        }

        // Consume single-use clearance ticket immediately before queuing for dispatch
        if (gateRes.clearanceTicket) {
          const consumed = await consumeWithdrawalClearanceTicket(gateRes.clearanceTicket, {
            source: "cron_auto",
            reference: payment.reference,
            userEmail: String(payment.user_email || "").toLowerCase().trim(),
            grossAmount: Number(payment.amount || 0),
            netAmount: resolveCanonicalPayoutNetAmount(
              payment,
              userCountryByEmail.get(String(payment?.user_email || "").toLowerCase().trim())
            ),
            bankCode,
            accountLast4: gateRes.accountNumber.slice(-4),
          });
          if (!consumed.valid) {
            blockedBySecurityCount++;
            paymentUpdates.push(
              updatePaymentStatus(payment.id, "queued", {
                ...(payment.metadata || {}),
                security_status: "blocked",
                security_reasons: [consumed.reason || "Clearance ticket invalid or replayed"],
                security_checked_at: new Date().toISOString(),
              })
            );
            continue;
          }
        }

        validPayouts.push({
          id: payment.id,
          reference: payment.reference,
          amount: payment.amount,
          bankCode,
          bankName,
          accountNumber: gateRes.accountNumber,
          accountName: gateRes.resolvedAccountName || "Paayh User",
          customerEmail: payment.user_email,
          user_country:
            userCountryByEmail.get(String(payment?.user_email || "").toLowerCase().trim()) ?? null,
          narration: "Paayh Withdrawal",
          metadata: {
            ...(payment.metadata || {}),
            last_dispatch_reference: payment.reference,
          },
        });
      }

      if (validPayouts.length === 1) {
        const vp = validPayouts[0];
        const netAmount = resolveCanonicalPayoutNetAmount(vp);
        const nowIso = new Date().toISOString();

        try {
          // Persist last_dispatch_reference & dispatched_at BEFORE hitting Kora
          await updatePaymentStatus(vp.id, "processing", {
            ...vp.metadata,
            gateway: "kora",
            last_dispatch_reference: vp.reference,
            dispatched_at: nowIso,
          });

          console.log(
            `🏦 Cron: 1 withdrawal in batch. Dispatching via Kora Single Payout ref=${vp.reference} netAmount=₦${netAmount}`
          );
          const pRes = await KoraService.initiateSinglePayout({
            reference: vp.reference,
            amount: netAmount,
            bankCode: vp.bankCode,
            accountNumber: vp.accountNumber,
            accountName: vp.accountName,
            customerEmail: vp.customerEmail,
            narration: vp.narration,
          });

          if (pRes.status === "success") {
            paymentUpdates.push(
              settleWithdrawalByReference(vp.reference, "success", "Dispatched and settled via Kora Single Payout", {
                gateway: "kora",
                dispatched_at: nowIso,
                last_dispatch_reference: vp.reference,
              })
            );
          } else {
            paymentUpdates.push(
              updatePaymentStatus(vp.id, "processing", {
                ...vp.metadata,
                gateway: "kora",
                dispatched_at: nowIso,
                last_dispatch_reference: vp.reference,
              })
            );
          }
          processedCount++;
        } catch (singleErr: any) {
          console.error(`❌ Cron: Single payout error for ${vp.reference}:`, singleErr?.message);
          if (isAmbiguousGatewayError(singleErr)) {
            // NEVER revert to 'queued' on ambiguous timeout/5xx — hold in 'processing' for reconciliation!
            reconciliationHoldCount++;
            paymentUpdates.push(
              updatePaymentStatus(vp.id, "processing", {
                ...vp.metadata,
                gateway: "kora",
                needs_reconciliation: true,
                reconciliation_reason: singleErr?.message || "Ambiguous gateway timeout during dispatch",
                reconciliation_flagged_at: new Date().toISOString(),
                ambiguous_error_at: vp.metadata?.ambiguous_error_at || new Date().toISOString(),
              })
            );
          } else if (isTerminalAccountError(singleErr)) {
            failedCount++;
            paymentUpdates.push(failPayment(vp, singleErr?.message || "Kora payout terminal account failure"));
          } else {
            paymentUpdates.push(
              updatePaymentStatus(vp.id, "queued", {
                ...vp.metadata,
                gateway: "kora",
                hold_reason: singleErr?.message || "Deterministic pre-dispatch rejection; held for retry",
                held_at: new Date().toISOString(),
                queued_at: vp.metadata?.queued_at || new Date().toISOString(),
              })
            );
          }
        }
      } else if (validPayouts.length >= 2) {
        const batchReference = `kora_batch_${Date.now()}_${idx}`;
        const nowIso = new Date().toISOString();
        try {
          // Persist last_dispatch_reference & batchReference BEFORE calling Kora bulk payout
          await Promise.all(
            validPayouts.map((vp) =>
              updatePaymentStatus(vp.id, "processing", {
                ...vp.metadata,
                gateway: "kora",
                batchReference,
                last_dispatch_reference: vp.reference,
                dispatched_at: nowIso,
              })
            )
          );

          console.log(
            `🏦 Cron: Calling Kora Bulk Payout API for ${validPayouts.length} items (batchRef=${batchReference})`
          );

          // `net_amount` already has the fee deducted; `merchantBearsCost: true` prevents double-deduction.
          await KoraService.initiateBulkPayout({
            batchReference,
            merchantBearsCost: true,
            description: `Paayh Batch Withdrawal Payout #${idx + 1}`,
            payouts: validPayouts.map((vp) => ({
              reference: vp.reference,
              amount: resolveCanonicalPayoutNetAmount(vp),
              bankCode: vp.bankCode,
              accountNumber: vp.accountNumber,
              accountName: vp.accountName,
              customerEmail: vp.customerEmail,
              narration: vp.narration,
            })),
          });

          for (const vp of validPayouts) {
            paymentUpdates.push(
              updatePaymentStatus(vp.id, "processing", {
                ...vp.metadata,
                gateway: "kora",
                batchReference,
                last_dispatch_reference: vp.reference,
                dispatched_at: nowIso,
              })
            );
            processedCount++;
          }
        } catch (bulkErr: any) {
          console.error(`❌ Cron: Kora bulk payout error for batch ${idx + 1}:`, bulkErr?.message || bulkErr);
          const ambiguous = isAmbiguousGatewayError(bulkErr);
          const terminal = isTerminalAccountError(bulkErr);

          for (const vp of validPayouts) {
            if (ambiguous) {
              // Keep status='processing' with needs_reconciliation=true so a timed-out batch is never double-disbursed
              reconciliationHoldCount++;
              paymentUpdates.push(
                updatePaymentStatus(vp.id, "processing", {
                  ...vp.metadata,
                  gateway: "kora",
                  batchReference,
                  needs_reconciliation: true,
                  reconciliation_reason: bulkErr?.message || "Ambiguous gateway timeout during bulk dispatch",
                  reconciliation_flagged_at: new Date().toISOString(),
                  ambiguous_error_at: vp.metadata?.ambiguous_error_at || new Date().toISOString(),
                })
              );
            } else {
              const retries = Number(vp.metadata?.retry_count || 0) + 1;
              if (!terminal && retries < 6) {
                paymentUpdates.push(
                  updatePaymentStatus(vp.id, "queued", {
                    ...vp.metadata,
                    gateway: "kora",
                    retry_count: retries,
                    hold_reason: bulkErr?.message || "Held for next payout window",
                    held_at: new Date().toISOString(),
                    queued_at: vp.metadata?.queued_at || new Date().toISOString(),
                  })
                );
              } else {
                failedCount++;
                paymentUpdates.push(failPayment(vp, bulkErr?.message || "Kora bulk payout terminal failure"));
              }
            }
          }
        }
      }

      await Promise.all(paymentUpdates);
    }

    // 6. Clean up processed references from Redis queue:payouts
    try {
      const queuedItems = await redisConnection.lrange("queue:payouts", 0, -1);
      if (queuedItems && queuedItems.length > 0) {
        const processedRefs = new Set(eligiblePayments.map((p: any) => p.reference));
        const pipe = redisConnection.pipeline();
        for (const itemStr of queuedItems) {
          try {
            const item = JSON.parse(itemStr);
            if (processedRefs.has(item.reference)) {
              pipe.lrem("queue:payouts", 0, itemStr);
            }
          } catch {}
        }
        await pipe.exec();
      }
    } catch (cleanErr) {
      console.warn("⚠️ Redis queue:payouts cleanup warning:", cleanErr);
    }

    console.log(
      `✅ Cron: Completed processing. Processed: ${processedCount}, Failed: ${failedCount}, AutoRestored: ${autoRestoredCount}, Blocked: ${blockedBySecurityCount}, HoldReview: ${heldForReviewCount}, ReconciliationHolds: ${reconciliationHoldCount}`
    );

    return NextResponse.json({
      success: true,
      gateway: "kora",
      processedCount,
      failedCount,
      autoRestoredCount,
      blockedBySecurityCount,
      heldForReviewCount,
      heldRestrictedCount,
      reconciliationHoldCount,
      message: `Completed processing. Processed: ${processedCount}, Failed: ${failedCount}, Auto-Restored: ${autoRestoredCount}`,
    });
  } catch (err: any) {
    console.error("❌ Cron: Unexpected crash in process-payouts:", err);
    return NextResponse.json({ error: "Cron task failed" }, { status: 500 });
  } finally {
    if (lockRenewTimer) {
      clearInterval(lockRenewTimer);
      lockRenewTimer = null;
    }
    if (lockAcquired) {
      if (typeof (redisConnection as any).eval === "function") {
        await (redisConnection as any).eval(RELEASE_LOCK_LUA, 1, lockKey, lockOwner).catch(() => {});
      } else if (typeof (redisConnection as any).get === "function") {
        const cur = await redisConnection.get(lockKey).catch(() => null);
        if (cur === lockOwner) {
          await redisConnection.del(lockKey).catch(() => {});
        }
      }
    }
  }
}

async function failPayment(payment: any, reason: string) {
  try {
    await settleWithdrawalByReference(payment.reference, "failed", reason);
    console.log(`⚠️ Cron: Refunded payment ${payment.reference}`);
  } catch (err) {
    console.error(`❌ Cron: Error refunding payment ${payment.reference}:`, err);
  }
}

async function updatePaymentStatus(id: string, status: string, metadata: any) {
  const { error } = await supabaseAdmin
    .from("payments")
    .update({ status, metadata })
    .eq("id", id);
  if (error) {
    console.error(`❌ Cron: Failed to update payment ${id} status:`, error);
  }
}
