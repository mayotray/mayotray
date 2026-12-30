import { HostError } from "@mayotray/host";
import type { List, Recurrence, Section, Snapshot, Todo } from "./types.js";

export type TodoInterchangeOptions = { partial?: boolean };
export type TodoInterchangeLoss = { location: string; detail: string };
export type TodoExportResult = { text: string; losses: TodoInterchangeLoss[] };
export type TodoImportResult = { state: Snapshot; losses: TodoInterchangeLoss[] };
export type TodoInterchangeErrorCode = "InvalidSyntax" | "InvalidSnapshot" | "LimitExceeded" | "Unsupported" | "LossyConversion";

export class TodoInterchangeError extends HostError {
  declare readonly code: TodoInterchangeErrorCode;

  constructor(code: TodoInterchangeErrorCode, readonly location: string, readonly detail: string) {
    super(code, { location, detail });
    this.name = "TodoInterchangeError";
    this.message = `${code} at ${location}: ${detail}`;
  }
}

export function requireThat(value: unknown, location: string, detail: string,
  code: TodoInterchangeErrorCode = "InvalidSyntax"): asserts value {
  if (!value) throw new TodoInterchangeError(code, location, detail);
}

export function conversion(options: TodoInterchangeOptions) {
  requireThat(options && (options.partial === undefined || typeof options.partial === "boolean"),
    "options", "partial must be boolean");
  const losses: TodoInterchangeLoss[] = [];
  return {
    losses,
    lose(location: string, detail: string) {
      requireThat(options.partial, location, detail, "LossyConversion");
      losses.push({ location, detail });
    },
  };
}

export type Loss = ReturnType<typeof conversion>["lose"];
export type Task = Omit<Todo, "rank" | "checklist">;
export const inbox = "inbox";
export const maxTasks = 8192;
export const maxLines = 262144;
const maxTextBytes = 8 * 1024 * 1024;
const encoder = new TextEncoder();
export const kinds = ["daily", "weekly", "monthly", "yearly"] as const;
export const statuses = ["open", "in_progress", "done", "cancelled"] as const;
export const ownMetadata = { created: "interchangeCreatedAtMs", uid: "interchangeVtodoUid" } as const;

export function bounded(size: number, max: number, at: string, label: string) {
  requireThat(size <= max, at, `${label} exceeds ${max}`, "LimitExceeded");
}

export function validText(value: string, at: string, max: number, allowEmpty = false) {
  requireThat(typeof value === "string", at, "expected text");
  bounded(value.length, max, at, "text bytes");
  requireThat(value.isWellFormed() && (allowEmpty || value.trim().length), at, "expected nonblank, well-formed text");
  bounded(encoder.encode(value).length, max, at, "text bytes");
  return value;
}

export function readLines(input: string) {
  const text = validText(input, "document", maxTextBytes, true);
  requireThat(!/\r(?!\n)|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(text),
    "document", "bare CR or control character");
  const lines = text.replace(/^\uFEFF/u, "").split(/\r?\n/u, maxLines + 1);
  bounded(lines.length, maxLines, "document", "lines");
  return lines;
}

export function writer(separator: string) {
  let bytes = 0;
  const lines: string[] = [];
  return {
    push(text: string) {
      bytes += encoder.encode(text).length + separator.length;
      bounded(bytes, maxTextBytes, "document", "output bytes");
      lines.push(text);
    },
    text: () => lines.length ? lines.join(separator) + separator : "",
  };
}

export function isId(value: string) {
  return typeof value === "string" && /^[A-Za-z0-9_.-]{1,64}$/u.test(value);
}

export function id(value: string, at: string) {
  requireThat(isId(value), at, "invalid todos identifier");
  return value;
}

export function exact(value: string, at: string) {
  requireThat(typeof value === "string" && /^(?:0|-?[1-9][0-9]{0,18})$/u.test(value), at, "expected decimal i64");
  const n = BigInt(value);
  requireThat(BigInt.asIntN(64, n) === n, at, "decimal i64 overflow");
  return n;
}

export function unsigned(value: string, max: number, at: string, min = 0) {
  requireThat(/^[0-9]{1,10}$/u.test(value), at, "expected unsigned decimal integer");
  const n = BigInt(value);
  requireThat(n >= BigInt(min) && n <= BigInt(max), at, "integer out of range");
  return Number(n);
}

