import type { ContextBlock } from "@ctx/core";
import type { ContextSnapshotV2, SystemContextEvidenceRefV1, WorkingStateV1 } from "./system-context-types";

export type ContextDecisionActionV1 =
  | "observe"
  | "inject"
  | "replace"
  | "compress"
  | "offload"
  | "rollback-native";

export interface ContextFrameRuntimeMessageV1 {
  id?: string;
  index?: number;
  role?: string;
  content?: string;
  tokenEstimate?: number;
  sourceRef?: string;
}

export interface ContextFrameToolResultRefV1 {
  id: string;
  resultRef?: string;
  status?: "ok" | "error" | string;
  toolName?: string;
  outputSummary?: string;
  tokenEstimate?: number;
  filePaths?: string[];
  coveredByCanvasNodeIds?: string[];
}

export interface ContextFrameGraphSummaryV1 {
  id: string;
  kind?: string;
  title?: string;
  summaryText?: string;
  status?: string;
  freshnessTs?: string;
}

export interface ContextFrameCanvasV1 {
  id: string;
  sourceGraphNodeIds?: string[];
  sourceToolResultRefs?: string[];
  sourceEvidenceRefs?: string[];
  sourceEventIds?: string[];
  tokenEstimate?: number;
  compactTokenEstimate?: number;
}

export interface ContextFrameAdapterCapabilitiesV1 {
  runtime: "opencode" | "openclaw" | string;
  canOwnAssemble?: boolean;
  canModifyMessages?: boolean;
  canModifySystem?: boolean;
  hasAfterTurn?: boolean;
  canCompact?: boolean;
}

export interface ContextFrameV1 {
  version: "1";
  id: string;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  turnId?: string;
  promptCallId?: string;
  adapter: ContextFrameAdapterCapabilitiesV1;
  desiredMode: "native" | "inject" | "replace";
  taskObjective?: string;
  workingState?: WorkingStateV1;
  snapshot?: ContextSnapshotV2;
  evidenceRefs: SystemContextEvidenceRefV1[];
  toolResultRefs: ContextFrameToolResultRefV1[];
  graphSummaries: ContextFrameGraphSummaryV1[];
  activeCanvas?: ContextFrameCanvasV1;
  runtimeMessages: ContextFrameRuntimeMessageV1[];
  strategySignals?: {
    coverageGateRestoredCount?: number;
    coverageGateBlockedCount?: number;
    unsafeDropCount?: number;
    plannedNativeSavings?: number;
    plannedNetSavings?: number;
    replaceBehavior?: "noop" | "tap" | "shadow" | "guarded" | "force" | "adaptive" | string;
    priorCallCount?: number;
    recentWriteCount?: number;
    recentErrorCount?: number;
    adapterHookConfidence?: number;
  };
  tokenEstimates: {
    native?: number;
    selectedNative?: number;
    injected?: number;
    snapshot?: number;
    budget?: number;
  };
}

export interface ContextDecisionSourceV1 {
  sourceRef: string;
  kind: "working-state" | "snapshot-block" | "evidence-ref" | "tool-result-ref" | "graph-node" | "canvas-node" | "runtime-message";
  lane?: string;
  confidence: number;
  reason: string;
}

export interface ContextDecisionProjectionV1 {
  canvasMode: "none" | "summary" | "selected-refs";
  selectedCanvasSourceRefs: string[];
  omittedCanvasSourceRefs: string[];
  reason: string;
}

export interface ContextDecisionV1 {
  version: "1";
  id: string;
  frameId: string;
  sessionId: string;
  taskId: string;
  promptCallId?: string;
  action: ContextDecisionActionV1;
  confidence: number;
  expectedValue: number;
  risk: number;
  tokenDeltaEstimate: number;
  selectedSources: ContextDecisionSourceV1[];
  droppedSourceRefs: string[];
  duplicateSourceRefs: Array<{ sourceRef: string; kinds: string[] }>;
  conflicts: Array<{ kind: string; severity: "low" | "medium" | "high"; reason: string }>;
  projection: ContextDecisionProjectionV1;
  reason: string;
  createdAt: string;
}

export function buildContextFrame(input: Omit<ContextFrameV1, "version" | "id"> & { id?: string }): ContextFrameV1 {
  return {
    ...input,
    version: "1",
    id: input.id ?? `cframe_${hashStable([
      input.sessionId,
      input.taskId,
      input.turnId,
      input.promptCallId,
      input.desiredMode,
    ].filter(Boolean).join(":"))}`,
    evidenceRefs: dedupeById(input.evidenceRefs ?? []),
    toolResultRefs: dedupeById(input.toolResultRefs ?? []),
    graphSummaries: dedupeById(input.graphSummaries ?? []),
    runtimeMessages: input.runtimeMessages ?? [],
  };
}

