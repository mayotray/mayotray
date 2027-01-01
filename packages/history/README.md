# @mayotray/history

This primitive aligns and compares independent document histories. A named tag preserves exact revisions across applications.

```sh
npm install @mayotray/history
blood pkg add --path blood/mayotray_history --name mayotray.history github:mayotray/mayotray@v0.3.0
```

## Example

```ts
import { createHistory } from "@mayotray/history"
import { loadHistoryWasm } from "@mayotray/history/node"

const history = createHistory({ wasm: loadHistoryWasm() })
const cutoff = { recordedAtMs: String(Date.parse("2026-09-06T23:59:59.999Z")) }
const sources = [receivables, forecast]
const results = await history.align(sources, cutoff)
await history.tag("finance", "week-36", sources, cutoff)
const pinned = await history.inspect("finance", "week-36", sources)
const copies = await history.fork("finance", "week-36", sources, destinationIds)
```

Each source exposes the public durable host methods. Tags also use the application's kit.
Omit the selector to capture the current head of every document, even when their transaction numbers differ.
An exact transaction selects an intermediate revision during a timestamp tie.
Modeled selectors take `clockId`, `runId`, `clockMs`, `recordedAtMs` and an optional `segmentId`.
An ambiguous result lists the matching segments.
Use only one selector shape per call. `align` omits denied sources and reports an
authorized but uncreated document as `SourceUnavailable` with null head and floor.
`tag` requires every requested source to resolve before it creates the name.

`between` streams successive states in a half-open recording interval.
`transitions` compares maps of stable IDs to canonical values at every step.
`diff` compares just two such maps. `select` accepts up to 4096 ordered signed milliseconds.
The CLI accepts `mayotray inspect --kind history` with a file containing `{"times":["0","0","2"],"cutoff":"0"}`.

## Reuse a declaration

```ts
const comparison = await history.reapply(
  { source: selections, pin: savedRulePin },
  workbook,
  [{ tx: "1" }, { tx: "2" }, { head: true }],
  (rules, sheet) => evaluateRule(rules, "unpaid", sheet)
)
```

Use `{ source: selections, at: { tx: "1" } }` to select by revision instead.
History fixes both heads before evaluating the rule. It checks a supplied pin against the selected commit.
The application supplies the evaluator and any required context. Results stay in memory.
A missing declaration stops evaluation. An unavailable target revision has its own status, distinct from an empty result.

## Trust Boundary

The host authorizes every read. The caller supplies trusted source adapters and scopes.
A captured cut pins independent observations. A settled cut requires a configured Link proof.
If the cut includes a Link registry, its pinned records must match the proof's
graph and observation cursors, both when naming and when reopening the cut.
Default storage lasts for the session. For persistence, supply a durable CutCatalog and archive.
Archive entries store verified snapshot slices. Keep the corresponding application kits available.
Use `fork` for transaction-zero states. Use `forkWorkspace` to create separate journals in a private MemoryStorage.
Open each destination with its application SDK, new ID and the returned storage.
The application owns persistent storage, reference remapping and publication.
