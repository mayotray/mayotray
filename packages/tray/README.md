# `@mayotray/tray`

**Role:** Tray is MIT runtime **infrastructure**, not a primitive or composed
application. It sits on `@mayotray/host` and `@mayotray/link` and runs the
delivery loop so a developer or coding agent can declare “this cell goes in
that slot” without writing per-app glue. The Blood engines stay pure; Tray
does not ship Wasm of its own.

## Install

Tray first ships on npm in 0.4.0. Use matching SDKs and guest builds from the
same release. The 0.3.0 Host and Sheet packages and guest builds lack features
that Tray requires, including the commit guard and compiled dependency graph.

```sh
pnpm add @mayotray/tray @mayotray/host @mayotray/link @mayotray/brain @mayotray/sheet
# or
npm install @mayotray/tray @mayotray/host @mayotray/link @mayotray/brain @mayotray/sheet
```

Load guest bytes from the kits you actually mount (`@mayotray/sheet`,
`@mayotray/slides`, `@mayotray/doc`). Direct use of `@mayotray/link` still
works; Tray does not replace the planner.

## First checkable answer

Save this as `tray.mjs` and run `node tray.mjs` on Node 24.

```js
import { loadBrainWasm } from "@mayotray/brain/node";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { openTray } from "@mayotray/tray";

const tray = await openTray({
  wasm: { brain: loadBrainWasm(), link: loadLinkWasm(), sheet: loadSheetWasm("tier0_calc") },
});
try {
  const model = await tray.create("sheet", "model");
  const mirror = await tray.create("sheet", "mirror");
  await model.set("B2", "21");
  await model.set("B4", "=B2*2");
  await tray.link(model.cell("B4"), mirror.cell("A1"));
  const status = await tray.status();
  console.log(status.settled, status.publishable); // true true
  console.log(await mirror.read("A1")); // { kind: "floatBits", value: "4045000000000000" } (42)
} finally {
  tray.close();
}
```

`model.set` applies the sheet edit and drains deliveries. `tray.install({ links })`
accepts bindings as plain data. For example, once a Slides deck `q1` and Doc
`memo` with `revenue` slots have been created, you can install these bindings:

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
  store (the same `@mayotray/host/sqlite` adapter) plus tables for the Link
  registry, outbox, failures and named selections. Both require `node:sqlite`
  and are excluded from browser builds.

Sheet cells, Slides slots and Doc slots can be sources or targets. The
document, tab or physical slot and its engine namespace must exist at
installation. `unlink` leaves the domain value intact and re-evaluates links
that inherited findings through the removed one. To repoint a slot
within the same workbook, unlink it and install the new link. At an unchanged
source revision Tray sends `unbind` and `bind` in one atomic target edit.
To switch a bound slot to another document, unlink it, apply
`{ op: "unbind", slotKey }` through the target Host and then install the new link.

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

Policy evaluation refuses non-finite float bits. The standalone transform
helpers map them to `{ kind: "errorCode", value: "#NUM!" }`. Unknown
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

## Findings, health and policies

`status()` pins every ready document once. Link checks the cut at those
revisions and the Sheet, Doc and Slides guests audit those same revisions.
The result includes `pins`, coordinator `version`, `coverage` by document,
`cut`, `pending`, `failed`, `settled`, `findings`, `stale` link IDs,
global `health` and `publishable`. Render or export **those pins**, not a
fresh head. The result is evidence about a snapshot, not a lock. For example:

```ts
const report = await tray.status();
const pin = report.pins.find(item => item.doc === "q1");
if (report.publishable && pin) {
  const { state } = await tray.host("q1").read({ at: pin.tx });
  console.log(state);
}
```

- Link settlement means the cut is consistent and covered, with no pending
  deliveries, setup, failures or competing coordinator change. It does not
  assert that someone has not edited a target.
- Errors, terminal failures and unavailable, denied, invalid or truncated
  audits mean `failed` health. Warnings, stale values and other delivery
  failures mean at least `degraded`. Notices alone are `ok`.