export function decideContextOperation(frame: ContextFrameV1): ContextDecisionV1 {
  const selectedSources = dedupeDecisionSources([
    ...workingStateSources(frame.workingState),
    ...snapshotSources(frame.snapshot),
    ...evidenceSources(frame.evidenceRefs),
    ...toolSources(frame.toolResultRefs),
    ...graphSources(frame.graphSummaries),
    ...runtimeMessageSources(frame.runtimeMessages),
  ]);
  const selectedRefSet = new Set(selectedSources.map((source) => source.sourceRef));
  const canvasSourceRefs = collectCanvasSourceRefs(frame.activeCanvas);
  const selectedCanvasSourceRefs = canvasSourceRefs.filter((ref) => selectedRefSet.has(ref));
  const omittedCanvasSourceRefs = canvasSourceRefs.filter((ref) => !selectedRefSet.has(ref));
  const duplicateSourceRefs = findDuplicateSources(selectedSources, canvasSourceRefs);
  const conflicts = detectConflicts(frame);
  const action = chooseAction(frame, conflicts);
  const native = frame.tokenEstimates.native ?? 0;
  const selectedNative = frame.tokenEstimates.selectedNative ?? native;
  const injected = frame.tokenEstimates.injected ?? 0;
  const tokenDeltaEstimate = native > 0 ? native - selectedNative - injected : -injected;
  const risk = computeRisk(frame, conflicts, omittedCanvasSourceRefs);
  const expectedValue = computeExpectedValue(action, tokenDeltaEstimate, risk, selectedSources);

  return {
    version: "1",
    id: `cdec_${hashStable(`${frame.id}:${action}:${selectedSources.map((source) => source.sourceRef).join(",")}`)}`,
    frameId: frame.id,
    sessionId: frame.sessionId,
    taskId: frame.taskId,
    promptCallId: frame.promptCallId,
    action,
    confidence: Math.max(0.1, Math.min(0.95, 1 - risk)),
    expectedValue,
    risk,
    tokenDeltaEstimate,
    selectedSources,
    droppedSourceRefs: inferDroppedSourceRefs(frame, selectedRefSet),
    duplicateSourceRefs,
    conflicts,
    projection: {
      canvasMode: selectedCanvasSourceRefs.length > 0 ? "selected-refs" : frame.activeCanvas ? "summary" : "none",
      selectedCanvasSourceRefs,
      omittedCanvasSourceRefs,
      reason: frame.activeCanvas
        ? "canvas should project source refs selected by the context decision"
        : "no active canvas available",
    },
    reason: renderDecisionReason(action, frame, tokenDeltaEstimate, conflicts),
    createdAt: new Date().toISOString(),
  };
}

function workingStateSources(workingState: WorkingStateV1 | undefined): ContextDecisionSourceV1[] {
  if (!workingState) {
    return [];
  }
  const sources: ContextDecisionSourceV1[] = [{
    sourceRef: workingState.id,
    kind: "working-state",
    lane: "hard-section",
    confidence: workingState.currentIntent.confidence,
    reason: "current intent is the authoritative task belief",
  }];
  for (const ref of workingState.activeEvidenceRefs) {
    sources.push({
      sourceRef: ref,
      kind: "working-state",
      lane: "active-evidence",
      confidence: 0.85,
      reason: "evidence ref is active in working state",
    });
  }
  for (const file of workingState.workingSet.filePaths) {
    sources.push({
      sourceRef: file.path,
      kind: "working-state",
      lane: "working-set",
      confidence: file.confidence,
      reason: "file path is in current working set",
    });
  }
  return sources;
}

function snapshotSources(snapshot: ContextSnapshotV2 | undefined): ContextDecisionSourceV1[] {
  if (!snapshot) {
    return [];
  }
  return [
    ...snapshot.hardSections,
    ...snapshot.recentRawBlocks,
    ...snapshot.sessionExpandedBlocks,
    ...snapshot.foldedLongRangeBlocks,
  ].map((block) => sourceFromBlock(block));
}

