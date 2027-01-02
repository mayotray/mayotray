---
name: mayotray
description: Choose and wire mayotray packages for editable business models, exact accounting, scheduling, document projections, file interchange and replayable revisions. Use when building or debugging @mayotray SDK, Wasm, SQLite, Worker, Brain or Link integrations, or importing and exporting business files such as XLSX, CSV, OFX, UBL or iCalendar.
---

# mayotray

Start with the decision the application must explain. For example: “Which
price rule produced this invoice, and would it still match after a credit?”

- **Use plain TypeScript** for fixed, developer-owned logic: input adapters,
  routing, a one-off predicate, or a calculation that changes only on deploy.
- **Use mayotray** for live models users or agents edit, auditable conservation
  of money or quantities, replayable revisions, or the same deterministic
  result across runtimes. Keep the model as data, not generated code.
- Start with one primitive and a disposable snapshot. Add a durable host for
  concurrent edits or history. Add Link only across independently revised
  documents. A report is usually a projection, not a second source of truth.

The experimental SDKs wrap pure Blood Wasm engines. The application owns
authentication, authorization, storage, external facts, I/O and side effects.
Pin the packages and Wasm together. Check the installed package's public
types and `exports` before writing an adapter; never import its internals.

## Choose the package

| Group | Package | Use it for |
| --- | --- | --- |
| Substrate | `@mayotray/host` | Wasm execution, storage adapters, durable edits, receipts, subscriptions and replay |
| Substrate | `@mayotray/kv` | Ordered transactional key-value storage in memory and SQLite |
| Substrate | `@mayotray/palette` | Recall authored highlights and render temporary review lenses |
| Substrate | `@mayotray/timetravel` | Advance and fork modeled clocks independently of recording time |
| Substrate | `@mayotray/history` | Align, compare and tag revisions across independent applications |
| Substrate | `@mayotray/brain` | Plan transactions and verify revision chains and retained reads |
| Substrate | `@mayotray/link` | Route selector changes between documents and check settlement |
| Substrate | `@mayotray/selection` | Save named membership rules and read ordered references at prior revisions |
| Substrate | `@mayotray/tray` | Deliver values between Sheet, Slides and Doc using Host and Link |
| Substrate | `@mayotray/cloudflare` | Durable Object SQLite storage, delivery outbox and realtime catch-up |
| Core primitives | `@mayotray/ledger` | Double-entry postings, reversals and account balances |
| Core primitives | `@mayotray/inventory` | Stock movements, reservations, lot valuation and build capacity |
| Core primitives | `@mayotray/commitments` | Offers, orders, fulfillment, claims and labeled holds |
| Core primitives | `@mayotray/reconcile` | Match two signed pools, clear balances and close statements |
| Core primitives | `@mayotray/rates` | Effective-dated prices, tiered quotes and taxes |
| Core primitives | `@mayotray/allocations` | Exact splits, proration, depreciation and loan schedules |
| Core primitives | `@mayotray/timesheets` | Punches, overtime, leave, approvals and job costs |
| Core primitives | `@mayotray/schedule` | Dispatch jobs against resource skills, capacity and availability |
| Core primitives | `@mayotray/queue` | Route cases to agents and track active-time service deadlines |
| Core primitives | `@mayotray/calendar` | Expand recurrences, resolve wall time and find busy intervals |
| Core primitives | `@mayotray/plan` | Model task dependencies, working calendars and project delays |
| Core primitives | `@mayotray/todos` | Ordered lists, subtasks, checklists and recurring work |
| Core primitives | `@mayotray/markdown` | Parse text, extract tasks and links, edit sections and render HTML |
| Core primitives | `@mayotray/table` | Validate typed rows and preview changes |
| Core primitives | `@mayotray/facts` | Derive conclusions from assertions and explain the evidence |
| Core primitives | `@mayotray/graph` | Traverse directed relationships and trace dependency paths |
| Core primitives | `@mayotray/workflow` | Track entity lifecycles, approval quorums and deadlines |
| Core primitives | `@mayotray/policy` | Evaluate principal, action and resource rules with evidence |
| Core primitives | `@mayotray/config` | Resolve typed settings, feature flags and vocabularies |
| Core primitives | `@mayotray/pipeline` | Step a dataflow graph while the host executes external work |
| Core primitives | `@mayotray/emulate` | Simulate HTTP responses, state changes and webhook intents |
| Core primitives | `@mayotray/search` | Rank a bounded document collection with filters and highlights |
| Projections | `@mayotray/sheet` | Recalculate spreadsheet formulas and inspect dependencies |
| Projections | `@mayotray/doc` | Bind structured documents and decks to revisioned values |
| Projections | `@mayotray/sql` | Read-only queries and materialized views over supplied tables |
| Projections | `@mayotray/pdf` | Measure report layouts and render PDF bytes |
| Projections | `@mayotray/slides` | Author spatial slides, themes and ordered elements |
| Projections | `@mayotray/diagram` | Edit a measured graph scene and route connections |
| Projections | `@mayotray/video` | Compile edit decisions into a render plan, not encoded media |
| Tooling | `@mayotray/cli` | Inspect, audit, preview and verify local evidence offline |

