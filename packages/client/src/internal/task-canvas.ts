export interface TaskCanvasBindingV1 {
  workspaceId: string;
  sessionId: string;
  taskId: string;
}

export interface TaskCanvasTaskV1 {
  title?: string;
  objective?: string;
}

export interface TaskCanvasWorkingStateV1 {
  currentIntent?: {
    userGoal?: string;
  };
  goalModel?: {
    rootGoal?: string;
    currentSubgoal?: string;
    doneCriteria?: string[];
    driftSignals?: Array<{ kind?: string; text?: string; confidence?: number }>;
  };
  activeConstraints?: Array<{ text?: string }>;
  openQuestions?: Array<{ text?: string }>;
  recentFailureHints?: string[];
  workingSet?: {
    filePaths?: Array<{ path?: string }>;
  };
}

export interface TaskCanvasEvidenceRefV1 {
  id: string;
  kind?: string;
  subject?: string;
  claim?: string;
}

export interface TaskCanvasToolRefV1 {
  id: string;
  resultRef?: string;
  eventId?: string;
  status?: string;
  toolName?: string;
  outputSummary?: string;
  filePaths?: string[];
  coveredByCanvasNodeIds?: string[];
}

export interface TaskCanvasGraphSummaryV1 {
  id: string;
  title?: string;
  summaryText?: string;
}

export interface TaskCanvasProjectionInputV1 {
  binding: TaskCanvasBindingV1;
  existingCanvasId?: string;
  task?: TaskCanvasTaskV1;
  workingState?: TaskCanvasWorkingStateV1;
  evidence?: TaskCanvasEvidenceRefV1[];
  graphSummaries?: TaskCanvasGraphSummaryV1[];
  toolRefs?: TaskCanvasToolRefV1[];
  selectedSourceRefs?: Set<string> | string[];
  now?: string;
}

export interface TaskCanvasNodeV1 {
  id: string;
  kind: string;
  label: string;
  sourceRefs: string[];
  state?: "active" | "blocked" | "failed" | "verified" | "superseded" | "open";
}

export interface TaskCanvasEdgeV1 {
  from: string;
  to: string;
  kind: string;
}

export interface TaskCanvasV1 {
  id: string;
  version: "1";
  workspaceId: string;
  sessionId: string;
  taskId: string;
  status: "active";
  format: "mermaid";
  summary: string;
  compactSummary: string;
  mermaid: string;
  compactMermaid: string;
  nodes: TaskCanvasNodeV1[];
  edges: TaskCanvasEdgeV1[];
  sourceGraphNodeIds: string[];
  sourceToolResultRefs: string[];
  sourceEventIds: string[];
  sourceEvidenceRefs: string[];
  omittedSourceRefs: string[];
  projectionMode: "selected-refs" | "all-available";
  stateSummary: {
    active: number;
    blocked: number;
    failed: number;
    verified: number;
    superseded: number;
    open: number;
  };
  tokenEstimate: number;
  compactTokenEstimate: number;
  updatedAt: string;
}

export interface TaskCanvasProjectionResultV1 {
  canvas: TaskCanvasV1;
  coveredToolResultRefs: Array<TaskCanvasToolRefV1 & { coveredByCanvasNodeIds?: string[] }>;
}

