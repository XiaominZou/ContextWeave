import { describe, expect, test } from "vitest";

import { extractObservations } from "../internal/session-observation";

describe("session observation", () => {
  test("extracts file paths, module hints, constraints, and suppressions from recent text", async () => {
    const observations = await extractObservations({
      userText: "Fix src/auth/refresh.ts but do not break mobile login. Ignore deployment for now.",
      recentMessages: [
        {
          id: "msg_assistant_1",
          role: "assistant",
          content: "I will inspect authService.ts and the middleware auth component first.",
        },
      ],
    });

    expect(observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "working-set",
          text: "src/auth/refresh.ts",
        }),
        expect.objectContaining({
          kind: "constraint",
          text: "do not break mobile login",
        }),
        expect.objectContaining({
          kind: "suppression",
          text: "Ignore deployment for now",
        }),
        expect.objectContaining({
          kind: "module-hint",
          text: "authService",
        }),
      ]),
    );
  });

  test("extracts working-set and module hints from supporting texts", async () => {
    const observations = await extractObservations({
      userText: "Focus on ordering only.",
      supportingTexts: [
        "bash FAILED src/auth/refresh.ts ordering in authService under mobile login flow",
      ],
    });

    expect(observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "working-set",
          text: "src/auth/refresh.ts",
        }),
        expect.objectContaining({
          kind: "module-hint",
          text: "authService",
        }),
      ]),
    );
  });
});
