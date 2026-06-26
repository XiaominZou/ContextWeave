import { afterEach, describe, expect, test, vi } from "vitest";
import http, { type IncomingMessage, type ServerResponse } from "node:http";

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

describe("OpenCode ContextWeave plugin", () => {
  test("noop loads hooks but never contacts the daemon or mutates OpenCode state", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "noop";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const output = {
        system: ["native system"],
        messages: [
          { info: { id: "first", role: "user" }, parts: [{ type: "text", text: "hello" }] },
        ],
        usage: { inputTokens: 12, outputTokens: 3 },
      };
      const originalMessages = output.messages;

      await hooks["experimental.chat.messages.transform"]({}, output);
      await hooks["experimental.chat.system.transform"]({}, output);
      await hooks["chat.message"]({}, { parts: [{ type: "text", text: "hello" }] });
      await hooks["tool.execute.before"]({ toolCallID: "tool_1", toolName: "Read" }, {});
      await hooks["tool.execute.after"]({ toolCallID: "tool_1", toolName: "Read" }, { output: "done" });

      expect(output.messages).toBe(originalMessages);
      expect(output.system).toEqual(["native system"]);
      expect(calls).toEqual([]);
    } finally {
      await server.close();
    }
  });

  test("shadow records a plan but preserves OpenCode messages byte-for-byte", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "shadow";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const structured = { info: { id: "structured", role: "assistant" }, parts: [{ type: "tool-call", toolName: "Read" }] };
      const output = {
        messages: [
          { info: { id: "first", role: "user" }, parts: [{ type: "text", text: "hello" }] },
          structured,
          { info: { id: "latest", role: "user" }, parts: [{ type: "text", text: "continue" }] },
        ],
      };
      const originalMessages = output.messages;

      await hooks["experimental.chat.messages.transform"]({}, output);

      expect(output.messages).toBe(originalMessages);
      expect(output.messages[1]).toBe(structured);
      await waitForCall(calls, "/v1/context/messages");
      expect(calls.map((call) => call.route)).toContain("/v1/context/messages");
    } finally {
      await server.close();
    }
  });

  test("tap skips context assembly and leaves messages untouched", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "tap";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const output = {
        messages: [
          { info: { id: "first", role: "user" }, parts: [{ type: "text", text: "hello" }] },
        ],
        usage: { inputTokens: 12, outputTokens: 3 },
      };
      const originalMessages = output.messages;

      await hooks["experimental.chat.messages.transform"]({}, output);
      await hooks["tool.execute.before"]({ toolCallID: "tool_1", toolName: "Read" }, {});
      await hooks["tool.execute.after"]({ toolCallID: "tool_1", toolName: "Read" }, { output: "done" });

      expect(output.messages).toBe(originalMessages);
      expect(calls.map((call) => call.route)).not.toContain("/v1/context/messages");
      expect(calls.map((call) => call.route)).not.toContain("/v1/tool/event");
      await waitForCall(calls, "/v1/run/usage");
      expect(calls.map((call) => call.route)).toContain("/v1/run/usage");
    } finally {
      await server.close();
    }
  });

  test("replace bypasses daemon planning for small low-risk native prompts", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "guarded";
      process.env.CTX_OPENCODE_NATIVE_BYPASS_TOKEN_THRESHOLD = "200";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const output = {
        messages: [
          { info: { id: "first", role: "user" }, parts: [{ type: "text", text: "Fix typo." }] },
          { info: { id: "assistant", role: "assistant" }, parts: [{ type: "text", text: "Done." }] },
        ],
      };
      const originalMessages = output.messages;

      await hooks["experimental.chat.messages.transform"]({}, output);

      expect(output.messages).toBe(originalMessages);
      expect(calls.map((call) => call.route)).not.toContain("/v1/context/messages");
    } finally {
      await server.close();
    }
  });

  test("adaptive small prompt bypass preserves native prompt while keeping observation hooks active", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls, {
      keepIndexes: [0],
      injectedMessages: [],
    });
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "adaptive";
      process.env.CTX_OPENCODE_NATIVE_BYPASS_TOKEN_THRESHOLD = "500";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const hookInput = { sessionID: "transparent_session" };
      const output = {
        messages: [
          { info: { id: "first", role: "user" }, parts: [{ type: "text", text: "Fix typo." }] },
        ],
      };
      const originalMessages = output.messages;

      await hooks["experimental.chat.messages.transform"](hookInput, output);
      expect(output.messages).toBe(originalMessages);
      await hooks["tool.execute.before"]({ ...hookInput, toolCallID: "tool_1", toolName: "Read" }, {});
      await hooks["tool.execute.after"]({ ...hookInput, toolCallID: "tool_1", toolName: "Read" }, { output: "large output ".repeat(1000) });
      await hooks["chat.message"](hookInput, { parts: [{ type: "text", text: "I will keep it focused." }] });
      await hooks["experimental.chat.messages.transform"](hookInput, output);

      expect(output.messages).toEqual(originalMessages);
      expect(calls.map((call) => call.route)).toEqual([
        "/v1/tool/event",
        "/v1/tool/event",
        "/v1/chat/message",
        "/v1/context/messages",
      ]);
    } finally {
      await server.close();
    }
  });

  test("adaptive runtime-bypass locks prompt mutation while keeping light observation active", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls, {
      keepIndexes: [0],
      injectedMessages: [],
      replaceStrategy: {
        policyMode: "runtime-bypass",
        reason: "runtime profile guard bypassed platform",
      },
    });
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "adaptive";
      process.env.CTX_OPENCODE_NATIVE_BYPASS_TOKEN_THRESHOLD = "0";
      process.env.CTX_OPENCODE_RUNTIME_OFFLOAD_REENTRY = "1";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const hookInput = { sessionID: "runtime_bypass_session" };
      const output = {
        messages: [
          { info: { id: "latest", role: "user" }, parts: [{ type: "text", text: "Fix the regression after reading the trace." }] },
        ],
      };
      const originalMessages = output.messages;

      await hooks["experimental.chat.messages.transform"](hookInput, output);
      await hooks["tool.execute.before"]({ ...hookInput, toolCallID: "tool_1", toolName: "Read" }, {});
      await hooks["tool.execute.after"]({ ...hookInput, toolCallID: "tool_1", toolName: "Read" }, { output: "large output ".repeat(1000) });
      await hooks["chat.message"](hookInput, { parts: [{ type: "text", text: "I found the issue." }] });
      await hooks["experimental.chat.messages.transform"](hookInput, output);

      expect(output.messages).toBe(originalMessages);
      expect(calls.map((call) => call.route)).toEqual([
        "/v1/context/messages",
        "/v1/tool/event",
        "/v1/tool/event",
        "/v1/chat/message",
        "/v1/context/messages",
      ]);
      expect(calls[4]?.body.runtimeBypassMode).toBe("offload-only");
    } finally {
      await server.close();
    }
  });

  test("replace bypasses small user bug reports even when the problem statement mentions failures", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "guarded";
      process.env.CTX_OPENCODE_NATIVE_BYPASS_TOKEN_THRESHOLD = "500";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const output = {
        messages: [
          { info: { id: "first", role: "user" }, parts: [{ type: "text", text: "pytest failed with AssertionError" }] },
          { info: { id: "latest", role: "user" }, parts: [{ type: "text", text: "Fix it." }] },
        ],
      };
      const originalMessages = output.messages;

      await hooks["experimental.chat.messages.transform"]({}, output);

      expect(output.messages).toBe(originalMessages);
      expect(calls.map((call) => call.route)).not.toContain("/v1/context/messages");
    } finally {
      await server.close();
    }
  });

  test("replace still plans small prompts with assistant or tool failure evidence", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "guarded";
      process.env.CTX_OPENCODE_NATIVE_BYPASS_TOKEN_THRESHOLD = "500";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const output = {
        messages: [
          { info: { id: "first", role: "user" }, parts: [{ type: "text", text: "Fix it." }] },
          { info: { id: "tool", role: "tool" }, parts: [{ type: "text", text: "pytest failed with AssertionError" }] },
        ],
      };

      await hooks["experimental.chat.messages.transform"]({}, output);

      expect(calls.map((call) => call.route)).toContain("/v1/context/messages");
    } finally {
      await server.close();
    }
  });

  test("adaptive replace leaves native system prompt transparent by default", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "adaptive";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const output = {
        system: ["native system"],
      };

      await hooks["experimental.chat.system.transform"]({}, output);

      expect(output.system).toEqual(["native system"]);
      expect(calls.map((call) => call.route)).not.toContain("/v1/context/system");
    } finally {
      await server.close();
    }
  });

  test("replace control block is still available for guarded or explicit adaptive control", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "guarded";

      let plugin = await loadPlugin();
      let hooks = await plugin.default({ directory: process.cwd() });
      let output = {
        system: ["native system"],
      };

      await hooks["experimental.chat.system.transform"]({}, output);

      expect(output.system[0]).toBe("native system");
      expect(output.system[1]).toContain("[CTX_PLATFORM_CONTROL]");
      expect(output.system[1]).toContain("smallest local edit");

      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "adaptive";
      process.env.CTX_OPENCODE_ADAPTIVE_CONTROL_BLOCK = "1";
      plugin = await loadPlugin();
      hooks = await plugin.default({ directory: process.cwd() });
      output = {
        system: ["native system"],
      };

      await hooks["experimental.chat.system.transform"]({}, output);

      expect(output.system[1]).toContain("[CTX_PLATFORM_CONTROL]");
      expect(output.system[1]).toContain("Keep following the native OpenCode system prompt");
      expect(calls.map((call) => call.route)).not.toContain("/v1/context/system");
    } finally {
      await server.close();
    }
  });

  test("inject appends daemon system context while preserving native system entries", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "inject";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });
      const output = {
        system: ["native system"],
      };

      await hooks["experimental.chat.system.transform"]({ model: { id: "gpt-test" }, callID: "call_1" }, output);

      expect(output.system[0]).toBe("native system");
      expect(output.system[1]).toContain("[CTX_PLATFORM]");
      expect(output.system[1]).toContain("[TASK CANVAS]");
      expect(output.system[1]).toContain("[/CTX_PLATFORM]");
      expect(calls.map((call) => call.route)).toContain("/v1/context/system");
      expect(calls.find((call) => call.route === "/v1/context/system")?.body.contextMode).toBe("inject");
    } finally {
      await server.close();
    }
  });

  test("tool after hook preserves output input fallback for daemon trajectory analysis", async () => {
    const calls: Array<{ route: string; body: any }> = [];
    const server = await startStubServer(calls);
    try {
      process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL = server.baseUrl;
      process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE = "replace";
      process.env.CTX_OPENCODE_REPLACE_BEHAVIOR = "guarded";

      const plugin = await loadPlugin();
      const hooks = await plugin.default({ directory: process.cwd() });

      await hooks["tool.execute.after"](
        { toolCallID: "tool_edit_1", toolName: "edit" },
        {
          input: {
            filePath: "src/handler.ts",
            oldString: "old behavior",
            newString: "new behavior",
          },
          output: "edited",
        },
      );

      const toolCall = calls.find((call) => call.route === "/v1/tool/event");
      expect(toolCall?.body).toEqual(
        expect.objectContaining({
          phase: "after",
          callId: "tool_edit_1",
          toolName: "edit",
          input: expect.objectContaining({
            filePath: "src/handler.ts",
            oldString: "old behavior",
            newString: "new behavior",
          }),
        }),
      );
    } finally {
      await server.close();
    }
  });
});

async function loadPlugin(): Promise<any> {
  vi.resetModules();
  const specifier = "../../../../plugins/opencode/ctx-platform-plugin.mjs";
  return await import(specifier);
}

async function startStubServer(
  calls: Array<{ route: string; body: any }>,
  responseBody: Record<string, unknown> = {},
): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const server = http.createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const body = await readBody(request);
    calls.push({
      route: request.url ?? "",
      body: body ? JSON.parse(body) : undefined,
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      ok: true,
      system: "[TASK CANVAS]\nGoal: fix bug",
      keepIndexes: [0, 2],
      injectedMessages: [{ id: "ctx", role: "user", text: "platform context" }],
      ...responseBody,
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("stub server failed to allocate a port");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function waitForCall(calls: Array<{ route: string; body: any }>, route: string): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 1000) {
    if (calls.some((call) => call.route === route)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${route}; saw ${calls.map((call) => call.route).join(", ")}`);
}
