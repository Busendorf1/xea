import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const REPO_ROOT = process.cwd();

function buildMp4(durationSeconds: number): Buffer {
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0);
  ftyp.write("ftyp", 4, "ascii");
  ftyp.write("isom", 8, "ascii");
  ftyp.writeUInt32BE(512, 12);

  const mdat = Buffer.alloc(24);
  mdat.writeUInt32BE(24, 0);
  mdat.write("mdat", 4, "ascii");

  const mvhd = Buffer.alloc(108);
  mvhd.writeUInt32BE(108, 0);
  mvhd.write("mvhd", 4, "ascii");
  mvhd.writeUInt8(0, 8);
  mvhd.writeUInt32BE(1000, 20);
  mvhd.writeUInt32BE(durationSeconds * 1000, 24);

  const moov = Buffer.alloc(8 + mvhd.length);
  moov.writeUInt32BE(moov.length, 0);
  moov.write("moov", 4, "ascii");
  mvhd.copy(moov, 8);

  return Buffer.concat([ftyp, mdat, moov]);
}

function makeRangeFetchMock(buf: Buffer, opts: { totalSizeOverride?: number; contentType?: string; ignoreRange?: boolean } = {}) {
  const totalSize = opts.totalSizeOverride ?? buf.length;
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const range = new Headers(init?.headers).get("range") || "";
    const m = /bytes=(\d+)-(\d+)/i.exec(range);
    const start = m ? Number(m[1]) : 0;
    const end = m ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
    if (opts.ignoreRange) {
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": opts.contentType || "video/mp4",
          "Content-Length": String(totalSize),
        },
      });
    }
    return new Response(buf.subarray(start, end + 1), {
      status: 206,
      headers: {
        "Content-Type": opts.contentType || "video/mp4",
        "Content-Range": `bytes ${start}-${end}/${totalSize}`,
      },
    });
  });
}

function loadEdgeModule(relPath: string, mocks: Record<string, any> = {}, env: Record<string, string | undefined> = {}) {
  const fullPath = path.join(REPO_ROOT, relPath);
  const src = fs.readFileSync(fullPath, "utf8");
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: fullPath,
  });
  const mod = { exports: {} as Record<string, any> };
  const denoStub = {
    env: {
      get: (k: string) => env[k],
    },
  };
  const fn = new Function("require", "module", "exports", "Deno", outputText);
  fn(
    (spec: string) => {
      if (spec in mocks) return mocks[spec];
      throw new Error(`Unexpected Edge import "${spec}" in ${relPath}`);
    },
    mod,
    mod.exports,
    denoStub
  );
  return mod.exports;
}

