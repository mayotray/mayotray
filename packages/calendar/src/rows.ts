import { canonical, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { calendar, context, event, fields, holidaySet, tx, zone } from "./protocol.js";
import type { Snapshot } from "./types.js";

type Metadata = Pick<Snapshot, "schema" | "engine" | "tx" | "ctx">;

export function compareId(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const point = a.codePointAt(i)!;
    const delta = point - b.codePointAt(i)!;
    if (delta) return delta;
    if (point > 0xffff) i++;
  }
  return a.length - b.length;
}

export function toRows({ calendars, events, holidaySets, zones, ...meta }: Snapshot): Row[] {
  const rows = (relation: string, entries: { id: string }[]) =>
    entries.map(entry => ({ relation, key: canonical([entry.id]), body: canonical(entry) }));
  return [
    ...rows("calendar", calendars), ...rows("event", events), ...rows("holidaySet", holidaySets),
    { relation: "meta", key: "[]", body: canonical(meta) }, ...rows("zone", zones),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Metadata | undefined;
  const calendars: Snapshot["calendars"] = [];
  const events: Snapshot["events"] = [];
  const holidaySets: Snapshot["holidaySets"] = [];
  const zones: Snapshot["zones"] = [];
  const seen = new Set<string>();
  for (const { relation, key, body } of rows) {
    const rowId = canonical([relation, key]);
    if (seen.has(rowId)) throw new TypeError("Duplicate calendar row");
    seen.add(rowId);
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && fields(value, "schema", "engine", "tx", "ctx") &&
      value.schema === 1 && value.engine === "mayotray.calendar/1" && tx(value.tx) && context(value.ctx)) {
      meta = { schema: value.schema, engine: value.engine, tx: value.tx, ctx: value.ctx };
      continue;
    }
    if (value === null || typeof value !== "object" || !("id" in value) ||
      typeof value.id !== "string" || key !== canonical([value.id])) {
      throw new TypeError("Invalid calendar row key");
    }
    if (relation === "calendar" && calendar(value)) calendars.push(value);
    else if (relation === "event" && event(value)) events.push(value);
    else if (relation === "holidaySet" && holidaySet(value)) holidaySets.push(value);
    else if (relation === "zone" && zone(value)) zones.push(value);
    else throw new TypeError("Invalid calendar row");
  }
  if (!meta) throw new TypeError("Missing calendar metadata");
  const byId = (a: { id: string }, b: { id: string }) => compareId(a.id, b.id);
  return { ...meta, calendars: calendars.sort(byId), events: events.sort(byId), holidaySets: holidaySets.sort(byId), zones: zones.sort(byId) };
}
