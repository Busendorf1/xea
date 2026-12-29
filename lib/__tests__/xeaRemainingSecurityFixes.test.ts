import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

const REPO_ROOT = process.cwd();
const readRepoFile = (relPath: string) => fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");

describe("H1: Geo-currency arbitrage protection in POST /api/update", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  function setupUpdateMocks(opts: {
    email?: string;
    existingCountry?: string | null;
    redisReady?: boolean;
    redisGetValue?: string | null;
    redisGetThrows?: boolean;
    addsDrafts?: Array<Record<string, any>>;
    newsDrafts?: Array<Record<string, any>>;
  }) {
    const email = opts.email || "user@paayh.com";
    const redisGet = opts.redisGetThrows
      ? vi.fn().mockRejectedValue(new Error("Redis connection error"))
      : vi.fn().mockResolvedValue(opts.redisGetValue ?? null);
    const redisSet = vi.fn().mockResolvedValue("OK");
    const redisDel = vi.fn().mockResolvedValue(1);
    const redisTtl = vi.fn().mockResolvedValue(20 * 24 * 60 * 60);
    const rpcSpy = vi.fn().mockResolvedValue({ error: null });
    const queriedTables: string[] = [];

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn().mockResolvedValue(email),
      isAdminEmail: vi.fn().mockReturnValue(false),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
    }));
    vi.doMock("@/lib/utils/cache", () => ({
      invalidateCachedProfile: vi.fn().mockResolvedValue(undefined),
      invalidateCachedRecipient: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/utils/profileCooldown", () => ({
      getProfileEditCooldownState: vi.fn().mockReturnValue({ isLocked: false }),
    }));
    vi.doMock("@/lib/security/profileUrlValidator", () => ({
      validateProfileImageUrl: vi.fn().mockReturnValue({ valid: true, sanitized: undefined }),
    }));
    vi.doMock("@/lib/security/piiCrypto", () => ({
      encryptSensitiveField: vi.fn((v: string) => `enc:${v}`),
      decryptSensitiveField: vi.fn((v: string) => v),
      hashPassphraseOneWay: vi.fn((v: string) => `hash:${v}`),
      blindHashPII: vi.fn((v: string) => `blind:${v}`),
      getPhoneBlindHashCandidates: vi.fn((v: string) => [`blind:${v}`]),
      coarsenDobToBirthYear: vi.fn((v: string) => v),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: redisGet,
        set: redisSet,
        del: redisDel,
        ttl: redisTtl,
      },
      isRedisReady: vi.fn().mockReturnValue(opts.redisReady ?? true),
    }));

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcSpy,
        from: vi.fn((table: string) => {
          queriedTables.push(table);
          if (table === "users") {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              neq: vi.fn(() => chain),
              in: vi.fn(() => chain),
              limit: vi.fn(() => chain),
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  id: "u-1",
                  has_updated_profile: true,
                  country: opts.existingCountry ?? null,
                },
                error: null,
              }),
              update: vi.fn(() => ({
                eq: vi.fn().mockResolvedValue({ error: null }),
              })),
            };
            return chain;
          }
          if (table === "adds") {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              limit: vi.fn().mockResolvedValue({ data: opts.addsDrafts ?? [], error: null }),
            };
            return chain;
          }
          if (table === "news") {
            const chain: any = {
              select: vi.fn(() => chain),
              eq: vi.fn(() => chain),
              limit: vi.fn().mockResolvedValue({ data: opts.newsDrafts ?? [], error: null }),
            };
            return chain;
          }
          const generic: any = {
            select: vi.fn(() => generic),
            eq: vi.fn(() => generic),
            limit: vi.fn(() => generic),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            insert: vi.fn().mockResolvedValue({ error: null }),
          };
          return generic;
        }),
      },
    }));

    return { redisGet, redisSet, rpcSpy, queriedTables };
  }

  it("blocks USD->NGN currency-tier switch (400) when user has pending/approved unpaid drafts in adds or news", async () => {
    setupUpdateMocks({
      email: "arb-ads@paayh.com",
      existingCountry: "United States",
      addsDrafts: [{ id: "ad-draft-1", status: "approved_pending_publish", payment_status: "unpaid" }],
    });

    const { POST } = await import("../../app/api/update/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ country: "Nigeria" }),
      })
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(String(json.error || "")).toMatch(/settle|delete.*pending drafts/i);

    vi.resetModules();
    setupUpdateMocks({
      email: "arb-news@paayh.com",
      existingCountry: "Nigeria",
      newsDrafts: [{ id: "news-draft-1", status: "pending", payment_status: "unpaid" }],
    });

    const { POST: POST2 } = await import("../../app/api/update/route");
    const res2 = await POST2(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ country: "United Kingdom" }),
      })
    );
    expect(res2.status).toBe(400);
  });

  it("enforces 30-day Redis cooldown on currency-tier switch and records cooldown:country_tier:<email> on success", async () => {
    const futureIso = new Date(Date.now() + 25 * 24 * 60 * 60 * 1000).toISOString();
    setupUpdateMocks({
      email: "cooldown-user@paayh.com",
      existingCountry: "United States",
      redisGetValue: futureIso,
    });

    const { POST } = await import("../../app/api/update/route");
    const blockedRes = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ country: "Nigeria" }),
      })
    );
    expect(blockedRes.status).toBe(429);
    const blockedJson = await blockedRes.json();
    expect(blockedJson.daysRemaining).toBeGreaterThanOrEqual(24);

    vi.resetModules();
    const { redisSet } = setupUpdateMocks({
      email: "fresh-switch@paayh.com",
      existingCountry: "United States",
      redisGetValue: null,
      addsDrafts: [{ id: "rejected-1", status: "rejected", payment_status: "unpaid" }],
      newsDrafts: [],
    });

    const { POST: POST2 } = await import("../../app/api/update/route");
    const okRes = await POST2(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ country: "Nigeria" }),
      })
    );
    expect(okRes.status).toBe(200);
    expect(redisSet).toHaveBeenCalledWith(
      "cooldown:country_tier:fresh-switch@paayh.com",
      expect.any(String),
      "EX",
      30 * 24 * 60 * 60
    );

    // Graceful fallback when Redis is unavailable: L1 fallback enforces cooldown on immediate retry
    const secondRes = await POST2(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ country: "Nigeria" }),
      })
    );
    expect(secondRes.status).toBe(429);
  });

  it("allows first-time PLACEHOLDER setup and same-tier country updates freely without blocking", async () => {
    const { queriedTables, redisSet } = setupUpdateMocks({
      email: "onboarding@paayh.com",
      existingCountry: "PLACEHOLDER",
      addsDrafts: [{ id: "should-not-block", status: "pending", payment_status: "unpaid" }],
    });

    const { POST } = await import("../../app/api/update/route");
    const res1 = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ country: "United States" }),
      })
    );
    expect(res1.status).toBe(200);
    expect(queriedTables).not.toContain("adds");
    expect(redisSet).not.toHaveBeenCalledWith(
      expect.stringContaining("cooldown:country_tier:"),
      expect.anything(),
      expect.anything(),
      expect.anything()
    );

    vi.resetModules();
    const sameTier = setupUpdateMocks({
      email: "same-tier@paayh.com",
      existingCountry: "United States",
      addsDrafts: [{ id: "unpaid-usd", status: "pending", payment_status: "unpaid" }],
    });

    const { POST: POST2 } = await import("../../app/api/update/route");
    const res2 = await POST2(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ country: "United Kingdom" }),
      })
    );
    expect(res2.status).toBe(200);
    expect(sameTier.queriedTables).not.toContain("adds");
  });

  it("blocks established USD user from resetting country back to PLACEHOLDER", async () => {
    setupUpdateMocks({
      email: "spoof-placeholder@paayh.com",
      existingCountry: "United States",
    });

    const { POST } = await import("../../app/api/update/route");
    const res = await POST(
      new NextRequest("https://paayh.com/api/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ country: "PLACEHOLDER" }),
      })
    );
    expect(res.status).toBe(400);
  });
});

