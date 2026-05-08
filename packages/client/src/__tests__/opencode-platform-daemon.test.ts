import { afterEach, describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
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
});

function startDaemon(port: number): { child: ChildProcess; stderr: string[] } {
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
        CTX_OPENCODE_DAEMON_PORT: String(port),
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
