import {
  buildToolTrajectoryHealth,
  compactPathForHint,
  isReadLikeToolEvent,
  isSearchLikeToolEvent,
  isWriteLikeToolEvent,
} from "./opencode-tool-trajectory";

export interface OpenCodeAdaptivePolicyConfig {
  rollbackWindow?: number;
  rollbackNoWriteToolEvents?: number;
  rollbackDropOnlyCount?: number;
  stallMinSelections?: number;
  progressHintMinCalls?: number;
  progressHintMaxTokens?: number;
  progressHintMaxRecent?: number;
  replaceInjectMinNetSavings?: number;
  replaceMessageTokenBudget?: number;
  adaptiveTransparentFirst?: boolean;
  adaptiveTransparentTokenPressure?: number;
  adaptiveTransparentMinNetSavings?: number;
}

export interface OpenCodeAdaptiveSelection {
  replaceBehavior?: string;
  droppedIndexes?: unknown[];
  injectedTokenEstimate?: number;
  messageTokenEstimate?: number;
  selectedTokenEstimate?: number;
  createdAt?: string;
  replaceStrategy?: {
    policyMode?: string;
    plannedNativeSavings?: number;
    plannedNetSavings?: number;
    interventionDecision?: {
      action?: string;
    };
  };
}

export interface OpenCodeAdaptivePolicyState {
  lockedNative?: boolean;
  rollbackReason?: string;
  rollbackCount?: number;
}

export interface OpenCodeAdaptiveTrajectoryStats {
  selectionWindow: number;
  recentSelectionCount: number;
  recentToolEventCount: number;
  dropOnlyCount: number;
  nativeCount: number;
  injectCount: number;
  progressHintCount: number;
  progressHintCountSinceWrite: number;
  adaptiveSelectionCount: number;
  recentWrites: number;
  recentErrors: number;
  health: ReturnType<typeof buildToolTrajectoryHealth>;
  plannedNativeSavings: number;
  plannedNetSavings: number;
  positiveNetSelectionCount: number;
  nonMutatingSelectionCount: number;
  messageTokenEstimate: number;
}

export interface OpenCodeAdaptivePolicyDecision {
  action: "native" | "drop-only" | "inject" | "progress-hint";
  reason?: string;
  progressHint?: OpenCodeAdaptiveProgressHint;
  shouldActivateRollback?: boolean;
  rollbackReason?: string;
  scores: Record<string, unknown>;
}

export interface OpenCodeAdaptiveProgressHint {
  text: string;
  tokenEstimate: number;
  reason: string;
  maxTokens: number;
  exhausted?: boolean;
  inspectedToolCount: number;
}

