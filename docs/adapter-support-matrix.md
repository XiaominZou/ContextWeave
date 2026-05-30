# Adapter Support Matrix

This document tracks the current platform capability model by runtime path. For OpenCode, the mainline is transparent context ownership through hooks/daemon or platform-hosted bridge execution. The black-box CLI adapter remains available as a fallback and benchmark baseline.

It should be read together with:

- [Architecture](/e:/vibecoding/sdk/V1/docs/architecture.md)
- [Current Code Architecture](/e:/vibecoding/sdk/V1/docs/current-code-architecture.md)
- [OpenCode Direct Install](/e:/vibecoding/sdk/V1/docs/opencode-direct-install.md)
- [Transparent Runtime Integration](/e:/vibecoding/sdk/V1/docs/transparent-runtime-integration.md)

## OpenCode Runtime Paths

Current sources:

- [ctx-platform-plugin.mjs](/e:/vibecoding/sdk/V1/plugins/opencode/ctx-platform-plugin.mjs)
- [opencode-platform-daemon.mjs](/e:/vibecoding/sdk/V1/scripts/opencode-platform-daemon.mjs)
- [opencode-platform-host.ts](/e:/vibecoding/sdk/V1/packages/adapter-opencode/src/opencode-platform-host.ts)
- [opencode-host-adapter.ts](/e:/vibecoding/sdk/V1/packages/adapter-opencode/src/opencode-host-adapter.ts)
- [opencode-adapter.ts](/e:/vibecoding/sdk/V1/packages/adapter-opencode/src/opencode-adapter.ts)

### Path Matrix

| Path | Role | Status | Notes |
| --- | --- | --- | --- |
| Plugin + daemon | Mainline for normal OpenCode sessions | active prototype | OpenCode stays user-facing. The plugin sends chat messages to the daemon and asks for system context before each model call. Daemon state is currently in-memory. |
| `OpenCodePlatformHost` | Mainline for platform-hosted OpenCode runs | active prototype | Uses `platform.runtime.bridge.prepareRun/ingestEvent/finalizeRun` around OpenCode server/API execution. Preferred programmatic direction. |
| `OpenCodeHostAdapter` | Compatibility host wrapper | compatibility | Kept around the host-backed implementation. Prefer `OpenCodePlatformHost` for new platform-hosted work. |
| `OpenCodeAdapter` | Legacy black-box CLI fallback | supported fallback | Spawns `opencode run --format json`; useful for contract tests, real smoke checks, and benchmark baseline runs. Not the OpenCode product mainline. |

### Capability Matrix

| Capability | Plugin + daemon | OpenCodePlatformHost | OpenCodeAdapter fallback |
| --- | --- | --- | --- |
| Context `native` | supported | supported | supported |
| Context `inject` | mainline via `experimental.chat.system.transform` | mainline via platform-prepared system prompt | fallback via temporary plugin overlay |
| Context `replace` | supported by context mode env | supported by platform-prepared prompt shape | fallback via temporary plugin overlay |
| Memory `off` | supported | supported | supported |
| Memory `platform` | active through daemon context assembly | active through bridge context assembly | partial via injected snapshot |
| Memory `tool-bridge` | supplemental | supplemental MCP registration | supplemental MCP wiring |
| Tasks `observe-native` | supported | supported | supported |
| Tasks `mirror-native` | basic message/task syncing | normalized event/task mirroring | todo-style event mirroring |
| Tasks `platform-tools` | supplemental | supplemental bridge tools | supplemental MCP tools |
| Artifacts `observe` | event-observable where exposed | event-observable where exposed | event-observable where exposed |
| Artifacts `capture-store` | not full OpenCode support yet | not full OpenCode support yet | not supported; adapter declares observe-only |
| Checkpoint | platform transparent metadata path | supported through bridge metadata | not adapter-supported |
| Resume | platform transparent resume preparation | supported through bridge preparation | not adapter-supported |

## Practical Validation Focus

Use the transparent paths to validate the mainline:

- plugin + daemon system-context injection during normal OpenCode sessions
- `OpenCodePlatformHost` around `platform.runtime.bridge`
- daemon turn anchoring, working state, long-range folds, and memory recall

Keep the CLI adapter validation for fallback health:

- canonical run lifecycle through `opencode run --format json`
- raw-event normalization
- process integration and contract coverage
- benchmark baseline comparisons

OpenCode is not yet complete for:

- replacing native OpenCode session/message/todo persistence
- stable persisted daemon state
- strict end-to-end native task ownership
- OpenCode-side `artifacts=capture-store`
- fully stable real-session validation across all local OpenCode installations

## Current Validation Entry Points

- Direct install:
  - [opencode-direct-install.md](/e:/vibecoding/sdk/V1/docs/opencode-direct-install.md)
- Plugin daemon tests:
  - [opencode-platform-daemon.test.ts](/e:/vibecoding/sdk/V1/packages/client/src/__tests__/opencode-platform-daemon.test.ts)
- Transparent bridge tests:
  - [transparent-runtime-bridge.test.ts](/e:/vibecoding/sdk/V1/packages/client/src/__tests__/transparent-runtime-bridge.test.ts)
- Host path tests:
  - [host.integration.test.ts](/e:/vibecoding/sdk/V1/packages/adapter-opencode/src/__tests__/host.integration.test.ts)
- CLI fallback tests:
  - [contract.test.ts](/e:/vibecoding/sdk/V1/packages/adapter-opencode/src/__tests__/contract.test.ts)
  - [process.integration.test.ts](/e:/vibecoding/sdk/V1/packages/adapter-opencode/src/__tests__/process.integration.test.ts)
  - [real-smoke.test.ts](/e:/vibecoding/sdk/V1/packages/adapter-opencode/src/__tests__/real-smoke.test.ts)

Run the direct-install path with:

```powershell
npm run opencode:install-plugin
npm run opencode:daemon
```

Run the CLI fallback real smoke test with:

```powershell
$env:CTX_ENABLE_REAL_OPENCODE_SMOKE='1'
cmd /c npx vitest run packages\adapter-opencode\src\__tests__\real-smoke.test.ts
```

## Other Adapters

The platform capability model is runtime-agnostic. OpenCode currently has the richest set of runtime paths in this repository, while OpenClaw is the cleaner target for a true SDK-shaped transparent runtime.
