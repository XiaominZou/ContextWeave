# ContextWeave v3 OpenCode Agent Memory Plan

## 1. User Goals

The v3 goal is not only to make ContextWeave stable. The goal is to make ContextWeave a stronger context platform than Tencent Agent Memory for OpenCode/SWE-bench style coding agents.

Required outcomes:

- Make the OpenCode integration stable enough to replace OpenCode's native context handling when beneficial.
- Keep ContextWeave as the platform foundation: session/task/run/event/artifact/checkpoint/memory remain the canonical model.
- Absorb the strongest ideas from Tencent Agent Memory:
  - tool result offload
  - active task canvas
  - threshold-driven compression
  - task boundary detection
  - injection pollution isolation
  - prompt lifecycle hooks
- Go beyond Tencent by using a typed DAG-backed platform, auditable prompt assembly, source coverage maps, replayable telemetry, and benchmark-driven policy tuning.
- Improve both success rate and token efficiency on SWE-bench pro style cases, without regressing short/simple tasks.

Important correction after review:

- Do not rush new concepts into `@ctx/core`. First implement them as OpenCode adapter/runtime records, prove them with replay and benchmarks, then promote stable pieces into the platform API.
- Do not make full replacement the default until shadow-mode telemetry proves it is safe on a case class.
- Do not assume OpenCode exposes the same lifecycle hooks as OpenClaw. v3 must work with the hooks currently available and degrade cleanly when a boundary is ambiguous.

## 2. Current Problem

ContextWeave already has useful platform pieces:

- A canonical session/task/run/event model.
- Derived DAG indexes for run/task/session context.
- Runtime message selection for OpenCode replace mode.
- System context lanes: current intent, recent raw, session-expanded context, folded long-range context.
- OpenCode hooks for messages, system prompt, chat messages, tool events, and usage.

The weak point is the OpenCode integration layer. It currently behaves more like a context injector and observer than a prompt runtime controller.

Main problems:

- `experimental.chat.messages.transform` can modify outgoing messages, but the platform does not own a full prompt transaction.
- `/v1/context/messages` and `/v1/context/system` can create/finalize platform runs, so prompt-build boundaries pollute canonical run boundaries.
- Replace mode returns `keepIndexes` and `injectedMessages`, but does not prove that dropped native messages are covered by a canvas node, evidence ref, or tool result ref.
- Runtime selection is mostly message-level relevance scoring. That can prune noise, but it cannot safely replace long OpenCode history.
- Tool events are recorded, but large successful tool outputs are not consistently offloaded and represented as first-class replaceable evidence.
- Injected context is wrapped, but pollution isolation is not strong enough. Platform context can still influence future objective/summary/capture paths if not carefully filtered.
- Token accounting exists, but replace decisions are not yet gated by positive net token savings and coverage confidence.

## 3. Why Tencent + OpenClaw Feels Better Integrated

Tencent Agent Memory works well with OpenClaw because it operates inside the agent lifecycle:

- `before_prompt_build`: recall and active MMD injection.
- `before_message_write`: strip injected memory before it pollutes native history.
- `before_tool_call` / `after_tool_call`: observe complete tool input/output.
- `llm_input` / `llm_output`: observe real model-call boundaries.
- `agent_end`: capture and consolidate the completed agent turn.

That means Tencent is not merely injecting text. It can decide when to recall, when to offload, when to compress, when to capture, and when to avoid writing injected memory back into history.

ContextWeave with OpenCode currently has fewer stable lifecycle guarantees. Therefore v3 must introduce a stronger OpenCode Prompt Runtime Adapter.

## 4. Target Architecture

The target architecture is:

```text
OpenCode hooks
  -> OpenCode Prompt Runtime Adapter
    -> PromptCall records
    -> PromptAssemblyPlan
    -> ToolResultRef / ToolTraceRef
    -> DAG-backed TaskCanvas
    -> Context loading policy
  -> OpenCode final prompt

ContextWeave platform
  -> Session / Task / Run / Event
  -> DAG indexes
  -> Memories
  -> Artifacts
  -> Telemetry and benchmark replay
```

