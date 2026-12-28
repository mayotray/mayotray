import { expect, it } from "vitest";
import { createTable, int64 } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { createTableCsvCodec, CsvRefusal } from "@mayotray/table/csv";
import { loadTableCsvWasm } from "@mayotray/table/csv/node";

const csv = createTableCsvCodec({ wasm: loadTableCsvWasm() });
const table = createTable(loadTableWasm());
const ctx = { clockMs: "-1", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
const options = {
  tableName: "sales",
  delimiter: ";",
  columns: [
    { name: "sku", kind: "text" },
    { name: "units", kind: "int64" },
    { name: "amount", kind: "decimal", scale: 2 },
    { name: "paid", kind: "bool" },
    { name: "posted", kind: "date" },
    { name: "stamp", kind: "timestamp" },
  ],
};

it("round-trips native Table edits in declared CSV order without a Number conversion", () => {
  const stamp = "2024-02-29T01:02:03.123456+01:00";
  const input = `sku;units;amount;paid;posted;stamp\r\n"007;A";9007199254740993;-92233720368547758.08;true;2024-02-29;${stamp}\r\n`;
  const { snapshot, losses } = csv.import(input, { ...options, ctx });
  expect(losses).toEqual([]);
  expect(snapshot.ctx).toEqual(ctx);
  expect(table.validate({ state: snapshot })).toEqual({ tx: "0" });
  const { rows } = table.query({ state: snapshot, table: "sales" });
  expect(rows[0].cells).toEqual([
    { column: "amount", value: int64(-9223372036854775808n) },
    { column: "paid", value: ["bool", true] },
    { column: "posted", value: ["date", "2024-02-29"] },
    { column: "sku", value: ["text", "007;A"] },
    { column: "stamp", value: ["text", stamp] },
    { column: "units", value: int64(9007199254740993n) },
  ]);
  expect(csv.import(csv.export(snapshot, options).bytes, { ...options, ctx }).snapshot).toEqual(snapshot);
  const { state } = table.apply({
    state: snapshot, baseTx: "0", ctx,
    edits: [{ op: "updateRow", table: "sales", id: rows[0].id, patch: { amount: int64(9007199254740993n), posted: null } }],
  });
  const encoded = csv.export(state, options);
  expect(encoded.losses).toEqual([]);
  expect(new TextDecoder().decode(encoded.bytes)).toContain(`"007;A";9007199254740993;90071992547409.93;true;;${stamp}`);
  expect(csv.import(encoded.bytes, { ...options, ctx }).snapshot).toEqual({ ...state, tx: "0" });
});

it("keeps headerless field positions, leading zeros and row order past nine", () => {
  const rows = Array.from({ length: 12 }, (_, row) => Array.from({ length: 11 }, (_, col) => `00${row}.${col}`).join("\t"));
  const headerless = { header: false, delimiter: "\t" };
  const { snapshot } = csv.import(rows.join("\n"), headerless);
  const queried = table.query({ state: snapshot, table: "Table1" }).rows;
  expect(queried.map(row => row.cells[0].value)).toEqual(rows.map((_, i) => ["text", `00${i}.0`]));
  expect(new TextDecoder().decode(csv.export(snapshot, headerless).bytes).trimEnd().split("\r\n")).toEqual(rows);
});

it("rejects malformed schema, invalid values, inexact money and non-native snapshots even in partial mode", () => {
  const columns = [{ name: "x", kind: "decimal", scale: 2 }];
  for (const value of ["92233720368547758.08", "-92233720368547758.09", "0.001", "NaN"]) {
    expect(() => csv.import(`x\n${value}`, { columns, partial: true })).toThrowError(
      expect.objectContaining({ code: "InvalidValue", location: "R2C1" }),
    );
  }
  expect(() => csv.import("wrong\n1", { columns, partial: true })).toThrow(CsvRefusal);
  expect(() => csv.import("1,2", { header: false, columns: [...columns, ...columns] })).toThrow(CsvRefusal);
  const { snapshot } = csv.import("x\ntext");
  expect(() => csv.export(snapshot, { columns, partial: true })).toThrow(CsvRefusal);
  snapshot.tables[0].rows[0].cells[0].value = ["int64", "3"];
  expect(() => csv.export(snapshot, { partial: true })).toThrow(CsvRefusal);
});

it("reports skipped tables, views, constraints, references and row identities on explicit partial export", () => {
  const { state } = table.apply({
    state: table.init({ ctx }).state, baseTx: "0", ctx,
    edits: [
      { op: "createTable", name: "orders", columns: [] },
      { op: "insertRow", table: "orders", id: "o1", values: {} },
      { op: "createTable", name: "sales", columns: [{ name: "order", kind: ["ref", "orders"], required: true }] },
      { op: "insertRow", table: "sales", id: "s1", values: { order: ["ref", "o1"] } },
      { op: "defineView", table: "sales", view: { name: "all" } },
    ],
  });
  expect(() => csv.export(state, { tableName: "sales" })).toThrow(CsvRefusal);
  const { bytes, losses } = csv.export(state, { tableName: "sales", partial: true });
  expect(losses.map(({ code, location }) => [code, location])).toEqual([
    ["AdditionalTable", "orders"], ["SavedView", "sales.all"], ["UnsupportedColumn", "sales.order"],
    ["ColumnConstraints", "sales.order"], ["RowIdentity", "sales"],
  ]);
  expect(new TextDecoder().decode(bytes).trimEnd()).toBe("order\r\no1");
});
