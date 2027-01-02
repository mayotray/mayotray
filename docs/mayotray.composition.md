# Composing mayotray applications

A Brain becomes part of a Sheet when you open the workbook. The host receives a Brain port, a storage adapter and a document ID. The port can serve many documents. Each document has its own head, receipts and history. A Link is optional. A tag can include any set of authorized documents.

**Which pieces do I need?**

| I want to… | Start with | Add when needed |
|---|---|---|
| Calculate a quote without saving it | Sheet kit + input snapshot | Explicit clock and seed for repeatable calculations |
| Keep editing a workbook | Workbook with memory storage | File-backed SQLite for reopening |
| Give an arbitrary part of an app a name | Selection rule + application evaluator + Brain port | SQLite to retain membership across restarts |
| Preview what a change would affect | Link registry + source revision + changed elements | A caller-owned delivery loop or Tray for automatic delivery |
| Review a subset visually | Palette lens + resolved, permitted targets | Saved lens definition for reuse |
| Find earlier yellow highlights | Authored actions in source commits | History pins and retained action coverage |
| Compare unrelated applications | History + authorized document handles | A named tag and durable archive for repeatability |
| Revisit a simulation as understood yesterday | TimeTravel sample on commits | History selectors for modeled time and recording time |

Use matching SDKs and Wasm from the same release. See the [engine mode audit](mayotray.engine-modes.md) to choose between stateless kits, in-memory documents and persistent storage.

## Run the complete investigation

> Of the customers I highlighted in yellow across spreadsheets last week, which still owe us money, have no recorded call since I flagged them, and appear in next month's renewal forecast? Show the outstanding balance once per customer.

The [finance example](../packages/conformance/examples/finance-review.mjs) creates eight documents. Sales and Support contain the highlighted cases. Accounts, Calls and Forecast supply the business records. Link stores ownership. Palette stores a swatch and lens. The example stores the rule in a Table so History can reapply the same declaration to different invoice revisions.

