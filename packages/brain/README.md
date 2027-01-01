# @mayotray/brain

Brain is the stateless history primitive for `@mayotray/host`. It plans a
commit, checks revision chains and validates reads after compaction without
loading a workbook or any other domain engine.

## Install

```sh
pnpm add @mayotray/brain
# or
npm install @mayotray/brain
```

## Plan and verify a change

In Node or Bun, load the packaged guest once and reuse the synchronous port:

```ts
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";

const brain = createBrain({ wasm: loadBrainWasm() });
const head = { engine: "mayotray.table/1", tx: "63", digest: "a".repeat(64) };
const plan = brain.plan({
  method: "apply", head, baseTx: head.tx, at: null, sourceHead: null,
  fingerprint: "b".repeat(64), prior: null,
});
if (plan.action !== "stage") throw new Error("Unexpected prior receipt");
// The host applies the edit and hashes the resulting state. Sample hashes here.
const end = { ...head, tx: plan.tx, digest: "c".repeat(64) };
const links = [{ base: head, revision: end }];
brain.window({ after: head.tx, through: end.tx }); // count: 1
brain.verify({ start: head, links, end }); // { tx: "64" }
brain.checkRead({ floor: end.tx, at: end.tx, head: end.tx });
brain.verifyRetained({ anchor: end, entries: links, end }); // { tx: "64" }
```

Pass `brain` as the `brain` option of `createDurableHost` or a durable SDK's
store. In a browser, supply bytes or a compiled `WebAssembly.Module` from
`@mayotray/brain/wasm/mayotray_brain.wasm` to the same factory. The root
does no I/O. The guest exposes ABI v1 `mayotray_run` with `info` and the five
`brain.*` operations above. `@mayotray/brain/tools.json` describes the SDK
inputs and successful outputs, without the ABI envelope.

Transactions are canonical unsigned 64-bit decimal strings. Windows cover at
most 1,000 changes; verification accepts up to 4,096 links or 4,097 entries
including the retained anchor. A read before the floor raises `BelowFloor`;
a floor beyond the head raises `CorruptHistory`. The caller can use
`@mayotray/cli` for offline `log`, `diff`, `replay`, `verify` and `lineage`.

## Recording time

Brain accepts `recordedAtMs` on revision evidence. Omit the field for undated
revisions; `null` is invalid. Use canonical unsigned 64-bit decimal strings
for Unix milliseconds. Zero and ties are valid.
After the first dated revision, Brain rejects missing or decreasing times.
Undated historical prefixes remain readable by transaction.

The durable host supplies the timestamp separately from the modeled
`ctx.clockMs`. State digests and ordinary revision references stay unchanged.
The host includes recording time in the commit digest. On clock rollback it
preserves the original sample as `observedAtMs` in the commit header only,
not on the revision sent to Brain.

```ts
const latest = await host.recording();
const earlier = await host.readAtTime("1798761600000");
```

`readAtTime` returns the last transaction at or before the cutoff.
Equal times select the greatest transaction. A cutoff before a known
genesis returns `null`. Missing time evidence raises `TimeUnavailable`.
A pruned prefix raises `BelowFloor` when the retained suffix starts too late.
See the [host recording contract](../host/PROVENANCE.md).

## Blood

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_abi --name mayotray.abi github:mayotray/mayotray@v0.3.0
blood pkg add --path blood/mayotray_brain --name mayotray.brain github:mayotray/mayotray@v0.3.0
blood pkg fetch && blood check
```

## Trust Boundary

Brain checks transaction ordering, revision equality and continuity of the
supplied evidence. It does not hash snapshots, authenticate a history, or
persist anything. The host must compute fingerprints and commit digests,
verify external pins and measured builds, authorize operations, serialize
commits, and seal and read back an archive before pruning.
