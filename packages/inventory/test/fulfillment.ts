import { createInventory, type WasmSource } from "@mayotray/inventory";
import { createLedger } from "@mayotray/ledger";

export function fulfill(inventoryWasm: WasmSource, ledgerWasm: WasmSource) {
  const inventory = createInventory({ wasm: inventoryWasm });
  const ledger = createLedger({ wasm: ledgerWasm });
  const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
  const key = { sku: "bolt", location: "east" };
  const receipt = { action: "receive", ...key, currency: "USD" } as const;
  const shipment = inventory.apply({ ...inventory.init({ ctx }), ctx, baseTx: "0", edits: [
    { ...receipt, id: "z", quantity: "3", unitCost: "109" },
    { ...receipt, id: "a", quantity: "8", unitCost: "118" },
    { action: "reserve", id: "order", ...key, quantity: "5" },
    { action: "ship", id: "delivery", ...key, reservationId: "order", quantity: "5", method: "fifo",
      atUtc: "0", cogsAccount: "cogs", inventoryAccount: "inventory" },
    { action: "setRecipe", id: "wheel-plan", sku: "wheel", components: [{ sku: "bolt", quantity: "2" }] },
    { action: "setRecipe", id: "bike-plan", sku: "bike", components: [
      { sku: "wheel", quantity: "2" }, { sku: "bolt", quantity: "1" },
    ] },
  ] });
  const { id, lines } = shipment.diff.shipments[0]!;
  const journal = ledger.apply({ ...ledger.init({ ctx }), ctx, baseTx: "0", edits: [
    { op: "createAccount", kind: "expense", id: "cogs", currency: "USD" },
    { op: "createAccount", kind: "asset", id: "inventory", currency: "USD" },
    { op: "post", id, date: "2026-01-01", lines },
  ] });
  const trial = ledger.trialBalance({ state: journal.state });
  const stock = inventory.stock({ state: shipment.state, ...key });
  const build = inventory.explode({ state: shipment.state, sku: "bike", location: "east", units: "2" });
  return { shipment, journal, trial, stock, build };
}
