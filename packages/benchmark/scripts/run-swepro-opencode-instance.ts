import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
const prepareOnly = args["prepare-only"] === "true";
const reuseWorkspace = args.reuse === "true";

const row = await readInstanceRow(datasetPath, instanceId);
const instanceRoot = resolve(workspaceRoot, variant, sanitizeSegment(instanceId));
const repoDir = resolve(instanceRoot, "repo");
const cachedRepoDir = resolve(repoCacheRoot, sanitizeSegment(row.repo), row.base_commit);
assertInside(resolve(workspaceRoot), instanceRoot);
await mkdir(instanceRoot, { recursive: true });

if (!reuseWorkspace) {
  await rm(repoDir, { recursive: true, force: true });
}
if (!await pathExists(repoDir)) {
  await ensureCachedRepo(row, cachedRepoDir, timeoutMs);
  await copyDirectory(cachedRepoDir, repoDir);
}
if (!await isSyntheticBaselineRepo(repoDir)) {
  try {
    await runCommand({ command: "git", args: ["checkout", "--force", row.base_commit], cwd: repoDir, timeoutMs });
  } catch {
    await runCommandWithRetry({ command: "git", args: ["fetch", "--all", "--tags"], cwd: repoDir, timeoutMs }, 3);
    await runCommand({ command: "git", args: ["checkout", "--force", row.base_commit], cwd: repoDir, timeoutMs });
  }
}
await runCommand({ command: "git", args: ["clean", "-fd"], cwd: repoDir, timeoutMs });

const promptPath = resolve(instanceRoot, "problem_statement.md");
await writeFile(promptPath, renderPrompt(row), "utf8");

if (!prepareOnly) {
  const probeMode = args.probe === "true";
  const pureMode = args.pure === "true" || (variant === "native" && args.pure !== "false");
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
    const output = await runCommand({
      command: opencodeBin,
      args: opencodeArgs,
      cwd: repoDir,
      timeoutMs,
      idleAfterOutputMs: readNumber(args["idle-after-output-ms"]),
      allowNonZero: false,
    });
    await writeFile(resolve(instanceRoot, "opencode.stdout.jsonl"), output.stdout, "utf8");
    await writeFile(resolve(instanceRoot, "opencode.stderr.txt"), output.stderr, "utf8");
  } catch (error) {
    if (error instanceof CommandExecutionError) {
      await writeFile(resolve(instanceRoot, "opencode.stdout.jsonl"), error.stdout, "utf8");
      await writeFile(resolve(instanceRoot, "opencode.stderr.txt"), error.stderr, "utf8");
    }
    throw error;
  }
}

const diff = (await runCommand({
  command: "git",
  args: ["diff", "--binary", "HEAD"],
  cwd: repoDir,
  timeoutMs: 60_000,
})).stdout;

const predDir = resolve(predRoot, variant, instanceId);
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

process.stdout.write(JSON.stringify({
  ok: true,
  instanceId,
  variant,
  repo: row.repo,
  repoDir,
  promptPath,
  predPath,
  patchBytes: Buffer.byteLength(diff),
  prepareOnly,
  model: opencodeModel,
}, null, 2));
process.stdout.write("\n");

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
  timeoutMs: number;
  idleAfterOutputMs?: number;
  allowNonZero?: boolean;
}): Promise<{ stdout: string; stderr: string; exitCode: number | null; idleCompleted: boolean }> {
  const commandSpec = buildSpawnCommand(input.command, input.args);
  const child = spawn(commandSpec.command, commandSpec.args, {
    cwd: input.cwd,
    env: process.env,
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

async function initializeSyntheticBaselineRepo(repoDir: string, row: SweProRow, timeoutMs: number): Promise<void> {
  await runCommand({ command: "git", args: ["init"], cwd: repoDir, timeoutMs });
  await runCommand({ command: "git", args: ["config", "core.longpaths", "true"], cwd: repoDir, timeoutMs });
  await runCommand({ command: "git", args: ["config", "core.autocrlf", "false"], cwd: repoDir, timeoutMs });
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
