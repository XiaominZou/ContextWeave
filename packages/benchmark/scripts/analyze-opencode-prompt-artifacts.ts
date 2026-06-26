import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface PromptBeforeArtifact {
  artifactSetId?: string;
  promptCallId?: string;
  sessionId?: string;
  taskId?: string;
  replaceBehavior?: string;
  nativeMessages?: Array<{
    id?: string;
    index?: number;
    role?: string;
    text?: string;
    strippedText?: string;
    isPlatformContext?: boolean;
    tokenEstimate?: number;
  }>;
}

interface PromptPlanArtifact {
  artifactSetId?: string;
  promptCallId?: string;
  sessionId?: string;
  taskId?: string;
  replaceBehavior?: string;
  promptAssemblyPlan?: {
    id?: string;
    mode?: string;
    tokenBefore?: number;
    tokenAfter?: number;
    selectedNativeTokens?: number;
    injectedTokens?: number;
    droppedTokens?: number;
    expectedSavings?: number;
    unsafeDropReasons?: string[];
    activeCanvasId?: string;
    replaceBehavior?: string;
    coverageGate?: {
      restoredCount?: number;
      blockedCount?: number;
      restored?: Array<{ index?: number; reason?: string; tokenEstimate?: number }>;
      blocked?: Array<{ index?: number; reason?: string; tokenEstimate?: number }>;
    };
    coverage?: Array<{
      coverageStatus?: string;
      canDrop?: boolean;
      coveredBy?: Array<{ kind?: string; confidence?: number }>;
    }>;
    contextOperationPlan?: {
      action?: string;
      canvasMode?: string;
      risk?: number;
      expectedValue?: number;
      reason?: string;
      scores?: {
        plannedNativeSavings?: number;
        plannedNetSavings?: number;
        evidenceDensity?: number;
        unsafeDropCount?: number;
        noveltyCount?: number;
        duplicateCount?: number;
        estimatedSourceCost?: number;
        highValueSourceCount?: number;
        valueCostRatio?: number;
      };
    };
  };
  replaceStrategy?: {
    mode?: string;
    policyMode?: string;
    expectedSavingsBeforeInjection?: number;
    coverageRatio?: number;
    coveredDroppedTokens?: number;
    canvasFresh?: boolean;
    coverageGateRestoredCount?: number;
    coverageGateBlockedCount?: number;
    reason?: string;
  };
}

interface PromptAfterArtifact {
  artifactSetId?: string;
  promptCallId?: string;
  sessionId?: string;
  taskId?: string;
  replaceBehavior?: string;
  keepIndexes?: number[];
  droppedIndexes?: number[];
  injectedMessages?: unknown[];
  finalMessages?: Array<{ id?: string; role?: string; tokenEstimate?: number; text?: string }>;
  finalTokenEstimate?: number;
}

interface PromptArtifactSet {
  dir: string;
  beforePath: string;
  planPath: string;
  afterPath: string;
  before: PromptBeforeArtifact;
  plan: PromptPlanArtifact;
  after: PromptAfterArtifact;
}

export interface PromptArtifactSummary {
  artifactSetId: string;
  promptCallId: string;
  sessionId: string;
  taskId: string;
  policyMode: string;
  planMode: string;
  replaceBehavior: string;
  tokenBefore: number;
  tokenAfter: number;
  selectedNativeTokens: number;
  injectedTokens: number;
  droppedTokens: number;
  expectedSavings: number;
  finalTokenEstimate: number;
  nativeMessageCount: number;
  finalMessageCount: number;
  injectedMessageCount: number;
  droppedMessageCount: number;
  restoredCount: number;
  blockedCount: number;
  unsafeDropCount: number;
  coverageRatio: number;
  coveredDroppedTokens: number;
  canvasFresh: boolean;
  activeCanvas: boolean;
  operationAction: string;
  operationCanvasMode: string;
  operationRisk: number;
  operationExpectedValue: number;
  operationPlannedNetSavings: number;
  operationEvidenceDensity: number;
  operationNoveltyCount: number;
  operationDuplicateCount: number;
  operationEstimatedSourceCost: number;
  operationHighValueSourceCount: number;
  operationValueCostRatio: number;
  coveredByKinds: Record<string, number>;
  uncoveredMessages: number;
  partialCoverageMessages: number;
  dir: string;
}

