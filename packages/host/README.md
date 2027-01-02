# `@mayotray/host`

**Role:** Host is MIT runtime infrastructure, not a primitive or composed
application. The browser-clean root implements framing, durable history and
replay over caller-supplied kits, Brain ports and storage adapters. Host does
not package its own Wasm or expose `/node`; load guest bytes through a kit's
loader or supply your own compiled module.

## Install

```sh
pnpm add @mayotray/host
# or
npm install @mayotray/host
```

## Entry points

- `@mayotray/host` provides the browser-safe runtime, durable host, canonical
  JSON, replay and in-memory storage. `parseCanonical(text, maxBytes)` checks
  the UTF-8 byte limit (32 MiB by default) before parsing and throws `RangeError`
  if exceeded. This does not raise the 8 MiB Wasm frame limit.
- `@mayotray/host/client` shares a committed snapshot and draft across views.
- `@mayotray/host/sqlite` and `@mayotray/host/sqlite/node` expose the same
  local storage APIs. Both require `node:sqlite` and are excluded from browser builds.
- `@mayotray/host/testing` exports `runStorageAdapterSuite` and fixture types
  for testing an adapter's commit, retry, recovery and history checks.
- `@mayotray/host/csv` exposes the shared `openCsv` adapter, `CsvRefusal` and
  CSV types. For a ready-to-use codec, use `@mayotray/table/csv` or
  `@mayotray/sheet/csv` with that kit's CSV Wasm.

## Sessions and KV storage

```ts
import { createKvStorage, createSession, createLocalSession } from "@mayotray/host"
import { createSqliteKV } from "@mayotray/kv/sqlite"
import { createDurableTodos } from "@mayotray/todos"

const scratch = createLocalSession({ brain })
using kv = createSqliteKV({ path: "workspace.sqlite" })
const session = createSession({
  storage: createKvStorage(kv, "team"), brain, actor, authorize, sampleContext
})
const board = session.open("accounts", createDurableTodos, { wasm })
await board.create({ requestId: "start" })
const snapshot = await board.snapshot()
```

Supply the Brain port, Wasm, actor, authorization function and context sampler from the application.
`open` binds a handle. Creation is explicit. `session.store(id)` returns the options for direct factory calls.
The local helper uses a fresh memory store and permits all operations. Use it only for single-user scratch documents.
The caller owns the connection. Reopen KV documents through the same namespace and adapter.
The direct SQLite adapter uses a separate schema. Both implement the Host storage contract.

Pass `archive: createKvSliceArchive<Snapshot>(kv, namespace)` to the session with the kit's `Snapshot` type.
Archived sessions require measured builds. Use Wasm bytes or `compileBuild(bytes)` and provide `resolveKit` for older builds.
Use `seal` and `compact` to persist replay windows and their Wasm builds before pruning live history.
Keep the returned start and end pins and archive key in a trusted index. Retain the required application code for replay.

## Small documents

`createRecordHost(store, model)` adapts a keyed record collection to the durable host.
The store supplies a document ID, Brain port, storage, actor, authorization and execution context.
The model supplies deterministic edits and validates each candidate with its registered Wasm build.
Each changed key yields a row patch. The host records the operation, context and revision once.
The normal read, retry, subscription, slice and fork APIs apply.
Models that track external deliveries can disable in-place revert with `allowRevert: false`.

## Authorization

Every durable host needs `authorize`, `authorizeOperation` or both. Opening one with neither throws.
With both, `authorize` runs first and each must return exactly `true`.
Any other result, or a thrown error, becomes `Forbidden` with the original error as its `cause`.
A host with only `authorize` keeps its original behavior: one check of `{ actor, doc, action }` before the request queues.
`createWorkbook` in `@mayotray/sheet` still permits everything when given no policy at all. Use that only for scratch workbooks.

