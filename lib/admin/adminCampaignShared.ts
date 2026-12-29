import supabaseAdmin from "../utils/dbAdmin";
import redisConnection, { isRedisReady, scanDeletePattern } from "../redis";
import {
  FEED_POOL_VERSION_KEY,
  getAllCategoryBidZsetKeys,
} from "../feed/categoryPoolKeys";
import { REDIS_BUDGET_PREFIX } from "../impressions/constants";
import {
  evictAdFromL1FeedCaches,
  invalidateAllHighlights,
  invalidateCachedUserCampaigns,
} from "../utils/cache";
import { z } from "zod";

export const ADMIN_CAMPAIGNS_CACHE_PREFIX = "admin:campaigns:";
export const ADMIN_CAMPAIGNS_VERSION_KEY = "admin:campaigns:version";
export const CACHE_TTL_SECONDS = 30;

export async function getAdminCampaignsCacheVersion(): Promise<string> {
  if (!isRedisReady() || typeof (redisConnection as any)?.get !== "function") return "0";
  try {
    const v = await redisConnection.get(ADMIN_CAMPAIGNS_VERSION_KEY);
    return v && /^\d+$/.test(String(v)) ? String(v) : "0";
  } catch {
    return "0";
  }
}

export const MIN_ADMIN_POLL_OPTIONS = 2;
export const MAX_ADMIN_POLL_OPTIONS = 5;

export const ADMIN_ALL_CLICK_COLUMNS = [
  "clicks_phone",
  "clicks_whatsapp",
  "clicks_website",
  "clicks_share",
  "clicks_email",
  "clicks_product_cta",
  "clicks_ios",
  "clicks_android",
  "clicks_watch_now",
  "clicks_read_more",
  "clicks_poll",
] as const;

export const adminCampaignActionSchema = z.object({
  action: z.enum([
    "approve_ad",
    "reject_ad",
    "pause_ad",
    "resume_ad",
    "deactivate_ad",
    "delete_ad",
    "save_ad_edit",
    "approve_highlight",
    "reject_highlight",
    "pause_highlight",
    "resume_highlight",
    "delete_highlight",
    "save_highlight_edit",
    "direct_post_ad",
    "direct_post_highlight",
    "update_delivery_control",
    "bulk_update_delivery_control",
    "run_rollover_sweep",
  ]),
  id: z.string().optional(),
  payload: z.record(z.string(), z.any()).optional(),
});

// Strict field allowlists matching real public.adds / public.addsactive schema columns
// Security: ad_type is excluded so active edits cannot upgrade a cheap category (e.g. individual) to a higher-tier category without paying the rate delta.
export const ALLOWED_AD_EDIT_FIELDS = [
  "ad_content",
  "ad_media_type",
  "ad_media",
  "ad_media_url",
  "ad_action_buttons",
  "action_phone",
  "action_whatsapp",
  "action_website",
  "action_email",
  "action_ios",
  "action_android",
  "action_watch_now",
  "product_cta_type",
  "product_cta_link",
  "product_name",
  "product_price",
  "poll_question",
  "poll_options",
  "allow_bookmark",
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "daily_impression_cap",
  "user_frequency_cap",
  "industry",
  "interest",
  "country",
  "state",
  "province",
  "gender",
  "age_range",
  "targeting_all",
  "employment_status",
  "lifestyle",
  "behavior",
  "personality",
  "custom_sponsor_name",
  "custom_sponsor_handle",
  "custom_sponsor_logo",
  "scheduled_start_at",
  "scheduled_end_at",
  "target_behavior_segments",
  "target_user_emails",
  "retarget_spec",
  "admin_statement",
  "is_paused",
] as const;

export const ALLOWED_HIGHLIGHT_EDIT_FIELDS = [
  "title",
  "content",
  "interest",
  "image_url",
  "country",
  "state",
  "province",
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "scheduled_start_at",
  "target_behavior_segments",
  "target_user_emails",
  "admin_statement",
  "is_paused",
] as const;

