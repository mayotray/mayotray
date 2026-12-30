import { canonical, type Ctx } from "@mayotray/host";
import {
  compact, defaultBytes, encoder, hardBytes, hardLines, isNested, maxColumns, maxRows, maxSnapshotBytes,
  NumberToken, readRecords, refuse, TableInterchangeError, unsafeKey, type JsonObject, type JsonValue,
} from "./jsonl-parser.js";
import { fields, snapshot as isSnapshot } from "./snapshot.js";
import type { Cell, CellValue, Column, Edit, Snapshot, Table, TableRow } from "./types.js";

export { TableInterchangeError };
export type { TableInterchangeErrorCode } from "./jsonl-parser.js";

export type JsonlInput = string | Uint8Array | ArrayBuffer;
export type JsonlColumn =
  | { name: string; kind: "text" | "int64" | "bool" | "date" | "float64" }
  | { name: string; kind: "decimal"; scale?: number };
export type TableJsonlOptions = {
  tableName?: string;
  columns?: readonly JsonlColumn[];
  partial?: boolean;
  maxBytes?: number;
  maxLines?: number;
};
export type TableJsonlImportOptions = TableJsonlOptions & { ctx?: Ctx };
export type TableJsonlSource = Snapshot | Pick<Table, "columns" | "rows"> | readonly TableRow[];
export type JsonlLoss = {
  code: "NestedValueAsText" | "MixedValueAsText" | "AdditionalTable" | "SavedView" |
    "ColumnConstraints" | "UnsupportedColumn" | "RowIdentity";
  location: string;
  detail: string;
};
export type TableJsonlImport = { snapshot: Snapshot; edits: Edit[]; columns: JsonlColumn[]; losses: JsonlLoss[] };
export type TableJsonlExport = { bytes: Uint8Array<ArrayBuffer>; columns: JsonlColumn[]; losses: JsonlLoss[] };

const tableNameDefault = "Table1";
const nativeKinds = ["text", "int64", "bool", "date", "float64"] as const;
const defaultCtx: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const i64Min = -(1n << 63n);
const i64Max = (1n << 63n) - 1n;
const bits = /^[0-9a-f]{16}$/;

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 64 && !/[^A-Za-z0-9_-]/.test(value);
}

function columnName(value: unknown, details: Record<string, unknown>): asserts value is string {
  if (typeof value === "string" && unsafeKey(value)) refuse("UnsafeKey", { ...details, key: value });
  if (!identifier(value)) refuse("InvalidColumn", details);
}

function schema(columns: readonly JsonlColumn[]): JsonlColumn[] {
  if (!Array.isArray(columns) || columns.length > maxColumns) refuse("InvalidColumn", { max: maxColumns });
  const names = new Set<string>();
  return Array.from(columns, (column, index): JsonlColumn => {
    if (!column || typeof column !== "object") refuse("InvalidColumn", { index });
    const { name, kind } = column;
    columnName(name, { index });
    if (names.has(name)) refuse("InvalidColumn", { index, column: name, detail: "Duplicate column" });
    names.add(name);
    if (kind === "decimal") {
      const scale = column.scale === undefined ? 0 : column.scale;
      if (!Number.isInteger(scale) || scale < 0 || scale > 28) refuse("InvalidColumn", { index, column: name });
      return { name, kind, scale };
    }
    if (!nativeKinds.includes(kind) || Object.hasOwn(column, "scale")) refuse("InvalidColumn", { index, column: name });
    return { name, kind };
  });
}

function options(input: TableJsonlOptions) {
  if (!input || typeof input !== "object" || Array.isArray(input)) refuse("InvalidRequest");
  const { tableName, columns, partial = false, maxBytes = defaultBytes, maxLines = maxRows } = input;
  if (tableName !== undefined && !identifier(tableName) || typeof partial !== "boolean") refuse("InvalidRequest");
  for (const [key, value, max] of [["maxBytes", maxBytes, hardBytes], ["maxLines", maxLines, hardLines]] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > max) refuse("InvalidRequest", { option: key, max });
  }
  return { tableName, columns: columns === undefined ? undefined : schema(columns), partial, maxBytes, maxLines };
}

