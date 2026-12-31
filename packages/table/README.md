# @mayotray/table

Use Table when you need to ask what a typed data change would do **before** granting permission to make it. The same deterministic Wasm validates a dry run and a durable commit. For analytical SQL, a dataset larger than the snapshot limit, or a write that belongs in an existing system of record, use that system instead.

**Role:** Table is a primitive (`kind: "primitive"` in the MIT npm package manifest). The browser-clean root accepts Wasm bytes or a compiled module; `/node` reads the installed `@mayotray/table/wasm/table.wasm`.

Install the SDK with `npm install @mayotray/table`.
The worked examples also import `@mayotray/host`, and the durable example imports
`@mayotray/brain`. Install those packages directly when using those examples.

## First check: a value JavaScript numbers cannot represent

```ts
import { createTable, int64 } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";

const table = createTable(loadTableWasm());
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const initial = table.init({ ctx }).state;
const { state } = table.apply({
  state: initial, baseTx: initial.tx, ctx,
  edits: [
    { op: "createTable", name: "orders", columns: [{ name: "cents", kind: ["int64"], required: true }] },
    { op: "insertRow", table: "orders", id: "o1", values: { cents: int64(9007199254740993n) } },
  ],
});
console.log(JSON.stringify(table.query({ state, table: "orders" })));
// {"rows":[{"cells":[{"column":"cents","value":["int64","9007199254740993"]}],"id":"o1"}],"tx":"1"}
```

Both factories accept caller-loaded Wasm bytes or a reusable `WebAssembly.Module`. The bundled asset is exported at `@mayotray/table/wasm/table.wasm`; `tableWasmUrl` resolves to the same file. In browsers, serve the asset and pass bytes from a fetch you control. On platforms with precompiled Wasm imports, pass that module. No particular filesystem, network, or bundler is part of the execution contract.

The pure client passes snapshots explicitly: `validate({ state })`, `apply({ state, baseTx, ctx, edits })`, `query({ state, table, spec? })`, `queryView({ state, table, name })`, `transition({ state, baseTx, ctx, target })`, and `fork({ state })`. Domain refusals throw `HostError` with a `code` and structured `details`; ABI failures or traps throw `EngineError`.

## Worked Edge-Case Examples

**A restricted reference must not delete the parent—or keep earlier writes from the rejected batch.** Starting from `initial` and using the `table` and `ctx` above:

```ts
import { HostError } from "@mayotray/host";

const seeded = table.apply({ state: initial, baseTx: "0", ctx, edits: [
  { op: "createTable", name: "projects", columns: [] },
  { op: "createTable", name: "tasks", columns: [{ name: "project", kind: ["ref", "projects"] }] },
  { op: "insertRow", table: "projects", id: "p1", values: {} },
  { op: "insertRow", table: "tasks", id: "t1", values: { project: ["ref", "p1"] } },
] }).state;

try {
  table.apply({ state: seeded, baseTx: "1", ctx, edits: [
    { op: "insertRow", table: "projects", id: "p2", values: {} },
    { op: "deleteRow", table: "projects", id: "p1" },
  ] });
} catch (error) {
  if (!(error instanceof HostError)) throw error;
  console.log(error.code, error.details); // ReferentialIntegrityViolation { editIndex: 1 }
}
console.log(table.query({ state: seeded, table: "projects" }));
// { rows: [{ cells: [], id: "p1" }], tx: "1" }
```

Clear the reference first, then delete the project, if that is the business rule. For an optional ref declared with `onDelete: "setNull"`, the engine instead removes its cell on parent-row deletion; it does not delete the task. A required ref cannot use `setNull`. Edits run in order and constraints are checked after each edit, so putting the clear after the deletion still fails.

**Omitted and explicitly null are different.** On insert, an omitted field uses its column default if one exists. A supplied `null` suppresses the default and stores no cell; it fails for a required column. On update, omission leaves the cell alone and `null` clears it. Use `filter: ["isNull", "project"]` to find absent cells; comparison predicates do not match absent cells.

**Check aggregates instead of coercing them.** With the single order above, this returns `{ groups: [{ keys: [], values: [["int64", "1"], ["int64", "9007199254740993"]] }], tx: "1" }`:

