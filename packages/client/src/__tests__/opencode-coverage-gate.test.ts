import { describe, expect, test } from "vitest";

import {
  applyOpenCodeCoverageGate,
  buildOpenCodePromptCoverage,
  estimateSelectedMessageTokens,
} from "../internal/opencode-coverage-gate";

describe("OpenCode coverage gate", () => {
  test("marks dropped native tool output as covered by a matching ToolResultRef", () => {
    const coverage = buildOpenCodePromptCoverage({
      messages: [
        {
          index: 0,
          id: "tool_big_1",
          role: "tool",
          content: "FAILED tests/test_store.py::test_delete AssertionError in app/store.py traceback",
          tokenEstimate: 1200,
        },
        { index: 1, id: "latest", role: "user", content: "Fix app/store.py", tokenEstimate: 20 },
      ],
      keepIndexes: [1],
      droppedIndexes: [0],
      toolResultRefs: [
        {
          id: "toolref_1",
          callId: "tool_big_1",
          toolName: "bash",
          command: "pytest tests/test_store.py",
          status: "error",
          outputSummary: "FAILED test_delete AssertionError app/store.py",
          filePaths: ["app/store.py"],
        },
      ],
    });

    expect(coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeMessageIndex: 0,
          coverageStatus: "covered",
          canDrop: true,
          coveredBy: expect.arrayContaining([
            expect.objectContaining({ kind: "tool-result-ref", id: "toolref_1" }),
          ]),
        }),
      ]),
    );
  });

  test("restores uncovered critical tool output even when over budget", () => {
    const result = applyOpenCodeCoverageGate({
      messages: [
        {
          index: 0,
          id: "uncovered_tool",
          role: "tool",
          content: "FAILED tests/test_store.py::test_delete AssertionError in app/store.py traceback",
          tokenEstimate: 1200,
        },
        { index: 1, id: "latest", role: "user", content: "Fix app/store.py", tokenEstimate: 20 },
      ],
      candidateKeepIndexes: [1],
      tokenBudget: 30,
    });

    expect(result.keepIndexes).toContain(0);
    expect(result.gate.restored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          index: 0,
          reason: "uncovered tool output must be preserved",
        }),
      ]),
    );
    expect(result.gate.blockedCount).toBe(0);
  });

  test("blocks long non-critical native messages when restoring would exceed budget", () => {
    const result = applyOpenCodeCoverageGate({
      messages: [
        {
          index: 0,
          id: "long_assistant",
          role: "assistant",
          content: "Detailed repository analysis without direct evidence. ".repeat(60),
          tokenEstimate: 900,
        },
        { index: 1, id: "latest", role: "user", content: "Continue the task", tokenEstimate: 20 },
      ],
      candidateKeepIndexes: [1],
      tokenBudget: 100,
    });

    expect(result.keepIndexes).not.toContain(0);
    expect(result.gate.blocked).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          index: 0,
          reason: expect.stringContaining("would exceed runtime token budget"),
        }),
      ]),
    );
  });

  test("preserves dropped user constraints", () => {
    const result = applyOpenCodeCoverageGate({
      messages: [
        { index: 0, id: "constraint", role: "user", content: "Do not change public API names.", tokenEstimate: 30 },
        { index: 1, id: "latest", role: "user", content: "Fix the bug.", tokenEstimate: 10 },
      ],
      candidateKeepIndexes: [1],
      tokenBudget: 100,
    });

    expect(result.keepIndexes).toContain(0);
    expect(result.gate.restored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          index: 0,
          reason: "uncovered user constraint must be preserved",
        }),
      ]),
    );
  });

  test("allows low-risk assistant history to fold without explicit coverage", () => {
    const coverage = buildOpenCodePromptCoverage({
      messages: [
        { index: 0, id: "assistant_small", role: "assistant", content: "I inspected the file and will make a focused edit.", tokenEstimate: 40 },
        { index: 1, id: "latest", role: "user", content: "Continue fixing src/app.py.", tokenEstimate: 20 },
      ],
      keepIndexes: [1],
      droppedIndexes: [0],
    });

    expect(coverage[0]).toEqual(
      expect.objectContaining({
        coverageStatus: "covered",
        canDrop: true,
        reason: "low-risk native history can be folded without explicit coverage proof",
      }),
    );
  });

  test("estimates selected native message tokens", () => {
    expect(estimateSelectedMessageTokens([
      { index: 0, tokenEstimate: 10 },
      { index: 1, rawTokenEstimate: 25 },
      { index: 2, tokenEstimate: 100 },
    ], [0, 1])).toBe(35);
  });
});
