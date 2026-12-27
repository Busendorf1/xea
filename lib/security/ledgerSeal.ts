import crypto from "crypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";

export const LEDGER_SEAL_VERSION = "v1";
export const GENESIS_PREV_HASH = "0".repeat(64);

export interface LedgerSealInput {
  reference: string;
  userEmail: string;
  opType?: "withdrawal" | "p2p_transfer" | "refund" | "earning";
  grossAmountNgn: number;
  netAmountNgn: number;
  totalFeeNgn: number;
  bankCode?: string;
  accountLast4?: string;
  prevHash?: string;
  sealVersion?: string;
}

export interface LedgerSealResult {
  sealVersion: string;
  prevHash: string;
  rowHash: string;
  persisted: boolean;
}

export interface LedgerSealVerification {
  valid: boolean;
  checked: boolean;
  source?: "metadata" | "db_seal" | "both" | "legacy_unsealed";
  reason?: string;
  expectedHash?: string;
  actualHash?: string;
}

function toKobo(amountNgn: unknown): number {
  const num = typeof amountNgn === "number" ? amountNgn : parseFloat(String(amountNgn ?? 0));
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 100);
}

/**
 * Returns candidate HMAC secrets kept strictly outside Postgres (Render / Edge env only).
 * Supports key rotation via `LEDGER_HMAC_SECRET_PREVIOUS`.
 */
export function getCandidateLedgerHmacSecrets(options?: { forSigning?: boolean }): string[] {
  const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
  const dedicatedPrimary = (process.env.LEDGER_HMAC_SECRET || "").trim();

  // In production runtime, signing REQUIRES dedicated LEDGER_HMAC_SECRET (never AUTH0_SECRET fallback).
  if (isStrictProd && options?.forSigning) {
    return dedicatedPrimary.length >= 16 ? [dedicatedPrimary] : [];
  }

  const prevRaw = (process.env.LEDGER_HMAC_SECRET_PREVIOUS || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length >= 16);

  const raw = isStrictProd
    ? [dedicatedPrimary, ...prevRaw].filter((s) => s.length >= 16)
    : [
        dedicatedPrimary,
        ...prevRaw,
        process.env.WITHDRAWAL_GATE_SECRET?.trim() || "",
        process.env.EARN_TOKEN_SECRET?.trim() || "",
        process.env.AUTH0_SECRET?.trim() || "",
      ].filter((s) => s.length >= 16);

  const unique: string[] = [];
  for (const s of raw) {
    if (!unique.includes(s)) unique.push(s);
  }
  return unique;
}

function getPrimaryLedgerHmacSecret(): string | null {
  const candidates = getCandidateLedgerHmacSecrets({ forSigning: true });
  if (candidates.length > 0) return candidates[0];
  if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
    return null;
  }
  return "dev-only-ledger-hmac-secret-change-in-prod";
}

export function canonicalizeLedgerSealPayload(input: LedgerSealInput): string {
  const version = input.sealVersion || LEDGER_SEAL_VERSION;
  const prevHash = String(input.prevHash || GENESIS_PREV_HASH).trim().toLowerCase();
  const reference = String(input.reference || "").trim();
  const userEmail = String(input.userEmail || "").toLowerCase().trim();
  const opType = input.opType || "withdrawal";
  const grossKobo = toKobo(input.grossAmountNgn);
  const netKobo = toKobo(input.netAmountNgn);
  const feeKobo = toKobo(input.totalFeeNgn);
  const bankCode = String(input.bankCode || "").trim();
  const last4 = String(input.accountLast4 || "").trim().slice(-4);

  return [
    version,
    prevHash,
    reference,
    userEmail,
    opType,
    String(grossKobo),
    String(netKobo),
    String(feeKobo),
    bankCode,
    last4,
  ].join("|");
}

export function computeLedgerSealHash(input: LedgerSealInput, secretOverride?: string): string {
  const secret = secretOverride || getPrimaryLedgerHmacSecret();
  if (!secret) {
    throw new Error("LEDGER_HMAC_SECRET is not configured.");
  }
  const payload = canonicalizeLedgerSealPayload(input);
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const normA = String(a || "").trim().toLowerCase();
  const normB = String(b || "").trim().toLowerCase();
  if (normA.length !== 64 || normB.length !== 64) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(normA, "hex"), Buffer.from(normB, "hex"));
  } catch {
    return false;
  }
}

