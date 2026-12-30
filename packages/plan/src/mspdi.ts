import type { Constraint, Dependency, Snapshot } from "./types.js";
import {
  constraintTypes, convert, idAlias, idField, integer, linkTypes, maxId, normalize, stamp, workDate,
  type Lose, type MspdiBaseline, type MspdiExportResult, type MspdiImportResult, type MspdiProject,
  type MspdiTask, type PlanInterchangeOptions,
} from "./mspdi-model.js";
import { check, limit, namespace, parseXml, tag, writer, type Element } from "./mspdi-xml.js";

export { PlanInterchangeError, type PlanInterchangeErrorCode } from "./mspdi-xml.js";
export type {
  MspdiBaseline, MspdiExportResult, MspdiImportResult, MspdiProject, MspdiTask, PlanInterchangeLoss, PlanInterchangeOptions,
} from "./mspdi-model.js";

function group(parent: Element, at: string, lose: Lose, single: string[], repeated: string[] = []) {
  check(!/[^ \t\n\r]/.test(parent.text), at, "unexpected mixed content");
  const entries = new Map<string, Element[]>();
  for (const child of parent.children) {
    const key = child.name;
    if (!single.includes(key) && !repeated.includes(key)) {
      lose(`${at}/${key}`, "unsupported element omitted");
      continue;
    }
    const items = entries.get(key) ?? [];
    check(!items.length || repeated.includes(key), `${at}/${key}`, "duplicate element");
    items.push(child);
    entries.set(key, items);
  }
  const one = (name: string) => entries.get(name)?.[0];
  function value(name: string) {
    const element = one(name);
    if (!element) return undefined;
    check(!element.children.length, `${at}/${name}`, "expected scalar");
    return element.text;
  }
  function required(name: string) {
    const result = value(name);
    check(result !== undefined, `${at}/${name}`, "missing element");
    return result;
  }
  return { one, value, required, many: (name: string) => entries.get(name) ?? [] };
}

type Group = ReturnType<typeof group>;

function number(raw: string, at: string, max = maxId, min = 0) {
  check(/^\d{1,13}$/.test(raw), at, "expected decimal integer");
  return integer(Number(raw), at, max, min);
}

function flag(value: string, at: string) {
  check(["true", "false", "0", "1"].includes(value), at, "expected boolean");
  return value === "1" || value === "true";
}

function hours(units: bigint, scale: bigint, at: string) {
  check(units % scale === 0n, at, "not a whole number of working hours", "Inexact");
  return integer(Number(units / scale), at, maxId, -0x8000_0000);
}

function duration(raw: string, at: string) {
  const m = /^PT(?:(\d{1,10})H)?(?:(\d{1,10})M)?(?:(\d{1,10})(?:\.0{1,9})?S)?$/.exec(raw);
  check(m && (m[1] || m[2] || m[3]), at, "invalid PT duration");
  return hours(BigInt(m[1] ?? 0) * 3600n + BigInt(m[2] ?? 0) * 60n + BigInt(m[3] ?? 0), 3600n, at);
}

function workingFormat(value: string | undefined, at: string) {
  check(value === undefined || ["3", "5", "7", "9", "11"].includes(value), at, "expected working-time units");
}

function predecessor(element: Element, at: string, lose: Lose): Dependency {
  const link = group(element, at, lose, ["PredecessorUID", "Type", "CrossProject", "LinkLag", "LagFormat"]);
  check(!flag(link.value("CrossProject") ?? "0", at) && !element.children.some(c => c.name === "CrossProjectName"),
    at, "external predecessor");
  const from = String(number(link.required("PredecessorUID"), `${at}/PredecessorUID`));
  const kind = linkTypes[number(link.value("Type") ?? "1", `${at}/Type`, 3)]!;
  workingFormat(link.value("LagFormat"), `${at}/LagFormat`);
  const raw = link.value("LinkLag") ?? "0";
  check(/^-?\d{1,13}$/.test(raw), `${at}/LinkLag`, "invalid lag");
  return { from, kind, lag: hours(BigInt(raw), 600n, `${at}/LinkLag`) };
}

function constraint(row: Group, at: string): Constraint | undefined {
  const code = row.value("ConstraintType");
  const date = row.value("ConstraintDate");
  if (code === undefined || code === "0") {
    check(date === undefined, at, "unexpected constraint date");
    return code === undefined ? undefined : { kind: "ASAP" };
  }
  const kind = (["MSO", "MFO", "SNET", "FNLT"] as const).find(k => String(constraintTypes[k]) === code);
  check(kind && date, at, "unsupported constraint or missing date");
  return { kind, at: workDate(date, `${at}/ConstraintDate`) };
}

