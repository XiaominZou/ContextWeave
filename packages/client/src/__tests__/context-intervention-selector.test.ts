import { describe, expect, test } from "vitest";
import { selectContextIntervention } from "../internal/context-intervention-selector";

describe("context intervention selector", () => {
  test("prioritizes adaptive progress hints", () => {
    const decision = selectContextIntervention({
      desiredMode: "replace",
      operationPlan: plan("replace-inject"),
      adaptiveDecision: {
        action: "progress-hint",
        reason: "nudge",
        progressHint: { text: "edit now", tokenEstimate: 5 },
      },
      plannedNetSavings: 1000,
    });

    expect(decision.action).toBe("progress-hint");
    expect(decision.reason).toBe("nudge");
  });

  test("bypasses native when coverage risk is high", () => {
    const decision = selectContextIntervention({
      desiredMode: "replace",
      replaceBehavior: "adaptive",
      operationPlan: plan("replace-inject", {
        risk: 0.3,
        scores: {
          unsafeDropCount: 1,
          coverageGateBlockedCount: 1,
          coverageGateRestoredCount: 4,
          evidenceDensity: 4,
        },
      }),
      plannedNetSavings: 3000,
    });

    expect(decision.action).toBe("native-bypass");
    expect(decision.scores.contextLossRisk).toBeGreaterThanOrEqual(0.8);
  });

  test("selects replace-inject for token-positive covered intervention", () => {
    const decision = selectContextIntervention({
      desiredMode: "replace",
      replaceBehavior: "adaptive",
      operationPlan: plan("replace-inject", {
        risk: 0.2,
        expectedValue: 0.7,
        scores: {
          evidenceDensity: 5,
          tokenPressure: 1.2,
        },
      }),
      plannedNetSavings: 2400,
    });

    expect(decision.action).toBe("replace-inject");
    expect(decision.scores.expectedTokenSaving).toBe(2400);
    expect(decision.scores.evidenceCoverage).toBe(1);
  });

  test("lets high-pressure token-positive plans override conservative adaptive native", () => {
    const decision = selectContextIntervention({
      desiredMode: "replace",
      replaceBehavior: "adaptive",
      operationPlan: plan("replace-inject", {
        risk: 0.2,
        expectedValue: 0.7,
        scores: {
          evidenceDensity: 5,
          tokenPressure: 1.3,
        },
      }),
      adaptiveDecision: {
        action: "native",
        reason: "adaptive preserved native prompt conservatively",
        scores: {
          tokenPressure: 1.3,
        },
      },
      plannedNetSavings: 1400,
    });

    expect(decision.action).toBe("replace-inject");
    expect(decision.scores.tokenPressure).toBe(1.3);
  });

  test("keeps conservative adaptive native when high-pressure plan lacks evidence coverage", () => {
    const decision = selectContextIntervention({
      desiredMode: "replace",
      replaceBehavior: "adaptive",
      operationPlan: plan("replace-inject", {
        risk: 0.2,
        expectedValue: 0.7,
        scores: {
          evidenceDensity: 1,
          tokenPressure: 1.3,
        },
      }),
      adaptiveDecision: {
        action: "native",
        reason: "adaptive preserved native prompt conservatively",
        scores: {
          tokenPressure: 1.3,
        },
      },
      plannedNetSavings: 1400,
    });

    expect(decision.action).toBe("native-bypass");
    expect(decision.scores.evidenceCoverage).toBeLessThan(0.75);
  });


  test("keeps rollback native decisions as hard bypasses", () => {
    const decision = selectContextIntervention({
      desiredMode: "replace",
      replaceBehavior: "adaptive",
      operationPlan: plan("replace-inject", {
        risk: 0.2,
        expectedValue: 0.7,
        scores: {
          evidenceDensity: 5,
          tokenPressure: 1.4,
        },
      }),
      adaptiveDecision: {
        action: "native",
        reason: "adaptive rollback active",
        scores: {
          rollbackActive: true,
          tokenPressure: 1.4,
        },
      },
      plannedNetSavings: 2000,
    });

    expect(decision.action).toBe("native-bypass");
  });

  test("does not let conservative adaptive native degrade into drop-only pruning", () => {
    const decision = selectContextIntervention({
      desiredMode: "replace",
      replaceBehavior: "adaptive",
      operationPlan: plan("drop-only", {
        risk: 0.1,
        expectedValue: 0.4,
        scores: {
          evidenceDensity: 4,
          tokenPressure: 1.4,
        },
      }),
      adaptiveDecision: {
        action: "native",
        reason: "adaptive preserved native prompt conservatively",
        scores: {
          tokenPressure: 1.4,
        },
      },
      plannedNetSavings: 900,
    });

    expect(decision.action).toBe("native-bypass");
  });

  test("removes injected context when replace injection is not token-positive", () => {
    const decision = selectContextIntervention({
      desiredMode: "replace",
      replaceBehavior: "adaptive",
      operationPlan: plan("replace-inject", {
        risk: 0.1,
        expectedValue: 0.2,
        scores: {
          evidenceDensity: 5,
        },
      }),
      plannedNetSavings: -20,
    });

    expect(decision.action).toBe("drop-only");
    expect(decision.reason).toContain("non-positive");
  });
});

function plan(
  action: "native" | "drop-only" | "canvas-only" | "inject" | "replace-inject" | "rollback-native",
  overrides: Partial<Omit<Parameters<typeof selectContextIntervention>[0]["operationPlan"], "scores">> & {
    scores?: Partial<Parameters<typeof selectContextIntervention>[0]["operationPlan"]["scores"]>;
  } = {},
): Parameters<typeof selectContextIntervention>[0]["operationPlan"] {
  const baseScores: Parameters<typeof selectContextIntervention>[0]["operationPlan"]["scores"] = {
    tokenPressure: 1,
    evidenceDensity: 3,
    plannedNativeSavings: 1000,
    plannedNetSavings: 800,
    unsafeDropCount: 0,
    coverageGateRestoredCount: 0,
    coverageGateBlockedCount: 0,
    noveltyPressure: 1,
    noveltyCount: 1,
    duplicateCount: 0,
    estimatedSourceCost: 100,
    highValueSourceCount: 1,
    valueCostRatio: 0.02,
  };
  return {
    action,
    reason: `${action} reason`,
    risk: 0.1,
    expectedValue: 0.5,
    ...overrides,
    scores: {
      ...baseScores,
      ...overrides.scores,
    },
  };
}