export function buildTaskCanvasProjection(input: TaskCanvasProjectionInputV1): TaskCanvasProjectionResultV1 {
  const selectedSourceRefs = input.selectedSourceRefs instanceof Set
    ? input.selectedSourceRefs
    : Array.isArray(input.selectedSourceRefs)
      ? new Set(input.selectedSourceRefs)
      : undefined;
  const allowSource = (ref: string | undefined) => !selectedSourceRefs || !ref || selectedSourceRefs.has(ref);
  const rawEvidence = Array.isArray(input.evidence) ? input.evidence : [];
  const rawGraphSummaries = Array.isArray(input.graphSummaries) ? input.graphSummaries : [];
  const rawToolRefs = Array.isArray(input.toolRefs) ? input.toolRefs : [];
  const evidence = rawEvidence.filter((item) => allowSource(item.id));
  const graphSummaries = rawGraphSummaries.filter((summary) => allowSource(summary.id));
  const toolRefs = rawToolRefs.filter((ref) => allowSource(ref.id));
  const sourceToolResultRefs = toolRefs.slice(-8).map((ref) => ref.id);
  const sourceEventIds = toolRefs.slice(-8).map((ref) => ref.eventId).filter(isNonEmptyString);
  const sourceGraphNodeIds = graphSummaries.slice(0, 12).map((summary) => summary.id);
  const sourceEvidenceRefs = evidence.slice(0, 8).map((item) => item.id);
  const omittedSourceRefs = selectedSourceRefs
    ? [
        ...rawToolRefs.map((ref) => ref.id).filter((id) => !sourceToolResultRefs.includes(id)),
        ...rawGraphSummaries.map((summary) => summary.id).filter((id) => !sourceGraphNodeIds.includes(id)),
        ...rawEvidence.map((item) => item.id).filter((id) => !sourceEvidenceRefs.includes(id)),
      ].filter(isNonEmptyString)
    : [];

  const nodes: TaskCanvasNodeV1[] = [];
  const edges: TaskCanvasEdgeV1[] = [];
  const goalNodeId = "goal";
  nodes.push({
    id: goalNodeId,
    kind: "goal",
    label: sanitizeCanvasLabel(input.workingState?.goalModel?.rootGoal || input.task?.objective || input.task?.title || "Continue current task"),
    sourceRefs: [input.binding.taskId],
    state: "active",
  });

  const subgoal = input.workingState?.goalModel?.currentSubgoal || input.workingState?.currentIntent?.userGoal;
  if (subgoal && subgoal !== input.workingState?.goalModel?.rootGoal) {
    nodes.push({
      id: "subgoal",
      kind: "current-subgoal",
      label: sanitizeCanvasLabel(subgoal),
      sourceRefs: [input.binding.taskId],
      state: "active",
    });
    edges.push({ from: goalNodeId, to: "subgoal", kind: "focuses" });
  }

  for (const [index, criterion] of (input.workingState?.goalModel?.doneCriteria ?? []).slice(-3).entries()) {
    const id = `done_${index}`;
    nodes.push({ id, kind: "done-criterion", label: sanitizeCanvasLabel(criterion), sourceRefs: [input.binding.taskId], state: "open" });
    edges.push({ from: id, to: goalNodeId, kind: "validates" });
  }

  for (const [index, constraint] of (input.workingState?.activeConstraints ?? []).slice(-3).entries()) {
    if (!constraint.text) {
      continue;
    }
    const id = `constraint_${index}`;
    nodes.push({ id, kind: "constraint", label: sanitizeCanvasLabel(constraint.text), sourceRefs: [input.binding.taskId], state: "active" });
    edges.push({ from: id, to: goalNodeId, kind: "constrains" });
  }

  const latestQuestion = input.workingState?.openQuestions?.slice(-1)[0]?.text
    || input.workingState?.recentFailureHints?.slice(-1)[0];
  if (latestQuestion) {
    nodes.push({
      id: "next_action",
      kind: "next-action",
      label: sanitizeCanvasLabel(`Resolve: ${latestQuestion}`),
      sourceRefs: [input.binding.taskId],
      state: "open",
    });
    edges.push({ from: "next_action", to: subgoal ? "subgoal" : goalNodeId, kind: "next" });
  }

  const filePaths = new Set([
    ...(input.workingState?.workingSet?.filePaths ?? []).map((entry) => entry.path).filter(allowSource),
    ...toolRefs.flatMap((ref) => ref.filePaths ?? []),
  ].filter(isNonEmptyString));
  let fileIndex = 0;
  for (const filePath of [...filePaths].slice(0, 8)) {
    const id = `file_${fileIndex++}`;
    nodes.push({ id, kind: "file", label: sanitizeCanvasLabel(filePath), sourceRefs: [filePath], state: "active" });
    edges.push({ from: goalNodeId, to: id, kind: "touches" });
  }

  const failureEvidence = evidence.filter((item) => item.kind === "failure").slice(0, 4);
  let failureIndex = 0;
  for (const item of failureEvidence) {
    const id = `failure_${failureIndex++}`;
    nodes.push({
      id,
      kind: "failed-attempt",
      label: sanitizeCanvasLabel(`${item.subject}: ${item.claim}`),
      sourceRefs: [item.id],
      state: "failed",
    });
    edges.push({ from: id, to: goalNodeId, kind: "blocks" });
  }

  let toolIndex = 0;
  const canvasToolNodeIds = new Map<string, string>();
  for (const ref of toolRefs.slice(-8)) {
    const id = `tool_${toolIndex++}`;
    canvasToolNodeIds.set(ref.id, id);
    nodes.push({
      id,
      kind: "tool-result",
      label: sanitizeCanvasLabel(`${ref.toolName} ${ref.status}: ${ref.outputSummary}`),
      sourceRefs: [ref.id, ref.resultRef].filter(isNonEmptyString),
      state: ref.status === "error" ? "failed" : "verified",
    });
    edges.push({ from: id, to: goalNodeId, kind: ref.status === "error" ? "blocks" : "supports" });
  }

  for (const item of graphSummaries.slice(0, 6)) {
    if (!item.summaryText && !item.title) {
      continue;
    }
    const id = `graph_${hashStable(item.id).slice(0, 6)}`;
    nodes.push({
      id,
      kind: "graph-summary",
      label: sanitizeCanvasLabel(item.summaryText || item.title || item.id),
      sourceRefs: [item.id],
      state: "active",
    });
    edges.push({ from: id, to: goalNodeId, kind: "context" });
  }

  const mermaid = renderTaskCanvasMermaid(nodes, edges);
  const compactMermaid = renderTaskCanvasMermaid(nodes.slice(0, 10), edges.slice(0, 12));
  const summary = renderTaskCanvasSummary({ task: input.task, workingState: input.workingState, toolRefs, evidence });
  const compactSummary = renderCompactTaskCanvasSummary({ task: input.task, workingState: input.workingState, toolRefs, evidence, filePaths: [...filePaths] });
  const rendered = [summary, mermaid].filter(Boolean).join("\n\n");
  const compactRendered = [compactSummary, compactMermaid].filter(Boolean).join("\n\n");
  const canvas: TaskCanvasV1 = {
    id: input.existingCanvasId ?? `canvas_${hashStable(`${input.binding.sessionId}:${input.binding.taskId}`)}`,
    version: "1",
    workspaceId: input.binding.workspaceId,
    sessionId: input.binding.sessionId,
    taskId: input.binding.taskId,
    status: "active",
    format: "mermaid",
    summary,
    compactSummary,
    mermaid,
    compactMermaid,
    nodes,
    edges,
    sourceGraphNodeIds,
    sourceToolResultRefs,
    sourceEventIds,
    sourceEvidenceRefs,
    omittedSourceRefs,
    projectionMode: selectedSourceRefs ? "selected-refs" : "all-available",
    stateSummary: summarizeNodeStates(nodes),
    tokenEstimate: estimateTokens(rendered),
    compactTokenEstimate: estimateTokens(compactRendered),
    updatedAt: input.now ?? new Date().toISOString(),
  };

  return {
    canvas,
    coveredToolResultRefs: toolRefs.map((ref) => {
      const canvasNodeId = canvasToolNodeIds.get(ref.id);
      if (!canvasNodeId) {
        return ref;
      }
      return {
        ...ref,
        coveredByCanvasNodeIds: [...new Set([...(ref.coveredByCanvasNodeIds ?? []), canvasNodeId])],
      };
    }),
  };
}

