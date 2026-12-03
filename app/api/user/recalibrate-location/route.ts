import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import supabaseAdmin from "@/lib/utils/dbAdmin";
import redisConnection, { isRedisReady } from "@/lib/redis";
import { invalidateCachedProfile } from "@/lib/utils/cache";
import { z } from "zod";

export const dynamic = "force-dynamic";

const l1RecalibrateCooldown = new Map<string, number>();

const recalibrateSchema = z
  .object({
    country: z.string().trim().min(2).max(100),
    state: z.string().trim().max(100).default(""),
    location: z.string().trim().max(100).default(""),
    source: z.enum(["gps", "ip"]).optional().default("gps"),
    proofOfLocationAgreed: z.boolean().optional().default(false),
    latitude: z.number().finite().min(-90).max(90).optional(),
    longitude: z.number().finite().min(-180).max(180).optional(),
    accuracy: z.number().finite().min(0).max(500_000).optional(),
  })
  .superRefine((data, ctx) => {
    const hasLat = data.latitude !== undefined;
    const hasLon = data.longitude !== undefined;
    if (hasLat !== hasLon) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Both latitude and longitude are required when coordinates are provided.",
      });
      return;
    }
    if (hasLat && hasLon) {
      if (Math.abs(data.latitude!) < 0.0001 && Math.abs(data.longitude!) < 0.0001) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Invalid GPS coordinates (0, 0).",
        });
      }
    }
  });

const COUNTRY_CODE_ALIASES: Record<string, string[]> = {
  NG: ["nigeria", "federal republic of nigeria", "ng", "nga", "ngn"],
  US: ["united states", "united states of america", "usa", "us"],
  GB: ["united kingdom", "uk", "great britain", "england", "scotland", "wales", "northern ireland", "gb"],
  AE: ["united arab emirates", "uae", "ae"],
  KR: ["south korea", "republic of korea", "korea", "kr"],
  CD: ["democratic republic of the congo", "dr congo", "drc", "cd"],
  CG: ["republic of the congo", "congo", "cg"],
  CI: ["cote d'ivoire", "ivory coast", "ci"],
  CZ: ["czechia", "czech republic", "cz"],
  TR: ["turkey", "turkiye", "tr"],
};

function isCountryPlausibleForEdgeGeo(claimedCountry: string, edgeCountryCode: string): boolean {
  const code = edgeCountryCode.trim().toUpperCase();
  if (!code || code === "XX" || code === "T1" || !/^[A-Z]{2}$/.test(code)) {
    return true;
  }

  const claimed = claimedCountry.trim().toLowerCase().replace(/\s+/g, " ");
  if (!claimed) return false;

  const aliases = COUNTRY_CODE_ALIASES[code];
  const claimedIsNigeria =
    COUNTRY_CODE_ALIASES.NG.includes(claimed) || /\bnigeria\b/.test(claimed);

  // Bidirectional NG guard (never allow non-NG proxy to claim NG or NG user to spoof another country)
  if (code === "NG") {
    return claimedIsNigeria;
  }
  if (claimedIsNigeria) {
    return false;
  }

  if (claimed === code.toLowerCase()) return true;
  if (aliases && aliases.some((a) => claimed === a || claimed.includes(a))) {
    return true;
  }

  try {
    const displayNames = new Intl.DisplayNames(["en"], { type: "region" });
    const expected = displayNames.of(code)?.toLowerCase().trim();
    if (expected && expected !== code.toLowerCase()) {
      if (claimed === expected || claimed.includes(expected) || expected.includes(claimed)) {
        return true;
      }
      return false;
    }
  } catch {
    // Intl.DisplayNames fallback: allow if non-NG claim doesn't conflict with NG
  }

  return true;
}

function createLocationAttestationHmac(payload: {
  emailLower: string;
  country: string;
  state: string;
  location: string;
  verifiedAt: number;
}): string {
  const secret =
    process.env.LOCATION_ATTESTATION_SECRET ||
    process.env.PII_ENCRYPTION_KEY ||
    process.env.AUTH0_SECRET ||
    "xea-pol-attestation-fallback";
  const message = `${payload.emailLower}|${payload.country}|${payload.state}|${payload.location}|${payload.verifiedAt}`;
  return crypto.createHmac("sha256", secret).update(message).digest("hex");
}

