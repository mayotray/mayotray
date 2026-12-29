import { canonical } from "@mayotray/host";
import type { Cell, Snapshot, Table } from "@mayotray/sql";
import { loadSql, loadSqlWasm } from "@mayotray/sql/node";
import { expect, it } from "vitest";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const client = loadSql();
const empty = client.init({ ctx }).state;
const int = (n: number): Cell => ({ kind: "i64Decimal", value: String(n) });
const text = (value: string): Cell => ({ kind: "text", value });
const rows = (n: number, values: (i: number) => Cell[]) =>
  Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(5, "0"), values: values(i) }));
const orders = (n: number): Table => ({
  name: "orders",
  columns: [
    { name: "id", type: "i64" }, { name: "customer_id", type: "i64" },
    { name: "region", type: "text" }, { name: "amount", type: "i64" },
  ],
  rows: rows(n, i => [int(i), int(i % 200), text(`r${i % 8}`), int(i + 1)]),
});
const customers: Table = {
  name: "customers",
  columns: [{ name: "id", type: "i64" }, { name: "region", type: "text" }, { name: "segment", type: "text" }],
  rows: rows(1000, i => [int(i), text(`r${i % 4}`), text(`s${i % 3}`)]),
};

it("binds positional cells in expression and page positions without substituting quoted or commented markers", () => {
  const state = { ...empty, sql_tables: [orders(8)] };
  const sql = `SELECT '?' AS "Question?", ? AS CustomerName, id FROM orders /* ? */ WHERE amount > ? ORDER BY id LIMIT ? OFFSET ?`;
  const params = [text("a' OR 1=1; --"), int(3), int(1), int(1)];
  expect(client.query({ state, sql, params })).toEqual({
    tx: state.tx, columns: ["Question?", "CustomerName", "id"], rows: [[text("?"), params[0], int(4)]],
  });
  expect(client.explain({ state, sql, params }).dependencies).toEqual(["orders"]);
  for (const params of [[], [int(1), int(2)]]) {
    expect(() => client.query({ state, sql: "SELECT ?", params })).toThrow(expect.objectContaining({
      code: "InvalidQuery", details: { reason: "parameterCount", observed: params.length, limit: 1 },
    }));
  }
  expect(() => client.query({ state, sql: "SELECT (" })).toThrow(expect.objectContaining({
    code: "InvalidQuery", details: { reason: "syntax", observed: 8, limit: 8 },
  }));
  expect(() => client.query({ state, sql: " ".repeat(16385) })).toThrow(expect.objectContaining({
    code: "LimitExceeded", details: { reason: "sqlBytes", observed: 16385, limit: 16384 },
  }));
});

function benchmark(state: Snapshot, sql: string) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(loadSqlWasm()));
  const wasm = instance.exports as {
    __wasm_call_ctors(): void;
    memory: WebAssembly.Memory;
    blood_alloc(length: number, alignment: number): number;
    blood_free(ptr: number, length: number): void;
    mayotray_run(input: number, length: number, output: number, capacity: number): number;
  };
  wasm.__wasm_call_ctors();
  const input = new TextEncoder().encode(canonical({ op: "query", v: 1, state, sql }));
  const capacity = Math.min(8 * 1024 ** 2, Math.max(65536, input.length * 3));
  const ptr = wasm.blood_alloc(input.length, 16);
  const out = wasm.blood_alloc(capacity, 16);
  try {
    new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
    const samples: number[] = [];
    let length = 0;
    for (let i = 0; i < 4; i++) {
      const start = performance.now();
      length = wasm.mayotray_run(ptr, input.length, out, capacity);
      if (i) samples.push(performance.now() - start);
    }
    expect(length).toBeGreaterThan(0);
    expect(length).toBeLessThanOrEqual(capacity);
    const result = JSON.parse(new TextDecoder().decode(new Uint8Array(wasm.memory.buffer, out, length)));
    expect(result.ok).toBe(true);
    expect(wasm.memory.buffer.byteLength).toBeLessThan(64 * 1024 ** 2);
    console.info({ sql, medianMs: samples.sort((a, b) => a - b)[1], pages: wasm.memory.buffer.byteLength / 65536 });
    return result.value.rows as Cell[][];
  } finally {
    wasm.blood_free(out, capacity);
    wasm.blood_free(ptr, input.length);
  }
}