describe("Step 8B: Video Upload, Legacy Adsubmit, SSRF, Idempotency, Cancel & Create Parity", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://proj.supabase.co");
    vi.stubEnv("R2_PUBLIC_URL", "https://media.paayh-cdn.example");
    vi.stubEnv("ADMIN_EMAIL", "admin@paayh.com");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  describe("1. Strict SSRF-safe media URL validation (Web + Edge parity)", () => {
    it("blocks localhost, private CIDRs, IP literals (decimal/hex/octal/IPv6), non-HTTPS, credentials, traversal, and arbitrary external hosts", async () => {
      const { validateTrustedMediaUrl, validateTrustedMediaUrlList } = await import(
        "@/lib/security/mediaUrlValidation"
      );
      const edgeUrlMod = loadEdgeModule(
        "supabase/functions/_shared/urlValidation.ts",
        {},
        { SUPABASE_URL: "https://proj.supabase.co", R2_PUBLIC_URL: "https://media.paayh-cdn.example" }
      );

      const badUrls = [
        "http://proj.supabase.co/storage/v1/object/public/news/a.jpg",
        "https://localhost/storage/v1/object/public/news/a.jpg",
        "https://127.0.0.1/news/a.jpg",
        "https://[::1]/news/a.jpg",
        "https://169.254.169.254/latest/meta-data/",
        "https://10.0.0.1/secret.jpg",
        "https://172.16.0.5/secret.jpg",
        "https://192.168.1.1/secret.jpg",
        "https://127.1/secret.jpg",
        "https://2130706433/secret.jpg",
        "https://0x7f000001/secret.jpg",
        "https://0177.0.0.1/secret.jpg",
        "https://evil.example.com/tracker.jpg",
        "https://evil.supabase.co/storage/v1/object/public/news/a.jpg",
        "https://proj.supabase.co/auth/v1/admin/users",
        "https://proj.supabase.co/storage/v1/%2e%2e/rest/v1/users",
        "https://proj.supabase.co:8443/storage/v1/object/public/news/a.jpg",
        "https://cdn.paayh.com:9443/news/a.jpg",
        "https://user:pass@media.paayh-cdn.example/news/a.jpg",
        "javascript:alert(1)",
        "data:image/png;base64,AAAA",
        "/cdn/storage/news/../secret.jpg",
        "/cdn/storage/news/%2525252e%2525252e/secret.jpg",
        "/other/path.jpg",
        "//evil.com/x.jpg",
      ];

      for (const bad of badUrls) {
        expect(validateTrustedMediaUrl(bad).valid, `Web must reject ${bad}`).toBe(false);
        expect(edgeUrlMod.validateTrustedMediaUrlEdge(bad).valid, `Edge must reject ${bad}`).toBe(false);
      }

      const goodUrls = [
        "https://proj.supabase.co/storage/v1/object/public/news/banner.jpg",
        "https://media.paayh-cdn.example/news/banner.jpg",
        "https://cdn.paayh.com/ad-media/hero.mp4",
        "/cdn/storage/news/banner.jpg",
        "/api/media/ad-media/hero.mp4",
      ];
      for (const good of goodUrls) {
        expect(validateTrustedMediaUrl(good).valid, `Web must allow ${good}`).toBe(true);
        expect(edgeUrlMod.validateTrustedMediaUrlEdge(good).valid, `Edge must allow ${good}`).toBe(true);
      }

      expect(
        validateTrustedMediaUrlList(
          "https://proj.supabase.co/storage/v1/object/public/ad-media/a.jpg,https://evil.com/b.jpg"
        ).valid
      ).toBe(false);
    });
  });

  describe("2. POST /api/campaigns/upload-video-url bounded Range verify", () => {
    it("rejects spoofed content-type, bad magic bytes, >50MB, and >180s video without downloading into RAM, removing the object", async () => {
      const removeSpy = vi.fn().mockResolvedValue({ error: null });
      const downloadSpy = vi.fn();
      const hlsAdd = vi.fn();
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("creator@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/queue", () => ({
        hlsQueue: { add: hlsAdd },
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          storage: {
            from: vi.fn((bucket: string) => ({
              createSignedUploadUrl: vi.fn(async (p: string) => ({
                data: { signedUrl: `https://proj.supabase.co/storage/v1/upload/sign/${bucket}/${p}`, token: "t" },
                error: null,
              })),
              createSignedUrl: vi.fn(async (p: string) => ({
                data: { signedUrl: `https://proj.supabase.co/storage/v1/object/sign/${bucket}/${p}` },
                error: null,
              })),
              download: downloadSpy,
              remove: removeSpy,
              getPublicUrl: vi.fn((p: string) => ({
                data: { publicUrl: `https://proj.supabase.co/storage/v1/object/public/${bucket}/${p}` },
              })),
            })),
          },
        },
      }));

      const { POST } = await import("@/app/api/campaigns/upload-video-url/route");
      const signJson = await (
        await POST(
          new NextRequest("http://localhost/api/campaigns/upload-video-url", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ bucket: "ad-media", fileName: "clip.mp4", durationSeconds: 20, fileSizeBytes: 5_000_000 }),
          })
        )
      ).json();
      expect(hlsAdd).not.toHaveBeenCalled();

      // 1. Over 50MB -> 400 + remove + no HLS
      vi.stubGlobal("fetch", makeRangeFetchMock(buildMp4(20), { totalSizeOverride: 55 * 1024 * 1024 }));
      const over50Res = await POST(
        new NextRequest("http://localhost/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "verify", bucket: "ad-media", path: signJson.path }),
        })
      );
      expect(over50Res.status).toBe(400);
      expect(removeSpy).toHaveBeenCalledTimes(1);

      // 2. Spoofed magic bytes -> 400 + remove
      vi.stubGlobal("fetch", makeRangeFetchMock(Buffer.from("<html>not a video</html>")));
      const badMagicRes = await POST(
        new NextRequest("http://localhost/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "verify", bucket: "ad-media", path: signJson.path }),
        })
      );
      expect(badMagicRes.status).toBe(400);
      expect(removeSpy).toHaveBeenCalledTimes(2);

      // 3. Spoofed duration (client claimed 20s, actual moov says 240s) -> 400 + remove
      vi.stubGlobal("fetch", makeRangeFetchMock(buildMp4(240)));
      const longRes = await POST(
        new NextRequest("http://localhost/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "verify", bucket: "ad-media", path: signJson.path }),
        })
      );
      expect(longRes.status).toBe(400);
      expect(removeSpy).toHaveBeenCalledTimes(3);

      // 4. Origin ignores Range (200 OK) -> bounded read cancels stream, offset>0 fails closed without misparsing
      vi.stubGlobal("fetch", makeRangeFetchMock(buildMp4(20), { ignoreRange: true }));
      const noRangeRes = await POST(
        new NextRequest("http://localhost/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "verify", bucket: "ad-media", path: signJson.path }),
        })
      );
      expect(noRangeRes.status).toBe(400);
      expect(downloadSpy).not.toHaveBeenCalled();
      expect(hlsAdd).not.toHaveBeenCalled();
    });

    it("fails closed when createSignedUrl returns an untrusted host even if SUPABASE_URL env vars are unset", async () => {
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
      vi.stubEnv("SUPABASE_URL", "");
      vi.stubEnv("R2_PUBLIC_URL", "");
      vi.stubEnv("NEXT_PUBLIC_R2_PUBLIC_URL", "");
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("creator@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
      }));
      vi.doMock("@/lib/queue", () => ({ hlsQueue: { add: vi.fn() } }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          storage: {
            from: vi.fn(() => ({
              createSignedUploadUrl: vi.fn(async (p: string) => ({
                data: { signedUrl: `https://proj.supabase.co/storage/v1/upload/sign/ad-media/${p}`, token: "t" },
                error: null,
              })),
              createSignedUrl: vi.fn(async () => ({
                data: { signedUrl: "https://evil.example.com/probe.mp4" },
                error: null,
              })),
              remove: vi.fn().mockResolvedValue({ error: null }),
              getPublicUrl: vi.fn((p: string) => ({ data: { publicUrl: `https://proj.supabase.co/storage/v1/object/public/ad-media/${p}` } })),
            })),
          },
        },
      }));
      const { POST } = await import("@/app/api/campaigns/upload-video-url/route");
      const signJson = await (
        await POST(
          new NextRequest("http://localhost/api/campaigns/upload-video-url", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ bucket: "ad-media", fileName: "clip.mp4", durationSeconds: 10, fileSizeBytes: 5_000_000 }),
          })
        )
      ).json();
      const verifyRes = await POST(
        new NextRequest("http://localhost/api/campaigns/upload-video-url", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "verify", bucket: "ad-media", path: signJson.path }),
        })
      );
      expect(verifyRes.status).toBe(500);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("3. Legacy POST /api/adsubmit hardening", () => {
    it("enforces per-user rate limit, rejects untrusted hlsUrl/adMedia, and inserts total_cost (not cost)", async () => {
      const insertedRows: any[] = [];
      const checkRl = vi.fn().mockResolvedValue({ allowed: true });
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("legacy@paayh.com"),
        isAdminEmail: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: checkRl }));
      vi.doMock("../../../lib/ads/pricingEnforcement", () => ({
        validateAndComputeAdPricing: vi.fn().mockResolvedValue({
          ok: true,
          adCategory: "business",
          impressionsCount: 100,
          canonicalRateNgn: 76,
          canonicalTotalCostNgn: 7600,
          isBidded: false,
          isAdminFreePost: false,
          currency: "NGN",
        }),
      }));
      vi.doMock("../../../lib/ads/capacityEstimator", () => ({
        assessAdDeliveryCapacity: vi.fn().mockResolvedValue({ telemetryAvailable: false, allowed: true }),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockResolvedValue({ data: [], error: null }),
            maybeSingle: vi.fn().mockResolvedValue({
              data: table === "users" ? { ad_account_status: "active", country: "Nigeria" } : null,
              error: null,
            }),
            insert: vi.fn((rows: any[]) => {
              insertedRows.push(...rows);
              return { select: vi.fn().mockResolvedValue({ data: rows, error: null }) };
            }),
          }),
        },
      }));

      const { POST } = await import("@/app/api/adsubmit/route");

      const badHls = await POST(
        new NextRequest("http://localhost/api/adsubmit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            adType: "business",
            impressions: 100,
            hlsUrl: "https://evil.example.com/playlist.m3u8",
          }),
        })
      );
      expect(badHls.status).toBe(400);
      expect(insertedRows).toHaveLength(0);

      const okRes = await POST(
        new NextRequest("http://localhost/api/adsubmit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            adType: "business",
            impressions: 100,
            adContent: "Legacy valid",
            hlsUrl: "https://proj.supabase.co/storage/v1/object/public/ad-media/master.m3u8",
          }),
        })
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("deprecation")).toBe("true");
      expect(insertedRows[0].total_cost).toBe(7600);
      expect(insertedRows[0].cost).toBeUndefined();
      expect(insertedRows[0].status).toBe("pending_review");
      expect(insertedRows[0].payment_status).toBe("unpaid");
      expect(checkRl).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ identifierPrefix: "adsubmit", identifier: "legacy@paayh.com" })
      );
    });
  });

  describe("4. campaigns/create & processPaymentHighlights SSRF + bid_price + schedule cols", () => {
    it("rejects untrusted highlight image_url in campaigns/create and sets bid_price:0 when !is_bidded", async () => {
      const queued: any[] = [];
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn().mockResolvedValue("u@paayh.com") }));
      vi.doMock("@/lib/adminHelper", () => ({ isAdminEmail: vi.fn().mockReturnValue(false) }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }) }));
      vi.doMock("@/lib/queue", () => ({
        campaignsQueue: { add: vi.fn(async (_n: string, d: any) => { queued.push(d); return { id: "j1" }; }) },
      }));
      vi.doMock("@/lib/ads/queueLimits", () => ({
        evaluateCampaignQueueLimits: vi.fn().mockReturnValue({ canSubmitNew: true }),
      }));
      vi.doMock("@/lib/redis", () => ({ default: { del: vi.fn(), incr: vi.fn() }, isRedisReady: () => false }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
            maybeSingle: vi.fn().mockResolvedValue({ data: { country: "Nigeria", ad_account_status: "active" }, error: null }),
          }),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/create/route");
      const ssrfRes = await POST(
        new NextRequest("http://localhost/api/campaigns/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "highlight",
            payload: { title: "Bad", content: "Img", image_url: "https://169.254.169.254/latest/meta-data" },
          }),
        })
      );
      expect(ssrfRes.status).toBe(400);

      const okRes = await POST(
        new NextRequest("http://localhost/api/campaigns/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            type: "highlight",
            payload: {
              title: "Floor HL",
              content: "Body",
              image_url: "https://proj.supabase.co/storage/v1/object/public/news/ok.jpg",
              highlight_type: "status",
              campaign_days: 3,
            },
          }),
        })
      );
      expect(okRes.status).toBe(200);
      expect(queued[0].payload.is_bidded).toBe(false);
      expect(queued[0].payload.bid_price).toBe(0);
      expect(queued[0].payload.total_cost).toBe(3000);
    });

    it("processHighlightSubmissionPayment blocks SSRF URLs and persists scheduled_start_at, scheduled_end_at, expires_at", async () => {
      const inserted: any[] = [];
      vi.doMock("@/lib/redis", () => ({ default: { incr: vi.fn(), del: vi.fn() }, isRedisReady: () => false }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({ resolveUserIdByEmail: async () => null }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: () => ({
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({ data: null, error: null }),
                gte: () => ({ limit: async () => ({ data: [{ id: "n1" }], error: null }) }),
              }),
            }),
            insert: async (rows: any[]) => {
              inserted.push(...rows);
              return { error: null };
            },
          }),
        },
      }));

      const { processHighlightSubmissionPayment } = await import("@/lib/payment/processPaymentHighlights");
      await expect(
        processHighlightSubmissionPayment(
          { title: "SSRF", content: "Body", image_url: "https://127.0.0.1/evil.jpg" },
          "creator@paayh.com",
          "ref_ssrf"
        )
      ).rejects.toThrow(/media URL|image URL|Private/i);

      const startIso = "2027-01-01T00:00:00.000Z";
      const endIso = "2027-01-04T00:00:00.000Z";
      await processHighlightSubmissionPayment(
        {
          title: "Scheduled",
          content: "Body",
          image_url: "  https://proj.supabase.co/storage/v1/object/public/news/ok.jpg  ",
          campaign_days: 3,
          scheduled_start_at: startIso,
          scheduled_end_at: endIso,
        },
        "creator@paayh.com",
        "ref_sched_1"
      );
      expect(inserted[0].image_url).toBe("https://proj.supabase.co/storage/v1/object/public/news/ok.jpg");
      expect(inserted[0].scheduled_start_at).toBe(startIso);
      expect(inserted[0].scheduled_end_at).toBe(endIso);
      expect(inserted[0].expires_at).toBe(endIso);

      // Empty image_url normalizes to null; inverted scheduled_end_at < scheduled_start_at is ignored
      await processHighlightSubmissionPayment(
        {
          title: "Inverted",
          content: "Body",
          image_url: "",
          campaign_days: 3,
          scheduled_start_at: "2027-01-10T00:00:00.000Z",
          scheduled_end_at: "2027-01-05T00:00:00.000Z",
        },
        "creator@paayh.com",
        "ref_sched_2"
      );
      expect(inserted[1].image_url).toBeNull();
      expect(inserted[1].scheduled_end_at).toBeNull();
      expect(new Date(inserted[1].expires_at).getTime()).toBeGreaterThan(
        new Date("2027-01-10T00:00:00.000Z").getTime()
      );
    });
  });

  describe("5. highlights/submit & Edge manageHighlights idempotency, customPriorityBid, total_cost & cache safety", () => {
    function makeRedisState() {
      const store = new Map<string, string>();
      const evalSpy = vi.fn(async (_lua: string, _n: number, key: string, token: string) => {
        if (store.get(key) === token) {
          store.delete(key);
          return 1;
        }
        return 0;
      });
      const redisMock = {
        set: vi.fn(async (k: string, v: string, ...args: any[]) => {
          if (args.includes("NX") && store.has(k)) return null;
          store.set(k, String(v));
          return "OK";
        }),
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        del: vi.fn(async (k: string) => (store.delete(k) ? 1 : 0)),
        incr: vi.fn(async () => 1),
        eval: evalSpy,
      };
      return { store, evalSpy, redisMock };
    }

    it("Web highlights/submit releases idem lock on 400 error, replays on duplicate commit, aligns customPriorityBid, preserves active total_cost, and skips hl:highest_bid:* scan", async () => {
      const { store, evalSpy, redisMock } = makeRedisState();
      const scanDeleteSpy = vi.fn(async () => 0);
      const insertedNews: any[] = [];
      const updatedNews: any[] = [];
      let activeHl: any = null;
      let draftHl: any = null;

      vi.doMock("@/lib/redis", () => ({
        default: redisMock,
        isRedisReady: () => true,
        scanDeletePattern: scanDeleteSpy,
      }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("u@paayh.com"),
        isAdminEmail: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }) }));
      const invalidateAllSpy = vi.fn().mockResolvedValue(undefined);
      vi.doMock("@/lib/utils/cache", () => ({
        invalidateAllHighlights: invalidateAllSpy,
        invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({
        primeUserIdCache: vi.fn(),
        resolveUserIdByEmail: async () => "uid-1",
      }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchNotificationWebhook: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/security/consentLog", () => ({ recordUserConsent: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/ads/queueLimits", () => ({
        evaluateCampaignQueueLimits: vi.fn().mockReturnValue({ canSubmitNew: true }),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
            maybeSingle: vi.fn(async () => {
              if (table === "users") return { data: { id: "uid-1", country: "Nigeria", ad_account_status: "active" }, error: null };
              if (table === "newsactive") return { data: activeHl, error: null };
              if (table === "news") return { data: draftHl, error: null };
              return { data: null, error: null };
            }),
            insert: vi.fn((rows: any) => {
              const arr = Array.isArray(rows) ? rows : [rows];
              if (table === "news") insertedNews.push(...arr);
              return {
                select: () => ({ single: async () => ({ data: { id: "hl-idem-1" }, error: null }) }),
                then: (r: any) => r({ error: null }),
              };
            }),
            update: vi.fn((payload: any) => {
              if (table === "news") updatedNews.push(payload);
              return { eq: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }) };
            }),
            delete: vi.fn(() => {
              const chain: any = {
                eq: () => chain,
                select: async () => ({ data: [], error: null }),
                then: (r: any) => r({ error: null }),
              };
              return chain;
            }),
          }),
        },
      }));

      const { POST } = await import("@/app/api/highlights/submit/route");

      // 1. Negative customPriorityBid -> 400 AND releases idem lock via Lua
      const badRes = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "hl_retry_key_1" },
          body: JSON.stringify({
            highlightData: {
              title: "T",
              content: "C",
              image_url: "https://proj.supabase.co/storage/v1/object/public/news/a.jpg",
              campaignDays: 2,
              customPriorityBid: -100,
            },
          }),
        })
      );
      expect(badRes.status).toBe(400);
      expect(evalSpy).toHaveBeenCalledTimes(1);
      expect(store.size).toBe(0);

      // 2. Valid customPriorityBid = 500 -> effectiveDailyRate = 1000 + 500 = 1500, totalCost = 3000
      const okRes = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "hl_retry_key_1" },
          body: JSON.stringify({
            highlightData: {
              title: "T",
              content: "C",
              image_url: "https://proj.supabase.co/storage/v1/object/public/news/a.jpg",
              campaignDays: 2,
              customPriorityBid: 500,
            },
          }),
        })
      );
      const okJson = await okRes.json();
      expect(okRes.status).toBe(200);
      expect(okJson.totalCost).toBe(3000);
      expect(insertedNews[0].is_bidded).toBe(true);
      expect(insertedNews[0].bid_price).toBe(1500);

      // 3. Replay with same idem key returns cached 200 replayed:true without inserting twice
      const replayRes = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "hl_retry_key_1" },
          body: JSON.stringify({
            highlightData: { title: "T", content: "C", image_url: "https://proj.supabase.co/storage/v1/object/public/news/a.jpg" },
          }),
        })
      );
      const replayJson = await replayRes.json();
      expect(replayRes.status).toBe(200);
      expect(replayJson.replayed).toBe(true);
      expect(replayJson.highlightId).toBe("hl-idem-1");
      expect(insertedNews).toHaveLength(1);

      // 4. Editing active highlight without budget increase preserves historical total_cost and skips hl:highest_bid:* scan
      activeHl = {
        id: "hl-active-9",
        user_email: "u@paayh.com",
        campaign_days: 3,
        highlight_type: "status",
        daily_retarget_cap: 1,
        is_bidded: true,
        bid_price: 2000,
        total_cost: 6000,
        boosted_amount: 0,
      };
      draftHl = { id: "hl-active-9", user_email: "u@paayh.com", boosted_amount: 0 };
      const editRes = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            editingId: "hl-active-9",
            highlightData: {
              title: "Edited",
              content: "Body",
              image_url: "https://proj.supabase.co/storage/v1/object/public/news/a.jpg",
              campaignDays: 2,
            },
          }),
        })
      );
      const editJson = await editRes.json();
      expect(editRes.status).toBe(200);
      expect(editJson.totalCost).toBe(6000);
      expect(updatedNews[0].total_cost).toBe(6000);
      expect(scanDeleteSpy).not.toHaveBeenCalled();

      // 5. Rejects arbitrary external HTTPS image URL via strict validateTrustedMediaUrl
      const evilImgRes = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            highlightData: {
              title: "Bad Host",
              content: "Body",
              image_url: "https://evil.example.com/tracker.jpg",
              campaignDays: 2,
            },
          }),
        })
      );
      expect(evilImgRes.status).toBe(400);

      // 6. Unapproved draft edit (!isDeliveringActive, 0 deleted newsactive rows) does NOT call invalidateAllHighlights()
      activeHl = null;
      draftHl = { id: "hl-draft-only", user_email: "u@paayh.com", boosted_amount: 0 };
      invalidateAllSpy.mockClear();
      const draftEditRes = await POST(
        new NextRequest("http://localhost/api/highlights/submit", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            editingId: "hl-draft-only",
            highlightData: {
              title: "Draft Edit",
              content: "Updated",
              image_url: "https://proj.supabase.co/storage/v1/object/public/news/a.jpg",
              campaignDays: 2,
            },
          }),
        })
      );
      expect(draftEditRes.status).toBe(200);
      expect(invalidateAllSpy).not.toHaveBeenCalled();
      expect(scanDeleteSpy).not.toHaveBeenCalled();
    });

    it("Edge manageHighlights enforces idempotency replay/release and rejects negative/NaN/over-cap customPriorityBid", async () => {
      const store = new Map<string, string>();
      const upstashPipeline = vi.fn(async (cmds: any[]) =>
        cmds.map((cmd) => {
          const op = String(cmd[0]).toUpperCase();
          if (op === "SET") {
            const key = String(cmd[1]);
            if (cmd.includes("NX") && store.has(key)) return { result: null };
            store.set(key, String(cmd[2]));
            return { result: "OK" };
          }
          if (op === "GET") return { result: store.get(String(cmd[1])) ?? null };
          if (op === "EVAL") {
            const key = String(cmd[3]);
            const tok = String(cmd[4]);
            if (store.get(key) === tok) {
              store.delete(key);
              return { result: 1 };
            }
            return { result: 0 };
          }
          return { result: null };
        })
      );

      let inserts = 0;
      const invPoolSpy = vi.fn(async () => {});
      const edgeUrlMod = loadEdgeModule(
        "supabase/functions/_shared/urlValidation.ts",
        {},
        { SUPABASE_URL: "https://proj.supabase.co" }
      );
      const edgeMod = loadEdgeModule("supabase/functions/campaigns-action/manageHighlights.ts", {
        "../_shared/adPricing.ts": {
          computeHighlightTierDailyNgnEdge: () => 1000,
          convertUsdToNgnEdge: (n: number) => n * 1500,
          getUserCurrencyEdge: () => "NGN",
          MAX_AD_DURATION_DAYS: 90,
          resolveUserPricingCountryEdge: async () => "Nigeria",
        },
        "../_shared/categoryPool.ts": {
          invalidateHighlightsPoolCacheEdge: invPoolSpy,
          invalidateUserCampaignsCacheEdge: async () => {},
        },
        "../_shared/cors.ts": {
          isAdminEmail: () => false,
          errorResponse: (error: string, status = 400) =>
            new Response(JSON.stringify({ success: false, error }), { status }),
          jsonResponse: (data: any, status = 200) =>
            new Response(JSON.stringify(data), { status }),
        },
        "../_shared/rateLimit.ts": { upstashPipeline },
        "../_shared/urlValidation.ts": {
          validateTrustedMediaUrlEdge: edgeUrlMod.validateTrustedMediaUrlEdge,
          validateSafeUrl: edgeUrlMod.validateSafeUrl,
        },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
        "./manageShared.ts": {
          ensureActiveAdvertiser: async () => ({ ok: true }),
          checkCampaignQueueLimitEdge: async () => ({ ok: true }),
        },
      });

      const sb = {
        from: (table: string) => ({
          insert: () => {
            if (table === "news") inserts += 1;
            return {
              select: () => ({ single: async () => ({ data: { id: "edge-hl-1" }, error: null }) }),
            };
          },
          delete: () => ({ eq: () => ({ eq: async () => ({ error: null }) }) }),
        }),
      };

      const badNeg = await edgeMod.handleSubmitHighlight(sb, "u@paayh.com", {
        idempotencyKey: "edge_hl_key_1",
        highlightData: { title: "T", content: "C", customPriorityBid: -50, campaign_days: 2 },
      });
      expect(badNeg.status).toBe(400);
      expect(store.size).toBe(0);

      const badNan = await edgeMod.handleSubmitHighlight(sb, "u@paayh.com", {
        idempotencyKey: "edge_hl_key_1",
        highlightData: { title: "T", content: "C", bid_bonus: "not-a-number", campaign_days: 2 },
      });
      expect(badNan.status).toBe(400);

      const badHuge = await edgeMod.handleSubmitHighlight(sb, "u@paayh.com", {
        idempotencyKey: "edge_hl_key_1",
        highlightData: { title: "T", content: "C", customPriorityBid: 99_999_999, campaign_days: 2 },
      });
      expect(badHuge.status).toBe(400);

      const okRes = await edgeMod.handleSubmitHighlight(sb, "u@paayh.com", {
        idempotencyKey: "edge_hl_key_1",
        highlightData: { title: "T", content: "C", customPriorityBid: 500, campaign_days: 2 },
      });
      const okJson = await okRes.json();
      expect(okRes.status).toBe(200);
      expect(okJson.totalCost).toBe(3000);
      expect(inserts).toBe(1);

      const replayRes = await edgeMod.handleSubmitHighlight(sb, "u@paayh.com", {
        idempotencyKey: "edge_hl_key_1",
        highlightData: { title: "T", content: "C", customPriorityBid: 500, campaign_days: 2 },
      });
      const replayJson = await replayRes.json();
      expect(replayRes.status).toBe(200);
      expect(replayJson.replayed).toBe(true);
      expect(inserts).toBe(1);
      expect(invPoolSpy).not.toHaveBeenCalled();

      // Rejects arbitrary external image host via validateTrustedMediaUrlEdge
      const badExternalImg = await edgeMod.handleSubmitHighlight(sb, "u@paayh.com", {
        highlightData: {
          title: "T",
          content: "C",
          image_url: "https://evil.example.com/tracker.jpg",
          campaign_days: 2,
        },
      });
      expect(badExternalImg.status).toBe(400);
    });
  });

  describe("6. campaigns/cancel blocks permanent delete on live ads and preserves archived media", () => {
    it("returns 409 for permanent:true on live campaign and skips purgeStorageMedia when recovery_trash archived the row", async () => {
      const purgeSpy = vi.fn().mockResolvedValue([]);
      const archiveSpy = vi.fn().mockResolvedValue("batch-uuid-1");
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn().mockResolvedValue("owner@paayh.com") }));
      vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeSpy }));
      vi.doMock("@/lib/services/recoveryService", () => ({ archiveRowsToRecoveryTrash: archiveSpy }));
      vi.doMock("@/lib/bookmarks/bookmarkService", () => ({ clearAdBookmarks: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/redis", () => ({ default: { del: vi.fn(), incr: vi.fn() }, isRedisReady: () => false }));

      let draftRow: any = null;
      let activeRow: any = {
        id: "live-1",
        user_email: "owner@paayh.com",
        impressions: 1000,
        impression_count: 50,
        completed_at: null,
        ad_media: "https://proj.supabase.co/storage/v1/object/public/ad-media/live.mp4",
      };

      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [], error: null }),
            maybeSingle: vi.fn(async () => {
              if (table === "adds") return { data: draftRow, error: null };
              if (table === "addsactive") return { data: activeRow, error: null };
              return { data: null, error: null };
            }),
            delete: vi.fn(() => {
              const c: any = { eq: () => c, then: (r: any) => r({ error: null }) };
              return c;
            }),
          }),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/cancel/route");
      const blockedRes = await POST(
        new NextRequest("http://localhost/api/campaigns/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ adId: "live-1", permanent: true }),
        })
      );
      expect(blockedRes.status).toBe(409);
      expect(purgeSpy).not.toHaveBeenCalled();

      // Draft delete archived to recovery_trash -> must NOT purge storage media
      activeRow = null;
      draftRow = {
        id: "draft-1",
        user_email: "owner@paayh.com",
        ad_media: "https://proj.supabase.co/storage/v1/object/public/ad-media/draft.jpg",
      };
      const draftRes = await POST(
        new NextRequest("http://localhost/api/campaigns/cancel", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ adId: "draft-1" }),
        })
      );
      expect(draftRes.status).toBe(200);
      expect(archiveSpy).toHaveBeenCalledTimes(1);
      expect(purgeSpy).not.toHaveBeenCalled();
    });

    it("Web cancel blocks permanent:true on live newsactive & releases idempotency lock via Lua on pre-commit error; highlights/delete preserves archived media", async () => {
      const store = new Map<string, string>();
      const evalSpy = vi.fn(async (_lua: string, _n: number, key: string, tok: string) => {
        if (store.get(key) === tok) {
          store.delete(key);
          return 1;
        }
        return 0;
      });
      vi.doMock("@/lib/redis", () => ({
        default: {
          set: vi.fn(async (k: string, v: string, ...args: any[]) => {
            if (args.includes("NX") && store.has(k)) return null;
            store.set(k, String(v));
            return "OK";
          }),
          del: vi.fn(async () => 1),
          incr: vi.fn(async () => 1),
          eval: evalSpy,
        },
        isRedisReady: () => true,
      }));
      vi.doMock("@/lib/authHelper", () => ({ getAuthenticatedEmail: vi.fn().mockResolvedValue("owner@paayh.com") }));
      const purgeSpy = vi.fn().mockResolvedValue([]);
      vi.doMock("@/lib/utils/storageCleaner", () => ({ purgeStorageMedia: purgeSpy }));
      vi.doMock("@/lib/services/recoveryService", () => ({
        archiveRowsToRecoveryTrash: vi.fn().mockResolvedValue("trash-batch-1"),
      }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateAllHighlights: vi.fn().mockResolvedValue(undefined),
        invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/utils/cache/evictionRegistry", () => ({
        evictHighlightMetaFromL1Cache: vi.fn(),
      }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn(async () => {
              if (table === "newsactive") {
                return {
                  data: {
                    id: "hl-live-1",
                    user_email: "owner@paayh.com",
                    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
                    image_url: "https://proj.supabase.co/storage/v1/object/public/news/live.jpg",
                  },
                  error: null,
                };
              }
              return { data: null, error: null };
            }),
            delete: vi.fn(() => {
              const c: any = { eq: () => c, then: (r: any) => r({ error: null }) };
              return c;
            }),
          }),
        },
      }));

      const { POST: cancelPost } = await import("@/app/api/campaigns/cancel/route");
      const hlBlocked = await cancelPost(
        new NextRequest("http://localhost/api/campaigns/cancel", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "cancel_key_12345" },
          body: JSON.stringify({ adId: "hl-live-1", permanent: true }),
        })
      );
      expect(hlBlocked.status).toBe(409);
      expect(evalSpy).toHaveBeenCalledTimes(1);
      expect(store.size).toBe(0);

      const { DELETE: deleteHl } = await import("@/app/api/highlights/delete/route");
      const delRes = await deleteHl(
        new NextRequest("http://localhost/api/highlights/delete?id=hl-live-1", { method: "DELETE" })
      );
      expect(delRes.status).toBe(200);
      expect(purgeSpy).not.toHaveBeenCalled();
    });

    it("Edge cancel_ad blocks permanent:true on live ads and preserves storage media when recovery_trash archived the row", async () => {
      const storageRemoveSpy = vi.fn().mockResolvedValue({ error: null });
      const recoveryMod = loadEdgeModule("supabase/functions/_shared/recovery.ts", {});
      const engMod = loadEdgeModule("supabase/functions/campaigns-action/engagementManage.ts", {
        "https://esm.sh/@supabase/supabase-js@2": { createClient: () => ({}) },
        "../_shared/atwEngine.ts": { getScoreIncrementForStars: () => 0 },
        "../_shared/adPricing.ts": {},
        "../_shared/categoryPool.ts": {
          evictAdFromRedisCategoryPoolsEdge: async () => {},
          invalidateAdBudgetCacheEdge: async () => {},
          invalidateHighlightsPoolCacheEdge: async () => {},
          invalidateUserCampaignsCacheEdge: async () => {},
        },
        "../_shared/cors.ts": {
          errorResponse: (error: string, status = 400) =>
            new Response(JSON.stringify({ success: false, error }), { status }),
          jsonResponse: (data: any, status = 200) =>
            new Response(JSON.stringify(data), { status }),
        },
        "../_shared/completedAdSnapshot.ts": { buildCompletedAdSnapshot: (r: any) => r },
        "../_shared/rateLimit.ts": {
          checkEdgeRateLimit: async () => ({ allowed: true }),
          upstashPipeline: async () => [],
        },
        "../_shared/recovery.ts": recoveryMod,
        "./feedAds.ts": { evictAdFromEdgeL1FeedCaches: () => {} },
        "./feedHighlights.ts": { invalidateEdgeHighlightsPoolL1: () => {} },
        "./engagementHelpers.ts": {
          getEdgeReadOnlyClient: (s: any) => s,
          isAdminPauseStatementEdge: () => false,
          isMissingRpcError: () => false,
          isValidUuid: () => true,
        },
      });

      const makeEdgeSb = (mode: "live" | "draft", archiveErr: any = null) => ({
        storage: { from: () => ({ remove: storageRemoveSpy }) },
        rpc: async () => ({ error: null }),
        from: (table: string) => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: async () => {
                  if (mode === "live" && table === "addsactive") {
                    return {
                      data: {
                        id: "edge-live-1",
                        user_email: "owner@paayh.com",
                        impressions: 1000,
                        impression_count: 10,
                        completed_at: null,
                        ad_media: "https://proj.supabase.co/storage/v1/object/public/ad-media/live.mp4",
                      },
                      error: null,
                    };
                  }
                  if (mode === "draft" && table === "adds") {
                    return {
                      data: {
                        id: "edge-draft-1",
                        user_email: "owner@paayh.com",
                        ad_media: "https://proj.supabase.co/storage/v1/object/public/ad-media/draft.mp4",
                      },
                      error: null,
                    };
                  }
                  return { data: null, error: null };
                },
              }),
              neq: () => ({ limit: async () => ({ data: [], error: null }) }),
            }),
            like: () => ({ neq: () => ({ limit: async () => ({ data: [], error: null }) }) }),
          }),
          insert: async () => ({ error: archiveErr }),
          delete: () => ({
            eq: () => ({ eq: async () => ({ error: null }), then: (r: any) => r({ error: null }) }),
          }),
        }),
      });

      const blockedLive = await engMod.handlePauseOrCancel(
        makeEdgeSb("live"),
        "owner@paayh.com",
        "cancel_ad",
        { adId: "edge-live-1", permanent: true }
      );
      expect(blockedLive.status).toBe(409);
      expect(storageRemoveSpy).not.toHaveBeenCalled();

      // Draft archived cleanly -> storage NOT removed
      const draftArchivedOk = await engMod.handlePauseOrCancel(
        makeEdgeSb("draft", null),
        "owner@paayh.com",
        "cancel_ad",
        { adId: "edge-draft-1" }
      );
      expect(draftArchivedOk.status).toBe(200);
      expect(storageRemoveSpy).not.toHaveBeenCalled();
    });
  });

  describe("7. useAdSubmission helpers & campaigns/submit owner-checked Lua idempotency", () => {
    it("parses comma-formatted productPrice safely and hashes full intentSig across targeting/content/media/CTAs", async () => {
      const { parseFormattedProductPrice, computeAdSubmissionIntentSig } = await import(
        "@/components/Ad/useAdSubmission"
      );

      expect(parseFormattedProductPrice("1,500")).toBe(1500);
      expect(parseFormattedProductPrice("25,000")).toBe(25000);
      expect(parseFormattedProductPrice("₦12,345.50")).toBe(12345.5);
      expect(parseFormattedProductPrice("")).toBeNull();
      expect(parseFormattedProductPrice("1,2abc")).toBeNull();
      expect(parseFormattedProductPrice("-500")).toBeNull();

      const baseArgs: any = {
        editingId: null,
        adType: "product_sales",
        totalCost: 10000,
        costPerImpression: 100,
        isBiddingEnabled: false,
        bidPrice: 100,
        isAiContent: false,
        paymentMethod: "wallet",
        formSelections: {
          adContent: "A".repeat(80) + "_ORIGINAL_END",
          impressions: 100,
          campaignDays: 5,
          userFrequencyCap: 1,
          scheduledStartAt: "2027-01-01",
          targetingAll: false,
          country: "Nigeria",
          state: "Lagos",
          province: "",
          targetLocations: ["Ikeja"],
          gender: "All",
          ageRange: [18, 45],
          employmentStatus: "Employed",
          industry: ["Tech"],
          interest: ["Business"],
          lifestyle: [],
          behavior: [],
          personality: [],
          adMediaType: "image",
          existingMedia: "https://cdn.paayh.com/ad-media/a.jpg",
          adMediaFiles: [],
          adActionButtons: ["website"],
          actionDetails: { website: "https://shop.paayh.com" },
          pollQuestion: "",
          pollOptions: [],
          productName: "Watch",
          productPrice: "25,000",
          productCtaType: "Buy",
          productCtaLink: "https://shop.paayh.com/watch",
          displayMutualButton: true,
          allowBookmark: true,
          customSponsorName: "",
          customSponsorHandle: "",
        },
      };

      const sigBase = computeAdSubmissionIntentSig(baseArgs);
      expect(
        computeAdSubmissionIntentSig({
          ...baseArgs,
          formSelections: { ...baseArgs.formSelections, adContent: "A".repeat(80) + "_CHANGED_END" },
        })
      ).not.toBe(sigBase);
      expect(
        computeAdSubmissionIntentSig({
          ...baseArgs,
          formSelections: { ...baseArgs.formSelections, country: "Ghana" },
        })
      ).not.toBe(sigBase);
      expect(
        computeAdSubmissionIntentSig({
          ...baseArgs,
          formSelections: { ...baseArgs.formSelections, userFrequencyCap: 3 },
        })
      ).not.toBe(sigBase);
    });

    it("campaigns/submit releases idempotency lock via owner-checked Lua on pre-commit error and replays on committed retry", async () => {
      const store = new Map<string, string>();
      const evalSpy = vi.fn(async (_lua: string, _n: number, key: string, tok: string) => {
        if (store.get(key) === tok) {
          store.delete(key);
          return 1;
        }
        return 0;
      });
      const redisMock = {
        set: vi.fn(async (k: string, v: string, ...args: any[]) => {
          if (args.includes("NX") && store.has(k)) return null;
          store.set(k, String(v));
          return "OK";
        }),
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        del: vi.fn(async () => 1),
        incr: vi.fn(async () => 1),
        eval: evalSpy,
      };
      let shouldFailUpsert = true;
      let upserts = 0;

      vi.doMock("@/lib/redis", () => ({ default: redisMock, isRedisReady: () => true }));
      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn().mockResolvedValue("u@paayh.com"),
        isAdminEmail: vi.fn().mockReturnValue(false),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({ checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }) }));
      vi.doMock("@/lib/utils/cache", () => ({
        evictAdFromL1FeedCaches: vi.fn(),
        invalidateCachedUserCampaigns: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/auth/userIdResolver", () => ({ primeUserIdCache: vi.fn(), resolveUserIdByEmail: async () => "uid-1" }));
      vi.doMock("@/lib/webhookDispatcher", () => ({ dispatchNotificationWebhook: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/security/consentLog", () => ({ recordUserConsent: vi.fn().mockResolvedValue(undefined) }));
      vi.doMock("@/lib/ads/queueLimits", () => ({ evaluateCampaignQueueLimits: vi.fn().mockReturnValue({ canSubmitNew: true }) }));
      vi.doMock("@/lib/utils/dbAdmin", () => ({
        default: {
          from: (table: string) => ({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockResolvedValue({ data: [], error: null }),
            maybeSingle: vi.fn().mockResolvedValue({
              data: table === "users" ? { id: "uid-1", country: "Nigeria", ad_account_status: "active", mutuals: [] } : null,
              error: null,
            }),
            upsert: vi.fn(async () => {
              upserts += 1;
              return shouldFailUpsert
                ? { error: { message: "transient db error" } }
                : { error: null };
            }),
            insert: vi.fn().mockResolvedValue({ error: null }),
          }),
        },
      }));

      const { POST } = await import("@/app/api/campaigns/submit/route");
      const reqBody = {
        idempotencyKey: "ad_sub_idem_test_1",
        adData: {
          adType: "business",
          impressions: 100,
          campaignDays: 3,
          costPerImpression: 76,
          totalCost: 7600,
          adContent: "Hello world",
        },
      };

      // Pre-commit DB failure -> 500 AND lock released via Lua
      const failRes = await POST(
        new NextRequest("http://localhost/api/campaigns/submit", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "ad_sub_idem_test_1" },
          body: JSON.stringify(reqBody),
        })
      );
      expect(failRes.status).toBe(500);
      expect(evalSpy).toHaveBeenCalledTimes(1);
      expect(store.size).toBe(0);

      // Retry succeeds -> lock NOT released (committed), result cached
      shouldFailUpsert = false;
      const okRes = await POST(
        new NextRequest("http://localhost/api/campaigns/submit", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "ad_sub_idem_test_1" },
          body: JSON.stringify(reqBody),
        })
      );
      expect(okRes.status).toBe(200);
      expect(evalSpy).toHaveBeenCalledTimes(1);

      // Duplicate retry returns cached 200 replayed:true without extra upsert
      const replayRes = await POST(
        new NextRequest("http://localhost/api/campaigns/submit", {
          method: "POST",
          headers: { "content-type": "application/json", "x-idempotency-key": "ad_sub_idem_test_1" },
          body: JSON.stringify(reqBody),
        })
      );
      const replayJson = await replayRes.json();
      expect(replayRes.status).toBe(200);
      expect(replayJson.replayed).toBe(true);
      expect(upserts).toBe(2);
    });
  });
});
