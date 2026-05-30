import type { TurnContextV1, WorkingStateV1 } from "./system-context-types";

export interface SessionRunSummaryV1 {
  id: string;
  runId: string;
  taskId: string;
  turnId: string;
  createdAt: string;
  summary: string;
}

interface SelectRelevantRunSummariesOptions {
  signals?: string[];
}

export function createPriorTurnSummary(input: {
  previousTurn?: TurnContextV1;
  nextTurn: TurnContextV1;
  previousWorkingState?: WorkingStateV1;
  taskId?: string;
  createId?: (summary: string) => string;
  now?: string;
}): SessionRunSummaryV1 | null {
  if (!input.previousTurn || input.previousTurn.turnId === input.nextTurn.turnId || !input.previousWorkingState) {
    return null;
  }

  const summary = buildRunSummaryText(input.previousWorkingState);
  if (!summary) {
    return null;
  }

  return {
    id: input.createId?.(summary) ?? `run_summary_${input.previousTurn.turnId}`,
    runId: input.previousTurn.anchorRunId || input.previousTurn.turnId,
    taskId: input.taskId || input.previousTurn.taskId,
    turnId: input.previousTurn.turnId,
    createdAt: input.now ?? new Date().toISOString(),
    summary,
  };
}

export function selectRelevantRunSummaries(
  records: SessionRunSummaryV1[],
  query: string,
  options: SelectRelevantRunSummariesOptions = {},
): Array<{ id: string; runId: string; summary: string }> {
  const expandedQuery = buildSelectionQuery(query, options.signals);
  return [...records]
    .sort((left, right) => scoreRunSummary(right, expandedQuery) - scoreRunSummary(left, expandedQuery))
    .slice(0, 4)
    .map((record) => ({
      id: record.id,
      runId: record.runId,
      summary: record.summary,
    }));
}

export function dedupeRunSummaries(records: SessionRunSummaryV1[]): SessionRunSummaryV1[] {
  const seen = new Set<string>();
  const deduped: SessionRunSummaryV1[] = [];
  for (const record of records) {
    const key = `${record.runId}:${record.summary}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(record);
  }
  return deduped;
}

export function scoreRunSummary(record: Pick<SessionRunSummaryV1, "summary">, query: string): number {
  const haystack = `${record.summary}`.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter((token) => token.length >= 4);
  if (!tokens.length) {
    return 0;
  }
  return tokens.reduce((score, token) => score + (haystack.includes(token) ? 1 : 0), 0);
}

function buildSelectionQuery(query: string, signals: string[] = []): string {
  const merged = [query, ...signals]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .join(" ");
  return merged.trim();
}

function buildRunSummaryText(workingState: WorkingStateV1): string {
  return [
    workingState.currentIntent.userGoal ? `Intent: ${workingState.currentIntent.userGoal}` : "",
    workingState.activeConstraints.length
      ? `Constraints: ${workingState.activeConstraints.slice(-2).map((item) => item.text).join("; ")}`
      : "",
    workingState.openQuestions.length
      ? `Open questions: ${workingState.openQuestions.slice(-2).map((item) => item.text).join("; ")}`
      : "",
    workingState.workingSet.filePaths.length
      ? `Files: ${workingState.workingSet.filePaths.slice(-3).map((item) => item.path).join(", ")}`
      : "",
    workingState.workingSet.moduleHints.length
      ? `Modules: ${workingState.workingSet.moduleHints.slice(-3).map((item) => item.name).join(", ")}`
      : "",
  ].filter(Boolean).join(" | ");
}
