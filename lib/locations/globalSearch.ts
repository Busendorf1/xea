import { GLOBAL_COUNTRIES } from "@/lib/utils/globalCountries";
import { locationData } from "@/lib/utils/locations";

export type LocationPrecision = "country" | "state" | "city";

export interface GlobalLocationSuggestion {
  id: string;
  label: string;
  country: string;
  state: string;
  city: string;
  precision: LocationPrecision;
}

const COUNTRY_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["united states", "united states of america", "usa", "us"],
  ["united kingdom", "uk", "great britain", "gb"],
  ["czechia", "czech republic"],
  ["congo (drc)", "democratic republic of the congo", "dr congo", "drc"],
  ["congo (republic)", "republic of the congo", "congo"],
  ["côte d'ivoire", "cote d'ivoire", "ivory coast"],
  ["south korea", "republic of korea", "korea"],
  ["north korea", "democratic people's republic of korea"],
  ["russia", "russian federation"],
  ["turkey", "türkiye", "turkiye"],
  ["cabo verde", "cape verde"],
  ["eswatini", "swaziland"],
  ["timor-leste", "east timor"],
  ["myanmar", "burma"],
  ["vietnam", "viet nam"],
  ["laos", "lao pdr"],
  ["palestine", "state of palestine", "palestinian territories"],
];

const COUNTRY_ALIAS_MAP = new Map<string, Set<string>>();
for (const group of COUNTRY_ALIAS_GROUPS) {
  const set = new Set(group);
  for (const name of group) {
    COUNTRY_ALIAS_MAP.set(name, set);
  }
}

export function countriesMatch(candidate: string, filterLower: string): boolean {
  const candLower = candidate.toLowerCase().trim();
  if (!filterLower) return true;
  if (candLower === filterLower) return true;
  const aliases = COUNTRY_ALIAS_MAP.get(filterLower);
  return Boolean(aliases && aliases.has(candLower));
}

export function sanitizeLocationText(raw: unknown, maxLen = 100): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001F\u007F<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Pure local Country -> State/Region -> City/LGA/District lookup.
 * Capped at LGA/City precision to match HMAC buckets in locationHash.ts
 * with zero external geocoding calls, zero rate-limit risk, and 500M+ scale safety.
 */
export function matchLocalLocations(
  rawQuery: string,
  rawCountryFilter?: string,
  limit = 8
): GlobalLocationSuggestion[] {
  const q = sanitizeLocationText(rawQuery, 80).toLowerCase();
  const countryFilter = sanitizeLocationText(rawCountryFilter, 80).toLowerCase();
  if (q.length < 2) return [];
  const cap = Math.max(1, Math.min(12, Math.floor(limit)));
  const out: GlobalLocationSuggestion[] = [];
  const seen = new Set<string>();

  const pushUnique = (item: GlobalLocationSuggestion) => {
    const key = item.label.toLowerCase();
    if (seen.has(key) || out.length >= cap) return;
    seen.add(key);
    out.push(item);
  };

  for (const [country, states] of Object.entries(locationData)) {
    if (countryFilter && !countriesMatch(country, countryFilter)) continue;
    for (const st of states) {
      if (st.name.toLowerCase().includes(q)) {
        pushUnique({
          id: `local:state:${country}:${st.name}`,
          label: `${st.name}, ${country}`,
          country,
          state: st.name,
          city: "",
          precision: "state",
        });
      }
      for (const city of st.cities) {
        if (
          city.toLowerCase().includes(q) ||
          `${city}, ${st.name}`.toLowerCase().includes(q)
        ) {
          pushUnique({
            id: `local:city:${country}:${st.name}:${city}`,
            label: `${city}, ${st.name}, ${country}`,
            country,
            state: st.name,
            city,
            precision: "city",
          });
        }
        if (out.length >= cap) return out;
      }
    }
  }

  for (const c of GLOBAL_COUNTRIES) {
    if (countryFilter && !countriesMatch(c, countryFilter)) continue;
    if (c.toLowerCase().includes(q)) {
      pushUnique({
        id: `local:country:${c}`,
        label: c,
        country: c,
        state: "",
        city: "",
        precision: "country",
      });
    }
    if (out.length >= cap) return out;
  }

  return out;
}

export async function searchGlobalLocations(params: {
  query: string;
  country?: string;
  limit?: number;
}): Promise<{ items: GlobalLocationSuggestion[]; source: "local" }> {
  const cleanQuery = sanitizeLocationText(params.query, 100);
  const cleanCountry = sanitizeLocationText(params.country, 80);
  const limit = Math.max(1, Math.min(12, Math.floor(Number(params.limit) || 8)));

  if (cleanQuery.length < 2) {
    return { items: [], source: "local" };
  }

  return {
    items: matchLocalLocations(cleanQuery, cleanCountry, limit),
    source: "local",
  };
}

export function resetGlobalSearchCacheForTest(): void {
  // No external cache retained in pure local mode.
}
