# @mayotray/commitments

A commercial commitments primitive for quotes, blanket orders, goods, services and progress billing. It records what the parties offered and promised, what arrived and was accepted, and what each party claimed. A reversible hold partitions an existing claim. No operation records payment.

One agreement has a counterparty and a currency. Its lines can point in different directions: `inbound` means we receive the resource, `outbound` means we provide it. A trade-in can use both. Only a caller-provided clock and explicit edits enter the zero-import Blood Wasm engine.

## Inspect a delivery and correct a disputed bill

```ts
import { bill, createCommitments, creditMemo, inspectAccept, placeHold, receive } from "@mayotray/commitments";
import { loadCommitmentsWasm } from "@mayotray/commitments/node";

const kit = createCommitments({ wasm: loadCommitmentsWasm() });
const ctx = { clockMs: "100", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const agreementId = "po";
const lineId = "bolt";
const lines = [{ lineId, qty: "60" }];
const { state } = kit.apply({ ...kit.init({ ctx }), baseTx: "0", ctx, edits: [
  { action: "offer", agreementId, counterpartyId: "supplier", currency: "USD",
    lines: [{ lineId, direction: "inbound", itemRef: "B10", unit: "each",
      qtyOffered: "100", unitPriceMinor: "20" }] },
  { action: "commit", agreementId },
  ...receive({ agreementId, lines }),
  ...inspectAccept({ agreementId, id: "receipt", lines }),
  ...bill({ agreementId, id: "bill", lines: [{ lineId, qty: "60", amountMinor: "1300",
    against: [{ fulfillmentId: "receipt", qty: "60" }] }] }),
  ...placeHold({ agreementId, claimId: "bill", legId: lineId, tag: "dispute", amountMinor: "100" }),
] });
const corrected = kit.apply({ state, baseTx: state.tx, ctx, edits: creditMemo({
  agreementId, id: "memo", credits: "bill", lines: [{
    lineId, qty: "0", amountMinor: "100", extinguishHolds: [{ tag: "dispute", amountMinor: "100" }],
  }],
}) });
const claim = kit.standing({ state: corrected.state, claimId: "bill" });
const order = kit.positions({ state: corrected.state, agreementId });
```

The credit removes the dispute and reduces the gross claim to 1,200. `claim.unheldMinor` stays `"1200"`; `order.lines[0].backlog` stays `"40"`. Omitting `extinguishHolds` would reduce the unheld slice to 1,100 and leave the 100 dispute intact.

For browser and Worker roots, pass preloaded bytes or a compiled module instead of importing `/node`. The bytes are exported at `@mayotray/commitments/wasm/commitments.wasm`. The package version is 0.2.0; use a workspace build until a release contains this package. The corresponding Blood install form for a tag containing the primitive is:

```sh
blood pkg add --path blood/mayotray_commitments --name mayotray.commitments github:mayotray/mayotray@v0.2.0
```

The original 0.2.0 tag predates this primitive. Use the checked-out `blood/mayotray_commitments` workspace member or substitute a commit containing it.

## Seven journal operations

Quantities, money and clocks are canonical signed i64 decimal strings. Prices are nonnegative minor units per stored increment. Choose a scale before offering; there is no floating-point conversion or rounding of money. Use unique IDs for fulfillment and claim events across the journal. A line ID is local to an agreement.

| Action | Meaning |
| --- | --- |
| `offer` | Set offered quantity on the named lines, leaving others alone. Never reduce it below committed quantity. Direction, item, unit and price are fixed once any quantity is committed. A new price then requires a new line. A new offer replaces validity and retains the ceiling unless a new ceiling is supplied. |
| `commit` | Bind the supplied line quantities or, with no `lines`, all outstanding offers. The clock must not exceed `validUntilMs`. An optional `valueCeilingMinor` caps the sum of price × (committed − released) across lines, including reinstatements. |
| `tender` | Positive arrival or submitted work; negative refusal or withdrawal, bounded by the amount in inspection. |
| `fulfill` | Positive acceptance consumes pending units first and tenders any excess. Negative quantity names a prior receipt with `reverses`, cannot exceed its remaining quantity, and puts those units back in inspection. |
| `release` | Positive waiver of units still awaiting arrival; negative reinstatement bounded by previous releases. A return alone does not cancel the promise. |
| `claim` | Assert signed `qty` and `amountMinor` per leg. Either component can be zero, not both. A credit names the original claim with `credits` and cannot exceed either remaining component. |
| `hold` | Partition a positive claim by `claimId`, `legId` and opaque `tag`. Positive amounts use unheld capacity; negative amounts release only that tag. |

A `reason` on tender, fulfillment or release is opaque. A claim leg identifies either a `lineId` or an unlined `legId` plus `direction` and zero quantity (for example, freight). Use the line ID as the hold key for a lined leg. Keys must be unique within the claim. Credits identify the same legs as the original.

For explicit routing, supply `against: [{fulfillmentId, qty}, ...]` on a claim leg. Each receipt belongs to the same line. The signed slices must sum to the leg quantity; no draw order is inferred. A credit frees only explicitly named slices, bounded by what the original holds on each receipt. An unrouted quantity credit frees no receipt; any excess allocation stays visible as failed routing compliance. An excessive positive claim is evidence, not a reason to discard a bill.

