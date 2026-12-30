# @mayotray/rates

Experimental `mayotray.rates` primitive for effective-dated price lists,
bracket pricing and host-supplied tax tables. The zero-import Blood guest
selects rules and computes exact amounts. No callbacks, scripts, network
lookups or ambient clock participate.

## Worked example

```ts
import { createRates } from "@mayotray/rates";
import { loadRatesWasm } from "@mayotray/rates/node";

const kit = createRates({ wasm: loadRatesWasm() });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const { state } = kit.append({ ...kit.init({ ctx }), ctx, baseTx: "0", table: {
  id: "commercial", currency: "USD",
  rules: [{
    id: "usage", dimensions: { item: "storage" }, priority: 1, effectiveFromMs: "0",
    price: { mode: "graduated_tiers", tiers: [
      { upToQty: "100", unitRateMinor: "1000" },
      { upToQty: "500", unitRateMinor: "800" },
      { unitRateMinor: "600" },
    ] },
  }],
  taxRules: [
    { id: "region", jurisdiction: "state", dimensions: { zone: "east" },
      effectiveFromMs: "0", rateMicroBps: "82500", exemptCategories: ["relief"] },
    { id: "levy", jurisdiction: "county", dimensions: { zone: "east" },
      effectiveFromMs: "0", rateMicroBps: "10000", compoundOn: ["region"], taxableBaseCapMinor: "100000" },
  ],
} });
const terms = { state, tableId: "commercial", asOfMs: "500", currency: "USD",
  rounding: "half_even", taxRounding: "document_aggregate" } as const;
const line = { id: "a", dimensions: { item: "storage", zone: "east" }, discountMinor: "900" };
const quote = kit.evaluateQuote({ ...terms, lines: [{ ...line, qty: "5015", qtyScale: "10" }] });
const tax = kit.evaluateTax({ ...terms, lines: [{ ...line, baseMinor: "420900" }] });
```

The 501.5 units cost 100,000 + 320,000 + 900 minor units. After the
900 discount, the 8.25% regional tax is 34,650. The county's 1% applies
to 420,000 + 34,650 capped at 100,000, so both calls return `taxMinor`
`"35650"` and `totalMinor` `"455650"`. The quote records the selected
versions and each bracket slice in `lines[0].trace`; `trace.taxes` records
document tax amounts by rule. `jurisdictions` combines the rules by name.

## Selection and arithmetic

- `apply({state, baseTx, ctx, edits})` atomically appends one or more
  `{op:"append", table}` edits. `append` is shorthand for one edit. Supply
  only new versions in `rules` and `taxRules`; either list can be empty.
  Table IDs fix the three-uppercase-letter currency. A repeated version
  (same table, list, rule ID and `effectiveFromMs`) is refused. Catalog
  order is by table ID, then rule ID and numeric version start. `fork`
  resets tx and preserves every version. `transition` refuses replacement.
- At `asOfMs`, the latest start at or before the instant supersedes earlier
  versions of the same ID, even after its exclusive `effectiveToMs`. No
  resurrection. Retroactive inserts change only the relevant time interval
  in the new snapshot. Rule dimensions are exact string subsets of line
  dimensions. Most keys wins, then highest signed 32-bit `priority`.
  A top tie refuses the document with `AmbiguousRate`, never an ID fallback.
  Missing prices give `NoRate`. All matching active taxes stack.
- Timestamps, quantities, rates and money are canonical decimal i64 strings.
  Amounts and quantities are nonnegative, scales positive. `flat_unit`
  multiplies `qty` by `unitRateMinor` and divides by `qtyScale`.
  `upToQty` thresholds are increasing **whole units**, inclusive, with an
  open final tier. `graduated_tiers` prices successive slices; `cliff_tiers`
  uses the selected tier for all units. Slices use the input quantity scale
  and zero-based tier indices. `percent_bps` applies `rateBps / 10000` to
  `baseMinor`; `fixed_fee` charges `feeMinor` once per line. `min_max_clamp`
  bounds `baseMinor` and needs at least one of `minMinor` and `maxMinor`.
  These bounds may also accompany any other price. Round once per line
  before clamping, then deduct explicit `discountMinor` (at most subtotal).
  Tier savings are in the price, not counted again as a discount.
- Every evaluation explicitly selects `half_even`, `half_up`, `floor` or
  `ceil` and `per_line` or `document_aggregate`. Products use 128-bit wide
  integer arithmetic. Remainders are unsigned numerator residues before
  rounding. Overflow refuses the document. `rateMicroBps` uses denominator
  1,000,000 (`"83750"` = 8.375%). A category in `exemptCategories` matches
  the `taxCategory` dimension. A nonblank `exemptionCertRef` (or its alias
  `exemptionRef`, never both) exempts that line from all taxes.
- `compoundOn` names other tax rule IDs, not jurisdictions. Dependencies
  must be active and match that line; missing dependencies and cycles fail
  closed. The base is net subtotal plus the named **allocated** tax amounts,
  then capped per line by `taxableBaseCapMinor` if supplied. Aggregate mode
  rounds each rule's sum once and assigns residual cents in descending
  fractional remainder order, then ascending ASCII line ID. This preserves
  the document amount before dependent rules run. `evaluateTax` uses
  caller-provided `baseMinor` before discounts and does not select a price.

## Integration and bounds

Browsers and Workers can pass bytes or a compiled module to `createRates`.
The Node loader reads the same `./wasm/rates.wasm`. Use
`createDurableRates({wasm: compileBuild(bytes), store})` with `requireBuild`
in `store` for measured builds. The wrapper forwards host options including
archive and resolver; historical reads take `at`, detached `reexecute`
checks pinned slices. `toRows`/`fromRows` keep one sparse row per version.
Link change selectors in `mayotray.rates` are `table/T`, `rule/T/ID`,
`tax/T/ID`, `quote/T` and `taxTotal/T`. Publish exact totals as `i64Decimal`.
The offline CLI accepts those first three targets for trace and impact,
and `--query` with `op` `evaluateQuote` or `evaluateTax` for audit and preview.
`./tools.json` contains the five inspection verbs and both read descriptors.

Limits: 8 MiB ABI frames, 2 MiB snapshots, 64 tables, 64 edits and 4,096
combined Link selectors per batch,
1,024 price versions and 64 tax versions per table, 32 tiers, 64 compound
references and 64 exempt categories per rule, 1,024 lines with unique IDs,
8,192 price and 8,192 tax slices. IDs, jurisdictions and keys use 1–64 ASCII
letters, digits, `_`, `.` or `-`. Dimension and metadata maps have up to
16 entries. Values and category names allow 256 UTF-8 bytes, certificate
references 128 bytes. Domain limit refusals include `reason`, `observed`
and `limit`. `pnpm --filter @mayotray/rates bench` measures a warm 500-line
Wasm quote with three tax rules, including input/output buffers but excluding
JavaScript serialization.

Blood 0.0.26, source workspace `blood/mayotray_rates`. Installation syntax
for a distribution containing this package (not in the original tag):

```sh
blood pkg add --path blood/mayotray_rates --name mayotray.rates github:mayotray/mayotray@v0.2.0
```

## Trust Boundary

The engine checks selection, arithmetic and allocation against the supplied
tables. It does not determine nexus, statutory rates, source authenticity,
exemption validity or legal rounding policy. The host owns those decisions,
input completeness, authorization, trusted build and commit pins, durable
storage, external publication and transport. Use opaque certificate references,
not certificate contents.
