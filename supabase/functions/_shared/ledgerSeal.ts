// Byte-for-byte compatible with Node.js `lib/security/ledgerSeal.ts`

const encoder = new TextEncoder();
const LEDGER_SEAL_VERSION = "v1";
const GENESIS_PREV_HASH = "0".repeat(64);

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

function getEdgeLedgerHmacSecret(): string | null {
  const candidates = [
    Deno.env.get("LEDGER_HMAC_SECRET")?.trim() || "",
    Deno.env.get("WITHDRAWAL_GATE_SECRET")?.trim() || "",
    Deno.env.get("EARN_TOKEN_SECRET")?.trim() || "",
    Deno.env.get("AUTH0_SECRET")?.trim() || "",
  ].filter((s) => s.length >= 16);
  return candidates[0] || null;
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
): Promise<{
  hmac_seal: string;
  hmac_prev_hash: string;
  hmac_seal_version: string;
  persisted: boolean;
  error?: string;
} | null> {
  const secret = getEdgeLedgerHmacSecret();
  if (!secret) {
    console.error("CRITICAL: Missing LEDGER_HMAC_SECRET on Edge Function; withdrawal ledger seal skipped.");
    return null;
  }

  let prevHash = GENESIS_PREV_HASH;
  try {
    const { data: latest, error: latestErr } = await supabase
      .from("ledger_hmac_seals")
      .select("row_hash")
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestErr) {
      console.error("ledger_hmac_seals prev_hash lookup failed:", latestErr.message || latestErr);
      throw new Error(`ledger_hmac_seals lookup failed: ${latestErr.message || "unknown"}`);
    }
    if (latest?.row_hash && typeof latest.row_hash === "string" && latest.row_hash.length === 64) {
      prevHash = latest.row_hash.toLowerCase();
    }
  } catch (lookupErr) {
    console.error("ledger_hmac_seals prev_hash error:", lookupErr);
    throw lookupErr;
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
    "withdrawal",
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
    op_type: "withdrawal",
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
}
