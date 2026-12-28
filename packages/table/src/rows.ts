import { canonical, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { metadata } from "./snapshot.js";
import type { Snapshot, Table, TableRow, ViewSpec } from "./types.js";

function record(relation: string, key: string[], body: unknown): Row {
  return { relation, key: canonical(key), body: canonical(body) };
}

export function toRows({ tables, ...meta }: Snapshot): Row[] {
  const records = [record("meta", [], meta)];
  for (const { name, columns, rows, views } of tables) {
    records.push(record("schema", [name], columns));
    for (const row of rows) records.push(record("row", [name, row.id], row));
    for (const view of views) records.push(record("view", [name, view.name], view));
  }
  return records;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Omit<Snapshot, "tables"> | undefined;
  const tables = new Map<string, Table & { rows: TableRow[]; views: ViewSpec[] }>();
  const children: Row[] = [];
  const identities = new Set<string>();
  for (const row of rows) {
    const { relation, key, body } = row;
    const identity = canonical([relation, key]);
    if (identities.has(identity)) throw new HostError("CorruptHistory", { relation, key });
    identities.add(identity);
    if (relation === "meta") {
      const value = parseCanonical(body);
      if (key !== "[]" || !metadata(value)) throw new HostError("CorruptHistory", { relation, key });
      meta = value;
    } else if (relation === "schema") {
      const [name] = parseCanonical(key) as string[];
      const columns = parseCanonical(body) as Table["columns"];
      if (typeof name !== "string" || key !== canonical([name]) || tables.has(name) || !Array.isArray(columns)) {
        throw new Error("Invalid table schema row");
      }
      tables.set(name, { name, columns, rows: [], views: [] });
    } else {
      children.push(row);
    }
  }
  if (!meta) throw new Error("Missing table metadata row");
  for (const { relation, key, body } of children) {
    const [name] = parseCanonical(key) as string[];
    const table = tables.get(name!);
    if (!table) throw new Error("Unknown table");
    if (relation === "row") {
      const row = parseCanonical(body) as TableRow;
      if (typeof row.id !== "string" || key !== canonical([name, row.id])) throw new Error("Invalid table row key");
      table.rows.push(row);
    } else if (relation === "view") {
      const view = parseCanonical(body) as ViewSpec;
      if (typeof view.name !== "string" || key !== canonical([name, view.name])) throw new Error("Invalid table view key");
      table.views.push(view);
    } else {
      throw new Error("Unknown table relation");
    }
  }
  const ordered = [...tables.values()].sort((a, b) => compare(a.name, b.name));
  for (const table of ordered) {
    table.rows.sort((a, b) => compare(a.id, b.id));
    table.views.sort((a, b) => compare(a.name, b.name));
  }
  return { ...meta, tables: ordered };
}
