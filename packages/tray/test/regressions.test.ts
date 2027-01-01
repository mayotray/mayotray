import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrain } from "@mayotray/brain";
import { MemoryStorage, type StorageAdapter } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createWorkbook } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMemoryCoordinator, defaultTrayContext, isSheetHandle, openTray,
  type Tray, type TrayCoordinator, type TrayOptions, type TrayStatus,
} from "../src/index.js";
import { createSqliteCoordinator } from "../src/sqlite.js";
import { authorize, wasm } from "./harness.js";

const guests = wasm();
const full = { ...guests, sheet: loadSheetWasm("tier3_full") };
const set = (input: string, row = 1, col = 1) => ({ op: "set" as const, sheetId: 1, row, col, input });
const clean = { settled: true, publishable: true, health: "ok", failed: [], pending: [], stale: [], findings: [] };

async function rawEdit(tray: Tray, doc: string, input: string, row = 1) {
  const host = tray.host(doc);
  const { tx } = await host.head();
  return host.apply({ requestId: `raw-${tx}`, baseTx: tx, edits: [set(input, row)], ctx: defaultTrayContext });
}

function meaning({ settled, publishable, health, stale, failed, findings }: TrayStatus) {
  return {
    settled, publishable, health, stale,
    failed: failed.map(({ linkId, code, deadLetter }) => ({ linkId, code, deadLetter })),
    findings: findings.map(({ code, origin, via }) => [code, origin.doc, via?.map(hop => hop.linkId)]),
  };
}

