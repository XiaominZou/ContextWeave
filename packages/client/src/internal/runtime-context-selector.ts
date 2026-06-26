import type { ContextBlock, Run, Task } from "@ctx/core";
import { selectGraphAwareContextBlocks } from "./session-graph";
import type { SystemContextEvidenceRefV1, WorkingStateV1 } from "./system-context-types";

export interface RuntimePromptMessageV1 {
  id: string;
  index: number;
  role: string;
  content: string;
  parts?: unknown[];
  tokenEstimate: number;
  createdAt: string;
}

export interface RuntimeToolEventV1 {
  phase?: string;
  callId: string;
  toolName: string;
  command?: string;
  filePaths: string[];
  isError?: boolean;
  createdAt?: string;
}

export interface RuntimeContextSelectionInputV1 {
  workspaceId: string;
  sessionId: string;
  taskId: string;
  task?: {
    id: string;
    workspaceId: string;
    sessionId: string;
    title?: string;
    objective?: string;
    status?: string;
    dependsOn?: string[];
    createdAt?: string;
    updatedAt?: string;
    metadata?: Record<string, unknown>;
  };
  workingState?: WorkingStateV1;
  evidenceRefs?: SystemContextEvidenceRefV1[];
  toolEvents?: RuntimeToolEventV1[];
  graphSummaries?: RuntimeGraphSummaryV1[];
  selectedSourceRefs?: string[];
  messages: RuntimePromptMessageV1[];
  tokenBudget: number;
  now?: string;
}

export interface RuntimeGraphSummaryV1 {
  id: string;
  kind: string;
  title?: string;
  summaryText?: string;
  status?: string;
  freshnessTs?: string;
}

export interface RuntimeContextSelectionResultV1 {
  keepIndexes: number[];
  droppedIndexes: number[];
  messageTokenEstimate: number;
  selectedTokenEstimate: number;
  graph: {
    nodeCount: number;
    edgeCount: number;
    selectedNodeIds: string[];
  };
  explanation: {
    included: Array<{ index: number; reason: string; score: number; blockId: string }>;
    excluded: Array<{ index?: number; sourceRef: string; reason: string }>;
  };
  reason: string;
}

const DEFAULT_TOKEN_BUDGET = 12000;

export function selectRuntimeContextForCall(input: RuntimeContextSelectionInputV1): RuntimeContextSelectionResultV1 {
  if (input.messages.length === 0) {
    return emptySelection();
  }

  const now = input.now ?? new Date().toISOString();
  const task = toSelectionTask(input, now);
  const run = toSelectionRun(input, now);
  const graphSignals = buildRuntimeGraphSignals(input);
  const latestUserIndex = findLatestMessageIndex(input.messages, "user");
  const latestAssistantIndex = findLatestMessageIndex(input.messages, "assistant");
  const blocks = input.messages.map((message, ordinal) =>
    buildMessageContextBlock({
      message,
      ordinal,
      total: input.messages.length,
      latestUserIndex,
      latestAssistantIndex,
      taskId: task.id,
      graphSignals,
      now,
    }),
  );

  const graphSelection = selectGraphAwareContextBlocks({
    run,
    task,
    blocks,
  });

  const selected = applyPromptBudget({
    messages: input.messages,
    includedBlocks: graphSelection.included,
    tokenBudget: normalizeBudget(input.tokenBudget),
    latestUserIndex,
    latestAssistantIndex,
    selectedSourceRefs: input.selectedSourceRefs,
  });
  const keepIndexes = selected.map((message) => message.index);
  const keepSet = new Set(keepIndexes);
  const droppedIndexes = input.messages.map((message) => message.index).filter((index) => !keepSet.has(index));
  const included = selected.map((message) => {
    const block = blocks.find((candidate) => candidate.sourceRef === messageSourceRef(message));
    return {
      index: message.index,
      reason: String(block?.metadata?.["inclusionReason"] ?? "selected by platform runtime selector"),
      score: typeof block?.score === "number" ? block.score : Number(block?.metadata?.["runtimeRelevance"] ?? 0),
      blockId: block?.id ?? `runtime-message:${message.index}`,
    };
  });
  const excludedByIndex = new Map<number, string>();
  for (const excluded of graphSelection.excluded) {
    const index = readMessageIndexFromSourceRef(excluded.sourceRef);
    if (typeof index === "number") {
      excludedByIndex.set(index, excluded.reason);
    }
  }

  return {
    keepIndexes,
    droppedIndexes,
    messageTokenEstimate: input.messages.reduce((sum, message) => sum + message.tokenEstimate, 0),
    selectedTokenEstimate: selected.reduce((sum, message) => sum + message.tokenEstimate, 0),
    graph: {
      nodeCount: graphSignals.nodeCount + blocks.length,
      edgeCount: graphSignals.edgeCount + included.length,
      selectedNodeIds: keepIndexes.map((index) => `message:${index}`),
    },
    explanation: {
      included,
      excluded: droppedIndexes.map((index) => ({
        index,
        sourceRef: `message:${index}`,
        reason: excludedByIndex.get(index) ?? "dropped after platform graph-aware ranking and token budgeting",
      })),
    },
    reason: "replace mode selected runtime messages through the platform runtime context selector and graph-aware pruning",
  };
}