If npm cannot find a package or subpath listed here, the installed release
predates it. Check `npm view @mayotray/<kit> version exports`; do not
substitute a similarly named package.

## Read and write external files

Use the codec in the package that owns the data instead of writing a parser.
Import the exact subpath, not the package root:

| Format | Import from | Functions |
| --- | --- | --- |
| Excel | `@mayotray/sheet/xlsx` | `createXlsxCodec({ wasm })`: `import`, `export` |
| CSV, worksheet | `@mayotray/sheet/csv` | `createSheetCsvCodec({ wasm })`: `import`, `export`, `scan` |
| CSV, typed rows | `@mayotray/table/csv` | `createTableCsvCodec({ wasm })`: `import`, `appendRows`, `export`, `scan` |
| JSON Lines, NDJSON | `@mayotray/table/jsonl` | `importJsonl`, `exportJsonl` |
| Word | `@mayotray/doc/docx` | `createDocxCodec({ wasm })`: `import`, `export` |
| PowerPoint | `@mayotray/slides/pptx` | `createPptxCodec({ wasm })`: `import`, `export` |
| iCalendar events | `@mayotray/calendar/ics` | `importIcs(kit, …)`, `exportIcs(kit, …)` |
| iCalendar VTODO | `@mayotray/todos/vtodo` | `importVtodo`, `exportVtodo` |
| todo.txt | `@mayotray/todos/todotxt` | `importTodoTxt`, `exportTodoTxt` |
| OFX, QFX, QBO bank statement | `@mayotray/reconcile/ofx` | `importOfx`, `exportOfx` |
| ISO 20022 camt.053 statement | `@mayotray/reconcile/camt053` | `importCamt053`, `exportCamt053` |
| Beancount | `@mayotray/ledger/beancount` | `importBeancount`, `exportBeancount` |
| IIF | `@mayotray/ledger/iif` | `importIif`, `exportIif` |
| UBL 2.1 order, receipt, invoice, credit | `@mayotray/commitments/ubl` | `importUbl`, `exportUblOrder`, `exportUblReceiptAdvice`, `exportUblInvoice`, `exportUblCreditNote` |
| Microsoft Project XML | `@mayotray/plan/mspdi` | `importMspdi`, `exportMspdi` |
| SCXML state machine | `@mayotray/workflow/scxml` | `importScxml`, `exportScxml` |
| n8n workflow JSON | `@mayotray/pipeline/n8n` | `createN8nCodec()`: `import`, `export` |
| TOML | `@mayotray/config/toml` | `importToml`, `exportToml` |
| dotenv | `@mayotray/config/dotenv` | `importDotenv`, `exportDotenv` |
| Graphviz DOT | `@mayotray/graph/dot` | `importDot`, `exportDot` |
| JSON Graph Format | `@mayotray/graph/jgf` | `importJgf`, `exportJgf` |
| Mermaid, SVG, scene JSON | `@mayotray/diagram/codecs` | `fromMermaid`, `toMermaid`, `toSvg`, `toSceneJson` |
| OpenTimelineIO | `@mayotray/video/otio` | `importOtio`, `exportOtio` |
| Final Cut Pro XML | `@mayotray/video/fcpxml` | `importFcpxml`, `exportFcpxml` |
| CMX 3600 EDL | `@mayotray/video/edl` | `importEdl`, `exportEdl` |
| FFmpeg graph, SRT and WebVTT | `@mayotray/video/ffmpeg` | `lowerFFmpeg`, `exportCaptions` (export only) |

