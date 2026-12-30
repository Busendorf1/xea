import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit } from "@/lib/edgeRateLimit";
import { sanitizeLocationText, searchGlobalLocations } from "@/lib/locations/globalSearch";

export const dynamic = "force-dynamic";

const CACHE_HEADERS = {
  "Cache-Control": "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800",
};

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(req, {
    limit: 300,
    windowSeconds: 60,
    identifierPrefix: "locations_search_ip",
  });
  if (!rl.allowed && rl.response) {
    return rl.response;
  }

  const sp = req.nextUrl?.searchParams;
  const query = sanitizeLocationText(sp?.get("q"), 100);
  const country = sanitizeLocationText(sp?.get("country"), 80);
  const rawLimit = parseInt(sp?.get("limit") || "8", 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(12, rawLimit)) : 8;

  if (query.length < 2) {
    return NextResponse.json({ items: [], source: "local" }, { headers: CACHE_HEADERS });
  }

  const result = await searchGlobalLocations({ query, country, limit });
  return NextResponse.json(
    { items: result.items, source: result.source },
    { status: 200, headers: CACHE_HEADERS }
  );
}
