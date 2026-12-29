/**
 * Canonical Saved Audience History & Retargeting definitions.
 * Shared across Web UI, Next.js API routes, and Feed serving.
 *
 * Storage principle (500M+ scale):
 * - Database stores ONLY `viewer_id UUID` + compact bitmasks (`flags`, `cta_mask`,
 *   `category_mask`), `view_count`, and timestamps — zero emails, zero copied UUID arrays.
 * - Advertisers only ever see aggregate counts, never individual viewer identities.
 */

export const AUDIENCE_FLAG = {
  VIEWED: 1, // 1 << 0
  CLICKED_CTA: 2, // 1 << 1
  BOOKMARKED: 4, // 1 << 2
  PINNED: 8, // 1 << 3
  PITCH_REQUESTED: 16, // 1 << 4
  PITCHED: 32, // 1 << 5
  INQUIRY_BOUGHT: 64, // 1 << 6
  INQUIRY_TALKING: 128, // 1 << 7
  INQUIRY_NOT_YET: 256, // 1 << 8
  POLLED: 512, // 1 << 9
  SHARED: 1024, // 1 << 10
} as const;

export const AUDIENCE_FLAG_ALL_MASK = 2047; // bits 0..10
export const AUDIENCE_INQUIRY_MASK =
  AUDIENCE_FLAG.INQUIRY_BOUGHT | AUDIENCE_FLAG.INQUIRY_TALKING | AUDIENCE_FLAG.INQUIRY_NOT_YET;

export const CTA_CHANNEL_BIT = {
  whatsapp: 1, // 1 << 0
  phone: 2, // 1 << 1
  website: 4, // 1 << 2
  email: 8, // 1 << 3
  product_cta: 16, // 1 << 4
  ios: 32, // 1 << 5
  android: 64, // 1 << 6
  watch_now: 128, // 1 << 7
  poll: 256, // 1 << 8
  read_more: 512, // 1 << 9
  share: 1024, // 1 << 10
} as const;

export const CTA_CHANNEL_ALL_MASK = 2047;

export const AD_CATEGORY_BIT = {
  individual: 1, // 1 << 0
  creators_and_artist: 2, // 1 << 1
  business: 4, // 1 << 2
  product_sales: 8, // 1 << 3
  government: 16, // 1 << 4
  politics: 32, // 1 << 5
} as const;

export const AD_CATEGORY_ALL_MASK = 63;

export const MAX_SAVED_AUDIENCE_COUNT = 5_000_000;
export const MAX_SAVED_FREQUENCY_CAP = 5_000_000;
export const MAX_RECENCY_DAYS = 365;
export const MAX_MIN_VIEWS = 1000;
export const SAVED_AUDIENCE_COUNT_SCAN_CAP = 250_000;

export const AUTO_BROADEN_REQUIRED_MESSAGE =
  "Agree to auto-broaden for offline or removed accounts to use Saved Audience.";

export function isAutoBroadenDeclined(rawSpec: unknown): boolean {
  if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) return false;
  const obj = rawSpec as Record<string, unknown>;
  const mode = typeof obj.mode === "string" ? obj.mode.trim().toLowerCase() : "";
  if (mode === "off" || mode === "") return false;
  return obj.autoBroaden === false || obj.auto_broaden === false;
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SavedAudienceMode = "off" | "all" | "all_plus_new" | "custom";

export interface SavedAudienceFilter {
  includeMask: number;
  anyMask: number;
  excludeMask: number;
  ctaMask: number;
  categoryMask: number;
  recencyDays: number | null;
  minViews: number;
}

export interface SavedAudienceSpec extends SavedAudienceFilter {
  mode: Exclude<SavedAudienceMode, "off">;
  targetCount: number | null;
  includeNew: boolean;
  autoBroaden?: boolean;
  savedFrequencyCap: number;
  advertiserId?: string;
}

