import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { decryptSensitiveField } from "@/lib/security/piiCrypto";

export interface DecodedStatementCursor {
  createdAt: string;
  id: string;
}

const ENC_VALUE_RE = /^enc:v[12]:/i;
const ANY_ENC_RE = /enc:v\d+:/i;
const INLINE_ENC_RE = /enc:v\d+:[^\s,)"'\]}]+/gi;
const PRE_MASKED_LAST4_RE = /^[•*xX]+(\d{4})$/;
const MAX_SANITIZE_DEPTH = 6;

const STRIP_SENSITIVE_KEY_NORMS = new Set([
  "accountnumberenc",
  "accountnumberencrypted",
  "encryptedaccountnumber",
  "accountnoenc",
  "accountnumenc",
  "acctnoenc",
  "acctnumberenc",
  "accounthash",
  "accounthashv1",
  "accounthashv2",
  "destinationaccountenc",
  "destinationaccounthash",
  "beneficiaryaccountenc",
  "beneficiaryaccounthash",
  "recipientaccountenc",
  "recipientaccounthash",
  "payoutaccountenc",
  "payoutaccounthash",
  "settlementaccountenc",
  "settlementaccounthash",
  "bvn",
  "bvnenc",
  "bvnhash",
  "bvnnumber",
  "userbvn",
  "bankbvn",
  "nin",
  "ninenc",
  "ninhash",
  "ninnumber",
  "usernin",
  "banknin",
  "bankaccountenc",
  "bankaccounthash",
  "bankaccounthashv2",
  "bankhash",
  "nubanenc",
  "nubanhash",
  "recipientemail",
  "counterpartyemail",
  "senderemail",
  "targetuser",
  "sourceuser",
]);

const SENSITIVE_TOKEN_SET = new Set(["bvn", "nin"]);
const ACCOUNT_SECRET_SUFFIX_RE =
  /^(?:encrypted|enc)?(?:account|acct|nuban|bankaccount|destinationaccount|beneficiaryaccount|recipientaccount|payoutaccount|settlementaccount|virtualaccount)(?:no|num|number)?(?:enc|encrypted|hash(?:v\d+)?)$/;
const ACCOUNT_SECRET_PREFIX_RE =
  /^encrypted(?:account|acct|nuban|bankaccount|destinationaccount|beneficiaryaccount|recipientaccount|payoutaccount|settlementaccount|virtualaccount)(?:no|num|number)?$/;
const ACCOUNT_ENC_STRIP_RE =
  /^(?:encrypted)?(?:account|acct|nuban|bankaccount|destinationaccount|beneficiaryaccount|recipientaccount|payoutaccount|settlementaccount|virtualaccount)(?:no|num|number)?(?:enc|encrypted)?$/;

const ACCOUNT_NUMBER_KEY_NORMS = new Set([
  "accountnumber",
  "accountnumberraw",
  "accountnum",
  "destinationaccount",
  "destinationaccountnumber",
  "beneficiaryaccount",
  "beneficiaryaccountnumber",
  "recipientaccount",
  "recipientaccountnumber",
  "payoutaccount",
  "payoutaccountnumber",
  "settlementaccount",
  "virtualaccount",
  "bankaccount",
  "bankaccountnumber",
  "bankaccountno",
  "nuban",
  "accountno",
  "acctno",
  "acctnumber",
]);

const NESTED_ACCOUNT_CONTEXT_NORMS = new Set([
  "bank",
  "bankaccount",
  "bankdetails",
  "recipientbank",
  "destination",
  "payout",
  "payoutdetails",
  "withdrawaldetails",
  "accountdetails",
  "accountinfo",
  "beneficiary",
  "beneficiarydetails",
  "recipientdetails",
]);

const ACCOUNT_LAST4_KEY_NORMS = new Set(["accountlast4"]);

const ACCOUNT_MASKED_KEY_NORMS = new Set([
  "accountnumbermasked",
  "maskedaccountnumber",
  "accountmasked",
  "maskedaccount",
]);

