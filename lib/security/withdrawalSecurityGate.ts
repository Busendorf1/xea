import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { hmacSha384Hex, sha384Hex, verifyHmacSha384Hex } from "./cnsa2Crypto";
import { recordSecuritySignal } from "./securitySignals";
import { isUserAccountFrozen } from "./discrepancyAuditor";
import { checkEmergencyPause } from "./rateLimiter";
import { recordAdminAuditTrail } from "./adminGuard";

export const DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN = 500_000;
export const DEFAULT_WITHDRAWAL_DAILY_CAP_NGN = 2_000_000;
export const DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN = 50_000;
export const DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS = 24;

export const MIN_WITHDRAWAL_CAP_NGN = 10_000;
export const MAX_WITHDRAWAL_CAP_NGN = 100_000_000;

export const WITHDRAWAL_CAPS_CACHE_KEY = "system:withdrawal_caps";
const WITHDRAWAL_CAPS_CACHE_TTL_SEC = 15;

export const CLEARANCE_TICKET_PREFIX = "wdc:v1:";
export const CLEARANCE_TICKET_TTL_MS = 90_000; // 90s single-use clearance ticket
const S2S_MAX_SKEW_SECONDS = 60;

export const PHONE_MAX_ATTEMPTS = 5;
export const PHONE_LOCKOUT_SECONDS = 45 * 60; // 45 minutes

export const MAX_USER_HOURLY_WITHDRAWALS = 5;
export const MAX_USER_DAILY_WITHDRAWALS = 10;

const RESTRICTED_ACCOUNT_STATUSES = new Set([
  "banned",
  "perm_banned",
  "temp_blocked",
  "temp_banned",
  "suspended",
  "deactivated",
]);

const EXCLUDED_PAYMENT_STATUSES = new Set([
  "failed",
  "reversed",
  "cancelled",
  "auto_restored",
]);

export type WithdrawalGateSource =
  | "web"
  | "web_initiate"
  | "mobile"
  | "cron_auto"
  | "admin_single"
  | "admin_batch"
  | "admin_bulk"
  | "edge"
  | "s2s"
  | (string & {});

export type WithdrawalGateMode =
  | "inspect"
  | "initiate"
  | "pre_debit"
  | "pre_debited"
  | "pre_dispatch";

export type GateDecision = "allow" | "hold_review" | "block";

export interface WithdrawalGateInput {
  userEmail?: string;
  email?: string;
  reference: string;
  source: WithdrawalGateSource;
  mode?: WithdrawalGateMode;
  grossAmount: number;
  netAmount?: number;
  bankCode: string;
  accountLast4?: string;
  accountNumber?: string;
  accountName?: string;
  isNewBank?: boolean;
  isNewBankAccount?: boolean;
  deferredVerify?: boolean;
  deferredVerification?: boolean;
  secFetchSite?: string | null;
  userRow?: Record<string, any> | null;
  actorEmail?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  headers?: Headers | Record<string, string | string[] | undefined> | null;
}

export interface WithdrawalGateResult {
  allowed: boolean;
  decision: GateDecision;
  riskScore: number;
  reasons: string[];
  code: string;
  ledgerVerified: boolean;
  hourlyCapNgn: number;
  dailyCapNgn: number;
  instantMaxNgn: number;
  autoRestoreHours: number;
  globalHourlySum: number;
  globalDailySum: number;
  userHourlyCount: number;
  userDailyCount: number;
  userDailySum: number;
  clearanceTicket?: string;
  autoPaused?: boolean;
}

export interface WithdrawalCapConfig {
  hourlyCapNgn: number;
  dailyCapNgn: number;
  instantMaxNgn: number;
  autoRestoreHours: number;
  withdrawalsPaused: boolean;
  transfersPaused: boolean;
  updatedBy?: string | null;
  updatedAt?: string | null;
  reason?: string | null;
}

export interface ClearanceTicketExpected {
  userEmail?: string;
  email?: string;
  reference: string;
  grossAmount: number;
  netAmount?: number;
  bankCode: string;
  accountLast4?: string;
  accountNumber?: string;
  source?: WithdrawalGateSource;
}

export interface PhoneLockoutStatus {
  locked: boolean;
  attempts: number;
  remainingAttempts: number;
  retryAfterSeconds: number;
}

// ---------------------------------------------------------------------------
// Process-local fallbacks (used for dev/test isolation or when Redis offline)
// ---------------------------------------------------------------------------
const memConsumedNonces = new Map<string, number>();
const memPhoneAttempts = new Map<string, { count: number; expiresAt: number }>();

function isStrictProd(): boolean {
  return process.env.NODE_ENV === "production" && !process.env.VITEST;
}

function getGateSigningSecret(): string {
  const dedicated = String(process.env.WITHDRAWAL_GATE_SECRET || "").trim();
  if (dedicated) return dedicated;
  // Never reuse cross-domain secrets (PII_ENCRYPTION_KEY / EARN_TOKEN_SECRET / AUTH0_SECRET).
  // In strict production, fail closed when WITHDRAWAL_GATE_SECRET is missing.
  if (isStrictProd()) return "";
  return "xea-dev-withdrawal-gate-secret";
}

function getS2SSecret(): string {
  return String(process.env.WITHDRAWAL_GATE_SECRET || "").trim();
}

function roundMoney(n: number): number {
  const val = Number(n);
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 100) / 100;
}

function extractLast4(accountLast4?: string, accountNumber?: string): string {
  const cleanLast4 = String(accountLast4 || "").trim();
  if (cleanLast4 && !/^enc:v[12]:/i.test(cleanLast4)) {
    const d = cleanLast4.replace(/\D/g, "");
    if (d.length >= 4) return d.slice(-4);
    if (d.length > 0) return d;
  }
  const cleanAcct = String(accountNumber || "").trim();
  if (cleanAcct && !/^enc:v[12]:/i.test(cleanAcct)) {
    const d = cleanAcct.replace(/\D/g, "");
    return d.length >= 4 ? d.slice(-4) : d;
  }
  return "";
}

function resolveGateEmail(params: { userEmail?: string; email?: string }): string {
  return String(params.userEmail || params.email || "").toLowerCase().trim();
}

function readHeader(
  headers: Headers | Record<string, string | string[] | undefined> | null | undefined,
  name: string
): string {
  if (!headers) return "";
  const lower = name.toLowerCase();
  if (typeof (headers as Headers).get === "function") {
    return String((headers as Headers).get(lower) || (headers as Headers).get(name) || "").trim();
  }
  const rec = headers as Record<string, string | string[] | undefined>;
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() === lower) {
      if (Array.isArray(v)) return String(v[0] || "").trim();
      return String(v || "").trim();
    }
  }
  return "";
}

function computeClearancePayloadDigest(params: ClearanceTicketExpected): string {
  const email = resolveGateEmail(params);
  const ref = String(params.reference || "").trim();
  const gross = roundMoney(params.grossAmount).toFixed(2);
  const net = roundMoney(params.netAmount ?? params.grossAmount).toFixed(2);
  const bank = String(params.bankCode || "").trim();
  const last4 = extractLast4(params.accountLast4, params.accountNumber);
  const source = String(params.source || "").toLowerCase().trim();
  return sha384Hex(`wdc_bind|${ref}|${email}|${gross}|${net}|${bank}|${last4}|${source}`);
}