function withCommit(storage: StorageAdapter, commit: (apply: StorageAdapter["commit"], ...args: Parameters<StorageAdapter["commit"]>) =>
  ReturnType<StorageAdapter["commit"]>): StorageAdapter {
  return new Proxy(storage, {
    get(target, key) {
      if (key === "commit") return (...args: Parameters<StorageAdapter["commit"]>) => commit(target.commit.bind(target), ...args);
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe.each(["memory", "sqlite"])("%s tray regressions", backend => {
  const cleanup: (() => void)[] = [];
  afterEach(() => {
    while (cleanup.length) cleanup.pop()!();
  });

  function workspace() {
    const dir = backend === "sqlite" ? mkdtempSync(join(tmpdir(), "tray-regressions-")) : undefined;
    if (dir) cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const memory = new MemoryStorage();
    const shared = createMemoryCoordinator();
    return async function open(options: Partial<TrayOptions> = {}, hooks: {
      commit?: Parameters<typeof withCommit>[1];
      coordinator?: (coordinator: TrayCoordinator) => TrayCoordinator;
    } = {}) {
      const file = dir ? createSqliteStore({ path: join(dir, "tray.sqlite") }) : undefined;
      const store = file ?? memory;
      const inner = file ? createSqliteCoordinator(file) : shared;
      const coordinator = hooks.coordinator?.(inner) ?? inner;
      const storage = hooks.commit ? withCommit(store, hooks.commit) : store;
      const tray = await openTray({ wasm: guests, storage, coordinator, ...options }).catch(error => {
        file?.close();
        throw error;
      });
      function close() {
        tray.close();
        file?.close();
        if (cleanup.includes(close)) cleanup.splice(cleanup.indexOf(close), 1);
      }
      cleanup.push(close);
      return { tray, coordinator, store, close };
    };
  }

  it.each(["before retry", "while replanning"])("keeps a committed replay when a peer races %s", async when => {
    const open = workspace();
    const { tray, coordinator } = await open();
    const s = await tray.create("sheet", "s", { edits: [set("5")] });
    const t = await tray.create("sheet", "t");
    const u = await tray.create("sheet", "u", { edits: [set("1")] });
    const w = await tray.create("sheet", "w");
    await tray.link(s.cell("A1"), t.cell("A1"), { id: "copy" });
    await tray.link(u.cell("A1"), w.cell("A1"));
    await rawEdit(tray, "s", "6");
    const interrupted = await open({}, { commit: async (apply, doc, proposal, guard) => {
      if (doc === "t" && guard) throw { code: "ResourceExhausted" };
      return apply(doc, proposal, guard);
    } });
    expect((await interrupted.tray.settle()).pending).toHaveLength(1);
    const requestId = coordinator.pending()[0]!.requestId;
    const committed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const peer = await open({}, { commit: async (apply, doc, proposal, guard) => {
      const result = await apply(doc, proposal, guard);
      if (doc === "t" && guard) {
        expect(result.kind).toBe("committed");
        committed.resolve();
        await release.promise;
      }
      return result;
    } });
    let peerResult: Promise<unknown> | undefined;
    async function commitWithPeer() {
      peerResult = peer.tray.settle().catch(error => error);
      await Promise.race([committed.promise, peerResult.then(() => { throw new Error("Peer did not commit"); })]);
    }
    let first = true;
    const retrying = await open({
      async sampleContext() {
        if (when === "while replanning" && !peerResult) await commitWithPeer();
        return { ...defaultTrayContext, clockMs: "1" };
      },
    }, { commit: async (apply, doc, proposal, guard) => {
      if (doc !== "t" || !guard || !first) return apply(doc, proposal, guard);
      first = false;
      await rawEdit(tray, "w", "unrelated", 9);
      const conflict = await apply(doc, proposal, guard);
      expect(conflict.kind).toBe("conflict");
      if (when === "before retry") await commitWithPeer();
      return conflict;
    } });
    try {
      const error = await retrying.tray.settle().then(() => undefined, error => error);
      if (error) expect(error).toMatchObject({ code: "CoordinatorConflict" });
    } finally {
      release.resolve();
      await peerResult;
    }
    expect(first).toBe(false);
    expect(peerResult).toBeDefined();
    expect(await tray.settle()).toMatchObject(clean);
    expect(await t.read("A1")).toEqual(await s.read("A1"));
    expect((await t.host.head()).tx).toBe("2");
    expect(tray.registry().cursors.find(cursor => cursor.linkId === "copy")?.lastApplied?.requestId).toBe(requestId);
  });

  it.each(["source", "target"])("revalidates after a Wasm build change on the %s", async doc => {
    const open = workspace();
    const old = await open();
    const s = await old.tray.create("sheet", "s", { edits: [set("5")] });
    const t = await old.tray.create("sheet", "t");
    expect(await old.tray.link(s.cell("A1"), t.cell("A1"), { id: "copy" })).toMatchObject(clean);
    const id = doc === "source" ? "s" : "t";
    const build = (await old.tray.host(id).pin()).buildDigest;
    old.close();
    const { tray } = await open({ wasm: full });
    const changed = tray.open(id);
    if (!isSheetHandle(changed)) throw new Error("Expected sheet");
    await rawEdit(tray, id, "unrelated", 9);
    expect((await changed.host.pin()).buildDigest).not.toBe(build);
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.canPublish("t")).toBe(true);
    expect(await tray.open("t").read("A1")).toEqual(await tray.open("s").read("A1"));
    expect((await changed.host.head()).tx).toBe("2");
  });

  it("bounds two feedback handlers without dropping a separate root", async () => {
    const errors: unknown[] = [];
    const { tray } = await workspace()({ onHandlerError: error => { errors.push(error); } });
    await tray.create("sheet", "s");
    let calls = 0;
    const subscriptions = Array.from({ length: 2 }, () => tray.handle({ types: ["settled"] }, async (_, attributed) => {
      if (++calls < 40) await attributed.settle();
    }));
    await tray.settle();
    expect(calls).toBeGreaterThan(2);
    expect(calls).toBeLessThanOrEqual(34);
    expect(errors).toContainEqual(expect.objectContaining({ code: "HandlerLoop" }));
    for (const sub of subscriptions) sub.unsubscribe();
    calls = 0;
    tray.handle({ types: ["settled"] }, () => { calls++; });
    await Promise.all([tray.settle(), tray.settle()]);
    expect(calls).toBe(2);
  });

  it.each(["pass", "hold"] as const)("uses current findings on a failed transform with onWarning: %s", async onWarning => {
    async function run(detour: boolean) {
      const { tray } = await workspace()();
      const s = await tray.create("sheet", "s", { edits: [set("0"), set("n", 2), set('=IF(A2="t","abc",A1+0)', 1, 2)] });
      const t = await tray.create("sheet", "t");
      await tray.link(s.cell("B1"), t.cell("A1"), { id: "int", transform: "i64", policy: { onWarning } });
      if (detour) await s.set("A1", "");
      await s.set("A2", "t");
      await s.set("A1", "0");
      const status = await tray.settle();
      expect(status).toMatchObject({ settled: false, publishable: false, health: "failed", stale: [], findings: [],
        failed: [{ linkId: "int", code: "InvalidTransform", deadLetter: true }] });
      return { status: meaning(status), source: await s.read("B1"), target: await t.read("A1") };
    }
    expect(await run(true)).toEqual(await run(false));
  });

  it("holds a verified value after passed errors clear without an intervening clean drain", async () => {
    async function run(order: "direct" | "error-first" | "warning-first") {
      const { tray } = await workspace()();
      const x = await tray.create("sheet", "x", { edits: [set("5")] });
      const g = await tray.create("sheet", "g", { edits: [set("0"), set("=A1+0", 1, 2)] });
      const s = await tray.create("sheet", "s", { edits: [set("0", 1, 4), set("=D1+A1*0+F1*0", 1, 2)] });
      const t = await tray.create("sheet", "t");
      await tray.link(x.cell("A1"), s.cell("A1"), { id: "limit", expect: { max: 10 } });
      await tray.link(g.cell("B1"), s.cell("F1"), { id: "warn" });
      await tray.link(s.cell("B1"), t.cell("A1"), { id: "copy", policy: { onError: "pass", onWarning: "hold" } });
      if (order !== "direct") {
        await x.set("A1", "50");
        await s.set("D1", "1");
        await s.set("D1", "0");
        if (order === "error-first") await x.set("A1", "5");
      }
      await g.set("A1", "");
      if (order === "warning-first") await x.set("A1", "5");
      const status = await tray.settle();
      expect(status).toMatchObject({ settled: true, publishable: false, health: "degraded", failed: [], stale: ["copy"] });
      expect(await t.read("A1")).toEqual(await s.read("B1"));
      return meaning(status);
    }
    const direct = await run("direct");
    expect(await run("error-first")).toEqual(direct);
    expect(await run("warning-first")).toEqual(direct);
  });

  it("reevaluates a hold when the target drifts even if its source has not changed", async () => {
    async function run(holdFirst: boolean) {
      const { tray } = await workspace()();
      const s = await tray.create("sheet", "s", { edits: [set("5")] });
      const t = await tray.create("sheet", "t");
      await tray.link(s.cell("A1"), t.cell("A1"), { id: "limit", expect: { max: 10 }, policy: { onError: "hold" } });
      if (holdFirst) expect((await s.set("A1", "50")).stale).toEqual(["limit"]);
      await t.set("A1", "99");
      if (!holdFirst) await s.set("A1", "50");
      const status = await tray.settle();
      expect(status).toMatchObject({ settled: false, publishable: false, health: "failed", stale: ["limit"],
        failed: [{ linkId: "limit", code: "PolicyBlocked", deadLetter: true }] });
      expect(status.findings.map(item => item.code)).not.toContain("ExpectationUnchecked");
      expect(await t.read("A1")).not.toEqual(await s.read("A1"));
      expect(await t.set("A1", "5")).toMatchObject({ settled: true, publishable: false, failed: [], stale: ["limit"] });
      return meaning(status);
    }
    expect(await run(true)).toEqual(await run(false));
  });

  it.each([2, 3])("checks actual lag when %i peer commits reach the last delivery pass", async count => {
    const open = workspace();
    const { tray: peer } = await open();
    let remaining = 0;
    let advance = false;
    const { tray } = await open({
      authorize,
      async authorizeOperation({ doc }) {
        if (doc === "s" && advance) {
          advance = false;
          await rawEdit(peer, "s", String(100 + remaining--));
        }
        return true;
      },
    }, { coordinator: inner => ({
      ...inner,
      saveRegistry(registry, version, change) {
        inner.saveRegistry(registry, version, change);
        if (change.acknowledge && change.overlay && remaining) advance = true;
      },
    }) });
    const s = await tray.create("sheet", "s", { edits: [set("5")] });
    const t = await tray.create("sheet", "t");
    await tray.link(s.cell("A1"), t.cell("A1"), { id: "copy" });
    await rawEdit(peer, "s", "6");
    remaining = count;
    if (count === 2) {
      expect(await tray.settle()).toMatchObject(clean);
      expect(await t.read("A1")).toEqual(await s.read("A1"));
    } else {
      await expect(tray.settle()).rejects.toMatchObject({ code: "DeliveryLoop" });
      expect(await t.read("A1")).not.toEqual(await s.read("A1"));
      expect(await tray.settle()).toMatchObject(clean);
    }
    expect(remaining).toBe(0);
  });

  it.each(["live", "cold"])("withdraws a setup superseded by a foreign commit (%s)", async mode => {
    const open = workspace();
    let armed = true;
    const initial = await open({
      authorize,
      async authorizeOperation({ doc, action }) {
        if (armed && doc === "s" && action === "apply") {
          armed = false;
          const foreign = createWorkbook({ module: guests.sheet!, doc, storage: initial.store, actor: "peer",
            brain: createBrain({ wasm: guests.brain }), sampleContext: () => defaultTrayContext, authorize });
          await foreign.apply({ requestId: "foreign", baseTx: "0", edits: [set("7", 9)] });
          if (mode === "cold") throw new Error("interrupted");
        }
        return true;
      },
    });
    await initial.tray.create("sheet", "other");
    const creating = initial.tray.create("sheet", "s", { edits: [set("5")], policy: { refuseOnError: true } });
    if (mode === "cold") {
      await expect(creating).rejects.toMatchObject({ code: "Forbidden" });
      expect((await initial.tray.status()).initializing).toEqual([{ doc: "s", kind: "sheet" }]);
    } else {
      await expect(creating).rejects.toMatchObject({ code: "SetupSuperseded" });
      expect(await initial.tray.canPublish()).toBe(true);
    }
    initial.close();
    const { tray } = await open();
    expect(await tray.status()).toMatchObject({ ...clean, initializing: [] });
    const adopted = await tray.create("sheet", "s");
    expect(await adopted.read("A1")).toEqual({ kind: "blank" });
    expect(await adopted.read("A9")).toEqual({ kind: "floatBits", value: "401c000000000000" });
    expect((await adopted.host.head()).tx).toBe("1");
  });

  it("does not call queued handlers after unsubscribe or close", async () => {
    const { tray } = await workspace()();
    const s = await tray.create("sheet", "s");
    const seen: string[] = [];
    const once = tray.handle({}, event => { seen.push(event.type); once.unsubscribe(); });
    await s.set("A1", "=1/0");
    expect(seen).toEqual(["findingRaised"]);
    tray.handle({}, () => tray.close());
    tray.handle({}, event => { seen.push(event.type); });
    await s.set("A2", "=1/0");
    expect(seen).toEqual(["findingRaised"]);
  });

  it("releases downstream policy failures when unlink removes a dependency edge", async () => {
    const { tray } = await workspace()({ wasm: full });
    const x = await tray.create("sheet", "x", { edits: [set("1")] });
    const s = await tray.create("sheet", "s", { edits: [set('=IF(ISERROR(A1),"bad","ok")', 1, 2)] });
    const t = await tray.create("sheet", "t");
    await tray.link(x.cell("A1"), s.cell("A1"), { id: "up" });
    await tray.link(s.cell("B1"), t.cell("A1"), { id: "down", policy: { onError: "block" } });
    const blocked = await s.set("A1", "=1/0");
    expect(blocked.failed).toMatchObject([{ linkId: "down", code: "PolicyBlocked" }]);
    expect(await t.read("A1")).toEqual({ kind: "text", value: "ok" });
    await tray.unlink("up");
    const settled = await tray.status();
    expect(settled).toMatchObject({ settled: true, failed: [], pending: [] });
    expect(settled.findings.every(item => item.origin.doc !== "t")).toBe(true);
    expect(await t.read("A1")).toEqual({ kind: "text", value: "bad" });
    expect((await t.host.head()).tx).toBe("2");
  });
});
