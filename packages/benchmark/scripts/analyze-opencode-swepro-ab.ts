import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

interface SweProABReport {
  benchmarkRunId?: string;
  runs?: SweProRun[];
}

interface SweProRun {
  benchmarkRunId?: string;
  instanceId?: string;
  iteration?: number;
  variant?: "native" | "platform";
  resolved?: boolean;
  timedOut?: boolean;
  durationMs?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  llmCalls?: number | null;
  toolCalls?: number | null;
  platformMetrics?: PlatformMetrics;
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
  replaceStrategyModes?: Record<string, number>;
  injectedContextModes?: Record<string, number>;
}

interface PairedRun {
  key: string;
  native?: EnrichedSweProRun;
  platform?: EnrichedSweProRun;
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
const markdown = formatAnalysis({
  files,
  reportCount: reports.length,
  runs,
  paired,
});

if (args.output) {
  await writeFile(resolve(args.output), markdown, "utf8");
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
      }
    } catch {
      // Ignore unrelated JSON artifacts in result directories.
    }
  }
  return reports;
}

async function enrichRuns(runs: SweProRun[]): Promise<EnrichedSweProRun[]> {
  return Promise.all(runs.map(async (run) => {
    const patchBytes = await readPatchBytes(run.stdoutPath);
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
  if (run.resolved) {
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

function formatAnalysis(input: {
  files: string[];
  reportCount: number;
  runs: EnrichedSweProRun[];
  paired: PairedRun[];
}): string {
  const lines: string[] = [];
  const nativeRuns = input.runs.filter((run) => run.variant === "native");
  const platformRuns = input.runs.filter((run) => run.variant === "platform");
  const completePairs = input.paired.filter((pair) => pair.native && pair.platform);
  const resolvedPairs = completePairs.filter((pair) => pair.native?.resolved && pair.platform?.resolved);
  const validPatchPairs = completePairs.filter((pair) =>
    pair.native?.outcome === "patch_generated" && pair.platform?.outcome === "patch_generated"
  );
  const noPatchSuccessPairs = completePairs.filter((pair) =>
    pair.native?.outcome === "no_patch_success" && pair.platform?.outcome === "no_patch_success"
  );

  lines.push("# OpenCode SWE-Pro A/B Analysis");
  lines.push("");
  lines.push(`Reports: ${input.reportCount}`);
  lines.push(`JSON files scanned: ${input.files.length}`);
  lines.push(`Runs: ${input.runs.length} (${nativeRuns.length} native, ${platformRuns.length} platform)`);
  lines.push(`Pairs: ${completePairs.length}, resolved pairs: ${resolvedPairs.length}, valid patch pairs: ${validPatchPairs.length}`);
  lines.push("");

  lines.push("## Variant Summary");
  lines.push("");
  lines.push("Variant | Runs | Command Resolved | Patch Generated | No-Patch Success | Env/Prep Fail | Total Tokens | Median Total | LLM Calls | Tool Calls | Duration");
  lines.push("--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const [variant, subset] of [["native", nativeRuns], ["platform", platformRuns]] as const) {
    lines.push([
      variant,
      subset.length,
      subset.filter((run) => run.resolved).length,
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
  lines.push(formatPairSummary("both resolved", resolvedPairs));
  lines.push(formatPairSummary("valid patch pairs", validPatchPairs));
  lines.push(formatPairSummary("no-patch success pairs", noPatchSuccessPairs));

  const platformPromptTotals = platformRuns.map((run) => run.platformMetrics).filter(Boolean) as PlatformMetrics[];
  if (platformPromptTotals.length) {
    lines.push("");
    lines.push("## Platform Context Diagnostics");
    lines.push("");
    lines.push(`Prompt selections: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.promptSelections))))}`);
    lines.push(`Runtime message estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.messageTokenEstimate))))}`);
    lines.push(`Selected runtime estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.selectedTokenEstimate))))}`);
    lines.push(`Dropped runtime estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.droppedTokenEstimate))))}`);
    lines.push(`Injected context estimate: ${formatNumber(sum(platformPromptTotals.map((item) => readNumber(item.injectedTokenEstimate))))}`);
    lines.push(`Replace strategy modes: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.replaceStrategyModes)))}`);
    lines.push(`Injected context modes: ${formatCounts(mergeCounts(platformPromptTotals.map((item) => item.injectedContextModes)))}`);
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
  lines.push("Instance | Outcome | Resolved | Patch Bytes | Native Total | Platform Total | Delta % | Native LLM | Platform LLM | Platform Tools | Injected | Modes");
  lines.push("--- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---");
  for (const pair of completePairs.sort(comparePairsByOutcomeThenDelta).slice(0, readNumberArg(args.limit) ?? 100)) {
    const nativeTotal = totalTokens(pair.native);
    const platformTotal = totalTokens(pair.platform);
    const metrics = pair.platform?.platformMetrics;
    lines.push([
      shortenInstance(pair.platform?.instanceId ?? pair.native?.instanceId ?? pair.key),
      `${pair.native?.outcome ?? "missing"}/${pair.platform?.outcome ?? "missing"}`,
      `${pair.native?.resolved ? "Y" : "N"}/${pair.platform?.resolved ? "Y" : "N"}`,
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