function emptySelection(): RuntimeContextSelectionResultV1 {
  return {
    keepIndexes: [],
    droppedIndexes: [],
    messageTokenEstimate: 0,
    selectedTokenEstimate: 0,
    graph: { nodeCount: 0, edgeCount: 0, selectedNodeIds: [] },
    explanation: { included: [], excluded: [] },
    reason: "no runtime messages were provided",
  };
}

function toSelectionTask(input: RuntimeContextSelectionInputV1, now: string): Task {
  const status = input.task?.status;
  return {
    id: input.task?.id ?? input.taskId,
    workspaceId: input.task?.workspaceId ?? input.workspaceId,
    sessionId: input.task?.sessionId ?? input.sessionId,
    title: input.task?.title ?? "Runtime OpenCode Task",
    objective: input.task?.objective,
    status: isTaskStatus(status) ? status : "running",
    dependsOn: input.task?.dependsOn,
    metadata: input.task?.metadata,
    createdAt: input.task?.createdAt ?? now,
    updatedAt: input.task?.updatedAt ?? now,
  };
}

function toSelectionRun(input: RuntimeContextSelectionInputV1, now: string): Run {
  return {
    id: `runtime-run-${input.sessionId}`,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    taskId: input.taskId,
    adapter: "opencode",
    status: "running",
    attempt: 1,
    startedAt: now,
  };
}

function buildMessageContextBlock(input: {
  message: RuntimePromptMessageV1;
  ordinal: number;
  total: number;
  latestUserIndex?: number;
  latestAssistantIndex?: number;
  taskId: string;
  graphSignals: RuntimeGraphSignals;
  now: string;
}): ContextBlock {
  const relevance = scoreRuntimeMessage({
    message: input.message,
    ordinal: input.ordinal,
    total: input.total,
    latestUserIndex: input.latestUserIndex,
    latestAssistantIndex: input.latestAssistantIndex,
    graphSignals: input.graphSignals,
  });
  const isLatestUser = input.message.index === input.latestUserIndex;
  const strongSignal = relevance >= 0.72;
  const moderateSignal = relevance >= 0.45;
  const sourceType = isLatestUser ? "task" : strongSignal ? "run-summary" : moderateSignal ? "memory-search" : "session-summary";
  const sourceTaskId = isLatestUser || strongSignal || moderateSignal ? input.taskId : undefined;
  const graphDistance = isLatestUser || strongSignal ? 0 : moderateSignal ? 1 : 3;
  const inclusionReason = renderMessageInclusionReason(input.message, relevance, isLatestUser);

  return {
    id: `runtime-message-block:${input.message.index}`,
    kind: "message",
    title: `${input.message.role} message ${input.message.index}`,
    content: input.message.content,
    sourceRef: messageSourceRef(input.message),
    tokenEstimate: input.message.tokenEstimate,
    metadata: {
      sourceType,
      sourceTaskId,
      graphDistance,
      evidenceValue: Math.max(0.05, relevance),
      freshnessTs: input.message.createdAt || input.now,
      runtimeRelevance: relevance,
      nativeMessageId: input.message.id,
      nativeIndex: input.message.index,
      role: input.message.role,
      inclusionReason,
    },
  };
}

