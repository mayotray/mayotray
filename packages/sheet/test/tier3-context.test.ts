import { expect, it } from "vitest";
import { createSheetKit, createWorkbook, type Edit } from "../src/index.js";
import { packaged } from "./m5/peer.js";

const ctx = { clockMs: "1710052200000", seed: "41", timeZone: "America/New_York", tzVersion: "2026e" };
const a1 = { sheetId: 1, row: 1, col: 1 };
const set = (col: number, input: string): Edit => ({ op: "set", ...a1, col, input });

it("matches native Unicode regex, statistical and pre-epoch clock witnesses", () => {
  const kit = createSheetKit(packaged("tier3_full"));
  const beforeEpoch = { ...ctx, timeZone: "UTC", clockMs: "-1" };
  const { state } = kit.init({ names: [], ctx: beforeEpoch });
  const edits = [
    '=REGEXTEST("élan","(?i)^É")', '=REGEXTEST("élan","^[[:alpha:]]+$")',
    '=REGEXTEST("東京","^\\b\\w+\\b$")', '=REGEXEXTRACT("x\u00a0٣٤","\\s(\\d+)")',
    '=REGEXREPLACE("Été élève","(?i)\\bé","X")', "=FISHER(0.5)", "=NOW()",
  ].map((input, i) => set(i + 1, input));
  const result = kit.apply({ state, baseTx: "0", ctx: beforeEpoch, edits });
  expect(result.state.cells.map(cell => cell.value)).toEqual([
    ["boolean", true], ["boolean", false], ["boolean", true], ["text", "٣٤"], ["text", "Xté Xlève"],
    ["number", "3fe193ea7aad030a"], ["number", "40d8f83fffcf746f"],
  ]);
});

it("replays a named context through a DST jump without relying on a changed input", async () => {
  const module = packaged("tier3_full");
  const book = createWorkbook({ module });
  await book.create({ requestId: "init", ctx });
  await book.apply({
    requestId: "clock", baseTx: "0", ctx,
    edits: [set(1, "=HOUR(NOW())"), set(2, '=HOUR(NOW("UTC"))'), set(3, '=INFO("timezone")')],
  });
  const next = { ...ctx, clockMs: "1710055800000" };
  await book.apply({ requestId: "tick", baseTx: "1", ctx: next, edits: [] });
  const cold = createWorkbook({ module, storage: book.storage });
  const range = { ...a1, height: 1, width: 3 };
  expect(await cold.read({ ...range, at: "1" })).toStrictEqual({
    tx: "1", rows: [[["number", "3ff0000000000000"], ["number", "4018000000000000"], ["text", ctx.timeZone]]],
  });
  expect(await cold.read(range)).toStrictEqual({
    tx: "2", rows: [[["number", "4008000000000000"], ["number", "401c000000000000"], ["text", ctx.timeZone]]],
  });
  expect((await cold.snapshot()).state.ctx).toEqual(next);
});

it("admits only pinned zones and offsets, and only on the full tier", () => {
  for (const tier of ["tier0_calc", "tier1_table", "tier2_finance"]) {
    const kit = createSheetKit(packaged(tier));
    expect(() => kit.init({ names: [], ctx })).toThrowError(expect.objectContaining({ code: "InvalidContext" }));
  }
  const kit = createSheetKit(packaged("tier3_full"));
  for (const invalid of [{ timeZone: "unknown/zone" }, { timeZone: "+25:00" }, { tzVersion: "latest" }]) {
    expect(() => kit.init({ names: [], ctx: { ...ctx, ...invalid } }))
      .toThrowError(expect.objectContaining({ code: "InvalidContext" }));
  }
  const offset = { ...ctx, timeZone: "+05:30" };
  const { state } = kit.init({ names: [], ctx: offset });
  const applied = kit.apply({ state, baseTx: "0", ctx: offset, edits: [set(1, "=HOUR(NOW())")] });
  expect(applied.state.cells[0]!.value).toEqual(["number", "4028000000000000"]);
});
