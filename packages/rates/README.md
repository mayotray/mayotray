# @mayotray/rates

Experimental `mayotray.rates` primitive for effective-dated price lists,
bracket pricing and host-supplied tax tables. The zero-import Blood guest
selects rules and computes exact amounts. No callbacks, scripts, network
lookups or ambient clock participate.

## Install

```sh
pnpm add @mayotray/rates
# or
npm install @mayotray/rates
```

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
      effectiveFromMs: "0", ratePpm: "82500", exemptCategories: ["relief"] },
    { id: "levy", jurisdiction: "county", dimensions: { zone: "east" },
      effectiveFromMs: "0", ratePpm: "10000", compoundOn: ["region"], taxableBaseCapMinor: "100000" },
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

## Gross prices and credits

`ratePpm` is an integer **parts-per-million** rate. `1000000` means 100%,
`500000` means 50%, `200000` means 20%, and `5000` means 0.5%. This replaces
the experimental `rateMicroBps` spelling without rescaling the numbers.
The old key is rejected, not silently converted. Price-side `rateBps` is
still in whole basis points (10000 = 100%).

```ts
const vat = kit.append({ ...kit.init({ ctx }), ctx, baseTx: "0", table: {
  id: "shelf", currency: "GBP", rules: [], taxRules: [
    { id: "vat", jurisdiction: "GB", dimensions: {}, effectiveFromMs: "0", ratePpm: "200000" },
  ],
} });
const receipt = (baseMinor: string) => kit.evaluateTax({
  state: vat.state, tableId: "shelf", currency: "GBP", asOfMs: "0",
  rounding: "half_up", taxRounding: "per_line", taxInclusive: true,
  lines: [{ id: "a", dimensions: {}, baseMinor }],
});
const sale = receipt("999");    // netMinor "832", taxMinor "167", totalMinor "999"
const credit = receipt("-999"); // netMinor "-832", taxMinor "-167", totalMinor "-999"
```

Both `evaluateQuote` and `evaluateTax` default to tax-exclusive pricing.
With `taxInclusive: true`, the price or supplied base **after discount** is
gross. Each applicable parallel tax is `gross × ratePpm / (1000000 + sum
of applicable nonexempt rates)`. Round the tax, not an intermediate net.
For 9.99 at 20%, `half_even` gives 1.66 and `half_up` gives 1.67. The
returned `netMinor` is `totalMinor - taxMinor`; `subtotalMinor` is net
plus the signed discount, so `subtotalMinor - discountMinor + taxMinor`
still equals `totalMinor` per line and document. The price trace retains
the original gross calculation. The tax trace shows the resulting net
taxable base and the exact extraction denominator. The rule summary uses
a common denominator when different lines have different tax stacks.
Unrepresentable common denominators refuse with `Overflow`. Inclusive
pricing refuses active taxable compound or bounded rules (`InvalidRule`)
and independent rounding that would push tax past gross (`InvalidLine`).

For a full credit, keep the same versions, rounding policies and line IDs;
negate quantities, bases and discounts. Rounding, tiers, clamps and bands
operate on magnitudes, then restore the sign, including `floor` and `ceil`.
An amount-based price is a credit if either the quantity or base is negative.
In a mixed document, round each rule's **signed sum**. A partial credit is
a new calculation: preserve the original allocated cents for an exact
reversal of an individual line. For a marginal tier return, compare the
two full quantities instead of repricing just the units returned.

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
  dimensions. `selectionPrecedence` defaults to `specificity_first` (most
  keys, then highest signed 32-bit `priority`). Set `priority_first` to let
  a high-priority customer contract beat a more specific list price.
  Set the table default when creating it; later appends may omit or repeat
  it but cannot change it. `evaluateQuote` may override it for a single read.
  A top tie refuses the document with `AmbiguousRate`, never an ID fallback.
  Missing prices give `NoRate`. All matching active taxes stack.
