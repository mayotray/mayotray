# mayotray.link additions

- `link.add` takes the existing `state` and either one `link` or an ordered
  `links` array. `add_links` returns one canonical registry or a refusal; no
  partial state. The total limit remains 1,024. Use the array for construction:
  the stateless single-link form must parse, validate and return the whole
  registry on every call.
- For sequential Blood inserts, start with `RegistryBuilder.new(state)?`,
  use `builder = RegistryBuilder.add(move builder, spec)?` for each edge, then
  `RegistryBuilder.finish(move builder, dependencies)?`. Each add checks for
  cycles reachable from the new edge; finish checks any formula dependencies
  and orders the result. On refusal discard the batch; the original is intact.
- `link.add`, `link.validate` and `link.setEnabled` accept up to 1,024 optional
  `dependencies: [{doc, input, output}]`. Both selectors use the existing
  `ElementRef` format. For a formula in C1 reading A1:B1, input is the range
  and output is C1. These edges participate in cycle preflight. They
  appear as `~0`, `~1`, … (array indices) in a witness, never as stored links.
  Supply the current edges again on each preflight.
- On `link.recordDelivery`, an `applied` outcome may include `targetRev`
  (matching `targetTx`), `requestId` and `mappingVersion`. `lastApplied`
  preserves these alongside the existing `sourceRev` and `targetTx`; omitted
  fields stay omitted. A conflicting retry cannot rewrite the breadcrumbs.
  The cursor is a watermark, not an audit log: store a copy with the target
  commit for historical attribution.
- `record_deliveries(registry, deliveries)` / `link.recordDeliveries` takes
  up to 1,024 `DeliveryRecord` values (`{linkId, sourceRev, outcome}` on
  the wire). It validates the registry once, stages results in input order
  by link slot, then returns only populated cursors in link ID order. An
  invalid entry refuses the entire batch. Source txs must be nondecreasing
  per source document in the batch; repeated document/tx pins must agree
  across the registry and results. Keep the host's actual writes and
  durable command reconciliation separate from this registry update.
- `link.validateScalar` checks and returns a `scalar` with `kind` and `value`.
  `blank` has no value. `text` and `bool` preserve strings and booleans;
  `floatBits` is 16 lowercase hex digits, `i64Decimal` a canonical signed
  decimal string, and `errorCode` a nonempty code. There is no coercion of
  numbers, errors, units, dates or identities.

## Delivery policy

`validate_policy` / `link.validatePolicy` validates a `policy` with optional
`expect`, `expectOutput`, `onError` and `onWarning`. `evaluate_policy` /
`link.evaluatePolicy` takes the same policy, `source` and `output` scalars,
the `link`, `findings` from the pinned source and optional `dependencies`.
The caller maps the output and supplies complete coverage. The guest checks
`expect` in original source units and `expectOutput` in output units. Plain
decimal string limits use exact `decimal` parsing. Integers compare exactly.
A finite binary64 value compares by its shortest round-tripping decimal, so
`0.1` meets both limits of `"0.1"`; nonfinite inputs are refused.

`sourceIndexes` parallels the returned `findings`: an index into the original
array identifies an inherited cause; `null` identifies a new Link diagnostic.
The guest projects onto the target subject and selector. Each hop derives a
fixed-size `causeKey` from the previous one and names only that immediate
parent, so a cause keeps its size however many links it crosses. The host binds each path to the exact delivery generation and
commit pins. An invalid or over-budget projection refuses the whole decision.
Both stages and routed findings contribute to `action` (`block` overrides
`hold` overrides `pass`). `good` requires a pass free of errors.

## Observations without deliveries

`MAX_CHANGES` accepts 65,536 changes per complete diff, subject to the ABI's
8 MiB frame and 500,000 request node limits. The older `CHANGE_LIMIT` remains a 4,096-entry budget
for producers that import it to bound their own mutations; it is not a
limit on Link input. `plan` indexes large diffs by sorted canonical names.
For cells and ranges it sweeps changes by first row and subscriptions by
last row, retaining the greatest ending row over each column interval.
Rows are keyed by sheet, so entries on earlier sheets cannot match.
This avoids comparing every change to every subscription. A graph whose
targets never feed source documents is already in delivery order by ID.

`link.plan` is a read, not an acknowledgement. For each enabled link whose
selector did **not** overlap, send the same complete source diff to the v1
guest and persist the returned registry:

```js
{ v: 1, op: "link.ackObserved", state, linkId: "ab", sourceRev: a5,
  changes: [{ element: { sheetCell: { col: 26, row: 99, sheetId: 1 } } }],
  gap: false }
```

