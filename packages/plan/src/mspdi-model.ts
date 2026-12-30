import { calendar, fields, id, metadata, resource, task } from "./protocol.js";
import type { CalendarInput, Dependency, Resource, Task, TaskInput, WorkDate } from "./types.js";
import { check, limit, PlanInterchangeError, text } from "./mspdi-xml.js";

export type PlanInterchangeOptions = { partial?: boolean };
export type PlanInterchangeLoss = { location: string; detail: string };
export type MspdiBaseline = { number: number; start?: string; finish?: string; durationHours?: number };
export type MspdiTask = TaskInput & {
  uid?: number;
  rowId?: number;
  name?: string;
  wbs?: string;
  outlineNumber?: string;
  outlineLevel?: number;
  summary?: boolean;
  milestone?: boolean;
  start?: string;
  finish?: string;
  notes?: string;
  baselines?: readonly MspdiBaseline[];
};
export type MspdiProject = {
  name?: string;
  saveVersion?: number;
  currencyCode?: string;
  calendar: CalendarInput;
  tasks: readonly MspdiTask[];
  resources?: readonly Resource[];
};
export type MspdiImportResult = {
  project: MspdiProject;
  edits: { op: "upsertTask"; task: Task }[];
  losses: PlanInterchangeLoss[];
};
export type MspdiExportResult = { xml: string; losses: PlanInterchangeLoss[] };
export type Lose = (location: string, detail: string) => void;

export const linkTypes = ["FF", "FS", "SF", "SS"] as const;
export const constraintTypes = { ASAP: 0, MSO: 2, MFO: 3, SNET: 4, FNLT: 7 };
export const idField = "188743731";
export const idAlias = "mayotray.plan.id";
export const maxId = 0x7fff_ffff;
const weekdays = ["mo", "tu", "we", "th", "fr"] as const;

export function convert<T>(options: PlanInterchangeOptions, run: (lose: Lose) => T) {
  try {
    check(fields(options, [], ["partial"]) && (options.partial === undefined || typeof options.partial === "boolean"),
      "options", "expected an optional boolean partial flag", "InvalidOptions");
    const losses: PlanInterchangeLoss[] = [];
    const partial = Object.hasOwn(options, "partial") && options.partial === true;
    const result = run((location, detail) => {
      check(partial, location, detail, "LossyConversion");
      limit(losses.length < 8192, "losses");
      losses.push({ location, detail });
    });
    return { ...result, losses };
  } catch (error) {
    if (error instanceof PlanInterchangeError) throw error;
    throw new PlanInterchangeError("InvalidProject", "Project", "invalid interchange input");
  }
}

export function integer(value: number, location: string, max = maxId, min = 0) {
  check(Number.isSafeInteger(value) && !Object.is(value, -0) && value >= min && value <= max, location, "integer out of range");
  return value;
}

export function dateTime(value: string, location: string) {
  check(typeof value === "string" && /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value),
    location, "expected local YYYY-MM-DDThh:mm:ss");
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  check(year > 0 && day > 0 && day <= days[month - 1]!, location, "invalid Gregorian date");
  return { date: { year, month, day }, hour: Number(value.slice(11, 13)) };
}

export function workDate(value: string, location: string) {
  const result = dateTime(value, location);
  check(value.endsWith(":00:00"), location, "expected a whole hour", "Inexact");
  return result;
}

export function stamp({ date, hour }: WorkDate) {
  const pad = (n: number) => String(n).padStart(2, "0");
  const result = `${String(date.year).padStart(4, "0")}-${pad(date.month)}-${pad(date.day)}T${pad(hour)}:00:00`;
  dateTime(result, "WorkDate");
  return result;
}

function interval(value: { start?: string; finish?: string }, at: string) {
  if (value.start !== undefined) dateTime(value.start, `${at}/Start`);
  if (value.finish !== undefined) dateTime(value.finish, `${at}/Finish`);
  check(!value.start || !value.finish || value.finish >= value.start, at, "finish precedes start");
}

