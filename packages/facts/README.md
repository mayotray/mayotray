# `@mayotray/facts`

Use Facts when you have a changing set of assertions and want to ask the same rules again, see what changed, or explain a conclusion. For a one-off boolean test, an ordinary function is simpler. Facts is an ESM SDK for the `mayotray.facts/1` Blood engine. The guest is storage-agnostic and requires no Wasm imports.

**Role:** Facts is a primitive (`kind: "primitive"` in the MIT npm package manifest) for evaluating and explaining rules over explicit assertions.

## Install

```sh
pnpm add @mayotray/facts @mayotray/host
# or
npm install @mayotray/facts @mayotray/host
```

For the durable example, add `@mayotray/brain` if you need a Brain Wasm module.

## Minimal example

The browser-clean root never opens a file or fetches a URL. Give it Wasm bytes or a compiled module; use `factsWasmUrl` or serve `@mayotray/facts/wasm/facts.wasm` as an asset. The `/node` loader reads the installed binary.

```js
import {
  addRule, assertFact, createFacts, entity, fact,
  negative, pattern, positive, variable,
} from "@mayotray/facts";
import { loadFactsWasm } from "@mayotray/facts/node";

const facts = createFacts(loadFactsWasm());
const alice = entity("alice");
const x = variable("X");
const { state, diff } = facts.apply({
  ...facts.init(),
  edits: [
    assertFact(fact("member", alice)),
    addRule({
      id: "screen",
      head: pattern("eligible", x),
      body: [positive(pattern("member", x)), negative(pattern("blocked", x))],
    }),
  ],
});
const eligible = fact("eligible", alice);
console.log(diff.changedDerived.added); // [eligible]
console.log(facts.query({
  state, goal: [positive(pattern("eligible", x))], select: ["X"],
}));
// { tx: "1", rows: [{ bindings: [{ name: "X", value: { kind: "entity", value: "alice" } }] }] }
```

On the web, deploy the `.wasm` as an asset and pass bytes obtained with an application-controlled `fetch`, or use the runtime's Wasm import mechanism. Passing bytes or a module avoids assumptions about how your bundler or runtime resolves URLs.

## Worked Edge-Case Examples

- **Missing evidence is not the same as a negative assertion.** `facts.explain({ state, fact: eligible })` returns a `derived` witness using `screen`, with an `asserted` premise for `member(alice)` and a `notDerived` premise for `blocked(alice)`. Apply `assertFact(fact("blocked", alice))` and `eligible(alice)` is in `diff.changedDerived.removed`. The old snapshot still gives the old answer. Use this pattern only when absence of a matching tuple is an acceptable condition in your application.
- **Two ways to reach the same conclusion.** Add `reachable(X,Y) ← edge(X,Y)` and `reachable(X,Z) ← edge(X,Y), reachable(Y,Z)`. With only edges `a→b`, `b→c`, `reachable(a,c)` has a witness of depth `2`. Assert the direct edge `a→c` and the witness depth drops to `1`. `proofDepth(explanation)` counts rule levels along the longest positive branch of that witness, returns `0` for an assertion and `null` for `notDerived`. Remove the recursive rule without adding that direct edge and the two-edge conclusion disappears. If you assert `reachable(a,c)` itself, it appears in `state.facts` rather than `derived()` and `explain` reports it as `asserted`.
- **Numbers and identifiers don't coerce.** `fact("score", 10)` uses `{ kind: "int", value: "10" }`; `fact("score", "10")` uses a string. `entity("alice")` is distinct from the string `"alice"`. Use `integer(9223372036854775807n)` or a canonical decimal string for values past JS's safe integer range. Query rows are deduplicated and sorted by projected values before `limit`; with integer scores `10`, `2`, and `-10`, selecting scores with `limit: 1` returns `-10`.
- **Refusals are atomic.** `eligible(X) ← not blocked(X)` fails with `UnsafeRule` because no positive goal binds `X`. `p() ← not p()` fails with `Unstratifiable`. When a batch edit causes a refusal, `FactsRefusal.details` can identify the zero-based `editIndex`; an earlier valid edit in that batch does not commit. Positive recursion is supported, but recursion through negation is rejected. A predicate has one arity in the program; it cannot be both `p()` and `p(X)`.

`init`, `apply`, `transition`, and `fork` return new snapshots. `apply` and `transition` default `baseTx` to `state.tx`; pass an explicit token to detect stale input. `transition` restores the target's facts and rules as a new transaction; `fork` resets the transaction to `"0"`. Transactions are decimal strings, not JS numbers. Context defaults to `{ clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" }`. The engine validates context but does not use the clock or seed to infer facts.