function applyPromptBudget(input: {
  messages: RuntimePromptMessageV1[];
  includedBlocks: ContextBlock[];
  tokenBudget: number;
  latestUserIndex?: number;
  latestAssistantIndex?: number;
  selectedSourceRefs?: string[];
}): RuntimePromptMessageV1[] {
  const byIndex = new Map(input.messages.map((message) => [message.index, message]));
  const selectedSourceRefs = new Set(input.selectedSourceRefs ?? []);
  const selected = new Map<number, RuntimePromptMessageV1>();
  let usedTokens = 0;

  function add(index: number | undefined): void {
    if (typeof index !== "number" || selected.has(index)) {
      return;
    }
    const message = byIndex.get(index);
    if (!message) {
      return;
    }
    const nextTokens = usedTokens + message.tokenEstimate;
    if (selected.size > 0 && nextTokens > input.tokenBudget) {
      return;
    }
    selected.set(index, message);
    usedTokens = nextTokens;
  }

  add(input.latestUserIndex);
  add(input.latestAssistantIndex);

  for (const index of selectedMessageIndexes(input.messages, selectedSourceRefs)) {
    add(index);
  }

  const ranked = input.includedBlocks
    .map((block) => ({
      index: readMessageIndexFromSourceRef(block.sourceRef),
      score: typeof block.score === "number" ? block.score : Number(block.metadata?.["runtimeRelevance"] ?? 0),
    }))
    .filter((entry): entry is { index: number; score: number } => typeof entry.index === "number")
    .sort((left, right) => right.score - left.score);

  for (const entry of ranked) {
    if (entry.score < 0.35 && entry.index !== input.latestUserIndex && entry.index !== input.latestAssistantIndex) {
      continue;
    }
    add(entry.index);
  }

  if (selected.size === 0) {
    for (const message of input.messages.slice(-4)) {
      add(message.index);
    }
  }

  return [...selected.values()].sort((left, right) => left.index - right.index);
}

function selectedMessageIndexes(messages: RuntimePromptMessageV1[], selectedSourceRefs: Set<string>): number[] {
  if (selectedSourceRefs.size === 0) {
    return [];
  }
  const indexes = [];
  for (const message of messages) {
    if (selectedSourceRefs.has(messageSourceRef(message)) || selectedSourceRefs.has(message.id)) {
      indexes.push(message.index);
    }
  }
  return indexes;
}

interface RuntimeGraphSignals {
  tokens: Set<string>;
  failureTokens: Set<string>;
  fileTokens: Set<string>;
  nodeCount: number;
  edgeCount: number;
}

function buildRuntimeGraphSignals(input: RuntimeContextSelectionInputV1): RuntimeGraphSignals {
  const tokenValues: string[] = [
    input.task?.title,
    input.task?.objective,
    input.workingState?.currentIntent.userGoal,
    ...(input.workingState?.workingSet?.filePaths ?? []).map((item) => item.path),
    ...(input.workingState?.workingSet?.moduleHints ?? []).map((item) => item.name),
    ...(input.workingState?.activeConstraints ?? []).map((item) => item.text),
    ...(input.workingState?.openQuestions ?? []).map((item) => item.text),
    ...(input.evidenceRefs ?? []).map((item) => `${item.kind} ${item.subject} ${item.claim}`),
    ...(input.toolEvents ?? []).flatMap((item) => [item.toolName, item.command, ...item.filePaths]),
    ...(input.graphSummaries ?? []).map((item) => `${item.kind} ${item.title ?? ""} ${item.summaryText ?? ""} ${item.status ?? ""}`),
    [...input.messages].reverse().find((message) => message.role === "user")?.content,
  ].filter((value): value is string => Boolean(value));
  const failureValues = [
    ...(input.evidenceRefs ?? [])
      .filter((item) => item.kind === "failure" || item.kind === "constraint")
      .map((item) => `${item.subject} ${item.claim}`),
    ...(input.toolEvents ?? [])
      .filter((item) => item.isError)
      .map((item) => `${item.toolName} ${item.command ?? ""} ${item.filePaths.join(" ")}`),
    ...(input.graphSummaries ?? [])
      .filter((item) => item.status === "failed" || /fail|error|assert|traceback/i.test(`${item.title ?? ""} ${item.summaryText ?? ""}`))
      .map((item) => `${item.kind} ${item.title ?? ""} ${item.summaryText ?? ""}`),
  ];
  const fileValues = [
    ...(input.workingState?.workingSet?.filePaths ?? []).map((item) => item.path),
    ...(input.toolEvents ?? []).flatMap((item) => item.filePaths),
    ...(input.graphSummaries ?? []).flatMap((item) => extractPathLikeTokens(`${item.title ?? ""} ${item.summaryText ?? ""}`)),
  ];
  return {
    tokens: tokenizeRuntimeText(tokenValues.join("\n")),
    failureTokens: tokenizeRuntimeText(failureValues.join("\n")),
    fileTokens: tokenizeRuntimeText(fileValues.join("\n")),
    nodeCount: 1 + (input.evidenceRefs?.length ?? 0) + (input.toolEvents?.length ?? 0) + (input.graphSummaries?.length ?? 0) + fileValues.length,
    edgeCount: (input.evidenceRefs?.length ?? 0) + (input.toolEvents?.length ?? 0) + (input.graphSummaries?.length ?? 0) + fileValues.length,
  };
}

