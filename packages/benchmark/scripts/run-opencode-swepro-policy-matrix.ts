import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runOpenCodeSweProAB, type OpenCodeSweInstance, type OpenCodeSweProRunResult } from "../src/runner/opencode-swepro-ab";
import { readPolicyProfiles, type PolicyProfile } from "./opencode-swepro-policy-profiles";

interface ProfileComparison {
  instanceId: string;
  iteration: number;
  profile: string;
  nativeResolved?: boolean;
  profileResolved: boolean;
  nativePatchBytes?: number;
  profilePatchBytes?: number;
  nativeTokens?: number;
  profileTokens?: number;
  tokenDelta?: number;
  tokenDeltaPercent?: number;
  status: "patch-win" | "patch-loss" | "win" | "loss" | "token-win" | "token-regression" | "neutral" | "no-patch" | "no-native-baseline";
}

interface ProfileRecommendation {
  instanceId: string;
  iteration: number;
  recommendedProfile: string;
  reason: string;
}

const args = parseArgs(process.argv.slice(2));
const benchmarkRunId = args["benchmark-run-id"] ?? `opencode-swepro-policy-matrix-${Date.now()}`;
const sweCommand = args["swe-command"];
if (!sweCommand) {
  throw new Error("Missing --swe-command. Example: --swe-command \"npx tsx packages/benchmark/scripts/run-swepro-opencode-instance.ts --instance-id {instanceId}\"");
}

const instances = await readInstances(args);
const limit = readNumberArg(args.limit);
const selectedInstances = typeof limit === "number" ? instances.slice(0, limit) : instances;
if (selectedInstances.length === 0) {
  throw new Error("No SWE instances were provided. Use --instances <jsonl> or --instance <id>.");
}

const profiles = readPolicyProfiles(args.profiles);
const resultsDir = resolve(args["results-dir"] ?? "results", benchmarkRunId);
await mkdir(resultsDir, { recursive: true });

const profileOutputs = [];
for (const profile of profiles) {
  const profileRunId = `${benchmarkRunId}-${profile.name}`;
  const profileSweCommand = args["isolate-workspaces"] === "false"
    ? sweCommand
    : isolateSweCommandPaths(sweCommand);
  const output = await runOpenCodeSweProAB({
    benchmarkRunId: profileRunId,
    instances: selectedInstances,
    sweCommand: profileSweCommand,
    variants: profile.variants,
    repeatCount: readNumberArg(args.repeat) ?? 1,
    timeoutMs: readNumberArg(args["timeout-ms"]) ?? 30 * 60_000,
    resultsDir: resolve(resultsDir, profile.name),
    pluginPath: args["plugin-path"],
    contextMode: profile.contextMode ?? (args["context-mode"] === "inject" ? "inject" : "replace"),
    replaceBehavior: profile.replaceBehavior,
    daemonEnv: profile.daemonEnv,
    extraEnv: profile.daemonEnv,
    usageProxy: args["usage-proxy"] !== "false",
    targetBaseUrl: args["target-base-url"],
  });
  profileOutputs.push({ profile, output });
}

const comparisons = await buildProfileComparisons(profileOutputs);
const recommendations = buildProfileRecommendations(comparisons);
const report = {
  benchmarkRunId,
  profiles: profileOutputs.map(({ profile, output }) => ({
    profile,
    summary: output.summary,
    runs: output.runs,
  })),
  comparisons,
  recommendations,
};
const jsonPath = resolve(resultsDir, `${benchmarkRunId}.json`);
const markdownPath = resolve(resultsDir, `${benchmarkRunId}.md`);
const markdown = formatPolicyMatrixReport(profileOutputs, comparisons, recommendations);
await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
await writeFile(markdownPath, markdown, "utf8");
if (args["recommendation-output"]) {
  await writeFile(resolve(args["recommendation-output"]), formatRecommendationsJsonl(recommendations), "utf8");
}
process.stdout.write(`${markdown}\n\nSaved JSON report to ${jsonPath}\nSaved Markdown report to ${markdownPath}\n`);