export interface SavedAudienceSummary {
  totalCount: number;
  viewedCount: number;
  clickedCtaCount: number;
  noCtaClickCount: number;
  bookmarkedCount: number;
  pinnedCount: number;
  pitchRequestedCount: number;
  pitchedCount: number;
  inquiryBoughtCount: number;
  inquiryTalkingCount: number;
  inquiryNotYetCount: number;
  polledCount: number;
  sharedCount: number;
  hidden?: boolean;
  hasCompletedAd?: boolean;
  clearedAt?: string | null;
  audienceVersion?: number;
}

export interface SavedAudienceCountResult {
  count: number;
  isEstimate: boolean;
  capped: boolean;
}

export interface SavedAudienceMatchRow {
  advertiserId: string;
  flags: number;
  ctaMask: number;
  categoryMask: number;
  viewCount: number;
  lastSeenAt: string | null;
  lastEngagedAt?: string | null;
  firstSeenAt?: string | null;
}

export interface SavedAudiencePresetOption {
  id: string;
  label: string;
  summaryKey: keyof SavedAudienceSummary;
  includeMask: number;
  excludeMask: number;
}

export const SAVED_AUDIENCE_PRESETS: readonly SavedAudiencePresetOption[] = [
  { id: "all", label: "All saved", summaryKey: "totalCount", includeMask: 0, excludeMask: 0 },
  {
    id: "clicked_cta",
    label: "Clicked CTA",
    summaryKey: "clickedCtaCount",
    includeMask: AUDIENCE_FLAG.CLICKED_CTA,
    excludeMask: 0,
  },
  {
    id: "no_cta",
    label: "No CTA click",
    summaryKey: "noCtaClickCount",
    includeMask: AUDIENCE_FLAG.VIEWED,
    excludeMask: AUDIENCE_FLAG.CLICKED_CTA,
  },
  {
    id: "bookmarked",
    label: "Bookmarked",
    summaryKey: "bookmarkedCount",
    includeMask: AUDIENCE_FLAG.BOOKMARKED,
    excludeMask: 0,
  },
  {
    id: "pinned",
    label: "Pinned",
    summaryKey: "pinnedCount",
    includeMask: AUDIENCE_FLAG.PINNED,
    excludeMask: 0,
  },
  {
    id: "pitch_requested",
    label: "Pitch req.",
    summaryKey: "pitchRequestedCount",
    includeMask: AUDIENCE_FLAG.PITCH_REQUESTED,
    excludeMask: 0,
  },
  {
    id: "pitched",
    label: "Pitched",
    summaryKey: "pitchedCount",
    includeMask: AUDIENCE_FLAG.PITCHED,
    excludeMask: 0,
  },
  {
    id: "polled",
    label: "Poll voted",
    summaryKey: "polledCount",
    includeMask: AUDIENCE_FLAG.POLLED,
    excludeMask: 0,
  },
  {
    id: "shared",
    label: "Shared",
    summaryKey: "sharedCount",
    includeMask: AUDIENCE_FLAG.SHARED,
    excludeMask: 0,
  },
  {
    id: "bought",
    label: "Bought",
    summaryKey: "inquiryBoughtCount",
    includeMask: AUDIENCE_FLAG.INQUIRY_BOUGHT,
    excludeMask: 0,
  },
  {
    id: "talking",
    label: "Talking",
    summaryKey: "inquiryTalkingCount",
    includeMask: AUDIENCE_FLAG.INQUIRY_TALKING,
    excludeMask: 0,
  },
  {
    id: "not_yet",
    label: "Not yet",
    summaryKey: "inquiryNotYetCount",
    includeMask: AUDIENCE_FLAG.INQUIRY_NOT_YET,
    excludeMask: 0,
  },
] as const;

