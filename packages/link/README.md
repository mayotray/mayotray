# @mayotray/link

Use Link when the hard question is **which revision should cross this boundary?** The host chooses units and error policy; Link can evaluate that policy without writing anything. A Link plan is a recommendation, not permission to deliver it.

**Role:** Link is a coordination primitive (`kind: "primitive"` in the MIT npm package manifest), not a composed domain application or a storage adapter.

## Install

```sh
pnpm add @mayotray/link
# or
npm install @mayotray/link
```

## Session setup

Use `session.open("relationships", createDurableLink, { wasm })` to store a registry in a Host session.
Call `create({ requestId })` once. Read the saved definitions with `snapshot()`.
Use `createLink({ wasm })` to plan against caller-owned state. The application controls delivery.

## First checkable answer

```ts
import { createLink } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";

const link = createLink(loadLinkWasm());
const scalar = link.validateScalar({ kind: "i64Decimal", value: "9223372036854775807" });
console.log(scalar.value); // 9223372036854775807, not rounded to a JS number
```

The browser-clean root accepts bytes or a compiled `WebAssembly.Module` without filesystem or network calls. Serve `@mayotray/link/wasm/link.wasm` as an asset; `linkWasmUrl` is its package-relative URL. Only `/node` reads it from disk. Host discovers this release's existing `mayotray_link_run` entrypoint.

## Worked Edge-Case Examples

**Reject a diamond's back edge before installing it.** In a single Sheet, links feed A1→B1 and A1→C1, a formula makes D1 depend on B1, and a link feeds C1→D1. This is legal. Adding D1→A1 closes a cycle:

```ts
import type { LinkSpec } from "@mayotray/link";

const cell = (col: number) => ({ sheetCell: { sheetId: 1, row: 1, col } });
const edge = (id: string, from: number, to: number): LinkSpec => ({
  id, source: { doc: "quote", element: cell(from) },
  target: { doc: "quote", element: cell(to) },
  mode: "push", enabled: true, transform: "",
});
const dependencies = [{ doc: "quote", input: cell(2), output: cell(4) }];
const diamond = link.add(link.init(), [edge("ab", 1, 2), edge("ac", 1, 3), edge("cd", 3, 4)], dependencies);
link.add(diamond, edge("da", 4, 1), dependencies); // LinkRefusal: CycleDetected
```

Use a batch for initial setup. A refusal leaves the supplied registry untouched. Pass current formula dependencies again for each preflight (`add`, `validate`, `setEnabled`); Link does not parse formulas or store those edges. A witness entry such as `~0` identifies the first supplied dependency.

**Do not turn `#DIV/0!` into zero.** Sheet's `["error", "#DIV/0!"]` maps to `{ kind: "errorCode", value: "#DIV/0!" }`, distinct from literal text. If policy expects an integer, record a `deadLetter` for that source revision and leave the target untouched. For a lost reply, persist the exact pending command and retry it under the same `plan` request ID before recording `applied`. A feed gap is different: `plan({ ...input, gap: true })` produces `fullResync` actions for eligible subscriptions. To undo a bad price, commit a compensating **new** source revision rather than rewinding a Link cursor.

**Trace a past delivery.** Supply `targetRev`, `requestId` and `mappingVersion` with the outcome. Read the registry revision for that delivery and follow the target's committed diff. The current cursor alone cannot answer that question after it advances.

**Acknowledge a non-overlapping change without writing the target.** Call `link.ackObserved({ state, linkId, sourceRev, changes })` with the complete, next source diff for that link. Persist the returned registry: `observedThrough` advances, but `lastApplied` still names the most recent delivery. `ackObserved` refuses an overlap, gap or pending delivery. `plan`, `ackObserved` and `projectSearchEvents` accept up to 65,536 changes within the 500,000-node request and 8 MiB request/reply limits. Include changed inputs and recomputed dependents together; never truncate the diff. If a diff exceeds the limits, request a full resync with `gap: true, changes: []` instead of acknowledging a partial observation.

**The watched selector changed, but the mapped value did not.** For example, a Markdown edit invalidated the entire task list, but the particular checkbox this binding mirrors is still checked. Verify the task identity, mapping and value against trusted source and target reads, serialized with other deliveries. Only then report `unchanged` with the target revision you actually read:

```ts
const next = link.recordDelivery({
  state, linkId, sourceRev,
  outcome: { kind: "unchanged", targetTx: targetRev.tx, targetRev },
});
```

