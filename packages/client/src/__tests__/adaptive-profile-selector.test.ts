import { describe, expect, test } from "vitest";
import { selectAdaptiveEarlyProfile } from "../internal/adaptive-profile-selector";

describe("adaptive early profile selector", () => {
  test("preserves native for low-pressure low-yield prompts", () => {
    const decision = selectAdaptiveEarlyProfile({
      replaceBehavior: "adaptive",
      messageTokenEstimate: 2_500,
      tokenBudget: 12_000,
      priorCallCount: 1,
      plannedNativeSavings: 100,
      plannedNetSavings: -20,
      evidenceDensity: 0,
      coverageRatio: 0,
    });

    expect(decision.profile).toBe("native-observe");
    expect(decision.shouldAssemblePlatformContext).toBe(false);
    expect(decision.canDropNativeMessages).toBe(false);
    expect(decision.reason).toContain("low-pressure");
  });

  test("allows evidence-pack only when pressure, coverage, and trajectory-adjusted value are strong", () => {
    const decision = selectAdaptiveEarlyProfile({
      replaceBehavior: "adaptive",
      messageTokenEstimate: 24_000,
      tokenBudget: 12_000,
      priorCallCount: 5,
      recentReadCount: 2,
      recentSearchCount: 2,
      recentWriteCount: 1,
      totalWriteLikeCount: 1,
      plannedNativeSavings: 8_000,
      plannedNetSavings: 5_800,
      coveredDroppedTokens: 6_000,
      coverageRatio: 0.25,
      evidenceDensity: 5,
    });

    expect(decision.profile).toBe("evidence-pack");
    expect(decision.shouldAssemblePlatformContext).toBe(true);
    expect(decision.canDropNativeMessages).toBe(true);
    expect(decision.canInjectPlatformContext).toBe(true);
  });

  test("chooses drop-only when injected context is not token-positive but covered drops are useful", () => {
    const decision = selectAdaptiveEarlyProfile({
      replaceBehavior: "adaptive",
      messageTokenEstimate: 18_000,
      tokenBudget: 12_000,
      priorCallCount: 4,
      plannedNativeSavings: 2_800,
      plannedNetSavings: -100,
      coveredDroppedTokens: 2_400,
      coverageRatio: 0.14,
      evidenceDensity: 2,
    });

    expect(decision.profile).toBe("drop-only");
    expect(decision.shouldAssemblePlatformContext).toBe(false);
    expect(decision.canDropNativeMessages).toBe(true);
    expect(decision.canInjectPlatformContext).toBe(false);
  });

  test("keeps drop-only when injection value is marginal but covered drops are strong", () => {
    const decision = selectAdaptiveEarlyProfile({
      replaceBehavior: "adaptive",
      messageTokenEstimate: 3_200,
      tokenBudget: 12_000,
      plannedNativeSavings: 1_100,
      plannedNetSavings: 12,
      coveredDroppedTokens: 3_200,
      coverageRatio: 1,
      evidenceDensity: 4,
    });

    expect(decision.profile).toBe("drop-only");
    expect(decision.reason).toContain("covered native drops");
  });

  test("runtime-bypasses repeated non-mutating low-yield trajectories", () => {
    const decision = selectAdaptiveEarlyProfile({
      replaceBehavior: "adaptive",
      messageTokenEstimate: 15_000,
      tokenBudget: 12_000,
      priorCallCount: 8,
      recentReadCount: 6,
      recentSearchCount: 5,
      recentWriteCount: 0,
      recentSelectionCount: 4,
      nonMutatingSelectionCount: 4,
      positiveNetSelectionCount: 0,
      plannedNativeSavings: 400,
      plannedNetSavings: 0,
      evidenceDensity: 1,
    });

    expect(decision.profile).toBe("runtime-bypass");
    expect(decision.shouldAssemblePlatformContext).toBe(false);
    expect(decision.reason).toContain("non-mutating");
  });

  test("runtime-bypasses early non-mutating low-yield trajectories with large tool outputs", () => {
    const decision = selectAdaptiveEarlyProfile({
      replaceBehavior: "adaptive",
      messageTokenEstimate: 12_000,
      tokenBudget: 12_000,
      priorCallCount: 5,
      recentReadCount: 2,
      recentSearchCount: 1,
      recentWriteCount: 0,
      recentSelectionCount: 2,
      nonMutatingSelectionCount: 2,
      positiveNetSelectionCount: 0,
      plannedNativeSavings: 0,
      plannedNetSavings: 0,
      evidenceDensity: 2,
      largeToolResultCount: 2,
      largeToolResultTokenEstimate: 18_000,
    });

    expect(decision.profile).toBe("runtime-bypass");
    expect(decision.shouldAssemblePlatformContext).toBe(false);
    expect(decision.reason).toContain("early non-mutating low-yield");
  });

  test("preserves native after writes when platform value is unproven", () => {
    const decision = selectAdaptiveEarlyProfile({
      replaceBehavior: "adaptive",
      messageTokenEstimate: 8_000,
      tokenBudget: 12_000,
      priorCallCount: 7,
      recentReadCount: 1,
      recentSearchCount: 1,
      recentWriteCount: 2,
      totalWriteLikeCount: 2,
      plannedNativeSavings: 400,
      plannedNetSavings: 0,
      evidenceDensity: 2,
    });

    expect(decision.profile).toBe("native-observe");
    expect(decision.canDropNativeMessages).toBe(false);
    expect(decision.reason).toContain("post-write convergence");
  });
});