function hashOptional(value: string | null | undefined): string | null {
  const clean = String(value || "").trim();
  if (!clean) return null;
  return sha384Hex(clean).slice(0, 32);
}

function isRpcMissingError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "PGRST202" ||
    code === "42883" ||
    msg.includes("could not find the function") ||
    (msg.includes("function") && msg.includes("does not exist"))
  );
}

function isSuspiciousBotRequest(input: WithdrawalGateInput): {
  suspicious: boolean;
  reasons: string[];
} {
  const src = String(input.source || "").toLowerCase();
  const isWeb = src === "web" || src === "web_initiate" || src === "initiate";
  if (!isWeb) return { suspicious: false, reasons: [] };

  const reasons: string[] = [];
  const ua = (input.userAgent || readHeader(input.headers, "user-agent")).toLowerCase();
  const botFlag = readHeader(input.headers, "x-bot-detected").toLowerCase();
  const headlessHint = readHeader(input.headers, "sec-ch-ua").toLowerCase();
  const secFetchSite = String(
    input.secFetchSite || readHeader(input.headers, "sec-fetch-site") || ""
  )
    .toLowerCase()
    .trim();

  if (botFlag === "true" || botFlag === "1") {
    reasons.push("Bot challenge header flagged request");
  }
  if (secFetchSite === "cross-site") {
    reasons.push("Cross-site Sec-Fetch-Site header detected");
  }
  if (
    ua &&
    /(headlesschrome|puppeteer|playwright|selenium|phantomjs|python-requests|curl\/|wget\/|go-http-client|scrapy|sqlmap)/i.test(
      ua
    )
  ) {
    reasons.push("Suspicious automation user-agent detected");
  }
  if (headlessHint.includes("headless")) {
    reasons.push("Headless browser client hint detected");
  }
  if (input.headers && !ua) {
    reasons.push("Missing User-Agent header on web withdrawal request");
  }

  return { suspicious: reasons.length > 0, reasons };
}

function buildDefaultCapConfig(): WithdrawalCapConfig {
  return {
    hourlyCapNgn: DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN,
    dailyCapNgn: DEFAULT_WITHDRAWAL_DAILY_CAP_NGN,
    instantMaxNgn: DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN,
    autoRestoreHours: DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS,
    withdrawalsPaused: false,
    transfersPaused: false,
    updatedBy: null,
    updatedAt: null,
    reason: null,
  };
}

// ---------------------------------------------------------------------------
// Cap Configuration Read / Update
// ---------------------------------------------------------------------------

/**
 * Reads withdrawal circuit breaker caps from `public.system_controls`
 * with a 15-second Redis cache (`system:withdrawal_caps`).
 */
export async function getWithdrawalCapConfig(opts?: {
  bypassCache?: boolean;
}): Promise<WithdrawalCapConfig> {
  if (!opts?.bypassCache && isRedisReady() && typeof (redisConnection as any)?.get === "function") {
    try {
      const cached = await redisConnection.get(WITHDRAWAL_CAPS_CACHE_KEY);
      if (cached) {
        const parsed = JSON.parse(cached) as Partial<WithdrawalCapConfig>;
        return {
          hourlyCapNgn:
            Number(parsed.hourlyCapNgn) > 0
              ? Number(parsed.hourlyCapNgn)
              : DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN,
          dailyCapNgn:
            Number(parsed.dailyCapNgn) > 0
              ? Number(parsed.dailyCapNgn)
              : DEFAULT_WITHDRAWAL_DAILY_CAP_NGN,
          instantMaxNgn:
            Number(parsed.instantMaxNgn) > 0
              ? Number(parsed.instantMaxNgn)
              : DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN,
          autoRestoreHours:
            Number(parsed.autoRestoreHours) > 0
              ? Number(parsed.autoRestoreHours)
              : DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS,
          withdrawalsPaused: Boolean(parsed.withdrawalsPaused),
          transfersPaused: Boolean(parsed.transfersPaused),
          updatedBy: parsed.updatedBy ?? null,
          updatedAt: parsed.updatedAt ?? null,
          reason: parsed.reason ?? null,
        };
      }
    } catch {}
  }

  let config = buildDefaultCapConfig();

  try {
    const { data, error } = await supabaseAdmin
      .from("system_controls")
      .select(
        "transfers_paused, withdrawals_paused, withdrawal_hourly_cap_ngn, withdrawal_daily_cap_ngn, withdrawal_instant_max_ngn, withdrawal_auto_restore_hours, updated_by, updated_at, reason"
      )
      .eq("id", "primary")
      .maybeSingle();

    if (!error && data) {
      config = {
        hourlyCapNgn:
          Number((data as any).withdrawal_hourly_cap_ngn) > 0
            ? Number((data as any).withdrawal_hourly_cap_ngn)
            : DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN,
        dailyCapNgn:
          Number((data as any).withdrawal_daily_cap_ngn) > 0
            ? Number((data as any).withdrawal_daily_cap_ngn)
            : DEFAULT_WITHDRAWAL_DAILY_CAP_NGN,
        instantMaxNgn:
          Number((data as any).withdrawal_instant_max_ngn) > 0
            ? Number((data as any).withdrawal_instant_max_ngn)
            : DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN,
        autoRestoreHours:
          Number((data as any).withdrawal_auto_restore_hours) > 0
            ? Number((data as any).withdrawal_auto_restore_hours)
            : DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS,
        withdrawalsPaused: Boolean((data as any).withdrawals_paused),
        transfersPaused: Boolean((data as any).transfers_paused),
        updatedBy: (data as any).updated_by ?? null,
        updatedAt: (data as any).updated_at ?? null,
        reason: (data as any).reason ?? null,
      };
    } else if (error) {
      // Older schema without cap columns: still fetch pause booleans
      const fallback = await supabaseAdmin
        .from("system_controls")
        .select("transfers_paused, withdrawals_paused, updated_by, updated_at, reason")
        .eq("id", "primary")
        .maybeSingle();
      if (!fallback.error && fallback.data) {
        config.withdrawalsPaused = Boolean((fallback.data as any).withdrawals_paused);
        config.transfersPaused = Boolean((fallback.data as any).transfers_paused);
        config.updatedBy = (fallback.data as any).updated_by ?? null;
        config.updatedAt = (fallback.data as any).updated_at ?? null;
        config.reason = (fallback.data as any).reason ?? null;
      }
    }
  } catch {}

  if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
    try {
      await redisConnection.set(
        WITHDRAWAL_CAPS_CACHE_KEY,
        JSON.stringify(config),
        "EX",
        WITHDRAWAL_CAPS_CACHE_TTL_SEC
      );
    } catch {}
  }

  return config;
}

export async function invalidateWithdrawalCapsCache(): Promise<void> {
  if (typeof (redisConnection as any)?.del === "function") {
    try {
      await redisConnection.del(WITHDRAWAL_CAPS_CACHE_KEY);
    } catch {}
  }
}

