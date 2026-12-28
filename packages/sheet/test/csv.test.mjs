import { createSheetKit } from "@mayotray/sheet";
import { createSheetCsvCodec, CsvRefusal } from "@mayotray/sheet/csv";
import { loadSheetCsvWasm } from "@mayotray/sheet/csv/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { expect, it } from "vitest";

const csv = createSheetCsvCodec({ wasm: loadSheetCsvWasm() });
const sheet = createSheetKit(loadSheetWasm("tier0_calc"));
const ctx = { clockMs: "-1", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
const text = bytes => new TextDecoder().decode(bytes);
const set = (col, input) => ({ op: "set", sheetId: 1, row: 1, col, input });

it("round-trips a sparse grid through Sheet without coercing identifiers or headers", () => {
  const source = 'id,,note\r\n001,TRUE,"café,\r\n茶"\r\n,,\r\n';
  const { snapshot, losses } = csv.import(source, { ctx, sheetName: "Orders" });
  expect(losses).toEqual([]);
  expect(snapshot.sheets).toEqual([{ sheetId: 1, name: "Orders" }]);
  expect(snapshot.ctx).toEqual(ctx);
  expect(sheet.validate({ state: snapshot })).toEqual({ tx: "0" });
  const { state } = sheet.fork({ state: snapshot });
  expect(sheet.read({ state, sheetId: 1, row: 1, col: 1, height: 3, width: 3 }).rows).toEqual([
    [["text", "id"], ["blank"], ["text", "note"]],
    [["text", "001"], ["text", "TRUE"], ["text", "café,\r\n茶"]],
    [["blank"], ["blank"], ["text", ""]],
  ]);
  const exported = csv.export(state, { sheetName: "Orders", delimiter: ";" });
  expect(exported.losses).toEqual([]);
  expect(csv.import(exported.bytes, { ctx, sheetName: "Orders", delimiter: ";" }).snapshot).toEqual(snapshot);
});

it("keeps formula-like input inert across Sheet edits and protects export headers", () => {
  const { snapshot } = csv.import("=1/0,+A1,-A1,@SUM\r\n'#tag,#DIV/0!,003,FALSE\r\n", { ctx });
  expect(snapshot.sheets).toEqual([{ sheetId: 1, name: "Sheet1" }]);
  const { state } = sheet.apply({ state: snapshot, baseTx: "0", ctx, edits: [set(5, "10")] });
  expect(state.cells.every(cell => cell.kind === "literal")).toBe(true);
  expect(state.cells[0]).toMatchObject({ input: "'=1/0", value: ["text", "=1/0"] });
  expect(state.cells[6].value).toEqual(["text", "#DIV/0!"]);
  expect(() => csv.export(state)).toThrow(CsvRefusal);
  const safe = csv.export(state, { partial: true });
  expect(safe.losses).toHaveLength(4);
  expect(text(safe.bytes)).not.toContain("=1/0,+A1,-A1,@SUM");
});

it("discloses every projected formula and error, not an error-looking text literal", () => {
  const { state } = sheet.apply({
    ...sheet.init({ ctx, names: [] }), baseTx: "0", ctx,
    edits: [set(1, "=2+3"), set(2, "=1/0"), set(3, "'#DIV/0!"), set(4, "TRUE")],
  });
  expect(() => csv.export(state)).toThrow(expect.objectContaining({ code: "FormulaCache", location: "sheet:1/R1C1" }));
  const { bytes, losses } = csv.export(state, { partial: true });
  expect(text(bytes).trimEnd()).toBe("5,,#DIV/0!,TRUE");
  expect(losses).toMatchObject([
    { code: "FormulaCache", location: "sheet:1/R1C1" },
    { code: "FormulaCache", location: "sheet:1/R1C2" },
    { code: "CellError", location: "sheet:1/R1C2", detail: expect.stringContaining("#DIV/0!") },
  ]);
});

it("reports each omitted sheet, defined name and flattened spill at its source", () => {
  const { state } = sheet.apply({
    ...sheet.init({ ctx, names: [{ name: "Rate", formula: "=2" }] }), baseTx: "0", ctx,
    edits: [
      set(1, "={1,2}"),
      { op: "addSheet", sheetId: 9, name: "Extra" },
      { op: "set", sheetId: 9, row: 2, col: 2, input: "Tea" },
    ],
  });
  expect(() => csv.export(state)).toThrow(expect.objectContaining({ code: "OmittedSheet" }));
  const first = csv.export(state, { partial: true });
  expect(text(first.bytes).trimEnd()).toBe("1,2");
  expect(first.losses).toMatchObject([
    { code: "OmittedSheet", location: "sheet:9" },
    { code: "DefinedName", location: "name:Rate" },
    { code: "Spill", location: "sheet:1/R1C1" },
    { code: "FormulaCache", location: "sheet:1/R1C1" },
  ]);
  const other = csv.export(state, { partial: true, sheetName: "Extra" });
  expect(text(other.bytes).trimEnd()).toBe(",\r\n,Tea");
  expect(other.losses).toMatchObject([{ code: "OmittedSheet", location: "sheet:1" }, { code: "DefinedName" }]);
});

it("refuses bad contexts, invalid sheet selection, corrupt snapshots and excessive sparse rectangles", () => {
  expect(() => csv.import("x", { ctx: { ...ctx, tzVersion: "unknown" } })).toThrow(CsvRefusal);
  expect(() => csv.import("x", { sheetName: "a/b" })).toThrow(CsvRefusal);
  const { snapshot } = csv.import("x");
  expect(() => csv.export(snapshot, { sheetName: "missing", partial: true })).toThrow(CsvRefusal);
  for (const patch of [{ row: 0 }, { row: 1048576, col: 16384 }, { kind: "spill" }, { value: ["text", "other"] }]) {
    const state = { ...snapshot, cells: [{ ...snapshot.cells[0], ...patch }] };
    expect(() => csv.export(state, { partial: true })).toThrow(CsvRefusal);
  }
});
