import { canonical, encodeSortableKey, HostError, parseCanonical, type Row } from "@mayotray/host";
import { metadata, storedEvent } from "./protocol.js";
import type { Event, Snapshot } from "./types.js";

const keyOf = (i: number) => encodeSortableKey([{ kind: "int", value: String(i) }]);

export function toRows({ events, ...meta }: Snapshot): Row[] {
  return [
    { relation: "meta", key: "[]", body: canonical(meta) },
    ...events.map((event, i) => ({ relation: "event", key: keyOf(i), body: canonical(event) })),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Omit<Snapshot, "events"> | undefined;
  const events: Event[] = [];
  for (const { relation, key, body } of [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && !meta && metadata(value)) meta = value;
    else if (relation === "event" && key === keyOf(events.length) && storedEvent(value)) events.push(value);
    else throw new HostError("CorruptHistory");
  }
  if (!meta) throw new HostError("CorruptHistory");
  return { ...meta, events };
}
