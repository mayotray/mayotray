import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SealedSlice, MemoryStorage } from "@mayotray/host";
import { createSqliteStore, type SqliteStore } from "@mayotray/host/sqlite";
import { createWorkbook, type Snapshot } from "@mayotray/sheet";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { createMemoryCoordinator, openTray, type Tray, type TrayCoordinator } from "../src/index.js";
import { createSqliteCoordinator } from "../src/sqlite.js";
import { bitsFromFloat } from "../src/values.js";
import { deckEdits, memoCurrencyEdits, memoEdits, wasm, whole } from "./harness.js";

const guests = { ...wasm(), sheet: loadSheetWasm("tier3_full") };
const clean = { settled: true, failed: [], pending: [], cut: { settled: true, consistent: true } };
const number = (n: number) => ({ kind: "floatBits", value: bitsFromFloat(n) });
const text = (value: string) => ({ kind: "text", value });
const set = (col: number, input: string, row = 1) => ({ op: "set", sheetId: 1, row, col, input });
const edge = (id: string, from: string, to: string, source = "A1", target = "A1") =>
  ({ id, source: { doc: from, cell: source }, target: { doc: to, cell: target } });

describe.each(["memory", "sqlite"])("%s dependency and retention", backend => {
  let tray: Tray;
  let coordinator: TrayCoordinator;
  let directory: string | undefined;
  let file: SqliteStore | undefined;

  beforeEach(async () => {
    if (backend === "sqlite") {
      directory = mkdtempSync(join(tmpdir(), "mayotray-topology-"));
      file = createSqliteStore({ path: join(directory, "models.sqlite") });
    }
    coordinator = file ? createSqliteCoordinator(file) : createMemoryCoordinator();
    tray = await openTray({ wasm: guests, storage: file ?? new MemoryStorage(), coordinator });
  });

  afterEach(() => {
    tray.close();
    file?.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("uses the reader's scoped name, and never treats scientific notation as a reference", async () => {
    const model = await tray.create("sheet", "model", { edits: [
      { op: "addSheet", sheetId: 2, name: "North" },
      { op: "defineName", name: "Rate", formula: "=A1" },
      { op: "defineName", name: "Rate", formula: "=B1", scope: 2 },
      set(1, "1"), set(2, "4"), set(3, "=Rate+1"), set(4, "=1E3"),
    ] });
    await expect(tray.link(model.cell("C1"), model.cell("A1"))).rejects.toMatchObject({ code: "CycleDetected" });
    expect(await model.read("C1")).toEqual(number(2));
    expect(await model.read("A1")).toEqual(number(1));
    expect((await model.host.head()).tx).toBe("1");
    expect(tray.registry()).toMatchObject({ links: [], cursors: [] });
    expect(await tray.link(model.cell("D1"), model.cell("E3"), { id: "exp" })).toMatchObject(clean);
    expect(await model.read("D1")).toEqual(number(1000));
    expect(await model.read("E3")).toEqual(number(1000));
    expect(tray.registry().cursors).toMatchObject([{
      linkId: "exp", lastApplied: { sourceRev: { tx: "1" }, targetTx: "2" }, observedThrough: { tx: "2" },
    }]);
  });

  it.each(['=INDIRECT("A1")+1', "=OFFSET(B1,0,-1)+1", "=LET(x,A1,x+1)"])(
    "refuses feedback through transitive uncertainty in %s before the first write", async formula => {
      const model = await tray.create("sheet", "model", { edits: [set(1, "7"), set(3, formula), set(4, "=C1")] });
      await expect(tray.link(model.cell("D1"), model.cell("A1"))).rejects.toMatchObject({ code: "UncertainDependency" });
      expect(tray.registry()).toMatchObject({ links: [], cursors: [] });
      expect(await model.read("D1")).toEqual(number(8));
      expect(await model.read("A1")).toEqual(number(7));
      expect((await model.host.head()).tx).toBe("1");
      expect(await tray.status()).toMatchObject(clean);
    },
  );

  it("projects only relevant input paths with 1,025 unrelated readers", async () => {
    const readers = Array.from({ length: 1025 }, (_, i) => set(2, "=A1", i + 1));
    const model = await tray.create("sheet", "model", { edits: readers });
    expect(await tray.settle()).toMatchObject(clean);
    expect(await model.set("A1", "7")).toMatchObject(clean);
    expect(await tray.link(model.cell("B1025"), model.cell("C1"))).toMatchObject(clean);
    expect(await model.read("B1025")).toEqual(number(7));
    expect(await model.read("C1")).toEqual(number(7));
    expect((await model.host.head()).tx).toBe("3");
    expect(tray.registry().cursors).toMatchObject([{ lastApplied: { targetTx: "3" }, observedThrough: { tx: "3" } }]);
    await expect(tray.link(model.cell("C1"), model.cell("A1"))).rejects.toMatchObject({ code: "CycleDetected" });
    expect(tray.registry().links).toHaveLength(1);
  }, 60_000);

  it("refuses an incomplete compiled graph instead of installing a feedback path", async () => {
    const formula = `=SUM(${Array.from({ length: 127 }, (_, i) => `B${i + 1}`).join(",")})`;
    const model = await tray.create("sheet", "model", { edits: [
      ...Array.from({ length: 256 }, (_, i) => set(1, formula, i + 1)), set(3, "7"), set(4, "=C1+1"),
    ] });
    await expect(tray.link(model.cell("D1"), model.cell("C1"))).rejects.toMatchObject({ code: "IncompleteDependencies" });
    expect(await model.read("D1")).toEqual(number(8));
    expect(await model.read("C1")).toEqual(number(7));
    expect((await model.host.head()).tx).toBe("1");
    expect(tray.registry()).toMatchObject({ links: [], cursors: [] });
    expect(await tray.status()).toMatchObject(clean);
  }, 30_000);

  it("isolates all independent late cycles, including when another link is installed", async () => {
    const model = await tray.create("sheet", "model", { edits: [set(2, "1"), set(4, "2"), set(6, "3"), set(7, "ok")] });
    const out = await tray.create("sheet", "out");
    await tray.install({ links: [edge("first", "model", "model", "B1"), edge("second", "model", "model", "D1", "C1")] });
    await model.host.apply({ requestId: "loops", baseTx: "3", edits: [
      set(2, "=A1+1"), set(4, "=C1+1"), set(6, "=E1+1"),
    ] });
    const result = await tray.link(model.cell("G1"), out.cell("A1"), { id: "free" });
    expect(result.pending).toEqual([]);
    expect(result.settled).toBe(false);
    expect(result.failed).toMatchObject(["first", "second"].map(linkId =>
      ({ linkId, code: "CycleDetected", sourceRev: { tx: "4" } })));
    await expect(tray.link(model.cell("F1"), model.cell("E1"), { id: "third" })).rejects.toMatchObject({ code: "CycleDetected" });
    await tray.settle();
    expect((await model.host.head()).tx).toBe("4");
    expect(await model.read("A1")).toEqual(number(1));
    expect(await model.read("C1")).toEqual(number(2));
    expect(await out.read("A1")).toEqual(text("ok"));
    expect((await out.host.head()).tx).toBe("1");
    expect(tray.registry().links.map(row => row.id)).toEqual(["first", "free", "second"]);
    expect(tray.registry().cursors.find(row => row.linkId === "free")?.lastApplied?.sourceRev.tx).toBe("4");
  });

  it("checks pending work against the latest graph before touching the host", async () => {
    const model = await tray.create("sheet", "model", { edits: [set(1, "42")] });
    const stage = coordinator.stage;
    coordinator.stage = (...args) => {
      stage(...args);
      throw new Error("interrupted");
    };
    await expect(tray.link(model.cell("B1"), model.cell("A1"), { id: "loop" })).rejects.toThrow("interrupted");
    coordinator.stage = stage;
    await model.host.apply({ requestId: "feedback", baseTx: "1", edits: [set(2, "=A1+1")] });
    const apply = vi.spyOn(model.host, "apply");
    expect(await tray.settle()).toMatchObject({
      settled: false, failed: [{ code: "CycleDetected", linkId: "loop", sourceRev: { tx: "2" } }],
      pending: [{ linkId: "loop", sourceRev: { tx: "1" } }],
    });
    expect(apply).not.toHaveBeenCalled();
    expect((await model.host.head()).tx).toBe("2");
    expect(await model.read("A1")).toEqual(number(42));
    expect(await model.read("B1")).toEqual(number(43));
    expect(tray.registry()).toMatchObject({ links: [{ id: "loop" }], cursors: [] });
    expect(await model.set("B1", "17")).toMatchObject(clean);
    expect(await model.read("A1")).toEqual(number(17));
    expect((await model.host.head()).tx).toBe("4");
  });

  it("fences a closing formula committed between graph validation and a cross-document write", async () => {
    const a = await tray.create("sheet", "a", { edits: [set(2, "7")] });
    const b = await tray.create("sheet", "b", { edits: [set(1, "42")] });
    const original = b.host.apply;
    b.host.apply = async command => {
      b.host.apply = original;
      await a.host.apply({ requestId: "close", baseTx: (await a.host.head()).tx, edits: [set(2, "=A1+1")] });
      return original(command);
    };
    const result = await tray.install({ links: [edge("a", "a", "b", "B1"), edge("b", "b", "a")] });
    expect(result.failed.map(row => row.code)).toEqual(["CycleDetected", "CycleDetected"]);
    expect(result.settled).toBe(false);
    expect(await b.read("A1")).toEqual(number(42));
    expect((await b.host.head()).tx).toBe("1");
    expect(tray.registry().cursors.some(row => row.linkId === "a")).toBe(false);
  });

  it("resyncs real compacted history and observes contiguous empty projections without writes", async () => {
    const source = await tray.create("sheet", "source", { edits: [set(1, "one")] });
    const target = await tray.create("sheet", "target");
    await tray.link(source.cell("A1"), target.cell("A1"), { id: "copy" });
    const archive = new Map<string, SealedSlice<Snapshot>>();
    const book = createWorkbook({
      module: guests.sheet, doc: "source", storage: tray.storage, actor: "local",
      archive: {
        async put(key, value) { archive.set(key, value); },
        async get(key) { return archive.get(key) ?? null; },
      },
    });
    await source.host.apply({ requestId: "second", baseTx: "1", edits: [set(1, "two")] });
    await book.seal("2");
    await book.compact("2");
    await source.host.apply({ requestId: "third", baseTx: "2", edits: [set(1, "three")] });
    await expect(source.host.changesSince({ tx: "1" })).rejects.toMatchObject({ code: "BelowFloor" });
    expect(await tray.settle()).toMatchObject(clean);
    expect(await source.read("A1")).toEqual(text("three"));
    expect(await target.read("A1")).toEqual(text("three"));
    await source.host.apply({ requestId: "fourth", baseTx: "3", edits: [set(2, "elsewhere")] });
    await source.host.apply({ requestId: "fifth", baseTx: "4", edits: [{ op: "addSheet", name: "Other", sheetId: 2 }] });
    expect(await tray.settle()).toMatchObject(clean);
    expect((await target.host.head()).tx).toBe("2");
    expect(tray.registry().cursors).toMatchObject([{
      linkId: "copy", lastApplied: { sourceRev: { tx: "3" }, targetTx: "2" }, observedThrough: { tx: "5" },
    }]);
  });

  it.each(["ChangesUnavailable", "oversized", "missing"])("resyncs a %s projection instead of observing it", async gap => {
    const source = await tray.create("sheet", "source", { edits: [set(1, "one")] });
    const target = await tray.create("sheet", "target");
    expect(await tray.link(source.cell("A1"), target.cell("A1"), { id: "copy" })).toMatchObject(clean);
    await source.host.apply({ requestId: "two", baseTx: "1", edits: [set(1, "two")] });
    const history = vi.spyOn(source.host, "changesSince");
    if (gap === "ChangesUnavailable") history.mockRejectedValueOnce({ code: gap });
    else {
      const diff = gap === "missing" ? null : {
        changedInputs: Array(65_537).fill({ sheetId: 1, row: 1, col: 2 }), recomputedDependents: [],
      };
      history.mockResolvedValueOnce({ tx: "2", changes: [{ tx: "2", diff }] });
    }
    const stage = vi.spyOn(coordinator, "stage");
    expect(await tray.settle()).toMatchObject(clean);
    expect(stage.mock.calls.map(([item]) => item.action)).toEqual(["fullResync"]);
    expect(await source.read("A1")).toEqual(text("two"));
    expect(await target.read("A1")).toEqual(text("two"));
    expect((await target.host.head()).tx).toBe("2");
    expect(tray.registry()).toMatchObject({
      links: [{ id: "copy" }], cursors: [{ linkId: "copy", lastApplied: { sourceRev: { tx: "2" }, targetTx: "2" } }],
    });
  });

  it("never acknowledges deletion of a blank source tab as an unrelated edit", async () => {
    const source = await tray.create("sheet", "source", { edits: [{ op: "addSheet", name: "Other", sheetId: 2 }] });
    const target = await tray.create("sheet", "target");
    const cell = { sheetId: 2, row: 1, col: 1 };
    await tray.link(source.cell(cell), target.cell("A1"), { id: "copy" });
    await source.host.apply({ requestId: "delete", baseTx: "1", edits: [{ op: "deleteSheet", sheetId: 2 }] });
    await expect(source.read(cell)).rejects.toMatchObject({ code: "InvalidRequest" });
    expect(await tray.settle()).toMatchObject({
      settled: false, pending: [], failed: [{ linkId: "copy", code: "InvalidRequest", deadLetter: true, attempts: 1 }],
    });
    expect(await target.read("A1")).toEqual({ kind: "blank" });
    expect((await target.host.head()).tx).toBe("1");
    expect(tray.registry().cursors).toMatchObject([{
      lastApplied: { sourceRev: { tx: "1" }, targetTx: "1" }, retry: { sourceRev: { tx: "2" }, deadLetter: true },
    }]);
  });

  it("drains a reverse-mounted 33-edge DAG in dependency order", async () => {
    for (let i = 33; i >= 0; i--) await tray.create("sheet", `d${i}`);
    const links = Array.from({ length: 33 }, (_, i) => edge(`link${33 - i}`, `d${i}`, `d${i + 1}`));
    expect(await tray.install({ links })).toMatchObject(clean);
    const root = await tray.create("sheet", "d0");
    expect(await root.set("A1", "hello")).toMatchObject(clean);
    expect(tray.registry().links).toHaveLength(33);
    for (const { source, target, id } of links) {
      const sourceRev = await tray.host(source.doc).head();
      expect(await tray.open(source.doc).read("A1")).toEqual(text("hello"));
      expect(await tray.open(target.doc).read("A1")).toEqual(text("hello"));
      expect((await tray.host(target.doc).head()).tx).toBe("2");
      expect(tray.registry().cursors.find(row => row.linkId === id)?.lastApplied).toMatchObject({ sourceRev, targetTx: "2" });
    }
  }, 60_000);

  it("refuses missing documents, mixed engine selectors, non-existent tabs and namespace aliases atomically", async () => {
    const model = await tray.create("sheet", "model", { edits: [set(1, "one"), set(2, "two")] });
    const memo = await tray.create("doc", "memo", { edits: memoEdits() });
    await tray.create("slides", "deck", { edits: deckEdits("Slide") });
    await tray.link(model.cell("A1"), memo.slot("revenue"), { id: "owner" });
    const before = tray.registry();
    await expect(tray.install({ links: [edge("bad", "model", "deck")] })).rejects.toMatchObject({ code: "InvalidEndpoint" });
    await expect(tray.install({ links: [edge("bad", "absent", "model")] })).rejects.toMatchObject({ code: "UnknownDocument" });
    await expect(tray.install({ links: [edge("bad", "model", "absent")] })).rejects.toMatchObject({ code: "UnknownDocument" });
    await expect(tray.link(model.cell("A1"), model.cell({ sheetId: 2, row: 1, col: 1 })))
      .rejects.toMatchObject({ code: "InvalidEndpoint" });
    await expect(tray.link(model.cell("B1"), { doc: "memo", element: {
      named: { namespace: "mayotray.slides", key: "slot/revenue" },
    } })).rejects.toMatchObject({ code: "InvalidEndpoint" });
    expect(tray.registry()).toEqual(before);
    expect(await memo.read("revenue")).toEqual(text("one"));
    expect((await memo.host.head()).tx).toBe("2");
    expect(await tray.status()).toMatchObject(clean);
  });

  it("resyncs a source slot when only its template units change", async () => {
    const model = await tray.create("sheet", "model", { edits: [set(1, "12")] });
    const units = await tray.create("doc", "units", { edits: memoCurrencyEdits() });
    const memo = await tray.create("doc", "memo", { edits: memoCurrencyEdits() });
    await units.host.apply({ requestId: "input", baseTx: "1", edits: [{ op: "bind", slot: {
      sourceDoc: model.doc, sourceRev: await model.host.head(), slotKey: "net", value: { kind: "i64Decimal", value: "12" },
    } }] });
    expect(await tray.link(units.slot("net"), memo.slot("net"), { id: "copy" })).toMatchObject(clean);
    expect(await memo.read("net")).toEqual({ kind: "i64Decimal", value: "12" });
    await units.host.apply({ requestId: "template", baseTx: "2", edits: [whole] });
    expect(await tray.settle()).toMatchObject(clean);
    expect(await units.read("net")).toEqual({ kind: "i64Decimal", value: "12" });
    expect(await memo.read("net")).toEqual({ kind: "i64Decimal", value: "1200" });
    expect((await memo.host.head()).tx).toBe("3");
    expect(tray.registry().cursors).toMatchObject([{ linkId: "copy", lastApplied: { sourceRev: { tx: "3" }, targetTx: "3" } }]);
  });

  it("replans slot units after a concurrent template edit wins target CAS", async () => {
    const source = await tray.create("sheet", "model", { edits: [set(1, "12")] });
    const memo = await tray.create("doc", "memo", { edits: [whole] });
    const apply = memo.host.apply;
    memo.host.apply = async command => {
      memo.host.apply = apply;
      await apply({ requestId: "template", baseTx: "1", edits: memoCurrencyEdits() });
      return apply(command);
    };
    expect(await tray.link(source.cell("A1"), memo.slot("net"))).toMatchObject(clean);
    expect(await source.read("A1")).toEqual(number(12));
    expect(await memo.read("net")).toEqual({ kind: "i64Decimal", value: "1200" });
    expect((await memo.host.head()).tx).toBe("3");
    expect(tray.registry().cursors[0]?.lastApplied).toMatchObject({ sourceRev: { tx: "1" }, targetTx: "3" });
  });
});