- The five `{ wasm }` codecs load their own module. On Node, append `/node` to
  the subpath for its loader: `loadXlsxWasm`, `loadSheetCsvWasm`,
  `loadTableCsvWasm`, `loadDocxWasm` or `loadSlidesPptxWasm`. `ics` takes an
  existing calendar kit. The rest need no Wasm.
- An import returns a detached snapshot, records or proposed edits. Review
  them, then `apply` them to the kit. It never commits or merges history.
- Codecs refuse unsupported input. XLSX, CSV, JSON Lines, Word, PowerPoint,
  iCalendar, VTODO, todo.txt, Microsoft Project, SCXML and n8n accept
  `partial: true` and report `losses`; show those to the user. Mermaid uses
  `{ mode: "strict" }` or `{ mode: "partial" }`; always pass one.
  The others are strict only.
- Files are not backups. Keep native snapshots for history and replay.

## Get the units and boundaries right

- Supply `ctx` explicitly: `clockMs` (UTC milliseconds), `seed`, `timeZone`
  and `tzVersion`. Record the values with the operation. Replay the same
  context, not the current clock, time zone database or a fresh seed.
- Use canonical decimal **strings** for `i64` fields. With two minor digits,
  12.34 is `"1234"`. Never pass a float, a formatted amount or an integer
  rounded through `Number`. Use `BigInt` for exact host calculations and
  serialize back to strings. `tx` is an unsigned decimal string.
- Follow the field type, not its suffix: some kits require safe JSON integers
  for counts, times or rates. Choose currency, scale and rounding before
  computing. Do not post a returned ledger template without mapping accounts
  and assigning a unique posting identity.

### Percentages are not interchangeable

| Example: 0.5% | Field | Denominator |
| --- | --- | --- |
| Tax in `rates` | `ratePpm: "5000"` | 1,000,000 |
| Per-period loan in `allocations` | `rate: { partsPerHundredMillion: "500000" }` | 100,000,000 |

`allocations` also accepts the legacy `microBasisPoints` spelling for the
**same hundred-millionths**, not literal micro-bps. Prefer the explicit name
or a rational such as `{ numerator: "1", denominator: "240" }` for 5% nominal
annual divided by twelve. Use one representation only. The `rates` tax key
is `ratePpm`, not `rateMicroBps`. Check the sum after allocating residual cents.

### Separate claims, clearing and postings

1. `commitments` records `offer`, `commit`, `tender`, `fulfill`, `release`,
   `claim` and `hold`. Use `positions` for quantities and `standing` for a
   claim. A hold names a `claimId`, `legId` and opaque `tag`; use the line ID
   for a lined leg. A negative hold releases only that tag.
2. For each leg, `unheldMinor` is `remainingMinor` less the holds in
   `heldByTag`, not a payment authorization or cash balance. Bill net and
   leave work unclaimed **or** bill gross and hold retainage, never both.
   A credit consuming held value must specify `extinguishHolds` on that leg.
3. `reconcile` owns clearing. Model cash, withholding tax (WHT) and joint-check
   allocations explicitly, not as claim holds. In one currency, use the same
   sign convention on both sides: left allocations + variances = right
   allocations. For a claim of `"10000"`, cash of `"9000"` plus an evidenced
   `"1000"` tax variance can clear it. Do not count one joint check twice.