export async function updateWithdrawalCapConfig(params: {
  hourlyCapNgn: number;
  dailyCapNgn?: number;
  instantMaxNgn?: number;
  adminEmail: string;
  reason?: string;
}): Promise<{ success: boolean; config?: WithdrawalCapConfig; error?: string }> {
  const adminEmail = String(params.adminEmail || "").toLowerCase().trim();
  const reason = String(params.reason || "Updated withdrawal circuit breaker caps").trim();

  if (!adminEmail) {
    return { success: false, error: "Admin email is required." };
  }

  if (
    typeof params.hourlyCapNgn !== "number" ||
    !Number.isFinite(params.hourlyCapNgn)
  ) {
    return {
      success: false,
      error: `hourlyCapNgn must be a finite number between ${MIN_WITHDRAWAL_CAP_NGN} and ${MAX_WITHDRAWAL_CAP_NGN}.`,
    };
  }
  const hourly = roundMoney(params.hourlyCapNgn);
  if (!Number.isFinite(hourly) || hourly < MIN_WITHDRAWAL_CAP_NGN || hourly > MAX_WITHDRAWAL_CAP_NGN) {
    return {
      success: false,
      error: `hourlyCapNgn must be between ${MIN_WITHDRAWAL_CAP_NGN} and ${MAX_WITHDRAWAL_CAP_NGN}.`,
    };
  }

  let daily: number | null = null;
  if (params.dailyCapNgn !== undefined && params.dailyCapNgn !== null) {
    if (typeof params.dailyCapNgn !== "number" || !Number.isFinite(params.dailyCapNgn)) {
      return {
        success: false,
        error: `dailyCapNgn must be a finite number between ${MIN_WITHDRAWAL_CAP_NGN} and ${MAX_WITHDRAWAL_CAP_NGN}.`,
      };
    }
    daily = roundMoney(params.dailyCapNgn);
    if (!Number.isFinite(daily) || daily < MIN_WITHDRAWAL_CAP_NGN || daily > MAX_WITHDRAWAL_CAP_NGN) {
      return {
        success: false,
        error: `dailyCapNgn must be between ${MIN_WITHDRAWAL_CAP_NGN} and ${MAX_WITHDRAWAL_CAP_NGN}.`,
      };
    }
    if (daily < hourly) {
      return {
        success: false,
        error: "dailyCapNgn must be greater than or equal to hourlyCapNgn.",
      };
    }
  }

  let instantMax: number | null = null;
  if (params.instantMaxNgn !== undefined && params.instantMaxNgn !== null) {
    if (typeof params.instantMaxNgn !== "number" || !Number.isFinite(params.instantMaxNgn)) {
      return {
        success: false,
        error: `instantMaxNgn must be a finite number between ${MIN_WITHDRAWAL_CAP_NGN} and ${MAX_WITHDRAWAL_CAP_NGN}.`,
      };
    }
    instantMax = roundMoney(params.instantMaxNgn);
    if (
      !Number.isFinite(instantMax) ||
      instantMax < MIN_WITHDRAWAL_CAP_NGN ||
      instantMax > MAX_WITHDRAWAL_CAP_NGN
    ) {
      return {
        success: false,
        error: `instantMaxNgn must be between ${MIN_WITHDRAWAL_CAP_NGN} and ${MAX_WITHDRAWAL_CAP_NGN}.`,
      };
    }
    if (instantMax > hourly) {
      return {
        success: false,
        error: "instantMaxNgn must be less than or equal to hourlyCapNgn.",
      };
    }
  }

  const previous = await getWithdrawalCapConfig({ bypassCache: true });

  // Attempt durable RPC first
  const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc(
    "update_withdrawal_circuit_breaker_cap",
    {
      p_hourly_cap_ngn: hourly,
      p_daily_cap_ngn: daily,
      p_instant_max_ngn: instantMax,
      p_admin_email: adminEmail,
      p_reason: reason,
    }
  );

  if (rpcErr) {
    if (!isRpcMissingError(rpcErr)) {
      return { success: false, error: rpcErr.message || "Failed to update withdrawal caps." };
    }

    // Guarded direct update fallback when migration RPC is not yet present
    const resolvedDaily = daily ?? Math.max(previous.dailyCapNgn, hourly);
    const resolvedInstant = instantMax ?? Math.min(previous.instantMaxNgn, hourly);
    const nowIso = new Date().toISOString();

    const { error: upsertErr } = await supabaseAdmin.from("system_controls").upsert(
      {
        id: "primary",
        withdrawal_hourly_cap_ngn: hourly,
        withdrawal_daily_cap_ngn: resolvedDaily,
        withdrawal_instant_max_ngn: resolvedInstant,
        updated_by: adminEmail,
        reason,
        updated_at: nowIso,
      },
      { onConflict: "id" }
    );

    if (upsertErr) {
      return { success: false, error: upsertErr.message || "Failed to persist withdrawal caps." };
    }

    await recordAdminAuditTrail({
      adminEmail,
      action: "update_withdrawal_circuit_breaker_cap",
      targetId: "primary",
      targetType: "system_controls",
      reason,
      previousState: {
        withdrawal_hourly_cap_ngn: previous.hourlyCapNgn,
        withdrawal_daily_cap_ngn: previous.dailyCapNgn,
        withdrawal_instant_max_ngn: previous.instantMaxNgn,
      },
      newState: {
        withdrawal_hourly_cap_ngn: hourly,
        withdrawal_daily_cap_ngn: resolvedDaily,
        withdrawal_instant_max_ngn: resolvedInstant,
      },
    });
  }

  await invalidateWithdrawalCapsCache();
  const updatedConfig = await getWithdrawalCapConfig({ bypassCache: true });

  const finalHourly = Number(rpcData?.updated?.hourlyCapNgn ?? updatedConfig.hourlyCapNgn);
  const finalDaily = Number(rpcData?.updated?.dailyCapNgn ?? updatedConfig.dailyCapNgn);
  const finalInstant = Number(rpcData?.updated?.instantMaxNgn ?? updatedConfig.instantMaxNgn);

  void recordSecuritySignal("withdrawal_cap_updated", {
    email: adminEmail,
    detail: `hourly=₦${finalHourly} daily=₦${finalDaily} instantMax=₦${finalInstant} reason=${reason}`,
  });

  return {
    success: true,
    config: {
      ...updatedConfig,
      hourlyCapNgn: finalHourly,
      dailyCapNgn: finalDaily,
      instantMaxNgn: finalInstant,
    },
  };
}

// ---------------------------------------------------------------------------
// Clearance Ticket Minting & Atomic Single-Use Consumption
// ---------------------------------------------------------------------------

export function mintWithdrawalClearanceTicket(
  expected: ClearanceTicketExpected,
  ttlMs: number = CLEARANCE_TICKET_TTL_MS
): string | null {
  const secret = getGateSigningSecret();
  if (!secret) return null;

  const safeTtl = Math.max(10_000, Math.min(ttlMs, CLEARANCE_TICKET_TTL_MS));
  const expMs = Date.now() + safeTtl;
  const nonce = crypto.randomBytes(16).toString("hex");
  const payloadDigest = computeClearancePayloadDigest(expected);
  const body = `${CLEARANCE_TICKET_PREFIX}${expMs}:${nonce}`;
  const sig = hmacSha384Hex(secret, `${body}:${payloadDigest}`);
  return `${body}:${sig}`;
}

/**
 * Verifies HMAC-SHA-384, expiry (<=90s), exact payload binding, and atomically
 * consumes the ticket nonce in Redis (`SET NX`) + Postgres (`consume_withdrawal_clearance_nonce`).
 */
