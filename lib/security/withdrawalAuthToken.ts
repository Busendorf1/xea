import crypto from "crypto";
import redisConnection, { isRedisReady } from "@/lib/redis";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { hmacSha384Hex, sha384Hex, verifyHmacSha384Hex } from "./cnsa2Crypto";

/**
 * Single-use, payload-bound CNSA 2.0 HMAC-SHA-384 withdrawal authorization token.
 * Format: `wauth:v1:<expMs>:<nonce>:<sig>`
 *
 * Cryptographically bound to `(email, amount, bankCode, accountNumber)` so a token
 * minted for one payout cannot be replayed or redirected to a different bank account or amount.
 */

export const WITHDRAWAL_AUTH_TOKEN_PREFIX = "wauth:v1:" as const;
export const WITHDRAWAL_AUTH_TOKEN_TTL_MS = 120_000; // 2 minutes default
const WITHDRAWAL_AUTH_TOKEN_MAX_TTL_MS = 5 * 60_000; // 5 minutes hard cap

const memConsumedAuthNonces = new Map<string, number>();

export interface WithdrawalAuthTokenPayload {
  email: string;
  amount: number;
  bankCode: string;
  accountNumber: string;
}

function isStrictProd(): boolean {
  return process.env.NODE_ENV === "production" && !process.env.VITEST;
}

function getAuthTokenSecret(): string {
  const dedicated = String(process.env.WITHDRAWAL_AUTH_SECRET || "").trim();
  if (isStrictProd()) {
    return dedicated.length >= 16 ? dedicated : "";
  }
  const s =
    dedicated ||
    process.env.WITHDRAWAL_GATE_SECRET ||
    process.env.PII_ENCRYPTION_KEY ||
    process.env.EARN_TOKEN_SECRET ||
    process.env.AUTH0_SECRET ||
    (process.env.NODE_ENV !== "production" ? "xea-dev-withdrawal-auth-secret" : "");
  return String(s || "").trim();
}

