import { describe, expect, it } from "vitest";
import { createSheetKit, type Edit, type Snapshot } from "../src/index.js";
import { createXlsxCodec } from "@mayotray/sheet/xlsx";
import { loadXlsxWasm } from "@mayotray/sheet/xlsx/node";
import { packaged } from "./m5/peer.js";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const tiers = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"];
const set = (row: number, col: number, input: string, sheetId = 1): Edit => ({ op: "set", sheetId, row, col, input });
const insertRow = (at: number, sheetId = 1): Edit => ({ op: "insertRows", sheetId, at, count: 1 });
const insertColumn = (at: number): Edit => ({ op: "insertColumns", sheetId: 1, at, count: 1 });
const number = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(value);
  return ["number", bytes.toString("hex")];
};

function open(tier: string) {
  const kit = createSheetKit(packaged(tier));
  const apply = (state: Snapshot, edits: Edit[]) => kit.apply({ state, baseTx: state.tx, ctx, edits }).state;
  const book = (...batches: Edit[][]) => batches.reduce(apply, kit.init({ names: [], ctx }).state);
  const cell = (state: Snapshot, row: number, col: number, sheetId = 1) => {
    const found = state.cells.find(c => c.sheetId === sheetId && c.row === row && c.col === col);
    return found && [found.input, found.value];
  };
  const expectStable = (state: Snapshot) => {
    const again = apply(state, []);
    expect([again.cells, again.spills]).toEqual([state.cells, state.spills]);
    expect(kit.findings({ state }).coverage.kind).toBe("complete");
  };
  return { kit, apply, book, cell, expectStable };
}

describe.each(tiers)("structural edits on %s", tier => {
  const { apply, book, cell } = open(tier);

  it("keeps a workbook name on the tab it was defined against", () => {
    const named = book([
      { op: "addSheet", sheetId: 2, name: "Two" }, { op: "defineName", name: "Rate", formula: "=$B$1" },
      set(1, 2, "10"), set(1, 2, "20", 2), set(3, 1, "=Rate"), set(3, 1, "=Rate", 2),
    ]);
    expect(named.names).toEqual([{ name: "Rate", formula: "=Sheet1!$B$1" }]);
    expect(cell(named, 3, 1, 2)).toEqual(["=Rate", number(10)]);
    expect(cell(apply(named, [insertRow(1, 2)]), 4, 1, 2)).toEqual(["=Rate", number(10)]);
    const shifted = apply(named, [insertRow(1)]);
    expect(shifted.names[0]!.formula).toBe("=Sheet1!$B$2");
    expect(cell(shifted, 3, 1, 2)).toEqual(["=Rate", number(10)]);
    const reordered = apply(named, [{ op: "moveSheet", sheetId: 2, index: 0 }, insertRow(1, 2)]);
    expect(cell(reordered, 3, 1)).toEqual(["=Rate", number(10)]);
  });

  it("clamps ranges that end at the last row or column", () => {
    const state = book([
      set(2, 1, "1"), set(2, 2, "2"), set(1, 1, "=SUM(A2:A1048576)"), set(1, 2, "=SUM(A2:XFD2)"),
      set(1, 3, "=SUM(A1048576:B1048576)"),
    ]);
    const rows = apply(state, [insertRow(3)]);
    expect(cell(rows, 1, 1)).toEqual(["=SUM(A2:A1048576)", number(1)]);
    expect(cell(rows, 1, 3)).toEqual(["=SUM(#REF!)", ["error", "#REF!"]]);
    expect(cell(apply(state, [insertColumn(2)]), 1, 3)).toEqual(["=SUM(A2:XFD2)", number(3)]);
  });

  it("leaves error literals alone when a tab with the same title is renamed or deleted", () => {
    for (const code of ["Value", "Num", "Ref", "Spill"]) {
      const input = `=IF(TRUE,7,#${code.toUpperCase()}!)`;
      const state = book([{ op: "addSheet", sheetId: 2, name: code }, set(1, 1, input)]);
      for (const edit of [
        { op: "renameSheet", sheetId: 2, name: "Data" }, { op: "deleteSheet", sheetId: 2 },
      ] satisfies Edit[]) expect(cell(apply(state, [edit]), 1, 1)).toEqual([input, number(7)]);
    }
  });
});

