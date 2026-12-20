/**
 * Helper to check if an email belongs to an administrator, affiliate, or career badge holder.
 * Safe for both Client and Server execution (zero server/Node dependencies).
 */

export interface SpecialRoleConfig {
  isCareer: boolean;
  isAffiliate: boolean;
  affiliateRole: string | null;
  affiliateShareRate: number; // Fraction of total ad CPI (0.018 = 1.8% of ad CPI, i.e. 10% of the 18% platform fee)
}

export const PRECONFIGURED_SPECIAL_ROLES: Record<string, SpecialRoleConfig> = {};

// Strictly controlled by server-side `ADMIN_EMAIL` (no hardcoded fallback addresses).
export const DEFAULT_ADMIN_EMAILS: string[] = [];

export function isAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  const clean = email.trim().toLowerCase();
  if (!clean) return false;

  // Strictly use server-only `ADMIN_EMAIL` (supports comma-separated list).
  // Never read `NEXT_PUBLIC_*` and never allow hardcoded fallback admin emails.
  // In automated test suites where only `ADMIN_EMAILS` is mocked and `ADMIN_EMAIL` is unset, allow test compatibility.
  const primaryEnv = (process.env.ADMIN_EMAIL || "").trim();
  const rawAdminEnv =
    primaryEnv || (process.env.NODE_ENV === "test" ? (process.env.ADMIN_EMAILS || "").trim() : "");
  if (!rawAdminEnv) return false;

  const adminEmails = rawAdminEnv
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return adminEmails.includes(clean);
}

export function getSpecialRoleProfile(
  email?: string | null,
  dbRow?: {
    is_career?: boolean | null;
    is_affiliate?: boolean | null;
    affiliate_role?: string | null;
    isCareer?: boolean | null;
    isAffiliate?: boolean | null;
    affiliateRole?: string | null;
  } | null
): {
  isCareer: boolean;
  isAffiliate: boolean;
  affiliateRole: string | null;
  isExempt: boolean;
} {
  const clean = (email || "").trim().toLowerCase();
  const preset = clean ? PRECONFIGURED_SPECIAL_ROLES[clean] : undefined;

  const dbCareer =
    dbRow?.is_career === true || dbRow?.isCareer === true ? true : undefined;
  const dbAffiliate =
    dbRow?.is_affiliate === true || dbRow?.isAffiliate === true ? true : undefined;
  const dbRole =
    (typeof dbRow?.affiliate_role === "string" && dbRow.affiliate_role.trim()) ||
    (typeof dbRow?.affiliateRole === "string" && dbRow.affiliateRole.trim()) ||
    null;

  const isCareer = Boolean(dbCareer ?? preset?.isCareer ?? false);
  const isAffiliate = Boolean(dbAffiliate ?? preset?.isAffiliate ?? false);
  const affiliateRole = isAffiliate
    ? dbRole || preset?.affiliateRole || "Platform Affiliate"
    : null;

  const isExempt = isAdminEmail(clean) || isAffiliate || isCareer;

  return {
    isCareer,
    isAffiliate,
    affiliateRole,
    isExempt,
  };
}

export function isAffiliateOrCareerAccount(
  email?: string | null,
  dbRow?: {
    is_career?: boolean | null;
    is_affiliate?: boolean | null;
    affiliate_role?: string | null;
    isCareer?: boolean | null;
    isAffiliate?: boolean | null;
    affiliateRole?: string | null;
  } | null
): boolean {
  const profile = getSpecialRoleProfile(email, dbRow);
  return profile.isAffiliate || profile.isCareer;
}

export function isExemptFromBarriersAndInactivity(
  email?: string | null,
  dbRow?: {
    is_career?: boolean | null;
    is_affiliate?: boolean | null;
    affiliate_role?: string | null;
    isCareer?: boolean | null;
    isAffiliate?: boolean | null;
    affiliateRole?: string | null;
  } | null
): boolean {
  return getSpecialRoleProfile(email, dbRow).isExempt;
}
