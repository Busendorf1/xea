import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, * as redisModule from "@/lib/redis";
import { runWithFencedDistributedLock } from "@/lib/redis/fencedLock";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";

export const MISSING_BOOST_PAYMENTS_QUEUE_KEY = "reconciliation:missing_boost_payments";
export const MISSING_BOOST_PAYMENTS_LOCK_KEY = "lock:reconcile:missing_boost_payments";

const DEFAULT_MAX_ITEMS = 100;
const HARD_MAX_ITEMS = 500;
const MAX_TRANSIENT_RETRIES = 10;
const LOCK_TTL_MS = 60_000;

export interface MissingBoostPaymentDrainResult {
  skipped: boolean;
  reason?:
    | "redis_unavailable"
    | "queue_empty"
    | "lock_held"
    | "in_flight_local"
    | "acquire_error"
    | "redis_unavailable_lock";
  inspected: number;
  replayed: number;
  deduped: number;
  requeued: number;
  poisoned: number;
  alerted: number;
  remainingEstimate: number;
  lockLost?: boolean;
}

interface NormalizedBoostPaymentPayload {
  reference: string;
  targetId: string;
  userEmail: string;
  amount: number;
  type: "boost_campaign" | "boost_highlight";
  createdAt: string | null;
  retryCount: number;
  rawObject: Record<string, unknown>;
}

const PERMANENT_PG_ERROR_CODES = new Set([
  "22P02", // invalid_text_representation
  "22001", // string_data_right_truncation
  "22003", // numeric_value_out_of_range
  "23502", // not_null_violation
  "23503", // foreign_key_violation
  "23514", // check_violation
  "42703", // undefined_column
  "42804", // datatype_mismatch
]);

function isRedisAvailable(): boolean {
  try {
    const degradedFn = (redisModule as any).isRedisDegradedOrCooldown;
    if (typeof degradedFn === "function" && degradedFn()) {
      return false;
    }
  } catch {}
  try {
    const readyFn = (redisModule as any).isRedisReady;
    if (typeof readyFn === "function") {
      return Boolean(readyFn());
    }
  } catch {}
  return Boolean(redisConnection && (redisConnection as any).status === "ready");
}

function parseMissingBoostPayload(
  raw: string
):
  | { ok: true; value: NormalizedBoostPaymentPayload }
  | { ok: false; reason: string; amountKobo?: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "malformed_json" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "payload_not_object" };
  }

  const obj = parsed as Record<string, unknown>;
  const rawRef = typeof obj.reference === "string" ? obj.reference.trim() : "";
  const rawTargetId =
    typeof obj.targetId === "string" && obj.targetId.trim()
      ? obj.targetId.trim()
      : typeof obj.adId === "string" && obj.adId.trim()
        ? obj.adId.trim()
        : "";
  const rawEmail =
    typeof obj.userEmail === "string" ? obj.userEmail.trim().toLowerCase() : "";
  const hasValidAmountType =
    typeof obj.amount === "number" ||
    (typeof obj.amount === "string" && obj.amount.trim() !== "");
  const rawAmount = hasValidAmountType ? Number(obj.amount) : NaN;
  const rawType = typeof obj.type === "string" ? obj.type.trim() : "";
  const rawRetries = Number(obj._reconcileRetries);
  const retryCount =
    Number.isFinite(rawRetries) && rawRetries >= 0 ? Math.floor(rawRetries) : 0;

  if (!rawRef || rawRef.length > 200) {
    return { ok: false, reason: "invalid_reference" };
  }
  if (!rawTargetId || rawTargetId.length > 128) {
    return { ok: false, reason: "invalid_target_id" };
  }
  if (!rawEmail || rawEmail.length > 320 || !rawEmail.includes("@") || /\s/.test(rawEmail)) {
    return { ok: false, reason: "invalid_user_email" };
  }
  if (!Number.isFinite(rawAmount) || rawAmount < 0) {
    return { ok: false, reason: "invalid_amount" };
  }
  if (rawType !== "boost_campaign" && rawType !== "boost_highlight") {
    return {
      ok: false,
      reason: `unsupported_type:${rawType.slice(0, 40) || "empty"}`,
      amountKobo: Math.round(rawAmount * 100),
    };
  }

  let createdAt: string | null = null;
  if (typeof obj.createdAt === "string" && obj.createdAt.trim()) {
    const parsedMs = Date.parse(obj.createdAt.trim());
    if (Number.isFinite(parsedMs)) {
      createdAt = new Date(parsedMs).toISOString();
    }
  }

  return {
    ok: true,
    value: {
      reference: rawRef,
      targetId: rawTargetId,
      userEmail: rawEmail,
      amount: Math.round(rawAmount * 100) / 100,
      type: rawType,
      createdAt,
      retryCount,
      rawObject: obj,
    },
  };
}

