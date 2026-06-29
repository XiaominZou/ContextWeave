import { spawn } from "node:child_process";
import { cp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const repoRoot = process.cwd();
const args = parseArgs(process.argv.slice(2));
const outputRoot = path.resolve(args["output-root"] ?? "results/openclaw-swe-cases");
const variant = args.variant ?? "native";
const casesFile = args.cases ? path.resolve(args.cases) : undefined;
const daemonUrl = process.env.CTX_OPENCLAW_PLATFORM_DAEMON_URL || "http://127.0.0.1:4318";
const modelPrompt = "You are a coding agent working on a local software repository. Solve the user's issue by inspecting files, editing only what is necessary, and validating when practical. Keep responses concise.";

if (!casesFile) {
  throw new Error([
    "Missing --cases <file>.",
    "The cases file must be a JSON array with instanceId, repoCache, previousProblem, and optional previousRepo.",
    "Example: node packages/benchmark/scripts/run-openclaw-swe-cases.mjs --cases ./cases/openclaw-swe.json --output-root ./results/openclaw-swe --variant platform",
  ].join("\n"));
}

const openClawCli = resolveOpenClawCli(args);
const openClawNodePath = resolveOpenClawNodePath(args);
const cases = JSON.parse(await readFile(casesFile, "utf8"));
if (!Array.isArray(cases) || cases.length === 0) {
  throw new Error("cases file must contain a non-empty JSON array");
}

await mkdir(outputRoot, { recursive: true });
const results = [];
for (const item of cases) {
  results.push(await runCase(item));
  await writeFile(path.join(outputRoot, `${variant}-summary.json`), `${JSON.stringify(results, null, 2)}\n`, "utf8");
}

console.log(JSON.stringify(results, null, 2));

async function runCase(item) {
  const safeId = item.instanceId.replace(/[^A-Za-z0-9_.-]+/g, "-");
  const caseRoot = path.join(outputRoot, variant, safeId);
  const repoDir = path.join(caseRoot, "repo");
  const stateDir = path.join(caseRoot, "state");
  const homeDir = path.join(caseRoot, "home");
  await rm(caseRoot, { recursive: true, force: true });
  await mkdir(caseRoot, { recursive: true });
  const problem = await readFile(item.previousProblem, "utf8");
  const baseCommit = parseBaseCommit(problem);
  const cacheCheckout = baseCommit ? path.join(item.repoCache, baseCommit) : item.repoCache;
  const sourceCheckout = item.previousRepo && existsSync(path.join(item.previousRepo, ".git"))
    ? item.previousRepo
    : cacheCheckout;
  if (!existsSync(path.join(sourceCheckout, ".git"))) {
    throw new Error(`missing cached checkout for ${item.instanceId}: ${sourceCheckout}`);
  }
  await copyTree(sourceCheckout, repoDir);
  await run("git", ["reset", "--hard", "--quiet", "HEAD"], { cwd: repoDir, timeoutMs: 300_000 });
  await run("git", ["clean", "-ffd", "--quiet"], { cwd: repoDir, timeoutMs: 300_000 });
  await writeFile(path.join(repoDir, "_swe_issue.md"), problem, "utf8");
  await mkdir(stateDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await writeOpenClawConfig({ stateDir, repoDir, gatewayPort: await pickPort() });

  const sessionId = `${variant}-${safeId}-${Date.now()}`;
  const stdoutPath = path.join(caseRoot, "openclaw.stdout.txt");
  const stderrPath = path.join(caseRoot, "openclaw.stderr.txt");
  const message = [
    "Read _swe_issue.md, then solve the SWE-bench issue in this checkout.",
    "Edit repository files directly. Keep the patch focused.",
    "Do not modify tests unless the issue explicitly requires it.",
    "When complete, stop without extra explanation.",
  ].join(" ");
  const env = {
    ...process.env,
    ...(openClawNodePath ? { NODE_PATH: process.env.NODE_PATH ? `${openClawNodePath}${path.delimiter}${process.env.NODE_PATH}` : openClawNodePath } : {}),
    HOME: homeDir,
    USERPROFILE: homeDir,
    OPENCLAW_STATE_DIR: stateDir,
    CTX_OPENCLAW_PROJECT_STATE_DIR: stateDir,
    CTX_OPENCLAW_EMBEDDED_SYSTEM_PROMPT_OVERRIDE: modelPrompt,
    CTX_OPENCLAW_PLATFORM_DAEMON_URL: daemonUrl,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
  };

  const startedAt = Date.now();
  const proc = await run(process.execPath, [openClawCli, "agent", "--session-id", sessionId, "--message", message], {
    cwd: repoDir,
    env,
    timeoutMs: 1_800_000,
    stdoutPath,
    stderrPath,
  });
  const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);
  const sessionPath = await findSessionPath(stateDir, sessionId);
  const usage = sessionPath ? await summarizeUsage(sessionPath) : {};
  const diffPath = path.join(caseRoot, "openclaw.diff");
  const diff = await gitOutput(["diff", "--binary", "HEAD", "--", ".", ":(exclude)_swe_issue.md", ":(exclude)pip/**", ":(exclude)Microsoft/**"], repoDir);
  await writeFile(diffPath, diff, "utf8");
  const stdout = existsSync(stdoutPath) ? await readFile(stdoutPath, "utf8") : "";
  const stderr = existsSync(stderrPath) ? await readFile(stderrPath, "utf8") : "";
  const rateLimit = /rate limit|429|RESOURCE_EXHAUSTED/i.test(`${stdout}\n${stderr}`);
  const status = proc.timedOut ? "timeout" : rateLimit ? "rate_limit" : proc.code === 0 ? (diff.trim() ? "stop" : "no_patch") : "error";
  return {
    variant,
    instanceId: item.instanceId,
    status,
    elapsedSeconds,
    exitCode: proc.code,
    timedOut: proc.timedOut,
    patchBytes: Buffer.byteLength(diff, "utf8"),
    ...usage,
    rateLimit,
    sessionPath,
    diffPath,
    stdoutPath,
    stderrPath,
  };
}

async function writeOpenClawConfig(input) {
  const globalConfig = JSON.parse((await readFile(path.join(homedir(), ".openclaw", "openclaw.json"), "utf8")).replace(/^\uFEFF/u, ""));
  const base = {
    meta: globalConfig.meta,
    auth: globalConfig.auth,
    models: globalConfig.models,
    tools: globalConfig.tools,
    commands: globalConfig.commands,
    skills: globalConfig.skills,
    agents: {
      defaults: {
        ...(globalConfig.agents?.defaults || {}),
        workspace: input.repoDir,
        skipBootstrap: true,
      },
    },
    gateway: {
      port: input.gatewayPort,
      mode: "local",
      bind: "loopback",
      auth: { mode: "none" },
    },
  };
  if (variant.includes("platform")) {
    base.plugins = {
      load: { paths: [path.join(repoRoot, "plugins", "openclaw")] },
      slots: { contextEngine: "ctx-platform" },
      entries: {
        "ctx-platform-openclaw": {
          enabled: true,
          config: {
            daemonUrl,
            engineId: "ctx-platform",
            contextMode: "inject",
            workspaceDir: input.repoDir,
            enableTools: true,
            enableHookCapture: true,
            enableHookRecall: false,
            systemPromptOverride: modelPrompt,
          },
        },
      },
      allow: ["ctx-platform-openclaw"],
    };
  }
  await writeFile(path.join(input.stateDir, "openclaw.json"), `${JSON.stringify(base, null, 2)}\n`, "utf8");
}

function parseBaseCommit(problem) {
  return problem.match(/^Base commit:\s*([0-9a-f]{7,40})/m)?.[1];
}

async function findSessionPath(stateDir, sessionId) {
  const candidate = path.join(stateDir, "agents", "main", "sessions", `${sessionId}.jsonl`);
  if (existsSync(candidate)) {
    return candidate;
  }
  return undefined;
}

async function summarizeUsage(sessionPath) {
  const text = await readFile(sessionPath, "utf8");
  const usage = { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, stopReason: undefined };
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const message = record?.message;
    const callUsage = message?.usage;
    if (message?.role === "assistant" && callUsage) {
      usage.calls += 1;
      usage.input += Number(callUsage.input || 0);
      usage.output += Number(callUsage.output || 0);
      usage.cacheRead += Number(callUsage.cacheRead || 0);
      usage.cacheWrite += Number(callUsage.cacheWrite || 0);
      usage.totalTokens += Number(callUsage.totalTokens || 0);
      usage.stopReason = message.stopReason || usage.stopReason;
    }
  }
  return usage;
}