function scoreRuntimeMessage(input: {
  message: RuntimePromptMessageV1;
  ordinal: number;
  total: number;
  latestUserIndex?: number;
  latestAssistantIndex?: number;
  graphSignals: RuntimeGraphSignals;
}): number {
  if (input.message.index === input.latestUserIndex) {
    return 1;
  }

  let score = 0;
  const content = input.message.content.toLowerCase();
  if (input.message.index === input.latestAssistantIndex) {
    score += 0.45;
  }
  if (input.ordinal >= input.total - 2) {
    score += 0.18;
  }
  if (/\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(input.message.content)) {
    score += 0.28;
  }
  if (/(?:[A-Za-z]:)?[\\/][^\s'",)]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/.test(input.message.content)) {
    score += 0.22;
  }
  score += scoreTokenOverlap(content, input.graphSignals.tokens, 0.035, 0.28);
  score += scoreTokenOverlap(content, input.graphSignals.failureTokens, 0.055, 0.22);
  score += scoreTokenOverlap(content, input.graphSignals.fileTokens, 0.07, 0.24);
  if (input.message.role === "tool") {
    score += 0.12;
  } else if (input.message.role === "assistant") {
    score += 0.08;
  }
  return Math.max(0, Math.min(1, score));
}

function scoreTokenOverlap(content: string, tokens: Set<string>, weight: number, max: number): number {
  let score = 0;
  for (const token of tokens) {
    if (content.includes(token)) {
      score += weight;
      if (score >= max) {
        return max;
      }
    }
  }
  return score;
}

function renderMessageInclusionReason(message: RuntimePromptMessageV1, score: number, isLatestUser: boolean): string {
  if (isLatestUser) {
    return "latest user request is a hard continuity anchor";
  }
  if (score >= 0.72) {
    return "matches active task, evidence, tool, or file graph signals";
  }
  if (score >= 0.45) {
    return "kept as a nearby or moderately relevant runtime message";
  }
  return "low-signal runtime message candidate";
}

function findLatestMessageIndex(messages: RuntimePromptMessageV1[], role: string): number | undefined {
  const message = [...messages].reverse().find((candidate) => candidate.role === role);
  return message?.index;
}

function messageSourceRef(message: RuntimePromptMessageV1): string {
  return `runtime-message:${message.index}`;
}

function readMessageIndexFromSourceRef(sourceRef: string): number | undefined {
  const match = sourceRef.match(/^runtime-message:(-?\d+)$/);
  return match ? Number(match[1]) : undefined;
}

function normalizeBudget(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_TOKEN_BUDGET;
}

function isTaskStatus(value: string | undefined): value is Task["status"] {
  return value === "pending"
    || value === "ready"
    || value === "running"
    || value === "blocked"
    || value === "completed"
    || value === "failed"
    || value === "cancelled";
}

function tokenizeRuntimeText(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9_./\\:-]+/g, " ")
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 4 && !RUNTIME_STOP_TOKENS.has(token))
      .slice(0, 120),
  );
}

function extractPathLikeTokens(text: string): string[] {
  return text.match(/(?:[A-Za-z]:)?[\\/][^\s'",)]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g) ?? [];
}

const RUNTIME_STOP_TOKENS = new Set([
  "this",
  "that",
  "with",
  "from",
  "into",
  "only",
  "current",
  "recent",
  "continue",
  "working",
  "please",
  "should",
  "would",
  "could",
  "message",
  "assistant",
  "system",
]);