export const CTA_CHANNEL_OPTIONS: ReadonlyArray<{ key: keyof typeof CTA_CHANNEL_BIT; label: string; bit: number }> = [
  { key: "whatsapp", label: "WhatsApp", bit: CTA_CHANNEL_BIT.whatsapp },
  { key: "phone", label: "Phone", bit: CTA_CHANNEL_BIT.phone },
  { key: "website", label: "Website", bit: CTA_CHANNEL_BIT.website },
  { key: "email", label: "Email", bit: CTA_CHANNEL_BIT.email },
  { key: "product_cta", label: "Product CTA", bit: CTA_CHANNEL_BIT.product_cta },
  { key: "ios", label: "iOS", bit: CTA_CHANNEL_BIT.ios },
  { key: "android", label: "Android", bit: CTA_CHANNEL_BIT.android },
  { key: "watch_now", label: "Watch Now", bit: CTA_CHANNEL_BIT.watch_now },
  { key: "poll", label: "Poll", bit: CTA_CHANNEL_BIT.poll },
  { key: "read_more", label: "Read More", bit: CTA_CHANNEL_BIT.read_more },
  { key: "share", label: "Share", bit: CTA_CHANNEL_BIT.share },
];

export const AD_CATEGORY_FILTER_OPTIONS: ReadonlyArray<{ key: keyof typeof AD_CATEGORY_BIT; label: string; bit: number }> = [
  { key: "individual", label: "Individual", bit: AD_CATEGORY_BIT.individual },
  { key: "creators_and_artist", label: "Creators", bit: AD_CATEGORY_BIT.creators_and_artist },
  { key: "business", label: "Business", bit: AD_CATEGORY_BIT.business },
  { key: "product_sales", label: "Product", bit: AD_CATEGORY_BIT.product_sales },
  { key: "government", label: "Gov", bit: AD_CATEGORY_BIT.government },
  { key: "politics", label: "Politics", bit: AD_CATEGORY_BIT.politics },
];

export function emptySavedAudienceSummary(): SavedAudienceSummary {
  return {
    totalCount: 0,
    viewedCount: 0,
    clickedCtaCount: 0,
    noCtaClickCount: 0,
    bookmarkedCount: 0,
    pinnedCount: 0,
    pitchRequestedCount: 0,
    pitchedCount: 0,
    inquiryBoughtCount: 0,
    inquiryTalkingCount: 0,
    inquiryNotYetCount: 0,
    polledCount: 0,
    sharedCount: 0,
    hidden: true,
    hasCompletedAd: false,
    clearedAt: null,
    audienceVersion: 1,
  };
}

function clampMask(value: unknown, maxMask: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n & maxMask;
}

function clampPositiveInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < min) return fallback;
  return Math.min(max, n);
}

export function normalizeSavedAudienceFilter(raw: unknown): SavedAudienceFilter {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const includeMask = clampMask(obj.includeMask ?? obj.include_mask, AUDIENCE_FLAG_ALL_MASK);
  const anyMask = clampMask(obj.anyMask ?? obj.any_mask, AUDIENCE_FLAG_ALL_MASK);
  const rawExclude = clampMask(obj.excludeMask ?? obj.exclude_mask, AUDIENCE_FLAG_ALL_MASK);
  // Prevent self-contradictory filter where a flag is simultaneously required and excluded
  const excludeMask = rawExclude & ~includeMask;
  const ctaMask = clampMask(obj.ctaMask ?? obj.cta_mask, CTA_CHANNEL_ALL_MASK);
  const categoryMask = clampMask(obj.categoryMask ?? obj.category_mask, AD_CATEGORY_ALL_MASK);
  const rawRecency = Number(obj.recencyDays ?? obj.recency_days);
  const recencyDays =
    Number.isFinite(rawRecency) && rawRecency > 0
      ? Math.min(MAX_RECENCY_DAYS, Math.floor(rawRecency))
      : null;
  const minViews = clampPositiveInt(obj.minViews ?? obj.min_views, 1, MAX_MIN_VIEWS, 1);

  return {
    includeMask,
    anyMask,
    excludeMask,
    ctaMask,
    categoryMask,
    recencyDays,
    minViews,
  };
}

/**
 * Strictly sanitizes and normalizes a client- or DB-supplied `retarget_spec`.
 * Always stamps `advertiserId` from the trusted server argument when provided
 * (never trusts a client-supplied `advertiserId`).
 */
