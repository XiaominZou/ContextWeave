#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { extractEvidenceRefsFromMessage, scoreEvidenceForQuery } from "../packages/client/src/internal/opencode-observation.ts";
import {
  createPriorTurnSummary,
  dedupeRunSummaries,
  selectRelevantRunSummaries,
  scoreRunSummary,
} from "../packages/client/src/internal/session-run-summary.ts";
import { buildSystemContextForCall } from "../packages/client/src/internal/system-context-service.ts";
import { maybePersistLongRangeFoldSnapshot, mergeLongRangeFolds } from "../packages/client/src/internal/long-range-fold-store.ts";
import { selectRuntimeContextForCall } from "../packages/client/src/internal/runtime-context-selector.ts";
import { buildContextFrame, decideContextOperation } from "../packages/client/src/internal/context-decision.ts";
import { buildContextOperationPlan } from "../packages/client/src/internal/context-policy.ts";
import { selectContextIntervention } from "../packages/client/src/internal/context-intervention-selector.ts";
import { selectAdaptiveEarlyProfile } from "../packages/client/src/internal/adaptive-profile-selector.ts";
import { buildTaskCanvasProjection } from "../packages/client/src/internal/task-canvas.ts";
import { buildSessionDerivedContext, SESSION_SUMMARY_METADATA_KEY } from "../packages/client/src/internal/session-derived-context.ts";
import { buildSessionGraphIndex, buildTaskGraphIndex, SESSION_GRAPH_INDEX_METADATA_KEY, TASK_GRAPH_INDEX_METADATA_KEY } from "../packages/client/src/internal/session-graph.ts";
import { buildTaskDerivedContext, TASK_SUMMARY_METADATA_KEY } from "../packages/client/src/internal/task-derived-context.ts";
import { createContextPlatform } from "../packages/client/src/platform.ts";
import { defaultCapabilityPolicy } from "../packages/core/src/policies.ts";
import { createFileBackedMemorySubsystem } from "../packages/testing/src/file-backed-memory.ts";
import { FileBackedStore } from "../packages/testing/src/file-backed-store.ts";

const HOST = process.env.CTX_OPENCODE_DAEMON_HOST || "127.0.0.1";
const PORT = Number(process.env.CTX_OPENCODE_DAEMON_PORT || "4317");
const USER_ID = process.env.CTX_OPENCODE_USER_ID || undefined;
const DEFAULT_CONTEXT_MODE = process.env.CTX_OPENCODE_PLATFORM_CONTEXT_MODE === "replace" ? "replace" : "inject";
const DEFAULT_CONTEXT_LOADING_PROFILE = process.env.CTX_OPENCODE_CONTEXT_LOADING_PROFILE === "minimal" ? "minimal" : "full";
const DEFAULT_REPLACE_BEHAVIOR = ["noop", "tap", "shadow", "guarded", "force", "adaptive"].includes(process.env.CTX_OPENCODE_REPLACE_BEHAVIOR)
  ? process.env.CTX_OPENCODE_REPLACE_BEHAVIOR
  : "shadow";
const REPLACE_MESSAGE_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET || "12000");
const REPLACE_TOTAL_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET || "16000");
const REPLACE_CONTEXT_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET || "4000");
const REPLACE_MINIMAL_CONTEXT_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_MINIMAL_CONTEXT_TOKEN_BUDGET || "800");
const REPLACE_SHRINK_CONTEXT_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_SHRINK_CONTEXT_TOKEN_BUDGET || "2500");
const REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD = Number(process.env.CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD || "6000");
const REPLACE_INJECT_MIN_NET_SAVINGS = Number(process.env.CTX_OPENCODE_REPLACE_INJECT_MIN_NET_SAVINGS || "128");
const ADAPTIVE_ROLLBACK_DROP_ONLY_COUNT = Number(process.env.CTX_OPENCODE_ADAPTIVE_ROLLBACK_DROP_ONLY_COUNT || "3");
const ADAPTIVE_ROLLBACK_WINDOW = Number(process.env.CTX_OPENCODE_ADAPTIVE_ROLLBACK_WINDOW || "6");
const ADAPTIVE_ROLLBACK_NO_WRITE_TOOL_EVENTS = Number(process.env.CTX_OPENCODE_ADAPTIVE_ROLLBACK_NO_WRITE_TOOL_EVENTS || "8");
const ADAPTIVE_STALL_MIN_SELECTIONS = Number(process.env.CTX_OPENCODE_ADAPTIVE_STALL_MIN_SELECTIONS || "3");
const ADAPTIVE_EDIT_CHURN_WINDOW = Number(process.env.CTX_OPENCODE_ADAPTIVE_EDIT_CHURN_WINDOW || "16");
const ADAPTIVE_PROGRESS_HINT_MIN_CALLS = Number(process.env.CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MIN_CALLS || "6");
const ADAPTIVE_PROGRESS_HINT_MAX_TOKENS = Number(process.env.CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MAX_TOKENS || "120");
const ADAPTIVE_PROGRESS_HINT_MAX_RECENT = Number(process.env.CTX_OPENCODE_ADAPTIVE_PROGRESS_HINT_MAX_RECENT || "2");
const ADAPTIVE_TRANSPARENT_FIRST = process.env.CTX_OPENCODE_ADAPTIVE_TRANSPARENT_FIRST === "1";
const ADAPTIVE_TRANSPARENT_TOKEN_PRESSURE = Number(process.env.CTX_OPENCODE_ADAPTIVE_TRANSPARENT_TOKEN_PRESSURE || "1");
const ADAPTIVE_TRANSPARENT_MIN_NET_SAVINGS = Number(process.env.CTX_OPENCODE_ADAPTIVE_TRANSPARENT_MIN_NET_SAVINGS || "1600");
const ADAPTIVE_EARLY_PROFILE_SELECTOR = process.env.CTX_OPENCODE_ADAPTIVE_EARLY_PROFILE_SELECTOR === "1";
const INJECT_CONTEXT_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_INJECT_CONTEXT_TOKEN_BUDGET || "700");
const INJECT_EARLY_CALL_SKIP = Number(process.env.CTX_OPENCODE_INJECT_EARLY_CALL_SKIP || "1");
const INJECT_EVIDENCE_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_INJECT_EVIDENCE_TOKEN_BUDGET || "320");
const INJECT_REPEAT_SOURCE_REFS = process.env.CTX_OPENCODE_INJECT_REPEAT_SOURCE_REFS === "1";
const INJECT_TRIGGER_POLICY = process.env.CTX_OPENCODE_INJECT_TRIGGER_POLICY === "adaptive" ? "adaptive" : "static";
const INJECT_MAX_OK_TOOL_TRIGGERS = Number(process.env.CTX_OPENCODE_INJECT_MAX_OK_TOOL_TRIGGERS || "2");
const INJECT_MAX_TRIGGERED_CALLS = Number(process.env.CTX_OPENCODE_INJECT_MAX_TRIGGERED_CALLS || "4");
const INJECT_FUSE_MIN_CALLS = Number(process.env.CTX_OPENCODE_INJECT_FUSE_MIN_CALLS || "12");
const INJECT_FUSE_NO_WRITE_TOOL_EVENTS = Number(process.env.CTX_OPENCODE_INJECT_FUSE_NO_WRITE_TOOL_EVENTS || "14");
const INJECT_FUSE_MAX_EMPTY_CALLS = Number(process.env.CTX_OPENCODE_INJECT_FUSE_MAX_EMPTY_CALLS || "10");
const INJECT_FUSE_MAX_TRIGGERED_CALLS = Number(process.env.CTX_OPENCODE_INJECT_FUSE_MAX_TRIGGERED_CALLS || "1");
const TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD = Number(process.env.CTX_OPENCODE_TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD || "400");
const TOOL_RESULT_LARGE_TOKEN_THRESHOLD = Number(process.env.CTX_OPENCODE_TOOL_RESULT_LARGE_TOKEN_THRESHOLD || "8000");
const RUNTIME_PROFILE_GUARD_ENABLED = process.env.CTX_OPENCODE_RUNTIME_PROFILE_GUARD === "1";
const RUNTIME_PROFILE_GUARD_MIN_SELECTIONS = Number(process.env.CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_SELECTIONS || "8");
const RUNTIME_PROFILE_GUARD_NO_WRITE_TOOL_EVENTS = Number(process.env.CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NO_WRITE_TOOL_EVENTS || "12");
const RUNTIME_PROFILE_GUARD_MIN_MESSAGE_TOKENS = Number(process.env.CTX_OPENCODE_RUNTIME_PROFILE_GUARD_MIN_MESSAGE_TOKENS || "800");
const RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_SELECTIONS = Number(process.env.CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_SELECTIONS || "4");
const RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_TOOL_EVENTS = Number(process.env.CTX_OPENCODE_RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_TOOL_EVENTS || "6");
const RUN_IDLE_FINALIZE_MS = Number(process.env.CTX_OPENCODE_RUN_IDLE_FINALIZE_MS || "60000");
const STATE_DIR = process.env.CTX_OPENCODE_DAEMON_STATE_DIR || path.join(homedir(), ".opencode", "ctx-platform-daemon");
const STORE_FILE = process.env.CTX_OPENCODE_DAEMON_STORE_FILE || path.join(STATE_DIR, "platform-store.json");
const MEMORY_FILE = process.env.CTX_OPENCODE_DAEMON_MEMORY_FILE || path.join(STATE_DIR, "memory.json");
const PROMPT_ARTIFACT_DIR = process.env.CTX_OPENCODE_PROMPT_ARTIFACT_DIR || path.join(STATE_DIR, "prompt-artifacts");
const TOOL_RESULT_DIR = process.env.CTX_OPENCODE_TOOL_RESULT_DIR || path.join(STATE_DIR, "tool-results");

const store = new FileBackedStore(STORE_FILE);
const memorySubsystem = createFileBackedMemorySubsystem(MEMORY_FILE);
const platform = createContextPlatform({
  store,
  memory: {
    provider: memorySubsystem.provider,
    engine: memorySubsystem.engine,
  },
});
const platformClient = platform.client();

const bindings = new Map();
const sessions = new Map();
const tasks = new Map();
const memories = new Map();
const messagesBySession = new Map();
const evidenceRefsBySession = new Map();
const turnsBySession = new Map();
const runSummariesBySession = new Map();
const callRequestsBySession = new Map();
const promptCallsBySession = new Map();
const promptAssemblyPlansBySession = new Map();
const contextDecisionsBySession = new Map();
const promptArtifactsBySession = new Map();
const promptSelectionsBySession = new Map();
const adaptivePolicyStateBySession = new Map();
const runtimeProfileGuardStateBySession = new Map();
const toolEventsBySession = new Map();
const toolResultRefsBySession = new Map();
const toolResultBlobs = new Map();
const taskCanvasesBySession = new Map();
const pendingToolCallsBySession = new Map();
const activeRunsBySession = new Map();
const activeRunTimersBySession = new Map();
const ingestedPromptMessageKeysBySession = new Map();
const injectedContextRefsBySession = new Map();
const workingStatesByTurn = new Map();
const snapshotsByTurn = new Map();
const longRangeFoldsBySession = new Map();
let nextMemoryId = 1;
let nextMessageId = 1;
let nextEvidenceId = 1;