export async function POST(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req, { allowMobileHeader: true });
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 8,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: "recalibrate_location",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    const body = await req.json().catch(() => ({}));
    const parseResult = recalibrateSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json(
        {
          error: parseResult.error.issues[0]?.message || "Invalid location parameters",
          details: parseResult.error.flatten(),
        },
        { status: 400 }
      );
    }

    const { country, state, location, source } = parseResult.data;

    // 1. Fetch current profile location via B-Tree exact email equality (no full-table .ilike scan)
    const { data: userProfile, error: fetchErr } = await supabaseAdmin
      .from("users")
      .select("email, country, state, location")
      .eq("email", emailLower)
      .maybeSingle();

    if (fetchErr) {
      console.error("❌ Failed to query user location for recalibration:", fetchErr);
      return NextResponse.json({ error: "Failed to verify current profile" }, { status: 500 });
    }

    if (!userProfile) {
      return NextResponse.json({ error: "User profile not found" }, { status: 404 });
    }

    const currentCountryRaw = (userProfile.country || "").trim();
    const isInitialPlaceholder =
      !currentCountryRaw || currentCountryRaw.toUpperCase() === "PLACEHOLDER";

    // 2. Enforce strict 24-hour rate limit (L1 + Redis cooldown)
    if (!isInitialPlaceholder) {
      const nowMs = Date.now();
      const l1Exp = l1RecalibrateCooldown.get(emailLower);
      if (l1Exp && l1Exp > nowMs) {
        return NextResponse.json(
          { updated: false, message: "Location has already been verified today. 24-hour rate limit in effect." },
          { status: 429 }
        );
      }
      if (isRedisReady()) {
        try {
          const rateLimitKey = `ratelimit:recalibrate:${emailLower}`;
          const alreadyChecked = await redisConnection.get(rateLimitKey);
          if (alreadyChecked) {
            l1RecalibrateCooldown.set(emailLower, nowMs + 60 * 60 * 1000);
            return NextResponse.json(
              { updated: false, message: "Location has already been verified today. 24-hour rate limit in effect." },
              { status: 429 }
            );
          }
        } catch (err: any) {
          console.warn("⚠️ Rate-limit check warning:", err?.message || err);
        }
      }
    }

    // 2b. Bidirectional cross-check against trusted edge geo header across all countries
    const edgeCountryCode = (
      req.headers.get("x-vercel-ip-country") ||
      req.headers.get("cf-ipcountry") ||
      ""
    )
      .trim()
      .toUpperCase();

    if (edgeCountryCode && !isCountryPlausibleForEdgeGeo(country, edgeCountryCode)) {
      return NextResponse.json(
        { error: "Location mismatch detected. Please verify your location without a proxy or spoofed country." },
        { status: 403 }
      );
    }

    const currentCountry = currentCountryRaw.toLowerCase();
    const currentState = (userProfile.state || "").trim().toLowerCase();
    const currentLocation = (userProfile.location || "").trim().toLowerCase();

    const newCountry = country.trim().toLowerCase();
    const newState = state.trim().toLowerCase();
    const newLocation = location.trim().toLowerCase();

    const verifiedAt = Date.now();
    const attestationToken = createLocationAttestationHmac({
      emailLower,
      country,
      state,
      location,
      verifiedAt,
    });

    if (l1RecalibrateCooldown.size > 5000) {
      const oldest = l1RecalibrateCooldown.keys().next().value;
      if (oldest) l1RecalibrateCooldown.delete(oldest);
    }

    // 3. Compare location - if identical, fast return (zero database writes)
    const isUnchanged =
      currentCountry === newCountry &&
      currentState === newState &&
      currentLocation === newLocation;

    if (isUnchanged) {
      l1RecalibrateCooldown.set(emailLower, verifiedAt + 86400 * 1000);
      if (isRedisReady()) {
        try {
          await redisConnection.set(`ratelimit:recalibrate:${emailLower}`, "1", "EX", 86400);
        } catch {}
      }
      return NextResponse.json({
        updated: false,
        message: "Location is already calibrated to current position.",
        verifiedAt,
        attestationToken,
        current: { country: userProfile.country, state: userProfile.state, location: userProfile.location },
      });
    }

    // 4. Location has changed! Update database record using B-Tree .eq("email", emailLower)
    const updatePayload = {
      country,
      state,
      location,
    };

    const { error: updateErr } = await supabaseAdmin
      .from("users")
      .update(updatePayload)
      .eq("email", emailLower);

    if (updateErr) {
      console.error("❌ Failed to update recalibrated location:", updateErr);
      return NextResponse.json({ error: "Failed to persist updated location" }, { status: 500 });
    }

    l1RecalibrateCooldown.set(emailLower, verifiedAt + 86400 * 1000);

    // 5. Always invalidate L1 profile cache (even when Redis is offline), plus Redis keys when available
    await invalidateCachedProfile(emailLower).catch(() => {});
    if (isRedisReady()) {
      try {
        await Promise.all([
          redisConnection.del(`profile:${emailLower}`),
          redisConnection.del(`feed:ad_ids:${emailLower}`),
          redisConnection.del(`feed:profiles:${emailLower}`),
          redisConnection.set(`ratelimit:recalibrate:${emailLower}`, "1", "EX", 86400),
        ]);
      } catch (err: any) {
        console.warn("⚠️ Redis cache invalidation warning on recalibrate:", err?.message || err);
      }
    }

    console.log(
      `📍 User location recalibrated for ${emailLower} via ${source}: [${userProfile.location || ""}, ${userProfile.state}, ${userProfile.country}] -> [${location}, ${state}, ${country}]`
    );

    return NextResponse.json({
      updated: true,
      source,
      verifiedAt,
      attestationToken,
      previous: {
        country: userProfile.country,
        state: userProfile.state,
        location: userProfile.location,
      },
      current: {
        country,
        state,
        location,
      },
    });
  } catch (err: any) {
    console.error("❌ Recalibrate location uncaught exception:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
