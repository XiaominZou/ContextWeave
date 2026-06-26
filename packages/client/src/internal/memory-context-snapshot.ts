import type {
  Artifact,
  CapabilityPolicy,
  ContextBlock,
  ContextSnapshot,
  MemorySearchHit,
  Run,
  Session,
  Task,
} from "@ctx/core";
import type { MemoryAPI, PlatformStore } from "../contracts";
import { nextId } from "./ids";
import type {
  ContextSnapshotV2,
  ExpandedSessionSliceV1,
  LaneBudgetPolicyV1,
  LongRangeFoldSnapshotV1,
  RecentRawSpanV1,
  SystemContextEvidenceRefV1,
  TurnContextV1,
  WorkingStateV1,
} from "./system-context-types";
import {
  readSessionGraphIndex,
  readTaskGraphIndex,
  selectGraphAwareContextBlocks,
} from "./session-graph";
import { readSessionSummary } from "./session-derived-context";
import { readNativeTaskMirror } from "./task-native-mirror";
import { readRunSummary, readTaskSummary } from "./task-derived-context";

const DEFAULT_MEMORY_RESULT_LIMIT = 5;
const DEFAULT_RUN_SUMMARY_LIMIT = 3;
const DEFAULT_CONTEXT_TOKEN_BUDGET = 900;
const SUMMARY_ONLY_PROMPT_TOKEN_BUDGET = 64;
const DEFAULT_CONTEXT_V2_TOTAL_BUDGET = 100_000;
const DEFAULT_CONTEXT_V2_LANE_POLICIES = {
  recentRaw: { lane: "recent-raw", minBudget: 12_000, targetBudget: 25_000, maxBudget: 30_000, borrowPriority: 3 },
  sessionExpanded: { lane: "session-expanded", minBudget: 20_000, targetBudget: 42_000, maxBudget: 55_000, borrowPriority: 2 },
  foldedLongRange: { lane: "folded-long-range", minBudget: 6_000, targetBudget: 15_000, maxBudget: 25_000, borrowPriority: 1 },
} satisfies Record<string, LaneBudgetPolicyV1>;

interface ContextCollectorInput {
  run: Run;
  task: Task;
  policy: CapabilityPolicy;
  memoryApi: MemoryAPI;
  store: PlatformStore;
  preloadedMemoryHits?: MemorySearchHit[];
}

type ContextBlockCollector = (input: ContextCollectorInput) => Promise<ContextBlock[]>;

export async function maybeBuildRunContextSnapshot(input: ContextCollectorInput): Promise<ContextSnapshot | null> {
  if (input.policy.context === "native") {
    return null;
  }

  return buildContextSnapshot(input);
}

export async function buildContextSnapshot(input: ContextCollectorInput): Promise<ContextSnapshot> {
  const collectors: ContextBlockCollector[] = [
    collectPreloadedMemoryBlocks,
    collectTaskBlocks,
    collectTaskSummaryBlocks,
    collectDependencyTaskSummaryBlocks,
    collectRunSummaryBlocks,
    collectSessionSummaryBlocks,
    collectArtifactBlocks,
    collectMemoryBlocks,
  ];

  const collected = await Promise.all(collectors.map((collector) => collector(input)));
  const selection = selectGraphAwareContextBlocks({
    run: input.run,
    task: input.task,
    blocks: collected.flat(),
  });
  const budgeted = applyContextTokenBudget(selection.included, input.task.id);
  const blocks = budgeted.included;
  const totalTokens = blocks.reduce((sum, block) => sum + estimatePromptTokens(block), 0);
  const createdAt = new Date().toISOString();

  return {
    id: nextId("ctx"),
    workspaceId: input.run.workspaceId,
    sessionId: input.run.sessionId,
    taskId: input.run.taskId,
    blocks,
    tokenEstimate: totalTokens,
    explanation: {
      included: blocks.map((block) => ({
        blockId: block.id,
        reason: renderInclusionReason(block),
        tokens: estimatePromptTokens(block),
      })),
      excluded: [...selection.excluded, ...budgeted.excluded],
      totalTokens,
    },
    createdAt,
  };
}

