import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { canonical, run, runFindingsConformance } from "@mayotray/host";
import { createSheetKit, createWorkbook, type Edit } from "../src/index.js";
import { packaged } from "./m5/peer.js";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" as const };
const init = { ctx, names: [] };
const addr = (row: number, col = 1) => ({ sheetId: 1, row, col });
const subject = (row: number, col = 1) => ({ sheetCell: addr(row, col) });
const set = (row: number, input: string, col = 1): Edit => ({ op: "set", ...addr(row, col), input });
const tiers = ["tier0_calc", "tier1_table", "tier2_finance", "tier3_full"];
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

it.each(tiers)("conforms to the shared findings contract on %s, including native parity", tier => {
  const module = packaged(tier);
  const kit = createSheetKit(module);
  const edits = [
    set(1, "=B1+C1+B1"), set(2, "=IF(TRUE,1,E1)"),
    set(3, "'12"), set(4, "'012"), set(5, "#CIRC!"),
    set(6, "=1/0"), set(7, "=A6"), set(8, "=A7"),
    set(9, "=A10"), set(10, "=A9"), set(11, "=A9"),
    set(12, "=IF(FALSE,A12,1)"), set(13, "'1e3"), set(14, "'-.5E+2"),
    set(15, "'1e"), set(16, "'+."), set(17, '="12"'), set(18, "012"),
  ];
  const apply = { ctx, baseTx: "0", edits };
  const { state: negative } = kit.init(init);
  const { state: positive } = kit.apply({ ...apply, state: negative });
  const report = runFindingsConformance({
    issuer: "mayotray.sheet", sdk: kit.findings, wasm: module, positive, negative,
  });
  const peer = fileURLToPath(new URL(`../../../.blood/sheet-peers/${tier}`, import.meta.url));
  const frames = [{ v: 1, op: "init", ...init }, { v: 1, op: "apply", ...apply }, { v: 1, op: "findings" }];
  const responses = execFileSync(peer, { input: frames.map(frame => canonical(frame)).join("\n") + "\n", encoding: "utf8" });
  const frame = canonical({ v: 1, op: "findings", state: positive });
  const bytes = decoder.decode(run(module, encoder.encode(frame)));
  expect(bytes).toBe(canonical({ ok: true, v: 1, value: report }));
  expect(responses.split("\n")[2]).toBe(bytes);
  const reversed = kit.apply({ ...apply, edits: [...edits].reverse(), state: negative });
  expect(kit.findings({ state: reversed.state })).toEqual(report);
  expect(report.findings).toHaveLength(16);
  const byCode = (code: string) => report.findings.filter(item => item.code === code);
  const cycles = byCode("Cycle");
  expect(cycles.map(item => item.subject)).toEqual([subject(9), subject(10), subject(12)]);
  expect(cycles[1]).toMatchObject({ root: cycles[0]!.causeKey, parents: [cycles[0]!.causeKey] });
  expect(cycles[2]!.root).toBe(cycles[2]!.causeKey);
  const circular = byCode("#CIRC!");
  expect(circular).toHaveLength(4);
  expect(circular[0]).toMatchObject({ subject: subject(5), severity: "error", root: circular[0]!.causeKey });
  expect(circular[0]).not.toHaveProperty("parents");
  const pinned = circular.find(item => "sheetCell" in item.subject && item.subject.sheetCell.row === 9)!;
  expect(pinned).toMatchObject({ parents: [cycles[0]!.causeKey], root: cycles[0]!.causeKey });
  expect(circular[3]).toMatchObject({ subject: subject(11), parents: [pinned.causeKey], root: cycles[0]!.causeKey });
  const [a6, a7, a8] = byCode("#DIV/0!");
  expect(a6).toMatchObject({ subject: subject(6), severity: "error" });
  expect(a7).toMatchObject({ subject: subject(7), parents: [a6!.causeKey], root: a6!.causeKey });
  expect(a8).toMatchObject({ subject: subject(8), parents: [a7!.causeKey], root: a6!.causeKey });
  expect(byCode("NumericText").map(item => item.subject)).toEqual([subject(3), subject(4), subject(13), subject(14)]);
  expect(byCode("NumericText").every(item => item.severity === "warning")).toBe(true);
  const reads = byCode("FormulaReadsEmpty");
  expect(reads).toHaveLength(2);
  expect(reads[0]!.causeKey).not.toBe(reads[1]!.causeKey);
  reads.forEach((item, index) => {
    expect(item).toMatchObject({
      severity: "warning", subject: subject(1), evidence: [{ related: { subject: subject(1, index + 2) } }],
    });
  });
  expect(canonical(report)).not.toContain("=1/0");
});

