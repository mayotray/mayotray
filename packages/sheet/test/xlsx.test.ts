import { createSheetKit, type Value } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createXlsxCodec, XlsxRefusal } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { expect, expectTypeOf, it } from "vitest";
import { externalXlsx } from "../../../scripts/ooxml-fixture.js";

it("preserves the typed XLSX byte overload and exposes reports on explicit boundary calls", () => {
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const sheet = createSheetKit(loadSheetWasm("tier0_calc"));
  const { state } = sheet.apply({
    ...sheet.init({ ctx, names: [] }), baseTx: "0", ctx,
    edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: "=42" }],
  });
  const codec = createXlsxCodec(new WebAssembly.Module(loadXlsxWasm()));
  const bytes = codec.export(state);
  expectTypeOf(bytes).toEqualTypeOf<ArrayBuffer>();
  expect(codec.export(state, {})).toEqual({ bytes, losses: [] });
  expect(codec.import(bytes, ctx)).toEqual({ snapshot: state, staleFormulaCells: [] });
  expect(codec.import({ bytes, ctx })).toEqual({ snapshot: state, staleFormulaCells: [], losses: [] });
  expect(codec.import(bytes, ctx, {})).toEqual(codec.import({ bytes, ctx }));
});

it("recalculates imported formulas like typed edits without trusting saved formula results", () => {
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const sheet = createSheetKit(loadSheetWasm("tier3_full"));
  const codec = createXlsxCodec(new WebAssembly.Module(loadXlsxWasm()));
  const initial = { ...sheet.init({ ctx, names: [] }), ctx, baseTx: "0" };
  const formulas: [string, Value | number][] = [
    ['=TEXT(-0.014, "0%")', ["text", "-1%"]],
    ['=TEXT(-0.004,"0%")', ["text", "0%"]],
    ['=IF(A1<A2,"A&B ""quoted""","")', ["text", 'A&B "quoted"']],
    ["=IF(FALSE,42,)", 0],
    ["=IF(FALSE,42)", ["boolean", false]],
    ['=ADDRESS(1,2,,,"Tab")', ["text", "Tab!$B$1"]],
    ["=SUM(INDEX(A1:A3,,1))", 6],
    ["=SUM(OFFSET(A1:A2,0,0,,1))", 3],
    ["=SUM(OFFSET(A1:A2,0,0,Z1,1))", ["error", "#REF!"]],
    ["=_xlfn.XLOOKUP(2,A1:A3,A3:A5,,0,-1)", 4],
    ["=MATCH(2.5,A1:A5)", 2],
    ["=MATCH(2.5,A1:A5,)", ["error", "#N/A"]],
    ["=VLOOKUP(2.5,A1:A5,1)", 2],
    ["=VLOOKUP(2.5,A1:A5,1,)", ["error", "#N/A"]],
    ["=SUM(($A$1:$A$2,A4:A5))", 12],
    ["=SUM((A1:A2,A2:A3))", 8],
    ["=AVERAGE((A1:A2,A4:A5))", 3],
    ["=AREAS((A1:A2,A4:A5))", 2],
    ["=AREAS(A1:A2,A4:A5)", ["error", "#ERROR!"]],
  ];
  const { state: typed } = sheet.apply({
    ...initial,
    edits: [
      ...["1", "2", "3", "4", "5"].map((input, i) => ({ op: "set" as const, sheetId: 1, row: i + 1, col: 1, input })),
      ...formulas.map(([input], i) => ({ op: "set" as const, sheetId: 1, row: i + 1, col: 2, input })),
    ],
  });
  const saved = {
    ...typed,
    cells: typed.cells.map(cell => cell.kind === "formula" ? { ...cell, value: ["text", "stale"] as Value } : cell),
  };
  const { snapshot: target, losses } = codec.import({ bytes: codec.export(saved), ctx });
  expect(losses).toEqual([]);
  expect(target).toStrictEqual(saved);
  const { state: recalculated } = sheet.transition({ ...initial, target });
  expect(recalculated).toStrictEqual(typed);
  for (const [input, expected] of formulas) {
    const value = typed.cells.find(cell => cell.input === input)?.value;
    expect(value?.[0] === "number" ? Buffer.from(value[1], "hex").readDoubleBE() : value, input).toEqual(expected);
  }
});

