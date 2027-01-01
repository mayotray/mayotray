# mayotray.inventory

Pure Blood inventory journal (`caps: []`). `init()` returns an empty `Snapshot`.
`apply(state, base_tx, edits, mut details)` returns the next snapshot and a
`MutationDiff`, or refuses the entire batch. `details` carries the failed edit
index, current head, closed BOM cycle or quantity shortage. `validate` checks
the opening (if any) and replays the active tail. `fork` resets only local tx.

`stock` reads physical lots and pooled reservations by SKU and location.
`explode` computes raw requirements and capacity using `pkg/graph` Tarjan
SCC checks, a real path through the offending component and topological
demand propagation. `check_reorders` reports policies whose projected stock
is at or below the higher of the safety stock and reorder point.

Quantities, minor-unit costs and epoch milliseconds use `exact(i64)` and
canonical decimal strings over ABI v1. FIFO uses receipt order; FEFO breaks
expiry ties by that order. Both exclude expired lots at the shipment
instant before protecting prior holds. For new reservations, transfers and
losses, pass `.Some(clock_ms)` as the fifth `apply` argument to protect holds
using unexpired stock. The ABI supplies `ctx.clockMs`; without a clock the
native call checks physical quantities. Existing v1 events replay under the
original stock checks. A shipment emits per-lot valuations and balanced ledger lines.
All external storage, concurrency control and posting belong to the host.

`checkpoint(state, base_tx, mut details)` is an explicit forward mutation.
It seals up to 2,048 events, leaving `events: []` and an `opening` with
exact quantities by lot and location, receipt order, expiry, cost, currency,
serials, outstanding holds in priority order, recipes, policies and cumulative
counters. Earlier snapshots remain valid. The ABI exposes `checkpoint` and
the equivalent sole `apply` command `.Checkpoint { archive: .None }`.
The command itself is not a stock event. The 2 MiB snapshot limit still
applies, including active layers and retained identifiers.

Exact retries are deduplicated within the active tail only. Sealed event IDs
are reserved (`IdMismatch`), including spent lots and closed orders, but
depleted lots and completed holds cannot be targeted after sealing. A host
that has archived and enforces uniqueness of closed IDs can pass a fourth
argument `.Some(.EventIds)` to retain only live lot and hold IDs. Retired
serials remain protected unless the host explicitly assumes that duty too
with `.Some(.EventIdsAndSerials)`. Neither mode drops a live serial or a
SKU's currency. Archive modes do not perform I/O or prune host history.
The engine checks opening invariants, not historical provenance; authenticate
snapshots and keep prior commits for detailed audit or replay.

The `mayotray.inventory_wasm` adapter exports `mayotray_run`. The SDK build
enables memory export only in its isolated release build, then verifies
zero imports and all six ABI exports.
