import { readFileSync } from "node:fs";
import { canonical, createWasmBrainPort, MemoryStorage } from "@mayotray/host";
import {
  compileBuild, createDurableInventory, createInventory, type Edit, type Lot, type Opening, type Shipment, type Snapshot,
} from "@mayotray/inventory";
import { loadInventoryWasm } from "@mayotray/inventory/node";
import { expect, it } from "vitest";

const wasm = compileBuild(loadInventoryWasm());
const kit = createInventory({ wasm });
const ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const key = { sku: "bolt", location: "west" };
const receipt = { action: "receive", ...key, id: "z", currency: "USD", quantity: "8", unitCost: "9007199254740993" } as const;
const sale = { action: "ship", ...key, id: "sale", method: "fifo", quantity: "1", atUtc: "10",
  cogsAccount: "cogs", inventoryAccount: "inventory" } as const;
const initial = kit.init({ ctx }).state;
const apply = (state: Snapshot, ...edits: Edit[]) => kit.apply({ state, ctx, baseTx: state.tx, edits });
const checkpoint = (state: Snapshot) => kit.checkpoint({ state, ctx, baseTx: state.tx });
const policy = { ...key, onOrder: "2", safetyStock: "4", reorderPoint: "10", reorderQuantity: "50" };

function fixture() {
  return apply(initial,
    receipt,
    { ...receipt, id: "a", quantity: "1", serial: "S1", expiresUtc: "13" },
    { action: "transfer", from: "west", to: "east", lotId: "z", id: "split", quantity: "3" },
    { action: "reserve", ...key, quantity: "5", id: "first" },
    { action: "reserve", ...key, quantity: "3", id: "second", allowBackorder: true },
    { action: "release", id: "cancel", reservationId: "first", quantity: "1" },
    { action: "setRecipe", id: "plan", sku: "wheel", components: [{ sku: "bolt", quantity: "2" }] },
    { action: "setRecipe", id: "revise", sku: "wheel", components: [{ sku: "bolt", quantity: "3" }] },
    { action: "setRecipe", id: "bike", sku: "bike", components: [{ sku: "wheel", quantity: "2" }] },
    { action: "setReorder", id: "old", policy },
    { action: "setReorder", id: "new", policy: { ...policy, reorderQuantity: "70" } },
  ).state;
}