export async function buildContextSnapshotV2FromSources(input: {
  turn: TurnContextV1;
  workingState: WorkingStateV1;
  recentRaw: RecentRawSpanV1[];
  expandedSlices: ExpandedSessionSliceV1[];
  longRangeFolds: LongRangeFoldSnapshotV1[];
  evidenceRefs: SystemContextEvidenceRefV1[];
}): Promise<ContextSnapshotV2> {
  const hardSections = buildHardSectionBlocks(input.workingState);

  const recentRawBlocks: ContextBlock[] = input.recentRaw.map((span) => ({
    id: nextId("ctxblk"),
    kind: "message",
    title: span.kind,
    content: span.summaryText ?? "",
    sourceRef: span.id,
    tokenEstimate: span.tokenEstimate,
    metadata: {
      lane: "recent-raw",
      inclusionReason: "recent raw span preserved for continuity",
    },
  }));

  const sessionExpandedBlocks: ContextBlock[] = input.expandedSlices.map((slice) => ({
    id: nextId("ctxblk"),
    kind: "message",
    title: "Session Expanded",
    content: slice.summaryText,
    sourceRef: slice.id,
    tokenEstimate: estimateTokens(slice.summaryText),
    metadata: {
      lane: "session-expanded",
      inclusionReason: "session-relevant expanded slice",
    },
  }));
  const referencedEvidence = input.evidenceRefs.filter((evidence) =>
    input.expandedSlices.some((slice) => slice.evidenceRefs.includes(evidence.id))
  );
  sessionExpandedBlocks.push(
    ...referencedEvidence.map((evidence) => ({
      id: nextId("ctxblk"),
      kind: "message" as const,
      title: `Evidence: ${evidence.kind}`,
      content: `${evidence.subject}: ${evidence.claim}`,
      sourceRef: evidence.id,
      tokenEstimate: estimateTokens(`${evidence.subject}: ${evidence.claim}`),
      metadata: {
        lane: "session-expanded",
        inclusionReason: "active evidence selected into session-expanded context",
      },
    })),
  );

  const foldedLongRangeBlocks: ContextBlock[] = input.longRangeFolds
    .filter((fold) => !fold.invalidatedAt && !fold.supersededBy)
    .map((fold) => ({
    id: nextId("ctxblk"),
    kind: "message",
    title: "Folded Long Range",
    content: fold.foldedSummary,
    sourceRef: fold.id,
    tokenEstimate: estimateTokens(fold.foldedSummary),
    metadata: {
      lane: "folded-long-range",
      inclusionReason: "u-fold long-range snapshot",
      retentionAction: "summary-only",
    },
  }));

  const budgeted = applyContextSnapshotV2Budget({
    hardSections,
    recentRawBlocks,
    sessionExpandedBlocks,
    foldedLongRangeBlocks,
    totalBudget: DEFAULT_CONTEXT_V2_TOTAL_BUDGET,
  });

  return {
    version: "2",
    snapshotId: nextId("ctxv2"),
    turnId: input.turn.turnId,
    workingStateId: input.workingState.id,
    generatedAt: new Date().toISOString(),
    hardSections: budgeted.hardSections,
    recentRawBlocks: budgeted.recentRawBlocks,
    sessionExpandedBlocks: budgeted.sessionExpandedBlocks,
    foldedLongRangeBlocks: budgeted.foldedLongRangeBlocks,
    droppedBlockRefs: budgeted.droppedBlockRefs,
    tokenUsage: budgeted.tokenUsage,
  };
}

