import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { getUserCurrencyEdge } from "../_shared/adPricing.ts";
import { checkAccountBlockedEdge, getVerifiedUserEmail } from "../_shared/auth.ts";
import {
  AFFILIATE_EMAILS,
  errorResponse,
  handleCorsOptions,
  jsonResponse,
  withCors,
} from "../_shared/cors.ts";
import {
  decryptSensitiveFieldEdge,
  encryptSensitiveFieldEdge,
  getPhoneBlindHashCandidatesEdge,
  matchesCandidatePhoneHashEdge,
} from "../_shared/crypto.ts";
import { deductWalletAtomic, refundWalletAtomic } from "../_shared/paymentActivation.ts";
import {
  calculateTransferFee,
  getActiveGateway,
  initiatePayoutWithProvider,
  listBanksWithProvider,
  resolveBankAccountWithProvider,
} from "../_shared/payoutProvider.ts";
import { normalizeNigerianAccountNumberEdge } from "../_shared/koraDisbursement.ts";
import { checkEdgeRateLimit, isUpstashQuotaCircuitOpen, upstashPipeline } from "../_shared/rateLimit.ts";
import {
  checkEdgeFinancialSecurityGuards,
  checkEdgeRedisSecurityHold,
} from "../_shared/securityControls.ts";
import { verifyTransactionPinEdge } from "../_shared/walletPin.ts";
import { recordWithdrawalLedgerSealEdge } from "../_shared/ledgerSeal.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";

const MAX_PHONE_FAILURES = 5;
const PHONE_LOCKOUT_SECONDS = 45 * 60;
const MAX_LOCAL_PHONE_BUCKETS = 2000;
const localPhoneFailBuckets = new Map<string, { count: number; resetAt: number }>();
const MAX_LOCAL_WD_LOCKS = 2000;
const localWithdrawalLocks = new Map<string, { owner: string; expiresAt: number }>();

function normalizeLast10Digits(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function sanitizeWithdrawalClientIp(raw: string): string {
  const clean = raw.trim().toLowerCase();
  if (!clean) return "unknown";
  if (/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(clean)) {
    if (clean === "0.0.0.0") return "unknown";
    return clean.split(".").every((o) => Number(o) <= 255) ? clean : "unknown";
  }
  if (!clean.includes(":") || clean.length > 45 || !/^[0-9a-f:.]+$/.test(clean)) {
    return "unknown";
  }
  try {
    const parsed = new URL(`http://[${clean}]/`).hostname;
    if (!parsed.startsWith("[") || !parsed.endsWith("]")) return "unknown";
    const ipv6 = parsed.slice(1, -1);
    if (ipv6 === "::") return "unknown";
    const mapped = ipv6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const hi = parseInt(mapped[1], 16);
      const lo = parseInt(mapped[2], 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return v4 === "0.0.0.0" ? "unknown" : v4;
    }
    return ipv6;
  } catch {
    return "unknown";
  }
}

const ALLOWED_WITHDRAWAL_ACTIONS = new Set([
  "banks",
  "beneficiaries",
  "resolve",
  "initiate",
]);

function normalizeWithdrawalAction(body: Record<string, unknown> | null | undefined): string {
  const raw =
    body?.action !== undefined && body?.action !== null && body?.action !== ""
      ? body.action
      : "banks";
  return typeof raw === "string" ? raw.toLowerCase().trim() : "";
}

function getTrustedClientIp(req: Request): string {
  const cfIp = (req.headers.get("cf-connecting-ip") || "").trim();
  if (cfIp) return sanitizeWithdrawalClientIp(cfIp);
  const realIp = (req.headers.get("x-real-ip") || "").trim();
  if (realIp) return sanitizeWithdrawalClientIp(realIp);
  const xff = (req.headers.get("x-forwarded-for") || "").trim();
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return sanitizeWithdrawalClientIp(parts[parts.length - 1]);
  }
  return "unknown";
}