```ts
import type { OperationAuthorization } from "@mayotray/host"

const bookkeeper = new Set(["post", "reverse"])
function authorizeOperation({ actor, doc, effects, editOps, phase, resources, scope }: OperationAuthorization) {
  if (actor !== "casey" || doc !== "books") return false
  if (effects.every(effect => effect === "read")) return true
  return effects.every(effect => effect === "write") && editOps.every(op => bookkeeper.has(op)) &&
    (phase === "request" || scope.kind === "listed" && scope.complete &&
      !resources.some(({ namespace, key }) => namespace === "account" && key === '"payroll"'))
}
```

Host builds each `OperationAuthorization` from the operation it is about to run:

| Field | Meaning |
| --- | --- |
| `phase` | `request` before the operation reads or queues. Writes and floor advances are checked again at `commit`, immediately before storage. |
| `engine` | The engine ID, such as `mayotray.ledger/1` |
| `effects` | `read`, `write`, `seal` or `compact`. Reverts add `revert`. A fork is `read` and `fork` on its source, `write` and `fork` on its target. Host never emits `preview` or `export`, which are reserved for adapters in front of it. |
| `editOps` | Distinct `apply` operations in order. An edit with no recognizable operation is `unknown`. Other actions have none. |
| `resources`, `scope` | At `commit` for a write, every row the patch adds, changes or removes. `namespace` is the row relation and `key` is its canonical JSON text. This includes engine metadata rows. Otherwise, the whole document. |
| `base` | At `commit`, the pin of the revision being changed (the current floor for compaction). It is null for a new document or an unmeasured build. |
| `receiptDigest` | On a retry, the SHA-256 of the stored result about to be returned |
| `relatedDocs` | The other end of a fork, followed by any documents in the supplied context |
| `origin`, `tool`, `onBehalfOf` | Attribution from the application. `origin` defaults to `sdk` and `tool` to null. |

A retry checks the original rows again before returning a stored receipt. Once compaction removes those rows,
`scope` is `{ kind: "listed", complete: false }` and only the document is listed. The policy above denies that case.
`Forbidden` on a retry means the receipt is withheld. The original write may still have committed.

Set attribution for a handle with `authorizationContext`. Pass it as a second argument to
`create`, `apply`, `revertTo`, `undo` or `fork` for one call. It is not part of the request fingerprint.

```ts
await books.apply({ requestId, baseTx, edits }, {
  origin: "link", relatedDocs: [{ doc: "orders", linkId: "orders-to-books" }]
})
```

Supply this context from trusted code, never from a client request. A tool whose `mode` is not `mutate`
cannot write, seal or compact, whatever the hooks return. A call cannot widen the mode set on its handle.

Hooks may be class methods. When writing a wrapper around `createDurableHost`, spread `bindStore(store)` instead of
`store`, because object spread drops prototype methods. A kit whose edits do not use a top-level `op` can
provide `editOp(edit)`.

## Shared findings

Sheet, Doc and Slides expose a pure `kit.findings({ state })` read and a
durable `await document.findings({ at: tx })` read. Both return the Blood
`mayotray.abi` `FindingsReport` v1. This is separate from each engine's
existing audit or integrity result and does not change ABI v1 discovery.

```ts
import { healthOf } from "@mayotray/host";

const report = kit.findings({ state });
if (report.coverage.kind !== "complete") {
  throw new Error(`Unchecked: ${report.coverage.reason}`);
}
const health = healthOf(report.findings);
```

`healthOf` summarizes **only the supplied findings**. Notices alone are
`ok`, warnings are `degraded` and errors are `failed`. Never treat a
missing or refused read, `incomplete` coverage (reason, optional bound)
or `truncated` coverage (reason and bound) as a clean scan, even if the
array is empty. Coverage describes the engine's own checks, not permission
to publish or proof of an external fact.

Each `LocalFinding` has a severity, `issuer` such as `mayotray.sheet`,
engine-owned `code`, unique semantic `causeKey`, and a `subject`. The
subject locates the problem for display: `document: {}`, `sheetCell`,
`sheetRange`, `sheetName` with optional numeric scope, or `resource` with
a namespace, ordered path segments and optional `{ start, end }` span.
Keep segments separate: one ID containing `/` is not two IDs. Route on the
explicit `affectedSelectors` (`sheetCell`, `sheetRange`, unscoped
`sheetName` or `named`), not by parsing a display path. `parents` and
`root` refer to causes. Optional `evidence` holds witness IDs, related
subjects or exact decimal strings with units. `detail` is short redacted
display text, not identity or a machine-readable data channel.

