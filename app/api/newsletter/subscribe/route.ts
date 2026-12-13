import { NextRequest, NextResponse } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { newsletterSchema } from "@/lib/validationSchemas";

const SUBSCRIPTION_SUCCESS_MESSAGE =
  "Thank you! Your newsletter subscription request has been received.";

export async function POST(req: NextRequest) {
  try {
    // 1. Trusted-IP Anti-Bot & Velocity Rate Limiting (Max 5 requests per 15 minutes per trusted IP)
    const rl = await checkRateLimit(req, {
      limit: 5,
      windowSeconds: 900,
      identifierPrefix: "newsletter_ip",
    });
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many newsletter subscription requests from your IP. Please try again in 15 minutes." },
        { status: 429 }
      );
    }

    // 2. Parse & Validate Payload using Zod
    const body = await req.json().catch(() => ({}));
    const parseResult = newsletterSchema.safeParse(body);

    if (!parseResult.success) {
      const errorMessage = parseResult.error.issues[0]?.message || "Invalid email input.";
      return NextResponse.json({ error: errorMessage }, { status: 400 });
    }

    const cleanEmail = parseResult.data.email;

    // 3. Authenticated User Lifetime Limit Check (Max 3 emails per account lifetime)
    const authUserEmail = (await getAuthenticatedEmail(req)) || null;
    const cleanUserEmail = authUserEmail ? authUserEmail.toLowerCase().trim() : null;

    if (cleanUserEmail) {
      const { count, error: countErr } = await supabaseAdmin
        .from("newsletter_subscribers")
        .select("id", { count: "exact", head: true })
        .eq("added_by_user", cleanUserEmail);

      if (!countErr && count !== null && count >= 3) {
        return NextResponse.json(
          { error: "You have reached the maximum account limit of 3 newsletter email subscriptions per account lifetime." },
          { status: 400 }
        );
      }
    }

    // 4. Insert Subscriber Record (unified response prevents subscriber email enumeration)
    const { error: insertErr } = await supabaseAdmin.from("newsletter_subscribers").insert({
      email: cleanEmail,
      added_by_user: cleanUserEmail,
    });

    if (insertErr) {
      if (
        insertErr.code === "23505" ||
        insertErr.message?.includes("already exists") ||
        insertErr.message?.includes("unique constraint")
      ) {
        return NextResponse.json({
          success: true,
          message: SUBSCRIPTION_SUCCESS_MESSAGE,
        });
      }
      console.error("❌ Error inserting newsletter subscriber:", insertErr.message);
      return NextResponse.json({ error: "Failed to process subscription. Please try again." }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      message: SUBSCRIPTION_SUCCESS_MESSAGE,
    });
  } catch (err: any) {
    console.error("❌ Unexpected error in POST /api/newsletter/subscribe:", err);
    return NextResponse.json({ error: "Something went wrong, please try again." }, { status: 500 });
  }
}
