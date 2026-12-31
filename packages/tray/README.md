# `@mayotray/tray`

**Role:** Tray is MIT runtime **infrastructure**, not a primitive or composed
application. It sits on `@mayotray/host` and `@mayotray/link` and runs the
delivery loop so a developer or coding agent can declare “this cell goes in
that slot” without writing per-app glue. The Blood engines stay pure; Tray
does not ship Wasm of its own.

## Install

```sh
pnpm add @mayotray/tray @mayotray/host @mayotray/link @mayotray/brain
# or
npm install @mayotray/tray @mayotray/host @mayotray/link @mayotray/brain
```

Load guest bytes from the kits you actually mount (`@mayotray/sheet`,
`@mayotray/slides`, `@mayotray/doc`). Direct use of `@mayotray/link` still
works; Tray does not replace the planner.

## First checkable answer

```ts
import { openTray } from "@mayotray/tray";

const tray = await openTray({ wasm });
const model = await tray.create("sheet", "model");
const deck = await tray.create("slides", "q1", { edits: [setDeck] });
await tray.link(model.cell("B4"), deck.slot("revenue"));
await model.set("B2", "1200");
const status = await tray.status();
console.log(status.settled); // true once every enabled link has caught up
```

`model.set` applies the sheet edit and drains deliveries. `tray.install({ links })`
accepts the same graph as plain data so a spec can declare bindings later.

```ts
await tray.install({
  links: [
    { source: { doc: "model", cell: "B4" }, target: { doc: "q1", slot: "revenue" } },
    { source: { doc: "model", cell: "B4" }, target: { doc: "memo", slot: "revenue" }, transform: "currency:USD" },
  ],
});
```

## Entry points

- `@mayotray/tray` is browser-safe. Pass compiled modules or bytes; it does
  not read the filesystem.
- `@mayotray/tray/sqlite` and `@mayotray/tray/sqlite/node` open a local SQLite
  store (the same `@mayotray/host/sqlite` adapter) plus coordinator tables for
  the Link registry, outbox and failures. Both require `node:sqlite` and are
  excluded from browser builds.

Adapters for sheet (source and target), slides (target) and doc (target) ship
in the root. Other engines implement `EngineAdapter` and pass `adapters`.

## Transforms

Built-in deterministic maps, applied after `link.validateScalar` and before
the target write. An `errorCode` always passes through; it is never coerced
to zero or text.

| `transform` | Result |
| --- | --- |
| `""` or `identity` | unchanged scalar (see slot coercion below) |
| `number` / `number:N` | text with `N` fraction digits (default 2) |
| `currency` / `currency:USD` | text `USD 1.25` with two fraction digits |
| `i64` | exact integer as `{ kind: "i64Decimal" }` |
| `minor` / `minor:N` | integer minor units at scale `N` (default 2) |

Non-finite numbers become `{ kind: "errorCode", value: "#NUM!" }`. Unknown
names refuse with `InvalidTransform` **when the link is declared**, not later
in the delivery loop.

Doc targets coerce identity values to the slot’s `expected` kind without
changing tagged errors: a number becomes decimal text on a `text` slot, and
an exact two-decimal amount becomes `i64Decimal` minor units on
`currency_minor` (12 → `"1200"`). An explicit integer transform such as
`minor` supplies the final slot units and skips implicit scaling. `date` and `asset_uri` still require text.
A transform that cannot produce the slot’s kind is `IncompatibleLink` at
create time. Two enabled links may not share a target (`DuplicateTarget`).

## Settlement and subscriptions

- `settle()` drains the outbox, plans at each source head (including formula
  dependents), applies frozen commands, and repeats until idle or a cycle of
  deliveries exceeds the pass limit.
- `status()` reports `cut` from `link.checkCut`, pending outbox rows, and
  visible failures (including `deadLetter`).
- `subscribe(listener).poll()` settles, then polls each durable host feed so
  a UI can stay reactive. `tray.host(doc)` returns the underlying durable
  host.

Creating a link delivers the current source value (`gap: true` full resync).
Later edits use the source diff, including recomputed dependents. A compacted
journal (`ChangesUnavailable`) also forces `gap: true`. Edits made through
`tray.host(doc).apply` are picked up on the next `settle()` or
`subscribe().poll()`.

`create("sheet", doc)` returns a `SheetHandle` (no cast). Recreating an
existing document reopens it and does **not** replay `init.edits`.
A1 strings address sheet 1. Use `{ sheetId, row, col }` for other tabs.
Tray rejects qualified strings such as `Other!A1`.
`subscribe` listeners run after commit; a throwing listener is ignored.

