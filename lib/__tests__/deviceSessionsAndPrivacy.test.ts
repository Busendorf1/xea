import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";

describe("Privacy Shield, no-store HTML headers & Active Device Sessions", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("configures Cache-Control: no-store headers on authenticated HTML routes without polluting rewrites()", async () => {
    const nextConfigMod = await import("../../next.config");
    const cfg = nextConfigMod.default as any;
    const rewrites = await cfg.rewrites();
    expect(Array.isArray(rewrites)).toBe(true);
    expect(rewrites.every((r: any) => typeof r.destination === "string")).toBe(true);

    const headers = await cfg.headers();
    const sources = headers.map((h: any) => h.source);
    for (const required of ["/logged-in", "/admin", "/user/:path*", "/statement", "/profile", "/myads"]) {
      const entry = headers.find((h: any) => h.source === required);
      expect(entry).toBeDefined();
      const cc = entry.headers.find((kv: any) => kv.key === "Cache-Control");
      expect(cc?.value).toContain("no-store");
    }
    expect(sources).toContain("/cdn/storage/:path*");
  }, 30_000);

  it("mounts PrivacyScreenShield in RootLayout and protects authenticated HTML responses in middleware.ts", () => {
    const rootLayout = fs.readFileSync(path.join(process.cwd(), "app/layout.tsx"), "utf8");
    const shieldSrc = fs.readFileSync(
      path.join(process.cwd(), "components/ui/PrivacyScreenShield.tsx"),
      "utf8"
    );
    const mwSrc = fs.readFileSync(path.join(process.cwd(), "middleware.ts"), "utf8");

    expect(rootLayout).toContain("PrivacyScreenShield");
    expect(shieldSrc).toContain("visibilitychange");
    expect(shieldSrc).toContain("event.persisted");
    expect(mwSrc).toContain("applyNoStoreHtmlHeaders");
    expect(mwSrc).toContain("isAuthenticatedHtmlPath");
    expect(mwSrc).toContain("paayh_device_id");
  });

  it("hashes device IDs, omits raw IP from session metadata, and handles GET/POST /api/profile/sessions", async () => {
    const redisStore = new Map<string, string>();
    const mockPipe = {
      set: vi.fn((k: string, v: string) => {
        redisStore.set(k, v);
        return mockPipe;
      }),
      exec: vi.fn(async () => []),
    };

    const { hashDeviceId, parseDeviceMetadata } = await import("../security/deviceSessions");
    const devA = "11111111-1111-4111-8111-111111111111";
    const devB = "22222222-2222-4222-8222-222222222222";
    const hashA = hashDeviceId(devA);
    const hashB = hashDeviceId(devB);
    expect(hashA).toMatch(/^[a-f0-9]{64}$/);
    expect(hashA).not.toContain(devA);

    const metaReq = new NextRequest("https://paayh.com/api/profile/sessions", {
      headers: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36",
        "x-vercel-ip-city": "Abuja",
        "x-vercel-ip-country": "NG",
        "x-forwarded-for": "197.210.55.12",
      },
    });
    const meta = parseDeviceMetadata(metaReq);
    expect(meta.deviceName).toBe("Chrome on Windows");
    expect(meta.os).toBe("Windows");
    expect(meta.clientType).toBe("web");
    expect(meta.approxLocation).toBe("Abuja, NG");
    expect(JSON.stringify(meta)).not.toContain("197.210.55.12");

    vi.doMock("@/lib/authHelper", () => ({
      getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
      revokeUserTokensLocally: vi.fn(),
    }));
    vi.doMock("@/lib/edgeRateLimit", () => ({
      checkRateLimit: vi.fn(async () => ({ allowed: true })),
    }));
    vi.doMock("@/lib/redis", () => ({
      default: {
        get: vi.fn(async (k: string) => redisStore.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          redisStore.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => {
          redisStore.delete(k);
          return 1;
        }),
        pipeline: vi.fn(() => mockPipe),
      },
      isRedisReady: () => true,
    }));

    const rpcMock = vi.fn(async (fn: string, params: Record<string, unknown>) => {
      if (fn === "upsert_user_session_atomic") {
        return { data: { success: true, revoked: false, sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }, error: null };
      }
      if (fn === "revoke_user_session_atomic") {
        expect(params.p_revoke_all_others).toBe(true);
        expect(params.p_current_device_id).toBe(hashA);
        return { data: { success: true, revokedCount: 1, revokedDeviceIds: [hashB] }, error: null };
      }
      return { data: null, error: null };
    });

    vi.doMock("@/lib/utils/dbAdmin", () => ({
      default: {
        rpc: rpcMock,
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              is: vi.fn(() => ({
                order: vi.fn(() => ({
                  limit: vi.fn(async () => ({
                    data: [
                      {
                        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                        device_id: hashA,
                        device_name: "Chrome on Windows",
                        os: "Windows",
                        client_type: "web",
                        approx_location: "Abuja, NG",
                        last_active_at: new Date().toISOString(),
                        created_at: new Date().toISOString(),
                      },
                      {
                        id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                        device_id: hashB,
                        device_name: "Paayh iOS App",
                        os: "iOS",
                        client_type: "ios",
                        approx_location: "Lagos, NG",
                        last_active_at: new Date().toISOString(),
                        created_at: new Date().toISOString(),
                      },
                    ],
                    error: null,
                  })),
                })),
              })),
            })),
          })),
        })),
      },
    }));

    const { GET, POST } = await import("../../app/api/profile/sessions/route");

    const getRes = await GET(
      new NextRequest("https://paayh.com/api/profile/sessions", {
        headers: { cookie: `paayh_device_id=${devA}` },
      })
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toContain("no-store");
    const getBody = await getRes.json();
    expect(getBody.sessions).toHaveLength(2);
    expect(getBody.sessions.find((s: any) => s.deviceName === "Chrome on Windows").isCurrent).toBe(true);
    expect(getBody.sessions.find((s: any) => s.deviceName === "Paayh iOS App").isCurrent).toBe(false);

    const postRes = await POST(
      new NextRequest("https://paayh.com/api/profile/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: `paayh_device_id=${devA}`,
        },
        body: JSON.stringify({ revokeAllOthers: true }),
      })
    );
    expect(postRes.status).toBe(200);
    const postBody = await postRes.json();
    expect(postBody.revokedCount).toBe(1);
    expect(postBody.revokedCurrent).toBe(false);
    const revVal = redisStore.get(`session:revoked_dev:user@paayh.com:${hashB}`);
    expect(revVal).toMatch(/^\d{13,}$/);
    expect(Number(revVal)).toBeGreaterThanOrEqual(1_000_000_000_000);
    expect(Number(revVal)).toBeLessThanOrEqual(Date.now());
  });
});
