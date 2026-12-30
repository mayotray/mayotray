import {
  aliases, bounded, calendarAnchors, conversion, exact, exportTasks, freshSnapshot, inbox, instantIso, kinds, maxTasks,
  ownMetadata, parseIso, readLines, requireThat, unsigned, validText, writer,
} from "./interchange.js";
import type { Loss, Task, TodoExportResult, TodoImportResult, TodoInterchangeOptions } from "./interchange.js";
import type { Recurrence, Snapshot, Status } from "./types.js";

export { TodoInterchangeError } from "./interchange.js";
export type {
  TodoExportResult, TodoImportResult, TodoInterchangeErrorCode, TodoInterchangeLoss, TodoInterchangeOptions,
} from "./interchange.js";

export type VtodoExportOptions = TodoInterchangeOptions & { stampMs?: string };

const extension = "X-MAYOTRAY-";
const statusToWire: Record<Status, string> = {
  open: "NEEDS-ACTION", in_progress: "IN-PROCESS", done: "COMPLETED", cancelled: "CANCELLED",
};
const statusFromWire = new Map(Object.entries(statusToWire).map(([status, wire]) => [wire, status as Status]));
const wirePriority = [0, 9, 5, 3, 1] as const;
const dateProperties = ["DUE", "DTSTART", "COMPLETED", "CREATED"] as const;
const taskProperties = new Set([
  "UID", "DTSTAMP", "SUMMARY", "DESCRIPTION", "STATUS", "PRIORITY", "CATEGORIES", "RELATED-TO", "RRULE",
  "SEQUENCE", "PERCENT-COMPLETE", ...dateProperties,
  ...[...dateProperties.map(key => `${key}-MS`), "LIST", "SECTION", "ASSIGNEE", "UNTIL-MS", "ANCHOR-MONTH"]
    .map(key => extension + key),
]);

function escapeText(value: string, at: string, lose: Loss) {
  if (/\r/u.test(value)) {
    lose(at, "carriage returns normalized to line feeds");
    value = value.replace(/\r\n?/gu, "\n");
  }
  requireThat(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value), at, "unrepresentable iCalendar control", "Unsupported");
  return value.replace(/[\\,;\n]/gu, c => c === "\n" ? "\\n" : `\\${c}`);
}

function textValues(value: string, at: string, list = false) {
  const values = [""];
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === "\\") {
      const escaped = value[++i];
      requireThat(escaped !== undefined && "\\,;nN".includes(escaped), at, "invalid iCalendar TEXT escape");
      values[values.length - 1] += escaped === "n" || escaped === "N" ? "\n" : escaped;
    } else if (ch === "," && list) {
      bounded(values.length + 1, 32, at, "categories");
      values.push("");
    } else {
      requireThat(ch !== "," && ch !== ";", at, "unescaped iCalendar TEXT delimiter");
      values[values.length - 1] += ch;
    }
  }
  return values;
}

function fold(line: string) {
  let bytes = 0;
  const pieces = [""];
  for (const ch of line) {
    const code = ch.codePointAt(0)!;
    const size = code < 128 ? 1 : code < 2048 ? 2 : code < 65536 ? 3 : 4;
    if (bytes + size > 75) {
      pieces.push(" ");
      bytes = 1;
    }
    pieces[pieces.length - 1] += ch;
    bytes += size;
  }
  return pieces.join("\r\n");
}

function* unfolded(input: string) {
  const lines = readLines(input);
  let buffer = "", start = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === lines.length - 1 && line === "") break;
    if (line.startsWith(" ") || line.startsWith("\t")) {
      requireThat(buffer, `line ${i + 1}`, "orphan continuation");
      bounded(buffer.length + line.length - 1, 32768, `line ${start}`, "unfolded code units");
      buffer += line.slice(1);
    } else {
      if (buffer) yield [buffer, `line ${start}`] as const;
      requireThat(line, `line ${i + 1}`, "blank content line");
      bounded(line.length, 32768, `line ${i + 1}`, "unfolded code units");
      buffer = line;
      start = i + 1;
    }
  }
  if (buffer) yield [buffer, `line ${start}`] as const;
}

type Property = { name: string; params: Map<string, string[]>; value: string; at: string };