export async function consumeWithdrawalClearanceTicket(
  ticket: string | null | undefined,
  expected: ClearanceTicketExpected
): Promise<{ valid: boolean; reason?: string }> {
  const raw = String(ticket || "").trim();
  if (!raw.startsWith(CLEARANCE_TICKET_PREFIX)) {
    return { valid: false, reason: "Missing or malformed clearance ticket prefix." };
  }

  const secret = getGateSigningSecret();
  if (!secret) {
    return { valid: false, reason: "Withdrawal gate signing secret not configured." };
  }

  const rest = raw.slice(CLEARANCE_TICKET_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    return { valid: false, reason: "Malformed clearance ticket structure." };
  }

  const [expStr, nonce, providedSig] = parts;
  const expMs = Number(expStr);
  const nowMs = Date.now();
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return { valid: false, reason: "Clearance ticket expired." };
  }
  if (expMs - nowMs > CLEARANCE_TICKET_TTL_MS + 5_000) {
    return { valid: false, reason: "Clearance ticket TTL exceeds maximum allowed window." };
  }
  if (!/^[0-9a-f]{16,64}$/i.test(nonce)) {
    return { valid: false, reason: "Invalid clearance ticket nonce." };
  }

  const payloadDigest = computeClearancePayloadDigest(expected);
  const signedData = `${CLEARANCE_TICKET_PREFIX}${expStr}:${nonce}:${payloadDigest}`;
  if (!verifyHmacSha384Hex(secret, signedData, providedSig)) {
    return { valid: false, reason: "Invalid clearance ticket signature or payload mismatch." };
  }

  const nonceHash = sha384Hex(`wdc:${nonce}`);
  const ttlSec = Math.max(30, Math.ceil((expMs - nowMs) / 1000) + 30);

  let redisConsumed = false;
  let redisChecked = false;
  if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
    try {
      const res = await redisConnection.set(`wdc:nonce:${nonceHash}`, "1", "EX", ttlSec, "NX");
      redisChecked = true;
      if (res === null) {
        return { valid: false, reason: "Clearance ticket has already been used." };
      }
      redisConsumed = res === "OK" || res === 1 || res === true;
    } catch {}
  }

  let dbChecked = false;
  try {
    const { data, error } = await supabaseAdmin.rpc("consume_withdrawal_clearance_nonce", {
      p_nonce_hash: nonceHash,
      p_reference: String(expected.reference || "unknown").trim(),
      p_expires_at: new Date(expMs + 30_000).toISOString(),
    });
    if (!error) {
      dbChecked = true;
      if (data !== true) {
        return { valid: false, reason: "Clearance ticket has already been used." };
      }
    } else if (!isRpcMissingError(error)) {
      if (isStrictProd()) {
        return { valid: false, reason: "Unable to persist clearance ticket consumption." };
      }
    }
  } catch {
    if (isStrictProd() && !redisConsumed) {
      return { valid: false, reason: "Unable to verify clearance ticket uniqueness." };
    }
  }

  if (!redisChecked && !dbChecked) {
    if (isStrictProd()) {
      return { valid: false, reason: "Clearance nonce store unavailable (fail-closed)." };
    }
    // Non-prod / unit test in-memory single-use fallback
    for (const [k, exp] of memConsumedNonces) {
      if (exp <= nowMs) memConsumedNonces.delete(k);
    }
    if (memConsumedNonces.has(nonceHash)) {
      return { valid: false, reason: "Clearance ticket has already been used." };
    }
    memConsumedNonces.set(nonceHash, expMs + 30_000);
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// Direct DB Fallback Evaluator (when RPC is missing in dev/test or offline)
// ---------------------------------------------------------------------------

async function evaluateGateDirectFallback(params: {
  email: string;
  reference: string;
  mode: WithdrawalGateMode;
  grossAmount: number;
  netAmount: number;
  isNewBank: boolean;
  deferredVerify: boolean;
  actorEmail?: string | null;
}): Promise<{
  decision: GateDecision;
  riskScore: number;
  reasons: string[];
  code: string;
  ledgerVerified: boolean;
  caps: WithdrawalCapConfig;
  globalHourlySum: number;
  globalDailySum: number;
  userHourlyCount: number;
  userDailyCount: number;
  userDailySum: number;
  autoPaused: boolean;
}> {
  const { email, reference, mode, grossAmount, netAmount, isNewBank, deferredVerify, actorEmail } =
    params;

  const caps = await getWithdrawalCapConfig({ bypassCache: true });
  const reasons: string[] = [];
  let decision: GateDecision = "allow";
  let code = "ALLOW";
  let riskScore = 0;
  let ledgerVerified = true;
  let autoPaused = false;

  if (!email || !email.includes("@")) {
    return {
      decision: "block",
      riskScore: 100,
      reasons: ["Invalid user email"],
      code: "INVALID_EMAIL",
      ledgerVerified: false,
      caps,
      globalHourlySum: 0,
      globalDailySum: 0,
      userHourlyCount: 0,
      userDailyCount: 0,
      userDailySum: 0,
      autoPaused: false,
    };
  }

  if (grossAmount <= 0 || netAmount <= 0 || netAmount > grossAmount) {
    return {
      decision: "block",
      riskScore: 100,
      reasons: ["Invalid withdrawal gross/net amount"],
      code: "INVALID_AMOUNT",
      ledgerVerified: false,
      caps,
      globalHourlySum: 0,
      globalDailySum: 0,
      userHourlyCount: 0,
      userDailyCount: 0,
      userDailySum: 0,
      autoPaused: false,
    };
  }

  if (caps.transfersPaused || caps.withdrawalsPaused) {
    decision = "block";
    code = "CIRCUIT_BREAKER_PAUSED";
    riskScore = 100;
    reasons.push("System circuit breaker is currently paused");
  }

  // Deactivated check (ignore rows marked rejoined_at IS NOT NULL unless permanently banned)
  if (decision !== "block") {
    const { isMissingTombstoneColumnError, isTombstoneRowActive } = await import(
      "./deactivatedTombstone"
    );
    let deactRes: any = await supabaseAdmin
      .from("deactivated_users")
      .select("email, reason, rejoined_at")
      .eq("email", email)
      .maybeSingle();
    if (deactRes?.error && isMissingTombstoneColumnError(deactRes.error, "rejoined_at")) {
      deactRes = await supabaseAdmin
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", email)
        .maybeSingle();
    }
    if (!deactRes?.error && deactRes?.data && isTombstoneRowActive(deactRes.data)) {
      decision = "block";
      code = "ACCOUNT_DEACTIVATED";
      riskScore = 100;
      reasons.push("Account has been deactivated");
    }
  }

  // User restriction / hold check
  if (decision !== "block") {
    const { data: user, error: userErr } = await supabaseAdmin
      .from("users")
      .select("ad_account_status, suspended_until, security_hold_until")
      .eq("email", email)
      .maybeSingle();

    if (userErr && isStrictProd()) {
      throw userErr;
    }

    if (!userErr && user) {
      const status = String((user as any).ad_account_status || "active").toLowerCase().trim();
      if (RESTRICTED_ACCOUNT_STATUSES.has(status)) {
        decision = "block";
        code = "ACCOUNT_RESTRICTED";
        riskScore = 100;
        reasons.push(`Account status restricted: ${status}`);
      }
      const nowMs = Date.now();
      const suspMs = (user as any).suspended_until
        ? Date.parse(String((user as any).suspended_until))
        : NaN;
      if (decision !== "block" && Number.isFinite(suspMs) && suspMs > nowMs) {
        decision = "block";
        code = "ACCOUNT_SUSPENDED";
        riskScore = 100;
        reasons.push("Account is temporarily suspended");
      }
      const holdMs = (user as any).security_hold_until
        ? Date.parse(String((user as any).security_hold_until))
        : NaN;
      if (decision !== "block" && Number.isFinite(holdMs) && holdMs > nowMs) {
        decision = "block";
        code = "SECURITY_HOLD_ACTIVE";
        riskScore = 95;
        reasons.push("Active 24-hour security hold on account");
      }
    }
  }

  // Pre-debited ledger integrity check
  if (mode === "pre_debited") {
    const { data: ops, error: opsErr } = await supabaseAdmin
      .from("wallet_atomic_ops")
      .select("op_reference, op_type, user_email, amount")
      .eq("op_reference", reference);

    if (opsErr) {
      const msg = String(opsErr.message || "").toLowerCase();
      if (opsErr.code === "42P01" || msg.includes("does not exist")) {
        ledgerVerified = true;
        reasons.push("wallet_atomic_ops table not present; ledger check skipped");
      } else {
        ledgerVerified = false;
        if (decision !== "block") {
          decision = "block";
          code = "LEDGER_DEBIT_CHECK_FAILED";
          riskScore = 100;
          reasons.push("Failed to verify wallet_atomic_ops ledger debit");
        }
      }
    } else {
      const matchesRef = (rows: any[] | null, targetRef: string) => {
        const list = (rows || []).filter(
          (r) =>
            String(r.op_reference || "") === targetRef &&
            String(r.user_email || "").toLowerCase().trim() === email
        );
        const hasDeduct = list.some(
          (r) => r.op_type === "deduct" && roundMoney(Number(r.amount)) === roundMoney(grossAmount)
        );
        const hasRefund = list.some((r) => r.op_type === "refund");
        return hasDeduct && !hasRefund;
      };

      ledgerVerified = matchesRef(ops, reference);

      if (!ledgerVerified) {
        const { data: pmt } = await supabaseAdmin
          .from("payments")
          .select("metadata")
          .eq("reference", reference)
          .eq("type", "withdrawal")
          .maybeSingle();
        const retryRef = String((pmt as any)?.metadata?.retry_deduct_reference || "").trim();
        if (retryRef) {
          const { data: retryOps } = await supabaseAdmin
            .from("wallet_atomic_ops")
            .select("op_reference, op_type, user_email, amount")
            .eq("op_reference", retryRef);
          ledgerVerified = matchesRef(retryOps, retryRef);
        }
      }

      if (!ledgerVerified && decision !== "block") {
        decision = "block";
        code = "LEDGER_DEBIT_MISSING";
        riskScore = 100;
        reasons.push("Matching wallet_atomic_ops debit entry not found or already refunded");
      }
    }
  }

  // Velocity & global outflow queries
  const nowMs = Date.now();
  const oneHourAgoIso = new Date(nowMs - 3_600_000).toISOString();
  const oneDayAgoIso = new Date(nowMs - 86_400_000).toISOString();

  let userHourlyCount = 0;
  let userDailyCount = 0;
  let userDailySum = 0;
  let globalHourlySum = 0;
  let globalDailySum = 0;

  try {
    const { data: recentWithdrawals, error: pmtErr } = await supabaseAdmin
      .from("payments")
      .select("user_email, amount, status, reference, created_at")
      .eq("type", "withdrawal")
      .gte("created_at", oneDayAgoIso)
      .limit(2000);

    if (pmtErr && isStrictProd()) {
      throw pmtErr;
    }

    for (const row of recentWithdrawals || []) {
      const status = String((row as any).status || "").toLowerCase();
      if (EXCLUDED_PAYMENT_STATUSES.has(status)) continue;
      if (String((row as any).reference || "") === reference) continue;
      const amt = roundMoney(Number((row as any).amount || 0));
      const createdAt = String((row as any).created_at || "");
      const isLastHour = createdAt >= oneHourAgoIso;
      const rowEmail = String((row as any).user_email || "").toLowerCase().trim();

      globalDailySum = roundMoney(globalDailySum + amt);
      if (isLastHour) globalHourlySum = roundMoney(globalHourlySum + amt);

      if (rowEmail === email) {
        userDailyCount++;
        userDailySum = roundMoney(userDailySum + amt);
        if (isLastHour) userHourlyCount++;
      }
    }
  } catch (err) {
    if (isStrictProd()) throw err;
  }

  if (isNewBank) {
    riskScore += 15;
    reasons.push("First withdrawal to this bank account");
  }
  if (deferredVerify) {
    riskScore += 15;
    reasons.push("Bank verification was deferred");
  }
  if (userHourlyCount >= 3) {
    riskScore += 15;
    reasons.push("Elevated user hourly withdrawal frequency");
  }
  if (userDailyCount >= 7) {
    riskScore += 15;
    reasons.push("Elevated user daily withdrawal frequency");
  }
  if (grossAmount >= caps.instantMaxNgn) {
    riskScore += 25;
    reasons.push("Amount meets or exceeds admin approval threshold");
  }

  if (decision !== "block" && userHourlyCount >= MAX_USER_HOURLY_WITHDRAWALS) {
    decision = "block";
    code = "USER_HOURLY_VELOCITY";
    riskScore = Math.max(riskScore, 90);
    reasons.push(`User hourly withdrawal count cap exceeded (max ${MAX_USER_HOURLY_WITHDRAWALS}/hr)`);
  }

  if (decision !== "block" && userDailyCount >= MAX_USER_DAILY_WITHDRAWALS) {
    decision = "block";
    code = "USER_DAILY_VELOCITY";
    riskScore = Math.max(riskScore, 90);
    reasons.push(`User daily withdrawal count cap exceeded (max ${MAX_USER_DAILY_WITHDRAWALS}/24h)`);
  }

  if (decision !== "block" && userDailySum + grossAmount > caps.dailyCapNgn) {
    decision = "block";
    code = "USER_DAILY_CAP";
    riskScore = Math.max(riskScore, 90);
    reasons.push("User 24h withdrawal NGN cap exceeded");
  }

  if (
    decision !== "block" &&
    (globalHourlySum + grossAmount > caps.hourlyCapNgn ||
      globalDailySum + grossAmount > caps.dailyCapNgn)
  ) {
    decision = "block";
    code = "GLOBAL_OUTFLOW_CAP";
    riskScore = 100;
    const isHourly = globalHourlySum + grossAmount > caps.hourlyCapNgn;
    reasons.push(isHourly ? "Global 1h outflow cap tripped" : "Global 24h outflow cap tripped");

    if (mode !== "inspect") {
      autoPaused = true;
      try {
        await supabaseAdmin
          .from("system_controls")
          .update({
            withdrawals_paused: true,
            updated_by: actorEmail || "withdrawal_security_gate",
            reason: isHourly
              ? `Auto-paused: global 1h outflow cap exceeded (sum=${globalHourlySum}, incoming=${grossAmount}, cap=${caps.hourlyCapNgn})`
              : `Auto-paused: global 24h outflow cap exceeded (sum=${globalDailySum}, incoming=${grossAmount}, cap=${caps.dailyCapNgn})`,
            updated_at: new Date().toISOString(),
          })
          .eq("id", "primary");
        await invalidateWithdrawalCapsCache();
      } catch {}
    }
  }

  if (decision === "allow" && grossAmount >= caps.instantMaxNgn) {
    decision = "hold_review";
    code = "ABOVE_INSTANT_MAX";
  } else if (decision === "allow" && riskScore >= 60) {
    decision = "hold_review";
    code = "HIGH_RISK_SCORE";
  }

  return {
    decision,
    riskScore: Math.min(100, Math.max(0, riskScore)),
    reasons,
    code,
    ledgerVerified,
    caps,
    globalHourlySum,
    globalDailySum,
    userHourlyCount,
    userDailyCount,
    userDailySum,
    autoPaused,
  };
}

// ---------------------------------------------------------------------------
// Main Gate Evaluation Entry Point
// ---------------------------------------------------------------------------

async function writeSecurityAuditRow(params: {
  input: WithdrawalGateInput;
  result: WithdrawalGateResult;
  accountLast4: string;
}): Promise<void> {
  try {
    const { input, result, accountLast4 } = params;
    await supabaseAdmin.from("withdrawal_security_audits").insert([
      {
        reference: String(input.reference || "unknown").trim(),
        user_email: resolveGateEmail(input),
        source: String(input.source || "unknown").trim(),
        decision: result.decision,
        risk_score: result.riskScore,
        reasons: result.reasons,
        gross_amount: roundMoney(input.grossAmount),
        net_amount: roundMoney(input.netAmount ?? input.grossAmount),
        bank_code: String(input.bankCode || "").trim() || null,
        account_last4: accountLast4 || null,
        ip_hash: hashOptional(input.ip),
        ua_hash: hashOptional(input.userAgent || readHeader(input.headers, "user-agent")),
        actor_email: input.actorEmail ? String(input.actorEmail).toLowerCase().trim() : null,
      },
    ]);
  } catch {
    // Non-fatal: audit table may not exist before migration runs in local dev
  }
}

export async function evaluateWithdrawalSecurityGate(
  input: WithdrawalGateInput
): Promise<WithdrawalGateResult> {
  const email = resolveGateEmail(input);
  const reference = String(input.reference || "").trim();
  const mode: WithdrawalGateMode = input.mode || "initiate";
  const grossAmount = roundMoney(input.grossAmount);
  const netAmount = roundMoney(input.netAmount ?? input.grossAmount);
  const bankCode = String(input.bankCode || "").trim();
  const accountLast4 = extractLast4(input.accountLast4, input.accountNumber);
  const isNewBank = Boolean(input.isNewBank ?? input.isNewBankAccount);
  const deferredVerify = Boolean(input.deferredVerify ?? input.deferredVerification);

  const makeBlock = async (code: string, reason: string, riskScore = 100): Promise<WithdrawalGateResult> => {
    const caps = await getWithdrawalCapConfig().catch(() => buildDefaultCapConfig());
    const blocked: WithdrawalGateResult = {
      allowed: false,
      decision: "block",
      riskScore,
      reasons: [reason],
      code,
      ledgerVerified: false,
      hourlyCapNgn: caps.hourlyCapNgn,
      dailyCapNgn: caps.dailyCapNgn,
      instantMaxNgn: caps.instantMaxNgn,
      autoRestoreHours: caps.autoRestoreHours,
      globalHourlySum: 0,
      globalDailySum: 0,
      userHourlyCount: 0,
      userDailyCount: 0,
      userDailySum: 0,
    };
    void writeSecurityAuditRow({ input, result: blocked, accountLast4 });
    void recordSecuritySignal("withdrawal_gate_blocked", {
      email,
      ip: input.ip,
      detail: `code=${code} ref=${reference} src=${input.source} amt=₦${grossAmount}`,
    });
    return blocked;
  };

  // 1. Emergency pause check (Redis + system_controls)
  try {
    const pauseStatus = await checkEmergencyPause();
    if (!pauseStatus.allowed) {
      return makeBlock(
        "CIRCUIT_BREAKER_PAUSED",
        pauseStatus.reason || "Withdrawals are temporarily paused for security reconciliation."
      );
    }
  } catch (err) {
    if (isStrictProd()) {
      return makeBlock("GATE_UNAVAILABLE", "Unable to verify emergency circuit breaker status.");
    }
  }

  // 2. Account freeze check (Redis + users.suspended_until)
  if (email) {
    try {
      const frozen = await isUserAccountFrozen(email);
      if (frozen.frozen) {
        return makeBlock("ACCOUNT_FROZEN", frozen.reason || "Account is currently frozen.");
      }
    } catch {
      if (isStrictProd()) {
        return makeBlock("GATE_UNAVAILABLE", "Unable to verify account freeze status.");
      }
    }
  }

  // 3. Suspicious web bot headers check
  const botCheck = isSuspiciousBotRequest(input);
  if (botCheck.suspicious) {
    void recordSecuritySignal("withdrawal_bot_challenge_failed", {
      email,
      ip: input.ip,
      detail: `ref=${reference} ${botCheck.reasons.join("; ")}`,
    });
  }

  // 4. Durable Postgres RPC gate check (with dev/test fallback)
  let decision: GateDecision = "allow";
  let riskScore = 0;
  let reasons: string[] = [];
  let code = "ALLOW";
  let ledgerVerified = true;
  let hourlyCapNgn = DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN;
  let dailyCapNgn = DEFAULT_WITHDRAWAL_DAILY_CAP_NGN;
  let instantMaxNgn = DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN;
  let autoRestoreHours = DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS;
  let globalHourlySum = 0;
  let globalDailySum = 0;
  let userHourlyCount = 0;
  let userDailyCount = 0;
  let userDailySum = 0;
  let autoPaused = false;

  try {
    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
      "evaluate_withdrawal_security_gate",
      {
        p_user_email: email,
        p_reference: reference,
        p_source: String(input.source || "unknown"),
        p_mode: mode,
        p_gross_amount: grossAmount,
        p_net_amount: netAmount,
        p_bank_code: bankCode,
        p_account_last4: accountLast4,
        p_is_new_bank: isNewBank,
        p_deferred_verify: deferredVerify,
        p_actor_email: input.actorEmail ? String(input.actorEmail).toLowerCase().trim() : null,
      }
    );

    if (!rpcErr && rpcRes && typeof rpcRes === "object") {
      const rawDecision = String(rpcRes.decision || "allow").toLowerCase();
      decision =
        rawDecision === "block"
          ? "block"
          : rawDecision === "hold_review" || rawDecision === "review"
            ? "hold_review"
            : "allow";
      riskScore = Number(rpcRes.risk_score) || 0;
      reasons = Array.isArray(rpcRes.reasons) ? rpcRes.reasons.map(String) : [];
      code = String(rpcRes.code || (decision === "allow" ? "ALLOW" : "BLOCKED"));
      ledgerVerified = rpcRes.ledger_verified !== false;
      hourlyCapNgn = Number(rpcRes.hourly_cap_ngn) || DEFAULT_WITHDRAWAL_HOURLY_CAP_NGN;
      dailyCapNgn = Number(rpcRes.daily_cap_ngn) || DEFAULT_WITHDRAWAL_DAILY_CAP_NGN;
      instantMaxNgn = Number(rpcRes.instant_max_ngn) || DEFAULT_WITHDRAWAL_INSTANT_MAX_NGN;
      autoRestoreHours = Number(rpcRes.auto_restore_hours) || DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS;
      globalHourlySum = Number(rpcRes.global_hourly_sum) || 0;
      globalDailySum = Number(rpcRes.global_daily_sum) || 0;
      userHourlyCount = Number(rpcRes.user_hourly_count) || 0;
      userDailyCount = Number(rpcRes.user_daily_count) || 0;
      userDailySum = Number(rpcRes.user_daily_sum) || 0;

      if (code === "GLOBAL_OUTFLOW_CAP" && mode !== "inspect") {
        autoPaused = true;
        await invalidateWithdrawalCapsCache();
      }
    } else if (rpcErr && (isRpcMissingError(rpcErr) || !isStrictProd())) {
      const fb = await evaluateGateDirectFallback({
        email,
        reference,
        mode,
        grossAmount,
        netAmount,
        isNewBank,
        deferredVerify,
        actorEmail: input.actorEmail,
      });
      decision = fb.decision;
      riskScore = fb.riskScore;
      reasons = fb.reasons;
      code = fb.code;
      ledgerVerified = fb.ledgerVerified;
      hourlyCapNgn = fb.caps.hourlyCapNgn;
      dailyCapNgn = fb.caps.dailyCapNgn;
      instantMaxNgn = fb.caps.instantMaxNgn;
      autoRestoreHours = fb.caps.autoRestoreHours;
      globalHourlySum = fb.globalHourlySum;
      globalDailySum = fb.globalDailySum;
      userHourlyCount = fb.userHourlyCount;
      userDailyCount = fb.userDailyCount;
      userDailySum = fb.userDailySum;
      autoPaused = fb.autoPaused;
    } else {
      return makeBlock(
        "GATE_UNAVAILABLE",
        "Withdrawal security gate service unavailable (fail-closed)."
      );
    }
  } catch (err) {
    if (isStrictProd()) {
      return makeBlock(
        "GATE_UNAVAILABLE",
        "Withdrawal security gate encountered an unexpected error (fail-closed)."
      );
    }
    try {
      const fb = await evaluateGateDirectFallback({
        email,
        reference,
        mode,
        grossAmount,
        netAmount,
        isNewBank,
        deferredVerify,
        actorEmail: input.actorEmail,
      });
      decision = fb.decision;
      riskScore = fb.riskScore;
      reasons = fb.reasons;
      code = fb.code;
      ledgerVerified = fb.ledgerVerified;
      hourlyCapNgn = fb.caps.hourlyCapNgn;
      dailyCapNgn = fb.caps.dailyCapNgn;
      instantMaxNgn = fb.caps.instantMaxNgn;
      autoRestoreHours = fb.caps.autoRestoreHours;
      globalHourlySum = fb.globalHourlySum;
      globalDailySum = fb.globalDailySum;
      userHourlyCount = fb.userHourlyCount;
      userDailyCount = fb.userDailyCount;
      userDailySum = fb.userDailySum;
      autoPaused = fb.autoPaused;
    } catch {
      return makeBlock(
        "GATE_UNAVAILABLE",
        "Withdrawal security gate unavailable."
      );
    }
  }

  // Fold bot-detection risk score cleanly
  if (botCheck.suspicious) {
    riskScore = Math.min(100, riskScore + 35);
    reasons.push(...botCheck.reasons);
    if (decision === "allow" && riskScore >= 60) {
      decision = "hold_review";
      code = "BOT_CHALLENGE_REVIEW";
    }
  }

  const result: WithdrawalGateResult = {
    allowed: decision === "allow",
    decision,
    riskScore: Math.min(100, Math.max(0, Math.round(riskScore))),
    reasons,
    code,
    ledgerVerified,
    hourlyCapNgn,
    dailyCapNgn,
    instantMaxNgn,
    autoRestoreHours,
    globalHourlySum,
    globalDailySum,
    userHourlyCount,
    userDailyCount,
    userDailySum,
    autoPaused,
  };

  if (decision === "allow" && mode !== "inspect") {
    const ticket = mintWithdrawalClearanceTicket({
      userEmail: email,
      reference,
      grossAmount,
      netAmount,
      bankCode,
      accountLast4,
      source: input.source,
    });
    if (ticket) {
      result.clearanceTicket = ticket;
    } else if (isStrictProd()) {
      result.allowed = false;
      result.decision = "block";
      result.code = "TICKET_MINT_FAILED";
      result.reasons.push("Unable to mint withdrawal clearance ticket (signing secret missing).");
    }
  }

  void writeSecurityAuditRow({ input, result, accountLast4 });

  if (result.code === "GLOBAL_OUTFLOW_CAP") {
    void recordSecuritySignal("withdrawal_global_cap_tripped", {
      email,
      ip: input.ip,
      detail: `ref=${reference} src=${input.source} amt=₦${grossAmount} h1=₦${globalHourlySum}/${hourlyCapNgn} d24=₦${globalDailySum}/${dailyCapNgn} autoPaused=${autoPaused}`,
    });
  } else if (result.decision === "block") {
    void recordSecuritySignal("withdrawal_gate_blocked", {
      email,
      ip: input.ip,
      detail: `code=${result.code} ref=${reference} src=${input.source} amt=₦${grossAmount} score=${result.riskScore}`,
    });
  } else if (result.decision === "hold_review") {
    void recordSecuritySignal("withdrawal_anomaly_review", {
      email,
      ip: input.ip,
      detail: `code=${result.code} ref=${reference} src=${input.source} amt=₦${grossAmount} score=${result.riskScore}`,
    });
  }

  return result;
}