function isTransientMissingUserIdError(userId: string | null, err: unknown): boolean {
  if (userId) return false;
  const code = String((err as { code?: unknown } | null)?.code || "").trim();
  if (code !== "23502") return false;
  const msg = getErrorMessage(err).toLowerCase();
  return msg.includes("user_id");
}

function isPermanentDbError(err: unknown): boolean {
  const code = String((err as { code?: unknown } | null)?.code || "").trim();
  return PERMANENT_PG_ERROR_CODES.has(code);
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  const msg = (err as { message?: unknown } | null)?.message;
  return typeof msg === "string" && msg ? msg : String(err);
}

async function recordReconciliationAlert(
  reason: string,
  detail: string,
  amountKobo = 0
): Promise<boolean> {
  const safeVariance = Number.isFinite(amountKobo) && amountKobo >= 0 ? Math.round(amountKobo) : 0;
  const notes = `[missing_boost_payments] ${reason}: ${detail}`.slice(0, 500);

  console.error(
    JSON.stringify({
      level: "critical",
      event: "missing_boost_payment_reconciliation_alert",
      reason,
      detail: detail.slice(0, 300),
      varianceKobo: safeVariance,
      timestamp: new Date().toISOString(),
    })
  );

  try {
    const { error } = await supabaseAdmin.from("system_reconciliation_logs").insert([
      {
        status: "FLAGGED",
        total_credits_kobo: 0,
        total_debits_kobo: safeVariance,
        variance_kobo: safeVariance,
        notes,
      },
    ]);
    if (error) {
      console.warn(
        "⚠️ Failed to persist missing_boost_payments alert in system_reconciliation_logs:",
        error.message || error
      );
      return false;
    }
    return true;
  } catch (err) {
    console.warn(
      "⚠️ Exception persisting missing_boost_payments alert in system_reconciliation_logs:",
      getErrorMessage(err)
    );
    return false;
  }
}

function buildPaymentRow(
  entry: NormalizedBoostPaymentPayload,
  userId: string | null
): Record<string, unknown> {
  const isHighlight = entry.type === "boost_highlight";
  const shortId = entry.targetId.slice(0, 8);
  const row: Record<string, unknown> = {
    user_email: entry.userEmail,
    ...(userId ? { user_id: userId } : {}),
    reference: entry.reference,
    amount: entry.amount,
    status: "success",
    type: entry.type,
    description: isHighlight
      ? `Non-refundable Boost priority top-up for Highlight #${shortId}`
      : `Non-refundable Boost priority top-up for Ad #${shortId}`,
    metadata: {
      ad_id: entry.targetId,
      ...(isHighlight ? { highlight_id: entry.targetId } : {}),
      type: entry.type,
      is_highlight: isHighlight,
      payment_method: "wallet",
      currency: "NGN",
      non_refundable: true,
      reconciled_from_queue: true,
      reconciled_at: new Date().toISOString(),
    },
  };
  if (entry.createdAt) {
    row.created_at = entry.createdAt;
  }
  return row;
}