function utf8(input: JsonlInput, max: number): string {
  if (typeof input === "string") {
    if (input.length > max) refuse("LimitExceeded", { limit: "maxBytes", max });
    if (!input.isWellFormed()) refuse("InvalidUtf8");
    if (encoder.encode(input).length > max) refuse("LimitExceeded", { limit: "maxBytes", max });
    return input;
  }
  if (!(input instanceof Uint8Array || input instanceof ArrayBuffer)) refuse("InvalidRequest");
  if (input.byteLength > max) refuse("LimitExceeded", { limit: "maxBytes", max });
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input); } catch { refuse("InvalidUtf8"); }
}

function date(value: string): boolean {
  if (value.length !== 10 || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4)), month = Number(value.slice(5, 7)), day = Number(value.slice(8));
  const february = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return day >= 1 && day <= ([31, february, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0);
}

function decimal(text: string, invalid: () => never) {
  const match = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(text);
  if (!match || match[0].length !== text.length) return invalid();
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = match;
  const mantissa = whole + fraction;
  let start = 0, end = mantissa.length;
  while (start < end && mantissa[start] === "0") start++;
  if (start === end) return { digits: "0", sign: "", scale: 0 };
  while (mantissa[end - 1] === "0") end--;
  const scale = fraction.length - Number(exponent) - (mantissa.length - end);
  if (end - start > 19 || !Number.isSafeInteger(scale) || scale > 28 || scale < -18) return invalid();
  return { digits: mantissa.slice(start, end), sign, scale };
}

function minor(text: string, scale: number, invalid: () => never): string {
  const number = decimal(text, invalid);
  const padding = scale - number.scale;
  if (padding < 0 || number.digits.length + padding > 19 && number.digits !== "0") return invalid();
  if (number.digits === "0") return "0";
  const value = BigInt(number.sign + number.digits + "0".repeat(padding));
  if (value < i64Min || value > i64Max) return invalid();
  return value.toString();
}