export function buildOpenCodeAdaptiveTrajectoryStats(input: {
  selections?: OpenCodeAdaptiveSelection[];
  toolEvents?: unknown[];
  config?: OpenCodeAdaptivePolicyConfig;
}): OpenCodeAdaptiveTrajectoryStats {
  const selectionWindow = positiveNumber(input.config?.rollbackWindow, 6);
  const adaptiveSelections = (Array.isArray(input.selections) ? input.selections : [])
    .filter((selection) => selection.replaceBehavior === "adaptive");
  const recentSelections = adaptiveSelections.slice(-selectionWindow);
  const allToolEvents = Array.isArray(input.toolEvents) ? input.toolEvents : [];
  const latestWrite = [...allToolEvents].reverse().find(isWriteLikeToolEvent);
  const latestWriteTime = readRecord(latestWrite)?.createdAt ? Date.parse(String(readRecord(latestWrite)?.createdAt)) : undefined;
  const selectionsSinceLatestWrite = Number.isFinite(latestWriteTime)
    ? adaptiveSelections.filter((selection) => Date.parse(selection.createdAt ?? "") > Number(latestWriteTime))
    : adaptiveSelections;
  const recentToolEvents = allToolEvents.slice(-positiveNumber(input.config?.rollbackNoWriteToolEvents, 8));
  const health = buildToolTrajectoryHealth(allToolEvents);
  const dropOnlyCount = recentSelections.filter((selection) => selection.replaceStrategy?.policyMode === "drop-only").length;
  const nativeCount = recentSelections.filter((selection) => selection.replaceStrategy?.policyMode === "adaptive-native").length;
  const injectCount = recentSelections.filter((selection) => selection.replaceStrategy?.policyMode === "adaptive-inject").length;
  const progressHintCount = recentSelections.filter((selection) => selection.replaceStrategy?.policyMode === "progress-hint").length;
  const progressHintCountSinceWrite = selectionsSinceLatestWrite.filter((selection) =>
    selection.replaceStrategy?.policyMode === "progress-hint"
  ).length;
  const recentWrites = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const recentErrors = recentToolEvents.filter((event) => readRecord(event)?.isError === true).length;
  const plannedNativeSavings = recentSelections.reduce(
    (sum, selection) => sum + Math.max(0, selection.replaceStrategy?.plannedNativeSavings ?? 0),
    0,
  );
  const plannedNetSavings = recentSelections.reduce(
    (sum, selection) => sum + Math.max(0, selection.replaceStrategy?.plannedNetSavings ?? 0),
    0,
  );
  const positiveNetSelectionCount = recentSelections.filter((selection) =>
    (selection.replaceStrategy?.plannedNetSavings ?? 0) > positiveNumber(input.config?.replaceInjectMinNetSavings, 128)
  ).length;
  const nonMutatingSelectionCount = recentSelections.filter((selection) =>
    ["native", "minimal", "adaptive-native"].includes(selection.replaceStrategy?.policyMode ?? "")
    || ((selection.droppedIndexes ?? []).length === 0 && (selection.injectedTokenEstimate ?? 0) === 0)
  ).length;
  const messageTokenEstimate = recentSelections.reduce(
    (sum, selection) => sum + Math.max(0, selection.messageTokenEstimate ?? 0),
    0,
  );
  return {
    selectionWindow,
    recentSelectionCount: recentSelections.length,
    recentToolEventCount: recentToolEvents.length,
    dropOnlyCount,
    nativeCount,
    injectCount,
    progressHintCount,
    progressHintCountSinceWrite,
    adaptiveSelectionCount: adaptiveSelections.length,
    recentWrites,
    recentErrors,
    health,
    plannedNativeSavings,
    plannedNetSavings,
    positiveNetSelectionCount,
    nonMutatingSelectionCount,
    messageTokenEstimate,
  };
}

export function adaptiveProfileSignalsFromTrajectory(trajectory: OpenCodeAdaptiveTrajectoryStats) {
  const health = trajectory.health ?? {};
  return {
    progressHintCount: trajectory.progressHintCount,
    positiveNetSelectionCount: trajectory.positiveNetSelectionCount,
    nonMutatingSelectionCount: trajectory.nonMutatingSelectionCount,
    recentSelectionCount: trajectory.recentSelectionCount,
    totalWriteLikeCount: health.totalWriteLikeCount ?? health.writeLikeCount ?? 0,
  };
}

