import { readFileSync } from "node:fs";
import { compileBuild, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { createDurableTable, createTable, int64, type Edit } from "@mayotray/table";
import { createTableCsvCodec, CsvRefusal, type TableCsvImportOptions } from "@mayotray/table/csv";
import { loadTableCsvWasm } from "@mayotray/table/csv/node";
import { loadTableWasm } from "@mayotray/table/node";
import { expect, it } from "vitest";

const csv = createTableCsvCodec({ wasm: loadTableCsvWasm() });
const wasm = compileBuild(loadTableWasm());
const table = createTable(wasm);
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const normalized = { tableName: "orders", normalizeHeaders: true } as const;

it("reports the exact source header before sorting, and discloses all opt-in mappings", () => {
  const input = "z,Order ID,Order-ID,Order ID,東京,,a\n1,2,3,4,5,6,7";
  expect(() => csv.import("z,Order ID\n1,2", { partial: true })).toThrowError(expect.objectContaining({
    code: "InvalidHeader", location: "/rows/1/2", detail: expect.stringContaining('"Order ID" at column 2'),
  }));
  expect(() => table.apply({
    state: table.init({ ctx }).state, baseTx: "0", ctx, edits: [
      { op: "createTable", name: "orders", columns: ["z", "Order ID", "a"].map(name => ({ name, kind: ["text"] })) },
    ],
  })).toThrowError(expect.objectContaining({
    code: "InvalidEdit", details: { editIndex: 0, column: "Order ID", columnIndex: 1 },
  }));
  const mapped = csv.import(new TextEncoder().encode(input), normalized);
  expect(mapped.losses).toEqual([]);
  expect(mapped.headerMapping.map(({ column, original, normalized, collision }) => [column, original, normalized, collision])).toEqual([
    [1, "z", "z", false], [2, "Order ID", "order_id", false], [3, "Order-ID", "order_id_2", true],
    [4, "Order ID", "order_id_3", true], [5, "東京", "column_5", false], [6, "", "column_6", false], [7, "a", "a", false],
  ]);
  expect(mapped.snapshot.tables[0]?.rows[0]?.cells.map(({ column, value }) => [column, value[1]])).toEqual([
    ["a", "7"], ["column_5", "5"], ["column_6", "6"], ["order_id", "2"], ["order_id_2", "3"], ["order_id_3", "4"], ["z", "1"],
  ]);
  expect(csv.import(input, normalized)).toEqual(mapped);
  expect(csv.import("A\n1", { normalizeHeaders: false })).toEqual(csv.import("A\n1"));
  expect(() => csv.import(input)).toThrow(CsvRefusal);
});

it("keeps strict framing, exact types, and structural losses in mapped imports", () => {
  const options = { ...normalized, partial: true, columns: [
    { name: "order_id", kind: "text" }, { name: "total", kind: "decimal", scale: 2 },
  ] } as const;
  const chunk = csv.appendRows('\uFEFFOrder ID,Total\n"line\nbreak",90071992547409.93\nlast', options);
  expect(chunk.losses.map(({ code, location }) => [code, location])).toEqual([["Utf8Bom", "/bytes/1"], ["RaggedRow", "/rows/3"]]);
  expect(chunk.edit.rows[0]?.cells[1]?.value).toEqual(int64(9007199254740993n));
  expect(chunk.edit.rows[0]?.cells[0]?.value).toEqual(["text", "line\nbreak"]);
  expect(() => csv.appendRows("Order ID,Total\n1,0.001", options)).toThrowError(expect.objectContaining({ code: "InvalidValue" }));
  expect(() => csv.import("Order ID,Tax\n1,2", options)).toThrowError(expect.objectContaining({ code: "InvalidColumns" }));
  for (const extra of [{ header: false }, { op: "info" }, { extra: true }, { partial: "true" }, { get partial() { throw new Error(); } }]) {
    const unsafe = Object.defineProperties({ ...normalized }, Object.getOwnPropertyDescriptors(extra));
    expect(() => csv.import("Order ID\n1", unsafe as TableCsvImportOptions)).toThrow(CsvRefusal);
  }
  for (const input of [Uint8Array.of(255), "\ud800", 'Order ID\n"partial', "Order ID\n\0"]) {
    expect(() => csv.import(input, normalized)).toThrow(CsvRefusal);
  }
});

it("applies multiple independent CSV chunks as one native mutation and guards formulas on export", () => {
  const first = csv.import("Memo Text\nstart", normalized);
  const second = csv.appendRows("Memo Text\n=1+1\n-12.25", normalized);
  const third = csv.appendRows('Memo Text\n"line\nbreak"', normalized);
  const { state, diff } = table.apply({ state: first.snapshot, baseTx: "0", ctx, edits: [second.edit, third.edit] });
  expect(state.tx).toBe("1");
  expect(diff.rows.map(row => [row.id, row.before])).toEqual([["r00002", null], ["r00003", null], ["r00004", null]]);
  expect(state.tables[0]?.rows[1]?.cells[0]?.value).toEqual(["text", "=1+1"]);
  expect(() => csv.export(state)).toThrowError(expect.objectContaining({ code: "FormulaInjection", location: "/rows/3/1" }));
  const { bytes, losses } = csv.export(state, { partial: true });
  expect(losses.map(loss => loss.code)).toEqual(["FormulaInjection"]);
  expect(new TextDecoder().decode(bytes)).toBe('memo_text\r\nstart\r\n\'=1+1\r\n-12.25\r\n"line\nbreak"\r\n');
});

it("checks schema even for empty fields, IDs and row constraints without retaining earlier chunks", () => {
  const state = table.apply({
    state: table.init({ ctx }).state, baseTx: "0", ctx, edits: [
      { op: "createTable", name: "orders", columns: [
        { name: "sku", kind: ["text"], required: true, unique: true, default: ["text", "default"] },
        { name: "note", kind: ["text"] },
      ] },
      { op: "insertRow", table: "orders", id: "existing", values: { sku: ["text", "initial"] } },
    ],
  }).state;
  const previous = JSON.stringify(state);
  const first = csv.appendRows("sku,note\none,1", normalized).edit;
  const invalid: Edit[] = [
    csv.appendRows("sku,other\ntwo,", normalized).edit,
    csv.appendRows("sku,note\ntwo,", { ...normalized, columns: [{ name: "sku", kind: "text" }, { name: "note", kind: "date" }] }).edit,
    csv.appendRows("sku,note\n,2", normalized).edit,
    csv.appendRows("sku,note\none,2", normalized).edit,
    csv.appendRows("sku,note\ntwo,2", { ...normalized, ids: ["existing"] }).edit,
    csv.appendRows("sku,note\ntwo,2\nthree,3", { ...normalized, ids: ["dupe", "dupe"] }).edit,
    csv.appendRows("sku,note\ntwo,2", { ...normalized, ids: ["invalid id"] }).edit,
    { ...first, rows: [] }, { ...first, table: "missing" },
  ];
  for (const edit of invalid) {
    expect(() => table.apply({ state, baseTx: "1", ctx, edits: [first, edit] })).toThrowError(
      expect.objectContaining({ details: { editIndex: 1 } }),
    );
    expect(JSON.stringify(state)).toBe(previous);
  }
  expect(() => csv.appendRows("sku,note\none,1", { ...normalized, ids: [] })).toThrow(CsvRefusal);
  expect(() => csv.appendRows("sku,note", normalized)).toThrow(CsvRefusal);
  expect(() => table.apply({ state, baseTx: "0", ctx, edits: [first] })).toThrowError(expect.objectContaining({ code: "Conflict" }));
});

it("imports and exports more than 32,768 fields; row-aligned chunks match a one-shot import", () => {
  const header = "a,b,c,d,e,f\n";
  const records = Array.from({ length: 5800 }, (_, i) => `${i},x,y,z,1,2\n`);
  const { snapshot } = csv.import(header + records.join(""));
  const initial = csv.import(header + records.slice(0, 800).join("")).snapshot;
  const edits = [800, 3300].map(start => csv.appendRows(header + records.slice(start, start + 2500).join("")).edit);
  const { state, diff } = table.apply({ state: initial, ctx, baseTx: "0", edits });
  expect(diff.rows).toHaveLength(5000);
  expect(state.tables[0]?.rows.at(-1)?.id).toBe("r05800");
  expect(JSON.stringify(state.tables)).toBe(JSON.stringify(snapshot.tables));
  const out = csv.export(state);
  expect(out.losses).toEqual([]);
  expect(new TextDecoder().decode(out.bytes).replaceAll("\r\n", "\n")).toBe(header + records.join(""));
  const oversized = csv.appendRows(header + "1,2,3,4,5,6\n".repeat(3000));
  expect(() => table.apply({ state, ctx, baseTx: "1", edits: [oversized.edit] })).toThrowError(
    expect.objectContaining({ code: "LimitExceeded", details: { editIndex: 0 } }),
  );
  expect(() => csv.import(header + "1,2,3,4,5,6\n".repeat(9500))).toThrowError(
    expect.objectContaining({ code: "LimitExceeded", location: "/snapshot" }),
  );
}, 20_000);

it("bounds each chunk separately and still enforces the destination row limit", () => {
  const header = "a,b,c,d,e,f,g,h\n";
  const empty = ",,,,,,,\n";
  const full = header + empty.repeat(7999);
  const { snapshot } = csv.import(full);
  expect(snapshot.tables[0]?.rows).toHaveLength(7999);
  expect(() => csv.import(full + empty)).toThrow(new CsvRefusal("LimitExceeded"));
  const edit = csv.appendRows(header + empty.repeat(2001)).edit;
  const { state } = table.apply({ state: snapshot, ctx, baseTx: "0", edits: [edit] });
  expect(state.tables[0]?.rows.at(-1)?.id).toBe("r10000");
  const over = csv.appendRows(header + empty).edit;
  expect(() => table.apply({ state, ctx, baseTx: "1", edits: [over] })).toThrowError(
    expect.objectContaining({ code: "LimitExceeded" }),
  );
});

it("continues the same ID sequence for mixed explicit and generated rows across chunk boundaries", () => {
  const { snapshot } = csv.import("sku\nstart");
  const a = csv.appendRows("sku\nsecond", { ids: ["r00042"] }).edit;
  const b = csv.appendRows("sku\nthird").edit;
  const apply = (edits: Edit[]) => table.apply({ state: snapshot, ctx, baseTx: "0", edits });
  expect(apply([a, b])).toEqual(apply([{ ...a, rows: [...a.rows, ...b.rows] }]));
  expect(apply([a, b]).diff.rows.map(({ id }) => id)).toEqual(["r00042", "r00043"]);
  const last = csv.appendRows("sku\nsecond", { ids: ["r99999"] }).edit;
  expect(() => apply([last, b])).toThrowError(expect.objectContaining({ code: "LimitExceeded", details: { editIndex: 1 } }));
});

it("replays native appendRows in a strict durable store and refuses a bad second chunk atomically", async () => {
  const brain = createWasmBrainPort(new WebAssembly.Module(readFileSync(
    new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm")),
  )));
  const storage = new MemoryStorage();
  const open = (store: MemoryStorage) => createDurableTable(wasm, {
    storage: store, brain, doc: "orders", actor: "tester", requireBuild: true, authorize: () => true, sampleContext: () => ctx,
  });
  const book = open(storage);
  await book.create({ requestId: "create" });
  await book.apply({ baseTx: "0", requestId: "schema", edits: [{
    op: "createTable", name: "orders", columns: [{ name: "order_id", kind: ["text"], unique: true }],
  }] });
  const first = csv.appendRows("Order ID\n001", normalized).edit;
  await expect(book.apply({ baseTx: "1", requestId: "reject", edits: [first, first] })).rejects.toMatchObject({
    code: "UniqueViolation", details: { editIndex: 1 },
  });
  expect(await book.query({ table: "orders" })).toEqual({ tx: "1", rows: [] });
  const command = { baseTx: "1", requestId: "append", edits: [first, csv.appendRows("Order ID\n002", normalized).edit] };
  const receipt = await book.apply(command);
  const restored = open(MemoryStorage.importBytes(storage.exportBytes()));
  expect(await restored.apply(command)).toBe(receipt);
  expect(await restored.query({ table: "orders" })).toMatchObject({ tx: "2", rows: [{ id: "r00001" }, { id: "r00002" }] });
  expect(await restored.query({ table: "orders", at: "1" })).toEqual({ tx: "1", rows: [] });
});
