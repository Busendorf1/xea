import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import * as dbAdmin from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import {
  aggregateWithdrawalBeneficiaries,
  type RawWithdrawalPaymentRow,
} from "@/lib/withdrawals/beneficiariesHelper";

export const dynamic = "force-dynamic";

const MAX_WITHDRAWAL_ROWS = 150;

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 60,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: "withdrawals_beneficiaries",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }
    const url = new URL(req.url);
    const forceRefresh = url.searchParams.get("refresh") === "true";

    const versionKey = `statement:ver:${emailLower}`;
    const ver = (await redisConnection.get(versionKey).catch(() => null)) || "0";
    const cacheKey = `withdrawal_beneficiaries:v1:${emailLower}:v${ver}`;

    if (!forceRefresh) {
      try {
        const cached = await redisConnection.get(cacheKey);
        if (cached) {
          return NextResponse.json(JSON.parse(cached), {
            headers: {
              "Cache-Control": "private, no-cache, must-revalidate",
              "X-Cache": "HIT",
            },
          });
        }
      } catch {
        // Proceed to DB read
      }
    }

    const primaryDb = (() => {
      try {
        return dbAdmin.supabaseAdmin || dbAdmin.default;
      } catch {
        return null;
      }
    })();
    const db = forceRefresh && primaryDb ? primaryDb : dbAdmin.supabaseReadOnly;

    const userId = await resolveUserIdByEmail(emailLower);
    const baseQuery = db
      .from("payments")
      .select("id, reference, amount, status, type, description, metadata, created_at");
    const { data: rows, error } = await (
      userId ? baseQuery.eq("user_id", userId) : baseQuery.eq("user_email", emailLower)
    )
      .eq("type", "withdrawal")
      .order("created_at", { ascending: false })
      .limit(MAX_WITHDRAWAL_ROWS);

    if (error) {
      console.error("❌ Error fetching withdrawal beneficiaries:", error);
      return NextResponse.json({ error: "Could not load saved bank accounts." }, { status: 500 });
    }

    const payload = aggregateWithdrawalBeneficiaries((rows || []) as RawWithdrawalPaymentRow[]);

    redisConnection.set(cacheKey, JSON.stringify(payload), "EX", 60).catch(() => {});

    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "private, no-cache, must-revalidate",
        "X-Cache": "MISS",
      },
    });
  } catch (err) {
    console.error("❌ Unexpected error in GET /api/withdrawals/beneficiaries:", err);
    return NextResponse.json({ error: "Could not load saved bank accounts." }, { status: 500 });
  }
}
