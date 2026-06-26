import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export interface OpenCodePlatformDaemonHandle {
  port: number;
  baseUrl: string;
  stateDir: string;
  promptArtifactDir: string;
  process: ChildProcess;
  stderr: string[];
  stdout: string[];
  fetchMetrics(): Promise<OpenCodePlatformDaemonMetricsResponse>;
  fetchState(): Promise<unknown>;
  stop(): Promise<void>;
}

export interface OpenCodePlatformDaemonMetricsResponse {
  ok: boolean;
  metrics: {
    llmCalls?: number;
    platformRuns?: number;
    completedRuns?: number;
    failedRuns?: number;
    runningRuns?: number;
    toolCalls?: number;
    toolEvents?: number;
    promptSelections?: number;
    realInputTokens?: number;
    realOutputTokens?: number;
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
    sessions?: unknown[];
    [key: string]: unknown;
  };
}

export interface LaunchOpenCodePlatformDaemonInput {
  port?: number;
  host?: string;
  stateDir?: string;
  promptArtifactDir?: string;
  contextMode?: "inject" | "replace";
  replaceBehavior?: "noop" | "tap" | "shadow" | "guarded" | "force" | "adaptive";
  idleFinalizeMs?: number;
  env?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  preserveStateDir?: boolean;
}

export async function launchOpenCodePlatformDaemon(input: LaunchOpenCodePlatformDaemonInput = {}): Promise<OpenCodePlatformDaemonHandle> {
  const host = input.host ?? "127.0.0.1";
  const port = input.port ?? await findLikelyFreePort();
  const stateDir = input.stateDir ?? await mkdtemp(path.join(tmpdir(), "ctx-opencode-swe-daemon-"));
  const ownsStateDir = !input.stateDir;
  const promptArtifactDir = input.promptArtifactDir ?? path.join(stateDir, "prompt-artifacts");
  const baseUrl = `http://${host}:${port}`;
  const stdout: string[] = [];
  const stderr: string[] = [];

  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      "--loader",
      pathToFileURL(resolve("scripts/ctx-node-loader.mjs")).href,
      "scripts/opencode-platform-daemon.mjs",
    ],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        ...input.env,
        CTX_OPENCODE_DAEMON_HOST: host,
        CTX_OPENCODE_DAEMON_PORT: String(port),
        CTX_OPENCODE_DAEMON_STATE_DIR: stateDir,
        CTX_OPENCODE_PROMPT_ARTIFACT_DIR: promptArtifactDir,
        CTX_OPENCODE_PLATFORM_CONTEXT_MODE: input.contextMode ?? "replace",
        CTX_OPENCODE_REPLACE_BEHAVIOR: input.replaceBehavior ?? "guarded",
        CTX_OPENCODE_RUN_IDLE_FINALIZE_MS: String(input.idleFinalizeMs ?? 1000),
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => stdout.push(String(chunk)));
  child.stderr?.on("data", (chunk) => stderr.push(String(chunk)));

  try {
    await waitForHealth(baseUrl, input.startupTimeoutMs ?? 15_000, child, stderr);
  } catch (error) {
    await stopChild(child);
    if (ownsStateDir && !input.preserveStateDir) {
      await rm(stateDir, { recursive: true, force: true });
    }
    throw error;
  }

  return {
    port,
    baseUrl,
    stateDir,
    promptArtifactDir,
    process: child,
    stdout,
    stderr,
    fetchMetrics: async () => await fetchJson<OpenCodePlatformDaemonMetricsResponse>(`${baseUrl}/v1/metrics`),
    fetchState: async () => await fetchJson<unknown>(`${baseUrl}/v1/state`),
    stop: async () => {
      await stopChild(child);
      if (ownsStateDir && !input.preserveStateDir) {
        await rm(stateDir, { recursive: true, force: true });
      }
    },
  };
}

async function waitForHealth(baseUrl: string, timeoutMs: number, child: ChildProcess, stderr: string[]): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`OpenCode platform daemon exited early with code ${child.exitCode}: ${stderr.join("")}`);
    }
    try {
      const health = await fetchJson<{ ok?: boolean }>(`${baseUrl}/health`);
      if (health.ok) {
        return;
      }
    } catch {
      // Keep polling until the startup deadline.
    }
    await delay(200);
  }
  throw new Error(`Timed out waiting for OpenCode platform daemon at ${baseUrl}: ${stderr.join("")}`);
}

async function fetchJson<T>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`GET ${url} failed with ${response.status}: ${await response.text()}`);
  }
  return await response.json() as T;
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  child.kill();
  await Promise.race([exited, delay(3000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
}

async function findLikelyFreePort(): Promise<number> {
  const net = await import("node:net");
  return await new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePort(port || 4317));
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}