Key principle:

```text
DAG is the internal truth.
Canvas is the LLM-facing working memory.
ToolResultRef is the raw evidence handle.
PromptAssemblyPlan is the auditable contract with OpenCode.
```

Implementation boundary:

```text
M1/M2: adapter-local runtime records and metadata
M3: stable internal client types
M4+: promote proven concepts into @ctx/core only when other adapters need them
```

This avoids making the canonical platform schema chase OpenCode-specific uncertainty too early.

## 5. How v3 Should Exceed Tencent

Tencent's strongest part is practical context offload. ContextWeave v3 should keep that and add stronger platform guarantees.

Advantages v3 should build:

- Typed canonical model instead of Mermaid/jsonl as the main structure.
- DAG-backed canvas, where every canvas node maps to graph nodes, source events, evidence refs, and tool result refs.
- Auditable prompt assembly: every keep/drop/inject decision is logged and replayable.
- Coverage-gated deletion: native history is dropped only when covered by trusted platform evidence.
- Per-case telemetry for success rate, token delta, dropped-token savings, injected-token cost, and failure modes.
- Multi-adapter architecture: OpenCode is first-class, but the platform remains usable by OpenClaw, CLI agents, benchmark harnesses, and future runtimes.
- Benchmark-driven policy tuning rather than fixed heuristic-only thresholds.

## 6. Core Data Structures

These structures describe the target shape. In the first milestones they should live in the OpenCode daemon/client internals, not as permanent core contracts.

### 6.1 PromptCall

Each LLM call should be represented explicitly. It is not the same as a platform run.

```ts
interface PromptCall {
  id: string;
  workspaceId: string;
  sessionId: string;
  taskId: string;
  runId: string;
  opencodeSessionId: string;
  nativeCallId?: string;
  model?: string;
  nativeSystem: unknown[];
  nativeMessagesBefore: RuntimePromptMessage[];
  assemblyPlanId?: string;
  finalMessages?: RuntimePromptMessage[];
  finalSystem?: unknown[];
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
  };
  status: "assembling" | "sent" | "completed" | "failed";
  createdAt: string;
  updatedAt: string;
}
```

### 6.2 PromptAssemblyPlan

Replace mode must return and persist an explicit plan.

```ts
interface PromptAssemblyPlan {
  id: string;
  promptCallId: string;
  mode: "native" | "minimal" | "replace-covered" | "shrink" | "finish" | "emergency-compress";
  keepMessages: PromptMessageDecision[];
  dropMessages: PromptMessageDecision[];
  injectMessages: InjectedContextMessage[];
  coverage: PromptCoverage[];
  tokenBefore: number;
  tokenAfter: number;
  selectedNativeTokens: number;
  injectedTokens: number;
  droppedTokens: number;
  expectedSavings: number;
  unsafeDropReasons: string[];
  createdAt: string;
}
```

### 6.3 PromptCoverage

This is the most important addition for stable replacement.

```ts
interface PromptCoverage {
  nativeMessageId: string;
  nativeMessageIndex: number;
  coveredBy: Array<{
    kind: "canvas-node" | "tool-result-ref" | "evidence-ref" | "run-summary" | "memory-record";
    id: string;
    confidence: number;
  }>;
  coverageStatus: "covered" | "partial" | "uncovered";
  canDrop: boolean;
  reason: string;
}
```

Rules:

- Latest user request is never dropped.
- Recent unresolved assistant intent is not dropped unless explicitly covered.
- Large tool output can be dropped only if a `ToolResultRef` exists and the active canvas/evidence summary covers the important content.
- Messages containing failing tests, stack traces, edited file paths, or user constraints require higher coverage confidence.

