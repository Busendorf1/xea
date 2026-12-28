import { countryList, locationData } from "./locations";
import {
  MANUAL_LOCATION_PENDING_LEGACY_KEY,
  setManualLocationPendingForViewer,
} from "./scopedClientStorage";

export interface GpsLocationResult {
  country: string;
  state: string;
  location: string;
  latitude?: number;
  longitude?: number;
  accuracy?: number;
  rawAddress?: Record<string, unknown>;
  error?: string;
  permissionDenied?: boolean;
  source?: "gps" | "ip";
}

export const PROOF_OF_LOCATION_KEY_PREFIX = "paayh_proof_of_location_v1_";
export const MANUAL_LOCATION_PENDING_KEY = MANUAL_LOCATION_PENDING_LEGACY_KEY;

const GEO_FETCH_TIMEOUT_MS = 3800;
const GPS_LOCK_TIMEOUT_MS = 4000;
const GPS_MAX_AGE_MS = 60_000;
const REV_GEO_CACHE_TTL_MS = 15 * 60 * 1000;
const REV_GEO_SESSION_PREFIX = "paayh_revgeo_v1_";

interface CachedReverseGeoEntry {
  country: string;
  state: string;
  location: string;
  rawAddress?: Record<string, unknown>;
  expiresAt: number;
}

const reverseGeocodeCache = new Map<string, CachedReverseGeoEntry>();

function isValidCoordinatePair(lat: number, lon: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
  if (Math.abs(lat) < 0.0001 && Math.abs(lon) < 0.0001) return false;
  return true;
}

function getQuantizedCoordKey(lat: number, lon: number): string {
  return `${lat.toFixed(2)},${lon.toFixed(2)}`;
}

function readReverseGeoCache(key: string): CachedReverseGeoEntry | null {
  const now = Date.now();
  const l1 = reverseGeocodeCache.get(key);
  if (l1) {
    if (l1.expiresAt > now) return l1;
    reverseGeocodeCache.delete(key);
  }
  if (typeof window !== "undefined") {
    try {
      const raw = sessionStorage.getItem(`${REV_GEO_SESSION_PREFIX}${key}`);
      if (raw) {
        const parsed = JSON.parse(raw) as CachedReverseGeoEntry;
        if (parsed && parsed.country && parsed.expiresAt > now) {
          reverseGeocodeCache.set(key, parsed);
          return parsed;
        }
        sessionStorage.removeItem(`${REV_GEO_SESSION_PREFIX}${key}`);
      }
    } catch {}
  }
  return null;
}

function writeReverseGeoCache(key: string, entry: CachedReverseGeoEntry): void {
  if (reverseGeocodeCache.size >= 100 && !reverseGeocodeCache.has(key)) {
    const oldest = reverseGeocodeCache.keys().next().value;
    if (oldest) reverseGeocodeCache.delete(oldest);
  }
  reverseGeocodeCache.set(key, entry);
  if (typeof window !== "undefined") {
    try {
      sessionStorage.setItem(`${REV_GEO_SESSION_PREFIX}${key}`, JSON.stringify(entry));
    } catch {}
  }
}

async function fetchJsonWithTimeout(url: string, timeoutMs = GEO_FETCH_TIMEOUT_MS): Promise<any | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseBigDataCloudPayload(data: any): {
  country: string;
  state: string;
  location: string;
  rawAddress: Record<string, unknown>;
} {
  const rawCountry = data?.countryName || "";
  const matchedCountry = countryList.find((c) => c.toLowerCase() === rawCountry.toLowerCase()) || rawCountry;
  const rawState = data?.principalSubdivision || data?.localityInfo?.administrative?.[1]?.name || "";
  const matchedState = normalizeStateName(rawState, matchedCountry);
  const rawCity =
    data?.city ||
    data?.locality ||
    data?.localityInfo?.locality?.[0]?.name ||
    data?.localityInfo?.administrative?.[2]?.name ||
    "";
  const matchedCity = normalizeCityName(rawCity, matchedCountry, matchedState);

  return {
    country: matchedCountry,
    state: matchedState,
    location: matchedCity || matchedState,
    rawAddress: data,
  };
}

