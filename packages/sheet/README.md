# @mayotray/sheet

**Role:** Sheet is a spreadsheet calculation primitive (`kind: "primitive"`
in the MIT npm package manifest). XLSX is a separate format codec, not a
calculation tier or a composed application.

The browser-clean root takes preloaded Wasm bytes or a `WebAssembly.Module`.
In a browser build, fetch the full engine (`tier3_full`) from `sheetWasmUrl`:

```ts
import { createSheetKit, sheetWasmUrl } from "@mayotray/sheet";

if (!sheetWasmUrl) throw new Error("Pass Sheet Wasm bytes explicitly in this runtime");
const response = await fetch(sheetWasmUrl);
if (!response.ok) throw new Error(`Sheet Wasm fetch failed: ${response.status}`);
const kit = createSheetKit(await response.arrayBuffer());
```

For a smaller engine, use `sheetCalcWasmUrl` (`tier0_calc`),
`sheetTableWasmUrl` (`tier1_table`), or `sheetFinanceWasmUrl` (`tier2_finance`).
`sheetFullWasmUrl` is the same URL as `sheetWasmUrl`. If your bundler leaves
`new URL(...)` unchanged, serve the selected asset at `wasm/<tier>.wasm` relative
to the emitted JavaScript, or serve `@mayotray/sheet/wasm/<tier>.wasm` at a URL
your app supplies. No lower-tier modules or host imports are needed. In Node
or Bun, the separate `/node` entrypoint reads the installed binary.

## Install

```sh
pnpm add @mayotray/sheet
# or
npm install @mayotray/sheet
```

## Session setup

Use `createSheet({ wasm })` for a stateless kit. It aliases `createSheetKit`.
Use `session.open("accounts", createDurableSheet, { wasm })` for a workbook on a Host session.
The direct equivalent is `createDurableSheet({ wasm, store: session.store("accounts") })`.
Use `snapshot()` for the whole workbook and `read(range)` for cells.
`createWorkbook` continues to support standalone use with local defaults.

## Calculate a workbook

```ts
import { createWorkbook } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const book = createWorkbook({ module: loadSheetWasm("tier0_calc"), sampleContext: () => ctx });
await book.create({ requestId: "create" });
await book.apply({
  requestId: "calculate", baseTx: "0", edits: [
    { op: "set", sheetId: 1, row: 1, col: 1, input: "2" },
    { op: "set", sheetId: 1, row: 1, col: 2, input: "=A1*2" },
  ],
});
console.log((await book.read({ sheetId: 1, row: 1, col: 2, height: 1, width: 1 })).rows);
// [[["number", "4010000000000000"]]] (IEEE-754 bits for 4)
const { state: snapshot } = await book.snapshot();
```

Use `createSheetKit(bytesOrModule)` instead for stateless operations over
caller-owned snapshots. `createWorkbook` defaults to in-memory storage and a
permissive local policy; supply production storage and authorization explicitly.

`await book.formulaGraph({ at: snapshot.tx })` reads one revision and returns
`{ edges, uncertain, incomplete, cycles }`. Use `kit.formulaGraph({ state: snapshot })`
for a detached snapshot. All tiers use the engine’s compiled references and
sheet-scoped names, without recalculation. Each edge pairs an `output` address
with an `input` address or inclusive rectangle (`sheetId, r1, c1, r2, c2`).
Spill cells point to their anchor. The graph retains cyclic edges; `cycles`
contains the same static groups as `integrity`, including dormant branches.

`uncertain` lists outputs with computed references, local bindings or volatile
calls, including through names. Known inputs remain in `edges` even when
`INDIRECT`, `OFFSET`, `LET` or `LAMBDA` prevents a static guarantee. If graph
work exceeds the cycle analysis limit or 32,768 formula, spill and reference
occurrences combined, `incomplete` is true and no partial edge list is returned.
Do not infer independence from an incomplete graph or an uncertain output.

### Findings at a revision

```ts
const report = await book.findings({ at: snapshot.tx });
// Equivalent detached read: book.kit.findings({ state: snapshot })
if (report.coverage.kind !== "complete") throw new Error(report.coverage.reason);
for (const { subject, code, root } of report.findings) console.log(subject, code, root);
```

