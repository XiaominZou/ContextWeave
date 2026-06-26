import path from "node:path";

const BASE_URL = process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL || "http://127.0.0.1:4317";
const CONTEXT_MODE = process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE || "inject";
const REPLACE_BEHAVIOR = process.env.CTX_OPENCODE_REPLACE_BEHAVIOR || "guarded";
const NOOP = process.env.CTX_OPENCODE_NOOP === "1" || REPLACE_BEHAVIOR === "noop";
const OBSERVE_ONLY = process.env.CTX_OPENCODE_OBSERVE_ONLY === "1" || REPLACE_BEHAVIOR === "tap";
const ASYNC_CONTEXT_PLANNING = process.env.CTX_OPENCODE_ASYNC_CONTEXT_PLANNING === "1" || REPLACE_BEHAVIOR === "shadow";
const ASYNC_OBSERVATION_EVENTS = process.env.CTX_OPENCODE_ASYNC_OBSERVATION_EVENTS === "1" || REPLACE_BEHAVIOR === "shadow";
const NATIVE_BYPASS_TOKEN_THRESHOLD = Number(process.env.CTX_OPENCODE_NATIVE_BYPASS_TOKEN_THRESHOLD || "3000");
const TRANSPARENT_NATIVE_BYPASS = process.env.CTX_OPENCODE_TRANSPARENT_NATIVE_BYPASS === "1" || REPLACE_BEHAVIOR === "adaptive";
const ADAPTIVE_CONTROL_BLOCK = process.env.CTX_OPENCODE_ADAPTIVE_CONTROL_BLOCK === "1";
const RUNTIME_OFFLOAD_REENTRY = process.env.CTX_OPENCODE_RUNTIME_OFFLOAD_REENTRY === "1";
const BENCHMARK_RUN_ID = process.env.CTX_BENCHMARK_RUN_ID || process.env.SWE_BENCH_RUN_ID || "";
const SWE_INSTANCE_ID = process.env.CTX_SWE_INSTANCE_ID || process.env.SWE_INSTANCE_ID || "";
const BENCHMARK_VARIANT = process.env.CTX_BENCHMARK_VARIANT || process.env.SWE_BENCH_VARIANT || "";