export async function computeChainedWithdrawalSeal(
  input: Omit<LedgerSealInput, "prevHash" | "sealVersion">
): Promise<(LedgerSealResult & { sealInput: LedgerSealInput }) | null> {
  const secret = getPrimaryLedgerHmacSecret();
  if (!secret) {
    console.error("[ledgerSeal] CRITICAL: LEDGER_HMAC_SECRET is missing; cannot sign ledger seal.");
    return null;
  }

  const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
  let prevHash = GENESIS_PREV_HASH;
  try {
    const { data: latest, error } = await supabaseAdmin
      .from("ledger_hmac_seals")
      .select("row_hash")
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) {
      const code = String((error as any)?.code || "").trim();
      const msg = String(error.message || "").toLowerCase();
      const isMissingTable = code === "42P01" || msg.includes("does not exist");
      console.error("[ledgerSeal] Failed to read latest prev_hash:", error.message);
      if (!isMissingTable || isStrictProd) {
        return null;
      }
    }
    if (latest?.row_hash && typeof latest.row_hash === "string" && latest.row_hash.length === 64) {
      prevHash = latest.row_hash.toLowerCase();
    }
  } catch (err: any) {
    console.error("[ledgerSeal] Exception reading latest prev_hash:", err?.message || err);
    return null;
  }

  const sealInput: LedgerSealInput = {
    ...input,
    opType: input.opType || "withdrawal",
    prevHash,
    sealVersion: LEDGER_SEAL_VERSION,
  };
  const rowHash = computeLedgerSealHash(sealInput, secret);
  return {
    sealVersion: LEDGER_SEAL_VERSION,
    prevHash,
    rowHash,
    persisted: false,
    sealInput,
  };
}

export async function persistWithdrawalLedgerSeal(
  prepared: LedgerSealResult & { sealInput: LedgerSealInput }
): Promise<boolean> {
  const { sealInput } = prepared;
  const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
  try {
    // Serialize chain appends via Redis lock so concurrent withdrawals never fork `prev_hash`
    const { default: redisConnection, isRedisReady } = await import("@/lib/redis");
    const redisReady =
      typeof isRedisReady === "function" &&
      Boolean(isRedisReady()) &&
      typeof (redisConnection as any)?.set === "function";
    let lockToken: string | null = null;
    const lockKey = "lock:ledger_seal:chain";
    if (redisReady) {
      const candidateToken = crypto.randomUUID();
      for (let i = 0; i < 6; i++) {
        const res = await redisConnection.set(lockKey, candidateToken, "EX", 10, "NX").catch(() => null);
        if (res === "OK" || res === true || res === 1) {
          lockToken = candidateToken;
          break;
        }
        await new Promise((r) => setTimeout(r, 30 * (i + 1)));
      }
      if (!lockToken) {
        console.error("[ledgerSeal] CRITICAL: Failed to acquire lock:ledger_seal:chain; refusing unlocked seal append.");
        return false;
      }
    } else if (isStrictProd) {
      console.error("[ledgerSeal] CRITICAL: Redis unavailable for lock:ledger_seal:chain in production; failing closed.");
      return false;
    }

    try {
      let effectivePrevHash = prepared.prevHash;
      let effectiveRowHash = prepared.rowHash;
      if (lockToken) {
        const { data: latest, error: latestErr } = await supabaseAdmin
          .from("ledger_hmac_seals")
          .select("row_hash")
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (latestErr) {
          const code = String((latestErr as any)?.code || "").trim();
          const msg = String(latestErr.message || "").toLowerCase();
          const isMissingTable = code === "42P01" || msg.includes("does not exist");
          console.error("[ledgerSeal] CRITICAL: Failed to re-read latest prev_hash under lock:", latestErr.message);
          if (!isMissingTable || isStrictProd) {
            return false;
          }
        }
        if (latest?.row_hash && typeof latest.row_hash === "string" && latest.row_hash.length === 64) {
          const latestHash = latest.row_hash.toLowerCase();
          if (latestHash !== effectivePrevHash) {
            effectivePrevHash = latestHash;
            effectiveRowHash = computeLedgerSealHash({ ...sealInput, prevHash: effectivePrevHash });
            prepared.prevHash = effectivePrevHash;
            prepared.rowHash = effectiveRowHash;
          }
        }
      }

      const { error } = await supabaseAdmin.from("ledger_hmac_seals").insert({
        reference: String(sealInput.reference).trim(),
        user_email: String(sealInput.userEmail).toLowerCase().trim(),
        op_type: sealInput.opType,
        gross_amount_kobo: toKobo(sealInput.grossAmountNgn),
        net_amount_kobo: toKobo(sealInput.netAmountNgn),
        total_fee_kobo: toKobo(sealInput.totalFeeNgn),
        bank_code: String(sealInput.bankCode || "").trim(),
        account_last4: String(sealInput.accountLast4 || "").trim().slice(-4),
        prev_hash: effectivePrevHash,
        row_hash: effectiveRowHash,
        seal_version: prepared.sealVersion,
      });
      if (error) {
        if (isStrictProd) {
          console.error("[ledgerSeal] CRITICAL: Failed to persist ledger_hmac_seals row:", error.message);
        }
        return false;
      }
      return true;
    } finally {
      if (lockToken && isRedisReady()) {
        await (redisConnection as any)
          .eval(
            'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end',
            1,
            lockKey,
            lockToken
          )
          .catch(() => {});
      }
    }
  } catch (err: any) {
    if (isStrictProd) {
      console.error("[ledgerSeal] CRITICAL exception persisting ledger_hmac_seals:", err?.message || err);
    }
    return false;
  }
}