describe("H6: Concurrent PIN attempt race protection in supabase/functions/user-action/pin.ts", () => {
  const origDeno = (globalThis as any).Deno;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    (globalThis as any).Deno = origDeno;
    globalThis.fetch = origFetch;
  });

  it("serializes concurrent verify attempts via per-user mutex & enforces 5/60s burst cap before verifyWalletPinEdge while keeping email-only reset", async () => {
    const pinSrc = readRepoFile("supabase/functions/user-action/pin.ts");
    expect(pinSrc).not.toContain("Registered phone verification failed");
    expect(pinSrc).toContain("if (!confirmEmail || confirmEmail !== cleanEmail)");
    expect(pinSrc).toContain("checkEdgeRateLimit");
    expect(pinSrc).toContain("acquirePinVerifyLock");

    const envMap: Record<string, string> = {
      PII_ENCRYPTION_KEY: "test-master-secret-key-for-pin-race-tests",
      UPSTASH_REDIS_REST_URL: "https://redis.upstash.test",
      UPSTASH_REDIS_REST_TOKEN: "test-token",
    };
    (globalThis as any).Deno = {
      env: { get: (k: string) => envMap[k] },
    };

    const heldLocks = new Set<string>();
    const rateCounts = new Map<string, number>();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/pipeline")) {
        const cmds: Array<Array<string | number>> = JSON.parse(String(init?.body || "[]"));
        const out = cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "INCR") {
            const key = String(cmd[1]);
            const next = (rateCounts.get(key) || 0) + 1;
            rateCounts.set(key, next);
            return { result: next };
          }
          if (op === "TTL") {
            return { result: 60 };
          }
          if (op === "SET" && cmd.includes("NX")) {
            const key = String(cmd[1]);
            if (heldLocks.has(key)) return { result: null };
            heldLocks.add(key);
            return { result: "OK" };
          }
          if (op === "EVAL") {
            const lua = String(cmd[1] || "");
            if (lua.includes("INCR")) {
              const key = String(cmd[3]);
              const next = (rateCounts.get(key) || 0) + 1;
              rateCounts.set(key, next);
              return { result: [next, 60] };
            }
            const key = String(cmd[3]);
            heldLocks.delete(key);
            return { result: 1 };
          }
          return { result: "OK" };
        });
        return new Response(JSON.stringify(out), { status: 200 });
      }
      return new Response(JSON.stringify({ result: 1 }), { status: 200 });
    }) as any;

    let releaseFirstVerify!: () => void;
    const firstVerifyBlocker = new Promise<void>((resolve) => {
      releaseFirstVerify = resolve;
    });
    const verifyPinSpy = vi.fn(async () => {
      await firstVerifyBlocker;
      return false;
    });
    const recordAttemptSpy = vi.fn(async () => ({
      locked: false,
      attempts: 1,
      remainingAttempts: 4,
      secondsLeft: 0,
      minsLeft: 0,
    }));

    vi.doMock("../../supabase/functions/_shared/crypto.ts", () => ({
      hasMasterSecretConfiguredEdge: vi.fn(() => true),
      verifyWalletPinEdge: verifyPinSpy,
      verifyWalletPinDetailedEdge: vi.fn(async (...args: [string, string, string]) => ({
        valid: await (verifyPinSpy as (...a: [string, string, string]) => Promise<boolean>)(...args),
        needsUpgrade: false,
        matchedPrimarySecret: true,
      })),
    }));
    vi.doMock("../../supabase/functions/_shared/walletPin.ts", () => ({
      PIN_LOCKOUT_MINUTES: 45,
      PIN_MAX_FAILED_ATTEMPTS: 5,
      getPinLockoutStatusDb: vi.fn(),
      hashAndFormatPin: vi.fn(),
      isWeakWalletPin: vi.fn(() => false),
      mintWalletUnlockTokenEdge: vi.fn(),
      readRedisPinFailCountEdge: vi.fn(async () => ({ attempts: 0, ttlSeconds: 0 })),
      recordPinAttemptDb: recordAttemptSpy,
      resetWalletPinEdge: vi.fn(),
    }));

    const mockSupabase = {
      from: vi.fn(() => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          maybeSingle: vi.fn().mockResolvedValue({
            data: {
              id: "u-pin-1",
              email: "race@paayh.com",
              wallet_pin_hash: "pin:v2:salt:hash",
              wallet_pin_failed_attempts: 0,
              wallet_pin_locked_until: null,
            },
            error: null,
          }),
        };
        return chain;
      }),
    };

    const edgePinPath = "../../supabase/functions/user-action/" + "pin.ts";
    const { handleWalletPinAction } = await import(edgePinPath);

    // Fire 2 parallel wrong-PIN verify requests
    const p1 = handleWalletPinAction(mockSupabase, "race@paayh.com", "verify", { pin: "9999" });
    await new Promise((r) => setTimeout(r, 20));
    const p2 = handleWalletPinAction(mockSupabase, "race@paayh.com", "verify", { pin: "8888" });

    const res2 = await p2;
    expect(res2.status).toBe(429);
    // Only request 1 reached verifyWalletPinEdge while request 2 was rejected before PBKDF2
    expect(verifyPinSpy).toHaveBeenCalledTimes(1);

    releaseFirstVerify();
    const res1 = await p1;
    expect(res1.status).toBe(401);

    // Exhaust the remaining 5/60s burst window on sequential `change` attempts; 6th attempt must 429 before PBKDF2
    let lastStatus = 0;
    for (let i = 0; i < 5; i++) {
      const r = await handleWalletPinAction(mockSupabase, "race@paayh.com", "change", {
        currentPin: "9999",
        newPin: "4829",
        confirmPin: "4829",
      });
      lastStatus = r.status;
    }
    expect(lastStatus).toBe(429);
  });
});

