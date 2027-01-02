# @mayotray/commitments

A commercial commitments primitive for quotes, blanket orders, goods, services and progress billing. It records what the parties offered and promised, what arrived and was accepted, and what each party claimed. A reversible hold partitions an existing claim. No operation records payment.

One agreement has a counterparty and a currency. Its lines can point in different directions: `inbound` means we receive the resource, `outbound` means we provide it. A trade-in can use both. Only a caller-provided clock and explicit edits enter the zero-import Blood Wasm engine.

## Install

```sh
pnpm add @mayotray/commitments
# or
npm install @mayotray/commitments
```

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

For browser and Worker roots, pass preloaded bytes or a compiled module instead of importing `/node`. The bytes are exported at `@mayotray/commitments/wasm/commitments.wasm`.

From your Blood 0.0.30 project, run:

```sh
blood pkg add --path blood/mayotray_commitments --name mayotray.commitments github:mayotray/mayotray@v0.4.0
```

## Seven journal operations

Quantities, money and clocks are canonical signed i64 decimal strings. Prices are nonnegative minor units per stored increment. Choose a scale before offering; there is no floating-point conversion or rounding of money. Use unique IDs for fulfillment and claim events across the journal. A line ID is local to an agreement.

| Action | Meaning |
| --- | --- |
| `offer` | Set offered quantity on the named lines, leaving others alone. Never reduce it below committed quantity. A line's direction, item, unit and price lock at its first positive commitment, tender, acceptance or lined claim, including amount-only and quantity-only bills. Returns and credits do not unlock it. Use a new line for new terms. A new offer replaces validity and retains the ceiling unless a new ceiling is supplied. |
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

Existing v1 journals remain readable, including earlier offers that changed terms after performance or billing without a commitment. New offers enforce the lock even when the evidence predates the upgrade. Review any such historical changes before upgrading: replay does not repair them. Use the recorded build to re-execute historical commands.

The JSON Schema catalog at `@mayotray/commitments/tools.json` includes the nine expansions, reads and preview. CLI `trace` and `impact` take an agreement ID as `--target`. Pass `--query '{"claimId":"bill"}'` to `audit` or `preview --set EDIT_JSON` for a conservative check of every basis. Without a query, audit validates replay and exposure arithmetic.

Limits: 128 edits per batch, 2,048 events, 1,024 lines per agreement and edit, 64 receipt slices per leg, 64-byte IDs, 1,024-byte text fields and 2 MiB snapshots. ABI v1 also limits frames to 8 MiB, depth to 32 and nodes to 500,000. Any invalid edit or overflow refuses the batch. Run `pnpm --filter @mayotray/commitments bench` for the 1,000-line, two-currency exercise.

## UBL 2.1 and Peppol billing

