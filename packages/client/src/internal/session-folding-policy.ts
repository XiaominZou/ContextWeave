import type { ExpandedSessionSliceV1, LongRangeFoldSnapshotV1, WorkingStateV1 } from "./system-context-types";

export interface FoldingCandidateV1 {
  id: string;
  kind: "task-summary" | "run-summary" | "memory" | "evidence" | "long-range-fold";
  text: string;
  sourceRef: string;
}

export interface FoldingDecisionV1 {
  selectedCandidates: FoldingCandidateV1[];
  expandedSlices: ExpandedSessionSliceV1[];
  selectedLongRangeFolds: LongRangeFoldSnapshotV1[];
}

interface SelectFoldingCandidatesInput {
  workingState: WorkingStateV1;
  candidates: FoldingCandidateV1[];
  longRangeFolds?: LongRangeFoldSnapshotV1[];
  expandedSlices?: ExpandedSessionSliceV1[];
}

export function selectFoldingCandidates(input: SelectFoldingCandidatesInput): FoldingDecisionV1 {
  const scoringContext = buildScoringContext(input.workingState);
  const selectedCandidates = input.candidates
    .map((candidate) => ({
      candidate,
      score: scoreCandidate(scoringContext, candidate.text),
    }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, 8)
    .map((entry) => entry.candidate);

  const selectedLongRangeFolds = (input.longRangeFolds ?? [])
    .filter((fold) => !fold.invalidatedAt && !fold.supersededBy)
    .map((fold) => ({
      fold,
      score: scoreCandidate(scoringContext, `${fold.intentSummary}\n${fold.foldedSummary}`),
    }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)
    .map((entry) => entry.fold)
    .slice(0, 3);

  return {
    selectedCandidates,
    expandedSlices: input.expandedSlices ?? [],
    selectedLongRangeFolds,
  };
}

interface WeightedToken {
  token: string;
  weight: number;
}

interface ScoringContext {
  positiveTokens: WeightedToken[];
  suppressedTokens: Set<string>;
}

function buildScoringContext(workingState: WorkingStateV1): ScoringContext {
  const weightedTokens: WeightedToken[] = [];
  addWeightedTokens(weightedTokens, workingState.currentIntent.userGoal, 4);

  for (const item of workingState.activeConstraints) {
    addWeightedTokens(weightedTokens, item.text, 3);
  }
  for (const hint of workingState.recentFailureHints) {
    addWeightedTokens(weightedTokens, hint, 2);
  }
  for (const item of workingState.openQuestions) {
    addWeightedTokens(weightedTokens, item.text, 2);
  }
  for (const file of workingState.workingSet.filePaths) {
    addWeightedTokens(weightedTokens, file.path, 3);
  }
  for (const moduleHint of workingState.workingSet.moduleHints) {
    addWeightedTokens(weightedTokens, moduleHint.name, 3);
  }

  const suppressedTokens = new Set(
    workingState.suppressedTopics.flatMap((item) => tokenizeForScoring(item.text)),
  );

  return {
    positiveTokens: dedupeWeightedTokens(weightedTokens)
      .filter((token) => !suppressedTokens.has(token.token)),
    suppressedTokens,
  };
}

function scoreCandidate(context: ScoringContext, text: string): number {
  const haystack = text.toLowerCase();
  let score = 0;
  for (const token of context.suppressedTokens) {
    if (haystack.includes(token)) {
      score -= 2;
    }
  }
  for (const token of context.positiveTokens) {
    if (haystack.includes(token.token)) {
      score += token.weight;
    }
  }
  return score;
}

function addWeightedTokens(target: WeightedToken[], text: string | undefined, weight: number): void {
  if (!text) {
    return;
  }
  for (const token of tokenizeForScoring(text)) {
    target.push({ token, weight });
  }
}

function dedupeWeightedTokens(tokens: WeightedToken[]): WeightedToken[] {
  const merged = new Map<string, number>();
  for (const token of tokens) {
    merged.set(token.token, Math.max(merged.get(token.token) ?? 0, token.weight));
  }
  return [...merged.entries()].map(([token, weight]) => ({ token, weight }));
}

function tokenizeForScoring(text: string): string[] {
  return text
    .split(/\s+/)
    .map((token) => token.trim().toLowerCase())
    .filter((token) => token.length >= 4 && !STOP_TOKENS.has(token));
}

const STOP_TOKENS = new Set([
  "and",
  "with",
  "that",
  "this",
  "from",
  "into",
  "while",
  "under",
  "over",
  "about",
  "first",
  "keep",
  "preserve",
  "recent",
  "current",
  "work",
  "flow",
]);
