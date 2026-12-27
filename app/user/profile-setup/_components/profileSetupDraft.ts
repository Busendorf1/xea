import { ProfileFormData } from "./types";

export const LEGACY_PROFILE_DRAFT_KEY = "paayh_draft_profile_setup_v1";
export const REFERRAL_CODE_STORAGE_KEY = "paayh_ref_code";

export function sanitizeReferralCode(raw: unknown): string {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 24);
}

export function readStoredReferralCode(): string {
  if (typeof window === "undefined") return "";
  try {
    const ls = window.localStorage.getItem(REFERRAL_CODE_STORAGE_KEY);
    if (ls && ls.trim()) return sanitizeReferralCode(ls);
  } catch {}
  try {
    const match = document.cookie.match(/(?:^|;\s*)paayh_ref_code=([^;]+)/);
    if (match?.[1]) return sanitizeReferralCode(decodeURIComponent(match[1]));
  } catch {}
  return "";
}

export function clearStoredReferralCode(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(REFERRAL_CODE_STORAGE_KEY);
    document.cookie = `${REFERRAL_CODE_STORAGE_KEY}=; path=/; max-age=0; SameSite=Lax`;
  } catch {}
}

export function loadScopedProfileDraft(
  userDraftKey: string
): { step?: 1 | 2; formData?: Partial<ProfileFormData> } | null {
  if (typeof window === "undefined") return null;
  try {
    window.localStorage.removeItem(LEGACY_PROFILE_DRAFT_KEY);
    const saved = window.localStorage.getItem(userDraftKey);
    if (!saved) return null;
    const parsed = JSON.parse(saved);
    const out: { step?: 1 | 2; formData?: Partial<ProfileFormData> } = {};
    if (parsed?.formData && typeof parsed.formData === "object") {
      const { phone: _p, dob: _d, ...nonPiiDraft } = parsed.formData;
      out.formData = nonPiiDraft;
    }
    if (parsed?.step === 1 || parsed?.step === 2) {
      out.step = parsed.step;
    }
    return out;
  } catch {
    return null;
  }
}

export function saveScopedProfileDraft(
  userDraftKey: string,
  step: number,
  formData: ProfileFormData
): void {
  if (typeof window === "undefined") return;
  try {
    const { phone: _p, dob: _d, ...nonPiiDraft } = formData;
    window.localStorage.setItem(
      userDraftKey,
      JSON.stringify({ step, formData: nonPiiDraft })
    );
  } catch {}
}

export function clearScopedProfileDraft(userDraftKey: string | null): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(LEGACY_PROFILE_DRAFT_KEY);
    if (userDraftKey) window.localStorage.removeItem(userDraftKey);
  } catch {}
}
