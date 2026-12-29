import { isAdminEmail } from "./cors.ts";
import {
  getCategoryBidZsetKeyEdge,
  normalizeAdPoolCategoryEdge,
  resolveBidZsetCategoryEdge,
  syncBiddedAdActivationEdge,
} from "./categoryPool.ts";
import {
  computeHighlightTierDailyNgnEdge,
  convertUsdToNgnEdge,
  getCanonicalHighlightFloorRateNgnEdge,
  getLocalizedAdFloorRateEdge,
  getUserCurrencyEdge,
  resolveUserPricingCountryEdge,
} from "./adPricing.ts";
import { resolveUserIdByEmailEdge } from "./userIdResolver.ts";
import { invalidateActiveRetargetAdvertisersEdge } from "./savedAudience.ts";
import { computeExtendedScheduleEdge } from "./deliveryControl.ts";

// deno-lint-ignore no-explicit-any
async function syncBiddedAdEdge(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  params: {
    adId: string;
    userEmail: string;
    adType?: string | null;
    industry?: unknown;
    costPerImpression?: unknown;
    bidPrice?: unknown;
    isBidded?: unknown;
    isAdminPost?: unknown;
  },
): Promise<{ synced: boolean; industry: string; bidPrice: number }> {
  return syncBiddedAdActivationEdge(supabaseAdmin, {
    adId: params.adId,
    userEmail: params.userEmail,
    adType: params.adType,
    industry: params.industry,
    costPerImpression: params.costPerImpression as number | string | null | undefined,
    bidPrice: params.bidPrice as number | string | null | undefined,
    isBidded: Boolean(params.isBidded),
    isAdminPost: Boolean(params.isAdminPost),
  });
}

const AD_ACTIVE_EDIT_OPTIONAL_COLUMNS = new Set<string>([
  "title",
  "hls_url",
  "product_name",
  "product_price",
  "action_ios",
  "action_android",
  "action_watch_now",
  "display_mutual_button",
  "mutual_targets",
  "is_ai_content",
  "campaign_days",
  "scheduled_start_at",
  "scheduled_end_at",
]);

function isAddsActiveRelation(rawRelation?: string | null): boolean {
  if (!rawRelation) return true;
  const parts = rawRelation
    .trim()
    .split(".")
    .map((p) => p.replace(/^"+|"+$/g, "").trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return true;
  if (parts.length > 2) return false;
  if (parts.length === 2 && parts[0] !== "public") return false;
  return parts[parts.length - 1] === "addsactive";
}

function extractMissingOptionalAdColumn(
  error: { code?: unknown; message?: unknown } | null | undefined,
  payload: Record<string, unknown>,
  allowedColumns: Set<string> = AD_ACTIVE_EDIT_OPTIONAL_COLUMNS,
): string | null {
  if (!error || typeof error !== "object") return null;
  const code = String(error.code || "").toUpperCase();
  const msg = String(error.message || "");
  const isMissingCode = code === "42703" || code === "PGRST204";
  const isMissingMsg =
    /column\s+.+\s+does not exist|could not find the\s+['"][^'"]+['"]\s+column/i.test(msg);
  if (!isMissingCode && !(!code && isMissingMsg)) {
    return null;
  }

  const pgrstMatch = msg.match(
    /could not find the\s+['"]([^'"]+)['"]\s+column(?:\s+of\s+['"]([^'"]+)['"])?/i,
  );
  if (pgrstMatch) {
    if (pgrstMatch[2] && !isAddsActiveRelation(pgrstMatch[2])) return null;
    const col = pgrstMatch[1]?.trim().toLowerCase();
    if (col && allowedColumns.has(col) && Object.prototype.hasOwnProperty.call(payload, col)) {
      return col;
    }
    return null;
  }

  const pgMatch = msg.match(
    /column\s+((?:"[^"]+"|[a-zA-Z0-9_]+)(?:\s*\.\s*(?:"[^"]+"|[a-zA-Z0-9_]+))*)(?:\s+of\s+relation\s+((?:"[^"]+"|[a-zA-Z0-9_]+)(?:\s*\.\s*(?:"[^"]+"|[a-zA-Z0-9_]+))*))?\s+does not exist/i,
  );
  if (pgMatch) {
    const identTokens = pgMatch[1]
      .split(".")
      .map((p) => p.replace(/^"+|"+$/g, "").trim().toLowerCase())
      .filter(Boolean);
    if (identTokens.length === 0) return null;
    if (pgMatch[2] && !isAddsActiveRelation(pgMatch[2])) return null;
    if (identTokens.length >= 2) {
      const relPrefix = identTokens.slice(0, -1).join(".");
      if (!isAddsActiveRelation(relPrefix)) return null;
    }
    const col = identTokens[identTokens.length - 1];
    if (col && allowedColumns.has(col) && Object.prototype.hasOwnProperty.call(payload, col)) {
      return col;
    }
  }
  return null;
}

function stripDraftOnlyColumns(payload: Record<string, unknown>) {
  delete payload.status;
  delete payload.approved_at;
  delete payload.payment_status;
  delete payload.editing_id;
}

function isMissingRpcFunctionErrorEdge(err: unknown, rpcName: string): boolean {
  if (!err || typeof err !== "object") return false;
  const anyErr = err as { code?: unknown; message?: unknown };
  const code = String(anyErr.code || "").trim();
  if (code === "42883" || code === "PGRST202") return true;
  if (code) return false;
  const msg = String(anyErr.message || "").toLowerCase();
  return (
    msg.includes("could not find the function") ||
    (msg.includes(rpcName.toLowerCase()) && msg.includes("does not exist"))
  );
}

function getUpstashRestConfigEdge(): { url: string; token: string } | null {
  if (typeof Deno === "undefined") return null;
  const url = (Deno.env.get("UPSTASH_REDIS_REST_URL") || "").trim();
  const token = (Deno.env.get("UPSTASH_REDIS_REST_TOKEN") || "").trim();
  if (!url || !token) return null;
  return { url: url.replace(/\/+$/, ""), token };
}

