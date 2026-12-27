import supabaseAdmin from "@/lib/utils/dbAdmin";

export type UnpaidDraftCheckResult = {
  hasDrafts: boolean;
  checkFailed: boolean;
};

/**
 * Canonical unpaid-draft exemption predicate shared across Web `/api/update`
 * and `/api/user/recalibrate-location` (mirrored in Edge `profileUpdate.ts`).
 */
export function isUnpaidActiveDraftRow(row: Record<string, any> | null | undefined): boolean {
  if (!row || typeof row !== "object") return false;
  const paymentStatus = String(row.payment_status ?? "").toLowerCase().trim();
  if (paymentStatus === "paid" || paymentStatus === "active_edit") return false;
  const status = String(row.status ?? "").toLowerCase().trim();
  if (status === "rejected" || status === "cancelled" || status === "completed") return false;
  const adminStmt = String(row.admin_statement ?? "").toUpperCase().trim();
  if (adminStmt.startsWith("REJECTED:")) return false;
  return true;
}

const UNPAID_DRAFT_SLICE_LIMIT = 200;

function isMissingColumnError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    /column .* does not exist|could not find .* column/i.test(msg)
  );
}

async function queryUnpaidDraftTable(
  table: "adds" | "news",
  emailLower: string,
  filterCompletedNull: boolean
): Promise<{ rows: Array<Record<string, any>>; truncated: boolean; error: any }> {
  const buildBase = (cols: string, useCompletedNull: boolean) => {
    let q: any = supabaseAdmin.from(table).select(cols).eq("user_email", emailLower);
    if (useCompletedNull && typeof q?.is === "function") {
      q = q.is("completed_at", null);
    }
    if (typeof q?.or === "function") {
      // NULL-safe PostgREST filter so advertisers with >10/20 paid ads cannot push unpaid drafts out of the slice
      q = q
        .or("payment_status.is.null,payment_status.not.in.(paid,active_edit)")
        .or("status.is.null,status.not.in.(rejected,cancelled,completed)");
    }
    return q.limit(UNPAID_DRAFT_SLICE_LIMIT);
  };

  let includeAdminStmt = true;
  let useCompletedNull = filterCompletedNull;
  let res = await buildBase("id, status, payment_status, admin_statement", useCompletedNull);

  for (let attempt = 0; attempt < 2 && res?.error && isMissingColumnError(res.error); attempt++) {
    const errMsg = String(res.error.message || "").toLowerCase();
    let changed = false;
    if (includeAdminStmt && (errMsg.includes("admin_statement") || (!errMsg.includes("completed_at") && !errMsg.includes("payment_status")))) {
      includeAdminStmt = false;
      changed = true;
    }
    if (useCompletedNull && errMsg.includes("completed_at")) {
      useCompletedNull = false;
      changed = true;
    }
    if (!changed) break;
    const cols = includeAdminStmt
      ? "id, status, payment_status, admin_statement"
      : "id, status, payment_status";
    res = await buildBase(cols, useCompletedNull);
  }

  const rows = Array.isArray(res?.data) ? res.data : [];
  return {
    rows,
    truncated: rows.length >= UNPAID_DRAFT_SLICE_LIMIT,
    error: res?.error ?? null,
  };
}

/**
 * Checks whether an advertiser has any unpaid active campaign (`adds`) or highlight (`news`)
 * drafts before allowing an NGN <-> USD billing-region currency-tier switch.
 */
export async function hasUnpaidDraftsForCurrencySwitch(
  emailLower: string
): Promise<UnpaidDraftCheckResult> {
  try {
    const [addsRes, newsRes] = await Promise.all([
      queryUnpaidDraftTable("adds", emailLower, true),
      queryUnpaidDraftTable("news", emailLower, false),
    ]);
    if (addsRes.error || newsRes.error) {
      return { hasDrafts: true, checkFailed: true };
    }
    const foundDraft =
      addsRes.rows.some(isUnpaidActiveDraftRow) ||
      newsRes.rows.some(isUnpaidActiveDraftRow);
    // Fail closed if the filtered slice hit the cap and every visible row was REJECTED:
    // so >200 REJECTED: rows can never hide an unpaid active draft behind them.
    if (!foundDraft && (addsRes.truncated || newsRes.truncated)) {
      return { hasDrafts: true, checkFailed: false };
    }
    return {
      hasDrafts: foundDraft,
      checkFailed: false,
    };
  } catch {
    return { hasDrafts: true, checkFailed: true };
  }
}
