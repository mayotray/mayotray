# @mayotray/selection

Experimental mayotray infrastructure for naming, refreshing, and retaining the
history of ordered references. Save a rule once and reuse its latest evaluated
membership or read an older revision without running a resolver. Selections
filter explicit candidates; they do not discover new inputs or store their
values. This package ships no Selection Wasm. Supply a Brain port; the Blood
counterpart is Brain:

```sh
npm install @mayotray/selection @mayotray/brain
```

For a Blood source checkout, install the matching Brain package:

```sh
blood pkg add --path blood/mayotray_brain --name mayotray.brain github:mayotray/mayotray@v0.4.0
```

## Select overtime shifts

This example uses in-memory source snapshots and the default memory log. In a
durable app, use `head: doc => sourceFor(doc).pin()` and read the pinned source
revision inside `resolve`.

```ts
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { createSelections } from "@mayotray/selection";

const snapshots = new Map([["0", { mon: 6, tue: 10 }], ["1", { mon: 9, tue: 10 }]]);
const revisions = [
  { tx: "0", engine: "shifts/1", digest: "a".repeat(64) },
  { tx: "1", engine: "shifts/1", digest: "b".repeat(64) },
];
let current = revisions[0]!;
const selections = createSelections<"mon" | "tue">({
  actor: "scheduler",
  brain: createBrain({ wasm: loadBrainWasm() }),
  authorize: request => request.doc === "hours" && request.actor === "scheduler",
  head: () => current,
  resolve(rule, input) {
    if (rule.block.runtime !== "overtime/1") return null;
    const hours = snapshots.get(input.tx);
    if (!hours || rule.block.source !== "more-than-eight-hours") throw new Error("Invalid overtime input");
    return rule.inputs.map(day => hours[day] > 8);
  },
});
const key = { doc: "hours", name: "Overtime" };
const first = await selections.define({
  ...key,
  inputs: ["mon", "tue"],
  block: { runtime: "overtime/1", source: "more-than-eight-hours" },
}, null); // create-only
console.log(first.result?.refs); // ["tue"]

current = revisions[1]!;
await selections.reconcile(true);
console.log((await selections.read(key)).result?.refs); // ["mon", "tue"]
console.log((await selections.read(key, first.revision.tx)).result?.refs); // ["tue"]
```

For Node 24, pass
`log: createSqliteSelectionLog(storage)` from `@mayotray/selection/sqlite` (also
available at `/sqlite/node`), with `storage` from `@mayotray/host/sqlite`.
Reopen the same file and actor to read existing versions; the caller owns the
connection. Both SQLite entrypoints are unavailable to browser bundles.

## Revisions and reconciliation

`define(rule, expectedTx)` changes the rule under compare-and-swap. `refresh`
reevaluates the saved rule, including retrying a failed attempt against an
unchanged source. Membership always follows input order; a successful empty
selection has `refs: []`. A failed attempt records `RuntimeUnavailable` or
`EvaluationFailed` and preserves the previous result with its original
selection, definition, and source pins. Use `result.refs` as inputs to a new
rule to refine it explicitly; the new rule does not follow its parent.

Names are unique per actor and document. A rule accepts up to 1024 distinct
canonical references and at most 128 KiB of canonical JSON. A catalog accepts
at most 4096 names per actor. `reconcile(false)` checks live sources without
writing; `reconcile(true)` reevaluates selections whose source revision changed.
Both report stale authorized names and a withheld count. Refreshes triggered
by a reconciliation share the supplied `exclusive` write lock with `define`
and `refresh`. A host that already holds that lock uses `reconcileLocked(true)`
instead. `onChange` runs after an append and is not a delivery guarantee;
synchronous throws and rejected promises do not change the write outcome.

`inspect(pins)` uses only the supplied `ReadonlyMap<Doc, CommitPin | Revision>`
and one atomic snapshot of the actor's catalog. It never samples live heads.
Denied or missing pins are counted as `withheld`, not returned as named stale
selections. A full `CommitPin` compares the entire pin, not just the state
revision. The return value has `staleSelections`, `withheld`, `consistent`,
and the catalog `epoch`. After any further asynchronous publication checks,
compare the reported epoch with `selections.epoch()` synchronously and reject
or retry if it changed. `consistent` describes the catalog and does not imply
full access: account for withheld names according to the publication scope.
The epoch is global to the log, including when it holds multiple actors.

## Trust Boundary

- The trusted application supplies actor identity, authorization, a Brain
  port, verified source pins, and an approved resolver. Stored rule blocks are
  data. This package does not interpret or execute their source text. Do not
  store credentials in a block, and isolate and bound any application
  interpreter. The resolver must return one boolean per explicit candidate.
- Supply `authorize`, `authorizeOperation`, or both (both must allow). The legacy
  actions are `read` and `apply`; `authorizeOperation` receives `mayotray.selection`
  listed resources with a JSON-encoded selection name, `define` or `refresh`
  edit ops, and request and commit phases for writes. Bind attribution through
  `authorizationContext` or pass it from trusted application code to a write.
  The last policy check is not an atomic revocation lease.
- Brain plans one forward selection transaction. Reads check the genesis and
  requested revision, the actual predecessor, and their canonical digests.
  The log is trusted append-only storage, not a Host commit archive, a
  `CommitPin` for the selection itself, or a complete historical proof.
- Reconcile shares one captured pin per document for evaluation, but source
  heads are still checked again before each append. For strict write freshness,
  use `guardInput` with a synchronous source check sharing the selection log's
  consistency boundary (for example, a comparison against a full Host pin's
  `commitDigest` with the same SQLite store's `headCommitDigest`). Otherwise
  there is a race after the final source sample; reconcile again to catch up.
