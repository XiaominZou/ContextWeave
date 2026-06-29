export interface ToolTrajectoryHealthV1 {
  window: number;
  countWindow: number;
  readLikeCount: number;
  searchLikeCount: number;
  writeLikeCount: number;
  totalWriteLikeCount: number;
  editLikeCount: number;
  commandLikeCount: number;
  recentErrorCount: number;
  editedFileCount: number;
  editedFiles: string[];
  inspectedFileCount: number;
  inspectedFiles: string[];
  repeatedEditCount: number;
  explorationStallRisk: boolean;
  editChurnRisk: boolean;
  todoItemCount: number;
  pendingTodoCount: number;
  inProgressTodoCount: number;
  completedTodoCount: number;
  blockedTodoCount: number;
}

export interface BuildToolTrajectoryHealthOptions {
  editChurnWindow?: number;
}

export function buildToolTrajectoryHealth(toolEvents: unknown, options: BuildToolTrajectoryHealthOptions = {}): ToolTrajectoryHealthV1 {
  const events = Array.isArray(toolEvents) ? toolEvents : [];
  const recentEvents = events.slice(-positiveNumber(options.editChurnWindow, 16));
  const recentAfterEvents = recentEvents.filter((event) => readRecord(event)?.phase !== "before");
  const countEvents = recentAfterEvents.length ? recentAfterEvents : recentEvents;
  const writeEvents = countEvents.filter(isWriteLikeToolEvent);
  const totalWriteEvents = events.filter(isWriteLikeToolEvent);
  const editEvents = countEvents.filter(isEditLikeToolEvent);
  const readLikeCount = countEvents.filter(isReadLikeToolEvent).length;
  const searchLikeCount = countEvents.filter(isSearchLikeToolEvent).length;
  const commandLikeCount = countEvents.filter(isCommandLikeToolEvent).length;
  const recentErrors = countEvents.filter((event) => readRecord(event)?.isError === true).length;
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

export function isWriteLikeToolEvent(event: unknown): boolean {
  return isEditLikeToolEvent(event);
}

export function isEditLikeToolEvent(event: unknown): boolean {
  const record = readRecord(event);
  const toolName = String(record?.toolName ?? "").toLowerCase();
  if (/^(edit|write|write_file|apply_patch|multiedit|multi_edit)$/.test(toolName)) {
    return true;
  }
  const haystack = toolEventHaystack(event);
  return /\b(apply_patch|write_file|cat\s*>|tee\s+|touch\s+|mv\s+|cp\s+|rm\s+|del\s+|move\s+)\b/.test(haystack)
    || /\bpython\b[\s\S]{0,80}\b(open|write_text|write_bytes|replace|unlink|rename|shutil\.(copy|move|rmtree))\b/.test(haystack);
}

export function isReadLikeToolEvent(event: unknown): boolean {
  const haystack = toolEventHaystack(event);
  return /\b(read|view|open|cat|sed|head|tail|less|nl)\b/.test(haystack) && !isWriteLikeToolEvent(event);
}

export function isSearchLikeToolEvent(event: unknown): boolean {
  const haystack = toolEventHaystack(event);
  return /\b(grep|rg|glob|find|search|list|ls)\b/.test(haystack) && !isWriteLikeToolEvent(event);
}

export function isCommandLikeToolEvent(event: unknown): boolean {
  const haystack = toolEventHaystack(event);
  return /\b(bash|shell|terminal|cmd|powershell|pytest|npm|pnpm|yarn|go test|cargo test)\b/.test(haystack);
}

export function compactPathForHint(value: unknown): string {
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

function toolEventHaystack(event: unknown): string {
  const record = readRecord(event);
  return [
    record?.toolName,
    record?.command,
    stableStringify(record?.input ?? {}),
  ].filter(Boolean).join(" ").toLowerCase();
}

function extractEditedFilePaths(event: unknown): string[] {
  const record = readRecord(event);
  const explicit = extractExplicitToolFilePaths(record?.input);
  if (explicit.length > 0) {
    return explicit;
  }
  return dedupeStrings(Array.isArray(record?.filePaths) ? record.filePaths : []);
}

function extractInspectedFilePaths(event: unknown): string[] {
  if (isWriteLikeToolEvent(event)) {
    return [];
  }
  const record = readRecord(event);
  const explicit = extractExplicitToolFilePaths(record?.input);
  if (explicit.length > 0) {
    return explicit;
  }
  return dedupeStrings(Array.isArray(record?.filePaths) ? record.filePaths : []);
}

function extractExplicitToolFilePaths(value: unknown): string[] {
  const record = readRecord(value);
  if (!record) {
    return [];
  }
  const candidates = [
    record.filePath,
    record.file,
    record.path,
    record.targetPath,
    record.destinationPath,
  ];
  const nested: unknown[] = [];
  for (const key of ["files", "filePaths", "paths"]) {
    if (Array.isArray(record[key])) {
      nested.push(...record[key]);
    }
  }
  return dedupeStrings([...candidates, ...nested]);
}

function extractLatestTodoSummary(events: unknown[]) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = readRecord(events[index]);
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

function isTodoToolName(name: unknown): boolean {
  return String(name ?? "").replace(/[\s_.-]/g, "").toLowerCase().includes("todo");
}

function extractTodoItems(value: unknown): Array<{ title: string; status: string }> {
  const list = readTodoArray(value);
  if (!list) {
    return [];
  }
  return list.map((item) => normalizeTodoItem(item)).filter((item): item is { title: string; status: string } => Boolean(item));
}

function readTodoArray(value: unknown): unknown[] | undefined {
  if (Array.isArray(value)) {
    return value;
  }
  const record = readRecord(value);
  if (!record) {
    return undefined;
  }
  for (const key of ["todos", "items", "tasks", "entries"]) {
    const nested = record[key];
    if (Array.isArray(nested)) {
      return nested;
    }
  }
  return undefined;
}

function normalizeTodoItem(value: unknown): { title: string; status: string } | undefined {
  if (typeof value === "string") {
    const title = value.trim();
    return title ? { title, status: "pending" } : undefined;
  }
  const record = readRecord(value);
  if (!record) {
    return undefined;
  }
  const title = firstString(record.content, record.title, record.text, record.label, record.name);
  if (!title) {
    return undefined;
  }
  return { title, status: normalizeTodoStatus(record) };
}

function normalizeTodoStatus(value: Record<string, unknown>): string {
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

function summarizeTodoItems(items: Array<{ status: string }>) {
  return {
    itemCount: items.length,
    pendingCount: items.filter((item) => item.status === "pending").length,
    inProgressCount: items.filter((item) => item.status === "in_progress").length,
    completedCount: items.filter((item) => item.status === "completed").length,
    blockedCount: items.filter((item) => item.status === "blocked").length,
  };
}

function dedupeStrings(values: unknown[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.trim().length > 0).map((value) => value.trim()))];
}

function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim();
}

function positiveNumber(value: unknown, fallback: number): number {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : fallback;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

function stableStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value ?? "");
  }
}
