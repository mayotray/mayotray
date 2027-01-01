# Persistence and integration plan

**Proposal.** Give applications one way to open a document and multiple ways to store it. Keep the computation available without any host. The [composition guide](mayotray.composition.md) shows the APIs available now.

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

I would introduce `@mayotray/kv` as a small storage contract with memory and SQLite implementations. A process can use it directly without a Brain. The [SQLite example](../packages/conformance/examples/history-storage.mjs) proves the immutable subset. No new package is published or required for that example.

**Proposed interfaces, simplified**

```ts
type Entry = { value: Uint8Array, version: string }
type Key = readonly string[]
type Check = { key: Key, version: string | null } // null requires absence
type Write = { key: Key, value: Uint8Array } | { key: Key, delete: true }

interface KeyValue {
  get(key: Key): Promise<Entry | null>
  putIfAbsent(key: Key, value: Uint8Array): Promise<Entry> // returns the winner
}

interface TransactionalKV extends KeyValue {
  commit(checks: Check[], writes: Write[]): Promise<"committed" | "conflict">
  read<T>(fn: (snapshot: SnapshotReader) => Promise<T>): Promise<T>
}

interface SnapshotReader {
  get(key: Key): Promise<Entry | null>
  scan(prefix: Key, after?: Key): AsyncIterable<[Key, Entry]>
}
```

Keys must encode tuples without collisions. A namespace scopes a tenant and workspace. The host authorizes access before lookup. A version identifies one write, including across deletion and recreation. Conditional batches succeed or fail together. A snapshot scan sees a stable ordered view. Encode transaction numbers in numeric sort order so revision 10 follows 9.

| Adapter | Direction | Minimum guarantees |
|---|---|---|
| Memory and SQLite | Backend → KV | Identical key, byte-copy, absence and conflict semantics |
| History | KV → `CutStorage` and slice archive | Durable create-if-absent, immutable reads and conflict detection |
| Resolution cache | KV → optional cache | Read and insert. Losing all entries must leave authoritative answers intact. |
| Document host | Transactional KV → [`StorageAdapter`](../packages/host/src/types.ts) | Atomic conditional writes, consistent recovery reads, ordered ranges and receipts |
| Editable KV document, optional later | Application → Brain-backed record model | Version a user's named key space only when edits need history. Keep this independent of storage infrastructure. |

Keep the existing direct SQLite Host adapter. It is the baseline for behavioral parity. Table and Ledger can consume the new adapter like any other document engine. Neither can replace the adapter simply by storing a row.

### Protect the commit boundary

A document write must distinguish duplicate, mismatch, conflict and committed outcomes. Read the request receipt first. Reuse an identical prior result, even after the head advances. Reject reuse of an ID for a different command. For a new request, condition the commit on the expected head and absent receipt. Publish the entry, receipt, required checkpoint, current rows and new head together. On conflict, read the winning receipt and head again. Never silently downgrade to several independent writes.

History can use the smaller interface. Store immutable slices under scoped commit digests, verify them and publish the tag manifest last. A crash before publication can leave unreachable slices. It must never expose a partially restorable tag. Track retention separately for action logs, exact state slices and the builds required for re-execution. A tag is an independently pinned set of observations unless a settlement proof says more.

### Restore the newer engines

1. **History.** Package the catalog and archive together. Test restarts, name conflicts, missing slices, access revocation and source compaction.
2. **TimeTravel.** Add a hosted clock model. Commit the step, fractional remainder, rate, segment and receipt together. Include calendar versions and event inputs. Keep recording time independent of modeled time. Define pause-on-reopen behavior explicitly.
3. **Selection.** Separate pure evaluation from declaration edits. Test a rename with no Sheet commit and a Sheet edit with no declaration commit. Make saved result history opt-in.
4. **Link and Tray.** Keep one authoritative registry. Preserve atomic coordination between registry state and outbox work. Simulate a crash after the target commits, then retry the same request. Confirm historical forks send nothing.
5. **Palette.** Keep definitions in their own document. Verify old authored marks after swatch changes. Make missing action coverage visible.

## Acceptance checks

- Run the [host adapter suite](../packages/host/test/adapter-suite.ts) against memory, SQLite and each proposed transactional backend.
- Race two writers against one head. Require a single winning change.
- Retry after a lost reply. Require identical receipt bytes.
- Interrupt publication between slices and tag binding. Require either a complete tag or no tag.
- Reopen a clock and retry a prior step. Require the original receipt and unchanged clock state.
- Delete the resolution cache. Require identical authorized answers.
- Reopen the [finance example](../packages/conformance/examples/finance-review.mjs) in a fresh process. Compare the old-owner and current-owner answers.
