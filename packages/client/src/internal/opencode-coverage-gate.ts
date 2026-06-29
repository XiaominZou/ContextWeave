export interface OpenCodePromptMessageForCoverage {
  id?: string;
  index: number;
  role?: string;
  content?: string;
  rawContent?: string;
  text?: string;
  tokenEstimate?: number;
  rawTokenEstimate?: number;
  isPlatformContext?: boolean;
}

export interface OpenCodeCoverageSource {
  kind: string;
  id?: string;
  confidence: number;
}

export interface OpenCodePromptCoverage {
  nativeMessageId?: string;
  nativeMessageIndex: number;
  coveredBy: OpenCodeCoverageSource[];
  coverageStatus: "covered" | "partial" | "uncovered";
  canDrop: boolean;
  reason: string;
}

export interface OpenCodeCoverageContext {
  toolResultRefs?: unknown[];
  evidence?: unknown[];
  runSummaries?: unknown[];
  memoryRecords?: unknown[];
  activeCanvas?: unknown;
}

export interface BuildOpenCodePromptCoverageInput extends OpenCodeCoverageContext {
  messages: OpenCodePromptMessageForCoverage[];
  keepIndexes: number[];
  droppedIndexes: number[];
}

export interface ApplyOpenCodeCoverageGateInput extends OpenCodeCoverageContext {
  messages: OpenCodePromptMessageForCoverage[];
  candidateKeepIndexes: number[];
  tokenBudget?: number;
}

export interface OpenCodeCoverageGateResult {
  keepIndexes: number[];
  droppedIndexes: number[];
  gate: {
    restored: Array<{ index: number; messageId?: string; reason: string; tokenEstimate: number }>;
    restoredCount: number;
    blocked: Array<{ index: number; messageId?: string; reason: string; tokenEstimate: number }>;
    blockedCount: number;
    mode: "coverage-gated" | "unchanged";
  };
}

interface CoverageHit {
  id?: string;
  confidence: number;
}

export function buildOpenCodePromptCoverage(input: BuildOpenCodePromptCoverageInput): OpenCodePromptCoverage[] {
  const keepSet = new Set(input.keepIndexes);
  const droppedSet = new Set(input.droppedIndexes);
  const toolRefs = Array.isArray(input.toolResultRefs) ? input.toolResultRefs : [];
  const evidenceRefs = Array.isArray(input.evidence) ? input.evidence : [];
  const runSummaries = Array.isArray(input.runSummaries) ? input.runSummaries : [];
  const memoryRecords = Array.isArray(input.memoryRecords) ? input.memoryRecords : [];
  return input.messages.map((message) => {
    const isPlatform = Boolean(message.isPlatformContext) || containsPlatformContextBlock(message.rawContent ?? message.content ?? message.text ?? "");
    const isKept = keepSet.has(message.index);
    const isDropped = droppedSet.has(message.index);
    const toolCoverage = isDropped && !isPlatform && !isKept
      ? findToolResultCoverageForMessage(message, toolRefs)
      : undefined;
    const evidenceCoverage = isDropped && !isPlatform && !isKept
      ? findEvidenceCoverageForMessage(message, evidenceRefs)
      : undefined;
    const canvasCoverage = isDropped && !isPlatform && !isKept
      ? findCanvasCoverageForMessage(message, input.activeCanvas)
      : undefined;
    const runSummaryCoverage = isDropped && !isPlatform && !isKept
      ? findRunSummaryCoverageForMessage(message, runSummaries)
      : undefined;
    const memoryCoverage = isDropped && !isPlatform && !isKept
      ? findMemoryCoverageForMessage(message, memoryRecords)
      : undefined;
    const coverageDecision = decideCoverageDropSafety(message, {
      toolCoverage,
      evidenceCoverage,
      canvasCoverage,
      runSummaryCoverage,
      memoryCoverage,
    });
    const coveredBy: OpenCodeCoverageSource[] = [];
    if (isPlatform) {
      coveredBy.push({ kind: "injection-filter", id: "platform-context-stripper", confidence: 1 });
    } else if (isKept) {
      coveredBy.push({ kind: "native-message", id: message.id, confidence: 1 });
    } else {
      if (toolCoverage) {
        coveredBy.push({ kind: "tool-result-ref", id: toolCoverage.id, confidence: toolCoverage.confidence });
      }
      if (evidenceCoverage) {
        coveredBy.push({ kind: "evidence-ref", id: evidenceCoverage.id, confidence: evidenceCoverage.confidence });
      }
      if (canvasCoverage) {
        coveredBy.push({ kind: "canvas-node", id: canvasCoverage.id, confidence: canvasCoverage.confidence });
      }
      if (runSummaryCoverage) {
        coveredBy.push({ kind: "run-summary", id: runSummaryCoverage.id, confidence: runSummaryCoverage.confidence });
      }
      if (memoryCoverage) {
        coveredBy.push({ kind: "memory-record", id: memoryCoverage.id, confidence: memoryCoverage.confidence });
      }
    }
    const hasStrongCoverage = coverageDecision.canDrop;
    const hasCanvasOnlyCoverage = Boolean(canvasCoverage) && !hasStrongCoverage;
    return {
      nativeMessageId: message.id,
      nativeMessageIndex: message.index,
      coveredBy,
      coverageStatus: isPlatform || isKept || hasStrongCoverage ? "covered" : hasCanvasOnlyCoverage ? "partial" : "uncovered",
      canDrop: isPlatform || !isDropped || hasStrongCoverage,
      reason: isPlatform
        ? "message only contains platform-injected context and is safe to drop"
        : isKept
          ? "native message is preserved"
          : coverageDecision.reason
            ? coverageDecision.reason
          : toolCoverage
            ? `native tool output is covered by ${toolCoverage.id}`
            : evidenceCoverage
              ? `native message is covered by evidence ${evidenceCoverage.id}`
              : runSummaryCoverage
                ? `native message is covered by run summary ${runSummaryCoverage.id}`
                : memoryCoverage
                  ? `native message is covered by memory record ${memoryCoverage.id}`
              : canvasCoverage
                ? `native message is partially represented by active canvas ${canvasCoverage.id}`
          : "native message was dropped by runtime selection without coverage proof",
    };
  });
}

