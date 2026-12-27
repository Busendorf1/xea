// Byte-for-byte compatible with Node.js `lib/security/ledgerSeal.ts`
// Self-contained (zero sibling imports) for standalone Deno/WebCrypto compatibility.

const encoder = new TextEncoder();
const LEDGER_SEAL_VERSION = "v1";
const GENESIS_PREV_HASH = "0".repeat(64);
const LEDGER_SEAL_CHAIN_LOCK_KEY = "lock:ledger_seal:chain";
const RELEASE_LOCK_LUA =
  "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";

async function ledgerSealRedisPipeline(
  commands: Array<Array<string | number>>,
  timeoutMs = 2000,
): Promise<Array<{ result?: unknown; error?: string }> | null> {
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return null;
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(commands),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const json = await res.json();
    return Array.isArray(json) ? json : null;
  } catch {
    return null;
  }
}

function toKobo(amountNgn: unknown): number {
  const num = typeof amountNgn === "number" ? amountNgn : parseFloat(String(amountNgn ?? 0));
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 100);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function isStrictEdgeProd(): boolean {
  const env = (
    Deno.env.get("DENO_ENV") ||
    Deno.env.get("ENVIRONMENT") ||
    Deno.env.get("NODE_ENV") ||
    ""
  )
    .toLowerCase()
    .trim();
  return env !== "development" && env !== "local" && env !== "test";
}

