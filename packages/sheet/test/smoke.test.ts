import { readFileSync } from "node:fs";
import { canonical, MemoryStorage, parseCanonical, run, type EngineReply } from "@mayotray/host";
import { Ajv } from "ajv";
import { describe, expect, it, vi } from "vitest";
import {
  applyPatch, createWorkbook, diffRows, fromRows, Refusal, toRows,
  type Cell, type Ctx, type Snapshot,
} from "../src/index.js";

const schema: object = JSON.parse(readFileSync(new URL("../contract/v1.schema.json", import.meta.url), "utf8"));
const examples: unknown[] = JSON.parse(readFileSync(new URL("../contract/v1.examples.json", import.meta.url), "utf8"));
const ajv = new Ajv({ strict: true });
const validate = ajv.compile(schema);

const ctx: Ctx = { clockMs: "-9223372036854775808", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
const anchor = { sheetId: 1, row: 2, col: 1 };
const literal: Cell = {
  sheetId: 37, row: 1048576, col: 16384, kind: "literal", anchor: null,
  input: "'  α\n😀", value: ["text", "  α\n😀"],
};
const source: Snapshot = {
  schema: 1, engine: "mayotray.sheet/1", tx: "0", calcTx: "18446744073709551615",
  ctx, locale: "en", dateSystem: "1900",
  sheets: [{ sheetId: 1, name: "Sheet1" }, { sheetId: 37, name: "Side" }, { sheetId: 2, name: "Last" }],
  names: [{ name: "Ａ", formula: "=1" }, { name: "𐐀", formula: "=2" }],
  cells: [
    { ...anchor, kind: "formula", input: "=B20:B21", value: ["blank"], anchor: null },
    { sheetId: 1, row: 3, col: 1, kind: "spill", input: null, value: ["blank"], anchor },
    { sheetId: 1, row: 10, col: 1, kind: "formula", input: "= -0", value: ["number", "8000000000000000"], anchor: null },
    literal,
  ],
  spills: [{ ...anchor, height: 2, width: 1 }],
};

function* records(value: unknown): Generator<Record<string, unknown>> {
  if (!value || typeof value !== "object") return;
  if (!Array.isArray(value)) yield value as Record<string, unknown>;
  for (const child of Object.values(value)) yield* records(child);
}

describe("sheet v1 wire contract", () => {
  it("validates each example and closes every nested record", () => {
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) {
      const message = parseCanonical(canonical(example));
      expect(validate(message), ajv.errorsText(validate.errors)).toBe(true);
      for (const record of records(message)) {
        record.unknown = 0;
        expect(validate(message)).toBe(false);
        delete record.unknown;
      }
    }
  });

  it("keeps all 64 bits and rejects noncanonical or overflowing decimals", () => {
    const window = (tx: unknown) => validate({ v: 1, op: "brain.window", after: "0", through: tx });
    const init = (clockMs: unknown, seed: unknown) =>
      validate({ v: 1, op: "init", names: [], ctx: { ...ctx, clockMs, seed } });
    expect(window("18446744073709551615")).toBe(true);
    expect(window("18446744073709551616")).toBe(false);
    expect(init("-9223372036854775808", "9223372036854775807")).toBe(true);
    expect(init("9223372036854775807", "9007199254740993")).toBe(true);
    expect(init("-9223372036854775809", "0")).toBe(false);
    expect(init("9223372036854775808", "0")).toBe(false);
    expect(init("0", "9223372036854775808")).toBe(false);
    expect(init("0", "-1")).toBe(false);
    for (const bad of ["-0", "+1", "00", "01", " 1", "1\n", "0.0", "1e1", "", 1, null]) {
      expect(window(bad)).toBe(false);
      expect(init(bad, "0")).toBe(false);
      expect(init("0", bad)).toBe(false);
    }
  });

  it("bounds edits, tab names, addresses and typed value tuples", () => {
    const apply = (edits: unknown[]) => validate({ v: 1, op: "apply", state: source, baseTx: "0", ctx, edits });
    const tab = { op: "addSheet", sheetId: 4294967295, name: "😀".repeat(31) };
    const clear = { op: "set", sheetId: 1, row: 1048576, col: 16384, input: "" };
    expect(apply([tab, clear])).toBe(true);
    for (const name of ["", tab.name + "x", "\ud800", ..."\\/*?:[]"]) {
      expect(apply([{ ...tab, name }])).toBe(false);
    }
    for (const bounds of [{ sheetId: 0 }, { sheetId: 4294967296 }, { row: 1048577 }, { col: 16385 }, { row: 1.5 }]) {
      expect(apply([{ ...clear, ...bounds }])).toBe(false);
    }
    expect(apply(Array(4096).fill(clear))).toBe(true);
    expect(apply(Array(4097).fill(clear))).toBe(false);
    for (const bad of [["blank", null], ["number", 1], ["number", "ff"], ["error", "#BAD!"], ["text", "x".repeat(32768)]]) {
      expect(validate({ v: 1, ok: true, value: { tx: "1", rows: [[bad]] } })).toBe(false);
    }
  });

  it("distinguishes authored cells from spill occupancy and typed refusals", () => {
    const validCell = (cell: unknown) =>
      validate({ v: 1, op: "validate", state: { ...source, cells: [cell] } });
    expect(validCell({ ...literal, input: "" })).toBe(false);
    expect(validCell({ ...literal, anchor })).toBe(false);
    expect(validCell({ ...literal, kind: "spill", input: null })).toBe(false);
    expect(validCell({ ...literal, kind: "spill", anchor })).toBe(false);
    expect(validate({ v: 1, ok: false, code: "Unknown", details: {} })).toBe(false);
    expect(validate({ v: 1, ok: false, code: "Conflict", details: {} })).toBe(false);
    expect(validate({ v: 1, ok: false, code: "InvalidEdit", details: { editIndex: 4096 } })).toBe(false);
  });
});

