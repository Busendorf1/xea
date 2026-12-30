import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { classifyLocationPrecision, toPublicAdCapacityResponse } from "@/lib/ads/capacityEstimatorTypes";
import { evaluateCapacityVerdict } from "@/lib/ads/capacityQueryHelpers";
import {
  matchLocalLocations,
  resetGlobalSearchCacheForTest,
  sanitizeLocationText,
  searchGlobalLocations,
} from "@/lib/locations/globalSearch";
import { countryList } from "@/lib/utils/locations";
import { WEB_INACTIVITY_TIMEOUT_MS } from "@/lib/hooks/useSessionHeartbeat";
import { WEB_IDLE_TIMEOUT_SEC, SESSION_ABSOLUTE_MAX_SEC } from "@/lib/security/deviceSessions";

const readRepo = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

describe("Six fixes: 24h sessions, Help Center, Concierge 60/40, Reminder blur, Global locations", () => {
  beforeEach(() => {
    resetGlobalSearchCacheForTest();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("1. enforces full 24-hour session lifetime without 1-hour idle cutoffs", () => {
    expect(WEB_INACTIVITY_TIMEOUT_MS).toBe(24 * 60 * 60 * 1000);
    expect(WEB_IDLE_TIMEOUT_SEC).toBe(SESSION_ABSOLUTE_MAX_SEC);
    expect(SESSION_ABSOLUTE_MAX_SEC).toBe(86400);

    const auth0Src = readRepo("lib/auth0.ts");
    expect(auth0Src).toContain("inactivityDuration: 60 * 60 * 24");
    expect(auth0Src).toContain("absoluteDuration: 60 * 60 * 24");

    const dsSrc = readRepo("lib/security/deviceSessions.ts");
    expect(dsSrc).toContain("const idleTimeoutSeconds: number | null = null;");

    const edgeSessionsSrc = readRepo("supabase/functions/user-action/sessions.ts");
    expect(edgeSessionsSrc).not.toContain("meta.clientType === \"web\" ? 3600 : null");
    expect(edgeSessionsSrc).toContain("p_idle_timeout_seconds: null");
  });

  it("2. Help Center adds top spacing, 1.2x input heights, and 24h follow-up cooldown hygiene", () => {
    const css = readRepo("components/HelpCenter/page.module.css");
    expect(css).toMatch(/\.page\s*\{[\s\S]*?margin:\s*24px auto 0;/);
    expect(css).toMatch(/\.pageEmbedded\s*\{[\s\S]*?margin-top:\s*24px;/);
    expect(css).toMatch(/\.inputField,\s*\.selectField\s*\{[\s\S]*?min-height:\s*50px;/);
    expect(css).toMatch(/\.textareaField\s*\{[\s\S]*?min-height:\s*135px;/);

    const sql = readRepo("supabase/migrations/20261229110000_help_center_followup_24h_cooldown.sql");
    expect(sql).toContain("SECURITY DEFINER");
    expect(sql).toContain("SET search_path = pg_catalog, public, pg_temp");
    expect(sql).toContain("REVOKE ALL ON FUNCTION public.append_help_ticket_reply_atomic");
    expect(sql).toContain("FOLLOWUP_COOLDOWN");
    expect(sql).toContain("INTERVAL '24 hours'");
    expect(sql).toContain("e.is_internal = FALSE");
    expect(sql).not.toMatch(/\bILIKE\b/i);

    const apiSrc = readRepo("app/api/helpcenter/route.ts");
    expect(apiSrc).toContain('d.code === "FOLLOWUP_COOLDOWN"');
    expect(apiSrc).toContain('"Retry-After": String(retryAfter)');
  });

  it("3. Concierge modal uses 60/40 mobile split and matches question font to modal body", () => {
    const modalCss = readRepo("components/ModalLanding/conciergeModal.module.css");
    expect(modalCss).toMatch(/@media \(max-width: 640px\)[\s\S]*?\.chatScroll\s*\{\s*flex:\s*6 1 0%;\s*\}/);
    expect(modalCss).toMatch(/@media \(max-width: 640px\)[\s\S]*?\.modalDock\s*\{\s*flex:\s*4 1 0%;\s*\}/);

    const dockCss = readRepo("components/ModalLanding/conciergeDock.module.css");
    expect(dockCss).toMatch(/\.choiceBtn\s*\{[\s\S]*?font-size:\s*clamp\(var\(--font-size-sm\),\s*0\.92vw,\s*var\(--font-size-md\)\);/);
    expect(dockCss).toMatch(/\.choiceBtn\s*\{[\s\S]*?font-weight:\s*var\(--font-weight-regular,\s*400\);/);
  });

  it("4. Bookmark reminder modal renders via portal with blurred backdrop in light & dark modes", () => {
    const modalSrc = readRepo("components/MyAds/BookmarkReminderModal.tsx");
    expect(modalSrc).toContain("createPortal(");
    expect(modalSrc).toContain('translate="no"');
    expect(modalSrc).toContain("document.body");
    expect(modalSrc).toContain("styles.bookmarkOverlay");

    const css = readRepo("components/MyAds/CampaignDialogs.module.css");
    expect(css).toMatch(/\.bookmarkOverlay\s*\{[\s\S]*?backdrop-filter:\s*blur\(20px\);/);
    expect(css).toMatch(/:global\(\[data-theme='light'\]\) \.bookmarkOverlay[\s\S]*?backdrop-filter:\s*blur\(20px\);/);
    expect(css).toMatch(/:global\(\[data-theme='dark'\]\) \.bookmarkOverlay[\s\S]*?backdrop-filter:\s*blur\(20px\);/);
  });

  it("5. Global countries cover worldwide regions and street-level search sanitizes, caches, and falls back", async () => {
    expect(countryList.length).toBeGreaterThan(180);
    expect(countryList).toContain("Japan");
    expect(countryList).toContain("Brazil");
    expect(countryList).toContain("Germany");
    expect(countryList).toContain("Kenya");
    expect(countryList).toContain("Nigeria");

    expect(sanitizeLocationText("  12 <script>Main St\u0000  ")).toBe("12 scriptMain St");
    expect(matchLocalLocations("Lagos").length).toBeGreaterThan(0);
    expect(matchLocalLocations("Ja").length).toBeGreaterThan(0);

    // Local country filter matches aliases consistently with Photon upstream filtering
    const ukCities = matchLocalLocations("London", "UK");
    expect(ukCities.some((item) => item.country === "United Kingdom" && item.city === "London")).toBe(true);
    const ukCountry = matchLocalLocations("United Kingdom", "UK");
    expect(ukCountry.some((item) => item.country === "United Kingdom" && item.precision === "country")).toBe(true);
    const usCities = matchLocalLocations("Austin", "US");
    expect(usCities.some((item) => item.country === "United States" && item.city === "Austin")).toBe(true);
    const drcCountry = matchLocalLocations("Congo", "DRC");
    expect(drcCountry.some((item) => item.country === "Congo (DRC)" && item.precision === "country")).toBe(true);
    expect(drcCountry.some((item) => item.country === "Congo (Republic)")).toBe(false);
    expect(matchLocalLocations("Lagos", "UK")).toEqual([]);

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        features: [
          {
            properties: {
              osm_type: "w",
              osm_id: 123,
              street: "Admiralty Way",
              housenumber: "12",
              city: "Lekki",
              state: "Lagos",
              country: "Nigeria",
            },
            geometry: { coordinates: [3.47, 6.45] },
          },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchSpy);

    const first = await searchGlobalLocations({ query: "Ikeja", country: "Nigeria", limit: 5 });
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.items[0].precision).toBe("city");
    expect(first.items[0].country).toBe("Nigeria");
    expect(first.items[0].state).toBe("Lagos");
    expect(first.source).toBe("local");
    expect(fetchSpy).not.toHaveBeenCalled();

    const second = await searchGlobalLocations({ query: "Ikeja", country: "Nigeria", limit: 5 });
    expect(second.source).toBe("local");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("6. Location search API route handles short queries and returns CDN cache headers", async () => {
    const { GET } = await import("@/app/api/locations/search/route");
    const res = await GET(new NextRequest("http://localhost:3000/api/locations/search?q=a"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("s-maxage=86400");
    const json = await res.json();
    expect(json.items).toEqual([]);
  });

  it("7. Capacity check distinguishes city/LGA vs state vs country precision and gives succinct digit-free advice", () => {
    expect(classifyLocationPrecision({ country: "Nigeria", state: "Lagos", province: "12 Admiralty Way, Lekki" })).toBe("city");
    expect(classifyLocationPrecision({ country: "Nigeria", state: "Lagos", province: "Ikeja" })).toBe("city");
    expect(classifyLocationPrecision({ country: "Nigeria", state: "Lagos" })).toBe("state");
    expect(classifyLocationPrecision({ country: "Nigeria" })).toBe("country");
    expect(classifyLocationPrecision({ targetingAll: true, country: "Nigeria" })).toBe("none");

    const tightCity = evaluateCapacityVerdict({
      counts: { globalCount: 5000, countryCount: 2000, strictCount: 800 },
      input: {
        requestedImpressions: 500,
        country: "Nigeria",
        state: "Lagos",
        province: "Ikeja",
      },
      requested: 500,
      baseCap: 2,
      days: 3,
      isTargetingAll: false,
      states: ["lagos"],
      hasMultiLocations: false,
      employmentFilters: [],
      hasNarrowFilters: true,
    });
    const publicRes = toPublicAdCapacityResponse(tightCity);
    expect(publicRes.locationPrecision).toBe("city");
    expect(publicRes.suggestChangeLocation).toBe(true);
    expect(publicRes.locationAdvice).toBe("Broaden target or pick another location.");
    expect(/\d/.test(publicRes.message)).toBe(false);
    expect(/\d/.test(publicRes.locationAdvice || "")).toBe(false);

    const lowCountry = evaluateCapacityVerdict({
      counts: { globalCount: 100, countryCount: 0, strictCount: 0 },
      input: {
        requestedImpressions: 10_000,
        country: "Iceland",
      },
      requested: 10_000,
      baseCap: 1,
      days: 1,
      isTargetingAll: false,
      states: [],
      hasMultiLocations: false,
      employmentFilters: [],
      hasNarrowFilters: true,
    });
    expect(lowCountry.canPublish).toBe(false);
    expect(lowCountry.suggestChangeLocation).toBe(true);
    expect(lowCountry.locationAdvice).toBe("Broaden target or pick another location.");
    expect(/\d/.test(lowCountry.message)).toBe(false);
  });

  it("8. Regression tests: SSO stale auth_time, degraded CDN cache poisoning, international street hints, zero-state advice, and Help Center cooldown sync", async () => {
    // (a) useSessionHeartbeat tracks sessionStartMs separately from stale SSO auth_time
    const hbSrc = readRepo("lib/hooks/useSessionHeartbeat.ts");
    expect(hbSrc).toContain("LAST_WEB_SESSION_START_KEY");
    expect(hbSrc).toContain("now - sessionStartMs >= WEB_INACTIVITY_TIMEOUT_MS");
    expect(hbSrc).not.toContain("validLoginAtMs && now - validLoginAtMs >= WEB_INACTIVITY_TIMEOUT_MS");

    // (b) Help Center forwards code/retryAfter, skips false lock on truncated history, and ticks auto-unlock
    const panelSrc = readRepo("components/HelpCenter/TicketHistoryPanel.tsx");
    expect(panelSrc).toContain("serverCooldownUntilMs");
    expect(panelSrc).toContain("if (historyTruncated)");
    expect(panelSrc).toContain('res.code === "FOLLOWUP_COOLDOWN"');
    const helpPageSrc = readRepo("components/HelpCenter/page.tsx");
    expect(helpPageSrc).toContain('retryAfter: typeof json?.retryAfter === "number" ? json.retryAfter : undefined');

    // (c) Pure local search returns source: "local" with zero external fetch and long CDN cache headers
    const failFetch = vi.fn();
    vi.stubGlobal("fetch", failFetch);
    resetGlobalSearchCacheForTest();
    const localRes = await searchGlobalLocations({ query: "Lagos", limit: 5 });
    expect(localRes.items.length).toBeGreaterThan(0);
    expect(localRes.source).toBe("local");
    expect(failFetch).not.toHaveBeenCalled();

    const { GET } = await import("@/app/api/locations/search/route");
    const routeRes = await GET(new NextRequest("http://localhost:3000/api/locations/search?q=Lagos"));
    expect(routeRes.status).toBe(200);
    expect(routeRes.headers.get("Cache-Control")).toContain("s-maxage=86400");

    // (d) Precision caps strictly at "city" (aligned with locationHash.ts 3 buckets)
    expect(classifyLocationPrecision({ country: "France", state: "Île-de-France", province: "Rue de Rivoli, Paris" })).toBe("city");
    expect(classifyLocationPrecision({ country: "Brazil", state: "São Paulo", province: "Avenida Paulista, São Paulo" })).toBe("city");
    expect(classifyLocationPrecision({ country: "Italy", state: "Lazio", province: "Via del Corso, Rome" })).toBe("city");
    expect(classifyLocationPrecision({ country: "Germany", state: "Berlin", province: "Friedrichstraße, Berlin" })).toBe("city");

    // (e) Zero-user state inside populated country still advises picking another location
    const emptyStateVerdict = evaluateCapacityVerdict({
      counts: { globalCount: 50_000, countryCount: 20_000, strictCount: 0 },
      input: { requestedImpressions: 500, country: "Nigeria", state: "Zamfara" },
      requested: 500,
      baseCap: 1,
      days: 1,
      isTargetingAll: false,
      states: ["zamfara"],
      hasMultiLocations: false,
      employmentFilters: [],
      hasNarrowFilters: true,
    });
    expect(emptyStateVerdict.suggestChangeLocation).toBe(true);
    expect(emptyStateVerdict.locationAdvice).toBe("Broaden target or pick another location.");

    // (f) capacityEstimator & Edge adCapacity only split semicolon multi-locations for primaryCountry
    const capSrc = readRepo("lib/ads/capacityEstimator.ts");
    const edgeCapSrc = readRepo("supabase/functions/_shared/adCapacity.ts");
    expect(capSrc).toContain('input.province.includes(";")');
    expect(edgeCapSrc).toContain('input.province.includes(";")');

    // (g) Step2Budget does not falsely say "Reach available here." when telemetry is offline
    const step2Src = readRepo("components/Ad/Step2Budget.tsx");
    expect(step2Src).toMatch(/isTelemetryOffline\s*\?\s*safeCap\.message/);
  });
});
