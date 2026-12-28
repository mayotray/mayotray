# Independent M5 fixtures — Tiers 0–3

Run the frozen-data and comparator controls without a sheet implementation or a Rust checkout:

```sh
pnpm vitest run packages/sheet/test/m5/controls.test.ts
```

This freezes the four tiers for the v1 gate, not full M5 or Excel conformance. No candidate, production dispatch table, graph or diff is used to construct expected answers. Once the native peers and packaged Wasm are built, run `pnpm vitest run packages/sheet/test/m5/gate.test.ts`. Both targets run **9,372 transaction prefixes each**: 1,997 at T0, 2,235 at T1, 2,439 at T2 and 2,701 at T3. Tier 3 histories are appended; controls also pin the earlier Tier 0–2 fixture bytes. Only the wire engine ID was changed when migrating those fixtures to the `mayotray.*` namespace.

## Fixture format

`catalog.jsonl` contains one `{name,minTier}` per line; `minTier` is a zero-based tier index. Every other file contains one workbook history per line. Select `tier === installedTier` for explicit tier histories, and `minTier <= installedTier` for shared histories. Tier labels in typed refusal details use the published tier names, e.g. `tier1_table`.

1. Send `initial.request` to the candidate and compare its response to `initial.resp`.
2. For each prefix, send its `request` with the **candidate's** last successful snapshot as `state`. Do not inject oracle state. Use the frozen `baseTx`, context and ordered edits without adjustment. Keep the last successful snapshot on refusal.
3. Collect the prefix `resp`, the current `headTx` (from the retained candidate state or a `validate` reply), and the full `integrity` response for that state. Return `{id,initial,prefixes}` as observations in fixture order to `compareSuite` with target `"wasm"` or `"native"`. Both the depth and registration histories intentionally place a valid edit after refusal, so a consumed transaction cannot hide behind a correctly shaped refusal.

The comparator accepts decoded v1 JSON; the transport must separately reject duplicate keys, malformed UTF-8, traps, etc. Object key insertion order is not semantic here, but array order and membership are: no sorting, padding, deduplication, numeric conversion, or omission of blank cells. Numbers are exact lowercase binary64 bit strings, including signed zero. A typed formula error is a successful response containing an error value, not a refusal.

| File | Coverage |
| --- | --- |
| `catalog` | 497 names; cumulative 6 / 48 / 105 / 497 |
| `wasm-corpus` | 41 / 45 / 46 / 56 upstream case labels in 27 / 30 / 31 / 40 histories (43 / 47 / 48 / 58 transaction prefixes, including the refused depth batch); T3 adds clock, named zones, platform, math, dynamic loops and live draws |
| `registration` | 497 histories per tier, each with setup, test call, and follow-up; 6 / 48 / 105 / 497 enabled, 491 / 449 / 392 / 0 expected middle-batch refusals |
| `refinement` | 64 histories per tier from Rust proptest at seed `49158621578` XOR tier, with the source tuple on each row; 35 / 27 / 28 / 0 middle-batch refusals |
| `cycles` | 52 histories / 85 prefixes, including M9 F2, rings up to 1,024 members, INDIRECT/OFFSET retargeting, metadata reads, selector loops and keyed entropy |
| `cycle-graphs` | 64 graph samples × 4 variants (IF/SUM, IFERROR, LET/NPV, ISERROR) × 3 switch states (No → Yes → No) |
| `cancellation` | 23 exact M9 §8 and signed-zero witnesses; no alternative answer or epsilon |
| `depth` | 7 histories / 17 prefixes: five 64/65 forms, quoted syntax, 96 flat arguments |
| `acyclic` | 18 / 44 / 48 / 48 cumulative prefixes: all 30 upstream prefixes (3,013 typed cells), including XIRR, 36-payment amortization, both spill-diamond tab orders and six 140-link DAGs, plus 18 T0 adaptations |
| `admission` | 8 / 11 / 18 / 19 prefixes for lexical precedence, rollback, unknown and syntax errors, sparse no-ops, spill blocking, grouped references, signed entry, local bindings, workbook-scoped names and T3 date/time calculations. T3 has no capability exclusions. |

## Target-specific values

Format 2 stores the complete Wasm observation in `prefix.expected`. Native uses `prefix.nativeExpected` if present, otherwise the same `expected`. The sole override is `INFO("system")`: both targets must return the Wasm oracle's `browser` in the three T3 observations below, including the corresponding diff values. The mixed `wasm` frame retains its separate numeric pins. Neither target accepts the other's bits as an alternate result. The gate checks exact decoded responses and byte parity on all matching frames, including validation and integrity after a divergent apply. The raw fixtures contain **25 T2 and 28 T3** target-specific apply frames; after unifying INFO, **25 T2 and 26 T3** remain distinct and all other 31,352 frames must be byte-identical across targets.

| Scope | Differences (transaction numbers are 1-based) |
| --- | --- |
| `registration/2` and `registration/3` | E12 at tx 2 and 3 for CUMIPMT, CUMPRINC, FV, IPMT, ODDFYIELD, PMT, PPMT, PV, YIELD; XIRR at tx 3 only |
| `registration/3` | E12 at tx 2 and 3 for COS, COT and INFO (`browser` on Wasm, `linux` on native) |
| `wasm` | A1 INFO, A3 EXP(1)×PI(), A6 T.INV |
| `refinement/2` | ODDFYIELD (sample 44, E35) and YIELD (sample 62, E31) at tx 2 and 3 |
| `finance` and `controls` | XIRR at A6 and A2 respectively: Wasm `3fc39ca6daf49579`, Linux native `3fc39ca6daf49578` |
| `finance` | RATE at A7: Wasm `3f7953c754e246d2`, Linux native `3f7953c754e242fe` |