All four tiers implement the read-only `findings` request. It returns a
version 1 `FindingsReport` from `@mayotray/host`, not the CLI audit item shape.
It re-evaluates with the snapshot's own `ctx` and `calcTx`, never advancing
the revision. Findings identify cells without including formulas or text.

- `Cycle` describes a static component, even in a dormant branch. Its root
  is the numerically first `(sheetId, row, col)` member. Realized errors
  have their own codes, including literal `#CIRC!` and downstream errors.
  `parents` holds direct cause keys; `root` points to the originating key.
  For `A6 = 1/0`, `A7 = A6`, `A8 = A7`, A8 points to A7 and back to A6.
  Provenance follows forwarded values, not every potential dependency:
  functions that produce a fresh error can start a new chain.
- `FormulaReadsEmpty` warns once per formula and distinct blank input.
  A single cell is identified in `evidence`. A multi-cell range gives one
  warning with the range and its `blankCells` count, however sparse it is.
  Untaken branches, `ISBLANK` probes, holes skipped by aggregates, and
  blanks inside lookup, criteria, database and `SUMPRODUCT` ranges don't count.
  `NumericText` warns about literal text matching the decimal lexer,
  including leading zeroes, signs and exponents. It can be intentional.

At most 1,024 findings are returned. A count or analysis work limit sets
`coverage.kind` to `truncated` with a reason and bound. If stored values
disagree with recalculation, coverage is `incomplete`: stored errors remain
visible but the engine does not attribute them to an unverified execution.
`kit.auditSummary({ state })` is the bounded, read-only calculation used by the
CLI's Sheet audit. It ignores cached values when reporting errors, includes
static cycle groups, and returns a cell count and only the affected cells
rather than a new snapshot or diff. A `null` result means the input or
recalculated snapshot needs the full `transition` and `integrity` path, not a
clean audit. Unlike `findings`, this summary does not report warnings.

Never treat partial coverage as a clean result. `integrity`, `formulaGraph`
and the CLI `audit` report retain their existing shapes.

## Import and export XLSX

`@mayotray/sheet/xlsx` has no filesystem, network or platform-specific
dependencies. Pass `createXlsxCodec` the compiled
`@mayotray/sheet/wasm/sheet_xlsx.wasm` asset, or compile bytes your application
loads from `xlsxWasmUrl`. In Node or Bun:

```ts
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";

const codec = createXlsxCodec(new WebAssembly.Module(loadXlsxWasm()));
const xlsx = codec.export(snapshot);
const { snapshot: imported, losses } = codec.import({ bytes: xlsx, ctx: snapshot.ctx, partial: true });
```

Import returns a detached snapshot and never commits or recalculates. Both
`<f>SUM(A1:A5)</f>` and `<f>=SUM(A1:A5)</f>` become `=SUM(A1:A5)`.
Shared formulas expand into ordinary formulas on import. Each worksheet
has its own `si` indexes. Only explicit followers inside the master's `ref`
are filled, even if the XML lists them first. For example, copying `=$A2*B$1`
from B2 to C3 gives `=$A3*C$1`. A reference or range shifted past the grid
becomes `#REF!`. Export writes the expanded formulas individually.

Export stores functions newer than the original file format under the names
Excel uses: `TEXTJOIN(` becomes `_xlfn.TEXTJOIN(`, `SORT(` becomes
`_xlfn._xlws.SORT(`, and names bound by `LET` or `LAMBDA` gain `_xlpm.`.
Import restores the formula as typed. If another application saves the file
first, formulas return under the stored names. Sheet calculates those the same
way, except a `LAMBDA` with an optional `[name]` parameter, which gives `#NAME?`.
Prefixes count toward the 131,072-byte formula limit.

Functions in Microsoft's [XLSX function table](https://learn.microsoft.com/en-us/openspecs/office_standards/ms-xlsx/5d1b6d44-6fc1-4ecd-8fef-0b27406cc2bf)
use the names listed there. LibreOffice 24.2 and 26.2 calculate `IMCOSH`, `IMCOT`,
`IMCSC`, `IMCSCH`, `IMSEC`, `IMSECH`, `IMSINH` and `IMTAN` only without the listed
prefix, so exported formulas that use them show `#NAME?` there after
recalculation. Functions LibreOffice does not have show an error too.
Exports have not been tested in Excel.

Two forms are still written as typed: a single-cell formula that needs array
evaluation, such as `=SUM(A1:A3*B1:B3)`, has no array marker, and `A1#` keeps its
`#`. LibreOffice shows an error for both when it recalculates.

