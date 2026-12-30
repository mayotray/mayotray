import { canonical, parseCanonical, type Ctx, type Patch, type Row, type Tx } from "@mayotray/host";

export type { Ctx } from "@mayotray/host";

export type Addr = { sheetId: number; row: number; col: number };
export type CellError =
  | "#REF!" | "#NAME?" | "#VALUE!" | "#DIV/0!" | "#N/A" | "#NUM!"
  | "#ERROR!" | "#N/IMPL!" | "#SPILL!" | "#CALC!" | "#CIRC!" | "#NULL!";

export type Value =
  | ["blank"]
  | ["boolean", boolean]
  | ["text", string]
  | ["error", CellError]
  | ["number", string];

export type Name = { name: string; formula: string; scope?: number };
export type Sheet = { sheetId: number; name: string };
export type Format = Addr & { format: string };
export type Structural =
  | { op: "insertRows" | "deleteRows" | "insertColumns" | "deleteColumns"; sheetId: number; at: number; count: number }
  | { op: "deleteSheet"; sheetId: number };
export type Edit =
  | ({ op: "addSheet"; index?: number } & Sheet)
  | { op: "renameSheet"; sheetId: number; name: string }
  | { op: "deleteSheet"; sheetId: number }
  | { op: "moveSheet"; sheetId: number; index: number }
  | ({ op: "set"; input: string } & Addr)
  | ({ op: "setFormat"; height: number; width: number; format: string } & Addr)
  | { op: "insertRows" | "deleteRows" | "insertColumns" | "deleteColumns"; sheetId: number; at: number; count: number }
  | { op: "defineName"; name: string; scope?: number; formula: string }
  | { op: "deleteName"; name: string; scope?: number };
export type Cell = Addr & { value: Value } & (
  | { kind: "literal" | "formula"; input: string; anchor: null }
  | { kind: "spill"; input: null; anchor: Addr }
);
export type Spill = Addr & { height: number; width: number };

export type Snapshot = {
  schema: 1;
  engine: "mayotray.sheet/1";
  tx: Tx;
  calcTx: Tx;
  ctx: Ctx;
  locale: "en";
  dateSystem: "1900";
  sheets: Sheet[];
  names: Name[];
  cells: Cell[];
  spills: Spill[];
  formats?: Format[];
};

export type Change = Addr & { before: Value; after: Value; formulaHash: string | null };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: Change[];
  recomputedDependents: Change[];
  sheetsBefore: Sheet[];
  sheetsAfter: Sheet[];
  namesBefore: Name[];
  namesAfter: Name[];
  structure?: Structural[];
};

type Metadata = Omit<Snapshot, "sheets" | "names" | "cells" | "spills" | "formats">;
type Tab = Sheet & { ordinal: number };
type RowId = Pick<Row, "relation" | "key">;

const fields = {
  meta: ["schema", "engine", "tx", "calcTx", "ctx", "locale", "dateSystem"],
  tab: ["sheetId", "name", "ordinal"],
  name: ["name", "formula"],
  cell: ["sheetId", "row", "col", "kind", "input", "anchor", "value"],
  spill: ["sheetId", "row", "col", "height", "width"],
  format: ["sheetId", "row", "col", "format"],
};

function compareUtf8(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) {
    const delta = a.codePointAt(i)! - b.codePointAt(i)!;
    if (delta) return delta;
  }
  return a.length - b.length;
}

function compareAddr(a: Addr, b: Addr): number {
  return a.sheetId - b.sheetId || a.row - b.row || a.col - b.col;
}

function compareRows(a: RowId, b: RowId): number {
  return compareUtf8(a.relation, b.relation) || compareUtf8(a.key, b.key);
}

function rowKey(relation: string, data: Record<string, unknown>): string {
  if (!Object.hasOwn(fields, relation)) throw new Error("Unknown sheet relation");
  const required = fields[relation as keyof typeof fields];
  const keys = Object.keys(data);
  const validName = relation === "name" && keys.length === 3 && required.every(key => Object.hasOwn(data, key)) &&
    Object.hasOwn(data, "scope");
  if (!validName && (keys.length !== required.length || !required.every(key => Object.hasOwn(data, key)))) {
    throw new Error("Invalid sheet record fields");
  }
  switch (relation) {
    case "meta": return "[]";
    case "tab": return canonical([data.sheetId]);
    case "name": return Object.hasOwn(data, "scope") ? canonical([data.name, data.scope]) : canonical([data.name]);
    default: return canonical([data.sheetId, data.row, data.col]);
  }
}

