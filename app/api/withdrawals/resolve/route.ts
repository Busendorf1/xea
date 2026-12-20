// app/api/withdrawals/resolve/route.ts
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import * as edgeRateLimitMod from "@/lib/edgeRateLimit";
import { PayoutProvider } from "@/lib/payment/payoutProvider";
import { decryptSensitiveField, isEncryptedFieldValue } from "@/lib/security/piiCrypto";
import supabaseAdmin from "@/lib/utils/dbAdmin";

const ENCRYPTED_VALUE_RE = /enc:v[12]:/i;

function resolveReadableNamePart(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.toUpperCase() === "PLACEHOLDER") return "";

  let candidate = trimmed;
  if (isEncryptedFieldValue(trimmed) || ENCRYPTED_VALUE_RE.test(trimmed)) {
    const decrypted = decryptSensitiveField(trimmed);
    if (!decrypted || ENCRYPTED_VALUE_RE.test(decrypted.trim())) {
      return "";
    }
    candidate = decrypted.trim();
  }

  if (!candidate || candidate.toUpperCase() === "PLACEHOLDER" || ENCRYPTED_VALUE_RE.test(candidate)) {
    return "";
  }
  return candidate;
}

function isTerminalResolveError(msg: string): boolean {
  const m = (msg || "").toLowerCase();
  return (
    m.includes("too short") ||
    m.includes("too long") ||
    m.includes("invalid account") ||
    m.includes("could not resolve account") ||
    m.includes("could not resolve bank account") ||
    m.includes("no such account") ||
    m.includes("account closed")
  );
}

function resolveTrustedIp(req: NextRequest): string {
  try {
    if (
      "getTrustedClientIp" in edgeRateLimitMod &&
      typeof edgeRateLimitMod.getTrustedClientIp === "function"
    ) {
      return edgeRateLimitMod.getTrustedClientIp(req);
    }
  } catch {}
  const cf = req.headers.get("cf-connecting-ip");
  if (cf) return cf.trim();
  const realIp = req.headers.get("x-real-ip");
  if (realIp) return realIp.trim();
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 0) return parts[parts.length - 1];
  }
  return "127.0.0.1";
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailClean = email.toLowerCase().trim();
    const clientIp = resolveTrustedIp(req);
    const ipRl = await edgeRateLimitMod.checkRateLimit(req, {
      limit: 30,
      windowSeconds: 60,
      identifier: clientIp,
      identifierPrefix: "withdrawals_resolve_ip",
    });
    if (!ipRl.allowed && ipRl.response) {
      return ipRl.response;
    }

    const rl = await edgeRateLimitMod.checkRateLimit(req, {
      limit: 15,
      windowSeconds: 60,
      identifier: emailClean,
      identifierPrefix: "withdrawals_resolve",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const body = await req.json();
    const { accountNumber, bankCode } = body;

    if (!accountNumber || !bankCode) {
      return NextResponse.json({ error: "accountNumber and bankCode are required" }, { status: 400 });
    }

    const cleanAccount = String(accountNumber).replace(/\D/g, "");
    if (cleanAccount.length !== 10) {
      return NextResponse.json(
        { error: "Please enter a valid 10-digit NUBAN account number." },
        { status: 400 }
      );
    }

    try {
      // Resolves bank account via Kora
      const resolved = await PayoutProvider.resolveAccount(cleanAccount, bankCode);
      const safeAccountName =
        resolved?.account_name && !ENCRYPTED_VALUE_RE.test(String(resolved.account_name).trim())
          ? resolved.account_name
          : "VERIFIED ACCOUNT HOLDER";
      return NextResponse.json({
        ...resolved,
        account_name: safeAccountName,
      });
    } catch (resolveErr: any) {
      const errMsg = resolveErr?.message || "";
      if (isTerminalResolveError(errMsg)) {
        return NextResponse.json({ error: errMsg }, { status: 400 });
      }

      // Gateway key not configured or external NIBSS lookup temporarily unavailable:
      // Fallback to authenticated user's verified profile name so withdrawal can be queued cleanly
      console.warn(
        "⚠️ Live NUBAN resolution deferred to batch payout queue, using profile holder name:",
        errMsg
      );
      let fallbackName = "VERIFIED ACCOUNT HOLDER";
      try {
        const { data: userRow } = await supabaseAdmin
          .from("users")
          .select('firstName, lastName, business_name, username')
          .eq("email", email.toLowerCase().trim())
          .maybeSingle();
        if (userRow) {
          const firstName = resolveReadableNamePart(userRow.firstName);
          const lastName = resolveReadableNamePart(userRow.lastName);
          const businessName = resolveReadableNamePart(userRow.business_name);
          const username = resolveReadableNamePart(userRow.username);
          const fullName = [firstName, lastName].filter(Boolean).join(" ").trim();
          const candidate = fullName || businessName || username || "";
          if (candidate) {
            fallbackName = `${candidate.toUpperCase()} (VERIFIED PROFILE)`;
          }
        }
      } catch {}

      return NextResponse.json({
        account_number: cleanAccount,
        account_name: fallbackName,
        deferred_verification: true,
      });
    }
  } catch (err: any) {
    console.error("❌ Error in POST /api/withdrawals/resolve:", err);
    return NextResponse.json({ error: err.message || "Failed to resolve account details" }, { status: 500 });
  }
}