function buildHardSectionBlocks(workingState: WorkingStateV1): ContextBlock[] {
  const goalModelLines = buildGoalModelLines(workingState);
  const blocks: ContextBlock[] = [
    {
      id: nextId("ctxblk"),
      kind: "system",
      title: "Current Intent",
      content: goalModelLines.length ? goalModelLines.join("\n") : workingState.currentIntent.userGoal,
      sourceRef: workingState.id,
      tokenEstimate: estimateTokens(goalModelLines.length ? goalModelLines.join("\n") : workingState.currentIntent.userGoal),
      metadata: {
        lane: "hard-section",
        inclusionReason: "root goal, current subgoal, and drift-aware working intent",
      },
    },
  ];

  const activeConstraints = workingState.activeConstraints
    .slice(-3)
    .map((item) => item.text);
  if (activeConstraints.length) {
    const content = activeConstraints.join("\n");
    blocks.push({
      id: nextId("ctxblk"),
      kind: "system",
      title: "Active Constraints",
      content,
      sourceRef: workingState.id,
      tokenEstimate: estimateTokens(content),
      metadata: {
        lane: "hard-section",
        inclusionReason: "active constraints from working state",
      },
    });
  }

  const openQuestions = workingState.openQuestions
    .slice(-3)
    .map((item) => item.text);
  if (openQuestions.length) {
    const content = openQuestions.join("\n");
    blocks.push({
      id: nextId("ctxblk"),
      kind: "system",
      title: "Open Questions",
      content,
      sourceRef: workingState.id,
      tokenEstimate: estimateTokens(content),
      metadata: {
        lane: "hard-section",
        inclusionReason: "active failure hints and open questions",
      },
    });
  }

  const workingSetLines = buildWorkingSetLines(workingState);
  if (workingSetLines.length) {
    const content = workingSetLines.join("\n");
    blocks.push({
      id: nextId("ctxblk"),
      kind: "system",
      title: "Working Set",
      content,
      sourceRef: workingState.id,
      tokenEstimate: estimateTokens(content),
      metadata: {
        lane: "hard-section",
        inclusionReason: "active working set inferred from recent observations",
      },
    });
  }

  return blocks;
}

function buildGoalModelLines(workingState: WorkingStateV1): string[] {
  const model = workingState.goalModel;
  if (!model) {
    return [];
  }
  const latestDriftSignal = model.driftSignals.slice(-1)[0];
  return [
    `Root goal: ${model.rootGoal}`,
    model.currentSubgoal && model.currentSubgoal !== model.rootGoal
      ? `Current subgoal: ${model.currentSubgoal}`
      : undefined,
    model.doneCriteria.length ? `Done criteria: ${model.doneCriteria.slice(-4).join("; ")}` : undefined,
    latestDriftSignal ? `Goal drift signal: ${latestDriftSignal.kind} (${latestDriftSignal.confidence}) ${latestDriftSignal.text}` : undefined,
  ].filter((value): value is string => Boolean(value));
}

function buildWorkingSetLines(workingState: WorkingStateV1): string[] {
  const filePaths = workingState.workingSet.filePaths.slice(-4).map((entry) => entry.path);
  const moduleHints = workingState.workingSet.moduleHints.slice(-4).map((entry) => entry.name);
  const artifactIds = workingState.workingSet.artifactIds.slice(-3).map((entry) => entry.id);
  return [
    filePaths.length ? `Files: ${filePaths.join(", ")}` : undefined,
    moduleHints.length ? `Modules: ${moduleHints.join(", ")}` : undefined,
    artifactIds.length ? `Artifacts: ${artifactIds.join(", ")}` : undefined,
  ].filter((value): value is string => Boolean(value));
}

