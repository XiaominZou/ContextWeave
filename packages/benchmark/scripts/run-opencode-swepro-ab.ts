import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { runOpenCodeSweProAB, type OpenCodeSweInstance, type OpenCodeSweVariant } from "../src/runner/opencode-swepro-ab";

const args = parseArgs(process.argv.slice(2));
const benchmarkRunId = args["benchmark-run-id"] ?? `opencode-swepro-ab-${Date.now()}`;
const limit = readNumberArg(args.limit);
const repeatCount = readNumberArg(args.repeat) ?? 1;
const timeoutMs = readNumberArg(args["timeout-ms"]) ?? 30 * 60_000;
const variants = readVariants(args.variants);
const sweCommand = args["swe-command"];

if (!sweCommand) {
  throw new Error("Missing --swe-command. Example: --swe-command \"opencode run --format json \\\"{instanceId}\\\"\"");
}

const instances = await readInstances(args);
const selectedInstances = typeof limit === "number" ? instances.slice(0, limit) : instances;
if (selectedInstances.length === 0) {
  throw new Error("No SWE instances were provided. Use --instances <jsonl> or --instance <id>.");
}

const output = await runOpenCodeSweProAB({
  benchmarkRunId,
  instances: selectedInstances,
  sweCommand,
  variants,
  repeatCount,
  timeoutMs,
  resultsDir: args["results-dir"] ? resolve(args["results-dir"]) : resolve("results", benchmarkRunId),
  pluginPath: args["plugin-path"],
  contextMode: args["context-mode"] === "inject" ? "inject" : "replace",
  replaceBehavior: readReplaceBehavior(args["replace-behavior"]),
  daemonEnv: readEnvOverrides(args["daemon-env"]),
  usageProxy: args["usage-proxy"] !== "false",
  targetBaseUrl: args["target-base-url"],
});

const resultsDir = resolve(args["results-dir"] ?? "results");
await mkdir(resultsDir, { recursive: true });
const outputPath = resolve(resultsDir, `${benchmarkRunId}.json`);
const reportPath = resolve(resultsDir, `${benchmarkRunId}.md`);
await writeFile(outputPath, JSON.stringify(output, null, 2), "utf8");
await writeFile(reportPath, formatSweProABReport(output), "utf8");

process.stdout.write(`${formatSweProABReport(output)}\n\nSaved JSON report to ${outputPath}\nSaved Markdown report to ${reportPath}\n`);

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
    return [{ id: argsByName.instance, cwd: argsByName.cwd }];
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

function formatSweProABReport(output: Awaited<ReturnType<typeof runOpenCodeSweProAB>>): string {
  const lines: string[] = [];
  lines.push(`# OpenCode SWE-Pro A/B ${output.benchmarkRunId}`);
  lines.push("");
  lines.push("Variant | Runs | SWE Resolved | Input Tokens | Output Tokens | Total Tokens | LLM Calls | Tool Calls");
  lines.push("--- | --- | --- | --- | --- | --- | --- | ---");
  for (const summary of output.summary.variants) {
    lines.push([
      summary.variant,
      String(summary.runs),
      `${Math.round(summary.resolvedRate * 100)}%`,
      formatNullable(summary.medianInputTokens),
      formatNullable(summary.medianOutputTokens),
      formatNullable(summary.medianTotalTokens),
      formatNullable(summary.medianLlmCalls),
      formatNullable(summary.medianToolCalls),
    ].join(" | "));
  }
  lines.push("");
  lines.push("Instance | Iteration | Variant | Command Resolved | SWE Resolved | Patch Bytes | Verifier | Exit | Duration ms | Stdout | Stderr | Prompt Artifacts");
  lines.push("--- | --- | --- | --- | --- | ---: | --- | --- | --- | --- | --- | ---");
  for (const run of output.runs) {
    lines.push([
      run.instanceId,
      String(run.iteration),
      run.variant,
      run.commandResolved ? "yes" : "no",
      run.sweResolved ? "yes" : "no",
      run.patchBytes === null ? "n/a" : String(run.patchBytes),
      run.verifierStatus ?? "n/a",
      run.timedOut ? "timeout" : String(run.exitCode),
      String(run.durationMs),
      run.stdoutPath,
      run.stderrPath,
      run.promptArtifactDir ?? "",
    ].join(" | "));
  }
  lines.push("");
  lines.push("Token source: usage proxy when enabled; platform daemon metrics are retained on platform runs for context-management diagnostics.");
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

function readVariants(value: string | undefined): OpenCodeSweVariant[] | undefined {
  if (!value) {
    return undefined;
  }
  const variants = value.split(",").map((item) => item.trim()).filter(Boolean);
  for (const variant of variants) {
    if (variant !== "native" && variant !== "platform") {
      throw new Error(`Invalid variant: ${variant}`);
    }
  }
  return variants as OpenCodeSweVariant[];
}

function readReplaceBehavior(value: string | undefined): "noop" | "tap" | "shadow" | "guarded" | "force" | "adaptive" | undefined {
  if (!value) {
    return undefined;
  }
  if (value !== "noop" && value !== "tap" && value !== "shadow" && value !== "guarded" && value !== "force" && value !== "adaptive") {
    throw new Error(`Invalid --replace-behavior: ${value}. Expected noop, tap, shadow, guarded, force, or adaptive.`);
  }
  return value;
}

function readEnvOverrides(value: string | undefined): Record<string, string> | undefined {
  if (!value) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const pair of value.split(",")) {
    const [key, ...rest] = pair.split("=");
    if (!key?.trim() || rest.length === 0) {
      throw new Error(`Invalid --daemon-env entry: ${pair}. Expected KEY=VALUE.`);
    }
    env[key.trim()] = rest.join("=").trim();
  }
  return env;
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
