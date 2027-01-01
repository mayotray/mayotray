# mayotray.todos

Pure Blood 0.0.29 todo and checklist primitive (`caps: []`). `init`, `apply`,
`validate`, `fork`, `query`, `tree` and `summary` operate on in-memory
snapshots. `apply(state, base_tx, clock_ms, edits)` returns a snapshot and
named-selector diff; no storage or clock is accessed. `mayotray.todos_wasm`
exposes `dispatch` through ABI v1. See the `@mayotray/todos` package for wire
examples, limits, recurrence policies and the row projection.