describe("portable sheet rows", () => {
  it("recovers numeric cell order, UTF-8 names, tab ordinals and exact bits from shuffled rows", () => {
    const rows = toRows(source);
    expect(rows).toContainEqual({ relation: "tab", key: "[37]", body: '{"name":"Side","ordinal":1,"sheetId":37}' });
    expect(rows).toContainEqual({ relation: "cell", key: "[37,1048576,16384]", body: canonical(literal) });
    expect(rows.filter(row => row.relation === "meta").map(row => row.key)).toEqual(["[]"]);
    expect(fromRows(rows.toReversed())).toStrictEqual(source);
    expect(diffRows(rows, rows.toReversed())).toEqual([]);
  });

  it("replays and reverses a formula clear, tab removal and reshaped blank spill", () => {
    const target: Snapshot = {
      ...source, tx: "1", calcTx: "1", ctx: { ...ctx, clockMs: "17" },
      sheets: source.sheets.slice(0, 2),
      cells: [
        { ...anchor, kind: "formula", input: "=B20:C20", value: ["blank"], anchor: null },
        { sheetId: 1, row: 2, col: 2, kind: "spill", input: null, value: ["blank"], anchor },
        literal,
      ],
      spills: [{ ...anchor, height: 1, width: 2 }],
    };
    const before = toRows(source);
    const after = toRows(target);
    const patch = diffRows(before, after);
    expect(patch.map(({ relation, key }) => [relation, key])).toEqual([
      ["cell", "[1,10,1]"], ["cell", "[1,2,1]"], ["cell", "[1,2,2]"], ["cell", "[1,3,1]"],
      ["meta", "[]"], ["spill", "[1,2,1]"], ["tab", "[2]"],
    ]);
    const replayed = applyPatch(before, patch);
    expect(replayed).toStrictEqual(after);
    expect(fromRows(replayed)).toStrictEqual(target);
    const inverse = patch.map(change => ({ ...change, before: change.after, after: change.before }));
    expect(applyPatch(replayed, inverse)).toStrictEqual(before);
    expect(fromRows(before)).toStrictEqual(source);
    expect(() => applyPatch(after, patch)).toThrow(/before-image/);
    expect(() => applyPatch(before, patch.toReversed())).toThrow(/sorted/);
  });

  it("rejects missing, duplicated and mismatched row identities", () => {
    const rows = toRows(source);
    expect(() => toRows({ ...source, cells: [...source.cells, literal] })).toThrow();
    expect(() => fromRows(rows.filter(row => row.relation !== "meta"))).toThrow();
    expect(() => fromRows(rows.filter(row => row.relation !== "tab" || row.key !== "[37]"))).toThrow();
    expect(() => fromRows([...rows, ...rows])).toThrow();
    expect(() => fromRows([...rows, { relation: "cell", key: "[1,1,1]", body: canonical(literal) }])).toThrow();
    expect(() => fromRows(rows.map(row => row.relation === "meta" ? { ...row, body: canonical(source) } : row))).toThrow();
  });
});