export function normalizeSavedAudienceSpec(
  raw: unknown,
  options?: { serverAdvertiserId?: string | null; preserveStoredAdvertiserId?: boolean }
): SavedAudienceSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawMode = String(obj.mode || "").trim().toLowerCase();
  if (rawMode !== "all" && rawMode !== "all_plus_new" && rawMode !== "custom") {
    return null;
  }

  const filter = normalizeSavedAudienceFilter(obj);
  const rawFreq = obj.savedFrequencyCap ?? obj.saved_frequency_cap ?? obj.frequencyCap ?? obj.frequency_cap ?? 1;
  const savedFrequencyCap = clampPositiveInt(rawFreq, 1, MAX_SAVED_FREQUENCY_CAP, 1);

  let targetCount: number | null = null;
  if (rawMode === "custom") {
    const rawCount = Number(obj.targetCount ?? obj.target_count ?? 0);
    if (Number.isFinite(rawCount) && rawCount >= 1) {
      targetCount = Math.min(MAX_SAVED_AUDIENCE_COUNT, Math.floor(rawCount));
    } else {
      targetCount = 1;
    }
  }

  const includeNew =
    rawMode === "all_plus_new"
      ? true
      : rawMode === "all"
      ? false
      : Boolean(obj.includeNew ?? obj.include_new ?? false);

  let advertiserId: string | undefined;
  const serverAdv = typeof options?.serverAdvertiserId === "string" ? options.serverAdvertiserId.trim().toLowerCase() : "";
  if (serverAdv && UUID_RE.test(serverAdv)) {
    advertiserId = serverAdv;
  } else if (options?.preserveStoredAdvertiserId) {
    const storedAdv = typeof obj.advertiserId === "string" ? obj.advertiserId.trim().toLowerCase() : "";
    if (storedAdv && UUID_RE.test(storedAdv)) {
      advertiserId = storedAdv;
    }
  }

  const autoBroaden = obj.autoBroaden === false || obj.auto_broaden === false ? false : undefined;

  return {
    mode: rawMode,
    ...filter,
    targetCount,
    includeNew,
    ...(autoBroaden === false ? { autoBroaden: false } : {}),
    savedFrequencyCap,
    ...(advertiserId ? { advertiserId } : {}),
  };
}

export function createDefaultSavedAudienceSpec(
  mode: Exclude<SavedAudienceMode, "off"> = "all_plus_new"
): SavedAudienceSpec {
  return {
    mode,
    includeMask: 0,
    anyMask: 0,
    excludeMask: 0,
    ctaMask: 0,
    categoryMask: 0,
    recencyDays: null,
    minViews: 1,
    targetCount: mode === "custom" ? 100 : null,
    includeNew: mode === "all_plus_new",
    autoBroaden: true,
    savedFrequencyCap: 2,
  };
}

export function buildSavedAudienceFilterKey(filter: SavedAudienceFilter): string {
  return `${filter.includeMask}:${filter.anyMask}:${filter.excludeMask}:${filter.ctaMask}:${filter.categoryMask}:${filter.recencyDays ?? 0}:${filter.minViews}`;
}

/**
 * Pure helper placed in the DB-free module so feed rankers never pull in Redis/dbAdmin.
 */
export function extractRetargetAdvertiserId(ad: Record<string, unknown> | null | undefined): string | null {
  if (!ad || !ad.retarget_spec || typeof ad.retarget_spec !== "object") return null;
  const spec = ad.retarget_spec as Record<string, unknown>;
  const raw = typeof spec.advertiserId === "string" ? spec.advertiserId.trim().toLowerCase() : "";
  return UUID_RE.test(raw) ? raw : null;
}

/**
 * Returns true when a filter uses engaged-only semantics (any engaged flag or CTA channel),
 * matching the partial index `idx_advertiser_audience_adv_engaged` and recency column `last_engaged_at`.
 */