### 6.4 ToolResultRef

Tencent's offload idea should become a typed platform primitive.

```ts
interface ToolResultRef {
  id: string;
  runId: string;
  promptCallId?: string;
  callId: string;
  toolName: string;
  inputSummary: string;
  outputSummary: string;
  resultRef: string;
  filePaths: string[];
  status: "ok" | "error";
  tokenEstimate: number;
  coveredByCanvasNodeIds: string[];
  createdAt: string;
}
```

Rules:

- Build refs for large successful outputs, not only errors.
- Store raw output in artifact/blob/jsonl storage.
- Put only summaries and refs into prompt context.
- Support future drill-down by `resultRef`.

### 6.5 DAG-backed TaskCanvas

Canvas should be generated from DAG/evidence/tool refs, not used as the canonical truth.

```ts
interface TaskCanvas {
  id: string;
  taskId: string;
  status: "active" | "archived";
  format: "mermaid" | "json";
  mermaid?: string;
  nodes: TaskCanvasNode[];
  edges: TaskCanvasEdge[];
  sourceGraphNodeIds: string[];
  sourceToolResultRefs: string[];
  sourceEventIds: string[];
  tokenEstimate: number;
  updatedAt: string;
}
```

Canvas content should include:

- Current goal.
- Active files/modules.
- Known failures.
- Important decisions.
- Tool result refs.
- Open questions.
- Next action hints.

Canvas should avoid:

- Repeating full tool outputs.
- Repeating injected context from previous calls.
- Becoming a second untyped source of truth.

## 7. Development Phases

### Phase 0: Baseline and Replayability

Goal: measure the current behavior before deep changes.

Tasks:

- Add `prompt-before.json`, `prompt-plan.json`, `prompt-after.json` artifacts for OpenCode benchmark runs.
- Add shadow-mode planning:
  - compute what v3 would keep/drop/inject
  - still send the native/current prompt
  - compare estimated token savings and unsafe-drop reasons
- Record per-call native token count, selected native token count, injected token count, final token count, dropped token count, and usage.
- Add case-level metrics:
  - success/failure
  - total input tokens
  - total output tokens
  - token savings vs native
  - injected overhead
  - number of prompt calls
  - number of tool calls
  - number of dropped messages
- Add a replay command that can inspect a case and show every prompt assembly decision.

Exit criteria:

- For any SWE-bench pro case, we can explain whether ContextWeave helped or hurt token usage.
- Current replace failures can be grouped into clear categories.
- Shadow mode identifies candidate savings without changing model behavior.

### Phase 1: OpenCode Prompt Runtime Adapter

Goal: model OpenCode's real lifecycle instead of treating every context build as a platform run.

Tasks:

- Add `PromptCall` storage.
- Stop finalizing platform runs on every `/v1/context/messages` and `/v1/context/system`.
- Treat each model call as a `PromptCall`.
- Treat one observable OpenCode work segment as a platform `Run`.
- Bind `tool.execute.before/after`, `chat.message`, and `usage` to the active run and nearest prompt call.
- Add robust call/session correlation using OpenCode callId/messageId when available, with fallback IDs when missing.
- Define practical run boundaries:
  - explicit `/v1/run/finalize`
  - idle timeout
  - task/session namespace change
  - strong user task pivot
  - daemon shutdown recovery
- Keep replace-mode `/v1/context/system` behavior minimal. In replace mode, system transform should carry only control/safety text; loaded context belongs in message assembly.

Exit criteria:

- Multiple prompt calls inside one OpenCode task no longer create noisy platform runs.
- Run summaries describe real task phases, not prompt-build fragments.
- Tool events and usage can be traced to prompt calls.
- Ambiguous lifecycle cases still produce valid prompt calls and do not corrupt platform runs.

### Phase 1.5: Pollution Isolation

Goal: prevent injected context from becoming future native truth before we add more injected structures.

Tasks:

