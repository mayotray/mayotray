import { canonical, parseCanonical, type Row } from "@mayotray/host";
import { agent, calendar, entry, metadata, policy, type Meta } from "./protocol.js";
import type { Agent, Entry, SlaCalendar, SlaPolicy, Snapshot } from "./types.js";

function record(relation: string, key: string[], value: unknown): Row {
  return { relation, key: canonical(key), body: canonical(value) };
}

export function toRows({ agents, calendars, items, policies, ...meta }: Snapshot): Row[] {
  return [
    ...agents.map(a => record("agent", [a.id], a)),
    ...calendars.map(c => record("calendar", [c.id], c)),
    ...items.map(row => record("item", [row.item.id], row)),
    record("meta", [], meta),
    ...policies.map(p => record("policy", [p.id], p)),
  ];
}

export function fromRows(rows: readonly Row[]): Snapshot {
  let meta: Meta | undefined;
  const agents: Agent[] = [], calendars: SlaCalendar[] = [], items: Entry[] = [], policies: SlaPolicy[] = [];
  const seen = new Set<string>();
  for (const { relation, key, body } of rows) {
    const identity = canonical([relation, key]);
    if (seen.has(identity)) throw new TypeError("Duplicate queue row");
    seen.add(identity);
    const v = parseCanonical(body);
    if (relation === "meta" && key === "[]" && metadata(v)) meta = v;
    else if (relation === "agent" && agent(v) && key === canonical([v.id])) agents.push(v);
    else if (relation === "calendar" && calendar(v) && key === canonical([v.id])) calendars.push(v);
    else if (relation === "item" && entry(v) && key === canonical([v.item.id])) items.push(v);
    else if (relation === "policy" && policy(v) && key === canonical([v.id])) policies.push(v);
    else throw new TypeError("Invalid queue row");
  }
  if (!meta) throw new TypeError("Missing queue metadata");
  const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  return { ...meta, agents: agents.sort(byId), calendars: calendars.sort(byId), policies: policies.sort(byId),
    items: items.sort((a, b) => byId(a.item, b.item)) };
}