export const ALLOWED_DIRECT_AD_FIELDS = [
  "id",
  "user_email",
  "ad_content",
  "ad_type",
  "ad_media_type",
  "ad_media",
  "ad_media_url",
  "impressions",
  "campaign_days",
  "daily_impression_cap",
  "daily_impression_count",
  "user_frequency_cap",
  "ad_action_buttons",
  "action_phone",
  "action_whatsapp",
  "action_website",
  "action_email",
  "action_ios",
  "action_android",
  "action_watch_now",
  "product_name",
  "product_price",
  "product_cta_type",
  "product_cta_link",
  "poll_question",
  "poll_options",
  "poll_vote_counts",
  "poll_total_votes",
  "clicks_poll",
  "allow_bookmark",
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "industry",
  "interest",
  "country",
  "state",
  "province",
  "gender",
  "age_range",
  "targeting_all",
  "employment_status",
  "lifestyle",
  "behavior",
  "personality",
  "custom_sponsor_name",
  "custom_sponsor_handle",
  "custom_sponsor_logo",
  "scheduled_start_at",
  "scheduled_end_at",
  "target_behavior_segments",
  "target_user_emails",
  "retarget_spec",
] as const;

export const ALLOWED_DIRECT_HIGHLIGHT_FIELDS = [
  "id",
  "title",
  "content",
  "image_url",
  "interest",
  "country",
  "state",
  "province",
  "post_style",
  "custom_brand_name",
  "custom_logo_url",
  "user_email",
  "campaign_days",
  "scheduled_start_at",
  "scheduled_end_at",
  "expires_at",
  "target_behavior_segments",
  "target_user_emails",
] as const;

const DANGEROUS_SCHEME_RE = /^\s*(javascript|data|file|vbscript):/i;
const SCRIPT_INJECTION_RE =
  /<\s*(?:script|iframe|svg|img)\b|javascript:|vbscript:|<[^>]*\bon[a-z]+\s*=|\bon(?:error|load|click|dblclick|auxclick|contextmenu|mouse\w+|pointer\w+|touch\w+|key\w+|focus\w*|blur|input|change|submit|reset|select\w*|toggle|unload|beforeunload|copy|cut|paste|drag\w*|drop|scroll|wheel|animation\w+|transition\w+)\s*=|\bon[a-z]+\s*=\s*(?:["'`]|alert\b|confirm\b|prompt\b|eval\b|fetch\b|document\.|window\.|location\.|javascript:|vbscript:)/i;
const URL_SCRIPT_INJECTION_RE =
  /<\s*(?:script|iframe|svg|img)\b|javascript:|vbscript:|["'<>]|[\x00-\x1f\x7f]/i;

export function hasAdminScriptInjection(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return SCRIPT_INJECTION_RE.test(value);
}

export function validateAdminModerationStatement(
  raw: unknown,
  label = "Statement"
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== "string") {
    return { ok: false, error: `${label} must be a string.` };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 1000) {
    return { ok: false, error: `${label} cannot exceed 1,000 characters.` };
  }
  if (hasAdminScriptInjection(trimmed)) {
    return { ok: false, error: `${label} contains disallowed script or HTML tags.` };
  }
  return { ok: true, value: trimmed };
}

export function sanitizeAdminExternalUrl(
  raw: unknown,
  fieldLabel = "URL"
): { ok: true; url: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, url: null };
  const trimmed = String(raw).trim();
  if (!trimmed) return { ok: true, url: null };
  if (
    /^\/[\\/\s]/.test(trimmed) ||
    DANGEROUS_SCHEME_RE.test(trimmed) ||
    URL_SCRIPT_INJECTION_RE.test(trimmed)
  ) {
    return { ok: false, error: `${fieldLabel} contains a disallowed scheme, relative host, or script.` };
  }
  if (trimmed.startsWith("/")) {
    return { ok: true, url: trimmed.slice(0, 1024) };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, error: `${fieldLabel} must start with https:// or http://.` };
  }
  return { ok: true, url: trimmed.slice(0, 1024) };
}

export function normalizeAdminPostStyle(
  rawStyle: unknown,
  fallback: "plain" | "branded" | "standard" = "branded"
): "plain" | "branded" | "standard" {
  const clean = String(rawStyle || "").trim().toLowerCase();
  if (clean === "plain") return "plain";
  if (clean === "branded") return "branded";
  if (clean === "standard") return "standard";
  return fallback;
}

