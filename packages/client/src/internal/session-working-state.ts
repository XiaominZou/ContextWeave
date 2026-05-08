import { nextId } from "./ids";
import type {
  BeliefItemV1,
  ObservationV1,
  SystemContextEvidenceRefV1,
  TurnContextV1,
  WorkingStatePatchV1,
  WorkingStateV1,
} from "./system-context-types";

interface BuildOrRefreshWorkingStateInput {
  turn: TurnContextV1;
  observations: ObservationV1[];
  existingState?: WorkingStateV1;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  runId?: string;
  evidenceRefs?: SystemContextEvidenceRefV1[];
  now?: string;
}

export async function buildOrRefreshWorkingState(input: BuildOrRefreshWorkingStateInput): Promise<WorkingStateV1> {
  if (!input.existingState) {
    return buildInitialWorkingState(input);
  }

  const patch = buildWorkingStatePatch(input.observations, input.evidenceRefs, input.now);
  if (!patch.updateIntent && !patch.addConstraints?.length && !patch.addOpenQuestions?.length && !patch.addEvidenceRefs?.length && !patch.updateWorkingSet) {
    return input.existingState;
  }

  return patchWorkingState(input.existingState, patch, input.now);
}

function buildInitialWorkingState(input: BuildOrRefreshWorkingStateInput): WorkingStateV1 {
  const now = input.now ?? new Date().toISOString();
  const goal = input.observations.find((observation) => observation.kind === "user-goal")?.text ?? "Continue current task";
  const evidenceRefs = input.evidenceRefs ?? [];
  return {
    version: "1",
    id: nextId("wstate"),
    generatedAt: now,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    taskId: input.taskId,
    turnId: input.turn.turnId,
    runId: input.runId,
    currentIntent: {
      userGoal: goal,
      intentType: "execute",
      confidence: 0.8,
      derivedFrom: input.observations.map((observation) => observation.sourceRef ?? observation.text),
    },
    activeConstraints: [
      ...toBeliefItems(input.observations.filter((observation) => observation.kind === "constraint")),
      ...toBeliefItemsFromEvidence(evidenceRefs.filter((evidence) => evidence.kind === "constraint"), now),
    ],
    activeTodos: [],
    suppressedTopics: toBeliefItems(input.observations.filter((observation) => observation.kind === "suppression")),
    openQuestions: [
      ...toBeliefItems(input.observations.filter((observation) => observation.kind === "failure")),
      ...toBeliefItemsFromEvidence(evidenceRefs.filter((evidence) => evidence.kind === "failure"), now),
    ],
    workingSet: {
      filePaths: input.observations
        .filter((observation) => observation.kind === "working-set")
        .map((observation) => ({ path: observation.text, source: "inferred" as const, confidence: observation.confidence })),
      artifactIds: evidenceRefs
        .filter((evidence) => evidence.kind === "artifact")
        .map((evidence) => ({ id: evidence.claim, source: "inferred" as const, confidence: evidence.confidence })),
      moduleHints: input.observations
        .filter((observation) => observation.kind === "module-hint")
        .map((observation) => ({ name: observation.text, source: "inferred" as const, confidence: observation.confidence })),
    },
    activeEvidenceRefs: evidenceRefs.map((evidence) => evidence.id),
    activeTaskIds: [input.taskId],
    dependencyTaskIds: [],
    recentFailureHints: input.observations.filter((observation) => observation.kind === "failure").map((observation) => observation.text),
  };
}

