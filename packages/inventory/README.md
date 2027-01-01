# @mayotray/inventory

Reserve physical stock without double allocation, value a shipment by lot, and check what you can build with the remaining materials. The MIT SDK runs the same zero-import `mayotray.inventory/1` Wasm engine in browsers, Node and Bun. Only `@mayotray/host` is a runtime dependency.

**Role:** Inventory is a primitive (`kind: "primitive"` in the MIT npm package manifest) for stock, reservations and lot costs. Ledger postings in this example are caller-side integration, not an engine dependency.

Install the SDK with `npm install @mayotray/inventory`.
Also install `@mayotray/ledger` to run the posting example.

## Ship five bolts and post their cost

The first lot contains three bolts at 109 cents. The next eight cost 118 cents each. FIFO takes all three from the first lot and two from the second: `3 × 109 + 2 × 118 = 563` cents.

```ts
import { createInventory } from "@mayotray/inventory";
import { loadInventoryWasm } from "@mayotray/inventory/node";

const inv = createInventory({ wasm: loadInventoryWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const key = { sku: "bolt", location: "east" };
const { state, diff } = inv.apply({
  ...inv.init({ ctx }), baseTx: "0", ctx,
  edits: [
    { action: "receive", ...key, id: "lot-1", quantity: "3", unitCost: "109", currency: "USD" },
    { action: "receive", ...key, id: "lot-2", quantity: "8", unitCost: "118", currency: "USD" },
    { action: "reserve", ...key, id: "order", quantity: "5" },
    { action: "ship", ...key, id: "sale", reservationId: "order", quantity: "5",
      method: "fifo", atUtc: "0", cogsAccount: "cogs", inventoryAccount: "inventory" },
  ],
});
console.log(inv.stock({ state, ...key }).available); // "6"
console.log(diff.shipments[0]!.total); // "563"
```

`valuation` records each lot, serial, quantity, unit cost and extended amount. The shipment also carries a balanced expense debit and inventory credit. To post those lines, install `@mayotray/ledger` separately:

```ts
import { createLedger } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";

const ledger = createLedger({ wasm: loadLedgerWasm() });
const { id, lines } = diff.shipments[0]!;
const journal = ledger.apply({
  ...ledger.init({ ctx }), baseTx: "0", ctx,
  edits: [
    { op: "createAccount", id: "cogs", kind: "expense", currency: "USD" },
    { op: "createAccount", id: "inventory", kind: "asset", currency: "USD" },
    { op: "post", id, date: "2026-01-01", lines },
  ],
});
console.log(ledger.trialBalance({ state: journal.state }).totals);
// [{ currency: "USD", credits: "563", debits: "563" }]
```

A zero-cost shipment still records its lots but has no posting lines. Skip the post in that case. Callers choose the posting date and accounts, record receipt costs separately, and coordinate commits across the two journals. The inventory engine never writes to a ledger.

## Can we build two bikes?

Each bike needs two wheels and a spare bolt. Each wheel needs two bolts. Six bolts remain, so two bikes need four more.

```ts
const plan = inv.apply({ state, baseTx: state.tx, ctx, edits: [
  { action: "setRecipe", id: "wheels", sku: "wheel", components: [{ sku: "bolt", quantity: "2" }] },
  { action: "setRecipe", id: "bikes", sku: "bike", components: [
    { sku: "wheel", quantity: "2" }, { sku: "bolt", quantity: "1" },
  ] },
  { action: "setReorder", id: "restock", policy: {
    ...key, onOrder: "2", safetyStock: "4", reorderPoint: "8", reorderQuantity: "20",
  } },
] });
const build = inv.explode({ state: plan.state, sku: "bike", location: "east", units: "2" });
console.log(build.maxBuildable, build.shortages);
// "1", [{ sku: "bolt", required: "10", available: "6", shortage: "4" }]
console.log(inv.checkReorders({ state: plan.state })[0]!.quantity); // "20"
```

`setRecipe` replaces the recipe for one SKU. Components must be distinct and positive. A cycle refuses the entire batch with `CycleDetected` and a closed `details.cycle` path. `explode` expands every assembly to raw materials, sums shared paths, and sorts by SKU. It neither consumes stock nor offsets demand against finished subassemblies. Negative availability contributes zero buildable units. `checkReorders` returns a fixed-quantity suggestion per matching SKU/location in lexical order when `available + onOrder <= max(safetyStock, reorderPoint)`. Supply is caller-maintained: replace the policy to update `onOrder`. Suggestions are not purchase orders sent to a vendor.

