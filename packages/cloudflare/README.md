# @mayotray/cloudflare

**Role:** Cloudflare is MIT deployment infrastructure, not a primitive or composed application. It adapts `@mayotray/host` to Cloudflare Durable Object storage and routing. The kit-agnostic root doesn't import Node built-ins or load XLSX, but its Durable Object, SQLite, WebSocket and R2 features need the corresponding bindings or adapters; it is not a browser storage SDK. There is no `/node` engine loader.

## Install

```sh
pnpm add @mayotray/cloudflare @mayotray/host
# or
npm install @mayotray/cloudflare @mayotray/host
```

## Idle Wasm memory

`disposeWasm(module)` drops the idle instance of a precompiled kit or Brain
module from the shared host cache. Call it after a burst, for example in a
`finally` block after awaiting the last operation. It does not affect storage,
and other clients of that module reload on demand. By default the host keeps
up to 16 idle instances with a 16 MiB linear-memory budget. The newest guest
stays warm even if it alone exceeds the budget. This is not an isolate memory
limit: budget separately for active calls, the JavaScript heap and reclamation
by the runtime. No eviction timers are required.

## Optional XLSX codec

Install the optional peer `@mayotray/sheet` for Sheet workbooks or the `@mayotray/cloudflare/xlsx` compatibility module. Other Workers can omit it.

Prefer `@mayotray/sheet/xlsx` for the browser-clean codec, `@mayotray/sheet/wasm/sheet_xlsx.wasm` for the Worker module, and `@mayotray/sheet/xlsx/node` for disk loading in Node or Bun. The compatibility exports `@mayotray/cloudflare/xlsx` and `@mayotray/cloudflare/wasm/sheet_xlsx.wasm` remain available. Cloudflare stages the same bytes from Sheet’s public Wasm export for the legacy subpath and release manifest. Pass the precompiled `WebAssembly.Module` to `createXlsxCodec`. `codec.export(snapshot)` returns XLSX bytes; `codec.import(bytes, ctx)` returns a detached Sheet snapshot and `staleFormulaCells`. Import does not commit to a workbook or recalculate stale formulas.

For cached exports, authorize access first and pass a committed `{ doc, tx, digest, format: "xlsx" }` to `readThroughExport`. In its render callback, read the snapshot at that exact revision and invoke the XLSX worker. Cache hits never call the renderer. The cache is not a journal or a source of workbook revisions.

## Compose a board Facet

Start with one SQLite Facet per consistency boundary (for example, the rows, cards and search sidebar of a board). Keep the kit and Brain on the Facet. Let the Supervisor authorize and route board RPCs and own the WebSockets; use separate Facets for independently owned boards. The modules below are opt-in. They don't choose your board schema, link transform, authorization, scheduling or conflict policy.

### Project atomically

Use the same `DurableObjectStorage` for `SqliteStorage`, `SqliteLinkOutbox` and `SqliteSearchIndex`. Register the synchronous `project` callback on `SqliteStorage`. It runs **only for new commits** after the sparse rows, journal, receipt and head are written, but before the transaction commits. A throw rolls all of them back. Do not perform RPCs or return a promise from this callback.

To group synchronous adapter operations yourself, use `transaction(ctx.storage, () => { ... })` from `@mayotray/cloudflare` instead of starting a separate `transactionSync`. Nested operations on the same backend join the outer transaction. Do not `await` inside the callback. Nested SQLite writes throw synchronously on failure; let errors escape the callback to roll everything back.

A new commit checks both its base revision and the parent commit digest. If a document's head predates commit evidence, let the first evidence-bearing write run outside any enclosing synchronous transaction: the adapter hashes the legacy parent with Web Crypto before confirming it inside the write transaction.

```ts
const link = createWasmLinkPort(linkModule); // your compiled mayotray.link_wasm module
const outbox = new SqliteLinkOutbox(ctx.storage, link);
const search = new SqliteSearchIndex(ctx.storage, link, projection);
const storage = new SqliteStorage(ctx.storage, {
  project(doc, entry) {
    search.projectCommit(doc, entry);
    if (entry.base !== null) {
      outbox.stage(doc, entry.revision, {
        changes: linkChanges(entry),
        freeze: plan => freezeCommand(plan, entry, targetBases),
      });
    }
  },
});
```