async function reverseGeocodeCoords(
  lat: number,
  lon: number
): Promise<{ country: string; state: string; location: string; rawAddress?: Record<string, unknown> } | null> {
  if (!isValidCoordinatePair(lat, lon)) return null;

  const coordKey = getQuantizedCoordKey(lat, lon);
  const cached = readReverseGeoCache(coordKey);
  if (cached) {
    return {
      country: cached.country,
      state: cached.state,
      location: cached.location,
      rawAddress: cached.rawAddress,
    };
  }

  const data = await fetchJsonWithTimeout(
    `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`,
    GEO_FETCH_TIMEOUT_MS
  );
  if (!data) return null;

  const parsed = parseBigDataCloudPayload(data);
  if (!parsed.country) return null;

  writeReverseGeoCache(coordKey, {
    ...parsed,
    expiresAt: Date.now() + REV_GEO_CACHE_TTL_MS,
  });
  return parsed;
}

export function markWebManualLocationSelected(email?: string | null): void {
  if (typeof window === "undefined") return;
  try {
    setManualLocationPendingForViewer(email, true);
    window.dispatchEvent(new CustomEvent("paayh:manual_location_selected"));
  } catch {}
}

export function recordWebGpsProofVerified(
  email: string | null | undefined,
  coords: { country: string; state: string; location: string; latitude?: number; longitude?: number }
): void {
  if (typeof window === "undefined") return;
  try {
    const cleanEmail = (email || "").toLowerCase().trim();
    const payload = {
      verified: true,
      agreed: true,
      source: "gps",
      country: coords.country,
      state: coords.state,
      location: coords.location,
      latitude: coords.latitude,
      longitude: coords.longitude,
      verifiedAt: Date.now(),
    };
    if (cleanEmail) {
      localStorage.setItem(`${PROOF_OF_LOCATION_KEY_PREFIX}${cleanEmail}`, JSON.stringify(payload));
    }
    localStorage.setItem(`${PROOF_OF_LOCATION_KEY_PREFIX}active`, JSON.stringify(payload));
    setManualLocationPendingForViewer(cleanEmail, false);
  } catch {}
}

/**
 * Fast, permission-free IP-based geolocation fallback.
 * Uses BigDataCloud client-side IP lookup with ipwho.is secondary fallback
 * and tight 3.8s AbortController timeouts when browser GPS is blocked, denied, or slow.
 */
export async function detectIpLocation(): Promise<GpsLocationResult> {
  // Primary IP geolocation provider: BigDataCloud
  const data = await fetchJsonWithTimeout(
    "https://api.bigdatacloud.net/data/reverse-geocode-client?localityLanguage=en",
    GEO_FETCH_TIMEOUT_MS
  );
  if (data) {
    const parsed = parseBigDataCloudPayload(data);
    if (parsed.country) {
      return {
        country: parsed.country,
        state: parsed.state,
        location: parsed.location,
        latitude: typeof data.latitude === "number" ? data.latitude : undefined,
        longitude: typeof data.longitude === "number" ? data.longitude : undefined,
        rawAddress: data,
        source: "ip",
      };
    }
  }

  // Secondary IP geolocation provider fallback: ipwho.is
  const data2 = await fetchJsonWithTimeout("https://ipwho.is/", GEO_FETCH_TIMEOUT_MS);
  if (data2 && data2.success !== false && data2.country) {
    const rawCountry = data2.country || "";
    const matchedCountry = countryList.find((c) => c.toLowerCase() === rawCountry.toLowerCase()) || rawCountry;
    const matchedState = normalizeStateName(data2.region || "", matchedCountry);
    const matchedCity = normalizeCityName(data2.city || "", matchedCountry, matchedState);

    return {
      country: matchedCountry,
      state: matchedState,
      location: matchedCity || matchedState,
      latitude: typeof data2.latitude === "number" ? data2.latitude : undefined,
      longitude: typeof data2.longitude === "number" ? data2.longitude : undefined,
      rawAddress: data2,
      source: "ip",
    };
  }

  return {
    country: "",
    state: "",
    location: "",
    error: "Unable to determine region from network location.",
  };
}

/**
 * Clean and normalize state/region names.
 * Removes common suffixes like "State", "Province", "Region", "Governorate", etc.
 */
export function normalizeStateName(rawState: string, country: string): string {
  if (!rawState) return "";
  const clean = rawState.replace(/\s+(State|Province|Region|Governorate|Department|District|Territory)$/i, "").trim();

  const statesInCountry = locationData[country];
  if (statesInCountry) {
    const matched = statesInCountry.find(
      (s) => s.name.toLowerCase() === clean.toLowerCase() || s.name.toLowerCase() === rawState.toLowerCase()
    );
    if (matched) return matched.name;
  }
  return clean || rawState;
}

