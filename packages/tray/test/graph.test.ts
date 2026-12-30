import { expect, it } from "vitest";
import { LinkRefusal } from "@mayotray/link";
import { openTray } from "../src/index.js";
import type { SheetHandle, SlotHandle } from "../src/index.js";
import { authorize, deckEdits, wasm } from "./harness.js";

it("rejects a cycle and leaves the registry untouched", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model") as SheetHandle;
  await model.set("A1", "1");
  await model.set("B1", "2");
  await tray.link(model.cell("A1"), model.cell("B1"));
  const before = tray.registry();
  await expect(tray.link(model.cell("B1"), model.cell("A1"))).rejects.toMatchObject({
    name: "LinkRefusal",
    code: "CycleDetected",
  });
  expect(LinkRefusal).toBeDefined();
  expect(tray.registry()).toEqual(before);
}, 30_000);

it("fans in two sheets onto one deck and chains sheet to sheet", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const west = await tray.create("sheet", "west") as SheetHandle;
  const east = await tray.create("sheet", "east") as SheetHandle;
  const mirror = await tray.create("sheet", "mirror") as SheetHandle;
  const deck = await tray.create("slides", "combo", { edits: deckEdits("Combo") }) as SlotHandle;
  await west.set("A1", "10");
  await east.set("A1", "TRUE");
  await tray.install({
    links: [
      { source: { doc: "west", cell: "A1" }, target: { doc: "mirror", cell: "A1" } },
      { source: { doc: "mirror", cell: "A1" }, target: { doc: "combo", slot: "revenue" } },
      { source: { doc: "east", cell: "A1" }, target: { doc: "combo", slot: "check" } },
    ],
  });
  expect((await tray.status()).settled).toBe(true);
  expect(await mirror.read("A1")).toEqual(await west.read("A1"));
  expect(await deck.read("revenue")).toEqual(await west.read("A1"));
  expect(await deck.read("check")).toEqual({ kind: "bool", value: true });
  const seen: string[] = [];
  const sub = tray.subscribe(event => { seen.push(event.type); });
  await west.set("A1", "Hello");
  await sub.poll();
  expect(await deck.read("revenue")).toEqual({ kind: "text", value: "Hello" });
  expect(seen).toContain("delivery");
  sub.unsubscribe();
}, 30_000);

it("delivers every cell value kind, including blanks and typed errors", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const src = await tray.create("sheet", "src") as SheetHandle;
  const dst = await tray.create("sheet", "dst") as SheetHandle;
  await src.set("A1", "TRUE");
  await src.set("A2", "hi");
  await src.set("A3", "4");
  await src.set("A4", "");
  await src.set("A5", "#DIV/0!");
  await tray.install({
    links: [
      { source: { doc: "src", cell: "A1" }, target: { doc: "dst", cell: "A1" } },
      { source: { doc: "src", cell: "A2" }, target: { doc: "dst", cell: "A2" } },
      { source: { doc: "src", cell: "A3" }, target: { doc: "dst", cell: "A3" } },
      { source: { doc: "src", cell: "A4" }, target: { doc: "dst", cell: "A4" } },
      { source: { doc: "src", cell: "A5" }, target: { doc: "dst", cell: "A5" } },
    ],
  });
  expect(await dst.read("A1")).toEqual({ kind: "bool", value: true });
  expect(await dst.read("A2")).toEqual({ kind: "text", value: "hi" });
  expect(await dst.read("A3")).toEqual(await src.read("A3"));
  expect(await dst.read("A4")).toEqual({ kind: "blank" });
  expect(await dst.read("A5")).toEqual({ kind: "errorCode", value: "#DIV/0!" });
  expect(await src.read("A5")).toEqual({ kind: "errorCode", value: "#DIV/0!" });
}, 30_000);