function applyContextSnapshotV2Budget(input: {
  hardSections: ContextBlock[];
  recentRawBlocks: ContextBlock[];
  sessionExpandedBlocks: ContextBlock[];
  foldedLongRangeBlocks: ContextBlock[];
  totalBudget: number;
}): {
  hardSections: ContextBlock[];
  recentRawBlocks: ContextBlock[];
  sessionExpandedBlocks: ContextBlock[];
  foldedLongRangeBlocks: ContextBlock[];
  droppedBlockRefs: string[];
  tokenUsage: ContextSnapshotV2["tokenUsage"];
} {
  const hardSections = input.hardSections;
  const hardSectionTokens = hardSections.reduce((sum, block) => sum + estimatePromptTokens(block), 0);
  const droppedBlockRefs: string[] = [];

  const recentRawSelection = selectBlocksWithinBudget(input.recentRawBlocks, DEFAULT_CONTEXT_V2_LANE_POLICIES.recentRaw.targetBudget);
  const sessionExpandedSelection = selectBlocksWithinBudget(
    input.sessionExpandedBlocks,
    DEFAULT_CONTEXT_V2_LANE_POLICIES.sessionExpanded.targetBudget,
  );
  const foldedLongRangeSelection = selectBlocksWithinBudget(
    input.foldedLongRangeBlocks,
    DEFAULT_CONTEXT_V2_LANE_POLICIES.foldedLongRange.targetBudget,
  );

  let recentRawBlocks = recentRawSelection.included;
  let sessionExpandedBlocks = sessionExpandedSelection.included;
  let foldedLongRangeBlocks = foldedLongRangeSelection.included;
  let remainingBudget = Math.max(
    0,
    input.totalBudget -
      hardSectionTokens -
      recentRawSelection.usedTokens -
      sessionExpandedSelection.usedTokens -
      foldedLongRangeSelection.usedTokens,
  );

  const laneBorrowPlan = [
    {
      lane: DEFAULT_CONTEXT_V2_LANE_POLICIES.recentRaw,
      selection: recentRawSelection,
      assign: (blocks: ContextBlock[]) => {
        recentRawBlocks = blocks;
      },
    },
    {
      lane: DEFAULT_CONTEXT_V2_LANE_POLICIES.sessionExpanded,
      selection: sessionExpandedSelection,
      assign: (blocks: ContextBlock[]) => {
        sessionExpandedBlocks = blocks;
      },
    },
    {
      lane: DEFAULT_CONTEXT_V2_LANE_POLICIES.foldedLongRange,
      selection: foldedLongRangeSelection,
      assign: (blocks: ContextBlock[]) => {
        foldedLongRangeBlocks = blocks;
      },
    },
  ].sort((left, right) => right.lane.borrowPriority - left.lane.borrowPriority);

  for (const entry of laneBorrowPlan) {
    const borrowed = borrowLaneOverflow(entry.selection, entry.lane.maxBudget, remainingBudget);
    entry.assign(borrowed.included);
    remainingBudget -= borrowed.addedTokens;
    droppedBlockRefs.push(...borrowed.dropped.map((block) => block.sourceRef));
  }

  const tokenUsage = {
    hardSections: hardSectionTokens,
    recentRaw: recentRawBlocks.reduce((sum, block) => sum + estimatePromptTokens(block), 0),
    sessionExpanded: sessionExpandedBlocks.reduce((sum, block) => sum + estimatePromptTokens(block), 0),
    foldedLongRange: foldedLongRangeBlocks.reduce((sum, block) => sum + estimatePromptTokens(block), 0),
    total: 0,
  };
  tokenUsage.total = tokenUsage.hardSections + tokenUsage.recentRaw + tokenUsage.sessionExpanded + tokenUsage.foldedLongRange;

  return {
    hardSections,
    recentRawBlocks,
    sessionExpandedBlocks,
    foldedLongRangeBlocks,
    droppedBlockRefs,
    tokenUsage,
  };
}

function selectBlocksWithinBudget(
  blocks: ContextBlock[],
  budget: number,
): {
  included: ContextBlock[];
  overflow: ContextBlock[];
  usedTokens: number;
} {
  const included: ContextBlock[] = [];
  const overflow: ContextBlock[] = [];
  let usedTokens = 0;

  for (const block of blocks) {
    const blockTokens = estimatePromptTokens(block);
    if (usedTokens + blockTokens <= budget) {
      included.push(block);
      usedTokens += blockTokens;
      continue;
    }
    overflow.push(block);
  }

  return { included, overflow, usedTokens };
}