/**
 * Computes and appends an immutable HMAC-SHA-256 hash-chain seal row into
 * `public.ledger_hmac_seals`. Never breaks the caller if the migration has
 * not been run yet (still returns the computed hash for `payments.metadata`).
 */
export async function recordWithdrawalLedgerSeal(
  input: Omit<LedgerSealInput, "prevHash" | "sealVersion">
): Promise<LedgerSealResult | null> {
  const prepared = await computeChainedWithdrawalSeal(input);
  if (!prepared) return null;
  const persisted = await persistWithdrawalLedgerSeal(prepared);
  return {
    sealVersion: prepared.sealVersion,
    prevHash: prepared.prevHash,
    rowHash: prepared.rowHash,
    persisted,
  };
}

/**
 * Generalized alias for recording chained HMAC-SHA-256 ledger seals for
 * withdrawals, P2P transfers, refunds, and ad earnings.
 */
export const recordLedgerSeal = recordWithdrawalLedgerSeal;

/**
 * Verifies a withdrawal payment row against BOTH `metadata.hmac_seal` and the
 * append-only `public.ledger_hmac_seals` table using timing-safe comparison.
 * - Backward compatible with legacy pre-seal rows (returns valid:true, source:"legacy_unsealed")
 *   unless `STRICT_LEDGER_SEAL=true` is enabled.
 * - Catches edits to `payments.amount`, `metadata.net_amount`, `metadata.fee`,
 *   `metadata.bankCode`, `metadata.account_last4`, or `user_email`.
 */