On every leg, `unheldMinor = remainingMinor − sum(heldByTag) ≥ 0`. Credit legs may specify positive `extinguishHolds` amounts up to the relevant tags and the credit amount. The remainder must fit the unheld slice. All checks run in the same atomic batch. No hold moves between legs or tags. To represent retainage, either bill net and leave work unclaimed, or bill gross and hold part of that claim. Do not count it both ways.

## Familiar verbs

The SDK exports pure functions returning **arrays of core edits**. Spread them into `apply` or `preview`; their names are not additional Wasm actions. Give the helpers positive magnitudes, including receipt allocations. A claim component may be zero.

| SDK and tool verb | Expansion |
| --- | --- |
| `receive`, `inspectReject` | Positive or negative tender |
| `inspectAccept` | Positive fulfill, also usable for direct acceptance |
| `returnGoods` | Negative fulfill naming `reverses`, then negative tender. Add a separate release or credit only if warranted. |
| `invoice`, `bill` | Positive claim; the direction is already on the line |
| `creditMemo` | Negative claim and negative receipt slices; hold extinguishments stay positive |
| `placeHold`, `releaseHold` | Positive or negative hold |

## Reading the journal

`positions({ state, agreementId })` keeps all gaps signed, including over-delivery and advances. For ordered units net of releases, the following hold:

```text
onOffer              = offered − committed
awaiting             = committed − released − tendered
inInspection         = tendered − fulfilled
backlog              = awaiting + inInspection
unclaimedOrder       = committed − released − claimedQty
unclaimedTendered    = tendered − claimedQty
unclaimedPerformance = fulfilled − claimedQty
varianceMinor        = claimedMinor − unitPriceMinor × claimedQty
accrued              = unitPriceMinor × fulfilled − claimedMinor
advance              = max(0, −accrued)
```

`inForce` means a quantity has been committed. `fulfilled` checks performance against net commitments without counting undelivered units. `closed` requires a fully matched quantity within the agreed order and price bands, no pending inspection and supported routing. Pass `orderOnlyLines: ["service"]` for specific lines where order evidence suffices without a receipt. This changes neither the performance totals nor the status of other lines. Closing relates to line performance and claims, not payment.

`standing({ state, claimId })` shows the original legs, remaining components net of credits, unheld amounts and holds by tag. Capacity uses net claims through the queried claim, against current evidence. Later bills do not retroactively consume earlier capacity. Read order, tendered, performance, price and routing compliance separately. Unlined charges have no matching basis. Under-claiming is not an overage. The optional tolerance record sets `qtyOverBps`, `qtyUnderBps`, `priceBps` (0–10,000) and `absMinor`. Rates round down to whole increments on the full cumulative basis, never the remainder of a shipment. Under-tolerance affects finality, not partial billing. The price check accepts either relative or absolute tolerance.

`exposure({ state })` groups by currency and direction. Backlog and unbilled are positive open quantities valued at line price; unearned is the positive advance. Unheld amounts and holds by tag include unlined charges. None of these figures is a cash balance.

`toLedgerMovements({ state, eventIndex })` emits signed movements for one zero-based journal event. For each claim, `valueMinor + varianceMinor` is the actual signed amount. Map stages and directions to accounts in the host. Each memo is a separate event. The engine does not post entries.

## History, tooling and limits

`createDurableCommitments({ wasm, store })` forwards host options including build, archive and resolver settings. Use `compileBuild(bytes)` for measured identity. Historical reads accept `at`. Snapshots preserve ordered events and their clocks. Forks reset the transaction to zero without rewriting evidence. `toRows` and `fromRows` use one meta row and sortable event rows. Diffs select `agreement/ID` inputs and `positions/ID`, `standing/ID` (agreement scope), `exposure` and `movements/INDEX` dependents.

The JSON Schema catalog at `@mayotray/commitments/tools.json` includes the nine expansions, reads and preview. CLI `trace` and `impact` take an agreement ID as `--target`. Pass `--query '{"claimId":"bill"}'` to `audit` or `preview --set EDIT_JSON` for a conservative check of every basis. Without a query, audit validates replay and exposure arithmetic.

Limits: 128 edits per batch, 2,048 events, 1,024 lines per agreement and edit, 64 receipt slices per leg, 64-byte IDs, 1,024-byte text fields and 2 MiB snapshots. ABI v1 also limits frames to 8 MiB, depth to 32 and nodes to 500,000. Any invalid edit or overflow refuses the batch. Run `pnpm --filter @mayotray/commitments bench` for the 1,000-line, two-currency exercise.

## Trust Boundary

The primitive checks conservation and references relative to supplied facts, not the authenticity of a receipt or approval. The host owns access control, trusted clocks, inventory, posting rules and durable storage. Pricing and tax calculations belong in rates, clearing and split payments in reconcile, and accounting entries in ledger. Holds are reversible restrictions on a claim, not a record of payments or tax remittances.