`createWasmLinkPort` delegates to `@mayotray/link`. Use `outbox.ackObserved(doc,
{ linkId, sourceRev, changes })` to persist a non-overlapping observation for a
specific link. This is opt-in and can join the source `project` transaction.
Pass all selector changes for the next verified revision, including recomputed
dependents. An explicit `[]` means there were no selector changes; do not use it
for a missing, truncated, or unverified diff. Link refuses gaps and overlapping
changes, and the outbox refuses an observation if that link still has a pending
delivery at or before that revision. Repeating the same observation is safe. Use
`link.checkCut({ state: outbox.registry(doc), members })` to check settlement
against verified member pins; observations advance `observedThrough` without
rewriting `lastApplied`.

Here `projection` maps a sparse row's stable `(relation, key)` to a unique **canonical** Link element (or `null` for rows outside the index), and maps its body to text (or `null` to remove it). `linkChanges` and `freezeCommand` are application functions. Capture `targetBases` from the target Facets before entering the source transaction, and scope them to that mutation. `entry.patch` holds complete row changes even when the receipt's diff is truncated.

### Deliver without rewriting intent (`/outbox`)

Register outbound links with `outbox.addLink`; give links converging on a target distinct IDs. `stage` freezes and validates every planned delivery before it writes any of them, in one transaction: if one fails, none are stored. Inside a `SqliteStorage` `project` callback it joins the source commit; let its errors propagate so that commit rolls back too. Its `freeze` callback supplies the full target `Revision` and canonical apply-command JSON, including the planned `requestId`, `baseTx` and, when context matters, an explicit `ctx`. Replanning that request returns the stored command and base without calling `freeze` again. For a known gap, stage with `gap: true` using the current source head and sparse rows in the same transaction (`storage.readHead` / `storage.readRows`).

Expose `pending` and `acknowledge` through source Facet RPCs. `drainOutbox` reads a bounded page in source revision and plan order, sends one envelope at a time, and acknowledges only a successful target Brain receipt. On the target, call `receiveFrozenDelivery` with the target storage and an apply callback that uses the supplied guarded adapter and original command. The target checks the full base for first execution; on replay it goes through Brain's receipt-first path for fingerprint validation, even if the target head has advanced. The returned receipt includes `targetRev` from the committed result, never from the current head. Keep the delivery actor stable across retries.

If RPC replies arrive out of order, `acknowledge` throws `HostError("OutOfOrderDelivery")` while an earlier row on the same source document and link is pending. Acknowledge that row first, then retry the later receipt. Other links can progress independently. Link rejects conflicting digests or engines for a pinned document revision with `RevisionMismatch`. Neither refusal changes the cursor or removes pending work.

SQL delivery metadata and Link cursors are separate from the domain snapshot, so a domain revert never rewinds them. `staleTargets` reports Link lag against a full source revision. A target base conflict stops the drain and leaves the pending envelope untouched. On a definitive conflict from `receiveFrozenDelivery` with a later head on the same target history, replan the apply command against that head and call `outbox.rebase(doc, delivery.requestId, { targetBase: head, command })` on the source Facet. Keep the original source intent and request ID and set `baseTx` to `head.tx`. `rebase` replaces the pending envelope and command atomically without moving its place in the queue or advancing the cursor. The new base must have the same engine and a strictly greater transaction number. Resume the drain with the saved replacement. Retry transport failures or lost replies with the same envelope, not a rebase: the target may already have committed. A missing head or a restored target history requires separate application recovery.

`pending` and `stage` throw `HostError("CorruptOutbox")` if a stored envelope or command chunk is missing, truncated or altered. `acknowledge` accepts an ordinary Brain receipt too: it extracts the committed revision from `result` and stores it with the receipt identity and Link cursor in one transaction, without storing a second copy of the result. Acknowledgments made by older versions still deduplicate, but do not retroactively gain a target digest; verify those target pins independently.