const WITHDRAWAL_DESC_KEYWORD_RE = /\b(withdrawal|withdraw|payout|bank|account|nuban|acct)\b/i;
const BVN_NIN_DESC_RE = /\b(bvn|nin)(\s*[:#=-]?\s*)\d{9,14}\b/gi;
const GROUPED_DIGITS_RE = /\b(?:\d[-\s]?){9,11}\d\b/g;
const ISO_DATE_PREFIX_RE = /^\d{4}-\d{2}-\d{2}$/;

function splitKeyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function normalizeMetaKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function isSensitiveStripKey(rawKey: string, norm: string): boolean {
  if (STRIP_SENSITIVE_KEY_NORMS.has(norm)) return true;
  if (ACCOUNT_SECRET_SUFFIX_RE.test(norm) || ACCOUNT_SECRET_PREFIX_RE.test(norm)) return true;
  return splitKeyTokens(rawKey).some((tok) => SENSITIVE_TOKEN_SET.has(tok));
}

function isAccountEncStripKey(norm: string): boolean {
  return (
    norm.endsWith("enc") ||
    norm.endsWith("encrypted") ||
    norm.startsWith("encrypted")
  ) &&
    !norm.includes("bvn") &&
    !norm.includes("nin") &&
    ACCOUNT_ENC_STRIP_RE.test(norm);
}

function scrubInlineCiphertext(value: unknown): unknown {
  if (typeof value !== "string" || !value || !ANY_ENC_RE.test(value)) return value;
  return value.replace(INLINE_ENC_RE, "****").replace(ANY_ENC_RE, "****");
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseMetadataObject(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return isPlainObject(parsed) ? { ...parsed } : {};
    } catch {
      return {};
    }
  }
  return isPlainObject(raw) ? { ...raw } : {};
}

function safeDecryptAccountCandidate(raw: string): string {
  if (!ENC_VALUE_RE.test(raw)) return "";
  try {
    const decrypted = decryptSensitiveField(raw);
    if (!decrypted) return "";
    const trimmed = String(decrypted).trim();
    if (!trimmed || ANY_ENC_RE.test(trimmed)) return "";
    return trimmed;
  } catch {
    return "";
  }
}

function extractLast4FromAccountValue(raw: unknown): string {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  let candidate = String(raw).trim();
  if (!candidate) return "";

  if (ANY_ENC_RE.test(candidate)) {
    candidate = safeDecryptAccountCandidate(candidate);
    if (!candidate) return "";
  }

  const preMasked = candidate.match(PRE_MASKED_LAST4_RE);
  if (preMasked) return preMasked[1];
  if (/[•*]/.test(candidate)) return "";

  const digits = candidate.replace(/\D/g, "");
  // Require > 4 digits for raw account numbers so short values (e.g. "123", "1234") mask to "****".
  return digits.length > 4 ? digits.slice(-4) : "";
}

function extractLast4FromExplicitField(raw: unknown): string {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  let candidate = String(raw).trim();
  if (!candidate) return "";

  if (ANY_ENC_RE.test(candidate)) {
    candidate = safeDecryptAccountCandidate(candidate);
    if (!candidate) return "";
  }

  const preMasked = candidate.match(PRE_MASKED_LAST4_RE);
  if (preMasked) return preMasked[1];
  if (/[•*]/.test(candidate)) return "";

  const digits = candidate.replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : "";
}

function formatMaskedAccount(last4: string): string {
  return /^\d{4}$/.test(last4) ? `******${last4}` : "****";
}

function maskDescriptionBankText(desc: unknown, isWithdrawal: boolean): unknown {
  if (typeof desc !== "string" || !desc) return desc;
  let out = desc.replace(INLINE_ENC_RE, "****").replace(ANY_ENC_RE, "****");
  out = out.replace(BVN_NIN_DESC_RE, "$1$2****");
  if (isWithdrawal || WITHDRAWAL_DESC_KEYWORD_RE.test(out)) {
    out = out.replace(/\b\d{6,14}(\d{4})\b/g, "******$1");
    out = out.replace(GROUPED_DIGITS_RE, (match) => {
      if (ISO_DATE_PREFIX_RE.test(match)) return match;
      const digits = match.replace(/\D/g, "");
      if (digits.length >= 10 && digits.length <= 12) {
        return `******${digits.slice(-4)}`;
      }
      return match;
    });
  }
  return out;
}

function sanitizeJsonStringIfObject(
  value: string,
  inAccountContext: boolean,
  depth: number,
  seen: WeakSet<object>
): string {
  const trimmed = value.trim();
  if (
    depth <= MAX_SANITIZE_DEPTH &&
    ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) || Array.isArray(parsed)) {
        const sanitized = sanitizeNestedObject(parsed, inAccountContext, depth + 1, seen);
        return JSON.stringify(sanitized ?? (Array.isArray(parsed) ? [] : {}));
      }
    } catch {
      // Fall through to inline ciphertext scrubbing
    }
  }
  return String(scrubInlineCiphertext(value));
}

