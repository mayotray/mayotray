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
| `""` or `identity` | unchanged scalar |
| `number` / `number:N` | text with `N` fraction digits (default 2) |
| `currency` / `currency:USD` | text `USD 1.25` with two fraction digits |

Non-finite numbers become `{ kind: "errorCode", value: "#NUM!" }`. Unknown
names refuse with `InvalidTransform`.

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
Later edits use the source diff, including recomputed dependents.

## Persistence and crash recovery

Link registry, outbox and failures live in coordinator tables, not in
revertible domain rows. The drain **stages** a frozen command before
`apply`. The same `requestId` is retried after a crash; a duplicate host
receipt is treated as success. Domain commit and registry update are **not**
one atomic transaction.

Target `Conflict` restages the same request against the current head and
retries once. `ErrorValueBlocked`, `TypeMismatch`, `UnboundSlot` and
`StaleRevision` become a `deadLetter` for that source revision (visible on
`status().failed`); a later source revision can recover. `Forbidden` is not
swallowed.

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
and honors that host’s `authorize` callback. It does not authenticate actors,
verify that a mapped value equals the source, or claim atomicity across the
domain journal and the coordinator tables. The application owns trusted
builds, pins, storage paths and who may call `apply`. `MemoryStorage` is not
durable across process restarts.

## Verified to Do What?

| Verified in this release | Not claimed |
| --- | --- |
| One sheet can fan-out to two slide decks and a doc through declarative links; an input edit and its formula dependents update all three. | Cloudflare / Durable Object deployment, other engines, or a hosted control plane. |
| `#DIV/0!` stays a tagged `errorCode`, binds on slides so PPTX export throws `ErrorValueBlocked`, dead-letters a doc text slot, and recovers on the next good source revision. | A particular product policy for every target type, or that export codecs are part of Tray. |
| Fan-in, sheet-to-sheet chains, and `CycleDetected` on a back edge. | Automatic discovery of hidden formulas or links the caller did not declare. |
| SQLite restart reapplies pending outbox rows without duplicate domain commits; a crash after `commit` before the registry ack is healed by the same `requestId`. | Cross-store atomicity, exactly-once external effects, or a distributed lock. |
| `number` / `currency` transforms preserve `errorCode` and format finite numbers as text. | Localization, rounding modes beyond `toFixed`, or caller-defined transform scripts. |

Re-check mappings and `authorize` when the build, documents, or accessible
data change. From the workspace, run `pnpm --filter @mayotray/tray test`
after `pnpm build`.