### Search and rebuild (`/search`)

`projectCommit` uses `link.projectSearchEvents` on the changed row selectors and updates SQLite `FTS5` from the after-images, including deleting removed or no-longer-searchable rows. The projection's selectors must already be canonical for Link (for example, canonical Sheet names or stable named keys). `search.search(doc, match, limit)` accepts FTS5 `MATCH` syntax: `'"cafe du nord"'` matches a phrase, `quar*` matches a prefix, and the Unicode tokenizer folds case and removes diacritics. Pass a quoted literal instead of raw syntax when a UI field isn't intended to accept FTS operators.

Malformed queries throw `HostError("InvalidRequest")`. Other SQLite search failures throw `HostError("SearchFailed")` with the driver error as `cause`.

`search.rebuildSearchIndex(doc, storage)` replaces that document's index in one transaction from the canonical live sparse rows; neither the old index, journal nor cache supplies content. It can join a commit, but prefer `projectCommit` for incremental updates. `logicalImage` compares sorted content and term positions, not SQLite's physical row IDs or FTS segment bytes.

### Reconnect and fan out (`/realtime`)

Run `verifiedCatchUp(storage, brain, doc, clientRevision)` in the Facet. It takes a full revision, reads a bounded window through one captured head, and runs `brain.verify` before returning any frames. If the window is too large, `compact` has removed part of it, or the client revision belongs to a different history after a restore, it throws `HostError("ResyncRequired")` with the current `head` in `details`, and the client must reload a snapshot. A damaged retained chain still throws `CorruptHistory`. Apply each frame's `{ relation, key, after }` rows in revision order; `after: null` deletes a row.

Create one `PatchRoom(ctx, doc)` in the Supervisor constructor. After authorizing, call `room.connect(serverSocket, clientRevision, readCatchUp)` with the server half of a `WebSocketPair`. The room emits any missing patch frames and then a `ready` frame with the resulting head. Route all of that room's writes through `room.commit`, returning `{ result, patch }` from the Facet. Form `patch` with `committedPatch(entry, decision)` at the storage commit boundary: a replay/duplicate produces no broadcast. The queue orders reconnects with live commits; the sockets and their last-sent revisions survive hibernation via Cloudflare attachments, not an in-memory socket registry.

Live fan-out is best-effort, not a durable delivery channel. Persist the client's last **applied** revision and use it to reconnect; a socket already behind the next live patch is closed rather than sent a discontinuous update. A lost commit RPC response can be repaired with snapshot or verified catch-up, not by broadcasting an idempotent retry.

## Host options and Blood counterparts

`createWorkerHost(brainModule, options)` supplies a `BrainPort` and forwards
the other `DurableHostOptions`, including `requireBuild`, `archive` and
`resolveKit`. Give it a kit made with `@mayotray/host`'s `compileBuild(bytes)`
for measured history where the runtime permits compilation. Its `reexecute(slice, { start, end })` checks detached
history against trusted pins without writing to a Facet or sending deliveries.

Workers static Wasm imports are already compiled. When deploying one, verify
the imported artifact against the pinned `wasm-manifest.json` in your build
pipeline. Pass that manifest entry's lowercase SHA-256 to the host; strip the
`sha256:` prefix if present:

```ts
import wasm from "@mayotray/sheet/wasm/tier3_full.wasm";
import { registerPrebuiltModule, type StorageAdapter } from "@mayotray/host";
import { createWorkbook } from "@mayotray/sheet";

async function openWorkbook(
  doc: string, storage: StorageAdapter, manifestEntry: { digest: string },
  readReleaseBytes: () => Promise<ArrayBuffer>,
) {
  const module = await registerPrebuiltModule(wasm, {
    digest: manifestEntry.digest.replace(/^sha256:/, ""),
    readBytes: readReleaseBytes,
  });
  return createWorkbook({ doc, storage, module, requireBuild: true });
}
```

