import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { selectAdaptiveEarlyProfile } from "../../client/src/internal/adaptive-profile-selector";
import { analyzePromptArtifacts, type PromptArtifactSummary } from "./analyze-opencode-prompt-artifacts";

interface ReplayRow {
  promptCallId: string;
  sessionId: string;
  policyMode: string;
  operationAction: string;
  replayProfile: string;
  tokenBefore: number;
  tokenAfter: number;
  injectedTokens: number;
  expectedSavings: number;
  plannedNetSavings: number;
  coverageRatio: number;
  coveredDroppedTokens: number;
  evidenceDensity: number;
  risk: number;
  reason: string;
  dir: string;
}

interface ReplaySummary {
  roots: string[];
  calls: number;
  profiles: Record<string, number>;
  originalPolicies: Record<string, number>;
  tokenBefore: number;
  tokenAfter: number;
  injectedTokens: number;
  expectedSavings: number;
  avoidedInjectedTokens: number;
  highRiskPlatformCalls: number;
  highRiskCallsPreservedNative: number;
  rows: ReplayRow[];
}

if (isMainModule()) {
  const args = parseArgs(process.argv.slice(2));
  const roots = readListArg(args.input ?? args.inputs ?? args.artifacts ?? args.dir);
  if (roots.length === 0) {
    throw new Error("Missing --input <prompt-artifact-dir-or-result-dir>. Pass comma-separated paths for multiple roots.");
  }

  const analysis = await analyzePromptArtifacts(roots);
  const replay = replayAdaptiveProfiles(analysis.roots, analysis.summaries);
  const markdown = formatMarkdown(replay);

  if (args.output) {
    await writeFile(resolve(args.output), markdown, "utf8");
  }
  if (args.json) {
    await writeFile(resolve(args.json), `${JSON.stringify(replay, null, 2)}\n`, "utf8");
  }
  process.stdout.write(`${markdown}\n`);
}

export function replayAdaptiveProfiles(roots: string[], summaries: PromptArtifactSummary[]): ReplaySummary {
  const rows = summaries.map(replaySummary);
  return {
    roots,
    calls: rows.length,
    profiles: countBy(rows, (row) => row.replayProfile),
    originalPolicies: countBy(rows, (row) => row.policyMode),
    tokenBefore: sum(rows.map((row) => row.tokenBefore)),
    tokenAfter: sum(rows.map((row) => row.tokenAfter)),
    injectedTokens: sum(rows.map((row) => row.injectedTokens)),
    expectedSavings: sum(rows.map((row) => row.expectedSavings)),
    avoidedInjectedTokens: sum(rows
      .filter((row) => row.replayProfile === "native-observe" || row.replayProfile === "drop-only" || row.replayProfile === "runtime-bypass")
      .map((row) => row.injectedTokens)),
    highRiskPlatformCalls: rows.filter(isHighRiskPlatformCall).length,
    highRiskCallsPreservedNative: rows.filter((row) =>
      isHighRiskPlatformCall(row)
      && (row.replayProfile === "native-observe" || row.replayProfile === "runtime-bypass")
    ).length,
    rows,
  };
}

function replaySummary(summary: PromptArtifactSummary): ReplayRow {
  const decision = selectAdaptiveEarlyProfile({
    replaceBehavior: summary.replaceBehavior,
    messageTokenEstimate: summary.tokenBefore,
    tokenBudget: 12_000,
    plannedNativeSavings: summary.droppedTokens,
    plannedNetSavings: summary.operationPlannedNetSavings || summary.expectedSavings,
    injectedTokenEstimate: summary.injectedTokens,
    coveredDroppedTokens: summary.coveredDroppedTokens,
    coverageRatio: summary.coverageRatio,
    evidenceDensity: summary.operationEvidenceDensity,
    unsafeDropCount: summary.unsafeDropCount,
    restoredCount: summary.restoredCount,
    blockedCount: summary.blockedCount,
    priorCallCount: undefined,
  });
  return {
    promptCallId: summary.promptCallId,
    sessionId: summary.sessionId,
    policyMode: summary.policyMode,
    operationAction: summary.operationAction,
    replayProfile: decision.profile,
    tokenBefore: summary.tokenBefore,
    tokenAfter: summary.tokenAfter,
    injectedTokens: summary.injectedTokens,
    expectedSavings: summary.expectedSavings,
    plannedNetSavings: summary.operationPlannedNetSavings,
    coverageRatio: summary.coverageRatio,
    coveredDroppedTokens: summary.coveredDroppedTokens,
    evidenceDensity: summary.operationEvidenceDensity,
    risk: summary.operationRisk,
    reason: decision.reason,
    dir: summary.dir,
  };
}

