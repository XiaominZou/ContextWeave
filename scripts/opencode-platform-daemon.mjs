#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";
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
const REPLACE_MESSAGE_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_MESSAGE_TOKEN_BUDGET || "12000");
const REPLACE_TOTAL_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_TOTAL_TOKEN_BUDGET || "16000");
const REPLACE_CONTEXT_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_CONTEXT_TOKEN_BUDGET || "4000");
const REPLACE_MINIMAL_CONTEXT_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_MINIMAL_CONTEXT_TOKEN_BUDGET || "800");
const REPLACE_SHRINK_CONTEXT_TOKEN_BUDGET = Number(process.env.CTX_OPENCODE_REPLACE_SHRINK_CONTEXT_TOKEN_BUDGET || "2500");
const REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD = Number(process.env.CTX_OPENCODE_REPLACE_SHORT_HISTORY_TOKEN_THRESHOLD || "6000");
const RUN_IDLE_FINALIZE_MS = Number(process.env.CTX_OPENCODE_RUN_IDLE_FINALIZE_MS || "60000");
const STATE_DIR = process.env.CTX_OPENCODE_DAEMON_STATE_DIR || path.join(homedir(), ".opencode", "ctx-platform-daemon");
const STORE_FILE = process.env.CTX_OPENCODE_DAEMON_STORE_FILE || path.join(STATE_DIR, "platform-store.json");
const MEMORY_FILE = process.env.CTX_OPENCODE_DAEMON_MEMORY_FILE || path.join(STATE_DIR, "memory.json");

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
const promptSelectionsBySession = new Map();
const toolEventsBySession = new Map();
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
      await prepareBridgeRun(binding, body, "context.system");
      const result = await buildSystemContext(binding, body);
      writeJson(response, 200, {
        ok: true,
        system: result.systemText,
        binding,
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
      await prepareBridgeRun(binding, body, "context.messages");
      const messages = normalizePromptMessages(body.messages);
      if (messages.length > 0) {
        await syncPromptMessages(binding, messages, body);
      }
      const result = await selectPromptMessages(binding, messages, body);
      writeJson(response, 200, {
        ok: true,
        binding,
        ...result,
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/chat/message") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const run = await ensureActiveBridgeRun(binding, body);
      const role = typeof body.role === "string" && body.role.trim() ? body.role.trim() : "user";
      const text = typeof body.text === "string" ? body.text.trim() : "";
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
      const event = recordToolEvent(binding, body);
      ingestMessageEvidence(binding, renderToolEventText(event), [event]);
      await ingestBridgeEvent(run.id, buildToolBridgeEvent(binding, run.id, event));
      writeJson(response, 200, { ok: true, binding, event });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/run/usage") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const run = await ensureActiveBridgeRun(binding, body);
      const usage = normalizeUsage(body.usage ?? body);
      if (usage) {
        await ingestBridgeEvent(run.id, buildBridgeEvent(binding, run.id, "run.usage", usage));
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
        promptSelections: [...promptSelectionsBySession.values()].flat(),
        toolEvents: [...toolEventsBySession.values()].flat(),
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

    return {
      turnId: resolved.turnId,
      workingStateId: resolved.workingStateId,
      snapshotId: resolved.snapshotId,
      systemText: resolved.systemText,
      debug: {
        ...resolved.debug,
        tokenUsage: resolved.budgetUsed,
        contextMode: resolveContextMode(body),
        nativeSystemTokenEstimate: estimateTokens(sanitizeNativeSystem(body.nativeSystem).join("\n\n")),
        systemTextTokenEstimate: estimateTokens(resolved.systemText),
      },
      internal: resolved.internal,
    };
  });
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

function recordToolEvent(binding, body) {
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
  return event;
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
      const text = typeof message.text === "string" ? message.text.trim() : "";
      const parts = Array.isArray(message.parts) ? message.parts : [];
      return {
        id,
        index,
        role,
        content: text,
        parts,
        tokenEstimate: estimateTokens(text),
        createdAt: new Date().toISOString(),
      };
    })
    .filter(Boolean);
}

async function syncPromptMessages(binding, messages, body = {}) {
  const normalized = messages
    .filter((message) => message.content)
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

async function selectPromptMessages(binding, messages, body) {
  const contextMode = resolveContextMode(body);
  const messageTokenEstimate = messages.reduce((sum, message) => sum + message.tokenEstimate, 0);
  if (contextMode !== "replace" || messages.length === 0) {
    return {
      contextMode,
      keepIndexes: messages.map((message) => message.index),
      droppedIndexes: [],
      messageTokenEstimate,
      selectedTokenEstimate: messageTokenEstimate,
      reason: "non-replace mode preserves native message history",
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
  const strategy = chooseReplaceStrategy({
    messages,
    messageTokenEstimate,
    toolEvents,
    evidence,
    priorCallCount: (callRequestsBySession.get(binding.sessionId) ?? []).length,
  });
  const budget = Number.isFinite(strategy.runtimeTokenBudget) && strategy.runtimeTokenBudget > 0
    ? strategy.runtimeTokenBudget
    : Number.isFinite(REPLACE_MESSAGE_TOKEN_BUDGET) && REPLACE_MESSAGE_TOKEN_BUDGET > 0
    ? REPLACE_MESSAGE_TOKEN_BUDGET
    : 12000;
  const runtimeSelection = selectRuntimeContextForCall({
    workspaceId: binding.workspaceId,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    task,
    workingState,
    evidenceRefs: evidence,
    toolEvents,
    graphSummaries: readPlatformGraphSummaries(binding),
    messages,
    tokenBudget: budget,
  });
  const keepIndexes = runtimeSelection.keepIndexes;
  const droppedIndexes = runtimeSelection.droppedIndexes;
  const injectedTokenBudget = Math.max(
    0,
    Math.min(
      strategy.contextTokenBudget,
      strategy.totalTokenBudget - runtimeSelection.selectedTokenEstimate,
    ),
  );

  const loadedContext = await buildSystemContext(binding, {
    ...body,
    contextMode: "inject",
    nativeSystem: [],
  });
  const previousInjectedRefs = injectedContextRefsBySession.get(binding.sessionId) ?? new Set();
  const injectedContext = renderOpenCodeLoadedContext({
    loadedContext,
    tokenBudget: injectedTokenBudget,
    mode: strategy.mode,
    previousSourceRefs: previousInjectedRefs,
  });
  injectedContextRefsBySession.set(binding.sessionId, new Set([
    ...previousInjectedRefs,
    ...injectedContext.includedSourceRefs,
  ]));

  const selection = {
    id: `psel_${shortHash(`${binding.sessionId}:${Date.now()}:${keepIndexes.join(",")}`)}`,
    sessionId: binding.sessionId,
    taskId: binding.taskId,
    contextMode,
    keepIndexes,
    droppedIndexes,
    messageTokenEstimate: runtimeSelection.messageTokenEstimate,
    selectedTokenEstimate: runtimeSelection.selectedTokenEstimate,
    injectedTokenEstimate: injectedContext.tokenEstimate,
    replaceStrategy: strategy,
    injectedContext: injectedContext.debug,
    graphNodeCount: runtimeSelection.graph.nodeCount,
    graphEdgeCount: runtimeSelection.graph.edgeCount,
    explanation: runtimeSelection.explanation,
    createdAt: new Date().toISOString(),
  };
  const selections = promptSelectionsBySession.get(binding.sessionId) ?? [];
  promptSelectionsBySession.set(binding.sessionId, [...selections, selection].slice(-100));

  return {
    contextMode,
    keepIndexes,
    droppedIndexes,
    injectedMessages: injectedContext.text
      ? [
          {
            id: `ctx_loaded_${loadedContext.snapshotId}`,
            role: "user",
            text: [
              "[CTX_PLATFORM_LOADED_CONTEXT]",
              injectedContext.text,
              "[/CTX_PLATFORM_LOADED_CONTEXT]",
            ].join("\n"),
          },
        ]
      : [],
    loadedContext: {
      turnId: loadedContext.turnId,
      workingStateId: loadedContext.workingStateId,
      snapshotId: loadedContext.snapshotId,
      tokenUsage: loadedContext.debug.tokenUsage,
      droppedBlockRefs: loadedContext.debug.droppedBlockRefs,
      includedSourceRefs: injectedContext.includedSourceRefs,
      omittedSourceRefs: injectedContext.omittedSourceRefs,
    },
    graph: runtimeSelection.graph,
    explanation: runtimeSelection.explanation,
    messageTokenEstimate: selection.messageTokenEstimate,
    selectedTokenEstimate: selection.selectedTokenEstimate,
    injectedTokenEstimate: selection.injectedTokenEstimate,
    replaceStrategy: selection.replaceStrategy,
    injectedContext: selection.injectedContext,
    budget,
    reason: runtimeSelection.reason,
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
    totalTokenBudget,
    runtimeTokenBudget,
    contextTokenBudget,
    messageTokenEstimate: input.messageTokenEstimate,
    priorCallCount,
    uniqueToolCalls,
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
    },
  };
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
  if (mode === "shrink") {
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

function isWriteLikeToolEvent(event) {
  const haystack = [
    event.toolName,
    event.command,
    JSON.stringify(event.input ?? {}),
  ].filter(Boolean).join(" ").toLowerCase();
  return /\b(apply_patch|write|edit|replace|insert|update|create|delete|move|mv|cp|touch|tee|cat\s*>|python\s+-c)\b/.test(haystack);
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

function recordCallRequest(sessionId, body) {
  const requests = callRequestsBySession.get(sessionId) ?? [];
  const nativeSystem = sanitizeNativeSystem(body.nativeSystem);
  requests.push({
    id: `callreq_${shortHash(`${sessionId}:${Date.now()}:${requests.length}`)}`,
    callId: typeof body.callId === "string" ? body.callId : undefined,
    messageId: typeof body.messageId === "string" ? body.messageId : undefined,
    model: typeof body.model === "string" ? body.model : undefined,
    contextMode: resolveContextMode(body),
    nativeSystemCount: nativeSystem.length,
    nativeSystemTokenEstimate: estimateTokens(nativeSystem.join("\n\n")),
    createdAt: new Date().toISOString(),
  });
  callRequestsBySession.set(sessionId, requests.slice(-20));
}

function buildMetricsSnapshot() {
  const runs = [...store.runs.values()];
  const promptSelections = [...promptSelectionsBySession.values()].flat();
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
  const injectedContextModes = countBy(
    promptSelections.map((selection) => selection.injectedContext?.mode).filter((mode) => typeof mode === "string"),
  );
  return {
    llmCalls: callRequests.length || runs.length,
    platformRuns: runs.length,
    completedRuns: runs.filter((run) => run.status === "completed").length,
    failedRuns: runs.filter((run) => run.status === "failed").length,
    runningRuns: runs.filter((run) => run.status === "running").length,
    toolCalls: new Set(toolEvents.map((event) => event.callId)).size,
    toolEvents: toolEvents.length,
    promptSelections: promptSelections.length,
    realInputTokens: usage.inputTokens,
    realOutputTokens: usage.outputTokens,
    ...promptTotals,
    replaceStrategyModes,
    injectedContextModes,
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
