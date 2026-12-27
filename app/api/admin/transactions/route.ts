// app/api/admin/transactions/route.ts
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import { requireAdminAccess } from "@/lib/security/adminRbac";
import { recordAdminAuditTrail } from "@/lib/security/adminGuard";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { maskAdminStatementRow } from "@/lib/payment/historyHelpers";

export const dynamic = "force-dynamic";

const ISO_CURSOR_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

function normalizeCursorTimestamp(raw: string): string | null {
  const m = raw.trim().match(ISO_CURSOR_RE);
  if (!m) return null;
  const dateTimePart = m[1];
  const fracPart = m[2] || "";
  const tzPart = m[3];

  // Reject impossible calendar dates (e.g. 2026-02-31) that V8 Date.parse silently rolls over
  const [yStr, moStr, dStr, hStr, miStr, sStr] = dateTimePart.split(/[-T:]/);
  const y = Number(yStr);
  const mo = Number(moStr);
  const d = Number(dStr);
  const h = Number(hStr);
  const mi = Number(miStr);
  const s = Number(sStr);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== mo - 1 ||
    probe.getUTCDate() !== d ||
    probe.getUTCHours() !== h ||
    probe.getUTCMinutes() !== mi ||
    probe.getUTCSeconds() !== s
  ) {
    return null;
  }

  if (tzPart !== "Z") {
    const tzH = Number(tzPart.slice(1, 3));
    const tzM = Number(tzPart.slice(4, 6));
    if (tzH > 23 || tzM > 59) return null;
  }

  const parsedMs = Date.parse(`${dateTimePart}${tzPart}`);
  if (Number.isNaN(parsedMs)) return null;

  return tzPart === "Z"
    ? `${dateTimePart}${fracPart}Z`
    : `${new Date(parsedMs).toISOString().slice(0, 19)}${fracPart}Z`;
}

function sanitizeFilterInput(raw: string): string {
  return raw.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
}