Use the returned workbook's `pin` and `slice` for strict history. For `seal`
and `compact`, supply a `SliceArchive` and a `readReleaseBytes` function that
returns the exact `.wasm` bytes from a trusted release asset (for example, an
immutable R2 key). Those bytes are hash-checked before archiving and are not
compiled by the Worker. Without them, a new seal fails closed. `routedStorage`
and `receiveFrozenDelivery` forward retention methods and evidence reads to the
backing adapter; retention still requires an adapter such as `SqliteStorage`.

### SQLite receipt retention

`host.compact("500", archive, { pruneReceiptsBeforeTx: "400" })` removes
expired receipt chunks and reserves their request IDs in the same transaction
as the verified floor update. The cutoff is exclusive and cannot exceed the
new floor. Omit the option to keep all receipts. Only expire results after
retries and pending deliveries have settled; an archive does not restore them.
Custom RPC adapters must forward the fifth `storage.compact` argument and
advertise `supportsReceiptPruning: true` to opt in.
For a router, use `routedStorage(resolve, { supportsReceiptPruning: true })`
only if every route supports pruning. The router cannot infer this before it
resolves a document, so it defaults to no pruning and checks each resolved
adapter again before pruning. It forwards `headCommitDigest` when available.

Opening a version 1 or 2 database upgrades the schema to version 3 transactionally.
Each pruning pass checks up to 1,000 receipt IDs, indexing older unindexed
receipts as it encounters them. A backlog may take several floor advances to
clear. Deleted pages are reusable, not necessarily returned to the filesystem.
Leave `incrementalVacuum` off (the default) on Durable Objects. Only on a
backend that supports both pragmas, `new SqliteStorage(backend, {
incrementalVacuum: true })` checks `PRAGMA auto_vacuum` at compaction and
reclaims up to 256 free pages if the database is already in incremental mode.
The adapter never changes the database mode or runs a full vacuum.

### History identities

When routing History through Facets, forward `historyIdentity(doc)` from the
authorized Facet's `SqliteStorage` to `routedStorage`. It identifies the stored
document independently of the adapter or Facet instance. A new document gets
a new identity even if recreated with identical contents and commits. For
upgraded databases, the first lookup assigns an identity to the existing head;
tags written before durable identity was available cannot be safely rebound.

After a workspace build, compare the same deterministic workbook with
`pnpm exec node packages/cloudflare/scripts/compaction-bench.mjs keep` and
`pnpm exec node packages/cloudflare/scripts/compaction-bench.mjs prune`.
Both runs verify cold reads, pinned restore and re-execution after compaction.

There is no `mayotray.cloudflare` Blood package. Brain provides the pure
history kernel; Link handles delivery planning when a caller supplies its
Wasm module. The optional XLSX asset is the Sheet codec. The SQLite FTS helper
is not the `mayotray.search` engine. From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_brain --name mayotray.brain github:mayotray/mayotray@v0.4.0
blood pkg add --path blood/mayotray_link --name mayotray.link github:mayotray/mayotray@v0.4.0
blood pkg add --path blood/mayotray_sheet_xlsx --name mayotray.sheet.xlsx github:mayotray/mayotray@v0.4.0
blood pkg fetch && blood check
```

## Trust Boundary

On `DurableObject` and `WorkerEntrypoint` subclasses, keep only intended RPC
methods and platform handlers on the prototype. Inherited methods and getters
count too. Use JavaScript `#helpers` or module-local functions, not TypeScript
`private` methods: the modifier disappears at runtime. Keep diagnostic and
fault-injection endpoints in tests only.

The adapter can commit rows, history and projections atomically within one
SQLite Facet and verify bounded catch-up windows. It cannot guarantee atomicity
across objects or exactly-once external effects. The application owns trusted
build and commit pins, authenticated authorization and routing, deployment and
durability policy, and delivery transport. R2 export caches are not journals.
Registering a static Wasm import cannot prove that the opaque module matches
the manifest digest. That correspondence is the deployment pipeline's
responsibility, even if the archival bytes have been verified.
