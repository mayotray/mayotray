import { expect, it } from "vitest";
import { formulaGraph, inFormulaRef, type Snapshot } from "../src/index.js";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" as const };

function book(cells: Snapshot["cells"], names: Snapshot["names"] = []): Snapshot {
  return {
    schema: 1, engine: "mayotray.sheet/1", tx: "0", calcTx: "0", ctx, locale: "en", dateSystem: "1900",
    sheets: [{ sheetId: 1, name: "Sheet1" }, { sheetId: 2, name: "Tax Table" }],
    names, cells, spills: [],
  };
}

const cell = (row: number, col: number, input: string, sheetId = 1): Snapshot["cells"][number] => ({
  sheetId, row, col, kind: "formula", input, value: ["blank"], anchor: null,
});

it("expands range interiors, whole columns, defined names and quoted sheets", () => {
  const graph = formulaGraph(book([
    cell(11, 1, "=SUM(A1:A10)"),
    cell(1, 2, "=A:A"),
    cell(2, 2, "=Rate"),
    cell(3, 2, "='Tax Table'!A1"),
  ], [{ name: "Rate", formula: "=B5" }]));
  expect(graph.edges).toEqual(expect.arrayContaining([
    { output: { sheetId: 1, row: 11, col: 1 }, input: { sheetId: 1, r1: 1, c1: 1, r2: 10, c2: 1 } },
    { output: { sheetId: 1, row: 1, col: 2 }, input: { sheetId: 1, r1: 1, c1: 1, r2: 1_048_576, c2: 1 } },
    { output: { sheetId: 1, row: 2, col: 2 }, input: { sheetId: 1, row: 5, col: 2 } },
    { output: { sheetId: 1, row: 3, col: 2 }, input: { sheetId: 2, row: 1, col: 1 } },
  ]));
  expect(inFormulaRef({ sheetId: 1, r1: 1, c1: 1, r2: 10, c2: 1 }, { sheetId: 1, row: 5, col: 1 })).toBe(true);
});

it("marks INDIRECT as uncertain and ignores quoted strings", () => {
  const graph = formulaGraph(book([
    cell(1, 1, `=INDIRECT("A2")`),
    cell(2, 1, `="A1:A10"`),
  ]));
  expect(graph.uncertain).toEqual([{ sheetId: 1, row: 1, col: 1 }]);
  expect(graph.edges).toEqual([]);
});
