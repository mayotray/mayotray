import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createTable, float64, int64, tableWasmUrl } from "@mayotray/table";
import type { Edit } from "@mayotray/table";

const wasmUrl = tableWasmUrl;
assert(wasmUrl);
const bytes = readFileSync(wasmUrl);
const kernel = new WebAssembly.Module(bytes);
const table = createTable(kernel);
const ctx = { clockMs: "-1", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
const genesis = () => table.init({ ctx }).state;

it("exposes a zero-import packaged asset and accepts offset byte views as well as a compiled module", () => {
  expect(fileURLToPath(wasmUrl)).toBe(fileURLToPath(import.meta.resolve("@mayotray/table/wasm/table.wasm")));
  expect(WebAssembly.Module.imports(kernel)).toEqual([]);
  expect(table.info()).toEqual({
    abi: 1, kit: "mayotray.table", schema: 1, hooks: [],
    capabilities: ["apply", "fork", "init", "query", "queryView", "transition", "validate"],
  });
  const wrapped = new Uint8Array(bytes.length + 10);
  wrapped.set(bytes, 5);
  expect(createTable(wrapped.subarray(5, -5)).init({ ctx })).toEqual(table.init({ ctx }));
  expect(table.validate({ state: { ...genesis(), tx: "18446744073709551615" } })).toEqual({ tx: "18446744073709551615" });
  expect(() => table.init({ ctx: { ...ctx, timeZone: "America/Chicago" } })).toThrowError(
    expect.objectContaining({ code: "InvalidContext" }),
  );
});

it("preserves integers above JS safe range, bitwise signed zero, and sparse default versus null", () => {
  const large = int64(9007199254740993n);
  expect(large).toEqual(["int64", "9007199254740993"]);
  expect(float64(-0)).toEqual(["float64", "8000000000000000"]);
  for (const i of [9007199254740992, 1.5, -0, "02", "2\n", "9223372036854775808", -9223372036854775809n]) {
    expect(() => int64(i)).toThrow(RangeError);
  }
  const { state, diff } = table.apply({
    state: genesis(), baseTx: "0", ctx,
    edits: [
      { op: "createTable", name: "metrics", columns: [
        { name: "label", kind: ["text"], default: ["text", "new"] },
        { name: "units", kind: ["int64"], required: true },
        { name: "offset", kind: ["float64"] },
      ] },
      { op: "insertRow", table: "metrics", id: "b", values: { label: null, units: int64(1) } },
      { op: "insertRow", table: "metrics", id: "a", values: { units: large, offset: float64(-0) } },
    ],
  });
  expect(diff).toMatchObject({ v: 1, baseTx: "0", tx: "1", schemas: [{ table: "metrics", before: null }] });
  expect(diff.rows.map(row => row.id)).toEqual(["a", "b"]);
  expect(table.query({ state, table: "metrics" })).toEqual({
    tx: "1", rows: [
      { id: "a", cells: [
        { column: "label", value: ["text", "new"] },
        { column: "offset", value: ["float64", "8000000000000000"] },
        { column: "units", value: large },
      ] },
      { id: "b", cells: [{ column: "units", value: ["int64", "1"] }] },
    ],
  });
  expect(table.query({ state, table: "metrics", spec: { filter: ["isNull", "label"] } })).toEqual({
    tx: "1", rows: [{ id: "b", cells: [{ column: "units", value: ["int64", "1"] }] }],
  });
});

it("refuses a restricted parent deletion without partial edits, then clears only an optional setNull reference", () => {
  const parent: Edit = { op: "createTable", name: "projects", columns: [] };
  const deletion: Edit = { op: "deleteRow", table: "projects", id: "p1" };
  const { state } = table.apply({
    state: genesis(), baseTx: "0", ctx,
    edits: [
      parent,
      { op: "createTable", name: "tasks", columns: [
        { name: "main", kind: ["ref", "projects"] },
        { name: "related", kind: ["ref", "projects"], onDelete: "setNull" },
      ] },
      { op: "insertRow", table: "projects", id: "p1", values: {} },
      { op: "insertRow", table: "tasks", id: "t1", values: { main: ["ref", "p1"], related: ["ref", "p1"] } },
    ],
  });
  const unchanged = structuredClone(state);
  const ctx2 = { ...ctx, clockMs: "2" };
  expect(() => table.apply({
    state, baseTx: "1", ctx: ctx2,
    edits: [{ op: "insertRow", table: "projects", id: "p2", values: {} }, deletion],
  })).toThrowError(expect.objectContaining({ code: "ReferentialIntegrityViolation", details: { editIndex: 1 } }));
  expect(state).toStrictEqual(unchanged);

  const result = table.apply({
    state, baseTx: "1", ctx: ctx2, edits: [
      { op: "updateRow", table: "tasks", id: "t1", patch: [{ column: "main", value: null }] },
      deletion,
    ],
  });
  expect(result.diff.rows).toEqual([
    { table: "projects", id: "p1", before: { id: "p1", cells: [] }, after: null },
    { table: "tasks", id: "t1", before: unchanged.tables[1]?.rows[0], after: { id: "t1", cells: [] } },
  ]);
  expect(result.state.tx).toBe("2");
  expect(table.fork({ state: result.state }).state).toEqual({ ...result.state, tx: "0" });
  expect(table.transition({ state: result.state, baseTx: "2", ctx, target: state }).state).toEqual({ ...state, tx: "3" });
});

it("sorts ties by row id, evaluates saved views and grouped queries, and refuses aggregate overflow", () => {
  const { state } = table.apply({
    state: genesis(), baseTx: "0", ctx, edits: [
      { op: "createTable", name: "measurements", columns: [
        { name: "kind", kind: ["select", ["A", "B"]] },
        { name: "value", kind: ["int64"] },
      ] },
      { op: "insertRow", table: "measurements", id: "z", values: { kind: ["select", "B"], value: int64(1) } },
      { op: "insertRow", table: "measurements", id: "x", values: { kind: ["select", "A"], value: int64(1) } },
      { op: "insertRow", table: "measurements", id: "y", values: { kind: ["select", "B"], value: int64(9223372036854775807n) } },
      { op: "defineView", table: "measurements", view: { name: "small", filter: ["lt", "value", int64(2)],
        sort: [{ column: "value", direction: "desc" }], select: ["kind"], limit: 1 } },
    ],
  });
  expect(table.queryView({ table: "measurements", name: "small", state })).toEqual({
    tx: "1", rows: [{ id: "x", cells: [{ column: "kind", value: ["select", "A"] }] }],
  });
  expect(table.query({ table: "measurements", state, spec: {
    groupBy: ["kind"], aggregates: [{ name: "n", op: "count" }], sort: [{ column: "n", direction: "desc" }],
  } })).toEqual({ tx: "1", groups: [
    { keys: [["select", "B"]], values: [int64(2)] },
    { keys: [["select", "A"]], values: [int64(1)] },
  ] });
  expect(() => table.query({ table: "measurements", state, spec: {
    groupBy: ["kind"], aggregates: [{ name: "sum", op: "sum", column: "value" }],
  } })).toThrowError(expect.objectContaining({ code: "AggregateOverflow" }));
});