- Global `publishable` requires Link settlement, no stale delivered values and `ok` health.
  `settled` additionally requires the named selections to be current and visible.
  `canPublish()` checks the same rule at a new snapshot. `canPublish("q1")`
  checks only that document and all enabled upstream **documents**, including
  other findings in them, not unrelated documents or downstream consumers.
  The optional second argument is `"strict"` (default) or `"allowWarnings"`.
  Allowing warnings never waives missing evidence, errors or stale data.
  This convenience method returns a boolean, not a reservation of the heads.

Link routes local and inherited findings to each target selector using the
source audit, the compiled endpoint dependencies and the actual source pin.
The target owns the displayed `subject`; `via` records each link ID,
generation and source/target pins. Unverified provenance or missing decisions
prevent publication (`ExpectationUnchecked`). The coordinator records the
evaluated policy, source scalar, output and slot units, mapping version and
pins. Status compares the actual pinned target and its binding to this record;
it never remaps an old source with a new template to bless an existing value.
After manual target changes, deliver a new source observation or deliberately
remove and reinstall the binding.

```ts
await tray.link(model.cell("B4"), memo.slot("revenue"), {
  transform: "currency:USD",
  expect: { required: true, type: "number", min: "0" },
  expectOutput: { type: "text" },
  policy: { onError: "hold", onWarning: "pass" },
});
```

`expect` checks the **source** before transforming or coercing it.
`expectOutput` checks the mapped value in target units. Types are `number`,
`integer`, `text`, `bool` and `error`. Optional blanks skip checks. Empty
text is text. `required` rejects blank, empty text and errors. Tagged errors
always count as errors. Bounds imply a numeric type; use inclusive plain
decimal strings (96-bit magnitude, at most 28 decimal places), especially
outside the safe integer range. Tray also accepts finite number shorthand
when it converts to this notation without unsafe integers or negative zero.
Link compares integers exactly and other Sheet numbers by their shortest
round-tripping decimal, the rule transforms use, so `max: 0.1` accepts `0.1`.

Actions are fixed at installation: link overrides target document overrides
tray defaults. If both severities apply, `block` wins over `hold` over `pass`.

| `onError` / `onWarning` | Effect |
| --- | --- |
| `pass` (default) | attempt delivery, retaining findings even after a successful write. Passed warnings can be good; passed errors cannot. |
| `hold` | do not write. Keep the verified last-good scalar and provenance, advance only the observed cursor, and report `ValueStale`. A delivered value also qualifies if it still matches the target and the current mapping has only warnings. Without a verified good target, also dead-letter `PolicyBlocked` as unavailable. |
| `block` | do not write; dead-letter `PolicyBlocked` once for that incarnation and source revision. |

A decision depends on the source audit and upstream decisions as well as the
value. Each drain re-evaluates a link when any of them changes, even if the
value does not, so the same documents give the same answer whatever order the
edits arrived in. A hold or block can start or end this way without a target
write, and cleared upstream findings leave the target.

`pass` clears a previous hold even when this new pass itself carries errors.
A held observation records `observedBadRev` separately; it does not advance
`lastApplied`. The target may still refuse a passed value. A newer source
revision can recover a dead letter. Change a binding by unlinking and
reinstalling it. Tray defaults and document policies survive reopen; a
conflicting explicit setting on reopen is a `PolicyMismatch`.

For Sheet, set `policy: { refuseOnError: true }` on `openTray` or document
creation. `true` or `"delta"` rejects **new** error cause keys, allowing
unrelated work and partial repairs. `"clean"` requires zero candidate errors;
`false` is the default. Tray previews `sheet.set` and derived writes on a
branch at the actual base revision, passing the same sampled context to
preview and commit. The candidate audit must be complete; an incomplete base
does not prevent a repair, but its formula cycles cannot be told from new ones.
`EditRefused` leaves that Sheet unchanged. `init.edits`
imports the baseline, even if dirty. Direct `tray.host(doc).apply` is a
lower-level escape hatch, not a guarded Tray operation.