async function runUpstashPipelineEdge(
  cfg: { url: string; token: string },
  commands: Array<Array<string | number>>,
  timeoutMs = 1500,
): Promise<Array<{ result?: unknown; error?: string }> | null> {
  if (commands.length === 0) return [];
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${cfg.url}/pipeline`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
      },
      signal: controller.signal,
      body: JSON.stringify(commands),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

async function scanAndDeleteEdgePattern(
  cfg: { url: string; token: string },
  pattern: string,
  excludeKeys?: Set<string>,
): Promise<void> {
  const keysToDelete: string[] = [];
  let cursor = "0";
  const maxIterations = 20;
  const maxKeys = 500;

  for (let i = 0; i < maxIterations; i++) {
    const scanRes = await runUpstashPipelineEdge(cfg, [
      ["SCAN", cursor, "MATCH", pattern, "COUNT", 100],
    ]);
    const tuple = scanRes?.[0]?.result;
    if (!Array.isArray(tuple) || tuple.length < 2) break;
    cursor = String(tuple[0] ?? "0");
    const batch = Array.isArray(tuple[1]) ? tuple[1] : [];
    for (const rawKey of batch) {
      const k = String(rawKey || "");
      if (!k || excludeKeys?.has(k)) continue;
      keysToDelete.push(k);
      if (keysToDelete.length >= maxKeys) break;
    }
    if (cursor === "0" || keysToDelete.length >= maxKeys) break;
  }

  if (keysToDelete.length === 0) return;

  const uniqueKeys = Array.from(new Set(keysToDelete));
  const chunkSize = 200;
  for (let i = 0; i < uniqueKeys.length; i += chunkSize) {
    const delCommands: Array<Array<string | number>> = uniqueKeys
      .slice(i, i + chunkSize)
      .map((k) => ["DEL", k]);
    await runUpstashPipelineEdge(cfg, delCommands);
  }
}

async function invalidateActivatedAdCacheEdge(
  adId: string,
  adType?: unknown,
  isAdminPost?: boolean,
  ownerEmail?: string,
): Promise<void> {
  invalidateActiveRetargetAdvertisersEdge();
  const cfg = getUpstashRestConfigEdge();
  if (!cfg) return;
  try {
    const directKeys = ["campaigns:shared_pool:v1"];
    if (adId) {
      directKeys.push(`ad:detail:${adId}`, `ad:public:status:${adId}`);
    }
    const cleanOwner = String(ownerEmail || "").toLowerCase().trim();
    if (cleanOwner) {
      directKeys.push(
        `user:campaigns:${cleanOwner}`,
        `edge:campaigns:v1:${cleanOwner}`,
        `user:campaign_analytics:${cleanOwner}`,
      );
    }
    const hasCategory =
      Boolean(isAdminPost) ||
      (adType !== undefined && adType !== null && String(adType).trim() !== "");
    const poolPattern = hasCategory
      ? `pool:cat:zset:*:${normalizeAdPoolCategoryEdge(adType, isAdminPost)}`
      : "pool:cat:zset:*";
    const commands: Array<Array<string | number>> = [
      ...Array.from(new Set(directKeys)).map((k): Array<string | number> => ["DEL", k]),
      ["INCR", "admin:campaigns:version"],
    ];
    if (adId) {
      commands.push(["DEL", `ad:budget_rem:${adId}`], ["DEL", `ad:unavailable:${adId}`]);
    }
    await Promise.allSettled([
      runUpstashPipelineEdge(cfg, commands),
      scanAndDeleteEdgePattern(cfg, poolPattern),
      hasCategory
        ? scanAndDeleteEdgePattern(cfg, "pool:cat:zset:*:targeting_all")
        : Promise.resolve(),
    ]);
  } catch {
    // Best-effort cache invalidation must never block paid resource activation
  }
}

async function invalidateActivatedHighlightCacheEdge(
  ownerEmail?: string,
  highlightId?: string,
): Promise<void> {
  const evictors = (
    globalThis as unknown as {
      __xeaEdgeHighlightMetaEvictors?: Set<(id?: string) => void>;
    }
  ).__xeaEdgeHighlightMetaEvictors;
  if (evictors) {
    for (const fn of evictors) {
      try {
        fn(highlightId);
      } catch {}
    }
  }
  const cfg = getUpstashRestConfigEdge();
  if (!cfg) return;
  try {
    const cleanOwner = String(ownerEmail || "").toLowerCase().trim();
    const cleanHlId = String(highlightId || "").trim();
    const commands: Array<Array<string | number>> = [
      ["INCR", "highlights:v4:ver"],
      ["DEL", "highlights:active_pool:v3"],
      ["INCR", "highlights:v3:ver"],
      ["INCR", "admin:campaigns:version"],
    ];
    if (cleanHlId) {
      commands.push(["DEL", `hl:meta:${cleanHlId}`]);
    }
    if (cleanOwner) {
      commands.push(
        ["DEL", `user:campaigns:${cleanOwner}`],
        ["DEL", `edge:campaigns:v1:${cleanOwner}`],
        ["DEL", `user:campaign_analytics:${cleanOwner}`],
      );
    }
    await Promise.allSettled([
      runUpstashPipelineEdge(cfg, commands),
      scanAndDeleteEdgePattern(
        cfg,
        "highlights:*",
        new Set(["highlights:v3:ver", "highlights:v4:ver"]),
      ),
      scanAndDeleteEdgePattern(cfg, "hl:highest_bid:*"),
    ]);
  } catch {
    // Best-effort cache invalidation must never block paid resource activation
  }
}

export async function activatePaidResource(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  payTypeRaw: string,
  userEmail: string,
  amountPaid: number,
  metadata: Record<string, unknown> = {},
): Promise<{ success: boolean; error?: string; activatedId?: string; message?: string }> {
  const payType = payTypeRaw.toLowerCase().trim();
  const cleanEmail = userEmail.toLowerCase().trim();
  const isAdmin = isAdminEmail(cleanEmail);

  if (!payType || payType === "wallet_fund") {
    return { success: false, error: "Direct wallet funding is disabled." };
  }

  if (payType === "continue_campaign") {
    const adId = String(metadata.ad_id || metadata.adId || "").trim();
    if (!adId) return { success: false, error: "Missing ad_id." };
    const { data: compAd } = await supabaseAdmin
      .from("completed_ads")
      .select("*")
      .eq("id", adId)
      .eq("user_email", cleanEmail)
      .maybeSingle();
    if (!compAd) return { success: false, error: "Completed campaign not found." };

    const isAdAdmin = isAdmin || Boolean(compAd.is_admin_post);
    const {
      status: _st,
      payment_status: _ps,
      completed_at: _ca,
      ...restAd
    } = compAd;
    let preservedBookmarkCount = Math.max(0, Number(compAd.bookmark_count || 0));
    let preservedPinCount = Math.max(0, Number(compAd.pin_count || 0));
    try {
      const { count: liveBmCount } = await supabaseAdmin
        .from("ad_bookmarks")
        .select("id", { count: "exact", head: true })
        .eq("ad_id", adId);
      if (typeof liveBmCount === "number") {
        preservedBookmarkCount = Math.max(preservedBookmarkCount, liveBmCount);
      }
    } catch {}
    try {
      if (typeof supabaseAdmin?.rpc === "function") {
        const { data: drainedPin, error: pinDrainErr } = await supabaseAdmin.rpc(
          "drain_ad_pin_shards_for_ad",
          { p_ad_id: adId }
        );
        if (
          !pinDrainErr &&
          drainedPin &&
          typeof drainedPin === "object" &&
          (drainedPin as Record<string, unknown>).success !== false &&
          (drainedPin as Record<string, unknown>).found !== false &&
          typeof (drainedPin as Record<string, unknown>).pinCount === "number" &&
          Number.isFinite((drainedPin as Record<string, unknown>).pinCount as number)
        ) {
          preservedPinCount = Math.max(0, Number((drainedPin as Record<string, unknown>).pinCount));
        }
      }
    } catch {}
    let resolvedMutualTargets: string[] = Array.isArray(compAd.mutual_targets)
      ? compAd.mutual_targets.map((e: unknown) => String(e ?? "").toLowerCase().trim()).filter(Boolean)
      : [];
    if (compAd.display_mutual_button !== false) {
      try {
        const { data: ownerProf } = await supabaseAdmin
          .from("users")
          .select("mutuals")
          .eq("email", cleanEmail)
          .maybeSingle();
        const rawMutuals = Array.isArray(ownerProf?.mutuals) ? ownerProf.mutuals : [];
        const fresh = Array.from(
          new Set(
            rawMutuals
              .map((m: unknown) => String(m ?? "").toLowerCase().trim())
              .filter((m: string) => Boolean(m) && m !== cleanEmail)
          )
        ).slice(0, 50) as string[];
        if (fresh.length > 0) resolvedMutualTargets = fresh;
      } catch {}
    } else {
      resolvedMutualTargets = [];
    }
    const freshContinueIso = new Date().toISOString();
    const prevExtUsed = Math.max(0, Math.min(30, Math.floor(Number(compAd.extension_days_used || 0))));
    const baseContinueDays = prevExtUsed > 0
      ? Math.max(1, Math.min(90, Math.floor(Number(compAd.campaign_days || 1)) - prevExtUsed))
      : Math.max(1, Number(compAd.campaign_days || 1));
    const activePayload: Record<string, unknown> = {
      ...restAd,
      campaign_days: baseContinueDays,
      mutual_targets: resolvedMutualTargets,
      bookmark_count: preservedBookmarkCount,
      ...("pin_count" in compAd ? { pin_count: preservedPinCount } : {}),
      approved_at: freshContinueIso,
      scheduled_start_at: null,
      scheduled_end_at: null,
      extension_days_used: 0,
      allow_new_signups: false,
      allow_smart_broadening: true,
      broadening_control_updated_at: null,
      rollover_balance: 0,
      daily_impression_count: 0,
      last_reset_date: null,
      admin_statement: null,
      is_paused: false,
      is_rollover: false,
      broadening_stage: 0,
      rollover_started_at: null,
      rollover_notified_at: null,
      completed_at: null,
      created_at: freshContinueIso,
      impression_count: 0,
      mutual_impression_count: 0,
      clicks_phone: 0,
      clicks_whatsapp: 0,
      clicks_website: 0,
      clicks_email: 0,
      clicks_product_cta: 0,
      clicks_ios: 0,
      clicks_android: 0,
      clicks_watch_now: 0,
      clicks_read_more: 0,
      clicks_poll: 0,
      ...(isAdAdmin
        ? { is_admin_post: true, total_cost: 0, cost_per_impression: 0, bid_price: 0, is_bidded: false }
        : {}),
    };
    const ownerUserId = await resolveUserIdByEmailEdge(supabaseAdmin, cleanEmail).catch(() => null);
    const { data: insAd, error: insErr } = await supabaseAdmin
      .from("addsactive")
      .upsert([
        {
          ...activePayload,
          ...(ownerUserId ? { user_id: ownerUserId } : {}),
        },
      ])
      .select("id")
      .single();
    if (insErr) return { success: false, error: insErr.message };
    try {
      const { error: delCompErr } = await supabaseAdmin
        .from("completed_ads")
        .delete()
        .eq("id", adId)
        .eq("user_email", cleanEmail);
      if (delCompErr) {
        console.error("continue_campaign completed_ads.delete failed after addsactive.upsert:", delCompErr.message || delCompErr, {
          adId,
        });
      }
    } catch (delCompThrow) {
      console.error("continue_campaign completed_ads.delete failed after addsactive.upsert:", (delCompThrow as Error)?.message || delCompThrow, {
        adId,
      });
    }
    await syncBiddedAdEdge(supabaseAdmin, {
      adId,
      userEmail: cleanEmail,
      adType: compAd.ad_type,
      industry: compAd.industry,
      costPerImpression: activePayload.cost_per_impression,
      bidPrice: activePayload.bid_price,
      isBidded: activePayload.is_bidded,
      isAdminPost: isAdAdmin,
    });
    const continuedAdId = String(insAd?.id || adId);
    await invalidateActivatedAdCacheEdge(continuedAdId, compAd.ad_type, isAdAdmin, cleanEmail);
    const bmCfg = getUpstashRestConfigEdge();
    if (bmCfg) {
      await runUpstashPipelineEdge(bmCfg, [
        ["DEL", `rollover:notified:${continuedAdId}`],
        ["INCR", "feed:pool:version"],
      ]).catch(() => null);
      try {
        const { data: bmRecipients } = await supabaseAdmin
          .from("ad_bookmarks")
          .select("user_email")
          .eq("ad_id", continuedAdId)
          .limit(250);
        if (Array.isArray(bmRecipients) && bmRecipients.length > 0) {
          const bmKeys = bmRecipients
            .map((r: Record<string, unknown>) => String(r?.user_email || "").toLowerCase().trim())
            .filter(Boolean)
            .flatMap((em: string) => [`bookmark:summary:${em}`, `bookmark:ids:${em}`]);
          const uniqueBmKeys = Array.from(new Set(bmKeys));
          for (let i = 0; i < uniqueBmKeys.length; i += 200) {
            await runUpstashPipelineEdge(
              bmCfg,
              uniqueBmKeys.slice(i, i + 200).map((k) => ["DEL", k]),
            ).catch(() => null);
          }
        }
      } catch {}
    }
    return { success: true, activatedId: continuedAdId, message: "Campaign continued & live!" };
  }

  if (payType === "publish_ad") {
    const adId = String(metadata.ad_id || metadata.adId || "").trim();
    if (!adId) return { success: false, error: "Missing ad_id." };

    const { data: draft } = await supabaseAdmin.from("adds").select("*").eq("id", adId).maybeSingle();
    if (!draft) return { success: false, error: "Campaign draft not found." };
    if (String(draft.user_email || "").toLowerCase().trim() !== cleanEmail) {
      return { success: false, error: "Campaign ownership verification failed." };
    }

    const isAdAdmin = isAdmin || Boolean(draft.is_admin_post);
    if (!isAdAdmin) {
      const stmt = String(draft.admin_statement || "").trim();
      if (!stmt.startsWith("APPROVED:")) {
        return { success: false, error: "Campaign must be approved by an administrator before publishing." };
      }
      const approvedTs = stmt.slice("APPROVED:".length).trim();
      const approvedMs = Date.parse(approvedTs);
      if (!approvedTs || !Number.isFinite(approvedMs)) {
        return { success: false, error: "Approval timestamp is invalid." };
      }
      if (Date.now() - approvedMs > 72 * 60 * 60 * 1000) {
        return { success: false, error: "Campaign approval window (72 hours) has expired. Please resubmit." };
      }
    }
    let editingId = String(draft.editing_id || metadata.editingId || metadata.editing_id || "").trim();
    if (!editingId) {
      const { data: existingActiveBySameId } = await supabaseAdmin
        .from("addsactive")
        .select("id, user_email")
        .eq("id", adId)
        .maybeSingle();
      if (existingActiveBySameId?.id) {
        if (String(existingActiveBySameId.user_email || "").toLowerCase().trim() !== cleanEmail) {
          return { success: false, error: "Cannot edit another user's active campaign." };
        }
        editingId = String(existingActiveBySameId.id);
      }
    }
    if (editingId) {
      const pollSelectCols: Record<string, unknown> = {
        poll_question: true,
        poll_options: true,
        poll_vote_counts: true,
        poll_total_votes: true,
      };
      const pollColSet = new Set<string>(Object.keys(pollSelectCols));
      let { data: activeRow, error: activeRowErr } = await supabaseAdmin
        .from("addsactive")
        .select("id, user_email, poll_question, poll_options, poll_vote_counts, poll_total_votes")
        .eq("id", editingId)
        .maybeSingle();
      if (
        !activeRow &&
        activeRowErr &&
        extractMissingOptionalAdColumn(activeRowErr, pollSelectCols, pollColSet)
      ) {
        const fallbackActiveRes = await supabaseAdmin
          .from("addsactive")
          .select("id, user_email")
          .eq("id", editingId)
          .maybeSingle();
        activeRow = fallbackActiveRes.data;
        activeRowErr = fallbackActiveRes.error;
      }
      if (!activeRow || String(activeRow.user_email || "").toLowerCase().trim() !== cleanEmail) {
        return { success: false, error: "Cannot edit another user's active campaign." };
      }

      const samePollAsActive =
        String(activeRow.poll_question || "").trim() === String(draft.poll_question || "").trim() &&
        JSON.stringify(Array.isArray(activeRow.poll_options) ? activeRow.poll_options : []) ===
          JSON.stringify(Array.isArray(draft.poll_options) ? draft.poll_options : []);
      const keepActivePollVotes =
        samePollAsActive &&
        Number(activeRow.poll_total_votes || 0) >= Number(draft.poll_total_votes || 0);

      const adUpdatePayload: Record<string, unknown> = {
        ad_type: draft.ad_type,
        ...(Object.prototype.hasOwnProperty.call(draft, "title") && draft.title !== undefined
          ? { title: draft.title ?? null }
          : {}),
        ad_content: draft.ad_content,
        ad_media_type: draft.ad_media_type,
        ad_media: draft.ad_media,
        hls_url: draft.hls_url ?? null,
        product_name: draft.product_name ?? null,
        product_price: draft.product_price ?? null,
        ad_action_buttons: draft.ad_action_buttons,
        action_phone: draft.action_phone,
        action_whatsapp: draft.action_whatsapp,
        action_website: draft.action_website,
        action_email: draft.action_email,
        action_ios: draft.action_ios ?? null,
        action_android: draft.action_android ?? null,
        action_watch_now: draft.action_watch_now ?? null,
        display_mutual_button: draft.display_mutual_button !== false,
        mutual_targets:
          draft.display_mutual_button === false
            ? []
            : Array.isArray(draft.mutual_targets)
              ? draft.mutual_targets
              : [],
        product_cta_type: draft.product_cta_type,
        product_cta_link: draft.product_cta_link,
        poll_question: draft.poll_question ?? null,
        poll_options: draft.poll_options ?? [],
        poll_vote_counts: keepActivePollVotes
          ? (activeRow.poll_vote_counts ?? draft.poll_vote_counts ?? [])
          : (draft.poll_vote_counts ?? []),
        poll_total_votes: keepActivePollVotes
          ? Math.max(Number(draft.poll_total_votes || 0), Number(activeRow.poll_total_votes || 0))
          : Number(draft.poll_total_votes || 0),
        post_style: draft.post_style ?? "standard",
        allow_bookmark: draft.allow_bookmark !== false,
        is_ai_content: Boolean(draft.is_ai_content),
        custom_brand_name: draft.custom_brand_name ?? null,
        custom_logo_url: draft.custom_logo_url ?? null,
        custom_sponsor_name: draft.custom_sponsor_name ?? null,
        custom_sponsor_handle: draft.custom_sponsor_handle ?? null,
        custom_sponsor_logo: draft.custom_sponsor_logo ?? null,
        gender: draft.gender,
        age_range: draft.age_range,
        country: draft.country,
        state: draft.state,
        province: draft.province,
        interest: draft.interest,
        industry: draft.industry,
        behavior: draft.behavior,
        lifestyle: draft.lifestyle,
        personality: draft.personality,
        employment_status: draft.employment_status,
        impressions: draft.impressions,
        ...(draft.campaign_days !== undefined && draft.campaign_days !== null
          ? { campaign_days: draft.campaign_days }
          : {}),
        ...(draft.scheduled_start_at !== undefined
          ? { scheduled_start_at: draft.scheduled_start_at }
          : {}),
        ...(draft.scheduled_end_at !== undefined
          ? { scheduled_end_at: draft.scheduled_end_at }
          : {}),
        total_cost: isAdAdmin ? 0 : draft.total_cost,
        cost_per_impression: isAdAdmin ? 0 : draft.cost_per_impression,
        bid_price: isAdAdmin ? 0 : (draft.bid_price || draft.cost_per_impression),
        is_bidded: !isAdAdmin && Boolean(draft.is_bidded),
        is_admin_post: isAdAdmin,
        user_frequency_cap: draft.user_frequency_cap ?? draft.frequency_cap ?? 1,
        admin_statement: null,
        is_paused: false,
        completed_at: null,
      };
      const updateCandidate: Record<string, unknown> = { ...adUpdatePayload };
      let updErr: { code?: unknown; message?: string } | null = null;
      const maxRetries = AD_ACTIVE_EDIT_OPTIONAL_COLUMNS.size;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const { error } = await supabaseAdmin
          .from("addsactive")
          .update(updateCandidate)
          .eq("id", editingId);
        if (!error) {
          updErr = null;
          break;
        }
        updErr = error;
        const missingCol = extractMissingOptionalAdColumn(error, updateCandidate);
        if (!missingCol) break;
        delete updateCandidate[missingCol];
      }
      if (updErr) return { success: false, error: updErr.message };
      await syncBiddedAdEdge(supabaseAdmin, {
        adId: editingId,
        userEmail: cleanEmail,
        adType: draft.ad_type,
        industry: draft.industry,
        costPerImpression: draft.cost_per_impression,
        bidPrice: draft.bid_price,
        isBidded: draft.is_bidded,
        isAdminPost: isAdAdmin,
      });
      try {
        const { error: delEditDraftErr } = await supabaseAdmin.from("adds").delete().eq("id", adId);
        if (delEditDraftErr) {
          console.error("publish_ad edit draft adds.delete failed:", delEditDraftErr.message || delEditDraftErr, {
            adId,
            editingId,
          });
        }
      } catch (delEditDraftThrow) {
        console.error("publish_ad edit draft adds.delete failed:", (delEditDraftThrow as Error)?.message || delEditDraftThrow, {
          adId,
          editingId,
        });
      }
      await invalidateActivatedAdCacheEdge(editingId, draft.ad_type, isAdAdmin, cleanEmail);
      return { success: true, activatedId: editingId, message: "Campaign updated and published." };
    }

    const activePayload: Record<string, unknown> = { ...draft };
    stripDraftOnlyColumns(activePayload);
    activePayload.impression_count = draft.impression_count || 0;
    activePayload.mutual_impression_count = draft.mutual_impression_count || 0;
    if (draft.display_mutual_button !== false) {
      const existingTargets = Array.isArray(draft.mutual_targets)
        ? draft.mutual_targets.map((e: unknown) => String(e ?? "").toLowerCase().trim()).filter(Boolean)
        : [];
      if (existingTargets.length === 0) {
        try {
          const { data: ownerProf } = await supabaseAdmin
            .from("users")
            .select("mutuals")
            .eq("email", cleanEmail)
            .maybeSingle();
          const rawMutuals = Array.isArray(ownerProf?.mutuals) ? ownerProf.mutuals : [];
          activePayload.mutual_targets = Array.from(
            new Set(
              rawMutuals
                .map((m: unknown) => String(m ?? "").toLowerCase().trim())
                .filter((m: string) => Boolean(m) && m !== cleanEmail)
            )
          ).slice(0, 50);
        } catch {}
      }
    } else {
      activePayload.mutual_targets = [];
    }
    if (isAdAdmin) {
      activePayload.is_admin_post = true;
      activePayload.cost_per_impression = 0;
      activePayload.total_cost = 0;
      activePayload.bid_price = 0;
      activePayload.is_bidded = false;
    }

    const ownerUserId = await resolveUserIdByEmailEdge(supabaseAdmin, cleanEmail).catch(() => null);
    const { data: inserted, error: insErr } = await supabaseAdmin
      .from("addsactive")
      .insert([
        {
          ...activePayload,
          ...(ownerUserId ? { user_id: ownerUserId } : {}),
        },
      ])
      .select("id")
      .single();
    if (insErr) return { success: false, error: insErr.message };

    const activatedAdId = String(inserted?.id || adId);
    await syncBiddedAdEdge(supabaseAdmin, {
      adId: activatedAdId,
      userEmail: cleanEmail,
      adType: draft.ad_type,
      industry: draft.industry,
      costPerImpression: draft.cost_per_impression,
      bidPrice: draft.bid_price,
      isBidded: draft.is_bidded,
      isAdminPost: isAdAdmin,
    });
    try {
      const { error: delDraftErr } = await supabaseAdmin.from("adds").delete().eq("id", adId);
      if (delDraftErr) {
        console.error("publish_ad draft adds.delete failed:", delDraftErr.message || delDraftErr, {
          adId,
          activatedAdId,
        });
      }
    } catch (delDraftThrow) {
      console.error("publish_ad draft adds.delete failed:", (delDraftThrow as Error)?.message || delDraftThrow, {
        adId,
        activatedAdId,
      });
    }
    await invalidateActivatedAdCacheEdge(activatedAdId, draft.ad_type, isAdAdmin, cleanEmail);
    return { success: true, activatedId: activatedAdId, message: "Campaign published live!" };
  }

  if (payType === "publish_highlight") {
    const hlId = String(metadata.highlight_id || metadata.highlightId || "").trim();
    if (!hlId) return { success: false, error: "Missing highlight_id." };

    const { data: draft } = await supabaseAdmin.from("news").select("*").eq("id", hlId).maybeSingle();
    if (!draft) return { success: false, error: "Highlight draft not found." };
    if (String(draft.user_email || "").toLowerCase().trim() !== cleanEmail) {
      return { success: false, error: "Highlight ownership verification failed." };
    }

    const isHlAdmin = isAdmin || Boolean(draft.is_admin_post);
    if (!isHlAdmin) {
      const stmt = String(draft.admin_statement || "").trim();
      if (!stmt.startsWith("APPROVED:")) {
        return { success: false, error: "Highlight must be approved by an administrator before publishing." };
      }
      const approvedTs = stmt.slice("APPROVED:".length).trim();
      const approvedMs = Date.parse(approvedTs);
      if (!approvedTs || !Number.isFinite(approvedMs)) {
        return { success: false, error: "Approval timestamp is invalid." };
      }
      if (Date.now() - approvedMs > 72 * 60 * 60 * 1000) {
        return { success: false, error: "Highlight approval window (72 hours) has expired. Please resubmit." };
      }
    }
    const days = Math.max(1, Math.min(90, Math.floor(Number(draft.campaign_days || metadata.campaign_days || 1))));
    const parsedStartMs = draft.scheduled_start_at ? new Date(draft.scheduled_start_at).getTime() : NaN;
    const startMs = Number.isFinite(parsedStartMs) && parsedStartMs > Date.now() ? parsedStartMs : Date.now();
    const expiresAt = new Date(startMs + days * 86400 * 1000).toISOString();

    let editingId = String(draft.editing_id || metadata.editingId || metadata.editing_id || "").trim();
    if (!editingId) {
      const { data: existingActiveHl } = await supabaseAdmin
        .from("newsactive")
        .select("id, user_email")
        .eq("id", hlId)
        .maybeSingle();
      if (existingActiveHl?.id) {
        if (String(existingActiveHl.user_email || "").toLowerCase().trim() !== cleanEmail) {
          return { success: false, error: "Cannot edit another user's active highlight." };
        }
        editingId = String(existingActiveHl.id);
      }
    }
    if (editingId) {
      let { data: activeRow, error: activeHlErr } = await supabaseAdmin
        .from("newsactive")
        .select("id, user_email, expires_at")
        .eq("id", editingId)
        .maybeSingle();
      if (!activeRow && activeHlErr && String(activeHlErr.code || "") === "42703") {
        const fbHl = await supabaseAdmin
          .from("newsactive")
          .select("id, user_email")
          .eq("id", editingId)
          .maybeSingle();
        activeRow = fbHl.data;
        activeHlErr = fbHl.error;
      }
      if (!activeRow || String(activeRow.user_email || "").toLowerCase().trim() !== cleanEmail) {
        return { success: false, error: "Cannot edit another user's active highlight." };
      }
      const existingActiveExpMs = activeRow.expires_at ? Date.parse(String(activeRow.expires_at)) : NaN;
      const computedExpMs = Date.parse(expiresAt);
      const effectiveExpiresAt =
        Number.isFinite(existingActiveExpMs) &&
        Number.isFinite(computedExpMs) &&
        existingActiveExpMs > computedExpMs
          ? new Date(existingActiveExpMs).toISOString()
          : expiresAt;

      const { error: updErr } = await supabaseAdmin
        .from("newsactive")
        .update({
          title: draft.title,
          content: draft.content,
          image_url: draft.image_url ?? draft.media_url ?? null,
          interest: draft.interest ?? draft.category ?? "general",
          country: draft.country ?? null,
          state: draft.state ?? null,
          province: draft.province ?? null,
          custom_sponsor_name: draft.custom_sponsor_name ?? null,
          custom_sponsor_handle: draft.custom_sponsor_handle ?? null,
          custom_sponsor_logo: draft.custom_sponsor_logo ?? null,
          custom_brand_name: draft.custom_brand_name ?? null,
          custom_logo_url: draft.custom_logo_url ?? null,
          post_style: draft.post_style ?? "standard",
          is_ai_content: Boolean(draft.is_ai_content),
          highlight_type: String(draft.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status",
          daily_retarget_cap:
            String(draft.highlight_type || "").trim().toLowerCase() === "feed"
              ? Math.max(1, Math.min(3, Math.floor(Number(draft.daily_retarget_cap || 1))))
              : 1,
          broadening_stage: 0,
          campaign_days: days,
          total_cost: isHlAdmin ? 0 : draft.total_cost,
          bid_price: isHlAdmin ? 0 : draft.bid_price,
          is_bidded: !isHlAdmin && Boolean(draft.is_bidded),
          is_admin_post: isHlAdmin,
          expires_at: effectiveExpiresAt,
          admin_statement: null,
          is_paused: false,
        })
        .eq("id", editingId);
      if (updErr) return { success: false, error: updErr.message };
      try {
        const { error: delHlEditErr } = await supabaseAdmin.from("news").delete().eq("id", hlId);
        if (delHlEditErr) {
          console.error("publish_highlight edit draft news.delete failed:", delHlEditErr.message || delHlEditErr, {
            hlId,
            editingId,
          });
        }
      } catch (delHlEditThrow) {
        console.error("publish_highlight edit draft news.delete failed:", (delHlEditThrow as Error)?.message || delHlEditThrow, {
          hlId,
          editingId,
        });
      }
      await invalidateActivatedHighlightCacheEdge(cleanEmail, editingId);
      return { success: true, activatedId: editingId, message: "Highlight updated live!" };
    }

    const activePayload: Record<string, unknown> = { ...draft };
    stripDraftOnlyColumns(activePayload);
    activePayload.campaign_days = days;
    activePayload.expires_at = expiresAt;
    if (isHlAdmin) {
      activePayload.is_admin_post = true;
      activePayload.total_cost = 0;
      activePayload.bid_price = 0;
      activePayload.is_bidded = false;
    }

    const { data: inserted, error: insErr } = await supabaseAdmin
      .from("newsactive")
      .insert([activePayload])
      .select("id")
      .single();
    if (insErr) return { success: false, error: insErr.message };
    try {
      const { error: delHlDraftErr } = await supabaseAdmin.from("news").delete().eq("id", hlId);
      if (delHlDraftErr) {
        console.error("publish_highlight draft news.delete failed:", delHlDraftErr.message || delHlDraftErr, {
          hlId,
        });
      }
    } catch (delHlDraftThrow) {
      console.error("publish_highlight draft news.delete failed:", (delHlDraftThrow as Error)?.message || delHlDraftThrow, {
        hlId,
      });
    }
    const activatedHlId = String(inserted?.id || hlId);
    await invalidateActivatedHighlightCacheEdge(cleanEmail, activatedHlId);
    return { success: true, activatedId: activatedHlId, message: "Highlight published live!" };
  }

  if (payType === "boost_campaign") {
    const adId = String(metadata.ad_id || metadata.adId || "").trim();
    const boostRef = String(metadata.boost_reference || metadata.reference || "").trim() || null;
    const addImps = Math.max(0, Number(
      metadata.additional_impressions ?? metadata.additionalImpressions ?? metadata.addImpressions ?? metadata.add_impressions ?? 0,
    ));
    const addDays = Math.max(0, Math.floor(Number(metadata.additional_days ?? metadata.addDays ?? metadata.additionalDays ?? 0)));
    const rawFreqCap = metadata.user_frequency_cap ?? metadata.userFrequencyCap;
    const normalizedFreqCap =
      rawFreqCap !== undefined && rawFreqCap !== null && rawFreqCap !== "" &&
      Number.isFinite(Number(rawFreqCap)) && Number(rawFreqCap) > 0
        ? Math.max(1, Math.min(5_000_000, Math.floor(Number(rawFreqCap))))
        : undefined;

    // Look up active, completed_ads, or approved/paid adds queue row
    let adSourceTable: "addsactive" | "completed_ads" | "adds" = "addsactive";
    let { data: ad } = await supabaseAdmin.from("addsactive").select("*").eq("id", adId).maybeSingle();
    if (!ad) {
      const { data: compAd } = await supabaseAdmin.from("completed_ads").select("*").eq("id", adId).maybeSingle();
      if (compAd) {
        ad = compAd;
        adSourceTable = "completed_ads";
      } else {
        const { data: queueAd } = await supabaseAdmin.from("adds").select("*").eq("id", adId).maybeSingle();
        if (queueAd) {
          ad = queueAd;
          adSourceTable = "adds";
        }
      }
    }
    if (!ad) return { success: false, error: "Active campaign not found." };
    if (String(ad.user_email || "").toLowerCase().trim() !== cleanEmail && !isAdmin) {
      return { success: false, error: "Unauthorized campaign boost activation." };
    }

    const isAdAdminPost = isAdmin || Boolean(ad.is_admin_post);
    const adStmt = String(ad.admin_statement || "").trim();
    const adStmtUpper = adStmt.toUpperCase();
    const isPausedByAdmin = Boolean(
      adStmt &&
        !adStmt.startsWith("APPROVED:") &&
        !adStmt.toLowerCase().startsWith("status:") &&
        !adStmt.startsWith("REJECTED:")
    );
    if (
      !isAdAdminPost &&
      ((ad.is_paused === true && adSourceTable !== "completed_ads") ||
        adStmtUpper.startsWith("REJECTED:") ||
        adStmtUpper.startsWith("BLOCKED:") ||
        isPausedByAdmin)
    ) {
      return { success: false, error: "Campaign cannot be boosted while paused or under moderation review." };
    }
    if (!isAdAdminPost && adSourceTable === "adds") {
      const statusLower = String(ad.status || "").toLowerCase().trim();
      const payLower = String(ad.payment_status || "").toLowerCase().trim();
      if (
        adStmtUpper.startsWith("STATUS:") ||
        statusLower === "pending_review" ||
        statusLower === "rejected" ||
        statusLower === "approved_pending_publish" ||
        payLower === "unpaid" ||
        payLower === "pending" ||
        !ad.approved_at
      ) {
        return {
          success: false,
          error: "Boosting Unavailable: Only approved, paid, live (or completed) campaigns can be boosted.",
        };
      }
    }

    const adOwnerEmail = String(ad.user_email || cleanEmail).toLowerCase().trim();
    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, adOwnerEmail);
    const isUsdUser = getUserCurrencyEdge(userCountry) === "USD";
    const adCategory = String(ad.ad_type || "individual").trim().toLowerCase();
    const floorLocal = getLocalizedAdFloorRateEdge(adCategory, userCountry);
    const adFloorRate = isUsdUser ? convertUsdToNgnEdge(floorLocal) : floorLocal;
    const eps = isUsdUser ? 0.0005 : 0.001;

    const currentCpi = Math.max(adFloorRate, Number(ad.bid_price || ad.cost_per_impression || adFloorRate));
    const explicitAdCurrency = String(metadata.currency ?? "").trim().toUpperCase();
    // Security: NEVER fall back to unvalidated raw metadata.cost_per_impression during activation.
    const rawValidatedCpi =
      metadata.newCostPerImpression !== undefined && metadata.newCostPerImpression !== null && metadata.newCostPerImpression !== ""
        ? Number(metadata.newCostPerImpression)
        : currentCpi;
    const normalizedValidatedCpi =
      metadata.newCostPerImpression !== undefined &&
      metadata.newCostPerImpression !== null &&
      metadata.newCostPerImpression !== "" &&
      explicitAdCurrency === "USD" &&
      Number.isFinite(rawValidatedCpi) &&
      rawValidatedCpi > 0
        ? convertUsdToNgnEdge(rawValidatedCpi)
        : rawValidatedCpi;
    const newCpi = isAdAdminPost
      ? 0
      : Number.isFinite(normalizedValidatedCpi) && normalizedValidatedCpi >= currentCpi - eps
        ? normalizedValidatedCpi
        : currentCpi;

    // Defense-in-depth invariant: verify amountPaid actually covers addImps * newCpi + upgradeCost
    if (!isAdAdminPost) {
      const remaining = Math.max(0, Math.max(0, Number(ad.impressions || 0)) - Math.max(0, Number(ad.impression_count || 0)));
      const upgradeCost = newCpi > currentCpi ? (newCpi - currentCpi) * remaining : 0;
      const requiredPaid = Math.round((addImps * newCpi + upgradeCost) * 100) / 100;
      if (!Number.isFinite(amountPaid) || amountPaid + 1 < requiredPaid) {
        return { success: false, error: "Paid amount does not cover requested campaign boost CPI and impressions." };
      }
    }

    const nextImps = Number(ad.impressions || 0) + addImps;
    const isBidded = !isAdAdminPost && (Boolean(ad.is_bidded) || newCpi > adFloorRate + eps);
    const targetingPatch: Record<string, unknown> = {
      ...(normalizedFreqCap !== undefined ? { user_frequency_cap: normalizedFreqCap } : {}),
      ...(metadata.gender ? { gender: metadata.gender } : {}),
      ...(metadata.country !== undefined ? { country: metadata.country } : {}),
      ...(metadata.state !== undefined ? { state: metadata.state } : {}),
      ...(metadata.province !== undefined ? { province: metadata.province } : {}),
      ...(metadata.industry ? { industry: Array.isArray(metadata.industry) ? metadata.industry : [metadata.industry] } : {}),
      ...(metadata.interest ? { interest: Array.isArray(metadata.interest) ? metadata.interest : [metadata.interest] } : {}),
    };

    const boostSchedulePatch: Record<string, unknown> = (() => {
      if (addDays <= 0) return {};
      const sched = computeExtendedScheduleEdge(ad, addDays, Date.now());
      const prevStage = Number(ad.broadening_stage || 0) >= 2 ? 2 : Number(ad.broadening_stage || 0) === 1 ? 1 : 0;
      const prevRollover = Boolean(ad.is_rollover);
      const impRatio = nextImps > 0 ? Math.min(1, Math.max(0, Number(ad.impression_count || 0)) / nextImps) : 1;
      const allowNew = Boolean(ad.allow_new_signups);
      const allowSmart = ad.allow_smart_broadening !== false;
      let nextStage = prevStage;
      let nextRollover = prevRollover;
      if (sched.durationRatioAfter < 0.8) {
        nextStage = 0;
        nextRollover = false;
      } else if (sched.durationRatioAfter < 1.0) {
        nextRollover = false;
        if ((!allowSmart && !allowNew) || impRatio >= 0.8) nextStage = 0;
        else if (nextStage >= 2) nextStage = 1;
      }
      return {
        campaign_days: Math.min(365, sched.nextCampaignDays),
        scheduled_end_at: new Date(sched.nextEndMs).toISOString(),
        is_rollover: nextRollover,
        broadening_stage: nextStage,
        ...(!nextRollover
          ? {
              rollover_started_at: null,
              ...(prevRollover ? { rollover_notified_at: null } : {}),
            }
          : {}),
      };
    })();

    const updatePayload: Record<string, unknown> = {
      impressions: nextImps,
      ...(isAdAdminPost
        ? { total_cost: 0, boosted_amount: 0 }
        : amountPaid > 0
        ? {
            is_boosted: true,
            boosted_amount: Number((Number(ad.boosted_amount || 0) + amountPaid).toFixed(2)),
            boosted_at: new Date().toISOString(),
          }
        : {}),
      cost_per_impression: newCpi,
      bid_price: isAdAdminPost ? 0 : Math.max(Number(ad.bid_price || 0), newCpi),
      is_bidded: isBidded,
      is_admin_post: isAdAdminPost,
      completed_at: null,
      is_paused: false,
      ...boostSchedulePatch,
      ...targetingPatch,
    };

    let authoritativeIndustry = updatePayload.industry ?? ad.industry;
    let authoritativeCpi = newCpi;
    let authoritativeBid = Math.max(Number(ad.bid_price || 0), newCpi);
    let authoritativeIsBidded = isBidded;
    let authoritativeIsAdmin = isAdAdminPost;
    let exitedRollover = Boolean(ad.is_rollover) && updatePayload.is_rollover === false;
    let usedAtomicRpc = false;

    if (typeof supabaseAdmin?.rpc === "function") {
      const rpcRes = await supabaseAdmin.rpc("apply_ad_boost_atomic", {
        p_ad_id: adId,
        p_user_email: adOwnerEmail,
        p_source_table: adSourceTable,
        p_add_impressions: Math.max(0, Math.floor(addImps)),
        p_add_days: addDays,
        p_boost_amount: isAdAdminPost ? 0 : Math.max(0, Number(amountPaid || 0)),
        p_new_cpi: isAdAdminPost ? 0 : Math.max(0, newCpi),
        p_is_bidded: isBidded,
        p_is_admin_post: isAdAdminPost,
        p_patch: targetingPatch,
        p_reference: boostRef,
      });
      if (!rpcRes?.error) {
        if (rpcRes?.data && rpcRes.data.success === false) {
          return { success: false, error: String(rpcRes.data.error || "Campaign boost failed.") };
        }
        usedAtomicRpc = true;
        if (rpcRes?.data && typeof rpcRes.data === "object") {
          if (rpcRes.data.industry !== undefined) authoritativeIndustry = rpcRes.data.industry;
          if (rpcRes.data.cost_per_impression !== undefined) authoritativeCpi = Number(rpcRes.data.cost_per_impression);
          if (rpcRes.data.bid_price !== undefined) authoritativeBid = Number(rpcRes.data.bid_price);
          if (rpcRes.data.is_bidded !== undefined) authoritativeIsBidded = Boolean(rpcRes.data.is_bidded);
          if (rpcRes.data.is_admin_post !== undefined) authoritativeIsAdmin = Boolean(rpcRes.data.is_admin_post);
          if (rpcRes.data.exited_rollover === true) exitedRollover = true;
        }
      } else if (!isMissingRpcFunctionErrorEdge(rpcRes.error, "apply_ad_boost_atomic")) {
        return { success: false, error: rpcRes.error.message || "Campaign boost RPC failed." };
      }
    }

    if (!usedAtomicRpc) {
      if (adSourceTable === "completed_ads") {
        const nowIso = new Date().toISOString();
        const prevExtUsed = Math.max(0, Math.min(30, Math.floor(Number(ad.extension_days_used || 0))));
        const rawBaseDays = Math.max(1, Math.floor(Number(ad.campaign_days || 1)));
        const baseReactivateDays =
          prevExtUsed > 0
            ? Math.max(1, Math.min(90, rawBaseDays - prevExtUsed))
            : Math.min(365, rawBaseDays);
        const reactivateAddDays = Math.max(0, Math.floor(Number(addDays || 0)));
        const reactivateDays =
          reactivateAddDays > 0
            ? Math.min(prevExtUsed > 0 ? 90 : 365, baseReactivateDays + reactivateAddDays)
            : baseReactivateDays;
        const ownerUserId = await resolveUserIdByEmailEdge(supabaseAdmin, adOwnerEmail).catch(() => null);
        const resetFields = {
          campaign_days: reactivateDays,
          scheduled_start_at: null,
          scheduled_end_at: new Date(Date.now() + reactivateDays * 86_400_000).toISOString(),
          extension_days_used: 0,
          allow_new_signups: false,
          allow_smart_broadening: true,
          broadening_control_updated_at: null,
          rollover_balance: 0,
          daily_impression_count: 0,
          last_reset_date: null,
          approved_at: nowIso,
          created_at: nowIso,
          is_rollover: false,
          broadening_stage: 0,
          rollover_started_at: null,
          rollover_notified_at: null,
          completed_at: null,
          is_paused: false,
        };
        const reactivated = {
          ...ad,
          ...updatePayload,
          ...(ownerUserId ? { user_id: ownerUserId } : {}),
          ...resetFields,
        };
        const { error: upErr } = await supabaseAdmin.from("addsactive").upsert([reactivated]);
        if (upErr) return { success: false, error: upErr.message };
        const [addsSettled, delCompSettled, delLegacyCompSettled] = await Promise.allSettled([
          Promise.resolve().then(() => supabaseAdmin.from("adds").update({ ...updatePayload, ...resetFields }).eq("id", adId)),
          Promise.resolve().then(() => supabaseAdmin.from("completed_ads").delete().eq("id", adId)),
          Promise.resolve().then(() => supabaseAdmin.from("addscompleted").delete().eq("id", adId)),
        ]);
        const addsErr = addsSettled.status === "rejected" ? addsSettled.reason : addsSettled.value?.error;
        if (addsErr) {
          console.error("boost_campaign completed_ads mirror adds.update failed:", addsErr?.message || addsErr, { adId });
        }
        const delCompErr = delCompSettled.status === "rejected" ? delCompSettled.reason : delCompSettled.value?.error;
        if (delCompErr) {
          console.error("boost_campaign completed_ads delete failed:", delCompErr?.message || delCompErr, { adId });
        }
        const delLegacyErr = delLegacyCompSettled.status === "rejected" ? delLegacyCompSettled.reason : delLegacyCompSettled.value?.error;
        if (delLegacyErr && String((delLegacyErr as { code?: unknown })?.code || "") !== "42P01") {
          console.warn("⚠️ boost_campaign addscompleted cleanup notice:", delLegacyErr);
        }
      } else {
        const peerTable = adSourceTable === "addsactive" ? "adds" : "addsactive";
        const { error: updErr } = await supabaseAdmin.from(adSourceTable).update(updatePayload).eq("id", adId);
        if (updErr) return { success: false, error: updErr.message };
        try {
          const { error: peerAddsErr } = await supabaseAdmin.from(peerTable).update(updatePayload).eq("id", adId);
          if (peerAddsErr) {
            console.error(`boost_campaign peer ${peerTable}.update failed:`, peerAddsErr.message || peerAddsErr, {
              adId,
            });
          }
        } catch (peerAddsThrow) {
          console.error(`boost_campaign peer ${peerTable}.update failed:`, (peerAddsThrow as Error)?.message || peerAddsThrow, {
            adId,
          });
        }
      }
    }

    if (authoritativeIsAdmin && !ad.is_admin_post && ad.is_bidded) {
      try {
        const delBidRes = await supabaseAdmin.from("bidded_ads").delete().eq("ad_id", adId);
        if (delBidRes?.error) {
          console.warn("⚠️ bidded_ads admin-flip cleanup warning:", delBidRes.error);
        }
      } catch (delBidErr) {
        console.warn("⚠️ bidded_ads admin-flip cleanup error:", delBidErr);
      }
      const oldCat = resolveBidZsetCategoryEdge(ad.ad_type, ad.industry, false);
      const cfg = getUpstashRestConfigEdge();
      if (cfg) {
        await runUpstashPipelineEdge(cfg, [["ZREM", getCategoryBidZsetKeyEdge(oldCat), String(adId)]]).catch(() => null);
      }
    }
    await syncBiddedAdEdge(supabaseAdmin, {
      adId,
      userEmail: adOwnerEmail,
      adType: ad.ad_type,
      industry: authoritativeIndustry,
      costPerImpression: authoritativeCpi,
      bidPrice: authoritativeBid,
      isBidded: authoritativeIsBidded,
      isAdminPost: authoritativeIsAdmin,
    });
    await invalidateActivatedAdCacheEdge(adId, ad.ad_type, authoritativeIsAdmin, adOwnerEmail);
    const boostCfg = getUpstashRestConfigEdge();
    if (boostCfg) {
      const cmds: Array<Array<string | number>> = [
        ["INCR", "feed:pool:version"],
        ["INCR", "admin:campaigns:version"],
      ];
      if (exitedRollover) {
        cmds.unshift(["DEL", `rollover:notified:${adId}`]);
      }
      await runUpstashPipelineEdge(boostCfg, cmds).catch(() => null);
    }
    return { success: true, activatedId: adId, message: "Campaign boosted successfully." };
  }

  if (payType === "boost_highlight") {
    const hlId = String(metadata.highlight_id || metadata.highlightId || metadata.ad_id || "").trim();
    const boostRef = String(metadata.boost_reference || metadata.reference || "").trim() || null;
    let hlSourceTable: "newsactive" | "news" = "newsactive";
    let { data: hl } = await supabaseAdmin.from("newsactive").select("*").eq("id", hlId).maybeSingle();
    if (!hl) {
      const { data: qHl } = await supabaseAdmin.from("news").select("*").eq("id", hlId).maybeSingle();
      if (qHl) {
        hl = qHl;
        hlSourceTable = "news";
      }
    }
    if (!hl) return { success: false, error: "Active highlight not found." };

    const hlOwner = String(hl.user_email || "").toLowerCase().trim();
    if (!isAdmin && hlOwner && hlOwner !== cleanEmail) {
      return { success: false, error: "Highlight ownership verification failed." };
    }
    const hlStmtRaw = String(hl.admin_statement || "").trim();
    const hlStmtUpper = hlStmtRaw.toUpperCase();
    const hlPausedByAdmin = Boolean(
      hlStmtRaw &&
        !hlStmtRaw.startsWith("APPROVED:") &&
        !hlStmtRaw.toLowerCase().startsWith("status:") &&
        !hlStmtRaw.startsWith("REJECTED:"),
    );
    if (hlStmtUpper.startsWith("REJECTED:") || hlStmtUpper.startsWith("BLOCKED:") || hlPausedByAdmin || hl.is_paused === true) {
      return { success: false, error: "Moderated, paused, or blocked highlights cannot be boosted." };
    }

    const isHlAdminPost = isAdmin || Boolean(hl.is_admin_post);
    if (!isHlAdminPost && hlSourceTable === "news") {
      const statusLower = String(hl.status || "").toLowerCase().trim();
      const payLower = String(hl.payment_status || "").toLowerCase().trim();
      if (
        hlStmtUpper.startsWith("STATUS:") ||
        statusLower === "pending_review" ||
        statusLower === "rejected" ||
        statusLower === "approved_pending_publish" ||
        payLower === "unpaid" ||
        payLower === "pending" ||
        !hl.approved_at
      ) {
        return {
          success: false,
          error: "Boosting Unavailable: Only approved, paid, live highlights can be boosted.",
        };
      }
    }
    const userCountry = await resolveUserPricingCountryEdge(supabaseAdmin, hlOwner || cleanEmail);
    const hlType = String(hl.highlight_type || "").trim().toLowerCase() === "feed" ? "feed" : "status";
    const curRetargetCap = hlType === "feed" ? Math.max(1, Math.min(3, Math.floor(Number(hl.daily_retarget_cap || 1)))) : 1;
    const nextRetargetCap = hlType === "feed"
      ? Math.max(1, Math.min(3, Math.floor(Number(metadata.daily_retarget_cap ?? metadata.dailyRetargetCap ?? curRetargetCap))))
      : 1;
    const floorNgn = computeHighlightTierDailyNgnEdge(userCountry, hlType, nextRetargetCap);
    const currentDays = Math.max(1, Math.min(90, Math.floor(Number(hl.campaign_days || 1))));
    const addDays = Math.max(0, Math.floor(Number(metadata.additional_days ?? metadata.addDays ?? metadata.additionalDays ?? 0)));
    const nextDays = Math.min(90, currentDays + addDays);

    const explicitCurrency = String(metadata.currency ?? "").trim().toUpperCase();
    const isExplicitUsdInput = explicitCurrency === "USD";
    const currentDaily = Number(hl.bid_price || 0) > 0 ? Number(hl.bid_price) : floorNgn;
    const canonicalCustomNgn = Number(metadata.custom_priority_bid_ngn ?? 0);
    const rawCustomPriority = Number(metadata.customPriorityBid ?? metadata.custom_priority_bid ?? 0);
    const customPriorityNgn =
      Number.isFinite(canonicalCustomNgn) && canonicalCustomNgn > 0
        ? canonicalCustomNgn
        : Number.isFinite(rawCustomPriority) && rawCustomPriority > 0
          ? isExplicitUsdInput
            ? convertUsdToNgnEdge(rawCustomPriority)
            : rawCustomPriority
          : 0;
    const rawNewBid = metadata.newBidPrice ?? metadata.new_bid_price ?? metadata.cost_per_impression;
    const baseDaily = Math.max(currentDaily, floorNgn);
    let newBid = isHlAdminPost
      ? 0
      : Math.round((baseDaily + customPriorityNgn / Math.max(1, nextDays)) * 100) / 100;
    if (!isHlAdminPost && customPriorityNgn <= 0 && rawNewBid !== undefined && rawNewBid !== null && Number.isFinite(Number(rawNewBid)) && Number(rawNewBid) > 0) {
      const parsedBid = Number(rawNewBid);
      const normalizedBid = isExplicitUsdInput ? convertUsdToNgnEdge(parsedBid) : parsedBid;
      newBid = Math.max(baseDaily, normalizedBid);
    }
    if (!isHlAdminPost) {
      const maxFundedDailyBid =
        Math.round(
          ((Number(hl.total_cost || 0) + Number(hl.boosted_amount || 0) + Math.max(0, amountPaid) + 1) /
            Math.max(1, nextDays)) *
            100,
        ) / 100;
      if (Number.isFinite(maxFundedDailyBid) && maxFundedDailyBid > 0) {
        newBid = Math.min(newBid, Math.max(baseDaily, maxFundedDailyBid));
      }
    }

    const hlPatch: Record<string, unknown> = {
      ...(metadata.country !== undefined ? { country: metadata.country } : {}),
      ...(metadata.state !== undefined ? { state: metadata.state } : {}),
      ...(metadata.province !== undefined ? { province: metadata.province } : {}),
      ...(metadata.interest
        ? { interest: Array.isArray(metadata.interest) ? metadata.interest[0] : metadata.interest }
        : {}),
    };
    const isBidded = !isHlAdminPost && (Boolean(hl.is_bidded) || newBid > floorNgn + 0.01 || customPriorityNgn > 0);
    let usedAtomicRpc = false;

    if (typeof supabaseAdmin?.rpc === "function") {
      const rpcRes = await supabaseAdmin.rpc("apply_highlight_boost_atomic", {
        p_highlight_id: hlId,
        p_user_email: hlOwner || cleanEmail,
        p_source_table: hlSourceTable,
        p_add_days: addDays,
        p_boost_amount: isHlAdminPost ? 0 : Math.max(0, Number(amountPaid || 0)),
        p_new_bid_price: isHlAdminPost ? 0 : Math.max(0, newBid),
        p_floor_ngn: Math.max(0, floorNgn),
        p_is_bidded: isBidded,
        p_daily_retarget_cap: nextRetargetCap,
        p_is_admin_post: isHlAdminPost,
        p_patch: hlPatch,
        p_reference: boostRef,
      });
      if (!rpcRes?.error) {
        if (rpcRes?.data && rpcRes.data.success === false) {
          return { success: false, error: String(rpcRes.data.error || "Highlight boost failed.") };
        }
        usedAtomicRpc = true;
      } else if (!isMissingRpcFunctionErrorEdge(rpcRes.error, "apply_highlight_boost_atomic")) {
        return { success: false, error: rpcRes.error.message || "Highlight boost RPC failed." };
      }
    }

    if (!usedAtomicRpc) {
      const curExpiry = hl.expires_at
        ? new Date(hl.expires_at).getTime()
        : hl.scheduled_end_at
        ? new Date(hl.scheduled_end_at).getTime()
        : Date.now();
      const baseExpiry = Number.isFinite(curExpiry) ? Math.max(curExpiry, Date.now()) : Date.now();
      const nextExpiry = addDays > 0
        ? new Date(baseExpiry + addDays * 86400 * 1000).toISOString()
        : hl.expires_at || hl.scheduled_end_at || new Date(baseExpiry).toISOString();

      const hlBoostUpdate = {
        bid_price: newBid,
        is_bidded: isBidded,
        daily_retarget_cap: nextRetargetCap,
        ...(isHlAdminPost
          ? { total_cost: 0, boosted_amount: 0 }
          : amountPaid > 0
          ? {
              is_boosted: true,
              boosted_amount: Number((Number(hl.boosted_amount || 0) + amountPaid).toFixed(2)),
              boosted_at: new Date().toISOString(),
            }
          : {}),
        campaign_days: nextDays,
        expires_at: nextExpiry,
        ...(addDays > 0 || hl.scheduled_end_at ? { scheduled_end_at: nextExpiry } : {}),
        ...hlPatch,
        is_admin_post: isHlAdminPost,
      };
      const peerTable = hlSourceTable === "newsactive" ? "news" : "newsactive";
      const { error: updErr } = await supabaseAdmin
        .from(hlSourceTable)
        .update(hlBoostUpdate)
        .eq("id", hlId);
      if (updErr) return { success: false, error: updErr.message };
      try {
        const { error: peerNewsErr } = await supabaseAdmin.from(peerTable).update(hlBoostUpdate).eq("id", hlId);
        if (peerNewsErr) {
          console.error(`boost_highlight peer ${peerTable}.update failed:`, peerNewsErr.message || peerNewsErr, {
            hlId,
          });
        }
      } catch (peerNewsThrow) {
        console.error(`boost_highlight peer ${peerTable}.update failed:`, (peerNewsThrow as Error)?.message || peerNewsThrow, {
          hlId,
        });
      }
    }
    await invalidateActivatedHighlightCacheEdge(hlOwner || cleanEmail, hlId);
    return { success: true, activatedId: hlId, message: "Highlight boosted successfully." };
  }

  return { success: false, error: `Unsupported payment type "${payType}".` };
}
