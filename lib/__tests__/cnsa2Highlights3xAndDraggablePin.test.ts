import { describe, it, expect } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import {
  computeFeedRetargetDailyCost,
  interleaveSafeFeedHighlights,
  resolveHighlightBrandKey,
} from "../highlights/highlightLifecycle";
import {
  mapRawHighlightsToAds,
  recordFeedHighlightExposure24h,
  markFeedHighlightSeen24h,
  FEED_HIGHLIGHT_EXPOSURE_STORAGE_KEY,
} from "../hooks/useFeedHighlights";
import {
  encryptSensitiveField,
  decryptSensitiveField,
  hashWalletPinAsync,
  verifyWalletPinAsync,
  hashPassphraseOneWay,
  blindHashPIICnsa2,
  matchesBlindOrSqlPhoneHash,
} from "../security/piiCrypto";
import {
  CNSA2_HKDF_INFO_PII_V2,
  ENCRYPTION_PREFIX_V2,
  getRuntimePqcPosture,
  hkdfSha384,
} from "../security/cnsa2Crypto";
import {
  signAdImpressionToken,
  signAdViewStartToken,
  verifyHmacSignature,
  getEarnTokenSecret,
} from "../targeting/tokensAndGeo";
import {
  computeTelemetryDigest,
  generateInteractionProof,
  verifyInteractionProof,
} from "../security/proofOfHuman";