`normalizeFindingsReport(value, issuer)` checks the wire shape, version,
coverage, issuer, selector bounds, duplicate causes and per-item limits,
then returns a detached report. V1 permits 1,024 findings of up to 4,096
canonical UTF-8 bytes each; per finding the limits include 16 selectors,
16 parents, 8 evidence entries and 256 bytes of detail. A host `Finding`
adds `origin: { kit, doc?, tx? }` and optionally up to 32 `via` hops with
link ID, generation and both commit pins. `findingIdentity` distinguishes
causes and routes without keying on display text or revision churn.
`isFinding` checks structure; it does not authenticate pins or sources.

For a new SDK, run the same real module against both an independently
prepared positive snapshot and a clean negative snapshot:

```ts
import { runFindingsConformance } from "@mayotray/host";

runFindingsConformance({
  issuer: "mayotray.sheet",
  wasm,
  sdk: ({ state }) => kit.findings({ state }),
  positive: stateWithErrors,
  negative: cleanState,
});
```

The helper calls the guest directly, checks discovery, requires complete
coverage on both fixtures, and compares repeated SDK and Wasm reports in
their original array order. It checks input immutability on fresh copies.
Assert the engine-specific codes, subjects and causal links separately.

## Shared context

For a `Ctx` shared across kits, use `timeZone: "UTC"` and `tzVersion` of
`"2026e"` or `"2026f"` (`isPortableTzVersion` checks the label). Supply
`clockMs` and `seed` as canonical decimal strings in the signed 64-bit range,
with a nonnegative seed. Keep the label stable across a document's history.
It is recorded for replay, not a switch for the embedded time zone data:
Calendar's iCalendar importer uses 2026f and Sheet's clock uses 2026e.

## Local SQLite (Node 24)

Neither the root nor `@mayotray/host/client` imports the driver. With the
optional `@mayotray/sheet` kit, this opens a document and initializes it
with a stable request ID. Run it again to reopen the same document.

```ts
import { compileBuild } from "@mayotray/host";
import { openSqliteDurableHost } from "@mayotray/host/sqlite";
import { createBrainPort, createSheetKit } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";

const wasm = compileBuild(loadSheetWasm("tier0_calc"));
const kit = createSheetKit(wasm);
const { engine, tier } = kit.info();
const doc = "forecast";
using host = openSqliteDurableHost({
  path: "books.sqlite", doc, actor: "local", kit, brain: createBrainPort(wasm),
  engine, tier, build: "forecast-1", requireBuild: true,
  authorize: ({ actor, doc: id }) => actor === "local" && id === doc,
  sampleContext: () => ({ clockMs: "0", seed: "7", timeZone: "UTC", tzVersion: "2026e" }),
});
await host.create({ requestId: "init" });
const { state, revision } = await host.read();
```

For multiple documents or an existing kit wrapper, use
`using storage = createSqliteStore({ path: "books.sqlite", busyTimeoutMs: 5000 })`
and pass `storage` to each host. Supply a literal filename or `:memory:`;
`doc` is the document ID within it. SQLite `file:` URIs are rejected with
`HostError` code `InvalidPath` before opening. Driver errors during open
or setup produce `SqliteOpenFailed` with the original `cause`. The application
must still authorize the path, including absolute paths and parent directories.
Finish pending operations and unsubscribe before
`close()` or leaving the `using` scope. The store owns its `database` handle;
reserve it for diagnostics or backup, not writes to the host tables.

File databases use WAL, `synchronous=FULL` and foreign keys. `:memory:`
uses SQLite's memory journal and lasts only for one connection. SQLite calls
are synchronous and may block the calling thread up to the busy timeout
(default 5,000 ms). Use local storage that supports SQLite locking. Each
`BEGIN IMMEDIATE` write checks the prior receipt and full predecessor, then
commits the head, journal, dirty rows, any checkpoint and the receipt together.
After a lost reply, retry the **identical** request with the same `requestId`.
On `Conflict`, read the new head and reconcile the edit before submitting it.