export function applyOpenCodeCoverageGate(input: ApplyOpenCodeCoverageGateInput): OpenCodeCoverageGateResult {
  const initialKeep = new Set(input.candidateKeepIndexes);
  const candidateDropped = input.messages.map((message) => message.index).filter((index) => !initialKeep.has(index));
  const initialCoverage = buildOpenCodePromptCoverage({
    ...input,
    keepIndexes: [...initialKeep],
    droppedIndexes: candidateDropped,
  });
  const restored: OpenCodeCoverageGateResult["gate"]["restored"] = [];
  const blocked: OpenCodeCoverageGateResult["gate"]["blocked"] = [];
  let selectedTokens = estimateSelectedMessageTokens(input.messages, [...initialKeep]);
  const tokenBudget = Number.isFinite(input.tokenBudget) && Number(input.tokenBudget) > 0 ? Number(input.tokenBudget) : Infinity;
  for (const coverage of initialCoverage) {
    if (!candidateDropped.includes(coverage.nativeMessageIndex)) {
      continue;
    }
    const message = input.messages.find((candidate) => candidate.index === coverage.nativeMessageIndex);
    if (!message || message.isPlatformContext) {
      continue;
    }
    const risk = classifyDropRisk(message);
    if (risk.risky && !coverage.canDrop) {
      const messageTokens = messageTokenEstimate(message);
      const canFit = selectedTokens + messageTokens <= tokenBudget;
      if (!risk.critical && !canFit) {
        blocked.push({
          index: message.index,
          messageId: message.id,
          reason: `${risk.reason}; not restored because it would exceed runtime token budget`,
          tokenEstimate: messageTokens,
        });
        continue;
      }
      initialKeep.add(message.index);
      selectedTokens += messageTokens;
      restored.push({
        index: message.index,
        messageId: message.id,
        reason: risk.reason,
        tokenEstimate: messageTokens,
      });
    }
  }
  const keepIndexes = input.messages
    .filter((message) => initialKeep.has(message.index) && messageText(message) && !message.isPlatformContext)
    .map((message) => message.index);
  const keepSet = new Set(keepIndexes);
  const droppedIndexes = input.messages.map((message) => message.index).filter((index) => !keepSet.has(index));
  return {
    keepIndexes,
    droppedIndexes,
    gate: {
      restored,
      restoredCount: restored.length,
      blocked,
      blockedCount: blocked.length,
      mode: restored.length ? "coverage-gated" : "unchanged",
    },
  };
}

