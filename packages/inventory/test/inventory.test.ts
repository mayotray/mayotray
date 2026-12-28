import { canonical, loadEngine } from "@mayotray/host";
import { createInventory, type Edit, type Snapshot } from "@mayotray/inventory";
import { loadInventoryWasm } from "@mayotray/inventory/node";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { expect, it } from "vitest";
import { fulfill } from "./fulfillment.js";

const wasm = new WebAssembly.Module(loadInventoryWasm());
const kit = createInventory({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const key = { location: "west", sku: "motor" };
const receipt = { action: "receive", ...key, id: "old", currency: "USD", quantity: "1", unitCost: "10" } as const;
const sale = { action: "ship", ...key, id: "sale", quantity: "1", method: "fefo", atUtc: "11",
  cogsAccount: "cogs", inventoryAccount: "inv" } as const;
const reserve = { action: "reserve", ...key, id: "held", quantity: "1" } as const;
const empty = kit.init({ ctx }).state;
const apply = (state: Snapshot, ...edits: Edit[]) => kit.apply({ state, ctx, baseTx: state.tx, edits });

it("runs the six-export ABI, discovers capabilities and refuses malformed commands", () => {
  expect(WebAssembly.Module.imports(wasm)).toEqual([]);
  expect(WebAssembly.Module.exports(wasm).map(x => x.name).sort()).toEqual([
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", "mayotray_run", "memory",
  ]);
  expect(kit.info().kit).toBe("mayotray.inventory");
  expect(() => createInventory({ wasm: loadLedgerWasm() })).toThrow("EngineProtocol");
  expect(() => kit.init({ ctx: { ...ctx, seed: "-1" } })).toThrow("InvalidContext");
  const engine = loadEngine(wasm);
  for (const quantity of [1, "1.0", "-0", "01", "9223372036854775808"]) {
    const request = { v: 1, op: "apply", state: empty, baseTx: "0", ctx, edits: [{ ...receipt, quantity }] };
    expect(engine.run(request, { initialOutputCapacity: 1 })).toMatchObject({ ok: false, code: "InvalidRequest" });
  }
  expect(() => apply(empty, { ...receipt, extra: "untrusted" } as Edit)).toThrow("InvalidRequest");
  expect(() => kit.validate({ state: { ...empty, events: [receipt, receipt] } })).toThrow("IdMismatch");
});

it("posts exact FIFO layers to ledger and computes multilevel material shortages", () => {
  const { shipment, journal, trial, stock, build } = fulfill(wasm, loadLedgerWasm());
  expect(shipment.diff.shipments[0]?.valuation).toMatchObject([
    { amount: "327", lot: { lotId: "z", quantity: "3" } }, { amount: "236", lot: { lotId: "a", quantity: "2" } },
  ]);
  expect(journal.state.entries[0]?.lines).toEqual(shipment.diff.shipments[0]?.lines);
  expect(trial.totals).toEqual([{ currency: "USD", debits: "563", credits: "563" }]);
  expect(stock).toMatchObject({ available: "6", reserved: "0", onHand: "6" });
  expect(build).toMatchObject({ maxBuildable: "1", shortages: [{ sku: "bolt", required: "10", shortage: "4" }] });
});

it("transfers a serialized unit without resetting FIFO priority or duplicating the serial", () => {
  const edits: Edit[] = [
    { ...receipt, serial: "S1", unitCost: "9007199254740993" },
    { ...receipt, id: "new", serial: "S2", location: "east" },
    { action: "transfer", id: "move", lotId: "old", from: "west", to: "east", quantity: "1" },
    { ...sale, location: "east", method: "fifo" },
  ];
  const { state, diff } = apply(empty, ...edits);
  expect(diff.shipments[0]).toMatchObject({ total: "9007199254740993", valuation: [{ lot: { serial: "S1" } }] });
  expect(kit.stock({ state, ...key })).toMatchObject({ onHand: "0", lots: [] });
  expect(kit.stock({ state, ...key, location: "east" }).lots[0]?.serial).toBe("S2");
  expect(() => apply(state, { ...receipt, id: "reused", serial: "S1" })).toThrow("DuplicateSerial");
  expect(() => apply(state, { action: "adjust", id: "gain", delta: "1", lotId: "old", location: "west" }))
    .toThrow("InvalidQuantity");
  expect(apply(state, ...edits).diff).toMatchObject({ changedInputs: [], shipments: [] });
  expect(() => apply(state, { ...receipt, quantity: "2" })).toThrow("IdMismatch");
});

it("skips expired lots, orders FEFO ties by receipt and checks multiplication and addition", () => {
  const { state } = apply(empty, receipt, { ...receipt, id: "expired", expiresUtc: "11" },
    { ...receipt, id: "z", expiresUtc: "12" }, { ...receipt, id: "a", expiresUtc: "12" });
  expect(apply(state, { ...sale, quantity: "3" }).diff.shipments[0]?.valuation.map(v => v.lot.lotId))
    .toEqual(["z", "a", "old"]);
  expect(() => apply(state, { ...sale, quantity: "4" })).toThrowError(expect.objectContaining({
    code: "Shortage", details: { editIndex: 0, shortage: { ...key, available: "3", requested: "4", missing: "1" } },
  }));
  const max = "9223372036854775807";
  expect(() => apply(empty, { ...receipt, quantity: max }, { ...receipt, id: "plus" })).toThrow("Overflow");
  expect(() => apply(empty, { ...receipt, quantity: "2", unitCost: max }, { ...sale, quantity: "2" })).toThrow("Overflow");
  expect(() => apply(empty, { ...receipt, unitCost: max }, { ...receipt, id: "plus" }, { ...sale, quantity: "2" }))
    .toThrow("Overflow");
  expect(apply(empty, { ...receipt, unitCost: "0" }, sale).diff.shipments[0]?.lines).toEqual([]);
});

it("protects hard holds, prioritizes earlier backorders and handles partial release and fulfillment", () => {
  const { state } = apply(empty, { ...receipt, quantity: "4" }, { ...reserve, quantity: "3" });
  const competing = { ...reserve, id: "later", quantity: "2" };
  expect(() => apply(state, competing)).toThrow("Shortage");
  const backordered = apply(state, { ...competing, allowBackorder: true }).state;
  expect(kit.stock({ state: backordered, ...key }).available).toBe("-1");
  expect(() => apply(backordered, { ...sale, quantity: "2", reservationId: "later" })).toThrow("Shortage");
  expect(() => apply(backordered, { ...sale, reservationId: "held", location: "east" })).toThrow("UnknownReservation");
  const done = apply(backordered, { action: "release", id: "cancel", reservationId: "held", quantity: "1" },
    { ...sale, reservationId: "later" }, { action: "adjust", id: "gain", lotId: "old", location: "west", delta: "3" },
    { action: "adjust", id: "loss", lotId: "old", location: "west", delta: "-2" });
  expect(kit.stock({ state: done.state, ...key })).toMatchObject({
    available: "1", reserved: "3", onHand: "4", reservations: [{ id: "held", quantity: "2" }, { id: "later", quantity: "1" }],
  });
});

it("reports an actual closed cycle, rejects an atomic batch and flattens shared subassemblies", () => {
  const recipe = (sku: string, ...parts: string[]): Edit => ({
    action: "setRecipe", id: `plan-${sku}`, sku, components: parts.map(sku => ({ sku, quantity: "2" })),
  });
  const { state } = apply(empty, recipe("bike", "wheel", "hub"), recipe("wheel", "hub"), recipe("hub", "pin", "axle"));
  const before = canonical(state);
  expect(() => apply(state, receipt, recipe("pin", "bike"))).toThrowError(expect.objectContaining({
    code: "CycleDetected", details: { cycle: ["pin", "bike", "hub", "pin"], editIndex: 1 },
  }));
  expect(() => apply(state, recipe("loop", "loop"))).toThrow("CycleDetected");
  expect(canonical(state)).toBe(before);
  const plan = kit.explode({ state, sku: "bike", location: "west", units: "2" });
  expect(plan.shortages).toEqual(["axle", "pin"].map(sku => ({ sku, required: "24", available: "0", shortage: "24" })));
});

it("checks projected supply in SKU/location order, including equality at the safety threshold", () => {
  const policy = { ...key, onOrder: "2", safetyStock: "3", reorderPoint: "2", reorderQuantity: "10" };
  const { state } = apply(empty, receipt, { action: "setReorder", id: "west", policy },
    { action: "setReorder", id: "east", policy: { ...policy, location: "east" } },
    { action: "setReorder", id: "north", policy: { ...policy, location: "north", onOrder: "4" } });
  expect(kit.checkReorders({ state })).toMatchObject([
    { policy: { location: "east" }, projected: "2", quantity: "10" },
    { policy: { location: "west" }, projected: "3", quantity: "10" },
  ]);
});
