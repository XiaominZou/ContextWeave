import { nextId } from "./ids";
import type { FoldedTurnContextV1, LongRangeFoldSnapshotV1, TurnContextV1, WorkingStateV1 } from "./system-context-types";

interface PersistLongRangeFoldSnapshotInput {
  turn: TurnContextV1;
  workingState: WorkingStateV1;
  foldedTurn: FoldedTurnContextV1;
  existingFolds?: LongRangeFoldSnapshotV1[];
  now?: string;
}

export async function maybePersistLongRangeFoldSnapshot(
  input: PersistLongRangeFoldSnapshotInput,
): Promise<LongRangeFoldSnapshotV1 | null> {
  if (!shouldPersistLongRangeFold(input.foldedTurn)) {
    return null;
  }

  const generatedAt = input.now ?? new Date().toISOString();
  const snapshot: LongRangeFoldSnapshotV1 = {
    version: "1",
    id: nextId("lfold"),
    workspaceId: input.turn.workspaceId,
    sessionId: input.turn.sessionId,
    taskId: input.turn.taskId,
    generatedAt,
    intentSummary: input.workingState.currentIntent.userGoal,
    foldedSummary: input.foldedTurn.summaryText,
    sourceBlockRefs: input.foldedTurn.selectedBlockRefs,
    sourceTurnIds: [input.turn.turnId],
  };

  const merged = mergeLongRangeFolds(input.existingFolds ?? [], snapshot);
  return merged.created;
}

export function mergeLongRangeFolds(
  existingFolds: LongRangeFoldSnapshotV1[],
  candidate: LongRangeFoldSnapshotV1,
): {
  created: LongRangeFoldSnapshotV1 | null;
  folds: LongRangeFoldSnapshotV1[];
} {
  const activeFolds = existingFolds.filter((fold) => !fold.invalidatedAt);
  const duplicate = activeFolds.find((fold) => isEquivalentFold(fold, candidate));
  if (duplicate) {
    return {
      created: null,
      folds: existingFolds,
    };
  }

  const supersededIds = activeFolds
    .filter((fold) => shouldSupersedeFold(fold, candidate))
    .map((fold) => fold.id);

  const created: LongRangeFoldSnapshotV1 = {
    ...candidate,
    supersedes: supersededIds.length ? supersededIds : undefined,
  };

  const updatedExisting = existingFolds.map((fold) => {
    if (!supersededIds.includes(fold.id)) {
      return fold;
    }
    return {
      ...fold,
      supersededBy: created.id,
      invalidatedAt: created.generatedAt,
    };
  });

  return {
    created,
    folds: [created, ...updatedExisting].slice(0, 8),
  };
}

function shouldPersistLongRangeFold(foldedTurn: FoldedTurnContextV1): boolean {
  return foldedTurn.summaryText.trim().length >= 40;
}

function shouldSupersedeFold(existing: LongRangeFoldSnapshotV1, candidate: LongRangeFoldSnapshotV1): boolean {
  if (existing.taskId && candidate.taskId && existing.taskId !== candidate.taskId) {
    return false;
  }
  const intentSimilarity = scoreTextOverlap(existing.intentSummary, candidate.intentSummary);
  const summarySimilarity = scoreTextOverlap(existing.foldedSummary, candidate.foldedSummary);
  return intentSimilarity >= 0.5 || summarySimilarity >= 0.65;
}

function isEquivalentFold(existing: LongRangeFoldSnapshotV1, candidate: LongRangeFoldSnapshotV1): boolean {
  return scoreTextOverlap(existing.intentSummary, candidate.intentSummary) >= 0.9
    && scoreTextOverlap(existing.foldedSummary, candidate.foldedSummary) >= 0.92;
}

function scoreTextOverlap(left: string, right: string): number {
  const leftTokens = tokenize(left);
  const rightTokens = tokenize(right);
  if (leftTokens.size === 0 || rightTokens.size === 0) {
    return 0;
  }
  const intersection = [...leftTokens].filter((token) => rightTokens.has(token)).length;
  const union = new Set([...leftTokens, ...rightTokens]).size;
  return union === 0 ? 0 : intersection / union;
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9_/.-]+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 4),
  );
}