function list(items: readonly unknown[], at: string, max: number) {
  check(Array.isArray(items), at, "expected array");
  limit(items.length <= max, at);
  for (let i = 0; i < items.length; i++) check(Object.hasOwn(items, i), at, "sparse array");
}

function nativeTask(input: MspdiTask, at: string, lose: Lose): Task {
  const { uid, rowId, name, wbs, outlineNumber, outlineLevel, summary, milestone, start, finish, notes, baselines,
    dependencies, ...native } = input;
  if (name !== undefined) text(name, `${at}/Name`, 512);
  if (notes !== undefined) text(notes, `${at}/Notes`);
  if (wbs !== undefined) text(wbs, `${at}/WBS`);
  if (outlineNumber !== undefined) text(outlineNumber, `${at}/OutlineNumber`, 512);
  interval(input, at);
  if (baselines !== undefined) {
    list(baselines, `${at}/Baseline`, 11);
    const seen = new Set<number>();
    for (const item of baselines) {
      check(fields(item, ["number"], ["start", "finish", "durationHours"]) && !seen.has(item.number),
        at, "invalid or duplicate baseline");
      seen.add(integer(item.number, `${at}/Baseline/Number`, 10));
      interval(item, `${at}/Baseline`);
      if (item.durationHours !== undefined) integer(item.durationHours, `${at}/Baseline/Duration`, 2048 * 23);
    }
  }
  if (dependencies !== undefined) list(dependencies, `${at}/PredecessorLink`, 8192);
  if (input.assignments !== undefined) list(input.assignments, `${at}/assignments`, 2048);
  const links: Dependency[] = [];
  for (const link of dependencies ?? []) {
    check(fields(link, ["from", "kind"], ["lag"]), at, "invalid dependency");
    links.push({ lag: 0, ...link });
  }
  const result = { durationDays: 0, durationHours: 0, progress: 0, delayHours: 0, ...native,
    ...(links.length && { dependencies: links }) };
  check(task(result), at, "invalid task");
  if (result.actualStart) stamp(result.actualStart);
  if (result.actualFinish) stamp(result.actualFinish);
  if (result.constraint?.at) stamp(result.constraint.at);
  if (result.assignments?.length) lose(`${at}/assignments`, "resource assignments omitted");
  if (result.delayHours) lose(`${at}/delayHours`, "task delay omitted");
  return result;
}

function checkGraph(tasks: readonly Task[]) {
  const remaining = new Map(tasks.map(t => [t.id, t.dependencies?.length ?? 0]));
  const outgoing = new Map<string, string[]>();
  const ready: string[] = [];
  for (const item of tasks) {
    if (!item.dependencies?.length) ready.push(item.id);
    const seen = new Set<string>();
    for (const { from, kind } of item.dependencies ?? []) {
      const key = `${from}:${kind}`;
      check(remaining.has(from) && !seen.has(key), `Task/${item.id}`, "missing, summary or duplicate predecessor");
      seen.add(key);
      const next = outgoing.get(from) ?? [];
      next.push(item.id);
      outgoing.set(from, next);
    }
  }
  for (const current of ready) {
    for (const next of outgoing.get(current) ?? []) {
      const count = remaining.get(next)! - 1;
      remaining.set(next, count);
      if (count === 0) ready.push(next);
    }
  }
  check(ready.length === tasks.length, "Tasks", "dependency cycle");
}

function identifiers(tasks: readonly MspdiTask[], field: "uid" | "rowId") {
  const firstRow = tasks[0]?.uid === 0 ? 0 : 1;
  const used = new Set<number>();
  const numbers = tasks.map((item, index) => {
    const value = item[field];
    if (value === undefined) return;
    const at = `Tasks/Task[${index + 1}]/${field === "uid" ? "UID" : "ID"}`;
    check(!used.has(integer(value, at)), at, "duplicate identifier");
    used.add(value);
    return value;
  });
  for (const [index, item] of tasks.entries()) {
    if (numbers[index] !== undefined) continue;
    const preferred = field === "rowId" ? index + firstRow :
      /^[1-9]\d{0,9}$/.test(item.id) ? Number(item.id) : undefined;
    if (preferred !== undefined && preferred <= maxId && !used.has(preferred)) {
      numbers[index] = preferred;
      used.add(preferred);
    }
  }
  let next = 1;
  return numbers.map(n => {
    if (n !== undefined) return n;
    while (used.has(next)) next++;
    return next++;
  });
}

