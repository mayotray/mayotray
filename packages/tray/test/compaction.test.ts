import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDurableDoc } from "@mayotray/doc";
import { createBrain } from "@mayotray/brain";
import { MemoryStorage, type StorageAdapter } from "@mayotray/host";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { createWorkbook } from "@mayotray/sheet";
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryCoordinator, defaultTrayContext, openTray, type Tray, type TrayCoordinator } from "../src/index.js";
import { createSqliteCoordinator } from "../src/sqlite.js";
import { bitsFromFloat } from "../src/values.js";
import { memoCurrencyEdits, wasm, whole } from "./harness.js";

const guests = wasm();
const set = (input: string, row = 1, col = 1) => ({ op: "set" as const, sheetId: 1, row, col, input });
const number = (value: number) => ({ kind: "floatBits", value: bitsFromFloat(value) });
const clean = { settled: true, publishable: true, health: "ok", failed: [], pending: [], stale: [], findings: [] };

async function edit(tray: Tray, doc: string, edits: readonly unknown[]) {
  const { tx } = await tray.host(doc).head();
  await tray.host(doc).apply({ requestId: `raw-${tx}`, baseTx: tx, edits });
}

async function compact(storage: StorageAdapter, tray: Tray, doc: "target" | "memo") {
  const archive = new Map<string, unknown>();
  const store = { doc, storage, actor: "local", brain: createBrain({ wasm: guests.brain }), authorize: () => true,
    sampleContext: () => defaultTrayContext, archive: {
    async put(key: string, value: unknown) { archive.set(key, value); },
    async get(key: string) { return (archive.get(key) ?? null) as never; },
  } };
  const { tx } = await tray.host(doc).head();
  if (doc === "memo") await createDurableDoc({ wasm: guests.doc!, store }).sealAndCompactThrough(tx);
  else await createWorkbook({ ...store, module: guests.sheet! }).sealAndCompactThrough(tx);
}

describe.each(["memory", "sqlite"])("%s delivery compacted before its acknowledgement", backend => {
  const cleanup: (() => void)[] = [];
  afterEach(() => {
    while (cleanup.length) cleanup.pop()!();
  });

  function workspace() {
    const directory = backend === "sqlite" ? mkdtempSync(join(tmpdir(), "tray-compaction-")) : undefined;
    if (directory) cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
    const memory = new MemoryStorage();
    const shared = createMemoryCoordinator();
    return async function open(wrap = (coordinator: TrayCoordinator) => coordinator) {
      const file = directory ? createSqliteStore({ path: join(directory, "tray.sqlite") }) : undefined;
      const storage = file ?? memory;
      const coordinator = wrap(file ? createSqliteCoordinator(file) : shared);
      const tray = await openTray({ wasm: guests, storage, coordinator });
      function close() {
        tray.close();
        file?.close();
      }
      cleanup.push(close);
      return { tray, storage, coordinator, close };
    };
  }

  /** Delivers `value` to the target, stops before the acknowledgement, then edits the target and compacts past the delivery. */
  async function interrupted(open: ReturnType<typeof workspace>, value: string, after: readonly unknown[], doc: "target" | "memo") {
    const crashed = await open(inner => ({
      ...inner,
      saveRegistry(state, version, change) {
        if (change.overlay && change.acknowledge) throw new Error("interrupted");
        inner.saveRegistry(state, version, change);
      },
    }));
    await edit(crashed.tray, "source", [set(value)]);
    await expect(crashed.tray.settle()).rejects.toThrow("interrupted");
    const [delivery] = crashed.coordinator.pending();
    expect(await crashed.storage.receipt(doc, delivery!.requestId)).not.toBeNull();
    await edit(crashed.tray, doc, after);
    await compact(crashed.storage, crashed.tray, doc);
    const { tx } = (await crashed.storage.receipt(doc, delivery!.requestId))!;
    await expect(crashed.tray.host(doc).pin(tx)).rejects.toMatchObject({ code: "BelowFloor" });
    crashed.close();
    return delivery!;
  }

  async function seed(open: ReturnType<typeof workspace>, policy = {}) {
    const { tray, close } = await open();
    await tray.create("sheet", "source", { edits: [set("3")] });
    const target = await tray.create("sheet", "target");
    const source = tray.open("source");
    if (source.kind !== "sheet") throw new Error("Expected sheet");
    expect(await tray.link(source.cell("A1"), target.cell("A1"), { id: "copy", policy })).toMatchObject(clean);
    close();
  }

  it.each(["same", "newer"])("delivers the %s source revision again under a fresh request", async revision => {
    const open = workspace();
    await seed(open);
    const lost = await interrupted(open, "5", [set("kept", 2)], "target");
    const { tray, coordinator } = await open();
    if (revision === "newer") await edit(tray, "source", [set("7")]);
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.open("target").read("A1")).toEqual(number(revision === "newer" ? 7 : 5));
    expect(await tray.open("target").read("A2")).toEqual({ kind: "text", value: "kept" });
    const applied = coordinator.read().registry.cursors[0]!.lastApplied!;
    expect(applied.requestId).not.toBe(lost.requestId);
    expect(applied.targetRev).toEqual(await tray.host("target").head());
    const { tx } = await tray.host("target").head();
    expect(await tray.settle()).toMatchObject(clean);
    expect((await tray.host("target").head()).tx).toBe(tx);
  });

  it("survives a second stop while it delivers again", async () => {
    const open = workspace();
    await seed(open);
    await interrupted(open, "5", [set("kept", 2)], "target");
    await interrupted(open, "6", [set("kept", 3)], "target");
    const { tray } = await open();
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.open("target").read("A1")).toEqual(number(6));
  });

  it("holds the delivered value while the source has an error, then recovers", async () => {
    const open = workspace();
    await seed(open, { onError: "hold" });
    await interrupted(open, "5", [set("kept", 2)], "target");
    const { tray } = await open();
    await edit(tray, "source", [set("=1/0")]);
    expect(await tray.settle()).toMatchObject({ settled: true, publishable: false, failed: [], pending: [], stale: ["copy"] });
    expect(await tray.open("target").read("A1")).toEqual(number(5));
    await edit(tray, "source", [set("9")]);
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.open("target").read("A1")).toEqual(number(9));
  });

  it("does not hold a value the target no longer shows, and recovers on the next good one", async () => {
    const open = workspace();
    await seed(open, { onError: "hold" });
    await interrupted(open, "5", [set("edited")], "target");
    const { tray } = await open();
    await edit(tray, "source", [set("=1/0")]);
    expect(await tray.settle()).toMatchObject({
      settled: false, pending: [], stale: ["copy"], failed: [{ linkId: "copy", code: "PolicyBlocked" }],
    });
    expect(await tray.open("target").read("A1")).toEqual({ kind: "text", value: "edited" });
    await edit(tray, "source", [set("9")]);
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.open("target").read("A1")).toEqual(number(9));
  });

  it("maps the value again when the slot's units changed before compaction", async () => {
    const open = workspace();
    const { tray: first, close } = await open();
    const source = await first.create("sheet", "source", { edits: [set("3")] });
    const memo = await first.create("doc", "memo", { edits: [whole] });
    expect(await first.link(source.cell("A1"), memo.slot("net"), { id: "copy" })).toMatchObject(clean);
    close();
    await interrupted(open, "5", memoCurrencyEdits(), "memo");
    const { tray } = await open();
    expect(await tray.settle()).toMatchObject(clean);
    expect(await tray.open("memo").read("net")).toEqual({ kind: "i64Decimal", value: "500" });
  });
});