async function readInstances(argsByName: Record<string, string | undefined>): Promise<OpenCodeSweInstance[]> {
  if (argsByName.instances) {
    const text = await readFile(resolve(argsByName.instances), "utf8");
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => normalizeInstance(JSON.parse(line)));
  }
  if (argsByName.instance) {
    return argsByName.instance
      .split(/\r?\n/)
      .map((id) => id.trim())
      .filter(Boolean)
      .map((id) => ({ id, cwd: argsByName.cwd }));
  }
  return [];
}

function normalizeInstance(value: unknown): OpenCodeSweInstance {
  if (typeof value === "string") {
    return { id: value };
  }
  if (!value || typeof value !== "object") {
    throw new Error(`Invalid instance record: ${JSON.stringify(value)}`);
  }
  const record = value as Record<string, unknown>;
  const id = firstString(record.id, record.instanceId, record.instance_id);
  if (!id) {
    throw new Error(`Instance record is missing id: ${JSON.stringify(value)}`);
  }
  const env = record.env && typeof record.env === "object"
    ? Object.fromEntries(
        Object.entries(record.env as Record<string, unknown>)
          .filter(([, child]) => typeof child === "string"),
      ) as Record<string, string>
    : undefined;
  return {
    id,
    cwd: firstString(record.cwd, record.repoDir, record.repo_dir),
    command: firstString(record.command, record.sweCommand, record.swe_command),
    env,
  };
}

function formatPolicyMatrixReport(
  profileOutputs: Array<{ profile: PolicyProfile; output: Awaited<ReturnType<typeof runOpenCodeSweProAB>> }>,
  comparisons: ProfileComparison[],
  recommendations: ProfileRecommendation[],
): string {
  const lines: string[] = [];
  lines.push("# OpenCode SWE-Pro Policy Matrix");
  lines.push("");
  lines.push("Profile | Variant | Runs | SWE Resolved | Median Total Tokens | Median LLM Calls | Median Tool Calls | Prompt Selections | Dropped Estimate | Replace Injected | System Injected | Inject Calls | Fuse Calls | ToolResultRefs | Modes | Interventions");
  lines.push("--- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---");
  for (const { profile, output } of profileOutputs) {
    for (const summary of output.summary.variants) {
      const platformRuns = output.runs.filter((run) => run.variant === "platform");
      const platformMetrics = mergePlatformMetrics(platformRuns.map((run) => run.platformMetrics));
      lines.push([
        profile.name,
        summary.variant,
        String(summary.runs),
        `${Math.round(summary.resolvedRate * 100)}%`,
        formatNullable(summary.medianTotalTokens),
        formatNullable(summary.medianLlmCalls),
        formatNullable(summary.medianToolCalls),
        formatNumber(platformMetrics.promptSelections),
        formatNumber(platformMetrics.droppedTokenEstimate),
        formatNumber(platformMetrics.injectedTokenEstimate),
        formatNumber(platformMetrics.injectSystemTokenEstimate),
        formatNumber(platformMetrics.injectTriggeredCalls),
        formatNumber(platformMetrics.injectFuseCalls),
        formatNumber(platformMetrics.toolResultRefs),
        formatCounts(platformMetrics.loadingPolicyModes),
        formatCounts(platformMetrics.interventionActions),
      ].join(" | "));
    }
  }
  lines.push("");
  if (comparisons.length) {
    lines.push("## Native Baseline Comparisons");
    lines.push("");
    lines.push("Instance | Iteration | Profile | Status | Native Resolved | Profile Resolved | Patch Bytes | Native Tokens | Profile Tokens | Delta %");
    lines.push("--- | ---: | --- | --- | --- | --- | ---: | ---: | ---: | ---:");
    for (const item of comparisons) {
      lines.push([
        item.instanceId,
        String(item.iteration),
        item.profile,
        item.status,
        item.nativeResolved === undefined ? "n/a" : item.nativeResolved ? "Y" : "N",
        item.profileResolved ? "Y" : "N",
        `${formatOptionalNumber(item.nativePatchBytes)}/${formatOptionalNumber(item.profilePatchBytes)}`,
        formatOptionalNumber(item.nativeTokens),
        formatOptionalNumber(item.profileTokens),
        formatOptionalPercent(item.tokenDeltaPercent),
      ].join(" | "));
    }
    lines.push("");
  }
  if (recommendations.length) {
    lines.push("## Per-Instance Recommendations");
    lines.push("");
    lines.push("Instance | Iteration | Recommended Profile | Reason");
    lines.push("--- | ---: | --- | ---");
    for (const item of recommendations) {
      lines.push([
        item.instanceId,
        String(item.iteration),
        item.recommendedProfile,
        item.reason,
      ].join(" | "));
    }
    lines.push("");
  }
  lines.push("Tip: run `npm run benchmark:opencode:swepro-analyze -- --input <results-dir>` after the matrix completes to inspect prompt artifacts and tuning hints.");
  return lines.join("\n");
}