```ts
table.query({ state, table: "orders", spec: { aggregates: [
  { name: "n", op: "count" },
  { name: "total", op: "sum", column: "cents" },
] } });
```

If a signed integer sum overflows, the engine refuses with `AggregateOverflow`; it does not wrap. `float64(-0)` encodes `["float64", "8000000000000000"]`; use the hex tag directly when the exact IEEE-754 payload is part of your data. Sort direction defaults to ascending, nulls default to last, and tied rows sort by ID.

## Durable revisions

The Table guest has no storage or Brain entrypoints. Pass a real `BrainPort` and `StorageAdapter` to `createDurableTable`. This Node/Bun example obtains the port from `@mayotray/brain`. Use a persistent adapter rather than `MemoryStorage` when data must survive a process restart.

```ts
import { MemoryStorage } from "@mayotray/host";
import { createDurableTable } from "@mayotray/table";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";

const brain = createBrain({ wasm: loadBrainWasm() });
const book = createDurableTable(loadTableWasm(), {
  doc: "tenant-a/orders", actor: "operator-1", brain,
  storage: new MemoryStorage(), sampleContext: () => ctx,
  authorize: ({ doc, actor }) => doc === "tenant-a/orders" && actor === "operator-1",
});
await book.create({ requestId: "create-orders" });
const receipt = await book.apply({ requestId: "schema-v1", baseTx: "0", edits: [
  { op: "createTable", name: "orders", columns: [{ name: "cents", kind: ["int64"] }] },
] });
console.log(JSON.parse(receipt).value.tx); // "1"
console.log(await book.snapshot({ at: "0" })); // revision and pre-schema snapshot
```

`create`, `apply`, `revertTo`, `undo`, and `fork` return the host's canonical receipt text. Retry the same request ID **and payload**, including the original base transaction, after an ambiguous outcome; a different payload under the same request ID is refused. `changesSince` and non-truncated receipts report journal deltas as tagged `schema`, `row`, and `view` entries in `changedInputs`. To undo a bad revision without rolling back a downstream cursor, call `revertTo({ requestId, baseTx, tx: historicalTx })`; it commits a new revision. Read historical state with `snapshot({ at })`, `query({ table, spec, at })`, or `queryView({ table, name, at })`.

For strict history, pass `compileBuild(loadTableWasm())` from `@mayotray/host` as the Wasm input to `createDurableTable`. Its options forward `requireBuild`, `archive`, and `resolveKit`. Use `book.reexecute(slice, { start, end })` with trusted commit pins for replay without live writes.

## Install the Blood library

From your Blood 0.0.28 project, run:

```sh
blood pkg add --path blood/mayotray_table --name mayotray.table github:mayotray/mayotray@v0.0.28-rev.1
blood pkg fetch && blood check
```

## Trust Boundary

The engine checks types, constraints and exact tagged values against the supplied snapshot. A successful query or dry run does not authorize a write or validate the business meaning of the data. The host owns trusted build and commit pins, authenticated authorization, durable storage and transport.

## Verified to Do What?

| Checked for this build | Not claimed |
| --- | --- |
| The packaged Blood 0.0.28 release guest has zero imports. Tests execute the bundled Wasm through `@mayotray/host`. | An audit or signature of every Wasm file supplied by a caller; authorization to install, execute, or send data. |
| The fixtures exercise exact tagged values, sparse null/default behavior, atomic constraint refusals, sorting, and aggregate overflow. | SQL equivalence, numeric rounding policy for your business, or correctness of your source data. Check the outcomes you care about on your own fixtures. |
| The host adapter and real Brain port exercise revision stamps, cold receipt replay, historical queries, and forward reversals. | A signed audit log, cross-document atomicity, unbounded history, or durable disks when using `MemoryStorage`. Validate your storage and authorization choices. |
| v1 bounds snapshots to 2 MiB, edit batches to 4,096 entries, and read results to 10,000 rows or groups; a work or frame limit can refuse a smaller input. Context accepts `UTC` with `tzVersion` of `2026e` or `2026f`. | Timezone conversion, unlimited table sizes, or production latency guarantees. |

