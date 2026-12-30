import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createSqliteStore } from "@mayotray/host/sqlite";
import { openTray } from "../src/index.js";
import type { SheetHandle, SlotHandle } from "../src/index.js";
import { createSqliteCoordinator, openSqliteTray } from "../src/sqlite.js";
import type { TrayCoordinator } from "../src/index.js";
import { authorize, deckEdits, wasm } from "./harness.js";

function crashingCoordinator(inner: TrayCoordinator, crash: () => boolean): TrayCoordinator {
  return {
    registry: () => inner.registry(),
    saveRegistry(state) {
      if (crash() && state.cursors.length > 0) throw new Error("simulated crash");
      inner.saveRegistry(state);
    },
    documents: () => inner.documents(),
    registerDocument: record => inner.registerDocument(record),
    stage: delivery => inner.stage(delivery),
    pending: () => inner.pending(),
    staged: requestId => inner.staged(requestId),
    acknowledge: requestId => inner.acknowledge(requestId),
    failures: () => inner.failures(),
    recordFailure: failure => inner.recordFailure(failure),
    clearFailure: linkId => inner.clearFailure(linkId),
  };
}

it("reopens SQLite and keeps settled links", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-tray-"));
  const path = join(dir, "forecast.sqlite");
  const guests = wasm();
  {
    using tray = await openSqliteTray({ path, wasm: guests, actor: "analyst", authorize });
    const model = await tray.create("sheet", "model") as SheetHandle;
    const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") }) as SlotHandle;
    await model.set("B2", "42");
    await tray.link(model.cell("B2"), deck.slot("revenue"));
    expect((await tray.status()).settled).toBe(true);
    expect(await deck.read("revenue")).toEqual(await model.read("B2"));
  }
  using cold = await openSqliteTray({ path, wasm: guests, actor: "analyst", authorize });
  const model = cold.open("model") as SheetHandle;
  const deck = cold.open("q1") as SlotHandle;
  expect((await cold.status()).settled).toBe(true);
  expect(await deck.read("revenue")).toEqual(await model.read("B2"));
  await model.set("B2", "99");
  expect(await deck.read("revenue")).toEqual(await model.read("B2"));
}, 30_000);

it("replays a frozen command after a crash between commit and registry ack", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mayotray-tray-crash-"));
  const path = join(dir, "forecast.sqlite");
  const guests = wasm();
  const storage = createSqliteStore({ path });
  let crash = false;
  const tray = await openTray({
    wasm: guests, actor: "analyst", authorize, storage,
    coordinator: crashingCoordinator(createSqliteCoordinator(storage), () => crash),
  });
  const model = await tray.create("sheet", "model") as SheetHandle;
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") }) as SlotHandle;
  await model.set("B2", "7");
  crash = true;
  await expect(tray.link(model.cell("B2"), deck.slot("revenue"))).rejects.toThrow("simulated crash");
  crash = false;
  storage.close();

  using restored = await openSqliteTray({ path, wasm: guests, actor: "analyst", authorize });
  const live = restored.open("q1") as SlotHandle;
  const source = restored.open("model") as SheetHandle;
  const status = await restored.settle();
  expect(status.settled).toBe(true);
  expect(await live.read("revenue")).toEqual(await source.read("B2"));
  expect((await restored.settle()).pending).toEqual([]);
}, 30_000);
