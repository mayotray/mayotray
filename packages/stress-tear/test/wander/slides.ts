import { canonical } from "@mayotray/host";
import { createSlides, EMU_PER_INCH, SlidesError } from "@mayotray/slides";
import type { Deck, Edit, Element, Scalar, Slide, SlidesClient, SlidesSelectorKey, Slot, Snapshot } from "@mayotray/slides";
import { loadSlidesWasm } from "@mayotray/slides/node";
import { type Scenario, type Move, same, ctx } from "./oracle.js";

const bounds = (x: number, y: number, width = 5) => ({
  x: x * EMU_PER_INCH / 4, y: y * EMU_PER_INCH / 4,
  width: width * EMU_PER_INCH, height: EMU_PER_INCH,
});
const color = (value: number) => `#${(value * 65793).toString(16).padStart(6, "0")}`;

function slide(id: string, slotKey: string): Slide {
  return {
    id, background: "", hidden: false, layoutId: "standard", notes: "",
    elements: [
      {
        id: `${id}-title`, bounds: bounds(1, 1), placeholder: "heading", allowOverlap: false, background: false,
        content: {
          kind: "text_box", textAlign: "left",
          runs: [{ text: `${id} <review>`, color: "@ink", font: "@type", size: "228600", bold: false, italic: false }],
        },
      },
      {
        id: `${id}-value`, bounds: bounds(1, 8), placeholder: "", allowOverlap: false, background: false,
        content: { kind: "link_slot", slotKey },
      },
    ],
  };
}

function linkedValue(key: string, value: Scalar, revision: number): Slot {
  return {
    slotKey: key, sourceDoc: `source-${key}`, value,
    sourceRev: { tx: String(revision), digest: revision.toString(16).padStart(64, "0"), engine: "mayotray.sheet/1" },
  };
}

function render(client: SlidesClient, state: Snapshot) {
  try {
    return { svg: client.renderDeckSvg({ state }) };
  } catch (error) {
    if (!(error instanceof SlidesError) || (error.code !== "UnboundSlot" && error.code !== "ErrorValueBlocked")) throw error;
    return { code: error.code, details: error.details };
  }
}

