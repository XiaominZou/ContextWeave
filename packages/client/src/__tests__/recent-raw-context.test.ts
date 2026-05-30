import { describe, expect, test } from "vitest";

import { buildRecentRawSpans } from "../internal/recent-raw-context";
import type { TurnContextV1, WorkingStateV1 } from "../internal/system-context-types";

describe("recent raw context", () => {
  test("prefers recent execution messages that match the working set", async () => {
    const turn: TurnContextV1 = {
      version: "1",
      turnId: "turn_1",
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      anchorUserMessageId: "msg_user_2",
      status: "active",
      refreshCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const workingState: WorkingStateV1 = {
      version: "1",
      id: "wstate_1",
      generatedAt: new Date().toISOString(),
      workspaceId: "ws_demo",
      sessionId: "sess_demo",
      taskId: "task_demo",
      turnId: "turn_1",
      currentIntent: {
        userGoal: "Fix refresh token issue",
        confidence: 0.9,
        derivedFrom: ["msg_user_2"],
      },
      activeConstraints: [
        {
          id: "constraint_1",
          text: "do not break mobile login",
          source: "user",
          confidence: 0.8,
          updatedAt: new Date().toISOString(),
        },
      ],
      activeTodos: [],
      suppressedTopics: [],
      openQuestions: [],
      workingSet: {
        filePaths: [{ path: "src/auth/refresh.ts", source: "explicit", confidence: 0.9 }],
        artifactIds: [],
        moduleHints: [{ name: "authService", source: "inferred", confidence: 0.7 }],
      },
      activeEvidenceRefs: [],
      activeTaskIds: ["task_demo"],
      dependencyTaskIds: [],
      recentFailureHints: [],
    };

    const spans = await buildRecentRawSpans({
      turn,
      workingState,
      recentMessages: [
        { id: "msg_user_1", role: "user", content: "Can you inspect deployment formatting too?" },
        { id: "msg_assistant_1", role: "assistant", content: "I will look at release scripts first." },
        { id: "msg_user_2", role: "user", content: "Focus on src/auth/refresh.ts and do not break mobile login." },
        { id: "msg_assistant_2", role: "assistant", content: "I will inspect authService and refresh ordering next." },
      ],
    });

    const execution = spans.find((span) => span.kind === "execution");
    expect(execution?.summaryText).toContain("src/auth/refresh.ts");
    expect(execution?.summaryText).toContain("authService");
    expect(execution?.summaryText).not.toContain("release scripts");
  });
});