export function instantIso(value: string, at: string) {
  const ms = exact(value, at);
  requireThat(ms >= -62135596800000n && ms <= 253402300799999n, at, "date outside years 0001–9999", "Unsupported");
  return new Date(Number(ms)).toISOString();
}

export function parseIso(value: string, at: string, time = false) {
  const supplied = time ? value : `${value}T00:00:00.000Z`;
  requireThat(/^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u.test(supplied),
    at, "expected UTC date or timestamp");
  const ms = Date.parse(supplied);
  requireThat(Number.isSafeInteger(ms) && new Date(ms).toISOString() === supplied, at, "invalid calendar date or time");
  return BigInt(ms).toString();
}

export function calendarAnchors(rule: Recurrence, due: string, at: string) {
  if (rule.kind !== "monthly" && rule.kind !== "yearly") return rule;
  const iso = instantIso(due, at);
  return {
    ...rule,
    anchorDay: rule.anchorDay ?? Number(iso.slice(8, 10)),
    anchorMonth: rule.anchorMonth ?? Number(iso.slice(5, 7)),
  };
}

export function aliases(values: readonly (string | undefined)[], prefix: string) {
  const used = new Set(values.filter((value): value is string => value !== undefined && isId(value)));
  let sequence = 0;
  return values.map(value => {
    if (value !== undefined && isId(value)) return value;
    let generated: string;
    do generated = `${prefix}-${++sequence}`; while (used.has(generated));
    used.add(generated);
    return generated;
  });
}

function taskFields(task: Task, at: string) {
  id(task.id, at);
  id(task.listId, at);
  if (task.sectionId !== undefined) id(task.sectionId, at);
  if (task.parentId !== undefined) id(task.parentId, at);
  if (task.assignee !== undefined) id(task.assignee, at);
  validText(task.title, `${at}/title`, 512);
  if (task.notes !== undefined) validText(task.notes, `${at}/notes`, 8192, true);
  requireThat(Array.isArray(task.labels), at, "invalid labels");
  bounded(task.labels.length, 32, at, "labels");
  for (const label of task.labels) validText(label, `${at}/labels`, 128);
  requireThat(statuses.includes(task.status) && Number.isInteger(task.priority) && task.priority >= 0 && task.priority <= 4 &&
    (task.status === "done") === (task.completedAtMs !== undefined), at, "invalid status, completion date or priority");
  for (const value of [task.dueAtMs, task.scheduledAtMs, task.completedAtMs]) {
    if (value !== undefined) exact(value, at);
  }
  if (task.recurrence !== undefined) {
    const rule = task.recurrence;
    requireThat(rule && (kinds.some(kind => kind === rule.kind) || rule.kind === "interval_ms") &&
      exact(rule.interval, at) > 0n && (rule.mode === "from_completion" ||
        rule.mode === "from_due" && task.dueAtMs !== undefined), at, "invalid recurrence");
    for (const [n, min, max] of [[rule.remainingCount, 0, 1_000_000_000], [rule.anchorDay, 1, 31], [rule.anchorMonth, 1, 12]] as const) {
      requireThat(n === undefined || Number.isInteger(n) && n >= min && n <= max, at, "invalid recurrence bound");
    }
    if (rule.untilMs !== undefined) exact(rule.untilMs, at);
  }
}

