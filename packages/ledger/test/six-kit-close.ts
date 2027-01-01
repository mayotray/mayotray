import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { calendarWasmUrl, createDurableCalendar } from "@mayotray/calendar";
import { createDurableGraph, graphWasmUrl } from "@mayotray/graph";
import { canonical, HostError, MemoryStorage, parseCanonical } from "@mayotray/host";
import type { Ctx, Revision, Tx } from "@mayotray/host";
import { createDurableLedger, ledgerWasmUrl } from "@mayotray/ledger";
import { createLink, linkWasmUrl } from "@mayotray/link";
import type { Delivery, ElementRef, LinkRegistry, LinkSpec, Scalar, SourceChanges } from "@mayotray/link";
import { createDurablePlan, planWasmUrl } from "@mayotray/plan";
import { createBrainPort, createWorkbook } from "@mayotray/sheet";
import type { Value } from "@mayotray/sheet";

const doc = (kit: string, id: string) => canonical(["close-test", `mayotray.${kit}`, id, "1"]);
const docs = {
  ledger: doc("ledger", "books"),
  sheet: doc("sheet", "board"),
  plan: doc("plan", "launch"),
  calendar: doc("calendar", "office"),
  impact: doc("graph", "investor-lineage"),
  deliveryLog: doc("graph", "link-delivery-log"),
};
const date = (day: number) => ({ year: 2026, month: 12, day });
const atNine = (day: number) => String(Date.UTC(2026, 11, day, 9));
const ctx: Ctx = { clockMs: atNine(7), seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const workweek = ["mo", "tu", "we", "th", "fr"] as const;
const mappingVersion = "cash-launch-v1";
const address = (col: number) => ({ sheetId: 1, row: 1, col });
const cell = (col: number): ElementRef => ({ sheetCell: address(col) });
const editCell = (col: number, input: string) => ({ op: "set" as const, ...address(col), input });
const named = (namespace: string, key: string): ElementRef => ({ named: { namespace, key } });
const cash = named("mayotray.ledger", "balance/cash");
const cashGate = named("mayotray.plan.task", "clear-cash");
const links: LinkSpec[] = [
  { id: "ledger-sheet", source: { doc: docs.ledger, element: cash }, target: { doc: docs.sheet, element: cell(1) },
    enabled: true, mode: "push", transform: mappingVersion },
  { id: "sheet-plan", source: { doc: docs.sheet, element: cell(3) }, target: { doc: docs.plan, element: cashGate },
    enabled: true, mode: "push", transform: mappingVersion },
];
const formulaDeps = [
  { doc: docs.sheet, input: cell(1), output: cell(2) },
  { doc: docs.sheet, input: cell(2), output: cell(3) },
];
const deliverables = [
  "board-memo", "cash-forecast", "close-workbook", "covenant-brief", "data-room",
  "earnings-faq", "funding-memo", "investor-email", "launch-deck", "runway-chart",
];
const chain = ["returned-payment", "ledger-cash", "sheet-cash", "funding-kpi", "launch"];
const chainEdges = ["return-cash", "ledger-sheet", "sheet-formula", "sheet-plan"];
const text = (key: string, value: string) => ({ key, value: { kind: "text" as const, value } });
const log = (id: string, value: object) => ({ id, kind: "delivery-log", properties: [text("json", canonical(value))] });
const traceEdge = (id: string, from: string, to: string, evidence?: string) => ({
  id, from, to, kind: "feeds", properties: evidence === undefined ? [] : [text("evidence", evidence)],
});
const planEdge = (requestId: string, office: Revision) => ({
  ...traceEdge("sheet-plan", "funding-kpi", "launch", requestId),
  properties: [text("calendar", canonical({ doc: docs.calendar, revision: office })), text("evidence", requestId)],
});
const after = (rev: Revision, prior: Revision) => assert.equal(BigInt(rev.tx), BigInt(prior.tx) + 1n);

function load(url: URL | undefined, entry = "mayotray_run") {
  assert(url, "Expected a packaged Wasm URL");
  const wasm = new WebAssembly.Module(readFileSync(url));
  assert.deepEqual(WebAssembly.Module.imports(wasm), []);
  assert.deepEqual(WebAssembly.Module.exports(wasm).map(({ name }) => name).sort(), [
    "__blood_last_trap_ptr", "__wasm_call_ctors", "blood_alloc", "blood_free", entry, "memory",
  ]);
  return wasm;
}

function exactSheetInteger(value: Value): number {
  assert.equal(value[0], "number");
  const bits = new DataView(new ArrayBuffer(8));
  bits.setBigUint64(0, BigInt(`0x${value[1]}`));
  const number = bits.getFloat64(0);
  assert.ok(Number.isSafeInteger(number));
  return number;
}

type Trace = {
  linkId: string; sourceDoc: string; targetDoc: string; sourceRev: Revision; targetRev: Revision; targetTx: Tx;
  requestId: string; mappingVersion: string; scalar: Scalar;
};

export async function runSixKitClose() {
  const ledgerWasm = load(ledgerWasmUrl);
  const graphWasm = load(graphWasmUrl);
  const planWasm = load(planWasmUrl);
  const calendarWasm = load(calendarWasmUrl);
  const sheetWasm = load(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")), "mayotray_sheet_run");
  const link = createLink(load(linkWasmUrl, "mayotray_link_run"));
  const brain = createBrainPort(sheetWasm);
  let storage = new MemoryStorage();
  let now = ctx;
  const store = (doc: string) => ({ doc, storage, brain, actor: "close-test", authorize: () => true, sampleContext: () => now, sampleRecordedAtMs: () => ctx.clockMs });
  const ledgerHost = () => createDurableLedger({ wasm: ledgerWasm, store: store(docs.ledger) });
  const sheetHost = () => createWorkbook({ module: sheetWasm, ...store(docs.sheet) });
  const graphHost = (doc: string) => createDurableGraph({ wasm: graphWasm, store: store(doc) });
  let ledger = ledgerHost();
  let sheet = sheetHost();
  let calendar = createDurableCalendar(calendarWasm, store(docs.calendar));
  let graph = graphHost(docs.impact);
  let deliveryLog = graphHost(docs.deliveryLog);
  for (const host of [ledger, sheet, calendar, graph, deliveryLog]) await host.create({ requestId: "create", ctx });
  await calendar.apply({
    requestId: "office-holiday", baseTx: "0", edits: [
      { op: "defineHolidaySet", holidaySet: { id: "office", dates: [date(14)] } },
    ],
  });
  const office = await calendar.snapshot();
  const planCalendar = { start: date(7), startHour: 9, hoursPerDay: 8, workweek: [...workweek], holidaySets: office.state.holidaySets };
  const planHost = () => createDurablePlan({ wasm: planWasm, store: store(docs.plan), calendar: planCalendar });
  let plan = planHost();
  await plan.create({ requestId: "create", ctx });
  await plan.apply({ requestId: "launch-plan", baseTx: "0", edits: [
    { op: "upsertTask", task: { id: "prepare", durationDays: 5 } },
    { op: "upsertTask", task: { id: "clear-cash", delayHours: 16, dependencies: [{ from: "prepare", kind: "FS" }] } },
    { op: "upsertTask", task: { id: "launch", dependencies: [{ from: "clear-cash", kind: "FS" }] } },
    { op: "upsertTask", task: { id: "unrelated", durationDays: 1 } },
  ] });
  await sheet.apply({
    requestId: "board-formulas", baseTx: "0",
    edits: [editCell(2, "=A1-10000"), editCell(3, "=IF(B1>=0,1,0)")],
  });
  let registry = link.add(link.init(), links, formulaDeps);
  await deliveryLog.apply({
    requestId: "register", baseTx: "0", edits: [{ op: "addNode", node: log("registry", registry) }],
  });

  async function logValue(id: string) {
    const value = (await deliveryLog.read()).state.nodes.find(node => node.id === id)?.properties[0]?.value;
    assert.equal(value?.kind, "text");
    return value.value;
  }

  function next(source: SourceChanges, id: string) {
    const { deliveries } = link.plan({ ...source, state: registry });
    assert.equal(deliveries.length, 1);
    const delivery = deliveries[0]!;
    assert.equal(delivery.action, "deliver");
    assert.equal(delivery.link.id, id);
    return delivery;
  }

  async function record(delivery: Delivery, sourceRev: Revision, targetRev: Revision, scalar: Scalar) {
    const { requestId, link: spec } = delivery;
    const fields = { targetRev, targetTx: targetRev.tx, requestId, mappingVersion };
    const trace: Trace = { linkId: spec.id, sourceDoc: spec.source.doc, targetDoc: spec.target.doc, sourceRev, ...fields, scalar };
    const receipt = await storage.receipt(spec.target.doc, requestId);
    assert.equal(receipt?.tx, targetRev.tx);
    const updated = link.recordDelivery({ state: registry, linkId: spec.id, sourceRev, outcome: { kind: "applied", ...fields } });
    const cursor = updated.cursors.find(cursor => cursor.linkId === spec.id);
    assert.deepEqual(cursor?.lastApplied, { sourceRev, ...fields });
    assert.equal(cursor?.retry, null);
    await deliveryLog.apply({
      requestId: `ack_${requestId}`, baseTx: (await deliveryLog.head()).tx,
      edits: [{ op: "updateNode", node: log("registry", updated) }, { op: "addNode", node: log(requestId, trace) }],
    });
    registry = updated;
    return trace;
  }

  async function restart() {
    storage = MemoryStorage.importBytes(storage.exportBytes());
    ledger = ledgerHost();
    sheet = sheetHost();
    calendar = createDurableCalendar(calendarWasm, store(docs.calendar));
    graph = graphHost(docs.impact);
    deliveryLog = graphHost(docs.deliveryLog);
    plan = planHost();
    registry = parseCanonical(await logValue("registry")) as LinkRegistry;
    assert.deepEqual(link.validate(registry, formulaDeps), { schema: 1 });
  }

  async function propagate(priorLedger: Tx, friday: boolean) {
    const sourceRev = await ledger.head();
    const { changes } = await ledger.changesSince({ tx: priorLedger });
    assert.equal(changes.length, 1);
    const source = { sourceDoc: docs.ledger, sourceRev, changes: changes[0]!.diff.recomputedDependents };
    assert.ok(source.changes.some(({ element }) => canonical(element) === canonical(cash)));
    const toSheet = next(source, "ledger-sheet");
    const { balance } = await ledger.explainBalance({ accountId: "cash", at: sourceRev.tx });
    const scalar = link.validateScalar({ kind: "i64Decimal", value: balance });
    assert.ok(Number.isSafeInteger(Number(scalar.value)), "the Sheet bridge accepts only exactly representable minor units");
    const sheetBase = await sheet.head();
    const command = { requestId: toSheet.requestId, baseTx: sheetBase.tx, edits: [editCell(1, scalar.value)] };
    const sheetReceipt = await sheet.apply(command);
    const sheetRev = await sheet.head();
    after(sheetRev, sheetBase);
    if (friday) {
      await restart();
      assert.deepEqual(next(source, "ledger-sheet"), toSheet);
      const beforeRetry = storage.exportBytes();
      assert.equal(await sheet.apply(command), sheetReceipt);
      assert.deepEqual(storage.exportBytes(), beforeRetry);
      assert.deepEqual(await sheet.head(), sheetRev);
    }
    const ledgerTrace = await record(toSheet, sourceRev, sheetRev, scalar);
    assert.deepEqual(link.plan({ ...source, state: registry }).deliveries, []);

    const sheetJournal = await sheet.changesSince({ tx: sheetBase.tx });
    assert.equal(sheetJournal.changes.length, 1);
    const diff = sheetJournal.changes[0]!.diff;
    const selector = ({ sheetId, row, col }: ReturnType<typeof address>) => ({ sheetId, row, col });
    const inputs = diff.changedInputs.map(selector);
    const dependents = diff.recomputedDependents.map(selector);
    assert.deepEqual(inputs, [address(1)]);
    assert.deepEqual(dependents, [address(2), address(3)]);
    const sheetSource: SourceChanges = {
      sourceDoc: docs.sheet, sourceRev: sheetRev,
      changes: [...inputs, ...dependents].map(sheetCell => ({ element: { sheetCell } })),
    };
    const toPlan = next(sheetSource, "sheet-plan");
    const { rows } = await sheet.read({ ...address(1), width: 3, height: 1, at: sheetRev.tx });
    const board = rows[0]!.map(exactSheetInteger);
    assert.deepEqual(board, friday ? [0, -10000, 0] : [11200, 1200, 1]);
    const approved = link.validateScalar({ kind: "bool", value: board[2] === 1 });
    const businessSchedule = { workweek: [...workweek], holidaySets: ["office"] };
    const open = await calendar.addBusinessDays({ schedule: businessSchedule, startDate: date(11), delta: 1, at: office.revision.tx });
    const release = await calendar.addBusinessDays({
      schedule: businessSchedule, startDate: date(11), delta: approved.value ? 1 : 3, at: office.revision.tx,
    });
    assert.deepEqual(open, date(15));
    assert.deepEqual(release, date(friday ? 17 : 15));
    const planBase = await plan.head();
    await plan.apply({ requestId: toPlan.requestId, baseTx: planBase.tx, edits: [
      { op: "upsertTask", task: { id: "clear-cash", dependencies: [{ from: "prepare", kind: "FS" }],
        constraint: { kind: "SNET", at: { date: release, hour: 9 } } } },
    ] });
    const planRev = await plan.head();
    after(planRev, planBase);
    const planJournal = await plan.changesSince({ tx: planBase.tx });
    assert.equal(planJournal.changes.length, 1);
    assert.deepEqual(planJournal.changes[0]!.diff.changedInputs, [{ element: cashGate }]);
    assert.ok(planJournal.changes[0]!.diff.recomputedDependents.some(({ element }) =>
      canonical(element) === canonical(named("mayotray.plan.project", "criticalPath"))));
    const planTrace = await record(toPlan, sheetRev, planRev, approved);
    assert.deepEqual(link.plan({ ...sheetSource, state: registry }).deliveries, []);
    assert.deepEqual(link.staleTargets(registry, [{ doc: docs.ledger, revision: sourceRev }, { doc: docs.sheet, revision: sheetRev }]), []);
    return { board, ledgerTrace, planTrace, planRev, release };
  }

  await ledger.apply({ requestId: "monday-close", baseTx: "0", edits: [
    { op: "createAccount", id: "ar", currency: "USD", kind: "asset" },
    { op: "createAccount", id: "cash", currency: "USD", kind: "asset" },
    { op: "createAccount", id: "sales", currency: "USD", kind: "income" },
    { op: "createAccount", id: "fx-gain", currency: "USD", kind: "income" },
    { op: "post", id: "invoice", date: "2026-12-07", lines: [
      { accountId: "ar", currency: "USD", side: "debit", amount: "11000" },
      { accountId: "sales", currency: "USD", side: "credit", amount: "11000" },
    ] },
    { op: "post", id: "payment", date: "2026-12-07", lines: [
      { accountId: "cash", currency: "USD", side: "debit", amount: "11200" },
      { accountId: "ar", currency: "USD", side: "credit", amount: "11000" },
      { accountId: "fx-gain", currency: "USD", side: "credit", amount: "200" },
    ] },
    { op: "closePeriod", through: "2026-12-07" },
  ] });
  const mondayLedger = await ledger.read();
  assert.equal((await ledger.explainBalance({ accountId: "fx-gain" })).balance, "200");
  const monday = await propagate("0", false);
  const baseline = (await plan.read({ at: monday.planRev.tx })).state;
  const mondaySchedule = await plan.schedule({ at: monday.planRev.tx });
  assert.equal(mondaySchedule.tasks.find(task => task.id === "launch")?.earlyStart.ms, atNine(15));
  assert.deepEqual(mondaySchedule.criticalTasks, ["clear-cash", "launch", "prepare"]);

  const pipeline = [
    traceEdge("ledger-sheet", "ledger-cash", "sheet-cash", monday.ledgerTrace.requestId),
    traceEdge("sheet-formula", "sheet-cash", "funding-kpi"),
    planEdge(monday.planTrace.requestId, office.revision),
  ];
  await graph.apply({ requestId: "monday-lineage", baseTx: "0", edits: [
    ...chain.slice(1).map(id => ({ op: "addNode" as const, node: { id, kind: "stage", properties: [] } })),
    ...deliverables.map(id => ({ op: "addNode" as const, node: { id, kind: "deliverable", properties: [] } })),
    { op: "addNode", node: { id: "unrelated", kind: "deliverable", properties: [] } },
    ...pipeline.map(edge => ({ op: "addEdge" as const, edge })),
    ...deliverables.map(id => ({ op: "addEdge" as const, edge: traceEdge(`publish-${id}`, "launch", id) })),
  ] });
  const mondayGraph = await graph.head();

  now = { ...ctx, clockMs: atNine(11) };
  await ledger.apply({ requestId: "friday-return", baseTx: mondayLedger.revision.tx, edits: [
    { op: "reverse", id: "returned-payment", entryId: "payment", date: "2026-12-11" },
  ] });
  const corrected = await ledger.read();
  after(corrected.revision, mondayLedger.revision);
  const [invoice, payment, reversal] = corrected.state.entries;
  assert.deepEqual([invoice, payment], mondayLedger.state.entries);
  assert.ok(payment && reversal);
  assert.equal(reversal.reverses, "payment");
  assert.deepEqual(reversal.lines, payment.lines.map(line => ({ ...line, side: line.side === "debit" ? "credit" : "debit" })));
  assert.equal((await ledger.explainBalance({ accountId: "cash", at: mondayLedger.revision.tx })).balance, "11200");
  assert.equal((await ledger.explainBalance({ accountId: "ar" })).balance, "11000");
  assert.equal((await ledger.explainBalance({ accountId: "fx-gain" })).balance, "0");
  const friday = await propagate(mondayLedger.revision.tx, true);
  assert.equal(friday.ledgerTrace.sourceDoc, docs.ledger);
  assert.equal(friday.ledgerTrace.targetDoc, friday.planTrace.sourceDoc);
  assert.equal(friday.planTrace.sourceDoc, docs.sheet);
  assert.equal(friday.planTrace.targetDoc, docs.plan);
  assert.deepEqual(friday.ledgerTrace.sourceRev, corrected.revision);
  assert.deepEqual(friday.ledgerTrace.targetRev, friday.planTrace.sourceRev);
  assert.deepEqual(friday.planTrace.targetRev, friday.planRev);
  const slippage = await plan.compare({ baseline, at: friday.planRev.tx });
  assert.deepEqual(slippage.baseline, mondaySchedule);
  assert.equal(slippage.current.tasks.find(task => task.id === "launch")?.earlyStart.ms, atNine(17));
  assert.equal(slippage.current.tasks.find(task => task.id === "launch")?.isCritical, true);
  assert.ok(slippage.current.criticalEdges.some(edge => edge.from === "clear-cash" && edge.to === "launch" && edge.kind === "FS"));
  assert.equal(slippage.makespanDelta, 16);
  assert.ok(slippage.delayedMilestones.some(shift => canonical(shift) === canonical({ id: "launch", startDelta: 16, finishDelta: 16 })));

  for (const [prior, fresh] of [[monday.ledgerTrace, friday.ledgerTrace], [monday.planTrace, friday.planTrace]] as const) {
    after(fresh.sourceRev, prior.sourceRev);
    after(fresh.targetRev, prior.targetRev);
    assert.notEqual(fresh.requestId, prior.requestId);
    const { linkId, sourceRev, targetRev, targetTx, requestId, mappingVersion } = prior;
    const before = canonical(registry);
    assert.throws(() => link.recordDelivery({
      state: registry, linkId, sourceRev, outcome: { kind: "applied", targetRev, targetTx, requestId, mappingVersion },
    }),
      error => error instanceof HostError && error.code === "RegressiveDelivery");
    assert.equal(canonical(registry), before);
  }
  await graph.apply({ requestId: "friday-lineage", baseTx: mondayGraph.tx, edits: [
    { op: "addNode", node: { id: "returned-payment", kind: "journal-entry", properties: [text("revision", canonical(corrected.revision))] } },
    { op: "addEdge", edge: traceEdge("return-cash", "returned-payment", "ledger-cash", canonical(corrected.revision)) },
    { op: "updateEdge", edge: traceEdge("ledger-sheet", "ledger-cash", "sheet-cash", friday.ledgerTrace.requestId) },
    { op: "updateEdge", edge: planEdge(friday.planTrace.requestId, office.revision) },
  ] });
  const fridayGraph = await graph.head();
  await restart();
  assert.deepEqual(await plan.schedule({ at: monday.planRev.tx }), mondaySchedule);
  const mondayBoard = await sheet.read({ ...address(1), width: 3, height: 1, at: monday.ledgerTrace.targetRev.tx });
  assert.deepEqual(mondayBoard.rows[0]!.map(exactSheetInteger), monday.board);
  const impact = await graph.blastRadius({ nodeIds: ["returned-payment"], edgeKinds: ["feeds"], at: fridayGraph.tx });
  assert.deepEqual(impact, [
    ...chain.slice(1).map((nodeId, i) => ({ nodeId, distance: i + 1, path: { nodes: chain.slice(0, i + 2), edges: chainEdges.slice(0, i + 1) } })),
    ...deliverables.map(nodeId => ({ nodeId, distance: 5, path: { nodes: [...chain, nodeId], edges: [...chainEdges, `publish-${nodeId}`] } })),
  ]);
  const lineage = await graph.upstreamLineage({ nodeIds: ["launch-deck"], edgeKinds: ["feeds"], at: fridayGraph.tx });
  const root = {
    nodeId: "returned-payment", distance: 5,
    path: { nodes: ["launch-deck", ...chain.toReversed()], edges: ["publish-launch-deck", ...chainEdges.toReversed()] },
  };
  assert.deepEqual(lineage.roots, [root]);
  assert.deepEqual(lineage.ancestors.at(-1), root);
  const fridaySnapshot = await graph.read({ at: fridayGraph.tx });
  assert.deepEqual(fridaySnapshot.state.edges.find(edge => edge.id === "sheet-plan")?.properties.find(p => p.key === "calendar"),
    text("calendar", canonical({ doc: docs.calendar, revision: office.revision })));
  for (const [old, current] of [[monday.ledgerTrace, friday.ledgerTrace], [monday.planTrace, friday.planTrace]] as const) {
    assert.equal(await logValue(old.requestId), canonical(old));
    const trace = fridaySnapshot.state.edges.find(edge => edge.id === current.linkId)?.properties.find(p => p.key === "evidence")?.value;
    assert.deepEqual(trace, { kind: "text", value: current.requestId });
    assert.equal(await logValue(current.requestId), canonical(current));
    const historical = (await graph.read({ at: mondayGraph.tx })).state.edges.find(edge => edge.id === old.linkId);
    assert.deepEqual(historical?.properties.find(p => p.key === "evidence"), text("evidence", old.requestId));
  }
  assert.deepEqual(parseCanonical(await logValue("registry")), registry);
  return { monday, friday, office: office.revision, reversal, slippage, impact, lineage, registry,
    storage: Buffer.from(storage.exportBytes()).toString("base64") };
}