export interface PromptArtifactAnalysis {
  roots: string[];
  sets: PromptArtifactSet[];
  summaries: PromptArtifactSummary[];
  markdown: string;
}

export async function analyzePromptArtifacts(inputPaths: string[]): Promise<PromptArtifactAnalysis> {
  const roots = inputPaths.map((value) => resolve(value));
  const sets = (await Promise.all(roots.map(findPromptArtifactSets))).flat();
  const summaries = sets.map(summarizeArtifactSet);
  const markdown = formatMarkdown({ roots, sets, summaries });
  return { roots, sets, summaries, markdown };
}

if (isMainModule()) {
  const args = parseArgs(process.argv.slice(2));
  const inputPaths = readListArg(args.input ?? args.inputs ?? args.artifacts ?? args.dir);
  if (inputPaths.length === 0) {
    throw new Error("Missing --input <prompt-artifact-dir-or-state-dir>. Pass a comma-separated list for multiple roots.");
  }

  const analysis = await analyzePromptArtifacts(inputPaths);

  if (args.output) {
    await writeFile(resolve(args.output), analysis.markdown, "utf8");
  }
  if (args.json) {
    await writeFile(resolve(args.json), `${JSON.stringify({ roots: analysis.roots, summaries: analysis.summaries }, null, 2)}\n`, "utf8");
  }
  process.stdout.write(`${analysis.markdown}\n`);
}

async function findPromptArtifactSets(root: string): Promise<PromptArtifactSet[]> {
  const dirs = await findDirsContaining(root, "prompt-plan.json");
  const sets: PromptArtifactSet[] = [];
  for (const dir of dirs) {
    const beforePath = resolve(dir, "prompt-before.json");
    const planPath = resolve(dir, "prompt-plan.json");
    const afterPath = resolve(dir, "prompt-after.json");
    try {
      const [before, plan, after] = await Promise.all([
        readJson<PromptBeforeArtifact>(beforePath),
        readJson<PromptPlanArtifact>(planPath),
        readJson<PromptAfterArtifact>(afterPath),
      ]);
      sets.push({ dir, beforePath, planPath, afterPath, before, plan, after });
    } catch {
      // Ignore incomplete prompt artifact directories.
    }
  }
  return sets;
}

async function findDirsContaining(root: string, filename: string): Promise<string[]> {
  const info = await stat(root);
  if (info.isFile()) {
    return root.endsWith(filename) ? [dirname(root)] : [];
  }
  if (!info.isDirectory()) {
    return [];
  }
  const entries = await readdir(root, { withFileTypes: true });
  const direct = entries.some((entry) => entry.isFile() && entry.name === filename);
  const nested = await Promise.all(entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => findDirsContaining(resolve(root, entry.name), filename)));
  return [
    ...(direct ? [root] : []),
    ...nested.flat(),
  ];
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