it("seals exact live layers, hold priority and current plans without revising old v1 snapshots", () => {
  expect(kit.info().capabilities).toContain("checkpoint");
  expect(initial).toEqual({ engine: "mayotray.inventory/1", schema: 1, tx: "0", events: [] });
  expect(checkpoint(initial).state).toEqual({ ...initial, tx: "1" });
  const before = fixture();
  const bytes = canonical(before);
  const saved = checkpoint(before);
  const { state, diff } = saved;
  expect(kit.apply({ state: before, baseTx: "1", ctx, edits: [{ action: "checkpoint" }] })).toEqual(saved);
  expect(checkpoint(before)).toEqual(saved);
  expect(state).toMatchObject({ tx: "2", events: [], opening: {
    eventCount: "11", checkpointCount: "1", eventIds: before.events.map(event => event.id),
    lots: [{ lotId: "z", unitCost: receipt.unitCost, balances: [
      { location: "east", quantity: "3" }, { location: "west", quantity: "5" },
    ] }, { lotId: "a", serial: "S1", expiresUtc: "13" }],
    reservations: [{ id: "first", quantity: "4" }, { id: "second", quantity: "3" }],
    recipes: [{ sku: "wheel", components: [{ sku: "bolt", quantity: "3" }] }, { sku: "bike" }],
    policies: [{ ...policy, reorderQuantity: "70" }],
  } });
  expect(diff).toEqual({ v: 1, baseTx: "1", tx: "2", shipments: [], recomputedDependents: [],
    changedInputs: [{ element: { named: { namespace: "mayotray.inventory", key: "opening" } } }] });
  expect(checkpoint(state).state).toEqual({ ...state, tx: "3" });
  expect(kit.fork({ state }).state).toEqual({ ...state, tx: "0" });
  expect(kit.fromRows(kit.toRows(state).reverse())).toEqual(state);
  for (const location of ["east", "west"]) {
    expect(kit.stock({ state, ...key, location })).toEqual(kit.stock({ state: before, ...key, location }));
    const query = { location, sku: "bike", units: "2" };
    expect(kit.explode({ state, ...query })).toEqual(kit.explode({ state: before, ...query }));
  }
  expect(kit.checkReorders({ state })).toEqual(kit.checkReorders({ state: before }));
  expect(() => apply(state, { ...sale, reservationId: "second", quantity: "3" })).toThrow("Shortage");
  const moves: Edit[] = [
    { action: "release", reservationId: "first", quantity: "3", id: "cancel-more" },
    { action: "transfer", lotId: "z", from: "east", to: "west", quantity: "2", id: "back" },
    { ...sale, reservationId: "second", method: "fefo", quantity: "2" },
  ];
  const shipped = apply(state, ...moves);
  expect(shipped.diff.shipments).toEqual(apply(before, ...moves).diff.shipments);
  expect(shipped.diff.shipments[0]?.valuation.map(row => row.lot.lotId)).toEqual(["a", "z"]);
  expect(apply(shipped.state, ...moves).diff.shipments).toEqual([]);
  const again = checkpoint(shipped.state).state;
  expect(again.opening).toMatchObject({ checkpointCount: "2", eventCount: "14", retiredSerials: ["S1"] });
  expect(() => apply(again, { ...receipt, id: "reuse", quantity: "1", serial: "S1" })).toThrow("DuplicateSerial");
  expect(() => apply(again, { ...receipt, id: "restock" }, ...moves)).toThrow("IdMismatch");
  expect(() => apply(again, receipt)).toThrow("IdMismatch");
  expect(() => apply(again, { action: "adjust", lotId: "a", location: "west", id: "gain", delta: "1" })).toThrow("UnknownLot");
  expect(() => kit.checkpoint({ state, baseTx: "1", ctx })).toThrow("Conflict");
  expect(() => kit.checkpoint({ state, baseTx: "2", ctx: { ...ctx, seed: "-1" } })).toThrow("InvalidContext");
  expect(() => kit.apply({ state: before, baseTx: "1", ctx, edits: [receipt, { action: "checkpoint" }] })).toThrow("InvalidRequest");
  expect(canonical(before)).toBe(bytes);
});

it("retains currency and serial uniqueness even with no live lots", () => {
  const before = apply(initial, { ...receipt, quantity: "1", serial: "S0" }, sale).state;
  const state = checkpoint(before).state;
  expect(state.opening).toMatchObject({ lots: [], retiredSerials: ["S0"], currencies: [{ sku: "bolt", currency: "USD" }] });
  expect(() => apply(state, { ...receipt, id: "new", currency: "EUR" })).toThrow("CurrencyMismatch");
  expect(() => apply(state, { ...receipt, id: "dup", quantity: "1", serial: "S0" })).toThrow("DuplicateSerial");
  expect(() => apply(state, { ...receipt, id: "new" }, sale)).toThrow("IdMismatch");
});

it("archives only closed IDs when requested, never live identities or SKU currencies", () => {
  const before = fixture();
  const archived = kit.checkpoint({ state: before, baseTx: before.tx, ctx, archive: "eventIds" });
  const { state } = archived;
  expect(state.opening).toMatchObject({
    eventIds: ["z", "a", "first", "second"], eventCount: "11", archivedEventCount: "7", archivedSerialCount: "0",
  });
  expect(kit.stock({ state, ...key })).toEqual(kit.stock({ state: before, ...key }));
  for (const id of ["z", "a", "first", "second"]) expect(() => apply(state, { ...receipt, id })).toThrow("IdMismatch");
  expect(() => apply(state, { ...receipt, id: "try", serial: "S1", quantity: "1" })).toThrow("DuplicateSerial");
  const sold = apply(state, { ...sale, method: "fefo", reservationId: "first" }).state;
  const compact = kit.checkpoint({ state: sold, baseTx: sold.tx, ctx, archive: "eventIds" }).state;
  expect(compact.opening).toMatchObject({ eventCount: "12", archivedEventCount: "9", retiredSerials: ["S1"] });
  expect(() => apply(compact, { ...receipt, id: "try", serial: "S1", quantity: "1" })).toThrow("DuplicateSerial");
  const purge = kit.checkpoint({ state: compact, baseTx: compact.tx, ctx, archive: "eventIdsAndSerials" }).state;
  expect(purge.opening).toMatchObject({
    eventCount: "12", checkpointCount: "2", archivedEventCount: "9", archivedSerialCount: "1", retiredSerials: [],
  });
  expect(() => apply(purge, { ...receipt, id: "try", currency: "CAD" })).toThrow("CurrencyMismatch");
  expect(apply(purge, { ...receipt, id: "sale", serial: "S1", quantity: "1" }).state.events).toHaveLength(1);
});