function sortById<T extends { id: string }>(rows: T[]) {
  return rows.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function checkParents(tasks: readonly Task[]) {
  const indexed = new Map<string, Task>();
  for (const task of tasks) {
    requireThat(!indexed.has(task.id), task.id, "duplicate task ID");
    indexed.set(task.id, task);
  }
  for (const task of tasks) {
    const chain = new Set([task.id]);
    let current = task;
    while (current.parentId !== undefined) {
      const parent = indexed.get(current.parentId);
      requireThat(parent && parent.listId === task.listId, task.id, "missing or cross-list parent");
      requireThat(!chain.has(parent.id), task.id, "cyclic parent relationship");
      bounded(chain.size, 32, task.id, "parent depth");
      chain.add(parent.id);
      current = parent;
    }
  }
}

export function freshSnapshot(tasks: Task[]): Snapshot {
  bounded(tasks.length, maxTasks, "document", "tasks");
  const lists = new Map<string, List>();
  const sections = new Map<string, Section>();
  const rank = (i: number) => (i + 1).toString(36).padStart(4, "0");
  const todos = tasks.map((task, i) => {
    taskFields(task, task.id);
    if (!lists.has(task.listId)) {
      bounded(lists.size + 1, 256, task.id, "lists");
      lists.set(task.listId, { id: task.listId, name: task.listId, archived: false });
    }
    if (task.sectionId !== undefined) {
      const section = sections.get(task.sectionId);
      requireThat(!section || section.listId === task.listId, task.id, "section ID used in two lists");
      if (!section) {
        bounded(sections.size + 1, 1024, task.id, "sections");
        sections.set(task.sectionId, { id: task.sectionId, name: task.sectionId, listId: task.listId, rank: rank(i) });
      }
    }
    return { ...task, rank: rank(i), checklist: [] };
  });
  checkParents(tasks);
  const state: Snapshot = { engine: "mayotray.todos/1", schema: 1, tx: "0",
    lists: sortById([...lists.values()]), sections: sortById([...sections.values()]), todos: sortById(todos) };
  bounded(encoder.encode(JSON.stringify(state)).length, 4 * 1024 * 1024, "document", "snapshot bytes");
  return state;
}

export function exportTasks(state: Snapshot, lose: Loss, metadata: readonly string[]): Todo[] {
  const validArrays: boolean = Array.isArray(state?.todos) && Array.isArray(state?.lists) && Array.isArray(state?.sections);
  requireThat(state?.engine === "mayotray.todos/1" && state.schema === 1 && validArrays,
    "snapshot", "expected a todos v1 snapshot", "InvalidSnapshot");
  bounded(state.todos.length, maxTasks, "snapshot", "tasks");
  bounded(state.lists.length, 256, "snapshot", "lists");
  bounded(state.sections.length, 1024, "snapshot", "sections");
  const lists = new Map<string, List>();
  const sections = new Map<string, Section>();
  for (const list of state.lists) {
    requireThat(list && typeof list === "object", "lists", "expected list record", "InvalidSnapshot");
    id(list.id, "lists");
    requireThat(!lists.has(list.id), list.id, "duplicate list ID", "InvalidSnapshot");
    lists.set(list.id, list);
  }
  for (const section of state.sections) {
    requireThat(section && typeof section === "object" && /^[A-Za-z0-9]{1,64}$/u.test(section.rank),
      "sections", "expected section record and rank", "InvalidSnapshot");
    id(section.id, "sections");
    requireThat(lists.has(section.listId) && !sections.has(section.id), section.id, "invalid section reference", "InvalidSnapshot");
    sections.set(section.id, section);
  }
  const usedLists = new Set<string>();
  const usedSections = new Set<string>();
  for (const task of state.todos) {
    requireThat(task && typeof task === "object" && /^[A-Za-z0-9]{1,64}$/u.test(task.rank) && Array.isArray(task.checklist),
      "todos", "expected task record, rank and checklist", "InvalidSnapshot");
    const at = `todo/${task.id}`;
    taskFields(task, at);
    requireThat(lists.has(task.listId) && (task.sectionId === undefined || sections.get(task.sectionId)?.listId === task.listId),
      at, "invalid list or section reference", "InvalidSnapshot");
    usedLists.add(task.listId);
    if (task.sectionId !== undefined) usedSections.add(task.sectionId);
    if (task.checklist.length) lose(at, "checklist is not represented");
    if (task.externalRefs?.length) lose(at, "external references are not represented");
    if (task.recurringFromId !== undefined) lose(at, "recurrence provenance is not represented");
    for (const key of Object.keys(task.metadata ?? {})) {
      if (!metadata.includes(key)) lose(`${at}/metadata/${key}`, "metadata field is not represented");
    }
  }
  checkParents(state.todos);
  for (const list of lists.values()) {
    if (!usedLists.has(list.id)) lose(`list/${list.id}`, "empty list is not represented");
    else if (list.name !== list.id || list.archived || list.metadata) lose(`list/${list.id}`, "list display fields are not represented");
  }
  for (const section of sections.values()) {
    if (!usedSections.has(section.id)) lose(`section/${section.id}`, "empty section is not represented");
    else if (section.name !== section.id) lose(`section/${section.id}`, "section display name is not represented");
  }
  const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return [...state.todos].sort((a, b) => order(a.listId, b.listId) ||
    order(sections.get(a.sectionId ?? "")?.rank ?? "", sections.get(b.sectionId ?? "")?.rank ?? "") ||
    order(a.sectionId ?? "", b.sectionId ?? "") || order(a.rank, b.rank) || order(a.id, b.id));
}