export const slides: Scenario = {
  start(plant) {
    const module = new WebAssembly.Module(loadSlidesWasm());
    const warm = createSlides({ wasm: module });
    let deck: Deck = {
      width: 12192000, height: 6858000, title: "Wander & review",
      theme: [
        { key: "ink", kind: "color", value: "#183046" },
        { key: "paper", kind: "color", value: "#f0efed" },
        { key: "type", kind: "font", value: "Arial" },
      ],
      masters: [
        { id: "main", name: "Main", background: "@paper" },
        { id: "spare", name: "Spare", background: "#dbecff" },
      ],
      layouts: [{ id: "standard", masterId: "main", name: "Standard", placeholders: [{ id: "heading", bounds: bounds(1, 1) }] }],
    };
    const authored = new Map<string, Slide>([
      ["cover", slide("cover", "metric")], ["extra-0", slide("extra-0", "review")],
    ]);
    const slots = new Map<string, Slot>();
    let tx = 1;
    const snapshot = (): Snapshot => JSON.parse(canonical({
      engine: "mayotray.slides/1", schema: 1, tx: String(tx), deck,
      slides: [...authored.values()],
      slots: [...slots.values()].sort((a, b) => a.slotKey < b.slotKey ? -1 : a.slotKey > b.slotKey ? 1 : 0),
    }));
    const setDeck = (): Edit => ({ op: "setDeck", deck, slides: [...authored.values()] });

    function bind(key: string, value: Scalar, revision: number): Edit {
      const slot = linkedValue(key, value, revision);
      slots.set(key, slot);
      return { op: "bind", slot };
    }

    function putSlide(slide: Slide): Edit {
      authored.set(slide.id, slide);
      return { op: "setSlide", slide };
    }

    let live = warm.apply({
      state: warm.init({ ctx }).state, baseTx: "0", ctx,
      edits: [setDeck(), bind("review", { kind: "bool", value: true }, tx), bind("metric", { kind: "text", value: "Draft" }, tx)],
    }).state;
    let previous = snapshot();
    same("slides.initialSnapshot", live, previous);
    let cachedDeck: ReturnType<typeof render> | undefined;

    function edit([op, a, b, c]: Move): Edit {
      const kind = op % 12;
      switch (kind) {
        case 0:
        case 1:
        case 2: {
          const key = kind === 0 ? "ink" : kind === 1 ? "paper" : "type";
          const value = key === "type" ? (a % 2 ? "Georgia" : "Arial") : color(a);
          deck = { ...deck, theme: deck.theme.map(token => token.key === key ? { ...token, value } : token) };
          return setDeck();
        }
        case 3: {
          const id = a % 2 ? "main" : "spare";
          const background = b % 2 ? "@paper" : color(c);
          deck = { ...deck, masters: deck.masters.map(master => master.id === id
            ? { ...master, background, name: `Master ${b}` } : master) };
          return setDeck();
        }
        case 4:
          deck = {
            ...deck, layouts: [{
              id: "standard", masterId: a % 2 ? "main" : "spare",
              name: `Layout ${b}`, placeholders: [{ id: "heading", bounds: bounds(1 + c % 8, 1 + b % 3) }],
            }],
          };
          return setDeck();
        case 5: {
          const current = authored.get("cover")!;
          return putSlide({ ...current, hidden: Boolean(a % 2), notes: `Review ${b}`, background: c % 2 ? "@paper" : "" });
        }
        case 6:
        case 7: {
          const current = authored.get("cover")!;
          const elements = current.elements.filter(element => element.id !== "cover-shape");
          const shape: Element = {
            id: "cover-shape", bounds: bounds(1 + a % 5, b % 2 ? 8 : 14, 3),
            placeholder: "", allowOverlap: Boolean(b & 2), background: false,
            content: {
              kind: "shape", shape: (c % 2) ? "ellipse" : "rect",
              paint: { fill: "@ink", stroke: color(c), strokeWidth: 12700 },
            },
          };
          if (kind === 6 || elements.length === current.elements.length) {
            if (a & 4) elements.unshift(shape);
            else elements.push(shape);
          }
          return putSlide({ ...current, elements });
        }
        case 8:
        case 9: {
          const key = a % 2 ? "metric" : "review";
          const value: Scalar = c % 19 === 0 ? { kind: "errorCode", value: "#DIV/0!" }
            : c % 4 === 0 ? { kind: "i64Decimal", value: String(b - 128) }
            : c % 4 === 1 ? { kind: "blank" }
            : { kind: "text", value: `Value ${b % 4} <&>` };
          return bind(key, kind === 9 ? (slots.get(key)?.value ?? value) : value, tx + 1);
        }
        case 10:
          if (slots.delete("metric")) return { op: "unbind", slotKey: "metric" };
          return bind("metric", { kind: "text", value: `Metric ${b}` }, tx + 1);
        default: {
          const id = `extra-${a % 3}`;
          if (authored.delete(id)) return { op: "removeSlide", slideId: id };
          return putSlide(slide(id, "review"));
        }
      }
    }

    return (move: Move) => {
      const edits = [edit(move)];
      const mutation = warm.apply({ state: live, baseTx: live.tx, ctx, edits });
      live = mutation.state;
      tx += 1;
      const rebuilt = snapshot();
      const cold = createSlides({ wasm: structuredClone(module) });
      same("slides.snapshot", live, rebuilt);
      same("slides.diff", mutation.diff, cold.diffRevisions({ before: previous, after: rebuilt }));
      previous = rebuilt;

      const [op, a, b] = move;
      const targets: SlidesSelectorKey[] = [
        "deck", "theme/ink", "theme/paper", "theme/type", "master/main", "master/spare", "layout/standard",
        "slot/metric", ...[...slots.keys()].map((key): SlidesSelectorKey => `slot/${key}`),
      ];
      for (const draft of authored.values()) {
        targets.push(`slide/${draft.id}`);
        for (const element of draft.elements) targets.push(`element/${element.id}`);
      }
      const trace = targets[a % targets.length]!;
      const impact = targets[b % targets.length]!;
      same("slides.audit", warm.audit({ state: live }), cold.audit({ state: rebuilt }));
      same("slides.trace", warm.trace({ state: live, target: trace }), cold.trace({ state: rebuilt, target: trace }));
      same("slides.impact", warm.impact({ state: live, target: impact }), cold.impact({ state: rebuilt, target: impact }));
      if (!plant || cachedDeck === undefined || op % 12 > 2) cachedDeck = render(warm, live);
      same("slides.renderDeckSvg", cachedDeck, render(cold, rebuilt));
    };
  },
};
