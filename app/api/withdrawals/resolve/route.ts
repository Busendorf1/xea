// app/api/withdrawals/resolve/route.ts
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import * as edgeRateLimitMod from "@/lib/edgeRateLimit";
import { PayoutProvider } from "@/lib/payment/payoutProvider";

const ENCRYPTED_VALUE_RE = /enc:v[12]:/i;

function normalizeNigerianAccountDigits(raw: unknown): string {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length === 11 && /^0[789][01]\d{8}$/.test(digits)) {
    return digits.slice(1);
  }
  if (digits.length === 13 && /^234[789][01]\d{8}$/.test(digits)) {
    return digits.slice(3);
  }
  return digits;
}

function isTerminalResolveError(err: any): boolean {
  const status = Number(err?.status || err?.statusCode || 0);
  if (status === 401 || status === 403 || status === 408 || status === 429 || status >= 500) {
    return false;
  }
  const m = String(err?.message || "").toLowerCase();
  if (
    m.includes("authorization") ||
    m.includes("unauthorized") ||
    m.includes("whitelist") ||
    m.includes("ip address") ||
    m.includes("timeout") ||
    m.includes("timed out") ||
    m.includes("temporarily") ||
    m.includes("deferred") ||
    m.includes("network") ||
    m.includes("fetch failed")
  ) {
    return false;
  }
  if (status === 400 || status === 404) {
    return true;
  }
  return (
    m.includes("too short") ||
    m.includes("too long") ||
    m.includes("invalid account") ||
    m.includes("invalid bank") ||
    m.includes("no such account") ||
    m.includes("account closed") ||
    m.includes("account not found")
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

    const cleanAccount = normalizeNigerianAccountDigits(accountNumber);
    const cleanBankCode = String(bankCode).trim();
    if (cleanAccount.length !== 10 || !cleanBankCode) {
      return NextResponse.json(
        { error: "Please enter a valid 10-digit NUBAN account number." },
        { status: 400 }
      );
    }

    try {
      // Resolves bank account via Kora
      const resolved = await PayoutProvider.resolveAccount(cleanAccount, cleanBankCode);
      const rawName = String(resolved?.account_name || "").trim();
      if (!rawName) {
        return NextResponse.json(
          {
            error:
              "Could not verify this bank account right now. Please double-check your selected bank and 10-digit account number and try again.",
            deferred_verification: false,
            retryable: true,
          },
          { status: 502 }
        );
      }
      const safeAccountName = !ENCRYPTED_VALUE_RE.test(rawName)
        ? rawName
        : "VERIFIED ACCOUNT HOLDER";
      return NextResponse.json({
        ...resolved,
        account_number: resolved?.account_number || cleanAccount,
        account_name: safeAccountName,
      });
    } catch (resolveErr: any) {
      const errMsg = resolveErr?.message || "";
      if (isTerminalResolveError(resolveErr)) {
        return NextResponse.json(
          { error: errMsg || "Invalid bank account number or selected bank.", retryable: false },
          { status: 400 }
        );
      }

      // Never display the user's Paayh username/profile as a fake bank account holder name.
      // Return a clear verification error so users always confirm the real bank account before withdrawing.
      console.warn(
        `⚠️ Live NUBAN resolution failed (status=${resolveErr?.status || "unknown"}, bank=${cleanBankCode}): ${errMsg}`
      );
      return NextResponse.json(
        {
          error:
            "Could not verify this bank account right now. Please double-check your selected bank and 10-digit account number and try again.",
          deferred_verification: false,
          retryable: true,
        },
        { status: 502 }
      );
    }
  } catch (err: any) {
    console.error("❌ Error in POST /api/withdrawals/resolve:", err);
    return NextResponse.json({ error: err.message || "Failed to resolve account details" }, { status: 500 });
  }
}
