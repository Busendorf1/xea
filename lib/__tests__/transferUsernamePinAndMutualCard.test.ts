import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { sanitizePublicFeedItems } from "../feed/publisherProfiles";
import { transferApiSchema } from "../validationSchemas";

describe("Transfer username lookup, Wallet PIN efficiency & Mutual button hiding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("1. transferApiSchema accepts alphanumeric/underscore usernames and @-prefixed hyphen/dot handles while rejecting bare invalid emails", () => {
    expect(transferApiSchema.safeParse({ recipientEmail: "@JohnDoe", amount: 500 }).success).toBe(true);
    expect(transferApiSchema.safeParse({ recipientEmail: "john_doe", amount: 500 }).success).toBe(true);
    expect(transferApiSchema.safeParse({ recipientEmail: "@john-doe", amount: 500 }).success).toBe(true);
    expect(transferApiSchema.safeParse({ recipientEmail: "@john.doe", amount: 500 }).success).toBe(true);
    expect(transferApiSchema.safeParse({ recipientEmail: "john@example.com", amount: 500 }).success).toBe(true);
    expect(transferApiSchema.safeParse({ recipientEmail: "not-an-email", amount: 500 }).success).toBe(false);
    expect(transferApiSchema.safeParse({ recipientEmail: "invalid-email", amount: 500 }).success).toBe(false);
    expect(transferApiSchema.safeParse({ recipientEmail: "@a", amount: 500 }).success).toBe(false);
    expect(transferApiSchema.safeParse({ recipientEmail: "bad user!", amount: 500 }).success).toBe(false);
  });

  it("2. Transfer route & edge walletHandlers use resolve_transfer_recipient RPC and escaped fallback for mixed-case / @-prefixed usernames", () => {
    const webTransferSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/payments/transfer/route.ts"),
      "utf8"
    );
    const edgeTransferSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/payments-action/walletHandlers.ts"),
      "utf8"
    );
    const migrationSrc = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261207010000_resolve_transfer_recipient_rpc.sql"),
      "utf8"
    );

    expect(webTransferSrc).toContain('rpc("resolve_transfer_recipient"');
    expect(webTransferSrc).toContain('.in("username", variants)');
    expect(webTransferSrc.toLowerCase()).not.toContain(".ilike(");
    expect(edgeTransferSrc).toContain('rpc("resolve_transfer_recipient"');
    expect(edgeTransferSrc).toContain('.in("username", variants)');
    expect(edgeTransferSrc.toLowerCase()).not.toContain(".ilike(");
    expect(migrationSrc).toContain("idx_users_lower_username");
    expect(migrationSrc).toContain("WHERE lower(u.username) IN (v_clean, '@' || v_clean)");
    expect(migrationSrc).toContain("GRANT EXECUTE ON FUNCTION public.resolve_transfer_recipient(TEXT) TO service_role");
  });

  it("3. sanitizePublicFeedItems hides display_mutual_button and sets is_mutual=true for both viewerMutuals and mutual_targets", () => {
    const rawAds: Array<Record<string, any>> = [
      {
        id: "ad-mutual-list",
        user_email: "AdvertiserA@example.com",
        display_mutual_button: true,
        mutual_targets: [],
      },
      {
        id: "ad-mutual-target",
        user_email: "advertiserb@example.com",
        display_mutual_button: true,
        mutual_targets: ["viewer@example.com"],
      },
      {
        id: "ad-non-mutual",
        user_email: "stranger@example.com",
        display_mutual_button: true,
        mutual_targets: [],
      },
    ];

    const { items } = sanitizePublicFeedItems(rawAds, {}, {
      viewerEmail: "viewer@example.com",
      viewerMutuals: ["advertisera@example.com"],
    });

    const ad1 = items.find((a) => a.id === "ad-mutual-list")!;
    const ad2 = items.find((a) => a.id === "ad-mutual-target")!;
    const ad3 = items.find((a) => a.id === "ad-non-mutual")!;

    expect(ad1.is_mutual).toBe(true);
    expect(ad1.display_mutual_button).toBe(false);

    expect(ad2.is_mutual_target).toBe(true);
    expect(ad2.is_mutual).toBe(true);
    expect(ad2.display_mutual_button).toBe(false);

    expect(ad3.is_mutual).toBe(false);
    expect(ad3.display_mutual_button).toBe(true);
  });

  it("4. Web & Edge Wallet PIN handlers parallelize precheck + user read and avoid redundant clean-verify DB writes while preserving lockout checks", () => {
    const webPinRoute = fs.readFileSync(
      path.join(process.cwd(), "app/api/wallet/pin/route.ts"),
      "utf8"
    );
    const edgePinRoute = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/user-action/pin.ts"),
      "utf8"
    );
    const edgeSharedPin = fs.readFileSync(
      path.join(process.cwd(), "supabase/functions/_shared/walletPin.ts"),
      "utf8"
    );

    expect(webPinRoute).toContain("Promise.all([\n      precheckPinBucketsPipelined");
    expect(webPinRoute).toContain("if (hasPendingPinFailures)");
    expect(edgePinRoute).toContain("computeLockoutFromUserRow");
    expect(edgePinRoute).toContain("if (lock.hasPendingFailures)");
    expect(edgeSharedPin).toContain("wallet_pin_failed_attempts, wallet_pin_locked_until");
    expect(edgeSharedPin).toContain("if (hasPendingFailures)");
  });

  it("5. Web ad card hides Mutual+ button whenever isAlreadyMutual or isMutualTarget is true", () => {
    const derivedMeta = fs.readFileSync(
      path.join(process.cwd(), "components/ui/ad-card/useAdCardDerivedMeta.ts"),
      "utf8"
    );
    const stagesView = fs.readFileSync(
      path.join(process.cwd(), "components/ui/ad-card/AdInteractionStagesView.tsx"),
      "utf8"
    );

    expect(derivedMeta).toContain("if (mutualEventMatched || ad.is_mutual === true || isMutualTarget) return true;");
    expect(stagesView).toContain("ad.display_mutual_button !== false && !isAlreadyMutual && !isMutualTarget");
  });
});
