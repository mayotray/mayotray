import { createPlan, planWasmUrl, type Edit as PlanEdit, type Snapshot as Plan } from "@mayotray/plan";
import { createInventory, inventoryWasmUrl, type Command, type Edit as Event, type InventoryClient, type Shipment,
  type Snapshot as Inventory, type StockKey } from "@mayotray/inventory";
import { context, digest, json, preview, requireDomain, requireInput, wasm, type Options, type Report,
  type Row } from "./contract.js";

function summary(state: Plan | Inventory) {
  return { summary: `${state.engine} · tx ${state.tx}`, digest: digest(state) };
}

function dependents(state: Plan, target: string) {
  const selector = target.trimStart().startsWith("{") ? json(target) : null;
  const taskId = selector ? selector.taskId : state.tasks.find(t => t.id === target)?.id;
  const resourceId = selector ? selector.resourceId : state.resources.find(r => r.id === target)?.id;
  requireInput(!selector || Object.keys(selector).length === 1 &&
    typeof (taskId ?? resourceId) === "string", "Expected taskId or resourceId");
  requireInput(!taskId || !resourceId, "Ambiguous ID; specify taskId or resourceId");
  requireDomain(state.tasks.some(t => t.id === taskId) || state.resources.some(r => r.id === resourceId),
    "Unknown task or resource");
  const successors = new Map<string, string[]>();
  const affected = new Set<string>();
  for (const task of state.tasks) {
    if (task.assignments?.some(a => a.resource === resourceId)) affected.add(task.id);
    for (const edge of task.dependencies ?? []) {
      const children = successors.get(edge.from) ?? [];
      children.push(task.id);
      successors.set(edge.from, children);
    }
  }
  if (typeof taskId === "string") for (const id of successors.get(taskId) ?? []) affected.add(id);
  for (const id of affected) for (const child of successors.get(id) ?? []) affected.add(child);
  return Array.from(affected, taskId => ({ taskId }));
}

export function plan(state: Plan, args: Options): Report {
  requireInput(args.query === undefined, "Plan does not accept --query");
  const kit = createPlan({ wasm: wasm(planWasmUrl) });
  kit.validate({ state });
  const counts = { tasks: state.tasks.length, resources: state.resources.length,
    dependencies: state.tasks.reduce((n, task) => n + (task.dependencies?.length ?? 0), 0) };
  if (args.verb === "inspect") return { ...summary(state), counts,
    items: state.tasks.map(({ id, durationDays, durationHours }) => ({ id, durationDays, durationHours })) };
  function audit(state: Plan): Report {
    const { conflicts } = kit.schedule({ state });
    return { ...summary(state), items: conflicts, counts: { conflicts: conflicts.length },
      ...(conflicts.length && { severity: "error" }) };
  }
  if (args.verb === "audit") return audit(state);
  if (args.verb === "trace") {
    const task = state.tasks.find(t => t.id === args.target);
    requireDomain(task, "Unknown task");
    const schedule = kit.schedule({ state });
    const timing = new Map(schedule.tasks.map(t => [t.id, t]));
    return { summary: "plan · scheduled timing and structural predecessors", digest: digest(state),
      items: [{ task, timing: timing.get(task.id),
      predecessors: task.dependencies?.map(edge => ({ ...edge, timing: timing.get(edge.from) })) ?? [],
      criticalEdges: schedule.criticalEdges.filter(e => e.to === task.id || e.from === task.id) }] };
  }
  const apply = () => kit.apply({ state: structuredClone(state), baseTx: state.tx, ctx: state.ctx,
    edits: [json(args.set!) as PlanEdit] });
  if (args.verb === "preview") {
    const next = apply();
    return preview(state, next.diff, () => audit(next.state));
  }
  const tasks = dependents(state, args.target!);
  const items: Row[] = [...tasks];
  if (args.set !== undefined) items.unshift({ comparison: kit.compare({ baseline: state, state: apply().state }) });
  return { summary: "plan · potential dependents in baseline" + (args.set ? "; comparison covers entire edit" : ""),
    digest: digest(state), items, counts: { dependents: tasks.length } };
}

function bins({ opening, events }: Inventory) {
  const index = new Map<string, StockKey & { events: Event[]; openingAvailable: bigint }>();
  const lotSkus = new Map<string, string>();
  const reservations = new Map<string, StockKey>();
  function bin({ sku, location }: StockKey) {
    const id = `${sku}/${location}`;
    if (!index.has(id)) index.set(id, { sku, location, events: [], openingAvailable: 0n });
    return index.get(id)!;
  }
  for (const { lotId, sku, balances } of opening?.lots ?? []) {
    lotSkus.set(lotId, sku);
    for (const { location, quantity } of balances) bin({ sku, location }).openingAvailable += BigInt(quantity);
  }
  for (const hold of opening?.reservations ?? []) {
    reservations.set(hold.id, hold);
    bin(hold).openingAvailable -= BigInt(hold.quantity);
  }
  for (const policy of opening?.policies ?? []) bin(policy);
  for (const event of events) {
    function add(key: StockKey) { bin(key).events.push(event); }
    switch (event.action) {
      case "setRecipe": break;
      case "setReorder": add(event.policy); break;
      case "receive": lotSkus.set(event.id, event.sku); add(event); break;
      case "reserve": reservations.set(event.id, event); add(event); break;
      case "ship": add(event); break;
      case "release": add(reservations.get(event.reservationId)!); break;
      case "adjust": add({ sku: lotSkus.get(event.lotId)!, location: event.location }); break;
      case "transfer": {
        const sku = lotSkus.get(event.lotId)!;
        add({ sku, location: event.from });
        add({ sku, location: event.to });
      }
    }
  }
  return index;
}