// ---------------------------------------------------------------------------
// Auto-Restore Expiry Evaluation (24h from initial failure/queue)
// ---------------------------------------------------------------------------

/**
 * Determines whether a queued/failed withdrawal has exceeded the auto-restore window.
 * Anchors to the EARLIEST valid timestamp among:
 *   `metadata.failed_at`, `metadata.queued_at`, `metadata.ambiguous_error_at`, `created_at`
 * so admin retries (`metadata.last_retry_at`) NEVER reset the 24-hour clock.
 */
export function isWithdrawalExpiredForAutoRestore(
  payment: {
    created_at?: string | null;
    metadata?: Record<string, any> | null;
  } | null | undefined,
  hours: number = DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS,
  nowMs: number = Date.now()
): boolean {
  if (!payment) return false;
  const safeHours = Number.isFinite(hours) && hours > 0 ? hours : DEFAULT_WITHDRAWAL_AUTO_RESTORE_HOURS;
  const meta = payment.metadata && typeof payment.metadata === "object" ? payment.metadata : {};

  const primaryCandidates = [
    meta.failed_at,
    meta.queued_at,
    meta.ambiguous_error_at,
    payment.created_at,
  ];

  let earliestMs = Infinity;
  for (const raw of primaryCandidates) {
    if (!raw) continue;
    const ms = Date.parse(String(raw));
    if (Number.isFinite(ms) && ms > 0 && ms < earliestMs) {
      earliestMs = ms;
    }
  }

  // Only fall back to last_retry_at if no primary anchor exists at all
  if (!Number.isFinite(earliestMs) && meta.last_retry_at) {
    const ms = Date.parse(String(meta.last_retry_at));
    if (Number.isFinite(ms) && ms > 0) earliestMs = ms;
  }

  if (!Number.isFinite(earliestMs)) return false;
  return nowMs - earliestMs >= safeHours * 3_600_000;
}