async function insertPaymentIdempotently(
  row: Record<string, unknown>,
  reference: string
): Promise<"replayed" | "deduped"> {
  const paymentsTbl: any = supabaseAdmin.from("payments");

  const runUpsert = async (): Promise<{ error: any }> => {
    if (typeof paymentsTbl.upsert === "function") {
      return await paymentsTbl.upsert([row], {
        onConflict: "reference",
        ignoreDuplicates: true,
      });
    }
    return await paymentsTbl.insert([row]);
  };

  const upsertRes = await runUpsert();
  if (!upsertRes?.error) {
    return "replayed";
  }

  const errCode = String(upsertRes.error?.code || "");
  if (errCode === "23505") {
    return "deduped";
  }

  // Post-partition cutover fallback: UNIQUE (reference, created_at) cannot match ON CONFLICT (reference).
  if (errCode === "42P10") {
    const existingRes = await supabaseAdmin
      .from("payments")
      .select("id")
      .eq("reference", reference)
      .maybeSingle();
    if (existingRes?.error) {
      throw existingRes.error;
    }
    if (existingRes?.data?.id) {
      return "deduped";
    }
    const insRes = await supabaseAdmin.from("payments").insert([row]);
    if (!insRes?.error) {
      return "replayed";
    }
    if (String((insRes.error as any)?.code || "") === "23505") {
      return "deduped";
    }
    throw insRes.error;
  }

  throw upsertRes.error;
}

/**
 * Safe, bounded, idempotent consumer for `reconciliation:missing_boost_payments`.
 *
 * - Never modifies wallet balances or double-charges users; strictly replays missing
 *   `public.payments` statement rows after a committed wallet boost debit.
 * - Accepts both Web (`adId`) and Edge (`targetId`) producer payload schemas.
 * - Uses `onConflict: "reference", ignoreDuplicates: true` (plus `23505` / `42P10`
 *   partitioned-table fallback) so replay is strictly idempotent.
 * - Records `FLAGGED` alerts in `system_reconciliation_logs` for malformed,
 *   permanently invalid, or retry-exhausted entries.
 * - Requeues transient DB failures safely via `LPUSH` in a `finally` block so
 *   zero entries are dropped and healthy entries continue draining.
 */
