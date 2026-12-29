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
