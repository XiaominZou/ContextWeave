import type { ContextDecisionV1 } from "./context-decision";

export type ContextOperationActionV1 =
  | "native"
  | "drop-only"
  | "canvas-only"
  | "inject"
  | "replace-inject"
  | "rollback-native";

export interface ContextOperationPlanInputV1 {
  decision: ContextDecisionV1;
  desiredMode: "native" | "inject" | "replace";
  replaceBehavior?: string;
  loadingPolicyMode?: string;
  messageTokenEstimate?: number;
  selectedTokenEstimate?: number;
  injectedTokenEstimate?: number;
  plannedNativeSavings?: number;
  plannedNetSavings?: number;
  unsafeDropCount?: number;
  coverageGateRestoredCount?: number;
  coverageGateBlockedCount?: number;
  evidenceDensity?: number;
  priorCallCount?: number;
  tokenBudget?: number;
  adaptiveRollbackActive?: boolean;
  recentWriteCount?: number;
  recentErrorCount?: number;
  minInjectNetSavings?: number;
  selectedRuntimeMessageRefs?: string[];
  injectionBudget?: number;
  previousSourceRefs?: string[];
  sourceTokenEstimates?: Record<string, number>;
}

export interface ContextOperationPlanV1 {
  version: "1";
  id: string;
  decisionId: string;
  action: ContextOperationActionV1;
  selectedSourceRefs: string[];
  runtimeKeepMessageRefs: string[];
  injectionBudget: number;
  canvasMode: "none" | "compact" | "active";
  risk: number;
  expectedValue: number;
  tokenDeltaEstimate: number;
  reason: string;
  scores: {
    tokenPressure: number;
    evidenceDensity: number;
    plannedNativeSavings: number;
    plannedNetSavings: number;
    unsafeDropCount: number;
    coverageGateRestoredCount: number;
    coverageGateBlockedCount: number;
    noveltyPressure: number;
    noveltyCount: number;
    duplicateCount: number;
    estimatedSourceCost: number;
    highValueSourceCount: number;
    valueCostRatio: number;
  };
}