## Revision subscriptions

```ts
const controller = new AbortController();
const feed = host.subscribe(doc, { sinceRevision: revision, signal: controller.signal }, event => {
  if (event.type === "resync_required") return reloadDocument(event.head);
  return renderChange(event);
});
await feed.ready;
await feed.poll();
controller.abort();
```

Pass the full last-applied `{ tx, digest, engine }` to replay its successors.
Without a cursor (omitted or `null`) the stream starts at the first authorized
head observation. If the document doesn't exist yet, the stream starts with
genesis when it is created. If genesis has already been compacted by then,
the first event is `resync_required` with `sinceRevision: null`.
The document must match the host's `doc`. `ready` waits for initial catch-up.
Hosts sharing the **same storage object** wake subscribers after writes.
Call `poll()` on your own schedule for other connections or processes. It
shares the live cursor and the same verified, ordered journal pages as
`changesSince`; overlapping polls and exact retries don't duplicate events.
There is no background timer. Use `unsubscribe()` or abort the signal to stop.
Await `ready` and `poll()` for errors; pass `onError` for live delivery errors.
The cursor advances only after the listener returns or its promise resolves.
If it throws or rejects, call `poll()` to retry from the last successful
delivery, including during initial catch-up. Make side effects idempotent:
a listener can fail after a partial write. Unsubscribe if abandoning a retry.

`revision` events include `docId`, `baseRevision`, `revision`, `tx`, the
full kit `diff` even for truncated receipts, and `actor` and `receiptId`
when available. `receiptId` is the request ID. Genesis has a null base and
diff. A `resync_required` event carries `docId`, `sinceRevision`, `floor`
(a transaction string), `head`, and reason `compacted` or `unknown_revision`.
The cursor advances to that head; replace the committed baseline with a full
read before applying later diffs. Corrupt history is an error, not a resync.

## Sharing committed state and drafts

```ts
import { createSharedHostClient } from "@mayotray/host/client";

const client = createSharedHostClient({ docId: doc, host });
const leaveEditor = client.subscribeView(event => {
  if (event.type === "error") return showError(event.error);
  if (event.type === "remote_advance") showConflict(event);
  renderEditor(event.latestState, event.draft);
});
const leaveForecast = client.subscribeView(event => {
  if (event.type !== "error") renderForecast(event.latestState);
});
await client.poll();
client.setDraft([{ op: "set", sheetId: 1, row: 1, col: 1, input: "25" }]);
await client.commitDraft({ requestId: crypto.randomUUID() });
leaveEditor();
leaveForecast();
```

The first view reads the baseline and subscribes from that exact revision.
The last unmount releases the subscription. A remounted view never waits on
a previous mount's pending read. Use `poll()` for remote commits,
`refresh()` for an explicit full read and `getSnapshot()` for a detached copy.
Views share reads, including one in-flight resync. The client compares both
the read sequence and unsigned transaction number before accepting a result.

`setDraft(edits)` keeps the original `baseRevision` through subsequent edits.
A remote advance updates `latestRevision` and `latestState` without replacing
the `draft`. `commitDraft` submits against that original base; a failed write
leaves the draft intact. Use `clearDraft()` to discard it, or clear and set a
reviewed replacement to explicitly rebase. A successful save clears only the
version submitted, not edits made while it was in flight.

On success, `commitDraft` returns the canonical receipt text from `host.apply`.
If the write succeeded but refreshing the view failed, it throws a `HostError`
with code `RefreshFailed` and `details: { committed: true, receipt, cause }`.
`receipt` is the exact same text; `cause` is the refresh error. Keep the
receipt and retry `poll()` or `refresh()` when ready. **Do not resubmit the
edit**: the save is durable even if the displayed snapshot is still stale.

## Wasm discovery

Pass `loadEngine` or a kit's `wasm` option a `Uint8Array`, `ArrayBuffer` or
compiled `WebAssembly.Module`. Missing sources, paths and URLs raise
`HostError` code `InvalidWasmSource`. For a trusted URL, load the bytes first
with `await (await fetch(url)).arrayBuffer()`.

