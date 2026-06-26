import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const args = parseArgs(process.argv.slice(2));

const runId = args["benchmark-run-id"] ?? `cw3-verified-canary-${timestampSegment()}`;
const dataset = normalizePath(args.dataset ?? "D:/sw/datasets/swe-bench-verified/test.jsonl");
const resultsDir = normalizePath(args["results-dir"] ?? "D:/sw/results");
const workspaceRoot = normalizePath(args["workspace-root"] ?? "D:/sw/wr");
const predRoot = normalizePath(args["pred-root"] ?? "D:/sw/preds");
const repoCacheRoot = normalizePath(args["repo-cache-root"] ?? "D:/sw/repo-cache");
const profiles = normalizeProfiles(args.profiles ?? "native,adaptive-early");
const model = args.model ?? "zhipu/GLM-5.1";
const timeoutMs = args["timeout-ms"] ?? "1800000";
const idleAfterOutputMs = args["idle-after-output-ms"] ?? "300000";
const copyStrategy = args["copy-strategy"] ?? "cp";
const limit = readPositiveInteger(args.limit) ?? 10;
const offset = readNonNegativeInteger(args.offset) ?? 0;
const sampleMode = args["sample-mode"] ?? "round-robin-repos";

await mkdir(resolve(resultsDir), { recursive: true });
const instancesPath = args.instances
  ? normalizePath(args.instances)
  : normalizePath(resolve(resultsDir, `${runId}-instances.jsonl`));

if (!args.instances) {
  await writeFile(instancesPath, await selectInstancesJsonl(dataset, offset, limit), "utf8");
}

const sweCommand = [
  "pnpm benchmark:opencode:swepro-instance --",
  "--instance-id {instanceId}",
  `--dataset ${quoteArg(dataset)}`,
  `--model ${quoteArg(model)}`,
  `--workspace-root ${quoteArg(workspaceRoot)}`,
  `--repo-cache-root ${quoteArg(repoCacheRoot)}`,
  `--pred-root ${quoteArg(predRoot)}`,
  `--timeout-ms ${quoteArg(timeoutMs)}`,
  "--title false",
  `--idle-after-output-ms ${quoteArg(idleAfterOutputMs)}`,
  `--copy-strategy ${quoteArg(copyStrategy)}`,
].join(" ");

const matrixArgs = [
  "exec",
  "tsx",
  "packages/benchmark/scripts/run-opencode-swepro-policy-matrix.ts",
  "--benchmark-run-id",
  runId,
  "--profiles",
  profiles,
  "--instances",
  instancesPath,
  "--swe-command",
  sweCommand,
  "--results-dir",
  resultsDir,
  "--timeout-ms",
  timeoutMs,
];

process.stdout.write([
  `Run ID: ${runId}`,
  `Dataset: ${dataset}`,
  `Instances: ${instancesPath}`,
  `Profiles: ${profiles}`,
  `Idle after output: ${idleAfterOutputMs} ms`,
  `Repo cache: ${repoCacheRoot}`,
  `Sample mode: ${sampleMode}`,
  "",
].join("\n"));

const pnpmExecPath = process.env.npm_execpath ?? defaultPnpmCjsPath();
const command = pnpmExecPath ? process.execPath : "pnpm";
const commandArgs = pnpmExecPath ? [pnpmExecPath, ...matrixArgs] : matrixArgs;
const child = spawn(command, commandArgs, {
  cwd: process.cwd(),
  shell: false,
  stdio: "inherit",
});

const exitCode = await new Promise<number | null>((resolveExit) => {
  child.on("exit", (code) => resolveExit(code));
});
process.exitCode = exitCode ?? 1;

async function selectInstancesJsonl(datasetPath: string, start: number, count: number): Promise<string> {
  const text = await readFile(resolve(datasetPath), "utf8");
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const rows = lines.map((line) => {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const id = typeof parsed.instance_id === "string"
      ? parsed.instance_id
      : typeof parsed.id === "string"
        ? parsed.id
        : undefined;
    if (!id) {
      throw new Error(`Dataset row is missing instance_id/id: ${line.slice(0, 160)}`);
    }
    const repo = typeof parsed.repo === "string" ? parsed.repo : inferRepoFromInstanceId(id);
    return { id, repo };
  });
  const selected = selectRows(rows.slice(start), count).map((row) => JSON.stringify({ id: row.id }));
  if (selected.length === 0) {
    throw new Error(`No instances selected from ${datasetPath}; offset=${start}, limit=${count}`);
  }
  return `${selected.join("\n")}\n`;
}

function selectRows(rows: Array<{ id: string; repo: string }>, count: number): Array<{ id: string; repo: string }> {
  if (sampleMode === "sequential") {
    return rows.slice(0, count);
  }
  if (sampleMode !== "round-robin-repos") {
    throw new Error(`Invalid --sample-mode: ${sampleMode}. Expected round-robin-repos or sequential.`);
  }
  const repoOrder: string[] = [];
  const byRepo = new Map<string, Array<{ id: string; repo: string }>>();
  for (const row of rows) {
    if (!byRepo.has(row.repo)) {
      byRepo.set(row.repo, []);
      repoOrder.push(row.repo);
    }
    byRepo.get(row.repo)?.push(row);
  }
  const selected: Array<{ id: string; repo: string }> = [];
  while (selected.length < count) {
    let added = false;
    for (const repo of repoOrder) {
      const bucket = byRepo.get(repo);
      const next = bucket?.shift();
      if (!next) {
        continue;
      }
      selected.push(next);
      added = true;
      if (selected.length >= count) {
        break;
      }
    }
    if (!added) {
      break;
    }
  }
  return selected;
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

function readPositiveInteger(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeProfiles(value: string): string {
  return value.split(/[,\s]+/u).map((item) => item.trim()).filter(Boolean).join(",");
}

function inferRepoFromInstanceId(id: string): string {
  const [owner, repo] = id.split("__");
  return owner && repo ? `${owner}/${repo.split("-")[0] ?? repo}` : "unknown";
}

function defaultPnpmCjsPath(): string | undefined {
  if (process.platform !== "win32") {
    return undefined;
  }
  const appData = process.env.APPDATA;
  return appData ? normalizePath(`${appData}/npm/node_modules/pnpm/bin/pnpm.cjs`) : undefined;
}

function readNonNegativeInteger(value: string | undefined): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function normalizePath(value: string): string {
  return value.replace(/\\/g, "/");
}

function quoteArg(value: string): string {
  return /[\s"]/u.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function timestampSegment(): string {
  return new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "");
}
