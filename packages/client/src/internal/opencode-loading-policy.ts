import { isWriteLikeToolEvent } from "./opencode-tool-trajectory";

export interface OpenCodeLoadingPolicyConfig {
  totalTokenBudget?: number;
  messageTokenBudget?: number;
  contextTokenBudget?: number;
  minimalContextTokenBudget?: number;
  shrinkContextTokenBudget?: number;
  shortHistoryTokenThreshold?: number;
}

export interface OpenCodePromptMessageForPolicy {
  index: number;
  content?: string;
  tokenEstimate?: number;
  rawTokenEstimate?: number;
}

export interface OpenCodeReplaceStrategyInput {
  messages: OpenCodePromptMessageForPolicy[];
  messageTokenEstimate: number;
  toolEvents?: unknown[];
  evidence?: Array<{ kind?: string }>;
  toolResultRefs?: unknown[];
  priorCallCount?: number;
  config?: OpenCodeLoadingPolicyConfig;
}

export interface OpenCodeReplaceStrategy {
  mode: string;
  policyMode: string;
  totalTokenBudget: number;
  runtimeTokenBudget: number;
  contextTokenBudget: number;
  messageTokenEstimate: number;
  priorCallCount: number;
  uniqueToolCalls: number;
  toolResultRefCount: number;
  recentWriteEvents: number;
  hasFailureSignal: boolean;
  reason: string;
}

export interface OpenCodeLoadingPolicyInput {
  baseStrategy: OpenCodeReplaceStrategy;
  replaceBehavior?: string;
  messages: OpenCodePromptMessageForPolicy[];
  messageTokenEstimate: number;
  selectedTokenEstimate: number;
  coverageGate?: {
    restoredCount?: number;
    blockedCount?: number;
  };
  coverage?: Array<{
    nativeMessageIndex?: number;
    coverageStatus?: string;
    canDrop?: boolean;
    coveredBy?: Array<{ kind?: string }>;
  }>;
  toolResultRefs?: unknown[];
  activeCanvas?: {
    tokenEstimate?: number;
  };
  config?: OpenCodeLoadingPolicyConfig;
}

export interface OpenCodeLoadingPolicy extends OpenCodeReplaceStrategy {
  expectedSavingsBeforeInjection: number;
  coverageRatio: number;
  coveredDroppedTokens: number;
  canvasFresh: boolean;
  coverageGateRestoredCount: number;
  coverageGateBlockedCount: number;
}

export function chooseOpenCodeReplaceStrategy(input: OpenCodeReplaceStrategyInput): OpenCodeReplaceStrategy {
  const totalTokenBudget = positiveNumber(input.config?.totalTokenBudget, 16000);
  const defaultContextBudget = positiveNumber(input.config?.contextTokenBudget, 4000);
  const minimalContextBudget = positiveNumber(input.config?.minimalContextTokenBudget, 800);
  const shrinkContextBudget = positiveNumber(input.config?.shrinkContextTokenBudget, 2500);
  const shortHistoryThreshold = positiveNumber(input.config?.shortHistoryTokenThreshold, 6000);
  const priorCallCount = Number.isFinite(input.priorCallCount) ? Number(input.priorCallCount) : 0;
  const toolEvents = Array.isArray(input.toolEvents) ? input.toolEvents : [];
  const toolResultRefs = Array.isArray(input.toolResultRefs) ? input.toolResultRefs : [];
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  const recentToolEvents = toolEvents.slice(-10);
  const recentWriteEvents = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const hasFailureSignal =
    evidence.some((item) => item.kind === "failure")
    || input.messages.some((message) => /\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(message.content ?? ""));
  const uniqueToolCalls = new Set(toolEvents.map((event) => readRecord(event)?.callId)).size;

  let mode = "replace";
  let contextTokenBudget = defaultContextBudget;

  if (input.messageTokenEstimate <= shortHistoryThreshold && priorCallCount <= 2 && uniqueToolCalls < 4 && !hasFailureSignal) {
    mode = "minimal";
    contextTokenBudget = minimalContextBudget;
  } else if (priorCallCount >= 4 && uniqueToolCalls >= 12 && recentWriteEvents === 0) {
    mode = "shrink";
    contextTokenBudget = shrinkContextBudget;
  } else if (recentWriteEvents > 0 && hasFailureSignal) {
    mode = "finish";
    contextTokenBudget = Math.min(defaultContextBudget, 3000);
  }

  const runtimeTokenBudget = Math.max(
    1,
    Math.min(
      positiveNumber(input.config?.messageTokenBudget, 12000),
      totalTokenBudget - contextTokenBudget,
    ),
  );

  return {
    mode,
    policyMode: mode === "replace" ? "replace-covered" : mode,
    totalTokenBudget,
    runtimeTokenBudget,
    contextTokenBudget,
    messageTokenEstimate: input.messageTokenEstimate,
    priorCallCount,
    uniqueToolCalls,
    toolResultRefCount: toolResultRefs.length,
    recentWriteEvents,
    hasFailureSignal,
    reason: renderReplaceStrategyReason({
      mode,
      messageTokenEstimate: input.messageTokenEstimate,
      priorCallCount,
      uniqueToolCalls,
      recentWriteEvents,
    }),
  };
}

