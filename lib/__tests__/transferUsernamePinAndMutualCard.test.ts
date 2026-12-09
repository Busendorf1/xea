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

  it("2. Transfer route, recipientResolver & edge walletHandlers use resolve_transfer_recipient RPC and escaped fallback for mixed-case / @-prefixed usernames", () => {
    const webTransferSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/payments/transfer/route.ts"),
      "utf8"
    );
    const webResolverSrc = fs.readFileSync(
      path.join(process.cwd(), "lib/payments/recipientResolver.ts"),
      "utf8"
    );
    const webResolveRouteSrc = fs.readFileSync(
      path.join(process.cwd(), "app/api/payments/resolve-recipient/route.ts"),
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

    expect(webTransferSrc).toContain("resolveTransferRecipientAccount");
    expect(webResolveRouteSrc).toContain("resolveTransferRecipientAccount");
    expect(webResolverSrc).toContain('rpc("resolve_transfer_recipient"');
    expect(webResolverSrc).toContain('.in("username", variants)');
    expect(webTransferSrc.toLowerCase()).not.toContain(".ilike(");
    expect(webResolverSrc.toLowerCase()).not.toContain(".ilike(");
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

  it("6. GET /api/payments/resolve-recipient resolves handles without leaking email and suggests email on unknown usernames", async () => {
    vi.resetModules();
    const { NextRequest } = await import("next/server");
    let lookupTarget = "";
    const cachedMap = new Map<string, any>();

    const mockDb = {
      from: vi.fn(() => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn((_col: string, val: string) => {
            lookupTarget = val;
            return b;
          }),
          in: vi.fn((_col: string, vals: string[]) => {
            lookupTarget = vals[0] || "";
            return b;
          }),
          limit: vi.fn(() => b),
          maybeSingle: vi.fn(async () => {
            if (lookupTarget === "lad") {
              return {
                data: {
                  id: "u-lad",
                  email: "lad@example.com",
                  username: "lad",
                  firstName: "Ladi",
                  lastName: "Ade",
                },
                error: null,
              };
            }
            if (lookupTarget === "vimxea@gmail.com") {
              return {
                data: {
                  id: "u-zod",
                  email: "vimxea@gmail.com",
                  username: "vimxea@gmail.com",
                  firstName: "Vim",
                  lastName: "User",
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
        };
        return b;
      }),
      rpc: vi.fn(async () => ({ data: [], error: null })),
    };

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "sender@paayh.com"),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      __esModule: true,
      default: mockDb,
      supabaseReadOnly: mockDb,
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedRecipient: vi.fn(async (k: string) => cachedMap.get(k) ?? null),
      setCachedRecipient: vi.fn(async (k: string, v: any) => {
        cachedMap.set(k, v === null ? "NOT_FOUND" : v);
      }),
    }));

    const { GET } = await import("../../app/api/payments/resolve-recipient/route");

    // 1. Valid @username -> 200 with displayName & handle, never leaking raw email
    const okReq = new NextRequest("https://paayh.com/api/payments/resolve-recipient?recipient=%40lad");
    const okRes = await GET(okReq);
    const okJson = await okRes.json();
    expect(okRes.status).toBe(200);
    expect(okJson).toEqual({
      found: true,
      inputType: "username",
      displayName: "Ladi",
      handle: "@lad",
      hasUsername: true,
    });
    expect(JSON.stringify(okJson)).not.toContain("lad@example.com");

    // 2. Non-existent username (e.g. zod16 when business_name is Zod16 but username is email) -> 404 suggesting email
    const missReq = new NextRequest("https://paayh.com/api/payments/resolve-recipient?recipient=zod16");
    const missRes = await GET(missReq);
    const missJson = await missRes.json();
    expect(missRes.status).toBe(404);
    expect(missJson.found).toBe(false);
    expect(missJson.suggestEmail).toBe(true);
    expect(missJson.error.toLowerCase()).toContain("email");

    // 3. Same user looked up by email -> 200 with hasUsername=false and handle=null
    const emailReq = new NextRequest("https://paayh.com/api/payments/resolve-recipient?recipient=vimxea%40gmail.com");
    const emailRes = await GET(emailReq);
    const emailJson = await emailRes.json();
    expect(emailRes.status).toBe(200);
    expect(emailJson).toEqual({
      found: true,
      inputType: "email",
      displayName: "Vim",
      handle: null,
      hasUsername: false,
    });

    // 4. Self-transfer -> 400
    cachedMap.set("sender@paayh.com", {
      id: "u-self",
      email: "sender@paayh.com",
      username: "sender_u",
      firstName: "Sender",
      lastName: "One",
    });
    const selfReq = new NextRequest("https://paayh.com/api/payments/resolve-recipient?recipient=sender%40paayh.com");
    const selfRes = await GET(selfReq);
    expect(selfRes.status).toBe(400);
  });

  it("7. resolveTransferRecipientAccount falls back to RPC and fallbackDbClient when direct table query errors", async () => {
    vi.resetModules();
    vi.doMock("@/lib/utils/cache", () => ({
      getCachedRecipient: vi.fn(async () => null),
      setCachedRecipient: vi.fn(async () => undefined),
    }));

    const { resolveTransferRecipientAccount } = await import("../payments/recipientResolver");

    const failingDb = {
      from: vi.fn(() => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          in: vi.fn(() => b),
          limit: vi.fn(() => b),
          maybeSingle: vi.fn(async () => ({
            data: null,
            error: { code: "PGRST116", message: "multiple rows" },
          })),
        };
        return b;
      }),
      rpc: vi.fn(async () => ({
        data: [
          {
            id: "u-rpc",
            email: "rpcuser@example.com",
            username: "RpcUser",
            firstName: "Ada",
            lastName: "Obi",
          },
        ],
        error: null,
      })),
    };

    const resUser = await resolveTransferRecipientAccount({
      dbClient: failingDb,
      rawInput: "@rpcuser",
    });
    expect(resUser.ok).toBe(true);
    if (resUser.ok) {
      expect(resUser.user.email).toBe("rpcuser@example.com");
    }

    const downReadReplica = {
      from: vi.fn(() => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          limit: vi.fn(() => b),
          maybeSingle: vi.fn(async () => ({ data: null, error: { message: "replica timeout" } })),
        };
        return b;
      }),
      rpc: vi.fn(async () => ({ data: null, error: { message: "replica timeout" } })),
    };

    const primaryDb = {
      from: vi.fn(() => {
        const b: any = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          limit: vi.fn(() => b),
          maybeSingle: vi.fn(async () => ({
            data: {
              id: "u-pri",
              email: "primary@example.com",
              username: "primary_u",
              firstName: "Chidi",
              lastName: "Okafor",
            },
            error: null,
          })),
        };
        return b;
      }),
    };

    const resEmail = await resolveTransferRecipientAccount({
      dbClient: downReadReplica,
      fallbackDbClient: primaryDb,
      rawInput: "primary@example.com",
    });
    expect(resEmail.ok).toBe(true);
    if (resEmail.ok) {
      expect(resEmail.user.email).toBe("primary@example.com");
    }
  });
});
