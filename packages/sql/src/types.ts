import type { Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;
export type Scalar =
  | { kind: "blank" }
  | { kind: "bool"; value: boolean }
  | { kind: "text"; value: string }
  | { kind: "i64Decimal"; value: string }
  | { kind: "floatBits"; value: string }
  | { kind: "errorCode"; value: string };
export type Cell = Scalar | { kind: "decimal"; value: string };
export type ColumnType = "i64" | "decimal" | "f64" | "text" | "bool" | "any";
export type Column = { name: string; type: ColumnType };
export type Row = { id: string; values: readonly Cell[] };
export type Table = { name: string; columns: readonly Column[]; rows: readonly Row[] };
type ResultSet = { columns: readonly string[]; rows: readonly (readonly Cell[])[] };
export type MaterializedView = ResultSet & { name: string; sql: string; dependencies: readonly string[] };
export type Snapshot = {
  engine: "mayotray.sql/1";
  schema: 1;
  tx: Tx;
  sql_tables: readonly Table[];
  sql_views: readonly MaterializedView[];
};
export type Edit =
  | { op: "putTable"; table: Table }
  | { op: "upsert"; table: string; row: Row }
  | { op: "delete"; table: string; id: string }
  | { op: "saveView"; name: string; sql: string }
  | { op: "drop"; name: string };
export type SqlSelectorKey = `table/${string}` | `row/${string}/${string}` | `view/${string}`;
export type SqlChange<Key extends SqlSelectorKey = SqlSelectorKey> = {
  element: { named: { namespace: "mayotray.sql"; key: Key } };
};
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  changedInputs: readonly SqlChange[];
  recomputedDependents: readonly SqlChange<`view/${string}`>[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
export type QueryResult = ResultSet & { tx: Tx };
export type ExplainResult = { tx: Tx; dependencies: readonly string[]; steps: readonly string[] };
