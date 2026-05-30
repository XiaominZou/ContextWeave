import { spawn, spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path, { resolve } from "node:path";
import { launchOpenCodePlatformDaemon, type OpenCodePlatformDaemonMetricsResponse } from "./opencode-platform-daemon-launch";
import { launchOpenCodeUsageProxy, type OpenCodeUsageProxyHandle, type OpenCodeUsageProxyMetrics } from "./opencode-usage-proxy";
import { prepareOpenCodeSweNativeEnv, prepareOpenCodeSwePlatformEnv, readOpenCodeDefaultProviderBaseUrl, type PreparedOpenCodeSweEnv } from "./opencode-swe-env";

export type OpenCodeSweVariant = "native" | "platform";

export interface OpenCodeSweInstance {
  id: string;
  cwd?: string;
  command?: string;
  env?: Record<string, string>;
}

export interface RunOpenCodeSweProABInput {
  instances: OpenCodeSweInstance[];
  sweCommand: string;
  benchmarkRunId?: string;
  variants?: OpenCodeSweVariant[];
  repeatCount?: number;
  timeoutMs?: number;
  resultsDir?: string;
  pluginPath?: string;
  contextMode?: "inject" | "replace";
  extraEnv?: Record<string, string>;
  usageProxy?: boolean;
  targetBaseUrl?: string;
}

export interface OpenCodeSweProRunResult {
  benchmarkRunId: string;
  instanceId: string;
  iteration: number;
  variant: OpenCodeSweVariant;
  command: string;
  cwd: string;
  resolved: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  llmCalls: number | null;
  toolCalls: number | null;
  platformMetrics?: OpenCodePlatformDaemonMetricsResponse["metrics"];
  usageProxyMetrics?: OpenCodeUsageProxyMetrics;
  stdoutPath: string;
  stderrPath: string;
}

export interface OpenCodeSweProABSummary {
  variants: Array<{
    variant: OpenCodeSweVariant;
    runs: number;
    resolvedRate: number;
    medianInputTokens: number | null;
    medianOutputTokens: number | null;
    medianTotalTokens: number | null;
    medianLlmCalls: number | null;
    medianToolCalls: number | null;
  }>;
}

export interface RunOpenCodeSweProABOutput {
  benchmarkRunId: string;
  runs: OpenCodeSweProRunResult[];
  summary: OpenCodeSweProABSummary;
}

export async function runOpenCodeSweProAB(input: RunOpenCodeSweProABInput): Promise<RunOpenCodeSweProABOutput> {
  if (input.instances.length === 0) {
    throw new Error("At least one SWE instance is required");
  }

  const benchmarkRunId = input.benchmarkRunId ?? `opencode_swepro_${Date.now()}`;
  const variants = input.variants ?? ["native", "platform"];
  const repeatCount = input.repeatCount ?? 1;
  const resultsDir = resolve(input.resultsDir ?? path.join("results", benchmarkRunId));
  await mkdir(resultsDir, { recursive: true });

  const runs: OpenCodeSweProRunResult[] = [];
  for (let iteration = 1; iteration <= repeatCount; iteration += 1) {
    for (const instance of input.instances) {
      for (const variant of variants) {
        runs.push(await runOneVariant({
          benchmarkRunId,
          instance,
          variant,
          iteration,
          sweCommand: input.sweCommand,
          timeoutMs: input.timeoutMs ?? 30 * 60_000,
          resultsDir,
          pluginPath: input.pluginPath,
          contextMode: input.contextMode ?? "replace",
          extraEnv: input.extraEnv ?? {},
          usageProxy: input.usageProxy ?? true,
          targetBaseUrl: input.targetBaseUrl,
        }));
      }
    }
  }

  return {
    benchmarkRunId,
    runs,
    summary: summarizeOpenCodeSweProAB(runs),
  };
}

function summarizeOpenCodeSweProAB(runs: OpenCodeSweProRunResult[]): OpenCodeSweProABSummary {
  const variants = [...new Set(runs.map((run) => run.variant))];
  return {
    variants: variants.map((variant) => {
      const subset = runs.filter((run) => run.variant === variant);
      return {
        variant,
        runs: subset.length,
        resolvedRate: subset.length ? subset.filter((run) => run.resolved).length / subset.length : 0,
        medianInputTokens: medianNullable(subset.map((run) => run.inputTokens)),
        medianOutputTokens: medianNullable(subset.map((run) => run.outputTokens)),
        medianTotalTokens: medianNullable(subset.map((run) => run.inputTokens !== null && run.outputTokens !== null ? run.inputTokens + run.outputTokens : null)),
        medianLlmCalls: medianNullable(subset.map((run) => run.llmCalls)),
        medianToolCalls: medianNullable(subset.map((run) => run.toolCalls)),
      };
    }),
  };
}

async function runOneVariant(input: {
  benchmarkRunId: string;
  instance: OpenCodeSweInstance;
  variant: OpenCodeSweVariant;
  iteration: number;
  sweCommand: string;
  timeoutMs: number;
  resultsDir: string;
  pluginPath?: string;
  contextMode: "inject" | "replace";
  extraEnv: Record<string, string>;
  usageProxy: boolean;
  targetBaseUrl?: string;
}): Promise<OpenCodeSweProRunResult> {
  const cwd = resolve(input.instance.cwd ?? process.cwd());
  const command = renderCommand(input.instance.command ?? input.sweCommand, {
    benchmarkRunId: input.benchmarkRunId,
    instanceId: input.instance.id,
    variant: input.variant,
    iteration: String(input.iteration),
    cwd,
  });
  const artifactBase = `${sanitizeFileName(input.instance.id)}-${input.variant}-${input.iteration}`;
  const stdoutPath = resolve(input.resultsDir, `${artifactBase}.stdout.txt`);
  const stderrPath = resolve(input.resultsDir, `${artifactBase}.stderr.txt`);

  let daemon: Awaited<ReturnType<typeof launchOpenCodePlatformDaemon>> | undefined;
  let usageProxy: OpenCodeUsageProxyHandle | undefined;
  let preparedEnv: PreparedOpenCodeSweEnv | undefined;
  let platformMetrics: OpenCodePlatformDaemonMetricsResponse["metrics"] | undefined;
  let usageProxyMetrics: OpenCodeUsageProxyMetrics | undefined;

  try {
    if (input.usageProxy) {
      const targetBaseUrl = input.targetBaseUrl ?? await readOpenCodeDefaultProviderBaseUrl();
      if (!targetBaseUrl) {
        throw new Error("Unable to determine OpenCode provider baseURL for usage proxy. Pass targetBaseUrl explicitly.");
      }
      usageProxy = await launchOpenCodeUsageProxy({ targetBaseUrl });
    }

    if (input.variant === "platform") {
      daemon = await launchOpenCodePlatformDaemon({
        contextMode: input.contextMode,
      });
      preparedEnv = await prepareOpenCodeSwePlatformEnv({
        benchmarkRunId: input.benchmarkRunId,
        instanceId: input.instance.id,
        daemonUrl: daemon.baseUrl,
        daemonStateDir: daemon.stateDir,
        pluginPath: input.pluginPath,
        contextMode: input.contextMode,
        usageProxyBaseUrl: usageProxy?.baseUrl,
      });
    } else {
      preparedEnv = await prepareOpenCodeSweNativeEnv({
        benchmarkRunId: input.benchmarkRunId,
        instanceId: input.instance.id,
        pluginPath: input.pluginPath,
        contextMode: input.contextMode,
        usageProxyBaseUrl: usageProxy?.baseUrl,
      });
    }

    const processResult = await runShellCommand({
      command,
      cwd,
      timeoutMs: input.timeoutMs,
      env: {
        ...input.extraEnv,
        ...input.instance.env,
        ...preparedEnv.env,
      },
    });
    await writeFile(stdoutPath, processResult.stdout, "utf8");
    await writeFile(stderrPath, processResult.stderr, "utf8");

    if (daemon) {
      try {
        const metrics = await daemon.fetchMetrics();
        platformMetrics = metrics.metrics;
      } catch (error) {
        platformMetrics = {
          metricsError: error instanceof Error ? error.message : String(error),
        };
      }
    }
    usageProxyMetrics = usageProxy?.snapshot();

    return {
      benchmarkRunId: input.benchmarkRunId,
      instanceId: input.instance.id,
      iteration: input.iteration,
      variant: input.variant,
      command,
      cwd,
      resolved: processResult.exitCode === 0 && !processResult.timedOut,
      exitCode: processResult.exitCode,
      signal: processResult.signal,
      timedOut: processResult.timedOut,
      durationMs: processResult.durationMs,
      inputTokens: readMetricNumber(usageProxyMetrics?.inputTokens) ?? (input.variant === "platform" ? readMetricNumber(platformMetrics?.realInputTokens) : null),
      outputTokens: readMetricNumber(usageProxyMetrics?.outputTokens) ?? (input.variant === "platform" ? readMetricNumber(platformMetrics?.realOutputTokens) : null),
      llmCalls: readMetricNumber(usageProxyMetrics?.llmCalls) ?? (input.variant === "platform" ? readMetricNumber(platformMetrics?.llmCalls) : null),
      toolCalls: input.variant === "platform" ? readMetricNumber(platformMetrics?.toolCalls) : null,
      platformMetrics,
      usageProxyMetrics,
      stdoutPath,
      stderrPath,
    };
  } finally {
    if (preparedEnv) {
      await preparedEnv.cleanup();
    }
    if (daemon) {
      await daemon.stop();
    }
    if (usageProxy) {
      await usageProxy.stop();
    }
  }
}

async function runShellCommand(input: {
  command: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<{
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
}> {
  const startedAt = Date.now();
  const child = spawn(input.command, {
    cwd: input.cwd,
    env: {
      ...process.env,
      ...input.env,
    },
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => stdout.push(String(chunk)));
  child.stderr?.on("data", (chunk) => stderr.push(String(chunk)));

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child.pid);
  }, input.timeoutMs);
  timer.unref?.();

  const result = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>((resolveResult) => {
    child.once("exit", (exitCode, signal) => {
      resolveResult({ exitCode, signal });
    });
  });
  clearTimeout(timer);

  return {
    stdout: stdout.join(""),
    stderr: stderr.join(""),
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut,
    durationMs: Date.now() - startedAt,
  };
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Best-effort timeout cleanup.
    }
  }
}

function renderCommand(command: string, values: Record<string, string>): string {
  return command.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key: string) => values[key] ?? match);
}

function readMetricNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function medianNullable(values: Array<number | null>): number | null {
  const numbers = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value)).sort((left, right) => left - right);
  if (numbers.length === 0) {
    return null;
  }
  const middle = Math.floor(numbers.length / 2);
  if (numbers.length % 2 === 1) {
    return numbers[middle] ?? null;
  }
  return ((numbers[middle - 1] ?? 0) + (numbers[middle] ?? 0)) / 2;
}

function sanitizeFileName(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 120) || "instance";
}
