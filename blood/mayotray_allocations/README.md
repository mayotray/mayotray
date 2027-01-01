# mayotray.allocations

Pure Blood 0.0.30 multi-period allocation engine. Supply explicit, ordered
half-open millisecond periods, currency and a plan. `init`, `apply`, `validate`,
`fork`, `get_schedule` and `to_ledger_postings` operate without ambient clocks,
accounts or storage. Use `exact(i64)` for amounts, timestamps and weights.

Each schedule stores source revisions with locked prefix lengths, not cached
balances. `get_schedule` replays the immutable posted prefixes and computes
the open tail from the remaining total. Each revision and the final composed
schedule must sum exactly to their target. Amortization counts principal, not
interest, toward that target. All stored amounts and sums are checked i64;
bounded `std.bigint` intermediates avoid lossy products and annuity powers.

DDB revisions inherit the original useful-period count unless explicitly
changed. Exact-day plans may take caller-supplied service-day weights.
Loans accept per-period rational rates or parts per 100,000,000 (1,000,000
means 1%), cash overrides and explicit payoff interest. Reads and edits
project the selected schedules; use `validate` for full financial replay.

See the [SDK guide](../../packages/allocations/README.md) for policy details,
the ABI, limits, and the division between calculation and host decisions.