function buildWorkingStatePatch(
  observations: ObservationV1[],
  evidenceRefs?: SystemContextEvidenceRefV1[],
  now?: string,
): WorkingStatePatchV1 {
  const patch: WorkingStatePatchV1 = {};
  const goal = observations.find((observation) => observation.kind === "user-goal");
  if (goal) {
    patch.updateIntent = {
      userGoal: goal.text,
      confidence: goal.confidence,
      derivedFrom: [goal.sourceRef ?? goal.text],
    };
  }
  const constraints = toBeliefItems(observations.filter((observation) => observation.kind === "constraint"), now);
  if (constraints.length) {
    patch.addConstraints = constraints;
  }
  const suppressedTopics = toBeliefItems(observations.filter((observation) => observation.kind === "suppression"), now);
  if (suppressedTopics.length) {
    patch.addSuppressedTopics = suppressedTopics;
  }
  const failures = toBeliefItems(observations.filter((observation) => observation.kind === "failure"), now);
  if (failures.length) {
    patch.addOpenQuestions = failures;
  }
  const evidenceConstraints = toBeliefItemsFromEvidence((evidenceRefs ?? []).filter((evidence) => evidence.kind === "constraint"), now);
  if (evidenceConstraints.length) {
    patch.addConstraints = [...(patch.addConstraints ?? []), ...evidenceConstraints];
  }
  const evidenceFailures = toBeliefItemsFromEvidence((evidenceRefs ?? []).filter((evidence) => evidence.kind === "failure"), now);
  if (evidenceFailures.length) {
    patch.addOpenQuestions = [...(patch.addOpenQuestions ?? []), ...evidenceFailures];
  }
  const workingSet = observations.filter((observation) => observation.kind === "working-set");
  const moduleHints = observations.filter((observation) => observation.kind === "module-hint");
  const evidenceArtifacts = (evidenceRefs ?? []).filter((evidence) => evidence.kind === "artifact");
  if (workingSet.length || moduleHints.length || evidenceArtifacts.length) {
    patch.updateWorkingSet = {
      filePaths: workingSet.map((observation) => ({ path: observation.text, source: "inferred", confidence: observation.confidence })),
      artifactIds: evidenceArtifacts.map((evidence) => ({
        id: evidence.claim,
        source: "inferred",
        confidence: evidence.confidence,
      })),
      moduleHints: moduleHints.map((observation) => ({
        name: observation.text,
        source: "inferred",
        confidence: observation.confidence,
      })),
    };
  }
  if (evidenceRefs?.length) {
    patch.addEvidenceRefs = evidenceRefs.map((evidence) => evidence.id);
  }
  return patch;
}

function patchWorkingState(state: WorkingStateV1, patch: WorkingStatePatchV1, now?: string): WorkingStateV1 {
  const updatedAt = now ?? new Date().toISOString();
  return {
    ...state,
    generatedAt: updatedAt,
    currentIntent: patch.updateIntent
      ? {
          ...state.currentIntent,
          userGoal: patch.updateIntent.userGoal,
          confidence: Math.max(state.currentIntent.confidence, patch.updateIntent.confidence, 0.85),
          derivedFrom: [...new Set([...state.currentIntent.derivedFrom, ...patch.updateIntent.derivedFrom])],
          continuationOf:
            state.currentIntent.userGoal === patch.updateIntent.userGoal
              ? state.currentIntent.continuationOf
              : state.currentIntent.userGoal,
        }
      : state.currentIntent,
    activeConstraints: [...state.activeConstraints, ...(patch.addConstraints ?? [])],
    suppressedTopics: [...state.suppressedTopics, ...(patch.addSuppressedTopics ?? [])],
    openQuestions: [...state.openQuestions, ...(patch.addOpenQuestions ?? [])],
    workingSet: patch.updateWorkingSet ?? state.workingSet,
    activeEvidenceRefs: [...new Set([...state.activeEvidenceRefs, ...(patch.addEvidenceRefs ?? [])])],
    recentFailureHints: [
      ...state.recentFailureHints,
      ...(patch.addOpenQuestions ?? []).map((item) => item.text),
    ],
  };
}

function toBeliefItems(observations: ObservationV1[], now?: string): BeliefItemV1[] {
  return observations.map((observation) => ({
    id: nextId("belief"),
    text: observation.text,
    source: mapObservationSource(observation.kind),
    sourceRef: observation.sourceRef,
    confidence: observation.confidence,
    updatedAt: now ?? observation.observedAt,
  }));
}

function toBeliefItemsFromEvidence(evidenceRefs: SystemContextEvidenceRefV1[], now?: string): BeliefItemV1[] {
  return evidenceRefs.map((evidence) => ({
    id: nextId("belief"),
    text: evidence.claim,
    source: "tool",
    sourceRef: evidence.id,
    confidence: evidence.confidence,
    updatedAt: now ?? new Date().toISOString(),
  }));
}

function mapObservationSource(kind: ObservationV1["kind"]): BeliefItemV1["source"] {
  switch (kind) {
    case "user-goal":
    case "constraint":
    case "suppression":
      return "user";
    case "failure":
      return "tool";
    case "recent-thread-support":
    case "decision":
      return "assistant";
    case "module-hint":
      return "assistant";
    default:
      return "policy";
  }
}
