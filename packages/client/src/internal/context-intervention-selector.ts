import type { ContextOperationPlanV1 } from "./context-policy";

export type ContextInterventionActionV1 =
  | "native-bypass"
  | "observe-only"
  | "minimal-anchor"
  | "drop-only"
  | "compact-canvas"
  | "replace-inject"
  | "progress-hint";

export interface ContextInterventionSelectorInputV1 {
  operationPlan: Pick<ContextOperationPlanV1, "action" | "reason" | "scores" | "risk" | "expectedValue">;
  desiredMode: "inject" | "replace";
  replaceBehavior?: string;
  loadingPolicyMode?: string;
  adaptiveDecision?: {
    action?: string;
    reason?: string;
    progressHint?: { text?: string; tokenEstimate?: number };
    scores?: Record<string, unknown>;
  };
  messageTokenEstimate?: number;
  selectedTokenEstimate?: number;
  injectedTokenEstimate?: number;
  plannedNativeSavings?: number;
  plannedNetSavings?: number;
}

export interface ContextInterventionDecisionV1 {
  version: "1";
  action: ContextInterventionActionV1;
  reason: string;
  scores: {
    expectedTokenSaving: number;
    contextLossRisk: number;
    trajectoryDriftRisk: number;
    evidenceCoverage: number;
    tokenPressure: number;
    editProgressState: "none" | "pre-edit" | "post-write" | "edit-churn" | "unknown";
    operationRisk: number;
    operationExpectedValue: number;
  };
}

export function selectContextIntervention(input: ContextInterventionSelectorInputV1): ContextInterventionDecisionV1 {
  const scores = buildScores(input);
  const adaptiveAction = input.adaptiveDecision?.action;
  const operationAction = input.operationPlan.action;

  if (adaptiveAction === "progress-hint" && input.adaptiveDecision?.progressHint?.text) {
    return decision("progress-hint", input.adaptiveDecision.reason ?? "adaptive selected a focused progress hint", scores);
  }

  if (operationAction === "rollback-native") {
    return decision("native-bypass", input.adaptiveDecision?.reason ?? input.operationPlan.reason, scores);
  }

  if (adaptiveAction === "native" && mustPreserveNativeForAdaptiveDecision(input, scores)) {
    return decision("native-bypass", input.adaptiveDecision?.reason ?? input.operationPlan.reason, scores);
  }

  if (input.replaceBehavior !== "force" && (operationAction === "native" || scores.contextLossRisk >= 0.8)) {
    return decision("native-bypass", input.operationPlan.reason, scores);
  }

  if (input.desiredMode === "inject") {
    if (operationAction === "canvas-only") {
      return decision("minimal-anchor", input.operationPlan.reason, scores);
    }
    if (operationAction === "inject") {
      return decision("compact-canvas", input.operationPlan.reason, scores);
    }
    return decision("observe-only", input.operationPlan.reason, scores);
  }

  if (adaptiveAction === "drop-only" || operationAction === "drop-only") {
    return decision("drop-only", input.adaptiveDecision?.reason ?? input.operationPlan.reason, scores);
  }

  if (operationAction === "canvas-only") {
    return decision("compact-canvas", input.operationPlan.reason, scores);
  }

  if (operationAction === "replace-inject" || operationAction === "inject") {
    if (scores.expectedTokenSaving <= 0 && input.replaceBehavior !== "force") {
      return decision("drop-only", "intervention selector removed injected context because expected token saving was non-positive", scores);
    }
    return decision("replace-inject", input.operationPlan.reason, scores);
  }

  return decision("observe-only", input.operationPlan.reason, scores);
}