`tray.handle(filter, handler)` runs outside the mutation lock and may await
`tray.status()` or another edit. Nested edits return after delivery, with
events queued behind the current batch. Dispatch is best effort, **not**
durable delivery: the coordinator saves the finding baseline before calling
handlers. A crash can lose callbacks. Finding events compare each document
whose audit is complete, along with the upstream documents a finding came
through. An incomplete audit elsewhere does not hide them. Events and returned statuses,
including nested pending commands and findings, are detached and frozen.
Filters are conjunctive; absent fields never satisfy a constraint. For
example, a `docs` filter excludes `settled` and `deliveryFailed`. Set
`onHandlerError(error, event)` on open to observe rejected callbacks and
`HandlerLoop`. The fallback is `console.error`.

After 16 nested batches, a handler that took part in causing them is skipped
with `HandlerLoop`; other handlers still receive the last batch. An independent
mutation can also cause at most 16 follow-up batches in total across all its
handlers. Further nested mutations still run, but their batches are suppressed
with `HandlerLoop`. Unsubscribing or closing skips callbacks not yet started.
Handlers also receive a second argument, the
same tray with its edits attributed to that handler. Node attributes edits
made through any reference to the tray. In browsers, use the argument for
edits made after an `await`.

```ts
tray.handle({ types: ["findingRaised"], severities: ["error"] }, event => {
  if (event.type === "findingRaised") console.warn(event.finding.code);
});
```

## Settlement and subscriptions

- `settle()` checks the active dependency graph **before** replay, then
  drains in dependency order. It converges to the latest source state;
  intermediate revisions need not all reach the target.
- `status()` returns a detached snapshot of the Link cut, pending work,
  `initializing` documents (`doc` and `kind`, never setup edits) and per-link
  failures. Check `settled` on this result, not just `cut`.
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
ready document reopens it and does **not** replay `init.edits`. Tray persists
setup before genesis and retries interrupted work at base `"0"` on cold open.
A document policy takes effect when the setup completes, so a failed `create`
leaves none behind.
If recovery fails, the document stays in `initializing` and other documents
still open. If another writer moved the head past genesis and there is no setup
receipt, Tray cancels the intent instead: the active `create` reports
`SetupSuperseded`, and a subsequent `create` can adopt the existing document
without replaying setup edits. Only ready documents appear in `documents()`.

If `create` rejects a deterministic setup error, Tray cancels the stored
intent. Supply corrected `edits` to `create` while the document is still at
transaction `"0"`; this can also replace an interrupted setup. A named
authorization denial remains visible on that handle for a same-`requestId`
retry with the original edits. Use a new ID to replace those edits. Tray does
not replay denied requests on restart.
Replay an explicit `set` request ID with the identical input, including after
its history is compacted; keep Host
receipts for as long as callers or deliveries may retry.
A1 strings address sheet 1. Use `{ sheetId, row, col }` for other tabs.
Tray rejects qualified strings such as `Other!A1`.
`subscribe` listener errors go to the same error sink.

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
| terminal | `ErrorValueBlocked`, `TypeMismatch`, `LimitExceeded`, `ProvenanceLimit`, `InvalidRequest`, `RequestMismatch`, `StaleRevision`, … | `deadLetter` for that source revision |
| authorization | `Forbidden` | graph access blocks affected links until restored; delivery denial dead-letters that revision |
| transient | `Conflict`, `ResourceExhausted`, `ChangesUnavailable`, unknown | `deferred`; Link caps retries at 5 |

A successful target `apply` is never turned into a delivery failure because
registry persistence threw; the outbox row stays pending and the same
`requestId` is retried. If the target was compacted past that commit before it
was acknowledged, Tray delivers again under a new `requestId`. A link that
holds on errors keeps the committed value if the target still shows it.
`unlink` drops that link’s pending rows. `Forbidden`
on a source `set` still throws; `Forbidden` on a **delivery** does not wedge
the tray.

Coordinator changes compare a monotonic version. Registry, policy overlay,
failure and outbox changes commit together, including unlink. A custom
`TrayCoordinator` must implement `protocol: "mayotray.tray.cas/2"` and
`saveRegistry(state, version, transition)` including `transition.overlay`
(`TrayOverlay`, schema 2). Do not open legacy coordinator files or reuse
unversioned outboxes: these are refused, not implicitly migrated. Recreate
bindings against verified domain state in a fresh coordinator instead.