async function gitOutput(args, cwd) {
  const result = await run("git", args, { cwd, timeoutMs: 120_000, capture: true });
  return result.stdout;
}

async function copyTree(source, target) {
  await rm(target, { recursive: true, force: true });
  await cp(source, target, { recursive: true, force: true });
}

async function run(command, args, options) {
  return await new Promise((resolvePromise, rejectPromise) => {
    const useCmd = command.toLowerCase().endsWith(".cmd");
    const child = spawn(useCmd ? (process.env.ComSpec || "cmd.exe") : command, useCmd ? ["/d", "/s", "/c", buildWindowsCommand([command, ...args])] : args, {
      cwd: options.cwd,
      env: options.env || process.env,
      shell: false,
      stdio: ["ignore", options.capture ? "pipe" : options.stdoutPath ? "pipe" : "inherit", options.capture ? "pipe" : options.stderrPath ? "pipe" : "inherit"],
    });
    let stdout = "";
    let stderr = "";
    if (child.stdout) {
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
    }
    if (child.stderr) {
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
    }
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      child.__timedOut = true;
    }, options.timeoutMs || 60_000);
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("exit", async (code) => {
      clearTimeout(timer);
      if (options.stdoutPath) {
        await writeFile(options.stdoutPath, stdout, "utf8");
      }
      if (options.stderrPath) {
        await writeFile(options.stderrPath, stderr, "utf8");
      }
      if (code !== 0 && !options.capture && !options.stdoutPath && command === "git") {
        rejectPromise(new Error(`${command} ${args.join(" ")} exited ${code}: ${stderr}`));
        return;
      }
      resolvePromise({ code, stdout, stderr, timedOut: Boolean(child.__timedOut) });
    });
  });
}

