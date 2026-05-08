#!/usr/bin/env node
import path from "node:path";

const BASE_URL = process.env.CTX_OPENCODE_PLATFORM_DAEMON_URL || "http://127.0.0.1:4317";
const CONTEXT_MODE = process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE || "inject";

export default async function (input) {
  const directory = input?.directory || process.cwd();

  async function post(route, payload) {
    const response = await fetch(`${BASE_URL}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`ctx platform daemon request failed: ${response.status} ${text}`);
    }

    return response.json();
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

  function sanitizeParts(parts) {
    if (!Array.isArray(parts)) {
      return [];
    }
    return parts
      .map((part) => sanitizeValue(part, 0))
      .filter((part) => part !== undefined);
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

  return {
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
      await post("/v1/chat/message", {
        directory,
        opencodeSessionId: hookInput?.sessionID,
        role,
        text,
        parts,
      });
    },
    "experimental.chat.system.transform": async (hookInput, output) => {
      const result = await post("/v1/context/system", {
        directory,
        opencodeSessionId: hookInput?.sessionID,
        model: hookInput?.model?.id || hookInput?.model?.name || null,
        callId: hookInput?.callID || hookInput?.callId || null,
        messageId: hookInput?.messageID || hookInput?.messageId || null,
      });
      const systemBlock = typeof result.system === "string" ? result.system.trim() : "";
      if (!systemBlock) {
        return;
      }
      const wrapped = ["[CTX_PLATFORM]", systemBlock, "[/CTX_PLATFORM]"].join("\n");
      if (CONTEXT_MODE === "replace") {
        output.system = [wrapped];
        return;
      }
      output.system.push(wrapped);
    },
  };
}