it("traces actual direct, named, computed and range reads but not blank probes, skipped branches or caught causes", () => {
  const kit = createSheetKit(packaged("tier3_full"));
  const { state } = kit.apply({
    ...kit.init({ ctx, names: [{ name: "Tax", formula: "=E5" }] }), ctx, baseTx: "0",
    edits: [
      set(1, "=IF(TRUE,1,E1)"), set(2, "=ISBLANK(E2)"), set(3, "=IF(ISBLANK(E3),1,E3)"),
      set(4, '=INDIRECT("E4")'), set(5, "=Tax"), set(6, "=ISBLANK(E6)+E6"),
      set(7, "=SUM(E7:E9)"), set(8, "=INDEX(E7:E9,2)"), set(9, "=IFERROR(42,E9)"),
      set(10, "=SUM(A11:A12)"), set(11, "=A12+1"), set(12, "=1/0"),
      set(13, "=IFERROR(A11,1/0)"), set(14, "=IF(ISERROR(A11),1/0,0)"),
      set(15, "=IF(FALSE,A15,#CIRC!)"),
    ],
  });
  const { coverage, findings } = kit.findings({ state });
  expect(coverage).toEqual({ kind: "complete" });
  expect(findings.filter(item => item.code === "FormulaReadsEmpty").map(item => item.subject)).toEqual([
    subject(4), subject(5), subject(6), subject(8),
  ]);
  const [a12, a11, a10, a13, a14] = findings.filter(item => item.code === "#DIV/0!");
  expect(a12).toMatchObject({ subject: subject(12) });
  expect(a11).toMatchObject({ parents: [a12!.causeKey] });
  expect(a10).toMatchObject({ subject: subject(10), parents: [a11!.causeKey], root: a12!.causeKey });
  for (const own of [a13!, a14!, findings.find(item => item.code === "#CIRC!")!]) {
    expect(own).not.toHaveProperty("parents");
    expect(own.root).toBe(own.causeKey);
  }
});

it("tracks forwarded values through spills and cached ranges, not independent errors with matching codes", () => {
  const kit = createSheetKit(packaged("tier3_full"));
  const { state } = kit.apply({
    ...kit.init(init), ctx, baseTx: "0",
    edits: [
      set(1, "#N/A"), set(2, "=1/0"), set(3, "=NA(A1)"),
      set(4, "#ERROR!"), set(5, "=ABS(A4,0)"), set(6, "=ABS(A2)"),
      set(1, "=A1:A2", 2), set(1, "=B2", 3), set(2, "=ROUND(C1,0)", 3),
      set(1, "=ISBLANK(F1:F2)", 4), set(1, "=F1:F2", 5),
      set(3, "=ISBLANK(F1:F2)", 4), set(3, "=F1:F2", 5),
    ],
  });
  const { findings, coverage } = kit.findings({ state });
  expect(coverage).toEqual({ kind: "complete" });
  const at = (row: number, col = 1) => findings.find(item =>
    "sheetCell" in item.subject && item.subject.sheetCell.row === row && item.subject.sheetCell.col === col)!;
  expect(at(3)).toMatchObject({ code: "#N/A", root: at(3).causeKey });
  expect(at(5)).toMatchObject({ code: "#ERROR!", root: at(5).causeKey });
  expect(at(6)).toMatchObject({ root: at(2).causeKey });
  expect(at(1, 2)).toMatchObject({ parents: [at(1).causeKey] });
  expect(at(2, 2)).toMatchObject({ parents: [at(2).causeKey] });
  expect(at(1, 3)).toMatchObject({ parents: [at(2, 2).causeKey], root: at(2).causeKey });
  expect(at(2, 3)).toMatchObject({ parents: [at(1, 3).causeKey], root: at(2).causeKey });
  expect(findings.filter(item => item.code === "FormulaReadsEmpty").map(item => item.subject)).toEqual([
    subject(1, 5), subject(3, 5),
  ]);
});

