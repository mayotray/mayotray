import { createSheetKit, type Value } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { expect, expectTypeOf, it } from "vitest";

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
