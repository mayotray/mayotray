# @mayotray/sql

Run read-only SQL over explicit typed tables and keep materialized views up to date as rows change. This experimental primitive (`kind: "primitive"`) uses the zero-import `mayotray.sql` Wasm engine. It does not connect to a database. You supply the complete snapshot, or a host that stores revision history.

## Query a saved report

After publication, install with `npm install @mayotray/sql`. In a built workspace:

```ts
import { loadSql } from "@mayotray/sql/node";

const db = loadSql();
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state: empty } = db.init({ ctx });
const statement = "SELECT SUM(amount) AS total FROM orders";
const seed = db.apply({
  state: empty, baseTx: empty.tx, ctx,
  edits: [
    { op: "putTable", table: {
      name: "orders", columns: [{ name: "amount", type: "i64" }],
      rows: [
        { id: "a", values: [{ kind: "i64Decimal", value: "9007199254740993" }] },
        { id: "b", values: [{ kind: "i64Decimal", value: "7" }] },
      ],
    } },
    { op: "saveView", name: "summary", sql: statement },
  ],
});
const { state, diff } = db.apply({
  state: seed.state, baseTx: seed.state.tx, ctx,
  edits: [{ op: "upsert", table: "orders", row: {
    id: "b", values: [{ kind: "i64Decimal", value: "9" }],
  } }],
});
console.log(db.query({ state, sql: "SELECT total FROM summary" }).rows);
// [[{ kind: "i64Decimal", value: "9007199254741002" }]]
console.log(db.explain({ state, sql: statement }).dependencies); // ["orders"]
console.log(diff.recomputedDependents.map(c => c.element.named.key)); // ["view/summary"]
```

`loadSql()` returns a synchronous `SqlClient`; `loadSqlWasm()` returns the packaged bytes. Outside Node, use `createSql({ wasm })` from `@mayotray/sql` with bytes or a compiled `WebAssembly.Module`. Serve `@mayotray/sql/wasm/mayotray_sql.wasm` as a static asset or use `sqlWasmUrl` where package-relative URLs are supported. The root entry point performs no file or network I/O.

## Data and operations

- `init({ ctx })` creates transaction `"0"`. `validate({ state })` checks a snapshot. `fork({ state })` copies it to transaction `"0"`; `transition({ state, target, baseTx, ctx })` restores the target contents as a **new** transaction.
- `apply` accepts an atomic batch of `putTable`, `upsert`, `delete`, `saveView` and `drop` edits. Use the returned `state` as the next input. The schema-1 snapshot stores `engine: "mayotray.sql/1"`, `tx`, `sql_tables` and `sql_views`. Tables and views sort by name; base rows sort by UTF-8 ID. Stable row IDs are metadata, not an extra query column.
- Table, view and base column identifiers match `[a-z_][a-z0-9_]*` and are at most 64 characters. IDs are nonempty, at most 128 UTF-8 bytes, with no ASCII controls or trailing spaces. Row values follow the declared column order. Supported column types are `i64`, `decimal`, `f64`, `text`, `bool` and `any`.
- `query({ state, sql })` returns `{ tx, columns, rows }`. Each row is an array of tagged cells, not a JavaScript object indexed by column names. `blank` represents SQL `NULL`. Keep `i64Decimal` and `decimal` values as strings and `floatBits` as 16 lowercase hexadecimal digits. Use explicit aliases for expressions and a complete `ORDER BY` when order matters.
- `explain({ state, sql })` returns `{ tx, dependencies, steps }`. A saved view stores its SQL, relation dependencies, output column names and materialized result rows. Reads do not advance the transaction. Unsupported statements are not forwarded to another SQL implementation.
- `SqlError` reports domain refusals, including `InvalidQuery`, `DependencyCycle`, `Overflow`, `LimitExceeded` and `Conflict` (with `details.headTx`). `EngineError` from `@mayotray/host` indicates a runtime or ABI failure. Invalid operations do not install a partial result.

## Query dialect

`SELECT` supports `DISTINCT`, `FROM`, inner and left joins with `ON`, cross joins, `WHERE`, `GROUP BY`, `HAVING`, `ORDER BY`, `LIMIT` and `OFFSET`. Nonrecursive `WITH` clauses can reference earlier CTEs. Combine compatible projections with `UNION`, `UNION ALL`, `INTERSECT` or `EXCEPT`. Use searched `CASE WHEN`, `COALESCE`, `IFNULL`, `NULLIF`, comparisons, boolean operators and arithmetic. Names fold to ASCII lowercase. Nulls sort first ascending and last descending unless overridden by `NULLS FIRST` or `NULLS LAST`.

`COUNT`, `SUM`, `AVG`, `MIN` and `MAX` work as group aggregates and as windows. `ROW_NUMBER`, `RANK`, `DENSE_RANK`, `LAG` and `LEAD` take the same `OVER (PARTITION BY ... ORDER BY ...)` syntax. Ordered aggregate windows include all peers at the current key by default. Specify `ROWS UNBOUNDED PRECEDING` for a running total per row, or `ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING` for the entire partition.

```sql
WITH totals AS (
  SELECT account, SUM(amount) AS balance FROM invoices GROUP BY account
)
SELECT account, balance, RANK() OVER (ORDER BY balance DESC) AS position
FROM totals ORDER BY position, account
```

