import type { SystemContextEvidenceRefV1 } from "./system-context-types";

export interface ExtractEvidenceFromMessageInput {
  text?: string;
  parts?: unknown[];
  createId: () => string;
}

export function extractEvidenceRefsFromMessage(input: ExtractEvidenceFromMessageInput): SystemContextEvidenceRefV1[] {
  return dedupeEvidenceRefs([
    ...extractEvidenceRefsFromText(input.text ?? "", input.createId),
    ...extractEvidenceRefsFromParts(input.parts ?? [], input.createId),
  ]);
}

export function scoreEvidenceForQuery(record: SystemContextEvidenceRefV1, query: string): number {
  const haystack = `${record.kind} ${record.subject} ${record.claim}`.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) {
    return record.confidence ?? 0;
  }
  return tokens.reduce((score, token) => score + (haystack.includes(token) ? 1 : 0), record.confidence ?? 0);
}

function dedupeEvidenceRefs(records: SystemContextEvidenceRefV1[]): SystemContextEvidenceRefV1[] {
  const seen = new Set<string>();
  const deduped: SystemContextEvidenceRefV1[] = [];
  for (const record of records) {
    const key = `${record.kind}:${record.subject}:${record.claim}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(record);
  }
  return deduped;
}

function extractEvidenceRefsFromText(text: string, createId: () => string): SystemContextEvidenceRefV1[] {
  if (!text) {
    return [];
  }
  const records: SystemContextEvidenceRefV1[] = [];
  if (/AssertionError:[^\n]+/i.test(text)) {
    const claim = text.match(/AssertionError:[^\n]+/i)?.[0] ?? summarize(text);
    records.push(createEvidenceRecord(createId, "constraint", "message", claim, 0.82));
  }
  if (/FAILED\s+\S+/m.test(text) || /\berror\b|\bexception\b/i.test(text)) {
    records.push(createEvidenceRecord(createId, "failure", "message", summarize(text), 0.78));
  }
  if (/\bartifact\b/i.test(text)) {
    records.push(createEvidenceRecord(createId, "artifact", "message", summarize(text), 0.7));
  }
  return records;
}

function extractEvidenceRefsFromParts(parts: unknown[], createId: () => string): SystemContextEvidenceRefV1[] {
  const records: SystemContextEvidenceRefV1[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") {
      continue;
    }
    const toolName = firstString(
      readRecordValue(part, "toolName"),
      readRecordValue(part, "name"),
      readRecordValue(part, "tool"),
      readRecordValue(part, "kind"),
    ) ?? "part";
    const text = collectPartText(part);
    if (hasArtifactPayload(part)) {
      const artifactClaim = collectArtifactIds(part).join(", ") || summarize(text || JSON.stringify(part));
      records.push(createEvidenceRecord(createId, "artifact", toolName, artifactClaim, 0.85));
    }
    if (isErrorLikePart(part, text)) {
      records.push(createEvidenceRecord(createId, "failure", toolName, summarize(text || JSON.stringify(part)), 0.86));
    }
    const constraint = extractConstraintLine(text);
    if (constraint) {
      records.push(createEvidenceRecord(createId, "constraint", toolName, constraint, 0.88));
    }
  }
  return records;
}

function createEvidenceRecord(
  createId: () => string,
  kind: SystemContextEvidenceRefV1["kind"],
  subject: string,
  claim: string,
  confidence: number,
): SystemContextEvidenceRefV1 {
  return {
    id: createId(),
    kind,
    subject,
    claim,
    confidence,
    sourceToolName: subject,
  };
}

function collectPartText(part: unknown): string {
  if (!part || typeof part !== "object") {
    return "";
  }
  const values = [
    readRecordValue(part, "text"),
    readRecordValue(part, "message"),
    readRecordValue(part, "error"),
    readRecordValue(part, "stderr"),
    readRecordValue(part, "stdout"),
    readRecordValue(part, "summary"),
    readRecordValue(part, "result"),
    readRecordValue(part, "output"),
  ];
  return values
    .flatMap((value) => flattenStrings(value))
    .filter(Boolean)
    .join("\n")
    .trim();
}

function flattenStrings(value: unknown): string[] {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenStrings(item));
  }
  if (value && typeof value === "object") {
    return Object.values(value).flatMap((item) => flattenStrings(item));
  }
  return [];
}

function hasArtifactPayload(part: unknown): boolean {
  return collectArtifactIds(part).length > 0;
}

function collectArtifactIds(value: unknown): string[] {
  if (!value || typeof value !== "object") {
    return [];
  }
  const record = value as Record<string, unknown>;
  const ids = new Set<string>();
  if (typeof record.artifactId === "string" && record.artifactId.trim()) {
    ids.add(record.artifactId.trim());
  }
  if (Array.isArray(record.artifacts)) {
    for (const artifact of record.artifacts) {
      if (artifact && typeof artifact === "object" && typeof (artifact as Record<string, unknown>).id === "string") {
        const id = String((artifact as Record<string, unknown>).id).trim();
        if (id) {
          ids.add(id);
        }
      }
    }
  }
  for (const nested of Object.values(record)) {
    for (const id of collectArtifactIds(nested)) {
      ids.add(id);
    }
  }
  return [...ids];
}

function isErrorLikePart(part: unknown, text: string): boolean {
  if (!part || typeof part !== "object") {
    return false;
  }
  const record = part as Record<string, unknown>;
  if (record.isError === true || record.error === true) {
    return true;
  }
  return /\berror\b|\bexception\b|FAILED\s+\S+/i.test(text);
}

function extractConstraintLine(text: string): string | undefined {
  if (!text) {
    return undefined;
  }
  const match = text.match(/AssertionError:[^\n]{1,160}/i);
  return match?.[0]?.trim();
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function summarize(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 120) || "evidence";
}

function readRecordValue(record: unknown, key: string): unknown {
  if (!record || typeof record !== "object") {
    return undefined;
  }
  return (record as Record<string, unknown>)[key];
}