export function buildContextOperationPlan(input: ContextOperationPlanInputV1): ContextOperationPlanV1 {
  const selectedSourceRefs = input.decision.selectedSources.map((source) => source.sourceRef).filter(Boolean);
  const messageTokenEstimate = positive(input.messageTokenEstimate);
  const selectedTokenEstimate = positive(input.selectedTokenEstimate);
  const injectedTokenEstimate = positive(input.injectedTokenEstimate);
  const plannedNativeSavings = Number.isFinite(input.plannedNativeSavings)
    ? Number(input.plannedNativeSavings)
    : Math.max(0, messageTokenEstimate - selectedTokenEstimate);
  const plannedNetSavings = Number.isFinite(input.plannedNetSavings)
    ? Number(input.plannedNetSavings)
    : messageTokenEstimate > 0
      ? messageTokenEstimate - selectedTokenEstimate - injectedTokenEstimate
      : input.decision.tokenDeltaEstimate;
  const unsafeDropCount = positive(input.unsafeDropCount);
  const coverageGateBlockedCount = positive(input.coverageGateBlockedCount);
  const coverageGateRestoredCount = positive(input.coverageGateRestoredCount);
  const evidenceDensity = positive(input.evidenceDensity) || selectedSourceRefs.length;
  const tokenBudget = positive(input.tokenBudget) || Math.max(1, messageTokenEstimate);
  const tokenPressure = messageTokenEstimate / Math.max(1, tokenBudget);
  const minInjectNetSavings = positive(input.minInjectNetSavings) || dynamicInjectSavings(messageTokenEstimate);
  const previousSourceRefs = new Set(input.previousSourceRefs ?? []);
  const noveltyCount = selectedSourceRefs.filter((ref) => !previousSourceRefs.has(ref)).length;
  const duplicateCount = Math.max(0, selectedSourceRefs.length - noveltyCount);
  const estimatedSourceCost = selectedSourceRefs.reduce((sum, ref) => sum + positive(input.sourceTokenEstimates?.[ref]), 0);
  const highValueSourceCount = input.decision.selectedSources.filter((source) => source.confidence >= 0.75).length;
  const noveltyPressure = selectedSourceRefs.length ? noveltyCount / selectedSourceRefs.length : 0;
  const valueCostRatio = estimatedSourceCost > 0
    ? (highValueSourceCount + noveltyCount) / estimatedSourceCost
    : highValueSourceCount + noveltyCount;

  const scores = {
    tokenPressure: round(tokenPressure),
    evidenceDensity,
    plannedNativeSavings,
    plannedNetSavings,
    unsafeDropCount,
    coverageGateRestoredCount,
    coverageGateBlockedCount,
    noveltyPressure: round(noveltyPressure),
    noveltyCount,
    duplicateCount,
    estimatedSourceCost,
    highValueSourceCount,
    valueCostRatio: round(valueCostRatio),
  };

  let action: ContextOperationActionV1 = "native";
  let reason = "native prompt remains the lowest-risk context operation";
  let canvasMode: ContextOperationPlanV1["canvasMode"] = "none";

  if (input.adaptiveRollbackActive) {
    action = "rollback-native";
    reason = "adaptive rollback is active; preserve native prompt to prevent unstable context pruning";
  } else if (input.decision.action === "observe" || input.decision.risk >= 0.9) {
    action = "native";
    reason = input.decision.reason || "context decision requested observation without prompt mutation";
  } else if (
    input.replaceBehavior !== "force"
    && input.loadingPolicyMode !== "emergency-compress"
    && (unsafeDropCount > 0 || coverageGateBlockedCount > 0)
  ) {
    action = "native";
    reason = "native prompt preserved because proposed drops are unsafe or coverage restoration was blocked";
  } else if (input.desiredMode === "inject") {
    if (selectedSourceRefs.length === 0 || input.decision.expectedValue < -0.1) {
      action = "native";
      reason = "inject skipped because selected context has low expected value";
    } else if (noveltyCount === 0 && duplicateCount > 0 && input.decision.risk < 0.7) {
      action = "canvas-only";
      canvasMode = "compact";
      reason = "inject reduced to compact canvas because selected sources were already injected";
    } else if (evidenceDensity <= 2 && input.priorCallCount !== undefined && input.priorCallCount <= 1) {
      action = "canvas-only";
      canvasMode = "compact";
      reason = "early low-pressure turn uses compact canvas without extra evidence injection";
    } else {
      action = "inject";
      canvasMode = "compact";
      reason = "inject selected compact task state and new decision-approved evidence";
    }
  } else if (input.desiredMode === "replace") {
    if (plannedNativeSavings <= 0) {
      action = "native";
      reason = "non-positive net token savings; preserving native prompt";
    } else if (plannedNetSavings <= 0) {
      action = "drop-only";
      canvasMode = "compact";
      reason = "drop-only selected because injected context is not token-positive";
    } else if (plannedNetSavings < minInjectNetSavings) {
      action = "drop-only";
      canvasMode = "compact";
      reason = "drop-only selected because injected net savings are marginal";
    } else if (tokenPressure >= 0.45 || evidenceDensity >= 3) {
      action = "replace-inject";
      canvasMode = "active";
      reason = "replace with injected platform context has positive value under context pressure or dense evidence";
    } else {
      action = "drop-only";
      canvasMode = "compact";
      reason = "drop-only selected for low-pressure replace call";
    }
  }

  return {
    version: "1",
    id: `cop_${hashStable(`${input.decision.id}:${action}:${plannedNetSavings}:${unsafeDropCount}`)}`,
    decisionId: input.decision.id,
    action,
    selectedSourceRefs,
    runtimeKeepMessageRefs: input.selectedRuntimeMessageRefs ?? [],
    injectionBudget: Math.max(0, Math.floor(input.injectionBudget ?? 0)),
    canvasMode,
    risk: input.decision.risk,
    expectedValue: input.decision.expectedValue,
    tokenDeltaEstimate: input.decision.tokenDeltaEstimate,
    reason,
    scores,
  };
}

function dynamicInjectSavings(messageTokenEstimate: number): number {
  return Math.max(128, Math.min(1600, Math.round(Math.max(1, messageTokenEstimate) * 0.06)));
}

function positive(value: unknown): number {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : 0;
}

function round(value: number): number {
  return Number(value.toFixed(3));
}

function hashStable(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
