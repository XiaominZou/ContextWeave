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
    expect(updated.goalModel?.rootGoal).toBe("Instead update deployment release notes");
    expect(updated.goalModel?.currentSubgoal).toBe("Instead update deployment release notes");
    expect(updated.goalModel?.driftSignals.at(-1)).toEqual(
      expect.objectContaining({ kind: "explicit-pivot", sourceRef: "msg_2" }),
    );
  });

  test("keeps root goal stable when a follow-up is only a subgoal", async () => {
    const turn = makeTurn("turn_1");
    const existing = {
      ...makeWorkingState({
        turnId: turn.turnId,
        userGoal: "Fix refresh token concurrency bug",
      }),
      goalModel: {
        rootGoal: "Fix refresh token concurrency bug",
        currentSubgoal: "Inspect src/auth/refresh.ts",
        doneCriteria: ["refresh tests pass"],
        driftSignals: [],
      },
    };

    const updated = await buildOrRefreshWorkingState({
      turn,
      existingState: existing,
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      observations: [
        {
          kind: "user-goal",
          text: "Now inspect the failing assertion in tests/auth/test_refresh.py",
          sourceRef: "msg_3",
          confidence: 0.9,
          observedAt: new Date().toISOString(),
        },
      ],
    });

    expect(updated.goalModel?.rootGoal).toBe("Fix refresh token concurrency bug");
    expect(updated.goalModel?.currentSubgoal).toBe("Now inspect the failing assertion in tests/auth/test_refresh.py");
    expect(updated.goalModel?.driftSignals.at(-1)).toEqual(
      expect.objectContaining({ kind: "continuity", sourceRef: "msg_3" }),
    );
  });

  test.each([
    {
      text: "Continue with the refresh token bug and inspect src/auth/refresh.ts",
      expectedRoot: "Fix refresh token concurrency bug",
      expectedKind: "continuity",
    },
    {
      text: "Now inspect the failing assertion in tests/auth/test_refresh.py",
      expectedRoot: "Fix refresh token concurrency bug",
      expectedKind: "continuity",
    },
    {
      text: "Also check README wording after this",
      expectedRoot: "Fix refresh token concurrency bug",
      expectedKind: "continuity",
    },
    {
      text: "Switch to a new task: update deployment release notes",
      expectedRoot: "Switch to a new task: update deployment release notes",
      expectedKind: "explicit-pivot",
    },
  ])("tracks root goal drift for $text", async ({ text, expectedRoot, expectedKind }) => {
    const turn = makeTurn("turn_drift");
    const existing = {
      ...makeWorkingState({
        turnId: turn.turnId,
        userGoal: "Fix refresh token concurrency bug",
      }),
      goalModel: {
        rootGoal: "Fix refresh token concurrency bug",
        currentSubgoal: "Inspect refresh implementation",
        doneCriteria: ["refresh tests pass"],
        driftSignals: [],
      },
    };

    const updated = await buildOrRefreshWorkingState({
      turn,
      existingState: existing,
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      observations: [
        {
          kind: "user-goal",
          text,
          sourceRef: "msg_drift",
          confidence: 0.9,
          observedAt: new Date().toISOString(),
        },
      ],
    });

    expect(updated.goalModel?.rootGoal).toBe(expectedRoot);
    expect(updated.goalModel?.currentSubgoal).toBe(text);
    expect(updated.goalModel?.driftSignals.at(-1)).toEqual(
      expect.objectContaining({ kind: expectedKind, sourceRef: "msg_drift" }),
    );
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
    goalModel: {
      rootGoal: input.userGoal,
      currentSubgoal: input.userGoal,
      doneCriteria: [],
      driftSignals: [],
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
