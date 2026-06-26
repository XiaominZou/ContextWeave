export type AdaptiveEarlyProfileV1 =
  | "native-observe"
  | "anchor-only"
  | "drop-only"
  | "evidence-pack"
  | "runtime-bypass";

export interface AdaptiveEarlyProfileSelectorInputV1 {
  replaceBehavior?: string;
  messageTokenEstimate: number;
  tokenBudget: number;
  priorCallCount?: number;
  recentReadCount?: number;
  recentSearchCount?: number;
  recentWriteCount?: number;
  recentErrorCount?: number;
  totalWriteLikeCount?: number;
  plannedNativeSavings?: number;
  plannedNetSavings?: number;
  coveredDroppedTokens?: number;
  coverageRatio?: number;
  evidenceDensity?: number;
  unsafeDropCount?: number;
  restoredCount?: number;
  blockedCount?: number;
  injectedTokenEstimate?: number;
  progressHintCount?: number;
  positiveNetSelectionCount?: number;
  nonMutatingSelectionCount?: number;
  recentSelectionCount?: number;
  largeToolResultCount?: number;
  largeToolResultTokenEstimate?: number;
}

export interface AdaptiveEarlyProfileDecisionV1 {
  version: "1";
  profile: AdaptiveEarlyProfileV1;
  shouldAssemblePlatformContext: boolean;
  canDropNativeMessages: boolean;
  canInjectPlatformContext: boolean;
  reason: string;
  scores: {
    tokenPressure: number;
    evidenceDensity: number;
    plannedNativeSavings: number;
    plannedNetSavings: number;
    coverageRatio: number;
    coveredDroppedTokens: number;
    loopRisk: number;
    continuityRisk: number;
    safetyRisk: number;
    expectedTrajectoryCost: number;
    expectedNetValue: number;
  };
}

