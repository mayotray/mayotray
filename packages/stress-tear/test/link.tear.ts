import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { createDurableDoc, DocError } from "@mayotray/doc";
import { loadDocWasm } from "@mayotray/doc/node";
import { buildDigest, canonical, compileBuild, MemoryStorage, UseLog, type CommitPin, type Use } from "@mayotray/host";
import { createDurableLedger, type Edit } from "@mayotray/ledger";
import { loadLedgerWasm } from "@mayotray/ledger/node";
import { createLink, LinkRefusal, type Change, type Delivery, type Scalar } from "@mayotray/link";
import { loadLinkWasm } from "@mayotray/link/node";
import { createBrainPort, createWorkbook } from "@mayotray/sheet";

const sheetModule = compileBuild(readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm"))));
const ledgerModule = compileBuild(loadLedgerWasm());
const docModule = compileBuild(loadDocWasm());
const linkModule = compileBuild(loadLinkWasm());
const cell = (col: number) => ({ sheetId: 1, row: 1, col });
const set = (col: number, input: string) => ({ op: "set" as const, ...cell(col), input });
const revision = ({ tx, stateDigest: digest, engine }: CommitPin) => ({ tx, digest, engine });
const mappingVersion = "close/1";
const date = "2026-12-01";
const sale = (id: string, amount: string): Edit => ({
  op: "post", id, date, lines: [
    { accountId: "cash", side: "debit", currency: "USD", amount },
    { accountId: "sales", side: "credit", currency: "USD", amount },
  ],
});

type Action =
  | { op: "post"; amount: string }
  | { op: "reverse"; entryId: string }
  | { op: "write"; col: number; input: string }
  | { op: "deliver" | "ack" | "defer" | "retry" | "reissue"; index: number };
type Message = { linkId: string; source: CommitPin; changes: Change[]; delivery: Delivery | undefined };
const cover = { "partial-ack": 0, "old-retry": 0, "blocked-error": 0, reverse: 0, reissue: 0, defer: 0 };

async function open(bug?: string) {
  const storage = new MemoryStorage();
  const brain = createBrainPort(sheetModule);
  const store = (doc: string) => ({
    doc, storage, brain, actor: "publisher", requireBuild: true, authorize: () => true,
    sampleContext: () => ({ clockMs: "0", seed: "1", timeZone: "UTC", tzVersion: "2026e" }),
  });
  const ledger = createDurableLedger({ wasm: ledgerModule, store: store("ledger") });
  const sheet = createWorkbook({ module: sheetModule, ...store("sheet") });
  const deck = createDurableDoc({ wasm: docModule, store: store("deck") });
  const link = createLink(linkModule);
  const uses = new UseLog();
  const builds = await Promise.all([sheetModule, ledgerModule, docModule, linkModule].map(buildDigest));
  const pending: Message[] = [];
  const retries: (() => Promise<string>)[] = [];
  const releases: { id: string; record: Use }[] = [];
  let state = link.add(link.init(), [
    { id: "status", source: { doc: "sheet", element: { sheetCell: cell(1) } } },
    { id: "region", source: { doc: "sheet", element: { sheetCell: cell(2) } } },
    { id: "sales", source: { doc: "ledger", element: { named: { namespace: "mayotray.ledger", key: "balance/sales" } } } },
  ].map(({ id, source }) => ({
    id, source, mode: "push", enabled: true, transform: mappingVersion,
    target: { doc: "deck", element: { named: { namespace: "mayotray.doc", key: `slot/${id}` } } },
  })));
  const cursor = (id: string) => state.cursors.find(c => c.linkId === id);
  const pins = () => Promise.all([ledger.pin(), sheet.pin(), deck.pin()]);

  async function enqueue(source: CommitPin, baseTx: string) {
    const changes: Change[] = [];
    if (source.doc === "sheet") {
      for (const { diff } of (await sheet.changesSince({ tx: baseTx })).changes) {
        for (const { sheetId, col, row } of [...diff.changedInputs, ...diff.recomputedDependents]) {
          changes.push({ element: { sheetCell: { sheetId, col, row } } });
        }
      }
    } else {
      for (const { diff } of (await ledger.changesSince({ tx: baseTx })).changes) {
        changes.push(...diff.changedInputs, ...diff.recomputedDependents);
      }
    }
    const plan = link.plan({ state, sourceDoc: source.doc, sourceRev: revision(source), changes });
    for (const { id: linkId } of link.linksFrom(state, source.doc)) {
      pending.push({ linkId, source, changes, delivery: plan.deliveries.find(d => d.link.id === linkId) });
    }
  }

  async function readValue(id: string, at: string): Promise<Scalar> {
    if (id === "sales") {
      const { balance } = await ledger.explainBalance({ at, accountId: "sales" });
      return { kind: "i64Decimal", value: balance };
    }
    const { rows } = await sheet.read({ at, ...cell(id === "status" ? 1 : 2), width: 1, height: 1 });
    const value = rows[0]?.[0];
    assert(value?.[0] === "text" || value?.[0] === "error", "sheet-slot-type");
    return value[0] === "text" ? { kind: "text", value: value[1] } : { kind: "errorCode", value: value[1] };
  }

  async function propagate(index: number) {
    const { linkId, source, delivery, changes } = pending.splice(index, 1)[0]!;
    const sourceRev = revision(source);
    const prior = cursor(linkId)?.lastApplied;
    if (!delivery) {
      state = link.ackObserved({ state, linkId, sourceRev, changes });
      expect(cursor(linkId)?.observedThrough, "ack-source").toEqual(sourceRev);
      expect(cursor(linkId)?.lastApplied, "ack-preserves-delivery").toEqual(prior);
      return pending.some(m => m.source.commitDigest === source.commitDigest) ? "partial-ack" : "ack";
    }
    const { requestId } = delivery;
    const before = await deck.head();
    const value = link.validateScalar(await readValue(linkId, source.tx));
    const command = {
      baseTx: before.tx, requestId,
      txMeta: { cause: "derived" as const, evidenceRefs: [source.commitDigest] },
      edits: [{ op: "bind" as const, slot: { slotKey: linkId, sourceDoc: source.doc, sourceRev, value } }],
    };
    let event = "delivered";
    if (value.kind === "errorCode") {
      const error: unknown = await deck.apply(command).catch(e => e);
      assert(error instanceof DocError && error.code === "ErrorValueBlocked", "doc-refuses-error");
      expect(error.details.errorCode, "sheet-error-preserved").toEqual("#DIV/0!");
      expect(await deck.head(), "error-no-write").toEqual(before);
      expect(await storage.receipt("deck", requestId), "error-no-receipt").toEqual(null);
      state = link.recordDelivery({ state, linkId, sourceRev, outcome: { kind: "deadLetter", reason: error.code } });
      expect(cursor(linkId)?.lastApplied, "error-preserves-delivery").toEqual(prior);
      event = "blocked-error";
    } else {
      const receipt = await deck.apply(command);
      const targetRev = await deck.head();
      const outcome = { kind: "applied" as const, targetTx: targetRev.tx, targetRev, requestId, mappingVersion };
      state = link.recordDelivery({ state, linkId, sourceRev, outcome });
      expect(cursor(linkId)?.lastApplied, "delivery-provenance").toEqual({
        sourceRev, targetRev, targetTx: targetRev.tx, requestId, mappingVersion,
      });
      retries.push(async () => {
        const head = await deck.head();
        expect(await deck.apply(command), "retry-receipt").toEqual(receipt);
        expect(await deck.head(), "retry-no-write").toEqual(head);
        const old = cursor(linkId)?.lastApplied?.requestId !== requestId;
        if (old) {
          let error: unknown;
          try { link.recordDelivery({ state, linkId, sourceRev, outcome }); } catch (e) { error = e; }
          assert(error instanceof LinkRefusal && error.code === "RegressiveDelivery", "reject-old-delivery");
        } else {
          expect(link.recordDelivery({ state, linkId, sourceRev, outcome }), "idempotent-retry").toEqual(state);
        }
        return old ? "old-retry" : "retry";
      });
    }
    for (let i = index - 1; i >= 0; i--) {
      const older = pending[i]!;
      if (older.linkId !== linkId) continue;
      const { deliveries } = link.plan({
        state, sourceDoc: source.doc, sourceRev: revision(older.source), changes: older.changes,
      });
      assert(!deliveries.some(d => d.link.id === linkId), "no-regressive-plan");
      pending.splice(i, 1);
    }
    return event;
  }

  async function release(inputPins: readonly CommitPin[], supersedes?: string) {
    const checks = { release: releases.length, settled: true };
    const { output, id, use } = await uses.publish(supersedes ? { supersedes } : { report: "deck", inputPins },
      async inputs => ({
        output: await deck.renderMarkdown({ at: inputs.inputPins.find(p => p.doc === "deck")!.tx }), checks, builds,
      }));
    expect(await uses.get(id), "logged-before-release").toEqual(use);
    expect(use, "release-provenance").toEqual({
      schema: "mayotray.use/1", report: "deck", inputPins, builds, checks, supersedes: supersedes ?? null,
      outputDigest: createHash("sha256").update(canonical(output)).digest("hex"),
    });
    assert(!output.includes("#DIV/0!"), "no-error-release");
    releases.push({ id, record: use });
    return use;
  }

  async function checkCut() {
    const members = await pins();
    const cut = link.checkCut({ state, members: members.map(({ doc, tx, stateDigest: digest }) => ({ doc, tx, digest })) });
    return { members, cut };
  }

  for (const doc of [ledger, sheet, deck]) await doc.create({ requestId: "init" });
  await deck.apply({ baseTx: "0", requestId: "template", edits: [{
    op: "setTemplate", root: { kind: "deck", title: "Close" },
    nodes: [{ id: "slide", title: "Sales", kind: "slide", blocks: [{ id: "summary", kind: "paragraph", rows: [[
      { kind: "slot", slot: { slotKey: "status", expected: "text", fallback: { kind: "text", value: "-" } } },
      { kind: "slot", slot: { slotKey: "region", expected: "text", fallback: { kind: "text", value: "-" } } },
      { kind: "slot", slot: { slotKey: "sales", expected: "i64", fallback: { kind: "i64Decimal", value: "0" } } },
    ]] }] }],
  }] });
  await ledger.apply({ baseTx: "0", requestId: "setup", edits: [
    { op: "createAccount", id: "cash", kind: "asset", currency: "USD" },
    { op: "createAccount", id: "sales", kind: "income", currency: "USD" }, sale("first", "100"),
  ] });
  await sheet.apply({ baseTx: "0", requestId: "setup", edits: [set(1, "Open"), set(2, "North")] });
  await enqueue(await sheet.pin(), "0");
  await enqueue(await ledger.pin(), "0");
  while (pending.length) await propagate(0);
  const initial = await checkCut();
  assert(initial.cut.settled, "initial-settlement");
  await release(initial.members);

  let event = "init";
  async function act(a: Action) {
    event = a.op;
    if (a.op === "write") {
      const { tx } = await sheet.head();
      await sheet.apply({ baseTx: tx, requestId: `write-${tx}`, edits: [set(a.col, a.input)] });
      await enqueue(await sheet.pin(), tx);
    } else if (a.op === "post" || a.op === "reverse") {
      const { tx } = await ledger.head();
      const id = `entry-${tx}`;
      await ledger.apply({ baseTx: tx, requestId: id, edits: [
        a.op === "post" ? sale(id, a.amount) : { op: "reverse", entryId: a.entryId, id, date },
      ] });
      await enqueue(await ledger.pin(), tx);
    } else if (a.op === "retry") {
      event = await retries[a.index]!();
    } else if (a.op === "reissue") {
      const { id, record } = releases[a.index]!;
      const reissue = await release(record.inputPins, id);
      expect(reissue.outputDigest, "pinned-reissue").toEqual(record.outputDigest);
    } else if (a.op === "defer") {
      const { linkId, source, changes, delivery } = pending[a.index]!;
      const sourceRev = revision(source);
      state = link.recordDelivery({ state, linkId, sourceRev, outcome: { kind: "deferred", reason: "busy" } });
      const plan = link.plan({ state, sourceDoc: source.doc, sourceRev, changes });
      expect(plan.deliveries.find(d => d.link.id === linkId), "stable-retry").toEqual(delivery);
    } else {
      event = await propagate(a.index);
      const { cut, members } = await checkCut();
      if (cut.settled) await release(members);
    }
    return event;
  }

  async function observe() {
    const { postings } = await ledger.explainBalance({ accountId: "sales" });
    const reversible = postings.filter(p => !p.reversedBy && !p.entry.reverses).map(p => p.entry.id);
    const slots = (await deck.snapshot()).state.doc_slots;
    const log = [];
    for await (const entry of uses.entries()) log.push(entry);
    const { cut, members } = await checkCut();
    const pendingCount = pending.length;
    const retrying = state.cursors.some(c => c.retry);
    return {
      cut: bug === "settled-with-pending" && (pendingCount > 0 || retrying) ? { ...cut, settled: true } : cut,
      members, slots, log, event, reversible, pending: pendingCount, retrying,
    };
  }
  return { act, observe, pending, cursor, retries, releases, readValue };
}

type App = Awaited<ReturnType<typeof open>>;
const close = host<App, Action, string, Awaited<ReturnType<App["observe"]>>>({
  open: ({ bug }) => open(bug), act: (app, a) => app.act(a), observe: app => app.observe(),
});

export default test<Action, undefined, { close: typeof close }>({
  id: "link-close", maxSteps: 16, hosts: { close }, cover, bug: "settled-with-pending",
  choices({ apps: { close: app }, snapshots: { close: snap }, step }) {
    const actions: Choice<Action>[] = [
      choice({ op: "post", amount: "37" }), choice({ op: "post", amount: "9007199254740993" }),
      choice({ op: "write", col: 1, input: `Open-${step}` }), choice({ op: "write", col: 1, input: "=1/0" }, 2),
      choice({ op: "write", col: 2, input: `Region-${step}` }), choice({ op: "write", col: 3, input: `Note-${step}` }),
    ];
    for (const entryId of snap.reversible) actions.push(choice({ op: "reverse", entryId }, 2));
    app.pending.forEach(({ delivery, linkId }, index) => {
      if (delivery) actions.push(choice({ op: "deliver", index }, 7));
      if (!app.cursor(linkId)?.retry && app.pending.findIndex(m => m.linkId === linkId) === index) {
        actions.push(delivery ? choice({ op: "defer", index }, 2) : choice({ op: "ack", index }, 6));
      }
    });
    app.retries.forEach((_, index) => actions.push(choice({ op: "retry", index })));
    for (let index = 0; index < app.releases.length - 1; index++) actions.push(choice({ op: "reissue", index }, 3));
    return actions;
  },
  act(w, action) { w.hosts.close.send(action); },
  async check(w) {
    const { cut, slots, pending, retrying, members, log, event } = w.snapshots.close;
    const app = w.apps.close;
    if (Object.hasOwn(cover, event)) w.collect(event);
    expect(cut.settled, "settled-only-after-all-links").toEqual(pending === 0 && !retrying);
    for (const { linkId } of app.pending) {
      assert(cut.blockers.some(b => b.linkId === linkId), "unacked-link-blocks-cut", linkId);
    }
    expect(log, "release-history-retained").toEqual(app.releases);
    expect(slots.length, "all-slots-bound").toEqual(3);
    for (const slot of slots) {
      assert(slot.value.kind !== "errorCode", "no-error-slot");
      expect(slot.sourceRev, "slot-provenance").toEqual(app.cursor(slot.slotKey)!.lastApplied!.sourceRev);
      if (cut.settled) {
        const pin = members.find(p => p.doc === slot.sourceDoc)!;
        expect<Scalar>(slot.value, "settled-slot-value").toEqual(await app.readValue(slot.slotKey, pin.tx));
      }
    }
  },
});