Use `DECIMAL '1.25'` for an exact decimal constant, for example `SELECT amount * DECIMAL '1.25' AS adjusted FROM orders`. A plain `1.25` is a floating-point literal. Mixed decimal/float arithmetic is rejected, as are implicit text-to-number conversions for arithmetic. Exact decimal operations refuse unrepresentable results rather than silently round them. Integer division truncates, division by zero yields a blank and integer overflow refuses the query.

This is a bounded relational dialect, not a general SQL server. There are no writes through SQL, recursive CTEs, subqueries, indexes or external functions. The engine validates incoming snapshots, including saved results, before processing edits. Refresh then recomputes only the views downstream of changed relations, in dependency order. Each affected view runs its full query, not a per-row approximation. Explanation binds names and reports plan steps without executing the proposed query.

Statements are limited to 16 KiB of SQL and 1,024 tokens. A snapshot is limited to 3 MiB, 64 tables, 32 views, 8,192 source rows in total and 32,768 stored cells including materializations. Each table or view has at most 64 columns, each view at most 8,192 rows and each mutation at most 4,096 edits.

## Link projections

`rowFromLink(id, values)` accepts the six Link scalar tags. `rowToLink(values)` projects either a base row's `values` or a result row. Neither helper converts tags. SQL's additional `decimal` tag is not a Link scalar: projection throws `TypeError` until the caller chooses an explicit, lossless domain mapping.

```ts
import { rowFromLink, rowToLink } from "@mayotray/sql";

const row = rowFromLink("line/1", [
  { kind: "blank" }, { kind: "text", value: "#N/A" },
  { kind: "errorCode", value: "#N/A" }, { kind: "bool", value: true },
  { kind: "floatBits", value: "8000000000000000" },
  { kind: "i64Decimal", value: "9007199254740993" },
]);
const outgoing = rowToLink(row.values);
```

After committing and computing the revision, pass the relevant `diff.changedInputs` and `diff.recomputedDependents` to Link planning. Named selectors use namespace `mayotray.sql` and keys `table/<name>`, `row/<name>/<id>` or `view/<name>`; the row ID is the complete suffix, including any slashes. Refresh selectors are view keys. Keep registry, delivery cursors, cuts and publication provenance outside the snapshot.

## Durable history

`createDurableSql` forwards the host's storage, authorization, build, archive and historical resolver options. For strict provenance use `compileBuild` from `@mayotray/host` with `requireBuild: true`. The following uses in-memory storage and permissive authorization **only for a local example**; it also needs `@mayotray/brain`:

```ts
import { readFileSync } from "node:fs";
import { compileBuild, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableSql } from "@mayotray/sql";
import { loadSqlWasm } from "@mayotray/sql/node";

const brainAsset = new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"));
const durable = createDurableSql({
  wasm: compileBuild(loadSqlWasm()),
  store: {
    brain: createWasmBrainPort(compileBuild(readFileSync(brainAsset))),
    storage: new MemoryStorage(), doc: "sales", actor: "demo", requireBuild: true,
    authorize: () => true, sampleContext: () => ctx,
  },
});
await durable.create({ requestId: "create" });
const start = await durable.pin();
await durable.apply({
  requestId: "seed", baseTx: "0",
  edits: [{ op: "putTable", table: seed.state.sql_tables[0]! }],
});
const end = await durable.pin();
const saved = await durable.query({ sql: statement, at: "1" });
const slice = await durable.slice(start.tx, end.tx);
const replay = await durable.reexecute(slice, { start, end });
```

Reuse the same request ID and input for a retry. `snapshot`, `query` and `explain` accept a retained `at` transaction; omit it to read the head. `branchAt(revision)` and `withEdits` support detached simulations. Supply `store.archive` for sealed slices and `store.resolveKit` to replay past builds. The `toRows` / `fromRows` codec separates metadata, schemas, base rows, view definitions and positional view rows. `validateDiff` checks selector structure and transaction continuity.

## Tool descriptors

`@mayotray/sql/tools.json` publishes standalone JSON Schemas for `inspect`, `audit`, `trace`, `impact`, `preview`, `query` and `explain`. A host resolves and authorizes the supplied snapshot or pinned history reference. Use `skip` and `limit` (1–256) for pages; query paging applies **after** SQL `LIMIT` and `OFFSET`. `preview` runs edits and audit against detached state. The descriptors do not install a server.

## Install the Blood library

Use Blood `0.0.26`. The original repository tag `v0.1.0` predates SQL; substitute a revision containing `blood/mayotray_sql` in this package-version command:

```sh
blood pkg add --path blood/mayotray_sql --name mayotray.sql github:mayotray/mayotray@v0.1.0
blood pkg fetch && blood check
```

## Trust Boundary

The engine computes deterministic answers over the supplied snapshot. It does not establish that the input is complete, current, trusted or authorized for disclosure. Filters are not access control. The host owns authentication, authorization, trusted build and commit pins, source validation, durable storage, retention, transport and publication policy.

## Verification

After the workspace build, run `pnpm --filter @mayotray/sql test` and `pnpm --filter @mayotray/sql test:packed`. The packed smoke test installs local tarballs offline and compares canonical query, plan, revision and persisted history bytes across Node 24, Bun 1.4 and a browser-targeted bundle without Node globals.