export function estimateSelectedMessageTokens(messages: OpenCodePromptMessageForCoverage[], keepIndexes: number[]): number {
  const keepSet = new Set(keepIndexes);
  return messages.reduce((sum, message) => (
    keepSet.has(message.index) ? sum + messageTokenEstimate(message) : sum
  ), 0);
}

function decideCoverageDropSafety(message: OpenCodePromptMessageForCoverage, coverage: {
  toolCoverage?: CoverageHit;
  evidenceCoverage?: CoverageHit;
  canvasCoverage?: CoverageHit;
  runSummaryCoverage?: CoverageHit;
  memoryCoverage?: CoverageHit;
}) {
  const threshold = requiredCoverageConfidence(message);
  const toolOk = (coverage.toolCoverage?.confidence ?? 0) >= threshold.tool;
  const evidenceOk = (coverage.evidenceCoverage?.confidence ?? 0) >= threshold.evidence;
  const canvasOk = (coverage.canvasCoverage?.confidence ?? 0) >= threshold.canvas;
  const runSummaryOk = (coverage.runSummaryCoverage?.confidence ?? 0) >= threshold.runSummary;
  const memoryOk = (coverage.memoryCoverage?.confidence ?? 0) >= threshold.memory;
  const text = `${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`;
  const isUserConstraint = message.role === "user" && /\b(do not|don't|must|never|keep|avoid|constraint|requirement)\b/i.test(text);
  if (isUserConstraint) {
    return {
      canDrop: false,
      reason: "user constraints require native preservation unless promoted to hard anchors",
    };
  }
  if (message.role === "tool") {
    if (toolOk && (evidenceOk || canvasOk || (coverage.toolCoverage?.confidence ?? 0) >= 0.7)) {
      return {
        canDrop: true,
        reason: `native tool output is covered by ${coverage.toolCoverage?.id}`,
      };
    }
    return {
      canDrop: false,
      reason: "tool output requires a ToolResultRef plus evidence or canvas coverage before deletion",
    };
  }
  if (evidenceOk || toolOk || runSummaryOk || memoryOk) {
    return {
      canDrop: true,
      reason: evidenceOk
        ? `native message is covered by evidence ${coverage.evidenceCoverage?.id}`
        : toolOk
          ? `native message is covered by tool result ${coverage.toolCoverage?.id}`
          : runSummaryOk
            ? `native message is covered by run summary ${coverage.runSummaryCoverage?.id}`
            : `native message is covered by memory record ${coverage.memoryCoverage?.id}`,
    };
  }
  if (isLowRiskDroppableMessage(message)) {
    return {
      canDrop: true,
      reason: "low-risk native history can be folded without explicit coverage proof",
    };
  }
  return {
    canDrop: false,
    reason: canvasOk
      ? `native message is only partially represented by active canvas ${coverage.canvasCoverage?.id}`
      : undefined,
  };
}

function isLowRiskDroppableMessage(message: OpenCodePromptMessageForCoverage): boolean {
  const text = `${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`;
  const tokenEstimate = messageTokenEstimate(message);
  if (message.role === "tool" || message.role === "user") {
    return false;
  }
  if (tokenEstimate >= 300) {
    return false;
  }
  if (/\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text)) {
    return false;
  }
  if (/\b(do not|don't|must|never|keep|avoid|constraint|requirement)\b/i.test(text)) {
    return false;
  }
  return true;
}

function requiredCoverageConfidence(message: OpenCodePromptMessageForCoverage) {
  const text = `${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`;
  const tokenEstimate = messageTokenEstimate(message);
  const hasFailure = /\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text);
  if (message.role === "tool") {
    return { tool: 0.45, evidence: hasFailure ? 0.55 : 0.5, canvas: 0.45, runSummary: 0.65, memory: 0.7 };
  }
  if (hasFailure) {
    return { tool: 0.6, evidence: 0.55, canvas: 0.55, runSummary: 0.65, memory: 0.7 };
  }
  if (tokenEstimate >= 300) {
    return { tool: 0.5, evidence: 0.5, canvas: 0.5, runSummary: 0.55, memory: 0.6 };
  }
  return { tool: 0.45, evidence: 0.45, canvas: 0.45, runSummary: 0.5, memory: 0.55 };
}

