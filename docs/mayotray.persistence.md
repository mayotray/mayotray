# Persistence and integration

The [shared session](mayotray.composition.md#shared-initialization) opens document engines with one set of services. [KV](../packages/kv) works independently. History can share the database with the documents or use a separate store. All three choices are explicit.

## Choose a storage setup

- Start with a memory session for disposable documents. For a local Node 24 app that must reopen documents, use the direct [Host SQLite adapter](../packages/host) or put [SQLite KV](../packages/kv) behind `createKvStorage`. Reopen with the same adapter, file and namespace; moving between adapters is an explicit data transfer.
- Use a durable [History](../packages/history) catalog and archive when tags must outlive a process. Keep the original measured Wasm bytes available for exact re-execution. Pair the current SDKs with Wasm from the same release when upgrading.
- Use [Selection](../packages/selection) for saved membership without managed deliveries. Use [Tray](../packages/tray) when you want the coordinator to store delivery state and recover pending work. Reopen persistent deployments with the current authorization policy and verify settlement.

## What should persist?

| Owner | Authoritative state | Derived or operational data |
|---|---|---|
| Host + Brain | Per-document commits, checkpoints, current head and request receipts | Rebuildable current-state projections |
| Link | Definitions, mapping identity, observed source revisions, acknowledgments and retry state | Plans for a particular change |
| Tray | Registry, delivery policies, cursors, failures and pending commands | Historical health depends on retained observations. Recover pending commands in the live coordinator, not in forks. |
| Selection | Named rule scoped to actor and document, with ordered references and their input revisions in the versioned log | Optional application indexes or additional caches |
| Palette | Swatches, lens declarations and selection references | Overlays computed for authorized targets. Source documents retain authored actions. |
| History | Immutable tag manifests, archived state slices, required proof references | Search indexes and temporary fork staging |
| TimeTravel | Clock state, command receipts and evidence for externally supplied inputs | Open process handles and timers |

A generated mask can be expendable when the same pinned inputs and evaluator can recreate it. A hand-edited mask or the only surviving evidence of an external computation may itself be source material. Preserve that artifact by explicit policy. Do not version every resolution merely because the source changed.

## KV and its adapters

| Entry point | Responsibility |
|---|---|
| `createMemoryKV()` from `@mayotray/kv` | Ordered tuple keys and detached byte values for one instance |
| `createSqliteKV({ path })` from `@mayotray/kv/sqlite` | The same contract in a Node 24 SQLite file |
| `createKvStorage(kv, namespace)` from `@mayotray/host` | Transactional KV → document [StorageAdapter](../packages/host/src/types.ts) |
| `createKvSliceArchive(kv, namespace)` from `@mayotray/host` | Sealed revision windows and deduplicated Wasm bytes for compaction and replay |
| `createKvHistory({ wasm, kv, namespace })` from `@mayotray/history` | Immutable KV → paired catalog and tag archive |
| `createDurableTimeTravel({ wasm, store })` from `@mayotray/timetravel` | A clock document on any compatible Host storage |

The [KV contract](../packages/kv/src/core.ts) has two levels. History needs `get` and atomic `putIfAbsent` returning the winning bytes. Host requires consistent snapshot reads and conditional batch writes. Snapshot callbacks execute synchronously. A backend with only independent key writes cannot safely store Host commits.

Use a stable namespace for each workspace. Protect that namespace, file and scope at the application boundary. Keep access checks on every source. A raw KV connection can read everything in its database.

Host and History reserve distinct prefixes. By default, `createKvHistory` checks the document incarnation in the same database and namespace as the tags. To store documents separately, supply a trusted `workspace` function mapping each authorized document ID to its storage identity. With direct SQLite, use `workspace: doc => storage.historyIdentity(doc)`. The adapter keeps incarnation IDs in `mayotray_history_sources`; existing journals stay in place. Custom storage without `historyIdentity` is bound to its in-process adapter instance and generation.

### Protect the commit boundary

A document write must distinguish duplicate, mismatch, conflict and committed outcomes. Read the request receipt first. Reuse an identical prior result, even after the head advances. Reject reuse of an ID for a different command. For a new request, condition the commit on the expected head and absent receipt. Publish the entry, receipt, required checkpoint, current rows and new head together. On conflict, read the winning receipt and head again. Never silently downgrade to several independent writes.

History can use the smaller interface. Store immutable slices under scoped commit digests, verify them and publish the tag manifest last. A crash before publication can leave unreachable slices. It must never expose a partially restorable tag. Track retention separately for action logs, exact state slices and the builds required for re-execution. A tag is an independently pinned set of observations unless a settlement proof says more.

### Retain actions through compaction

A History tag keeps an endpoint for each member. For a question about changes between endpoints, seal the source log before compaction. This example uses a hosted clock and the same protected KV store.

```ts
import { createKvSliceArchive } from "@mayotray/host"
import type { Clock } from "@mayotray/timetravel"

const archive = createKvSliceArchive<Clock>(kv, namespace)
const bounds = await clock.seal("12", archive)
await clock.compact("12", archive)
```

Keep `bounds` in a trusted index for later lookup. Read the sealed window with `await archive.get(bounds.key)`. Use `clock.reexecute(saved.slice, bounds)` with the matching kit. Each build is stored once per namespace. A missing or changed build blocks compaction. Normal reads below the floor still report `BelowFloor`. The application selects archived windows explicitly.

### Recovery behavior

| After a restart | What the caller needs |
|---|---|
| Reopen a document | Same backend, namespace, ID, compatible engine build and current authorization |
| Inspect a tag | Same History namespace, scope and name, plus authorized handles for every member |
| Resume a clock | Same clock document. Supply explicit elapsed time for the next tick. |
| Retry a step | Same request ID, expected step, command, events and calendar sample, while its receipt is retained |
| Review historical highlights | Retained authored actions and source identities in addition to snapshots |
| Restore an isolated workspace | `forkWorkspace` stages new journals in memory. The host owns durable publication and delivery bindings. |

The clock's transaction number equals its step. A backward seek starts another segment. A fork starts a paused run. An application can use `execution(sample, seed)` to record the modeled position and clock identity on its own edits. Recording time remains independent. Shared time does not make several application commits atomic.

Save a Selection rule against a pinned input and keep its log if users need to read earlier membership. Preserve Tray's pending delivery and acknowledgment records separately from isolated forks. If you are opening an older pre-release Tray SQLite file, [back it up before opening](../packages/tray/README.md#persistence-and-crash-recovery).

## Verification

- [KV tests](../packages/conformance/test/kv.test.ts) cover both backends, the Host adapter suite, reader isolation and SQLite rollback.
- [Session tests](../packages/conformance/test/kv-session.test.ts) cover interrupted publication, authorization, clock retries in another process, forks and compaction.
- [Engine modes](../packages/conformance/test/engine-modes.test.mjs) compare direct and KV storage across 30 document engines.
- [Finance review](../packages/conformance/examples/finance-review.mjs) reopens eight documents and historical tags in a fresh process.
