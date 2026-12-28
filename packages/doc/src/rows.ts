import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { fields, metadata, node, root, slot } from "./protocol.js";
import type { Node, Root, Slot, Snapshot } from "./types.js";

const keyFor = (value: string) => encodeSortableKey([{ kind: "str", value }]);
const record = (relation: string, key: string, body: unknown): Row => ({ relation, key, body: canonical(body) });

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function toRows({ doc_root, doc_nodes, doc_slots, ...meta }: Snapshot): Row[] {
  return [
    record("meta", "[]", meta),
    record("root", "[]", doc_root),
    ...doc_nodes.map((node, position) => record("node", keyFor(node.id), { node, position })),
    ...doc_slots.map(slot => record("slot", keyFor(slot.slotKey), slot)),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Pick<Snapshot, "engine" | "schema" | "tx"> | undefined;
  let doc_root: Root | undefined;
  const nodes: { node: Node; position: number }[] = [];
  const doc_slots: Slot[] = [];
  const seen = new Set<string>();
  for (const { relation, key, body } of [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    const id = canonical([relation, key]);
    stored(!seen.has(id));
    seen.add(id);
    const value = parseCanonical(body);
    switch (relation) {
      case "meta":
        stored(key === "[]" && metadata(value));
        meta = value;
        break;
      case "root":
        stored(key === "[]" && root(value));
        doc_root = value;
        break;
      case "node":
        stored(fields(value, "node", "position") && node(value.node) && key === keyFor(value.node.id) &&
          typeof value.position === "number" && Number.isSafeInteger(value.position));
        nodes.push({ node: value.node, position: value.position });
        break;
      case "slot":
        stored(slot(value) && key === keyFor(value.slotKey));
        doc_slots.push(value);
        break;
      default:
        throw new HostError("CorruptHistory");
    }
  }
  stored(meta && doc_root);
  const doc_nodes = nodes.sort((a, b) => a.position - b.position).map(({ node, position }, index) => {
    stored(position === index);
    return node;
  });
  return { ...meta, doc_root, doc_nodes, doc_slots };
}