4. Review `proposeMatches` before `clear`. Record authorized entries in
   `ledger`; a proposal is not a payment, endorsement, or posting.

### Project time before dispatch

`schedule` and `queue` are calendar-agnostic. Expand shifts, holidays and
local time rules first. Pass sorted, disjoint **half-open** `[startMs, endMs)`
windows as objects, not tuples: `{ startMs: 0, endMs: 3600000 }`. Both fields
are safe integer milliseconds. Adjacent windows can share an endpoint.
Use resource `availability` in `schedule` and calendar `intervals` in `queue`.
If `dueAtMs` is null, distinguish `horizonExhausted` from a paused clock.
For `timesheets`, split punches at local day boundaries and supply `workDay`;
for `allocations`, period timestamps are decimal strings instead.

## 1. Node 24: persist a local board

Install `@mayotray/host`, `@mayotray/brain` and `@mayotray/todos`. The kit's
`/node` loader reads packaged bytes; `compileBuild` measures the domain
module for strict history. Use a file for durability, not `:memory:`.

```ts
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { compileBuild } from "@mayotray/host";
import { createSharedHostClient } from "@mayotray/host/client";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createDurableTodos } from "@mayotray/todos";
import { loadTodosWasm } from "@mayotray/todos/node";

const ctx = { clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" };
const doc = "close";
using storage = createSqliteStore({ path: "work.sqlite" });
const host = createDurableTodos({
  wasm: compileBuild(loadTodosWasm()),
  store: {
    doc, storage, actor: "local", requireBuild: true,
    brain: createBrain({ wasm: loadBrainWasm() }),
    authorize: r => r.actor === "local" && r.doc === doc,
    sampleContext: () => ctx,
  },
});
await host.create({ requestId: "init" });
const { revision } = await host.read();
const feed = host.subscribe(doc, { sinceRevision: revision }, async event => {
  if (event.type === "resync_required") {
    const full = await host.read({ at: event.head.tx });
    console.log("Reload", full.revision, full.state.todos.length);
  } else {
    console.log(event.tx, event.diff?.changedInputs);
  }
});
try {
  await feed.ready;
  await host.apply({ requestId: "seed", baseTx: "0", edits: [
    { op: "upsertList", list: { id: "work", name: "Work" } },
    { op: "createTodo", todo: { id: "review", listId: "work", title: "Review" } },
  ] });
  await feed.poll();
} finally {
  feed.unsubscribe();
}
```

This single-user example uses fixed inputs for reproducibility. In a service,
authenticate the actor and authorize each action. Retry a lost reply with the
**identical request** and `requestId`. For a new edit, use a fresh ID and the
reviewed `baseTx`. On `Conflict`, read the new head and reconcile first.

Keep the full `{ tx, digest, engine }` cursor. On `resync_required`, replace the
committed baseline before accepting more diffs. A shared storage object wakes
its listeners; poll for writes from other processes. A failed listener can be
retried with `poll()`, so make its effects idempotent.

For multiple views, use one shared client in the same storage scope instead
of a subscription per view:

```ts
const client = createSharedHostClient({ docId: doc, host });
const requestId = crypto.randomUUID();
const leave = client.subscribeView(event => {
  if (event.type === "error") console.error(event.error);
  else console.log(event.type, event.latestRevision.tx, event.draft);
});
try {
  await client.poll();
  client.setDraft([{ op: "setStatus", todoId: "review", status: "done" }]);
  await client.commitDraft({ requestId });
} finally {
  leave();
}
```

`remote_advance` updates the committed view without rebasing the draft.
Keep the original save request ID for retries. After review, `clearDraft()`
then `setDraft(...)` to rebase. Finish pending work before closing storage.

## 2. Cloudflare Workers: Durable Object SQLite and an outbox

Use one SQLite-backed Durable Object per consistency boundary. Pass its
`ctx.storage` as `backend`; this is not the model's clock context. Import
static Wasm modules, not `/node` loaders. Configure idle memory once per
isolate. The budget is not a hard limit: the newest idle instance can exceed it.

