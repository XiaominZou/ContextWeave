import { describe, expect, test } from "vitest";

import { mergeLongRangeFolds, maybePersistLongRangeFoldSnapshot } from "../internal/long-range-fold-store";
import type { FoldedTurnContextV1, LongRangeFoldSnapshotV1, TurnContextV1, WorkingStateV1 } from "../internal/system-context-types";

describe("long range fold store", () => {
  test("skips creating a near-duplicate long-range fold", async () => {
    const turn = makeTurn("turn_1");
    const workingState = makeWorkingState("Fix refresh token writeback ordering");
    const foldedTurn = makeFoldedTurn(
      "Task: Fix refresh token\nIntent: Fix refresh token writeback ordering\nSummary: multi-tab writeback ordering remains the core issue.",
    );
    const existingFolds: LongRangeFoldSnapshotV1[] = [
      {
        version: "1",
        id: "lfold_existing",
        workspaceId: "ws_demo",
        sessionId: "sess_demo",
        taskId: "task_demo",
        generatedAt: new Date().toISOString(),
        intentSummary: "Fix refresh token writeback ordering",
        foldedSummary: "Task: Fix refresh token Intent: Fix refresh token writeback ordering Summary: multi-tab writeback ordering remains the core issue.",
        sourceBlockRefs: ["blk_1"],
        sourceTurnIds: ["turn_prev"],
      },
    ];

    const created = await maybePersistLongRangeFoldSnapshot({
      turn,
      workingState,
      foldedTurn,
      existingFolds,
    });

    expect(created).toBeNull();
  });

  test("supersedes older related folds when a stronger fold is created", () => {
    const existingFolds: LongRangeFoldSnapshotV1[] = [
      {
        version: "1",
        id: "lfold_old",
        workspaceId: "ws_demo",
        sessionId: "sess_demo",
        taskId: "task_demo",
        generatedAt: "2026-04-20T00:00:00.000Z",
        intentSummary: "Fix refresh token writeback ordering",
        foldedSummary: "Earlier fold said refresh token writeback ordering was the main auth issue.",
        sourceBlockRefs: ["blk_old"],
        sourceTurnIds: ["turn_old"],
      },
      {
        version: "1",
        id: "lfold_other",
        workspaceId: "ws_demo",
        sessionId: "sess_demo",
        taskId: "task_demo",
        generatedAt: "2026-04-19T00:00:00.000Z",
        intentSummary: "Deployment cleanup",
        foldedSummary: "Earlier fold only covered deployment shell script cleanup.",
        sourceBlockRefs: ["blk_other"],
        sourceTurnIds: ["turn_other"],
      },
    ];

    const candidate: LongRangeFoldSnapshotV1 = {
      version: "1",
      id: "lfold_new",
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      generatedAt: "2026-04-22T00:00:00.000Z",
      intentSummary: "Fix refresh token writeback ordering and mobile login safety",
      foldedSummary: "The refreshed long-range fold keeps refresh token writeback ordering and mobile login safety as the lasting auth context.",
      sourceBlockRefs: ["blk_new"],
      sourceTurnIds: ["turn_new"],
    };

    const merged = mergeLongRangeFolds(existingFolds, candidate);

    expect(merged.created?.supersedes).toEqual(["lfold_old"]);
    const superseded = merged.folds.find((fold) => fold.id === "lfold_old");
    expect(superseded?.supersededBy).toBe("lfold_new");
    expect(superseded?.invalidatedAt).toBe("2026-04-22T00:00:00.000Z");
    const unrelated = merged.folds.find((fold) => fold.id === "lfold_other");
    expect(unrelated?.invalidatedAt).toBeUndefined();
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

function makeWorkingState(userGoal: string): WorkingStateV1 {
  return {
    version: "1",
    id: "wstate_1",
    generatedAt: new Date().toISOString(),
    workspaceId: "ws_demo",
    sessionId: "sess_demo",
    taskId: "task_demo",
    turnId: "turn_1",
    currentIntent: {
      userGoal,
      confidence: 0.9,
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

function makeFoldedTurn(summaryText: string): FoldedTurnContextV1 {
  return {
    version: "1",
    id: "fold_1",
    turnId: "turn_1",
    generatedAt: new Date().toISOString(),
    workspaceId: "ws_demo",
    sessionId: "sess_demo",
    taskId: "task_demo",
    summaryText,
    activeTaskIds: ["task_demo"],
    selectedBlockRefs: ["blk_1"],
    droppedBlockRefs: [],
    evidenceRefs: [],
    memoryRefs: [],
    laneHints: {
      recentRawBudget: 25000,
      sessionExpandedBudget: 42000,
      foldedLongRangeBudget: 15000,
    },
  };
}
