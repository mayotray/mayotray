# `@mayotray/tray`

**Role:** Tray is MIT runtime **infrastructure**, not a primitive or composed
application. It sits on `@mayotray/host` and `@mayotray/link` and runs the
delivery loop so a developer or coding agent can declare “this cell goes in
that slot” without writing per-app glue. The Blood engines stay pure; Tray
does not ship Wasm of its own.

## Install

Use a coordinated release newer than 0.3.0. The 0.3.0 Host and Sheet lack
the commit guard and compiled dependency graph required by Tray.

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

- `@mayotray/tray` is browser-safe and does not read the filesystem. Pass
  Wasm bytes, `compileBuild(bytes)` from `@mayotray/host`, or a precompiled
  module registered with `registerPrebuiltModule(module, { digest })`.
  Raw precompiled domain modules lack the digest required by the default
  `requireBuild: true`. The caller must authenticate the build and digest.
- `@mayotray/tray/sqlite` and `@mayotray/tray/sqlite/node` open a local SQLite
  store (the same `@mayotray/host/sqlite` adapter) plus coordinator tables for
  the Link registry, outbox and failures. Both require `node:sqlite` and are
  excluded from browser builds.

Sheet cells, Slides slots and Doc slots can be sources or targets. The
document, tab or physical slot and its engine namespace must exist at
installation. `unlink` leaves the domain value intact. To switch a bound
slot to another document, unlink it, apply `{ op: "unbind", slotKey }` through
the target Host and then install the new link.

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

Doc targets coerce identity values to the slot’s `expected` kind. A number
becomes decimal text on a `text` slot. For `currency_minor`, ordinary `i64`
and Sheet numbers represent major units (12 → `"1200"`). A `currency_minor`
source already supplies minor units. `minor` or `minor:2` scales exactly
once; other scales are refused for these money routes. `i64` alone does
not assign a currency unit. `date` and `asset_uri` require text.
When calling `coerceForExpectation(value, target, source)` directly, pass
`{ expected: "currency_minor" }` as `source` for an already-scaled integer.

Integer conversion rejects overflow and nonzero fractional remainders.
Display transforms round ties away from zero. Both use decimal arithmetic
on integer strings or the shortest round-tripping decimal of non-integral
Sheet numbers. Numeric text must use plain decimal notation (up to 19 whole
and 19 fractional digits). A Sheet target refuses an integer it cannot
represent exactly as a double. All text inputs use Sheet's literal apostrophe
prefix, including empty text, leading apostrophes and formula-like strings.
A transform that cannot produce the slot’s kind is `IncompatibleLink` at
create time. Two enabled links may not share a target (`DuplicateTarget`).

## Settlement and subscriptions

- `settle()` checks the active dependency graph **before** replay, then
  drains in dependency order. It converges to the latest source state;
  intermediate revisions need not all reach the target.
- `status()` returns a detached snapshot of the Link cut, pending work
  and per-link failures. Check `settled` on this result, not just `cut`.
  A cut measures cursor coverage, not equality after manual target edits.
  A denied read withholds that document from the cut and redacts commands
  touching it. Call `status()` directly from a context sampler, not another
  mutating Tray operation: mutations on a handle are serialized.
- `subscribe(listener).poll()` settles, then polls each durable host feed so
  a UI can stay reactive. `tray.host(doc)` returns the underlying durable
  host facade. A subscription active before creation receives genesis and
  setup revisions. A pre-aborted signal registers nothing. `close()` or
  disposal unsubscribes the internal feeds. Caller-supplied storage belongs
  to the caller.

Creating a link delivers the current source value (`gap: true` full resync).
Later edits use the source diff, including recomputed dependents. A compacted
journal (`BelowFloor`), unavailable or oversized changes and structural
edits force `gap: true`. Non-overlapping contiguous changes are acknowledged
at each exact revision, even for empty projections. Edits made through
`tray.host(doc).apply` are picked up on the next `settle()` or
`subscribe().poll()`.

`create("sheet", doc)` returns a `SheetHandle` (no cast). Recreating an
existing document reopens it and does **not** replay `init.edits`. Tray
persists a pending setup before genesis and finishes that same request at
base `"0"` on retry or cold open. Only ready documents appear in `documents()`.
Replay an explicit `set` request ID with the identical input; keep Host
receipts for as long as callers or deliveries may retry.
A1 strings address sheet 1. Use `{ sheetId, row, col }` for other tabs.
Tray rejects qualified strings such as `Other!A1`.
`subscribe` listeners run after commit; a throwing listener is ignored.

Sheet's `formulaGraph({ at })` returns compiled references, scoped names,
spill ownership, uncertainty and local cycle groups from one revision.
Tray projects only paths between registered endpoints. It refuses a new
feedback edge (`CycleDetected`), an uncertain source or ancestor such as
`INDIRECT` (`UncertainDependency`), and incomplete evidence
(`IncompleteDependencies`). The projection caps traversal at one million
reference checks per workbook and 1,024 dependencies across Link. A later
edit can block multiple cycles independently without stopping unrelated links.

## Persistence and crash recovery

Link registry, outbox and failures live in coordinator tables, not in
revertible domain rows. The drain **stages** a frozen command before
`apply`. The same `requestId` is retried after a crash; a duplicate host
receipt is treated as success. Domain commit and registry update are **not**
one atomic transaction.

