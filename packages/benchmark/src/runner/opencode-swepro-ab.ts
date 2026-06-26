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
  replaceBehavior?: "noop" | "tap" | "shadow" | "guarded" | "force" | "adaptive";
  daemonEnv?: NodeJS.ProcessEnv;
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
  commandResolved: boolean;
  patchBytes: number | null;
  repo?: string;
  repoDir?: string;
  promptPath?: string;
  predPath?: string;
  model?: string;
  idleCompleted?: boolean;
  opencodeExitCode?: number | null;
  prepareOnly?: boolean;
  verifierStatus: "not_run" | "passed" | "failed" | "error" | null;
  verifierCommand?: string;
  verifierExitCode?: number | null;
  verifierStdoutPath?: string;
  verifierStderrPath?: string;
  sweResolved: boolean;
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
  platformDaemonStateDir?: string;
  promptArtifactDir?: string;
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
          replaceBehavior: input.replaceBehavior ?? "guarded",
          daemonEnv: input.daemonEnv,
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
        resolvedRate: subset.length ? subset.filter((run) => run.sweResolved).length / subset.length : 0,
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
  replaceBehavior: "noop" | "tap" | "shadow" | "guarded" | "force" | "adaptive";
  daemonEnv?: NodeJS.ProcessEnv;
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
  const platformDaemonStateDir = resolve(input.resultsDir, `${artifactBase}.daemon-state`);
  const promptArtifactDir = resolve(input.resultsDir, `${artifactBase}.prompt-artifacts`);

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
        replaceBehavior: input.replaceBehavior,
        stateDir: platformDaemonStateDir,
        promptArtifactDir,
        preserveStateDir: true,
        env: input.daemonEnv,
      });
      preparedEnv = await prepareOpenCodeSwePlatformEnv({
        benchmarkRunId: input.benchmarkRunId,
        instanceId: input.instance.id,
        daemonUrl: daemon.baseUrl,
        daemonStateDir: daemon.stateDir,
        pluginPath: input.pluginPath,
        contextMode: input.contextMode,
        replaceBehavior: input.replaceBehavior,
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
    const commandResolved = processResult.exitCode === 0 && !processResult.timedOut;
    const runMetadata = readRunMetadataFromStdout(processResult.stdout);
    const patchBytes = runMetadata.patchBytes;
    const sweResolved = commandResolved && (patchBytes ?? 0) > 0;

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
      commandResolved,
      patchBytes,
      repo: runMetadata.repo,
      repoDir: runMetadata.repoDir,
      promptPath: runMetadata.promptPath,
      predPath: runMetadata.predPath,
      model: runMetadata.model,
      idleCompleted: runMetadata.idleCompleted,
      opencodeExitCode: runMetadata.opencodeExitCode,
      prepareOnly: runMetadata.prepareOnly,
      verifierStatus: runMetadata.verifierStatus,
      verifierCommand: runMetadata.verifierCommand,
      verifierExitCode: runMetadata.verifierExitCode,
      verifierStdoutPath: runMetadata.verifierStdoutPath,
      verifierStderrPath: runMetadata.verifierStderrPath,
      sweResolved,
      resolved: sweResolved,
      exitCode: processResult.exitCode,
      signal: processResult.signal,
      timedOut: processResult.timedOut,
      durationMs: processResult.durationMs,
      inputTokens: readMetricNumber(usageProxyMetrics?.inputTokens) ?? (input.variant === "platform" ? readMetricNumber(platformMetrics?.realInputTokens) : null),
      outputTokens: readMetricNumber(usageProxyMetrics?.outputTokens) ?? (input.variant === "platform" ? readMetricNumber(platformMetrics?.realOutputTokens) : null),
      llmCalls: readMetricNumber(usageProxyMetrics?.llmCalls) ?? (input.variant === "platform" ? readMetricNumber(platformMetrics?.llmCalls) : null),
      toolCalls: input.variant === "platform" ? readMetricNumber(platformMetrics?.toolCalls) : null,
      platformMetrics,
      platformDaemonStateDir: input.variant === "platform" ? daemon?.stateDir ?? platformDaemonStateDir : undefined,
      promptArtifactDir: input.variant === "platform" ? daemon?.promptArtifactDir ?? promptArtifactDir : undefined,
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

function readRunMetadataFromStdout(stdout: string): {
  patchBytes: number | null;
  repo?: string;
  repoDir?: string;
  promptPath?: string;
  predPath?: string;
  model?: string;
  idleCompleted?: boolean;
  opencodeExitCode?: number | null;
  prepareOnly?: boolean;
  verifierStatus: OpenCodeSweProRunResult["verifierStatus"];
  verifierCommand?: string;
  verifierExitCode?: number | null;
  verifierStdoutPath?: string;
  verifierStderrPath?: string;
} {
  const text = stdout.trim();
  if (!text) {
    return { patchBytes: null, verifierStatus: null };
  }
  for (const candidate of [text, ...extractTrailingJsonCandidates(text), ...text.split(/\r?\n/).reverse()]) {
    try {
      const parsed = JSON.parse(candidate) as {
        patchBytes?: unknown;
        verifierStatus?: unknown;
        repo?: unknown;
        repoDir?: unknown;
        promptPath?: unknown;
        predPath?: unknown;
        model?: unknown;
        idleCompleted?: unknown;
        opencodeExitCode?: unknown;
        prepareOnly?: unknown;
        verifierCommand?: unknown;
        verifierExitCode?: unknown;
        verifierStdoutPath?: unknown;
        verifierStderrPath?: unknown;
      };
      if (typeof parsed.patchBytes === "number" && Number.isFinite(parsed.patchBytes)) {
        return {
          patchBytes: parsed.patchBytes,
          repo: typeof parsed.repo === "string" ? parsed.repo : undefined,
          repoDir: typeof parsed.repoDir === "string" ? parsed.repoDir : undefined,
          promptPath: typeof parsed.promptPath === "string" ? parsed.promptPath : undefined,
          predPath: typeof parsed.predPath === "string" ? parsed.predPath : undefined,
          model: typeof parsed.model === "string" ? parsed.model : undefined,
          idleCompleted: typeof parsed.idleCompleted === "boolean" ? parsed.idleCompleted : undefined,
          opencodeExitCode: typeof parsed.opencodeExitCode === "number" && Number.isFinite(parsed.opencodeExitCode) ? parsed.opencodeExitCode : null,
          prepareOnly: typeof parsed.prepareOnly === "boolean" ? parsed.prepareOnly : undefined,
          verifierStatus: readVerifierStatus(parsed.verifierStatus),
          verifierCommand: typeof parsed.verifierCommand === "string" ? parsed.verifierCommand : undefined,
          verifierExitCode: typeof parsed.verifierExitCode === "number" && Number.isFinite(parsed.verifierExitCode) ? parsed.verifierExitCode : null,
          verifierStdoutPath: typeof parsed.verifierStdoutPath === "string" ? parsed.verifierStdoutPath : undefined,
          verifierStderrPath: typeof parsed.verifierStderrPath === "string" ? parsed.verifierStderrPath : undefined,
        };
      }
    } catch {
      // Some wrappers print logs before the final JSON result.
    }
  }
  return { patchBytes: null, verifierStatus: null };
}

function extractTrailingJsonCandidates(text: string): string[] {
  const candidates: string[] = [];
  for (let index = text.lastIndexOf("{"); index >= 0; index = text.lastIndexOf("{", index - 1)) {
    const candidate = text.slice(index).trim();
    if (candidate.endsWith("}")) {
      candidates.push(candidate);
    }
    if (candidates.length >= 20) {
      break;
    }
  }
  return candidates;
}

function readVerifierStatus(value: unknown): OpenCodeSweProRunResult["verifierStatus"] {
  return value === "not_run" || value === "passed" || value === "failed" || value === "error" ? value : null;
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