function sanitizeNestedObject(
  input: unknown,
  inAccountContext: boolean,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (typeof input === "string") {
    return sanitizeJsonStringIfObject(input, inAccountContext, depth, seen);
  }
  if (!input || typeof input !== "object") return input;
  if (depth > MAX_SANITIZE_DEPTH) return undefined;
  if (seen.has(input as object)) return undefined;
  seen.add(input as object);

  try {
    if (Array.isArray(input)) {
      return input.map((item) => sanitizeNestedObject(item, inAccountContext, depth + 1, seen));
    }

    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(input as Record<string, any>)) {
      const norm = normalizeMetaKey(k);
      if (isSensitiveStripKey(k, norm)) {
        continue;
      }
      if (ACCOUNT_LAST4_KEY_NORMS.has(norm)) {
        out[k] = extractLast4FromExplicitField(v);
        continue;
      }
      if (ACCOUNT_MASKED_KEY_NORMS.has(norm)) {
        out[k] = formatMaskedAccount(extractLast4FromExplicitField(v));
        continue;
      }
      if (
        ACCOUNT_NUMBER_KEY_NORMS.has(norm) ||
        (inAccountContext && (norm === "account" || norm === "number"))
      ) {
        if (isPlainObject(v)) {
          out[k] = sanitizeNestedObject(
            v,
            NESTED_ACCOUNT_CONTEXT_NORMS.has(norm) || inAccountContext,
            depth + 1,
            seen
          );
        } else {
          out[k] = formatMaskedAccount(extractLast4FromAccountValue(v));
        }
        continue;
      }
      if (isPlainObject(v) || Array.isArray(v) || typeof v === "string") {
        out[k] = sanitizeNestedObject(
          v,
          NESTED_ACCOUNT_CONTEXT_NORMS.has(norm),
          depth + 1,
          seen
        );
        continue;
      }
      out[k] = v;
    }
    return out;
  } finally {
    seen.delete(input as object);
  }
}

/**
 * Strips sensitive bank/identity fields (`account_number_enc`, `account_hash`, `bvn`, `nin`, etc.)
 * and masks any account numbers (decrypting `enc:v1:`/`enc:v2:` only when needed to extract the
 * last 4 digits as `******1234`, or `****` when undecryptable/short).
 */
