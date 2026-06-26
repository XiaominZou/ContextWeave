import { describe, expect, test } from "vitest";
import { buildTaskCanvasProjection } from "../internal/task-canvas";

describe("task canvas projection", () => {
  test("projects only selected source refs and records omitted refs", () => {
    const result = buildTaskCanvasProjection({
      binding: {
        workspaceId: "ws_1",
        sessionId: "sess_1",
        taskId: "task_1",
      },
      task: {
        title: "Fix delete behavior",
        objective: "Fix app/store.py delete behavior",
      },
      workingState: {
        currentIntent: { userGoal: "Inspect failing delete assertion" },
        goalModel: {
          rootGoal: "Fix app/store.py delete behavior",
          currentSubgoal: "Inspect failing delete assertion",
          doneCriteria: ["tests/test_store.py passes"],
          driftSignals: [],
        },
        activeConstraints: [{ text: "Do not change unrelated store APIs" }],
        openQuestions: [{ text: "Why does delete return stale state?" }],
        workingSet: {
          filePaths: [
            { path: "app/store.py" },
            { path: "docs/old.md" },
          ],
        },
      },
      evidence: [
        { id: "ev_keep", kind: "failure", subject: "pytest", claim: "delete test failed" },
        { id: "ev_drop", kind: "failure", subject: "pytest", claim: "old unrelated failure" },
      ],
      toolRefs: [
        { id: "tool_keep", resultRef: "tool-result://keep", status: "error", toolName: "bash", outputSummary: "failed app/store.py", filePaths: ["app/store.py"] },
        { id: "tool_drop", resultRef: "tool-result://drop", status: "ok", toolName: "bash", outputSummary: "docs output", filePaths: ["docs/old.md"] },
      ],
      graphSummaries: [
        { id: "graph_keep", summaryText: "store graph" },
        { id: "graph_drop", summaryText: "docs graph" },
      ],
      selectedSourceRefs: new Set(["app/store.py", "ev_keep", "tool_keep", "graph_keep"]),
      now: "2026-06-08T00:00:00.000Z",
    });

    expect(result.canvas.projectionMode).toBe("selected-refs");
    expect(result.canvas.sourceEvidenceRefs).toEqual(["ev_keep"]);
    expect(result.canvas.sourceToolResultRefs).toEqual(["tool_keep"]);
    expect(result.canvas.sourceGraphNodeIds).toEqual(["graph_keep"]);
    expect(result.canvas.compactSummary).toContain("app/store.py");
    expect(result.canvas.compactSummary).toContain("Subgoal: Inspect failing delete assertion");
    expect(result.canvas.summary).toContain("Do not change unrelated store APIs");
    expect(result.canvas.compactSummary).not.toContain("docs/old.md");
    expect(result.canvas.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "current-subgoal" }),
        expect.objectContaining({ kind: "done-criterion" }),
        expect.objectContaining({ kind: "constraint" }),
        expect.objectContaining({ kind: "next-action" }),
        expect.objectContaining({ kind: "failed-attempt", state: "failed" }),
        expect.objectContaining({ kind: "tool-result", state: "failed" }),
      ]),
    );
    expect(result.canvas.stateSummary.failed).toBeGreaterThanOrEqual(2);
    expect(result.canvas.stateSummary.open).toBeGreaterThanOrEqual(2);
    expect(result.canvas.omittedSourceRefs).toEqual(
      expect.arrayContaining(["ev_drop", "tool_drop", "graph_drop"]),
    );
    expect(result.coveredToolResultRefs).toEqual([
      expect.objectContaining({
        id: "tool_keep",
        coveredByCanvasNodeIds: ["tool_0"],
      }),
    ]);
  });
});
