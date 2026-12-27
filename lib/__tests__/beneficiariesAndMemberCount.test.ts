import { describe, it, expect, vi, beforeEach } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import {
  aggregateTransferBeneficiaries,
  extractUniqueRecipientEmails,
  type RawTransferPaymentRow,
} from "../payments/beneficiariesHelper";

function readJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) return null;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.length) return null;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.length) return null;
    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      if (offset + 7 > buf.length) return null;
      return {
        height: buf.readUInt16BE(offset + 3),
        width: buf.readUInt16BE(offset + 5),
      };
    }
    offset += segLen;
  }
  return null;
}

const root = process.cwd();
const readRepoFile = (relPath: string) => fs.readFileSync(path.join(root, relPath), "utf8");

describe("Beneficiaries Aggregation, APIs, and Real-Time Member Counter", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("1. aggregateTransferBeneficiaries groups transfers, computes totals, deduplicates, excludes failed/self/inbound, and enriches safely", () => {
    const rows: RawTransferPaymentRow[] = [
      {
        id: "1",
        reference: "trf_1",
        amount: 2500,
        status: "success",
        type: "transfer_sent",
        description: "Sent money to @alex",
        metadata: {
          recipient_email: "alex@example.com",
          recipient_username: "@alex",
          transfer_type: "outbound",
        },
        created_at: "2026-12-10T10:00:00Z",
      },
      // Duplicate reference should be skipped
      {
        id: "1_dup",
        reference: "trf_1",
        amount: 2500,
        status: "success",
        type: "transfer_sent",
        description: "Sent money to @alex",
        metadata: {
          recipient_email: "alex@example.com",
          recipient_username: "@alex",
        },
        created_at: "2026-12-10T10:00:00Z",
      },
      // Second newer transfer to Alex via legacy handle-only row
      {
        id: "2",
        reference: "trf_2",
        amount: 1500.5,
        status: "success",
        type: "transfer_sent",
        description: "Sent money to @alex",
        metadata: { recipient_username: "alex" },
        created_at: "2026-12-12T15:30:00Z",
      },
      // Failed transfer must be excluded
      {
        id: "3",
        reference: "trf_failed",
        amount: 9999,
        status: "failed",
        type: "transfer_sent",
        description: "Sent money to @alex",
        metadata: { recipient_email: "alex@example.com" },
        created_at: "2026-12-12T16:00:00Z",
      },
      // Inbound transfer must be excluded
      {
        id: "4",
        reference: "trf_in_1",
        amount: 5000,
        status: "success",
        type: "transfer_received",
        description: "Received money from @sam",
        metadata: { sender_email: "sam@example.com", transfer_type: "inbound" },
        created_at: "2026-12-12T18:00:00Z",
      },
      // Self transfer defensively excluded
      {
        id: "5",
        reference: "trf_self",
        amount: 500,
        status: "success",
        type: "transfer_sent",
        description: "Sent money to @me",
        metadata: { recipient_email: "sender@paayh.com" },
        created_at: "2026-12-12T19:00:00Z",
      },
      // Recipient without username (email-only account)
      {
        id: "6",
        reference: "trf_noname",
        amount: 750,
        status: "success",
        type: "transfer_sent",
        description: "Sent money to noname@example.com",
        metadata: { recipient_email: "noname@example.com" },
        created_at: "2026-12-11T09:00:00Z",
      },
    ];

    const emails = extractUniqueRecipientEmails(rows, "sender@paayh.com");
    expect(emails).toEqual(["alex@example.com", "noname@example.com"]);

    const profiles = new Map([
      [
        "alex@example.com",
        {
          id: "u1",
          email: "alex@example.com",
          username: "alex",
          firstName: "Alex",
          profileImage: "https://cdn.paayh.com/alex.png",
        },
      ],
      [
        "noname@example.com",
        {
          id: "u2",
          email: "noname@example.com",
          username: null,
          firstName: "ENC:v1:corrupted_ciphertext",
          profileImage: null,
        },
      ],
    ]);

    const result = aggregateTransferBeneficiaries({
      rows,
      profilesByEmail: profiles,
      senderEmail: "sender@paayh.com",
    });

    expect(result.totalBeneficiaries).toBe(2);
    expect(result.totalTransfers).toBe(3);

    // Most recently sent first -> Alex then noname
    const alex = result.beneficiaries[0];
    expect(alex.displayName).toBe("Alex");
    expect(alex.handle).toBe("@alex");
    expect(alex.recipientInput).toBe("@alex");
    expect(alex.avatarUrl).toBe("https://cdn.paayh.com/alex.png");
    expect(alex.transferCount).toBe(2);
    expect(alex.totalAmountSent).toBe(4000.5);
    expect(alex.lastAmountSent).toBe(1500.5);
    expect(alex.history).toHaveLength(2);
    expect(alex.history[0].reference).toBe("trf_2");
    expect(alex.history[1].reference).toBe("trf_1");

    // Undecryptable ENC:v1: firstName and raw email must never leak
    const noname = result.beneficiaries[1];
    expect(noname.displayName).toBe("Verified Paayh User");
    expect(noname.displayName).not.toContain("ENC:v1:");
    expect(noname.recipientInput).toBe("n***@example.com");
    expect(noname.id).toBe(
      `email:${crypto.createHash("sha256").update("noname@example.com").digest("hex").slice(0, 16)}`
    );
    expect(JSON.stringify(noname)).not.toContain("noname@example.com");
    expect(noname.transferCount).toBe(1);
    expect(noname.totalAmountSent).toBe(750);
  });

  it("2. aggregateTransferBeneficiaries handles empty input cleanly", () => {
    const result = aggregateTransferBeneficiaries({
      rows: [],
      senderEmail: "sender@paayh.com",
    });
    expect(result).toEqual({
      beneficiaries: [],
      totalBeneficiaries: 0,
      totalTransfers: 0,
    });
  });

  it("3. GET /api/payments/beneficiaries enforces auth and returns enriched beneficiaries", async () => {
    let authedEmail: string | null = null;
    const redisStore = new Map<string, string>();

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => authedEmail),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          redisStore.set(k, v);
          return "OK";
        }),
      },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {
        from: (table: string) => {
          if (table === "payments") {
            return {
              select: () => ({
                eq: () => ({
                  eq: () => ({
                    order: () => ({
                      limit: async () => ({
                        data: [
                          {
                            id: "p1",
                            reference: "trf_live_1",
                            amount: 1200,
                            status: "success",
                            type: "transfer_sent",
                            description: "Sent money to @ada",
                            metadata: {
                              recipient_email: "ada@paayh.com",
                              recipient_username: "@ada",
                            },
                            created_at: "2026-12-13T10:00:00Z",
                          },
                        ],
                        error: null,
                      }),
                    }),
                  }),
                }),
              }),
            };
          }
          return {
            select: () => ({
              in: async () => ({
                data: [
                  {
                    id: "u_ada",
                    email: "ada@paayh.com",
                    username: "ada",
                    firstName: "Ada",
                    profileImage: null,
                  },
                ],
                error: null,
              }),
            }),
          };
        },
      },
    }));

    const { GET } = await import("../../app/api/payments/beneficiaries/route");

    const unauthRes = await GET(new NextRequest("https://paayh.com/api/payments/beneficiaries"));
    expect(unauthRes.status).toBe(401);

    authedEmail = "sender@paayh.com";
    const res1 = await GET(new NextRequest("https://paayh.com/api/payments/beneficiaries"));
    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-Cache")).toBe("MISS");
    const json1 = await res1.json();
    expect(json1.beneficiaries).toHaveLength(1);
    expect(json1.beneficiaries[0].displayName).toBe("Ada");
    expect(json1.beneficiaries[0].handle).toBe("@ada");
    expect(json1.beneficiaries[0].totalAmountSent).toBe(1200);

    // Second call hits Redis cache
    const res2 = await GET(new NextRequest("https://paayh.com/api/payments/beneficiaries"));
    expect(res2.headers.get("X-Cache")).toBe("HIT");

    // refresh=true bypasses Redis cache
    const res3 = await GET(
      new NextRequest("https://paayh.com/api/payments/beneficiaries?refresh=true")
    );
    expect(res3.headers.get("X-Cache")).toBe("MISS");
  });

  it("4. GET /api/public/member-count reads real count via O(1) RPC, falls back cleanly, and bypasses cache on fresh=1", async () => {
    const redisStore = new Map<string, string>();
    let rpcMode: "ok" | "missing" = "ok";
    let currentDbCount = 18406;

    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          redisStore.set(k, v);
          return "OK";
        }),
      },
    }));
    vi.doMock("@/lib/utils/dbAdmin", () => ({
      supabaseReadOnly: {
        rpc: vi.fn(async () => {
          if (rpcMode === "missing") {
            return { data: null, error: { code: "42883", message: "function does not exist" } };
          }
          return {
            data: { member_count: currentDbCount, updated_at: "2026-12-13T12:00:00Z" },
            error: null,
          };
        }),
        from: () => ({
          select: (_col: string, opts: { count?: string; head?: boolean }) => {
            if (opts?.count === "estimated") {
              return Promise.resolve({ count: 420, error: null });
            }
            return Promise.resolve({ count: 425, error: null });
          },
        }),
      },
    }));

    const { GET } = await import("../../app/api/public/member-count/route");

    const res1 = await GET(new NextRequest("https://paayh.com/api/public/member-count"));
    expect(res1.status).toBe(200);
    expect(res1.headers.get("Cache-Control")).toContain("no-store");
    const body1 = await res1.json();
    expect(body1.count).toBe(18406);
    expect(body1.formatted).toBe("18,406");

    // Simulate new members signing up -> ?fresh=1 returns updated live count immediately
    currentDbCount = 18411;
    const resFresh = await GET(
      new NextRequest("https://paayh.com/api/public/member-count?fresh=1")
    );
    const bodyFresh = await resFresh.json();
    expect(bodyFresh.count).toBe(18411);
    expect(bodyFresh.formatted).toBe("18,411");

    // Fallback when RPC is not migrated yet -> uses exact count when estimated < 50k
    rpcMode = "missing";
    const resFallback = await GET(
      new NextRequest("https://paayh.com/api/public/member-count?fresh=1")
    );
    const bodyFallback = await resFallback.json();
    expect(bodyFallback.count).toBe(425);
    expect(bodyFallback.formatted).toBe("425");
  });

  it("5. Middleware bypasses Auth0 for /api/public/member-count and web UI components wire MemberCountBadge & Beneficiaries", async () => {
    const middlewareSrc = readRepoFile("middleware.ts");
    expect(middlewareSrc).toContain('pathname.startsWith("/api/public/")');

    // Verify all 3 AI-generated JPG assets exist, are distinct 160x160 JPEGs, and old SVGs are removed
    const seenHashes = new Set<string>();
    for (const file of ["member-1.jpg", "member-2.jpg", "member-3.jpg"]) {
      const fullPath = path.join(root, "public/images/members", file);
      expect(fs.existsSync(fullPath), `Missing ${file}`).toBe(true);
      const buf = fs.readFileSync(fullPath);
      expect(buf.length, `${file} should be a compact optimized JPEG`).toBeGreaterThan(500);
      expect(buf.length, `${file} should stay well under 50KB`).toBeLessThan(50 * 1024);
      expect(buf[0]).toBe(0xff);
      expect(buf[1]).toBe(0xd8);
      expect(buf[2]).toBe(0xff);
      const dims = readJpegDimensions(buf);
      expect(dims, `${file} must have valid JPEG SOF dimensions`).toEqual({ width: 160, height: 160 });
      seenHashes.add(crypto.createHash("sha256").update(buf).digest("hex"));
    }
    expect(seenHashes.size, "All 3 AI-generated member JPG emblems must be distinct").toBe(3);
    for (const oldSvg of ["member-1.svg", "member-2.svg", "member-3.svg"]) {
      const oldPath = path.join(root, "public/images/members", oldSvg);
      expect(fs.existsSync(oldPath), `Stale SVG ${oldSvg} should be deleted`).toBe(false);
    }

    const badgeSrc = readRepoFile("components/ui/MemberCountBadge/MemberCountBadge.tsx");
    expect(badgeSrc).toContain("/api/public/member-count?fresh=1");
    expect(badgeSrc).toContain('import Image from "next/image"');
    expect(badgeSrc).toContain("unoptimized");
    expect(badgeSrc).toContain("/images/members/member-1.jpg");
    expect(badgeSrc).toContain("/images/members/member-2.jpg");
    expect(badgeSrc).toContain("/images/members/member-3.jpg");
    expect(badgeSrc).not.toContain("/images/members/member-1.svg");
    expect(badgeSrc).not.toContain("/images/members/member-2.svg");
    expect(badgeSrc).not.toContain("/images/members/member-3.svg");
    expect(badgeSrc).toContain("Join ");
    expect(badgeSrc).toContain("+</strong> members");
    expect(badgeSrc).toContain("visibilitychange");

    const { formatMemberCountText } = await import(
      "../../components/ui/MemberCountBadge/MemberCountBadge"
    );
    expect(formatMemberCountText(18406)).toBe("Join 18,406+ members");
    expect(formatMemberCountText(0)).toBe("Join 0+ members");

    const badgeCss = readRepoFile("components/ui/MemberCountBadge/MemberCountBadge.module.css");
    expect(badgeCss).toContain("object-fit: cover");
    expect(badgeCss).toContain("background-clip: padding-box");
    expect(badgeCss).toContain("flex-shrink: 0");
    expect(badgeCss).toContain("background-color: #121214");

    const signInSrc = readRepoFile("components/ui/SignInModal/SignInModal.tsx");
    expect(signInSrc).toContain("MemberCountBadge");

    const conciergeSrc = readRepoFile("components/ModalLanding/ConciergeModal.tsx");
    expect(conciergeSrc).toContain("MemberCountBadge");

    const frontTextSrc = readRepoFile("components/FrontText/page.tsx");
    expect(frontTextSrc).toContain("MemberCountBadge");

    const sendMoneySrc = readRepoFile("components/DashboardClient/SendMoneyModal.tsx");
    expect(sendMoneySrc).toContain("/api/payments/beneficiaries");
    expect(sendMoneySrc).toContain("Beneficiaries");
    expect(sendMoneySrc).toContain("Transfer History");
    expect(sendMoneySrc).toContain("Send Again");
    expect(sendMoneySrc).toContain("Repeat");

    const migrationSql = readRepoFile(
      "supabase/migrations/20261213150000_realtime_member_count_and_beneficiaries_idx.sql"
    );
    expect(migrationSql).toContain("CREATE TABLE IF NOT EXISTS public.platform_member_counter");
    expect(migrationSql).toContain("CREATE TRIGGER trg_users_maintain_member_counter");
    expect(migrationSql).toContain("CREATE OR REPLACE FUNCTION public.get_public_member_count()");
    expect(migrationSql).toContain("idx_payments_sender_transfers_sent");
    expect(migrationSql).not.toContain("CREATE INDEX CONCURRENTLY");
    expect(migrationSql).toContain("read_only_sql_transaction");

    // Static member emblem images bypass Auth0 middleware
    expect(middlewareSrc).toContain('pathname.startsWith("/images/")');

    // Logout preserves last-seen member counter so return-after-logout animates growth
    const clientLogoutSrc = readRepoFile("lib/utils/clientLogout.ts");
    expect(clientLogoutSrc).toContain("paayh_last_member_count_v1");

    // Web dashboard auto-provisioning invalidates member count cache
    const dashProvisionSrc = readRepoFile("lib/dashboard/dashboardAccountAndProfile.ts");
    expect(dashProvisionSrc).toContain("public:member_count:v1");

    // SendMoneyModal lookup effect must never depend on recipientLookup.status/key (prevents infinite loop)
    expect(sendMoneySrc).toContain("skipLookupKeyRef");
    expect(sendMoneySrc).not.toMatch(/recipientLookup\.status,\s*\n\s*\]\)/);
  });

  it("6. aggregateTransferBeneficiaries blocks synthetic email-prefix handles and merges historical handle-only rows after username change", () => {
    const rows: RawTransferPaymentRow[] = [
      // Recipient without username: execute_p2p_transfer_atomic wrote synthetic "@john.doe"
      {
        id: "syn1",
        reference: "trf_syn_1",
        amount: 1000,
        status: "success",
        type: "transfer_sent",
        description: "Sent money to @john.doe",
        metadata: {
          recipient_email: "john.doe@gmail.com",
          recipient_username: "@john.doe",
          transfer_type: "outbound",
        },
        created_at: "2026-12-13T08:00:00Z",
      },
      // Recipient who later changed username from @oldalex to @newalex
      {
        id: "chg1",
        reference: "trf_chg_1",
        amount: 2000,
        status: "success",
        type: "transfer_sent",
        description: "Sent money to @oldalex",
        metadata: {
          recipient_email: "alex@paayh.com",
          recipient_username: "@oldalex",
          transfer_type: "outbound",
        },
        created_at: "2026-12-12T10:00:00Z",
      },
      // Legacy handle-only row referencing the old username
      {
        id: "chg2",
        reference: "trf_chg_2",
        amount: 500,
        status: "success",
        type: "transfer_sent",
        description: "Sent money to @oldalex",
        metadata: {
          recipient_username: "@oldalex",
          transfer_type: "outbound",
        },
        created_at: "2026-12-11T10:00:00Z",
      },
    ];

    const profiles = new Map([
      [
        "john.doe@gmail.com",
        {
          id: "u_john",
          email: "john.doe@gmail.com",
          username: null,
          firstName: "John",
          profileImage: null,
        },
      ],
      [
        "alex@paayh.com",
        {
          id: "u_alex",
          email: "alex@paayh.com",
          username: "newalex",
          firstName: "Alex",
          profileImage: null,
        },
      ],
    ]);

    const resWithProfiles = aggregateTransferBeneficiaries({
      rows,
      profilesByEmail: profiles,
      senderEmail: "me@paayh.com",
    });

    expect(resWithProfiles.totalBeneficiaries).toBe(2);
    expect(resWithProfiles.totalTransfers).toBe(3);

    const johnHashId = `email:${crypto.createHash("sha256").update("john.doe@gmail.com").digest("hex").slice(0, 16)}`;
    const alexHashId = `email:${crypto.createHash("sha256").update("alex@paayh.com").digest("hex").slice(0, 16)}`;

    const john = resWithProfiles.beneficiaries.find((b) => b.id === johnHashId)!;
    expect(john.displayName).toBe("John");
    expect(john.handle).toBeNull();
    expect(john.recipientInput).toBe("j***@gmail.com");
    expect(JSON.stringify(john)).not.toContain("john.doe@gmail.com");

    const alex = resWithProfiles.beneficiaries.find((b) => b.id === alexHashId)!;
    expect(alex.displayName).toBe("Alex");
    expect(alex.handle).toBe("@newalex");
    expect(alex.recipientInput).toBe("@newalex");
    expect(alex.transferCount).toBe(2);
    expect(alex.totalAmountSent).toBe(2500);

    // Without live profiles (e.g. profile query failed), synthetic @john.doe and raw email must still be suppressed
    const resWithoutProfiles = aggregateTransferBeneficiaries({
      rows: [rows[0]],
      senderEmail: "me@paayh.com",
    });
    expect(resWithoutProfiles.beneficiaries[0].handle).toBeNull();
    expect(resWithoutProfiles.beneficiaries[0].recipientInput).toBe("j***@gmail.com");
    expect(JSON.stringify(resWithoutProfiles.beneficiaries[0])).not.toContain("john.doe@gmail.com");
    expect(resWithoutProfiles.beneficiaries[0].displayName).toBe("Verified Paayh User");
  });

  it("7. Beneficiary avatars normalize HTTPS/relative URLs, pass gender, and web SendMoneyModal uses Avatar + bidirectional swipe carousel", async () => {
    const {
      normalizeBeneficiaryAvatarUrl,
      extractUniqueRecipientHandles,
    } = await import("../payments/beneficiariesHelper");

    expect(
      normalizeBeneficiaryAvatarUrl(
        "https://lh3.googleusercontent.com/a/ACg8ocKXSRv88byWlkNq=s96-c"
      )
    ).toBe("https://lh3.googleusercontent.com/a/ACg8ocKXSRv88byWlkNq=s96-c");
    expect(
      normalizeBeneficiaryAvatarUrl(
        "http://udgaognmnfsiwvvqvxdq.supabase.co/storage/v1/object/public/dp/public/u1.jpg"
      )
    ).toBe("https://udgaognmnfsiwvvqvxdq.supabase.co/storage/v1/object/public/dp/public/u1.jpg");
    expect(normalizeBeneficiaryAvatarUrl("/cdn/storage/dp/public/u1.jpg")).toBe(
      "/cdn/storage/dp/public/u1.jpg"
    );
    expect(normalizeBeneficiaryAvatarUrl("/api/media/dp/public/u1.jpg")).toBe(
      "/api/media/dp/public/u1.jpg"
    );
    expect(normalizeBeneficiaryAvatarUrl("https://cdn.auth0.com/avatars/ab.png")).toBeNull();
    expect(normalizeBeneficiaryAvatarUrl("https://s.gravatar.com/avatar/abc")).toBeNull();
    expect(normalizeBeneficiaryAvatarUrl("javascript:alert(1)")).toBeNull();

    const unresolved = extractUniqueRecipientHandles(
      [
        {
          id: "h1",
          reference: "r1",
          amount: 500,
          status: "success",
          type: "transfer_sent",
          description: "Sent money to @legacyuser",
          metadata: { recipient_username: "@legacyuser" },
          created_at: "2026-12-10T10:00:00Z",
        },
      ],
      "me@paayh.com"
    );
    expect(unresolved).toEqual(["legacyuser"]);

    const sendMoneySrc = readRepoFile("components/DashboardClient/SendMoneyModal.tsx");
    expect(sendMoneySrc).toContain('import Avatar from "@/components/ui/Avatar"');
    expect(sendMoneySrc).toContain("<Avatar");
    expect(sendMoneySrc).not.toContain("getBeneficiaryInitials");
    expect(sendMoneySrc).toContain("Scroll beneficiaries left");
    expect(sendMoneySrc).toContain("Scroll beneficiaries right");
    expect(sendMoneySrc).toContain("handleBeneficiariesWheel");

    const modalCss = readRepoFile("components/DashboardClient/DashboardModals.module.css");
    expect(modalCss).toContain("scroll-snap-type: x proximity");
    expect(modalCss).toContain("touch-action: pan-x");
    expect(modalCss).toContain(".beneficiariesCarouselWrap");

    const edgeWalletSrc = readRepoFile("supabase/functions/payments-action/walletHandlers.ts");
    expect(edgeWalletSrc).toContain("normalizeAvatarUrlEdge");
    expect(edgeWalletSrc).toContain("gender: prof?.gender ?? null");
  });
});
