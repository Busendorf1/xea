import crypto from "crypto";
import { formatResolvedRecipientDisplay } from "@/lib/payments/recipientResolver";
import type { CachedRecipientInfo } from "@/lib/utils/cache";
import { isDefaultProviderAvatar } from "@/lib/utils/avatar";

export interface RawTransferPaymentRow {
  id?: string | number | null;
  reference?: string | null;
  amount?: number | string | null;
  status?: string | null;
  type?: string | null;
  description?: string | null;
  metadata?: Record<string, any> | null;
  created_at?: string | null;
}

export interface BeneficiaryUserProfile extends CachedRecipientInfo {
  profileImage?: string | null;
  gender?: string | null;
}

export interface BeneficiaryTransferItem {
  id: string;
  reference: string;
  amount: number;
  status: string;
  createdAt: string;
  description: string;
}

export interface TransferBeneficiary {
  id: string;
  displayName: string;
  handle: string | null;
  recipientInput: string;
  avatarUrl: string | null;
  gender?: string | null;
  transferCount: number;
  totalAmountSent: number;
  lastAmountSent: number;
  lastSentAt: string;
  history: BeneficiaryTransferItem[];
}

export function normalizeBeneficiaryAvatarUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (isDefaultProviderAvatar(trimmed)) return null;

  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return /^\/(cdn\/storage|api\/media)\/[a-zA-Z0-9._/%-]+$/.test(trimmed) ? trimmed : null;
  }

  if (trimmed.startsWith("//")) {
    trimmed = `https:${trimmed}`;
  } else if (
    /^http:\/\//i.test(trimmed) &&
    !trimmed.includes("localhost") &&
    !trimmed.includes("127.0.0.1")
  ) {
    trimmed = trimmed.replace(/^http:\/\//i, "https://");
  }

  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HANDLE_IN_DESC_RE = /sent\s+(?:money|funds|reward)\s+to\s+([^\s,()]+)/i;
const MAX_HISTORY_PER_BENEFICIARY = 30;
const MAX_BENEFICIARIES = 50;

function normalizeEmail(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim().toLowerCase();
  if (!trimmed || !EMAIL_RE.test(trimmed)) return null;
  return trimmed;
}

export function maskCounterpartyEmail(email: string): string {
  const clean = String(email || "").trim().toLowerCase();
  const atIdx = clean.indexOf("@");
  if (atIdx <= 0) return "****";
  const local = clean.slice(0, atIdx);
  const domain = clean.slice(atIdx + 1);
  const maskedLocal = local.length <= 1 ? "*" : `${local[0]}***`;
  return `${maskedLocal}@${domain}`;
}

function normalizeHandle(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim().replace(/^@+/, "");
  if (!trimmed || trimmed.includes("@") || EMAIL_RE.test(trimmed)) return null;
  if (!/^[a-zA-Z0-9_.-]{2,30}$/.test(trimmed)) return null;
  return `@${trimmed}`;
}

export function extractTransferRecipientHints(row: RawTransferPaymentRow): {
  email: string | null;
  handle: string | null;
} {
  const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  let email =
    normalizeEmail(meta.recipient_email) ||
    normalizeEmail(meta.recipientEmail) ||
    normalizeEmail(meta.counterparty_email) ||
    null;

  let handle =
    normalizeHandle(meta.recipient_username) ||
    normalizeHandle(meta.recipientUsername) ||
    normalizeHandle(meta.counterparty_username) ||
    null;

  const desc = typeof row.description === "string" ? row.description.trim() : "";
  if (desc) {
    const match = desc.match(HANDLE_IN_DESC_RE);
    if (match && match[1]) {
      const token = match[1].replace(/[.!?]+$/, "").trim();
      if (!email) {
        const parsedEmail = normalizeEmail(token);
        if (parsedEmail) email = parsedEmail;
      }
      if (!handle) {
        const parsedHandle = normalizeHandle(token);
        if (parsedHandle) handle = parsedHandle;
      }
    }
  }

  return { email, handle };
}

function isOutboundTransferRow(row: RawTransferPaymentRow): boolean {
  const typeNorm = String(row.type || "").toLowerCase().trim();
  const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  const transferType = String(meta.transfer_type || "").toLowerCase().trim();
  const isOutbound = typeNorm === "transfer_sent" || transferType === "outbound";
  if (!isOutbound) return false;

  const statusNorm = String(row.status || "success").toLowerCase().trim();
  if (statusNorm === "failed" || statusNorm === "cancelled" || statusNorm === "reversed") {
    return false;
  }
  return true;
}

export function extractUniqueRecipientEmails(
  rows: RawTransferPaymentRow[],
  senderEmail?: string | null
): string[] {
  const cleanSender = (senderEmail || "").toLowerCase().trim();
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isOutboundTransferRow(row)) continue;
    const { email } = extractTransferRecipientHints(row);
    if (email && email !== cleanSender) {
      seen.add(email);
      if (seen.size >= MAX_BENEFICIARIES * 2) break;
    }
  }
  return Array.from(seen);
}

