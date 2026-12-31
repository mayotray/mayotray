import { MemoryStorage } from "@mayotray/host";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createMemoryCoordinator, openTray, sheetCell, type SelectionRule, type SelectionRunner } from "../src/index.js";
import { openSqliteTray } from "../src/sqlite.js";
import { actor, authorize, deckEdits, wasm } from "./harness.js";

const key = { doc: "pay", name: "Overtime" };
const rule = (source: string, runtime = "tray.scalar/1"): SelectionRule => ({
  ...key, inputs: [sheetCell("A1"), sheetCell("A2")], block: { runtime, source },
});

it("refreshes the same name for source edits and rule edits, and keeps historical membership", async () => {
  const tray = await openTray({ wasm: wasm(), actor, authorize });
  const pay = await tray.create("sheet", key.doc);
  await pay.set("A1", "10");
  await pay.set("A2", "=A1*2");
  const first = await tray.selections.define(rule("number >= 20"), null);
  expect(first.result?.refs).toEqual([sheetCell("A2")]);
  await pay.set("A1", "21");
  const second = await tray.selections.read(key);
  expect(second.result?.refs).toEqual(rule("").inputs);
  expect(second.definitionTx).toBe(first.definitionTx);
  expect(second.revision.tx).not.toBe(first.revision.tx);
  const third = await tray.selections.define(rule("number > 50"), second.revision.tx);
  expect(third.input).toEqual(second.input);
  expect(third.result?.refs).toEqual([]);
  expect(third.failure).toBeNull();
  expect(third.definitionTx).not.toBe(first.definitionTx);
  expect(await tray.selections.read(key, first.revision.tx)).toEqual(first);
  expect(await tray.selections.read(key, second.revision.tx)).toEqual(second);
  await tray.settle();
  expect(await tray.selections.read(key)).toEqual(third);
  await expect(tray.selections.define(rule("present"), first.revision.tx)).rejects.toMatchObject({ code: "SelectionConflict" });
});

it("reopens saved code in SQLite with no agent or runner, and catches up after a raw host edit", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tray-selection-")), "catalog.db");
  const opts = { path, wasm: wasm(), actor, authorize };
  const first = await (async () => {
    using tray = await openSqliteTray(opts);
    const pay = await tray.create("sheet", key.doc);
    await pay.set("A1", "18");
    const saved = await tray.selections.define(rule("number >= 20"), null);
    await pay.host.apply({ requestId: "raw-edit", baseTx: saved.input.tx,
      edits: [{ op: "set", sheetId: 1, row: 1, col: 1, input: "24" }] });
    return saved;
  })();
  using next = await openSqliteTray(opts);
  await next.settle();
  const second = await next.selections.read(key);
  expect(second.rule.block.source).toBe("number >= 20");
  expect(second.definitionTx).toBe(first.definitionTx);
  expect(second.result?.refs).toEqual([sheetCell("A1")]);
  expect(await next.selections.read(key, first.revision.tx)).toEqual(first);
});

it("distinguishes a broken rule from a valid empty answer and retries it explicitly", async () => {
  const tray = await openTray({ wasm: wasm(), actor, authorize });
  const pay = await tray.create("sheet", key.doc);
  await pay.set("A2", "42");
  const ok = await tray.selections.define(rule("present"), null);
  const bad = await tray.selections.define(rule("number >= nope"), ok.revision.tx);
  expect(bad.failure).toBe("EvaluationFailed");
  expect(bad.result).toEqual(ok.result);
  expect((await tray.settle()).settled).toBe(false);
  expect((await tray.selections.read(key)).revision).toEqual(bad.revision);
  const fixed = await tray.selections.define(rule("number > 42"), bad.revision.tx);
  expect(fixed.result?.refs).toEqual([]);
  expect((await tray.settle()).settled).toBe(true);
});

it("runs stored block text in the configured runtime and preserves the last result while offline", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "tray-block-")), "blocks.db");
  const opts = { path, wasm: wasm(), actor, authorize };
  const block = rule("first nonblank", "lab.rules/1");
  const runtime: SelectionRunner = ({ block, values }) => {
    if (block.runtime !== "lab.rules/1" || block.source !== "first nonblank") throw Error("UnknownBlock");
    return values.map((value, i) => i === values.findIndex(v => v.kind !== "blank"));
  };
  {
    using tray = await openSqliteTray({ ...opts, selectionRunner: runtime });
    const sheet = await tray.create("sheet", key.doc);
    await sheet.set("A2", "yes");
    const saved = await tray.selections.define(block, null);
    expect(saved.result?.refs).toEqual([sheetCell("A2")]);
  }
  {
    using tray = await openSqliteTray(opts);
    const doc = tray.open(key.doc);
    if (doc.kind !== "sheet") throw new Error("expected sheet");
    const status = await doc.set("A1", "new");
    expect(status.staleSelections).toEqual([key]);
    expect((await tray.status()).settled).toBe(false);
    const failed = await tray.selections.read(key);
    expect(failed.failure).toBe("RuntimeUnavailable");
    expect(failed.result?.refs).toEqual([sheetCell("A2")]);
    expect(failed.result?.input).not.toEqual(failed.input);
  }
  using reopened = await openSqliteTray({ ...opts, selectionRunner: runtime });
  const recovered = await reopened.selections.refresh(key);
  expect(recovered.result?.refs).toEqual([sheetCell("A1")]);
  expect(recovered.failure).toBeNull();
  expect((await reopened.status()).settled).toBe(true);
});

