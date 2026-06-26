import path from "node:path";

import { delegateCompactionToRuntime } from "openclaw/plugin-sdk/core";

const DEFAULT_DAEMON_URL = "http://127.0.0.1:4318";
const DEFAULT_PLUGIN_ID = "ctx-platform-openclaw";
const DEFAULT_ENGINE_ID = "ctx-platform";
const DEFAULT_CONTEXT_MODE = "inject";

export default {
  id: DEFAULT_PLUGIN_ID,
  name: "Context Platform OpenClaw",
  description: "Use the Context Platform as OpenClaw's native context engine.",
  kind: "context-engine",
  register(api) {
    const pluginConfig = isRecord(api.pluginConfig) ? api.pluginConfig : {};
    const daemonUrl = trimString(pluginConfig.daemonUrl) || process.env.CTX_OPENCLAW_PLATFORM_DAEMON_URL || DEFAULT_DAEMON_URL;
    const engineId = trimString(pluginConfig.engineId) || process.env.CTX_OPENCLAW_PLATFORM_ENGINE_ID || DEFAULT_ENGINE_ID;
    const workspaceDir = trimString(pluginConfig.workspaceDir) || process.cwd();
    const usePlatformCompaction = Boolean(pluginConfig.usePlatformCompaction);
    const enableHookRecall = Boolean(pluginConfig.enableHookRecall);
    const enableHookCapture = pluginConfig.enableHookCapture !== false;
    const enableAgentEndFallback = Boolean(pluginConfig.enableAgentEndFallback);
    const enableTools = pluginConfig.enableTools !== false;
    const systemPromptOverride = trimString(pluginConfig.systemPromptOverride);
    const contextMode = normalizeContextMode(pluginConfig.contextMode)
      || normalizeContextMode(process.env.CTX_OPENCLAW_PLATFORM_CONTEXT_MODE)
      || DEFAULT_CONTEXT_MODE;
    const pendingOriginalPrompts = new Map();

    api.registerContextEngine(engineId, () => ({
      info: {
        id: engineId,
        name: "Context Platform",
        version: "0.1.0",
        ownsCompaction: false,
      },
      async bootstrap(params) {
        return await postJson(daemonUrl, "/v1/openclaw/context-engine/bootstrap", {
          ...params,
          workspaceDir,
          contextMode,
        });
      },
      async ingest(params) {
        return await postJson(daemonUrl, "/v1/openclaw/context-engine/ingest", {
          ...params,
          workspaceDir,
          contextMode,
        });
      },
      async assemble(params) {
        const result = await postJson(daemonUrl, "/v1/openclaw/context-engine/assemble", {
          ...params,
          workspaceDir,
          contextMode,
        });
        return {
          messages: Array.isArray(result.messages) ? result.messages : params.messages,
          estimatedTokens: typeof result.estimatedTokens === "number" ? result.estimatedTokens : estimateTokens(params.messages),
          systemPromptAddition: typeof result.systemPromptAddition === "string" ? result.systemPromptAddition : undefined,
        };
      },
      async compact(params) {
        if (!usePlatformCompaction) {
          return await delegateCompactionToRuntime(params);
        }
        return await postJson(daemonUrl, "/v1/openclaw/context-engine/compact", {
          ...params,
          workspaceDir,
          contextMode,
        });
      },
      async afterTurn(params) {
        const sessionKey = sessionKeyFor(params);
        const cached = sessionKey ? pendingOriginalPrompts.get(sessionKey) : undefined;
        await postJson(daemonUrl, "/v1/openclaw/context-engine/after-turn", {
          ...params,
          workspaceDir,
          contextMode,
          originalUserText: cached?.text,
          originalUserMessageCount: cached?.messageCount,
        });
        if (sessionKey) {
          pendingOriginalPrompts.delete(sessionKey);
        }
      },
    }));

    if (enableTools && typeof api.registerTool === "function") {
      registerPlatformTools(api, daemonUrl, workspaceDir, contextMode);
    }

    if (typeof api.on === "function") {
      api.on("before_prompt_build", async (event, ctx) => {
        const sessionKey = ctx?.sessionKey || event?.sessionKey || event?.sessionId;
        const prompt = trimString(event?.prompt);
        if (enableHookCapture && sessionKey && prompt) {
          pendingOriginalPrompts.set(String(sessionKey), {
            text: prompt,
            messageCount: Array.isArray(event?.messages) ? event.messages.length : 0,
          });
        }

        if (!enableHookRecall || !prompt) {
          return systemPromptOverride ? { systemPrompt: systemPromptOverride } : undefined;
        }

        const result = await postJson(daemonUrl, "/v1/openclaw/hook/recall", {
          workspaceDir,
          contextMode,
          prompt,
          sessionId: event?.sessionId,
          sessionKey,
          messages: Array.isArray(event?.messages) ? event.messages : [],
          model: event?.model,
        });
        const output = {};
        if (systemPromptOverride) {
          output.systemPrompt = systemPromptOverride;
        }
        if (typeof result.prependContext === "string" && result.prependContext.trim()) {
          output.prependContext = result.prependContext;
        }
        if (typeof result.appendSystemContext === "string" && result.appendSystemContext.trim()) {
          output.appendSystemContext = result.appendSystemContext;
        }
        return Object.keys(output).length ? output : undefined;
      });

      if (enableHookCapture) {
        api.on("agent_end", async (event, ctx) => {
          const sessionKey = ctx?.sessionKey || event?.sessionKey || event?.sessionId;
          if (!sessionKey) {
            return;
          }
          const cached = pendingOriginalPrompts.get(String(sessionKey));
          if (event?.success === false) {
            pendingOriginalPrompts.delete(String(sessionKey));
            return;
          }
          if (!enableAgentEndFallback) {
            return;
          }
          await postJson(daemonUrl, "/v1/openclaw/hook/agent-end", {
            workspaceDir,
            contextMode,
            sessionId: ctx?.sessionId || event?.sessionId,
            sessionKey,
            messages: Array.isArray(event?.messages) ? event.messages : [],
            originalUserText: cached?.text,
            originalUserMessageCount: cached?.messageCount,
            success: event?.success,
          });
          pendingOriginalPrompts.delete(String(sessionKey));
        });
      }
    }
  },
};