function buildScores(input: ContextInterventionSelectorInputV1): ContextInterventionDecisionV1["scores"] {
  const plannedNativeSavings = finite(input.plannedNativeSavings)
    ? Number(input.plannedNativeSavings)
    : Math.max(0, positive(input.messageTokenEstimate) - positive(input.selectedTokenEstimate));
  const plannedNetSavings = finite(input.plannedNetSavings)
    ? Number(input.plannedNetSavings)
    : plannedNativeSavings - positive(input.injectedTokenEstimate);
  const opScores = input.operationPlan.scores ?? {};
  const unsafeDropCount = positive(opScores.unsafeDropCount);
  const restoredCount = positive(opScores.coverageGateRestoredCount);
  const blockedCount = positive(opScores.coverageGateBlockedCount);
  const tokenPressure = positive(opScores.tokenPressure);
  const evidenceDensity = positive(opScores.evidenceDensity);
  const adaptiveScores = input.adaptiveDecision?.scores ?? {};
  const trajectoryHealth = readRecord(adaptiveScores.trajectoryHealth) ?? readRecord(readRecord(adaptiveScores.trajectory)?.health);
  const editProgressState = classifyEditProgress(trajectoryHealth);

  return {
    expectedTokenSaving: round(plannedNetSavings),
    contextLossRisk: round(Math.min(1, positive(input.operationPlan.risk) + unsafeDropCount * 0.25 + blockedCount * 0.3 + restoredCount * 0.08)),
    trajectoryDriftRisk: round(trajectoryDriftRisk(trajectoryHealth, adaptiveScores)),
    evidenceCoverage: round(Math.min(1, evidenceDensity / Math.max(3, tokenPressure >= 1 ? 4 : 3))),
    tokenPressure: round(tokenPressure),
    editProgressState,
    operationRisk: round(positive(input.operationPlan.risk)),
    operationExpectedValue: round(Number.isFinite(input.operationPlan.expectedValue) ? input.operationPlan.expectedValue : 0),
  };
}

function mustPreserveNativeForAdaptiveDecision(
  input: ContextInterventionSelectorInputV1,
  scores: ContextInterventionDecisionV1["scores"],
): boolean {
  const adaptiveScores = input.adaptiveDecision?.scores ?? {};
  const trajectoryHealth = readRecord(adaptiveScores.trajectoryHealth) ?? readRecord(readRecord(adaptiveScores.trajectory)?.health);
  const strictNative =
    adaptiveScores.rollbackActive === true
    || adaptiveScores.rollbackHard === true
    || adaptiveScores.rollbackSoft === true
    || adaptiveScores.fuseActive === true
    || adaptiveScores.progressHintExhausted === true
    || adaptiveScores.postWriteConvergence === true
    || adaptiveScores.lowPressureLowYield === true
    || trajectoryHealth?.editChurnRisk === true;
  if (strictNative) {
    return true;
  }
  if (scores.contextLossRisk >= 0.8) {
    return true;
  }
  const operationAction = input.operationPlan.action;
  const canUsePlannedOperation = operationAction === "replace-inject"
    || operationAction === "inject";
  if (!canUsePlannedOperation) {
    return true;
  }
  if (scores.tokenPressure >= 1 && scores.expectedTokenSaving > 0 && scores.evidenceCoverage >= 0.75) {
    return false;
  }
  return true;
}

function classifyEditProgress(trajectoryHealth: Record<string, unknown> | undefined): ContextInterventionDecisionV1["scores"]["editProgressState"] {
  if (!trajectoryHealth) {
    return "unknown";
  }
  if (trajectoryHealth.editChurnRisk === true) {
    return "edit-churn";
  }
  if (positive(trajectoryHealth.totalWriteLikeCount) > 0 || positive(trajectoryHealth.writeLikeCount) > 0) {
    return "post-write";
  }
  if (positive(trajectoryHealth.readLikeCount) + positive(trajectoryHealth.searchLikeCount) > 0) {
    return "pre-edit";
  }
  return "none";
}

function trajectoryDriftRisk(trajectoryHealth: Record<string, unknown> | undefined, adaptiveScores: Record<string, unknown>): number {
  let risk = 0;
  if (trajectoryHealth?.explorationStallRisk === true) {
    risk += 0.35;
  }
  if (trajectoryHealth?.editChurnRisk === true) {
    risk += 0.45;
  }
  if (adaptiveScores.progressHintExhausted === true) {
    risk += 0.3;
  }
  if (adaptiveScores.rollbackActive === true || adaptiveScores.rollbackHard === true) {
    risk += 0.55;
  }
  if (adaptiveScores.lowPressureLowYield === true) {
    risk += 0.15;
  }
  return Math.min(1, risk);
}

function decision(
  action: ContextInterventionActionV1,
  reason: string,
  scores: ContextInterventionDecisionV1["scores"],
): ContextInterventionDecisionV1 {
  return {
    version: "1",
    action,
    reason,
    scores,
  };
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function positive(value: unknown): number {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : 0;
}

function finite(value: unknown): boolean {
  return Number.isFinite(value);
}

function round(value: number): number {
  return Number(value.toFixed(3));
}
