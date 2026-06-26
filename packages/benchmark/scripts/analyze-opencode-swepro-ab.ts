import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { analyzePromptArtifacts, type PromptArtifactSummary } from "./analyze-opencode-prompt-artifacts";

interface SweProABReport {
  benchmarkRunId?: string;
  runs?: SweProRun[];
  profiles?: SweProPolicyMatrixProfile[];
}

interface SweProPolicyMatrixProfile {
  profile?: {
    name?: string;
  };
  runs?: SweProRun[];
}

interface SweProRun {
  benchmarkRunId?: string;
  profileName?: string;
  instanceId?: string;
  iteration?: number;
  variant?: "native" | "platform";
  commandResolved?: boolean;
  patchBytes?: number | null;
  sweResolved?: boolean;
  resolved?: boolean;
  timedOut?: boolean;
  durationMs?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  llmCalls?: number | null;
  toolCalls?: number | null;
  platformMetrics?: PlatformMetrics;
  platformDaemonStateDir?: string;
  promptArtifactDir?: string;
  usageProxyMetrics?: {
    llmCalls?: number;
    inputTokens?: number;
    outputTokens?: number;
  };
  stdoutPath?: string;
}

interface EnrichedSweProRun extends SweProRun {
  patchBytes?: number;
  totalTokens?: number;
  outcome: "patch_generated" | "no_patch_success" | "env_or_prep_fail" | "command_failed";
}

interface PlatformMetrics {
  toolCalls?: number;
  promptSelections?: number;
  messageTokenEstimate?: number;
  selectedTokenEstimate?: number;
  injectedTokenEstimate?: number;
  droppedTokenEstimate?: number;
  injectSystemCalls?: number;
  injectTriggeredCalls?: number;
  injectEmptyCalls?: number;
  injectSystemTokenEstimate?: number;
  injectTriggerReasons?: Record<string, number>;
  injectEmptyReasons?: Record<string, number>;
  injectFuseCalls?: number;
  injectPolicies?: Record<string, number>;
  toolResultRefs?: number;
  offloadedToolResultTokens?: number;
  taskCanvases?: number;
  replaceStrategyModes?: Record<string, number>;
  loadingPolicyModes?: Record<string, number>;
  injectedContextModes?: Record<string, number>;
  replaceBehaviors?: Record<string, number>;
}

interface PairedRun {
  key: string;
  native?: EnrichedSweProRun;
  platform?: EnrichedSweProRun;
}

interface CaseCluster {
  name: string;
  pairs: PairedRun[];
  promptArtifacts: PromptArtifactSummary[];
}

interface RegressionCaseRecord {
  id: string;
  instanceId: string;
  benchmarkRunId?: string;
  iteration?: number;
  cwd?: string;
  tags: string[];
  reason: string;
  nativeResolved?: boolean;
  platformResolved?: boolean;
  nativeTokens?: number;
  platformTokens?: number;
  tokenDelta?: number;
  tokenDeltaPercent?: number;
  promptArtifactDir?: string;
  platformDaemonStateDir?: string;
}

const args = parseArgs(process.argv.slice(2));
const inputPaths = readListArg(args.input ?? args.inputs ?? args.results);
if (inputPaths.length === 0) {
  throw new Error("Missing --input <json-or-dir>. You can pass a comma-separated list of result files/directories.");
}

const files = (await Promise.all(inputPaths.map((input) => findJsonReports(resolve(input))))).flat();
const reports = await readReports(files);
const runs = await enrichRuns(reports.flatMap((report) => report.runs ?? []));
const paired = pairRuns(runs);
const promptArtifactInputs = await filterExistingPaths([
  ...readListArg(args.promptArtifacts ?? args["prompt-artifacts"] ?? args.promptArtifactDir),
  ...collectPromptArtifactInputs(reports),
]);
const promptArtifactAnalysis = promptArtifactInputs.length ? await analyzePromptArtifacts(promptArtifactInputs) : undefined;
const markdown = formatAnalysis({
  files,
  reportCount: reports.length,
  runs,
  paired,
  promptArtifactSummaries: promptArtifactAnalysis?.summaries ?? [],
});

if (args.output) {
  await writeFile(resolve(args.output), markdown, "utf8");
}
if (args["regression-output"]) {
  const regressionCases = buildRegressionSuite(paired);
  await writeFile(resolve(args["regression-output"]), formatRegressionJsonl(regressionCases), "utf8");
}
process.stdout.write(`${markdown}\n`);

async function findJsonReports(targetPath: string): Promise<string[]> {
  const info = await stat(targetPath);
  if (info.isFile()) {
    return targetPath.endsWith(".json") ? [targetPath] : [];
  }
  if (!info.isDirectory()) {
    return [];
  }
  const entries = await readdir(targetPath, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => {
    const child = resolve(targetPath, entry.name);
    if (entry.isDirectory()) {
      return findJsonReports(child);
    }
    return Promise.resolve(entry.name.endsWith(".json") ? [child] : []);
  }));
  return nested.flat();
}

async function readReports(files: string[]): Promise<SweProABReport[]> {
  const reports: SweProABReport[] = [];
  for (const file of files) {
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as SweProABReport;
      if (Array.isArray(parsed.runs)) {
        reports.push(parsed);
      } else if (Array.isArray(parsed.profiles)) {
        reports.push({
          benchmarkRunId: parsed.benchmarkRunId,
          runs: flattenPolicyMatrixRuns(parsed),
        });
      }
    } catch {
      // Ignore unrelated JSON artifacts in result directories.
    }
  }
  return reports;
}