function summarizeArtifactSet(set: PromptArtifactSet): PromptArtifactSummary {
  const plan = set.plan.promptAssemblyPlan ?? {};
  const strategy = set.plan.replaceStrategy ?? {};
  const operationPlan = plan.contextOperationPlan ?? {};
  const nativeMessages = set.before.nativeMessages ?? [];
  const finalMessages = set.after.finalMessages ?? [];
  const injectedMessages = set.after.injectedMessages ?? [];
  return {
    artifactSetId: firstString(set.plan.artifactSetId, set.before.artifactSetId, set.after.artifactSetId),
    promptCallId: firstString(set.plan.promptCallId, set.before.promptCallId, set.after.promptCallId),
    sessionId: firstString(set.plan.sessionId, set.before.sessionId, set.after.sessionId),
    taskId: firstString(set.plan.taskId, set.before.taskId, set.after.taskId),
    policyMode: firstString(strategy.policyMode, plan.mode, "unknown"),
    planMode: firstString(plan.mode, "unknown"),
    replaceBehavior: firstString(plan.replaceBehavior, set.plan.replaceBehavior, set.after.replaceBehavior, set.before.replaceBehavior, "guarded"),
    tokenBefore: readNumber(plan.tokenBefore),
    tokenAfter: readNumber(plan.tokenAfter),
    selectedNativeTokens: readNumber(plan.selectedNativeTokens),
    injectedTokens: readNumber(plan.injectedTokens),
    droppedTokens: readNumber(plan.droppedTokens),
    expectedSavings: readNumber(plan.expectedSavings),
    finalTokenEstimate: readNumber(set.after.finalTokenEstimate),
    nativeMessageCount: nativeMessages.length,
    finalMessageCount: finalMessages.length,
    injectedMessageCount: injectedMessages.length,
    droppedMessageCount: (set.after.droppedIndexes ?? []).length,
    restoredCount: readNumber(plan.coverageGate?.restoredCount ?? strategy.coverageGateRestoredCount),
    blockedCount: readNumber(plan.coverageGate?.blockedCount ?? strategy.coverageGateBlockedCount),
    unsafeDropCount: (plan.unsafeDropReasons ?? []).length,
    coverageRatio: readNumber(strategy.coverageRatio),
    coveredDroppedTokens: readNumber(strategy.coveredDroppedTokens),
    canvasFresh: strategy.canvasFresh === true,
    activeCanvas: Boolean(plan.activeCanvasId),
    operationAction: firstString(operationPlan.action, "unknown"),
    operationCanvasMode: firstString(operationPlan.canvasMode, "unknown"),
    operationRisk: readNumber(operationPlan.risk),
    operationExpectedValue: readNumber(operationPlan.expectedValue),
    operationPlannedNetSavings: readNumber(operationPlan.scores?.plannedNetSavings),
    operationEvidenceDensity: readNumber(operationPlan.scores?.evidenceDensity),
    operationNoveltyCount: readNumber(operationPlan.scores?.noveltyCount),
    operationDuplicateCount: readNumber(operationPlan.scores?.duplicateCount),
    operationEstimatedSourceCost: readNumber(operationPlan.scores?.estimatedSourceCost),
    operationHighValueSourceCount: readNumber(operationPlan.scores?.highValueSourceCount),
    operationValueCostRatio: readNumber(operationPlan.scores?.valueCostRatio),
    coveredByKinds: countCoverageKinds(plan.coverage ?? []),
    uncoveredMessages: (plan.coverage ?? []).filter((item) => item.coverageStatus === "uncovered").length,
    partialCoverageMessages: (plan.coverage ?? []).filter((item) => item.coverageStatus === "partial").length,
    dir: set.dir,
  };
}

