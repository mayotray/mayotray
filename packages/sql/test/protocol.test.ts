import { canonical, encodeSortableKey } from "@mayotray/host";
import { expect, it } from "vitest";
import { explainResult, queryResult, snapshot, validateDiff } from "../src/protocol.js";
import { fromRows, toRows } from "../src/rows.js";
import { rowFromLink, rowToLink } from "../src/projections.js";
import type { Cell, Snapshot } from "../src/types.js";

const cells: Cell[] = [
  { kind: "blank" }, { kind: "text", value: "#N/A" }, { kind: "bool", value: false },
  { kind: "errorCode", value: "#N/A" }, { kind: "floatBits", value: "8000000000000000" },
  { kind: "i64Decimal", value: "-9223372036854775808" }, { kind: "decimal", value: "1.23" },
];
const table = {
  name: "source", columns: [{ name: "item", type: "any" }],
  rows: ['"', "a", "a/b", "z", "zz", "\uE000", "𐀀"].map((id, i) => ({ id, values: [cells[i]!] })),
} as const;
const view = {
  name: "result", sql: "select item from source", dependencies: ["source"],
  columns: ["item"], rows: table.rows.map(row => row.values),
};
const state: Snapshot = {
  engine: "mayotray.sql/1", schema: 1, tx: "9007199254740993", sql_tables: [table], sql_views: [view],
};

it("reconstructs canonical tables and view positions from unordered sparse rows", () => {
  const rows = toRows(state);
  expect(rows).toHaveLength(3 + table.rows.length + view.rows.length);
  expect(canonical(fromRows(rows.toReversed()))).toBe(canonical(state));
  const first = rows.find(row => row.relation === "table_row")!;
  expect(first.key).toBe(encodeSortableKey([{ kind: "str", value: "source" }, { kind: "str", value: '"' }]));
  const firstView = rows.find(row => row.relation === "view_row")!;
  for (const invalid of [
    [...rows, first], [...rows, firstView], [...rows, rows[0]!], rows.slice(1),
    rows.filter(row => row.relation !== "table"), rows.filter(row => row !== firstView),
    [{ ...first, key: '"01620000"' }, ...rows], [{ ...first, relation: "extra" }, ...rows],
    [{ ...first, body: " " + first.body }, ...rows],
    rows.map(row => row === first ? { ...row, body: canonical(table.rows[1]) } : row),
  ]) {
    expect(() => fromRows(invalid)).toThrow(expect.objectContaining({ code: "CorruptHistory" }));
  }
});

it("requires ordered identities, typed rows and a closed, acyclic view graph", () => {
  expect(snapshot(state)).toBe(true);
  const other = { ...view, name: "other", dependencies: ["result"] };
  expect(snapshot({ ...state, sql_views: [other, view] })).toBe(true);
  for (const sql_tables of [
    [table, table], [{ ...table, name: "Upper" }], [{ ...table, rows: table.rows.toReversed() }],
    [{ ...table, columns: [{ name: "item", type: "date" }] }],
    [{ ...table, columns: [{ name: "item", type: "text" }] }],
    [{ ...table, columns: [...table.columns, ...table.columns], rows: [] }],
    [{ ...table, rows: [{ id: "a", values: [] }] }],
  ]) expect(snapshot({ ...state, sql_tables })).toBe(false);
  for (const sql_views of [
    [view, other], [view, view], [{ ...view, name: "source" }], [{ ...view, dependencies: ["missing"] }],
    [other, { ...view, dependencies: ["other"] }], [{ ...view, dependencies: ["source", "source"] }],
    [{ ...view, columns: ["item", "other"] }], [{ ...view, sql: "" }], [{ ...view, index: [] }],
  ]) expect(snapshot({ ...state, sql_views })).toBe(false);
});

it("rejects malformed result sets and plan payloads without parsing SQL", () => {
  const query = { tx: state.tx, columns: ["item"], rows: view.rows };
  expect(queryResult(query)).toBe(true);
  for (const bad of [
    { kind: "blank", value: null }, { kind: "text", value: "\ud800" }, { kind: "bool", value: 1 },
    { kind: "errorCode", value: "" }, { kind: "floatBits", value: "FF00000000000000" },
    { kind: "i64Decimal", value: "9223372036854775808" }, { kind: "i64Decimal", value: "-0" },
    { kind: "decimal", value: "+1" }, { kind: "decimal", value: "1e2" }, { kind: "decimal", value: "00.1" },
    { kind: "decimal", value: "79228162514264337593543950336" }, { kind: "errorCode", value: " leading" },
  ]) expect(queryResult({ ...query, rows: [[bad]] })).toBe(false);
  for (const bad of [
    { tx: "18446744073709551616" }, { tx: "01" }, { columns: [""] }, { columns: [] },
    { rows: [[...cells]] }, { rows: [null] }, { total: 1 },
  ]) expect(queryResult({ ...query, ...bad })).toBe(false);
  const plan = { tx: state.tx, dependencies: ["source"], steps: ["scan source"] };
  expect(explainResult(plan)).toBe(true);
  for (const bad of [{ dependencies: ["z", "a"] }, { dependencies: ["t", "t"] }, { steps: [{}] }, { cost: 0 }]) {
    expect(explainResult({ ...plan, ...bad })).toBe(false);
  }
});

it("validates consecutive revisions, ordered selectors and view-only refreshes", () => {
  const change = (key: string) => ({ element: { named: { namespace: "mayotray.sql", key } } });
  const diff = {
    v: 1, baseTx: "9007199254740992", tx: state.tx,
    changedInputs: ["row/source/a/b", "table/source", "view/result"].map(change),
    recomputedDependents: [change("view/other")],
  };
  expect(validateDiff(diff)).toBe(true);
  expect(validateDiff(diff, "0", "1")).toBe(false);
  expect(validateDiff({ ...diff, tx: "9007199254740994" })).toBe(false);
  expect(validateDiff({ ...diff, recomputedDependents: [change("row/source/a")] })).toBe(false);
  expect(validateDiff({ ...diff, recomputedDependents: [change("view/result")] })).toBe(false);
  expect(validateDiff({ ...diff, changedInputs: ["row/A/a", "table/A", "view/Sales Report"].map(change) })).toBe(true);
  for (const keys of [
    ["table/A/"], ["table/A "], ["row/source/"], ["row/source/\n"], ["row/source/x "], ["row/source/" + "é".repeat(65)],
    ["row/source"], ["view/x/y"], ["table/a", "table/a"], ["view/a", "table/b"],
  ]) expect(validateDiff({ ...diff, changedInputs: keys.map(change) })).toBe(false);
});

it("refuses lossy projections instead of rounding decimals or converting errors to text", () => {
  const values = rowToLink(cells.slice(0, -1));
  const row = rowFromLink("a/b", values);
  expect(row.values).toEqual(cells.slice(0, -1));
  expect(row.values[1]).toEqual({ kind: "text", value: "#N/A" });
  expect(row.values[3]).toEqual({ kind: "errorCode", value: "#N/A" });
  expect(() => rowToLink(cells)).toThrow(TypeError);
  expect(() => rowFromLink("", values)).toThrow(TypeError);
  expect(() => rowFromLink("id", [{ kind: "i64Decimal", value: "01" }])).toThrow(TypeError);
});