function borrowLaneOverflow(
  selection: {
    included: ContextBlock[];
    overflow: ContextBlock[];
    usedTokens: number;
  },
  laneMaxBudget: number,
  remainingBudget: number,
): {
  included: ContextBlock[];
  addedTokens: number;
  dropped: ContextBlock[];
} {
  const included = [...selection.included];
  const dropped: ContextBlock[] = [];
  let laneTokens = selection.usedTokens;
  let addedTokens = 0;

  for (const block of selection.overflow) {
    const blockTokens = estimatePromptTokens(block);
    const canFitLane = laneTokens + blockTokens <= laneMaxBudget;
    const canFitTotal = addedTokens + blockTokens <= remainingBudget;
    if (canFitLane && canFitTotal) {
      included.push(block);
      laneTokens += blockTokens;
      addedTokens += blockTokens;
      continue;
    }
    dropped.push(block);
  }

  return { included, addedTokens, dropped };
}

async function collectPreloadedMemoryBlocks(input: ContextCollectorInput): Promise<ContextBlock[]> {
  if (input.policy.memory !== "platform") {
    return [];
  }

  return (input.preloadedMemoryHits ?? []).map((hit) => buildMemoryContextBlock(hit, "session-preload"));
}

async function collectTaskBlocks(input: ContextCollectorInput): Promise<ContextBlock[]> {
  return [buildTaskContextBlock(input)];
}

async function collectTaskSummaryBlocks(input: ContextCollectorInput): Promise<ContextBlock[]> {
  const summary = readTaskSummary(input.task);
  if (!summary) {
    return [];
  }

  return [
    {
      id: nextId("ctxblk"),
      kind: "task",
      title: `${input.task.title} summary`,
      content: summary.summaryText,
      sourceRef: input.task.id,
      tokenEstimate: estimateTokens(summary.summaryText),
      metadata: {
        taskId: input.task.id,
        sourceTaskId: input.task.id,
        sourceType: "task-summary",
        inclusionReason: "task summary from prior task runs",
        graphDistance: 0,
        evidenceValue: 0.95,
        freshnessTs: summary.generatedAt,
        status: input.task.status,
      },
    },
  ];
}

async function collectDependencyTaskSummaryBlocks(input: ContextCollectorInput): Promise<ContextBlock[]> {
  const dependencyIds = readDependencyTaskIds(input.task);
  if (dependencyIds.length === 0) {
    return [];
  }

  const blocks: ContextBlock[] = [];
  for (const dependencyTaskId of dependencyIds) {
    const dependencyTask = input.store.getTask(dependencyTaskId);
    if (!dependencyTask) {
      continue;
    }
    const summary = readTaskSummary(dependencyTask);
    if (!summary) {
      continue;
    }
    blocks.push({
      id: nextId("ctxblk"),
      kind: "task",
      title: `${dependencyTask.title} dependency summary`,
      content: summary.summaryText,
      sourceRef: dependencyTask.id,
      tokenEstimate: estimateTokens(summary.summaryText),
      metadata: {
        taskId: dependencyTask.id,
        sourceTaskId: dependencyTask.id,
        sourceType: "dependency-task-summary",
        inclusionReason: "dependency task summary expanded by session graph",
        graphDistance: 1,
        evidenceValue: 0.88,
        freshnessTs: summary.generatedAt,
        status: dependencyTask.status,
      },
    });
  }

  return blocks;
}

