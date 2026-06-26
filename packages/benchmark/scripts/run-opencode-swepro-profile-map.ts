import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runOpenCodeSweProAB, type OpenCodeSweInstance } from "../src/runner/opencode-swepro-ab";
import { builtInPolicyProfile, SUPPORTED_POLICY_PROFILE_NAMES, type PolicyProfile } from "./opencode-swepro-policy-profiles";

interface ProfileRecommendation {
  id?: string;
  instanceId?: string;
  cwd?: string;
  command?: string;
  env?: Record<string, string>;
  recommendedProfile?: string;
  profile?: string;
  reason?: string;
}

const args = parseArgs(process.argv.slice(2));
const benchmarkRunId = args["benchmark-run-id"] ?? `opencode-swepro-profile-map-${Date.now()}`;
const sweCommand = args["swe-command"];
if (!sweCommand) {
  throw new Error("Missing --swe-command. Example: --swe-command \"npx tsx packages/benchmark/scripts/run-swepro-opencode-instance.ts --instance-id {instanceId}\"");
}
if (!args["profile-map"]) {
  throw new Error("Missing --profile-map <recommendations.jsonl>.");
}

const profileMap = await readProfileMap(args["profile-map"]);
const instanceMetadata = args.instances ? await readInstances(args.instances) : new Map<string, OpenCodeSweInstance>();
const grouped = groupRecommendations(profileMap, instanceMetadata);
if (grouped.size === 0) {
  throw new Error("Profile map did not contain any runnable recommendations.");
}

const resultsDir = resolve(args["results-dir"] ?? "results", benchmarkRunId);
await mkdir(resultsDir, { recursive: true });
const outputs = [];
for (const [profileName, instances] of grouped) {
  const profile = builtInPolicyProfile(profileName);
  if (!profile) {
    throw new Error(`Unknown recommended profile: ${profileName}. Supported: ${SUPPORTED_POLICY_PROFILE_NAMES.join(", ")}.`);
  }
  const output = await runOpenCodeSweProAB({
    benchmarkRunId: `${benchmarkRunId}-${profileName}`,
    instances,
    sweCommand,
    variants: profile.variants,
    repeatCount: readNumberArg(args.repeat) ?? 1,
    timeoutMs: readNumberArg(args["timeout-ms"]) ?? 30 * 60_000,
    resultsDir: resolve(resultsDir, profileName),
    pluginPath: args["plugin-path"],
    contextMode: profile.contextMode ?? (args["context-mode"] === "inject" ? "inject" : "replace"),
    replaceBehavior: profile.replaceBehavior,
    daemonEnv: profile.daemonEnv,
    extraEnv: profile.daemonEnv,
    usageProxy: args["usage-proxy"] !== "false",
    targetBaseUrl: args["target-base-url"],
  });
  outputs.push({ profile, output });
}

const report = {
  benchmarkRunId,
  profileMapPath: resolve(args["profile-map"]),
  profiles: outputs.map(({ profile, output }) => ({
    profile,
    summary: output.summary,
    runs: output.runs,
  })),
};
const jsonPath = resolve(resultsDir, `${benchmarkRunId}.json`);
const markdownPath = resolve(resultsDir, `${benchmarkRunId}.md`);
const markdown = formatProfileMapReport(outputs);
await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
await writeFile(markdownPath, markdown, "utf8");
process.stdout.write(`${markdown}\n\nSaved JSON report to ${jsonPath}\nSaved Markdown report to ${markdownPath}\n`);

async function readProfileMap(path: string): Promise<ProfileRecommendation[]> {
  const text = await readFile(resolve(path), "utf8");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ProfileRecommendation);
}

async function readInstances(path: string): Promise<Map<string, OpenCodeSweInstance>> {
  const text = await readFile(resolve(path), "utf8");
  const result = new Map<string, OpenCodeSweInstance>();
  for (const line of text.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
    const instance = normalizeInstance(JSON.parse(line));
    result.set(instance.id, instance);
  }
  return result;
}

function groupRecommendations(
  recommendations: ProfileRecommendation[],
  metadata: Map<string, OpenCodeSweInstance>,
): Map<string, OpenCodeSweInstance[]> {
  const groups = new Map<string, OpenCodeSweInstance[]>();
  for (const recommendation of recommendations) {
    const id = firstString(recommendation.instanceId, recommendation.id);
    const profile = firstString(recommendation.recommendedProfile, recommendation.profile);
    if (!id || !profile) {
      continue;
    }
    const base = metadata.get(id) ?? { id };
    const instance = {
      ...base,
      cwd: recommendation.cwd ?? base.cwd,
      command: recommendation.command ?? base.command,
      env: recommendation.env ?? base.env,
    };
    groups.set(profile, [...(groups.get(profile) ?? []), instance]);
  }
  return groups;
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

function formatProfileMapReport(outputs: Array<{ profile: PolicyProfile; output: Awaited<ReturnType<typeof runOpenCodeSweProAB>> }>): string {
  const lines: string[] = [];
  lines.push("# OpenCode SWE-Pro Profile Map Replay");
  lines.push("");
  lines.push("Profile | Variant | Runs | SWE Resolved | Median Total Tokens | Median LLM Calls | Median Tool Calls");
  lines.push("--- | --- | ---: | ---: | ---: | ---: | ---:");
  for (const { profile, output } of outputs) {
    for (const summary of output.summary.variants) {
      lines.push([
        profile.name,
        summary.variant,
        String(summary.runs),
        `${Math.round(summary.resolvedRate * 100)}%`,
        formatNullable(summary.medianTotalTokens),
        formatNullable(summary.medianLlmCalls),
        formatNullable(summary.medianToolCalls),
      ].join(" | "));
    }
  }
  return lines.join("\n");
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

function readNumberArg(value: string | undefined): number | undefined {
  if (!value || !Number.isFinite(Number(value))) {
    return undefined;
  }
  return Number(value);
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
