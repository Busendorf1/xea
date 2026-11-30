import { describe, it, expect } from "vitest";
import {
  MONETIZATION_REQUIRED_CLICKS,
  CLICKS_PER_ATW_STEP,
  MAX_ATW_LEVEL,
  DEFAULT_ATTENTION_WORTH_SCORE,
  computeAtwTierDetails,
  computeRatingBonusClicks,
  getAtwBalanceLimit,
} from "../attentionTierEngine";
import { isExemptFromBarriersAndInactivity } from "../adminHelper";

describe("Monetization Click Progress & Real ATW Engine Integration", () => {
  it("computes real monetization thresholds and ATW tier progression from attentionTierEngine", () => {
    expect(MONETIZATION_REQUIRED_CLICKS).toBe(500);
    expect(CLICKS_PER_ATW_STEP).toBe(500);
    expect(MAX_ATW_LEVEL).toBe(14);

    const zero = computeAtwTierDetails(0, null, false, DEFAULT_ATTENTION_WORTH_SCORE);
    expect(zero.clicksRemaining).toBe(500);
    expect(zero.tierCode).toBe("ATW1");
    expect(zero.holdingCap).toBe(30000);

    const mid = computeAtwTierDetails(181, null, false, DEFAULT_ATTENTION_WORTH_SCORE);
    expect(mid.clicksRemaining).toBe(319);
    expect(mid.effectiveClicks).toBe(181);

    const threshold = computeAtwTierDetails(500, null, false, DEFAULT_ATTENTION_WORTH_SCORE);
    expect(threshold.tierCode).toBe("ATW1");
    expect(threshold.holdingCap).toBe(30000);
    expect(threshold.effectiveClicks).toBe(500);

    const tier2 = computeAtwTierDetails(1000, "ATW1", false, DEFAULT_ATTENTION_WORTH_SCORE);
    expect(tier2.tierCode).toBe("ATW2");
    expect(tier2.holdingCap).toBe(60000);
  });

  it("incorporates verified attention-worth star rating bonus clicks and caps at ATW14", () => {
    expect(computeRatingBonusClicks(DEFAULT_ATTENTION_WORTH_SCORE)).toBe(0);
    const highScoreBonus = computeRatingBonusClicks(0.95);
    expect(highScoreBonus).toBeGreaterThan(0);

    const boosted = computeAtwTierDetails(500, null, false, 0.95);
    expect(boosted.effectiveClicks).toBe(500 + highScoreBonus);
    expect(boosted.ratingBonusClicks).toBe(highScoreBonus);

    const capped = computeAtwTierDetails(50_000, "ATW14", false, 1.0);
    expect(capped.tierCode).toBe("ATW14");
    expect(capped.isMaxTier).toBe(true);
    expect(capped.holdingCap).toBe(420000);
    expect(getAtwBalanceLimit("ATW14", false)).toBe(420000);
    expect(getAtwBalanceLimit("ATW1", true)).toBe(Infinity);
  });

  it("recognizes exempt accounts cleanly without bypassing normal viewers", () => {
    const prevAdmins = process.env.ADMIN_EMAILS;
    process.env.ADMIN_EMAILS = "ops@paayh.com";
    try {
      expect(isExemptFromBarriersAndInactivity("ops@paayh.com", null)).toBe(true);
      expect(isExemptFromBarriersAndInactivity("viewer@example.com", { is_career: false })).toBe(false);

      const exemptTier = computeAtwTierDetails(0, null, true, DEFAULT_ATTENTION_WORTH_SCORE);
      expect(exemptTier.isUnlimited).toBe(true);
      expect(exemptTier.holdingCap).toBe(Infinity);
    } finally {
      if (prevAdmins === undefined) delete process.env.ADMIN_EMAILS;
      else process.env.ADMIN_EMAILS = prevAdmins;
    }
  });
});
