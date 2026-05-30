import { describe, expect, test } from "vitest";

import {
  createPriorTurnSummary,
  dedupeRunSummaries,
  scoreRunSummary,
  selectRelevantRunSummaries,
} from "../internal/session-run-summary";
import type { TurnContextV1, WorkingStateV1 } from "../internal/system-context-types";

describe("session run summary", () => {
  test("creates a prior-turn summary from working state signals", () => {
    const previousTurn: TurnContextV1 = {
      version: "1",
      turnId: "turn_prev",
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      anchorUserMessageId: "msg_prev",
      status: "active",
      refreshCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const nextTurn: TurnContextV1 = {
      ...previousTurn,
      turnId: "turn_next",
      anchorUserMessageId: "msg_next",
      updatedAt: new Date().toISOString(),
    };
    const previousWorkingState: WorkingStateV1 = {
      version: "1",
      id: "wstate_prev",
      generatedAt: new Date().toISOString(),
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      turnId: "turn_prev",
      currentIntent: {
        userGoal: "Fix src/auth/refresh.ts first",
        confidence: 0.9,
        derivedFrom: ["msg_prev"],
      },
      activeConstraints: [
        {
          id: "constraint_1",
          text: "do not break mobile login",
          source: "user",
          confidence: 0.8,
          updatedAt: new Date().toISOString(),
        },
      ],
      activeTodos: [],
      suppressedTopics: [],
      openQuestions: [
        {
          id: "question_1",
          text: "refresh ordering under multi-tab contention",
          source: "tool",
          confidence: 0.76,
          updatedAt: new Date().toISOString(),
        },
      ],
      workingSet: {
        filePaths: [{ path: "src/auth/refresh.ts", source: "explicit", confidence: 0.9 }],
        artifactIds: [],
        moduleHints: [{ name: "authService", source: "inferred", confidence: 0.7 }],
      },
      activeEvidenceRefs: [],
      activeTaskIds: ["task_demo"],
      dependencyTaskIds: [],
      recentFailureHints: [],
    };

    const summary = createPriorTurnSummary({
      previousTurn,
      nextTurn,
      previousWorkingState,
      taskId: "task_demo",
      createId: () => "run_summary_1",
      now: "2026-04-22T00:00:00.000Z",
    });

    expect(summary).toMatchObject({
      id: "run_summary_1",
      runId: "turn_prev",
      taskId: "task_demo",
      turnId: "turn_prev",
    });
    expect(summary?.summary).toContain("Intent: Fix src/auth/refresh.ts first");
    expect(summary?.summary).toContain("Constraints: do not break mobile login");
    expect(summary?.summary).toContain("Open questions: refresh ordering under multi-tab contention");
    expect(summary?.summary).toContain("Files: src/auth/refresh.ts");
    expect(summary?.summary).toContain("Modules: authService");
  });

  test("dedupes and selects relevant prior summaries", () => {
    const records = dedupeRunSummaries([
      {
        id: "run_summary_1",
        runId: "run_1",
        taskId: "task_demo",
        turnId: "turn_1",
        createdAt: new Date().toISOString(),
        summary: "Intent: Fix refresh token writeback ordering | Files: src/auth/refresh.ts",
      },
      {
        id: "run_summary_1_dup",
        runId: "run_1",
        taskId: "task_demo",
        turnId: "turn_1",
        createdAt: new Date().toISOString(),
        summary: "Intent: Fix refresh token writeback ordering | Files: src/auth/refresh.ts",
      },
      {
        id: "run_summary_2",
        runId: "run_2",
        taskId: "task_demo",
        turnId: "turn_2",
        createdAt: new Date().toISOString(),
        summary: "Intent: clean deployment scripts and release packaging",
      },
    ]);

    expect(records).toHaveLength(2);
    expect(scoreRunSummary(records[0], "refresh token authService mobile login")).toBeGreaterThan(
      scoreRunSummary(records[1], "refresh token authService mobile login"),
    );

    const selected = selectRelevantRunSummaries(records, "refresh token authService mobile login");
    expect(selected[0]?.id).toBe("run_summary_1");
    expect(selected.map((record) => record.id)).toContain("run_summary_2");
  });

  test("selection can use working-set and constraint signals beyond the raw query", () => {
    const records = [
      {
        id: "run_summary_focus",
        runId: "run_focus",
        taskId: "task_demo",
        turnId: "turn_focus",
        createdAt: new Date().toISOString(),
        summary: "Intent: stabilize mobile auth ordering | Files: src/auth/refresh.ts | Modules: authService",
      },
      {
        id: "run_summary_other",
        runId: "run_other",
        taskId: "task_demo",
        turnId: "turn_other",
        createdAt: new Date().toISOString(),
        summary: "Intent: cleanup deployment pipeline and release packaging",
      },
    ];

    const selected = selectRelevantRunSummaries(records, "focus on ordering", {
      signals: ["src/auth/refresh.ts", "authService", "do not break mobile login"],
    });

    expect(selected[0]?.id).toBe("run_summary_focus");
  });
});
