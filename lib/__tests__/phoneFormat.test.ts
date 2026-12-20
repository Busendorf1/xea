import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import {
  formatPhoneInputLive,
  getDefaultCallingCode,
  isMaskedPhoneNumber,
  maskPhoneNumber,
  normalizePhoneToE164,
  PHONE_PLACEHOLDER,
  PHONE_VALIDATION_ERROR,
  validatePhoneNumber,
} from "../utils/phoneFormat";
import {
  initiateWithdrawalApiSchema,
  profileSetupStep1Schema,
} from "../validationSchemas";

describe("Canonical phone format helper (lib/utils/phoneFormat.ts)", () => {
  it("normalizes Nigerian, international, trunk-zero, and pasted links to E.164", () => {
    expect(normalizePhoneToE164("+234 801-234-5678", "Nigeria")).toBe("+2348012345678");
    expect(normalizePhoneToE164("+23408012345678", "Nigeria")).toBe("+2348012345678");
    expect(normalizePhoneToE164("08012345678", "Nigeria")).toBe("+2348012345678");
    expect(normalizePhoneToE164("8012345678", "Nigeria")).toBe("+2348012345678");
    expect(normalizePhoneToE164("002348012345678", "Nigeria")).toBe("+2348012345678");
    expect(normalizePhoneToE164("2348012345678", "Nigeria")).toBe("+2348012345678");
    expect(normalizePhoneToE164("+1 (415) 555-1234", "US")).toBe("+14155551234");
    expect(normalizePhoneToE164("4155551234", "United States")).toBe("+14155551234");
    expect(normalizePhoneToE164("+4407911123456", "UK")).toBe("+447911123456");
    expect(normalizePhoneToE164("tel:+2348012345678")).toBe("+2348012345678");
    expect(normalizePhoneToE164("https://wa.me/2348012345678")).toBe("+2348012345678");
  });

  it("rejects empty, placeholder, masked, and malformed phone numbers", () => {
    expect(normalizePhoneToE164("")).toBe("");
    expect(normalizePhoneToE164("PLACEHOLDER_PHONE")).toBe("");
    expect(normalizePhoneToE164("***********78")).toBe("");
    expect(normalizePhoneToE164("••••••••5678")).toBe("");
    expect(normalizePhoneToE164("invalid-phone")).toBe("");
    expect(normalizePhoneToE164("+0001234567")).toBe("");
    expect(normalizePhoneToE164("123")).toBe("");
  });

  it("maps default calling codes by country and falls back to 234", () => {
    expect(getDefaultCallingCode("Nigeria")).toBe("234");
    expect(getDefaultCallingCode("Lagos, Nigeria")).toBe("234");
    expect(getDefaultCallingCode("United States")).toBe("1");
    expect(getDefaultCallingCode("UK")).toBe("44");
    expect(getDefaultCallingCode("Ghana")).toBe("233");
    expect(getDefaultCallingCode(null)).toBe("234");
  });

  it("sanitizes live input smoothly without breaking local typing", () => {
    expect(formatPhoneInputLive("+234 (801) 234-5678")).toBe("+2348012345678");
    expect(formatPhoneInputLive("+23408012345678")).toBe("+2348012345678");
    expect(formatPhoneInputLive("002348012345678")).toBe("+2348012345678");
    expect(formatPhoneInputLive("08012345678")).toBe("08012345678");
    expect(formatPhoneInputLive("+1234567890123456789")).toBe("+123456789012345");
    expect(formatPhoneInputLive("abc+234xyz801")).toBe("+234801");
  });

  it("validates phone numbers consistently and rejects masked strings", () => {
    expect(validatePhoneNumber("08012345678", "Nigeria")).toEqual({
      ok: true,
      normalized: "+2348012345678",
    });
    expect(validatePhoneNumber("", "Nigeria", { required: false })).toEqual({
      ok: true,
      normalized: "",
    });
    expect(validatePhoneNumber("", "Nigeria")).toEqual({
      ok: false,
      error: "Please enter a valid phone number.",
    });
    expect(validatePhoneNumber("***********78", "Nigeria").ok).toBe(false);
    expect(validatePhoneNumber("••••••••5678", "Nigeria").ok).toBe(false);
    expect(validatePhoneNumber("not-a-phone", "Nigeria")).toEqual({
      ok: false,
      error: PHONE_VALIDATION_ERROR,
    });
    expect(PHONE_PLACEHOLDER).toBe("+2348012345678");
  });

  it("masks phone numbers with asterisks at the start and ONLY the last 2 digits visible", () => {
    expect(maskPhoneNumber("+2348012345678")).toBe("***********78");
    expect(maskPhoneNumber("08012345678")).toBe("*********78");
    expect(maskPhoneNumber("12")).toBe("**");
    expect(maskPhoneNumber("7")).toBe("*");
    expect(maskPhoneNumber("")).toBe("");
    expect(maskPhoneNumber(null)).toBe("");
    expect(maskPhoneNumber("PLACEHOLDER_123")).toBe("");
    // Re-masking a legacy 4-digit bullet mask must only leave the last 2 digits visible
    expect(maskPhoneNumber("••••••••5678")).toBe("**********78");
    expect(isMaskedPhoneNumber("***********78")).toBe(true);
    expect(isMaskedPhoneNumber("••••••••5678")).toBe(true);
    expect(isMaskedPhoneNumber("+2348012345678")).toBe(false);
  });

  it("integrates with Zod schemas to reject masked phone values", () => {
    const baseProfile = {
      username: "johndoe",
      dob: "1990-01-01",
      gender: "male",
      employment: "employed",
      country: "Nigeria",
      state: "Lagos",
      location: "Ikeja",
    };
    expect(profileSetupStep1Schema.safeParse({ ...baseProfile, phone: "+2348012345678" }).success).toBe(true);
    expect(profileSetupStep1Schema.safeParse({ ...baseProfile, phone: "08012345678" }).success).toBe(true);
    expect(profileSetupStep1Schema.safeParse({ ...baseProfile, phone: "***********78" }).success).toBe(false);

    const baseWithdraw = {
      bankCode: "058",
      bankName: "GTBank",
      accountNumber: "0123456789",
      amount: 1000,
    };
    expect(initiateWithdrawalApiSchema.safeParse({ ...baseWithdraw, phone: "+2348012345678" }).success).toBe(true);
    expect(initiateWithdrawalApiSchema.safeParse({ ...baseWithdraw, phone: "***********78" }).success).toBe(false);
  });

  it("wires /update to display masked phone and avoid overwriting DB phone on save", () => {
    const stepSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Update/UpdatePersonalStep.tsx"),
      "utf8"
    );
    const hookSrc = fs.readFileSync(
      path.join(process.cwd(), "components/Update/useUpdateProfile.ts"),
      "utf8"
    );
    expect(stepSrc).toContain("maskPhoneNumber(dbProfile.phone_masked || dbProfile.phone)");
    expect(stepSrc).toContain("formatPhoneInputLive");
    expect(hookSrc).toContain("delete payload.phone");
    expect(hookSrc).toContain("isMaskedPhoneNumber");
  });
});
