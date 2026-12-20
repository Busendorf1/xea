import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedEmail, verifyAdminUser } from "@/lib/authHelper";
import { checkRateLimit, getTrustedClientIp } from "@/lib/edgeRateLimit";
import { recordSecuritySignal } from "@/lib/security/securitySignals";
import {
  evaluateWithdrawalSecurityGate,
  verifyS2SGateSignature,
  type WithdrawalGateMode,
} from "@/lib/security/withdrawalSecurityGate";

export const dynamic = "force-dynamic";

const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

const securityCheckSchema = z.object({
  userEmail: z.string().email(),
  reference: z.string().min(1).max(128),
  source: z.string().min(1).max(64).optional(),
  mode: z.enum(["inspect", "initiate", "pre_debited", "pre_dispatch"]).optional(),
  grossAmount: z.number().positive(),
  netAmount: z.number().positive().optional(),
  bankCode: z.string().min(1).max(32),
  accountLast4: z.string().max(16).optional(),
  accountNumber: z.string().max(24).optional(),
  isNewBank: z.boolean().optional(),
  deferredVerify: z.boolean().optional(),
  actorEmail: z.string().email().optional().nullable(),
});

function hasS2SHeaders(headers: Headers): boolean {
  return Boolean(
    headers.get("x-gate-signature") ||
      headers.get("x-xea-signature") ||
      headers.get("x-gate-timestamp") ||
      headers.get("x-xea-timestamp")
  );
}

export async function POST(req: NextRequest) {
  try {
    const rawBody = await req.text();
    let isS2SCaller = false;
    let callerEmail: string | null = null;

    if (hasS2SHeaders(req.headers)) {
      const s2s = verifyS2SGateSignature(req.headers, rawBody);
      if (!s2s.valid) {
        void recordSecuritySignal("webhook_signature_invalid", {
          req,
          detail: `withdrawal-security-check: ${s2s.reason || "invalid S2S signature"}`,
        });
        return NextResponse.json(
          { error: s2s.reason || "Invalid S2S signature." },
          { status: 401, headers: NO_STORE_HEADERS }
        );
      }
      isS2SCaller = true;
    } else {
      const sessionEmail = await getAuthenticatedEmail(req);
      if (!sessionEmail) {
        return NextResponse.json(
          { error: "Unauthorized" },
          { status: 401, headers: NO_STORE_HEADERS }
        );
      }
      const admin = await verifyAdminUser(req);
      if (!admin) {
        void recordSecuritySignal("admin_access_denied", {
          req,
          email: sessionEmail,
          detail: "Non-admin caller attempted /api/withdrawals/security-check",
        });
        return NextResponse.json(
          { error: "Forbidden: Admin or S2S authentication required." },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }
      callerEmail = admin.email;
    }

    const clientIp = getTrustedClientIp(req) || "unknown";
    const rl = await checkRateLimit(req, {
      limit: 30,
      windowSeconds: 60,
      identifier: isS2SCaller ? `s2s:${clientIp}` : `admin:${callerEmail}`,
      identifierPrefix: "withdrawal_security_check",
    });
    if (!rl.allowed) {
      if (rl.response) {
        rl.response.headers.set("Cache-Control", "no-store");
        return rl.response;
      }
      return NextResponse.json(
        { error: "Too many requests" },
        { status: 429, headers: NO_STORE_HEADERS }
      );
    }

    let jsonBody: unknown;
    try {
      jsonBody = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON body." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const parsed = securityCheckSchema.safeParse(jsonBody);
    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0]?.message || "Invalid security check payload." },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const data = parsed.data;
    // Admin callers are strictly read-only inspect mode and never receive clearanceTicket
    const effectiveMode: WithdrawalGateMode = isS2SCaller ? data.mode || "pre_dispatch" : "inspect";

    const result = await evaluateWithdrawalSecurityGate({
      userEmail: data.userEmail,
      reference: data.reference,
      source: data.source || (isS2SCaller ? "s2s" : "admin_single"),
      mode: effectiveMode,
      grossAmount: data.grossAmount,
      netAmount: data.netAmount ?? data.grossAmount,
      bankCode: data.bankCode,
      accountLast4: data.accountLast4,
      accountNumber: data.accountNumber,
      isNewBank: data.isNewBank,
      deferredVerify: data.deferredVerify,
      actorEmail: isS2SCaller ? data.actorEmail || "s2s" : callerEmail,
      ip: clientIp,
      userAgent: req.headers.get("user-agent") || null,
    });

    if (!isS2SCaller) {
      delete result.clearanceTicket;
    }

    return NextResponse.json(result, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err: any) {
    console.error("❌ /api/withdrawals/security-check error:", err?.message || err);
    return NextResponse.json(
      { error: "Internal security gate error." },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
