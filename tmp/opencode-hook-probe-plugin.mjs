import fs from "node:fs/promises";

const LOG_PATH = process.env.CTX_OPENCODE_HOOK_PROBE_LOG;

async function append(entry) {
  if (!LOG_PATH) {
    return;
  }
  await fs.appendFile(LOG_PATH, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, "utf8");
}

export default async function () {
  return {
    "chat.message": async (hookInput, output) => {
      await append({
        hook: "chat.message",
        sessionID: hookInput?.sessionID ?? null,
        model: hookInput?.model?.id || hookInput?.model?.name || null,
        text:
          Array.isArray(output?.parts)
            ? output.parts
              .map((part) => (part && typeof part === "object" && typeof part.text === "string" ? part.text : ""))
              .filter(Boolean)
              .join("\n")
            : "",
      });
    },
    "experimental.chat.system.transform": async (hookInput, output) => {
      const systemBefore = Array.isArray(output?.system) ? [...output.system] : [];
      await append({
        hook: "experimental.chat.system.transform",
        sessionID: hookInput?.sessionID ?? null,
        model: hookInput?.model?.id || hookInput?.model?.name || null,
        systemCountBefore: systemBefore.length,
      });
      if (Array.isArray(output?.system)) {
        output.system.push(`[HOOK_PROBE ${Date.now()}]`);
      }
    },
  };
}