describe("H7: Cross-user Storage deletion guard in storageCleaner & user delete routes", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("allows owner-prefixed paths, blocks paths referenced by another user, fails closed on DB error, and keeps admin calls backward-compatible", async () => {
    const removeSpy = vi.fn().mockResolvedValue({ error: null });
    let tableBehavior: "other_user" | "none" | "db_error" = "other_user";

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        storage: {
          from: vi.fn(() => ({ remove: removeSpy })),
        },
        from: vi.fn((table: string) => {
          const chain: any = {
            select: vi.fn(() => chain),
            like: vi.fn(() => chain),
            neq: vi.fn(() => chain),
            limit: vi.fn(async () => {
              if (tableBehavior === "db_error") {
                return { data: null, error: { message: "connection timeout" } };
              }
              if (tableBehavior === "other_user" && table === "addsactive") {
                return {
                  data: [
                    {
                      id: "victim-ad-1",
                      user_email: "victim@paayh.com",
                      ad_media:
                        "https://x.supabase.co/storage/v1/object/public/ad-media/1700000000000_victim_paayh_com_hero.png",
                    },
                  ],
                  error: null,
                };
              }
              return { data: [], error: null };
            }),
          };
          return chain;
        }),
      },
    }));

    const { purgeStorageMedia, extractStoragePaths } = await import("../utils/storageCleaner");

    // Traversal protection preserved
    expect(
      extractStoragePaths(
        "https://x.supabase.co/storage/v1/object/public/ad-media/../../etc/passwd",
        "ad-media"
      )
    ).toEqual([]);

    // 1. Cross-user path referenced by victim -> BLOCKED (never calls storage.remove)
    tableBehavior = "other_user";
    const blocked = await purgeStorageMedia(
      "https://x.supabase.co/storage/v1/object/public/ad-media/1700000000000_victim_paayh_com_hero.png",
      "ad-media",
      "attacker@paayh.com"
    );
    expect(blocked).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();

    // 2. Prefix-spoofing email (paayh@com -> paayh_com) does NOT bypass ownership check
    const spoofBlocked = await purgeStorageMedia(
      "https://x.supabase.co/storage/v1/object/public/ad-media/1700000000000_victim_paayh_com_hero.png",
      "ad-media",
      "paayh@com"
    );
    expect(spoofBlocked).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();

    // 3. DB error during ownership verification -> FAIL CLOSED
    tableBehavior = "db_error";
    const failClosed = await purgeStorageMedia(
      "https://x.supabase.co/storage/v1/object/public/ad-media/legacy_unprefixed.png",
      "ad-media",
      "alice@paayh.com"
    );
    expect(failClosed).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();

    // 4. Legacy email-prefixed path no longer bypasses DB ownership check -> fails closed on DB error
    const legacyEmailPrefixed = await purgeStorageMedia(
      "https://x.supabase.co/storage/v1/object/public/ad-media/1700000000000_alice_paayh_com_banner.png",
      "ad-media",
      "alice@paayh.com"
    );
    expect(legacyEmailPrefixed).toEqual([]);
    expect(removeSpy).not.toHaveBeenCalled();

    // 4b. Full 64-char SHA-256 owner-prefixed path & exact UUID owner-prefixed path -> ALLOWED directly even on DB error
    const { getOwnerSha256StoragePrefix } = await import("../utils/storageCleaner");
    const aliceHash = getOwnerSha256StoragePrefix("alice@paayh.com");
    const ownShaPrefixed = await purgeStorageMedia(
      `https://x.supabase.co/storage/v1/object/public/ad-media/1700000000000_${aliceHash}_banner.png`,
      "ad-media",
      "alice@paayh.com"
    );
    expect(ownShaPrefixed).toEqual([
      { bucket: "ad-media", path: `1700000000000_${aliceHash}_banner.png` },
    ]);
    expect(removeSpy).toHaveBeenCalledWith([`1700000000000_${aliceHash}_banner.png`]);
    removeSpy.mockClear();

    const aliceUuid = "11111111-2222-3333-4444-555555555555";
    const ownUuidPrefixed = await purgeStorageMedia(
      `https://x.supabase.co/storage/v1/object/public/ad-media/${aliceUuid}/banner.png`,
      "ad-media",
      "alice@paayh.com",
      aliceUuid
    );
    expect(ownUuidPrefixed).toEqual([
      { bucket: "ad-media", path: `${aliceUuid}/banner.png` },
    ]);
    expect(removeSpy).toHaveBeenCalledWith([`${aliceUuid}/banner.png`]);
    removeSpy.mockClear();

    // 5. Legacy unprefixed path when NO other user references it -> ALLOWED
    tableBehavior = "none";
    const unreferencedLegacy = await purgeStorageMedia(
      "https://x.supabase.co/storage/v1/object/public/ad-media/legacy_only_mine.png",
      "ad-media",
      "alice@paayh.com"
    );
    expect(unreferencedLegacy).toEqual([{ bucket: "ad-media", path: "legacy_only_mine.png" }]);
    expect(removeSpy).toHaveBeenCalledWith(["legacy_only_mine.png"]);
    removeSpy.mockClear();

    // 6. Admin/cron caller without ownerEmail -> backward-compatible direct purge
    tableBehavior = "other_user";
    const adminPurge = await purgeStorageMedia(
      "https://x.supabase.co/storage/v1/object/public/ad-media/1700000000000_victim_paayh_com_hero.png",
      "ad-media"
    );
    expect(adminPurge).toEqual([
      { bucket: "ad-media", path: "1700000000000_victim_paayh_com_hero.png" },
    ]);
    expect(removeSpy).toHaveBeenCalledWith(["1700000000000_victim_paayh_com_hero.png"]);
  });

  it("verifies cancel/route.ts and highlights/delete/route.ts pass authenticated emailLower to purgeStorageMedia", () => {
    const cancelSrc = readRepoFile("app/api/campaigns/cancel/route.ts");
    const hlDeleteSrc = readRepoFile("app/api/highlights/delete/route.ts");

    expect(cancelSrc).toContain('purgeStorageMedia(draftMedia, "ad-media", emailLower)');
    expect(cancelSrc).toContain('purgeStorageMedia(activeMedia, "ad-media", emailLower)');
    expect(cancelSrc).toContain('purgeStorageMedia(compMedia, "ad-media", emailLower)');
    expect(hlDeleteSrc).toContain('purgeStorageMedia(item.image_url, "news", emailLower)');
    expect(hlDeleteSrc).toContain('purgeStorageMedia(activeItem.image_url, "news", emailLower)');
  });
});