Formula edges come from `@mayotray/sheet`’s `formulaGraph` (ranges, whole
rows/columns, defined names, quoted sheets) plus `integrity()` so cyclic
formula cells are not fed to Link. `INDIRECT`/`OFFSET` remain approximate.
A cycle introduced by a later formula edit is isolated on `status().failed`
and does not block unrelated links.

## Persistence and crash recovery

Link registry, outbox and failures live in coordinator tables, not in
revertible domain rows. The drain **stages** a frozen command before
`apply`. The same `requestId` is retried after a crash; a duplicate host
receipt is treated as success. Domain commit and registry update are **not**
one atomic transaction.

A deferred command stays pending under its original request ID.
Reinstalling a removed link at the same revision uses a fresh request ID
when the previous installation already consumed the planner ID.

Target `Conflict` restages the same request against the current head a few
times. Apply errors are classified and **isolated per link**:

| Class | Codes | Link outcome |
| --- | --- | --- |
| terminal | `ErrorValueBlocked`, `TypeMismatch`, `UnboundSlot`, `StaleRevision`, … | `deadLetter` for that source revision |
| authorization | `Forbidden` | recorded, not retried, other links continue |
| transient | `Conflict`, `ResourceExhausted`, `ChangesUnavailable`, unknown | `deferred`; Link caps retries at 5 |

A successful target `apply` is never turned into a delivery failure because
registry persistence threw; the outbox row stays pending and the same
`requestId` is retried. `unlink` drops that link’s pending rows. `Forbidden`
on a source `set` still throws; `Forbidden` on a **delivery** does not wedge
the tray.

## Local SQLite (Node 24)

```ts
import { openSqliteTray } from "@mayotray/tray/sqlite";

using tray = await openSqliteTray({ path: "forecast.sqlite", wasm });
```

`:memory:` lasts for one connection. File databases use the host store’s WAL
settings. Finish polls and unsubscribes before `close()`.

## Blood counterparts

There is no `mayotray.tray` Blood package. Link is the pure planner; sheet,
slides and doc remain their own guests. From your Blood 0.0.28 project, run:

```sh
blood pkg add --path blood/mayotray_link --name mayotray.link github:mayotray/mayotray@v0.3.0
blood pkg fetch && blood check
```

## Trust Boundary

Tray plans with `@mayotray/link`, writes through each document’s durable host,
and honors that host’s `authorize` callback. The default `authorize` is
`({ actor }) => actor === options.actor` (default actor `"local"`): it does
not inspect `doc` or `action`. The default `sampleContext` is
`defaultTrayContext` (`clockMs: "0"`, `seed: "1"`, UTC / 2026e) so local
runs are reproducible; production callers should pass both. Tray does not
authenticate actors, verify that a mapped value equals the source, or claim
atomicity across the domain journal and the coordinator tables. The
application owns trusted builds, pins, storage paths and who may call
`apply`. `MemoryStorage` is not durable across process restarts.

## Verified to Do What?

| Verified in this release | Not claimed |
| --- | --- |
| One sheet can fan-out to two slide decks and a doc through declarative links; an input edit and its formula dependents update all three. | Cloudflare / Durable Object deployment, other engines, or a hosted control plane. |
| `#DIV/0!` stays a tagged `errorCode`, binds on slides so PPTX export throws `ErrorValueBlocked`, dead-letters a doc text slot, and recovers on the next good source revision. | A particular product policy for every target type, or that export codecs are part of Tray. |
| Fan-in, sheet-to-sheet chains, `CycleDetected` on a back edge, and range interiors such as `SUM(A1:A10)`. A later formula cycle is isolated instead of wedging the tray. | Dynamic formulas (`INDIRECT`, `OFFSET`) or links the caller did not declare. |
| SQLite restart reapplies pending outbox rows without duplicate domain commits; a crash after `commit` before the registry ack is healed by the same `requestId`. | Cross-store atomicity, exactly-once external effects, or a distributed lock. |
| `number` / `currency` / `i64` / `minor` preserve `errorCode`. A number linked into a doc text or `currency_minor` slot works without a transform. | Localization, banker’s rounding, or caller-defined transform scripts. |

Re-check mappings and `authorize` when the build, documents, or accessible
data change. From the workspace, run `pnpm --filter @mayotray/tray test`
after `pnpm build`.
