import { EngineError, canonical, loadEngine } from "@mayotray/host";
import { createLink } from "@mayotray/link";
import type { Scalar } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createSql, rowFromLink, rowToLink, SqlError } from "@mayotray/sql";
import type { Edit, Snapshot, Table } from "@mayotray/sql";
import { loadSql, loadSqlWasm } from "@mayotray/sql/node";
import { expect, it } from "vitest";

const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const client = loadSql();
const empty = client.init({ ctx }).state;
const int = (value: string) => ({ kind: "i64Decimal", value } as const);
const apply = (state: Snapshot, ...edits: Edit[]) => client.apply({ state, baseTx: state.tx, ctx, edits });
const items: Table = {
  name: "items", columns: [{ name: "units", type: "i64" }],
  rows: [{ id: "second", values: [int("7")] }, { id: "first", values: [int("2")] }],
};
const change = (key: string) => ({ element: { named: { namespace: "mayotray.sql", key } } });

it("loads a synchronous client from bytes or a compiled module and discovers the ABI", () => {
  const wasm = new WebAssembly.Module(loadSqlWasm());
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  expect(WebAssembly.Module.exports(wasm)).toHaveLength(6);
  expect(createSql({ wasm }).info()).toEqual(client.info());
  expect(client.info()).toEqual({
    abi: 1, kit: "mayotray.sql", schema: 1, hooks: [],
    capabilities: ["apply", "explain", "fork", "init", "query", "transition", "validate"],
  });
  expect(empty).toEqual({ engine: "mayotray.sql/1", schema: 1, tx: "0", sql_tables: [], sql_views: [] });
  expect(() => createSql({ wasm: loadLinkWasm() })).toThrow(EngineError);
});

it("refreshes transitive materializations, leaves unrelated views intact and transitions forward", () => {
  const sql = "SELECT SUM(units) AS total FROM items";
  const { state } = apply(empty,
    { op: "putTable", table: items },
    { op: "putTable", table: { ...items, name: "other" } },
    { op: "saveView", name: "totals", sql },
    { op: "saveView", name: "report", sql: "SELECT total FROM totals" },
    { op: "saveView", name: "unchanged", sql: "SELECT units FROM other" },
  );
  expect(state.sql_tables[0]?.rows.map(r => r.id)).toEqual(["first", "second"]);
  expect(client.validate({ state })).toEqual({ tx: "1" });
  const plan = client.explain({ state, sql });
  expect(plan).toMatchObject({ tx: "1", dependencies: ["items"] });
  expect(plan.steps.length).toBeGreaterThan(0);
  const report = (state: Snapshot) => client.query({ state, sql: "SELECT total FROM report" });
  expect(report(state)).toEqual({ tx: "1", columns: ["total"], rows: [[int("9")]] });
  const updated = apply(state, { op: "upsert", table: "items", row: { id: "second", values: [int("12")] } });
  expect(updated.diff.changedInputs).toContainEqual(change("row/items/second"));
  expect(updated.diff.recomputedDependents).toEqual([change("view/report"), change("view/totals")]);
  expect(report(updated.state).rows).toEqual([[int("14")]]);
  const removed = apply(updated.state, { op: "delete", table: "items", id: "first" }, { op: "drop", name: "unchanged" });
  expect(report(removed.state).rows).toEqual([[int("12")]]);
  expect(removed.state.sql_views.map(v => v.name)).toEqual(["report", "totals"]);
  expect(client.fork({ state }).state).toEqual({ ...state, tx: "0" });
  const restored = client.transition({ state: removed.state, baseTx: "3", target: state, ctx });
  expect(restored.state).toEqual({ ...state, tx: "4" });
  expect(report(state).rows).toEqual([[int("9")]]);
});

it("projects Link scalars through a query without converting exact integers, bits, errors or blanks", () => {
  const link = createLink({ wasm: loadLinkWasm() });
  const values: Scalar[] = [
    { kind: "blank" }, { kind: "text", value: "#N/A" }, { kind: "errorCode", value: "#N/A" },
    int("9007199254740993"), { kind: "floatBits", value: "8000000000000000" }, { kind: "bool", value: true },
  ];
  const { state } = apply(empty, { op: "putTable", table: {
    name: "projection", columns: values.map((_, i) => ({ name: `c${i}`, type: "any" })),
    rows: [rowFromLink("r/1", values.map(value => link.validateScalar(value)))],
  } });
  const { rows } = client.query({ state, sql: "SELECT * FROM projection" });
  expect(rowToLink(rows[0]!).map(value => link.validateScalar(value))).toEqual(values);
});

