import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path, { resolve } from "node:path";

interface SweProRow {
  repo: string;
  instance_id: string;
  base_commit: string;
  problem_statement: string;
  requirements?: string;
  interface?: string;
  repo_language?: string;
  dockerhub_tag?: string;
}

class CommandExecutionError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;

  constructor(message: string, result: { stdout: string; stderr: string; exitCode: number | null }) {
    super(message);
    this.name = "CommandExecutionError";
    this.stdout = result.stdout;
    this.stderr = result.stderr;
    this.exitCode = result.exitCode;
  }
}

const args = parseArgs(process.argv.slice(2));
const instanceId = requireArg(args, "instance-id");
const datasetPath = resolve(args.dataset ?? "data/swe-bench-pro/test.jsonl");
const workspaceRoot = resolve(args["workspace-root"] ?? "workspaces/swe-bench-pro");
const repoCacheRoot = resolve(args["repo-cache-root"] ?? "workspaces/swe-bench-pro-cache");
const predRoot = resolve(args["pred-root"] ?? "results/swe-bench-pro-preds");
const variant = sanitizeSegment(args.variant ?? process.env.CTX_BENCHMARK_VARIANT ?? "manual");
const opencodeBin = args.opencode ?? (process.platform === "win32" ? "opencode.cmd" : "opencode");
const opencodeModel = args.model ?? process.env.CTX_OPENCODE_MODEL ?? "zhipu/GLM-5.1";
const timeoutMs = readNumber(args["timeout-ms"]) ?? 45 * 60_000;
const prepareTimeoutMs = readNumber(args["prepare-timeout-ms"]) ?? Math.min(timeoutMs, 10 * 60_000);
const verifyTimeoutMs = readNumber(args["verify-timeout-ms"]) ?? 10 * 60_000;
const verifyCommand = args["verify-command"];
const prepareOnly = args["prepare-only"] === "true";
const reuseWorkspace = args.reuse === "true";
const instanceSegment = buildInstanceSegment(instanceId, args["instance-dir-style"]);
const copyStrategy = normalizeCopyStrategy(args["copy-strategy"]);

const row = await readInstanceRow(datasetPath, instanceId);
const instanceRoot = resolve(workspaceRoot, variant, instanceSegment);
const repoDir = resolve(instanceRoot, "repo");
const cachedRepoDir = resolve(repoCacheRoot, sanitizeSegment(row.repo), row.base_commit);
assertInside(resolve(workspaceRoot), instanceRoot);
await mkdir(instanceRoot, { recursive: true });
const prepareStatePath = resolve(instanceRoot, "prepare-state.jsonl");

if (!reuseWorkspace) {
  await recordPrepareStep("remove-repo", "start", { repoDir });
  await rm(repoDir, { recursive: true, force: true });
  await recordPrepareStep("remove-repo", "done", { repoDir });
}
if (!await pathExists(repoDir)) {
  await recordPrepareStep("ensure-cache", "start", { cachedRepoDir });
  await ensureCachedRepo(row, cachedRepoDir, prepareTimeoutMs);
  await recordPrepareStep("ensure-cache", "done", { cachedRepoDir });
  await recordPrepareStep("materialize-cache", "start", { cachedRepoDir, repoDir, copyStrategy });
  await materializeCachedRepo(cachedRepoDir, repoDir, copyStrategy, prepareTimeoutMs);
  await recordPrepareStep("materialize-cache", "done", { cachedRepoDir, repoDir, copyStrategy });
}
if (!await isSyntheticBaselineRepo(repoDir)) {
  await recordPrepareStep("configure-checkout", "start", { repoDir });
  await configureGitCheckout(repoDir, prepareTimeoutMs);
  await recordPrepareStep("configure-checkout", "done", { repoDir });
  try {
    await recordPrepareStep("checkout", "start", { baseCommit: row.base_commit });
    await runCommand({ command: "git", args: ["checkout", "--force", row.base_commit], cwd: repoDir, timeoutMs: prepareTimeoutMs });
    await recordPrepareStep("checkout", "done", { baseCommit: row.base_commit });
  } catch {
    await recordPrepareStep("checkout", "retry-fetch", { baseCommit: row.base_commit });
    await runCommandWithRetry({ command: "git", args: ["fetch", "--all", "--tags"], cwd: repoDir, timeoutMs: prepareTimeoutMs }, 3);
    await configureGitCheckout(repoDir, prepareTimeoutMs);
    await runCommand({ command: "git", args: ["checkout", "--force", row.base_commit], cwd: repoDir, timeoutMs: prepareTimeoutMs });
    await recordPrepareStep("checkout", "done", { baseCommit: row.base_commit, afterFetch: true });
  }
}
await recordPrepareStep("clean", "start", { repoDir });
await runCommand({ command: "git", args: ["clean", "-fd"], cwd: repoDir, timeoutMs: prepareTimeoutMs });
await recordPrepareStep("clean", "done", { repoDir });

