import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { metadata, storedEvent } from "./protocol.js";
import type { Edit, Snapshot } from "./types.js";

const positionKey = (position: number) => encodeSortableKey([{ kind: "int", value: String(position) }]);

export function toRows({ events, ...meta }: Snapshot): Row[] {
  return [
    { relation: "meta", key: "[]", body: canonical(meta) },
    ...events.map((event, i) => ({ relation: "event", key: positionKey(i), body: canonical(event) })),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Omit<Snapshot, "events"> | undefined;
  const events: Edit[] = [];
  const sorted = [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (const { relation, key, body } of sorted) {
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && !meta && metadata(value)) meta = value;
    else if (relation === "event" && key === positionKey(events.length) && storedEvent(value)) events.push(value);
    else throw new HostError("CorruptHistory");
  }
  if (!meta) throw new HostError("CorruptHistory");
  return { ...meta, events };
}