function isProductionEdge(): boolean {
  const env = (
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("NODE_ENV") ||
    ""
  ).toLowerCase().trim();
  if (env === "development" || env === "dev" || env === "test" || env === "local") {
    return false;
  }
  if (env === "production" || env === "prod") return true;
  if (Deno.env.get("DENO_DEPLOYMENT_ID")) return true;
  const supaUrl = (Deno.env.get("SUPABASE_URL") || "").toLowerCase();
  return supaUrl.includes(".supabase.co");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function checkPhoneAttemptLockoutEdge(
  cleanEmail: string,
): Promise<{ locked: boolean; retryAfter: number }> {
  const key = `wallet_phone_fail:${cleanEmail}`;
  const res = await upstashPipeline([["GET", key], ["TTL", key]]).catch(() => null);
  if (res) {
    const count = Number(res[0]?.result ?? 0);
    const ttl = Number(res[1]?.result ?? -1);
    if (count >= MAX_PHONE_FAILURES) {
      return { locked: true, retryAfter: ttl > 0 ? ttl : PHONE_LOCKOUT_SECONDS };
    }
    return { locked: false, retryAfter: 0 };
  }
  const now = Date.now();
  const local = localPhoneFailBuckets.get(key);
  if (local && local.resetAt > now && local.count >= MAX_PHONE_FAILURES) {
    return {
      locked: true,
      retryAfter: Math.max(1, Math.ceil((local.resetAt - now) / 1000)),
    };
  }
  if (local && local.resetAt <= now) {
    localPhoneFailBuckets.delete(key);
  }
  return { locked: false, retryAfter: 0 };
}

async function recordFailedPhoneAttemptEdge(
  cleanEmail: string,
): Promise<{ locked: boolean; retryAfter: number }> {
  const key = `wallet_phone_fail:${cleanEmail}`;
  const res = await upstashPipeline([
    ["INCR", key],
    ["TTL", key],
  ]).catch(() => null);
  if (res) {
    const count = Number(res[0]?.result ?? 1);
    let ttl = Number(res[1]?.result ?? -1);
    if (count === 1 || ttl < 0) {
      await upstashPipeline([["EXPIRE", key, PHONE_LOCKOUT_SECONDS]]).catch(() => null);
      ttl = PHONE_LOCKOUT_SECONDS;
    }
    if (count >= MAX_PHONE_FAILURES) {
      return { locked: true, retryAfter: ttl > 0 ? ttl : PHONE_LOCKOUT_SECONDS };
    }
    return { locked: false, retryAfter: 0 };
  }
  const now = Date.now();
  const existing = localPhoneFailBuckets.get(key);
  if (!existing || existing.resetAt <= now) {
    if (localPhoneFailBuckets.size >= MAX_LOCAL_PHONE_BUCKETS) {
      const oldestKey = localPhoneFailBuckets.keys().next().value;
      if (oldestKey) localPhoneFailBuckets.delete(oldestKey);
    }
    localPhoneFailBuckets.set(key, {
      count: 1,
      resetAt: now + PHONE_LOCKOUT_SECONDS * 1000,
    });
    return { locked: false, retryAfter: 0 };
  }
  existing.count += 1;
  if (existing.count >= MAX_PHONE_FAILURES) {
    return {
      locked: true,
      retryAfter: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
    };
  }
  return { locked: false, retryAfter: 0 };
}

async function clearFailedPhoneAttemptsEdge(cleanEmail: string): Promise<void> {
  const key = `wallet_phone_fail:${cleanEmail}`;
  localPhoneFailBuckets.delete(key);
  await upstashPipeline([["DEL", key]]).catch(() => null);
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return handleCorsOptions(req);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json().catch(() => ({}));
    const action = normalizeWithdrawalAction(body);

    // IP-based rate limiting across all withdrawal actions (prevents scraping/brute storms)
    const ipRateLimits: Record<string, { limit: number; windowSec: number }> = {
      banks: { limit: 60, windowSec: 60 },
      beneficiaries: { limit: 60, windowSec: 60 },
      resolve: { limit: 30, windowSec: 60 },
      initiate: { limit: 15, windowSec: 60 },
    };
    const rlActionKey = ALLOWED_WITHDRAWAL_ACTIONS.has(action)
      ? action
      : "other";
    const clientIp = getTrustedClientIp(req);
    const ipRlCfg = ipRateLimits[rlActionKey] || { limit: 40, windowSec: 60 };
    const ipRl = await checkEdgeRateLimit(
      `withdrawals:ip:${rlActionKey}:${clientIp}`,
      ipRlCfg.limit,
      ipRlCfg.windowSec,
      { clientIp },
    );
    if (ipRl.blockedIp) {
      return withCors(
        errorResponse(
          "Access denied. This IP address is temporarily blocked for security reasons.",
          403,
          { code: "IP_BLOCKED" },
        ),
        req,
      );
    }
    if (!ipRl.allowed) {
      return withCors(
        errorResponse("Too many requests. Please wait a moment and try again.", 429, {
          retryAfter: ipRl.retryAfter,
        }),
        req,
      );
    }

    // Require JWT authentication BEFORE banks, resolve, and initiate actions
    const verifiedEmail = await getVerifiedUserEmail(req);
    if (!verifiedEmail) {
      return withCors(errorResponse("Please sign in again to continue.", 401), req);
    }

    const requestedEmail = (
      req.headers.get("x-user-email") || (typeof body?.email === "string" ? body.email : "")
    )
      .toLowerCase()
      .trim();

    if (
      verifiedEmail !== "service_role" &&
      requestedEmail &&
      verifiedEmail !== requestedEmail
    ) {
      return withCors(errorResponse("Session mismatch. Please sign in again.", 403), req);
    }

    const cleanEmail =
      verifiedEmail === "service_role" ? requestedEmail : verifiedEmail;
    if (!cleanEmail) {
      return withCors(errorResponse("Authentication required.", 401), req);
    }

    if (!ALLOWED_WITHDRAWAL_ACTIONS.has(action)) {
      return withCors(errorResponse("Unsupported withdrawal action.", 400), req);
    }

    // Per-user rate limiting + account block check in parallel (saves 1 RTT)
    const rateLimits: Record<string, { limit: number; windowSec: number }> = {
      banks: { limit: 30, windowSec: 60 },
      beneficiaries: { limit: 30, windowSec: 60 },
      resolve: { limit: 15, windowSec: 60 },
      initiate: { limit: 5, windowSec: 60 },
    };
    const rlCfg = rateLimits[rlActionKey] || { limit: 20, windowSec: 60 };
    const [blockStatus, rl] = await Promise.all([
      verifiedEmail !== "service_role"
        ? checkAccountBlockedEdge(supabase, cleanEmail)
        : Promise.resolve({ blocked: false as const }),
      checkEdgeRateLimit(
        `withdrawals:${rlActionKey}:${cleanEmail}`,
        rlCfg.limit,
        rlCfg.windowSec,
        { clientIp },
      ),
    ]);
    if (rl.blockedIp) {
      return withCors(
        errorResponse(
          "Access denied. This IP address is temporarily blocked for security reasons.",
          403,
          { code: "IP_BLOCKED" },
        ),
        req,
      );
    }
    if (blockStatus.blocked) {
      return withCors(
        errorResponse(
          blockStatus.message || "Your account is currently blocked from accessing Paayh.",
          403,
          {
            code: "ACCOUNT_BLOCKED",
            blocked: true,
            blockType: blockStatus.blockType || "permanent",
            blockedUntil: blockStatus.blockedUntil ?? null,
            reason: blockStatus.reason ?? null,
          },
        ),
        req,
      );
    }
    if (!rl.allowed) {
      return withCors(
        errorResponse("Too many requests. Please wait a moment and try again.", 429, {
          retryAfter: rl.retryAfter,
        }),
        req,
      );
    }

    if (action === "banks") {
      const res = await listBanksWithProvider();
      if (!res.success) {
        return withCors(errorResponse(res.error || "Unable to fetch bank list.", 503), req);
      }
      return withCors(jsonResponse({ provider: res.provider, banks: res.banks }), req);
    }

    if (action === "beneficiaries") {
      const benUserId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
      const benBaseQuery = supabase
        .from("payments")
        .select("id, reference, amount, status, type, description, metadata, created_at");
      const { data: rows, error: rowsErr } = await (
        benUserId ? benBaseQuery.eq("user_id", benUserId) : benBaseQuery.eq("user_email", cleanEmail)
      )
        .eq("type", "withdrawal")
        .order("created_at", { ascending: false })
        .limit(150);

      if (rowsErr) {
        return withCors(errorResponse("Could not load saved bank accounts.", 500), req);
      }

      const groups = new Map<string, Record<string, unknown>>();
      let totalWithdrawals = 0;

      for (const row of rows || []) {
        const statusNorm = String(row?.status || "").toLowerCase().trim();
        if (statusNorm === "failed" || statusNorm === "cancelled" || statusNorm === "reversed") {
          continue;
        }
        const meta = (row?.metadata && typeof row.metadata === "object"
          ? row.metadata
          : {}) as Record<string, unknown>;
        if (meta.admin_deleted === true) continue;

        const bankCode = String(meta.bankCode || meta.bank_code || "").trim();
        const bankName = String(meta.bankName || meta.bank_name || "Bank Account").trim();
        const rawAcct = String(
          meta.accountNumber || meta.account_number_enc || meta.account_number || "",
        ).trim();
        if (!bankCode || !rawAcct) continue;

        let plainAcct = rawAcct;
        if (/enc:v[12]:/i.test(rawAcct)) {
          const decrypted = await decryptSensitiveFieldEdge(rawAcct);
          if (!decrypted || /enc:v[12]:/i.test(decrypted)) continue;
          plainAcct = decrypted.trim();
        }
        const accountNumber = normalizeNigerianAccountNumberEdge(plainAcct);
        if (accountNumber.length !== 10) continue;

        const accountLast4 = String(meta.account_last4 || accountNumber.slice(-4)).slice(-4);
        let accountName = String(meta.accountName || meta.account_name || "").trim();
        if (accountName && /enc:v[12]:/i.test(accountName)) {
          const decryptedName = await decryptSensitiveFieldEdge(accountName);
          accountName = decryptedName && !/enc:v[12]:/i.test(decryptedName) ? decryptedName.trim() : "";
        }
        if (!accountName) accountName = "Saved Bank Account";

        const amt = Number(row?.amount || 0);
        const safeAmount = Number.isFinite(amt) && amt > 0 ? Math.round(amt * 100) / 100 : 0;
        const createdAt = row?.created_at ? String(row.created_at) : new Date(0).toISOString();
        const reference = String(row?.reference || "").trim();
        const itemId = String(row?.id || reference || `${bankCode}:${accountLast4}:${createdAt}`);
        const groupKey = `${bankCode}:${accountNumber}`;
        totalWithdrawals += 1;

        const historyItem = {
          id: itemId,
          reference,
          amount: safeAmount,
          status: statusNorm || "success",
          createdAt,
        };

        const existing = groups.get(groupKey) as {
          id: string;
          bankCode: string;
          bankName: string;
          accountNumber: string;
          accountLast4: string;
          accountName: string;
          withdrawalCount: number;
          totalAmountWithdrawn: number;
          lastAmountWithdrawn: number;
          lastWithdrawnAt: string;
          history: Array<Record<string, unknown>>;
        } | undefined;

        if (!existing) {
          groups.set(groupKey, {
            id: groupKey,
            bankCode,
            bankName,
            accountNumber,
            accountLast4,
            accountName,
            withdrawalCount: 1,
            totalAmountWithdrawn: safeAmount,
            lastAmountWithdrawn: safeAmount,
            lastWithdrawnAt: createdAt,
            history: [historyItem],
          });
        } else {
          existing.withdrawalCount += 1;
          existing.totalAmountWithdrawn =
            Math.round((existing.totalAmountWithdrawn + safeAmount) * 100) / 100;
          if (existing.accountName === "Saved Bank Account" && accountName !== "Saved Bank Account") {
            existing.accountName = accountName;
          }
          if (existing.bankName === "Bank Account" && bankName !== "Bank Account") {
            existing.bankName = bankName;
          }
          if ((Date.parse(createdAt) || 0) > (Date.parse(existing.lastWithdrawnAt) || 0)) {
            existing.lastWithdrawnAt = createdAt;
            existing.lastAmountWithdrawn = safeAmount;
          }
          if (existing.history.length < 10) {
            existing.history.push(historyItem);
          }
        }
      }

      const beneficiaries = Array.from(groups.values())
        .sort(
          (a, b) =>
            (Date.parse(String(b.lastWithdrawnAt || "")) || 0) -
            (Date.parse(String(a.lastWithdrawnAt || "")) || 0),
        )
        .slice(0, 20);

      return withCors(
        jsonResponse({
          beneficiaries,
          totalBeneficiaries: beneficiaries.length,
          totalWithdrawals,
        }),
        req,
      );
    }

    if (action === "resolve") {
      const accountNumber = normalizeNigerianAccountNumberEdge(
        body?.accountNumber || body?.account_number || "",
      );
      const bankCode = String(body?.bankCode || body?.bank_code || "").trim();
      if (!/^\d{10}$/.test(accountNumber) || !bankCode) {
        return withCors(
          errorResponse("Valid 10-digit account number and bank code are required.", 400),
          req,
        );
      }
      const res = await resolveBankAccountWithProvider(accountNumber, bankCode);
      if (!res.success) {
        const status = res.statusCode === 400 ? 400 : 502;
        return withCors(
          errorResponse(
            status === 400
              ? res.error || "Could not verify bank account. Please check the account number and bank."
              : "Could not verify this bank account right now. Please double-check your selected bank and 10-digit account number and try again.",
            status,
            { retryable: res.retryable !== false, deferred_verification: false },
          ),
          req,
        );
      }
      const rawResolvedName = String(res.account_name || "").trim();
      if (!rawResolvedName || /enc:v[12]:/i.test(rawResolvedName)) {
        return withCors(
          errorResponse(
            "Could not verify this bank account right now. Please try again.",
            502,
            { retryable: true, deferred_verification: false },
          ),
          req,
        );
      }
      return withCors(
        jsonResponse({
          provider: res.provider,
          account_number: res.account_number || accountNumber,
          account_name: rawResolvedName,
          accountName: rawResolvedName,
        }),
        req,
      );
    }

    if (action === "initiate") {
      const amount = Math.round(Number(body?.amount || 0) * 100) / 100;
      const bankCode = String(body?.bankCode || body?.bank_code || "").trim();
      const accountNumber = normalizeNigerianAccountNumberEdge(
        body?.accountNumber || body?.account_number || "",
      );
      const bankName = String(body?.bankName || body?.bank_name || "").trim();
      const pin = body?.pin ?? body?.walletPin ?? body?.transactionPin;
      const walletUnlockToken = body?.walletUnlockToken;
      const providedPhone = String(
        body?.phone || body?.phoneNumber || body?.registeredPhone || "",
      ).trim();

      if (!Number.isFinite(amount) || amount <= 0) {
        return withCors(
          errorResponse("Withdrawal amount must be greater than zero.", 400),
          req,
        );
      }
      if (!/^\d{10}$/.test(accountNumber) || !bankCode) {
        return withCors(
          errorResponse("Complete 10-digit bank account details are required.", 400),
          req,
        );
      }

      // Validate optional idempotency key early (reject invalid < 8 chars when provided)
      const headerIdemKey = (req.headers.get("x-idempotency-key") || "").trim();
      const bodyIdemKey =
        body?.idempotencyKey !== undefined && body?.idempotencyKey !== null
          ? String(body.idempotencyKey).trim()
          : body?.idempotency_key !== undefined && body?.idempotency_key !== null
            ? String(body.idempotency_key).trim()
            : "";
      const rawIdemKey = headerIdemKey || bodyIdemKey;
      const hasProvidedIdemKey = rawIdemKey.length > 0;
      if (
        hasProvidedIdemKey &&
        (rawIdemKey.length < 8 || rawIdemKey.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(rawIdemKey))
      ) {
        return withCors(
          errorResponse("Invalid idempotency key. Must be 8-128 characters using letters, numbers, '.', '_', ':', or '-'.", 400),
          req,
        );
      }

      // 0. Fetch security guards, deactivation tombstone, and single unified user row in parallel
      // (eliminates duplicate `users` SELECT and saves 2 full network RTTs on every withdrawal)
      const fetchUnifiedUser = async () => {
        const primary = await supabase
          .from("users")
          .select(
            "id, email, country, balance, withdrawal, phone, phone_hash, ad_account_status, suspended_until, security_hold_until, firstName, lastName, username, is_agent, agent_invites_count, is_affiliate, is_career, wallet_pin_hash, passphrase, wallet_pin_failed_attempts, wallet_pin_locked_until",
          )
          .eq("email", cleanEmail)
          .maybeSingle();
        if (
          !primary.error ||
          (!String(primary.error.message || "").includes("wallet_pin_") &&
            !String(primary.error.message || "").includes("security_hold_until") &&
            primary.error.code !== "42703")
        ) {
          return { data: primary.data, error: primary.error, hasLockCols: !primary.error };
        }
        const errMsg = String(primary.error.message || "").toLowerCase();
        const missingPinHash = errMsg.includes("wallet_pin_hash");
        const missingHold = errMsg.includes("security_hold_until");
        const fbCols = [
          "id",
          "email",
          "country",
          "balance",
          "withdrawal",
          "phone",
          "phone_hash",
          "ad_account_status",
          "suspended_until",
          ...(missingHold ? [] : ["security_hold_until"]),
          "firstName",
          "lastName",
          "username",
          "is_agent",
          "agent_invites_count",
          "is_affiliate",
          "is_career",
          ...(missingPinHash ? [] : ["wallet_pin_hash"]),
          "passphrase",
        ].join(", ");
        const fb = await supabase
          .from("users")
          .select(fbCols)
          .eq("email", cleanEmail)
          .maybeSingle();
        if (fb.error && fb.error.code === "42703") {
          const fbMin = await supabase
            .from("users")
            .select(
              "id, email, country, balance, withdrawal, phone, phone_hash, ad_account_status, suspended_until, firstName, lastName, username, is_affiliate, is_career, passphrase",
            )
            .eq("email", cleanEmail)
            .maybeSingle();
          return { data: fbMin.data, error: fbMin.error, hasLockCols: false };
        }
        return { data: fb.data, error: fb.error, hasLockCols: false };
      };

      const fetchWithdrawalTomb = async () => {
        const res = await supabase
          .from("deactivated_users")
          .select("email, reason, rejoined_at")
          .eq("email", cleanEmail)
          .maybeSingle();
        if (
          res?.error &&
          (String(res.error.code || "") === "42703" ||
            String(res.error.code || "") === "PGRST204" ||
            String(res.error.message || "").toLowerCase().includes("rejoined_at"))
        ) {
          return await supabase
            .from("deactivated_users")
            .select("email, reason")
            .eq("email", cleanEmail)
            .maybeSingle();
        }
        return res;
      };
      const [guard, tombRes, unifiedUserRes] = await Promise.all([
        checkEdgeFinancialSecurityGuards(supabase, cleanEmail, "withdrawal"),
        fetchWithdrawalTomb(),
        fetchUnifiedUser(),
      ]);

      if (!guard.allowed) {
        return withCors(
          errorResponse(
            guard.error || "Withdrawals are temporarily restricted.",
            guard.statusCode,
            guard.code ? { code: guard.code } : {},
          ),
          req,
        );
      }

      const wTomb = tombRes.data as { reason?: unknown; rejoined_at?: unknown } | null;
      const wTombReason = String(wTomb?.reason || "").toLowerCase().trim();
      const isWTombActive =
        Boolean(wTomb) &&
        (wTombReason === "admin_perm_banned" ||
          wTombReason === "perm_banned" ||
          wTombReason === "banned" ||
          wTomb.rejoined_at === null ||
          wTomb.rejoined_at === undefined ||
          wTomb.rejoined_at === "");
      if (isWTombActive) {
        return withCors(errorResponse("This account has been deactivated.", 403), req);
      }

      const { data: user, error: userErr, hasLockCols } = unifiedUserRes;
      if (userErr || !user) {
        return withCors(errorResponse("User profile not found.", 404), req);
      }

      // 1. Enforce mandatory Wallet PIN + DB brute-force lockout (reusing pre-fetched user row)
      const pinCheck = await verifyTransactionPinEdge(
        supabase,
        cleanEmail,
        pin,
        walletUnlockToken,
        { preFetchedUser: user as Record<string, unknown>, hasLockCols },
      );
      if (!pinCheck.valid) {
        return withCors(
          errorResponse(pinCheck.error || "Invalid Wallet PIN.", pinCheck.statusCode, {
            ...(pinCheck.code ? { code: pinCheck.code } : {}),
            attemptsLeft: pinCheck.attemptsLeft,
            retryAfter: pinCheck.retryAfter,
          }),
          req,
        );
      }

      const isUsdUser = getUserCurrencyEdge(user.country) === "USD";
      const minWithdrawalNgn = isUsdUser ? 1500 : 165;
      if (amount < minWithdrawalNgn) {
        return withCors(
          errorResponse(
            isUsdUser
              ? "Minimum withdrawal amount is $1.00 (₦1,500)."
              : "Minimum withdrawal amount is ₦165.",
            400,
          ),
          req,
        );
      }

      if (
        user.ad_account_status === "banned" ||
        user.ad_account_status === "perm_banned" ||
        user.ad_account_status === "temp_blocked" ||
        user.ad_account_status === "suspended" ||
        user.ad_account_status === "deactivated" ||
        (user.suspended_until && new Date(user.suspended_until).getTime() > Date.now())
      ) {
        return withCors(errorResponse("Your account is restricted from withdrawals.", 403), req);
      }

      const withdrawalHold = await checkEdgeRedisSecurityHold(
        cleanEmail,
        user.security_hold_until,
        "security_hold_until" in user,
      );
      if (withdrawalHold.active) {
        return withCors(
          errorResponse(
            "Withdrawals, outgoing and incoming transfers, and wallet payments are temporarily paused for 24 hours following a Wallet PIN reset, PIN change, or phone number change.",
            403,
            withdrawalHold.holdUntilIso ? { securityHoldUntil: withdrawalHold.holdUntilIso } : {},
          ),
          req,
        );
      }

      // 3. Enforce registered phone verification + distributed failure lockout (5 fails / 45 min)
      const phoneLock = await checkPhoneAttemptLockoutEdge(cleanEmail);
      if (phoneLock.locked) {
        return withCors(
          errorResponse(
            "Too many failed phone verification attempts. Please wait before trying again.",
            429,
            { retryAfter: phoneLock.retryAfter },
          ),
          req,
        );
      }

      const inputDigits = normalizeLast10Digits(providedPhone);
      if (inputDigits.length < 10) {
        return withCors(
          errorResponse(
            "Registered phone number verification is required to withdraw.",
            400,
          ),
          req,
        );
      }

      const decryptedStoredPhone = user.phone
        ? (await decryptSensitiveFieldEdge(String(user.phone))) || ""
        : "";
      const isPlaceholderPhone = decryptedStoredPhone.trim().toUpperCase().startsWith("PLACEHOLDER");
      const storedDigits = isPlaceholderPhone ? "" : normalizeLast10Digits(decryptedStoredPhone);
      const inputHashCandidates = await getPhoneBlindHashCandidatesEdge(providedPhone);
      const phoneMatches =
        (!isPlaceholderPhone && storedDigits.length >= 10 && storedDigits === inputDigits) ||
        (!isPlaceholderPhone &&
          Boolean(user.phone_hash) &&
          matchesCandidatePhoneHashEdge(inputHashCandidates, String(user.phone_hash)));

      if (!storedDigits && !user.phone_hash) {
        return withCors(
          errorResponse(
            "Please update your profile with a verified phone number before withdrawing.",
            403,
          ),
          req,
        );
      }
      if (!phoneMatches) {
        const failRes = await recordFailedPhoneAttemptEdge(cleanEmail);
        if (failRes.locked) {
          return withCors(
            errorResponse(
              "Too many failed phone verification attempts. Please wait before trying again.",
              429,
              { retryAfter: failRes.retryAfter },
            ),
            req,
          );
        }
        return withCors(
          errorResponse(
            "Phone number does not match the registered phone number on this account.",
            403,
          ),
          req,
        );
      }
      const phoneLast4 = inputDigits.slice(-4);

      // 4. Clear failed phone attempts and resolve bank account server-side in parallel
      // (never trust client-supplied accountName)
      const [, resolvedBank] = await Promise.all([
        clearFailedPhoneAttemptsEdge(cleanEmail),
        resolveBankAccountWithProvider(accountNumber, bankCode),
      ]);
      if (!resolvedBank.success || !resolvedBank.account_name) {
        const status = resolvedBank.statusCode === 400 ? 400 : 502;
        return withCors(
          errorResponse(
            resolvedBank.error ||
              "Could not verify bank account details. Please check your account number and bank.",
            status,
            { retryable: resolvedBank.retryable !== false },
          ),
          req,
        );
      }
      const verifiedAccountName = resolvedBank.account_name;

      // 5. User bears ALL charges: Kora fee (₦53.75) + Paayh fee (₦10 NGN / $0.01 = ₦15 USD)
      const primaryProvider = getActiveGateway();
      const koraFee = calculateTransferFee(amount, primaryProvider);
      const paayhFee = isUsdUser ? 15 : 10;
      const quotedFee = Math.round((koraFee + paayhFee) * 100) / 100;
      const netAmount = Math.round((amount - quotedFee) * 100) / 100;
      if (netAmount < 100) {
        return withCors(
          errorResponse(
            netAmount <= 0
              ? `Withdrawal amount must exceed the ₦${quotedFee.toFixed(2)} total fee (₦${koraFee.toFixed(2)} Kora + ₦${paayhFee.toFixed(2)} Paayh).`
              : `Net payout amount after ₦${quotedFee.toFixed(2)} total fee (₦${koraFee.toFixed(2)} Kora + ₦${paayhFee.toFixed(2)} Paayh) must be at least ₦100 (minimum gross withdrawal: ₦${Math.ceil(100 + quotedFee)}).`,
            400,
          ),
          req,
        );
      }
      if (netAmount > 2_000_000) {
        return withCors(
          errorResponse(
            "Net payout amount cannot exceed ₦2,000,000 per transfer.",
            400,
          ),
          req,
        );
      }

      // Flush sharded agent commissions & affiliate platform yield into users.balance BEFORE balance check
      const needsAgentFlush =
        Boolean(user.is_agent) || Number(user.agent_invites_count || 0) > 0;
      const needsAffiliateFlush =
        Boolean(user.is_affiliate) ||
        Boolean(user.is_career) ||
        AFFILIATE_EMAILS.has(cleanEmail);
      let availableBalance = Number(user.balance || 0);
      if (needsAgentFlush || needsAffiliateFlush) {
        const flushJobs: Promise<unknown>[] = [];
        if (needsAgentFlush) {
          flushJobs.push(
            Promise.resolve(
              supabase.rpc("flush_agent_commission_shards_atomic", {
                p_target_email: cleanEmail,
              }),
            ).catch(() => {}),
          );
        }
        if (needsAffiliateFlush) {
          flushJobs.push(
            Promise.resolve(
              supabase.rpc("flush_affiliate_yield_shards_atomic", {
                p_target_email: cleanEmail,
              }),
            ).catch(() => {}),
          );
        }
        await Promise.all(flushJobs);
        const { data: refreshedBalRow } = await supabase
          .from("users")
          .select("balance")
          .eq("email", cleanEmail)
          .maybeSingle();
        if (refreshedBalRow && typeof refreshedBalRow.balance !== "undefined") {
          availableBalance = Number(refreshedBalRow.balance || 0);
        }
      }

      const UNWITHDRAWABLE_RESERVE_NGN = 100;
      const minStartingBalanceNgn = minWithdrawalNgn + UNWITHDRAWABLE_RESERVE_NGN;
      const reserveMsg = isUsdUser
        ? "Need $1.07 (₦1,600) balance ($1.00 min + $0.07 reserve)."
        : "Need ₦265.00 balance (₦165.00 min + ₦100.00 reserve).";
      if (amount > availableBalance) {
        return withCors(
          errorResponse("Insufficient fund", 400),
          req,
        );
      }
      if (
        availableBalance < minStartingBalanceNgn ||
        availableBalance - amount < UNWITHDRAWABLE_RESERVE_NGN
      ) {
        return withCors(
          errorResponse(reserveMsg, 400),
          req,
        );
      }

      const idemSeed =
        rawIdemKey.length >= 8
          ? `${cleanEmail}:${rawIdemKey}`
          : `${cleanEmail}|${amount}|${bankCode}|${accountNumber}|${Math.floor(Date.now() / 15_000)}`;
      const hashHex = (await sha256Hex(idemSeed)).slice(0, 24);
      const reference = rawIdemKey.length >= 8 ? `trsf_${hashHex}` : `trsf_auto_${hashHex}`;
      const accountLast4 = accountNumber.slice(-4);
      const ipHash = clientIp && clientIp !== "unknown" ? await sha256Hex(clientIp) : null;
      const uaRaw = (req.headers.get("user-agent") || "").trim();
      const uaHash = uaRaw ? await sha256Hex(uaRaw) : null;

      const writeSecurityAudit = async (params: {
        decision: string;
        riskScore: number;
        reasons: string[];
      }): Promise<void> => {
        try {
          await supabase.from("withdrawal_security_audits").insert([
            {
              reference,
              user_email: cleanEmail,
              source: "edge_initiate",
              decision: params.decision,
              risk_score: params.riskScore,
              reasons: params.reasons,
              gross_amount: amount,
              net_amount: netAmount,
              bank_code: bankCode,
              account_last4: accountLast4,
              ip_hash: ipHash,
              ua_hash: uaHash,
              actor_email: cleanEmail,
            },
          ]);
        } catch (auditErr) {
          console.error("withdrawal_security_audits insert failed:", auditErr);
        }
      };

      const wdLockKey = `lock:wallet:${cleanEmail}`;
      const wdLockOwner = crypto.randomUUID();
      const wdLockNow = Date.now();
      const existingLocalWdLock = localWithdrawalLocks.get(wdLockKey);
      if (existingLocalWdLock && existingLocalWdLock.expiresAt > wdLockNow) {
        return withCors(
          errorResponse(
            "Another wallet transaction is currently in progress. Please wait a few seconds and retry.",
            429,
          ),
          req,
        );
      }
      if (localWithdrawalLocks.size >= MAX_LOCAL_WD_LOCKS) {
        for (const [k, v] of localWithdrawalLocks.entries()) {
          if (v.expiresAt <= wdLockNow) localWithdrawalLocks.delete(k);
        }
        if (localWithdrawalLocks.size >= MAX_LOCAL_WD_LOCKS) {
          return withCors(
            errorResponse(
              "Withdrawal service is currently busy. Please try again in a moment.",
              503,
            ),
            req,
          );
        }
      }
      localWithdrawalLocks.set(wdLockKey, { owner: wdLockOwner, expiresAt: wdLockNow + 90_000 });

      const wdLockRes = await upstashPipeline([["SET", wdLockKey, wdLockOwner, "NX", "EX", 90]]).catch(
        () => null,
      );
      if (!wdLockRes) {
        if (isUpstashQuotaCircuitOpen()) {
          // Explicit Upstash quota exhaustion: proceed under L1 per-isolate mutex + durable Postgres
          // deduct_wallet_atomic (`wallet_atomic_ops` unique key + `users FOR UPDATE` row lock).
          // Automatically resumes distributed Redis locking once Upstash quota resets/upgrades.
          console.warn(
            "withdrawals-action: Upstash quota exceeded; using L1 mutex + Postgres deduct_wallet_atomic lock/idempotency.",
          );
        } else if (isProductionEdge()) {
          if (localWithdrawalLocks.get(wdLockKey)?.owner === wdLockOwner) {
            localWithdrawalLocks.delete(wdLockKey);
          }
          return withCors(
            errorResponse(
              "Withdrawal service is temporarily unavailable. Please try again in a moment.",
              503,
            ),
            req,
          );
        } else {
          console.warn("withdrawals-action: Upstash unavailable in non-production; continuing without distributed lock.");
        }
      } else if (wdLockRes[0]?.result !== "OK") {
        if (localWithdrawalLocks.get(wdLockKey)?.owner === wdLockOwner) {
          localWithdrawalLocks.delete(wdLockKey);
        }
        return withCors(
          errorResponse(
            "Another wallet transaction is currently in progress. Please wait a few seconds and retry.",
            429,
          ),
          req,
        );
      }

      try {
      // 5b. Detect whether this bank account has previously succeeded for this user via full account_hash (never account_last4)
      const unifiedUserId = (unifiedUserRes?.data as Record<string, unknown> | null)?.id;
      let withdrawalUserId: string | null = unifiedUserId ? String(unifiedUserId) : null;
      if (withdrawalUserId) {
        primeUserIdCacheEdge(cleanEmail, withdrawalUserId);
      } else {
        withdrawalUserId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
      }
      const accountHash = await sha256Hex(`${bankCode.trim()}:${accountNumber.trim()}`);
      let isNewBankAccount = true;
      try {
        const priorSnakeBase = supabase.from("payments").select("id");
        const priorCamelBase = supabase.from("payments").select("id");
        const [{ data: priorSnake }, { data: priorCamel }] = await Promise.all([
          (withdrawalUserId
            ? priorSnakeBase.eq("user_id", withdrawalUserId)
            : priorSnakeBase.eq("user_email", cleanEmail))
            .eq("type", "withdrawal")
            .eq("status", "success")
            .contains("metadata", { bank_code: bankCode, account_hash: accountHash })
            .limit(1)
            .maybeSingle(),
          (withdrawalUserId
            ? priorCamelBase.eq("user_id", withdrawalUserId)
            : priorCamelBase.eq("user_email", cleanEmail))
            .eq("type", "withdrawal")
            .eq("status", "success")
            .contains("metadata", { bankCode, account_hash: accountHash })
            .limit(1)
            .maybeSingle(),
        ]);
        if (priorSnake || priorCamel) {
          isNewBankAccount = false;
        }
      } catch {
        isNewBankAccount = true;
      }

      // 5c. Enforce durable SQL security gate BEFORE atomic wallet deduction
      const { data: gateData, error: gateErr } = await supabase.rpc(
        "evaluate_withdrawal_security_gate",
        {
          p_user_email: cleanEmail,
          p_reference: reference,
          p_source: "edge_initiate",
          p_mode: "pre_debit",
          p_gross_amount: amount,
          p_net_amount: netAmount,
          p_bank_code: bankCode,
          p_account_last4: accountLast4,
          p_is_new_bank: isNewBankAccount,
          p_deferred_verify: false,
          p_actor_email: cleanEmail,
        },
      );

      let gateDecision = "block";
      let gateRiskScore = 0;
      let gateReasons: string[] = [];
      let gateCode = "";
      let gateAutoRestoreHours = 24;

      if (gateErr || !gateData) {
        console.error("evaluate_withdrawal_security_gate error:", gateErr?.message || "empty_response");
        if (isProductionEdge()) {
          await writeSecurityAudit({
            decision: "block",
            riskScore: 100,
            reasons: ["security_gate_unavailable"],
          });
          return withCors(
            errorResponse(
              "Unable to verify withdrawal security checks right now. Please try again shortly.",
              503,
            ),
            req,
          );
        }
        // Non-production dev fallback: hold for review rather than allowing unverified instant payout
        gateDecision = "hold_review";
        gateRiskScore = 50;
        gateReasons = ["security_gate_rpc_unavailable_dev"];
      } else {
        gateDecision = String(gateData.decision || "block").toLowerCase();
        gateRiskScore = Number(gateData.risk_score ?? 0);
        gateReasons = Array.isArray(gateData.reasons)
          ? gateData.reasons.map((r: unknown) => String(r))
          : [];
        gateCode = String(gateData.code || "");
        const rawRestoreHours = Number(gateData.auto_restore_hours);
        if (Number.isFinite(rawRestoreHours) && rawRestoreHours > 0) {
          gateAutoRestoreHours = rawRestoreHours;
        }
      }

      if (gateDecision === "block") {
        await writeSecurityAudit({
          decision: "block",
          riskScore: gateRiskScore,
          reasons: gateReasons,
        });
        return withCors(
          errorResponse(
            gateCode === "GLOBAL_OUTFLOW_CAP"
              ? "Withdrawals are temporarily paused for security review. Please try again later."
              : "This withdrawal could not be processed right now. Please try again later or contact support.",
            403,
            { code: gateCode === "GLOBAL_OUTFLOW_CAP" ? "WITHDRAWALS_PAUSED" : "WITHDRAWAL_BLOCKED" },
          ),
          req,
        );
      }

      const rawInstantMax = Number(
        (gateData as Record<string, unknown> | null)?.instant_max_ngn ??
          Deno.env.get("WITHDRAWAL_INSTANT_MAX_NGN") ??
          50_000,
      );
      const instantMaxNgn =
        Number.isFinite(rawInstantMax) && rawInstantMax > 0 ? rawInstantMax : 50_000;
      if (gateDecision === "allow" && amount >= instantMaxNgn) {
        gateDecision = "hold_review";
        gateRiskScore = Math.max(gateRiskScore, 60);
        if (!gateReasons.includes("amount_above_instant_approval_threshold")) {
          gateReasons.push("amount_above_instant_approval_threshold");
        }
      }

      const isHoldReview = gateDecision === "hold_review";

      // Encrypt accountNumber before debiting so queued/retriable records never store plaintext account numbers
      let encryptedAccountNumber: string;
      try {
        const enc = await encryptSensitiveFieldEdge(accountNumber);
        if (!enc) throw new Error("Encryption returned empty value.");
        encryptedAccountNumber = enc;
      } catch (encErr) {
        console.error("Failed to encrypt withdrawal account number:", encErr);
        return withCors(
          errorResponse(
            "Unable to secure withdrawal details right now. Please try again shortly.",
            500,
          ),
          req,
        );
      }

      // 6. Atomic wallet deduction BEFORE disbursement (reason='withdrawal_debit' keeps users.withdrawal in sync)
      const deduction = await deductWalletAtomic(
        supabase,
        cleanEmail,
        amount,
        "withdrawal_debit",
        reference,
      );
      if (!deduction.success) {
        const status =
          deduction.code === "IDEMPOTENCY_CONFLICT"
            ? 409
            : deduction.code === "LOCK_TIMEOUT" || deduction.rpcFailed
              ? 503
              : 400;
        return withCors(
          errorResponse(
            deduction.error || "Insufficient fund",
            status,
            {
              ...(deduction.code ? { code: deduction.code } : {}),
              ...(deduction.rpcFailed ? { needs_reconciliation: true, reference } : {}),
            },
          ),
          req,
        );
      }
      if (deduction.alreadyProcessed) {
        return withCors(
          errorResponse(
            "Duplicate withdrawal request detected. This withdrawal has already been processed.",
            409,
            { already_processed: true, reference },
          ),
          req,
        );
      }

      const nowIso = new Date().toISOString();
      const paayhFeeCurrency = isUsdUser ? "USD" : "NGN";
      let basePaymentMetadata: Record<string, unknown> = {
        provider: primaryProvider,
        fee: quotedFee,
        kora_fee: koraFee,
        gateway_fee: koraFee,
        paayh_fee: paayhFee,
        paayh_fee_currency: paayhFeeCurrency,
        net_amount: netAmount,
        fee_bearer: "user",
        bank_code: bankCode,
        bankCode,
        bank_name: bankName,
        bankName,
        account_last4: accountLast4,
        account_hash: accountHash,
        account_name: verifiedAccountName,
        accountName: verifiedAccountName,
        accountNumber: encryptedAccountNumber,
        phone_verified: true,
        phone_last4: phoneLast4,
        security_status: isHoldReview ? "hold_review" : "cleared",
        risk_score: gateRiskScore,
        auto_restore_after_hours: gateAutoRestoreHours,
        is_new_bank_account: isNewBankAccount,
        ...(isHoldReview
          ? {
              queued_at: nowIso,
              security_reasons: gateReasons,
            }
          : {
              last_dispatch_reference: reference,
              dispatched_at: nowIso,
            }),
      };

      // 6b. Persist durable payment row FIRST (zero orphan seals if payments.insert fails)
      const { error: preInsertErr } = await supabase.from("payments").insert([
        {
          user_email: cleanEmail,
          ...(withdrawalUserId ? { user_id: withdrawalUserId } : {}),
          reference,
          amount,
          status: isHoldReview ? "queued" : "processing",
          type: "withdrawal",
          description: `Withdrawal to ${bankName || bankCode} (${accountLast4})`,
          metadata: basePaymentMetadata,
        },
      ]);
      if (preInsertErr) {
        const refundRes = await refundWalletAtomic(
          supabase,
          cleanEmail,
          amount,
          "withdrawal_failed_rollback",
          reference,
        );
        return withCors(
          errorResponse(
            refundRes.success
              ? "Could not record withdrawal order. Your balance has been restored."
              : "Withdrawal order recording failed. Support reconciliation is required.",
            500,
            refundRes.success ? {} : { needs_reconciliation: true, reference },
          ),
          req,
        );
      }

      // 6c. Commit chained HMAC-SHA-256 ledger seal AFTER payments.insert, then update payments.metadata.hmac_seal;
      // fail closed in strict Edge production before Kora dispatch if sealing fails!
      let sealMeta: {
        hmac_seal: string;
        hmac_prev_hash: string;
        hmac_seal_version: string;
        persisted: boolean;
        error?: string;
      } | null = null;
      let ledgerSealError: string | null = null;
      try {
        sealMeta = await recordWithdrawalLedgerSealEdge(supabase, {
          reference,
          userEmail: cleanEmail,
          grossAmountNgn: amount,
          netAmountNgn: netAmount,
          totalFeeNgn: quotedFee,
          bankCode,
          accountLast4,
        });
        if (!sealMeta || sealMeta.persisted === false || !sealMeta.hmac_seal) {
          ledgerSealError = sealMeta?.error || "ledger_seal_not_persisted";
          console.error("CRITICAL: Withdrawal ledger seal failed to persist:", {
            reference,
            error: ledgerSealError,
          });
        }
      } catch (sealErr) {
        ledgerSealError = sealErr instanceof Error ? sealErr.message : String(sealErr);
        console.error("CRITICAL: Withdrawal ledger seal threw error:", {
          reference,
          error: ledgerSealError,
        });
      }

      const sealOk = Boolean(sealMeta && sealMeta.persisted && sealMeta.hmac_seal);
      basePaymentMetadata = {
        ...basePaymentMetadata,
        ...(sealMeta && sealMeta.hmac_seal
          ? {
              hmac_seal: sealMeta.hmac_seal,
              hmac_prev_hash: sealMeta.hmac_prev_hash,
              hmac_seal_version: sealMeta.hmac_seal_version,
              ledger_seal_status: sealMeta.persisted ? "sealed" : "failed",
            }
          : { ledger_seal_status: "failed" }),
        ...(ledgerSealError ? { ledger_seal_error: ledgerSealError } : {}),
      };

      const { error: sealUpdateErr } = await supabase
        .from("payments")
        .update({ metadata: basePaymentMetadata })
        .eq("reference", reference);

      if ((!sealOk || sealUpdateErr) && isProductionEdge()) {
        const failReason = sealUpdateErr
          ? `seal_metadata_update_failed: ${sealUpdateErr.message || "unknown"}`
          : ledgerSealError || "ledger_seal_failed";
        const refundRes = await refundWalletAtomic(
          supabase,
          cleanEmail,
          amount,
          "withdrawal_seal_failed_rollback",
          reference,
        );
        await supabase
          .from("payments")
          .update({
            status: refundRes.success ? "failed" : "processing",
            metadata: {
              ...basePaymentMetadata,
              ...(refundRes.success
                ? { failure_reason: failReason, refunded_at: new Date().toISOString() }
                : { needs_reconciliation: true, reconciliation_reason: `${failReason}; refund_failed` }),
            },
          })
          .eq("reference", reference);
        return withCors(
          errorResponse(
            refundRes.success
              ? "Withdrawal security sealing failed before dispatch. Your balance has been restored."
              : "Withdrawal security sealing failed and automatic refund could not be confirmed. Our team has flagged this transaction for reconciliation.",
            503,
            refundRes.success
              ? { code: "LEDGER_SEAL_FAILED" }
              : { code: "LEDGER_SEAL_FAILED", reference, needs_reconciliation: true },
          ),
          req,
        );
      }

      // If security gate flagged hold_review -> leave queued, audit synchronously, do NOT call Kora yet
      if (isHoldReview) {
        await writeSecurityAudit({
          decision: "hold_review",
          riskScore: gateRiskScore,
          reasons: gateReasons,
        });
        return withCors(
          jsonResponse(
            {
              success: true,
              queued: true,
              status: "queued",
              reference,
              amount,
              netAmount,
              fee: quotedFee,
              koraFee,
              paayhFee,
              paayhFeeCurrency,
              totalDebited: amount,
              accountName: verifiedAccountName,
              newBalance: deduction.newBalance,
              message:
                "Your withdrawal has been received and queued for a brief security review.",
            },
            202,
          ),
          req,
        );
      }

      // Best-effort non-blocking audit log on allow so instant payouts remain fast
      void writeSecurityAudit({
        decision: "allow",
        riskScore: gateRiskScore,
        reasons: gateReasons,
      });

      const [rawFirst, rawLast] = await Promise.all([
        user.firstName ? decryptSensitiveFieldEdge(String(user.firstName)) : Promise.resolve(""),
        user.lastName ? decryptSensitiveFieldEdge(String(user.lastName)) : Promise.resolve(""),
      ]);
      const safeFirst = /^enc:v[12]:/i.test((rawFirst || "").trim()) || (rawFirst || "").trim() === "PLACEHOLDER" ? "" : (rawFirst || "").trim();
      const safeLast = /^enc:v[12]:/i.test((rawLast || "").trim()) || (rawLast || "").trim() === "PLACEHOLDER" ? "" : (rawLast || "").trim();
      const customerName =
        `${safeFirst} ${safeLast}`.trim() ||
        user.username ||
        verifiedAccountName;

      // 7. Execute Kora disbursement
      const payout = await initiatePayoutWithProvider({
        reference,
        amount: netAmount,
        bankCode,
        accountNumber,
        accountName: verifiedAccountName,
        customerEmail: cleanEmail,
        customerName,
        narration: "Paayh Withdrawal",
      });

      // Deterministic pre-dispatch failure -> safe to auto-refund using exact matching `reference`
      if (!payout.success && !payout.ambiguous) {
        const failedAtIso = new Date().toISOString();
        const refundRes = await refundWalletAtomic(
          supabase,
          cleanEmail,
          amount,
          "withdrawal_failed_rollback",
          reference,
        );
        if (refundRes.success) {
          await supabase
            .from("payments")
            .update({
              status: "failed",
              metadata: {
                ...basePaymentMetadata,
                provider: payout.provider,
                last_dispatch_reference: reference,
                failure_reason: payout.error || "kora_rejected",
                failed_at: failedAtIso,
                refunded_at: new Date().toISOString(),
              },
            })
            .eq("reference", reference);
          return withCors(
            errorResponse(
              payout.error || "Withdrawal payout failed. Your wallet balance has been refunded.",
              502,
            ),
            req,
          );
        }

        // Refund failed unexpectedly -> flag for reconciliation; NEVER lie that balance was refunded
        await supabase
          .from("payments")
          .update({
            status: "processing",
            metadata: {
              ...basePaymentMetadata,
              provider: payout.provider,
              last_dispatch_reference: reference,
              needs_reconciliation: true,
              reconciliation_reason: refundRes.error || "rollback_refund_failed",
              failure_reason: payout.error || "kora_rejected",
              failed_at: failedAtIso,
              security_status: "pending_recon",
            },
          })
          .eq("reference", reference);
        return withCors(
          errorResponse(
            "Withdrawal payout failed and automatic refund could not be confirmed. Our team has flagged this transaction for reconciliation.",
            502,
            { reference, needs_reconciliation: true },
          ),
          req,
        );
      }

      // Ambiguous timeout / 5xx -> NEVER auto-refund; keep processing + needs_reconciliation
      const needsReconciliation = !payout.success && Boolean(payout.ambiguous);
      const finalStatus = payout.success && payout.status === "success" ? "success" : "processing";

      await supabase
        .from("payments")
        .update({
          status: finalStatus,
          metadata: {
            ...basePaymentMetadata,
            provider: payout.provider,
            last_dispatch_reference: reference,
            gateway_reference: payout.reference || reference,
            transfer_code: payout.transferCode || null,
            ...(needsReconciliation
              ? {
                  needs_reconciliation: true,
                  reconciliation_reason: payout.error || "ambiguous_kora_timeout",
                  ambiguous_error_at: new Date().toISOString(),
                  security_status: "pending_recon",
                }
              : {}),
          },
        })
        .eq("reference", reference);

      // Only record platform_fee_ledger revenue once disbursement actually settles as "success" (matching Web)
      if (!needsReconciliation && finalStatus === "success") {
        const { error: feeLedgerErr } = await supabase.from("platform_fee_ledger").insert({
          reference: payout.reference || reference,
          fee_type: "withdrawal",
          user_email: cleanEmail,
          currency: paayhFeeCurrency,
          fee_amount_local: isUsdUser ? 0.01 : paayhFee,
          fee_amount_ngn: paayhFee,
          gross_amount_ngn: amount,
          kora_fee_ngn: koraFee,
          metadata: {
            kora_fee: koraFee,
            net_amount: netAmount,
            provider: payout.provider,
            source: "edge_withdrawals_action",
          },
        });
        if (feeLedgerErr) {
          console.error("platform_fee_ledger insert failed:", feeLedgerErr.message || feeLedgerErr, {
            reference: payout.reference || reference,
          });
        }
      }

      return withCors(
        jsonResponse(
          {
            success: true,
            provider: payout.provider,
            reference: payout.reference || reference,
            status: finalStatus,
            needs_reconciliation: needsReconciliation,
            amount,
            netAmount,
            fee: quotedFee,
            koraFee,
            paayhFee,
            paayhFeeCurrency,
            totalDebited: amount,
            accountName: verifiedAccountName,
            newBalance: deduction.newBalance,
            message: needsReconciliation
              ? "Withdrawal submitted and awaiting bank confirmation."
              : "Withdrawal initiated successfully.",
          },
          needsReconciliation ? 202 : 200,
        ),
        req,
      );
      } finally {
        if (localWithdrawalLocks.get(wdLockKey)?.owner === wdLockOwner) {
          localWithdrawalLocks.delete(wdLockKey);
        }
        if (wdLockRes) {
          await upstashPipeline([
            [
              "EVAL",
              "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
              1,
              wdLockKey,
              wdLockOwner,
            ],
          ]).catch(() => null);
        }
      }
    }

    return withCors(errorResponse("Unsupported withdrawal action.", 400), req);
  } catch (err: unknown) {
    console.error("withdrawals-action error:", err);
    return withCors(
      errorResponse(
        "Unable to process withdrawal request right now. Please try again.",
        500,
      ),
      req,
    );
  }
});