const promptPath = resolve(instanceRoot, "problem_statement.md");
await recordPrepareStep("write-prompt", "start", { promptPath });
await writeFile(promptPath, renderPrompt(row), "utf8");
await recordPrepareStep("write-prompt", "done", { promptPath });

let opencodeRunMeta: { exitCode: number | null; idleCompleted: boolean } = {
  exitCode: null,
  idleCompleted: false,
};

if (!prepareOnly) {
  const probeMode = args.probe === "true";
  const pureMode = args.pure === "true";
  const opencodeArgs = [
    ...(pureMode ? ["--pure"] : []),
    "run",
  ];
  if (args["print-logs"] === "true") {
    opencodeArgs.push("--print-logs", "--log-level", args["log-level"] ?? "INFO");
  }
  opencodeArgs.push("--format", "json", "--dir", repoDir);
  if (args.title !== "false") {
    opencodeArgs.push("--title", instanceId);
  }
  opencodeArgs.push("--model", opencodeModel);
  if (args.agent) {
    opencodeArgs.push("--agent", args.agent);
  }
  opencodeArgs.push(probeMode
    ? "Reply exactly OK and do not use tools."
    : [
        "Solve the SWE-bench Pro issue described in the attached problem statement.",
        "Edit the repository files directly.",
        "Do not modify tests unless the issue explicitly requires it.",
        "When the implementation is complete, stop without extra explanation.",
      ].join(" "));
  if (!probeMode) {
    opencodeArgs.push("--file", promptPath);
  }
  try {
    await recordPrepareStep("opencode", "start", { model: opencodeModel, opencodeBin });
    const output = await runCommand({
      command: opencodeBin,
      args: opencodeArgs,
      cwd: repoDir,
      env: buildOpenCodeSweProcessEnv(process.env),
      timeoutMs,
      idleAfterOutputMs: readNumber(args["idle-after-output-ms"]),
      allowNonZero: false,
    });
    opencodeRunMeta = {
      exitCode: output.exitCode,
      idleCompleted: output.idleCompleted,
    };
    await writeFile(resolve(instanceRoot, "opencode.stdout.jsonl"), output.stdout, "utf8");
    await writeFile(resolve(instanceRoot, "opencode.stderr.txt"), output.stderr, "utf8");
    await recordPrepareStep("opencode", "done", { exitCode: output.exitCode, idleCompleted: output.idleCompleted });
  } catch (error) {
    if (error instanceof CommandExecutionError) {
      await writeFile(resolve(instanceRoot, "opencode.stdout.jsonl"), error.stdout, "utf8");
      await writeFile(resolve(instanceRoot, "opencode.stderr.txt"), error.stderr, "utf8");
    }
    await recordPrepareStep("opencode", "error", { message: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

await recordPrepareStep("normalize-text", "start", { repoDir });
const normalizedTextFiles = await normalizeChangedTextFiles(repoDir);
await recordPrepareStep("normalize-text", "done", { normalizedTextFiles });

const diff = (await runCommand({
  command: "git",
  args: ["diff", "--binary", "HEAD"],
  cwd: repoDir,
  timeoutMs: 60_000,
})).stdout;

const predDir = resolve(predRoot, variant, instanceSegment);
assertInside(resolve(predRoot), predDir);
await mkdir(predDir, { recursive: true });
const predPath = resolve(predDir, `${instanceId}.pred`);
await writeFile(
  predPath,
  JSON.stringify({
    instance_id: instanceId,
    model_patch: diff,
    patch: diff,
    prefix: variant,
  }, null, 2),
  "utf8",
);

const verifier = await runVerifierIfRequested({
  command: verifyCommand,
  cwd: repoDir,
  instanceRoot,
  timeoutMs: verifyTimeoutMs,
  enabled: !prepareOnly,
});

process.stdout.write(JSON.stringify({
  ok: !(opencodeRunMeta.idleCompleted && Buffer.byteLength(diff) === 0),
  instanceId,
  variant,
  repo: row.repo,
  repoDir,
  promptPath,
  predPath,
  patchBytes: Buffer.byteLength(diff),
  opencodeExitCode: opencodeRunMeta.exitCode,
  idleCompleted: opencodeRunMeta.idleCompleted,
  verifierStatus: verifier.status,
  verifierCommand: verifier.command,
  verifierExitCode: verifier.exitCode,
  verifierStdoutPath: verifier.stdoutPath,
  verifierStderrPath: verifier.stderrPath,
  prepareOnly,
  prepareStatePath,
  copyStrategy,
  normalizedTextFiles,
  model: opencodeModel,
}, null, 2));
process.stdout.write("\n");
if (opencodeRunMeta.idleCompleted && Buffer.byteLength(diff) === 0) {
  process.exitCode = 2;
}

function renderPrompt(row: SweProRow): string {
  return [
    `# SWE-bench Pro Instance`,
    "",
    `Instance ID: ${row.instance_id}`,
    `Repository: ${row.repo}`,
    `Base commit: ${row.base_commit}`,
    row.repo_language ? `Language: ${row.repo_language}` : undefined,
    "",
    "## Problem Statement",
    stripOuterQuotes(row.problem_statement),
    "",
    "## Requirements",
    stripOuterQuotes(row.requirements ?? ""),
    "",
    "## New Interfaces Introduced",
    stripOuterQuotes(row.interface ?? ""),
    "",
    "## Instructions",
    "Implement the required fix in this checkout. Keep the patch focused and do not include generated artifacts.",
  ].filter((line) => line !== undefined).join("\n");
}

function buildInstanceSegment(instanceId: string, style: string | undefined): string {
  if (style === "full") {
    return sanitizeSegment(instanceId);
  }
  if (style === "short" || process.platform === "win32") {
    const readable = sanitizeSegment(
      instanceId
        .replace(/^instance_/, "")
        .split("-v")[0] ?? instanceId,
    ).slice(0, 42);
    const digest = createHash("sha1").update(instanceId).digest("hex").slice(0, 10);
    return `${readable}-${digest}`;
  }
  return sanitizeSegment(instanceId);
}

function normalizeCopyStrategy(value: string | undefined): "git" | "cp" {
  if (value === "cp") {
    return "cp";
  }
  if (value === "git") {
    return "git";
  }
  return process.platform === "win32" ? "git" : "cp";
}

async function recordPrepareStep(
  step: string,
  status: string,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await appendFile(prepareStatePath, JSON.stringify({
    at: new Date().toISOString(),
    instanceId,
    variant,
    step,
    status,
    ...extra,
  }) + "\n", "utf8");
}

async function readInstanceRow(filePath: string, id: string): Promise<SweProRow> {
  const text = await readFile(filePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const row = JSON.parse(line) as SweProRow;
    if (row.instance_id === id) {
      return row;
    }
  }
  throw new Error(`SWE-Pro instance not found in ${filePath}: ${id}`);
}

async function runCommand(input: {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  idleAfterOutputMs?: number;
  allowNonZero?: boolean;
}): Promise<{ stdout: string; stderr: string; exitCode: number | null; idleCompleted: boolean }> {
  const commandSpec = buildSpawnCommand(input.command, input.args);
  const child = spawn(commandSpec.command, commandSpec.args, {
    cwd: input.cwd,
    env: input.env ?? process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  let sawStdout = false;
  let lastOutputAt = Date.now();
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    sawStdout = true;
    lastOutputAt = Date.now();
    stdout.push(String(chunk));
  });
  child.stderr?.on("data", (chunk) => {
    lastOutputAt = Date.now();
    stderr.push(String(chunk));
  });

  let timedOut = false;
  let idleCompleted = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(child.pid);
  }, input.timeoutMs);
  timer.unref?.();
  const idleTimer = input.idleAfterOutputMs && input.idleAfterOutputMs > 0
    ? setInterval(() => {
        if (!sawStdout || Date.now() - lastOutputAt < input.idleAfterOutputMs!) {
          return;
        }
        idleCompleted = true;
        killProcessTree(child.pid);
      }, Math.min(input.idleAfterOutputMs, 5000))
    : undefined;
  idleTimer?.unref?.();
  const exitCode = await new Promise<number | null>((resolveExit, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => resolveExit(code));
  });
  clearTimeout(timer);
  if (idleTimer) {
    clearInterval(idleTimer);
  }

  const result = { stdout: stdout.join(""), stderr: stderr.join(""), exitCode: idleCompleted ? 0 : exitCode, idleCompleted };
  if (timedOut) {
    throw new CommandExecutionError(
      `Command timed out after ${input.timeoutMs}ms: ${input.command} ${input.args.join(" ")}\n${result.stderr}`,
      result,
    );
  }
  if (!input.allowNonZero && result.exitCode !== 0) {
    throw new CommandExecutionError(
      `Command failed with exit code ${result.exitCode}: ${input.command} ${input.args.join(" ")}\n${result.stderr}`,
      result,
    );
  }
  return result;
}

function buildOpenCodeSweProcessEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === "PYTHONPATH"
      || upper === "PYTHONHOME"
      || upper === "VIRTUAL_ENV"
      || upper === "CONDA_PREFIX"
      || upper === "CONDA_DEFAULT_ENV"
      || upper === "PYTEST_ADDOPTS"
      || upper === "PYTEST_PLUGINS"
    ) {
      delete env[key];
    }
  }
  env.PYTHONNOUSERSITE = "1";
  env.PIP_DISABLE_PIP_VERSION_CHECK = env.PIP_DISABLE_PIP_VERSION_CHECK ?? "1";
  return env;
}