## Stock rules

- Quantities, costs in minor units and UTC epoch milliseconds are canonical decimal `i64` strings, never JS numbers. Use `BigInt` for arithmetic. The engine refuses overflow rather than rounding. IDs are 1–64 ASCII letters, digits, `_`, `-` or `.`, without leading, trailing or adjacent dots.
- A receipt ID is its `lotId`; an optional `serial` must be globally unique and requires quantity `"1"`. One currency per SKU. `transfer` takes `from`, `to`, `lotId` and `quantity`; `adjust` takes `location`, `lotId` and signed, nonzero `delta`. Gains cannot duplicate serialized units. Transfers retain the original receipt order and cost.
- Reservations pool units by SKU/location. New reservations count only unexpired stock at `ctx.clockMs` less prior holds. Without `allowBackorder: true`, insufficient stock returns `Shortage` with `details.editIndex` and `details.shortage` (`sku`, `location`, `requested`, `available`, `missing`). Backorders may make availability negative, never physical stock. `release` takes `reservationId` and `quantity`; partial releases and shipments are supported. Losses and transfers cannot take held quantities or use expired lots as cover for removing fresh stock at `ctx.clockMs`.
- `stock` and planning report physical quantities (`available = onHand - reserved`), including expired stock until adjusted out. Both shipment methods exclude `expiresUtc <= atUtc` before protecting all holds for an unreserved sale or earlier holds for a reserved shipment. A shipment's `atUtc` does not advance the clock for other edits. FIFO uses original receipt order. FEFO uses earliest expiry first, then non-expiring lots; receipt order breaks ties. A shortage of eligible lots refuses the shipment without releasing the hold.
- `apply` is atomic. In the active journal an exact repeated edit has no stock effect and emits no second posting; changed content under that ID returns `IdMismatch`. An accepted batch advances `tx` even when all edits are repeats. Limits: 128 edits per apply, 2,048 active events, 64 components per recipe and 4,096 component references across opening recipes and active edits. Use `fork` for an independent copy at tx `"0"`; use compensating edits instead of rewriting history.

## Checkpoint a long-running journal

Call `checkpoint` before the next batch would cross the event limit. It also works at exactly 2,048 events. The operation checks `baseTx`, advances `tx` once and returns a normal `{ state, diff }` without shipments or stock invalidations. A changed opening produces the named change `opening`. For example, continuing the bike plan above:

```ts
const sealed = inv.checkpoint({ state: plan.state, baseTx: plan.state.tx, ctx });
console.log(sealed.state.events.length, sealed.state.opening?.eventCount); // 0, "7"
const next = inv.apply({ state: sealed.state, baseTx: sealed.state.tx, ctx, edits: [
  { action: "reserve", ...key, id: "second-order", quantity: "2" },
] });
console.log(inv.stock({ state: next.state, ...key }).available); // "4"
```

Existing v1 snapshots need no migration. The optional `opening` retains each live lot in original receipt order, including expired stock, exact unit cost, expiry, serial and positive balances by location. Splitting or moving a lot never resets priority. It also keeps outstanding reservations in priority order, current recipes and reorder policies, and each SKU's currency even when sold out. A fully depleted lot or closed hold is no longer a valid adjustment, transfer or release target after sealing; record new receipts under fresh IDs. The original event payloads and shipment details belong in host history.

`opening.eventCount` counts distinct sealed edits cumulatively; add `state.events.length` for the lifetime count. `checkpointCount` counts nonempty rotations, not retries or empty checkpoints. Both are unsigned decimal strings. Reads validate the opening and replay just the tail. An empty checkpoint advances `tx` but does not add a rotation. Old engines lacking the `checkpoint` capability cannot read the new opening.

Existing v1 events replay under their original stock checks, including shipments that left holds covered only by expired stock. New edits enforce the expiry checks above. Use the recorded build and context to re-execute historical commands.

**Choose retention explicitly.** The opening and tail together must fit in 2 MiB. More active positions or retained identifiers cost more space and read time.