export function sanitizeStatementMetadata(
  rawMetadata: unknown,
  options?: { isWithdrawal?: boolean; extraAccountCandidates?: unknown[]; extraLast4Candidates?: unknown[] }
): {
  metadata: Record<string, any>;
  hasAccountField: boolean;
  last4: string;
  masked: string;
} {
  const source = parseMetadataObject(rawMetadata);
  const cleaned: Record<string, any> = {};
  const accountCandidates: unknown[] = [...(options?.extraAccountCandidates || [])];
  const last4Candidates: unknown[] = [...(options?.extraLast4Candidates || [])];
  const seen = new WeakSet<object>();
  let hasAccountField = false;

  for (const [k, v] of Object.entries(source)) {
    const norm = normalizeMetaKey(k);
    if (isSensitiveStripKey(k, norm)) {
      if (isAccountEncStripKey(norm)) {
        hasAccountField = true;
        accountCandidates.push(v);
      }
      continue;
    }
    if (ACCOUNT_LAST4_KEY_NORMS.has(norm)) {
      hasAccountField = true;
      last4Candidates.push(v);
      continue;
    }
    if (ACCOUNT_MASKED_KEY_NORMS.has(norm)) {
      hasAccountField = true;
      last4Candidates.push(v);
      continue;
    }
    if (ACCOUNT_NUMBER_KEY_NORMS.has(norm)) {
      hasAccountField = true;
      if (isPlainObject(v)) {
        if ("account" in v) accountCandidates.push(v.account);
        if ("number" in v) accountCandidates.push(v.number);
        if ("account_number" in v) accountCandidates.push(v.account_number);
        if ("accountNumber" in v) accountCandidates.push(v.accountNumber);
        if ("account_number_enc" in v) accountCandidates.push(v.account_number_enc);
        if ("accountNumberEnc" in v) accountCandidates.push(v.accountNumberEnc);
        cleaned[k] = sanitizeNestedObject(v, true, 1, seen);
      } else {
        accountCandidates.push(v);
      }
      continue;
    }
    if (isPlainObject(v) || Array.isArray(v) || typeof v === "string") {
      if (isPlainObject(v) && NESTED_ACCOUNT_CONTEXT_NORMS.has(norm)) {
        if ("account" in v) accountCandidates.push(v.account);
        if ("number" in v) accountCandidates.push(v.number);
        if ("account_number" in v) accountCandidates.push(v.account_number);
        if ("accountNumber" in v) accountCandidates.push(v.accountNumber);
      }
      cleaned[k] = sanitizeNestedObject(
        v,
        NESTED_ACCOUNT_CONTEXT_NORMS.has(norm),
        1,
        seen
      );
      continue;
    }
    cleaned[k] = v;
  }

  let last4 = "";
  for (const candidate of accountCandidates) {
    const extracted = extractLast4FromAccountValue(candidate);
    if (extracted) {
      last4 = extracted;
      break;
    }
  }
  if (!last4) {
    for (const candidate of last4Candidates) {
      const extracted = extractLast4FromExplicitField(candidate);
      if (extracted) {
        last4 = extracted;
        break;
      }
    }
  }

  const masked = formatMaskedAccount(last4);
  if (hasAccountField || options?.isWithdrawal) {
    cleaned.account_last4 = last4;
    cleaned.account_number_masked = masked;
  }

  return { metadata: cleaned, hasAccountField, last4, masked };
}

function sanitizeTopLevelRowFields<T extends Record<string, any>>(
  row: T
): {
  sanitizedRow: Record<string, any>;
  topAccountCandidates: unknown[];
  topLast4Candidates: unknown[];
  hadTopAccountNumberSnake: boolean;
  hadTopAccountField: boolean;
} {
  const sanitizedRow: Record<string, any> = {};
  const topAccountCandidates: unknown[] = [];
  const topLast4Candidates: unknown[] = [];
  let hadTopAccountNumberSnake = false;
  let hadTopAccountField = false;

  for (const [k, v] of Object.entries(row)) {
    const norm = normalizeMetaKey(k);
    if (isSensitiveStripKey(k, norm)) {
      if (isAccountEncStripKey(norm)) {
        hadTopAccountField = true;
        topAccountCandidates.push(v);
      }
      continue;
    }
    if (ACCOUNT_LAST4_KEY_NORMS.has(norm)) {
      hadTopAccountField = true;
      topLast4Candidates.push(v);
      continue;
    }
    if (ACCOUNT_MASKED_KEY_NORMS.has(norm)) {
      hadTopAccountField = true;
      topLast4Candidates.push(v);
      continue;
    }
    if (ACCOUNT_NUMBER_KEY_NORMS.has(norm)) {
      hadTopAccountField = true;
      if (k === "account_number") hadTopAccountNumberSnake = true;
      if (isPlainObject(v)) {
        if ("account" in v) topAccountCandidates.push(v.account);
        if ("number" in v) topAccountCandidates.push(v.number);
        if ("account_number" in v) topAccountCandidates.push(v.account_number);
        if ("accountNumber" in v) topAccountCandidates.push(v.accountNumber);
        sanitizedRow[k] = sanitizeNestedObject(v, true, 1, new WeakSet<object>());
      } else {
        topAccountCandidates.push(v);
      }
      continue;
    }
    if (k !== "metadata" && k !== "description" && typeof v === "string") {
      sanitizedRow[k] = scrubInlineCiphertext(v);
      continue;
    }
    sanitizedRow[k] = v;
  }

  return {
    sanitizedRow,
    topAccountCandidates,
    topLast4Candidates,
    hadTopAccountNumberSnake,
    hadTopAccountField,
  };
}