export default async function (input) {
  const directory = input?.directory || process.cwd();
  let activeOpenCodeSessionId;
  const transparentNativeBypassBySession = new Map();
  const runtimeTransparentLockBySession = new Map();
  const observedSignalsBySession = new Map();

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

  function enqueuePost(route, payload, options = {}) {
    void tryPost(route, payload, options);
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
      "For code edits, keep the patch focused: do not reformat, rewrite, reorder imports, or touch generated artifacts unless required by the user request.",
      "Prefer the smallest local edit over rewriting whole files; preserve existing formatting, quotes, import layout, and line endings.",
      "When using an edit tool, replace the smallest exact string that implements the fix; avoid replacing an entire function or file for a one-line change.",
      "[/CTX_PLATFORM_CONTROL]",
    ].join("\n");
  }

  function sessionKey(hookInput) {
    return readSessionId(hookInput ?? {}) || "__default__";
  }

  function setTransparentNativeBypass(hookInput, active) {
    if (!TRANSPARENT_NATIVE_BYPASS) {
      return;
    }
    transparentNativeBypassBySession.set(sessionKey(hookInput), active === true);
  }

  function isTransparentNativeBypassActive(hookInput) {
    return TRANSPARENT_NATIVE_BYPASS && transparentNativeBypassBySession.get(sessionKey(hookInput)) === true;
  }

  function lockRuntimeTransparentBypass(hookInput) {
    runtimeTransparentLockBySession.set(sessionKey(hookInput), true);
  }

  function isRuntimePromptTransparentLocked(hookInput) {
    return runtimeTransparentLockBySession.get(sessionKey(hookInput)) === true;
  }

  function runtimeBypassMode(hookInput) {
    return RUNTIME_OFFLOAD_REENTRY && isRuntimePromptTransparentLocked(hookInput) ? "offload-only" : undefined;
  }

  function recordObservedSignal(hookInput) {
    const key = sessionKey(hookInput);
    observedSignalsBySession.set(key, (observedSignalsBySession.get(key) ?? 0) + 1);
  }

  function hasObservedTrajectory(hookInput) {
    return (observedSignalsBySession.get(sessionKey(hookInput)) ?? 0) > 0;
  }

  function shouldAttachReplaceControlBlock() {
    if (CONTEXT_MODE !== "replace") {
      return false;
    }
    if (REPLACE_BEHAVIOR === "adaptive") {
      return ADAPTIVE_CONTROL_BLOCK;
    }
    return ["guarded", "force"].includes(REPLACE_BEHAVIOR);
  }

  function estimateTokens(text) {
    return Math.ceil(String(text || "").length / 4);
  }

  function shouldBypassSmallNativePrompt(messages) {
    if (CONTEXT_MODE !== "replace" || REPLACE_BEHAVIOR === "force" || REPLACE_BEHAVIOR === "shadow") {
      return false;
    }
    if (!Number.isFinite(NATIVE_BYPASS_TOKEN_THRESHOLD) || NATIVE_BYPASS_TOKEN_THRESHOLD <= 0) {
      return false;
    }
    if (hasRuntimeFailureEvidence(messages)) {
      return false;
    }
    const text = messages.map((message) => partsToText(message?.parts)).join("\n");
    return estimateTokens(text) <= NATIVE_BYPASS_TOKEN_THRESHOLD;
  }

  function hasRuntimeFailureEvidence(messages) {
    return messages.some((message) => {
      const role = messageRole(message);
      if (role === "user") {
        return false;
      }
      const text = partsToText(message?.parts);
      return /\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text);
    });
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
      if (NOOP) {
        return;
      }
      if (!Array.isArray(output?.messages) || output.messages.length === 0) {
        return;
      }

      const usage = extractUsage(hookInput, output);
      if (usage) {
        const payload = bindingPayload({ hookInput, usage });
        if (ASYNC_OBSERVATION_EVENTS || OBSERVE_ONLY) {
          enqueuePost("/v1/run/usage", payload);
        } else {
          await tryPost("/v1/run/usage", payload);
        }
      }
      if (OBSERVE_ONLY) {
        return;
      }

      const contextMode = CONTEXT_MODE === "replace" ? "replace" : "inject";
      if (isRuntimePromptTransparentLocked(hookInput) && !RUNTIME_OFFLOAD_REENTRY) {
        return;
      }
      if (contextMode === "replace" && shouldBypassSmallNativePrompt(output.messages) && !hasObservedTrajectory(hookInput)) {
        setTransparentNativeBypass(hookInput, true);
        return;
      }
      setTransparentNativeBypass(hookInput, false);
      const contextPayload = bindingPayload({
        hookInput,
        model: hookInput?.model?.id || hookInput?.model?.name || null,
        callId: hookInput?.callID || hookInput?.callId || null,
        messageId: hookInput?.messageID || hookInput?.messageId || null,
        contextMode,
        replaceBehavior: REPLACE_BEHAVIOR,
        runtimeBypassMode: runtimeBypassMode(hookInput),
        messages: sanitizeMessages(output.messages),
      });
      if (ASYNC_CONTEXT_PLANNING) {
        enqueuePost("/v1/context/messages", contextPayload, { timeoutMs: 10000 });
        return;
      }
      const result = await tryPost("/v1/context/messages", contextPayload);

      if (!result || contextMode !== "replace" || !Array.isArray(result.keepIndexes)) {
        return;
      }
      if (REPLACE_BEHAVIOR === "shadow") {
        return;
      }
      if (result?.replaceStrategy?.policyMode === "runtime-bypass") {
        lockRuntimeTransparentBypass(hookInput);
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
      if (NOOP) {
        return;
      }
      if (OBSERVE_ONLY) {
        const usage = extractUsage(hookInput, output);
        if (usage) {
          enqueuePost("/v1/run/usage", bindingPayload({ hookInput, usage }), { timeoutMs: 2000 });
        }
        return;
      }
      const text = partsToText(output?.parts);
      const parts = sanitizeParts(output?.parts);
      if (!text && parts.length === 0) {
        return;
      }
      const role =
        typeof output?.role === "string" ? output.role :
        typeof hookInput?.role === "string" ? hookInput.role :
        undefined;
      const messagePayload = bindingPayload({
        hookInput,
        role,
        text,
        parts,
      });
      recordObservedSignal(hookInput);
      if (ASYNC_OBSERVATION_EVENTS) {
        enqueuePost("/v1/chat/message", messagePayload, { timeoutMs: 2000 });
      } else {
        await tryPost("/v1/chat/message", messagePayload, { timeoutMs: 2000 });
      }
      const usage = extractUsage(hookInput, output);
      if (usage) {
        const usagePayload = bindingPayload({ hookInput, usage });
        if (ASYNC_OBSERVATION_EVENTS) {
          enqueuePost("/v1/run/usage", usagePayload, { timeoutMs: 2000 });
        } else {
          await tryPost("/v1/run/usage", usagePayload, { timeoutMs: 2000 });
        }
      }
    },
    "experimental.chat.system.transform": async (hookInput, output) => {
      if (NOOP) {
        return;
      }
      if (isRuntimePromptTransparentLocked(hookInput)) {
        return;
      }
      if (!Array.isArray(output.system)) {
        output.system = [];
      }
      if (CONTEXT_MODE === "replace") {
        if (shouldAttachReplaceControlBlock()) {
          output.system.push(platformControlBlock());
        }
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
      if (NOOP) {
        return;
      }
      if (OBSERVE_ONLY) {
        return;
      }
      const payload = bindingPayload({
        hookInput,
        phase: "before",
        callId: hookInput?.callID || hookInput?.callId || hookInput?.toolCallID || hookInput?.toolCallId || null,
        toolName: hookInput?.tool || hookInput?.name || hookInput?.toolName || output?.tool || output?.name || null,
        input: sanitizeValue(hookInput?.input ?? hookInput?.arguments ?? output?.input, 0),
      });
      recordObservedSignal(hookInput);
      if (ASYNC_OBSERVATION_EVENTS) {
        enqueuePost("/v1/tool/event", payload, { timeoutMs: 2000 });
      } else {
        await tryPost("/v1/tool/event", payload, { timeoutMs: 2000 });
      }
    },
    "tool.execute.after": async (hookInput, output) => {
      if (NOOP) {
        return;
      }
      if (OBSERVE_ONLY) {
        return;
      }
      const payload = bindingPayload({
        hookInput,
        phase: "after",
        callId: hookInput?.callID || hookInput?.callId || hookInput?.toolCallID || hookInput?.toolCallId || output?.callID || output?.callId || null,
        toolName: hookInput?.tool || hookInput?.name || hookInput?.toolName || output?.tool || output?.name || output?.toolName || null,
        input: sanitizeValue(hookInput?.input ?? hookInput?.arguments ?? output?.input ?? output?.arguments, 0),
        output: sanitizeValue(output, 0),
        isError: output?.isError === true || output?.error === true,
      });
      recordObservedSignal(hookInput);
      if (ASYNC_OBSERVATION_EVENTS) {
        enqueuePost("/v1/tool/event", payload, { timeoutMs: 2000 });
      } else {
        await tryPost("/v1/tool/event", payload, { timeoutMs: 2000 });
      }
    },
  };
}