- Detect platform blocks:
  - `[CTX_PLATFORM]`
  - `[CTX_PLATFORM_LOADED_CONTEXT]`
  - future canvas/context markers
- Strip platform blocks before:
  - task objective updates
  - message evidence extraction
  - run summary generation
  - memory capture
  - canvas generation
- If OpenCode exposes a message-write hook, add a plugin-side stripper.
- If not, enforce stripping in daemon ingest paths.
- Add source refs to injected content so future summaries cite the original source, not the injected copy.

Exit criteria:

- Injected context cannot recursively inflate future context.
- User objective always reflects the real user prompt.
- Summaries do not cite injected blocks as primary evidence.

### Phase 2: PromptAssemblyPlan

Goal: make replacement explicit, auditable, and safe.

Tasks:

- Replace `keepIndexes + injectedMessages` internals with `PromptAssemblyPlan`.
- Keep API compatibility for the plugin while persisting the richer plan.
- Add keep/drop/inject reasons.
- Add token accounting to the plan.
- Add unsafe drop detection.
- Implement fallback:
  - if no positive token savings, use `minimal`
  - if coverage is weak, keep native message
  - if latest user/assistant state is uncertain, keep more native context
- Start in shadow mode for new decisions, then enable real replace only for low-risk cases:
  - short history with no unsafe drops
  - large covered tool output
  - repeated already-injected source refs

Exit criteria:

- Every dropped OpenCode message has a reason.
- Every injected block has a source.
- Every final prompt can be reconstructed from the plan.
- The adapter can run in `shadow`, `guarded-replace`, and `force-replace` modes.

### Phase 3: Tool Result Offload

Goal: make long tool output replaceable.

Tasks:

- Create `ToolResultRef` records from tool events.
- Add size threshold for offload.
- Summarize large outputs into stable short summaries.
  - start with deterministic summaries for command, file paths, test names, error lines, and output shape
  - add LLM summaries only after deterministic coverage is working
- Store raw outputs as artifacts/blobs.
- Link tool refs to run events and prompt calls.
- Include tool refs in DAG graph signals and canvas generation.
- Add retrieval by `resultRef` for future tool bridge use.

Exit criteria:

- Large read/search/test outputs no longer need to remain in native message history.
- Replace mode can drop tool-heavy history only when refs exist.
- Token savings are driven by removing raw outputs, not merely trimming old conversation.
- Offload works without an LLM summarizer in the critical path.

### Phase 4: DAG-backed Active Canvas

Goal: build the Tencent-style active MMD concept on top of ContextWeave's platform model.

Tasks:

- Add `TaskCanvas` generation from:
  - working state
  - DAG graph summaries
  - tool result refs
  - failure evidence
  - active files/modules
  - recent user intent
- Render a compact Mermaid view for LLM consumption.
- Preserve typed node/edge metadata separately from Mermaid.
- Maintain `canvasNodeId -> source refs` mapping.
- Update canvas after important tool results, failures, edits, and task boundary changes.

Exit criteria:

- The model can understand current task state from canvas plus minimal recent raw context.
- Canvas nodes can prove coverage for dropped native messages.
- Canvas stays compact and does not duplicate full summaries.

### Phase 5: Coverage-gated Replace

Goal: replace OpenCode history safely and consistently.

Tasks:

- Compute coverage for each native message.
- Use `ToolResultRef`, `TaskCanvas`, `EvidenceRef`, and recent raw anchors to decide drop safety.
- Introduce coverage thresholds:
  - normal message: medium confidence
  - failure/test message: high confidence
  - tool output: requires tool ref
  - user constraint: almost never drop unless preserved in hard anchors
- Add `coverageStatus` to prompt plan.
- Use coverage before relevance score. Relevance ranks candidates; coverage permits deletion.

Exit criteria:

- No large native message is dropped only because it has a low score.
- Dropped messages are covered by platform state.
- Token savings become more stable across long tool-heavy cases.

