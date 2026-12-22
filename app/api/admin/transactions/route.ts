// app/api/admin/transactions/route.ts
import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import { requireAdminAccess } from "@/lib/security/adminRbac";

export const dynamic = "force-dynamic";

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
  const meta = { ...(tx?.metadata || {}) };
  const rawAcct = String(meta.accountNumber ?? meta.account_number ?? "").trim();
  const explicitLast4 = String(meta.account_last4 ?? "").trim();
  const isEnc = /^enc:v[12]:/i.test(rawAcct);
  const last4 =
    explicitLast4.length >= 4
      ? explicitLast4.slice(-4)
      : !isEnc && rawAcct.length >= 4
      ? rawAcct.slice(-4)
      : "";
  if (last4) {
    meta.accountNumber = `••••${last4}`;
    meta.account_last4 = last4;
  } else if ("accountNumber" in meta || "account_number" in meta) {
    meta.accountNumber = rawAcct ? "••••••••" : "";
  }
  delete meta.account_number_enc;
  delete meta.account_number;
  return { ...tx, metadata: meta };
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
    const gate = await requireAdminAccess(req, "admin:read");
    if (gate.response) return gate.response;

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
    let query = dbRead
      .from("payments")
      .select(
        "id, user_email, reference, amount, type, status, description, metadata, created_at",
        { count: cursor || !hasNarrowFilter ? "planned" : "estimated" }
      );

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

    // 5. Date / Year Ranges
    if (year && /^\d{4}$/.test(year)) {
      const startOfYear = `${year}-01-01T00:00:00.000Z`;
      const endOfYear = `${year}-12-31T23:59:59.999Z`;
      query = query.gte("created_at", startOfYear).lte("created_at", endOfYear);
    } else {
      if (startDate && !Number.isNaN(Date.parse(startDate))) {
        query = query.gte("created_at", new Date(startDate).toISOString());
      }
      if (endDate && !Number.isNaN(Date.parse(endDate))) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query = query.lte("created_at", end.toISOString());
      }
    }

    // Handle CSV Export Stream (keyset-bounded up to 5,000 filtered rows, CSV-injection safe)
    if (exportCsv) {
      const { data: exportData, error: expErr } = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(5000);

      if (expErr || !exportData) {
        return NextResponse.json({ error: "Failed to export transactions" }, { status: 500 });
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
      const [rawCursorCreatedAt, cursorId] = cursor.split("|");
      const parsedCursorMs = rawCursorCreatedAt ? Date.parse(rawCursorCreatedAt) : NaN;
      if (!Number.isNaN(parsedCursorMs)) {
        const safeCursorIso = new Date(parsedCursorMs).toISOString();
        if (cursorId) {
          query = query.or(
            `created_at.lt.${safeCursorIso},and(created_at.eq.${safeCursorIso},id.lt.${sanitizeFilterInput(cursorId)})`
          );
        } else {
          query = query.lt("created_at", safeCursorIso);
        }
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
        nextCursor = `${last.created_at}|${last.id}`;
      }
    } else {
      const from = (page - 1) * limit;
      const to = from + limit - 1;
      const res = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to);
      transactions = res.data;
      totalCount = res.count ?? 0;
      fetchErr = res.error;
      hasMore = from + (transactions?.length || 0) < (totalCount || 0);
      if (hasMore && transactions && transactions.length > 0) {
        const last = transactions[transactions.length - 1];
        nextCursor = `${last.created_at}|${last.id}`;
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
          cachedMetrics = {
            totalInflows: Number(rpcData.totalInflows || 0),
            totalOutflows: Number(rpcData.totalOutflows || 0),
            netPlatformFlow: Number(rpcData.netPlatformFlow || 0),
            totalSuccessfulCount: Number(rpcData.totalSuccessfulCount || 0),
          };
          await redisConnection.set(metricsCacheKey, JSON.stringify(cachedMetrics), "EX", 60).catch(() => {});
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