function hasIdField(container: Element | undefined, lose: Lose) {
  if (!container) return false;
  const at = "Project/ExtendedAttributes";
  let found = false;
  for (const child of group(container, at, lose, [], ["ExtendedAttribute"]).many("ExtendedAttribute")) {
    const row = group(child, at, lose, ["FieldID", "FieldName", "Alias"]);
    if (row.value("FieldID") !== idField || row.value("Alias") !== idAlias || row.value("FieldName") !== "Text1") {
      lose(at, "unsupported custom field omitted");
    } else {
      check(!found, at, "duplicate task identifier definition");
      found = true;
    }
  }
  return found;
}

function taskId(row: Group, uid: number, hasIds: boolean, at: string, lose: Lose) {
  let result: string | undefined;
  for (const element of row.many("ExtendedAttribute")) {
    const field = group(element, `${at}/ExtendedAttribute`, lose, ["FieldID", "Value"]);
    if (!hasIds || field.value("FieldID") !== idField) {
      lose(`${at}/ExtendedAttribute`, "unsupported task field omitted");
    } else {
      check(result === undefined, at, "duplicate task identifier");
      result = field.required("Value");
    }
  }
  return result ?? String(uid);
}

function readBaseline(element: Element, at: string, lose: Lose) {
  const row = group(element, at, lose, ["Number", "Start", "Finish", "Duration", "DurationFormat"]);
  const baseline: MspdiBaseline = { number: number(row.required("Number"), `${at}/Number`, 10) };
  const start = row.value("Start");
  const finish = row.value("Finish");
  const raw = row.value("Duration");
  workingFormat(row.value("DurationFormat"), `${at}/DurationFormat`);
  if (start !== undefined) baseline.start = start;
  if (finish !== undefined) baseline.finish = finish;
  if (raw !== undefined) baseline.durationHours = duration(raw, `${at}/Duration`);
  return baseline;
}

function readTask(element: Element, index: number, hasIds: boolean, lose: Lose) {
  const at = `Tasks/Task[${index + 1}]`;
  const row = group(element, at, lose, ["UID", "ID", "Name", "WBS", "OutlineNumber", "OutlineLevel", "Start",
    "Finish", "Duration", "DurationFormat", "Milestone", "Summary", "PercentComplete", "ActualStart",
    "ActualFinish", "ConstraintType", "ConstraintDate", "Notes"], ["PredecessorLink", "ExtendedAttribute", "Baseline"]);
  const uid = number(row.required("UID"), `${at}/UID`);
  const level = number(row.value("OutlineLevel") ?? (uid === 0 ? "0" : "1"), `${at}/OutlineLevel`);
  const summary = row.value("Summary");
  const milestone = row.value("Milestone");
  const raw = row.value("Duration");
  workingFormat(row.value("DurationFormat"), `${at}/DurationFormat`);
  const item: MspdiTask = {
    id: taskId(row, uid, hasIds, at, lose), uid,
    outlineLevel: level, progress: number(row.value("PercentComplete") ?? "0", `${at}/PercentComplete`, 100),
  };
  const rowId = row.value("ID");
  if (rowId !== undefined) item.rowId = number(rowId, `${at}/ID`);
  if (raw !== undefined) item.durationHours = duration(raw, `${at}/Duration`);
  if (summary !== undefined) item.summary = flag(summary, `${at}/Summary`);
  if (milestone !== undefined) item.milestone = flag(milestone, `${at}/Milestone`);
  for (const [field, name] of [["name", "Name"], ["notes", "Notes"], ["wbs", "WBS"],
    ["outlineNumber", "OutlineNumber"], ["start", "Start"], ["finish", "Finish"]] as const) {
    const value = row.value(name);
    if (value !== undefined) item[field] = value;
  }
  item.name ??= item.id;
  const actualStart = row.value("ActualStart");
  const actualFinish = row.value("ActualFinish");
  if (actualStart !== undefined) item.actualStart = workDate(actualStart, `${at}/ActualStart`);
  if (actualFinish !== undefined) item.actualFinish = workDate(actualFinish, `${at}/ActualFinish`);
  const rule = constraint(row, at);
  if (rule) item.constraint = rule;
  const links = row.many("PredecessorLink");
  if (links.length) item.dependencies = links.map((e, i) => predecessor(e, `${at}/PredecessorLink[${i + 1}]`, lose));
  const baselines = row.many("Baseline");
  if (baselines.length) item.baselines = baselines.map((e, i) => readBaseline(e, `${at}/Baseline[${i + 1}]`, lose));
  return item;
}