function sourceFromBlock(block: ContextBlock): ContextDecisionSourceV1 {
  const lane = typeof block.metadata?.["lane"] === "string" ? String(block.metadata["lane"]) : undefined;
  return {
    sourceRef: block.sourceRef,
    kind: "snapshot-block",
    lane,
    confidence: block.score ?? laneConfidence(lane),
    reason: typeof block.metadata?.["inclusionReason"] === "string"
      ? String(block.metadata["inclusionReason"])
      : "context snapshot selected this block",
  };
}

function evidenceSources(evidenceRefs: SystemContextEvidenceRefV1[]): ContextDecisionSourceV1[] {
  const prioritized = [
    ...evidenceRefs.filter((evidence) => evidence.kind === "failure" || evidence.kind === "constraint"),
    ...evidenceRefs.filter((evidence) => evidence.kind !== "failure" && evidence.kind !== "constraint").slice(-3),
  ];
  return dedupeById(prioritized).slice(0, 8).map((evidence) => ({
    sourceRef: evidence.id,
    kind: "evidence-ref",
    lane: evidence.kind,
    confidence: evidence.confidence,
    reason: `${evidence.kind} evidence is available for this turn`,
  }));
}

function toolSources(toolRefs: ContextFrameToolResultRefV1[]): ContextDecisionSourceV1[] {
  const errorRefs = toolRefs.filter((ref) => ref.status === "error");
  const nonErrorRefs = toolRefs.filter((ref) => ref.status !== "error").slice(-3);
  return dedupeById([...errorRefs, ...nonErrorRefs]).slice(-6).map((ref) => ({
    sourceRef: ref.id,
    kind: "tool-result-ref",
    lane: ref.status === "error" ? "tool-error" : "tool-result",
    confidence: ref.status === "error" ? 0.9 : 0.75,
    reason: "tool result ref can represent raw tool output without replaying it",
  }));
}

function graphSources(graphSummaries: ContextFrameGraphSummaryV1[]): ContextDecisionSourceV1[] {
  return graphSummaries.slice(0, 8).map((summary) => ({
    sourceRef: summary.id,
    kind: "graph-node",
    lane: summary.kind,
    confidence: summary.status === "failed" ? 0.62 : 0.7,
    reason: "DAG graph node is relevant to the active task/session",
  }));
}

function runtimeMessageSources(messages: ContextFrameRuntimeMessageV1[]): ContextDecisionSourceV1[] {
  const candidates = messages.filter((message) => message.id || message.sourceRef);
  const latestUser = [...candidates].reverse().find((message) => message.role === "user");
  const latestAssistantOrTool = [...candidates].reverse().find((message) => message.role !== "user");
  const selected = dedupeRuntimeMessages([latestUser, latestAssistantOrTool].filter((message): message is ContextFrameRuntimeMessageV1 => Boolean(message)));
  return selected
    .map((message) => ({
      sourceRef: message.sourceRef ?? message.id ?? `message:${message.index}`,
      kind: "runtime-message",
      lane: message.role,
      confidence: message.role === "user" ? 0.95 : 0.65,
      reason: "recent runtime message remains an anchor for adapter-safe assembly",
    }));
}