export async function drainMissingBoostPaymentsQueue(options?: {
  maxItems?: number;
}): Promise<MissingBoostPaymentDrainResult> {
  const emptyBase: Omit<MissingBoostPaymentDrainResult, "skipped" | "reason"> = {
    inspected: 0,
    replayed: 0,
    deduped: 0,
    requeued: 0,
    poisoned: 0,
    alerted: 0,
    remainingEstimate: 0,
  };

  if (
    !isRedisAvailable() ||
    typeof (redisConnection as any)?.llen !== "function" ||
    typeof (redisConnection as any)?.rpop !== "function" ||
    typeof (redisConnection as any)?.lpush !== "function"
  ) {
    return { ...emptyBase, skipped: true, reason: "redis_unavailable" };
  }

  const queueLenRaw = await (redisConnection as any)
    .llen(MISSING_BOOST_PAYMENTS_QUEUE_KEY)
    .catch(() => 0);
  const queueLen = Number(queueLenRaw || 0);
  if (!Number.isFinite(queueLen) || queueLen <= 0) {
    return { ...emptyBase, skipped: true, reason: "queue_empty" };
  }

  const rawMax = Number(options?.maxItems);
  const maxItems = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(HARD_MAX_ITEMS, Math.floor(rawMax)))
    : DEFAULT_MAX_ITEMS;

  const lockResult = await runWithFencedDistributedLock(
    MISSING_BOOST_PAYMENTS_LOCK_KEY,
    async (ctx) => {
      let inspected = 0;
      let replayed = 0;
      let deduped = 0;
      let requeued = 0;
      let poisoned = 0;
      let alerted = 0;
      const toRequeue: Array<{ raw: string; reference: string; amountKobo: number }> = [];

      try {
        while (inspected < maxItems && !ctx.isLockLost()) {
          if (!isRedisAvailable()) break;
          const rawEntry = await (redisConnection as any)
            .rpop(MISSING_BOOST_PAYMENTS_QUEUE_KEY)
            .catch(() => null);
          if (rawEntry === null || rawEntry === undefined) break;

          inspected += 1;
          const rawStr = typeof rawEntry === "string" ? rawEntry : String(rawEntry);
          const parsed = parseMissingBoostPayload(rawStr);

          if (!parsed.ok) {
            poisoned += 1;
            const snippet = rawStr.replace(/\s+/g, " ").slice(0, 180);
            if (
              await recordReconciliationAlert(
                parsed.reason,
                `Malformed queue payload: ${snippet}`,
                parsed.amountKobo ?? 0
              )
            ) {
              alerted += 1;
            }
            continue;
          }

          const entry = parsed.value;
          const amountKobo = Math.round(entry.amount * 100);

          let resolvedUserId: string | null = null;
          try {
            resolvedUserId = await resolveUserIdByEmail(entry.userEmail).catch(() => null);
            const row = buildPaymentRow(entry, resolvedUserId);
            const outcome = await insertPaymentIdempotently(row, entry.reference);
            if (outcome === "replayed") {
              replayed += 1;
            } else {
              deduped += 1;
            }
          } catch (dbErr) {
            const errMsg = getErrorMessage(dbErr);
            if (isPermanentDbError(dbErr) && !isTransientMissingUserIdError(resolvedUserId, dbErr)) {
              poisoned += 1;
              if (
                await recordReconciliationAlert(
                  `permanent_db_error:${String((dbErr as any)?.code || "unknown")}`,
                  `ref=${entry.reference} target=${entry.targetId} err=${errMsg}`,
                  amountKobo
                )
              ) {
                alerted += 1;
              }
              continue;
            }

            const nextRetry = entry.retryCount + 1;
            if (nextRetry > MAX_TRANSIENT_RETRIES) {
              poisoned += 1;
              if (
                await recordReconciliationAlert(
                  "max_retries_exceeded",
                  `ref=${entry.reference} target=${entry.targetId} retries=${entry.retryCount} lastErr=${errMsg}`,
                  amountKobo
                )
              ) {
                alerted += 1;
              }
              continue;
            }

            const retryPayload = JSON.stringify({
              ...entry.rawObject,
              reference: entry.reference,
              targetId: entry.targetId,
              userEmail: entry.userEmail,
              amount: entry.amount,
              type: entry.type,
              ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
              _reconcileRetries: nextRetry,
            });
            toRequeue.push({ raw: retryPayload, reference: entry.reference, amountKobo });
          }
        }
      } finally {
        for (const item of toRequeue) {
          try {
            await (redisConnection as any).lpush(MISSING_BOOST_PAYMENTS_QUEUE_KEY, item.raw);
            requeued += 1;
          } catch (requeueErr) {
            poisoned += 1;
            if (
              await recordReconciliationAlert(
                "requeue_failed",
                `ref=${item.reference} err=${getErrorMessage(requeueErr)}`,
                item.amountKobo
              )
            ) {
              alerted += 1;
            }
          }
        }
      }

      const remainingRaw = isRedisAvailable()
        ? await (redisConnection as any)
            .llen(MISSING_BOOST_PAYMENTS_QUEUE_KEY)
            .catch(() => 0)
        : 0;

      return {
        skipped: false,
        inspected,
        replayed,
        deduped,
        requeued,
        poisoned,
        alerted,
        remainingEstimate: Math.max(0, Number(remainingRaw || 0)),
        lockLost: ctx.isLockLost(),
      } satisfies MissingBoostPaymentDrainResult;
    },
    {
      ttlMs: LOCK_TTL_MS,
      failClosedInProd: true,
      eventPrefix: "missing_boost_reconcile",
    }
  );

  if (!lockResult.acquired || !lockResult.value) {
    const reason =
      lockResult.reason === "redis_unavailable"
        ? "redis_unavailable_lock"
        : lockResult.reason || "lock_held";
    return {
      ...emptyBase,
      skipped: true,
      reason,
      remainingEstimate: queueLen,
    };
  }

  return lockResult.value;
}
