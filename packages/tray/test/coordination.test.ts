import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryCoordinator, defaultTrayContext, isSheetHandle, openTray } from "../src/index.js";
import type { LinkRegistry, StagedDelivery, Tray, TrayCoordinator, TrayOptions } from "../src/index.js";
import { createSqliteCoordinator } from "../src/sqlite.js";
import { deckEdits, memoEdits, wasm } from "./harness.js";

const guests = wasm();
const clean = { settled: true, pending: [], failed: [], cut: { settled: true, consistent: true, blockers: [] } };
const copy = { id: "copy", source: { doc: "source", cell: "A1" }, target: { doc: "target", cell: "A1" } };
const sibling = { ...copy, id: "live", target: { doc: "live", cell: "A1" } };
const edit = (input: string, col = 1) => ({ op: "set", sheetId: 1, row: 1, col, input });

async function seed(tray: Tray) {
  await tray.create("sheet", "source", { edits: [edit("zero")] });
  await tray.create("sheet", "target");
}

async function write(tray: Tray, doc: string, input: string, col = 1) {
  const host = tray.host(doc);
  const { tx } = await host.head();
  await host.apply({ requestId: `direct-${tx}`, baseTx: tx, edits: [edit(input, col)] });
}

async function check(tray: Tray, doc: string, tx: string, value: string | null, ref = "A1") {
  const head = await tray.host(doc).head();
  expect({ tx: head.tx, cell: await tray.open(doc).read(ref) }, `${doc}.${ref}`).toEqual({
    tx, cell: value === null ? { kind: "blank" } : { kind: "text", value },
  });
  return head;
}

async function synced(tray: Tray, value: string, sourceTx: string, targetTx: string) {
  const sourceRev = await check(tray, "source", sourceTx, value);
  const targetRev = await check(tray, "target", targetTx, value);
  expect(tray.registry()).toMatchObject({
    links: [{ id: "copy" }],
    cursors: [{ linkId: "copy", lastApplied: { sourceRev, targetRev, targetTx }, retry: null }],
  });
  expect(await tray.status()).toMatchObject(clean);
}

function barrier() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    pause() {
      entered.resolve();
      return release.promise;
    },
    async run(first: Promise<unknown>, second: () => Promise<void>) {
      const outcome = first.then(() => null, (error: unknown) => ({ error }));
      try {
        await Promise.race([entered.promise, outcome.then(result => {
          throw result?.error ?? new Error("first writer missed barrier");
        })]);
        await second();
      } finally {
        release.resolve();
        await outcome;
      }
      return outcome;
    },
  };
}

function pausePin(tray: Tray) {
  const gate = barrier();
  const host = tray.host("source");
  const pin = host.pin;
  host.pin = async at => {
    if (at === "2") await gate.pause();
    return pin(at);
  };
  return gate;
}

function interrupt(coordinator: TrayCoordinator, match: (state: LinkRegistry) => boolean, when: "before" | "after" = "after") {
  const save = coordinator.saveRegistry;
  coordinator.saveRegistry = (...args) => {
    const stop = match(args[0]);
    if (stop && when === "before") throw new Error("interrupted");
    const result = save(...args);
    if (stop) throw new Error("interrupted");
    return result;
  };
}

