import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";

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
    const cleanUsername = rawUsername.toLowerCase().replace(/^@/, "");

    if (!cleanUsername || cleanUsername.length < 3 || cleanUsername.length > 30) {
      return NextResponse.json(
        { available: false, message: "Username must be between 3 and 30 characters long." },
        { status: 400 }
      );
    }

    if (cleanUsername.includes("@") || /^[^\s@]+@[^\s@]+\.[^\s@]+$/i.test(rawUsername)) {
      return NextResponse.json(
        { available: false, message: "Email addresses cannot be used as a username. Please choose a unique handle without '@'." },
        { status: 400 }
      );
    }

    if (!/^[a-z0-9_-]{3,30}$/.test(cleanUsername)) {
      return NextResponse.json(
        { available: false, message: "Username can only contain letters, numbers, underscores, and hyphens (no email addresses)." },
        { status: 400 }
      );
    }

    // Security (H-07): Derive caller identity ONLY from verified session (never unauthenticated query/header email oracle)
    const currentEmail = await getAuthenticatedEmail(req, { allowMobileHeader: false }).catch(() => null);

    const dbClient = supabaseReadOnly || supabaseAdmin;
    // Use exact equality .in() instead of .ilike() to:
    // 1. Prevent SQL wildcard matching where '_' matches any character (e.g. 'abc_xyz' falsely matching 'abc1xyz')
    // 2. Leverage B-Tree index for sub-millisecond lookup across 500M+ users with zero table scans
    const handlesToCheck = [cleanUsername, `@${cleanUsername}`];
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
      return NextResponse.json({ available: false, message: "Database query error" }, { status: 500 });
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
    return NextResponse.json({ available: false, message: "Server error" }, { status: 500 });
  }
}
