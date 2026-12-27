import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedEmail } from "@/lib/authHelper";
import supabaseAdmin, { supabaseReadOnly } from "@/lib/utils/dbAdmin";
import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";
import {
  computeAtwTierDetails,
  DEFAULT_ATTENTION_WORTH_SCORE,
} from "@/lib/attentionTierEngine";
import { checkRateLimit } from "@/lib/edgeRateLimit";

export const dynamic = "force-dynamic";

const MAX_REF_CODE_RETRIES = 5;

function applyActiveReferralFilters<T>(query: T, includeStatusNotOptedOut = false): T {
  let q: any = query;
  if (typeof q?.or === "function") {
    q = q.or("is_opted_out.is.null,is_opted_out.eq.false");
    q = q.or("opt_out_status.is.null,opt_out_status.not.in.(accepted,forced)");
    if (includeStatusNotOptedOut) {
      q = q.or("status.is.null,status.neq.opted_out");
    }
  } else if (includeStatusNotOptedOut && typeof q?.neq === "function") {
    q = q.neq("status", "opted_out");
  }
  return q as T;
}

async function ensurePersistedReferralCode(emailLower: string): Promise<string | null> {
  const { generateRandomReferralCode } = await import("@/lib/agent/agentCore");

  for (let attempt = 0; attempt < MAX_REF_CODE_RETRIES; attempt++) {
    const candidate = generateRandomReferralCode();
    const { data: updated, error: updErr } = await supabaseAdmin
      .from("users")
      .update({ referral_code: candidate })
      .eq("email", emailLower)
      .is("referral_code", null)
      .select("referral_code")
      .maybeSingle();

    if (!updErr) {
      if (updated?.referral_code) {
        return String(updated.referral_code);
      }
      // Another concurrent request may have already assigned referral_code
      const { data: reloaded } = await supabaseReadOnly
        .from("users")
        .select("referral_code")
        .eq("email", emailLower)
        .maybeSingle();
      if (reloaded?.referral_code) {
        return String(reloaded.referral_code);
      }
      continue;
    }

    const code = String((updErr as any)?.code || "");
    const msg = String((updErr as any)?.message || "").toLowerCase();
    const isUniqueCollision = code === "23505" || msg.includes("duplicate key") || msg.includes("unique constraint");
    if (!isUniqueCollision) {
      console.error("❌ Failed to persist referral code:", updErr);
      return null;
    }
  }

  console.error(`❌ Exhausted ${MAX_REF_CODE_RETRIES} retries generating unique referral code for ${emailLower}`);
  return null;
}

export async function GET(req: NextRequest) {
  try {
    const email = await getAuthenticatedEmail(req);
    if (!email) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const emailLower = email.toLowerCase().trim();
    const rl = await checkRateLimit(req, {
      limit: 30,
      windowSeconds: 60,
      identifier: emailLower,
      identifierPrefix: "referrals_get",
    });
    if (!rl.allowed && rl.response) {
      return rl.response;
    }

    // 1. Fetch user referral stats (including attention_worth_score & exemption flags)
    const { data: user, error: uErr } = await supabaseReadOnly
      .from("users")
      .select("referral_code, monetization_clicks, atw_tier, attention_worth_score, is_affiliate, is_career")
      .eq("email", emailLower)
      .maybeSingle();

    if (uErr || !user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    // Auto-generate referral code if missing with 23505 unique collision retry
    let refCode: string | null = user.referral_code || null;
    if (!refCode) {
      refCode = await ensurePersistedReferralCode(emailLower);
    }

    // 2. Fetch bounded referral list + exact head-count aggregates so totals never truncate at 100 rows
    const listQuery = supabaseReadOnly
      .from("referrals")
      .select("id, status, opt_out_status, is_opted_out, interactions_count, created_at, qualified_at")
      .eq("referrer_email", emailLower)
      .order("created_at", { ascending: false })
      .limit(100);

    const totalCountQuery = applyActiveReferralFilters(
      supabaseReadOnly
        .from("referrals")
        .select("id", { count: "exact", head: true })
        .eq("referrer_email", emailLower),
      true
    );
    const qualifiedCountQuery = applyActiveReferralFilters(
      supabaseReadOnly
        .from("referrals")
        .select("id", { count: "exact", head: true })
        .eq("referrer_email", emailLower)
        .eq("status", "qualified")
    );
    const pendingCountQuery = applyActiveReferralFilters(
      supabaseReadOnly
        .from("referrals")
        .select("id", { count: "exact", head: true })
        .eq("referrer_email", emailLower)
        .eq("status", "pending")
    );

    const [listRes, totalRes, qualifiedRes, pendingRes] = await Promise.all([
      listQuery,
      totalCountQuery,
      qualifiedCountQuery,
      pendingCountQuery,
    ]);

    const activeReferrals = (listRes?.data || []).filter((r: any) => {
      const status = String(r?.status || "").toLowerCase().trim();
      const optOut = String(r?.opt_out_status || "").toLowerCase().trim();
      return (
        r?.is_opted_out !== true &&
        status !== "opted_out" &&
        optOut !== "accepted" &&
        optOut !== "forced"
      );
    });

    const sanitizedReferrals = activeReferrals.map((r: any) => ({
      id: r.id,
      status: r.status,
      interactions_count: r.interactions_count ?? 0,
      created_at: r.created_at,
      qualified_at: r.qualified_at ?? null,
    }));

    const qualifiedFallback = sanitizedReferrals.filter(
      (r) => String(r.status || "").toLowerCase() === "qualified"
    ).length;
    const pendingFallback = sanitizedReferrals.filter(
      (r) => String(r.status || "").toLowerCase() === "pending"
    ).length;

    const totalInvites =
      !totalRes?.error && typeof totalRes?.count === "number"
        ? totalRes.count
        : sanitizedReferrals.length;
    const qualifiedCount =
      !qualifiedRes?.error && typeof qualifiedRes?.count === "number"
        ? qualifiedRes.count
        : qualifiedFallback;
    const pendingCount =
      !pendingRes?.error && typeof pendingRes?.count === "number"
        ? pendingRes.count
        : pendingFallback;

    const clicksCount = Math.max(0, Number(user.monetization_clicks ?? 0));
    const isExempt = isExemptFromBarriersAndInactivity(emailLower, user as any);
    const attentionWorthScore = Number(
      user.attention_worth_score ?? DEFAULT_ATTENTION_WORTH_SCORE
    );
    const tierDetails = computeAtwTierDetails(
      clicksCount,
      user.atw_tier,
      isExempt,
      attentionWorthScore
    );

    return NextResponse.json({
      success: true,
      referralCode: refCode,
      referralLink: refCode ? `https://paayh.com/?ref=${refCode}` : null,
      qualifiedCount,
      pendingCount,
      totalInvites,
      atwTier: tierDetails.tierCode,
      atwLevel: tierDetails.level,
      holdingLimit: tierDetails.isUnlimited ? null : tierDetails.holdingCap,
      effectiveClicks: tierDetails.effectiveClicks,
      ratingBonusClicks: tierDetails.ratingBonusClicks,
      attentionWorthScore,
      referrals: sanitizedReferrals,
    });
  } catch (err: any) {
    console.error("❌ Error in GET /api/referrals:", err);
    return NextResponse.json({ error: "Try again later" }, { status: 500 });
  }
}
