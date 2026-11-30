import { isExemptFromBarriersAndInactivity } from "@/lib/adminHelper";

export function isMonetizedFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    return (
      normalized === "true" ||
      normalized === "yes" ||
      normalized === "1" ||
      normalized === "t"
    );
  }
  return false;
}

export function computeEffectiveMonetizationStatus(input: {
  email?: string | null;
  monetized?: unknown;
  monetization_clicks?: number | string | null;
  ratingBonusClicks?: number | string | null;
  has_cancelled_monetization?: unknown;
  is_career?: unknown;
  is_affiliate?: unknown;
  affiliate_role?: string | null;
  isExempt?: boolean;
}): {
  isExempt: boolean;
  hasCancelled: boolean;
  dbMonetized: boolean;
  effectiveClicks: number;
  isMonetized: boolean;
} {
  const hasCancelled = Boolean(input.has_cancelled_monetization);
  const isExempt =
    input.isExempt !== undefined
      ? Boolean(input.isExempt)
      : isExemptFromBarriersAndInactivity(input.email || "", {
          is_career: Boolean(input.is_career),
          is_affiliate: Boolean(input.is_affiliate),
          affiliate_role: input.affiliate_role ?? null,
        });
  const dbMonetized = isMonetizedFlag(input.monetized);
  const baseClicks = Math.max(0, Number(input.monetization_clicks || 0));
  const bonusClicks = Math.max(0, Number(input.ratingBonusClicks || 0));
  const effectiveClicks = baseClicks + bonusClicks;

  const isMonetized =
    !hasCancelled && (isExempt || dbMonetized || effectiveClicks >= 500);

  return {
    isExempt,
    hasCancelled,
    dbMonetized,
    effectiveClicks,
    isMonetized,
  };
}
