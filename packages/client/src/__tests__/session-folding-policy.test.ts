import { describe, expect, test } from "vitest";

import { selectFoldingCandidates } from "../internal/session-folding-policy";
import type { WorkingStateV1 } from "../internal/system-context-types";

describe("session folding policy", () => {
  test("prefers candidates matching working-set and constraints even when goal is broad", () => {
    const workingState = buildWorkingState({
      userGoal: "Fix the regression",
      constraints: ["do not break mobile login"],
      filePaths: ["src/auth/refresh.ts"],
      moduleHints: ["authService"],
    });

    const decision = selectFoldingCandidates({
      workingState,
      candidates: [
        {
          id: "run_auth_refresh",
          kind: "run-summary",
          text: "Prior run summary: src/auth/refresh.ts in authService must preserve mobile login behavior.",
          sourceRef: "run_auth_refresh",
        },
        {
          id: "run_deploy",
          kind: "run-summary",
          text: "Prior run summary: deployment shell script cleanup for release packaging.",
          sourceRef: "run_deploy",
        },
      ],
    });

    expect(decision.selectedCandidates.map((candidate) => candidate.id)).toContain("run_auth_refresh");
    expect(decision.selectedCandidates.map((candidate) => candidate.id)).not.toContain("run_deploy");
  });

  test("suppressed topics lower unrelated candidate selection", () => {
    const workingState = buildWorkingState({
      userGoal: "Fix refresh token concurrency bug",
      suppressedTopics: ["ignore deployment cleanup for now"],
    });

    const decision = selectFoldingCandidates({
      workingState,
      candidates: [
        {
          id: "run_refresh",
          kind: "run-summary",
          text: "Prior run summary: refresh token concurrency bug affects multi-tab writeback ordering.",
          sourceRef: "run_refresh",
        },
        {
          id: "run_deploy",
          kind: "run-summary",
          text: "Prior run summary: deployment cleanup and release packaging follow-up.",
          sourceRef: "run_deploy",
        },
      ],
      longRangeFolds: [
        {
          version: "1",
          id: "fold_refresh",
          workspaceId: "ws_demo",
          sessionId: "sess_demo",
          taskId: "task_demo",
          generatedAt: new Date().toISOString(),
          intentSummary: "Earlier refresh debugging",
          foldedSummary: "Earlier work isolated refresh token concurrency and writeback ordering under multi-tab contention.",
          sourceBlockRefs: ["blk_refresh"],
          sourceTurnIds: ["turn_refresh"],
        },
        {
          version: "1",
          id: "fold_deploy",
          workspaceId: "ws_demo",
          sessionId: "sess_demo",
          taskId: "task_demo",
          generatedAt: new Date().toISOString(),
          intentSummary: "Earlier deployment cleanup",
          foldedSummary: "Earlier work focused on deployment cleanup and release packaging.",
          sourceBlockRefs: ["blk_deploy"],
          sourceTurnIds: ["turn_deploy"],
        },
      ],
    });

    expect(decision.selectedCandidates.map((candidate) => candidate.id)).toContain("run_refresh");
    expect(decision.selectedCandidates.map((candidate) => candidate.id)).not.toContain("run_deploy");
    expect(decision.selectedLongRangeFolds.map((fold) => fold.id)).toContain("fold_refresh");
    expect(decision.selectedLongRangeFolds.map((fold) => fold.id)).not.toContain("fold_deploy");
  });

  test("ignores invalidated or superseded long-range folds", () => {
    const workingState = buildWorkingState({
      userGoal: "Fix refresh token concurrency bug",
    });

    const decision = selectFoldingCandidates({
      workingState,
      candidates: [],
      longRangeFolds: [
        {
          version: "1",
          id: "fold_active",
          workspaceId: "ws_demo",
          sessionId: "sess_demo",
          taskId: "task_demo",
          generatedAt: new Date().toISOString(),
          intentSummary: "Earlier refresh debugging",
          foldedSummary: "Earlier work isolated refresh token concurrency and writeback ordering under multi-tab contention.",
          sourceBlockRefs: ["blk_active"],
          sourceTurnIds: ["turn_active"],
        },
        {
          version: "1",
          id: "fold_invalidated",
          workspaceId: "ws_demo",
          sessionId: "sess_demo",
          taskId: "task_demo",
          generatedAt: new Date().toISOString(),
          intentSummary: "Earlier refresh debugging",
          foldedSummary: "This older fold is invalidated and should never be reselected.",
          sourceBlockRefs: ["blk_invalidated"],
          sourceTurnIds: ["turn_invalidated"],
          invalidatedAt: new Date().toISOString(),
        },
        {
          version: "1",
          id: "fold_superseded",
          workspaceId: "ws_demo",
          sessionId: "sess_demo",
          taskId: "task_demo",
          generatedAt: new Date().toISOString(),
          intentSummary: "Earlier refresh debugging",
          foldedSummary: "This older fold was superseded by a newer fold and should stay hidden.",
          sourceBlockRefs: ["blk_superseded"],
          sourceTurnIds: ["turn_superseded"],
          supersededBy: "fold_active",
        },
      ],
    });

    expect(decision.selectedLongRangeFolds.map((fold) => fold.id)).toEqual(["fold_active"]);
  });
});

function buildWorkingState(input?: {
  userGoal?: string;
  constraints?: string[];
  suppressedTopics?: string[];
  filePaths?: string[];
  moduleHints?: string[];
}): WorkingStateV1 {
  return {
    version: "1",
    id: "wstate_1",
    generatedAt: new Date().toISOString(),
    workspaceId: "ws_demo",
    sessionId: "sess_demo",
    taskId: "task_demo",
    turnId: "turn_demo",
    currentIntent: {
      userGoal: input?.userGoal ?? "Fix refresh token issue",
      confidence: 0.9,
      derivedFrom: ["msg_1"],
    },
    activeConstraints: (input?.constraints ?? []).map((text, index) => ({
      id: `constraint_${index}`,
      text,
      source: "user" as const,
      confidence: 0.8,
      updatedAt: new Date().toISOString(),
    })),
    activeTodos: [],
    suppressedTopics: (input?.suppressedTopics ?? []).map((text, index) => ({
      id: `suppressed_${index}`,
      text,
      source: "user" as const,
      confidence: 0.75,
      updatedAt: new Date().toISOString(),
    })),
    openQuestions: [],
    workingSet: {
      filePaths: (input?.filePaths ?? []).map((path) => ({
        path,
        source: "explicit" as const,
        confidence: 0.9,
      })),
      artifactIds: [],
      moduleHints: (input?.moduleHints ?? []).map((name) => ({
        name,
        source: "inferred" as const,
        confidence: 0.7,
      })),
    },
    activeEvidenceRefs: [],
    activeTaskIds: ["task_demo"],
    dependencyTaskIds: [],
    recentFailureHints: [],
  };
}
