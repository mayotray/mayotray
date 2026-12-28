# mayotray.inventory

Pure Blood inventory journal (`caps: []`). `init()` returns an empty `Snapshot`.
`apply(state, base_tx, edits, mut details)` returns the next snapshot and a
`MutationDiff`, or refuses the entire batch. `details` carries the failed edit
index, current head, closed BOM cycle or quantity shortage. The append-only
event list doubles as the idempotency record. Replaying it validates every
stock movement; balances, allocations and recipe graphs are never trusted
from the caller. `validate` checks a snapshot and `fork` resets its local tx.

`stock` reads physical lots and pooled reservations by SKU and location.
`explode` computes raw requirements and capacity using `pkg/graph` Tarjan
SCC checks, a real path through the offending component and topological
demand propagation. `check_reorders` reports policies whose projected stock
is at or below the higher of the safety stock and reorder point.

Quantities, minor-unit costs and epoch milliseconds use `exact(i64)` and
canonical decimal strings over ABI v1. FIFO uses receipt order; FEFO breaks
expiry ties by that order. Both skip expired lots at the supplied shipment
instant. A shipment emits per-lot valuations and balanced ledger lines.
All external storage, concurrency control and posting belong to the host.

The `mayotray.inventory_wasm` adapter exports `mayotray_run`. The SDK build
enables memory export only in its isolated release build, then verifies
zero imports and all six ABI exports.