export function usesEngagedRecency(filter: SavedAudienceFilter): boolean {
  return (filter.includeMask & 2046) !== 0 || (filter.anyMask > 0 && (filter.anyMask & 1) === 0) || filter.ctaMask !== 0;
}

/**
 * Returns true when `filter` can be answered in O(1) directly from `advertiser_audience_stats`
 * without executing `get_advertiser_audience_count`.
 */
export function isSummaryFastPathEligible(filter: SavedAudienceFilter): boolean {
  if (filter.ctaMask !== 0 || filter.categoryMask !== 0) return false;
  if (filter.recencyDays !== null && filter.recencyDays > 0) return false;
  if (filter.minViews > 1 || filter.anyMask !== 0) return false;
  const inc = filter.includeMask;
  const exc = filter.excludeMask;
  if (inc === 0 && exc === 0) return true;
  if (inc === AUDIENCE_FLAG.VIEWED && exc === AUDIENCE_FLAG.CLICKED_CTA) return true;
  if (exc !== 0) return false;
  return (
    inc === AUDIENCE_FLAG.VIEWED ||
    inc === AUDIENCE_FLAG.CLICKED_CTA ||
    inc === AUDIENCE_FLAG.BOOKMARKED ||
    inc === AUDIENCE_FLAG.PINNED ||
    inc === AUDIENCE_FLAG.PITCH_REQUESTED ||
    inc === AUDIENCE_FLAG.PITCHED ||
    inc === AUDIENCE_FLAG.INQUIRY_BOUGHT ||
    inc === AUDIENCE_FLAG.INQUIRY_TALKING ||
    inc === AUDIENCE_FLAG.INQUIRY_NOT_YET ||
    inc === AUDIENCE_FLAG.POLLED ||
    inc === AUDIENCE_FLAG.SHARED
  );
}

/**
 * Resolves a single-variable filter directly from O(1) `advertiser_audience_stats`
 * without scanning `advertiser_audience`. Returns `null` when multi-variable scanning is required.
 */
export function resolveSummaryFastPathCount(
  filter: SavedAudienceFilter,
  summary: SavedAudienceSummary
): number | null {
  if (filter.ctaMask !== 0 || filter.categoryMask !== 0) return null;
  if (filter.recencyDays !== null && filter.recencyDays > 0) return null;
  if (filter.minViews > 1) return null;
  if (filter.anyMask !== 0) return null;

  const inc = filter.includeMask;
  const exc = filter.excludeMask;

  if (inc === 0 && exc === 0) return summary.totalCount;
  if (inc === AUDIENCE_FLAG.VIEWED && exc === AUDIENCE_FLAG.CLICKED_CTA) return summary.noCtaClickCount;
  if (exc !== 0) return null;

  switch (inc) {
    case AUDIENCE_FLAG.VIEWED:
      return summary.viewedCount;
    case AUDIENCE_FLAG.CLICKED_CTA:
      return summary.clickedCtaCount;
    case AUDIENCE_FLAG.BOOKMARKED:
      return summary.bookmarkedCount;
    case AUDIENCE_FLAG.PINNED:
      return summary.pinnedCount;
    case AUDIENCE_FLAG.PITCH_REQUESTED:
      return summary.pitchRequestedCount;
    case AUDIENCE_FLAG.PITCHED:
      return summary.pitchedCount;
    case AUDIENCE_FLAG.INQUIRY_BOUGHT:
      return summary.inquiryBoughtCount;
    case AUDIENCE_FLAG.INQUIRY_TALKING:
      return summary.inquiryTalkingCount;
    case AUDIENCE_FLAG.INQUIRY_NOT_YET:
      return summary.inquiryNotYetCount;
    case AUDIENCE_FLAG.POLLED:
      return summary.polledCount;
    case AUDIENCE_FLAG.SHARED:
      return summary.sharedCount;
    default:
      return null;
  }
}