describe("3x Feed Highlight Tier (₦189,062.50), Draggable Wallet PIN Modal & NSA CNSA 2.0 Cryptography", () => {
  describe("1. 3x Feed Highlight Tier (₦189,062.50 / $567.19) shows 3 times in 24h", () => {
    it("computes exact 1x/2x/3x retarget costs and allows 3 spaced appearances within 24h", () => {
      expect(computeFeedRetargetDailyCost(1, 25000)).toBe(25000);
      expect(computeFeedRetargetDailyCost(2, 25000)).toBe(68750);
      expect(computeFeedRetargetDailyCost(3, 25000)).toBe(189062.5);
      expect(computeFeedRetargetDailyCost(3, 75)).toBe(567.19);

      const ads = Array.from({ length: 15 }, (_, i) => ({ id: `ad-${i + 1}` }));
      const hl3x = {
        id: "hl-3x-tier",
        highlight_type: "feed",
        daily_retarget_cap: 3,
        bid_price: 189062.5,
        custom_brand_name: "AcmeBrand",
      };
      const brandKey = resolveHighlightBrandKey(hl3x);
      const t0 = 1_800_000_000_000;
      const HOUR = 60 * 60 * 1000;

      // 1st appearance at t = 0h
      const feed1 = interleaveSafeFeedHighlights(ads, [hl3x], {
        adsSeenIn24h: 0,
        highlightsSeenIn24h: 0,
        brandSeenCounts24h: {},
        highlightExposureHistory: [],
        nowMs: t0,
      });
      expect(feed1.filter((item: any) => item.id === "hl-3x-tier")).toHaveLength(1);

      // Too soon (t = +4h < 8h cooldown) -> blocked
      const feedTooSoon = interleaveSafeFeedHighlights(ads, [hl3x], {
        adsSeenIn24h: 15,
        highlightsSeenIn24h: 1,
        brandSeenCounts24h: { [brandKey]: 1 },
        highlightExposureHistory: [{ id: "hl-3x-tier", brandKey, ts: t0 }],
        nowMs: t0 + 4 * HOUR,
      });
      expect(feedTooSoon.filter((item: any) => item.id === "hl-3x-tier")).toHaveLength(0);

      // 2nd appearance at t = +8h 1m -> allowed
      const t1 = t0 + 8 * HOUR + 60_000;
      const feed2 = interleaveSafeFeedHighlights(ads, [hl3x], {
        adsSeenIn24h: 15,
        highlightsSeenIn24h: 1,
        brandSeenCounts24h: { [brandKey]: 1 },
        highlightExposureHistory: [{ id: "hl-3x-tier", brandKey, ts: t0 }],
        nowMs: t1,
      });
      expect(feed2.filter((item: any) => item.id === "hl-3x-tier")).toHaveLength(1);

      // 3rd appearance at t = +16h 2m -> allowed (even though MAX_BRAND_FEED_HIGHLIGHT_APPEARANCES_24H default is 2)
      const t2 = t1 + 8 * HOUR + 60_000;
      const feed3 = interleaveSafeFeedHighlights(ads, [hl3x], {
        adsSeenIn24h: 30,
        highlightsSeenIn24h: 2,
        brandSeenCounts24h: { [brandKey]: 2 },
        highlightExposureHistory: [
          { id: "hl-3x-tier", brandKey, ts: t0 },
          { id: "hl-3x-tier", brandKey, ts: t1 },
        ],
        nowMs: t2,
      });
      expect(feed3.filter((item: any) => item.id === "hl-3x-tier")).toHaveLength(1);

      // 4th appearance within 24h -> strictly blocked
      const feed4 = interleaveSafeFeedHighlights(ads, [hl3x], {
        adsSeenIn24h: 45,
        highlightsSeenIn24h: 3,
        brandSeenCounts24h: { [brandKey]: 3 },
        highlightExposureHistory: [
          { id: "hl-3x-tier", brandKey, ts: t0 },
          { id: "hl-3x-tier", brandKey, ts: t1 },
          { id: "hl-3x-tier", brandKey, ts: t2 },
        ],
        nowMs: t2 + 7 * HOUR,
      });
      expect(feed4.filter((item: any) => item.id === "hl-3x-tier")).toHaveLength(0);
    });

    it("mapRawHighlightsToAds respects 1x, 2x, and 3x daily_retarget_cap without clamping at 2", () => {
      const nowIso = new Date().toISOString();
      const base = {
        title: "Promo",
        content: "Big launch",
        created_at: nowIso,
        highlight_type: "feed" as const,
        campaign_days: 3,
      };
      const mapped = mapRawHighlightsToAds([
        { ...base, id: "hl-3x-seen-2", daily_retarget_cap: 3, user_render_count: 2 },
        { ...base, id: "hl-3x-seen-3", daily_retarget_cap: 3, user_render_count: 3 },
        { ...base, id: "hl-2x-seen-1", daily_retarget_cap: 2, user_render_count: 1 },
        { ...base, id: "hl-2x-seen-2", daily_retarget_cap: 2, user_render_count: 2 },
        { ...base, id: "hl-1x-seen-0", daily_retarget_cap: 1, user_render_count: 0 },
        { ...base, id: "hl-1x-seen-1", daily_retarget_cap: 1, user_render_count: 1 },
      ]);
      expect(mapped.map((m) => m.id)).toEqual(["hl-3x-seen-2", "hl-2x-seen-1", "hl-1x-seen-0"]);
    });
  });

  describe("2. Draggable Wallet PIN Modal (Web)", () => {
    it("wires framer-motion drag controls, constraints, handle bar, close-button isolation, and reset-on-close", () => {
      const modalSrc = fs.readFileSync(
        path.join(process.cwd(), "components/DashboardClient/WalletPinModal.tsx"),
        "utf8"
      );
      expect(modalSrc).toContain("useDragControls");
      expect(modalSrc).toContain("useMotionValue");
      expect(modalSrc).toContain("dragControls={dragControls}");
      expect(modalSrc).toContain("dragConstraints={overlayRef}");
      expect(modalSrc).toContain("styles.pinDragZone");
      expect(modalSrc).toContain("styles.pinDragHandleBar");
      expect(modalSrc).toContain("onPointerDown={(e) => e.stopPropagation()}");
      expect(modalSrc).toContain("dragX.set(0)");
      expect(modalSrc).toContain("dragY.set(0)");
    });
  });

  describe("3. NSA CNSA 2.0 / NIST Post-Quantum Cryptography & Backward Compatibility", () => {
    it("encrypts PII with CNSA 2.0 enc:v2: (HKDF-SHA-384 + AES-256-GCM + AAD), rejects tampering, and decrypts legacy enc:v1:", async () => {
      const encA = encryptSensitiveField("+2348012345678");
      const encB = encryptSensitiveField("+2348012345678");
      expect(encA).toMatch(/^enc:v2:[0-9a-f]{32}:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
      expect(encA).not.toBe(encB); // unique per-record CSPRNG salt + IV
      expect(decryptSensitiveField(encA)).toBe("+2348012345678");
      // Idempotency
      expect(encryptSensitiveField(encA)).toBe(encA);

      // Tampering with ciphertext fails closed
      const tampered = `${encA!.slice(0, -2)}${encA!.endsWith("00") ? "ff" : "00"}`;
      expect(decryptSensitiveField(tampered)).toBeNull();

      // Cross-runtime WebCrypto verification (matches Supabase Edge Function decryptSensitiveFieldEdge)
      const activeMasterSecret = (
        process.env.PII_ENCRYPTION_KEY ||
        process.env.EARN_TOKEN_SECRET ||
        process.env.AUTH0_SECRET ||
        "xea-default-auth0-secret-key-32ch"
      ).trim();
      const [saltHex, ivHex, tagHex, cipherHex] = encA!.slice(ENCRYPTION_PREFIX_V2.length).split(":");
      const salt = Buffer.from(saltHex, "hex");
      const iv = Buffer.from(ivHex, "hex");
      const tag = Buffer.from(tagHex, "hex");
      const cipher = Buffer.from(cipherHex, "hex");
      const keyBytes = hkdfSha384(activeMasterSecret, salt, CNSA2_HKDF_INFO_PII_V2, 32);
      const webKey = await crypto.webcrypto.subtle.importKey("raw", keyBytes, { name: "AES-GCM" }, false, ["decrypt"]);
      const combined = Buffer.concat([cipher, tag]);
      const decryptedBuf = await crypto.webcrypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: Buffer.from(ENCRYPTION_PREFIX_V2, "utf8"), tagLength: 128 },
        webKey,
        combined
      );
      expect(Buffer.from(decryptedBuf).toString("utf8")).toBe("+2348012345678");

      // Legacy enc:v1: backward compatibility
      const legacyKey = crypto
        .createHash("sha256")
        .update(`xea-aes256gcm:${activeMasterSecret}`)
        .digest();
      const legacyIv = crypto.randomBytes(12);
      const legacyCipher = crypto.createCipheriv("aes-256-gcm", legacyKey, legacyIv);
      const legacyEnc = Buffer.concat([legacyCipher.update("LegacyFirstName", "utf8"), legacyCipher.final()]);
      const legacyTag = legacyCipher.getAuthTag();
      const legacyPayload = `enc:v1:${legacyIv.toString("hex")}:${legacyTag.toString("hex")}:${legacyEnc.toString("hex")}`;
      expect(decryptSensitiveField(legacyPayload)).toBe("LegacyFirstName");
      expect(encryptSensitiveField(legacyPayload)).toBe(legacyPayload);
    });

    it("hashes Wallet PINs with CNSA 2.0 pin:v2: (PBKDF2-HMAC-SHA-512, 210k, 384-bit) while verifying legacy pin:v1: & hash:v1:", async () => {
      const email = "cnsa2@paayh.com";
      const pinV2 = await hashWalletPinAsync("4829", email);
      expect(pinV2).toMatch(/^pin:v2:k_[0-9a-f]{8}:[0-9a-f]{32}:[0-9a-f]{96}$/);
      expect(await verifyWalletPinAsync("4829", email, pinV2)).toBe(true);
      expect(await verifyWalletPinAsync("4820", email, pinV2)).toBe(false);
      expect(await verifyWalletPinAsync("4829", "other@paayh.com", pinV2)).toBe(false);

      // Legacy pin:v1: (PBKDF2-HMAC-SHA-256, 100k, 256-bit)
      const activeMasterSecret = (
        process.env.PII_ENCRYPTION_KEY ||
        process.env.EARN_TOKEN_SECRET ||
        process.env.AUTH0_SECRET ||
        "xea-default-auth0-secret-key-32ch"
      ).trim();
      const legacyMaster = crypto
        .createHash("sha256")
        .update(`xea-aes256gcm:${activeMasterSecret}`)
        .digest();
      const saltV1 = crypto.randomBytes(16);
      const compSaltV1 = crypto
        .createHmac("sha256", legacyMaster)
        .update(`wallet-pin-salt:${email}:`)
        .update(saltV1)
        .digest();
      const dkV1 = crypto.pbkdf2Sync(`pin:${email}:7391`, compSaltV1, 100_000, 32, "sha256");
      const legacyPinV1 = `pin:v1:${saltV1.toString("hex")}:${dkV1.toString("hex")}`;
      expect(await verifyWalletPinAsync("7391", email, legacyPinV1)).toBe(true);
      expect(await verifyWalletPinAsync("0000", email, legacyPinV1)).toBe(false);

      // Legacy hash:v1: (SHA-256)
      const legacyHashV1 = `hash:v1:${crypto
        .createHash("sha256")
        .update(`xea-wallet-pin-v1:${email}:6152`)
        .digest("hex")}`;
      expect(await verifyWalletPinAsync("6152", email, legacyHashV1)).toBe(true);

      // Passphrase & blind index v2
      const passHash = hashPassphraseOneWay("my-secret-passphrase");
      expect(passHash).toMatch(/^hash:v2:[0-9a-f]{96}$/);
      const phoneCnsa2 = blindHashPIICnsa2("2348012345678");
      expect(phoneCnsa2).toMatch(/^[0-9a-f]{96}$/);
      expect(matchesBlindOrSqlPhoneHash("+234 801 234 5678", phoneCnsa2)).toBe(true);
    });

    it("signs HMAC-SHA-384 impression/view/PoH tokens while verifying legacy HMAC-SHA-256 tokens", () => {
      const secret = getEarnTokenSecret();
      const servedAt = 1_750_000_000_000;
      const impToken = signAdImpressionToken("ad-99", "viewer@paayh.com", servedAt);
      expect(impToken).toMatch(/^[0-9a-f]{96}$/);
      expect(verifyHmacSignature([`ad-99:viewer@paayh.com:${servedAt}`], impToken, [secret])).toBe(true);

      const viewToken = signAdViewStartToken("ad-99", "viewer@paayh.com", servedAt + 1000, servedAt);
      expect(viewToken).toMatch(/^[0-9a-f]{96}$/);
      expect(
        verifyHmacSignature([`view:ad-99:viewer@paayh.com:${servedAt + 1000}:${servedAt}`], viewToken, [secret])
      ).toBe(true);

      // Legacy 64-char HMAC-SHA-256 token still verifies
      const legacyHmac = crypto
        .createHmac("sha256", secret)
        .update(`ad-99:viewer@paayh.com:${servedAt}`)
        .digest("hex");
      expect(verifyHmacSignature([`ad-99:viewer@paayh.com:${servedAt}`], legacyHmac, [secret])).toBe(true);

      // PoH v2 & legacy verification
      const digest = computeTelemetryDigest([{ x: 12.3, y: 45.6, t: 100 }]);
      expect(digest).toMatch(/^[0-9a-f]{96}$/);
      const pohPayload = {
        adId: "ad-99",
        email: "viewer@paayh.com",
        servedAt,
        completedAt: servedAt + 17_000,
        telemetryDigest: digest,
      };
      const pohV2 = generateInteractionProof(pohPayload, secret);
      expect(pohV2).toMatch(/^poh:v2:[0-9a-f]{96}$/);
      expect(verifyInteractionProof(pohPayload, pohV2, secret)).toBe(true);

      const legacyPoh = crypto
        .createHmac("sha256", secret)
        .update(`${pohPayload.adId}:${pohPayload.email}:${pohPayload.servedAt}:${pohPayload.completedAt}:${pohPayload.telemetryDigest}`)
        .digest("hex");
      // Default-off: unprefixed legacy HMAC-SHA-256 PoH proofs are rejected unless explicitly opted in
      delete process.env.ALLOW_LEGACY_POH_SHA256;
      expect(verifyInteractionProof(pohPayload, legacyPoh, secret)).toBe(false);
      process.env.ALLOW_LEGACY_POH_SHA256 = "true";
      try {
        expect(verifyInteractionProof(pohPayload, legacyPoh, secret)).toBe(true);
      } finally {
        delete process.env.ALLOW_LEGACY_POH_SHA256;
      }
    });

    it("exposes live runtime CNSA 2.0 / FIPS 203 & 204 posture and updates SQL trigger for v2 prefixes", () => {
      const posture = getRuntimePqcPosture();
      expect(posture.suite).toBe("CNSA-2.0");
      expect(posture.symmetricAead).toBe("AES-256-GCM");
      expect(posture.hashAlgorithm).toBe("SHA-384");
      expect(posture.kdfAlgorithm).toBe("HKDF-SHA-384");
      expect(posture.pinKdfAlgorithm).toBe("PBKDF2-HMAC-SHA-512");
      expect(posture.pinKdfIterations).toBe(210_000);
      expect(typeof posture.nativeMlKem1024).toBe("boolean");
      expect(typeof posture.nativeMlDsa87).toBe("boolean");

      const migrationSql = fs.readFileSync(
        path.join(
          process.cwd(),
          "supabase/migrations/20261203040000_cnsa2_post_quantum_crypto_trigger_support.sql"
        ),
        "utf8"
      );
      expect(migrationSql).toContain("left(NEW.phone, 7) <> 'enc:v2:'");
      expect(migrationSql).toContain("left(NEW.wallet_pin_hash, 7) <> 'pin:v2:'");
      expect(migrationSql).toContain("left(NEW.wallet_pin_hash, 7) <> 'pin:v1:'");
      expect(migrationSql).toContain("digest('xea-pass-v2:' || trim(NEW.passphrase), 'sha384')");
    });

    it("does not double-count a 3x highlight when scrolled into view >60s after feed batch load, and upgrades SHA-1/feed-drop webhook to CNSA 2.0", () => {
      const store = new Map<string, string>();
      const prevWindow = (globalThis as any).window;
      (globalThis as any).window = {
        localStorage: {
          getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
          setItem: (k: string, v: string) => store.set(k, v),
          removeItem: (k: string) => store.delete(k),
        },
      };
      try {
        store.delete(FEED_HIGHLIGHT_EXPOSURE_STORAGE_KEY);
        const HOUR = 60 * 60 * 1000;
        const t0 = 1_760_000_000_000;
        const hl3x = {
          id: "hl-3x-nodup",
          is_highlight: true,
          highlight_type: "feed",
          daily_retarget_cap: 3,
          custom_sponsor_handle: "triplebrand",
        };
        const batch1Ads = Array.from({ length: 6 }, (_, i) => ({ id: `ad-b1-${i}` }));
        // 1st appearance: batch recorded at t0, user scrolls to highlight 2 mins later (after 5 earnable ads)
        recordFeedHighlightExposure24h([...batch1Ads, hl3x], t0);
        const afterScroll1 = markFeedHighlightSeen24h(hl3x, t0 + 120_000);
        expect(afterScroll1.highlightsSeenIn24h).toBe(1);

        // 2nd appearance after 8h+ cooldown
        const t1 = t0 + 8 * HOUR + 5_000;
        const batch2Ads = Array.from({ length: 6 }, (_, i) => ({ id: `ad-b2-${i}` }));
        const feed2 = interleaveSafeFeedHighlights(batch2Ads, [hl3x], {
          adsSeenIn24h: afterScroll1.adsSeenIn24h,
          highlightsSeenIn24h: afterScroll1.highlightsSeenIn24h,
          brandSeenCounts24h: afterScroll1.brandSeenCounts24h,
          highlightExposureHistory: afterScroll1.highlights,
          nowMs: t1,
        });
        expect(feed2.filter((x: any) => x.id === "hl-3x-nodup")).toHaveLength(1);
        recordFeedHighlightExposure24h([...batch2Ads, hl3x], t1);
        const afterScroll2 = markFeedHighlightSeen24h(hl3x, t1 + 120_000);
        expect(afterScroll2.highlightsSeenIn24h).toBe(2);

        // 3rd appearance after another 8h+ cooldown
        const t2 = t1 + 8 * HOUR + 5_000;
        const batch3Ads = Array.from({ length: 6 }, (_, i) => ({ id: `ad-b3-${i}` }));
        const feed3 = interleaveSafeFeedHighlights(batch3Ads, [hl3x], {
          adsSeenIn24h: afterScroll2.adsSeenIn24h,
          highlightsSeenIn24h: afterScroll2.highlightsSeenIn24h,
          brandSeenCounts24h: afterScroll2.brandSeenCounts24h,
          highlightExposureHistory: afterScroll2.highlights,
          nowMs: t2,
        });
        expect(feed3.filter((x: any) => x.id === "hl-3x-nodup")).toHaveLength(1);
      } finally {
        (globalThis as any).window = prevWindow;
      }

      // WalletPinModal draggable element must not animate `y: 0` (which would snap back on typing)
      const pinModalSrc = fs.readFileSync(
        path.join(process.cwd(), "components/DashboardClient/WalletPinModal.tsx"),
        "utf8"
      );
      expect(pinModalSrc).not.toContain("animate={{ opacity: 1, y: 0, scale: 1 }}");

      // Zero SHA-1 left in ETag helpers & feed-drop webhook supports CNSA 2.0 SHA-384
      for (const rel of [
        "app/api/campaigns/route.ts",
        "app/api/monetize/route.ts",
        "lib/notifications/notificationCache.ts",
      ]) {
        const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
        expect(src).not.toContain('createHash("sha1")');
        expect(src).toContain('createHash("sha384")');
      }
      const feedDropSrc = fs.readFileSync(
        path.join(process.cwd(), "app/api/webhooks/feed-drop/route.ts"),
        "utf8"
      );
      expect(feedDropSrc).toContain("x-xea-signature-384");
      expect(feedDropSrc).toContain("signWebhookPayloadCnsa2");
      expect(feedDropSrc).toContain('createHash("sha384")');
    });
  });
});