export function chooseOpenCodeLoadingPolicy(input: OpenCodeLoadingPolicyInput): OpenCodeLoadingPolicy {
  const base = input.baseStrategy;
  const coverage = Array.isArray(input.coverage) ? input.coverage : [];
  const droppedCoverage = coverage.filter((item) =>
    input.messages.some((message) => message.index === item.nativeMessageIndex)
    && item.coverageStatus === "covered"
    && item.coveredBy?.some((source) => ["tool-result-ref", "evidence-ref", "injection-filter"].includes(String(source.kind ?? "")))
  );
  const droppedIndexes = new Set(
    coverage
      .filter((item) => item.coverageStatus === "covered" && item.canDrop)
      .map((item) => item.nativeMessageIndex),
  );
  const coveredDroppedTokens = input.messages.reduce((sum, message) => (
    droppedIndexes.has(message.index) ? sum + (message.rawTokenEstimate ?? message.tokenEstimate ?? 0) : sum
  ), 0);
  const expectedSavingsBeforeInjection = Math.max(0, input.messageTokenEstimate - input.selectedTokenEstimate);
  const coverageRatio = input.messageTokenEstimate > 0 ? coveredDroppedTokens / input.messageTokenEstimate : 0;
  const toolResultRefCount = Array.isArray(input.toolResultRefs) ? input.toolResultRefs.length : 0;
  const canvasFresh = Boolean(input.activeCanvas && Number(input.activeCanvas.tokenEstimate) > 0);
  const restoredCount = input.coverageGate?.restoredCount ?? 0;
  const blockedCount = input.coverageGate?.blockedCount ?? 0;

  let policyMode = base.policyMode ?? base.mode;
  let contextTokenBudget = base.contextTokenBudget;
  let reason = base.reason;

  if (blockedCount > 0 && input.messageTokenEstimate > base.totalTokenBudget) {
    policyMode = "emergency-compress";
    contextTokenBudget = Math.min(base.contextTokenBudget, positiveNumber(input.config?.shrinkContextTokenBudget, 2500));
    reason = "coverage gate blocked unsafe restore under token pressure; use emergency compression";
  } else if (
    input.replaceBehavior === "adaptive"
    && base.mode !== "minimal"
    && blockedCount === 0
    && restoredCount === 0
    && expectedSavingsBeforeInjection > Math.max(contextTokenBudget, 800)
    && coverageRatio >= 0.08
    && (toolResultRefCount > 0 || canvasFresh)
  ) {
    policyMode = "replace-evidence";
    contextTokenBudget = Math.min(contextTokenBudget, 1200);
    reason = "replace-evidence uses compact task canvas and selected tool evidence under token pressure";
  } else if (toolResultRefCount > 0 && droppedCoverage.length > 0 && expectedSavingsBeforeInjection > contextTokenBudget) {
    policyMode = "replace-covered";
    reason = "covered tool-result refs provide positive expected token savings";
  } else if (base.mode === "minimal" && expectedSavingsBeforeInjection <= contextTokenBudget && !canvasFresh) {
    policyMode = "minimal";
    contextTokenBudget = Math.min(contextTokenBudget, positiveNumber(input.config?.minimalContextTokenBudget, 800));
    reason = base.reason;
  } else if (restoredCount > 0) {
    policyMode = "guarded-replace";
    reason = "coverage gate restored critical native messages; use guarded replacement";
  }

  const runtimeTokenBudget = Math.max(
    1,
    Math.min(
      base.runtimeTokenBudget,
      base.totalTokenBudget - contextTokenBudget,
    ),
  );

  return {
    ...base,
    mode: policyMode === "replace-evidence"
      ? "evidence-pack"
      : policyMode === "replace-covered" || policyMode === "guarded-replace" ? "replace" : policyMode,
    policyMode,
    runtimeTokenBudget,
    contextTokenBudget,
    expectedSavingsBeforeInjection,
    coverageRatio,
    coveredDroppedTokens,
    canvasFresh,
    coverageGateRestoredCount: restoredCount,
    coverageGateBlockedCount: blockedCount,
    reason,
  };
}

function renderReplaceStrategyReason(input: {
  mode: string;
  messageTokenEstimate: number;
  priorCallCount: number;
  uniqueToolCalls: number;
  recentWriteEvents: number;
}): string {
  if (input.mode === "minimal") {
    return `short early history (${input.messageTokenEstimate} tokens, ${input.priorCallCount} prior calls) uses minimal platform injection`;
  }
  if (input.mode === "shrink") {
    return `tool-heavy exploration (${input.uniqueToolCalls} tool calls) without recent writes uses compact platform context`;
  }
  if (input.mode === "finish") {
    return "recent writes plus failure signals use focused finishing context";
  }
  return "replace mode uses balanced runtime history and platform-loaded context";
}

function positiveNumber(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}
