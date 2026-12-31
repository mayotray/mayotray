import { loadBrainWasm } from "@mayotray/brain/node";
import { loadDocWasm } from "@mayotray/doc/node";
import { loadLinkWasm } from "@mayotray/link/node";
import { loadSheetWasm } from "@mayotray/sheet/node";
import { loadSlidesWasm } from "@mayotray/slides/node";
import type { SlideInput } from "@mayotray/slides";
import type { Edit as DocEdit } from "@mayotray/doc";
import type { TrayWasm } from "../src/index.js";

export const actor = "analyst";
export function wasm(): TrayWasm {
  return {
    brain: loadBrainWasm(),
    link: loadLinkWasm(),
    sheet: loadSheetWasm("tier0_calc"),
    slides: loadSlidesWasm(),
    doc: loadDocWasm(),
  };
}

export const authorize = () => true;

const box = (id: string, y: number, slotKey: string) => ({
  id,
  bounds: { x: 914400, y, width: 4572000, height: 914400 },
  content: { kind: "link_slot" as const, slotKey },
});

export function deckEdits(title: string): { op: "setDeck"; deck: { title: string }; slides: SlideInput[] }[] {
  const cover: SlideInput = {
    id: "cover",
    elements: [
      {
        id: "heading",
        bounds: { x: 914400, y: 457200, width: 9144000, height: 914400 },
        content: { kind: "text_box", runs: [{ text: title, bold: true }], textAlign: "left" },
      },
      box("revenue", 1828800, "revenue"),
      box("check", 2743200, "check"),
    ],
  };
  return [{ op: "setDeck", deck: { title }, slides: [cover] }];
}

export function memoCurrencyEdits(): DocEdit[] {
  return [{
    op: "setTemplate",
    root: { kind: "document", title: "Cash" },
    nodes: [{
      kind: "section", id: "summary", title: "Cash",
      blocks: [{ kind: "paragraph", id: "net", rows: [[{ kind: "slot", slot: {
        slotKey: "net", expected: "currency_minor", format: "USD",
        fallback: { kind: "i64Decimal", value: "0" },
      } }]] }],
    }],
  }];
}

export const whole: DocEdit = {
  op: "setTemplate",
  root: { kind: "document", title: "Units" },
  nodes: [{
    kind: "section", id: "summary", title: "Units",
    blocks: [{ kind: "paragraph", id: "total", rows: [[{ kind: "slot", slot: {
      slotKey: "net", expected: "i64", fallback: { kind: "i64Decimal", value: "0" },
    } }]] }],
  }],
};

export function memoEdits(): DocEdit[] {
  return [{
    op: "setTemplate",
    root: { kind: "deck", title: "Forecast memo" },
    nodes: [{
      kind: "slide", id: "cover", title: "Forecast",
      blocks: [
        { kind: "callout", id: "revenue", rows: [[{ kind: "slot", slot: {
          slotKey: "revenue", expected: "text", fallback: { kind: "text", value: "pending" },
        } }]] },
        { kind: "paragraph", id: "status", rows: [[{ kind: "slot", slot: {
          slotKey: "status", expected: "text", fallback: { kind: "text", value: "pending" },
        } }]] },
      ],
    }],
  }];
}
