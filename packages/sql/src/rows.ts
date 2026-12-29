import { canonical, compareRows, decodeSortableKey, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row as StoredRow } from "@mayotray/host";
import { fields, metadata, snapshot } from "./protocol.js";
import type { Snapshot } from "./types.js";

const str = (value: string) => ({ kind: "str", value } as const);
const viewKey = (name: string, index: number) => encodeSortableKey([str(name), { kind: "int", value: String(index) }]);
const record = (relation: string, key: string, body: unknown): StoredRow => ({ relation, key, body: canonical(body) });

export function toRows({ sql_tables, sql_views, ...meta }: Snapshot): StoredRow[] {
  const records = [record("meta", "[]", meta)];
  for (const { rows, ...table } of sql_tables) {
    const name = str(table.name);
    records.push(record("table", encodeSortableKey([name]), table));
    for (const row of rows) records.push(record("table_row", encodeSortableKey([name, str(row.id)]), row));
  }
  for (const { rows, ...view } of sql_views) {
    records.push(record("view", encodeSortableKey([str(view.name)]), view));
    rows.forEach((cells, i) => records.push(record("view_row", viewKey(view.name, i), cells)));
  }
  return records;
}

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

type Header = { rows: unknown[] };

export function fromRows(rows: readonly StoredRow[]): Snapshot {
  const tables = new Map<string, Header>();
  const views = new Map<string, Header>();
  let meta: Pick<Snapshot, "engine" | "schema" | "tx"> | undefined;
  try {
    for (const entry of [...rows].sort(compareRows)) {
      stored(fields(entry, "relation", "key", "body"));
      const { relation, key, body } = entry;
      const value = parseCanonical(body);
      if (relation === "meta") {
        stored(!meta && key === "[]" && metadata(value));
        meta = value;
        continue;
      }
      const name = decodeSortableKey(key)[0]?.value;
      stored(typeof name === "string");
      if (relation === "table" || relation === "view") {
        const headers = relation === "table" ? tables : views;
        const keys = relation === "table" ? ["name", "columns"] : ["name", "sql", "dependencies", "columns"];
        stored(!headers.has(name) && key === encodeSortableKey([str(name)]) &&
          fields(value, ...keys) && value.name === name);
        headers.set(name, { ...value, rows: [] });
      } else if (relation === "table_row") {
        const table = tables.get(name);
        stored(table && fields(value, "id", "values") && typeof value.id === "string" &&
          key === encodeSortableKey([str(name), str(value.id)]));
        table.rows.push(value);
      } else {
        const view = views.get(name);
        stored(relation === "view_row" && view && key === viewKey(name, view.rows.length));
        view.rows.push(value);
      }
    }
    const state: unknown = { ...meta, sql_tables: [...tables.values()], sql_views: [...views.values()] };
    stored(snapshot(state));
    return state;
  } catch (cause) {
    if (cause instanceof HostError) throw cause;
    throw new HostError("CorruptHistory", {}, { cause });
  }
}
