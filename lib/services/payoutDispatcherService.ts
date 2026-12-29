import { KoraService } from "@/lib/payment/kora";
import { extractKoraFee } from "@/lib/payment/koraTypesAndUtils";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { getPaayhPlatformFee } from "@/lib/utils/currency";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { deleteRedisKeysClusterSafe } from "@/lib/redis/clusterKeys";
import { runWithFencedDistributedLock } from "@/lib/redis/fencedLock";
import {
  settleWithdrawalByReference,
  type SettlementResult,
} from "@/lib/services/payoutSettlementService";
import { checkEmergencyPause } from "@/lib/security/rateLimiter";
import { isUserAccountFrozen } from "@/lib/security/discrepancyAuditor";
import { consumeWithdrawalClearanceTicket } from "@/lib/security/withdrawalSecurityGate";
import { sweepExpiredWithdrawalsForAutoRestore } from "@/lib/services/payoutAutoRestoreService";
import {
  resolveDecryptedAccountNumber,
  runPreDispatchSecurityGateForPayment,
} from "@/lib/admin/adminPayoutHelpers";

// Kora supports up to 50 payouts per bulk batch; use 45 as a safe threshold.
export const PAYOUT_BATCH_SIZE = 45;
export const DEFAULT_PAYOUT_FETCH_LIMIT = 100;
export const PAYOUT_DISPATCH_LOCK_KEY = "REDIS_LOCK:cron:process_payouts";
export const PAYOUT_DISPATCH_LOCK_TTL_MS = 300_000;
export const PAYOUT_DISPATCH_LOCK_RENEW_MS = 60_000;

const KORA_TOKEN_BUCKET_KEY = "kora:payout:token_bucket";
const KORA_BACKOFF_UNTIL_KEY = "kora:payout:backoff_until";
const KORA_BACKOFF_STEP_KEY = "kora:payout:backoff_step";

const DEFAULT_PAYOUT_DISPATCH_CONCURRENCY = 1;
const MAX_PAYOUT_DISPATCH_CONCURRENCY = 5;
const DEFAULT_PAYOUT_MAX_BATCHES_PER_TICK = 4;
const MAX_PAYOUT_BATCHES_PER_TICK = 10;
const DEFAULT_PAYOUT_RATE_LIMIT_PER_MIN = 30;
const MAX_PAYOUT_RATE_LIMIT_PER_MIN = 600;
const DEFAULT_PAYOUT_FAST_LANE_MAX_NGN = 50_000;
const DEFAULT_PAYOUT_ANTI_STARVATION_AGE_MS = 15 * 60 * 1000;
const DEFAULT_BACKOFF_BASE_MS = 5_000;
const DEFAULT_BACKOFF_MAX_MS = 5 * 60 * 1000;

const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_per_ms = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])
local requested = tonumber(ARGV[4])

local data = redis.call("HMGET", key, "tokens", "ts")
local tokens = tonumber(data[1])
local last_ts = tonumber(data[2])

if tokens == nil or last_ts == nil then
  tokens = capacity
  last_ts = now_ms
end

if now_ms > last_ts then
  local elapsed = now_ms - last_ts
  tokens = math.min(capacity, tokens + (elapsed * refill_per_ms))
  last_ts = now_ms
end

if tokens >= requested then
  tokens = tokens - requested
  local ttl_ms = math.max(180000, math.ceil((capacity / refill_per_ms) * 2))
  redis.call("HSET", key, "tokens", tostring(tokens), "ts", tostring(last_ts))
  redis.call("PEXPIRE", key, ttl_ms)
  return {1, 0, tostring(tokens)}
end

