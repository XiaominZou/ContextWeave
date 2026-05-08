#!/usr/bin/env node
import http from "node:http";
import crypto from "node:crypto";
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

const HOST = process.env.CTX_OPENCODE_DAEMON_HOST || "127.0.0.1";
const PORT = Number(process.env.CTX_OPENCODE_DAEMON_PORT || "4317");
const USER_ID = process.env.CTX_OPENCODE_USER_ID || undefined;

const bindings = new Map();
const sessions = new Map();
const tasks = new Map();
const memories = new Map();
const messagesBySession = new Map();
const evidenceRefsBySession = new Map();
const turnsBySession = new Map();
const runSummariesBySession = new Map();
const callRequestsBySession = new Map();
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
      });
      return;
    }

    if (request.method === "POST" && url.pathname === "/v1/context/system") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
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

    if (request.method === "POST" && url.pathname === "/v1/chat/message") {
      const body = await readJson(request);
      const binding = ensureBinding(body);
      const role = typeof body.role === "string" && body.role.trim() ? body.role.trim() : "user";
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (text) {
        recordMessage(binding.sessionId, role, text, Array.isArray(body.parts) ? body.parts : undefined);
        const task = tasks.get(binding.taskId);
        if (role === "user" && task) {
          task.objective = text;
          task.title = summarize(text);
          task.updatedAt = new Date().toISOString();
        }
      }
      ingestMessageEvidence(binding, text, Array.isArray(body.parts) ? body.parts : []);
      writeJson(response, 200, { ok: true, binding });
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
      writeJson(response, 200, { ok: true, record, binding });
      return;
    }

    if (request.method === "GET" && url.pathname === "/v1/state") {
      writeJson(response, 200, {
        ok: true,
        sessions: [...sessions.values()],
        tasks: [...tasks.values()],
        memories: [...memories.values()],
        evidenceRefs: [...evidenceRefsBySession.values()].flat(),
        turns: [...turnsBySession.values()],
        runSummaries: [...runSummariesBySession.values()].flat(),
        callRequests: [...callRequestsBySession.values()].flat(),
        workingStates: [...workingStatesByTurn.values()],
        longRangeFolds: [...longRangeFoldsBySession.values()].flat(),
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
  const key = `${directory}::${opencodeSessionId}`;
  const existing = bindings.get(key);
  if (existing) {
    return existing;
  }

  const now = new Date().toISOString();
  const workspaceId = `ws_${shortHash(directory)}`;
  const sessionId = `sess_${shortHash(`${directory}:session:${opencodeSessionId}`)}`;
  const taskId = `task_${shortHash(`${directory}:task:${opencodeSessionId}`)}`;
  const session = {
    id: sessionId,
    workspaceId,
    title: path.basename(directory) || "OpenCode Workspace",
    status: "active",
    metadata: { directory, opencodeSessionId, userId: USER_ID },
    createdAt: now,
    updatedAt: now,
  };
  const task = {
    id: taskId,
    workspaceId,
    sessionId,
    title: typeof input.text === "string" && input.text.trim() ? summarize(input.text) : "OpenCode Active Task",
    objective: typeof input.text === "string" && input.text.trim() ? input.text.trim() : `Active OpenCode session for ${directory}`,
    status: "in_progress",
    createdAt: now,
    updatedAt: now,
  };
  sessions.set(sessionId, session);
  tasks.set(taskId, task);
  if (typeof input.text === "string" && input.text.trim()) {
    recordMessage(sessionId, "user", input.text.trim());
  }
  const binding = { workspaceId, sessionId, taskId, directory, opencodeSessionId };
  bindings.set(key, binding);
  return binding;
}

async function buildSystemContext(binding, body = {}) {
  const task = tasks.get(binding.taskId);
  const sessionMessages = messagesBySession.get(binding.sessionId) ?? [];
  const latestUserMessageId = [...sessionMessages].reverse().find((message) => message.role === "user")?.id;
  recordCallRequest(binding.sessionId, body);
  const relevantEvidence = (evidenceRefsBySession.get(binding.sessionId) ?? [])
    .sort((left, right) => scoreEvidence(right, task?.objective || "") - scoreEvidence(left, task?.objective || ""))
    .slice(0, 8);
  const relevantMemories = [...memories.values()]
    .filter((record) => record.workspaceId === binding.workspaceId)
    .sort((left, right) => scoreMemory(right, task?.objective || "") - scoreMemory(left, task?.objective || ""))
    .slice(0, 6);

  const existingTurn = turnsBySession.get(binding.sessionId);
  const existingWorkingState = existingTurn ? workingStatesByTurn.get(existingTurn.turnId) : undefined;
  const existingRunSummaries = runSummariesBySession.get(binding.sessionId) ?? [];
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
      },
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
  requests.push({
    id: `callreq_${shortHash(`${sessionId}:${Date.now()}:${requests.length}`)}`,
    callId: typeof body.callId === "string" ? body.callId : undefined,
    messageId: typeof body.messageId === "string" ? body.messageId : undefined,
    model: typeof body.model === "string" ? body.model : undefined,
    createdAt: new Date().toISOString(),
  });
  callRequestsBySession.set(sessionId, requests.slice(-20));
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