function formatMarkdown(input: {
  roots: string[];
  sets: PromptArtifactSet[];
  summaries: PromptArtifactSummary[];
}): string {
  const lines: string[] = [];
  lines.push("# OpenCode Prompt Artifact Analysis");
  lines.push("");
  lines.push(`Roots: ${input.roots.length}`);
  for (const root of input.roots) {
    lines.push(`- ${root}`);
  }
  lines.push("");
  lines.push(`Prompt artifact sets: ${input.summaries.length}`);
  lines.push("");

  lines.push("## Token Summary");
  lines.push("");
  lines.push("Metric | Value");
  lines.push("--- | ---:");
  lines.push(`Token before | ${formatNumber(sum(input.summaries.map((item) => item.tokenBefore)))}`);
  lines.push(`Token after | ${formatNumber(sum(input.summaries.map((item) => item.tokenAfter)))}`);
  lines.push(`Final token estimate | ${formatNumber(sum(input.summaries.map((item) => item.finalTokenEstimate)))}`);
  lines.push(`Selected native tokens | ${formatNumber(sum(input.summaries.map((item) => item.selectedNativeTokens)))}`);
  lines.push(`Injected tokens | ${formatNumber(sum(input.summaries.map((item) => item.injectedTokens)))}`);
  lines.push(`Dropped tokens | ${formatNumber(sum(input.summaries.map((item) => item.droppedTokens)))}`);
  lines.push(`Expected savings | ${formatNumber(sum(input.summaries.map((item) => item.expectedSavings)))}`);
  lines.push("");
  lines.push("## Replace Behaviors");
  lines.push("");
  lines.push("Behavior | Calls | Token Before | Planned Token After | Expected Savings | Injected | Restored | Blocked");
  lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const [behavior, items] of groupBy(input.summaries, (item) => item.replaceBehavior)) {
    lines.push([
      behavior,
      items.length,
      formatNumber(sum(items.map((item) => item.tokenBefore))),
      formatNumber(sum(items.map((item) => item.tokenAfter))),
      formatNumber(sum(items.map((item) => item.expectedSavings))),
      formatNumber(sum(items.map((item) => item.injectedTokens))),
      formatNumber(sum(items.map((item) => item.restoredCount))),
      formatNumber(sum(items.map((item) => item.blockedCount))),
    ].join(" | "));
  }
  lines.push("");

  lines.push("## Operation Actions");
  lines.push("");
  lines.push("Action | Calls | Token Before | Token After | Expected Savings | Injected | Avg Risk | Avg EV | Planned Net | Evidence Density | Novel/Dup | Source Cost | Value/Cost");
  lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const [action, items] of groupBy(input.summaries, (item) => item.operationAction)) {
    lines.push([
      action,
      items.length,
      formatNumber(sum(items.map((item) => item.tokenBefore))),
      formatNumber(sum(items.map((item) => item.tokenAfter))),
      formatNumber(sum(items.map((item) => item.expectedSavings))),
      formatNumber(sum(items.map((item) => item.injectedTokens))),
      formatDecimal(avg(items.map((item) => item.operationRisk))),
      formatDecimal(avg(items.map((item) => item.operationExpectedValue))),
      formatNumber(sum(items.map((item) => item.operationPlannedNetSavings))),
      formatNumber(sum(items.map((item) => item.operationEvidenceDensity))),
      `${formatNumber(sum(items.map((item) => item.operationNoveltyCount)))}/${formatNumber(sum(items.map((item) => item.operationDuplicateCount)))}`,
      formatNumber(sum(items.map((item) => item.operationEstimatedSourceCost))),
      formatDecimal(avg(items.map((item) => item.operationValueCostRatio))),
    ].join(" | "));
  }
  lines.push("");

  lines.push("## Policy Modes");
  lines.push("");
  lines.push("Policy | Calls | Token Before | Token After | Expected Savings | Injected | Restored | Blocked | Unsafe Drops | Canvas Calls");
  lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const [policy, items] of groupBy(input.summaries, (item) => item.policyMode)) {
    lines.push([
      policy,
      items.length,
      formatNumber(sum(items.map((item) => item.tokenBefore))),
      formatNumber(sum(items.map((item) => item.tokenAfter))),
      formatNumber(sum(items.map((item) => item.expectedSavings))),
      formatNumber(sum(items.map((item) => item.injectedTokens))),
      formatNumber(sum(items.map((item) => item.restoredCount))),
      formatNumber(sum(items.map((item) => item.blockedCount))),
      formatNumber(sum(items.map((item) => item.unsafeDropCount))),
      items.filter((item) => item.activeCanvas).length,
    ].join(" | "));
  }
  lines.push("");

  lines.push("## Coverage Sources");
  lines.push("");
  lines.push(`Coverage source kinds: ${formatCounts(mergeCounts(input.summaries.map((item) => item.coveredByKinds)))}`);
  lines.push(`Uncovered messages: ${formatNumber(sum(input.summaries.map((item) => item.uncoveredMessages)))}`);
  lines.push(`Partial coverage messages: ${formatNumber(sum(input.summaries.map((item) => item.partialCoverageMessages)))}`);
  lines.push(`Operation source novelty/duplicate: ${formatNumber(sum(input.summaries.map((item) => item.operationNoveltyCount)))}/${formatNumber(sum(input.summaries.map((item) => item.operationDuplicateCount)))}`);
  lines.push(`Operation estimated source cost: ${formatNumber(sum(input.summaries.map((item) => item.operationEstimatedSourceCost)))}`);
  lines.push(`Operation high-value sources: ${formatNumber(sum(input.summaries.map((item) => item.operationHighValueSourceCount)))}`);
  lines.push("");

  lines.push("## Session Summary");
  lines.push("");
  lines.push("Session | Calls | Policies | Token Before | Token After | Expected Savings | Tool/Covered Tokens | Restored | Blocked | Canvas Calls");
  lines.push("--- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const [sessionId, items] of groupBy(input.summaries, (item) => item.sessionId)) {
    const policies = [...new Set(items.map((item) => item.policyMode))].join(", ");
    lines.push([
      sessionId,
      items.length,
      policies || "-",
      formatNumber(sum(items.map((item) => item.tokenBefore))),
      formatNumber(sum(items.map((item) => item.tokenAfter))),
      formatNumber(sum(items.map((item) => item.expectedSavings))),
      formatNumber(sum(items.map((item) => item.coveredDroppedTokens))),
      formatNumber(sum(items.map((item) => item.restoredCount))),
      formatNumber(sum(items.map((item) => item.blockedCount))),
      items.filter((item) => item.activeCanvas).length,
    ].join(" | "));
  }
  lines.push("");

  lines.push("## Highest Risk Calls");
  lines.push("");
  lines.push("Prompt Call | Policy | Before | After | Injected | Restored | Blocked | Unsafe | Dir");
  lines.push("--- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---");
  for (const item of [...input.summaries]
    .sort((left, right) =>
      (right.blockedCount + right.unsafeDropCount + right.restoredCount)
      - (left.blockedCount + left.unsafeDropCount + left.restoredCount)
      || right.tokenBefore - left.tokenBefore)
    .slice(0, 20)) {
    lines.push([
      item.promptCallId,
      item.policyMode,
      formatNumber(item.tokenBefore),
      formatNumber(item.tokenAfter),
      formatNumber(item.injectedTokens),
      formatNumber(item.restoredCount),
      formatNumber(item.blockedCount),
      formatNumber(item.unsafeDropCount),
      item.dir,
    ].join(" | "));
  }

  return lines.join("\n");
}

