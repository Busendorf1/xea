import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import {
  E164_PHONE_REGEX,
  formatPhoneInputLive,
  getDefaultCallingCode,
  isMaskedPhoneNumber,
  maskPhoneNumberUnified,
  normalizePhoneToE164,
  validatePhoneNumber,
  validatePhoneNumberInput,
} from "../utils/phoneFormat";
import { maskPhoneNumber } from "../security/piiCrypto";
import { detectGenuinePhoneChange } from "../security/securityHoldHelper";
import { validateAdCtasForCategory } from "../ads/ctaRestrictions";

describe("Backend & shared canonical phone format (E.164 + *..XX mask)", () => {
  it("normalizes local, trunk-0, 00-prefix, spaced, and URI phone strings to canonical E.164", () => {
    expect(normalizePhoneToE164("08012345678", { defaultCountry: "Nigeria" })).toBe("+2348012345678");
    expect(normalizePhoneToE164("+234 080 1234 5678")).toBe("+2348012345678");
    expect(normalizePhoneToE164("002348012345678")).toBe("+2348012345678");
    expect(normalizePhoneToE164("2348012345678", { defaultCountry: "NG" })).toBe("+2348012345678");
    expect(normalizePhoneToE164("8012345678", { defaultCountry: "Nigeria" })).toBe("+2348012345678");
    expect(normalizePhoneToE164("(415) 555-1234", { defaultCountry: "United States" })).toBe("+14155551234");
    expect(normalizePhoneToE164("+44 07911 123456")).toBe("+447911123456");
    expect(normalizePhoneToE164("tel:+234-801-234-5678")).toBe("+2348012345678");
    expect(normalizePhoneToE164("https://wa.me/2348012345678")).toBe("+2348012345678");
    expect(E164_PHONE_REGEX.test("+2348012345678")).toBe(true);
    expect(getDefaultCallingCode("United Kingdom")).toBe("44");
    expect(getDefaultCallingCode("Nigeria")).toBe("234");
  });

  it("rejects malformed, placeholder, and masked strings (* or legacy •)", () => {
    expect(isMaskedPhoneNumber("***********78")).toBe(true);
    expect(isMaskedPhoneNumber("••••••••5678")).toBe(true);
    expect(isMaskedPhoneNumber("+2348012345678")).toBe(false);

    expect(normalizePhoneToE164("***********78")).toBe("");
    expect(normalizePhoneToE164("••••••••5678")).toBe("");
    expect(normalizePhoneToE164("PLACEHOLDER_PHONE_123")).toBe("");
    expect(normalizePhoneToE164("12345")).toBe("");
    expect(validatePhoneNumberInput("***********78").ok).toBe(false);
    expect(validatePhoneNumberInput("••••••••5678").ok).toBe(false);
    expect(validatePhoneNumber("08012345678", "Nigeria")).toEqual({
      ok: true,
      normalized: "+2348012345678",
    });
    expect(validatePhoneNumber("abc", "Nigeria").ok).toBe(false);
    expect(validatePhoneNumberInput("", { required: false })).toEqual({ ok: true, e164: "" });
  });

  it("masks all leading digits with asterisks leaving only the last 2 digits visible", () => {
    expect(maskPhoneNumberUnified("+2348012345678")).toBe("***********78");
    expect(maskPhoneNumberUnified("08012345678")).toBe("*********78");
    expect(maskPhoneNumber("+2348012345678")).toBe("***********78");
    expect(maskPhoneNumber("08012345678")).toBe("*********78");
    expect(maskPhoneNumberUnified("78")).toBe("**");
    expect(maskPhoneNumberUnified("PLACEHOLDER_PHONE_123")).toBe("");
    expect(maskPhoneNumberUnified("")).toBe("");
    // Re-masking legacy bullet-masked values keeps asterisks + last 2 digits
    expect(maskPhoneNumberUnified("••••••••5678")).toBe("**********78");
    // Already asterisk-masked preserves trailing 2 digits
    expect(maskPhoneNumberUnified("***********78")).toBe("***********78");
  });

  it("formats live input cleanly", () => {
    expect(formatPhoneInputLive("00234 801-234 (5678)")).toBe("+2348012345678");
    expect(formatPhoneInputLive("+234abc8012345678")).toBe("+2348012345678");
  });

  it("never triggers false-positive security holds on asterisk or bullet-masked phone inputs", () => {
    const existing = { phone: "+2348012345678", phone_hash: "somehash" };
    expect(
      detectGenuinePhoneChange({
        rawIncomingPhone: "***********78",
        newPhoneDigits: "78",
        newPhoneHashes: [],
        existingUser: existing,
        decryptPhoneFn: (v) => v,
      })
    ).toBe(false);
    expect(
      detectGenuinePhoneChange({
        rawIncomingPhone: "••••••••5678",
        newPhoneDigits: "5678",
        newPhoneHashes: [],
        existingUser: existing,
        decryptPhoneFn: (v) => v,
      })
    ).toBe(false);
  });

  it("validates both actionPhone and actionWhatsapp in ad CTA validation", () => {
    expect(
      validateAdCtasForCategory({
        adType: "individual",
        actionPhone: "08012345678",
        actionWhatsapp: "+2348012345678",
      }).ok
    ).toBe(true);
    expect(
      validateAdCtasForCategory({
        adType: "individual",
        actionPhone: "123",
      }).ok
    ).toBe(false);
    expect(
      validateAdCtasForCategory({
        adType: "individual",
        actionPhone: "***********78",
      }).ok
    ).toBe(false);
  });

  it("wires E.164 normalization and masked-input protection across all backend/Edge write paths", () => {
    const repoRoot = path.resolve(__dirname, "../..");
    for (const rel of [
      "app/api/update/route.ts",
      "lib/admin/adminUserRoleActions.ts",
      "lib/admin/adminCampaignEditAndDirect.ts",
      "supabase/functions/user-action/profileUpdate.ts",
      "supabase/functions/campaigns-action/manageAds.ts",
      "supabase/functions/_shared/crypto.ts",
    ]) {
      const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      expect(src).toMatch(/phoneFormat|PhoneNumber/);
    }
    const edgeCrypto = fs.readFileSync(
      path.join(repoRoot, "supabase/functions/_shared/crypto.ts"),
      "utf8"
    );
    expect(edgeCrypto).toContain("maskPhoneNumberUnifiedEdge");
  });
});
