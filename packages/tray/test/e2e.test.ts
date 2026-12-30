import { expect, it } from "vitest";
import { createPptxCodec, PptxError } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import { openTray } from "../src/index.js";
import type { SheetHandle, SlotHandle } from "../src/index.js";
import { authorize, deckEdits, memoEdits, wasm } from "./harness.js";

const codec = createPptxCodec({ wasm: loadSlidesPptxWasm() });

function exportDeck(handle: SlotHandle) {
  return handle.host.read().then(({ state }) => codec.export(state as Parameters<typeof codec.export>[0]));
}

it("feeds two decks and a doc from one sheet, blocks PPTX on #DIV/0!, then recovers", async () => {
  const tray = await openTray({ wasm: wasm(), actor: "analyst", authorize });
  const model = await tray.create("sheet", "model") as SheetHandle;
  const q1 = await tray.create("slides", "q1", { edits: deckEdits("Q1") }) as SlotHandle;
  const board = await tray.create("slides", "board", { edits: deckEdits("Board") }) as SlotHandle;
  const memo = await tray.create("doc", "memo", { edits: memoEdits() }) as SlotHandle;

  await model.set("B4", "=B2*B3");
  await model.set("B5", "=B4/B2");
  const installed = await tray.install({
    links: [
      { source: { doc: "model", cell: "B4" }, target: { doc: "q1", slot: "revenue" } },
      { source: { doc: "model", cell: "B4" }, target: { doc: "board", slot: "revenue" } },
      { source: { doc: "model", cell: "B4" }, target: { doc: "memo", slot: "revenue" }, transform: "currency:USD" },
      { source: { doc: "model", cell: "B5" }, target: { doc: "q1", slot: "check" } },
      { source: { doc: "model", cell: "B5" }, target: { doc: "board", slot: "check" } },
      { source: { doc: "model", cell: "B5" }, target: { doc: "memo", slot: "status" }, transform: "number:2" },
    ],
  });
  expect(installed.failed.some(item => item.deadLetter)).toBe(true);

  await model.set("B2", "10");
  const live = await model.set("B3", "120");
  expect(live.settled).toBe(true);
  expect(await model.read("B4")).toMatchObject({ kind: "floatBits" });
  expect(await q1.read("revenue")).toEqual(await model.read("B4"));
  expect(await board.read("revenue")).toEqual(await model.read("B4"));
  expect(await memo.read("revenue")).toEqual({ kind: "text", value: "USD 1200.00" });
  expect(await memo.read("status")).toEqual({ kind: "text", value: "120.00" });
  expect((await exportDeck(q1)).bytes[0]).toBe(0x50);

  await model.set("B2", "0");
  expect(await model.read("B5")).toEqual({ kind: "errorCode", value: "#DIV/0!" });
  expect(await q1.read("check")).toEqual({ kind: "errorCode", value: "#DIV/0!" });
  expect(await board.read("check")).toEqual({ kind: "errorCode", value: "#DIV/0!" });
  const blocked = await tray.status();
  expect(blocked.failed.some(item => item.deadLetter && item.code === "ErrorValueBlocked")).toBe(true);
  await expect(exportDeck(q1)).rejects.toMatchObject({ name: "PptxError", code: "ErrorValueBlocked" });
  expect(PptxError).toBeDefined();

  const recovered = await model.set("B2", "10");
  expect(recovered.settled).toBe(true);
  expect(await q1.read("check")).toEqual(await model.read("B5"));
  expect(await memo.read("status")).toEqual({ kind: "text", value: "120.00" });
  expect((await exportDeck(board)).losses).toEqual([]);
}, 30_000);