export function sanitizeAdminBrandName(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().replace(/^@+/, "").trim();
  if (!cleaned) return null;
  if (SCRIPT_INJECTION_RE.test(cleaned)) return null;
  return cleaned.slice(0, 60);
}

export function parsePollStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((v) => String(v ?? "").trim()).filter(Boolean);
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((v) => String(v ?? "").trim()).filter(Boolean);
      }
    } catch {
      return [];
    }
  }
  return [];
}

export function parsePollCountArray(raw: unknown, expectedLength: number): number[] {
  let rawArr: unknown[] = [];
  if (Array.isArray(raw)) {
    rawArr = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) rawArr = parsed;
    } catch {
      rawArr = [];
    }
  }
  const result: number[] = [];
  for (let i = 0; i < expectedLength; i++) {
    const n = Number(rawArr[i] ?? 0);
    result.push(Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);
  }
  return result;
}

export function validateAndNormalizeAdminPoll(input: {
  enablePoll?: boolean;
  adActionButtons?: unknown;
  pollQuestion?: unknown;
  pollOptions?: unknown;
}):
  | {
      ok: true;
      hasPoll: false;
      poll_question: null;
      poll_options: string[];
      poll_vote_counts: number[];
      poll_total_votes: 0;
    }
  | {
      ok: true;
      hasPoll: true;
      poll_question: string;
      poll_options: string[];
      poll_vote_counts: number[];
      poll_total_votes: 0;
    }
  | { ok: false; error: string } {
  const buttons = Array.isArray(input.adActionButtons)
    ? input.adActionButtons.map((b) => String(b || "").trim().toLowerCase())
    : [];
  const rawQuestion = String(input.pollQuestion ?? "").trim();
  const rawOptionsArray = Array.isArray(input.pollOptions)
    ? input.pollOptions
    : typeof input.pollOptions === "string" && input.pollOptions.trim()
      ? (() => {
          try {
            const p = JSON.parse(input.pollOptions);
            return Array.isArray(p) ? p : [];
          } catch {
            return [];
          }
        })()
      : [];

  const trimmedOptions = rawOptionsArray
    .map((opt) => String(opt ?? "").trim())
    .filter((opt) => opt.length > 0);

  const pollRequested =
    Boolean(input.enablePoll) ||
    buttons.includes("poll") ||
    rawQuestion.length > 0 ||
    trimmedOptions.length > 0;

  if (!pollRequested) {
    return {
      ok: true,
      hasPoll: false,
      poll_question: null,
      poll_options: [],
      poll_vote_counts: [],
      poll_total_votes: 0,
    };
  }

  if (rawQuestion.length < 3 || rawQuestion.length > 180) {
    return {
      ok: false,
      error: "Poll question must be between 3 and 180 characters.",
    };
  }
  if (SCRIPT_INJECTION_RE.test(rawQuestion)) {
    return {
      ok: false,
      error: "Poll question contains disallowed script content.",
    };
  }

  if (trimmedOptions.length < MIN_ADMIN_POLL_OPTIONS) {
    return {
      ok: false,
      error: `Poll requires at least ${MIN_ADMIN_POLL_OPTIONS} non-empty options.`,
    };
  }
  if (trimmedOptions.length > MAX_ADMIN_POLL_OPTIONS) {
    return {
      ok: false,
      error: `Poll supports at most ${MAX_ADMIN_POLL_OPTIONS} options.`,
    };
  }

  for (const opt of trimmedOptions) {
    if (opt.length > 80) {
      return {
        ok: false,
        error: "Each poll option must be 80 characters or fewer.",
      };
    }
    if (SCRIPT_INJECTION_RE.test(opt)) {
      return {
        ok: false,
        error: "Poll options contain disallowed script content.",
      };
    }
  }

  return {
    ok: true,
    hasPoll: true,
    poll_question: rawQuestion,
    poll_options: trimmedOptions,
    poll_vote_counts: trimmedOptions.map(() => 0),
    poll_total_votes: 0,
  };
}