/**
 * Guards against hybrid/broadened self-seeding: requires `firstSeenAt < cutoffAt`
 * when both are present. Leaves `firstSeenAt === undefined` (absent pre-migration
 * column) safe so unmigrated environments keep working.
 */
export function isSavedAudienceBeforeCutoff(
  firstSeenAt: string | null | undefined,
  cutoffAt: string | number | null | undefined
): boolean {
  if (firstSeenAt === undefined || cutoffAt === undefined || cutoffAt === null || cutoffAt === "") {
    return true;
  }
  const cutoffMs = typeof cutoffAt === "number" ? cutoffAt : Date.parse(String(cutoffAt));
  if (!Number.isFinite(cutoffMs)) return true;
  if (firstSeenAt === null || firstSeenAt === "") return false;
  const firstMs = Date.parse(String(firstSeenAt));
  if (!Number.isFinite(firstMs)) return false;
  return firstMs < cutoffMs;
}

export function matchesSavedAudienceRow(
  spec: SavedAudienceFilter,
  row: SavedAudienceMatchRow | null | undefined,
  nowMs: number = Date.now(),
  cutoffAt?: string | number | null
): boolean {
  if (!row) return false;
  if (!isSavedAudienceBeforeCutoff(row.firstSeenAt, cutoffAt)) return false;
  if ((row.flags & spec.includeMask) !== spec.includeMask) return false;
  if (spec.anyMask > 0 && (row.flags & spec.anyMask) === 0) return false;
  if (spec.excludeMask > 0 && (row.flags & spec.excludeMask) !== 0) return false;
  if (spec.ctaMask > 0 && (row.ctaMask & spec.ctaMask) === 0) return false;
  if (spec.categoryMask > 0 && (row.categoryMask & spec.categoryMask) === 0) return false;
  if (spec.minViews > 1 && row.viewCount < spec.minViews) return false;
  if (spec.recencyDays !== null && spec.recencyDays > 0) {
    const tsRaw = usesEngagedRecency(spec) ? (row.lastEngagedAt ?? row.lastSeenAt) : row.lastSeenAt;
    if (!tsRaw) return false;
    const seenMs = Date.parse(tsRaw);
    if (!Number.isFinite(seenMs)) return false;
    if (seenMs < nowMs - spec.recencyDays * 86_400_000) return false;
  }
  return true;
}

export interface SavedAudienceDeliveryDecision {
  /** Whether viewer is eligible to receive this ad under its saved-audience rules. */
  eligible: boolean;
  /** True when viewer matched the saved audience spec (or is already enrolled as a saved viewer). */
  isSavedViewer: boolean;
  /** True when viewer should bypass strict Stage-0 geo/psychographic filtering because they belong to the saved audience. */
  bypassTargeting: boolean;
  /** True when viewer should rank ahead of cold fresh ads. */
  prioritize: boolean;
  /** Effective per-viewer frequency cap override for this viewer (null = use standard plan cap). */
  effectiveCapOverride: number | null;
}

/**
 * Evaluates saved-audience eligibility, priority, and broadening policy for a single ad+viewer pair.
 *
 * Broadening policy alignment:
 * - Stage 0 (on-pace active campaign):
 *     * `all` (includeNew=false): ONLY saved-audience viewers (already enrolled or matching spec).
 *     * `all_plus_new` (includeNew=true): saved viewers get priority + `savedFrequencyCap`; new viewers stay eligible.
 *     * `custom` (targetCount=N): fresh saved viewers enroll only while `enrolledCount < N`.
 *       If `includeNew=true`, new viewers stay eligible alongside the saved cohort.
 *       If `includeNew=false`, non-saved viewers wait until Stage 1/2 broadening.
 * - Stage 1 (>=80% elapsed & <80% delivered) / Stage 2 (Rollover >=100% elapsed):
 *     * If saved-audience users are offline or deleted, new users automatically become eligible
 *       under the platform's existing broadening policy (country lock stays enforced by matchEvaluator).
 */
