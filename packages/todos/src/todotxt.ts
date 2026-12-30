import {
  aliases, bounded, calendarAnchors, conversion, exact, exportTasks, freshSnapshot, id, inbox, instantIso, kinds, maxTasks,
  ownMetadata, parseIso, readLines, requireThat, unsigned, validText, writer,
} from "./interchange.js";
import type { Loss, Task, TodoExportResult, TodoImportResult, TodoInterchangeOptions } from "./interchange.js";
import type { Recurrence, Snapshot, Status } from "./types.js";

export { TodoInterchangeError } from "./interchange.js";
export type {
  TodoExportResult, TodoImportResult, TodoInterchangeErrorCode, TodoInterchangeLoss, TodoInterchangeOptions,
} from "./interchange.js";

const priorities = ["", "(D)", "(C)", "(B)", "(A)"] as const;
const units = ["d", "w", "m", "y", "ms"] as const;
const recurringKinds = [...kinds, "interval_ms"] as const;
const dateLike = /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}$/u;
const priorityLike = /^\([A-Z]\)$/u;
const extensionKey = /^([A-Za-z][A-Za-z0-9_-]{0,63}):(.+)$/u;
const extensions = new Set([
  "id", "parent", "due", "due-ms", "completed-ms", "created-ms", "start-ms", "status", "rec", "remaining",
  "anchor-day", "anchor-month", "until-ms", "title", "label", "assignee", "pri",
]);

function isTag(token: string) {
  return token.length > 1 && (token.startsWith("+") || token.startsWith("@")) || extensionKey.test(token) ||
    /^[A-Za-z][A-Za-z0-9_-]{0,63}:$/u.test(token);
}

function isPrefix(token: string) {
  return token === "x" || priorityLike.test(token) || dateLike.test(token);
}

function decode(value: string, at: string, max: number) {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    requireThat(false, at, "invalid percent-encoded UTF-8 extension");
  }
  return validText(decoded, at, max);
}

function titleParts(title: string) {
  const tokens = title.trim().split(/\s+/u);
  if (tokens.join(" ") === title && !isPrefix(tokens[0]!) &&
    !tokens.some(token => isTag(token) || /[\u0000-\u001F\u007F]/u.test(token))) return [title];
  const preview = tokens.map((token, i) => {
    const clean = token.replace(/[\u0000-\u001F\u007F]/gu, "\uFFFD");
    return i === 0 && isPrefix(clean) || isTag(clean) ? `\\${clean}` : clean;
  }).join(" ");
  return [preview, `title:${encodeURIComponent(title)}`];
}

function emitDate(parts: string[], extra: string[], key: string, value: string | undefined, at: string, prefix = false) {
  if (value === undefined) return;
  const day = instantIso(value, at).slice(0, 10);
  (prefix ? parts : extra).push(prefix ? day : `${key}:${day}`);
  if (BigInt(value) % 86400000n !== 0n) extra.push(`${key}-ms:${value}`);
}

function writeRecurrence(extra: string[], rule: Recurrence) {
  extra.push(`rec:${rule.mode === "from_due" ? "+" : ""}${rule.interval}${units[recurringKinds.indexOf(rule.kind)]}`);
  if (rule.remainingCount !== undefined) extra.push(`remaining:${rule.remainingCount}`);
  if (rule.anchorDay !== undefined) extra.push(`anchor-day:${rule.anchorDay}`);
  if (rule.anchorMonth !== undefined) extra.push(`anchor-month:${rule.anchorMonth}`);
  if (rule.untilMs !== undefined) extra.push(`until-ms:${rule.untilMs}`);
}