export function evaluateOpenCodeAdaptiveRollback(
  trajectory: OpenCodeAdaptiveTrajectoryStats,
  config: OpenCodeAdaptivePolicyConfig = {},
) {
  const dropOnlyThreshold = positiveNumber(config.rollbackDropOnlyCount, 3);
  const toolEventThreshold = positiveNumber(config.rollbackNoWriteToolEvents, 8);
  const stallSelectionThreshold = positiveNumber(config.stallMinSelections, 3);
  const health = trajectory.health ?? {};
  if (
    trajectory.recentSelectionCount >= stallSelectionThreshold
    && trajectory.recentToolEventCount >= toolEventThreshold
    && trajectory.recentWrites === 0
    && trajectory.recentErrors <= 1
    && (health.pendingTodoCount > 0 || health.inProgressTodoCount > 0)
    && health.writeLikeCount === 0
    && health.readLikeCount + health.searchLikeCount >= Math.max(4, Math.floor(toolEventThreshold / 2))
  ) {
    return {
      rollback: true,
      hard: true,
      reason: "adaptive rollback: exploration stalled with pending native tasks and no write progress",
    };
  }
  if (
    trajectory.dropOnlyCount >= dropOnlyThreshold
    && trajectory.recentToolEventCount >= toolEventThreshold
    && trajectory.recentWrites === 0
    && trajectory.recentErrors <= 1
  ) {
    return {
      rollback: true,
      hard: false,
      reason: "adaptive rollback: repeated drop-only selections without write progress",
    };
  }
  if (
    trajectory.dropOnlyCount >= dropOnlyThreshold + 1
    && trajectory.messageTokenEstimate > 0
    && trajectory.plannedNativeSavings / trajectory.messageTokenEstimate < 0.08
  ) {
    return {
      rollback: true,
      hard: false,
      reason: "adaptive rollback: repeated low-yield drop-only pruning",
    };
  }
  if (
    trajectory.adaptiveSelectionCount >= Math.max(6, stallSelectionThreshold * 2)
    && trajectory.recentSelectionCount >= stallSelectionThreshold
    && trajectory.recentToolEventCount >= toolEventThreshold
    && trajectory.recentWrites === 0
    && trajectory.recentErrors <= 1
    && trajectory.progressHintCount >= positiveNumber(config.progressHintMaxRecent, 2)
    && trajectory.nonMutatingSelectionCount >= Math.max(trajectory.recentSelectionCount - 1, stallSelectionThreshold)
    && trajectory.positiveNetSelectionCount === 0
    && health.readLikeCount + health.searchLikeCount >= Math.max(4, Math.floor(toolEventThreshold / 2))
  ) {
    return {
      rollback: true,
      hard: true,
      reason: "adaptive rollback: long non-mutating message trajectory without token-positive savings",
    };
  }
  return { rollback: false, hard: false, reason: undefined };
}

export function buildOpenCodeAdaptiveProgressHint(input: {
  trajectory?: OpenCodeAdaptiveTrajectoryStats;
  priorCallCount?: number;
  config?: OpenCodeAdaptivePolicyConfig;
}): OpenCodeAdaptiveProgressHint | undefined {
  const minCalls = positiveNumber(input.config?.progressHintMinCalls, 6);
  const maxTokens = positiveNumber(input.config?.progressHintMaxTokens, 120);
  const maxRecentHints = positiveNumber(input.config?.progressHintMaxRecent, 2);
  const health = input.trajectory?.health;
  if (
    !health
    || !health.explorationStallRisk
    || positiveNumber(input.priorCallCount, 0) < minCalls
    || health.writeLikeCount > 0
    || health.commandLikeCount > 0
  ) {
    return undefined;
  }
  if ((input.trajectory?.progressHintCountSinceWrite ?? input.trajectory?.progressHintCount ?? 0) >= maxRecentHints) {
    return {
      text: "",
      tokenEstimate: 0,
      reason: "adaptive preserved native prompt after repeated progress hints without write progress",
      maxTokens,
      exhausted: true,
      inspectedToolCount: Math.max(0, (health.readLikeCount ?? 0) + (health.searchLikeCount ?? 0)),
    };
  }
  const inspected = Math.max(0, (health.readLikeCount ?? 0) + (health.searchLikeCount ?? 0));
  const inspectedFiles = Array.isArray(health.inspectedFiles)
    ? health.inspectedFiles.map((file: string) => compactPathForHint(file)).filter(Boolean).slice(-4)
    : [];
  const inspectedFilePart = inspectedFiles.length
    ? ` Recent inspected files: ${inspectedFiles.join(", ")}.`
    : "";
  const filePart = Array.isArray(health.editedFiles) && health.editedFiles.length
    ? ` Candidate files already touched: ${health.editedFiles.slice(0, 3).join(", ")}.`
    : "";
  const text = [
    "[CTX_PROGRESS_HINT]",
    `Recent trajectory is inspection-heavy: ${inspected} read/search tool results and no edit or verification command in the recent window.`,
    `${inspectedFilePart}`,
    "Choose the best candidate file now: make one focused edit or run one targeted verification before any more broad read/grep.",
    "Keep the patch minimal; do not reformat or rewrite unrelated code.",
    `${filePart}`,
    "[/CTX_PROGRESS_HINT]",
  ].filter((line) => line.trim()).join("\n");
  const tokenEstimate = estimateTokens(text);
  if (tokenEstimate > maxTokens) {
    const compact = [
      "[CTX_PROGRESS_HINT]",
      inspectedFiles.length
        ? `Inspection-heavy with no edit/test progress. Candidate files: ${inspectedFiles.slice(-3).join(", ")}. Prefer a focused edit or targeted verification.`
        : "Inspection-heavy with no edit/test progress. Make one focused edit or targeted verification before more broad read/grep. Do not reformat unrelated code.",
      "[/CTX_PROGRESS_HINT]",
    ].join("\n");
    return {
      text: compact,
      tokenEstimate: estimateTokens(compact),
      reason: "adaptive injected a tiny progress hint for stalled exploration",
      maxTokens,
      inspectedToolCount: inspected,
    };
  }
  return {
    text,
    tokenEstimate,
    reason: "adaptive injected a tiny progress hint for stalled exploration",
    maxTokens,
    inspectedToolCount: inspected,
  };
}