### Phase 6: Loading Policy Engine

Goal: load context only when it provides net value.

Modes:

- `native`: do not intervene.
- `minimal`: hard anchors only.
- `replace-covered`: normal covered replacement.
- `shrink`: aggressive exploration compression.
- `finish`: keep recent edits/failures and focused canvas.
- `emergency-compress`: preserve anchors and canvas, drop covered bulk.

Inputs:

- native token count
- final token estimate
- injected token estimate
- expected savings
- coverage ratio
- prompt call count
- tool call count
- recent write count
- failure signals
- task boundary confidence
- canvas freshness

Rules:

- Do not replace if expected savings are not positive.
- Do not inject repeated summaries if source refs were already injected and nothing changed.
- Short early histories use `minimal`.
- Tool-heavy exploration uses `shrink`.
- Recent edits plus failures use `finish`.
- Very large contexts use `emergency-compress`, but only with coverage.
- Retrieval memory is query-triggered, not loaded every call by default.

Exit criteria:

- Short/simple cases do not pay platform overhead.
- Long/tool-heavy cases show consistent token savings.
- Failure-recovery cases retain the critical recent evidence.

### Phase 7: Benchmark Optimization

Goal: tune for stability and performance beyond Tencent-style heuristics.

Tasks:

- Run SWE-bench pro subsets across:
  - native OpenCode
  - ContextWeave current replace
  - v3 minimal
  - v3 coverage replace
  - v3 canvas/offload
- Track per-case success, token delta, and prompt assembly decisions.
- Add automatic case clustering:
  - short edit
  - long exploration
  - failing test repair
  - multi-file dependency
  - noisy search/read
  - repeated failed attempts
- Tune policy per cluster.
- Keep a regression suite of cases where current ContextWeave increases token usage.

Exit criteria:

- v3 beats current ContextWeave on token efficiency.
- v3 does not regress short tasks.
- v3 beats or matches Tencent-style offload behavior on long tool-heavy cases.
- Failure cases are diagnosable from prompt plans.

## 8. Implementation Order

Recommended order:

1. Phase 0: telemetry and replay artifacts.
2. Phase 1: PromptCall lifecycle and run boundary fix.
3. Phase 1.5: pollution isolation.
4. Phase 2: PromptAssemblyPlan.
5. Phase 3: ToolResultRef/offload.
6. Phase 4: DAG-backed active canvas.
7. Phase 5: coverage-gated replace.
8. Phase 6: policy engine.
9. Phase 7: benchmark tuning.

Reason:

- OpenCode lifecycle must be fixed before advanced memory strategies can be trusted.
- Prompt plans must exist before coverage and offload decisions can be debugged.
- Pollution isolation must land before canvas/offload injection grows the amount of platform-authored text.
- Canvas becomes valuable only after tool refs and prompt plans exist.

Release gates:

- M1 must be allowed to change internal lifecycle and telemetry, but should not aggressively change final prompts by default.
- M2 can enable guarded replacement for large covered tool outputs.
- M3 can enable canvas-backed replacement for selected case classes.
- M4 can tune policies against benchmarks and promote stable records into public APIs.

## 9. Required Tests

Add or update tests for:

- Multiple `/v1/context/messages` calls in one OpenCode session do not create multiple canonical platform runs.
- Prompt calls are persisted and linked to usage/tool events.
- Replace mode emits a persisted `PromptAssemblyPlan`.
- Latest user message is always retained.
- Recent unresolved assistant intent is retained unless covered.
- Long tool output creates a `ToolResultRef`.
- Covered long tool output can be dropped.
- Uncovered long tool output is not dropped.
- Injected platform context is not used as task objective.
- Injected platform context is not captured as evidence/memory.
- Injected platform context is not summarized as primary source.
- Canvas node maps back to DAG/tool refs.
- Dropped message maps to coverage source.
- No replace occurs when token savings are negative.
- Minimal mode stays below configured injected-token budget.
- Failure repair mode keeps latest failing test evidence.
- Benchmark telemetry artifacts are produced for every case.