it("keeps fixed live inventory bounded for 10,240 more events with host-archived identities", () => {
  const pinned = { sku: "lathe", location: "east" };
  let state = apply(initial, { ...receipt, ...pinned, id: "fixed", quantity: "1", serial: "L0" },
    { action: "reserve", ...pinned, id: "hold", quantity: "1" }).state;
  const live = kit.stock({ state, ...pinned });
  const widths: number[] = [];
  for (let i = 0; i < 80; i++) {
    const edits: Edit[] = [];
    for (let j = 0; j < 64; j++) {
      const id = `${i}-${j}`;
      edits.push({ ...receipt, id, serial: `s-${id}`, quantity: "1" }, { ...sale, id: `ship-${id}` });
    }
    state = apply(state, ...edits).state;
    state = kit.checkpoint({ state, baseTx: state.tx, ctx, archive: "eventIdsAndSerials" }).state;
    widths.push(canonical(state).length);
    expect(state.opening).toMatchObject({
      checkpointCount: String(i + 1), eventCount: String(128 * (i + 1) + 2), archivedEventCount: String(128 * (i + 1)),
      archivedSerialCount: String(64 * (i + 1)), eventIds: ["fixed", "hold"], retiredSerials: [],
    });
    expect(kit.stock({ state, ...pinned })).toEqual(live);
  }
  expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(12);
  expect(kit.stock({ state, ...key }).onHand).toBe("0");
});

it("ships more than one journal of live lots in their original order", () => {
  let state = initial;
  for (let start = 0; start < 2048; start += 128) {
    state = apply(state, ...Array.from({ length: 128 }, (_, i) => ({
      ...receipt, id: `lot-${2048 - start - i}`, quantity: "1", unitCost: "2",
    }))).state;
  }
  state = checkpoint(state).state;
  const result = apply(state, { ...receipt, id: "last", quantity: "1", unitCost: "3" }, { ...sale, quantity: "2049" });
  const shipment = result.diff.shipments[0]!;
  expect(shipment.total).toBe("4099");
  expect(shipment.valuation.map(row => row.lot.lotId)).toEqual([
    ...Array.from({ length: 2048 }, (_, i) => `lot-${2048 - i}`), "last",
  ]);
  expect(kit.stock({ state: checkpoint(result.state).state, ...key }).onHand).toBe("0");
});