function classifyDropRisk(message: OpenCodePromptMessageForCoverage) {
  const tokenEstimate = messageTokenEstimate(message);
  const text = `${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`;
  if (message.role === "tool") {
    return { risky: true, critical: true, reason: "uncovered tool output must be preserved" };
  }
  if (/\b(do not|don't|must|never|keep|avoid|constraint|requirement)\b/i.test(text)) {
    return { risky: true, critical: true, reason: "uncovered user constraint must be preserved" };
  }
  if (tokenEstimate >= 300) {
    return { risky: true, critical: false, reason: "uncovered long native message should be preserved when budget allows" };
  }
  if (/\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text)) {
    return { risky: true, critical: false, reason: "uncovered failure or test evidence should be preserved when budget allows" };
  }
  return { risky: false, critical: false, reason: "low-risk uncovered message may be dropped" };
}

function findToolResultCoverageForMessage(message: OpenCodePromptMessageForCoverage, toolRefs: unknown[]): CoverageHit | undefined {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`.toLowerCase();
  if (!text.trim()) {
    return undefined;
  }
  const candidates: CoverageHit[] = [];
  for (const value of toolRefs) {
    const ref = readRecord(value);
    if (!ref) {
      continue;
    }
    let score = 0;
    const callId = String(ref.callId ?? "").toLowerCase();
    if (callId && (text.includes(callId) || callId.includes(String(message.id ?? "").toLowerCase()))) {
      score += message.role === "tool" ? 0.7 : 0.55;
    }
    if (ref.toolName && text.includes(String(ref.toolName).toLowerCase())) {
      score += 0.15;
    }
    if (ref.command && text.includes(String(ref.command).toLowerCase())) {
      score += 0.25;
    }
    const commandTokens = tokenizeRuntimeLike(ref.command ?? "");
    const commandOverlap = [...commandTokens].filter((token) => token.length >= 4 && text.includes(token)).length;
    if (commandOverlap > 0) {
      score += Math.min(0.25, commandOverlap * 0.05);
    }
    for (const filePath of Array.isArray(ref.filePaths) ? ref.filePaths : []) {
      const normalized = String(filePath).toLowerCase();
      if (normalized && text.includes(normalized)) {
        score += 0.2;
        continue;
      }
      const baseName = basename(normalized);
      if (baseName && baseName.length >= 4 && text.includes(baseName)) {
        score += 0.12;
      }
    }
    const summaryTokens = tokenizeRuntimeLike(`${ref.inputSummary ?? ""} ${ref.outputSummary ?? ""}`);
    const overlap = [...summaryTokens].filter((token) => token.length >= 4 && text.includes(token)).length;
    score += Math.min(0.45, overlap * 0.045);
    if (ref.status === "error" && /\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text)) {
      score += 0.15;
    }
    if (message.role === "tool" && score > 0) {
      score += 0.15;
    }
    if (score >= 0.45) {
      candidates.push({ id: stringOrUndefined(ref.id), confidence: Math.min(0.95, score) });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function findEvidenceCoverageForMessage(message: OpenCodePromptMessageForCoverage, evidenceRefs: unknown[]): CoverageHit | undefined {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`;
  if (!text.trim() || evidenceRefs.length === 0) {
    return undefined;
  }
  const candidates: CoverageHit[] = [];
  for (const value of evidenceRefs) {
    const evidence = readRecord(value);
    if (!evidence || (evidence.subject ?? evidence.sourceToolName) === "message") {
      continue;
    }
    const evidenceText = [
      evidence.claim,
      evidence.kind,
      evidence.source,
      ...(Array.isArray(evidence.filePaths) ? evidence.filePaths : []),
    ].filter(Boolean).join("\n");
    const confidence = estimateTextCoverageConfidence(text, evidenceText);
    if (confidence >= 0.5) {
      candidates.push({ id: stringOrUndefined(evidence.id), confidence });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function findCanvasCoverageForMessage(message: OpenCodePromptMessageForCoverage, activeCanvas: unknown): CoverageHit | undefined {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`;
  const canvas = readRecord(activeCanvas);
  const nodes = Array.isArray(canvas?.nodes) ? canvas.nodes : [];
  if (!text.trim() || nodes.length === 0) {
    return undefined;
  }
  const candidates: CoverageHit[] = [];
  for (const value of nodes) {
    const node = readRecord(value);
    if (!node) {
      continue;
    }
    const nodeText = [
      node.label,
      node.kind,
      ...(Array.isArray(node.sourceRefs) ? node.sourceRefs : []),
    ].filter(Boolean).join("\n");
    const confidence = estimateTextCoverageConfidence(text, nodeText);
    if (confidence >= 0.45) {
      candidates.push({ id: `${canvas?.id}:${node.id}`, confidence: Math.min(0.8, confidence) });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function findRunSummaryCoverageForMessage(message: OpenCodePromptMessageForCoverage, runSummaries: unknown[]): CoverageHit | undefined {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`;
  if (!text.trim() || runSummaries.length === 0) {
    return undefined;
  }
  const candidates: CoverageHit[] = [];
  for (const value of runSummaries) {
    const summary = readRecord(value);
    if (!summary) {
      continue;
    }
    const summaryText = [summary.summary, summary.summaryText, summary.title, summary.turnId].filter(Boolean).join("\n");
    const confidence = estimateTextCoverageConfidence(text, summaryText);
    if (confidence >= 0.5) {
      candidates.push({ id: stringOrUndefined(summary.id), confidence });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function findMemoryCoverageForMessage(message: OpenCodePromptMessageForCoverage, memoryRecords: unknown[]): CoverageHit | undefined {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}\n${message.text ?? ""}`;
  if (!text.trim() || memoryRecords.length === 0) {
    return undefined;
  }
  const candidates: CoverageHit[] = [];
  for (const value of memoryRecords) {
    const memory = readRecord(value);
    if (!memory) {
      continue;
    }
    const memoryText = [memory.title, memory.summary, memory.content, memory.kind].filter(Boolean).join("\n");
    const confidence = estimateTextCoverageConfidence(text, memoryText);
    if (confidence >= 0.55) {
      candidates.push({ id: stringOrUndefined(memory.id), confidence });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function estimateTextCoverageConfidence(text: string, referenceText: string): number {
  const textTokens = tokenizeRuntimeLike(text);
  const refTokens = tokenizeRuntimeLike(referenceText);
  const strongRefTokens = [...refTokens].filter((token) => token.length >= 4);
  if (textTokens.size === 0 || strongRefTokens.length === 0) {
    return 0;
  }
  let overlap = 0;
  for (const token of strongRefTokens) {
    if (textTokens.has(token)) {
      overlap += 1;
    }
  }
  const ratio = overlap / Math.min(Math.max(textTokens.size, 1), Math.max(strongRefTokens.length, 1));
  const directBoost = String(referenceText).trim()
    && String(text).toLowerCase().includes(String(referenceText).trim().toLowerCase().slice(0, 80))
    ? 0.25
    : 0;
  return Math.min(0.95, ratio + directBoost);
}

function containsPlatformContextBlock(value: unknown): boolean {
  return /\[CTX_PLATFORM_(?:SYSTEM|LOADED_CONTEXT|INJECTED_CONTEXT)\]/.test(String(value ?? ""));
}

function tokenizeRuntimeLike(text: unknown): Set<string> {
  return new Set(String(text ?? "").toLowerCase().match(/[a-z0-9_./:-]{3,}/g) ?? []);
}

function messageTokenEstimate(message: OpenCodePromptMessageForCoverage): number {
  const value = message.rawTokenEstimate ?? message.tokenEstimate ?? 0;
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : 0;
}

function messageText(message: OpenCodePromptMessageForCoverage): string {
  return String(message.content ?? message.text ?? message.rawContent ?? "");
}

function basename(value: string): string {
  return value.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}
