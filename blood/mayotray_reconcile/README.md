# mayotray.reconcile

Pure Blood 0.0.26 primitive. `apply` checks and stages one atomic edit batch;
`validate` reconstructs all balances and close certificates from the event
journal. `propose_matches`, `certificate` and `to_ledger_postings` are reads.
The zero-import ABI v1 adapter lives in `mayotray.reconcile_wasm`.
See [the SDK guide](../../packages/reconcile/README.md) for signs, scoring,
period boundaries, budgets and a worked example.