async function runVerifierIfRequested(input: {
  command: string | undefined;
  cwd: string;
  instanceRoot: string;
  timeoutMs: number;
  enabled: boolean;
}): Promise<{
  status: "not_run" | "passed" | "failed" | "error";
  command?: string;
  exitCode?: number | null;
  stdoutPath?: string;
  stderrPath?: string;
}> {
  if (!input.enabled || !input.command) {
    return { status: "not_run" };
  }
  const stdoutPath = resolve(input.instanceRoot, "verify.stdout.txt");
  const stderrPath = resolve(input.instanceRoot, "verify.stderr.txt");
  try {
    const output = await runShellSnippet({
      command: input.command,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
      allowNonZero: true,
    });
    await writeFile(stdoutPath, output.stdout, "utf8");
    await writeFile(stderrPath, output.stderr, "utf8");
    return {
      status: output.exitCode === 0 ? "passed" : "failed",
      command: input.command,
      exitCode: output.exitCode,
      stdoutPath,
      stderrPath,
    };
  } catch (error) {
    await writeFile(stdoutPath, error instanceof CommandExecutionError ? error.stdout : "", "utf8");
    await writeFile(stderrPath, error instanceof CommandExecutionError ? error.stderr : error instanceof Error ? error.message : String(error), "utf8");
    return {
      status: "error",
      command: input.command,
      exitCode: error instanceof CommandExecutionError ? error.exitCode : null,
      stdoutPath,
      stderrPath,
    };
  }
}

