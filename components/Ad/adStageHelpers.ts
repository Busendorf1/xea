export const COMPOSER_STAGES = [
  "Objective & Audience",
  "Budget & Schedule",
  "Creative & Actions",
  "Review & Submit",
] as const;

export type ComposerStageIndex = 0 | 1 | 2 | 3;

/**
 * Maps persisted legacy draft step indices (0..5) onto the unified 4-stage Studio Composer
 * so existing localStorage drafts and tests using useAdFormDraftAndEdit keep full compatibility.
 */
export function legacyStepToStage(rawStep: number): ComposerStageIndex {
  if (!Number.isFinite(rawStep) || rawStep <= 1) return 0;
  if (rawStep === 2) return 1;
  if (rawStep === 3) return 2;
  return 3;
}

export function stageToLegacyStep(stage: number): number {
  if (stage <= 0) return 0;
  if (stage === 1) return 2;
  if (stage === 2) return 3;
  return 5;
}

export const ATTENTION_SLIDER_MAX_POS = 1000;
export const ATTENTION_SLIDER_MAX_VALUE = 500_000;
export const ATTENTION_PRESETS: readonly number[] = [
  100,
  250,
  1_000,
  5_000,
  10_000,
  25_000,
  50_000,
  100_000,
];

const ATTENTION_ANCHORS: ReadonlyArray<readonly [number, number]> = [
  [0, 100],
  [200, 1_000],
  [400, 5_000],
  [600, 25_000],
  [800, 100_000],
  [1_000, ATTENTION_SLIDER_MAX_VALUE],
];

/**
 * Maps slider position [0..1000] to target attentions [100..500,000] with smooth
 * rounding so small and large budgets are equally effortless to dial in.
 */
export function sliderPosToAttentions(pos: number): number {
  const clamped = Math.max(0, Math.min(ATTENTION_SLIDER_MAX_POS, Number(pos) || 0));
  for (let i = 0; i < ATTENTION_ANCHORS.length - 1; i++) {
    const [p0, v0] = ATTENTION_ANCHORS[i];
    const [p1, v1] = ATTENTION_ANCHORS[i + 1];
    if (clamped <= p1) {
      const t = (clamped - p0) / (p1 - p0);
      const raw = v0 + t * (v1 - v0);
      const step = raw < 1_000 ? 10 : raw < 10_000 ? 100 : raw < 100_000 ? 500 : 2_500;
      return Math.max(100, Math.min(ATTENTION_SLIDER_MAX_VALUE, Math.round(raw / step) * step));
    }
  }
  return ATTENTION_SLIDER_MAX_VALUE;
}

/**
 * Inverse mapping from target attentions to [0..1000]. Values above 500,000 stay
 * pinned cleanly at 1000 instead of silently snapping back down to 10,000.
 */
export function attentionsToSliderPos(attentions: number): number {
  const clamped = Math.max(
    100,
    Math.min(ATTENTION_SLIDER_MAX_VALUE, Math.round(Number(attentions) || 100))
  );
  for (let i = 0; i < ATTENTION_ANCHORS.length - 1; i++) {
    const [p0, v0] = ATTENTION_ANCHORS[i];
    const [p1, v1] = ATTENTION_ANCHORS[i + 1];
    if (clamped <= v1) {
      const t = (clamped - v0) / (v1 - v0);
      return Math.round(p0 + t * (p1 - p0));
    }
  }
  return ATTENTION_SLIDER_MAX_POS;
}

export function formatRelativeDraftAge(updatedAtMs: number | null, nowMs: number = Date.now()): string {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs)) return "Autosaved";
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  if (diffSec < 10) return "Saved just now";
  if (diffSec < 60) return `Saved ${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Saved ${diffMin}m ago`;
  return "Draft saved";
}