export function exportTodoTxt(state: Snapshot, options: TodoInterchangeOptions = {}): TodoExportResult {
  const { lose, losses } = conversion(options);
  const tasks = exportTasks(state, lose, [ownMetadata.created]);
  const output = writer("\n");
  for (const task of tasks) {
    const at = `todo/${task.id}`;
    const prefix: string[] = [], extra: string[] = [];
    if (task.status === "done") {
      prefix.push("x");
      emitDate(prefix, extra, "completed", task.completedAtMs, at, true);
    } else if (task.status !== "open") extra.push(`status:${task.status}`);
    if (task.status !== "done" && task.priority) prefix.push(priorities[task.priority]!);
    emitDate(prefix, extra, "created", task.metadata?.[ownMetadata.created], at, true);
    if (task.status === "done" && task.priority) prefix.push(priorities[task.priority]!);
    const projects = task.listId !== inbox || task.sectionId !== undefined ?
      [`+${task.listId}`, ...(task.sectionId === undefined ? [] : [`+${task.sectionId}`])] : [];
    const contexts = task.labels.map(label => /[\s\u0000-\u001F\u007F]/u.test(label) ?
      `label:${encodeURIComponent(label)}` : `@${label}`);
    if (task.assignee !== undefined) {
      contexts.push(`@${task.assignee}`);
      extra.push(`assignee:${task.assignee}`);
    }
    emitDate(prefix, extra, "due", task.dueAtMs, at);
    if (task.scheduledAtMs !== undefined) extra.push(`start-ms:${task.scheduledAtMs}`);
    if (task.recurrence) writeRecurrence(extra, task.recurrence);
    extra.push(`id:${task.id}`);
    if (task.parentId !== undefined) extra.push(`parent:${task.parentId}`);
    if (task.notes !== undefined) lose(at, "notes are not represented in todo.txt");
    output.push([...prefix, ...titleParts(task.title), ...projects, ...contexts, ...extra].join(" "));
  }
  return { text: output.text(), losses };
}

function readDate(day: string | undefined, ms: string | undefined, at: string) {
  const base = day === undefined ? undefined : parseIso(day, at);
  if (ms === undefined) return base;
  requireThat(day !== undefined && instantIso(ms, at).slice(0, 10) === day, at, "milliseconds must match the date");
  return ms;
}

function readRecurrence(extra: Map<string, string>, due: string | undefined, at: string, lose: Loss) {
  const rec = extra.get("rec"), untilMs = extra.get("until-ms"), remaining = extra.get("remaining");
  const day = extra.get("anchor-day"), month = extra.get("anchor-month");
  if (rec === undefined) {
    requireThat(untilMs === undefined && remaining === undefined && day === undefined && month === undefined,
      at, "recurrence extensions require rec");
    return undefined;
  }
  const m = /^(\+?)([1-9][0-9]{0,18})([a-z]{1,3})$/u.exec(rec);
  requireThat(m, at, "expected positive rec:[+]interval-unit");
  exact(m[2]!, at);
  const kind = recurringKinds[units.findIndex(unit => unit === m[3])];
  if (untilMs !== undefined) exact(untilMs, at);
  const remainingCount = remaining === undefined ? undefined : unsigned(remaining, 1_000_000_000, at);
  const anchorDay = day === undefined ? undefined : unsigned(day, 31, at, 1);
  const anchorMonth = month === undefined ? undefined : unsigned(month, 12, at, 1);
  if (kind === undefined) {
    lose(at, "unsupported recurrence unit; rule omitted");
    return undefined;
  }
  const mode = m[1] === "+" ? "from_due" : "from_completion";
  requireThat(mode !== "from_due" || due !== undefined, at, "strict recurrence requires due");
  const rule: Recurrence = { kind, interval: m[2]!, mode,
    ...(remainingCount !== undefined ? { remainingCount } : {}), ...(untilMs !== undefined ? { untilMs } : {}),
    ...(anchorDay !== undefined ? { anchorDay } : {}), ...(anchorMonth !== undefined ? { anchorMonth } : {}),
  };
  return mode === "from_due" && due !== undefined ? calendarAnchors(rule, due, at) : rule;
}

