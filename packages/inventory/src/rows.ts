import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { metadata, storedEvent, storedOpening } from "./protocol.js";
import type { Edit, Opening, Snapshot } from "./types.js";

const positionKey = (position: number) => encodeSortableKey([{ kind: "int", value: String(position) }]);

export function toRows({ events, opening, ...meta }: Snapshot): Row[] {
  return [
    { relation: "meta", key: "[]", body: canonical(meta) },
    ...(opening === undefined ? [] : [{ relation: "opening", key: "[]", body: canonical(opening) }]),
    ...events.map((event, i) => ({ relation: "event", key: positionKey(i), body: canonical(event) })),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Omit<Snapshot, "events" | "opening"> | undefined;
  let opening: Opening | undefined;
  const events: Edit[] = [];
  const sorted = [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  for (const { relation, key, body } of sorted) {
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && !meta && metadata(value)) meta = value;
    else if (relation === "opening" && key === "[]" && !opening && storedOpening(value)) opening = value;
    else if (relation === "event" && key === positionKey(events.length) && storedEvent(value)) events.push(value);
    else throw new HostError("CorruptHistory");
  }
  if (!meta) throw new HostError("CorruptHistory");
  return { ...meta, events, ...(opening && { opening }) };
}