function encodeRow(relation: keyof typeof fields, data: Record<string, unknown>): Row {
  return { relation, key: rowKey(relation, data), body: canonical(data) };
}

function decodeRow({ relation, key, body }: Row): Record<string, unknown> {
  const value = parseCanonical(body);
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    throw new Error("Expected a sheet record");
  }
  const data = value as Record<string, unknown>;
  if (key !== rowKey(relation, data)) throw new Error("Sheet row key mismatch");
  return data;
}

function id({ relation, key }: RowId): string {
  return canonical([relation, key]);
}

function indexRows(rows: Row[]): Map<string, Row> {
  const index = new Map<string, Row>();
  for (const row of rows) {
    const key = id(row);
    if (index.has(key)) throw new Error("Duplicate sheet row");
    index.set(key, row);
  }
  return index;
}

export function toRows(state: Snapshot): Row[] {
  const { sheets, names, cells, spills, formats, ...meta } = state;
  const rows = [
    encodeRow("meta", meta),
    ...sheets.map((sheet, ordinal) => encodeRow("tab", { ...sheet, ordinal })),
    ...names.map(name => encodeRow("name", name)),
    ...cells.map(cell => encodeRow("cell", cell)),
    ...spills.map(spill => encodeRow("spill", spill)),
    ...(formats ?? []).map(format => encodeRow("format", format)),
  ].sort(compareRows);
  if (rows.some((row, i) => i > 0 && compareRows(rows[i - 1]!, row) === 0)) {
    throw new Error("Duplicate sheet row");
  }
  return rows;
}

function compareName(a: Name, b: Name): number {
  const byName = compareUtf8(a.name, b.name);
  if (byName) return byName;
  if (a.scope === b.scope) return 0;
  if (a.scope === undefined) return -1;
  if (b.scope === undefined) return 1;
  return a.scope - b.scope;
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Metadata | undefined;
  const tabs: Tab[] = [];
  const names: Name[] = [];
  const cells: Cell[] = [];
  const spills: Spill[] = [];
  const formats: Format[] = [];
  for (const row of indexRows(rows).values()) {
    const data = decodeRow(row);
    switch (row.relation) {
      case "meta": meta = data as Metadata; break;
      case "tab": tabs.push(data as Tab); break;
      case "name": names.push(data as Name); break;
      case "cell": cells.push(data as Cell); break;
      case "spill": spills.push(data as Spill); break;
      case "format": formats.push(data as Format); break;
    }
  }
  if (!meta || !tabs.length) throw new Error("Incomplete sheet projection");
  const sheets = tabs.sort((a, b) => a.ordinal - b.ordinal).map(({ ordinal, ...sheet }, i) => {
    if (ordinal !== i) throw new Error("Invalid tab ordinal");
    return sheet;
  });
  return {
    ...meta,
    sheets,
    names: names.sort(compareName),
    cells: cells.sort(compareAddr),
    spills: spills.sort(compareAddr),
    ...(formats.length ? { formats: formats.sort(compareAddr) } : {}),
  };
}

export function diffRows(before: Row[], after: Row[]): Patch[] {
  const previous = indexRows(before);
  const next = indexRows(after);
  const changes: Patch[] = [];
  for (const [key, row] of previous) {
    const body = next.get(key)?.body ?? null;
    if (body !== row.body) {
      changes.push({ relation: row.relation, key: row.key, before: row.body, after: body });
    }
  }
  for (const [key, row] of next) {
    if (!previous.has(key)) {
      changes.push({ relation: row.relation, key: row.key, before: null, after: row.body });
    }
  }
  return changes.sort(compareRows);
}

export function applyPatch(rows: Row[], patch: Patch[]): Row[] {
  const next = indexRows(rows);
  let previous: Patch | undefined;
  for (const change of patch) {
    const { relation, key, before, after } = change;
    if (before === after || (previous && compareRows(previous, change) >= 0)) {
      throw new Error("Expected a sorted patch of distinct changes");
    }
    const rowId = id(change);
    if ((next.get(rowId)?.body ?? null) !== before) throw new Error("Patch before-image mismatch");
    if (after === null) {
      next.delete(rowId);
    } else {
      const row = { relation, key, body: after };
      decodeRow(row);
      next.set(rowId, row);
    }
    previous = change;
  }
  return [...next.values()].sort(compareRows);
}