const server = http.createServer(async (request, response) => {
  try {
    if (!request.url) {
      writeJson(response, 400, { error: { code: "BAD_REQUEST", message: "missing url" } });
      return;
    }

    const url = new URL(request.url, `http://${request.headers.host || `${HOST}:${PORT}`}`);

    if (request.method === "GET" && url.pathname === "/health") {
      writeJson(response, 200, {
        ok: true,
        host: HOST,
        port: PORT,
        bindings: bindings.size,
        memories: memories.size,
        sessions: sessions.size,
        platformSessions: store.listSessions().length,
        platformTasks: store.listTasks().length,
        platformRuns: [...store.runs.values()].length,
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/context/system") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const run = await ensureActiveBridgeRun(binding, body);
      const promptCall = recordPromptCall(binding, body, {
        route: "context.system",
        runId: run.id,
        nativeSystem: sanitizeNativeSystem(body.nativeSystem),
      });
      const result = await buildSystemContext(binding, { ...body, promptCallId: promptCall.id });
      updatePromptCall(binding.sessionId, promptCall.id, {
        status: "sent",
        turnId: result.turnId,
        workingStateId: result.workingStateId,
        snapshotId: result.snapshotId,
        systemTokenEstimate: estimateTokens(result.systemText),
        contextMode: result.debug?.contextMode,
        contextOperationPlanId: result.debug?.contextOperationPlan?.id,
        contextOperationAction: result.debug?.contextOperationPlan?.action,
        injectTriggered: result.debug?.contextMode === "inject" ? Boolean(result.systemText) : undefined,
        injectTokenEstimate: result.debug?.contextMode === "inject" ? estimateTokens(result.systemText) : undefined,
        injectReason: result.debug?.inject?.reason ?? result.debug?.inject?.trigger?.reason,
        injectPolicy: result.debug?.inject?.triggerPolicy?.mode ?? result.debug?.inject?.trigger?.policy?.mode,
      });
      writeJson(response, 200, {
        ok: true,
        system: result.systemText,
        binding,
        promptCallId: promptCall.id,
        turnId: result.turnId,
        workingStateId: result.workingStateId,
        snapshotId: result.snapshotId,
        debug: result.debug,
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/context/messages") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const run = await ensureActiveBridgeRun(binding, body);
      const messages = normalizePromptMessages(body.messages);
      const promptCall = recordPromptCall(binding, body, {
        route: "context.messages",
        runId: run.id,
        nativeMessagesBefore: messages,
      });
      if (messages.length > 0) {
        await syncPromptMessages(binding, messages, body);
      }
      const result = await selectPromptMessages(binding, messages, body, promptCall);
      updatePromptCall(binding.sessionId, promptCall.id, {
        status: "sent",
        assemblyPlanId: result.promptAssemblyPlan?.id,
        finalMessageCount: result.keepIndexes.length + (result.injectedMessages?.length ?? 0),
      });
      writeJson(response, 200, {
        ok: true,
        binding,
        promptCallId: promptCall.id,
        ...result,
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/chat/message") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const run = await ensureActiveBridgeRun(binding, body);
      const role = typeof body.role === "string" && body.role.trim() ? body.role.trim() : "user";
      const rawText = typeof body.text === "string" ? body.text.trim() : "";
      const text = stripPlatformContextBlocks(rawText).trim();
      if (text) {
        recordMessage(binding.sessionId, role, text, Array.isArray(body.parts) ? body.parts : undefined);
        const task = tasks.get(binding.taskId);
        if (role === "user" && task) {
          task.objective = text;
          task.title = summarize(text);
          task.updatedAt = new Date().toISOString();
          syncPlatformTask(binding, {
            title: task.title,
            objective: task.objective,
            status: "running",
          });
        }
      }
      ingestMessageEvidence(binding, text, Array.isArray(body.parts) ? body.parts : []);
      if (text || Array.isArray(body.parts)) {
        await ingestBridgeEvent(run.id, buildMessageCompletedEvent(binding, run.id, { role, text, parts: body.parts }));
      }
      writeJson(response, 200, { ok: true, binding });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/tool/event") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const run = await ensureActiveBridgeRun(binding, body);
      const event = await recordToolEvent(binding, body, run);
      ingestMessageEvidence(binding, renderToolEventText(event), [event]);
      await ingestBridgeEvent(run.id, buildToolBridgeEvent(binding, run.id, event));
      writeJson(response, 200, { ok: true, binding, event });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/tool-result") {
      const resultRef = url.searchParams.get("ref") ?? "";
      const blob = await readToolResultBlob(resultRef);
      if (!blob) {
        writeJson(response, 404, {
          error: {
            code: "NOT_FOUND",
            message: "tool result blob was not found for the provided ref",
          },
        });
        return;
      }
      writeJson(response, 200, { ok: true, ...blob });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/run/usage") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const run = await ensureActiveBridgeRun(binding, body);
      const usage = normalizeUsage(body.usage ?? body);
      if (usage) {
        await ingestBridgeEvent(run.id, buildBridgeEvent(binding, run.id, "run.usage", usage));
        recordPromptUsage(binding, body, usage, run.id);
      }
      writeJson(response, 200, { ok: true, binding, runId: run.id, usage });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/run/finalize") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const run = await finalizeActiveBridgeRun(binding, typeof body.reason === "string" ? body.reason : "explicit_finalize");
      writeJson(response, 200, { ok: true, binding, runId: run?.id, status: run?.status });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/memory/remember") {
      const body = await readJson(request);
      if (typeof body.directory !== "string" || typeof body.content !== "string" || !body.content.trim()) {
        writeJson(response, 400, { error: { code: "BAD_REQUEST", message: "directory and content are required" } });
        return;
      }
      const binding = ensureBinding(body);
      const record = {
        id: `mem_${nextMemoryId++}`,
        workspaceId: binding.workspaceId,
        userId: USER_ID,
        sessionId: binding.sessionId,
        taskId: binding.taskId,
        ownerRef: USER_ID ? { type: "user", id: USER_ID } : { type: "workspace", id: binding.workspaceId },
        scope: USER_ID ? "user" : "workspace",
        layer: "long_term",
        channel: USER_ID ? "profile" : "collection",
        kind: typeof body.kind === "string" ? body.kind : "fact",
        status: "active",
        title: typeof body.title === "string" && body.title.trim() ? body.title.trim() : summarize(body.content),
        content: body.content.trim(),
        summary: summarize(body.content),
        importance: 0.8,
        confidence: 0.9,
        confirmedBy: "user",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      memories.set(record.id, record);
      await platformClient.experimental.memory.writeConfirmed({
        record: {
          workspaceId: binding.workspaceId,
          userId: USER_ID,
          sessionId: binding.sessionId,
          taskId: binding.taskId,
          ownerRef: USER_ID ? { type: "user", id: USER_ID } : { type: "workspace", id: binding.workspaceId },
          scope: USER_ID ? "user" : "workspace",
          layer: "long_term",
          channel: USER_ID ? "profile" : "collection",
          kind: record.kind,
          status: "active",
          title: record.title,
          content: record.content,
          summary: record.summary,
          importance: record.importance,
          confidence: record.confidence,
          confirmedBy: record.confirmedBy,
          sourceRefs: [{ type: "task", id: binding.taskId }],
        },
      });
      writeJson(response, 200, { ok: true, record, binding });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/state") {
      writeJson(response, 200, {
        ok: true,
        sessions: [...sessions.values()],
        tasks: [...tasks.values()],
        platformSessions: store.listSessions(),
        platformTasks: store.listTasks(),
        platformRuns: [...store.runs.values()],
        platformEvents: [...store.events.entries()],
        memories: [...memories.values()],
        platformMemories: [...memorySubsystem.state.records.values()],
        evidenceRefs: [...evidenceRefsBySession.values()].flat(),
        turns: [...turnsBySession.values()],
        runSummaries: [...runSummariesBySession.values()].flat(),
        callRequests: [...callRequestsBySession.values()].flat(),
        promptCalls: [...promptCallsBySession.values()].flat(),
        promptAssemblyPlans: [...promptAssemblyPlansBySession.values()].flat(),
        contextDecisions: [...contextDecisionsBySession.values()].flat(),
        promptArtifacts: [...promptArtifactsBySession.values()].flat(),
        promptSelections: [...promptSelectionsBySession.values()].flat(),
        toolEvents: [...toolEventsBySession.values()].flat(),
        toolResultRefs: [...toolResultRefsBySession.values()].flat(),
        taskCanvases: [...taskCanvasesBySession.values()],
        workingStates: [...workingStatesByTurn.values()],
        longRangeFolds: [...longRangeFoldsBySession.values()].flat(),
      });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/metrics") {
      writeJson(response, 200, {
        ok: true,
        metrics: buildMetricsSnapshot(),
      });
      return;
    }

    writeJson(response, 404, { error: { code: "NOT_FOUND", message: "route not found" } });
  } catch (error) {
    writeJson(response, 500, { error: { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error) } });
  }
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`[ctx-opencode-daemon] listening on http://${HOST}:${PORT}\n`);
});

function ensureBinding(input) {
  if (typeof input.directory !== "string" || !input.directory.trim()) {
    throw new Error("directory is required");
  }
  const directory = path.resolve(input.directory);
  const opencodeSessionId = typeof input.opencodeSessionId === "string" && input.opencodeSessionId.trim() ? input.opencodeSessionId.trim() : `dir_${shortHash(directory)}`;
  const namespace = resolveNamespace(input);
  const key = `${namespace}::${directory}::${opencodeSessionId}`;
  const existing = bindings.get(key);
  if (existing) {
    return existing;
  }

  const now = new Date().toISOString();
  const workspaceId = `ws_${shortHash(`${namespace}:${directory}`)}`;
  const sessionId = `sess_${shortHash(`${namespace}:${directory}:session:${opencodeSessionId}`)}`;
  const taskId = `task_${shortHash(`${namespace}:${directory}:task:${opencodeSessionId}`)}`;
  const session = {
    id: sessionId,
    workspaceId,
    title: path.basename(directory) || "OpenCode Workspace",
    status: "active",
    metadata: { directory, opencodeSessionId, userId: USER_ID, namespace },
    createdAt: now,
    updatedAt: now,
  };
  const task = {
    id: taskId,
    workspaceId,
    sessionId,
    title: typeof input.text === "string" && input.text.trim() ? summarize(input.text) : "OpenCode Active Task",
    objective: typeof input.text === "string" && input.text.trim() ? input.text.trim() : `Active OpenCode session for ${directory}`,
    status: "running",
    createdAt: now,
    updatedAt: now,
  };
  sessions.set(sessionId, session);
  tasks.set(taskId, task);
  if (!store.getSession(sessionId)) {
    store.saveSession(session);
  }
  if (!store.getTask(taskId)) {
    store.saveTask(task);
  }
  if (typeof input.text === "string" && input.text.trim()) {
    recordMessage(sessionId, "user", input.text.trim());
  }
  const binding = { workspaceId, sessionId, taskId, directory, opencodeSessionId, namespace };
  bindings.set(key, binding);
  return binding;
}

function resolveNamespace(input) {
  const parts = [
    firstString(input.benchmarkRunId, process.env.CTX_BENCHMARK_RUN_ID, process.env.SWE_BENCH_RUN_ID),
    firstString(input.instanceId, process.env.CTX_SWE_INSTANCE_ID, process.env.SWE_INSTANCE_ID),
    firstString(input.variant, process.env.CTX_BENCHMARK_VARIANT, process.env.SWE_BENCH_VARIANT),
  ].filter(Boolean);
  return parts.length ? parts.join(":") : "default";
}

async function buildSystemContext(binding, body = {}) {
  const suppressSideEffects = body.suppressSideEffects === true;
  const task = tasks.get(binding.taskId);
  const sessionMessages = messagesBySession.get(binding.sessionId) ?? [];
  const latestUserMessageId = [...sessionMessages].reverse().find((message) => message.role === "user")?.id;
  recordCallRequest(binding.sessionId, body);
  const relevantEvidence = dedupeEvidenceRefs([
    ...(evidenceRefsBySession.get(binding.sessionId) ?? []),
    ...readPlatformEvidenceRefs(binding),
  ])
    .sort((left, right) => scoreEvidence(right, task?.objective || "") - scoreEvidence(left, task?.objective || ""))
    .slice(0, 8);
  const relevantMemories = [
    ...memories.values(),
    ...memorySubsystem.state.records.values(),
  ]
    .filter((record) => record.workspaceId === binding.workspaceId)
    .sort((left, right) => scoreMemory(right, task?.objective || "") - scoreMemory(left, task?.objective || ""))
    .slice(0, 6);

  const existingTurn = turnsBySession.get(binding.sessionId);
  const existingWorkingState = existingTurn ? workingStatesByTurn.get(existingTurn.turnId) : undefined;
  const existingRunSummaries = dedupeRunSummaries([
    ...(runSummariesBySession.get(binding.sessionId) ?? []),
    ...readPlatformRunSummaries(binding),
  ]);
  const existingLongRangeFolds = longRangeFoldsBySession.get(binding.sessionId) ?? loadLongRangeFolds(binding, task, sessionMessages);
  const runSummarySignals = [
    ...(existingWorkingState?.workingSet.filePaths ?? []).map((entry) => entry.path),
    ...(existingWorkingState?.workingSet.moduleHints ?? []).map((entry) => entry.name),
    ...(existingWorkingState?.activeConstraints ?? []).map((entry) => entry.text),
    ...(existingWorkingState?.openQuestions ?? []).map((entry) => entry.text),
  ];

  const result = buildSystemContextForCall({
    request: {
      version: "1",
      workspacePath: binding.directory,
      sessionId: binding.sessionId,
      taskId: binding.taskId,
      model: typeof body.model === "string" ? body.model : undefined,
      callId: typeof body.callId === "string" ? body.callId : undefined,
      contextMode: resolveContextMode(body),
      loadingProfile: resolveContextLoadingProfile(body),
      nativeSystem: sanitizeNativeSystem(body.nativeSystem),
      // Turn anchoring should follow the latest user input, not an internal per-call message id.
      messageId: latestUserMessageId ?? (typeof body.messageId === "string" ? body.messageId : undefined),
      requestStartedAt: typeof body.requestStartedAt === "string" ? body.requestStartedAt : undefined,
      metadata:
        typeof body.messageId === "string" || typeof body.model === "string"
          ? {
              ...(typeof body.messageId === "string" ? { platformMessageId: body.messageId } : {}),
              ...(typeof body.model === "string" ? { platformModel: body.model } : {}),
            }
          : undefined,
    },
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    taskTitle: task?.title,
    taskObjective: task?.objective,
    taskSummary: task?.objective ? `Current task objective: ${task.objective}` : undefined,
    runSummaries: selectRelevantRunSummaries(existingRunSummaries, task?.objective || "", {
      signals: runSummarySignals,
    }),
    recentMessages: sessionMessages.map((message) => ({ id: message.id, role: message.role, content: message.content })),
    failureHints: relevantEvidence
      .filter((evidence) => evidence.kind === "failure")
      .map((evidence) => evidence.claim),
    memorySummaries: relevantMemories.map((record) => ({
      id: record.id,
      title: record.title,
      summary: record.summary || record.content,
    })),
    evidenceRefs: relevantEvidence.map((evidence) => ({
      id: evidence.id,
      kind: evidence.kind,
      subject: evidence.subject,
      claim: evidence.claim,
      confidence: evidence.confidence,
      sourceRunId: evidence.sourceRunId,
      sourceToolName: evidence.sourceToolName,
    })),
    existingTurn,
    existingWorkingState,
    longRangeFolds: existingLongRangeFolds,
  });

  return Promise.resolve(result).then(async (resolved) => {
    const previousTurn = existingTurn;
    const previousWorkingState = existingWorkingState;
    const nextTurn = resolved.internal?.turn
      ? {
          ...resolved.internal.turn,
          workingStateId: resolved.workingStateId,
          snapshotId: resolved.snapshotId,
          updatedAt: new Date().toISOString(),
        }
      : existingTurn && existingTurn.turnId === resolved.turnId
        ? { ...existingTurn, snapshotId: resolved.snapshotId, updatedAt: new Date().toISOString() }
        : {
            version: "1",
            turnId: resolved.turnId,
            workspaceId: binding.workspaceId,
            sessionId: binding.sessionId,
            taskId: binding.taskId,
            anchorUserMessageId: latestUserMessageId || `msg_${shortHash(binding.sessionId)}`,
            status: "active",
            workingStateId: resolved.workingStateId,
            snapshotId: resolved.snapshotId,
            refreshCount: existingTurn ? existingTurn.refreshCount + 1 : 0,
            createdAt: existingTurn?.createdAt || new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };

    archivePriorTurnSummary(binding.sessionId, previousTurn, nextTurn, previousWorkingState, task, existingRunSummaries);
    turnsBySession.set(binding.sessionId, nextTurn);
    workingStatesByTurn.set(
      nextTurn.turnId,
      resolved.internal?.workingState
        ? {
            ...resolved.internal.workingState,
            id: resolved.workingStateId,
            turnId: nextTurn.turnId,
            generatedAt: new Date().toISOString(),
          }
        : existingWorkingState
          ? {
              ...existingWorkingState,
              id: resolved.workingStateId,
              turnId: nextTurn.turnId,
              generatedAt: new Date().toISOString(),
            }
          : {
              version: "1",
              id: resolved.workingStateId,
              generatedAt: new Date().toISOString(),
              workspaceId: binding.workspaceId,
              sessionId: binding.sessionId,
              taskId: binding.taskId,
              turnId: nextTurn.turnId,
              currentIntent: {
                userGoal: task?.objective || "Continue current task",
                intentType: "execute",
                confidence: 0.5,
                derivedFrom: [nextTurn.anchorUserMessageId],
              },
              activeConstraints: [],
              activeTodos: [],
              suppressedTopics: [],
              openQuestions: [],
              workingSet: {
                filePaths: [],
                artifactIds: [],
                moduleHints: [],
              },
              activeEvidenceRefs: [],
              activeTaskIds: [binding.taskId],
              dependencyTaskIds: [],
              recentFailureHints: [],
            },
    );
    snapshotsByTurn.set(nextTurn.turnId, {
      snapshotId: resolved.internal?.snapshot.snapshotId ?? resolved.snapshotId,
      droppedBlockRefs: resolved.internal?.snapshot.droppedBlockRefs ?? resolved.debug.droppedBlockRefs,
      tokenUsage: resolved.internal?.snapshot.tokenUsage ?? resolved.debug.tokenUsage ?? resolved.budgetUsed,
    });

    const persistedFold = await maybePersistLongRangeFoldSnapshot({
      turn: nextTurn,
      workingState: workingStatesByTurn.get(nextTurn.turnId),
      foldedTurn: resolved.internal?.foldedTurn ?? {
        version: "1",
        id: resolved.foldedTurnContextId,
        turnId: nextTurn.turnId,
        generatedAt: new Date().toISOString(),
        workspaceId: binding.workspaceId,
        sessionId: binding.sessionId,
        taskId: binding.taskId,
        summaryText: task?.objective ? `Task: ${task.title}\nIntent: ${task.objective}` : resolved.systemText,
        activeTaskIds: [binding.taskId],
        selectedBlockRefs: [],
        droppedBlockRefs: [],
        evidenceRefs: relevantEvidence.map((evidence) => evidence.id),
        memoryRefs: relevantMemories.map((record) => record.id),
        laneHints: {
          recentRawBudget: 25000,
          sessionExpandedBudget: 42000,
          foldedLongRangeBudget: 15000,
        },
      },
      existingFolds: existingLongRangeFolds,
    });
    if (persistedFold) {
      const merged = mergeLongRangeFolds(existingLongRangeFolds, persistedFold);
      longRangeFoldsBySession.set(binding.sessionId, merged.folds.slice(0, 4));
    }

    const contextMode = resolveContextMode(body);
    const previousInjectedRefs = injectedContextRefsBySession.get(binding.sessionId) ?? new Set();
    const sessionToolResultRefs = toolResultRefsBySession.get(binding.sessionId) ?? [];
    const sessionToolEvents = toolEventsBySession.get(binding.sessionId) ?? [];
    const graphSummaries = readPlatformGraphSummaries(binding);
    const previewDecision = previewContextDecision(binding, {
      turnId: resolved.turnId,
      promptCallId: firstString(body.promptCallId),
      adapter: {
        runtime: "opencode",
        canOwnAssemble: false,
        canModifyMessages: true,
        canModifySystem: true,
        hasAfterTurn: false,
        canCompact: false,
      },
      desiredMode: contextMode,
      taskObjective: task?.objective,
      workingState: resolved.internal?.workingState,
      snapshot: resolved.internal?.snapshot,
      evidenceRefs: relevantEvidence,
      toolResultRefs: sessionToolResultRefs,
      graphSummaries,
      activeCanvas: undefined,
      runtimeMessages: sessionMessages.slice(-8).map((message, index) => ({
        id: message.id,
        index,
        role: message.role,
        content: message.content,
        tokenEstimate: estimateTokens(message.content ?? ""),
      })),
      strategySignals: {
        priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
        recentWriteCount: sessionToolEvents.slice(-12).filter(isWriteLikeToolEvent).length,
        recentErrorCount: sessionToolEvents.slice(-12).filter((event) => event.isError).length,
        adapterHookConfidence: 0.82,
      },
      tokenEstimates: {
        injected: estimateTokens(resolved.systemText),
        snapshot: estimateTokens(resolved.systemText),
        budget: contextMode === "inject" ? positiveNumber(INJECT_CONTEXT_TOKEN_BUDGET, 700) : undefined,
      },
    });
    const activeCanvas = contextMode === "inject"
      ? buildOrRefreshTaskCanvas(binding, {
          task,
          workingState: resolved.internal?.workingState ?? workingStatesByTurn.get(nextTurn.turnId),
          evidence: relevantEvidence,
          graphSummaries,
          selectedSourceRefs: selectedSourceRefsFromDecision(previewDecision),
        })
      : undefined;
    const injectOperationPlan = contextMode === "inject"
      ? buildContextOperationPlan({
          decision: previewDecision,
          desiredMode: "inject",
          injectedTokenEstimate: estimateTokens(resolved.systemText),
          evidenceDensity: estimateInjectEvidenceDensity({
            selectedSourceRefs: selectedSourceRefsFromDecision(previewDecision),
            evidence: relevantEvidence,
            toolResultRefs: sessionToolResultRefs,
            activeCanvas,
          }),
          priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
          tokenBudget: positiveNumber(INJECT_CONTEXT_TOKEN_BUDGET, 700),
          injectionBudget: positiveNumber(INJECT_CONTEXT_TOKEN_BUDGET, 700),
          previousSourceRefs: [...previousInjectedRefs],
          sourceTokenEstimates: buildInjectSourceTokenEstimates({
            evidence: relevantEvidence,
            toolResultRefs: sessionToolResultRefs,
            activeCanvas,
          }),
        })
      : undefined;
    const priorInjectTriggeredCount = (promptCallsBySession.get(binding.sessionId) ?? [])
      .filter((call) => call.contextMode === "inject" && call.injectTriggered === true)
      .length;
    const injectContext = contextMode === "inject"
      ? injectOperationPlan?.action === "native" || injectOperationPlan?.action === "rollback-native"
        ? emptyInjectedContext(injectOperationPlan.reason)
        : injectOperationPlan?.action === "canvas-only"
          ? renderCanvasOnlyInjectContext({
              loadedContext: resolved,
              activeCanvas,
              tokenBudget: Math.min(positiveNumber(INJECT_CONTEXT_TOKEN_BUDGET, 700), injectOperationPlan.injectionBudget || positiveNumber(INJECT_CONTEXT_TOKEN_BUDGET, 700)),
              reason: injectOperationPlan.reason,
            })
          : renderConservativeInjectContext({
          loadedContext: resolved,
          activeCanvas,
          evidence: relevantEvidence,
          toolResultRefs: sessionToolResultRefs,
          toolEvents: sessionToolEvents,
          selectedSourceRefs: selectedSourceRefsFromDecision(previewDecision),
          priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
          priorInjectTriggeredCount,
          fullSnapshotTokenEstimate: estimateTokens(resolved.systemText),
          tokenBudget: positiveNumber(INJECT_CONTEXT_TOKEN_BUDGET, 700),
          previousSourceRefs: previousInjectedRefs,
        })
      : undefined;
    const systemText = contextMode === "inject" ? injectContext.text : resolved.systemText;
    if (!suppressSideEffects && contextMode === "inject" && injectContext?.text) {
      injectedContextRefsBySession.set(binding.sessionId, new Set([
        ...previousInjectedRefs,
        ...(injectContext.includedSourceRefs ?? []),
      ]));
    }
    const contextDecisionFrame = {
      turnId: resolved.turnId,
      promptCallId: firstString(body.promptCallId),
      adapter: {
        runtime: "opencode",
        canOwnAssemble: false,
        canModifyMessages: true,
        canModifySystem: true,
        hasAfterTurn: false,
        canCompact: false,
      },
      desiredMode: contextMode,
      taskObjective: task?.objective,
      workingState: resolved.internal?.workingState,
      snapshot: resolved.internal?.snapshot,
      evidenceRefs: relevantEvidence,
      toolResultRefs: sessionToolResultRefs,
      graphSummaries,
      activeCanvas,
      runtimeMessages: sessionMessages.slice(-8).map((message, index) => ({
        id: message.id,
        index,
        role: message.role,
        content: message.content,
        tokenEstimate: estimateTokens(message.content ?? ""),
      })),
      strategySignals: {
        priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
        recentWriteCount: sessionToolEvents.slice(-12).filter(isWriteLikeToolEvent).length,
        recentErrorCount: sessionToolEvents.slice(-12).filter((event) => event.isError).length,
        adapterHookConfidence: suppressSideEffects ? 0.72 : 0.82,
      },
      tokenEstimates: {
        injected: estimateTokens(systemText),
        snapshot: estimateTokens(resolved.systemText),
        budget: contextMode === "inject" ? positiveNumber(INJECT_CONTEXT_TOKEN_BUDGET, 700) : undefined,
      },
    };
    const contextDecision = suppressSideEffects
      ? previewContextDecision(binding, contextDecisionFrame)
      : persistContextDecision(binding, contextDecisionFrame);

    return {
      turnId: resolved.turnId,
      workingStateId: resolved.workingStateId,
      snapshotId: resolved.snapshotId,
      systemText,
      debug: {
        ...resolved.debug,
        tokenUsage: resolved.budgetUsed,
        contextMode,
        nativeSystemTokenEstimate: estimateTokens(sanitizeNativeSystem(body.nativeSystem).join("\n\n")),
        systemTextTokenEstimate: estimateTokens(systemText),
        fullSnapshotTokenEstimate: estimateTokens(resolved.systemText),
        inject: injectContext?.debug,
        contextDecision,
        contextOperationPlan: injectOperationPlan,
        suppressSideEffects,
      },
      internal: resolved.internal,
    };
  });
}

function resolveContextLoadingProfile(body = {}) {
  return body.loadingProfile === "minimal" || DEFAULT_CONTEXT_LOADING_PROFILE === "minimal" ? "minimal" : "full";
}

function recordPromptCall(binding, body = {}, patch = {}) {
  const calls = promptCallsBySession.get(binding.sessionId) ?? [];
  const nativeCallId = firstString(body.callId, body.hookInput?.callID, body.hookInput?.callId);
  const nativeMessageId = firstString(body.messageId, body.hookInput?.messageID, body.hookInput?.messageId);
  const route = typeof patch.route === "string" ? patch.route : "unknown";
  const existing = [...calls].reverse().find((call) => {
    if (nativeCallId && call.nativeCallId === nativeCallId) {
      return true;
    }
    return !nativeCallId && nativeMessageId && call.nativeMessageId === nativeMessageId && call.route === route;
  });
  const now = new Date().toISOString();
  const next = {
    ...(existing ?? {
      id: `pcall_${shortHash(`${binding.sessionId}:${nativeCallId ?? nativeMessageId ?? route}:${calls.length}:${now}`)}`,
      workspaceId: binding.workspaceId,
      sessionId: binding.sessionId,
      taskId: binding.taskId,
      opencodeSessionId: binding.opencodeSessionId,
      createdAt: now,
    }),
    runId: patch.runId ?? existing?.runId,
    route,
    nativeCallId,
    nativeMessageId,
    model: typeof body.model === "string" ? body.model : existing?.model,
    nativeSystem: patch.nativeSystem ?? existing?.nativeSystem ?? [],
    nativeMessagesBefore: patch.nativeMessagesBefore ?? existing?.nativeMessagesBefore ?? [],
    assemblyPlanId: patch.assemblyPlanId ?? existing?.assemblyPlanId,
    status: patch.status ?? existing?.status ?? "assembling",
    turnId: patch.turnId ?? existing?.turnId,
    workingStateId: patch.workingStateId ?? existing?.workingStateId,
    snapshotId: patch.snapshotId ?? existing?.snapshotId,
    systemTokenEstimate: patch.systemTokenEstimate ?? existing?.systemTokenEstimate,
    contextMode: patch.contextMode ?? existing?.contextMode,
    injectTriggered: patch.injectTriggered ?? existing?.injectTriggered,
    injectTokenEstimate: patch.injectTokenEstimate ?? existing?.injectTokenEstimate,
    injectReason: patch.injectReason ?? existing?.injectReason,
    injectPolicy: patch.injectPolicy ?? existing?.injectPolicy,
    finalMessageCount: patch.finalMessageCount ?? existing?.finalMessageCount,
    usage: patch.usage ?? existing?.usage,
    updatedAt: now,
  };
  promptCallsBySession.set(binding.sessionId, [...calls.filter((call) => call.id !== next.id), next].slice(-200));
  return next;
}

function updatePromptCall(sessionId, promptCallId, patch = {}) {
  if (!promptCallId) {
    return undefined;
  }
  const calls = promptCallsBySession.get(sessionId) ?? [];
  const existing = calls.find((call) => call.id === promptCallId);
  if (!existing) {
    return undefined;
  }
  const next = { ...existing, ...patch, updatedAt: new Date().toISOString() };
  promptCallsBySession.set(sessionId, calls.map((call) => (call.id === promptCallId ? next : call)));
  return next;
}

function persistContextDecision(binding, frameInput) {
  const frame = buildContextFrame({
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    ...frameInput,
  });
  const decision = decideContextOperation(frame);
  const decisions = contextDecisionsBySession.get(binding.sessionId) ?? [];
  contextDecisionsBySession.set(binding.sessionId, [...decisions, decision].slice(-200));
  if (decision.promptCallId) {
    updatePromptCall(binding.sessionId, decision.promptCallId, {
      contextDecisionId: decision.id,
      contextDecisionAction: decision.action,
      contextDecisionRisk: decision.risk,
    });
  }
  return decision;
}

function previewContextDecision(binding, frameInput) {
  const frame = buildContextFrame({
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    ...frameInput,
  });
  return decideContextOperation(frame);
}

function selectedSourceRefsFromDecision(decision) {
  return new Set((decision?.selectedSources ?? []).map((source) => source.sourceRef).filter(Boolean));
}

function runtimeMessageSourceRef(message) {
  return `runtime-message:${message.index}`;
}

function recordPromptUsage(binding, body = {}, usage, runId) {
  const calls = promptCallsBySession.get(binding.sessionId) ?? [];
  const nativeCallId = firstString(body.callId, body.hookInput?.callID, body.hookInput?.callId);
  const nativeMessageId = firstString(body.messageId, body.hookInput?.messageID, body.hookInput?.messageId);
  const existing = [...calls].reverse().find((call) =>
    (nativeCallId && call.nativeCallId === nativeCallId)
    || (nativeMessageId && call.nativeMessageId === nativeMessageId)
    || call.runId === runId,
  );
  if (existing) {
    updatePromptCall(binding.sessionId, existing.id, { usage, status: "completed" });
    return existing;
  }
  return recordPromptCall(binding, body, { route: "run.usage", runId, usage, status: "completed" });
}

function buildOrRefreshTaskCanvas(binding, input = {}) {
  const task = input.task ?? tasks.get(binding.taskId);
  const existing = taskCanvasesBySession.get(binding.sessionId);
  const result = buildTaskCanvasProjection({
    binding,
    existingCanvasId: existing?.id,
    task,
    workingState: input.workingState,
    evidence: Array.isArray(input.evidence) ? input.evidence : [],
    graphSummaries: Array.isArray(input.graphSummaries) ? input.graphSummaries : readPlatformGraphSummaries(binding),
    toolRefs: toolResultRefsBySession.get(binding.sessionId) ?? [],
    selectedSourceRefs: input.selectedSourceRefs,
  });
  const canvas = result.canvas;
  if (result.coveredToolResultRefs.length > 0) {
    toolResultRefsBySession.set(binding.sessionId, result.coveredToolResultRefs);
  }
  taskCanvasesBySession.set(binding.sessionId, canvas);
  return canvas;
}

function renderTaskCanvasSummary(input) {
  const lines = [
    `Goal: ${input.task?.objective || input.task?.title || "Continue current task"}`,
  ];
  const latestToolRefs = input.toolRefs.slice(-5);
  if (latestToolRefs.length) {
    lines.push("Tool refs:");
    for (const ref of latestToolRefs) {
      lines.push(`- ${ref.id} (${ref.resultRef}) ${ref.status}: ${singleLine(ref.outputSummary).slice(0, 220)}`);
    }
  }
  const failures = input.evidence.filter((item) => item.kind === "failure").slice(0, 3);
  if (failures.length) {
    lines.push("Failures:");
    for (const failure of failures) {
      lines.push(`- ${singleLine(`${failure.subject}: ${failure.claim}`).slice(0, 220)}`);
    }
  }
  return lines.join("\n");
}

function renderCompactTaskCanvasSummary(input) {
  const lines = [
    `Goal: ${singleLine(input.task?.objective || input.task?.title || "Continue current task").slice(0, 220)}`,
  ];
  const files = Array.isArray(input.filePaths) ? input.filePaths.filter(Boolean).slice(0, 6) : [];
  if (files.length) {
    lines.push(`Files: ${files.map((filePath) => singleLine(filePath).slice(0, 80)).join(", ")}`);
  }
  const failures = input.evidence.filter((item) => item.kind === "failure").slice(0, 3);
  for (const failure of failures) {
    lines.push(`Fail: ${singleLine(`${failure.subject}: ${failure.claim}`).slice(0, 180)}`);
  }
  const latestToolRefs = input.toolRefs.slice(-5);
  for (const ref of latestToolRefs) {
    lines.push(`Tool ${ref.id} ${ref.status}: ${singleLine(ref.outputSummary).slice(0, 150)}`);
  }
  return lines.join("\n");
}

function renderTaskCanvasMermaid(nodes, edges) {
  if (nodes.length === 0) {
    return "";
  }
  const lines = ["flowchart TD"];
  const visibleNodes = nodes.slice(0, 18);
  const visibleNodeIds = new Set(visibleNodes.map((node) => node.id));
  for (const node of visibleNodes) {
    lines.push(`  ${node.id}["${escapeMermaidLabel(node.label)}"]`);
  }
  for (const edge of edges.filter((edge) => visibleNodeIds.has(edge.from) && visibleNodeIds.has(edge.to)).slice(0, 24)) {
    lines.push(`  ${edge.from} -- ${edge.kind} --> ${edge.to}`);
  }
  return lines.join("\n");
}

function sanitizeCanvasLabel(value) {
  return singleLine(String(value ?? "")).slice(0, 180) || "context";
}

function escapeMermaidLabel(value) {
  return sanitizeCanvasLabel(value).replace(/"/g, "'");
}

function singleLine(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

async function persistPromptReplayArtifacts(binding, input) {
  const promptCallId = input.promptCall?.id ?? `pcall_${shortHash(`${binding.sessionId}:${Date.now()}`)}`;
  const artifactSetId = `part_${shortHash(`${binding.sessionId}:${promptCallId}:${input.promptAssemblyPlan.id}`)}`;
  const dir = path.join(PROMPT_ARTIFACT_DIR, sanitizePathSegment(binding.sessionId), sanitizePathSegment(promptCallId));
  await mkdir(dir, { recursive: true });

  const finalMessages = [
    ...input.messages.filter((message) => input.keepIndexes.includes(message.index)).map((message) => ({
      id: message.id,
      index: message.index,
      role: message.role,
      text: message.content,
      tokenEstimate: message.tokenEstimate,
    })),
    ...input.injectedMessages.map((message, offset) => ({
      id: message.id,
      index: `injected_${offset}`,
      role: message.role,
      text: message.text,
      tokenEstimate: estimateTokens(message.text),
    })),
  ];

  const before = {
    version: "1",
    artifactSetId,
    promptCallId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    createdAt: new Date().toISOString(),
    contextMode: "replace",
    replaceBehavior: input.replaceBehavior,
    nativeMessages: input.messages.map((message) => ({
      id: message.id,
      index: message.index,
      role: message.role,
      text: message.rawContent ?? message.content,
      strippedText: message.content,
      isPlatformContext: message.isPlatformContext,
      tokenEstimate: message.rawTokenEstimate ?? message.tokenEstimate,
    })),
  };
  const plan = {
    version: "1",
    artifactSetId,
    promptCallId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    promptAssemblyPlan: input.promptAssemblyPlan,
    replaceBehavior: input.replaceBehavior,
    replaceStrategy: input.strategy,
    coverageGate: input.coverageGate,
    activeCanvasId: input.activeCanvas?.id,
    loadedContext: {
      turnId: input.loadedContext.turnId,
      workingStateId: input.loadedContext.workingStateId,
      snapshotId: input.loadedContext.snapshotId,
      tokenUsage: input.loadedContext.debug?.tokenUsage,
      droppedBlockRefs: input.loadedContext.debug?.droppedBlockRefs,
    },
    injectedContext: input.injectedContext.debug,
  };
  const after = {
    version: "1",
    artifactSetId,
    promptCallId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    createdAt: new Date().toISOString(),
    keepIndexes: input.keepIndexes,
    droppedIndexes: input.droppedIndexes,
    injectedMessages: input.injectedMessages,
    replaceBehavior: input.replaceBehavior,
    note: input.replaceBehavior === "shadow" ? "shadow artifacts show the planned replacement prompt; OpenCode received native messages" : undefined,
    finalMessages,
    finalTokenEstimate: finalMessages.reduce((sum, message) => sum + (message.tokenEstimate ?? estimateTokens(message.text)), 0),
  };

  const files = {
    before: path.join(dir, "prompt-before.json"),
    plan: path.join(dir, "prompt-plan.json"),
    after: path.join(dir, "prompt-after.json"),
  };
  await Promise.all([
    writeJsonFile(files.before, before),
    writeJsonFile(files.plan, plan),
    writeJsonFile(files.after, after),
  ]);
  const record = {
    id: artifactSetId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    promptCallId,
    promptAssemblyPlanId: input.promptAssemblyPlan.id,
    files,
    createdAt: new Date().toISOString(),
  };
  const records = promptArtifactsBySession.get(binding.sessionId) ?? [];
  promptArtifactsBySession.set(binding.sessionId, [...records, record].slice(-200));
  updatePromptCall(binding.sessionId, promptCallId, { promptArtifactSetId: artifactSetId });
  return record;
}

async function writeJsonFile(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function sanitizePathSegment(value) {
  return String(value ?? "unknown").replace(/[^A-Za-z0-9_.-]+/g, "_").slice(0, 120) || "unknown";
}

function persistPromptAssemblyPlan(binding, input) {
  const tokenBefore = input.messages.reduce((sum, message) => sum + (message.rawTokenEstimate ?? message.tokenEstimate), 0);
  const selectedNativeTokens = Math.max(0, input.selectedTokenEstimate ?? 0);
  const injectedTokens = Math.max(0, input.injectedTokenEstimate ?? 0);
  const tokenAfter = selectedNativeTokens + injectedTokens;
  const droppedTokens = Math.max(0, tokenBefore - selectedNativeTokens);
  const unsafeDropReasons = input.coverage
    .filter((item) => item.coverageStatus === "uncovered" && item.canDrop === false && input.droppedIndexes.includes(item.nativeMessageIndex))
    .map((item) => item.reason);
  const plan = {
    id: `pap_${shortHash(`${binding.sessionId}:${input.promptCall?.id ?? ""}:${Date.now()}:${input.keepIndexes.join(",")}`)}`,
    promptCallId: input.promptCall?.id,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    mode: input.mode,
    keepMessages: input.keepIndexes.map((index) => buildPromptMessageDecision(input.messages, index, "keep")),
    dropMessages: input.droppedIndexes.map((index) => buildPromptMessageDecision(input.messages, index, "drop")),
    injectMessages: input.injectedMessages,
    coverage: input.coverage,
    tokenBefore,
    tokenAfter,
    selectedNativeTokens,
    injectedTokens,
    droppedTokens,
    expectedSavings: tokenBefore - tokenAfter,
    unsafeDropReasons,
    activeCanvasId: input.activeCanvasId,
    contextDecisionId: input.contextDecision?.id,
    contextDecision: input.contextDecision,
    contextOperationPlan: input.contextOperationPlan,
    coverageGate: input.coverageGate,
    replaceBehavior: input.replaceBehavior,
    replaceStrategy: input.replaceStrategy,
    reason: input.reason,
    createdAt: new Date().toISOString(),
  };
  const plans = promptAssemblyPlansBySession.get(binding.sessionId) ?? [];
  promptAssemblyPlansBySession.set(binding.sessionId, [...plans, plan].slice(-200));
  if (input.promptCall?.id) {
    updatePromptCall(binding.sessionId, input.promptCall.id, { assemblyPlanId: plan.id });
  }
  return plan;
}

function buildPromptMessageDecision(messages, index, action) {
  const message = messages.find((candidate) => candidate.index === index);
  return {
    index,
    id: message?.id,
    role: message?.role,
    action,
    tokenEstimate: message?.rawTokenEstimate ?? message?.tokenEstimate ?? 0,
    reason: message?.isPlatformContext
      ? "platform-injected context is excluded from native prompt history"
      : action === "keep"
        ? "selected for final OpenCode prompt"
        : "not selected for final OpenCode prompt",
  };
}

function buildBasicPromptCoverage(binding, messages, keepIndexes, droppedIndexes, context = {}) {
  const keepSet = new Set(keepIndexes);
  const droppedSet = new Set(droppedIndexes);
  const toolRefs = toolResultRefsBySession.get(binding.sessionId) ?? [];
  const evidenceRefs = Array.isArray(context.evidence) ? context.evidence : [];
  const runSummaries = Array.isArray(context.runSummaries) ? context.runSummaries : [];
  const memoryRecords = Array.isArray(context.memoryRecords) ? context.memoryRecords : [];
  const activeCanvas = context.activeCanvas;
  return messages.map((message) => {
    const isPlatform = message.isPlatformContext || containsPlatformContextBlock(message.rawContent ?? message.content ?? "");
    const isKept = keepSet.has(message.index);
    const isDropped = droppedSet.has(message.index);
    const toolCoverage = isDropped && !isPlatform && !isKept
      ? findToolResultCoverageForMessage(message, toolRefs)
      : undefined;
    const evidenceCoverage = isDropped && !isPlatform && !isKept
      ? findEvidenceCoverageForMessage(message, evidenceRefs)
      : undefined;
    const canvasCoverage = isDropped && !isPlatform && !isKept
      ? findCanvasCoverageForMessage(message, activeCanvas)
      : undefined;
    const runSummaryCoverage = isDropped && !isPlatform && !isKept
      ? findRunSummaryCoverageForMessage(message, runSummaries)
      : undefined;
    const memoryCoverage = isDropped && !isPlatform && !isKept
      ? findMemoryCoverageForMessage(message, memoryRecords)
      : undefined;
    const coverageDecision = decideCoverageDropSafety(message, {
      toolCoverage,
      evidenceCoverage,
      canvasCoverage,
      runSummaryCoverage,
      memoryCoverage,
    });
    const coveredBy = [];
    if (isPlatform) {
      coveredBy.push({ kind: "injection-filter", id: "platform-context-stripper", confidence: 1 });
    } else if (isKept) {
      coveredBy.push({ kind: "native-message", id: message.id, confidence: 1 });
    } else {
      if (toolCoverage) {
        coveredBy.push({ kind: "tool-result-ref", id: toolCoverage.id, confidence: toolCoverage.confidence });
      }
      if (evidenceCoverage) {
        coveredBy.push({ kind: "evidence-ref", id: evidenceCoverage.id, confidence: evidenceCoverage.confidence });
      }
      if (canvasCoverage) {
        coveredBy.push({ kind: "canvas-node", id: canvasCoverage.id, confidence: canvasCoverage.confidence });
      }
      if (runSummaryCoverage) {
        coveredBy.push({ kind: "run-summary", id: runSummaryCoverage.id, confidence: runSummaryCoverage.confidence });
      }
      if (memoryCoverage) {
        coveredBy.push({ kind: "memory-record", id: memoryCoverage.id, confidence: memoryCoverage.confidence });
      }
    }
    const hasStrongCoverage = coverageDecision.canDrop;
    const hasCanvasOnlyCoverage = Boolean(canvasCoverage) && !hasStrongCoverage;
    return {
      nativeMessageId: message.id,
      nativeMessageIndex: message.index,
      coveredBy,
      coverageStatus: isPlatform || isKept || hasStrongCoverage ? "covered" : hasCanvasOnlyCoverage ? "partial" : "uncovered",
      canDrop: isPlatform || !isDropped || hasStrongCoverage,
      reason: isPlatform
        ? "message only contains platform-injected context and is safe to drop"
        : isKept
          ? "native message is preserved"
          : coverageDecision.reason
            ? coverageDecision.reason
          : toolCoverage
            ? `native tool output is covered by ${toolCoverage.id}`
            : evidenceCoverage
              ? `native message is covered by evidence ${evidenceCoverage.id}`
              : runSummaryCoverage
                ? `native message is covered by run summary ${runSummaryCoverage.id}`
                : memoryCoverage
                  ? `native message is covered by memory record ${memoryCoverage.id}`
              : canvasCoverage
                ? `native message is partially represented by active canvas ${canvasCoverage.id}`
          : "native message was dropped by runtime selection without coverage proof",
    };
  });
}

function decideCoverageDropSafety(message, coverage) {
  const threshold = requiredCoverageConfidence(message);
  const toolOk = (coverage.toolCoverage?.confidence ?? 0) >= threshold.tool;
  const evidenceOk = (coverage.evidenceCoverage?.confidence ?? 0) >= threshold.evidence;
  const canvasOk = (coverage.canvasCoverage?.confidence ?? 0) >= threshold.canvas;
  const runSummaryOk = (coverage.runSummaryCoverage?.confidence ?? 0) >= threshold.runSummary;
  const memoryOk = (coverage.memoryCoverage?.confidence ?? 0) >= threshold.memory;
  const text = `${message.content ?? ""}\n${message.rawContent ?? ""}`;
  const isUserConstraint = message.role === "user" && /\b(do not|don't|must|never|keep|avoid|constraint|requirement)\b/i.test(text);
  if (isUserConstraint) {
    return {
      canDrop: false,
      reason: "user constraints require native preservation unless promoted to hard anchors",
    };
  }
  if (message.role === "tool") {
    if (toolOk && (evidenceOk || canvasOk || (coverage.toolCoverage?.confidence ?? 0) >= 0.7)) {
      return {
        canDrop: true,
        reason: `native tool output is covered by ${coverage.toolCoverage?.id}`,
      };
    }
    return {
      canDrop: false,
      reason: "tool output requires a ToolResultRef plus evidence or canvas coverage before deletion",
    };
  }
  if (evidenceOk || toolOk || runSummaryOk || memoryOk) {
    return {
      canDrop: true,
      reason: evidenceOk
        ? `native message is covered by evidence ${coverage.evidenceCoverage?.id}`
        : toolOk
          ? `native message is covered by tool result ${coverage.toolCoverage?.id}`
          : runSummaryOk
            ? `native message is covered by run summary ${coverage.runSummaryCoverage?.id}`
            : `native message is covered by memory record ${coverage.memoryCoverage?.id}`,
    };
  }
  if (isLowRiskDroppableMessage(message)) {
    return {
      canDrop: true,
      reason: "low-risk native history can be folded without explicit coverage proof",
    };
  }
  return {
    canDrop: false,
    reason: canvasOk
      ? `native message is only partially represented by active canvas ${coverage.canvasCoverage?.id}`
      : undefined,
  };
}

function isLowRiskDroppableMessage(message) {
  const text = `${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}`;
  const tokenEstimate = message.rawTokenEstimate ?? message.tokenEstimate ?? 0;
  if (message.role === "tool" || message.role === "user") {
    return false;
  }
  if (tokenEstimate >= 300) {
    return false;
  }
  if (/\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text)) {
    return false;
  }
  if (/\b(do not|don't|must|never|keep|avoid|constraint|requirement)\b/i.test(text)) {
    return false;
  }
  return true;
}

function requiredCoverageConfidence(message) {
  const text = `${message.content ?? ""}\n${message.rawContent ?? ""}`;
  const tokenEstimate = message.rawTokenEstimate ?? message.tokenEstimate ?? 0;
  const hasFailure = /\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text);
  if (message.role === "tool") {
    return { tool: 0.45, evidence: hasFailure ? 0.55 : 0.5, canvas: 0.45, runSummary: 0.65, memory: 0.7 };
  }
  if (hasFailure) {
    return { tool: 0.6, evidence: 0.55, canvas: 0.55, runSummary: 0.65, memory: 0.7 };
  }
  if (tokenEstimate >= 300) {
    return { tool: 0.5, evidence: 0.5, canvas: 0.5, runSummary: 0.55, memory: 0.6 };
  }
  return { tool: 0.45, evidence: 0.45, canvas: 0.45, runSummary: 0.5, memory: 0.55 };
}

function applyCoverageGate(input) {
  const initialKeep = new Set(input.candidateKeepIndexes);
  const candidateDropped = input.messages.map((message) => message.index).filter((index) => !initialKeep.has(index));
  const initialCoverage = buildBasicPromptCoverage(
    input.binding,
    input.messages,
    [...initialKeep],
    candidateDropped,
    input.coverageContext,
  );
  const restored = [];
  const blocked = [];
  let selectedTokens = estimateSelectedMessageTokens(input.messages, [...initialKeep]);
  const tokenBudget = Number.isFinite(input.tokenBudget) && input.tokenBudget > 0 ? input.tokenBudget : Infinity;
  for (const coverage of initialCoverage) {
    if (!candidateDropped.includes(coverage.nativeMessageIndex)) {
      continue;
    }
    const message = input.messages.find((candidate) => candidate.index === coverage.nativeMessageIndex);
    if (!message || message.isPlatformContext) {
      continue;
    }
    const risk = classifyDropRisk(message);
    if (risk.risky && !coverage.canDrop) {
      const messageTokens = message.rawTokenEstimate ?? message.tokenEstimate ?? 0;
      const canFit = selectedTokens + messageTokens <= tokenBudget;
      if (!risk.critical && !canFit) {
        blocked.push({
          index: message.index,
          messageId: message.id,
          reason: `${risk.reason}; not restored because it would exceed runtime token budget`,
          tokenEstimate: messageTokens,
        });
        continue;
      }
      initialKeep.add(message.index);
      selectedTokens += messageTokens;
      restored.push({
        index: message.index,
        messageId: message.id,
        reason: risk.reason,
        tokenEstimate: messageTokens,
      });
    }
  }
  const keepIndexes = input.messages
    .filter((message) => initialKeep.has(message.index) && message.content && !message.isPlatformContext)
    .map((message) => message.index);
  const keepSet = new Set(keepIndexes);
  const droppedIndexes = input.messages.map((message) => message.index).filter((index) => !keepSet.has(index));
  return {
    keepIndexes,
    droppedIndexes,
    gate: {
      restored,
      restoredCount: restored.length,
      blocked,
      blockedCount: blocked.length,
      mode: restored.length ? "coverage-gated" : "unchanged",
    },
  };
}

function classifyDropRisk(message) {
  const tokenEstimate = message.rawTokenEstimate ?? message.tokenEstimate ?? 0;
  const text = `${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}`;
  if (message.role === "tool") {
    return { risky: true, critical: true, reason: "uncovered tool output must be preserved" };
  }
  if (/\b(do not|don't|must|never|keep|avoid|constraint|requirement)\b/i.test(text)) {
    return { risky: true, critical: true, reason: "uncovered user constraint must be preserved" };
  }
  if (tokenEstimate >= 300) {
    return { risky: true, critical: false, reason: "uncovered long native message should be preserved when budget allows" };
  }
  if (/\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text)) {
    return { risky: true, critical: false, reason: "uncovered failure or test evidence should be preserved when budget allows" };
  }
  return { risky: false, critical: false, reason: "low-risk uncovered message may be dropped" };
}

function estimateSelectedMessageTokens(messages, keepIndexes) {
  const keepSet = new Set(keepIndexes);
  return messages.reduce((sum, message) => (
    keepSet.has(message.index) ? sum + (message.rawTokenEstimate ?? message.tokenEstimate ?? 0) : sum
  ), 0);
}

function findToolResultCoverageForMessage(message, toolRefs) {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}`.toLowerCase();
  if (!text.trim()) {
    return undefined;
  }
  const candidates = [];
  for (const ref of toolRefs) {
    let score = 0;
    const callId = String(ref.callId ?? "").toLowerCase();
    if (callId && (text.includes(callId) || callId.includes(String(message.id ?? "").toLowerCase()))) {
      score += message.role === "tool" ? 0.7 : 0.55;
    }
    if (ref.toolName && text.includes(String(ref.toolName).toLowerCase())) {
      score += 0.15;
    }
    if (ref.command && text.includes(String(ref.command).toLowerCase())) {
      score += 0.25;
    }
    const commandTokens = tokenizeRuntimeLike(ref.command ?? "");
    const commandOverlap = [...commandTokens].filter((token) => token.length >= 4 && text.includes(token)).length;
    if (commandOverlap > 0) {
      score += Math.min(0.25, commandOverlap * 0.05);
    }
    for (const filePath of ref.filePaths ?? []) {
      const normalized = String(filePath).toLowerCase();
      if (normalized && text.includes(normalized)) {
        score += 0.2;
        continue;
      }
      const baseName = path.basename(normalized);
      if (baseName && baseName.length >= 4 && text.includes(baseName)) {
        score += 0.12;
      }
    }
    const summaryTokens = tokenizeRuntimeLike(`${ref.inputSummary ?? ""} ${ref.outputSummary ?? ""}`);
    const overlap = [...summaryTokens].filter((token) => token.length >= 4 && text.includes(token)).length;
    score += Math.min(0.45, overlap * 0.045);
    if (ref.status === "error" && /\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(text)) {
      score += 0.15;
    }
    if (message.role === "tool" && score > 0) {
      score += 0.15;
    }
    if (score >= 0.45) {
      candidates.push({ id: ref.id, confidence: Math.min(0.95, score) });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function findEvidenceCoverageForMessage(message, evidenceRefs) {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}`;
  if (!text.trim() || !Array.isArray(evidenceRefs) || evidenceRefs.length === 0) {
    return undefined;
  }
  const candidates = [];
  for (const evidence of evidenceRefs) {
    if ((evidence.subject ?? evidence.sourceToolName) === "message") {
      continue;
    }
    const evidenceText = [
      evidence.claim,
      evidence.kind,
      evidence.source,
      ...(Array.isArray(evidence.filePaths) ? evidence.filePaths : []),
    ].filter(Boolean).join("\n");
    const confidence = estimateTextCoverageConfidence(text, evidenceText);
    if (confidence >= 0.5) {
      candidates.push({ id: evidence.id, confidence });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function findCanvasCoverageForMessage(message, activeCanvas) {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}`;
  const nodes = Array.isArray(activeCanvas?.nodes) ? activeCanvas.nodes : [];
  if (!text.trim() || nodes.length === 0) {
    return undefined;
  }
  const candidates = [];
  for (const node of nodes) {
    const nodeText = [
      node.label,
      node.kind,
      ...(Array.isArray(node.sourceRefs) ? node.sourceRefs : []),
    ].filter(Boolean).join("\n");
    const confidence = estimateTextCoverageConfidence(text, nodeText);
    if (confidence >= 0.45) {
      candidates.push({ id: `${activeCanvas.id}:${node.id}`, confidence: Math.min(0.8, confidence) });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function findRunSummaryCoverageForMessage(message, runSummaries) {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}`;
  if (!text.trim() || !Array.isArray(runSummaries) || runSummaries.length === 0) {
    return undefined;
  }
  const candidates = [];
  for (const summary of runSummaries) {
    const summaryText = [summary.summary, summary.summaryText, summary.title, summary.turnId].filter(Boolean).join("\n");
    const confidence = estimateTextCoverageConfidence(text, summaryText);
    if (confidence >= 0.5) {
      candidates.push({ id: summary.id, confidence });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function findMemoryCoverageForMessage(message, memoryRecords) {
  const text = `${message.id ?? ""}\n${message.role ?? ""}\n${message.content ?? ""}\n${message.rawContent ?? ""}`;
  if (!text.trim() || !Array.isArray(memoryRecords) || memoryRecords.length === 0) {
    return undefined;
  }
  const candidates = [];
  for (const memory of memoryRecords) {
    const memoryText = [memory.title, memory.summary, memory.content, memory.kind].filter(Boolean).join("\n");
    const confidence = estimateTextCoverageConfidence(text, memoryText);
    if (confidence >= 0.55) {
      candidates.push({ id: memory.id, confidence });
    }
  }
  return candidates.sort((left, right) => right.confidence - left.confidence)[0];
}

function estimateTextCoverageConfidence(text, referenceText) {
  const textTokens = tokenizeRuntimeLike(text);
  const refTokens = tokenizeRuntimeLike(referenceText);
  const strongRefTokens = [...refTokens].filter((token) => token.length >= 4);
  if (textTokens.size === 0 || strongRefTokens.length === 0) {
    return 0;
  }
  let overlap = 0;
  for (const token of strongRefTokens) {
    if (textTokens.has(token)) {
      overlap += 1;
    }
  }
  const ratio = overlap / Math.min(Math.max(textTokens.size, 1), Math.max(strongRefTokens.length, 1));
  const directBoost = String(referenceText).trim()
    && String(text).toLowerCase().includes(String(referenceText).trim().toLowerCase().slice(0, 80))
    ? 0.25
    : 0;
  return Math.min(0.95, ratio + directBoost);
}

function archivePriorTurnSummary(sessionId, previousTurn, nextTurn, previousWorkingState, task, existingRunSummaries) {
  const record = createPriorTurnSummary({
    previousTurn,
    nextTurn,
    previousWorkingState,
    taskId: task?.id,
    createId: (summary) => `run_summary_${shortHash(`${previousTurn?.turnId}:${summary}`)}`,
  });
  if (!record) {
    return;
  }
  runSummariesBySession.set(
    sessionId,
    dedupeRunSummaries([record, ...existingRunSummaries]).slice(0, 8),
  );
}

function readPlatformRunSummaries(binding) {
  return [...store.runs.values()]
    .filter((run) => run.sessionId === binding.sessionId && run.taskId === binding.taskId)
    .map((run) => {
      const summary = run.metadata?.platformRunSummary;
      if (!summary || typeof summary !== "object" || typeof summary.summaryText !== "string") {
        return undefined;
      }
      return {
        id: `platform_run_summary_${run.id}`,
        runId: run.id,
        taskId: run.taskId,
        turnId: String(run.metadata?.messageId ?? run.id),
        createdAt: typeof summary.generatedAt === "string" ? summary.generatedAt : (run.endedAt ?? run.startedAt ?? new Date().toISOString()),
        summary: summary.summaryText,
      };
    })
    .filter(Boolean);
}

function readRelevantMemoryRecords(binding, query = "") {
  return [
    ...memories.values(),
    ...memorySubsystem.state.records.values(),
  ]
    .filter((record) => record.workspaceId === binding.workspaceId)
    .sort((left, right) => scoreMemory(right, query) - scoreMemory(left, query))
    .slice(0, 8);
}

function readPlatformEvidenceRefs(binding) {
  return dedupeEvidenceRefs(
    [...store.runs.values()]
      .filter((run) => run.sessionId === binding.sessionId && run.taskId === binding.taskId)
      .flatMap((run) => {
        const records = run.metadata?.platformEvidenceRefs;
        if (!Array.isArray(records)) {
          return [];
        }
        return records
          .filter((record) => record && typeof record === "object" && typeof record.id === "string")
          .map((record) => ({
            id: record.id,
            kind: record.kind,
            subject: record.subject,
            claim: record.claim,
            confidence: typeof record.confidence === "number" ? record.confidence : 0.7,
            sourceRunId: record.sourceRunId ?? run.id,
            sourceToolName: record.sourceToolName,
          }));
      }),
  );
}

function readPlatformGraphSummaries(binding) {
  const result = [];
  const task = store.getTask(binding.taskId);
  const session = store.getSession(binding.sessionId);
  for (const graph of [
    task?.metadata?.[TASK_GRAPH_INDEX_METADATA_KEY],
    session?.metadata?.[SESSION_GRAPH_INDEX_METADATA_KEY],
    ...[...store.runs.values()]
      .filter((run) => run.sessionId === binding.sessionId && run.taskId === binding.taskId)
      .map((run) => run.metadata?.platformRunGraphIndex),
  ]) {
    if (!graph || typeof graph !== "object" || !Array.isArray(graph.nodes)) {
      continue;
    }
    for (const node of graph.nodes) {
      if (!node || typeof node !== "object" || typeof node.id !== "string") {
        continue;
      }
      result.push({
        id: node.id,
        kind: typeof node.kind === "string" ? node.kind : "graph-node",
        title: typeof node.title === "string" ? node.title : undefined,
        summaryText: typeof node.summaryText === "string" ? node.summaryText : undefined,
        status: typeof node.status === "string" ? node.status : undefined,
        freshnessTs: typeof node.freshnessTs === "string" ? node.freshnessTs : undefined,
      });
    }
  }
  return dedupeGraphSummaries(result).slice(0, 80);
}

function dedupeGraphSummaries(records) {
  const seen = new Set();
  const result = [];
  for (const record of records) {
    const key = `${record.id}:${record.summaryText ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(record);
  }
  return result;
}

function loadLongRangeFolds(binding, task, sessionMessages) {
  const existing = longRangeFoldsBySession.get(binding.sessionId) ?? [];
  const olderMessages = sessionMessages.slice(0, Math.max(0, sessionMessages.length - 2));
  if (olderMessages.length < 2) {
    return existing;
  }
  const foldedSummary = olderMessages
    .slice(-4)
    .map((message) => `${message.role}: ${summarize(message.content)}`)
    .join("\n");
  const snapshot = {
    version: "1",
    id: `lfold_${shortHash(`${binding.sessionId}:${foldedSummary}`)}`,
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    generatedAt: new Date().toISOString(),
    intentSummary: task?.objective || "Earlier session context",
    foldedSummary,
    sourceBlockRefs: olderMessages.map((message) => message.id),
    sourceTurnIds: existing.flatMap((fold) => fold.sourceTurnIds || []),
  };
  const folds = [snapshot];
  longRangeFoldsBySession.set(binding.sessionId, folds);
  return folds;
}

async function prepareBridgeRun(binding, body = {}, reason = "prepare") {
  await finalizeActiveBridgeRun(binding, `superseded_by_${reason}`);
  syncPlatformTask(binding, { status: "running" });
  const prepared = await platform.runtime.bridge.prepareRun({
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    runtime: "opencode-native",
    model: typeof body.model === "string" ? body.model : undefined,
    capabilityPolicy: {
      ...defaultCapabilityPolicy,
      context: resolveContextMode(body),
      memory: "platform",
      tasks: "observe-native",
      artifacts: "observe",
    },
    metadata: {
      directory: binding.directory,
      namespace: binding.namespace,
      opencodeSessionId: binding.opencodeSessionId,
      callId: typeof body.callId === "string" ? body.callId : undefined,
      messageId: typeof body.messageId === "string" ? body.messageId : undefined,
      reason,
    },
  });
  activeRunsBySession.set(binding.sessionId, {
    runId: prepared.run.id,
    createdAt: new Date().toISOString(),
    reason,
  });
  scheduleIdleFinalize(binding);
  await ingestBridgeEvent(prepared.run.id, buildRunStartedEvent(binding, prepared.run.id, body));
  return prepared;
}

async function ensureActiveBridgeRun(binding, body = {}) {
  const active = activeRunsBySession.get(binding.sessionId);
  const run = active ? store.getRun(active.runId) : undefined;
  if (run && !isTerminalRunStatus(run.status)) {
    return run;
  }
  const prepared = await prepareBridgeRun(binding, body, "implicit_hook_event");
  return prepared.run;
}

async function finalizeActiveBridgeRun(binding, reason = "superseded") {
  const active = activeRunsBySession.get(binding.sessionId);
  if (!active) {
    return undefined;
  }
  clearIdleFinalize(binding.sessionId);
  const run = store.getRun(active.runId);
  activeRunsBySession.delete(binding.sessionId);
  if (!run || isTerminalRunStatus(run.status)) {
    return run;
  }
  const finalized = await platform.runtime.bridge.finalizeRun({
    runId: run.id,
    status: "completed",
    reason,
  });
  refreshPlatformDerivedContext(finalized);
  return finalized;
}

async function ingestBridgeEvent(runId, event) {
  const result = await platform.runtime.bridge.ingestEvent({
    runId,
    rawEvent: event,
    normalizeEvent: (rawEvent) => rawEvent,
  });
  if (result.terminal) {
    refreshPlatformDerivedContext(result.run);
  }
  return result;
}

function buildRunStartedEvent(binding, runId, body = {}) {
  return buildBridgeEvent(binding, runId, "run.started", {
    model: typeof body.model === "string" ? body.model : undefined,
    externalRef: binding.opencodeSessionId,
  });
}

function buildMessageCompletedEvent(binding, runId, input) {
  return buildBridgeEvent(binding, runId, "message.completed", {
    messageId: `native_msg_${shortHash(`${binding.sessionId}:${input.role}:${input.text}:${Date.now()}`)}`,
    role: input.role,
    text: input.text,
    parts: Array.isArray(input.parts) ? sanitizeJsonLike(input.parts) : undefined,
  });
}

function buildPromptMessageEvent(binding, runId, message) {
  return buildBridgeEvent(binding, runId, "message.completed", {
    messageId: message.id,
    role: message.role,
    text: message.content,
    nativeId: message.nativeId,
    nativeIndex: message.nativeIndex,
    parts: Array.isArray(message.parts) ? sanitizeJsonLike(message.parts) : undefined,
  });
}

function buildToolBridgeEvent(binding, runId, event) {
  if (event.phase === "before") {
    return buildBridgeEvent(binding, runId, "tool.call", {
      callId: event.callId,
      name: event.toolName,
      input: event.input ?? {},
    });
  }
  return buildBridgeEvent(binding, runId, "tool.result", {
    callId: event.callId,
    output: event.output ?? event.input ?? null,
    isError: event.isError === true,
  });
}

function buildBridgeEvent(binding, runId, type, payload) {
  return {
    id: `evt_${shortHash(`${runId}:${type}:${Date.now()}:${Math.random()}`)}`,
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    runId,
    adapter: "opencode-native",
    type,
    timestamp: new Date().toISOString(),
    payload,
  };
}

function normalizeUsage(value) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const inputTokens =
    readNumberLike(value.inputTokens) ??
    readNumberLike(value.input_tokens) ??
    readNumberLike(value.promptTokens) ??
    readNumberLike(value.prompt_tokens) ??
    readNumberLike(value.tokens?.input) ??
    readNumberLike(value.usage?.inputTokens) ??
    readNumberLike(value.usage?.input_tokens) ??
    readNumberLike(value.usage?.promptTokens) ??
    readNumberLike(value.usage?.prompt_tokens);
  const outputTokens =
    readNumberLike(value.outputTokens) ??
    readNumberLike(value.output_tokens) ??
    readNumberLike(value.completionTokens) ??
    readNumberLike(value.completion_tokens) ??
    readNumberLike(value.tokens?.output) ??
    readNumberLike(value.usage?.outputTokens) ??
    readNumberLike(value.usage?.output_tokens) ??
    readNumberLike(value.usage?.completionTokens) ??
    readNumberLike(value.usage?.completion_tokens);
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  return { inputTokens, outputTokens };
}

function readNumberLike(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function isTerminalRunStatus(status) {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function scheduleIdleFinalize(binding) {
  clearIdleFinalize(binding.sessionId);
  if (!Number.isFinite(RUN_IDLE_FINALIZE_MS) || RUN_IDLE_FINALIZE_MS <= 0) {
    return;
  }
  const timer = setTimeout(() => {
    void finalizeActiveBridgeRun(binding, "idle_timeout").catch(() => {
      // Idle finalization is best-effort and must not affect OpenCode.
    });
  }, RUN_IDLE_FINALIZE_MS);
  timer.unref?.();
  activeRunTimersBySession.set(binding.sessionId, timer);
}

function clearIdleFinalize(sessionId) {
  const timer = activeRunTimersBySession.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    activeRunTimersBySession.delete(sessionId);
  }
}

function syncPlatformTask(binding, patch = {}) {
  const current = store.getTask(binding.taskId);
  const memoryTask = tasks.get(binding.taskId);
  const now = new Date().toISOString();
  const next = {
    ...(current ?? {
      id: binding.taskId,
      workspaceId: binding.workspaceId,
      sessionId: binding.sessionId,
      title: memoryTask?.title ?? "OpenCode Active Task",
      objective: memoryTask?.objective,
      status: "running",
      createdAt: now,
      updatedAt: now,
    }),
    ...patch,
    updatedAt: now,
  };
  const saved = store.saveTask(next);
  tasks.set(binding.taskId, {
    ...(memoryTask ?? saved),
    ...saved,
  });
  return saved;
}

function refreshPlatformDerivedContext(run) {
  const task = store.getTask(run.taskId);
  const session = store.getSession(run.sessionId);
  if (!task || !session) {
    return;
  }
  const sessionTasks = store.listTasks().filter((item) => item.sessionId === session.id);
  const sessionRuns = [...store.runs.values()].filter((item) => item.sessionId === session.id);
  const taskRuns = sessionRuns.filter((item) => item.taskId === task.id);
  const taskDerived = buildTaskDerivedContext({ task, runs: taskRuns });
  const updatedTask = store.saveTask({
    ...task,
    metadata: {
      ...task.metadata,
      [TASK_SUMMARY_METADATA_KEY]: taskDerived.taskSummary,
      [TASK_GRAPH_INDEX_METADATA_KEY]: buildTaskGraphIndex({
        task,
        runs: taskRuns,
        sessionTasks,
      }),
    },
    updatedAt: new Date().toISOString(),
  });
  tasks.set(updatedTask.id, updatedTask);

  const sessionDerived = buildSessionDerivedContext({
    session,
    tasks: sessionTasks.map((item) => item.id === updatedTask.id ? updatedTask : item),
    runs: sessionRuns,
  });
  const updatedSession = store.saveSession({
    ...session,
    metadata: {
      ...session.metadata,
      [SESSION_SUMMARY_METADATA_KEY]: sessionDerived.sessionSummary,
      [SESSION_GRAPH_INDEX_METADATA_KEY]: buildSessionGraphIndex({
        session,
        tasks: sessionTasks.map((item) => item.id === updatedTask.id ? updatedTask : item),
        runs: sessionRuns,
      }),
    },
    updatedAt: new Date().toISOString(),
  });
  sessions.set(updatedSession.id, updatedSession);
}

async function recordToolEvent(binding, body, run) {
  const events = toolEventsBySession.get(binding.sessionId) ?? [];
  const phase = body.phase === "before" ? "before" : "after";
  const toolName = firstString(body.toolName, body.name, body.tool, "unknown_tool");
  const input = sanitizeJsonLike(body.input);
  const output = sanitizeJsonLike(body.output);
  const command = extractCommandFromUnknown(body.input);
  const explicitCallId = firstString(body.callId);
  const callId = explicitCallId ?? resolveToolCallId(binding, {
    phase,
    toolName,
    input,
    output,
    command,
  });
  const event = {
    id: `toolevt_${shortHash(`${binding.sessionId}:${Date.now()}:${events.length}`)}`,
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    namespace: binding.namespace,
    phase,
    callId,
    toolName,
    input,
    output,
    isError: body.isError === true,
    filePaths: extractFilePathsFromUnknown([body.input, body.output]),
    command,
    createdAt: new Date().toISOString(),
  };
  toolEventsBySession.set(binding.sessionId, [...events, event].slice(-200));
  updatePendingToolCalls(binding, event);
  if (event.phase === "after") {
    await maybeCreateToolResultRef(binding, event, run);
  }
  return event;
}

async function maybeCreateToolResultRef(binding, event, run) {
  const outputText = stableStringify(event.output);
  const outputTokens = estimateTokens(outputText);
  const shouldOffload = event.isError || outputTokens >= positiveNumber(TOOL_RESULT_OFFLOAD_TOKEN_THRESHOLD, 400);
  if (!shouldOffload || !outputText.trim()) {
    return undefined;
  }

  const refs = toolResultRefsBySession.get(binding.sessionId) ?? [];
  const existing = refs.find((ref) => ref.callId === event.callId && ref.toolName === event.toolName);
  if (existing) {
    return existing;
  }

  const promptCall = findNearestPromptCall(binding.sessionId, run?.id);
  const resultRef = `tool-result://${binding.sessionId}/${event.callId}/${shortHash(outputText)}`;
  const outputSummary = summarizeToolOutput(event, outputText);
  const inputSummary = summarize(stableStringify(event.input ?? {}));
  const record = {
    id: `toolref_${shortHash(`${binding.sessionId}:${event.callId}:${event.toolName}:${outputText}`)}`,
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    runId: run?.id,
    promptCallId: promptCall?.id,
    eventId: event.id,
    callId: event.callId,
    toolName: event.toolName,
    inputSummary,
    outputSummary,
    resultRef,
    filePaths: event.filePaths,
    command: event.command,
    status: event.isError ? "error" : "ok",
    tokenEstimate: outputTokens,
    coveredByCanvasNodeIds: [],
    createdAt: new Date().toISOString(),
  };
  const blob = {
    resultRef,
    toolResultRefId: record.id,
    output: event.output,
    tokenEstimate: outputTokens,
    createdAt: record.createdAt,
  };
  const artifactPath = await persistToolResultBlob(resultRef, blob);
  const persistedBlob = { ...blob, artifactPath };
  record.artifactPath = artifactPath;
  toolResultBlobs.set(resultRef, persistedBlob);
  toolResultRefsBySession.set(binding.sessionId, [...refs, record].slice(-200));
  return record;
}

async function persistToolResultBlob(resultRef, blob) {
  const filePath = toolResultBlobPath(resultRef);
  if (!filePath) {
    return undefined;
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeJsonFile(filePath, { ...blob, artifactPath: filePath });
  return filePath;
}

async function readToolResultBlob(resultRef) {
  if (!resultRef || typeof resultRef !== "string") {
    return undefined;
  }
  const inMemory = toolResultBlobs.get(resultRef);
  if (inMemory) {
    return inMemory;
  }
  const filePath = toolResultBlobPath(resultRef);
  if (!filePath) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8"));
    toolResultBlobs.set(resultRef, parsed);
    return parsed;
  } catch {
    return undefined;
  }
}

function toolResultBlobPath(resultRef) {
  const parsed = parseToolResultRef(resultRef);
  if (!parsed) {
    return undefined;
  }
  return path.join(
    TOOL_RESULT_DIR,
    sanitizePathSegment(parsed.sessionId),
    sanitizePathSegment(parsed.callId),
    `${sanitizePathSegment(parsed.hash)}.json`,
  );
}

function parseToolResultRef(resultRef) {
  try {
    const parsed = new URL(resultRef);
    if (parsed.protocol !== "tool-result:" || !parsed.hostname) {
      return undefined;
    }
    const [callId, hash] = parsed.pathname.split("/").filter(Boolean);
    if (!callId || !hash) {
      return undefined;
    }
    return { sessionId: parsed.hostname, callId, hash };
  } catch {
    return undefined;
  }
}

function findNearestPromptCall(sessionId, runId) {
  const calls = promptCallsBySession.get(sessionId) ?? [];
  return [...calls].reverse().find((call) => !runId || call.runId === runId);
}

function resolveToolCallId(binding, input) {
  if (input.phase === "after") {
    const pending = pendingToolCallsBySession.get(binding.sessionId) ?? [];
    const matched = [...pending].reverse().find((event) => event.toolName === input.toolName);
    if (matched) {
      return matched.callId;
    }
  }
  const signature = JSON.stringify({
    toolName: input.toolName,
    command: input.command,
    input: input.input,
  });
  return `tool_${shortHash(`${binding.sessionId}:${signature}`)}`;
}

function updatePendingToolCalls(binding, event) {
  const pending = pendingToolCallsBySession.get(binding.sessionId) ?? [];
  if (event.phase === "before") {
    pendingToolCallsBySession.set(binding.sessionId, [...pending, event].slice(-50));
    return;
  }
  pendingToolCallsBySession.set(
    binding.sessionId,
    pending.filter((candidate) => candidate.callId !== event.callId),
  );
}

function renderToolEventText(event) {
  return [
    `${event.toolName} ${event.phase}`,
    event.command ? `command: ${event.command}` : undefined,
    event.filePaths.length ? `files: ${event.filePaths.join(", ")}` : undefined,
    event.isError ? "error: true" : undefined,
    summarize(JSON.stringify(event.output ?? event.input ?? {})),
  ].filter(Boolean).join("\n");
}

function normalizePromptMessages(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((message, fallbackIndex) => {
      if (!message || typeof message !== "object") {
        return undefined;
      }
      const index = Number.isInteger(message.index) ? message.index : fallbackIndex;
      const id = firstString(message.id, message.messageId, `promptmsg_${index}`);
      const role = firstString(message.role, message.info?.role, "unknown");
      const rawText = typeof message.text === "string" ? message.text.trim() : "";
      const text = stripPlatformContextBlocks(rawText).trim();
      const parts = Array.isArray(message.parts) ? message.parts : [];
      const isPlatformContext = rawText.length > 0 && text.length === 0 && containsPlatformContextBlock(rawText);
      return {
        id,
        index,
        role,
        content: text,
        rawContent: rawText,
        parts,
        isPlatformContext,
        tokenEstimate: estimateTokens(text),
        rawTokenEstimate: estimateTokens(rawText),
        createdAt: new Date().toISOString(),
      };
    })
    .filter(Boolean);
}

async function syncPromptMessages(binding, messages, body = {}) {
  const normalized = messages
    .filter((message) => message.content && !message.isPlatformContext)
    .map((message) => ({
      id: `native_${shortHash(`${binding.sessionId}:${message.id}:${message.index}`)}`,
      nativeId: message.id,
      nativeIndex: message.index,
      role: message.role,
      content: message.content,
      parts: message.parts,
      createdAt: message.createdAt,
    }));
  if (normalized.length === 0) {
    return;
  }
  messagesBySession.set(binding.sessionId, normalized);
  for (const message of normalized) {
    ingestMessageEvidence(binding, message.content, Array.isArray(message.parts) ? message.parts : []);
  }
  await ingestPromptMessagesIntoBridge(binding, normalized, body);

  const latestUser = [...normalized].reverse().find((message) => message.role === "user");
  const task = tasks.get(binding.taskId);
  if (latestUser && task) {
    task.objective = latestUser.content;
    task.title = summarize(latestUser.content);
    task.updatedAt = new Date().toISOString();
    syncPlatformTask(binding, {
      title: task.title,
      objective: task.objective,
      status: "running",
    });
  }
}

async function ingestPromptMessagesIntoBridge(binding, messages, body = {}) {
  const run = await ensureActiveBridgeRun(binding, body);
  const seen = ingestedPromptMessageKeysBySession.get(binding.sessionId) ?? new Set();
  for (const message of messages) {
    const key = `${message.nativeId}:${message.nativeIndex}:${message.role}:${shortHash(message.content)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    await ingestBridgeEvent(run.id, buildPromptMessageEvent(binding, run.id, message));
  }
  ingestedPromptMessageKeysBySession.set(binding.sessionId, seen);
}

async function selectPromptMessages(binding, messages, body, promptCall) {
  const contextMode = resolveContextMode(body);
  const replaceBehavior = resolveReplaceBehavior(body);
  const candidateMessages = messages.filter((message) => message.content && !message.isPlatformContext);
  const messageTokenEstimate = messages.reduce((sum, message) => sum + (message.rawTokenEstimate ?? message.tokenEstimate), 0);
  const runtimeGuard = evaluateRuntimeProfileGuard({
    binding,
    contextMode,
    replaceBehavior,
    messageTokenEstimate,
    toolEvents: toolEventsBySession.get(binding.sessionId) ?? [],
  });
  if (runtimeGuard.bypass && contextMode === "replace" && candidateMessages.length > 0) {
    if (body?.runtimeBypassMode === "offload-only") {
      const offloadOnly = preserveNativePromptWithToolOffloadOnly({
        binding,
        messages,
        candidateMessages,
        body,
        promptCall,
        contextMode,
        replaceBehavior,
        messageTokenEstimate,
        guard: runtimeGuard,
      });
      if (offloadOnly) {
        return offloadOnly;
      }
    }
    return preserveNativePromptForRuntimeGuard({
      binding,
      messages,
      candidateMessages,
      body,
      promptCall,
      contextMode,
      replaceBehavior,
      messageTokenEstimate,
      guard: runtimeGuard,
    });
  }
  if (contextMode !== "replace" || candidateMessages.length === 0) {
    const task = tasks.get(binding.taskId);
    const currentTurn = turnsBySession.get(binding.sessionId);
    const workingState = currentTurn ? workingStatesByTurn.get(currentTurn.turnId) : undefined;
    const keepIndexes = candidateMessages.map((message) => message.index);
    const droppedIndexes = messages.map((message) => message.index).filter((index) => !keepIndexes.includes(index));
    const contextDecision = persistContextDecision(binding, {
      turnId: currentTurn?.turnId,
      promptCallId: promptCall?.id,
      adapter: {
        runtime: "opencode",
        canOwnAssemble: false,
        canModifyMessages: true,
        canModifySystem: true,
        hasAfterTurn: false,
        canCompact: false,
      },
      desiredMode: contextMode,
      taskObjective: task?.objective,
      workingState,
      snapshot: undefined,
      evidenceRefs: evidenceRefsBySession.get(binding.sessionId) ?? [],
      toolResultRefs: toolResultRefsBySession.get(binding.sessionId) ?? [],
      graphSummaries: readPlatformGraphSummaries(binding),
      activeCanvas: taskCanvasesBySession.get(binding.sessionId),
      runtimeMessages: messages.map((message) => ({
        id: message.id,
        index: message.index,
        role: message.role,
        content: message.content,
        tokenEstimate: message.rawTokenEstimate ?? message.tokenEstimate,
      })),
      strategySignals: {
        priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
        adapterHookConfidence: 0.82,
      },
      tokenEstimates: {
        native: messageTokenEstimate,
        selectedNative: candidateMessages.reduce((sum, message) => sum + message.tokenEstimate, 0),
        injected: 0,
      },
    });
    const plan = persistPromptAssemblyPlan(binding, {
      promptCall,
      mode: contextMode === "replace" ? "minimal" : "native",
      messages,
      keepIndexes,
      droppedIndexes,
      injectedMessages: [],
      selectedTokenEstimate: candidateMessages.reduce((sum, message) => sum + message.tokenEstimate, 0),
      injectedTokenEstimate: 0,
      replaceStrategy: undefined,
      coverage: buildBasicPromptCoverage(binding, messages, keepIndexes, droppedIndexes),
      contextDecision,
      reason: contextMode !== "replace" ? "non-replace mode preserves native message history" : "no non-platform runtime messages were provided",
    });
    return {
      contextMode,
      keepIndexes,
      droppedIndexes,
      messageTokenEstimate,
      selectedTokenEstimate: plan.selectedNativeTokens,
      promptAssemblyPlan: plan,
      contextDecision,
      reason: plan.reason,
    };
  }

  const task = tasks.get(binding.taskId);
  const workingState = turnsBySession.get(binding.sessionId)
    ? workingStatesByTurn.get(turnsBySession.get(binding.sessionId).turnId)
    : undefined;
  const evidence = dedupeEvidenceRefs([
    ...(evidenceRefsBySession.get(binding.sessionId) ?? []),
    ...readPlatformEvidenceRefs(binding),
  ]);
  const toolEvents = toolEventsBySession.get(binding.sessionId) ?? [];
  const toolResultRefs = toolResultRefsBySession.get(binding.sessionId) ?? [];
  const graphSummaries = readPlatformGraphSummaries(binding);
  const runtimeMessagesForDecision = messages.map((message) => ({
    id: message.id,
    sourceRef: runtimeMessageSourceRef(message),
    index: message.index,
    role: message.role,
    content: message.content,
    tokenEstimate: message.rawTokenEstimate ?? message.tokenEstimate,
  }));
  const initialStrategy = chooseReplaceStrategy({
    messages: candidateMessages,
    messageTokenEstimate,
    toolEvents,
    evidence,
    toolResultRefs,
    priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
  });
  const budget = Number.isFinite(initialStrategy.runtimeTokenBudget) && initialStrategy.runtimeTokenBudget > 0
    ? initialStrategy.runtimeTokenBudget
    : Number.isFinite(REPLACE_MESSAGE_TOKEN_BUDGET) && REPLACE_MESSAGE_TOKEN_BUDGET > 0
    ? REPLACE_MESSAGE_TOKEN_BUDGET
    : 12000;
  const previewDecision = previewContextDecision(binding, {
    turnId: turnsBySession.get(binding.sessionId)?.turnId,
    promptCallId: promptCall?.id,
    adapter: {
      runtime: "opencode",
      canOwnAssemble: false,
      canModifyMessages: true,
      canModifySystem: true,
      hasAfterTurn: false,
      canCompact: false,
    },
    desiredMode: "replace",
    taskObjective: task?.objective,
    workingState,
    snapshot: undefined,
    evidenceRefs: evidence,
    toolResultRefs,
    graphSummaries,
    activeCanvas: undefined,
    runtimeMessages: runtimeMessagesForDecision,
    strategySignals: {
      priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
      recentWriteCount: toolEvents.slice(-12).filter(isWriteLikeToolEvent).length,
      recentErrorCount: toolEvents.slice(-12).filter((event) => event.isError).length,
      replaceBehavior,
      adapterHookConfidence: 0.82,
    },
    tokenEstimates: {
      native: messageTokenEstimate,
      selectedNative: messageTokenEstimate,
      injected: 0,
      budget,
    },
  });
  const runtimeSelection = selectRuntimeContextForCall({
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    task,
    workingState,
    evidenceRefs: evidence,
    toolEvents,
    graphSummaries,
    messages: candidateMessages,
    tokenBudget: budget,
    selectedSourceRefs: selectedSourceRefsFromDecision(previewDecision),
  });
  const activeCanvas = buildOrRefreshTaskCanvas(binding, {
    task,
    workingState,
    evidence,
    graphSummaries,
    selectedSourceRefs: selectedSourceRefsFromDecision(previewDecision),
  });
  const coverageContext = {
    evidence,
    activeCanvas,
    runSummaries: dedupeRunSummaries([
      ...(runSummariesBySession.get(binding.sessionId) ?? []),
      ...readPlatformRunSummaries(binding),
    ]),
    memoryRecords: readRelevantMemoryRecords(binding, task?.objective ?? ""),
  };
  const guardedSelection = applyCoverageGate({
    binding,
    messages,
    candidateKeepIndexes: runtimeSelection.keepIndexes,
    tokenBudget: budget,
    coverageContext,
  });
  const forcedDroppedIndexes = messages.map((message) => message.index).filter((index) => !runtimeSelection.keepIndexes.includes(index));
  const effectiveSelection = replaceBehavior === "force"
    ? {
        keepIndexes: runtimeSelection.keepIndexes,
        droppedIndexes: forcedDroppedIndexes,
        gate: {
          ...guardedSelection.gate,
          restored: [],
          restoredCount: 0,
          blocked: [],
          blockedCount: 0,
          behavior: "force",
          reason: "force-replace bypassed coverage restore decisions",
        },
      }
    : guardedSelection;
  const keepIndexes = effectiveSelection.keepIndexes;
  const droppedIndexes = effectiveSelection.droppedIndexes;
  const selectedTokenEstimate = estimateSelectedMessageTokens(messages, keepIndexes);
  const proposedCoverage = buildBasicPromptCoverage(binding, messages, keepIndexes, droppedIndexes, coverageContext);
  const proposedUnsafeDropCount = proposedCoverage.filter((item) =>
    droppedIndexes.includes(item.nativeMessageIndex) && item.canDrop === false
  ).length;
  const strategy = chooseLoadingPolicy({
    baseStrategy: initialStrategy,
    replaceBehavior,
    messages,
    messageTokenEstimate,
    selectedTokenEstimate,
    coverageGate: effectiveSelection.gate,
    coverage: proposedCoverage,
    toolResultRefs,
    activeCanvas,
  });
  const largeToolResultStats = summarizeLargeToolResultRefs(toolResultRefs);
  const earlyAdaptiveProfile = replaceBehavior === "adaptive" && ADAPTIVE_EARLY_PROFILE_SELECTOR
    ? selectAdaptiveEarlyProfile({
        replaceBehavior,
        messageTokenEstimate,
        tokenBudget: budget,
        priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
        recentReadCount: toolEvents.slice(-12).filter(isReadLikeToolEvent).length,
        recentSearchCount: toolEvents.slice(-12).filter(isSearchLikeToolEvent).length,
        recentWriteCount: toolEvents.slice(-12).filter(isWriteLikeToolEvent).length,
        recentErrorCount: toolEvents.slice(-12).filter((event) => event.isError).length,
        totalWriteLikeCount: toolEvents.filter(isWriteLikeToolEvent).length,
        plannedNativeSavings: messageTokenEstimate - selectedTokenEstimate,
        plannedNetSavings: messageTokenEstimate - selectedTokenEstimate - Math.min(strategy.contextTokenBudget, Math.max(0, strategy.totalTokenBudget - selectedTokenEstimate)),
        injectedTokenEstimate: Math.min(strategy.contextTokenBudget, Math.max(0, strategy.totalTokenBudget - selectedTokenEstimate)),
        coveredDroppedTokens: strategy.coveredDroppedTokens,
        coverageRatio: strategy.coverageRatio,
        evidenceDensity: proposedCoverage.filter((item) =>
          item.coveredBy?.some((source) => ["tool-result-ref", "evidence-ref", "canvas-node"].includes(source.kind))
        ).length + Math.min(4, toolResultRefs.length),
        unsafeDropCount: proposedUnsafeDropCount,
        restoredCount: effectiveSelection.gate?.restoredCount,
        blockedCount: effectiveSelection.gate?.blockedCount,
        largeToolResultCount: largeToolResultStats.count,
        largeToolResultTokenEstimate: largeToolResultStats.tokenEstimate,
        ...adaptiveProfileTrajectorySignals(binding.sessionId, toolEvents),
      })
    : undefined;
  if (earlyAdaptiveProfile && ["native-observe", "runtime-bypass"].includes(earlyAdaptiveProfile.profile)) {
    return preserveNativePromptForAdaptiveEarlyProfile({
      binding,
      messages,
      candidateMessages,
      promptCall,
      contextMode,
      replaceBehavior,
      messageTokenEstimate,
      earlyProfile: earlyAdaptiveProfile,
    });
  }
  const nativeTokenSavings = Math.max(0, messageTokenEstimate - selectedTokenEstimate);
  const replacementPositiveBudget = replaceBehavior === "force"
    ? Infinity
    : Math.max(0, nativeTokenSavings - 1);
  const injectedTokenBudget = Math.max(
    0,
    Math.min(
      strategy.contextTokenBudget,
      strategy.totalTokenBudget - selectedTokenEstimate,
      replacementPositiveBudget,
    ),
  );

  const loadedContext = await buildSystemContext(binding, {
    ...body,
    contextMode: "inject",
    nativeSystem: [],
    suppressSideEffects: true,
  });
  const previousInjectedRefs = injectedContextRefsBySession.get(binding.sessionId) ?? new Set();
  const injectedContext = renderOpenCodeLoadedContext({
    loadedContext,
    tokenBudget: injectedTokenBudget,
    mode: strategy.mode,
    previousSourceRefs: previousInjectedRefs,
    activeCanvas,
    evidence,
    toolResultRefs,
    selectedSourceRefs: selectedSourceRefsFromDecision(previewDecision),
  });
  const injectedMessages = injectedContext.text
    ? buildInjectedMessages(loadedContext.snapshotId, injectedContext)
    : [];

  const plannedNativeSavings = messageTokenEstimate - selectedTokenEstimate;
  const plannedNetSavings = messageTokenEstimate - (selectedTokenEstimate + injectedContext.tokenEstimate);
  const adaptiveDecision = replaceBehavior === "adaptive"
    ? chooseAdaptivePolicy({
        binding,
        messages,
        candidateMessages,
        messageTokenEstimate,
        selectedTokenEstimate,
        injectedTokenEstimate: injectedContext.tokenEstimate,
        plannedNativeSavings,
        plannedNetSavings,
        proposedUnsafeDropCount,
        coverageGate: effectiveSelection.gate,
        coverage: proposedCoverage,
        replaceStrategy: strategy,
        budget,
        priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
        toolEvents,
        toolResultRefs,
      })
    : undefined;
  const operationDecision = previewContextDecision(binding, {
    turnId: turnsBySession.get(binding.sessionId)?.turnId,
    promptCallId: promptCall?.id,
    adapter: {
      runtime: "opencode",
      canOwnAssemble: false,
      canModifyMessages: true,
      canModifySystem: true,
      hasAfterTurn: false,
      canCompact: false,
    },
    desiredMode: "replace",
    taskObjective: task?.objective,
    workingState,
    snapshot: loadedContext.internal?.snapshot,
    evidenceRefs: evidence,
    toolResultRefs,
    graphSummaries,
    activeCanvas,
    runtimeMessages: runtimeMessagesForDecision,
    strategySignals: {
      coverageGateRestoredCount: effectiveSelection.gate?.restoredCount,
      coverageGateBlockedCount: effectiveSelection.gate?.blockedCount,
      unsafeDropCount: proposedUnsafeDropCount,
      plannedNativeSavings,
      plannedNetSavings,
      replaceBehavior,
      priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
      recentWriteCount: toolEvents.slice(-12).filter(isWriteLikeToolEvent).length,
      recentErrorCount: toolEvents.slice(-12).filter((event) => event.isError).length,
      adapterHookConfidence: replaceBehavior === "force" ? 0.78 : 0.86,
    },
    tokenEstimates: {
      native: messageTokenEstimate,
      selectedNative: selectedTokenEstimate,
      injected: injectedContext.tokenEstimate,
      snapshot: estimateTokens(loadedContext.systemText ?? ""),
      budget: strategy.totalTokenBudget,
    },
  });
  const evidenceDensity = proposedCoverage.filter((item) =>
    item.coveredBy?.some((source) => ["tool-result-ref", "evidence-ref", "canvas-node"].includes(source.kind))
  ).length + Math.min(4, toolResultRefs.length);
  const contextOperationPlan = buildContextOperationPlan({
    decision: operationDecision,
    desiredMode: "replace",
    replaceBehavior,
    loadingPolicyMode: strategy.policyMode,
    messageTokenEstimate,
    selectedTokenEstimate,
    injectedTokenEstimate: injectedContext.tokenEstimate,
    plannedNativeSavings,
    plannedNetSavings,
    unsafeDropCount: proposedUnsafeDropCount,
    coverageGateRestoredCount: effectiveSelection.gate?.restoredCount,
    coverageGateBlockedCount: effectiveSelection.gate?.blockedCount,
    evidenceDensity,
    priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
    tokenBudget: budget,
    adaptiveRollbackActive: adaptiveDecision?.action === "native" && adaptiveDecision?.scores?.rollbackActive === true,
    recentWriteCount: toolEvents.slice(-12).filter(isWriteLikeToolEvent).length,
    recentErrorCount: toolEvents.slice(-12).filter((event) => event.isError).length,
    minInjectNetSavings: positiveNumber(REPLACE_INJECT_MIN_NET_SAVINGS, 128),
    selectedRuntimeMessageRefs: keepIndexes.map((index) => `runtime-message:${index}`),
    injectionBudget: injectedTokenBudget,
    sourceTokenEstimates: buildReplaceSourceTokenEstimates({
      messages,
      evidence,
      toolResultRefs,
      activeCanvas,
      graphSummaries,
    }),
  });
  const interventionDecision = selectContextIntervention({
    operationPlan: contextOperationPlan,
    desiredMode: "replace",
    replaceBehavior,
    loadingPolicyMode: strategy.policyMode,
    adaptiveDecision,
    messageTokenEstimate,
    selectedTokenEstimate,
    injectedTokenEstimate: injectedContext.tokenEstimate,
    plannedNativeSavings,
    plannedNetSavings,
  });
  const progressHintActive = interventionDecision.action === "progress-hint" && adaptiveDecision?.progressHint?.text;
  const progressHintContext = progressHintActive
    ? buildProgressHintInjectedContext(adaptiveDecision.progressHint)
    : undefined;
  const operationNativeBlocked = !progressHintActive
    && strategy.policyMode !== "emergency-compress"
    && interventionDecision.action === "native-bypass";
  const operationDropOnly = !progressHintActive
    && strategy.policyMode !== "emergency-compress"
    && ["drop-only", "compact-canvas", "minimal-anchor", "observe-only"].includes(interventionDecision.action);
  const finalKeepIndexes = operationNativeBlocked
    || progressHintActive
    ? candidateMessages.map((message) => message.index)
    : keepIndexes;
  const finalKeepSet = new Set(finalKeepIndexes);
  const finalDroppedIndexes = operationNativeBlocked
    || progressHintActive
    ? messages.map((message) => message.index).filter((index) => !finalKeepSet.has(index))
    : droppedIndexes;
  const finalSelectedTokenEstimate = operationNativeBlocked
    || progressHintActive
    ? estimateSelectedMessageTokens(messages, finalKeepIndexes)
    : selectedTokenEstimate;
  const injectionSuppressed = operationNativeBlocked || operationDropOnly;
  const finalInjectedContext = injectionSuppressed
    ? buildSuppressedInjectedContext(
        injectedContext,
        contextOperationPlan.action === "rollback-native"
          ? contextOperationPlan.reason
        : adaptiveDecision?.action === "native"
          ? adaptiveDecision.reason
          : adaptiveDecision?.action === "drop-only"
            ? adaptiveDecision.reason
          : contextOperationPlan.reason,
      )
    : progressHintContext
      ? progressHintContext
    : injectedContext;
  const finalInjectedMessages = injectionSuppressed
    ? []
    : progressHintContext
      ? buildInjectedMessages(loadedContext.snapshotId, progressHintContext)
      : injectedMessages;
  const finalStrategy = operationNativeBlocked
    ? {
        ...strategy,
        mode: "minimal",
        policyMode: contextOperationPlan.action === "rollback-native"
          ? "adaptive-native"
          : plannedNativeSavings <= 0
            ? "minimal"
            : "native",
        contextTokenBudget: 0,
        plannedNativeSavings,
        plannedNetSavings,
        proposedUnsafeDropCount,
        adaptiveDecision,
        contextOperationPlan,
        interventionDecision,
        nonPositiveSavingsBlocked: plannedNativeSavings <= 0 || plannedNetSavings <= 0,
        reason: adaptiveDecision?.action === "native"
          ? adaptiveDecision.reason
          : interventionDecision.reason,
      }
      : operationDropOnly
        ? {
          ...strategy,
          mode: "replace",
          policyMode: "drop-only",
          contextTokenBudget: 0,
          plannedNativeSavings,
          plannedNetSavings,
          proposedUnsafeDropCount,
          adaptiveDecision,
          adaptiveDropOnly: true,
          contextOperationPlan,
          interventionDecision,
          dropOnlyReplace: contextOperationPlan.action === "drop-only",
          nonPositiveSavingsBlocked: plannedNetSavings <= 0,
          marginalInjectionReplace: plannedNetSavings > 0 && plannedNetSavings < positiveNumber(REPLACE_INJECT_MIN_NET_SAVINGS, 128),
          reason: interventionDecision.reason,
        }
      : progressHintContext
        ? {
            ...strategy,
            mode: "minimal",
            policyMode: "progress-hint",
            contextTokenBudget: progressHintContext.tokenEstimate,
            plannedNativeSavings,
            plannedNetSavings: messageTokenEstimate - (finalSelectedTokenEstimate + progressHintContext.tokenEstimate),
            proposedUnsafeDropCount,
            adaptiveDecision,
            adaptiveProgressHint: true,
            contextOperationPlan,
            interventionDecision,
            reason: interventionDecision.reason,
          }
      : {
          ...strategy,
          plannedNativeSavings,
          plannedNetSavings,
          proposedUnsafeDropCount,
          adaptiveDecision,
          contextOperationPlan,
          interventionDecision,
          policyMode: strategy.policyMode,
          reason: interventionDecision.reason,
        };
  if (!injectionSuppressed) {
    injectedContextRefsBySession.set(binding.sessionId, new Set([
      ...previousInjectedRefs,
      ...finalInjectedContext.includedSourceRefs,
    ]));
  }

  const coverage = buildBasicPromptCoverage(binding, messages, finalKeepIndexes, finalDroppedIndexes, coverageContext);
  const currentTurn = turnsBySession.get(binding.sessionId);
  const contextDecision = persistContextDecision(binding, {
    turnId: currentTurn?.turnId,
    promptCallId: promptCall?.id,
    adapter: {
      runtime: "opencode",
      canOwnAssemble: false,
      canModifyMessages: true,
      canModifySystem: true,
      hasAfterTurn: false,
      canCompact: false,
    },
    desiredMode: "replace",
    taskObjective: task?.objective,
    workingState,
    snapshot: loadedContext.internal?.snapshot,
    evidenceRefs: evidence,
    toolResultRefs,
    graphSummaries,
    activeCanvas,
    runtimeMessages: runtimeMessagesForDecision,
    strategySignals: {
      coverageGateRestoredCount: effectiveSelection.gate?.restoredCount,
      coverageGateBlockedCount: effectiveSelection.gate?.blockedCount,
      unsafeDropCount: proposedUnsafeDropCount,
      plannedNativeSavings,
      plannedNetSavings,
      replaceBehavior,
      priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
      recentWriteCount: toolEvents.slice(-12).filter(isWriteLikeToolEvent).length,
      recentErrorCount: toolEvents.slice(-12).filter((event) => event.isError).length,
      adapterHookConfidence: replaceBehavior === "force" ? 0.78 : 0.86,
    },
    tokenEstimates: {
      native: messageTokenEstimate,
      selectedNative: finalSelectedTokenEstimate,
      injected: finalInjectedContext.tokenEstimate,
      snapshot: estimateTokens(loadedContext.systemText ?? ""),
      budget: finalStrategy.totalTokenBudget,
    },
  });
  const promptAssemblyPlan = persistPromptAssemblyPlan(binding, {
    promptCall,
    mode: finalStrategy.policyMode ?? (finalStrategy.mode === "replace" ? "replace-covered" : finalStrategy.mode),
    messages,
    keepIndexes: finalKeepIndexes,
    droppedIndexes: finalDroppedIndexes,
    injectedMessages: finalInjectedMessages,
    selectedTokenEstimate: finalSelectedTokenEstimate,
    injectedTokenEstimate: finalInjectedContext.tokenEstimate,
    activeCanvasId: activeCanvas?.id,
    coverageGate: effectiveSelection.gate,
    replaceStrategy: finalStrategy,
    coverage,
    contextDecision,
    contextOperationPlan,
    reason: finalStrategy.reason ?? runtimeSelection.reason,
    replaceBehavior,
  });
  const artifactSet = await persistPromptReplayArtifacts(binding, {
    promptCall,
    messages,
    keepIndexes: finalKeepIndexes,
    droppedIndexes: finalDroppedIndexes,
    injectedMessages: finalInjectedMessages,
    promptAssemblyPlan,
    loadedContext,
    injectedContext: finalInjectedContext,
    strategy: finalStrategy,
    replaceBehavior,
    coverageGate: effectiveSelection.gate,
    activeCanvas,
  });
  const actualKeepIndexes = replaceBehavior === "shadow" ? messages.map((message) => message.index) : finalKeepIndexes;
  const actualDroppedIndexes = replaceBehavior === "shadow"
    ? messages.map((message) => message.index).filter((index) => !actualKeepIndexes.includes(index))
    : finalDroppedIndexes;
  const actualInjectedMessages = replaceBehavior === "shadow" ? [] : finalInjectedMessages;
  const actualSelectedTokenEstimate = replaceBehavior === "shadow"
    ? estimateSelectedMessageTokens(messages, actualKeepIndexes)
    : finalSelectedTokenEstimate;
  const actualInjectedTokenEstimate = replaceBehavior === "shadow" ? 0 : finalInjectedContext.tokenEstimate;

  const selection = {
    id: `psel_${shortHash(`${binding.sessionId}:${Date.now()}:${finalKeepIndexes.join(",")}`)}`,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    promptCallId: promptCall?.id,
    promptAssemblyPlanId: promptAssemblyPlan.id,
    promptArtifactSetId: artifactSet.id,
    promptArtifacts: artifactSet.files,
    contextMode,
    replaceBehavior,
    plannedKeepIndexes: finalKeepIndexes,
    plannedDroppedIndexes: finalDroppedIndexes,
    keepIndexes: actualKeepIndexes,
    droppedIndexes: actualDroppedIndexes,
    messageTokenEstimate: runtimeSelection.messageTokenEstimate,
    plannedSelectedTokenEstimate: finalSelectedTokenEstimate,
    plannedInjectedTokenEstimate: finalInjectedContext.tokenEstimate,
    selectedTokenEstimate: actualSelectedTokenEstimate,
    injectedTokenEstimate: actualInjectedTokenEstimate,
    replaceStrategy: finalStrategy,
    injectedContext: finalInjectedContext.debug,
    contextDecisionId: contextDecision.id,
    contextDecision,
    contextOperationPlan,
    graphNodeCount: runtimeSelection.graph.nodeCount,
    graphEdgeCount: runtimeSelection.graph.edgeCount,
    explanation: runtimeSelection.explanation,
    coverageGate: effectiveSelection.gate,
    createdAt: new Date().toISOString(),
  };
  const selections = promptSelectionsBySession.get(binding.sessionId) ?? [];
  promptSelectionsBySession.set(binding.sessionId, [...selections, selection].slice(-100));
  if (replaceBehavior === "adaptive") {
    updateAdaptivePolicyState(binding, selection, toolEvents);
  }

  return {
    contextMode,
    replaceBehavior,
    keepIndexes: actualKeepIndexes,
    droppedIndexes: actualDroppedIndexes,
    plannedKeepIndexes: finalKeepIndexes,
    plannedDroppedIndexes: finalDroppedIndexes,
    injectedMessages: actualInjectedMessages,
    plannedInjectedMessages: finalInjectedMessages,
    promptAssemblyPlan,
    promptArtifacts: artifactSet.files,
    loadedContext: {
      turnId: loadedContext.turnId,
      workingStateId: loadedContext.workingStateId,
      snapshotId: loadedContext.snapshotId,
      tokenUsage: loadedContext.debug.tokenUsage,
      droppedBlockRefs: loadedContext.debug.droppedBlockRefs,
      includedSourceRefs: finalInjectedContext.includedSourceRefs,
      omittedSourceRefs: finalInjectedContext.omittedSourceRefs,
    },
    graph: runtimeSelection.graph,
    explanation: runtimeSelection.explanation,
    coverageGate: effectiveSelection.gate,
    messageTokenEstimate: selection.messageTokenEstimate,
    selectedTokenEstimate: selection.selectedTokenEstimate,
    injectedTokenEstimate: selection.injectedTokenEstimate,
    plannedSelectedTokenEstimate: selection.plannedSelectedTokenEstimate,
    plannedInjectedTokenEstimate: selection.plannedInjectedTokenEstimate,
    replaceStrategy: selection.replaceStrategy,
    injectedContext: selection.injectedContext,
    contextDecision: selection.contextDecision,
    budget,
    reason: replaceBehavior === "shadow"
      ? `shadow mode planned ${finalStrategy.policyMode ?? finalStrategy.mode} but preserved native prompt`
      : finalStrategy.reason ?? runtimeSelection.reason,
  };
}

function preserveNativePromptForRuntimeGuard(input) {
  const {
    binding,
    messages,
    candidateMessages,
    promptCall,
    contextMode,
    replaceBehavior,
    messageTokenEstimate,
    guard,
  } = input;
  const keepIndexes = candidateMessages.map((message) => message.index);
  const keepSet = new Set(keepIndexes);
  const droppedIndexes = messages.map((message) => message.index).filter((index) => !keepSet.has(index));
  const selectedTokenEstimate = estimateSelectedMessageTokens(messages, keepIndexes);
  const currentTurn = turnsBySession.get(binding.sessionId);
  const workingState = currentTurn ? workingStatesByTurn.get(currentTurn.turnId) : undefined;
  const task = tasks.get(binding.taskId);
  const evidence = evidenceRefsBySession.get(binding.sessionId) ?? [];
  const toolResultRefs = toolResultRefsBySession.get(binding.sessionId) ?? [];
  const graphSummaries = readPlatformGraphSummaries(binding);
  const runtimeMessages = messages.map((message) => ({
    id: message.id,
    sourceRef: runtimeMessageSourceRef(message),
    index: message.index,
    role: message.role,
    content: message.content,
    tokenEstimate: message.rawTokenEstimate ?? message.tokenEstimate,
  }));
  const contextDecision = persistContextDecision(binding, {
    turnId: currentTurn?.turnId,
    promptCallId: promptCall?.id,
    adapter: {
      runtime: "opencode",
      canOwnAssemble: false,
      canModifyMessages: true,
      canModifySystem: true,
      hasAfterTurn: false,
      canCompact: false,
    },
    desiredMode: "replace",
    taskObjective: task?.objective,
    workingState,
    snapshot: undefined,
    evidenceRefs: evidence,
    toolResultRefs,
    graphSummaries,
    activeCanvas: taskCanvasesBySession.get(binding.sessionId),
    runtimeMessages,
    strategySignals: {
      replaceBehavior,
      runtimeProfileGuard: true,
      runtimeProfileGuardReason: guard.reason,
      priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
      recentWriteCount: (toolEventsBySession.get(binding.sessionId) ?? []).slice(-12).filter(isWriteLikeToolEvent).length,
      adapterHookConfidence: 0.9,
    },
    tokenEstimates: {
      native: messageTokenEstimate,
      selectedNative: selectedTokenEstimate,
      injected: 0,
    },
  });
  const replaceStrategy = {
    mode: "native",
    policyMode: "runtime-bypass",
    totalTokenBudget: positiveNumber(REPLACE_TOTAL_TOKEN_BUDGET, 16000),
    runtimeTokenBudget: positiveNumber(REPLACE_MESSAGE_TOKEN_BUDGET, 12000),
    contextTokenBudget: 0,
    messageTokenEstimate,
    plannedNativeSavings: 0,
    plannedNetSavings: 0,
    runtimeProfileGuard: true,
    runtimeProfileGuardState: guard.state,
    reason: guard.reason,
  };
  const promptAssemblyPlan = persistPromptAssemblyPlan(binding, {
    promptCall,
    mode: "runtime-bypass",
    messages,
    keepIndexes,
    droppedIndexes,
    injectedMessages: [],
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    replaceStrategy,
    coverage: buildBasicPromptCoverage(binding, messages, keepIndexes, droppedIndexes),
    contextDecision,
    reason: guard.reason,
    replaceBehavior,
  });
  const selection = {
    id: `psel_${shortHash(`${binding.sessionId}:${Date.now()}:runtime-bypass`)}`,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    promptCallId: promptCall?.id,
    promptAssemblyPlanId: promptAssemblyPlan.id,
    promptArtifacts: {},
    contextMode,
    replaceBehavior,
    plannedKeepIndexes: keepIndexes,
    plannedDroppedIndexes: droppedIndexes,
    keepIndexes,
    droppedIndexes,
    messageTokenEstimate,
    plannedSelectedTokenEstimate: selectedTokenEstimate,
    plannedInjectedTokenEstimate: 0,
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    replaceStrategy,
    injectedContext: {
      mode: "runtime-bypass",
      usedTokens: 0,
      tokenBudget: 0,
      reason: guard.reason,
    },
    contextDecisionId: contextDecision.id,
    contextDecision,
    contextOperationPlan: undefined,
    graphNodeCount: 0,
    graphEdgeCount: 0,
    explanation: guard.reason,
    coverageGate: undefined,
    createdAt: new Date().toISOString(),
  };
  const selections = promptSelectionsBySession.get(binding.sessionId) ?? [];
  promptSelectionsBySession.set(binding.sessionId, [...selections, selection].slice(-100));
  return {
    contextMode,
    replaceBehavior,
    keepIndexes,
    droppedIndexes,
    plannedKeepIndexes: keepIndexes,
    plannedDroppedIndexes: droppedIndexes,
    injectedMessages: [],
    plannedInjectedMessages: [],
    promptAssemblyPlan,
    promptArtifacts: {},
    messageTokenEstimate,
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    plannedSelectedTokenEstimate: selectedTokenEstimate,
    plannedInjectedTokenEstimate: 0,
    replaceStrategy,
    injectedContext: selection.injectedContext,
    contextDecision,
    budget: replaceStrategy.runtimeTokenBudget,
    reason: guard.reason,
  };
}

function preserveNativePromptWithToolOffloadOnly(input) {
  const {
    binding,
    messages,
    candidateMessages,
    promptCall,
    contextMode,
    replaceBehavior,
    messageTokenEstimate,
    guard,
  } = input;
  const candidateIndexes = candidateMessages.map((message) => message.index);
  const coveredToolIndexes = candidateMessages
    .filter((message) => message.role === "tool" && (message.content || message.rawContent))
    .map((message) => message.index)
    .filter((index) => {
      const keepIndexes = candidateIndexes.filter((candidateIndex) => candidateIndex !== index);
      const coverage = buildBasicPromptCoverage(binding, messages, keepIndexes, [index]);
      return coverage.some((item) =>
        item.nativeMessageIndex === index
        && item.canDrop === true
        && item.coveredBy?.some((source) => source.kind === "tool-result-ref")
      );
    });
  if (coveredToolIndexes.length === 0) {
    return undefined;
  }
  const coveredToolSet = new Set(coveredToolIndexes);
  const keepIndexes = candidateIndexes.filter((index) => !coveredToolSet.has(index));
  const keepSet = new Set(keepIndexes);
  const droppedIndexes = messages.map((message) => message.index).filter((index) => !keepSet.has(index));
  const selectedTokenEstimate = estimateSelectedMessageTokens(messages, keepIndexes);
  const currentTurn = turnsBySession.get(binding.sessionId);
  const workingState = currentTurn ? workingStatesByTurn.get(currentTurn.turnId) : undefined;
  const task = tasks.get(binding.taskId);
  const evidence = evidenceRefsBySession.get(binding.sessionId) ?? [];
  const toolResultRefs = toolResultRefsBySession.get(binding.sessionId) ?? [];
  const graphSummaries = readPlatformGraphSummaries(binding);
  const runtimeMessages = messages.map((message) => ({
    id: message.id,
    sourceRef: runtimeMessageSourceRef(message),
    index: message.index,
    role: message.role,
    content: message.content,
    tokenEstimate: message.rawTokenEstimate ?? message.tokenEstimate,
  }));
  const coverage = buildBasicPromptCoverage(binding, messages, keepIndexes, droppedIndexes);
  const contextDecision = persistContextDecision(binding, {
    turnId: currentTurn?.turnId,
    promptCallId: promptCall?.id,
    adapter: {
      runtime: "opencode",
      canOwnAssemble: false,
      canModifyMessages: true,
      canModifySystem: true,
      hasAfterTurn: false,
      canCompact: false,
    },
    desiredMode: "replace",
    taskObjective: task?.objective,
    workingState,
    snapshot: undefined,
    evidenceRefs: evidence,
    toolResultRefs,
    graphSummaries,
    activeCanvas: taskCanvasesBySession.get(binding.sessionId),
    runtimeMessages,
    strategySignals: {
      replaceBehavior,
      runtimeProfileGuard: true,
      runtimeProfileGuardReason: guard.reason,
      runtimeBypassMode: "offload-only",
      offloadOnlyDroppedCount: coveredToolIndexes.length,
      priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
      recentWriteCount: (toolEventsBySession.get(binding.sessionId) ?? []).slice(-12).filter(isWriteLikeToolEvent).length,
      adapterHookConfidence: 0.9,
    },
    tokenEstimates: {
      native: messageTokenEstimate,
      selectedNative: selectedTokenEstimate,
      injected: 0,
    },
  });
  const plannedNativeSavings = messageTokenEstimate - selectedTokenEstimate;
  const replaceStrategy = {
    mode: "replace",
    policyMode: "tool-output-offload-only",
    totalTokenBudget: positiveNumber(REPLACE_TOTAL_TOKEN_BUDGET, 16000),
    runtimeTokenBudget: positiveNumber(REPLACE_MESSAGE_TOKEN_BUDGET, 12000),
    contextTokenBudget: 0,
    messageTokenEstimate,
    plannedNativeSavings,
    plannedNetSavings: plannedNativeSavings,
    runtimeProfileGuard: true,
    runtimeProfileGuardState: guard.state,
    runtimeBypassMode: "offload-only",
    offloadOnlyDroppedCount: coveredToolIndexes.length,
    reason: `${guard.reason}; offload-only dropped ${coveredToolIndexes.length} covered tool output message(s)`,
  };
  const promptAssemblyPlan = persistPromptAssemblyPlan(binding, {
    promptCall,
    mode: "tool-output-offload-only",
    messages,
    keepIndexes,
    droppedIndexes,
    injectedMessages: [],
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    replaceStrategy,
    coverage,
    contextDecision,
    reason: replaceStrategy.reason,
    replaceBehavior,
  });
  const selection = {
    id: `psel_${shortHash(`${binding.sessionId}:${Date.now()}:offload-only`)}`,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    promptCallId: promptCall?.id,
    promptAssemblyPlanId: promptAssemblyPlan.id,
    promptArtifacts: {},
    contextMode,
    replaceBehavior,
    plannedKeepIndexes: keepIndexes,
    plannedDroppedIndexes: droppedIndexes,
    keepIndexes,
    droppedIndexes,
    messageTokenEstimate,
    plannedSelectedTokenEstimate: selectedTokenEstimate,
    plannedInjectedTokenEstimate: 0,
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    replaceStrategy,
    injectedContext: {
      mode: "tool-output-offload-only",
      usedTokens: 0,
      tokenBudget: 0,
      reason: replaceStrategy.reason,
    },
    contextDecisionId: contextDecision.id,
    contextDecision,
    contextOperationPlan: undefined,
    graphNodeCount: 0,
    graphEdgeCount: 0,
    explanation: replaceStrategy.reason,
    coverageGate: undefined,
    createdAt: new Date().toISOString(),
  };
  const selections = promptSelectionsBySession.get(binding.sessionId) ?? [];
  promptSelectionsBySession.set(binding.sessionId, [...selections, selection].slice(-100));
  return {
    contextMode,
    replaceBehavior,
    keepIndexes,
    droppedIndexes,
    plannedKeepIndexes: keepIndexes,
    plannedDroppedIndexes: droppedIndexes,
    injectedMessages: [],
    plannedInjectedMessages: [],
    promptAssemblyPlan,
    promptArtifacts: {},
    messageTokenEstimate,
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    plannedSelectedTokenEstimate: selectedTokenEstimate,
    plannedInjectedTokenEstimate: 0,
    replaceStrategy,
    injectedContext: selection.injectedContext,
    contextDecision,
    budget: replaceStrategy.runtimeTokenBudget,
    reason: replaceStrategy.reason,
  };
}

function buildSuppressedInjectedContext(injectedContext, reason) {
  return {
    text: "",
    tokenEstimate: 0,
    includedSourceRefs: [],
    omittedSourceRefs: [
      ...(Array.isArray(injectedContext.includedSourceRefs) ? injectedContext.includedSourceRefs : []),
      ...(Array.isArray(injectedContext.omittedSourceRefs) ? injectedContext.omittedSourceRefs : []),
    ],
    debug: {
      ...(injectedContext.debug ?? {}),
      usedTokens: 0,
      tokenBudget: 0,
      selectedBlockCount: 0,
      suppressed: true,
      suppressionReason: reason,
    },
  };
}

function preserveNativePromptForAdaptiveEarlyProfile(input) {
  const {
    binding,
    messages,
    candidateMessages,
    promptCall,
    contextMode,
    replaceBehavior,
    messageTokenEstimate,
    earlyProfile,
  } = input;
  const keepIndexes = candidateMessages.map((message) => message.index);
  const keepSet = new Set(keepIndexes);
  const droppedIndexes = messages.map((message) => message.index).filter((index) => !keepSet.has(index));
  const selectedTokenEstimate = estimateSelectedMessageTokens(messages, keepIndexes);
  const currentTurn = turnsBySession.get(binding.sessionId);
  const workingState = currentTurn ? workingStatesByTurn.get(currentTurn.turnId) : undefined;
  const task = tasks.get(binding.taskId);
  const evidence = evidenceRefsBySession.get(binding.sessionId) ?? [];
  const toolResultRefs = toolResultRefsBySession.get(binding.sessionId) ?? [];
  const graphSummaries = readPlatformGraphSummaries(binding);
  const runtimeMessages = messages.map((message) => ({
    id: message.id,
    sourceRef: runtimeMessageSourceRef(message),
    index: message.index,
    role: message.role,
    content: message.content,
    tokenEstimate: message.rawTokenEstimate ?? message.tokenEstimate,
  }));
  const contextDecision = persistContextDecision(binding, {
    turnId: currentTurn?.turnId,
    promptCallId: promptCall?.id,
    adapter: {
      runtime: "opencode",
      canOwnAssemble: false,
      canModifyMessages: true,
      canModifySystem: true,
      hasAfterTurn: false,
      canCompact: false,
    },
    desiredMode: "replace",
    taskObjective: task?.objective,
    workingState,
    snapshot: undefined,
    evidenceRefs: evidence,
    toolResultRefs,
    graphSummaries,
    activeCanvas: taskCanvasesBySession.get(binding.sessionId),
    runtimeMessages,
    strategySignals: {
      replaceBehavior,
      adaptiveEarlyProfile: earlyProfile.profile,
      adaptiveEarlyProfileReason: earlyProfile.reason,
      priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
      recentWriteCount: (toolEventsBySession.get(binding.sessionId) ?? []).slice(-12).filter(isWriteLikeToolEvent).length,
      adapterHookConfidence: 0.9,
    },
    tokenEstimates: {
      native: messageTokenEstimate,
      selectedNative: selectedTokenEstimate,
      injected: 0,
    },
  });
  const replaceStrategy = {
    mode: "native",
    policyMode: earlyProfile.profile === "runtime-bypass" ? "runtime-bypass" : "adaptive-native",
    totalTokenBudget: positiveNumber(REPLACE_TOTAL_TOKEN_BUDGET, 16000),
    runtimeTokenBudget: positiveNumber(REPLACE_MESSAGE_TOKEN_BUDGET, 12000),
    contextTokenBudget: 0,
    messageTokenEstimate,
    plannedNativeSavings: 0,
    plannedNetSavings: 0,
    adaptiveEarlyProfile: earlyProfile,
    reason: earlyProfile.reason,
  };
  const promptAssemblyPlan = persistPromptAssemblyPlan(binding, {
    promptCall,
    mode: replaceStrategy.policyMode,
    messages,
    keepIndexes,
    droppedIndexes,
    injectedMessages: [],
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    replaceStrategy,
    coverage: buildBasicPromptCoverage(binding, messages, keepIndexes, droppedIndexes),
    contextDecision,
    reason: earlyProfile.reason,
    replaceBehavior,
  });
  const selection = {
    id: `psel_${shortHash(`${binding.sessionId}:${Date.now()}:${earlyProfile.profile}`)}`,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    promptCallId: promptCall?.id,
    promptAssemblyPlanId: promptAssemblyPlan.id,
    promptArtifacts: {},
    contextMode,
    replaceBehavior,
    plannedKeepIndexes: keepIndexes,
    plannedDroppedIndexes: droppedIndexes,
    keepIndexes,
    droppedIndexes,
    messageTokenEstimate,
    plannedSelectedTokenEstimate: selectedTokenEstimate,
    plannedInjectedTokenEstimate: 0,
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    replaceStrategy,
    injectedContext: {
      mode: earlyProfile.profile,
      usedTokens: 0,
      tokenBudget: 0,
      reason: earlyProfile.reason,
    },
    contextDecisionId: contextDecision.id,
    contextDecision,
    contextOperationPlan: undefined,
    graphNodeCount: 0,
    graphEdgeCount: 0,
    explanation: earlyProfile.reason,
    coverageGate: undefined,
    createdAt: new Date().toISOString(),
  };
  const selections = promptSelectionsBySession.get(binding.sessionId) ?? [];
  promptSelectionsBySession.set(binding.sessionId, [...selections, selection].slice(-100));
  if (replaceBehavior === "adaptive") {
    updateAdaptivePolicyState(binding, selection, toolEventsBySession.get(binding.sessionId) ?? []);
  }
  return {
    contextMode,
    replaceBehavior,
    keepIndexes,
    droppedIndexes,
    plannedKeepIndexes: keepIndexes,
    plannedDroppedIndexes: droppedIndexes,
    injectedMessages: [],
    plannedInjectedMessages: [],
    promptAssemblyPlan,
    promptArtifacts: {},
    messageTokenEstimate,
    selectedTokenEstimate,
    injectedTokenEstimate: 0,
    plannedSelectedTokenEstimate: selectedTokenEstimate,
    plannedInjectedTokenEstimate: 0,
    replaceStrategy,
    injectedContext: selection.injectedContext,
    contextDecision,
    budget: replaceStrategy.runtimeTokenBudget,
    reason: earlyProfile.reason,
  };
}

function buildProgressHintInjectedContext(progressHint) {
  return {
    text: progressHint.text,
    tokenEstimate: progressHint.tokenEstimate,
    includedSourceRefs: ["adaptive:progress-hint"],
    omittedSourceRefs: [],
    debug: {
      mode: "progress-hint",
      tokenBudget: progressHint.maxTokens,
      usedTokens: progressHint.tokenEstimate,
      includedSourceRefs: ["adaptive:progress-hint"],
      omittedSourceRefs: [],
      inspectedToolCount: progressHint.inspectedToolCount,
      reason: progressHint.reason,
    },
  };
}

function buildInjectedMessages(snapshotId, injectedContext) {
  return [
    {
      id: `ctx_loaded_${snapshotId}`,
      role: "user",
      text: [
        "[CTX_PLATFORM_LOADED_CONTEXT]",
        injectedContext.text,
        "[/CTX_PLATFORM_LOADED_CONTEXT]",
      ].join("\n"),
    },
  ];
}

function getAdaptivePolicyState(sessionId) {
  return adaptivePolicyStateBySession.get(sessionId) ?? {
    sessionId,
    lockedNative: false,
    rollbackReason: undefined,
    rollbackCount: 0,
    progressHintCountAtLastWrite: 0,
    updatedAt: undefined,
    trajectory: undefined,
  };
}

function activateAdaptiveRollback(binding, reason, trajectory) {
  const previous = getAdaptivePolicyState(binding.sessionId);
  const state = {
    ...previous,
    sessionId: binding.sessionId,
    lockedNative: true,
    rollbackReason: reason,
    rollbackCount: (previous.rollbackCount ?? 0) + 1,
    updatedAt: new Date().toISOString(),
    trajectory,
  };
  adaptivePolicyStateBySession.set(binding.sessionId, state);
  return state;
}

function getRuntimeProfileGuardState(sessionId) {
  return runtimeProfileGuardStateBySession.get(sessionId) ?? {
    sessionId,
    bypassActive: false,
    reason: undefined,
    activatedAt: undefined,
    trigger: undefined,
    bypassCount: 0,
  };
}

function activateRuntimeProfileGuard(binding, reason, trigger) {
  const previous = getRuntimeProfileGuardState(binding.sessionId);
  const state = {
    ...previous,
    sessionId: binding.sessionId,
    bypassActive: true,
    reason,
    activatedAt: previous.activatedAt ?? new Date().toISOString(),
    trigger,
    bypassCount: previous.bypassCount ?? 0,
  };
  runtimeProfileGuardStateBySession.set(binding.sessionId, state);
  return state;
}

function markRuntimeProfileGuardBypass(binding) {
  const previous = getRuntimeProfileGuardState(binding.sessionId);
  const state = {
    ...previous,
    bypassCount: (previous.bypassCount ?? 0) + 1,
    lastBypassAt: new Date().toISOString(),
  };
  runtimeProfileGuardStateBySession.set(binding.sessionId, state);
  return state;
}

function evaluateRuntimeProfileGuard(input) {
  const state = getRuntimeProfileGuardState(input.binding.sessionId);
  if (state.bypassActive) {
    const nextState = markRuntimeProfileGuardBypass(input.binding);
    return {
      bypass: true,
      reason: state.reason ?? "runtime profile guard is active; preserving native OpenCode prompt",
      state: nextState,
    };
  }
  if (!RUNTIME_PROFILE_GUARD_ENABLED || input.contextMode !== "replace" || input.replaceBehavior !== "adaptive") {
    return { bypass: false, state };
  }
  const minSelections = positiveNumber(RUNTIME_PROFILE_GUARD_MIN_SELECTIONS, 8);
  const minNoWriteEvents = positiveNumber(RUNTIME_PROFILE_GUARD_NO_WRITE_TOOL_EVENTS, 12);
  const minMessageTokens = positiveNumber(RUNTIME_PROFILE_GUARD_MIN_MESSAGE_TOKENS, 800);
  const budget = positiveNumber(REPLACE_MESSAGE_TOKEN_BUDGET, 12000);
  const tokenPressure = input.messageTokenEstimate / Math.max(1, budget);
  const selections = (promptSelectionsBySession.get(input.binding.sessionId) ?? [])
    .filter((selection) => selection.replaceBehavior === "adaptive");
  const recentSelections = selections.slice(-minSelections);
  const toolEvents = Array.isArray(input.toolEvents) ? input.toolEvents : [];
  const recentToolEvents = toolEvents.slice(-minNoWriteEvents);
  const recentWrites = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const readLike = recentToolEvents.filter(isReadLikeToolEvent).length;
  const searchLike = recentToolEvents.filter(isSearchLikeToolEvent).length;
  const positiveNetSelections = recentSelections.filter((selection) => {
    const plannedNetSavings = selection.replaceStrategy?.plannedNetSavings;
    if (Number.isFinite(plannedNetSavings)) {
      return plannedNetSavings > positiveNumber(REPLACE_INJECT_MIN_NET_SAVINGS, 128);
    }
    return (selection.messageTokenEstimate ?? 0) - ((selection.selectedTokenEstimate ?? 0) + (selection.injectedTokenEstimate ?? 0)) > 128;
  }).length;
  const mutatingSelections = recentSelections.filter((selection) =>
    (selection.injectedTokenEstimate ?? 0) > 0
    || (selection.droppedIndexes ?? []).length > 0
    || ["drop-only", "replace-covered", "guarded-replace", "adaptive-inject", "progress-hint"].includes(selection.replaceStrategy?.policyMode),
  ).length;
  const nativePreservingSelections = recentSelections.length - mutatingSelections;
  const nativeBypassSelections = recentSelections.filter((selection) =>
    selection.replaceStrategy?.interventionDecision?.action === "native-bypass"
    || ["native", "adaptive-native", "minimal"].includes(selection.replaceStrategy?.policyMode)
      && (selection.droppedIndexes ?? []).length === 0
      && (selection.injectedTokenEstimate ?? 0) === 0
  ).length;
  const enoughObservation =
    recentToolEvents.length >= Math.min(minNoWriteEvents, 8)
    && readLike + searchLike >= Math.max(4, Math.floor(recentToolEvents.length * 0.6));
  const nativeBypassMinSelections = positiveNumber(RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_SELECTIONS, 4);
  const nativeBypassMinToolEvents = positiveNumber(RUNTIME_PROFILE_GUARD_NATIVE_BYPASS_MIN_TOOL_EVENTS, 6);
  const repeatedNativeBypass =
    recentSelections.length >= nativeBypassMinSelections
    && nativeBypassSelections >= nativeBypassMinSelections
    && recentToolEvents.length >= nativeBypassMinToolEvents;
  const transparentFirstNoYield =
    ADAPTIVE_TRANSPARENT_FIRST
    && recentSelections.length >= Math.min(minSelections, 3)
    && positiveNetSelections === 0
    && recentSelections.every((selection) =>
      selection.replaceStrategy?.interventionDecision?.action === "native-bypass"
      || ["native", "adaptive-native", "minimal", "drop-only"].includes(selection.replaceStrategy?.policyMode)
    );
  if (
    input.messageTokenEstimate >= minMessageTokens
    && tokenPressure < (ADAPTIVE_TRANSPARENT_FIRST ? 1.25 : 1)
    && (recentSelections.length >= minSelections || repeatedNativeBypass || transparentFirstNoYield)
    && positiveNetSelections === 0
    && (nativePreservingSelections >= minSelections - 1 || repeatedNativeBypass || transparentFirstNoYield)
    && (recentWrites === 0 || transparentFirstNoYield)
    && (enoughObservation || repeatedNativeBypass || transparentFirstNoYield)
  ) {
    const reason = transparentFirstNoYield
      ? "runtime profile guard bypassed platform after transparent-first adaptive selections produced no token-positive savings"
      : repeatedNativeBypass
      ? "runtime profile guard bypassed platform after repeated native-bypass adaptive selections without write progress or token-positive savings"
      : "runtime profile guard bypassed platform after repeated native-preserving adaptive selections without write progress or token-positive savings";
    const nextState = activateRuntimeProfileGuard(input.binding, reason, {
      selectionCount: recentSelections.length,
      positiveNetSelections,
      nativePreservingSelections,
      nativeBypassSelections,
      repeatedNativeBypass,
      recentToolEvents: recentToolEvents.length,
      readLike,
      searchLike,
      recentWrites,
      messageTokenEstimate: input.messageTokenEstimate,
      tokenPressure,
    });
    markRuntimeProfileGuardBypass(input.binding);
    return {
      bypass: true,
      reason,
      state: getRuntimeProfileGuardState(input.binding.sessionId),
    };
  }
  return {
    bypass: false,
    state: {
      ...state,
      preview: {
        selectionCount: recentSelections.length,
        positiveNetSelections,
        nativePreservingSelections,
        nativeBypassSelections,
        repeatedNativeBypass,
        recentToolEvents: recentToolEvents.length,
        readLike,
        searchLike,
        recentWrites,
        messageTokenEstimate: input.messageTokenEstimate,
        tokenPressure,
      },
    },
  };
}

function buildAdaptiveTrajectoryStats(sessionId, toolEvents) {
  const selectionWindow = positiveNumber(ADAPTIVE_ROLLBACK_WINDOW, 6);
  const adaptiveSelections = (promptSelectionsBySession.get(sessionId) ?? [])
    .filter((selection) => selection.replaceBehavior === "adaptive");
  const recentSelections = adaptiveSelections
    .slice(-selectionWindow);
  const allToolEvents = Array.isArray(toolEvents) ? toolEvents : [];
  const latestWrite = [...allToolEvents].reverse().find(isWriteLikeToolEvent);
  const latestWriteTime = latestWrite?.createdAt ? Date.parse(latestWrite.createdAt) : undefined;
  const selectionsSinceLatestWrite = Number.isFinite(latestWriteTime)
    ? adaptiveSelections.filter((selection) => Date.parse(selection.createdAt ?? "") > latestWriteTime)
    : adaptiveSelections;
  const recentToolEvents = (Array.isArray(toolEvents) ? toolEvents : [])
    .slice(-positiveNumber(ADAPTIVE_ROLLBACK_NO_WRITE_TOOL_EVENTS, 8));
  const health = buildTrajectoryHealth(toolEvents);
  const dropOnlyCount = recentSelections.filter((selection) => selection.replaceStrategy?.policyMode === "drop-only").length;
  const nativeCount = recentSelections.filter((selection) => selection.replaceStrategy?.policyMode === "adaptive-native").length;
  const injectCount = recentSelections.filter((selection) => selection.replaceStrategy?.policyMode === "adaptive-inject").length;
  const progressHintCount = recentSelections.filter((selection) => selection.replaceStrategy?.policyMode === "progress-hint").length;
  const progressHintCountSinceWrite = selectionsSinceLatestWrite.filter((selection) =>
    selection.replaceStrategy?.policyMode === "progress-hint"
  ).length;
  const recentWrites = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const recentErrors = recentToolEvents.filter((event) => event.isError).length;
  const plannedNativeSavings = recentSelections.reduce(
    (sum, selection) => sum + Math.max(0, selection.replaceStrategy?.plannedNativeSavings ?? 0),
    0,
  );
  const plannedNetSavings = recentSelections.reduce(
    (sum, selection) => sum + Math.max(0, selection.replaceStrategy?.plannedNetSavings ?? 0),
    0,
  );
  const positiveNetSelectionCount = recentSelections.filter((selection) =>
    (selection.replaceStrategy?.plannedNetSavings ?? 0) > positiveNumber(REPLACE_INJECT_MIN_NET_SAVINGS, 128)
  ).length;
  const nonMutatingSelectionCount = recentSelections.filter((selection) =>
    ["native", "minimal", "adaptive-native"].includes(selection.replaceStrategy?.policyMode)
    || (selection.droppedIndexes ?? []).length === 0 && (selection.injectedTokenEstimate ?? 0) === 0
  ).length;
  const messageTokenEstimate = recentSelections.reduce(
    (sum, selection) => sum + Math.max(0, selection.messageTokenEstimate ?? 0),
    0,
  );
  return {
    selectionWindow,
    recentSelectionCount: recentSelections.length,
    recentToolEventCount: recentToolEvents.length,
    dropOnlyCount,
    nativeCount,
    injectCount,
    progressHintCount,
    progressHintCountSinceWrite,
    adaptiveSelectionCount: adaptiveSelections.length,
    recentWrites,
    recentErrors,
    health,
    plannedNativeSavings,
    plannedNetSavings,
    positiveNetSelectionCount,
    nonMutatingSelectionCount,
    messageTokenEstimate,
  };
}

function adaptiveProfileTrajectorySignals(sessionId, toolEvents) {
  const trajectory = buildAdaptiveTrajectoryStats(sessionId, toolEvents);
  const health = trajectory.health ?? {};
  return {
    progressHintCount: trajectory.progressHintCount,
    positiveNetSelectionCount: trajectory.positiveNetSelectionCount,
    nonMutatingSelectionCount: trajectory.nonMutatingSelectionCount,
    recentSelectionCount: trajectory.recentSelectionCount,
    totalWriteLikeCount: health.totalWriteLikeCount ?? health.writeLikeCount ?? 0,
  };
}

function summarizeLargeToolResultRefs(toolResultRefs) {
  const threshold = positiveNumber(TOOL_RESULT_LARGE_TOKEN_THRESHOLD, 8000);
  const refs = (Array.isArray(toolResultRefs) ? toolResultRefs : [])
    .filter((ref) => ref?.status !== "error" && (ref?.tokenEstimate ?? 0) >= threshold);
  return {
    count: refs.length,
    tokenEstimate: refs.reduce((sum, ref) => sum + Math.max(0, ref.tokenEstimate ?? 0), 0),
  };
}

function evaluateAdaptiveRollback(trajectory) {
  const dropOnlyThreshold = positiveNumber(ADAPTIVE_ROLLBACK_DROP_ONLY_COUNT, 3);
  const toolEventThreshold = positiveNumber(ADAPTIVE_ROLLBACK_NO_WRITE_TOOL_EVENTS, 8);
  const stallSelectionThreshold = positiveNumber(ADAPTIVE_STALL_MIN_SELECTIONS, 3);
  const health = trajectory.health ?? {};
  if (
    trajectory.recentSelectionCount >= stallSelectionThreshold
    && trajectory.recentToolEventCount >= toolEventThreshold
    && trajectory.recentWrites === 0
    && trajectory.recentErrors <= 1
    && (health.pendingTodoCount > 0 || health.inProgressTodoCount > 0)
    && health.writeLikeCount === 0
    && health.readLikeCount + health.searchLikeCount >= Math.max(4, Math.floor(toolEventThreshold / 2))
  ) {
    return {
      rollback: true,
      hard: true,
      reason: "adaptive rollback: exploration stalled with pending native tasks and no write progress",
    };
  }
  if (
    trajectory.dropOnlyCount >= dropOnlyThreshold
    && trajectory.recentToolEventCount >= toolEventThreshold
    && trajectory.recentWrites === 0
    && trajectory.recentErrors <= 1
  ) {
    return {
      rollback: true,
      hard: false,
      reason: "adaptive rollback: repeated drop-only selections without write progress",
    };
  }
  if (
    trajectory.dropOnlyCount >= dropOnlyThreshold + 1
    && trajectory.messageTokenEstimate > 0
    && trajectory.plannedNativeSavings / trajectory.messageTokenEstimate < 0.08
  ) {
    return {
      rollback: true,
      hard: false,
      reason: "adaptive rollback: repeated low-yield drop-only pruning",
    };
  }
  if (
    trajectory.adaptiveSelectionCount >= Math.max(6, stallSelectionThreshold * 2)
    && trajectory.recentSelectionCount >= stallSelectionThreshold
    && trajectory.recentToolEventCount >= toolEventThreshold
    && trajectory.recentWrites === 0
    && trajectory.recentErrors <= 1
    && trajectory.progressHintCount >= positiveNumber(ADAPTIVE_PROGRESS_HINT_MAX_RECENT, 2)
    && trajectory.nonMutatingSelectionCount >= Math.max(trajectory.recentSelectionCount - 1, stallSelectionThreshold)
    && trajectory.positiveNetSelectionCount === 0
    && health.readLikeCount + health.searchLikeCount >= Math.max(4, Math.floor(toolEventThreshold / 2))
  ) {
    return {
      rollback: true,
      hard: true,
      reason: "adaptive rollback: long non-mutating message trajectory without token-positive savings",
    };
  }
  return { rollback: false, hard: false, reason: undefined };
}

function updateAdaptivePolicyState(binding, selection, toolEvents) {
  const trajectory = buildAdaptiveTrajectoryStats(binding.sessionId, toolEvents);
  const rollback = evaluateAdaptiveRollback(trajectory);
  const previous = getAdaptivePolicyState(binding.sessionId);
  if (previous.lockedNative) {
    adaptivePolicyStateBySession.set(binding.sessionId, {
      ...previous,
      trajectory,
      updatedAt: new Date().toISOString(),
    });
    return;
  }
  if (rollback.hard && rollback.rollback) {
    activateAdaptiveRollback(binding, rollback.reason, trajectory);
    return;
  }
  adaptivePolicyStateBySession.set(binding.sessionId, {
    ...previous,
    lockedNative: false,
    rollbackReason: undefined,
    trajectory,
    updatedAt: new Date().toISOString(),
  });
}

function buildAdaptiveProgressHint(input) {
  const minCalls = positiveNumber(ADAPTIVE_PROGRESS_HINT_MIN_CALLS, 6);
  const maxTokens = positiveNumber(ADAPTIVE_PROGRESS_HINT_MAX_TOKENS, 120);
  const maxRecentHints = positiveNumber(ADAPTIVE_PROGRESS_HINT_MAX_RECENT, 2);
  const health = input.trajectory?.health ?? {};
  if (
    !health.explorationStallRisk
    || input.priorCallCount < minCalls
    || health.writeLikeCount > 0
    || health.commandLikeCount > 0
  ) {
    return undefined;
  }
  if ((input.trajectory?.progressHintCountSinceWrite ?? input.trajectory?.progressHintCount ?? 0) >= maxRecentHints) {
    return {
      text: "",
      tokenEstimate: 0,
      reason: "adaptive preserved native prompt after repeated progress hints without write progress",
      maxTokens,
      exhausted: true,
      inspectedToolCount: Math.max(0, (health.readLikeCount ?? 0) + (health.searchLikeCount ?? 0)),
    };
  }
  const inspected = Math.max(0, (health.readLikeCount ?? 0) + (health.searchLikeCount ?? 0));
  const inspectedFiles = Array.isArray(health.inspectedFiles)
    ? health.inspectedFiles.map((file) => compactPathForHint(file)).filter(Boolean).slice(-4)
    : [];
  const inspectedFilePart = inspectedFiles.length
    ? ` Recent inspected files: ${inspectedFiles.join(", ")}.`
    : "";
  const filePart = Array.isArray(health.editedFiles) && health.editedFiles.length
    ? ` Candidate files already touched: ${health.editedFiles.slice(0, 3).join(", ")}.`
    : "";
  const text = [
    "[CTX_PROGRESS_HINT]",
    `Recent trajectory is inspection-heavy: ${inspected} read/search tool results and no edit or verification command in the recent window.`,
    `${inspectedFilePart}`,
    "Choose the best candidate file now: make one focused edit or run one targeted verification before any more broad read/grep.",
    "Keep the patch minimal; do not reformat or rewrite unrelated code.",
    `${filePart}`,
    "[/CTX_PROGRESS_HINT]",
  ].filter((line) => line.trim()).join("\n");
  const tokenEstimate = estimateTokens(text);
  if (tokenEstimate > maxTokens) {
    const compact = [
      "[CTX_PROGRESS_HINT]",
      inspectedFiles.length
        ? `Inspection-heavy with no edit/test progress. Candidate files: ${inspectedFiles.slice(-3).join(", ")}. Prefer a focused edit or targeted verification.`
        : "Inspection-heavy with no edit/test progress. Make one focused edit or targeted verification before more broad read/grep. Do not reformat unrelated code.",
      "[/CTX_PROGRESS_HINT]",
    ].join("\n");
    return {
      text: compact,
      tokenEstimate: estimateTokens(compact),
      reason: "adaptive injected a tiny progress hint for stalled exploration",
      maxTokens,
      inspectedToolCount: inspected,
    };
  }
  return {
    text,
    tokenEstimate,
    reason: "adaptive injected a tiny progress hint for stalled exploration",
    maxTokens,
    inspectedToolCount: inspected,
  };
}

function chooseAdaptivePolicy(input) {
  const policyState = getAdaptivePolicyState(input.binding.sessionId);
  const trajectory = buildAdaptiveTrajectoryStats(input.binding.sessionId, input.toolEvents);
  if (policyState.lockedNative) {
    return {
      action: "native",
      reason: policyState.rollbackReason ?? "adaptive rollback active; preserving native OpenCode prompt",
      scores: {
        rollbackActive: true,
        rollbackHard: true,
        rollbackCount: policyState.rollbackCount ?? 0,
        trajectory,
      },
    };
  }
  const injectFuse = evaluateInjectFuse({
    loadingProfile: DEFAULT_CONTEXT_LOADING_PROFILE,
    sessionId: input.binding.sessionId,
    priorCallCount: input.priorCallCount,
    priorInjectTriggeredCount: 0,
    toolEvents: input.toolEvents,
  });
  if (injectFuse.fused) {
    return {
      action: "native",
      reason: `adaptive preserved native prompt because platform fuse is active: ${injectFuse.reason}`,
      scores: {
        rollbackActive: false,
        fuseActive: true,
        injectFuse,
        trajectory,
      },
    };
  }
  const rollback = evaluateAdaptiveRollback(trajectory);
  if (rollback.rollback) {
    if (rollback.hard) {
      const state = activateAdaptiveRollback(input.binding, rollback.reason, trajectory);
      return {
        action: "native",
        reason: state.rollbackReason,
        scores: {
          rollbackActive: true,
          rollbackHard: true,
          rollbackCount: state.rollbackCount,
          trajectory,
        },
      };
    }
    return {
      action: "native",
      reason: rollback.reason,
      scores: {
        rollbackActive: false,
        rollbackSoft: true,
        trajectory,
      },
    };
  }
  const coverage = Array.isArray(input.coverage) ? input.coverage : [];
  const toolCoverageCount = coverage.filter((item) =>
    item.coveredBy?.some((source) => source.kind === "tool-result-ref")
  ).length;
  const canvasCoverageCount = coverage.filter((item) =>
    item.coveredBy?.some((source) => source.kind === "canvas-node")
  ).length;
  const recentToolEvents = (Array.isArray(input.toolEvents) ? input.toolEvents : []).slice(-12);
  const recentWrites = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const recentErrors = recentToolEvents.filter((event) => event.isError).length;
  const recentSelections = promptSelectionsBySession.get(input.binding.sessionId) ?? [];
  const recentAdaptiveSelections = recentSelections
    .filter((selection) => selection.replaceBehavior === "adaptive")
    .slice(-6);
  const repeatedDropOnly = recentAdaptiveSelections.filter((selection) => selection.replaceStrategy?.policyMode === "drop-only").length;
  const repeatedInject = recentAdaptiveSelections.filter((selection) => selection.replaceStrategy?.policyMode === "adaptive-inject").length;
  const restoredCount = input.coverageGate?.restoredCount ?? 0;
  const blockedCount = input.coverageGate?.blockedCount ?? 0;
  const budget = Number.isFinite(input.budget) && input.budget > 0 ? input.budget : positiveNumber(REPLACE_MESSAGE_TOKEN_BUDGET, 12000);
  const tokenPressure = input.messageTokenEstimate / Math.max(1, budget);
  const dynamicDropSavings = Math.max(96, Math.min(768, Math.round(input.messageTokenEstimate * 0.025)));
  const dynamicInjectSavings = Math.max(
    positiveNumber(REPLACE_INJECT_MIN_NET_SAVINGS, 128),
    Math.min(1600, Math.round(input.messageTokenEstimate * 0.06)),
  );
  const evidenceDensity = toolCoverageCount + canvasCoverageCount + Math.min(4, input.toolResultRefs.length);
  const earlyLowPressure = input.priorCallCount <= 2 && input.messageTokenEstimate < Math.min(6000, budget * 0.5);
  const loopRisk = recentToolEvents.length >= 10 && recentWrites === 0 && recentErrors <= 1;
  const restorationRisk = restoredCount >= 4;
  const trajectoryRisk = earlyLowPressure || loopRisk || restorationRisk || repeatedInject >= 2;
  const trajectoryHealth = trajectory.health ?? {};
  const editChurnRisk = trajectoryHealth.editChurnRisk === true;
  const preEditExploration = (trajectoryHealth.totalWriteLikeCount ?? 0) === 0
    && (trajectoryHealth.readLikeCount ?? 0) + (trajectoryHealth.searchLikeCount ?? 0) >= 3;
  const progressHint = buildAdaptiveProgressHint({
    trajectory,
    priorCallCount: input.priorCallCount,
    messageTokenEstimate: input.messageTokenEstimate,
  });
  const postWriteConvergence =
    (trajectoryHealth.totalWriteLikeCount ?? 0) > 0
    && recentErrors === 0
    && (recentWrites > 0 || (trajectoryHealth.commandLikeCount ?? 0) > 0);
  const lowPressureLowYield =
    tokenPressure < 0.45
    && input.plannedNativeSavings < Math.max(dynamicDropSavings, 768)
    && input.plannedNetSavings < dynamicInjectSavings;
  const transparentFirstMinSavings = Math.max(
    positiveNumber(ADAPTIVE_TRANSPARENT_MIN_NET_SAVINGS, 1600),
    dynamicInjectSavings,
  );
  const transparentFirstPressure = positiveNumber(ADAPTIVE_TRANSPARENT_TOKEN_PRESSURE, 1);
  const transparentFirstShouldPreserve =
    ADAPTIVE_TRANSPARENT_FIRST
    && (
      tokenPressure < transparentFirstPressure
      || input.plannedNetSavings < transparentFirstMinSavings
      || evidenceDensity < 4
    );

  if (editChurnRisk) {
    return {
      action: "native",
      reason: (input.proposedUnsafeDropCount > 0 || blockedCount > 0)
        ? "adaptive preserved native prompt during repeated edit churn with unsafe coverage"
        : "adaptive preserved native prompt during repeated edit churn",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        restoredCount,
        blockedCount,
        proposedUnsafeDropCount: input.proposedUnsafeDropCount,
        trajectoryHealth,
      },
    };
  }
  if (transparentFirstShouldPreserve) {
    return {
      action: "native",
      reason: "adaptive transparent-first preserved native prompt because platform intervention was not high-pressure, high-evidence, and token-positive enough",
      scores: {
        tokenPressure,
        transparentFirstPressure,
        transparentFirstMinSavings,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
        trajectoryHealth,
        transparentFirst: true,
      },
    };
  }
  if (postWriteConvergence && tokenPressure < 1.2) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt after write progress without new errors",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
        recentWrites,
        recentErrors,
        trajectoryHealth,
        postWriteConvergence,
      },
    };
  }
  if (progressHint) {
    if (progressHint.exhausted) {
      return {
        action: "native",
        reason: progressHint.reason,
        scores: {
          tokenPressure,
          dynamicDropSavings,
          dynamicInjectSavings,
          evidenceDensity,
          trajectoryHealth,
          progressHintExhausted: true,
        },
      };
    }
    return {
      action: "progress-hint",
      reason: progressHint.reason,
      progressHint,
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        trajectoryHealth,
      },
    };
  }
  if (lowPressureLowYield) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt because low-pressure pruning had low expected token yield",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
        trajectoryHealth,
        lowPressureLowYield,
      },
    };
  }
  if (preEditExploration && tokenPressure < 1.15) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt before the first edit to keep exploration-to-edit continuity",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        restoredCount,
        blockedCount,
        proposedUnsafeDropCount: input.proposedUnsafeDropCount,
        trajectoryHealth,
        preEditExploration,
      },
    };
  }
  if (input.proposedUnsafeDropCount > 0 || blockedCount > 0) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt because coverage was unsafe or blocked",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        restoredCount,
        blockedCount,
      },
    };
  }
  if (earlyLowPressure) {
    return {
      action: "native",
      reason: "adaptive observed early low-pressure prompt without modifying OpenCode context",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        evidenceDensity,
        priorCallCount: input.priorCallCount,
      },
    };
  }
  if (input.plannedNativeSavings < dynamicDropSavings) {
    return {
      action: "native",
      reason: "adaptive preserved native prompt because planned native savings were too small",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        evidenceDensity,
      },
    };
  }
  if (input.plannedNetSavings <= 0) {
    if (preEditExploration && tokenPressure < 1.15) {
      return {
        action: "native",
        reason: "adaptive preserved native prompt before the first edit to keep exploration-to-edit continuity",
        scores: {
          tokenPressure,
          dynamicDropSavings,
          dynamicInjectSavings,
          plannedNativeSavings: input.plannedNativeSavings,
          plannedNetSavings: input.plannedNetSavings,
          evidenceDensity,
          trajectoryHealth,
        },
      };
    }
    return {
      action: "drop-only",
      reason: "adaptive applied drop-only because injected context was not token-positive",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
      },
    };
  }
  if (
    input.plannedNetSavings >= dynamicInjectSavings
    && tokenPressure >= 0.45
    && evidenceDensity >= 3
    && !trajectoryRisk
  ) {
    return {
      action: "inject",
      reason: "adaptive injected compact platform context under high pressure with dense evidence coverage",
      scores: {
        tokenPressure,
        dynamicDropSavings,
        dynamicInjectSavings,
        plannedNativeSavings: input.plannedNativeSavings,
        plannedNetSavings: input.plannedNetSavings,
        evidenceDensity,
        recentWrites,
        recentErrors,
      },
    };
  }
  return {
    action: preEditExploration && tokenPressure < 1.15 ? "native" : "drop-only",
    reason: preEditExploration && tokenPressure < 1.15
      ? "adaptive preserved native prompt before the first edit to keep exploration-to-edit continuity"
      : trajectoryRisk
        ? "adaptive used drop-only because trajectory risk was elevated"
        : "adaptive used drop-only because injected net savings or evidence density were insufficient",
    scores: {
      tokenPressure,
      dynamicDropSavings,
      dynamicInjectSavings,
      plannedNativeSavings: input.plannedNativeSavings,
      plannedNetSavings: input.plannedNetSavings,
      evidenceDensity,
      restoredCount,
      recentWrites,
      recentErrors,
      repeatedDropOnly,
      repeatedInject,
      trajectoryRisk,
      preEditExploration,
    },
  };
}

function chooseReplaceStrategy(input) {
  const totalTokenBudget = positiveNumber(REPLACE_TOTAL_TOKEN_BUDGET, 16000);
  const defaultContextBudget = positiveNumber(REPLACE_CONTEXT_TOKEN_BUDGET, 4000);
  const minimalContextBudget = positiveNumber(REPLACE_MINIMAL_CONTEXT_TOKEN_BUDGET, 800);
  const shrinkContextBudget = positiveNumber(REPLACE_SHRINK_CONTEXT_TOKEN_BUDGET, 2500);
  const shortHistoryThreshold = positiveNumber(REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD, 6000);
  const priorCallCount = Number.isFinite(input.priorCallCount) ? input.priorCallCount : 0;
  const toolEvents = Array.isArray(input.toolEvents) ? input.toolEvents : [];
  const toolResultRefs = Array.isArray(input.toolResultRefs) ? input.toolResultRefs : [];
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  const recentToolEvents = toolEvents.slice(-10);
  const recentWriteEvents = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const hasFailureSignal =
    evidence.some((item) => item.kind === "failure")
    || input.messages.some((message) => /\b(failed|failure|error|assertionerror|traceback|pytest|test_|exception)\b/i.test(message.content));
  const uniqueToolCalls = new Set(toolEvents.map((event) => event.callId)).size;

  let mode = "replace";
  let contextTokenBudget = defaultContextBudget;

  if (input.messageTokenEstimate <= shortHistoryThreshold && priorCallCount <= 2 && uniqueToolCalls < 4 && !hasFailureSignal) {
    mode = "minimal";
    contextTokenBudget = minimalContextBudget;
  } else if (priorCallCount >= 4 && uniqueToolCalls >= 12 && recentWriteEvents === 0) {
    mode = "shrink";
    contextTokenBudget = shrinkContextBudget;
  } else if (recentWriteEvents > 0 && hasFailureSignal) {
    mode = "finish";
    contextTokenBudget = Math.min(defaultContextBudget, 3000);
  }

  const runtimeTokenBudget = Math.max(
    1,
    Math.min(
      positiveNumber(REPLACE_MESSAGE_TOKEN_BUDGET, 12000),
      totalTokenBudget - contextTokenBudget,
    ),
  );

  return {
    mode,
    policyMode: mode === "replace" ? "replace-covered" : mode,
    totalTokenBudget,
    runtimeTokenBudget,
    contextTokenBudget,
    messageTokenEstimate: input.messageTokenEstimate,
    priorCallCount,
    uniqueToolCalls,
    toolResultRefCount: toolResultRefs.length,
    recentWriteEvents,
    hasFailureSignal,
    reason: renderReplaceStrategyReason({
      mode,
      messageTokenEstimate: input.messageTokenEstimate,
      priorCallCount,
      uniqueToolCalls,
      recentWriteEvents,
      hasFailureSignal,
    }),
  };
}

function chooseLoadingPolicy(input) {
  const base = input.baseStrategy;
  const coverage = Array.isArray(input.coverage) ? input.coverage : [];
  const droppedCoverage = coverage.filter((item) =>
    input.messages.some((message) => message.index === item.nativeMessageIndex)
    && item.coverageStatus === "covered"
    && item.coveredBy?.some((source) => ["tool-result-ref", "evidence-ref", "injection-filter"].includes(source.kind))
  );
  const droppedIndexes = new Set(
    coverage
      .filter((item) => item.coverageStatus === "covered" && item.canDrop)
      .map((item) => item.nativeMessageIndex),
  );
  const coveredDroppedTokens = input.messages.reduce((sum, message) => (
    droppedIndexes.has(message.index) ? sum + (message.rawTokenEstimate ?? message.tokenEstimate ?? 0) : sum
  ), 0);
  const expectedSavingsBeforeInjection = Math.max(0, input.messageTokenEstimate - input.selectedTokenEstimate);
  const coverageRatio = input.messageTokenEstimate > 0 ? coveredDroppedTokens / input.messageTokenEstimate : 0;
  const toolResultRefCount = Array.isArray(input.toolResultRefs) ? input.toolResultRefs.length : 0;
  const canvasFresh = Boolean(input.activeCanvas && input.activeCanvas.tokenEstimate > 0);
  const restoredCount = input.coverageGate?.restoredCount ?? 0;
  const blockedCount = input.coverageGate?.blockedCount ?? 0;

  let policyMode = base.policyMode ?? base.mode;
  let contextTokenBudget = base.contextTokenBudget;
  let reason = base.reason;

  if (blockedCount > 0 && input.messageTokenEstimate > base.totalTokenBudget) {
    policyMode = "emergency-compress";
    contextTokenBudget = Math.min(base.contextTokenBudget, positiveNumber(REPLACE_SHRINK_CONTEXT_TOKEN_BUDGET, 2500));
    reason = "coverage gate blocked unsafe restore under token pressure; use emergency compression";
  } else if (
    input.replaceBehavior === "adaptive"
    && base.mode !== "minimal"
    && blockedCount === 0
    && restoredCount === 0
    && expectedSavingsBeforeInjection > Math.max(contextTokenBudget, 800)
    && coverageRatio >= 0.08
    && (toolResultRefCount > 0 || canvasFresh)
  ) {
    policyMode = "replace-evidence";
    contextTokenBudget = Math.min(contextTokenBudget, 1200);
    reason = "replace-evidence uses compact task canvas and selected tool evidence under token pressure";
  } else if (toolResultRefCount > 0 && droppedCoverage.length > 0 && expectedSavingsBeforeInjection > contextTokenBudget) {
    policyMode = "replace-covered";
    reason = "covered tool-result refs provide positive expected token savings";
  } else if (base.mode === "minimal" && expectedSavingsBeforeInjection <= contextTokenBudget && !canvasFresh) {
    policyMode = "minimal";
    contextTokenBudget = Math.min(contextTokenBudget, positiveNumber(REPLACE_MINIMAL_CONTEXT_TOKEN_BUDGET, 800));
    reason = base.reason;
  } else if (restoredCount > 0) {
    policyMode = "guarded-replace";
    reason = "coverage gate restored critical native messages; use guarded replacement";
  }

  const runtimeTokenBudget = Math.max(
    1,
    Math.min(
      base.runtimeTokenBudget,
      base.totalTokenBudget - contextTokenBudget,
    ),
  );

  return {
    ...base,
    mode: policyMode === "replace-evidence"
      ? "evidence-pack"
      : policyMode === "replace-covered" || policyMode === "guarded-replace" ? "replace" : policyMode,
    policyMode,
    runtimeTokenBudget,
    contextTokenBudget,
    expectedSavingsBeforeInjection,
    coverageRatio,
    coveredDroppedTokens,
    canvasFresh,
    coverageGateRestoredCount: restoredCount,
    coverageGateBlockedCount: blockedCount,
    reason,
  };
}

function renderReplaceStrategyReason(input) {
  if (input.mode === "minimal") {
    return `short early history (${input.messageTokenEstimate} tokens, ${input.priorCallCount} prior calls) uses minimal platform injection`;
  }
  if (input.mode === "shrink") {
    return `tool-heavy exploration (${input.uniqueToolCalls} tool calls) without recent writes uses compact platform context`;
  }
  if (input.mode === "finish") {
    return "recent writes plus failure signals use focused finishing context";
  }
  return "replace mode uses balanced runtime history and platform-loaded context";
}

function renderOpenCodeLoadedContext(input) {
  const tokenBudget = Math.floor(input.tokenBudget);
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    return emptyInjectedContext("no injected budget remains after selected runtime messages");
  }
  const snapshot = input.loadedContext.internal?.snapshot;
  if (!snapshot) {
    return renderBudgetedTextFallback(input.loadedContext.systemText, tokenBudget);
  }

  const previousSourceRefs = input.previousSourceRefs instanceof Set ? input.previousSourceRefs : new Set();
  if (input.mode === "evidence-pack") {
    return renderReplaceEvidencePackContext({
      ...input,
      previousSourceRefs,
      tokenBudget,
      snapshot,
    });
  }
  const sections = [];
  const includedSourceRefs = [];
  const omittedSourceRefs = [];
  let usedTokens = 0;

  const hard = selectBlocksForInjection({
    blocks: snapshot.hardSections,
    budget: tokenBudget - usedTokens,
    previousSourceRefs,
    includePreviouslySeen: true,
  });
  if (hard.text) {
    sections.push(renderInjectedSection("CURRENT INTENT", hard.text));
    usedTokens += hard.tokenEstimate;
    includedSourceRefs.push(...hard.includedSourceRefs);
  }
  omittedSourceRefs.push(...hard.omittedSourceRefs);

  const canvas = renderActiveTaskCanvasBlock(input.activeCanvas, tokenBudget - usedTokens);
  if (canvas.text) {
    sections.push(renderInjectedSection("ACTIVE TASK CANVAS", canvas.text));
    usedTokens += canvas.tokenEstimate;
    includedSourceRefs.push(...canvas.includedSourceRefs);
  }
  omittedSourceRefs.push(...canvas.omittedSourceRefs);

  const lanePlan = buildInjectedLanePlan(snapshot, input.mode);
  for (const lane of lanePlan) {
    const remaining = tokenBudget - usedTokens;
    if (remaining <= 0) {
      omittedSourceRefs.push(...lane.blocks.map((block) => block.sourceRef).filter(Boolean));
      continue;
    }
    const selected = selectBlocksForInjection({
      blocks: lane.blocks,
      budget: remaining,
      previousSourceRefs,
      includePreviouslySeen: lane.includePreviouslySeen,
    });
    if (selected.text) {
      sections.push(renderInjectedSection(lane.title, selected.text));
      usedTokens += selected.tokenEstimate;
      includedSourceRefs.push(...selected.includedSourceRefs);
    }
    omittedSourceRefs.push(...selected.omittedSourceRefs);
  }

  if (sections.length === 0) {
    return emptyInjectedContext("all platform context blocks were omitted by token budget");
  }

  return {
    text: sections.join("\n\n"),
    tokenEstimate: usedTokens,
    includedSourceRefs,
    omittedSourceRefs,
    debug: {
      mode: input.mode,
      tokenBudget,
      usedTokens,
      includedSourceRefs,
      omittedSourceRefs,
      previousSourceRefCount: previousSourceRefs.size,
      activeCanvasId: input.activeCanvas?.id,
    },
  };
}

function renderReplaceEvidencePackContext(input) {
  const tokenBudget = Math.floor(input.tokenBudget);
  const sections = [];
  const includedSourceRefs = [];
  const omittedSourceRefs = [];
  let usedTokens = 0;

  const hard = selectBlocksForInjection({
    blocks: (input.snapshot?.hardSections ?? []).slice(0, 1),
    budget: Math.min(180, tokenBudget - usedTokens),
    previousSourceRefs: new Set(),
    includePreviouslySeen: true,
  });
  if (hard.text) {
    sections.push(renderInjectedSection("CURRENT INTENT", hard.text));
    usedTokens += hard.tokenEstimate;
    includedSourceRefs.push(...hard.includedSourceRefs);
  }
  omittedSourceRefs.push(...hard.omittedSourceRefs);

  const canvas = renderCompactTaskCanvasBlock(input.activeCanvas, Math.min(320, tokenBudget - usedTokens));
  if (canvas.text) {
    sections.push(renderInjectedSection("TASK CANVAS", canvas.text));
    usedTokens += canvas.tokenEstimate;
    includedSourceRefs.push(...canvas.includedSourceRefs);
  }
  omittedSourceRefs.push(...canvas.omittedSourceRefs);

  const selectedSourceRefs = input.selectedSourceRefs instanceof Set
    ? input.selectedSourceRefs
    : Array.isArray(input.selectedSourceRefs)
      ? new Set(input.selectedSourceRefs)
      : undefined;
  const guardrail = [
    "[PATCH DISCIPLINE]",
    "Use this context only to avoid repeated exploration. Keep the native OpenCode task and tool rules authoritative.",
    "Make the smallest focused patch; do not reformat, rewrite whole files, or touch unrelated docs/tests unless required.",
  ].join("\n");
  const guardrailTokens = estimateTokens(guardrail);
  const evidenceBudget = Math.max(0, tokenBudget - usedTokens - guardrailTokens);
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  const toolResultRefs = Array.isArray(input.toolResultRefs) ? input.toolResultRefs : [];
  const evidenceBlock = renderInjectEvidenceBlock({
    evidence,
    toolResultRefs,
    budget: Math.min(520, evidenceBudget),
    previousSourceRefs: input.previousSourceRefs,
    triggerSourceRefs: [
      ...toolResultRefs.slice(-4).map((ref) => ref.id),
      ...evidence.filter((item) => item.kind === "failure" || item.kind === "decision").slice(0, 4).map((item) => item.id),
    ],
    selectedSourceRefs,
  });
  if (evidenceBlock.text) {
    sections.push(renderInjectedSection("RECENT EVIDENCE", evidenceBlock.text));
    usedTokens += evidenceBlock.tokenEstimate;
    includedSourceRefs.push(...evidenceBlock.includedSourceRefs);
  }
  omittedSourceRefs.push(...evidenceBlock.omittedSourceRefs);

  if (usedTokens + guardrailTokens <= tokenBudget) {
    sections.push(guardrail);
    usedTokens += guardrailTokens;
    includedSourceRefs.push("replace-evidence:patch-discipline");
  }

  if (sections.length === 0) {
    return emptyInjectedContext("replace-evidence found no compact evidence package");
  }
  return {
    text: sections.join("\n\n"),
    tokenEstimate: usedTokens,
    includedSourceRefs,
    omittedSourceRefs,
    debug: {
      mode: "replace-evidence",
      tokenBudget,
      usedTokens,
      includedSourceRefs,
      omittedSourceRefs,
      previousSourceRefCount: input.previousSourceRefs.size,
      activeCanvasId: input.activeCanvas?.id,
      toolResultRefCount: toolResultRefs.length,
      evidenceRefCount: evidence.length,
    },
  };
}

function renderCanvasOnlyInjectContext(input) {
  const tokenBudget = Math.floor(input.tokenBudget);
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    return emptyInjectedContext("inject token budget is zero");
  }
  const snapshot = input.loadedContext.internal?.snapshot;
  if (!snapshot) {
    return emptyInjectedContext("no snapshot available for canvas-only inject");
  }
  const sections = [];
  const includedSourceRefs = [];
  const omittedSourceRefs = [];
  let usedTokens = 0;

  const hard = selectBlocksForInjection({
    blocks: snapshot.hardSections.slice(0, 1),
    budget: Math.min(180, tokenBudget - usedTokens),
    previousSourceRefs: new Set(),
    includePreviouslySeen: true,
  });
  if (hard.text) {
    sections.push(renderInjectedSection("CURRENT INTENT", hard.text));
    usedTokens += hard.tokenEstimate;
    includedSourceRefs.push(...hard.includedSourceRefs);
  }
  omittedSourceRefs.push(...hard.omittedSourceRefs);

  const canvas = renderCompactTaskCanvasBlock(input.activeCanvas, tokenBudget - usedTokens);
  if (canvas.text) {
    sections.push(renderInjectedSection("TASK CANVAS", canvas.text));
    usedTokens += canvas.tokenEstimate;
    includedSourceRefs.push(...canvas.includedSourceRefs);
  }
  omittedSourceRefs.push(...canvas.omittedSourceRefs);

  if (sections.length === 0) {
    return emptyInjectedContext("canvas-only inject found no useful compact sections");
  }
  return {
    text: sections.join("\n\n"),
    tokenEstimate: usedTokens,
    includedSourceRefs,
    omittedSourceRefs,
    debug: {
      mode: "canvas-only-inject",
      reason: input.reason,
      tokenBudget,
      usedTokens,
      includedSourceRefs,
      omittedSourceRefs,
      activeCanvasId: input.activeCanvas?.id,
    },
  };
}

function renderConservativeInjectContext(input) {
  const tokenBudget = Math.floor(input.tokenBudget);
  if (!Number.isFinite(tokenBudget) || tokenBudget <= 0) {
    return emptyInjectedContext("inject token budget is zero");
  }

  const snapshot = input.loadedContext.internal?.snapshot;
  if (!snapshot) {
    return emptyInjectedContext("no snapshot available for conservative inject");
  }

  const fuse = evaluateInjectFuse({
    loadingProfile: input.loadedContext.debug?.loadingProfile,
    sessionId: input.loadedContext.internal?.turn?.sessionId,
    priorCallCount: input.priorCallCount,
    priorInjectTriggeredCount: input.priorInjectTriggeredCount,
    toolEvents: input.toolEvents,
  });
  if (fuse.fused) {
    return {
      text: "",
      tokenEstimate: 0,
      includedSourceRefs: [],
      omittedSourceRefs: [],
      debug: {
        mode: "fused-native",
        reason: fuse.reason,
        tokenBudget,
        usedTokens: 0,
        includedSourceRefs: [],
        omittedSourceRefs: [],
        fuse,
      },
    };
  }

  const toolRefs = Array.isArray(input.toolResultRefs) ? input.toolResultRefs : [];
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  const previousSourceRefs = input.previousSourceRefs instanceof Set ? input.previousSourceRefs : new Set();
  const selectedSourceRefs = input.selectedSourceRefs instanceof Set
    ? input.selectedSourceRefs
    : Array.isArray(input.selectedSourceRefs)
      ? new Set(input.selectedSourceRefs)
      : undefined;
  const allowSelectedSource = (ref) => !selectedSourceRefs || !ref || selectedSourceRefs.has(ref);
  const selectedToolRefs = toolRefs.filter((ref) => allowSelectedSource(ref.id));
  const selectedEvidence = evidence.filter((item) => allowSelectedSource(item.id));
  const triggerPolicy = buildInjectTriggerPolicy({
    priorCallCount: input.priorCallCount,
    priorInjectTriggeredCount: input.priorInjectTriggeredCount,
    fullSnapshotTokenEstimate: input.fullSnapshotTokenEstimate,
    toolResultRefs: selectedToolRefs,
    toolEvents: input.toolEvents,
    evidence: selectedEvidence,
  });
  const trigger = selectInjectTrigger({
    toolResultRefs: selectedToolRefs,
    evidence: selectedEvidence,
    previousSourceRefs,
    priorInjectTriggeredCount: input.priorInjectTriggeredCount,
    triggerPolicy,
  });
  if (!trigger.shouldInject) {
    const anchorOnly = maybeRenderAnchorOnlyInjectContext({
      snapshot,
      loadingProfile: input.loadedContext.debug?.loadingProfile,
      systemText: input.loadedContext.systemText,
      tokenBudget: Math.min(tokenBudget, 180),
      priorCallCount: input.priorCallCount,
      priorInjectTriggeredCount: input.priorInjectTriggeredCount,
      trigger,
      triggerPolicy,
    });
    if (anchorOnly.text) {
      return anchorOnly;
    }
    return {
      text: "",
      tokenEstimate: 0,
      includedSourceRefs: [],
      omittedSourceRefs: trigger.omittedSourceRefs,
      debug: {
        mode: "conservative-inject",
        reason: trigger.reason,
        tokenBudget,
        usedTokens: 0,
        includedSourceRefs: [],
        omittedSourceRefs: trigger.omittedSourceRefs,
        priorCallCount: input.priorCallCount,
        priorInjectTriggeredCount: input.priorInjectTriggeredCount,
        previousSourceRefCount: previousSourceRefs.size,
        triggerPolicy,
        trigger,
      },
    };
  }

  const sections = [];
  const includedSourceRefs = [];
  const omittedSourceRefs = [];
  let usedTokens = 0;

  const hard = selectBlocksForInjection({
    blocks: snapshot.hardSections.slice(0, 1),
    budget: Math.min(180, tokenBudget - usedTokens),
    previousSourceRefs: new Set(),
    includePreviouslySeen: true,
  });
  if (hard.text) {
    sections.push(renderInjectedSection("CURRENT INTENT", hard.text));
    usedTokens += hard.tokenEstimate;
    includedSourceRefs.push(...hard.includedSourceRefs);
  }
  omittedSourceRefs.push(...hard.omittedSourceRefs);

  const canvasBudget = Math.min(260, tokenBudget - usedTokens);
  const canvas = renderCompactTaskCanvasBlock(input.activeCanvas, canvasBudget);
  if (canvas.text) {
    sections.push(renderInjectedSection("TASK CANVAS", canvas.text));
    usedTokens += canvas.tokenEstimate;
    includedSourceRefs.push(...canvas.includedSourceRefs);
  }
  omittedSourceRefs.push(...canvas.omittedSourceRefs);

  const evidenceBudget = Math.min(positiveNumber(INJECT_EVIDENCE_TOKEN_BUDGET, 320), tokenBudget - usedTokens);
  const evidenceBlock = renderInjectEvidenceBlock({
    evidence: selectedEvidence,
    toolResultRefs: selectedToolRefs,
    budget: evidenceBudget,
    previousSourceRefs,
    triggerSourceRefs: trigger.triggerSourceRefs,
    selectedSourceRefs,
  });
  if (evidenceBlock.text) {
    sections.push(renderInjectedSection("RECENT EVIDENCE", evidenceBlock.text));
    usedTokens += evidenceBlock.tokenEstimate;
    includedSourceRefs.push(...evidenceBlock.includedSourceRefs);
  }
  omittedSourceRefs.push(...evidenceBlock.omittedSourceRefs);

  if (sections.length === 0) {
    return emptyInjectedContext("conservative inject found no useful compact sections");
  }

  return {
    text: sections.join("\n\n"),
    tokenEstimate: usedTokens,
    includedSourceRefs,
    omittedSourceRefs,
    debug: {
      mode: "conservative-inject",
      tokenBudget,
      usedTokens,
      includedSourceRefs,
      omittedSourceRefs,
      priorCallCount: input.priorCallCount,
      priorInjectTriggeredCount: input.priorInjectTriggeredCount,
      previousSourceRefCount: previousSourceRefs.size,
      activeCanvasId: input.activeCanvas?.id,
      toolResultRefCount: selectedToolRefs.length,
      evidenceRefCount: selectedEvidence.length,
      decisionFilteredToolResultRefCount: toolRefs.length - selectedToolRefs.length,
      decisionFilteredEvidenceRefCount: evidence.length - selectedEvidence.length,
      triggerPolicy,
      trigger,
    },
  };
}

function maybeRenderAnchorOnlyInjectContext(input) {
  const tokenBudget = Math.floor(input.tokenBudget);
  const priorCallCount = Number.isFinite(input.priorCallCount) ? input.priorCallCount : 0;
  const priorInjectTriggeredCount = Number.isFinite(input.priorInjectTriggeredCount) ? input.priorInjectTriggeredCount : 0;
  if (
    input.loadingProfile !== "minimal"
    || !Number.isFinite(tokenBudget)
    || tokenBudget <= 0
    || priorCallCount < Math.max(0, INJECT_EARLY_CALL_SKIP)
    || priorInjectTriggeredCount > 0
  ) {
    return emptyInjectedContext("anchor-only inject skipped by loading profile or call gate");
  }
  const hard = selectBlocksForInjection({
    blocks: (input.snapshot?.hardSections ?? []).slice(0, 1),
    budget: tokenBudget,
    previousSourceRefs: new Set(),
    includePreviouslySeen: true,
  });
  if (!hard.text) {
    const fallback = renderBudgetedTextFallback(String(input.systemText ?? ""), tokenBudget);
    if (!fallback.text) {
      return emptyInjectedContext("anchor-only inject found no hard current intent block");
    }
    return {
      ...fallback,
      text: renderInjectedSection("CURRENT INTENT", fallback.text),
      includedSourceRefs: ["anchor:current-intent"],
      debug: {
        ...(fallback.debug ?? {}),
        mode: "anchor-only",
        reason: "minimal loading injects one truncated current-intent anchor after early turns",
        includedSourceRefs: ["anchor:current-intent"],
        triggerPolicy: input.triggerPolicy,
        trigger: input.trigger,
      },
    };
  }
  const includedSourceRefs = hard.includedSourceRefs.length ? hard.includedSourceRefs : ["anchor:current-intent"];
  const omittedSourceRefs = [
    ...hard.omittedSourceRefs,
    ...(input.trigger?.omittedSourceRefs ?? []),
  ];
  return {
    text: renderInjectedSection("CURRENT INTENT", hard.text),
    tokenEstimate: hard.tokenEstimate,
    includedSourceRefs,
    omittedSourceRefs,
    debug: {
      mode: "anchor-only",
      reason: "minimal loading injects one compact current-intent anchor after early turns",
      tokenBudget,
      usedTokens: hard.tokenEstimate,
      includedSourceRefs,
      omittedSourceRefs,
      triggerPolicy: input.triggerPolicy,
      trigger: input.trigger,
    },
  };
}

function evaluateInjectFuse(input = {}) {
  const loadingProfile = input.loadingProfile;
  if (loadingProfile !== "minimal") {
    return {
      fused: false,
      reason: "inject fuse only applies to minimal loading profile",
    };
  }
  const priorCallCount = Number.isFinite(input.priorCallCount) ? Math.max(0, Math.floor(input.priorCallCount)) : 0;
  const priorInjectTriggeredCount = Number.isFinite(input.priorInjectTriggeredCount)
    ? Math.max(0, Math.floor(input.priorInjectTriggeredCount))
    : 0;
  const minCalls = positiveNumber(INJECT_FUSE_MIN_CALLS, 12);
  const noWriteWindow = positiveNumber(INJECT_FUSE_NO_WRITE_TOOL_EVENTS, 14);
  const maxEmptyCalls = positiveNumber(INJECT_FUSE_MAX_EMPTY_CALLS, 10);
  const maxTriggeredCalls = positiveNumber(INJECT_FUSE_MAX_TRIGGERED_CALLS, 1);
  const toolEvents = Array.isArray(input.toolEvents) ? input.toolEvents : [];
  const recentToolEvents = toolEvents.slice(-noWriteWindow);
  const recentWrites = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const recentReads = recentToolEvents.filter(isReadLikeToolEvent).length;
  const recentSearches = recentToolEvents.filter(isSearchLikeToolEvent).length;
  const recentCommands = recentToolEvents.filter(isCommandLikeToolEvent).length;
  const recentErrors = recentToolEvents.filter((event) => event.isError).length;
  const sessionPromptCalls = input.sessionId ? (promptCallsBySession.get(input.sessionId) ?? []) : [];
  const injectPromptCalls = sessionPromptCalls.filter((call) => call.contextMode === "inject");
  const emptyInjectCalls = injectPromptCalls.filter((call) => call.injectTriggered === false).length;
  const triggeredInjectCalls = injectPromptCalls.filter((call) => call.injectTriggered === true).length;
  const observationHeavy =
    recentToolEvents.length >= noWriteWindow
    && recentWrites === 0
    && recentReads + recentSearches >= Math.max(6, Math.floor(noWriteWindow / 2))
    && recentCommands <= 1;
  const longNoProgress =
    priorCallCount >= minCalls
    && recentWrites === 0
    && recentReads + recentSearches + recentCommands >= Math.max(6, Math.floor(noWriteWindow / 2));
  const repeatedEmpty =
    priorCallCount >= minCalls
    && emptyInjectCalls >= maxEmptyCalls
    && recentWrites === 0;
  const anchorAlreadySpent =
    triggeredInjectCalls >= maxTriggeredCalls
    && priorCallCount >= minCalls
    && recentWrites === 0;

  if (observationHeavy && (anchorAlreadySpent || repeatedEmpty || longNoProgress)) {
    return {
      fused: true,
      reason: "minimal inject fuse: long observation-heavy trajectory without write progress",
      priorCallCount,
      minCalls,
      noWriteWindow,
      recentToolEvents: recentToolEvents.length,
      recentWrites,
      recentReads,
      recentSearches,
      recentCommands,
      recentErrors,
      emptyInjectCalls,
      triggeredInjectCalls,
      maxEmptyCalls,
      maxTriggeredCalls,
      observationHeavy,
      repeatedEmpty,
      anchorAlreadySpent,
      longNoProgress,
    };
  }
  return {
    fused: false,
    reason: "minimal inject fuse not active",
    priorCallCount,
    minCalls,
    noWriteWindow,
    recentToolEvents: recentToolEvents.length,
    recentWrites,
    recentReads,
    recentSearches,
    recentCommands,
    recentErrors,
    emptyInjectCalls,
    triggeredInjectCalls,
    priorInjectTriggeredCount,
    maxEmptyCalls,
    maxTriggeredCalls,
    observationHeavy,
    repeatedEmpty,
    anchorAlreadySpent,
    longNoProgress,
  };
}

function buildInjectTriggerPolicy(input = {}) {
  const staticPolicy = {
    mode: INJECT_TRIGGER_POLICY,
    maxTriggeredCalls: positiveNumber(INJECT_MAX_TRIGGERED_CALLS, 4),
    okToolTriggerCap: positiveNumber(INJECT_MAX_OK_TOOL_TRIGGERS, 2),
    allowOffloadedToolTrigger: true,
    failureEvidenceTriggerCap: 1_000_000,
    reason: "static inject trigger policy",
  };
  if (INJECT_TRIGGER_POLICY !== "adaptive") {
    return staticPolicy;
  }

  const toolRefs = Array.isArray(input.toolResultRefs) ? input.toolResultRefs : [];
  const evidence = Array.isArray(input.evidence) ? input.evidence : [];
  const recentToolEvents = (Array.isArray(input.toolEvents) ? input.toolEvents : []).slice(-12);
  const priorCallCount = Number.isFinite(input.priorCallCount) ? Math.max(0, input.priorCallCount) : 0;
  const fullSnapshotTokenEstimate = Number.isFinite(input.fullSnapshotTokenEstimate) ? Math.max(0, input.fullSnapshotTokenEstimate) : 0;
  const recentWrites = recentToolEvents.filter(isWriteLikeToolEvent).length;
  const recentErrors = recentToolEvents.filter((event) => event.isError).length;
  const errorToolRefs = toolRefs.filter((ref) => ref.status === "error").length;
  const failureEvidence = evidence.filter((item) => item.kind === "failure").length;
  const highContextPressure = (fullSnapshotTokenEstimate >= 16000 && priorCallCount >= 8) || toolRefs.length >= 16 || priorCallCount >= 10;
  const repeatedToolErrors = recentErrors >= 2 || errorToolRefs >= 2;
  const stuckTrajectory = highContextPressure && recentToolEvents.length >= 8 && recentWrites === 0 && repeatedToolErrors;
  const activeWriteProgress = recentWrites >= 2 && recentErrors === 0;
  const shortOrMediumTrajectory = !highContextPressure && priorCallCount <= 8;
  const earlyTrajectory = priorCallCount <= 2;
  const shortTrajectory = !highContextPressure && priorCallCount <= 6 && toolRefs.length < 10;
  const mediumTrajectory = !highContextPressure && !shortTrajectory;
  const noErrorTrajectory = errorToolRefs === 0;

  let maxTriggeredCalls = 4;
  if (highContextPressure) {
    maxTriggeredCalls = 6;
  }
  if (stuckTrajectory || (highContextPressure && errorToolRefs >= 2)) {
    maxTriggeredCalls = Math.max(maxTriggeredCalls, 7);
  }
  if (activeWriteProgress) {
    maxTriggeredCalls = Math.min(maxTriggeredCalls, 4);
  }
  if (shortOrMediumTrajectory) {
    maxTriggeredCalls = Math.min(maxTriggeredCalls, 4);
  }
  if (noErrorTrajectory) {
    if (earlyTrajectory) {
      maxTriggeredCalls = Math.min(maxTriggeredCalls, 2);
    } else if (shortTrajectory) {
      maxTriggeredCalls = Math.min(maxTriggeredCalls, 3);
    } else if (mediumTrajectory) {
      maxTriggeredCalls = Math.min(maxTriggeredCalls, 4);
    } else if (highContextPressure) {
      maxTriggeredCalls = Math.min(maxTriggeredCalls, 4);
    }
  }
  if (activeWriteProgress && noErrorTrajectory) {
    maxTriggeredCalls = Math.min(maxTriggeredCalls, 2);
  }
  if (priorCallCount <= 2 && !stuckTrajectory && noErrorTrajectory) {
    maxTriggeredCalls = Math.min(maxTriggeredCalls, 2);
  }

  const failureEvidenceTriggerCap = repeatedToolErrors
    ? Math.max(3, Math.min(maxTriggeredCalls, 5))
    : highContextPressure
      ? Math.min(maxTriggeredCalls, 3)
      : Math.min(maxTriggeredCalls, 2);
  const allowFailureEvidenceTrigger = repeatedToolErrors || errorToolRefs > 0;

  let okToolTriggerCap = 0;
  if (activeWriteProgress) {
    okToolTriggerCap = 0;
  }
  if (stuckTrajectory) {
    okToolTriggerCap = 0;
  }

  return {
    mode: "adaptive",
    maxTriggeredCalls,
    okToolTriggerCap,
    allowOffloadedToolTrigger: false,
    allowFailureEvidenceTrigger,
    failureEvidenceTriggerCap,
    recentWrites,
    recentErrors,
    errorToolRefs,
    failureEvidence,
    highContextPressure,
    stuckTrajectory,
    activeWriteProgress,
    shortOrMediumTrajectory,
    earlyTrajectory,
    shortTrajectory,
    mediumTrajectory,
    noErrorTrajectory,
    fullSnapshotTokenEstimate,
    priorCallCount,
    reason: [
      highContextPressure ? "high context pressure" : undefined,
      stuckTrajectory ? "stuck trajectory" : undefined,
      activeWriteProgress ? "active write progress" : undefined,
      allowFailureEvidenceTrigger ? "failure trigger enabled" : "failure trigger gated",
      shortTrajectory ? "short trajectory" : undefined,
      mediumTrajectory ? "medium trajectory" : undefined,
      noErrorTrajectory ? "no error tool refs" : undefined,
      earlyTrajectory ? "early calls" : undefined,
    ].filter(Boolean).join("; ") || "adaptive baseline",
  };
}

function selectInjectTrigger(input) {
  const previousSourceRefs = input.previousSourceRefs instanceof Set ? input.previousSourceRefs : new Set();
  const isNew = (value) => Boolean(value) && (INJECT_REPEAT_SOURCE_REFS || !previousSourceRefs.has(value));
  const triggerPolicy = input.triggerPolicy && typeof input.triggerPolicy === "object"
    ? input.triggerPolicy
    : buildInjectTriggerPolicy();
  const maxTriggeredCalls = positiveNumber(triggerPolicy.maxTriggeredCalls, positiveNumber(INJECT_MAX_TRIGGERED_CALLS, 4));
  const priorInjectTriggeredCount = Number.isFinite(input.priorInjectTriggeredCount)
    ? Math.max(0, Math.floor(input.priorInjectTriggeredCount))
    : 0;
  const newErrorToolRefs = input.toolResultRefs
    .filter((ref) => ref.status === "error" && isNew(ref.id));
  const previousOkToolTriggers = input.toolResultRefs
    .filter((ref) => ref.status !== "error" && previousSourceRefs.has(ref.id))
    .length;
  const okToolTriggerCap = positiveNumber(triggerPolicy.okToolTriggerCap, positiveNumber(INJECT_MAX_OK_TOOL_TRIGGERS, 2));
  const remainingOkToolTriggers = Math.max(0, okToolTriggerCap - previousOkToolTriggers);
  const newOffloadedToolRefs = input.toolResultRefs
    .filter((ref) => ref.status !== "error" && isNew(ref.id));
  const selectedOffloadedToolRefs = triggerPolicy.allowOffloadedToolTrigger === false
    ? []
    : newOffloadedToolRefs.slice(0, remainingOkToolTriggers);
  const rawNewFailureEvidence = input.evidence
    .filter((item) => item.kind === "failure" && isNew(item.id));
  const uniqueNewFailureEvidence = dedupeEvidenceForTrigger(rawNewFailureEvidence);
  const failureEvidenceTriggerCap = Number.isFinite(triggerPolicy.failureEvidenceTriggerCap)
    ? Math.max(0, Math.floor(triggerPolicy.failureEvidenceTriggerCap))
    : Infinity;
  const remainingFailureTriggers = Number.isFinite(failureEvidenceTriggerCap)
    ? Math.max(0, failureEvidenceTriggerCap - priorInjectTriggeredCount)
    : Infinity;
  const newFailureEvidence = triggerPolicy.allowFailureEvidenceTrigger === false
    ? []
    : uniqueNewFailureEvidence.slice(0, remainingFailureTriggers);
  const newDecisionEvidence = input.evidence
    .filter((item) => item.kind === "decision" && isNew(item.id));
  const triggerLimitReached = priorInjectTriggeredCount >= maxTriggeredCalls;
  const triggerSourceRefs = [
    ...newErrorToolRefs.map((ref) => ref.id),
    ...(triggerLimitReached ? [] : selectedOffloadedToolRefs.map((ref) => ref.id)),
    ...(triggerLimitReached ? [] : newFailureEvidence.map((item) => item.id)),
    ...(triggerLimitReached ? [] : newDecisionEvidence.map((item) => item.id)),
  ].filter(Boolean);
  if (triggerSourceRefs.length > 0) {
    return {
      shouldInject: true,
      reason: [
        newErrorToolRefs.length ? `${newErrorToolRefs.length} new error tool result(s)` : undefined,
        selectedOffloadedToolRefs.length && !triggerLimitReached ? `${selectedOffloadedToolRefs.length} new offloaded tool result(s)` : undefined,
        newOffloadedToolRefs.length > selectedOffloadedToolRefs.length
          ? triggerPolicy.allowOffloadedToolTrigger === false
            ? `${newOffloadedToolRefs.length} ok/offloaded tool result trigger(s) disabled`
            : `${newOffloadedToolRefs.length - selectedOffloadedToolRefs.length} ok tool result trigger(s) capped`
          : undefined,
        rawNewFailureEvidence.length > uniqueNewFailureEvidence.length
          ? `${rawNewFailureEvidence.length - uniqueNewFailureEvidence.length} duplicate failure evidence trigger(s) deduped`
          : undefined,
        uniqueNewFailureEvidence.length > 0 && triggerPolicy.allowFailureEvidenceTrigger === false
          ? `${uniqueNewFailureEvidence.length} failure evidence trigger(s) gated`
          : undefined,
        uniqueNewFailureEvidence.length > newFailureEvidence.length
          && triggerPolicy.allowFailureEvidenceTrigger !== false
          ? `${uniqueNewFailureEvidence.length - newFailureEvidence.length} failure evidence trigger(s) cooled down`
          : undefined,
        newFailureEvidence.length && !triggerLimitReached ? `${newFailureEvidence.length} new failure evidence ref(s)` : undefined,
        newDecisionEvidence.length && !triggerLimitReached ? `${newDecisionEvidence.length} new decision evidence ref(s)` : undefined,
        triggerLimitReached ? `inject trigger cap reached (${priorInjectTriggeredCount}/${maxTriggeredCalls}); error tool result bypassed` : undefined,
      ].filter(Boolean).join("; "),
      triggerSourceRefs,
      omittedSourceRefs: triggerLimitReached
        ? [
            ...selectedOffloadedToolRefs.map((ref) => ref.id),
            ...newFailureEvidence.map((item) => item.id),
            ...newDecisionEvidence.map((item) => item.id),
          ].filter(Boolean)
        : [],
      okToolTriggerCap,
      maxTriggeredCalls,
      priorInjectTriggeredCount,
      previousOkToolTriggers,
      policy: triggerPolicy,
    };
  }
  return {
    shouldInject: false,
    reason: triggerLimitReached && (newOffloadedToolRefs.length || newFailureEvidence.length || newDecisionEvidence.length)
      ? `inject trigger cap reached (${priorInjectTriggeredCount}/${maxTriggeredCalls}) without new error tool result`
      : input.toolResultRefs.length || input.evidence.length
      ? "no new platform evidence since last inject"
      : "native prompt has no platform evidence trigger",
    triggerSourceRefs: [],
    omittedSourceRefs: [
      ...input.toolResultRefs.map((ref) => ref.id),
      ...input.evidence.map((item) => item.id),
    ].filter(Boolean),
    okToolTriggerCap,
    maxTriggeredCalls,
    priorInjectTriggeredCount,
    previousOkToolTriggers,
    policy: triggerPolicy,
  };
}

function dedupeEvidenceForTrigger(records) {
  const seen = new Set();
  const deduped = [];
  for (const record of records) {
    const key = evidenceTriggerSignature(record);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(record);
  }
  return deduped;
}

function evidenceTriggerSignature(record) {
  return [
    record?.kind ?? "",
    singleLine(record?.subject ?? "").toLowerCase().slice(0, 120),
    singleLine(record?.claim ?? "").toLowerCase().slice(0, 220),
  ].join(":");
}

function renderCompactTaskCanvasBlock(canvas, budget) {
  if (!canvas || !Number.isFinite(budget) || budget <= 0) {
    return {
      text: "",
      tokenEstimate: 0,
      includedSourceRefs: [],
      omittedSourceRefs: canvas?.id ? [canvas.id] : [],
    };
  }
  const compactText = String(canvas.compactSummary ?? canvas.summary ?? "").trim();
  const compressedText = compressCanvasSummaryToBudget(compactText, budget);
  if (!compressedText) {
    return {
      text: "",
      tokenEstimate: 0,
      includedSourceRefs: [],
      omittedSourceRefs: [canvas.id],
    };
  }
  return {
    text: compressedText,
    tokenEstimate: estimateTokens(compressedText),
    includedSourceRefs: canvasIncludedSourceRefs(canvas),
    omittedSourceRefs: canvas.omittedSourceRefs ?? [],
  };
}

function renderInjectEvidenceBlock(input) {
  if (!Number.isFinite(input.budget) || input.budget <= 0) {
    return {
      text: "",
      tokenEstimate: 0,
      includedSourceRefs: [],
      omittedSourceRefs: [],
    };
  }

  const lines = [];
  const includedSourceRefs = [];
  const omittedSourceRefs = [];
  let usedTokens = 0;
  const previousSourceRefs = input.previousSourceRefs instanceof Set ? input.previousSourceRefs : new Set();
  const triggerSourceRefs = new Set(Array.isArray(input.triggerSourceRefs) ? input.triggerSourceRefs : []);
  const selectedSourceRefs = input.selectedSourceRefs instanceof Set
    ? input.selectedSourceRefs
    : Array.isArray(input.selectedSourceRefs)
      ? new Set(input.selectedSourceRefs)
      : undefined;
  const allowSelectedSource = (ref) => !selectedSourceRefs || !ref || selectedSourceRefs.has(ref);
  const prioritize = (items, getRef) => [
    ...items.filter((item) => allowSelectedSource(getRef(item)) && triggerSourceRefs.has(getRef(item))),
    ...items.filter((item) => allowSelectedSource(getRef(item)) && !triggerSourceRefs.has(getRef(item)) && (INJECT_REPEAT_SOURCE_REFS || !previousSourceRefs.has(getRef(item)))),
  ];
  const blockedByDecision = [
    ...input.toolResultRefs.map((ref) => ref.id).filter((id) => !allowSelectedSource(id)),
    ...input.evidence.map((item) => item.id).filter((id) => !allowSelectedSource(id)),
  ].filter(Boolean);
  omittedSourceRefs.push(...blockedByDecision);

  for (const ref of prioritize(input.toolResultRefs.slice(-5).reverse(), (item) => item.id)) {
    const line = `- Tool ${ref.id} ${ref.status}: ${singleLine(ref.outputSummary).slice(0, 180)} (${ref.resultRef})`;
    const tokens = estimateTokens(line);
    if (usedTokens + tokens > input.budget) {
      omittedSourceRefs.push(ref.id);
      continue;
    }
    lines.push(line);
    usedTokens += tokens;
    includedSourceRefs.push(ref.id, ref.resultRef);
  }

  for (const item of prioritize(input.evidence.slice(0, 5), (entry) => entry.id)) {
    const prefix = item.kind === "failure" ? "Failure" : item.kind === "decision" ? "Decision" : "Evidence";
    const line = `- ${prefix}: ${singleLine(`${item.subject}: ${item.claim}`).slice(0, 180)}`;
    const tokens = estimateTokens(line);
    if (usedTokens + tokens > input.budget) {
      omittedSourceRefs.push(item.id);
      continue;
    }
    lines.push(line);
    usedTokens += tokens;
    includedSourceRefs.push(item.id);
  }

  return {
    text: lines.join("\n"),
    tokenEstimate: usedTokens,
    includedSourceRefs: includedSourceRefs.filter(Boolean),
    omittedSourceRefs,
  };
}

function renderActiveTaskCanvasBlock(canvas, budget) {
  if (!canvas || !Number.isFinite(budget) || budget <= 0) {
    return {
      text: "",
      tokenEstimate: 0,
      includedSourceRefs: [],
      omittedSourceRefs: canvas?.id ? [canvas.id] : [],
    };
  }
  const fullText = [
    canvas.summary,
    canvas.mermaid,
  ].filter(Boolean).join("\n\n").trim();
  const compactGraphText = [
    canvas.compactSummary ?? canvas.summary,
    canvas.compactMermaid,
  ].filter(Boolean).join("\n\n").trim();
  const compactText = String(canvas.compactSummary ?? canvas.summary ?? "").trim();
  if (!fullText && !compactGraphText && !compactText) {
    return { text: "", tokenEstimate: 0, includedSourceRefs: [], omittedSourceRefs: [canvas.id] };
  }

  const targetBudget = Math.min(budget, 700);
  const candidates = [
    { text: fullText, omitted: [], maxBudget: targetBudget },
    { text: compactGraphText, omitted: ["canvas:full-mermaid-omitted"], maxBudget: targetBudget },
    { text: compactText, omitted: ["canvas:mermaid-omitted"], maxBudget: budget },
  ].filter((candidate) => candidate.text);
  for (const candidate of candidates) {
    const tokens = estimateTokens(candidate.text);
    if (tokens <= candidate.maxBudget) {
      return {
        text: candidate.text,
        tokenEstimate: tokens,
        includedSourceRefs: canvasIncludedSourceRefs(canvas),
        omittedSourceRefs: [...candidate.omitted, ...(canvas.omittedSourceRefs ?? [])],
      };
    }
  }

  const compressedText = compressCanvasSummaryToBudget(compactText, budget);
  if (compressedText) {
    return {
      text: compressedText,
      tokenEstimate: estimateTokens(compressedText),
      includedSourceRefs: canvasIncludedSourceRefs(canvas),
      omittedSourceRefs: ["canvas:compressed", ...(canvas.omittedSourceRefs ?? [])],
    };
  }
  return {
    text: "",
    tokenEstimate: 0,
    includedSourceRefs: [],
    omittedSourceRefs: [canvas.id],
  };
}

function canvasIncludedSourceRefs(canvas) {
  return [
    canvas.id,
    ...(canvas.sourceToolResultRefs ?? []),
    ...(canvas.sourceEvidenceRefs ?? []),
    ...(canvas.sourceGraphNodeIds ?? []),
    ...(canvas.sourceEventIds ?? []),
  ].filter(Boolean);
}

function compressCanvasSummaryToBudget(summary, budget) {
  const lines = String(summary ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length || !Number.isFinite(budget) || budget <= 0) {
    return "";
  }
  const selected = [];
  for (const line of lines) {
    const candidate = [...selected, line].join("\n");
    if (estimateTokens(candidate) > budget) {
      continue;
    }
    selected.push(line);
  }
  return selected.join("\n");
}

function buildInjectedLanePlan(snapshot, mode) {
  const sessionExpanded = snapshot.sessionExpandedBlocks ?? [];
  const foldedLongRange = snapshot.foldedLongRangeBlocks ?? [];
  const recentRaw = snapshot.recentRawBlocks ?? [];
  if (mode === "minimal") {
    return [
      { title: "SESSION-EXPANDED CONTEXT", blocks: sessionExpanded.slice(0, 1), includePreviouslySeen: false },
    ];
  }
  if (mode === "shrink" || mode === "emergency-compress") {
    return [
      { title: "SESSION-EXPANDED CONTEXT", blocks: sessionExpanded, includePreviouslySeen: false },
      { title: "FOLDED LONG-RANGE CONTEXT", blocks: foldedLongRange, includePreviouslySeen: false },
    ];
  }
  if (mode === "finish") {
    return [
      { title: "SESSION-EXPANDED CONTEXT", blocks: sessionExpanded, includePreviouslySeen: true },
      { title: "RECENT RAW", blocks: recentRaw.slice(-1), includePreviouslySeen: true },
    ];
  }
  return [
    { title: "SESSION-EXPANDED CONTEXT", blocks: sessionExpanded, includePreviouslySeen: false },
    { title: "FOLDED LONG-RANGE CONTEXT", blocks: foldedLongRange, includePreviouslySeen: false },
    { title: "RECENT RAW", blocks: recentRaw.slice(-1), includePreviouslySeen: true },
  ];
}

function selectBlocksForInjection(input) {
  const candidates = input.includePreviouslySeen
    ? input.blocks
    : [
        ...input.blocks.filter((block) => !input.previousSourceRefs.has(block.sourceRef)),
        ...input.blocks.filter((block) => input.previousSourceRefs.has(block.sourceRef)),
      ];
  const lines = [];
  const includedSourceRefs = [];
  const omittedSourceRefs = [];
  let usedTokens = 0;

  for (const block of candidates) {
    const sourceRef = typeof block.sourceRef === "string" ? block.sourceRef : undefined;
    const rendered = renderInjectedBlock(block);
    const tokens = estimateTokens(rendered);
    if (!rendered || usedTokens + tokens > input.budget) {
      if (sourceRef) {
        omittedSourceRefs.push(sourceRef);
      }
      continue;
    }
    lines.push(rendered);
    usedTokens += tokens;
    if (sourceRef) {
      includedSourceRefs.push(sourceRef);
    }
  }

  return {
    text: lines.join("\n\n"),
    tokenEstimate: usedTokens,
    includedSourceRefs,
    omittedSourceRefs,
  };
}

function renderInjectedBlock(block) {
  const title = typeof block.title === "string" && block.title.trim() ? block.title.trim() : undefined;
  const content = typeof block.content === "string" ? block.content.trim() : "";
  return [title, content].filter(Boolean).join("\n");
}

function renderInjectedSection(title, body) {
  return body ? `[${title}]\n${body}` : "";
}

function renderBudgetedTextFallback(text, tokenBudget) {
  const tokenEstimate = estimateTokens(text);
  if (tokenEstimate <= tokenBudget) {
    return {
      text,
      tokenEstimate,
      includedSourceRefs: [],
      omittedSourceRefs: [],
      debug: {
        mode: "fallback",
        tokenBudget,
        usedTokens: tokenEstimate,
        includedSourceRefs: [],
        omittedSourceRefs: [],
        previousSourceRefCount: 0,
      },
    };
  }
  const maxChars = Math.max(0, tokenBudget * 4);
  const truncated = text.slice(0, maxChars).trim();
  return {
    text: truncated,
    tokenEstimate: estimateTokens(truncated),
    includedSourceRefs: [],
    omittedSourceRefs: ["fallback:truncated"],
    debug: {
      mode: "fallback-truncated",
      tokenBudget,
      usedTokens: estimateTokens(truncated),
      includedSourceRefs: [],
      omittedSourceRefs: ["fallback:truncated"],
      previousSourceRefCount: 0,
    },
  };
}

function emptyInjectedContext(reason) {
  return {
    text: "",
    tokenEstimate: 0,
    includedSourceRefs: [],
    omittedSourceRefs: [],
    debug: {
      reason,
      tokenBudget: 0,
      usedTokens: 0,
      includedSourceRefs: [],
      omittedSourceRefs: [],
      previousSourceRefCount: 0,
    },
  };
}

function buildTrajectoryHealth(toolEvents) {
  const events = Array.isArray(toolEvents) ? toolEvents : [];
  const recentEvents = events.slice(-positiveNumber(ADAPTIVE_EDIT_CHURN_WINDOW, 16));
  const recentAfterEvents = recentEvents.filter((event) => event.phase !== "before");
  const countEvents = recentAfterEvents.length ? recentAfterEvents : recentEvents;
  const writeEvents = countEvents.filter(isWriteLikeToolEvent);
  const totalWriteEvents = events.filter(isWriteLikeToolEvent);
  const editEvents = countEvents.filter(isEditLikeToolEvent);
  const readLikeCount = countEvents.filter(isReadLikeToolEvent).length;
  const searchLikeCount = countEvents.filter(isSearchLikeToolEvent).length;
  const commandLikeCount = countEvents.filter(isCommandLikeToolEvent).length;
  const recentErrors = countEvents.filter((event) => event.isError).length;
  const editedFiles = dedupeStrings(editEvents.flatMap((event) => extractEditedFilePaths(event)));
  const inspectedFiles = dedupeStrings(countEvents.flatMap((event) => extractInspectedFilePaths(event))).slice(-8);
  const repeatedEditCount = Math.max(0, editEvents.length - editedFiles.length);
  const todoSummary = extractLatestTodoSummary(events);
  const explorationStallRisk =
    countEvents.length >= 8
    && writeEvents.length === 0
    && commandLikeCount === 0
    && readLikeCount + searchLikeCount >= 6
    && recentErrors <= 1;
  const editChurnRisk =
    editEvents.length >= 8
    && repeatedEditCount >= 5
    && editedFiles.length <= 4
    && recentErrors <= 1;

  return {
    window: recentEvents.length,
    countWindow: countEvents.length,
    readLikeCount,
    searchLikeCount,
    writeLikeCount: writeEvents.length,
    totalWriteLikeCount: totalWriteEvents.length,
    editLikeCount: editEvents.length,
    commandLikeCount,
    recentErrorCount: recentErrors,
    editedFileCount: editedFiles.length,
    editedFiles: editedFiles.slice(0, 12),
    inspectedFileCount: inspectedFiles.length,
    inspectedFiles,
    repeatedEditCount,
    explorationStallRisk,
    editChurnRisk,
    todoItemCount: todoSummary.itemCount,
    pendingTodoCount: todoSummary.pendingCount,
    inProgressTodoCount: todoSummary.inProgressCount,
    completedTodoCount: todoSummary.completedCount,
    blockedTodoCount: todoSummary.blockedCount,
  };
}

function isWriteLikeToolEvent(event) {
  return isEditLikeToolEvent(event);
}

function isEditLikeToolEvent(event) {
  const toolName = String(event?.toolName ?? "").toLowerCase();
  if (/^(edit|write|write_file|apply_patch|multiedit|multi_edit)$/.test(toolName)) {
    return true;
  }
  const haystack = toolEventHaystack(event);
  return /\b(apply_patch|write_file|cat\s*>|tee\s+|touch\s+|mv\s+|cp\s+|rm\s+|del\s+|move\s+)\b/.test(haystack)
    || /\bpython\b[\s\S]{0,80}\b(open|write_text|write_bytes|replace|unlink|rename|shutil\.(copy|move|rmtree))\b/.test(haystack);
}

function isReadLikeToolEvent(event) {
  const haystack = toolEventHaystack(event);
  return /\b(read|view|open|cat|sed|head|tail|less|nl)\b/.test(haystack) && !isWriteLikeToolEvent(event);
}

function isSearchLikeToolEvent(event) {
  const haystack = toolEventHaystack(event);
  return /\b(grep|rg|glob|find|search|list|ls)\b/.test(haystack) && !isWriteLikeToolEvent(event);
}

function isCommandLikeToolEvent(event) {
  const haystack = toolEventHaystack(event);
  return /\b(bash|shell|terminal|cmd|powershell|pytest|npm|pnpm|yarn|go test|cargo test)\b/.test(haystack);
}

function toolEventHaystack(event) {
  return [
    event?.toolName,
    event?.command,
    stableStringify(event?.input ?? {}),
  ].filter(Boolean).join(" ").toLowerCase();
}

function extractEditedFilePaths(event) {
  const explicit = extractExplicitToolFilePaths(event.input);
  if (explicit.length > 0) {
    return explicit;
  }
  return dedupeStrings(Array.isArray(event.filePaths) ? event.filePaths : []);
}

function extractInspectedFilePaths(event) {
  if (isWriteLikeToolEvent(event)) {
    return [];
  }
  const explicit = extractExplicitToolFilePaths(event.input);
  if (explicit.length > 0) {
    return explicit;
  }
  return dedupeStrings(Array.isArray(event.filePaths) ? event.filePaths : []);
}

function extractExplicitToolFilePaths(value) {
  if (!value || typeof value !== "object") {
    return [];
  }
  const record = value;
  const candidates = [
    record.filePath,
    record.file,
    record.path,
    record.targetPath,
    record.destinationPath,
  ];
  const nested = [];
  for (const key of ["files", "filePaths", "paths"]) {
    if (Array.isArray(record[key])) {
      nested.push(...record[key]);
    }
  }
  return dedupeStrings([...candidates, ...nested]);
}

function extractLatestTodoSummary(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || !isTodoToolName(event.toolName)) {
      continue;
    }
    const items = extractTodoItems(event.output);
    const fallbackItems = items.length > 0 ? items : extractTodoItems(event.input);
    if (fallbackItems.length > 0) {
      return summarizeTodoItems(fallbackItems);
    }
  }
  return summarizeTodoItems([]);
}

function isTodoToolName(name) {
  return String(name ?? "").replace(/[\s_.-]/g, "").toLowerCase().includes("todo");
}

function extractTodoItems(value) {
  const list = readTodoArray(value);
  if (!list) {
    return [];
  }
  return list.map((item) => normalizeTodoItem(item)).filter(Boolean);
}

function readTodoArray(value) {
  if (Array.isArray(value)) {
    return value;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  for (const key of ["todos", "items", "tasks", "entries"]) {
    const nested = value[key];
    if (Array.isArray(nested)) {
      return nested;
    }
  }
  return undefined;
}

function normalizeTodoItem(value) {
  if (typeof value === "string") {
    const title = value.trim();
    return title ? { title, status: "pending" } : undefined;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const title = firstString(value.content, value.title, value.text, value.label, value.name);
  if (!title) {
    return undefined;
  }
  return { title, status: normalizeTodoStatus(value) };
}

function normalizeTodoStatus(value) {
  if (typeof value.completed === "boolean") {
    return value.completed ? "completed" : "pending";
  }
  if (value.active === true || value.current === true) {
    return "in_progress";
  }
  const raw = firstString(value.status, value.state);
  const normalized = String(raw ?? "").replace(/[\s-]/g, "_").toLowerCase();
  if (["completed", "done", "finished"].includes(normalized)) {
    return "completed";
  }
  if (["in_progress", "doing", "active", "running", "current"].includes(normalized)) {
    return "in_progress";
  }
  if (["blocked", "waiting", "stalled"].includes(normalized)) {
    return "blocked";
  }
  return "pending";
}

function summarizeTodoItems(items) {
  return {
    itemCount: items.length,
    pendingCount: items.filter((item) => item.status === "pending").length,
    inProgressCount: items.filter((item) => item.status === "in_progress").length,
    completedCount: items.filter((item) => item.status === "completed").length,
    blockedCount: items.filter((item) => item.status === "blocked").length,
  };
}

function dedupeStrings(values) {
  return [...new Set(values.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim()))];
}

function compactPathForHint(value) {
  const text = String(value ?? "").replace(/\\/g, "/").trim();
  if (!text) {
    return "";
  }
  const marker = "/repo/";
  const markerIndex = text.lastIndexOf(marker);
  if (markerIndex >= 0) {
    return text.slice(markerIndex + marker.length);
  }
  const parts = text.split("/").filter(Boolean);
  if (parts.length <= 3) {
    return text;
  }
  return parts.slice(-3).join("/");
}

function positiveNumber(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function recordMessage(sessionId, role, content, parts) {
  const messages = messagesBySession.get(sessionId) ?? [];
  messages.push({
    id: `msg_${nextMessageId++}`,
    role,
    content,
    parts,
    createdAt: new Date().toISOString(),
  });
  messagesBySession.set(sessionId, messages);
}

function estimateInjectEvidenceDensity(input) {
  const selectedSourceRefs = input.selectedSourceRefs instanceof Set ? input.selectedSourceRefs : new Set(input.selectedSourceRefs ?? []);
  const selectedEvidence = (Array.isArray(input.evidence) ? input.evidence : [])
    .filter((item) => selectedSourceRefs.size === 0 || selectedSourceRefs.has(item.id));
  const selectedToolRefs = (Array.isArray(input.toolResultRefs) ? input.toolResultRefs : [])
    .filter((ref) => selectedSourceRefs.size === 0 || selectedSourceRefs.has(ref.id));
  const canvasRefs = canvasIncludedSourceRefs(input.activeCanvas ?? {}).filter((ref) => selectedSourceRefs.has(ref));
  return selectedEvidence.length + selectedToolRefs.length + Math.min(3, canvasRefs.length);
}

function buildInjectSourceTokenEstimates(input) {
  const estimates = {};
  for (const evidence of Array.isArray(input.evidence) ? input.evidence : []) {
    estimates[evidence.id] = estimateTokens(`${evidence.subject ?? ""} ${evidence.claim ?? ""}`);
  }
  for (const ref of Array.isArray(input.toolResultRefs) ? input.toolResultRefs : []) {
    estimates[ref.id] = estimateTokens(`${ref.toolName ?? ""} ${ref.outputSummary ?? ""}`);
  }
  if (input.activeCanvas?.id) {
    estimates[input.activeCanvas.id] = input.activeCanvas.compactTokenEstimate ?? input.activeCanvas.tokenEstimate ?? 0;
  }
  for (const ref of canvasIncludedSourceRefs(input.activeCanvas ?? {})) {
    estimates[ref] = estimates[ref] ?? Math.max(1, Math.floor((input.activeCanvas?.compactTokenEstimate ?? 0) / Math.max(1, canvasIncludedSourceRefs(input.activeCanvas ?? {}).length)));
  }
  return estimates;
}

function buildReplaceSourceTokenEstimates(input) {
  const estimates = buildInjectSourceTokenEstimates(input);
  for (const message of Array.isArray(input.messages) ? input.messages : []) {
    const tokenEstimate = message.rawTokenEstimate ?? message.tokenEstimate ?? estimateTokens(message.content ?? "");
    if (message.id) {
      estimates[message.id] = tokenEstimate;
    }
    estimates[`runtime-message:${message.index}`] = tokenEstimate;
  }
  for (const summary of Array.isArray(input.graphSummaries) ? input.graphSummaries : []) {
    estimates[summary.id] = estimateTokens(`${summary.title ?? ""} ${summary.summaryText ?? ""}`);
  }
  return estimates;
}

function recordCallRequest(sessionId, body) {
  const requests = callRequestsBySession.get(sessionId) ?? [];
  const nativeSystem = sanitizeNativeSystem(body.nativeSystem);
  requests.push({
    id: `callreq_${shortHash(`${sessionId}:${Date.now()}:${requests.length}`)}`,
    callId: typeof body.callId === "string" ? body.callId : undefined,
    messageId: typeof body.messageId === "string" ? body.messageId : undefined,
    model: typeof body.model === "string" ? body.model : undefined,
    contextMode: resolveContextMode(body),
    replaceBehavior: resolveReplaceBehavior(body),
    nativeSystemCount: nativeSystem.length,
    nativeSystemTokenEstimate: estimateTokens(nativeSystem.join("\n\n")),
    createdAt: new Date().toISOString(),
  });
  callRequestsBySession.set(sessionId, requests.slice(-20));
}

function buildMetricsSnapshot() {
  const runs = [...store.runs.values()];
  const promptSelections = [...promptSelectionsBySession.values()].flat();
  const promptCalls = [...promptCallsBySession.values()].flat();
  const toolEvents = [...toolEventsBySession.values()].flat();
  const callRequests = [...callRequestsBySession.values()].flat();
  const usage = runs.reduce(
    (sum, run) => ({
      inputTokens: sum.inputTokens + (run.usage?.inputTokens ?? 0),
      outputTokens: sum.outputTokens + (run.usage?.outputTokens ?? 0),
    }),
    { inputTokens: 0, outputTokens: 0 },
  );
  const promptTotals = promptSelections.reduce(
    (sum, selection) => ({
      messageTokenEstimate: sum.messageTokenEstimate + (selection.messageTokenEstimate ?? 0),
      selectedTokenEstimate: sum.selectedTokenEstimate + (selection.selectedTokenEstimate ?? 0),
      injectedTokenEstimate: sum.injectedTokenEstimate + (selection.injectedTokenEstimate ?? 0),
      droppedTokenEstimate: sum.droppedTokenEstimate + Math.max(0, (selection.messageTokenEstimate ?? 0) - (selection.selectedTokenEstimate ?? 0)),
    }),
    { messageTokenEstimate: 0, selectedTokenEstimate: 0, injectedTokenEstimate: 0, droppedTokenEstimate: 0 },
  );
  const replaceStrategyModes = countBy(
    promptSelections.map((selection) => selection.replaceStrategy?.mode).filter((mode) => typeof mode === "string"),
  );
  const loadingPolicyModes = countBy(
    promptSelections.map((selection) => selection.replaceStrategy?.policyMode).filter((mode) => typeof mode === "string"),
  );
  const interventionActions = countBy(
    promptSelections.map((selection) => selection.replaceStrategy?.interventionDecision?.action).filter((mode) => typeof mode === "string"),
  );
  const injectedContextModes = countBy(
    promptSelections.map((selection) => selection.injectedContext?.mode).filter((mode) => typeof mode === "string"),
  );
  const replaceBehaviors = countBy(
    promptSelections.map((selection) => selection.replaceBehavior).filter((mode) => typeof mode === "string"),
  );
  const adaptivePolicyStates = [...adaptivePolicyStateBySession.values()];
  const runtimeProfileGuardStates = [...runtimeProfileGuardStateBySession.values()];
  const injectPromptCalls = promptCalls.filter((call) => call.contextMode === "inject" || call.route === "context.system" && call.injectTriggered !== undefined);
  const injectTriggeredCalls = injectPromptCalls.filter((call) => call.injectTriggered === true);
  const injectFuseCalls = injectPromptCalls.filter((call) => typeof call.injectReason === "string" && call.injectReason.includes("minimal inject fuse"));
  return {
    llmCalls: callRequests.length || runs.length,
    platformRuns: runs.length,
    completedRuns: runs.filter((run) => run.status === "completed").length,
    failedRuns: runs.filter((run) => run.status === "failed").length,
    runningRuns: runs.filter((run) => run.status === "running").length,
    toolCalls: new Set(toolEvents.map((event) => event.callId)).size,
    toolEvents: toolEvents.length,
    toolResultRefs: [...toolResultRefsBySession.values()].flat().length,
    offloadedToolResultTokens: [...toolResultRefsBySession.values()]
      .flat()
      .reduce((sum, ref) => sum + (ref.tokenEstimate ?? 0), 0),
    taskCanvases: taskCanvasesBySession.size,
    promptSelections: promptSelections.length,
    realInputTokens: usage.inputTokens,
    realOutputTokens: usage.outputTokens,
    ...promptTotals,
    injectSystemCalls: injectPromptCalls.length,
    injectTriggeredCalls: injectTriggeredCalls.length,
    injectEmptyCalls: injectPromptCalls.filter((call) => call.injectTriggered === false).length,
    injectSystemTokenEstimate: injectPromptCalls.reduce((sum, call) => sum + (call.injectTokenEstimate ?? 0), 0),
    injectTriggerReasons: countBy(injectTriggeredCalls.map((call) => call.injectReason).filter((reason) => typeof reason === "string")),
    injectEmptyReasons: countBy(
      injectPromptCalls
        .filter((call) => call.injectTriggered === false)
        .map((call) => call.injectReason)
        .filter((reason) => typeof reason === "string"),
    ),
    injectFuseCalls: injectFuseCalls.length,
    injectPolicies: countBy(injectPromptCalls.map((call) => call.injectPolicy).filter((policy) => typeof policy === "string")),
    replaceStrategyModes,
    loadingPolicyModes,
    interventionActions,
    injectedContextModes,
    replaceBehaviors,
    adaptiveRollbackSessions: adaptivePolicyStates.filter((state) => state.lockedNative).length,
    adaptivePolicyStates,
    runtimeProfileGuardSessions: runtimeProfileGuardStates.filter((state) => state.bypassActive).length,
    runtimeProfileGuardBypassCalls: runtimeProfileGuardStates.reduce((sum, state) => sum + (state.bypassCount ?? 0), 0),
    runtimeProfileGuardStates,
    sessions: [...sessions.values()].map((session) => ({
      sessionId: session.id,
      namespace: session.metadata?.namespace,
      opencodeSessionId: session.metadata?.opencodeSessionId,
      llmCalls: (callRequestsBySession.get(session.id) ?? []).length,
      toolCalls: new Set((toolEventsBySession.get(session.id) ?? []).map((event) => event.callId)).size,
      promptSelections: (promptSelectionsBySession.get(session.id) ?? []).length,
      platformRuns: runs.filter((run) => run.sessionId === session.id).length,
      replaceStrategyModes: countBy(
        (promptSelectionsBySession.get(session.id) ?? [])
          .map((selection) => selection.replaceStrategy?.mode)
          .filter((mode) => typeof mode === "string"),
      ),
      loadingPolicyModes: countBy(
        (promptSelectionsBySession.get(session.id) ?? [])
          .map((selection) => selection.replaceStrategy?.policyMode)
          .filter((mode) => typeof mode === "string"),
      ),
      interventionActions: countBy(
        (promptSelectionsBySession.get(session.id) ?? [])
          .map((selection) => selection.replaceStrategy?.interventionDecision?.action)
          .filter((mode) => typeof mode === "string"),
      ),
      replaceBehaviors: countBy(
        (promptSelectionsBySession.get(session.id) ?? [])
          .map((selection) => selection.replaceBehavior)
          .filter((mode) => typeof mode === "string"),
      ),
      injectSystemCalls: (promptCallsBySession.get(session.id) ?? []).filter((call) => call.contextMode === "inject").length,
      injectTriggeredCalls: (promptCallsBySession.get(session.id) ?? []).filter((call) => call.contextMode === "inject" && call.injectTriggered === true).length,
      injectEmptyCalls: (promptCallsBySession.get(session.id) ?? []).filter((call) => call.contextMode === "inject" && call.injectTriggered === false).length,
      injectFuseCalls: (promptCallsBySession.get(session.id) ?? []).filter((call) =>
        call.contextMode === "inject" && typeof call.injectReason === "string" && call.injectReason.includes("minimal inject fuse")
      ).length,
      injectPolicies: countBy(
        (promptCallsBySession.get(session.id) ?? [])
          .map((call) => call.injectPolicy)
          .filter((policy) => typeof policy === "string"),
      ),
      adaptivePolicyState: adaptivePolicyStateBySession.get(session.id),
      runtimeProfileGuardState: runtimeProfileGuardStateBySession.get(session.id),
    })),
  };
}

function countBy(values) {
  return values.reduce((counts, value) => ({
    ...counts,
    [value]: (counts[value] ?? 0) + 1,
  }), {});
}

function resolveContextMode(body) {
  return body?.contextMode === "replace" ? "replace" : DEFAULT_CONTEXT_MODE;
}

function resolveReplaceBehavior(body) {
  const value = body?.replaceBehavior ?? body?.replaceMode ?? process.env.CTX_OPENCODE_REPLACE_BEHAVIOR;
  return ["noop", "tap", "shadow", "guarded", "force", "adaptive"].includes(value) ? value : DEFAULT_REPLACE_BEHAVIOR;
}

function containsPlatformContextBlock(value) {
  return typeof value === "string" && /\[(?:CTX_PLATFORM|CTX_PLATFORM_LOADED_CONTEXT|PLATFORM_CONTEXT)\]/.test(value);
}

function stripPlatformContextBlocks(value) {
  if (typeof value !== "string" || !value) {
    return "";
  }
  return value
    .replace(/\[CTX_PLATFORM_LOADED_CONTEXT\][\s\S]*?\[\/CTX_PLATFORM_LOADED_CONTEXT\]/g, "")
    .replace(/\[CTX_PLATFORM\][\s\S]*?\[\/CTX_PLATFORM\]/g, "")
    .replace(/\[PLATFORM_CONTEXT\][\s\S]*?\[\/PLATFORM_CONTEXT\]/g, "")
    .trim();
}

function sanitizeNativeSystem(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry) => typeof entry === "string" && entry.trim())
    .map((entry) => entry.trim().slice(0, 12000))
    .slice(0, 8);
}

function sanitizeJsonLike(value, depth = 0) {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (depth >= 4) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonLike(item, depth + 1)).filter((item) => item !== undefined).slice(0, 80);
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value).slice(0, 80);
    return Object.fromEntries(
      entries
        .map(([key, child]) => [key, sanitizeJsonLike(child, depth + 1)])
        .filter(([, child]) => child !== undefined),
    );
  }
  return undefined;
}

function extractFilePathsFromUnknown(values) {
  const text = values.flatMap((value) => flattenStrings(value)).join("\n");
  const matches = text.match(/(?:[A-Za-z]:)?[\\/][^\s'",)]+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/g) ?? [];
  return [...new Set(matches.map((match) => match.replace(/[)\],.;:]+$/g, "")))].slice(0, 24);
}

function extractCommandFromUnknown(value) {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  return firstString(value.command, value.cmd, value.description);
}

function flattenStrings(value) {
  if (typeof value === "string") {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => flattenStrings(item));
  }
  if (value && typeof value === "object") {
    return Object.values(value).flatMap((item) => flattenStrings(item));
  }
  return [];
}

function scoreMemory(record, query) {
  const haystack = `${record.title} ${record.content} ${record.summary || ""}`.toLowerCase();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) {
    return 0;
  }
  return tokens.reduce((score, token) => score + (haystack.includes(token) ? 1 : 0), 0);
}

function scoreEvidence(record, query) {
  return scoreEvidenceForQuery(record, query);
}

function ingestMessageEvidence(binding, text, parts) {
  const existing = evidenceRefsBySession.get(binding.sessionId) ?? [];
  const extracted = extractEvidenceRefsFromMessage({
    text,
    parts,
    createId: () => `evid_${nextEvidenceId++}`,
  });
  if (extracted.length === 0) {
    return;
  }
  evidenceRefsBySession.set(binding.sessionId, dedupeEvidenceRefs([...extracted, ...existing]).slice(0, 24));
}

function dedupeEvidenceRefs(records) {
  const seen = new Set();
  const deduped = [];
  for (const record of records) {
    const key = `${record.kind}:${record.subject}:${record.claim}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    deduped.push(record);
  }
  return deduped;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function shortHash(value) {
  return crypto.createHash("sha1").update(value).digest("hex").slice(0, 12);
}

function stableStringify(value) {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value ?? "");
  }
}

function summarizeToolOutput(event, outputText) {
  const lines = [];
  if (event.isError) {
    lines.push("error: true");
  }
  if (event.command) {
    lines.push(`command: ${event.command}`);
  }
  if (event.filePaths.length) {
    lines.push(`files: ${event.filePaths.slice(0, 8).join(", ")}`);
  }
  const flattened = flattenStrings(event.output).join("\n");
  const importantLines = flattened
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && /fail|error|exception|traceback|assert|test_|\.py|\.ts|\.js|\.tsx|\.jsx|\.go|\.rs|\.java|\.cpp|\.c\b/i.test(line))
    .slice(0, 8);
  if (importantLines.length) {
    lines.push(...importantLines);
  } else {
    lines.push(summarize(outputText));
  }
  return lines.join("\n").slice(0, 1200);
}

function tokenizeRuntimeLike(text) {
  return new Set(
    String(text ?? "")
      .toLowerCase()
      .split(/[^a-z0-9_./:-]+/i)
      .map((token) => token.trim())
      .filter((token) => token.length >= 3)
      .slice(0, 200),
  );
}

function summarize(text) {
  return text.replace(/\s+/g, " ").trim().slice(0, 120) || "Remembered item";
}

function estimateTokens(text) {
  const value = typeof text === "string" ? text.trim() : "";
  return value ? Math.max(1, Math.ceil(value.length / 4)) : 0;
}

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function writeJson(response, status, body) {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.end(JSON.stringify(body));
}