describe("Edge cache invalidation in supabase/functions/_shared/paymentResourceActivator.ts", () => {
  const origDeno = (globalThis as any).Deno;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    (globalThis as any).Deno = origDeno;
    globalThis.fetch = origFetch;
  });

  it("invalidates Redis ad & highlight cache keys (including SCAN/DEL pool:cat:zset:*:business and highlights:*) on publish_ad, continue_campaign, and publish_highlight", async () => {
    const envMap: Record<string, string> = {
      UPSTASH_REDIS_REST_URL: "https://redis.upstash.test",
      UPSTASH_REDIS_REST_TOKEN: "edge-token",
    };
    (globalThis as any).Deno = {
      env: { get: (k: string) => envMap[k] },
    };

    const executedCommands: Array<Array<string | number>> = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const cmds: Array<Array<string | number>> = JSON.parse(String(init?.body || "[]"));
      executedCommands.push(...cmds);
      const responses = cmds.map((cmd) => {
        if (cmd[0] === "SCAN" && cmd[3] === "pool:cat:zset:*:business") {
          return { result: ["0", ["pool:cat:zset:ng:business", "pool:cat:zset:us:business"]] };
        }
        if (cmd[0] === "SCAN" && cmd[3] === "pool:cat:zset:*:targeting_all") {
          return { result: ["0", ["pool:cat:zset:ng:targeting_all"]] };
        }
        if (cmd[0] === "SCAN" && cmd[3] === "highlights:*") {
          return { result: ["0", ["highlights:v3:1:all:all:tech", "highlights:v3:ver"]] };
        }
        return { result: 1 };
      });
      return new Response(JSON.stringify(responses), { status: 200 });
    }) as any;

    const mockSupabase = {
      from: vi.fn((table: string) => {
        const chain: any = {
          select: vi.fn(() => chain),
          eq: vi.fn(() => chain),
          insert: vi.fn(() => chain),
          upsert: vi.fn(() => chain),
          update: vi.fn(() => chain),
          delete: vi.fn(() => chain),
          maybeSingle: vi.fn(async () => {
            if (table === "adds") {
              return {
                data: {
                  id: "ad-pub-1",
                  user_email: "adv@paayh.com",
                  ad_type: "business",
                  impressions: 1000,
                  total_cost: 37000,
                  cost_per_impression: 37,
                  admin_statement: `APPROVED:${new Date().toISOString()}`,
                },
                error: null,
              };
            }
            if (table === "completed_ads") {
              return {
                data: {
                  id: "ad-cont-2",
                  user_email: "adv@paayh.com",
                  ad_type: "business",
                  impressions: 500,
                  total_cost: 18500,
                  cost_per_impression: 37,
                },
                error: null,
              };
            }
            if (table === "news") {
              return {
                data: {
                  id: "hl-pub-3",
                  user_email: "adv@paayh.com",
                  title: "Breaking Highlight",
                  content: "Hello world",
                  campaign_days: 3,
                  total_cost: 3000,
                  admin_statement: `APPROVED:${new Date().toISOString()}`,
                },
                error: null,
              };
            }
            return { data: null, error: null };
          }),
          single: vi.fn(async () => {
            if (table === "addsactive") {
              return { data: { id: "ad-live-1" }, error: null };
            }
            if (table === "newsactive") {
              return { data: { id: "hl-live-3" }, error: null };
            }
            return { data: null, error: null };
          }),
        };
        return chain;
      }),
    };

    const edgeActivatorPath = "../../supabase/functions/_shared/" + "paymentResourceActivator.ts";
    const { activatePaidResource } = await import(edgeActivatorPath);

    // 1. publish_ad
    const pubAd = await activatePaidResource(mockSupabase, "publish_ad", "adv@paayh.com", 37000, {
      ad_id: "ad-pub-1",
    });
    expect(pubAd.success).toBe(true);
    for (const key of [
      "campaigns:shared_pool:v1",
      "ad:detail:ad-live-1",
      "ad:public:status:ad-live-1",
      "user:campaigns:adv@paayh.com",
      "edge:campaigns:v1:adv@paayh.com",
      "user:campaign_analytics:adv@paayh.com",
    ]) {
      expect(executedCommands).toContainEqual(["DEL", key]);
    }
    expect(executedCommands).toContainEqual([
      "SCAN",
      "0",
      "MATCH",
      "pool:cat:zset:*:business",
      "COUNT",
      100,
    ]);
    expect(executedCommands).toContainEqual(["DEL", "pool:cat:zset:ng:business"]);
    expect(executedCommands).toContainEqual(["DEL", "pool:cat:zset:us:business"]);

    // 2. continue_campaign
    executedCommands.length = 0;
    const contAd = await activatePaidResource(
      mockSupabase,
      "continue_campaign",
      "adv@paayh.com",
      18500,
      { ad_id: "ad-cont-2" }
    );
    expect(contAd.success).toBe(true);
    expect(executedCommands).toContainEqual(["DEL", "campaigns:shared_pool:v1"]);
    expect(executedCommands).toContainEqual(["DEL", "ad:detail:ad-live-1"]);
    expect(executedCommands).toContainEqual([
      "SCAN",
      "0",
      "MATCH",
      "pool:cat:zset:*:business",
      "COUNT",
      100,
    ]);

    // 3. publish_highlight
    executedCommands.length = 0;
    const pubHl = await activatePaidResource(
      mockSupabase,
      "publish_highlight",
      "adv@paayh.com",
      3000,
      { highlight_id: "hl-pub-3" }
    );
    expect(pubHl.success).toBe(true);
    expect(executedCommands).toContainEqual(["DEL", "highlights:active_pool:v3"]);
    expect(executedCommands).toContainEqual(["INCR", "highlights:v3:ver"]);
    expect(executedCommands).toContainEqual(["SCAN", "0", "MATCH", "highlights:*", "COUNT", 100]);
    // Must delete matched highlight cache key while NOT deleting highlights:v3:ver
    expect(executedCommands).toContainEqual(["DEL", "highlights:v3:1:all:all:tech"]);
  });
});
