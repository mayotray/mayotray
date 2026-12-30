import { canonical, encodeSortableKey, HostError, parseCanonical, type Row } from "@mayotray/host";
import { balance, event, metadata } from "./protocol.js";
import type { Balance, Event, Snapshot } from "./types.js";

const position = (i: number) => encodeSortableKey([{ kind: "int", value: String(i) }]);

export function toRows({ items, events, ...meta }: Snapshot): Row[] {
  return [
    { relation: "meta", key: "[]", body: canonical(meta) },
    ...items.map(row => ({ relation: "item", key: canonical(row.item.id), body: canonical(row) })),
    ...events.map((row, i) => ({ relation: "event", key: position(i), body: canonical(row) })),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Omit<Snapshot, "items" | "events"> | undefined;
  const items: Balance[] = [];
  const events: Event[] = [];
  for (const { relation, key, body } of [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    const value = parseCanonical(body);
    if (relation === "meta" && key === "[]" && !meta && metadata(value)) meta = value;
    else if (relation === "item" && balance(value) && key === canonical(value.item.id) && items.at(-1)?.item.id !== value.item.id) {
      items.push(value);
    } else if (relation === "event" && key === position(events.length) && event(value)) events.push(value);
    else throw new HostError("CorruptHistory");
  }
  if (!meta) throw new HostError("CorruptHistory");
  return { ...meta, items, events };
}