function readTask(line: string, at: string, lose: Loss): Omit<Task, "id"> & { id?: string } {
  bounded(line.length, 32768, at, "line code units");
  const tokens = line.trim().split(/[ \t]+/u);
  let i = 0;
  const done = tokens[i] === "x";
  if (done) i++;
  let priority = 0, hasPriority = false;
  const readPriority = () => {
    const token = tokens[i];
    if (token === undefined || !priorityLike.test(token)) return;
    requireThat(!hasPriority, at, "duplicate priority");
    hasPriority = true;
    const recognized = priorities.findIndex(value => value === token);
    if (recognized < 0) lose(at, "priority outside (A)–(D) omitted");
    else priority = recognized;
    i++;
  };
  const date = () => {
    const token = tokens[i];
    if (token === undefined || !dateLike.test(token)) return undefined;
    i++;
    return token;
  };
  readPriority();
  const completionDay = done ? date() : undefined;
  const creationDay = date();
  if (done) readPriority();
  const projects: string[] = [], labels: { value: string; context: boolean }[] = [], words: string[] = [];
  const extra = new Map<string, string>();
  const seen = new Set<string>();
  for (; i < tokens.length; i++) {
    const token = tokens[i]!;
    const m = extensionKey.exec(token);
    if (token.startsWith("+") && token.length > 1) {
      if (projects.length >= 2) lose(at, "additional project omitted");
      else projects.push(id(token.slice(1), at));
    } else if (token.startsWith("@") && token.length > 1) labels.push({ value: token.slice(1), context: true });
    else if (m) {
      const key = m[1]!, value = m[2]!;
      if (key === "label") labels.push({ value: decode(value, at, 128), context: false });
      else {
        requireThat(!seen.has(key), at, `duplicate ${key} extension`);
        seen.add(key);
        if (!extensions.has(key)) lose(at, `unknown ${key} extension omitted`);
        else extra.set(key, value);
      }
    } else {
      requireThat(!/^[A-Za-z][A-Za-z0-9_-]{0,63}:$/u.test(token), at, "empty extension value");
      words.push(token);
    }
    bounded(labels.length, 33, at, "contexts");
  }
  const pri = extra.get("pri");
  if (pri !== undefined) {
    requireThat(!hasPriority && /^[A-D]$/u.test(pri), at, "invalid or conflicting pri extension");
    priority = priorities.findIndex(value => value === `(${pri})`);
  }
  const dueAtMs = readDate(extra.get("due"), extra.get("due-ms"), at);
  const created = readDate(creationDay, extra.get("created-ms"), at);
  let completedAtMs = readDate(completionDay, extra.get("completed-ms"), at);
  if (done && completedAtMs === undefined) {
    lose(at, "undated completed task assigned its creation date or the epoch");
    completedAtMs = created ?? "0";
  }
  const state = extra.get("status");
  requireThat(state === undefined || !done && (state === "in_progress" || state === "cancelled" || state === "open"),
    at, "invalid or conflicting status");
  const status: Status = done ? "done" : (state as Status | undefined) ?? "open";
  const recurrence = readRecurrence(extra, dueAtMs, at, lose);
  const encodedTitle = extra.get("title");
  const title = encodedTitle !== undefined ? decode(encodedTitle, at, 512) : words.join(" ");
  const taskId = extra.get("id"), parentId = extra.get("parent"), assignee = extra.get("assignee");
  const start = extra.get("start-ms");
  if (assignee !== undefined) {
    const index = labels.findLastIndex(label => label.context && label.value === assignee);
    if (index !== -1) labels.splice(index, 1);
  }
  return { title, labels: labels.map(label => label.value), status, priority, listId: projects[0] ?? inbox,
    ...(taskId !== undefined ? { id: id(taskId, at) } : {}), ...(parentId !== undefined ? { parentId: id(parentId, at) } : {}),
    ...(projects[1] !== undefined ? { sectionId: projects[1] } : {}), ...(assignee !== undefined ? { assignee } : {}),
    ...(dueAtMs !== undefined ? { dueAtMs } : {}), ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    ...(start !== undefined ? { scheduledAtMs: start } : {}), ...(recurrence !== undefined ? { recurrence } : {}),
    ...(created !== undefined ? { metadata: { [ownMetadata.created]: created } } : {}),
  };
}

export function importTodoTxt(input: string, options: TodoInterchangeOptions = {}): TodoImportResult {
  const { lose, losses } = conversion(options);
  const tasks: ReturnType<typeof readTask>[] = [];
  for (const [i, line] of readLines(input).entries()) {
    if (/^[ \t]*$/u.test(line)) continue;
    const at = `line ${i + 1}`;
    bounded(tasks.length + 1, maxTasks, at, "tasks");
    tasks.push(readTask(line, at, lose));
  }
  const ids = aliases(tasks.map(task => task.id), "task");
  return { state: freshSnapshot(tasks.map((task, i) => ({ ...task, id: ids[i]! }))), losses };
}
