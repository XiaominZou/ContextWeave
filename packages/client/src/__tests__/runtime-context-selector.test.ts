import { describe, expect, test } from "vitest";
import { selectRuntimeContextForCall } from "../internal/runtime-context-selector";

describe("runtime context selector", () => {
  test("prioritizes runtime messages selected by context decision refs", () => {
    const messages = [
      { id: "old", index: 0, role: "assistant", content: "old unrelated deployment text ".repeat(80), tokenEstimate: 560, createdAt: "2026-06-08T00:00:00.000Z" },
      { id: "selected", index: 1, role: "tool", content: "FAILED tests/test_store.py::test_delete app/store.py", tokenEstimate: 40, createdAt: "2026-06-08T00:01:00.000Z" },
      { id: "latest", index: 2, role: "user", content: "Fix app/store.py", tokenEstimate: 20, createdAt: "2026-06-08T00:02:00.000Z" },
    ];

    const result = selectRuntimeContextForCall({
      workspaceId: "ws_1",
      sessionId: "sess_1",
      taskId: "task_1",
      task: {
        id: "task_1",
        workspaceId: "ws_1",
        sessionId: "sess_1",
        title: "Fix store",
        objective: "Fix app/store.py delete behavior",
      },
      messages,
      tokenBudget: 80,
      selectedSourceRefs: ["runtime-message:1"],
      now: "2026-06-08T00:03:00.000Z",
    });

    expect(result.keepIndexes).toEqual(expect.arrayContaining([1, 2]));
    expect(result.droppedIndexes).toContain(0);
  });
});
