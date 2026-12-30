import { createSheetKit, fromRows, toRows } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { describe, expect, it } from "vitest";

const ctx = { clockMs: "1700000000000", seed: "7", timeZone: "UTC", tzVersion: "2026e" } as const;

describe("@mayotray/sheet M12 parity", () => {
  it("applies number formats, renders Excel display strings, and round-trips through rows and XLSX", () => {
    const kit = createSheetKit(loadSheetWasm("tier3_full"));
    const xlsx = createXlsxCodec(loadXlsxWasm());
    const { state: s0 } = kit.init({ names: [], ctx });
    const { state: s1 } = kit.apply({
      state: s0, baseTx: "0", ctx,
      edits: [
        { op: "set", sheetId: 1, row: 1, col: 1, input: "1234.5" },
        { op: "set", sheetId: 1, row: 2, col: 1, input: "-1234.5" },
        { op: "set", sheetId: 1, row: 3, col: 1, input: "0.125" },
        { op: "set", sheetId: 1, row: 4, col: 1, input: "46022" },
        { op: "setFormat", sheetId: 1, row: 1, col: 1, height: 2, width: 1, format: '$#,##0.00;($#,##0.00);"-"' },
        { op: "setFormat", sheetId: 1, row: 3, col: 1, height: 1, width: 1, format: "0.0%" },
        { op: "setFormat", sheetId: 1, row: 4, col: 1, height: 1, width: 1, format: "yyyy-mm-dd" },
        { op: "setFormat", sheetId: 1, row: 5, col: 1, height: 1, width: 1, format: "$#,##0.00" },
      ],
    });
    const read = kit.read({ state: s1, sheetId: 1, row: 1, col: 1, height: 5, width: 1, display: true, formats: true });
    expect(read.display).toEqual([["$1,234.50"], ["($1,234.50)"], ["12.5%"], ["2025-12-31"], [""]]);
    expect(read.formats).toEqual([
      ['$#,##0.00;($#,##0.00);"-"'],
      ['$#,##0.00;($#,##0.00);"-"'],
      ["0.0%"],
      ["yyyy-mm-dd"],
      ["$#,##0.00"],
    ]);

    // Clearing a format with "General" removes the sparse format entry.
    const { state: s2 } = kit.apply({
      state: s1, baseTx: "1", ctx,
      edits: [{ op: "setFormat", sheetId: 1, row: 5, col: 1, height: 1, width: 1, format: "General" }],
    });
    expect(s2.formats).toHaveLength(4);
    expect(fromRows(toRows(s2))).toStrictEqual(s2);

    // XLSX export + import preserves all formats (including custom formats) and formatted blanks.
    const bytes = xlsx.export(s1);
    const { snapshot: imported } = xlsx.import(bytes, ctx);
    expect(imported.formats).toStrictEqual(s1.formats);
    expect(imported.cells).toStrictEqual(s1.cells);
  });

  it("supports structural row/column/tab edits and worksheet-scoped defined names with XLSX round-trip", () => {
    const kit = createSheetKit(loadSheetWasm("tier3_full"));
    const xlsx = createXlsxCodec(loadXlsxWasm());
    const { state: s0 } = kit.init({ names: [], ctx });
    const { state: s1 } = kit.apply({
      state: s0, baseTx: "0", ctx,
      edits: [
        { op: "addSheet", sheetId: 2, name: "Model", index: 0 },
        { op: "defineName", name: "Rate", formula: "=0.05" },
        { op: "defineName", name: "Rate", scope: 2, formula: "=0.15" },
        { op: "set", sheetId: 2, row: 1, col: 1, input: "100" },
        { op: "set", sheetId: 2, row: 2, col: 1, input: "200" },
        { op: "set", sheetId: 2, row: 3, col: 1, input: "=SUM(A1:A2)*Rate" },
        { op: "set", sheetId: 1, row: 1, col: 1, input: "=Model!A3+100*Rate" },
      ],
    });
    expect(s1.sheets.map(s => s.name)).toEqual(["Model", "Sheet1"]);
    const r1 = kit.read({ state: s1, sheetId: 1, row: 1, col: 1, height: 1, width: 1, display: true });
    expect(r1.display).toEqual([["50"]]);

    // XLSX round-trips both workbook-scoped and worksheet-scoped defined names.
    const imported = xlsx.import(xlsx.export(s1), ctx).snapshot;
    expect(imported.names).toStrictEqual(s1.names);
    expect(fromRows(toRows(s1))).toStrictEqual(s1);

    // Insert row inside Model!A1:A2, rename Model -> "Q1 Model", move to end, and verify formulas rewrite.
    const { state: s2, diff: d2 } = kit.apply({
      state: s1, baseTx: "1", ctx,
      edits: [
        { op: "insertRows", sheetId: 2, at: 2, count: 1 },
        { op: "set", sheetId: 2, row: 2, col: 1, input: "100" },
        { op: "renameSheet", sheetId: 2, name: "Q1 Model" },
        { op: "moveSheet", sheetId: 2, index: 1 },
      ],
    });
    expect(d2.structure).toEqual([{ op: "insertRows", sheetId: 2, at: 2, count: 1 }]);
    expect(s2.sheets.map(s => s.name)).toEqual(["Sheet1", "Q1 Model"]);
    const r2 = kit.read({ state: s2, sheetId: 1, row: 1, col: 1, height: 1, width: 1, display: true });
    expect(r2.display).toEqual([["65"]]);

    // Delete column / sheet and deleteName.
    const { state: s3, diff: d3 } = kit.apply({
      state: s2, baseTx: "2", ctx,
      edits: [
        { op: "deleteSheet", sheetId: 2 },
        { op: "deleteName", name: "Rate" },
      ],
    });
    expect(d3.structure).toEqual([{ op: "deleteSheet", sheetId: 2 }]);
    expect(s3.names).toEqual([]);
    const r3 = kit.read({ state: s3, sheetId: 1, row: 1, col: 1, height: 1, width: 1, display: true });
    expect(r3.display).toEqual([["#REF!"]]);
  });
});
