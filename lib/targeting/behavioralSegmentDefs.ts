export type AdminBehavioralSegmentId =
  | "monetized"
  | "unmonetized"
  | "clickers"
  | "top_clickers"
  | "buy_clickers"
  | "top_earners"
  | "high_attention"
  | "most_active"
  | "advertisers_all"
  | "advertisers_running"
  | "advertisers_top";

export type AdminNotificationTarget =
  | "all"
  | AdminBehavioralSegmentId
  | "custom_emails"
  | "user";

export interface BehavioralSegmentDefinition {
  id: AdminBehavioralSegmentId;
  label: string;
  description: string;
  group: "audience" | "engagement" | "advertisers";
}

export const ADMIN_BEHAVIORAL_SEGMENTS: BehavioralSegmentDefinition[] = [
  {
    id: "monetized",
    label: "Monetized Users",
    description: "Verified monetized accounts eligible to earn",
    group: "audience",
  },
  {
    id: "unmonetized",
    label: "Unmonetized Users",
    description: "Registered users not yet monetized",
    group: "audience",
  },
  {
    id: "clickers",
    label: "Clicked Ads (1+)",
    description: "Users who clicked at least 1 ad CTA",
    group: "engagement",
  },
  {
    id: "top_clickers",
    label: "Most Clicks (5+)",
    description: "High-intent users with 5+ total CTA clicks",
    group: "engagement",
  },
  {
    id: "buy_clickers",
    label: "Clicked Buy / Product CTA",
    description: "Users who clicked Purchase, Product CTA, WhatsApp, or Website",
    group: "engagement",
  },
  {
    id: "top_earners",
    label: "Most Earnings (₦500+)",
    description: "Top-earning users with ₦500+ total earnings",
    group: "engagement",
  },
  {
    id: "high_attention",
    label: "Most Attention Time (5m+)",
    description: "Users with 300+ seconds (5+ min) cumulative dwell time",
    group: "engagement",
  },
  {
    id: "most_active",
    label: "Most Active Users",
    description: "20+ ad views or engaged within the last 7 days",
    group: "engagement",
  },
  {
    id: "advertisers_all",
    label: "All Advertisers",
    description: "Accounts that have run at least one paid campaign",
    group: "advertisers",
  },
  {
    id: "advertisers_running",
    label: "Running Advertisers",
    description: "Advertiser accounts with currently active campaigns",
    group: "advertisers",
  },
  {
    id: "advertisers_top",
    label: "Top Spender Advertisers (₦10k+)",
    description: "Advertisers with ₦10,000+ cumulative paid spend",
    group: "advertisers",
  },
];

export const ADMIN_BEHAVIORAL_SEGMENT_IDS = [
  "monetized",
  "unmonetized",
  "clickers",
  "top_clickers",
  "buy_clickers",
  "top_earners",
  "high_attention",
  "most_active",
  "advertisers_all",
  "advertisers_running",
  "advertisers_top",
] as const;

export const ADMIN_NOTIFICATION_TARGETS = [
  "all",
  ...ADMIN_BEHAVIORAL_SEGMENT_IDS,
  "custom_emails",
  "user",
] as const;

const VALID_SEGMENT_SET = new Set<string>(ADMIN_BEHAVIORAL_SEGMENT_IDS);

export interface UserBehavioralSnapshot {
  email: string;
  isMonetized: boolean;
  totalEarned: number;
  totalFocusSeconds: number;
  totalViews: number;
  totalClicks: number;
  buyClicks: number;
  lastActiveAtMs: number;
  isAdvertiser: boolean;
  isRunningAdvertiser: boolean;
  advertiserTotalSpend: number;
}

export function sanitizeBehavioralSegments(input: unknown): AdminBehavioralSegmentId[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<AdminBehavioralSegmentId>();
  for (const raw of input) {
    const clean = String(raw || "").trim().toLowerCase();
    if (VALID_SEGMENT_SET.has(clean)) {
      seen.add(clean as AdminBehavioralSegmentId);
    }
  }
  return Array.from(seen);
}

export function parseTargetEmailsInput(input: unknown): string[] {
  let rawTokens: string[] = [];
  if (Array.isArray(input)) {
    rawTokens = input.map((v) => String(v || ""));
  } else if (typeof input === "string") {
    rawTokens = input.split(/[\s,;]+/);
  } else {
    return [];
  }

  const out = new Set<string>();
  for (const tok of rawTokens) {
    const clean = tok.trim().toLowerCase();
    if (!clean || !clean.includes("@") || clean.length > 254) continue;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) continue;
    out.add(clean);
    if (out.size >= 500) break;
  }
  return Array.from(out);
}

function matchesSingleSegment(
  seg: string,
  isMonetized: boolean,
  snap: UserBehavioralSnapshot | null | undefined,
  nowMs: number
): boolean {
  const s = seg.trim().toLowerCase();
  const effMonetized = Boolean(isMonetized || snap?.isMonetized);
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

  switch (s) {
    case "all":
      return true;
    case "monetized":
      return effMonetized;
    case "unmonetized":
      return !effMonetized;
    case "clickers":
      return (snap?.totalClicks ?? 0) >= 1;
    case "top_clickers":
      return (snap?.totalClicks ?? 0) >= 5;
    case "buy_clickers":
      return (snap?.buyClicks ?? 0) >= 1;
    case "top_earners":
      return (snap?.totalEarned ?? 0) >= 500;
    case "high_attention":
      return (snap?.totalFocusSeconds ?? 0) >= 300;
    case "most_active":
      return (
        (snap?.totalViews ?? 0) >= 20 ||
        ((snap?.lastActiveAtMs ?? 0) > 0 && nowMs - (snap?.lastActiveAtMs ?? 0) <= sevenDaysMs)
      );
    case "advertisers_all":
      return Boolean(snap?.isAdvertiser);
    case "advertisers_running":
      return Boolean(snap?.isRunningAdvertiser);
    case "advertisers_top":
      return Boolean(snap?.isAdvertiser && (snap?.advertiserTotalSpend ?? 0) >= 10000);
    default:
      // Fail closed on unknown segment identifiers so future restricted cohorts never leak
      return false;
  }
}

/**
 * Evaluates whether a viewer/recipient matches behavioral segment(s) and/or an explicit email list.
 * Uses OR semantics across selected segments/emails (so selecting "Clicked Buy Button" OR
 * explicit emails targets the union of those high-value cohorts).
 */
export function matchesBehavioralTargeting(params: {
  segments?: string[] | null;
  targetEmails?: string[] | null;
  viewerEmail: string;
  isMonetized: boolean;
  snapshot?: UserBehavioralSnapshot | null;
  nowMs?: number;
}): boolean {
  const cleanViewer = String(params.viewerEmail || "").trim().toLowerCase();
  const segments = Array.isArray(params.segments)
    ? params.segments.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean)
    : [];
  const emails = Array.isArray(params.targetEmails)
    ? params.targetEmails.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean)
    : [];

  if (segments.length === 0 && emails.length === 0) {
    return true;
  }

  if (cleanViewer && emails.includes(cleanViewer)) {
    return true;
  }

  const nowMs = params.nowMs ?? Date.now();
  return segments.some((seg) =>
    matchesSingleSegment(seg, params.isMonetized, params.snapshot, nowMs)
  );
}
