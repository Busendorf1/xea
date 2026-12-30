export interface EdgeAdCapacityInput {
  requestedImpressions: number;
  userFrequencyCap?: number | string | null;
  campaignDays?: number | string | null;
  targetingAll?: boolean | null;
  country?: string | string[] | null;
  state?: string | string[] | null;
  province?: string | string[] | null;
  gender?: string | string[] | null;
  ageRange?: number[] | string[] | string | null;
  employmentStatus?: string | string[] | null;
  industry?: string[] | string | null;
  interest?: string[] | string | null;
  lifestyle?: string[] | string | null;
  behavior?: string[] | string | null;
  personality?: string[] | string | null;
  advertiserEmail?: string | null;
  unmonetizedOnly?: boolean | null;
}

export type EdgePublicCapacityAvailability = "available" | "tight" | "unavailable";

export type EdgeLocationPrecisionLevel = "none" | "country" | "state" | "city";

export interface EdgePublicAdCapacityResponse {
  telemetryAvailable: boolean;
  allowed: boolean;
  canPublish: boolean;
  availability: EdgePublicCapacityAvailability;
  status: EdgePublicCapacityAvailability;
  suggestBroadenTarget: boolean;
  suggestIncreaseFrequency: boolean;
  suggestChangeLocation?: boolean;
  locationPrecision?: EdgeLocationPrecisionLevel;
  locationAdvice?: string | null;
  message: string;
}

export interface EdgeAdCapacityAssessment {
  telemetryAvailable: boolean;
  allowed: boolean;
  canPublish: boolean;
  availability: EdgePublicCapacityAvailability;
  status: "optimal" | "broadened_needed" | "capped" | "unavailable";
  requestedImpressions: number;
  maxOrderableImpressions: number;
  strictTierImpressions: number;
  broadeningApplied: boolean;
  suggestBroadenTarget: boolean;
  suggestIncreaseFrequency: boolean;
  suggestChangeLocation?: boolean;
  locationPrecision?: EdgeLocationPrecisionLevel;
  locationAdvice?: string | null;
  message: string;
}

export function toPublicEdgeCapacityResponse(
  assessment: EdgeAdCapacityAssessment,
): EdgePublicAdCapacityResponse {
  const canPublish = Boolean(assessment.canPublish ?? assessment.allowed);
  const availability: EdgePublicCapacityAvailability =
    assessment.availability ??
    (!assessment.telemetryAvailable
      ? "available"
      : !canPublish
      ? "unavailable"
      : assessment.status === "broadened_needed" || assessment.broadeningApplied
      ? "tight"
      : "available");

  const safeMessage =
    typeof assessment.message === "string" && !/\d/.test(assessment.message)
      ? assessment.message
      : !canPublish
      ? "Requested reach exceeds current availability for this target. Broaden your targeting or increase frequency per viewer to proceed."
      : availability === "tight"
      ? "Audience is tight for this target. Rollover will help deliver your campaign, or you can broaden targeting or increase frequency."
      : "Audience available — ready to publish.";

  const safeAdvice =
    typeof assessment.locationAdvice === "string" && !/\d/.test(assessment.locationAdvice)
      ? assessment.locationAdvice
      : null;

  return {
    telemetryAvailable: Boolean(assessment.telemetryAvailable),
    allowed: canPublish,
    canPublish,
    availability,
    status: availability,
    suggestBroadenTarget: Boolean(assessment.suggestBroadenTarget),
    suggestIncreaseFrequency: Boolean(
      assessment.suggestIncreaseFrequency ?? (!canPublish || availability === "tight"),
    ),
    ...(assessment.suggestChangeLocation !== undefined
      ? { suggestChangeLocation: Boolean(assessment.suggestChangeLocation) }
      : {}),
    ...(assessment.locationPrecision ? { locationPrecision: assessment.locationPrecision } : {}),
    ...(safeAdvice ? { locationAdvice: safeAdvice } : {}),
    message: safeMessage,
  };
}

