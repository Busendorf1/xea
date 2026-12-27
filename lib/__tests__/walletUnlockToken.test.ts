import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  mintWalletUnlockToken,
  verifyWalletUnlockToken,
  verifyTransactionPin,
  revokeWalletUnlockTokens,
  isWalletUnlockTokenRevoked,
  WALLET_UNLOCK_TOKEN_PREFIX,
} from "../security/walletPinHelper";

const ORIG_ENV = { ...process.env };

function setDenoEnvFromProcess() {
  (globalThis as any).Deno = {
    env: {
      get: (k: string) => process.env[k],
    },
  };
}

describe("CNSA 2.0 walletUnlockToken (zero-PIN-in-RAM)", () => {
  const email = "alice@paayh.com";
  const pinHashV1 = "pin:v2:salt123:abcdef0123456789abcdef0123456789";
  const pinHashV2 = "pin:v2:salt456:9876543210fedcba9876543210fedcba";

  beforeEach(() => {
    if (!process.env.PII_ENCRYPTION_KEY && !process.env.EARN_TOKEN_SECRET && !process.env.AUTH0_SECRET) {
      process.env.PII_ENCRYPTION_KEY = "test-cnsa-master-key-for-wallet-unlock-token-unit-test";
    }
  });

  afterEach(() => {
    process.env = { ...ORIG_ENV };
    delete (globalThis as any).Deno;
    vi.restoreAllMocks();
  });

  it("mints and verifies a valid wut:v1 token for the same user and PIN hash", () => {
    const token = mintWalletUnlockToken(email, pinHashV1);
    expect(token).toBeTruthy();
    expect(token!.startsWith(WALLET_UNLOCK_TOKEN_PREFIX)).toBe(true);
    expect(verifyWalletUnlockToken(token!, email, pinHashV1)).toBe(true);
    expect(verifyWalletUnlockToken(token!, "ALICE@PAAYH.COM", pinHashV1)).toBe(true);
  });

  it("immediately invalidates tokens when the user changes or resets their PIN", () => {
    const token = mintWalletUnlockToken(email, pinHashV1)!;
    expect(verifyWalletUnlockToken(token, email, pinHashV2)).toBe(false);
  });

  it("rejects tokens presented for a different user email", () => {
    const token = mintWalletUnlockToken(email, pinHashV1)!;
    expect(verifyWalletUnlockToken(token, "bob@paayh.com", pinHashV1)).toBe(false);
  });

  it("rejects expired or tampered tokens", () => {
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const shortToken = mintWalletUnlockToken(email, pinHashV1, 10_000)!;
    nowSpy.mockReturnValue(baseNow + 15_000);
    expect(verifyWalletUnlockToken(shortToken, email, pinHashV1)).toBe(false);
    nowSpy.mockRestore();

    const valid = mintWalletUnlockToken(email, pinHashV1)!;
    const tampered = `${valid.slice(0, -2)}00`;
    expect(verifyWalletUnlockToken(tampered, email, pinHashV1)).toBe(false);
  });

  it("verifyTransactionPin authorizes via walletUnlockToken without a raw 4-digit PIN and rejects expired tokens", async () => {
    const token = mintWalletUnlockToken(email, pinHashV1)!;
    const okRes = await verifyTransactionPin({
      email,
      walletUnlockToken: token,
      storedPinHash: pinHashV1,
    });
    expect(okRes.valid).toBe(true);

    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const expired = mintWalletUnlockToken(email, pinHashV1, 10_000)!;
    nowSpy.mockReturnValue(baseNow + 15_000);
    const expRes = await verifyTransactionPin({
      email,
      walletUnlockToken: expired,
      storedPinHash: pinHashV1,
    });
    nowSpy.mockRestore();
    expect(expRes.valid).toBe(false);
    expect(expRes.statusCode).toBe(401);
    expect(expRes.code).toBe("PIN_UNLOCK_EXPIRED");
  });

  it("normalizes surrounding quotes/whitespace and verifies walletUnlockToken across Node <-> Edge candidate secrets", async () => {
    const edgePath = "../../supabase/functions/_shared/walletPin.ts";
    const edgeMod = await import(/* @vite-ignore */ edgePath);

    // Web mints with quoted primary PII key; Edge verifies unquoted key even when rotated into PREVIOUS
    process.env.PII_ENCRYPTION_KEY = '  "old-shared-pii-secret-key-0123456789abcdef"  ';
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.PII_ENCRYPTION_KEY_OLD;
    delete process.env.EARN_TOKEN_SECRET;
    process.env.AUTH0_SECRET = "auth0-fallback-secret-0123456789abcdef0123";
    setDenoEnvFromProcess();

    const mintedOnWeb = mintWalletUnlockToken(email, pinHashV1)!;
    expect(mintedOnWeb).toBeTruthy();

    // Rotate primary on Edge while keeping old key in PII_ENCRYPTION_KEY_PREVIOUS
    process.env.PII_ENCRYPTION_KEY = "'new-primary-pii-secret-key-0123456789abcdef'";
    process.env.PII_ENCRYPTION_KEY_PREVIOUS = '"old-shared-pii-secret-key-0123456789abcdef"';
    setDenoEnvFromProcess();

    expect(await edgeMod.verifyWalletUnlockTokenEdge(mintedOnWeb, email, pinHashV1)).toBe(true);
    expect(verifyWalletUnlockToken(mintedOnWeb, email, pinHashV1)).toBe(true);

    // Edge mints under new primary; Web verifies even with surrounding double quotes
    const mintedOnEdge = await edgeMod.mintWalletUnlockTokenEdge(email, pinHashV1);
    process.env.PII_ENCRYPTION_KEY = ' "new-primary-pii-secret-key-0123456789abcdef" ';
    expect(verifyWalletUnlockToken(mintedOnEdge, email, pinHashV1)).toBe(true);

    // Unknown secret still fails closed on both runtimes
    process.env.PII_ENCRYPTION_KEY = "completely-different-secret-0123456789abcdef";
    delete process.env.PII_ENCRYPTION_KEY_PREVIOUS;
    delete process.env.AUTH0_SECRET;
    setDenoEnvFromProcess();
    expect(await edgeMod.verifyWalletUnlockTokenEdge(mintedOnWeb, email, pinHashV1)).toBe(false);
    expect(verifyWalletUnlockToken(mintedOnWeb, email, pinHashV1)).toBe(false);

    // Individually quoted CSV ('a','b', "a","b") and outer-wrapped CSV (" 'a', 'b' ") all verify
    for (const csv of [
      "'dummy-key-alpha-0123456789','old-shared-pii-secret-key-0123456789abcdef'",
      '"dummy-key-alpha-0123456789", "old-shared-pii-secret-key-0123456789abcdef"',
      '" \'dummy-key-alpha-0123456789\', \'old-shared-pii-secret-key-0123456789abcdef\' "',
    ]) {
      process.env.PII_ENCRYPTION_KEY = "unrelated-primary-key-0123456789abcdef";
      process.env.PII_ENCRYPTION_KEY_PREVIOUS = csv;
      setDenoEnvFromProcess();
      expect(verifyWalletUnlockToken(mintedOnWeb, email, pinHashV1)).toBe(true);
      expect(await edgeMod.verifyWalletUnlockTokenEdge(mintedOnWeb, email, pinHashV1)).toBe(true);
    }
  });

  it("guards auto-upgrade writes with compare-and-swap + row-count confirmation and keeps web/mobile UI error handling accurate", () => {
    const helperSrc = fs.readFileSync(path.join(process.cwd(), "lib/security/walletPinHelper.ts"), "utf8");
    const routeSrc = fs.readFileSync(path.join(process.cwd(), "app/api/wallet/pin/route.ts"), "utf8");
    const storageSrc = fs.readFileSync(path.join(process.cwd(), "app/api/wallet/pin/pinStorageAndReset.ts"), "utf8");
    const edgeHelperSrc = fs.readFileSync(path.join(process.cwd(), "supabase/functions/_shared/walletPin.ts"), "utf8");
    const edgePinSrc = fs.readFileSync(path.join(process.cwd(), "supabase/functions/user-action/pin.ts"), "utf8");
    const webCardSrc = fs.readFileSync(path.join(process.cwd(), "components/DashboardClient/DashboardWalletCard.tsx"), "utf8");

    expect(helperSrc).toContain('.eq("wallet_pin_hash", storedPinHash.trim())');
    expect(storageSrc).toContain("expectedCurrentHash?: string");
    expect(storageSrc).toContain('select("id")');
    expect(routeSrc).toContain("upgUpdated !== false");
    expect(routeSrc).toContain("PIN_CHECK_IN_PROGRESS");
    expect(routeSrc).toContain("PIN_CONFIG_ERROR");
    expect(routeSrc).toContain("PIN_LOCKED");
    expect(routeSrc).toContain("INVALID_PIN");
    expect(edgeHelperSrc).toContain('.eq("wallet_pin_hash", directPinHash)');
    expect(edgePinSrc).toContain('.eq("wallet_pin_hash", directPinHash)');
    expect(edgePinSrc).toContain("PIN_CONFIG_ERROR");
    expect(edgePinSrc).toContain("PIN_LOCKED");
    expect(edgePinSrc).toContain("INVALID_PIN");
    expect(webCardSrc).toContain("pinSubmittingRef");
    expect(webCardSrc).toContain("Could not verify PIN right now. Please try again.");

    const mobileHookPath = "C:/Users/USER/Desktop/xea-mobile/lib/hooks/useProfileDashboard.ts";
    const mobilePayoutPath = "C:/Users/USER/Desktop/xea-mobile/components/profile/modals/RequestPayoutModal.tsx";
    const mobileSendPath = "C:/Users/USER/Desktop/xea-mobile/components/profile/modals/SendMoneyModal.tsx";
    if (fs.existsSync(mobileHookPath)) {
      const mobileHook = fs.readFileSync(mobileHookPath, "utf8");
      const mobilePayout = fs.readFileSync(mobilePayoutPath, "utf8");
      const mobileSend = fs.readFileSync(mobileSendPath, "utf8");
      expect(mobileHook).toContain("pinSubmittingRef");
      expect(mobileHook).toContain('nextState === "background"');
      expect(mobileHook).not.toContain('nextState !== "active"');
      expect(mobileHook).toContain("walletUnlockTokenRef");
      expect(mobilePayout).not.toContain("/pin|unlock|expired|attempt|locked/i");
      expect(mobileSend).not.toContain("/pin|unlock|expired|attempt|locked/i");
      expect(mobilePayout).toContain("setPinRejectedOnSwipe(false)");
      expect(mobileSend).toContain("setPinRejectedOnSwipe(false)");
    }

    const pinModalSrc = fs.readFileSync(path.join(process.cwd(), "components/DashboardClient/WalletPinModal.tsx"), "utf8");
    expect(pinModalSrc).toContain("const startIdx = clean.length >= 4 || !hasPriorDigits ? 0 : index;");
    const dashboardSrc = fs.readFileSync(path.join(process.cwd(), "components/DashboardClient/page.tsx"), "utf8");
    expect(dashboardSrc).toContain("const toggleShowBalance = useCallback(");
  });

  it("revokes tokens minted strictly before lock without falsely rejecting same-ms re-unlock tokens", async () => {
    const revEmail = "same-ms@paayh.com";
    const baseNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow - 1000);
    const oldToken = mintWalletUnlockToken(revEmail, pinHashV1)!;

    nowSpy.mockReturnValue(baseNow);
    await revokeWalletUnlockTokens(revEmail);
    const sameMsToken = mintWalletUnlockToken(revEmail, pinHashV1)!;
    nowSpy.mockRestore();

    expect(await isWalletUnlockTokenRevoked(revEmail, oldToken)).toBe(true);
    expect(await isWalletUnlockTokenRevoked(revEmail, sameMsToken)).toBe(false);
  });
});
