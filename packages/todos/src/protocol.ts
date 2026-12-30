import { EngineError } from "@mayotray/host";
import type { List, MutationDiff, Page, Section, Snapshot, Summary, Todo, Tree } from "./types.js";

export const kitId = "mayotray.todos";
export const engineId = "mayotray.todos/1";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

type RecordValue = Record<string, unknown>;
const object = (v: unknown): v is RecordValue => v !== null && typeof v === "object" && !Array.isArray(v);
export function fields(v: unknown, required: string[], optional: string[] = []): v is RecordValue {
  return object(v) && required.every(k => Object.hasOwn(v, k)) &&
    Object.keys(v).every(k => required.includes(k) || optional.includes(k));
}

export const tx = (v: unknown) => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) < 1n << 64n;
export const id = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(v);
const rank = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9]{1,64}$/.test(v);
const text = (v: unknown) => typeof v === "string" && v.length > 0;
const exact = (v: unknown): v is string => typeof v === "string" && /^(0|-?[1-9]\d{0,18})$/.test(v) &&
  BigInt.asIntN(64, BigInt(v)) === BigInt(v);
export const count = (v: unknown, max = Number.MAX_SAFE_INTEGER): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
const array = (v: unknown, max: number, predicate: (item: unknown) => boolean) =>
  Array.isArray(v) && v.length <= max && v.every(predicate);
const metadata = (v: unknown) => object(v) && Object.keys(v).length <= 16 &&
  Object.entries(v).every(([key, value]) => id(key) && typeof value === "string");
const statuses = ["open", "in_progress", "done", "cancelled"];
const maxLists = 256, maxSections = 1024, maxTodos = 8192, maxEdits = 256;

export function list(v: unknown): v is List {
  return fields(v, ["id", "name", "archived"], ["metadata"]) && id(v.id) && text(v.name) &&
    typeof v.archived === "boolean" && (!Object.hasOwn(v, "metadata") || metadata(v.metadata));
}
export function section(v: unknown): v is Section {
  return fields(v, ["id", "listId", "name", "rank"]) && id(v.id) && id(v.listId) && text(v.name) && rank(v.rank);
}
function recurrence(v: unknown) {
  return fields(v, ["kind", "interval", "mode"], ["untilMs", "remainingCount", "anchorDay", "anchorMonth"]) &&
    ["daily", "weekly", "monthly", "yearly", "interval_ms"].some(kind => kind === v.kind) &&
    exact(v.interval) && BigInt(v.interval) > 0n && (v.mode === "from_due" || v.mode === "from_completion") &&
    (!Object.hasOwn(v, "untilMs") || exact(v.untilMs)) &&
    (!Object.hasOwn(v, "remainingCount") || count(v.remainingCount, 1_000_000_000)) &&
    (!Object.hasOwn(v, "anchorDay") || count(v.anchorDay, 31) && v.anchorDay > 0) &&
    (!Object.hasOwn(v, "anchorMonth") || count(v.anchorMonth, 12) && v.anchorMonth > 0);
}
const ids = ["sectionId", "parentId", "assignee", "recurringFromId"];
const times = ["dueAtMs", "scheduledAtMs", "completedAtMs"];
export function todo(v: unknown): v is Todo {
  if (!fields(v, ["id", "listId", "title", "status", "priority", "rank", "labels", "checklist"],
    [...ids, ...times, "notes", "metadata", "recurrence", "externalRefs"])) return false;
  const seen = new Set<unknown>();
  return id(v.id) && id(v.listId) && text(v.title) && rank(v.rank) && count(v.priority, 4) &&
    statuses.some(status => status === v.status) && (v.status === "done") === Object.hasOwn(v, "completedAtMs") &&
    ids.every(key => !Object.hasOwn(v, key) || id(v[key])) && times.every(key => !Object.hasOwn(v, key) || exact(v[key])) &&
    (!Object.hasOwn(v, "notes") || typeof v.notes === "string") &&
    (!Object.hasOwn(v, "metadata") || metadata(v.metadata)) &&
    (!Object.hasOwn(v, "recurrence") || recurrence(v.recurrence)) &&
    (!Object.hasOwn(v, "externalRefs") || array(v.externalRefs, 32, ref =>
      fields(ref, ["kind", "id"]) && id(ref.kind) && text(ref.id))) &&
    array(v.labels, 32, text) && array(v.checklist, 128, item => {
      if (!fields(item, ["id", "text", "done"]) || !id(item.id) || seen.has(item.id)) return false;
      seen.add(item.id);
      return text(item.text) && typeof item.done === "boolean";
    });
}