function registerPlatformTools(api, daemonUrl, workspaceDir, contextMode) {
  api.registerTool({
    name: "platform_memory_search",
    label: "Platform Memory Search",
    description: "Search Context Platform long-term memory and run experience for the current OpenClaw session.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural language search query." },
        limit: { type: "number", description: "Maximum results to return." },
      },
      required: ["query"],
    },
    async execute(_toolCallId, params) {
      return await postJson(daemonUrl, "/v1/openclaw/memory/search", {
        workspaceDir,
        contextMode,
        query: params?.query,
        limit: params?.limit,
      });
    },
  }, { name: "platform_memory_search" });

  api.registerTool({
    name: "platform_conversation_search",
    label: "Platform Conversation Search",
    description: "Search captured OpenClaw conversation turns stored by the Context Platform.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural language search query." },
        limit: { type: "number", description: "Maximum results to return." },
      },
      required: ["query"],
    },
    async execute(_toolCallId, params) {
      return await postJson(daemonUrl, "/v1/openclaw/conversation/search", {
        workspaceDir,
        contextMode,
        query: params?.query,
        limit: params?.limit,
      });
    },
  }, { name: "platform_conversation_search" });

  api.registerTool({
    name: "platform_canvas_read",
    label: "Platform Canvas Read",
    description: "Read the current Context Platform task canvas and selected DAG references.",
    parameters: {
      type: "object",
      properties: {
        compact: { type: "boolean", description: "Return compact canvas text." },
      },
    },
    async execute(_toolCallId, params) {
      return await postJson(daemonUrl, "/v1/openclaw/canvas/read", {
        workspaceDir,
        contextMode,
        compact: params?.compact,
      });
    },
  }, { name: "platform_canvas_read" });
}

async function postJson(baseUrl, route, payload) {
  const response = await fetch(new URL(route, ensureTrailingSlash(baseUrl)), {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`ctx-platform-openclaw request failed: ${response.status} ${text}`);
  }

  return await response.json();
}

function ensureTrailingSlash(url) {
  return url.endsWith("/") ? url : `${url}/`;
}

function trimString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeContextMode(value) {
  return value === "inject" || value === "replace" ? value : undefined;
}

function isRecord(value) {
  return typeof value === "object" && value !== null;
}

function sessionKeyFor(params) {
  return trimString(params?.sessionKey) || trimString(params?.sessionId);
}

function estimateTokens(messages) {
  if (!Array.isArray(messages)) {
    return 0;
  }
  const text = messages
    .map((message) => {
      if (!isRecord(message)) {
        return "";
      }
      return stringifyContent(message.content);
    })
    .join("\n");
  return Math.ceil(text.length / 4);
}

function stringifyContent(content) {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") {
        return part;
      }
      if (isRecord(part) && typeof part.text === "string") {
        return part.text;
      }
      return "";
    }).join("\n");
  }
  if (isRecord(content) && typeof content.text === "string") {
    return content.text;
  }
  return "";
}