The controls pin every raw fixture difference above, including the corresponding diff entries. They reject swapped targets, one-ULP changes and any unlisted difference. The amortization schedule is identical across targets.

## Reproducible extraction

Use x86-64 Linux, Python 3.12.3, Node 24.22.3 (ICU 78.3 / tz 2026e), and Rust/Cargo 1.99.0. Install the `wasm32-unknown-unknown` Rust target and put `wasm-bindgen` 0.2.129 on `PATH`; the referee's `scripts/install-m5-wasm-tools.sh` publishes the archive checksums. Binaryen, Bun and workerd are not used for extraction.

```sh
ref="$HOME/.cache/mayotray/ref-chiselkit-sheet"
git init "$ref"
git -C "$ref" fetch --depth=1 https://github.com/IntentionalitySoftware/chiselkit-sheet.git \
  d82a8a791e327e404055edc72307a8a3f981c4e6
git -C "$ref" checkout --detach FETCH_HEAD
rustup target add wasm32-unknown-unknown
python3 -B packages/sheet/test/m5/extract.py --ref "$ref" --check
```

Omit `--check` only when intentionally updating the frozen data. The script verifies the 1,068-file IronCalc inventory (not just the listed files' digests), checks the source revision, and builds both release referees from a disposable `git archive` of that revision. The checkout and vendored engine stay untouched. Both scratch runners gain output fields for committed spill extents and child links. The Wasm runner also accepts the same workbook name definitions as `m5-referee oracle` and has a raw mode for cancellation controls. Removing the extra observations reproduces the upstream digest of all 38 pristine Wasm responses.

The snapshot records actual tab order and sparse, typed bits; raw inputs come from the accepted edit stream, not from the referee's formula reformatter. Authored blanks and occupied spill children are preserved. Successful singleton arrays are separately identified in the two spill-DAG histories and the M9 1×1 witness: pristine's storage uses the same `(1,1)` extent for scalar fallback and successful singleton arrays.

The upstream catalog and proptest samples come from `m5-referee`, not `tiers.toml`. Tier 2 adds 55 names in the Financial section plus `LET` and `LAMBDA`. Tier 3 adds the remaining 392 names. Registration and generated histories use upstream `tiers.scenario`. Forced registration sets A1 to −90, A2 to 35 then 36 and probes E12. It uses `tiers.ARGS`, `MUNIT(3)` or a single A1 argument; the three random functions sit in untaken branches here. All 497 T3 probes commit, including 255 typed errors (often arity errors). This tests registration and exact responses, not every function's valid argument combinations. Both pristine targets also run `TYPE(expression)` probes to identify successful singleton arrays without treating scalar fallbacks as spills.

Exclusions are contract rulings using the independent minimum tier; both referees replay without the rejected batch. Named histories exercise the `Payout`, `IncByOne` and `Budget` examples from `tiers.schema_admission`.

Three T3-only admission histories exercise all 16 nonvolatile date/time additions with valid arguments. They cover leap-day `DATEVALUE`, month and day counts, ISO week boundaries, all five `YEARFRAC` bases, `TIME` rollover and AM/PM `TIMEVALUE`. The work calendar moves a holiday outside the interval and checks all six dependent results, including reverse counts and numeric and text weekend masks. Both targets produce the same exact bits at all six prefixes.

`clockMs` and `seed` are decimal strings in the wire fixtures. For named `NOW`/`TODAY` calls the pinned Node ICU oracle governs **both** targets, as in `tiers.py`, rather than native chrono-tz. This matters for mixed-case Chicago, Vancouver winter midnight and New York after the 2100 spring transition. Other native results come from the native referee. Live `RAND`, `RANDBETWEEN` and `RANDARRAY` use the independent M5 `rules.draw` keyed by seed, successful transaction, sheet ID, row, column and draw index. Only the pristine requests substitute draw operands: both referees compute the resulting expressions and spills. The gate sends the untouched random formulas. The M5 entropy histories also check those results against the M3 cut copy, including sibling insertion, seed changes and a rejected batch that must not consume a transaction key.

Native M3 pristine and the pinned M5 cycle referee produce separate static SCC and executed-member cut truths. Both release referees independently verify all 768 generated cut snapshots, but the gate sends the original formulas. The Wasm-only cycle specials use their explicit M9 §7 rulings. Cancellation comes from the pristine register with the M9 §8 assertions; the raw/no-rule run checks whether each rule fires. Tier 0 DAGs expand `ABS(ref)` to an `IF` over the same dependency. The exhaustive timezone sweep, XLSX, promotion, the deep campaign and the upstream private ABI are outside this freeze.

Diffs are independently derived from the accepted edits and the union of adjacent typed snapshots. Each distinct set address appears exactly once in `changedInputs` even on a no-op; only untargeted addresses with changed values appear in `recomputedDependents`. FNV-1a-64 hashes the final verbatim `=`-prefixed UTF-8 input. These expectations never consume a candidate diff, graph, or visit list.

See `pins.json` for exact fixture digests and [NOTICE](NOTICE.md) for attribution.