it("refuses cross-actor reads, malformed masks and competing updates", async () => {
  const coordinator = createMemoryCoordinator();
  const storage = new MemoryStorage();
  const opts = { wasm: wasm(), actor, authorize, storage, coordinator };
  const owner = await openTray({ ...opts, selectionRunner: () => [true] });
  const pay = await owner.create("sheet", key.doc);
  await pay.set("A2", "15");
  const before = await owner.selections.define(rule("present"), null);
  const other = await openTray({ ...opts, actor: "other" });
  await expect(other.selections.read(key)).rejects.toMatchObject({ code: "UnknownSelection" });
  const failed = await owner.selections.define(rule("bad mask", "custom/1"), before.revision.tx);
  expect(failed.failure).toBe("EvaluationFailed");
  expect(failed.result).toEqual(before.result);
  const blocked = await openTray({ ...opts, authorize: ({ action }) => action !== "apply" });
  await expect(blocked.selections.refresh(key)).rejects.toMatchObject({ code: "Forbidden" });
  const rival = await openTray(opts);
  const writes = await Promise.allSettled([
    owner.selections.define(rule("number > 10"), failed.revision.tx),
    rival.selections.define(rule("number > 20"), failed.revision.tx),
  ]);
  expect(writes.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(writes.find(r => r.status === "rejected")?.reason.code).toBe("SelectionConflict");
});

it("emits a durable revision per new input and suppresses no-op refreshes", async () => {
  const tray = await openTray({ wasm: wasm(), actor, authorize });
  const pay = await tray.create("sheet", key.doc);
  const events: boolean[] = [];
  const subscription = tray.subscribe(event => {
    if (event.type === "selection") events.push(event.membershipChanged);
  });
  try {
    await subscription.ready;
    const initial = await tray.selections.define(rule("present"), null);
    await tray.selections.define(rule("present"), initial.revision.tx);
    await pay.set("A1", "1");
    await pay.set("A1", "2");
    await tray.settle();
    expect(events).toEqual([true, true, false]);
    expect((await tray.selections.read(key)).result?.refs).toEqual([sheetCell("A1")]);
  } finally {
    subscription.unsubscribe();
  }
});

it("discards a run when a different writer advances the source during evaluation", async () => {
  const coordinator = createMemoryCoordinator();
  const storage = new MemoryStorage();
  const opts = { wasm: wasm(), actor, authorize, coordinator, storage };
  const producer = await openTray(opts);
  const sheet = await producer.create("sheet", key.doc);
  let race = true;
  const consumer = await openTray({ ...opts, selectionRunner: async () => {
    if (race) {
      race = false;
      await sheet.set("A2", "20");
    }
    return [false, true];
  } });
  const selection = rule("keep second", "test/1");
  await expect(consumer.selections.define(selection, null)).rejects.toMatchObject({ code: "SelectionConflict" });
  await expect(consumer.selections.read(key)).rejects.toMatchObject({ code: "UnknownSelection" });
  const next = await consumer.selections.define(selection, null);
  expect(next.input).toEqual(await sheet.host.head());
  expect(next.result?.refs).toEqual([sheetCell("A2")]);
});

it("never evaluates a block for duplicate inputs or a slot in a sheet", async () => {
  const tray = await openTray({ wasm: wasm(), actor, authorize });
  await tray.create("sheet", key.doc);
  const duplicate = { ...rule("present"), inputs: [sheetCell("B1"), sheetCell("B1")] };
  await expect(tray.selections.define(duplicate, null)).rejects.toMatchObject({ code: "InvalidSelection" });
  const slot = { ...rule("present"), inputs: [{ named: { namespace: "mayotray.doc", key: "slot/total" } }] };
  await expect(tray.selections.define(slot, null)).rejects.toMatchObject({ code: "InvalidEndpoint" });
});

it("observes a slide slot after Link delivers from Sheet on the same settle pass", async () => {
  const tray = await openTray({ wasm: wasm(), actor, authorize });
  const pay = await tray.create("sheet", key.doc);
  const deck = await tray.create("slides", "board", { edits: deckEdits("Budget") });
  await pay.set("A1", "draft");
  await tray.link(pay.cell("A1"), deck.slot("revenue"));
  const label = { doc: deck.doc, name: "Approved" };
  const initial = await tray.selections.define({
    ...label, inputs: [deck.slot("revenue").element], block: { runtime: "tray.scalar/1", source: "text == ready" },
  }, null);
  expect(initial.result?.refs).toEqual([]);
  expect((await pay.set("A1", "ready")).settled).toBe(true);
  const current = await tray.selections.read(label);
  expect(current.result?.refs).toEqual([deck.slot("revenue").element]);
  expect(current.input).toEqual(await deck.host.head());
  expect(current.definitionTx).toBe(initial.definitionTx);
});

it("rejects altered coordinator snapshots before dispatch", async () => {
  const coordinator = createMemoryCoordinator();
  const tray = await openTray({ wasm: wasm(), actor, authorize, coordinator });
  await tray.create("sheet", key.doc);
  await tray.selections.define(rule("present"), null);
  const log = coordinator.selections!;
  const original = log.get.bind(log);
  log.get = (scope, tx) => {
    const value = original(scope, tx);
    if (value) value.rule.block.source = "number >= 7";
    return value;
  };
  await expect(tray.selections.read(key)).rejects.toMatchObject({ code: "CorruptCoordinator" });
});

it("blocks revoked reads and skips evaluation on an unchanged cut", async () => {
  let calls = 0;
  let access = true;
  const tray = await openTray({
    wasm: wasm(), actor, authorize: () => access,
    selectionRunner: () => { calls++; return [true, false]; },
  });
  await tray.create("sheet", key.doc);
  const saved = await tray.selections.define(rule("first", "custom/1"), null);
  await tray.settle();
  expect(calls).toBe(1);
  access = false;
  await expect(tray.selections.read(key, saved.revision.tx)).rejects.toMatchObject({ code: "Forbidden" });
  expect(calls).toBe(1);
});