export function sanitizeCachedStatementPayload(cached: any): any {
  if (!cached) return cached;
  if (Array.isArray(cached)) {
    return cached.map((item) =>
      isPlainObject(item) ? normalizeReceiptTransaction(item) : item
    );
  }
  if (!isPlainObject(cached)) return cached;

  const out: Record<string, any> = { ...cached };
  if (Array.isArray(out.items)) {
    out.items = out.items.map((item: any) =>
      isPlainObject(item) ? normalizeReceiptTransaction(item) : item
    );
  }
  if (Array.isArray(out.payments)) {
    out.payments = out.payments.map((item: any) =>
      isPlainObject(item) ? normalizeReceiptTransaction(item) : item
    );
  }
  if (Array.isArray(out.withdrawals)) {
    out.withdrawals = out.withdrawals.map((item: any) =>
      isPlainObject(item) ? normalizeReceiptTransaction(item) : item
    );
  }
  if (Array.isArray(out.all)) {
    out.all = out.all.map((item: any) =>
      isPlainObject(item) ? normalizeReceiptTransaction(item) : item
    );
  }
  return out;
}

export function encodeStatementCursor(row: {
  created_at?: string | null;
  id?: string | number | null;
}): string | null {
  if (!row?.created_at || row.id === undefined || row.id === null) return null;
  const payload = JSON.stringify({ c: String(row.created_at), i: String(row.id) });
  return Buffer.from(payload, "utf8").toString("base64url");
}

const STRICT_ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

export function decodeStatementCursor(rawCursor: string | null): DecodedStatementCursor | null {
  if (!rawCursor || rawCursor.length > 256) return null;
  try {
    const parsed = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8"));
    const c = typeof parsed?.c === "string" ? parsed.c.trim() : "";
    const i = typeof parsed?.i === "string" ? parsed.i.trim() : "";
    if (!STRICT_ISO_TIMESTAMP_RE.test(c) || Number.isNaN(Date.parse(c))) return null;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(i)) return null;
    return { createdAt: c, id: i };
  } catch {
    return null;
  }
}

const ADMIN_STATEMENT_META_ALLOWLIST = new Set([
  "provider",
  "gateway",
  "fee",
  "kora_fee",
  "gateway_fee",
  "paayh_fee",
  "transfer_fee",
  "net_amount",
  "fee_bearer",
  "bankName",
  "bank_name",
  "accountName",
  "account_name",
  "account_last4",
  "account_number_masked",
  "brand_name",
  "ad_id",
  "ad_category",
  "ad_category_label",
  "earning_source_label",
  "is_bidded",
  "is_poll",
  "amount",
  "currency",
  "reference",
]);

/**
 * Unified Admin statement masking helper built on `sanitizeStatementMetadata`.
 * Strictly allowlists safe operational metadata fields and drops `bvn`/`nin`, hashes,
 * nested bank objects, and any inline `enc:v[12]:` ciphertext.
 */
export function maskAdminStatementRow<T extends Record<string, any>>(tx: T): T {
  if (!tx || typeof tx !== "object") return tx;
  const isWithdrawal = String(tx.type || "").trim().toLowerCase() === "withdrawal";
  const {
    sanitizedRow,
    topAccountCandidates,
    topLast4Candidates,
    hadTopAccountField,
  } = sanitizeTopLevelRowFields(tx);
  const { metadata: sanitizedMeta, hasAccountField, last4, masked } = sanitizeStatementMetadata(
    tx.metadata,
    {
      isWithdrawal,
      extraAccountCandidates: topAccountCandidates,
      extraLast4Candidates: topLast4Candidates,
    }
  );

  const allowlistedMeta: Record<string, any> = {};
  for (const key of Object.keys(sanitizedMeta)) {
    if (!ADMIN_STATEMENT_META_ALLOWLIST.has(key)) continue;
    const val = sanitizedMeta[key];
    // Never pass nested objects/arrays or residual ciphertext through to Admin UI/CSV
    if (val !== null && typeof val === "object") continue;
    if (typeof val === "string") {
      allowlistedMeta[key] = scrubInlineCiphertext(val);
    } else {
      allowlistedMeta[key] = val;
    }
  }

  if (hasAccountField || hadTopAccountField || isWithdrawal) {
    allowlistedMeta.account_last4 = last4;
    allowlistedMeta.account_number_masked = masked;
    allowlistedMeta.accountNumber = last4 ? `••••${last4}` : masked;
  }

  const out: Record<string, any> = { ...sanitizedRow, metadata: allowlistedMeta };
  if ("description" in out) {
    out.description = maskDescriptionBankText(out.description, isWithdrawal);
  }
  return out as T;
}

