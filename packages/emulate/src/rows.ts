import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { fields, snapshot, strings } from "./protocol.js";
import type { Snapshot, World } from "./types.js";

const relations = [
  "collections", "inputs", "singletons", "sequences", "grants", "tokens", "outbox", "deliveries", "stateMachines", "idempotency",
] as const satisfies readonly (keyof World)[];

function keyFor(item: World[keyof World][number]) {
  const identity = "collection" in item ? [item.collection, item.key] :
    "machine" in item ? [item.machine, item.id] :
    ["id" in item ? item.id : "name" in item ? item.name : item.key];
  return encodeSortableKey([item.service, ...identity].map(value => ({ kind: "str", value })));
}

export function toRows({ blueprint, world, ...header }: Snapshot): Row[] {
  const rows: Row[] = [{ relation: "blueprint", key: "[]", body: canonical(blueprint) }];
  const order = Object.fromEntries(relations.map(relation => [relation, world[relation].map(item => {
    const key = keyFor(item);
    rows.push({ relation, key, body: canonical(item) });
    return key;
  })]));
  rows.push({ relation: "meta", key: "[]", body: canonical({ ...header, order }) });
  return rows;
}

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function fromRows(rows: Row[]): Snapshot {
  const bodies = new Map<string, unknown>();
  for (const row of rows) {
    stored(fields(row, "relation", "key", "body") && typeof row.relation === "string" && typeof row.key === "string");
    const identity = canonical([row.relation, row.key]);
    stored(!bodies.has(identity));
    try {
      bodies.set(identity, parseCanonical(row.body));
    } catch {
      throw new HostError("CorruptHistory");
    }
  }
  function take(relation: string, key: string) {
    const identity = canonical([relation, key]);
    const value = bodies.get(identity);
    stored(bodies.delete(identity));
    return value;
  }
  const meta = take("meta", "[]");
  stored(fields(meta, "engine", "schema", "tx", "ctx", "order"));
  const { order, ...header } = meta;
  stored(fields(order, ...relations));
  const world = Object.fromEntries(relations.map(relation => {
    const keys = order[relation];
    stored(strings(keys));
    return [relation, keys.map(key => take(relation, key))];
  }));
  const state = { ...header, blueprint: take("blueprint", "[]"), world };
  stored(!bodies.size && snapshot(state));
  for (const relation of relations) {
    const keys = order[relation];
    stored(strings(keys) && state.world[relation].every((item, index) => keys[index] === keyFor(item)));
  }
  return state;
}
