import { expect, it, vi } from "vitest";
import { createTable, HostError } from "@mayotray/table";
import { loadTableWasm } from "@mayotray/table/node";
import { exportJsonl, importJsonl, TableInterchangeError } from "@mayotray/table/jsonl";
import tools from "@mayotray/table/jsonl/tools.json" with { type: "json" };

const table = createTable(loadTableWasm());
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const ctx = { clockMs: "-1", seed: "9007199254740993", timeZone: "UTC", tzVersion: "2026e" };
const text = bytes => decoder.decode(bytes);

function refuses(run, code, details = {}) {
  let failure;
  try { run(); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(TableInterchangeError);
  expect(failure).toBeInstanceOf(HostError);
  expect(failure).toMatchObject({ name: "TableInterchangeError", code, details });
}

it("infers across all rows, preserving i64s, a shared exact scale, dates, and sparse nulls", () => {
  const source = '\ufeff \t\r\n{"z":null,"id":9007199254740993,"when":"2024-02-29","amount":1,"paid":true}\r\n' +
    '\r\n{"paid":false,"when":"2000-02-29","amount":-9.223372036854775808e16,"z":"007"}\n';
  const { snapshot, edits, columns, losses } = importJsonl(encoder.encode(source), { ctx, tableName: "sales" });
  expect(losses).toEqual([]);
  expect(snapshot.ctx).toEqual(ctx);
  expect(columns).toEqual([
    { name: "amount", kind: "decimal", scale: 2 },
    { name: "id", kind: "int64" },
    { name: "paid", kind: "bool" },
    { name: "when", kind: "date" },
    { name: "z", kind: "text" },
  ]);
  expect(table.validate({ state: snapshot })).toEqual({ tx: "0" });
  expect(table.query({ state: snapshot, table: "sales", spec: { filter: ["isNull", "id"] } }).rows).toEqual([
    { id: "r00002", cells: [
      { column: "amount", value: ["int64", "-9223372036854775808"] },
      { column: "paid", value: ["bool", false] },
      { column: "when", value: ["date", "2000-02-29"] },
      { column: "z", value: ["text", "007"] },
    ] },
  ]);
  const applied = table.apply({ state: table.init({ ctx }).state, baseTx: "0", ctx, edits });
  expect(applied.state).toEqual({ ...snapshot, tx: "1" });
  const query = table.query({ state: applied.state, table: "sales", spec: { filter: ["eq", "id", ["int64", "9007199254740993"]] } });
  expect(query.rows.map(row => row.id)).toEqual(["r00001"]);
  const output = exportJsonl(applied.state, { columns });
  expect(text(output.bytes)).toBe(
    '{"amount":1.00,"id":9007199254740993,"paid":true,"when":"2024-02-29","z":null}\n' +
    '{"amount":-92233720368547758.08,"id":null,"paid":false,"when":"2000-02-29","z":"007"}\n',
  );
  expect(importJsonl(output.bytes, { ctx, tableName: "sales", columns: output.columns }).snapshot).toEqual(snapshot);
});

it("preserves explicit column order (including digit keys), float bit patterns and empty strings", () => {
  const columns = [
    { name: "2", kind: "int64" }, { name: "10", kind: "decimal", scale: 28 }, { name: "n", kind: "float64" },
    { name: "s", kind: "text" }, { name: "d", kind: "text" },
  ];
  const source = '{"d":"2000-02-29","s":"","n":"8000000000000000","10":1e-28,"2":"9223372036854775807"}';
  const { snapshot } = importJsonl(encoder.encode(source).buffer, { columns });
  expect(table.validate({ state: snapshot })).toEqual({ tx: "0" });
  const rows = table.query({ state: snapshot, table: "Table1" }).rows;
  const output = exportJsonl(rows, { columns });
  expect(text(output.bytes)).toBe(
    '{"2":9223372036854775807,"10":0.0000000000000000000000000001,"n":"8000000000000000","s":"","d":"2000-02-29"}\n',
  );
  expect(importJsonl(output.bytes, { columns: output.columns }).snapshot).toEqual(snapshot);
  expect(importJsonl('{"2":1,"10":2}').columns.map(column => column.name)).toEqual(["10", "2"]);
});

it("preserves order after nine rows and supports empty tables and empty records", () => {
  const source = Array.from({ length: 12 }, (_, i) => i === 0 ? "{}" : `{"n":${i}}`).join("\n");
  const { snapshot } = importJsonl(source);
  const book = snapshot.tables[0];
  const output = exportJsonl({ columns: book.columns, rows: [...book.rows].reverse() });
  expect(text(output.bytes)).toBe(source.replace("{}", '{"n":null}') + "\n");
  const { snapshot: empty, columns } = importJsonl("\ufeff \n\t\r\n", { columns: [{ name: "a", kind: "bool" }] });
  expect(table.validate({ state: empty })).toEqual({ tx: "0" });
  expect(exportJsonl(empty)).toMatchObject({ bytes: new Uint8Array(), columns, losses: [] });
  expect(table.validate({ state: importJsonl("{}").snapshot })).toEqual({ tx: "0" });
});

it("serializes nested and mixed values only with partial disclosures and no binary64 conversion", () => {
  const source = '\n{"a":{"z":[1e3000,9007199254740993],"10":false,"2":0},"b":1e999999}\n{"a":true,"b":"1"}';
  refuses(() => importJsonl(source), "UnsupportedFeature", { location: "/lines/2/a" });
  const { snapshot, losses } = importJsonl(source, { partial: true });
  expect(losses.map(({ code, location }) => [code, location])).toEqual([
    ["NestedValueAsText", "/lines/2/a"], ["MixedValueAsText", "/lines/2/b"], ["MixedValueAsText", "/lines/3/a"],
  ]);
  expect(snapshot.tables[0].rows[0].cells[0].value).toEqual([
    "text", '{"10":false,"2":0,"z":[1e3000,9007199254740993]}',
  ]);
  expect(snapshot.tables[0].rows[0].cells[1].value).toEqual(["text", "1e999999"]);
  refuses(() => importJsonl('{"a":true}\n{"a":1}'), "InvalidColumn", { column: "a" });
  refuses(() => importJsonl('{"a":[]}', { columns: [{ name: "a", kind: "int64" }], partial: true }), "InvalidValue");
});

it("discloses native data omitted by a partial export", () => {
  const { state } = table.apply({
    state: table.init({ ctx }).state, baseTx: "0", ctx,
    edits: [
      { op: "createTable", name: "orders", columns: [] },
      { op: "createTable", name: "sales", columns: [{ name: "status", kind: ["select", ["paid"]], required: true }] },
      { op: "insertRow", table: "sales", id: "custom", values: { status: ["select", "paid"] } },
      { op: "defineView", table: "sales", view: { name: "all" } },
    ],
  });
  refuses(() => exportJsonl(state, { tableName: "sales" }), "UnsupportedFeature", { code: "AdditionalTable" });
  refuses(() => exportJsonl(state.tables[1]), "UnsupportedFeature", { code: "SavedView" });
  const result = exportJsonl(state, { tableName: "sales", partial: true });
  expect(result.losses.map(({ code, location }) => [code, location])).toEqual([
    ["AdditionalTable", "/tables/orders"], ["SavedView", "/tables/sales/views/all"], ["UnsupportedColumn", "/columns/status"],
    ["ColumnConstraints", "/columns/status"], ["RowIdentity", "/rows/custom"],
  ]);
  expect(text(result.bytes)).toBe('{"status":"paid"}\n');
});

it("refuses bad shapes and numbers without rounding even in partial mode", () => {
  const columns = [{ name: "x", kind: "decimal", scale: 2 }];
  for (const number of ["0.001", "92233720368547758.08", "-92233720368547758.09", "1e99999999", "1e-9999999", '"01"', '"1\\n"']) {
    refuses(() => importJsonl(`{"x":${number}}`, { columns, partial: true }), "InvalidValue", { line: 1, column: "x" });
  }
  refuses(() => importJsonl('{"not_x":null}', { columns }), "InvalidColumn", { column: "not_x" });
  refuses(() => importJsonl("{}", { columns: [...columns, ...columns] }), "InvalidColumn");
  refuses(() => importJsonl('{"x":"1900-02-29"}', { columns: [{ name: "x", kind: "date" }] }), "InvalidValue");
  refuses(() => exportJsonl([{ id: "r00001", cells: [{ column: "x", value: ["int64", "-0"] }] }], { columns }), "InvalidSource");
  refuses(() => exportJsonl([{ id: "r00001", cells: [{ column: "x", value: null }] }], { columns }), "InvalidSource");
  refuses(() => exportJsonl(null), "InvalidSource");
  refuses(() => importJsonl("{}", null), "InvalidRequest");
});

it("rejects malformed JSON, invalid UTF-8, duplicate and prototype-pollution keys", () => {
  const options = { partial: true };
  for (const json of ['{"x":}', '{"x":01}', '{"x":true,}', '{"x":"\\q"}', '{"x":[]]}', '{"x":1}{}', '{"x":\r1}']) {
    refuses(() => importJsonl(` \n${json}`, options), "InvalidJson", { line: 2 });
  }
  for (const json of ['[]', 'null', '"text"']) refuses(() => importJsonl(json, options), "InvalidRow", { line: 1 });
  for (const json of ['{"__proto__":{"polluted":true}}', '{"x":{"constr\\u0075ctor":{}}}', '{"x":[{"prototype":0}]}']) {
    refuses(() => importJsonl(json, options), "UnsafeKey", { line: 1 });
  }
  expect(Object.prototype).not.toHaveProperty("polluted");
  refuses(() => importJsonl('{"a":1,"\\u0061":2}', options), "DuplicateKey", { key: "a" });
  refuses(() => importJsonl('{"x":{"a":1,"a":2}}', options), "DuplicateKey", { key: "a" });
  refuses(() => importJsonl('{"x":"\\ud800"}'), "InvalidUtf8");
  refuses(() => importJsonl(Uint8Array.of(0xc0, 0xaf)), "InvalidUtf8");
  refuses(() => importJsonl("{}\n\ufeff{}"), "InvalidRow");
  const safe = { toString: '[\\"}]' + "[".repeat(100), hasOwnProperty: true };
  const { snapshot } = importJsonl(JSON.stringify(safe));
  expect(JSON.parse(text(exportJsonl(snapshot).bytes))).toEqual(safe);
});

it("preflights depth before JSON.parse and bounds UTF-8 bytes, physical lines and snapshot expansion", () => {
  const deep = '{"x":' + "[".repeat(10_000) + "0" + "]".repeat(10_000) + "}";
  const parse = vi.spyOn(JSON, "parse");
  let failure;
  try { importJsonl(deep, { partial: true }); } catch (error) { failure = error; }
  const calls = parse.mock.calls.length;
  parse.mockRestore();
  expect(failure).toMatchObject({ name: "TableInterchangeError", code: "LimitExceeded", details: { limit: "maxDepth", line: 1 } });
  expect(calls).toBe(0);
  const source = '{"x":"é"}\n';
  refuses(() => importJsonl(source, { maxBytes: source.length }), "LimitExceeded", { limit: "maxBytes" });
  refuses(() => importJsonl("\n\n{}", { maxLines: 2 }), "LimitExceeded", { limit: "maxLines", line: 3 });
  refuses(() => importJsonl("{}".padEnd(8 * 1024 * 1024 + 1)), "LimitExceeded", { limit: "maxBytes" });
  refuses(() => importJsonl("{}\n".repeat(10_001), { maxLines: 10_001 }), "LimitExceeded", { limit: "maxRows" });
  refuses(() => importJsonl(`{"x":"${"0".repeat(2 * 1024 * 1024)}"}`), "LimitExceeded", { limit: "maxSnapshotBytes" });
  const { snapshot } = importJsonl(source, { maxBytes: encoder.encode(source).length });
  refuses(() => exportJsonl(snapshot, { maxBytes: source.length }), "LimitExceeded", { limit: "maxBytes" });
  expect(text(exportJsonl(snapshot, { maxLines: 1 }).bytes)).toBe(source);
});

it("ships both JSON Schema 2020-12 boundary descriptors", () => {
  expect(tools.map(({ name, mode }) => [name, mode])).toEqual([
    ["mayotray.table.jsonl.importJsonl", "read"], ["mayotray.table.jsonl.exportJsonl", "export"],
  ]);
  for (const tool of tools) {
    expect(tool.inputSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(tool.outputSchema.$schema).toBe(tool.inputSchema.$schema);
  }
});