async function collectRunSummaryBlocks(input: ContextCollectorInput): Promise<ContextBlock[]> {
  if (input.policy.contextHints?.suppressRunSummaries) {
    return [];
  }

  const summaries = input.store
    .listRunsByTask(input.task.id)
    .filter((run) => run.id !== input.run.id)
    .map((run) => ({ run, summary: readRunSummary(run) }))
    .filter((entry): entry is { run: Run; summary: NonNullable<ReturnType<typeof readRunSummary>> } => Boolean(entry.summary))
    .sort((left, right) => sortRunByRecency(right.run).localeCompare(sortRunByRecency(left.run)))
    .slice(0, DEFAULT_RUN_SUMMARY_LIMIT);

  return summaries.map(({ run, summary }) => ({
    id: nextId("ctxblk"),
    kind: "message",
    title: `Prior run ${run.id}`,
    content: summary.summaryText,
    sourceRef: run.id,
    tokenEstimate: estimateTokens(summary.summaryText),
    metadata: {
      taskId: run.taskId,
      sourceTaskId: run.taskId,
      runId: run.id,
      sourceRunId: run.id,
      sourceType: "run-summary",
      inclusionReason: "recent run summary for current task",
      graphDistance: 0,
      evidenceValue: 0.7,
      freshnessTs: run.endedAt ?? summary.generatedAt,
      status: run.status,
    },
  }));
}

async function collectSessionSummaryBlocks(input: ContextCollectorInput): Promise<ContextBlock[]> {
  const session = input.store.getSession(input.run.sessionId);
  if (!session) {
    return [];
  }

  const sessionSummary = readSessionSummary(session);
  if (!sessionSummary) {
    return [];
  }

  const hasSessionGraph = Boolean(readSessionGraphIndex(session));
  return [
    {
      id: nextId("ctxblk"),
      kind: "message",
      title: `${session.title ?? session.id} session summary`,
      content: sessionSummary.summaryText,
      sourceRef: session.id,
      tokenEstimate: estimateTokens(sessionSummary.summaryText),
      metadata: {
        sessionId: session.id,
        sourceType: "session-summary",
        inclusionReason: hasSessionGraph
          ? "session summary selected from session graph index"
          : "session summary selected from session metadata",
        graphDistance: 2,
        evidenceValue: 0.58,
        freshnessTs: sessionSummary.generatedAt,
        status: session.status,
      },
    },
  ];
}

async function collectArtifactBlocks(input: ContextCollectorInput): Promise<ContextBlock[]> {
  if (input.policy.artifacts !== "capture-store") {
    return [];
  }

  return input.store
    .listArtifacts()
    .filter((artifact) => artifact.taskId === input.task.id)
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(0, 3)
    .map((artifact) => ({
      id: nextId("ctxblk"),
      kind: "artifact" as const,
      title: artifact.title ?? artifact.id,
      content: renderArtifactBlock(artifact),
      sourceRef: artifact.id,
      tokenEstimate: estimateTokens(renderArtifactBlock(artifact)),
      metadata: {
        artifactId: artifact.id,
        taskId: artifact.taskId,
        sourceTaskId: artifact.taskId,
        sourceRunId: artifact.runId,
        sourceType: "artifact",
        inclusionReason: "recent captured artifact for current task",
        graphDistance: 0,
        evidenceValue: 0.74,
        freshnessTs: artifact.createdAt,
        status: "captured",
      },
    }));
}

async function collectMemoryBlocks(input: ContextCollectorInput): Promise<ContextBlock[]> {
  if (input.policy.memory !== "platform") {
    return [];
  }

  const queryText = buildMemoryQueryText(input);
  const searchResult = await input.memoryApi.search({
    anchor: {
      workspaceId: input.run.workspaceId,
      sessionId: input.run.sessionId,
      taskId: input.run.taskId,
      runId: input.run.id,
    },
    queryText,
    layer: "long_term",
    maxResults: DEFAULT_MEMORY_RESULT_LIMIT,
  });

  const preloadedIds = new Set((input.preloadedMemoryHits ?? []).map((hit) => hit.record.id));
  return searchResult.hits
    .filter((hit) => !preloadedIds.has(hit.record.id))
    .map((hit) => buildMemoryContextBlock(hit, "pre-run"));
}