// ---------------------------------------------------------------------------
// S2S HMAC-SHA-384 Signature Verification (±60s replay window)
// ---------------------------------------------------------------------------

export function verifyS2SGateSignature(
  headers: Headers | Record<string, string | string[] | undefined>,
  rawBody: string
): { valid: boolean; reason?: string } {
  const secret = getS2SSecret();
  if (!secret) {
    return { valid: false, reason: "WITHDRAWAL_GATE_SECRET is not configured." };
  }

  const tsRaw =
    readHeader(headers, "x-gate-timestamp") || readHeader(headers, "x-xea-timestamp");
  const sigRaw =
    readHeader(headers, "x-gate-signature") || readHeader(headers, "x-xea-signature");

  if (!tsRaw || !sigRaw) {
    return { valid: false, reason: "Missing S2S timestamp or signature header." };
  }

  const tsNum = Number(tsRaw);
  if (!Number.isFinite(tsNum) || tsNum <= 0) {
    return { valid: false, reason: "Invalid S2S timestamp header." };
  }

  // Support both unix seconds and unix milliseconds
  const tsSeconds = tsNum > 1e12 ? Math.floor(tsNum / 1000) : Math.floor(tsNum);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsSeconds) > S2S_MAX_SKEW_SECONDS) {
    return { valid: false, reason: "S2S signature timestamp outside ±60s replay window." };
  }

  const cleanSig = sigRaw.replace(/^sha384=/i, "").trim();
  const payload = `${tsRaw}.${rawBody}`;
  if (!verifyHmacSha384Hex(secret, payload, cleanSig)) {
    return { valid: false, reason: "Invalid S2S HMAC-SHA-384 signature." };
  }

  return { valid: true };
}