```ts
import { createBrain } from "@mayotray/brain";
import brainWasm from "@mayotray/brain/wasm/mayotray_brain.wasm";
import {
  createWasmLinkPort, SqliteLinkOutbox, SqliteStorage, type SqliteBackend,
} from "@mayotray/cloudflare";
import { configureWasmCache, parseCanonical, registerPrebuiltModule } from "@mayotray/host";
import linkWasm from "@mayotray/link/wasm/link.wasm";
import { createDurableTodos, type MutationDiff, type TodosStoreOptions } from "@mayotray/todos";
import todosWasm from "@mayotray/todos/wasm/todos.wasm";

configureWasmCache({ maxIdleBytes: 16 * 1024 * 1024 });
const brain = createBrain({ wasm: brainWasm });
const link = createWasmLinkPort(linkWasm);

export async function openBoard(
  backend: SqliteBackend, digest: string,
  options: Omit<TodosStoreOptions, "brain" | "storage">,
  freeze: Parameters<SqliteLinkOutbox["stage"]>[2]["freeze"],
) {
  const wasm = await registerPrebuiltModule(todosWasm, { digest });
  const outbox = new SqliteLinkOutbox(backend, link);
  const storage = new SqliteStorage(backend, {
    project(doc, entry) {
      if (entry.diff === null) return;
      const diff = parseCanonical(entry.diff) as MutationDiff;
      outbox.stage(doc, entry.revision, {
        changes: [...diff.changedInputs, ...diff.recomputedDependents], freeze,
      });
    },
  });
  const store = { ...options, storage, brain, requireBuild: true };
  return { host: createDurableTodos({ wasm, store }), outbox };
}
```

- Verify the artifact at build time. Pass its trusted lowercase SHA-256 hex
  digest without a prefix. Registration alone cannot prove module identity.
  Provide `readBytes` to `registerPrebuiltModule` if sealing archives.
- Register bindings with `outbox.addLink`. Capture target bases before the
  source mutation. The application supplies `freeze`, returning `{ targetBase,
  command }` with canonical JSON for the exact target edit, planned `requestId`,
  `baseTx` and any explicit `ctx`. Scope these inputs to the mutation.
- `project` is synchronous. Let failures roll back the source and outbox
  together. Never await or send RPCs there. After commit, use `drainOutbox`
  and `receiveFrozenDelivery` from `@mayotray/cloudflare/outbox`. Acknowledge
  successful target receipts, not a later head. There is no cross-object
  transaction. Use `outbox.ackObserved` for verified non-overlaps.

## 3. Browser or Worker bundle: run without storage

Use browser-clean package roots. Each engine package exports the URL of its
packaged Wasm, such as `markdownWasmUrl`, `todosWasmUrl` or `sheetWasmUrl`.
Vite emits that asset with no configuration. Fetch it and pass the bytes, not
the URL. Keep `/node`, filesystem and SQLite imports out of this bundle.

```ts
import { createMarkdown, markdownWasmUrl } from "@mayotray/markdown";

const response = await fetch(markdownWasmUrl!);
if (!response.ok) throw new Error(`Wasm request failed: ${response.status}`);
const kit = createMarkdown({ wasm: await response.arrayBuffer() });
const page = kit.parse("# Close\n\n- [ ] Review\n");
const { tasks, toc } = kit.extract(page);
const html = kit.renderHtml(page);
```

esbuild keeps the URL but does not copy the file: serve the package's
`wasm/*.wasm` beside the bundle. In a Worker, import the static module from
`@mayotray/markdown/wasm/markdown.wasm` as in section 2 instead of fetching.

`taskIndex` and block offsets belong to that revision. Re-extract after
editing; don't treat a Markdown checkbox index as a stable `todos` ID.

## 4. Brain + Link: coordinate verified revisions

