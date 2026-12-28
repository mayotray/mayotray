import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createWorkbook, type Addr } from "@mayotray/sheet";
import { canonical, loadEngine, MemoryStorage, parseCanonical, run, type Doc, type Proposal, type Revision, type Tx } from "@mayotray/host";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const entrypoint = "mayotray_link_run";
const context = { clockMs: "0", seed: "0", timeZone: "UTC", tzVersion: "2026e" };
const a1 = { sheetId: 1, row: 1, col: 1 };
const b1 = { ...a1, col: 2 };
const c1 = { ...a1, col: 3 };
const doc = (id: string) => canonical(["tenant", "sheet", id, "1"]);
const docA = doc("A"), docB = doc("B"), docC = doc("C");
const edit = (address: Addr, input: string) => ({ ...address, op: "set" as const, input });
const changed = (sheetCell: Addr) => ({ element: { sheetCell } });
const endpoint = (doc: Doc, cell: Addr) => ({ doc, ...changed(cell) });
const link = (id: string, source: Endpoint, target: Endpoint) => ({ id, source, target, enabled: true, mode: "push", transform: "" });
const toB = link("z-to-b", endpoint(docA, a1), endpoint(docB, a1));
const toC = link("to-c", endpoint(docB, b1), endpoint(docC, a1));

type Change = ReturnType<typeof changed>;
type Endpoint = ReturnType<typeof endpoint>;
type Link = ReturnType<typeof link>;
type Delivery = { action: "deliver" | "fullResync"; link: Link; requestId: string };
type Plan = { sourceDoc: Doc; sourceRev: Revision; deliveries: Delivery[] };
type Applied = { sourceRev: Revision; targetTx: Tx };
type Retry = { attempts: number; deadLetter: boolean; reason: string; sourceRev: Revision };
type Registry = { schema: 1; links: Link[]; cursors: { linkId: string; lastApplied: Applied | null; retry: Retry | null }[] };
type Workbook = ReturnType<typeof createWorkbook>;
type Command = Parameters<Workbook["apply"]>[0];

const linkModule = new WebAssembly.Module(readFileSync(new URL(import.meta.resolve("@mayotray/link/wasm/link.wasm"))));
const sheetBytes = readFileSync(new URL(import.meta.resolve("@mayotray/sheet/wasm/tier0_calc.wasm")));

function frame(op: string, args: object = {}) {
  return parseCanonical(decoder.decode(run(linkModule, encoder.encode(canonical({ v: 1, op, ...args })), { entrypoint })));
}

it("discovers legacy Link while preserving its explicit byte entrypoint", () => {
  const engine = loadEngine(linkModule);
  expect(engine.info).toEqual({ abi: 1, schema: 1, engine: "mayotray.link/1" });
  expect(engine.run({ op: "link.init", v: 1 })).toEqual(frame("link.init"));
});

function call<T = unknown>(op: string, args?: object): T {
  const reply = frame(op, args) as { v: 1; ok: boolean; value: T };
  expect(reply, op).toMatchObject({ v: 1, ok: true });
  return reply.value;
}

function add(state: Registry, link: Link) {
  return call<Registry>("link.add", { state, link });
}

function delivery(link: Link, rev: Revision, action: Delivery["action"] = "deliver"): Delivery {
  return { action, link, requestId: `link_${link.id}_${rev.tx}_${rev.digest.slice(0, 16)}` };
}

async function changesSince(book: Workbook, tx: Tx, revision: Revision): Promise<Change[]> {
  const result = await book.changesSince({ tx });
  expect(result.tx).toBe(revision.tx);
  return result.changes.flatMap(({ diff }) => [...diff.changedInputs, ...diff.recomputedDependents])
    .map(({ sheetId, row, col }) => changed({ sheetId, row, col }));
}

function open(doc: Doc, storage = new MemoryStorage(), sampleContext = () => context) {
  return createWorkbook({ module: new WebAssembly.Module(sheetBytes), doc, storage, sampleContext });
}

async function payload(source: Workbook, rev: Revision, target: Workbook, delivery: Delivery) {
  const at = { at: rev.tx, ...delivery.link.source.element.sheetCell, height: 1, width: 1 };
  const { rows } = await source.read(at);
  const value = rows[0]?.[0];
  if (value?.[0] !== "number") throw new Error("Expected a numeric link source");
  const bits = new DataView(new ArrayBuffer(8));
  bits.setBigUint64(0, BigInt(`0x${value[1]}`));
  return {
    requestId: delivery.requestId, baseTx: (await target.head()).tx,
    edits: [edit(delivery.link.target.element.sheetCell, String(bits.getFloat64(0)))],
  } satisfies Command;
}

class LostReplyStorage extends MemoryStorage {
  armed = false;
  offline = false;