export function selectAdaptiveEarlyProfile(input: AdaptiveEarlyProfileSelectorInputV1): AdaptiveEarlyProfileDecisionV1 {
  const tokenBudget = positive(input.tokenBudget) || 12_000;
  const messageTokenEstimate = positive(input.messageTokenEstimate);
  const tokenPressure = messageTokenEstimate / Math.max(1, tokenBudget);
  const priorCallCount = positive(input.priorCallCount);
  const recentReads = positive(input.recentReadCount);
  const recentSearches = positive(input.recentSearchCount);
  const recentWrites = positive(input.recentWriteCount);
  const recentErrors = positive(input.recentErrorCount);
  const totalWrites = positive(input.totalWriteLikeCount);
  const plannedNativeSavings = positive(input.plannedNativeSavings);
  const plannedNetSavings = finite(input.plannedNetSavings)
    ? Number(input.plannedNetSavings)
    : plannedNativeSavings - positive(input.injectedTokenEstimate);
  const evidenceDensity = positive(input.evidenceDensity);
  const coverageRatio = clamp01(numberOrZero(input.coverageRatio));
  const coveredDroppedTokens = positive(input.coveredDroppedTokens);
  const unsafeDropCount = positive(input.unsafeDropCount);
  const restoredCount = positive(input.restoredCount);
  const blockedCount = positive(input.blockedCount);
  const recentSelectionCount = positive(input.recentSelectionCount);
  const nonMutatingSelectionCount = positive(input.nonMutatingSelectionCount);
  const positiveNetSelectionCount = positive(input.positiveNetSelectionCount);
  const largeToolResultCount = positive(input.largeToolResultCount);
  const largeToolResultTokenEstimate = positive(input.largeToolResultTokenEstimate);
  const readSearchCount = recentReads + recentSearches;
  const dynamicInjectSavings = Math.max(160, Math.min(1_800, Math.round(Math.max(1, messageTokenEstimate) * 0.065)));
  const largeToolResultRisk = clamp01(
    (largeToolResultCount >= 1 && positiveNetSelectionCount === 0 ? 0.22 : 0)
    + (largeToolResultTokenEstimate >= Math.max(4_000, Math.round(messageTokenEstimate * 0.8)) ? 0.22 : 0)
    + (largeToolResultCount >= 3 ? 0.12 : 0),
  );
  const loopRisk = clamp01(
    (readSearchCount >= 8 && recentWrites === 0 ? 0.45 : 0)
    + (recentSelectionCount >= 3 && nonMutatingSelectionCount >= Math.max(2, recentSelectionCount - 1) && positiveNetSelectionCount === 0 ? 0.35 : 0)
    + (positive(input.progressHintCount) >= 2 ? 0.2 : 0)
    + (recentErrors >= 3 ? 0.15 : 0)
    + largeToolResultRisk,
  );
  const preEditExploration = totalWrites === 0 && readSearchCount >= 3;
  const postWriteConvergence = totalWrites > 0 && recentErrors === 0 && (recentWrites > 0 || tokenPressure < 1.1);
  const continuityRisk = clamp01(
    (preEditExploration && tokenPressure < 1.2 ? 0.45 : 0)
    + (postWriteConvergence ? 0.35 : 0)
    + (priorCallCount <= 2 && tokenPressure < 0.65 ? 0.2 : 0),
  );
  const safetyRisk = clamp01(
    unsafeDropCount * 0.28
    + blockedCount * 0.22
    + Math.min(0.2, restoredCount * 0.04),
  );
  const expectedTrajectoryCost = Math.round(messageTokenEstimate * (loopRisk * 0.12 + continuityRisk * 0.08 + safetyRisk * 0.1));
  const expectedNetValue = Math.round(plannedNetSavings - expectedTrajectoryCost);
  const scores = {
    tokenPressure: round(tokenPressure),
    evidenceDensity,
    plannedNativeSavings,
    plannedNetSavings: Math.round(plannedNetSavings),
    coverageRatio: round(coverageRatio),
    coveredDroppedTokens,
    loopRisk: round(loopRisk),
    continuityRisk: round(continuityRisk),
    safetyRisk: round(safetyRisk),
    expectedTrajectoryCost,
    expectedNetValue,
  };

  if (input.replaceBehavior !== "adaptive") {
    return decision("evidence-pack", true, true, true, "non-adaptive replace behavior keeps existing assembly policy", scores);
  }

  if (safetyRisk >= 0.45) {
    return decision("native-observe", false, false, false, "early selector preserved native prompt because coverage safety risk is high", scores);
  }

  if (postWriteConvergence && expectedNetValue < dynamicInjectSavings) {
    return decision("native-observe", false, false, false, "early selector preserved native prompt during post-write convergence with unproven platform value", scores);
  }

  if (
    recentSelectionCount >= 2
    && nonMutatingSelectionCount >= recentSelectionCount
    && positiveNetSelectionCount === 0
    && plannedNetSavings < dynamicInjectSavings
    && (loopRisk >= 0.45 || largeToolResultRisk >= 0.22)
  ) {
    return decision("runtime-bypass", false, false, false, "early selector bypassed platform after early non-mutating low-yield adaptive decisions", scores);
  }

  if (
    tokenPressure < 0.75
    && plannedNativeSavings < Math.max(768, Math.round(messageTokenEstimate * 0.04))
    && evidenceDensity < 3
  ) {
    return decision("native-observe", false, false, false, "early selector preserved native prompt for low-pressure low-yield context", scores);
  }

  if (continuityRisk >= 0.45 && tokenPressure < 1.2 && expectedNetValue < dynamicInjectSavings) {
    return decision("native-observe", false, false, false, "early selector preserved native prompt to avoid exploration or post-write continuity drift", scores);
  }

  if (loopRisk >= 0.65 && positiveNetSelectionCount === 0 && recentSelectionCount >= 3) {
    return decision("runtime-bypass", false, false, false, "early selector bypassed platform after repeated non-mutating low-yield adaptive decisions", scores);
  }

  if (
    plannedNativeSavings > 0
    && plannedNetSavings < dynamicInjectSavings
    && coveredDroppedTokens >= Math.max(512, Math.round(messageTokenEstimate * 0.05))
    && coverageRatio >= 0.08
    && safetyRisk < 0.35
  ) {
    return decision("drop-only", false, true, false, "early selector chose drop-only because covered native drops are useful and injection value is not proven", scores);
  }

  if (
    tokenPressure >= 0.9
    && expectedNetValue >= dynamicInjectSavings
    && evidenceDensity >= 3
    && coverageRatio >= 0.06
    && loopRisk < 0.65
    && continuityRisk < 0.65
  ) {
    return decision("evidence-pack", true, true, true, "early selector allowed evidence-pack under high pressure with positive trajectory-adjusted value", scores);
  }

  if (priorCallCount >= 2 && tokenPressure >= 0.65 && evidenceDensity >= 1) {
    return decision("anchor-only", true, false, true, "early selector allowed only a compact anchor because full replacement value is not proven", scores);
  }

  return decision("native-observe", false, false, false, "early selector defaulted to native observation until platform value is proven", scores);
}

function decision(
  profile: AdaptiveEarlyProfileV1,
  shouldAssemblePlatformContext: boolean,
  canDropNativeMessages: boolean,
  canInjectPlatformContext: boolean,
  reason: string,
  scores: AdaptiveEarlyProfileDecisionV1["scores"],
): AdaptiveEarlyProfileDecisionV1 {
  return {
    version: "1",
    profile,
    shouldAssemblePlatformContext,
    canDropNativeMessages,
    canInjectPlatformContext,
    reason,
    scores,
  };
}

function positive(value: unknown): number {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : 0;
}

function numberOrZero(value: unknown): number {
  return Number.isFinite(value) ? Number(value) : 0;
}

function finite(value: unknown): boolean {
  return Number.isFinite(value);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function round(value: number): number {
  return Number(value.toFixed(3));
}
