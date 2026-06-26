import { describe, expect, test } from "vitest";

import { maybePersistLongRangeFoldSnapshot } from "../internal/long-range-fold-store";
import { buildSystemContextForCall } from "../internal/system-context-service";
import type { FoldedTurnContextV1, TurnContextV1, WorkingStateV1 } from "../internal/system-context-types";

describe("system context service", () => {
  test("builds a multi-layer system prompt for a call", async () => {
    const result = await buildSystemContextForCall({
      request: {
        version: "1",
        workspacePath: "/workspace/demo",
        sessionId: "sess_demo",
        taskId: "task_demo",
        messageId: "msg_user_1",
      },
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      taskTitle: "Fix refresh token flow",
      taskObjective: "Fix refresh token under multi-tab contention and preserve recent conversation continuity. Ignore deployment cleanup for now.",
      taskSummary: "Recent debugging suggests the issue is in refresh ordering under concurrent tabs.",
      dependencySummaries: [
        { id: "task_dep_1", summary: "A dependency task already narrowed the issue to token writeback ordering." },
      ],
      runSummaries: [
        { id: "run_summary_1", runId: "run_prev_1", summary: "A prior run confirmed refresh token handling should not regress on mobile login." },
      ],
      recentMessages: [
        { id: "msg_user_1", role: "user", content: "Fix refresh token first in src/auth/refresh.ts. It breaks under multi-tab." },
        { id: "msg_assistant_1", role: "assistant", content: "I will inspect the latest token refresh logic and constraints." },
      ],
      failureHints: [
        "pytest FAILED tests/auth/test_refresh.py::test_multi_tab_refresh_ordering",
      ],
      memorySummaries: [
        { id: "mem_1", title: "Auth note", summary: "Mobile login and desktop share part of the token store." },
      ],
      evidenceRefs: [
        {
          id: "evid_1",
          kind: "constraint",
          subject: "bash",
          claim: "AssertionError: duplicate tags should return 422",
          confidence: 0.88,
          sourceRunId: "run_demo",
          sourceToolName: "bash",
        },
        {
          id: "evid_2",
          kind: "failure",
          subject: "bash",
          claim: "src/auth/refresh.ts in authService fails mobile login ordering",
          confidence: 0.84,
          sourceRunId: "run_demo",
          sourceToolName: "bash",
        },
      ],
      longRangeFolds: [
        {
          version: "1",
          id: "lfold_1",
          workspaceId: "ws_demo",
          sessionId: "sess_demo",
          taskId: "task_demo",
          generatedAt: new Date().toISOString(),
          intentSummary: "Earlier auth work",
          foldedSummary: "Earlier discussion ruled out login entrypoints and pointed to refresh token writeback ordering.",
          sourceBlockRefs: ["msg_old_1"],
          sourceTurnIds: ["turn_old_1"],
        },
        {
          version: "1",
          id: "lfold_2",
          workspaceId: "ws_demo",
          sessionId: "sess_demo",
          taskId: "task_demo",
          generatedAt: new Date().toISOString(),
          intentSummary: "Unrelated deployment cleanup",
          foldedSummary: "Earlier work was about deployment shell scripts and release note formatting.",
          sourceBlockRefs: ["msg_old_2"],
          sourceTurnIds: ["turn_old_2"],
        },
      ],
    });

    expect(result.turnId).toBeTruthy();
    expect(result.workingStateId).toBeTruthy();
    expect(result.snapshotId).toBeTruthy();
    expect(result.systemText).toContain("[CURRENT INTENT]");
    expect(result.systemText).toContain("[RECENT RAW]");
    expect(result.systemText).toContain("[SESSION-EXPANDED CONTEXT]");
    expect(result.systemText).toContain("[FOLDED LONG-RANGE CONTEXT]");
    expect(result.systemText).toContain("Active Constraints");
    expect(result.systemText).toContain("Working Set");
    expect(result.systemText).toContain("src/auth/refresh.ts");
    expect(result.systemText).toContain("Evidence (constraint)");
    expect(result.systemText).toContain("AssertionError: duplicate tags should return 422");
    expect(result.systemText).toContain("Memory: Mobile login and desktop share part of the token store.");
    expect(result.systemText).toContain("Dependency summary: A dependency task already narrowed the issue to token writeback ordering.");
    expect(result.systemText).toContain("Prior run summary: A prior run confirmed refresh token handling should not regress on mobile login.");
    expect(result.systemText).toContain("Current focus:");
    expect(result.systemText).toContain("Suppressed topics:");
    expect(result.systemText).toContain("Ignore deployment cleanup for now");
    expect(result.systemText).toContain("Recent handoff:");
    expect(result.systemText).toContain("Recent failure thread:");
    expect(result.systemText).toContain("test_multi_tab_refresh_ordering");
    expect(result.systemText).toContain("Earlier discussion ruled out login entrypoints");
    expect(result.systemText).not.toContain("deployment shell scripts");
    expect(result.debug.expandedSliceIds.length).toBeGreaterThan(0);
    expect(result.debug.longRangeFoldIds).toEqual(["lfold_1"]);
    expect(result.internal?.workingState.workingSet.filePaths).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "src/auth/refresh.ts" }),
      ]),
    );
    expect(result.internal?.workingState.workingSet.moduleHints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "authService" }),
      ]),
    );
  });

  test("persists a long-range fold snapshot when folded summary is stable enough", async () => {
    const turn: TurnContextV1 = {
      version: "1",
      turnId: "turn_1",
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      anchorUserMessageId: "msg_1",
      status: "active",
      refreshCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const workingState: WorkingStateV1 = {
      version: "1",
      id: "ws_1",
      generatedAt: new Date().toISOString(),
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      turnId: "turn_1",
      currentIntent: {
        userGoal: "Fix refresh token under multi-tab contention",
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
    const foldedTurn: FoldedTurnContextV1 = {
      version: "1",
      id: "fold_1",
      turnId: "turn_1",
      generatedAt: new Date().toISOString(),
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      summaryText: "The issue is centered on refresh token writeback ordering and multi-tab contention, so this should remain part of the long-range background.",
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

    const result = await maybePersistLongRangeFoldSnapshot({
      turn,
      workingState,
      foldedTurn,
    });

    expect(result).not.toBeNull();
    expect(result?.intentSummary).toContain("refresh token");
    expect(result?.foldedSummary).toContain("long-range background");
  });

  test("refreshes the turn and updates intent when the user goal drifts", async () => {
    const existingTurn: TurnContextV1 = {
      version: "1",
      turnId: "turn_existing",
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      anchorUserMessageId: "msg_same",
      status: "active",
      refreshCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const existingWorkingState: WorkingStateV1 = {
      version: "1",
      id: "wstate_existing",
      generatedAt: new Date().toISOString(),
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      turnId: existingTurn.turnId,
      currentIntent: {
        userGoal: "Fix refresh token concurrency bug",
        confidence: 0.9,
        derivedFrom: ["msg_same"],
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

    const result = await buildSystemContextForCall({
      request: {
        version: "1",
        workspacePath: "/workspace/demo",
        sessionId: "sess_demo",
        taskId: "task_demo",
        messageId: "msg_same",
      },
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      taskTitle: "Active task",
      taskObjective: "Instead update deployment release notes",
      existingTurn,
      existingWorkingState,
    });

    expect(result.internal?.turn.turnId).toBe(existingTurn.turnId);
    expect(result.internal?.turn.refreshCount).toBe(1);
    expect(result.internal?.workingState.currentIntent.userGoal).toBe("Instead update deployment release notes");
    expect(result.internal?.workingState.currentIntent.continuationOf).toBe("Fix refresh token concurrency bug");
  });

  test("keeps replace-mode platform context separate from native OpenCode system instructions", async () => {
    const result = await buildSystemContextForCall({
      request: {
        version: "1",
        workspacePath: "/workspace/demo",
        sessionId: "sess_replace",
        taskId: "task_replace",
        messageId: "msg_replace",
        contextMode: "replace",
        nativeSystem: [
          "Use OpenCode tools carefully and ask for permission when required.",
          "Inspect files before editing.",
        ],
      },
      workspaceId: "ws_replace",
      sessionId: "sess_replace",
      taskId: "task_replace",
      taskTitle: "Fix benchmark task",
      taskObjective: "Fix failing SWE-Bench tests in src/app.py.",
      recentMessages: [
        { id: "msg_replace", role: "user", content: "Fix failing SWE-Bench tests in src/app.py." },
      ],
    });

    expect(result.systemText).toContain("[CURRENT INTENT]");
    expect(result.systemText).toContain("src/app.py");
    expect(result.systemText).not.toContain("[PLATFORM RUNTIME CONTRACT]");
    expect(result.systemText).not.toContain("[OPENCODE NATIVE RUNTIME CONTRACT]");
    expect(result.systemText).not.toContain("Inspect files before editing.");
  });

  test("minimal loading profile renders only hard anchors while retaining full internal snapshot", async () => {
    const result = await buildSystemContextForCall({
      request: {
        version: "1",
        workspacePath: "/workspace/demo",
        sessionId: "sess_minimal",
        taskId: "task_minimal",
        messageId: "msg_minimal",
        contextMode: "inject",
        loadingProfile: "minimal",
      },
      workspaceId: "ws_minimal",
      sessionId: "sess_minimal",
      taskId: "task_minimal",
      taskTitle: "Fix focused bug",
      taskObjective: "Fix src/app.py without touching unrelated files.",
      taskSummary: "The active issue is in src/app.py.",
      runSummaries: [
        { id: "run_prev", summary: "Previous run inspected src/other.py and produced a long note." },
      ],
      recentMessages: [
        { id: "msg_minimal", role: "user", content: "Fix src/app.py without touching unrelated files." },
        { id: "msg_assistant", role: "assistant", content: "I inspected src/app.py and src/other.py." },
      ],
      evidenceRefs: [
        {
          id: "evid_minimal",
          kind: "constraint",
          subject: "user",
          claim: "Do not touch unrelated files.",
          confidence: 0.9,
        },
      ],
      longRangeFolds: [
        {
          version: "1",
          id: "lfold_minimal",
          workspaceId: "ws_minimal",
          sessionId: "sess_minimal",
          taskId: "task_minimal",
          generatedAt: new Date().toISOString(),
          intentSummary: "Earlier app.py work",
          foldedSummary: "Earlier work discussed src/app.py in detail.",
          sourceBlockRefs: ["old_msg_1"],
          sourceTurnIds: ["old_turn_1"],
        },
      ],
    });

    expect(result.debug.loadingProfile).toBe("minimal");
    expect(result.systemText).toContain("[CURRENT INTENT]");
    expect(result.systemText).toContain("Fix src/app.py");
    expect(result.systemText).not.toContain("[RECENT RAW]");
    expect(result.systemText).not.toContain("[SESSION-EXPANDED CONTEXT]");
    expect(result.systemText).not.toContain("[FOLDED LONG-RANGE CONTEXT]");
    expect(result.internal?.snapshot.recentRawBlocks.length).toBeGreaterThan(0);
  });
});
