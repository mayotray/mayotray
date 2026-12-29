import type { Ctx, Tx } from "@mayotray/host";

export type WasmSource = WebAssembly.Module | BufferSource;

export type CellValue =
  | readonly ["text" | "int64" | "float64" | "date" | "select" | "ref", string]
  | readonly ["bool", boolean];

export type ColumnKind =
  | readonly ["text" | "int64" | "float64" | "bool" | "date"]
  | readonly ["select", readonly string[]]
  | readonly ["ref", string];

export type Column = {
  name: string;
  kind: ColumnKind;
  default: CellValue | null;
  onDelete: "restrict" | "setNull";
  required: boolean;
  unique: boolean;
};
export type ColumnInput = Pick<Column, "name" | "kind"> & Partial<Column>;

export type Cell = { column: string; value: CellValue };
export type Field = { column: string; value: CellValue | null };
export type Fields = readonly Field[] | Readonly<Record<string, CellValue | null>>;
export type TableRow = { id: string; cells: readonly Cell[] };

export type Predicate =
  | readonly ["eq" | "ne" | "lt" | "lte" | "gt" | "gte", string, CellValue]
  | readonly ["contains", string, string]
  | readonly ["in", string, readonly CellValue[]]
  | readonly ["isNull" | "isNotNull", string]
  | readonly ["and" | "or", ...Predicate[]]
  | readonly ["not", Predicate];

export type SortKey = {
  column: string;
  direction: "asc" | "desc";
  nulls: "first" | "last";
};
export type SortInput = Pick<SortKey, "column"> & Partial<SortKey>;
export type Aggregate =
  | { name: string; op: "count"; column: string | null }
  | { name: string; op: "sum" | "min" | "max" | "avg"; column: string };
export type AggregateInput = Aggregate | { name: string; op: "count"; column?: string | null };

export type ViewSpec = {
  name: string;
  filter: Predicate | null;
  sort: readonly SortKey[];
  select: readonly string[];
  limit: number | null;
  offset: number;
  groupBy: readonly string[];
  aggregates: readonly Aggregate[];
};
export type QuerySpec = Partial<Omit<ViewSpec, "sort" | "aggregates">> & {
  sort?: readonly SortInput[];
  aggregates?: readonly AggregateInput[];
};
export type ViewInput = QuerySpec & { name: string };

export type Group = { keys: readonly (CellValue | null)[]; values: readonly (CellValue | null)[] };
export type QueryResult = { tx: Tx } & ({ rows: readonly TableRow[] } | { groups: readonly Group[] });

export type Table = { name: string; columns: readonly Column[]; rows: readonly TableRow[]; views: readonly ViewSpec[] };
export type Snapshot = { schema: 1; engine: "mayotray.table/1"; tx: Tx; ctx: Ctx; tables: readonly Table[] };

export type AppendRowsEdit = {
  op: "appendRows";
  table: string;
  columns: readonly Pick<Column, "name" | "kind">[];
  rows: readonly { id: string | null; cells: readonly Cell[] }[];
};

export type Edit =
  | { op: "createTable"; name: string; columns: readonly ColumnInput[] }
  | { op: "dropTable"; name: string }
  | { op: "addColumn"; table: string; column: ColumnInput }
  | { op: "dropColumn"; table: string; column: string }
  | { op: "insertRow" | "upsertRow"; table: string; id: string; values: Fields }
  | AppendRowsEdit
  | { op: "updateRow"; table: string; id: string; patch: Fields }
  | { op: "deleteRow"; table: string; id: string }
  | { op: "defineView"; table: string; view: ViewInput }
  | { op: "dropView"; table: string; name: string };

export type RowChange = { table: string; id: string; before: TableRow | null; after: TableRow | null };
export type SchemaChange = { table: string; before: readonly Column[] | null; after: readonly Column[] | null };
export type ViewChange = { table: string; name: string; before: ViewSpec | null; after: ViewSpec | null };
export type MutationDiff = {
  v: 1;
  baseTx: Tx;
  tx: Tx;
  rows: readonly RowChange[];
  schemas: readonly SchemaChange[];
  views: readonly ViewChange[];
};
export type Mutation = { state: Snapshot; diff: MutationDiff };
