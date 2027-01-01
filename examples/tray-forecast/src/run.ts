import { loadBrainWasm } from "@mayotray/brain/node";
import { loadDocWasm } from "@mayotray/doc/node";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { createPptxCodec, PptxError } from "@mayotray/slides/pptx";
import { loadSlidesPptxWasm } from "@mayotray/slides/pptx/node";
import { openTray } from "@mayotray/tray";

const cover = (title: string) => ({
  op: "setDeck" as const,
  deck: { title },
  slides: [{
    id: "cover",
    elements: [
      {
        id: "heading",
        bounds: { x: 914400, y: 457200, width: 9144000, height: 914400 },
        content: { kind: "text_box" as const, runs: [{ text: title, bold: true }], textAlign: "left" as const },
      },
      {
        id: "revenue",
        bounds: { x: 914400, y: 1828800, width: 4572000, height: 914400 },
        content: { kind: "link_slot" as const, slotKey: "revenue" },
      },
      {
        id: "check",
        bounds: { x: 914400, y: 2743200, width: 4572000, height: 914400 },
        content: { kind: "link_slot" as const, slotKey: "check" },
      },
    ],
  }],
});

const memo = {
  op: "setTemplate" as const,
  root: { kind: "deck" as const, title: "Forecast memo" },
  nodes: [{
    kind: "slide" as const, id: "cover", title: "Forecast",
    blocks: [
      { kind: "callout" as const, id: "revenue", rows: [[{ kind: "slot" as const, slot: {
        slotKey: "revenue", expected: "text" as const, fallback: { kind: "text" as const, value: "pending" },
      } }]] },
      { kind: "paragraph" as const, id: "status", rows: [[{ kind: "slot" as const, slot: {
        slotKey: "status", expected: "text" as const, fallback: { kind: "text" as const, value: "pending" },
      } }]] },
    ],
  }],
};

export async function runScenario() {
  const tray = await openTray({
    actor: "analyst",
    authorize: () => true,
    wasm: {
      brain: loadBrainWasm(),
      link: loadLinkWasm(),
      sheet: loadSheetWasm("tier0_calc"),
      slides: loadSlidesWasm(),
      doc: loadDocWasm(),
    },
  });
  const raised: string[] = [];
  tray.handle({ types: ["findingRaised", "deliveryFailed"] }, event => {
    if (event.type === "findingRaised") raised.push(event.finding.code);
    if (event.type === "deliveryFailed") raised.push(event.failure.code);
  });
  const model = await tray.create("sheet", "model");
  const q1 = await tray.create("slides", "q1", { edits: [cover("Q1 review")] });
  const board = await tray.create("slides", "board", { edits: [cover("Board pack")] });
  const doc = await tray.create("doc", "memo", { edits: [memo] });
  await model.set("B4", "=B2*B3");
  await model.set("B5", "=B4/B2");
  await tray.install({
    links: [
      { source: { doc: "model", cell: "B4" }, target: { doc: "q1", slot: "revenue" } },
      { source: { doc: "model", cell: "B4" }, target: { doc: "board", slot: "revenue" } },
      {
        source: { doc: "model", cell: "B4" }, target: { doc: "memo", slot: "revenue" },
        transform: "currency:USD", expect: { type: "number", min: "0" }, expectOutput: { type: "text" },
      },
      { source: { doc: "model", cell: "B5" }, target: { doc: "q1", slot: "check" } },
      { source: { doc: "model", cell: "B5" }, target: { doc: "board", slot: "check" } },
      { source: { doc: "model", cell: "B5" }, target: { doc: "memo", slot: "status" }, transform: "number:2" },
    ],
  });
  await model.set("B2", "10");
  await model.set("B3", "120");
  const codec = createPptxCodec({ wasm: loadSlidesPptxWasm() });
  const live = {
    revenue: await model.read("B4"),
    q1: await q1.read("revenue"),
    board: await board.read("revenue"),
    memo: await doc.read("revenue"),
    unit: await doc.read("status"),
    pptx: codec.export((await q1.host.read()).state as Parameters<typeof codec.export>[0]).bytes.length,
  };
  await model.set("B2", "0");
  let blocked: string | undefined;
  try {
    codec.export((await q1.host.read()).state as Parameters<typeof codec.export>[0]);
  } catch (error) {
    if (!(error instanceof PptxError)) throw error;
    blocked = error.code;
  }
  const dividedStatus = await tray.status();
  const divided = {
    check: await q1.read("check"),
    failed: dividedStatus.failed.map(item => item.code),
    blocked,
    health: dividedStatus.health,
    publishable: dividedStatus.publishable,
    boardReady: await tray.canPublish("board"),
    raised: [...new Set(raised)],
  };
  await model.set("B2", "10");
  const recoveredStatus = await tray.status();
  const recovered = {
    settled: recoveredStatus.settled,
    health: recoveredStatus.health,
    publishable: recoveredStatus.publishable,
    boardReady: await tray.canPublish("board"),
    memo: await doc.read("status"),
    pptx: codec.export((await board.host.read()).state as Parameters<typeof codec.export>[0]).bytes.length,
  };
  return { live, divided, recovered };
}