function buildTaskContextBlock(input: ContextCollectorInput): ContextBlock {
  const task = input.task;
  const nativeMirror = readNativeTaskMirror(task);
  const taskSummary = readTaskSummary(task);
  const repairState = taskSummary?.repairState;
  const fallbackFailureHints = filterFallbackFailureHints(taskSummary?.recentFailureHints ?? [], repairState);
  const includeVolatileProgress = input.policy.context !== "replace";
  const lines = [
    `[TASK] ${task.title}`,
    task.objective ? `Objective: ${task.objective}` : undefined,
    task.instructions ? `Instructions: ${task.instructions}` : undefined,
    taskSummary?.recentEditedFilePaths?.length
      ? `${repairState ? "Likely target files" : "Recent edits"}: ${taskSummary.recentEditedFilePaths.join(", ")}`
      : undefined,
    taskSummary?.recentReadFilePaths?.length ? `Recent working set: ${taskSummary.recentReadFilePaths.join(", ")}` : undefined,
    repairState?.failingTests?.length ? `Failing tests: ${repairState.failingTests.join(", ")}` : undefined,
    repairState?.lastTestCommand ? `Last failing command: ${repairState.lastTestCommand}` : undefined,
    repairState?.unresolvedConstraints?.length
      ? `Unresolved constraints: ${repairState.unresolvedConstraints.join("; ")}`
      : undefined,
    fallbackFailureHints.length ? `Known failures: ${fallbackFailureHints.join(" | ")}` : undefined,
    includeVolatileProgress && taskSummary?.latestAssistantOutputPreview
      ? `Latest progress: ${taskSummary.latestAssistantOutputPreview}`
      : undefined,
    includeVolatileProgress && nativeMirror ? `Native mirror: ${nativeMirror.summaryText}` : undefined,
    includeVolatileProgress && nativeMirror?.currentFocus ? `Current focus: ${nativeMirror.currentFocus}` : undefined,
  ].filter((value): value is string => Boolean(value));

  const content = lines.join("\n");

  return {
    id: nextId("ctxblk"),
    kind: "task",
    title: task.title,
    content,
    sourceRef: task.id,
    tokenEstimate: estimateTokens(content),
    metadata: {
      taskId: task.id,
      sourceTaskId: task.id,
      sourceType: "task",
      inclusionReason: "current task context",
      graphDistance: 0,
      evidenceValue: 1,
      freshnessTs: task.updatedAt,
      status: task.status,
    },
  };
}

function buildMemoryContextBlock(hit: MemorySearchHit, retrievalTrigger: "pre-run" | "session-preload"): ContextBlock {
  const content = renderMemoryBlock(hit.record);
  return {
    id: nextId("ctxblk"),
    kind: "memory",
    title: hit.record.title,
    content,
    sourceRef: hit.record.id,
    score: hit.finalScore,
    tokenEstimate: estimateTokens(content),
    metadata: {
      memoryId: hit.record.id,
      layer: hit.record.layer,
      channel: hit.record.channel,
      scope: hit.record.scope,
      retrievalTrigger,
      sourceType: retrievalTrigger === "session-preload" ? "session-preload" : "memory-search",
      inclusionReason:
        retrievalTrigger === "session-preload"
          ? `session preload hit from ${hit.record.scope} scope`
          : `memory=platform hit from ${hit.record.scope} scope`,
      graphDistance: retrievalTrigger === "session-preload" ? 0 : 1,
      evidenceValue: retrievalTrigger === "session-preload" ? 0.92 : 0.76,
      freshnessTs: hit.record.updatedAt,
      status: hit.record.status,
    },
  };
}

function buildMemoryQueryText(input: { run: Run; task: Task }): string {
  const pieces = [
    input.task.title,
    input.task.objective,
    input.task.instructions,
    typeof input.run.metadata?.["prompt"] === "string" ? String(input.run.metadata["prompt"]) : undefined,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);

  return pieces.join("\n");
}