export function meta(v: unknown): v is Pick<Snapshot, "tx" | "schema" | "engine"> {
  return fields(v, ["engine", "schema", "tx"]) && v.engine === engineId && v.schema === 1 && tx(v.tx);
}
function sorted<T extends { id: string }>(rows: unknown, max: number, valid: (row: unknown) => row is T) {
  return Array.isArray(rows) && rows.length <= max && rows.every((row, i) =>
    valid(row) && (i === 0 || row.id > rows[i - 1].id));
}
export function snapshot(v: unknown): v is Snapshot {
  if (!fields(v, ["engine", "schema", "tx", "lists", "sections", "todos"])) return false;
  const { lists, sections, todos, ...header } = v;
  return meta(header) && sorted(lists, maxLists, list) && sorted(sections, maxSections, section) && sorted(todos, maxTodos, todo);
}
export function page(v: unknown): v is Page {
  return fields(v, ["items"], ["nextCursor"]) && array(v.items, 500, todo) &&
    (!Object.hasOwn(v, "nextCursor") || id(v.nextCursor) && Array.isArray(v.items) && v.items.at(-1)?.id === v.nextCursor);
}
export function tree(v: unknown): v is Tree {
  return fields(v, ["nodes"]) && array(v.nodes, maxTodos, n =>
    fields(n, ["todo", "depth", "subtaskTotal", "subtaskDone", "checklistTotal", "checklistDone"]) &&
    todo(n.todo) && count(n.depth, 32) && count(n.subtaskTotal, maxTodos - 1) && count(n.subtaskDone, n.subtaskTotal) &&
    count(n.checklistTotal, maxTodos * 128) && count(n.checklistDone, n.checklistTotal));
}
function grouped(v: unknown, total: number) {
  if (!object(v)) return false;
  const values = Object.values(v);
  return values.every(n => count(n, total)) && values.reduce<number>((n, item) => n + Number(item), 0) === total;
}
export function summary(v: unknown): v is Summary {
  return fields(v, ["total", "overdue", "byStatus", "byPriority", "byList", "byAssignee"]) &&
    count(v.total, maxTodos) && count(v.overdue, v.total) && fields(v.byStatus, statuses) &&
    fields(v.byPriority, ["0", "1", "2", "3", "4"]) && grouped(v.byStatus, v.total) &&
    grouped(v.byPriority, v.total) && grouped(v.byList, v.total) && grouped(v.byAssignee, v.total);
}
function changes(v: unknown, pattern: RegExp, max: number) {
  let last = "";
  return array(v, max, x => {
    if (!fields(x, ["element"]) || !fields(x.element, ["named"]) ||
        !fields(x.element.named, ["namespace", "key"]) || x.element.named.namespace !== kitId) return false;
    const key = x.element.named.key;
    if (typeof key !== "string" || key <= last || !pattern.test(key)) return false;
    last = key;
    return true;
  });
}
export function diff(v: unknown): v is MutationDiff {
  return fields(v, ["baseTx", "tx", "v", "changedInputs", "recomputedDependents"]) &&
    tx(v.baseTx) && tx(v.tx) && v.v === 1 &&
    changes(v.changedInputs, /^(list|section|todo)\/[A-Za-z0-9_.-]{1,64}$/, maxLists + maxSections + maxTodos + maxEdits) &&
    changes(v.recomputedDependents, /^(summary|tree\/[A-Za-z0-9_.-]{1,64})$/, maxLists + 1);
}
