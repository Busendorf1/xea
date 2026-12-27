import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import * as dbAdmin from "@/lib/utils/dbAdmin";
import redisConnection from "@/lib/redis";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { resolveUserIdByEmail } from "@/lib/auth/userIdResolver";
import {
  aggregateTransferBeneficiaries,
  extractUniqueRecipientEmails,
  extractUniqueRecipientHandles,
  type BeneficiaryUserProfile,
  type RawTransferPaymentRow,
} from "@/lib/payments/beneficiariesHelper";

export const dynamic = "force-dynamic";

const MAX_OUTBOUND_ROWS = 200;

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
      identifierPrefix: "payments_beneficiaries",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }
    const url = new URL(req.url);
    const forceRefresh = url.searchParams.get("refresh") === "true";

    const versionKey = `statement:ver:${emailLower}`;
    const ver = (await redisConnection.get(versionKey).catch(() => null)) || "0";
    const cacheKey = `beneficiaries:v2:${emailLower}:v${ver}`;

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

    // On explicit refresh (e.g. immediately after sending a transfer), query primary DB
    // when available so read-replica lag never caches a stale beneficiary list.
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
      .eq("type", "transfer_sent")
      .order("created_at", { ascending: false })
      .limit(MAX_OUTBOUND_ROWS);

    if (error) {
      console.error("❌ Error fetching transfer beneficiaries:", error);
      return NextResponse.json({ error: "Could not load beneficiaries." }, { status: 500 });
    }

    const transferRows = (rows || []) as RawTransferPaymentRow[];
    const uniqueEmails = extractUniqueRecipientEmails(transferRows, emailLower);
    const unresolvedHandles = extractUniqueRecipientHandles(transferRows, emailLower);

    const profilesByEmail = new Map<string, BeneficiaryUserProfile>();
    const ingestProfileRows = (list: any[] | null | undefined) => {
      if (!Array.isArray(list)) return;
      for (const u of list) {
        if (u?.email) {
          const norm = String(u.email).toLowerCase().trim();
          profilesByEmail.set(norm, {
            id: u.id,
            email: norm,
            username: u.username ?? null,
            firstName: u.firstName ?? null,
            lastName: u.lastName ?? null,
            profileImage: u.profileImage ?? null,
            gender: u.gender ?? null,
          });
        }
      }
    };

    const queryUsersColumnSafe = async (column: "email" | "username", values: string[]) => {
      if (values.length === 0) return;
      let userQueryRes: { data: any[] | null; error: any } = await db
        .from("users")
        .select('id, email, username, "firstName", "lastName", "profileImage", gender')
        .in(column, values);

      if (
        userQueryRes.error &&
        (userQueryRes.error.code === "42703" ||
          String(userQueryRes.error.message || "").includes("profileImage") ||
          String(userQueryRes.error.message || "").includes("gender"))
      ) {
        userQueryRes = await db
          .from("users")
          .select('id, email, username, "firstName", "lastName", "profileImage"')
          .in(column, values);
        if (
          userQueryRes.error &&
          (userQueryRes.error.code === "42703" ||
            String(userQueryRes.error.message || "").includes("profileImage"))
        ) {
          userQueryRes = await db
            .from("users")
            .select('id, email, username, "firstName", "lastName"')
            .in(column, values);
        }
      }

      if (!userQueryRes.error) {
        ingestProfileRows(userQueryRes.data);
      }
    };

    try {
      if (uniqueEmails.length > 0) {
        await queryUsersColumnSafe("email", uniqueEmails);
      }
      if (unresolvedHandles.length > 0) {
        const handleVariants = Array.from(
          new Set(unresolvedHandles.flatMap((h) => [h, `@${h}`]))
        ).slice(0, 100);
        await queryUsersColumnSafe("username", handleVariants);
      }
    } catch (profileErr) {
      console.warn("⚠️ Non-fatal beneficiary profile enrichment warning:", profileErr);
    }

    const payload = aggregateTransferBeneficiaries({
      rows: transferRows,
      profilesByEmail,
      senderEmail: emailLower,
    });

    redisConnection.set(cacheKey, JSON.stringify(payload), "EX", 60).catch(() => {});

    return NextResponse.json(payload, {
      headers: {
        "Cache-Control": "private, no-cache, must-revalidate",
        "X-Cache": "MISS",
      },
    });
  } catch (err) {
    console.error("❌ Unexpected error in GET /api/payments/beneficiaries:", err);
    return NextResponse.json({ error: "Could not load beneficiaries." }, { status: 500 });
  }
}
