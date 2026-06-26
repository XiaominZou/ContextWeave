import type { ContextBlock } from "@ctx/core";
import { nextId } from "./ids";
import { buildContextSnapshotV2FromSources } from "./memory-context-snapshot";
import { buildRecentRawSpans } from "./recent-raw-context";
import { extractObservations } from "./session-observation";
import { buildFoldedTurnContext } from "./session-folding";
import { resolveTurnContext } from "./session-turn-context";
import type {
  BuildSystemContextRequestV1,
  BuildSystemContextResultV1,
  ContextSnapshotV2,
  ExpandedSessionSliceV1,
  LongRangeFoldSnapshotV1,
  SystemContextEvidenceRefV1,
  TurnContextV1,
  WorkingStateV1,
} from "./system-context-types";
import { buildOrRefreshWorkingState } from "./session-working-state";

export interface BuildSystemContextForCallInput {
  request: BuildSystemContextRequestV1;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  taskTitle?: string;
  taskObjective?: string;
  taskSummary?: string;
  dependencySummaries?: Array<{ id: string; summary: string }>;
  runSummaries?: Array<{ id: string; summary: string; runId?: string }>;
  recentMessages?: Array<{ id: string; role: string; content: string }>;
  failureHints?: string[];
  memorySummaries?: Array<{ id: string; title: string; summary: string }>;
  evidenceRefs?: SystemContextEvidenceRefV1[];
  existingTurn?: TurnContextV1;
  existingWorkingState?: WorkingStateV1;
  longRangeFolds?: LongRangeFoldSnapshotV1[];
}

export async function buildSystemContextForCall(input: BuildSystemContextForCallInput): Promise<BuildSystemContextResultV1> {
  const observations = await extractObservations({
    userText: input.taskObjective,
    taskObjective: input.taskObjective,
    recentMessages: input.recentMessages,
    failureHints: input.failureHints,
    supportingTexts: [
      ...(input.evidenceRefs ?? []).map((evidence) => `${evidence.subject} ${evidence.claim}`),
      ...(input.runSummaries ?? []).map((summary) => summary.summary),
      ...(input.memorySummaries ?? []).map((memory) => memory.summary),
    ],
  });
  const turnResult = await resolveTurnContext({
    request: input.request,
    existingTurn: input.existingTurn,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    taskId: input.taskId,
    reasonHint: detectIntentDrift({
      observations,
      existingWorkingState: input.existingWorkingState,
    }),
  });
  const workingState = await buildOrRefreshWorkingState({
    turn: turnResult.turn,
    observations,
    existingState: input.existingWorkingState,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    taskId: input.taskId,
    runId: input.request.runId,
    evidenceRefs: input.evidenceRefs,
  });
  const folded = await buildFoldedTurnContext({
    turn: turnResult.turn,
    workingState,
    observations,
    taskTitle: input.taskTitle,
    taskSummary: input.taskSummary,
    dependencySummaries: input.dependencySummaries,
    runSummaries: input.runSummaries,
    memorySummaries: input.memorySummaries?.map((memory) => ({ id: memory.id, summary: memory.summary })),
    evidenceRefs: input.evidenceRefs,
    longRangeFolds: input.longRangeFolds,
  });
  const recentRaw = await buildRecentRawSpans({
    turn: turnResult.turn,
    workingState,
    recentMessages: input.recentMessages,
  });
  const snapshot = await buildContextSnapshotV2FromSources({
    turn: turnResult.turn,
    workingState,
    expandedSlices: folded.expandedSlices,
    recentRaw,
    longRangeFolds: folded.selectedLongRangeFolds,
    evidenceRefs: input.evidenceRefs ?? [],
  });
  const loadingProfile = normalizeLoadingProfile(input.request.loadingProfile);
  const systemText = renderContextSnapshot(snapshot, { loadingProfile });

  return {
    version: "1",
    turnId: turnResult.turn.turnId,
    workingStateId: workingState.id,
    foldedTurnContextId: folded.foldedTurn.id,
    snapshotId: snapshot.snapshotId,
    systemText,
    budgetUsed: {
      hardSection: snapshot.tokenUsage.hardSections,
      recentRaw: snapshot.tokenUsage.recentRaw,
      sessionExpanded: snapshot.tokenUsage.sessionExpanded,
      foldedLongRange: snapshot.tokenUsage.foldedLongRange,
      total: snapshot.tokenUsage.total,
    },
    debug: {
      loadingProfile,
      recentRawSpanIds: recentRaw.map((span) => span.id),
      expandedSliceIds: folded.expandedSlices.map((slice) => slice.id),
      longRangeFoldIds: folded.selectedLongRangeFolds.map((fold) => fold.id),
      droppedBlockRefs: snapshot.droppedBlockRefs,
    },
    internal: {
      turn: turnResult.turn,
      workingState,
      foldedTurn: folded.foldedTurn,
      snapshot,
      selectedLongRangeFolds: folded.selectedLongRangeFolds,
    },
  };
}

