import { canonical, HostError } from "@mayotray/host";
import { createInventory } from "@mayotray/inventory";
import { loadInventoryWasm } from "@mayotray/inventory/node";
import { createSearch } from "@mayotray/search";
import { loadSearchWasm } from "@mayotray/search/node";

const ctx = { clockMs: "1768521600000", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const source = snapshot => ({ kind: "snapshot", snapshot });
const input = (state, fields = {}) => ({ source: source(state), limit: 8, skip: 0, ...fields });
const first = (setup, project) => async () => [project(await setup())];
const slice = (rows, { limit, skip }) => {
  const page = rows.slice(skip, skip + limit);
  return { rows: page, total: rows.length, omitted: rows.length - page.length };
};
const report = (state, request, rows, fields = {}) => ({ tx: state.tx, ...fields, ...slice(rows, request) });
const audit = (state, request, findings) => report(state, request, findings, { clean: findings.length === 0 });
const apply = (client, state, edits, context = ctx) => client.apply({ state, baseTx: state.tx, ctx: context, edits });
const refusal = error => {
  if (!(error instanceof HostError)) throw error;
  return error.code;
};
const check = (findings, operation, run, selector = {}) => {
  try {
    return run();
  } catch (error) {
    findings.push({ kind: "refusal", operation, ...selector, code: refusal(error) });
  }
};
const session = start => {
  let pending;
  return () => pending ??= Promise.resolve().then(start);
};

const inventory = session(() => {
  const client = createInventory({ wasm: loadInventoryWasm() });
  const bin = { sku: "pin", location: "warehouse" };
  const kit = { ...bin, sku: "kit" };
  const receive = { action: "receive", currency: "USD", unitCost: "23" };
  const { state } = apply(client, client.init({ ctx }).state, [
    { ...receive, ...bin, id: "pin-lot", quantity: "5", expiresUtc: "1769817600000" },
    { ...receive, ...kit, id: "kit-lot", quantity: "6" },
    { action: "transfer", id: "transfer-1", lotId: "pin-lot", from: bin.location, to: "overflow", quantity: "1" },
    { action: "reserve", id: "order-1", ...bin, quantity: "6", allowBackorder: true },
    { action: "setReorder", id: "pin-policy", policy: {
      ...bin, onOrder: "0", safetyStock: "1", reorderPoint: "2", reorderQuantity: "15",
    } },
    { action: "setRecipe", id: "kit-recipe", sku: kit.sku, components: [{ sku: bin.sku, quantity: "2" }] },
  ]);
  const edits = [
    { ...receive, ...bin, id: "pin-lot-2", quantity: "9" },
    { action: "ship", ...kit, id: "shipment-1", quantity: "2", method: "fifo", atUtc: ctx.clockMs,
      cogsAccount: "cogs", inventoryAccount: "inventory" },
  ];
  return { client, state, bin, kit, edits };
});

const keyOf = ({ sku, location }) => ({ sku, location });
const sameBin = (a, b) => a.sku === b.sku && a.location === b.location;
const stockSummary = ({ sku, location, onHand, reserved, available }) => ({ sku, location, onHand, reserved, available });
const stockRows = ({ lots, reservations }) => [
  ...lots.map(lot => ({ kind: "lot", lot })),
  ...reservations.map(reservation => ({ kind: "reservation", reservation })),
];

function journal(state) {
  const lotSku = new Map(state.opening?.lots.map(({ lotId, sku }) => [lotId, sku]));
  const orders = new Map(state.opening?.reservations.map(hold => [hold.id, keyOf(hold)]));
  return state.events.map(event => {
    let bins;
    switch (event.action) {
      case "receive":
        lotSku.set(event.id, event.sku);
        bins = [keyOf(event)];
        break;
      case "transfer":
        bins = [event.from, event.to].map(location => ({ sku: lotSku.get(event.lotId), location }));
        break;
      case "adjust":
        bins = [{ sku: lotSku.get(event.lotId), location: event.location }];
        break;
      case "reserve":
        orders.set(event.id, keyOf(event));
        bins = [keyOf(event)];
        break;
      case "release":
        bins = [orders.get(event.reservationId)];
        break;
      case "setReorder":
        bins = [keyOf(event.policy)];
        break;
      case "ship":
        bins = [keyOf(event)];
        break;
      case "setRecipe":
        bins = [];
        break;
    }
    return { event, bins };
  });
}

function stockKeys(state) {
  const opening = state.opening;
  const keys = opening ? [
    ...opening.lots.flatMap(({ sku, balances }) => balances.map(({ location }) => ({ sku, location }))),
    ...opening.reservations.map(keyOf), ...opening.policies.map(keyOf),
  ] : [];
  keys.push(...journal(state).flatMap(({ bins }) => bins));
  return [...new Map(keys.map(key => [`${key.sku}/${key.location}`, key])).values()];
}

function inventoryAudit(client, state, request) {
  const findings = [];
  if (check(findings, "validate", () => client.validate({ state }))) {
    for (const key of stockKeys(state)) {
      const stock = check(findings, "stock", () => client.stock({ state, ...key }), { key });
      if (stock && BigInt(stock.onHand) < 0n) findings.push({ kind: "negativeOnHand", stock: stockSummary(stock) });
      else if (stock && BigInt(stock.available) < 0n) findings.push({ kind: "backorder", stock: stockSummary(stock) });
    }
    for (const reorder of check(findings, "checkReorders", () => client.checkReorders({ state })) ?? []) {
      findings.push({ kind: "reorder", reorder });
    }
    for (const [buildIndex, { key, units }] of (request.builds ?? []).entries()) {
      const build = check(findings, "explode", () => client.explode({ state, ...key, units }), { buildIndex });
      for (const requirement of build?.shortages ?? []) findings.push({ kind: "bomShortage", buildIndex, requirement });
    }
  }
  return audit(state, request, findings);
}

const search = session(() => {
  const client = createSearch({ wasm: loadSearchWasm() });
  const document = (id, available) => ({
    id, title: "Marine bearing", body: "Révision 🔧 bearing schedule", tags: "parts",
    facets: [
      { name: "available", value: { kind: "bool", value: available } },
      { name: "grade", value: { kind: "i64", value: available ? "10" : "-10" } },
      { name: "section", value: { kind: "keyword", value: "marine" } },
    ],
  });
  const edits = Array.from({ length: 104 }, (_, i) => ({
    op: "upsert", document: document(`part-${String(i).padStart(3, "0")}`, i % 2 === 0),
  }));
  const { state } = apply(client, client.init({ ctx }).state, edits);
  const query = { text: "bear", mode: "prefix", facets: ["available", "grade"], filter: { op: "and", filters: [
    { op: "range", name: "grade", min: "-20", max: "20" },
    { op: "not", filter: { op: "in", name: "section", values: [{ kind: "keyword", value: "road" }] } },
  ] } };
  return { client, state, query, edit: { op: "delete", id: "part-000" } };
});

function searchAudit(client, state, request) {
  const findings = [];
  if (check(findings, "validate", () => client.validate({ state }))) {
    for (const [queryIndex, query] of (request.queries ?? []).entries()) {
      check(findings, "query", () => client.query({ state, query: { ...query, limit: 0 } }), { queryIndex });
    }
  }
  return audit(state, request, findings);
}

function queryPage(client, state, { query, limit, skip }) {
  const first = client.query({ state, query: { ...query, limit: Math.min(limit, 100), offset: Math.min(skip, 4096) } });
  const hits = [...first.hits];
  while (hits.length < Math.min(limit, first.total - skip)) {
    const { hits: next } = client.query({ state, query: {
      ...query, facets: [], limit: Math.min(100, limit - hits.length), offset: skip + hits.length,
    } });
    hits.push(...next);
  }
  const facets = first.facets.map(({ name, buckets }) => {
    const { rows, ...counts } = slice(buckets, { limit, skip });
    return { name, buckets: rows, ...counts };
  });
  return { tx: first.tx, total: first.total, omitted: first.total - hits.length, hits, facets };
}

const indexed = (rows, identify) => new Map(rows.map(row => [identify(row), row]));
const unionKeys = (a, b) => new Set([...a.keys(), ...b.keys()]);

function searchImpact(client, state, request) {
  const { state: next } = apply(client, state, [request.change.edit], request.ctx);
  const rows = [];
  const queryTotals = request.queries.map((query, queryIndex) => {
    const before = client.query({ state, query });
    const after = client.query({ state: next, query });
    const ranked = result => indexed(result.hits.map((hit, i) => ({ hit, rank: (query.offset ?? 0) + i })), row => row.hit.id);
    const first = ranked(before);
    const second = ranked(after);
    for (const id of unionKeys(first, second)) {
      const a = first.get(id) ?? null;
      const b = second.get(id) ?? null;
      if (canonical(a) !== canonical(b)) rows.push({ kind: "hit", queryIndex, id, before: a, after: b });
    }
    for (const [i, { name, buckets }] of before.facets.entries()) {
      const a = indexed(buckets, bucket => canonical(bucket.value));
      const b = indexed(after.facets[i].buckets, bucket => canonical(bucket.value));
      for (const key of unionKeys(a, b)) {
        const oldBucket = a.get(key), newBucket = b.get(key);
        const oldCount = oldBucket?.count ?? 0, newCount = newBucket?.count ?? 0;
        if (oldCount !== newCount) rows.push({ kind: "facetBucket", queryIndex, name,
          value: (oldBucket ?? newBucket).value, before: oldCount, after: newCount });
      }
    }
    return { before: before.total, after: after.total };
  });
  return report(state, request, rows, { queryTotals });
}

export const fixtures = {
  "mayotray.inventory.inspect": first(inventory, ({ client, state }) => {
    const request = input(state, { limit: 2 });
    const rows = stockKeys(state).map(key => stockSummary(client.stock({ state, ...key })));
    return { input: request, output: report(state, request, rows, { eventCount: state.events.length, binCount: rows.length }) };
  }),
  "mayotray.inventory.audit": first(inventory, ({ client, state, kit }) => {
    const request = input(state, { limit: 2, builds: [{ key: kit, units: "2" }] });
    return { input: request, output: inventoryAudit(client, state, request) };
  }),
  "mayotray.inventory.trace": async () => {
    const { client, state, bin } = await inventory();
    return [input(state, { key: bin }), input(state, { key: bin, lotId: "pin-lot", limit: 1, skip: 1 })].map(request => {
      const stock = client.stock({ state, ...request.key });
      const stockEvidence = stockRows(stock).filter(row =>
        (!request.lotId || (row.kind === "lot" && row.lot.lotId === request.lotId)) &&
        (!request.eventId || (row.kind === "lot" ? row.lot.lotId : row.reservation.id) === request.eventId));
      const events = journal(state).filter(({ bins, event }) => bins.some(key => sameBin(key, request.key)) &&
        (!request.eventId || event.id === request.eventId) &&
        (!request.lotId || (event.action === "receive" ? event.id : event.lotId) === request.lotId));
      const rows = [...stockEvidence, ...events.map(({ event }) => ({ kind: "event", event }))];
      return { input: request, output: report(state, request, rows, { stock: stockSummary(stock) }) };
    });
  },
  "mayotray.inventory.impact": first(inventory, ({ client, state, kit: key, edits }) => {
    const request = input(state, { key, units: "2", ctx, edits });
    const { state: next, diff } = apply(client, state, request.edits, request.ctx);
    const before = client.explode({ state, ...key, units: request.units });
    const after = client.explode({ state: next, ...key, units: request.units });
    const a = indexed(before.requirements, row => row.sku), b = indexed(after.requirements, row => row.sku);
    const shipments = new Set(edits.filter(edit => edit.action === "ship" && sameBin(edit, key)).map(edit => edit.id));
    const rows = [
      ...[...unionKeys(a, b)].map(sku => ({ kind: "requirement", sku, before: a.get(sku) ?? null, after: b.get(sku) ?? null })),
      ...diff.shipments.filter(shipment => shipments.has(shipment.id)).map(shipment => ({ kind: "shipment", shipment })),
    ];
    return { input: request, output: report(state, request, rows, {
      before: stockSummary(client.stock({ state, ...key })), after: stockSummary(client.stock({ state: next, ...key })),
      beforeMaxBuildable: before.maxBuildable, afterMaxBuildable: after.maxBuildable,
    }) };
  }),
  "mayotray.inventory.preview": async () => {
    const { client, state, kit, edits } = await inventory();
    const opening = client.checkpoint({ state, baseTx: state.tx, ctx }).state;
    return [[state, edits], [state, [{ action: "checkpoint" }]], [opening, [
      { action: "release", id: "release-1", reservationId: "order-1", quantity: "1" },
      { action: "transfer", id: "transfer-2", lotId: "pin-lot", from: "overflow", to: kit.location, quantity: "1" },
    ]]].map(([before, changes]) => {
      const request = input(before, { ctx, edits: changes, builds: [{ key: kit, units: "4" }] });
      const { state: next, diff } = apply(client, before, request.edits, request.ctx);
      return { input: request, output: { tx: next.tx, diff, audit: inventoryAudit(client, next, request) } };
    });
  },
  "mayotray.inventory.stock": first(inventory, ({ client, state, bin: key }) => {
    const request = input(state, { key });
    const stock = client.stock({ state, ...key });
    return { input: request, output: report(state, request, stockRows(stock), { stock: stockSummary(stock) }) };
  }),
  "mayotray.inventory.explode": first(inventory, ({ client, state, kit: key }) => {
    const request = input(state, { key, units: "3" });
    const { requirements, maxBuildable, shortages } = client.explode({ state, ...key, units: request.units });
    return { input: request, output: report(state, request, requirements, { maxBuildable, shortageCount: shortages.length }) };
  }),
  "mayotray.inventory.checkReorders": first(inventory, ({ client, state }) => {
    const request = input(state);
    return { input: request, output: report(state, request, client.checkReorders({ state })) };
  }),
  "mayotray.search.inspect": first(search, ({ state }) => {
    const request = input(state);
    const rows = state.search_documents.map(document => ({ id: document.id, facetCount: document.facets.length }));
    return { input: request, output: report(state, request, rows, { config: state.search_config, documentCount: rows.length }) };
  }),
  "mayotray.search.audit": first(search, ({ client, state, query }) => {
    const request = input(state, { queries: [query, { text: Array.from({ length: 17 }, (_, i) => `token${i}`).join(" ") }] });
    return { input: request, output: searchAudit(client, state, request) };
  }),
  "mayotray.search.trace": async () => {
    const { client, state, query } = await search();
    return ["part-000", "part-100"].map(documentId => {
      const request = input(state, { query, documentId });
      const { hits, facets, ...page } = queryPage(client, state, request);
      const hit = hits.find(hit => hit.id === documentId);
      return { input: request, output: { ...page, documentId, match: hit ? { kind: "observed", hit } : { kind: "notInWindow" } } };
    });
  },
  "mayotray.search.impact": first(search, ({ client, state, query, edit }) => {
    const request = input(state, { ctx, change: { kind: "document", edit }, queries: [{ ...query, limit: 2 }], limit: 32 });
    return { input: request, output: searchImpact(client, state, request) };
  }),
  "mayotray.search.preview": first(search, ({ client, state, query, edit }) => {
    const request = input(state, { ctx, edits: [edit], queries: [query] });
    const { state: next, diff } = apply(client, state, request.edits, request.ctx);
    return { input: request, output: { tx: next.tx, diff, audit: searchAudit(client, next, request) } };
  }),
  "mayotray.search.query": first(search, ({ client, state, query }) => {
    const request = input(state, { query, limit: 102 });
    return { input: request, output: queryPage(client, state, request) };
  }),
};