export function chooseOpenCodeAdaptivePolicy(input: {
  policyState?: OpenCodeAdaptivePolicyState;
  trajectory: OpenCodeAdaptiveTrajectoryStats;
  injectFuse?: { fused?: boolean; reason?: string };
  selections?: OpenCodeAdaptiveSelection[];
  coverage?: Array<{ coveredBy?: Array<{ kind?: string }> }>;
  toolEvents?: unknown[];
  toolResultRefs?: unknown[];
  coverageGate?: { restoredCount?: number; blockedCount?: number };
  proposedUnsafeDropCount?: number;
  priorCallCount?: number;
  messageTokenEstimate: number;
  plannedNativeSavings: number;
  plannedNetSavings: number;
  budget?: number;
  config?: OpenCodeAdaptivePolicyConfig;
}): OpenCodeAdaptivePolicyDecision {
  const policyState = input.policyState ?? {};
  const trajectory = input.trajectory;
  if (policyState.lockedNative) {
    return {
      action: "native",
      reason: policyState.rollbackReason ?? "adaptive rollback active; preserving native OpenCode prompt",
      scores: {
        rollbackActive: true,
        rollbackHard: true,
        rollbackCount: policyState.rollbackCount ?? 0,
        trajectory,
      },
    };
  }
  if (input.injectFuse?.fused) {
    return {
      action: "native",
      reason: `adaptive preserved native prompt because platform fuse is active: ${input.injectFuse.reason}`,
      scores: {
        rollbackActive: false,
        fuseActive: true,
        injectFuse: input.injectFuse,
        trajectory,
      },
    };
  }
  const rollback = evaluateOpenCodeAdaptiveRollback(trajectory, input.config);
  if (rollback.rollback) {
    if (rollback.hard) {
      return {
        action: "native",
        reason: rollback.reason,
        shouldActivateRollback: true,
        rollbackReason: rollback.reason,
        scores: {
          rollbackActive: true,
          rollbackHard: true,
          rollbackCount: (policyState.rollbackCount ?? 0) + 1,
          trajectory,
        },
      };
    }
    return {
      action: "native",
      reason: rollback.reason,
      scores: {
        rollbackActive: false,
        rollbackSoft: true,
        trajectory,
      },
    };
  }
  const coverage = Array.isArray(input.coverage) ? input.coverage : [];
  const toolCoverageCount = coverage.filter((item) =>
    item.coveredBy?.some((source) => source.kind === "tool-result-ref")
  ).length;
  const canvasCoverageCount = coverage.filter((item) =>
    item.coveredBy?.some((source) => source.kind === "canvas-node")
  ).length;
  const recentToolEvents = (Array.isArray(input.toolEvents) ? input.toolEvents : []).slice(-12);
  const recentWrites = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const recentErrors = recentToolEvents.filter((event) => readRecord(event)?.isError === true).length;
  const recentAdaptiveSelections = (Array.isArray(input.selections) ? input.selections : [])
    .filter((selection) => selection.replaceBehavior === "adaptive")
    .slice(-6);
  const repeatedDropOnly = recentAdaptiveSelections.filter((selection) => selection.replaceStrategy?.policyMode === "drop-only").length;
  const repeatedInject = recentAdaptiveSelections.filter((selection) => selection.replaceStrategy?.policyMode === "adaptive-inject").length;
  const restoredCount = input.coverageGate?.restoredCount ?? 0;
  const blockedCount = input.coverageGate?.blockedCount ?? 0;
  const budget = Number.isFinite(input.budget) && Number(input.budget) > 0
    ? Number(input.budget)
    : positiveNumber(input.config?.replaceMessageTokenBudget, 12000);
  const tokenPressure = input.messageTokenEstimate / Math.max(1, budget);
  const dynamicDropSavings = Math.max(96, Math.min(768, Math.round(input.messageTokenEstimate * 0.025)));
  const dynamicInjectSavings = Math.max(
    positiveNumber(input.config?.replaceInjectMinNetSavings, 128),
    Math.min(1600, Math.round(input.messageTokenEstimate * 0.06)),
  );
  const evidenceDensity = toolCoverageCount + canvasCoverageCount + Math.min(4, Array.isArray(input.toolResultRefs) ? input.toolResultRefs.length : 0);
  const earlyLowPressure = positiveNumber(input.priorCallCount, 0) <= 2 && input.messageTokenEstimate < Math.min(6000, budget * 0.5);
  const loopRisk = recentToolEvents.length >= 10 && recentWrites === 0 && recentErrors <= 1;
  const restorationRisk = restoredCount >= 4;
  const trajectoryRisk = earlyLowPressure || loopRisk || restorationRisk || repeatedInject >= 2;
  const trajectoryHealth = trajectory.health ?? {};
  const editChurnRisk = trajectoryHealth.editChurnRisk === true;
  const preEditExploration = (trajectoryHealth.totalWriteLikeCount ?? 0) === 0
    && (trajectoryHealth.readLikeCount ?? 0) + (trajectoryHealth.searchLikeCount ?? 0) >= 3;
  const progressHint = buildOpenCodeAdaptiveProgressHint({
    trajectory,
    priorCallCount: input.priorCallCount,
    config: input.config,
  });
  const postWriteConvergence =
    (trajectoryHealth.totalWriteLikeCount ?? 0) > 0
    && recentErrors === 0
    && (recentWrites > 0 || (trajectoryHealth.commandLikeCount ?? 0) > 0);
  const lowPressureLowYield =
    tokenPressure < 0.45
    && input.plannedNativeSavings < Math.max(dynamicDropSavings, 768)
    && input.plannedNetSavings < dynamicInjectSavings;
  const transparentFirstMinSavings = Math.max(
    positiveNumber(input.config?.adaptiveTransparentMinNetSavings, 1600),
    dynamicInjectSavings,
  );
  const transparentFirstPressure = positiveNumber(input.config?.adaptiveTransparentTokenPressure, 1);
  const transparentFirstShouldPreserve =
    input.config?.adaptiveTransparentFirst === true
    && (
      tokenPressure < transparentFirstPressure
      || input.plannedNetSavings < transparentFirstMinSavings
      || evidenceDensity < 4
    );

  if (editChurnRisk) {
    return {
      action: "native",
      reason: (input.proposedUnsafeDropCount ?? 0) > 0 || blockedCount > 0
        ? "adaptive preserved native prompt during repeated edit churn with unsafe coverage"
        : "adaptive preserved native prompt during repeated edit churn",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        restoredCount,
        blockedCount,
        proposedUnsafeDropCount: input.proposedUnsafeDropCount,
        trajectoryHealth,
      },
    };
  }
  if (transparentFirstShouldPreserve) {
    return {
      action: "native",
      reason: "adaptive transparent-first preserved native prompt because platform intervention was not high-pressure, high-evidence, and token-positive enough",
      scores: {
        tokenPressure,
        transparentFirstPressure,
        transparentFirstMinSavings,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
        trajectoryHealth,
        transparentFirst: true,
      },
    };
  }
  if (postWriteConvergence && tokenPressure < 1.2) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt after write progress without new errors",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
        recentWrites,
        recentErrors,
        trajectoryHealth,
        postWriteConvergence,
      },
    };
  }
  if (progressHint) {
    if (progressHint.exhausted) {
      return {
        action: "native",
        reason: progressHint.reason,
        scores: {
          tokenPressure,
          dynamicDropSavings,
          dynamicInjectSavings,
          evidenceDensity,
          trajectoryHealth,
          progressHintExhausted: true,
        },
      };
    }
    return {
      action: "progress-hint",
      reason: progressHint.reason,
      progressHint,
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        trajectoryHealth,
      },
    };
  }
  if (lowPressureLowYield) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt because low-pressure pruning had low expected token yield",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
        trajectoryHealth,
        lowPressureLowYield,
      },
    };
  }
  if (preEditExploration && tokenPressure < 1.15) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt before the first edit to keep exploration-to-edit continuity",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        restoredCount,
        blockedCount,
        proposedUnsafeDropCount: input.proposedUnsafeDropCount,
        trajectoryHealth,
        preEditExploration,
      },
    };
  }
  if ((input.proposedUnsafeDropCount ?? 0) > 0 || blockedCount > 0) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt because coverage was unsafe or blocked",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        restoredCount,
        blockedCount,
      },
    };
  }
  if (earlyLowPressure) {
    return {
      action: "native",
      reason: "adaptive observed early low-pressure prompt without modifying OpenCode context",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        priorCallCount: input.priorCallCount,
      },
    };
  }
  if (input.plannedNativeSavings < dynamicDropSavings) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt because planned native savings were too small",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        evidenceDensity,
      },
    };
  }
  if (input.plannedNetSavings <= 0) {
    if (preEditExploration && tokenPressure < 1.15) {
      return {
        action: "native",
        reason: "adaptive preserved native prompt before the first edit to keep exploration-to-edit continuity",
        scores: {
          tokenPressure,
          dynamicDropSavings,
          dynamicInjectSavings,
          plannedNativeSavings: input.plannedNativeSavings,
          plannedNetSavings: input.plannedNetSavings,
          evidenceDensity,
          trajectoryHealth,
        },
      };
    }
    return {
      action: "drop-only",
      reason: "adaptive applied drop-only because injected context was not token-positive",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
      },
    };
  }
  if (
    input.plannedNetSavings >= dynamicInjectSavings
    && tokenPressure >= 0.45
    && evidenceDensity >= 3
    && !trajectoryRisk
  ) {
    return {
      action: "inject",
      reason: "adaptive injected compact platform context under high pressure with dense evidence coverage",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
        recentWrites,
        recentErrors,
      },
    };
  }
  return {
    action: preEditExploration && tokenPressure < 1.15 ? "native" : "drop-only",
    reason: preEditExploration && tokenPressure < 1.15
      ? "adaptive preserved native prompt before the first edit to keep exploration-to-edit continuity"
      : trajectoryRisk
        ? "adaptive used drop-only because trajectory risk was elevated"
        : "adaptive used drop-only because injected net savings or evidence density were insufficient",
    scores: {
      tokenPressure,
      dynamicDropSavings,
      dynamicInjectSavings,
      plannedNativeSavings: input.plannedNativeSavings,
      plannedNetSavings: input.plannedNetSavings,
      evidenceDensity,
      restoredCount,
      recentWrites,
      recentErrors,
      repeatedDropOnly,
      repeatedInject,
      trajectoryRisk,
      preEditExploration,
    },
  };
}

function estimateTokens(text: unknown): number {
  const value = typeof text === "string" ? text.trim() : "";
  return value ? Math.max(1, Math.ceil(value.length / 4)) : 0;
}

function positiveNumber(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}