/**
 * Clean and normalize city/locality names.
 */
export function normalizeCityName(rawCity: string, country: string, state: string): string {
  if (!rawCity) return "";
  const clean = rawCity.trim();

  const statesInCountry = locationData[country];
  if (statesInCountry) {
    const stateObj = statesInCountry.find((s) => s.name.toLowerCase() === state.toLowerCase());
    if (stateObj) {
      const matchedCity = stateObj.cities.find((c) => c.toLowerCase() === clean.toLowerCase());
      if (matchedCity) return matchedCity;
    }
  }
  return clean;
}

async function resolvePositionWithFastFallback(options: {
  strictSourceGps: boolean;
  timeoutErrorMsg: string;
  deniedErrorMsg: string;
}): Promise<GpsLocationResult> {
  if (typeof window === "undefined") {
    return { country: "", state: "", location: "", error: "Geolocation requires a browser environment." };
  }

  const runIpFallback = async (errMsg: string): Promise<GpsLocationResult> => {
    const ipRes = await detectIpLocation();
    if (ipRes.country) {
      return options.strictSourceGps ? { ...ipRes, source: "gps" } : ipRes;
    }
    return {
      country: "",
      state: "",
      location: "",
      error: errMsg,
    };
  };

  if (!navigator.geolocation) {
    return runIpFallback(options.deniedErrorMsg);
  }

  // Fast-path: if browser permission is already explicitly set to 'denied', skip waiting and use IP fallback immediately
  if (navigator.permissions && navigator.permissions.query) {
    try {
      const status = await navigator.permissions.query({ name: "geolocation" as PermissionName });
      if (status.state === "denied") {
        return runIpFallback(options.deniedErrorMsg);
      }
    } catch {}
  }

  return new Promise((resolve) => {
    let resolved = false;

    const timeoutTimer = setTimeout(async () => {
      if (!resolved) {
        resolved = true;
        resolve(await runIpFallback(options.timeoutErrorMsg));
      }
    }, GPS_LOCK_TIMEOUT_MS + 300);

    // Fast coarse/cached position lock first (enableHighAccuracy: false, maximumAge: 60s, timeout: 4s)
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutTimer);

        const lat = position.coords.latitude;
        const lon = position.coords.longitude;
        const accuracy = Number.isFinite(position.coords.accuracy) ? position.coords.accuracy : undefined;

        const geo = await reverseGeocodeCoords(lat, lon);
        if (geo && geo.country) {
          resolve({
            country: geo.country,
            state: geo.state,
            location: geo.location,
            latitude: lat,
            longitude: lon,
            accuracy,
            rawAddress: geo.rawAddress,
            source: "gps",
          });
          return;
        }

        resolve(await runIpFallback("Could not resolve your country from coordinates. Please try again."));
      },
      async () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(timeoutTimer);
        resolve(await runIpFallback(options.deniedErrorMsg));
      },
      { enableHighAccuracy: false, timeout: GPS_LOCK_TIMEOUT_MS, maximumAge: GPS_MAX_AGE_MS }
    );
  });
}

/**
 * Request GPS location from browser, reverse geocode coordinates (with quantized cache),
 * and fall back quickly to IP geolocation if blocked or slow.
 */
export async function detectGpsLocation(): Promise<GpsLocationResult> {
  return resolvePositionWithFastFallback({
    strictSourceGps: false,
    timeoutErrorMsg: "Location request timed out. You may enter manually.",
    deniedErrorMsg: "Location auto-detection unavailable. Please select your region below.",
  });
}

/**
 * Location Authentication for Proof of Location Enforcement.
 * Uses fast coarse/cached GPS lock + quantized reverse-geocode cache first,
 * seamlessly falling back to IP geolocation on denial/timeout.
 */
export async function authenticateStrictGpsLocation(): Promise<GpsLocationResult> {
  return resolvePositionWithFastFallback({
    strictSourceGps: true,
    timeoutErrorMsg: "Location signal timed out. Please check your internet connection and try again.",
    deniedErrorMsg: "Could not verify your location. Please check your connection or browser location settings and try again.",
  });
}