/**
 * Normalizes an ad row returned by `/api/admin/campaigns` or `/api/admin/ad-details`
 * so `clicks_poll` is always included in `total_clicks` & `ctr`, and poll/post_style
 * fields are cleanly typed regardless of whether DB JSONB or string arrays were returned.
 */
export function normalizeAdminAdRecord<T extends Record<string, any>>(ad: T): T {
  if (!ad || typeof ad !== "object") return ad;

  const pollOptions = parsePollStringArray(ad.poll_options);
  const pollVoteCounts =
    pollOptions.length > 0 ? parsePollCountArray(ad.poll_vote_counts, pollOptions.length) : [];
  const summedVotes = pollVoteCounts.reduce((acc, n) => acc + n, 0);
  const pollTotalVotes = Math.max(
    0,
    Math.floor(Number(ad.poll_total_votes || 0) || 0),
    summedVotes
  );

  const clicksPoll = Math.max(0, Math.floor(Number(ad.clicks_poll || 0) || 0));
  const summedAllClicks = ADMIN_ALL_CLICK_COLUMNS.reduce(
    (sum, col) => sum + Math.max(0, Math.floor(Number(ad[col] || 0) || 0)),
    0
  );
  const explicitTotalClicks = Number(ad.total_clicks ?? ad.clicks ?? 0);
  const totalClicks = Math.max(
    summedAllClicks,
    Number.isFinite(explicitTotalClicks) && explicitTotalClicks > 0
      ? Math.floor(explicitTotalClicks)
      : 0
  );

  const seenCount = Math.max(
    0,
    Math.floor(Number(ad.seen ?? ad.impression_count ?? 0) || 0)
  );
  const ctr = seenCount > 0 ? Number(((totalClicks / seenCount) * 100).toFixed(2)) : 0;

  const postStyle: "plain" | "branded" | "standard" =
    ad.post_style === "plain"
      ? "plain"
      : ad.post_style === "branded"
        ? "branded"
        : ad.is_admin_post && (ad.custom_brand_name || ad.custom_logo_url || ad.custom_sponsor_name)
          ? "branded"
          : "standard";

  return {
    ...ad,
    post_style: postStyle,
    custom_brand_name: ad.custom_brand_name ?? ad.custom_sponsor_name ?? null,
    custom_logo_url: ad.custom_logo_url ?? ad.custom_sponsor_logo ?? null,
    poll_question: ad.poll_question ? String(ad.poll_question) : null,
    poll_options: pollOptions,
    poll_vote_counts: pollVoteCounts,
    poll_total_votes: pollTotalVotes,
    clicks_poll: clicksPoll,
    total_clicks: totalClicks,
    ctr,
  };
}

export function pickAllowedFields<T extends readonly string[]>(
  source: Record<string, any> | undefined | null,
  allowedKeys: T
): Record<string, any> {
  const result: Record<string, any> = {};
  if (!source || typeof source !== "object") return result;
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(source, key) && source[key] !== undefined) {
      result[key] = source[key];
    }
  }
  return result;
}

export function sanitizePostgrestSearch(raw: string): string {
  return raw.replace(/[,()*%\\]/g, " ").replace(/\s+/g, " ").trim();
}

export async function logAdminAudit(
  adminEmail: string,
  action: string,
  targetId?: string,
  reason?: string,
  details?: any
): Promise<void> {
  try {
    await supabaseAdmin.from("admin_audit_logs").insert([
      {
        admin_email: adminEmail.toLowerCase(),
        action,
        target_id: targetId || null,
        target_type: "campaign",
        reason: reason || null,
        new_state: details ? JSON.parse(JSON.stringify(details)) : null,
      },
    ]);
  } catch (e) {
    console.warn("⚠️ Failed to write admin campaign audit log:", e);
  }
}

