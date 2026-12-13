import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

const readRepoFile = (relPath: string) =>
  fs.readFileSync(path.join(process.cwd(), relPath), "utf8");

describe("Email-only PIN reset, Edge auth hardening, and UI polish (Web + Edge + SQL)", () => {
  it("removes phone number verification from Web API, Edge Function, and Web PIN reset UIs", () => {
    const apiPin = readRepoFile("app/api/wallet/pin/route.ts");
    const edgePin = readRepoFile("supabase/functions/user-action/pin.ts");
    const modal = readRepoFile("components/DashboardClient/WalletPinModal.tsx");
    const card = readRepoFile("components/DashboardClient/DashboardWalletCard.tsx");
    const field = readRepoFile("components/ui/WalletPinField.tsx");

    expect(apiPin).not.toContain("Phone verification failed");
    expect(apiPin).not.toContain("normalizePhoneLast10");
    // Security audit fix: temporary 30-day lockout wipe (`wallet_pin_attempts_cleared_20261203` / `ensurePinAttemptResetForEpoch`)
    // was removed to prevent cross-platform Mobile->Web PIN lockout bypasses.
    expect(apiPin).not.toContain("ensurePinAttemptResetForEpoch");
    expect(apiPin).not.toContain("wallet_pin_attempts_cleared_20261203");
    expect(apiPin).toContain("acquirePinVerificationMutex");

    expect(edgePin).not.toContain("Registered phone verification failed");
    expect(edgePin).toContain("if (!confirmEmail || confirmEmail !== cleanEmail)");
    expect(edgePin).toContain("hasMasterSecretConfiguredEdge");

    expect(modal).not.toContain("Registered Phone Number");
    expect(card).not.toContain("Please enter your registered phone number.");
    expect(field).not.toContain("Registered phone number");
  });

  it("guards Edge PIN verification against missing master secret instead of silently burning attempts", () => {
    const sharedCrypto = readRepoFile("supabase/functions/_shared/crypto.ts");
    const sharedWalletPin = readRepoFile("supabase/functions/_shared/walletPin.ts");
    const sharedAuth = readRepoFile("supabase/functions/_shared/auth.ts");

    expect(sharedCrypto).toContain("export function hasMasterSecretConfiguredEdge");
    expect(sharedWalletPin).toContain("!hasMasterSecretConfiguredEdge()");
    expect(sharedAuth).toContain("auth:bearer:${tokenDigest}");
    expect(sharedAuth).toContain("userinfoRes.status === 429");
  });

  it("includes SQL migration resetting all wallet_pin_failed_attempts and wallet_pin_locked_until", () => {
    const sql = readRepoFile(
      "supabase/migrations/20261203050000_reset_all_wallet_pin_attempts.sql"
    );
    expect(sql).toMatch(/SET\s+wallet_pin_failed_attempts\s*=\s*0/i);
    expect(sql).toMatch(/wallet_pin_locked_until\s*=\s*NULL/i);
  });

  it("removes red background from Unavailable badge, removes all Ad Category icons, and updates Highlight Type + Flash highlights copy", () => {
    const adCss = readRepoFile("components/Ad/page.module.css");
    const step0 = readRepoFile("components/Ad/Step0Category.tsx");
    const newsCss = readRepoFile("components/News/page.module.css");
    const newsTarget = readRepoFile("components/News/NewsStepTargeting.tsx");
    const newsPreview = readRepoFile("components/News/NewsStepPreview.tsx");
    const hlCard = readRepoFile("components/MyNews/MyHighlightCard.tsx");
    const hlBoost = readRepoFile("components/MyNews/HighlightBoosterModal.tsx");
    const hlPay = readRepoFile("components/MyNews/PublishHighlightPaymentModal.tsx");

    expect(adCss).toMatch(/\.capacityBadgeUnavailable\s*\{\s*background:\s*transparent;/);
    expect(step0).not.toContain("lucide-react");
    expect(step0).not.toContain("IconComp");

    expect(newsCss).toContain(".highlightTypeCard");
    expect(newsCss).toContain("padding: 18px 20px;");
    expect(newsCss).toContain(".highlightTypeRadioSelected");

    expect(newsTarget).toContain("Flash Highlights");
    expect(newsTarget).not.toContain("Status Highlight");
    expect(newsPreview).toContain("Flash Highlights (Tray)");
    expect(newsPreview).not.toContain("Status Highlight");
    expect(hlCard).toContain("Flash Highlights");
    expect(hlCard).not.toContain("Status Highlight");
    expect(hlBoost).toContain("Flash Highlights Boost");
    expect(hlPay).toContain("Flash Highlight");
  });
});
