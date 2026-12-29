import { expect, it } from "vitest";
import { createSheetKit, type Edit, type Snapshot } from "../src/index.js";
import { packaged } from "./m5/peer.js";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const set = (row: number, col: number, input: string): Edit => ({ op: "set", sheetId: 1, row, col, input });

it("rebuilds masks, lookup positions and result ranges after a spill settles and on subsequent edits", () => {
  const kit = createSheetKit(packaged("tier3_full"));
  const { state } = kit.init({ ctx, names: [] });
  const apply = (book: Snapshot, edits: Edit[]) => kit.apply({ state: book, baseTx: book.tx, ctx, edits }).state;
  const formulas = [
    '=COUNTIF(A1:A3,">1")', '=SUMIF(A1:A3,">1",B1:B3)', "=MATCH(2,A1:A3,0)",
    "=VLOOKUP(2,A1:B3,2,FALSE)", "=XLOOKUP(2,A1:A3,B1:B3)", "=INDEX(B1:B3,E1)",
  ];
  const before = apply(state, [
    set(1, 2, "10"), set(2, 2, "20"), set(3, 2, "30"),
    ...formulas.map((input, i) => set(1, i + 3, input)),
    set(1, 1, "=SEQUENCE(3)"),
  ]);
  const values = (book: Snapshot) => book.cells.filter(cell => cell.col >= 3).map(cell => cell.value);
  const twenty = ["number", "4034000000000000"];
  expect(values(before)).toEqual([
    ["number", "4000000000000000"], ["number", "4049000000000000"], ["number", "4000000000000000"],
    twenty, twenty, twenty,
  ]);
  const after = apply(before, [set(1, 2, "40"), set(1, 1, "=SEQUENCE(3,1,2)")]);
  const forty = ["number", "4044000000000000"];
  expect(values(after)).toEqual([
    ["number", "4008000000000000"], ["number", "4056800000000000"], ["number", "3ff0000000000000"],
    forty, forty, forty,
  ]);
  expect(values(apply(before, []))).toEqual(values(before));
});

it("settles a thousand distinct exact lookups in one batch without charging a full scan per key", () => {
  const kit = createSheetKit(packaged("tier3_full"));
  const rows = Array.from({ length: 1000 }, (_, i) => i + 1);
  const { state: table } = kit.apply({
    ...kit.init({ ctx, names: [] }), ctx, baseTx: "0",
    edits: rows.flatMap(r => [set(r, 1, String(r)), set(r, 2, String(r * 10)), set(r, 3, String(1001 - r))]),
  });
  const formulas = [
    (r: number) => `=VLOOKUP(C${r},$A$1:$B$1000,2,FALSE)`,
    (r: number) => `=SUMIF(A1:A1000,C${r},B1:B1000)`,
    (r: number) => `=XLOOKUP(C${r},A1:A1000,B1:B1000)`,
    (r: number) => `=MATCH(C${r},A1:A1000,0)*10`,
    (r: number) => `=COUNTIF(A1:A1000,C${r})*C${r}*10`,
  ];
  for (const formula of formulas) {
    const { state, diff } = kit.apply({
      state: table, ctx, baseTx: table.tx, edits: rows.map(r => set(r, 4, formula(r))),
    });
    expect(diff.changedInputs).toHaveLength(1000);
    expect(kit.integrity({ state })).toEqual({ cycles: [] });
    expect(state.cells.filter(c => c.col === 4).map(({ value }) =>
      value[0] === "number" ? Buffer.from(value[1], "hex").readDoubleBE() : value,
    )).toEqual(rows.map(r => (1001 - r) * 10));
  }
});

it("evaluates only the final sources but admits every intermediate formula", () => {
  const kit = createSheetKit(packaged("tier1_table"));
  const initial = { ...kit.init({ ctx, names: [] }), ctx, baseTx: "0" };
  const edits = [
    set(1, 2, "=VLOOKUP(1,A1:B100000,2,FALSE)"),
    set(1, 3, "=SUM(A1:A2)"),
    set(1, 2, "=SUM(A1:A2)"),
    set(1, 1, "1"),
  ];
  expect(kit.apply({ ...initial, edits }).state.cells.map(c => c.value))
    .toEqual(Array(3).fill(["number", "3ff0000000000000"]));
  expect(() => kit.apply({ ...initial, edits: [set(1, 2, "=NOW()"), ...edits] }))
    .toThrowError(expect.objectContaining({ code: "CapabilityNotInstalled", details: expect.objectContaining({ editIndex: 0 }) }));
});