it("audits sparse 1,200-row lookup, criteria and array ranges completely", () => {
  const kit = createSheetKit(packaged("tier3_full"));
  const lookups = [
    "=VLOOKUP(2,A1:B1200,2,FALSE)", "=XLOOKUP(2,A1:A1200,B1:B1200)", "=INDEX(B1:B1200,MATCH(2,A1:A1200,0))",
    "=INDEX(B1:B1200,XMATCH(2,A1:A1200))", "=SUMIF(A1:A1200,2,B1:B1200)", "=SUMIFS(B1:B1200,A1:A1200,2)",
    "=MAXIFS(B1:B1200,A1:A1200,2)", "=SUMPRODUCT(A1:A1200,B1:B1200)", "=COUNTIF(A1:A1200,2)", "=COUNTBLANK(A1:A1200)",
  ];
  const base = [set(1, "1"), set(1, "10", 2), set(2, "2"), set(2, "20", 2)];
  const { state } = kit.apply({ ...kit.init(init), ctx, baseTx: "0", edits: [...base, ...lookups.map((f, i) => set(i + 1, f, 4))] });
  expect(kit.findings({ state })).toEqual({ version: 1, coverage: { kind: "complete" }, findings: [] });
  const next = kit.apply({ state, ctx, baseTx: "1", edits: [
    set(20, "=SUM((A1:A1200>1)*B1:B1200)", 4), set(21, "=VLOOKUP(E21,A1:B1200,2,TRUE)", 4),
  ] });
  const report = kit.findings({ state: next.state });
  expect(report.coverage).toEqual({ kind: "complete" });
  const reads = report.findings.filter(item => item.code === "FormulaReadsEmpty");
  expect(reads.map(item => [item.subject, item.evidence])).toEqual([
    [subject(20, 4), [{ related: { subject: { sheetRange: { sheetId: 1, r1: 1, c1: 1, r2: 1200, c2: 1 } } } },
      { quantity: { unit: "blankCells", value: "1198" } }]],
    [subject(20, 4), [{ related: { subject: { sheetRange: { sheetId: 1, r1: 1, c1: 2, r2: 1200, c2: 2 } } } },
      { quantity: { unit: "blankCells", value: "1198" } }]],
    [subject(21, 4), [{ related: { subject: subject(21, 5) } }]],
  ]);
});

it("keeps errors visible on incomplete snapshots and reports output truncation explicitly", () => {
  const kit = createSheetKit(packaged("tier0_calc"));
  const { state } = kit.apply({ ...kit.init(init), ctx, baseTx: "0", edits: [set(1, "#CIRC!")] });
  expect(kit.findings({ state }).findings).toMatchObject([{ code: "#CIRC!", severity: "error" }]);
  const stale = structuredClone(state);
  stale.cells[0]!.input = "42";
  expect(kit.findings({ state: stale })).toMatchObject({
    coverage: { kind: "incomplete", reason: "StoredValueMismatch" }, findings: [{ code: "#CIRC!" }],
  });
  expect(() => kit.findings({ state: { ...state, cells: [...state.cells, ...state.cells] } }))
    .toThrowError(expect.objectContaining({ code: "InvalidRequest" }));
  const { state: many } = kit.apply({
    state, ctx, baseTx: "1", edits: Array.from({ length: 1024 }, (_, i) => set(i + 2, "=B1")),
  });
  const report = kit.findings({ state: many });
  expect(report.coverage).toMatchObject({ kind: "truncated", bound: 1024 });
  expect(report.findings).toHaveLength(1024);
  expect(report.findings[0]!.code).toBe("#CIRC!");
});

it("reports exhausted analysis work without declaring a clean snapshot", () => {
  const kit = createSheetKit(packaged("tier3_full"));
  const { state } = kit.apply({
    ...kit.init(init), ctx, baseTx: "0",
    edits: Array.from({ length: 12 }, (_, i) => set(i + 1, "=SUM(SEQUENCE(50000))")),
  });
  expect(kit.findings({ state }).coverage).toEqual({ kind: "truncated", reason: "EvaluationWork", bound: 1_000_000 });
});

it("reads a single authorized revision and never re-samples volatile context", async () => {
  let reads = 0;
  const book = createWorkbook({
    module: packaged("tier3_full"), sampleContext: () => ctx,
    authorize: ({ action }) => { if (action === "read") reads++; return true; },
  });
  await book.create({ requestId: "init" });
  await book.apply({ requestId: "before", baseTx: "0", edits: [set(1, "=IF(RAND()>0.6250940012102271,1,1/0)")] });
  await book.apply({ requestId: "after", baseTx: "1", edits: [set(1, "1", 2)] });
  reads = 0;
  expect(await book.findings({ at: "1" })).toEqual({ version: 1, coverage: { kind: "complete" }, findings: [] });
  expect(reads).toBe(1);
  expect(await book.findings()).toMatchObject({ coverage: { kind: "complete" }, findings: [{ code: "#DIV/0!" }] });
  expect(reads).toBe(2);
});