Use Node 24 and the pinned [build tools](../README.md#quick-verification). Run these commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
demo=packages/conformance/examples/finance-review.mjs
db=$(node "$demo" seed)
node "$demo" review "$db"
```

The first process creates a new temporary SQLite file and two named tags. The second opens that file and answers the question. Keep the path to rerun the review. The [History setup](../packages/conformance/examples/history-storage.mjs) uses the same SQLite KV connection and workspace namespace as the documents. Host and History use separate key prefixes.

**One question has three defensible answers.** Fix the highlight period to December 21–27, 2026 UTC. Both flags originally pointed to North. Use the same two gestures and January 2027 forecast window in every row.

| Business records | Ownership | Answer | Explanation |
|---|---|---|---|
| Tuesday, Dec 29 | Tuesday | North · $162.50 | Two flags map to one customer. Two invoices total $125.00 + $37.50. |
| Thursday, Dec 31 | Tuesday | Nobody | North still owes $87.50. A recorded call now follows the flags. |
| Thursday, Dec 31 | Thursday | South · $52.00 | The Support case changed owners. South qualifies and North has a call. |

The last row deliberately reattributes an old case to its current owner. For “who owned each case when I flagged it?”, resolve the owner at **each gesture's** recorded revision or captured relationship pin. The example has no transfers between either flag and Tuesday. A single Tuesday registry would otherwise be insufficient.

**Two further comparisons use the same file.**

| Rule applied to both dates | Tuesday invoices | Thursday invoices |
|---|---|---|
| Original threshold ≥ $100 | inv-1 | Empty |
| Revised threshold ≥ $50 | inv-1, inv-3 | inv-1, inv-3 |

The saved lens pins the original declaration. The second row deliberately overrides that pin for comparison. The lens color changes from yellow to green, while the authored gestures stay yellow. Both accounting snapshots describe the same modeled instant, December 31, 2024. For invoice 1, the amount known by Tuesday was $125.00. By Thursday it was $50.00.

The demo uses fixed rows, USD minor units, a single writer and synthetic coverage evidence. It refuses incomplete call or highlight evidence and unresolved ownership. A live app must supply stable identities, permissions, coverage watermarks and complete record sets. A captured tag preserves exact states. It does not guarantee that related deliveries have settled, or preserve a compacted action log.

## Compose in a Node module

In a Node 24 project, install the SDKs used by the examples:

```sh
npm install @mayotray/sheet @mayotray/brain @mayotray/host @mayotray/link @mayotray/palette @mayotray/history @mayotray/timetravel @mayotray/tray @mayotray/selection
```

Copy the JavaScript blocks in this section into one `.mjs` file in order and run it with Node. The early examples use isolated stores. The later ones share `sales`, `report`, `registry` and `colors`. The simple authorization rule is for local examples only.

### 1. Calculate without a session

```js
import { createWorkbook, createSheetKit } from "@mayotray/sheet"
import { loadSheetWasm } from "@mayotray/sheet/node"

const wasm = loadSheetWasm("tier0_calc")
const ctx = { clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" }
const a1 = { sheetId: 1, row: 1, col: 1 }
const edits = [{ op: "set", ...a1, input: "42" }]
const kit = createSheetKit({ wasm })
const { state } = kit.init({ ctx, names: [] })
const next = kit.apply({ state, ctx, baseTx: state.tx, edits })
console.log(state.tx, next.state.tx) // 0 1
```

The input stays at transaction 0. The caller can discard the output or use it as the next input.

### 2. Let Sheet supply a local Brain and memory

```js
const scratch = createWorkbook({ wasm })
await scratch.create({ requestId: "init" })
await scratch.apply({ requestId: "amount", baseTx: "0", edits })
console.log((await scratch.head()).tx) // 1
```

The workbook supplies a Brain port from the Sheet module and a fresh memory store. A second default workbook has a separate store.

### 3. Share one Brain port across independent workbooks

```js
import { createBrain } from "@mayotray/brain"
import { loadBrainWasm } from "@mayotray/brain/node"
import { MemoryStorage } from "@mayotray/host"

const brain = createBrain({ wasm: loadBrainWasm() })
const memory = new MemoryStorage()
function store(doc, storage = memory) {
  return { doc, storage, brain, actor: "alex", sampleContext: () => ctx,
    authorize: request => request.actor === "alex" &&
      (request.doc === doc || (request.action === "fork" && request.doc === "trial/" + doc)) }
}

const sales = createWorkbook({ wasm, ...store("sales") })
const report = createWorkbook({ wasm, ...store("report") })
for (const book of [sales, report]) await book.create({ requestId: "init" })
await sales.apply({ requestId: "amount", baseTx: "0", edits })
console.log((await sales.head()).tx, (await report.head()).tx) // 1 0
```

The document ID selects the history within a store. The actor identifies who acted. The request ID deduplicates one command within that document. Sharing a Brain port does not link the workbooks. The trial path in the authorization callback permits example 10 to fork each source into one specific destination.

### 4. Persist and reopen

```js
import { createSqliteStore } from "@mayotray/host/sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const path = join(mkdtempSync(join(tmpdir(), "books-")), "finance.sqlite")
const disk = createSqliteStore({ path })
try {
  const saved = createWorkbook({ wasm, ...store("sales", disk) })
  await saved.create({ requestId: "init" })
  await saved.apply({ requestId: "amount", baseTx: "0", edits })
} finally {
  disk.close()
}

const reopened = createSqliteStore({ path })
try {
  const sameBook = createWorkbook({ wasm, ...store("sales", reopened) })
  console.log((await sameBook.head()).tx) // 1
} finally {
  reopened.close()
}
```

The file is a separate store. The example explicitly writes the data into it. Reusing a document name in a different store does not migrate anything. To preserve an existing history, transfer verified state and retained commits or reopen its original backend. Importing just the latest snapshot starts a new history.

### 5. Ask Link for a plan without Tray

```js
import { createLink } from "@mayotray/link"
import { loadLinkWasm } from "@mayotray/link/node"

const link = createLink({ wasm: loadLinkWasm() })
const element = { sheetCell: a1 }
const edge = { id: "amount", enabled: true, mode: "push", transform: "",
  source: { doc: "sales", element }, target: { doc: "report", element } }
const graph = link.add(link.init(), edge)
const sourceRev = await sales.head()
const plan = link.plan({ state: graph, sourceDoc: "sales", sourceRev, changes: [{ element }] })
const [delivery] = plan.deliveries
console.log(delivery.action, (await report.head()).tx) // deliver 0
```

No report edit has happened. This example supplies the complete single-cell change. Real applications include formula dependents and account for gaps in retained changes.

### 6. Execute one planned delivery yourself

```js
// This connector only accepts one numeric literal in A1.
const { state: pinned } = await sales.snapshot({ at: sourceRev.tx })
const source = pinned.cells.find(c => c.sheetId === 1 && c.row === 1 && c.col === 1)
if (source?.kind !== "literal" || source.value[0] !== "number") throw Error("Expected number")
const requestId = delivery.requestId
await report.apply({ requestId, baseTx: "0",
  edits: [{ op: "set", ...a1, input: source.input }] })
const targetRev = await report.head()
const applied = { linkId: edge.id, sourceRev, outcome: { kind: "applied",
  targetTx: targetRev.tx, targetRev, requestId, mappingVersion: "numeric-literal/1" } }
const acknowledged = link.recordDelivery({ state: graph, ...applied })
console.log(acknowledged.cursors[0].lastApplied.targetTx) // 1
```

This is a single-writer illustration. A production connector needs a durable pending command, source and target authorization, stable request IDs, conflict handling and recovery after lost replies. Capture the exact target revision from the committed receipt when there are concurrent writers. Reuse the original command on retry.

### 7. Give Link its own versioned registry

```js
import { createRecordHost } from "@mayotray/host"
import { linkModel, registryAt } from "@mayotray/link"

const registry = createRecordHost(store("links"), linkModel(link))
await registry.create({ requestId: "init" })
await registry.apply({ requestId: "connect", baseTx: "0",
  edits: [{ op: "add", links: [edge] }] })
await registry.apply({ requestId: "ack", baseTx: "1",
  edits: [{ op: "recordDeliveries", deliveries: [applied] }] })
const oldGraph = registryAt((await registry.revisionAt("1")).state)
console.log(oldGraph.links.length, (await registry.head()).tx) // 1 2
```

Here the two commands reconstruct the small example. In a running app, start with this document and submit each edit once. Derive plans from `registryAt` and record outcomes through the same host. Leave the outbox in the coordinator. If you use Tray, let its coordinator own the registry and delivery state rather than writing a second registry for the same links.

### 8. Show a Palette lens without changing Sheet

```js
import { createPalette, paletteModel, resolveLens, project } from "@mayotray/palette"
import { loadPaletteWasm } from "@mayotray/palette/node"

const palette = createPalette({ wasm: loadPaletteWasm() })
const colors = createRecordHost(store("colors"), paletteModel(palette))
const swatch = { id: "attention", version: "1", value: "#ff0" }
await colors.create({ requestId: "init" })
await colors.apply({ requestId: "define", baseTx: "0", edits: [
  { op: "swatch", swatch },
  { op: "lens", lens: { id: "review", label: "Review", channel: "outline",
    swatchId: "attention", priority: 1, selection: { doc: "rules", id: "large" } } }
] })
const visible = [{ source: "sales", id: "invoice-17" }]
const matches = visible.filter(item => item.id === "invoice-17")
const lens = resolveLens((await colors.read()).state, "review", matches)
console.log(project([lens], visible).overlay[0].color) // #ff0
```

The example supplies one permitted match directly. In the finance demo, the evaluator resolves the selection against each requested invoice revision. The renderer discards the overlay when the user closes it. Recompute permissions before rendering a cached result.

### 9. Record an actual highlight

```js
const occurredAtMs = String(Date.now())
const txMeta = palette.record({
  eventId: "highlight-1", gestureId: "gesture-1", occurredAtMs,
  origin: "manual", operation: "apply", channel: "highlight",
  targets: [{ id: "invoice-17", original: "Sheet1!A1" }],
  after: palette.mark(swatch)
})
await sales.apply({ requestId: "highlight-1", baseTx: "1", txMeta,
  edits: [{ op: "set", sheetId: 1, row: 1, col: 2, input: "yellow" }] })
```

This app represents the visible mark in a companion column. Its renderer interprets that value. The action shares the commit with the change. A later swatch edit cannot rewrite its resolved color. A raw import, existing cell fill or temporary overlay alone cannot prove that Alex highlighted anything.

### 10. Tag a workspace and continue in a private fork

```js
import { createHistory } from "@mayotray/history"
import { loadHistoryWasm } from "@mayotray/history/node"

const history = createHistory({ wasm: loadHistoryWasm() })
const members = [sales, report, registry, colors]
await history.tag("finance", "before-review", members)
const cut = await history.inspect("finance", "before-review", members)
console.log(cut.map(({ pin }) => [pin.doc, pin.tx]))
const destinations = new Map(cut.map(({ pin }) => [pin.doc, "trial/" + pin.doc]))
const trial = await history.forkWorkspace("finance", "before-review", members, destinations)
const trialSales = createWorkbook({ wasm, ...store("trial/sales", trial.storage) })
await trialSales.apply({ requestId: "trial", baseTx: "0",
  edits: [{ op: "set", ...a1, input: "900" }] })
console.log((await sales.head()).tx, (await trialSales.head()).tx) // 2 1
```

The tag contains Sales 2, Report 1, Link 2 and Palette 1. It is a captured tag. The example purposely does not dispatch the last Sales edit. A settled tag additionally needs a verified Link proof. `forkWorkspace` stages the documents in private memory and keeps endpoint identities intact. Remap references and authorize any new delivery bindings before making a copy live. Include the rules document too when the lens must remain independently resolvable.

### 11. Separate modeled time from recording time

```js
import { createTimeTravel, execution } from "@mayotray/timetravel"
import { loadTimetravelWasm } from "@mayotray/timetravel/node"

const time = createTimeTravel({ wasm: loadTimetravelWasm() })
const clock = time.create({ clockId: "close", runId: "base", positionMs: String(Date.parse("2024-12-31")),
  timeZone: "UTC", tzVersion: "2026e" })
const model = createWorkbook({ wasm, ...store("simulation") })
await model.create({ requestId: "init", ...execution(clock, "7") })
await model.apply({ requestId: "correction", baseTx: "0", edits, ...execution(clock, "7") })
const knownBy = (await model.recording("1")).recordedAtMs
const result = await history.at(model, { clockId: clock.clockId, runId: clock.runId,
  segmentId: clock.segmentId, clockMs: clock.positionMs, recordedAtMs: knownBy })
console.log(result.status, result.point.state.cells[0].input) // Found 42
```

For “changes we made in the last ten minutes,” use `history.between` with a recording interval. For “what was the balance on the simulated close date, as we knew it yesterday,” hold the modeled instant fixed and move the recording cutoff. A revision pin resolves ties and identifies one precise state. The injected clock and recording samples come from the host.

## Use Tray or standalone Selection

### 12. Let Tray deliver between workbooks

Start a separate module for this example.

```javascript
import { openTray, sheetCell } from "@mayotray/tray"
import { loadSheetWasm } from "@mayotray/sheet/node"
import { loadBrainWasm } from "@mayotray/brain/node"
import { loadLinkWasm } from "@mayotray/link/node"

const wasm = { sheet: loadSheetWasm("tier0_calc"),
  brain: loadBrainWasm(), link: loadLinkWasm() }
const tray = await openTray({ wasm })
const sales = await tray.create("sheet", "sales")
const report = await tray.create("sheet", "report")
await tray.link(sales.cell("A1"), report.cell("A1"))
await sales.set("A1", "42")
console.log((await tray.status()).settled, await report.read("A1"))
```

The report now holds 42 as a typed numeric scalar. For persistent coordination, use `openSqliteTray({ wasm, path })` from `@mayotray/tray/sqlite`. Keep a single writer responsible for each delivery. Use Link directly when you want inspection, dependency checks, or your own dispatcher.

### 13. Resolve a named rule inside Tray

Continue the previous module.

```javascript
const saved = await tray.selections.define({
  doc: "sales", name: "Large balances",
  inputs: [sheetCell("A1"), sheetCell("A2")],
  block: { runtime: "tray.scalar/1", source: "number >= 40" }
}, null)
await sales.set("A2", "55")
const current = await tray.selections.read({ doc: "sales", name: "Large balances" })
console.log(saved.result.refs.length, current.result.refs.length) // 1 2
```

Tray supplies the Sheet adapter and runs the scalar predicate. Its selection log records the ordered references and their input revision. A source edit can advance the log even when the rule is unchanged. Close the Tray with `tray.close()` when finished.

### 14. Use Selection without Tray

In a separate module, copy examples 1 and 3, then append this block. The resolver reads the exact input revision it is given.

```javascript
import { createSelections } from "@mayotray/selection"

const selections = createSelections({
  actor: "alex", brain,
  authorize: ({ doc, actor }) => actor === "alex" && doc === "sales",
  head: () => sales.head(),
  async resolve(rule, input) {
    if (rule.block.runtime !== "literal/1") return null
    const { state } = await sales.snapshot({ at: input.tx })
    return rule.inputs.map(ref => state.cells.some(c =>
      c.sheetId === ref.sheetId && c.row === ref.row && c.col === ref.col &&
      c.kind === "literal" && c.input === rule.block.source))
  }
})
const first = await selections.define({ doc: "sales", name: "Answer",
  inputs: [a1], block: { runtime: "literal/1", source: "42" } }, null)
console.log(first.result.refs.length) // 1
```

The application handles reference interpretation. The catalog owns the name, rule and versioned results. Use the [Selection SQLite adapter](../packages/selection/README.md#select-overtime-shifts) to retain them across restarts without Tray.

## Shared initialization

The [Host session](../packages/host/src/session.ts) binds a Brain port, storage, actor, authorization and execution context. The application provides the Wasm modules, actor and policy in this example.

```ts
import { createKvStorage, createLocalSession, createSession } from "@mayotray/host"
import { createSqliteKV } from "@mayotray/kv/sqlite"
import { createSheet, createDurableSheet } from "@mayotray/sheet"
import { createDurableLink } from "@mayotray/link"
import { createDurablePalette } from "@mayotray/palette"
import { createDurableTimeTravel, execution } from "@mayotray/timetravel"
import { createKvHistory } from "@mayotray/history"

const pure = createSheet({ wasm: sheetWasm })
const local = createLocalSession({ brain })
const scratch = local.open("preview", createDurableSheet, { wasm: sheetWasm })

using kv = createSqliteKV({ path: "app.sqlite" })
const namespace = "finance"
const session = createSession({
  storage: createKvStorage(kv, namespace), brain, actor, authorize, sampleContext
})
const book = session.open("accounts", createDurableSheet, { wasm: sheetWasm })
const colors = session.open("colors", createDurablePalette, { wasm: paletteWasm })
const links = session.open("relationships", createDurableLink, { wasm: linkWasm })
const clock = session.open("time", createDurableTimeTravel, { wasm: clockWasm })
const history = createKvHistory({ wasm: historyWasm, kv, namespace })
```

Opening a handle performs no writes. Create each document once. Supply the same namespace and IDs after a restart.

```ts
await clock.create({ requestId: "start", origin: {
  clockId: "close", runId: "baseline", positionMs: "1704067200000",
  timeZone: "UTC", tzVersion: "2026e"
} })
const sample = execution(await clock.sample(), "7")
await book.create({ requestId: "start", ...sample })
await colors.create({ requestId: "start", ...sample })
await links.create({ requestId: "start", ...sample })
const members = [book, colors, links, clock] as const
await history.tag("quarter", "opening", members)
const opening = await history.inspect("quarter", "opening", members)
```

Each document has its own transactions and request IDs. A tag can include any subset. The shared session establishes no reactive links. Use `snapshot()` for the complete document and Sheet's `read` for a range. Pass engine-specific options beside `wasm`. Existing factories can also accept `store: session.store("accounts")`.

Keep the database open while handles use it. A direct SQLite Host store and a KV-backed store use different tables. Switching adapters requires an explicit data transfer. Use the original adapter to reopen existing documents.

| Separate choices | Guidance |
|---|---|
| Use a selection once | Evaluate the predicate over authorized caller-owned input without saving a rule. |
| Save a dynamic selection | Define a rule for the actor, document and name. Use `refresh` to evaluate it again and record the result. |
| Freeze a particular set | Read a pinned selection version or persist the exact references as application data. |
| Cache additional projections | Key them by declaration pin, input pins, evaluator build, context and permission scope. Recheck access on every read. |
| Analyze membership over time | Build an optional Table of entered/exited IDs. Include the rule pin and input revision for each transition. |
| Observe health | Version Tray policies and irreducible observations. Evaluate with an explicit time. Keep pending deliveries out of restoration. |

## Questions agents can answer when the inputs exist

| Ask | Required evidence and operation |
|---|---|
| Which customers changed payment state in week 36, then changed back? | Scan every recorded Sheet revision with `history.transitions`. Project stable customer IDs. Compare intermediate values, including reversals. |
| Which customers would today's $50 rule have caught at each Friday close? | Pin the current declaration once. Use `history.reapply` over the retained Friday revisions. Supply the correct schema and evaluator version. |
| Which accounts spent more than seven days in review before their first call? | Record entry and exit intervals, choose the time axis, and join call events. Mark gaps as unknown. |
| Did the forecast change because the amount changed, the rule changed, or the owner changed? | Compare the same two cuts while varying one of Sheet, Selection and Link at a time. Report interactions if multiple changes are required. |
| Which published decks might reflect the bad rate even though it has been fixed? | Retain delivery acknowledgments, mapping versions, target pins and publication evidence. Trace actual deliveries through historical graphs. |
| Would last month's workspace have passed today's health policy? | Pin the new policy and the old observations. Recompute without replaying deliveries. Missing observations limit the answer. |

The engines operate on authorized inputs. A query tool must discover the permitted sources, choose time semantics, check coverage, and return evidence. Where a record was never captured or was discarded, report the missing interval.

The [persistence guide](mayotray.persistence.md) covers KV, adapters, recovery and retention.
