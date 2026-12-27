import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LEGACY_PROFILE_DRAFT_KEY,
  loadScopedProfileDraft,
  sanitizeReferralCode,
  saveScopedProfileDraft,
} from "../../app/user/profile-setup/_components/profileSetupDraft";
import type { ProfileFormData } from "../../app/user/profile-setup/_components/types";

describe("Onboarding Sync & Draft Privacy (Web)", () => {
  const originalWindow = (globalThis as any).window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = originalWindow;
    }
  });

  it("sanitizeReferralCode uppercases, strips unsafe chars, and caps at 24 chars", () => {
    expect(sanitizeReferralCode("paayh-a1b2!@#")).toBe("PAAYH-A1B2");
    expect(sanitizeReferralCode("a_b_c_" + "x".repeat(40))).toHaveLength(24);
    expect(sanitizeReferralCode(null)).toBe("");
  });

  it("scoped draft excludes phone & dob on both save and load and deletes legacy unscoped key", () => {
    const store = new Map<string, string>([
      [LEGACY_PROFILE_DRAFT_KEY, JSON.stringify({ step: 2, formData: { phone: "+2348012345678" } })],
    ]);
    (globalThis as any).window = {
      localStorage: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    };

    const draftKey = `${LEGACY_PROFILE_DRAFT_KEY}:user%40paayh.com`;
    const sample: ProfileFormData = {
      username: "alex_dev",
      referralCode: "PAAYH-99",
      dob: "1995-12-05",
      phone: "+2348012345678",
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
      bio: "Hello",
      gender: "male",
      employment: "employed",
      intlTravel: "no",
      localTravel: "no",
      industry: ["Tech"],
      interest: ["Finance"],
      behavior: [],
      lifestyle: [],
      personality: [],
      businessName: "Alex Co",
    };

    saveScopedProfileDraft(draftKey, 2, sample);
    const rawSaved = JSON.parse(store.get(draftKey) || "{}");
    expect("phone" in rawSaved.formData).toBe(false);
    expect("dob" in rawSaved.formData).toBe(false);
    expect(rawSaved.formData.username).toBe("alex_dev");
    expect(rawSaved.formData.referralCode).toBe("PAAYH-99");

    // Even if legacy/tampered storage contains phone/dob, loadScopedProfileDraft strips them
    store.set(
      draftKey,
      JSON.stringify({ step: 2, formData: { ...rawSaved.formData, phone: "+234999", dob: "1990-01-01" } })
    );
    const loaded = loadScopedProfileDraft(draftKey);
    expect(store.has(LEGACY_PROFILE_DRAFT_KEY)).toBe(false);
    expect(loaded?.step).toBe(2);
    expect("phone" in (loaded?.formData || {})).toBe(false);
    expect("dob" in (loaded?.formData || {})).toBe(false);
    expect(loaded?.formData?.username).toBe("alex_dev");
  });

  it("Web Step 1 includes Agent Referral Code, Public Handle Advisory liability clause, and zero inline styles", () => {
    const step1 = fs.readFileSync(
      path.join(process.cwd(), "app/user/profile-setup/_components/ProfileSetupStep1.tsx"),
      "utf8"
    );
    expect(step1).toContain("Agent Referral Code");
    expect(step1).toContain("Paayh is removed from all liability");
    expect(step1).not.toContain("style={{");

    const updateRoute = fs.readFileSync(path.join(process.cwd(), "app/api/update/route.ts"), "utf8");
    expect(updateRoute).toContain("data.referralCode");
    expect(updateRoute).toContain("data.referredBy");
    expect(updateRoute).toContain("data.inviteCode");
    expect(updateRoute).toContain('req.cookies.get("paayh_ref_code")');
  });
});
