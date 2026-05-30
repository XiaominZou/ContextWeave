import { describe, expect, test } from "vitest";

import { extractEvidenceRefsFromMessage, scoreEvidenceForQuery } from "../internal/opencode-observation";

describe("opencode observation helpers", () => {
  test("extracts constraint, failure, and artifact evidence from message text and parts", () => {
    let nextId = 1;
    const evidenceRefs = extractEvidenceRefsFromMessage({
      text: "Tool output included AssertionError: duplicate tags should return 422",
      parts: [
        { text: "FAILED tests/test_tasks.py::test_duplicate_tags_returns_422" },
        { name: "write_file", artifactId: "art_demo" },
      ],
      createId: () => `evid_${nextId++}`,
    });

    expect(evidenceRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "constraint",
          subject: "message",
          claim: "AssertionError: duplicate tags should return 422",
        }),
        expect.objectContaining({
          kind: "failure",
          claim: expect.stringContaining("FAILED tests/test_tasks.py::test_duplicate_tags_returns_422"),
        }),
        expect.objectContaining({
          kind: "artifact",
          subject: "write_file",
          claim: "art_demo",
        }),
      ]),
    );
  });

  test("deduplicates equivalent evidence extracted from repeated message content", () => {
    let nextId = 1;
    const evidenceRefs = extractEvidenceRefsFromMessage({
      text: "AssertionError: duplicate tags should return 422",
      parts: [
        { text: "AssertionError: duplicate tags should return 422" },
        { text: "AssertionError: duplicate tags should return 422" },
      ],
      createId: () => `evid_${nextId++}`,
    });

    const constraints = evidenceRefs.filter((evidence) => evidence.kind === "constraint");
    expect(constraints).toHaveLength(2);
    expect(new Set(constraints.map((evidence) => `${evidence.subject}:${evidence.claim}`)).size).toBe(2);
  });

  test("scores evidence against the current task objective", () => {
    const matching = scoreEvidenceForQuery(
      {
        id: "evid_match",
        kind: "constraint",
        subject: "bash",
        claim: "AssertionError: refresh token should return 422 under multi-tab contention",
        confidence: 0.88,
      },
      "Fix refresh token under multi-tab contention",
    );

    const unrelated = scoreEvidenceForQuery(
      {
        id: "evid_other",
        kind: "artifact",
        subject: "write_file",
        claim: "deployment-notes.md",
        confidence: 0.85,
      },
      "Fix refresh token under multi-tab contention",
    );

    expect(matching).toBeGreaterThan(unrelated);
  });
});