function groupBy<T>(items: T[], keyFn: (item: T) => string): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFn(item) || "unknown";
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function countCoverageKinds(coverage: NonNullable<PromptPlanArtifact["promptAssemblyPlan"]>["coverage"]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of coverage ?? []) {
    for (const source of item.coveredBy ?? []) {
      const kind = source.kind ?? "unknown";
      result[kind] = (result[kind] ?? 0) + 1;
    }
  }
  return result;
}

function mergeCounts(values: Array<Record<string, number>>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const counts of values) {
    for (const [key, value] of Object.entries(counts)) {
      result[key] = (result[key] ?? 0) + value;
    }
  }
  return result;
}

function formatCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort((left, right) => right[1] - left[1]);
  return entries.length ? entries.map(([key, value]) => `${key}:${value}`).join(", ") : "n/a";
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
}

function avg(values: number[]): number {
  const finite = values.filter((value) => Number.isFinite(value));
  return finite.length ? sum(finite) / finite.length : 0;
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString("en-US") : "-";
}

function formatDecimal(value: number): string {
  return Number.isFinite(value) ? value.toFixed(3) : "-";
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "unknown";
}

function parseArgs(argv: string[]): Record<string, string | undefined> {
  const parsed: Record<string, string | undefined> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      continue;
    }
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) {
      parsed[key] = "true";
      continue;
    }
    parsed[key] = next;
    index += 1;
  }
  return parsed;
}

function readListArg(value: string | undefined): string[] {
  return value
    ? value.split(",").map((item) => item.trim()).filter(Boolean)
    : [];
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return Boolean(entry && import.meta.url === pathToFileURL(resolve(entry)).href);
}
