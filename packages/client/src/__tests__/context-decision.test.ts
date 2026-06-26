import { describe, expect, test } from "vitest";
import { buildContextFrame, decideContextOperation } from "../internal/context-decision";

describe("context decision", () => {
  test("keeps WorkingState as goal authority and treats canvas as selected-ref projection", () => {
    const frame = buildContextFrame({
      workspaceId: "ws_1",
      sessionId: "sess_1",
      taskId: "task_1",
      adapter: {
        runtime: "opencode",
        canModifyMessages: true,
        canModifySystem: true,
      },
      desiredMode: "inject",
      taskObjective: "Old task objective about docs",
      workingState: {
        version: "1",
        id: "wstate_1",
        generatedAt: "2026-06-08T00:00:00.000Z",
        workspaceId: "ws_1",
        sessionId: "sess_1",
        taskId: "task_1",
        turnId: "turn_1",
        currentIntent: {
          userGoal: "Fix src/app.py delete behavior",
          confidence: 0.9,
          derivedFrom: ["user_msg_1"],
        },
        activeConstraints: [],
        activeTodos: [],
        suppressedTopics: [],
        openQuestions: [],
        workingSet: {
          filePaths: [{ path: "src/app.py", source: "inferred", confidence: 0.8 }],
          artifactIds: [],
          moduleHints: [],
        },
        activeEvidenceRefs: ["evidence_1"],
        activeTaskIds: ["task_1"],
        dependencyTaskIds: [],
        recentFailureHints: [],
      },
      snapshot: {
        version: "2",
        snapshotId: "ctxv2_1",
        turnId: "turn_1",
        workingStateId: "wstate_1",
        generatedAt: "2026-06-08T00:00:00.000Z",
        hardSections: [{
          id: "ctxblk_1",
          kind: "system",
          title: "Current Intent",
          content: "Fix src/app.py delete behavior",
          sourceRef: "wstate_1",
          metadata: { lane: "hard-section" },
        }],
        recentRawBlocks: [],
        sessionExpandedBlocks: [],
        foldedLongRangeBlocks: [],
        droppedBlockRefs: ["old_summary_1"],
        tokenUsage: {
          hardSections: 10,
          recentRaw: 0,
          sessionExpanded: 0,
          foldedLongRange: 0,
          total: 10,
        },
      },
      evidenceRefs: [{
        id: "evidence_1",
        kind: "failure",
        subject: "pytest",
        claim: "tests/test_app.py failed",
        confidence: 0.85,
      }],
      toolResultRefs: [{
        id: "tool_1",
        resultRef: "tool-result://1",
        status: "error",
        toolName: "bash",
      }, {
        id: "tool_old_ok_1",
        status: "ok",
      }, {
        id: "tool_old_ok_2",
        status: "ok",
      }, {
        id: "tool_old_ok_3",
        status: "ok",
      }, {
        id: "tool_old_ok_4",
        status: "ok",
      }],
      graphSummaries: [{ id: "graph_1", kind: "run-ref", summaryText: "Prior app.py run" }],
      activeCanvas: {
        id: "canvas_1",
        sourceEvidenceRefs: ["evidence_1"],
        sourceToolResultRefs: ["tool_1", "tool_old_ok_1", "tool_old_ok_2", "tool_old_ok_3", "tool_old_ok_4"],
        sourceGraphNodeIds: ["graph_1", "graph_not_selected"],
      },
      runtimeMessages: [{ id: "msg_1", role: "user", content: "Fix src/app.py" }],
      tokenEstimates: {
        native: 1000,
        selectedNative: 600,
        injected: 100,
      },
    });

    const decision = decideContextOperation(frame);

    expect(decision.action).toBe("inject");
    expect(decision.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "goal-mismatch",
          severity: "medium",
        }),
      ]),
    );
    expect(decision.selectedSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceRef: "wstate_1", kind: "working-state" }),
        expect.objectContaining({ sourceRef: "evidence_1" }),
        expect.objectContaining({ sourceRef: "tool_1" }),
      ]),
    );
    expect(decision.projection.selectedCanvasSourceRefs).toEqual(
      expect.arrayContaining(["evidence_1", "tool_1", "tool_old_ok_2", "tool_old_ok_3", "tool_old_ok_4", "graph_1"]),
    );
    expect(decision.projection.omittedCanvasSourceRefs).toEqual(
      expect.arrayContaining(["canvas_1", "tool_old_ok_1", "graph_not_selected"]),
    );
    expect(decision.duplicateSourceRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ sourceRef: "evidence_1" }),
        expect.objectContaining({ sourceRef: "tool_1" }),
      ]),
    );
  });

  test("raises risk from adapter loading signals", () => {
    const frame = buildContextFrame({
      workspaceId: "ws_1",
      sessionId: "sess_1",
      taskId: "task_1",
      adapter: {
        runtime: "opencode",
        canModifyMessages: true,
        canModifySystem: true,
      },
      desiredMode: "replace",
      taskObjective: "Fix failing tests",
      evidenceRefs: [],
      toolResultRefs: [],
      graphSummaries: [],
      runtimeMessages: [{ id: "msg_1", role: "user", content: "Fix failing tests" }],
      strategySignals: {
        unsafeDropCount: 2,
        coverageGateBlockedCount: 1,
        plannedNetSavings: -128,
        replaceBehavior: "adaptive",
        adapterHookConfidence: 0.5,
      },
      tokenEstimates: {
        native: 1000,
        selectedNative: 700,
        injected: 428,
      },
    });

    const decision = decideContextOperation(frame);

    expect(decision.risk).toBeGreaterThan(0.5);
    expect(decision.expectedValue).toBeLessThan(0);
    expect(decision.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "unsafe-drop" }),
        expect.objectContaining({ kind: "coverage-gate-blocked" }),
        expect.objectContaining({ kind: "negative-net-savings" }),
        expect.objectContaining({ kind: "adapter-hook-low-confidence" }),
      ]),
    );
  });
});