function shipments(kit: InventoryClient, source: Inventory) {
  const byId = new Map<string, Shipment>();
  const { events } = source;
  let { state } = kit.fork({ state: { ...source, events: [] } });
  for (let i = 0; i < events.length; i += 128) {
    const next = kit.apply({ state, baseTx: state.tx, ctx: context, edits: events.slice(i, i + 128) });
    for (const shipment of next.diff.shipments) byId.set(shipment.id, shipment);
    state = next.state;
  }
  return byId;
}

function stockKey({ sku, location }: Row): StockKey {
  requireInput(typeof sku === "string" && typeof location === "string", "Expected sku and location");
  return { sku, location };
}

export function inventory(state: Inventory, args: Options): Report {
  requireInput(args.verb !== "inspect" || args.query === undefined, "Inventory inspect does not accept --query");
  const kit = createInventory({ wasm: wasm(inventoryWasmUrl) });
  kit.validate({ state });
  if (args.verb === "inspect") {
    const all = [...bins(state).values()];
    const items = all.slice(args.skip, args.skip + args.limit).map(({ sku, location, events }) => {
      const { onHand, reserved, available } = kit.stock({ state, sku, location });
      return { sku, location, events: events.length, onHand, reserved, available };
    });
    return { ...summary(state), items, paged: true, omitted: all.length - items.length,
      counts: { events: state.events.length, bins: all.length } };
  }
  const query = args.query === undefined ? null : json(args.query);
  function audit(state: Inventory): Report {
    const candidates = [...bins(state).values()].filter(bin => bin.openingAvailable < 0n ||
      bin.events.some(e => e.action === "reserve" && e.allowBackorder));
    requireDomain(candidates.length <= 256, "Audit exceeds 256 backorder bins");
    const negatives = candidates.map(({ sku, location }) => kit.stock({ state, sku, location }))
      .filter(stock => BigInt(stock.available) < 0n);
    const reorders = kit.checkReorders({ state });
    const shortages = query ? kit.explode({ ...stockKey(query), units: query.units as string, state }).shortages : [];
    const items = [...negatives.map(stock => ({ backorder: stock })), ...reorders.map(reorder => ({ reorder })),
      ...shortages.map(shortage => ({ shortage, demand: query }))];
    return { ...summary(state), items, counts: { negatives: negatives.length, reorders: reorders.length,
      shortages: shortages.length }, ...(items.length && { severity: "error" }) };
  }
  if (args.verb === "audit" || args.verb === "preview") {
    if (query) {
      stockKey(query);
      requireInput(typeof query.units === "string" && Object.keys(query).length === 3,
        "Expected --query with sku, location and units");
    }
    if (args.verb === "audit") return audit(state);
  }
  const next = args.set === undefined ? null : kit.apply({ state: structuredClone(state), ctx: context,
    baseTx: state.tx, edits: [json(args.set) as Command] });
  if (args.verb === "preview") return preview(state, next!.diff, () => audit(next!.state));
  const target = json(args.target!);
  const key = stockKey(target);
  if (args.verb === "trace") {
    const { lotId, eventId } = target;
    requireInput(!query && Object.keys(target).every(k => ["sku", "location", "lotId", "eventId"].includes(k)) &&
      (lotId === undefined || typeof lotId === "string") && (eventId === undefined || typeof eventId === "string"),
      "Expected StockKey with optional lotId and eventId");
    const stock = kit.stock({ state, ...key });
    const events = bins(state).get(`${key.sku}/${key.location}`)?.events ?? [];
    const effects = events.some(e => e.action === "ship") ? shipments(kit, state) : new Map<string, Shipment>();
    const journal = events.filter(e => (eventId === undefined || eventId === e.id) &&
      (lotId === undefined || e.action === "receive" && lotId === e.id || "lotId" in e && lotId === e.lotId ||
        effects.get(e.id)?.valuation.some(v => v.lot.lotId === lotId)));
    requireDomain(journal.length || eventId === undefined && (lotId === undefined || stock.lots.some(l => l.lotId === lotId)),
      state.opening ? "No matching active inventory event; use retained history for sealed events" : "No matching inventory event");
    const scope = state.opening ? `; ${state.opening.eventCount} sealed events excluded` : "";
    return { summary: `inventory · current bin stock, matching events and replayed shipments${scope}`, digest: digest(state),
      items: [{ stock }, ...journal.map(event => ({ event, shipment: effects.get(event.id) ?? null }))] };
  }
  requireInput(Object.keys(target).length === 2 && (!query || Object.keys(query).length === 1 &&
    typeof query.units === "string"), "Expected StockKey and optional --query with units");
  const units = typeof query?.units === "string" ? query.units : "1";
  function projection(state: Inventory) {
    const recipes = new Map(state.opening?.recipes.map(r => [r.sku, r.components]));
    for (const event of state.events) if (event.action === "setRecipe") recipes.set(event.sku, event.components);
    const usedBy = [...recipes].filter(([, parts]) => parts.some(part => part.sku === key.sku)).map(([sku]) => sku);
    const reorder = kit.checkReorders({ state }).find(r => r.policy.sku === key.sku && r.policy.location === key.location);
    return { stock: kit.stock({ state, ...key }), usedBy, reorder: reorder ?? null,
      ...(recipes.has(key.sku) && { units, bom: kit.explode({ state, ...key, units }) }) };
  }
  const before = projection(state);
  const after = next && projection(next.state);
  requireDomain(!query || before.bom || after?.bom, "Units require a recipe for the selected SKU");
  return { summary: "inventory · selected bin, recipe and direct consumers" + (next ? "; shipments cover entire edit" : ""),
    digest: digest(state), items: [{ before, ...(next && { after, shipments: next.diff.shipments }) }] };
}