function computePayloadDigest(payload: WithdrawalAuthTokenPayload): string {
  const email = String(payload.email || "").toLowerCase().trim();
  const amtNum = Number(payload.amount);
  const amount = Number.isFinite(amtNum) ? (Math.round(amtNum * 100) / 100).toFixed(2) : "0.00";
  const bankCode = String(payload.bankCode || "").trim();
  const accountNumber = String(payload.accountNumber || "").replace(/\D/g, "").trim();
  return sha384Hex(`wauth_bind|${email}|${amount}|${bankCode}|${accountNumber}`);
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

/**
 * Mints a single-use withdrawal authorization token bound to `(email, amount, bankCode, accountNumber)`.
 */
export function mintWithdrawalAuthToken(
  params: WithdrawalAuthTokenPayload & { ttlMs?: number }
): string | null {
  const secret = getAuthTokenSecret();
  const email = String(params.email || "").toLowerCase().trim();
  const amount = Number(params.amount);
  const bankCode = String(params.bankCode || "").trim();
  const accountNumber = String(params.accountNumber || "").replace(/\D/g, "").trim();

  if (!secret || !email || !Number.isFinite(amount) || amount <= 0 || !bankCode || !accountNumber) {
    return null;
  }

  const safeTtl = Math.max(
    10_000,
    Math.min(params.ttlMs ?? WITHDRAWAL_AUTH_TOKEN_TTL_MS, WITHDRAWAL_AUTH_TOKEN_MAX_TTL_MS)
  );
  const expMs = Date.now() + safeTtl;
  const nonce = crypto.randomBytes(16).toString("hex");
  const digest = computePayloadDigest({ email, amount, bankCode, accountNumber });
  const body = `${WITHDRAWAL_AUTH_TOKEN_PREFIX}${expMs}:${nonce}`;
  const sig = hmacSha384Hex(secret, `${body}:${digest}`);
  return `${body}:${sig}`;
}

/**
 * Verifies a `wauth:v1:` token against expected payout parameters and consumes its nonce
 * atomically across Redis (`SET NX`) and Postgres (`consume_withdrawal_clearance_nonce`).
 */
export async function verifyAndConsumeWithdrawalAuthToken(
  token: string | null | undefined,
  expected: WithdrawalAuthTokenPayload
): Promise<{ valid: boolean; reason?: string }> {
  const raw = String(token || "").trim();
  if (!raw.startsWith(WITHDRAWAL_AUTH_TOKEN_PREFIX)) {
    return { valid: false, reason: "Missing or invalid withdrawal authorization token prefix." };
  }

  const secret = getAuthTokenSecret();
  if (!secret) {
    return { valid: false, reason: "Withdrawal auth token secret not configured." };
  }

  const rest = raw.slice(WITHDRAWAL_AUTH_TOKEN_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    return { valid: false, reason: "Malformed withdrawal authorization token." };
  }

  const [expStr, nonce, providedSig] = parts;
  const expMs = Number(expStr);
  const nowMs = Date.now();
  if (!Number.isFinite(expMs) || expMs <= nowMs) {
    return { valid: false, reason: "Withdrawal authorization token expired." };
  }
  if (expMs - nowMs > WITHDRAWAL_AUTH_TOKEN_MAX_TTL_MS + 5_000) {
    return { valid: false, reason: "Withdrawal authorization token TTL exceeds allowed maximum." };
  }
  if (!/^[0-9a-f]{16,64}$/i.test(nonce)) {
    return { valid: false, reason: "Invalid withdrawal authorization token nonce." };
  }

  const digest = computePayloadDigest(expected);
  const signedData = `${WITHDRAWAL_AUTH_TOKEN_PREFIX}${expStr}:${nonce}:${digest}`;
  if (!verifyHmacSha384Hex(secret, signedData, providedSig)) {
    return {
      valid: false,
      reason: "Invalid withdrawal authorization token signature or payload mismatch.",
    };
  }

  const nonceHash = sha384Hex(`wauth:${nonce}`);
  const ttlSec = Math.max(30, Math.ceil((expMs - nowMs) / 1000) + 30);

  let redisChecked = false;
  let redisConsumed = false;
  if (isRedisReady() && typeof (redisConnection as any)?.set === "function") {
    try {
      const res = await redisConnection.set(`wauth:nonce:${nonceHash}`, "1", "EX", ttlSec, "NX");
      redisChecked = true;
      if (res === null) {
        return { valid: false, reason: "Withdrawal authorization token has already been used." };
      }
      redisConsumed = res === "OK" || res === 1 || res === true;
    } catch {}
  }

  let dbChecked = false;
  try {
    const { data, error } = await supabaseAdmin.rpc("consume_withdrawal_clearance_nonce", {
      p_nonce_hash: nonceHash,
      p_reference: `wauth:${String(expected.email || "").toLowerCase().trim()}`,
      p_expires_at: new Date(expMs + 30_000).toISOString(),
    });
    if (!error) {
      dbChecked = true;
      if (data !== true) {
        return { valid: false, reason: "Withdrawal authorization token has already been used." };
      }
    } else if (!isRpcMissingError(error) && isStrictProd()) {
      return { valid: false, reason: "Failed to persist withdrawal auth token consumption." };
    }
  } catch {
    if (isStrictProd() && !redisConsumed) {
      return { valid: false, reason: "Unable to verify withdrawal auth token uniqueness." };
    }
  }

  if (!redisChecked && !dbChecked) {
    if (isStrictProd()) {
      return { valid: false, reason: "Withdrawal auth nonce store unavailable (fail-closed)." };
    }
    for (const [k, exp] of memConsumedAuthNonces) {
      if (exp <= nowMs) memConsumedAuthNonces.delete(k);
    }
    if (memConsumedAuthNonces.has(nonceHash)) {
      return { valid: false, reason: "Withdrawal authorization token has already been used." };
    }
    memConsumedAuthNonces.set(nonceHash, expMs + 30_000);
  }

  return { valid: true };
}