For declarative delivery, use `openTray` from `@mayotray/tray` in memory or
`openSqliteTray` from `@mayotray/tray/sqlite` on Node. Tray first ships in
0.4.0; use matching SDKs and guest builds. Back up SQLite files from older
pre-release Tray builds before opening them: supported files migrate one way.
Pass Wasm bytes for Brain, Link and each mounted engine. Call `settle()`
after direct Host edits or a restart. Check `settled`, `pending` and `failed`
before publication; a settled cut alone does not prove target values match.

Brain plans commits inside the durable host. `Revision.digest` identifies
state, not its history. Preserve trusted commit pins separately. For detached
verification, use `host.slice(start.tx, end.tx, end)` then
`host.reexecute(slice, { start, end })` with trusted `CommitPin` bounds.
Replay does not write live state or send deliveries.

Link plans **after** the source revision exists. For the board above, create
the registry once and persist it outside revertible rows:

```ts
import { createLink, type LinkRegistry } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import type { Revision } from "@mayotray/host";
import type { MutationDiff } from "@mayotray/todos";

const link = createLink(loadLinkWasm());
const initial = link.add(link.init(), {
  id: "review-note", enabled: true, mode: "push", transform: "",
  source: { doc: "close", element: { named: { namespace: "mayotray.todos", key: "todo/review" } } },
  target: { doc: "note", element: { named: { namespace: "mayotray.markdown", key: "document" } } },
});

function planReview(state: LinkRegistry, sourceRev: Revision, diff: MutationDiff) {
  const changes = [...diff.changedInputs, ...diff.recomputedDependents];
  return link.plan({ state, sourceDoc: "close", sourceRev, changes });
}
```

1. Pair the complete journal diff with its exact revision. Use a subscription's
   `revision` event or read `host.read({ at: diff.tx })` for a `changesSince`
   result. For a gap or oversized diff, request `gap: true, changes: []` and
   handle `fullResync`. Never acknowledge a missing diff as an empty one.
2. A plan is not permission. Resolve the pinned inputs, map units and authorize
   each edit. Preserve Link tags such as `i64Decimal` and `errorCode`; never
   convert a formula error into text or zero. Freeze and persist each command
   before sending. Reuse its planned request ID on retry.
3. For delivered work, call `link.recordDeliveries({ state, deliveries })`
   with **results**, not planned actions. Each result has `linkId`, `sourceRev`
   and `outcome`. For `kind: "applied"` retain `targetTx`, `targetRev`,
   `requestId` and `mappingVersion`. Order by source tx per document. Persist
   the returned registry atomically; a refusal cannot undo external writes.
4. If a selector did **not** overlap, use
   `link.ackObserved({ state, linkId, sourceRev, changes })` for the next
   contiguous revision. Persist its result. If it overlapped but the mapped
   value is identical, verify the previous full target pin before recording
   `unchanged`. Neither case is a new target write.
5. Before release, call `link.checkCut({ state, members })` with verified
   `{ doc, tx, digest }` pins. Require `consistent` and `settled`; inspect
   `blockers` otherwise. Record which exact revisions the publication used.

## Agent tools and offline diagnostics

Read the package's `./tools.json` export, for example
`@mayotray/todos/tools.json` or `@mayotray/link/tools.json`. These are data
descriptors, not handlers. Validate inputs, authorize access, resolve history
to verified snapshots and preserve typed refusals. Page results, not evidence.

Install this skill with `npx skills add mayotray/mayotray --skill mayotray`.
With `@mayotray/cli` installed, `mayotray --skill` prints the bundled copy
offline. For a saved board snapshot, start read-only:

```sh
mayotray --help
mayotray inspect todos.json --json
mayotray trace todos.json --target review
mayotray preview todos.json --set '{"op":"setStatus","todoId":"review","status":"done"}'
mayotray verify close.slice.json --pins trusted.json --json
```

`preview` does not commit. Exit 0 means success (check warnings), 1 means
usage, input or runtime failure, and 2 means a refusal, finding or failed
verification. Never infer approval from a successful inspection.