function dedupeRuntimeMessages(messages: ContextFrameRuntimeMessageV1[]): ContextFrameRuntimeMessageV1[] {
  const seen = new Set<string>();
  const result: ContextFrameRuntimeMessageV1[] = [];
  for (const message of messages) {
    const key = message.sourceRef ?? message.id ?? `message:${message.index}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(message);
  }
  return result;
}

function collectCanvasSourceRefs(canvas: ContextFrameCanvasV1 | undefined): string[] {
  if (!canvas) {
    return [];
  }
  return dedupeStrings([
    canvas.id,
    ...(canvas.sourceGraphNodeIds ?? []),
    ...(canvas.sourceToolResultRefs ?? []),
    ...(canvas.sourceEvidenceRefs ?? []),
    ...(canvas.sourceEventIds ?? []),
  ]);
}

function chooseAction(frame: ContextFrameV1, conflicts: ContextDecisionV1["conflicts"]): ContextDecisionActionV1 {
  if (conflicts.some((conflict) => conflict.severity === "high")) {
    return "observe";
  }
  const signals = frame.strategySignals;
  if (
    frame.desiredMode === "replace"
    && signals?.replaceBehavior === "adaptive"
    && Number.isFinite(signals.plannedNetSavings)
    && (signals.plannedNetSavings ?? 0) <= 0
    && (signals.unsafeDropCount ?? 0) > 0
  ) {
    return "observe";
  }
  if (frame.desiredMode === "replace") {
    return frame.adapter.canModifyMessages || frame.adapter.canOwnAssemble ? "replace" : "observe";
  }
  if (frame.desiredMode === "inject") {
    return frame.adapter.canModifySystem || frame.adapter.canOwnAssemble ? "inject" : "observe";
  }
  return "observe";
}

function detectConflicts(frame: ContextFrameV1): ContextDecisionV1["conflicts"] {
  const conflicts: ContextDecisionV1["conflicts"] = [];
  const beliefGoal = normalizeText(frame.workingState?.currentIntent.userGoal);
  const taskGoal = normalizeText(frame.taskObjective);
  if (beliefGoal && taskGoal && beliefGoal !== taskGoal && tokenOverlapRatio(beliefGoal, taskGoal) < 0.35) {
    conflicts.push({
      kind: "goal-mismatch",
      severity: "medium",
      reason: "working state intent differs from task objective; canvas should prefer working state",
    });
  }
  if (frame.activeCanvas && !frame.workingState) {
    conflicts.push({
      kind: "canvas-without-belief",
      severity: "medium",
      reason: "canvas exists without a working state authority",
    });
  }
  if ((frame.strategySignals?.unsafeDropCount ?? 0) > 0) {
    conflicts.push({
      kind: "unsafe-drop",
      severity: "medium",
      reason: "prompt assembly would drop native messages that are not sufficiently covered",
    });
  }
  if ((frame.strategySignals?.coverageGateBlockedCount ?? 0) > 0) {
    conflicts.push({
      kind: "coverage-gate-blocked",
      severity: "medium",
      reason: "coverage gate blocked restoring one or more risky native messages under token pressure",
    });
  }
  if (
    frame.desiredMode === "replace"
    && Number.isFinite(frame.strategySignals?.plannedNetSavings)
    && (frame.strategySignals?.plannedNetSavings ?? 0) < 0
  ) {
    conflicts.push({
      kind: "negative-net-savings",
      severity: "medium",
      reason: "planned replacement would spend more tokens after injected context",
    });
  }
  if (
    Number.isFinite(frame.strategySignals?.adapterHookConfidence)
    && (frame.strategySignals?.adapterHookConfidence ?? 1) < 0.6
  ) {
    conflicts.push({
      kind: "adapter-hook-low-confidence",
      severity: "medium",
      reason: "adapter hook coverage is not stable enough for aggressive context replacement",
    });
  }
  return conflicts;
}

function inferDroppedSourceRefs(frame: ContextFrameV1, selectedRefSet: Set<string>): string[] {
  return dedupeStrings([
    ...(frame.snapshot?.droppedBlockRefs ?? []),
    ...collectCanvasSourceRefs(frame.activeCanvas).filter((ref) => !selectedRefSet.has(ref)),
  ]);
}

function findDuplicateSources(sources: ContextDecisionSourceV1[], canvasRefs: string[]): ContextDecisionV1["duplicateSourceRefs"] {
  const byRef = new Map<string, Set<string>>();
  for (const source of sources) {
    const kinds = byRef.get(source.sourceRef) ?? new Set<string>();
    kinds.add(source.kind);
    byRef.set(source.sourceRef, kinds);
  }
  for (const ref of canvasRefs) {
    const kinds = byRef.get(ref) ?? new Set<string>();
    kinds.add("canvas-node");
    byRef.set(ref, kinds);
  }
  return [...byRef.entries()]
    .filter(([, kinds]) => kinds.size > 1)
    .map(([sourceRef, kinds]) => ({ sourceRef, kinds: [...kinds].sort() }));
}

function computeRisk(
  frame: ContextFrameV1,
  conflicts: ContextDecisionV1["conflicts"],
  omittedCanvasSourceRefs: string[],
): number {
  let risk = 0.1;
  risk += conflicts.reduce((sum, conflict) => sum + (conflict.severity === "high" ? 0.45 : conflict.severity === "medium" ? 0.2 : 0.08), 0);
  if (frame.desiredMode === "replace" && !frame.adapter.canOwnAssemble) {
    risk += 0.12;
  }
  const signals = frame.strategySignals;
  if ((signals?.unsafeDropCount ?? 0) > 0) {
    risk += Math.min(0.28, (signals?.unsafeDropCount ?? 0) * 0.09);
  }
  if ((signals?.coverageGateBlockedCount ?? 0) > 0) {
    risk += Math.min(0.18, (signals?.coverageGateBlockedCount ?? 0) * 0.08);
  }
  if (Number.isFinite(signals?.plannedNetSavings) && (signals?.plannedNetSavings ?? 0) < 0) {
    risk += 0.16;
  }
  if (Number.isFinite(signals?.adapterHookConfidence)) {
    risk += Math.max(0, 0.75 - (signals?.adapterHookConfidence ?? 0.75)) * 0.25;
  }
  if ((signals?.recentErrorCount ?? 0) >= 2 && (signals?.recentWriteCount ?? 0) === 0) {
    risk += 0.08;
  }
  if (omittedCanvasSourceRefs.length > 0) {
    risk += Math.min(0.18, omittedCanvasSourceRefs.length * 0.02);
  }
  return Math.max(0, Math.min(0.95, risk));
}

function computeExpectedValue(
  action: ContextDecisionActionV1,
  tokenDeltaEstimate: number,
  risk: number,
  sources: ContextDecisionSourceV1[],
): number {
  const tokenValue = tokenDeltaEstimate > 0 ? Math.min(0.4, tokenDeltaEstimate / 4000) : Math.max(-0.35, tokenDeltaEstimate / 4000);
  const sourceValue = Math.min(0.35, sources.filter((source) => source.confidence >= 0.75).length * 0.025);
  const actionValue = action === "observe" ? 0 : action === "replace" ? 0.2 : 0.12;
  return Number((actionValue + tokenValue + sourceValue - risk).toFixed(3));
}

function renderDecisionReason(
  action: ContextDecisionActionV1,
  frame: ContextFrameV1,
  tokenDeltaEstimate: number,
  conflicts: ContextDecisionV1["conflicts"],
): string {
  if (action === "observe") {
    return conflicts.length
      ? `observe because ${conflicts[0].reason}`
      : "observe without prompt mutation";
  }
  const tokenPart = tokenDeltaEstimate >= 0
    ? `estimated token savings ${tokenDeltaEstimate}`
    : `estimated token overhead ${Math.abs(tokenDeltaEstimate)}`;
  return `${action} requested by ${frame.adapter.runtime} ${frame.desiredMode} path with ${tokenPart}`;
}

function laneConfidence(lane: string | undefined): number {
  switch (lane) {
    case "hard-section":
      return 0.92;
    case "recent-raw":
      return 0.82;
    case "session-expanded":
      return 0.74;
    case "folded-long-range":
      return 0.62;
    default:
      return 0.65;
  }
}

function dedupeDecisionSources(sources: ContextDecisionSourceV1[]): ContextDecisionSourceV1[] {
  const byRef = new Map<string, ContextDecisionSourceV1>();
  for (const source of sources.filter((item) => item.sourceRef)) {
    const existing = byRef.get(source.sourceRef);
    if (!existing || shouldReplaceSource(existing, source)) {
      byRef.set(source.sourceRef, source);
    }
  }
  return [...byRef.values()];
}

function shouldReplaceSource(existing: ContextDecisionSourceV1, candidate: ContextDecisionSourceV1): boolean {
  const existingPriority = sourceAuthorityPriority(existing.kind);
  const candidatePriority = sourceAuthorityPriority(candidate.kind);
  if (candidatePriority !== existingPriority) {
    return candidatePriority > existingPriority;
  }
  return candidate.confidence > existing.confidence;
}

function sourceAuthorityPriority(kind: ContextDecisionSourceV1["kind"]): number {
  switch (kind) {
    case "working-state":
      return 6;
    case "evidence-ref":
      return 5;
    case "tool-result-ref":
      return 5;
    case "snapshot-block":
      return 4;
    case "graph-node":
      return 3;
    case "runtime-message":
      return 2;
    case "canvas-node":
      return 1;
    default:
      return 0;
  }
}

function dedupeById<T extends { id: string }>(values: T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const value of values) {
    if (!value?.id || seen.has(value.id)) {
      continue;
    }
    seen.add(value.id);
    result.push(value);
  }
  return result;
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))];
}

function normalizeText(value: string | undefined): string {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function tokenOverlapRatio(left: string, right: string): number {
  const leftTokens = new Set(tokenize(left));
  const rightTokens = new Set(tokenize(right));
  if (leftTokens.size === 0 || rightTokens.size === 0) {
    return 0;
  }
  const overlap = [...leftTokens].filter((token) => rightTokens.has(token)).length;
  return overlap / Math.min(leftTokens.size, rightTokens.size);
}

function tokenize(value: string): string[] {
  return value
    .split(/[^a-z0-9_./-]+/i)
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length >= 4);
}

function hashStable(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