| `archive` on `checkpoint` | What the engine retains | What the host must enforce |
| --- | --- | --- |
| omitted | All still-known event IDs and all serials | Use request receipts to retry sealed commands. Even identical edits under a sealed ID return `IdMismatch` because the payload is gone. |
| `"eventIds"` | Live lot and reservation IDs; all serials | Archive closed event IDs before rotation and reject their reuse. |
| `"eventIdsAndSerials"` | Live lot and reservation IDs and live serials | Also archive retired serials and reject their reuse. With fixed live inventory, SKU catalog and plans, snapshot size is bounded apart from the decimal counters. |

Archive options **do not write an archive**. Supply one only when the host has durable uniqueness checks. A discarded ID or retired serial becomes indistinguishable from a fresh one to the engine. `archivedEventCount` and `archivedSerialCount` track how many were discarded. These options apply to the current rotation, including previously retained closed identities; omitting the option later cannot restore them. An empty-tail checkpoint can release retained identities without adding a rotation.

## Runtime and durability

The root export has no Node imports. In a browser serve `@mayotray/inventory/wasm/inventory.wasm` as an asset and pass its bytes or a compiled module. `inventoryWasmUrl` identifies the asset for package-relative URL loaders.

For concurrent writers, use `createDurableInventory({ wasm: compileBuild(bytes), store })` with a shared storage adapter that enforces atomic head checks. Supply `doc`, `actor`, `brain`, `storage`, `authorize`, `sampleContext` and `requireBuild: true` in `store`. The wrapper forwards host options, including `archive` and `resolveKit`. An opaque module cannot satisfy strict build capture. `create({ requestId })` initializes the document. Send `apply({ requestId, baseTx, edits })` using the last read revision; retry the identical command for the same receipt. On `Conflict`, read again and reconsider allocation before issuing another command. Two independent in-memory snapshots cannot serialize each other.

`checkpoint({ requestId, baseTx })` on the durable client accepts the same optional `archive` policy. It commits the sole `apply` command `{ action: "checkpoint", archive? }` for replay; this command cannot be mixed with edits or stored as a stock event. Like other writes it uses host `apply` authorization, head checks and request receipts. Checkpointing changes the current snapshot, not history retention. Earlier snapshots and shipment diffs remain available under the host's retention policy.

`stock`, `explode` and `checkReorders` accept an optional historical `at` transaction on the durable client. `changesSince({ tx })` includes shipment lines and named invalidations. `slice` and `reexecute(slice, { start, end })` replay against trusted commit pins without live writes. `revertTo` refuses `AppendOnly`.

## Tool descriptors

`@mayotray/inventory/tools.json` is a data-only JSON export. Reading it does not load the SDK, Wasm, or any runtime dependency. The host resolves and authorizes a snapshot or history selector before calling the existing SDK. The descriptor names are not SDK methods.

- `inspect` counts active events and uses `stock` for distinct bins referenced by opening lots, holds, policies and the active journal. Resolve transfers, adjustments and releases against both the opening and the journal. `audit` runs `validate`, `stock`, `checkReorders` and optionally `explode` for explicit builds. It distinguishes negative on-hand from an allowed backorder; backorders, reorder suggestions and BOM shortages are reported as findings, not necessarily invalid state.
- `trace` combines a bin's `stock` with journal events that refer to the bin directly or via a receipt/reservation ID. A lot selector matches direct receipt, transfer and adjustment references; it does not infer which lot a shipment consumed. `stock`, `explode` and `checkReorders` page the native lots/reservations, BOM requirements and reorder rows, respectively.
- `impact` compares `stock` and, when units are supplied, `explode` against the original and proposed snapshots. Optional edits run through detached `apply`; shipment valuation for the selected bin comes from its native diff, not a new allocation calculation.
- `preview` calls `apply` with the source snapshot's `tx` as `baseTx` and the supplied context. It returns the full native `MutationDiff` and the same audit projection on the proposed state without appending to a journal.

`total` counts all rows and `omitted` counts rows not returned, including skipped rows. Audit `clean` accounts for the whole check, not just the reported page. Domain refusals from SDK calls outside an audit are errors for the host to handle.

## Install the Blood library

From your Blood 0.0.29 project, run:

```sh
blood pkg add --path blood/mayotray_inventory --name mayotray.inventory github:mayotray/mayotray@v0.3.0
blood pkg fetch && blood check
```

## Trust Boundary

The engine checks opening invariants, quantities, allocations and cost arithmetic, not physical stock or the authenticity of an opening. Use trusted commit pins and retained history to verify how it was produced. The engine does not authorize shipments or account postings. The host owns build and commit pins, authorization, durable storage, transport and uniqueness checks for any identities it chooses to archive.
