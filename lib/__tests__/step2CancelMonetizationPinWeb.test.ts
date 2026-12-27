import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import {
  postCancelMonetization,
  isMonetizeCancelPinError,
  shouldClearCancelPin,
} from "@/components/Monetize/monetizeActions";

const repoRoot = path.resolve(__dirname, "../..");

describe("Step 2 Web: Cancel Monetization PIN flow", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("sends pin or walletUnlockToken cleanly without blank fields", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    global.fetch = fetchSpy as unknown as typeof fetch;

    const r1 = await postCancelMonetization({
      confirmEmail: "alice@paayh.com",
      pin: " 4829 ",
    });
    expect(r1).toEqual({ ok: true });
    const sent1 = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(sent1).toEqual({ confirmEmail: "alice@paayh.com", pin: "4829" });

    const r2 = await postCancelMonetization({
      holdConfirmed: true,
      walletUnlockToken: "wut:v1:9999999999999:" + "a".repeat(96),
      pin: "   ",
    });
    expect(r2).toEqual({ ok: true });
    const sent2 = JSON.parse(fetchSpy.mock.calls[1][1].body);
    expect(sent2).toEqual({
      holdConfirmed: true,
      walletUnlockToken: "wut:v1:9999999999999:" + "a".repeat(96),
    });
    expect("pin" in sent2).toBe(false);
  });

  it("preserves structured PIN error metadata and normalizes attemptsRemaining / attemptsLeft", async () => {
    const cases: Array<{
      label: string;
      status: number;
      body: Record<string, unknown>;
      expectCode?: string;
      expectAttempts?: number;
      expectRetryAfter?: number;
      expectPinErr: boolean;
      expectClearPin: boolean;
      expectContains: string;
      expectNotContains?: string;
    }> = [
      {
        label: "401 INVALID_PIN with attemptsRemaining (Web)",
        status: 401,
        body: {
          error: "Incorrect 4-digit Wallet PIN (3 attempts remaining).",
          code: "INVALID_PIN",
          attemptsRemaining: 3,
        },
        expectCode: "INVALID_PIN",
        expectAttempts: 3,
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "3 attempts remaining",
      },
      {
        label: "401 INVALID_PIN with attemptsLeft (Edge parity) & generic Unauthorized text",
        status: 401,
        body: {
          error: "Unauthorized",
          code: "INVALID_PIN",
          attemptsLeft: 2,
        },
        expectCode: "INVALID_PIN",
        expectAttempts: 2,
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "2 attempts remaining",
        expectNotContains: "Session expired",
      },
      {
        label: "401 PIN_UNLOCK_EXPIRED",
        status: 401,
        body: {
          error: "Wallet unlock expired. Please enter your 4-digit Wallet PIN.",
          code: "PIN_UNLOCK_EXPIRED",
        },
        expectCode: "PIN_UNLOCK_EXPIRED",
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "Wallet unlock expired",
      },
      {
        label: "401 PIN_MISMATCH",
        status: 401,
        body: { error: "PIN mismatch", code: "PIN_MISMATCH" },
        expectCode: "PIN_MISMATCH",
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "PIN mismatch",
      },
      {
        label: "403 PIN_NOT_SET uses monetization copy (not wallet payment copy)",
        status: 403,
        body: {
          error: "Wallet PIN is not set. Please set up your 4-digit Wallet PIN before making transactions.",
          code: "PIN_NOT_SET",
        },
        expectCode: "PIN_NOT_SET",
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "cancel monetization",
        expectNotContains: "paying from Wallet Balance",
      },
      {
        label: "403 PIN_RESET_REQUIRED",
        status: 403,
        body: {
          error: "Please reset your Wallet PIN to continue.",
          code: "PIN_RESET_REQUIRED",
        },
        expectCode: "PIN_RESET_REQUIRED",
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "reset your Wallet PIN",
      },
      {
        label: "403 SECURITY_HOLD",
        status: 403,
        body: {
          error: "24-hour security hold is active.",
          code: "SECURITY_HOLD",
        },
        expectCode: "SECURITY_HOLD",
        expectPinErr: true,
        expectClearPin: false,
        expectContains: "security hold",
      },
      {
        label: "429 PIN_LOCKED with retryAfter",
        status: 429,
        body: {
          error: "Too many wrong PIN attempts. Wallet locked for 45 minutes.",
          code: "PIN_LOCKED",
          retryAfter: 2700,
        },
        expectCode: "PIN_LOCKED",
        expectRetryAfter: 2700,
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "45 minutes",
      },
      {
        label: "429 PIN_CHECK_IN_PROGRESS keeps PIN for retry",
        status: 429,
        body: {
          error: "PIN check in progress. Try again.",
          code: "PIN_CHECK_IN_PROGRESS",
        },
        expectCode: "PIN_CHECK_IN_PROGRESS",
        expectPinErr: true,
        expectClearPin: false,
        expectContains: "PIN check in progress",
      },
      {
        label: "400 missing PIN without code",
        status: 400,
        body: {
          error: "4-digit Wallet PIN is required to authorize this transaction.",
        },
        expectPinErr: true,
        expectClearPin: false,
        expectContains: "4-digit Wallet PIN",
      },
      {
        label: "503 PIN_SERVICE_UNAVAILABLE keeps PIN and surfaces message",
        status: 503,
        body: {
          error: "Wallet PIN verification is temporarily unavailable. Please try again in a moment.",
          code: "PIN_SERVICE_UNAVAILABLE",
        },
        expectCode: "PIN_SERVICE_UNAVAILABLE",
        expectPinErr: true,
        expectClearPin: false,
        expectContains: "temporarily unavailable",
      },
      {
        label: "500 non-PIN error hides raw server details",
        status: 500,
        body: { error: "postgres constraint violation secret_col" },
        expectPinErr: false,
        expectClearPin: false,
        expectContains: "Something went wrong",
        expectNotContains: "secret_col",
      },
      {
        label: "400 confirmation error is not misclassified as PIN error",
        status: 400,
        body: {
          error: "Confirmation required. Type DEACTIVATE, confirm your email, or hold to confirm cancellation.",
        },
        expectPinErr: false,
        expectClearPin: false,
        expectContains: "Confirmation required",
      },
      {
        label: "401 with code in error field (PIN_UNLOCK_EXPIRED, no data.code)",
        status: 401,
        body: { error: "PIN_UNLOCK_EXPIRED" },
        expectCode: "PIN_UNLOCK_EXPIRED",
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "Wallet unlock expired",
      },
      {
        label: "401 PIN_INVALID with generic Unauthorized text",
        status: 401,
        body: { error: "Unauthorized", code: "PIN_INVALID" },
        expectCode: "PIN_INVALID",
        expectPinErr: true,
        expectClearPin: true,
        expectContains: "Incorrect 4-digit Wallet PIN",
        expectNotContains: "Session expired",
      },
      {
        label: "503 PIN_SERVICE_UNAVAILABLE with generic 'Service unavailable' text keeps clear PIN message",
        status: 503,
        body: { error: "Service unavailable", code: "PIN_SERVICE_UNAVAILABLE" },
        expectCode: "PIN_SERVICE_UNAVAILABLE",
        expectPinErr: true,
        expectClearPin: false,
        expectContains: "temporarily unavailable",
      },
    ];

    for (const c of cases) {
      global.fetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify(c.body), {
          status: c.status,
          headers: { "Content-Type": "application/json" },
        })
      ) as unknown as typeof fetch;

      const res = await postCancelMonetization({ confirmEmail: "a@b.com", pin: "9999" });
      expect(res.ok, c.label).toBe(false);
      if (res.ok) continue;
      expect(res.status, c.label).toBe(c.status);
      if (c.expectCode) expect(res.code, c.label).toBe(c.expectCode);
      if (c.expectAttempts !== undefined) {
        expect(res.attemptsRemaining, c.label).toBe(c.expectAttempts);
      }
      if (c.expectRetryAfter !== undefined) {
        expect(res.retryAfter, c.label).toBe(c.expectRetryAfter);
      }
      expect(res.error.toLowerCase(), c.label).toContain(c.expectContains.toLowerCase());
      if (c.expectNotContains) {
        expect(res.error, c.label).not.toContain(c.expectNotContains);
      }
      expect(isMonetizeCancelPinError(res), c.label).toBe(c.expectPinErr);
      expect(shouldClearCancelPin(res), c.label).toBe(c.expectClearPin);
    }
  });

  it("handles non-JSON error responses and network throws without crashing", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response("<html>Bad Gateway</html>", { status: 502 })
    ) as unknown as typeof fetch;
    const r502 = await postCancelMonetization({ holdConfirmed: true, pin: "4829" });
    expect(r502.ok).toBe(false);
    if (!r502.ok) {
      expect(r502.status).toBe(502);
      expect(r502.error).toBe("Something went wrong, please try again.");
    }

    global.fetch = vi.fn().mockRejectedValue(new TypeError("Failed to fetch")) as unknown as typeof fetch;
    const rNet = await postCancelMonetization({ holdConfirmed: true, pin: "4829" });
    expect(rNet.ok).toBe(false);
    if (!rNet.ok) {
      expect(rNet.error).toBe("Something went wrong, please try again.");
    }
  });

  it("Web UI components wire WalletPinField, guard hold/confirm, clear PIN, and fix persistCache clicksCount: 0 reset", () => {
    const pageSrc = fs.readFileSync(path.join(repoRoot, "components/Monetize/page.tsx"), "utf8");
    const subSrc = fs.readFileSync(
      path.join(repoRoot, "components/Monetize/MonetizeSubcomponents.tsx"),
      "utf8"
    );
    const fieldSrc = fs.readFileSync(
      path.join(repoRoot, "components/ui/WalletPinField.tsx"),
      "utf8"
    );

    // WalletPinField supports monetization-specific setup copy, server PIN_NOT_SET override,
    // renders setup success notice after switching back to PIN input, shows error in setup card,
    // and disables reset controls when parent disables the field
    expect(fieldSrc).toContain("setupSubtitle");
    expect(fieldSrc).toContain("setupSuccessText");
    expect(fieldSrc).toContain("setupCompletedNotice");
    expect(fieldSrc).toContain("{error && !setupMsg && (");
    expect(fieldSrc).toContain("disabled={disabled || resetBusy}");
    expect(fieldSrc).toContain("hasPinOverride");
    expect(fieldSrc).toContain("onSetupSuccess");
    expect(fieldSrc).toContain("if (typeof hasPinOverride === \"boolean\") return;");

    // MonetizeCancelModal embeds WalletPinField, gates Hold and Confirm on 4-digit PIN, and cancels hold on touchCancel/blur
    expect(subSrc).toContain("<WalletPinField");
    expect(subSrc).toContain("const hasValidPin = /^\\d{4}$/.test(pinInput.trim());");
    expect(subSrc).toContain("disabled={isSubmittingCancel || !hasValidPin}");
    expect(subSrc).toContain("disabled={isSubmittingCancel || !confirmEmailInput.trim() || !hasValidPin}");
    expect(subSrc).toContain("onTouchCancel={cancelHold}");
    expect(subSrc).toContain("onBlur={cancelHold}");
    expect(subSrc).toContain("pin: pinInput.trim()");

    // Monetize/page.tsx locks hasPinOverride=true after setup, removes unused clicksRemaining state,
    // resets clicksCount & refs to 0 on cancel, passes allowReset: true, and clears PIN
    const cancelBlockStart = pageSrc.indexOf("const executeCancel = async");
    const resumeBlockStart = pageSrc.indexOf("const handleResumeMonetization = async");
    expect(cancelBlockStart).toBeGreaterThan(-1);
    expect(resumeBlockStart).toBeGreaterThan(cancelBlockStart);
    const cancelBlock = pageSrc.slice(cancelBlockStart, resumeBlockStart);

    expect(pageSrc).toContain("setHasPinOverride(true);");
    expect(pageSrc).not.toContain("const [clicksRemaining, setClicksRemaining]");
    expect(cancelBlock).toContain("clicksCountRef.current = 0;");
    expect(cancelBlock).toContain("attentionScoreRef.current = 0.1;");
    expect(cancelBlock).toContain("setClicksCount(0);");
    expect(cancelBlock).toContain("clicksCount: 0,");
    expect(cancelBlock).not.toContain("clicksCount: clicksCountRef.current");
    expect(cancelBlock).toContain("void fetchStatus({ force: true, allowReset: true });");
    expect(cancelBlock).toContain("shouldClearCancelPin(result)");
    expect(cancelBlock).toContain("setHasPinOverride(false)");
    expect(cancelBlock).toContain("cancelInFlightRef.current");
    expect(pageSrc).not.toMatch(/localStorage.*pin|sessionStorage.*pin/i);
  });
});