function property(line: string, at: string): Property {
  const nameToken = /[A-Za-z0-9-]{1,64}/uy;
  const token = () => {
    const result = nameToken.exec(line);
    requireThat(result, at, "invalid content-line name");
    return result[0].toUpperCase();
  };
  const name = token();
  const params = new Map<string, string[]>();
  let i = nameToken.lastIndex;
  while (line[i] === ";") {
    bounded(params.size + 1, 32, at, "parameters");
    nameToken.lastIndex = i + 1;
    const key = token();
    i = nameToken.lastIndex;
    requireThat(line[i++] === "=" && !params.has(key), at, "missing or duplicate parameter");
    const values: string[] = [];
    do {
      let value: string;
      if (line[i] === '"') {
        const end = line.indexOf('"', ++i);
        requireThat(end >= 0, at, "unclosed parameter quote");
        value = line.slice(i, end);
        i = end + 1;
      } else {
        const start = i;
        while (i < line.length && !';:,"'.includes(line[i]!)) i++;
        value = line.slice(start, i);
      }
      bounded(values.length + 1, 32, at, "parameter values");
      values.push(value);
      if (line[i] !== ",") break;
      i++;
    } while (i <= line.length);
    params.set(key, values);
  }
  requireThat(line[i] === ":", at, "missing property separator");
  return { name, params, value: line.slice(i + 1), at };
}

function params(prop: Property, lose: Loss, allowed: readonly string[] = []) {
  for (const [key, values] of prop.params) {
    if (!allowed.includes(key)) lose(prop.at, `${prop.name} parameter ${key} is not represented`);
    else requireThat(values.length === 1 && values[0], prop.at, `invalid ${key} parameter`);
  }
}

function asText(prop: Property, lose: Loss, list = false) {
  params(prop, lose, ["VALUE"]);
  requireThat(!prop.params.has("VALUE") || prop.params.get("VALUE")![0]!.toUpperCase() === "TEXT", prop.at, "expected TEXT");
  return textValues(prop.value, prop.at, list);
}

function formatTime(value: string, at: string) {
  return instantIso(value, at).slice(0, 19).replace(/[-:]/gu, "") + "Z";
}

function parseTime(value: string, at: string, date: boolean, utc: boolean) {
  const pattern = date ? /^([0-9]{4})([0-9]{2})([0-9]{2})$/u :
    /^([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})(Z?)$/iu;
  const m = pattern.exec(value);
  requireThat(m && (date || (m[7] !== "") === utc), at, "invalid iCalendar date or time");
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  return date ? parseIso(day, at) : parseIso(`${day}T${m[4]}:${m[5]}:${m[6]}.000Z`, at, true);
}

function readTime(prop: Property, lose: Loss, utcOnly: boolean) {
  params(prop, lose, ["VALUE", "TZID"]);
  const type = prop.params.get("VALUE")?.[0]?.toUpperCase() ?? "DATE-TIME";
  requireThat(type === "DATE-TIME" || type === "DATE" && !utcOnly, prop.at, "unexpected time value type");
  requireThat(!prop.params.has("TZID"), prop.at, "named time zones need a timezone resolver", "Unsupported");
  const utc = /Z$/iu.test(prop.value);
  requireThat(!utcOnly || utc, prop.at, `${prop.name} requires UTC`);
  const date = type === "DATE";
  const ms = parseTime(prop.value, prop.at, date, utc);
  if (!date && !utc) lose(prop.at, `${prop.name} floating time treated as UTC`);
  return { ms, date, utc };
}

function precision(base: string | undefined, prop: Property | undefined, lose: Loss) {
  if (!prop) return base;
  params(prop, lose);
  requireThat(base !== undefined, prop.at, "millisecond extension requires its standard property");
  const delta = exact(prop.value, prop.at) - BigInt(base);
  requireThat(delta >= 0n && delta < 1000n, prop.at, "milliseconds do not match standard property");
  return prop.value;
}

function emitTime(push: (line: string) => void, name: string, ms: string | undefined, at: string) {
  if (ms === undefined) return;
  push(`${name}:${formatTime(ms, at)}`);
  if (BigInt(ms) % 1000n !== 0n) push(`${extension}${name}-MS:${ms}`);
}

function monthDays(day: number) {
  return day < 29 ? `${day}` : Array.from({ length: day - 27 }, (_, i) => i + 28).join(",");
}