/**
 * Normalizes a payment/withdrawal row so receipts always include accurate
 * fee, net_amount, provider, and fee_bearer fields matching the gateway schedule,
 * and strictly strips/masks sensitive bank account and identity fields on ALL rows.
 */
export function normalizeReceiptTransaction<T extends Record<string, any>>(row: T) {
  const isWithdrawal = String(row.type || "").trim().toLowerCase() === "withdrawal";
  const {
    sanitizedRow,
    topAccountCandidates,
    topLast4Candidates,
    hadTopAccountNumberSnake,
    hadTopAccountField,
  } = sanitizeTopLevelRowFields(row);

  const {
    metadata: meta,
    last4,
    masked,
  } = sanitizeStatementMetadata(row.metadata, {
    isWithdrawal,
    extraAccountCandidates: topAccountCandidates,
    extraLast4Candidates: topLast4Candidates,
  });

  if ("description" in sanitizedRow) {
    sanitizedRow.description = maskDescriptionBankText(sanitizedRow.description, isWithdrawal);
  }
  if (hadTopAccountNumberSnake) {
    sanitizedRow.account_number = masked;
  }
  if (hadTopAccountField) {
    sanitizedRow.account_last4 = last4;
  }
  if ("account_number_masked" in row || "accountNumberMasked" in row || hadTopAccountNumberSnake) {
    sanitizedRow.account_number_masked = masked;
  }

  const grossAmount = Number(row.amount || 0);

  if (isWithdrawal) {
    const historicalProvider =
      meta.provider === "paystack" || meta.provider === "kora" ? meta.provider : undefined;
    const parseFeeVal = (v: unknown): number | null => {
      if (v === undefined || v === null || String(v).trim() === "") return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : null;
    };
    const actualKoraFee = parseFeeVal(meta.kora_fee ?? meta.gateway_fee ?? meta.kora_data?.fee);
    const paayhFee = parseFeeVal(meta.paayh_fee);
    const fallbackExplicitFee = parseFeeVal(meta.transfer_fee ?? meta.fee);
    const fee =
      actualKoraFee !== null && paayhFee !== null
        ? Number((actualKoraFee + paayhFee).toFixed(2))
        : actualKoraFee !== null
        ? actualKoraFee
        : fallbackExplicitFee !== null
        ? fallbackExplicitFee
        : historicalProvider === "paystack"
        ? grossAmount <= 5000
          ? 10.75
          : grossAmount <= 50000
          ? 26.88
          : 53.75
        : PayoutProvider.calculateTransferFee(grossAmount, "kora");
    const netAmount =
      typeof meta.net_amount === "number" && Number.isFinite(meta.net_amount)
        ? meta.net_amount
        : Math.max(0, Number((grossAmount - fee).toFixed(2)));
    const resolvedProvider = historicalProvider || meta.provider || PayoutProvider.getActiveGateway();
    const feeBearer = meta.fee_bearer || "user";

    return {
      ...sanitizedRow,
      fee,
      net_amount: netAmount,
      provider: resolvedProvider,
      fee_bearer: feeBearer,
      metadata: {
        ...meta,
        provider: resolvedProvider,
        fee,
        net_amount: netAmount,
        fee_bearer: feeBearer,
      },
    } as Record<string, any>;
  }

  const fee = typeof meta.fee === "number" && Number.isFinite(meta.fee) ? meta.fee : 0;
  const netAmount =
    typeof meta.net_amount === "number" && Number.isFinite(meta.net_amount)
      ? meta.net_amount
      : Math.max(0, Number((grossAmount - fee).toFixed(2)));

  return {
    ...sanitizedRow,
    fee,
    net_amount: netAmount,
    provider: meta.provider || null,
    fee_bearer: meta.fee_bearer || null,
    metadata: meta,
  } as Record<string, any>;
}
