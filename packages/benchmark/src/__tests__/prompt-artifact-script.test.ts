import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";

const execFileAsync = promisify(execFile);

describe("analyze-opencode-prompt-artifacts script", () => {
  test("summarizes prompt replay artifacts as markdown and json", async () => {
    const root = path.join(tmpdir(), `ctx-prompt-artifacts-test-${Date.now()}`);
    const promptDir = path.join(root, "sess_1", "pcall_1");
    await mkdir(promptDir, { recursive: true });

    await writeFile(path.join(promptDir, "prompt-before.json"), JSON.stringify({
      artifactSetId: "part_1",
      promptCallId: "pcall_1",
      sessionId: "sess_1",
      taskId: "task_1",
      nativeMessages: [
        { id: "old", index: 0, role: "assistant", text: "old context", strippedText: "old context", tokenEstimate: 20 },
        { id: "latest", index: 1, role: "user", text: "fix bug", strippedText: "fix bug", tokenEstimate: 5 },
      ],
    }), "utf8");
    await writeFile(path.join(promptDir, "prompt-plan.json"), JSON.stringify({
      artifactSetId: "part_1",
      promptCallId: "pcall_1",
      sessionId: "sess_1",
      taskId: "task_1",
      promptAssemblyPlan: {
        id: "plan_1",
        mode: "replace-covered",
        tokenBefore: 25,
        tokenAfter: 14,
        selectedNativeTokens: 5,
        injectedTokens: 9,
        droppedTokens: 20,
        expectedSavings: 11,
        unsafeDropReasons: [],
        activeCanvasId: "canvas_1",
        coverageGate: { restoredCount: 0, blockedCount: 0 },
        contextOperationPlan: {
          action: "replace-inject",
          canvasMode: "active",
          risk: 0.2,
          expectedValue: 0.31,
          scores: {
            plannedNetSavings: 11,
            evidenceDensity: 3,
            noveltyCount: 2,
            duplicateCount: 1,
            estimatedSourceCost: 180,
            highValueSourceCount: 2,
            valueCostRatio: 0.017,
          },
        },
      },
      replaceStrategy: {
        policyMode: "replace-covered",
        expectedSavingsBeforeInjection: 20,
        coverageRatio: 0.8,
        coveredDroppedTokens: 20,
        canvasFresh: true,
      },
    }), "utf8");
    await writeFile(path.join(promptDir, "prompt-after.json"), JSON.stringify({
      artifactSetId: "part_1",
      promptCallId: "pcall_1",
      sessionId: "sess_1",
      taskId: "task_1",
      keepIndexes: [1],
      droppedIndexes: [0],
      injectedMessages: [{ id: "ctx", role: "user", text: "canvas", tokenEstimate: 9 }],
      finalMessages: [
        { id: "latest", role: "user", text: "fix bug", tokenEstimate: 5 },
        { id: "ctx", role: "user", text: "canvas", tokenEstimate: 9 },
      ],
      finalTokenEstimate: 14,
    }), "utf8");

    const jsonPath = path.join(root, "summary.json");
    const { stdout } = await execFileAsync(
      process.execPath,
      ["./node_modules/tsx/dist/cli.mjs", "packages/benchmark/scripts/analyze-opencode-prompt-artifacts.ts", "--input", root, "--json", jsonPath],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("# OpenCode Prompt Artifact Analysis");
    expect(stdout).toContain("replace-covered");
    expect(stdout).toContain("Operation Actions");
    expect(stdout).toContain("replace-inject");
    expect(stdout).toContain("Expected savings");
    expect(stdout).toContain("Value/Cost");
    expect(stdout).toContain("Operation source novelty/duplicate");

    const parsed = JSON.parse(await readFile(jsonPath, "utf8")) as {
      summaries: Array<{
        policyMode: string;
        expectedSavings: number;
        activeCanvas: boolean;
        operationAction: string;
        operationNoveltyCount: number;
        operationDuplicateCount: number;
        operationEstimatedSourceCost: number;
      }>;
    };
    expect(parsed.summaries).toEqual([
      expect.objectContaining({
        policyMode: "replace-covered",
        expectedSavings: 11,
        activeCanvas: true,
        operationAction: "replace-inject",
        operationNoveltyCount: 2,
        operationDuplicateCount: 1,
        operationEstimatedSourceCost: 180,
      }),
    ]);
  }, 40_000);

  test("replays adaptive early profiles from prompt artifacts", async () => {
    const root = path.join(tmpdir(), `ctx-adaptive-replay-test-${Date.now()}`);
    const promptDir = path.join(root, "sess_1", "pcall_1");
    await mkdir(promptDir, { recursive: true });
    await writePromptArtifactSet(promptDir);

    const jsonPath = path.join(root, "replay.json");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/replay-opencode-adaptive-profile.ts",
        "--input",
        root,
        "--json",
        jsonPath,
      ],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("# OpenCode Adaptive Profile Replay");
    expect(stdout).toContain("Replay Profiles");
    expect(stdout).toContain("Highest Risk Replay Calls");

    const parsed = JSON.parse(await readFile(jsonPath, "utf8")) as {
      calls?: number;
      profiles?: Record<string, number>;
      rows?: Array<{ replayProfile?: string }>;
    };
    expect(parsed.calls).toBe(1);
    expect(Object.values(parsed.profiles ?? {}).reduce((sum, value) => sum + value, 0)).toBe(1);
    expect(parsed.rows?.[0]?.replayProfile).toBeTruthy();
  }, 40_000);

  test("adds prompt artifact diagnostics to SWE-Pro A/B analysis", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-prompt-artifacts-test-${Date.now()}`);
    const promptDir = path.join(root, "prompt-artifacts", "sess_1", "pcall_1");
    await mkdir(promptDir, { recursive: true });
    await writePromptArtifactSet(promptDir);
    const nativePatchStdout = path.join(root, "native-patch.stdout.json");
    const platformPatchStdout = path.join(root, "platform-patch.stdout.json");
    const nativeRegressionStdout = path.join(root, "native-regression.stdout.json");
    const platformRegressionStdout = path.join(root, "platform-regression.stdout.json");
    await writeFile(nativePatchStdout, JSON.stringify({ patchBytes: 100 }), "utf8");
    await writeFile(platformPatchStdout, JSON.stringify({ patchBytes: 80 }), "utf8");
    await writeFile(nativeRegressionStdout, JSON.stringify({ patchBytes: 100 }), "utf8");
    await writeFile(platformRegressionStdout, JSON.stringify({ patchBytes: 0 }), "utf8");

    const reportPath = path.join(root, "report.json");
    await writeFile(reportPath, JSON.stringify({
      benchmarkRunId: "bench_1",
      runs: [
        {
          benchmarkRunId: "bench_1",
          instanceId: "repo__case",
          iteration: 1,
          variant: "native",
          resolved: true,
          commandResolved: true,
          sweResolved: true,
          patchBytes: 100,
          stdoutPath: nativePatchStdout,
          inputTokens: 100,
          outputTokens: 50,
          llmCalls: 1,
          toolCalls: 1,
        },
        {
          benchmarkRunId: "bench_1",
          instanceId: "repo__case",
          iteration: 1,
          variant: "platform",
          resolved: true,
          commandResolved: true,
          sweResolved: true,
          patchBytes: 80,
          stdoutPath: platformPatchStdout,
          inputTokens: 80,
          outputTokens: 50,
          llmCalls: 1,
          toolCalls: 1,
          promptArtifactDir: path.join(root, "prompt-artifacts"),
          platformMetrics: {
            promptSelections: 1,
            toolResultRefs: 1,
            taskCanvases: 1,
            offloadedToolResultTokens: 20,
            loadingPolicyModes: { "replace-covered": 1 },
          },
        },
        {
          benchmarkRunId: "bench_1",
          instanceId: "repo__regression",
          iteration: 1,
          variant: "native",
          resolved: true,
          commandResolved: true,
          sweResolved: true,
          patchBytes: 100,
          stdoutPath: nativeRegressionStdout,
          inputTokens: 100,
          outputTokens: 50,
          llmCalls: 1,
          toolCalls: 1,
        },
        {
          benchmarkRunId: "bench_1",
          instanceId: "repo__regression",
          iteration: 1,
          variant: "platform",
          resolved: false,
          commandResolved: true,
          sweResolved: false,
          patchBytes: 0,
          stdoutPath: platformRegressionStdout,
          inputTokens: 130,
          outputTokens: 50,
          llmCalls: 1,
          toolCalls: 10,
          promptArtifactDir: path.join(root, "prompt-artifacts"),
          platformMetrics: {
            promptSelections: 1,
            injectedTokenEstimate: 80,
            droppedTokenEstimate: 20,
            toolResultRefs: 0,
            loadingPolicyModes: { minimal: 1 },
          },
        },
      ],
    }), "utf8");
    const regressionPath = path.join(root, "regressions.jsonl");

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/analyze-opencode-swepro-ab.ts",
        "--input",
        reportPath,
        "--regression-output",
        regressionPath,
      ],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("# OpenCode SWE-Pro A/B Analysis");
    expect(stdout).toContain("## Prompt Artifact Diagnostics");
    expect(stdout).toContain("## Case Cluster Diagnostics");
    expect(stdout).toContain("replace-covered");
    expect(stdout).toContain("short-edit");
    expect(stdout).toContain("platform-token-win");
    expect(stdout).toContain("Source Cost");
    expect(stdout).toContain("Novel/Dup");
    expect(stdout).toContain("Prompt expected savings");
    expect(stdout).toContain("Loading policy modes: replace-covered:1");
    expect(stdout).toContain("ToolResultRefs: 1");

    const regressionLines = (await readFile(regressionPath, "utf8")).trim().split(/\r?\n/);
    expect(regressionLines).toHaveLength(1);
    const regression = JSON.parse(regressionLines[0] ?? "{}") as { instanceId?: string; tags?: string[]; reason?: string };
    expect(regression.instanceId).toBe("repo__regression");
    expect(regression.tags).toEqual(expect.arrayContaining([
      "platform-success-loss",
      "platform-token-regression",
      "injected-overhead",
      "missing-tool-offload",
    ]));
    expect(regression.reason).toContain("native generated a patch but platform did not");
  }, 40_000);

  test("runs the SWE-Pro policy matrix with a native-only smoke profile", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-policy-matrix-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const command = `"${process.execPath}" -e "process.exit(0)"`;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/run-opencode-swepro-policy-matrix.ts",
        "--instance",
        "repo__case",
        "--profiles",
        "native",
        "--swe-command",
        command,
        "--results-dir",
        root,
        "--usage-proxy",
        "false",
      ],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("# OpenCode SWE-Pro Policy Matrix");
    expect(stdout).toContain("native | native | 1 | 0%");
  }, 20_000);

  test("analyzes SWE-Pro policy matrix report shape", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-policy-matrix-analyze-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const reportPath = path.join(root, "matrix.json");
    await writeFile(reportPath, JSON.stringify({
      benchmarkRunId: "matrix_1",
      profiles: [
        {
          profile: { name: "native", variants: ["native"] },
          runs: [{
            benchmarkRunId: "matrix_1-native",
            instanceId: "repo__case",
            iteration: 1,
            variant: "native",
            resolved: true,
            inputTokens: 100,
            outputTokens: 20,
            llmCalls: 1,
            toolCalls: 2,
          }],
        },
        {
          profile: { name: "guarded", variants: ["platform"] },
          runs: [{
            benchmarkRunId: "matrix_1-guarded",
            instanceId: "repo__case",
            iteration: 1,
            variant: "platform",
            resolved: true,
            inputTokens: 80,
            outputTokens: 20,
            llmCalls: 1,
            toolCalls: 2,
            platformMetrics: {
              loadingPolicyModes: { "replace-covered": 1 },
            },
          }],
        },
      ],
    }), "utf8");

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/analyze-opencode-swepro-ab.ts",
        "--input",
        reportPath,
      ],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("Runs: 2 (1 native, 1 platform; 2 paired rows)");
    expect(stdout).toContain("Pairs: 1");
    expect(stdout).toContain("Loading policy modes: replace-covered:1");
  }, 20_000);

  test("compares policy matrix profiles against native baseline", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-policy-matrix-compare-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const command = `"${process.execPath}" -e "process.exit(0)"`;
    const recommendationPath = path.join(root, "recommendations.jsonl");
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/run-opencode-swepro-policy-matrix.ts",
        "--instance",
        "repo__case",
        "--profiles",
        "native,noop,tap,inject,guarded",
        "--swe-command",
        command,
        "--results-dir",
        root,
        "--recommendation-output",
        recommendationPath,
        "--usage-proxy",
        "false",
      ],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("## Native Baseline Comparisons");
    expect(stdout).toContain("repo__case | 1 | noop");
    expect(stdout).toContain("repo__case | 1 | tap");
    expect(stdout).toContain("repo__case | 1 | inject");
    expect(stdout).toContain("repo__case | 1 | guarded");
    expect(stdout).toContain("## Per-Instance Recommendations");
    const recommendationLines = (await readFile(recommendationPath, "utf8")).trim().split(/\r?\n/);
    expect(recommendationLines).toHaveLength(1);
    const recommendation = JSON.parse(recommendationLines[0] ?? "{}") as { instanceId?: string; recommendedProfile?: string; reason?: string };
    expect(recommendation.instanceId).toBe("repo__case");
    expect(recommendation.recommendedProfile).toBe("no-patch");
    expect(recommendation.reason).toContain("no profile generated a patch");
  }, 40_000);

  test("policy matrix recommendations prefer patch-generating profiles over no-patch token wins", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-policy-matrix-patch-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const recommendationPath = path.join(root, "recommendations.jsonl");
    const command = [
      `"${process.execPath}"`,
      "-e",
      JSON.stringify([
        "const id=process.env.CTX_BENCHMARK_RUN_ID||'';",
        "const bytes=id.includes('adaptive')?0:id.includes('guarded')?123:456;",
        "process.stdout.write(JSON.stringify({patchBytes:bytes}));",
      ].join("")),
    ].join(" ");

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/run-opencode-swepro-policy-matrix.ts",
        "--instance",
        "repo__case",
        "--profiles",
        "native,guarded,adaptive",
        "--swe-command",
        command,
        "--results-dir",
        root,
        "--recommendation-output",
        recommendationPath,
        "--usage-proxy",
        "false",
      ],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("patch-loss");
    expect(stdout).toContain("generated patch (123 bytes)");
    const recommendationLines = (await readFile(recommendationPath, "utf8")).trim().split(/\r?\n/);
    expect(recommendationLines).toHaveLength(1);
    const recommendation = JSON.parse(recommendationLines[0] ?? "{}") as { recommendedProfile?: string };
    expect(recommendation.recommendedProfile).toBe("guarded");
  }, 40_000);

  test("policy matrix does not recommend token-only wins when no profile generates a patch", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-policy-matrix-no-patch-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const recommendationPath = path.join(root, "recommendations.jsonl");
    const command = [
      `"${process.execPath}"`,
      "-e",
      JSON.stringify("process.stdout.write(JSON.stringify({patchBytes:0}));"),
    ].join(" ");

    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/run-opencode-swepro-policy-matrix.ts",
        "--instance",
        "repo__case",
        "--profiles",
        "native,guarded,adaptive",
        "--swe-command",
        command,
        "--results-dir",
        root,
        "--recommendation-output",
        recommendationPath,
        "--usage-proxy",
        "false",
      ],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("no-patch");
    expect(stdout).toContain("do not treat token-only wins as SWE success");
    const recommendationLines = (await readFile(recommendationPath, "utf8")).trim().split(/\r?\n/);
    expect(recommendationLines).toHaveLength(1);
    const recommendation = JSON.parse(recommendationLines[0] ?? "{}") as { recommendedProfile?: string; reason?: string };
    expect(recommendation.recommendedProfile).toBe("no-patch");
    expect(recommendation.reason).toContain("no profile generated a patch");
  }, 40_000);

  test("policy matrix isolates workspace roots per profile and keeps native non-pure by default", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-policy-matrix-isolate-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const workspaceRoot = path.join(root, "workspaces");
    const predRoot = path.join(root, "preds");
    const command = [
      `"${process.execPath}"`,
      "-e",
      JSON.stringify("process.stdout.write(JSON.stringify({patchBytes:1,args:process.argv.slice(1)}));"),
      "--workspace-root",
      workspaceRoot,
      "--pred-root",
      predRoot,
    ].join(" ");

    await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/run-opencode-swepro-policy-matrix.ts",
        "--instance",
        "repo__case",
        "--profiles",
        "native,adaptive",
        "--swe-command",
        command,
        "--results-dir",
        root,
        "--usage-proxy",
        "false",
      ],
      { cwd: process.cwd() },
    );

    const reportPath = await findFirstJsonReport(root, "opencode-swepro-policy-matrix");
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      profiles: Array<{ profile: { name: string }; runs: Array<{ command: string }> }>;
    };
    const commands = report.profiles.flatMap((profile) => profile.runs.map((run) => [profile.profile.name, run.command] as const));
    expect(commands.find(([name]) => name === "native")?.[1]).toContain("opencode-swepro-policy-matrix");
    expect(commands.find(([name]) => name === "native")?.[1]).toContain("-native");
    expect(commands.find(([name]) => name === "adaptive")?.[1]).toContain("-adaptive");
    expect(commands.every(([, item]) => !item.includes("--pure"))).toBe(true);
  }, 40_000);

  test("policy matrix accepts repeated instance arguments", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-policy-matrix-repeat-instance-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const command = `"${process.execPath}" -e ${JSON.stringify("process.stdout.write(JSON.stringify({patchBytes:1,verifierStatus:'passed',verifierExitCode:0}));")}`;

    await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/run-opencode-swepro-policy-matrix.ts",
        "--instance",
        "repo__case_one",
        "--instance",
        "repo__case_two",
        "--profiles",
        "native",
        "--swe-command",
        command,
        "--results-dir",
        root,
        "--usage-proxy",
        "false",
      ],
      { cwd: process.cwd() },
    );

    const reportPath = await findFirstJsonReport(root, "opencode-swepro-policy-matrix");
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      profiles: Array<{ runs: Array<{ instanceId: string; verifierStatus?: string | null }> }>;
    };
    expect(report.profiles[0]?.runs.map((run) => run.instanceId).sort()).toEqual(["repo__case_one", "repo__case_two"]);
    expect(report.profiles[0]?.runs.every((run) => run.verifierStatus === "passed")).toBe(true);
  }, 40_000);

  test("policy matrix parses pretty JSON after wrapper stdout", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-policy-matrix-pretty-json-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const command = `"${process.execPath}" -e ${JSON.stringify([
      "process.stdout.write('> wrapper log\\n');",
      "process.stdout.write(JSON.stringify({patchBytes:123,verifierStatus:'not_run'}, null, 2));",
    ].join(""))}`;

    await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/run-opencode-swepro-policy-matrix.ts",
        "--instance",
        "repo__case",
        "--profiles",
        "native",
        "--swe-command",
        command,
        "--results-dir",
        root,
        "--usage-proxy",
        "false",
      ],
      { cwd: process.cwd() },
    );

    const reportPath = await findFirstJsonReport(root, "opencode-swepro-policy-matrix");
    const report = JSON.parse(await readFile(reportPath, "utf8")) as {
      profiles: Array<{ runs: Array<{ patchBytes?: number | null; resolved?: boolean }> }>;
    };
    expect(report.profiles[0]?.runs[0]?.patchBytes).toBe(123);
    expect(report.profiles[0]?.runs[0]?.resolved).toBe(true);
  }, 40_000);

  test("replays a SWE-Pro recommendation profile map", async () => {
    const root = path.join(tmpdir(), `ctx-swepro-profile-map-test-${Date.now()}`);
    await mkdir(root, { recursive: true });
    const recommendationPath = path.join(root, "recommendations.jsonl");
    await writeFile(recommendationPath, `${JSON.stringify({
      instanceId: "repo__case",
      recommendedProfile: "native",
      reason: "native smoke",
    })}\n`, "utf8");
    const command = `"${process.execPath}" -e "process.exit(0)"`;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "./node_modules/tsx/dist/cli.mjs",
        "packages/benchmark/scripts/run-opencode-swepro-profile-map.ts",
        "--profile-map",
        recommendationPath,
        "--swe-command",
        command,
        "--results-dir",
        root,
        "--usage-proxy",
        "false",
      ],
      { cwd: process.cwd() },
    );

    expect(stdout).toContain("# OpenCode SWE-Pro Profile Map Replay");
    expect(stdout).toContain("native | native | 1 | 0%");
  }, 20_000);
});

async function writePromptArtifactSet(promptDir: string): Promise<void> {
  await writeFile(path.join(promptDir, "prompt-before.json"), JSON.stringify({
    artifactSetId: "part_1",
    promptCallId: "pcall_1",
    sessionId: "sess_1",
    taskId: "task_1",
    nativeMessages: [
      { id: "old", index: 0, role: "assistant", text: "old context", strippedText: "old context", tokenEstimate: 20 },
      { id: "latest", index: 1, role: "user", text: "fix bug", strippedText: "fix bug", tokenEstimate: 5 },
    ],
  }), "utf8");
  await writeFile(path.join(promptDir, "prompt-plan.json"), JSON.stringify({
    artifactSetId: "part_1",
    promptCallId: "pcall_1",
    sessionId: "sess_1",
    taskId: "task_1",
    promptAssemblyPlan: {
      id: "plan_1",
      mode: "replace-covered",
      tokenBefore: 25,
      tokenAfter: 14,
      selectedNativeTokens: 5,
      injectedTokens: 9,
      droppedTokens: 20,
      expectedSavings: 11,
      unsafeDropReasons: [],
      activeCanvasId: "canvas_1",
      coverageGate: { restoredCount: 0, blockedCount: 0 },
    },
    replaceStrategy: {
      policyMode: "replace-covered",
      expectedSavingsBeforeInjection: 20,
      coverageRatio: 0.8,
      coveredDroppedTokens: 20,
      canvasFresh: true,
    },
  }), "utf8");
  await writeFile(path.join(promptDir, "prompt-after.json"), JSON.stringify({
    artifactSetId: "part_1",
    promptCallId: "pcall_1",
    sessionId: "sess_1",
    taskId: "task_1",
    keepIndexes: [1],
    droppedIndexes: [0],
    injectedMessages: [{ id: "ctx", role: "user", text: "canvas", tokenEstimate: 9 }],
    finalMessages: [
      { id: "latest", role: "user", text: "fix bug", tokenEstimate: 5 },
      { id: "ctx", role: "user", text: "canvas", tokenEstimate: 9 },
    ],
    finalTokenEstimate: 14,
  }), "utf8");
}

async function findFirstJsonReport(root: string, prefix: string): Promise<string> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name);
    if (entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(".json")) {
      return fullPath;
    }
    if (entry.isDirectory()) {
      try {
        return await findFirstJsonReport(fullPath, prefix);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("No JSON report")) {
          throw error;
        }
      }
    }
  }
  throw new Error(`No JSON report found under ${root} with prefix ${prefix}`);
}
