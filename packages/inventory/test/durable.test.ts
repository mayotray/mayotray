import { readFileSync } from "node:fs";
import { buildDigest, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import { compileBuild, createDurableInventory, type DurableKitOptions, type Edit } from "@mayotray/inventory";
import { loadInventoryWasm } from "@mayotray/inventory/node";
import { expect, it } from "vitest";

const wasm = compileBuild(loadInventoryWasm());
const brain = createWasmBrainPort(new WebAssembly.Module(
  readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
));
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const doc = "inventory/parts";
const store = (storage = new MemoryStorage()): DurableKitOptions => ({
  doc, storage, brain, actor: "operator", requireBuild: true, sampleContext: () => ctx, authorize: () => true,
});
const key = { sku: "pin", location: "warehouse" };
const receipt: Edit = { action: "receive", id: "lot", ...key, currency: "USD", quantity: "5", unitCost: "23" };
const hold: Edit = { action: "reserve", id: "first", ...key, quantity: "4" };

it("serializes competing orders and preserves the exact retry receipt across cold starts", async () => {
  const storage = new MemoryStorage();
  const live = createDurableInventory({ wasm, store: store(storage) });
  await live.create({ requestId: "open" });
  await live.apply({ requestId: "receive", baseTx: "0", edits: [receipt] });
  const first = { requestId: "first", baseTx: "1", edits: [hold] };
  const next = { requestId: "second", baseTx: "1", edits: [{ ...hold, id: "second" }] };
  const [a, b] = await Promise.allSettled([live.apply(first), live.apply(next)]);
  expect(a.status).toBe("fulfilled");
  expect(b).toMatchObject({ status: "rejected", reason: { code: "Conflict", details: { headTx: "2" } } });
  const bytes = storage.exportBytes();
  const restored = MemoryStorage.importBytes(bytes);
  const cold = createDurableInventory({ wasm, store: store(restored) });
  expect(await cold.apply(first)).toBe(a.status === "fulfilled" && a.value);
  await expect(cold.apply({ ...next, baseTx: "2" })).rejects.toMatchObject({
    code: "Shortage", details: { shortage: { ...key, requested: "4", available: "1", missing: "3" } },
  });
  expect(await cold.stock(key)).toMatchObject({ onHand: "5", available: "1", reserved: "4" });
  expect(await cold.stock({ ...key, at: "1" })).toMatchObject({ available: "5" });
  await expect(cold.revertTo({ requestId: "erase", baseTx: "2", tx: "1" })).rejects.toThrow("AppendOnly");
  expect(restored.exportBytes()).toEqual(bytes);
  const [entry] = await restored.range(doc, "1", "2");
  expect(entry!.patch.map(p => p.relation)).toEqual(["event", "meta"]);
  expect(entry!.patch[0]!.before).toBeNull();
  await cold.fork({ requestId: "branch", at: "1", target: "inventory/branch" });
  const branch = createDurableInventory({ wasm, store: { ...store(restored), doc: "inventory/branch" } });
  expect(await branch.stock(key)).toMatchObject({ available: "5" });
  expect((await branch.head()).tx).toBe("0");
});

it("forwards strict build capture and reexecutes detached slices without writes", async () => {
  const opaque = createDurableInventory({ wasm: new WebAssembly.Module(loadInventoryWasm()), store: store() });
  await expect(opaque.create({ requestId: "open" })).rejects.toThrow("BuildUnavailable");
  const storage = new MemoryStorage();
  const host = createDurableInventory({ wasm, store: store(storage) });
  await host.create({ requestId: "open" });
  const start = await host.pin();
  expect(start.buildDigest).toBe(await buildDigest(wasm));
  await host.apply({ requestId: "receive", baseTx: "0", edits: [
    receipt, hold, { action: "setRecipe", id: "plan", sku: "kit", components: [{ sku: key.sku, quantity: "2" }] },
    { action: "setReorder", id: "policy", policy: { ...key, safetyStock: "2", reorderPoint: "5", reorderQuantity: "10", onOrder: "0" } },
  ] });
  await host.apply({ requestId: "dispatch", baseTx: "1", edits: [
    { action: "ship", id: "sale", ...key, reservationId: "first", quantity: "4", method: "fifo",
      atUtc: "5", inventoryAccount: "stock", cogsAccount: "expense" },
  ] });
  expect((await host.changesSince({ tx: "1" })).changes[0]?.diff.shipments[0]?.total).toBe("92");
  expect((await host.explode({ sku: "kit", location: key.location, units: "1" })).maxBuildable).toBe("0");
  expect(await host.checkReorders()).toMatchObject([{ quantity: "10" }]);
  const end = await host.pin();
  const slice = await host.slice("0");
  const offline = new MemoryStorage();
  const before = offline.exportBytes();
  const { reexecute } = createDurableInventory({ wasm: loadInventoryWasm(), store: store(offline) });
  expect(await reexecute(slice, { start, end })).toMatchObject({ grade: "re-execute", state: (await host.read()).state });
  expect(offline.exportBytes()).toEqual(before);
});