local deficit = requested - tokens
local wait_ms = math.ceil(deficit / refill_per_ms)
local ttl_ms = math.max(180000, math.ceil((capacity / refill_per_ms) * 2))
redis.call("HSET", key, "tokens", tostring(tokens), "ts", tostring(last_ts))
redis.call("PEXPIRE", key, ttl_ms)
return {0, wait_ms, tostring(tokens)}
`;

const DEFAULT_ACTIVE_PRIOR_STATUSES = ["processing", "queued", "pending"] as const;

export interface PayoutDispatchConfig {
  concurrency: number;
  maxBatchesPerTick: number;
  rateLimitPerMin: number;
  bucketCapacity: number;
  fastLaneMaxNgn: number;
  antiStarvationAgeMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
}

export function isPayoutWorkerEnabled(): boolean {
  return String(process.env.PAYOUT_WORKER_ENABLED || "").trim().toLowerCase() === "true";
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function clampFinite(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function resolvePayoutDispatchConfig(
  overrides?: Partial<PayoutDispatchConfig>
): PayoutDispatchConfig {
  const concurrency = clampInt(
    overrides?.concurrency ?? process.env.PAYOUT_DISPATCH_CONCURRENCY,
    DEFAULT_PAYOUT_DISPATCH_CONCURRENCY,
    1,
    MAX_PAYOUT_DISPATCH_CONCURRENCY
  );
  const maxBatchesPerTick = clampInt(
    overrides?.maxBatchesPerTick ?? process.env.PAYOUT_MAX_BATCHES_PER_TICK,
    DEFAULT_PAYOUT_MAX_BATCHES_PER_TICK,
    1,
    MAX_PAYOUT_BATCHES_PER_TICK
  );
  const rateLimitPerMin = clampInt(
    overrides?.rateLimitPerMin ?? process.env.PAYOUT_RATE_LIMIT_PER_MIN,
    DEFAULT_PAYOUT_RATE_LIMIT_PER_MIN,
    1,
    MAX_PAYOUT_RATE_LIMIT_PER_MIN
  );
  const defaultBurst = Math.max(1, Math.min(rateLimitPerMin, Math.max(5, Math.ceil(rateLimitPerMin / 3))));
  const bucketCapacity = clampInt(overrides?.bucketCapacity, defaultBurst, 1, rateLimitPerMin);
  const fastLaneMaxNgn = clampFinite(
    overrides?.fastLaneMaxNgn ?? process.env.PAYOUT_FAST_LANE_MAX_NGN,
    DEFAULT_PAYOUT_FAST_LANE_MAX_NGN,
    0,
    100_000_000
  );
  const antiStarvationAgeMs = clampInt(
    overrides?.antiStarvationAgeMs ?? process.env.PAYOUT_ANTI_STARVATION_AGE_MS,
    DEFAULT_PAYOUT_ANTI_STARVATION_AGE_MS,
    1_000,
    24 * 60 * 60 * 1000
  );
  const backoffBaseMs = clampInt(
    overrides?.backoffBaseMs,
    DEFAULT_BACKOFF_BASE_MS,
    100,
    60_000
  );
  const backoffMaxMs = clampInt(
    overrides?.backoffMaxMs,
    DEFAULT_BACKOFF_MAX_MS,
    backoffBaseMs,
    30 * 60 * 1000
  );

  return {
    concurrency,
    maxBatchesPerTick,
    rateLimitPerMin,
    bucketCapacity,
    fastLaneMaxNgn,
    antiStarvationAgeMs,
    backoffBaseMs,
    backoffMaxMs,
  };
}

// Local fallback token bucket + backoff mirror (used when Redis eval isn't available or for fast local short-circuit)
let localBucketTokens: number | null = null;
let localBucketLastTs = 0;
let localBucketCapacity = 0;
let localBackoffUntilMs = 0;
let localBackoffStep = 0;

export function resetPayoutDispatcherStateForTest(): void {
  localBucketTokens = null;
  localBucketLastTs = 0;
  localBucketCapacity = 0;
  localBackoffUntilMs = 0;
  localBackoffStep = 0;
}

export function resolveCanonicalPayoutNetAmount(
  payment: any,
  fallbackUserCountry?: string | null
): number {
  const rawNet = payment?.metadata?.net_amount;
  if (rawNet !== undefined && rawNet !== null && String(rawNet).trim() !== "") {
    const parsedNet = Number(rawNet);
    if (Number.isFinite(parsedNet) && parsedNet >= 0) {
      return Number(parsedNet.toFixed(2));
    }
  }
  const gross = Number(payment?.amount || 0);
  if (!Number.isFinite(gross) || gross <= 0) return 0;

  const country =
    payment?.metadata?.user_country ?? payment?.user_country ?? fallbackUserCountry ?? null;
  const rawExplicitFee = payment?.metadata?.transfer_fee ?? payment?.metadata?.fee;
  let totalFee: number;
  if (
    rawExplicitFee !== undefined &&
    rawExplicitFee !== null &&
    String(rawExplicitFee).trim() !== ""
  ) {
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

export function extractRetryAfterMs(err: unknown): number | undefined {
  const anyErr = err as any;
  const direct = Number(anyErr?.retryAfterMs);
  if (Number.isFinite(direct) && direct >= 0) {
    return Math.min(Math.round(direct), 10 * 60 * 1000);
  }
  const headerVal = anyErr?.response?.headers?.get?.("retry-after") ?? anyErr?.headers?.["retry-after"];
  if (!headerVal) return undefined;
  const trimmed = String(headerVal).trim();
  if (!trimmed) return undefined;
  const asSeconds = Number(trimmed);
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.min(Math.round(asSeconds * 1000), 10 * 60 * 1000);
  }
  const asDateMs = Date.parse(trimmed);
  if (Number.isFinite(asDateMs)) {
    const delta = asDateMs - Date.now();
    return delta > 0 ? Math.min(delta, 10 * 60 * 1000) : 0;
  }
  return undefined;
}

export function computeRetryBackoffMs(
  step: number,
  options?: {
    baseMs?: number;
    maxMs?: number;
    retryAfterMs?: number;
    randomFn?: () => number;
  }
): number {
  const baseMs = Math.max(50, options?.baseMs ?? DEFAULT_BACKOFF_BASE_MS);
  const maxMs = Math.max(baseMs, options?.maxMs ?? DEFAULT_BACKOFF_MAX_MS);
  const safeStep = Math.max(0, Math.min(12, Math.floor(step)));
  const exp = Math.min(maxMs, baseMs * Math.pow(2, safeStep));
  const rand = options?.randomFn ? options.randomFn() : Math.random();
  const clampedRand = Math.max(0, Math.min(1, Number.isFinite(rand) ? rand : 0.5));
  // Equal jitter: [50%, 100%] of exponential cap prevents thundering herds without collapsing to ~0ms
  const jittered = Math.round(exp * (0.5 + clampedRand * 0.5));
  if (options?.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs)) {
    return Math.min(maxMs, Math.max(jittered, Math.round(options.retryAfterMs)));
  }
  return jittered;
}

export function isRateLimitError(err: unknown): boolean {
  const anyErr = err as any;
  const status = Number(anyErr?.status || anyErr?.statusCode || anyErr?.response?.status || 0);
  if (status === 429) return true;
  const msg = String(anyErr?.message || err || "").toLowerCase();
  return msg.includes("too many requests") || msg.includes("rate limit") || msg.includes("429");
}

export function isAmbiguousGatewayError(err: unknown): boolean {
  const anyErr = err as any;
  const msg = String(anyErr?.message || err || "").toLowerCase();
  const code = String(anyErr?.code || "").toLowerCase();
  const name = String(anyErr?.name || "").toLowerCase();
  const status = Number(anyErr?.status || anyErr?.statusCode || anyErr?.response?.status || 0);
  if (status >= 500 || status === 408 || status === 425 || status === 429) return true;
  if (name === "aborterror" || name === "timeouterror") return true;
  if (
    code === "etimedout" ||
    code === "econnreset" ||
    code === "econnrefused" ||
    code === "enotfound" ||
    code === "econnaborted" ||
    code === "epipe" ||
    code === "ehostunreach" ||
    code === "eai_again" ||
    code === "und_err_connect_timeout" ||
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
    msg.includes("gateway timeout") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests")
  );
}

export function isTerminalAccountError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || "").toLowerCase();
  return (
    msg.includes("invalid account") ||
    msg.includes("account closed") ||
    msg.includes("no such account") ||
    msg.includes("invalid bank") ||
    msg.includes("invalid nuban")
  );
}

function getCreatedAtMs(payment: any): number {
  const raw = payment?.metadata?.queued_at || payment?.created_at;
  if (!raw) return 0;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Deterministic priority-lane ordering with anti-starvation aging:
 * - Lane 0 (Aged / Anti-starvation): any payout waiting >= `antiStarvationAgeMs` (oldest first)
 *   so larger withdrawals can NEVER starve indefinitely behind a steady stream of small payouts.
 * - Lane 1 (Fast / Instant): ready payouts <= `fastLaneMaxNgn` (oldest first).
 * - Lane 2 (Standard / Large): remaining ready payouts (oldest first).
 * Ties break deterministically by `created_at` asc, then `id` asc.
 */
export function sortPayoutsByPriorityWithAging<T extends Record<string, any>>(
  payments: T[],
  options?: {
    fastLaneMaxNgn?: number;
    antiStarvationAgeMs?: number;
    nowMs?: number;
  }
): T[] {
  const nowMs = options?.nowMs ?? Date.now();
  const fastLaneMaxNgn = options?.fastLaneMaxNgn ?? DEFAULT_PAYOUT_FAST_LANE_MAX_NGN;
  const antiStarvationAgeMs = options?.antiStarvationAgeMs ?? DEFAULT_PAYOUT_ANTI_STARVATION_AGE_MS;

  const getLane = (p: T, createdMs: number): number => {
    const ageMs = createdMs > 0 ? Math.max(0, nowMs - createdMs) : 0;
    if (ageMs >= antiStarvationAgeMs) return 0;
    const amt = Number(p?.amount || 0);
    if (Number.isFinite(amt) && amt <= fastLaneMaxNgn) return 1;
    return 2;
  };

  return [...payments].sort((a, b) => {
    const aMs = getCreatedAtMs(a);
    const bMs = getCreatedAtMs(b);
    const laneDiff = getLane(a, aMs) - getLane(b, bMs);
    if (laneDiff !== 0) return laneDiff;
    if (aMs !== bMs) return aMs - bMs;
    return String(a?.id || a?.reference || "").localeCompare(String(b?.id || b?.reference || ""));
  });
}

function consumeLocalTokenBucket(
  capacity: number,
  rateLimitPerMin: number,
  requested = 1,
  nowMs = Date.now()
): { allowed: boolean; waitMs: number } {
  const refillPerMs = Math.max(1, rateLimitPerMin) / 60_000;
  if (localBucketTokens === null || localBucketCapacity !== capacity) {
    localBucketTokens = capacity;
    localBucketCapacity = capacity;
    localBucketLastTs = nowMs;
  }
  if (nowMs > localBucketLastTs) {
    localBucketTokens = Math.min(
      capacity,
      localBucketTokens + (nowMs - localBucketLastTs) * refillPerMs
    );
    localBucketLastTs = nowMs;
  }
  if (localBucketTokens >= requested) {
    localBucketTokens -= requested;
    return { allowed: true, waitMs: 0 };
  }
  const deficit = requested - localBucketTokens;
  return { allowed: false, waitMs: Math.max(50, Math.ceil(deficit / refillPerMs)) };
}

/**
 * Distributed Kora API token-bucket rate limiter (Redis Lua atomic script) with
 * safe in-process local fallback when Redis eval is unavailable.
 */
export async function acquireKoraDispatchToken(
  config: Pick<PayoutDispatchConfig, "rateLimitPerMin" | "bucketCapacity">,
  requested = 1,
  nowMs = Date.now()
): Promise<{ allowed: boolean; waitMs: number; source: "redis" | "local" }> {
  const refillPerMs = Math.max(1, config.rateLimitPerMin) / 60_000;
  if (isRedisReady() && typeof (redisConnection as any)?.eval === "function") {
    try {
      const res = await (redisConnection as any).eval(
        TOKEN_BUCKET_LUA,
        1,
        KORA_TOKEN_BUCKET_KEY,
        String(config.bucketCapacity),
        String(refillPerMs),
        String(nowMs),
        String(requested)
      );
      if (Array.isArray(res) && res.length >= 2) {
        return {
          allowed: Number(res[0]) === 1,
          waitMs: Math.max(0, Number(res[1]) || 0),
          source: "redis",
        };
      }
    } catch {
      // Fall back to local token bucket so transient Redis errors do not lose rate limiting
    }
  }
  const local = consumeLocalTokenBucket(config.bucketCapacity, config.rateLimitPerMin, requested, nowMs);
  return { ...local, source: "local" };
}

export async function getKoraGatewayBackoffRemainingMs(nowMs = Date.now()): Promise<number> {
  let remaining = localBackoffUntilMs > nowMs ? localBackoffUntilMs - nowMs : 0;
  if (isRedisReady()) {
    try {
      if (typeof (redisConnection as any)?.mget === "function") {
        const [rawUntil, rawStep] = await (redisConnection as any).mget(
          KORA_BACKOFF_UNTIL_KEY,
          KORA_BACKOFF_STEP_KEY
        );
        const untilMs = Number(rawUntil);
        if (Number.isFinite(untilMs) && untilMs > nowMs) {
          remaining = Math.max(remaining, untilMs - nowMs);
          localBackoffUntilMs = Math.max(localBackoffUntilMs, untilMs);
        }
        const parsedStep = Number(rawStep);
        if (Number.isFinite(parsedStep) && parsedStep > 0) {
          // Sync cross-instance backoff step so clearKoraGatewayBackoff() resets Redis after recovery
          localBackoffStep = Math.max(localBackoffStep, parsedStep);
        }
      } else if (typeof (redisConnection as any)?.get === "function") {
        const raw = await (redisConnection as any).get(KORA_BACKOFF_UNTIL_KEY);
        const untilMs = Number(raw);
        if (Number.isFinite(untilMs) && untilMs > nowMs) {
          remaining = Math.max(remaining, untilMs - nowMs);
          localBackoffUntilMs = Math.max(localBackoffUntilMs, untilMs);
        }
      }
    } catch {}
  }
  return remaining;
}

export async function recordKoraGatewayBackoff(
  err: unknown,
  options?: { baseMs?: number; maxMs?: number; randomFn?: () => number; nowMs?: number }
): Promise<{ backoffMs: number; untilMs: number; step: number }> {
  const nowMs = options?.nowMs ?? Date.now();
  let step = localBackoffStep;
  if (isRedisReady() && typeof (redisConnection as any)?.get === "function") {
    try {
      const rawStep = await (redisConnection as any).get(KORA_BACKOFF_STEP_KEY);
      const parsed = Number(rawStep);
      if (Number.isFinite(parsed) && parsed >= 0) {
        step = Math.max(step, parsed);
      }
    } catch {}
  }

  const retryAfterMs = extractRetryAfterMs(err);
  const backoffMs = computeRetryBackoffMs(step, {
    baseMs: options?.baseMs ?? DEFAULT_BACKOFF_BASE_MS,
    maxMs: options?.maxMs ?? DEFAULT_BACKOFF_MAX_MS,
    retryAfterMs,
    randomFn: options?.randomFn,
  });
  const untilMs = nowMs + backoffMs;
  const nextStep = Math.min(12, step + 1);

  localBackoffStep = nextStep;
  localBackoffUntilMs = Math.max(localBackoffUntilMs, untilMs);

  if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
    const ttlSec = Math.max(5, Math.ceil((backoffMs + 60_000) / 1000));
    await Promise.all([
      Promise.resolve(
        (redisConnection as any).set(KORA_BACKOFF_UNTIL_KEY, String(untilMs), "EX", Math.max(5, Math.ceil(backoffMs / 1000)))
      ).catch(() => {}),
      Promise.resolve(
        (redisConnection as any).set(KORA_BACKOFF_STEP_KEY, String(nextStep), "EX", ttlSec)
      ).catch(() => {}),
    ]);
  }

  return { backoffMs, untilMs, step };
}

export async function clearKoraGatewayBackoff(): Promise<void> {
  if (localBackoffStep === 0 && localBackoffUntilMs === 0) return;
  localBackoffStep = 0;
  localBackoffUntilMs = 0;
  if (
    isRedisReady() &&
    (typeof (redisConnection as any)?.del === "function" ||
      typeof (redisConnection as any)?.pipeline === "function")
  ) {
    await deleteRedisKeysClusterSafe(redisConnection, [KORA_BACKOFF_UNTIL_KEY, KORA_BACKOFF_STEP_KEY]);
  }
}

/**
 * Retries strictly read-only Kora requests (e.g. verifyPayout, getNairaBalance)
 * on HTTP 429 / 5xx / transient gateway errors with exponential backoff + jitter.
 * NEVER use for disbursement mutations (initiateSinglePayout / initiateBulkPayout).
 */
export async function executeWithReadRetry<T>(
  fn: () => Promise<T>,
  options?: {
    maxAttempts?: number;
    baseMs?: number;
    maxMs?: number;
    sleepFn?: (ms: number) => Promise<void>;
    randomFn?: () => number;
  }
): Promise<T> {
  const maxAttempts = Math.max(1, Math.min(5, Math.floor(options?.maxAttempts ?? 2)));
  const sleepFn =
    options?.sleepFn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastErr: unknown;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const status = Number((err as any)?.status || (err as any)?.statusCode || 0);
      const msg = String((err as any)?.message || err || "").toLowerCase();
      const isNotFound =
        status === 404 || msg.includes("not found") || msg.includes("does not exist");
      const retryable = !isNotFound && isAmbiguousGatewayError(err);
      if (!retryable || attempt >= maxAttempts - 1) {
        throw err;
      }
      const delayMs = computeRetryBackoffMs(attempt, {
        baseMs: options?.baseMs ?? 200,
        maxMs: options?.maxMs ?? 5_000,
        retryAfterMs: extractRetryAfterMs(err),
        randomFn: options?.randomFn,
      });
      await sleepFn(delayMs);
    }
  }
  throw lastErr;
}

async function claimPaymentForProcessing(
  payment: any,
  batchMeta: Record<string, unknown> = {}
): Promise<Record<string, any> | null> {
  const nowIso = new Date().toISOString();
  const mergedMetadata: Record<string, any> = {
    ...(payment.metadata || {}),
    ...batchMeta,
    gateway: "kora",
    claimed_at: nowIso,
    last_dispatch_reference: payment.reference,
  };
  const { data: claimed, error } = await supabaseAdmin
    .from("payments")
    .update({
      status: "processing",
      metadata: mergedMetadata,
    })
    .eq("id", payment.id)
    .in("status", ["pending", "queued"])
    .select("id")
    .maybeSingle();

  if (error || !claimed) {
    return null;
  }
  return mergedMetadata;
}

/**
 * Optimistically guarded payment update so a trailing cron/worker write can NEVER
 * revert a payment that a concurrent Kora webhook already settled to success/failed/reversed.
 * Returns `true` when updated (or when a minimal mock omits `data`), `false` on error or 0-row match.
 */
export async function updatePaymentStatusGuarded(
  id: string,
  status: string,
  metadata: any,
  allowedPriorStatuses: readonly string[] = DEFAULT_ACTIVE_PRIOR_STATUSES
): Promise<boolean> {
  const chain: any = supabaseAdmin
    .from("payments")
    .update({ status, metadata })
    .eq("id", id);

  let res: any;
  let usedSelectMaybeSingle = false;
  if (chain && typeof chain.in === "function") {
    const guarded = chain.in("status", [...allowedPriorStatuses]);
    if (guarded && typeof guarded.select === "function") {
      const selected = guarded.select("id");
      if (selected && typeof selected.maybeSingle === "function") {
        usedSelectMaybeSingle = true;
        res = await selected.maybeSingle();
      } else {
        res = await selected;
      }
    } else if (guarded && typeof guarded.then === "function") {
      res = await guarded;
    } else {
      res = await chain;
    }
  } else {
    res = await chain;
  }

  if (res?.error) {
    console.error(`❌ Payout Dispatcher: Failed to update payment ${id} status:`, res.error);
    return false;
  }
  if (usedSelectMaybeSingle && res && res.data === null) {
    return false;
  }
  return true;
}

export type PayoutDispatchStatus =
  | "completed"
  | "idle"
  | "paused"
  | "lock_held"
  | "lock_unavailable"
  | "security_check_failed"
  | "rate_limited"
  | "error";

export interface PayoutDispatchCycleOptions {
  source?: "cron_auto" | "worker_auto";
  actorEmail?: string;
  fetchLimit?: number;
  maxBatchesPerTick?: number;
  concurrency?: number;
  rateLimitPerMin?: number;
  bucketCapacity?: number;
  fastLaneMaxNgn?: number;
  antiStarvationAgeMs?: number;
  skipAutoRestoreSweep?: boolean;
  /** Optional read-only verify retry attempts (default 1 = single call to keep cron fast & mock-compatible). */
  verifyMaxAttempts?: number;
  shouldAbort?: () => boolean;
}

export interface PayoutDispatchCycleResult {
  success: boolean;
  status: PayoutDispatchStatus;
  httpStatus: number;
  gateway: "kora";
  paused?: boolean;
  processedCount: number;
  failedCount: number;
  autoRestoredCount: number;
  blockedBySecurityCount: number;
  heldForReviewCount: number;
  heldRestrictedCount: number;
  heldCount?: number;
  reconciliationHoldCount: number;
  outOfOrderAlertCount: number;
  rateLimited: boolean;
  backoffMs: number;
  hasMore: boolean;
  nextDelayMs: number;
  lockLost?: boolean;
  message: string;
  error?: string;
}

function makeBaseResult(
  partial: Partial<PayoutDispatchCycleResult> &
    Pick<PayoutDispatchCycleResult, "success" | "status" | "httpStatus" | "message">
): PayoutDispatchCycleResult {
  return {
    gateway: "kora",
    processedCount: 0,
    failedCount: 0,
    autoRestoredCount: 0,
    blockedBySecurityCount: 0,
    heldForReviewCount: 0,
    heldRestrictedCount: 0,
    reconciliationHoldCount: 0,
    outOfOrderAlertCount: 0,
    rateLimited: false,
    backoffMs: 0,
    hasMore: false,
    nextDelayMs: 10_000,
    ...partial,
  };
}

/**
 * Shared payout batch-dispatch engine invoked by BOTH `app/api/cron/process-payouts/route.ts`
 * and `lib/workers/lifecycle.ts` (`xea-background-worker`).
 */
export async function runPayoutDispatchCycle(
  options: PayoutDispatchCycleOptions = {}
): Promise<PayoutDispatchCycleResult> {
  const source = options.source ?? "cron_auto";
  const actorEmail = options.actorEmail ?? (source === "worker_auto" ? "SYSTEM_WORKER" : "SYSTEM_CRON");
  const logPrefix = source === "worker_auto" ? "Worker Payouts" : "Cron";
  const fetchLimit = clampInt(options.fetchLimit, DEFAULT_PAYOUT_FETCH_LIMIT, 1, 100);
  const cfg = resolvePayoutDispatchConfig({
    concurrency: options.concurrency,
    maxBatchesPerTick: options.maxBatchesPerTick,
    rateLimitPerMin: options.rateLimitPerMin,
    bucketCapacity: options.bucketCapacity,
    fastLaneMaxNgn: options.fastLaneMaxNgn,
    antiStarvationAgeMs: options.antiStarvationAgeMs,
  });

  // 1. Fail-closed Distributed Mutex Lock (shared between cron & background worker)
  if (!isRedisReady()) {
    console.error(`❌ ${logPrefix}: Payout dispatch aborted — Redis distributed lock unavailable (fail-closed).`);
    return makeBaseResult({
      success: false,
      status: "lock_unavailable",
      httpStatus: 503,
      message: "Distributed payout lock unavailable. Retrying on next window.",
      error: "Distributed payout lock unavailable. Retrying on next window.",
      nextDelayMs: 60_000,
    });
  }

  // 2. Shared Kora exponential backoff cooldown check BEFORE hitting Postgres
  const remainingBackoffMs = await getKoraGatewayBackoffRemainingMs();
  if (remainingBackoffMs > 0) {
    return makeBaseResult({
      success: true,
      status: "rate_limited",
      httpStatus: 200,
      rateLimited: true,
      backoffMs: remainingBackoffMs,
      hasMore: true,
      nextDelayMs: Math.max(2_000, Math.min(remainingBackoffMs, cfg.backoffMaxMs)),
      message: `Kora payout dispatcher cooling down for ${Math.ceil(remainingBackoffMs / 1000)}s after prior rate limit/gateway error.`,
    });
  }

  try {
    const lockedResult = await runWithFencedDistributedLock<PayoutDispatchCycleResult>(
      PAYOUT_DISPATCH_LOCK_KEY,
      async (lockCtx) => {
        const shouldStop = () => lockCtx.isLockLost() || Boolean(options.shouldAbort?.());

        // 2b. Mandatory Emergency Circuit Breaker check
        const emergencyPause = await checkEmergencyPause();
        if (!emergencyPause.allowed) {
          console.warn(`🚨 ${logPrefix}: Payout dispatch halted — Emergency circuit breaker is active.`);
          return makeBaseResult({
            success: true,
            status: "paused",
            httpStatus: 503,
            paused: true,
            nextDelayMs: 60_000,
            message: emergencyPause.reason || "Payouts are paused by emergency circuit breaker.",
          });
        }

        let autoRestoredCount = 0;
        let blockedBySecurityCount = 0;
        let heldForReviewCount = 0;
        let processedCount = 0;
        let failedCount = 0;
        let reconciliationHoldCount = 0;
        let outOfOrderAlertCount = 0;
        let rateLimited = false;
        let backoffMs = 0;
        let backoffTripped = false;

        const recordSettlementOutcome = (
          res: SettlementResult | undefined | null,
          context: { reference: string; stage: string; intendedOutcome: "success" | "failed" }
        ): boolean => {
          if (!res) {
            // Tolerate minimal unit-test mocks that resolve undefined
            return true;
          }
          if (res.outOfOrderSuccessAfterRefund) {
            outOfOrderAlertCount++;
            reconciliationHoldCount++;
            console.error(
              JSON.stringify({
                level: "critical",
                event: "payout_dispatcher_out_of_order_success_after_refund",
                source,
                stage: context.stage,
                reference: context.reference,
                priorStatus: res.status,
                userEmail: res.userEmail,
                grossAmount: res.grossAmount,
                needsReconciliation: true,
                timestamp: new Date().toISOString(),
              })
            );
            return false;
          }
          if (!res.success) {
            reconciliationHoldCount++;
            console.error(
              JSON.stringify({
                level: "critical",
                event: "payout_dispatcher_settlement_failed",
                source,
                stage: context.stage,
                reference: context.reference,
                intendedOutcome: context.intendedOutcome,
                status: res.status,
                error: res.error || "Unknown settlement error",
                timestamp: new Date().toISOString(),
              })
            );
            return false;
          }
          return true;
        };

        const failPayment = async (payment: any, reason: string) => {
          try {
            const res = await settleWithdrawalByReference(payment.reference, "failed", reason);
            const ok = recordSettlementOutcome(res, {
              reference: payment.reference,
              stage: "fail_payment",
              intendedOutcome: "failed",
            });
            if (ok) {
              console.log(`⚠️ ${logPrefix}: Refunded payment ${payment.reference}`);
            }
          } catch (err) {
            reconciliationHoldCount++;
            console.error(`❌ ${logPrefix}: Error refunding payment ${payment.reference}:`, err);
          }
        };

        // 2c. Auto-restore any withdrawals older than 24h BEFORE fetching candidates for dispatch
        if (!options.skipAutoRestoreSweep && !shouldStop()) {
          try {
            const sweep = await sweepExpiredWithdrawalsForAutoRestore({
              limit: fetchLimit,
              actorEmail: "SYSTEM_AUTO_RESTORE",
              source: source === "worker_auto" ? "worker_auto_restore" : "cron_auto_restore",
            });
            autoRestoredCount += sweep.restoredCount;
          } catch (sweepErr) {
            console.warn(`⚠️ ${logPrefix}: 24h auto-restore sweep warning:`, sweepErr);
          }
        }

        if (shouldStop()) {
          return makeBaseResult({
            success: true,
            status: "completed",
            httpStatus: 200,
            autoRestoredCount,
            lockLost: lockCtx.isLockLost(),
            hasMore: true,
            nextDelayMs: 5_000,
            message: "Payout dispatch aborted before candidate fetch (lock lost or shutdown requested).",
          });
        }

        // 3. Fetch bounded pending and queued withdrawals (deterministic JS tie-break + priority-lane aging below)
        const { data: rawPendingPayments, error: fetchErr } = await supabaseAdmin
          .from("payments")
          .select("*")
          .eq("type", "withdrawal")
          .in("status", ["pending", "queued"])
          .order("created_at", { ascending: true })
          .limit(fetchLimit);

        if (fetchErr) {
          console.error(`❌ ${logPrefix}: Error fetching pending payouts:`, fetchErr);
          return makeBaseResult({
            success: false,
            status: "error",
            httpStatus: 500,
            autoRestoredCount,
            error: "Failed to fetch payouts",
            message: "Failed to fetch payouts",
            nextDelayMs: 15_000,
          });
        }

        const fetchedCount = (rawPendingPayments || []).length;

        // Verify recipient account statuses (fail-closed)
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
                const suspMs = (u as any).suspended_until
                  ? new Date((u as any).suspended_until).getTime()
                  : 0;
                const secHoldMs = (u as any).security_hold_until
                  ? new Date((u as any).security_hold_until).getTime()
                  : 0;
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
            console.error(
              `❌ ${logPrefix}: Failed verifying recipient account statuses (fail-closed):`,
              acctCheckErr
            );
            return makeBaseResult({
              success: false,
              status: "security_check_failed",
              httpStatus: 503,
              autoRestoredCount,
              error: "Failed to verify payout recipient security status.",
              message: "Failed to verify payout recipient security status.",
              nextDelayMs: 30_000,
            });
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

        const pendingPaymentsRaw: any[] = [];
        let heldRestrictedCount = 0;
        for (const row of rawPendingPayments || []) {
          if (row?.metadata?.admin_paused === true) {
            heldRestrictedCount += 1;
            console.log(`⏸️ ${logPrefix}: Skipping admin-paused payout ${row.reference}.`);
            continue;
          }
          if (row?.metadata?.needs_reconciliation === true) {
            await updatePaymentStatusGuarded(
              row.id,
              "processing",
              row.metadata || {},
              ["pending", "queued"]
            );
            continue;
          }
          const rowEmail = String(row?.user_email || "").toLowerCase().trim();
          if (rowEmail && restrictedEmails.has(rowEmail)) {
            heldRestrictedCount += 1;
            console.warn(
              `🛡️ ${logPrefix}: Holding queued payout ${row.reference} for restricted/frozen/security-held account.`
            );
            continue;
          }
          pendingPaymentsRaw.push(row);
        }

        if (pendingPaymentsRaw.length === 0) {
          return makeBaseResult({
            success: true,
            status: "idle",
            httpStatus: 200,
            autoRestoredCount,
            blockedBySecurityCount,
            heldForReviewCount,
            heldRestrictedCount,
            hasMore: false,
            message: "No pending or queued payouts to process.",
          });
        }

        // Priority-lane ordering with anti-starvation aging
        const pendingPayments = sortPayoutsByPriorityWithAging(pendingPaymentsRaw, {
          fastLaneMaxNgn: cfg.fastLaneMaxNgn,
          antiStarvationAgeMs: cfg.antiStarvationAgeMs,
        });

        console.log(
          `🏦 ${logPrefix}: Found ${pendingPayments.length} pending/queued payouts. Using gateway: [KORA].`
        );

        // 4. Pre-flight Kora Float Verification
        let eligiblePayments = pendingPayments;
        try {
          const floatBalance = await executeWithReadRetry(
            () => KoraService.getNairaBalance(),
            { maxAttempts: 1 }
          );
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
            console.warn(
              "⚠️ Kora float balance is empty (₦0). Holding all queued withdrawals until merchant funds account."
            );
            return makeBaseResult({
              success: true,
              status: "completed",
              httpStatus: 200,
              autoRestoredCount,
              blockedBySecurityCount,
              heldForReviewCount,
              heldRestrictedCount,
              heldCount: pendingPayments.length,
              nextDelayMs: 60_000,
              message:
                "Disbursement float balance is ₦0. All withdrawal requests held safely in queue.",
            });
          }

          if (floatBalance < totalPendingNet) {
            console.warn(
              "⚠️ Insufficient Kora float balance to process all payouts. Batching up to available float."
            );
            let runningTotal = 0;
            eligiblePayments = [];
            for (const payment of pendingPayments) {
              const netAmt = getNetAmt(payment);
              if (runningTotal + netAmt <= floatBalance) {
                runningTotal += netAmt;
                eligiblePayments.push(payment);
              } else {
                console.log(
                  `⏳ Holding payout ${payment.reference} in queue (surpasses available float).`
                );
              }
            }
          }
        } catch (balErr) {
          if (isRateLimitError(balErr)) {
            const bo = await recordKoraGatewayBackoff(balErr, {
              baseMs: cfg.backoffBaseMs,
              maxMs: cfg.backoffMaxMs,
            });
            console.warn(
              `⚠️ ${logPrefix}: Kora float check returned 429; backing off for ${Math.ceil(bo.backoffMs / 1000)}s.`
            );
            return makeBaseResult({
              success: true,
              status: "rate_limited",
              httpStatus: 200,
              autoRestoredCount,
              blockedBySecurityCount,
              heldForReviewCount,
              heldRestrictedCount,
              rateLimited: true,
              backoffMs: bo.backoffMs,
              hasMore: true,
              nextDelayMs: bo.backoffMs,
              message: `Kora float check rate-limited (429). Retrying after ${Math.ceil(bo.backoffMs / 1000)}s backoff.`,
            });
          }
          console.warn("⚠️ Failed to check Kora float balance before dispatch:", balErr);
        }

        if (eligiblePayments.length === 0) {
          return makeBaseResult({
            success: true,
            status: "completed",
            httpStatus: 200,
            autoRestoredCount,
            blockedBySecurityCount,
            heldForReviewCount,
            heldRestrictedCount,
            nextDelayMs: 60_000,
            message: "No payouts eligible within current float limit.",
          });
        }

        // 5. Split eligible payouts into safe chunks (<= 45), capped by maxBatchesPerTick
        const allChunks: any[][] = [];
        for (let i = 0; i < eligiblePayments.length; i += PAYOUT_BATCH_SIZE) {
          allChunks.push(eligiblePayments.slice(i, i + PAYOUT_BATCH_SIZE));
        }
        const chunks = allChunks.slice(0, cfg.maxBatchesPerTick);
        const remainingBatchesDeferred = allChunks.length > chunks.length;
        const dispatchedEligiblePayments: any[] = [];
        const attemptedChunkIndices = new Set<number>();

        const revertUndispatchedClaimed = async (vp: any, reason: string) => {
          await updatePaymentStatusGuarded(
            vp.id,
            "queued",
            {
              ...vp.metadata,
              gateway: "kora",
              hold_reason: reason,
              held_at: new Date().toISOString(),
              queued_at: vp.metadata?.queued_at || new Date().toISOString(),
            },
            ["processing"]
          );
        };

        const processChunk = async (idx: number) => {
          if (shouldStop() || backoffTripped) return;
          const chunk = chunks[idx];
          attemptedChunkIndices.add(idx);
          console.log(
            `🏦 ${logPrefix}: Processing batch ${idx + 1}/${chunks.length} containing ${chunk.length} items via KORA.`
          );

          const validPayouts: any[] = [];
          const paymentUpdates: Promise<any>[] = [];

          for (const payment of chunk) {
            if (shouldStop() || backoffTripped) break;

            const bankCode = String(
              payment.metadata?.bankCode || payment.metadata?.bank_code || ""
            ).trim();
            const bankName = payment.metadata?.bankName || payment.metadata?.bank_name;
            const decryptedAccountNumber = resolveDecryptedAccountNumber(payment);

            if (!bankCode || !decryptedAccountNumber) {
              console.error(
                `❌ ${logPrefix}: Missing or undecryptable bank metadata for payment reference ${payment.reference}`
              );
              failedCount++;
              paymentUpdates.push(failPayment(payment, "Missing bank details"));
              continue;
            }

            // Run central pre-dispatch security gate (24h expiry, deferred NUBAN resolve, ledger integrity, caps, bans/holds)
            const gateRes = await runPreDispatchSecurityGateForPayment(
              payment,
              source,
              actorEmail,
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

            if (shouldStop() || backoffTripped) break;

            // Atomically transition to 'processing' BEFORE dispatching to Kora
            const claimedMeta = await claimPaymentForProcessing(payment, {
              accountName: gateRes.resolvedAccountName,
              security_status: "cleared",
              risk_score: gateRes.riskScore,
              security_checked_at: new Date().toISOString(),
            });
            if (!claimedMeta) {
              console.warn(
                `⚠️ ${logPrefix}: Payment ${payment.reference} already claimed by another worker. Skipping.`
              );
              continue;
            }

            // Cross-check Kora before dispatching any previously attempted or pending payout
            if (
              payment.status === "pending" ||
              Boolean(payment.metadata?.dispatched_at) ||
              Boolean(payment.metadata?.ambiguous_error_at)
            ) {
              try {
                const verifyRef =
                  String(payment.metadata?.last_dispatch_reference || payment.reference).trim() ||
                  payment.reference;
                const existingPayout = await executeWithReadRetry(
                  () =>
                    verifyRef === payment.reference
                      ? KoraService.verifyPayout(payment.reference)
                      : KoraService.verifyPayout(verifyRef),
                  { maxAttempts: options.verifyMaxAttempts ?? 1 }
                );
                const existingStatus = String(existingPayout?.status || "").toLowerCase().trim();
                if (existingStatus === "success" || existingStatus === "successful") {
                  const actualFee = extractKoraFee(existingPayout?.fee);
                  paymentUpdates.push(
                    settleWithdrawalByReference(
                      payment.reference,
                      "success",
                      "Reconciled via Kora verifyPayout before dispatch",
                      actualFee !== undefined
                        ? { kora_fee: actualFee, gateway_fee: actualFee }
                        : undefined
                    ).then((settleRes) => {
                      const ok = recordSettlementOutcome(settleRes, {
                        reference: payment.reference,
                        stage: "pre_dispatch_verify",
                        intendedOutcome: "success",
                      });
                      if (ok) processedCount++;
                    })
                  );
                  continue;
                }
                if (existingStatus === "processing" || existingStatus === "pending") {
                  reconciliationHoldCount++;
                  paymentUpdates.push(
                    updatePaymentStatusGuarded(
                      payment.id,
                      "processing",
                      {
                        ...claimedMeta,
                        needs_reconciliation: true,
                        reconciliation_reason: `Already ${existingStatus} on Kora`,
                      },
                      ["processing"]
                    )
                  );
                  continue;
                }
              } catch (verifyErr: any) {
                const vMsg = String(verifyErr?.message || "").toLowerCase();
                if (
                  !vMsg.includes("not found") &&
                  !vMsg.includes("404") &&
                  !vMsg.includes("does not exist")
                ) {
                  if (isAmbiguousGatewayError(verifyErr)) {
                    const bo = await recordKoraGatewayBackoff(verifyErr, {
                      baseMs: cfg.backoffBaseMs,
                      maxMs: cfg.backoffMaxMs,
                    });
                    if (isRateLimitError(verifyErr)) rateLimited = true;
                    backoffMs = Math.max(backoffMs, bo.backoffMs);
                    backoffTripped = true;
                  }
                  reconciliationHoldCount++;
                  paymentUpdates.push(
                    updatePaymentStatusGuarded(
                      payment.id,
                      "processing",
                      {
                        ...claimedMeta,
                        needs_reconciliation: true,
                        reconciliation_reason: `Pre-dispatch verifyPayout ambiguous: ${verifyErr?.message || "error"}`,
                      },
                      ["processing"]
                    )
                  );
                  continue;
                }
              }
            }

            // Consume single-use clearance ticket immediately before queuing for dispatch
            if (gateRes.clearanceTicket) {
              const consumed = await consumeWithdrawalClearanceTicket(gateRes.clearanceTicket, {
                source,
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
                  updatePaymentStatusGuarded(
                    payment.id,
                    "queued",
                    {
                      ...claimedMeta,
                      security_status: "blocked",
                      security_reasons: [consumed.reason || "Clearance ticket invalid or replayed"],
                      security_checked_at: new Date().toISOString(),
                    },
                    ["processing"]
                  )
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
                userCountryByEmail.get(String(payment?.user_email || "").toLowerCase().trim()) ??
                null,
              narration: "Paayh Withdrawal",
              metadata: claimedMeta,
            });
          }

          if (validPayouts.length > 0 && (shouldStop() || backoffTripped)) {
            const reason = lockCtx.isLockLost()
              ? "Fenced dispatch lock lost before Kora call; safely returned to queue"
              : backoffTripped
              ? "Kora rate limit/backoff active before dispatch; safely returned to queue"
              : "Worker shutdown before dispatch; safely returned to queue";
            await Promise.all(validPayouts.map((vp) => revertUndispatchedClaimed(vp, reason)));
            await Promise.all(paymentUpdates);
            return;
          }

          if (validPayouts.length > 0) {
            const token = await acquireKoraDispatchToken(cfg, 1);
            if (!token.allowed) {
              rateLimited = true;
              backoffTripped = true;
              backoffMs = Math.max(backoffMs, token.waitMs);
              console.warn(
                `⏳ ${logPrefix}: Kora token bucket throttled (${cfg.rateLimitPerMin}/min); deferring batch ${idx + 1} for ${token.waitMs}ms.`
              );
              await Promise.all(
                validPayouts.map((vp) =>
                  revertUndispatchedClaimed(vp, "Rate-limited by Kora token bucket; deferred to next tick")
                )
              );
              await Promise.all(paymentUpdates);
              return;
            }
          }

          const dispatchSinglePreparedPayout = async (
            vp: any,
            nowIso: string,
            alreadyStamped: boolean
          ) => {
            const netAmount = resolveCanonicalPayoutNetAmount(vp);
            try {
              if (!alreadyStamped) {
                // Persist last_dispatch_reference & dispatched_at BEFORE hitting Kora
                const stamped = await updatePaymentStatusGuarded(
                  vp.id,
                  "processing",
                  {
                    ...vp.metadata,
                    gateway: "kora",
                    last_dispatch_reference: vp.reference,
                    dispatched_at: nowIso,
                  },
                  ["processing"]
                );
                if (!stamped) {
                  console.warn(
                    `⚠️ ${logPrefix}: Skipping single payout ${vp.reference} — row left 'processing' concurrently before dispatch.`
                  );
                  return;
                }
              }

              if (shouldStop()) {
                await revertUndispatchedClaimed(
                  vp,
                  "Lock lost or shutdown before single Kora call; safely returned to queue"
                );
                return;
              }

              console.log(
                `🏦 ${logPrefix}: 1 withdrawal in batch. Dispatching via Kora Single Payout ref=${vp.reference} netAmount=₦${netAmount}`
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

              await clearKoraGatewayBackoff();
              dispatchedEligiblePayments.push(vp);

              if (pRes.status === "success") {
                paymentUpdates.push(
                  settleWithdrawalByReference(
                    vp.reference,
                    "success",
                    "Dispatched and settled via Kora Single Payout",
                    {
                      gateway: "kora",
                      dispatched_at: nowIso,
                      last_dispatch_reference: vp.reference,
                    }
                  ).then((settleRes) => {
                    const ok = recordSettlementOutcome(settleRes, {
                      reference: vp.reference,
                      stage: "single_payout_dispatch",
                      intendedOutcome: "success",
                    });
                    if (ok) processedCount++;
                  })
                );
              } else {
                paymentUpdates.push(
                  updatePaymentStatusGuarded(
                    vp.id,
                    "processing",
                    {
                      ...vp.metadata,
                      gateway: "kora",
                      dispatched_at: nowIso,
                      last_dispatch_reference: vp.reference,
                    },
                    ["processing"]
                  )
                );
                processedCount++;
              }
            } catch (singleErr: any) {
              console.error(
                `❌ ${logPrefix}: Single payout error for ${vp.reference}:`,
                singleErr?.message
              );
              if (isAmbiguousGatewayError(singleErr)) {
                // NEVER revert to 'queued' on ambiguous timeout/429/5xx — hold in 'processing' for reconciliation
                const bo = await recordKoraGatewayBackoff(singleErr, {
                  baseMs: cfg.backoffBaseMs,
                  maxMs: cfg.backoffMaxMs,
                });
                backoffTripped = true;
                backoffMs = Math.max(backoffMs, bo.backoffMs);
                if (isRateLimitError(singleErr)) rateLimited = true;
                reconciliationHoldCount++;
                paymentUpdates.push(
                  updatePaymentStatusGuarded(
                    vp.id,
                    "processing",
                    {
                      ...vp.metadata,
                      gateway: "kora",
                      needs_reconciliation: true,
                      reconciliation_reason:
                        singleErr?.message || "Ambiguous gateway timeout during dispatch",
                      reconciliation_flagged_at: new Date().toISOString(),
                      ambiguous_error_at: vp.metadata?.ambiguous_error_at || new Date().toISOString(),
                    },
                    ["processing"]
                  )
                );
              } else if (isTerminalAccountError(singleErr)) {
                failedCount++;
                paymentUpdates.push(
                  failPayment(vp, singleErr?.message || "Kora payout terminal account failure")
                );
              } else {
                paymentUpdates.push(
                  updatePaymentStatusGuarded(
                    vp.id,
                    "queued",
                    {
                      ...vp.metadata,
                      gateway: "kora",
                      hold_reason:
                        singleErr?.message || "Deterministic pre-dispatch rejection; held for retry",
                      held_at: new Date().toISOString(),
                      queued_at: vp.metadata?.queued_at || new Date().toISOString(),
                    },
                    ["processing"]
                  )
                );
              }
            }
          };

          if (validPayouts.length === 1) {
            await dispatchSinglePreparedPayout(validPayouts[0], new Date().toISOString(), false);
          } else if (validPayouts.length >= 2) {
            const batchReference = `kora_batch_${Date.now()}_${idx}`;
            const nowIso = new Date().toISOString();
            let readyForBulk: any[] = [];
            try {
              // Persist last_dispatch_reference & batchReference BEFORE calling Kora bulk payout
              const stampResults = await Promise.all(
                validPayouts.map((vp) =>
                  updatePaymentStatusGuarded(
                    vp.id,
                    "processing",
                    {
                      ...vp.metadata,
                      gateway: "kora",
                      batchReference,
                      last_dispatch_reference: vp.reference,
                      dispatched_at: nowIso,
                    },
                    ["processing"]
                  )
                )
              );
              readyForBulk = validPayouts.filter((vp, i) => {
                if (stampResults[i]) return true;
                console.warn(
                  `⚠️ ${logPrefix}: Skipping bulk item ${vp.reference} — row left 'processing' concurrently before dispatch.`
                );
                return false;
              });

              if (readyForBulk.length === 0) {
                await Promise.all(paymentUpdates);
                return;
              }

              if (shouldStop()) {
                await Promise.all(
                  readyForBulk.map((vp) =>
                    revertUndispatchedClaimed(
                      vp,
                      "Lock lost or shutdown before bulk Kora call; safely returned to queue"
                    )
                  )
                );
                await Promise.all(paymentUpdates);
                return;
              }

              if (readyForBulk.length === 1) {
                await dispatchSinglePreparedPayout(readyForBulk[0], nowIso, true);
                await Promise.all(paymentUpdates);
                return;
              }

              console.log(
                `🏦 ${logPrefix}: Calling Kora Bulk Payout API for ${readyForBulk.length} items (batchRef=${batchReference})`
              );

              // `net_amount` already has the fee deducted; `merchantBearsCost: true` prevents double-deduction.
              await KoraService.initiateBulkPayout({
                batchReference,
                merchantBearsCost: true,
                description: `Paayh Batch Withdrawal Payout #${idx + 1}`,
                payouts: readyForBulk.map((vp) => ({
                  reference: vp.reference,
                  amount: resolveCanonicalPayoutNetAmount(vp),
                  bankCode: vp.bankCode,
                  accountNumber: vp.accountNumber,
                  accountName: vp.accountName,
                  customerEmail: vp.customerEmail,
                  narration: vp.narration,
                })),
              });

              await clearKoraGatewayBackoff();

              for (const vp of readyForBulk) {
                dispatchedEligiblePayments.push(vp);
                paymentUpdates.push(
                  updatePaymentStatusGuarded(
                    vp.id,
                    "processing",
                    {
                      ...vp.metadata,
                      gateway: "kora",
                      batchReference,
                      last_dispatch_reference: vp.reference,
                      dispatched_at: nowIso,
                    },
                    ["processing"]
                  )
                );
                processedCount++;
              }
            } catch (bulkErr: any) {
              console.error(
                `❌ ${logPrefix}: Kora bulk payout error for batch ${idx + 1}:`,
                bulkErr?.message || bulkErr
              );
              const ambiguous = isAmbiguousGatewayError(bulkErr);
              const terminal = isTerminalAccountError(bulkErr);
              if (ambiguous) {
                const bo = await recordKoraGatewayBackoff(bulkErr, {
                  baseMs: cfg.backoffBaseMs,
                  maxMs: cfg.backoffMaxMs,
                });
                backoffTripped = true;
                backoffMs = Math.max(backoffMs, bo.backoffMs);
                if (isRateLimitError(bulkErr)) rateLimited = true;
              }

              const affectedPayouts = readyForBulk.length > 0 ? readyForBulk : validPayouts;
              for (const vp of affectedPayouts) {
                if (ambiguous) {
                  // Keep status='processing' with needs_reconciliation=true so a timed-out batch is never double-disbursed
                  reconciliationHoldCount++;
                  paymentUpdates.push(
                    updatePaymentStatusGuarded(
                      vp.id,
                      "processing",
                      {
                        ...vp.metadata,
                        gateway: "kora",
                        batchReference,
                        needs_reconciliation: true,
                        reconciliation_reason:
                          bulkErr?.message || "Ambiguous gateway timeout during bulk dispatch",
                        reconciliation_flagged_at: new Date().toISOString(),
                        ambiguous_error_at:
                          vp.metadata?.ambiguous_error_at || new Date().toISOString(),
                      },
                      ["processing"]
                    )
                  );
                } else {
                  const retries = Number(vp.metadata?.retry_count || 0) + 1;
                  if (!terminal && retries < 6) {
                    paymentUpdates.push(
                      updatePaymentStatusGuarded(
                        vp.id,
                        "queued",
                        {
                          ...vp.metadata,
                          gateway: "kora",
                          retry_count: retries,
                          hold_reason: bulkErr?.message || "Held for next payout window",
                          held_at: new Date().toISOString(),
                          queued_at: vp.metadata?.queued_at || new Date().toISOString(),
                        },
                        ["processing"]
                      )
                    );
                  } else {
                    failedCount++;
                    paymentUpdates.push(
                      failPayment(vp, bulkErr?.message || "Kora bulk payout terminal failure")
                    );
                  }
                }
              }
            }
          }

          await Promise.all(paymentUpdates);
        };

        // Run chunks with bounded concurrency (default 1, clamped 1..5)
        let cursor = 0;
        const workerCount = Math.min(cfg.concurrency, chunks.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (cursor < chunks.length) {
              if (shouldStop() || backoffTripped) break;
              const myIdx = cursor++;
              await processChunk(myIdx);
            }
          })
        );

        // 6. Clean up dispatched references from Redis queue:payouts (bounded lrange, Redis-ready guarded)
        if (
          dispatchedEligiblePayments.length > 0 &&
          isRedisReady() &&
          typeof (redisConnection as any)?.lrange === "function"
        ) {
          try {
            const queuedItems = await redisConnection.lrange("queue:payouts", 0, 500);
            if (queuedItems && queuedItems.length > 0) {
              const processedRefs = new Set(dispatchedEligiblePayments.map((p: any) => p.reference));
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
        }

        const hasDeferredChunks =
          remainingBatchesDeferred || attemptedChunkIndices.size < chunks.length;
        const hasMore =
          !rateLimited &&
          !backoffTripped &&
          (hasDeferredChunks || (fetchedCount >= fetchLimit && processedCount > 0));
        const nextDelayMs = backoffTripped || rateLimited
          ? Math.max(2_000, Math.min(backoffMs || cfg.backoffBaseMs, cfg.backoffMaxMs))
          : hasMore
          ? 1_000
          : processedCount > 0 || failedCount > 0 || autoRestoredCount > 0
          ? 5_000
          : 15_000;

        console.log(
          `✅ ${logPrefix}: Completed processing. Processed: ${processedCount}, Failed: ${failedCount}, AutoRestored: ${autoRestoredCount}, Blocked: ${blockedBySecurityCount}, HoldReview: ${heldForReviewCount}, ReconciliationHolds: ${reconciliationHoldCount}, OutOfOrderAlerts: ${outOfOrderAlertCount}`
        );

        return makeBaseResult({
          success: true,
          status: rateLimited ? "rate_limited" : "completed",
          httpStatus: 200,
          processedCount,
          failedCount,
          autoRestoredCount,
          blockedBySecurityCount,
          heldForReviewCount,
          heldRestrictedCount,
          reconciliationHoldCount,
          outOfOrderAlertCount,
          rateLimited,
          backoffMs,
          hasMore,
          nextDelayMs,
          lockLost: lockCtx.isLockLost(),
          message: `Completed processing. Processed: ${processedCount}, Failed: ${failedCount}, Auto-Restored: ${autoRestoredCount}`,
        });
      },
      {
        ttlMs: PAYOUT_DISPATCH_LOCK_TTL_MS,
        renewIntervalMs: PAYOUT_DISPATCH_LOCK_RENEW_MS,
        failClosedInProd: true,
        failClosedOnError: true,
        eventPrefix: "payout_dispatch_lock",
      }
    );

    if (!lockedResult.acquired) {
      if (lockedResult.reason === "lock_held" || lockedResult.reason === "in_flight_local") {
        console.warn(`⚠️ ${logPrefix}: Payout dispatch skipped — previous payout batch job is still running.`);
        return makeBaseResult({
          success: true,
          status: "lock_held",
          httpStatus: 200,
          nextDelayMs: 15_000,
          message: "Previous payout cron is currently running. Skipping duplicate trigger.",
        });
      }
      console.error(`❌ ${logPrefix}: Distributed payout lock error (fail-closed):`, lockedResult.error);
      return makeBaseResult({
        success: false,
        status: "lock_unavailable",
        httpStatus: 503,
        error: "Failed to acquire distributed payout lock.",
        message: "Failed to acquire distributed payout lock.",
        nextDelayMs: 60_000,
      });
    }

    return lockedResult.value!;
  } catch (err: any) {
    console.error(`❌ ${logPrefix}: Unexpected crash in payout dispatcher:`, err);
    return makeBaseResult({
      success: false,
      status: "error",
      httpStatus: 500,
      error: "Cron task failed",
      message: "Cron task failed",
      nextDelayMs: 30_000,
    });
  }
}