it("refuses malformed opening states on reads and mutations without partial changes", () => {
  const valid = checkpoint(fixture()).state;
  const opening = valid.opening!;
  const [lot, serial] = opening.lots as readonly [Opening["lots"][number], Opening["lots"][number]];
  const { expiresUtc: _expiry, ...missingExpiry } = serial;
  const { serial: _serial, ...missingSerial } = serial;
  const hold = opening.reservations[0]!;
  const patches = [
    { checkpointCount: "18446744073709551615" }, { checkpointCount: "0" }, { eventCount: "12" },
    { archivedEventCount: "1" }, { archivedSerialCount: "1" }, { eventCount: "0" },
    { eventCount: "2050", archivedEventCount: "2039" },
    { eventIds: [...opening.eventIds.slice(1), "a"] }, { eventIds: ["missing", ...opening.eventIds.slice(1)] },
    { eventIds: [...opening.eventIds].reverse() }, { currencies: [] }, { currencies: [...opening.currencies, ...opening.currencies] },
    { lots: [lot, lot] }, { lots: [serial, lot] }, { lots: [{ ...lot, balances: [] }] },
    { lots: [lot, missingSerial] }, { lots: [lot, missingExpiry] },
    { lots: [{ ...lot, balances: [...lot.balances, ...lot.balances] }] },
    { lots: [{ ...serial, balances: lot.balances }] }, { lots: [{ ...serial, balances: [{ location: "x", quantity: "2" }] }] },
    { lots: [{ ...lot, unitCost: "-1" }] }, { lots: [{ ...lot, expiresUtc: "01" }] },
    { lots: [{ ...lot, balances: [{ location: "x", quantity: "0" }] }] },
    { lots: [{ ...lot, balances: [{ location: "west", quantity: "9223372036854775807" }] }, serial] },
    { reservations: [hold, hold] }, { reservations: [{ ...hold, id: "z" }] }, { reservations: [{ ...hold, quantity: "-1" }] },
    { reservations: [{ ...hold, quantity: "9223372036854775807" }, opening.reservations[1]] },
    { policies: [policy, policy] }, { policies: [{ ...policy, reorderQuantity: "0" }] },
    { recipes: [...opening.recipes, { sku: "bolt", components: [{ sku: "bike", quantity: "1" }] }] },
    { retiredSerials: ["S1"] }, { retiredSerials: ["S0", "S0"] }, { invalid: [] },
  ];
  for (const patch of patches) {
    const state = { ...valid, opening: { ...opening, ...patch } } as Snapshot;
    const before = canonical(state);
    for (const run of [
      () => kit.validate({ state }), () => kit.stock({ state, ...key }), () => checkpoint(state),
      () => apply(state, { ...receipt, id: "fresh" }),
    ]) expect(run, JSON.stringify(patch)).toThrowError(expect.objectContaining({ name: "HostError" }));
    expect(canonical(state)).toBe(before);
  }
  expect(() => kit.validate({ state: { ...valid, events: [receipt] } })).toThrow("IdMismatch");
  expect(() => checkpoint({ ...valid, tx: "18446744073709551615" })).toThrow("LimitExceeded");
  const max = { ...valid, opening: { ...opening, eventCount: "18446744073709551615",
    checkpointCount: "18446744073709551615", archivedEventCount: "18446744073709551604" } };
  expect(() => apply(max, { ...receipt, id: "extra" })).toThrow("LimitExceeded");
  expect(() => checkpoint({ ...max, events: [{ ...receipt, id: "extra" }] })).toThrow("LimitExceeded");
  const rows = kit.toRows(valid);
  expect(() => kit.fromRows([...rows, rows.find(row => row.relation === "opening")!])).toThrow("CorruptHistory");
  expect(() => kit.fromRows(rows.map(row => row.relation === "opening" ? { ...row, body: "{}" } : row))).toThrow("CorruptHistory");
});

it("commits a checkpoint through the host with historical reads, exact retry and detached replay", async () => {
  const brain = createWasmBrainPort(new WebAssembly.Module(
    readFileSync(new URL(import.meta.resolve("@mayotray/brain/wasm/mayotray_brain.wasm"))),
  ));
  const storage = new MemoryStorage();
  const store = { brain, storage, doc: "stock", actor: "operator", authorize: () => true, sampleContext: () => ctx, requireBuild: true };
  const live = createDurableInventory({ wasm, store });
  await live.create({ requestId: "open" });
  const start = await live.pin();
  await live.apply({ requestId: "receive", baseTx: "0", edits: [receipt] });
  const request = { requestId: "rotate", baseTx: "1", archive: "eventIds" } as const;
  const result = await live.checkpoint(request);
  await live.apply({ requestId: "ship", baseTx: "2", edits: [sale] });
  const cold = createDurableInventory({ wasm, store: { ...store, storage: MemoryStorage.importBytes(storage.exportBytes()) } });
  expect(await cold.checkpoint(request)).toBe(result);
  await expect(cold.checkpoint({ requestId: "rotate", baseTx: "1" })).rejects.toThrow("RequestMismatch");
  expect((await cold.read({ at: "1" })).state.events).toHaveLength(1);
  expect((await cold.read({ at: "2" })).state.events).toEqual([]);
  expect((await cold.stock({ ...key, at: "2" })).onHand).toBe("8");
  expect((await cold.stock(key)).onHand).toBe("7");
  await expect(cold.checkpoint({ ...request, requestId: "stale" })).rejects.toThrow("Conflict");
  const [seal, tail] = await storage.range(store.doc, "1", "3");
  expect(seal!.patch.map(row => row.relation)).toEqual(["event", "meta", "opening"]);
  expect(tail!.patch.map(row => row.relation)).toEqual(["event", "meta"]);
  const offline = new MemoryStorage();
  const detached = createDurableInventory({ wasm, store: { ...store, storage: offline } });
  const bytes = offline.exportBytes();
  expect(await detached.reexecute(await cold.slice("0"), { start, end: await cold.pin() })).toMatchObject({
    grade: "re-execute", state: (await cold.read()).state,
  });
  expect(offline.exportBytes()).toEqual(bytes);
});

