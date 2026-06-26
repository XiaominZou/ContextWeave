import { afterEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const daemonProcesses: Array<{ child: ChildProcess; stderr: string[] }> = [];
let nextDaemonPort = 20_000 + Math.floor(Math.random() * 10_000);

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
    const port = allocateDaemonPort();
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
      contextMode: "replace",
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
      contextMode: "replace",
    });

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(Array.isArray(state.runSummaries)).toBe(true);
    expect(state.runSummaries.length).toBeGreaterThan(0);
    expect(state.runSummaries[0]?.summary).toContain("Intent: Fix src/auth/refresh.ts first");

    const thirdContext = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-test-session",
      model: "gpt-test",
      contextMode: "replace",
    });

    expect(String(thirdContext.system)).toContain("[SESSION-EXPANDED CONTEXT]");
    expect(String(thirdContext.system)).toContain("Prior run summary:");
    expect(String(thirdContext.system)).toContain("Intent: Fix src/auth/refresh.ts first");
  }, 20_000);

  test("records per-call requests and surfaces assistant failure parts into session-expanded context", async () => {
    const port = allocateDaemonPort();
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
      contextMode: "replace",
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
    const port = allocateDaemonPort();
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
      contextMode: "replace",
    });

    const secondContext = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-turn-anchor-session",
      model: "gpt-test",
      callId: "call_b",
      messageId: "internal_msg_b",
      contextMode: "replace",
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
    const port = allocateDaemonPort();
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
      contextMode: "replace",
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
      contextMode: "replace",
    });

    const recalled = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: "daemon-summary-recall-session",
      model: "gpt-test",
      contextMode: "replace",
    });

    expect(String(recalled.system)).toContain("Prior run summary:");
    expect(String(recalled.system)).toContain("src/auth/refresh.ts");
    expect(String(recalled.system)).toContain("mobile login");
  }, 20_000);

  test("system context remains platform snapshot only so OpenCode native system can be preserved by the plugin", async () => {
    const port = allocateDaemonPort();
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

  test("inject mode emits only compact canvas and evidence instead of full platform snapshot lanes", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_INJECT_CONTEXT_TOKEN_BUDGET: "500",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-compact-inject-session";

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: sessionId,
      role: "user",
      text: "Fix app/store.py delete behavior and keep tests/test_store.py passing.",
    });
    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_inject_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
      output: { stderr: "FAILED tests/test_store.py::test_delete AssertionError in app/store.py" },
      isError: true,
    });

    const context = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: sessionId,
      model: "gpt-test",
      callId: "call_inject",
      messageId: "msg_inject",
      contextMode: "inject",
      nativeSystem: [
        "OpenCode native rule: preserve the original system prompt.",
      ],
    });

    const system = String(context.system);
    expect(system).toContain("[CURRENT INTENT]");
    expect(system).toContain("[TASK CANVAS]");
    expect(system).toContain("[RECENT EVIDENCE]");
    expect(system).toContain("app/store.py");
    expect(system).not.toContain("[SESSION-EXPANDED CONTEXT]");
    expect(system).not.toContain("[FOLDED LONG-RANGE CONTEXT]");
    expect(system).not.toContain("[RECENT RAW]");
    expect(system).not.toContain("flowchart TD");
    expect(system).not.toContain("OpenCode native rule: preserve the original system prompt.");
    expect(context.debug.contextMode).toBe("inject");
    expect(context.debug.systemTextTokenEstimate).toBeLessThanOrEqual(500);
    expect(context.debug.fullSnapshotTokenEstimate).toBeGreaterThanOrEqual(context.debug.systemTextTokenEstimate);
    expect(context.debug.inject.mode).toBe("conservative-inject");
    expect(context.debug.inject.trigger.shouldInject).toBe(true);

    const repeatedContext = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: sessionId,
      model: "gpt-test",
      callId: "call_inject_repeat",
      messageId: "msg_inject_repeat",
      contextMode: "inject",
    });
    expect(String(repeatedContext.system)).toBe("");
    expect(repeatedContext.debug.inject.reason).toBe("no new platform evidence since last inject");
  }, 20_000);

  test("adaptive inject policy surfaces dynamic trigger decisions", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_INJECT_TRIGGER_POLICY: "adaptive",
      CTX_OPENCODE_INJECT_CONTEXT_TOKEN_BUDGET: "500",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-inject-session";

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: sessionId,
      role: "user",
      text: "Fix src/parser.ts and keep the focused parser test passing.",
    });
    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "adaptive_tool_1",
      toolName: "bash",
      input: { command: "npm test -- parser" },
      output: { stderr: "FAILED parser handles nested imports in src/parser.ts" },
      isError: true,
    });

    const context = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: sessionId,
      model: "gpt-test",
      callId: "call_adaptive_inject",
      messageId: "msg_adaptive_inject",
      contextMode: "inject",
    });

    expect(String(context.system)).toContain("[TASK CANVAS]");
    expect(context.debug.inject.triggerPolicy.mode).toBe("adaptive");
    expect(context.debug.inject.trigger.policy.mode).toBe("adaptive");
    expect(context.debug.inject.trigger.maxTriggeredCalls).toBeGreaterThanOrEqual(3);
    expect(context.debug.inject.trigger.okToolTriggerCap).toBeGreaterThanOrEqual(0);
  }, 20_000);

  test("minimal inject fuses after long observation-heavy trajectory without write progress", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_CONTEXT_LOADING_PROFILE: "minimal",
      CTX_OPENCODE_INJECT_TRIGGER_POLICY: "adaptive",
      CTX_OPENCODE_INJECT_CONTEXT_TOKEN_BUDGET: "240",
      CTX_OPENCODE_INJECT_EARLY_CALL_SKIP: "1",
      CTX_OPENCODE_INJECT_FUSE_MIN_CALLS: "3",
      CTX_OPENCODE_INJECT_FUSE_NO_WRITE_TOOL_EVENTS: "6",
      CTX_OPENCODE_INJECT_FUSE_MAX_EMPTY_CALLS: "1",
      CTX_OPENCODE_INJECT_FUSE_MAX_TRIGGERED_CALLS: "1",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-minimal-inject-fuse-session";

    await postJson(`${baseUrl}/v1/chat/message`, {
      directory,
      opencodeSessionId: sessionId,
      role: "user",
      text: "Fix request header parsing but avoid changing unrelated behavior.",
    });

    const anchored = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: sessionId,
      model: "gpt-test",
      contextMode: "inject",
    });
    expect(String(anchored.system)).toContain("[CURRENT INTENT]");
    expect(anchored.debug.inject.mode).toBe("anchor-only");

    for (let index = 0; index < 6; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `fuse_inspect_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `src/request${index}.py` }
          : { pattern: "Header", path: "src" },
        output: `inspection result ${index}`,
      });
    }

    const empty = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: sessionId,
      model: "gpt-test",
      contextMode: "inject",
    });
    expect(String(empty.system)).toBe("");

    const fused = await postJson(`${baseUrl}/v1/context/system`, {
      directory,
      opencodeSessionId: sessionId,
      model: "gpt-test",
      contextMode: "inject",
    });
    expect(String(fused.system)).toBe("");
    expect(fused.debug.inject.mode).toBe("fused-native");
    expect(fused.debug.inject.reason).toContain("minimal inject fuse");

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.injectFuseCalls).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("replace mode prunes cumulative OpenCode messages to task-relevant DAG context", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "force",
    });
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
          text: `Earlier we discussed release notes and deployment wording. ${"deployment note draft ".repeat(260)}`,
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
    const port = allocateDaemonPort();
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
    expect(result.contextDecision).toEqual(
      expect.objectContaining({
        action: "replace",
        projection: expect.any(Object),
      }),
    );
    expect(result.selectedTokenEstimate + result.injectedTokenEstimate).toBeLessThanOrEqual(result.replaceStrategy.totalTokenBudget);
    expect(result.injectedTokenEstimate).toBeLessThanOrEqual(result.replaceStrategy.contextTokenBudget);
    expect(result.injectedMessages.length).toBeLessThanOrEqual(1);

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(state.contextDecisions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: result.contextDecision.id,
          action: "replace",
        }),
      ]),
    );
  }, 20_000);

  test("replace mode caps loaded platform context inside the total prompt budget", async () => {
    const port = allocateDaemonPort();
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

    expect(result.replaceStrategy.policyMode).toBe("emergency-compress");
    expect(result.replaceStrategy.totalTokenBudget).toBe(1800);
    expect(result.injectedTokenEstimate).toBeLessThanOrEqual(600);
    expect(result.selectedTokenEstimate + result.injectedTokenEstimate).toBeLessThanOrEqual(1800);
    expect(result.injectedContext.usedTokens).toBe(result.injectedTokenEstimate);
  }, 20_000);

  test("uses benchmark namespace to isolate sessions for the same OpenCode directory", async () => {
    const port = allocateDaemonPort();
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
    const port = allocateDaemonPort();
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

  test("offloads large tool results and marks dropped native tool output as covered", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "50",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "80",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "1200",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "200",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-tool-offload-session";
    const largeOutput = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "call tool_big_1 produced a very long pytest output",
      "app/store.py delete behavior still returns stale records",
      "traceback line ".repeat(400),
    ].join("\n");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_big_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
      output: { stderr: largeOutput },
      isError: true,
    });

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "tool_big_1", role: "tool", text: largeOutput },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior." },
      ],
    });

    expect(result.droppedIndexes).toContain(0);
    expect(result.coverageGate.restoredCount).toBe(0);
    expect(result.replaceStrategy.policyMode).toBe("replace-covered");
    expect(result.replaceStrategy.expectedSavingsBeforeInjection).toBeGreaterThan(result.replaceStrategy.contextTokenBudget);
    expect(result.promptAssemblyPlan.coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeMessageIndex: 0,
          coverageStatus: "covered",
          canDrop: true,
          coveredBy: expect.arrayContaining([
            expect.objectContaining({
              kind: "tool-result-ref",
            }),
          ]),
        }),
      ]),
    );
    expect(result.promptAssemblyPlan.unsafeDropReasons).toEqual([]);

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(state.toolResultRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          callId: "tool_big_1",
          toolName: "bash",
          status: "error",
          resultRef: expect.stringContaining("tool-result://"),
          outputSummary: expect.stringContaining("test_delete"),
        }),
      ]),
    );
    const toolResultRef = state.toolResultRefs.find((ref: any) => ref.callId === "tool_big_1");
    expect(toolResultRef?.artifactPath).toEqual(expect.stringContaining("tool-results"));
    const rawToolResult = await fetchJson(`${baseUrl}/v1/tool-result?ref=${encodeURIComponent(toolResultRef.resultRef)}`);
    expect(rawToolResult.output.stderr).toContain("traceback line");
    expect(rawToolResult.artifactPath).toEqual(toolResultRef.artifactPath);

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.toolResultRefs).toBeGreaterThanOrEqual(1);
    expect(metrics.metrics.offloadedToolResultTokens).toBeGreaterThan(50);
    expect(metrics.metrics.loadingPolicyModes["replace-covered"]).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("coverage gate keeps uncovered large tool and failure messages", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "80",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "1000",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "200",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const largeUncoveredOutput = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "This native tool output has not been offloaded yet.",
      "traceback line ".repeat(380),
    ].join("\n");

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-coverage-gate-session",
      contextMode: "replace",
      messages: [
        { index: 0, id: "uncovered_tool", role: "tool", text: largeUncoveredOutput },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior." },
      ],
    });

    expect(result.keepIndexes).toContain(0);
    expect(result.droppedIndexes).not.toContain(0);
    expect(result.coverageGate.restoredCount).toBeGreaterThanOrEqual(1);
    expect(result.coverageGate.restored).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          index: 0,
          reason: "uncovered tool output must be preserved",
        }),
      ]),
    );
    expect(result.promptAssemblyPlan.coverageGate.restoredCount).toBeGreaterThanOrEqual(1);
    expect(result.promptAssemblyPlan.unsafeDropReasons).toEqual([]);
  }, 20_000);

  test("allows low-risk assistant history to be folded without blocking drop-only pruning", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "45",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "1000",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "200",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-low-risk-fold-session",
      contextMode: "replace",
      messages: [
        {
          index: 0,
          id: "assistant_chatter",
          role: "assistant",
          text: "I inspected the repository and will continue with the next small edit. ".repeat(8),
        },
        { index: 1, id: "latest", role: "user", text: "Continue fixing the focused issue in src/app.py." },
      ],
    });

    expect(result.droppedIndexes).toContain(0);
    expect(["drop-only", "replace-covered"]).toContain(result.replaceStrategy.policyMode);
    expect(result.replaceStrategy.proposedUnsafeDropCount).toBe(0);
    expect(result.promptAssemblyPlan.unsafeDropReasons).toEqual([]);
    expect(result.promptAssemblyPlan.coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeMessageIndex: 0,
          coverageStatus: "covered",
          canDrop: true,
          reason: "low-risk native history can be folded without explicit coverage proof",
        }),
      ]),
    );
  }, 20_000);

  test("covers native tool output by fuzzy matching an offloaded ToolResultRef", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "50",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "90",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "1200",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "200",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-fuzzy-toolref-session";
    const largeOutput = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "delete behavior still returns stale records",
      "traceback line ".repeat(360),
    ].join("\n");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "call_hidden_from_native_message",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py -q" },
      output: { stderr: largeOutput },
      isError: true,
    });

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        {
          index: 0,
          id: "opencode_tool_message_without_call_id",
          role: "tool",
          text: [
            "$ pytest tests/test_store.py -q",
            "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
            "delete behavior still returns stale records",
            "traceback line ".repeat(360),
          ].join("\n"),
        },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior." },
      ],
    });

    expect(result.droppedIndexes).toContain(0);
    expect(result.coverageGate.restoredCount).toBe(0);
    expect(result.promptAssemblyPlan.coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeMessageIndex: 0,
          coverageStatus: "covered",
          canDrop: true,
          coveredBy: expect.arrayContaining([
            expect.objectContaining({
              kind: "tool-result-ref",
            }),
          ]),
        }),
      ]),
    );
    expect(result.promptAssemblyPlan.unsafeDropReasons).toEqual([]);
  }, 20_000);

  test("loading policy enters emergency compression when unsafe context cannot fit", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "20",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "900",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "200",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const hugeAssistantFailure = [
      "FAILED tests/test_large.py::test_case AssertionError in src/app.py",
      "This assistant message is important but not covered by tool refs.",
      "traceback line ".repeat(900),
    ].join("\n");

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-emergency-policy-session",
      contextMode: "replace",
      messages: [
        { index: 0, id: "huge_failure", role: "assistant", text: hugeAssistantFailure },
        { index: 1, id: "latest", role: "user", text: "Fix src/app.py for tests/test_large.py." },
      ],
    });

    expect(result.replaceStrategy.policyMode).toBe("emergency-compress");
    expect(result.coverageGate.blockedCount).toBeGreaterThanOrEqual(1);
    expect(result.droppedIndexes).toContain(0);

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.loadingPolicyModes["emergency-compress"]).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("injects deterministic active task canvas backed by tool result refs", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "50",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "80",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "1500",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "1200",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-active-canvas-session";
    const largeOutput = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "tool_canvas_1 captured stale delete records",
      "app/store.py should clear deleted records before returning query results",
      "traceback line ".repeat(800),
    ].join("\n");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_canvas_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
      output: { stderr: largeOutput },
      isError: true,
    });

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "tool_canvas_1", role: "tool", text: largeOutput },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior using the pytest failure." },
      ],
    });

    expect(result.injectedMessages.length).toBe(1);
    expect(result.injectedMessages[0].text).toContain("[ACTIVE TASK CANVAS]");
    expect(result.injectedMessages[0].text).toContain("flowchart TD");
    expect(result.injectedMessages[0].text).toContain("toolref_");
    expect(result.injectedContext.includedSourceRefs).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^canvas_/),
        expect.stringMatching(/^toolref_/),
      ]),
    );
    expect(result.promptAssemblyPlan.activeCanvasId).toMatch(/^canvas_/);

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(state.taskCanvases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: result.promptAssemblyPlan.activeCanvasId,
          projectionMode: "selected-refs",
          sourceToolResultRefs: expect.arrayContaining([
            expect.stringMatching(/^toolref_/),
          ]),
          sourceEventIds: expect.arrayContaining([
            expect.stringMatching(/^toolevt_/),
          ]),
          mermaid: expect.stringContaining("flowchart TD"),
        }),
      ]),
    );
    expect(state.toolResultRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          callId: "tool_canvas_1",
          eventId: expect.stringMatching(/^toolevt_/),
          coveredByCanvasNodeIds: expect.arrayContaining([
            expect.stringMatching(/^tool_/),
          ]),
        }),
      ]),
    );

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.taskCanvases).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("writes replayable prompt before plan and after artifacts", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-replay-artifacts-session",
      contextMode: "replace",
      callId: "call_replay_1",
      messages: [
        { index: 0, id: "old", role: "assistant", text: "Earlier unrelated deployment note." },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior." },
      ],
    });

    expect(result.promptArtifacts.before).toContain("prompt-before.json");
    expect(result.promptArtifacts.plan).toContain("prompt-plan.json");
    expect(result.promptArtifacts.after).toContain("prompt-after.json");

    const before = JSON.parse(await readFile(result.promptArtifacts.before, "utf8"));
    const plan = JSON.parse(await readFile(result.promptArtifacts.plan, "utf8"));
    const after = JSON.parse(await readFile(result.promptArtifacts.after, "utf8"));

    expect(before.nativeMessages.map((message: { id: string }) => message.id)).toEqual(["old", "latest"]);
    expect(plan.promptAssemblyPlan.id).toBe(result.promptAssemblyPlan.id);
    expect(plan.replaceStrategy.policyMode).toBe(result.replaceStrategy.policyMode);
    expect(after.keepIndexes).toEqual(result.keepIndexes);
    expect(after.finalMessages.some((message: { id: string }) => message.id === "latest")).toBe(true);

    const state = await fetchJson(`${baseUrl}/v1/state`);
    expect(state.promptArtifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          promptAssemblyPlanId: result.promptAssemblyPlan.id,
          files: expect.objectContaining({
            before: result.promptArtifacts.before,
            plan: result.promptArtifacts.plan,
            after: result.promptArtifacts.after,
          }),
        }),
      ]),
    );
  }, 20_000);

  test("supports shadow planning and force replace behavior", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "80",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "80",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const largeToolText = `pytest output\n${"FAILED tests/test_store.py::test_delete AssertionError app/store.py\n".repeat(220)}`;
    const messages = [
      { index: 0, id: "tool_shadow_1", role: "tool", text: largeToolText },
      { index: 1, id: "structured_tool_call", role: "assistant", parts: [{ type: "tool-call", toolName: "Read" }] },
      { index: 2, id: "latest", role: "user", text: "Use the latest failure to fix app/store.py." },
    ];

    const shadow = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-replace-behavior-shadow",
      contextMode: "replace",
      replaceBehavior: "shadow",
      messages,
    });

    expect(shadow.replaceBehavior).toBe("shadow");
    expect(shadow.keepIndexes).toEqual([0, 1, 2]);
    expect(shadow.injectedMessages).toEqual([]);
    expect(Array.isArray(shadow.plannedDroppedIndexes)).toBe(true);
    expect(shadow.plannedKeepIndexes).not.toContain(1);
    expect(shadow.promptAssemblyPlan.replaceBehavior).toBe("shadow");
    expect(shadow.reason).toContain("shadow mode planned");

    const force = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-replace-behavior-force",
      contextMode: "replace",
      replaceBehavior: "force",
      messages,
    });

    expect(force.replaceBehavior).toBe("force");
    expect(force.droppedIndexes).toContain(0);
    expect(force.coverageGate.restoredCount).toBe(0);
    expect(force.coverageGate.reason).toContain("force-replace");

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.replaceBehaviors.shadow).toBeGreaterThanOrEqual(1);
    expect(metrics.metrics.replaceBehaviors.force).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("suppresses replacement when platform loading has no net token savings", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "guarded",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "2000",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "800",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "6000",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: "daemon-non-positive-savings-session",
      contextMode: "replace",
      messages: [
        { index: 0, id: "short_user", role: "user", text: "Fix typo in README." },
        { index: 1, id: "short_assistant", role: "assistant", text: "I'll update the typo." },
      ],
    });

    expect(result.keepIndexes).toEqual([0, 1]);
    expect(result.injectedMessages).toEqual([]);
    expect(result.plannedInjectedMessages).toEqual([]);
    expect(result.replaceStrategy.nonPositiveSavingsBlocked).toBe(true);
    expect(result.replaceStrategy.policyMode).toBe("minimal");
    expect(result.promptAssemblyPlan.expectedSavings).toBe(0);
    expect(result.reason).toContain("non-positive net token savings");
  }, 20_000);

  test("uses compact canvas injection only when replacement remains token-positive", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "guarded",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "20",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "900",
      CTX_OPENCODE_REPLACE_INJECT_MIN_NET_SAVINGS: "1",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "20",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-drop-only-pruning-session";
    const coveredToolOutput = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "tool_drop_only_1 captured stale delete records",
      "app/store.py delete behavior still returns stale records",
      "traceback line ".repeat(20),
    ].join("\n");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_drop_only_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
      output: { stderr: coveredToolOutput },
      isError: true,
    });

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "tool_drop_only_1", role: "tool", text: coveredToolOutput },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior using the pytest failure." },
      ],
    });

    expect(result.droppedIndexes).toContain(0);
    expect(result.keepIndexes).toContain(1);
    expect(result.injectedMessages.length).toBe(1);
    expect(result.injectedMessages[0].text).toContain("[CTX_PLATFORM_LOADED_CONTEXT]");
    expect(result.replaceStrategy.policyMode).toBe("replace-covered");
    expect(result.replaceStrategy.plannedNativeSavings).toBeGreaterThan(0);
    expect(result.replaceStrategy.plannedNetSavings).toBeGreaterThan(0);
    expect(result.injectedTokenEstimate).toBeLessThan(result.replaceStrategy.plannedNativeSavings);
    expect(result.promptAssemblyPlan.expectedSavings).toBeGreaterThan(0);
    expect(result.replaceStrategy.dropOnlyReplace).not.toBe(true);
    expect(result.replaceStrategy.contextOperationPlan.scores.estimatedSourceCost).toBeGreaterThan(0);
  }, 20_000);

  test("adaptive replace-inject uses compact evidence pack instead of generic lanes", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "80",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "1500",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "500",
      CTX_OPENCODE_REPLACE_INJECT_MIN_NET_SAVINGS: "1",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "20",
      CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MIN_CALLS: "99",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-replace-evidence-session";
    const failureText = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "tool_replace_evidence_1 captured stale delete records",
      "app/store.py delete behavior still returns stale records",
      "traceback line ".repeat(400),
    ].join("\n");
    const focusedSearchText = [
      "app/store.py contains delete_record and stale record filtering paths",
      "tests/test_store.py asserts deleted records are hidden from list results",
      "store.py delete_record stale record ".repeat(120),
    ].join("\n");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_replace_evidence_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
      output: { stderr: failureText },
      isError: true,
    });
    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_replace_evidence_2",
      toolName: "grep",
      input: { command: "rg \"delete_record|stale\" app tests" },
      output: focusedSearchText,
    });

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "tool_replace_evidence_1", role: "tool", text: failureText },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior using the pytest failure." },
      ],
    });

    expect(result.replaceStrategy.policyMode).toBe("replace-evidence");
    expect(result.replaceStrategy.mode).toBe("evidence-pack");
    expect(result.replaceStrategy.contextOperationPlan.action).toBe("replace-inject");
    expect(result.injectedMessages).toHaveLength(1);
    expect(result.injectedMessages[0].text).toContain("[TASK CANVAS]");
    expect(result.injectedMessages[0].text).toContain("[RECENT EVIDENCE]");
    expect(result.injectedMessages[0].text).toContain("[PATCH DISCIPLINE]");
    expect(result.injectedMessages[0].text).not.toContain("[SESSION-EXPANDED CONTEXT]");
    expect(result.injectedContext.mode).toBe("replace-evidence");
    expect(result.promptAssemblyPlan.expectedSavings).toBeGreaterThan(0);
  }, 20_000);

  test("records evidence and canvas coverage for dropped native evidence", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "force",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "40",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "400",
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "40",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-evidence-canvas-coverage-session";
    const failureText = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "delete behavior still returns stale records",
      "traceback line ".repeat(260),
    ].join("\n");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_evidence_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
      output: { stderr: failureText },
      isError: true,
    });

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      replaceBehavior: "force",
      messages: [
        { index: 0, id: "assistant_failure", role: "assistant", text: failureText },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior." },
      ],
    });

    expect(result.droppedIndexes).toContain(0);
    expect(result.promptAssemblyPlan.coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeMessageIndex: 0,
          coverageStatus: "covered",
          coveredBy: expect.arrayContaining([
            expect.objectContaining({ kind: "evidence-ref" }),
            expect.objectContaining({ kind: "canvas-node" }),
          ]),
        }),
      ]),
    );
  }, 20_000);

  test("ingests OpenCode hook events into the platform transparent run lifecycle", async () => {
    const port = allocateDaemonPort();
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
    expect(platformRuns.length).toBe(1);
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
    expect(state.promptCalls.filter((call: { sessionId: string }) => call.sessionId === finalized.binding.sessionId).length).toBeGreaterThanOrEqual(2);
    expect(state.promptAssemblyPlans.filter((plan: { sessionId: string }) => plan.sessionId === finalized.binding.sessionId).length).toBeGreaterThanOrEqual(2);
  }, 20_000);

  test("keeps prompt calls inside one active run and strips injected platform context from native state", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port);
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-prompt-runtime-session";
    const injectedText = [
      "[CTX_PLATFORM_LOADED_CONTEXT]",
      "[CURRENT INTENT]",
      "This is platform-authored context that must not become the task objective.",
      "[/CTX_PLATFORM_LOADED_CONTEXT]",
    ].join("\n");

    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      callId: "call_runtime_1",
      messages: [
        { index: 0, id: "latest", role: "user", text: "Fix app/store.py delete behavior." },
      ],
    });

    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      callId: "call_runtime_2",
      messages: [
        { index: 0, id: "platform_injected", role: "user", text: injectedText },
        { index: 1, id: "latest", role: "user", text: "Continue fixing app/store.py delete behavior." },
      ],
    });

    await postJson(`${baseUrl}/v1/run/finalize`, {
      directory,
      opencodeSessionId: sessionId,
      reason: "test_complete",
    });

    const state = await fetchJson(`${baseUrl}/v1/state`);
    const bindingSession = state.platformSessions.find((session: { metadata?: { opencodeSessionId?: string } }) => session.metadata?.opencodeSessionId === sessionId);
    const platformRuns = state.platformRuns.filter((run: { sessionId: string }) => run.sessionId === bindingSession.id);
    expect(platformRuns.length).toBe(1);

    const platformTask = state.platformTasks.find((task: { sessionId: string }) => task.sessionId === bindingSession.id);
    expect(platformTask.objective).toBe("Continue fixing app/store.py delete behavior.");
    expect(platformTask.objective).not.toContain("platform-authored context");

    const plans = state.promptAssemblyPlans.filter((plan: { sessionId: string }) => plan.sessionId === bindingSession.id);
    expect(plans.length).toBeGreaterThanOrEqual(2);
    expect(plans[1].dropMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          index: 0,
          reason: "platform-injected context is excluded from native prompt history",
        }),
      ]),
    );
    expect(plans[1].coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeMessageIndex: 0,
          coverageStatus: "covered",
          canDrop: true,
        }),
      ]),
    );
  }, 20_000);

  test("adaptive soft-preserves native after repeated drop-only pruning without write progress", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "20",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "900",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
      CTX_OPENCODE_REPLACE_INJECT_MIN_NET_SAVINGS: "100000",
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "20",
      CTX_OPENCODE_ADAPTIVE_ROLLBACK_DROP_ONLY_COUNT: "2",
      CTX_OPENCODE_ADAPTIVE_ROLLBACK_NO_WRITE_TOOL_EVENTS: "2",
      CTX_OPENCODE_ADAPTIVE_ROLLBACK_WINDOW: "3",
      CTX_OPENCODE_ADAPTIVE_TRANSPARENT_FIRST: "0",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-rollback-session";
    const coveredToolOutput = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "tool_adaptive_rollback_1 captured stale delete records",
      "app/store.py delete behavior still returns stale records",
      "traceback line ".repeat(400),
    ].join("\n");

    for (const callId of ["tool_adaptive_rollback_1", "tool_adaptive_rollback_2"]) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId,
        toolName: "bash",
        input: { command: "pytest tests/test_store.py" },
        output: { stderr: coveredToolOutput },
        isError: false,
      });
    }

    const buildMessages = (suffix: string) => [
      { index: 0, id: "tool_adaptive_rollback_1", role: "tool", text: coveredToolOutput },
      { index: 1, id: `latest_${suffix}`, role: "user", text: "Fix app/store.py delete behavior using the pytest failure." },
    ];

    const first = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("one"),
    });
    const second = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("two"),
    });
    const third = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("three"),
    });

    expect(first.replaceStrategy.policyMode).toBe("drop-only");
    expect(second.replaceStrategy.policyMode).toBe("drop-only");
    expect(third.keepIndexes).toEqual([0, 1]);
    expect(third.injectedMessages).toEqual([]);
    expect(["native", "minimal"]).toContain(third.replaceStrategy.policyMode);
    expect(third.replaceStrategy.reason).toContain("adaptive rollback");
    expect(third.replaceStrategy.adaptiveDecision.scores.rollbackSoft).toBe(true);

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.adaptiveRollbackSessions).toBe(0);
  }, 20_000);

  test("adaptive transparent-first preserves native for low-pressure low-yield pruning", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_ADAPTIVE_TRANSPARENT_FIRST: "1",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "12000",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "900",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
      CTX_OPENCODE_REPLACE_INJECT_MIN_NET_SAVINGS: "1",
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "20",
      CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MIN_CALLS: "99",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-transparent-first-session";
    const coveredToolOutput = [
      "FAILED tests/test_store.py::test_delete AssertionError in app/store.py",
      "tool_transparent_first_1 captured stale delete records",
      "app/store.py delete behavior still returns stale records",
      "traceback line ".repeat(120),
    ].join("\n");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "tool_transparent_first_1",
      toolName: "bash",
      input: { command: "pytest tests/test_store.py" },
      output: { stderr: coveredToolOutput },
      isError: true,
    });

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "tool_transparent_first_1", role: "tool", text: coveredToolOutput },
        { index: 1, id: "latest", role: "user", text: "Fix app/store.py delete behavior using the pytest failure." },
      ],
    });

    expect(result.keepIndexes).toEqual([0, 1]);
    expect(result.droppedIndexes).toEqual([]);
    expect(result.injectedMessages).toEqual([]);
    expect(["native", "minimal"]).toContain(result.replaceStrategy.policyMode);
    expect(result.replaceStrategy.reason).toContain("transparent-first");
  }, 20_000);

  test("adaptive hard-rolls back after long non-mutating message trajectory", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_ADAPTIVE_ROLLBACK_WINDOW: "4",
      CTX_OPENCODE_ADAPTIVE_ROLLBACK_NO_WRITE_TOOL_EVENTS: "4",
      CTX_OPENCODE_ADAPTIVE_STALL_MIN_SELECTIONS: "2",
      CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MAX_RECENT: "1",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-non-mutating-loop-session";

    for (let index = 0; index < 8; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `loop_read_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `src/headers${index}.py` }
          : { pattern: "headers", path: "src" },
        output: `inspection result ${index}`,
      });
    }

    const buildMessages = (suffix: string) => [
      { index: 0, id: `latest_${suffix}`, role: "user", text: "Fix request header parsing without unrelated changes." },
    ];

    for (const suffix of ["one", "two", "three", "four", "five", "six", "seven"]) {
      await postJson(`${baseUrl}/v1/context/messages`, {
        directory,
        opencodeSessionId: sessionId,
        contextMode: "replace",
        messages: buildMessages(suffix),
      });
    }

    const eighth = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("eight"),
    });

    expect(eighth.injectedMessages).toEqual([]);
    expect(eighth.replaceStrategy.reason).toContain("long non-mutating message trajectory");
    expect(eighth.replaceStrategy.adaptiveDecision.scores.rollbackHard).toBe(true);

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.adaptiveRollbackSessions).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("runtime profile guard bypasses low-yield adaptive platform intervention while preserving tool offload", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD: "1",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_SELECTIONS: "3",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NO_WRITE_TOOL_EVENTS: "6",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_MESSAGE_TOKENS: "100",
      CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MIN_CALLS: "99",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-runtime-profile-guard-session";

    for (let index = 0; index < 8; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `guard_read_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `src/candidate${index}.py` }
          : { pattern: "target", path: "src" },
        output: `inspection result ${index}`,
      });
    }

    const buildMessages = (suffix: string) => [
      {
        index: 0,
        id: `assistant_${suffix}`,
        role: "assistant",
        text: "I inspected likely files and have not edited anything yet. ".repeat(80),
      },
      { index: 1, id: `latest_${suffix}`, role: "user", text: "Continue carefully and make the fix." },
    ];

    for (const suffix of ["one", "two", "three"]) {
      const result = await postJson(`${baseUrl}/v1/context/messages`, {
        directory,
        opencodeSessionId: sessionId,
        contextMode: "replace",
        messages: buildMessages(suffix),
      });
      expect(result.replaceStrategy.policyMode).not.toBe("runtime-bypass");
    }

    const guarded = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("four"),
    });

    expect(guarded.keepIndexes).toEqual([0, 1]);
    expect(guarded.injectedMessages).toEqual([]);
    expect(guarded.replaceStrategy.policyMode).toBe("runtime-bypass");
    expect(guarded.replaceStrategy.reason).toContain("runtime profile guard");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "guard_large_read_after_bypass",
      toolName: "read",
      input: { filePath: "src/large.py" },
      output: "large output ".repeat(1000),
    });

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.runtimeProfileGuardSessions).toBeGreaterThanOrEqual(1);
    expect(metrics.metrics.runtimeProfileGuardBypassCalls).toBeGreaterThanOrEqual(1);
    expect(metrics.metrics.toolResultRefs).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("runtime profile guard enters transparent bypass after repeated adaptive native bypasses", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD: "1",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_SELECTIONS: "8",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_SELECTIONS: "3",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_TOOL_EVENTS: "4",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_MESSAGE_TOKENS: "10",
      CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MIN_CALLS: "99",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-runtime-native-bypass-guard-session";

    for (let index = 0; index < 6; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `native_bypass_read_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `src/target${index}.py` }
          : { pattern: "target", path: "src" },
        output: `inspection result ${index}`,
      });
    }

    const buildMessages = (suffix: string) => [
      { index: 0, id: `latest_${suffix}`, role: "user", text: "Fix the upload permission default with a focused patch." },
    ];

    for (const suffix of ["one", "two", "three"]) {
      const result = await postJson(`${baseUrl}/v1/context/messages`, {
        directory,
        opencodeSessionId: sessionId,
        contextMode: "replace",
        messages: buildMessages(suffix),
      });
      expect(result.replaceStrategy.policyMode).not.toBe("runtime-bypass");
    }

    const guarded = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("four"),
    });

    expect(guarded.keepIndexes).toEqual([0]);
    expect(guarded.injectedMessages).toEqual([]);
    expect(guarded.replaceStrategy.policyMode).toBe("runtime-bypass");
    expect(guarded.replaceStrategy.reason).toContain("repeated native-bypass");

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "native_bypass_large_read_after_guard",
      toolName: "read",
      input: { filePath: "src/large.py" },
      output: "large output ".repeat(1000),
    });

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.runtimeProfileGuardSessions).toBeGreaterThanOrEqual(1);
    expect(metrics.metrics.runtimeProfileGuardStates[0]?.trigger?.repeatedNativeBypass).toBe(true);
    expect(metrics.metrics.toolResultRefs).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("runtime profile guard allows offload-only re-entry for covered tool output", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD: "1",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_SELECTIONS: "8",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_SELECTIONS: "3",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_TOOL_EVENTS: "2",
      CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_MESSAGE_TOKENS: "10",
      CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD: "20",
      CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MIN_CALLS: "99",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-runtime-offload-only-session";

    for (let index = 0; index < 4; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `offload_guard_read_${index}`,
        toolName: "read",
        input: { filePath: `src/target${index}.py` },
        output: `inspection result ${index}`,
      });
    }

    const buildMessages = (suffix: string) => [
      { index: 0, id: `latest_${suffix}`, role: "user", text: "Fix the logging regression with a focused patch." },
    ];

    for (const suffix of ["one", "two", "three"]) {
      const result = await postJson(`${baseUrl}/v1/context/messages`, {
        directory,
        opencodeSessionId: sessionId,
        contextMode: "replace",
        messages: buildMessages(suffix),
      });
      expect(result.replaceStrategy.policyMode).not.toBe("runtime-bypass");
    }

    const guarded = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("four"),
    });
    expect(guarded.replaceStrategy.policyMode).toBe("runtime-bypass");

    const largeOutput = [
      "FAILED testing/logging/test_fixture.py::test_clear",
      "call offload_after_guard produced a long pytest output",
      "caplog records should be cleared between phases",
      "traceback line ".repeat(240),
    ].join("\n");
    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "offload_after_guard",
      toolName: "bash",
      input: { command: "python -m pytest testing/logging/test_fixture.py" },
      output: { stderr: largeOutput },
      isError: true,
    });

    const offloadOnly = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      replaceBehavior: "adaptive",
      runtimeBypassMode: "offload-only",
      messages: [
        { index: 0, id: "offload_after_guard", role: "tool", text: largeOutput },
        { index: 1, id: "latest", role: "user", text: "Continue with the focused logging fix." },
      ],
    });

    expect(offloadOnly.replaceStrategy.policyMode).toBe("tool-output-offload-only");
    expect(offloadOnly.droppedIndexes).toContain(0);
    expect(offloadOnly.keepIndexes).toContain(1);
    expect(offloadOnly.injectedMessages).toEqual([]);
    expect(offloadOnly.promptAssemblyPlan.coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          nativeMessageIndex: 0,
          coverageStatus: "covered",
          canDrop: true,
          coveredBy: expect.arrayContaining([
            expect.objectContaining({ kind: "tool-result-ref" }),
          ]),
        }),
      ]),
    );

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.loadingPolicyModes["tool-output-offload-only"]).toBeGreaterThanOrEqual(1);
    expect(metrics.metrics.toolResultRefs).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("adaptive rolls back from minimal trajectory when native todos stall without write progress", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-stalled-todo-session";

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "todo_stall_1",
      toolName: "TodoWrite",
      input: {
        todos: [
          { content: "Inspect affected files", status: "in_progress" },
          { content: "Patch implementation", status: "pending" },
        ],
      },
      output: {
        todos: [
          { content: "Inspect affected files", status: "in_progress" },
          { content: "Patch implementation", status: "pending" },
        ],
      },
    });

    for (let index = 0; index < 8; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `read_stall_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `src/module${index}.ts` }
          : { pattern: "target behavior", path: "src" },
        output: `looked at src/module${index}.ts without editing`,
      });
    }

    const buildMessages = (suffix: string) => [
      { index: 0, id: `latest_${suffix}`, role: "user", text: "Fix the bug and keep progressing through the todo list." },
    ];

    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("one"),
    });
    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("two"),
    });
    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("three"),
    });
    const fourth = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("four"),
    });

    expect(fourth.keepIndexes).toEqual([0]);
    expect(fourth.injectedMessages).toEqual([]);
    expect(fourth.replaceStrategy.policyMode).toBe("adaptive-native");
    expect(fourth.replaceStrategy.reason).toContain("exploration stalled");
    expect(fourth.replaceStrategy.adaptiveDecision.scores.trajectory.health.pendingTodoCount).toBe(1);
    expect(fourth.replaceStrategy.adaptiveDecision.scores.trajectory.health.inProgressTodoCount).toBe(1);
    expect(fourth.replaceStrategy.adaptiveDecision.scores.rollbackHard).toBe(true);

    const metrics = await fetchJson(`${baseUrl}/v1/metrics`);
    expect(metrics.metrics.adaptiveRollbackSessions).toBeGreaterThanOrEqual(1);
  }, 20_000);

  test("adaptive soft-preserves native prompt during repeated edit churn", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-edit-churn-session";

    for (let index = 0; index < 9; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `edit_churn_${index}`,
        toolName: "edit",
        input: {
          filePath: index % 2 === 0 ? "src/handler.ts" : "src/router.ts",
          oldString: `old_${index}`,
          newString: `new_${index}`,
        },
        output: "edited",
      });
    }

    const largeHistory = "previous investigation details ".repeat(1800);
    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        { index: 0, id: "history", role: "assistant", text: largeHistory },
        { index: 1, id: "latest", role: "user", text: "Continue fixing the implementation without repeating the same edits." },
      ],
    });

    expect(result.keepIndexes).toEqual([0, 1]);
    expect(result.injectedMessages).toEqual([]);
    expect(result.replaceStrategy.policyMode).toBe("native");
    expect(result.replaceStrategy.reason).toContain("edit churn");
    expect(result.replaceStrategy.adaptiveDecision.scores.trajectoryHealth.editChurnRisk).toBe(true);
  }, 20_000);

  test("adaptive preserves native continuity before the first edit under moderate pressure", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "5000",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "7000",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "700",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
      CTX_OPENCODE_REPLACE_INJECT_MIN_NET_SAVINGS: "100000",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-first-edit-continuity-session";

    for (let index = 0; index < 4; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `inspect_before_edit_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `src/candidate${index}.ts` }
          : { pattern: "target behavior", path: "src" },
        output: `inspected candidate ${index}`,
      });
    }

    const buildMessages = (suffix: string) => [
      {
        index: 0,
        id: `assistant_${suffix}`,
        role: "assistant",
        text: "I inspected the repository and will continue with the next small edit. ".repeat(160),
      },
      { index: 1, id: `latest_${suffix}`, role: "user", text: "Continue toward the first focused edit." },
    ];

    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("one"),
    });
    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("two"),
    });
    const third = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("three"),
    });

    expect(third.keepIndexes).toEqual([0, 1]);
    expect(third.injectedMessages).toEqual([]);
    expect(["native", "minimal"]).toContain(third.replaceStrategy.policyMode);
    expect(third.replaceStrategy.reason).toContain("before the first edit");
    expect(third.replaceStrategy.adaptiveDecision.scores.preEditExploration).toBe(true);
  }, 20_000);

  test("adaptive does not treat python diagnostics as first write progress", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "5000",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "7000",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "700",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
      CTX_OPENCODE_REPLACE_INJECT_MIN_NET_SAVINGS: "100000",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-python-diagnostic-session";

    for (let index = 0; index < 3; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `inspect_read_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `src/candidate${index}.ts` }
          : { pattern: "target behavior", path: "src" },
        output: `inspection result ${index}`,
      });
    }

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "inspect_python_diagnostic",
      toolName: "bash",
      input: {
        command: "python -c \"print('inspect only')\"",
      },
      output: "inspection result",
    });

    for (let index = 0; index < 3; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `inspect_more_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: {
          filePath: `src/extra${index}.ts`,
        },
        output: `more inspection result ${index}`,
      });
    }

    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: [
        {
          index: 0,
          id: "assistant_history",
          role: "assistant",
          text: "I inspected likely files and need to make the first focused edit. ".repeat(180),
        },
        { index: 1, id: "latest_user", role: "user", text: "Continue toward the first focused edit." },
      ],
    });

    expect(result.keepIndexes).toEqual([0, 1]);
    expect(result.injectedMessages).toEqual([]);
    expect(["native", "minimal"]).toContain(result.replaceStrategy.policyMode);
    expect(result.replaceStrategy.reason).toContain("before the first edit");
    expect(result.replaceStrategy.adaptiveDecision.scores.preEditExploration).toBe(true);
  }, 20_000);

  test("adaptive preserves native prompt after write progress without new errors", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET: "6000",
      CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET: "9000",
      CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET: "900",
      CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD: "10",
      CTX_OPENCODE_REPLACE_INJECT_MIN_NET_SAVINGS: "100000",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-post-write-native-session";

    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "edit_after_progress",
      toolName: "edit",
      input: {
        filePath: "src/handler.ts",
        oldString: "old behavior",
        newString: "new behavior",
      },
      output: "edited",
    });
    await postJson(`${baseUrl}/v1/tool/event`, {
      directory,
      opencodeSessionId: sessionId,
      phase: "after",
      callId: "verify_after_progress",
      toolName: "bash",
      input: {
        command: "pytest tests/test_handler.py -q",
      },
      output: "1 passed",
      isError: false,
    });
    for (let index = 0; index < 3; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `inspect_after_progress_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `src/handler${index}.ts` }
          : { pattern: "new behavior", path: "src" },
        output: `inspection result ${index}`,
      });
    }

    const messages = (suffix: string) => [
        {
          index: 0,
          id: `assistant_history_${suffix}`,
          role: "assistant",
          text: "I made the focused patch and verified the targeted behavior. ".repeat(220),
        },
        { index: 1, id: `latest_user_${suffix}`, role: "user", text: "Continue only if more work is necessary." },
      ];

    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: messages("one"),
    });
    await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: messages("two"),
    });
    const result = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: messages("three"),
    });

    expect(result.keepIndexes).toEqual([0, 1]);
    expect(result.injectedMessages).toEqual([]);
    expect(["native", "minimal"]).toContain(result.replaceStrategy.policyMode);
    expect(result.replaceStrategy.reason).toContain("after write progress");
    expect(result.replaceStrategy.adaptiveDecision.scores.postWriteConvergence).toBe(true);
  }, 20_000);

  test("adaptive injects a tiny progress hint for exploration-heavy stalls", async () => {
    const port = allocateDaemonPort();
    const daemon = startDaemon(port, {
      CTX_OPENCODE_REPLACE_BEHAVIOR: "adaptive",
      CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MIN_CALLS: "6",
      CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MAX_TOKENS: "120",
    });
    daemonProcesses.push(daemon);
    const baseUrl = `http://127.0.0.1:${port}`;

    await waitForHealth(baseUrl, daemon.stderr);

    const directory = path.resolve("E:/vibecoding/sdk/v2/ContextWeave");
    const sessionId = "daemon-adaptive-progress-hint-session";

    for (let index = 0; index < 8; index += 1) {
      await postJson(`${baseUrl}/v1/tool/event`, {
        directory,
        opencodeSessionId: sessionId,
        phase: "after",
        callId: `inspect_stall_${index}`,
        toolName: index % 2 === 0 ? "read" : "grep",
        input: index % 2 === 0
          ? { filePath: `D:/workspace/repo/src/account${index}.ts` }
          : { pattern: "emailConfirmExpiry", path: "src" },
        output: `inspection result ${index}`,
      });
    }

    const buildMessages = (suffix: string) => [
      { index: 0, id: `latest_${suffix}`, role: "user", text: "Fix the account confirmation behavior." },
    ];

    for (const suffix of ["one", "two", "three", "four", "five"]) {
      await postJson(`${baseUrl}/v1/context/messages`, {
        directory,
        opencodeSessionId: sessionId,
        contextMode: "replace",
        messages: buildMessages(suffix),
      });
    }
    const sixth = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("six"),
    });

    expect(sixth.keepIndexes).toEqual([0]);
    expect(sixth.replaceStrategy.policyMode).toBe("progress-hint");
    expect(sixth.injectedMessages).toHaveLength(1);
    expect(sixth.injectedMessages[0].text).toContain("[CTX_PROGRESS_HINT]");
    expect(sixth.injectedMessages[0].text).toContain("src/account");
    expect(sixth.injectedTokenEstimate).toBeGreaterThan(0);
    expect(sixth.injectedTokenEstimate).toBeLessThanOrEqual(120);
    expect(sixth.replaceStrategy.adaptiveDecision.scores.trajectoryHealth.explorationStallRisk).toBe(true);

    const seventh = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("seven"),
    });
    const eighth = await postJson(`${baseUrl}/v1/context/messages`, {
      directory,
      opencodeSessionId: sessionId,
      contextMode: "replace",
      messages: buildMessages("eight"),
    });

    expect(seventh.replaceStrategy.policyMode).toBe("progress-hint");
    expect(eighth.replaceStrategy.policyMode).toBe("minimal");
    expect(eighth.injectedMessages).toEqual([]);
    expect(eighth.replaceStrategy.reason).toContain("repeated progress hints");
    expect(eighth.replaceStrategy.adaptiveDecision.scores.progressHintExhausted).toBe(true);
  }, 20_000);

  test("records usage metrics through the OpenCode daemon", async () => {
    const port = allocateDaemonPort();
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
  const root = process.cwd();
  const loaderPath = pathToFileURL(path.resolve(root, "scripts/ctx-node-loader.mjs")).href;
  const stderr: string[] = [];
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--loader", loaderPath, "scripts/opencode-platform-daemon.mjs"],
    {
      cwd: root,
      env: {
        ...process.env,
        CTX_OPENCODE_REPLACE_BEHAVIOR: "guarded",
        ...env,
        CTX_OPENCODE_DAEMON_PORT: String(port),
        CTX_OPENCODE_DAEMON_STATE_DIR: path.join(
          tmpdir(),
          `ctx-opencode-daemon-test-${port}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        ),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stderr?.on("data", (chunk) => {
    stderr.push(String(chunk));
  });
  return { child, stderr };
}

function allocateDaemonPort(): number {
  return nextDaemonPort++;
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
