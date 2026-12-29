# mayotray.sql

An experimental, storage-independent relational primitive. The core consumes a
schema-1 snapshot and returns a value or a structured refusal. It has no
filesystem, clock, database driver or other host capability. The public Blood
database packages do not expose a standalone query parser; this core binds its
own bounded expression arena against typed rows. `decimal` supplies checked
decimal operations and `graph` orders materializations.

```blood
let loaded = mayotray.sql.apply(mayotray.sql.init(), 0, [
    .PutTable { table: mayotray.sql.Table {
        name: "orders",
        columns: [mayotray.sql.Column { name: "qty", r#type: "i64" }],
        rows: [mayotray.sql.Row { id: "a", values: [.I64Decimal { value: "3" }] }]
    } }
])?
let result = mayotray.sql.query(loaded.state, "SELECT sum(qty) AS units FROM orders")?
```

`query` and `explain` accept an optional vector of `Cell` values for `?`
parameters. `explain` binds without evaluating the proposed query. Call
`validate` before using a newly imported snapshot: it recomputes materializations
and compares their values with the stored rows. Ordinary reads and writes check
the snapshot structure, saved definitions, dependencies, columns and cell
encodings without replaying stored queries. `apply` computes net table and row
deltas, then refreshes affected views once in dependency order. `transition`
verifies the restore target and creates a forward revision; `fork` starts a
new history. Link cursors and commit proofs remain host-owned.

The [SDK guide](../../packages/sql/README.md) describes the dialect, numeric
semantics, limits and ABI. Run `blood test blood/mayotray_sql` here from the
workspace root. After building the workspace, `pnpm --filter @mayotray/sql test`
compares Wasm answers with an independent in-memory SQLite oracle.