function wireDecimal(text: string, scale: number): string {
  if (!scale) return text;
  const negative = text.startsWith("-");
  const digits = (negative ? text.slice(1) : text).padStart(scale + 1, "0");
  return `${negative ? "-" : ""}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function report(losses: JsonlLoss[], partial: boolean, loss: JsonlLoss) {
  if (!partial) refuse("UnsupportedFeature", loss);
  losses.push(loss);
}

function rowId(index: number) {
  return `r${String(index + 1).padStart(5, "0")}`;
}

type RecordLine = { record: JsonObject; line: number };

function inferredColumns(rows: RecordLine[], partial: boolean): JsonlColumn[] {
  const columns = new Map<string, Set<JsonlColumn["kind"]>>();
  for (const { record, line } of rows) {
    for (const name of Object.keys(record).sort()) {
      columnName(name, { line });
      if (!columns.has(name)) {
        if (columns.size >= maxColumns) refuse("LimitExceeded", { line, limit: "maxColumns", max: maxColumns });
        columns.set(name, new Set());
      }
      const kinds = columns.get(name)!;
      const value = record[name]!;
      if (value === null) continue;
      if (value instanceof NumberToken) {
        kinds.add("decimal");
      } else if (typeof value === "boolean") {
        kinds.add("bool");
      } else if (typeof value === "string") {
        kinds.add(date(value) ? "date" : "text");
      } else {
        if (!partial) refuse("UnsupportedFeature", {
          code: "NestedValueAsText", location: `/lines/${line}/${name}`, detail: "Nested JSON is not a table scalar",
        });
        kinds.add("text");
      }
    }
  }
  const scales = new Map<string, number>();
  for (const [name, kinds] of columns) {
    if (kinds.has("text")) kinds.delete("date");
    if (kinds.size > 1 && !partial) refuse("InvalidColumn", { column: name, detail: "Mixed JSON types" });
    if (kinds.size === 1 && kinds.has("decimal")) scales.set(name, 0);
  }
  if (scales.size) {
    for (const { record, line } of rows) {
      for (const name of Object.keys(record)) {
        const scale = scales.get(name);
        const value = record[name];
        if (scale === undefined || !(value instanceof NumberToken)) continue;
        const exact = decimal(value.text, () => refuse("InvalidValue", { line, column: name, expected: "exact signed 64-bit decimal" }));
        scales.set(name, Math.max(scale, exact.scale));
      }
    }
  }
  return [...columns.keys()].sort().map(name => {
    const kinds = columns.get(name)!;
    const scale = scales.get(name) ?? 0;
    const kind = kinds.size === 1 ? kinds.values().next().value! : "text";
    return kind === "decimal" ? (scale ? { name, kind, scale } : { name, kind: "int64" }) : { name, kind };
  });
}

function cell(value: Exclude<JsonValue, null>, column: JsonlColumn, line: number, losses: JsonlLoss[], partial: boolean): CellValue {
  const invalid = () => refuse("InvalidValue", { line, column: column.name, expected: column.kind });
  const location = `/lines/${line}/${column.name}`;
  if (isNested(value)) {
    if (column.kind !== "text") return invalid();
    report(losses, partial, { code: "NestedValueAsText", location, detail: "Serialized nested JSON to text" });
    return ["text", compact(value)];
  }
  switch (column.kind) {
    case "text":
      if (typeof value === "string") return ["text", value];
      report(losses, partial, { code: "MixedValueAsText", location, detail: "Serialized a non-text scalar to text" });
      return ["text", compact(value)];
    case "date": return typeof value === "string" && date(value) ? ["date", value] : invalid();
    case "bool": return typeof value === "boolean" ? ["bool", value] : invalid();
    case "float64":
      return typeof value === "string" && value.length === 16 && bits.test(value) ? ["float64", value] : invalid();
    case "int64":
    case "decimal": {
      const text = value instanceof NumberToken ? value.text : value;
      if (typeof text !== "string") return invalid();
      return ["int64", minor(text, column.kind === "decimal" ? column.scale ?? 0 : 0, invalid)];
    }
  }
}

export function importJsonl(input: JsonlInput, configuration: TableJsonlImportOptions = {}): TableJsonlImport {
  try {
    const config = options(configuration);
    const name = config.tableName ?? tableNameDefault;
    const ctx = configuration.ctx === undefined ? { ...defaultCtx } : configuration.ctx;
    const snapshot: Snapshot = { schema: 1, engine: "mayotray.table/1", tx: "0", ctx, tables: [] };
    if (!isSnapshot(snapshot)) refuse("InvalidRequest", { option: "ctx" });
    const data: RecordLine[] = [];
    readRecords(utf8(input, config.maxBytes), config.maxLines, (record, line) => {
      if (data.length >= maxRows) refuse("LimitExceeded", { line, limit: "maxRows", max: maxRows });
      data.push({ record, line });
    });
    const columns = config.columns ?? inferredColumns(data, config.partial);
    const ordered = [...columns].sort((a, b) => compare(a.name, b.name));
    const byName = new Map(ordered.map(column => [column.name, column]));
    const native: Column[] = ordered.map(({ name, kind }) => ({
      name, kind: [kind === "decimal" ? "int64" : kind], default: null, onDelete: "restrict", required: false, unique: false,
    }));
    const table: Table = { name, columns: native, rows: [], views: [] };
    snapshot.tables = [table];
    let snapshotBytes = encoder.encode(canonical(snapshot)).length;
    const losses: JsonlLoss[] = [];
    const rows = data.map(({ record, line }, index): TableRow => {
      const cells: Cell[] = [];
      for (const key of Object.keys(record).sort()) {
        const column = byName.get(key);
        if (!column) refuse("InvalidColumn", { line, column: key.slice(0, 64), detail: "Column is not in the explicit schema" });
        const value = record[key]!;
        if (value !== null) cells.push({ column: key, value: cell(value, column, line, losses, config.partial) });
      }
      const row = { id: rowId(index), cells };
      snapshotBytes += (index ? 1 : 0) + encoder.encode(canonical(row)).length;
      if (snapshotBytes > maxSnapshotBytes) refuse("LimitExceeded", { line, limit: "maxSnapshotBytes", max: maxSnapshotBytes });
      return row;
    });
    table.rows = rows;
    const edits: Edit[] = [{ op: "createTable", name, columns: native }];
    if (rows.length) edits.push({
      op: "appendRows", table: name, columns: native.map(({ name, kind }) => ({ name, kind })), rows,
    });
    return { snapshot, edits, columns, losses };
  } catch (error) {
    if (error instanceof TableInterchangeError) throw error;
    return refuse("InvalidRequest");
  }
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isRowArray(source: TableJsonlSource): source is readonly TableRow[] {
  return Array.isArray(source);
}

export function exportJsonl(source: TableJsonlSource, configuration: TableJsonlOptions = {}): TableJsonlExport {
  try {
    const { tableName, columns: supplied, partial, maxLines, maxBytes } = options(configuration);
    const losses: JsonlLoss[] = [];
    if (!source || typeof source !== "object") refuse("InvalidSource");
    const columnsByName = new Map<string, Column>();
    let rows: readonly TableRow[];
    let columns = supplied;
    if (isRowArray(source)) {
      if (!columns) refuse("InvalidColumn", { detail: "Rows require an explicit schema" });
      rows = source;
    } else {
      let selected: Pick<Table, "columns" | "rows">;
      if ("tables" in source) {
        if (!isSnapshot(source) || source.tables.length > maxColumns) refuse("InvalidSource");
        const tables = [...source.tables].sort((a, b) => compare(a.name, b.name));
        const names = new Set<string>();
        for (const table of tables) {
          if (!identifier(table.name) || names.has(table.name)) refuse("InvalidSource");
          names.add(table.name);
        }
        const table = tableName === undefined ? tables[0] : tables.find(table => table.name === tableName);
        if (!table) refuse("InvalidSource", tableName === undefined ? {} : { table: tableName });
        selected = table;
        for (const other of tables) {
          if (other !== table) report(losses, partial, {
            code: "AdditionalTable", location: `/tables/${other.name}`, detail: "Omitted a table",
          });
        }
      } else {
        selected = source;
      }
      if ("views" in selected) {
        if (!Array.isArray(selected.views) || selected.views.length > maxColumns) refuse("InvalidSource");
        for (const view of [...selected.views].sort((a, b) => compare(a.name, b.name))) {
          if (!identifier(view.name)) refuse("InvalidSource");
          const location = "name" in selected && identifier(selected.name)
            ? `/tables/${selected.name}/views/${view.name}` : `/views/${view.name}`;
          report(losses, partial, { code: "SavedView", location, detail: "Omitted a saved view" });
        }
      }
      if (!Array.isArray(selected.columns) || selected.columns.length > maxColumns) refuse("InvalidSource");
      const nativeColumns: readonly Column[] = selected.columns;
      const projected: JsonlColumn[] = [];
      for (const column of [...nativeColumns].sort((a, b) => compare(a.name, b.name))) {
        if (!fields(column, "name", "kind", "default", "onDelete", "required", "unique")) refuse("InvalidSource");
        const { name, kind } = column;
        columnName(name, {});
        if (columnsByName.has(name) || !Array.isArray(kind)) refuse("InvalidSource", { column: name });
        columnsByName.set(name, column);
        const tag = kind[0];
        const location = `/columns/${name}`;
        if (tag === "select" || tag === "ref") {
          if (kind.length !== 2 || (tag === "select" ? !Array.isArray(kind[1]) : !identifier(kind[1]))) {
            refuse("InvalidSource", { column: name });
          }
          report(losses, partial, { code: "UnsupportedColumn", location, detail: `Projected ${tag} values to text` });
          projected.push({ name, kind: "text" });
        } else {
          if (kind.length !== 1 || !nativeKinds.includes(tag)) refuse("InvalidSource", { column: name });
          projected.push({ name, kind: tag });
        }
        if (typeof column.required !== "boolean" || typeof column.unique !== "boolean" ||
            column.onDelete !== "restrict" && column.onDelete !== "setNull" || column.default === undefined) {
          refuse("InvalidSource", { column: name });
        }
        if (column.default !== null || column.required || column.unique || column.onDelete !== "restrict") {
          report(losses, partial, { code: "ColumnConstraints", location, detail: "Omitted column defaults or constraints" });
        }
      }
      const kinds = new Map(projected.map(column => [column.name, column.kind]));
      if (columns && (columns.length !== projected.length || columns.some(column =>
        kinds.get(column.name) !== (column.kind === "decimal" ? "int64" : column.kind)))) {
        refuse("InvalidColumn", { detail: "Export schema must match every projected column" });
      }
      columns ??= projected;
      rows = selected.rows;
    }
    if (!Array.isArray(rows)) refuse("InvalidSource");
    const max = Math.min(maxRows, maxLines);
    if (rows.length > max) refuse("LimitExceeded", { limit: maxLines < maxRows ? "maxLines" : "maxRows", max });
    const ordered = [...rows].sort((a, b) => compare(a.id, b.id));
    const names = new Set(columns.map(column => column.name));
    const keys = columns.map(column => `${JSON.stringify(column.name)}:`);
    const lines: string[] = [];
    let line = "";
    let size = 0;
    function write(part: string) {
      if (part.length > maxBytes - size || (size += encoder.encode(part).length) > maxBytes) {
        refuse("LimitExceeded", { limit: "maxBytes", max: maxBytes });
      }
      line += part;
    }
    for (const [index, row] of ordered.entries()) {
      if (!identifier(row.id) || row.id === ordered[index - 1]?.id || !Array.isArray(row.cells) || row.cells.length > maxColumns) {
        refuse("InvalidSource", { row: index + 1 });
      }
      if (row.id !== rowId(index)) report(losses, partial, {
        code: "RowIdentity", location: `/rows/${row.id}`, detail: `Reimport will assign ${rowId(index)}`,
      });
      const cells = new Map<string, CellValue>();
      for (const { column, value } of row.cells) {
        if (!names.has(column) || cells.has(column)) refuse("InvalidSource", { row: row.id, column });
        cells.set(column, value);
      }
      write("{");
      for (const [i, column] of columns.entries()) {
        const value = cells.has(column.name)
          ? encodeCell(cells.get(column.name), column, columnsByName.get(column.name), row.id, maxBytes, maxBytes - size)
          : "null";
        write(`${i ? "," : ""}${keys[i]}${value}`);
      }
      write("}\n");
      lines.push(line);
      line = "";
    }
    return { bytes: encoder.encode(lines.join("")), columns, losses };
  } catch (error) {
    if (error instanceof TableInterchangeError) throw error;
    return refuse("InvalidSource");
  }
}

function encodeCell(value: unknown, column: JsonlColumn, native: Column | undefined, row: string, max: number, remaining: number): string {
  const invalid = () => refuse("InvalidSource", { row, column: column.name });
  const kind = native?.kind[0] ?? (column.kind === "decimal" ? "int64" : column.kind);
  if (!Array.isArray(value) || value.length !== 2 || value[0] !== kind) return invalid();
  const payload: unknown = value[1];
  if (kind === "bool") return typeof payload === "boolean" ? String(payload) : invalid();
  if (typeof payload !== "string" || !payload.isWellFormed()) return invalid();
  if (kind === "int64") {
    if (payload.length > 20 || !/^(?:0|-?[1-9][0-9]*)(?![\s\S])/.test(payload)) return invalid();
    const number = BigInt(payload);
    if (number < i64Min || number > i64Max) return invalid();
    return wireDecimal(payload, column.kind === "decimal" ? column.scale ?? 0 : 0);
  }
  if (kind === "float64" && (payload.length !== 16 || !bits.test(payload)) || kind === "date" && !date(payload) ||
      kind === "ref" && !identifier(payload) || native?.kind[0] === "select" && !native.kind[1].includes(payload)) return invalid();
  if (payload.length > remaining) refuse("LimitExceeded", { limit: "maxBytes", max });
  return JSON.stringify(payload);
}