## 10. Success Metrics

Primary metrics:

- SWE-bench pro success rate.
- Total input tokens per case.
- Token savings versus native OpenCode.
- Token savings versus current ContextWeave replace.
- Number of cases where ContextWeave increases token usage.
- Number of cases where replacement drops critical context.

Secondary metrics:

- Average injected tokens per call.
- Average dropped native tokens per call.
- Coverage ratio for dropped messages.
- Tool output offload ratio.
- Canvas token size.
- Prompt assembly replay success rate.
- Pollution incidents detected by tests.

Target:

- Short tasks: no meaningful token overhead versus native.
- Long tool-heavy tasks: clear token savings from tool offload.
- Failure repair tasks: preserve critical failure evidence and improve or maintain success rate.
- Overall: fewer token-regression cases than current replace mode, with equal or better success rate.

## 11. Engineering Notes

- Keep existing ContextWeave platform abstractions. Do not turn the repo into a Tencent clone.
- Do not make Mermaid the source of truth.
- Do not rely on message relevance score alone for deletion.
- Do not finalize platform runs during prompt build.
- Do not let injected context mutate task objective.
- Do not summarize injected context as if it were native evidence.
- Do not optimize only for average token count; protect failure-repair cases.
- Prefer typed refs and source maps over prose-only summaries.
- Keep OpenCode API compatibility while evolving internal structures.
- Make every prompt decision replayable.
- Prefer adapter-local records first; promote only stable concepts into core.
- Keep a native fallback and a shadow mode available throughout development.
- Treat lifecycle ambiguity as normal. The adapter must be conservative when call IDs, message IDs, or turn boundaries are missing.

## 12. Risk Register

High-risk assumptions and mitigations:

- Assumption: OpenCode call IDs are stable enough to correlate hooks.
  Mitigation: use composite fallback keys from session, message hash, timestamp window, and hook type.
- Assumption: one platform run can map cleanly to one agent turn.
  Mitigation: define observable work segments instead of depending on an unavailable `agent_end` hook.
- Assumption: summaries can safely replace raw tool output.
  Mitigation: require `ToolResultRef` plus deterministic coverage before dropping raw output.
- Assumption: canvas improves model behavior.
  Mitigation: start with shadow mode, then case-class guarded rollout.
- Assumption: token savings imply better benchmark results.
  Mitigation: track success rate and failure-repair retention as primary metrics alongside token savings.
- Assumption: platform injections can be filtered after ingestion.
  Mitigation: strip both plugin-side when possible and daemon-side always.

## 13. Near-term Milestone

The first milestone should be:

```text
v3-m1: Stable OpenCode Prompt Runtime
```

Scope:

- Adapter-local PromptCall model.
- Run boundary fix.
- PromptAssemblyPlan.
- Basic telemetry artifacts.
- Pollution stripping for injected context.
- Tests for lifecycle and prompt assembly.

Non-goals for m1:

- Full canvas generation.
- Advanced benchmark tuning.
- LLM-based compression.
- New external memory store.

This milestone makes the OpenCode integration trustworthy. After that, offload and canvas work can be added without guessing whether the adapter itself is corrupting the signal.

M1 should default to conservative behavior:

- shadow planning on by default for experimental decisions
- guarded replacement only where existing behavior is already safe
- native fallback always available through environment/config
- no public core schema churn unless required by tests

## 14. v3 Implementation Status

Implemented in this branch:

- Adapter-local `PromptCall` tracking for OpenCode prompt builds.
- Run-boundary fix so `/v1/context/system` and `/v1/context/messages` do not fragment canonical platform runs.
- Pollution stripping for injected platform context before task objective/evidence paths.
- Persisted `PromptAssemblyPlan` with keep/drop/inject decisions, token accounting, coverage, unsafe-drop reasons, and coverage-gate output.
- `ToolResultRef` offload for large tool outputs, with deterministic summaries and raw blob storage.
- `ToolResultRef` raw drill-down through `resultRef`, with persisted tool-result artifacts for replay/debug.
- DAG-backed active task canvas rendered into loaded context with source graph/tool/evidence/event refs.
- Canvas nodes now back-link to tool result refs through `coveredByCanvasNodeIds`.
- Coverage-gated replacement before relevance-only deletion, with coverage sources from tool refs, evidence refs, canvas nodes, run summaries, and memory records.
- Coverage confidence is risk-tiered: user constraints are preserved, tool outputs require ToolResultRef plus supporting evidence/canvas coverage, and failure messages require higher confidence.
- Loading policy modes: `minimal`, `replace-covered`, `guarded-replace`, `shrink`, `finish`, and `emergency-compress`.
- Replace execution behaviors: `shadow`, `guarded`, and `force`, controlled through `CTX_OPENCODE_REPLACE_BEHAVIOR`, request body, and SWE-Pro runner options. The daemon default is conservative `shadow`; benchmark v3 platform runs can opt into `guarded` replacement explicitly.
- Replay artifacts: `prompt-before.json`, `prompt-plan.json`, and `prompt-after.json`.
- Prompt artifact analyzer and SWE-Pro A/B analyzer integration, including coverage-source diagnostics and policy tuning hints.
- SWE-Pro platform runs now retain daemon state and prompt artifacts under the result directory and record `promptArtifactDir` in the JSON report.
- SWE-Pro policy matrix runner for empirical Phase 7 tuning across native, shadow, guarded, minimal, canvas-offload, force, and emergency profiles.
- Policy matrix reports now compare each platform profile against the native baseline per instance and emit per-instance recommended profiles.
- Policy matrix can export per-instance recommendations as JSONL with `--recommendation-output`, so a tuned profile map can be reused in follow-up runs.
- Profile-map replay runner can execute a recommendation JSONL directly, grouping cases by recommended profile for follow-up validation.
- SWE-Pro analyzer can now emit a JSONL regression suite with `--regression-output`, capturing success-loss, token-regression, injected-overhead, and missing-tool-offload cases for repeated tuning runs.
- Prompt artifact analysis now surfaces `ContextOperationPlan` source-level diagnostics: operation action, risk/EV, planned net savings, evidence density, source novelty/duplicate counts, estimated source cost, high-value source count, and value/cost ratio.
- SWE-Pro A/B analysis now accepts policy-matrix report shape directly by pairing each platform profile with the native baseline, and reports cluster-level source cost, novelty/duplicate ratio, and value/cost diagnostics.

Latest local artifact scan:

- Command: `npm run benchmark:opencode:swepro-analyze -- --input results --output results\opencode-swepro-v3-analysis-latest.md --regression-output results\opencode-swepro-v3-regressions-latest.jsonl`
- Existing old-result matrix reports now produce 5 native/platform pairs instead of being skipped.
- The old result set still shows token regressions in tool-heavy/failure-repair cases, mainly because older guarded replacement injected large loaded context while dropping few native tokens.
- The current code already has stronger positive-savings gates through `replacementPositiveBudget` and `ContextOperationPlan`; future real runs should be judged with the new source-cost and novelty diagnostics instead of the old artifact totals alone.

Current verification:

- `npm test -- packages/benchmark/src/__tests__/prompt-artifact-script.test.ts packages/client/src/__tests__/opencode-platform-daemon.test.ts`
- `npm run typecheck`
- `npm test`

Remaining work after this milestone is empirical rather than architectural: run real SWE-bench pro subsets, inspect the generated prompt artifact diagnostics, tune thresholds by case cluster, and only then promote stable records into public core APIs.