By default import refuses a missing or stale formula or array result cache
(`XlsxRefusal` with code `StaleFormulaCache`). With `{ partial: true }`, it
retains the formula or spill cell with a blank cache, reports its address in
`staleFormulaCells`, and returns a loss
with `code`, `location` (`sheet:<id>/R<row>C<col>`, one-based), and `detail`.
Use `kit.transition({ state, baseTx: state.tx, ctx, target: imported })` to
recalculate the imported sources rather than relying on cached values.
If you edit the imported snapshot directly, `kit.apply` recalculates the whole
workbook when `calcTx` is `"0"` or any formula or spill cell lacks a cached result.
Malformed archives, invalid shared groups (including a missing or duplicate
master, a master outside the top-left corner, or a follower outside `ref`),
resource-limit failures and unsupported constructs such as the 1904 date
system are never salvaged. Workbook presentation and embedded artifacts are outside
this calculation snapshot projection, while cell number formats (`styles.xml`
built-in formats with known IDs and defined custom `numFmt` entries) and
worksheet-scoped defined names (`localSheetId`) round-trip cleanly. A cell
using an unknown number format ID refuses strict import (`UnknownNumberFormat`);
partial import uses General and reports a loss at that cell. The guest does not expose an inventory
of ignored presentation parts to the SDK, so `losses`
cannot report them. This boundary is not a lossless workbook archive.

The existing `export(snapshot)` returns an `ArrayBuffer`;
`export(snapshot, {})` or `export(snapshot, { partial: true })` returns
`{ bytes, losses }`. Strict export refuses a blank formula or spill cache.
Partial export omits the missing cache from the file and reports the affected
addresses; strict re-import still refuses it. Explicit cached empty strings
are values and round-trip without losses. A clean
`import(bytes, ctx)` retains its original return shape. Both
`import({ bytes, ctx, partial? })` and `import(bytes, ctx, { partial? })`
return structured `losses` and default to strict mode.

`@mayotray/sheet/xlsx/tools.json` describes the boundary for hosts. Resolve
artifact and history references in the host, use the codec methods above, and
page only the reported losses. Keep raw XLSX bytes out of native history.

## Calculation tiers

| Module | Cumulative function names |
| --- | ---: |
| `tier0_calc` | 6 |
| `tier1_table` | 48 |
| `tier2_finance` | 105 |
| `tier3_full` | 497 |

