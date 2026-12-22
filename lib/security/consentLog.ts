import crypto from "crypto";
import type { NextRequest } from "next/server";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import { getTrustedClientIp } from "@/lib/edgeRateLimit";

export type ConsentPolicyType =
  | "terms"
  | "privacy"
  | "cookies"
  | "advertiser_guidelines"
  | "account_deletion"
  | "marketing"
  | "age_attestation"
  | "bundle";

export const CURRENT_POLICY_VERSION = "2026-12-21";

function hashIdentifier(raw: string | null | undefined): string | null {
  const clean = String(raw || "").trim();
  if (!clean) return null;
  const salt = (process.env.PSEUDONYM_SALT || process.env.PII_ENCRYPTION_KEY || "consent-log").trim();
  return crypto.createHmac("sha256", salt).update(clean).digest("hex");
}

/**
 * Non-blocking statutory consent audit recorder writing to `public.user_consent_logs`.
 * Fails safely if the table/migration is not yet applied in an environment.
 */
export async function recordUserConsent(params: {
  email: string;
  policyType: ConsentPolicyType;
  policyVersion?: string;
  accepted?: boolean;
  source?: string;
  req?: NextRequest;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  const cleanEmail = String(params.email || "").trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) return;
  try {
    const ip = params.req ? getTrustedClientIp(params.req) : null;
    const ua = params.req ? params.req.headers.get("user-agent") : null;
    await supabaseAdmin.from("user_consent_logs").insert({
      user_email: cleanEmail,
      policy_type: params.policyType,
      policy_version: params.policyVersion || CURRENT_POLICY_VERSION,
      accepted: params.accepted !== false,
      source: params.source || "web",
      ip_hash: hashIdentifier(ip),
      ua_hash: hashIdentifier(ua),
      metadata: params.metadata || {},
    });
  } catch {
    // Non-blocking audit hook; never break user flow if migration pending
  }
}