function flattenPolicyMatrixRuns(report: SweProABReport): SweProRun[] {
  const profiles = report.profiles ?? [];
  const nativeProfileRuns = profiles
    .filter((entry) => entry.profile?.name === "native")
    .flatMap((entry) => entry.runs ?? [])
    .filter((run) => run.variant === "native");
  const nativeRuns = profiles
    .flatMap((entry) => entry.runs ?? [])
    .filter((run) => run.variant === "native");
  const platformProfiles = profiles.filter((entry) => (entry.runs ?? []).some((run) => run.variant === "platform"));
  if (platformProfiles.length === 0) {
    return nativeRuns.map((run) => ({
      ...run,
      profileName: "native",
      benchmarkRunId: report.benchmarkRunId ?? run.benchmarkRunId,
    }));
  }
  return [
    ...nativeProfileRuns.map((run) => ({
      ...run,
      profileName: "native",
      benchmarkRunId: report.benchmarkRunId ?? run.benchmarkRunId,
    })),
    ...platformProfiles.flatMap((entry) => {
      const profileName = entry.profile?.name ?? "platform";
      const groupId = [report.benchmarkRunId, profileName].filter(Boolean).join("-") || undefined;
      return [
        ...nativeRuns.map((run) => ({
          ...run,
          profileName,
          benchmarkRunId: groupId,
        })),
        ...(entry.runs ?? []).map((run) => ({
          ...run,
          profileName,
          benchmarkRunId: groupId,
        })),
      ];
    }),
  ];
}

async function enrichRuns(runs: SweProRun[]): Promise<EnrichedSweProRun[]> {
  return Promise.all(runs.map(async (run) => {
    const patchBytes = normalizePatchBytes(run.patchBytes) ?? await readPatchBytes(run.stdoutPath);
    const total = totalTokens(run);
    return {
      ...run,
      patchBytes,
      totalTokens: total,
      outcome: classifyOutcome(run, patchBytes, total),
    };
  }));
}

async function readPatchBytes(stdoutPath: string | undefined): Promise<number | undefined> {
  if (!stdoutPath) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(await readFile(stdoutPath, "utf8")) as { patchBytes?: unknown };
    return typeof parsed.patchBytes === "number" && Number.isFinite(parsed.patchBytes)
      ? parsed.patchBytes
      : undefined;
  } catch {
    return undefined;
  }
}

function classifyOutcome(
  run: SweProRun,
  patchBytes: number | undefined,
  total: number | undefined,
): EnrichedSweProRun["outcome"] {
  if ((patchBytes ?? 0) > 0) {
    return "patch_generated";
  }
  if (isCommandResolved(run)) {
    return "no_patch_success";
  }
  if ((total ?? 0) === 0) {
    return "env_or_prep_fail";
  }
  return "command_failed";
}

function pairRuns(runs: EnrichedSweProRun[]): PairedRun[] {
  const byKey = new Map<string, PairedRun>();
  for (const run of runs) {
    if (!run.instanceId || !run.variant) {
      continue;
    }
    const key = `${run.benchmarkRunId ?? "unknown"}:${run.instanceId}:${run.iteration ?? 1}`;
    const pair = byKey.get(key) ?? { key };
    pair[run.variant] = run;
    byKey.set(key, pair);
  }
  return [...byKey.values()];
}

function normalizePatchBytes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isCommandResolved(run: SweProRun): boolean {
  return run.commandResolved ?? run.resolved ?? false;
}

function isSweResolved(run: SweProRun | undefined): boolean {
  return run?.sweResolved ?? ((run?.patchBytes ?? 0) > 0) ?? false;
}

function dedupeRunsForSummary(runs: EnrichedSweProRun[]): EnrichedSweProRun[] {
  const seen = new Set<string>();
  const indexes = new Map<string, number>();
  const result: EnrichedSweProRun[] = [];
  for (const run of runs) {
    const key = summaryDedupeKey(run);
    if (seen.has(key)) {
      const existingIndex = indexes.get(key);
      const existing = existingIndex === undefined ? undefined : result[existingIndex];
      if (
        existing
        && run.variant === "native"
        && run.profileName === "native"
        && existing.profileName !== "native"
      ) {
        result[existingIndex] = run;
      }
      continue;
    }
    seen.add(key);
    indexes.set(key, result.length);
    result.push(run);
  }
  return result;
}

function summaryDedupeKey(run: EnrichedSweProRun): string {
  if (run.stdoutPath) {
    return `${run.variant}:${run.stdoutPath}`;
  }
  if (run.variant === "native" && run.instanceId) {
    return [
      "native-baseline",
      run.instanceId,
      run.iteration ?? 1,
      readNumber(run.inputTokens) ?? "na",
      readNumber(run.outputTokens) ?? "na",
      readNumber(run.llmCalls) ?? "na",
    ].join(":");
  }
  return `${run.variant}:${run.instanceId}:${run.iteration}:${run.benchmarkRunId}`;
}

function countPairingRows(runs: EnrichedSweProRun[]): number {
  const hasProfileNativeCopies = runs.some((run) => run.variant === "native" && run.profileName && run.profileName !== "native");
  if (!hasProfileNativeCopies) {
    return runs.length;
  }
  return runs.filter((run) => !(run.variant === "native" && run.profileName === "native")).length;
}

