import { canonical, encodeSortableKey, HostError, parseCanonical } from "@mayotray/host";
import type { Row } from "@mayotray/host";
import { deck, element, metadata, slideRow, slot } from "./protocol.js";
import type { SlideRow } from "./protocol.js";
import type { Deck, Element, Slot, Snapshot } from "./types.js";

const keyFor = (value: string) => encodeSortableKey([{ kind: "str", value }]);
const row = (relation: string, key: string, body: unknown): Row => ({ relation, key, body: canonical(body) });

export function toRows({ deck, slides, slots, ...meta }: Snapshot): Row[] {
  const rows = [row("meta", "[]", meta), row("deck", "[]", deck)];
  slides.forEach(({ elements, ...slide }, position) => {
    const elementIds = elements.map(element => element.id);
    rows.push(row("slide", keyFor(slide.id), { ...slide, position, elementIds }));
    for (const element of elements) rows.push(row("element", keyFor(element.id), element));
  });
  for (const slot of slots) rows.push(row("slot", keyFor(slot.slotKey), slot));
  return rows;
}

function stored(condition: unknown): asserts condition {
  if (!condition) throw new HostError("CorruptHistory");
}

export function fromRows(rows: Row[]): Snapshot {
  let meta: Pick<Snapshot, "engine" | "schema" | "tx"> | undefined;
  let description: Deck | undefined;
  const ordered: SlideRow[] = [];
  const elements = new Map<string, Element>();
  const slots: Slot[] = [];
  const seen = new Set<string>();
  for (const { relation, key, body } of rows) {
    const identity = canonical([relation, key]);
    stored(!seen.has(identity));
    seen.add(identity);
    const value = parseCanonical(body);
    switch (relation) {
      case "meta":
        stored(key === "[]" && metadata(value));
        meta = value;
        break;
      case "deck":
        stored(key === "[]" && deck(value));
        description = value;
        break;
      case "slide":
        stored(slideRow(value) && key === keyFor(value.id));
        ordered.push(value);
        break;
      case "element":
        stored(element(value) && key === keyFor(value.id));
        elements.set(value.id, value);
        break;
      case "slot":
        stored(slot(value) && key === keyFor(value.slotKey));
        slots.push(value);
        break;
      default:
        throw new HostError("CorruptHistory");
    }
  }
  const slides = ordered.sort((a, b) => a.position - b.position).map(({ position, elementIds, ...slide }, index) => {
    stored(position === index);
    const contents = elementIds.map(id => {
      const value = elements.get(id);
      stored(value);
      elements.delete(id);
      return value;
    });
    return { ...slide, elements: contents };
  });
  stored(meta && description && elements.size === 0);
  slots.sort((a, b) => a.slotKey < b.slotKey ? -1 : a.slotKey > b.slotKey ? 1 : 0);
  return { ...meta, deck: description, slides, slots };
}