export function evaluateSavedAudienceDelivery(params: {
  rawSpec: unknown;
  viewerMatch: SavedAudienceMatchRow | null | undefined;
  alreadyEnrolledViews: number;
  savedEnrolledCount: number;
  broadeningStage: number;
  nowMs?: number;
  adCreatedAt?: string | number | null;
}): SavedAudienceDeliveryDecision {
  const spec = normalizeSavedAudienceSpec(params.rawSpec, { preserveStoredAdvertiserId: true });
  if (!spec) {
    return {
      eligible: true,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    };
  }

  const nowMs = params.nowMs ?? Date.now();
  const matchesFilter = matchesSavedAudienceRow(spec, params.viewerMatch, nowMs, params.adCreatedAt);
  const alreadyEnrolled = params.alreadyEnrolledViews > 0;
  const isCustomCapped = spec.mode === "custom" && spec.targetCount !== null && spec.targetCount > 0;
  const hasSavedSlotAvailable = !isCustomCapped || params.savedEnrolledCount < (spec.targetCount as number);
  const allowAutoBroaden = spec.autoBroaden !== false;
  const canBroadenNow = allowAutoBroaden && params.broadeningStage >= 1;

  if (matchesFilter) {
    if (alreadyEnrolled || hasSavedSlotAvailable) {
      return {
        eligible: true,
        isSavedViewer: true,
        bypassTargeting: true,
        prioritize: true,
        effectiveCapOverride: spec.savedFrequencyCap,
      };
    }
    // Custom saved-viewer cap is full; only allow if new users are allowed or broadening is active.
    if (spec.includeNew || canBroadenNow) {
      return {
        eligible: true,
        isSavedViewer: false,
        bypassTargeting: false,
        prioritize: false,
        effectiveCapOverride: null,
      };
    }
    return {
      eligible: false,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    };
  }

  // Enrolled saved-viewer grace ONLY when cold viewers could NOT have enrolled
  // (saved-only at Stage 0), no explicit exclusion flag was tripped (e.g. converted),
  // and the viewer row (when present with first_seen_at) predates campaign creation.
  // When `includeNew` is true or broadening is active, `alreadyEnrolledViews > 0`
  // may belong to a new/cold viewer — never promote them to saved-audience cap/priority.
  const excludeSatisfied =
    spec.excludeMask === 0 ||
    (Boolean(params.viewerMatch) && ((params.viewerMatch!.flags & spec.excludeMask) === 0));
  const firstSeenSatisfied =
    Boolean(params.viewerMatch) &&
    isSavedAudienceBeforeCutoff(params.viewerMatch!.firstSeenAt, params.adCreatedAt);
  if (
    alreadyEnrolled &&
    !spec.includeNew &&
    !canBroadenNow &&
    excludeSatisfied &&
    firstSeenSatisfied &&
    params.alreadyEnrolledViews < spec.savedFrequencyCap
  ) {
    return {
      eligible: true,
      isSavedViewer: true,
      bypassTargeting: true,
      prioritize: true,
      effectiveCapOverride: spec.savedFrequencyCap,
    };
  }

  // Non-saved viewer:
  if (spec.includeNew || canBroadenNow) {
    return {
      eligible: true,
      isSavedViewer: false,
      bypassTargeting: false,
      prioritize: false,
      effectiveCapOverride: null,
    };
  }

  return {
    eligible: false,
    isSavedViewer: false,
    bypassTargeting: false,
    prioritize: false,
    effectiveCapOverride: null,
  };
}

export function formatSavedAudienceLabel(spec: SavedAudienceSpec | null | undefined): string {
  if (!spec) return "Off";
  const freq = `${spec.savedFrequencyCap.toLocaleString()}x`;
  if (spec.mode === "all") return `All saved · ${freq}`;
  if (spec.mode === "all_plus_new") return `All saved + new · ${freq}`;
  const count = spec.targetCount ? spec.targetCount.toLocaleString() : "0";
  return `${count} saved${spec.includeNew ? " + new" : ""} · ${freq}`;
}