This advances `observedThrough` by one source transaction and leaves the original `lastApplied` receipt intact. The target's tx, digest **and engine** must match that receipt's `targetRev`; a legacy `targetTx` alone is insufficient. Repeating the observation is safe. A disabled link, skipped revision, outstanding retry or dead letter cannot be bypassed. Do not use `applied` for this case: a new application must advance the target.

**Record fan-out once.** After resolving each delivery, submit up to 1,024 results as one ordered batch. Each entry has the same fields as `recordDelivery` except `state`:

```ts
const updated = link.recordDeliveries({
  state,
  deliveries: [
    { linkId: "mirror", sourceRev, outcome: { kind: "unchanged", targetTx: targetRev.tx, targetRev } },
    { linkId: "report", sourceRev, outcome: { kind: "deferred", reason: "temporarily offline" } },
  ],
});
```

Order entries by nondecreasing source tx **per source document**, even across different links. A repeated link sees its earlier results. Pins at the same document and tx must agree. One refusal rejects the entire registry update; it does not roll back external writes. Persist the returned registry atomically and retain pending commands for reconciliation. To compare SDK timings and registry bytes against serial acknowledgements on a synthetic 1,024-link fixture, run `pnpm --filter @mayotray/link bench --serial` after building the workspace.

`link.checkCut({ state, members })` takes `{ doc, tx, digest }` pins and returns `consistent`, `settled` and a typed list of blockers. Settlement covers all enabled links in the supplied registry. The host still verifies the pins, persists the registry, and serializes deliveries and observations.

## Check a delivery before writing

Use matching Host, Link and Wasm builds for these additions. Validate declarations **before** installing the edge. Pass the original scalar as `source` and the host's actual mapped scalar as `output`. `expect` checks source units; only `expectOutput` checks the post-transform representation.

```ts
const policy = link.validatePolicy({
  expect: { type: "number", required: true, min: "0", max: "9007199254740992" },
  expectOutput: { type: "text" },
  onError: "hold",
});
const decision = link.evaluatePolicy({
  policy,
  link: {
    id: "price", enabled: true, mode: "push", transform: "currency:USD",
    source: { doc: "quote", element: { sheetCell: { sheetId: 1, row: 1, col: 1 } } },
    target: { doc: "memo", element: { named: { namespace: "mayotray.doc", key: "slot/price" } } },
  },
  source: { kind: "i64Decimal", value: "9007199254740993" },
  output: { kind: "text", value: "USD 9007199254740993.00" },
  findings: [],
});
console.log(decision.action, decision.findings[0]?.code);
```

This returns `hold`, `OutOfRange`, and `good: false`. Bounds are inclusive, plain decimal **strings** (96-bit magnitude, up to 28 fractional digits). No exponent, leading `+`, redundant leading zero or negative zero. A bound implies a numeric type. Link compares integers exactly, and a binary64 value by its shortest round-tripping decimal: a cell holding `0.1` satisfies both `min: "0.1"` and `max: "0.1"`, while the next double above it does not satisfy the maximum. `validateScalar` preserves all transport bits, but policy evaluation refuses NaN and infinity at either stage, even with no bounds.

Use `type: "number" | "integer" | "text" | "bool" | "error"`. Integer includes whole finite floats. An optional blank skips checks; empty text is text. `required` rejects blank, empty text and tagged errors, so it cannot be combined with `type: "error"`. An error tag always counts as an error even when the type matches. Missing scalars, unknown rules, inverted bounds and incompatible declarations are refusals.

Supply **complete** local and inherited `LocalFinding` rows for the pinned source document, plus any pinned `dependencies` (`{ doc, input, output }`). Link traces formula inputs, matches overlapping selectors, and projects each relevant cause onto the **target** subject and selector. Each hop derives a fixed-size `causeKey` and keeps only the immediate cause in `parents`, so a finding stays within bounds on long chains; `root` still names the original cause. `sourceIndexes[i]` points into the input rows for an inherited cause or is `null` for a new Link finding. Preserve each prior path and append the actual link ID, generation and verified source/target pins at finalization; do not invent a target receipt for a refusal. The guest refuses invalid or duplicate causes, more than 1,024 findings or dependencies, and projections beyond the diagnostic bounds (4,096 bytes per finding). Do not turn incomplete coverage or a refusal into an empty list.

`onError` and `onWarning` default to `pass`. The strongest applicable action wins: `block`, then `hold`, then `pass`. Notices do not change it.

