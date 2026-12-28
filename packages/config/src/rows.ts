import { canonical, encodeSortableKey, HostError, parseCanonical, type Row } from "@mayotray/host";
import { assignment, metadata, schema, vocabulary } from "./protocol.js";
import type { Assignment, Key, Snapshot, Vocabulary } from "./types.js";

const id = (...values: string[]) => encodeSortableKey(values.map(value => ({ kind: "str", value })));
const row = (relation: string, key: string, body: unknown): Row => ({ relation, key, body: canonical(body) });

export function toRows({ keys, enums, assignments, ...meta }: Snapshot): Row[] {
  return [
    row("meta", "[]", meta),
    ...keys.map(item => row("schema", id(item.key), item)),
    ...enums.map(item => row("enum", id(item.id), item)),
    ...assignments.map(item => row("layer", id(item.key, item.layer), item)),
  ];
}

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function fromRows(rows: Row[]): Snapshot {
  const keys: Key[] = [], enums: Vocabulary[] = [], assignments: Assignment[] = [];
  let meta: Pick<Snapshot, "engine" | "schema" | "tx" | "layers"> | undefined;
  const seen = new Set<string>();
  for (const { relation, key, body } of rows.toSorted((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    const identity = canonical([relation, key]);
    stored(!seen.has(identity));
    seen.add(identity);
    const item = parseCanonical(body);
    switch (relation) {
      case "meta":
        stored(key === "[]" && metadata(item));
        meta = item;
        break;
      case "schema":
        stored(schema(item) && key === id(item.key));
        keys.push(item);
        break;
      case "enum":
        stored(vocabulary(item) && key === id(item.id));
        enums.push(item);
        break;
      case "layer":
        stored(assignment(item) && key === id(item.key, item.layer));
        assignments.push(item);
        break;
      default: throw new HostError("CorruptHistory");
    }
  }
  stored(meta);
  return { ...meta, keys, enums, assignments };
}