For example, after A4 → B8, if `ab` watches A1, the edit to Z99 advances
`observedThrough` to A5. `lastApplied` still names A4 and B8. `staleTargets`
no longer lists the link at A5 and reports lag `"1"` at A6. A subsequent
delivery supersedes the observation: `lastApplied.sourceRev` implicitly
covers its own revision, so ordinary delivery-only snapshots stay byte
compatible. The optional field is a full revision (`digest`, `engine`, `tx`).

The host supplies a complete, ordered feed, including derived changes.
Only the next transaction may be acknowledged (start with `"0"` if there
is no cursor); retrying the same observation is idempotent. A conflicting
revision at a known tx is refused. A gap, overlap, disabled link, skipped
revision, pending retry or dead letter cannot be acknowledged by `ackObserved`.
Use a delivery for a relevant change or full resync. An observation
does not authorize any write. The host must reconcile outstanding requests
and serialize updates to the registry.

For a relevant change at A5, the host may verify that its mapped value is
already identical at B8. Send `outcome: {kind: "unchanged", targetTx: "8",
targetRev: b8}` to either delivery operation. In Blood, use
`.Unchanged { target_tx: 8 }` with `target_rev: .Some(b8)`. This requires
an enabled link, contiguous source coverage and a previous application
with that exact target tx, digest and engine. It cannot skip a pending
retry or dead letter. Only `observedThrough` advances; no new target
receipt or provenance is fabricated. Link verifies pin equality, **not**
the mapping or value comparison. The host must authenticate both reads.

`ack_held` / `link.ackHeld` instead acknowledges an explicit policy hold
against a full source snapshot. It requires a prior application with a target
revision. A newer evaluated snapshot can supersede older retries; the same
or a later outstanding retry cannot be skipped. This advances observation
only. The host must independently verify that the prior good value still
occupies the target and persist the held decision atomically with the cursor.
Settlement does not mean the target is fresh or publishable.

`reopen` / `link.reopen` withdraws a hold or dead letter at exactly
`source_rev` and keeps `last_applied`. Use it when a new evaluation of that
revision, such as after an inherited finding changed, reaches another action.

## Checking a cut

`staleTargets` checks only the supplied source heads. To also check target
inclusion and membership, pass one pin per document to `link.checkCut`:

```js
{ v: 1, op: "link.checkCut", state, members: [
  { doc: "A", tx: "5", digest: a5.digest },
  { doc: "B", tx: "8", digest: b8.digest }
] }
```

The value is `{ blockers: [{ linkId, reason }, ...], consistent, settled }`.
Blockers follow link ID order. Every enabled link is checked, not just links
with supplied pins. Up to 4,096 unique documents may be pinned in any order.
Transactions are canonical decimal u64 strings; digests are 64 lowercase
hex digits. Duplicate or malformed pins are invalid requests.

For a cursor recording A4 → B8:

| Members or condition | Reason | Consistent | Settled |
| --- | --- | --- | --- |
| A4, B8 or later B | — | yes | yes |
| A4, B7 | `targetBehind` (effect not included yet) | yes | no |
| A3, B8 | `sourceBehind` (effect without cause) | no | no |
| A3, B7 | `unknownHistory` (both before the current receipt) | no | no |
| A5, B8 without observation | `unobserved` | yes | no |
| A5, B8 after the no-op above | — | yes | yes |
| Missing endpoint | `missingSource` or `missingTarget` | no | no |
| Pin conflicts with a known revision | `digestMismatch` | no | no |
| Outstanding delivery at or before the selected source tx | `pending` or `deadLetter` | yes | no |

`consistent` means the supplied evidence contains no known causal inversion
and has the required members and compatible identities. `settled` additionally
requires source coverage and target inclusion for every enabled link. A
missing cursor means no coverage, even for tx `"0"`. When multiple checks
fail on a link, missing endpoints take precedence, then digest conflicts,
delivery inclusion and finally outstanding work or missing coverage.

This is a stateless check **relative to the supplied registry and cursors**,
not proof of ancestry, target contents or synchronized live heads. Digests
are compared only at exact transactions recorded in `lastApplied.sourceRev`,
`observedThrough`, `retry.sourceRev` or `lastApplied.targetRev`. A legacy
`targetTx` alone establishes only a transaction bound. The host must verify
the pins and their ancestry, retain historical receipts and supply the
applicable graph. The TypeScript SDK exposes these as `ackObserved` and
`checkCut` on `createLink`.
