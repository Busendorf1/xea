import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import {
  formatResolvedRecipientDisplay,
  resolveTransferRecipientAccount,
} from "@/lib/payments/recipientResolver";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const senderEmail = (await getAuthenticatedEmail(req, { allowMobileHeader: true })) || "";
    if (!senderEmail) {
      return NextResponse.json({ found: false, error: "Unauthorized" }, { status: 401 });
    }

    const cleanSender = senderEmail.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 30,
      windowSeconds: 60,
      identifier: cleanSender,
      identifierPrefix: "resolve_recipient",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const { searchParams } = new URL(req.url);
    const rawRecipient = searchParams.get("recipient") ?? searchParams.get("q") ?? "";

    const dbClient = supabaseReadOnly || supabaseAdmin;
    const resolution = await resolveTransferRecipientAccount({
      dbClient,
      fallbackDbClient: supabaseReadOnly && supabaseReadOnly !== supabaseAdmin ? supabaseAdmin : undefined,
      rawInput: rawRecipient,
    });

    if (!resolution.ok) {
      return NextResponse.json(
        {
          found: false,
          code: resolution.code,
          inputType: resolution.isEmailInput ? "email" : "username",
          suggestEmail: resolution.suggestEmail,
          error: resolution.error,
        },
        { status: resolution.status, headers: { "Cache-Control": "private, no-store" } }
      );
    }

    const cleanRecipient = String(resolution.user.email || "").toLowerCase().trim();
    if (cleanRecipient === cleanSender) {
      return NextResponse.json(
        {
          found: false,
          code: "SELF_TRANSFER",
          inputType: resolution.isEmailInput ? "email" : "username",
          suggestEmail: false,
          error: "You cannot send money to your own account.",
        },
        { status: 400, headers: { "Cache-Control": "private, no-store" } }
      );
    }

    const display = formatResolvedRecipientDisplay(resolution.user, resolution.isEmailInput);
    return NextResponse.json(
      {
        found: true,
        inputType: resolution.isEmailInput ? "email" : "username",
        displayName: display.displayName,
        handle: display.handle,
        hasUsername: display.hasUsername,
      },
      { status: 200, headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (err: any) {
    console.error("❌ Error in GET /api/payments/resolve-recipient:", err?.message || err);
    return NextResponse.json(
      { found: false, error: "Failed to verify recipient account. Please try again." },
      { status: 500 }
    );
  }
}
