import { nextId } from "./ids";
import type { RecentRawSpanV1, TurnContextV1, WorkingStateV1 } from "./system-context-types";

interface BuildRecentRawSpansInput {
  turn: TurnContextV1;
  workingState: WorkingStateV1;
  recentMessages?: Array<{ id: string; role: string; content: string }>;
}

export async function buildRecentRawSpans(input: BuildRecentRawSpansInput): Promise<RecentRawSpanV1[]> {
  const messages = input.recentMessages ?? [];
  if (!messages.length) {
    return [];
  }

  const spans: RecentRawSpanV1[] = [];
  const latestUser = [...messages].reverse().find((message) => message.role === "user");
  if (latestUser) {
    spans.push({
      id: nextId("rawspan"),
      kind: "user-pivot",
      eventIds: [latestUser.id],
      tokenEstimate: estimateTokens(latestUser.content),
      summaryText: latestUser.content,
    });
  }

  const latestAssistant = [...messages].reverse().find((message) => message.role === "assistant");
  if (latestAssistant) {
    spans.push({
      id: nextId("rawspan"),
      kind: "handoff",
      eventIds: [latestAssistant.id],
      tokenEstimate: estimateTokens(latestAssistant.content),
      summaryText: latestAssistant.content,
    });
  }

  const executionThread = selectExecutionThread(messages, input.workingState);
  if (executionThread.length > 1) {
    spans.push({
      id: nextId("rawspan"),
      kind: "execution",
      eventIds: executionThread.map((message) => message.id),
      tokenEstimate: executionThread.reduce((sum, message) => sum + estimateTokens(message.content), 0),
      summaryText: executionThread.map((message) => `${message.role}: ${message.content}`).join("\n"),
    });
  }

  return spans;
}

function selectExecutionThread(
  messages: Array<{ id: string; role: string; content: string }>,
  workingState: WorkingStateV1,
): Array<{ id: string; role: string; content: string }> {
  const fallback = messages.slice(-4);
  const relevanceTokens = [
    ...workingState.workingSet.filePaths.map((entry) => entry.path.toLowerCase()),
    ...workingState.workingSet.moduleHints.map((entry) => entry.name.toLowerCase()),
    ...workingState.activeConstraints.map((entry) => entry.text.toLowerCase()),
  ].filter(Boolean);
  if (!relevanceTokens.length) {
    return fallback;
  }

  const relevant = messages.filter((message) => {
    const haystack = message.content.toLowerCase();
    return relevanceTokens.some((token) => haystack.includes(token));
  });

  if (relevant.length >= 2) {
    return relevant.slice(-6);
  }
  return fallback;
}

function estimateTokens(value: string): number {
  return Math.max(1, Math.ceil(value.trim().length / 4));
}