SQLite keeps each link's cursor and policy decision, and the event baseline,
in rows of their own, so a delivery writes only the rows it changes. A row
stores each finding and provenance hop once. Snapshots from `read()` are
frozen and share unchanged rows. Back up older pre-release Tray SQLite files
before opening them. Opening a file with the earlier supported coordinator
schema moves its rows into these tables in one transaction. The migration is
one-way: older Tray builds refuse the migrated file with
`UnsupportedCoordinatorSchema`. Restore the backup to return to an older build.

Tray reserves 24 MiB for policy evidence, including space for each staged
decision, its final provenance hops and a last-good copy before applying it.
The event baseline has an independent 8 MiB budget. Exceeding the report
budget produces `truncated` coverage and prevents publication.
A Host commit guard
checks the version and dependency heads again inside target publication.
A competing writer may get `CoordinatorConflict`: inspect the registry
and call `settle()` again rather than blindly repeating a source edit.
Custom storage must implement Host's synchronous commit guard in the same
consistency boundary as its coordinator. The built-in SQLite pair uses
one database connection per handle.

## Named selections

Save an ordered subset of explicit cells or slots on one document. Selections
track membership, not copies of values, linked deliveries or rendered bytes.
Use `@mayotray/selection` directly if you do not need Tray.

```ts
const saved = await tray.selections.define({
  doc: model.doc,
  name: "Overtime",
  inputs: [model.cell("A1").element, model.cell("A2").element],
  block: { runtime: "tray.scalar/1", source: "number >= 20" },
}, null);
const initial = await tray.selections.read({ doc: model.doc, name: "Overtime" }, saved.revision.tx);
console.log(initial.result?.refs);
```

Use `null` to create or the last `revision.tx` to replace a definition. Each
rule accepts up to 1,024 distinct canonical cell or slot references and
retains their order. `tray.scalar/1` supports `present` (any nonblank scalar,
including errors), exact `text == …`, and `number` with `==`, `<`, `<=`, `>`
or `>=` for binary64 scalars. A different runtime uses the optional trusted
`runSelection` adapter; stored text is not executed by Tray. Keep the adapter
versioned and do not call back into Tray's write queue from it.

Tray attempts selection refresh after Link delivery during writes, `settle()`
and subscription polling. Use `settle()` after direct Host writes or reopening.
`tray.selections.refresh(key)` can retry a single selection. Results are
pinned to the source commit used for evaluation. Failed attempts retain the
last good membership and its original pin. Subscribers get a `selection`
event after the selection commit; observer errors cannot undo it.

`status()` compares selections to the same authorized source pins as Findings.
A changing catalog or source cut fails closed. `staleSelections` names only
visible stale entries; `selectionCoverage` is incomplete if some were withheld,
with only a count in `withheldSelections`. Selection state does not gate
document publication (`publishable` / `canPublish(doc)`) or change the Link
registry. For manual storage wiring, pass `selectionLog` and, when the source
and log share an atomic boundary, a synchronous `guardSelectionInput`.

## Local SQLite (Node 24)

```ts
import { openSqliteTray } from "@mayotray/tray/sqlite";

using tray = await openSqliteTray({ path: "forecast.sqlite", wasm });
```

`:memory:` lasts for one connection. File databases use the host store’s WAL
settings. Finish polls and unsubscribes before `close()`.

## Blood counterparts

There is no `mayotray.tray` Blood package. Link is the pure planner; sheet,
slides and doc remain their own guests. From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_link --name mayotray.link github:mayotray/mayotray@v0.4.0
blood pkg fetch && blood check
```

## Trust Boundary

Tray plans with `@mayotray/link` and writes through each document’s durable
host. `openTray` and `openSqliteTray` accept `authorize`, `authorizeOperation`, or
both. When both are present, both must allow access. With `authorizeOperation`,
Host checks writes again at commit against the affected rows. All Tray
handles use `origin: "tray"`; a delivery also supplies
`relatedDocs: [{ doc: sourceDoc, linkId }]` and `onBehalfOf: actor`, including
on outbox replay. A denial refuses that link without writing the target row.
Custom adapters must forward the bound store and the second `apply` argument.

The default `authorize` is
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
