import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonical, MemoryStorage, parseCanonical } from "@mayotray/host";
import { expect, it } from "vitest";
import { createSheetKit, createWorkbook, type Edit, type Snapshot } from "../src/index.js";

const doc = '["tenant","sheet","parity","1"]';
const ctx = { clockMs: "-9223372036854775808", seed: "9223372036854775807", timeZone: "UTC", tzVersion: "2026e" };
const names = [{ name: "Rate", formula: "=2" }];
const addr = (col: number) => ({ sheetId: 1, row: 1, col });
const set = (col: number, input: string): Edit => ({ op: "set", ...addr(col), input });
const area = { ...addr(1), height: 1, width: 8 };

function revision(state: Snapshot) {
  return { tx: state.tx, engine: state.engine, digest: createHash("sha256").update(canonical(state)).digest("hex") };
}

it.each(["tier0_calc", "tier1_table"] as const)("matches direct and hosted %s at every ordered prefix and refusal", async tier => {
  const bytes = readFileSync(new URL(`../dist/wasm/${tier}.wasm`, import.meta.url));
  const direct = createSheetKit(new WebAssembly.Module(bytes));
  const storage = new MemoryStorage();
  const open = (store: MemoryStorage, key = doc) => createWorkbook({
    module: new WebAssembly.Module(bytes), storage: store, doc: key, actor: "alice",
    sampleContext() { throw new Error("A pinned command or a read must not sample"); },
  });
  const workbook = open(storage);
  let { state } = direct.init({ names, ctx });
  const genesis = await workbook.create({ requestId: "create", names, ctx });
  expect(parseCanonical(genesis)).toStrictEqual({
    ok: true, value: { ...revision(state), changes: null, counts: { changedInputs: 0, recomputedDependents: 0 }, truncated: false },
  });

  async function compareSnapshot() {
    const expected = { revision: revision(state), state };
    expect(await workbook.snapshot()).toStrictEqual(expected);
    const cold = open(MemoryStorage.importBytes(storage.exportBytes()));
    expect(await cold.snapshot()).toStrictEqual(expected);
    expect(await cold.read(area)).toStrictEqual(direct.read({ ...area, state }));
    expect(await cold.integrity()).toStrictEqual(direct.integrity({ state }));
  }

  async function apply(edits: Edit[]) {
    const baseTx = state.tx;
    const requestId = `apply-${baseTx}`;
    const context = { ...ctx, clockMs: baseTx };
    const before = canonical(state);
    const result = direct.apply({ state, baseTx, ctx: context, edits });
    const receipt = await workbook.apply({ requestId, baseTx, ctx: context, edits });
    expect(canonical(state)).toBe(before);
    state = result.state;
    const { changedInputs, recomputedDependents } = result.diff;
    expect(receipt).toBe(canonical({
      ok: true, value: {
        ...revision(state), changes: result.diff, truncated: false,
        counts: { changedInputs: changedInputs.length, recomputedDependents: recomputedDependents.length },
      },
    }));
    const [entry] = await storage.range(doc, baseTx, state.tx);
    expect(entry).toMatchObject({
      tier, context: canonical(context), operation: canonical({ op: "apply", edits }),
      diff: canonical(result.diff), revision: revision(state),
    });
    expect(await workbook.changesSince({ tx: baseTx })).toStrictEqual({
      tx: state.tx, changes: [{ tx: state.tx, diff: result.diff }],
    });
    await compareSnapshot();
    return result.diff;
  }

  await compareSnapshot();
  const first = await apply([
    set(1, "999"), set(1, ""), set(1, "2"), set(2, "=A1*Rate"), set(3, '={TRUE,"α😀"}'),
    set(5, "=F1"), set(6, "=E1"), set(7, "=1/0"), set(8, "=IF(FALSE,H1,7)"),
    { op: "addSheet", sheetId: 37, name: "Été" },
    { op: "set", sheetId: 37, row: 1, col: 1, input: "'  e\u0301\n😀" },
  ]);
  const initial = state;
  expect(first.changedInputs).toHaveLength(8);
  expect(first.recomputedDependents).toStrictEqual([
    { ...addr(4), before: ["blank"], after: ["text", "α😀"], formulaHash: null },
  ]);
  expect(state.spills).toStrictEqual([{ ...addr(3), height: 1, width: 2 }]);
  expect(await workbook.integrity()).toStrictEqual({ cycles: [[addr(5), addr(6)], [addr(8)]] });
  expect((await workbook.read(area)).rows).toStrictEqual([[
    ["number", "4000000000000000"], ["number", "4010000000000000"], ["boolean", true], ["text", "α😀"],
    ["error", "#CIRC!"], ["error", "#CIRC!"], ["error", "#DIV/0!"], ["number", "401c000000000000"],
  ]]);
  expect(state.cells.at(-1)).toMatchObject({ input: "'  e\u0301\n😀", value: ["text", "  e\u0301\n😀"] });

  const [excluded, requiredTier] = tier === "tier0_calc" ? ["=ABS(1)", "tier1_table"] : ["=NPV(1,A1)", "tier2_finance"];
  for (const { edits, baseTx = state.tx, context = ctx, code, details } of [
    { edits: [set(1, "3")], baseTx: "0", code: "Conflict", details: { headTx: state.tx } },
    { edits: [set(1, "3")], context: { ...ctx, seed: "-1" }, code: "InvalidContext", details: {} },
    { edits: [set(1, "3"), set(0, "5")], code: "InvalidEdit", details: { editIndex: 1 } },
    { edits: [set(1, "3"), set(2, excluded), set(2, "0")], code: "CapabilityNotInstalled", details: { editIndex: 1, requiredTier } },
    { edits: [set(1, `=${"SUM(".repeat(65)}1${")".repeat(65)}`)], code: "FormulaNestingExceeded", details: { editIndex: 0 } },
  ]) {
    const requestId = `apply-${state.tx}`;
    const request = { edits, baseTx, ctx: context };
    const before = canonical(state);
    const image = storage.exportBytes();
    expect(() => direct.apply({ state, ...request })).toThrowError(expect.objectContaining({ code, details }));
    await expect(workbook.apply({ requestId, ...request })).rejects.toMatchObject({ code, details });
    expect(canonical(state)).toBe(before);
    expect(storage.exportBytes()).toEqual(image);
    expect(await storage.receipt(doc, requestId)).toBeNull();
    await compareSnapshot();
  }

  const shrunk = await apply([set(1, "3"), set(3, ""), set(6, "9")]);
  expect(shrunk.recomputedDependents.map(change => change.col)).toStrictEqual([2, 4, 5]);
  expect(state.spills).toStrictEqual([]);
  const unchanged = await apply([set(1, "3"), set(1, "3")]);
  expect(unchanged.changedInputs).toHaveLength(1);
  expect(unchanged.changedInputs[0]!.after).toStrictEqual(unchanged.changedInputs[0]!.before);
  expect(unchanged.recomputedDependents).toStrictEqual([]);
  expect(await apply([])).toMatchObject({ changedInputs: [], recomputedDependents: [] });
  if (tier === "tier1_table") {
    await apply([set(3, "=SORT({2,1},1,1,TRUE)")]);
    expect(state.spills).toStrictEqual([{ ...addr(3), height: 1, width: 2 }]);
  }

  const prior = state;
  const transition = direct.transition({ state: prior, baseTx: prior.tx, ctx, target: initial });
  const reverted = await workbook.revertTo({ requestId: "revert", baseTx: prior.tx, tx: initial.tx, ctx });
  expect(parseCanonical(reverted)).toMatchObject({ ok: true, value: { ...revision(transition.state), changes: transition.diff } });
  state = transition.state;
  await compareSnapshot();
  expect(await workbook.read({ ...area, at: prior.tx })).toStrictEqual(direct.read({ ...area, state: prior }));
  const target = '["tenant","sheet","fork","1"]';
  const forked = direct.fork({ state: initial });
  const fork = await workbook.fork({ requestId: "fork", at: initial.tx, target });
  expect(parseCanonical(fork)).toMatchObject({ ok: true, value: { ...revision(forked.state), sourceTx: initial.tx, changes: null } });
  expect(await open(storage, target).snapshot()).toStrictEqual({ ...forked, revision: revision(forked.state) });
  expect(await workbook.head()).toStrictEqual(revision(state));
});