function writeRule(push: (line: string) => void, task: Task, lose: Loss) {
  if (!task.recurrence) return;
  const at = `todo/${task.id}/RRULE`;
  const { recurrence: rule, dueAtMs } = task;
  if (rule.mode !== "from_due" || rule.kind === "interval_ms" || dueAtMs === undefined || BigInt(rule.interval) > 2147483647n) {
    lose(at, "recurrence cannot be represented by an iCalendar rule");
    return;
  }
  const parts = [`FREQ=${rule.kind.toUpperCase()}`, `INTERVAL=${rule.interval}`];
  const anchor = calendarAnchors(rule, dueAtMs, at);
  let until: string | undefined;
  if (rule.remainingCount !== undefined) {
    parts.push(`COUNT=${rule.remainingCount + 1}`);
    if (rule.untilMs !== undefined) lose(at, "iCalendar COUNT and UNTIL are mutually exclusive; UNTIL omitted");
  } else if (rule.untilMs !== undefined) {
    until = rule.untilMs;
    parts.push(`UNTIL=${formatTime(until, at)}`);
  }
  if (anchor.kind === "monthly" || anchor.kind === "yearly") {
    const day = anchor.anchorDay!;
    parts.push(`BYMONTHDAY=${monthDays(day)}`);
    if (day >= 29) parts.push("BYSETPOS=-1");
    if (anchor.kind === "yearly" || BigInt(anchor.interval) % 12n === 0n) parts.push(`BYMONTH=${anchor.anchorMonth!}`);
    else if (rule.anchorMonth !== undefined) push(`${extension}ANCHOR-MONTH:${rule.anchorMonth}`);
  } else if (rule.anchorDay !== undefined || rule.anchorMonth !== undefined) {
    lose(at, "day and month anchors do not apply to daily or weekly iCalendar rules");
  }
  push(`RRULE:${parts.join(";")}`);
  if (until !== undefined && BigInt(until) % 1000n !== 0n) push(`${extension}UNTIL-MS:${until}`);
}

function readRule(prop: Property, due: string | undefined, date: boolean, utc: boolean, untilMs: Property | undefined,
  anchorMonthProp: Property | undefined, lose: Loss): Recurrence | undefined {
  const { at } = prop;
  params(prop, lose);
  const parts = new Map<string, string>();
  const fields = prop.value.toUpperCase().split(";", 33);
  bounded(fields.length, 32, at, "recurrence parts");
  for (const part of fields) {
    const m = /^([A-Z][A-Z0-9-]*)=([A-Z0-9+,-]+)$/u.exec(part);
    requireThat(m && !parts.has(m[1]!), at, "malformed or duplicate recurrence part");
    parts.set(m[1]!, m[2]!);
  }
  const freq = parts.get("FREQ")?.toLowerCase();
  requireThat(freq && ["secondly", "minutely", "hourly", ...kinds].includes(freq), at, "RRULE requires a valid FREQ");
  const interval = unsigned(parts.get("INTERVAL") ?? "1", 2147483647, at, 1).toString();
  const count = parts.get("COUNT"), until = parts.get("UNTIL");
  requireThat(count === undefined || until === undefined, at, "COUNT and UNTIL cannot coexist");
  const remainingCount = count === undefined ? undefined : unsigned(count, 1_000_000_001, at, 1) - 1;
  const end = precision(until === undefined ? undefined : parseTime(until, at, date, !date && utc), untilMs, lose);
  const kind = kinds.find(key => key === freq);
  if (!kind || !due || [...parts.keys()].some(key => !["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYMONTHDAY", "BYMONTH", "BYSETPOS"].includes(key))) {
    lose(at, "unsupported iCalendar recurrence or missing DUE; rule omitted");
    return undefined;
  }
  const month = parts.get("BYMONTH"), days = parts.get("BYMONTHDAY"), pos = parts.get("BYSETPOS");
  let anchorDay: number | undefined, anchorMonth: number | undefined;
  if (days !== undefined) {
    const clamped = [29, 30, 31].find(day => days === monthDays(day) && pos === "-1");
    if (clamped !== undefined) anchorDay = clamped;
    else if (pos === undefined && /^[+]?[0-9]{1,2}$/u.test(days)) anchorDay = unsigned(days.replace(/^\+/u, ""), 31, at, 1);
    else if (pos === undefined && days === "-1") anchorDay = 31;
    else {
      lose(at, "unsupported BYMONTHDAY or BYSETPOS; rule omitted");
      return undefined;
    }
  }
  if ((days !== undefined || month !== undefined || pos !== undefined) && kind !== "monthly" && kind !== "yearly" ||
      pos !== undefined && anchorDay === undefined ||
      month !== undefined && (kind === "monthly" && BigInt(interval) % 12n !== 0n || month.includes(","))) {
    lose(at, "unsupported calendar filters; rule omitted");
    return undefined;
  }
  if (month !== undefined) anchorMonth = unsigned(month, 12, at, 1);
  if (anchorMonthProp) {
    params(anchorMonthProp, lose);
    requireThat(kind === "monthly" && BigInt(interval) % 12n !== 0n && anchorMonth === undefined,
      anchorMonthProp.at, "unexpected anchor month extension");
    anchorMonth = unsigned(anchorMonthProp.value, 12, anchorMonthProp.at, 1);
  }
  return calendarAnchors({ kind, interval, mode: "from_due",
    ...(anchorDay !== undefined ? { anchorDay } : {}), ...(anchorMonth !== undefined ? { anchorMonth } : {}),
    ...(remainingCount !== undefined ? { remainingCount } : {}), ...(end !== undefined ? { untilMs: end } : {}),
  }, due, at);
}

