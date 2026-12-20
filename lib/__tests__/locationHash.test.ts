import fs from "fs";
import path from "path";
import { webcrypto } from "crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LOCATION_HASH_PREFIX_V1,
  buildUserLocationHashes,
  hashLocationTokens,
  hashLocationValue,
  isLocationHashValue,
  isNigeriaCountryHash,
  matchesHashedLocationToken,
  normalizeLocationForHash,
} from "../security/locationHash";
import { evaluateAdTargeting } from "../targeting/matchEvaluator";
import type { TargetableAd, ViewerTargetingProfile } from "../targeting/types";

const TEST_SECRET = "test-location-hash-secret-32chars-minimum!!";
const ALT_SECRET = "alt-location-hash-secret-32chars-different!!";

async function webCryptoHmacLocation(
  value: string,
  scope: "country" | "state" | "location",
  secret: string
): Promise<string> {
  const normalized = normalizeLocationForHash(value, scope);
  const enc = new TextEncoder();
  const key = await webcrypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await webcrypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`loc:v1:${scope}:${normalized}`)
  );
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${LOCATION_HASH_PREFIX_V1}${hex}`;
}

describe("locationHash (keyed HMAC-SHA256 blind indexing)", () => {
  const origSecret = process.env.LOCATION_HASH_SECRET;
  const origNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    process.env.LOCATION_HASH_SECRET = TEST_SECRET;
  });

  afterEach(() => {
    if (origSecret === undefined) delete process.env.LOCATION_HASH_SECRET;
    else process.env.LOCATION_HASH_SECRET = origSecret;
    (process.env as Record<string, string | undefined>).NODE_ENV = origNodeEnv;
  });

  it("produces deterministic loc_v1_<64-hex> digests", () => {
    const h1 = hashLocationValue("Nigeria", "country");
    const h2 = hashLocationValue("Nigeria", "country");
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^loc_v1_[0-9a-f]{64}$/);
    expect(isLocationHashValue(h1)).toBe(true);
    expect(isLocationHashValue("Nigeria")).toBe(false);
    expect(isLocationHashValue("loc_v1_short")).toBe(false);
  });

  it("normalizes casing, whitespace, suffixes, and NG/FCT aliases identically", () => {
    expect(hashLocationValue("  LAGOS   State ", "state")).toBe(
      hashLocationValue("lagos", "state")
    );
    expect(hashLocationValue("Abuja", "state")).toBe(
      hashLocationValue("FCT", "state")
    );
    expect(hashLocationValue("Federal Capital Territory", "state")).toBe(
      hashLocationValue("Abuja FCT", "state")
    );
    expect(hashLocationValue("NG", "country")).toBe(
      hashLocationValue("Nigeria", "country")
    );
    expect(hashLocationValue("Federal Republic of Nigeria", "country")).toBe(
      hashLocationValue("nga", "country")
    );
    expect(hashLocationValue("Ikeja LGA", "location")).toBe(
      hashLocationValue("ikeja", "location")
    );
  });

  it("separates scopes so identical tokens produce distinct digests", () => {
    const asState = hashLocationValue("lagos", "state");
    const asLocation = hashLocationValue("lagos", "location");
    const asCountry = hashLocationValue("lagos", "country");
    expect(asState).not.toBe(asLocation);
    expect(asState).not.toBe(asCountry);
    expect(asLocation).not.toBe(asCountry);
  });

  it("is non-reversible and sensitive to the HMAC secret", () => {
    const h1 = hashLocationValue("Lagos", "state", TEST_SECRET);
    const h2 = hashLocationValue("Lagos", "state", ALT_SECRET);
    expect(h1).not.toBe(h2);
    expect(h1.toLowerCase()).not.toContain("lagos");
    expect(h2.toLowerCase()).not.toContain("lagos");
  });

  it("returns empty string for null, undefined, empty, and placeholder values", () => {
    for (const empty of [null, undefined, "", "   ", "PLACEHOLDER", "PLACEHOLDER_123", "n/a", "none", "null"]) {
      expect(hashLocationValue(empty, "country")).toBe("");
      expect(hashLocationValue(empty, "state")).toBe("");
      expect(hashLocationValue(empty, "location")).toBe("");
    }
    expect(buildUserLocationHashes({ country: "PLACEHOLDER", state: "", location: "n/a" })).toEqual({
      country_hash: null,
      state_hash: null,
      location_hash: null,
    });
  });

  it("is idempotent when passed an existing loc_v1_ hash", () => {
    const h = hashLocationValue("Kano State", "state");
    expect(hashLocationValue(h, "state")).toBe(h);
  });

  it("omits undefined keys in buildUserLocationHashes and hashes defined ones", () => {
    const out = buildUserLocationHashes({ country: "Nigeria", state: "Oyo State" });
    expect("location_hash" in out).toBe(false);
    expect(out.country_hash).toBe(hashLocationValue("nigeria", "country"));
    expect(out.state_hash).toBe(hashLocationValue("oyo", "state"));
  });

  it("produces byte-for-byte parity with WebCrypto HMAC-SHA256 (Edge mirror)", async () => {
    const cases: Array<[string, "country" | "state" | "location"]> = [
      ["Nigeria", "country"],
      ["NG", "country"],
      ["Lagos State", "state"],
      ["Federal Capital Territory", "state"],
      ["Ikeja LGA", "location"],
      ["United Kingdom", "country"],
    ];
    for (const [val, scope] of cases) {
      const nodeHash = hashLocationValue(val, scope, TEST_SECRET);
      const edgeHash = await webCryptoHmacLocation(val, scope, TEST_SECRET);
      expect(nodeHash).toBe(edgeHash);
    }
  });

  it("supports constant-time isNigeriaCountryHash and matchesHashedLocationToken", () => {
    const ngHash = hashLocationValue("NG", "country");
    const ghHash = hashLocationValue("Ghana", "country");
    expect(isNigeriaCountryHash(ngHash)).toBe(true);
    expect(isNigeriaCountryHash(ghHash)).toBe(false);
    expect(isNigeriaCountryHash("Nigeria")).toBe(false);
    expect(isNigeriaCountryHash(hashLocationValue("Nigeria", "country", ALT_SECRET))).toBe(false);

    const lagosHash = hashLocationValue("Lagos State", "state");
    expect(matchesHashedLocationToken(lagosHash, ["abuja", "lagos"], "state")).toBe(true);
    expect(matchesHashedLocationToken(lagosHash, ["abuja", "kano"], "state")).toBe(false);
    expect(hashLocationTokens(["NG", "nigeria", "Ghana"], "country")).toHaveLength(2);
  });

  it("evaluates ad targeting end-to-end with hash-only viewer profiles", () => {
    const ad: TargetableAd = {
      id: "ad-geo-hash-1",
      user_email: "advertiser@example.com",
      country: "Nigeria",
      state: "Lagos",
      targeting_all: false,
      impressions: 1000,
      impression_count: 10,
    };

    const matchingViewer: ViewerTargetingProfile = {
      email: "viewer@example.com",
      country: null,
      state: null,
      location: null,
      country_hash: hashLocationValue("NG", "country"),
      state_hash: hashLocationValue("Lagos State", "state"),
      location_hash: hashLocationValue("Ikeja", "location"),
    };
    const resMatch = evaluateAdTargeting(ad, matchingViewer, { broadeningStage: 0 });
    expect(resMatch.matches).toBe(true);
    expect(resMatch.matchedDimensions).toContain("country");
    expect(resMatch.matchedDimensions).toContain("state");

    const wrongCountry: ViewerTargetingProfile = {
      email: "viewer2@example.com",
      country_hash: hashLocationValue("Ghana", "country"),
      state_hash: hashLocationValue("Accra", "state"),
    };
    expect(evaluateAdTargeting(ad, wrongCountry, { broadeningStage: 0 }).reason).toBe("country_mismatch");

    const wrongState: ViewerTargetingProfile = {
      email: "viewer3@example.com",
      country_hash: hashLocationValue("Nigeria", "country"),
      state_hash: hashLocationValue("Kano", "state"),
    };
    expect(evaluateAdTargeting(ad, wrongState, { broadeningStage: 0 }).reason).toBe("state_mismatch");

    // Hash placed directly inside country/state columns works seamlessly too
    const inlineHashedViewer: ViewerTargetingProfile = {
      email: "viewer4@example.com",
      country: hashLocationValue("Nigeria", "country"),
      state: hashLocationValue("Lagos", "state"),
    };
    expect(evaluateAdTargeting(ad, inlineHashedViewer, { broadeningStage: 0 }).matches).toBe(true);

    // Multi-location province with alias normalization (Abuja -> FCT)
    const multiLocAd: TargetableAd = {
      ...ad,
      id: "ad-geo-hash-2",
      province: "Ikeja, Lagos, Nigeria; Wuse, FCT, Nigeria",
    };
    const abujaViewer: ViewerTargetingProfile = {
      email: "viewer5@example.com",
      country_hash: hashLocationValue("Nigeria", "country"),
      state_hash: hashLocationValue("Abuja", "state"),
    };
    expect(evaluateAdTargeting(multiLocAd, abujaViewer, { broadeningStage: 0 }).matches).toBe(true);
  });

  it("matches SQL migration schema, security lockdown, and write-path dual-write contracts", () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const migration = fs
      .readFileSync(
        path.join(repoRoot, "supabase/migrations/20261220020000_hash_user_location.sql"),
        "utf8"
      )
      .replace(/\r\n/g, "\n");

    expect(migration).toContain("CREATE EXTENSION IF NOT EXISTS pgcrypto;");
    expect(migration).toContain("country_hash TEXT");
    expect(migration).toContain("state_hash TEXT");
    expect(migration).toContain("location_hash TEXT");
    expect(migration).toContain("location_hash_version SMALLINT");
    expect(migration).toContain("location_precision TEXT");
    expect(migration).toContain("idx_users_country_hash");
    expect(migration).toContain("idx_users_state_hash");
    expect(migration).toContain("idx_users_location_hash");
    expect(migration).toContain("idx_users_country_state_hash");
    expect(migration).toContain("hmac(convert_to(v_payload, 'UTF8'), convert_to(v_secret, 'UTF8'), 'sha256')");
    expect(migration).toContain("'loc_v1_'");
    expect(migration).toContain("\\yfct\\y");
    expect(migration).toContain("\\y(state|province|region|territory|lga|county|district)\\y");
    expect(migration).toContain("SET search_path = public, extensions");
    expect(migration).toContain("backfill_user_location_hashes");
    expect(migration).toContain("REVOKE ALL ON FUNCTION public.backfill_user_location_hashes(TEXT, BOOLEAN, INT) FROM PUBLIC, anon, authenticated;");
    expect(migration).toContain("GRANT EXECUTE ON FUNCTION public.backfill_user_location_hashes(TEXT, BOOLEAN, INT) TO service_role;");
    expect(migration).toContain("NOTIFY pgrst, 'reload schema';");
    expect(migration).not.toContain("xea-dev-location-hash-secret");
    expect(migration).not.toContain("xea-default-auth0-secret");

    for (const rel of [
      "app/api/update/route.ts",
      "app/api/user/recalibrate-location/route.ts",
      "supabase/functions/user-action/profileUpdate.ts",
    ]) {
      const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      expect(src).toMatch(/buildUserLocationHashes/);
      expect(src).toContain("42703");
    }
  });
});
