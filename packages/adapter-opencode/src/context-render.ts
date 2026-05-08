import type { ContextBlock, ContextSnapshot } from "@ctx/core";
import type { ContextSnapshotV2 } from "@ctx/client";

const SUMMARY_ONLY_MAX_CHARS = 240;

export function renderSnapshotToPromptText(snapshot: ContextSnapshot | ContextSnapshotV2 | null): string {
  if (!snapshot) {
    return "";
  }

  if (isContextSnapshotV2(snapshot)) {
    return renderSnapshotV2ToPromptText(snapshot);
  }

  return snapshot.blocks.map((block) => renderBlockForPrompt(block)).join("\n");
}

function renderSnapshotV2ToPromptText(snapshot: ContextSnapshotV2): string {
  const sections = [
    renderSection("CURRENT INTENT", snapshot.hardSections),
    renderSection("RECENT RAW", snapshot.recentRawBlocks),
    renderSection("SESSION-EXPANDED CONTEXT", snapshot.sessionExpandedBlocks),
    renderSection("FOLDED LONG-RANGE CONTEXT", snapshot.foldedLongRangeBlocks),
  ].filter(Boolean);
  return sections.join("\n\n");
}

function renderSection(title: string, blocks: ContextBlock[]): string {
  if (blocks.length === 0) {
    return "";
  }
  return `[${title}]\n${blocks.map((block) => renderBlockForPrompt(block)).join("\n\n")}`;
}

function renderBlockForPrompt(block: ContextBlock): string {
  const retentionAction = typeof block.metadata?.["retentionAction"] === "string"
    ? String(block.metadata["retentionAction"])
    : "expand";

  if (retentionAction !== "summary-only") {
    return block.content;
  }

  const header = block.title ? `[${block.kind}] ${block.title}` : `[${block.kind}] ${block.sourceRef}`;
  const summary = compactWhitespace(block.content);
  if (!summary) {
    return header;
  }

  return [header, truncate(summary, SUMMARY_ONLY_MAX_CHARS)].join("\n");
}

function compactWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, Math.max(0, maxChars - 3))}...`;
}

function isContextSnapshotV2(snapshot: ContextSnapshot | ContextSnapshotV2): snapshot is ContextSnapshotV2 {
  return "hardSections" in snapshot && "recentRawBlocks" in snapshot && "sessionExpandedBlocks" in snapshot;
}