A deferred command stays pending under its original request ID. A newer
source can supersede uncommitted work. Acknowledged commands are removed.
Each installation gets a durable incarnation, so unlinking and reinstalling
at the same source revision cannot reuse a spent Host request ID. Restart
with the same worker actor: a different actor cannot resume pending setup
or deliveries (`WorkerMismatch`).

Target `Conflict` replans the mapping against current pins and slot hints,
up to three retries. Apply errors are classified and **isolated per link**:

| Class | Codes | Link outcome |
| --- | --- | --- |
| terminal | `ErrorValueBlocked`, `TypeMismatch`, `InvalidRequest`, `RequestMismatch`, `StaleRevision`, … | `deadLetter` for that source revision |
| authorization | `Forbidden` | graph access blocks affected links until restored; delivery denial dead-letters that revision |
| transient | `Conflict`, `ResourceExhausted`, `ChangesUnavailable`, unknown | `deferred`; Link caps retries at 5 |

A successful target `apply` is never turned into a delivery failure because
registry persistence threw; the outbox row stays pending and the same
`requestId` is retried. `unlink` drops that link’s pending rows. `Forbidden`
on a source `set` still throws; `Forbidden` on a **delivery** does not wedge
the tray.

Coordinator changes compare a monotonic version. Registry, failure and
outbox changes commit together, including unlink. A Host commit guard
checks the version and dependency heads again inside target publication.
A competing writer may get `CoordinatorConflict`: inspect the registry
and call `settle()` again rather than blindly repeating a source edit.
Custom storage must implement Host's synchronous commit guard in the same
consistency boundary as its coordinator. The built-in SQLite pair uses
one database connection per handle.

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

## Live named selections

Tray uses [`@mayotray/selection`](../selection) for named revisions. Tray supplies endpoint validation, scalar reads and refresh after Link settles.

A named selection keeps its identity across source and rule edits.
Tray stores the rule text and runtime ID with each evaluation.
A successful evaluation stores addresses, the source revision and the definition transaction.
The same name follows the latest revision. A pinned read reopens a particular result.

### Save a rule and change its meaning

Use a Tray instance with Sheet, Link and Brain loaded.

```ts
import { sheetCell } from "@mayotray/tray";

const pay = await tray.create("sheet", "pay");
await pay.set("A1", "10");
await pay.set("A2", "=A1*2");

const key = { doc: "pay", name: "Overtime" };
const first = await tray.selections.define({
  ...key,
  inputs: [sheetCell("A1"), sheetCell("A2")],
  block: { runtime: "tray.scalar/1", source: "number >= 20" },
}, null);
await pay.set("A1", "21");
const second = await tray.selections.read(key);
const third = await tray.selections.define({
  ...second.rule, block: { ...second.rule.block, source: "number > 50" },
}, second.revision.tx);
const pinned = await tray.selections.read(key, first.revision.tx);
```

| Read | Definition | Matches |
| --- | --- | --- |
| first | number >= 20 | A2 |
| second | number >= 20 | A1, A2 |
| third | number > 50 | empty |
| pinned | number >= 20 | A2 |

Pass null for creation. Pass the latest selection transaction for replacement.
A concurrent replacement raises `SelectionConflict`. To restore a definition, define its saved rule against the latest transaction.
Check `version.failure` before using `version.result`. The result retains its own definition and source pins after failure.

### What runs

Each rule reads 1–1,024 distinct scalar addresses from one document at one revision.
Supply Sheet cell references or named Doc or Slides slots. Addresses follow coordinates across structural edits.
The result keeps input order. The pinned membership survives compaction of the source.
Reading historical cell values still requires the source application to retain those values.

The built-in `tray.scalar/1` interpreter accepts `present`, `text == literal` and
`number OP decimal` with `>`, `<`, `>=`, `<=` or `==`.
Numeric comparisons accept floatBits scalars. Text comparison preserves case and whitespace.
Portable rules reopen from SQLite without an agent or a per-rule callback.

For other languages, install a trusted `selectionRunner` when opening Tray.
The runner receives the saved block and a copy of the declared values.
Return one boolean per input. Pin the language and required libraries in the runtime identifier.
Use isolated execution with application limits for agent-authored code. The runner holds the host's privileges.
Tray calls it inside the serial write queue. Avoid calling back into Tray from the runner.
Rule text is visible to authorized readers and retained in coordinator history. Keep credentials out of it.

### Refresh and persistence

Tray checks selections after Link drains. Call `tray.settle()` after reopening or editing through a raw host.
Subscription polling uses the same barrier. The draft reads the latest source head at settlement.
Several raw edits between settlements can produce one evaluation. An unchanged head and rule reuse the last attempt.
Use `tray.selections.refresh(key)` to retry a failed attempt at the same head.
A missing runtime or a failed evaluation keeps the last successful result with its original pins.
A successful empty result contains an empty array. Check `staleSelections` in the settlement to find unresolved names.
A committed version emits a `selection` event. Its membership flag distinguishes a changed result from a new input pin.

Names belong to the actor and source document. Reads require source read permission.
Definitions and refreshes also require apply permission. The default authorizer trusts the local actor.
Hosts own actor authentication, trusted storage and runtime policy.
The memory coordinator retains entries for its lifetime. SQLite keeps the complete append-only history across restarts.
Brain plans the next transaction and checks adjacent revision continuity. Tray calculates the revision digest.
Source writes and catalog appends are separate commits. A later settle catches up after interruption.
Custom coordinators can implement `SelectionLog` for named selections. Existing link-only coordinators remain usable.
This draft exposes member references to consumers. Link delivery still uses its existing scalar endpoints.
