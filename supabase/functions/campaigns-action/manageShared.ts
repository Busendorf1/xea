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
  const [{ data: tomb }, { data: user }] = await Promise.all([
    supabase.from("deactivated_users").select("email").eq("email", cleanEmail).maybeSingle(),
    supabase
      .from("users")
      .select("ad_account_status, suspended_until")
      .eq("email", cleanEmail)
      .maybeSingle(),
  ]);
  if (tomb || user?.ad_account_status === "deactivated") {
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
  });

  if (isAdmin && body?.includeInternalMetrics === true) {
    return jsonResponse(capacity, 200);
  }

  return jsonResponse(toPublicEdgeCapacityResponse(capacity), 200);
}
