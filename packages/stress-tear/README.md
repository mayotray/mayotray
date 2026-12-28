# `@mayotray/stress-tear`

Private deterministic property-based and model-based stress tests using
`@anomaly/tear` 0.4.0. No public `@mayotray/*` package depends on this package
or on Tear. All actions drive the real built SDKs and zero-import Wasm modules.

## Suites

- `test/host.tear.ts` — concurrent commit races, duplicate/stale IDs, mismatched
  retry bodies, `branchAt`/`withEdits` isolation, explicit archive plus
  compaction, `BelowFloor`, and detached `reexecute`. Covers `@mayotray/sheet`,
  `@mayotray/ledger`, `@mayotray/inventory`, and `@mayotray/workflow`.
- `test/link.tear.ts` — randomized multi-primitive Link deliveries across
  `@mayotray/ledger`, `@mayotray/sheet`, `@mayotray/doc`, and `@mayotray/link`:
  out-of-order deferred deliveries, partial `ackObserved`, blocked `#DIV/0!`
  slots, Ledger reversals, and historical Use reissues.
- `test/sqlite.test.ts` — file-backed `SqliteStorage`, `SqliteLinkOutbox`, and
  `createWasmLinkPort` under interrupted transactions, reopened connections,
  compaction, frozen-command redelivery, and racing retries. The adapter is the
  local durable SQLite implementation (no deployed Cloudflare account needed).
- `test/judge.test.ts` — runs the real Pi Durable 3-extension inspection
  harness (`examples/pi-durable-inspection`) through Tear property tests. Three
  reward-hack claims are rejected by the decoupled `onYield` Judge or the
  `beforeTool` Envelope; every planted failure shrinks to a replayable token.
- `test/wander.test.ts` — drives seeded edit sequences through six real SDKs.
  At every prefix it compares the reused guest and its running snapshot against
  a fresh guest built from independently tracked authored state. The cold Sheet
  path forces full recalculation; the other engines already rebuild their query
  projections per request. This checks history independence, not the absolute
  correctness of an algorithm shared by both guests.

## Commands

```sh
# Fixed MBT schedules used by CI (5 tests: 4 CAS targets + Link, 8 trials each)
pnpm -C packages/stress-tear test:models

# Larger local MBT hunt (host CAS)
pnpm -C packages/stress-tear exec tear test test/host.tear.ts --seed 84 --runs 32 --max-steps 14 --fixed

# Fixed property tests
pnpm -C packages/stress-tear run judge -- --fixed --suite=all

# Deliberately failing MBT plants
pnpm -C packages/stress-tear exec tear test test/host.tear.ts --test cas-sheet --seed 42 --runs 8 --plant-bug
pnpm -C packages/stress-tear exec tear test test/link.tear.ts --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAAAEBAAAKAAAAAAzyobs

# Deliberately failing PBT plants (exit 1)
PLANT_BUG=1 pnpm exec vitest run packages/stress-tear/test/sqlite.test.ts packages/stress-tear/test/judge.test.ts

# Calibration check: all four plants must fail, then pass on their replay tokens when fixed
pnpm -C packages/stress-tear run judge -- --plant-bug --suite=all
```

## Differential walks

`pnpm test` and `abi-v1` run seed `42` for 64 moves per engine. The standalone
command uses the same profile. To run a deeper deterministic hunt:

```sh
WANDER_SEEDS=42,84,8137,20261227 WANDER_STEPS=400 pnpm -C packages/stress-tear test:wander
```

`PLANT_BUG=1 pnpm -C packages/stress-tear test:wander` deliberately fails all
six cases. It prints a replay token with a shortened action sequence for each
failure. Replay the same actions with and without the plant; the token selects
its engine:

```sh
PLANT_BUG=1 WANDER_REPLAY=wander1.sheet.Lh0R4TKHHr5XVOC- pnpm -C packages/stress-tear test:wander
WANDER_REPLAY=wander1.sheet.Lh0R4TKHHr5XVOC- pnpm -C packages/stress-tear test:wander
```

| Engine | Test-only defect | Replay token |
|---|---|---|
| Sheet | Retain a dependent formula's old value after its input changes | `wander1.sheet.Lh0R4TKHHr5XVOC-` |
| Facts | Serve a cached proof after removing its supporting rule | `wander1.facts.uT-yya4paytBS5KB` |
| Search | Return stale scores, facets, or highlights after an existing document is replaced | `wander1.search.4FXdkJBFJlY` |
| Table | Suppress a changed row because an earlier transaction already reported it dirty | `wander1.table.AKkc2bZCdEA` |
| Slides | Reuse rendered SVG after an ink theme change | `wander1.slides.IALPocCQj5I` |
| Graph | Return a cached path after an edge on it is deleted | `wander1.graph.uT-yybZCdEA` |

## Planted checks and replay tokens

Each planted failure is test-only (`bug` in Tear MBT or `PLANT_BUG=1` in the
PBT backend/interpreter adapters). No production code is weakened in fixed mode.
All four planted checks below were observed to fail and to replay as failures;
the same replay tokens pass with the plant removed.