async function runShellSnippet(input: {
  command: string;
  cwd: string;
  timeoutMs: number;
  allowNonZero?: boolean;
}): Promise<{ stdout: string; stderr: string; exitCode: number | null; idleCompleted: boolean }> {
  return await runCommand({
    command: process.platform === "win32" ? (process.env.ComSpec ?? "cmd.exe") : "sh",
    args: process.platform === "win32" ? ["/d", "/s", "/c", input.command] : ["-lc", input.command],
    cwd: input.cwd,
    timeoutMs: input.timeoutMs,
    allowNonZero: input.allowNonZero,
  });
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

function buildSpawnCommand(command: string, args: string[]): { command: string; args: string[] } {
  if (process.platform === "win32" && command.toLowerCase().endsWith(".cmd")) {
    return {
      command: process.env.ComSpec ?? "cmd.exe",
      args: ["/d", "/s", "/c", [quoteWindowsArg(command), ...args.map(quoteWindowsArg)].join(" ")],
    };
  }
  return { command, args };
}

function quoteWindowsArg(value: string): string {
  if (!/[ \t\n\v"]/.test(value)) {
    return value;
  }
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

async function ensureCachedRepo(row: SweProRow, targetDir: string, timeoutMs: number): Promise<void> {
  assertInside(resolve(repoCacheRoot), targetDir);
  if (await pathExists(targetDir)) {
    return;
  }
  await mkdir(path.dirname(targetDir), { recursive: true });
  const tempDir = `${targetDir}.tmp-${Date.now()}`;
  await rm(tempDir, { recursive: true, force: true });
  try {
    await runCommandWithRetry(
      {
        command: "git",
        args: ["clone", `https://github.com/${row.repo}.git`, tempDir],
        cwd: path.dirname(targetDir),
        timeoutMs,
      },
      3,
    );
    await configureGitCheckout(tempDir, timeoutMs);
    await runCommand({ command: "git", args: ["checkout", "--force", row.base_commit], cwd: tempDir, timeoutMs });
    await runCommand({ command: "git", args: ["clean", "-fd"], cwd: tempDir, timeoutMs });
    const { rename } = await import("node:fs/promises");
    await rename(tempDir, targetDir);
  } catch (error) {
    await rm(tempDir, { recursive: true, force: true });
    await ensureCachedRepoFromGitHubZip(row, targetDir, timeoutMs, error);
  }
}

async function ensureCachedRepoFromGitHubZip(row: SweProRow, targetDir: string, timeoutMs: number, cloneError: unknown): Promise<void> {
  const { readdir, rename } = await import("node:fs/promises");
  const tempRoot = `${targetDir}.ziptmp-${Date.now()}`;
  const zipPath = `${tempRoot}.zip`;
  await rm(tempRoot, { recursive: true, force: true });
  await rm(zipPath, { force: true });
  await mkdir(tempRoot, { recursive: true });
  try {
    const archiveUrl = `https://github.com/${row.repo}/archive/${row.base_commit}.zip`;
    await runCommandWithRetry(
      {
        command: process.platform === "win32" ? "curl.exe" : "curl",
        args: ["-L", "--connect-timeout", "30", "--max-time", String(Math.max(180, Math.ceil(timeoutMs / 1000))), "-o", zipPath, archiveUrl],
        cwd: path.dirname(targetDir),
        timeoutMs,
      },
      3,
    );
    await runCommand({ command: "tar", args: ["-xf", zipPath, "-C", tempRoot], cwd: path.dirname(targetDir), timeoutMs });
    const entries = await readdir(tempRoot, { withFileTypes: true });
    const sourceDir = entries.find((entry) => entry.isDirectory());
    if (!sourceDir) {
      throw new Error(`GitHub zip archive did not contain a source directory: ${archiveUrl}`);
    }
    const extractedDir = path.join(tempRoot, sourceDir.name);
    await initializeSyntheticBaselineRepo(extractedDir, row, timeoutMs);
    await rename(extractedDir, targetDir);
  } catch (zipError) {
    throw new Error([
      `Unable to prepare repository ${row.repo}@${row.base_commit}`,
      `git clone failed: ${cloneError instanceof Error ? cloneError.message : String(cloneError)}`,
      `zip fallback failed: ${zipError instanceof Error ? zipError.message : String(zipError)}`,
    ].join("\n"));
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
    await rm(zipPath, { force: true });
  }
}

async function configureGitCheckout(repoDir: string, timeoutMs: number): Promise<void> {
  await runCommand({ command: "git", args: ["config", "core.longpaths", "true"], cwd: repoDir, timeoutMs });
  await runCommand({ command: "git", args: ["config", "core.autocrlf", "false"], cwd: repoDir, timeoutMs });
}

async function initializeSyntheticBaselineRepo(repoDir: string, row: SweProRow, timeoutMs: number): Promise<void> {
  await runCommand({ command: "git", args: ["init"], cwd: repoDir, timeoutMs });
  await configureGitCheckout(repoDir, timeoutMs);
  await runCommand({ command: "git", args: ["add", "-A"], cwd: repoDir, timeoutMs });
  await runCommand({
    command: "git",
    args: [
      "-c",
      "user.name=ContextWeave Benchmark",
      "-c",
      "user.email=contextweave-benchmark@example.invalid",
      "commit",
      "-m",
      `Synthetic baseline for ${row.repo}@${row.base_commit}`,
    ],
    cwd: repoDir,
    timeoutMs,
  });
  await writeFile(path.join(repoDir, ".git", "ctx-synthetic-base"), `${row.repo}\n${row.base_commit}\n`, "utf8");
}

async function isSyntheticBaselineRepo(repoDir: string): Promise<boolean> {
  return await pathExists(path.join(repoDir, ".git", "ctx-synthetic-base"));
}

async function materializeCachedRepo(
  source: string,
  target: string,
  strategy: "git" | "cp",
  timeoutMs: number,
): Promise<void> {
  if (await isSyntheticBaselineRepo(source)) {
    await recordPrepareStep("materialize-cache", "synthetic-cp", { source, target });
    await copyDirectory(source, target);
    return;
  }
  if (strategy === "git") {
    try {
      await cloneCachedRepo(source, target, timeoutMs);
      return;
    } catch (error) {
      await recordPrepareStep("materialize-cache", "git-fallback-to-cp", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await copyDirectory(source, target);
}

async function cloneCachedRepo(source: string, target: string, timeoutMs: number): Promise<void> {
  await rm(target, { recursive: true, force: true });
  await runCommand({
    command: "git",
    args: ["clone", "--shared", source, target],
    cwd: path.dirname(target),
    timeoutMs,
  });
}

async function normalizeChangedTextFiles(repoDir: string): Promise<string[]> {
  const changed = (await runCommand({
    command: "git",
    args: ["diff", "--name-only", "--diff-filter=ACMRT", "HEAD"],
    cwd: repoDir,
    timeoutMs: 60_000,
    allowNonZero: true,
  })).stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const normalized: string[] = [];
  for (const relativePath of changed) {
    const absolutePath = resolve(repoDir, relativePath);
    assertInside(repoDir, absolutePath);
    let content: Buffer;
    try {
      content = await readFile(absolutePath);
    } catch {
      continue;
    }
    if (content.includes(0) || !content.includes(13)) {
      continue;
    }
    const next = content.toString("utf8").replace(/\r\n/g, "\n");
    if (next !== content.toString("utf8")) {
      await writeFile(absolutePath, next, "utf8");
      normalized.push(relativePath);
    }
  }
  return normalized;
}

async function copyDirectory(source: string, target: string): Promise<void> {
  const { cp } = await import("node:fs/promises");
  await rm(target, { recursive: true, force: true });
  await cp(source, target, { recursive: true, force: true });
}

async function runCommandWithRetry(input: {
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  allowNonZero?: boolean;
}, attempts: number): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await runCommand(input);
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        await sleep(2000 * attempt);
      }
    }
  }
  throw lastError;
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

function requireArg(argsByName: Record<string, string | undefined>, key: string): string {
  const value = argsByName[key];
  if (!value) {
    throw new Error(`Missing --${key}`);
  }
  return value;
}

function readNumber(value: string | undefined): number | undefined {
  if (!value || !Number.isFinite(Number(value))) {
    return undefined;
  }
  return Number(value);
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await readFile(targetPath);
    return true;
  } catch {
    try {
      const { stat } = await import("node:fs/promises");
      await stat(targetPath);
      return true;
    } catch {
      return false;
    }
  }
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 160) || "value";
}

function assertInside(root: string, target: string): void {
  const relative = path.relative(root, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to write outside ${root}: ${target}`);
  }
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\""))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}