function groupRunsByProfile(runs: EnrichedSweProRun[]): Map<string, EnrichedSweProRun[]> {
  const groups = new Map<string, EnrichedSweProRun[]>();
  for (const run of runs) {
    const profile = run.profileName || run.variant || "unknown";
    groups.set(profile, [...(groups.get(profile) ?? []), run]);
  }
  return new Map([...groups.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

function groupRunsByVariant(runs: EnrichedSweProRun[]): Map<string, EnrichedSweProRun[]> {
  const groups = new Map<string, EnrichedSweProRun[]>();
  for (const run of runs) {
    const variant = run.variant || "unknown";
    groups.set(variant, [...(groups.get(variant) ?? []), run]);
  }
  return new Map([...groups.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

function mergePlatformMetricList(metrics: Array<PlatformMetrics | undefined>): PlatformMetrics {
  return {
    promptSelections: sum(metrics.map((item) => readNumber(item?.promptSelections))) ?? 0,
    messageTokenEstimate: sum(metrics.map((item) => readNumber(item?.messageTokenEstimate))) ?? 0,
    selectedTokenEstimate: sum(metrics.map((item) => readNumber(item?.selectedTokenEstimate))) ?? 0,
    injectedTokenEstimate: sum(metrics.map((item) => readNumber(item?.injectedTokenEstimate))) ?? 0,
    droppedTokenEstimate: sum(metrics.map((item) => readNumber(item?.droppedTokenEstimate))) ?? 0,
    injectSystemCalls: sum(metrics.map((item) => readNumber(item?.injectSystemCalls))) ?? 0,
    injectTriggeredCalls: sum(metrics.map((item) => readNumber(item?.injectTriggeredCalls))) ?? 0,
    injectEmptyCalls: sum(metrics.map((item) => readNumber(item?.injectEmptyCalls))) ?? 0,
    injectSystemTokenEstimate: sum(metrics.map((item) => readNumber(item?.injectSystemTokenEstimate))) ?? 0,
    injectFuseCalls: sum(metrics.map((item) => readNumber(item?.injectFuseCalls))) ?? 0,
    toolResultRefs: sum(metrics.map((item) => readNumber(item?.toolResultRefs))) ?? 0,
    offloadedToolResultTokens: sum(metrics.map((item) => readNumber(item?.offloadedToolResultTokens))) ?? 0,
    taskCanvases: sum(metrics.map((item) => readNumber(item?.taskCanvases))) ?? 0,
    replaceStrategyModes: mergeCounts(metrics.map((item) => item?.replaceStrategyModes)),
    loadingPolicyModes: mergeCounts(metrics.map((item) => item?.loadingPolicyModes)),
    injectedContextModes: mergeCounts(metrics.map((item) => item?.injectedContextModes)),
    replaceBehaviors: mergeCounts(metrics.map((item) => item?.replaceBehaviors)),
    injectTriggerReasons: mergeCounts(metrics.map((item) => item?.injectTriggerReasons)),
    injectEmptyReasons: mergeCounts(metrics.map((item) => item?.injectEmptyReasons)),
    injectPolicies: mergeCounts(metrics.map((item) => item?.injectPolicies)),
  };
}

function formatAnalysis(input: {
  files: string[];
  reportCount: number;
  runs: EnrichedSweProRun[];
  paired: PairedRun[];
  promptArtifactSummaries: PromptArtifactSummary[];
}): string {
  const lines: string[] = [];
  const summaryRuns = dedupeRunsForSummary(input.runs).filter((run) => run.variant === "native" || run.variant === "platform");
  const pairingRowCount = countPairingRows(input.runs);
  const nativeRuns = summaryRuns.filter((run) => run.variant === "native");
  const platformRuns = summaryRuns.filter((run) => run.variant === "platform");
  const completePairs = input.paired.filter((pair) => pair.native && pair.platform);
  const resolvedPairs = completePairs.filter((pair) => isSweResolved(pair.native) && isSweResolved(pair.platform));
  const validPatchPairs = completePairs.filter((pair) =>
    pair.native?.outcome === "patch_generated" && pair.platform?.outcome === "patch_generated"
  );
  const noPatchSuccessPairs = completePairs.filter((pair) =>
    pair.native?.outcome === "no_patch_success" && pair.platform?.outcome === "no_patch_success"
  );
  const clusters = buildCaseClusters({
    completePairs,
    promptArtifactSummaries: input.promptArtifactSummaries,
  });

  lines.push("# OpenCode SWE-Pro A/B Analysis");
  lines.push("");
  lines.push(`Reports: ${input.reportCount}`);
  lines.push(`JSON files scanned: ${input.files.length}`);
  lines.push(`Runs: ${summaryRuns.length} (${nativeRuns.length} native, ${platformRuns.length} platform; ${pairingRowCount} paired rows)`);
  lines.push(`Pairs: ${completePairs.length}, SWE-resolved pairs: ${resolvedPairs.length}, valid patch pairs: ${validPatchPairs.length}`);
  lines.push("");

  const profiles = groupRunsByProfile(summaryRuns);
  if (profiles.size > 1) {
    lines.push("## Profile Summary");
    lines.push("");
    lines.push("Profile | Variant | Runs | Command Resolved | SWE Resolved | Patch Generated | Total Tokens | Median Total | LLM Calls | Tool Calls | Prompt Selections | Replace Injected | System Injected | Inject Calls | ToolResultRefs | Modes");
    lines.push("--- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---");
    for (const [profile, subset] of profiles) {
      for (const [variant, variantRuns] of groupRunsByVariant(subset)) {
        const platformMetrics = mergePlatformMetricList(variantRuns.map((run) => run.platformMetrics));
        lines.push([
          profile,
          variant,
          variantRuns.length,
          variantRuns.filter(isCommandResolved).length,
          variantRuns.filter(isSweResolved).length,
          variantRuns.filter((run) => run.outcome === "patch_generated").length,
          formatNumber(sum(variantRuns.map(totalTokens))),
          formatNumber(median(variantRuns.map(totalTokens))),
          formatNumber(sum(variantRuns.map((run) => readNumber(run.llmCalls)))),
          formatNumber(sum(variantRuns.map((run) => readNumber(run.toolCalls)))),
          formatNumber(platformMetrics.promptSelections),
          formatNumber(platformMetrics.injectedTokenEstimate),
          formatNumber(platformMetrics.injectSystemTokenEstimate),
          formatNumber(platformMetrics.injectTriggeredCalls),
          formatNumber(platformMetrics.toolResultRefs),
          formatCounts(platformMetrics.loadingPolicyModes),
        ].join(" | "));
      }
    }
    lines.push("");
  }

  lines.push("## Variant Summary");
  lines.push("");
  lines.push("Variant | Runs | Command Resolved | SWE Resolved | Patch Generated | No-Patch Success | Env/Prep Fail | Total Tokens | Median Total | LLM Calls | Tool Calls | Duration");
  lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const [variant, subset] of [["native", nativeRuns], ["platform", platformRuns]] as const) {
    lines.push([
      variant,
      subset.length,
      subset.filter(isCommandResolved).length,
      subset.filter(isSweResolved).length,
      subset.filter((run) => run.outcome === "patch_generated").length,
      subset.filter((run) => run.outcome === "no_patch_success").length,
      subset.filter((run) => run.outcome === "env_or_prep_fail").length,
      formatNumber(sum(subset.map(totalTokens))),
      formatNumber(median(subset.map(totalTokens))),
      formatNumber(sum(subset.map((run) => readNumber(run.llmCalls)))),
      formatNumber(sum(subset.map((run) => readNumber(run.toolCalls)))),
      formatDuration(sum(subset.map((run) => readNumber(run.durationMs)))),
    ].join(" | "));
  }

  lines.push("");
  lines.push("## Outcome Summary");
  lines.push("");
  lines.push("Variant | Outcome | Runs | Total Tokens | Median Total | LLM Calls | Tool Calls | Duration");
  lines.push("--- | --- | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const [variant, subset] of [["native", nativeRuns], ["platform", platformRuns]] as const) {
    for (const outcome of ["patch_generated", "no_patch_success", "env_or_prep_fail", "command_failed"] as const) {
      const byOutcome = subset.filter((run) => run.outcome === outcome);
      lines.push([
        variant,
        outcome,
        byOutcome.length,
        formatNumber(sum(byOutcome.map(totalTokens))),
        formatNumber(median(byOutcome.map(totalTokens))),
        formatNumber(sum(byOutcome.map((run) => readNumber(run.llmCalls)))),
        formatNumber(sum(byOutcome.map((run) => readNumber(run.toolCalls)))),
        formatDuration(sum(byOutcome.map((run) => readNumber(run.durationMs)))),
      ].join(" | "));
    }
  }

  lines.push("");
  lines.push("## Paired Token Delta");
  lines.push("");
  lines.push("Scope | Pairs | Native Tokens | Platform Tokens | Delta | Delta % | Native LLM | Platform LLM | Native Time | Platform Time");
  lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  lines.push(formatPairSummary("all complete", completePairs));
  lines.push(formatPairSummary("both SWE resolved", resolvedPairs));
  lines.push(formatPairSummary("valid patch pairs", validPatchPairs));
  lines.push(formatPairSummary("no-patch success pairs", noPatchSuccessPairs));

  const profilePairs = groupPairsByPlatformProfile(completePairs);
  if (profilePairs.size > 1) {
    lines.push("");
    lines.push("## Paired Token Delta By Profile");
    lines.push("");
    lines.push("Profile | Scope | Pairs | Native Tokens | Platform Tokens | Delta | Delta % | Native LLM | Platform LLM | Native Time | Platform Time");
    lines.push("--- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
    for (const [profile, pairs] of profilePairs) {
      lines.push(formatProfilePairSummary(profile, "all complete", pairs));
      lines.push(formatProfilePairSummary(profile, "both SWE resolved", pairs.filter((pair) => isSweResolved(pair.native) && isSweResolved(pair.platform))));
      lines.push(formatProfilePairSummary(profile, "valid patch pairs", pairs.filter((pair) =>
        pair.native?.outcome === "patch_generated" && pair.platform?.outcome === "patch_generated"
      )));
    }
  }

  const platformPromptTotals = platformRuns.map((run) => run.platformMetrics).filter(Boolean) as PlatformMetrics[];
  if (platformPromptTotals.length) {
    lines.push("");
    lines.push("## Platform Context Diagnostics");
    lines.push("");
    lines.push(`Prompt selections: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.promptSelections))))}`);
    lines.push(`Runtime message estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.messageTokenEstimate))))}`);
    lines.push(`Selected runtime estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.selectedTokenEstimate))))}`);
    lines.push(`Dropped runtime estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.droppedTokenEstimate))))}`);
    lines.push(`Replace injected context estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.injectedTokenEstimate))))}`);
    lines.push(`System inject calls: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.injectSystemCalls))))}`);
    lines.push(`System inject triggered calls: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.injectTriggeredCalls))))}`);
    lines.push(`System inject empty calls: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.injectEmptyCalls))))}`);
    lines.push(`System inject fuse calls: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.injectFuseCalls))))}`);
    lines.push(`System injected context estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.injectSystemTokenEstimate))))}`);
    lines.push(`System inject policies: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.injectPolicies)))}`);
    lines.push(`System inject reasons: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.injectTriggerReasons)))}`);
    lines.push(`System inject empty reasons: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.injectEmptyReasons)))}`);
    lines.push(`ToolResultRefs: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.toolResultRefs))))}`);
    lines.push(`Offloaded tool result tokens: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.offloadedToolResultTokens))))}`);
    lines.push(`Task canvases: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.taskCanvases))))}`);
    lines.push(`Replace behaviors: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.replaceBehaviors)))}`);
    lines.push(`Loading policy modes: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.loadingPolicyModes)))}`);
    lines.push(`Replace strategy modes: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.replaceStrategyModes)))}`);
    lines.push(`Injected context modes: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.injectedContextModes)))}`);
  }

  if (input.promptArtifactSummaries.length) {
    lines.push("");
    lines.push("## Prompt Artifact Diagnostics");
    lines.push("");
    lines.push(`Prompt artifact calls: ${formatNumber(input.promptArtifactSummaries.length)}`);
    lines.push(`Prompt token before: ${formatNumber(sum(input.promptArtifactSummaries.map((item) => item.tokenBefore)))}`);
    lines.push(`Prompt token after: ${formatNumber(sum(input.promptArtifactSummaries.map((item) => item.tokenAfter)))}`);
    lines.push(`Prompt expected savings: ${formatNumber(sum(input.promptArtifactSummaries.map((item) => item.expectedSavings)))}`);
    lines.push(`Prompt injected tokens: ${formatNumber(sum(input.promptArtifactSummaries.map((item) => item.injectedTokens)))}`);
    lines.push(`Prompt dropped tokens: ${formatNumber(sum(input.promptArtifactSummaries.map((item) => item.droppedTokens)))}`);
    lines.push(`Prompt policy modes: ${formatCounts(countPromptModes(input.promptArtifactSummaries))}`);
    lines.push(`Coverage restored: ${formatNumber(sum(input.promptArtifactSummaries.map((item) => item.restoredCount)))}`);
    lines.push(`Coverage blocked: ${formatNumber(sum(input.promptArtifactSummaries.map((item) => item.blockedCount)))}`);
    lines.push(`Canvas calls: ${formatNumber(input.promptArtifactSummaries.filter((item) => item.activeCanvas).length)}`);
    lines.push("");
    lines.push("Prompt Call | Policy | Before | After | Expected Savings | Injected | Restored | Blocked | Canvas");
    lines.push("--- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---");
    for (const item of [...input.promptArtifactSummaries]
      .sort((left, right) =>
        (right.blockedCount + right.restoredCount + right.unsafeDropCount)
        - (left.blockedCount + left.restoredCount + left.unsafeDropCount)
        || right.tokenBefore - left.tokenBefore)
      .slice(0, readNumberArg(args.limit) ?? 100)) {
      lines.push([
        item.promptCallId,
        item.policyMode,
        formatNumber(item.tokenBefore),
        formatNumber(item.tokenAfter),
        formatNumber(item.expectedSavings),
        formatNumber(item.injectedTokens),
        formatNumber(item.restoredCount),
        formatNumber(item.blockedCount),
        item.activeCanvas ? "Y" : "N",
      ].join(" | "));
    }
  }

  if (clusters.length) {
    lines.push("");
    lines.push("## Case Cluster Diagnostics");
    lines.push("");
    lines.push("Cluster | Pairs | Native Tokens | Platform Tokens | Delta % | Platform SWE Resolved | Prompt Calls | Prompt Savings | Injected | Source Cost | Novel/Dup | Avg V/C | Restored | Blocked | Policy Modes");
    lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---");
    for (const cluster of clusters) {
      const nativeTokens = sum(cluster.pairs.map((pair) => totalTokens(pair.native)));
      const platformTokens = sum(cluster.pairs.map((pair) => totalTokens(pair.platform)));
      lines.push([
        cluster.name,
        cluster.pairs.length,
        formatNumber(nativeTokens),
        formatNumber(platformTokens),
        formatPercent(percentDelta(platformTokens, nativeTokens)),
        cluster.pairs.filter((pair) => isSweResolved(pair.platform)).length,
        cluster.promptArtifacts.length,
        formatNumber(sum(cluster.promptArtifacts.map((item) => item.expectedSavings))),
        formatNumber(sum(cluster.promptArtifacts.map((item) => item.injectedTokens))),
        formatNumber(sum(cluster.promptArtifacts.map((item) => item.operationEstimatedSourceCost))),
        `${formatNumber(sum(cluster.promptArtifacts.map((item) => item.operationNoveltyCount)))}/${formatNumber(sum(cluster.promptArtifacts.map((item) => item.operationDuplicateCount)))}`,
        formatDecimal(avg(cluster.promptArtifacts.map((item) => item.operationValueCostRatio))),
        formatNumber(sum(cluster.promptArtifacts.map((item) => item.restoredCount))),
        formatNumber(sum(cluster.promptArtifacts.map((item) => item.blockedCount))),
        formatCounts(countPromptModes(cluster.promptArtifacts)),
      ].join(" | "));
    }

    lines.push("");
    lines.push("## Policy Tuning Hints");
    lines.push("");
    for (const hint of buildPolicyTuningHints(clusters)) {
      lines.push(`- ${hint}`);
    }
  }

  lines.push("");
  lines.push("## Valid Patch Pairs");
  lines.push("");
  lines.push("Instance | Patch Bytes | Native Total | Platform Total | Delta % | Native LLM | Platform LLM | Platform Tools | Injected | Dropped | Modes");
  lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---");
  for (const pair of validPatchPairs.sort(comparePairsByDelta).slice(0, readNumberArg(args.limit) ?? 100)) {
    const nativeTotal = totalTokens(pair.native);
    const platformTotal = totalTokens(pair.platform);
    const deltaPercent = percentDelta(platformTotal, nativeTotal);
    const metrics = pair.platform?.platformMetrics;
    lines.push([
      shortenInstance(pair.platform?.instanceId ?? pair.native?.instanceId ?? pair.key),
      `${formatNumber(pair.native?.patchBytes)}/${formatNumber(pair.platform?.patchBytes)}`,
      formatNumber(nativeTotal),
      formatNumber(platformTotal),
      formatPercent(deltaPercent),
      formatNumber(readNumber(pair.native?.llmCalls)),
      formatNumber(readNumber(pair.platform?.llmCalls)),
      formatNumber(readNumber(pair.platform?.toolCalls)),
      formatNumber(readNumber(metrics?.injectedTokenEstimate)),
      formatNumber(readNumber(metrics?.droppedTokenEstimate)),
      formatCounts(metrics?.replaceStrategyModes),
    ].join(" | "));
  }

  lines.push("");
  lines.push("## Per Pair Diagnostics");
  lines.push("");
  lines.push("Instance | Outcome | Command Resolved | SWE Resolved | Patch Bytes | Native Total | Platform Total | Delta % | Native LLM | Platform LLM | Platform Tools | Injected | Modes");
  lines.push("--- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---");
  for (const pair of completePairs.sort(comparePairsByOutcomeThenDelta).slice(0, readNumberArg(args.limit) ?? 100)) {
    const nativeTotal = totalTokens(pair.native);
    const platformTotal = totalTokens(pair.platform);
    const metrics = pair.platform?.platformMetrics;
    lines.push([
      shortenInstance(pair.platform?.instanceId ?? pair.native?.instanceId ?? pair.key),
      `${pair.native?.outcome ?? "missing"}/${pair.platform?.outcome ?? "missing"}`,
      `${pair.native && isCommandResolved(pair.native) ? "Y" : "N"}/${pair.platform && isCommandResolved(pair.platform) ? "Y" : "N"}`,
      `${isSweResolved(pair.native) ? "Y" : "N"}/${isSweResolved(pair.platform) ? "Y" : "N"}`,
      `${formatNumber(pair.native?.patchBytes)}/${formatNumber(pair.platform?.patchBytes)}`,
      formatNumber(nativeTotal),
      formatNumber(platformTotal),
      formatPercent(percentDelta(platformTotal, nativeTotal)),
      formatNumber(readNumber(pair.native?.llmCalls)),
      formatNumber(readNumber(pair.platform?.llmCalls)),
      formatNumber(readNumber(pair.platform?.toolCalls)),
      formatNumber(readNumber(metrics?.injectedTokenEstimate)),
      formatCounts(metrics?.replaceStrategyModes),
    ].join(" | "));
  }

  return lines.join("\n");
}

function buildRegressionSuite(pairs: PairedRun[]): RegressionCaseRecord[] {
  const records: RegressionCaseRecord[] = [];
  const seen = new Set<string>();
  for (const pair of pairs) {
    if (!pair.native || !pair.platform || !pair.platform.instanceId) {
      continue;
    }
    const nativeTokens = totalTokens(pair.native);
    const platformTokens = totalTokens(pair.platform);
    const tokenDelta = nativeTokens !== undefined && platformTokens !== undefined ? platformTokens - nativeTokens : undefined;
    const tokenDeltaPercent = percentDelta(platformTokens, nativeTokens);
    const tags: string[] = [];
    const reasons: string[] = [];
    if (isSweResolved(pair.native) && !isSweResolved(pair.platform)) {
      tags.push("platform-success-loss");
      reasons.push("native generated a patch but platform did not");
    }
    if (tokenDeltaPercent !== undefined && tokenDeltaPercent > 5) {
      tags.push("platform-token-regression");
      reasons.push(`platform token usage increased by ${tokenDeltaPercent.toFixed(1)}%`);
    }
    if ((pair.platform.platformMetrics?.injectedTokenEstimate ?? 0) > (pair.platform.platformMetrics?.droppedTokenEstimate ?? 0)) {
      tags.push("injected-overhead");
      reasons.push("injected context estimate exceeded dropped native estimate");
    }
    if ((pair.platform.platformMetrics?.toolResultRefs ?? 0) === 0 && (pair.platform.toolCalls ?? 0) >= 8) {
      tags.push("missing-tool-offload");
      reasons.push("tool-heavy platform run produced no ToolResultRefs");
    }
    if (tags.length === 0) {
      continue;
    }
    const key = `${pair.platform.instanceId}:${pair.platform.iteration ?? 1}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    records.push({
      id: pair.platform.instanceId,
      instanceId: pair.platform.instanceId,
      benchmarkRunId: pair.platform.benchmarkRunId,
      iteration: pair.platform.iteration,
      cwd: pair.platform.cwd,
      tags,
      reason: reasons.join("; "),
      nativeResolved: isSweResolved(pair.native),
      platformResolved: isSweResolved(pair.platform),
      nativeTokens,
      platformTokens,
      tokenDelta,
      tokenDeltaPercent,
      promptArtifactDir: pair.platform.promptArtifactDir,
      platformDaemonStateDir: pair.platform.platformDaemonStateDir,
    });
  }
  return records.sort((left, right) =>
    Number(right.tags.includes("platform-success-loss")) - Number(left.tags.includes("platform-success-loss"))
    || (right.tokenDeltaPercent ?? 0) - (left.tokenDeltaPercent ?? 0)
    || left.instanceId.localeCompare(right.instanceId)
  );
}

function formatRegressionJsonl(records: RegressionCaseRecord[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : "");
}

function buildPolicyTuningHints(clusters: CaseCluster[]): string[] {
  const hints: string[] = [];
  const byName = new Map(clusters.map((cluster) => [cluster.name, cluster]));
  const tokenRegression = byName.get("platform-token-regression");
  const tokenWin = byName.get("platform-token-win");
  const successLoss = byName.get("platform-success-loss");
  const emergency = byName.get("emergency-compress");
  const shortEdit = byName.get("short-edit");
  const toolHeavy = byName.get("tool-heavy-exploration");
  const duplicateHeavy = clusters.find((cluster) =>
    (sum(cluster.promptArtifacts.map((item) => item.operationDuplicateCount)) ?? 0) >
    (sum(cluster.promptArtifacts.map((item) => item.operationNoveltyCount)) ?? 0)
  );

  if ((shortEdit?.pairs.length ?? 0) > 0) {
    const nativeTokens = sum(shortEdit?.pairs.map((pair) => totalTokens(pair.native)) ?? []);
    const platformTokens = sum(shortEdit?.pairs.map((pair) => totalTokens(pair.platform)) ?? []);
    const delta = percentDelta(platformTokens, nativeTokens);
    if (delta !== undefined && delta > 5) {
      hints.push("Short-edit cases show token overhead above 5%; lower minimal context budget or keep guarded replacement disabled for short early histories.");
    }
  }
  if ((tokenRegression?.pairs.length ?? 0) > 0) {
    hints.push("Platform token regressions exist; inspect prompt artifacts where injectedTokens exceed expectedSavings and add a stricter no-positive-savings gate for that cluster.");
  }
  if ((successLoss?.pairs.length ?? 0) > 0) {
    hints.push("Some native-success cases fail with platform context; review coverage restored/blocked rows before enabling guarded replacement for those case classes.");
  }
  if ((toolHeavy?.pairs.length ?? 0) > 0 && (tokenWin?.pairs.length ?? 0) === 0) {
    hints.push("Tool-heavy cases are present but no platform token wins were observed; lower ToolResultRef offload threshold or improve deterministic tool summaries.");
  }
  if (duplicateHeavy) {
    hints.push(`Cluster ${duplicateHeavy.name} has more duplicate than novel selected sources; tighten repeated-source injection suppression or prefer canvas-only for that class.`);
  }
  if ((emergency?.promptArtifacts.length ?? 0) > 0) {
    const blocked = sum(emergency?.promptArtifacts.map((item) => item.blockedCount) ?? []) ?? 0;
    if (blocked > 0) {
      hints.push("Emergency compression is blocking unsafe restores; prefer increasing runtime token budget before increasing injected context budget.");
    }
  }
  if (hints.length === 0) {
    hints.push("No obvious heuristic adjustment from this report; keep current policy and expand the case subset.");
  }
  return hints;
}

function collectPromptArtifactInputs(reports: SweProABReport[]): string[] {
  const result = new Set<string>();
  for (const report of reports) {
    for (const run of report.runs ?? []) {
      if (run.variant !== "platform") {
        continue;
      }
      if (run.promptArtifactDir) {
        result.add(resolve(run.promptArtifactDir));
      } else if (run.platformDaemonStateDir) {
        result.add(resolve(run.platformDaemonStateDir, "prompt-artifacts"));
      }
    }
  }
  return [...result];
}

async function filterExistingPaths(paths: string[]): Promise<string[]> {
  const unique = [...new Set(paths.map((item) => resolve(item)))];
  const existing: string[] = [];
  for (const item of unique) {
    try {
      await stat(item);
      existing.push(item);
    } catch {
      // Older reports may point at cleaned-up daemon temp dirs.
    }
  }
  return existing;
}

function buildCaseClusters(input: {
  completePairs: PairedRun[];
  promptArtifactSummaries: PromptArtifactSummary[];
}): CaseCluster[] {
  const pairs = input.completePairs;
  const prompts = input.promptArtifactSummaries;
  const clusters: CaseCluster[] = [];
  const add = (name: string, pairFilter: (pair: PairedRun) => boolean, promptFilter: (prompt: PromptArtifactSummary) => boolean = () => false) => {
    const clusterPairs = pairs.filter(pairFilter);
    const clusterPrompts = prompts.filter(promptFilter);
    if (clusterPairs.length || clusterPrompts.length) {
      clusters.push({ name, pairs: clusterPairs, promptArtifacts: clusterPrompts });
    }
  };

  add(
    "short-edit",
    (pair) => readNumber(pair.platform?.toolCalls) <= 3 && readNumber(pair.platform?.llmCalls) <= 3,
    (prompt) => prompt.tokenBefore <= 600 && prompt.injectedTokens <= 250,
  );
  add(
    "tool-heavy-exploration",
    (pair) => readNumber(pair.platform?.toolCalls) >= 10,
    (prompt) => prompt.policyMode === "replace-covered" || prompt.coveredDroppedTokens >= 500,
  );
  add(
    "failure-repair",
    (pair) => pair.platform?.outcome === "patch_generated" || isSweResolved(pair.platform),
    (prompt) => prompt.policyMode === "finish" || prompt.blockedCount > 0 || prompt.restoredCount > 0,
  );
  add(
    "emergency-compress",
    () => false,
    (prompt) => prompt.policyMode === "emergency-compress",
  );
  add(
    "platform-token-win",
    (pair) => {
      const native = totalTokens(pair.native);
      const platform = totalTokens(pair.platform);
      return native !== undefined && platform !== undefined && platform < native;
    },
  );
  add(
    "platform-token-regression",
    (pair) => {
      const native = totalTokens(pair.native);
      const platform = totalTokens(pair.platform);
      return native !== undefined && platform !== undefined && platform > native;
    },
    (prompt) => prompt.injectedTokens > prompt.expectedSavings,
  );
  add(
    "platform-success-loss",
    (pair) => isSweResolved(pair.native) && !isSweResolved(pair.platform),
  );
  add(
    "platform-success-gain",
    (pair) => !isSweResolved(pair.native) && isSweResolved(pair.platform),
  );

  return clusters;
}

function countPromptModes(items: PromptArtifactSummary[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const item of items) {
    result[item.policyMode] = (result[item.policyMode] ?? 0) + 1;
  }
  return result;
}

function formatPairSummary(label: string, pairs: PairedRun[]): string {
  const nativeTokens = sum(pairs.map((pair) => totalTokens(pair.native)));
  const platformTokens = sum(pairs.map((pair) => totalTokens(pair.platform)));
  const nativeLlm = sum(pairs.map((pair) => readNumber(pair.native?.llmCalls)));
  const platformLlm = sum(pairs.map((pair) => readNumber(pair.platform?.llmCalls)));
  const nativeMs = sum(pairs.map((pair) => readNumber(pair.native?.durationMs)));
  const platformMs = sum(pairs.map((pair) => readNumber(pair.platform?.durationMs)));
  return [
    label,
    pairs.length,
    formatNumber(nativeTokens),
    formatNumber(platformTokens),
    formatNumber(platformTokens - nativeTokens),
    formatPercent(percentDelta(platformTokens, nativeTokens)),
    formatNumber(nativeLlm),
    formatNumber(platformLlm),
    formatDuration(nativeMs),
    formatDuration(platformMs),
  ].join(" | ");
}

function groupPairsByPlatformProfile(pairs: PairedRun[]): Map<string, PairedRun[]> {
  const groups = new Map<string, PairedRun[]>();
  for (const pair of pairs) {
    const profile = pair.platform?.profileName ?? "platform";
    groups.set(profile, [...(groups.get(profile) ?? []), pair]);
  }
  return new Map([...groups.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

function formatProfilePairSummary(profile: string, label: string, pairs: PairedRun[]): string {
  return [profile, formatPairSummary(label, pairs)].join(" | ");
}

function comparePairsByDelta(left: PairedRun, right: PairedRun): number {
  return percentDelta(totalTokens(left.platform), totalTokens(left.native))
    - percentDelta(totalTokens(right.platform), totalTokens(right.native));
}

function comparePairsByOutcomeThenDelta(left: PairedRun, right: PairedRun): number {
  return outcomeRank(left) - outcomeRank(right) || comparePairsByDelta(left, right);
}

function outcomeRank(pair: PairedRun): number {
  if (pair.native?.outcome === "patch_generated" && pair.platform?.outcome === "patch_generated") {
    return 0;
  }
  if (pair.native?.outcome === "no_patch_success" && pair.platform?.outcome === "no_patch_success") {
    return 1;
  }
  if (pair.native?.outcome === "env_or_prep_fail" || pair.platform?.outcome === "env_or_prep_fail") {
    return 3;
  }
  return 2;
}

function totalTokens(run: SweProRun | undefined): number | undefined {
  const inputTokens = readNumber(run?.inputTokens);
  const outputTokens = readNumber(run?.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) {
    return undefined;
  }
  return inputTokens + outputTokens;
}

function percentDelta(value: number | undefined, baseline: number | undefined): number | undefined {
  if (value === undefined || baseline === undefined || baseline === 0) {
    return undefined;
  }
  return ((value - baseline) / baseline) * 100;
}

function sum(values: Array<number | undefined>): number | undefined {
  const present = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return present.length ? present.reduce((total, value) => total + value, 0) : undefined;
}

function median(values: Array<number | undefined>): number | undefined {
  const present = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value)).sort((left, right) => left - right);
  if (!present.length) {
    return undefined;
  }
  const middle = Math.floor(present.length / 2);
  return present.length % 2 === 0 ? ((present[middle - 1] ?? 0) + (present[middle] ?? 0)) / 2 : present[middle];
}

function avg(values: Array<number | undefined>): number | undefined {
  const present = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return present.length ? present.reduce((total, value) => total + value, 0) / present.length : undefined;
}

function mergeCounts(values: Array<Record<string, number> | undefined>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const counts of values) {
    for (const [key, value] of Object.entries(counts ?? {})) {
      result[key] = (result[key] ?? 0) + value;
    }
  }
  return result;
}

function formatCounts(counts: Record<string, number> | undefined): string {
  const entries = Object.entries(counts ?? {}).sort((left, right) => right[1] - left[1]);
  return entries.length ? entries.map(([key, value]) => `${key}:${value}`).join(", ") : "n/a";
}

function shortenInstance(value: string): string {
  return value.replace(/^instance_/, "").slice(0, 72);
}

function formatNumber(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) {
    return "n/a";
  }
  return Math.round(value).toLocaleString("en-US");
}

function formatPercent(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? "n/a" : `${value.toFixed(1)}%`;
}

function formatDecimal(value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? "n/a" : value.toFixed(3);
}

function formatDuration(value: number | undefined): string {
  return value === undefined ? "n/a" : `${(value / 1000).toFixed(1)}s`;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readNumberArg(value: string | undefined): number | undefined {
  return value && Number.isFinite(Number(value)) ? Number(value) : undefined;
}

function readListArg(value: string | undefined): string[] {
  return value?.split(",").map((item) => item.trim()).filter(Boolean) ?? [];
}

function parseArgs(argv: string[]): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (!arg.startsWith("--")) {
      continue;
    }
    const inline = arg.match(/^--([^=]+)=(.*)$/);
    if (inline) {
      result[inline[1] ?? ""] = inline[2] ?? "";
      continue;
    }
    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      result[key] = next;
      index += 1;
    } else {
      result[key] = "true";
    }
  }
  return result;
}