export function exportVtodo(state: Snapshot, options: VtodoExportOptions = {}): TodoExportResult {
  const { lose, losses } = conversion(options);
  const tasks = exportTasks(state, lose, [ownMetadata.uid, ownMetadata.created]);
  requireThat(tasks.length, "snapshot", "a VCALENDAR requires at least one component", "Unsupported");
  const stamp = options.stampMs ?? "0";
  requireThat(exact(stamp, "options/stampMs") % 1000n === 0n, "options/stampMs", "DTSTAMP requires whole seconds");
  const dtstamp = formatTime(stamp, "options/stampMs");
  const uids = new Map(tasks.map(task => [task.id, task.metadata?.[ownMetadata.uid] ?? task.id]));
  requireThat(new Set(uids.values()).size === tasks.length, "snapshot", "duplicate iCalendar UID");
  const output = writer("\r\n");
  const push = (line: string) => output.push(fold(line));
  push("BEGIN:VCALENDAR");
  push("VERSION:2.0");
  push("PRODID:-//mayotray//todos//EN");
  for (const task of tasks) {
    const at = `todo/${task.id}`;
    const put = (name: string, value: string) => push(`${name}:${escapeText(value, `${at}/${name}`, lose)}`);
    push("BEGIN:VTODO");
    put("UID", validText(uids.get(task.id)!, at, 512));
    push(`DTSTAMP:${dtstamp}`);
    put("SUMMARY", task.title);
    if (task.notes !== undefined) put("DESCRIPTION", task.notes);
    push(`STATUS:${statusToWire[task.status]}`);
    if (task.priority) push(`PRIORITY:${wirePriority[task.priority]}`);
    if (task.parentId !== undefined) put("RELATED-TO;RELTYPE=PARENT", uids.get(task.parentId)!);
    if (task.labels.length) push(`CATEGORIES:${task.labels.map(label => escapeText(label, `${at}/CATEGORIES`, lose)).join(",")}`);
    const { dueAtMs, scheduledAtMs } = task;
    emitTime(push, "DUE", dueAtMs, at);
    if (scheduledAtMs !== undefined && dueAtMs !== undefined && formatTime(scheduledAtMs, at) >= formatTime(dueAtMs, at)) {
      lose(`${at}/DTSTART`, "DTSTART must precede DUE at whole-second precision; start omitted");
    } else emitTime(push, "DTSTART", scheduledAtMs, at);
    emitTime(push, "COMPLETED", task.completedAtMs, at);
    emitTime(push, "CREATED", task.metadata?.[ownMetadata.created], at);
    if (task.listId !== inbox) put(`${extension}LIST`, task.listId);
    if (task.sectionId !== undefined) put(`${extension}SECTION`, task.sectionId);
    if (task.assignee !== undefined) put(`${extension}ASSIGNEE`, task.assignee);
    writeRule(push, task, lose);
    push("END:VTODO");
  }
  push("END:VCALENDAR");
  return { text: output.text(), losses };
}