function isHighRiskPlatformCall(row: Pick<ReplayRow, "risk" | "injectedTokens" | "expectedSavings" | "operationAction">): boolean {
  return row.risk >= 0.55
    || row.expectedSavings <= 0
    || (row.injectedTokens > 0 && row.operationAction !== "replace-inject");
}

function formatMarkdown(summary: ReplaySummary): string {
  const lines: string[] = [];
  lines.push("# OpenCode Adaptive Profile Replay");
  lines.push("");
  lines.push(`Roots: ${summary.roots.length}`);
  for (const root of summary.roots) {
    lines.push(`- ${root}`);
  }
  lines.push("");
  lines.push("Metric | Value");
  lines.push("--- | ---:");
  lines.push(`Prompt calls | ${formatNumber(summary.calls)}`);
  lines.push(`Token before | ${formatNumber(summary.tokenBefore)}`);
  lines.push(`Original token after | ${formatNumber(summary.tokenAfter)}`);
  lines.push(`Original injected tokens | ${formatNumber(summary.injectedTokens)}`);
  lines.push(`Original expected savings | ${formatNumber(summary.expectedSavings)}`);
  lines.push(`Replay avoided injected tokens | ${formatNumber(summary.avoidedInjectedTokens)}`);
  lines.push(`High-risk platform calls | ${formatNumber(summary.highRiskPlatformCalls)}`);
  lines.push(`High-risk preserved native/runtime | ${formatNumber(summary.highRiskCallsPreservedNative)}`);
  lines.push("");
  lines.push("## Replay Profiles");
  lines.push("");
  lines.push("Profile | Calls");
  lines.push("--- | ---:");
  for (const [profile, count] of Object.entries(summary.profiles).sort((left, right) => right[1] - left[1])) {
    lines.push(`${profile} | ${formatNumber(count)}`);
  }
  lines.push("");
  lines.push("## Original Policies");
  lines.push("");
  lines.push("Policy | Calls");
  lines.push("--- | ---:");
  for (const [profile, count] of Object.entries(summary.originalPolicies).sort((left, right) => right[1] - left[1])) {
    lines.push(`${profile} | ${formatNumber(count)}`);
  }
  lines.push("");
  lines.push("## Highest Risk Replay Calls");
  lines.push("");
  lines.push("Prompt Call | Original | Replay | Before | After | Injected | Expected Savings | Risk | Reason");
  lines.push("--- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---");
  for (const row of [...summary.rows]
    .sort((left, right) => right.risk - left.risk || right.injectedTokens - left.injectedTokens || right.tokenBefore - left.tokenBefore)
    .slice(0, 20)) {
    lines.push([
      row.promptCallId,
      row.policyMode,
      row.replayProfile,
      formatNumber(row.tokenBefore),
      formatNumber(row.tokenAfter),
      formatNumber(row.injectedTokens),
      formatNumber(row.expectedSavings),
      row.risk.toFixed(3),
      row.reason,
    ].join(" | "));
  }
  return lines.join("\n");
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

function countBy<T>(items: T[], keyFn: (item: T) => string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const item of items) {
    const key = keyFn(item) || "unknown";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + (Number.isFinite(value) ? value : 0), 0);
}

function formatNumber(value: number): string {
  return Number.isFinite(value) ? Math.round(value).toLocaleString("en-US") : "-";
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  return Boolean(entry && import.meta.url === pathToFileURL(resolve(entry)).href);
}