// ---------------------------------------------------------------------------
// Phone Verification Attempt Lockout (5 attempts / 45 min)
// ---------------------------------------------------------------------------

function phoneAttemptsKey(email: string): string {
  return `wallet_phone_fail:${String(email || "").toLowerCase().trim()}`;
}

export async function checkPhoneAttemptLockout(email: string): Promise<PhoneLockoutStatus> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) {
    return { locked: false, attempts: 0, remainingAttempts: PHONE_MAX_ATTEMPTS, retryAfterSeconds: 0 };
  }

  const nowMs = Date.now();

  if (isRedisReady() && typeof (redisConnection as any)?.get === "function") {
    try {
      const key = phoneAttemptsKey(cleanEmail);
      const raw = await redisConnection.get(key);
      const attempts = Math.max(0, Number(raw) || 0);
      if (attempts >= PHONE_MAX_ATTEMPTS) {
        let ttl = PHONE_LOCKOUT_SECONDS;
        if (typeof (redisConnection as any)?.ttl === "function") {
          const rTtl = Number(await redisConnection.ttl(key).catch(() => PHONE_LOCKOUT_SECONDS));
          if (Number.isFinite(rTtl) && rTtl > 0) ttl = rTtl;
        }
        return {
          locked: true,
          attempts,
          remainingAttempts: 0,
          retryAfterSeconds: ttl,
        };
      }
      return {
        locked: false,
        attempts,
        remainingAttempts: Math.max(0, PHONE_MAX_ATTEMPTS - attempts),
        retryAfterSeconds: 0,
      };
    } catch {}
  }

  const entry = memPhoneAttempts.get(cleanEmail);
  if (entry && entry.expiresAt > nowMs) {
    const locked = entry.count >= PHONE_MAX_ATTEMPTS;
    return {
      locked,
      attempts: entry.count,
      remainingAttempts: Math.max(0, PHONE_MAX_ATTEMPTS - entry.count),
      retryAfterSeconds: locked ? Math.max(1, Math.ceil((entry.expiresAt - nowMs) / 1000)) : 0,
    };
  }
  if (entry) memPhoneAttempts.delete(cleanEmail);

  return { locked: false, attempts: 0, remainingAttempts: PHONE_MAX_ATTEMPTS, retryAfterSeconds: 0 };
}