export async function verifyWithdrawalLedgerSeal(
  payment: any
): Promise<LedgerSealVerification> {
  const meta = payment?.metadata || {};
  const reference = String(payment?.reference || "").trim();
  const userEmail = String(payment?.user_email || "").toLowerCase().trim();
  const metaSeal = typeof meta.hmac_seal === "string" ? meta.hmac_seal.trim().toLowerCase() : "";
  const metaPrevHash =
    typeof meta.hmac_prev_hash === "string" && meta.hmac_prev_hash.length === 64
      ? meta.hmac_prev_hash.trim().toLowerCase()
      : GENESIS_PREV_HASH;
  const metaVersion =
    typeof meta.hmac_seal_version === "string" ? meta.hmac_seal_version.trim() : LEDGER_SEAL_VERSION;

  let dbSealRow: any = null;
  const isStrictProd = process.env.NODE_ENV === "production" && !process.env.VITEST;
  try {
    const { data, error } = await supabaseAdmin
      .from("ledger_hmac_seals")
      .select(
        "reference, user_email, op_type, gross_amount_kobo, net_amount_kobo, total_fee_kobo, bank_code, account_last4, prev_hash, row_hash, seal_version"
      )
      .eq("reference", reference)
      .maybeSingle();
    if (error) {
      const code = String((error as any)?.code || "").trim();
      const msg = String(error.message || "").toLowerCase();
      const isMissingTable = code === "42P01" || msg.includes("does not exist");
      console.error("[ledgerSeal] Error reading ledger_hmac_seals:", {
        reference,
        code: code || undefined,
        message: error.message || String(error),
      });
      if (!isMissingTable || isStrictProd) {
        return {
          valid: false,
          checked: true,
          reason: `Unable to verify immutable ledger seal: ${error.message || "db_error"}`,
        };
      }
    } else if (data) {
      dbSealRow = data;
    }
  } catch (err: any) {
    console.error("[ledgerSeal] Exception reading ledger_hmac_seals:", {
      reference,
      error: err?.message || String(err),
    });
    return {
      valid: false,
      checked: true,
      reason: `Exception verifying immutable ledger seal: ${err?.message || "unexpected_error"}`,
    };
  }

  const allowLegacyUnsealed =
    String(process.env.ALLOW_LEGACY_UNSEALED_LEDGER || "").trim().toLowerCase() === "true";
  const strictRequired =
    String(process.env.STRICT_LEDGER_SEAL || "").trim().toLowerCase() === "true" ||
    (isStrictProd && !allowLegacyUnsealed);

  if (!metaSeal && !dbSealRow) {
    if (strictRequired) {
      return {
        valid: false,
        checked: true,
        source: "legacy_unsealed",
        reason: "Missing required ledger HMAC seal.",
      };
    }
    return {
      valid: true,
      checked: false,
      source: "legacy_unsealed",
    };
  }

  const candidates = getCandidateLedgerHmacSecrets();
  if (candidates.length === 0) {
    if (process.env.NODE_ENV === "production" && !process.env.VITEST) {
      return {
        valid: false,
        checked: true,
        reason: "LEDGER_HMAC_SECRET is not configured for seal verification.",
      };
    }
    candidates.push("dev-only-ledger-hmac-secret-change-in-prod");
  }

  const grossAmountNgn = Number(payment?.amount ?? 0);
  const totalFeeNgn = Number(meta.transfer_fee ?? meta.fee ?? 0);
  const netAmountNgn =
    meta.net_amount !== undefined && meta.net_amount !== null
      ? Number(meta.net_amount)
      : Math.max(0, Math.round((grossAmountNgn - totalFeeNgn) * 100) / 100);
  const bankCode = String(meta.bankCode || meta.bank_code || "").trim();
  const accountLast4 = String(meta.account_last4 || "").trim().slice(-4);

  const checkAgainstSeal = (expectedSeal: string, prevHash: string, sealVersion: string): boolean => {
    for (const secret of candidates) {
      const recomputed = computeLedgerSealHash(
        {
          reference,
          userEmail,
          opType: "withdrawal",
          grossAmountNgn,
          netAmountNgn,
          totalFeeNgn,
          bankCode,
          accountLast4,
          prevHash,
          sealVersion,
        },
        secret
      );
      if (timingSafeHexEqual(recomputed, expectedSeal)) {
        return true;
      }
    }
    return false;
  };

  // If immutable DB seal exists, verify live payment row strictly against the DB seal
  if (dbSealRow) {
    const dbSealValid = checkAgainstSeal(
      String(dbSealRow.row_hash || ""),
      String(dbSealRow.prev_hash || GENESIS_PREV_HASH),
      String(dbSealRow.seal_version || LEDGER_SEAL_VERSION)
    );
    if (!dbSealValid) {
      return {
        valid: false,
        checked: true,
        source: "db_seal",
        reason: "Withdrawal record failed append-only HMAC seal check (possible amount or destination tampering).",
        expectedHash: String(dbSealRow.row_hash || ""),
      };
    }
    // Also ensure DB payment row hasn't had its metadata seal forged to a different value
    if (metaSeal && !timingSafeHexEqual(metaSeal, String(dbSealRow.row_hash || ""))) {
      return {
        valid: false,
        checked: true,
        source: "both",
        reason: "Payment metadata HMAC seal does not match immutable ledger seal.",
        expectedHash: String(dbSealRow.row_hash || ""),
        actualHash: metaSeal,
      };
    }
    return {
      valid: true,
      checked: true,
      source: metaSeal ? "both" : "db_seal",
    };
  }

  // Metadata-only seal check (when table isn't migrated yet)
  if (!checkAgainstSeal(metaSeal, metaPrevHash, metaVersion)) {
    return {
      valid: false,
      checked: true,
      source: "metadata",
      reason: "Withdrawal metadata failed HMAC seal check (possible amount or destination tampering).",
      expectedHash: metaSeal,
    };
  }

  return {
    valid: true,
    checked: true,
    source: "metadata",
  };
}