function summarizeNodeStates(nodes: TaskCanvasNodeV1[]): TaskCanvasV1["stateSummary"] {
  const summary = { active: 0, blocked: 0, failed: 0, verified: 0, superseded: 0, open: 0 };
  for (const node of nodes) {
    if (node.state && node.state in summary) {
      summary[node.state] += 1;
    }
  }
  return summary;
}

function renderTaskCanvasSummary(input: {
  task?: TaskCanvasTaskV1;
  workingState?: TaskCanvasWorkingStateV1;
  toolRefs: TaskCanvasToolRefV1[];
  evidence: TaskCanvasEvidenceRefV1[];
}): string {
  const lines = [
    `Goal: ${input.workingState?.goalModel?.rootGoal || input.task?.objective || input.task?.title || "Continue current task"}`,
  ];
  const subgoal = input.workingState?.goalModel?.currentSubgoal || input.workingState?.currentIntent?.userGoal;
  if (subgoal && subgoal !== input.workingState?.goalModel?.rootGoal) {
    lines.push(`Subgoal: ${singleLine(subgoal).slice(0, 220)}`);
  }
  const doneCriteria = input.workingState?.goalModel?.doneCriteria ?? [];
  if (doneCriteria.length) {
    lines.push(`Done: ${doneCriteria.slice(-3).map((item) => singleLine(item).slice(0, 120)).join("; ")}`);
  }
  const constraints = input.workingState?.activeConstraints?.map((item) => item.text).filter(isNonEmptyString).slice(-3) ?? [];
  if (constraints.length) {
    lines.push(`Constraints: ${constraints.map((item) => singleLine(item).slice(0, 120)).join("; ")}`);
  }
  const latestToolRefs = input.toolRefs.slice(-5);
  if (latestToolRefs.length) {
    lines.push("Tool refs:");
    for (const ref of latestToolRefs) {
      lines.push(`- ${ref.id} (${ref.resultRef}) ${ref.status}: ${singleLine(ref.outputSummary).slice(0, 220)}`);
    }
  }
  const failures = input.evidence.filter((item) => item.kind === "failure").slice(0, 3);
  if (failures.length) {
    lines.push("Failures:");
    for (const failure of failures) {
      lines.push(`- ${singleLine(`${failure.subject}: ${failure.claim}`).slice(0, 220)}`);
    }
  }
  return lines.join("\n");
}

