import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { calendarEvent, calendarWasmUrl, createDurableCalendar, localDateTime } from "@mayotray/calendar";
import { addRule, assertFact, createDurableFacts, entity, fact, factsWasmUrl, integer, pattern, positive, proofDepth, retractFact, variable } from "@mayotray/facts";
import { canonical, HostError, MemoryStorage, parseCanonical } from "@mayotray/host";
import type { Ctx, Doc, Proposal, Revision, Tx } from "@mayotray/host";
import { createLink, LinkRefusal, linkWasmUrl } from "@mayotray/link";
import type { Change, Delivery, ElementRef, LinkRegistry, LinkSpec, Scalar, SourceChanges } from "@mayotray/link";
import { createBrainPort, createWorkbook } from "@mayotray/sheet";
import type { Addr, Value } from "@mayotray/sheet";
import { createDurableTable, tableWasmUrl } from "@mayotray/table";

function load(url: URL | undefined) {
  assert(url, "Expected a packaged Wasm URL");
  const module = new WebAssembly.Module(readFileSync(url));
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  return module;
}

const doc = (kit: string, id: string) => canonical(["acme-test", kit, id, "1"]);
const docs = {
  table: doc("table", "contracts"),
  calendar: doc("calendar", "billing"),
  sheet: doc("sheet", "quote"),
  facts: doc("facts", "credit"),
  journal: doc("table", "link-journal"),
};
const ctx: Ctx = { clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" };
const address = (col: number): Addr => ({ sheetId: 1, row: 1, col });
const cell = (col: number): ElementRef => ({ sheetCell: address(col) });
const named = (namespace: string, key: string): ElementRef => ({ named: { namespace, key } });
const contract = (id: string) => named("contracts", id);
const occurrence = (id: string) => named("billing", id);
const received = named("policy", "quoted");
const editCell = (col: number, input: string) => ({ op: "set" as const, ...address(col), input });
const quoted = (amount: bigint) => fact("quoted", entity("acme"), integer(amount));
const review = fact("manual_review", entity("acme"));
const mappingVersion = "contract-billing-v1";

const links: LinkSpec[] = [
  { id: "contract-billing", source: { doc: docs.table, element: contract("acme") }, target: { doc: docs.calendar, element: occurrence("acme") }, enabled: true, mode: "push", transform: mappingVersion },
  { id: "billing-quote", source: { doc: docs.calendar, element: occurrence("acme") }, target: { doc: docs.sheet, element: cell(1) }, enabled: true, mode: "push", transform: mappingVersion },
  { id: "quote-policy", source: { doc: docs.sheet, element: cell(3) }, target: { doc: docs.facts, element: received }, enabled: true, mode: "push", transform: mappingVersion },
];
const formulaDeps = [{ doc: docs.sheet, input: cell(1), output: cell(2) }, { doc: docs.sheet, input: cell(2), output: cell(3) }];

class LostReceiptStorage extends MemoryStorage {
  armed = false;
  offline = false;

  override async commit(doc: Doc, proposal: Proposal) {
    const result = await super.commit(doc, proposal);
    if (this.armed && result.kind === "committed") {
      this.armed = false;
      this.offline = true;
      throw new Error("Calendar target committed, but its reply was lost");
    }
    return result;
  }

  override async receipt(doc: Doc, requestId: string) {
    if (this.offline) throw new Error("Calendar receipt unavailable until restart");
    return super.receipt(doc, requestId);
  }
}

type Headed = { head(): Promise<Revision> };
type Trace = {
  sourceDoc: Doc;
  targetDoc: Doc;
  linkId: string;
  sourceRev: Revision;
  targetRev: Revision;
  targetBase: Tx;
  requestId: string;
  mappingVersion: string;
  scalar: Scalar;
};

function asInteger(value: Scalar): bigint {
  assert.equal(value.kind, "i64Decimal");
  return BigInt(value.value);
}

function fromSheet(value: Value): Scalar {
  switch (value[0]) {
    case "blank": return { kind: "blank" };
    case "text": return { kind: "text", value: value[1] };
    case "boolean": return { kind: "bool", value: value[1] };
    case "number": return { kind: "floatBits", value: value[1] };
    case "error": return { kind: "errorCode", value: value[1] };
  }
}

async function diffAt<D>(host: { changesSince(input: { tx: Tx }): Promise<{ changes: { tx: Tx; diff: D }[] }> }, after: Tx, at: Tx) {
  const change = (await host.changesSince({ tx: after })).changes.find(change => change.tx === at);
  assert.ok(change, `missing committed diff ${after} → ${at}`);
  return change.diff;
}

export async function runPressure() {
  const link = createLink(load(linkWasmUrl));
  const sheetModule = load(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")));
  const calendarModule = load(calendarWasmUrl);
  const tableModule = load(tableWasmUrl);
  const brain = createBrainPort(sheetModule);
  const options = (doc: Doc, storage = new MemoryStorage()) => ({
    doc, storage, brain, actor: "pressure-test", authorize: () => true, sampleContext: () => ctx,
  });
  const table = createDurableTable(tableModule, options(docs.table));
  let journalDisk = new MemoryStorage();
  let journal = createDurableTable(tableModule, options(docs.journal, journalDisk));
  const targetStorage = new LostReceiptStorage();
  let calendar = createDurableCalendar(calendarModule, options(docs.calendar, targetStorage));
  const sheet = createWorkbook({ module: sheetModule, ...options(docs.sheet) });
  const facts = createDurableFacts(load(factsWasmUrl), options(docs.facts));

  for (const host of [table, calendar, sheet, facts, journal]) await host.create({ requestId: "create", ctx });
  await table.apply({
    requestId: "contracts", baseTx: "0",
    edits: [
      { op: "createTable", name: "contracts", columns: [{ name: "billingDay", kind: ["int64"], required: true }] },
      { op: "insertRow", table: "contracts", id: "acme", values: { billingDay: ["int64", "10"] } },
      { op: "insertRow", table: "contracts", id: "unrelated", values: { billingDay: ["int64", "8"] } },
    ],
  });
  await calendar.apply({ requestId: "billing-calendar", baseTx: "0", edits: [{ op: "createCalendar", calendar: { id: "billing", name: "Billing" } }] });
  await sheet.apply({
    requestId: "quote-model", baseTx: "0",
    edits: [editCell(2, "=A1*D1"), editCell(3, "=B1*0.9"), editCell(4, "100")],
  });
  const account = variable("Account");
  const amount = variable("Amount");
  await facts.apply({
    requestId: "policy-rules", baseTx: "0",
    edits: [
      addRule({ id: "risk-threshold", head: pattern("high_exposure", account), body: [positive(pattern("quoted", account, amount))],
        filters: [{ op: "gte", left: amount, right: { kind: "const", value: integer(1500) } }] }),
      addRule({ id: "review-high", head: pattern("manual_review", account), body: [positive(pattern("high_exposure", account))], filters: [] }),
    ],
  });
  await journal.apply({
    requestId: "journal-schema", baseTx: "0",
    edits: [{ op: "createTable", name: "journal", columns: [{ name: "payload", kind: ["text"], required: true }] }],
  });

  async function journalRow(id: string) {
    const row = (await journal.snapshot()).state.tables.find(table => table.name === "journal")?.rows.find(row => row.id === id);
    const value = row?.cells.find(cell => cell.column === "payload")?.value;
    assert.equal(value?.[0], "text", id);
    return value[1];
  }

  let state = link.add(link.init(), links, formulaDeps);
  async function persist(next: LinkRegistry, requestId: string, trace?: Trace, settlesPending = false) {
    await journal.apply({
      requestId, baseTx: (await journal.head()).tx,
      edits: [
        { op: "upsertRow", table: "journal", id: "registry", values: { payload: ["text", canonical(next)] } },
        ...(trace ? [{ op: "insertRow" as const, table: "journal", id: trace.requestId,
          values: { payload: ["text", canonical(trace)] as ["text", string] } }] : []),
        ...(settlesPending ? [{ op: "deleteRow" as const, table: "journal", id: "pending" }] : []),
      ],
    });
    state = next;
  }
  await persist(state, "register-links");

  function planned(source: SourceChanges, id: string) {
    const { deliveries } = link.plan({ ...source, state });
    assert.equal(deliveries.length, 1);
    const delivery = deliveries[0]!;
    assert.equal(delivery.action, "deliver");
    assert.equal(delivery.link.id, id);
    return delivery;
  }

  async function record(delivery: Delivery, sourceRev: Revision, target: Headed, targetBase: Tx, scalar: Scalar, settlesPending = false) {
    const targetRev = await target.head();
    assert.equal(BigInt(targetRev.tx), BigInt(targetBase) + 1n);
    const next = link.recordDelivery({
      state, linkId: delivery.link.id, sourceRev,
      outcome: { kind: "applied", targetTx: targetRev.tx, targetRev, requestId: delivery.requestId, mappingVersion },
    });
    const cursor = next.cursors.find(cursor => cursor.linkId === delivery.link.id);
    assert.deepEqual(cursor?.lastApplied, { sourceRev, targetRev, targetTx: targetRev.tx, requestId: delivery.requestId, mappingVersion });
    assert.equal(cursor?.retry, null);
    await persist(next, `ack_${delivery.requestId}`, {
      sourceDoc: delivery.link.source.doc, targetDoc: delivery.link.target.doc, linkId: delivery.link.id,
      sourceRev, targetRev, targetBase, requestId: delivery.requestId, mappingVersion, scalar,
    }, settlesPending);
    return targetRev;
  }

  async function sheetSource(after: Tx, sourceRev: Revision): Promise<SourceChanges> {
    const diff = await diffAt(sheet, after, sourceRev.tx);
    return {
      sourceDoc: docs.sheet, sourceRev,
      changes: [...diff.changedInputs, ...diff.recomputedDependents].map(({ sheetId, row, col }) => ({
        element: { sheetCell: { sheetId, row, col } },
      })),
    };
  }

  async function sheetToFacts(source: SourceChanges, prior: bigint | null) {
    const delivery = planned(source, "quote-policy");
    const { rows } = await sheet.read({ ...address(3), height: 1, width: 1, at: source.sourceRev.tx });
    const scalar = link.validateScalar(fromSheet(rows[0]![0]!));
    if (scalar.kind === "errorCode") {
      const next = link.recordDelivery({
        state, linkId: delivery.link.id, sourceRev: source.sourceRev,
        outcome: { kind: "deadLetter", reason: scalar.value },
      });
      await persist(next, `dead_${delivery.requestId}`);
      assert.deepEqual(link.plan({ ...source, state, gap: true }).deliveries, []);
      return scalar;
    }
    assert.equal(scalar.kind, "floatBits");
    const bits = new DataView(new ArrayBuffer(8));
    bits.setBigUint64(0, BigInt(`0x${scalar.value}`));
    const number = bits.getFloat64(0);
    assert.ok(Number.isSafeInteger(number), "policy accepts only exact integer amounts");
    const normalized = asInteger(link.validateScalar({ kind: "i64Decimal", value: String(number) }));
    const baseTx = (await facts.head()).tx;
    const edits = [...(prior === null ? [] : [retractFact(quoted(prior))]), assertFact(quoted(normalized))];
    await facts.apply({ requestId: delivery.requestId, baseTx, edits });
    await record(delivery, source.sourceRev, facts, baseTx, scalar);
    return normalized;
  }

  async function propagate(tableBase: Tx, prior: bigint | null, loseReceipt = false) {
    const tableRev = await table.head();
    const tableDiff = await diffAt(table, tableBase, tableRev.tx);
    const source = {
      sourceDoc: docs.table, sourceRev: tableRev,
      changes: tableDiff.changedInputs.flatMap(change =>
        change.kind === "row" && change.table === "contracts" ? [{ element: contract(change.id) }] : []),
    };
    const delivery = planned(source, "contract-billing");
    const row = (await table.snapshot({ at: tableRev.tx })).state.tables.find(table => table.name === "contracts")?.rows.find(row => row.id === "acme");
    const value = row?.cells.find(cell => cell.column === "billingDay")?.value;
    assert.equal(value?.[0], "int64");
    const day = link.validateScalar({ kind: "i64Decimal", value: value[1] });
    const event = calendarEvent({
      calendarId: "billing", id: "acme", start: localDateTime({ year: 2026, month: 1, day: Number(asInteger(day)) }, 9),
      durationMs: "3600000",
    });
    const baseTx = (await calendar.head()).tx;
    const command = { requestId: delivery.requestId, baseTx, edits: [{ op: "upsertEvent" as const, event }] };

    if (loseReceipt) {
      await journal.apply({
        requestId: "pending-delivery", baseTx: (await journal.head()).tx,
        edits: [{ op: "insertRow", table: "journal", id: "pending", values: { payload: ["text", canonical(command)] } }],
      });
      targetStorage.armed = true;
      await assert.rejects(calendar.apply(command), (error: unknown) =>
        error instanceof HostError && error.code === "CommitUnknown" && error.details.requestId === command.requestId);
      await persist(link.recordDelivery({
        state, linkId: delivery.link.id, sourceRev: tableRev, outcome: { kind: "deferred", reason: "CommitUnknown" },
      }), "defer-calendar");
      assert.deepEqual(state.cursors[0]?.retry, { attempts: 1, deadLetter: false, reason: "CommitUnknown", sourceRev: tableRev });

      const targetBytes = targetStorage.exportBytes();
      const restored = MemoryStorage.importBytes(targetBytes);
      calendar = createDurableCalendar(calendarModule, options(docs.calendar, restored));
      journalDisk = MemoryStorage.importBytes(journalDisk.exportBytes());
      journal = createDurableTable(tableModule, options(docs.journal, journalDisk));
      state = parseCanonical(await journalRow("registry")) as LinkRegistry;
      assert.deepEqual(link.validate(state, formulaDeps), { schema: 1 });
      assert.equal(planned(source, delivery.link.id).requestId, command.requestId);
      assert.deepEqual(link.plan({ ...source, state, changes: [], gap: true }).deliveries,
        [{ ...delivery, action: "fullResync" }]);
      const pending = await journalRow("pending");
      assert.equal(pending, canonical(command));
      const original = await restored.receipt(docs.calendar, command.requestId);
      assert.ok(original);
      assert.equal(await calendar.apply(parseCanonical(pending) as typeof command), original.result);
      assert.deepEqual(restored.exportBytes(), targetBytes);
      assert.equal((await restored.range(docs.calendar, baseTx, original.tx)).length, 1);
    } else {
      await calendar.apply(command);
    }

    const calendarRev = await record(delivery, tableRev, calendar, baseTx, day, loseReceipt);
    const calendarDiff = await diffAt(calendar, baseTx, calendarRev.tx);
    const toQuote = planned({
      sourceDoc: docs.calendar, sourceRev: calendarRev,
      changes: calendarDiff.changedInputs.filter(change => change.kind === "event").map(event => ({ element: occurrence(event.id) })),
    }, "billing-quote");
    const startMs = String(Date.UTC(2026, 0, 1));
    const [expanded] = await calendar.expand({ startMs, endMs: String(Date.UTC(2026, 1, 1)), at: calendarRev.tx });
    assert.ok(expanded);
    assert.equal(expanded.eventId, "acme");
    assert.equal(expanded.startMs, String(Date.UTC(2026, 0, Number(day.value), 9)));
    const units = link.validateScalar({ kind: "i64Decimal", value: String((BigInt(expanded.startMs) - BigInt(startMs)) / 86400000n + 1n) });
    const sheetBase = (await sheet.head()).tx;
    await sheet.apply({ requestId: toQuote.requestId, baseTx: sheetBase, edits: [editCell(1, units.value)] });
    const sheetRev = await record(toQuote, calendarRev, sheet, sheetBase, units);
    return sheetToFacts(await sheetSource(sheetBase, sheetRev), prior);
  }

  assert.equal(await propagate("0", null, true), 900n);
  assert.deepEqual((await facts.derived()).facts, []);
  assert.deepEqual(link.staleTargets(state, await sourceHeads()), []);
  await table.apply({ requestId: "friday-bad-edit", baseTx: "1", edits: [
    { op: "updateRow", table: "contracts", id: "acme", patch: { billingDay: ["int64", "20"] } },
  ] });
  const friday = await table.head();
  assert.deepEqual(link.staleTargets(state, await sourceHeads()).map(item => [item.link.id, item.lag]), [["contract-billing", "1"]]);
  assert.equal(await propagate("1", 900n), 1800n);
  const fridayFacts = await facts.head();
  const beforeReversal = state.cursors;
  await table.undo({ requestId: "compensate-friday", baseTx: friday.tx });
  assert.equal((await table.head()).tx, "3");
  assert.equal(await propagate(friday.tx, 1800n), 900n);
  for (const cursor of beforeReversal) {
    const previous = cursor.lastApplied!;
    const current = state.cursors.find(item => item.linkId === cursor.linkId)?.lastApplied;
    assert.ok(current);
    assert.ok(BigInt(current.sourceRev.tx) > BigInt(previous.sourceRev.tx));
    assert.ok(BigInt(current.targetTx) > BigInt(previous.targetTx));
    assert.throws(() => link.recordDelivery({
      state, linkId: cursor.linkId, sourceRev: previous.sourceRev,
      outcome: { kind: "applied", targetTx: previous.targetTx },
    }), (error: unknown) => error instanceof LinkRefusal && error.code === "RegressiveDelivery");
  }
  assert.deepEqual(link.staleTargets(state, await sourceHeads()), []);
  assert.deepEqual((await facts.derived()).facts, []);
  assert.deepEqual((await facts.snapshot()).state.facts, [quoted(900n)]);

  async function sourceHeads() {
    return [{ doc: docs.table, revision: await table.head() }, { doc: docs.calendar, revision: await calendar.head() },
      { doc: docs.sheet, revision: await sheet.head() }];
  }

  const goodFacts = await facts.head();
  const goodReceipt = state.cursors.find(item => item.linkId === "quote-policy")?.lastApplied;
  for (const [formula, code] of [["=1/0", "#DIV/0!"], ["=#REF!", "#REF!"]] as const) {
    const { tx: baseTx } = await sheet.head();
    await sheet.apply({ requestId: `fault_${baseTx}`, baseTx, edits: [editCell(3, formula)] });
    const sheetRev = await sheet.head();
    assert.deepEqual(await sheetToFacts(await sheetSource(baseTx, sheetRev), null), { kind: "errorCode", value: code });
    const cursor = state.cursors.find(item => item.linkId === "quote-policy");
    assert.deepEqual(cursor?.lastApplied, goodReceipt);
    assert.deepEqual(cursor?.retry, { attempts: 1, deadLetter: true, reason: code, sourceRev: sheetRev });
    assert.deepEqual(link.staleTargets(state, await sourceHeads()).map(item => [item.link.id, item.retry]),
      [["quote-policy", cursor?.retry]]);
    assert.deepEqual(await facts.head(), goodFacts);
    assert.deepEqual((await facts.snapshot()).state.facts, [quoted(900n)]);
  }

  journal = createDurableTable(tableModule, options(docs.journal, MemoryStorage.importBytes(journalDisk.exportBytes())));
  const auditRows = (await journal.snapshot()).state.tables.find(table => table.name === "journal")!.rows;
  assert.equal(auditRows.some(row => row.id === "pending"), false);
  const receipts = auditRows.filter(row => row.id.startsWith("link_")).map(row => {
    const value = row.cells.find(cell => cell.column === "payload")?.value;
    assert.equal(value?.[0], "text");
    return parseCanonical(value[1]) as Trace;
  });
  const impact: { doc: Doc; tx: Tx; change: Change }[] = [];
  const queue = [{ doc: docs.table, revision: friday }];
  for (const source of queue) {
    for (const edge of receipts.filter(row => row.sourceDoc === source.doc && canonical(row.sourceRev) === canonical(source.revision))) {
      queue.push({ doc: edge.targetDoc, revision: edge.targetRev });
      const { targetRev, targetBase, targetDoc } = edge;
      let changes: readonly Change[];
      if (targetDoc === docs.calendar) {
        assert.deepEqual((await calendar.snapshot({ at: targetRev.tx })).revision, targetRev);
        const diff = await diffAt(calendar, targetBase, targetRev.tx);
        changes = diff.changedInputs.filter(change => change.kind === "event").map(event => ({ element: occurrence(event.id) }));
      } else if (targetDoc === docs.sheet) {
        assert.deepEqual((await sheet.snapshot({ at: targetRev.tx })).revision, targetRev);
        changes = (await sheetSource(targetBase, targetRev)).changes;
        assert.deepEqual(edge.scalar, { kind: "i64Decimal", value: "20" });
      } else {
        assert.equal(targetDoc, docs.facts);
        assert.deepEqual((await facts.snapshot({ at: targetRev.tx })).revision, targetRev);
        const diff = await diffAt(facts, targetBase, targetRev.tx);
        changes = [diff.changedAssertions, diff.changedDerived].flatMap(({ added, removed }) =>
          [...added, ...removed].map(item => ({ element: named("policy", canonical(item)) })));
        assert.deepEqual(edge.scalar, { kind: "floatBits", value: "409c200000000000" });
      }
      for (const { endpoint, revision } of link.projectSearchEvents({ sourceDoc: targetDoc, sourceRev: targetRev, changes })) {
        impact.push({ doc: endpoint.doc, tx: revision.tx, change: { element: endpoint.element } });
      }
    }
  }
  const expected = [
    { doc: docs.calendar, tx: "3", change: { element: occurrence("acme") } },
    ...[1, 2, 3].map(col => ({ doc: docs.sheet, tx: "3", change: { element: cell(col) } })),
    ...[quoted(900n), quoted(1800n), fact("high_exposure", entity("acme")), review].map(item =>
      ({ doc: docs.facts, tx: fridayFacts.tx, change: { element: named("policy", canonical(item)) } })),
  ];
  assert.deepEqual(impact.map(canonical).sort(), expected.map(canonical).sort());
  const proof = (await facts.explain({ fact: review, at: fridayFacts.tx })).explanation;
  assert.deepEqual(proof, { kind: "derived", fact: review, ruleId: "review-high", premises: [{
    kind: "derived", fact: fact("high_exposure", entity("acme")), ruleId: "risk-threshold",
    premises: [{ kind: "asserted", fact: quoted(1800n) }],
  }] });
  assert.equal(proofDepth(proof), 2);
  assert.deepEqual((await facts.explain({ fact: review })).explanation, { kind: "notDerived", fact: review });
  assert.deepEqual(link.validate(parseCanonical(await journalRow("registry")) as LinkRegistry, formulaDeps), { schema: 1 });

  return { impact, proof, friday, goodFacts, cursors: state.cursors, journalHead: await journal.head() };
}