`loadEngine(module)` probes `{op:"info",v:1}` over the same zero-import Wasm
transport as `run`. It returns frozen `info` and a `run(request)` method that
returns the parsed success or refusal envelope. For `mayotray_run` modules, the
probe reports ABI and snapshot `schema` versions separately, the `kit` ID,
supported operation names (`capabilities`), and `hooks` (which may be empty). Operation
payloads are still owned by the kit. Legacy Sheet and Link supply their existing
metadata and do not advertise capabilities or hooks. `kind` is npm catalog
metadata for engine kits, not a field in an ABI v1 discovery reply.

The byte-oriented `run(module, bytes, options)` API still defaults to Sheet
on legacy modules, accepts the explicit Link and Sheet entrypoints, and also
recognizes `mayotray_run`. Each module must export exactly one engine entrypoint.

The first output buffer defaults to three times the request size, at least
64 KiB and at most the 8 MiB frame limit. A larger reply requires one retry.
The host remembers large validated reply sizes for up to 32 operation names
per compiled module, so repeating the same request normally takes one guest
call. These hints survive idle instance eviction but don't keep modules alive.
An explicit `initialOutputCapacity` still overrides the first attempt.

## Idle Wasm cache

Reuse the same compiled `WebAssembly.Module` across calls. By default the
host keeps up to 16 idle guests, evicting the least recently used first
to fit a 16 MiB linear-memory budget. **The newest guest always stays warm
when caching is enabled.** If it alone exceeds the budget, it replaces all
older guests. A 19.25 MiB guest can therefore handle repeated edits without
being instantiated again. The byte budget is not a hard memory limit.

To alternate between large guests, set a budget that fits their combined
linear memory. Configure once at startup: all clients using the same copy
of `@mayotray/host` share the policy.

```ts
import { configureWasmCache } from "@mayotray/host";

const policy = configureWasmCache({ maxIdleBytes: 64 * 1024 * 1024 });
```

`configureWasmCache()` with no arguments reads the policy. Updates accept
nonnegative safe integers, preserve omitted limits and evict excess guests
immediately. Both forms return the active frozen policy. To restore earlier
limits, save that policy and pass it back to `configureWasmCache`.
`maxIdleBytes: 0` still keeps the newest guest. Set
`maxIdleInstances: 0` to clear the cache and disable retention.

Call `disposeWasm(module)` after a burst to drop
that module's shared idle instance. The return value indicates whether an
instance was removed. Existing clients remain valid and instantiate a fresh
guest on the next call. Compiled modules and build identity are unaffected.
Disposal drops references; the runtime schedules reclamation.

## Revision-stamped hooks

After a successful durable commit, call
`runRevisionHooks(engine, {revision, sourceDoc, state, diff})` for engines
that advertise an operation with phase `revision-stamped`. The helper verifies
the committed revision against the exact canonical successor, invokes the hook,
and returns its reply. Hook output is not part of the state or its hash. The
helper does not persist or publish results, enforce that a commit occurred, or
provide exactly-once delivery; those are host responsibilities.

## Dirty-row persistence

Kits can implement the optional `projectPatch({before, state, diff})` to
project only changed rows on ordinary commits. This is trusted kit code: it must
return the sorted patch for the same row sets as `toRows`, including metadata
changes and deletions, without mutating its inputs. `fromRows` must reject
invalid and unrecognized rows. Return `undefined` when a mutation needs full
projection. The host checks before-images and verifies that the patched rows
reconstruct the exact canonical successor before committing. Genesis,
checkpoints, and cold recovery retain full projection checks. The v1 revision
is still the SHA-256 of the entire canonical snapshot, not a digest of the patch.

## Sortable row keys

`encodeSortableKey` and `decodeSortableKey` use a canonical JSON string of
lowercase hex as the `Row.key`. Under SQLite `BINARY` collation, the key sorts
as a tuple in Blood Facts order: `str`, signed 64-bit `int`, `bool`, `entity`.
Integer atoms use canonical decimal strings; text and entity atoms use UTF-8
byte order, with embedded NUL escaped. A tuple sorts before its extensions.
Opt in per relation and version persisted keys before migrating an existing
relation. The host does not rewrite historical keys.

