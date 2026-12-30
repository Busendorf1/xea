import {
  assessAdDeliveryCapacityEdge,
  toPublicEdgeCapacityResponse,
} from "../_shared/adCapacity.ts";
import { isAdminEmail, jsonResponse } from "../_shared/cors.ts";

export async function ensureActiveAdvertiser(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const fetchActiveTomb = async () => {
    const res = await supabase
      .from("deactivated_users")
      .select("email, reason, rejoined_at")
      .eq("email", cleanEmail)
      .maybeSingle();
    if (
      res?.error &&
      (String(res.error.code || "") === "42703" ||
        String(res.error.code || "") === "PGRST204" ||
        String(res.error.message || "").toLowerCase().includes("rejoined_at"))
    ) {
      return await supabase
        .from("deactivated_users")
        .select("email, reason")
        .eq("email", cleanEmail)
        .maybeSingle();
    }
    return res;
  };
  const [{ data: tomb }, { data: user }] = await Promise.all([
    fetchActiveTomb(),
    supabase
      .from("users")
      .select("ad_account_status, suspended_until")
      .eq("email", cleanEmail)
      .maybeSingle(),
  ]);
  const tombReason = String(tomb?.reason || "").toLowerCase().trim();
  const tombActive =
    Boolean(tomb) &&
    (tombReason === "admin_perm_banned" ||
      tombReason === "perm_banned" ||
      tombReason === "banned" ||
      tomb.rejoined_at === null ||
      tomb.rejoined_at === undefined ||
      tomb.rejoined_at === "");
  if (tombActive || user?.ad_account_status === "deactivated") {
    return { ok: false, status: 403, error: "This account is deactivated." };
  }
  if (user?.ad_account_status === "banned" || user?.ad_account_status === "perm_banned") {
    return { ok: false, status: 403, error: "Your ad account is permanently restricted." };
  }
  if (user?.suspended_until && new Date(user.suspended_until).getTime() > Date.now()) {
    return { ok: false, status: 403, error: "Your account is temporarily suspended." };
  }
  return { ok: true };
}

export async function handleCheckCapacity(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const isAdmin = isAdminEmail(cleanEmail);
  if (isAdmin && body?.bypassForAdmin === true) {
    return jsonResponse({
      telemetryAvailable: true,
      allowed: true,
      canPublish: true,
      availability: "available",
      status: "available",
      suggestBroadenTarget: false,
      suggestIncreaseFrequency: false,
      message: "Admin delivery capacity verified.",
    });
  }

  const targetPayload = (body?.adData as Record<string, unknown>) || body || {};
  const capacity = await assessAdDeliveryCapacityEdge(supabase, {
    requestedImpressions: Number(targetPayload.impressions ?? targetPayload.requestedImpressions ?? 0),
    userFrequencyCap: (targetPayload.userFrequencyCap ?? targetPayload.user_frequency_cap ?? 1) as number | string,
    campaignDays: (targetPayload.campaignDays ?? targetPayload.campaign_days ?? 1) as number | string,
    targetingAll: Boolean(targetPayload.targetingAll ?? targetPayload.targeting_all),
    country: (targetPayload.country as string | string[] | null) ?? null,
    state: (targetPayload.state as string | string[] | null) ?? null,
    province: (targetPayload.province as string | string[] | null) ?? null,
    gender: (targetPayload.gender as string | string[] | null) ?? null,
    ageRange: (targetPayload.ageRange ?? targetPayload.age_range ?? null) as number[] | string[] | string | null,
    employmentStatus: (targetPayload.employmentStatus ?? targetPayload.employment_status ?? null) as string | string[] | null,
    industry: (targetPayload.industry as string[] | string | null) ?? null,
    interest: (targetPayload.interest as string[] | string | null) ?? null,
    lifestyle: (targetPayload.lifestyle as string[] | string | null) ?? null,
    behavior: (targetPayload.behavior as string[] | string | null) ?? null,
    personality: (targetPayload.personality as string[] | string | null) ?? null,
    advertiserEmail: cleanEmail,
    unmonetizedOnly: Boolean(targetPayload.unmonetizedOnly ?? targetPayload.unmonetized_only),
  });

  if (isAdmin && body?.includeInternalMetrics === true) {
    return jsonResponse(capacity, 200);
  }

  return jsonResponse(toPublicEdgeCapacityResponse(capacity), 200);
}

export async function checkCampaignQueueLimitEdge(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  cleanEmail: string,
  kind: "ad" | "highlight",
): Promise<{ ok: boolean; error?: string }> {
  if (isAdminEmail(cleanEmail)) return { ok: true };
  const table = kind === "highlight" ? "news" : "adds";
  const selectCols = kind === "highlight" ? "id, admin_statement" : "id, admin_statement, completed_at";
  const { data: rows, error } = await supabase
    .from(table)
    .select(selectCols)
    .eq("user_email", cleanEmail);

  if (error || !Array.isArray(rows)) return { ok: true };

  const nowMs = Date.now();
  const activeRows = rows.filter((r: Record<string, unknown>) => {
    if (r?.completed_at) return false;
    const stmt = typeof r?.admin_statement === "string" ? r.admin_statement : "";
    if (stmt.startsWith("APPROVED:")) {
      const tsPart = stmt.split("APPROVED:")[1]?.trim();
      if (tsPart) {
        const ms = new Date(tsPart).getTime();
        if (!isNaN(ms) && nowMs - ms > 72 * 60 * 60 * 1000) return false;
      }
    }
    return true;
  });

  const approvedUnpaidCount = activeRows.filter(
    (r: Record<string, unknown>) =>
      typeof r?.admin_statement === "string" && r.admin_statement.startsWith("APPROVED:"),
  ).length;
  const inReviewCount = activeRows.length - approvedUnpaidCount;
  const nounPlural = kind === "highlight" ? "highlights" : "ads";

  if (approvedUnpaidCount >= 2) {
    return {
      ok: false,
      error: `You have 2 approved ${nounPlural} awaiting payment. Pay or delete one in My Ads before submitting another.`,
    };
  }
  if (inReviewCount >= 3 || activeRows.length >= 3) {
    return {
      ok: false,
      error: `Max 3 ${nounPlural} in review reached. Wait for review or delete one in My Ads.`,
    };
  }
  return { ok: true };
}
