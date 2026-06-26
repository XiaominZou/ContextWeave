import { describe, expect, test } from "vitest";
import { buildContextOperationPlan } from "../internal/context-policy";

describe("context operation policy", () => {
  test("chooses drop-only when injected context is not token-positive", () => {
    const plan = buildContextOperationPlan({
      desiredMode: "replace",
      decision: {
        version: "1",
        id: "cdec_1",
        frameId: "cframe_1",
        sessionId: "sess_1",
        taskId: "task_1",
        action: "replace",
        confidence: 0.8,
        expectedValue: 0.2,
        risk: 0.2,
        tokenDeltaEstimate: -50,
        selectedSources: [{ sourceRef: "ev_1", kind: "evidence-ref", confidence: 0.9, reason: "failure" }],
        droppedSourceRefs: [],
        duplicateSourceRefs: [],
        conflicts: [],
        projection: {
          canvasMode: "selected-refs",
          selectedCanvasSourceRefs: ["ev_1"],
          omittedCanvasSourceRefs: [],
          reason: "test",
        },
        reason: "replace",
        createdAt: "2026-06-08T00:00:00.000Z",
      },
      messageTokenEstimate: 2000,
      selectedTokenEstimate: 1500,
      injectedTokenEstimate: 700,
      plannedNativeSavings: 500,
      plannedNetSavings: -200,
      unsafeDropCount: 0,
      evidenceDensity: 4,
      tokenBudget: 12000,
    });

    expect(plan.action).toBe("drop-only");
    expect(plan.canvasMode).toBe("compact");
    expect(plan.selectedSourceRefs).toEqual(["ev_1"]);
  });
});
