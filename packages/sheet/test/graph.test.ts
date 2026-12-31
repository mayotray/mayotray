import { expect, it } from "vitest";
import { createSheetKit, createWorkbook, inFormulaRef, type Edit, type Snapshot } from "../src/index.js";
import { packaged } from "./m5/peer.js";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" as const };
const kit = createSheetKit(packaged("tier3_full"));
const addr = (row: number, col: number, sheetId = 1) => ({ sheetId, row, col });
const set = (row: number, col: number, input: string, sheetId = 1): Edit => ({ op: "set", ...addr(row, col, sheetId), input });

function apply(edits: Edit[]) {
  return kit.apply({ ...kit.init({ ctx, names: [] }), baseTx: "0", ctx, edits }).state;
}

function storedFormula(row: number, input: string): Snapshot["cells"][number] {
  return { ...addr(row, 1), kind: "formula", input, value: ["blank"], anchor: null };
}

it("expands range interiors, whole columns, defined names and quoted sheets", () => {
  const { state } = kit.init({ ctx, names: [{ name: "Rate", formula: "=B5" }] });
  state.sheets.push({ sheetId: 2, name: "Tax Table" });
  state.cells = [
    { ...storedFormula(1, "=A:A"), col: 2 },
    { ...storedFormula(2, "=Rate"), col: 2 },
    { ...storedFormula(3, "='Tax Table'!A1"), col: 2 },
    storedFormula(11, "=SUM(A1:A10)"),
  ];
  const graph = kit.formulaGraph({ state });
  expect(graph.edges).toEqual(expect.arrayContaining([
    { output: { sheetId: 1, row: 11, col: 1 }, input: { sheetId: 1, r1: 1, c1: 1, r2: 10, c2: 1 } },
    { output: { sheetId: 1, row: 1, col: 2 }, input: { sheetId: 1, r1: 1, c1: 1, r2: 1_048_576, c2: 1 } },
    { output: { sheetId: 1, row: 2, col: 2 }, input: { sheetId: 1, row: 5, col: 2 } },
    { output: { sheetId: 1, row: 3, col: 2 }, input: { sheetId: 2, row: 1, col: 1 } },
  ]));
  expect(graph.edges).toHaveLength(4);
  expect(graph.incomplete).toBe(false);
  expect(inFormulaRef({ sheetId: 1, r1: 1, c1: 1, r2: 10, c2: 1 }, { sheetId: 1, row: 5, col: 1 })).toBe(true);
});

it("marks INDIRECT as uncertain and ignores quoted strings", () => {
  const state = apply([set(1, 1, `=INDIRECT("A2")`), set(2, 1, `="A1:A10"`)]);
  const graph = kit.formulaGraph({ state });
  expect(graph.uncertain).toEqual([{ sheetId: 1, row: 1, col: 1 }]);
  expect(graph.edges).toEqual([]);
});

it.each(["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"])(
  "binds nested names in the reader's scope without inventing exponent edges on %s", tier => {
    const client = createSheetKit(packaged(tier));
    const { state } = client.apply({
      ...client.init({ ctx, names: [{ name: "Rate", formula: "=A1" }, { name: "Alias", formula: "=Rate" }] }),
      ctx, baseTx: "0",
      edits: [
        { op: "addSheet", sheetId: 2, name: "North" },
        { op: "defineName", scope: 2, name: "Rate", formula: "=B1" },
        set(1, 1, "1"), set(1, 2, "4"), set(1, 3, "=Rate+1"),
        set(1, 2, "4", 2), set(1, 3, "=Alias+1", 2),
        set(2, 1, "=1E3"), set(2, 2, "=2.5e-3"), set(2, 3, "'=A5"),
      ],
    });
    expect(client.read({ state, ...addr(1, 3), height: 1, width: 1 }).rows).toEqual([[["number", "4000000000000000"]]]);
    expect(client.read({ state, ...addr(1, 3, 2), height: 1, width: 1 }).rows).toEqual([[["number", "4014000000000000"]]]);
    expect(client.read({ state, ...addr(2, 1), height: 1, width: 1 }).rows).toEqual([[["number", "408f400000000000"]]]);
    expect(client.formulaGraph({ state })).toEqual({
      edges: [
        { output: addr(1, 3), input: addr(1, 1) },
        { output: addr(1, 3, 2), input: addr(1, 2, 2) },
      ],
      uncertain: [], cycles: [], incomplete: false,
    });
  },
);

it("normalizes reversed ranges and whole rows and retains spill ownership and signed references", () => {
  const state = apply([
    { op: "addSheet", sheetId: 7, name: "Tax 'Band' table" },
    set(1, 1, "2"), set(1, 2, "=SEQUENCE(A1)"), set(1, 3, "+B2"),
    set(1, 4, "=SUM('Tax ''Band'' table'!$D$5:$A$2)"), set(1, 5, "=SUM(4:3)"),
  ]);
  expect(kit.formulaGraph({ state })).toEqual({
    edges: [
      { output: addr(1, 2), input: addr(1, 1) },
      { output: addr(1, 3), input: addr(2, 2) },
      { output: addr(1, 4), input: { sheetId: 7, r1: 2, c1: 1, r2: 5, c2: 4 } },
      { output: addr(1, 5), input: { sheetId: 1, r1: 3, c1: 1, r2: 4, c2: 16_384 } },
      { output: addr(2, 2), input: addr(1, 2) },
    ],
    uncertain: [], cycles: [], incomplete: false,
  });
});

