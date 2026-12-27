import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  MemoryDailyBudgetTracker,
  decodeHtmlEntities,
  validateLibreTranslateUrl,
} from "@/lib/i18n/translateProviderUtils";

function listSourceFiles(dir: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listSourceFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe("P0-12: Portal translate='no' guards & /api/translate hardening", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.LIBRETRANSLATE_URL;
    delete process.env.LIBRETRANSLATE_API_KEY;
    delete process.env.GOOGLE_TRANSLATE_API_KEY;
    delete process.env.DEEPL_API_KEY;
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = { ...originalEnv };
    vi.unstubAllGlobals();
  });

  describe("Portal translation protection coverage", () => {
    it("every createPortal file across app/ and components/ carries translate='no' guards", () => {
      const root = process.cwd();
      const files = [
        ...listSourceFiles(path.join(root, "app")),
        ...listSourceFiles(path.join(root, "components")),
      ];
      const portalFiles = files.filter((file) =>
        /\bcreatePortal\s*\(/.test(fs.readFileSync(file, "utf8"))
      );
      expect(portalFiles.length).toBeGreaterThanOrEqual(14);

      for (const file of portalFiles) {
        const rel = path.relative(root, file).replace(/\\/g, "/");
        const src = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
        const matches = [...src.matchAll(/\bcreatePortal\s*\(/g)];
        expect(matches.length, rel).toBeGreaterThan(0);

        for (const match of matches) {
          const start = match.index ?? 0;
          const callSnippet = src.slice(start, start + 500);
          const hasInlineGuard =
            callSnippet.includes('translate="no"') && callSnippet.includes("notranslate");
          const hasGuardedVar =
            (callSnippet.includes("createPortal(pinPromptModal") ||
              callSnippet.includes("createPortal(modal,") ||
              callSnippet.includes("createPortal(modalContent,")) &&
            src.includes('translate="no"') &&
            src.includes("notranslate");
          const hasContentRootGuard =
            callSnippet.includes('translate="no"') &&
            (callSnippet.includes("notranslate") ||
              src.includes('className={`${styles.textReaderTopBar} notranslate`}') ||
              src.includes('className={`${styles.lightboxTopBar} notranslate`}') ||
              src.includes('className={`${hlStyles.lightboxTopBar} notranslate`}') ||
              src.includes('className={`${styles.popoverHeader} notranslate`}') ||
              src.includes('className={`${styles.popoverMetaRow} notranslate`}'));

          expect(
            hasInlineGuard || hasGuardedVar || hasContentRootGuard,
            `Unguarded createPortal in ${rel}`
          ).toBe(true);
        }
      }
    });

    it("locks nested financial/PIN/auth modal & field roots with notranslate + translate='no' + lang='en' + dir='ltr'", () => {
      const files = [
        "components/DashboardClient/WalletPinModal.tsx",
        "components/DashboardClient/SendMoneyModal.tsx",
        "components/DashboardClient/WithdrawalModal.tsx",
        "components/ui/TransferSuccessModal.tsx",
        "components/AgentSystem/AgentNetworkModal.tsx",
        "components/ui/PaymentConfirmationModal.tsx",
        "components/ui/WalletPinField.tsx",
      ];
      for (const rel of files) {
        const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
        expect(src, rel).toContain("notranslate");
        expect(src, rel).toContain('translate="no"');
        expect(src, rel).toContain('lang="en"');
        expect(src, rel).toContain('dir="ltr"');
      }
    });

    it("does not force lang='en' onto arbitrary user-written ad text, captions, or bios in content portals", () => {
      const checks: Array<{ file: string; userNode: string; chromeNode: string }> = [
        {
          file: "components/ui/ad-card/AdTextReaderModal.tsx",
          userNode: 'className={styles.textReaderContent} translate="yes" dir="auto"',
          chromeNode: 'className={`${styles.textReaderTopBar} notranslate`} translate="no" lang="en" dir="ltr"',
        },
        {
          file: "components/ui/HighlightCard.tsx",
          userNode: "dir={highlightTextDir}",
          chromeNode: 'className={`${hlStyles.lightboxTopBar} notranslate`} translate="no" lang="en" dir="ltr"',
        },
        {
          file: "components/ui/AdvertiserHoverCard.tsx",
          userNode: 'className={styles.popoverBio} translate="yes" dir="auto"',
          chromeNode: 'className={`${styles.popoverMetaRow} notranslate`} translate="no" lang="en" dir="ltr"',
        },
        {
          file: "components/ui/AdCardModals.tsx",
          userNode: 'translate="no"',
          chromeNode: 'className={`${styles.lightboxTopBar} notranslate`} translate="no" lang="en" dir="ltr"',
        },
      ];
      for (const { file, userNode, chromeNode } of checks) {
        const src = fs.readFileSync(path.join(process.cwd(), file), "utf8");
        expect(src, file).toContain(userNode);
        expect(src, file).toContain(chromeNode);
      }
    });
  });

  describe("validateLibreTranslateUrl (SSRF & transport guard)", () => {
    it("allows valid HTTPS URLs in both production and development", () => {
      expect(validateLibreTranslateUrl("https://libre.example.test/", "production")).toBe(
        "https://libre.example.test"
      );
      expect(validateLibreTranslateUrl("https://translate.paayh.com/api/", "production")).toBe(
        "https://translate.paayh.com/api"
      );
      expect(validateLibreTranslateUrl("https://libre.example.test", "test")).toBe(
        "https://libre.example.test"
      );
    });

    it("allows HTTP loopback only outside production", () => {
      expect(validateLibreTranslateUrl("http://localhost:5000", "development")).toBe(
        "http://localhost:5000"
      );
      expect(validateLibreTranslateUrl("http://127.0.0.1:5000/", "test")).toBe(
        "http://127.0.0.1:5000"
      );
      expect(validateLibreTranslateUrl("http://[::1]:5000", "development")).toBe(
        "http://[::1]:5000"
      );
      expect(validateLibreTranslateUrl("http://localhost:5000", "production")).toBeNull();
      expect(validateLibreTranslateUrl("http://127.0.0.1:5000", "production")).toBeNull();
      expect(validateLibreTranslateUrl("http://libre.example.test", "development")).toBeNull();
    });

    it("blocks metadata, link-local, RFC1918, loopback, ULA, credentials, and obfuscated IPs", () => {
      const alwaysBlocked = [
        "http://169.254.169.254/latest/meta-data",
        "https://169.254.169.254",
        "https://2852039166", // decimal 169.254.169.254
        "https://0xa9fea9fe", // hex 169.254.169.254
        "https://[::ffff:169.254.169.254]",
        "https://[::a9fe:a9fe]", // IPv4-compatible IPv6 169.254.169.254
        "https://[64:ff9b::169.254.169.254]", // NAT64 well-known prefix embedding metadata IP
        "https://[64:ff9b:1::10.0.0.1]", // NAT64 local-use prefix
        "https://[2002:a9fe:a9fe::1]", // 6to4 embedding 169.254.169.254
        "https://[ff02::1]", // IPv6 multicast
        "https://[100::1]", // IPv6 discard-only
        "https://metadata.google.internal",
        "https://0.0.0.0:5000",
        "https://[fe80::1]",
        "https://user:pass@libre.example.test",
        "file:///etc/passwd",
        "https://libre.example.test?foo=bar",
        "https://libre.example.test#frag",
        "not-a-url",
      ];
      for (const bad of alwaysBlocked) {
        expect(validateLibreTranslateUrl(bad, "development"), `dev: ${bad}`).toBeNull();
        expect(validateLibreTranslateUrl(bad, "production"), `prod: ${bad}`).toBeNull();
      }

      const prodBlocked = [
        "https://localhost",
        "https://127.0.0.1",
        "https://[::1]",
        "https://10.0.0.5",
        "https://172.16.0.1",
        "https://172.31.255.255",
        "https://192.168.1.10",
        "https://100.64.0.1",
        "https://198.18.0.1", // RFC2544 benchmarking
        "https://[::ffff:10.0.0.1]",
        "https://[64:ff9b::10.0.0.1]",
        "https://[2002:0a00:0001::1]",
        "https://[2001:db8::1]", // documentation prefix
        "https://[fd00::1]",
        "https://libre.internal",
        "https://libre.local",
      ];
      for (const bad of prodBlocked) {
        expect(validateLibreTranslateUrl(bad, "production"), `prod: ${bad}`).toBeNull();
      }
    });
  });

  describe("decodeHtmlEntities (Google Translate v2 single-pass)", () => {
    it("decodes named, decimal, and hex entities without double-unescaping", () => {
      expect(decodeHtmlEntities("It&#39;s &quot;great&quot; &amp; &lt;fast&gt; &#x27;ok&#x27; &#8217;"))
        .toBe("It's \"great\" & <fast> 'ok' \u2019");
      expect(decodeHtmlEntities("&amp;#39; &amp;lt;script&amp;gt;")).toBe("&#39; &lt;script&gt;");
      expect(decodeHtmlEntities("a&nbsp;b")).toBe("a\u00a0b");
      // Invalid / null / surrogate numeric entities stay intact
      expect(decodeHtmlEntities("&#0; &#x0; &#999999999; &#xD800;")).toBe(
        "&#0; &#x0; &#999999999; &#xD800;"
      );
    });
  });

  describe("POST /api/translate hardening", () => {
    function setupMocks(opts?: {
      redisReady?: boolean;
      redisGet?: ReturnType<typeof vi.fn>;
      redisSet?: ReturnType<typeof vi.fn>;
      redisEval?: ReturnType<typeof vi.fn>;
      checkRateLimit?: ReturnType<typeof vi.fn>;
    }) {
      const redisGet = opts?.redisGet ?? vi.fn(async () => null);
      const redisSet = opts?.redisSet ?? vi.fn(async () => "OK");
      const checkRateLimit = opts?.checkRateLimit ?? vi.fn(async () => ({ allowed: true }));
      const redisMock: Record<string, unknown> = { get: redisGet, set: redisSet };
      if (opts?.redisEval) {
        redisMock.eval = opts.redisEval;
      }

      vi.doMock("@/lib/authHelper", () => ({
        getAuthenticatedEmail: vi.fn(async () => "user@paayh.com"),
      }));
      vi.doMock("@/lib/edgeRateLimit", () => ({
        checkRateLimit,
      }));
      vi.doMock("@/lib/redis", () => ({
        default: redisMock,
        isRedisReady: vi.fn(() => opts?.redisReady ?? true),
      }));

      return { redisGet, redisSet, checkRateLimit };
    }

    it("sends DeepL auth in header, protects immutable tokens, sets redirect:'error', and uses versioned 7-day cache key", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      const { redisSet } = setupMocks({ redisReady: true });

      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe("https://api-free.deepl.com/v2/translate");
        expect(url).not.toContain("test-key:fx");
        expect(init?.redirect).toBe("error");
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe("DeepL-Auth-Key test-key:fx");
        const body = JSON.parse(String(init?.body || "{}"));
        expect(body.source_lang).toBeUndefined();
        return new Response(
          JSON.stringify({
            translations: [
              {
                text: `L'offre "flash" & ${body.text[0]}`,
                detected_source_language: "EN",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");
      const req = new NextRequest("http://localhost/api/translate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Pay ₦15,000 today!",
          targetLang: "fr",
          scope: "ad_content",
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.provider).toBe("deepl");
      expect(json.integrityFallback).toBe(false);
      expect(json.detectedSourceLang).toBe("en");
      expect(json.translatedText).toBe('L\'offre "flash" & Pay ₦15,000 today!');

      expect(redisSet).toHaveBeenCalledTimes(1);
      const [cacheKey, cachedVal, exFlag, ttl] = redisSet.mock.calls[0];
      expect(cacheKey).toMatch(/^translate:v3:g2:auto:fr:deepl:[0-9a-f]{64}$/);
      expect(cachedVal).toBe('L\'offre "flash" & Pay ₦15,000 today!');
      expect(exFlag).toBe("EX");
      expect(ttl).toBe(60 * 60 * 24 * 7);
    });

    it("auto-detects source language for targetLang='en' (non-English -> English) and flags sameLanguage", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      const { redisSet } = setupMocks({ redisReady: true });

      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || "{}"));
        expect(body.source_lang).toBeUndefined();
        expect(body.target_lang).toBe("EN-US");
        return new Response(
          JSON.stringify({
            translations: [
              {
                text: "Fast delivery in Lagos!",
                detected_source_language: "FR",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");
      const res = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Livraison rapide à Lagos !",
            targetLang: "en",
            scope: "ad_content",
          }),
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.translatedText).toBe("Fast delivery in Lagos!");
      expect(json.detectedSourceLang).toBe("fr");
      expect(json.sameLanguage).toBe(false);
      expect(redisSet.mock.calls[0][0]).toMatch(
        /^translate:v3:g2:auto:en:deepl:[0-9a-f]{64}$/
      );

      // Explicit sourceLang === targetLang short-circuits without hitting the provider
      fetchMock.mockClear();
      const sameRes = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Hello world",
            sourceLang: "en",
            targetLang: "en",
            scope: "ad_content",
          }),
        })
      );
      expect(sameRes.status).toBe(200);
      const sameJson = await sameRes.json();
      expect(sameJson.provider).toBe("none");
      expect(sameJson.sameLanguage).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("uses only DeepL and ignores Google Translate and LibreTranslate env vars", async () => {
      process.env.GOOGLE_TRANSLATE_API_KEY = "AIzaIgnoredKey";
      process.env.LIBRETRANSLATE_URL = "https://libre.example.test";
      setupMocks({ redisReady: false });

      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");
      const res = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "Hello from Paayh",
            targetLang: "fr",
            scope: "ad_content",
          }),
        })
      );
      expect(res.status).toBe(503);
      const json = await res.json();
      expect(json.code).toBe("TRANSLATION_PROVIDER_NOT_CONFIGURED");
      expect(json.message).toBe("Translation unavailable. Try again later.");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("passes redirect:'error' and AbortSignal to DeepL", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      setupMocks({ redisReady: false });

      const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
        expect(url).toBe("https://api-free.deepl.com/v2/translate");
        expect(init?.redirect).toBe("error");
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        const body = JSON.parse(String(init?.body || "{}"));
        return new Response(
          JSON.stringify({ translations: [{ text: `Bonjour ${body.text[0]}` }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");
      const res = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Sneakers", targetLang: "fr", scope: "ad_content" }),
        })
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.provider).toBe("deepl");
      expect(json.translatedText).toBe("Bonjour Sneakers");
    });

    it("aborts hanging outbound DeepL fetches after 4500ms and returns 502 with short friendly message", async () => {
      vi.useFakeTimers();
      process.env.DEEPL_API_KEY = "test-key:fx";
      setupMocks({ redisReady: false });

      let aborted = false;
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            const err = new Error("The operation was aborted.");
            err.name = "AbortError";
            reject(err);
          });
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");
      const pending = POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Fresh leather shoes", targetLang: "fr", scope: "ad_content" }),
        })
      );

      await vi.advanceTimersByTimeAsync(4600);
      const res = await pending;
      expect(aborted).toBe(true);
      expect(res.status).toBe(502);
      const json = await res.json();
      expect(json.code).toBe("TRANSLATION_PROVIDER_UNAVAILABLE");
      expect(json.message).toBe("Translation unavailable. Try again later.");
    });

    it("coalesces concurrent identical requests into a single outbound provider call", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      setupMocks({ redisReady: false });

      let releaseFetch!: (res: Response) => void;
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            releaseFetch = resolve;
          })
      );
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");
      const makeReq = () =>
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Limited drop!", targetLang: "fr", scope: "ad_content" }),
        });

      const promises = [POST(makeReq()), POST(makeReq()), POST(makeReq()), POST(makeReq()), POST(makeReq())];
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 15));

      expect(fetchMock).toHaveBeenCalledTimes(1);
      releaseFetch(
        new Response(JSON.stringify({ translations: [{ text: "Edition limitee !" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );

      const responses = await Promise.all(promises);
      for (const r of responses) {
        expect(r.status).toBe(200);
        const json = await r.json();
        expect(json.translatedText).toBe("Edition limitee !");
      }
    });

    it("applies both per-IP (120/min) and per-user (20/min) rate limits", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      const { checkRateLimit } = setupMocks({ redisReady: false });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          new Response(JSON.stringify({ translations: [{ text: "Salut" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        )
      );

      const { POST } = await import("@/app/api/translate/route");
      const res = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Hello", targetLang: "fr", scope: "ad_content" }),
        })
      );
      expect(res.status).toBe(200);
      expect(checkRateLimit).toHaveBeenCalledTimes(2);
      expect(checkRateLimit.mock.calls[0][1]).toMatchObject({
        limit: 120,
        windowSeconds: 60,
        identifierPrefix: "translate_post_ip",
      });
      expect(checkRateLimit.mock.calls[1][1]).toMatchObject({
        limit: 20,
        windowSeconds: 60,
        identifierPrefix: "translate_post",
        identifier: "user@paayh.com",
      });
    });

    it("enforces Redis atomic daily character budget and returns 429 with Retry-After", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      const redisEval = vi.fn(async () => [0, "user", 49500]);
      setupMocks({ redisReady: true, redisEval });
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");
      const res = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "A".repeat(600),
            targetLang: "fr",
            scope: "ad_content",
          }),
        })
      );
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
      const json = await res.json();
      expect(json.code).toBe("TRANSLATION_BUDGET_EXCEEDED");
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("enforces in-memory daily character budget fallback when Redis eval is unavailable and skips budget on unsupported pcm", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      setupMocks({ redisReady: false });
      const fetchMock = vi.fn(async () =>
        new Response(JSON.stringify({ translations: [{ text: "ok" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");

      // Exhaust 50,000 char/user/day budget using 33 x 1500 = 49,500 chars + 1 x 500 = 50,000
      for (let i = 0; i < 33; i++) {
        const res = await POST(
          new NextRequest("http://localhost/api/translate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              text: `${String(i).padStart(2, "0")}${"x".repeat(1498)}`,
              targetLang: "fr",
              scope: "ad_content",
            }),
          })
        );
        expect(res.status).toBe(200);
      }

      // Unsupported pcm with DeepL returns 502 without charging the remaining 500 chars
      const pcmRes = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "y".repeat(500),
            targetLang: "pcm",
            scope: "ad_content",
          }),
        })
      );
      expect(pcmRes.status).toBe(502);
      const pcmJson = await pcmRes.json();
      expect(pcmJson.message).toBe("Translation unavailable. Try again later.");

      // Next 501 chars exceed 50,000 -> 429
      const overRes = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            text: "z".repeat(501),
            targetLang: "fr",
            scope: "ad_content",
          }),
        })
      );
      expect(overRes.status).toBe(429);
      const overJson = await overRes.json();
      expect(overJson.code).toBe("TRANSLATION_BUDGET_EXCEEDED");
      expect(fetchMock).toHaveBeenCalledTimes(33);
    });

    it("cancels non-OK provider response body streams to prevent socket leaks", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      setupMocks({ redisReady: false });

      const cancelSpy = vi.fn(async () => {});
      const fakeResponse = {
        ok: false,
        status: 500,
        body: { cancel: cancelSpy },
        json: vi.fn(async () => ({ error: "boom" })),
      } as unknown as Response;
      vi.stubGlobal("fetch", vi.fn(async () => fakeResponse));

      const { POST } = await import("@/app/api/translate/route");
      const res = await POST(
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Error body test", targetLang: "fr", scope: "ad_content" }),
        })
      );
      expect(res.status).toBe(502);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
    });

    it("refunds race-losing single-flight callers in Redis so only the leader pays budget", async () => {
      process.env.DEEPL_API_KEY = "test-key:fx";
      let releaseEval!: () => void;
      let evalCalls = 0;
      const redisEval = vi.fn(async (script: string) => {
        if (script.includes("INCRBY")) {
          evalCalls += 1;
          if (evalCalls <= 2) {
            // Delay both callers so both miss the initial inFlightTranslations check simultaneously
            await new Promise<void>((resolve) => {
              if (evalCalls === 2) {
                releaseEval();
                resolve();
              } else {
                releaseEval = resolve;
              }
            });
          }
          return [1, "ok", 10];
        }
        // Refund script
        return 1;
      });
      setupMocks({ redisReady: true, redisEval });

      let releaseFetch!: (res: Response) => void;
      const fetchMock = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            releaseFetch = resolve;
          })
      );
      vi.stubGlobal("fetch", fetchMock);

      const { POST } = await import("@/app/api/translate/route");
      const makeReq = () =>
        new NextRequest("http://localhost/api/translate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "Race test!", targetLang: "fr", scope: "ad_content" }),
        });

      const p1 = POST(makeReq());
      const p2 = POST(makeReq());
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchMock).toHaveBeenCalledTimes(1);

      releaseFetch(
        new Response(JSON.stringify({ translations: [{ text: "Test de course !" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      const debitCalls = redisEval.mock.calls.filter((c) => String(c[0]).includes("INCRBY"));
      const refundCalls = redisEval.mock.calls.filter((c) => String(c[0]).includes("subKey"));
      expect(debitCalls).toHaveLength(2);
      expect(refundCalls).toHaveLength(1);
    });

    it("does not evict or reset the in-memory global daily budget under unique-user churn", () => {
      // maxUserEntries=3 forces pruning repeatedly before global limit (1000) is reached
      const tracker = new MemoryDailyBudgetTracker(3, 500, 1000);
      const day = "2026-12-26";

      for (let i = 0; i < 10; i++) {
        const res = tracker.consume(`user${i}@paayh.com`, 100, day, 3600);
        expect(res.allowed, `user${i}`).toBe(true);
      }

      // Global budget is now exactly 1000/1000; next unique user MUST be rejected with scope='global'
      const overflow = tracker.consume("overflow@paayh.com", 1, day, 3600);
      expect(overflow).toEqual({ allowed: false, scope: "global", retryAfter: 3600 });

      // Refunding a race-loser frees exact capacity without going negative
      tracker.refund("user9@paayh.com", 50, day);
      expect(tracker.consume("after-refund@paayh.com", 50, day, 3600).allowed).toBe(true);
      expect(tracker.consume("after-refund-2@paayh.com", 1, day, 3600)).toEqual({
        allowed: false,
        scope: "global",
        retryAfter: 3600,
      });

      // Next UTC day resets cleanly
      expect(tracker.consume("overflow@paayh.com", 100, "2026-12-27", 3600).allowed).toBe(true);
    });
  });
});