To reproduce the package checks in the mayotray workspace: build the workspace packages with `pnpm build`, then run `pnpm --filter @mayotray/table test`. The Table build injects the linker flag only into an isolated Blood workspace; no Wasm or generated files are checked in.

## CSV import and export (opt-in)

Use the separate `mayotray.csv` codec to exchange **one table** as UTF-8 records. The browser-clean `@mayotray/table/csv` entry accepts caller-supplied Wasm; the `/csv/node` loader below reads the packaged codec. The Table engine itself does not parse CSV.

```ts
import { createTable } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { createTableCsvCodec } from "@mayotray/table/csv";
import { loadTableCsvWasm } from "@mayotray/table/csv/node";

const csv = createTableCsvCodec({ wasm: loadTableCsvWasm() });
const options = {
  tableName: "sales",
  columns: [
    { name: "sku", kind: "text" },
    { name: "amount", kind: "decimal", scale: 2 },
    { name: "posted", kind: "date" },
  ],
} as const;
const { snapshot } = csv.import("sku,amount,posted\r\n007,90071992547409.93,2024-02-29\r\n", options);
const table = createTable(loadTableWasm());
console.log(table.query({ state: snapshot, table: "sales" })); // amount: ["int64","9007199254740993"]
const { bytes } = csv.export(snapshot, options);
console.log(new TextDecoder().decode(bytes)); // original field order and decimal scale
```

Import accepts a string, `Uint8Array` or `ArrayBuffer`. The default is comma-delimited with a header and a new `Table1` at transaction `"0"`. Set `delimiter` to `";"` or `"\t"` for other dialects. Table and column names must be unique within their scope and match `[A-Za-z0-9_-]{1,64}`. With `header: false`, the first record is data and names default to `C1`, `C2`, … . An explicit `columns` list must cover every field and match the header in order. Without it, import keeps nonempty fields as text, including leading zeros. Empty fields mean absent cells, even when quoted.

Use `int64` for signed integers, `decimal` for exact signed 64-bit minor units (scale 0–28, default 0), `bool` for `true`/`false`, `date` for `YYYY-MM-DD`, and `timestamp` for RFC 3339 text with an explicit offset in Blood's timestamp range. No floating-point conversion, rounding or timezone normalization occurs. Keep the column definitions with your data: native Table stores decimals as integers and timestamps as text. Export defaults to native name order and native values; supply `columns` again for the intended order and scale. Generated headerless `C1`…`Cn` columns export in numeric order with `header: false`.

### Map headers and append chunks

Strict CSV import refuses `Order ID` with `InvalidHeader`, the offending value in `detail` and its **one-based** location, e.g. `/rows/1/2`. Direct `createTable` edits remain strict: an invalid or duplicate column gives `InvalidEdit` with `details.column`, `columnIndex` and `editIndex` (both indices **zero-based**, before sorting).

`normalizeHeaders: true` on import or append requires a header. The codec lowercases ASCII letters, joins runs of ASCII letters and digits with `_`, falls back to `column_N` when no such run remains, and limits names to 64 bytes. In source order, the first occurrence keeps its name; later collisions get the first free `_2`, `_3`, … suffix, shortening the base if necessary. For example:

```ts
const mapped = csv.import("Order ID,Order-ID\n001,002", { normalizeHeaders: true });
console.log(mapped.headerMapping);
// [{ column: 1, original: "Order ID", normalized: "order_id", collision: false },
//  { column: 2, original: "Order-ID", normalized: "order_id_2", collision: true }]
```

Use the **normalized** names in `columns`. Keep the mapping alongside the source: it is separate from `losses`, and the native snapshot and export use only the normalized names. Review collisions before accepting data.

`csv.appendRows` converts one complete CSV chunk into a native `appendRows` edit; it does not write anything. Split only at **record boundaries**, not arbitrary newlines inside quoted fields. Repeat the same header in each chunk, or use `header: false` and the same explicit columns for headerless chunks. Pass all edits to one `apply` to commit together:

```ts
const config = { tableName: "orders", normalizeHeaders: true } as const;
const first = csv.import("Order ID,Note\n001,ready", config);
const chunks = ["Order ID,Note\n002,\"two\nlines\"", "Order ID,Note\n003,done"];
const edits = chunks.map(chunk => {
  const part = csv.appendRows(chunk, config);
  if (JSON.stringify(part.headerMapping) !== JSON.stringify(first.headerMapping)) {
    throw new Error("Header mapping changed");
  }
  return part.edit;
});
const appended = table.apply({
  state: first.snapshot, baseTx: first.snapshot.tx, ctx: first.snapshot.ctx, edits,
});
console.log(appended.diff.rows.map(row => row.id)); // ["r00002", "r00003"]
```

For an existing durable table, pass the same native edits to `book.apply({ requestId, baseTx, edits })`. The journal contains typed rows, not CSV. One `apply` is atomic; separate successful calls are separate revisions. Each edit must declare the destination's complete native column names and kinds in canonical name order, even for all-empty fields. Rows carry canonical sparse `cells`; an absent cell means null, not a request for a default. The engine validates required, unique and reference constraints across the whole chunk. A rejected edit discards the entire batch.

By default a chunk carries `id: null` for each row. Table assigns `r00001`, `r00002`, … after the largest existing `r` plus five digits, including earlier chunks in the transaction. These IDs reflect the current snapshot, not a permanent counter. Supply `ids: ["order-a", "order-b"]` to `csv.appendRows` for stable host-chosen IDs, one per data record. Invalid or duplicate IDs never overwrite rows. Empty chunks and automatic ID exhaustion after `r99999` refuse.

### CSV Trust Boundary

CSV carries field values, not a native backup. Keep the canonical snapshot for history, identity and replay. Formula-like text is inert on import and append. Export selects `tableName` or the first table. By default a `CsvRefusal` stops unrepresentable exports, including extra tables, saved views, constraints, custom row IDs, explicit empty text and formula-injection risks. With `partial: true`, inspect **every** `{ code, location, detail }` in `losses` before using the result, including each chunk's losses before applying edits. Select labels and reference IDs can be projected as text and float64 values as unsigned bit patterns only with disclosure. Invalid types, inexact amounts, malformed native state and resource limits remain hard refusals. The host owns schema choice, authorization and publication policy.

Each CSV input or output is bounded to 1 MiB, 10,000 records (including the header), 256 fields per record and 32,767 decoded UTF-8 bytes per field. Table import, each append chunk and export allow 64,000 fields including headers. The resulting table still has at most 10,000 rows and the entire snapshot must fit 2 MiB. Chunking does not bypass these bounds, the transaction work and frame budgets, or the 32,768-loss ceiling. A compact CSV can exceed the snapshot limit after expansion; import reports `LimitExceeded` at `/snapshot`.

`csv.scan(bytes, { offset: 100, limit: 10 })` validates every record, but returns only the requested data rows, `header`, `width`, `total` and `losses`. Offset is zero-based and excludes the header; limit is 0–256 (default 50). Scan checks structure, not native column types. Partial mode reports UTF-8 BOM removal and each ragged row padded with empty fields or truncated to the first record's width. Corrections include records outside the window. Malformed quotes, NULs and invalid UTF-8 always refuse. Scan and strict import reject empty or duplicate headers. Export writes CRLF and partial mode prefixes risky fields with an apostrophe. The data-only tool catalog is `@mayotray/table/csv/tools.json`.

From your Blood 0.0.28 project, run:

```sh
blood pkg add --path blood/mayotray_csv --name mayotray.csv github:mayotray/mayotray@v0.0.28-rev.1
blood pkg fetch && blood check
```

## JSON Lines import and export (opt-in)

Use `@mayotray/table/jsonl` to exchange one table as UTF-8 JSON Lines (`.jsonl` or `.ndjson`). The codec runs without Wasm or platform-specific modules. Use the Table engine to validate, query or apply the results:

