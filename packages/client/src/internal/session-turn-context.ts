import { nextId } from "./ids";
import type { BuildSystemContextRequestV1, ResolveTurnResultV1, TurnContextV1 } from "./system-context-types";

interface ResolveTurnContextInput {
  request: BuildSystemContextRequestV1;
  existingTurn?: TurnContextV1;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  now?: string;
  reasonHint?: ResolveTurnResultV1["reason"];
}

export async function resolveTurnContext(input: ResolveTurnContextInput): Promise<ResolveTurnResultV1> {
  const now = input.now ?? new Date().toISOString();
  const anchorUserMessageId = input.request.messageId ?? nextId("msg");
  const decision = decideTurnReuse(input, anchorUserMessageId);

  if (decision === "reuse" && input.existingTurn) {
    return {
      turn: {
        ...input.existingTurn,
        updatedAt: now,
      },
      decision,
      reason: "same-turn-call",
    };
  }

  if (decision === "refresh" && input.existingTurn) {
    return {
      turn: {
        ...input.existingTurn,
        anchorUserMessageId,
        updatedAt: now,
        refreshCount: input.existingTurn.refreshCount + 1,
      },
      decision,
      reason: input.reasonHint ?? "major-drift",
    };
  }

  const turn: TurnContextV1 = {
    version: "1",
    turnId: nextId("turn"),
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    taskId: input.taskId,
    anchorUserMessageId,
    status: "active",
    refreshCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  return {
    turn,
    decision: "create",
    reason: input.reasonHint ?? "new-user-input",
  };
}

function decideTurnReuse(input: ResolveTurnContextInput, anchorUserMessageId: string): ResolveTurnResultV1["decision"] {
  if (!input.existingTurn) {
    return "create";
  }
  if (input.reasonHint === "task-shift" || input.reasonHint === "major-drift") {
    return "refresh";
  }
  if (input.existingTurn.anchorUserMessageId === anchorUserMessageId) {
    return "reuse";
  }
  if (input.request.taskId && input.request.taskId !== input.existingTurn.taskId) {
    return "refresh";
  }
  return "create";
}
