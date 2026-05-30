# Current Code Architecture

## 1. Overall Architecture

```text
User / Business App
  |
  +--> normal OpenCode session
  |      -> OpenCode plugin hooks
  |      -> platform daemon
  |      -> system context before each model call
  |
  +--> platform-hosted run
         -> @ctx/client / platform.runtime.bridge
         -> OpenCodePlatformHost
         -> OpenCode server API
```

The platform remains the canonical owner of `Session`, `Task`, `Run`, memory, summaries, and derived context. OpenCode remains the user-facing agent runtime and execution plane.

`OpenCodeAdapter` still exists, but it is no longer the primary integration story. It is the legacy black-box CLI path used for compatibility, smoke tests, contract coverage, and benchmark baselines.

## 2. Capability Boundary

```text
+-------------------+--------------------------------------------------------------+
| Capability        | Current status                                               |
+-------------------+--------------------------------------------------------------+
| context           | native / inject / replace work                               |
|                   | main OpenCode path injects through hooks or platform host     |
+-------------------+--------------------------------------------------------------+
| memory            | off / platform / tool-bridge work                            |
|                   | platform => preload + retrieval + extraction + consolidation |
|                   | tool-bridge => supplemental on-demand bridge                 |
+-------------------+--------------------------------------------------------------+
| tasks             | observe-native / mirror-native / platform-tools work          |
|                   | native OpenCode todo remains runtime-local mirror for now     |
+-------------------+--------------------------------------------------------------+
| artifacts         | observe / capture-store work in platform core                 |
|                   | OpenCode adapters still declare artifact capture observe-only |
+-------------------+--------------------------------------------------------------+
```

## 3. What Is Already Encapsulated

```text
+---------------------------+--------------------------------------------------+
| Area                      | Current encapsulation                            |
+---------------------------+--------------------------------------------------+
| Canonical model           | Session / Task / Run / Event / MemoryRecordV1_1  |
+---------------------------+--------------------------------------------------+
| Runtime bridge            | prepareRun / ingestEvent / finalizeRun           |
|                           | transparent checkpoint metadata                  |
|                           | canonical run lifecycle around native runtime    |
+---------------------------+--------------------------------------------------+
| Context + memory          | buildContextSnapshot()                           |
|                           | buildSystemContextForCall() for OpenCode hooks   |
|                           | session-level preload cache                      |
|                           | memory=platform retrieval + extraction           |
|                           | task/session consolidation                       |
|                           | run/task/session summaries                       |
|                           | graph-aware pruning and u-fold long-range state  |
+---------------------------+--------------------------------------------------+
| OpenCode integration      | plugin + daemon for normal OpenCode sessions     |
|                           | OpenCodePlatformHost for platform-hosted runs    |
|                           | OpenCodeAdapter as legacy CLI fallback           |
+---------------------------+--------------------------------------------------+
```

## 4. Primary OpenCode Path: Plugin + Daemon

This is the direct-install path for normal OpenCode usage.

```text
OpenCode CLI / UI
  |
  | chat.message hook
  v
ctx-platform-plugin.mjs
  |
  | POST /v1/chat/message
  v
opencode-platform-daemon.mjs
  |
  | store message/evidence/task signals
  v
platform system context service

OpenCode before model call
  |
  | experimental.chat.system.transform hook
  v
ctx-platform-plugin.mjs
  |
  | POST /v1/context/system
  v
opencode-platform-daemon.mjs
  |
  | buildSystemContextForCall()
  v
OpenCode system prompt receives [CTX_PLATFORM] block
```

This path makes OpenCode the interaction shell and keeps platform context assembly behind the scenes.

## 5. Platform-Hosted OpenCode Path

This path is used when platform code starts and owns a canonical run, while OpenCode executes through its server/API surface.

```text
Business App / benchmark
  |
  | OpenCodePlatformHost.startRun()
  v
platform.runtime.bridge.prepareRun()
  |
  | canonical run + context + tool bridge
  v
OpenCodePlatformHost
  |
  | opencode serve + session prompt(system, parts)
  v
OpenCode server/API
  |
  | native output/events
  v
platform.runtime.bridge.ingestEvent()
  |
  | normalize + append events + derive summaries
  v
platform.runtime.bridge.finalizeRun()
```

This is the preferred programmatic OpenCode direction because it uses the transparent bridge lifecycle instead of treating OpenCode as a black-box process.

## 6. Fallback OpenCode CLI Path

`OpenCodeAdapter` still supports:

```text
client.runs.start()
  -> buildContextSnapshot()
  -> OpenCodeAdapter.renderContext()
  -> opencode run --format json
  -> stdout JSON lines
  -> normalizeEvent()
  -> canonical event store
```

Keep this path for:

- adapter contract tests
- real smoke checks
- baseline benchmark runs
- compatibility when hooks/server-host are unavailable

Do not present this path as the main OpenCode integration model.

## 7. Current Gaps

The platform has a clear transparent direction, but OpenCode is not a full native-state replacement yet.

```text
+----------------------+------------------------------------------------------+
| Implemented          | canonical run pipeline                               |
|                      | transparent runtime bridge                           |
|                      | OpenCode plugin + daemon context injection           |
|                      | OpenCodePlatformHost using server/API surface        |
|                      | legacy CLI adapter and smoke path                    |
|                      | memory=platform retrieval + extraction               |
|                      | task/session summaries and graph-aware pruning       |
|                      | tool bridge as supplemental helper                   |
+----------------------+------------------------------------------------------+
| Not complete yet     | persisted production daemon store                    |
|                      | full replacement of OpenCode native session storage  |
|                      | full replacement of OpenCode native todo storage     |
|                      | stable real-session validation across environments   |
|                      | OpenCode artifact capture-store support              |
+----------------------+------------------------------------------------------+
```

## 8. Adapter Support

- [Adapter Support Matrix](/e:/vibecoding/sdk/V1/docs/adapter-support-matrix.md)
- [OpenCode Direct Install](/e:/vibecoding/sdk/V1/docs/opencode-direct-install.md)
- [OpenCode Transparent Integration Assessment](/e:/vibecoding/sdk/V1/docs/opencode-transparent-integration-assessment.md)

The OpenCode mainline is transparent context ownership through plugin/daemon or platform-hosted bridge paths. The CLI adapter remains a useful fallback, not the target architecture.