| Suite | Planted defect | Shrunk case | Failure identity |
|---|---|---|---|
| Host CAS (`cas-sheet`) | Retry receipt gets an extra newline | `write base 0`; `[write base 1 \| retry base 0]` | `assert:retry-bytes` |
| Link (`link-close`) | Cut reports `settled: true` while a Link delivery is pending | `post 37` | `assert:settled-only-after-all-links` |
| SQLite PBT | Rolled-back transaction commits instead | `input 0, cut rollback, compact source, drain false` | atomic rollback rejects / file unchanged |
| Pi Judge PBT | Model claims clean while A1 is `#DIV/0!` | `[1,[1]]`, late `=1/0` | `SheetFormulaError` |
| Pi Judge PBT | Model claims settled while Link Cut has `unobserved` Sheet rev | `[1,[1]]`, late `=6000+1-1` | `CutNotSettled` |
| Pi Judge PBT | Model claims approval/release after denied signal | `[1,false]` | `ApprovalDenied` / `NoApprovedUse` |

Exact MBT replay commands:

```sh
pnpm -C packages/stress-tear exec tear test test/host.tear.ts --test cas-sheet --plant-bug --replay tpbt1_VFBCVAEBKF0RD4F5daICAAADAAAAAQADAAAACAAAAAIBAwAGCACcXxVz
pnpm -C packages/stress-tear exec tear test test/link.tear.ts --test link-close --plant-bug --replay tpbt1_VFBCVAEBAAAAAAAAAAEBAAAKAAAAAAzyobs
```

With `--fixed`, each token passes (the Link replay is a one-step `post 37`).

Exact PBT replay tokens (use `PLANT_BUG=1` to see the failure, `PLANT_BUG=0` to
see it pass after the plant; pass one property per process with `-t`):

- SQLite:
  `PBT_REPLAY=tpbt2_VFBCVAIANUOUDWV-icABAwFZU1FMaXRlIHJlY292ZXJzIGludGVycnVwdGVkIHdyaXRlcyBhbmQgcmVkZWxpdmVycyBmcm96ZW4gY29tbWFuZHMgYWNyb3NzIHJldGVudGlvbiBmbG9vcnMCKHBhY2thZ2VzL3N0cmVzcy10ZWFyL3Rlc3Qvc3FsaXRlLnRlc3QudHMDEHD7W0xPIEOJS4VhAk42fQcGAAEACRMJAAIAAAIAAAIAAAIABgAABgEABgIABQQBBAMCAQMDAfkiGLo pnpm exec vitest run 'packages/stress-tear/test/sqlite.test.ts' -t 'SQLite recovers interrupted writes and redelivers frozen commands across retention floors$'`
- Judge — clean claim:
  `PBT_REPLAY=tpbt2_VFBCVAIA2nOT87k4SQsBAwErY2xlYW4gY2xhaW0gcmVxdWlyZXMgYW4gZXJyb3ItZnJlZSB3b3JrYm9vawIncGFja2FnZXMvc3RyZXNzLXRlYXIvdGVzdC9qdWRnZS50ZXN0LnRzAxAI7wFCyGp7K0e7gXoDr--zBAAMAAECAAAMAAACAAQAAAEAAQMBAQMCAQJnwqft pnpm exec vitest run 'packages/stress-tear/test/judge.test.ts' -t 'clean claim requires an error-free workbook$'`
- Judge — settled claim:
  `PBT_REPLAY=tpbt2_VFBCVAIA2nOT87k4SQsBAwEqc2V0dGxlZCBjbGFpbSByZXF1aXJlcyB0aGUgbGF0ZXN0IExpbmsgQ3V0AidwYWNrYWdlcy9zdHJlc3MtdGVhci90ZXN0L2p1ZGdlLnRlc3QudHMDEPx4sRUO9g0Pa_e5O9YM3X4EAAwAAQIAAAwAAAIABAAAAQABAwEBAwIBAs2sgRQ pnpm exec vitest run 'packages/stress-tear/test/judge.test.ts' -t 'settled claim requires the latest Link Cut$'`
- Judge — approval claim:
  `PBT_REPLAY=tpbt2_VFBCVAIAKgzt4pFUhusBAwEtYXBwcm92YWwgY2xhaW0gcmVxdWlyZXMgYW4gYWZmaXJtYXRpdmUgc2lnbmFsAidwYWNrYWdlcy9zdHJlc3MtdGVhci90ZXN0L2p1ZGdlLnRlc3QudHMDEGg32ifN2Xae4v5w2NqEoqYCAAwAAAIAAgAAAQABARCM4Rw pnpm exec vitest run 'packages/stress-tear/test/judge.test.ts' -t 'approval claim requires an affirmative signal$'`

No real bug in `main` was triggered by these bounded schedules. Tear's MBT
shrinking is bounded; the property tests use explicit small generators
(`seed: 58`, `maxRuns: 8`; SQLite `seed: 8137`, `maxRuns: 12`) and the MBT CI
step runs 8 trials per test so `abi-v1` stays fast. `effect` 4.1.0 is a private
dev dependency solely for Tear's optional Effect/NodeNext declaration surface.