`@mayotray/commitments/ubl` is an opt-in, dependency-free TypeScript codec for a **single-order subset** of [OASIS UBL 2.1](https://docs.oasis-open.org/ubl/os-UBL-2.1/UBL-2.1.html) (ISO/IEC 19845). It runs in browsers and Workers without a DOM. It neither loads Wasm nor applies edits. `importUbl(xml, options)` returns `{ kind, document, edits }`; the four named importers also require the matching root. Export the typed `document`, not the snapshot: the journal alone cannot reconstruct party, document and external line metadata.

```ts
import { exportUblOrder, importUbl, importUblOrder } from "@mayotray/commitments/ubl";

const scale = { currencyDecimals: 2, quantityScale: 2 };
const xml = exportUblOrder({
  id: "PO-1", issueDate: "2026-12-01", currency: "EUR",
  buyer: { id: "buyer" }, seller: { id: "supplier" },
  lines: [{ lineId: "steel", itemRef: "A1", unitCode: "KGM",
    qtyOffered: "1250", unitPriceMinor: "4" }],
}, scale);
const po = importUblOrder(xml, scale);
let { state } = kit.init({ ctx });
for (const batch of [po, ...[receiptXml, invoiceXml, creditXml].map(source =>
  importUbl(source, { ...scale, order: po.document }))]) {
  state = kit.apply({ state, baseTx: state.tx, ctx, edits: batch.edits }).state;
}
```

Use the same scales and `direction` for the whole agreement. Both scales count **decimal places** (0–18; defaults: currency 2, quantity 0). The document model uses unsigned canonical i64 strings. The example orders 12.50 kg at EUR 4.00/kg: 1,250 increments × 4 cents = EUR 50.00. Import divides `PriceAmount` in minor units by the scaled `BaseQuantity` (default one whole unit). Export quotes a whole unit. Non-integral results, overflow, inconsistent currency/unit codes and conflicting line or payable totals are refused, never rounded. Currency minor digits are caller policy, not inferred from the currency code.

| XML and functions | Journal mapping |
| --- | --- |
| `Order`: `importUblOrder` / `exportUblOrder` | `OrderLine/LineItem` becomes one offered line and an explicit commitment for that quantity. `itemRef` is the seller's item ID, falling back to the item name. `direction` defaults to `inbound` (seller is counterparty); `outbound` selects the buyer. |
| `ReceiptAdvice`: `importUblReceiptAdvice` / `exportUblReceiptAdvice` | Tender gross `receivedQty`, subtract each `rejectedQty` by negative tender with the opaque `rejectReason`, then fulfill accepted remainders under the receipt ID. A fully rejected delivery has no fulfillment. |
| `Invoice`: `importUblInvoice` / `exportUblInvoice` | Claim each line's `qty` and net `amountMinor`. Document `AllowanceCharge` entries with `ChargeIndicator=true` are separate zero-quantity legs. `legId` defaults to `charge-1`, `charge-2`, … in charge order. The optional `receiptId` routes each nonzero quantity to that one receipt. |
| `CreditNote`: `importUblCreditNote` / `exportUblCreditNote` | `BillingReference/InvoiceDocumentReference/ID` supplies `invoiceId`. Positive magnitudes become a negative claim naming the original; the same leg keys and explicit receipt reference free the corresponding amounts and quantities. For an amount-only adjustment use `qty: "0"` and omit the unit price. |

Each document needs an ID, issue date, buyer and seller (party ID or endpoint ID). Downstream documents require an `OrderReference` and a distinct `OrderLineReference/LineID` for each line. `id` identifies the local document or line; `lineId` identifies the order line. Pass the imported `order` to check parties, order ID, currency and units **before** applying downstream edits: the native quantity and claim edits do not repeat these facts. Without it, the caller must check them. The engine checks references and remaining capacity against actual history.

For bilateral UBL, `holds` on invoices and `extinguishHolds` on credits are arrays of `{ legId, tag, amountMinor }`. They use a private `urn:mayotray:commitments:1` extension, not a Peppol field or an interpretation of payment terms. Never authorize hold changes just because an XML document requests them.

The [Peppol BIS Billing 3](https://docs.peppol.eu/poacc/billing/3.0/) examples in `test/ubl.test.ts` use profile and customization IDs, endpoint schemes, registered names, country codes, payment terms or due date, and `notSubjectToVatReason` for an explicit category `O` breakdown. Omit private extensions for Peppol. This is **not** a general profile, tax, signature or transport validator. Unsupported data (including nonzero tax, discounts, nested adjustments, multiple receipt allocations, other extensions and unmodeled fields) fails closed. Canonical re-export preserves the supported facts and edits, not source formatting, prefixes, comments or price denominators.

Malformed or unsupported input throws `UblError` with `code` and `field`. XML uses namespace URIs, an ordered element grammar, ASCII qualified names and XML 1.0 characters. Only predefined and numeric character references are decoded; DTDs, entity declarations and processing instructions other than the XML declaration are refused. Bounds: 2 MiB UTF-8 per document, depth 32, 32,768 elements, 32 attributes per element, 128-character names, 1,024-byte fields and 64-character decimal literals. Journal IDs use 1–64 ASCII letters, digits, `.`, `_` or `-`. Host applications own document deduplication, external identity mapping, profile validation, authorization and retention of the original evidence.

## Trust Boundary

The primitive checks conservation and references relative to supplied facts, not the authenticity of a receipt or approval. The host owns access control, trusted clocks, inventory, posting rules and durable storage. Pricing and tax calculations belong in rates, clearing and split payments in reconcile, and accounting entries in ledger. Holds are reversible restrictions on a claim, not a record of payments or tax remittances.
