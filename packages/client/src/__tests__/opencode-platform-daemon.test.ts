import { afterEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const daemonProcesses: Array<{ child: ChildProcess; stderr: string[] }> = [];

afterEach(async () => {
  while (daemonProcesses.length > 0) {
    const item = daemonProcesses.pop();
    if (!item) {
      continue;
    }
    if (!item.child.killed) {
      item.child.kill();
    }
    await onceExit(item.child);
  }
});

describe("opencode platform daemon", () => {
  test("archives prior turn summaries and feeds them back into session-expanded context", async () => {
    const port = 4400 + Math.floor(Math.random() * 200);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: "daemon-test-session",
      role: "user",
      text: "Fix src/auth/refresh.ts first and do not break mobile login.",
    });

    const firstContext = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-test-session",
      model: "gpt-test",
    });

    expect(String(firstContext.system)).not.toContain("Prior run summary:");

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: "daemon-test-session",
      role: "user",
      text: "Now focus on authService ordering only.",
    });

    await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-test-session",
      model: "gpt-test",
    });

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(Array.isArray(state.runSummaries)).toBe(true);
    expect(state.runSummaries.length).toBeGreaterThan(0);
    expect(state.runSummaries[0]?.summary).toContain("Intent: Fix src/auth/refresh.ts first");

    const thirdContext = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-test-session",
      model: "gpt-test",
    });

    expect(String(thirdContext.system)).toContain("[SESSION-EXPANDED CONTEXT]");
    expect(String(thirdContext.system)).toContain("Prior run summary:");
    expect(String(thirdContext.system)).toContain("Intent: Fix src/auth/refresh.ts first");
  }, 20_000);

  test("records per-call requests and surfaces assistant failure parts into session-expanded context", async () => {
    const port = 4600 + Math.floor(Math.random() * 200);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: "daemon-call-test-session",
      role: "user",
      text: "Fix src/auth/refresh.ts but do not break mobile login.",
    });

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: "daemon-call-test-session",
      role: "assistant",
      text: "Pytest failed while checking refresh ordering.",
      parts: [
        {
          toolName: "bash",
          isError: true,
          stderr: "FAILED tests/auth/test_refresh.py::test_multi_tab_refresh_ordering\nAssertionError: refresh ordering changed",
        },
      ],
    });

    const context = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-call-test-session",
      model: "gpt-test",
      callId: "call_test_1",
      messageId: "msg_platform_1",
    });

    expect(String(context.system)).toContain("Recent failure thread:");
    expect(String(context.system)).toContain("test_multi_tab_refresh_ordering");

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(state.callRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          callId: "call_test_1",
          messageId: "msg_platform_1",
          model: "gpt-test",
        }),
      ]),
    );
    expect(state.evidenceRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "failure",
          subject: "bash",
        }),
      ]),
    );
  }, 20_000);

  test("reuses the same turn across multiple internal calls for one user message", async () => {
    const port = 4800 + Math.floor(Math.random() * 150);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: "daemon-turn-anchor-session",
      role: "user",
      text: "Fix src/auth/refresh.ts and keep mobile login working.",
    });

    const firstContext = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-turn-anchor-session",
      model: "gpt-test",
      callId: "call_a",
      messageId: "internal_msg_a",
    });

    const secondContext = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-turn-anchor-session",
      model: "gpt-test",
      callId: "call_b",
      messageId: "internal_msg_b",
    });

    expect(firstContext.turnId).toBe(secondContext.turnId);

    const state = await fetchJson(`${baseUrl}/v1/state`);
    const turns = state.turns.filter((turn: { sessionId: string }) => turn.sessionId === state.sessions.find((session: { metadata?: { opencodeSessionId?: string } }) => session.metadata?.opencodeSessionId === "daemon-turn-anchor-session")?.id);
    expect(turns).toHaveLength(1);
    expect(state.callRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ callId: "call_a", messageId: "internal_msg_a" }),
        expect.objectContaining({ callId: "call_b", messageId: "internal_msg_b" }),
      ]),
    );
  }, 20_000);

  test("uses working-set signals to recall relevant prior run summaries", async () => {
    const port = 5000 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: "daemon-summary-recall-session",
      role: "user",
      text: "Fix src/auth/refresh.ts first and do not break mobile login.",
    });
    await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-summary-recall-session",
      model: "gpt-test",
    });

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: "daemon-summary-recall-session",
      role: "user",
      text: "For now just think about ordering.",
    });
    await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-summary-recall-session",
      model: "gpt-test",
    });

    const recalled = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-summary-recall-session",
      model: "gpt-test",
    });

    expect(String(recalled.system)).toContain("Prior run summary:");
    expect(String(recalled.system)).toContain("src/auth/refresh.ts");
    expect(String(recalled.system)).toContain("mobile login");
  }, 20_000);

  test("system context remains platform snapshot only so OpenCode native system can be preserved by the plugin", async () => {
    const port = 5200 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: "daemon-replace-session",
      role: "user",
      text: "Fix src/app.py and run pytest.",
    });

    const context = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-replace-session",
      model: "gpt-test",
      callId: "call_replace",
      messageId: "msg_replace",
      contextMode: "replace",
      nativeSystem: [
        "OpenCode native rule: inspect files before editing.",
      ],
    });

    expect(String(context.system)).toContain("[CURRENT INTENT]");
    expect(String(context.system)).not.toContain("[PLATFORM RUNTIME CONTRACT]");
    expect(String(context.system)).not.toContain("[OPENCODE NATIVE RUNTIME CONTRACT]");
    expect(String(context.system)).not.toContain("OpenCode native rule: inspect files before editing.");
    expect(context.debug.contextMode).toBe("replace");
    expect(context.debug.nativeSystemTokenEstimate).toBeGreaterThan(0);
    expect(context.debug.systemTextTokenEstimate).toBeGreaterThan(0);

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(state.callRequests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          callId: "call_replace",
          contextMode: "replace",
          nativeSystemCount: 1,
        }),
      ]),
    );
  }, 20_000);

  test("replace mode prunes cumulative OpenCode messages to task-relevant DAG context", async () => {
    const port = 5400 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-message-replace-session",
      contextMode: "replace",
      messages: [
        {
          index: 0,
          id: "old_unrelated",
          role: "user",
          text: "Earlier we discussed release notes and deployment wording.",
        },
        {
          index: 1,
          id: "old_unrelated_assistant",
          role: "assistant",
          text: "I updated the release note draft.",
        },
        {
          index: 2,
          id: "relevant_failure",
          role: "assistant",
          text: "pytest failed: FAILED tests/test_app.py::test_save AssertionError in src/app.py",
        },
        {
          index: 3,
          id: "latest_user",
          role: "user",
          text: "Now fix src/app.py and keep tests/test_app.py passing.",
        },
      ],
    });

    expect(result.contextMode).toBe("replace");
    expect(result.keepIndexes).toContain(3);
    expect(result.keepIndexes).toContain(2);
    expect(result.droppedIndexes).toEqual(expect.arrayContaining([0]));
    expect(result.injectedMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          text: expect.stringContaining("[CTX_PLATFORM_LOADED_CONTEXT]"),
        }),
      ]),
    );
    expect(result.injectedMessages[0].text).toContain("src/app.py");
    expect(result.injectedMessages[0].text).toContain("test_save");
    expect(result.injectedContext.mode).not.toContain("fallback");
    expect(result.selectedTokenEstimate).toBeLessThan(result.messageTokenEstimate);

    const context = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-message-replace-session",
      contextMode: "replace",
    });

    expect(String(context.system)).toContain("src/app.py");
    expect(String(context.system)).toContain("test_save");
    expect(String(context.system)).toContain("[CURRENT INTENT]");
  }, 20_000);

  test("replace mode uses minimal injection for short early histories", async () => {
    const port = 5900 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-minimal-replace-session",
      contextMode: "replace",
      messages: [
        {
          index: 0,
          id: "latest_user",
          role: "user",
          text: "Fix a typo in README.md.",
        },
      ],
    });

    expect(result.replaceStrategy.mode).toBe("minimal");
    expect(result.selectedTokenEstimate + result.injectedTokenEstimate).toBeLessThanOrEqual(result.replaceStrategy.totalTokenBudget);
    expect(result.injectedTokenEstimate).toBeLessThanOrEqual(result.replaceStrategy.contextTokenBudget);
    expect(result.injectedMessages.length).toBeLessThanOrEqual(1);
  }, 20_000);

  test("replace mode caps loaded platform context inside the total prompt budget", async () => {
    const port = 6000 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "1800",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "600",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "1400",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const largeFailure = "pytest failed in tests/test_large.py::test_case AssertionError src/app.py ".repeat(700);
    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-budgeted-replace-session",
      contextMode: "replace",
      messages: [
        {
          index: 0,
          id: "old_context",
          role: "assistant",
          text: largeFailure,
        },
        {
          index: 1,
          id: "latest_user",
          role: "user",
          text: "Fix src/app.py for tests/test_large.py.",
        },
      ],
    });

    expect(result.replaceStrategy.mode).toBe("replace");
    expect(result.replaceStrategy.totalTokenBudget).toBe(1800);
    expect(result.injectedTokenEstimate).toBeLessThanOrEqual(600);
    expect(result.selectedTokenEstimate + result.injectedTokenEstimate).toBeLessThanOrEqual(1800);
    expect(result.injectedContext.usedTokens).toBe(result.injectedTokenEstimate);
  }, 20_000);

  test("uses benchmark namespace to isolate sessions for the same OpenCode directory", async () => {
    const port = 5600 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");

    const first = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "same-opencode-session",
      benchmarkRunId: "run_a",
      instanceId: "instance_1",
      variant: "native",
    });
    const second = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "same-opencode-session",
      benchmarkRunId: "run_a",
      instanceId: "instance_1",
      variant: "platform",
    });

    expect(first.binding.sessionId).not.toBe(second.binding.sessionId);
    expect(first.binding.namespace).toBe("run_a:instance_1:native");
    expect(second.binding.namespace).toBe("run_a:instance_1:platform");
  }, 20_000);

  test("records tool events as graph evidence for message selection", async () => {
    const port = 5800 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: "daemon-tool-graph-session",
      phase: "after",
      callId: "tool_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
      output: { stderr: "FAILED tests/test_store.py::test_delete AssertionError in app/store.py" },
      isError: true,
    });

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-tool-graph-session",
      contextMode: "replace",
      messages: [
        { index: 0, id: "unrelated", role: "assistant", text: "I checked README formatting." },
        { index: 1, id: "tool_related", role: "assistant", text: "The failure is in app/store.py and tests/test_store.py::test_delete." },
        { index: 2, id: "latest", role: "user", text: "Fix the failing delete behavior." },
      ],
    });

    expect(result.keepIndexes).toContain(1);
    expect(result.graph.nodeCount).toBeGreaterThan(0);
    expect(result.graph.edgeCount).toBeGreaterThan(0);

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(state.toolEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          callId: "tool_1",
          toolName: "bash",
          isError: true,
        }),
      ]),
    );
    expect(state.promptSelections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contextMode: "replace",
          graphNodeCount: expect.any(Number),
        }),
      ]),
    );
  }, 20_000);

  test("ingests OpenCode hook events into the platform transparent run lifecycle", async () => {
    const port = 6000 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-platform-lifecycle-session";

    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "latest", role: "user", text: "Fix app/store.py delete behavior." },
      ],
    });

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "before",
      callId: "tool_lifecycle_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
    });

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_lifecycle_1",
      toolName: "bash",
      output: { stderr: "FAILED tests/test_store.py::test_delete AssertionError in app/store.py" },
      isError: true,
    });

    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "failure", role: "assistant", text: "FAILED tests/test_store.py::test_delete AssertionError in app/store.py" },
        { index: 1, id: "latest", role: "user", text: "Use that failure to fix app/store.py." },
      ],
    });

    const finalized = await postJson(`${baseUrl}/v1/run/finalize`, {
      directory,
      opencodeSessionId: sessionId,
      reason: "test_complete",
    });
    expect(finalized.status).toBe("completed");

    const state = await fetchJson(`${baseUrl}/v1/state`);
    const platformRuns = state.platformRuns.filter((run: { metadata?: { opencodeSessionId?: string } }) => run.metadata?.opencodeSessionId === sessionId);
    expect(platformRuns.length).toBeGreaterThanOrEqual(2);
    expect(platformRuns.some((run: { status: string }) => run.status === "completed")).toBe(true);
    expect(platformRuns.some((run: { status: string }) => run.status === "running")).toBe(false);
    expect(platformRuns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          metadata: expect.objectContaining({
            platformRunSummary: expect.any(Object),
            platformRunGraphIndex: expect.any(Object),
          }),
        }),
      ]),
    );

    const platformTask = state.platformTasks.find((task: { id: string }) => task.id === finalized.binding.taskId);
    expect(platformTask.objective).toBe("Use that failure to fix app/store.py.");
    expect(platformTask.metadata).toMatchObject({
      platformTaskSummary: expect.any(Object),
      platformTaskGraphIndex: expect.any(Object),
    });

    const platformSession = state.platformSessions.find((session: { id: string }) => session.id === finalized.binding.sessionId);
    expect(platformSession.metadata).toMatchObject({
      platformSessionSummary: expect.any(Object),
      platformSessionGraphIndex: expect.any(Object),
    });

    const flattenedEvents = state.platformEvents.flatMap(([, events]: [string, Array<{ type: string }>]) => events);
    expect(flattenedEvents.map((event: { type: string }) => event.type)).toEqual(
      expect.arrayContaining(["run.started", "tool.call", "tool.result", "run.completed"]),
    );
    expect(flattenedEvents.filter((event: { type: string }) => event.type === "message.completed").length).toBeGreaterThanOrEqual(2);
  }, 20_000);

  test("records usage metrics through the OpenCode daemon", async () => {
    const port = 6120 + Math.floor(Math.random() * 120);
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-usage-session";

    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "latest", role: "user", text: "Collect usage metrics." },
      ],
    });
    await postJson(`${baseUrl}/v1/run/usage`, {
      directory,
      opencodeSessionId: sessionId,
      usage: {
        inputTokens: 123,
        outputTokens: 45,
      },
    });
    await postJson(`${baseUrl}/v1/run/finalize`, {
      directory,
      opencodeSessionId: sessionId,
      reason: "usage_test_complete",
    });

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.realInputTokens).toBe(123);
    expect(metrics.metrics.realOutputTokens).toBe(45);
  }, 20_000);
});

function startDaemon(port: number, env: Record<string, string> = {}): { child: ChildProcess; stderr: string[] } {
  const root = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
  const loaderPath = pathToFileURL(path.resolve(root, "scripts/ctx-node-loader.mjs")).href;
  const stderr: string[] = [];
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--loader", loaderPath, "scripts/opencode-platform-daemon.mjs"],
    {
      cwd: root,
      env: {
        ...process.env,
        ...env,
        CTX_OPENCODE_DAEMON_PORT: String(port),
        CTX_OPENCODE_DAEMON_STATE_DIR: path.join(tmpdir(), `ctx-opencode-daemon-test-${port}`),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stderr?.on("data", (chunk) => {
    stderr.push(String(chunk));
  });
  return { child, stderr };
}

async function waitForHealth(baseUrl: string, stderr: string[]): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 15_000) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) {
        return;
      }
    } catch {
      // retry
    }
    await sleep(200);
  }
  throw new Error(`daemon did not become healthy: ${baseUrl}\n${stderr.join("\n")}`);
}

async function postJson(url: string, body: unknown): Promise<any> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`request failed ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

async function fetchJson(url: string): Promise<any> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`request failed ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

async function onceExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    setTimeout(resolve, 2_000);
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