export function extractUniqueRecipientHandles(
  rows: RawTransferPaymentRow[],
  senderEmail?: string | null
): string[] {
  const cleanSender = (senderEmail || "").toLowerCase().trim();
  const knownHandlesWithEmail = new Set<string>();
  for (const row of rows) {
    if (!isOutboundTransferRow(row)) continue;
    const { email, handle } = extractTransferRecipientHints(row);
    if (email && email !== cleanSender && handle) {
      knownHandlesWithEmail.add(handle.replace(/^@+/, "").toLowerCase());
    }
  }
  const seen = new Set<string>();
  for (const row of rows) {
    if (!isOutboundTransferRow(row)) continue;
    const { email, handle } = extractTransferRecipientHints(row);
    if (email || !handle) continue;
    const bare = handle.replace(/^@+/, "").toLowerCase();
    if (bare && !knownHandlesWithEmail.has(bare)) {
      seen.add(bare);
      if (seen.size >= MAX_BENEFICIARIES) break;
    }
  }
  return Array.from(seen);
}

export function aggregateTransferBeneficiaries(params: {
  rows: RawTransferPaymentRow[];
  profilesByEmail?: Map<string, BeneficiaryUserProfile> | Record<string, BeneficiaryUserProfile>;
  senderEmail?: string | null;
}): {
  beneficiaries: TransferBeneficiary[];
  totalBeneficiaries: number;
  totalTransfers: number;
} {
  const cleanSender = (params.senderEmail || "").toLowerCase().trim();
  const profileMap = new Map<string, BeneficiaryUserProfile>();
  const handleToEmail = new Map<string, string>();
  const historicalHandleToEmail = new Map<string, string>();

  const isSyntheticEmailHandle = (handleVal: string | null, emailVal: string | null): boolean => {
    if (!handleVal || !emailVal) return false;
    const localPart = emailVal.split("@")[0]?.toLowerCase().trim() || "";
    const strippedHandle = handleVal.replace(/^@+/, "").toLowerCase().trim();
    return Boolean(localPart && strippedHandle === localPart);
  };

  // Pre-pass: link historical (handle -> email) pairs from rows carrying both,
  // so legacy handle-only rows still merge even if the recipient later changed their @username.
  for (const row of params.rows || []) {
    if (!isOutboundTransferRow(row)) continue;
    const hints = extractTransferRecipientHints(row);
    if (hints.email && hints.email !== cleanSender && hints.handle) {
      const hKey = hints.handle.toLowerCase();
      if (!historicalHandleToEmail.has(hKey)) {
        historicalHandleToEmail.set(hKey, hints.email);
      }
    }
  }

  if (params.profilesByEmail instanceof Map) {
    params.profilesByEmail.forEach((profile, key) => {
      const normKey = key.toLowerCase().trim();
      profileMap.set(normKey, profile);
      const h = normalizeHandle(profile.username);
      if (h) handleToEmail.set(h.toLowerCase(), normKey);
    });
  } else if (params.profilesByEmail && typeof params.profilesByEmail === "object") {
    for (const [key, profile] of Object.entries(params.profilesByEmail)) {
      const normKey = key.toLowerCase().trim();
      profileMap.set(normKey, profile);
      const h = normalizeHandle(profile.username);
      if (h) handleToEmail.set(h.toLowerCase(), normKey);
    }
  }

  interface GroupAcc {
    key: string;
    email: string | null;
    recordedHandle: string | null;
    transferCount: number;
    totalAmountSent: number;
    lastAmountSent: number;
    lastSentAt: string;
    lastSentMs: number;
    history: BeneficiaryTransferItem[];
  }

  const groups = new Map<string, GroupAcc>();
  const seenRefs = new Set<string>();
  let totalTransfers = 0;

  for (const row of params.rows || []) {
    if (!isOutboundTransferRow(row)) continue;

    const amountNum = Number(row.amount || 0);
    if (!Number.isFinite(amountNum) || amountNum <= 0) continue;

    const reference = String(row.reference || row.id || "").trim();
    if (reference) {
      if (seenRefs.has(reference)) continue;
      seenRefs.add(reference);
    }

    const hints = extractTransferRecipientHints(row);
    let resolvedEmail = hints.email;
    const recordedHandle = hints.handle;

    if (!resolvedEmail && recordedHandle) {
      const hKey = recordedHandle.toLowerCase();
      resolvedEmail = handleToEmail.get(hKey) || historicalHandleToEmail.get(hKey) || null;
    }

    if (resolvedEmail && resolvedEmail === cleanSender) continue;

    const canonicalKey = resolvedEmail
      ? `email:${resolvedEmail}`
      : recordedHandle
        ? `handle:${recordedHandle.toLowerCase()}`
        : null;

    if (!canonicalKey) continue;

    const createdAt =
      typeof row.created_at === "string" && row.created_at.trim()
        ? row.created_at.trim()
        : new Date(0).toISOString();
    const createdMs = Date.parse(createdAt);
    const safeMs = Number.isFinite(createdMs) ? createdMs : 0;

    const rawDescription =
      typeof row.description === "string" && row.description.trim()
        ? row.description.trim()
        : `Sent money to ${recordedHandle || "Paayh User"}`;
    const safeDescription = rawDescription.replace(
      /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
      (em) => maskCounterpartyEmail(em)
    );

    const item: BeneficiaryTransferItem = {
      id: String(row.id ?? reference ?? `${canonicalKey}_${safeMs}_${totalTransfers}`),
      reference: reference || `trf_${safeMs}`,
      amount: Math.round(amountNum * 100) / 100,
      status: String(row.status || "success").toLowerCase().trim() || "success",
      createdAt,
      description: safeDescription,
    };

    totalTransfers += 1;

    let acc = groups.get(canonicalKey);
    if (!acc) {
      acc = {
        key: canonicalKey,
        email: resolvedEmail,
        recordedHandle,
        transferCount: 0,
        totalAmountSent: 0,
        lastAmountSent: item.amount,
        lastSentAt: createdAt,
        lastSentMs: safeMs,
        history: [],
      };
      groups.set(canonicalKey, acc);
    }

    if (!acc.email && resolvedEmail) acc.email = resolvedEmail;
    if (!acc.recordedHandle && recordedHandle) acc.recordedHandle = recordedHandle;

    acc.transferCount += 1;
    acc.totalAmountSent = Math.round((acc.totalAmountSent + item.amount) * 100) / 100;

    if (safeMs > acc.lastSentMs) {
      acc.lastSentMs = safeMs;
      acc.lastSentAt = createdAt;
      acc.lastAmountSent = item.amount;
    }

    acc.history.push(item);
  }

  const beneficiaries: TransferBeneficiary[] = [];

  groups.forEach((acc) => {
    acc.history.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
    const latest = acc.history[0];
    const profile = acc.email ? profileMap.get(acc.email) : undefined;

    let displayName = "Paayh User";
    let handle: string | null = acc.recordedHandle;
    let recipientInput =
      acc.recordedHandle || (acc.email ? maskCounterpartyEmail(acc.email) : "");
    let avatarUrl: string | null = null;
    let gender: string | null = null;

    if (profile) {
      const formatted = formatResolvedRecipientDisplay(profile, Boolean(acc.email && !profile.username));
      displayName = formatted.displayName;
      // Never fall back to recordedHandle when live profile exists: if profile.username is null,
      // recordedHandle is a synthetic email-prefix handle from execute_p2p_transfer_atomic.
      handle = formatted.handle;
      recipientInput =
        formatted.handle || (acc.email ? maskCounterpartyEmail(acc.email) : "");
      avatarUrl = normalizeBeneficiaryAvatarUrl(profile.profileImage);
      gender = typeof profile.gender === "string" && profile.gender.trim() ? profile.gender.trim() : null;
    } else if (acc.email) {
      // Without a live profile row, if recordedHandle matches the email local-part it may be
      // a synthetic handle from execute_p2p_transfer_atomic; never expose raw counterparty email.
      const isSynthetic = isSyntheticEmailHandle(acc.recordedHandle, acc.email);
      displayName = (!isSynthetic && acc.recordedHandle) || "Verified Paayh User";
      handle = isSynthetic ? null : acc.recordedHandle;
      recipientInput =
        (!isSynthetic && acc.recordedHandle) || maskCounterpartyEmail(acc.email);
    } else if (acc.recordedHandle) {
      displayName = acc.recordedHandle;
      handle = acc.recordedHandle;
      recipientInput = acc.recordedHandle;
    }

    if (!recipientInput) return;

    const publicId = acc.email
      ? `email:${crypto.createHash("sha256").update(acc.email.toLowerCase().trim()).digest("hex").slice(0, 16)}`
      : acc.key;

    beneficiaries.push({
      id: publicId,
      displayName,
      handle,
      recipientInput,
      avatarUrl,
      gender,
      transferCount: acc.transferCount,
      totalAmountSent: acc.totalAmountSent,
      lastAmountSent: latest ? latest.amount : acc.lastAmountSent,
      lastSentAt: latest ? latest.createdAt : acc.lastSentAt,
      history: acc.history.slice(0, MAX_HISTORY_PER_BENEFICIARY),
    });
  });

  beneficiaries.sort((a, b) => (Date.parse(b.lastSentAt) || 0) - (Date.parse(a.lastSentAt) || 0));

  const capped = beneficiaries.slice(0, MAX_BENEFICIARIES);
  const cappedTransfers = capped.reduce((sum, b) => sum + b.transferCount, 0);
  return {
    beneficiaries: capped,
    totalBeneficiaries: capped.length,
    totalTransfers: cappedTransfers,
  };
}
