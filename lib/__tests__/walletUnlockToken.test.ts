import { describe, it, expect, beforeAll, vi } from "vitest";
import {
  mintWalletUnlockToken,
  verifyWalletUnlockToken,
  verifyTransactionPin,
  WALLET_UNLOCK_TOKEN_PREFIX,
} from "../security/walletPinHelper";

describe("CNSA 2.0 walletUnlockToken (zero-PIN-in-RAM)", () => {
  const email = "alice@paayh.com";
  const pinHashV1 = "pin:v2:salt123:abcdef0123456789abcdef0123456789";
  const pinHashV2 = "pin:v2:salt456:9876543210fedcba9876543210fedcba";

  beforeAll(() => {
    if (!process.env.PII_ENCRYPTION_KEY && !process.env.EARN_TOKEN_SECRET && !process.env.AUTH0_SECRET) {
      process.env.PII_ENCRYPTION_KEY = "test-cnsa-master-key-for-wallet-unlock-token-unit-test";
    }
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
});