function escapeCsvCell(val: unknown): string {
  let str = val === null || val === undefined ? "" : String(val);
  // Neutralize CSV formula injection (Excel, LibreOffice Calc, Google Sheets)
  if (/^[=+\-@\t\r]/.test(str) || /^[\s\u0000-\u001f]*[=+\-@]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

function parseOptionalMoney(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = typeof raw === "number" ? raw : parseFloat(String(raw));
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : null;
}

function maskTransactionRowForAdmin(tx: any) {
  return maskAdminStatementRow(tx);
}

function extractFeeColumns(tx: any): {
  gross: number;
  koraFee: number;
  paayhFee: number;
  totalCharges: number;
  net: number;
} {
  const meta = tx?.metadata || {};
  const gross = parseOptionalMoney(tx?.amount ?? meta.amount) ?? 0;
  const isWithdrawal = String(tx?.type || "").toLowerCase().trim() === "withdrawal";
  const koraFee =
    parseOptionalMoney(meta.kora_fee ?? meta.gateway_fee ?? meta.kora_data?.fee ?? meta.transfer_fee) ??
    null;
  const paayhFee = parseOptionalMoney(meta.paayh_fee) ?? 0;
  const rawFee = parseOptionalMoney(meta.fee);
  const resolvedKora =
    koraFee !== null
      ? koraFee
      : isWithdrawal && rawFee !== null
      ? Math.max(0, Math.round((rawFee - paayhFee) * 100) / 100)
      : 0;
  const totalCharges =
    koraFee !== null || paayhFee > 0
      ? Math.round((resolvedKora + paayhFee) * 100) / 100
      : rawFee ?? 0;
  const explicitNet = parseOptionalMoney(meta.net_amount);
  const net =
    explicitNet !== null
      ? explicitNet
      : isWithdrawal
      ? Math.max(0, Math.round((gross - totalCharges) * 100) / 100)
      : gross;
  return { gross, koraFee: resolvedKora, paayhFee, totalCharges, net };
}

export async function GET(req: NextRequest) {
  try {
    const gate = await requireAdminAccess(req, "reconciliation:manage");
    if (gate.response) return gate.response;
    const adminEmail = gate.admin.email.toLowerCase().trim();

    const { searchParams } = new URL(req.url);
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(searchParams.get("limit") || "25", 10) || 25), 100);
    const cursor = searchParams.get("cursor")?.trim() || "";
    const type = (searchParams.get("type") || "all").toLowerCase().trim();
    const status = (searchParams.get("status") || "all").toLowerCase().trim();
    const rawSearch = searchParams.get("search")?.trim() || "";
    const rawEmail = searchParams.get("email")?.trim() || "";
    const reference = searchParams.get("reference")?.trim() || "";
    const year = searchParams.get("year")?.trim() || "";
    const startDate = searchParams.get("startDate")?.trim() || "";
    const endDate = searchParams.get("endDate")?.trim() || "";
    const exportCsv = searchParams.get("exportCsv") === "true";
    const fresh = searchParams.get("fresh") === "true" || searchParams.get("refresh") === "true";

    const cleanSearch = sanitizeFilterInput(rawSearch);
    const normalizedEmail = rawEmail.toLowerCase().trim();

    const hasNarrowFilter = Boolean(
      normalizedEmail || reference || year || startDate || endDate || cleanSearch
    );

    const dbRead = fresh ? supabaseAdmin : (supabaseReadOnly || supabaseAdmin);
    const selectCols =
      "id, user_email, reference, amount, type, status, description, metadata, created_at";
    let query = exportCsv
      ? dbRead.from("payments").select(selectCols)
      : dbRead.from("payments").select(selectCols, {
          count: cursor || !hasNarrowFilter ? "planned" : "estimated",
        });

    // 1. Status Filter
    if (status !== "all") {
      query = query.eq("status", status);
    }

    // 2. Type Filter
    if (type !== "all") {
      if (type === "transfers") {
        query = query.in("type", ["transfer_sent", "transfer_received"]);
      } else if (type === "earning" || type === "earnings") {
        query = query.in("type", ["earning", "earn", "ad_earning", "poll_earning"]);
      } else if (type === "campaigns") {
        query = query.in("type", ["ad", "highlight", "ad_payment", "highlight_payment"]);
      } else {
        query = query.eq("type", type);
      }
    }

    // 3. Exact Email / Reference
    if (normalizedEmail) {
      const emailVariants = Array.from(new Set([rawEmail.trim(), normalizedEmail]));
      query = emailVariants.length === 1
        ? query.eq("user_email", emailVariants[0])
        : query.in("user_email", emailVariants);
    }

    if (reference) {
      query = query.eq("reference", reference);
    }

    // 4. General Search (B-tree exact fast path for UUIDs, emails, statuses, and references)
    if (cleanSearch && !reference && !normalizedEmail) {
      const lowerSearch = cleanSearch.toLowerCase();
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanSearch);
      if (isUuid) {
        query = query.eq("id", cleanSearch);
      } else if (lowerSearch.includes("@") && !lowerSearch.includes(" ")) {
        query = query.eq("user_email", lowerSearch);
      } else if (/^(success|completed|paid|pending|processing|queued|failed|reversed|cancelled)$/i.test(lowerSearch)) {
        query = query.eq("status", lowerSearch);
      } else {
        query = query.eq("reference", cleanSearch);
      }
    }

    // 5. Date / Year Ranges (exclusive upper bound so sub-millisecond timestamps never clip or spill)
    if (year && /^\d{4}$/.test(year)) {
      const startOfYear = `${year}-01-01T00:00:00.000Z`;
      const nextYearStart = `${Number(year) + 1}-01-01T00:00:00.000Z`;
      query = query.gte("created_at", startOfYear).lt("created_at", nextYearStart);
    } else {
      if (startDate && !Number.isNaN(Date.parse(startDate))) {
        query = query.gte("created_at", new Date(startDate).toISOString());
      }
      if (endDate && !Number.isNaN(Date.parse(endDate))) {
        const end = new Date(endDate);
        const nextDayStart = new Date(
          Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() + 1, 0, 0, 0, 0)
        );
        query = query.lt("created_at", nextDayStart.toISOString());
      }
    }

    // Handle CSV Export Stream (keyset-bounded up to 5,000 filtered rows, CSV-injection safe, rate-limited & audited)
    if (exportCsv) {
      const rl = await checkRateLimit(req, {
        limit: 5,
        windowSeconds: 60,
        identifierPrefix: "admin_master_csv",
        identifier: adminEmail,
      });
      if (!rl.allowed) {
        return rl.response || NextResponse.json({ error: "Rate limit exceeded for CSV exports." }, { status: 429 });
      }

      const { data: rawExportData, error: expErr } = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(5001);

      if (expErr || !rawExportData) {
        return NextResponse.json({ error: "Failed to export transactions" }, { status: 500 });
      }
      const exportTruncated = rawExportData.length > 5000;
      const exportData = exportTruncated ? rawExportData.slice(0, 5000) : rawExportData;

      const auditRes = await recordAdminAuditTrail({
        adminEmail,
        action: "export_master_statement_csv",
        targetId: "payments",
        targetType: "master_statement",
        reason: "Exported master statement CSV",
        newState: {
          rowCount: exportData.length,
          filters: {
            type,
            status,
            hasEmailFilter: Boolean(normalizedEmail),
            hasReferenceFilter: Boolean(reference),
            hasSearchFilter: Boolean(cleanSearch),
            year: year || null,
            hasDateRange: Boolean(startDate || endDate),
          },
        },
        req,
      });
      const auditOk = auditRes?.ok !== false;
      if (!auditOk) {
        console.error("❌ Failed to record audit log for master statement CSV export (failing closed):", auditRes?.error);
        return NextResponse.json(
          { error: "Unable to record audit log for CSV export. Export aborted." },
          { status: 503, headers: { "Cache-Control": "no-store, no-cache, must-revalidate" } }
        );
      }

      const headers = [
        "ID",
        "Date",
        "Reference",
        "User Email",
        "Type",
        "Gross Amount (NGN)",
        "Kora Fee (NGN)",
        "Paayh Fee (NGN)",
        "Total Charges (NGN)",
        "Net Amount (NGN)",
        "Status",
        "Description",
        "Destination/Gateway",
      ];
      const rows = exportData.map((rawTx: any) => {
        const tx = maskTransactionRowForAdmin(rawTx);
        const meta = tx.metadata || {};
        const fees = extractFeeColumns(tx);
        const bankLabel = meta.bankName || meta.bank_name || "";
        const acctLabel = meta.accountNumber || (meta.account_last4 ? `••••${meta.account_last4}` : "");
        const holderLabel = meta.accountName || meta.account_name || "";
        const dest = bankLabel
          ? `${bankLabel}${acctLabel ? ` · ${acctLabel}` : ""}${holderLabel ? ` (${holderLabel})` : ""}`
          : meta.gateway || meta.provider || "";
        return [
          escapeCsvCell(tx.id),
          escapeCsvCell(tx.created_at ? new Date(tx.created_at).toISOString() : ""),
          escapeCsvCell(tx.reference || ""),
          escapeCsvCell(tx.user_email || ""),
          escapeCsvCell(tx.type || ""),
          escapeCsvCell(fees.gross.toFixed(2)),
          escapeCsvCell(fees.koraFee.toFixed(2)),
          escapeCsvCell(fees.paayhFee.toFixed(2)),
          escapeCsvCell(fees.totalCharges.toFixed(2)),
          escapeCsvCell(fees.net.toFixed(2)),
          escapeCsvCell(tx.status || ""),
          escapeCsvCell(tx.description || ""),
          escapeCsvCell(dest),
        ].join(",");
      });

      const csvContent = [headers.join(","), ...rows].join("\n");
      return new NextResponse(csvContent, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="Paayh_Master_Statement_${new Date().toISOString().slice(0, 10)}.csv"`,
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
          Pragma: "no-cache",
          "X-Content-Type-Options": "nosniff",
          "X-Audit-Log-Status": auditOk ? "ok" : "failed",
          "X-Export-Truncated": exportTruncated ? "true" : "false",
        },
      });
    }

    // Execute Indexed Keyset Cursor or Offset Paginated Query
    let transactions: any[] | null = null;
    let totalCount: number | null = 0;
    let fetchErr: any = null;
    let nextCursor: string | null = null;
    let hasMore = false;

    if (cursor) {
      const parts = cursor.split("|");
      const rawCursorCreatedAt = parts[0]?.trim() || "";
      const cursorId = parts[1]?.trim() || "";
      const safeCursorIso = normalizeCursorTimestamp(rawCursorCreatedAt);
      const isValidCursorId =
        parts.length === 1 ||
        (Boolean(cursorId) &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursorId));

      if (parts.length > 2 || !safeCursorIso || !isValidCursorId) {
        return NextResponse.json(
          { error: "Invalid cursor parameter." },
          { status: 400, headers: { "Cache-Control": "no-store, no-cache, must-revalidate" } }
        );
      }

      if (cursorId) {
        query = query.or(
          `created_at.lt.${safeCursorIso},and(created_at.eq.${safeCursorIso},id.lt.${cursorId})`
        );
      } else {
        query = query.lt("created_at", safeCursorIso);
      }
      const res = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(limit + 1);
      fetchErr = res.error;
      totalCount = res.count ?? 0;
      const rows = res.data || [];
      hasMore = rows.length > limit;
      transactions = hasMore ? rows.slice(0, limit) : rows;
      if (hasMore && transactions.length > 0) {
        const last = transactions[transactions.length - 1];
        const normTs = normalizeCursorTimestamp(String(last.created_at || "")) || String(last.created_at || "");
        nextCursor = `${normTs}|${last.id}`;
      }
    } else {
      const from = (page - 1) * limit;
      const res = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, from + limit);
      totalCount = res.count ?? 0;
      fetchErr = res.error;
      const rows = res.data || [];
      hasMore = rows.length > limit;
      transactions = hasMore ? rows.slice(0, limit) : rows;
      if (hasMore && transactions.length > 0) {
        const last = transactions[transactions.length - 1];
        const normTs = normalizeCursorTimestamp(String(last.created_at || "")) || String(last.created_at || "");
        nextCursor = `${normTs}|${last.id}`;
      }
    }

    if (fetchErr) {
      console.error("❌ Error fetching master platform transactions:", fetchErr);
      return NextResponse.json({ error: "Failed to fetch transactions" }, { status: 500 });
    }

    // Summary Financial Metrics via SQL RPC (Cached in Redis for 60s unless fresh=true; zero large JS row scans)
    const metricsCacheKey = "admin:master_statement:metrics";
    let cachedMetrics = null;
    if (!fresh) {
      try {
        const raw = await redisConnection.get(metricsCacheKey);
        if (raw) cachedMetrics = JSON.parse(raw);
      } catch {}
    }

    if (!cachedMetrics) {
      try {
        const { data: rpcData, error: rpcErr } = await dbRead.rpc("get_master_statement_metrics");

        if (!rpcErr && rpcData) {
          const isDegraded = Boolean(rpcData.metricsDegraded);
          cachedMetrics = {
            totalInflows: Number(rpcData.totalInflows || 0),
            totalOutflows: Number(rpcData.totalOutflows || 0),
            netPlatformFlow: Number(rpcData.netPlatformFlow || 0),
            totalSuccessfulCount: Number(rpcData.totalSuccessfulCount || 0),
            ...(rpcData.source ? { source: String(rpcData.source) } : {}),
            ...(isDegraded ? { metricsDegraded: true } : {}),
          };
          if (!isDegraded) {
            await redisConnection.set(metricsCacheKey, JSON.stringify(cachedMetrics), "EX", 60).catch(() => {});
          }
        } else {
          console.warn("⚠️ get_master_statement_metrics RPC unavailable:", rpcErr?.message);
          // Count-only indexed head query (never pulls 10k rows into JS)
          const { count: successCount } = await dbRead
            .from("payments")
            .select("id", { count: "estimated", head: true })
            .eq("status", "success");

          cachedMetrics = {
            totalInflows: 0,
            totalOutflows: 0,
            netPlatformFlow: 0,
            totalSuccessfulCount: successCount || 0,
            metricsDegraded: true,
          };
        }
      } catch {
        cachedMetrics = {
          totalInflows: 0,
          totalOutflows: 0,
          netPlatformFlow: 0,
          totalSuccessfulCount: 0,
          metricsDegraded: true,
        };
      }
    }

    return NextResponse.json(
      {
        success: true,
        transactions: (transactions || []).map(maskTransactionRowForAdmin),
        pagination: {
          page,
          limit,
          totalCount: totalCount || 0,
          totalPages: Math.max(1, Math.ceil((totalCount || 0) / limit)),
          nextCursor,
          hasMore,
        },
        metrics: cachedMetrics,
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      }
    );
  } catch (err) {
    console.error("❌ Error in GET /api/admin/transactions:", err);
    return NextResponse.json({ error: "Failed to load master statement" }, { status: 500 });
  }
}
