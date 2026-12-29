import assert from "node:assert/strict";
import { createBrain } from "@mayotray/brain";
import { loadBrainWasm } from "@mayotray/brain/node";
import { canonical, compileBuild, MemoryStorage } from "@mayotray/host";
import { createDurableInventory } from "@mayotray/inventory";
import { loadInventoryWasm } from "@mayotray/inventory/node";

export async function inventory(run, save) {
  const ctx = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
  const host = createDurableInventory({ wasm: compileBuild(loadInventoryWasm()), store: {
    brain: createBrain({ wasm: loadBrainWasm() }), storage: new MemoryStorage(), doc: "stock", actor: "cli",
    requireBuild: true, authorize: () => true, sampleContext: () => ctx,
  } });
  const { kit } = host;
  const west = { sku: "bolt", location: "west" };
  const east = { ...west, location: "east" };
  const south = { ...west, location: "south" };
  const north = { ...west, location: "north" };
  const wheel = { sku: "wheel", location: "west" };
  const demand = { ...wheel, units: "2" };
  const receive = { action: "receive", ...west, id: "bulk", quantity: "10", unitCost: "9007199254740993", currency: "USD" };
  const sale = { action: "ship", ...west, id: "old", method: "fifo", quantity: "1", atUtc: "10",
    cogsAccount: "cogs", inventoryAccount: "inventory" };
  const recipe = { action: "setRecipe", id: "plan", sku: "wheel", components: [{ sku: "bolt", quantity: "3" }] };
  const policy = { onOrder: "0", reorderPoint: "4", reorderQuantity: "10", safetyStock: "1" };
  await host.create({ requestId: "create" });
  const seed = await host.apply({ requestId: "seed", baseTx: "0", edits: [
    receive, { action: "transfer", id: "split", lotId: "bulk", from: "west", to: "east", quantity: "3" }, sale,
    { ...receive, id: "early", quantity: "1", unitCost: "17", serial: "S1", expiresUtc: "20" },
    { action: "reserve", ...west, id: "held", quantity: "2" },
    { action: "reserve", ...south, id: "pending", quantity: "2", allowBackorder: true },
    recipe, { ...recipe, id: "assembly", sku: "bike", components: [{ sku: "wheel", quantity: "2" }] },
    { action: "setReorder", id: "restock", policy: { ...policy, ...north } },
    { action: "setReorder", id: "local", policy: { ...policy, ...west } },
  ] });
  const start = await host.pin();
  const legacy = (await host.snapshot()).state;
  await host.checkpoint({ requestId: "seal", baseTx: start.tx });
  const opening = (await host.snapshot()).state;
  const inspect = run(["inspect", "-"], opening);
  assert.deepEqual(inspect.counts, { bins: 4, events: 0, total: 4 });
  const summary = (state, key, events) => {
    const { onHand, reserved, available } = kit.stock({ state, ...key });
    return { ...key, events, onHand, reserved, available };
  };
  assert.deepEqual(inspect.items, [east, west, south, north].map(key => summary(opening, key, 0)));
  const page = run(["inspect", "-", "--skip", "1", "--limit", "1"], opening);
  assert.deepEqual(page.items, inspect.items.slice(1, 2));
  assert.equal(page.omitted, 3);
  const query = ["--query", canonical(demand)];
  const audit = run(["audit", "-", ...query], opening, 2);
  assert.deepEqual(audit.items, [{ backorder: kit.stock({ state: opening, ...south }) },
    ...kit.checkReorders({ state: opening }).map(reorder => ({ reorder })),
    ...kit.explode({ state: opening, ...demand }).shortages.map(shortage => ({ shortage, demand }))]);
  const preview = run(["preview", save("legacy.json", legacy), "--set", '{"action":"checkpoint"}', ...query], "", 2);
  assert.deepEqual(preview.diff, kit.checkpoint({ state: legacy, baseTx: legacy.tx, ctx }).diff);
  assert.deepEqual(preview.audit, audit);
  const lot = ["--target", canonical({ ...west, lotId: "bulk" })];
  const old = ["--target", canonical({ ...west, eventId: sale.id })];
  assert.deepEqual(run(["trace", "-", ...lot], opening).items, [{ stock: kit.stock({ state: opening, ...west }) }]);
  assert.deepEqual(run(["trace", "-", ...old], opening, 2).items, []);
  assert.equal(run(["preview", "-", "--set", canonical(receive)], opening, 2).summary, "IdMismatch");
  const revise = { ...recipe, id: "revise", components: [{ sku: "spring", quantity: "1" }] };
  const [build] = run(["impact", "-", "--target", canonical(wheel), "--query", '{"units":"2"}'], opening).items;
  assert.deepEqual(build.before.bom, kit.explode({ state: opening, ...demand }));
  assert.deepEqual(build.before.usedBy, ["bike"]);
  const [change] = run(["impact", "-", "--target", canonical(west), "--set", canonical(revise)], opening).items;
  assert.deepEqual(change.before.usedBy, ["wheel"]);
  assert.deepEqual(change.after.usedBy, []);

  const tail = await host.apply({ requestId: "tail", baseTx: opening.tx, edits: [
    { action: "release", id: "cancel", reservationId: "pending", quantity: "2" },
    { action: "transfer", id: "move", lotId: "bulk", from: "east", to: "west", quantity: "1" },
    { action: "adjust", id: "gain", location: "west", lotId: "bulk", delta: "1" },
    { ...sale, id: "first", method: "fefo", reservationId: "held", quantity: "2" },
    { ...sale, id: "second", quantity: "2" }, revise, { ...recipe, id: "bundle", sku: "kit" },
  ] });
  const { state } = await host.snapshot();
  const { shipments } = JSON.parse(tail).value.changes;
  const trace = run(["trace", "-", ...lot], state);
  assert.deepEqual(trace.items, [{ stock: kit.stock({ state, ...west }) },
    ...state.events.slice(1, 5).map(event => ({ event, shipment: shipments.find(s => s.id === event.id) ?? null }))]);
  assert.deepEqual(trace.items[3].shipment.valuation.map(row => row.lot.lotId), ["early", "bulk"]);
  assert.equal(trace.items[4].shipment.total, "18014398509481986");
  assert.deepEqual(run(["trace", "-", "--target", canonical(south)], state).items,
    [{ stock: kit.stock({ state, ...south }) }, { event: state.events[0], shipment: null }]);
  assert.deepEqual(run(["inspect", "-"], state).items,
    [summary(state, east, 1), summary(state, west, 4), summary(state, south, 1), summary(state, north, 0)]);
  const ship = { ...sale, id: "next", quantity: "2" };
  const next = kit.apply({ state, baseTx: state.tx, ctx, edits: [ship] });
  const [impact] = run(["impact", "-", "--target", canonical(west), "--set", canonical(ship)], state).items;
  assert.deepEqual(impact.before.usedBy, ["kit"]);
  assert.deepEqual(impact.after.stock, kit.stock({ state: next.state, ...west }));
  assert.deepEqual(impact.after.reorder, kit.checkReorders({ state: next.state }).find(r => r.policy.location === "west"));
  assert.deepEqual(impact.shipments, next.diff.shipments);
  const proposed = run(["preview", save("tail.json", state), "--set", canonical(ship)], "", 2);
  assert.deepEqual(proposed.diff, next.diff);
  assert.deepEqual(proposed.audit, run(["audit", "-"], next.state, 2));
  assert.equal(proposed.audit.counts.negatives, 0);

  const end = await host.pin();
  const slice = await host.slice(start.tx);
  const pins = ["--pins", save("stock.pins", { start, end })];
  assert.equal(run(["replay", "-", ...pins], slice).items[0].assurance, "exact");
  assert.equal(run(["replay", "-", "--restore", ...pins], slice).digest, end.stateDigest);
  assert.deepEqual(run(["diff", "-", `${start.tx}..${opening.tx}`, ...pins], slice).items, slice.tail[0].patch);
  assert.deepEqual(run(["trace", "-", "--at", start.tx, ...pins, ...old], slice).items[1].shipment,
    JSON.parse(seed).value.changes.shipments[0]);
  assert.deepEqual(run(["inspect", "-", "--at", opening.tx, ...pins], slice), inspect);
  assert.deepEqual(run(["trace", "-", "--at", end.tx, ...pins, ...lot], slice), trace);

  const rotated = kit.checkpoint({ state, baseTx: state.tx, ctx, archive: "eventIdsAndSerials" }).state;
  assert.deepEqual(run(["trace", "-", ...lot], rotated).items, [{ stock: kit.stock({ state: rotated, ...west }) }]);
  const batch = kit.apply({ state: rotated, baseTx: rotated.tx, ctx, edits: Array.from({ length: 128 }, (_, i) =>
    ({ ...receive, id: `new-${i}`, quantity: "1", unitCost: "2" })) }).state;
  const last = kit.apply({ state: batch, baseTx: batch.tx, ctx, edits: [{ ...ship, quantity: "6" }] });
  const selected = canonical({ ...west, lotId: "bulk", eventId: ship.id });
  assert.deepEqual(run(["trace", "-", "--target", selected], last.state).items[1].shipment, last.diff.shipments[0]);

  const holds = Array.from({ length: 257 }, (_, i) => {
    const location = `rack-${i}`;
    const quantity = "9007199254740992";
    return [{ ...receive, id: `lot-${i}`, location, quantity, unitCost: "0" },
      { action: "reserve", ...west, id: `order-${i}`, location, allowBackorder: i === 0,
        quantity: i === 0 ? "9007199254740993" : quantity }];
  }).flat();
  let many = kit.init({ ctx }).state;
  for (let i = 0; i < holds.length; i += 128) {
    many = kit.apply({ state: many, baseTx: many.tx, ctx, edits: holds.slice(i, i + 128) }).state;
  }
  const sealed = kit.checkpoint({ state: many, baseTx: many.tx, ctx }).state;
  const backorder = kit.stock({ state: sealed, ...west, location: "rack-0" });
  assert.equal(backorder.available, "-1");
  for (const input of [many, sealed]) assert.deepEqual(run(["audit", "-"], input, 2).items, [{ backorder }]);
}