function renderCompactTaskCanvasSummary(input: {
  task?: TaskCanvasTaskV1;
  workingState?: TaskCanvasWorkingStateV1;
  toolRefs: TaskCanvasToolRefV1[];
  evidence: TaskCanvasEvidenceRefV1[];
  filePaths: string[];
}): string {
  const lines = [
    `Goal: ${singleLine(input.workingState?.goalModel?.rootGoal || input.task?.objective || input.task?.title || "Continue current task").slice(0, 220)}`,
  ];
  const subgoal = input.workingState?.goalModel?.currentSubgoal || input.workingState?.currentIntent?.userGoal;
  if (subgoal && subgoal !== input.workingState?.goalModel?.rootGoal) {
    lines.push(`Subgoal: ${singleLine(subgoal).slice(0, 180)}`);
  }
  const latestQuestion = input.workingState?.openQuestions?.slice(-1)[0]?.text
    || input.workingState?.recentFailureHints?.slice(-1)[0];
  if (latestQuestion) {
    lines.push(`Next: ${singleLine(latestQuestion).slice(0, 180)}`);
  }
  const files = Array.isArray(input.filePaths) ? input.filePaths.filter(Boolean).slice(0, 6) : [];
  if (files.length) {
    lines.push(`Files: ${files.map((filePath) => singleLine(filePath).slice(0, 80)).join(", ")}`);
  }
  const failures = input.evidence.filter((item) => item.kind === "failure").slice(0, 3);
  for (const failure of failures) {
    lines.push(`Fail: ${singleLine(`${failure.subject}: ${failure.claim}`).slice(0, 180)}`);
  }
  const latestToolRefs = input.toolRefs.slice(-5);
  for (const ref of latestToolRefs) {
    lines.push(`Tool ${ref.id} ${ref.status}: ${singleLine(ref.outputSummary).slice(0, 150)}`);
  }
  return lines.join("\n");
}

function renderTaskCanvasMermaid(nodes: TaskCanvasNodeV1[], edges: TaskCanvasEdgeV1[]): string {
  if (nodes.length === 0) {
    return "";
  }
  const lines = ["flowchart TD"];
  const visibleNodes = nodes.slice(0, 18);
  const visibleNodeIds = new Set(visibleNodes.map((node) => node.id));
  for (const node of visibleNodes) {
    lines.push(`  ${node.id}["${escapeMermaidLabel(node.label)}"]`);
  }
  for (const edge of edges.filter((edge) => visibleNodeIds.has(edge.from) && visibleNodeIds.has(edge.to)).slice(0, 24)) {
    lines.push(`  ${edge.from} -- ${edge.kind} --> ${edge.to}`);
  }
  return lines.join("\n");
}

function sanitizeCanvasLabel(value: unknown): string {
  return singleLine(String(value ?? "")).slice(0, 180) || "context";
}

function escapeMermaidLabel(value: unknown): string {
  return sanitizeCanvasLabel(value).replace(/"/g, "'");
}

function singleLine(value: unknown): string {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function estimateTokens(text: string): number {
  return Math.ceil(String(text || "").length / 4);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function hashStable(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