## Native journal diffs

`createDurableHost` accepts any kit whose diff extends `BaseDiff`
(`{v: 1, baseTx, tx}`). The host checks the transaction stamp and stores the
canonical diff unchanged. `changesSince` and non-truncated receipts return
that same kit-specific shape. A kit can supply `validateDiff(value, baseTx,
tx)` for payload checks on staging, receipt replay and journal reads.

`countDiff(diff)` sets the number of changes for `diffLimit` and the
receipt's `counts.changes`. Return a nonnegative safe integer. Without a
counter, an opaque native diff counts as one unit; the legacy `JournalDiff`
arrays keep their separate counts and original truncation behavior. Without
a counter, genesis and fork still use the original zero counts. Truncation
only affects the receipt, never the journal.

## Retained history

`createWasmBrainPort(module)` exposes `checkRead({floor, at, head})` and
`verifyRetained({anchor, entries, end})`. Pass the exact trusted anchor and
end revisions and **inclusive** headers `{base, revision, actor?, receiptId?}`:
one anchor plus at most 4,096 successors. Keep the anchor's predecessor even
when the predecessor's rows have expired. Only genesis uses `base: null`.
The verification checks continuity, not the authenticity of the discarded
prefix or of metadata.

An adapter may implement `floor(doc)` to return the earliest readable tx.
The host checks that boundary before loading and will not fall back to
checkpoints below it. Supply a verified checkpoint at the floor, including
`checkpoint.header` to verify the inclusive journal header during recovery.
The host verifies subsequent pages against the previous verified end. If
retention advances during a read, `load` and `range` should throw
`HostError("BelowFloor", {floor})`. An unpinned `read()` or `pin()` retries
once at a newer head if compaction overtakes it. An explicit transaction
never moves: an expired pin still returns `BelowFloor`. A floor persistently
above the head is `CorruptHistory`.