export function renderContextSnapshot(
  snapshot: ContextSnapshotV2,
  options: { loadingProfile?: "full" | "minimal" } = {},
): string {
  const loadingProfile = normalizeLoadingProfile(options.loadingProfile);
  const sections: string[] = [];
  sections.push(renderSection("CURRENT INTENT", snapshot.hardSections));
  if (loadingProfile === "minimal") {
    return sections.filter(Boolean).join("\n\n");
  }
  if (snapshot.recentRawBlocks.length) {
    sections.push(renderSection("RECENT RAW", snapshot.recentRawBlocks));
  }
  if (snapshot.sessionExpandedBlocks.length) {
    sections.push(renderSection("SESSION-EXPANDED CONTEXT", snapshot.sessionExpandedBlocks));
  }
  if (snapshot.foldedLongRangeBlocks.length) {
    sections.push(renderSection("FOLDED LONG-RANGE CONTEXT", snapshot.foldedLongRangeBlocks));
  }
  return sections.filter(Boolean).join("\n\n");
}

function renderSection(title: string, blocks: ContextBlock[]): string {
  const body = blocks
    .map((block) => block.title ? `${block.title}\n${block.content}` : block.content)
    .filter(Boolean)
    .join("\n\n");
  return body ? `[${title}]\n${body}` : "";
}

function estimateTokens(value: string): number {
  return Math.max(1, Math.ceil(value.trim().length / 4));
}

function normalizeLoadingProfile(value: unknown): "full" | "minimal" {
  return value === "minimal" ? "minimal" : "full";
}

function detectIntentDrift(input: {
  observations: Array<{ kind: string; text: string }>;
  existingWorkingState?: WorkingStateV1;
}): "task-shift" | "major-drift" | undefined {
  const nextGoal = input.observations.find((observation) => observation.kind === "user-goal")?.text;
  const previousGoal = input.existingWorkingState?.currentIntent.userGoal;
  if (!nextGoal || !previousGoal) {
    return undefined;
  }

  const previousTokens = tokenizeIntent(previousGoal);
  const nextTokens = tokenizeIntent(nextGoal);
  if (previousTokens.length === 0 || nextTokens.length === 0) {
    return undefined;
  }

  const overlap = nextTokens.filter((token) => previousTokens.includes(token)).length;
  const overlapRatio = overlap / Math.min(previousTokens.length, nextTokens.length);
  const hasPivotLanguage = /\b(now|instead|switch|change|move on|new task|stop|forget|ignore previous|rather than)\b/i.test(nextGoal);
  const continuityRatio = scoreContinuitySignals(input.observations, input.existingWorkingState);

  if (continuityRatio > 0) {
    return undefined;
  }

  if (hasPivotLanguage && overlapRatio < 0.45) {
    return "task-shift";
  }
  if (overlapRatio < 0.18) {
    return "major-drift";
  }
  return undefined;
}

function scoreContinuitySignals(
  observations: Array<{ kind: string; text: string }>,
  existingWorkingState?: WorkingStateV1,
): number {
  if (!existingWorkingState) {
    return 0;
  }

  const previousSignalTokens = [
    ...existingWorkingState.activeConstraints.map((item) => item.text),
    ...existingWorkingState.openQuestions.map((item) => item.text),
    ...existingWorkingState.workingSet.filePaths.map((item) => item.path),
    ...existingWorkingState.workingSet.moduleHints.map((item) => item.name),
  ].flatMap(tokenizeIntent);

  const currentSignalTokens = observations
    .filter((observation) => observation.kind !== "user-goal" && observation.kind !== "suppression")
    .flatMap((observation) => tokenizeIntent(observation.text));

  if (previousSignalTokens.length === 0 || currentSignalTokens.length === 0) {
    return 0;
  }

  const previous = new Set(previousSignalTokens);
  const current = new Set(currentSignalTokens);
  const overlap = [...current].filter((token) => previous.has(token)).length;
  return overlap / Math.min(previous.size, current.size);
}

function tokenizeIntent(text: string): string[] {
  return [...new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9_./-]+/g, " ")
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 4 && !INTENT_STOP_TOKENS.has(token)),
  )];
}

const INTENT_STOP_TOKENS = new Set([
  "this",
  "that",
  "with",
  "from",
  "into",
  "only",
  "first",
  "current",
  "recent",
  "continue",
  "working",
  "please",
]);