export function normalize(project: MspdiProject, lose: Lose) {
  check(fields(project, ["calendar", "tasks"], ["resources", "saveVersion", "name", "currencyCode",
    "ctx", "engine", "schema", "tx"]), "Project", "invalid project fields");
  const { calendar: input, tasks, resources, saveVersion: version, name, currencyCode: currency, ...meta } = project;
  check(!Object.keys(meta).length || metadata(meta), "Project", "invalid snapshot metadata");
  if (name !== undefined) text(name, "Name", 255);
  const saveVersion = version === undefined ? 14 : integer(version, "SaveVersion");
  const currencyCode = currency === undefined ? "USD" : currency;
  check(typeof currencyCode === "string" && /^[A-Z]{3}$/.test(currencyCode), "CurrencyCode", "expected three letters");
  const work = { startHour: 9, hoursPerDay: 8, workweek: weekdays, ...input };
  list(work.workweek, "workweek", 7);
  if (work.holidaySets !== undefined) {
    list(work.holidaySets, "holidaySets", 16);
    for (const set of work.holidaySets) list(set.dates, "holidays", 512);
  }
  check(calendar(work) && work.start.year >= 1 && work.start.year <= 9900, "calendar", "invalid plan calendar");
  const start = stamp({ date: work.start, hour: work.startHour });
  if (work.workweek.join() !== weekdays.join()) lose("calendar/workweek", "replaced by Monday to Friday");
  if (work.holidaySets?.length) lose("calendar/holidaySets", "holiday sets omitted");
  if (work.tzif) lose("calendar/tzif", "time zone rules omitted; dates are local");
  if (resources !== undefined) {
    list(resources, "resources", 128);
    check(resources.every(resource), "resources", "invalid resources");
    if (resources.length) lose("resources", "resource definitions omitted");
  }
  list(tasks, "Tasks", 1024);
  const taskUids = identifiers(tasks, "uid");
  const rowIds = identifiers(tasks, "rowId");
  const uids = new Map<string, number>();
  let edges = 0;
  let previous = 0;
  const edits: MspdiImportResult["edits"] = [];
  const rows = tasks.map((item, index) => {
    const at = `Tasks/Task[${index + 1}]`;
    check(item && id(item.id) && !uids.has(item.id), at, "invalid or duplicate task identifier");
    edges += item.dependencies?.length ?? 0;
    limit(edges <= 8192, "PredecessorLink");
    const native = nativeTask(item, at, lose);
    const uid = taskUids[index]!;
    const rowId = rowIds[index]!;
    uids.set(native.id, uid);
    const level = item.outlineLevel === undefined ? (uid === 0 ? 0 : 1) : integer(item.outlineLevel, `${at}/OutlineLevel`);
    check(level <= previous + 1 && (uid === 0 ? level === 0 && index === 0 : level > 0), at, "invalid outline hierarchy");
    previous = level;
    const summary = level === 0 || (tasks[index + 1]?.outlineLevel ?? 1) > level;
    check(item.summary === undefined || item.summary === summary, at, "summary disagrees with outline hierarchy");
    const hours = native.durationDays * work.hoursPerDay + native.durationHours;
    limit(hours <= 2048 * work.hoursPerDay, `${at}/Duration`);
    const milestone = item.milestone === undefined ? !summary && hours === 0 : item.milestone;
    check(typeof milestone === "boolean", at, "invalid milestone flag");
    if (!summary && milestone !== (hours === 0)) lose(`${at}/Milestone`, "plan derives milestone status from zero duration");
    if (summary) {
      check(!native.dependencies?.length, at, "cannot schedule dependencies on a summary row");
    } else edits.push({ op: "upsertTask", task: native });
    return { item, native, hours, milestone, summary, level, uid, rowId };
  });
  checkGraph(edits.map(edit => edit.task));
  return { edits, rows, start, work, uids, saveVersion, currencyCode };
}