export function importMspdi(input: string, options: PlanInterchangeOptions = {}): MspdiImportResult {
  return convert(options, lose => {
    const root = parseXml(input);
    check(root.name === "Project", "Project", "expected Project root");
    const header = group(root, "Project", lose, ["SaveVersion", "Name", "StartDate", "CurrencyCode",
      "MinutesPerDay", "ExtendedAttributes", "Tasks"]);
    const { date: start, hour: startHour } = workDate(header.required("StartDate"), "Project/StartDate");
    const minutes = number(header.value("MinutesPerDay") ?? "480", "MinutesPerDay", 1380, 60);
    const hoursPerDay = hours(BigInt(minutes), 60n, "MinutesPerDay");
    const container = header.one("Tasks");
    check(container, "Tasks", "expected Tasks");
    const rows = group(container, "Tasks", lose, [], ["Task"]).many("Task");
    limit(rows.length <= 1024, "Tasks");
    const hasIds = hasIdField(header.one("ExtendedAttributes"), lose);
    const tasks = rows.map((e, i) => readTask(e, i, hasIds, lose));
    const ids = new Map(tasks.map(item => [String(item.uid), item.id]));
    for (const item of tasks) {
      if (item.dependencies) item.dependencies = item.dependencies.map(link => {
        const from = ids.get(link.from);
        check(from, `Task/${item.uid}`, "unknown predecessor UID");
        return { ...link, from };
      });
    }
    const project: MspdiProject = {
      name: header.value("Name") ?? "", saveVersion: number(header.value("SaveVersion") ?? "14", "SaveVersion"),
      currencyCode: header.value("CurrencyCode") ?? "USD", calendar: { start, startHour, hoursPerDay }, tasks,
    };
    const { edits, rows: normalized } = normalize(project, lose);
    for (const { item, summary, milestone, rowId, hours } of normalized) {
      check(summary || item.durationHours !== undefined || item.milestone, `Task/${item.uid}`, "missing task duration");
      item.rowId = rowId;
      item.durationHours = hours;
      item.summary = summary;
      item.milestone = milestone;
    }
    return { project, edits };
  });
}

function emitBaseline(baseline: MspdiBaseline) {
  const { number, start, finish, durationHours } = baseline;
  return "<Baseline>" + tag("Number", number) + tag("Start", start) + tag("Finish", finish) +
    tag("Duration", durationHours === undefined ? undefined : `PT${durationHours}H0M0S`) + "</Baseline>";
}

export function exportMspdi(project: MspdiProject | Snapshot, options: PlanInterchangeOptions = {}): MspdiExportResult {
  return convert(options, lose => {
    const { start, work, rows, uids, saveVersion, currencyCode } = normalize(project, lose);
    const out = writer();
    out.push(`<?xml version="1.0" encoding="UTF-8"?>\n<Project xmlns="${namespace}">` +
      tag("SaveVersion", saveVersion) + tag("Name", "name" in project ? project.name : "") + tag("StartDate", start) +
      tag("CurrencyCode", currencyCode) + tag("MinutesPerDay", work.hoursPerDay * 60));
    if (rows.some(({ uid, native }) => String(uid) !== native.id)) {
      out.push("<ExtendedAttributes><ExtendedAttribute>" + tag("FieldID", idField) + tag("FieldName", "Text1") +
        tag("Alias", idAlias) + "</ExtendedAttribute></ExtendedAttributes>");
    }
    out.push("<Tasks>");
    for (const { item, native, uid, rowId, level, hours, milestone, summary } of rows) {
      const rule = native.constraint;
      out.push("<Task>" + tag("UID", uid) + tag("ID", rowId) + tag("Name", item.name ?? native.id) +
        tag("WBS", item.wbs) + tag("OutlineNumber", item.outlineNumber) + tag("OutlineLevel", level) +
        tag("Start", item.start) + tag("Finish", item.finish) + tag("Duration", `PT${hours}H0M0S`) +
        tag("Milestone", Number(milestone)) + tag("Summary", Number(summary)) + tag("PercentComplete", native.progress) +
        tag("ActualStart", native.actualStart && stamp(native.actualStart)) +
        tag("ActualFinish", native.actualFinish && stamp(native.actualFinish)) +
        tag("ConstraintType", rule && constraintTypes[rule.kind]) + tag("ConstraintDate", rule?.at && stamp(rule.at)) +
        tag("Notes", item.notes));
      for (const { from, kind, lag } of native.dependencies ?? []) {
        out.push("<PredecessorLink>" + tag("PredecessorUID", uids.get(from)) + tag("Type", linkTypes.indexOf(kind)) +
          tag("LinkLag", lag * 600) + tag("LagFormat", 5) + "</PredecessorLink>");
      }
      if (native.id !== String(uid)) {
        out.push("<ExtendedAttribute>" + tag("FieldID", idField) + tag("Value", native.id) + "</ExtendedAttribute>");
      }
      for (const baseline of item.baselines ?? []) out.push(emitBaseline(baseline));
      out.push("</Task>");
    }
    out.push("</Tasks></Project>");
    return { xml: out.xml() };
  });
}