describe.each(tiers.slice(2))("local ranges during structural edits on %s", tier => {
  const { apply, book, cell } = open(tier);

  it.each([
    { op: "insertColumns", at: 1, col: 5, refs: "=LET(a,B1,b,B3,SUM(a:b))", columns: "=SUM(B:C)" },
    { op: "deleteColumns", at: 2, col: 3, refs: "=LET(a,A1,b,A3,SUM(a:b))", columns: "=SUM(A:A)" },
  ] as const)("keeps the exact LET range on $op", ({ op, at, col, refs, columns }) => {
    const input = "=LET(a,A1,b,A3,SUM(a:b))";
    const state = book([
      set(1, 1, "2"), set(2, 1, "3"), set(3, 1, "5"), set(1, 4, input), set(1, 5, "=SUM(A:B)"),
    ]);
    expect(cell(state, 1, 4)).toEqual([input, number(10)]);
    const edited = apply(state, [{ op, sheetId: 1, at, count: 1 }]);
    expect(cell(edited, 1, col)).toEqual([refs, number(10)]);
    expect(cell(edited, 1, col + 1)).toEqual([columns, number(10)]);
  });

  it("rewrites only actual references in nested LAMBDA and mixed ranges", () => {
    const nested = "=LET(x,A1,aa,A3,LAMBDA(x,c,SUM(X:c)+SUM(x:AA))(A2,A3)+SUM(x:aa))";
    const mixed = "=LET(a, A1, SUM(a:B3)+SUM(B1:a))";
    const state = book([
      set(1, 1, "2"), set(2, 1, "3"), set(3, 1, "5"), set(3, 2, "7"), set(1, 4, nested), set(1, 5, mixed),
    ]);
    expect(cell(state, 1, 4)).toEqual([nested, number(26)]);
    expect(cell(state, 1, 5)).toEqual([mixed, number(19)]);
    const inserted = apply(state, [insertColumn(1)]);
    expect(cell(inserted, 1, 5)).toEqual([
      "=LET(x,B1,aa,B3,LAMBDA(x,c,SUM(X:c)+SUM(x:AA))(B2,B3)+SUM(x:aa))", number(26),
    ]);
    expect(cell(inserted, 1, 6)).toEqual(["=LET(a, B1, SUM(a:C3)+SUM(C1:a))", number(19)]);
    const deleted = apply(inserted, [{ op: "deleteColumns", sheetId: 1, at: 1, count: 1 }]);
    expect(cell(deleted, 1, 4)).toEqual([nested, number(26)]);
    expect(cell(deleted, 1, 5)).toEqual([mixed, number(19)]);
  });

  it("keeps LAMBDA locals when referenced tabs are renamed or deleted", () => {
    const input = "=LAMBDA(a,b,IFERROR(SUM(a:b),7))(a!A1,a!A3)";
    const state = book([
      { op: "addSheet", sheetId: 2, name: "a" }, set(1, 1, input),
      set(1, 1, "2", 2), set(2, 1, "3", 2), set(3, 1, "5", 2),
    ]);
    expect(cell(state, 1, 1)).toEqual([input, number(10)]);
    const inserted = apply(state, [insertRow(2, 2)]);
    expect(cell(inserted, 1, 1)).toEqual(["=LAMBDA(a,b,IFERROR(SUM(a:b),7))(a!A1,a!A4)", number(10)]);
    const rows = apply(inserted, [{ op: "deleteRows", sheetId: 2, at: 2, count: 1 }]);
    expect(cell(rows, 1, 1)).toEqual([input, number(10)]);
    const renamed = apply(rows, [{ op: "renameSheet", sheetId: 2, name: "New Data" }]);
    expect(cell(renamed, 1, 1)).toEqual(["=LAMBDA(a,b,IFERROR(SUM(a:b),7))('New Data'!A1,'New Data'!A3)", number(10)]);
    const deleted = apply(renamed, [{ op: "deleteSheet", sheetId: 2 }]);
    expect(cell(deleted, 1, 1)).toEqual(["=LAMBDA(a,b,IFERROR(SUM(a:b),7))(#REF!A1,#REF!A3)", number(7)]);
  });
});

