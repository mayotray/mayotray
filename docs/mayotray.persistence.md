# Persistence and integration

The [shared session](mayotray.composition.md#shared-initialization) opens document engines with one set of services. [KV](../packages/kv) works independently. History can share the database with the documents or use a separate store. All three choices are explicit.

## Should everything merge first?

No. Let review finish on each dependency. Work on shared contracts and recovery examples can proceed now. Merge related changes in dependency order. Keep prototypes and release numbering separate from runtime correctness.

| Work | Suggested integration |
|---|---|
| [Brain #69](https://github.com/mayotray/mayotray/pull/69) | Land the recording-time contract first. Check old journals, timestamp ties, rollback and deterministic fixtures. Rebase the local History work on the resulting main. |
| [Tray #63](https://github.com/mayotray/mayotray/pull/63) | Review independently. Test the combined Host changes with Brain before landing the second branch. Exercise delivery recovery, guards and duplicate retries. |
| [Health #64](https://github.com/mayotray/mayotray/pull/64) | Based on #63. Keep health computation separable from saved policies and live execution. |
| [Selection in Tray #68](https://github.com/mayotray/mayotray/pull/68) → [standalone Selection #70](https://github.com/mayotray/mayotray/pull/70) | #68 is based on #63. #70 extracts that code. Review the final design together. Prefer integrating the standalone owner once. Reconcile the Tray edits with #64. If merging the stack sequentially, preserve commit ancestry or explicitly rebase each child. |
| Local History, TimeTravel, Palette and record models | Separate the shared Host changes from engine integrations for review. Bring over the mode tests. Use a fresh-process recovery test before describing a session as persistent. |
| [Color #66](https://github.com/mayotray/mayotray/pull/66) and [Enumerable #67](https://github.com/mayotray/mayotray/pull/67) | Evaluate reusable behavior independently. Avoid introducing a second owner for saved swatches or selection membership. |
| [Versioning #71](https://github.com/mayotray/mayotray/pull/71) | Coordinate separately. Regenerate the package inventory, build identifiers and release checks for the final set of packages. Verify packed consumers before publication. |

These are dependencies and recommendations, independent of review approval. The PR numbers describe the stack as inspected. The examples use local builds.

## What should persist?

| Owner | Authoritative state | Derived or operational data |
|---|---|---|
| Host + Brain | Per-document commits, checkpoints, current head and request receipts | Rebuildable current-state projections |
| Link | Definitions, mapping identity, observed source revisions, acknowledgments and retry state | Plans for a particular change |
| Tray | Versioned policies and external observations needed for historical health | Live leases and pending commands require operational recovery. Keep them separate from forks. |
| Selection | Stable ID, name, inputs, runtime, parameters and explicit frozen references | Resolved membership, optional historical index or disposable cache |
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

Selection and Tray remain separate review work. Version the declaration and evaluate it against a pinned input. Cache membership only when useful. Preserve pending delivery and acknowledgment records separately from isolated forks.

## Verification

- [KV tests](../packages/conformance/test/kv.test.ts) cover both backends, the Host adapter suite, reader isolation and SQLite rollback.
- [Session tests](../packages/conformance/test/kv-session.test.ts) cover interrupted publication, authorization, clock retries in another process, forks and compaction.
- [Engine modes](../packages/conformance/test/engine-modes.test.mjs) compare direct and KV storage across 30 document engines.
- [Finance review](../packages/conformance/examples/finance-review.mjs) reopens eight documents and historical tags in a fresh process.
