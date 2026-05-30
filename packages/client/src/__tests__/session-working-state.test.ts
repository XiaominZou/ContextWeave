import { describe, expect, test } from "vitest";

import { buildOrRefreshWorkingState } from "../internal/session-working-state";
import type { TurnContextV1, WorkingStateV1 } from "../internal/system-context-types";

describe("session working state", () => {
  test("updates current intent text when a new user goal is observed", async () => {
    const turn = makeTurn("turn_1");
    const existing = makeWorkingState({
      turnId: turn.turnId,
      userGoal: "Fix refresh token concurrency bug",
    });

    const updated = await buildOrRefreshWorkingState({
      turn,
      existingState: existing,
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      observations: [
        {
          kind: "user-goal",
          text: "Instead update deployment release notes",
          sourceRef: "msg_2",
          confidence: 0.95,
          observedAt: new Date().toISOString(),
        },
      ],
    });

    expect(updated.currentIntent.userGoal).toBe("Instead update deployment release notes");
    expect(updated.currentIntent.continuationOf).toBe("Fix refresh token concurrency bug");
    expect(updated.currentIntent.derivedFrom).toEqual(expect.arrayContaining(["msg_1", "msg_2"]));
  });
});

function makeTurn(turnId: string): TurnContextV1 {
  return {
    version: "1",
    turnId,
    workspaceId: "ws_demo",
    sessionId: "sess_demo",
    taskId: "task_demo",
    anchorUserMessageId: "msg_1",
    status: "active",
    refreshCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function makeWorkingState(input: { turnId: string; userGoal: string }): WorkingStateV1 {
  return {
    version: "1",
    id: "wstate_1",
    generatedAt: new Date().toISOString(),
    workspaceId: "ws_demo",
    sessionId: "sess_demo",
    taskId: "task_demo",
    turnId: input.turnId,
    currentIntent: {
      userGoal: input.userGoal,
      confidence: 0.8,
      derivedFrom: ["msg_1"],
    },
    activeConstraints: [],
    activeTodos: [],
    suppressedTopics: [],
    openQuestions: [],
    workingSet: { filePaths: [], artifactIds: [], moduleHints: [] },
    activeEvidenceRefs: [],
    activeTaskIds: ["task_demo"],
    dependencyTaskIds: [],
    recentFailureHints: [],
  };
}