```ts
import { createTable } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { importJsonl, exportJsonl } from "@mayotray/table/jsonl";

const table = createTable(loadTableWasm());
const source = '{"sku":"007","amount":90071992547409.93,"posted":"2024-02-29"}\n{"sku":"008","amount":1}\n';
const { snapshot, edits, columns } = importJsonl(source, { tableName: "sales" });
console.log(table.query({ state: snapshot, table: "sales" }));
// Row r00001 stores amount as ["int64", "9007199254740993"].
const { bytes } = exportJsonl(snapshot, { columns });
console.log(new TextDecoder().decode(bytes));
// {"amount":90071992547409.93,"posted":"2024-02-29","sku":"007"}
// {"amount":1.00,"posted":null,"sku":"008"}

// Alternatively, apply the detached edits (createTable and appendRows) to a
// state that doesn't already contain "sales", or use the snapshot directly.
const initial = table.init({ ctx: snapshot.ctx }).state;
table.apply({ state: initial, baseTx: initial.tx, ctx: snapshot.ctx, edits });
```

- Import takes a string, `Uint8Array` or `ArrayBuffer`. An initial UTF-8 BOM, blank lines, LF and CRLF are accepted. Every nonblank line must be one object; absent keys and `null` both become absent cells. Keys must be unique valid Table column names (`[A-Za-z0-9_-]{1,64}`); `__proto__`, `constructor` and `prototype` are refused at any depth.
- Without `columns`, import uses the union of all keys in lexical order. Numeric columns use signed 64-bit integers, or exact scaled signed 64-bit minor units with the smallest common scale (0–28). Numeric spelling and the sign of zero are not retained. Boolean columns remain booleans; a string column becomes a date only when all its non-null values are valid `YYYY-MM-DD` dates. All-null columns default to text. Quoted numbers are text unless an explicit numeric schema says otherwise.
- Supply `{ columns: [{ name: "amount", kind: "decimal", scale: 2 }] }` to fix types and scale. Other kinds are `text`, `int64`, `bool`, `date` and `float64` (the latter accepts a string of exactly 16 lowercase hex digits for its IEEE-754 bits). Decimals and integers may use JSON number tokens or quoted number syntax with explicit numeric columns. Values outside signed 64-bit range or not exactly representable at the requested scale are refused, not rounded. Pass the original UTF-8 through the codec: parsing numeric tokens through JavaScript `Number` first can already lose precision.
- Export accepts a snapshot, a table, or bare typed rows with `columns`. It selects the named or lexically first table, orders rows by ID, and writes compact objects with a final LF per row. Column order is lexical or the explicit `columns` order. Keep the returned `columns` alongside the data and pass them on reimport; JSONL alone does not carry types for all-null columns, float bits, or fixed decimal scale. Native Table does not store the scale, so pass the original schema back to `exportJsonl` to restore decimal points.
- Strict mode refuses nested cells, mixed scalar types in an inferred column, and exports that would discard additional tables, saved views, non-default column constraints or row IDs other than the generated sequence `r00001`, `r00002`, etc. It also refuses projecting select labels and reference IDs to plain text. With `partial: true`, review each `{ code, location, detail }` in `losses`. Nested values become compact JSON text in text columns; mixed inferred columns become text with a loss for each non-string value. A supplied text column permits the same disclosed coercions. Other explicit type mismatches, malformed input, duplicate or unsafe keys and resource overruns always throw `TableInterchangeError` (a `HostError` with a `code` and structured `details`).

Import and output default to 8 MiB (`maxBytes` can be 1 byte to 32 MiB) and 10,000 physical lines (`maxLines` can be 1 to 100,000, including blank lines on import). Import also caps JSON nesting at 32, parsed values at 500,000, Table rows at 10,000, columns at 256 and the encoded native snapshot at 2 MiB. Line numbers in diagnostics are one-based. The data-only catalog is `@mayotray/table/jsonl/tools.json`. In the workspace, `pnpm --filter @mayotray/table test:jsonl-parity` checks the offline tarballs and runs the same fixture on Node 24, Bun 1.4 and a browser-targeted bundle.

JSONL is a data projection, not a native backup: keep canonical snapshots for transaction history, identity, saved views and replay. The host still owns schema choice, authorization and publication.