describe("spills in structural batches", () => {
  const { kit, apply, book, cell, expectStable } = open("tier3_full");

  it("gives the same winner whether an insert shares the batch or follows it", () => {
    const rivals = [set(2, 1, "=SEQUENCE(1,3)"), set(1, 2, "=SEQUENCE(3,1)")];
    for (const edit of [insertRow(1), insertColumn(1)]) {
      const together = book([...rivals, edit]);
      const apart = book(rivals, [edit]);
      expect([together.cells, together.spills]).toEqual([apart.cells, apart.spills]);
    }
    expect(cell(book([...rivals, insertRow(1)]), 3, 1)).toEqual(["=SEQUENCE(1,3)", number(1)]);
  });

  it("marks a self-reading spill circular and commits the rest of the batch", () => {
    const own = "=IF(COUNT(A2:A3)=0,SEQUENCE(3),1)";
    const state = book([set(1, 1, own), set(1, 5, "4")]);
    expect(cell(state, 1, 1)).toEqual([own, ["error", "#CIRC!"]]);
    expect(cell(state, 1, 5)).toEqual(["4", number(4)]);
    expectStable(state);
    const gated = "=IF(AND(B5=2,COUNT(A2:A3)=0),SEQUENCE(3),1)";
    const after = book([set(5, 2, "1"), set(1, 1, gated)], [set(5, 2, "2")]);
    expect(cell(after, 5, 2)).toEqual(["2", number(2)]);
    expect(cell(after, 1, 1)).toEqual([gated, ["error", "#CIRC!"]]);
    expectStable(after);
  });

  it("publishes a spill that only competes with an oscillating one", () => {
    const text = '=IF({1;1;1},"x")';
    const state = book([set(4, 1, "=IF(COUNT(B4:C4)=0,SEQUENCE(1,3),1)"), set(2, 2, text)]);
    expect(cell(state, 2, 2)).toEqual([text, ["text", "x"]]);
    expect(cell(state, 4, 1)?.[1]).toEqual(["error", "#SPILL!"]);
    expectStable(state);
  });

  it("frees the area of a cleared or overwritten spill for a later insert in the batch", () => {
    const spilled = book([set(1, 1, "=SEQUENCE(3)")]);
    expect(apply(spilled, [set(1, 1, ""), insertRow(2)]).cells).toEqual([]);
    expect(apply(spilled, [set(1, 1, "5"), insertRow(2)]).cells).toMatchObject([{ input: "5", value: number(5) }]);
    expect(() => apply(spilled, [insertRow(2)])).toThrow(expect.objectContaining({ code: "InvalidEdit" }));
  });

  it("keeps names bound through XLSX and leaves LAMBDA parameters and mixed references intact", () => {
    const state = book([
      { op: "addSheet", sheetId: 2, name: "Two" },
      { op: "defineName", name: "Span", formula: "=LAMBDA(a,b,SUM(a:b))" },
      { op: "defineName", name: "Wide", formula: "=SUM(A1:Two!B2)" },
      set(1, 1, "1"), set(3, 1, "4"), set(2, 2, "9", 2), set(5, 3, "=Span(A1,A3)"), set(6, 3, "=Wide"),
    ]);
    expect(state.names.map(name => name.formula)).toEqual(["=LAMBDA(a,b,SUM(a:b))", "=SUM(Two!A1:Two!B2)"]);
    expect(cell(state, 5, 3)).toEqual(["=Span(A1,A3)", number(5)]);
    expect(cell(state, 6, 3)).toEqual(["=Wide", number(9)]);
    const codec = createXlsxCodec(new WebAssembly.Module(loadXlsxWasm()));
    const { snapshot } = codec.import(codec.export(state), ctx);
    expect(snapshot.names).toEqual(state.names);
    expect(kit.validate({ state: snapshot })).toBeTruthy();
  });
});