it("retains known inputs and marks computed or volatile references even through names", () => {
  const state = apply([
    { op: "defineName", name: "LookupRate", formula: `=INDIRECT("A1")` },
    { op: "defineName", name: "ApplyRate", formula: "=LAMBDA(x,x+A1)" },
    { op: "defineName", name: "x", formula: "=D9" },
    set(1, 1, "4"), set(1, 3, "=OFFSET(B1,0,-1)+1"), set(2, 3, "=OFFSET(A1,0,0)+1"),
    set(3, 3, "=LET(x,A1,x+1)"), set(4, 3, "=ApplyRate(1)"), set(5, 3, "=LookupRate+1"),
    set(6, 3, "=NOW()"), set(7, 3, "=RAND()"), set(8, 3, `=_xlfn.INDIRECT("A1")+1`),
    set(9, 3, "=SUM(A1:INDEX(A1:A4,3))"), set(10, 3, `="INDIRECT(""A2"")"`),
  ]);
  const graph = kit.formulaGraph({ state });
  expect(graph.uncertain).toEqual(Array.from({ length: 9 }, (_, i) => addr(i + 1, 3)));
  expect(graph.edges).toEqual([
    { output: addr(1, 3), input: addr(1, 2) },
    { output: addr(2, 3), input: addr(1, 1) },
    { output: addr(3, 3), input: addr(1, 1) },
    { output: addr(4, 3), input: addr(1, 1) },
    { output: addr(9, 3), input: addr(1, 1) },
    { output: addr(9, 3), input: { sheetId: 1, r1: 1, c1: 1, r2: 4, c2: 1 } },
  ]);
  expect(graph.incomplete).toBe(false);
});

it("returns every static cycle and its edges from one authorized historical read", async () => {
  let reads = 0;
  const book = createWorkbook({
    module: packaged("tier3_full"), sampleContext: () => ctx,
    authorize: ({ action }) => { if (action === "read") reads++; return true; },
  });
  await book.create({ requestId: "new" });
  await book.apply({
    requestId: "cycles", baseTx: "0", edits: [
      set(1, 1, "=SUM(B1:B3)"), set(2, 2, "=A1"), set(1, 3, "=D1+D1"), set(1, 4, "=C1"),
      set(1, 5, "=IF(FALSE,E1,G1+7)"), set(1, 6, `=INDIRECT("B1")`),
    ],
  });
  await book.apply({
    requestId: "resolve", baseTx: "1", edits: [set(1, 1, "1"), set(1, 3, "2"), set(1, 5, ""), set(1, 6, "")],
  });
  reads = 0;
  const graph = await book.formulaGraph({ at: "1" });
  expect(reads).toBe(1);
  expect(graph).toEqual({
    edges: [
      { output: addr(1, 1), input: { sheetId: 1, r1: 1, c1: 2, r2: 3, c2: 2 } },
      { output: addr(1, 3), input: addr(1, 4) },
      { output: addr(1, 4), input: addr(1, 3) },
      { output: addr(1, 5), input: addr(1, 5) },
      { output: addr(1, 5), input: addr(1, 7) },
      { output: addr(2, 2), input: addr(1, 1) },
    ],
    cycles: [[addr(1, 1), addr(2, 2)], [addr(1, 3), addr(1, 4)], [addr(1, 5)]],
    uncertain: [addr(1, 6)], incomplete: false,
  });
  expect(graph.cycles).toEqual((await book.integrity({ at: "1" })).cycles);
  expect(await book.formulaGraph()).toEqual({
    edges: [{ output: addr(1, 4), input: addr(1, 3) }, { output: addr(2, 2), input: addr(1, 1) }],
    uncertain: [], cycles: [], incomplete: false,
  });
});

it("reports more than 1,024 readers without truncation", () => {
  const readers = Array.from({ length: 1025 }, (_, i) => set(i + 1, 2, "=A1"));
  const graph = kit.formulaGraph({ state: apply(readers) });
  expect(graph.incomplete).toBe(false);
  expect(graph.edges).toEqual(readers.map((_, i) => ({ output: addr(i + 1, 2), input: addr(1, 1) })));
});

it("marks an over-budget projection incomplete instead of silently omitting the final input", () => {
  const formula = `=SUM(${Array.from({ length: 127 }, (_, i) => `B${i + 1}`).join(",")})`;
  const { state } = kit.init({ ctx, names: [] });
  state.cells = Array.from({ length: 256 }, (_, i) => storedFormula(i + 1, formula));
  const full = kit.formulaGraph({ state });
  expect(full.incomplete).toBe(false);
  expect(full.edges).toHaveLength(256 * 127);
  state.cells.push(storedFormula(257, "=C1"));
  expect(kit.formulaGraph({ state })).toEqual({ edges: [], cycles: [], uncertain: [], incomplete: true });
});

it("marks exhausted SCC work incomplete but rejects invalid snapshots", () => {
  const { state } = kit.init({ ctx, names: [] });
  state.cells = Array.from({ length: 1001 }, (_, i) => storedFormula(i + 1, "=SUM(A1:A1001)"));
  expect(kit.formulaGraph({ state })).toEqual({ edges: [], cycles: [], uncertain: [], incomplete: true });
  state.cells.push(storedFormula(1, "=C1"));
  expect(() => kit.formulaGraph({ state })).toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
});
