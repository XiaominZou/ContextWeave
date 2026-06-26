import type { ContextBlock } from "@ctx/core";

export interface BuildSystemContextRequestV1 {
  version: "1";
  workspacePath: string;
  sessionId?: string;
  taskId?: string;
  runId?: string;
  model?: string;
  cwd?: string;
  callId?: string;
  messageId?: string;
  contextMode?: "inject" | "replace";
  loadingProfile?: "full" | "minimal";
  nativeSystem?: string[];
  requestStartedAt?: string;
  metadata?: Record<string, string>;
}

export interface BuildSystemContextResultV1 {
  version: "1";
  turnId: string;
  workingStateId: string;
  foldedTurnContextId: string;
  snapshotId: string;
  systemText: string;
  budgetUsed: {
    hardSection: number;
    recentRaw: number;
    sessionExpanded: number;
    foldedLongRange: number;
    total: number;
  };
  debug: {
    loadingProfile: "full" | "minimal";
    recentRawSpanIds: string[];
    expandedSliceIds: string[];
    longRangeFoldIds: string[];
    droppedBlockRefs: string[];
  };
  internal?: {
    turn: TurnContextV1;
    workingState: WorkingStateV1;
    foldedTurn: FoldedTurnContextV1;
    snapshot: ContextSnapshotV2;
    selectedLongRangeFolds: LongRangeFoldSnapshotV1[];
  };
}

export interface SystemContextEvidenceRefV1 {
  id: string;
  kind: "failure" | "constraint" | "artifact";
  subject: string;
  claim: string;
  confidence: number;
  sourceRunId?: string;
  sourceToolName?: string;
}

export interface TurnContextV1 {
  version: "1";
  turnId: string;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  anchorUserMessageId: string;
  anchorRunId?: string;
  status: "active" | "superseded" | "closed";
  workingStateId?: string;
  snapshotId?: string;
  refreshCount: number;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface ResolveTurnResultV1 {
  turn: TurnContextV1;
  decision: "reuse" | "create" | "refresh";
  reason: "new-user-input" | "same-turn-call" | "task-shift" | "major-drift";
}

export interface ObservationV1 {
  kind:
    | "user-goal"
    | "constraint"
    | "suppression"
    | "working-set"
    | "module-hint"
    | "failure"
    | "decision"
    | "task-shift"
    | "recent-thread-support";
  text: string;
  sourceRef?: string;
  confidence: number;
  observedAt: string;
}

export interface BeliefItemV1 {
  id: string;
  text: string;
  source: "user" | "assistant" | "tool" | "summary" | "memory" | "policy";
  sourceRef?: string;
  confidence: number;
  updatedAt: string;
  expiresAt?: string;
}

export interface WorkingStateV1 {
  version: "1";
  id: string;
  generatedAt: string;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  turnId: string;
  runId?: string;
  currentIntent: {
    userGoal: string;
    intentType?: "execute" | "analyze" | "plan" | "debug" | "review" | "switch";
    requestedAction?: string;
    priorityShift?: string[];
    continuationOf?: string;
    confidence: number;
    derivedFrom: string[];
  };
  goalModel?: {
    rootGoal: string;
    currentSubgoal?: string;
    doneCriteria: string[];
    driftSignals: Array<{
      kind: "continuity" | "possible-drift" | "explicit-pivot";
      text: string;
      confidence: number;
      sourceRef?: string;
      observedAt: string;
    }>;
  };
  activeConstraints: BeliefItemV1[];
  activeTodos: Array<BeliefItemV1 & { title: string; status: "pending" | "in_progress" | "blocked" | "completed" }>;
  suppressedTopics: BeliefItemV1[];
  openQuestions: BeliefItemV1[];
  workingSet: {
    filePaths: Array<{ path: string; source: "explicit" | "inferred"; confidence: number }>;
    artifactIds: Array<{ id: string; source: "explicit" | "inferred"; confidence: number }>;
    moduleHints: Array<{ name: string; source: "explicit" | "inferred"; confidence: number }>;
  };
  activeEvidenceRefs: string[];
  activeTaskIds: string[];
  dependencyTaskIds: string[];
  recentFailureHints: string[];
}

export interface WorkingStatePatchV1 {
  updateIntent?: {
    userGoal: string;
    confidence: number;
    derivedFrom: string[];
    driftKind?: "continuity" | "possible-drift" | "explicit-pivot";
  };
  updateGoalModel?: Partial<NonNullable<WorkingStateV1["goalModel"]>>;
  addConstraints?: BeliefItemV1[];
  addSuppressedTopics?: BeliefItemV1[];
  addOpenQuestions?: BeliefItemV1[];
  updateWorkingSet?: WorkingStateV1["workingSet"];
  addEvidenceRefs?: string[];
}

export interface ExpandedSessionSliceV1 {
  version: "1";
  id: string;
  sessionId: string;
  turnId: string;
  generatedAt: string;
  sourceTaskIds: string[];
  sourceRunIds: string[];
  sourceSpanIds: string[];
  evidenceRefs: string[];
  decisionRefs: string[];
  reason:
    | "intent-match"
    | "constraint-match"
    | "suppression-match"
    | "failure-thread"
    | "working-set-match"
    | "dependency-match"
    | "recent-thread-support";
  summaryText: string;
  selectedBlockRefs: string[];
}

export interface FoldedTurnContextV1 {
  version: "1";
  id: string;
  turnId: string;
  generatedAt: string;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  anchorUserMessageId?: string;
  summaryText: string;
  activeTaskIds: string[];
  selectedBlockRefs: string[];
  droppedBlockRefs: string[];
  evidenceRefs: string[];
  memoryRefs: string[];
  laneHints: {
    recentRawBudget: number;
    sessionExpandedBudget: number;
    foldedLongRangeBudget: number;
  };
}

export interface LongRangeFoldSnapshotV1 {
  version: "1";
  id: string;
  workspaceId: string;
  sessionId: string;
  taskId?: string;
  generatedAt: string;
  intentSummary: string;
  foldedSummary: string;
  sourceBlockRefs: string[];
  sourceTurnIds: string[];
  supersedes?: string[];
  supersededBy?: string;
  invalidatedAt?: string;
}

export interface RecentRawSpanV1 {
  id: string;
  kind: "user-pivot" | "execution" | "handoff";
  eventIds: string[];
  tokenEstimate: number;
  summaryText?: string;
}

export type ContextLane = "recent-raw" | "session-expanded" | "folded-long-range";

export interface LaneBudgetPolicyV1 {
  lane: ContextLane;
  minBudget: number;
  targetBudget: number;
  maxBudget: number;
  borrowPriority: number;
}

export interface ContextSnapshotV2 {
  version: "2";
  snapshotId: string;
  turnId: string;
  workingStateId: string;
  generatedAt: string;
  hardSections: ContextBlock[];
  recentRawBlocks: ContextBlock[];
  sessionExpandedBlocks: ContextBlock[];
  foldedLongRangeBlocks: ContextBlock[];
  droppedBlockRefs: string[];
  tokenUsage: {
    hardSections: number;
    recentRaw: number;
    sessionExpanded: number;
    foldedLongRange: number;
    total: number;
  };
}

export interface BuildFoldedTurnResultV1 {
  foldedTurn: FoldedTurnContextV1;
  expandedSlices: ExpandedSessionSliceV1[];
  selectedEvidenceRefs: string[];
  selectedMemoryRefs: string[];
  selectedLongRangeFolds: LongRangeFoldSnapshotV1[];
}