async function buildProfileComparisons(profileOutputs: Array<{ profile: PolicyProfile; output: Awaited<ReturnType<typeof runOpenCodeSweProAB>> }>): Promise<ProfileComparison[]> {
  const nativeRuns = new Map<string, OpenCodeSweProRunResult>();
  for (const { profile, output } of profileOutputs) {
    if (profile.name !== "native") {
      continue;
    }
    for (const run of output.runs.filter((candidate) => candidate.variant === "native")) {
      nativeRuns.set(comparisonKey(run), run);
    }
  }
  const comparisons: ProfileComparison[] = [];
  for (const { profile, output } of profileOutputs) {
    if (profile.name === "native") {
      continue;
    }
    for (const run of output.runs.filter((candidate) => candidate.variant === "platform")) {
      const native = nativeRuns.get(comparisonKey(run));
      const nativeTokens = totalTokens(native);
      const profileTokens = totalTokens(run);
      const nativePatchBytes = normalizePatchBytes(native?.patchBytes) ?? await readPatchBytes(native?.stdoutPath);
      const profilePatchBytes = normalizePatchBytes(run.patchBytes) ?? await readPatchBytes(run.stdoutPath);
      const tokenDelta = nativeTokens !== undefined && profileTokens !== undefined ? profileTokens - nativeTokens : undefined;
      const tokenDeltaPercent = percentDelta(profileTokens, nativeTokens);
      comparisons.push({
        instanceId: run.instanceId,
        iteration: run.iteration,
        profile: profile.name,
        nativeResolved: native?.resolved,
        profileResolved: run.resolved,
        nativePatchBytes,
        profilePatchBytes,
        nativeTokens,
        profileTokens,
        tokenDelta,
        tokenDeltaPercent,
        status: classifyComparison(native, run, tokenDeltaPercent, nativePatchBytes, profilePatchBytes),
      });
    }
  }
  return comparisons.sort((left, right) =>
    left.instanceId.localeCompare(right.instanceId)
    || left.iteration - right.iteration
    || left.profile.localeCompare(right.profile)
  );
}

