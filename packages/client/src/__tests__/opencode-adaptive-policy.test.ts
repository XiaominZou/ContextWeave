import { describe, expect, test } from "vitest";

import {
  buildOpenCodeAdaptiveTrajectoryStats,
  chooseOpenCodeAdaptivePolicy,
  evaluateOpenCodeAdaptiveRollback,
} from "../internal/opencode-adaptive-policy";

describe("OpenCode adaptive policy", () => {
  test("builds trajectory stats from adaptive selections and tool events", () => {
    const trajectory = buildOpenCodeAdaptiveTrajectoryStats({
      selections: [
        adaptiveSelection("drop-only", { plannedNativeSavings: 900, plannedNetSavings: 0 }),
        adaptiveSelection("adaptive-native", { plannedNativeSavings: 0, plannedNetSavings: 0 }),
      ],
      toolEvents: Array.from({ length: 8 }, (_, index) => ({
        phase: "after",
        toolName: index % 2 === 0 ? "Read" : "grep",
        input: { filePath: `src/file-${index}.ts` },
      })),
    });

    expect(trajectory.recentSelectionCount).toBe(2);
    expect(trajectory.dropOnlyCount).toBe(1);
    expect(trajectory.nonMutatingSelectionCount).toBe(2);
    expect(trajectory.health.explorationStallRisk).toBe(true);
  });

  test("soft-rolls back repeated drop-only pruning without write progress", () => {
    const trajectory = buildOpenCodeAdaptiveTrajectoryStats({
      selections: [
        adaptiveSelection("drop-only"),
        adaptiveSelection("drop-only"),
        adaptiveSelection("drop-only"),
      ],
      toolEvents: readEvents(8),
    });

    const rollback = evaluateOpenCodeAdaptiveRollback(trajectory);

    expect(rollback.rollback).toBe(true);
    expect(rollback.hard).toBe(false);
    expect(rollback.reason).toContain("repeated drop-only");
  });

  test("hard-rolls back stalled native todos without write progress", () => {
    const trajectory = buildOpenCodeAdaptiveTrajectoryStats({
      selections: [adaptiveSelection("adaptive-native"), adaptiveSelection("adaptive-native"), adaptiveSelection("adaptive-native")],
      toolEvents: [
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
        ...readEvents(8),
      ],
    });

    const rollback = evaluateOpenCodeAdaptiveRollback(trajectory);

    expect(rollback.rollback).toBe(true);
    expect(rollback.hard).toBe(true);
    expect(rollback.reason).toContain("pending native tasks");
  });

  test("injects a progress hint for stalled exploration", () => {
    const trajectory = buildOpenCodeAdaptiveTrajectoryStats({
      selections: [adaptiveSelection("adaptive-native")],
      toolEvents: readEvents(8),
    });

    const decision = chooseOpenCodeAdaptivePolicy({
      trajectory,
      priorCallCount: 6,
      messageTokenEstimate: 12_000,
      plannedNativeSavings: 2_000,
      plannedNetSavings: 1_000,
      coverage: [{ coveredBy: [{ kind: "tool-result-ref" }, { kind: "canvas-node" }] }],
      toolResultRefs: [{ id: "toolref-1" }, { id: "toolref-2" }],
      toolEvents: readEvents(8),
    });

    expect(decision.action).toBe("progress-hint");
    expect(decision.progressHint?.text).toContain("[CTX_PROGRESS_HINT]");
  });

  test("chooses drop-only when injected context is not token-positive", () => {
    const trajectory = buildOpenCodeAdaptiveTrajectoryStats({
      selections: [],
      toolEvents: [{ phase: "after", toolName: "edit", input: { filePath: "src/app.ts" } }],
    });

    const decision = chooseOpenCodeAdaptivePolicy({
      trajectory,
      priorCallCount: 4,
      messageTokenEstimate: 10_000,
      plannedNativeSavings: 1_200,
      plannedNetSavings: -100,
      coverage: [{ coveredBy: [{ kind: "tool-result-ref" }] }],
      toolResultRefs: [{ id: "toolref-1" }, { id: "toolref-2" }, { id: "toolref-3" }],
      toolEvents: [],
    });

    expect(decision.action).toBe("drop-only");
    expect(decision.reason).toContain("not token-positive");
  });

  test("allows inject when net savings and evidence density are strong", () => {
    const trajectory = buildOpenCodeAdaptiveTrajectoryStats({
      selections: [],
      toolEvents: [{ phase: "after", toolName: "edit", input: { filePath: "src/app.ts" } }],
    });

    const decision = chooseOpenCodeAdaptivePolicy({
      trajectory,
      priorCallCount: 5,
      messageTokenEstimate: 20_000,
      plannedNativeSavings: 8_000,
      plannedNetSavings: 5_000,
      coverage: [
        { coveredBy: [{ kind: "tool-result-ref" }] },
        { coveredBy: [{ kind: "canvas-node" }] },
      ],
      toolResultRefs: [{ id: "toolref-1" }],
      toolEvents: [{ phase: "after", toolName: "edit", input: { filePath: "src/app.ts" } }],
    });

    expect(decision.action).toBe("inject");
  });

  test("transparent-first preserves native until value is proven", () => {
    const trajectory = buildOpenCodeAdaptiveTrajectoryStats({
      selections: [],
      toolEvents: [],
    });

    const decision = chooseOpenCodeAdaptivePolicy({
      trajectory,
      priorCallCount: 3,
      messageTokenEstimate: 8_000,
      plannedNativeSavings: 1_000,
      plannedNetSavings: 500,
      coverage: [],
      toolResultRefs: [],
      toolEvents: [],
      config: { adaptiveTransparentFirst: true },
    });

    expect(decision.action).toBe("native");
    expect(decision.reason).toContain("transparent-first");
  });
});

function adaptiveSelection(policyMode: string, patch: Record<string, unknown> = {}) {
  return {
    replaceBehavior: "adaptive",
    droppedIndexes: [],
    injectedTokenEstimate: 0,
    messageTokenEstimate: 4_000,
    replaceStrategy: {
      policyMode,
      plannedNativeSavings: 1_000,
      plannedNetSavings: 0,
      ...patch,
    },
  };
}

function readEvents(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    phase: "after",
    toolName: index % 2 === 0 ? "Read" : "grep",
    input: { filePath: `src/file-${index}.ts` },
  }));
}