The [independent catalog](https://github.com/mayotray/mayotray/blob/main/packages/sheet/test/m5/fixtures/catalog.jsonl) gives the minimum
tier for each spelling. Tier 3 adds 392 names: 16 date/time, 5 clock and
random, 31 text, 69 math/trig, 54 engineering, 60 statistical, 70 distribution,
14 matrix/regression, 12 database, 17 array/lookup, 13 logical/lambda and 31
information/reference functions. These groups follow the Blood dispatch
modules; compatibility aliases count as separate names.

`apply` admits edits in order, including overwritten inputs, then recalculates
the final sources once. Existing spill anchors take priority over new ones;
new competing anchors follow edit order, including when the same batch moves
them. If a spill's size depends on its own area, so that no layout settles,
its anchor shows `#CIRC!`, or `#SPILL!` when another spill holds that area.
The rest of the batch still commits. Within a pass, resolved ranges,
single-criterion masks, exact-match indexes and grouped criteria totals share
a bounded scratch budget. Large repeated table references borrow the cached
range. An exact lookup pays for building its index once, then for each probe
and result, not for rereading the table. Array limits still apply. Uncached
scans remain bounded, and spill-layout retries and new calculations start
with empty caches.
To compare two builds, run `node packages/sheet/scripts/lookup-bench.mjs
before/tier3_full.wasm after/tier3_full.wasm` from the repository root.
It checks byte-identical replies and stable memory after warmup, then
reports median time for a 1,000-row recalculation and peak 64 KiB pages.

A defined name binds when you define it. `init` and `defineName` store an
unqualified reference with its tab: the name's `scope`, or the first tab at
that moment for a workbook name. Defining `Rate` as `=$B$1` stores
`=Sheet1!$B$1`, so `=Rate` reads the same cell from every tab, and inserts or
tab moves don't change which cell that is. Write `=Two!$B$1` to bind to another
tab. Text passed to `INDIRECT` is not bound. Names in snapshots written by
earlier versions, or imported without a tab, are read relative to the cell using
them until you define them again.

Inserting rows or columns keeps the end of a range at the last row or column:
`A2:A1048576` stays open-ended. Only a start pushed off the grid becomes `#REF!`.

Grouped static references such as `SUM((A1:A2,A4:A5))` retain area order
and count overlaps. They work in `SUM`, `AVERAGE`, `MIN`, `MAX`, `COUNT`,
`COUNTA`, `AREAS` and `ISREF`, not as general multi-area arrays.

**Use the packaged Wasm as the canonical Brain revision writer.** The native
peer is a test referee, not an interchangeable writer. Native and Wasm keep
their respective IronCalc rounding (including the two power paths in
`fn/power.blood`), but `INFO("system")` always returns `browser`. Snapshot validation
does not establish evaluator provenance. The [M5 gate](https://github.com/mayotray/mayotray/blob/main/packages/sheet/test/m5/README.md)
pins every observed target difference, not an epsilon or a choice of answers.

To promote, reopen the same storage and document with a higher-tier module.
Opening and reading do not migrate or recalculate history. After a
`CapabilityNotInstalled` refusal, retry the unchanged command, including its
request ID and base transaction. The first successful higher-tier edit writes
the new revision. Earlier snapshots and receipts remain unchanged.

For strict replay, pass `module: compileBuild(bytes)` from `@mayotray/host`
and `requireBuild: true` to `createWorkbook`. Use `workbook.reexecute(slice,
{ start, end })` with trusted pins to replay using the workbook's journal kit.
Pass `resolveKit` when replay spans builds, and `archive` to configure
`seal()` and `compact()`.

## Clock and randomness

The default host samples UTC, an integer millisecond clock and a seed. A caller
can pass an explicit `ctx` or install `sampleContext`. Tier 3 additionally
accepts named zones and fixed offsets with `tzVersion` of `2026e` or `2026f`.
Both labels use the embedded 2026e rules reported by `info()`. `NOW()` and
`TODAY()` use the context zone unless given a zone argument. The module embeds
deduplicated [TZif data](https://github.com/mayotray/mayotray/blob/main/blood/mayotray_sheet/zone-data/README.md) and
resolves offsets through the public `mayotray.calendar` API. Unknown context zones
refuse the transaction; unknown formula zones produce `#VALUE!` in the cell.
The XLSX and CSV codecs accept every zone that Tier 3 does.
Random draws depend on seed, calculation transaction, stable cell address and
draw ordinal. They are for workbook replay, not security.

## Install the Blood libraries

In a Blood 0.0.30 project, add Sheet for calculation and the optional XLSX
library when calling its codec. These source packages do not install the npm
Wasm assets.

```sh
blood pkg add --path blood/mayotray_sheet --name mayotray.sheet github:mayotray/mayotray@v0.3.0
blood pkg add --path blood/mayotray_sheet_xlsx --name mayotray.sheet.xlsx github:mayotray/mayotray@v0.3.0
blood pkg fetch && blood check
```

## Trust Boundary

Sheet computes supported formulas against an explicit snapshot and context.
XLSX converts the supported workbook data; imported cached values are not
evidence that formulas were recalculated or that the file is trustworthy. The
host owns trusted build and commit pins, authenticated authorization, durable
storage and transport, including which exports may be distributed.

## Verification

Run from the repository root after `pnpm install --frozen-lockfile`:

```sh
pnpm build && pnpm typecheck && pnpm test
node packages/sheet/scripts/check-zones.mjs
```

The build checks imports, exports, raw bytes and Brotli q11 (lgwin 24) bytes
for each release `--opt z` artifact. The separate zone check compares 637
spellings at ten instants against Node 24.22.3's pinned ICU. To compare
canonical response bytes for all four packaged engines, including durable
retries and the complete frozen M5 suite:

```sh
tmp=$(mktemp -d)
mkdir "$tmp/sdk"
pnpm -C packages/host pack --pack-destination "$tmp/sdk"
pnpm -C packages/sheet pack --pack-destination "$tmp/sdk"
(cd "$tmp/sdk" && npm install --offline --ignore-scripts --no-fund --no-audit ./*.tgz)
npm install --prefix "$tmp/runtimes" --ignore-scripts --no-fund --no-audit \
  @cloudflare/workerd-linux-64@1.20261223.1 @oven/bun-linux-x64@1.4.4
node packages/sheet/scripts/tier3-parity.mjs "$tmp/sdk" "$tmp/runtimes"
```

The frozen suite measures parity on those histories, not unrestricted Excel
compatibility. Some registration probes intentionally have invalid arity.
IronCalc's four `FORECAST.ETS` spellings return `#N/IMPL!`. The bounded
regex implementation does not cover every native Unicode property or set
operation. Extreme distribution tails and large shape parameters use
approximations. The sparse schema carries cell number formats (`setFormat`),
Excel en-US `display` rendering on `read`, structural row/column/tab edits
(`insertRows`, `deleteRows`, `insertColumns`, `deleteColumns`, `renameSheet`,
`deleteSheet`, `moveSheet`), and workbook- and worksheet-scoped defined names
(`defineName`, `deleteName`) within the 4 MiB canonical snapshot budget; it does
not carry row visibility, fonts, colors, charts, or pivot tables, and large
materialized arrays and costly calculations are subject to the engine's work
and element limits.

## Import and export CSV

Use the optional `@mayotray/sheet/csv` codec for a single sheet. The browser
entrypoint accepts preloaded Wasm; Node and Bun can load the packaged asset:

```ts
import { createSheetCsvCodec } from "@mayotray/sheet/csv";
import { loadSheetCsvWasm } from "@mayotray/sheet/csv/node";

const csv = createSheetCsvCodec({ wasm: loadSheetCsvWasm() });
const { snapshot: orders } = csv.import("id,item\r\n001,Tea\r\n", { sheetName: "Orders" });
const { bytes, losses } = csv.export(orders, { sheetName: "Orders", delimiter: ";" });
```

Import keeps the first record as row 1, not column metadata. Nonempty fields
become literal text, including `001`, `TRUE`, `=1/0` and `#DIV/0!`. Empty
fields are sparse blanks; when trailing blank rows or columns would otherwise
disappear, one empty text cell records the bottom-right corner. The detached
snapshot starts at transaction `0`, with one tab (`Sheet1` by default).
Pass `ctx` to pin a Sheet context. Export selects the first tab by default or
an exact `sheetName`, and writes the rectangle from A1 through the last used
row and column. Numbers and booleans become decimal text and `TRUE`/`FALSE`;
CSV carries no type tags. The grid is bounded to 10,000 rows, 256 columns and
32,768 fields, subject to the 1 MiB CSV and 4 MiB native snapshot limits.
Export checks up to 256 tabs and limits defined-name expansion work to 16 MiB
(total name and definition bytes times the number of definitions and formulas).

For inspection, `csv.scan(bytes, { offset: 100, limit: 10 })` validates every
record but retains only the requested rows, returning `header`, `rows`,
`width`, `total` and `losses`. The zero-based offset excludes an optional
header (`header: true`); limit is 0–256 (default 50). Scan is not subject to
the native snapshot or 32,768-field materialization limit. All operations
cap a decoded field at 32,767 UTF-8 bytes. The default delimiter is comma;
semicolon and tab are also supported. Export uses CRLF.

**CSV trust boundary.** Strict export refuses formulas, tagged errors,
spills, defined names and additional sheets. With `{ partial: true }`, inspect
`losses` before sharing: `FormulaCache` uses a stored result without running
or verifying the formula, `CellError` blanks the field and records the error
code, `Spill` flattens an array, and `DefinedName` and `OmittedSheet` identify
excluded data. Cell locations are one-based, e.g. `sheet:1/R2C3`. Export also
guards against spreadsheet formula injection, even in the first row. Invalid
snapshots and resource-limit failures are never salvaged. The host decides
whether to accept losses and publish the file. Keep native snapshots, not CSV,
for history and replay.

`CsvRefusal` carries `code`, `location` and `detail`. Partial import or scan
discloses UTF-8 BOM removal and every row padded with empty fields or
truncated to the first row's width, including off-page rows. Partial export
prefixes risky fields with an apostrophe and reports each correction.
Malformed quotes, NULs and invalid UTF-8 always refuse. See the data-only
catalog at `@mayotray/sheet/csv/tools.json`.

To add the Blood codec:

```sh
blood pkg add --path blood/mayotray_csv --name mayotray.csv github:mayotray/mayotray@v0.3.0
```
