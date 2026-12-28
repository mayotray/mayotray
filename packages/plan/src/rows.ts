import { canonical, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { calendar, metadata, resource, task } from "./protocol.js";
import type { Calendar, Resource, Snapshot, Task } from "./types.js";

function record(relation: string, key: string[], value: unknown): Row {
  return { relation, key: canonical(key), body: canonical(value) };
}

export function toRows({ calendar, resources, tasks, ...meta }: Snapshot): Row[] {
  return [
    record("calendar", [], calendar),
    record("meta", [], meta),
    ...resources.map(item => record("resource", [item.id], item)),
    ...tasks.map(item => record("task", [item.id], item)),
  ];
}

export function fromRows(rows: readonly Row[]): Snapshot {
  let meta: Pick<Snapshot, "ctx" | "engine" | "schema" | "tx"> | undefined;
  let workCalendar: Calendar | undefined;
  const resources: Resource[] = [];
  const tasks: Task[] = [];
  const seen = new Set<string>();
  for (const { relation, key, body } of rows) {
    const rowId = canonical([relation, key]);
    if (seen.has(rowId)) throw new TypeError("Duplicate plan row");
    seen.add(rowId);
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && metadata(value)) meta = value;
    else if (relation === "calendar" && key === "[]" && calendar(value)) workCalendar = value;
    else if (relation === "resource" && resource(value) && key === canonical([value.id])) resources.push(value);
    else if (relation === "task" && task(value) && key === canonical([value.id])) tasks.push(value);
    else throw new TypeError("Invalid plan row");
  }
  if (!meta || !workCalendar) throw new TypeError("Missing plan metadata or calendar");
  const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return { ...meta, calendar: workCalendar, resources: resources.sort(byId), tasks: tasks.sort(byId) };
}
