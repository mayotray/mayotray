# mayotray.commitments

Pure Blood 0.0.29 primitive for commercial commitments. Its only dependency is `mayotray.abi`. The `mayotray.commitments_wasm` wrapper exports `mayotray_run`; neither package requires storage or ambient time.

Start with `init()`. Call `apply(state, base_tx, clock_ms, edits, mut details)` for a new snapshot and change selectors. Keep the original on refusal. The only edits are `Offer`, `Commit`, `Tender`, `Fulfill`, `Release`, `Claim` and `Hold`. The event log records clocks, explicit receipt allocations, credits and hold tags. `validate` and all reads replay existing v1 events under the original checks. New offers cannot change a line's direction, item, unit or price after any positive commitment, tender, acceptance or lined claim, even after returns or credits.

- `positions(state, agreement_id)`: signed quantities and values on each line. The optional third argument identifies lines the host closes against order alone.
- `standing(state, claim_id)`: remaining leg amounts, explicit hold partitions and matching evidence.
- `exposure(state)`: separate totals by currency and direction.
- `to_ledger_movements(state, event_index)`: signed stage movements for one event. Posting rules belong to the host.

See [the SDK guide](../../packages/commitments/README.md) for examples, limits and the trust boundary. From the repository root run `blood pkg fetch && blood test mayotray.commitments` and, after building the host, `pnpm --filter @mayotray/commitments build`.