it.each([
  { tier: "tier0_calc", file: new URL("../dist/wasm/tier0_calc.wasm", import.meta.url) },
  { tier: "tier1_table", file: new URL("../dist/wasm/tier1_table.wasm", import.meta.url) },
  { tier: "tier2_finance", file: new URL("../dist/wasm/tier2_finance.wasm", import.meta.url) },
])("opens the packaged $tier module through createWorkbook", async ({ tier, file }) => {
  const module = new WebAssembly.Module(readFileSync(file));
  expect(WebAssembly.Module.imports(module)).toEqual([]);
  const workbook = createWorkbook({ module });
  const info = workbook.info();
  expect(info).toStrictEqual({ abi: 1, schema: 1, engine: "mayotray.sheet/1", tier, tzVersion: "2026e" });
  expect(validate({ v: 1, ok: true, value: info })).toBe(true);
  const { state } = workbook.kit.init({ names: [], ctx });
  expect(state).toStrictEqual({
    schema: 1, engine: "mayotray.sheet/1", tx: "0", calcTx: "0", ctx, locale: "en", dateSystem: "1900",
    sheets: [{ sheetId: 1, name: "Sheet1" }], names: [], cells: [], spills: [],
  });
  expect(workbook.storage).toBeInstanceOf(MemoryStorage);
  const receipt = parseCanonical(await workbook.create({ requestId: "create", ctx }));
  expect(receipt).toStrictEqual({
    ok: true, value: { ...await workbook.head(), changes: null, counts: { changedInputs: 0, recomputedDependents: 0 }, truncated: false },
  });
  expect((await workbook.snapshot()).state).toStrictEqual(state);
  await workbook.apply({ requestId: "empty", baseTx: "0", edits: [] });
  const sampled = await workbook.snapshot();
  expect(sampled.state.tx).toBe("1");
  expect(validate({ v: 1, op: "validate", state: sampled.state })).toBe(true);
  await expect(createWorkbook({ module }).head()).rejects.toMatchObject({ code: "Conflict", details: { headTx: null } });
  expect(workbook.brain.window({ after: "0", through: "1" })).toEqual({ after: "0", through: "1", count: 1 });
  for (const [index, example] of examples.entries()) {
    if (!example || typeof example !== "object" || !("op" in example)) continue;
    const bytes = run(module, new TextEncoder().encode(canonical(example)));
    let expected = examples[index + 1];
    if (example.op === "info") expected = { v: 1, ok: true, value: info };
    if (example.op === "fork") {
      const input = example as { op: string; state: Snapshot };
      expected = { v: 1, ok: true, value: { state: { ...input.state, tx: "0" } } };
    }
    if (example.op === "transition") {
      const input = example as { op: string; state: Snapshot; target: Snapshot; ctx: Ctx };
      expected = {
        v: 1, ok: true, value: {
          state: { ...input.target, tx: "2", calcTx: "2", ctx: input.ctx },
          diff: {
            v: 1, baseTx: "1", tx: "2", changedInputs: [], recomputedDependents: [],
            sheetsBefore: input.state.sheets, sheetsAfter: input.target.sheets, namesBefore: [], namesAfter: [],
          },
        },
      };
    }
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    expect(text, String(example.op)).toBe(canonical(expected));
    expect(validate(parseCanonical(text)), ajv.errorsText(validate.errors)).toBe(true);
  }
});

it("authorizes the configured document and actor before returning a stored receipt", async () => {
  const module = new WebAssembly.Module(readFileSync(new URL("../dist/wasm/tier0_calc.wasm", import.meta.url)));
  const storage = new MemoryStorage();
  const doc = '["tenant","sheet","protected","1"]';
  const options = { module, storage, doc, actor: "alice" };
  const command = { requestId: "create", ctx };
  await createWorkbook(options).create(command);
  const authorize = vi.fn(() => false);
  const receipt = vi.spyOn(storage, "receipt");
  await expect(createWorkbook({ ...options, authorize }).create(command)).rejects.toMatchObject({ code: "Forbidden" });
  expect(authorize).toHaveBeenCalledExactlyOnceWith({ doc, actor: "alice", action: "create" });
  expect(receipt).not.toHaveBeenCalled();
});