it("joins 5,000 × 1,000 in source order, probes composite keys and pushes filters before fan-out", () => {
  const state = { ...empty, sql_tables: [customers, orders(5000)] };
  const join = "FROM orders o JOIN customers c ON c.id = o.customer_id";
  const result = benchmark(state, `SELECT o.region, COUNT(*), SUM(o.amount) ${join} GROUP BY o.region ORDER BY o.region`);
  expect(result).toEqual(Array.from({ length: 8 }, (_, i) => [text(`r${i}`), int(625), int(625 * (i + 1 + 2496))]));
  expect(client.query({ state, sql: `SELECT COUNT(*) ${join} AND c.region = o.region` }).rows).toEqual([[int(2500)]]);
  const cross = "SELECT COUNT(*) FROM orders o CROSS JOIN customers c WHERE o.id < 10 AND c.id < 20";
  expect(client.query({ state, sql: cross }).rows).toEqual([[int(200)]]);
  expect(() => client.query({ state, sql: "SELECT * FROM orders CROSS JOIN customers" })).toThrow(
    expect.objectContaining({ code: "LimitExceeded", details: { reason: "joinPairs", observed: 5000000, limit: 250000 } }),
  );
}, 20000);

it.each([5000, 8000])("computes every prefix of a %i-row running frame", n => {
  const data = benchmark({ ...empty, sql_tables: [orders(n)] },
    "SELECT id, SUM(amount) OVER (ORDER BY id ROWS UNBOUNDED PRECEDING) AS running FROM orders ORDER BY id");
  expect(data).toEqual(Array.from({ length: n }, (_, i) => [int(i), int((i + 1) * (i + 2) / 2)]));
}, 20000);

it("reads materialized cells without running saved expressions, and refreshes dirty results once", () => {
  const table = orders(5000);
  const { state } = client.apply({ state: empty, baseTx: empty.tx, ctx, edits: [
    { op: "putTable", table },
    { op: "saveView", name: "report", sql: "SELECT id, amount + 1 AS next FROM orders" },
  ] });
  expect(benchmark(state, "SELECT COUNT(*) FROM report")).toEqual([[int(5000)]]);
  const prior = table.rows[0]!;
  const huge: Cell = { kind: "i64Decimal", value: "9223372036854775807" };
  const changed = { ...prior, values: [...prior.values.slice(0, 3), huge] };
  const detached = { ...state, sql_tables: [{ ...table, rows: [changed, ...table.rows.slice(1)] }] };
  expect(() => client.validate({ state: detached })).toThrow(expect.objectContaining({ code: "Overflow" }));
  expect(() => client.query({ state: detached, sql: "SELECT next FROM report" })).toThrow(expect.objectContaining({ code: "Overflow" }));
  expect(benchmark(detached, "SELECT COUNT(*) FROM orders")).toEqual([[int(5000)]]);
  const imported = structuredClone(state);
  expect(client.query({ state: imported, sql: "SELECT next FROM report WHERE id=0" }).rows).toEqual([[int(2)]]);
  Object.assign(imported.sql_views[0]!.rows[0]![1]!, int(9999));
  expect(() => client.query({ state: imported, sql: "SELECT * FROM report" })).toThrow(expect.objectContaining({ code: "InvalidRequest" }));
  const updated = client.apply({ state, baseTx: state.tx, ctx, edits: [
    { op: "upsert", table: table.name, row: { ...prior, values: [...prior.values.slice(0, 3), int(10)] } },
  ] });
  expect(updated.diff.recomputedDependents.map(c => c.element.named.key)).toEqual(["view/report"]);
  expect(updated.state.sql_views[0]!.rows[0]![1]).toEqual(int(11));
  expect(client.validate({ state: updated.state })).toEqual({ tx: updated.state.tx });
}, 20000);

it("accepts 16,384 rows and 131,072 stored cells within the frame and refuses the first excess", () => {
  const table: Table = {
    name: "metrics",
    columns: Array.from({ length: 8 }, (_, i) => ({ name: `c${i}`, type: "i64" })),
    rows: rows(16384, i => Array.from({ length: 8 }, (_, j) => int((i + j) % 1000))),
  };
  const { state } = client.apply({ state: empty, baseTx: empty.tx, ctx, edits: [{ op: "putTable", table }] });
  expect(benchmark(state, "SELECT COUNT(*) FROM metrics")).toEqual([[int(16384)]]);
  expect(() => client.apply({ state, baseTx: state.tx, ctx, edits: [
    { op: "saveView", name: "one", sql: "SELECT 1" },
  ] })).toThrow(expect.objectContaining({
    code: "LimitExceeded", details: { reason: "storedCells", observed: 131073, limit: 131072 },
  }));
  const more = { ...empty, sql_tables: [orders(16385)] };
  expect(() => client.validate({ state: more })).toThrow(expect.objectContaining({
    code: "LimitExceeded", details: { reason: "sourceRows", observed: 16385, limit: 16384 },
  }));
}, 30000);
