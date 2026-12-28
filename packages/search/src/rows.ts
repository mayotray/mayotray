import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { config, document, metadata } from "./protocol.js";
import type { Document, SearchConfig, Snapshot } from "./types.js";

const keyFor = (value: string) => encodeSortableKey([{ kind: "str", value }]);
const record = (relation: string, key: string, body: unknown): Row => ({ relation, key, body: canonical(body) });

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function toRows({ search_config, search_documents, ...meta }: Snapshot): Row[] {
  return [
    record("meta", "[]", meta),
    record("config", "[]", search_config),
    ...search_documents.map(doc => record("document", keyFor(doc.id), doc)),
  ];
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Pick<Snapshot, "engine" | "schema" | "tx"> | undefined;
  let search_config: SearchConfig | undefined;
  const search_documents: Document[] = [];
  let lastKey: string | undefined;
  for (const { relation, key, body } of [...rows].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)) {
    let value: unknown;
    try {
      value = parseCanonical(body);
    } catch (cause) {
      throw new HostError("CorruptHistory", {}, { cause });
    }
    switch (relation) {
      case "meta":
        stored(!meta && key === "[]" && metadata(value));
        meta = value;
        break;
      case "config":
        stored(!search_config && key === "[]" && config(value));
        search_config = value;
        break;
      case "document":
        stored(document(value) && key === keyFor(value.id) && lastKey !== key);
        lastKey = key;
        search_documents.push(value);
        break;
      default:
        throw new HostError("CorruptHistory");
    }
  }
  stored(meta && search_config);
  return { ...meta, search_config, search_documents };
}