function readTask(properties: Property[], at: string, lose: Loss) {
  const unique = new Map<string, Property>();
  const labels: string[] = [];
  let parent: string | undefined;
  for (const prop of properties) {
    if (prop.name === "CATEGORIES") {
      labels.push(...asText(prop, lose, true));
      bounded(labels.length, 32, prop.at, "categories");
    } else if (prop.name === "RELATED-TO") {
      params(prop, lose, ["RELTYPE", "VALUE"]);
      requireThat(!prop.params.has("VALUE") || prop.params.get("VALUE")![0]!.toUpperCase() === "TEXT", prop.at, "expected TEXT");
      const target = validText(textValues(prop.value, prop.at)[0]!, prop.at, 512);
      if ((prop.params.get("RELTYPE")?.[0]?.toUpperCase() ?? "PARENT") !== "PARENT") lose(prop.at, "non-parent relationship omitted");
      else {
        requireThat(parent === undefined, prop.at, "multiple parents");
        parent = target;
      }
    } else if (!taskProperties.has(prop.name)) lose(prop.at, `${prop.name} is not represented`);
    else {
      requireThat(!unique.has(prop.name), prop.at, `duplicate ${prop.name}`);
      unique.set(prop.name, prop);
    }
  }
  const text = (name: string) => {
    const prop = unique.get(name);
    return prop ? asText(prop, lose)[0] : undefined;
  };
  const scalar = (name: string) => {
    const prop = unique.get(name);
    if (prop) params(prop, lose);
    return prop?.value;
  };
  const time = (name: string) => {
    const prop = unique.get(name);
    const value = prop ? readTime(prop, lose, name !== "DUE" && name !== "DTSTART") : undefined;
    return { ...value, ms: precision(value?.ms, unique.get(`${extension}${name}-MS`), lose) };
  };
  const uid = text("UID"), stamp = time("DTSTAMP").ms;
  requireThat(uid !== undefined && stamp !== undefined, at, "VTODO requires UID and DTSTAMP");
  validText(uid, at, 512);
  const summary = text("SUMMARY");
  if (!summary) lose(at, "missing SUMMARY replaced with a placeholder");
  const notes = text("DESCRIPTION");
  const due = time("DUE"), start = time("DTSTART");
  if (due.ms !== undefined && start.ms !== undefined) {
    requireThat(due.date === start.date && due.utc === start.utc && BigInt(due.ms) > BigInt(start.ms),
      at, "DUE must match DTSTART value type and be later");
  }
  let completedAtMs = time("COMPLETED").ms;
  const wireStatus = scalar("STATUS")?.toUpperCase();
  const status = wireStatus === undefined ? completedAtMs === undefined ? "open" : "done" : statusFromWire.get(wireStatus);
  requireThat(status && (completedAtMs === undefined || status === "done"), at, "invalid STATUS or conflicting COMPLETED");
  if (status === "done" && completedAtMs === undefined) {
    lose(at, "missing COMPLETED replaced with DTSTAMP");
    completedAtMs = stamp;
  }
  const n = unsigned(scalar("PRIORITY") ?? "0", 9, at);
  const priority = n === 0 ? 0 : n <= 2 ? 4 : n <= 4 ? 3 : n <= 6 ? 2 : 1;
  const percent = scalar("PERCENT-COMPLETE"), sequence = scalar("SEQUENCE");
  if (percent !== undefined && unsigned(percent, 100, at) !== (status === "done" ? 100 : 0)) lose(at, "percent complete omitted");
  if (sequence !== undefined && unsigned(sequence, 2147483647, at) !== 0) lose(at, "sequence history omitted");
  const created = time("CREATED").ms;
  const rule = unique.get("RRULE"), until = unique.get(`${extension}UNTIL-MS`), month = unique.get(`${extension}ANCHOR-MONTH`);
  requireThat(rule || !until && !month, at, "orphan recurrence extension");
  const recurrence = rule ? readRule(rule, due.ms, start.date ?? due.date ?? false, start.utc ?? due.utc ?? true, until, month, lose) : undefined;
  const sectionId = text(`${extension}SECTION`), assignee = text(`${extension}ASSIGNEE`);
  const task: Omit<Task, "id" | "parentId"> = { title: summary || "(untitled task)", labels, status, priority,
    listId: text(`${extension}LIST`) ?? inbox,
    ...(notes !== undefined ? { notes } : {}), ...(sectionId !== undefined ? { sectionId } : {}),
    ...(assignee !== undefined ? { assignee } : {}), ...(due.ms !== undefined ? { dueAtMs: due.ms } : {}),
    ...(start.ms !== undefined ? { scheduledAtMs: start.ms } : {}), ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    ...(recurrence ? { recurrence } : {}),
    ...(created !== undefined ? { metadata: { [ownMetadata.created]: created } } : {}),
  };
  return { uid, parent, task };
}

