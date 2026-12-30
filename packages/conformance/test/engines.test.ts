import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { canonical, decodeSortableKey, encodeSortableKey, loadEngine, run, type SortableKeyAtom, type WasmEngine } from "@mayotray/host";

const modules = {
  table: new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/table/wasm/table.wasm")))),
  facts: new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/facts/wasm/facts.wasm")))),
  calendar: new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/calendar/wasm/calendar.wasm")))),
  commitments: new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/commitments/wasm/commitments.wasm")))),
  inventory: new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/inventory/wasm/inventory.wasm")))),
};
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };

function call<T = unknown>(engine: WasmEngine, op: string, input: Record<string, unknown> = {}) {
  const reply = engine.run({ op, v: 1, ...input });
  if (!reply.ok) throw new Error(canonical(reply));
  return reply.value as T;
}

it.each([
  ["table", ["apply", "fork", "init", "query", "queryView", "transition", "validate"]],
  ["facts", ["apply", "derived", "explain", "fork", "init", "query", "transition", "validate"]],
  ["calendar", [
    "activeAt", "addBusinessDays", "apply", "expand", "exportIcs", "findConflicts", "fork", "freeBusy", "importIcs", "init",
    "nextTransitions", "proposalDelta", "proposeSlots", "scheduleNextAfterCompletion", "solarTimes", "trace", "transition", "validate",
  ]],
  ["commitments", ["apply", "exposure", "fork", "init", "positions", "standing", "toLedgerMovements", "validate"]],
  ["inventory", ["apply", "checkReorders", "checkpoint", "explode", "fork", "init", "stock", "validate"]],
] as const)("discovers and executes a storage-agnostic %s guest", (kit, capabilities) => {
  const module = modules[kit];
  const engine = loadEngine(module);
  expect(engine.info).toEqual({ abi: 1, kit: `mayotray.${kit}`, schema: 1, capabilities, hooks: [] });
  const probe = new TextEncoder().encode(canonical({ op: "info", v: 1 }));
  const reply = run(module, probe, { entrypoint: "mayotray_run", initialOutputCapacity: 1 });
  expect(new TextDecoder().decode(reply)).toBe(canonical({ ok: true, v: 1, value: engine.info }));
  const { state } = call<{ state: unknown }>(engine, "init", { ctx });
  expect(call(engine, "validate", { state })).toEqual({ tx: "0" });
  expect(engine.run({ op: "info", v: 1, unexpected: true })).toMatchObject({ ok: false, code: "InvalidRequest" });
  expect(engine.run({ op: "info", v: 2 })).toMatchObject({ ok: false, code: "UnsupportedVersion" });
});

function tableColumn(name: string, kind: string[]) {
  return { name, kind, default: null, onDelete: "restrict", required: true, unique: false };
}

it("validates the 10,000-row four-column Table snapshot under the 2 MiB state limit", () => {
  const engine = loadEngine(modules.table);
  const orders = {
    name: "orders",
    columns: [
      tableColumn("amount", ["int64"]), tableColumn("owner", ["ref", "people"]),
      tableColumn("x", ["int64"]), tableColumn("y", ["int64"]),
    ],
    rows: Array.from({ length: 10_000 }, (_, i) => ({
      id: `r${String(i).padStart(5, "0")}`,
      cells: [
        { column: "amount", value: ["int64", "1"] }, { column: "owner", value: ["ref", `p${i % 4}`] },
        { column: "x", value: ["int64", "1"] }, { column: "y", value: ["int64", "1"] },
      ],
    })),
    views: [{
      name: "totals", groupBy: ["owner"], aggregates: [{ name: "total", op: "sum", column: "amount" }],
      filter: null, select: [], sort: [], limit: null, offset: 0,
    }],
  };
  const people = { name: "people", columns: [], rows: [0, 1, 2, 3].map(i => ({ id: `p${i}`, cells: [] })), views: [] };
  const state = { ctx, engine: "mayotray.table/1", schema: 1, tables: [orders, people], tx: "0" };
  expect(Buffer.byteLength(canonical(state))).toBe(1_820_889);
  expect(call(engine, "validate", { state })).toEqual({ tx: "0" });
});

const str = (value: string): SortableKeyAtom => ({ kind: "str", value });
const int = (value: number | bigint): SortableKeyAtom => ({ kind: "int", value: String(value) });
const bool = (value: boolean): SortableKeyAtom => ({ kind: "bool", value });
const entity = (value: string): SortableKeyAtom => ({ kind: "entity", value });
const typedOrder = [
  [], [str("")], [str("\0")], [str("\0a")], [str('"')], [str("A")],
  [str("A"), int(-2)], [str("A"), int(2)], [str("A"), int(10)], [str("A"), entity("B")],
  [str("AA")], [str("é")], [str("\uE000")], [str("\uFEFF")], [str("🚀")],
  [int(-9223372036854775808n)], [int(-10)], [int(-2)], [int(0)], [int(2)], [int(10)],
  [int(9223372036854775807n)], [bool(false)], [bool(true)], [entity("A")],
];

it("restores the Blood Facts order from an indexed SQLite scan without a sort", () => {
  const encoded = typedOrder.map(encodeSortableKey);
  expect(encoded.toReversed().sort()).toEqual(encoded);
  expect(encoded.map(decodeSortableKey)).toEqual(typedOrder);
  const engine = loadEngine(modules.facts);
  const { state } = call<{ state: unknown }>(engine, "init", { ctx });
  const edits = typedOrder.toReversed().map(args => ({ op: "assert", fact: { predicate: `score_${args.length}`, args } }));
  const { state: next } = call<{ state: { facts: unknown } }>(engine, "apply", { state, baseTx: "0", ctx, edits });
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE live (key TEXT COLLATE BINARY NOT NULL PRIMARY KEY) STRICT, WITHOUT ROWID");
  const insert = db.prepare("INSERT INTO live VALUES (?)");
  for (const { fact } of edits) insert.run(encodeSortableKey([str(fact.predicate), ...fact.args]));
  const scan = "SELECT key FROM live ORDER BY key";
  const facts = db.prepare(scan).all().map(({ key }) => {
    const [predicate, ...args] = decodeSortableKey(String(key));
    return { predicate: predicate!.value, args };
  });
  expect(db.prepare(`EXPLAIN QUERY PLAN ${scan}`).all()).toMatchObject([{ detail: "SCAN live" }]);
  expect(facts).toEqual(next.facts);
  expect(call(engine, "validate", { state: { ...next, facts } })).toEqual({ tx: "1" });
});

it("mutates and queries a Calendar guest with no host imports", () => {
  const engine = loadEngine(modules.calendar);
  const { state } = call<{ state: unknown }>(engine, "init", { ctx });
  const { state: next } = call<{ state: { calendars: unknown } }>(engine, "apply", {
    state, baseTx: "0", ctx, edits: [{ op: "createCalendar", calendar: { id: "team", name: "Team" } }],
  });
  expect(next.calendars).toEqual([{ id: "team", name: "Team" }]);
  expect(call(engine, "expand", { state: next, startMs: "0", endMs: "1000" })).toEqual([]);
});