`readAtTime(ms)` returns the last retained transaction recorded at or before
the cutoff, breaking ties by highest tx. A cutoff before a dated genesis
returns `null`. Without a qualifying dated transaction, an undated prefix
means `TimeUnavailable`; a later dated, nonzero floor means `BelowFloor`.
See [recording time](PROVENANCE.md#recording-time) for clock rollback and
the distinction from `ctx.clockMs`.

**Checkpoint trust boundary.** The built-in Memory, SQLite and KV adapters
locate the cutoff using journal metadata, verify the adjacent commit evidence,
and recover only the selected snapshot. Custom adapters without `timeWindow`
still use verified binary-search probes. Either path assumes the adapter serves
one contiguous history in nondecreasing recording order. A point read does
not prove continuity across every retained checkpoint. To audit the entire
retained interval, verify contiguous slices between trusted floor and head
pins, matching each end pin to the next start pin, and select from those headers.

Upgrade the Host and its standalone Brain or embedded Sheet guest together.
Before creating a document or fork, the Host verifies the stamped tx 0 with
the configured port. A 0.3.0 guest rejects it with `InvalidRequest` before any
write. Existing undated entries and retry receipts need no migration. Keep
their original measured builds for strict replay and retire old readers and
writers before appending dated commits.

`changesSince({ tx })` reads through the head. For a longer backlog, capture
a fixed end and call `changesRange({ after, through })` for each page. Both
verify at most 1,000 successors per call, with an 8 MiB response limit. The
lower bound is exclusive, the upper bound inclusive, and the returned `tx`
is the page end. Use smaller pages for large diffs.

```ts
const end = (await host.head()).tx;
let after = revision.tx;
while (BigInt(after) < BigInt(end)) {
  const limit = BigInt(after) + 1000n;
  const through = limit < BigInt(end) ? String(limit) : end;
  const page = await host.changesRange({ after, through });
  await consume(page.changes);
  after = page.tx;
}
```

## Detached continuation

```ts
const basis = await host.branchAt(revision);
const result = await basis.withEdits({ edits, ctx });
```

`branchAt` authorizes a read and checks the full revision against recovered
state. `withEdits` uses the supplied context, not the live sampler. It returns
a new continuation with `anchor`, `state`, `revision`, `diff` and its own
`withEdits`. Starting at tx 2 produces tx 3, even if the durable head has
advanced. No receipts, commits or deliveries are published. Reuse the same
basis for independent scenarios. Use `fork` instead for a new durable
document at tx 0.

## Strict history and detached replay

Compile the domain guest with `compileBuild(bytes)` before constructing the
kit, then pass `requireBuild: true` to `createDurableHost` or the kit's durable
wrapper. `compileBuild` binds the module to the SHA-256 digest of the supplied
bytes; it does not authenticate the artifact. Starting from independently
trusted commit pins, verify a slice without writing to live storage:

```ts
const slice = await host.slice(start.tx, end.tx, end);
const replay = await host.reexecute(slice, { start, end });
```

Use `captureSlice(tx)` when taking a new point-in-time cut without an existing
trusted pin. It returns a detached, zero-tail slice and commit pin from one
authorized recovery of the exact transaction.

Configure `archive` for `seal()` and `compact()`. Pass `resolveKit` to
re-execute history made by other measured builds. The detached check returns
verified state, not an external release or a delivery.

`seal()` and `compact()` each handle at most 1,000 successors. To advance
the floor across a longer history, use the combined helper:

```ts
const endPin = await host.sealAndCompactThrough("5000", archive);
```

From floor 0 this seals five contiguous slices. For each slice the host
re-executes it once, writes the archive, checks the readback against the
verified slice and measured build digests, and only then advances the floor.
The helper returns the final commit pin and keeps retry receipts.
It requires `seal`, `compact` and `read` access. Each window commits separately:
on failure, completed windows stay compacted. Check `storage.floor(doc)` and
retry toward the same target if it is still ahead of the floor.
With `authorizeOperation`, both `compact()` and `sealAndCompactThrough()` recheck
`compact` access at `phase: "commit"` after archive readback, before advancing the
floor. Hosts using only `authorize` keep their existing checks.

### Receipt retention during compaction

By default `compact()` keeps every retry receipt. To expire old results,
seal a prefix of at most 1,000 transactions and pass a third argument:

```ts
await host.seal("500", archive);
await host.compact("500", archive, { pruneReceiptsBeforeTx: "400" });
```

This advances the readable floor to 500 but keeps byte-exact retries from
400 onward. The exclusive cutoff must be a canonical transaction string no
greater than the new floor. Pick it **below all outstanding retries and
deliveries**. Older results are not part of the sealed slice and cannot be
recovered from it. A retry with a stale base can now return `Conflict`.
Spent request IDs remain reserved; reusing one for a new write returns
`RequestMismatch`.

`MemoryStorage` and `createSqliteStore` remove at most 1,000 old results per
compaction and retain spent IDs. Continue cleanup on subsequent floor advances.
Adapters must advertise `supportsReceiptPruning: true` and apply the cutoff
atomically with the floor update; otherwise the host rejects a pruning request
with `CapabilityNotInstalled`. Ordinary compaction still works without it.

### Conditional storage commits

`MemoryStorage` and `createSqliteStore` advertise `supportsCommitGuard`.
For a new write, `commit(doc, proposal, guard)` evaluates the optional
synchronous predicate after checking the predecessor, in the same critical
section as publication. Use its `head(doc)` argument to check related
document revisions. Return `false` to get a conflict with no write. Existing
receipts remain replayable. A guard must not mutate storage or return a promise.
Custom storage must explicitly support this contract before a coordinator
can depend on it.

[`@mayotray/tray`](../tray) uses this guard to check the coordinator version
and source revisions inside a delivery commit. Its SQLite coordinator shares
the Host connection. A single-document KV compare-and-set cannot replace
that guard. Tray passes `origin: "tray"` to `authorizeOperation` and identifies the
source document and link on each derived `apply`.

## Tool descriptors

`@mayotray/host/tools.json` is a standalone JSON Schema tool catalog. Importing
it loads no SDK code, Wasm, storage, transport, or validator. The descriptors
name host-owned report projections, not additional SDK methods.

Host reports start from history, not an unpinned standalone snapshot. The
caller resolves `source.document`, `source.at` and `source.proofRef` to
authorized evidence. Resolve Cut and Tag names with `CutCatalog.resolve`
and select the pin for the document; check it against the independently
trusted evidence before reading. A handle is not a path to open or a URL
to fetch. For paged reports, default `limit` to 256 and `skip` to 0, and
count rows before applying the page (including skipped rows in `omitted`).

| Descriptor | SDK surface and report projection |
| --- | --- |
| `log` | Use the durable host's `slice(start.tx, end.tx, end)` and `restoreSlice` with both trusted pins. Project the anchor and tail `Commit`s in transaction order. Append at most 256 supplied branch, fork, Cut and Tag index rows before paging. A `branchAt` continuation is speculative and only has revisions; a durable `fork` is a distinct document. `CutCatalog.resolve` checks named entries but does not enumerate the catalog. |
| `diff` | Resolve the `from` and `source` selectors against `bounds.start` and `bounds.end`, respectively. Compare each external pin with the durable host's `pin` and `read({ at })` at the same transaction. For compatible row codecs, compare `kit.toRows` results by relation and canonical key, emitting a `Patch` only when the row differs. A net diff is not the concatenation of journal patches. |
| `replay` | Resolve the named `ExecutableSlice`, `SliceBounds` and trusted codec. Use `restoreSlice` for `restore` (degraded, no operation execution) or `reexecuteSlice` with the build resolver for `re-execute` (exact). Do not fall back to restore if exact verification fails. The revision/grade is atomic and not paged. |
| `verify` | Use the same detached slice checks as replay. For a settled Cut, use `CutCatalog.resolve` with the trusted Link module and proof loader, require `settled` assurance and match the external digest of the canonical resolved Cut. For a Use, use `UseLog.get` for content-ID verification, compare its pins with the trusted pins in order, and compare its output digest against the canonical JSON or raw bytes named by `outputRef`. Return one verdict per attempted check; grade distinguishes restore from measured operation re-execution. `verified` covers the whole request even if not all rows are on the page. |
| `lineage` | Verify the selected document revision. Read cursor bindings from the supplied Link registry using Link's public read APIs; only report recorded deliveries matching that source or target revision. `UseLog.get` gives the input-pin and supersession edges; `OutcomeDag.lineage` checks the winning path and delta, of which the report exposes only choice edges and the final node. This does not discover absent bindings or verify unchosen branches. |

Preserve SDK refusal codes in report refusals. Extra report checks can refuse
with `PinMismatch` or `OutputMismatch` when an external pin or output does
not match. Do not treat missing evidence as successful verification.

## Blood counterparts

There is no `mayotray.host` Blood package. `mayotray.abi` provides the canonical
guest framing; `mayotray.brain` supplies pure history and revision kernels.
`createWasmBrainPort` needs a Brain-capable guest, such as a compiled
`@mayotray/brain/wasm/mayotray_brain.wasm`. From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_abi --name mayotray.abi github:mayotray/mayotray@v0.4.0
blood pkg add --path blood/mayotray_brain --name mayotray.brain github:mayotray/mayotray@v0.4.0
blood pkg fetch && blood check
```

## Trust Boundary

Host checks canonical state and commit continuity against the supplied
artifacts, storage data and pins. Digests alone do not attest an artifact,
identify who authorized a mutation or prove that omitted history existed.
The application owns trusted build and commit pins, authenticated authorization,
durable storage, explicit context and transport. `MemoryStorage` is not
persistent across process restarts.

The local example assumes a single trusted user. Authenticate callers and
authorize document reads, subscriptions and writes at your application
boundary. Bind `actor`, `doc`, `authorize` and `authorizeOperation` to that trusted context, not
to client claims. Subscriptions use the existing `changesSince` permission;
the client also needs `read` and, for saves, `apply`. Share a client only
within one document and access scope. For a remote UI supply a transport
implementing `SharedHost` and enforce the same checks server-side. Neither
a revision nor a request ID grants access.
