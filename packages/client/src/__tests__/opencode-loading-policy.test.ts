import { describe, expect, test } from "vitest";

import {
  chooseOpenCodeLoadingPolicy,
  chooseOpenCodeReplaceStrategy,
  type OpenCodeReplaceStrategy,
} from "../internal/opencode-loading-policy";

describe("OpenCode loading policy", () => {
  test("uses minimal context for short early history without failure signals", () => {
    const strategy = chooseOpenCodeReplaceStrategy({
      messages: [{ index: 0, content: "Inspect the issue", tokenEstimate: 300 }],
      messageTokenEstimate: 500,
      priorCallCount: 1,
      toolEvents: [],
    });

    expect(strategy.mode).toBe("minimal");
    expect(strategy.policyMode).toBe("minimal");
    expect(strategy.contextTokenBudget).toBe(800);
    expect(strategy.runtimeTokenBudget).toBe(12000);
  });

  test("shrinks platform context for tool-heavy exploration without write progress", () => {
    const toolEvents = Array.from({ length: 12 }, (_, index) => ({
      phase: "after",
      callId: `tool-${index}`,
      toolName: index % 2 === 0 ? "Read" : "grep",
      input: { filePath: `src/file-${index}.ts` },
    }));

    const strategy = chooseOpenCodeReplaceStrategy({
      messages: [{ index: 0, content: "long enough history", tokenEstimate: 8000 }],
      messageTokenEstimate: 8000,
      priorCallCount: 4,
      toolEvents,
    });

    expect(strategy.mode).toBe("shrink");
    expect(strategy.contextTokenBudget).toBe(2500);
    expect(strategy.uniqueToolCalls).toBe(12);
  });

  test("keeps focused finishing context after writes and failure signals", () => {
    const strategy = chooseOpenCodeReplaceStrategy({
      messages: [{ index: 0, content: "pytest failed with AssertionError", tokenEstimate: 8000 }],
      messageTokenEstimate: 8000,
      priorCallCount: 3,
      toolEvents: [{ phase: "after", callId: "edit-1", toolName: "edit", input: { filePath: "src/app.ts" } }],
    });

    expect(strategy.mode).toBe("finish");
    expect(strategy.contextTokenBudget).toBe(3000);
    expect(strategy.hasFailureSignal).toBe(true);
  });

  test("chooses evidence-pack when adaptive replacement has covered savings", () => {
    const base = replaceBase({ mode: "replace", policyMode: "replace-covered", contextTokenBudget: 4000 });
    const policy = chooseOpenCodeLoadingPolicy({
      baseStrategy: base,
      replaceBehavior: "adaptive",
      messages: [
        { index: 0, tokenEstimate: 2000 },
        { index: 1, tokenEstimate: 8000 },
      ],
      messageTokenEstimate: 10000,
      selectedTokenEstimate: 3500,
      coverage: [
        {
          nativeMessageIndex: 1,
          coverageStatus: "covered",
          canDrop: true,
          coveredBy: [{ kind: "tool-result-ref" }],
        },
      ],
      toolResultRefs: [{ id: "tool-ref-1" }],
      activeCanvas: { tokenEstimate: 600 },
    });

    expect(policy.mode).toBe("evidence-pack");
    expect(policy.policyMode).toBe("replace-evidence");
    expect(policy.contextTokenBudget).toBe(1200);
    expect(policy.coverageRatio).toBe(0.8);
  });

  test("uses emergency compression when coverage gate blocks unsafe restore under pressure", () => {
    const base = replaceBase({ totalTokenBudget: 16000, contextTokenBudget: 4000 });
    const policy = chooseOpenCodeLoadingPolicy({
      baseStrategy: base,
      replaceBehavior: "adaptive",
      messages: [{ index: 0, tokenEstimate: 18000 }],
      messageTokenEstimate: 18000,
      selectedTokenEstimate: 12000,
      coverageGate: { blockedCount: 1 },
      config: { shrinkContextTokenBudget: 2500 },
    });

    expect(policy.policyMode).toBe("emergency-compress");
    expect(policy.contextTokenBudget).toBe(2500);
    expect(policy.coverageGateBlockedCount).toBe(1);
  });

  test("falls back to guarded replacement when coverage gate restores critical messages", () => {
    const base = replaceBase({ contextTokenBudget: 4000 });
    const policy = chooseOpenCodeLoadingPolicy({
      baseStrategy: base,
      replaceBehavior: "adaptive",
      messages: [{ index: 0, tokenEstimate: 4000 }],
      messageTokenEstimate: 4000,
      selectedTokenEstimate: 1500,
      coverageGate: { restoredCount: 2 },
      toolResultRefs: [{ id: "tool-ref-1" }],
    });

    expect(policy.mode).toBe("replace");
    expect(policy.policyMode).toBe("guarded-replace");
    expect(policy.coverageGateRestoredCount).toBe(2);
  });
});

function replaceBase(patch: Partial<OpenCodeReplaceStrategy> = {}): OpenCodeReplaceStrategy {
  return {
    mode: "replace",
    policyMode: "replace-covered",
    totalTokenBudget: 16000,
    runtimeTokenBudget: 12000,
    contextTokenBudget: 4000,
    messageTokenEstimate: 12000,
    priorCallCount: 4,
    uniqueToolCalls: 8,
    toolResultRefCount: 1,
    recentWriteEvents: 0,
    hasFailureSignal: false,
    reason: "replace mode uses balanced runtime history and platform-loaded context",
    ...patch,
  };
}