it("rolls back the whole SQLite unlink when deleting its outbox fails", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mayotray-rollback-"));
  try {
    using storage = createSqliteStore({ path: join(directory, "test.sqlite") });
    const coordinator = createSqliteCoordinator(storage);
    using tray = await openTray({ wasm: guests, storage, coordinator });
    await seed(tray);
    vi.spyOn(tray.host("target"), "apply").mockRejectedValueOnce({ code: "ResourceExhausted" });
    expect(await tray.install({ links: [copy] })).toMatchObject({
      settled: false, pending: [{ linkId: "copy" }], failed: [{ linkId: "copy", attempts: 1 }],
    });
    const before = coordinator.read();
    storage.database.exec(`CREATE TEMP TRIGGER interrupt BEFORE DELETE ON mayotray_tray_outbox
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    await expect(tray.unlink("copy")).rejects.toThrow("interrupted");
    expect(coordinator.read()).toEqual(before);
    storage.database.exec("DROP TRIGGER interrupt");
    await tray.unlink("copy");
    expect(coordinator.read()).toMatchObject({
      version: before.version + 1, registry: { links: [], cursors: [] }, pending: [], failures: [], incarnations: new Map(),
    });
    expect(await tray.settle()).toMatchObject(clean);
    await check(tray, "source", "1", "zero");
    await check(tray, "target", "0", null);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe.each(["memory", "sqlite"])("%s coordinator", backend => {
  let directory: string | undefined;
  let memory: MemoryStorage;
  let shared: TrayCoordinator;
  const clients = new Set<() => void>();

  beforeEach(() => {
    if (backend === "sqlite") directory = mkdtempSync(join(tmpdir(), "mayotray-tray-"));
    memory = new MemoryStorage();
    shared = createMemoryCoordinator();
  });

  afterEach(() => {
    for (const close of clients) close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  async function open(options: Pick<TrayOptions, "actor" | "authorize" | "authorizeOperation" | "sampleContext"> = {}, wasm = guests) {
    const file = directory ? createSqliteStore({ path: join(directory, "test.sqlite") }) : undefined;
    const coordinator = { ...(file ? createSqliteCoordinator(file) : shared) };
    const tray = await openTray({ wasm, storage: file ?? memory, coordinator, ...options }).catch(error => {
      file?.close();
      throw error;
    });
    function close() {
      tray.close?.();
      file?.close();
      clients.delete(close);
    }
    clients.add(close);
    return { tray, coordinator, close };
  }

  it.each([
    { revision: "same", value: "one", tx: "2" },
    { revision: "newer", value: "two", tx: "3" },
  ])("does not overwrite a peer's $revision source delivery", async ({ revision, value, tx }) => {
    const { tray } = await open();
    await seed(tray);
    await tray.install({ links: [copy] });
    await synced(tray, "zero", "1", "1");
    const { tray: peer } = await open();
    await write(tray, "source", "one");
    const gate = pausePin(tray);
    const outcome = await gate.run(tray.settle(), async () => {
      if (revision === "newer") await write(peer, "source", "two");
      expect(await peer.settle()).toMatchObject(clean);
      await synced(peer, value, tx, "2");
    });
    if (outcome) expect(outcome.error).toMatchObject({ code: "CoordinatorConflict" });
    await synced(tray, value, tx, "2");
    expect(await peer.settle()).toMatchObject(clean);
    await synced(peer, value, tx, "2");
  });

  it("discards an old outbox command already covered by a newer cursor before apply", async () => {
    const first = await open();
    await seed(first.tray);
    let old: StagedDelivery | undefined;
    first.coordinator.stage = delivery => {
      old = delivery;
      throw new Error("interrupted");
    };
    await expect(first.tray.install({ links: [copy] })).rejects.toThrow("interrupted");
    if (!old) throw new Error("missing command");
    first.close();
    const second = await open();
    await write(second.tray, "source", "one");
    expect(await second.tray.settle()).toMatchObject(clean);
    await synced(second.tray, "one", "2", "1");
    try {
      second.coordinator.stage(old);
    } catch (error) {
      expect(error).toMatchObject({ code: "CoordinatorConflict" });
    }
    second.close();
    const { tray } = await open();
    const apply = vi.spyOn(tray.host("target"), "apply");
    expect(await tray.settle()).toMatchObject(clean);
    expect(apply).not.toHaveBeenCalled();
    await synced(tray, "one", "2", "1");
  });

  it("cannot rebase an in-flight apply after a peer has settled newer work", async () => {
    const { tray } = await open();
    await seed(tray);
    await tray.install({ links: [copy] });
    const { tray: peer } = await open();
    await write(tray, "source", "one");
    const target = tray.host("target");
    const apply = target.apply;
    const gate = barrier();
    target.apply = async command => {
      await gate.pause();
      return apply(command);
    };
    const outcome = await gate.run(tray.settle(), async () => {
      expect((await peer.status()).pending).toMatchObject([{ linkId: "copy", sourceRev: { tx: "2" } }]);
      await write(peer, "target", "other", 2);
      await write(peer, "source", "two");
      expect(await peer.settle()).toMatchObject(clean);
      await synced(peer, "two", "3", "3");
    });
    if (outcome) expect(outcome.error).toMatchObject({ code: "CoordinatorConflict" });
    await synced(tray, "two", "3", "3");
    await check(tray, "target", "3", "other", "B1");
  });

  it("checks the unlink fence inside Host commit even if the target base never changed", async () => {
    const gate = barrier();
    let armed = false;
    const { tray } = await open({ authorize: async ({ doc, action }) => {
      if (armed && doc === "target" && action === "apply") await gate.pause();
      return true;
    } });
    await seed(tray);
    const { tray: peer } = await open();
    armed = true;
    const outcome = await gate.run(tray.install({ links: [copy] }), async () => {
      expect((await peer.status()).pending).toMatchObject([{ linkId: "copy" }]);
      await peer.unlink("copy");
    });
    expect(outcome?.error).toMatchObject({ code: "CoordinatorConflict" });
    expect(await peer.settle()).toMatchObject(clean);
    expect(tray.registry()).toMatchObject({ links: [], cursors: [] });
    await check(tray, "source", "1", "zero");
    await check(tray, "target", "0", null);
  });

  it("does not let a deferred command overtake a newer edit after real conflicts", async () => {
    const { tray } = await open();
    await seed(tray);
    const { tray: peer } = await open();
    const target = tray.host("target");
    const apply = target.apply;
    const bases: string[] = [];
    target.apply = async command => {
      bases.push(command.baseTx);
      await write(peer, "target", `other-${command.baseTx}`, 2);
      return apply(command);
    };
    const deferred = await tray.install({ links: [copy] });
    expect(bases).toEqual(["0", "1", "2", "3"]);
    expect(deferred).toMatchObject({
      pending: [{ linkId: "copy", sourceRev: { tx: "1" } }],
      failed: [{ linkId: "copy", code: "Conflict", attempts: 1, deadLetter: false }],
    });
    await check(tray, "target", "4", null);
    await write(peer, "source", "one");
    expect(await peer.settle()).toMatchObject(clean);
    expect(await peer.storage.receipt("target", deferred.pending[0]!.requestId)).toBeNull();
    await synced(peer, "one", "2", "5");
    await check(peer, "target", "5", "other-3", "B1");
  });

  it("does not resurrect a link unlinked during a non-overlap observation", async () => {
    const { tray } = await open();
    await seed(tray);
    await tray.install({ links: [copy] });
    const { tray: peer } = await open();
    await write(tray, "source", "one", 2);
    await write(tray, "source", "two", 2);
    const gate = pausePin(tray);
    const outcome = await gate.run(tray.settle(), async () => {
      await peer.unlink("copy");
      expect(peer.registry()).toMatchObject({ links: [], cursors: [] });
    });
    if (outcome) expect(outcome.error).toMatchObject({ code: "CoordinatorConflict" });
    expect(tray.registry()).toMatchObject({ links: [], cursors: [] });
    await write(tray, "source", "three");
    expect(await peer.settle()).toMatchObject(clean);
    await check(peer, "source", "4", "three");
    await check(peer, "target", "1", "zero");
  });

  it("checks unique ownership against the same registry version it installs", async () => {
    const gate = barrier();
    let armed = false;
    const { tray } = await open({ authorize: async ({ action }) => {
      if (armed && action === "read") await gate.pause();
      return true;
    } });
    await seed(tray);
    await write(tray, "source", "one", 2);
    const { tray: peer } = await open();
    armed = true;
    const outcome = await gate.run(tray.install({ links: [copy] }), async () => {
      const winner = { ...copy, id: "winner", source: { doc: "source", cell: "B1" } };
      expect(await peer.install({ links: [winner] })).toMatchObject(clean);
    });
    expect(outcome?.error).toMatchObject({ code: expect.stringMatching(/^(CoordinatorConflict|DuplicateTarget)$/) });
    expect(await tray.settle()).toMatchObject(clean);
    const sourceRev = await check(tray, "source", "2", "one", "B1");
    const targetRev = await check(peer, "target", "1", "one");
    expect(peer.registry()).toMatchObject({
      links: [{ id: "winner" }], cursors: [{ linkId: "winner", lastApplied: { sourceRev, targetRev, targetTx: "1" } }],
    });
  });

  it("uses the caller's cell address from before set was queued", async () => {
    const { tray } = await open();
    const sheet = await tray.create("sheet", "source");
    const ref = { row: 1, col: 1 };
    const write = sheet.set(ref, "captured");
    ref.col = 2;
    await write;
    await check(tray, "source", "1", "captured");
    await check(tray, "source", "1", null, "B1");
  });

  it.each([
    { code: "LimitExceeded", edits: [edit("1"), edit("10", 2), edit("=VLOOKUP(1,A:B,2,FALSE)", 4)] },
    { code: "InvalidEdit", edits: [{ ...edit("bad"), sheetId: 9 }] },
  ])("cancels a refused $code setup and accepts corrected edits after reopen", async ({ code, edits }) => {
    const full = { ...guests, sheet: loadSheetWasm("tier3_full") };
    const first = await open({}, full);
    await first.tray.create("sheet", "live", { edits: [edit("ready")] });
    await expect(first.tray.create("sheet", "bad", { edits })).rejects.toMatchObject({ code });
    expect(first.coordinator.read().initializing).toEqual([]);
    expect(await first.tray.status()).toMatchObject({ ...clean, initializing: [] });
    first.close();
    const { tray } = await open({}, full);
    await check(tray, "live", "1", "ready");
    await tray.create("sheet", "bad", { requestId: "corrected", edits: [edit("fixed")] });
    await check(tray, "bad", "1", "fixed");
    expect(await tray.status()).toMatchObject(clean);
  });

  it("cancels invalid document templates and allows a corrected setup at the original genesis", async () => {
    const { tray, coordinator } = await open();
    const invalid = memoEdits()[0];
    if (invalid?.op !== "setTemplate") throw new Error("expected template");
    const part = invalid.nodes[0]?.blocks[0]?.rows[0]?.[0];
    if (part?.kind !== "slot") throw new Error("expected slot");
    part.slot.expected = "i64";
    await expect(tray.create("doc", "memo", { edits: [invalid] })).rejects.toMatchObject({ code: "TypeMismatch" });
    await expect(tray.create("doc", "memo", { edits: [{ op: "unknown" }] })).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(coordinator.read().initializing).toEqual([]);
    const memo = await tray.create("doc", "memo", { edits: memoEdits() });
    expect((await memo.host.head()).tx).toBe("1");
    expect(await tray.status()).toMatchObject(clean);
  });

  it("keeps failed cold setup visible without blocking other documents or replaying rejected edits on repair", async () => {
    const first = await open({ authorize: ({ doc, action }) => {
      if (doc !== "ready" && action === "apply") throw new Error("interrupted");
      return true;
    } });
    await first.tray.create("sheet", "ready", { edits: [edit("live")] });
    await expect(first.tray.create("sheet", "bad", { edits: [{ ...edit("bad"), sheetId: 9 }] })).rejects.toThrow("interrupted");
    await expect(first.tray.create("sheet", "next", { edits: [edit("recovered")] })).rejects.toThrow("interrupted");
    first.close();
    const second = await open();
    await check(second.tray, "ready", "1", "live");
    await check(second.tray, "next", "1", "recovered");
    expect((await second.tray.status()).initializing).toEqual([{ doc: "bad", kind: "sheet" }]);
    expect((await second.tray.status()).settled).toBe(false);
    await second.tray.create("sheet", "bad", { edits: [edit("fixed")] });
    expect(await second.tray.status()).toMatchObject({ ...clean, initializing: [] });
    second.close();
    await check((await open()).tray, "bad", "1", "fixed");
  });

  it("cancels a denied setup before retrying with permitted edits", async () => {
    let denied = true;
    const { tray, coordinator } = await open({
      authorizeOperation: ({ action, phase }) => !(denied && action === "apply" && phase === "commit"),
    });
    await expect(tray.create("sheet", "source", { edits: [edit("bad")] })).rejects.toMatchObject({ code: "Forbidden" });
    expect(coordinator.read().initializing).toEqual([]);
    expect(await tray.status()).toMatchObject(clean);
    denied = false;
    await tray.create("sheet", "source", { edits: [edit("permitted")] });
    await check(tray, "source", "1", "permitted");
  });

  it("fences an interrupted setup when another worker replaces it at genesis", async () => {
    const gate = barrier();
    const first = await open({ authorize: async ({ action }) => {
      if (action === "apply") await gate.pause();
      return true;
    } });
    const peer = await open();
    const outcome = await gate.run(first.tray.create("sheet", "source", { edits: [edit("old")] }), async () => {
      await peer.tray.create("sheet", "source", { edits: [edit("new")] });
    });
    expect(outcome).toHaveProperty("error");
    await check(peer.tray, "source", "1", "new");
    expect(await peer.tray.status()).toMatchObject(clean);
  });

  it.each(["doc", "slides"] as const)("atomically repoints a %s slot at one pinned source revision", async kind => {
    const first = await open();
    const source = await first.tray.create("sheet", "source", { edits: [edit("'5"), { ...edit("'6"), row: 2 }] });
    const target = await first.tray.create(kind, "target", { edits: kind === "doc" ? memoEdits() : deckEdits("Q1") });
    await first.tray.link(source.cell("A1"), target.slot("revenue"), { id: "old" });
    expect(await target.read("revenue")).toEqual({ kind: "text", value: "5" });
    await first.tray.unlink("old");
    expect(await first.tray.link(source.cell("A2"), target.slot("revenue"), { id: "new" })).toMatchObject(clean);
    expect(await target.read("revenue")).toEqual({ kind: "text", value: "6" });
    expect((await target.host.head()).tx).toBe("3");
    expect((await source.host.head()).tx).toBe("1");
    first.close();
    const { tray } = await open();
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.open("target").read("revenue")).toEqual({ kind: "text", value: "6" });
    expect((await tray.host("target").head()).tx).toBe("3");
  });

  it.each(["same", "different"])("recovers interrupted setup only for the original worker (%s actor)", async actor => {
    const first = await open({ authorize: ({ action }) => {
      if (action === "apply") throw new Error("interrupted");
      return true;
    } });
    const init = { requestId: "initial", edits: [edit("original")] };
    await expect(first.tray.create("sheet", "source", init)).rejects.toThrow("interrupted");
    expect(await first.tray.storage.head("source")).toMatchObject({ tx: "0" });
    expect(first.tray.documents()).toEqual([]);
    first.close();
    if (actor === "different") await expect(open({ actor: "other" })).rejects.toMatchObject({ code: "WorkerMismatch" });
    const { tray } = await open();
    expect(tray.documents()).toMatchObject([{ doc: "source", kind: "sheet" }]);
    await check(tray, "source", "1", "original");
    await tray.create("sheet", "source", init);
    await tray.create("sheet", "source", { requestId: "different", edits: [edit("replacement")] });
    await check(tray, "source", "1", "original");
    expect(await tray.settle()).toMatchObject(clean);
  });

  it("finishes the original genesis setup on same-ID retry before reopen", async () => {
    let fail = true;
    const { tray } = await open({ authorize: ({ action }) => !fail || action !== "apply" });
    const intent = { requestId: "setup", edits: [edit("original")] };
    await expect(tray.create("sheet", "source", intent)).rejects.toMatchObject({ code: "Forbidden" });
    expect((await tray.storage.head("source"))?.tx).toBe("0");
    expect((await tray.status()).settled).toBe(false);
    fail = false;
    await tray.create("sheet", "source", { ...intent, edits: [edit("replacement")] });
    await check(tray, "source", "1", "original");
    expect(await tray.settle()).toMatchObject(clean);
  });

  it.each(["stage", "commit", "cursor"])("resumes both branches once after interruption following %s", async point => {
    const first = await open();
    await seed(first.tray);
    await first.tray.create("sheet", "live");
    if (point === "stage") {
      const stage = first.coordinator.stage;
      first.coordinator.stage = (...args) => {
        stage(...args);
        throw new Error("interrupted");
      };
    } else {
      interrupt(first.coordinator, state => state.cursors.length > 0, point === "commit" ? "before" : "after");
    }
    await expect(first.tray.install({ links: [copy, sibling] })).rejects.toThrow("interrupted");
    const pending = (await first.tray.status()).pending;
    if (point === "cursor") expect(pending).toEqual([]);
    else expect(pending).toMatchObject([{ linkId: "copy", sourceRev: { tx: "1" }, targetBase: { tx: "0" } }]);
    await check(first.tray, "target", point === "stage" ? "0" : "1", point === "stage" ? null : "zero");
    await check(first.tray, "live", "0", null);
    first.close();
    const { tray } = await open();
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.settle()).toMatchObject(clean);
    const sourceRev = await check(tray, "source", "1", "zero");
    const targetRev = await check(tray, "target", "1", "zero");
    const liveRev = await check(tray, "live", "1", "zero");
    expect(tray.registry()).toMatchObject({
      links: [{ id: "copy" }, { id: "live" }],
      cursors: [
        { linkId: "copy", lastApplied: { sourceRev, targetRev, targetTx: "1" }, retry: null },
        { linkId: "live", lastApplied: { sourceRev, targetRev: liveRev, targetTx: "1" }, retry: null },
      ],
    });
    if (pending[0]) expect(tray.registry().cursors[0]?.lastApplied?.requestId).toBe(pending[0].requestId);
  });

  it("removes pending work and its failure in the same transition as unlink", async () => {
    const first = await open();
    await seed(first.tray);
    await first.tray.create("sheet", "live");
    first.tray.host("target").apply = async () => { throw Object.assign(new Error(), { code: "ResourceExhausted" }); };
    const stage = first.coordinator.stage;
    first.coordinator.stage = (...args) => {
      const result = stage(...args);
      if (args[0].linkId === "live") throw new Error("interrupted");
      return result;
    };
    await expect(first.tray.install({ links: [copy, sibling] })).rejects.toThrow("interrupted");
    first.close();
    const second = await open();
    const before = await second.tray.status();
    expect(before.pending.map(item => item.linkId).sort()).toEqual(["copy", "live"]);
    expect(before.failed).toMatchObject([{ linkId: "copy", deadLetter: false, attempts: 1 }]);
    interrupt(second.coordinator, state => !state.links.some(link => link.id === "copy"));
    await expect(second.tray.unlink("copy")).rejects.toThrow("interrupted");
    second.close();
    const { tray } = await open();
    expect(tray.registry()).toMatchObject({ links: [{ id: "live" }], cursors: [] });
    expect(await tray.status()).toMatchObject({ pending: [{ linkId: "live" }], failed: [] });
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.settle()).toMatchObject(clean);
    await check(tray, "target", "0", null);
    const sourceRev = await check(tray, "source", "1", "zero");
    const targetRev = await check(tray, "live", "1", "zero");
    expect(tray.registry().cursors).toMatchObject([{ linkId: "live", lastApplied: { sourceRev, targetRev } }]);
  });

  it.each(["failure", "recovery"])("atomically saves the cursor, outbox and diagnostics on %s", async point => {
    const first = await open();
    await seed(first.tray);
    const target = first.tray.host("target");
    const apply = target.apply;
    target.apply = async () => { throw Object.assign(new Error(), { code: "TypeMismatch" }); };
    const install = () => first.tray.install({ links: [copy] });
    if (point === "failure") {
      interrupt(first.coordinator, state => !!state.cursors[0]?.retry?.deadLetter);
      await expect(install()).rejects.toThrow("interrupted");
    } else {
      expect(await install()).toMatchObject({ failed: [{ code: "TypeMismatch", deadLetter: true }] });
      target.apply = apply;
      interrupt(first.coordinator, state => !!state.cursors[0]?.lastApplied);
      await write(first.tray, "source", "one");
      await expect(first.tray.settle()).rejects.toThrow("interrupted");
    }
    first.close();
    const { tray } = await open();
    if (point === "failure") {
      const sourceRev = await check(tray, "source", "1", "zero");
      const failed = { linkId: "copy", code: "TypeMismatch", deadLetter: true, attempts: 1, sourceRev };
      expect(await tray.status()).toMatchObject({ settled: false, pending: [], failed: [failed] });
      expect(await tray.settle()).toMatchObject({ failed: [failed], cut: { blockers: [{ linkId: "copy", reason: "deadLetter" }] } });
      expect(tray.registry().cursors).toMatchObject([{ linkId: "copy", retry: { sourceRev, deadLetter: true, attempts: 1 } }]);
      await check(tray, "target", "0", null);
      await write(tray, "source", "one");
    } else {
      expect(await tray.status()).toMatchObject(clean);
    }
    expect(await tray.settle()).toMatchObject(clean);
    await synced(tray, "one", "2", "1");
  });

  it.each(["reinstall", "different worker"])("preserves consumed request identity across a crash and %s", async mode => {
    const first = await open();
    await seed(first.tray);
    interrupt(first.coordinator, state => !!state.cursors[0]?.lastApplied, "before");
    await expect(first.tray.install({ links: [copy] })).rejects.toThrow("interrupted");
    await check(first.tray, "target", "1", "zero");
    const pending = structuredClone((await first.tray.status()).pending);
    expect(pending).toMatchObject([{ linkId: "copy", targetBase: { tx: "0" } }]);
    const requestId = pending[0]!.requestId;
    expect(await first.tray.storage.receipt("target", requestId)).toMatchObject({ tx: "1" });
    first.close();
    if (mode === "different worker") {
      await expect(open({ actor: "other" })).rejects.toMatchObject({ code: "WorkerMismatch" });
    }
    const { tray } = await open();
    expect(await tray.status()).toMatchObject({ pending, failed: [] });
    if (mode === "reinstall") {
      await tray.unlink("copy");
      await write(tray, "target", "manual");
      await check(tray, "target", "2", "manual");
      expect(await tray.install({ links: [copy] })).toMatchObject(clean);
      expect(tray.registry().cursors[0]?.lastApplied?.requestId).not.toBe(requestId);
    } else {
      expect(await tray.settle()).toMatchObject(clean);
      expect(tray.registry().cursors[0]?.lastApplied?.requestId).toBe(requestId);
    }
    expect(await tray.settle()).toMatchObject(clean);
    await synced(tray, "zero", "1", mode === "reinstall" ? "3" : "1");
  });

  it("keeps control characters out of retry reasons without blocking siblings", async () => {
    const { tray } = await open();
    await seed(tray);
    await tray.create("sheet", "live");
    const target = tray.host("target");
    const apply = target.apply;
    target.apply = async () => { throw Object.assign(new Error(), { code: "service unavailable\n" }); };
    const status = await tray.install({ links: [copy, sibling] });
    expect(status).toMatchObject({
      settled: false, pending: [{ linkId: "copy" }], failed: [{ linkId: "copy", attempts: 1, deadLetter: false }],
    });
    expect(tray.registry().cursors[0]?.retry?.reason).not.toContain("\n");
    expect(status.pending[0]?.targetBase).not.toBe((await tray.status()).pending[0]?.targetBase);
    await check(tray, "target", "0", null);
    await check(tray, "live", "1", "zero");
    target.apply = apply;
    expect(await tray.settle()).toMatchObject(clean);
    await check(tray, "source", "1", "zero");
    await check(tray, "target", "1", "zero");
    await check(tray, "live", "1", "zero");
  });

  it.each(["InvalidRequest", "RequestMismatch"])("does not retry deterministic %s failures", async code => {
    const { tray } = await open();
    await seed(tray);
    const apply = vi.spyOn(tray.host("target"), "apply").mockRejectedValue({ code });
    await tray.install({ links: [copy] });
    expect(await tray.settle()).toMatchObject({
      settled: false, pending: [], failed: [{ linkId: "copy", attempts: 1, code, deadLetter: true }],
    });
    expect(apply).toHaveBeenCalledTimes(1);
    await check(tray, "target", "0", null);
    const sourceRev = await check(tray, "source", "1", "zero");
    expect(tray.registry().cursors).toMatchObject([{ linkId: "copy", retry: { sourceRev, deadLetter: true } }]);
  });

  it.each([
    ["source", "changesSince"], ["source", "read"], ["source", "head"],
    ["target", "head"], ["target", "read"], ["target", "apply"], ["memo", "read"],
  ])("isolates Forbidden on %s %s to the affected link", async (blocked, phase) => {
    let deny = false;
    const { tray } = await open({ authorize: ({ doc, action }) => !(deny && doc === blocked && action === phase) });
    await seed(tray);
    await tray.create("sheet", "live");
    const independent = blocked === "source";
    if (independent) await tray.create("sheet", "other", { edits: [edit("zero")] });
    const memo = blocked === "memo";
    if (memo) await tray.create("doc", "memo", { edits: memoEdits() });
    const target = memo ? { doc: "memo", slot: "revenue" } : copy.target;
    const source = independent ? { doc: "other", cell: "A1" } : copy.source;
    expect(await tray.install({ links: [{ ...copy, target }, { ...sibling, source }] })).toMatchObject(clean);
    await write(tray, "source", "one");
    if (independent) await write(tray, "other", "one");
    deny = true;
    const refused = { settled: false, pending: [], failed: [{ linkId: "copy", code: "Forbidden", class: "authorization" }] };
    expect(await tray.settle()).toMatchObject(refused);
    expect(await tray.status()).toMatchObject(refused);
    const liveRev = await check(tray, "live", "2", "one");
    expect(tray.registry().cursors.find(c => c.linkId === "live")?.lastApplied).toMatchObject({
      sourceRev: { tx: "2" }, targetRev: liveRev, targetTx: "2",
    });
    deny = false;
    await check(tray, "source", "2", "one");
    await check(tray, target.doc, memo ? "2" : "1", "zero", memo ? "revenue" : "A1");
    await write(tray, "source", "two");
    expect(await tray.settle()).toMatchObject(clean);
    const sourceRev = await check(tray, "source", "3", "two");
    const targetRev = await check(tray, target.doc, memo ? "3" : "2", "two", memo ? "revenue" : "A1");
    expect(tray.registry().cursors.find(c => c.linkId === "copy")).toMatchObject({
      lastApplied: { sourceRev, targetRev, targetTx: targetRev.tx }, retry: null,
    });
    await check(tray, "live", independent ? "2" : "3", independent ? "one" : "two");
  });

  it("lets context sampling await status during create and set", async () => {
    let samples = 0;
    const { tray } = await open({ sampleContext: async () => {
      await tray.status();
      samples++;
      return defaultTrayContext;
    } });
    const source = await tray.create("sheet", "source");
    expect(samples).toBe(1);
    expect(await source.set("A1", "one")).toMatchObject(clean);
    expect(samples).toBe(2);
    await check(tray, "source", "1", "one");
  });

  it("replays identical explicit set requests against the original base only", async () => {
    const first = await open();
    await seed(first.tray);
    await first.tray.install({ links: [copy] });
    const source = first.tray.open("source");
    if (!isSheetHandle(source)) throw new Error("expected sheet");
    await source.set("A1", "one", "explicit");
    await source.set("A1", "two");
    first.close();
    const { tray } = await open();
    const reopened = tray.open("source");
    if (!isSheetHandle(reopened)) throw new Error("expected sheet");
    expect(await reopened.set("A1", "one", "explicit")).toMatchObject(clean);
    await expect(reopened.set("A1", "different", "explicit")).rejects.toMatchObject({ code: "RequestMismatch" });
    await expect(reopened.set("B1", "one", "explicit")).rejects.toMatchObject({ code: "RequestMismatch" });
    await synced(tray, "two", "3", "3");
    await check(tray, "source", "3", null, "B1");
  });

  it("keeps maximum-length create and setup request IDs distinct", async () => {
    const { tray } = await open();
    const requestId = "x".repeat(122) + "-setup";
    await tray.create("sheet", "source", { requestId, edits: [edit("one")] });
    await check(tray, "source", "1", "one");
    expect(await tray.settle()).toMatchObject(clean);
  });

  it("distinguishes default set IDs even at the maximum document length", async () => {
    const { tray } = await open();
    const doc = "a".repeat(128);
    const source = await tray.create("sheet", doc, { edits: [edit("zero")] });
    await source.set("A1", "one");
    expect(await source.set("B1", "two")).toMatchObject(clean);
    await check(tray, doc, "3", "one");
    await check(tray, doc, "3", "two", "B1");
  });

  it("distinguishes default link IDs even at the maximum document length", async () => {
    const { tray } = await open();
    const doc = "a".repeat(128);
    const source = await tray.create("sheet", doc, { edits: [edit("one"), edit("two", 2)] });
    const target = await tray.create("sheet", "target");
    await tray.link(source.cell("A1"), target.cell("A1"));
    expect(await tray.link(source.cell("B1"), target.cell("B1"))).toMatchObject(clean);
    const sourceRev = await check(tray, doc, "1", "one");
    await check(tray, doc, "1", "two", "B1");
    await check(tray, "target", "2", "one");
    await check(tray, "target", "2", "two", "B1");
    const { links, cursors } = tray.registry();
    expect(new Set(links.map(link => link.id)).size).toBe(2);
    expect(cursors.map(c => c.lastApplied?.sourceRev)).toEqual([sourceRev, sourceRev]);
    expect(cursors.map(c => c.lastApplied?.targetTx).sort()).toEqual(["1", "2"]);
  });

  it("skips pre-aborted listeners", async () => {
    const { tray } = await open();
    const aborted = vi.fn();
    const inactive = tray.subscribe(aborted, { signal: AbortSignal.abort() });
    await inactive.ready;
    await tray.create("sheet", "source");
    expect(await tray.settle()).toMatchObject(clean);
    expect(aborted).not.toHaveBeenCalled();
  });

  it("reports genesis and setup exactly once", async () => {
    const { tray } = await open();
    const revisions: string[] = [];
    const active = tray.subscribe(event => {
      if (event.type === "revision") revisions.push(`${event.doc}:${event.revision.tx}`);
    });
    await active.ready;
    await tray.create("sheet", "source", { edits: [edit("one")] });
    await active.poll();
    await active.poll();
    expect(revisions).toEqual(["source:0", "source:1"]);
    await check(tray, "source", "1", "one");
  });

  it("detaches internal feeds on close without closing caller-owned storage", async () => {
    const { tray, coordinator } = await open();
    await tray.create("sheet", "source");
    const calls: string[] = [];
    const observer = await openTray({
      wasm: guests, storage: tray.storage, coordinator,
      authorize: ({ action }) => { calls.push(action); return true; },
    });
    const listener = vi.fn();
    const sub = observer.subscribe(listener);
    await sub.ready;
    await sub.poll();
    expect(calls).toContain("changesSince");
    observer.close();
    observer.close();
    calls.length = 0;
    listener.mockClear();
    await write(tray, "source", "one");
    await check(tray, "source", "1", "one");
    expect(calls).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  });
});