## Durable history

Pass a public `BrainPort` (for example, `createWasmBrainPort` from `@mayotray/host` around a compatible Brain-capable module), a `StorageAdapter`, and a document ID. The Facts module itself does not include Brain operations. The public `@mayotray/brain/wasm/mayotray_brain.wasm` asset is one source of a Brain-capable module. `MemoryStorage` below is for local experiments; use a persistent adapter for restart durability.

```js
import { canonical, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { assertFact, createDurableFacts, defaultContext, entity, fact } from "@mayotray/facts";

// factsModule and brainModule are caller-loaded WebAssembly.Module objects.
const doc = canonical(["demo", "facts", "membership", "1"]);
const durable = createDurableFacts(factsModule, {
  brain: createWasmBrainPort(brainModule),
  storage: new MemoryStorage(),
  doc,
  actor: "local",
  authorize: request => request.doc === doc && request.actor === "local",
  sampleContext: () => defaultContext,
});
await durable.create({ requestId: "init" });
const receiptText = await durable.apply({
  requestId: "alice-member",
  baseTx: "0",
  edits: [assertFact(fact("member", entity("alice")))],
});
const { revision, state: before } = await durable.read({ at: "0" });
```

The wrapper preserves Host's `head`, `read` (also `snapshot`), `changesSince`, `apply`, `revertTo`, `undo`, and `fork` contract. Writes return canonical Host response text for byte-identical retries; reuse a `requestId` only for the same intent. `query`, `derived`, and `explain` read the head or a supplied `{ at: tx }` and return the transaction they evaluated. Use `diff.changedAssertions`, `diff.changedRules`, and `diff.changedDerived` to inspect additions and removals. Durable diffs also include `changedInputs` and `recomputedDependents` for the journal's change counts. The stored snapshot has no derived rows; they are recomputed from the verified assertions and rules. Supply `actor` from your authenticated request context and implement `authorize` for your application.

For strict history, pass `compileBuild(loadFactsWasm())` from `@mayotray/host` as the Wasm input to `createDurableFacts`. Its options forward `requireBuild`, `archive`, and `resolveKit`. Use `durable.reexecute(slice, { start, end })` with trusted commit pins for replay without live writes.

## Install the Blood library

Run from a Blood 0.0.25 consumer once `v0.1.0` is published. With repository access, you can substitute an accessible tag or full commit.

```sh
blood pkg add --path blood/mayotray_facts --name mayotray.facts github:mayotray/mayotray@v0.1.0
blood pkg fetch && blood check
```

## Trust Boundary

A witness explains a conclusion under the supplied rules and assertions; it is not evidence that a source assertion is true or that the dataset is complete. The host owns trusted build and commit pins, authenticated authorization, durable storage and transport.

## Verified to Do What?

| Check | What it establishes | What it doesn't |
| --- | --- | --- |
| Rule and witness fixtures | Recursive joins, stratified negation, a shorter competing witness, distinct projections in typed order, exact int64 bounds, and atomic refusals. | The business meaning of your rules, completeness of assertions, or all possible programs. `explain` returns one witness of minimum positive derivation depth, not all justifications; `notDerived` means absence in that snapshot, not falsity in the world. |
| Durable SDK tests | The real Brain port and `MemoryStorage` preserve receipt bytes, reopen and read history, and support fork and revert. | Durability or authorization of your own adapter or application. |
| Packaged Wasm inspection | Blood `0.0.25`, `wasm32-unknown-unknown`, `cdylib`, `--release --opt z`, zero imports, and only the expected exports. The guest needs no imported filesystem, network, clock, or randomness functions. | A security review of the host, storage adapter, or caller-supplied module. Pin and review the actual artifact you deploy. |
| Engine bounds | Snapshots are capped at 2 MiB, batches at 4,096 edits, and queries at 10,000 returned rows. Evaluation and explanation also have work, output, and depth limits. | A small `limit` doesn't bypass evaluation budgets. `LimitExceeded` is a refusal, not an empty result. |

In the monorepo, build the workspace and run `pnpm --filter @mayotray/facts test`. The durable suite loads the standalone Brain Wasm as its Brain fixture; for a focused run, `FACTS_TEST_BRAIN_WASM` can point to an equivalent locally built artifact. Sheet is only a test dependency.
