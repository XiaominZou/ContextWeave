import { nextId } from "./ids";
import type { ObservationV1 } from "./system-context-types";

interface ExtractObservationsInput {
  now?: string;
  userText?: string;
  taskObjective?: string;
  recentMessages?: Array<{ id: string; role: string; content: string }>;
  failureHints?: string[];
  workingSet?: string[];
  supportingTexts?: string[];
}

export async function extractObservations(input: ExtractObservationsInput): Promise<ObservationV1[]> {
  const now = input.now ?? new Date().toISOString();
  const observations: ObservationV1[] = [];
  const recentTexts = [input.userText, input.taskObjective, ...(input.recentMessages ?? []).map((message) => message.content)]
    .concat(input.supportingTexts ?? [])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0);

  const userText = input.userText?.trim();
  if (userText) {
    observations.push({
      kind: "user-goal",
      text: userText,
      sourceRef: nextId("obs"),
      confidence: 0.95,
      observedAt: now,
    });
  } else if (input.taskObjective?.trim()) {
    observations.push({
      kind: "user-goal",
      text: input.taskObjective.trim(),
      sourceRef: nextId("obs"),
      confidence: 0.7,
      observedAt: now,
    });
  }

  for (const text of recentTexts) {
    for (const constraint of extractConstraintHints(text)) {
      observations.push({
        kind: "constraint",
        text: constraint,
        sourceRef: nextId("obs"),
        confidence: 0.72,
        observedAt: now,
      });
    }

    for (const suppression of extractSuppressionHints(text)) {
      observations.push({
        kind: "suppression",
        text: suppression,
        sourceRef: nextId("obs"),
        confidence: 0.7,
        observedAt: now,
      });
    }

    for (const filePath of extractFilePaths(text)) {
      observations.push({
        kind: "working-set",
        text: filePath,
        sourceRef: nextId("obs"),
        confidence: 0.76,
        observedAt: now,
      });
    }

    for (const moduleHint of extractModuleHints(text)) {
      observations.push({
        kind: "module-hint",
        text: moduleHint,
        sourceRef: nextId("obs"),
        confidence: 0.62,
        observedAt: now,
      });
    }
  }

  for (const hint of input.failureHints ?? []) {
    observations.push({
      kind: "failure",
      text: hint,
      sourceRef: nextId("obs"),
      confidence: 0.8,
      observedAt: now,
    });
  }

  for (const file of input.workingSet ?? []) {
    observations.push({
      kind: "working-set",
      text: file,
      sourceRef: nextId("obs"),
      confidence: 0.7,
      observedAt: now,
    });
  }

  const latestAssistant = [...(input.recentMessages ?? [])].reverse().find((message) => message.role === "assistant" && message.content.trim());
  if (latestAssistant) {
    observations.push({
      kind: "recent-thread-support",
      text: latestAssistant.content.trim(),
      sourceRef: latestAssistant.id,
      confidence: 0.55,
      observedAt: now,
    });
  }

  return observations;
}

function extractConstraintHints(text: string): string[] {
  const hints: string[] = [];
  for (const pattern of [
    /do not [^.!\n]+/gi,
    /don't [^.!\n]+/gi,
    /must not [^.!\n]+/gi,
    /should not [^.!\n]+/gi,
    /avoid [^.!\n]+/gi,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const value = normalizeObservationText(match[0]);
      if (value) {
        hints.push(value);
      }
    }
  }
  return dedupeStrings(hints);
}

function extractSuppressionHints(text: string): string[] {
  const hints: string[] = [];
  for (const pattern of [
    /skip [^.!\n]+/gi,
    /ignore [^.!\n]+/gi,
    /not now[^.!\n]*/gi,
    /do not continue [^.!\n]+/gi,
  ]) {
    for (const match of text.matchAll(pattern)) {
      const value = normalizeObservationText(match[0]);
      if (value) {
        hints.push(value);
      }
    }
  }
  return dedupeStrings(hints);
}

function extractFilePaths(text: string): string[] {
  const matches = text.match(/(?:[A-Za-z]:)?[\\/][^\s'",)]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g) ?? [];
  return dedupeStrings(matches.map((match) => normalizeObservationText(match)).filter((value): value is string => Boolean(value)));
}

function extractModuleHints(text: string): string[] {
  const hints: string[] = [];
  for (const match of text.matchAll(/\b([A-Za-z][A-Za-z0-9_-]{2,})\.(ts|tsx|js|jsx|py|go|rs|java)\b/g)) {
    const name = normalizeObservationText(match[1]);
    if (name) {
      hints.push(name);
    }
  }
  for (const match of text.matchAll(/\b(module|component|service|store|handler|middleware)\s+([A-Za-z][A-Za-z0-9_-]{2,})/gi)) {
    const name = normalizeObservationText(match[2]);
    if (name) {
      hints.push(name);
    }
  }
  for (const match of text.matchAll(/\b([A-Za-z][A-Za-z0-9]*?(?:Service|Store|Handler|Middleware|Component))\b/g)) {
    const name = normalizeObservationText(match[1]);
    if (name) {
      hints.push(name);
    }
  }
  return dedupeStrings(hints);
}

function normalizeObservationText(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = value.replace(/\s+/g, " ").trim().replace(/[.,;:!?]+$/g, "");
  return normalized.length > 0 ? normalized : undefined;
}

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values)];
}