- Timestamps, quantities, rates and money are canonical decimal i64 strings.
  Line amounts and quantities are signed, rule amounts nonnegative, scales positive. `flat_unit`
  multiplies `qty` by `unitRateMinor` and divides by `qtyScale`.
  `upToQty` thresholds are increasing **whole units**, inclusive, with an
  open final tier. `graduated_tiers` prices successive slices; `cliff_tiers`
  uses the selected tier for all units. Slices use the input quantity scale
  and zero-based tier indices. `percent_bps` applies `rateBps / 10000` to
  `baseMinor`; `fixed_fee` charges `feeMinor` once per line. `min_max_clamp`
  bounds `baseMinor` and needs at least one of `minMinor` and `maxMinor`.
  These bounds may also accompany any other price. Round once per line
  before clamping, then deduct `discountMinor` (same sign as the price,
  at most its magnitude).
  Tier savings are in the price, not counted again as a discount.
- Every evaluation explicitly selects `half_even`, `half_up`, `floor` or
  `ceil` and `per_line` or `document_aggregate`. Products use 128-bit wide
  integer arithmetic. Remainders are signed numerator residues before
  rounding. Overflow, including an unrepresentable i64 magnitude, refuses
  the document. A category in `exemptCategories` matches
  the `taxCategory` dimension. A nonblank `exemptionCertRef` (or its alias
  `exemptionRef`, never both) exempts that line from all taxes.
- `compoundOn` names other tax rule IDs, not jurisdictions. Dependencies
  must be active throughout the dependent version's window. Append and
  validate check starts and exclusive ends for gaps and cycles. Dimensions
  must also match each assessed line. The base is discounted subtotal plus
  the named **allocated** tax amounts. Aggregate mode rounds each rule's
  sum once and assigns residual cents to the largest fractional remainders
  in the residual's direction, then ascending ASCII line ID. This preserves
  the document amount before dependent rules run. `evaluateTax` uses
  caller-provided `baseMinor` before discounts and does not select a price.
- `taxableBaseCapMinor` and `taxableBaseFloorMinor` define a band:
  `max(0, min(abs(base), cap) - floor)`, with the original sign restored.
  `taxableBaseCapScope` defaults to `line`. `unit` multiplies both bounds
  by `abs(qty) / qtyScale` and requires a positive whole number of items.
  `evaluateTax` accepts `qty` with optional `qtyScale` (default 1).
  Three identical items at 800000 each with a 500000 unit cap and
  `ratePpm: "15000"` yield a base of 1500000 and tax of 22500. A 160000
  floor and 320000 cap at 27500 ppm yield 4400 tax on a 500000 article.
  Supply separate lines for items with unequal taxable amounts.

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

The SDK freezes newly returned snapshots and projects the chosen table
for subsequent evaluations on that client. Detached snapshots still travel
as a full request. Reads check the catalog header, ordering, selected table
and active dependencies; use `validate` for a full imported catalog and
all historical windows. The SDK reserves trace space before running the
guest. It does not cache prices or totals.

Limits: 8 MiB ABI frames, 2 MiB snapshots, 64 tables, 64 edits and 4,096
combined Link selectors per batch,
4,096 price versions and 512 tax versions per table, 32 tiers, 64 compound
references and 64 exempt categories per rule, 4,096 lines with unique IDs,
24,576 price and 24,576 tax slices. The frame cap applies independently;
never chunk a document to emulate aggregate rounding.
IDs, jurisdictions and keys use 1–64 ASCII
letters, digits, `_`, `.` or `-`. Dimension and metadata maps have up to
16 entries. Values and category names allow 256 UTF-8 bytes, certificate
references 128 bytes. Domain limit refusals include `reason`, `observed`
and `limit`. `RatesError.details` includes `tableId`, `ruleId` and `lineId`
where available. A missing dependency includes `dependencyId` and, for
an uncovered window, the first failing `asOfMs` boundary.
`pnpm --filter @mayotray/rates bench` measures a warm 500-line
Wasm quote with three tax rules, including input/output buffers but excluding
JavaScript serialization.

Blood 0.0.28, source workspace `blood/mayotray_rates`. Installation syntax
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