function buildProfileRecommendations(comparisons: ProfileComparison[]): ProfileRecommendation[] {
  const groups = new Map<string, ProfileComparison[]>();
  for (const item of comparisons) {
    const key = `${item.instanceId}:${item.iteration}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const result = [];
  for (const group of groups.values()) {
    const baseline = group.find((item) => item.nativePatchBytes !== undefined || item.nativeTokens !== undefined) ?? group[0];
    const nativeHasPatch = (baseline?.nativePatchBytes ?? 0) > 0;
    if (baseline && nativeHasPatch) {
      const eligibleProfiles = group.filter((item) =>
        hasPatch(item) && (item.tokenDeltaPercent === undefined || item.tokenDeltaPercent <= 5)
      );
      if (eligibleProfiles.length === 0) {
        result.push({
          instanceId: baseline.instanceId,
          iteration: baseline.iteration,
          recommendedProfile: "native",
          reason: `native generated patch (${formatOptionalNumber(baseline.nativePatchBytes)} bytes); platform profiles were token regressions`,
        });
        continue;
      }
      const bestProfile = [...eligibleProfiles].sort((left, right) =>
        (left.profileTokens ?? Number.POSITIVE_INFINITY) - (right.profileTokens ?? Number.POSITIVE_INFINITY)
        || (left.tokenDeltaPercent ?? Number.POSITIVE_INFINITY) - (right.tokenDeltaPercent ?? Number.POSITIVE_INFINITY)
        || left.profile.localeCompare(right.profile)
      )[0];
      if (bestProfile) {
        result.push({
          instanceId: bestProfile.instanceId,
          iteration: bestProfile.iteration,
          recommendedProfile: bestProfile.profile,
          reason: `generated patch (${formatOptionalNumber(bestProfile.profilePatchBytes)} bytes) with ${formatOptionalNumber(bestProfile.profileTokens)} tokens`,
        });
      }
      continue;
    }
    const patchCandidates = group.filter(hasPatch);
    if (patchCandidates.length === 0) {
      const first = group[0];
      if (first) {
        result.push({
          instanceId: first.instanceId,
          iteration: first.iteration,
          recommendedProfile: "no-patch",
          reason: "no profile generated a patch; do not treat token-only wins as SWE success",
        });
      }
      continue;
    }
    const sorted = [...patchCandidates].sort((left, right) =>
      Number(hasPatch(right)) - Number(hasPatch(left))
      || Number(right.profileResolved) - Number(left.profileResolved)
      || (left.profileTokens ?? Number.POSITIVE_INFINITY) - (right.profileTokens ?? Number.POSITIVE_INFINITY)
      || (left.tokenDeltaPercent ?? Number.POSITIVE_INFINITY) - (right.tokenDeltaPercent ?? Number.POSITIVE_INFINITY)
      || left.profile.localeCompare(right.profile)
    );
    const best = sorted[0];
    if (!best) {
      continue;
    }
    result.push({
      instanceId: best.instanceId,
      iteration: best.iteration,
      recommendedProfile: best.profile,
      reason: hasPatch(best)
        ? `generated patch (${formatOptionalNumber(best.profilePatchBytes)} bytes) with ${formatOptionalNumber(best.profileTokens)} tokens`
        : best.profileResolved
          ? `no patch generated; resolved command with ${formatOptionalNumber(best.profileTokens)} tokens`
          : `best unresolved profile by token estimate (${formatOptionalNumber(best.profileTokens)} tokens)`,
    });
  }
  return result.sort((left, right) => left.instanceId.localeCompare(right.instanceId) || left.iteration - right.iteration);
}

function formatRecommendationsJsonl(recommendations: ProfileRecommendation[]): string {
  return recommendations.map((item) => JSON.stringify({
    id: item.instanceId,
    instanceId: item.instanceId,
    iteration: item.iteration,
    recommendedProfile: item.recommendedProfile,
    reason: item.reason,
  })).join("\n") + (recommendations.length ? "\n" : "");
}

function classifyComparison(
  native: OpenCodeSweProRunResult | undefined,
  run: OpenCodeSweProRunResult,
  tokenDeltaPercent: number | undefined,
  nativePatchBytes: number | undefined,
  profilePatchBytes: number | undefined,
): ProfileComparison["status"] {
  if (!native) {
    return "no-native-baseline";
  }
  const nativeHasPatch = (nativePatchBytes ?? 0) > 0;
  const profileHasPatch = (profilePatchBytes ?? 0) > 0;
  if (nativeHasPatch && !profileHasPatch) {
    return "patch-loss";
  }
  if (!nativeHasPatch && profileHasPatch) {
    return "patch-win";
  }
  if (!nativeHasPatch && !profileHasPatch) {
    return "no-patch";
  }
  if (native.resolved && !run.resolved) {
    return "loss";
  }
  if (!native.resolved && run.resolved) {
    return "win";
  }
  if (tokenDeltaPercent !== undefined && tokenDeltaPercent < -5) {
    return "token-win";
  }
  if (tokenDeltaPercent !== undefined && tokenDeltaPercent > 5) {
    return "token-regression";
  }
  return "neutral";
}

function hasPatch(item: ProfileComparison): boolean {
  return (item.profilePatchBytes ?? 0) > 0;
}

function normalizePatchBytes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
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

function comparisonKey(run: OpenCodeSweProRunResult): string {
  return `${run.instanceId}:${run.iteration}`;
}

function totalTokens(run: OpenCodeSweProRunResult | undefined): number | undefined {
  if (!run || run.inputTokens === null || run.outputTokens === null) {
    return undefined;
  }
  return run.inputTokens + run.outputTokens;
}

function percentDelta(value: number | undefined, baseline: number | undefined): number | undefined {
  if (value === undefined || baseline === undefined || baseline === 0) {
    return undefined;
  }
  return ((value - baseline) / baseline) * 100;
}

function mergePlatformMetrics(metrics: Array<Record<string, unknown> | undefined>): {
  promptSelections: number;
  droppedTokenEstimate: number;
  injectedTokenEstimate: number;
  injectSystemTokenEstimate: number;
  injectSystemCalls: number;
  injectTriggeredCalls: number;
  injectFuseCalls: number;
  toolResultRefs: number;
  loadingPolicyModes: Record<string, number>;
  interventionActions: Record<string, number>;
} {
  const result = {
    promptSelections: 0,
    droppedTokenEstimate: 0,
    injectedTokenEstimate: 0,
    injectSystemTokenEstimate: 0,
    injectSystemCalls: 0,
    injectTriggeredCalls: 0,
    injectFuseCalls: 0,
    toolResultRefs: 0,
    loadingPolicyModes: {} as Record<string, number>,
    interventionActions: {} as Record<string, number>,
  };
  for (const metric of metrics) {
    result.promptSelections += readNumber(metric?.promptSelections);
    result.droppedTokenEstimate += readNumber(metric?.droppedTokenEstimate);
    result.injectedTokenEstimate += readNumber(metric?.injectedTokenEstimate);
    result.injectSystemTokenEstimate += readNumber(metric?.injectSystemTokenEstimate);
    result.injectSystemCalls += readNumber(metric?.injectSystemCalls);
    result.injectTriggeredCalls += readNumber(metric?.injectTriggeredCalls);
    result.injectFuseCalls += readNumber(metric?.injectFuseCalls);
    result.toolResultRefs += readNumber(metric?.toolResultRefs);
    for (const [key, value] of Object.entries((metric?.loadingPolicyModes ?? {}) as Record<string, unknown>)) {
      result.loadingPolicyModes[key] = (result.loadingPolicyModes[key] ?? 0) + readNumber(value);
    }
    for (const [key, value] of Object.entries((metric?.interventionActions ?? {}) as Record<string, unknown>)) {
      result.interventionActions[key] = (result.interventionActions[key] ?? 0) + readNumber(value);
    }
  }
  return result;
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
      result[key] = appendArgValue(key, result[key], next);
      index += 1;
    } else {
      result[key] = appendArgValue(key, result[key], "true");
    }
  }
  return result;
}

function appendArgValue(key: string, current: string | undefined, next: string): string {
  if (key !== "instance" || !current) {
    return next;
  }
  return `${current}\n${next}`;
}

function isolateSweCommandPaths(command: string): string {
  return command
    .replace(/(--workspace-root\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/g, (_match, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined) =>
      `${prefix}${quoteCommandValue(appendBenchmarkRunIdPlaceholder(doubleQuoted ?? singleQuoted ?? bare ?? ""))}`
    )
    .replace(/(--pred-root\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/g, (_match, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined) =>
      `${prefix}${quoteCommandValue(appendBenchmarkRunIdPlaceholder(doubleQuoted ?? singleQuoted ?? bare ?? ""))}`
    );
}

function appendBenchmarkRunIdPlaceholder(value: string): string {
  if (!value || /\{benchmarkRunId\}|\{profile\}/.test(value)) {
    return value;
  }
  const separator = /[\\/]$/.test(value) ? "" : value.includes("\\") ? "\\" : "/";
  return `${value}${separator}{benchmarkRunId}`;
}

function quoteCommandValue(value: string): string {
  if (!value) {
    return value;
  }
  return /[\s"]/u.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function readNumberArg(value: string | undefined): number | undefined {
  if (!value || !Number.isFinite(Number(value))) {
    return undefined;
  }
  return Number(value);
}

function readNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}

function formatNullable(value: number | null): string {
  if (value === null) {
    return "n/a";
  }
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function formatNumber(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function formatOptionalNumber(value: number | undefined): string {
  return value === undefined ? "n/a" : formatNumber(value);
}

function formatOptionalPercent(value: number | undefined): string {
  return value === undefined ? "n/a" : `${value.toFixed(1)}%`;
}

function formatCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort((left, right) => right[1] - left[1]);
  return entries.length ? entries.map(([key, value]) => `${key}:${value}`).join(", ") : "n/a";
}
