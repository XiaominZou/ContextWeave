import { nextId } from "./ids";
import { selectFoldingCandidates } from "./session-folding-policy";
import type {
  BuildFoldedTurnResultV1,
  ExpandedSessionSliceV1,
  FoldedTurnContextV1,
  LongRangeFoldSnapshotV1,
  ObservationV1,
  SystemContextEvidenceRefV1,
  TurnContextV1,
  WorkingStateV1,
} from "./system-context-types";

interface BuildFoldedTurnContextInput {
  turn: TurnContextV1;
  workingState: WorkingStateV1;
  observations?: ObservationV1[];
  taskTitle?: string;
  taskSummary?: string;
  dependencySummaries?: Array<{ id: string; summary: string }>;
  runSummaries?: Array<{ id: string; summary: string; runId?: string }>;
  memorySummaries?: Array<{ id: string; summary: string }>;
  evidenceRefs?: SystemContextEvidenceRefV1[];
  longRangeFolds?: LongRangeFoldSnapshotV1[];
}

export async function buildFoldedTurnContext(input: BuildFoldedTurnContextInput): Promise<BuildFoldedTurnResultV1> {
  const generatedAt = new Date().toISOString();
  const memoryCandidates = (input.memorySummaries ?? []).map((memory) => ({
    id: memory.id,
    kind: "memory" as const,
    text: memory.summary,
    sourceRef: memory.id,
  }));
  const dependencyCandidates = (input.dependencySummaries ?? []).map((dependency) => ({
    id: dependency.id,
    kind: "task-summary" as const,
    text: dependency.summary,
    sourceRef: dependency.id,
  }));
  const runSummaryCandidates = (input.runSummaries ?? []).map((runSummary) => ({
    id: runSummary.id,
    kind: "run-summary" as const,
    text: runSummary.summary,
    sourceRef: runSummary.id,
  }));
  const evidenceCandidates = (input.evidenceRefs ?? []).map((evidence) => ({
    id: evidence.id,
    kind: "evidence" as const,
    text: `${evidence.kind} ${evidence.subject} ${evidence.claim}`,
    sourceRef: evidence.id,
  }));
  const summaryParts = [
    input.taskTitle ? `Task: ${input.taskTitle}` : "",
    input.workingState.currentIntent.userGoal ? `Intent: ${input.workingState.currentIntent.userGoal}` : "",
    input.taskSummary ? `Summary: ${input.taskSummary}` : "",
    input.workingState.activeConstraints.length
      ? `Constraints: ${input.workingState.activeConstraints.slice(-3).map((item) => item.text).join("; ")}`
      : "",
    input.workingState.openQuestions.length
      ? `Open questions: ${input.workingState.openQuestions.slice(-3).map((item) => item.text).join("; ")}`
      : "",
    input.workingState.workingSet.moduleHints.length
      ? `Module hints: ${input.workingState.workingSet.moduleHints.slice(-3).map((item) => item.name).join(", ")}`
      : "",
    ...(input.dependencySummaries ?? []).slice(0, 2).map((dependency) => `Dependency: ${dependency.summary}`),
  ].filter(Boolean);

  const expandedSlices: ExpandedSessionSliceV1[] = [];
  if (input.taskSummary) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [input.turn.taskId],
      sourceRunIds: [],
      sourceSpanIds: [],
      evidenceRefs: [],
      decisionRefs: [],
      reason: "intent-match",
      summaryText: input.taskSummary,
      selectedBlockRefs: [],
    });
  }
  for (const memory of input.memorySummaries ?? []) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: input.workingState.activeTaskIds,
      sourceRunIds: [],
      sourceSpanIds: [],
      evidenceRefs: [],
      decisionRefs: [memory.id],
      reason: "recent-thread-support",
      summaryText: `Memory: ${memory.summary}`,
      selectedBlockRefs: [memory.id],
    });
  }
  for (const dependency of input.dependencySummaries ?? []) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [dependency.id],
      sourceRunIds: [],
      sourceSpanIds: [],
      evidenceRefs: [],
      decisionRefs: [dependency.id],
      reason: "dependency-match",
      summaryText: `Dependency summary: ${dependency.summary}`,
      selectedBlockRefs: [dependency.id],
    });
  }
  for (const runSummary of input.runSummaries ?? []) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [input.turn.taskId],
      sourceRunIds: runSummary.runId ? [runSummary.runId] : [runSummary.id],
      sourceSpanIds: [],
      evidenceRefs: [],
      decisionRefs: [runSummary.id],
      reason: "recent-thread-support",
      summaryText: `Prior run summary: ${runSummary.summary}`,
      selectedBlockRefs: [runSummary.id],
    });
  }
  for (const evidence of input.evidenceRefs ?? []) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [input.turn.taskId],
      sourceRunIds: evidence.sourceRunId ? [evidence.sourceRunId] : [],
      sourceSpanIds: [],
      evidenceRefs: [evidence.id],
      decisionRefs: [],
      reason: evidence.kind === "constraint" ? "constraint-match" : "recent-thread-support",
      summaryText: `Evidence (${evidence.kind}): ${evidence.subject} - ${evidence.claim}`,
      selectedBlockRefs: [],
    });
  }
  if (input.workingState.activeConstraints.length) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [input.turn.taskId],
      sourceRunIds: [],
      sourceSpanIds: [],
      evidenceRefs: [],
      decisionRefs: [],
      reason: "constraint-match",
      summaryText: `Active constraints: ${input.workingState.activeConstraints.slice(-3).map((item) => item.text).join("; ")}`,
      selectedBlockRefs: [],
    });
  }
  const suppressedTopics = input.observations?.filter((observation) => observation.kind === "suppression") ?? [];
  if (suppressedTopics.length) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [input.turn.taskId],
      sourceRunIds: [],
      sourceSpanIds: suppressedTopics.map((observation) => observation.sourceRef ?? observation.text),
      evidenceRefs: [],
      decisionRefs: [],
      reason: "suppression-match",
      summaryText: `Suppressed topics: ${suppressedTopics.map((item) => item.text).join("; ")}`,
      selectedBlockRefs: [],
    });
  }
  const recentHandoffs = input.observations?.filter((observation) => observation.kind === "recent-thread-support") ?? [];
  for (const handoff of recentHandoffs.slice(-1)) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [input.turn.taskId],
      sourceRunIds: [],
      sourceSpanIds: [handoff.sourceRef ?? handoff.text],
      evidenceRefs: [],
      decisionRefs: [],
      reason: "recent-thread-support",
      summaryText: `Recent handoff: ${handoff.text}`,
      selectedBlockRefs: [],
    });
  }
  const failureObservations = input.observations?.filter((observation) => observation.kind === "failure") ?? [];
  if (failureObservations.length) {
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [input.turn.taskId],
      sourceRunIds: [],
      sourceSpanIds: failureObservations.map((observation) => observation.sourceRef ?? observation.text),
      evidenceRefs: [],
      decisionRefs: [],
      reason: "failure-thread",
      summaryText: `Recent failure thread: ${failureObservations.map((item) => item.text).join(" | ")}`,
      selectedBlockRefs: [],
    });
  }
  if (input.workingState.workingSet.moduleHints.length || input.workingState.workingSet.filePaths.length) {
    const focusBits = [
      input.workingState.workingSet.filePaths.length
        ? `Files: ${input.workingState.workingSet.filePaths.slice(-4).map((item) => item.path).join(", ")}`
        : "",
      input.workingState.workingSet.moduleHints.length
        ? `Modules: ${input.workingState.workingSet.moduleHints.slice(-4).map((item) => item.name).join(", ")}`
        : "",
    ].filter(Boolean);
    expandedSlices.push({
      version: "1",
      id: nextId("slice"),
      sessionId: input.turn.sessionId,
      turnId: input.turn.turnId,
      generatedAt,
      sourceTaskIds: [input.turn.taskId],
      sourceRunIds: [],
      sourceSpanIds: [],
      evidenceRefs: [],
      decisionRefs: [],
      reason: "working-set-match",
      summaryText: `Current focus: ${focusBits.join(" | ")}`,
      selectedBlockRefs: [],
    });
  }

  const decision = selectFoldingCandidates({
    workingState: input.workingState,
    candidates: [...memoryCandidates, ...dependencyCandidates, ...runSummaryCandidates, ...evidenceCandidates],
    longRangeFolds: input.longRangeFolds,
    expandedSlices,
  });
  const selectedCandidateRefs = decision.selectedCandidates.map((candidate) => candidate.sourceRef);
  const selectedMemoryRefs = decision.selectedCandidates
    .filter((candidate) => candidate.kind === "memory")
    .map((candidate) => candidate.sourceRef);
  const selectedExpandedSlices = decision.expandedSlices.filter((slice) => {
    if (
      slice.reason === "intent-match" ||
      slice.reason === "constraint-match" ||
      slice.reason === "suppression-match" ||
      slice.reason === "failure-thread" ||
      slice.reason === "working-set-match"
    ) {
      return true;
    }
    const references = [...slice.selectedBlockRefs, ...slice.decisionRefs, ...slice.evidenceRefs];
    if (references.length === 0) {
      return true;
    }
    return references.some((ref) => selectedCandidateRefs.includes(ref) || input.workingState.activeEvidenceRefs.includes(ref));
  });
  const foldedTurn: FoldedTurnContextV1 = {
    version: "1",
    id: nextId("fold"),
    turnId: input.turn.turnId,
    generatedAt,
    workspaceId: input.turn.workspaceId,
    sessionId: input.turn.sessionId,
    taskId: input.turn.taskId,
    anchorUserMessageId: input.turn.anchorUserMessageId,
    summaryText: summaryParts.join("\n"),
    activeTaskIds: input.workingState.activeTaskIds,
    selectedBlockRefs: selectedExpandedSlices.map((slice) => slice.id),
    droppedBlockRefs: [],
    evidenceRefs: input.workingState.activeEvidenceRefs,
    memoryRefs: selectedMemoryRefs,
    laneHints: {
      recentRawBudget: 25000,
      sessionExpandedBudget: 42000,
      foldedLongRangeBudget: 15000,
    },
  };

  return {
    foldedTurn,
    expandedSlices: selectedExpandedSlices,
    selectedEvidenceRefs: input.workingState.activeEvidenceRefs,
    selectedMemoryRefs,
    selectedLongRangeFolds: decision.selectedLongRangeFolds,
  };
}
