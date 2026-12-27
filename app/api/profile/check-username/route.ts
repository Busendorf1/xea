import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { RESERVED_USERNAMES } from "@/lib/utils/reservedUsernames";

function isMissingRpcError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42883" ||
    code === "PGRST202" ||
    msg.includes("could not find the function") ||
    msg.includes("does not exist")
  );
}

export async function GET(req: NextRequest) {
  try {
    const rl = await checkRateLimit(req, {
      limit: 30,
      windowSeconds: 60,
      identifierPrefix: "check_username",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const { searchParams } = new URL(req.url);
    const rawUsername = (searchParams.get("username") || "").trim();
    const cleanUsername = rawUsername.toLowerCase().replace(/^@+/, "");

    if (!cleanUsername || cleanUsername.length < 3 || cleanUsername.length > 30) {
      return NextResponse.json(
        { available: false, message: "Username must be between 3 and 30 characters long." },
        { status: 400 }
      );
    }

    if (!/^[a-z0-9_-]{3,30}$/.test(cleanUsername)) {
      return NextResponse.json(
        { available: false, message: "Username can only contain letters, numbers, underscores, and hyphens." },
        { status: 400 }
      );
    }

    if (RESERVED_USERNAMES.has(cleanUsername)) {
      return NextResponse.json({
        available: false,
        reserved: true,
        username: cleanUsername,
        message: "This username is reserved and cannot be used.",
      });
    }

    // Security (H-07): Derive caller identity ONLY from verified session (never unauthenticated query/header email oracle)
    const currentEmail = await getAuthenticatedEmail(req, { allowMobileHeader: false }).catch(() => null);

    const dbClient = supabaseReadOnly || supabaseAdmin;
    // Prefer case-insensitive expression-index RPC (uq_users_lower_trim_username) with zero SQL wildcards.
    if (typeof (dbClient as any).rpc === "function") {
      const rpcRes = await (dbClient as any).rpc("check_username_available", {
        p_username: cleanUsername,
        p_exclude_email: currentEmail || null,
      });
      if (!rpcRes?.error && typeof rpcRes?.data === "boolean") {
        const isAvailable = rpcRes.data;
        return NextResponse.json({
          available: isAvailable,
          username: cleanUsername,
          message: isAvailable
            ? `@${cleanUsername} is available!`
            : `@${cleanUsername} is already taken. Please choose another.`,
        });
      }
      if (rpcRes?.error && !isMissingRpcError(rpcRes.error)) {
        console.error("❌ Username check RPC error:", rpcRes.error);
        return NextResponse.json({ available: false, message: "Something went wrong, please try again." }, { status: 500 });
      }
    }

    // Fallback when RPC migration is pending: exact case variants via .in() (no wildcard matching)
    const titleUsername = cleanUsername.charAt(0).toUpperCase() + cleanUsername.slice(1);
    const upperUsername = cleanUsername.toUpperCase();
    const handlesToCheck = Array.from(
      new Set([
        cleanUsername,
        `@${cleanUsername}`,
        titleUsername,
        `@${titleUsername}`,
        upperUsername,
        `@${upperUsername}`,
      ])
    );
    let query = dbClient
      .from("users")
      .select("id, email")
      .in("username", handlesToCheck)
      .limit(2);

    if (currentEmail) {
      query = query.neq("email", currentEmail);
    }

    const { data, error } = await query;

    if (error) {
      console.error("❌ Username check database error:", error);
      return NextResponse.json({ available: false, message: "Something went wrong, please try again." }, { status: 500 });
    }

    const conflictingUsers = (data || []).filter(
      (u: any) => !currentEmail || u.email?.toLowerCase().trim() !== currentEmail
    );
    const isAvailable = conflictingUsers.length === 0;

    return NextResponse.json({
      available: isAvailable,
      username: cleanUsername,
      message: isAvailable
        ? `@${cleanUsername} is available!`
        : `@${cleanUsername} is already taken. Please choose another.`
    });
  } catch (err: any) {
    console.error("❌ Error in GET /api/profile/check-username:", err);
    return NextResponse.json({ available: false, message: "Something went wrong, please try again." }, { status: 500 });
  }
}
