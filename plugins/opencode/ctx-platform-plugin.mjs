#!/usr/bin/env node
import path from "node:path";

const BASE_URL = process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL || "http://127.0.0.1:4317";
const CONTEXT_MODE = process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE || "inject";
const BENCHMARK_RUN_ID = process.env.CTX_BENCHMARK_RUN_ID || process.env.SWE_BENCH_RUN_ID || "";
const SWE_INSTANCE_ID = process.env.CTX_SWE_INSTANCE_ID || process.env.SWE_INSTANCE_ID || "";
const BENCHMARK_VARIANT = process.env.CTX_BENCHMARK_VARIANT || process.env.SWE_BENCH_VARIANT || "";

export default async function (input) {
  const directory = input?.directory || process.cwd();
  let activeOpenCodeSessionId;

  async function post(route, payload, options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 10000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const response = await fetch(`${BASE_URL}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify(payload),
    }).finally(() => clearTimeout(timer));

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`ctx platform daemon request failed: ${response.status} ${text}`);
    }

    return response.json();
  }

  async function tryPost(route, payload, options = {}) {
    try {
      return await post(route, payload, options);
    } catch (error) {
      if (process.env.CTX_OPENCODE_PLUGIN_STRICT === "1") {
        throw error;
      }
      return undefined;
    }
  }

  function readSessionId(input) {
    const sessionId = typeof input?.sessionID === "string" && input.sessionID.trim()
      ? input.sessionID.trim()
      : typeof input?.sessionId === "string" && input.sessionId.trim()
        ? input.sessionId.trim()
        : undefined;
    if (sessionId) {
      activeOpenCodeSessionId = sessionId;
      return sessionId;
    }
    return activeOpenCodeSessionId;
  }

  function bindingPayload(extra = {}) {
    const opencodeSessionId = extra.opencodeSessionId || readSessionId(extra.hookInput);
    return {
      directory,
      benchmarkRunId: BENCHMARK_RUN_ID || undefined,
      instanceId: SWE_INSTANCE_ID || undefined,
      variant: BENCHMARK_VARIANT || undefined,
      ...extra,
      hookInput: undefined,
      opencodeSessionId,
    };
  }

  function partsToText(parts) {
    if (!Array.isArray(parts)) {
      return "";
    }
    return parts
      .map((part) => {
        if (part && typeof part === "object" && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  function messageRole(message) {
    return (
      typeof message?.info?.role === "string" ? message.info.role :
      typeof message?.role === "string" ? message.role :
      undefined
    );
  }

  function messageId(message, index) {
    return (
      typeof message?.info?.id === "string" ? message.info.id :
      typeof message?.info?.messageID === "string" ? message.info.messageID :
      typeof message?.info?.messageId === "string" ? message.info.messageId :
      typeof message?.id === "string" ? message.id :
      `message_${index}`
    );
  }

  function sanitizeMessages(messages) {
    if (!Array.isArray(messages)) {
      return [];
    }
    return messages.map((message, index) => {
      const parts = sanitizeParts(message?.parts);
      return {
        index,
        id: messageId(message, index),
        role: messageRole(message),
        text: partsToText(message?.parts),
        parts,
      };
    });
  }

  function sanitizeParts(parts) {
    if (!Array.isArray(parts)) {
      return [];
    }
    return parts
      .map((part) => sanitizeValue(part, 0))
      .filter((part) => part !== undefined);
  }

  function sanitizeSystem(system) {
    if (!Array.isArray(system)) {
      return [];
    }
    return system
      .filter((entry) => typeof entry === "string" && entry.trim())
      .map((entry) => entry.trim().slice(0, 12000));
  }

  function platformControlBlock() {
    return [
      "[CTX_PLATFORM_CONTROL]",
      "ContextWeave manages runtime history, tool-result context, and prior conversation loaded into messages for this call.",
      "Keep following the native OpenCode system prompt, tool rules, permissions, and safety constraints.",
      "[/CTX_PLATFORM_CONTROL]",
    ].join("\n");
  }

  function toOpenCodeMessage(message) {
    const role = typeof message?.role === "string" && message.role.trim() ? message.role.trim() : "user";
    const text = typeof message?.text === "string" ? message.text.trim() : "";
    if (!text) {
      return undefined;
    }
    return {
      info: {
        id: typeof message.id === "string" ? message.id : undefined,
        role,
      },
      parts: [
        {
          type: "text",
          text,
        },
      ],
    };
  }

  function sanitizeValue(value, depth) {
    if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      return value;
    }
    if (depth >= 3) {
      return undefined;
    }
    if (Array.isArray(value)) {
      return value
        .map((item) => sanitizeValue(item, depth + 1))
        .filter((item) => item !== undefined);
    }
    if (typeof value === "object") {
      const result = {};
      for (const [key, nested] of Object.entries(value)) {
        const sanitized = sanitizeValue(nested, depth + 1);
        if (sanitized !== undefined) {
          result[key] = sanitized;
        }
      }
      return result;
    }
    return undefined;
  }

  function extractUsage(...values) {
    for (const value of values) {
      const usage = extractUsageFromValue(value);
      if (usage) {
        return usage;
      }
    }
    return undefined;
  }

  function extractUsageFromValue(value) {
    if (!value || typeof value !== "object") {
      return undefined;
    }
    const source = value.usage && typeof value.usage === "object" ? value.usage : value;
    const inputTokens =
      readNumber(source.inputTokens) ??
      readNumber(source.input_tokens) ??
      readNumber(source.promptTokens) ??
      readNumber(source.prompt_tokens) ??
      readNumber(source.tokens?.input);
    const outputTokens =
      readNumber(source.outputTokens) ??
      readNumber(source.output_tokens) ??
      readNumber(source.completionTokens) ??
      readNumber(source.completion_tokens) ??
      readNumber(source.tokens?.output);
    if (inputTokens === undefined && outputTokens === undefined) {
      return undefined;
    }
    return { inputTokens, outputTokens };
  }

  function readNumber(value) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
      return Number(value);
    }
    return undefined;
  }

  return {
    "experimental.chat.messages.transform": async (hookInput, output) => {
      if (!Array.isArray(output?.messages) || output.messages.length === 0) {
        return;
      }

      const contextMode = CONTEXT_MODE === "replace" ? "replace" : "inject";
      const result = await tryPost("/v1/context/messages", bindingPayload({
        hookInput,
        model: hookInput?.model?.id || hookInput?.model?.name || null,
        callId: hookInput?.callID || hookInput?.callId || null,
        messageId: hookInput?.messageID || hookInput?.messageId || null,
        contextMode,
        messages: sanitizeMessages(output.messages),
      }));
      const usage = extractUsage(hookInput, output);
      if (usage) {
        await tryPost("/v1/run/usage", bindingPayload({ hookInput, usage }));
      }

      if (!result || contextMode !== "replace" || !Array.isArray(result.keepIndexes)) {
        return;
      }

      const selected = result.keepIndexes
        .filter((index) => Number.isInteger(index) && index >= 0 && index < output.messages.length)
        .map((index) => output.messages[index]);
      const injected = Array.isArray(result.injectedMessages)
        ? result.injectedMessages.map(toOpenCodeMessage).filter(Boolean)
        : [];
      if (selected.length > 0) {
        const latestUserOffset = [...selected].reverse().findIndex((message) => messageRole(message) === "user");
        if (injected.length === 0 || latestUserOffset < 0) {
          output.messages = [...injected, ...selected];
          return;
        }
        const latestUserIndex = selected.length - 1 - latestUserOffset;
        output.messages = [
          ...selected.slice(0, latestUserIndex),
          ...injected,
          ...selected.slice(latestUserIndex),
        ];
      }
    },
    "chat.message": async (hookInput, output) => {
      const text = partsToText(output?.parts);
      const parts = sanitizeParts(output?.parts);
      if (!text && parts.length === 0) {
        return;
      }
      const role =
        typeof output?.role === "string" ? output.role :
        typeof hookInput?.role === "string" ? hookInput.role :
        undefined;
      await tryPost("/v1/chat/message", bindingPayload({
        hookInput,
        role,
        text,
        parts,
      }), { timeoutMs: 2000 });
      const usage = extractUsage(hookInput, output);
      if (usage) {
        await tryPost("/v1/run/usage", bindingPayload({ hookInput, usage }), { timeoutMs: 2000 });
      }
    },
    "experimental.chat.system.transform": async (hookInput, output) => {
      if (!Array.isArray(output.system)) {
        output.system = [];
      }
      if (CONTEXT_MODE === "replace") {
        output.system.push(platformControlBlock());
        return;
      }

      const result = await tryPost("/v1/context/system", bindingPayload({
        hookInput,
        model: hookInput?.model?.id || hookInput?.model?.name || null,
        callId: hookInput?.callID || hookInput?.callId || null,
        messageId: hookInput?.messageID || hookInput?.messageId || null,
        contextMode: CONTEXT_MODE === "replace" ? "replace" : "inject",
        nativeSystem: sanitizeSystem(output?.system),
      }));
      if (!result) {
        return;
      }
      const systemBlock = typeof result.system === "string" ? result.system.trim() : "";
      if (!systemBlock) {
        return;
      }
      const wrapped = ["[CTX_PLATFORM]", systemBlock, "[/CTX_PLATFORM]"].join("\n");
      output.system.push(wrapped);
    },
    "tool.execute.before": async (hookInput, output) => {
      await tryPost("/v1/tool/event", bindingPayload({
        hookInput,
        phase: "before",
        callId: hookInput?.callID || hookInput?.callId || hookInput?.toolCallID || hookInput?.toolCallId || null,
        toolName: hookInput?.tool || hookInput?.name || hookInput?.toolName || output?.tool || output?.name || null,
        input: sanitizeValue(hookInput?.input ?? hookInput?.arguments ?? output?.input, 0),
      }), { timeoutMs: 2000 });
    },
    "tool.execute.after": async (hookInput, output) => {
      await tryPost("/v1/tool/event", bindingPayload({
        hookInput,
        phase: "after",
        callId: hookInput?.callID || hookInput?.callId || hookInput?.toolCallID || hookInput?.toolCallId || output?.callID || output?.callId || null,
        toolName: hookInput?.tool || hookInput?.name || hookInput?.toolName || output?.tool || output?.name || null,
        input: sanitizeValue(hookInput?.input ?? hookInput?.arguments, 0),
        output: sanitizeValue(output, 0),
        isError: output?.isError === true || output?.error === true,
      }), { timeoutMs: 2000 });
    },
  };
}
