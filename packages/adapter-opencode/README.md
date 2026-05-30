# @ctx/adapter-opencode

OpenCode runtime integration package.

## Responsibilities

- supports the transparent OpenCode integration paths used by the platform
- keeps the legacy CLI adapter available for fallback, benchmarks, and contract coverage
- renders OpenCode-specific invocation payloads where an adapter boundary is still needed
- normalizes OpenCode raw events into canonical platform events
- wires MCP bridge configuration for memory and platform task tools
- overlays a temporary OpenCode plugin config for the legacy CLI path when platform-owned context must be injected

## Recommended Use

For normal OpenCode usage, install the local OpenCode plugin and run the platform daemon:

```powershell
npm run opencode:install-plugin
npm run opencode:daemon
```

That path lets OpenCode remain the user-facing runtime while the platform daemon provides system context through OpenCode chat hooks before each model call.

For platform-hosted execution, use `OpenCodePlatformHost` with `platform.runtime.bridge`. This lets the platform prepare canonical runs, assemble context, ingest normalized OpenCode output, and finalize the run through the transparent bridge.

```ts
import { createContextPlatform } from "@ctx/client";
import { OpenCodePlatformHost } from "@ctx/adapter-opencode";

const platform = createContextPlatform({ store, memory });
const host = new OpenCodePlatformHost(options);

const handle = await host.startRun({
  bridge: platform.runtime.bridge,
  workspaceId,
  sessionId,
  taskId,
  capabilityPolicy,
  metadata: { prompt },
});
```

The older `OpenCodeAdapter` remains available for compatibility and benchmark baselines. It spawns `opencode run --format json` and, for `context: "inject"` or `context: "replace"`, creates a per-run temporary config overlay that injects the platform snapshot through OpenCode's `experimental.chat.system.transform` hook.

## Notes

This package is runtime-specific. Business code should still interact only with `@ctx/client`.

## Adapter Variants

- `OpenCodePlatformHost`: preferred platform-hosted path using `platform.runtime.bridge` and OpenCode server APIs
- `plugins/opencode/ctx-platform-plugin.mjs` + `scripts/opencode-platform-daemon.mjs`: preferred direct-install path for normal OpenCode sessions
- `OpenCodeHostAdapter`: compatibility layer around the host-backed implementation
- `OpenCodeAdapter`: legacy CLI fallback using `opencode run --format json`; useful for contract tests, smoke tests, and benchmarks