function buildWindowsCommand(parts) {
  return parts.map((part) => quoteWindowsArg(String(part))).join(" ");
}

function quoteWindowsArg(value) {
  if (!value) {
    return "\"\"";
  }
  if (!/[\s"]/u.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, "\\\"")}"`;
}

async function pickPort() {
  const net = await import("node:net");
  return await new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") {
          resolvePromise(address.port);
        } else {
          rejectPromise(new Error("failed to pick port"));
        }
      });
    });
    server.on("error", rejectPromise);
  });
}

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (!arg.startsWith("--")) {
      continue;
    }
    const inline = arg.match(/^--([^=]+)=(.*)$/u);
    if (inline) {
      result[inline[1]] = inline[2] ?? "";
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

function resolveOpenClawCli(parsedArgs) {
  if (parsedArgs["openclaw-cli"]) {
    return path.resolve(parsedArgs["openclaw-cli"]);
  }
  if (process.env.OPENCLAW_CLI_MJS) {
    return path.resolve(process.env.OPENCLAW_CLI_MJS);
  }
  if (process.env.OPENCLAW_PACKAGE_ROOT) {
    return path.join(path.resolve(process.env.OPENCLAW_PACKAGE_ROOT), "openclaw.mjs");
  }
  throw new Error("Missing OpenClaw CLI. Set OPENCLAW_CLI_MJS, OPENCLAW_PACKAGE_ROOT, or pass --openclaw-cli <openclaw.mjs>.");
}

function resolveOpenClawNodePath(parsedArgs) {
  if (parsedArgs["openclaw-node-path"]) {
    return parsedArgs["openclaw-node-path"];
  }
  if (process.env.OPENCLAW_NODE_PATH) {
    return process.env.OPENCLAW_NODE_PATH;
  }
  if (!process.env.OPENCLAW_PACKAGE_ROOT) {
    return undefined;
  }
  const packageRoot = path.resolve(process.env.OPENCLAW_PACKAGE_ROOT);
  return [
    path.join(packageRoot, "node_modules"),
    path.dirname(packageRoot),
  ].join(path.delimiter);
}
