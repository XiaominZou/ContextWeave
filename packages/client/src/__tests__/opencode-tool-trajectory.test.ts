import { describe, expect, test } from "vitest";

import {
  buildToolTrajectoryHealth,
  compactPathForHint,
  isCommandLikeToolEvent,
  isReadLikeToolEvent,
  isSearchLikeToolEvent,
  isWriteLikeToolEvent,
} from "../internal/opencode-tool-trajectory";

describe("OpenCode tool trajectory helpers", () => {
  test("classifies read, search, command, and write-like tool events", () => {
    expect(isReadLikeToolEvent({ toolName: "Read", input: { filePath: "src/app.ts" } })).toBe(true);
    expect(isSearchLikeToolEvent({ toolName: "grep", input: { pattern: "needle" } })).toBe(true);
    expect(isCommandLikeToolEvent({ toolName: "bash", input: { command: "pytest tests/test_app.py" } })).toBe(true);
    expect(isWriteLikeToolEvent({ toolName: "edit", input: { filePath: "src/app.ts" } })).toBe(true);
    expect(isWriteLikeToolEvent({ toolName: "bash", input: { command: "python -c \"from pathlib import Path; Path('x').write_text('y')\"" } })).toBe(true);
  });

  test("summarizes exploration-heavy trajectories without write progress", () => {
    const events = Array.from({ length: 8 }, (_, index) => ({
      phase: "after",
      toolName: index % 2 === 0 ? "Read" : "grep",
      input: index % 2 === 0 ? { filePath: `src/module${index}.py` } : { pattern: "target", path: "src" },
      output: "inspection result",
    }));

    const health = buildToolTrajectoryHealth(events);

    expect(health.readLikeCount + health.searchLikeCount).toBe(8);
    expect(health.writeLikeCount).toBe(0);
    expect(health.explorationStallRisk).toBe(true);
    expect(health.inspectedFiles).toContain("src/module0.py");
  });

  test("extracts todo status and compact paths for progress hints", () => {
    const health = buildToolTrajectoryHealth([
      {
        phase: "after",
        toolName: "TodoWrite",
        output: {
          todos: [
            { content: "Inspect files", status: "completed" },
            { content: "Patch implementation", status: "in_progress" },
            { content: "Run tests", status: "pending" },
          ],
        },
      },
    ]);

    expect(health.completedTodoCount).toBe(1);
    expect(health.inProgressTodoCount).toBe(1);
    expect(health.pendingTodoCount).toBe(1);
    expect(compactPathForHint("D:/sw/wr/run/platform/case/repo/pkg/module.py")).toBe("pkg/module.py");
  });
});