export function importVtodo(input: string, options: TodoInterchangeOptions = {}): TodoImportResult {
  const { lose, losses } = conversion(options);
  const stack: string[] = [];
  const tasks: ReturnType<typeof readTask>[] = [];
  const calendar = new Map<string, Property>();
  let began = false, closed = false, hasComponent = false;
  let task: { start: string; props: Property[] } | undefined;
  for (const [line, at] of unfolded(input)) {
    requireThat(!closed, at, "content after END:VCALENDAR");
    const prop = property(line, at);
    const scope = stack.at(-1);
    if (prop.name === "BEGIN" || prop.name === "END") {
      const name = prop.value.toUpperCase();
      requireThat(prop.params.size === 0 && /^[A-Z0-9-]{1,64}$/u.test(name), at, "invalid component delimiter");
      if (prop.name === "END") {
        requireThat(scope === name, at, "mismatched component end");
        if (stack.length === 2 && scope === "VTODO") {
          bounded(tasks.length + 1, maxTasks, at, "tasks");
          tasks.push(readTask(task!.props, task!.start, lose));
          task = undefined;
        }
        stack.pop();
        closed = stack.length === 0;
      } else {
        bounded(stack.length + 1, 8, at, "component depth");
        if (!began) {
          requireThat(name === "VCALENDAR", at, "expected VCALENDAR");
          began = true;
        } else {
          requireThat(name !== "VCALENDAR", at, "nested calendar");
          if (stack.length === 1) hasComponent = true;
          if (stack.length === 1 && name === "VTODO") task = { start: at, props: [] };
          else if (stack.length <= 2) lose(at, `${name} component omitted`);
        }
        stack.push(name);
      }
    } else if (stack.length === 1) {
      if (["VERSION", "PRODID", "CALSCALE"].includes(prop.name)) {
        params(prop, lose);
        requireThat(!calendar.has(prop.name), at, `duplicate ${prop.name}`);
        calendar.set(prop.name, prop);
      } else lose(at, `${prop.name} calendar property omitted`);
    } else if (stack.length === 2 && task) {
      bounded(task.props.length + 1, 128, at, "properties per task");
      task.props.push(prop);
    } else requireThat(stack.length > 1, at, "property outside calendar");
  }
  const product = calendar.get("PRODID");
  requireThat(closed && hasComponent && calendar.get("VERSION")?.value === "2.0" && product?.value,
    "document", "expected complete VCALENDAR with VERSION:2.0, PRODID and at least one component");
  asText(product, lose);
  const scale = calendar.get("CALSCALE");
  requireThat(!scale || scale.value.toUpperCase() === "GREGORIAN", "document", "unsupported calendar scale", "Unsupported");
  const ids = aliases(tasks.map(row => row.uid), "uid");
  const byUid = new Map<string, string>();
  tasks.forEach(({ uid }, i) => {
    requireThat(!byUid.has(uid), `task ${i + 1}`, "duplicate UID");
    byUid.set(uid, ids[i]!);
  });
  const state = freshSnapshot(tasks.map(({ uid, parent, task }, i) => {
    const id = ids[i]!;
    const parentId = parent === undefined ? undefined : byUid.get(parent);
    requireThat(parent === undefined || parentId !== undefined, id, "parent UID not found");
    return { ...task, id, ...(parentId !== undefined ? { parentId } : {}),
      ...(uid !== id ? { metadata: { ...task.metadata, [ownMetadata.uid]: uid } } : {}),
    };
  }));
  return { state, losses };
}