it.each(["fifo", "fefo"] as const)("matches independent %s valuations for 5,000 events over three checkpoints", { timeout: 30_000 }, method => {
  const layers: Lot[] = [];
  let state = initial;
  let checkpoints = 0;
  let shipments = 0;
  for (let base = 0; base < 5000; base += 128) {
    const edits: Edit[] = [];
    const expected: Shipment[] = [];
    const end = Math.min(base + 128, 5000);
    for (let i = base; i < end; i++) {
      const id = `event-${i}`;
      if (i % 4 < 2) {
        const quantity = i === 0 ? "5" : i === 1 ? "19" : i % 4 === 0 ? "3" : "4";
        const expiresUtc = i === 0 ? "10" : i % 8 === 0 ? null : String(11 + i % 5);
        const unitCost = String(9007199254740993n + BigInt(i));
        edits.push({ ...receipt, id, quantity, unitCost, expiresUtc });
        layers.push({ lotId: id, currency: "USD", quantity, unitCost, expiresUtc, serial: null });
        continue;
      }
      const quantity = i % 4 === 2 ? "2" : "5";
      edits.push({ ...sale, id, method, quantity });
      let need = BigInt(quantity);
      let total = 0n;
      const valuation: Shipment["valuation"][number][] = [];
      const eligible = layers.filter(lot => lot.expiresUtc === null || BigInt(lot.expiresUtc) > 10n);
      if (method === "fefo") eligible.sort((a, b) => Number(a.expiresUtc ?? Infinity) - Number(b.expiresUtc ?? Infinity));
      for (const layer of eligible) {
        const available = BigInt(layer.quantity);
        const take = available < need ? available : need;
        const amount = take * BigInt(layer.unitCost);
        valuation.push({ amount: String(amount), lot: { ...layer, quantity: String(take) } });
        total += amount;
        need -= take;
        layer.quantity = String(available - take);
        if (layer.quantity === "0") layers.splice(layers.indexOf(layer), 1);
        if (!need) break;
      }
      expect(need).toBe(0n);
      expected.push({ id, valuation, total: String(total), lines: [
        { side: "debit", accountId: "cogs", currency: "USD", amount: String(total) },
        { side: "credit", accountId: "inventory", currency: "USD", amount: String(total) },
      ] });
    }
    const batch = apply(state, ...edits);
    expect(batch.diff.shipments).toEqual(expected);
    shipments += batch.diff.shipments.length;
    state = batch.state;
    if (end % 2048 === 0 || end === 5000) {
      if (end !== 5000) expect(() => apply(state, receipt)).toThrow("LimitExceeded");
      const before = kit.stock({ state, ...key });
      expect(before.lots).toEqual(layers);
      state = end === 4096
        ? kit.checkpoint({ state, baseTx: state.tx, ctx, archive: "eventIds" }).state
        : checkpoint(state).state;
      expect(state.events).toEqual([]);
      expect(state.opening!.checkpointCount).toBe(String(++checkpoints));
      expect(state.opening!.eventCount).toBe(String(end));
      expect(state.opening!.eventIds.length + Number(state.opening!.archivedEventCount)).toBe(end);
      expect(kit.stock({ state, ...key })).toEqual(before);
    }
  }
  expect(shipments).toBe(2500);
  expect(checkpoints).toBe(3);
});
