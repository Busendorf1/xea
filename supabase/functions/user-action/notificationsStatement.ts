import { jsonResponse } from "../_shared/cors.ts";
import { decryptSensitiveFieldEdge } from "../_shared/crypto.ts";
import { primeUserIdCacheEdge, resolveUserIdByEmailEdge } from "../_shared/userIdResolver.ts";

const ENC_VALUE_RE_EDGE = /^enc:v[12]:/i;
const ANY_ENC_RE_EDGE = /enc:v\d+:/i;
const INLINE_ENC_RE_EDGE = /enc:v\d+:[^\s,)"'\]}]+/gi;
const PRE_MASKED_LAST4_RE_EDGE = /^[•*xX]+(\d{4})$/;
const MAX_SANITIZE_DEPTH_EDGE = 6;
const WITHDRAWAL_DESC_KEYWORD_RE_EDGE = /\b(withdrawal|withdraw|payout|bank|account|nuban|acct)\b/i;

const STRIP_SENSITIVE_KEY_NORMS_EDGE = new Set([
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

const SENSITIVE_TOKEN_SET_EDGE = new Set(["bvn", "nin"]);
const ACCOUNT_SECRET_SUFFIX_RE_EDGE =
  /^(?:encrypted|enc)?(?:account|acct|nuban|bankaccount|destinationaccount|beneficiaryaccount|recipientaccount|payoutaccount|settlementaccount|virtualaccount)(?:no|num|number)?(?:enc|encrypted|hash(?:v\d+)?)$/;
const ACCOUNT_SECRET_PREFIX_RE_EDGE =
  /^encrypted(?:account|acct|nuban|bankaccount|destinationaccount|beneficiaryaccount|recipientaccount|payoutaccount|settlementaccount|virtualaccount)(?:no|num|number)?$/;
const ACCOUNT_ENC_STRIP_RE_EDGE =
  /^(?:encrypted)?(?:account|acct|nuban|bankaccount|destinationaccount|beneficiaryaccount|recipientaccount|payoutaccount|settlementaccount|virtualaccount)(?:no|num|number)?(?:enc|encrypted)?$/;

const ACCOUNT_NUMBER_KEY_NORMS_EDGE = new Set([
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

const NESTED_ACCOUNT_CONTEXT_NORMS_EDGE = new Set([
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

const ACCOUNT_LAST4_KEY_NORMS_EDGE = new Set(["accountlast4"]);

const ACCOUNT_MASKED_KEY_NORMS_EDGE = new Set([
  "accountnumbermasked",
  "maskedaccountnumber",
  "accountmasked",
  "maskedaccount",
]);

const BVN_NIN_DESC_RE_EDGE = /\b(bvn|nin)(\s*[:#=-]?\s*)\d{9,14}\b/gi;
const GROUPED_DIGITS_RE_EDGE = /\b(?:\d[-\s]?){9,11}\d\b/g;
const ISO_DATE_PREFIX_RE_EDGE = /^\d{4}-\d{2}-\d{2}$/;

function isWithdrawalTypeEdge(type: unknown): boolean {
  return String(type || "").trim().toLowerCase() === "withdrawal";
}

function splitKeyTokensEdge(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function normalizeMetaKeyEdge(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function isSensitiveStripKeyEdge(rawKey: string, norm: string): boolean {
  if (STRIP_SENSITIVE_KEY_NORMS_EDGE.has(norm)) return true;
  if (ACCOUNT_SECRET_SUFFIX_RE_EDGE.test(norm) || ACCOUNT_SECRET_PREFIX_RE_EDGE.test(norm)) {
    return true;
  }
  return splitKeyTokensEdge(rawKey).some((tok) => SENSITIVE_TOKEN_SET_EDGE.has(tok));
}

function isAccountEncStripKeyEdge(norm: string): boolean {
  return (
    norm.endsWith("enc") ||
    norm.endsWith("encrypted") ||
    norm.startsWith("encrypted")
  ) &&
    !norm.includes("bvn") &&
    !norm.includes("nin") &&
    ACCOUNT_ENC_STRIP_RE_EDGE.test(norm);
}

function scrubInlineCiphertextEdge(value: unknown): unknown {
  if (typeof value !== "string" || !value || !ANY_ENC_RE_EDGE.test(value)) return value;
  return value.replace(INLINE_ENC_RE_EDGE, "****").replace(ANY_ENC_RE_EDGE, "****");
}

function isPlainObjectEdge(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseMetadataObjectEdge(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return isPlainObjectEdge(parsed) ? { ...parsed } : {};
    } catch {
      return {};
    }
  }
  return isPlainObjectEdge(raw) ? { ...raw } : {};
}

async function safeDecryptAccountCandidateEdge(raw: string): Promise<string> {
  if (!ENC_VALUE_RE_EDGE.test(raw)) return "";
  try {
    const decrypted = await decryptSensitiveFieldEdge(raw);
    if (!decrypted) return "";
    const trimmed = String(decrypted).trim();
    if (!trimmed || ANY_ENC_RE_EDGE.test(trimmed)) return "";
    return trimmed;
  } catch {
    return "";
  }
}

async function extractLast4FromAccountValueEdge(raw: unknown): Promise<string> {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  let candidate = String(raw).trim();
  if (!candidate) return "";

  if (ANY_ENC_RE_EDGE.test(candidate)) {
    candidate = await safeDecryptAccountCandidateEdge(candidate);
    if (!candidate) return "";
  }

  const preMasked = candidate.match(PRE_MASKED_LAST4_RE_EDGE);
  if (preMasked) return preMasked[1];
  if (/[•*]/.test(candidate)) return "";

  const digits = candidate.replace(/\D/g, "");
  // Require > 4 digits for raw account numbers so short values (e.g. "123", "1234") mask to "****".
  return digits.length > 4 ? digits.slice(-4) : "";
}

async function extractLast4FromExplicitFieldEdge(raw: unknown): Promise<string> {
  if (typeof raw !== "string" && typeof raw !== "number") return "";
  let candidate = String(raw).trim();
  if (!candidate) return "";

  if (ANY_ENC_RE_EDGE.test(candidate)) {
    candidate = await safeDecryptAccountCandidateEdge(candidate);
    if (!candidate) return "";
  }

  const preMasked = candidate.match(PRE_MASKED_LAST4_RE_EDGE);
  if (preMasked) return preMasked[1];
  if (/[•*]/.test(candidate)) return "";

  const digits = candidate.replace(/\D/g, "");
  return digits.length >= 4 ? digits.slice(-4) : "";
}

function formatMaskedAccountEdge(last4: string): string {
  return /^\d{4}$/.test(last4) ? `******${last4}` : "****";
}

function maskDescriptionBankTextEdge(desc: unknown, isWithdrawal: boolean): unknown {
  if (typeof desc !== "string" || !desc) return desc;
  let out = desc.replace(INLINE_ENC_RE_EDGE, "****").replace(ANY_ENC_RE_EDGE, "****");
  out = out.replace(BVN_NIN_DESC_RE_EDGE, "$1$2****");
  if (isWithdrawal || WITHDRAWAL_DESC_KEYWORD_RE_EDGE.test(out)) {
    out = out.replace(/\b\d{6,14}(\d{4})\b/g, "******$1");
    out = out.replace(GROUPED_DIGITS_RE_EDGE, (match) => {
      if (ISO_DATE_PREFIX_RE_EDGE.test(match)) return match;
      const digits = match.replace(/\D/g, "");
      if (digits.length >= 10 && digits.length <= 12) {
        return `******${digits.slice(-4)}`;
      }
      return match;
    });
  }
  return out;
}

async function sanitizeJsonStringIfObjectEdge(
  value: string,
  inAccountContext: boolean,
  depth: number,
  seen: WeakSet<object>,
): Promise<string> {
  const trimmed = value.trim();
  if (
    depth <= MAX_SANITIZE_DEPTH_EDGE &&
    ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]")))
  ) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainObjectEdge(parsed) || Array.isArray(parsed)) {
        const sanitized = await sanitizeNestedObjectEdge(parsed, inAccountContext, depth + 1, seen);
        return JSON.stringify(sanitized ?? (Array.isArray(parsed) ? [] : {}));
      }
    } catch {
      // Fall through to inline ciphertext scrubbing
    }
  }
  return String(scrubInlineCiphertextEdge(value));
}

async function sanitizeNestedObjectEdge(
  input: unknown,
  inAccountContext: boolean,
  depth: number,
  seen: WeakSet<object>,
): Promise<unknown> {
  if (typeof input === "string") {
    return await sanitizeJsonStringIfObjectEdge(input, inAccountContext, depth, seen);
  }
  if (!input || typeof input !== "object") return input;
  if (depth > MAX_SANITIZE_DEPTH_EDGE) return undefined;
  if (seen.has(input)) return undefined;
  seen.add(input);

  try {
    if (Array.isArray(input)) {
      return await Promise.all(
        input.map((item) => sanitizeNestedObjectEdge(item, inAccountContext, depth + 1, seen)),
      );
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      const norm = normalizeMetaKeyEdge(k);
      if (isSensitiveStripKeyEdge(k, norm)) {
        continue;
      }
      if (ACCOUNT_LAST4_KEY_NORMS_EDGE.has(norm)) {
        out[k] = await extractLast4FromExplicitFieldEdge(v);
        continue;
      }
      if (ACCOUNT_MASKED_KEY_NORMS_EDGE.has(norm)) {
        out[k] = formatMaskedAccountEdge(await extractLast4FromExplicitFieldEdge(v));
        continue;
      }
      if (
        ACCOUNT_NUMBER_KEY_NORMS_EDGE.has(norm) ||
        (inAccountContext && (norm === "account" || norm === "number"))
      ) {
        if (isPlainObjectEdge(v)) {
          out[k] = await sanitizeNestedObjectEdge(
            v,
            NESTED_ACCOUNT_CONTEXT_NORMS_EDGE.has(norm) || inAccountContext,
            depth + 1,
            seen,
          );
        } else {
          out[k] = formatMaskedAccountEdge(await extractLast4FromAccountValueEdge(v));
        }
        continue;
      }
      if (isPlainObjectEdge(v) || Array.isArray(v) || typeof v === "string") {
        out[k] = await sanitizeNestedObjectEdge(
          v,
          NESTED_ACCOUNT_CONTEXT_NORMS_EDGE.has(norm),
          depth + 1,
          seen,
        );
        continue;
      }
      out[k] = v;
    }
    return out;
  } finally {
    seen.delete(input);
  }
}

async function sanitizeStatementRowEdge(
  row: Record<string, unknown>,
  options?: { forceWithdrawal?: boolean },
): Promise<Record<string, unknown>> {
  const isWithdrawal = Boolean(options?.forceWithdrawal || isWithdrawalTypeEdge(row.type));
  const sanitizedRow: Record<string, unknown> = {};
  const accountCandidates: unknown[] = [];
  const last4Candidates: unknown[] = [];
  let hadTopAccountNumberSnake = false;
  let hadTopAccountField = false;

  for (const [k, v] of Object.entries(row)) {
    if (k === "metadata") continue;
    const norm = normalizeMetaKeyEdge(k);
    if (isSensitiveStripKeyEdge(k, norm)) {
      if (isAccountEncStripKeyEdge(norm)) {
        hadTopAccountField = true;
        accountCandidates.push(v);
      }
      continue;
    }
    if (ACCOUNT_LAST4_KEY_NORMS_EDGE.has(norm)) {
      hadTopAccountField = true;
      last4Candidates.push(v);
      continue;
    }
    if (ACCOUNT_MASKED_KEY_NORMS_EDGE.has(norm)) {
      hadTopAccountField = true;
      last4Candidates.push(v);
      continue;
    }
    if (ACCOUNT_NUMBER_KEY_NORMS_EDGE.has(norm)) {
      hadTopAccountField = true;
      if (k === "account_number") hadTopAccountNumberSnake = true;
      if (isPlainObjectEdge(v)) {
        if ("account" in v) accountCandidates.push(v.account);
        if ("number" in v) accountCandidates.push(v.number);
        if ("account_number" in v) accountCandidates.push(v.account_number);
        if ("accountNumber" in v) accountCandidates.push(v.accountNumber);
        sanitizedRow[k] = await sanitizeNestedObjectEdge(v, true, 1, new WeakSet<object>());
      } else {
        accountCandidates.push(v);
      }
      continue;
    }
    if (k !== "description" && typeof v === "string") {
      sanitizedRow[k] = scrubInlineCiphertextEdge(v);
      continue;
    }
    sanitizedRow[k] = v;
  }

  const hasMetadataProp = "metadata" in row;
  const sourceMeta = parseMetadataObjectEdge(row.metadata);
  const cleanedMeta: Record<string, unknown> = {};
  const metaAccountCandidates: unknown[] = [];
  const metaLast4Candidates: unknown[] = [];
  const seen = new WeakSet<object>();
  let hasMetaAccountField = false;

  for (const [k, v] of Object.entries(sourceMeta)) {
    const norm = normalizeMetaKeyEdge(k);
    if (isSensitiveStripKeyEdge(k, norm)) {
      if (isAccountEncStripKeyEdge(norm)) {
        hasMetaAccountField = true;
        metaAccountCandidates.push(v);
      }
      continue;
    }
    if (ACCOUNT_LAST4_KEY_NORMS_EDGE.has(norm)) {
      hasMetaAccountField = true;
      metaLast4Candidates.push(v);
      continue;
    }
    if (ACCOUNT_MASKED_KEY_NORMS_EDGE.has(norm)) {
      hasMetaAccountField = true;
      metaLast4Candidates.push(v);
      continue;
    }
    if (ACCOUNT_NUMBER_KEY_NORMS_EDGE.has(norm)) {
      hasMetaAccountField = true;
      if (isPlainObjectEdge(v)) {
        if ("account" in v) metaAccountCandidates.push(v.account);
        if ("number" in v) metaAccountCandidates.push(v.number);
        if ("account_number" in v) metaAccountCandidates.push(v.account_number);
        if ("accountNumber" in v) metaAccountCandidates.push(v.accountNumber);
        if ("account_number_enc" in v) metaAccountCandidates.push(v.account_number_enc);
        if ("accountNumberEnc" in v) metaAccountCandidates.push(v.accountNumberEnc);
        cleanedMeta[k] = await sanitizeNestedObjectEdge(v, true, 1, seen);
      } else {
        metaAccountCandidates.push(v);
      }
      continue;
    }
    if (isPlainObjectEdge(v) || Array.isArray(v) || typeof v === "string") {
      if (isPlainObjectEdge(v) && NESTED_ACCOUNT_CONTEXT_NORMS_EDGE.has(norm)) {
        if ("account" in v) metaAccountCandidates.push(v.account);
        if ("number" in v) metaAccountCandidates.push(v.number);
        if ("account_number" in v) metaAccountCandidates.push(v.account_number);
        if ("accountNumber" in v) metaAccountCandidates.push(v.accountNumber);
      }
      cleanedMeta[k] = await sanitizeNestedObjectEdge(
        v,
        NESTED_ACCOUNT_CONTEXT_NORMS_EDGE.has(norm),
        1,
        seen,
      );
      continue;
    }
    cleanedMeta[k] = v;
  }

  let last4 = "";
  for (const candidate of [...accountCandidates, ...metaAccountCandidates]) {
    const extracted = await extractLast4FromAccountValueEdge(candidate);
    if (extracted) {
      last4 = extracted;
      break;
    }
  }
  if (!last4) {
    for (const candidate of [...last4Candidates, ...metaLast4Candidates]) {
      const extracted = await extractLast4FromExplicitFieldEdge(candidate);
      if (extracted) {
        last4 = extracted;
        break;
      }
    }
  }

  const masked = formatMaskedAccountEdge(last4);
  const hasAnyAccountField = hadTopAccountField || hasMetaAccountField;

  if (isWithdrawal || hasMetaAccountField || hadTopAccountField) {
    if (isWithdrawal || hasMetadataProp || hasMetaAccountField) {
      cleanedMeta.account_last4 = last4;
      cleanedMeta.account_number_masked = masked;
    }
  }

  if (hasMetadataProp || isWithdrawal) {
    sanitizedRow.metadata = cleanedMeta;
  }

  if (isWithdrawal) {
    const bankLabel = String(
      cleanedMeta.bank_name || cleanedMeta.bankName || sanitizedRow.bank_name || "Bank",
    );
    sanitizedRow.type = "withdrawal";
    sanitizedRow.account_number = masked;
    sanitizedRow.account_last4 = last4;
    sanitizedRow.description = sanitizedRow.description
      ? maskDescriptionBankTextEdge(sanitizedRow.description, true)
      : `Withdrawal to ${bankLabel} (${masked})`;
  } else {
    if ("description" in sanitizedRow) {
      sanitizedRow.description = maskDescriptionBankTextEdge(sanitizedRow.description, false);
    }
    if (hadTopAccountNumberSnake) {
      sanitizedRow.account_number = masked;
    }
    if (hasAnyAccountField) {
      sanitizedRow.account_last4 = last4;
    }
    if (
      "account_number_masked" in row ||
      "accountNumberMasked" in row ||
      hadTopAccountNumberSnake
    ) {
      sanitizedRow.account_number_masked = masked;
    }
  }

  return sanitizedRow;
}

export async function fetchUnreadNotificationsCount(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<number> {
  try {
    const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
    const userId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
    let unreadNotifQuery = supabase
      .from("notifications")
      .select("id", { count: "exact", head: true });
    unreadNotifQuery = userId
      ? unreadNotifQuery.eq("user_id", userId)
      : unreadNotifQuery.eq("user_email", cleanEmail);

    const [{ count: unreadNotifCount }, { data: announcements }, { data: readAnn }, { data: viewer }] =
      await Promise.all([
        unreadNotifQuery
          .eq("read", false)
          .gte("created_at", fifteenDaysAgo),
        supabase
          .from("global_announcements")
          .select("id, target, created_at")
          .gte("created_at", fifteenDaysAgo)
          .order("created_at", { ascending: false })
          .limit(30),
        supabase
          .from("read_announcements")
          .select("announcement_id")
          .eq("user_email", cleanEmail)
          .limit(200),
        supabase
          .from("users")
          .select("id, created_at, monetized")
          .eq("email", cleanEmail)
          .maybeSingle(),
      ]);
    if (viewer?.id) {
      primeUserIdCacheEdge(cleanEmail, String(viewer.id));
    }

    const userSignupTime = viewer?.created_at ? new Date(String(viewer.created_at)).getTime() : 0;
    const isMonetized =
      viewer?.monetized === true ||
      ["true", "yes", "1", "t"].includes(String(viewer?.monetized || "").toLowerCase().trim());

    const readSet = new Set(
      (readAnn || []).map((r: { announcement_id: string }) => String(r.announcement_id)),
    );
    const unreadAnnouncements = (announcements || []).filter((a: Record<string, unknown>) => {
      const aTime = a?.created_at ? new Date(String(a.created_at)).getTime() : 0;
      if (userSignupTime > 0 && aTime < userSignupTime - 60_000) return false;
      const target = String(a?.target || "all").toLowerCase().trim();
      const targetOk = isMonetized
        ? target === "all" || target === "monetized"
        : target === "all" || target === "unmonetized";
      return targetOk && !readSet.has(String(a.id));
    }).length;

    return Number(unreadNotifCount || 0) + unreadAnnouncements;
  } catch {
    return 0;
  }
}

export async function handleGetNotifications(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<Response> {
  const fifteenDaysAgo = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
  const userId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
  let notifListQuery = supabase
    .from("notifications")
    .select("id, user_email, title, message, read, created_at");
  notifListQuery = userId
    ? notifListQuery.eq("user_id", userId)
    : notifListQuery.eq("user_email", cleanEmail);

  const [{ data: userNotifs }, { data: announcements }, { data: readAnn }, { data: viewer }] =
    await Promise.all([
      notifListQuery
        .gte("created_at", fifteenDaysAgo)
        .order("created_at", { ascending: false })
        .limit(60),
      supabase
        .from("global_announcements")
        .select("id, title, message, target, created_at")
        .gte("created_at", fifteenDaysAgo)
        .order("created_at", { ascending: false })
        .limit(30),
      supabase
        .from("read_announcements")
        .select("announcement_id")
        .eq("user_email", cleanEmail)
        .limit(200),
      supabase
        .from("users")
        .select("id, created_at, monetized")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);
  if (viewer?.id) {
    primeUserIdCacheEdge(cleanEmail, String(viewer.id));
  }

  const userSignupTime = viewer?.created_at ? new Date(String(viewer.created_at)).getTime() : 0;
  const isMonetized =
    viewer?.monetized === true ||
    ["true", "yes", "1", "t"].includes(String(viewer?.monetized || "").toLowerCase().trim());

  const readSet = new Set(
    (readAnn || []).map((r: { announcement_id: string }) => String(r.announcement_id)),
  );

  const formattedPrivate = (userNotifs || []).map((n: Record<string, unknown>) => ({
    id: n.id,
    user_email: n.user_email,
    title: n.title,
    message: n.message,
    read: Boolean(n.read),
    created_at: n.created_at,
    is_global: false,
  }));

  const formattedAnnouncements = (announcements || [])
    .filter((a: Record<string, unknown>) => {
      const aTime = a?.created_at ? new Date(String(a.created_at)).getTime() : 0;
      if (userSignupTime > 0 && aTime < userSignupTime - 60_000) return false;
      const target = String(a?.target || "all").toLowerCase().trim();
      return isMonetized
        ? target === "all" || target === "monetized"
        : target === "all" || target === "unmonetized";
    })
    .map((a: Record<string, unknown>) => ({
      id: a.id,
      user_email: cleanEmail,
      title: a.title || "Platform Announcement",
      message: a.message || "",
      read: readSet.has(String(a.id)),
      created_at: a.created_at,
      is_global: true,
    }));

  const combined = [...formattedPrivate, ...formattedAnnouncements].sort(
    (a: Record<string, unknown>, b: Record<string, unknown>) =>
      new Date(String(b.created_at || 0)).getTime() -
      new Date(String(a.created_at || 0)).getTime(),
  );

  const seenIds = new Set<string>();
  const seenContentKeys = new Set<string>();
  const deduplicated: Record<string, unknown>[] = [];

  const emojiRe =
    /[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu;

  for (const item of combined) {
    if (!item || !item.id) continue;
    const strId = String(item.id);
    if (seenIds.has(strId)) continue;
    seenIds.add(strId);

    const normTitle = String(item.title || "").replace(emojiRe, "").trim().toLowerCase();
    const normMsg = String(item.message || "").replace(emojiRe, "").trim().toLowerCase();
    const notifTime = item.created_at ? new Date(String(item.created_at)).getTime() : 0;
    const timeWindow = notifTime > 0 ? Math.floor(notifTime / (30 * 60 * 1000)) : 0;
    const contentKey = `${normTitle}:::${normMsg}:::${timeWindow}`;

    if (seenContentKeys.has(contentKey)) continue;
    seenContentKeys.add(contentKey);
    deduplicated.push(item);
  }

  return jsonResponse(deduplicated);
}

export async function handleMarkNotificationsRead(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const notificationId = body?.notificationId;
  const all = Boolean(body?.all);
  const userId = await resolveUserIdByEmailEdge(supabase, cleanEmail);

  if (all) {
    let markAllQuery = supabase
      .from("notifications")
      .update({ read: true });
    markAllQuery = userId
      ? markAllQuery.eq("user_id", userId)
      : markAllQuery.eq("user_email", cleanEmail);

    const [, { data: viewer }] = await Promise.all([
      markAllQuery,
      supabase
        .from("users")
        .select("id, created_at, monetized")
        .eq("email", cleanEmail)
        .maybeSingle(),
    ]);
    if (viewer?.id) {
      primeUserIdCacheEdge(cleanEmail, String(viewer.id));
    }

    if (viewer?.created_at) {
      const graceIso = new Date(new Date(String(viewer.created_at)).getTime() - 60_000).toISOString();
      const isMonetized =
        viewer.monetized === true ||
        ["true", "yes", "1", "t"].includes(String(viewer.monetized || "").toLowerCase().trim());
      let annQ = supabase.from("global_announcements").select("id").gte("created_at", graceIso);
      annQ = isMonetized
        ? annQ.in("target", ["all", "monetized"])
        : annQ.in("target", ["all", "unmonetized"]);
      const { data: activeAnns } = await annQ.limit(100);
      if (Array.isArray(activeAnns) && activeAnns.length > 0) {
        await supabase
          .from("read_announcements")
          .upsert(
            activeAnns.map((a: { id: string | number }) => ({
              user_email: cleanEmail,
              announcement_id: a.id,
            })),
            { onConflict: "user_email,announcement_id" },
          );
      }
    }
  } else if (notificationId) {
    const rawId = String(notificationId).replace(/^ann_/, "").trim();
    const { data: globalRow } = await supabase
      .from("global_announcements")
      .select("id")
      .eq("id", rawId)
      .maybeSingle();

    if (globalRow?.id || String(notificationId).startsWith("ann_")) {
      await supabase
        .from("read_announcements")
        .upsert(
          [{ user_email: cleanEmail, announcement_id: rawId }],
          { onConflict: "user_email,announcement_id" },
        );
    } else {
      let markOneQuery = supabase
        .from("notifications")
        .update({ read: true })
        .eq("id", notificationId);
      markOneQuery = userId
        ? markOneQuery.eq("user_id", userId)
        : markOneQuery.eq("user_email", cleanEmail);
      await markOneQuery;
    }
  }

  return jsonResponse({ success: true });
}

export async function handleDeleteNotifications(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const notificationIds = body?.notificationIds;
  const all = Boolean(body?.all);
  const userId = await resolveUserIdByEmailEdge(supabase, cleanEmail);

  if (all) {
    let delAllQuery = supabase.from("notifications").delete();
    delAllQuery = userId
      ? delAllQuery.eq("user_id", userId)
      : delAllQuery.eq("user_email", cleanEmail);
    await delAllQuery;
    const { data: activeAnns } = await supabase
      .from("global_announcements")
      .select("id")
      .limit(50);
    if (Array.isArray(activeAnns) && activeAnns.length > 0) {
      await supabase
        .from("read_announcements")
        .upsert(
          activeAnns.map((a: { id: string | number }) => ({
            user_email: cleanEmail,
            announcement_id: a.id,
          })),
          { onConflict: "user_email,announcement_id" },
        );
    }
  } else if (Array.isArray(notificationIds) && notificationIds.length > 0) {
    const normalizedIds = notificationIds
      .map((id: unknown) => String(id || "").replace(/^ann_/, "").trim())
      .filter(Boolean);
    if (normalizedIds.length > 0) {
      let delSelectedQuery = supabase
        .from("notifications")
        .delete()
        .in("id", normalizedIds);
      delSelectedQuery = userId
        ? delSelectedQuery.eq("user_id", userId)
        : delSelectedQuery.eq("user_email", cleanEmail);
      await delSelectedQuery;

      const { data: matchingGlobals } = await supabase
        .from("global_announcements")
        .select("id")
        .in("id", normalizedIds.slice(0, 100))
        .limit(100);
      if (Array.isArray(matchingGlobals) && matchingGlobals.length > 0) {
        await supabase
          .from("read_announcements")
          .upsert(
            matchingGlobals.map((g: { id: string | number }) => ({
              user_email: cleanEmail,
              announcement_id: g.id,
            })),
            { onConflict: "user_email,announcement_id" },
          );
      }
    }
  }

  return jsonResponse({ success: true });
}

const STRICT_ISO_CURSOR_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

function encodeStatementCursorEdge(row: {
  created_at?: unknown;
  id?: unknown;
}): string | null {
  if (!row?.created_at || row.id === undefined || row.id === null) return null;
  const payload = JSON.stringify({ c: String(row.created_at), i: String(row.id) });
  return btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeStatementCursorEdge(
  rawCursor: unknown,
): { createdAt: string; id: string } | null {
  if (typeof rawCursor !== "string") return null;
  const trimmed = rawCursor.trim();
  if (!trimmed || trimmed.length > 256 || !/^[A-Za-z0-9_-]+$/.test(trimmed)) return null;
  try {
    const padded = trimmed.replace(/-/g, "+").replace(/_/g, "/") +
      "=".repeat((4 - (trimmed.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded));
    const c = typeof parsed?.c === "string" ? parsed.c.trim() : "";
    const i = typeof parsed?.i === "string" ? parsed.i.trim() : "";
    if (!STRICT_ISO_CURSOR_RE.test(c) || Number.isNaN(Date.parse(c))) return null;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(i)) return null;
    return { createdAt: c, id: i };
  } catch {
    return null;
  }
}

export async function handleGetStatement(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const rawCursor = body?.cursor;
  const hasCursor = rawCursor !== undefined && rawCursor !== null && String(rawCursor).trim() !== "";
  const decodedCursor = hasCursor ? decodeStatementCursorEdge(rawCursor) : null;
  if (hasCursor && !decodedCursor) {
    return jsonResponse({ error: "Invalid pagination cursor" }, 400);
  }
  const requestedLimit = Number(body?.limit);
  const pageLimit = Number.isFinite(requestedLimit) && requestedLimit >= 1
    ? Math.min(500, Math.floor(requestedLimit))
    : 200;

  const userId = await resolveUserIdByEmailEdge(supabase, cleanEmail);
  let paymentsQuery = supabase
    .from("payments")
    .select("id, reference, amount, status, type, description, metadata, created_at");
  paymentsQuery = userId
    ? paymentsQuery.eq("user_id", userId)
    : paymentsQuery.eq("user_email", cleanEmail);

  if (decodedCursor) {
    paymentsQuery = paymentsQuery.or(
      `created_at.lt.${decodedCursor.createdAt},and(created_at.eq.${decodedCursor.createdAt},id.lt.${decodedCursor.id})`,
    );
  }

  let legacyWdQuery = supabase
    .from("withdrawals")
    .select("id, reference, amount, fee, bank_name, account_number, account_name, status, created_at")
    .eq("user_email", cleanEmail);
  if (decodedCursor) {
    legacyWdQuery = legacyWdQuery.lt("created_at", decodedCursor.createdAt);
  }

  const orderedPayments = paymentsQuery.order("created_at", { ascending: false });
  const paymentsExec = typeof orderedPayments?.order === "function"
    ? orderedPayments.order("id", { ascending: false })
    : orderedPayments;

  const [{ data: rawPaymentsRows, error: payErr }, { data: withdrawalRows }] = await Promise.all([
    paymentsExec.limit(pageLimit + 1),
    legacyWdQuery
      .order("created_at", { ascending: false })
      .limit(decodedCursor ? Math.min(pageLimit, 100) : 100),
  ]);

  if (payErr) {
    return jsonResponse({ error: "Try again later" }, 500);
  }

  const fetchedPayments = rawPaymentsRows || [];
  const hasMore = fetchedPayments.length > pageLimit;
  const paymentsRows = hasMore ? fetchedPayments.slice(0, pageLimit) : fetchedPayments;
  const nextCursor = hasMore && paymentsRows.length > 0
    ? encodeStatementCursorEdge(paymentsRows[paymentsRows.length - 1])
    : null;

  const safePayments = await Promise.all(
    paymentsRows
      .filter((r: Record<string, unknown>) => !isWithdrawalTypeEdge(r.type))
      .map((r: Record<string, unknown>) => sanitizeStatementRowEdge(r)),
  );

  const paymentWithdrawals = await Promise.all(
    paymentsRows
      .filter((r: Record<string, unknown>) => isWithdrawalTypeEdge(r.type))
      .map((r: Record<string, unknown>) =>
        sanitizeStatementRowEdge(r, { forceWithdrawal: true }),
      ),
  );

  const legacyWithdrawals = await Promise.all(
    (withdrawalRows || []).map((w: Record<string, unknown>) =>
      sanitizeStatementRowEdge(w, { forceWithdrawal: true }),
    ),
  );

  // Merge payments withdrawals AND legacy withdrawals without dropping newer rows
  const seenWdRefs = new Set<string>();
  const safeWithdrawals: Record<string, unknown>[] = [];
  for (const row of [...paymentWithdrawals, ...legacyWithdrawals]) {
    const ref = String((row as Record<string, unknown>).reference || "").trim();
    const dedupKey = ref || `id:${String((row as Record<string, unknown>).id || "")}`;
    if (seenWdRefs.has(dedupKey)) continue;
    seenWdRefs.add(dedupKey);
    safeWithdrawals.push(row as Record<string, unknown>);
  }
  safeWithdrawals.sort(
    (a: Record<string, unknown>, b: Record<string, unknown>) =>
      new Date(String(b.created_at || 0)).getTime() -
      new Date(String(a.created_at || 0)).getTime(),
  );

  const all = [...safePayments, ...safeWithdrawals].sort(
    (a: Record<string, unknown>, b: Record<string, unknown>) =>
      new Date(String(b.created_at || 0)).getTime() -
      new Date(String(a.created_at || 0)).getTime(),
  );

  return jsonResponse({
    payments: safePayments,
    withdrawals: safeWithdrawals,
    all,
    nextCursor,
    hasMore,
    limit: pageLimit,
  });
}