function hasEdgeRedisConfig(): boolean {
  return Boolean(
    (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim() &&
      (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim(),
  );
}

function getEdgeLedgerHmacSecret(): string | null {
  const dedicated = Deno.env.get("LEDGER_HMAC_SECRET")?.trim() || "";
  if (isStrictEdgeProd()) {
    return dedicated.length >= 16 ? dedicated : null;
  }
  const candidates = [
    dedicated,
    Deno.env.get("WITHDRAWAL_GATE_SECRET")?.trim() || "",
    Deno.env.get("EARN_TOKEN_SECRET")?.trim() || "",
    Deno.env.get("AUTH0_SECRET")?.trim() || "",
  ].filter((s) => s.length >= 16);
  return candidates[0] || null;
}

export type LedgerSealOpType = "withdrawal" | "p2p_transfer" | "refund" | "earning";

export async function recordLedgerSealEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  input: {
    reference: string;
    userEmail: string;
    opType?: LedgerSealOpType;
    grossAmountNgn: number;
    netAmountNgn: number;
    totalFeeNgn: number;
    bankCode?: string;
    accountLast4?: string;
  },
): Promise<{
  hmac_seal: string;
  hmac_prev_hash: string;
  hmac_seal_version: string;
  persisted: boolean;
  error?: string;
} | null> {
  const opType: LedgerSealOpType = input.opType || "withdrawal";
  const secret = getEdgeLedgerHmacSecret();
  if (!secret) {
    console.error(
      `CRITICAL: Missing LEDGER_HMAC_SECRET on Edge Function; ${opType} ledger seal skipped.`,
    );
    return null;
  }

  const strictProd = isStrictEdgeProd();
  const redisConfigured = hasEdgeRedisConfig();
  let lockToken: string | null = null;

  if (redisConfigured) {
    const candidateToken = crypto.randomUUID();
    let consecutiveTransportFailures = 0;
    for (let i = 0; i < 6; i++) {
      const lockRes = await ledgerSealRedisPipeline(
        [["SET", LEDGER_SEAL_CHAIN_LOCK_KEY, candidateToken, "NX", "EX", 10]],
        2000,
      );
      if (lockRes?.[0]?.result === "OK") {
        lockToken = candidateToken;
        break;
      }
      if (!lockRes || lockRes[0]?.error) {
        consecutiveTransportFailures += 1;
        if (consecutiveTransportFailures >= 2) break;
      } else {
        consecutiveTransportFailures = 0;
      }
      await new Promise((r) => setTimeout(r, 30 * (i + 1)));
    }
    if (!lockToken) {
      console.error("CRITICAL: Failed to acquire lock:ledger_seal:chain on Edge Function.");
      return {
        hmac_seal: "",
        hmac_prev_hash: GENESIS_PREV_HASH,
        hmac_seal_version: LEDGER_SEAL_VERSION,
        persisted: false,
        error: "ledger_seal_lock_unavailable",
      };
    }
  } else if (strictProd) {
    console.error("CRITICAL: Redis unavailable for lock:ledger_seal:chain in Edge production.");
    return {
      hmac_seal: "",
      hmac_prev_hash: GENESIS_PREV_HASH,
      hmac_seal_version: LEDGER_SEAL_VERSION,
      persisted: false,
      error: "ledger_seal_lock_unavailable",
    };
  }

  try {
    let prevHash = GENESIS_PREV_HASH;
    try {
      const { data: latest, error: latestErr } = await supabase
        .from("ledger_hmac_seals")
        .select("row_hash")
        .order("id", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (latestErr) {
        const code = String((latestErr as { code?: unknown })?.code || "").trim();
        const msg = String(latestErr.message || "").toLowerCase();
        const isMissingTable = code === "42P01" || msg.includes("does not exist");
        console.error("ledger_hmac_seals prev_hash lookup failed:", latestErr.message || latestErr);
        if (!isMissingTable || strictProd) {
          return {
            hmac_seal: "",
            hmac_prev_hash: GENESIS_PREV_HASH,
            hmac_seal_version: LEDGER_SEAL_VERSION,
            persisted: false,
            error: `ledger_hmac_seals_lookup_failed: ${latestErr.message || "unknown"}`,
          };
        }
      }
      if (latest?.row_hash && typeof latest.row_hash === "string" && latest.row_hash.length === 64) {
        prevHash = latest.row_hash.toLowerCase();
      }
    } catch (lookupErr) {
      console.error("ledger_hmac_seals prev_hash error:", lookupErr);
      return {
        hmac_seal: "",
        hmac_prev_hash: GENESIS_PREV_HASH,
        hmac_seal_version: LEDGER_SEAL_VERSION,
        persisted: false,
        error: lookupErr instanceof Error ? lookupErr.message : String(lookupErr),
      };
    }

    const ref = String(input.reference || "").trim();
    const email = String(input.userEmail || "").toLowerCase().trim();
    const grossKobo = toKobo(input.grossAmountNgn);
    const netKobo = toKobo(input.netAmountNgn);
    const feeKobo = toKobo(input.totalFeeNgn);
    const bankCode = String(input.bankCode || "").trim();
    const last4 = String(input.accountLast4 || "").trim().slice(-4);

    const canonical = [
      LEDGER_SEAL_VERSION,
      prevHash,
      ref,
      email,
      opType,
      String(grossKobo),
      String(netKobo),
      String(feeKobo),
      bankCode,
      last4,
    ].join("|");

    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(canonical));
    const rowHash = bytesToHex(new Uint8Array(sig));

    const { error: insertErr } = await supabase.from("ledger_hmac_seals").insert({
      reference: ref,
      user_email: email,
      op_type: opType,
      gross_amount_kobo: grossKobo,
      net_amount_kobo: netKobo,
      total_fee_kobo: feeKobo,
      bank_code: bankCode,
      account_last4: last4,
      prev_hash: prevHash,
      row_hash: rowHash,
      seal_version: LEDGER_SEAL_VERSION,
    });

    if (insertErr) {
      console.error("ledger_hmac_seals insert failed:", insertErr.message || insertErr);
      return {
        hmac_seal: rowHash,
        hmac_prev_hash: prevHash,
        hmac_seal_version: LEDGER_SEAL_VERSION,
        persisted: false,
        error: String(insertErr.message || "insert_failed"),
      };
    }

    return {
      hmac_seal: rowHash,
      hmac_prev_hash: prevHash,
      hmac_seal_version: LEDGER_SEAL_VERSION,
      persisted: true,
    };
  } finally {
    if (lockToken) {
      await ledgerSealRedisPipeline(
        [["EVAL", RELEASE_LOCK_LUA, 1, LEDGER_SEAL_CHAIN_LOCK_KEY, lockToken]],
        1500,
      );
    }
  }
}

export async function recordWithdrawalLedgerSealEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  input: {
    reference: string;
    userEmail: string;
    grossAmountNgn: number;
    netAmountNgn: number;
    totalFeeNgn: number;
    bankCode: string;
    accountLast4: string;
  },
) {
  return recordLedgerSealEdge(supabase, { ...input, opType: "withdrawal" });
}