export async function invalidateAdminCampaignCache(
  adminEmail?: string,
  action?: string,
  targetId?: string,
  reason?: string,
  details?: any,
  targetUserEmail?: string
): Promise<void> {
  const tasks: Promise<any>[] = [];

  if (adminEmail && action) {
    tasks.push(
      logAdminAudit(adminEmail, action, targetId, reason, details).catch((e) =>
        console.warn("Audit log error:", e)
      )
    );
  }
  if (targetUserEmail) {
    tasks.push(invalidateCachedUserCampaigns(targetUserEmail).catch(() => {}));
  }

  // Synchronously evict in-process L1 feed & highlights caches so newly posted/edited items reflect immediately
  if (action?.includes("ad")) {
    const requiresFullPoolRefresh =
      action === "direct_post_ad" ||
      action === "approve_ad" ||
      action === "resume_ad" ||
      action === "save_ad_edit";
    if (requiresFullPoolRefresh) {
      if (targetId) evictAdFromL1FeedCaches(targetId);
      evictAdFromL1FeedCaches();
    } else {
      evictAdFromL1FeedCaches(targetId);
    }
  }
  if (action?.includes("highlight")) {
    tasks.push(invalidateAllHighlights().catch(() => {}));
  }

  if (isRedisReady()) {
    tasks.push(
      (async () => {
        try {
          const pipeline = redisConnection.pipeline();
          pipeline.del("admin:overview:stats");
          pipeline.del("admin:overview:stats:v2");
          pipeline.del("admin:overview:pending_overlay:v1");
          pipeline.del("attention:market_rates");
          // O(1) epoch bump invalidates all paginated/filtered admin campaign caches without SCAN
          let usedVersionBump = false;
          if (typeof (pipeline as any).incr === "function") {
            (pipeline as any).incr(ADMIN_CAMPAIGNS_VERSION_KEY);
            usedVersionBump = true;
          } else {
            pipeline.del(`${ADMIN_CAMPAIGNS_CACHE_PREFIX}active-ads:0:10:`);
            pipeline.del(`${ADMIN_CAMPAIGNS_CACHE_PREFIX}ad-approvals:0:10:`);
            pipeline.del(`${ADMIN_CAMPAIGNS_CACHE_PREFIX}active-highlights:0:10:`);
            pipeline.del(`${ADMIN_CAMPAIGNS_CACHE_PREFIX}highlight-approvals:0:10:`);
          }
          if (targetId) {
            pipeline.del(`ad:detail:${targetId}`);
            if (action?.includes("highlight")) {
              pipeline.del(`hl:meta:${targetId}`);
            }
          }
          let usedFeedVersionBump = false;
          const affectsAdFeedPool =
            Boolean(action?.includes("ad")) ||
            Boolean(action?.includes("delivery_control")) ||
            action === "run_rollover_sweep";
          if (affectsAdFeedPool) {
            pipeline.del("campaigns:shared_pool:v1");
            if (typeof (pipeline as any).incr === "function") {
              (pipeline as any).incr(FEED_POOL_VERSION_KEY);
              usedFeedVersionBump = true;
            }
            if (targetId && action !== "bulk_update_delivery_control") {
              pipeline.del(`${REDIS_BUDGET_PREFIX}${targetId}`);
              pipeline.del(`ad:unavailable:${targetId}`);
              pipeline.del(`ad:public:status:${targetId}`);
              for (const bidKey of getAllCategoryBidZsetKeys()) {
                pipeline.zrem(bidKey, targetId);
              }
            }
          }
          await pipeline.exec().catch(() => {});

          const scanTasks: Promise<unknown>[] = [];
          if (!usedVersionBump) {
            scanTasks.push(scanDeletePattern(`${ADMIN_CAMPAIGNS_CACHE_PREFIX}*`));
          }
          if (affectsAdFeedPool && !usedFeedVersionBump) {
            scanTasks.push(scanDeletePattern("feed:ads:*"));
            scanTasks.push(scanDeletePattern("feed:ad_ids:*"));
            scanTasks.push(scanDeletePattern("pool:cat:zset:*"));
          }
          if (scanTasks.length > 0) {
            await Promise.all(scanTasks);
          }
        } catch (err) {
          console.warn("⚠️ Failed to invalidate admin campaign cache:", err);
        }
      })()
    );
  }

  await Promise.race([
    Promise.all(tasks),
    new Promise((resolve) => setTimeout(resolve, 450)),
  ]);
}