function renderMemoryBlock(record: {
  kind: string;
  title: string;
  summary?: string;
  content: string;
}): string {
  const body = record.summary?.trim() ? record.summary : record.content;
  return [`[${record.kind}] ${record.title}`, body].filter(Boolean).join("\n");
}

function renderArtifactBlock(artifact: Artifact): string {
  const lines = [
    `[artifact] ${artifact.title ?? artifact.id}`,
    `type: ${artifact.type}`,
    artifact.summary,
    artifact.uri,
  ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
  return lines.join("\n");
}

function readDependencyTaskIds(task: Task): string[] {
  const graphIndex = readTaskGraphIndex(task);
  return graphIndex?.dependencyTaskIds ?? task.dependsOn ?? [];
}

function renderInclusionReason(block: ContextBlock): string {
  const reason = String(block.metadata?.["inclusionReason"] ?? "context block included");
  const retention = typeof block.metadata?.["retentionAction"] === "string" ? String(block.metadata?.["retentionAction"]) : undefined;
  return retention ? `${reason} (${retention})` : reason;
}

function applyContextTokenBudget(
  blocks: ContextBlock[],
  currentTaskId: string,
): {
  included: ContextBlock[];
  excluded: Array<{ sourceRef: string; reason: string }>;
} {
  const mandatory = blocks.filter((block) => isMandatoryBlock(block, currentTaskId));
  const optional = blocks.filter((block) => !isMandatoryBlock(block, currentTaskId));
  const included = [...mandatory];
  const excluded: Array<{ sourceRef: string; reason: string }> = [];
  let usedTokens = included.reduce((sum, block) => sum + estimatePromptTokens(block), 0);

  for (const block of optional) {
    const blockTokens = estimatePromptTokens(block);
    if (usedTokens + blockTokens <= DEFAULT_CONTEXT_TOKEN_BUDGET) {
      included.push(block);
      usedTokens += blockTokens;
      continue;
    }

    excluded.push({
      sourceRef: block.sourceRef,
      reason: `context token budget exceeded (${usedTokens + blockTokens} > ${DEFAULT_CONTEXT_TOKEN_BUDGET})`,
    });
  }

  return { included, excluded };
}

function isMandatoryBlock(block: ContextBlock, currentTaskId: string): boolean {
  const sourceType = typeof block.metadata?.["sourceType"] === "string"
    ? String(block.metadata["sourceType"])
    : undefined;
  const sourceTaskId = typeof block.metadata?.["sourceTaskId"] === "string"
    ? String(block.metadata["sourceTaskId"])
    : undefined;
  return sourceType === "task" && sourceTaskId === currentTaskId;
}

function estimatePromptTokens(block: ContextBlock): number {
  const baseTokens = block.tokenEstimate ?? estimateTokens(block.content);
  const retentionAction = typeof block.metadata?.["retentionAction"] === "string"
    ? String(block.metadata["retentionAction"])
    : "expand";

  if (retentionAction !== "summary-only") {
    return baseTokens;
  }

  return Math.min(baseTokens, SUMMARY_ONLY_PROMPT_TOKEN_BUDGET);
}

function sortRunByRecency(run: Run): string {
  return run.endedAt ?? run.startedAt ?? "";
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function filterFallbackFailureHints(
  hints: string[],
  repairState?: { failingTests?: string[]; lastTestCommand?: string; unresolvedConstraints?: string[] },
): string[] {
  const hasRepairState = Boolean(
    repairState &&
      ((repairState.failingTests?.length ?? 0) > 0 ||
        (repairState.unresolvedConstraints?.length ?? 0) > 0 ||
        repairState.lastTestCommand),
  );
  if (!hasRepairState) {
    return hints;
  }
  return hints.filter((hint) => !/^(bash|pytest):/i.test(hint) && !/AssertionError:|(?:^|\s)assert\s+/i.test(hint) && !hint.includes("::"));
}