export interface CachedEdgeCounts {
  globalCount: number;
  countryCount: number;
  strictCount: number;
}

const CAPACITY_LADDER: readonly number[] = [
  0, 100, 110, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500, 510, 525,
  550, 575, 600, 650, 700, 750, 800, 850, 900, 950, 1_000, 1_250, 1_500, 1_750,
  2_000, 2_250, 2_500, 2_750, 3_000, 3_250, 3_500, 3_750, 4_000, 4_500, 5_000,
  6_000, 7_500, 10_000, 12_500, 15_000, 20_000, 25_000, 35_000, 50_000, 75_000,
  100_000, 150_000, 200_000, 250_000, 350_000, 500_000, 750_000, 1_000_000,
  1_500_000, 2_000_000, 2_500_000, 3_500_000, 5_000_000,
];

export const CAPACITY_WILDCARDS = new Set([
  "", "all", "both", "everyone", "all countries", "all gender", "all genders",
  "all states", "all locations", "all industries", "all interests", "any",
  "worldwide", "global", "placeholder", "none",
]);

export const MAX_CAPACITY_TOKEN_LEN = 80;
const MAX_TOKENS_PER_DIM = 10;

export function normalizeCapacityToken(val: unknown): string {
  return String(val ?? "").trim().toLowerCase().slice(0, MAX_CAPACITY_TOKEN_LEN);
}

export function classifyEdgeLocationPrecision(input: {
  targetingAll?: boolean | null;
  country?: string | string[] | null;
  state?: string | string[] | null;
  province?: string | string[] | null;
}): EdgeLocationPrecisionLevel {
  if (input.targetingAll) return "none";
  const provRaw = typeof input.province === "string" ? input.province.trim() : "";
  const firstEntry = provRaw ? provRaw.split(";")[0].trim() : "";
  if (firstEntry && isConcreteTargetingValue(firstEntry)) {
    return "city";
  }
  if (isConcreteTargetingValue(input.state)) return "state";
  if (isConcreteTargetingValue(input.country)) return "country";
  return "none";
}

export function isConcreteTargetingValue(val: unknown): boolean {
  if (Array.isArray(val)) {
    return val.some((entry) => isConcreteTargetingValue(entry));
  }
  const raw = String(val ?? "").trim();
  if (!raw) return false;
  return raw
    .split(/[;,]/)
    .map((part) => normalizeCapacityToken(part))
    .some((tok) => tok.length > 0 && !CAPACITY_WILDCARDS.has(tok));
}

export function buildCaseVariants(val: string): string[] {
  const trimmed = String(val ?? "").trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  const titleCase = lower.replace(/\b([a-z])/g, (ch) => ch.toUpperCase());
  const upper = trimmed.toUpperCase();
  return Array.from(new Set([trimmed, lower, titleCase, upper]));
}

export function applyExactCaseFilter(
  // deno-lint-ignore no-explicit-any
  query: any,
  col: string,
  rawVal: string,
  // deno-lint-ignore no-explicit-any
): any {
  const variants = buildCaseVariants(rawVal);
  if (variants.length === 0) return query;
  if (variants.length === 1) {
    if (typeof query?.eq === "function") return query.eq(col, variants[0]);
    if (typeof query?.in === "function") return query.in(col, variants);
    return query;
  }
  if (typeof query?.in === "function") return query.in(col, variants);
  if (typeof query?.eq === "function") return query.eq(col, variants[0]);
  return query;
}

export function normalizeTokenList(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val
      .slice(0, 50)
      .map(normalizeCapacityToken)
      .filter((t) => t.length > 0 && !CAPACITY_WILDCARDS.has(t))
      .slice(0, MAX_TOKENS_PER_DIM);
  }
  if (typeof val === "string") {
    const trimmed = val.trim().slice(0, 1000);
    if (!trimmed) return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return normalizeTokenList(parsed);
      } catch {}
    }
    return trimmed
      .split(",")
      .slice(0, 50)
      .map(normalizeCapacityToken)
      .filter((t) => t.length > 0 && !CAPACITY_WILDCARDS.has(t))
      .slice(0, MAX_TOKENS_PER_DIM);
  }
  return [];
}

