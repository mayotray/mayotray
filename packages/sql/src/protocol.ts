import { compareRows, EngineError } from "@mayotray/host";
import type { Tx } from "@mayotray/host";
import type {
  Cell, Column, ColumnType, ExplainResult, MaterializedView, MutationDiff, QueryResult, Row, Scalar,
  Snapshot, SqlChange, Table,
} from "./types.js";

export const kitId = "mayotray.sql";
export const engineId = "mayotray.sql/1";

export function check(condition: unknown): asserts condition {
  if (!condition) throw new EngineError("EngineProtocol");
}

export function fields(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed();
}

function nonempty(value: unknown): value is string {
  return text(value) && value.length > 0;
}

function identifier(value: unknown): value is string {
  return text(value) && /^[A-Za-z_][A-Za-z0-9_ -]{0,63}$/.test(value) && !value.endsWith(" ");
}

const encoder = new TextEncoder();
const fold = (value: string) => value.replace(/[A-Z]/g, c => c.toLowerCase());

function columnName(value: unknown): value is string {
  return nonempty(value) && !value.startsWith(" ") && !value.endsWith(" ") &&
    !/[\u0000-\u001f\u007f]/.test(value) && encoder.encode(value).length <= 64;
}

export function rowId(value: unknown): value is string {
  if (!nonempty(value) || value.length > 128 || value.endsWith(" ")) return false;
  const bytes = encoder.encode(value);
  return bytes.length <= 128 && bytes.every(b => b >= 32 && b !== 127);
}

function list<T>(value: unknown, item: (entry: unknown) => entry is T): value is T[] {
  if (!Array.isArray(value)) return false;
  for (const entry of value) if (!item(entry)) return false;
  return true;
}

function ordered<T>(values: readonly T[], key: (value: T) => string): boolean {
  for (let i = 1; i < values.length; i++) {
    if (compareRows({ relation: "", key: key(values[i - 1]!) }, { relation: "", key: key(values[i]!) }) >= 0) return false;
  }
  return true;
}

export function tx(value: unknown): value is string {
  return text(value) && /^(0|[1-9][0-9]{0,19})$/.test(value) &&
    (value.length < 20 || value <= "18446744073709551615");
}

function i64(value: unknown): value is string {
  if (!text(value) || !/^(0|-?[1-9][0-9]{0,18})$/.test(value)) return false;
  const integer = BigInt(value);
  return BigInt.asIntN(64, integer) === integer;
}

export function scalar(value: unknown): value is Scalar {
  if (fields(value, "kind")) return value.kind === "blank";
  if (!fields(value, "kind", "value")) return false;
  switch (value.kind) {
    case "bool": return typeof value.value === "boolean";
    case "text": return text(value.value) && encoder.encode(value.value).length <= 65536;
    case "errorCode": return rowId(value.value) && !value.value.startsWith(" ") && !value.value.endsWith(" ");
    case "i64Decimal": return i64(value.value);
    case "floatBits": return text(value.value) && /^[0-9a-f]{16}$/.test(value.value);
    default: return false;
  }
}

function cell(value: unknown): value is Cell {
  if (scalar(value)) return true;
  if (!fields(value, "kind", "value") || value.kind !== "decimal" || !text(value.value)) return false;
  const decimal = value.value;
  return /^-?(0|[1-9][0-9]{0,28})(?:\.[0-9]{1,28})?$/.test(decimal) && !/^-0(?:\.0+)?$/.test(decimal) &&
    BigInt(decimal.replace("-", "").replace(".", "")) <= 79228162514264337593543950335n;
}

const columnKinds = { i64: "i64Decimal", decimal: "decimal", f64: "floatBits", text: "text", bool: "bool" } as const;
function column(value: unknown): value is Column {
  return fields(value, "name", "type") && columnName(value.name) && text(value.type) &&
    (value.type === "any" || Object.hasOwn(columnKinds, value.type));
}

function accepts(type: ColumnType, { kind }: Cell): boolean {
  return type === "any" || kind === "blank" || kind === "errorCode" || kind === columnKinds[type];
}

function row(value: unknown): value is Row {
  return fields(value, "id", "values") && rowId(value.id) && list(value.values, cell);
}

function table(value: unknown): value is Table {
  if (!fields(value, "name", "columns", "rows") || !identifier(value.name)) return false;
  const { columns, rows } = value;
  return list(columns, column) && columns.length > 0 && columns.length <= 64 &&
    new Set(columns.map(c => fold(c.name))).size === columns.length &&
    list(rows, row) && ordered(rows, r => r.id) &&
    rows.every(({ values }) => values.length === columns.length && values.every((c, i) => accepts(columns[i]!.type, c)));
}

