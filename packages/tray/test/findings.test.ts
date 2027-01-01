import { expect, it } from "vitest";
import { openTray, TrayError } from "../src/index.js";
import type { HandlerEvent } from "../src/index.js";
import { authorize, deckEdits, wasm } from "./harness.js";

it("reports health separately from settlement and holds last good as stale", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model");
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
  await model.set("B2", "12");
  await model.set("B3", "1");
  await tray.link(model.cell("B2"), deck.slot("revenue"), { policy: { onError: "hold" } });
  await tray.link(model.cell("B3"), deck.slot("check"));
  expect((await tray.status()).publishable).toBe(true);
  await model.set("B2", "=1/0");
  const status = await tray.status();
  expect(status.settled).toBe(true);
  expect(status.health).toBe("failed");
  expect(status.publishable).toBe(false);
  expect(status.stale).not.toEqual([]);
  expect(await deck.read("revenue")).toEqual({ kind: "floatBits", value: expect.any(String) });
  expect(status.findings.some(item => item.code === "ValueStale")).toBe(true);
}, 30_000);

it("blocks one link without stopping another", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model");
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
  await model.set("B2", "=1/0");
  await tray.link(model.cell("B2"), deck.slot("revenue"), { policy: { onError: "block" } });
  await tray.link(model.cell("B3"), deck.slot("check"));
  await model.set("B3", "9");
  const status = await tray.status();
  expect(status.failed.some(item => item.code === "PolicyBlocked")).toBe(true);
  expect(await deck.read("check")).toEqual(await model.read("B3"));
}, 30_000);

it("runs handlers after commit and ignores a throwing handler", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const events: HandlerEvent["type"][] = [];
  tray.handle({ types: ["findingRaised"] }, () => { throw new Error("handler"); });
  tray.handle({}, event => { events.push(event.type); });
  const model = await tray.create("sheet", "model");
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
  await model.set("B1", "=A1");
  await tray.link(model.cell("B1"), deck.slot("revenue"));
  expect(events).toContain("findingRaised");
  expect(await deck.read("revenue")).toEqual(await model.read("B1"));
}, 30_000);

it("refuses a sheet edit on a fork when refuseOnError is set", async () => {
  const tray = await openTray({
    wasm: wasm(), actor: "analyst", authorize, policy: { refuseOnError: true },
  });
  const model = await tray.create("sheet", "model");
  await expect(model.set("B2", "=1/0")).rejects.toMatchObject({ name: "TrayError", code: "EditRefused" });
  expect(await model.read("B2")).toEqual({ kind: "blank" });
  expect(TrayError).toBeDefined();
}, 30_000);

it("evaluates link expectations before delivery", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model");
  const deck = await tray.create("slides", "q1", { edits: deckEdits("Q1") });
  await tray.link(model.cell("B2"), deck.slot("revenue"), {
    policy: { onError: "block" }, expect: { required: true, type: "number" },
  });
  const status = await tray.status();
  expect(status.failed.some(item => item.code === "PolicyBlocked")).toBe(true);
}, 30_000);