export async function getEdgeReserveFactor(): Promise<number> {
  try {
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "paayh-capacity-reserve";
    const buf = new TextEncoder().encode(key);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
    return 0.8 + (hash[0] / 255) * 0.1;
  } catch {
    return 0.85;
  }
}

export function quantizeDeliverableCapacity(raw: number, reserveFactor: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  const buffered = Math.floor(raw * reserveFactor);
  let selected = 0;
  for (const step of CAPACITY_LADDER) {
    if (step <= buffered) selected = step;
    else break;
  }
  return selected;
}

export function adjustOwnerPoolCount(rawCount: number, ownerAdjustment: number): number {
  const safeCount = Math.max(0, Math.floor(Number(rawCount) || 0));
  if (safeCount <= 0) return 0;
  if (safeCount === 1) return 1;
  return Math.max(1, safeCount - ownerAdjustment);
}

export function parseAgeSpan(ageRange: EdgeAdCapacityInput["ageRange"]): number {
  if (Array.isArray(ageRange) && ageRange.length >= 2) {
    const min = Number(ageRange[0]);
    const max = Number(ageRange[1]);
    if (Number.isFinite(min) && Number.isFinite(max) && max >= min) {
      return Math.max(1, max - min);
    }
  }
  if (typeof ageRange === "string" && ageRange.trim()) {
    const nums = ageRange.match(/\d+/g)?.map(Number) || [];
    if (nums.length >= 2 && nums[1] >= nums[0]) {
      return Math.max(1, nums[1] - nums[0]);
    }
  }
  return 82;
}

const EDGE_L1_TTL_MS = 60_000;
const EDGE_L1_SMALL_POOL_TTL_MS = 15_000;
const EDGE_L1_MAX_ENTRIES = 2_000;
const edgeCountsCacheByClient = new WeakMap<
  object,
  Map<string, { expiresAt: number; value: CachedEdgeCounts }>
>();
const edgeCountsCacheByUrl = new Map<
  string,
  Map<string, { expiresAt: number; value: CachedEdgeCounts }>
>();

function getEdgeClientUrlKey(client: unknown): string | null {
  if (!client || typeof client !== "object") return null;
  const rawUrl = (client as { supabaseUrl?: unknown }).supabaseUrl;
  if (typeof rawUrl === "string" && rawUrl.trim().length > 0) {
    return rawUrl.trim().toLowerCase();
  }
  return null;
}

function getEdgeL1Map(
  client: unknown,
  createIfMissing: boolean,
): Map<string, { expiresAt: number; value: CachedEdgeCounts }> | null {
  if (!client || typeof client !== "object") return null;
  const urlKey = getEdgeClientUrlKey(client);
  if (urlKey) {
    let map = edgeCountsCacheByUrl.get(urlKey);
    if (!map && createIfMissing) {
      map = new Map();
      edgeCountsCacheByUrl.set(urlKey, map);
    }
    return map || null;
  }
  let map = edgeCountsCacheByClient.get(client);
  if (!map && createIfMissing) {
    map = new Map();
    edgeCountsCacheByClient.set(client, map);
  }
  return map || null;
}

export function getEdgeL1Counts(client: unknown, key: string): CachedEdgeCounts | null {
  const map = getEdgeL1Map(client, false);
  if (!map) return null;
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    map.delete(key);
    return null;
  }
  return entry.value;
}

export function setEdgeL1Counts(client: unknown, key: string, value: CachedEdgeCounts): void {
  const map = getEdgeL1Map(client, true);
  if (!map) return;
  if (map.size >= EDGE_L1_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  const ttlMs = value.globalCount < 1_000 ? EDGE_L1_SMALL_POOL_TTL_MS : EDGE_L1_TTL_MS;
  map.set(key, { expiresAt: Date.now() + ttlMs, value });
}