it("rejects malformed requests and refuses cycles and conflicts atomically", () => {
  const { state } = apply(empty, { op: "putTable", table: items });
  const before = canonical(state);
  expect(() => client.query({ state, sql: "SELECT FROM" })).toThrow(expect.objectContaining({ code: "InvalidQuery" }));
  expect(() => client.query({ state, sql: "SELECT units FROM items", op: "init" } as never)).toThrow(SqlError);
  expect(() => client.query({ state, get sql(): never { throw new Error("do not evaluate"); } })).toThrow(SqlError);
  expect(() => client.validate({ state: { ...state, engine: "other" } as never })).toThrow(
    expect.objectContaining({ code: "EngineMismatch" }),
  );
  expect(() => client.apply({ state, ctx, baseTx: "0", edits: [{ op: "drop", name: "items" }] })).toThrow(
    expect.objectContaining({ code: "Conflict", details: { headTx: "1" } }),
  );
  expect(() => apply(state,
    { op: "delete", table: "items", id: "second" },
    { op: "saveView", name: "loop", sql: "SELECT * FROM loop" },
  )).toThrow(expect.objectContaining({ code: "DependencyCycle" }));
  expect(canonical(state)).toBe(before);
});

it("refuses forged view rows at the raw ABI instead of returning or saving them", () => {
  const engine = loadEngine(loadSqlWasm());
  const { state } = apply(empty,
    { op: "putTable", table: items },
    { op: "saveView", name: "listed", sql: "SELECT units FROM items" },
    { op: "saveView", name: "relisted", sql: "SELECT units FROM listed" },
  );
  const refused = { ok: false, v: 1, code: "InvalidRequest", details: {} };
  const edits = [{ op: "putTable", table: { ...items, name: "other" } }];
  for (const [i, name] of ["listed", "relisted"].entries()) {
    const forged = structuredClone(state);
    Object.assign(forged.sql_views[i]!.rows[0]![0]!, int("999999"));
    expect(engine.run({ v: 1, op: "query", state: forged, sql: `SELECT * FROM ${name}` })).toEqual(refused);
    expect(engine.run({ v: 1, op: "query", state: forged, sql: "SELECT * FROM relisted" })).toEqual(refused);
    expect(engine.run({ v: 1, op: "apply", state: forged, baseTx: "1", ctx, edits })).toEqual(refused);
    expect(engine.run({ v: 1, op: "transition", state, baseTx: "1", ctx, target: forged })).toEqual(refused);
  }
  expect(engine.run({ v: 1, op: "query", state, sql: "SELECT * FROM relisted" })).toMatchObject({
    ok: true, value: { rows: [[int("2")], [int("7")]] },
  });
});

it("reports which limit was exceeded, with an observed value above it", () => {
  const text = (value: string) => ({ kind: "text", value } as const);
  const { state } = apply(empty, { op: "putTable", table: {
    name: "notes", columns: [{ name: "s", type: "text" }], rows: [{ id: "a", values: [text("a".repeat(100))] }],
  } });
  const full = text("x".repeat(65536));
  const grow = (s: string) => `REPLACE(${s}, 'a', 'aaaaaaaaaa')`;
  const cases = [
    [`SELECT ${grow(grow(grow("s")))} FROM notes`, [], "cellTextBytes", 100000, 65536],
    ["SELECT CONCAT(?, 'x')", [full], "cellTextBytes", 65537, 65536],
    ["SELECT ? || 'xy'", [full], "cellTextBytes", 65538, 65536],
    ["SELECT STRFTIME(?, DATE '2025-01-01')", [text("%F".repeat(6554))], "cellTextBytes", 65540, 65536],
    [`${"SELECT * FROM (".repeat(6)}SELECT 1${")".repeat(6)}`, [], "subqueryDepth", 5, 4],
    [`SELECT ${"(".repeat(64)}1`, [], "expressionDepth", 33, 32],
    [`SELECT ${"1+".repeat(64)}1`, [], "expressionDepth", 33, 32],
    [`SELECT ${Array(180).fill("1+1").join()}`, [], "expressionNodes", 513, 512],
    ["SELECT 1", Array(513).fill(int("1")), "parameters", 513, 512],
    ["SELECT ?", [text("x".repeat(65537))], "stringBytes", 65537, 65536],
  ] as const;
  for (const [sql, params, reason, observed, limit] of cases) {
    expect(() => client.query({ state, sql, params })).toThrow(expect.objectContaining({
      code: "LimitExceeded", details: { reason, observed, limit },
    }));
  }
  const last = { ...empty, tx: "18446744073709551615" };
  expect(() => apply(last)).toThrow(expect.objectContaining({
    code: "LimitExceeded", details: { reason: "txBits", observed: 65, limit: 64 },
  }));
});