it("refuses malformed SDK inputs without coercion, field injection or poisoning the next call", () => {
  const module = new WebAssembly.Module(readFileSync(new URL("../dist/wasm/tier0_calc.wasm", import.meta.url)));
  const { kit } = createWorkbook({ module });
  for (const extra of [{ v: 1 }, { op: "info" }, { unknown: 1 }, { invalid: 0.5 }, { invalid: "\ud800" }]) {
    const request = { names: [], ctx, ...extra };
    expect(() => kit.init(request)).toThrowError(new Refusal("InvalidRequest", {}));
  }
  expect(() => kit.init({ names: [], ctx: { ...ctx, seed: "9223372036854775808" } }))
    .toThrowError(expect.objectContaining({ name: "Refusal", code: "InvalidContext", details: {} }));
  const { state } = kit.init({ names: [], ctx });
  expect(() => kit.validate({ state: { ...state, tx: "01" } })).toThrowError(new Refusal("InvalidRequest", {}));
  expect(kit.validate({ state })).toStrictEqual({ tx: "0" });
});

it("rejects canonical envelopes with malformed sheet payloads instead of exposing them as results or refusals", async () => {
  const module = new WebAssembly.Module(readFileSync(new URL("../dist/wasm/tier0_calc.wasm", import.meta.url)));
  const { kit } = createWorkbook({ module });
  const { state } = kit.init({ names: [], ctx });
  const apply = () => kit.apply({ state, baseTx: "0", ctx, edits: [{ op: "set", ...anchor, input: "1" }] });
  const { state: next, diff } = apply();
  const transport = vi.spyOn(await import("@mayotray/host"), "runReply");
  try {
    const reject = (reply: EngineReply) => {
      transport.mockReturnValueOnce(reply);
      expect(apply).toThrowError(expect.objectContaining({ name: "EngineError", code: "EngineProtocol" }));
    };
    for (const value of [
      { tx: "1" }, { state: next, diff, extra: 0 }, { state: next, diff: { ...diff, tx: "0" } },
      { state: { ...next, cells: [{ ...next.cells[0], value: ["number", "00"] }] }, diff },
      { state: next, diff: { ...diff, changedInputs: [{ ...diff.changedInputs[0], formulaHash: "!" }] } },
    ]) reject({ v: 1, ok: true, value });
    reject({ v: 1, ok: false, code: "Unknown", details: {} });
    reject({ v: 1, ok: false, code: "InvalidEdit", details: { editIndex: 4096 } });
    reject({ v: 1, ok: false, code: "CapabilityNotInstalled", details: {} });
  } finally {
    transport.mockRestore();
  }
});

it("checks area, batch and canonical snapshot budgets before dispatch", () => {
  const module = new WebAssembly.Module(readFileSync(new URL("../dist/wasm/tier0_calc.wasm", import.meta.url)));
  const { kit } = createWorkbook({ module });
  const read = (height: number) => kit.read({ state: source, ...anchor, height, width: 100 });
  const set = { op: "set" as const, ...anchor, input: "" };
  const apply = (count: number) => kit.apply({ state: source, baseTx: source.tx, ctx, edits: Array(count).fill(set) });
  const dense = read(100);
  expect(dense.tx).toBe(source.tx);
  expect(dense.rows).toHaveLength(100);
  expect(dense.rows.every(row => row.length === 100)).toBe(true);
  const accepted = apply(4096);
  expect(accepted.state.tx).toBe("1");
  expect(accepted.diff.changedInputs).toStrictEqual([{ ...anchor, before: ["blank"], after: ["blank"], formulaHash: null }]);
  const oversized = { ...source, names: [{ name: "Rate", formula: "x".repeat(4 * 1024 * 1024) }] };
  for (const action of [() => read(101), () => apply(4097), () => kit.validate({ state: oversized })]) {
    expect(action).toThrowError(expect.objectContaining({ code: "LimitExceeded" }));
  }
  expect(() => kit.apply({ state: source, baseTx: "0", ctx, edits: [set, { ...set, col: 0 }] }))
    .toThrowError(expect.objectContaining({ code: "InvalidEdit", details: { editIndex: 1 } }));
});
