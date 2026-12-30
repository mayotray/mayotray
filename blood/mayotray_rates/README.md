# mayotray.rates

Pure Blood 0.0.28 rate catalogs, quote calculation and host-supplied tax
stacks. `init`, `apply`, `fork` and `validate` manage append-only snapshots.
`evaluate_quote` and `evaluate_tax` take an explicit `Evaluation` and return
an exact `Quote` without changing that snapshot. Construct i64 inputs with
`exact`; products use `std.u64.mul_wide` and `std.u64.div_rem_wide`.

`mayotray.rates_wasm` exposes `mayotray_run` (ABI v1). See the
[SDK example and policy details](../../packages/rates/README.md).
The host supplies effective tables, currency, quantities, UTC timestamps,
tax applicability, exemption evidence and rounding policy.