const ATOMIC_PHONE_FAIL_LUA = `
local current = redis.call("INCR", KEYS[1])
local lockoutSecs = tonumber(ARGV[1])
if current == 1 then
  redis.call("EXPIRE", KEYS[1], lockoutSecs)
end
local ttl = redis.call("TTL", KEYS[1])
if ttl < 0 then
  redis.call("EXPIRE", KEYS[1], lockoutSecs)
  ttl = lockoutSecs
end
return { current, ttl }
`;

export async function recordFailedPhoneAttempt(email: string): Promise<PhoneLockoutStatus> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) {
    return { locked: false, attempts: 0, remainingAttempts: PHONE_MAX_ATTEMPTS, retryAfterSeconds: 0 };
  }

  const nowMs = Date.now();

  if (isRedisReady()) {
    const key = phoneAttemptsKey(cleanEmail);
    try {
      if (typeof (redisConnection as any)?.eval === "function") {
        const res = (await redisConnection.eval(
          ATOMIC_PHONE_FAIL_LUA,
          1,
          key,
          String(PHONE_LOCKOUT_SECONDS)
        )) as [number, number] | null;
        if (Array.isArray(res)) {
          const attempts = Math.max(1, Number(res[0]) || 1);
          const ttl = Math.max(1, Number(res[1]) || PHONE_LOCKOUT_SECONDS);
          const locked = attempts >= PHONE_MAX_ATTEMPTS;
          return {
            locked,
            attempts,
            remainingAttempts: Math.max(0, PHONE_MAX_ATTEMPTS - attempts),
            retryAfterSeconds: locked ? ttl : 0,
          };
        }
      } else if (typeof (redisConnection as any)?.incr === "function") {
        const attempts = Number(await redisConnection.incr(key)) || 1;
        if (attempts === 1 && typeof (redisConnection as any)?.expire === "function") {
          await redisConnection.expire(key, PHONE_LOCKOUT_SECONDS).catch(() => {});
        }
        const locked = attempts >= PHONE_MAX_ATTEMPTS;
        return {
          locked,
          attempts,
          remainingAttempts: Math.max(0, PHONE_MAX_ATTEMPTS - attempts),
          retryAfterSeconds: locked ? PHONE_LOCKOUT_SECONDS : 0,
        };
      }
    } catch {}
  }

  const existing = memPhoneAttempts.get(cleanEmail);
  let nextCount = 1;
  let expiresAt = nowMs + PHONE_LOCKOUT_SECONDS * 1000;
  if (existing && existing.expiresAt > nowMs) {
    nextCount = existing.count + 1;
    expiresAt = existing.expiresAt;
  }
  memPhoneAttempts.set(cleanEmail, { count: nextCount, expiresAt });
  const locked = nextCount >= PHONE_MAX_ATTEMPTS;
  return {
    locked,
    attempts: nextCount,
    remainingAttempts: Math.max(0, PHONE_MAX_ATTEMPTS - nextCount),
    retryAfterSeconds: locked ? Math.max(1, Math.ceil((expiresAt - nowMs) / 1000)) : 0,
  };
}

export async function clearFailedPhoneAttempts(email: string): Promise<void> {
  const cleanEmail = String(email || "").toLowerCase().trim();
  if (!cleanEmail) return;
  memPhoneAttempts.delete(cleanEmail);
  if (isRedisReady() && typeof (redisConnection as any)?.del === "function") {
    try {
      await redisConnection.del(phoneAttemptsKey(cleanEmail));
    } catch {}
  }
}