  override async commit(doc: Doc, proposal: Proposal) {
    const decision = await super.commit(doc, proposal);
    if (this.armed && decision.kind === "committed") {
      this.armed = false;
      this.offline = true;
      throw new Error("Lost reply after commit");
    }
    return decision;
  }

  override async receipt(doc: Doc, id: string) {
    if (this.offline) throw new Error("Receipt unavailable until restart");
    return super.receipt(doc, id);
  }
}

async function restartAfterLostReply(
  storage: LostReplyStorage, target: Workbook, command: Command, beforeReplay: () => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-link-delivery-"));
  try {
    const pending = join(dir, "delivery.json");
    writeFileSync(pending, canonical(command));
    storage.armed = true;
    await expect(target.apply(parseCanonical(readFileSync(pending, "utf8")) as Command))
      .rejects.toMatchObject({ code: "CommitUnknown", details: { requestId: command.requestId } });
    beforeReplay();

    const bytes = storage.exportBytes();
    const detached = MemoryStorage.importBytes(bytes);
    const original = await detached.receipt(docB, command.requestId);
    expect(original?.tx).toBe("2");
    const sampleContext = vi.fn(() => context);
    const restarted = open(docB, detached, sampleContext);
    const plan = vi.spyOn(restarted.brain, "plan");
    const effects = [
      sampleContext, vi.spyOn(detached, "commit"), vi.spyOn(detached, "load"),
      vi.spyOn(detached, "range"), vi.spyOn(restarted.kit, "apply"), vi.spyOn(restarted.kit, "validate"),
    ];
    const persisted = readFileSync(pending);
    expect(persisted).toEqual(Buffer.from(canonical(command)));
    const replay = parseCanonical(decoder.decode(persisted)) as Command;
    expect(replay.baseTx).toBe("1");
    expect((await restarted.head()).tx).toBe("2");
    expect(await restarted.apply(replay)).toBe(original?.result);
    expect(plan).toHaveReturnedWith({ action: "reuse", tx: "2" });
    for (const effect of effects) expect(effect).not.toHaveBeenCalled();
    expect(detached.exportBytes()).toEqual(bytes);
    expect((await detached.range(docB, "1", "2")).map(entry => entry.revision.tx)).toEqual(["2"]);
    return restarted;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("builds the production link Wasm with no imports and exactly six ABI exports", () => {
  expect(WebAssembly.Module.imports(linkModule)).toEqual([]);
  expect(Object.fromEntries(WebAssembly.Module.exports(linkModule).map(({ name, kind }) => [name, kind]))).toEqual({
    memory: "memory", __wasm_call_ctors: "function", blood_alloc: "function", blood_free: "function",
    __blood_last_trap_ptr: "function", mayotray_link_run: "function",
  });
  expect(call("info")).toStrictEqual({ abi: 1, engine: "mayotray.link/1", schema: 1 });
});

it("propagates A → B → C through a lost reply, cold replay and a source feed gap", async () => {
  const a = open(docA);
  const storageB = new LostReplyStorage();
  const warmB = open(docB, storageB);
  const c = open(docC);
  for (const brain of [a, warmB, c]) await brain.create({ requestId: "create" });
  await warmB.apply({ requestId: "formula", baseTx: "0", edits: [edit(b1, "=A1*2")] });
  await a.apply({ requestId: "source", baseTx: "0", edits: [edit(a1, "2"), edit(b1, "=A1+1")] });
  const aFirst = await a.head();
  const aChanges = await changesSince(a, "0", aFirst);

  let state = add(add(call<Registry>("link.init"), toB), toC);
  const plan = (sourceDoc: Doc, sourceRev: Revision, changes: Change[], gap = false, registry = state) =>
    call<Plan>("link.plan", { sourceDoc, sourceRev, changes, gap, state: registry });
  const deliveryRecord = (link: Link, sourceRev: Revision, outcome: object) =>
    ({ state, linkId: link.id, sourceRev, outcome });
  const applied = (link: Link, sourceRev: Revision, targetTx: Tx) =>
    call<Registry>("link.recordDelivery", deliveryRecord(link, sourceRev, { kind: "applied", targetTx }));
  const stale = (aRev: Revision, bRev: Revision) =>
    call("link.staleTargets", { state, sourceHeads: [{ doc: docA, revision: aRev }, { doc: docB, revision: bRev }] });
  const search = (sourceDoc: Doc, sourceRev: Revision, changes: Change[]) =>
    call("link.projectSearchEvents", { sourceDoc, sourceRev, changes });
  const event = (doc: Doc, cell: Addr, revision: Revision) => ({ endpoint: endpoint(doc, cell), revision });

  const first = delivery(toB, aFirst);
  const bridge = link("bridge", endpoint(docB, a1), endpoint(docA, b1));
  const tail = link("a-tail", endpoint(docA, b1), endpoint(docC, b1));
  const expectedOrder = { sourceDoc: docA, sourceRev: aFirst, deliveries: [first, delivery(tail, aFirst)] };
  expect(plan(docA, aFirst, aChanges, false, add(add(state, tail), bridge))).toStrictEqual(expectedOrder);
  expect(plan(docA, aFirst, [...aChanges].reverse(), false, add(add(state, bridge), tail))).toStrictEqual(expectedOrder);
  const aPlan = plan(docA, aFirst, aChanges);
  expect(aPlan.deliveries).toStrictEqual([first]);
  expect(search(docA, aFirst, [...aChanges].reverse().concat(aChanges))).toStrictEqual([
    event(docA, a1, aFirst), event(docA, b1, aFirst),
  ]);

  const reason = "commit unknown";
  const b = await restartAfterLostReply(storageB, warmB, await payload(a, aFirst, warmB, aPlan.deliveries[0]!), () => {
    state = call<Registry>("link.recordDelivery", deliveryRecord(toB, aFirst, { kind: "deferred", reason }));
    expect(state.cursors).toStrictEqual([
      { linkId: toB.id, lastApplied: null, retry: { attempts: 1, deadLetter: false, reason, sourceRev: aFirst } },
    ]);
    expect(plan(docA, aFirst, [], true).deliveries).toStrictEqual([delivery(toB, aFirst, "fullResync")]);
  });
  const bFirst = await b.head();
  state = applied(toB, aFirst, bFirst.tx);
  expect(state.cursors).toStrictEqual([{ linkId: toB.id, lastApplied: { sourceRev: aFirst, targetTx: "2" }, retry: null }]);
  expect(applied(toB, aFirst, bFirst.tx)).toStrictEqual(state);
  expect(plan(docA, aFirst, aChanges).deliveries).toEqual([]);

  async function propagateToC(revision: Revision, baseTx: Tx) {
    const changes = await changesSince(b, baseTx, revision);
    expect(search(docB, revision, changes)).toStrictEqual([event(docB, a1, revision), event(docB, b1, revision)]);
    const next = plan(docB, revision, changes);
    expect(next.deliveries).toStrictEqual([delivery(toC, revision)]);
    await c.apply(await payload(b, revision, c, next.deliveries[0]!));
    const committed = await c.head();
    state = applied(toC, revision, committed.tx);
    return committed;
  }

  const cFirst = await propagateToC(bFirst, "1");
  expect(await c.read({ ...a1, height: 1, width: 1 })).toStrictEqual({ tx: "1", rows: [[["number", "4010000000000000"]]] });
  expect(stale(aFirst, bFirst)).toEqual([]);

  await a.apply({ requestId: "missed", baseTx: "1", edits: [edit(a1, "3")] });
  await a.apply({ requestId: "observed", baseTx: "2", edits: [edit(c1, "10")] });
  const aLatest = await a.head();
  const observed = await changesSince(a, "2", aLatest);
  expect(observed).toStrictEqual([changed(c1)]);
  expect(plan(docA, aLatest, observed).deliveries).toEqual([]);
  expect(stale(aLatest, bFirst)).toStrictEqual([{
    link: toB, lag: "2", lastApplied: { sourceRev: aFirst, targetTx: "2" }, retry: null, sourceHead: aLatest,
  }]);
  const resync = plan(docA, aLatest, observed, true);
  expect(resync.deliveries).toStrictEqual([delivery(toB, aLatest, "fullResync")]);
  await b.apply(await payload(a, aLatest, b, resync.deliveries[0]!));
  const bLatest = await b.head();
  state = applied(toB, aLatest, bLatest.tx);
  expect(stale(aLatest, bLatest)).toStrictEqual([{
    link: toC, lag: "1", lastApplied: { sourceRev: bFirst, targetTx: "1" }, retry: null, sourceHead: bLatest,
  }]);
  expect(frame("link.recordDelivery", deliveryRecord(toB, aFirst, { kind: "applied", targetTx: "2" }))).toStrictEqual({
    v: 1, ok: false, code: "RegressiveDelivery", details: { linkId: toB.id },
  });
  const cLatest = await propagateToC(bLatest, bFirst.tx);
  expect(state.cursors).toStrictEqual([
    { linkId: toC.id, lastApplied: { sourceRev: bLatest, targetTx: "2" }, retry: null },
    { linkId: toB.id, lastApplied: { sourceRev: aLatest, targetTx: "3" }, retry: null },
  ]);
  expect(stale(aLatest, bLatest)).toEqual([]);
  expect(search(docC, cLatest, await changesSince(c, cFirst.tx, cLatest))).toStrictEqual([event(docC, a1, cLatest)]);
  expect(await c.read({ ...a1, height: 1, width: 1 })).toStrictEqual({ tx: "2", rows: [[["number", "4018000000000000"]]] });
});
