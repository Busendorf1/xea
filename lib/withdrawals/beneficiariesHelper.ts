import { decryptSensitiveField, isEncryptedFieldValue } from "@/lib/security/piiCrypto";

const ENCRYPTED_VALUE_RE = /enc:v[12]:/i;
const MAX_BENEFICIARIES = 20;
const MAX_HISTORY_PER_BENEFICIARY = 10;

export interface RawWithdrawalPaymentRow {
  id?: string | number | null;
  reference?: string | null;
  amount?: number | string | null;
  status?: string | null;
  type?: string | null;
  description?: string | null;
  metadata?: Record<string, any> | null;
  created_at?: string | null;
}

export interface WithdrawalBeneficiaryHistoryItem {
  id: string;
  reference: string;
  amount: number;
  status: string;
  createdAt: string;
}

export interface WithdrawalBeneficiary {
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
  history: WithdrawalBeneficiaryHistoryItem[];
}

function normalizeAccountNumber(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let candidate = trimmed;
  if (isEncryptedFieldValue(trimmed) || ENCRYPTED_VALUE_RE.test(trimmed)) {
    const decrypted = decryptSensitiveField(trimmed);
    if (!decrypted || ENCRYPTED_VALUE_RE.test(decrypted)) return null;
    candidate = decrypted.trim();
  }

  const digits = candidate.replace(/\D/g, "");
  if (digits.length === 11 && /^0[789][01]\d{8}$/.test(digits)) {
    return digits.slice(1);
  }
  if (digits.length === 13 && /^234[789][01]\d{8}$/.test(digits)) {
    return digits.slice(3);
  }
  return digits.length === 10 ? digits : null;
}

function normalizeAccountName(raw: unknown): string {
  if (typeof raw !== "string") return "Saved Bank Account";
  let candidate = raw.trim();
  if (!candidate) return "Saved Bank Account";
  if (isEncryptedFieldValue(candidate) || ENCRYPTED_VALUE_RE.test(candidate)) {
    const decrypted = decryptSensitiveField(candidate);
    if (!decrypted || ENCRYPTED_VALUE_RE.test(decrypted)) return "Saved Bank Account";
    candidate = decrypted.trim();
  }
  if (!candidate || ENCRYPTED_VALUE_RE.test(candidate)) return "Saved Bank Account";
  return candidate;
}

function isEligibleWithdrawalRow(row: RawWithdrawalPaymentRow): boolean {
  const typeNorm = String(row.type || "").toLowerCase().trim();
  if (typeNorm !== "withdrawal") return false;
  const statusNorm = String(row.status || "").toLowerCase().trim();
  if (statusNorm === "failed" || statusNorm === "cancelled" || statusNorm === "reversed") {
    return false;
  }
  const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  if (meta.admin_deleted === true) return false;
  return true;
}

export function aggregateWithdrawalBeneficiaries(
  rows: RawWithdrawalPaymentRow[]
): {
  beneficiaries: WithdrawalBeneficiary[];
  totalBeneficiaries: number;
  totalWithdrawals: number;
} {
  const groups = new Map<string, WithdrawalBeneficiary>();
  let totalWithdrawals = 0;

  for (const row of rows || []) {
    if (!isEligibleWithdrawalRow(row)) continue;
    const meta = row.metadata && typeof row.metadata === "object" ? row.metadata : {};

    const bankCode = String(meta.bankCode || meta.bank_code || "").trim();
    const bankName = String(meta.bankName || meta.bank_name || "Bank Account").trim();
    const accountNumber = normalizeAccountNumber(
      meta.accountNumber || meta.account_number_enc || meta.account_number
    );
    if (!bankCode || !accountNumber) continue;

    const accountLast4 = String(meta.account_last4 || accountNumber.slice(-4)).slice(-4);
    const accountName = normalizeAccountName(meta.accountName || meta.account_name);
    const amount = Number(row.amount || 0);
    const safeAmount = Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) / 100 : 0;
    const createdAt = row.created_at ? String(row.created_at) : new Date(0).toISOString();
    const status = String(row.status || "success").toLowerCase().trim();
    const reference = String(row.reference || "").trim();
    const itemId = String(row.id || reference || `${bankCode}:${accountLast4}:${createdAt}`);

    const groupKey = `${bankCode}:${accountNumber}`;
    totalWithdrawals += 1;

    const historyItem: WithdrawalBeneficiaryHistoryItem = {
      id: itemId,
      reference,
      amount: safeAmount,
      status,
      createdAt,
    };

    const existing = groups.get(groupKey);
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
      const prevMs = Date.parse(existing.lastWithdrawnAt) || 0;
      const curMs = Date.parse(createdAt) || 0;
      if (curMs > prevMs) {
        existing.lastWithdrawnAt = createdAt;
        existing.lastAmountWithdrawn = safeAmount;
      }
      if (existing.history.length < MAX_HISTORY_PER_BENEFICIARY) {
        existing.history.push(historyItem);
      }
    }
  }

  const beneficiaries = Array.from(groups.values())
    .sort((a, b) => (Date.parse(b.lastWithdrawnAt) || 0) - (Date.parse(a.lastWithdrawnAt) || 0))
    .slice(0, MAX_BENEFICIARIES);

  return {
    beneficiaries,
    totalBeneficiaries: beneficiaries.length,
    totalWithdrawals,
  };
}