function dependencies(value: unknown): value is string[] {
  return list(value, identifier) && ordered(value, name => name);
}

function resultSet({ columns, rows }: Record<string, unknown>): boolean {
  return list(columns, nonempty) && columns.length > 0 &&
    list(rows, (values): values is Cell[] => list(values, cell) && values.length === columns.length);
}

function view(value: unknown): value is MaterializedView {
  return fields(value, "name", "sql", "dependencies", "columns", "rows") &&
    identifier(value.name) && nonempty(value.sql) && encoder.encode(value.sql).length <= 16384 &&
    dependencies(value.dependencies) && resultSet(value);
}

function validDependencies(tables: Table[], views: MaterializedView[]): boolean {
  if (new Set([...tables, ...views].map(t => fold(t.name))).size !== tables.length + views.length) return false;
  const available = new Set(tables.map(t => t.name));
  const pending = new Map<string, number>();
  const consumers = new Map<string, string[]>();
  for (const { name, dependencies } of views) {
    if (available.has(name)) return false;
    if (!dependencies.length) available.add(name);
    else pending.set(name, dependencies.length);
    for (const source of dependencies) {
      const entries = consumers.get(source) ?? [];
      entries.push(name);
      consumers.set(source, entries);
    }
  }
  for (const source of available) {
    for (const name of consumers.get(source) ?? []) {
      const remaining = pending.get(name)! - 1;
      if (remaining === 0) {
        pending.delete(name);
        available.add(name);
      } else pending.set(name, remaining);
    }
  }
  return pending.size === 0;
}

export function metadata(value: unknown): value is Pick<Snapshot, "engine" | "schema" | "tx"> {
  return fields(value, "engine", "schema", "tx") && value.engine === engineId && value.schema === 1 && tx(value.tx);
}

export function snapshot(value: unknown): value is Snapshot {
  if (!fields(value, "engine", "schema", "tx", "sql_tables", "sql_views")) return false;
  const { sql_tables, sql_views, ...meta } = value;
  return metadata(meta) && list(sql_tables, table) && sql_tables.length <= 64 && ordered(sql_tables, t => t.name) &&
    list(sql_views, view) && sql_views.length <= 32 && ordered(sql_views, v => v.name) &&
    sql_views.every(v => v.rows.length <= 16384 && v.columns.length <= 64) &&
    sql_tables.reduce((sum, t) => sum + t.rows.length, 0) <= 16384 &&
    [...sql_tables, ...sql_views].reduce((sum, t) => sum + t.rows.length * t.columns.length, 0) <= 131072 &&
    validDependencies(sql_tables, sql_views);
}

function change(value: unknown): value is SqlChange {
  if (!fields(value, "element") || !fields(value.element, "named") ||
      !fields(value.element.named, "namespace", "key") || value.element.named.namespace !== kitId) return false;
  const { key } = value.element.named;
  if (!text(key)) return false;
  if (key.startsWith("view/")) return identifier(key.slice(5));
  if (key.startsWith("table/")) return identifier(key.slice(6));
  const separator = key.indexOf("/", 4);
  return key.startsWith("row/") && separator > 4 && identifier(key.slice(4, separator)) && rowId(key.slice(separator + 1));
}

function changes(value: unknown): value is SqlChange[] {
  return list(value, change) && ordered(value, c => c.element.named.key);
}

export function validateDiff(value: unknown, baseTx?: Tx, nextTx?: Tx): value is MutationDiff {
  if (!(fields(value, "v", "baseTx", "tx", "changedInputs", "recomputedDependents") && value.v === 1 &&
    tx(value.baseTx) && tx(value.tx) && BigInt(value.tx) === BigInt(value.baseTx) + 1n &&
    (baseTx === undefined || baseTx === value.baseTx) && (nextTx === undefined || nextTx === value.tx) &&
    changes(value.changedInputs) && changes(value.recomputedDependents))) return false;
  const changed = new Set(value.changedInputs.map(c => c.element.named.key));
  return value.recomputedDependents.every(c => c.element.named.key.startsWith("view/") && !changed.has(c.element.named.key));
}

export function queryResult(value: unknown): value is QueryResult {
  return fields(value, "tx", "columns", "rows") && tx(value.tx) && resultSet(value);
}

export function explainResult(value: unknown): value is ExplainResult {
  return fields(value, "tx", "dependencies", "steps") && tx(value.tx) &&
    dependencies(value.dependencies) && list(value.steps, nonempty);
}