it("recalculates uncached totals and errors on an unrelated edit in every tier", () => {
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const codec = createXlsxCodec({ wasm: loadXlsxWasm() });
  const bytes = externalXlsx({ rows: "<row><c><v>480</v></c><c><f>A1*2</f></c><c><f>A1/0</f></c></row>" });
  const { snapshot, losses } = codec.import({ bytes, ctx, partial: true });
  expect(losses.map(loss => loss.code)).toEqual(["StaleFormulaCache", "StaleFormulaCache"]);
  expect(snapshot.cells.slice(1).map(cell => cell.value)).toEqual([["blank"], ["blank"]]);
  for (const tier of ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"] as const) {
    const sheet = createSheetKit(loadSheetWasm(tier));
    for (const tx of ["0", "7"]) {
      const { state, diff } = sheet.apply({
        state: { ...snapshot, tx, calcTx: tx }, baseTx: tx, ctx,
        edits: [{ op: "set", sheetId: 7, row: 2, col: 1, input: "Note" }],
      });
      expect(state.calcTx).toBe(state.tx);
      expect(diff.recomputedDependents.map(change => change.col)).toEqual([2, 3]);
      expect(state.cells.slice(1, 3).map(cell => cell.value)).toEqual([
        ["number", "408e000000000000"], ["error", "#DIV/0!"],
      ]);
      expect(codec.import({ bytes: codec.export(state), ctx }).snapshot).toEqual(state);
    }
  }
});

it("expands two shared groups and recalculates every follower from its own location", () => {
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const sheet = createSheetKit(loadSheetWasm("tier3_full"));
  const codec = createXlsxCodec({ wasm: loadXlsxWasm() });
  const bytes = externalXlsx({ rows: `
    <row r="1"><c><v>1</v></c><c><v>10</v></c><c><v>20</v></c><c><v>30</v></c></row>
    <row r="2">
      <c><v>2</v></c>
      <c><f t="shared" si="0" ref="B2:D4">=$A2*B$1+$A$1</f><v>21</v></c>
      <c><f t="shared" si="0" ca="1"/><v>90</v></c>
      <c><f t="shared" si="0" aca="1"/><v>91</v></c>
      <c><f t="shared" si="1" ref="E2:E4">SUM(B2:D2)+1E2+LOG10(100)</f></c>
    </row>
    <row r="3">
      <c><v>3</v></c>
      <c><f t="shared" si="0"></f></c>
      <c><f t="shared" si="0"/><v>0</v></c>
      <c><f t="shared" si="0"/><v/></c>
      <c><f t="shared" si="1"/></c>
    </row>
    <row r="4">
      <c><v>4</v></c>
      <c><f t="shared" si="0"/></c><c><f t="shared" si="0"/></c><c><f t="shared" si="0"/></c>
      <c><f t="shared" si="1"/></c>
    </row>` });
  expect(() => codec.import(bytes, ctx)).toThrow(new XlsxRefusal("StaleFormulaCache"));
  const { snapshot: target, staleFormulaCells, losses } = codec.import({ bytes, ctx, partial: true });
  const stale = [[2, 3], [2, 4], [2, 5], [3, 2], [3, 4], [3, 5], [4, 2], [4, 3], [4, 4], [4, 5]];
  expect(staleFormulaCells).toEqual(stale.map(([row, col]) => ({ sheetId: 7, row, col })));
  expect(losses).toEqual(stale.map(([row, col]) => ({
    code: "StaleFormulaCache", location: `sheet:7/R${row}C${col}`, detail: expect.any(String),
  })));
  const formulas = target.cells.filter(c => c.kind === "formula");
  expect(formulas.map(c => c.input)).toEqual([2, 3, 4].flatMap(row => [
    ...["B", "C", "D"].map(col => `=$A${row}*${col}$1+$A$1`), `=SUM(B${row}:D${row})+1E2+LOG10(100)`,
  ]));
  expect(formulas.filter(c => c.value[0] !== "blank").map(c => c.value)).toEqual([
    ["number", "4035000000000000"], ["number", "0000000000000000"],
  ]);
  const { state } = sheet.transition({ ...sheet.init({ ctx, names: [] }), ctx, baseTx: "0", target });
  const results = state.cells.filter(c => c.kind === "formula").map(({ value }) =>
    value[0] === "number" ? Buffer.from(value[1], "hex").readDoubleBE() : value);
  expect(results).toEqual([21, 41, 61, 225, 31, 61, 91, 285, 41, 81, 121, 345]);
});

it("keeps clean shared caches in strict mode and refuses a follower outside the group even in partial mode", () => {
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const codec = createXlsxCodec({ wasm: loadXlsxWasm() });
  const rows = `<row><c><f t="shared" si="0" ref="A1:B1">SUM(XFC1:XFD1)</f><v>0</v></c>
    <c t="e"><f t="shared" si="0"/><v>#REF!</v></c></row>`;
  const result = codec.import({ bytes: externalXlsx({ rows }), ctx });
  expect(result.losses).toEqual([]);
  expect(result.snapshot.cells[1]).toMatchObject({ input: "=SUM(#REF!)", value: ["error", "#REF!"] });
  const bytes = externalXlsx({ rows: rows.replace("A1:B1", "A1") });
  expect(() => codec.import({ bytes, ctx, partial: true })).toThrow(new XlsxRefusal("InvalidReference"));
});