- **Pass:** deliver and retain the decision, including failures. `good` means a pass without errors; a passed warning can be good.
- **Hold:** after verifying the prior good target is still present, use `link.ackHeld({ state, linkId, sourceRev })`. It advances `observedThrough` to the evaluated revision without rewriting the target or `lastApplied`. Record the held observation separately. The cut can settle while the value remains stale. Without a prior good value, record an unavailable delivery, not a fictitious application.
- **Block:** do not write. Record a `deadLetter` for the source revision; ordinary planning suppresses that revision until a newer source change.

A decision also depends on inherited findings, which can change while the source revision stays the same. When a new evaluation of the revision you last held or blocked gives another action, call `link.reopen({ state, linkId, sourceRev })` and plan again. It withdraws only that exact observation or dead letter and keeps `lastApplied`. Every other revision, and a retry that is still deferred, is an `InvalidRequest`.

## Durable coordination and replay

Link works with plain caller-owned state. For versioned state, give the registry its own Brain-backed document.

```ts
import { createRecordHost } from "@mayotray/host"
import { linkModel, registryAt } from "@mayotray/link"

const registry = createRecordHost(store, linkModel(link))
await registry.create({ requestId: "init" })
await registry.apply({ requestId: "connect", baseTx: "0", edits: [{ op: "add", links }] })
const graph = registryAt((await registry.revisionAt("1")).state)
```

Submit changes through this document once. The host persists definitions and cursors together.
`recordDeliveries` and `ackObserved` can advance the registry while both endpoints stay unchanged.
History can tag the registry alongside its endpoints. A tag alone does not prove settlement.
In-place revert fails with `ForkRequired`. A fork retains original endpoint IDs and has no dispatch bindings.
Keep outstanding commands in the live delivery system. Cloudflare users can use `@mayotray/cloudflare/outbox`.

Use the participating domain's durable wrapper (or `createDurableHost` from `@mayotray/host`) with its own `compileBuild(bytes)`, `requireBuild: true`, `archive`, and `resolveKit` as needed. Re-execute a participant's slice with `reexecute(slice, { start, end })` and trusted pins, then pass verified revisions to Link planning or `checkCut`. Detached replay does not send deliveries or acknowledge registry cursors.

## Tool descriptors

`@mayotray/link/tools.json` is a data-only catalog with no imports or runtime
dependencies. It does not load Link, run a guest, or register handlers.
Pass `source.snapshot` as the registry for a snapshot input. For a history
input, the host must resolve the reference to a verified saved Link registry
at the selected revision, Cut, or Tag; Link itself has no history resolver.

Call the identically named `LinkClient` method once the registry is resolved.
For `plan`, page the returned `deliveries` and retain the native source
revision and document. For `checkCut`, page the blockers only, not the supplied
members, and retain the native consistency and settlement verdicts for the full
Cut. Page the returned rows of `linksFrom`, `linksTo`, and `staleTargets` in SDK
order. The defaults are `limit: 256` and `skip: 0`; `total` is the row count
before paging, and `omitted` includes skipped rows. Never page `ackObserved`:
it proposes one complete native registry the host may persist atomically.
Preserve `LinkRefusal.code` on a typed refusal; never turn a refusal into a
settled Cut, empty plan or successful observation.

## Install the Blood library

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_link --name mayotray.link github:mayotray/mayotray@v0.3.0
blood pkg fetch && blood check
```

## Trust Boundary

Link checks plans, scalar tags and settlement against the supplied graph, registry and revisions. It cannot authenticate a pin, verify the mapped values are equal, prove the caller supplied every dependency or authorize delivery. The host owns trusted build and commit pins, authenticated authorization, durable cursor and command storage, and delivery transport.

## Verified to Do What?

| Verified in this release | Not claimed |
| --- | --- |
| Batch preflight rejects a supplied cycle and preserves the input registry; overlapping Sheet ranges are checked. | Dependency discovery, hidden formulas, unregistered links or runtime write authorization. |
| Tagged i64, float bits and formula errors round-trip without coercion. | Correct units, write-side type conversion or a particular dead-letter policy. |
| Packaged five-kit billing fixture uses real Brain receipts, replays an identical command after a lost reply, reverses without cursor regression, and traces the historical impact. | Cross-store atomicity, guaranteed scheduling, or exactly-once effects in external systems. The host supplies storage, mappings, permissions and retries. |
| The shipped guest has zero imports and is tested offline on Node 24 and Bun 1.4. | An audit of the whole host process, a signed build attestation or permission to expose customer data. |

Re-check your mapping and permissions when the build, use, or accessible data changes. From the workspace, run `pnpm build` followed by `pnpm --filter @mayotray/link test:packed` to install the tarballs outside the checkout and replay the fixture on both runtimes.
